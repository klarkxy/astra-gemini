# Astra Gemini（星空双子座）

基于 **Doro Mode**（持久化 JavaScript 执行窗口）、官方 `@modelcontextprotocol/sdk` Streamable HTTP + 标准 OAuth 2.1 传输层与多机星图组网的本地 MCP 代码桥接器。

> **环境要求**：Node.js `>= 25.0.0`（推荐 Node 26 LTS）；如需在 `direct` 项目上使用 `run_code`，本机需安装 [`doro`](https://github.com/klarkxy/doro) 二进制（默认自动探测 `ASTRA_DORO_BIN`、`settings.doro.binPath`、`PATH` 与 `~/.local/bin/doro(.exe)`）。

## 核心特性

- **极简双工具面（Doro Mode）**：MCP `tools/list` 仅暴露 `list_projects` 与 `run_code` 两个工具：
  - `list_projects`：发现本机与在线子树节点上的项目别名及权限模式。
  - `run_code`：仅对 `mode: "direct"` 项目开放，通过官方 MCP stdio 客户端驱动持久化 `doro mcp` 子进程在项目根目录内执行 JavaScript（支持 `inputs`、持久化 `session` 与 `timeout_ms`，自动兼容 `doro` 的 `--cap` 与 `--preset` 双轨方言）；`mode: "readonly"` 项目直接拒绝 `run_code`。
- **标准 Streamable HTTP + OAuth 2.1 传输层**：
  - 集成官方 `@modelcontextprotocol/sdk` `Server` + `StreamableHTTPServerTransport`，结合经典无状态快速路径与现代协议分发，完整支持 `OPTIONS` CORS、`POST`、`GET` SSE 通知流（带 `Mcp-Session-Id` 与 25s 保活）、`DELETE` 会话清理与 `HEAD` 探活，接受任意客户端 `MCP-Protocol-Version`。
  - 完整 OAuth 2.1 闭环：`/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration`、动态客户端注册 `/oauth/register`、PKCE S256 `/oauth/authorize`（支持粘贴完整链接自动提取密钥）与 `/oauth/token`（支持 `refresh_token` 轮换与重放吊销，HMAC 无状态令牌重启不掉线、轮换 `ASTRA_TOKEN` 立即作废）。
  - 同时兼容免 OAuth 路径密钥 `/mcp/<mcpPathToken>`、`x-secret-key` 请求头与 Bearer Token 接入；查询参数 `?secret-key=` / `?key=` 仅接受已启用且长度不少于 32 的路径密钥 `mcpPathToken`（不接受 `ASTRA_TOKEN`）。
- **多机树状组网与 P2P 代理**：支持多节点通过 `wss://…/ws/tree` 级联与直连升级，以及通过牵线服务转发 `/remote/<target>/mcp` 请求。
- **本地管理控制台（`src/ui.html`）**：内置单文件控制台，涵盖概览、接入客户端、Doro 引擎（探测状态、参数配置、活跃窗口重置）、本地项目、星图组网与自检日志。

## 快速开始

### 本地源码启动

```bash
npm install

HOST=127.0.0.1 PORT=3939 AUTH_MODE=bearer \
  ASTRA_TOKEN=<token> ASTRA_JOIN_TOKEN=<join> ASTRA_ADMIN_KEY=<admin> \
  node src/server.mjs
```

打开 `http://127.0.0.1:3939/ui` 管理项目与查看接入信息。

### Docker 启动

```bash
docker compose build
docker compose up -d
```

容器内默认不包含 `doro` 二进制；如需在容器内为 `direct` 项目启用 `run_code`，可挂载 Linux 版 `doro` 到 `/usr/local/bin/doro` 或通过 `ASTRA_DORO_BIN` 指定路径。

### Windows 托盘与便携包

- 源码启动双击 `Start-AstraGemini.cmd`（需要 Node.js >= 25）。
- 构建 Windows 便携包前先在仓库根目录执行 `npm install`（或 `npm ci`），再运行 `npm run package:windows`（输出到 `dist/`，含 `package.json`、`package-lock.json`、生产依赖 `node_modules/` 与全部 `src/*.mjs`，解压后双击 `Start-Portable.cmd` 即可离线启动）。

## 数据目录和旧版迁移

显式 `ASTRA_BRIDGE_ROOT` 优先，其次兼容 `KIMI_BRIDGE_ROOT`。`ASTRA_MODE` 控制默认布局：`source` 使用仓库根，`installed` 使用 `%LOCALAPPDATA%\AstraGemini`，`portable` 使用程序旁的 `data`，`docker` 使用 `/data`。

- 读取旧版 `projects.json`（含遗留 `sdks`/`allowedScripts`）与旧版 `settings.json`（含遗留 `globalSdkEnabled`）时自动向后兼容、不报错；下次保存项目或设置时自动清理遗留字段。旧数据目录中的 `sdks/` 与 `.bridge-backup/` 不再迁移。
- 托管的 `doro` 配置文件生成在项目工作区之外、数据目录内的隔离受限目录 `<bridgeRoot>/.doro-configs/`，项目关闭或服务退出时自动清理。
- 默认保护路径（`DEFAULT_DENY_PATTERNS`）聚焦敏感凭据文件（`.env*`、`*.pem`、`*.key`、`*secret*`、SSH 私钥等）；如需屏蔽 `.git/**` 或 `node_modules/**`，可在项目 `deny` 列表中按需添加。

## 接入客户端（Gemini / Claude / MCP CLI）

1. **标准 OAuth 2.1（推荐）**：启动公网隧道或配置固定公网 HTTPS 地址，在客户端填写 `https://<host>/mcp`，客户端自动通过 `/.well-known/oauth-protected-resource/mcp` 与 `/oauth/register` 完成动态注册和 PKCE S256 授权。
2. **免 OAuth 私密路径**：在控制台「接入客户端」启用路径密钥并确认公网探测通过后，使用 `https://<host>/mcp/<token>`。
3. **Bearer Token / Secret Key**：本地或 CLI 客户端可直接向 `http://127.0.0.1:3939/mcp` 发送 `Authorization: Bearer <ASTRA_TOKEN>` 或 `x-secret-key` 请求头；查询参数 `?secret-key=` / `?key=` 仅接受已启用且长度不少于 32 的 `mcpPathToken`（由 Docker/Windows 启动器自动生成或通过 `ASTRA_MCP_PATH_TOKEN` 配置，不接受 `ASTRA_TOKEN`）。

验证工具列表应返回 `list_projects` 与 `run_code`。

## 开发与测试

```bash
# 运行服务端、OAuth 2.1、Doro Mode 与仓库卫生测试
npm test

# 构建单文件前端控制台（产物覆盖 src/ui.html）
cd web && npm install && npm run build
```

## License

[Apache-2.0](LICENSE)
