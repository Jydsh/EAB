# EAB 电脑接管授权卡：对话内 ask_user 拍板方案

- 日期：2026-12-11
- 状态：代码层已落地（后端待决挂起 + 本人授权接口 + 前端授权卡 + 提示词收口）；once 档一次性放行（#135/#136/#137）已落地，类型检查与单测通过（36 条审批/接管回归用例全过，含 once grant 生成/登记/命中/核销纯函数与路由用例）；端到端闭环已在桌面端 exe 真机走通（#134：弹卡 → 仅本次放行 → 下一动作重新弹卡 → 二次放行出结果），仅剩「重启桌面端旧 grant 清表」待下次打包后补验。未 commit / 未推 GitHub。
- 2026-12-11 晚轮修复：定位到真机预检进入后待决记录未落库、前端未弹卡的根因为 `createPendingControlApproval` 的 INSERT 占位符与绑定参数量不匹配（`action` 列被误写成字面量，实际多绑一个参数），better-sqlite3 抛 `column index out of range` 被回合兜底吞掉；已按既有 tool 审批的列口径对齐。另补：授权通过后重读会话档位再下发本次动作，不再沿用挂起前解析的旧 smart。
- 触发场景：Agent 要执行截屏 / 点击 / 输入 / 启动应用等电脑接管动作，但当前未获授权。
- 对标：豆包桌面端——需要授权的动作直接在对话流内弹授权卡片，用户在卡片上点「授权 / 拒绝」即可，无需自己去输入区改档位、也无需回一句话重触发。

## 一、背景与问题

当前电脑接管授权分两层：

1. **工具风险审批**（`tool-approval.ts`）：高风险命令 / 工具由后端生成待审批单 → SSE 推审批卡 → 用户 / 管理员 decide → `waitForDecision` 挂起放行。decide 接口要求 `APPROVAL_DECIDE` 权限，是「他人批我」的路子。
2. **电脑接管授权**：授权判定在桌面端本地；服务端只把会话档位（`always / smart / allow`）随 `computer` 请求透传。未授权时桌面端 `status` 返回 `authorized=false`，或动作直接失败；模型据此只能回一段文字，让用户自己去输入区切「全部允许」或去设置里开接管——即截图中的现状。

**差距**：Agent 想操作电脑却未授权时，缺一张本人可直接拍板的授权卡；现有审批卡外观可复用，但权限模型（本人 vs 管理员）和放行登记链路要单独做。

## 二、现状盘点（关键代码位置）

### 2.1 服务端

- 工具派发门禁：`packages/server/src/routes/tools.ts`
  - 审批拦截在派发前：`ensureToolApproval(...)`（约 3613 行），等待审批时不占工具槽位。
  - `computer` 工具分支：约 4171 行起；动作白名单、参数规整后经 `desktopBridge.computerCall` 下发；`action=status` 返回 `authorized / enabled / mode / sessionEnabled`。
  - 注释（约 835 行、4246 行）：电脑动作是否执行由桌面端本地授权开关决定，服务端不再叠加逐次审批；「全部允许」可免去再开接管，但网页端远程改会话不能绕过本机授权。
- 会话档位写回（本人）：`PATCH /api/chat/sessions/:id/terminal-approval`（`chat.ts` 约 14174 行），`chat:use` 权限即可，校验 `session.userId === actor.person.id`，把档位落库 `terminal_approval_mode`。
- 审批 decide：`POST /api/chat/tool-approvals/:id/decide`（`chat.ts` 约 12820 行），要求 `APPROVAL_DECIDE` 管理员权限——**不可直接复用于本人接管授权**。
- 提示词：`chat.ts` 约 1938 行，当前 instruct 模型：`authorized=false` 时告诉用户去切「全部允许」或开电脑接管并停下。

### 2.2 桌面端

