# Windows 界面自动化（dsh-win-ui / Windows UI automation）

给 DSH 智能体的 Windows 桌面界面自动化工具：**UI Automation 无障碍树 + Win32 输入注入 / 窗口消息**。适合操作没有 API 的桌面程序（QQ NT、WPS、旧式 Win32 对话框……）。

Gives agents general Windows desktop automation: a UI Automation tree reader plus real mouse/keyboard input and Win32 window messages. No OCR, no image matching, no app-specific code.

## 安装（DSH）

要求：DSH `^0.3.0-rc.3`，Windows + Windows PowerShell 5.1（系统自带）。

1. 获取本仓库：`git clone https://github.com/L40404/dsh-win-ui`，或下载 ZIP 解压到本机。
2. 打开 DSH → 左侧 **插件** → **添加插件** → **安装第三方插件** → 填本目录的绝对路径（或仓库地址）。
3. 安装完成后点 **立即启用**；若插件页看不到新条目，点页面右上角 **刷新**（列表有缓存）。
4. 在新会话里让 agent 调 `win_windows` 验证（第一次调用会启动常驻引擎，约 0.7s）。

> 开发：也可在 Host 直接用 `plugin_manager install_bundle` 指向本目录。升级后更新版本号并重载插件即可生效。

## 文档与图

- [架构流程图](docs/images/flowchart.png) · [原理思维导图](docs/images/mindmap.png) · [3D 交互导图](docs/3d.html)（浏览器直接打开，可拖拽/缩放/点节点）· [3D 截图](docs/images/3d-view.png)

## 工具

| 工具 | 说明 |
|---|---|
| `win_windows` | 列出顶层窗口：hwnd、标题、进程、位置大小、是否前台。只读。`filter` 可与 `all` 同用。 |
| `win_uia_tree` | 读取某窗口的 UI Automation 控件树；可按 `name` / `nameContains` / `classNameContains` / `controlType` / `automationId` / `visibleOnly` 过滤，`maxElements` 限制返回数量，`maxScan` 限制扫描预算（默认 4000）。只读。 |
| `win_click` | 用真实鼠标点击控件（按控件条件定位）或屏幕坐标 `x`/`y`。支持 `button`（left/right/middle）、`clicks`（1/2）。默认先激活目标窗口；激活后会重新取控件坐标再点击。 |
| `win_window` | `activate` / `minimize` / `maximize` / `restore` / `close`。`close` 会最多等约 4 秒并报告窗口是否真的关闭。 |
| `win_set_text` | 给控件写文本：原生 Win32 编辑框用 `WM_SETTEXT`（支持中文），其他试 UIA `ValuePattern`。返回回读文本与写入方式。必须给控件条件。 |
| `win_get_text` | 读控件文本：原生控件 `WM_GETTEXT`，其他 UIA `ValuePattern`，最后回落到 `Name`。 |
| `win_keys` | 发送组合键，如 `["End","Backspace","Enter"]`。支持 Ctrl/Alt/Shift/Win 修饰键及常用按键、F1–F12。 |
| `win_type_text` | 通过剪贴板 + Ctrl+V 向焦点控件输入任意文本（含中文）。只报告"已发送粘贴"，**是否真的插入要用 `win_get_text` 验证**。发送前校验焦点控件；完整备份并尝试还原原剪贴板（文本/图片/文件）。 |

## 典型流程

1. `win_windows` 找到目标窗口 `hwnd`。
2. `win_uia_tree { hwnd, controlType: "Button", nameContains: "上传" }` 找到控件。
3. `win_click { hwnd, name: "上传文件", controlType: "Button" }` 真实点击。
4. 对于弹出的原生对话框：`win_uia_tree` 查看其 Edit（ClassName 常见为 `Edit`，AutomationId 可能为空），用 `win_set_text { hwnd: dialogHwnd, classNameContains: "Edit", nth: 0, text: "C:\\path\\file.zip" }` 写入路径并读回确认。
5. `win_click` 点「确认」，再 `win_uia_tree` 验证结果出现。

## 架构（v0.2）

