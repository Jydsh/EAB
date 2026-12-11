# 账号密码、钉钉 ID 绑定与邮箱重置密码设计

## 1. 现状

现在并不是“没有账号密码”，而是能力不完整：

- `users` 已有 `password_hash`，`password.ts` 用内置 scrypt 做哈希。
- `POST /api/auth/login` 已支持用**工号、邮箱或手机号**登录，失败 5 次锁 10 分钟。
- `POST /api/auth/password` 已支持已登录成员改密码，但**必须提供旧密码**。
- 控制台已有 `POST /api/console/members/:id/password`，管理员可重置成员密码并吊销会话。
- 登录页已有「账号密码」Tab；设置页目前只有「我的记忆」「我的权限」「退出登录」，没有账号安全入口。
- 钉钉身份在 `user_identities`：`provider = 'dingtalk'`，`external_user_id` 是钉钉企业 UserID，`union_id` 是跨企业 unionId。
- 没有邮箱验证、验证码表、SMTP 配置，也没有“忘记密码”链路。

所以本轮要补的是四件事：

1. 让钉钉 UserID 也能作为账号密码登录的标识。
2. 让通过钉钉登录、但还没有密码的成员可以**本人首次设置密码**。
3. 增加邮箱绑定与验证码校验。
4. 增加“忘记密码 → 邮箱验证码 → 重置密码”闭环，并给控制台增加 SMTP 配置。

## 2. 设计原则

- **不另建一套账号体系**：密码仍写在 `users.password_hash`，钉钉身份仍写在 `user_identities`；不新增 `user_credentials` 表，避免同一个人出现两条账号记录。
- **钉钉 ID 是登录标识，不是密码载体**：登录时按 `user_identities.external_user_id` 反查 `users.id`，密码校验仍作用于 `users.password_hash`。
- **邮箱必须验证后才可用于邮件重置**：只“填了邮箱”不够，验证码校验通过后写 `users.email_verified_at`；钉钉降级渠道不强制邮箱验证（见 5.1）。
- **重置密码不暴露账号是否存在**：请求验证码时统一返回中性文案，不暴露本次走邮件还是钉钉。
- **重置后强制吊销全部会话**，当前浏览器重新登录；修改密码沿用现有“吊销全部 + 给当前浏览器重签”的做法。
- **单公司实例**：所有查询都带 `company_id`，登录页不增加公司选择器。

## 3. 账号标识与登录流程

### 3.1 允许的登录标识

账号密码登录的 `account` 支持三种，按以下顺序解析：

1. `users.employee_no`（工号），大小写不敏感。
2. `users.email`（必须是已绑定邮箱；未验证邮箱也允许登录，但重置密码不可用）。
3. `user_identities.external_user_id`（钉钉企业 UserID），仅 `provider = 'dingtalk'` 且 `status = 'active'`。

解析 SQL 示意：

```sql
SELECT u.id, u.company_id, u.name, u.employee_no, u.email, u.password_hash,
       u.status, u.disabled_at, u.deleted_at
  FROM users u
  LEFT JOIN user_identities ui
         ON ui.user_id = u.id
        AND ui.provider = 'dingtalk'
        AND ui.status = 'active'
 WHERE u.company_id = ?
   AND u.deleted_at IS NULL
   AND (
        lower(u.employee_no) = lower(?)
     OR lower(u.email) = lower(?)
     OR ui.external_user_id = ?
   )
 ORDER BY
   CASE
     WHEN lower(u.employee_no) = lower(?) THEN 0
     WHEN lower(u.email) = lower(?) THEN 1
     ELSE 2
   END
 LIMIT 1
```

- 命中后校验 `password_hash`、成员状态、公司状态；失败统一提示“账号或密码不正确”。
- 登录页文案从「工号或邮箱」改为「工号、邮箱或钉钉 UserID」。
- 如果同一个标识命中多个人（历史脏数据），不猜测，返回统一失败并写审计，交由管理员处理。

### 3.2 首次设置密码

