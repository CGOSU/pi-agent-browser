# 会话记录

本文件按时间追加每次工作的完成内容、实际验证和遗留问题，不记录敏感信息或未经验证的结果。

## 记录格式

每次记录应包含日期、完成内容、实际验证及遗留问题。

## 会话

### 2026-12-12 独立读取与增量快照对照

- macOS、agent-browser 0.45.0，`TEST_CHROME="<本地 Chrome for Testing 可执行文件>" pi --no-extensions --no-skills --no-session --mode rpc -e ./tests/url-read.ts </dev/null`。本地同一 Markdown 两次对照，独立读取 132/113 ms、Chrome 启动 0 次；冷 `open` 加 `read` 4062/2827 ms。仅计工具执行，不含模型，不能外推到公网或热会话。
- 同一会话多步仅启动一次 Chrome。61 个控件首次、无变化、Save → Saved、强制完整、局部快照分别为 1746、22、305、1747、26 字节。首次另设 `TEST_SCREENSHOT` 到新文件，查看 PNG 确认渲染文本及 Saved。另开并发会话验证合成登录隔离，调用注册的 `agent_settled` 处理器后无残留。未验证 Windows 真机、实际 Dock 动画或模型选择频率。
- 同一 Pi 命令换用 `tests/delayed-form.ts`，正常、缺失、慢反馈的拆分和批量路径均只提交一次。`node --test --test-reporter=dot tests/agent-browser-cli.test.js tests/properties.test.js tests/persistence.test.js` 46 项通过；`git diff --check` 通过。

### 2026-12-12 macOS Dock 轻微伸缩调查

- macOS arm64、Pi 1.10.0、agent-browser 0.45.0，Chrome for Testing 与 Headless Shell 均为 156.0.8078.73。临时 `node run.mjs` 通过 13 个独立 Pi RPC 进程调用实际扩展和 CLI，使用本地页面、临时 Profile 和合成登录状态。两者各自的页面交互、截图和关闭重开后状态保留均正常。
- `./dock` 通过 NSWorkspace 多次采到 Chrome 从普通应用转为禁止激活（0→2），可能引起 Dock 伸缩；Shell 仅采到 2→1。无辅助功能权限，窗口尺寸采样无法区分 Dock 可视区域，未直接验证伸缩。
- Chrome 已持锁时第二实例被隔离；Shell 两个进程同时使用同一 Profile，未见 `SingletonLock`，第二实例读到了合成 Cookie。用 Shell 打开 Chrome 创建的测试 Profile 时能读到 Cookie，但未读到 localStorage。另做同时启动测试，两者均出现 `about:blank`，Chrome 还有一次 CDP detached（退出 1）。这些结果仅限本次环境。
- 因隔离与状态兼容性验证失败，本机不启用 Shell，Dock 伸缩未解决。自建会话及专用临时目录已清理，未改用户 Profile 或配置。

### 2026-12-12 延迟表单与抢锁回归