- **常驻引擎**：每个插件实例共用一个 `powershell.exe -File scripts/win-ui.ps1 -Server` 子进程。启动时 `Add-Type UIAutomationClient / UIAutomationTypes / Windows.Forms` + P/Invoke 只做一次，之后通过 **stdin/stdout 每行一条 JSON** 通讯（`{"ready":true}` 握手；请求带 `id`，结果回带 `id`）。
- 实测（本机）：首次调用约 **690ms**（含引擎启动）；之后 `win_windows` 平均 **56ms**（中位 53ms），`win_uia_tree {controlType:"Button"}` 平均 **73ms**。旧的一次性模式（每次 spawn + Add-Type）约 **714ms/次**，约 **12–13 倍**差距。
- 请求在 Node 侧**串行排队**；超时 / `AbortSignal` 会 kill 引擎进程并拒绝请求，下一次调用自动重启。插件卸载时 `ctx.effect` 的清理函数会 kill 引擎。
- **UIA 条件化查找**：`name` / `controlType` / `automationId` 这类精确条件构造成 `PropertyCondition`（多个则 `AndCondition`）交给 `FindAll(Descendants, condition)` 由 UIA 自己筛；`nameContains` / `classNameContains` 等子串条件只能在返回的候选中本地过滤。`win_uia_tree` 还有 `maxScan` 扫描预算。
  - 例：QQ 主窗口用 `win_uia_tree {controlType:"Button"}`，`scanned` 从 647 降到 43。
- **错误码**：所有失败都是 `CODE: message` 形式，`Error.code` 也带该码：

| code | 含义 / 可否重试 |
|---|---|
| `BAD_ARGS` | 参数错误（未知字段、缺定位条件、未知 key …）— 改参数 |
| `NOT_FOUND` | 控件条件没匹配到 — 可再用 `win_uia_tree` 查看 |
| `INVALID_HANDLE` / `NO_WINDOW` | 窗口句柄无效 / 没有可用窗口 |
| `NOT_FOREGROUND` | 无法把目标窗口切到前台 — 需用户处理或重试 |
| `MINIMIZED` | 窗口最小化，`win_click` 不能取坐标 — 先 `win_window activate` |
| `NOT_CLICKABLE` | 控件没有可点击的屏幕区域（不可见） |
| `NOT_EDITABLE` | `win_set_text` 控件既不支持 `WM_SETTEXT` 也不支持 `ValuePattern` |
| `NOT_EDITABLE_FOCUS` | `win_type_text` 拒绝粘贴：焦点控件不像可编辑文本输入 |
| `FORBIDDEN_PROCESS` | 目标是 UAC / 系统安全进程（拒绝名单） |
| `CLIPBOARD_FAILED` | 写剪贴板失败（被占用） |
| `TIMEOUT` / `ABORTED` | 引擎超时 / 被中止 — 引擎会被重启，可重试 |
| `ENGINE_EXITED` / `ENGINE_START_FAILED` / `ENGINE_ERROR` / `INTERNAL` | 引擎/内部错误 |

## 安全设计

- **进程拒绝名单** `denyProcessNames`（配置可覆盖；默认）：`consent`、`logonui`、`lsass`、`winlogon`、`csrss`、`smss`、`services`、`lsaiso`、`memcompression`、`registry`、`system`。`win_click` / `win_window` / `win_set_text` / `win_keys` / `win_type_text` 在动作前检查目标窗口（或前台窗口）的进程名，命中返回 `FORBIDDEN_PROCESS`。
- **焦点校验** `requireEditableFocus`（默认 true）：`win_type_text` 在发 Ctrl+V 前用 `AutomationElement.FocusedElement` 检查焦点控件：`controlType ∈ {Edit, Document, ComboBox}`、或 `className` 含 `EDIT`（覆盖 WinForms 文本框这种 UIA 里显示为 Pane 的控件）、或支持 `ValuePattern`；否则拒绝并返回 `NOT_EDITABLE_FOCUS`，避免把文本粘贴到别的地方（例如资源管理器 → 粘贴文件）。
- **剪贴板完整快照**：`win_type_text` 用 `Clipboard.GetDataObject()` 把原剪贴板的**所有格式数据**（文本/图片/文件列表等）取出来放进一个独立的 `DataObject` 快照；粘贴后尝试 `SetDataObject(snapshot, true)` 还原。失败会重试并在结果里 `clipboardRestored:false` + `warning` 说明；若快照失败但原来有文本，会回退为只还原文本并在 `warning` 里说明「其他格式未还原」。
- 其余边界：点击前先激活并校验 `GetForegroundWindow()==hwnd`，切不到前台就 `NOT_FOREGROUND`；激活后重新取元素矩形；已在前台时不再按 ALT（避免焦点被菜单模式抢走）；窗口最小化时拒绝按坐标点击控件。

## 注意事项（踩过的坑）

