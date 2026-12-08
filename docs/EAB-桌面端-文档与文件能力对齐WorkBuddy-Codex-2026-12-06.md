# EAB 桌面端 文档与文件能力对齐 WorkBuddy / Codex — 架构盘点与实施设计（2026-12-06）

## 0. 结论

EAB 的文档能力底子不差：`office.*` 12 个工具 + 纯 OOXML 内核（docx/xlsx/pptx 的结构读写、批注、修订、格式、表格合并拆分）+ OnlyOffice 编辑器与插件 + PDF 导出已经在了。真正的缺口是**“文档能力只认云空间文件”，本地盘上的 docx/xlsx 只能靠 `project.exec` 拼 python 脚本去改**；文件原语又只有 search/mkdir/copy/move，缺改名、回收站删除、批量、压缩解压；再往上缺每任务独立工作区、可撤回的变更集、以及 WorkBuddy 那种独立文件浏览器。

所以这一轮不是“再造一套文档工具”，而是三件事：把已有内核接到本地路径上、补齐文件原语、把改动做成可见可撤回的变更集。

## 1. 现状盘点

### 1.1 执行与文件层

| 已有 | 位置 | 能力 |
|---|---|---|
| `project.list/read/write/edit/delete/search/exec/job` | `packages/server/src/routes/tools.ts`、`local-project.ts` | 本地项目根的浏览、**纯文本**读写与局部修改、删除、文本搜索、执行命令、后台任务；单文件 5 MB，二进制不支持 |
| `fs.search / fs.mkdir / fs.copy / fs.move` | 同上（`fs.*` 四个） | 全盘按名搜索（8 秒预算）、建目录、复制、移动；系统目录一律不扫 |
| 桌面端 `local-files.mjs` | `packages/desktop/local-files.mjs` | 项目目录的唯一真实访问点：相对路径、realpath 边界、敏感文件拦截、rename/rm/copy 原语都在这里 |
| 桌面端 `file-bridge.mjs` | 同上 | 产物“另存为/拖出”，`.part-<rand>` 临时文件 + SHA256 校验 + 原子改名；只允许产物目录与已绑定项目根 |
| 内置工具链 | `packages/desktop/local-tools.mjs` | ffmpeg / 7-Zip / Poppler 随包发出，进 PATH 并上报给服务端写进提示词 |

### 1.2 文档层

| 已有 | 能力 |
|---|---|
| `office.read_outline / read_range / find / replace / rewrite / insert / format / comment / revisions / versions / export / gui` | docx 段落/表格、xlsx 工作表/单元格、pptx 幻灯片文本的结构化读写；修订 `w:ins`/`w:del` 的读与接受拒绝；批注线程；版本快照与恢复；PDF 导出；GUI 兜底 |
| `office-content.ts` | 纯 OOXML 内核，**不依赖 OnlyOffice，也不要求编辑器打开**，入参是 `Buffer` |
| OnlyOffice 运行时 + 插件 | 可见编辑、定位高亮、修订可视化、保存同步；`previewCapability` 决定右侧是否开预览 |
| 云端文件源 | 所有 `office.*` 只接受 `fileId` / 云空间相对 `path` |

**关键结论**：内核是 `Buffer` 进 `Buffer` 出，天然可复用到本地文件，现在只是被“云空间文件解析”这一层绑死了。

### 1.3 呈现层

- 右侧预览：`office / text / image / pdf / none` 能力矩阵，30 秒巡检，无预览不留空白面板。
- 右栏「本轮改动」：把一条回复里的文件写入/编辑聚合成本轮变更集（`chat.js` 约 2460 行）。
- 对话产物：`agent_artifacts` 登记 + 项目主页跨对话产物 + 内联图片/文件预览。
- 缺：**统一结果区**（产物 / 全部文件 / 变更 / 预览 四视图）、单条变更的撤回、变更集快照回滚。

### 1.4 编排与安全层

- 计划（`agent-plan`）、子 Agent、检查点续跑、`tool-approval`（`dangerous` / `approval` / `concurrency`）、审计库。
- 缺：审批**三档策略**（默认不信任 / 逐次询问 / 全放行）、写前自动快照、任务级沙箱边界。

### 1.5 缺口清单

| 编号 | 现状 | WorkBuddy / Codex 对应 | 影响 |
|---|---|---|---|
| G1 | `office.*` 只认云空间文件 | WorkBuddy 直接编辑本机文件；Codex 直接改仓库文件 | 本地 docx/xlsx 只能跑脚本，样式一改就崩 |
| G2 | 无 `fs.rename`、无回收站删除、无批量重命名 | 批量整理、重命名 | “帮我整理这批文件”做不完整 |
| G3 | 无压缩/解压工具面（只有 7-Zip 在 PATH） | 打包、解包、交付 | 产物交付形态受限 |
| G4 | 无每次任务独立工作区与快照 | Codex 每任务工作副本 | 改坏了没法一键回到开始 |
| G5 | 变更集只展示、不回滚 | Codex diff 后 review / revert | 用户不敢让 AI 批量改 |
| G6 | 无统一结果区（全部文件视图缺失） | WorkBuddy 结果区四视图 | 找产物要翻对话 |
| G7 | 无独立文件浏览器（多标签、人机双写） | WorkBuddy 独立文件浏览器 | 少一个“把文件拖进来让 AI 改”的入口 |
| G8 | 审批只有逐次确认，无三档策略 | Codex approval modes | 长任务频繁打断 |
| G9 | 无项目级指令文件（AGENTS.md 类）自动加载 | Codex `AGENTS.md` | 每个新会话都要重复交代规矩 |
| G10 | 文档生成后无回读质检（页码/目录/公式重算） | — | “看起来对”但打开是坏的 |

## 2. 设计

### M1 本地文档原语（解决 G1，优先级最高）

把 `office.*` 的来源抽象成三选一，内核不动：

```ts
type OfficeSource =
  | { fileId: string }            // 云空间（现状）
  | { path: string }              // 项目根相对路径（本地项目）
  | { absPath: string }           // 本机绝对路径（需在已授权根内）
```

- 解析层新增 `resolveOfficeDocument(source)`：云空间走对象存储；项目走桌面端 `local-files.mjs` 读；绝对路径走新增的 `local.readBinary`（只允许已授权根 + 敏感文件拦截 + 单文件 50 MB 上限）。
- 写回统一走 `writeOfficeDocument()`：`project.write` 不支持二进制，所以新增二进制写通道：先写 `.part`，校验长度与 SHA256，再原子改名，同时登记变更集（见 M4）。
- `office.export`（PDF）在本地场景优先用 OnlyOffice 转（已有），没有 OnlyOffice 时用 Poppler/LibreOffice 兜底，都没有就明确报“未覆盖”，不假装成功。
- 新增 `office.create`：从模板或空白生成 docx/xlsx/pptx（复用 `xlsx-create.ts` 的写法），让“做一份表/一份汇报”不再依赖模型手写 XML。

验收：`把 D:\资料\周报.docx 第三段的数字改成 128`、`给 D:\资料\台账.xlsx 加一列“备注”并填默认值`，两条都能不改脚本完成，且右侧预览能看到改动。