- `packages/desktop/computer-approval.mjs`：`resolveComputerApprovalOverride` 三条件同时满足才放行：
  1. 请求携带 `approvalMode=allow`；
  2. 本机 IPC 已为同一会话登记过 allow；
  3. 登记未过期（会话级 TTL，`COMPUTER_SESSION_TTL_MS`）。
  - 网页端 / 服务端单独把会话改成 allow，不会绕过本机接管开关。
- `packages/desktop/main.mjs`：
  - `computerControlState(sessionId, approvalMode)`：汇总 `enabled / sessionEnabled / approvalOverride / approvalMode`。
  - `setComputerApproval({ sessionId, allow })`：本机登记 / 清除会话授权，写本地配置并广播 `eab:computer-control-changed`。
  - 动作执行前：`confirmSensitive` 且非 override 时，高危动作仍需确认（约 3058 行）。

### 2.3 前端

- 审批卡外观：`chat.js` `approvalCardMarkup()`（约 5364 行），一句问题 + 「允许一次 / 拒绝」chips；与 ask_user（clarify）同一套外观。
- SSE：`payload.type === 'approval'` → `approval.{id,status,toolId,...}` + `messageId/sessionId`；pending 画卡，decided 原地收口（约 4775 行）。
- 输入区「操作授权」胶囊：`TERMINAL_APPROVAL_META`、`renderTerminalApprovalChip()`，三档切换即时写回会话。

## 三、目标交互（对标豆包）

1. Agent 发起电脑接管动作（截屏 / 看一眼 / 点击 / 输入 / 启动应用等）。
2. 服务端先判定授权：
   - 桌面端**未连接**（无在线设备）：保留现状提示「先打开 EAB 桌面端并保持登录」，不弹授权卡。
   - 桌面端**已连接但未授权**：对话流内直接弹出一张授权卡并挂起当前工具调用。
3. 卡片文案：「Agent 需要操作你的电脑（截图、点击、输入、启动应用）」，展示即将执行的动作摘要；按钮：
   - **仅本次**：只放行当前这一个动作，用完即收回，下次电脑动作再弹。
   - **本次会话（8h）**：会话内放行电脑动作，等同输入区「全部允许」的会话级放行。
   - **拒绝**：拒绝本次，Agent 停下并说明未执行。
4. 授权通过后：登记放行（单次或会话级）并回传桌面端，挂起的动作继续执行；卡片回显「已授权」。拒绝则卡片回显「已拒绝」，对应工具调用以受限错误收口。

## 四、方案设计

### 4.1 总体时序（会话级授权为例）

```
Agent 循环 → computer 工具派发
  ① 服务端预检：设备在线？已授权？
       未连接 → 抛 CONFLICT「先打开桌面端」（现状保留）
       已连接未授权 → 生成 computer-control 待决记录
  ② onApprovalPending 经 SSE 推前端 → 对话流内画授权卡
  ③ 当前工具调用挂起（复用 waitForDecision 等待语义）
  ④ 用户在卡片点授权 / 拒绝 → 本人授权接口
  ⑤ 通过：写回会话档位 allow（session 档）→ 桌面桥通知桌面端 setComputerApproval 登记
          → 唤醒挂起调用，继续执行 computer 动作
     拒绝：→ 以 APPROVAL_REQUIRED / 受限错误收口，Agent 停下
```

### 4.2 后端改动（任务 #130）

- **待决记录**：复用 `approvals` 表，`resource_type='computer-control'`，`action` 标识接管授权；payload 存 `sessionId / runId / turnId / 动作摘要 / 工具参数摘要`。与既有工具审批同表，便于审计与过期清理。
- **预检挂载点**：在 `tools.ts` 派发门禁段、`computer` 分支之前，新增接管授权预检：
  - 会话档位非 `allow` 且本机未开长期接管 → 判定需要授权。
  - 生成 pending 记录 → `onPending` 推卡 → 挂起等待决定（复用 `ensureToolApproval` 的 wait / 超时 / 信号释放思路）。