- **WinForms / 旧控件**：在 UIA 里 `controlType` 常是 `Pane` 或 `Custom`（不是 Button/Edit），`automationId` 可能是无意义的数字。别盲目用 `controlType=Edit/Button` 过滤——先 `win_uia_tree` 不过滤看一遍，再用 `classNameContains`（如 `WindowsForms10.EDIT`）定位。
- **Ctrl+A 不通用**：许多旧控件（如 WinForms TextBox）没有绑定 Ctrl+A。需要清空时可用 `win_set_text` 写空串，或发 `["End"]` 加多次 `Backspace`；发送快捷键后务必用 `win_get_text` 验证。
- **定位条件**：所有按控件操作的工具都要求至少一个真实条件（`name` / `nameContains` / `classNameContains` / `controlType` / `automationId`）；`nth` 只能配合条件使用。`win_click` 也可改用 `x`+`y`。
- **name 不截断**：`win_uia_tree` 返回的 `name`/`className`/`automationId` 是完整原值，可用于精确匹配；只是 `output.render` 给模型看的文本会截断长名字（显示 `…`）。`matched` 是匹配总数，`returned` 是本次显示数，`truncated` 表示被截断；`scanLimited: true` 表示扫描达到 `maxScan` 上限、结果可能不完整，应加过滤条件。
- **异步**：窗口、控件是异步出现的，工具不会自动重试等待——循环调用 `win_uia_tree` 或 `win_windows` 观察即可。
- `win_set_text` 在设置失败时会尝试 `ValuePattern`；都不行才报 `NOT_EDITABLE`。Chromium 自绘输入区需先 `win_click` 聚焦再 `win_type_text`。

## 原理与边界

- 控件树来自 **Windows UI Automation**（`System.Windows.Automation`，Windows PowerShell 5.1 自带，无需安装依赖）。Chromium/Electron 应用的 DOM 类名会出现在 `className` 里。
- Chromium 限制：用 UIA 的 `InvokePattern.Invoke()` 触发文件选择框不会生效（需「真实用户手势」），所以 `win_click` 用的是 `SetCursorPos + mouse_event` 物理输入。
- 原生文件对话框：向 Edit 发 `WM_SETTEXT`（0x000C）写中文路径，`WM_GETTEXT`（0x000D）读回校验（`win_set_text` / `win_get_text` 已封装）；按钮用 `win_click` 真实鼠标点击。
- **运行时会真实移动鼠标、抢占前台**，不要在用户操作电脑时调用。只读工具标记为并发安全；输入类请求经 Node 队列串行进入引擎。
- 不做 OCR / 图像识别；控件必须在 UIA 树中可见。

## 配置

在 profile 的 `cordis.patch.yml` 覆盖 `win-ui` 行的 `config`（均可选）：

| 键 | 默认 | 说明 |
|---|---|---|
| `powershell` | `powershell.exe` | 要用的 Windows PowerShell 可执行文件。 |
| `denyProcessNames` | 见上 | **整份替换**拒绝名单的进程名数组（带不带 `.exe` 均可，大小写不敏感）。 |
| `requireEditableFocus` | `true` | 为 `false` 时跳过 `win_type_text` 的焦点可编辑校验。 |
| `*TimeoutMs` | 20000–30000 | 单次请求的超时（`windowsTimeoutMs` / `treeTimeoutMs` / `clickTimeoutMs` / `textTimeoutMs` / `keysTimeoutMs` / `typeTimeoutMs` / `windowTimeoutMs`）。超时会 kill 并重启引擎。 |

## 仓库结构

```
dsh-win-ui/
├─ index.js              # DSH Host 插件：8 个工具定义、参数校验、常驻引擎客户端
├─ scripts/win-ui.ps1    # 常驻 PowerShell 引擎：UIA + Win32 输入 / 窗口消息
├─ cordis.patch.yml      # DSH bundle patch
├─ locale/               # 中 / 英展示元数据（zh.json, en.json）
├─ tests/                # smoke / ui-flow / safety / bench
├─ docs/                 # 架构图、思维导图、3D 交互导图
├─ package.json · icon.svg · README.md · LICENSE · CHANGELOG.md
```

## 开发验证

`scripts/win-ui.ps1` 必须保存为 **UTF-8 带 BOM**（Windows PowerShell 5.1 的脚本解析要求）。

- 常驻模式：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/win-ui.ps1 -Server` → 每行一个请求 JSON `{"id":1,"action":"windows"}`，每行一个结果 `{"ok":true,...,"id":1}`。
- 一次性模式（测试用）：`-ArgsFile args.json -ResultFile result.json`。

```powershell
node tests/smoke.mjs      # 只读 + 参数校验
node tests/ui-flow.mjs   # WinForms fixture 端到端 11 项（会短暂移动鼠标）
node tests/safety.mjs    # 错误码、焦点校验、黑名单、文本/文件剪贴板还原 7 项
node tests/bench.mjs     # 常驻 vs one-shot 计时
```

需要 Node ≥ 18、Windows PowerShell 5.1 和一个可交互的桌面会话。
