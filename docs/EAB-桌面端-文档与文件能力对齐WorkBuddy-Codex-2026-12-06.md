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

### M4 结果区与变更集（解决 G5、G6）

右栏改成四个视图，复用现有面板框架：

1. **产物**：`agent_artifacts` 已有，补“类型 + 来源（云/项目/本机）+ 可预览性”。
2. **全部文件**：本任务碰过的文件清单（读/写/改/删分别标记），点击即开预览。
3. **变更**：本轮 diff（已有聚合逻辑），每条带“撤回”按钮 → `task.rollback(opId)`。
4. **预览**：现成的 `previewCapability` 面板。

数据侧给 `agent_artifacts` / 变更集补字段：`opId`、`source`、`beforeHash`、`afterHash`、`snapshotPath`、`reversible`。

### M5 独立文件浏览器（解决 G7，最大 UI 工程）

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

M5 独立文件浏览器、模板库与回读质检（G10）、`fs.archive/unpack`、资料库检索联动。

## 4. 风险与取舍

- **PDF 本地转换**：没有 LibreOffice 时只能走 OnlyOffice（需服务在跑）。设计上明确“不可用就报未覆盖”，不做假成功。
- **二进制写回**：Office 文件被 Word/Excel 占用时写入会失败，必须先检测锁并让用户关掉，不能强写。
- **绝对路径**：一律以桌面端授权根为界，服务端只传相对标识，避免网页侧诱导读写任意路径（沿用 `local-files.mjs` 的既有边界）。
- **OnlyOffice 与本地内核双轨**：内核负责内容正确性，OnlyOffice 负责可见过程；两者冲突时以内核结果为准并提示“编辑器需刷新”。
