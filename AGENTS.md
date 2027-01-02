# AGENTS.md

Build, deploy, and test commands live in [`README.md`](README.md). Exact root dependency pins (`@modelcontextprotocol/sdk`, `zod`), exact `web/` version pins, and single `src/ui.html` asset invariants are enforced by `test/repo-hygiene.test.mjs` (`npm test`). Irreducible judgment calls only:

- **Dev server binding**: Keep `cd web && npm run dev` bound strictly to `127.0.0.1`; never pass `--host` (the dev proxy strips `Origin`/`Sec-Fetch-Site` headers).
- **Config precedence**: Console-edited runtime settings override environment variables; `ASTRA_PUBLIC_URL`/`ASTRA_PUBLIC_CONSOLE` are fallbacks only, and `ASTRA_NODE_ID`/`ASTRA_UPSTREAM_*` seed Docker first-boot only.
- **Doro config strictness**: `doro mcp --config <path>` strictly rejects unknown JSON fields; always disable archiving via `"archive": { "disabled": true }` (never a top-level `"no_archive"` key), and match CLI dialect (`host_caps` vs `presets`).
- **Auth & secrets**: Never commit `token.txt`, `join-token.txt`, `admin-key.txt`, `mcp-path.txt`, `oauth-state.json`, `.doro-configs/`, or `deploy/local.json`. Return `404` for invalid/disabled `/mcp/<mcpPathToken>` and keep `/ui` / `/api/*` admin isolation strict. When `AUTH_MODE=none`, `/mcp` rejects `Sec-Fetch-Site: cross-site` and any `Origin` other than `http://` loopback matching the listener or request `Host` port (or the configured `publicUrl` origin) with `403` and never emits `Access-Control-Allow-Origin: *`; when `AUTH_MODE=bearer` (default), `/mcp` preserves standard LocalMCP `Access-Control-Allow-Origin: *` CORS headers so Gemini App and external MCP clients connect reliably.
- **Console artifact sync**: Run `cd web && npm run build` and commit the rebuilt `src/ui.html` whenever `web/` changes.