- **本人授权接口**（新建，不走管理员 decide）：
  - `POST /api/chat/computer-control-approvals/:id/decide`
  - 权限：`chat:use` + 本人会话归属校验（同 terminal-approval 接口口径）。
  - body：`{ decision: 'approved' | 'rejected', scope: 'once' | 'session' }`（拒绝时忽略 scope）。
  - approved + session：`updateSession({ terminalApprovalMode: 'allow' })`，并经桌面桥下发 `setComputerApproval({ sessionId, allow: true })`；
  - approved + once：不写持久档位，生成单次放行标记随本次调用透传桌面端；
  - rejected：写 rejected，唤醒等待方抛错。
- **审计**：`computer-control.approved / rejected` 落审计链，记 approvalId、sessionId、scope、动作摘要、渠道。

### 4.3 前端改动（任务 #131）

- 新增「电脑接管授权卡」渲染：复用 `.approval-card / .clarify-chat-chip` 外观与弹入动画；主按钮「本次会话」，次按钮「仅本次」，红态「拒绝」。
- 卡片事件：点击后调本人授权接口；pending 期间按钮置灰防重复点；SSE decided 事件到达后原地收口，回显已授权 / 已拒绝。
- 状态一致性：授权通过后，同步刷新输入区「操作授权」胶囊档位（session 档显示为「全部允许」口径）；切会话、刷新后以服务端 / 桌面端状态为准。
- 深色模式跟随既有审批卡配色。

### 4.4 桌面端改动（任务 #132）

- 服务端授权通过后，经桌面桥既有通道通知本机 `setComputerApproval({ sessionId, allow: true })` 写本地 `approvals[sessionId]`（会话级 TTL）；单次档不写持久配置。
- 动作执行路径不变：仍由 `computerControlState` + `resolveComputerApprovalOverride` 双保险判定，不绕过本机接管开关。
- 状态变更经 `eab:computer-control-changed` 回传前端刷新胶囊 / 卡片。

### 4.5 提示词与边界（任务 #133）

- `chat.ts` 系统提示词收口：未授权由授权卡承接；模型不得自行生成「去输入区切全部允许 / 去设置开接管」的话术，也不得改用 terminal 模拟点击。
- 区分两类不可用：
  - 未连接设备：提示先打开 EAB 桌面端并保持登录。
  - 已连接未授权：弹授权卡。

### 4.6 once 档桌面端一次性放行专项设计

> 本节补齐「仅本次（once）」档在桌面端双保险下的放行模型。会话级（session）档闭环已落地；once 档当前只落了 decide 分支，本机一次性放行标记尚未实现，本节为后续开发口径。

#### 4.6.1 现状与缺口

- **session 档闭环（已落地）**：后端把会话 `terminalApprovalMode` 落 `allow` → 前端 decide 回调 `syncComputerApproval('allow')` 经宿主桥调桌面端 `setComputerApproval({ sessionId, allow: true })` → 本机持久配置 `approvals[sessionId] = now + TTL` → 双保险第一关（请求 `approvalMode=allow`）+ 第二关（本机登记未过期、sessionId 一致）放行。
- **once 档（原缺口，已落地 #135/#136/#137）**：decide `approved + scope=once` 不写持久档位；前端 once 分支调新封装 `syncComputerOneShot`（不再调 `setComputerApproval`）；桌面端在持久 `approvals[sessionId]` 之外新增内存一次性 grant 表（见 §4.6.3），命中即放行本次动作。
- 桌面端现有放行源（`computerControlState` / `resolveComputerApprovalOverride`）：本机长期 `mode=always`、本机「本次对话」`sessions[sessionId]`、操作授权 `approvals[sessionId]`（会话级、持久 TTL）；once 补齐了「一次性、用完收回」的来源（内存 grant）。

#### 4.6.2 设计目标

- once = **只放行被授权的这一个电脑动作**，该动作收口即收回；下一条电脑动作重新弹卡。
- 不写会话持久档位、不写本机持久 `approvals`；不绕过本机接管开关，保持双保险。
- 多端隔离：一次性凭证只在登记的那台桌面端生效。

#### 4.6.3 凭证模型：一次性放行标记（one-shot grant）

