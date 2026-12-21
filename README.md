# Astra Gemini（星空双子座）

零外部依赖（仅 Node.js 标准库）的本地 MCP 桥接器：让网页端或 CLI 的 AI 客户端通过 MCP 协议读取本机项目代码、应用 unified diff 补丁，并在 `node --permission` 权限沙箱中运行白名单验证脚本。支持增量哈希去重同步、补丁乐观锁与完整性校验、gzip 传输压缩以及多机树状组网。

> **环境要求**：Node.js `>= 25.0.0`（依赖 Node 25 起支持的 `--permission` 网络隔离能力）。

## 核心特性

- **零依赖微内核**：服务端与运行时无任何第三方 npm 依赖；内置单文件本地控制台（`src/ui.html`）。
- **多接入认证与 Gemini 直连**：支持 `/mcp` Bearer Token（面向 CLI/IDE）、标准 OAuth 2.1 接入（动态客户端注册 `/oauth/register`、PKCE S256 授权码 + 刷新令牌轮换、`/.well-known/*` 元数据，未授权时返回 `resource_metadata` 挑战）以及免 OAuth 密钥接入（支持 `/mcp/<mcpPathToken>` 路径密钥及 `/mcp?secret-key=<mcpPathToken>` 查询密钥，兼容 MCP `2025-11-25` 协议协商、`HEAD` 预检与 Origin 白名单校验）；启动 Cloudflare 临时隧道后执行公网回连自检，通过私密路径探测后提供 Gemini 地址，并在 QUIC 受阻时自动回退 HTTP/2。
- **权限沙箱与安全备份**：`exec_verify` 在隔离权限模型下执行；补丁应用前自动校验哈希与乐观锁，控制台提供一键备份回滚与密钥轮换。
- **多机树状组网**：支持多节点通过 `wss://…/ws/tree` 级联，优先直连。确认请求尚未发送时可回退中继。发送后若未收到结果，桥接器会报告结果未确认，请核对目标状态后再决定是否重试。

## 快速开始

### Windows x64 便携包

用 PowerShell 的 `Get-FileHash -Algorithm SHA256 文件名.zip` 对照同名 `.sha256`。完整解压到当前用户可写的空目录，双击 `Start-Portable.cmd`。首次启动项目列表为空。重复启动同一便携数据目录会唤起该目录的托盘。若其他服务占用 3939，便携版会提示冲突并退出，已有服务继续运行。退出托盘后可连同 `data` 一起移动，项目源码仍使用原路径。该目录包含身份与密钥，请勿转发使用过的目录。

