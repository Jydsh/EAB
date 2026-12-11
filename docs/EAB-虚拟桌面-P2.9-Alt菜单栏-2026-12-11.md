# EAB 虚拟桌面 P2.9：Alt 菜单栏键盘入口

日期：2026-12-11
版本：`2026.12.10`（沿用当前版本号，不新增版本）
范围：桌面端虚拟桌面预览窗、宿主脚本、管理器与 IPC

## 目标

P2.8 已经支持菜单打开后用方向键选择，但打开菜单仍必须先精确点击窗口的非客户区菜单栏。隐藏桌面的菜单栏在画面里只有十几像素高，鼠标点偏就会落进客户区，键盘用户也没有入口。

P2.9 补的是“不点鼠标也能打开菜单”：

- 预览窗按 `Alt` 进入菜单栏助记键模式，画面提示当前窗口有哪些栏目和字母。
- 再按栏目助记字母（如 `F` / `E` / `O`），直接打开对应菜单。
- 菜单打开后，再按菜单项助记字母（如 `N` 新建、`U` 撤消）直接执行，不用方向键逐项找。
- 菜单仍是本地浮层，选中后回传命令号，由应用自己执行 `WM_COMMAND`，不伪造原生菜单弹出。

## 实现

### 宿主：新增 `menuBar` 命令

`packages/desktop/virtual-desktop-host.ps1`

- 新增 `Get-Mnemonic()`，从原始菜单文本的 `&` 后取助记字符。
- 抽出 `Get-MenuBarLayout()`，一次算出每个栏目的近似 `x / width / y`，鼠标命中 `Get-MenuBarIndexApprox()` 与 Alt 浮层共用同一套位置，避免两套坐标漂移。
- `x` 从客户区左边界起算，`y` 取客户区上边界，也就是菜单栏正下方。
- 新增 `Invoke-MenuBar()`：
  - 优先按请求的 `windowId` 找窗口；
  - 否则使用宿主记录的当前输入窗口；
  - 再退到第一个活动应用窗口；
  - 返回 `windowId / title / desktopWidth / desktopHeight / bars[]`，每栏带 `label / mnemonic / xRatio / yRatio / menu`。
- `Get-MenuBar()` 的返回补上 `mnemonic`，原生点击路径与 Alt 路径共用同一份菜单结构。
- `Get-MenuItems()` 的每个菜单项也补 `mnemonic`；子菜单递归返回，菜单项助记键同样可用。
- 命令分发新增 `menuBar`。

### 管理器与 IPC

`packages/desktop/virtual-desktop-manager.mjs`

- 新增 `menuBar(name, { windowId })`，走统一请求通道。

`packages/desktop/main.mjs`

- 新增 `eab:virtual-desktop-menu-bar`，只允许当前虚拟桌面预览窗调用；桌面不存在时直接返回错误。

`packages/desktop/virtual-desktop-preview-preload.cjs`

- 暴露 `api.menuBar(payload)`。

### 预览窗

`packages/desktop/virtual-desktop-preview.html`

- 新增 `altMenuMode / altMenuBars / altMenuWindowId` 状态。
- 单独按 `Alt`：
  - 菜单已打开时收起菜单；
  - 否则向宿主读取菜单栏，并在画面顶部提示 `Alt 菜单：文件(F) · 编辑(E) · …`，提示保留 2.6 秒。
- 菜单模式下按字母：
  - 命中栏目助记字母则按该栏的 `xRatio / yRatio` 换算到画面坐标并打开本地菜单；
  - 未命中则退出菜单模式，继续走原来的键盘转发。
- `Alt` 抬起、窗口失焦都会清理菜单模式，避免状态悬挂。
- 菜单已打开时，可打印字符优先按菜单项 `mnemonic` 匹配：
  - 命中则选中并执行该项，包含子菜单入口；
  - 未命中也会被菜单层吞掉，不再漏给隐藏桌面。
- 初始提示补上“Alt 打开菜单”。

## 验证

直接管理器探针 `.eab-dev/test-vd-menubar.mjs`：

- 创建 `EAB-Agent-VD-MenuTest`，启动记事本，`windowCount=3`、`jobAssigned=true`、`frameState=ready`。
- `menuBar` 返回 `ok:true`、`windowId=24644634`、`title=无标题 - 记事本`。
- 栏目：`文件(F)`、`编辑(E)`、`格式(O)`、`查看(V)`、`帮助(H)`，助记字母分别为 `F/E/O/V/H`。
- 菜单项数量：`10 / 16 / 2 / 2 / 4`，首项分别是 `新建(N)`、`撤消(U)`、`自动换行(W)`、`缩放(Z)`、`查看帮助(H)`；首项助记字母为 `N/U/W/Z/H`。
- 位置示例：`文件` 的 `xRatio=0.2271`、`yRatio=0.3833`，与记事本客户区左边界、菜单栏下方一致。
- 清理后宿主退出。

语法检查：宿主脚本 PowerShell 解析通过；`main.mjs`、`virtual-desktop-manager.mjs`、preload、预览页内联脚本均通过 `node --check`。

预览页界面测试（Electron 独立加载 `virtual-desktop-preview.html` + 模拟宿主回包）：

- 按 `Alt` 后提示显示 `Alt 菜单：文件(F) · 编辑(E)`。
- 再按 `F` 打开本地菜单，标题 `文件(F)`，首项 `新建 Ctrl+N`。
- 再按 `N` 执行首项：浮层收起，提示 `菜单：新建`，主进程收到 `menuCommand` 的 `windowId=123`、`commandId=1`。
- 截图：`.eab-dev/alt-menu-test/alt-menu-open.png`（菜单打开时）与 `alt-menu-shot.png`（按 `N` 执行后），1164×755。

安装包：`packages/desktop/release/EAB-Setup-2026.12.10-x64.exe`，149,829,710 B，SHA256 `5a8d53700b34251bd01fef893750d6b833fe8c0f870063d2970592eae2958389`，未签名。发布清单已同步到 `packages/desktop/release/desktop-release.json` 与 `.eab-dev/desktop-release/desktop-release.json`。

## 边界

- 栏目位置是字体宽度近似值。隐藏桌面上 `GetMenuItemRect` 对所有菜单栏项都失败，无法拿到真实矩形；点击命中仍优先用 `MenuBarIndex`，近似值只做兜底。
- 只支持经典 `HMENU` 菜单栏。DirectUI / XAML 自绘菜单栏不会返回结构。
- 没有实现真正的原生菜单栏模式：按 `Alt` 后不会让隐藏桌面进入系统菜单循环，也不支持跨栏 hover 切换和方向键在栏目间左右移动。
- 顶层栏目和菜单项都支持助记键，但仍不支持跨栏左右移动、跨栏 hover 切换。
- 中文菜单栏没有拉丁助记字母时，只能按方向键选择；不会把中文首字自动当助记键。
