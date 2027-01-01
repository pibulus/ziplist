/**
 * ZipList live rooms — Cloudflare Worker + Durable Object.
 *
 * This is a port of party/listRoom.ts off PartyKit and onto Pablo's own
 * Cloudflare account. PartyKit's last release (Sept 2025) predates Cloudflare
 * requiring `new_sqlite_classes` for free-plan Durable Objects, so its deploy
 * pipeline can no longer ship — existing rooms run, but no worker change can
 * ever be published again. The logic here is unchanged; only the runtime
 * plumbing moved.
 *
 * Deliberately serves the SAME url shape PartyKit used —
 * /parties/main/<roomId> — so `partysocket`, the create endpoint and the whole
 * message protocol carry over untouched. The only thing that changes anywhere
 * else in the app is which host VITE_PARTYKIT_HOST points at.
 *
 * Storage: Durable Object storage exposes the same get/put/delete KV API
 * PartyKit's room.storage did, so every persistence line below is a copy.
 *
 * Connections: uses the WebSocket Hibernation API, so an idle room costs
 * nothing and survives eviction. Per-connection state (id, avatar, joinedAt)
 * lives in the socket's attachment rather than in memory, which is what makes
 * hibernation safe.
 */

import {
  createLiveRoomMetadata,
  isLiveRoomExpired,
  LIVE_CLOSE_CODES,
  LIVE_PEOPLE_LIMIT,
  LIVE_MESSAGE_TYPES,
  normalizeLiveMessage,
  sanitizeAvatar,
  sanitizeLiveListData,
  sanitizeLivePassword,
  touchLiveRoomMetadata,
} from "../src/lib/services/realtime/liveListProtocol.js";

export interface Env {
  LIST_ROOM: DurableObjectNamespace;
  PARTYKIT_CREATE_SECRET?: string;
  // Cloudflare's native edge rate limiter (wrangler [[ratelimits]]). Optional
  // so a local `wrangler dev` without the binding still runs.
  ROOM_PROBE_LIMIT?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
}

export interface LiveSubItem {
  id: string;
  text: string;
  done: boolean;
  updatedAt?: number;
}

export interface LiveListItem {
  id: string;
  text: string;
  checked: boolean;
  order?: number;
  completedAt?: string;
  subItems?: LiveSubItem[];
}

export interface ListData {
  id: string;
  name: string;
  color?: string;
  primaryColor?: string;
  accentColor?: string;
  glowColor?: string;
  items: LiveListItem[];
  createdAt: string;
  updatedAt: string;
}

export interface PresenceUser {
  id: string;
  avatar: string;
  joinedAt: number;
}

export interface LiveRoomMetadata {
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  expiresAt: string;
  tier: "free" | "supporter";
  alias?: string;
}

type ConnectionState = {
  id: string;
  avatar: string;
  joinedAt: number;
  isSync?: boolean;
};

