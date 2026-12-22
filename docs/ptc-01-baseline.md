# PTC-01 五工具基线与兼容契约

总表 [#40](https://github.com/klarkxy/astra-gemini/issues/40) 的第一个可先行子项 [#41](https://github.com/klarkxy/astra-gemini/issues/41)。本文固定改造前的基线：五个工具对外声明、返回结构、典型消息体积，以及一行调用与组合验证的兼容契约。后续子项（#42-#48）以本文为对照。

- 调研基线：`main` [1e84448](https://github.com/klarkxy/astra-gemini/tree/1e84448c8430ed9cae3e3f52e1a19e81cf7c18f4)
- 实测环境：Node v26.10.0 / win32；本机 `POST /mcp`，`authMode: none`，监听 `127.0.0.1`
- 装置：`test/fixtures/ptc-baseline.mjs` 创建临时 Git 项目与临时数据根。项目含 4 个带 `PTC-MARK` 的文本文件（`README.md`、`docs/guide.md`、`src/alpha.js`、`src/beta.js`）、1 个无标记对照文件、1 个被项目 deny 排除的 `sample.py`、以及默认 deny 命中的 `.env`。SDK 侧使用真实 `fs_read` 与 `ptc_fixture`（记录调用次数、可控失败、定长输出）。装置的 Git 提交使用仓库外的空全局配置、关闭系统配置，并在最后强制关闭签名，因此开发机开启签名或缺少可用签名器都不影响装置；启动失败时装置会删除自己的临时目录。
- 代码位置：`src/server.mjs` 持有五个工具声明与 `executeLocalTool`；`src/classic-rpc.mjs` 负责 `initialize`/`ping`/`tools/list`/`tools/call` 无状态分发；`src/sdk-loader.mjs` 负责权限判定与 worker 启动；`src/sandbox-runner.mjs` 在 `node --permission` 子进程内执行脚本。`src/worker-runner.mjs` 之间以 IPC 传递 SDK 调用。

## 五工具声明

`tools/list` 返回顺序即下表顺序，共五项。工具面固定为这五个，`server.mjs` 中不存在通用命令工具。

| 工具 | readOnly | destructive | idempotent | openWorld | 必填 | 可选 |
| --- | --- | --- | --- | --- | --- | --- |
| `list_projects` | true | false | true | false | — | — |
| `pull_snapshot` | true | false | true | false | `project` | `paths`、`knownHashes`、`includeContent`、`maxFiles`、`maxTotalBytes` |
| `apply_patch` | false | true | false | false | `project`、`patch` | `patchSha256`、`expectedHashes`、`dryRun` |
| `list_sdks` | true | false | true | false | `project` | — |
| `exec_verify` | false | true | false | true | `project`、`script` | `timeoutMs`、`maxOutputBytes` |

注解里 `title` 分别为 List Projects、Pull Code Snapshot、Apply Unified Diff Patch、List Verification SDKs、Execute Verification Script。`test/ptc-baseline.test.mjs` 逐项比对名称、注解、必填参数与参数集合，任何一项变动都会让测试失败，从而进入评审。

## 返回结构

`tools/call` 的旧请求格式是 `{ name, arguments }`，返回统一信封：

1. `content: [{ type: "text", text }]`，`text` 为结果的 pretty JSON。
2. 结果为对象（非数组）时附带 `structuredContent`，内容与 `text` 同源。
3. `isError` 由 `payload.ok === false` 决定；工具抛错时返回 `{ ok: false, error }` 并置 `isError: true`。

| 工具 | 结果键 |
| --- | --- |
| `list_projects` | 数组，每项 `project`、`mode`、`sdks`、`allowedScripts`、`exists`、`description`、`node`、`via`、`online`；数组载荷只走 `text` |
| `pull_snapshot` | `project`、`mode`、`source`、`bundleSha256`、`fileCount`、`changedCount`、`unchangedCount`、`deleted`、`totalBytes`、`truncated`、`skippedCount`、`skipped`、`unchangedPaths`、`files` |
| `apply_patch` | 成功为 `ok`、`dryRun`、`project`、`backupId`、`patchSha256`、`files`、`postHashes`；`dryRun` 只回 `ok`、`dryRun`、`patchSha256`、`files` |
| `list_sdks` | `ok`、`project`、`sdks`（每项含 `name`、`scope`、`title`、`description`、`functions`） |
| `exec_verify` | `ok`、`durationMs`、`truncated`、`logs`、`result`；失败时以 `error` 取代 `result` |

## 一行调用与组合验证

两条可复跑命令：

```bash
node --test test/ptc-baseline.test.mjs        # 契约与回归样本，12 项
node scripts/ptc-baseline.mjs                 # 打印声明、返回键与实测字节数
```

`npm test` 收录上述测试文件。下表为装置上的实测体积，`result` 指 JSON-RPC result 信封，`response` 指客户端收到的完整 HTTP 体（未压缩）：

| 请求 | result 字节 | response 字节 |
| --- | --- | --- |
| `tools/list` | 4331 | 4365 |
| `list_projects` | 354 | 388 |
| `pull_snapshot`（含内容） | 3648 | 3682 |
| `pull_snapshot`（`includeContent: false`） | 2653 | 2687 |
| `list_sdks`（两个 SDK） | 4259 | 4293 |
| `exec_verify` 一行调用 | 462 | 496 |
| `exec_verify` 组合验证 | 512 | 546 |

`exec_verify` 两行含 `durationMs`，数值随耗时位数浮动 1~2 字节；其余行在同输入下稳定。`pull_snapshot` 的同输入稳定性按响应内容逐字节比较，等长但内容不同的响应会被内容比较拦下（见 `test/ptc-baseline.test.mjs` 的 drift 用例）。

一行调用即 #41 指定的写法，回传 `{ ok, exists, isFile, bytes, mtime }`：

```js
return await sdk.fs_read.stat("README.md")
```

组合验证在同一入口内完成检索、筛选与汇总，回传 50 字节相对一行调用的增量：

```js
const hits = await sdk.fs_read.grep("PTC-MARK");
const files = [...new Set(hits.matches.map(match => match.file))].sort();
const stats = await Promise.all(files.map(file => sdk.fs_read.stat(file)));
return { ok: hits.ok, marked: files, totalBytes: stats.reduce((sum, stat) => sum + stat.bytes, 0) };
```

装置上回传 `marked` 为 4 个文件、`totalBytes` 为 143。一次请求内完成 1 次 grep 与 4 次 stat，文件内容留在节点侧。

## 显式返回与表达式求值（对照 go-ptc#21）

现有脚本被包进 async 函数体执行（`sandbox-runner.mjs` 的 `(async () => { script })()`），结果通道只有一个：

1. `return` 的值进入 `result`。返回 Promise 时由 async 函数体自动等待，所以 `return sdk.x.y()` 与 `return await sdk.x.y()` 结果相同；中间值仍须显式 `await`。
2. 末尾表达式、末尾赋值的结果被丢弃，`result` 为 `null`。装置上对三种写法分别验证：`return` 得到 `{ ok: true, calls: 1 }`，裸表达式与赋值均得到 `null`，且 SDK 各执行一次。
3. 旁路通道只有 `console.*`，日志进入 `logs` 数组并共享 `maxOutputBytes` 预算。没有 `emit`，也没有多输出通道。

对照 `klarkxy/go-ptc#21`：go-ptc 区分"表达式求值"与"运行程序"，自动返回只在显式选择该模式时启用。Astra 当前等价于"只运行程序 + 显式 return"，语义更窄。引入表达式模式或 `emit` 会改变现有脚本的回传语义，属新契约，须单独评审；在此之前旧脚本的输出形态保持不变。

## 三组结果

| 项目配置 | `list_sdks` | `pull_snapshot` | `exec_verify` |
| --- | --- | --- | --- |
| `readonly` | `["fs_read"]` | 正常 | `exec_verify is blocked for readonly projects.` |
| `direct` 无 SDK | `[]` | 正常 | `exec_verify requires an enabled SDK.` |
| `direct` 有 SDK | `["fs_read","ptc_fixture"]` | 正常 | 正常执行，`return 1` 回 `1` |

`readonly` 下 `apply_patch` 同样被拒（`Writes are blocked` 路径）。三种配置下 `sample.py` 与 `.env` 都从 `pull_snapshot` 结果中消失。

## 旧脚本回归样本

| 样本 | 回传 |
| --- | --- |
| 显式 `return` 对象 | `result` 为原对象 |
| 无返回 | `result: null`，`ok: true` |
| 直接 `throw` | `isError: true`，`ok: false`，`error: "bad"` |
| `console.log`/`warn` 后抛错 | `logs` 为 `['[log] start {"id":7}', '[warn] mid']`，`error` 保留 |
| 超长结果 | `truncated: true`，`result` 落在 `maxOutputBytes` 内 |
| 异步调用 | `await sdk.*` 结果可用，计数为 1 |
| 假值 `0`/`false`/`""`/`null` | 原样保留，`truncated: false` |

脚本抛错在 MCP 层表现为 `isError: true`，同时保留 `{ ok: false, error, logs, durationMs, truncated }` 结构化信封。调用方据此既能判断工具失败，也能读取部分结果。

## 计数 SDK：一次请求只执行一次

`ptc_fixture` 每次调用向项目之外的日志追加一行。五个场景各发一次 `exec_verify`，日志行数即执行次数：

| 场景 | 输出路径 | 执行次数 |
| --- | --- | --- |
| 超大对象（50 行 + 600 字节填充） | structured preview 多轮剪切 | 1 |
| 超大字符串（8000 字节） | 字符串 preview | 1 |
| BigInt 结果（`JSON.stringify` 抛错） | 回退到 `String(result)` | 1 |
| 脚本抛错 | 错误信封 | 1 |
| 语法错误 | 编译失败 | 0（SDK 未触达） |

结论：解析、序列化与输出裁剪只影响回传形态，脚本与 SDK 调用各执行一次，没有因输出方式重跑。

## 兼容契约（后续子项须保持）

1. 工具名称、顺序、注解、必填与可选参数面。
2. `tools/call { name, arguments }` 请求格式与统一信封、`structuredContent` 规则、`isError` 语义。
3. 五工具之外不新增通用命令工具。
4. 权限三态（`readonly`、`direct` 无 SDK、`direct` 有 SDK）与现有错误文案。
5. 路由与队列：`pull_snapshot`、`list_sdks` 走读通道（并发 4），`apply_patch`、`exec_verify` 走独占写通道（`src/server.mjs` 中 `createToolQueue` 的调用点）；`list_projects` 在 `routeToolCall` 入口直接聚合，不进入项目队列。
6. 输出预算与截断语义（#35 交付的 preview/structuredPreview 行为），以及 `logs` 与 `result` 分开计费。

## 现有能力与待补缺口

- **#42 按需查找 SDK 函数**：`list_sdks` 现在返回完整 `meta`（两个 SDK 实测 4259 字节），初始说明随 SDK 数量线性增长；缺少"先看函数名、再看签名"的两段式发现。
- **#43 多文件检索与汇总**：一次请求内可组合 `grep`/`stat`，聚合逻辑写在脚本里；SDK 每次返回完整结构，没有批量调用原语。
- **#44 子调用级权限、取消与队列顺序**：权限在 `exec_verify` 入口解析一次，脚本内多次 SDK 调用共用该次授权；入口处检查中止信号，运行中的脚本由 `timeoutMs` 与子进程断连结束；逐子调用取消尚缺。
- **#45 回执、预算与部分失败**：已有 `ok`/`durationMs`/`truncated`/`logs` 与 `maxOutputBytes` 预算（默认 8192，下限 3）；缺少逐调用回执与部分失败清单。
- **#46 可复用检查脚本**：没有保存脚本、参数化入口与版本固定。
- **#47 go-ptc 单入口互通**：依赖 go-ptc#6 迁入，本次未联调。
- **#48 快照与 PTC 对照**：本次是离线基线，真实 Gemini 体验按用户安排延期。

## 需要单独评审的契约变化

- 隐式表达式返回或 `emit` 多输出：改变现有脚本回传语义。
- 新增通用命令工具，或合并 `exec_verify` 与其他工具：违反 #7 五工具面。
- 改变 `tools/call` 信封、`structuredContent` 规则，或把脚本异常从 `isError: true` 改为 `false`。
- 子调用级授权、取消与逐调用回执：改变 #44/#45 的语义，按各自单据评审。
- 队列分类调整（例如让 `list_projects` 进入读通道）与输出预算默认值变更。

## 未验证范围

- 真实 Gemini 客户端、公网隧道与真实账号验收：按用户 2026-12-21 的安排延期，本次离线进行，未启动隧道。
- go-ptc、dorothy 跨仓联调：依赖 go-ptc#6 迁入。
- Linux 与 macOS 实机：本次仅 win32 实测；CI 矩阵覆盖 `ubuntu-24.04`、`windows-2025` 与 Node 25 最小兼容冒烟。
- 父子节点转发下的组合验证体积：装置只跑本机路由，子树与中继路径由现有 `test/bridge.test.mjs` 覆盖。

## 复跑

```bash
npm test                                      # 全量，含本文件新增的 12 项
node --test test/ptc-baseline.test.mjs        # 只跑 PTC-01
node scripts/ptc-baseline.mjs                 # 重新生成上表数字
```

临时目录在用例结束后删除；装置只写系统临时目录与本机 `127.0.0.1` 端口的临时服务，不触碰仓库外部数据。