### M2 文件操作原语补齐（解决 G2、G3）

新增并统一走桌面端 `local-files.mjs`（服务端不碰绝对路径）：

| 工具 | 语义 | 安全 |
|---|---|---|
| `fs.rename` | 同目录改名 / 跨目录改名 | 目标存在则拒绝，不覆盖 |
| `fs.trash` | 删除到回收站（`Shell.Application` 或 `fs.rm` 到回收目录） | `dangerous: true`，逐次确认 |
| `fs.batch` | 批量重命名（正则/序号/前后缀）、按类型归类、按时间归档 | 先出「预演清单」，用户确认后执行 |
| `fs.archive` / `fs.unpack` | 7-Zip 压缩/解压（zip/7z） | 解压防 zip-slip（路径逃逸校验） |
| `fs.stat` | 大小/时间/占用/是否被其他进程锁定 | 只读 |

`fs.batch` 必须是“两段式”：第一段只返回 `planned[]`（old → new），第二段带 `confirmToken` 才落盘，落盘同时生成可回滚清单。

### M3 任务工作区（解决 G4）

- 每个会话/任务一个 `task_workspace`：默认 `<项目根>\.eab\tasks\<taskId>`，或用户指定目录。
- 写操作前自动快照：单文件级别记录“原内容哈希 + 备份路径”，存在 `<项目根>\.eab\snapshots\<taskId>\<opId>\`。
- 提供 `task.rollback`：按 opId 或整任务回滚，回滚本身也进审计。
- 清理策略：任务完成 7 天后压缩，30 天后按配额清理（复用 `workspace-recycle` 思路）。

> 落地差异（2026-12-07，见 §5.7）：没有再建 `task_workspace` 目录，也不在服务端复制文件快照。备份继续由桌面端 `<indexDir>/changes/<opId>/` 承担，服务端只维护「任务 → 文件 → opId」台账表 `work_task_changes`，撤回复用桌面 `undo`。清理策略暂未做（索引很小）。

### M4 结果区与变更集（解决 G5、G6）

右栏改成四个视图，复用现有面板框架：

1. **产物**：`agent_artifacts` 已有，补“类型 + 来源（云/项目/本机）+ 可预览性”。
2. **全部文件**：本任务碰过的文件清单（读/写/改/删分别标记），点击即开预览。
3. **变更**：本轮 diff（已有聚合逻辑），每条带“撤回”按钮 → `task.rollback(opId)`。
4. **预览**：现成的 `previewCapability` 面板。

数据侧给 `agent_artifacts` / 变更集补字段：`opId`、`source`、`beforeHash`、`afterHash`、`snapshotPath`、`reversible`。

### M5 独立文件浏览器（解决 G7，最大 UI 工程）

- 进度（2026-12-07）：M5a 已落地——独立窗口 + 左侧文件树 + 中间预览（Markdown 排版/源码切换、代码行号、图片）+ 顶部多标签 + 入口按钮，见 S1 验收记录 §5.109。M5b 七步已落地：编辑保存与冲突（§5.110）、docx/xlsx/pptx 内嵌预览（§5.111）、PDF 按页预览（§5.112）、拖入拖出（§5.113）、关窗拦截（§5.114）、另存为（§5.115）、右侧 AI 对话栏（§5.116）。系统「打开方式 → EAB」注册（§5.117）也已落地，M5b 八步全部完成；2026.12.07 安装包已出（§5.118）并由用户手动覆盖安装，安装版真机复验通过（§5.119）。M5 整项收口。
- 桌面端新开窗口（复用 `local-preview.html` 的多标签骨架），左侧文件树 + 中间文档 + 右侧 AI 对话栏（“人机双写”）。
- 打开方式注册：系统“打开方式 → EAB”，支持 docx/xlsx/pptx/pdf/md/txt/图片。
- 冲突处理照 WorkBuddy 口径：文件被占用 → 只读并提示；外部已改 → 保存前提示“刷新 / 覆盖 / 另存”。
- 拖拽：文件拖进标签栏=开新标签；拖进文档正文=插入图片（docx/xlsx/pptx）；拖进右栏=作为附件发给 AI。

### M6 安全策略（解决 G8、G9）

- 审批三档：`untrusted`（写盘/删除/外发一律问）、`on-request`（只问危险动作，默认）、`never`（只在受信目录 + 沙箱内）。
- 路径白名单：`allowedRoots[]`（项目根、产物目录、用户显式授权目录），一切绝对路径操作先过白名单。
- 项目指令文件：项目根 `EAB.md`（或 `.eab/instructions.md`）在会话启动时自动注入提示词，等价于 Codex 的 `AGENTS.md`。

## 3. 分期与验收

### P0（先做，直接可见效果）

1. M1：`office.*` 支持 `path` / `absPath`，新增二进制读写通道与 `office.create`。
2. M2：`fs.rename / fs.trash / fs.stat`，`fs.batch` 两段式。
3. M4 最小版：变更集带 `opId` + 单条撤回（不做四视图重构）。

验收三句话：本地 docx 改一段；本地 xlsx 加列；批量重命名 50 个文件后能一键撤回。

### P1

M3 任务工作区与快照、M4 四视图结果区、M6 审批三档 + `EAB.md` 注入。

### P2

M5 独立文件浏览器（已完成，含出包与安装版复验）、`fs.archive/unpack`（已完成 §5.6）、回读质检 G10（已完成，`office.check`，见 §5.9）、内置模板库（已完成，`office.create template`，见 §5.10）、用户自定义模板目录（已完成，见 §5.12）、资料库检索联动（已完成，见 §5.13）。**P2 全部落地。**

## 4. 风险与取舍

- **PDF 本地转换**：没有 LibreOffice 时只能走 OnlyOffice（需服务在跑）。设计上明确“不可用就报未覆盖”，不做假成功。
- **二进制写回**：Office 文件被 Word/Excel 占用时写入会失败，必须先检测锁并让用户关掉，不能强写。
- **绝对路径**：一律以桌面端授权根为界，服务端只传相对标识，避免网页侧诱导读写任意路径（沿用 `local-files.mjs` 的既有边界）。
- **OnlyOffice 与本地内核双轨**：内核负责内容正确性，OnlyOffice 负责可见过程；两者冲突时以内核结果为准并提示“编辑器需刷新”。

## 5. 实施状态（2026-12-07 回填）

P0 的文档主链路已经跑通，`office.*` 不再只认云空间文件。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 桌面端二进制读写（项目级 / 机器级） | 已完成 | `packages/desktop/local-files.mjs`：`readBinary / writeBinary / readMachineBinary / writeMachineBinary`，写回统一走 `.part-*` + `renameSync` 原子替换 |
| 文件被 Word 占用时的明确报错 | 已完成 | 同上，`EPERM/EBUSY/EACCES` → “请先在 Word/Excel/WPS 关闭这个文件” |
| 机器级改名 / 回收站删除 | 已完成 | `renameMachinePath / trashMachinePath`，删除进 `<indexDir>/trash/` 并写 manifest，不做永久删除 |
| 桥接作业类型 | 已完成 | `desktop-bridge.ts` 的 `DesktopFileOp` 增加 `readBinary / writeBinary / fsRename / fsTrash / fsReadBinary / fsWriteBinary`；桌面主进程按 `job.op` 泛化分发，无需再改 |
| 服务端二进制封装 | 已完成 | `project-files.ts`：`readProjectBinary / writeProjectBinary`（绑定设备走桥，未绑定直读本机）、`readMachineBinary / writeMachineBinary / renameMachineEntry / trashMachineEntry` |
| `office.*` 三来源解析 | 已完成 | `routes/tools.ts`：`resolveOfficeFile` 按 `fileId` → 云；绝对 `path` → 本机；本地项目相对 `path` → 项目目录（找不到回落云空间） |
| 写回分派 | 已完成 | `saveOfficeBuffer`：云走 `editUserWorkspaceFile`（含版本快照与审计），本地走原子覆盖并回传 mtime 当版本号；20 处保存点全部切换 |
| `office.*` 在本地项目空间可用 | 已完成 | `toolAllowedInSpace` 放开 `office.*` 到 `local`，这是原先真正的卡点 |
| `office.versions` 本地降级 | 已完成 | 本地文件返回 `supported:false` + 提示，不硬查云版本表 |
| `office.export` 本地限制 | 明确报错 | PDF 转换依赖 OnlyOffice，本地文件先提示“先传云空间再导出” |
| `fs.trash` 工具 | 已完成 | 新工具注册 + 执行分派，删除进回收站而非永久删除；`rename` 由既有 `fs.move` 覆盖，不重复造工具 |
| 测试 | 已完成 | `packages/server/test/office-local-file.test.ts`（5 例：本地读改、只读拒写、versions 降级、缺文件提示、无设备提示）；office 全量 84 例通过；真机探针 `.eab-dev/probe-doc-io.mjs` |

**未做（下一轮）**：M3 的 UI、M4 四步（文件清单 / 产物来源 / 变更视图并入「改动」/ 预览定位）已全部落地（见 §5.103 / §5.104 / §5.105 / §5.107 / §5.108）；M5 独立文件浏览器未开工；M6 三档已能真拦（`project.write / project.edit` 补了 `risk:'write'`，见 S1 记录 §5.106）。台账的 `before_hash / after_hash` 已建列留空，等桌面端下一版回传写前写后指纹。`task.rollback` 服务端已在 §5.7 落地，`office.create` 已在 §5.3 落地，`EAB.md` 注入与 `fs.stat` 已在 §5.4 落地。

**用法口径（写进工具描述，模型可见）**：同一个 `path` 参数承载三种语义——云空间相对路径、当前本地项目的相对路径、本机绝对路径（如 `D:\资料\周报.docx`）。不新增 `absPath`，避免改 12 个工具的 schema。

### 5.1 P0 收尾：变更集撤回与批量两段式（2026-12-07）

P0 剩余两项落地：写盘留快照可撤回、批量整理先预演后落盘。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 变更集（撤回快照） | 已完成 | `local-files.mjs`：`<indexDir>/changes/<opId>/manifest.json` + `N-<原名>` 备份；`CHANGE_KEEP_MAX=200` 按 mtime 只留最近 200 批 |
| 单次撤回 | 已完成 | `undoChangeSet` 逆序还原，逐条独立 try/catch，返回 `restored / failed / alreadyUndone`；同一批只能撤一次（manifest 记 `undoneAt`），重复调用直接回 `alreadyUndone` |
| 撤回覆盖范围 | 已完成 | `write / edit / delete / writeBinary / writeMachineBinary / fsMove / fsRename / fsTrash` 全部挂记录；`write` 类备份原文件，目标原先不存在则撤回时删除 |
| 备份失败时的取舍 | 已定 | 备份失败直接报错，不落盘——“宁可没有撤回，也不能撤回出半个文件” |
| `fs.undo` 工具 | 已完成 | `routes/tools.ts` 注册 + 执行分派：取在线设备 → `undoDesktopChange`；`opId` 就是写入结果里的 `undoId` |
| `fs.batch` 两段式 | 已完成 | `action=plan` 只列清单（`items[{ok,from,to,action|reason}]`、`conflicts`、`wrote:false`），返回 `planId`；`action=apply` 校验 `planId` 后落盘；`action=rollback` 按 `undoId` 整批回滚 |
| 预演令牌 | 已完成 | 内存 `Map`，10 分钟 TTL，绑 `companyId + userId`，一次性消费（apply 后即删）；过期/越权/重放都明确报错 |
| 预演冲突检测 | 已完成 | 目标重复（“和第 N 条写到同一个目标”）、源重复（“和第 N 条动的是同一个文件”）、目标已存在、目录移进自己子目录、系统目录/敏感路径 |
| 整批原子性 | 已完成 | 任一条失败即 `undoChangeSet` 回滚已执行部分，报“第 N 条失败：…；已回滚 M 条”；整批共用一个 `opId`，一次撤回全还原 |
| 撤回编号统一回传 | 已完成 | `executeTool` 收口处统一给 `wrote:true && operationId` 的结果补 `undoId/undoable`（不必改 20 处 office 结果对象）；云空间文件标 `undoable:false` 并提示用 `office.versions` 的 restore |
| 测试 | 已完成 | `packages/server/test/fs-batch-undo.test.ts`（7 例）；真机探针 `.eab-dev/probe-batch-undo.mjs`（17 项全通，含重复撤回、冲突预演、中途失败自动回滚、系统目录拦截、无索引目录不谎称可撤回） |

**边界（如实交代）**：

- 云空间文件的写入有版本快照但没有桌面快照，`fs.undo` 不接管，回滚走 `office.versions` 的 restore，结果里已标 `undoable:false`。
- 本地项目未绑定电脑（`space.kind==='local' && !space.deviceId`）时直接读写服务端磁盘，没有快照，`undoable` 为 `false` 并给出原因。
- 预演令牌只存内存：服务重启后旧 `planId` 全部失效，需重新预演（这是刻意的，磁盘可能已变）。
- 聊天页「本轮改动」面板目前只重建展示，没有单条撤回按钮；撤回靠对话里说“把刚才那次改回来”走 `fs.undo`。前端入口单独排期，避免与并行中的 `chat.js` 改动冲突。

**新增验收口径**：批量整理必须先 `plan` 再 `apply`，冲突清单要先报给用户；口语里的“撤回/恢复原样”映射到 `fs.undo`（单次）或 `fs.batch action=rollback`（整批）。


### 5.2 面板单条撤回（2026-12-07 落地）

§5.1 那条边界（“面板没有单条撤回按钮”）已经补上：右栏「本轮改动」每个文件右侧有「撤回」，按文件把本轮全部 `undoId` 逆序撤回；接口是 `POST /api/chat/files/undo`，不走 `/api/tools/:id/invoke`（后者固化云空间且不传设备）。云空间文件只留一行灰字指向历史版本，不做可点入口；不做「全部撤回」；不弹二次确认。

细节与验证见 `docs/EAB-本轮改动-单条撤回-设计-2026-12-07.md` §9 与验收记录 §5.94。真机（桌面端在线 + 本机 docx）端到端仍待跑。

### 5.3 `office.create`：从零新建 docx / xlsx（2026-12-07 落地）

§5 里“未做（下一轮）”的第一项补上：不再让模型手写 OOXML，也不再只靠 `xlsx-create` 的 CSV 转换。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| Markdown → docx | 已完成 | 新增 `packages/server/src/docx-create.ts`：`#/##/###` 标题、段落、`-` 列表、`1.` 有序、`|` 表格（首行表头加粗填底）、`**加粗**`、`>` 引用；A4 页面、宋体/Calibri 默认字体、标题带大纲级别 |
| 表格数据 → xlsx | 复用 | `xlsx-create.ts` 的 `buildXlsx`；`sheets` 传多工作表，或 `content` 里的 Markdown 表格自动识别 |
| 工具与分派 | 已完成 | `routes/tools.ts`：`office.create` 声明 + `parseCreateSheets` 解析；绝对路径走 `writeMachineBinary`，本地项目相对路径走 `writeProjectBinary`，整次写入共用一个 `op_` 编号 |
| 覆盖保护 | 已定 | 目标已存在默认拒绝（`EC.CONFLICT` + 提示传 `overwrite=true`）；覆盖会留撤回快照，右栏撤回 / `fs.undo` 能还原 |
| 能力路由 | 已完成 | `capability-route.ts`：`做/新建/写一份 + 文档|表格|周报|台账|…`、`整理成 docx`、`生成 xlsx` 这类说法会直接带出 `office.create` |
| 测试 | 已完成 | `packages/server/test/office-create.test.ts` 7 例全绿 |

