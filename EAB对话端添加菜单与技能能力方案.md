# EAB 对话端「添加菜单 + 技能选用/沉淀」能力方案

> 对齐豆包 / WorkBuddy 桌面端：在输入框「+」菜单里统一收敛附件、模式、专家、技能、连接器等入口；支持在对话框里显式选用已安装技能，并能把对话中跑通的任务沉淀成个人技能，供后续对话直接选用。
>
> 状态：方案待评审 · 2026-12-10
> 关联：《EAB 企业智能体基座 — 总体架构方案》第 9 章（插件）、第 11 章（Agent 运行时 / 工具鉴权）

---

## 1. 背景与目标

### 1.1 触发场景

员工端聊天输入框左下角现有一个「+」按钮，弹出的菜单只有「图片、文件」两项；技能只能靠模型在对话中按触发词自主 `skill_load` 加载，用户无法在发消息前主动指定本轮要用哪个技能，也没有从对话里直接把一套跑通的流程沉淀成技能的产品入口。

参考 WorkBuddy 桌面端「+」菜单（参考图）：一级条目为「添加文件、引用对话中的文件、截图提问、模式、专家、技能、连接器」，可展开二级面板；条目统一为线性图标 + 文字 + 右侧 `>` 箭头。

### 1.2 本方案目标

1. **菜单对齐**：把现有分散在 composer 左侧的附件/模式/项目/授权等能力，按 WorkBuddy 形态收敛进统一的「添加」菜单框架，支持二级 flyout 展开。
2. **技能选用进对话框**：菜单「技能 >」列出当前账号可用技能，点选后在输入框生成技能 chip；发送时把所选技能随消息带给后端，本轮对话优先按这些技能执行。
3. **对话内沉淀技能**：在对话流上提供「存为技能」入口，把本轮任务/结论/流程落成个人技能；复用后端已有的 `skill_dev` 创建—改说明—热安装链路，安装后下一轮对话立即可用。
4. **安全边界不变**：技能仍是纯提示词包（不执行脚本）；选用、沉淀、加载全程复用现有静态扫描、checksum、scope 校验与审计，不新增旁路权限。

### 1.3 不做什么（本期边界）

- 不重做技能包安装/审批/扫描体系（复用现有 `skills.ts` / `skill-network.ts` / 控制台与个人技能工作台）。
- 不做技能的可视化编排、技能市场远程分发；连接器、专家本期只做入口对齐与占位，不新增插件/岗位能力。
- 不改动模型网关、Turn 状态机与权限三层模型，只在消息链路与 composer 表现层增强。

---

## 2. 现状盘点（已落地能力）

| 领域 | 现状 | 代码位置 |
| --- | --- | --- |
| 技能包结构 | `skill.json` 清单 + `SKILL.md` 说明 + 可选 references；L0–L3 分级、risk 分级、triggers/tools 声明 | `src/skills.ts` |
| 安装与隔离 | 浏览器目录上传 / GitHub / 压缩包 URL / 服务器路径；安装前后静态扫描、checksum、隔离记录、审批策略 | `src/routes/skills.ts`、`src/skills.ts` |
| 技能来源 | 公司级 + 个人级；`/api/skills` 返回当前账号可用（公司启用 ∩ 本人启用、重扫通过），`/api/my/skills` 返回本人安装 | `src/routes/skills.ts` |
| 运行时注入 | 会话启动生成技能目录摘要（`skillCatalogTexts`），模型通过 `skill_load` 工具按需加载；`activeSkillIds` 做工具归属门控 | `src/routes/chat.ts`、`src/skills.ts` |
| Agent 自开发 | 模型工具 `skill_dev`：`create` 生成 `.eab-skills/<id>` 骨架 → `workspace_read/edit` 改 `SKILL.md` → `install` 热安装，返回 `previewPath` | `src/skill-dev.ts`、`src/routes/tools.ts` |
| 录制为技能 | 已有浏览器录制结果导出/发布为技能包的链路（遗留能力，可作为沉淀入口的后端参照） | `public/chat.js` 录制段落 |
| 个人技能工作台 | 前端技能管理页：查看详情/风险/触发词、启停、卸载、安装 | `public/chat.js`（`/api/my/skills`） |
| Composer 菜单 | 现有「+」菜单仅图片/文件；另有 runtime/space/terminal-approval/model/更多等独立 chip 与菜单；popover 定位、外部点击与 Esc 关闭已通用化 | `public/chat.html`、`public/chat.js` |