// SHA-256 hash of the room password, hex-encoded. Salting is intentionally
// skipped: the goal is at-rest opacity, not defending offline cracking of a
// value the user already shares in a link.
async function hashPassword(password: string): Promise<string> {
  const bytes = new TextEncoder().encode(password);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Constant-time-ish comparison so a shared secret can't be probed byte by
// byte via response timing.
function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function safeDecodePathPart(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export class ListRoom {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}

  private async isSyncRoom(url: URL): Promise<boolean> {
    const roomId = safeDecodePathPart(url.pathname.split("/").pop() || "");
    if (roomId === null) return false;
    if (!roomId.startsWith("zl_p") && !roomId.startsWith("zl_sync_")) {
      return false;
    }
    // Four-word *shared lists* also use zl_p ids (minted before device sync).
    // A room with listData is a live list; an envelope-only room is a private
    // device sync relay. Prefix alone strands existing four-word share links.
    return !(await this.getListData());
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      return this.handleUpgrade(request, url);
    }

    if (request.method === "POST") {
      return this.handleCreate(request, url);
    }

    if (request.method === "GET") {
      if (await this.isSyncRoom(url)) {
        const storedEnvelope = await this.ctx.storage.get("sync_envelope");
        if (!storedEnvelope) {
          return json({ error: "No sync envelope yet" }, 404);
        }
        return json(storedEnvelope);
      }

      if (!(await this.isPasswordAllowed(url))) {
        return json({ error: "Forbidden" }, 403);
      }

      const roomState = await this.getRoomState();
      if (!roomState.listData) {
        return json({ error: "Live list not found" }, 404);
      }

      if (roomState.expired) {
        return json(
          { code: "room_expired", error: "This live room has popped." },
          410,
        );
      }

      return json(roomState.listData);
    }

    return new Response("Method not allowed", { status: 405 });
  }

  // ── Connections ──────────────────────────────────────────────────────

  private async handleUpgrade(request: Request, url: URL): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);

    // Counted after accepting, so this socket is included in the tally.
    if (this.ctx.getWebSockets().length > LIVE_PEOPLE_LIMIT) {
      server.close(LIVE_CLOSE_CODES.ROOM_FULL, "This list is full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const isSync = await this.isSyncRoom(url);

    server.serializeAttachment({
      id: crypto.randomUUID(),
      avatar: sanitizeAvatar(
        url.searchParams.get("avatar") || (isSync ? "Device" : "Guest"),
      ),
      joinedAt: Date.now(),
      isSync,
    } satisfies ConnectionState);

    if (isSync) {
      const storedEnvelope = await this.ctx.storage.get("sync_envelope");
      if (storedEnvelope) {
        server.send(JSON.stringify(storedEnvelope));
      }
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    // Rejections accept the socket first and then close with a code, rather
    // than returning an HTTP error. The client distinguishes "room not found"
    // from "expired" by close code, and a failed upgrade carries neither.
    const reject = (code: number, reason: string) => {
      server.close(code, reason);
      return new Response(null, { status: 101, webSocket: client });
    };

    if (!(await this.isPasswordAllowed(url))) {
      return reject(1008, "Wrong password");
    }

    const roomState = await this.getRoomState();
    if (!roomState.listData) {
      return reject(LIVE_CLOSE_CODES.ROOM_NOT_FOUND, "Live list not found");
    }
    if (roomState.expired) {
      return reject(LIVE_CLOSE_CODES.ROOM_EXPIRED, "Live list expired");
    }

    const metadata = await this.touchRoomMetadata(roomState.metadata);

    server.send(
      JSON.stringify({
        type: LIVE_MESSAGE_TYPES.INIT,
        data: roomState.listData,
        meta: metadata,
      }),
    );

    this.broadcastPresence();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    // Snapshots are capped well under this; refuse oversized frames before parse.
    if (message.length > 256 * 1024) return;

    const user = ws.deserializeAttachment() as ConnectionState | null;
    const isSync = Boolean(user?.isSync);

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }

    const normalized = normalizeLiveMessage(parsed);
    if (!normalized) return;

    if (isSync) {
      if (normalized.type === LIVE_MESSAGE_TYPES.SYNC_ENVELOPE) {
        try {
          await this.ctx.storage.put("sync_envelope", normalized);
          // Retain for 30 days
          await this.ctx.storage.setAlarm(
            Date.now() + 30 * 24 * 60 * 60 * 1000,
          );
        } catch (err) {
          console.error("[Worker] Failed to persist sync_envelope:", err);
          return;
        }
      }
      const sender = this.getPresenceUser(ws);
      this.broadcast(
        JSON.stringify({ ...normalized, sender }),
        sender?.id ?? null,
      );
      return;
    }

    const roomState = await this.getRoomState();
    if (!roomState.listData) {
      ws.close(LIVE_CLOSE_CODES.ROOM_NOT_FOUND, "Live list not found");
      return;
    }
    if (roomState.expired) {
      ws.close(LIVE_CLOSE_CODES.ROOM_EXPIRED, "Live list expired");
      return;
    }

    if (normalized.type === LIVE_MESSAGE_TYPES.AVATAR_UPDATE) {
      const newAvatar = sanitizeAvatar((normalized as any).avatar);
      if (user) {
        ws.serializeAttachment({
          ...user,
          avatar: newAvatar,
        } satisfies ConnectionState);
        this.broadcastPresence();
      }
      return;
    }

    if (normalized.type === LIVE_MESSAGE_TYPES.LIST_UPDATE) {
      await this.saveListData(normalized.data as ListData);
      await this.touchRoomMetadata(roomState.metadata);
    }

    const sender = this.getPresenceUser(ws);
    this.broadcast(
      JSON.stringify({ ...normalized, sender }),
      sender?.id ?? null,
    );
  }

  webSocketClose(ws: WebSocket) {
    // The closing socket is still in getWebSockets() at this point, so it has
    // to be excluded explicitly or it lingers in the roster it just left.
    this.broadcastPresence(this.getPresenceUser(ws)?.id ?? null);
  }

  webSocketError(ws: WebSocket) {
    this.broadcastPresence(this.getPresenceUser(ws)?.id ?? null);
  }

  private broadcast(payload: string, excludeId: string | null = null) {
    for (const socket of this.ctx.getWebSockets()) {
      if (excludeId && this.getPresenceUser(socket)?.id === excludeId) continue;
      try {
        socket.send(payload);
      } catch {
        // A socket that died between roster and send isn't worth a throw —
        // its close handler will tidy the presence list.
      }
    }
  }

  private getPresenceUser(ws: WebSocket): PresenceUser | null {
    const state = ws.deserializeAttachment() as ConnectionState | null;
    if (!state?.id) return null;
    return {
      id: state.id,
      avatar: sanitizeAvatar(state.avatar),
      joinedAt: state.joinedAt || Date.now(),
    };
  }

  private getPresence(excludeId: string | null = null): PresenceUser[] {
    const users: PresenceUser[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      const user = this.getPresenceUser(socket);
      if (user && user.id !== excludeId) users.push(user);
    }
    return users;
  }

  private broadcastPresence(excludeId: string | null = null) {
    this.broadcast(
      JSON.stringify({
        type: LIVE_MESSAGE_TYPES.PRESENCE,
        data: this.getPresence(excludeId),
      }),
    );
  }

  // ── Room creation ────────────────────────────────────────────────────

  private async handleCreate(request: Request, url: URL): Promise<Response> {
    const authResponse = this.authorizeCreateRequest(request, url);
    if (authResponse) return authResponse;

    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > 256 * 1024) {
      return json({ error: "Request payload is too large." }, 413);
    }

    let payload: unknown;
    try {
      const rawBody = await request.text();
      if (rawBody.length > 256 * 1024) {
        return json({ error: "Request payload is too large." }, 413);
      }
      payload = JSON.parse(rawBody);
    } catch {
      return json({ error: "Invalid JSON." }, 400);
    }

    const createPayload = this.getCreatePayload(payload);
    const data = sanitizeLiveListData(
      createPayload.listData,
    ) as ListData | null;
    if (!data) {
      return json({ error: "Invalid list data." }, 400);
    }

    // Never let live-list creation clobber a private E2EE Device Sync room,
    // and never overwrite an active password-protected live room without its password.
    const existingEnvelope = await this.ctx.storage.get("sync_envelope");
    if (existingEnvelope) {
      return json({ error: "Room ID already in use." }, 409);
    }
    const existingRoom = await this.getRoomState();
    if (existingRoom.listData && !existingRoom.expired) {
      const suppliedCreatePassword = sanitizeLivePassword(
        createPayload.password ?? url.searchParams.get("pwd"),
      );
      if (!(await this.isPasswordAllowed(url, suppliedCreatePassword))) {
        return json({ error: "Room already active." }, 409);
      }
      // Preserve existing active list/supporter tier if another client hits create on an open room
      const currentMeta = existingRoom.metadata;
      if (currentMeta?.tier === "supporter") {
        createPayload.metadata = currentMeta as unknown as Record<
          string,
          unknown
        >;
      }
    }

    await this.saveListData(data);
    const metadata = createLiveRoomMetadata(
      createPayload.metadata,
    ) as LiveRoomMetadata;
    await this.saveRoomMetadata(metadata);

    const password = sanitizeLivePassword(
      createPayload.password ?? url.searchParams.get("pwd"),
    );
    if (password) {
      // Store only a hash so a storage compromise never reveals the
      // shareable-link password. The plaintext still travels in the link
      // itself (that's how collaborators join), so this is at-rest only.
      await this.ctx.storage.put("passwordHash", await hashPassword(password));
      await this.ctx.storage.delete("password");
    } else {
      // Clear any leftover hash from an expired passcode room before opening.
      await this.ctx.storage.delete("passwordHash");
      await this.ctx.storage.delete("password");
    }

    return json({
      roomId: safeDecodePathPart(url.pathname.split("/").pop() || "") || "",
      listId: data.id,
      tier: metadata.tier,
      expiresAt: metadata.expiresAt,
    });
  }

  private authorizeCreateRequest(request: Request, url: URL) {
    const createSecret = String(this.env.PARTYKIT_CREATE_SECRET || "");
    const authHeader = request.headers.get("authorization") || "";

    if (!createSecret && !this.isLocalRequest(url)) {
      return json({ error: "Room creation secret is not configured." }, 503);
    }

    if (
      createSecret &&
      !timingSafeStringEqual(authHeader, `Bearer ${createSecret}`)
    ) {
      return json({ error: "Forbidden" }, 403);
    }

    return null;
  }

  private isLocalRequest(url: URL) {
    const hostname = url.hostname;
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "0.0.0.0" ||
      hostname.startsWith("192.168.") ||
      hostname.startsWith("10.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
    );
  }

  private getCreatePayload(payload: unknown) {
    if (this.isRecord(payload) && "listData" in payload) {
      return {
        listData: payload.listData,
        metadata: this.isRecord(payload.metadata) ? payload.metadata : {},
        password:
          typeof payload.password === "string" ? payload.password : undefined,
        // Legacy callers may still pass ?pwd= in the URL; handled in handleCreate.
      };
    }
    return { listData: payload, metadata: {}, password: undefined };
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  // ── Storage ──────────────────────────────────────────────────────────

  private async isPasswordAllowed(url: URL, suppliedOverride?: string | null) {
    const suppliedPassword = (pwd?: string | null) =>
      sanitizeLivePassword(
        pwd ?? suppliedOverride ?? url.searchParams.get("pwd"),
      );
    const storedHash = await this.ctx.storage.get<string>("passwordHash");

    // Legacy rooms created before hashing stored plaintext under "password".
    // Honor them, then transparently upgrade to a hash on first match.
    if (!storedHash) {
      const legacy = await this.ctx.storage.get<string>("password");
      if (!legacy) return true;
      const supplied = suppliedPassword();
      if (supplied && timingSafeStringEqual(legacy, supplied)) {
        await this.ctx.storage.put("passwordHash", await hashPassword(legacy));
        await this.ctx.storage.delete("password");
        return true;
      }
      return false;
    }

    const supplied = suppliedPassword();
    if (!supplied) return false;
    return timingSafeStringEqual(storedHash, await hashPassword(supplied));
  }

  private async getListData(): Promise<ListData | null> {
    return (await this.ctx.storage.get<ListData>("listData")) || null;
  }

  private async getRoomMetadata(
    listData: ListData | null = null,
  ): Promise<LiveRoomMetadata> {
    const storedMetadata =
      (await this.ctx.storage.get<LiveRoomMetadata>("roomMetadata")) || null;

    const metadata = createLiveRoomMetadata(
      storedMetadata || {
        tier: "supporter",
        createdAt: listData?.createdAt,
        updatedAt: listData?.updatedAt,
        lastActiveAt: listData?.updatedAt || listData?.createdAt,
      },
    ) as LiveRoomMetadata;

    if (!storedMetadata && listData) {
      await this.saveRoomMetadata(metadata);
    }

    return metadata;
  }

  private async getRoomState() {
    const listData = await this.getListData();
    if (!listData) {
      return { listData: null, metadata: null, expired: false };
    }

    const metadata = await this.getRoomMetadata(listData);
    return { listData, metadata, expired: isLiveRoomExpired(metadata) };
  }

  private async saveRoomMetadata(metadata: LiveRoomMetadata) {
    await this.ctx.storage.put("roomMetadata", metadata);
    const expiresAtMs = Date.parse(metadata.expiresAt);
    if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
      await this.ctx.storage.setAlarm(expiresAtMs);
    }
  }

  private async touchRoomMetadata(metadata: LiveRoomMetadata | null) {
    const next = touchLiveRoomMetadata(metadata || {}) as LiveRoomMetadata;
    await this.saveRoomMetadata(next);
    return next;
  }

  private async saveListData(data: ListData) {
    const sanitized = sanitizeLiveListData({
      ...data,
      updatedAt: new Date().toISOString(),
    }) as ListData | null;

    if (!sanitized) {
      throw new Error("Cannot store invalid live list data.");
    }

    await this.ctx.storage.put("listData", sanitized);
  }
}