已通过钉钉扫码登录、但 `password_hash IS NULL` 的成员，可以在设置页直接设置密码，不需要旧密码：

```text
设置页「账号安全」→「设置登录密码」
  → 输入新密码 + 确认
  → POST /api/auth/password { newPassword }
  → 服务端看到 password_hash 为空，允许直接写入
  → 审计 auth.password.set
```

已有密码的成员走「修改密码」，仍然要求旧密码：

```text
POST /api/auth/password { oldPassword, newPassword }
  → 校验旧密码 → 写入新哈希 → 吊销全部会话 → 重签当前会话
  → 审计 auth.password.change
```

接口语义：

| 场景 | `password_hash` | 请求体 | 结果 |
|---|---|---|---|
| 首次设置 | 空 | `{ newPassword }` | 允许，写哈希 |
| 修改 | 非空 | `{ oldPassword, newPassword }` | 旧密码必须正确 |
| 管理员重置 | 任意 | 控制台现有接口 | 写哈希并吊销全部会话 |

密码策略沿用 `password.ts`：8–128 位，服务端 scrypt 加盐哈希，不存明文；新密码不能和旧密码相同。

### 3.4 口令派生传输模型（档1：前端派生 + 服务端二次加盐）

**目标**：HTTP / HTTPS 下，原始密码 `P` 从头到尾不出浏览器；网络报文里只有派生材料，数据库里只有加盐哈希。不再依赖浏览器 `crypto.subtle`（HTTP 局域网/域名/IPv6 非安全上下文下它被禁用）。

派生链路：

```
浏览器端                                          服务端
P（只留在输入框/内存）
 │ PBKDF2-HMAC-SHA256(P, salt="eab-client-v1:v1", 50000, 32B)
 ▼
C（客户端派生材料，hex 64）
 ── account + C ───────────────────────────────▶  按 scheme 校验
                                                  写入：V = scrypt(serverSalt, C)
                                                  password_hash = "cscrypt$N$r$p$salt$V"
```

- **前端派生**：`C = PBKDF2-HMAC-SHA256(P, "eab-client-v1:v1", 50000, 32 字节)`，hex 编码。salt 固定、不混入账号：改密/绑定页拿不到明文登录账号，固定盐即可；抗彩虹表由服务端专属 scrypt 盐承担。网页端用自包含纯 JS 实现（不依赖 WebCrypto）；桌面端可走 preload 暴露的 Node `crypto.pbkdf2`。
- **服务端二次哈希**：拿到 `C` 后再做一次随机盐 scrypt 入库（`cscrypt$...` 前缀，与旧 `scrypt$...` 区分）；校验时用收到的 `C` 走 `verifyClientVerifier` 固定时间比较。
- **登录**：提交 `account + C`，服务端按哈希 scheme 校验；失败统一文案，防账号枚举。
- **改密 / 绑资料**：已登录会话下，提交旧密码派生材料 `oldC` 校验通过后，再写入新 `newC`；绑资料只校验 `oldC`。
- **报文边界**：任何接口都不收原始密码 `P`；服务端日志、审计、回包不出现 `P` 与 `C` 以外的口令材料。
- **管理员/工具代设密码**：后台新建成员、重置成员密码、初始化公司管理员、`admin.password.reset` 工具等代设入口，服务端先用同一口径 `deriveClientVerifier(P)` 得到 `C`，再 `hashClientVerifier(C)` 存 `cscrypt$`，不再产生新的旧 `scrypt$` 明文哈希；代设账号同样可在员工对话页与后台成员登录走新链路。历史旧 `scrypt$` 账号仍由 `verifyAny` 在后台成员登录兜底，员工对话页引导走忘记密码重置。

**残余风险（如实记录）**：
- `C` 是静态值（同一密码 + 账号每次派生结果相同），HTTP 被动抓包拿到 `C` 理论上可重放登录；档1 接受此风险，适用于可信内网。后续加固档2 再加一次性挑战 + HMAC 应答让旧应答重放失效。
- 纯 HTTP 下应用层派生挡不住中间人篡改页面脚本；彻底防中间人仍需 HTTPS 证书或可信反代。TLS 仍是独立防线，生产环境应启用。

