# AGENTS.md

构建、部署与测试命令见 [`README.md`](README.md)；零依赖、前端精确版本锁与 `src/ui.html` 单静态文件约束已由 `test/repo-hygiene.test.mjs`（`npm test`）自动检查。以下仅保留无法机械化的判断准则：

- **开发服务器监听边界**：`cd web && npm run dev` 仅监听 `127.0.0.1`，严禁加 `--host` 对外暴露（开发代理会剥离 `Origin`/`Sec-Fetch-Site` 校验头）。
- **控制台与环境变量优先级**：控制台修改的运行时设置优先于环境变量；`ASTRA_PUBLIC_URL`/`ASTRA_PUBLIC_CONSOLE` 仅作回退，`ASTRA_NODE_ID`/`ASTRA_UPSTREAM_*` 仅在 Docker 首启播种。
- **安全与敏感文件**：`token.txt`、`join-token.txt`、`admin-key.txt`、`mcp-path.txt`、`deploy/local.json` 严禁提交；`/mcp/<mcpPathToken>` 鉴权失败或关闭时一律返回 `404`，非白名单 `Origin` 返回 `403`。
- **控制台产物同步**：改动 `web/` 后必须运行 `cd web && npm run build` 同步提交 `src/ui.html`。
