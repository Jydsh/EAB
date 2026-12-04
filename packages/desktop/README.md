# EAB Desktop（Windows 桌面客户端）

访问已有 EAB 服务的 Electron 客户端。它不做第二套业务 UI，直接加载服务端 `/chat`，把右侧网页工作台从服务端 JPEG 投屏改为原生 Chromium `WebContentsView`。

## 关系与边界

- Web / Node 仍是默认入口，桌面版是可选的访问端。
- 桌面客户端不自带服务端、数据库、模型密钥或知识库，只连接管理员提供的 EAB 地址。
- 主窗口、原生网页标签、登录会话共用同一个 `persist:eab-web-*` 分区，登录一次即可共享 Cookie。
- Agent 的 `browser` 工具在桌面设备在线时优先走桌面桥操作原生 `WebContentsView`；桌面离线才降级到服务端 Playwright。
- 本机项目 HTML 通过独立 `eab-preview://project/lp_<项目>/<相对路径>` 协议在右侧原生标签页预览，只放行已绑定项目目录，不开放任意 `file://`。
- Agent 的 `computer` 工具在桌面设备在线且用户已授权时调用本机电脑接管，可截屏、操作窗口、启动应用、鼠标、键盘和剪贴板；支持多显示器、截图最长边压缩、动作后自动截图和高危操作确认；默认关闭。

## 开发运行

```powershell
# 1. 启动 EAB 服务（8787）
pnpm dev

# 2. 另开终端启动桌面客户端
pnpm desktop
```

首次启动没有配置时，会进入 `setup.html` 填写服务地址。该页同时承担三种状态：首次配置、已连接后的“管理桌面端连接”、启动失败后的连接失败页。失败页会区分网络不可达、入口填错（如把管理控制台端口当成员工工作台）和服务异常；HTTP 404/403/500 不再直接显示原始响应。健康检查会读取服务端返回的 `chatPort/adminPort`，发现填的是管理端口时直接提示员工端地址。保存前会先请求同源的 `/api/health`，返回服务版本和延迟；地址支持直接填写 `IP:端口`，默认按 HTTP 处理。保存后写入：

```text
%APPDATA%\EAB\desktop-config.json
```

地址来源优先级：`EAB_DESKTOP_URL` 环境变量 > 用户配置 > 安装目录内 `resources\app\desktop-config.json`。Windows 安装包会读取自身下载来源，把服务器地址写进安装目录配置，首次启动直接进入工作台；来源识别失败时才需要手动填写。

| 变量 | 作用 |
|---|---|
| `EAB_DESKTOP_URL` | 跳过首次配置，直接加载指定地址 |
| `EAB_DESKTOP_OWNER` | 会话分区标识，默认 `default`；同一员工应固定使用同一值 |
| `EAB_DESKTOP_COOKIE` | 仅开发态：注入 `eab_session` 做本机自动化验收，打包后忽略 |

## 构建 Windows 安装包

```powershell
pnpm desktop:installer
```

产物：

- 安装包：`packages/desktop/release/EAB-Setup-<版本>-x64.exe`
- 更新清单：`packages/desktop/release/desktop-release.json`，含版本、文件名、大小、SHA256、`signed`

可选代码签名：设置 `EAB_SIGN_CERT` 为 PFX 路径、`EAB_SIGN_PASSWORD` 为密码，构建会先签应用本体 `EAB.exe`，安装器生成后再签安装包（构建机需安装 Windows SDK，或用 `EAB_SIGNTOOL` 指定路径）；`EAB_SIGN_TIMESTAMP_URL` 可覆盖默认时间戳地址。未设置证书时保持未签名，清单 `signed:false`，构建不中断。当前仓库没有可用证书，发布包仍是不签名状态。

服务端下载与更新接口：