### 2.1 对照参考图的差距

| WorkBuddy 条目 | EAB 现状 | 本期处理 |
| --- | --- | --- |
| 添加文件 > | 现有「图片 / 文件」菜单项 | 并入统一菜单「文件 >」二级：图片、文件 |
| 引用对话中的文件 | 附件模型已支持 conversation / local-ref 持久引用，但 composer 无入口按钮 | 本期补一级条目，二级列出可引用的历史会话/文件（复用现有附件数据模型） |
| 截图提问 | 仅支持 Ctrl+V 粘贴截图 | 菜单项触发粘贴板/截图选择；无新上传链路 |
| 模式 > | 现有 runtime-chip / chatMode（对话/任务等） | 入口挂进菜单二级，复用现有模式状态 |
| 专家 > | 后端有岗位/能力卡（检索/实现/验收/内容/通用），前端 composer 无选择入口 | 本期做二级列表占位，选中态暂不下发；二期接编队选岗 |
| 技能 > | **缺失** | **本期新增**：列出可用技能，点选生成 chip，发送带 `skillIds` |
| 连接器 > | 插件/渠道在控制台配置，composer 无入口 | 本期占位条目，跳转/提示到工作台；二期接插件选用 |

---

## 3. 交互方案

### 3.1 菜单结构（一级 → 二级 flyout）

「+」按钮向上展开一级卡片，条目按附件类 / 能力类分组；带二级的条目悬停或点击时在右侧滑出二级面板（复用现有 `composer-more-flyout` 的二级展开模式）。

```
添加菜单（一级）
├─ 文件 ›
│   ├─ 图片（触发 #file-image）
│   └─ 文件（触发 #file-any）
├─ 引用对话中的文件
│   └─ 二级：历史会话/工作区文件列表（勾选后作为持久引用附件）
├─ 截图提问
│   └─ 从粘贴板选择截图（无图时灰态提示先截图）
├─ 模式 ›            （复用现有 chatMode 状态）
├─ 专家 ›            （占位：二期接岗位选择）
├─ 技能 ›            （本期核心，见 3.2）
└─ 连接器 ›          （占位：跳转工作台/提示配置）
```

- 视觉：白底圆角卡片、1px 浅描边、轻投影；线性图标 20×24 栅格；条目高度与现有 chip 菜单一致；悬停浅灰底；二级面板与一级对齐、左侧留 8px 间距。
- 行为：点击外部 / Esc 关闭；同一时间只展开一个二级；二级列表为空时显示空态文案。
- 可访问性：保留 `role="menu"/menuitem`、`aria-haspopup/expanded/controls`，键盘上下键在条目间移动。

### 3.2 技能选用（核心新增）

**入口**：菜单「技能 >」二级面板，数据源 `GET /api/skills`（当前账号可用、enabled 且 valid 的技能）。

**列表项**：技能名 + 一句描述（description 截断）+ 触发词徽标；已选中项带勾；点击切换选中/取消。

**chip 形态**：选中技能在输入框上方附件条生成技能 chip，样式与附件 chip 同族，前缀技能图标；chip 上带 × 可移除；多个技能可并存；发送后清空（与附件一致）。

**发送携带**：消息体在现有 `attachmentMeta / chatMode / modelId` 等字段旁增加 `skillIds: string[]`；无选中时不发该字段（或空数组）。

**作用语义**：本轮用户显式指定的技能为「主动选用」，优先级高于触发词自动匹配；后端把这些技能预置进本轮激活集合，模型无需首轮再 `skill_load` 即可使用其说明与归属工具。

### 3.3 对话内沉淀技能

**入口形态**（两选其一，落地时定）：
- A. 消息气泡操作区：某条已完成的 AI 回答/本轮任务上加「存为技能」；
- B. 菜单「技能 >」二级面板底部「把本轮对话沉淀为技能」入口。

**链路**（复用 `skill_dev`，不新造安装器）：
1. 前端发起创建请求：带建议 skillId、标题、描述、触发词；后端走 `createSkillDevScaffold` 在 `.eab-skills/<id>` 生成骨架。
2. 由 Agent 结合本轮对话内容改写 `SKILL.md`（复用现有模型工具 `skill_dev` + workspace 读写）。
3. `install` 热安装为当前员工个人技能；返回 `previewPath`，前端提示并可跳转个人技能工作台查看。
4. 若公司策略要求个人安装审批，沿用现有审批单流程，前端展示审批中提示。