**真实引擎校验（不是只看测试）**：本机 WPS 的 Word/Excel 引擎打开真机产物——docx 22 段、1 张表、表头「事项/负责人/状态」与单元格「完成」都读得出；xlsx 工作表名「巡检台账」、`UsedRange` 3×3、`A2=2026-10-01`、`C3=整改`。没有“文件损坏需修复”的提示。

**边界（如实交代）**：

- **pptx 暂不支持新建**：需要母版、版式、占位符一整套部件，做半套只会让 PowerPoint 提示修复。工具里明确报“只能新建 docx 和 xlsx”，不生成半个文件。
- **云空间里的新建暂不支持**：云空间要按项目前缀、配额、版本快照走 `workspace.*`，另排；工具会明确提示“给本机绝对路径，或在本地项目里用相对路径”。
- 列表用字面量「•」+ 缩进，不带 `numbering.xml`：numbering 部件写错一个字段 Word 就要求修复，字面量在 Word / WPS / OnlyOffice 里都稳。
- 本地项目未绑定电脑时写入服务端磁盘，没有撤回快照（`undoable:false`），与 §5.1 的既有口径一致。

**验收口径**：`做一份十月周报，放到 D:\资料\十月周报.docx`、`建个巡检台账表格` 这两类说法能一步到位；已存在同名文件时必须先问再 `overwrite=true`。