包内已有 Node.js 和 cloudflared。缺少 Git 时仍可使用控制台和本地读取。应用补丁、Git 和 worktree SDK 需要安装 [Git for Windows](https://git-scm.com/download/win) 并重启托盘。其他开发工具按项目需要另装。

本地构建使用 Node 26 LTS，在仓库根运行 `npm run package:windows`。首次从 `packaging/windows/runtime.json` 指定的地址下载程序与许可证到 `.portable-cache/`。每次构建校验 SHA256，校验失败时先核实上游文件与版本。启动器取自本仓库，按 CRLF 校验。控制台直接使用已构建的 `src/ui.html`，更新前端依赖时同步核对 `packaging/windows/console-licenses.txt`。

`dist/` 下生成同名运行目录、ZIP、内容清单和 ZIP 摘要。安装版可直接取运行目录并指定 `ASTRA_MODE=installed`。清单记录除清单自身外的全部文件。构建输出盘需支持硬链接。再次构建可用 `npm run package:windows -- dist/second` 指定新目录，避免覆盖已有数据。

### Windows（一键托盘）

双击 `Start-AstraGemini.cmd`。托盘确认本次启动的服务就绪后，会打开本地控制台 `http://127.0.0.1:3939/ui`。

- 源码启动需要 Node.js 25 或更高版本，推荐 26 LTS。需要桌面快捷方式时，右键 `install.ps1`，选择**使用 PowerShell 运行**。脚本检查权限参数、初始化数据并创建快捷方式。
- Windows 发行目录使用 `runtime\node.exe` 和 `runtime\cloudflared.exe`。启动器发现 `runtime` 目录时默认使用便携模式，安装版启动时设置 `ASTRA_MODE=installed`。
- 本地读取可直接使用。应用补丁和使用 Git SDK 需要 Git for Windows。使用 Cloudflare 隧道需要 cloudflared。源码用户安装这些工具后，请重新启动托盘。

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

## 数据目录和旧版迁移

显式 `ASTRA_BRIDGE_ROOT` 优先，其次兼容 `KIMI_BRIDGE_ROOT`。启动器通过 `ASTRA_MODE` 选择布局。桌面快捷方式保留安装时的布局和显式数据目录。便携版默认按程序位置查找 `data`，搬迁后重新创建快捷方式。直接双击 `Start-AstraGemini.cmd` 使用当前环境和上文的自动布局规则。源码默认 `source`，沿用仓库根目录。安装版 `installed` 使用 `%LOCALAPPDATA%\AstraGemini`，便携版 `portable` 使用程序旁的 `data`，Docker 使用 `/data`。升级只更新程序和内置 SDK。自定义 SDK 放在数据目录的 `sdks/global` 和 `sdks/projects/<项目名>`，同名时项目配置优先，其次是用户全局 SDK。

1. 退出旧托盘并停止服务。安装版和便携版首次启动会查找程序旁的旧数据，安装版也检查已有便携目录。若有多份来源，用 `ASTRA_MIGRATE_FROM` 指定其中一个，并选择空目标。迁移完成后清除该变量。已有版本记录的目标会拒绝再次显式迁移，即使来源相同。项目源码仍留在原位置。
2. 启动前可运行 `node src/data-root.mjs`，按同样的环境配置执行迁移并输出目标路径。程序先复制到目标旁的 `.incomplete-*` 临时目录，逐文件校验成功后原子重命名为 `.backup-*` 正式备份，再从备份暂存并发布目标。目标内 `.astra-data.json` 记录数据版本和备份名。请妥善保管含密钥的原件与备份。
3. 中断后请停服并从原目录重试。`.incomplete-*` 是未完成的备份，`.stage-*` 是尚未发布的目标。两者均不能直接启动或作为迁移来源。若目标发布失败，已验证的 `.backup-*` 仍保留。恢复时将该正式备份设为 `ASTRA_MIGRATE_FROM`，另选空目录作为目标。遇到较新版本，请改用相应版本的程序。

## 接入 Gemini Web

1. 在控制台启动公网隧道，或在「星图组网」设置固定公网 HTTPS 地址。使用反向代理时，将 `/mcp/*` 的 `GET`、`HEAD`、`POST`、`OPTIONS` 转发给 Astra，保留路径和 `Accept` 请求头。允许 `HEAD /health`，并将两条路由的 `X-Astra-Probe` 请求头转发给同一个 Astra 实例。保留公网 Host 或改写为 `127.0.0.1:<监听端口>`。请在访问日志中隐藏密钥路径。
2. 在「接入客户端」启用免 OAuth 密钥路径。公网探测通过后，复制 `https://<host>/mcp/<token>`。完整地址就是凭据，请勿公开。若无法复制，请按页面提示检查公网地址、隧道和密钥开关。仅 `/health` 正常不足以确认私密路径可用。
3. 在 Gemini 的 **Settings → Connected Apps → Add custom app** 粘贴地址，留空 **Advanced** 并保存。域名变化或路径密钥轮换后，请重新复制并更新应用地址。
4. 刷新 Gemini，重新打开应用，确认能看到 5 个工具。在新对话中要求调用 `list_projects`，核对返回的项目别名。

控制台分别显示公网可达、初始化成功、工具已发现和工具调用成功。各阶段只反映当前私密地址上的观测，无法证明客户端身份。自检、探测和失败的调用均不计为工具调用成功。

## 验证脚本与并发

`tools/list` 固定返回五个工具。调用 `list_sdks` 查看项目当前允许的 SDK。执行 `exec_verify` 时，工作进程重新检查权限并读取模块元数据。内置 SDK 在首次调用时创建实例。自定义 SDK 可声明 `meta.lazy = true`，以 `meta.functions` 的键为完整方法清单。旧模块继续按实例导出的方法挂载。

每个桥接实例在目标节点按到达顺序调度项目操作。快照和 SDK 列表最多四路并发，补丁和验证脚本独占执行，后到的读请求等待已排队的写请求。树转发和远程安全通道在目标节点最多排队 4 秒。HTTP 断开会沿连接逐跳取消对应的排队请求，通道关闭会取消该通道上所有等待中的请求。逐请求取消需要转发链路上的节点都支持取消消息。已开始的写入沿用原有完成或超时流程，脚本副作用无法自动撤销。

脚本内只有 `meta.functions.<方法名>.readOnly === true` 的方法可四路并发，其余方法串行。逐项收集成功值和异常可用 `await Promise.allSettled([...])`。SDK 返回值可在脚本内完整处理。最终结果或异常消息与日志数组分别按 `maxOutputBytes` 计算 JSON 的 UTF-8 字节数（默认 8192，最低 3）。超限时返回首尾预览并标记 `truncated`，完整输出不落盘。

## 开发与测试

```bash
# 运行零依赖服务端/协议测试（含 OAuth 元数据、PKCE S256 闭环与安全负向用例）与仓库卫生检查
npm test

# 构建单文件前端控制台（产物覆盖 src/ui.html）
cd web && npm install && npm run build
```

## License

[Apache-2.0](LICENSE)
