# EAB 桌面端可借鉴 DSH NEXT 能力分析

> **执行状态（2026-12-09 复核）**：参考资料，不作为执行依据。
>
> 壳层硬化建议按执行版择项落地。
>
> 下方原始状态行若与本节冲突，以本节为准。

> 调研对象：本机 `DSH NEXT 2.0.22-next` 的 `resources/app.asar` 反解产物，以及 `C:\Users\shq\.dsh` 运行数据。
> 对照对象：`packages/desktop` 当前 EAB 桌面端。
> 调研方式：只读，不改 DSH、不改 EAB、不提交、不推送。
> 结论时间：2026-12-04。

## 0. 结论先行

DSH NEXT 和 EAB 桌面端不是同一类产品：

- **DSH NEXT = Electron 壳 + 本地 Host + Profile 组合**，聊天、工具、会话、插件都在本机跑。
- **EAB 桌面端 = Electron 壳 + 远程 EAB 服务**，业务、会话、Agent、知识库都在服务端跑，桌面端主要负责窗口、原生浏览器、终端、电脑接管和更新。

因此，**能直接搬到 EAB 的是“桌面壳层能力”，不是 DSH 的 Agent 运行时**。最值得做的按优先级是：

1. **P0：渲染进程崩溃自恢复 + 安全模式 + 失败报告**。EAB 现在只记日志，崩溃后直接销毁全部网页标签和终端，用户没有恢复入口。
2. **P1：多连接 Profile**。EAB 现在只有一个 `serverUrl` 和一个 `persist:eab-web-*` 分区，无法把公司 c1、测试环境、不同租户的登录态、窗口和设置隔离开。
3. **P1：Agent 浏览器隔离与租约**。EAB 所有标签共用一个登录分区，Agent 的 `browser` 工具可以读取用户已登录页面；DSH 用独立 guest 分区、租约、禁下载、禁权限、禁访问宿主来隔离。
4. **P1：原生文件桥**。DSH 支持受控下载、另存为、取消/超时、重名处理、原生拖出、剪贴板图片读取；EAB 目前产物主要靠系统默认应用打开，缺少拖出和受控保存。
5. **P1：企业网络代理适配**。EAB 页面和健康检查走 Electron 会话，但桌面桥与自动更新走 Node `fetch`，在 PAC/HTTP 代理环境下可能页面能开、桥和更新却失败。

第二梯队是终端环境净化、管理员启动保护、桌面数据备份、诊断增强、权限桥、原生标题栏覆盖层。**不建议直接搬**的是 DSH 的局域网 HTTPS 本地网关、插件市场、Agent Team/CUA/沙箱运行时。

一句话：**DSH 值得学的是“壳的可靠性、隔离和本地桥”；不值得学的是它作为本地 Agent Host 的整套运行时。**

## 1. 分析边界与证据等级

### 1.1 本机实际拿到的是什么

- DSH NEXT 安装目录：`C:\Users\shq\AppData\Local\Programs\DSH NEXT`
- 主体：`resources\app.asar`，约 237 MB，入口 `lib/main.js`
- 版本：`2.0.22-next`，包名 `dsh-desktop-next`
- 反解后的代码带 `//#region src/...` 标记，能看清模块边界，但不是 TypeScript 源码仓库
- `D:\dsh` 下是 `dsh-mrrp`、`dsh-ding-card` 两个插件项目，不是 DSH 桌面端源码

所以本文是**对编译产物的装配级分析**，不是源码级重构方案。若要把某项能力做成 EAB 自己的实现，应按 EAB 代码风格重写，而不是直接复制 DSH 代码。

### 1.2 证据等级

| 等级 | 含义 | 本文用法 |
|---|---|---|
| A | `main.js` / preload 里实际注册并调用 | 可认定为 DSH 已实现并装配 |
| B | 模块存在，但受 profile/feature/偏好开关控制 | 只能认定“代码具备”，不能认定“当前开启” |
| C | 只在 `package.json` 依赖里出现 | 不作为已启用能力 |

### 1.3 DSH 当前运行状态