### 5.4 `fs.stat` 文件体检与 `EAB.md` 项目指令（2026-12-07 落地）

Codex 靠 `AGENTS.md` 让规矩跟着仓库走，WorkBuddy 靠文件体检避免“盲写”。这一轮把两者补齐：动手前能先问一句“这文件多大、谁占着”，模型能读到项目根里写好的规矩。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 文件体检 | 已完成 | 桌面端 `local-files.mjs` 新增 `describeStat`（path/name/type/size/updatedAt/createdAt/locked）与 `statProjectEntry`；`statMachinePath` 改走同一函数，两处字段口径一致（原先桌面端早有 `fsStat`，只是服务端没封装） |
| 占用探测 | 已完成 | `isPathLocked`：以 `r+` 抢一次句柄，`EPERM/EBUSY/EACCES` 才算被占；只用于体检，真正写回仍靠 `writeProjectBinary` 自己的报错兜底 |
| 桥接作业类型 | 已完成 | `desktop-bridge.ts` 的 `DesktopFileOp` 增加 `'stat'`（机器级沿用已有的 `fsStat`） |
| 服务端封装 | 已完成 | `project-files.ts`：`EntryStat`、`statProjectEntry`（绑定设备走桥、否则直读本机、敏感路径拒）、`statMachineEntry`（必须经桥，20 s 超时） |
| `fs.stat` 工具 | 已完成 | `routes/tools.ts` 注册 + 分派；出口把毫秒时间戳换成 ISO（模型读得懂），`wrote:false`；云空间相对路径明确拒绝并给出替代做法 |
| 项目指令文件 | 已完成 | 新增 `packages/server/src/project-instructions.ts`：读项目根 `EAB.md`（兜底 `.eab/instructions.md`），截 8000 字，与项目档案里的要求合并为「[项目档案] + [项目根 EAB.md]」 |
| 注入点 | 已完成 | `routes/chat.ts` 组装 `space` 后按 `kind==='local'` 覆盖 `space.instructions`，最终进 `projectInstructions`；会话详情卡片仍用数据库原值，不把整份 EAB.md 灌进 UI |
| 测试 | 已完成 | `packages/server/test/fs-stat-and-instructions.test.ts` 8 例全绿；相关回归 126 例全绿；`pnpm typecheck` 通过 |

**边界（如实交代）**：

- **项目级 `stat` op 需要新版桌面客户端**：绑定电脑的项目走后端桥的新 op `'stat'`，本机装的是上一版客户端，这条链路要等客户端覆盖安装后才能真机跑；`deviceId:null` 的服务端本地项目不受影响（探针已跑通）。
- **机器级（项目外绝对路径）未在真机跑**：`fs.stat` 的绝对路径分支要求桌面客户端在线，而 devAuth 身份下 `/api/desktop/devices` 为空，只能靠单测覆盖分支逻辑。
- **`locked` 是体检不是锁**：探测完立刻释放句柄，两次调用之间文件可能被别的程序打开，写回失败仍以真实报错为准。
- **只认项目根的一个文件**：不做多级目录递归找 `EAB.md`，避免同一项目里出现两套互相打架的规矩；读不到按“没有”处理，不打断对话。

**验收口径**：`先看看 D:\资料\十月周报.docx 是不是被 Word 占着` 走 `fs.stat`；项目根放一份 `EAB.md` 写清产出目录与格式要求，之后的对话不用重复交代。


### 5.5 `fs.list` / `fs.read`：本机“看得见、读得动”（2026-12-07 落地）