/**
 * Deliberately loose. Two shapes exist in the wild — `zl_` + randomUUID (36
 * chars, hyphenated) and `zl_p` + 32 hex from a phrase — and this guard only
 * has to separate "plausibly ours" from "garbage", not parse them. Anything
 * tighter risks 404ing a room minted by an older build, which would break a
 * link somebody already shared.
 */
const ROOM_ID_PATTERN = /^(zl_sync_[0-9a-f-]{16,64}|zl_p?[0-9a-f-]{16,48})$/;

function isAllowedCorsOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const { protocol, hostname } = parsed;
    if (protocol === "https:") {
      if (
        hostname === "ziplist.app" ||
        hostname === "www.ziplist.app" ||
        hostname.endsWith(".ziplist.app") ||
        /^(?:[a-z0-9-]+--)?ziplist[a-z0-9-]*\.netlify\.app$/i.test(hostname)
      ) {
        return true;
      }
    }
    if (protocol === "http:" || protocol === "https:") {
      if (
        hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "0.0.0.0" ||
        hostname.endsWith(".local") ||
        hostname.startsWith("192.168.") ||
        hostname.startsWith("10.") ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function withCorsHeaders(request: Request, response: Response): Response {
  // Never reconstruct a WebSocket 101 upgrade response — doing so strips
  // the Cloudflare `webSocket` property required to finish the handshake.
  if (
    response.status === 101 ||
    (response as Response & { webSocket?: WebSocket }).webSocket
  ) {
    return response;
  }

  const origin = request.headers.get("Origin") || "";
  if (!isAllowedCorsOrigin(origin)) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  headers.set("Access-Control-Max-Age", "86400");
  headers.append("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return withCorsHeaders(request, new Response(null, { status: 204 }));
    }

    const url = new URL(request.url);

    // The exact path shape PartyKit served, kept on purpose so nothing on the
    // client had to learn a new one: /parties/<party>/<roomId>
    const match = url.pathname.match(/^\/parties\/[^/]+\/([^/]+)\/?$/);
    if (!match) {
      return withCorsHeaders(
        request,
        new Response("Not found", { status: 404 }),
      );
    }

    const roomId = safeDecodePathPart(match[1]);
    if (roomId === null) {
      return withCorsHeaders(
        request,
        new Response("Not found", { status: 404 }),
      );
    }

    // Shape-check BEFORE idFromName, because idFromName + fetch INSTANTIATES a
    // Durable Object. Unvalidated, any string minted one, so anyone could spin
    // up DOs on this account for the price of an HTTP request.
    if (!ROOM_ID_PATTERN.test(roomId)) {
      return withCorsHeaders(
        request,
        new Response("Not found", { status: 404 }),
      );
    }

    // Room ids derive from a four-word phrase worth ~28 bits (syncPhrase.js),
    // and 28 bits only holds up while WALKING the keyspace costs something.
    // Probing was free: every guess was one unmetered request.
    //
    // 12-per-10s was measured, not guessed. Cloudflare tracks these counters
    // locally PER LOCATION, so a high nominal limit never bites — at 40/60s a
    // 150-request burst sailed through untouched, because no single isolate
    // saw 40 of them. At 12/10s the same burst lost 68 of 150, while six
    // human-paced lookups all passed. Generous for a person opening a couple
    // of live lists; expensive for anyone walking 268 million room ids.
    if (env.ROOM_PROBE_LIMIT) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.ROOM_PROBE_LIMIT.limit({ key: ip });
      if (!success) {
        return withCorsHeaders(
          request,
          new Response("Too many room lookups. Slow down.", {
            status: 429,
            headers: { "Retry-After": "60" },
          }),
        );
      }
    }

    const id = env.LIST_ROOM.idFromName(roomId);
    const response = await env.LIST_ROOM.get(id).fetch(request);
    return withCorsHeaders(request, response);
  },
};