- `GET /download/desktop`：说明页，Windows / macOS / Linux 平台入口与历史版本档案
- `GET /download/desktop/artifact/<id>`：后台上传的安装包直链（仅启用状态）
- 管理后台“功能管理 → 桌面分发”：拖入或选择安装包后自动识别平台、架构和版本；Windows x64 / Windows ARM64 / macOS Apple Silicon / macOS Intel / Linux x64 / Android / iOS / iPadOS / HarmonyOS NEXT 分成独立列表，支持列表 / 卡片布局切换；同一目标同版本重复上传会覆盖旧包；上传、启停、删除后公开下载页通过 SSE 自动刷新，删除使用统一确认弹窗与顶部自动消失提示
- `GET /download/desktop/windows`：返回 Setup EXE
- `GET /download/desktop/setup`：只返回 Setup EXE，也是桌面自动更新的唯一下载入口
- `GET /api/desktop/update?platform=win32&arch=x64&currentVersion=...`：返回是否有更新、版本、大小、SHA256、下载地址
- `GET /api/desktop/version`：返回当前可用桌面版本

## 自动更新

- 触发：启动 12 秒后检查一次，之后每 4 小时一次；`ready` 状态直接返回，不再被定时检查冲掉。
- 下载：发现新版本立即后台下载到 `%APPDATA%\EAB\updates`，边下边算 SHA256，完成后写 `pending-update.json`；同一版本不重复自动下载。
- 恢复：客户端重启时 `restorePendingUpdate()` 校验文件存在、大小和 SHA256，有效则恢复 `ready`，顶栏继续显示“重启安装 vX”。
- 安装：下载完成不自动弹框；用户点顶栏胶囊或设置页“重启安装”时，由员工端页面打开 EAB 自绘确认浮层（`openUpdateReadyDialog()`），不再使用系统原生 `dialog.showMessageBox`；确认后才调用 `applyUpdate()` 进入 `installing`，不会二次确认。
- 确认浮层：`chat.css` 的 `eab-update-*` 提供 456px 卡片、版本迁移、SHA256/大小、原地覆盖、任务中断提示、UAC 脚注和「稍后 / 立即重启并安装」；支持 Tab 焦点锁、Esc/遮罩取消、关闭后焦点恢复、背景滚动锁和 `prefers-reduced-motion`。
- 辅助进程：`apply-update.ps1` 负责 `Start-Process -Verb RunAs`、原地覆盖、版本校验和重启。Windows GUI 进程不能直接用 `spawn('powershell.exe', { stdio: 'ignore' })`，否则 PowerShell 无控制台句柄会静默退出；改为 `wscript.exe` 执行 `apply-update.vbs`，由 `WshShell.Run` 启动隐藏 PowerShell。
- 日志：`%APPDATA%\EAB\updates\apply-update.log` 记录 `begin / installer / currentPid / installer exit / installed / restart / ok / error`；`apply-spawn.log` 记录辅助进程启动与退出。
- 限制：安装阶段仍需用户点一次 UAC“是”；安装包未代码签名；不做灰度、限速和断点续传；重启会中断当前 Agent 任务和终端会话，因此不做全自动静默重启。

## 安装与卸载

安装器用 NSIS 3 编译，脚本在 `installer/eab-installer.nsi`，不依赖 electron-builder。

- 默认安装到 `C:\Program Files\EAB`；安装向导的「选择安装位置」页可以点“浏览”改到其他目录。
- 安装前会先结束正在运行的 `EAB.exe`，避免 Electron 文件被占用；只按映像名结束，不使用 `taskkill /T`，否则会连自动更新的辅助进程一起结束。
- 升级安装直接覆盖 `$INSTDIR`，不需要先卸载旧版本；安装器会重建快捷方式、卸载项和版本标记，`%APPDATA%\EAB` 的登录状态与服务器地址保留。
- 安装完成后写入开始菜单 `EAB` 程序组、公共桌面快捷方式，以及 `HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\EAB` 卸载项；同时注册 `HKLM\Software\Classes\eab` 与 `shell\open\command`，卸载时清理。
- 卸载向导包含欢迎、卸载选项、确认、进度、完成五页；可在“卸载选项”页勾选同时删除 `%APPDATA%\EAB`，默认保留。
- 安装阶段读取安装包的 `Zone.Identifier`（`HostUrl` / `ReferrerUrl`），把来源服务器 origin 写入 `resources\app\desktop-config.json`；构建时也可用 `EAB_DESKTOP_SERVER_URL` / `EAB_DESKTOP_URL` 兜底。
- 安装器释放 `$INSTDIR\assets\eab.ico`，桌面快捷方式、开始菜单和“应用和功能”共用这个多尺寸品牌图标；不要再只引用 `resources\app` 外的未释放路径。
- 卸载会删除程序目录、开始菜单、桌面快捷方式和注册表项；程序目录通过 `.eab-install` 标记确认，避免误删用户选错目录。
- 安装包和卸载器仍未做代码签名，Windows 可能提示“未知发布者”。