§5 之前的工具面里有 search / mkdir / copy / move / trash / stat / undo / batch，唯独缺两件最基础的事：**列一个文件夹里有什么**、**读一个文本文件的内容**。模型面对「D:\下载 里有什么」「这个日志报什么错」只能靠 `fs.search` 猜关键词，或者反过来让用户自己看。这一轮补齐，都是只读工具，不落盘。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 列本机目录 | 已完成 | `local-files.mjs` 新增 `listMachineDir(path,{limit})`：目录在前、按 zh-CN 名称排序、带 `size/updatedAt`；上限 500 条，超了回 `truncated:true` 与 `total` |
| 敏感文件不列 | 已完成 | 复用 `isSensitivePath`，`.env`、密钥这类默认不出现在条目里，只回 `hiddenSensitive` 计数——不静默吞掉，也不把文件名吐给模型 |
| 读本机文本 | 已完成 | 新增 `readMachineText(path,{offsetBytes,maxBytes})`：默认读前 256 KB、上限 512 KB，回 `encoding / readBytes / truncated / nextOffsetBytes`，可续读 |
| 编码识别 | 已完成 | 先按严格 UTF-8 解，失败回落 GBK（中文 Windows 记事本默认就是 GBK），都不行才标 `utf-8-lossy`；截断落在半个多字节字符上会去掉尾巴，不吐乱码 |
| 二进制拦截 | 已完成 | 前 8 KB 出现 `0x00` 直接判二进制并给出替代做法（docx/xlsx 走 `office.*`，图片/PDF 走预览，压缩包先解压） |
| 桥接作业类型 | 已完成 | `desktop-bridge.ts` 的 `DesktopFileOp` 增加 `'fsList' / 'fsReadText'`；桌面主进程 `execute(job)` 已按 `job.op` 泛化分发，真机探针直接调 `execute` 验证 |
| 服务端封装 | 已完成 | `project-files.ts`：`MachineDirListing / MachineTextRead` 类型 + `listMachineDirEntries`（20 s 超时）/ `readMachineTextFile`（30 s 超时），必须经桥 |
| 工具与分派 | 已完成 | `routes/tools.ts` 注册 `fs.list`（read 并发、`wrote:false`，`updatedAt` 换 ISO）与 `fs.read`；相对路径在本地项目空间内走既有的 `listProjectEntries / readProjectText`，云空间相对路径明确拒绝并指路 |
| 工具发现 | 已完成 | `TOOL_SEARCH_ALIASES` 为 `fs.list / fs.read / fs.search / fs.stat / fs.batch` 补了口语别名（“看看文件夹里有什么”“读一下这个日志”），`tool.search` 能命中 |
| 对话呈现 | 已完成 | `chat.ts` 新增 `summarizeFsBrowseToolResult`：列表回「列出 X｜N 个文件 · M 个文件夹（另有 K 个敏感文件未列出）」，读取回「读取 X｜大小（本次窗口）· 编码」；`fs.read` 另给 `files/read` 视图，右栏能点开预览 |
| 测试 | 已完成 | `packages/server/test/fs-list-read.test.ts` 13 例全绿（目录排序、敏感计数、limit 截断、文件当目录、项目相对路径、云空间拒绝、无设备 CONFLICT、UTF-8/GBK、窗口续读、二进制拒绝）；相邻 fs 测试回归 28 例全绿；`tsc --noEmit` 干净 |

**真机验证（Windows / D 盘）**：`.eab-dev/probe-fs-list-read.mjs` 直接跑真实实现，12 项行为全部符合预期——中文目录名排序、GBK 文件解出「你好」、5000 B 文件按 1024 B 窗口续读、`bin.dat` 被拒、`C:\Windows` 被 `assertMachinePath` 拦、`.env` 只计数；再经 `DesktopLocalProjects.execute({op:'fsList'})` 走一遍真实分发口，错误形状是 `{ok:false,error:{status,message,hint}}`，与桥接约定一致。

**边界（如实交代）**：

- **机器级路径仍需桌面客户端在线**：`/api/tools/fs.list/invoke` 这类直连 API 在 devAuth 下拿不到在线设备，本轮的真机证据来自「直接调桌面端模块 + 单测走真实实现」，不是整链路 HTTP 往返。
- **列目录只列一层**：不做递归（避免一次吐几千条）；要递归找文件用 `fs.search`。
- **读文件是字节窗口不是行区间**：与 `workspace.read / project.read` 的行模式不同，`fs.read` 适合日志、csv 这类“先看头部再决定”，按行精读仍走项目读工具。
- **不跟着符号链接跑**：目录列表跳过 symlink，防止顺着链接列出系统目录。

**验收口径**：`看看 D:\下载 里有什么` 走 `fs.list`；`读一下 D:\日志\app.log 开头` 走 `fs.read`，超了就按 `nextOffsetBytes` 续读；要改文件内容仍然走 `fs.write / fs.edit`，这两个工具只读不写。

### 5.6 压缩与解压（2026-12-07，`fs.archive` / `fs.unpack`）

- 能力：`fs.archive` 把一个文件或整个文件夹压成 `.zip / .tar / .tar.gz`；`fs.unpack` 解到指定目录（默认同名目录，已存在则合并）。两者都留 `op_<ulid>` 变更集，可用 `fs.undo` 撤回。
- 依赖：只用 Windows 自带的 `System32\tar.exe`（bsdtar），不要求装 7-Zip；7z / rar 明确拒绝并提示先转 zip。
- 安全：解压前 `tar -t` 逐条校验，绝对路径 / 盘符 / `..` 一律整包拒绝且不建目标目录；压缩包不许放进被打包的目录；目标已存在默认不覆盖。
- 撤回：解压出来的新文件按条目登记为 `write`，撤回即删；同名被覆盖的先备份再还原；条目超过 2000 条不留快照，返回 `undoable:false` 并在工具行说明。
- 踩坑：bsdtar 列目录输出的是 GBK 字节，必须按原始 buffer 收再解码，否则撤回路径全对不上（详见验收记录 §5.101.2）。

### 5.7 任务改动台账与 `task.rollback`（2026-12-07，M3 服务端）

- 数据：迁移 `0130_work_task_changes.sql` 建 `work_task_changes`（`task_id` / `run_id` / `session_id` / `device_id` / `tool_id` / `op_id` / `origin` / `kind` / `path` / `summary` / `status` / `undone_at` / `note`），`(task_id, op_id)` 唯一，重复登记幂等。
- 记录点：`chat.ts` 工具循环里凡是结果带 `undoId` 且本轮属于某个工作任务，就记一条；路径是盘符/UNC 记 `machine`，否则 `project`。台账写失败不影响工具本身。
- 工具：`task.rollback`（“撤回这个任务改过的文件”）——给 `opId` 只撤一条，不给就把 `active` 全撤；按 `change.deviceId` 找设备，离线记 `failed`，快照被清理记 `expired`，都如实报原因。
- 关键修复：`project.write / project.edit / project.delete` 以前不传 opId、也不回 `undoId`，桌面端虽存了快照但编号丢了（面板没撤回按钮、台账也无从记）；现在三个分支统一生成 `op_<ulid>` 并在结果里回 `undoId / undoable`，项目没绑电脑时明确 `undoable:false`。
- 已撤过的改动不再回“没有待撤回的文件改动”，改口“N 条已经撤回过”，避免模型误报“没找到改动”。
- 覆盖范围：只覆盖工具循环里有 opId 的写入；脚本（`project.exec`）和终端命令改的文件不在台账内。
- UI 已接（2026-12-07，见验收记录 §5.103）：任务详情新增「改动」页签，`GET /api/work-tasks/:id` 顺带回 `changes`（`status:'all'`、上限 100），列表最新在上、相对路径一行、右侧「撤回」细边按钮；撤过变灰留原位，不删行、不做整任务一键撤回、不弹二次确认。

### 5.8 任务详情「文件」页签（2026-12-07，M4 第一步）