### 3.5 后台管理登录口径

后台登录页（admin-gate）按身份分两条通道：

- **公司成员**：与对话页同一套账号，前端同样用纯 JS PBKDF2 派生 `C`，请求体带 `verifier: C`；服务端 `loginMemberByPassword` 用 `verifyAny` 同时兼容旧 `scrypt$` 明文哈希与新 `cscrypt$` 派生材料。`/api/console/member/login` 与 `/api/console/unified-login` 均接收 `verifier`。
- **平台超管**：口令来自服务端配置明文，仍保留原 RSA-OAEP-256 + AES-256-GCM 信封链路；超管登录成功仍受本机直连/远程放行限制兜底。
- **非安全上下文降级**：HTTP 局域网/域名/IPv6 下浏览器不暴露 `crypto.subtle`，前端信封加密不可用时不再报错拦截，降级为直接提交；成员侧以派生材料 `verifier` 校验，超管侧由本机/网络限制兜底。

## 4. 邮箱绑定与验证

### 4.1 数据

`users.email` 已存在，新增：

```sql
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
```

- `email`：当前展示/接收验证码的邮箱。
- `email_verified_at`：验证码校验通过的时间；为空表示未验证。
- 组织同步如果会覆盖 `users.email`，同步逻辑要保留 `email_verified_at` 的语义；本设计默认同步不改邮箱，若要改，需先把验证状态清空，避免把未验证地址当成已验证。

邮箱唯一性：

```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_company_email
  ON users (company_id, lower(email))
  WHERE email IS NOT NULL AND deleted_at IS NULL;
```

迁移前先检查同一公司是否存在重复邮箱；有重复时先让管理员处理，不能直接建索引导致迁移失败。

### 4.2 绑定流程

```text
设置页「账号安全」→「绑定邮箱」
  → 输入邮箱
  → POST /api/auth/email/code { email }
  → 服务端向该邮箱发 6 位验证码
  → 输入验证码
  → POST /api/auth/email/verify { email, code }
  → 校验通过：users.email = email, users.email_verified_at = now
  → 审计 auth.email.bind
```

规则：

- 只有已登录成员可以绑定/换绑邮箱。
- 换绑时先验证新邮箱，验证通过后才替换旧邮箱；旧邮箱不参与新验证码的发送。
- 邮箱已被同公司其他有效成员占用时，返回“该邮箱已被使用”，不透露具体是谁。
- 绑定成功后给旧邮箱发一封“邮箱已变更”通知（可选，SMTP 已配置时发送）。

### 4.3 验证码存储

新增表：

```sql
CREATE TABLE IF NOT EXISTS auth_email_codes (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users(id),
  email_norm   TEXT NOT NULL,
  purpose      TEXT NOT NULL,              -- verify_email | reset_password
  code_hash    TEXT NOT NULL,              -- sha256(code + salt)
  salt         TEXT NOT NULL,
  expires_at   INTEGER NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  consumed_at  INTEGER,
  created_at   INTEGER NOT NULL,
  request_ip   TEXT,
  request_ua   TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_email_codes_user
  ON auth_email_codes (user_id, purpose, created_at DESC);
```

- 验证码 6 位数字，有效期 10 分钟。
- 同一 `user_id + purpose` 只保留最近一条未消费记录；新验证码生成时把旧记录标为失效（或直接删除）。
- 校验最多 5 次，超过即失效；校验成功后 `consumed_at` 落库，不能重放。
- 发送冷却 60 秒；同一成员 1 小时最多 5 封；同一 IP 1 小时最多 10 封。
- 验证码只存哈希和盐，日志里不打印明文验证码。

## 5. 忘记密码流程

登录页「账号密码」面板下增加「忘记密码？」入口。

