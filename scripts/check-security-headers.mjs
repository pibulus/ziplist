// Guards against header/CSP drift between the shared policy (hooks.server.js,
// scripts/serve-node.mjs) and the static-response copy in netlify.toml.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCsp } from "../src/lib/server/securityHeaders.js";

const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
const match = toml.match(/Content-Security-Policy\s*=\s*"([^"]+)"/);
assert.ok(match, "netlify.toml must declare Content-Security-Policy");
assert.equal(
  match[1],
  buildCsp({ dev: false }),
  "netlify.toml CSP must equal the shared production CSP",
);

const hook = readFileSync(
  new URL("../src/hooks.server.js", import.meta.url),
  "utf8",
);
assert.match(
  hook,
  /securityHeaders\.js/,
  "hooks.server.js must use the shared security header policy",
);

const nodeServer = readFileSync(
  new URL("./serve-node.mjs", import.meta.url),
  "utf8",
);
assert.match(
  nodeServer,
  /getSecurityHeaders/,
  "serve-node.mjs must apply the shared security header policy",
);
assert.match(
  nodeServer,
  /no-store/,
  "serve-node.mjs must mark /version.json no-store",
);

console.log(
  "✓ security headers parity (netlify.toml == shared policy == hook/node)",
);
