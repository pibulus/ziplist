// Node-lane server wrapper for adapter-node builds.
//
// Usage:
//   DEPLOY_TARGET=node npm run build
//   node scripts/serve-node.mjs
//
// SvelteKit hooks never run for static / prerendered files, and netlify.toml
// doesn't travel with the Node artifact — so this wrapper applies the same
// shared security headers to every response (static + HTML + API) and makes
// /version.json no-store, matching the Netlify lane.
import { createServer } from "node:http";
import { handler } from "../build/handler.js";
import { getSecurityHeaders } from "../src/lib/server/securityHeaders.js";

const headers = getSecurityHeaders();
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "0.0.0.0";

const server = createServer((req, res) => {
  const originalWriteHead = res.writeHead.bind(res);
  res.writeHead = (status, ...args) => {
    for (const [name, value] of Object.entries(headers)) {
      if (!res.hasHeader(name)) res.setHeader(name, value);
    }

    const pathname = (req.url || "").split("?")[0];

    if (pathname === "/version.json") {
      if (!res.hasHeader("Cache-Control")) {
        res.setHeader("Cache-Control", "no-store, max-age=0");
      }
      if (!res.hasHeader("X-Robots-Tag")) {
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }
    } else if (
      pathname.startsWith("/api/") ||
      pathname.startsWith("/import") ||
      pathname.startsWith("/live/") ||
      pathname.startsWith("/j/") ||
      pathname.startsWith("/u/") ||
      pathname.startsWith("/clear-cache") ||
      pathname.startsWith("/contributor/")
    ) {
      if (!res.hasHeader("X-Robots-Tag")) {
        res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
      }
      if (
        pathname.startsWith("/live/") ||
        pathname.startsWith("/j/") ||
        pathname.startsWith("/u/") ||
        pathname.startsWith("/import")
      ) {
        if (!res.hasHeader("Referrer-Policy")) {
          res.setHeader("Referrer-Policy", "no-referrer");
        }
      }
    }

    return originalWriteHead(status, ...args);
  };

  handler(req, res);
});

server.listen(port, host, () => {
  console.log(`ZipList (Node lane) listening on http://${host}:${port}`);
});