- macOS、Pi 1.10.0、agent-browser 0.45.0。按 [README](../README.md#开发验证) 运行 tests/delayed-form.ts：分步 → 批量（调用数 / 总毫秒）：正常 3/136 → 1/122，缺标志 3/2485 → 2/744，慢响应 3/1249 → 1/1258。每组另有一次 open + snapshot 准备，最后共用一次 close，临时 Profile 已删除。六组分别读到对应路径的新 receipt，服务端各一次 POST。缺标志分别在 2480、729 ms 超时，再只读核对。
- 缺标志差值主要来自显式 700 ms 与本地默认 2400 ms 的差异；慢响应保留默认。批量减少工具往返，成功耗时有波动，不推算历史或线上节省。
- 首次 profile.ts 预检通过、抢锁断言失败（RPC 退出 0，不代表断言通过），按 PID 与临时目录核实后关闭两个测试持有者。node --test --test-name-pattern='partial batch|failed launch cleanup' tests/agent-browser-cli.test.js 新增 JSON 抢锁回归先失败，修复后两项通过。重跑临时 RPC check、retire、feedback、profile，均输出 PASS，包含命名及原生 Profile 的预检和抢锁。
- npm test 43 项通过，Pi 扩展加载、npm pack --dry-run（6 文件）、git diff --check 通过。未实测 Windows、Linux。

### 2026-12-12 批处理反馈

- 原实现新增 batch feedback 用例失败：details.error 保存整段含命令的响应。修复后执行 node --test tests/{agent-browser-cli,properties}.test.js。
- 临时 feedback.ts（Pi 1.10.0 RPC、CLI 0.45.0、本地 HTTP）检查第三步超时、成功页面、68 列渲染、截断、隔离提示、普通截图及关闭。取消和输出上限由受控执行结果覆盖，未实际耗尽 Pi 缓冲区。

### 2026-12-12 退役 qr 与内部包装

- 合并命令位置和会话选项识别；删除仅测试使用的路径与配置包装，改测解析器和持久化状态入口。
- 原实现 node --test --test-name-pattern="command guards" tests/agent-browser-cli.test.js 在 qr 断言失败。修改后 node --test tests/{agent-browser-cli,properties,persistence}.test.js 42 项通过。
- macOS Pi 1.10.0 RPC 临时扩展 retire.ts + CLI 0.45.0：四种旧调用均无 CLI 执行，本地 HTTP 普通截图返回图片和路径并关闭；检查 Pi Text 68 列实际渲染的拒绝提示和保存路径。

### 2026-12-12 Profile 回退隔离

- 原实现新增的首条失败提示、模拟环境继承两项回归均失败，真实原生环境回退报 Chrome 21。修复后 node --test tests/{agent-browser-cli,properties,persistence}.test.js 45 项通过，含外部会话保护。
- macOS Pi 1.10.0 RPC 临时扩展 profile.ts、CLI 0.45.0 与本地 HTTP 页面：命名和原生临时 Profile 均通过同进程预检及预检后另一实例抢锁。批次第二步失败与成功提示均无路径；localStorage 标记互不可见，释放后新会话读回原值，配置及宿主变量不变，settle 后会话列表无测试身份。未实测 Windows、Linux。

### 2026-12-12 启动回退与关闭补偿

- `agent-browser 0.45.0` 实测：部分成功的 `batch --bail` 将页面结果写入 stdout，在 stderr 报 `✗ Command 3: ...`；真实 Profile 竞争则 stdout 为空，stderr 以 `✗ Auto-launch failed: Chrome exited early (exit code: 21)` 开头。两者退出码均为 1。
- `node --test --test-name-pattern='partial batch|failed launch cleanup' tests/agent-browser-cli.test.js` 原实现两项失败；修复后 `node --test tests/agent-browser-cli.test.js tests/properties.test.js` 36 项通过，`git diff --check` 通过。macOS Pi 1.10.0 RPC 临时扩展调用注册工具及真实 pi.exec，隔离本地页面标题含锁关键词，批次末步失败，服务端仅收到一次主页请求，settle 后会话消失。

### 2026-12-11 Profile 锁冲突自动避让与残留守护进程清理

- 完成：
  - 在 `extensions/persistence.js` 新增 `isProfileLocked`：POSIX 通过 `readlinkSync` 解析 `SingletonLock`（`<hostname>-<pid>`）并用 `process.kill(pid, 0)` / `SingletonSocket` 区分存活 Chrome 占用与崩溃残留锁；Windows 通过只读打开 `lockfile` 检测 Chrome 独占文件句柄。
  - 在 `extensions/index.ts` 增加三层锁冲突保护：同进程活跃会话占用检测、跨进程磁盘锁预检、以及启动竞态命中 `SingletonLock` / `ProcessSingleton` / `exit code: 21` 时的自动回收重试；冲突会话自动回退为独立临时配置，仅在首条命令结果与有 UI 会话中提示且不暴露 `AGENT_BROWSER_PROFILE` 路径；首次 `Auto-launch failed` 失败时立即 `close` 清理无浏览器的空守护进程。
  - 补充 `tests/persistence.test.js`、`tests/agent-browser-cli.test.js` 与 `tests/properties.test.js`（新增跨平台锁判定属性测试与多实例并发锁竞态状态机属性测试），同步更新 `README.md`、`docs/current-state.md`、`docs/decisions.md` 和 `docs/pitfalls.md`。
- 验证：
  - `npm test`：42 项全部通过（0 失败、0 跳过）。
  - `node --check extensions/agent-browser-cli.js && node --check extensions/persistence.js`、`pi -ne -e ./extensions/index.ts --help`、`npm pack --dry-run`、`git diff --check` 均通过。
  - macOS 本机真实 Chrome for Testing（156.0.8078.73）与 agent-browser（0.40.0）多实例并发验证：实例 1 占用命名 Profile `finance-order-lookup` 打开 `about:blank` 期间，同实例 `--session order-action-audit-trace` 与独立实例 2 `--session order-action-audit-trace` 均自动回退并成功并发启动独立浏览器，`agent_settled` 后 3 个会话全部清理完毕；另实测 `SIGKILL` 崩溃残留 `SingletonLock` 不会被误判为活跃占用，Chrome 可正常接管原持久化 Profile。
- 遗留：未在 Windows 真机运行 `lockfile` 独占句柄实机测试（已通过注入文件错误码覆盖 `ENOENT`/`ENOTDIR`/`EBUSY`/`EPERM` 分支）。

### 2026-12-09 重构、原生二进制解包与属性测试

- 完成：
  - 将 `extensions/` 总行数由 788 行精简至 382 行（-51.5%，非空非注释 SLOC 693 → 342，-50.6%），保持所有导出接口和现有测试兼容。
  - 在 `extensions/agent-browser-cli.js` 增加 `agent-browser.js` 包装脚本到同目录原生二进制的直接解包；消除每条命令对 PATH 的重复扫描与 `resolveBrowserProfile` 的重复文件探测；`cleanup` 改为并发关闭并加防重入锁。
  - 修复隐式不变量审计发现的 11 类反例：大小写 `BATCH "close --all"` 绕过、前导全局参数（如 `--headed close` / `--headed qr` / `--json screenshot`）漏判、空引号命令 `""` 绕过、多行或含 ANSI 颜色的截图路径提取失败、空白 `AGENT_BROWSER_SESSION`/`AGENT_BROWSER_NAMESPACE`、PATH 目录同名与 `"%~dp0\\"` 误判、Windows 大小写 `Path` 与引号 PATH、仅设置 XDG 变量时仍强依赖 `HOME`、以及 Windows 保留设备名作为 Profile 名称。
  - 新增 `tests/properties.test.js`（15 组确定性随机属性测试，覆盖历史提交中所有已修复缺陷与多实例会话状态机），并接入 `npm test`。
- 验证：
  - `npm test`：37 项全部通过（原 22 项 + 15 组属性测试），0 失败、0 跳过。
  - `node --check extensions/agent-browser-cli.js && node --check extensions/persistence.js`、`pi -ne -e ./extensions/index.ts --help`、`npm pack --dry-run`、`git diff --check` 均通过。
  - macOS 本机实测（agent-browser 0.40.0，中位数）：`--version` 102.68 ms → 2.08 ms（49.4x）；热会话 `get title` 123.8 ms → 4.9 ms（25.3x）、`snapshot -i` 131.2 ms → 13.3 ms（9.9x）、`open about:blank` 155.2 ms → 17.9 ms（8.7x）、三步热操作合计 406.6 ms → 36.2 ms（11.2x，配合 `batch --bail` 为 30.5 ms / 13.3x）；冷启动首开 Chromium 604.2 ms → 516.7 ms（受限于浏览器进程启动下限）。
- 遗留：未在 Windows 真机运行；端到端任务仍受模型往返和 Chromium 冷启动下限约束。

### 2026-12-09 页面调试优化对照

- 沿用下方[分段计时](#2026-12-09-页面调试分段计时)的模型、思考档位、本地 HTTP 表单及验证方式，每次使用新 Profile。先按逐步、批处理、批处理、逐步的顺序测试，再测两次带等待条件的批处理。所有运行均校验了服务端实收字段、工具读到的随机回执和模型最终回答。

| Pi 执行方式 | 每次模型请求数 | 两次任务耗时（秒） |
| --- | ---: | ---: |
| 逐步操作 | 7 | 13.689、13.685 |
| 批处理后直接读页面 | 5 | 15.747、13.770 |
| 批处理并等待结果元素 | 4 | 9.757、9.981 |

- 带等待的两批命令分别执行 `open → snapshot -i` 和 `fill → click → wait main → get text body`，最后单独 `close`。直接读取的两轮都额外执行了 `get`，复现见[批处理点击后可能读到旧页面](pitfalls.md#2026-12-09-批处理点击后可能读到旧页面)。表中按 `agent_start` 到 `agent_end` 计时，包含最终答复。
- 另用固定定位器直接脚本化执行 `agent-browser batch --bail`，在同一批中打开、读快照、填写、提交、等待和读取回执，单独执行 `close`。三次新会话从启动 CLI 到关闭完成分别用时 0.950、0.893、0.950 秒，字段及随机回执均通过校验。此组跳过 Pi 和模型，反映已知步骤的重复执行成本。本次未对 Chrome DevTools MCP 测速。

### 2026-12-09 页面调试分段计时

- 在 macOS 上从临时目录启动 `pi --mode json -p --no-session -ne -ns -nc -np --no-mcp --no-themes --no-approve -e <仓库>/extensions/index.ts --tools browser <任务>`。本地 HTTP 表单接收指定文本后生成随机回执。使用临时浏览器 Profile，同一会话内每轮模型只发一条命令。服务端收到正确字段，浏览器读到回执，模型最终答复与回执一致，`close` 成功。
- 本次模型为 `gpt-6.2-sol`，思考档位 `medium`。Pi JSON 事件中每个助手消息的 `message.durationMs`（模型请求往返）和对应的 `tool_execution_end.durationMs`（浏览器工具执行）如下。按工具调用 ID 配对，另用单调时钟核对事件顺序和总耗时。

| 操作 | 模型往返（ms） | 浏览器工具（ms） |
| --- | ---: | ---: |
| 打开表单 | 2744 | 747 |
| 读取交互快照 | 1496 | 192 |
| 填写字段 | 2018 | 150 |
| 点击提交 | 1731 | 155 |
| 读取回执 | 1227 | 166 |
| 关闭会话 | 1593 | 329 |
| 回复回执 | 1309 | — |
| 合计 | 12118 | 1739 |

- `agent_start` 到 `agent_end` 共 13.878 s，模型往返占 87.3%，浏览器工具占 12.5%，其余约 0.021 s。启动 Pi 到进程退出共 16.522 s，其中进入任务前 0.326 s、任务结束到进程退出 2.318 s。这是单次本地表单测量，未覆盖公网导航或截图。

### 2026-12-09 浏览器命令耗时排查

- 在 macOS 上用 agent-browser 0.40.0 和临时 Profile 连续测了三轮。每轮使用独立的 `--session`，记录从启动 CLI 到命令返回的实际耗时。
- 三轮中位数分别为首次 `open about:blank` 591 ms，同会话再次 `open about:blank` 125 ms，`snapshot -i` 117 ms，`get title` 107 ms，`close` 211 ms。各轮均正常关闭。
- 空白页测量只覆盖本机 CLI 和浏览器。包含模型和 Pi 工具调度的测量见[页面调试分段计时](#2026-12-09-页面调试分段计时)。

### 2026-12-06 跨平台路径测试

- 修复下方记录的两项失败。CLI 测试覆盖含空格的目录、多项 Windows PATH 和两种 `%~dp0` 后缀写法。Profile 文件读写改用本机临时路径，保留 Windows 与 POSIX 的路径格式断言。原因见 [跨平台路径陷阱](pitfalls.md#2026-12-06-模拟平台与本机文件路径)。
- macOS、Node 26.13.1 下，`npm test` 的 22 项测试全部通过，无跳过。`node --check extensions/agent-browser-cli.js` 和 `git diff --check` 通过。未在 Windows 真机运行。

### 2026-12-06 浏览器会话清理

- 给 Pi 的 `browser` 工具增加按任务关闭和显式保留，见 [使用说明](../README.md#浏览器会话与自动关闭)。
- 在 macOS 的临时目录运行 `node --test <仓库>/tests/*.test.js`，修改前 15 项通过、2 项失败，修改后 20 项通过、同样 2 项失败。失败项分别在模拟 Windows 时用本机路径查找 npm shim、用本机分隔符断言默认 Profile 路径。本次未更改这两个用例。
- `pi -ne -e ./extensions/index.ts --help` 和 `git diff --check` 通过。用 Pi 1.8.0 的扩展加载器、agent-browser 0.40.0 和临时 Profile 打开 `about:blank`，调用已注册的 `agent_settled` 处理器后，通过 `session list` 确认命名会话消失。另验证 `keep` 后会话仍在，显式 `close` 后消失。

### 2026-10-28（扫码登录截图区域约束）

- 完成：在项目协作规范和 browser 工具描述中增加扫码截图约束：仅返回二维码及少量留白；无法裁剪时明确报告，不展示整页。记录当前 `browser qr` 尚为未裁剪截图别名。
- 验证：`git diff --check` 通过。
- 遗留：尚未实现二维码定位和裁剪，因此当前 `browser qr` 不可用于返回扫码登录截图。

### 2026-09-07（缺失 agent-browser 的可见提示）

- 完成：browser 工具在执行前检查 PATH；找不到 `agent-browser` 时，有 UI 的 Pi 会话会显示错误通知，工具结果也返回安装指引；无 UI 时仍返回可读错误。每次调用重新检查，不自动安装。
- 验证：新增缺失 CLI 提示、UI/无 UI 错误返回和安装后重试的针对性测试通过（1 项）；`git diff --check` 通过。完整运行 `node --test tests/agent-browser-cli.test.js` 时 9 项通过、1 项失败：Windows npm shim 路径用例在 macOS 上未通过。
- 遗留：Windows npm shim 路径用例在当前 macOS 环境失败，未在本次修改；完整测试结果不全通过。

### 2026-09-01（二维码 TUI 降级提示）

- 完成：确认 `browser qr` 实际返回 `text,image`，并在文本结果中附带 PNG 保存路径；但 Pi TUI 仅在 Kitty/iTerm2 图像协议终端中绘制图片；不支持图片的终端此前错误地提示“scan the image below”。现在显示 PNG 保存路径和明确的降级原因；Pi 设置关闭图片显示时单独提示。
- 验证：`npm test`（8 项通过）；`node --check extensions/agent-browser-cli.js`；`pi -ne -e ./extensions/index.ts --mode json --no-session "reply with OK"`；`git diff --check`。
- 遗留：Windows Terminal、VS Code 集成终端等仍不能在 TUI 内直接绘制二维码；需打开保存的 PNG 或改用支持 Kitty/iTerm2 的终端。

### 2026-08-31（命名 Profile 持久化）

- 完成：新增用户级命名 Profile 配置与安全名称校验；接入 `browser persist on <name>|off|status`，统一为 browser 命令和 session shutdown close 注入 Profile；切换在 close 后生效；补充多站点、安全和性能文档。
- 验证：`npm test`（6 项通过）；`node --test tests/agent-browser-cli.test.js tests/persistence.test.js`（12 项通过）；`pi -e ./extensions/index.ts --help`；`git diff --check` 均通过。
- 遗留：网站主动注销、Cookie 过期或设备风控时仍需重新登录；尚未发布新的 npm 版本。

### 2026-08-31（扫码登录二维码）

- 完成：增加 `browser qr [--full]` 命令别名，调用 agent-browser 截图并以内嵌图片返回；更新 README、当前状态和设计决策。
- 验证：`npm test`（4 项通过）；`node --check extensions/agent-browser-cli.js`；`pi -e ./extensions/index.ts --help`；`git diff --check` 均通过。
- 遗留：二维码识别不自动化，需要在扫码登录页面显式调用 `browser qr`。

### 2026-08-07

- 完成：初始化 Git 仓库，设置 `main` 分支及 `origin` 远程地址。
- 验证：`git remote -v` 已显示目标地址；待提交并推送。
- 遗留：无。

### 2026-08-07（README）

- 完成：将 README 重写为中文，保留安装、使用、命令、环境要求和许可证说明，删除项目无关的功能宣传与示例内容。
- 验证：检查 `git diff -- README.md`；文档变更已确认。
- 遗留：工作区已有未跟踪文件 `actual-bilibili-clean.png`，未处理。

### 2026-08-07（查看方式）

- 完成：为 `browser` 工具增加查看策略：优先使用 `snapshot -i` 和 `get text`，仅在需要视觉信息时使用截图。
- 验证：执行 `git diff --check`，通过。
- 遗留：未提交。

### 2026-08-07（优化）

- 完成：修复截图路径解析、支持带引号参数、缓存依赖检查、校验空命令，并更新 npm 仓库元数据与 README 查看策略。
- 验证：通过参数解析 4 个用例、截图路径解析 2 个用例、`npm pack --dry-run` 和 `git diff --check`。
- 遗留：未提交。

### 2026-08-09（Obscura MCP）

- 完成：将浏览器执行后端改为 Obscura MCP；新增 stdio JSON-RPC 客户端，支持启动、握手、串行调用、取消、超时、进程清理和 MCP 图片转换；保留常用 `browser` 命令接口。
- 完成：增加 Node 内置测试，覆盖命令映射、Windows 可执行文件选择、MCP 握手、并发串行化和图片结果转换。
- 验证：通过 `npm test`、真实 Obscura smoke test、`npm pack --dry-run` 和 `git diff --check`。
- 遗留：暂不支持完整页面截图和 Chromium 回退。

### 2026-08-09（真实集成测试）

- 完成：新增 `tests/obscura-integration.test.js`，默认跳过，设置 `PI_OBSCURA_INTEGRATION=1` 后使用本地 Obscura 和本地 HTTP 页面验证导航、交互引用、中文填写、JavaScript 取值和 PNG 截图。
- 验证：默认 `npm test` 为 5 项通过、1 项跳过；使用 Obscura v0.2.0 Windows x64 渲染版运行集成测试，6 项全部通过。
- 遗留：暂不支持完整页面截图和 Chromium 回退。

### 2026-08-10（可用性检查）

- 完成：检查当前环境中的测试、打包和浏览器启动条件。
- 验证：`npm test` 通过 5 项、跳过 1 项；`npm pack --dry-run` 和 `git diff --check` 通过。当前环境未找到 `obscura`、`obscura.exe` 或 `PI_OBSCURA_PATH`，实际 `browser open https://example.com` 无法启动。
- 遗留：安装 Obscura 渲染版并加入 PATH，或设置 `PI_OBSCURA_PATH` 后，才能进行真实浏览器验证。

### 2026-08-10（Obscura 路径复核）

- 完成：确认 Obscura 0.2.0 已安装于 `D:\tools\obscura\obscura.exe`。
- 验证：设置 `PI_OBSCURA_INTEGRATION=1 PI_OBSCURA_PATH='D:\tools\obscura\obscura.exe'` 后运行 `npm test`，6 项全部通过。
- 遗留：当前 Pi 进程环境仍未继承该路径，因此内置 `browser` 调用仍需重启 Pi，或在启动 Pi 前配置 `PI_OBSCURA_PATH`。

### 2026-08-10（Vite 开发页复核）

- 完成：使用 `browser open http://127.0.0.1:5173` 复核本地 Vite 页面。
- 验证：私网访问已通过，但 Obscura 0.2.0 退出 code 101；直接捕获 stderr 确认为处理 `/@vite/client` 时的 `Module already evaluated` 断言。静态本地页面集成测试仍通过。
- 遗留：当前需使用生产构建/静态预览，或等待 Obscura 修复 Vite HMR 模块兼容性。

### 2026-08-18（PinchTab 双后端）

- 完成：增加跨平台用户配置、PinchTab HTTP 客户端、自动后端健康选择与会话锁；保留 Obscura MCP，并在工具描述中明确失败时不改用 Playwright/Chrome。增加 PinchTab 默认跳过的真实本地页面集成测试。
- 验证：`npm test`：21 项中 19 项通过、2 项明确跳过；`npm pack --dry-run`：通过；`git diff --check`：通过；`node --check extensions/browser-client.js && node --check extensions/pinchtab-client.js && node --check extensions/obscura-mcp-client.js`：通过。
- 遗留：本次未启用 `PI_PINCHTAB_INTEGRATION=1`，因此未执行真实 PinchTab 服务测试。

### 2026-08-19（运行时环境变量）

- 完成：在 README 增加 Windows PowerShell 查看项目环境变量和解析后有效配置的命令，并提醒重启 Pi 及保护 PinchTab 凭据。
- 验证：`git diff --check` 通过。
- 遗留：无。

### 2026-08-19（扩展入口改名）

- 完成：将扩展入口从 `extensions/agent-browser.ts` 迁移为 `extensions/index.ts`，并更新 `package.json` 的 `pi.extensions` 指向；pi 对 index 入口折叠显示，加载名即为包名，不再出现 `:agent-browser.ts`。
- 验证：`npm test` 21 项中 19 项通过、2 项集成测试跳过；`npm pack --dry-run` 已包含 `extensions/index.ts`。
- 遗留：若需更优雅的加载前缀，再调整 `package.json` 的 `name` 并同步 README 安装命令。

### 2026-08-22（Obscura GitHub 页面崩溃诊断与默认后端调整）

- 完成：确认 `code=3221225725` 是 Windows `0xC00000FD` stack overflow；本机自行编译的 Obscura main（HEAD `39fe4d2`，Cargo 版本 `0.1.0`）在 GitHub PR #37261 仍退出。
- 修正：该源码已包含 `4f6d256` 的 ES module 修复；本次日志更接近 CSS selector matching/render 阶段，因此不再将当前崩溃归因于旧模块缺陷。
- 完成：默认后端改为 PinchTab（Chrome）；Obscura 仅在显式选择 `obscura` 或 `auto` 时使用。
- 验证：`npm test`；`D:/tools/obscura/obscura.exe --version`；原始 MCP 导航复现 `0xc00000fd`。
- 遗留：Obscura 的复杂 GitHub 页面 stack overflow 仍需上游定位；稳定后再考虑恢复默认。

### 2026-08-22（PinchTab 调用时自动启动）

- 完成：PinchTab 首次健康检查连接失败时，自动启动配置或 PATH 中的 `pinchtab server`；默认 `prompt` 不下载，`always` 才从固定版本官方 Release 下载并校验当前平台二进制，轮询 `/health`，并在 Pi 关闭时清理由插件启动的进程。
- 约束：`never|prompt|always` 控制下载策略；外部已运行的服务不会被接管或停止；远程服务不会触发下载；下载使用跨进程锁。
- 验证：`npm test`（22 项通过、2 项集成测试跳过）；`git diff --check` 通过。

### 2026-08-22（PinchTab 手动安装指引）

- 完成：固定官方 PinchTab 资产地址；缺少本地二进制或自动下载失败时，错误现在提供官方 Release 地址和 `PI_PINCHTAB_PATH` 配置指引。README 增加 Windows x64 手动下载、临时和永久环境变量设置示例。
- 验证：`npm test`（24 项通过、2 项集成测试跳过）；`git diff --check` 通过。
- 遗留：本机未完成真实 PinchTab + Chrome 集成验证。

### 2026-08-22（恢复 agent-browser CLI 默认后端）

- 完成：移除 PinchTab/Obscura 运行时代码和测试，恢复 `agent-browser` CLI 适配器；默认使用无头 Chrome，不自动安装依赖或下载浏览器。Windows npm shim 解析后直接启动目标可执行文件。
- 验证：`agent-browser doctor`（headless launch 通过）；`agent-browser open https://www.baidu.com`（成功）；`agent-browser open https://github.com/openai/codex/pull/37261` + `snapshot -i`（成功）；`npm test`；`pi -e ./extensions/index.ts --help`。
- 遗留：尚未发布新的 npm 版本。

### 2026-09-06（默认持久化 Profile）

- 完成：无持久化配置时默认使用命名 Profile `default`；保留 `persist off` 的显式停用语义，并补充默认路由测试。
- 验证：`npm test`（9 项通过）；`node --test tests/persistence.test.js`（7 项通过）；`git diff --check` 通过。
- 遗留：未使用真实账号验证第三方网站的长期会话策略；网站过期、主动注销或设备风控仍可能要求重新登录。