```text
忘记密码
  → 输入账号（工号 / 邮箱 / 钉钉 UserID）
  → POST /api/auth/password/reset/request { account }
  → 服务端解析成员：
       - 不存在 / 已停用 / 已删除 → 仍然返回统一成功文案，不发送
       - 邮件服务已配置且邮箱已验证 → 走 SMTP 发码；SMTP 发送失败按上游错误抛出，不降级
       - 邮件服务未配置 → 降级用钉钉机器人给本人单发验证码
       - 邮件已配置但邮箱未验证 → 静默不发，不降级钉钉
  → 输入收到的验证码 + 新密码
  → POST /api/auth/password/reset/confirm { account, code, newVerifier }
  → 校验验证码 → 写新哈希 → 吊销全部会话
  → 审计 auth.password.reset
  → 前端回到登录页，提示“密码已重置，请用新密码登录”
```

统一文案：

> 如果该账号可接收验证码，验证码已发送，请留意邮件或钉钉通知。

这条文案避免把“账号不存在 / 未绑定邮箱 / 已停用”变成账号枚举接口，同时不暴露本次实际走了哪个渠道。

### 5.1 邮件不可用时的钉钉降级

**触发时机**：仅当后台未配置邮件服务（SMTP）时降级到钉钉；SMTP 已配置但发送时出现网络/认证错误，仍按既有上游错误抛出，不自动降级钉钉。

**准入**：成员为 `active` 且 `disabled_at`、`deleted_at` 均为空即可进入发码；钉钉降级不强制邮箱已验证。

**发送链路**：

```text
channel_configs(provider='dingtalk') 取 app_id / secret_ref / robot_code
  → resolveSecret 取钉钉 Secret
  → 身份反查：优先 user_identities(external_user_id)，回退 channel_identities(external_id)
  → dingTalkAccessToken 取 access_token（复用现有缓存）
  → POST /v1.0/robot/oToMessages/batchSend（sampleText 单发）
```

**边界与审计**：

- 渠道未绑定、成员无钉钉身份、Token 获取失败或接口发送失败，都返回 `false`，不抛异常；调用方据此记审计。
- 审计 `auth.password.reset.request` 的 `result` 为 `success / failure`，`channel` 记 `mail / dingtalk / none`；验证码明文仍只在内存用于本次发送，不落库、不进日志。
- 降级只承担验证码通知，不签会话、不替代邮件绑定验证流程。

失败与限流：

- 验证码错误：提示“验证码不正确或已过期”，不区分具体原因。
- 超过 5 次：当前验证码作废，要求重新获取。
- 重置成功后，所有会话立即失效，包括当前浏览器。

## 6. 邮件服务（SMTP）

现在项目没有邮件发送能力，需要新增。

### 6.1 依赖与模块

不引第三方 SMTP 库，用 Node 内置 `net`/`tls` 实现最小客户端。模块：

```text
packages/server/src/mailer.ts
```

职责：

- 从 `deps.config.dbPath` 读取 SMTP 配置；
- 密码从 `secrets.json` 取（沿用 `storeSecret` / `resolveSecret`）；
- `sendMail({ to, subject, text, html })`；
- 发送失败返回可分类错误，不把 SMTP 密码写进日志；
- 传输加密：`secure=true` 走 465 隐式 TLS；`secure=false` 走 587/25，EHLO 后先 `STARTTLS` 升级 TLS 再重新 EHLO，随后 `AUTH LOGIN`。

### 6.2 配置存放

扩展 `ConsoleSettings`（`.eab-dev/console-settings.json`）：

```json
{
  "mail": {
    "enabled": true,
    "host": "smtp.example.com",
    "port": 465,
    "secure": true,
    "username": "noreply@example.com",
    "fromName": "EAB 企业智能体",
    "fromAddress": "noreply@example.com",
    "secretRef": "EAB_SMTP_PASSWORD"
  }
}
```