- 当前 active profile：`desktop`
- profile 清单：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@xmanrui/dsh-im`、`@agents-anywhere/dsh-bridge-next`、`dsh-our-free-model`
- `DEFAULT_FEATURES`：`remoteControl: false`、`market: false`
- `DEFAULT_PREFERENCES`：`browserAccess: false`、`networkExposure: "loopback"`、`port: 0`、`lanPort: 0`

也就是说，**局域网访问、插件市场、远程控制这些是 DSH 代码里具备、但默认关闭的能力**，不能当成“DSH 现在已经在用”的能力来对标。CUA 原生驱动在 `cordis.patch.yml` 里更是 `disabled: true`。

## 2. DSH 桌面能力分层

| 层级 | DSH 代表能力 | 与 EAB 的关系 |
|---|---|---|
| 桌面壳层 | 窗口、托盘、通知、更新、崩溃报告、恢复、数据目录、Profile、快捷键、诊断 | 可直接借鉴，EAB 已有部分 |
| 本地集成层 | 浏览器 guest 隔离、文件保存/拖拽、剪贴板图片、权限桥、终端环境、系统代理、管理员降权 | 最值得借鉴，EAB 缺口集中在这里 |
| 本地 Host 层 | loopback HTTP/WS、LAN HTTPS、浏览器访问令牌、应用下载、插件 bundle/市场、远程控制 | 与 EAB“远程服务 + 轻客户端”架构不匹配，谨慎 |
| Agent 运行时层 | 会话、工具、MCP、技能、子 Agent、任务图、沙箱、语音、CUA | 属于 EAB 服务端/AGT 范畴，不应搬进桌面端 |

## 3. 可拓展清单

| 优先级 | 能力 | DSH 已确认做法 | EAB 现状 | 建议 |
|---|---|---|---|---|
| P0 | 渲染进程自恢复与安全模式 | 0/1/3 秒重试、30 秒健康超时、60 秒稳定后清零、耗尽后进恢复/失败报告 | `render-process-gone` 只记日志，随后销毁全部视图和终端 | 直接做，收益最大 |
| P1 | 多连接 Profile | 每 profile 独立目录、清单、特性、激活项 | 单一 `serverUrl` + 单一 `EAB_DESKTOP_OWNER` 分区 | 做“轻量连接 Profile”，不做 DSH 的插件 Profile |
| P1 | Agent 浏览器隔离与租约 | 每 workspace 独立 guest 分区、租约、禁权限、禁下载、禁宿主访问 | 主窗口和所有标签共用一个持久分区 | 先隔离 Agent 标签，用户标签保持 SSO |
| P1 | 原生文件桥 | 受控下载/另存为、重名递增、取消/超时、原生拖出、剪贴板图片限流 | 产物主要用系统默认应用打开，无拖出/受控保存 | 做独立 `file-bridge`，不要开放任意路径 |
| P1 | 企业代理适配 | PAC/HTTP/SOCKS 解析、三 URL 探测、Electron 会话 | 页面与健康检查走 Electron；桥和更新走 Node `fetch` | 统一走 `webSession().fetch` 或代理 dispatcher |
| P2 | 终端环境净化 + 管理员启动保护 | 敏感环境变量模型、启动降权、低完整性检查 | `terminal-host` 直接展开 `process.env`；未检测管理员启动 | 默认净化，保留“完整继承”开关 |
| P2 | 桌面数据备份/迁移 | Host 停止时复制、进度、排除缓存、不移动原数据 | 只有诊断导出，没有配置/登录态备份 | 做“导出桌面数据”，默认不含 Cookie |
| P2 | 诊断增强 | 30 秒内存采样、5 秒故障快照、结构化事件日志、历史导出 | 有主日志、CrashDumps、诊断 JSON | 增加内存环和事件日志即可 |
| P2 | 权限桥 | 聚焦窗口 + 用户手势 + 系统设置跳转 | 仅用命令行为 HTTP 内网放开 mediaDevices | 需要摄像头/屏幕共享时再做 |
| P2 | 原生标题栏覆盖层 | `titleBarStyle: hidden` + `titleBarOverlay` | 自绘 `frame:false`，Windows 11 无 Snap Layout 热区 | 在 Win11 上单独验证 |
| 不做 | LAN HTTPS 本地网关 | 私有 CA、30 天叶证书、IP SAN、令牌、Cookie 会话上限 | 远程客户端，不托管本地 Host | 只有“桌面当网关”产品才做 |
| 不做 | 插件市场/本地 pnpm | profile bundle 安装、卸载、回滚 | 已有服务端插件/技能体系 | 不要造第二个插件入口 |
| 不做 | Agent Team/MCP/CUA/沙箱 | Host 侧运行时 | EAB 服务端/AGT 已有投入 | 搬进桌面会重复建设 |

## 4. 重点能力拆解

### P0：渲染进程自恢复与安全模式

**DSH 的做法**

反解文件 `lib/main.js` 的 `src/renderer-recovery.ts` 区域：

- 重试延迟固定为 `[0, 1000, 3000]` 毫秒。
- 每次重载后等页面 `did-finish-load`，再等渲染层上报健康；总健康超时 30 秒。
- 页面健康且稳定 60 秒后，重试计数清零。
- 连续失败耗尽后，不再无限重载，转入恢复模式并写失败报告。
- 监听 `render-process-gone`、`preload-error`、主框架 `did-fail-load`，三类都进入同一个恢复状态机。
- 安全模式使用独立临时环境，固定关闭通知、浏览器访问、LAN 等可选偏好，只保留最小可用环境。

**EAB 现状**

`packages/desktop/main.mjs`：

- 第 117-121 行：`render-process-gone` / `child-process-gone` 只写 `console.error`。
- 第 4716-4721 行：主窗口 `render-process-gone` 时，持久化标签后直接 `destroyAllViews()`、`destroyAllTerminals()`。
- 第 844 行附近：`did-fail-load` 只做连接失败页，不区分“页面崩溃”与“服务不可达”。

这意味着主窗口渲染进程一崩，右侧网页标签和终端会话都会被主动销毁，用户只能重开。

**建议实现**

1. 新增 `renderer-recovery.mjs`，状态机照 DSH 的三段式：`idle → scheduled/waiting → exhausted`。
2. 主窗口 `render-process-gone` 不再销毁 `browserViews` 和 `terminals`：
   - `WebContentsView` 和 PTY 都在主进程/独立宿主里，主页面崩溃后仍可存活。
   - 先隐藏视图、保留 PTY，重载主页面后通过现有 `eab:browser-tabs` / 终端快照重新绑定。
3. 重载健康判定用现有 `desktop-target-ready` 或新增 `eab:renderer-healthy`，30 秒超时。
4. 耗尽后打开 `setup.html` 的“恢复模式”分支，提供：
   - 重试
   - 以安全模式启动
   - 导出诊断
   - 清除桌面缓存（保留服务地址和登录态）
   - 更换服务地址
   - 退出
5. 安全模式用 `EAB_DESKTOP_SAFE_MODE=1`：
   - 跳过 `restorePendingUpdate()`、跳过标签/终端/电脑接管恢复
   - 不启动桌面桥的本地能力
   - 仍加载 `/chat`，保留登录态
6. 失败报告至少包含：版本、服务地址、最近 200 条结构化事件、崩溃原因、内存快照、标签/终端数量。

**验收**

- 用 `webContents.forcefullyCrashRenderer()` 注入主页面崩溃，3 秒内自动重载。
- 重载后原网页标签和终端仍在，能重新绑定。
- 连续 3 次失败后进入恢复页，不再无限重载。
- 安全模式能进入工作台，且电脑接管/终端/标签恢复均关闭。

**成本与风险**

约 3-5 人日。风险主要在“主页面重载后重新绑定标签/终端”，需要把现有 `hideAllViews()`、`browserTabsRestored`、终端快照逻辑串起来；不要在新页面加载完成前恢复视图。

### P1：多连接 Profile

**DSH 的做法**

`lib/recovery-*.js` 的 `NextProfiles`：

- 每个 profile 一个目录，包含自己的 `package.json`、`cordis.patch.yml`、特性文件。
- `desktop-next.json` 只存 active profile 名。
- profile 名称有严格白名单，禁止路径穿越和 Windows 保留名。
- 切 profile 不是换一个 URL，而是换一整套本地配置、插件、会话和开关。

**EAB 现状**

`main.mjs`：

- 第 2811-2814 行：`browserPartition()` 只按 `EAB_DESKTOP_OWNER` 生成 `persist:eab-web-*`。
- 配置只有一个 `serverUrl`，设置页只有“服务连接”，没有多环境概念。
- 窗口状态、标签、终端、设置都挂在同一个 `desktop-config.json`。

**建议实现（轻量版）**

不要照搬 DSH 的插件 Profile，只做“连接 Profile”：

```json
{
  "activeProfile": "prod-c1",
  "profiles": [
    {
      "id": "prod-c1",
      "name": "生产 · c1",
      "serverUrl": "https://jy.eab/chat?company=c1",
      "partition": "persist:eab-web-prod-c1",
      "preferences": {},
      "windowState": {}
    },
    {
      "id": "test",
      "name": "测试环境",
      "serverUrl": "http://10.0.0.5:8787/chat",
      "partition": "persist:eab-web-test"
    }
  ]
}
```

- 首次启动把现有 `serverUrl` 迁成 `default` profile，继续用原 `persist:eab-web-<owner>`，保证老用户登录态不丢。
- 设置页增加“连接管理”：新增、重命名、设为默认、删除（删除只删配置，不清 Cookie）。
- 标题栏或托盘显示当前 profile 名，避免多环境误操作。
- 深链增加 `profile` 参数；没带时用 active profile。
- 每个 profile 独立窗口状态、标签快照、终端快照、通知偏好。

**验收**

- 同一台机器上 c1 和测试环境各自登录，互不串 Cookie。
- 切换 profile 后标签、终端、窗口位置互不污染。
- 老配置升级后仍直接进入原工作台，不需要重新登录。

**成本与风险**

约 4-6 人日。最大风险是 Cookie 迁移：默认 profile 必须复用原分区名；不要新建分区后再复制 Cookie，容易触发 SameSite/加密存储问题。

### P1：Agent 浏览器隔离与租约

**DSH 的做法**

`lib/browser-guests-*.js`：

- 每个 workspace 一个进程生命周期内的独立分区 `dsh-sidebar-browser-<uuid>`，workspace 内标签共享，workspace 间隔离。
- 每个 guest 有随机 lease，`will-attach-webview` 校验 owner、lease、partition，三者不对就拒绝。
- guest 强制 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webviewTag: false`、`plugins: false`。
- 权限请求、权限检查、设备权限、屏幕共享全部拒绝。
- `will-download` 直接 `preventDefault()`。
- 请求过滤：禁止带用户名密码的 URL，禁止访问当前应用 Host（含 localhost/127.0.0.1 同端口）。
- 弹窗不新开 guest，转交 owner 决定。

