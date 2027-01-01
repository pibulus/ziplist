// Shared security header policy for the SvelteKit server hook AND the
// adapter-node server wrapper (scripts/serve-node.mjs). netlify.toml carries
// the matching copy for prerendered/static responses on the Netlify lane —
// keep the two strings in sync (there is a check for it).
//
// Keep this file free of SvelteKit/$env imports so plain Node can import it.

export function buildCsp({ dev = false } = {}) {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://hits.madebypablo.app https://drop.madebypablo.app",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    `connect-src 'self' https://hits.madebypablo.app https://drop.madebypablo.app https://vault.talktype.app https://ziplist-rooms.pibulus.workers.dev wss://ziplist-rooms.pibulus.workers.dev${dev ? " ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*" : ""}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

export function getSecurityHeaders({ dev = false } = {}) {
  return {
    "Content-Security-Policy": buildCsp({ dev }),
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy":
      "microphone=(self), camera=(), geolocation=(), payment=()",
  };
}

export function applySecurityHeaders(response, { dev = false } = {}) {
  // Don't clobber a stricter policy a route set for itself.
  if (!response.headers.has("Content-Security-Policy")) {
    response.headers.set("Content-Security-Policy", buildCsp({ dev }));
  }
  response.headers.set(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set(
    "Permissions-Policy",
    "microphone=(self), camera=(), geolocation=(), payment=()",
  );
}