## 已实现

- 首次启动与连接失败统一进入服务连接页：首次配置、连接失败原因、健康检查结果、重试、返回对话和“仍然保存”都在同一页完成；启动时已保存地址不可达、返回 404/403/500 或返回 EAB 错误 JSON 时都回到该页，不再落空白错误页或原始 JSON；管理端口会被健康检查识别并提示员工端地址；
- 常驻托盘：点窗口关闭按钮只隐藏主窗口，Electron 进程、桌面桥、终端会话和网页标签继续保留；托盘左键/双击或菜单「打开 EAB」恢复原窗口，不重新加载；托盘菜单提供检查更新和「退出 EAB」；再次启动客户端只唤回已有实例，不产生第二个进程；Windows 注销/关机不拦截退出；
- 常驻体验：支持开机自启（安装版写入 `HKCU\...\Run`，带 `--background` 静默进托盘）、`Ctrl+Alt+E` 全局唤回、窗口位置/大小/最大化状态记忆；窗口隐藏时关闭 Chromium 后台节流，保持会话 SSE 和后台任务状态更新；
- 后台通知：窗口在后台、被最小化或用户在别的会话时，任务完成、失败/部分完成、工具审批、需要补充信息会发系统通知；通知只保留状态句和动作句，不拼接会话标题或回答正文；点击通知恢复窗口、切到对应会话并滚动到具体消息；设置页「通知」分类提供「任务提醒」总开关、四类「提醒范围」、「提醒声音」和跨午夜「免打扰」时段；审批提醒不受免打扰限制；打包版不提供测试提醒入口；
- 桌面状态反馈：后台提醒触发任务栏闪烁，窗口重新获得焦点或从托盘恢复后停止；运行中任务用任务栏不确定进度，全部结束清除；托盘 tooltip/菜单显示“N 个任务执行中 · N 条未读提醒”；连续 1.2 秒内的多条完成提醒合并为“N 条任务已完成”，失败、审批、补充信息保持即时；
- 运行期保持：渲染层每 2 秒汇报运行中任务数，大于 0 时主进程用 `powerSaveBlocker('prevent-app-suspension')` 阻止应用挂起，归零释放；不阻止用户手动睡眠；
- 连接状态：SSE 断开 1.5 秒仍未恢复时，窗口标题变为“EAB · 连接中断”，托盘 tooltip 同步提示；重连后恢复“EAB”；
- 设置页分类：桌面端左侧固定分类导航，右侧单类卡片内容；分类为「账户」「对话与语音」「通知」「客户端」「诊断」，选中分类写入 `localStorage` 的 `eab.settings.tab`，再次打开设置恢复到上次分类；Web 端只显示账户与对话语音，桌面专属分类自动隐藏；设置页不再纵向长滚动，切换分类时重置内容区滚动位置；
- 客户端分类：桌面端显示「服务连接」「检查更新」「关闭窗口」「开机自动启动」「快捷唤回」「电脑接管」「高危操作确认」；诊断分类提供「打开日志目录」「导出诊断包」；旧单列设置页的测试提醒、桌面免登录码入口均已移除；
- 本机项目文件与 HTML 预览：项目主页新增「文件」页签，按目录浏览项目根目录；点 `.html/.htm` 直接在右侧原生标签页运行，CSS、JS、图片、字体等相对资源按同项目路径加载；协议处理器显式返回 UTF-8 MIME，中文不会乱码；项目外路径、敏感文件、非 HTML 入口页和远程网页跳转均被拒绝；非 HTML 文件仍用系统默认应用打开；
- 电脑接管：设置 → 客户端提供「关闭 / 本次对话 / 始终允许」，默认关闭；「本次对话」只授权当前会话，8 小时后过期；Agent 可截屏、枚举/聚焦窗口、最小化/最大化/还原/关闭、启动应用或文件、移动/点击/拖拽/滚轮、按键、输入中文、读写剪贴板；截屏坐标从物理像素换算成 DIP 后再点击，125% 缩放不会偏移；helper 以无 BOM UTF-8 收发 JSON，中文输入不再乱码；每次动作写入 `%APPDATA%\EAB\logs\computer-control.log`，不记录截图 base64；接管开启时聊天头部显示「电脑接管中 停止」胶囊，点击立即关闭；
- 真实对话可用性：主进程对所有发往 EAB 服务的请求统一注入 `x-eab-desktop` / `x-eab-desktop-device`，不再依赖渲染层 `desktopInfo` 初始化；能力路由命中“电脑接管 / 鼠标 / 键盘 / 窗口 / 截屏 / 启动应用”时直接下发 `computer`，模型不用先搜索工具目录；`status` 返回 `authorized`，`mode=always` 时不会因 `sessionEnabled=false` 被误判为无权限；
- 多显示器与截图压缩：`status` 返回全部显示器，`screenshot` 可传 `displayId` 指定副屏；`maxDimension` 控制最长边（默认 2560，范围 960–3840），4K/超宽屏按比例缩小，模型仍按截图像素给坐标，桌面端换算 DIP；
- 动作后观察：任意动作可带 `observe:true`，动作成功后延迟 260ms 自动截屏，结果直接附带 `screenshot` 文件；
- 高危操作确认：默认开启，`launch` 和 `window state=close` 执行前弹 Electron 原生确认框，默认拒绝；勾选「以后不再确认」后写入 `confirmSensitive:false`；设置页可切换「每次确认 / 不确认」，界面通过 `eab:computer-control-changed` 同步；
- 管理后台独立窗口：工作台点「更多 → 管理后台」不再替换当前窗口，主进程通过 `eab:open-console` 打开独立 `BrowserWindow`（`EAB 管理后台`、原生标题栏、默认 1360×900、最小 1024×720、单例复用、关闭后回焦工作台）；复用同一 `webSession()` 的 SSO Cookie，但**不加载工作台 preload**，后台页面拿不到 `eabDesktop`、电脑接管、终端或文件 IPC；只允许当前服务主机的 `/admin` 地址和后台同源导航，外链交系统浏览器；后台「返回对话」命中工作台 `/chat` 时拦截导航并关闭后台窗口，回到原工作台而不是在后台窗口加载网页版对话；加载失败显示「重试 / 关闭」原生提示；窗口位置尺寸独立保存在 `desktop-config.json` 的 `consoleWindow`；Web 端仍保持当前标签跳转；
- 桌面登录态：桌面端使用 Electron 默认持久会话保存员工 Cookie，登录一次后只要登录态未过期，安装覆盖、重启、重新打开都直接进入工作台；关闭时调用 `flushStorageData()` 与 `cookies.flushStore()` 落盘，卸载时默认保留 `%APPDATA%\EAB`；
- 深链：安装器注册 `eab://`，支持 `eab://open?session=<id>&message=<id>`；单实例、`open-url` 和启动参数都走同一解析；渲染层完成会话/标签恢复后发 `desktop-target-ready`，主进程再投递，冷启动不会被恢复流程覆盖；
- 崩溃与日志：本地 `crashReporter`（不上传）、`%APPDATA%\EAB\logs\main.log` 5MB 轮转、`%APPDATA%\EAB\CrashDumps`；设置页可打开日志目录、导出脱敏诊断 JSON（版本、连接、运行态、偏好、日志尾部、崩溃列表）；
- 视觉壳（Windows）：主窗口 `frame:false` 去掉系统标题栏，保留 `thickFrame` 原生缩放边框和 `hasShadow` 系统阴影；`chat.html` 顶部自绘 38px 标题栏，左侧品牌、右侧最小化/最大化/关闭，最大化时切换还原图标；
- 标题栏交互：空白区和品牌区可拖动窗口，按钮区 `no-drag`；双击标题栏切换最大化/还原；关闭仍只隐藏到托盘，不结束进程；窗口失焦时品牌和按钮降透明度，关闭按钮保持可辨认；
- 桌面与聊天页统一：桌面端隐藏侧栏原 `.side-brand`，把品牌收进标题栏；聊天区、设置页和登录页整体下移 38px，登录浮层从标题栏下缘开始；Web 模式不显示标题栏、不增加顶部内边距；
- 深色主题复用 `--surface` / `--text` / `--line`，标题栏、按钮 hover 和关闭按钮红色态随主题变化，支持 `prefers-reduced-motion`；
- 原生网页标签：打开、导航、后退、前进、刷新、关闭、标题/URL/favicon/加载态同步；
- 内网 HTTP 语音：启动时把当前 EAB 服务 origin 声明为可信来源，`navigator.mediaDevices` 和语音对话在无 HTTPS 的内网地址下也可用；只作用于当前 EAB 地址，右侧第三方网站不继承；
- 标签页行为对齐豆包浏览器：普通链接同页跳转，`target=_blank` / `window.open` / Ctrl+点击新开标签，Ctrl+点击和中键后台打开；
- 原生页右键菜单、Ctrl+T/W/Tab/L、Alt+←→、F5/Ctrl+R 快捷键；
- 原生视口 bounds 跟随 `#web-frame-shell`，窗口缩放后自动重排；
- 桌面模式不再请求 `/api/browser/workspace/:pageId/frame`，也不启动 JPEG 取帧定时器；
- 主窗口和原生标签共享持久会话，登录一次两边通用；
- 服务器驱动自动更新：启动后 12 秒检查、之后每 4 小时；发现新版本后台自动下载，下载完成用 EAB 自绘浮层只确认一次；`%APPDATA%\EAB\updates\pending-update.json` 持久化就绪状态，重启客户端不重复下载；SHA256 校验、`RunAs` 静默安装并自动重启；下载失败只在状态里提示，不打断当前任务；
- 品牌图标：构建时用 rcedit 把 `eab.ico` 写入 `EAB.exe`，并释放到 `$INSTDIR\assets`；快捷方式、标题栏、任务栏、资源管理器一致；
- 安全默认值：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，只允许 http/https，标签弹窗由 EAB 自己接管，其他外链交给系统浏览器。

