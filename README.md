# pi-agent-browser

为 `pi` 提供单一 `browser` 工具，通过 `agent-browser` 控制无头 Chrome。

## 安装

```bash
pi install npm:pi-agent-browser
```

不安装到 pi 时，也可以直接加载：

```bash
pi -e npm:pi-agent-browser
```

首次使用前安装 `agent-browser` 和 Chrome for Testing：

```bash
npm install -g agent-browser
agent-browser install
```

插件不会自动安装 npm 包、下载浏览器或启动其他浏览器服务。

## 使用

只查公开静态正文时，优先单独调用 `browser read https://example.org/docs`。也可加 `--outline --filter Example` 筛选大纲。agent-browser 0.45.0 通过 HTTP 获取内容，可能探测 Markdown 和 `llms.txt`，不启动 Chrome，也不使用当前页登录状态。读取失败不会自动改用 `open`。批处理中的 `read` 不走扩展的独立读取路径。

需要 JavaScript、登录、交互或视觉检查时，用 `browser open <url>`。已有页面直接用 `browser read` 读取渲染后的正文，或用 `browser get text #status` 检查局部反馈。同一开发任务复用会话，完成后再关闭。

已知后续动作和结果条件时，把操作、等待、读取放在同一次调用中。例如，提交前不存在 `#new-receipt`，且预计 3 秒内生成：

```text
browser batch --bail "click @e1" "wait #new-receipt --timeout 3000" "get text #new-receipt"
```

不要等待已存在的容器，否则可能读到旧内容。若需先观察页面才能决定下一步，就拆开调用。以上选择器等待在 agent-browser 0.45.0 实测支持毫秒级超时；慢操作可延长或省略该参数。扩展不改写等待时间。等待超时不代表提交失败：先单独查看回执或订单状态，不要再次点击提交。

扩展从 CLI 结构化结果提取页面内容和失败位置（从 1 开始），不重复返回子命令。若进度未知或执行中断，先核对页面状态，不要直接重提整批。

扩展的调用标题只显示动作，结果元数据不保存命令。Pi 自身的调用历史、页面内容和截图仍可能包含敏感信息。

```text
browser persist on work
browser open https://www.baidu.com
browser snapshot -i
browser click @e1
browser screenshot
browser close
```

常用命令：

| 命令 | 说明 |
| --- | --- |
| `open <url>` | 打开网页 |
| `snapshot -i` | 查看可交互元素及其引用，如 `@e1` |
| `click <@ref>` | 点击元素 |
| `fill <@ref> <text>` | 清空并填写输入框 |
| `type <@ref> <text>` | 追加输入文本 |
| `select <@ref> <value>` | 选择下拉选项 |
| `press <key>` | 按键，如 `Enter`、`Tab` |
| `scroll <dir> [px]` | 滚动页面 |
| `get text\|url\|title [@ref]` | 获取页面或元素信息 |
| `wait <@ref\|ms>` | 等待元素或毫秒数 |
| `screenshot [--full]` | 获取截图并返回给模型 |
| `persist on <name>` | 启用指定命名 Profile 的持久化登录状态 |
| `persist off` | 停用命名 Profile；不删除已有数据 |
| `persist status` | 查看当前持久化来源，不显示 Profile 路径 |
| `keep` | 保留当前会话，显示实际 CLI 会话名 |
| `close` | 关闭当前任务的浏览器会话 |

需要反复检查同一页面的控件时，从第一次就用 `browser snapshot -i --delta`。首次返回完整控件列表，后续返回未变化提示或差异。导航后或缺少上次结果时，用 `browser snapshot -i --delta --full` 重建基线。只看局部可用 `browser snapshot -i -s #actions`。`-i` 不包含普通提示文字，不能靠控件未变判断提交结果。

`browser qr` 已退役。当前无法安全裁剪二维码，扫码登录时请说明限制，不要用整页或视口截图替代。

### 浏览器会话与自动关闭

