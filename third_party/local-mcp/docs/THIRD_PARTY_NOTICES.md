# Third-Party Open-Source Notices (第三方开源组件声明)

**LocalMCP** 遵循 MIT License 开源。桌面安装包与命令行包在构建或运行过程中使用了以下开源组件，特此致谢并保留各上游项目的版权与许可声明。

---

## 1. 桌面安装包内置原生二进制组件（Bundled Native Binaries）

以下组件仅随桌面安装包（`resources/bin/` 与 Electron 运行时）分发，`localmcp-cli` npm 包不包含原生二进制文件：

| 组件名称 | 固定版本 | 许可证 | 用途说明 | 上游项目 |
| :--- | :--- | :--- | :--- | :--- |
| **Electron** | `45.6.0` | `MIT` | 跨平台桌面窗口、托盘与渲染运行时 | `electron/electron` |
| **Cua Driver (`cua-driver-rs`)** | `0.73.1` | `MIT` | 后台原生无障碍树读取与无焦点桌面操控（默认关闭遥测 `CUA_TELEMETRY_ENABLED=0`，不含任何 AGPL 插件） | `trycua/cua` |
| **Everything (`voidtools`)** | `1.4.1.1032` | `MIT` | Windows 桌面端内置毫秒级本地文件名与通配符索引检索（仅监听本机 `127.0.0.1` 回环元数据接口，禁用文件下载） | `voidtools.com` |
| **cloudflared** | `2026.11.2` | `Apache-2.0` | Cloudflare Quick 与自定义域名 HTTPS 隧道客户端 | `cloudflare/cloudflared` |
| **frpc (`frp`)** | `0.72.0` | `Apache-2.0` | 自定义 FRP 内网穿透客户端 | `fatedier/frp` |

---

## 2. 服务端与 CLI 核心运行时依赖（Runtime Dependencies）

`src/` 与 `localmcp-cli` 生产环境仅保留以下 9 个精简依赖（含 4 个纯 WASM 图像轻量预览解码与 WebP 编码包，无任何原生 C++ 二进制编译依赖）：

| 包名 | 版本 | 许可证 | 用途说明 | 上游项目 |
| :--- | :--- | :--- | :--- | :--- |
| **`@jsquash/jpeg`** | `1.6.0` | `Apache-2.0` | 纯 WASM MozJPEG 解码（支持 EXIF 方向校正） | `jamsinclair/jSquash` |
| **`@jsquash/png`** | `3.1.1` | `Apache-2.0` | 纯 WASM PNG 解码（完整保留 Alpha 透明通道） | `jamsinclair/jSquash` |
| **`@jsquash/resize`** | `2.1.1` | `Apache-2.0` | 纯 WASM Lanczos3 图像按需缩放 | `jamsinclair/jSquash` |
| **`@jsquash/webp`** | `1.5.0` | `Apache-2.0` | 纯 WASM WebP 编码（远程预览轻量压缩，含 `wasm-feature-detect` SIMD 检测） | `jamsinclair/jSquash` |
| **`@modelcontextprotocol/sdk`** | `1.32.3` | `MIT` | MCP Streamable HTTP 与协议核心实现 | `modelcontextprotocol/typescript-sdk` |
| **`ajv`** | `8.20.0` | `MIT` | 工具调用参数 JSON Schema 校验 | `ajv-validator/ajv` |
| **`dotenv`** | `16.6.1` | `BSD-2-Clause` | 本地 `.env` 环境变量加载 | `motdotla/dotenv` |
| **`uuid`** | `14.0.3` | `MIT` | 会话、任务与请求唯一标识符生成 | `uuidjs/uuid` |
| **`zod`** | `4.6.7` | `MIT` | 协议结构与配置类型校验 | `colinhacks/zod` |

---

## 3. 桌面界面与打包构建依赖（UI & Build DevDependencies）

以下组件仅在前端静态编译（`desktop/renderer-dist/`）或安装包构建阶段使用：

| 包名 | 版本 | 许可证 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **`react` / `react-dom`** | `19.3.1` | `MIT` | 桌面端渲染层视图组件框架 |
| **`radix-ui`** | `1.8.1` | `MIT` | 无障碍基础交互原语组件 |
| **`tailwindcss` / `@tailwindcss/vite`** | `4.3.5` | `MIT` | 原子化样式构建工具链 |
| **`lucide-react`** | `1.86.0` | `ISC` | 矢量界面图标集 |
| **`framer-motion`** | `14.14.0` | `MIT` | 面板过渡与状态动效 |
| **`clsx` / `tailwind-merge` / `class-variance-authority`** | `2.1.1` / `3.7.3` / `0.7.1` | `MIT` / `MIT` / `Apache-2.0` | 样式类名合并与变体管理 |
| **`tw-animate-css`** | `1.4.0` | `MIT` | CSS 动画辅助类 |
| **`vite` / `@vitejs/plugin-react`** | `8.4.1` / `6.3.1` | `MIT` | 桌面前端静态资源打包器 |
| **`mdast-util-from-markdown` / `mdast-util-gfm` / `micromark-*`** | `2.1.0` / `3.1.0` / `2.x-3.x` | `MIT` | 远程工作台标准 CommonMark + GFM + CJK 友好 Markdown 静态解析打包 |
| **`electron-builder` / `rcedit`** | `26.18.0` / `5.0.2` | `MIT` | Windows NSIS / 便携版与 macOS DMG 打包签名工具 |

---

## 4. 开源协议清单与工作流设计参考（Upstream Inspirations & Specifications）

以下上游开源项目的标准协议目录、传输模式或工作流规范被适配参考（未直接捆绑其源码或二进制）：

| 上游项目 | 许可证 | 参考内容说明 |
| :--- | :--- | :--- |
| **`getpaseo/paseo`** | `Apache-2.0` | ACP 智能体扩展注册表目录参考（本仓库现已扩展至 50 款标准 ACP CLI、全量外壳层引擎 67+ 款）、Codex/OpenCode/Pi 持久双向 RPC/SSE 交互模型及 `/handoff`、`/advisor`、`/committee` 协作预设规范 |

---

各上游开源组件的完整许可证文本均归原作者所有，遵循其各自仓库公布的开源协议条款（`MIT`、`Apache-2.0`、`BSD-2-Clause`、`ISC`）。