> 首期产品入口先做「发起沉淀 → 调起 Agent 继续整理说明」的闭环；技能正文的最终打磨仍由 Agent 完成，不做表单化编辑器。

---

## 4. 数据与接口

### 4.1 前端状态（`state` 扩展）

- `state.selectedSkillIds: string[]`：composer 当前已选技能 id，随附件条一起渲染、随发送清空；重试/编辑重发时回带上一轮已选技能（与附件重试口径一致）。
- 技能目录缓存：进入聊天或打开技能面板时拉取 `/api/skills`，短生命周期缓存；安装/启停后失效重拉。

### 4.2 消息体新增字段

```ts
// 发送消息 body（现有字段保留）
{
  text, modelId, reasoningEffort, pending, attachmentMeta,
  spaceKind, spaceId, sessionId, chatMode, terminalApprovalMode, runtimeKey,
  skillIds: string[]   // 新增：用户本轮显式选用的技能 id，可空
}
```

### 4.3 后端处理（`routes/chat.ts`）

1. **读取与校验**：从 body 取 `skillIds`，逐个在 `loadSkillsForActor(companyId, userId)` 中匹配；仅保留属于本人、`valid`、`enabled` 的技能；失效/越权项降级忽略并记审计，不阻断消息。
2. **预置注入**：把校验通过的技能并入本轮激活集合：
   - 系统提示的技能目录/说明段加入这些技能的 `instructions`；
   - 预置进 `activeSkillIds`，使其归属工具直接放行，避免模型首轮多一次 `skill_load`；
   - 提示词中标注「用户本轮指定使用：<技能名>」，避免与自动命中冲突。
3. **持久化**：落库消息 `meta` 记录所选技能 id，供重试/回看与审计；不改变现有会话持久化状态机。

### 4.4 沉淀技能接口（按需新增薄封装）

`skill_dev` 目前是模型内部工具，无独立 HTTP 路由。沉淀入口需要一个面向前端的薄接口（可选）：

- `POST /api/my/skills/dev/create`：`{ skillId, title, description?, triggers? }` → 调 `createSkillDevScaffold`，返回目录与下一步提示。
- `POST /api/my/skills/dev/install`：`{ dir? | skillId }` → 调 `installSkillDevBundle`，返回 `previewPath` 与风险/审批提示。

> 若首期不开放直接 HTTP 创建，可由前端在对话中引导 Agent 调用现有 `skill_dev` 工具完成，产品入口仅做触发与结果展示。

---

## 5. 权限与安全

- 选用接口只返回当前账号 `loadSkillsForActor` 范围内的技能；前端不显示越权/失效技能。
- `skillIds` 以后端校验为准：前端传了不可用技能，后端忽略并记审计，不因此放行其声明的工具。
- 沉淀技能复用个人技能安装口径：扫描、checksum、审批策略、隔离记录全部沿用；骨架默认 L0、`tools: []`，不塞脚本/可执行文件。
- 技能不执行任意代码，沿用现有「纯提示词包」边界；本次增强不引入新的文件/网络/子进程能力。

---

## 6. 分期实现计划

| 阶段 | 任务 | 改动范围 | 验收点 |
| --- | --- | --- | --- |
| P1 菜单框架 | 统一「+」菜单卡片、图标/文字/箭头、二级 flyout；归并现有附件/模式条目 | `chat.html` / `chat.css` / `chat.js` 菜单结构与样式 | 一级/二级定位正确；外部点击、Esc 关闭；悬停高亮；现有图片/文件可用 |
| P2 技能选用 | 技能二级列表、composer 技能 chip、发送带 `skillIds` | 前端状态/渲染/发送；后端消息体解析与校验 | 列表只显可用技能；chip 可增删；发送后后端收到并校验；失效技能被忽略 |
| P3 预置注入 | 后端把选定技能预置进本轮激活集合与系统提示 | `routes/chat.ts` / `skills.ts` 注入段 | 选定技能说明本轮生效；归属工具免 `skill_load` 首轮放行；越权项降级 |
| P4 沉淀技能 | 对话内「存为技能」入口，复用 `skill_dev` create→install | 前端入口 + 薄接口（按需） | 骨架生成→说明整理→热安装闭环；返回工作台链接；审批策略生效 |
| P5 对齐收尾 | 专家/连接器占位入口；整体间距/圆角/悬停/动效对齐参考图；回归附件/模式/授权 | 前端菜单与样式 | 浏览器实测全菜单链路；`pnpm typecheck` 通过；既有附件/模式回归正常 |