与会话级 `approvals` 并列，桌面端内存态维护一次性放行表（不落本地配置文件，进程重启即清）：

```
oneShotGrants: Map<grantId, {
  grantId: string      // 后端生成，16~24 位 URL-safe 随机串
  sessionId: string    // 绑定会话
  deviceId: string     // 绑定登记本机，换机不认
  approvalId: string   // 回溯到挂起的待决单
  turnId: string       // 回溯到回合
  issuedAt: number
  expiresAt: number    // 短 TTL，建议 60s，覆盖挂起动作下发与执行窗口
  consumed: boolean     // 该 grant 是否已核销
}>
```

三套放行源在判定层并行：长期 `always` ∥ 本机会话 `sessions` ∥ 会话级 `approvals` ∥ **一次性 grant**。任一命中即 `enabled`，但只有对应来源的口径会进入 `authorization` 文案。

#### 4.6.4 链路时序（once）

```
Agent 循环 → computer 工具派发
 ① 预检未授权 → 生成 computer-control 待决单（payload 记 sessionId/runId/turnId/动作摘要）
 ② onApprovalPending 推卡，挂起 waitForControlDecision
 ③ 用户点「仅本次」→ decide approved scope=once
 ④ 后端：不 updateSession 档位；生成 grantId，grant 元数据落待决记录 payload；
         wait 唤醒时把 { scope:'once', grantId, ttlMs } 回传给派发处；审计 detail 记 grantId
 ⑤ 前端 decide 回调（once 分支）：拿 grantId/ttlMs，经宿主桥 setComputerOneShot 登记到本机内存；
         不调 syncComputerApproval('allow')，胶囊不切「全部允许」
 ⑥ 后端组装本次 payloadArgs：once 档 approvalMode='once' + oneShotGrantId=grantId
         （session 档维持 approvalMode='allow'，不带 grantId）
 ⑦ 桌面端判定：grantId 命中本机内存表、sessionId 一致、未过期、未 consumed → 放行本次动作
 ⑧ 动作收口（成功 / 失败 / 被拒 / 暂停 / 参数无效 / 去重 任一返回）→ 该 grant 置 consumed；
         status 探测动作只读，不消耗 grant
 ⑨ 下一条电脑动作：grant 已核销，双保险不再命中 → 重新弹卡
```

#### 4.6.5 判定与核销口径

- **纯函数判定**（`computer-approval.mjs`，便于单测）：`resolveOneShotGrant({ grantId, oneShotGrants, sessionId, now })` —— `grantId` 命中、`sessionId` 一致、`expiresAt > now`、`consumed !== true` 才返回 `{ override: true, grantId }`；任一不满足返回 `{ override: false }`。
- **状态合并**（`main.mjs` `computerControlState`）：`enabled = mode==='always' || 本机会话未过期 || approvalOverride || oneShotOverride`；回传字段补 `oneShotOverride / oneShotGrantId`。
- **敏感动作确认**：`oneShotOverride` 与既有 `approvalOverride` 同等对待——本次动作已被用户当面授权，跳过高危动作二次确认（`confirmComputerAction`）；其余坐标 / 截图批次 / 去重等既有校验照旧。
- **核销时机**：`executeComputerBridgeJob` 在所有收口分支返回前核销本次 grantId；`action=status` 不核销。
- **失效路径**：TTL 过期丢弃；进程重启内存表清空；切 `off` 清空；拒绝 / 回合中断时 grant 置 `revoked`，不放行。

#### 4.6.6 安全与边界

- **双保险不绕过**：grant 必须先由本机 IPC 登记进内存表，动作请求再携带 `grantId + sessionId` 命中；服务端单独伪造 grantId 无法在本机命中。
- **绑定 deviceId**：grant 只在登记的桌面端生效，另一台设备不认。
- **粒度**：一个 grant 对应一次 bridge job；核销后同会话下一条动作必须重新授权。
- **不污染持久配置**：once 不写 `terminalApprovalMode`、不写 `approvals`、不写本地配置文件；刷新 / 重启后以服务端与本机持久状态为准。
- **与会话级并存**：若已有会话级 `approvals` 授权，照旧并行命中；once grant 不覆盖、不清除既有持久授权。

