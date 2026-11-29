import crypto from "node:crypto";
import { env } from "$env/dynamic/private";
import { json } from "@sveltejs/kit";
import { storage } from "./storage/index.js";
import { mutateWithCas } from "./storage/storeLock.js";
import { getClientKey } from "./rateLimiter.js";

const DEFAULT_DAILY_IP_LIMIT = 120;
const DEFAULT_DAILY_GLOBAL_LIMIT = 2500;
const MAX_FALLBACK_KEYS = 5000;

// Bounded in-memory fallback used only if durable Netlify Blobs storage is
// momentarily unreachable, so abuse stays capped without 500ing real users.
const fallbackCounts = new Map();

function parseLimit(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getUtcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function secondsUntilUtcMidnight(now = Date.now()) {
  const tomorrow = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate() + 1,
  );
  return Math.max(60, Math.ceil((tomorrow - now) / 1000));
}

function incrementFallback(key, limit, day) {
  const prefix = `d:${day}:`;
  if (fallbackCounts.size >= MAX_FALLBACK_KEYS) {
    for (const existingKey of fallbackCounts.keys()) {
      if (!existingKey.startsWith(prefix)) {
        fallbackCounts.delete(existingKey);
      }
    }
    while (fallbackCounts.size >= MAX_FALLBACK_KEYS) {
      const oldest = fallbackCounts.keys().next().value;
      if (oldest === undefined) break;
      fallbackCounts.delete(oldest);
    }
  }
  const fullKey = `${prefix}${key}`;
  const current = fallbackCounts.get(fullKey) || 0;
  if (current >= limit) {
    return { allowed: false, count: current };
  }
  const next = current + 1;
  fallbackCounts.set(fullKey, next);
  return { allowed: true, count: next };
}

async function incrementDurableCounter(key, limit, day) {
  try {
    return await mutateWithCas(storage, key, (current) => {
      const count = Number(current?.count) || 0;
      if (count >= limit) {
        return { skipWrite: true, result: { allowed: false, count } };
      }
      const nextCount = count + 1;
      return {
        nextData: { count: nextCount, day, updatedAt: Date.now() },
        result: { allowed: true, count: nextCount },
      };
    });
  } catch (error) {
    console.warn(
      `[geminiBudget] Durable counter fallback for ${key}:`,
      error?.message || error,
    );
    return incrementFallback(key, limit, day);
  }
}

/**
 * Durable per-IP and global daily request cap backed by Netlify Blobs
 * (with bounded in-memory fallback). Returns a Response when capped, else null.
 *
 * @param {import('@sveltejs/kit').RequestEvent} event
 * @returns {Promise<Response | null>}
 */
export async function enforceGeminiDailyBudget(event) {
  const ipLimit = parseLimit(env.GEMINI_DAILY_IP_LIMIT, DEFAULT_DAILY_IP_LIMIT);
  const globalLimit = parseLimit(
    env.GEMINI_DAILY_GLOBAL_LIMIT,
    DEFAULT_DAILY_GLOBAL_LIMIT,
  );
  if (ipLimit <= 0 && globalLimit <= 0) return null;

  const now = Date.now();
  const day = getUtcDayKey(now);
  const retryAfter = String(secondsUntilUtcMidnight(now));

  if (ipLimit > 0) {
    const ipHash = crypto
      .createHash("sha256")
      .update(getClientKey(event))
      .digest("hex")
      .slice(0, 16);
    const ipResult = await incrementDurableCounter(
      `gemini-daily-ip-${day}-${ipHash}`,
      ipLimit,
      day,
    );
    if (!ipResult.allowed) {
      return json(
        {
          error: "Daily voice limit reached for today. Try again tomorrow.",
        },
        {
          status: 429,
          headers: {
            "Retry-After": retryAfter,
            "Cache-Control": "no-store",
          },
        },
      );
    }
  }

  if (globalLimit > 0) {
    const globalResult = await incrementDurableCounter(
      `gemini-daily-global-${day}`,
      globalLimit,
      day,
    );
    if (!globalResult.allowed) {
      return json(
        {
          error: "Voice list is resting for today. Try again tomorrow.",
        },
        {
          status: 503,
          headers: {
            "Retry-After": retryAfter,
            "Cache-Control": "no-store",
          },
        },
      );
    }
  }

  return null;
}
