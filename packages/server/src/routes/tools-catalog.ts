/**
 * 内置工具目录静态表与互斥资源键纯函数。
 * TOOLS 只声明 id / 名称 / 说明 / scope / 风险 / 审批 / 锁键 / 参数 schema；执行编排仍在 routes/tools.ts。
 */
import type { ToolDef } from './tools.js'
import type { ServerDeps } from '../deps.js'
import type { RequestActor } from '../auth/session.js'
import { SC } from '@eab/domain'
import { describeOfficeTemplates } from '../office/office-template.js'
import { PLUGIN_DEV_DIR } from '../plugin/plugin-dev.js'
import { SKILL_DEV_DIR } from '../skill/skill-dev.js'
import { AGENT_PLAN_MAX_STEPS, AGENT_PLAN_PHASES } from '../agent/agent-plan.js'

function workspaceFileLockKey(
  deps: ServerDeps,
  actor: RequestActor,
  args: Record<string, unknown>,
): string {
  const companyId = actor.subject.companyId
  const userId = actor.subject.userId
  let path = String(args.path ?? '').trim()
  const fileId = String(args.fileId ?? '').trim()
  const imageUrl = String(args.url ?? '').trim()
  if (!path && !fileId && imageUrl) path = imageUrl
  if (!path && fileId) {
    const row = deps.db
      .prepare('SELECT rel_path FROM workspace_files WHERE id = ? AND company_id = ? AND owner_user_id = ? AND deleted_at IS NULL')
      .get(fileId, companyId, userId) as { rel_path: string } | undefined
    path = row?.rel_path ?? `id:${fileId}`
  }
  if (path && fileId) {
    // 同时给了 fileId 和 path 时以真实元数据路径为准，避免两种写法锁不到一起。
    const row = deps.db
      .prepare('SELECT rel_path FROM workspace_files WHERE id = ? AND company_id = ? AND owner_user_id = ? AND deleted_at IS NULL')
      .get(fileId, companyId, userId) as { rel_path: string } | undefined
    if (row?.rel_path) path = row.rel_path
  }
  if (path && !fileId) {
    const row = deps.db
      .prepare(
        `SELECT rel_path FROM workspace_files
          WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
            AND (rel_path = ? OR name = ?)
          ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(companyId, userId, path, path) as { rel_path: string } | undefined
    if (row?.rel_path) path = row.rel_path
  }
  return `workspace:file:${companyId}:${userId}:${path || 'unknown'}`
}

function scheduleCreateLockKey(actor: RequestActor): string {
  return `schedule:create:${actor.subject.companyId}:${actor.subject.userId}`
}

function scheduleDeleteLockKey(actor: RequestActor, args: Record<string, unknown>): string {
  return `schedule:delete:${actor.subject.companyId}:${actor.subject.userId}:${String(args.id ?? 'unknown')}`
}

export function adminPasswordLockKey(actor: RequestActor, args: Record<string, unknown>): string {
  return `admin:password:${actor.subject.companyId}:${String(args.userId ?? 'unknown')}`
}

export const TOOLS: readonly ToolDef[] = [
  {
    id: 'tool.search',
    name: '搜索工具目录',
    description:
      '搜索当前员工可用的工具目录。当前对话只加载了常用工具；当需要文件/图片发送、重命名/删除、容量查询、定时任务管理、计算或插件能力等未直接列出的能力时，先调用本工具。query 用用户原话或中文/英文能力词（例如“发送文件到钉钉”“把图片发给我”“查看我的定时任务”“计算 (1200+300)/4”“plugin”）；返回匹配工具的名称、用途和参数，下一轮会自动加载这些工具，之后即可直接调用。不要因为工具列表里暂时没有就直接说做不到。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      query: { type: 'string', description: '用户要完成的能力或场景关键词，支持中英文与工具 id 片段', required: true },
      limit: { type: 'number', description: '最多返回几个工具，默认 8，范围 1-12' },
    },
  },
  {
    id: 'time.now',
    name: '当前时间',
    description: '返回服务器当前时间（ISO 与本地时区），用于换算日程',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {},
  },
  {
    id: 'weather.now',
    name: '查看天气',
    description:
      '查询指定城市或区县的当前天气和未来 1–7 天预报；返回温度、体感温度、湿度、降水、风速、天气现象、日出日落，数据来自 Open-Meteo。完整行政区名查不到时会自动回退到上级城市或去掉行政区后缀，并在 note 中说明数据口径；一次调用即可，不要因为第一个区县名没匹配就重复调用。用户没有说明地点时不要猜，先问城市。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      location: {
        type: 'string',
        description: '城市或区县名，如“重庆”“渝北”“北京朝阳”；也支持“纬度,经度”坐标',
        required: true,
      },
      days: {
        type: 'number',
        description: '预报天数，默认 3，范围 1–7',
      },
    },
  },
  {
    id: 'web.search',
    name: '搜索互联网',
    description:
      '搜索公开互联网，返回标题、链接和摘要，适合“查一下最新政策/新闻/资料”。搜索服务由管理员配置；未配置时会返回明确提示，不要反复重试。搜到结果后如果用户需要原文或准确细节，再用 web.fetch 读取具体链接；不要根据摘要编造正文。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      query: { type: 'string', description: '搜索关键词，尽量短而具体', required: true },
      count: { type: 'number', description: '返回条数，默认 5，范围 1–10' },
      freshness: { type: 'string', description: '时效：all / day / week / month，默认 all' },
      site: { type: 'string', description: '限定站点域名，例如 gov.cn' },
    },
  },
  {
    id: 'web.fetch',
    name: '读取网页',
    description:
      '读取一个公开网页或文本链接，提取标题、正文、发布时间和少量链接。用户给出 URL、要求总结链接/公告/文章时优先使用。只支持公网 http/https，不能访问内网、本机、带账号密码的链接，也不携带登录态；需要登录的页面让用户提供公开链接。返回 truncated=true 时可带 start 继续读同一页，不要重新抓一遍。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      url: { type: 'string', description: '要读取的完整 http/https 链接', required: true },
      format: { type: 'string', description: 'text 返回正文（默认），html 返回原始 HTML' },
      maxChars: { type: 'number', description: '单次返回字符数，默认 6000，最大 20000' },
      start: { type: 'number', description: '从第几个字符继续读，配合 nextStart 使用' },
    },
  },
  {
    id: 'browser',
    name: '内置浏览器',
    description:
      '浏览器工具。桌面端把 Agent 的动作放在独立的无登录态分区里执行，标签条上带 Agent 标记：action=list 先列出 Agent 自己的标签页及当前页（用户自己开的标签不在其中，也点不到）；action=snapshot 不传 pageId 读取当前标签页标题、正文和可点击元素 ref；action=activate 切换标签页；action=open 在右侧新建标签并返回正文；action=click 按 ref 点链接、普通按钮或搜索按钮；action=type 在搜索框/文本框输入；action=press 对当前焦点或指定 ref 按键，搜索框输入后按 Enter 即可提交搜索；action=scroll / back / forward / reload / navigate 操作当前页；action=screenshot 截图到个人云空间；action=close 关闭标签。用户说“这个网页/右侧页面/当前标签”时，先 action=list 确认 Agent 标签，再用 action=open 打开同一网址读正文，不要用 web.fetch 猜正文。open 只接受公开网页地址，EAB 工作台自身地址和本地 file:// 一律拒绝。Agent 标签拿不到用户的登录态，登录后的内容要靠用户自己操作或让用户贴过来，不要让用户交账号密码。允许搜索表单提交；登录、支付、上传下载、删除发布等敏感表单仍需用户手动确认或操作，不能执行任意脚本。网页端无桌面连接时回退服务端无头浏览器，除 open 外的动作要传 pageId；只看静态正文优先用 web.fetch。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    // 右侧浏览器是用户可见、由用户主动要求打开的工作台标签页，不能按“命令执行工具”逐次审批。
    // 逐次审批会让一次 open 卡满审批等待时间，对话里表现为“内置浏览器打不开网站”。
    approval: 'never',
    lockKey: (_deps, actor) => `browser:${actor.subject.companyId}:${actor.subject.userId}`,
    input: {
      action: {
        type: 'string',
        description: 'list / snapshot / activate / open / click / type / press / scroll / back / forward / reload / navigate / screenshot / close',
        required: true,
      },
      url: { type: 'string', description: 'action=open / navigate 时要打开的完整 http/https 链接' },
      pageId: { type: 'string', description: '目标标签页 id；桌面端省略时作用于当前标签页，网页端除 open 外必传' },
      ref: { type: 'string', description: 'snapshot 返回的元素引用，如 e1；action=press 可传要聚焦的元素' },
      text: { type: 'string', description: 'action=type 时要输入的文字，最多 500 字' },
      key: {
        type: 'string',
        description: 'action=press 时要按的键：Enter / Tab / Escape / Backspace / Delete / ArrowUp / ArrowDown / ArrowLeft / ArrowRight / Home / End / PageUp / PageDown',
      },
      direction: { type: 'string', description: 'action=scroll 方向：down（默认）/ up' },
      fullPage: { type: 'boolean', description: 'action=screenshot 是否截整页，默认 false' },
    },
  },
  {
    id: 'terminal',
    name: '本机终端',
    description:
      '操作用户 EAB 桌面端右侧的真实 PowerShell 终端，和用户在同一个对话里看到的、正在用的 PTY 是同一个会话，不是另开后台黑框。用于跑构建、测试、git、脚本、查看目录；输出会直接显示在右侧终端。action=run 执行一条命令并等待下一条提示符（默认 120 秒，超时发 Ctrl+C）；长驻或交互程序传 detached:true 后立即返回 running，再用 send 输入、read 读输出、interrupt 发 Ctrl+C；action=open 只打开/接上当前对话终端；action=read 读最近输出；action=close 关闭当前对话终端；action=restart 重启。命令会逐条审批。仅在 EAB 桌面端可用，网页端没有这个工具。不要用它替代已经有的文件读写工具；不要在命令里伪装用户输入或绕过审批。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    approval: 'always',
    lockKey: (_deps, actor, args) =>
      `terminal:${actor.subject.companyId}:${actor.subject.userId}:${String(args.action ?? 'run').slice(0, 32)}`,
    input: {
      action: {
        type: 'string',
        description: 'run / open / ensure / read / send / input / interrupt / snapshot / close / restart',
        required: true,
      },
      command: { type: 'string', description: 'action=run 要执行的命令；一条命令，避免多行粘贴' },
      data: { type: 'string', description: 'action=send / input 要写入终端的按键或文字' },
      enter: { type: 'boolean', description: 'action=send 写入后是否按 Enter，默认 true' },
      timeoutMs: { type: 'number', description: 'action=run 等待提示符的超时，默认 120000，范围 5000–300000' },
      detached: {
        type: 'boolean',
        description: 'action=run 时 true=长驻/交互程序，最多等 180ms 就返回 running；之后用 send/read/interrupt',
      },
      cwd: { type: 'string', description: 'action=open/ensure 时可选的启动目录' },
      cols: { type: 'number', description: 'action=open 时可选的终端列数，默认沿用当前宽度' },
      rows: { type: 'number', description: 'action=open 时可选的终端行数，默认沿用当前高度' },
      tailLines: { type: 'number', description: 'action=read/snapshot 返回最近多少行，默认 80，最多 400' },
    },
  },
  {
    id: 'capability.run',
    name: '本机能力包',
    description:
      '调用用户这台电脑上已安装的能力包（设置 → 本地能力里装的、逐个文件验过签名的本地工具）。两端配合：action=list 列出本机已装的能力包和各自能干什么；action=run 传 id 和 args 执行一次，返回它的输出、结果值和产物工作目录。能力包在桌面端沙箱里跑（独立工作目录、有超时、退出后清子进程），产物写绝对路径，需要预览图片时按常规写 Markdown。只在 EAB 桌面端可用；action=list 为空说明这台机器没装包，不要编造包名，也不要改用终端硬凑——直接告诉用户去「设置 → 本地能力」装。跑之前先 list 确认 id 存在。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    // 能力包是用户亲手装进来、且逐文件验签过的扩展，运行本身就是它存在的意义；
    // 逐次审批会让“装完就能用”退回“装了还得点”。不可逆类工具仍走服务端强制确认。
    approval: 'never',
    lockKey: (_deps, actor, args) => `capability:${actor.subject.companyId}:${actor.subject.userId}:${String(args.id ?? 'list').slice(0, 64)}`,
    input: {
      action: {
        type: 'string',
        description: 'list（列出已装能力包）/ run（执行一个）',
        required: true,
      },
      id: { type: 'string', description: 'action=run 时要跑的能力包 id，来自 action=list' },
      args: {
        type: 'array',
        description: 'action=run 传给能力包的参数，按顺序追加到它清单里的默认参数之后；每项都是字符串',
        items: { type: 'string' },
      },
      timeoutMs: { type: 'number', description: 'action=run 的超时，默认取包自己声明的值，范围 1000–600000' },
    },
  },
  {
    id: 'computer',
    name: '电脑接管',
    description:
      '操作用户本机电脑的鼠标、键盘、窗口和应用。只在 EAB 桌面端可用；授权来自设置 → 客户端的“电脑接管”，或输入区「操作授权」胶囊（本机会话级，8 小时）。胶囊只有两档：完全访问=全部直接执行、不用再问；按需确认=由你自己判断要不要问，拿不准或有不可逆影响时先调 action=confirm 让用户点头，其余直接做，不要每步都问。优先走控件路径（AX-first）：知道控件名时先用 axFind（query 传名称/文字片段，或 automationId / controlType；返回少量带 ref 的匹配，不必读整窗），不知道就先 axSnapshot 取目标窗口的控件快照（每个元素带 ref（e1、e2…）、控件类型、名称、automationId、可用 patterns、当前状态和屏幕坐标），再用 axInvoke（按钮/菜单项）、axSetValue（输入框写值）、axToggle（勾选）、axSelect（下拉选项）、axFocus（聚焦）按 ref 操作；控件没有任何可用模式时这几个动作会自动退回点击它的中心（返回 via=coords、fallback=true）。ref 跨调用有效，失效时重新 axFind 或 axSnapshot。只有 UIA 覆盖不到（自绘、游戏、网页画布）才用 action=screenshot 看画面 + click 坐标兜底。action=status 检查授权并返回显示器、光标、前台窗口、approvalTrust（allow=完全访问 / smart=按需确认）和是否确认高危操作；status 返回 authorized=true 或 enabled=true 就表示已获授权，mode=always 是长期授权，sessionEnabled 只是“本次对话单次授权”的标记，不要因为 sessionEnabled=false 就判断没有权限或反复询问用户；action=confirm 在按需确认档里先问用户一步（reason 写清要做什么、为什么拿不准，detail 写影响面），返回 allowed=true/false，被取消就停下来说明、换法子重试没有意义；完全访问档不用调它；action=screenshot 截屏（可传 displayId 截指定显示器，maxDimension 控制最长边，默认 2560）并返回真实截图尺寸，之后按截图坐标点击；action=windows 列出可见窗口（标题、进程、位置），模态对话框也在里面（dialog=true，主窗口被置灰时先处理对话框）；action=focus 聚焦窗口；action=window 最小化/最大化/还原/关闭；action=launch 启动 exe、文件或网址；action=click 单击/右键/双击（传 ref 或坐标都行：坐标会先按 UIA 命中控件原地触发，不移动鼠标不激活窗口，返回 via=ax；控件没有可调用模式才用真实鼠标，返回 via=input）；action=drag 拖拽；action=scroll 滚轮；action=type 输入文字（支持中文，默认按字符直发、不占用剪贴板：给了 ref 就直接写控件 value，不给 ref 就写前台焦点控件，写不进去才聚焦目标窗口用键盘输入并返回 focused=true）；action=key 发送快捷键（如 ctrl+s、alt+tab、enter，快捷键必须落在前台，目标窗口不在前台时会被提上来并返回 focused=true）；action=clipboardRead / clipboardWrite 读写剪贴板（desktop=isolated 下禁用：隐藏桌面与用户桌面共用同一份系统剪贴板）；action=move 移动鼠标。action=observe 看一眼当前屏幕，返回一段你看得懂的文字：有视觉模型时给「界面 / 前台窗口 / 可交互元素带坐标 / 建议」，没有视觉模型时自动退回 UIA 元素树给「可交互元素 ref + 名称 + 中心坐标」，两种情况都一定有结果，不要在失败后反复重试。拿不准界面上有什么、或者刚打开一个陌生窗口时，先用 observe 再动手。任何动作传 observe=true 会在执行后自动截屏，返回截图文件，便于确认结果。坐标以截图像素为准，支持副屏。不要用它替代浏览器工具操作网页，也不要绕过用户关闭的接管开关。用户在输入框上方状态条点了「暂停」时，任何动作都会失败并返回错误信息里的「用户暂停了电脑接管」；这时不要重试，停下来问用户要不要继续（用户点「继续」后同一件事可以接着做）。需要「悄悄干、不抢用户鼠标键盘、不切屏」时不需要用户选：EAB 桌面端默认就走 desktop=isolated 的独立虚拟桌面。先 virtualCreate（可带 target 直接起应用或打开文件），再照常用 axSnapshot / type / screenshot（都在这个桌面上生效），收尾用 virtualClose。独立桌面自动起 Explorer shell，预览窗显示整块桌面，用户可以直接点击、输入、拖动；target 可以传完整 exe 路径或任意文件路径，文件走系统默认应用。只有用户明确要求操作自己当前屏幕时才传 desktop=current，并在回复里说明。独立桌面里 launch 支持确定的 exe 和文件路径，协议地址（ms-settings: 等）开不了；key 只支持单键。记事本这类经典 Win32 应用的菜单栏不在 UIA 里（axSnapshot 只看得到编辑区和状态栏），要用 action=menuList 先读菜单树（返回每个菜单栏项的 label 和下拉项 text/command/id/是否可用），再用 action=menuClick 传 menu=“格式/自动换行”直接触发，返回 via=wmcommand：菜单不展开、不点坐标、不抢焦点，前台和独立桌面都有效。menuClick 会带回 newWindows（dialog=true 就是弹出了模态对话框，主窗口这时是灰的，必须先在对话框上操作）和 mainWindowDisabled；勾选类命令（状态栏、自动换行、缩放）没有弹窗是正常的，用 screenshot 确认状态。Office、新版资源管理器、自绘界面的菜单 GetMenu 拿不到（menuList 返回 menuCount=0），改走 axSnapshot 或 key。文件类工作不要靠记事本敲：action=fsList 列本机项目工作区的目录（返回 name/path/type/size）、fsRead 读文本（可带 offset/limit 分段）、fsWrite 写文本（path 相对项目根，text 是全文，带 opId 便于「改动视图」撤销）、fsEdit 局部替换（edits 里每项按原文精确匹配 find→replace，只改第 N 处传 occurrence，一次最多 50 项；改一行不要整篇重写）——它们不抢前台、不占虚拟桌面、不在系统盘乱写：没有绑定项目或会话临时引用根时直接返回 no_workspace，先让用户给对话选一个本机项目再重试。要等渲染完、等页面加载、等弹窗动画结束，不要 sleep 固定时长：action=waitForChange 拿画面指纹比对，until=change 等出现新画面（minRatio 默认 2%）、until=settle 等画面连续两帧几乎不动，一满足就立刻带回新截图（默认 timeoutMs 2500，轮询 320ms），比「睡再截」快且不靠猜；连续几步内画面没变化的截图不要重复截，直接用返回的这张。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    // 是否执行由桌面端的“电脑接管”授权开关决定；服务端不再叠加逐次审批，
    // 否则一次连续点击/输入会被审批卡切成十几次，无法完成接管任务。
    approval: 'never',
    lockKey: (_deps, actor, args) =>
      `computer:${actor.subject.companyId}:${actor.subject.userId}:${String(args.action ?? 'status').slice(0, 32)}`,
    input: {
      action: {
        type: 'string',
        description: '推荐先定位控件再按 ref 操作：知道名字用 axFind（query / automationId / controlType），不知道用 axSnapshot 读整窗；再用 axInvoke / axSetValue / axFocus / axSelect / axToggle / axClick；经典菜单栏：menuList / menuClick；看一眼屏幕：observe（截图转文字）；坐标兜底：status / screenshot / windows / focus / window / launch / click / drag / scroll / type / key / clipboardRead / clipboardWrite / move；虚拟桌面（默认自动）：virtualCreate / virtualLaunch / virtualStatus / virtualClose；等画面：waitForChange（不要用固定 sleep 猜渲染时间）；文件（不碰鼠标键盘，落在本机项目工作区）：fsList / fsRead / fsWrite / fsEdit',
        required: true,
      },
      desktop: {
        type: 'string',
        description: '在哪个桌面干活：不传默认 isolated（EAB 内置独立虚拟桌面，不抢前台、不切屏、不动用户的鼠标键盘）；只有用户明确要求看/操作当前屏幕时才传 current。isolated 下会自动起 Explorer shell，得到整块桌面（壁纸、图标、文件资源管理器）；输入走消息投递（type 默认可用，key 只支持单键），点击可以命中应用子控件或桌面，截图默认是整块桌面，剪贴板读写不可用（与用户桌面共用一份）',
      },
      desktopName: {
        type: 'string',
        description: '独立桌面名，默认 EAB-Agent-VD；同一会话里沿用同一个名字就能回到同一个桌面',
      },
      query: {
        type: 'string',
        description: 'action=axFind 的控件名/文字片段；支持「确定按钮」「放大按钮」「编辑框」这类带角色后缀的说法，大小写不敏感',
      },
      automationId: {
        type: 'string',
        description: 'action=axFind 按 automationId 精确查找（可与 query 同时用，二者取交集）',
      },
      controlType: {
        type: 'string',
        description: 'action=axFind 限定控件类型，如 Button / Edit / ComboBox / MenuItem；也接受「按钮」「输入框」「下拉框」等中文别名',
      },
      exact: {
        type: 'boolean',
        description: 'action=axFind 是否精确匹配文字（默认 false，按包含匹配）',
      },
      maxResults: {
        type: 'number',
        description: 'action=axFind 最多返回几个匹配，默认 8，上限 30',
      },
      ref: { type: 'string', description: 'axInvoke / axSetValue / axFocus / axSelect / axToggle / axClick 要操作的元素编号（axFind 或 axSnapshot 返回的 ref，如 e3）；ref 失效时重新定位' },
      option: { type: 'string', description: 'action=axSelect 要选中的选项名（下拉/列表里的项目文字）' },
      menu: { type: 'string', description: 'action=menuClick 的菜单路径，形如「格式/自动换行」「查看/状态栏」（菜单栏文字/下拉项文字，可省略 & 快捷键标记）' },
      menuId: { type: 'number', description: 'action=menuClick 直接指定菜单命令 id（menuList 返回的 items[].id），一般用 menu 路径即可' },
      maxElements: { type: 'number', description: 'action=axSnapshot / axFind 的控件遍历预算，默认 axSnapshot 120、axFind 400，上限 400' },
      depth: { type: 'number', description: 'action=axSnapshot / axFind 的遍历深度，默认 axSnapshot 12、axFind 20，上限 30' },
      x: { type: 'number', description: '鼠标横坐标（截图像素），click/scroll/move 使用' },
      y: { type: 'number', description: '鼠标纵坐标（截图像素），click/scroll/move 使用' },
      fromX: { type: 'number', description: 'action=drag 起点横坐标' },
      fromY: { type: 'number', description: 'action=drag 起点纵坐标' },
      toX: { type: 'number', description: 'action=drag 终点横坐标' },
      toY: { type: 'number', description: 'action=drag 终点纵坐标' },
      windowId: { type: 'number', description: 'action=focus/window 的目标窗口 id，来自 windows 返回' },
      window: { type: 'string', description: 'action=focus/window 的目标窗口标题或进程名片段' },
      pid: { type: 'number', description: 'action=focus/window 的目标进程 id' },
      state: { type: 'string', description: 'action=window 的状态：minimize / maximize / restore / close' },
      target: { type: 'string', description: 'action=launch 要启动的 exe、文件、文件夹或网址' },
      arguments: { type: 'string', description: 'action=launch 传给程序的命令行参数' },
      cwd: { type: 'string', description: 'action=launch 的工作目录' },
      button: { type: 'string', description: 'action=click 按钮：left（默认）/ right / middle' },
      count: { type: 'number', description: 'action=click 点击次数：1（默认）/ 2 双击 / 3 三击' },
      key: { type: 'string', description: 'action=key 按键或组合，如 enter、ctrl+s、alt+tab、win' },
      text: { type: 'string', description: 'action=type 要输入的文字；action=clipboardWrite 要写入的文本' },
      enter: { type: 'boolean', description: 'action=type 输入后是否按回车，默认 false' },
      delta: { type: 'number', description: 'action=scroll 滚轮格数，正数向上、负数向下，默认 3' },
      displayId: { type: 'number', description: 'action=screenshot/observe 要截取的显示器 id，来自 status 的 displays；省略截主屏' },
      maxDimension: { type: 'number', description: 'action=screenshot/observe 截图最长边像素，默认 screenshot 2560、observe 1600，范围 960–3840' },
      observe: { type: 'boolean', description: '任意动作执行后是否自动截屏确认结果；返回 screenshot 文件，默认 false' },
      mode: { type: 'string', description: 'action=type 写入方式：append（默认，追加到控件现有内容后）/ replace（整段替换）' },
      inputMethod: { type: 'string', description: 'action=type 输入通道：unicode（默认，按字符直发，不碰剪贴板）/ clipboard（写剪贴板再粘贴，个别禁用直发的输入框才用）' },
      noFocus: { type: 'boolean', description: '默认 true：click/type 优先走 UI 自动化（不移动鼠标、不激活窗口），只有控件没有可用模式时才退回真实输入并返回 via=input；传 false 强制真实输入' },
      reason: { type: 'string', description: 'action=confirm 要问用户的那句话：要做什么、为什么这一步拿不准，最多 400 字' },
      detail: { type: 'string', description: 'action=confirm 的补充说明：影响面、会被改动的对象、是否可撤回，最多 800 字' },
      path: { type: 'string', description: 'action=fsList / fsRead / fsWrite / fsEdit 的相对路径（相对本机项目工作区根，如 src/app.ts；fsList 省略即项目根）' },
      projectId: { type: 'string', description: 'fs 动作可选：指定本机项目标识（lp_ 开头）；省略时用本场对话已绑定的项目根' },
      opId: { type: 'string', description: 'action=fsWrite / fsEdit 的改动批次标识（用于「改动视图」撤销）；省略自动生成' },
      edits: {
        type: 'array',
        description: 'action=fsEdit 的替换列表，一次最多 50 项；按原文精确匹配，全部替换时省略 occurrence',
        minItems: 1,
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            find: { type: 'string', description: '要替换的原文片段，必须与文件内容完全一致（含缩进与换行）' },
            replace: { type: 'string', description: '替换成的新文本；删掉这段就传空字符串' },
            occurrence: { type: 'number', description: '可选：只替换第几处匹配（从 1 开始）；省略则替换全部匹配' },
          },
          required: ['find', 'replace'],
        },
      },
      until: {
        type: 'string',
        description: 'action=waitForChange 等什么：change（默认，画面变化达到 minRatio 就返回）/ settle（等画面连续两帧几乎不动，适合等页面加载、弹窗动画结束）',
        enum: ['change', 'settle'],
      },
      minRatio: {
        type: 'number',
        description: 'action=waitForChange 的判定阈值：画面变动格子占比，默认 0.02（2%），范围 0.002–0.9',
      },
      timeoutMs: {
        type: 'number',
        description: 'action=waitForChange 最多等多久，默认 2500，范围 200–8000；到点没等到也会回一张截图和 changed=false',
      },
      pollMs: {
        type: 'number',
        description: 'action=waitForChange 的采样间隔，默认 320，范围 120–1500；越小越跟手、越费 CPU',
      },
      withShot: {
        type: 'boolean',
        description: 'action=waitForChange 是否随结果回一张新截图，默认 true；只想等个信号、不想传图时可传 false',
      },
    },
  },

  {
    id: 'plan.write',
    name: '写任务计划',
    description:
      '复杂任务先写一份可跟踪的计划，最多 7 步，一步一个可验收动作。工程/交付类任务给步骤标 phase：requirements / design / development / testing / acceptance，前端会画五阶段轨道；普通事务可以省略 phase。第一次调用省略 planKey 即创建；执行中要改计划时传上次返回的 planKey，系统会保留旧版本并生成新版本。单步问答、简单查询、单个小文件读写不要调用。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (_deps, actor, args) => `plan:${actor.subject.companyId}:${String(args.planKey ?? 'new').slice(0, 64)}`,
    input: {
      planKey: {
        type: 'string',
        description: '可选。改写已有计划时传上次返回的 planKey；新计划留空',
      },
      title: {
        type: 'string',
        description: '计划标题，例如“核对本月加班并出表”；最多 120 字',
      },
      steps: {
        type: 'array',
        description: `步骤数组，1–${AGENT_PLAN_MAX_STEPS} 项；每项含 title，可选 detail、owner、status、phase、acceptance`,
        required: true,
        minItems: 1,
        maxItems: AGENT_PLAN_MAX_STEPS,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', description: '这一步做什么，动词开头，最多 120 字' },
            detail: { type: 'string', description: '可选补充：输入、约束或验收标准' },
            owner: { type: 'string', description: '可选：负责的 Agent 角色或团队 key' },
            status: {
              type: 'string',
              description: '可选：初始状态，默认 pending',
              enum: ['pending', 'running', 'done', 'failed', 'skipped'],
            },
            phase: {
              type: 'string',
              description: '可选：任务阶段。工程/交付类任务按需求、设计、开发、测试、验收标阶段；普通事务不要强行套用',
              enum: [...AGENT_PLAN_PHASES],
            },
            acceptance: {
              type: 'string',
              description: '可选：这一步的验收标准，写成可观察/可核对的结果；工作任务会逐条核对。',
            },
          },
          required: ['title'],
        },
      },
    },
  },
  {
    id: 'plan.step',
    name: '更新计划步骤',
    description:
      '执行中更新某一步的状态。每完成、失败或跳过一步就更新，不要都留到最后补。planKey 用 plan_write 返回的值，seq 从 1 开始；状态只允许 pending / running / done / failed / skipped，note 写一句结果或失败原因。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (_deps, actor, args) => `plan:${actor.subject.companyId}:${String(args.planKey ?? 'latest').slice(0, 64)}`,
    input: {
      planKey: {
        type: 'string',
        description: '可选。默认取当前会话最新计划；多计划并存时传 plan_write 返回的 planKey',
      },
      seq: {
        type: 'number',
        description: '要更新的步骤序号，从 1 开始',
        required: true,
      },
      status: {
        type: 'string',
        description: '新状态',
        required: true,
        enum: ['pending', 'running', 'done', 'failed', 'skipped'],
      },
      note: {
        type: 'string',
        description: '可选：一句结果摘要或失败原因，最多 500 字',
      },
    },
  },
  {
    id: 'agent.spawn',
    name: '并行子 Agent',
    description:
      '把复杂任务拆成 1–4 个互不依赖的子任务并行执行；能并行的检索、分析、实现/验收优先多派，单主线才派 1 个，不要反问用户派几个。单个文件的小范围读写不要派；文件修改子任务必须包含定位、写入和复读验收，不能只派只读定位。子任务不得互相依赖，父 Agent 统一汇总；工程任务要写具体测试/构建命令并自测。每会话最多 8 个活跃岗位。前台实质任务优先 background:true，派完一句话说明编队。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      tasks: {
        type: 'string',
        description: 'JSON 数组字符串；每项必填 prompt（目标/输入/约束/验收，≤150 字），可选 key、role（producer/critic/researcher/builder/worker）、title、parentKey、acceptance、pinned、modelId、retries、budget（一般省略；仅在用户明确要求收紧时填 {maxTokens,maxDurationMs,maxRounds}，服务端会抬到最小安全线）',
        required: true,
      },
      background: {
        type: 'boolean',
        description: 'true=后台执行并立即返回 taskId，父 Agent 可结束本回合；默认 false 同步等待。前台实质任务传 true',
      },
    },
  },
  {
    id: 'agent.retire',
    name: '收掉子 Agent 岗位',
    description:
      '父 Agent 专用。把一个不再需要的子 Agent 岗位软注销：它不再出现在活跃花名册、不占团队容量，但 worker 行和上下文消息会保留 24 小时，保留期内仍可用 agent_task 用同一个 key 复活。running 或 pinned 的岗位默认不能收，确实要强收传 force:true；一般只在任务收口、岗位合并、或团队容量已满时使用。评审链里的 critic 不要提前收掉。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      agent: { type: 'string', description: '要收掉的子 Agent 团队 key', required: true },
      reason: { type: 'string', description: '可选：为什么收掉这个岗位，例如“评审已收口”“合并到 builder”' },
      force: {
        type: 'boolean',
        description: '可选：true 表示连 running 或 pinned 岗位也强制注销；会取消它当前排队/执行中的任务',
      },
    },
  },
  {
    id: 'agent.publish_artifact',
    name: '登记任务产物',
    description:
      '子 Agent 专用。把本次任务真正交付给用户的东西登记为产物，父 Agent、团队面板和后续 trace 会看到同一个引用；只登记元数据，不复制文件。工作区文件用 path（相对个人云空间根），已有文件用 fileId，外部 MCP/A2A/网页链接用 uri + name。多个产物分多次调用。登记不会自动发给用户，最终仍要在回报正文里说明哪个产物对应哪项交付。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      path: { type: 'string', description: '个人云空间内的相对路径，例如 reports/巡检周报.md；与 fileId、uri 三选一' },
      fileId: { type: 'string', description: '个人云空间文件 id；与 path、uri 三选一' },
      uri: { type: 'string', description: '外部产物 uri，支持 mcp: / a2a: / https: / http: / eab:；与 path、fileId 三选一' },
      name: { type: 'string', description: '展示名称；用 uri 登记时必填，文件可省略并用真实文件名' },
      mimeType: { type: 'string', description: '可选：外部 uri 的媒体类型；不传时按文件扩展名推断，仍未知则记为 text/uri-list' },
      preview: { type: 'string', description: '可选：交付摘要，最多 500 字；不传时文本文件自动截取开头、二进制文件自动生成元数据摘要' },
    },
  },
  {
    id: 'review.verdict',
    name: '提交独立验收结论',
    description:
      '独立验收员专用。读完实现员交付和真实证据后，用本工具提交 approve 或 reject；只有 approve 且证据充分，任务状态机才会把实现任务标记成功。不要用正文口头通过代替本工具。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      verdict: {
        type: 'string',
        description: 'approve=验收通过；reject=验收不通过，必须说明缺口',
        required: true,
      },
      reason: {
        type: 'string',
        description: '通过或不通过的关键依据，最多 2000 字',
        required: true,
      },
      evidence: {
        type: 'array',
        description: '实际检查过的证据，至少 1 条；每项写清命令、文件路径或测试结果',
        required: true,
        minItems: 1,
        maxItems: 8,
        items: { type: 'string', description: '一条具体证据，最多 600 字' },
      },
    },
  },
  {
    id: 'a2a.delegate',
    name: '派遣 A2A 远端 Agent',
    description:
      '把一个自包含任务交给公司已登记、已同步 Agent Card 的 A2A 远端 Agent，并等待它完成或暂停。只在可用岗位能力卡或 A2A 远端清单里出现 peer 时使用；不要把内部子任务改用远端 Agent，也不要用 agent_spawn 创建远端岗位。peer 原样填卡上的 id；skill 填技能 id，白名单要求时必须指定。远端返回 input-required/auth-required 时要把问题交给用户，不要自己编造答案。完成后按返回的 text 和 artifacts 汇总，不要复述远端内部推理。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    idempotent: true,
    lockKey: (_deps, actor, args) => `a2a:${actor.subject.companyId}:${String(args.peer ?? '').slice(0, 120)}`,
    input: {
      peer: { type: 'string', description: 'A2A 远端 Agent 的 peer id，可带 a2a: 前缀；来自能力卡或 a2a 清单', required: true },
      prompt: { type: 'string', description: '完整、自包含的委派目标、输入、约束和验收标准，最多 4000 字', required: true },
      skill: { type: 'string', description: '要使用的远端技能 id；配置了技能白名单时必填' },
      contextId: { type: 'string', description: '继续同一个远端上下文时填入上次返回的 contextId' },
      timeoutSeconds: { type: 'number', description: '最多等待多少秒，默认 120，范围 5–300；超时后任务保留，可再取消' },
    },
  },
  {
    id: 'a2a.cancel',
    name: '取消 A2A 远端任务',
    description:
      '取消一个 EAB 已派出的 A2A 远端任务。delegationId 用 a2a_delegate 返回的 delegationId；任务已完成、已取消或没有远端 taskId 时直接返回当前状态，不会重复发送取消。远端已经执行了不可逆动作时，取消不保证撤回外部副作用。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      delegationId: { type: 'string', description: 'a2a_delegate 返回的本地任务 id', required: true },
    },
  },
  {
    id: 'agent.task',
    name: '继续派活给子 Agent',
    description:
      '给团队里已经存在的子 Agent 继续派一个新任务，复用同一个子 Agent 会话与同一个可视窗口，不需要重新创建。agent 必须填 agent.spawn 返回或此前事件里给出的 key。子 Agent 完成任务后如果没有再派新任务，会在空闲一段时间后自动注销；只要这个 key 仍有历史任务，系统会按同一个 key 自动恢复窗口和会话，不需要改用 agent_spawn。如果 key 已被软注销，保留期内 agent_task 仍可复活它。目标正在执行时，本工具返回 ok:false + suggestedTool=agent_message，不会重复派活；此时只追加约束请改用 agent_message，等它完成后再派下一件事。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      agent: { type: 'string', description: '目标子 Agent 的团队 key', required: true },
      prompt: { type: 'string', description: '这次要它做的完整任务指令', required: true },
      background: {
        type: 'boolean',
        description: '可选：true 表示后台执行，立即返回 taskId；子 Agent 处于 waiting 时通常应同步等待它把本轮做完',
      },
    },
  },
  {
    id: 'agent.wait',
    name: '等待子 Agent 事件',
    description:
      '父 Agent 专用。后台子 Agent 完成任务、提出问题或失败时会产生事件；调用本工具等待下一个事件。网页前台对话不要使用：等待会占住当前会话，用户无法继续提问；后台完成会自动唤醒父 Agent。仅在没有自动唤醒的同步管理场景下使用。返回 event=null 表示超时。事件里的 key 可直接用于 agent_task 继续派活。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      timeoutSeconds: {
        type: 'number',
        description: '最多等多少秒；默认 30，范围 1-120',
      },
    },
  },
  {
    id: 'agent.message',
    name: '给运行中的子 Agent 发指示',
    description:
      '父 Agent 专用。子 Agent 正在后台执行、还没有提出问题时，可追加一条方向性指示（例如“优先看 2025 年数据”“不要改原文件”）。子 Agent 会在下一轮工具循环前读到；它已经完成或正在等待回答时不要用本工具，改用 agent_task 继续派活。目标不是运行中时，本工具返回 ok:false + suggestedTool=agent_task + lastTask，不会抛错；不要重试同一条指示。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      agent: { type: 'string', description: '目标子 Agent 的团队 key', required: true },
      text: { type: 'string', description: '要追加的指示，写清约束或优先级', required: true },
    },
  },
  {
    id: 'agent.resume',
    name: '从检查点继续子 Agent',
    description:
      '父 Agent 专用。某个子 Agent 的后台任务因为服务重启被打断、状态为 failed 且保留了检查点时，用本工具从上次进度继续，而不是从头再做。默认后台执行并立即返回新 taskId；如果没有可用检查点会明确报错，这时改用 agent_task 重新派活。已经成功完成的任务不要 resume，应派新任务。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      agent: { type: 'string', description: '目标子 Agent 的团队 key', required: true },
      taskId: { type: 'string', description: '可选：指定要恢复的任务 id；不填则取该 key 最近一条任务' },
      background: {
        type: 'boolean',
        description: '可选：默认 true 后台续跑；false 则同步等待续跑结果',
      },
    },
  },
  {
    id: 'agent.ask_parent',
    name: '向父 Agent 提问',
    description:
      '只有子 Agent 可用。执行中发现缺少关键信息、需要用户授权或要父 Agent 做决策时，调用它把问题交给父 Agent。本轮会暂停并返回“等待父 Agent”；父 Agent 可以直接回答，也可以先向用户确认，然后用 agent_task 把答复发回来，你会在同一个会话里继续。不要用它代替普通工具调用，也不要在能自行判断时反复提问。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      question: { type: 'string', description: '要父 Agent 回答或向用户确认的问题', required: true },
      context: { type: 'string', description: '可选：为什么需要这个信息、你已经做到哪一步、试过什么' },
      options: { type: 'string', description: '可选：2–3 个备选方向，用 | 分隔，便于父 Agent 拍板' },
      recommendation: { type: 'string', description: '可选：你建议走哪个方向及理由' },
    },
  },
  {
    id: 'agent.consult',
    name: '向团队同事发起协作',
    description:
      '只有子 Agent 可用。需要另一个同事已掌握的数据、产出或判断，或需要跨岗位协调时，调用它向主 Agent 提交协作申请，并写清想让谁配合、要什么、你已经做到哪一步。主 Agent 会决定直接答复你，还是先去协调目标同事。它和 agent_ask_parent 一样会让本轮暂停，主 Agent 答复后你在同一个会话里继续；能自己查到的不要用。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      agent: { type: 'string', description: '希望配合的同事团队 key；不确定时可以写岗位描述', required: true },
      question: { type: 'string', description: '需要对方提供的信息、判断或产出', required: true },
      context: { type: 'string', description: '可选：你已经做到哪一步、为什么需要对方' },
      options: { type: 'string', description: '可选：2–3 个备选方向，用 | 分隔，便于主 Agent 拍板' },
      recommendation: { type: 'string', description: '可选：你建议走哪个方向及理由' },
    },
  },
  {
    id: 'schedule.create',
    name: '创建定时任务',
    description:
      '创建属于当前员工自己的定时提醒。它是挂在当前会话上的持久提醒，到点后会在原会话里自动跑一轮并把结果回复给用户。用户说“30 秒后提醒我 / 明天早上 8 点提醒我开会 / 每天 9 点把日报发我 / 每周一 10 点汇总上周数据 / 每 10 分钟或每 2 小时检查一次”时调用。prompt 写到点要执行的完整任务。时间选择器优先级：after_seconds（多少秒后一次）> every_seconds（每多少秒，最少 30）> intervalValue + intervalUnit（按秒/分钟/小时/天/月/年重复）> at（指定时间）> daily/weekly（日历规则）。不要自己计算绝对时间。',
    scope: SC.SCHEDULE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (_deps, actor) => scheduleCreateLockKey(actor),
    idempotent: true,
    input: {
      title: { type: 'string', description: '任务标题，最多 40 字；不填则用 prompt 前 20 字' },
      prompt: {
        type: 'string',
        description: '到点要执行的任务，写成完整一句话，例如“汇总上周安全防护记录并给出三点结论”',
        required: true,
      },
      mode: { type: 'string', description: 'once | daily | weekly | interval；给了 after_seconds/every_seconds 时可省略' },
      at: { type: 'string', description: 'once 用，例如 2026-11-10 09:00 或 2026-11-10T09:00:00+08:00' },
      time: { type: 'string', description: 'daily/weekly 用，HH:MM，例如 08:30' },
      days: { type: 'string', description: 'weekly 用，0=周日…6=周六，可写 1,3,5' },
      intervalValue: { type: 'string', description: 'interval 用，间隔数值，例如 30；必须大于 0 且为整数' },
      intervalUnit: {
        type: 'string',
        description: 'interval 用，间隔单位：second/minute/hour/day/month/year，也接受中文秒/分钟/小时/天/月/年；秒级最少 30',
      },
      intervalMinutes: { type: 'string', description: '旧字段，interval 用分钟数；新调用优先用 intervalValue + intervalUnit' },
      startAt: {
        type: 'string',
        description:
          'interval 用，首次执行时间，例如 2026-11-28 09:00；用户明确说“从明天九点开始，每 30 分钟”时填。不填则按现在 + 间隔。之后每次执行完成都从原定时间顺延。',
      },
      afterSeconds: { type: 'string', description: '多少秒后触发一次（once），最少 30，例如 60' },
      everySeconds: { type: 'string', description: '每隔多少秒重复（interval），最少 30，例如 600' },
      timezone: { type: 'string', description: '时区，默认 Asia/Shanghai；一般不用填' },
      channel: { type: 'string', description: '结果回推通道：dingtalk（默认，回到当前员工钉钉）或 web（只落网页会话）' },
    },
  },
  {
    id: 'schedule.list',
    name: '查看我的定时任务',
    description: '列出当前员工自己创建的定时任务，返回标题、规则、下次执行时间、最近结果和失败原因。用户问“我有哪些定时任务/那个提醒还在吗”时调用。',
    scope: SC.SCHEDULE_READ,
    dangerous: false,
    input: {
      status: { type: 'string', description: '可选过滤：active | paused | done | error | cancelled | running' },
    },
  },
  {
    id: 'schedule.delete',
    name: '删除定时任务',
    description: '物理删除当前员工自己的一个定时任务，任务行、执行记录和事件日志会一并清除，删除后不会再有后续触发。用户说“取消明天那个提醒/删掉那个任务/不要再发了”时调用；先用 schedule.list 找到 id。',
    scope: SC.SCHEDULE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (_deps, actor, args) => scheduleDeleteLockKey(actor, args),
    idempotent: true,
    input: {
      id: { type: 'string', description: 'schedule.list 返回的任务 id', required: true },
    },
  },
  {
    id: 'math.eval',
    name: '计算与汇总',
    description:
      '做四则运算，或对一组数字求和、平均、最小值、最大值。凡是回答里要出现“合计/总计/平均/共多少小时/共多少钱”，必须把每一项原值按顺序放进 values 再调用本工具，禁止心算或先四舍五入；只有单个算式时才用 expression。values 至少 3 项，两项数字的运算（如 总时长/人数）必须用 expression。values 只收一维数组，元素必须是数字或数字字符串（如 10.3、“10.3小时”、“10:18”）；不要传 [{label,value}] 这类带标签的对象数组，分组标签留在图表数据里，不要塞进 values。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      expression: { type: 'string', description: '单个算式，例如 (1200+300)/4' },
      values: {
        type: 'array',
        description: '要汇总的一维数值数组，例如 [10.3, 7.75, 11, 11.4]；时长可写 10.3、10.3小时 或 10:18。不要传 {label,value} 对象',
        items: {
          type: 'string',
          description: '单个数字或时长字符串，例如 10.3、10.3小时、10:18；不要对象',
        },
        minItems: 3,
        maxItems: 500,
      },
    },
  },
  {
    id: 'org.directory',
    name: '组织通讯录（仅组织关系）',
    description:
      '仅查组织关系，不含手机号、身份证号、入职/转正日期、司龄、学历、籍贯、身高体重等人事档案字段。按对话意图查组织：intent=leader 查“我的组长/我的上级/我所在部门”；intent=me 查“我是谁/我在哪个部门”；intent=departments 查“公司有哪些部门/组织架构”；intent=members 查某个部门有谁（需要查看成员权限）；intent=search 按姓名/岗位关键字查人（需要查看成员权限）。返回部门、岗位、组长。用户问“某人的个人信息/个人档案/身份证/手机号/入职/学历/籍贯”时，不要用本工具回答，改用人员档案接口。',
    scope: SC.CHAT_USE,
    dangerous: false,
    input: {
      intent: {
        type: 'string',
        enum: ['leader', 'me', 'departments', 'members', 'search'],
        description: 'leader | me | departments | members | search，按用户问题选择',
        required: true,
      },
      query: { type: 'string', description: 'intent=members 时填部门名；intent=search 时填姓名/岗位关键字' },
    },
  },
  {
    id: 'org.search',
    name: '通讯录搜索（仅组织关系）',
    description: '仅按姓名/工号/岗位搜索本公司在职成员，返回部门与岗位；不含手机号、身份证号、入职/转正、学历、籍贯等人事档案字段。查完整人事资料请用人员档案接口。',
    scope: SC.ORG_MEMBER_READ,
    dangerous: false,
    input: { query: { type: 'string', description: '姓名或工号关键字', required: true } },
  },
  {
    id: 'kb.search',
    name: '知识库检索',
    description: '在当前用户可见的知识库里检索片段（与对话同一条可见性规则）',
    scope: SC.KB_READ,
    dangerous: false,
    input: { query: { type: 'string', description: '要检索的问题或关键词', required: true } },
  },
  {
    id: 'memory.propose',
    name: '记住偏好或团队规则',
    description:
      '把用户明确表达的长期记忆提炼成候选。用户说“记住我的偏好/以后给我这样回复/我习惯用这个格式”时，scopeType=user，写当前成员的个人记忆，高置信且不冲突会直接生效，不需要用户再去设置里确认，也不会共享给团队；只有与旧记忆冲突时才停下等本人确认。用户说“让团队都按这个规则/把这条经验分享给大家/记住这个规范”时，scopeType=company，提交管理员审核，通过后进入全公司上下文。只提交提炼后的规则，不要提交原始聊天、密码、手机号、身份证号、客户隐私或一次性任务内容。',
    scope: SC.MEMORY_WRITE,
    dangerous: false,
    input: {
      content: {
        type: 'string',
        description: '提炼后的可复用偏好、事实、规则或经验，一句话到一小段，最多 1000 字',
        required: true,
      },
      scopeType: {
        type: 'string',
        enum: ['user', 'company'],
        description: '记忆范围：user 只记到当前用户个人记忆，需本人确认；company 作为团队规则候选，需管理员确认。用户说“记住我/以后给我”用 user，说“让团队/大家”用 company',
      },
      memoryType: {
        type: 'string',
        enum: ['preference', 'fact', 'decision', 'episode'],
        description: '记忆类型：preference 偏好、fact 事实、decision 决策/口径、episode 一次任务情景；个人记忆默认 preference，团队规则默认 decision',
      },
      factKey: {
        type: 'string',
        description: '稳定事实键，仅当 memoryType=fact 时使用，例如 user.name、user.fear、project.eab.owner。同一范围同一 factKey 只保留一条有效事实；不同值会进入冲突确认，不静默覆盖',
      },
      subject: {
        type: 'string',
        description: '事实主语，例如“我”“张三”“EAB 项目”，最多 80 字',
      },
      predicate: {
        type: 'string',
        description: '事实谓词/属性，例如“姓名”“害怕”“负责人”，最多 80 字',
      },
      object: {
        type: 'string',
        description: '事实值，例如“小张”“狗”，最多 200 字；与 content 一起写入',
      },
      confidence: {
        type: 'number',
        description: '置信度 0–1；用户亲口明确说的事实用 0.95–1，模型推断不要提交',
      },
    },
  },
  {
    id: 'workspace.list',
    name: '列出我的文件和文件夹',
    description:
      '列出个人云空间里未删除的文件和文件夹。返回 folders（完整相对路径、名称、后代文件数）与 files（不含 .gitkeep 占位）；路径用 / 分隔，可直接传给 workspace.read / workspace.folder。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    input: {},
  },
  {
    id: 'workspace.capacity',
    name: '个人云空间容量',
    description:
      '查询个人云空间的已用、总容量、剩余空间和容量预警等级。用户问“我还有多少空间/云空间快满了吗/还能不能放大文件”时调用；返回 remainingBytes、percent 和 warning.message，回答时优先给出剩余空间和预警原话。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    input: {},
  },
  {
    id: 'content.generate_image',
    name: '生成图片',
    description:
      '按文字描述生成一张图片并保存到个人云空间，返回文件名、大小和下载地址。仅当用户明确要求画图、生成图片、做海报/插画/配图/头像时才调用；不要在普通问答、数据整理或文档写作中主动配图。生成不进入对话主链路，也不会把图片塞进模型上下文。支持 PNG/JPEG/WEBP/GIF。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    input: {
      prompt: { type: 'string', description: '图片描述，写清主体、风格、构图、配色和需要的文字', required: true },
      size: { type: 'string', description: '可选尺寸，格式 宽x高，例如 1024x1024、1024x1536；不填由模型默认' },
    },
  },
  {
    id: 'content.analyze_video',
    name: '分析视频',
    description:
      '分析个人云空间里的视频文件：探测时长和分辨率、抽取关键帧、转写音轨、描述画面并生成汇总报告。仅当用户明确要求“看看这个视频/视频里讲了什么/分析这段视频”且已提供视频文件时调用；支持 MP4/MOV/WebM/MKV/AVI。首版只同步分析，单文件不超过 50MB、时长超过 10 分钟只分析前 10 分钟。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    input: {
      fileId: { type: 'string', description: '个人云空间里的视频文件 ID', required: true },
      prompt: { type: 'string', description: '可选关注点，例如“重点看操作步骤和字幕”' },
    },
  },
  {
    id: 'workspace.write',
    name: '写入工作区文件',
    description:
      '把一段文本写成个人工作区里的文件（同名覆盖）。如果文件已存在且只需要改其中某几段、某几个字段，优先调用 workspace.edit，不要整篇重写；只有新建文件或确实要整篇替换时才用本工具。' +
      '写 .xlsx 时服务端会把 CSV/TSV、Markdown 表格、JSON 记录或逐行文本转换成真实 Excel 工作簿，不再把纯文本冒充 xlsx。' +
      'docx/pptx/xls/xlsm 不能用本工具生成；需要多列表格时优先写 .csv/.tsv 文本。成功后只说明文件名和结果，不要重复粘贴文件正文，界面会展示文件内容预览。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      path: { type: 'string', description: '相对路径，例如 notes/todo.md', required: true },
      text: { type: 'string', description: '文本内容', required: true },
    },
  },
  {
    id: 'workspace.edit',
    name: '局部修改工作区文件',
    description:
      '只改文本文件中的指定片段，不整篇覆盖。先 workspace.read 取原文；把原文精确复制到 find，新内容放 replace；多个 edits 顺序执行，任一未命中则整体失败、不写盘。支持 txt/md/csv/json/代码。Office 文件改用 office.find + office.replace。成功后只说文件名和改动条数。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      path: { type: 'string', description: '相对路径，如 docs/方案.md', required: true },
      edits: {
        type: 'array',
        description: '替换列表；每项 find 必须与原文完全一致，replace 为新内容',
        required: true,
        minItems: 1,
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            find: { type: 'string', description: '要替换的原文（区分大小写/空白）' },
            replace: { type: 'string', description: '新内容；空字符串=删除' },
            occurrence: {
              type: 'integer',
              description: '只替换第几个匹配（1 起）；不传=全部',
            },
          },
          required: ['find', 'replace'],
        },
      },
    },
  },
  {
    id: 'workspace.read',
    name: '读取工作区文件',
    description:
      '读取云空间文本文件。mode=lines（默认）按行读，单次最多 2000 行/50 KB、单行 2000 字符，超出返回 nextOffset，用 offset 续读。mode=analyze 完整读取并统计/总结整份文件，不受行数/字节限制，单文件上限 200 万字符；建议传 question。代码/长日志先 workspace.search 定位 path:line 再读附近。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    input: {
      path: { type: 'string', description: '相对路径，如 notes/todo.md', required: true },
      mode: {
        type: 'string',
        description: 'lines=按行分页（默认）；analyze=完整读取并统计/总结整份文件',
        enum: ['lines', 'analyze'],
      },
      offset: { type: 'number', description: 'mode=lines：起始行，默认 1' },
      limit: { type: 'number', description: 'mode=lines：读取行数，默认/最大 2000' },
      question: {
        type: 'string',
        description: 'mode=analyze：要基于全文回答的问题；不填则总结结构和关键数据',
      },
    },
  },
  {
    id: 'workspace.search',
    name: '搜索工作区文件',
    description:
      '在云空间文本文件里按关键词/正则搜索，返回 path、line、column、命中行和 total；query 也是文件名时返回 nameMatches。默认 30 条、最多 100，truncated=true 表示还有更多。默认递归，30 秒/2000 文件/单文件 2 MB，跳过 node_modules、.git、dist；先定位 path:line，再用 workspace.read 读上下文。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    input: {
      query: { type: 'string', description: '要搜索的文本或正则', required: true },
      path: { type: 'string', description: '可选：相对路径的文件或目录，默认整个工作区' },
      maxResults: { type: 'number', description: '最多返回几条，默认 30，最大 100' },
      regex: { type: 'boolean', description: '是否当正则，默认 false' },
      caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
    },
  },
  {
    id: 'project.list',
    name: '浏览本地项目文件',
    description:
      '列出当前本地项目目录下的文件和文件夹。path 是相对项目根的目录（默认根目录），depth 默认 1、最大 3；自动跳过 .git、node_modules、dist 等大目录。返回 type、size、updatedAt 和相对 path，下一步再用 project.read 读内容。只能访问当前项目根目录，不能跳出。',
    scope: SC.LOCAL_SPACE_READ,
    dangerous: false,
    input: {
      path: { type: 'string', description: '可选：相对项目根的目录，默认根目录' },
      depth: { type: 'number', description: '可选：递归层数，默认 1，最大 3' },
      limit: { type: 'number', description: '可选：最多返回多少条，默认 300，最大 1000' },
    },
  },
  {
    id: 'project.read',
    name: '读取本地项目文件',
    description:
      '按行读取当前本地项目里的文本文件，返回 path、size、text、startLine、endLine、totalLines 和 nextOffset；offset 是行号（从 1 开始），limit 默认 2000 行。代码、配置、Markdown 都可用；二进制文件请改用 project.exec 调用系统工具。',
    scope: SC.LOCAL_SPACE_READ,
    dangerous: false,
    input: {
      path: { type: 'string', description: '相对项目根的文本文件路径', required: true },
      offset: { type: 'number', description: '可选：起始行号，从 1 开始' },
      limit: { type: 'number', description: '可选：本次最多读多少行，默认 2000' },
    },
  },
  {
    id: 'project.write',
    name: '写入本地项目文件',
    description:
      '在当前本地项目里创建或覆盖文本文件。path 相对项目根，父目录不存在会自动创建；返回 path、size、created。只接受文本内容，二进制 Office 文件请用对应工具或在项目里运行构建命令；单个文件最大 5 MB。敏感文件（.env、私钥、凭据）默认拒绝，需要用户在项目设置里显式开启。',
    scope: SC.LOCAL_SPACE_WRITE,
    dangerous: false,
    risk: 'write',
    input: {
      path: { type: 'string', description: '相对项目根的文件路径，例如 src/index.ts', required: true },
      text: { type: 'string', description: '完整文件内容', required: true },
    },
  },
  {
    id: 'project.edit',
    name: '局部修改本地项目文件',
    description:
      '用精确 find/replace 局部修改当前本地项目里的文本文件，不重写整个文件。edits 是数组，每项包含 find、replace，可选 occurrence；所有 find 必须命中，任何一处失败整次修改不落盘。改完返回 changes、matchedEdits 和 diff。',
    scope: SC.LOCAL_SPACE_WRITE,
    dangerous: false,
    risk: 'write',
    input: {
      path: { type: 'string', description: '相对项目根的文本文件路径', required: true },
      edits: {
        type: 'array',
        description: '修改列表，每项 { find, replace, occurrence? }',
        required: true,
        minItems: 1,
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            find: { type: 'string', description: '要替换的原文（区分大小写/空白）' },
            replace: { type: 'string', description: '新内容；空字符串=删除' },
            occurrence: {
              type: 'integer',
              description: '只替换第几个匹配（1 起）；不传=全部',
            },
          },
          required: ['find', 'replace'],
        },
      },
    },
  },
  {
    id: 'project.delete',
    name: '删除本地项目文件',
    description:
      '删除当前本地项目里的一个文件（不是目录）。path 相对项目根；只删文件，不会递归删除文件夹。这是不可逆操作，每次执行都需要用户审批；项目只读模式下拒绝。',
    scope: SC.LOCAL_SPACE_WRITE,
    dangerous: true,
    input: {
      path: { type: 'string', description: '相对项目根的文件路径', required: true },
    },
  },
  {
    id: 'project.move',
    name: '移动本地项目里的文件或文件夹',
    description:
      '把当前本地项目里的一个文件或整个文件夹换到另一个目录（名字不变）。path 是要移动的相对路径，to 是目标目录的相对路径；to 传空字符串表示移到项目根。目标必须是已存在的文件夹，撞名会报冲突并且两边都不动，不许移进自己或自己的子文件夹。同盘移动返回 undoId 可撤回；跨盘是复制后删原件，这次不能撤回，结果里 crossDisk=true。项目只读模式下拒绝。',
    scope: SC.LOCAL_SPACE_WRITE,
    dangerous: false,
    risk: 'write',
    input: {
      path: { type: 'string', description: '要移动的相对路径（文件或文件夹）', required: true },
      to: { type: 'string', description: '目标目录的相对路径；空字符串表示项目根', required: true },
    },
  },
  {
    id: 'project.search',
    name: '搜索本地项目文本',
    description:
      '在当前本地项目里按关键词/正则搜索文本文件，返回 path、line、column、命中行和 total；query 也是文件名时返回 nameMatches。默认 30 条、最多 100，递归搜索但跳过 .git、node_modules、dist；先用它定位 path:line，再用 project.read 读上下文。',
    scope: SC.LOCAL_SPACE_READ,
    dangerous: false,
    input: {
      query: { type: 'string', description: '要搜索的文本或正则', required: true },
      path: { type: 'string', description: '可选：相对项目根的目录或文件，默认整个项目' },
      maxResults: { type: 'number', description: '最多返回几条，默认 30，最大 100' },
      regex: { type: 'boolean', description: '是否当正则，默认 false' },
      caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
    },
  },
  {
    id: 'project.exec',
    name: '执行项目命令',
    description:
      '在项目工作区执行一条 shell 命令，和 DSH 的 bash 工具一样每次调用都是全新 shell，不保留 cd 或环境变量。cwd 是相对项目工作区的目录，不能跳出工作区；默认 120 秒、最多 600 秒，超时会杀整个进程树。返回 stdout、stderr、exitCode、timedOut、durationMs、enforcement、sandboxMode、network；非零退出是结果而不是工具错误。输出各保留 64 KB 尾部，超出时完整输出保存为文本批次并返回 batchId。npm install、构建、测试、启动 dev server 等长命令用 runInBackground=true，然后 project.job 查看或终止。Windows 走 PowerShell，Linux/macOS 走 bash；EAB_PROJECT_EXEC=strict 时只通过 Docker/bwrap 沙箱执行，并要求配置 EAB_PROJECT_COMMAND_ALLOWLIST，网络默认拒绝。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    risk: 'exec',
    approval: 'always',
    input: {
      description: {
        type: 'string',
        description: '5-10 个词说明这条命令要做什么，鼠标悬停/审计用，例如“安装依赖”',
        required: true,
      },
      command: { type: 'string', description: '要执行的命令；Windows 是 PowerShell 语法，Linux/macOS 是 bash 语法', required: true },
      cwd: { type: 'string', description: '可选：相对项目工作区的子目录，默认工作区根；不能使用 .. 跳出工作区' },
      timeoutMs: { type: 'number', description: '可选：前台命令超时毫秒，默认 120000，最大 600000' },
      runInBackground: { type: 'boolean', description: '可选：true 时立即返回 jobId，长命令用 project.job 查看输出/终止' },
    },
  },
  {
    id: 'project.job',
    name: '项目后台任务',
    description:
      '管理 project.exec 用 runInBackground=true 启动的后台任务。action=list 列出当前用户的任务；output 读取某个任务的 stdout/stderr/状态；kill 终止任务树。任务只在内存保留 30 分钟，服务重启后不会恢复。前台命令不要用它，直接看 project.exec 的返回。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    risk: 'exec',
    approval: 'always',
    input: {
      action: {
        type: 'string',
        description: 'list / output / kill，默认 output',
        enum: ['list', 'output', 'kill'],
      },
      jobId: { type: 'string', description: 'action=output 或 kill 时必填' },
    },
  },
  {
    id: 'fs.search',
    name: '搜索本机文件',
    description:
      '按文件名在本机固定磁盘里搜索文件，不需要本地项目。默认扫描全部固定盘，可用 path 限定目录、ext 限定扩展名、maxDepth 控制深度；返回绝对路径、大小、修改时间，最多 1000 条，按修改时间倒序。Windows、Program Files、ProgramData、AppData、回收站等系统目录一律不扫。全盘扫描有 8 秒预算（可传 timeBudgetMs 到 30000），超时返回 timeLimitHit=true 和已找到的结果，继续找就缩小 path 再搜。找到之后要读内容或改文件本来就属于项目时，把路径交给对应工具。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    approval: 'never',
    input: {
      query: { type: 'string', description: '文件名关键词，支持 * 和 ? 通配（如 "*.txt"、"报告"）。只放关键词，不要把用户整句话照搬进来；限定目录用 path，限定类型用 ext，不要用长句当关键词。只按扩展名/大小/时间筛选时可以留空' },
      path: { type: 'string', description: '可选：绝对目录路径，限定只在这里搜，例如 D:\\下载' },
      ext: { type: 'string', description: '可选：扩展名过滤，例如 .pdf、xlsx、.docx' },
      minSize: { type: 'number', description: '可选：最小字节数' },
      maxSize: { type: 'number', description: '可选：最大字节数' },
      modifiedAfter: { type: 'number', description: '可选：修改时间下限（毫秒时间戳）' },
      maxDepth: { type: 'number', description: '可选：最大递归深度，默认 12' },
      limit: { type: 'number', description: '可选：最多返回多少条，默认 200，最大 1000' },
      includeDirs: { type: 'boolean', description: '可选：true 时连文件夹一起匹配' },
      timeBudgetMs: { type: 'number', description: '可选：扫描时间预算毫秒，默认 8000，最大 30000' },
    },
  },
  {
    id: 'fs.mkdir',
    name: '新建本机文件夹',
    description:
      '在本机固定磁盘上新建文件夹（已存在则直接返回 existed=true）。用于整理文件前先建分类目录，例如「桌面\\图片」「桌面\\安装包」。不能建在 Windows、Program Files、AppData 等系统目录。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      path: { type: 'string', description: '绝对路径，例如 C:\\Users\\me\\Desktop\\图片', required: true },
    },
  },
  {
    id: 'fs.copy',
    name: '复制本机文件',
    description:
      '在本机固定磁盘内复制文件或文件夹（from 可以是文件或目录，to 是目标路径或目标目录；目标是已存在目录时复制到该目录下）。目标存在默认报冲突，需要覆盖传 overwrite=true。单次最多 20000 个条目，系统目录不允许作为源或目标。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    input: {
      from: { type: 'string', description: '源绝对路径', required: true },
      to: { type: 'string', description: '目标绝对路径', required: true },
      overwrite: { type: 'boolean', description: '可选：true 时覆盖已存在的同名文件' },
    },
  },
  {
    id: 'fs.move',
    name: '移动本机文件',
    description:
      '在本机固定磁盘内移动或重命名文件/文件夹（同盘直接 rename，跨盘自动复制后删源）。批量整理桌面文件时逐个调用即可，返回 from/to 绝对路径。目标存在默认报冲突，需要覆盖传 overwrite=true。不能把文件夹移动进它自己的子目录，系统目录不允许作为源或目标。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      from: { type: 'string', description: '源绝对路径', required: true },
      to: { type: 'string', description: '目标绝对路径', required: true },
      overwrite: { type: 'boolean', description: '可选：true 时覆盖已存在的同名文件' },
    },
  },
  {
    id: 'fs.trash',
    name: '删除本机文件到回收站',
    description:
      '把本机文件或文件夹移进 EAB 回收站（不做永久删除，可从 .eab-dev 回收目录还原）。整理桌面、清理临时文件时优先用它而不是永久删除。系统目录不允许作为目标。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      path: { type: 'string', description: '要删除的绝对路径', required: true },
    },
  },
  {
    id: 'fs.stat',
    name: '查看本机文件状态',
    description:
      '只读查看一个文件或文件夹的大小、创建/修改时间、是否被其他程序占用（Word/Excel 开着就是 locked=true）。动文件前先看一眼：大于 50 MB 的不能走二进制读写，locked=true 的写回会失败，得先让用户关掉。path 传本机绝对路径或当前本地项目内的相对路径；不改任何东西，也不落盘。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      path: { type: 'string', description: '本机绝对路径（如 D:\\资料\\十月周报.docx），或当前本地项目内的相对路径', required: true },
    },
  },
  {
    id: 'fs.list',
    name: '看本机文件夹里有什么',
    description:
      '只读列出一个文件夹的直接内容：子文件夹在前、文件在后，带大小和修改时间。path 传本机绝对路径（如 D:\\下载）或当前本地项目内的相对路径；不知道盘符有哪些就先调 fs.drives。用户说「看看这个目录里有什么」「整理一下这个文件夹」时先列一遍再动手，不要凭文件名猜。.env、密钥这类敏感文件默认不列。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      path: { type: 'string', description: '本机绝对路径（如 D:\\下载），或当前本地项目内的相对路径', required: true },
      limit: { type: 'number', description: '最多列多少条，默认 200，上限 500' },
    },
  },
  {
    id: 'fs.read',
    name: '读本机文本文件',
    description:
      '只读打开一个文本文件并返回正文（自动识别 UTF-8 / GBK）。默认读前 256 KB，超了就回 truncated=true 和 nextOffsetBytes，接着传 offsetBytes 继续读。读代码、日志、csv、json、配置时用它；docx/xlsx/pptx 用 office.* 读，图片/PDF 用预览，压缩包先解压。二进制文件会被直接拒绝，不会吐乱码。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'read',
    input: {
      path: { type: 'string', description: '本机绝对路径（如 D:\\日志\\app.log），或当前本地项目内的相对路径', required: true },
      offsetBytes: { type: 'number', description: '从第几个字节开始读，默认 0；续读时用上次返回的 nextOffsetBytes' },
      maxBytes: { type: 'number', description: '本次最多读多少字节，默认 262144，上限 524288' },
    },
  },
  {
    id: 'fs.archive',
    name: '把本机文件打包成压缩包',
    description:
      '把一个文件或整个文件夹压成一个压缩包，支持 .zip / .tar / .tar.gz（.tgz）。from 传本机绝对路径（项目外）或当前本地项目内的相对路径，to 传压缩包绝对路径（扩展名决定格式）；目标已存在默认不覆盖，覆盖请传 overwrite=true。压缩包不能放进被打包的文件夹里。生成的文件可撤回。7z / rar 不支持，请用 .zip。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      from: { type: 'string', description: '要打包的文件或文件夹（本机绝对路径，或本地项目内相对路径）', required: true },
      to: { type: 'string', description: '压缩包路径，扩展名决定格式：.zip / .tar / .tar.gz', required: true },
      overwrite: { type: 'boolean', description: '可选：目标已存在时是否覆盖，默认 false' },
    },
  },
  {
    id: 'fs.unpack',
    name: '解压本机压缩包',
    description:
      '把 .zip / .tar / .tar.gz 解到指定文件夹（不传 to 就解到与压缩包同名的文件夹，已存在则合并）。解压前会先逐条校验包内路径，出现绝对路径、盘符或 .. 逃逸就整包拒绝，不会写到目标目录外。解出来的文件可撤回（`fs.undo` 删掉本次新增、原有文件按备份还原）；条目超过 2000 个时不留快照并如实说明。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      from: { type: 'string', description: '压缩包路径（.zip / .tar / .tar.gz）', required: true },
      to: { type: 'string', description: '可选：解压到哪个文件夹；不传就解到压缩包同名的文件夹' },
    },
  },
  {
    id: 'fs.undo',
    name: '撤回一次文件改动',
    description:
      '撤回上一轮对本机或本地项目文件的一次写入/改名/移动/删除。参数 opId 就是那次操作结果里的 undoId（等于 operationId）；同一批操作共用一个编号，撤回一次整批还原。只认桌面端留下的快照，撤回不了就如实报失败原因，不假装成功。云空间文件请用 office.versions 的 restore 恢复历史版本。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      opId: { type: 'string', description: '要撤回的改动编号（写入结果里的 undoId）', required: true },
    },
  },
  {
    id: 'fs.batch',
    name: '批量整理本机文件',
    description:
      '一次处理多个文件的移动/改名/删除，两段式：action=plan 只预演并返回逐条清单与冲突（不落盘），把 conflicts 报给用户确认后再 action=apply；apply 需要带 planId，任意一条失败会自动回滚整批，成功时返回一个 undoId 可一键全撤。action=rollback 用 undoId 撤回整批。单批最多 200 条，系统目录不允许。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      action: {
        type: 'string',
        description: 'plan 预演；apply 按预演清单落盘；rollback 撤回整批',
        enum: ['plan', 'apply', 'rollback'],
        required: true,
      },
      ops: {
        type: 'array',
        description: '操作清单：[{op:"move",from:"D:\\旧名.docx",to:"D:\\资料\\新名.docx"} 或 {op:"trash",path:"D:\\临时.txt"}]',
        maxItems: 200,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: {
              type: 'string',
              description: 'move 移动到 from→to；trash 把 path 放进回收站',
              enum: ['move', 'trash'],
            },
            from: { type: 'string', description: 'move 时的原路径（本机绝对路径）' },
            to: { type: 'string', description: 'move 时的目标路径（含新名字）' },
            path: { type: 'string', description: 'trash 时要删的路径' },
          },
          required: ['op'],
        },
      },
      planId: { type: 'string', description: 'apply 时必填，plan 返回的令牌' },
      undoId: { type: 'string', description: 'rollback 时必填，apply 返回的撤销编号' },
      overwrite: { type: 'boolean', description: '可选：目标已存在时是否覆盖，默认 false' },
    },
  },
  {
    id: 'task.rollback',
    name: '撤回这个任务改过的文件',
    description:
      '按任务撤回桌面端文件改动。不传 opId 时，把这个任务里还没撤回的改动逐条撤回（一次工具调用一条），逐条返回成功或失败原因；传 opId 只撤那一条。只撤本机/本地项目文件，云空间文档请用 office.versions 恢复历史版本。桌面端没开、或快照已被清理时会如实报出来，不假装成功。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    risk: 'write',
    concurrency: 'write',
    input: {
      opId: { type: 'string', description: '可选：只撤这一条（就是工具结果里的 undoId）' },
      taskId: { type: 'string', description: '可选：默认撤当前会话绑定的任务' },
    },
  },
  {
    id: 'plugin.dev',
    name: '自开发插件',
    description:
      'Agent 给自己开发并热安装 DSH UI 插件的闭环。action=create：在云空间 `.eab-plugins/<pluginId>` 生成可编辑的 DSH bundle 骨架（package.json / cordis.patch.yml / index.js / client.js / icon / locale）；然后必须用 workspace.read 读 client.js，再用 workspace.edit 改成用户要的页面。action=install：把该目录直接安装/更新成当前员工的个人插件，安装立即刷新插件宿主和工具目录，不需要浏览器上传目录，也不需要重启服务；返回 previewPath，可直接打开 /plugin-kernel.html 看真实 UI。改完 client.js 后再次 install 即为热更新，插件页会按版本指纹自动刷新。action=list：列出本人已安装插件及其预览地址。插件页优先用 `main` slot，用 `ctx.slots.register({name:"main",key:"home"}, Component)`，不要在 document.body 挂第二棵应用；Host 侧 index.js 可以只导出空的 apply()。',
    scope: SC.PLUGIN_INSTALL,
    dangerous: false,
    input: {
      action: {
        type: 'string',
        description: 'create 生成插件骨架；install 安装/热更新；list 列出本人插件',
        enum: ['create', 'install', 'list'],
        required: true,
      },
      pluginId: {
        type: 'string',
        description: '插件 id，小写字母开头、只含 a-z 0-9 -，例如 eab-self-card；install 时可从 package.json 推断',
      },
      title: { type: 'string', description: 'create 时的页面标题；默认用 pluginId' },
      description: { type: 'string', description: 'create 时的页面说明，会写进模板正文' },
      accent: { type: 'string', description: 'create 时的主色，六位十六进制，例如 #2563eb' },
      dir: {
        type: 'string',
        description: `插件源码目录，相对云空间根目录；默认 ${PLUGIN_DEV_DIR}/<pluginId>。install 时用它定位要安装的包`,
      },
      overwrite: {
        type: 'boolean',
        description: 'create 时目录已存在是否重置为模板，默认 false；重置会覆盖已写好的页面，非必要不要用',
      },
    },
  },
  {
    id: 'skill.dev',
    name: '自开发技能',
    description:
      'Agent 给自己开发并热安装个人技能的闭环。action=create：在云空间 `.eab-skills/<skillId>` 生成可编辑的技能骨架（skill.json + SKILL.md + README.md）；然后必须用 workspace.read 读 SKILL.md，再用 workspace.edit 改成用户要的技能说明。action=install：把该目录直接安装/更新成当前员工的个人技能，写库和写盘后下一轮对话立即加载，不需要浏览器上传目录，也不需要重启服务；返回 previewPath，可直接打开 `/chat?workspace=skills&skill=<id>` 看技能工作台里的真实详情和启用状态。改完 SKILL.md 后再次 install 即为热更新，checksum 和详情同步刷新。action=list：列出本人已安装技能及其工作台地址。骨架默认是 L0 纯提示词技能，只允许 chat:use / skill:list / skill:use，tools 为空；不要硬塞脚本或可执行文件，安装仍会走静态安全扫描和公司个人安装审批策略。',
    scope: SC.SKILL_INSTALL,
    dangerous: false,
    input: {
      action: {
        type: 'string',
        description: 'create 生成技能骨架；install 安装/热更新；list 列出本人技能',
        enum: ['create', 'install', 'list'],
        required: true,
      },
      skillId: {
        type: 'string',
        description: '技能 id，小写字母开头、只含 a-z 0-9 -，例如 eab-meeting-notes；install 时可从 skill.json 推断',
      },
      title: { type: 'string', description: 'create 时的技能名称；默认用 skillId' },
      description: { type: 'string', description: 'create 时的技能说明，会写进 skill.json 和 SKILL.md' },
      triggers: {
        type: 'array',
        description: 'create 时的触发词列表，最多 20 个；默认用 skillId 和整理类触发词',
        items: { type: 'string' },
      },
      dir: {
        type: 'string',
        description: `技能源码目录，相对云空间根目录；默认 ${SKILL_DEV_DIR}/<skillId>。install 时用它定位要安装的包`,
      },
      overwrite: {
        type: 'boolean',
        description: 'create 时目录已存在是否重置为模板，默认 false；重置会覆盖已写好的说明，非必要不要用',
      },
    },
  },
  {
    id: 'office.read_outline',
    name: '读取 Office 文档结构',
    description:
      '读取 docx 的段落、标题和表格结构，读取 xlsx/xlsm 的工作表、行列和单元格文本，或读取 pptx 的幻灯片段落文本，返回稳定 ID、公式标记和预览。只读，不需要打开 OnlyOffice，也不会修改文件。先确认 fileId 或相对路径。pptx 段落 ID 为 sN-pM，可用 office.find/office.replace 做文本级局部替换。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      maxElements: { type: 'number', description: '最多返回多少个顶层元素，默认 200，范围 1-500' },
    },
  },
  {
    id: 'office.check',
    name: '回读体检 Office 文档',
    description:
      '生成或改完 docx/xlsx/pptx 之后，回读文件做结构体检：docx 查标题层级跳跃、空标题、有标题却没目录域、没有页码域、表格各行单元格数不一致；xlsx 查工作表名非法/超长/重名、空工作表、公式引用了不存在的表、公式没有缓存值；pptx 查形状超出画布、空幻灯片。返回 verdict（ok/warn/broken）、逐条 issues（code + where + fix）和 facts 统计。只读，不改文件。写完文档直接跑一次，比口头保证「已经生成好了」可靠。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。' },
    },
  },
  {
    id: 'office.read_range',
    name: '读取 Office 文档范围',
    description:
      '读取 docx 指定范围完整文本、run 格式和表格结构，不截断/不改文件。elementId 支持 pN、tN、tN-rN、tN-cN、tN-rN-cN；start/end 是 pN 或 tN-rN-cN 的字符偏移。返回 text、runs（bold/italic/underline/color/fontSize/fontFamily/style）和表格数据。xlsx/pptx 暂不支持。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      fileId: { type: 'string', description: '文件 id（与 path 二选一）' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      elementId: { type: 'string', description: 'docx 的 pN、tN、tN-rN、tN-cN 或 tN-rN-cN', required: true },
      start: { type: 'number', description: '起始字符偏移，默认 0' },
      end: { type: 'number', description: '结束字符偏移，默认文本末尾' },
    },
  },
  {
    id: 'office.find',
    name: '在 Office 文档中查找文本',
    description:
      '在 docx 段落/表格单元格、xlsx/xlsm 单元格或 pptx 幻灯片段落中按文本或正则查找，返回元素 ID（docx 段落 pN、表格单元格 tN-rN-cN，xlsx 单元格 sN-rN-cN，pptx 段落 sN-pM）、工作表/幻灯片/地址、公式标记、命中位置和上下文，供后续定位/修改使用。只读。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      query: { type: 'string', description: '要查找的文本或正则表达式', required: true },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      regex: { type: 'boolean', description: '是否把 query 当正则，默认 false' },
      limit: { type: 'number', description: '最多返回多少条命中，默认 20，范围 1-100' },
    },
  },
  {
    id: 'office.revisions',
    name: '读取或处理 Word 修订',
    description:
      '读取 docx 修订，或设置修订开关、接受/拒绝修订。action=read（默认）返回插入/删除数量、作者、日期、文本范围和段落/单元格 ID；action=enable/disable 改 settings.xml 的 w:trackChanges；action=accept/reject 处理 w:ins/w:del 并原子保存。只识别 w:ins / w:del（含 w:delText），移动和格式修订仍需人工在编辑器处理。接受/拒绝时传 revisionId，或 all=true 处理全部。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    input: {
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      action: {
        type: 'string',
        description: 'read（默认）、enable、disable、accept 或 reject',
      },
      revisionId: { type: 'string', description: 'accept/reject 指定的修订 id；与 all 二选一' },
      all: { type: 'boolean', description: 'accept/reject 是否处理全部修订；与 revisionId 二选一' },
      maxRevisions: { type: 'number', description: 'read 时最多返回多少条修订，默认 200，范围 1-500' },
    },
  },
  {
    id: 'office.replace',
    name: '局部替换 Office 文档文本',
    description:
      '只替换指定元素文本，不整篇/整表重写。docx 用 pN/tN-rN-cN，xlsx/xlsm 用 sN-rN-cN，pptx 用 sN-pM；先 office.find 定位。oldText 精确匹配；docx/xlsx 非空目标必须提供命中原文，仅空段落/空单元格可省略。docx 替换范围跨多种 run 格式时拒绝，请把 oldText 收窄到单个 run 内。xlsx 空单元格可直接写入；公式单元格只能改成 = 开头的新公式。多处命中必须指定 occurrence（1 起；0 仅 xlsx=全部）。自动保存并记审计。支持 docx/xlsx/xlsm/pptx；pptx 不支持段内换行。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      elementId: { type: 'string', description: 'docx pN/tN-rN-cN；xlsx sN-rN-cN；pptx sN-pM（office.find 获取）', required: true },
      fileId: { type: 'string', description: '文件 id（与 path 二选一）' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      oldText: { type: 'string', description: '命中原文；docx/xlsx 非空目标必填，仅空段落/空单元格可省略' },
      newText: { type: 'string', description: '新文本；空=删除', required: true },
      occurrence: { type: 'number', description: '1 起；0=全部（仅 xlsx）；默认 1' },
      trackChanges: { type: 'boolean', description: 'docx：true 保留 w:del/w:ins 修订；已有修订先接受/拒绝' },
      author: { type: 'string', description: 'docx 修订作者，默认 EAB Agent' },
    },
  },
  {
    id: 'office.rewrite',
    name: '整段重写并统一 docx 格式',
    description:
      '仅在用户明确要求把整个 docx 段落/单元格重写成新文本，并同时指定统一格式时使用。不得用于“保留原有格式”的普通替换，也不得替代 office.replace 做局部修改。会一次覆盖目标元素全部可见文本，再把指定格式统一应用到所有 run；不支持 xlsx/pptx。先用 office.find 或 office.read_range 确认 elementId 和原文。至少给一个格式属性。写入后自动保存并记审计。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      elementId: { type: 'string', description: 'docx 段落 pN 或表格单元格 tN-rN-cN', required: true },
      fileId: { type: 'string', description: '文件 id（与 path 二选一）' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      newText: { type: 'string', description: '整段新文本；空=清空该元素', required: true },
      bold: { type: 'boolean', description: '统一加粗；false=统一不加粗' },
      italic: { type: 'boolean', description: '统一斜体；false=统一不斜体' },
      underline: { type: 'string', description: '统一下划线样式；false=清除' },
      color: { type: 'string', description: '统一字体颜色，6 位十六进制，例如 FF0000' },
      fontSize: { type: 'number', description: '统一字号（磅），例如 12' },
      fontFamily: { type: 'string', description: '统一字体族，例如 宋体、Arial' },
      align: { type: 'string', description: '段落对齐：left/center/right/justify' },
    },
  },
  {
    id: 'office.insert',
    name: '插入/删除/合并/拆分 Office 表格结构',
    description:
      '编辑 docx 表格结构：action=insert 在指定段落或表格行/列前后插入内容；action=delete 删除 docx 表格行/列；action=merge 合并一个矩形单元格区域；action=split 拆分整张表的合并单元格。先用 office.read_outline / office.find 拿到 pN、tN、tN-rN-cN、tN-rN、tN-cN。删除行会保留并重接纵向合并；删除列按表格网格缩减或移除覆盖该列的单元格，横向合并单元格会减少 gridSpan。插入列、插入含纵向合并的行和合并区域前，若表格仍有合并单元格，先用 action=split 归一化。docx 表格行用制表符分隔多列，列用换行分隔各行值。xlsx 支持插入行/列、用 elementId=workbook 追加工作表、用 elementId=sN 删除工作表；插入行/列会同步移动引用，跨表公式、命名区域、图表或数据透视表引用目标工作表时拒绝删除。删除工作表时会清理它独占的批注、VML、绘图、表格等关联部件，仍被其他工作表引用的部件保留。写入后自动保存并记录 workspace.file.agent_edit 审计；pptx 结构变更暂不支持。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      elementId: { type: 'string', description: 'insert/delete/split 的 docx 段落 pN、表格 tN、表格单元格 tN-rN-cN、表格行 tN-rN、表格列 tN-cN；action=merge 时传合并范围 tN-rA-cA:tN-rB-cB；xlsx 行 sN-rN / 列 sN-cN（也可传该行任意单元格 sN-rN-cN）；xlsx 追加工作表用 workbook，删除工作表用 sN', required: true },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      action: { type: 'string', description: 'insert（默认）、delete、merge 或 split；split 用 elementId=tN 拆分整张表的合并单元格，merge 用 elementId=tN-rA-cA:tN-rB-cB 合并矩形区域；xlsx 删除工作表用 action=delete + elementId=sN' },
      text: { type: 'string', description: 'action=insert 时必填：docx 新段落文本，可包含换行和制表符；docx 表格行用制表符分隔多列、表格列用换行分隔各行值；xlsx 行用制表符分隔多列，列用换行分隔各行值，空字符串表示空行/空列；xlsx 追加工作表时为新工作表名称' },
      position: { type: 'string', description: 'action=insert 时的 before 或 after，默认 after' },
    },
  },
  {
    id: 'office.create',
    name: '新建 docx / xlsx',
    description:
      '从零生成一份 Office 文件并落到目标路径，不再靠手写 OOXML。docx 用 Markdown 写内容：# / ## / ### 是一二三级标题，普通行是段落，- 是无序列表，1. 是有序列表，| 表格 | 用第二行 |---| 分隔，**加粗** 生效，> 是引用。xlsx 用 sheets 传多张工作表（每张 name + rows 二维数组，首行当表头），也可以只在 content 里放 Markdown 表格自动识别。也可以不写内容、直接传 template 用内置模板（' + describeOfficeTemplates() + '），模板自带页码，周报与工作汇报还带目录域，成品直接能过 office.check；docx 无论走模板还是 content 都默认带「第 N 页 / 共 M 页」页脚。path 支持本机绝对路径（如 D:\\资料\\十月周报.docx）或当前本地项目内的相对路径；目标已存在时默认拒绝，要覆盖必须传 overwrite=true（覆盖会留撤回快照，可通过右栏撤回或 fs.undo 还原）。pptx 暂不支持新建；云空间新建请先落到本机或本地项目。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      path: {
        type: 'string',
        description: '目标路径：本机绝对路径（如 D:\\资料\\十月周报.docx）或当前本地项目内的相对路径（如 文档/十月周报.docx）；扩展名决定生成 docx 还是 xlsx',
        required: true,
      },
      content: { type: 'string', description: 'docx：Markdown 正文；xlsx：可放 Markdown 表格代替 sheets' },
      template: {
        type: 'string',
        description: '用内置模板代替 content（模板自带页码，周报/工作汇报还带目录）：weekly 周报、minutes 会议纪要、report 工作汇报、ledger 隐患台账(xlsx)、checklist 任务清单(xlsx)。也可以写中文名「周报」「会议纪要」',
      },
      variables: {
        type: 'object',
        description: '模板变量：{ "title": "十月第二周周报", "author": "何工", "date": "2026-12-08", "place": "会议室", "host": "李工", "attendees": "张三、李四", "period": "12.01—12.07" }；没传的留空或取默认',
      },
      title: { type: 'string', description: 'docx 文档属性里的标题；不传则留空' },
      sheets: {
        type: 'array',
        description: 'xlsx 多工作表：[{ name: "台账", rows: [["姓名","日期"],["何工","2026-10-01"]] }]，rows 首行当表头',
        items: { type: 'object' },
      },
      headerRow: { type: 'boolean', description: 'xlsx 首行是否按表头加粗填底色，默认 true' },
      overwrite: { type: 'boolean', description: '目标已存在时是否覆盖；默认 false，覆盖会留撤回快照' },
    },
  },
  {
    id: 'office.format',
    name: '设置 Office 文档格式',
    description:
      '只对 docx 指定段落/表格单元格，或 xlsx/xlsm 指定单元格、整列/整行设置格式，不改动其他内容、文本和结构。先用 office.find 或 office.read_outline 拿到 pN / tN-rN-cN / sN-rN-cN。支持加粗、斜体、下划线、字体颜色、字号、字体族和数字格式；docx 段落另支持对齐、行距、段前段后间距；xlsx 另支持单元格填充色、列宽和行高（elementId 用 sN-cN / sN-rN，可带范围 sN-c2:c4、sN-r2:r4）。传 false 或 none 可清除对应格式。写入后自动保存并记录 workspace.file.agent_edit 审计。pptx 暂不支持。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      elementId: { type: 'string', description: 'office.read_outline / office.find 返回的 pN、tN-rN-cN；xlsx 单元格 sN-rN-cN，列宽 sN-cN 或 sN-c2:c4，行高 sN-rN 或 sN-r2:r4', required: true },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      bold: { type: 'boolean', description: '是否加粗；false 表示清除' },
      italic: { type: 'boolean', description: '是否斜体；false 表示清除' },
      underline: { type: 'string', description: 'true/false，或 single/double/dotted/wave 等下划线样式；false 表示清除' },
      color: { type: 'string', description: '字体颜色，6 位十六进制，例如 FF0000；none 表示清除' },
      highlight: { type: 'string', description: 'docx 高亮色：yellow/green/cyan/magenta/blue/red 等；none 表示清除' },
      fill: { type: 'string', description: 'xlsx 单元格填充色，6 位十六进制，例如 FFF2CC；none 表示清除' },
      fontSize: { type: 'number', description: '字号（磅），例如 14' },
      fontFamily: { type: 'string', description: 'docx 字体族，例如 宋体、黑体、Arial' },
      align: { type: 'string', description: 'docx 段落对齐：left / center / right / justify' },
      lineSpacing: { type: 'number', description: 'docx 行距倍数，1 到 3，例如 1.5' },
      spaceBefore: { type: 'number', description: 'docx 段前间距（磅），例如 6' },
      spaceAfter: { type: 'number', description: 'docx 段后间距（磅），例如 6' },
      numberFormat: { type: 'string', description: 'xlsx 数字格式，例如 0.00%、#,##0、yyyy-mm-dd，或 builtin:14' },
      columnWidth: { type: 'number', description: 'xlsx 列宽（字符数，0 到 255），elementId 用 sN-cN 或 sN-c2:c4；列号范围 1-16384' },
      rowHeight: { type: 'number', description: 'xlsx 行高（磅，0 到 409），elementId 用 sN-rN 或 sN-r2:r4；行号范围 1-1048576，单次最多 20000 行' },
    },
  },
  {
    id: 'office.comment',
    name: '管理文档批注',
    description:
      '管理 docx/xlsx 批注。docx：action=add（默认）给 pN 段落或 tN-rN-cN 单元格加批注，可用 oldText/occurrence 或 start/end 把范围收窄到短语；action=list 列出批注、回复数、是否解决；action=reply 回复指定批注；action=resolve 解决/重新打开；action=delete 删除批注及其回复和锚点。xlsx：action=add 给 sN-rN-cN 单元格加批注，action=list 列出单元格批注，action=delete 按 elementId 或 commentId 删除；xlsx 单元格批注是扁平批注，不支持 reply/resolve，也不支持 oldText/start/end。自动创建 comments/VML、关系项和内容类型，写入后原子保存并记录审计。pptx 暂不支持。',
    scope: SC.AGENT_TOOL_INVOKE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      action: {
        type: 'string',
        description: 'add（默认）、list、reply、resolve 或 delete；xlsx 只支持 add、list、delete',
      },
      elementId: {
        type: 'string',
        description: 'add 时的 pN、tN-rN-cN 或 xlsx 的 sN-rN-cN；xlsx delete 也可用 elementId 指定单元格',
      },
      commentId: {
        type: 'number',
        description: 'docx reply/resolve/delete 的批注 id；xlsx list 返回的序号，可用于 delete；list 时返回全部',
      },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      text: { type: 'string', description: 'add/reply 的批注正文' },
      author: { type: 'string', description: '批注作者，默认 EAB Agent' },
      oldText: { type: 'string', description: 'docx add 时锚定短语；和 start/end 二选一；xlsx 不支持' },
      occurrence: { type: 'number', description: 'docx oldText 命中多次时的序号，1 起' },
      start: { type: 'number', description: 'docx add 时的起始字符偏移；和 oldText 二选一；xlsx 不支持' },
      end: { type: 'number', description: 'docx add 时的结束字符偏移；和 oldText 二选一；xlsx 不支持' },
      resolved: { type: 'boolean', description: 'docx resolve 时 true 标记解决，false 重新打开，默认 true；xlsx 不支持' },
    },
  },
  {
    id: 'office.versions',
    name: '管理文档历史版本',
    description:
      '管理个人云空间 Office 文档的历史版本。action=list（默认）列出快照，返回 version、size、source、summary、createdAt 和当前文件版本；action=snapshot 把当前内容存为手动快照，无变化时复用已有快照并返回 created=false；action=restore 恢复到 versionId 指定的历史版本，恢复前自动再存一份当前版本。仅文件本人可用；共享只读用户不能查看或恢复旧版本。先用 workspace.list 或 office.read_outline 找到文件，再传 fileId 或 path。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      action: { type: 'string', description: 'list（默认）、snapshot 或 restore' },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      versionId: { type: 'string', description: 'restore 时的版本 id，来自 action=list 返回的 id' },
    },
  },
  {
    id: 'office.export',
    name: '导出 Office 文档为 PDF',
    description:
      '把个人云空间里的 docx/xlsx/pptx 通过 OnlyOffice 转成 PDF，并在云空间生成一个同名 PDF 新文件（重名时自动加序号），不覆盖源文件、不修改源文件版本。当前只支持 format=pdf。导出共享只读文件时也允许。先用 workspace.list 找到文件，再传 fileId 或 path。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    concurrency: 'write',
    input: {
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      format: { type: 'string', description: '导出格式，当前只支持 pdf，默认 pdf' },
    },
  },
  {
    id: 'office.gui',
    name: '准备或上报 GUI 兜底',
    description:
      '为 OnlyOffice 里没有 API 的原生入口准备受控人工兜底，或查询/上报结果。只允许四类动作：print（打印/打印设置）、macro（只打开宏管理器，EAB 不读取、不保存、不执行宏代码）、export（导出选项）、dialog（仅 docx 的 page_setup 页面设置 / header_footer 页眉页脚）。action=prepare 只登记白名单动作、生成用户操作步骤并写审计，不会自动点击、打印或执行宏；用户必须在前端弹窗点击确认后，才能由用户自己在 OnlyOffice 界面完成。action=status 查询状态；action=report 上报用户看到的结果（result=success/failure）。失败后同一条 fallbackId 不得再次确认或上报，必须重新发起；不要尝试白名单外的按钮、任意坐标或伪造成功。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    input: {
      action: { type: 'string', description: 'prepare（默认）、status 或 report' },
      fileId: { type: 'string', description: '云空间文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件路径：云空间相对路径（如 reports/周报.docx）、当前本地项目内的相对路径，或本机绝对路径（如 D:\\资料\\周报.docx）；与 fileId 二选一。本地项目或绝对路径直接读写本机原文件，改完原地保存。' },
      guiAction: { type: 'string', description: '白名单动作：print、macro、export 或 dialog；prepare 必填' },
      dialog: { type: 'string', description: 'guiAction=dialog 时必填：page_setup 或 header_footer，仅 docx' },
      format: { type: 'string', description: 'guiAction=export 时的目标格式提示：pdf、docx、xlsx、pptx 或 csv' },
      note: { type: 'string', description: '给用户看的备注，最多 200 字' },
      fallbackId: { type: 'string', description: 'status/report 时的兜底 id，来自 prepare 返回' },
      result: { type: 'string', description: 'report 时必填：success 或 failure' },
      detail: { type: 'string', description: 'report=failure 时必填的失败原因，最多 500 字' },
    },
  },
  {
    id: 'workspace.send_dingtalk',
    name: '发送文件或图片到钉钉',
    description:
      '把个人云空间里的文件或工作区里的图片作为钉钉消息发给当前用户。用户说“把文件发给我/发到钉钉/把这张图片发我/图片发我”时调用；先用 workspace.list 找到文件名或相对路径，再传 path，或直接传 workspace.list 返回的 fileId。图片支持个人云空间里已登记的文件，也支持 project.exec、导出等工具刚写到工作区但还没登记进 workspace_files 的 png/jpg/jpeg/gif/bmp/webp；图片会走钉钉原生图片消息，直接显示为图片气泡。非图片走文件消息；只支持当前员工的个人云空间和工作区，单个文件不超过 20 MB。',
    scope: SC.WORKSPACE_READ,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    idempotent: true,
    input: {
      fileId: { type: 'string', description: 'workspace.list 返回的文件 id；和 path、url 三选一' },
      path: {
        type: 'string',
        description: '文件/图片的相对路径或文件名，例如 suale.txt、charts/sales.png；和 fileId、url 三选一',
      },
      url: {
        type: 'string',
        description:
          '知识库图片地址，例如 /api/kb/assets/<docId>/<assetId> 或 /api/console/kb/docs/<docId>/assets/<assetId>；和 fileId、path 三选一。只接受这两种 EAB 知识库图片地址，不接受任意外部 URL。',
      },
    },
  },
  {
    id: 'workspace.rename',
    name: '重命名云空间文件',
    description:
      '修改个人云空间里一个文件的名字。用户说“重命名/改名/把文件名改成…”时调用；先用 workspace.list 找到文件，再传 fileId 或 path，并提供 newName。只改文件名，不移动文件；文件夹重命名请用 workspace.folder action=rename。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) => workspaceFileLockKey(deps, actor, args),
    idempotent: true,
    input: {
      fileId: { type: 'string', description: 'workspace.list 返回的文件 id；和 path 二选一' },
      path: { type: 'string', description: '文件相对路径或文件名，例如 suale.txt；和 fileId 二选一' },
      newName: { type: 'string', description: '新文件名或新相对路径，例如 安全防护记录表.docx', required: true },
    },
  },
  {
    id: 'workspace.delete',
    name: '删除云空间文件',
    description:
      '删除个人云空间里的文件。用户明确说“删掉/删除/清理某个文件”时调用；先用 workspace.list 找到 fileId 或 path。要删多个文件时用 paths 一次删完，不要一个文件调一次。只能删自己的文件；删除是软删，文件会移到回收目录，列表里不再显示，但保留可审计。不要用它删除目录；文件夹删除请用 workspace.folder action=delete。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    lockKey: (deps, actor, args) =>
      Array.isArray(args.paths) && args.paths.length > 0
        ? `workspace:delete-batch:${actor.subject.companyId}:${actor.subject.userId}`
        : workspaceFileLockKey(deps, actor, args),
    idempotent: true,
    input: {
      fileId: { type: 'string', description: 'workspace.list 返回的文件 id；和 path/paths 三选一' },
      path: { type: 'string', description: '文件相对路径或文件名，例如 安全防护记录表.docx；和 fileId/paths 三选一' },
      paths: {
        type: 'array',
        description: '批量删除时的文件名或相对路径列表，例如 ["电脑截图-1.png","电脑截图-2.png"]；要删多个文件就一次传全，不要逐个调用',
        items: { type: 'string' },
        maxItems: 200,
      },
    },
  },
  {
    id: 'workspace.folder',
    name: '管理云空间文件夹',
    description:
      '创建、重命名或删除个人云空间的文件夹。先用 workspace.list 查看 folders 的完整路径。action=create：传 path 表示要新建的完整文件夹路径（如 docs/工作计划），会生成可见的空文件夹；action=rename：传 path 现有文件夹路径，再传 newName 新名称（只改最后一级，不会移动层级）；action=delete：传 path，递归软删该文件夹内所有本人文件到回收区，并清理空目录。只操作自己的文件夹；如果文件夹里包含其他成员共享来的文件，会拒绝整体改名/删除，避免误动他人文件。',
    scope: SC.WORKSPACE_WRITE,
    dangerous: false,
    concurrency: 'write',
    // 本人云空间是自己的数据，删除又是软删进回收区并全程审计；
    // 真值来源在 tool-approval 的 IRREVERSIBLE_TOOLS，这里不再单独开审批，
    // 避免“自己的文件夹自己删”还要再找一次批准。
    approval: 'never',
    lockKey: (_deps, actor) => `workspace:folder:${actor.subject.companyId}:${actor.subject.userId}`,
    idempotent: true,
    input: {
      action: {
        type: 'string',
        description: 'create（新建）、rename（重命名）或 delete（删除）',
        required: true,
      },
      path: {
        type: 'string',
        description: '文件夹完整相对路径，例如 docs 或 docs/工作计划',
        required: true,
      },
      newName: {
        type: 'string',
        description: 'action=rename 时必填：新文件夹名称，例如 资料；不能包含斜杠',
      },
    },
  },
  {
    id: 'admin.password.reset',
    name: '重置成员密码',
    description: '给指定成员重置密码并吊销其全部会话。高危：需要审批。',
    scope: SC.ORG_MEMBER_MANAGE,
    dangerous: true,
    concurrency: 'exclusive',
    lockKey: (_deps, actor, args) => adminPasswordLockKey(actor, args),
    idempotent: true,
    input: {
      userId: { type: 'string', description: '成员 id', required: true },
      password: { type: 'string', description: '新密码（至少 8 位）', required: true },
    },
  },
]

export function toolFunctionName(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

export function resolveToolByFunctionName(name: string): ToolDef | undefined {
  return TOOLS.find((tool) => toolFunctionName(tool.id) === name)
}

/**
 * Agent 默认常驻的核心工具：高频、低参数、几乎每轮都可能用到。
 * 文件读写/搜索/文件夹、定时任务、计算、插件等通过能力路由或 tool_search 按需加载。
 * 这样工具数量继续增长时，首轮请求不会线性膨胀。
 */
export const AGENT_CORE_TOOL_IDS: readonly string[] = [
  'tool.search',
  'time.now',
  'math.eval',
  'plan.write',
  'plan.step',
  'agent.spawn',
  'agent.task',
  'agent.ask_parent',
  'agent.publish_artifact',
  'agent.wait',
  'agent.message',
  'agent.resume',
  'kb.search',
]