**EAB 现状**

- `README.md` 第 9 行：主窗口、原生网页标签、登录会话共用一个 `persist:eab-web-*` 分区。
- Agent 的 `browser` 工具直接操作这些原生标签，能 `snapshot` 页面内容。
- 现有防护是“登录、支付、上传下载、含密码/邮箱/文件的敏感表单拒绝”，但没有把 Agent 标签和用户登录态做进程级隔离。
- 如果 Agent 被诱导打开 EAB 管理后台或用户已登录的第三方 SaaS，页面内容仍可能被读取。

**建议实现**

分两步，不要一次性改掉用户标签的 SSO：

1. **先加“标签所有权”**：每个标签记录 `owner: user | agent`、`profileId`、`createdBy`。
2. **Agent 标签走独立分区**：`persist:eab-agent-<profileId>` 或每次会话临时分区；不继承用户 Cookie。
3. **加 `CapabilityLease`**：`sessionId + tabId + allowedOrigins + expiresAt`；Agent 的 `open/activate/snapshot/click/type/...` 都先校验租约。
4. **禁访问 EAB 宿主**：Agent 分区请求过滤掉当前 `chatUrl` 的 origin、`/admin`、`localhost` 同端口。
5. **权限/下载默认拒绝**：Agent 标签不允许摄像头、麦克风、屏幕共享、下载；需要时走显式“用户接管该标签”流程。
6. **UI 标注**：Agent 标签加“隔离浏览”标识；用户点“转为我的标签”时才复制 URL 到用户分区，不复制 Cookie。