#### 4.6.7 改动点清单

**后端（`packages/server`）**
- `tool-approval.ts`：decide once 生成 `grantId`；`waitForControlDecision` resolve 时回传 `{ scope, grantId }`；待决 payload 存 grant 元数据。
- `routes/chat.ts`：decide `approved + once` 生成并落 grant；响应返回 `{ id, status, scope, grantId, ttlMs }`；SSE decided 事件带 `scope/grantId`；审计 `detail` 补 `grantId`。
- `routes/tools.ts`：wait resolve 后取 `scope/grantId`；once 档 `payloadArgs` 带 `approvalMode='once'`、`oneShotGrantId`；session 档维持 `allow`、不带 grantId。

**Web 前端（`packages/server/public`）**
- 两条 decide 路径（实时渲染回调、历史消息恢复回调）：once approved 后调新封装 `syncComputerOneShot({ sessionId, grantId, ttlMs })`；**不**调 `syncComputerApproval('allow')`；卡片回显「已授权（仅本次）」，胶囊不切「全部允许」。
- SSE decided 事件独立收口路径：事件带 `scope=once + grantId` 时幂等兜底登记一次（覆盖 decide 回调登记失败、重连后先收到事件的边界）；重复登记同一 grantId 不产生副作用。
- `desktopBrowserHost` 桥新增 `setComputerOneShot` 调用封装，对齐既有 `syncComputerApproval`。

**桌面端（`packages/desktop`）**
- `computer-approval.mjs`：新增纯函数 `resolveOneShotGrant`。
- `main.mjs`：模块级内存 `oneShotGrants = new Map()`；新增 `setComputerOneShot({ sessionId, grantId, ttlMs })` 登记；`computerControlState` 合并 oneShot override；`executeComputerBridgeJob` 收口核销；`status` 不核销；切 `off` / 重启清空内存表；新增对应 `ipcMain.handle`。
- `preload.cjs`：暴露 `setComputerOneShot` 桥方法。

#### 4.6.8 测试与真机验收

- **纯函数单测**：grant 命中放行；过期拒绝；核销后二次命中拒绝；`sessionId` 不符拒绝；`consumed` 拒绝。
- **路由单测**：once approved 生成 `grantId` 且不落 `terminalApprovalMode`；session 档行为不受影响。
- **桌面端单测**：登记 → 命中 → 核销 → 二次命中被拒；过期清理；`status` 不核销。
- **真机（#134 延伸，2026-12-11 桌面端 exe 复验）**：✅ 第一条截屏指令弹卡 → 点「仅本次允许」→ 当前动作放行并返回屏幕描述；✅ 回显「已授权（仅本次），电脑动作继续执行。」；✅ 第二条电脑动作（再看屏幕）**重新弹卡**，证明 once grant 已核销、未跨动作复用；✅ 第二次「仅本次」放行后回合完成、出结果。尚未真机重启桌面端验证「旧内存 grant 重启即清」——该行为由内存表 + 单测保证（进程退出即清），下次打包后再走一次重启复验。已知包内遗留：当前安装包 `main.mjs` 高危确认条件仍为旧口径（缺 `!state.oneShotOverride`），源码已改对，待下次打包同步；本机 `confirmSensitive=false`，不阻断本轮复验。

#### 4.6.9 待拍板口径与发版约束

- once grant 短 TTL 推荐 **60s**（可配置）。
- once 放行后跳过高危动作二次确认：推荐跳过，与 `approvalOverride` 口径一致。
- grant 登记主路径：前端 decide 回调经 preload 宿主桥登记（复用现有链路），后端只生成 grantId 并随动作透传。
- **发版约束**：桌面端 `main.mjs / computer-approval.mjs / preload.cjs` 改动必须重新打包安装 exe 才在真机生效；版本号 `vYYYY.MM.DD` 的设定 / 变更前先与用户确认。后端 / 前端改动随本地服务刷新即生效。