- `secretRef` 只存引用名，真实密码在 `.eab-dev/secrets.json` 或环境变量。
- 控制台接口只返回 `configured` / `secretConfigured`，不回显密码。
- 绑定邮箱流程仍要求 SMTP：未配置时发码返回 `MAIL_NOT_CONFIGURED`，前端提示“邮件服务未配置，请联系管理员”；忘记密码重置发码在 SMTP 未配置时按 5.1 降级钉钉。
- 开发机可选 `EAB_MAIL_DEV_LOG=1`，把验证码写进服务端日志，仅限本地调试；正式环境不要打开。

### 6.3 控制台入口

在控制台新增「邮件服务」页或「系统设置 → 邮件服务」卡片：

- 开关：启用/停用
- SMTP 主机、端口、SSL/TLS
- 发件人名称、发件邮箱
- 用户名、密码（密码只写不读）
- 「发送测试邮件」按钮，收件人默认当前操作员邮箱或手填
- 保存审计 `ops.mail.config`

## 7. API 设计

### 7.1 已有接口扩展

| 方法 | 路径 | 变更 |
|---|---|---|
| `POST` | `/api/auth/login` | `account` 支持工号/邮箱/手机/身份证/钉钉 UserID；提交 `account + verifier(C)`，服务端按 scheme 校验 |
| `POST` | `/api/auth/password` | 已登录设密/改密：提交 `newVerifier(newC)`；已有密码时再带 `oldVerifier(oldC)`；不再收明文密码 |
| `POST` | `/api/me/contact` | 绑定手机/邮箱/身份证：提交 `verifier(oldC)` 做当前密码确认 |

### 7.2 新增接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/api/auth/account` | 已登录 | 返回密码/邮箱/钉钉绑定状态 |
| `POST` | `/api/auth/email/code` | 已登录 | 向待绑定邮箱发送验证码 |
| `POST` | `/api/auth/email/verify` | 已登录 | 校验验证码并写入 `email/email_verified_at` |
| `POST` | `/api/auth/password/reset/request` | 未登录 | 按账号解析成员并发重置验证码 |
| `POST` | `/api/auth/password/reset/confirm` | 未登录 | 验证码 + 新派生材料 `newVerifier`，重置并吊销会话 |
| `GET` | `/api/console/mail` | 控制台 | 读取邮件配置（不回显密码） |
| `PUT` | `/api/console/mail` | 控制台 | 保存配置，密码写 secrets |
| `POST` | `/api/console/mail/test` | 控制台 | 发送测试邮件 |

`GET /api/auth/account` 返回示例：

```json
{
  "password": { "configured": true, "updatedAt": "..." },
  "email": { "address": "li**@example.com", "verified": true, "verifiedAt": "..." },
  "dingtalk": { "bound": true, "userIdMasked": "0217****353", "unionIdMasked": "..." }
}
```

邮箱和钉钉 ID 只返回脱敏值，完整值不通过接口回显。

## 8. 前端设计

### 8.1 登录页

`chat.html` 的账号密码面板：

- 账号输入 label：`工号、邮箱或钉钉 UserID`
- 密码输入下增加一行：`忘记密码？`（链接）
- 点击后在同一登录卡内切到重置面板，不跳新页面：
  - 账号
  - 「获取验证码」按钮（60 秒倒计时）
  - 验证码
  - 新密码 / 确认新密码
  - 「重置密码」
  - 返回「账号密码登录」
- 统一成功文案，不区分账号是否存在。

### 8.2 设置页

在现有 `settings-stage` 增加一组「账号安全」，放在「个人设置」之后、「账号 → 退出登录」之前：

```text
账号安全
  登录密码     未设置 / 已设置        ›
  邮箱         未绑定 / li**@x.com 已验证 ›
  钉钉绑定     已绑定 · 0217****353   ›
```

点击行打开右侧/弹层表单，沿用现有设置页的卡片、字体和行高，不新造一套视觉。

**登录密码弹层**

- 未设置：只显示新密码、确认新密码，按钮「设置密码」。
- 已设置：显示旧密码、新密码、确认新密码，按钮「修改密码」。
- 成功后提示并刷新行状态。

