# 开发踩坑记录

本文件记录容易复发且不直观的问题。一次性报错、普通开发流水和未经验证的猜测不写入此处。

## 记录格式

每条记录包含：

- 日期：发现或最后验证日期；
- 现象：可观察到的错误或异常行为；
- 根因：经过确认的直接原因；
- 修复：已验证有效的处理方法；
- 验证：复现、测试或检查命令及结果。

## 已知问题

### 2026-12-12 HTTP 读取不启动 Chrome 仍会创建 daemon

agent-browser 0.45.0 读取显式 URL 后仍会留下 CLI 会话文件。不能简单省略会话名或关闭当前页面会话：使用独立随机名称，在 `finally` 定向关闭，失败时仅补试清理。`tests/url-read.ts` 用 Chrome 启动标记和 `session list --json` 分别验证进程启动与会话残留。

### 2026-12-12 JSON 批次改变启动失败的输出位置

CLI 0.45.0 在预检后抢锁时，普通启动错误写 stderr，--json batch --bail 却将 Auto-launch failed 放入 stdout 的第一行结果，导致仅检查空 stdout 的逻辑漏掉隔离。仅对扩展请求结构化输出、stderr 为空、唯一结果失败且 result 为 null 的明确启动诊断进入原恢复流程。不能扫描整个 JSON 查找锁关键字。验证见 [延迟表单与抢锁回归](session-log.md#2026-12-12-延迟表单与抢锁回归)。

### 2026-12-12 省略 --profile 不等于隔离

Pi 1.10.0 的 pi.exec 继承宿主环境且没有 env 选项，CLI 0.45.0 仍会使用 AGENT_BROWSER_PROFILE，导致回退再次撞锁并在 Chrome 错误中暴露路径。只对隔离会话的子进程移除此变量（含后续操作和关闭）：POSIX 使用 /usr/bin/env -u，Windows 使用 Node execFile 环境副本。验证见 [会话记录](session-log.md)。

### 2026-12-11 Chrome SingletonLock 为悬空软链接且启动锁冲突会残留空守护进程

- 日期：2026-12-11
- 现象：已有活跃会话占用持久化 Profile 时，新 `--session` 启动报 `SingletonLock: File exists (17)` / `Chrome exited early (exit code: 21)`，且 `agent-browser session list` 会留下无浏览器的残留 `pi-*` 会话；若用 `fs.existsSync` 检测 `SingletonLock` 会恒为 `false`。
- 根因：POSIX 下 Chrome 的 `SingletonLock` 是目标形如 `<hostname>-<pid>` 的魔法软链接（目标并非真实文件），`existsSync` 跟随软链接后因 `ENOENT` 返回 `false`；同时 `agent-browser` 先启动会话守护进程再拉起 Chrome，Chrome 因 `exit code: 21` 退出后守护进程不会立即自行退出。
- 修复：在 `extensions/persistence.js` 用 `readlinkSync` 解析 `<hostname>-<pid>` 并结合 `process.kill(pid, 0)`（Windows 用只读打开 `lockfile` 检测独占句柄）区分存活占用与崩溃残留锁；在 `extensions/index.ts` 对冲突会话自动回退临时配置，并对竞态或 `Auto-launch failed` 立即调用 `close` 回收空守护进程。
- 验证：见 [会话记录](session-log.md#2026-12-11-profile-锁冲突自动避让与残留守护进程清理)。

### 2026-12-09 PATH 中的 agent-browser.js 包装脚本带来约 100 ms 固定开销

- 日期：2026-12-09
- 现象：本机 `agent-browser` 热会话单条命令耗时 107–155 ms，即使 `get title` 或 `--version` 也不低于 100 ms。
- 根因：`/opt/homebrew/bin/agent-browser` 软链接指向 `agent-browser.js`（Node.js 包装脚本），而非直接指向同目录的原生 Rust 二进制 `agent-browser-darwin-arm64`，导致每次调用先启动一次完整 Node 进程。
- 修复：`extensions/agent-browser-cli.js` 在解析 PATH 时对指向 `agent-browser.js` 的入口检测同目录且具可执行权限的平台原生二进制并直接调用，缺失或不可执行时自动回退原包装脚本。
- 验证：macOS 本机 7 次中位数 `--version` 从 102.68 ms 降至 2.08 ms（49.4x），热会话 `get title` 从 123.8 ms 降至 4.9 ms（25.3x）；`tests/properties.test.js` 覆盖多平台解包与安全回退。

### 2026-12-09 批处理点击后可能读到旧页面

在 agent-browser 0.40.0 中，将表单提交按钮的 `click` 和 `get text body` 排在同一条 `batch --bail` 中，两条命令都可能成功，但读取发生时新页面的回执还没出现。`--bail` 处理命令失败，无法判断页面是否进入预期状态。应在读取前等待能区分新旧状态的元素或内容。

本地表单交错验证中，直接读取有 3/3 次缺少回执，紧接着单独读取都拿到了回执。在同一批内插入 `wait main` 后 3/3 次直接读到回执。该测试页只在结果页包含 `main`，其他页面需要选择其实际结果标志。

### 2026-12-06 模拟平台与本机文件路径

在 POSIX 系统上，反斜杠是合法的文件名字符。用 Windows 规则拼接本机临时目录后直接读写，可能找不到文件，也可能把文件写到工作目录，导致临时目录清理遗漏。纯路径断言可以指定目标平台。真实文件读写使用宿主路径，解析 Windows npm shim 时将 `%~dp0` 后的路径按相对路径拼回脚本目录。见 [验证记录](session-log.md#2026-12-06-跨平台路径测试)。

### 2026-09-01：不支持图片协议的终端无法在 Pi TUI 显示二维码

- 现象：`browser qr` 返回成功，但 TUI 中没有二维码。
- 根因：Pi TUI 的 `Image` 组件只在 Kitty/iTerm2 图像协议终端中输出图片控制序列；Windows Terminal、VS Code 集成终端、普通 PowerShell/ConHost、tmux 等环境会返回 `images: null`。
- 处理：扩展保留 image content，同时在不支持 inline image 时显示 PNG 保存路径；不要仅设置 `PI_IMAGE_PROTOCOL`，除非外层终端确实实现了对应协议。
- 验证：`agent-browser open https://example.com` 后执行 `agent-browser screenshot` 成功生成 PNG；Pi JSON 工具结果包含 `text,image`；回归测试覆盖无图片终端提示。

### 2026-08-22：Obscura main 打开 GitHub PR 页面触发 Windows stack overflow

- 现象：`browser open https://github.com/openai/codex/pull/37261` 返回 `Obscura exited before completing the request (code=3221225725, signal=none)`。
- 根因：`3221225725 = 0xC00000FD = STATUS_STACK_OVERFLOW`。当前自行编译的 Obscura main（HEAD `39fe4d2`，Cargo 版本字符串为 `0.1.0`）仍可见 `thread 'main' has overflowed its stack`；复现时 stderr 大量落在 CSS selector matching/render 阶段。此前的 ES module 重复求值缺陷（issue #591，修复 commit `4f6d256`）已包含在该源码中，因此不能再把当前崩溃简单归因于旧模块修复。
- 处理：默认改用 PinchTab 驱动 Chrome。设置 `OBSCURA_SCRIPT_DEADLINE_MS=1` 可验证跳过页面脚本后导航成功，但不是正常使用的修复。
- 验证：`D:/tools/obscura/obscura.exe --version` 为 `0.1.0`；源码仓库 HEAD 为 `39fe4d2` 且包含 `4f6d256`；原始 MCP 导航仍复现 `0xc00000fd`。

### 2026-08-10：Obscura 0.2.0 打开 Vite 开发页会崩溃

- 现象：访问包含 Vite HMR 注入脚本的页面时，Obscura 退出并返回 code 101。
- 根因：Obscura 0.2.0 在处理 `/@vite/client` 等模块时触发 Deno 的 `Module already evaluated` 断言；不是私网权限错误。
- 修复：优先使用生产构建或不注入 HMR 的静态预览；等待 Obscura 修复后再恢复开发服务器直连。
- 验证：`http://127.0.0.1:5173` 返回 `/@vite/client` 和 `/@react-refresh`，带 `--allow-private-network` 直接调用 MCP 可复现崩溃；静态本地页面集成测试仍通过。