## 五、口径确认（待用户拍板）

> 以下为推荐默认；用户确认后再进入落地。

1. **授权范围按钮**（推荐：两档都给）
   - A. 两档都给：卡片提供「仅本次」「本次会话(8h)」，对齐豆包，用户自选。
   - B. 仅本次会话：点授权后 8h 内本会话不再询问。
   - C. 仅本次动作：只放行当前动作，用完收回。
2. **放开边界**（推荐：只放电脑接管）
   - A. 只放开截屏 / 点击 / 输入 / 启动应用等电脑动作；联网、改文件、跑命令等高风险仍按既有策略单独审批。
   - B. 等同「全部允许」：日常读写、联网一并放开，仅不可逆操作仍确认。
3. 未连接桌面端仍保留连接提示（默认确认，不单列选项）。

## 六、边界与异常

- **超时**：授权卡挂起超时后按既有审批超时口径收口（待审批过期，可重新发起）。
- **打断 / 切会话**：等待期间切走会话、终止回合，对应待决记录一并清理，不残留悬挂卡片。
- **多端**：会话级授权受本机双保险约束；另一台设备不会因此获得接管授权。
- **刷新恢复**：pending 卡片从历史消息恢复时，按既有审批卡恢复路径处理；状态以服务端为准。
- **既有输入区胶囊**：保持可用，与授权卡两条路径写同一套会话档位 / 本地登记，状态一致。

## 七、落地拆分

| 任务 | 端 | 内容 |
| --- | --- | --- |
| #129 | - | 方案设计与口径确认（本文件） |
| #130 | 服务端 | 未授权预检生成待决、挂起；本人授权 decide 接口（once/session） |
| #131 | Web 前端 | 授权卡渲染、按钮交互、状态回显、胶囊同步 |
| #132 | 桌面端 | 授权通过后本地登记、状态回传 |
| #133 | 提示词 | 未授权不再回文字话术；未连接与未授权区分 |
| #135 | 后端 | once 档生成一次性 grantId、随动作透传；decide 响应 / 事件 / 审计带 grantId |
| #136 | Web 前端 | once 回调经新宿主桥登记一次性 grant；不切会话级胶囊；卡片回显「仅本次」 |
| #137 | 桌面端 | 内存一次性放行表 + 纯函数判定 + 收口核销；preload 暴露新桥 |
| #134 | - | 桌面端在线环境下端到端真机复验：✅ 弹卡 → 仅本次放行 → 下一动作重新弹卡 → 二次放行出结果；重启清内存 grant 待下次打包后补验 |

## 八、遗留与备注

- 现有工具审批 decide 要求管理员权限；本功能是本人对自己会话的授权，必须走新接口，不能放宽现有 decide 的权限校验。
- 本地 / 内置浏览器无在线桌面端，授权卡 → 放行的端到端闭环需在装有 EAB 桌面端的真机上复验（#134）。
- 本次方案未改动版本号；Git 提交 / 推送均待用户明确要求后再进行。

## 九、落地实现记录（2026-12-11）

### 9.1 后端

- `packages/server/src/tool-approval.ts`
  - 新增 `COMPUTER_CONTROL_TOOL_ID = 'computer-control'`。
  - `createPendingControlApproval(db, subject, opts)`：写 `approvals` 表，`resource_type='computer-control'`，TTL 5 分钟。
  - `waitForControlDecision(db, subject, approvalId, signal)`：轮询等待本人决定；approved 放行，rejected / 过期 / 中断抛错；不核销既有批文。
- `packages/server/src/routes/tools.ts`：`computer` 分支预检——`action !== 'status'`、`context.approval !== 'bypass'`、`approvalMode !== 'allow'`、`context.approval === 'wait'` 时弹卡挂起；defer（IM / 直连 API）与 bypass（内部 / 测试）保持既有路径。
- `packages/server/src/routes/chat.ts`：新路由 `POST /api/chat/computer-control-approvals/:id/decide`，`chat:use` 权限；校验 `resource_type==='computer-control'` 且 `requester_user_id === actor.person.id`；body `{ decision, scope: once|session, reason? }`；approved + session 时 `updateSession({ terminalApprovalMode: 'allow' })`；广播 approval decided 事件；审计 `computer-control.approved/rejected`。