### 6.1 文件落点预估

- 前端：`packages/server/public/chat.html`（菜单结构）、`chat.css`（菜单/二级面板/chip 样式）、`chat.js`（状态、列表拉取、chip 渲染、发送字段、沉淀入口）。
- 后端：`packages/server/src/routes/chat.ts`（消息体 `skillIds` 与预置注入）、`packages/server/src/routes/skills.ts` 或新增薄路由（沉淀技能 create/install，按需）、`packages/server/src/skill-dev.ts`（复用，必要时补参数）。
- 测试：后端补 `skillIds` 校验/降级用例；前端菜单交互手工验收。

---

## 7. 待确认项

1. 技能 chip 是否支持多选（方案默认多选）；是否需要「整组技能」概念（暂不做）。
2. 沉淀技能入口放消息气泡操作区（A）还是菜单面板（B），或两者都给。
3. 首期是否开放前端直连的 `dev/create` / `dev/install` 薄接口，还是全部走对话内 Agent 调用 `skill_dev`。
4. 专家、连接器二级本期是占位隐藏，还是展示不可用态条目。

---

## 8. 落地进展（2026-12-10）

**本轮已完成并实测通过：**

- **P1 菜单框架**：`#add-menu` 一级 7 条目（添加文件 / 引用对话中的文件 / 截图提问 / 模式 / 专家 / 技能 / 连接器），图标 + 文字 + 右箭头；二级 `#add-menu-flyout` 各面板复用 `positionComposerPopover` 定位；外部点击 / Esc 关闭，悬停展开。
- **P2 技能选用**：技能面板懒加载 `/api/skills`，复选 + 名称 + 描述双行；选中项并入附件条 `#attach-strip` 的技能 chip（星标 + 名称 + ×）；发送链路 item 与 `streamChat` payload 均带 `skillIds`，发送后清空。
- **P3 预置注入**：后端 `/api/chat/messages` 解析 `skillIds`（非数组报错、去重截前 10），逐个 `findSkillForActor` 校验，仅保留 `valid && enabled`；`pinnedSkillIds` 预置进本轮 `activeSkillIds`，声明工具按 `allowedToolNames` 放行（与 `skill_load` 口径一致）；指定技能完整说明（`skillPromptText`）单独成段前置注入系统提示，目录摘要段保留按需加载口径。实测探针确认 `requested` → `pinned` 命中，空技能降级忽略。
- **P4 沉淀技能**：技能面板底部「把本轮对话沉淀为技能」入口，点击关闭菜单并以引导语调起 Agent，走现有 `skill_dev` create → `workspace_read/edit` 改 `SKILL.md` → install 热安装闭环；实测生成个人技能并返回预览链接、启用状态。首期未新增前端直连薄接口。
- **P5 对齐收尾**：模式 / 专家 / 连接器 / 引用 / 截图二级均为占位空态；整体卡片圆角、悬停、定位回归通过。
- **P6 气泡沉淀入口（方案 A）**：回答气泡「更多操作」菜单新增「存为技能」（盾牌线性图标），与追问 / 转文档 / 新对话继续 / 举报 / 删除并列；点击关闭菜单，复用沉淀引导语并附上该条回答摘要作为锚点，走与 P4 同一 `send({ text })` 链路。引导语常量提为模块顶层，菜单面板底部入口与气泡入口共用。
- **P7 校验用例**：后端规整 + 过滤逻辑抽为可导出纯函数 `resolvePinnedSkills`（`src/skills.ts`），路由改为调用；新增 `skill-pinned-resolve.test.ts`，覆盖入参规整（去重 / 去空白 / 滤空 / 截前 10）、仅保留本人可用且有效启用、越权 / 他人个人技能 / 停用 / 不存在项降级忽略、非数组降级为空不抛错。相关技能套件 43 项全过，`pnpm typecheck` 通过。
- **P8 连接器直通闭环（MCP 可见性）**：新增员工端只读接口 `GET /api/connectors`，复用 `buildMcpCatalog` 把当前账号可见的 MCP Server 按分组返回（名称 / 健康 / 只读工具名与描述）；+ 菜单「连接器」二级面板懒加载该接口，分组渲染健康徽标与工具列表，空态降级提示。MCP 工具仍由模型在对话中经 `tool_search` 自动发现调用，不在对话框勾选注入。后端 `pnpm typecheck` 通过，MCP/技能相关 12 项测试全过；浏览器实测接口 200、空态文案正确。
- **P10 远程 Bot 控制台登记入口**：新增管理路由 `GET/POST /api/console/remote-bots`、`PATCH/DELETE /api/console/remote-bots/:id`，准入与其它控制台接口一致（`x-eab-console` + 会话，按公司隔离），写入审计 `remote_bot.create/update/delete`，不记录密钥；控制台「系统 → Agent 管理」在 MCP 工具与 A2A 之间新增「远程专家（远程 Bot）」面板：列表（名称/说明、端点、鉴权、健康、最近调用、失败/冷却）、新建/编辑编辑器（名称、专家说明、端点、鉴权、密钥、响应文本路径、请求体模板、启用、清除密钥）、删除二次确认。`pnpm typecheck` 通过，`remote-bots` 与 `mcp-registry` 共 13 项测试回归全过；浏览器实测空态面板与编辑器表单渲染正确，后端重启健康检查正常。
- **P11 员工端连接器面板按类型区分展示**：`chat.js` 的 `renderConnectorMenu` 读取后端 `/api/connectors` 分组的 `kind` 字段，MCP 与远程专家分别标注类型小徽标（MCP / 远程专家），名称与徽标同排、健康徽标保留在右侧；`chat.css` 补 `.conn-group-left` 与 `.conn-kind` 样式，`chat.html` 缓存戳 bump。同源改动，网页版与桌面客户端同时生效；浏览器实测空态正常、无 JS 报错。
- **P12 远程 Bot 系统级链路验收（本地 mock 探针，验收后已清理）**：起临时本地 HTTP 探针（成功回声 `/chat`、500 故障 `/chat-bad`），经控制台会话走通 `POST /api/console/remote-bots` 登记、`GET` 列表回显、`PATCH` 停用→health offline / 重新启用→unknown、`DELETE` 清除；员工端 `/api/connectors` 返回 `kind: 'bot'` 分组，连接器面板有数据态正确渲染「远程专家」徽标、健康「未知」、工具名与描述，无 JS 报错。验收后探针记录、服务、脚本与日志全部清理，DB 无残留。真实方舟 Managed Agent / Coze Bot 的真机问答与熔断仍待外部凭证接入后验收。
- **P13 Skills 协议包导入（Coze 提示词 JSON 适配 + 单文件入口）**：后端 `readManifest` 在 `skill.json`、OpenClaw `SKILL.md` frontmatter 之后增加第三路推导——识别 Coze 智能体 / 提示词导出 JSON（`name`/`description`/`prompt_info.prompt`，或顶层 `prompt`/`system_prompt`/`template`/`instruction`/`content`；`variables` 附进说明），推导 L0 纯提示词清单，不声明工具与权限；id 由名称推 slug，不可用时退化为 `coze-<hash6>`；扫描结果给 `coze-derived-manifest` 低风险提示。员工端个人技能安装弹窗在「本机文件夹」外补「选择提示词文件…」单 JSON 入口，复用 browser-dir 上传链路；控制台与员工端来源说明同步标注兼容 skill.json / OpenClaw SKILL.md / Coze JSON。新增 3 项 Coze 解析用例，skills 套件 40 项、邻近 16 项回归全过，`pnpm typecheck` 通过。
- **P9 远程 Bot / 专家连接器（后端骨架，通用 HTTP 问答）**：新增迁移 `0141_remote_bots.sql`（sqlite 与 pg 双份），公司级登记远程 Bot；`src/remote-bot-client.ts` 做通用 HTTP 对话适配——请求体模板以 `{{message}}` 插值、响应按配置点分路径抽文本并兜底常见字段、超时与响应体积上限；`src/remote-bots.ts` 提供 CRUD、目录过滤、熔断（连续 3 次失败冷却 60 秒）、审计与 `executeRemoteBotForActor` 调用闭环。运行时每个启用 Bot 动态生成 `bot_<slug>_<hash>` 纯问答工具，与 MCP 同口径：首轮不固定下发，由模型 `tool_search` 命中后调用；`/api/connectors` 目录已并入远程 Bot 分组（带 `kind` 标识）。新增 `remote-bots.test.ts` 7 项用例全过，`pnpm typecheck` 通过，MCP/技能既有 12 项回归全过。**尚未做**：接入任何真实方舟/Coze Bot 做真机问答验收。
- **P14 专家岗位真实编队选岗接入（软偏好下发）**：
  - **后端目录接口**：新增只读 `GET /api/experts`。internal 分组取 `listAgentCards` 过滤 `kind!=='a2a' && enabled && health!=='offline'`，按内置优先级排序，返回岗位 `agentKey/name/description/skills/health`；remote 分组为 `listA2APeers` 全量只读展示（名称 / 技能 / 健康），派遣仍由模型经 `a2a.delegate` 决定，员工不直接绑死；远程 Bot 留在连接器面板，不重复进本面板。
  - **偏好解析与注入**：`agent-capability-registry.ts` 新增纯函数 `resolvePreferredRoles(db, companyId, rawKeys)`——非数组 / 空降级空集合，去重去空白滤空、截前 6，仅保留存在、启用、非离线的内部岗位，失效项降级忽略。消息体新增 `agentRoleKeys`（非数组抛校验错）；主对话系统提示在内部能力卡摘要后追加一段软偏好块（条件：本轮有 `agent_spawn` 工具且偏好非空），文案明确「用户偏好、非硬约束，仍可增减岗位，不要硬凑偏好岗」。子 Agent 唤醒路径不传该偏好。
  - **前端选岗链路**：`state.selectedRoles` + 懒加载 `expertCatalog`；专家面板内部岗位多选（勾选 / 取消），选中项并入附件条岗位 chip（◆ 蓝标 + 名称 + ×）；发送 payload 带 `agentRoleKeys`（agentKey 数组），发送后清空。与技能选用同构。
  - **闭包钩子修复**：`renderAttachments` 定义在顶层，而菜单重渲染函数在 `boot()` 闭包内，原直接调用抛 `ReferenceError: renderSkillMenu/renderExpertMenu is not defined`（技能 chip 移除后面板不同步的既有隐患一并暴露）。改为顶层声明 `refreshSkillMenu/refreshExpertMenu` 可空钩子，`boot` 初始化时回填函数引用，附件条移除 chip 后经钩子刷新对应面板。
  - **回归与实测**：`agent-capability-registry.test.ts` 7 项全过（去重截断 / 离线停用未知 key 忽略 / 非数组降级），邻近 `chat-system-prompt-space`、`agent-capability-policy` 共 28 项回归全过，`pnpm typecheck` 通过；浏览器实测 `/api/experts` 五张内部岗位卡正确、勾选与 chip 正常、移除 chip 后面板选中态同步取消、清空后附件条隐藏、带岗位偏好的消息可正常发出并收到回复。**尚未做**：登记真实 A2A peer 后核对远端只读分组展示；在真实模型编队场景下观察偏好岗位的实际派遣效果。
  - **装配下标错位修复（本轮甄别闭环）**：P14 在 `promptBlocks` 第 12 位插入偏好岗位软偏好块后，后续块下标整体后移一位，但 `compileSystemPrompt` 的段装配切片仍按旧下标取块，导致段错位——`task` 段误收任务计划长块（超预算标记）、`tools` 段 `slice(19,38)` 把技能目录块切掉、`execution` 段丢块。已把装配下标对齐当前数组：identity 0-4；task 6/7/17/18；tools 5/19/20-38；execution 8-16（含偏好岗位块与计划规则）。修复后 `prompt-compiler.test.ts` 14 项全过，`pnpm typecheck` 通过，全量串行回归 380 文件 / 2431 用例 0 失败。后端重启加载修复后真机复核：页面无 JS 报错，`/api/experts` 200（5 张内部岗位卡、0 远端），`/api/connectors` 200 空态，会话历史与回复正常。

**默认决策（待用户验收复核）：** 技能多选；沉淀入口采用方案 B（菜单技能面板底部），方案 A（气泡操作区）作为互补入口；首期沉淀全走对话内 Agent 调 `skill_dev`；连接器先做只读可见性，真实写能力仍走既有 MCP 治理链路。

**仍待后续：**
- 远程 Bot 连接器补齐：接入真实方舟 Managed Agent / Coze Bot 做真机问答与熔断验收。
- Skills 协议适配：OpenClaw / Coze 纯提示词技能包导入链路已通（P13），待拿真实 OpenClaw / Coze 导出包做人工导入核对。
- 专家岗位偏好（P14）：登记真实 A2A peer 后核对远端专家只读分组展示；在真实模型编队场景下观察偏好岗位的实际派遣效果。
- 验收过程中生成的测试个人技能（如 `eab-vd-notepad-input`）可在技能工作台卸载。