- 接口：`GET /api/work-tasks/:id/files?limit=200`，单独请求、只在打开页签时拉；返回 `{files,total,truncated}`。
- 合并口径：读/看目录来自 `agent_steps`（本会话 + 任务开始之后，只认带 `path` 的只读工具），写/删来自 `work_task_changes` 台账；同一路径按「反斜杠归一 + 小写」合并，`access` 取删 > 写 > 读。
- 界面：页签顺序 事件 / 文件 / 改动 / 产物 / 验收；每行「读/写/删/目录」标记 + 路径 + 「写入 · 读过 · 时间」+ 打开。目录行不可点。
- 打开分流：项目内走 `eab:task-open-local`（桌面端按扩展名分流，网页端服务端只读预览）；本机绝对路径走新事件 `eab:task-open-abs`（`previewFilePath` → 打开所在位置 → 复制路径）。
- 覆盖边界：`fileId` 云空间操作、`project.exec` 脚本、终端命令产生的文件不在清单里；台账路径为空直接跳过。
- M4 后续顺序（已按用户确认调整）：②产物补来源与可预览字段 → ③变更视图并入「改动」页签，不另造第二个列表 → ④预览面板只补「从文件行点进来能定位」；之后 M6 审批三档，M5 独立文件浏览器放最后。

### 5.9 回读质检 `office.check`（2026-12-08，G10 收口）