**邮箱弹层**

- 当前邮箱（脱敏）
- 新邮箱输入
- 「发送验证码」按钮 + 60 秒倒计时
- 验证码输入
- 「保存邮箱」
- 未配置 SMTP 时按钮禁用并提示联系管理员。

**钉钉绑定弹层**

- 只读展示：已绑定 / 未绑定、钉钉 UserID 脱敏、unionId 脱敏、绑定时间。
- 不提供“解绑”按钮（避免登录渠道被误删）；需要解绑走管理员流程。

## 9. 安全与审计

- 登录、重置请求失败都返回统一文案，避免账号枚举。
- `account` 统一 `trim`；邮箱按小写归一化；钉钉 UserID 保留原值（数字串）。
- 密码哈希沿用 scrypt，校验用 `timingSafeEqual`。
- 验证码哈希 + 盐，不存明文；只保留最近一条有效码。
- 重置/修改密码后 `revokeAllSessions`，防止旧会话继续使用。
- 邮件发送不把验证码、SMTP 密码写日志；只在调试开关下打印。
- 审计事件：
  - `auth.password.set`
  - `auth.password.change`
  - `auth.password.reset.request`
  - `auth.password.reset`
  - `auth.email.bind`
  - `auth.email.verify.fail`
  - `ops.mail.config`
- 审计 detail 只记录脱敏邮箱、结果、IP，不记录密码/验证码。

## 10. 迁移与实施顺序

### 迁移

`packages/storage/migrations/0027_account_security.sql`：

1. `ALTER TABLE users ADD COLUMN email_verified_at INTEGER;`
2. 建 `auth_email_codes` 表与索引。
3. 预检重复邮箱后再建 `uq_users_company_email`；如果生产库有重复，先不建唯一索引，改为应用层校验，等管理员清理后再补迁移。

### 实施顺序

1. **数据与密码基础**：迁移、`/api/auth/login` 支持钉钉 UserID、`/api/auth/password` 支持首次设置。
2. **邮件基础设施**：`mailer.ts`、console settings 扩展、控制台邮件配置与测试发送。
3. **邮箱验证与重置**：验证码表、发送/校验/重置接口、限流与审计。
4. **前端**：登录页忘记密码、设置页账号安全三行与弹层。
5. **测试**：单元 + 路由 + 真实 SMTP 手工验证。

### 验证清单

- 工号、邮箱、钉钉 UserID 三种标识都能登录；错误密码统一提示。
- 钉钉扫码登录但无密码的成员，可在设置页首次设置密码；设置后可用钉钉 UserID + 新密码登录。
- 已有密码成员改密码必须旧密码正确；修改后其他浏览器会话失效。
- 绑定邮箱收到 6 位验证码；错误码/过期码/超次数都被拒绝；验证成功后 `email_verified_at` 落库。
- 忘记密码：邮件已配置且邮箱已验证走 SMTP；SMTP 未配置时降级钉钉单发；账号不存在/未验证邮箱也返回统一文案。
- 重置成功后旧密码失效、所有会话失效、新密码可登录。
- 钉钉降级：渠道未绑定/成员无身份/发送失败时记审计 `failure`、`channel=none`，不抛异常。
- SMTP 未配置时绑定邮箱发码返回明确错误；控制台测试邮件可收到。
- 重复邮箱、已停用成员、已删除成员、跨公司标识都不能登录。

## 11. 需要确认的四个口径

1. **登录标识**：是否就按「工号 / 邮箱 / 钉钉 UserID」三种，不额外引入自定义用户名？推荐是。
2. **首次设置密码**：钉钉登录后的成员是否允许自助设置，不需要管理员审批？推荐允许。
3. **邮箱验证**：是否必须验证通过后才允许用于重置密码？推荐必须。
4. **SMTP**：正式环境用哪家 SMTP、发件邮箱是什么？需要提供主机、端口、账号、密码；没有的话先按控制台配置 + 开发日志兜底。