## 已知限制

- Agent 浏览器操作已接入 `list/open/activate/snapshot/click/type/press/scroll/navigate/back/forward/reload/screenshot/close`；搜索框输入后可传 `press` 按 Enter 提交，点击搜索按钮也放行；登录、支付、上传下载和含密码/邮箱/文件的敏感表单仍拒绝。`screenshot` 时如果右侧工作台已收起，桌面端会先让 UI 展开当前标签再截图，不再返回空图。桌面标签的拖拽排序、批量关闭等用户手势仍是前端本地能力，尚未纳入 Agent 工具。
- 桌面首次启动仍需登录；登录成功后由 Electron 默认持久会话保存 Cookie，后续启动、覆盖安装和进程重启都复用该登录态，不再提供桌面免登录码。
- 本机 HTML 预览只覆盖静态 HTML 与同项目相对资源，不内置开发服务器、热更新或 `npm run dev`；需要框架开发服务器时，先在项目终端启动，再用普通 `http://localhost` 标签页打开。
- 电脑接管当前只实现 Windows；UAC 安全桌面、以管理员权限运行的窗口不会被普通权限的 helper 操作，需要用户先手动处理提权。删除文件、改系统设置、安装软件、支付、账号登录等敏感动作暂无逐次二次确认，授权边界依赖本机开关。
- 管理后台窗口使用 Windows 原生标题栏，不套用工作台的品牌自绘标题栏；标题固定为 `EAB 管理后台`，窗口会在任务栏单独出现。原生标题栏的 Snap Layouts 行为随 Windows 版本，当前不做自定义 hover 热区。
- 安装包未做代码签名；更新安装阶段会触发一次 UAC；崩溃报告只落本地，不上传。
- Windows 自绘标题栏尚未接入原生 Snap Layout 悬停热区，最大化按钮悬停不会弹出贴边布局选择；拖拽贴边、缩放、双击和系统阴影已可用。当前测试机为 Windows 10 1909，Snap Layouts 是 Windows 11 能力，无法在本机验证；Windows 11 需要原生窗口过程 hook 或改用系统标题栏覆盖层。
- 暂无 macOS / Linux 构建；当前只发布 Windows x64 安装包。macOS 继续使用系统原生标题栏。
