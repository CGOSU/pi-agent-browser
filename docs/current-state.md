# 当前状态

## 项目

- 名称：`pi-agent-browser`
- 定位：为 `pi` 提供单一 `browser` 工具，通过 `agent-browser` CLI 控制无头 Chrome。

## 当前事实

- 独立 HTTP 读取、活动页读取、增量快照、批处理诊断及调用历史边界见 [README](../README.md#使用)。

- `extensions/index.ts` 注册 `browser` 工具，并直接安全调用 PATH 中的 `agent-browser` 可执行文件。
- Windows 下会解析 npm 生成的 `agent-browser.cmd`，直接启动其目标可执行文件，不让用户命令参数经过 `cmd.exe`；当 PATH 指向 `agent-browser.js` 包装脚本且同目录存在可执行的平台原生二进制时，直接解包调用原生二进制以消除每条命令的 Node 启动开销。
- 默认不自动安装 npm 包、不下载浏览器、不启动 PinchTab 或 Obscura。
- `agent-browser` 负责 Chrome for Testing 的安装、启动和网络代理。扩展管理自建会话的关闭与保留，见 [浏览器会话与自动关闭](../README.md#浏览器会话与自动关闭)。
- 截图会读取 agent-browser 生成的图片并作为 Pi inline image 返回，同时在文本结果中附带 PNG 保存路径；旧 `browser qr` 会在启动 CLI 前报错，不再生成截图。不支持 Kitty/iTerm2 图像协议的终端只显示截图保存路径；过大的文本输出会保存到临时文件并截断展示。扫码截图约束及待办见 `docs/decisions.md`。
- 默认使用命名 Profile `default` 持久化登录状态；`browser persist on <name>|off|status` 可切换、停用或查看状态。Profile 在浏览器会话内锁定，切换或停用在 close 后的下一次启动生效；当目标持久化 Profile 已被其他活跃会话或存活 Chrome 进程锁定时，新自管会话自动回退为临时隔离配置并在首条结果（含业务失败）中提示（见 [2026-12-11 决策](decisions.md#2026-12-11持久化-profile-被占用时新会话自动回退为临时隔离配置)）；原生 `AGENT_BROWSER_PROFILE` 优先，状态与回退提示均不包含 Profile 路径。
- `agent-browser` 不在 PATH 时，browser 工具立即返回错误和手动安装指引 `npm install -g agent-browser && agent-browser install`；有 UI 的 Pi 会话还会显示错误通知。插件不会自动安装，每次 browser 命令都会重新检查。

## 验证状态

- `agent-browser doctor`：本机 headless launch 通过。
- `agent-browser open https://www.baidu.com`：成功。
- `agent-browser open https://github.com/openai/codex/pull/37261` 后执行 `snapshot -i`：成功。
- `npm test` 覆盖 CLI、Profile 持久化、锁冲突自动避让及历史缺陷属性测试，并验证真实多会话并发回退与清理，见 [Profile 锁冲突自动避让与残留守护进程清理](session-log.md#2026-12-11-profile-锁冲突自动避让与残留守护进程清理)。

## 未完成事项

- `browser qr` 已退役，尚无二维码定位和单独裁剪能力；在此能力可用前，扫码登录不得把整页截图作为二维码图返回，具体约束见 `docs/decisions.md`。
- 尚未发布新的 npm 版本；用户通过 Git 或本地路径安装时可直接使用当前实现。
- Obscura、PinchTab 相关历史诊断保留在 `docs/decisions.md`、`docs/pitfalls.md` 和 `docs/session-log.md`，不再参与当前运行时。