**验收**

- Agent 打开 `https://jy.eab/admin` 被拒绝。
- Agent 无法读取用户在用户标签里登录的第三方页面。
- 用户标签仍保持一次登录、全标签共享。
- Agent 标签弹窗仍能按现有规则转交主窗口。

**成本与风险**

约 8-12 人日。需要同步改服务端 `browser` 工具的目标选择逻辑；如果只改桌面端，Agent 仍可能操作到用户标签。风险是某些业务需要 Agent 在已登录 SaaS 里操作，必须保留“用户显式授权当前标签”的例外。

### P1：原生文件桥

**DSH 的做法**

`lib/upstream-family-*.js`：

- `installFileActions` 支持 `download` 和 `saveAs` 两种模式。
- 下载用 `#dsh-download=<uuid>` 标记关联到发起窗口；非 owner 的下载直接取消。
- 默认下载到系统 Downloads，重名自动 `名称 (1).扩展名`；另存为弹系统保存框。
- 下载中断/取消会删除已占位的部分文件；5 分钟超时。
- 剪贴板图片通过 Chromium `net.request` 读取，不走 Node `fetch`，因此继承系统代理和系统证书；重定向手动校验，30 秒超时，最大 64 MB。
- 原生拖出用 `webContents.startDrag({ file, icon })`，拖前校验文件大小、mtime、SHA256，防止拖出过程中文件被替换。