连续的工具调用使用同一个浏览器。整组操作结束后执行 `browser close`。Pi 完成本轮工作（包括重试、排队的后续操作）或中止时，扩展会补关自己创建的会话。退出 Pi 时会再次尝试清理。旧版 Pi 若不支持 `agent_settled`，仍可主动关闭或在退出时清理。

需要等用户操作或跨轮保留页面时，先执行 `browser keep`。该会话在 Pi 退出时也会保留，仍受 CLI 空闲超时限制。用完后执行 `browser close`。如果已退出 Pi，在终端运行 `agent-browser --session <keep 返回的实际名称> close`。使用命名空间时也要传入相同的 `--namespace`。

多个任务可以分别使用 `browser --session preview open <url>`、`browser --session preview snapshot -i` 和 `browser --session preview close`。`preview` 仅在当前扩展实例中有效，底层使用独立的随机会话名。当目标持久化 Profile 已被其他活跃浏览器会话锁定时，新建会话会自动回退为独立的临时配置并在结果中提示，不会影响原有持久化配置；若多个并行会话都需要各自持久化登录态，请分别切换不同的命名 Profile。

未指定别名且设置了 `AGENT_BROWSER_SESSION` 时，扩展会使用该外部会话，关闭操作由调用者在终端执行。扩展禁止 `close --all`，也不会清理直接从终端启动的其他会话。

### 持久化登录与安全隔离

默认使用命名 Profile `default` 持久化登录状态。需要切换到其他信任边界时，选择一个明确的命名 Profile：

```text
browser persist status
browser persist on work
```

同一个 Profile 可以保存多个网站的 Cookie、LocalStorage、IndexedDB 和 Service Worker 状态，但只应放入同一信任边界的网站。不同账号、不同用途或不同 Agent 请使用不同名称，禁止共享 Profile 或复用日常 Chrome Profile。

Profile 位于当前操作系统用户的本地数据目录，配置文件只保存当前 Profile 名称，不保存 Cookie 或 Token。切换或执行 `persist off` 后，要先关闭当前浏览器；设置会在下一次浏览器启动时生效。`persist off` 不会删除旧数据，重新执行 `persist on <name>` 可恢复使用。

若需要彻底退出某个网站或清除 Profile，先执行 `browser persist off` 并关闭浏览器，再由用户手动删除对应的本地 Profile 目录；网站主动让会话失效、Cookie 过期或要求设备验证时，仍需重新登录。长期使用时 Profile 数据和缓存会增长，但同时只打开一个 Profile 通常不会造成明显额外开销。

`AGENT_BROWSER_PROFILE` 是 agent-browser 的原生覆盖项，设置后优先于插件的命名 Profile。不要把该变量指向日常 Chrome Profile。

## 配置

默认使用无头 Chrome；需要显示浏览器窗口时，直接使用 agent-browser 的配置或环境变量：

```powershell
$env:AGENT_BROWSER_HEADED = "1"
```

`agent-browser` CLI 需要位于 PATH 中。Windows npm 全局安装通常会放在 `%APPDATA%/npm`；如果当前终端找不到它，请把该目录加入 PATH，或重启终端。`AGENT_BROWSER_EXECUTABLE_PATH` 是 agent-browser 用来指定 Chrome 路径的变量，不是 CLI 路径。

网络请求使用标准 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` 环境变量。

## 故障排查

如果提示找不到 `agent-browser`：

```bash
npm install -g agent-browser
agent-browser install
agent-browser doctor
```

插件不会自动回退到 Playwright、Obscura、PinchTab 或其他浏览器工具。

## 开发验证

```bash
npm test
pi -e ./extensions/index.ts --help
```

本地真实浏览器验证（需已安装 Pi、agent-browser 和 Chrome，在仓库根目录单独启动，不加载到日常会话）：

```bash
pi --no-extensions --no-skills --no-session --mode rpc -e ./tests/delayed-form.ts </dev/null
```

脚本在临时 Profile 中打开本地表单、获取交互快照，对比分步与批量提交，检查正常、缺少标志和慢响应三种回执，最后关闭浏览器。输出的调用数和耗时不含每组的页面准备及最终清理。

## 许可证

[MIT](./LICENSE)