缺口 G10「文档生成后无回读质检」→「看起来对但打开是坏的」。落地口径：只做能自动判定的检查，猜不了排版美观，也不替用户改文件。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 检查内核 | 已完成 | `packages/server/src/office-check.ts`：`checkOfficeDocument(buffer, ext)` → `{kind, verdict: ok/warn/broken, issueCount, issues[], facts}`，issues 上限 40 |
| docx | 已完成 | 包坏 / 无 `word/document.xml` → broken；标题层级跳跃、空标题、≥2 标题无 TOC 域、无 PAGE/NUMPAGES 域（含 `word/footer*.xml`）、表格各行 `w:tc` 数不一致 → warn |
| xlsx | 已完成 | 工作表重名 / 名超 31 字 / 含 `[ ] : * ? / \` → broken；空工作表、公式引用不存在工作表 → warn/broken；公式无缓存 `<v>` → warn |
| pptx | 已完成 | 形状 `a:off+a:ext` 超出 `p:sldSz`（容差 10000 EMU）、无 `<p:sp` 的空页 → warn |
| 工具注册 | 已完成 | `routes/tools.ts`：`office.check`（「回读体检 Office 文档」），`AGENT_TOOL_INVOKE`、`dangerous:false`，入参 `fileId`/`path`，非 docx/xlsx/pptx 报 `EAB_VALIDATION` 并 hint；关键词索引补中英文说法 |
| 测试 | 已完成 | `packages/server/test/office-check.test.ts` 12 例；office 相关 5 个测试集 26 例全绿；`tsc --noEmit` 干净 |
| 真实样本 | 已完成 | `闸机运维周报.docx` → warn（`docx.no_toc` + `docx.no_page_field`）；`隐患台账.xlsx` → ok；`汇报.pptx` → ok（3 页 / 0 越界 / 0 空页） |
| 端到端 | 已完成 | 会话内模型调用成功并原样回出两条 code；裸 HTTP `POST /api/tools/office.check/invoke` 无对话上下文，绝对路径被 409 `EAB_CONFLICT` 拦、相对路径落云空间报「没找到」——这条限制是既有的，不是新缺陷 |

边界：只读不自动修；PDF 与 `.doc/.xls/.ppt` 不认；warn ≠ 坏（无页码/无目录只在多页打印时有影响），broken 才等于「打开就是坏的」；字体缺失、配色、图片压字这类需要渲染才能发现的问题交给 OnlyOffice/PDF 预览，不进检查器。验收记录见 S1 记录 §5.120。

### 5.10 内置模板库与 docx 页码/目录（2026-12-08）

模板库不落文件、不做模板管理界面：模板是服务端的一组结构定义，`office.create` 传 `template` 就用，成品仍走既有的 Markdown / 二维表生成器。

| 能力 | 状态 | 落地位置 |
| --- | --- | --- |
| 模板注册表 | 已完成 | `packages/server/src/office-template.ts`：`weekly` 周报、`minutes` 会议纪要、`report` 工作汇报、`ledger` 隐患台账(xlsx)、`checklist` 任务清单(xlsx)，含 `{{title}}` / `{{author}}` / `{{date}}` / `{{period}}` / `{{place}}` / `{{host}}` / `{{attendees}}` |
| 模板匹配 | 已完成 | `findOfficeTemplate`：id、中文名、关键词与「帮我写个周报」这类模糊说法都能命中；`renderOfficeTemplate` 负责变量替换，未填变量留空不留占位符 |
| 工具接入 | 已完成 | `office.create` 新增 `template` / `variables`；模板类型与扩展名不一致、模板 id 不存在都明确 `EAB_VALIDATION` 并给可用清单；关键词索引补「写周报 / 套模板 / 模板库」 |
| docx 页码 | 已完成 | `docx-create.ts` `pageNumbers`：`word/footer1.xml`（PAGE + NUMPAGES）+ `sectPr` 的 `footerReference`；`office.create` 新建 docx 默认开启 |
| docx 目录 | 已完成 | `docx-create.ts` `toc`：第一标题后插 TOC 域 + `word/settings.xml` 的 `updateFields`；周报与工作汇报默认开启 |
| 与 G10 的关系 | 已闭环 | 新建文档不再默认缺页码/缺目录，`office.check` 对模板产物直接判 ok（facts 里 hasToc / hasPageField 均 true） |
| bug 修复 | 已完成 | `office-content.ts` `matchingClose` 把 `<w:p/>`（表格后空段落）当容器，导致「表格后多段」被并成一段（真机预览发现「三、下周计划1.2.」）；新增 `isSelfClosingAt` 后恢复正确分段 |
| 测试 | 已完成 | `packages/server/test/office-template.test.ts` 10 例；office 13 个测试集 121 例全绿；`tsc --noEmit` 干净 |

边界：模板只解决「骨架 + 页码 + 目录」，内容仍要填；pptx 模板还没做（缺母版与版式）；自定义模板已支持（目录扫描，见 §5.12）；`toc` 的目录条目要 Word/WPS 更新域后才出现，缓存行只写一句提示，不做假条目。

### 5.11 文件工作区：从独立窗口到工作台标签，再到网页端可编辑（2026-12-08）

对齐 WorkBuddy 的这一步，核心是「文件不是另一个窗口，而是当前界面的一个页签」，然后把同一份工作空间延伸到网页端。

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 文件浏览器落位 | 已完成 | 主窗口右侧工作台标签（标题「<项目> · 文件」、文档图标），不再弹独立 BrowserWindow |
| 标签归属 | 已完成 | **跟对话走**：切走对话标签消失、切回恢复；同一项目在不同对话各一条（`dp_fb_<project>__<session>`／`workspace_<project>_<session>`）。桌面端由主进程按会话过滤 + `hideAllViews()`，网页端靠内存记忆 `workspaceTabStash` 收起与放回 |
| 浏览器零件隐藏 | 已完成 | 文件工作区页隐藏地址栏、状态条、上下文条；`chat.css` 补 `[hidden]` 的 `display:none` 兜底（否则被 class 的 `display:flex` 压过） |
| 打开工作空间入口 | 已完成 | 侧栏「更多」→「打开工作空间」；新标签页快捷卡里「打开云空间」下方同一项。两处共用 `syncSideWorkspaceEntry()` 的同一判据，只在带项目的任务会话可用 |
| 网页端只读页 | 已完成 | `/workspace`，目录树 + 文本/Markdown/图片/Office/PDF 预览，`as`/`company` 透传鉴权；设备离线时徽标与提示降级 |
| 网页端文本编辑 | 已完成 | 纯文本可「编辑 → 保存」，走 `PUT /api/local-projects/:id/file`（带 `baseUpdatedAt`）；409 给「重新加载 / 覆盖保存」；`read_only` 项目与离线设备不给编辑 |
| 网页端文件管理 | 已完成 | 树头三枚图标（新建文件 / 新建文件夹 / 刷新）+ 行尾「⋯」出「重命名 / 删除」；`POST /mkdir`、`POST /rename`、`DELETE /file` 三条路由配桌面桥 op `mkdir` / `rename`；改名默认不覆盖同名，删除文件与文件夹都能删（文件夹整棵删） |
| 桌面端文件管理 | 已完成 | 与网页端同一套交互（树头新建 / 行内改名 / 「⋯」删除），桥 `mkdir` / `rename` / `remove`，删除走应用内确认卡；目录改名时标签路径与展开集一并换新路径；删文件夹会把整棵树挪进变更集，仍可撤回一次 |
| 文件夹删除（双端） | 已完成 | `DELETE /file` 现在也接目录：桌面端同盘时把整棵树 rename 进本次变更集（零拷贝、可撤回），跨盘才真删并如实说撤不回；服务端本机项目（未绑设备）直接递归删、无快照；返回 `type` 与 `files`（里面多少个文件），提示条回「已删除文件夹 X（N 个文件）」 |
| 移动（双端） | 已完成 | 行尾「⋯」→「移动到…」进入拾取态：树头变成「移到项目根目录」，可落脚的文件夹亮起、源条目压暗、其余行弱化；点目标即落盘，Esc 或点非目标取消。接口 `POST /api/local-projects/:id/move`（`{ path, to }`，空 `to` = 项目根），桌面桥 op `move`。名字不变、默认不覆盖（撞名 409）、不许搬进自己或自己的子目录（400）、原地不动回 `unchanged`。桌面端同盘 rename 进变更集可撤回一次；跨盘复制后删原件、这次不给撤回（`crossDisk: true`）。移动后标签路径、脏标记、编辑集合、展开集与分层缓存一起换到新路径，网页端预览标题也跟随 |
| 网页端落位 | 已完成 | 不开新浏览器窗口：网页端也在右栏开「<项目> · 文件」标签，里面 iframe 载 `/workspace?embed=1`（该内置浏览器里 `window.open` 只出空壳 tab）。离开标签清 `src`，同一对话内再点只激活不重开 |
| 二进制通道 | 已完成 | 新增 `GET /api/local-projects/:id/raw`（12 MB 上限、`no-store`、`nosniff`），图片预览用 |
| AI 栏 | 已完成 | 340px 面板、46px 头、空态建议胶囊、完整 Markdown 排版、三点思考态、圆角输入卡 + 圆形发送钮 |

边界：网页端这一版文本可改可存、目录树能新建/改名/删文件或整个文件夹/移动（冲突与撞名都先停下让人自己选）；文件夹是整棵删，桌面端同盘时原件挪进变更集可撤回一次，跨盘则只能真删并提前说明；移动用「点目标文件夹」而不是拖拽——桌面端文件行的拖出手势已经归主进程原生拖拽（拖到桌面/微信就是真文件），HTML5 内部拖放会和它抢同一个手势；离线时只提示「可能已离线」，不展示最后快照；旧版 `.doc/.xls/.ppt` 在网页端直接引导到桌面端；`/preview/*`（本地 html 预览）仍限服务端本机，跨端不可见。标签归属已按用户拍板改成「跟对话走」，见上表；文件类标签一律不落盘，刷新后不恢复。

补记（同日）：右栏「+」原来每点一次就多一个空「新标签页」，现在先复用已存在的空草稿标签，且本地快照里的空草稿只保留一条、恢复也只补一条（`?v=20261208ws24`）。桌面端的 `file-browser.html` 当天也接上了同一套新建 / 改名 / 删除（桥 op `mkdir` / `rename` / `remove`，删除用应用内确认卡）；这批改动要等下一次出包才进安装版。

补记二（同日）：整目录移动补齐，双端同一条交互——「⋯」→「移动到…」进拾取态，点文件夹或树头落盘，Esc 取消。真机验证在项目 `cs` 上跑通：文件移到子目录（磁盘 `_移动测试/目标/a.md`、状态栏「已移动 a.md 到 _移动测试/目标」）、文件夹带子项换层、移到项目根、Esc 回退；网页端同样的路径，且打开着的文件标题跟着新相对路径走。安装版（2026.12.08 包）里的 `local-files.mjs` 还是移动之前的版本，所以桥会回「不支持的文件操作：move」——**这批改动要等下一次出包才进安装版**。

补记三（同日）：压缩/解压不再调外部 `tar.exe`（英文系统代码页 1252 会把中文名打成 `?`，CI 的 windows runner 就死在这），改走纯 Node 的 `archive-codec.mjs`（zip 自拼 header/中央目录/EOCD，tar 走 ustar 头并解析 pax 扩展头）；离线时不再只提示，改为按「项目 + 目录路径」展示最后一次成功列目录的条目快照（只读、不存内容），口径见 §5.131；文件视图离屏驻留定为「最多 2 份，回收前先问页面有没有未保存改动」；模型侧补 `project.move`（可撤回、跨盘不给 undo）。同一轮还补了只读项目的写入口收口与网页端 6 处原生 `confirm` 的应用内确认卡。

### 5.12 用户自定义模板目录（2026-12-08）

模板库原来是写死在 `office-template.ts` 里的五个常量，用户想加一份「公司自己的周报」只能改代码。这一轮把模板变成**目录里的 Markdown 文件**：丢进目录即可用，改文件即刻生效（按 `文件名 + mtime` 缓存，不重启服务端）。

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 目录位置 | 已完成 | `officeTemplatesDir()`：`EAB_TEMPLATE_DIR` 显式指定 → `EAB_HOME/templates` → 源码部署 `.eab-dev/templates`；桌面端装完就是用户数据目录下的 `templates` |
| 文件格式 | 已完成 | 头部 `---` 之间只认 `key: value`（`id` / `name` / `kind` / `keywords` / `toc` / `sheet` / `variables` / `summary`），不引 yaml 库；正文就是原来那一套 Markdown（xlsx 必须是 Markdown 表格） |
| docx | 已完成 | 变量填 `{{key}}`，`toc: true` 插目录域；页脚页码一律带，成品直接能过 `office.check` |
| xlsx | 已完成 | `sheet` 指定工作表名（默认用 `name`），正文按 `tablesFromMarkdown` 转二维表；没有表格的模板整份不加载，宁可不出现也不出空表 |
| 识别 | 已完成 | `listOfficeTemplates` / `findOfficeTemplate` / `renderOfficeTemplate` / `describeOfficeTemplates` 全部合并自定义模板，工具描述里带「自定义」标记；名字、关键词、「帮我写个月度总结」这类模糊说法都能命中 |
| 冲突与容错 | 已完成 | 与内置同 id 的自定义模板忽略（防止把「周报」入口改坏）；自定义之间同 id 先到先得；空正文、缺文件、读失败一律跳过，不抛错 |
| 报错引导 | 已完成 | `office.create` 报「没有这个模板」时，提示里直接给模板目录路径与头部写法 |
| 测试 | 已完成 | `packages/server/test/office-template.test.ts` 加 6 例（目录解析、docx 变量、xlsx 表格、坏模板跳过、自定义模板真落盘 docx 并 `check` 判 ok），该文件 16 例全绿；`pnpm typecheck` 干净 |

真机实证（`.eab-dev/templates/月报模板.md` → `office.create template=月报`）：生成 `月报.docx` 3,406 字节，正文依次为「十一月月报 / 统计周期：2026年12月8日 · 何工 / 一、本月完成 / …」，`word/footer1.xml` 存在（页码域），工具清单显示「月报(monthly, docx, 自定义)」。

边界：模板目录只扫 `.md`（不认 `.docx` 母版，pptx 还没有）；没有模板管理界面，改模板就是改文件；自定义模板不参与「与扩展名不匹配」以外的校验（比如表格列数不做业务约束）。

### 5.13 资料库检索联动：云空间自动取材 + 出处可点（2026-12-08）

「资料库」在 EAB 里就是用户自己的云空间文件树。此前对话里问「我们空间里那份台账写了什么」，模型只能先 `workspace.list` 再逐个 `workspace.read`，慢、还容易猜错路径；知识库（`kb.search`）又只覆盖公司制度类文档。这一轮补上**服务端自动检索 + 提示词注入 + 来源面板可点开**三件事。

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 检索内核 | 已完成 | 新增 `packages/server/src/space-retrieval.ts`：切词 → 云空间全文/文件名检索（复用 `searchWorkspaceText`，每词 3 秒、`maxResults 6`、扫盘上限 60 条命中）→ 按文件累加得分（正文 1 分/次、文件名额外 2 分、≥4 字的词权重 1.5）→ 取前 4 个文件 |
| 切词口径 | 已完成 | 中文按「标点 → 停用词」两级切，再削掉首尾虚字（`的/了/写/份/里…`），中文 ≥2 字、英文 ≥3 字、去重后最多 6 个；`云空间里的闸机台账写了什么` → `云空间 / 闸机台账` |
| 触发条件 | 已完成 | 命中资料类词（资料/文件/文档/表格/台账/合同/报告/纪要/清单/记录/云空间…）且切出词；「帮我写/生成/润色/套模板」这类写任务默认不触发，除非同时点名「有没有 / 在哪 / 上次 / 云空间」 |
| 片段质量 | 已完成 | 摘要优先取正文行而不是 `#` 标题；命中行是标题时顺延到其后第一条正文行，行号一并订正，保证「路径 + 第 N 行 + 片段」三者对得上 |
| 噪声过滤 | 已完成（真机复验后补） | ①只被一个很短的通用词（如「出处」「数字」）命中的文件不入选——入选需要文件名命中、或 ≥2 个检索词命中、或单命中词 ≥4 字；②`_versions/`、`.eab/`、`trash/` 以及路径中间的版本目录整段跳过，避免同一份文件的旧版本把正文重复一遍 |
| 出处解析 | 已完成 | 按 `rel_path` 查 `workspace_files` 取 `fileId` 与 `updated_at`；库里查不到（例如只在磁盘上的文件）则 `fileId` 为空，前端不给「点开」入口，不假装能跳 |
| 提示词注入 | 已完成 | `compileSystemPrompt` 新增 `spaceHits`，`spaceDocsBlock()` 生成「资料库命中」块：每条 `路径 第 N 行：片段`，要求正文用 `[资料1]` 标注、不够就说「这份资料里没写」、要更多再 `workspace.read` |
| 引用面板 | 已完成 | `KbCitationMeta` 增加 `space: { fileId, path, line }`；`answerCitations` 合并知识库与资料库命中（切片去重、最多 8 条、编号连续） |
| 前端可点 | 已完成 | `chat.js` 的 `kbSourcePanelHtml`：带 `space.fileId` 的来源渲染成按钮，meta 显示「云空间 · 第 N 行」，hover 出「打开」；点击调 `openWorkspaceFile(fileId, { line })` 在右栏打开预览。样式沿用来源面板（`#f2f5f3` 悬停底、无 outline） |
| 边界 | 已完成 | 检索根固定为当前用户自己的云空间（`userScopeDir`），不越权看别人目录；检索失败/超时/无命中一律静默降级，不阻断对话、不编造出处 |
| 测试 | 已完成 | 新增 `packages/server/test/space-retrieval.test.ts`（9 例：切词与触发、正文命中带 `fileId`/行号/片段、文件名召回排序、通用词噪声过滤、版本快照跳过、无命中不编造、上限 4 份、片段块格式）；与 `chat-system-prompt-space`、`office-template` 合跑全绿；`pnpm typecheck` 干净 |

端到端实证（dev 服务 + `as=u_dingtalk_021724185801860353`）：上传 `资料库验证/闸机台账.md` → 提问「云空间里那份闸机台账写了什么？照资料里的数字回答，并告诉我出处」→ 回复引用面板只回 1 条：`collection:"资料库"`、`title:"资料库验证/闸机台账.md"`、`docId` 即云文件 id、`space.line=3`、`excerpt` 为正文行「一号线闸机共 24 台，本周故障 2 台。」，模型随后按路径 `workspace.read` 补全数字并给出出处。

真机截图复验（真实 Chrome 1480×960，页面 `http://127.0.0.1:8787/chat`）：来源面板显示「来源 · 1 条」+ 一条「[1] 资料库验证/闸机台账.md / 云空间 · 12月8日更新 · 第 3 行 / 一号线闸机共 24 台，本周故障 2 台。」，悬停时行底变 `#f2f5f3`、右侧出现「打开」与提示气泡；点击后右栏「文件预览」打开《闸机台账.md》（头像条：132 B · 2026/12/8 19:36:04 · 个人文件 · 资料库验证/闸机台账.md），正文与台账三行一致。截图：`.eab-dev/shot-space-source-1-panel.png`、`-2-hover.png`、`-3-open.png`。

边界：只搜文本类文件（`searchWorkspaceText` 的 `isTextEditableFile` 口径，docx/xlsx/pdf 不在内，需要时走 `office.*` 读）；每次最多 4 份文件、每词 3 秒预算，大空间只保证「有没有、哪一行」，不保证全量召回；`_versions` 旧版本不参与检索；没有「资料库检索」单独开关，判定全在服务端。