**EAB 现状**

- 产物目前主要是“用系统默认应用打开”，没有统一“保存/另存为/拖出”。
- 本机项目文件只服务 HTML 预览，不能从聊天产物直接拖到 Explorer/Word。
- `local-files.mjs` 有路径边界和敏感文件拦截，但没有“受控下载 + 原生拖拽”这一层。

**建议实现**

新增 `packages/desktop/file-bridge.mjs`：

- `eab:file-save`：入参 `url`、`name`、`mode`、`mediaType`；只允许 http/https 且同源或服务端显式签发的下载地址；用 `webSession().fetch` 带 Cookie 下载。
- `eab:file-drag`：入参 `artifactId` 或项目内相对路径；只允许 `%APPDATA%\EAB\artifacts` 缓存目录和已绑定项目根；拖前校验大小/SHA256。
- `eab:clipboard-image`：读剪贴板图片，限制 64 MB，写临时 PNG 后返回句柄。
- 统一临时目录清理：启动清、退出清、超过 7 天清。
- 文件名处理：去路径分隔符、Windows 保留名、重名递增；中文名保持 UTF-8。
- 下载进度走 IPC 事件，支持取消；取消后删除 `.part`。

**验收**

- 聊天产物可直接拖进 Explorer 和 Word。
- 另存为中文文件名不乱码，重名不覆盖。
- 下载取消后无残留 `.part`。
- 构造 `..\..\`、绝对路径、符号链接路径均被拒绝。

**成本与风险**

约 5-7 人日。风险是磁盘占满和路径穿越；必须给 artifacts 目录设配额和定期清理。

### P1：企业网络代理适配

**DSH 的做法**

`lib/system-proxy-*.js`：

- 解析 `http_proxy` / `https_proxy` / `all_proxy` 和 PAC。
- `session.resolveProxy` 返回 `DIRECT`、`PROXY host:port`、多级 failover，取第一个可路由项。
- 拒绝 SOCKS/QUIC 这类 Node HTTP 传输不能直接走的 PAC 类型，避免“看起来配了、实际不通”。
- 用 3 个 URL 探测：API、npm registry、HTTP API，覆盖企业 PAC 对 HTTPS/HTTP 的不同路由。

**EAB 现状**

`main.mjs`：

- 第 2618 行：健康检查用 `webSession().fetch`，走 Electron 网络栈。
- 第 2396、4025、4264 行：桌面桥、更新检查、更新下载用 Node 全局 `fetch`，不自动继承 Electron 的 PAC/系统代理。
- 结果可能是：页面能打开、语音能用，但桌面桥请求和自动更新失败。

**建议实现**

- 新增 `desktop-fetch.mjs`，统一封装：
  - 优先 `webSession().fetch`（继承 Cookie、代理、证书）
  - 需要 Node 流式下载时，用 `session.resolveProxy` + `undici` ProxyAgent
  - 支持 `NO_PROXY`、PAC、代理认证
- 替换 `main.mjs` 里 2396、4025、4264 三处 Node `fetch`。
- 更新下载保留边下边算 SHA256、断点续传可后续再加。

**验收**

- 在 PAC 代理环境里，健康检查、桌面桥、更新检查、安装包下载全部可用。
- 直连环境不回归。
- 代理返回 `SOCKS5` 时给出明确“不支持”提示，而不是静默失败。

**成本与风险**

约 3-5 人日。Electron `net.fetch` 与 Node `fetch` 在流式响应、AbortSignal、重定向行为上有差异，需要补测试。

### P2：终端环境净化 + 管理员启动保护

**DSH 的做法**

- `@deepseek-ai/dsh-subprocess` 提供 `SENSITIVE_ENV_PATTERN`、`DSH_ENV_PREFIX`、`scrubbedParentEnv`。
- 启动时检测管理员令牌，并用普通用户令牌重启，避免 Chromium GPU 进程和子进程在提权令牌下启动失败。
- 低于 Medium 完整性时也有明确检查。

**EAB 现状**

`terminal-host.mjs` 第 86-92 行：

```js
const env = {
  ...process.env,
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  TERM_PROGRAM: 'EAB',
  EAB_TERMINAL: '1',
}
delete env.ELECTRON_RUN_AS_NODE
```

终端会继承桌面进程的全部环境变量，包括模型密钥、数据库密码、代理凭据等。

**建议实现**

- 默认只继承安全白名单：`PATH`、`SystemRoot`、`USERPROFILE`、`TEMP`、`TMP`、`LANG`、`LC_*`、`ComSpec`、`PATHEXT`。
- 丢弃名称匹配 `*_KEY`、`*_TOKEN`、`*_SECRET`、`*_PASSWORD`、`*_CREDENTIAL`、`*_DSN` 的变量。
- 设置页加“终端继承完整环境（不推荐）”，默认关闭。
- 启动时用 PowerShell 检测当前进程是否以管理员令牌运行：
  ```powershell
  [Security.Principal.WindowsPrincipal]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  ```
- 如果是管理员，顶部提示“建议以普通权限运行”，提供“退出并重新以普通权限启动”，不自动提权/降权。

**验收**

- 终端里 `Get-ChildItem Env:` 看不到测试用的 `OPENAI_API_KEY`、`EAB_TEST_SECRET`。
- 管理员启动时出现提示；普通启动不提示。
- 需要完整环境的用户可手动开启开关。

**成本与风险**

约 1-2 人日。风险是某些开发工具依赖环境变量；默认净化可能让终端行为变化，必须给开关和迁移提示。

### P2：桌面数据备份/迁移

DSH 在 Host 停止时复制数据目录，排除窗口/浏览器缓存，显示进度，复制失败也会恢复 Host。EAB 可做“导出桌面数据”：

- 包含：`desktop-config.json`、桌面偏好、窗口状态、标签快照、更新记录。
- 默认不包含：Cookie、登录态、CrashDumps、缓存。
- 可选“包含登录态”时用 `safeStorage` 加密，并明确提示敏感。
- 导入时校验版本、路径、SHA256；不覆盖当前数据，先备份到 `recovery/`。

约 2-4 人日。适合企业 IT 换机/排障，不建议做成自动云备份。

### P2：诊断增强

EAB 已有 `crashReporter`、5 MB 主日志、CrashDumps、脱敏诊断 JSON。可补 DSH 的两点：

- **内存环**：每 30 秒采样 `app.getAppMetrics()`，保留最近 N 个点；`render-process-gone` / `child-process-gone` 时落一份 5 秒内的故障快照。
- **结构化事件日志**：`source/event/fields` JSONL，按大小轮转，导出时脱敏；用于回答“崩溃前最后发生了什么”。

约 3-4 人日。不要把日志上传服务端，保持本地-only。

### P2：权限桥

DSH 的权限请求要求：

- 发送者必须是主窗口主框架
- 窗口必须聚焦
- 页面必须有用户手势（`navigator.userActivation.isActive`）
- 麦克风/屏幕/辅助功能分别查询、请求、打开系统设置

EAB 目前只用 `unsafely-treat-insecure-origin-as-secure` 放开 HTTP 内网 `mediaDevices`，没有显式权限处理。若后续加摄像头、屏幕共享、会议，建议按 DSH 的模式加“聚焦 + 手势 + 系统设置跳转”，避免网页静默申请权限。

### P2：原生标题栏覆盖层

EAB 当前 `frame:false` 自绘标题栏，Windows 11 没有 Snap Layout 悬停热区。DSH 用：

```js
titleBarStyle: 'hidden',
titleBarOverlay: { color: '#00000000', symbolColor: '#7f858f', height: 36 },
thickFrame: true,
```

这套在 Windows 上保留原生窗口按钮和 Snap Layout 行为。EAB 若要做，需要同步改 `chat.html` 标题栏高度、拖拽区和按钮区；当前测试机是 Windows 10 1909，无法验证，必须在 Win11 上单独验收。

### P2：更新安装优雅退出

DSH 安装器用 `--dsh-installer-quit` 让运行中的实例先落盘退出；EAB 安装器目前按映像名结束 `EAB.exe`。可加一个安装前握手：

- 安装器发送 `--eab-installer-quit`
- EAB 收到后 `flushStorageData()`、`cookies.flushStore()`、保存标签/窗口状态，然后退出
- 安装器等待最多 10 秒，再执行覆盖

这能降低更新后登录态/标签快照丢失的概率，约 1-2 人日。

## 5. 不建议直接搬的能力

### 5.1 LAN HTTPS 本地网关

DSH 的实现很完整：私有 CA、10 年 CA、30 天叶证书、IP SAN、`safeStorage` 封装私钥、TLS 1.2、HTTP/WS 反代、只允许指定地址、普通浏览器访问令牌、Cookie 会话上限。

但它是为“本机 Host 对外提供聊天页面”设计的。EAB 桌面端不托管聊天服务，页面在远程 EAB 上；要在 EAB 复刻，等于新增一个“本地反向代理 + 远程会话转发 + 手机配对”的新产品面，安全风险很高。除非明确要做“桌面当网关/手机遥控本机能力”，否则不建议。

### 5.2 插件市场/本地 pnpm

DSH 的插件是 profile bundle，桌面端内置 pnpm 做安装、卸载、回滚、健康检查。EAB 已有服务端插件/技能体系和单独的 DSH 插件兼容方案；再在桌面端造一个本地插件市场，会出现两套安装入口、两套权限和两套审计，不建议。

### 5.3 Agent Team / MCP / CUA / 沙箱

这些是 DSH Host 侧的 Agent 运行时能力。EAB 的服务端已有 AGT 多 Agent、任务图、工具审批、RBAC/审计；CUA 原生驱动在 DSH 当前配置里还是禁用状态。把它们搬进桌面端会重复建设，也会破坏 EAB 的多租户和审计边界。

## 6. 实施顺序建议

### 第一波（约 1 周）

1. 渲染进程自恢复 + 安全模式 + 失败报告。
2. 终端环境净化 + 管理员启动保护（可并行）。

### 第二波（约 2 周）

3. 多连接 Profile（先迁移默认 profile，保证老用户不重登）。
4. 原生文件桥（保存/另存为/拖出/剪贴板图片）。
5. 企业代理适配（替换三处 Node `fetch`）。

### 第三波（约 2-3 周）

6. Agent 浏览器隔离与租约（先做标签所有权和宿主拦截，再做独立分区）。
7. 桌面数据备份/迁移。
8. 内存环 + 结构化事件日志。

### 第四波（按需）

9. 权限桥（上摄像头/屏幕共享时）。
10. Windows 11 原生标题栏覆盖层。
11. 更新安装优雅退出。

## 7. 验收与风险清单

### 7.1 必须补的测试

- **崩溃恢复**：强制崩溃主 renderer；标签/终端存活；3 次失败进恢复页。
- **Profile 隔离**：两个 profile 的 Cookie、标签、窗口状态互不污染。
- **浏览器隔离**：Agent 标签访问 EAB 宿主被拒绝；用户标签 SSO 不受影响。
- **文件桥**：路径穿越、符号链接、重名、取消、超时、磁盘配额。
- **代理**：PAC、HTTP 代理、NO_PROXY、代理认证、SOCKS 不支持提示。
- **终端环境**：敏感变量不出现；完整继承开关生效。

### 7.2 安全边界

- 不把 `eabDesktop` preload 暴露给管理后台窗口，保持现有边界。
- 文件桥只允许 artifacts 缓存和已绑定项目根，不接受渲染层任意绝对路径。
- Agent 浏览器分区不能带用户 Cookie；宿主 origin 必须在请求层拦截，不能只靠 UI 隐藏。
- 安全模式不能默认继承完整环境变量，不能自动打开电脑接管。
- 所有新增 IPC 都要校验 `event.sender === mainWindow.webContents` 和主框架，不能只校验窗口存在。

### 7.3 兼容性

- 默认 Profile 必须复用现有 `persist:eab-web-<owner>`，否则老用户会掉登录。
- 文件桥和标签所有权要兼容现有标签快照格式，升级后不丢标签。
- 代理改造要保留直连、HTTP、HTTPS、PAC 四种路径，不能只测公司网络。

## 8. 参考证据索引

### DSH NEXT

- `lib/main.js`：`src/renderer-recovery.ts`、`src/windows-elevation.ts`、`src/lan-https-certificate.ts`、`src/data-directory.ts`、`src/desktop-shortcuts.ts`
- `lib/desktop-runtime-*.js`：`DesktopBackendController`、`DesktopDiagnostics`、`LanHttpsIngress`、`NextDesktopRuntime`
- `lib/browser-guests-*.js`：`DesktopBrowserGuests`
- `lib/browser-sessions-*.js`：普通浏览器会话 Cookie 上限
- `lib/desktop-browser-access-*.js`：`x-dsh-desktop-renderer` 令牌与普通浏览器开关
- `lib/upstream-family-*.js`：`installFileActions`、`installDesktopFileDrag`
- `lib/app-downloads-*.js`：受控下载路由
- `lib/system-proxy-*.js`：PAC/代理探测
- `lib/memory-monitor-*.js`：30 秒采样与故障快照
- `lib/recovery-*.js`：`NextProfiles`、`NextRecovery`
- `lib/desktop-contract-*.js`：默认偏好、安全模式偏好
- `cordis.patch.yml`：`computer-use-cua-driver-native` 默认 `disabled: true`

### EAB 桌面端

- `packages/desktop/main.mjs`：117-121 崩溃只记日志；4716-4721 崩溃销毁视图/终端；2811-2814 单分区；2396/4025/4264 Node `fetch`
- `packages/desktop/terminal-host.mjs`：86-92 继承完整 `process.env`
- `packages/desktop/README.md`：第 9 行共享分区；第 130 行 Snap Layout 已知限制
- `packages/desktop/setup.html`：现有连接失败/首次配置页，可作为恢复模式入口
- `packages/desktop/release/EAB-Setup-2026.12.04-x64.exe`：当前已构建安装包

## 9. 最终判断

EAB 不需要变成 DSH。EAB 需要的是把 DSH 已经验证过的**桌面壳可靠性**补上：

- 崩了能自恢复，而不是销毁现场；
- 多环境能隔离，而不是共用一个登录分区；
- Agent 浏览有边界，而不是和用户登录态混在一起；
- 产物能保存/拖出，而不是只能“用默认应用打开”；
- 企业代理下桥和更新也能通，而不是只有页面能开。

这五件事做完，EAB 桌面端的产品完整度会明显上一个台阶，而且不需要改服务端架构。
