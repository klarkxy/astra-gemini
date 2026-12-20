# Astra Gemini（星空双子座）

零外部依赖（仅 Node.js 标准库）的本地 MCP 桥接器：让网页端或 CLI 的 AI 客户端通过 MCP 协议读取本机项目代码、应用 unified diff 补丁，并在 `node --permission` 权限沙箱中运行白名单验证脚本。支持增量哈希去重同步、补丁乐观锁与完整性校验、gzip 传输压缩以及多机树状组网。

> **环境要求**：Node.js `>= 25.0.0`（依赖 Node 25 起支持的 `--permission` 网络隔离能力）。

## 核心特性

- **零依赖微内核**：服务端与运行时无任何第三方 npm 依赖；内置单文件本地控制台（`src/ui.html`）。
- **多接入认证与 Gemini 直连**：支持 `/mcp` Bearer Token（面向 CLI/IDE）、标准 OAuth 2.1 接入（动态客户端注册 `/oauth/register`、PKCE S256 授权码 + 刷新令牌轮换、`/.well-known/*` 元数据，未授权时返回 `resource_metadata` 挑战）以及免 OAuth 密钥接入（支持 `/mcp/<mcpPathToken>` 路径密钥及 `/mcp?secret-key=<mcpPathToken>` 查询密钥，兼容 MCP `2025-11-25` 协议协商、`HEAD` 预检与 Origin 白名单校验）；启动 Cloudflare 临时隧道后自动生成公网 Gemini 地址、执行公网回连自检，并在 QUIC 受阻时自动回退 HTTP/2。
- **权限沙箱与安全备份**：`exec_verify` 在隔离权限模型下执行；补丁应用前自动校验哈希与乐观锁，控制台提供一键备份回滚与密钥轮换。
- **多机树状组网**：支持多节点通过 `wss://…/ws/tree` 级联，优先直连、失败自动回退中继。

## 快速开始

### Windows（一键托盘）

1. 克隆或解压本仓库到任意目录。
2. 右键 `install.ps1` → **使用 PowerShell 运行**（检查 Node/Git、生成四个密钥文件、运行测试并创建桌面快捷方式）。
3. 双击桌面 **Astra Gemini**（或 `Start-AstraGemini.vbs`），托盘驻留并自动打开控制台 `http://127.0.0.1:3939/ui`。

### 手动启动 / Docker

```bash
# 本地启动（AUTH_MODE=none 仅限本机测试）
HOST=127.0.0.1 PORT=3939 AUTH_MODE=bearer \
  ASTRA_TOKEN=<token> ASTRA_JOIN_TOKEN=<join> ASTRA_ADMIN_KEY=<admin> \
  node src/server.mjs

# Docker Compose
docker compose build
docker compose up -d
```

Linux VPS 可结合 `docker-compose.host.yml` 启动后通过 SSH 隧道访问本地控制台，或使用一键部署脚本：

```bash
npm run deploy:vps -- --host <ssh> --dry-run
```

## 开发与测试

```bash
# 运行零依赖服务端/协议测试（含 OAuth 元数据、PKCE S256 闭环与安全负向用例）与仓库卫生检查
npm test

# 构建单文件前端控制台（产物覆盖 src/ui.html）
cd web && npm install && npm run build
```

## License

[Apache-2.0](LICENSE)
