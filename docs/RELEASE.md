# Sealed Release — v1.0.3

ZipList is **done** at v1.0.3. Earlier seals (`v1.0.0`, `v1.0.1`, `v1.0.2`) remain on GitHub with their own artifacts. This is the amber: everything needed to restore
the live app without ever touching a dependency update.

## The seal

| Thing          | Where                                                           |
| -------------- | --------------------------------------------------------------- |
| Git tag        | `v1.0.3` (commit `e92e58b`)                                     |
| Built artifact | GitHub release asset `ziplist-v1.0.3-build.tar.gz`              |
| Deploy stamp   | live `https://ziplist.app/version.json` (seal commit `e92e58b`) |
| Node version   | `.nvmrc` = `22.22.2`                                            |
| Dependencies   | `package-lock.json` (prod tree: 0 known vulns)                  |

## Rebuild from the tag (any machine, no network surprises)

```sh
git checkout v1.0.3
npm ci                      # exact lockfile, no resolver surprises
DEPLOY_TARGET=netlify npm run build
# or the static-served artifact:
tar -xzf ziplist-v1.0.3-build.tar.gz
```

`npm run check` runs all 23 chained checks (voice, device sync, list merge,
passport, contributor flows, response parser, header parity, worker type-check,
…) without any API key.

## Restore the live app without a rebuild

The build output is a self-contained SvelteKit/Netlify bundle.

- **Stay on Netlify:** the last deploy keeps serving while the account stands.
  Pick any commit/tag from the Netlify UI or just never push.
- **Move to CHONK/Pi:** `adapter-node` is kept alongside `adapter-netlify`
  (`DEPLOY_TARGET=node npm run build`, then `node scripts/serve-node.mjs`),
  so the same tag can run as a plain Node server. `serve-node.mjs` applies the
  shared security headers to static/prerendered responses and marks
  `/version.json` no-store; if you front it with a reverse proxy, mirror those
  headers there too.
- **Artifact restore:** unpack `ziplist-v1.0.3-build.tar.gz` and serve it
  statically; all list data is in the browser (localStorage), so there is no
  database to migrate.

## What can and cannot be frozen

**Sealed by the web contract:** HTML/CSS/JS are backwards-compatible. A 2026
build still runs in 2036 browsers. No OS update kills it.

**Sealed by the lockfile:** `.nvmrc` + `package-lock.json` + `npm ci` reproduce
the build exactly. No need to touch major versions (SvelteKit 2, Tailwind 3,
daisyUI 4, Vite 6, `@google/genai` 1) unless you want a feature they unlock.

**Cannot be sealed — the voice seam:** transcription calls live Google Gemini
(`gemini-flash-lite-latest`) with the OpenRouter fallback when a key is
invalid/quota-exhausted. That is a paid third-party contract and needs a
working key + payment profile. Keys are managed in `~/.config/fleet/keys.env`
(`docs/OPS-KEYS.md`), never in this repo. If both providers are down the list
itself still works; only voice degrades (honest card, retry, no stuck spinner).

**Also external, and optional by design:** Cloudflare DO rooms (live sharing +
device sync), Square (contributor pass), Resend (email). If any is unset the
app runs solo-first with a working local list.

## Maintenance policy

- **Do not chase majors.** Only upgrade if a security advisory cannot be
  patched in range, or a new feature demands it.
- **Once or twice a year:** `npm audit fix` (never `--force`), then `npm run
check` + `DEPLOY_TARGET=netlify npm run build` before committing. Keep
  `package.json` untouched when the patch is transitive.
- **The real uptime risk is the Gemini billing account**, not the deps: keep
  the Google payment profile verified and Prepay auto-reload ON (see
  `~/.claude/projects/.../memory/gemini_billing_and_thinking_costs.md`).