### 9.2 前端

- `packages/server/public/chat.js`
  - `approvalCardMarkup`：`toolId==='computer-control'` 时差异化标题（Agent 需要操作你的电脑…）与三按钮「仅本次 / 本次会话 / 拒绝」。
  - `renderApprovalCard` 与实时回调两套 decide 路径：control 类型调新接口，body 带 `scope`；session 档成功后 `syncComputerApproval('allow', state.sessionId)` 走既有桌面 IPC 登记；卡片原地回显已授权 / 已拒绝。
- 既有 `syncComputerApproval` / `desktopBrowserHost.setComputerApproval` 复用，未新增下行桥。

### 9.3 提示词

- `chat.ts` 系统提示词 computer 段收口：未授权由授权卡承接，模型不再生成「去切全部允许 / 去设置开接管」话术，不改用 terminal 模拟点击。

### 9.4 测试

- 新增路由用例（`chat-tool-approval-route.test.ts`）：本人通过、非本人 403、类型不符 409、拒绝落 rejected，共 4 条；既有审批 / 桌面双保险测试回归通过。

### 9.5 待真机复验的缺口

- **once 档放行时序（2026-12-11 真机已走通主链路）**：session 档闭环完整——服务端落 allow 档位 + 前端回调本机登记，下一条动作经双保险放行。once 档服务端不落持久档位；其「只放当前这一个动作、用完收回」的桌面端一次性放行模型已按 §4.6 落地（#135/#136/#137：后端生成 grantId 并随动作透传、前端经宿主桥登记本机内存、桌面端内存表命中放行并在收口核销）。真机复验结果：✅ 点「仅本次」→ 当前动作放行；✅ 下一电脑动作重新弹卡（grant 已核销未复用）；✅ 回显「已授权（仅本次）」。**唯一未真机补验**：重启桌面端后旧内存 grant 失效——纯内存态、进程退出即清，由单测保证，待下次打包 exe 后顺带复验。桌面端改动打包发版前需先与用户确认版本号。
- 未连接设备的连接提示与已连接未授权弹卡两类边界，真机走查时一并核对。
- 本轮真机受阻均为环境因素，非代码缺陷：后端重启期间浏览器出现 `ERR_CONNECTION_REFUSED`；复测时当前模型端点推理 hang（POST `/api/chat/messages` 长时间 inflight，健康检查 19/24 模型不可用）；内置浏览器原生交互通道（native-transport）在 click/typeText 动作上中断。待模型可用、交互通道恢复后，按「发截屏类指令 → 对话内弹卡 → 点会话级授权 → 当前动作放行出图 → 卡片回显已授权」闭环复验。

### 9.6 纯函数补测与全量回归（2026-12-11 晚）

- 桌面端 `computer-approval.mjs` 的 `resolveOneShotGrant / cleanOneShotGrants` 补纯函数单测：`packages/desktop/test/computer-approval-oneshot.test.ts`，10 例覆盖命中放行、过期 / 核销 / 会话不符 / 记录缺失拒绝、非法 sessionId 与非对象记录兜底、清理回收过期与已核销凭证；server 侧主分支由 `server/test/computer-approval.test.ts` 覆盖。
- 全量回归：382 个测试文件全过、2466 例通过、34 跳过、0 失败；`pnpm typecheck` 通过。
- once 全链路静态走查自洽：后端生成 grantId → decide 响应 / SSE 事件携带 → 前端实时回调 / 历史恢复 / SSE 兜底三路径经宿主桥登记 → preload 暴露 `setComputerOneShot` → IPC 写入内存表 → 判定命中 → 收口核销；`status` 只读不消耗 grant，未授权分支因 grant 未命中本就为空。
