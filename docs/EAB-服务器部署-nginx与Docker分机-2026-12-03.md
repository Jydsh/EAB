# EAB 服务器部署：Windows 原生 nginx + Docker

## 已确认的实际环境

2026-12-03 从测试电脑实测：

| 角色 | 地址 | 现状 |
| --- | --- | --- |
| 测试电脑 | `192.168.1.13` | 只跑本地开发；不装 nginx，不跑 Docker |
| 应用服务器 | `192.168.1.4` | Windows；原生 nginx 1.30.6 监听 80/443；Docker Desktop 跑 PostgreSQL 5432、Redis 6379 |
| 当前 EAB 进程 | `192.168.1.4:8787/8788` | 原生单实例，版本 `2026.11.28`，`role=all`、`multiInstance=false` |

当前服务器上的 Docker 容器：`pgsql`、`redis`、`onlyoffice-ds`、`eab-searxng`。**EAB 还没有跑在 Docker 里**，`docker-compose.yml` 里的 `api×N + worker + 容器内 nginx` 尚未启动。

nginx 和 Docker 在**同一台** `192.168.1.4` 上，所以本文按“同机”给配置，上游统一写 `127.0.0.1`；如果以后把 nginx 拆到另一台机器，把两份配置里的 `127.0.0.1` 改成那台 Docker 宿主机的内网 IP。

## 拓扑

```text
浏览器 / 测试电脑
  │ https://192.168.1.4（当前自签证书）
  ▼
192.168.1.4 原生 nginx（80 → 443，域名/TLS/访问控制）
  │ 127.0.0.1:8787 / 8788
  ▼
Docker Desktop
  ├─ eab-nginx 容器（8787→80、8788→81，负责 api×N 负载均衡）
  ├─ api×N
  ├─ worker
  ├─ pgsql（5432）
  └─ redis（6379）
```

关键点：**原生 nginx 不直接连 `api` 这个 Docker 服务名，只连宿主机映射出来的 `127.0.0.1:8787/8788`。** `api×N` 的负载均衡由容器内 `deploy/nginx.conf` 完成。

## 一、应用服务器（192.168.1.4）

### 0. 把源码放到服务器

当前仓库改动还没推到远端，服务器不能直接 `git pull`。测试电脑已生成 `dist\EAB-deploy-2026-12-03.zip`（约 7 MB，不含桌面端和 `node_modules`）。用 RDP 映射本地磁盘：

```powershell
mstsc /v:192.168.1.4 /drive:D
```

在服务器里把 `\\tsclient\D\AI kaifa\EAB\dist\EAB-deploy-2026-12-03.zip` 复制到 `D:\`，再解压：

```powershell
Expand-Archive -LiteralPath 'D:\EAB-deploy-2026-12-03.zip' -DestinationPath 'D:\EAB' -Force
```

如果以后允许推 GitHub，也可以直接在服务器 `git clone` 后切到对应提交。

### 1. 准备

把仓库放到服务器，例如 `D:\EAB`，在项目根目录复制环境变量：

```powershell
Copy-Item .env.example .env
```

至少填：

```ini
EAB_CONSOLE_TOKEN=<长随机串>
EAB_ADMIN_PASSWORD=<正式管理员口令>
EAB_COMPANY_ID=c1
EAB_PUBLIC_BIND=127.0.0.1
EAB_PUBLIC_PORT=8787
EAB_PUBLIC_ADMIN_PORT=8788
EAB_ADMIN_PUBLIC_URL=https://jy.eab/admin
```

`EAB_ADMIN_PUBLIC_URL` 是管理后台对外入口。它和对话页同源时，后台 Cookie 不会跨主机；不配时服务端仍按 `host + 管理端口` 推导，容易回到 `http://...:8788/admin`。

如果切 PostgreSQL，**直接复用服务器现有的 `postgres` 库和 `eab` schema**。实测 `eab` schema 已有 125 条迁移、356 个会话、195 条消息，和旧实例数据一致；新建空库会丢历史。先备份：

```powershell
docker exec pgsql pg_dump -U postgres -d postgres -n eab -Fc -f /tmp/eab.dump
docker cp pgsql:/tmp/eab.dump .\eab-$(Get-Date -Format yyyyMMddHHmm).dump
```

然后填：

```ini
EAB_POSTGRES_URL=postgresql://postgres:<密码>@host.docker.internal:5432/postgres
EAB_PG_SCHEMA=eab
EAB_RELATIONAL_STORE=postgres
EAB_CHAT_WRITE=postgres
EAB_CHAT_READ=postgres
EAB_AUDIT_WRITE=postgres
```

容器内不能用 `127.0.0.1` 连 PostgreSQL：那是 api 容器自己。服务器上的 `pgsql` 容器不在 compose 网络里，用 Docker Desktop 的 `host.docker.internal:5432` 回到宿主机，再进 `pgsql`。宿主机上的 `psql`/备份命令仍用 `127.0.0.1`。

首次切 PG 先跑一次性迁移：

```powershell
docker compose --profile migrate run --rm --build migrate
```

迁移后核对会话数没有被清空：

```powershell
docker exec -it pgsql psql -U postgres -d postgres -c "select count(*) from eab.eab_chat_sessions;"
```

仍应是切换前的数量（当前 356）。如果数量变成 0，说明 schema 或连接串配错，先停新实例排查，不要继续灌数据。

### 2. 从旧原生实例切到 Docker（同端口）

旧实例占着 8787/8788，Docker 也映射这两个端口，不能同时起。先确认监听进程：

```powershell
Get-NetTCPConnection -LocalPort 8787,8788 -State Listen | Select-Object LocalPort,OwningProcess
Get-Process -Id <OwningProcess>
```

确认是旧 EAB（`2026.11.28`、`role=all`）后再停：

```powershell
# 如果是 Windows 服务
Get-Service | Where-Object { $_.Name -match 'eab' } | Stop-Service

# 如果是普通进程，确认 PID 后
Stop-Process -Id <OwningProcess>
```

停旧后启动 Docker：

```powershell
docker compose up -d --build
docker compose ps
```

旧实例和新实例使用同一组 8787/8788，所以**现有 nginx 的上游不用改**，只要它原来代理的就是 `127.0.0.1:8787/8788`。切换后看：

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/health
```

应返回新版本、`multiInstance=true`、`role=api`（或容器内实际值），而不是旧的 `2026.11.28`。需要回滚时，停 Docker 再启动旧实例即可。

### 3. 启动与健康检查

如果希望一条命令完成“备份 PG → 停旧实例 → 解压 → 构建 → 迁移 → 起双 api”，在服务器上双击 `D:\EAB\deploy\deploy.cmd`，或右键“以管理员身份运行”。它内部调用 `server-bootstrap.ps1`，会自动：

- `docker exec pgsql pg_dump` 备份 `eab` schema 到 `D:\EAB\eab-backup-<时间>.dump`；
- 停止占用 8787/8788 的旧 EAB 进程；
- 解压 `D:\EAB-deploy-2026-12-03.zip`，保留已有 `.env`；
- 把 `.env` 里的 `127.0.0.1:5432` 改成 `host.docker.internal:5432`；
- 构建镜像、跑 PG 迁移、起 2 个 api + worker + 容器内 nginx；
- 等 8787 健康，并校验 `multiInstance=true` 与 `eab.eab_chat_sessions` 行数。

需要先确认 `D:\EAB\.env` 已存在（可从旧实例目录复制），且里面的 `EAB_ADMIN_PASSWORD`、PG 口令是正式值。

只想构建/启动、不停旧实例时，仍可用仓库自带脚本：

```powershell
.\deploy\server-deploy.ps1 -Root 'D:\EAB' -ApiCount 2
```

首次切 PG 加 `-Migrate`；只重启不重建加 `-SkipBuild`。这个脚本不会停旧实例，也不会改 nginx。

手工等价命令：

```powershell
Invoke-WebRequest http://127.0.0.1:8787/healthz -UseBasicParsing
Invoke-WebRequest http://127.0.0.1:8787/api/health -UseBasicParsing
```

> `/healthz` 只看进程存活，容器 healthcheck 用它；`/readyz` 是业务能力就绪度，distributed 未完全收口时会 503，不要拿它做 Docker healthcheck。

### 4. 扩容 api

```powershell
docker compose up -d --scale api=2
```

容器内 nginx 的 `upstream` 通过 Docker DNS `resolve` 自动发现新副本，不需要改端口映射。对外始终只有宿主机的 `8787/8788`。

### 5. 防火墙

Windows 上用 Defender 防火墙，不要照抄 Linux 的 `ufw`：

```powershell
# 只允许本机 nginx 访问；如果绑 127.0.0.1，这条规则不是必须的
New-NetFirewallRule -DisplayName "EAB API 8787" -Direction Inbound -Protocol TCP -LocalPort 8787 -RemoteAddress 127.0.0.1 -Action Allow
New-NetFirewallRule -DisplayName "EAB Admin 8788" -Direction Inbound -Protocol TCP -LocalPort 8788 -RemoteAddress 127.0.0.1 -Action Allow
```

如果 `EAB_PUBLIC_BIND=0.0.0.0`，把 `-RemoteAddress` 改成测试电脑或办公网网段，例如 `192.168.1.13`。不要把 8788 控制台暴露到公网。

## 二、原生 nginx

服务器已经有一套 nginx 在跑 80/443，而且 443 现在就是 `192.168.1.4` 的 IP 站点，正在反代旧 EAB。**不要覆盖 `nginx.conf`**，也不要直接再建一个 `listen 80` 的 EAB 站点把现有 80 抢过来。

先看清现有配置：

```powershell
C:\nginx\nginx.exe -T | Select-String -Pattern "listen|server_name|proxy_pass.*878"
```

### 方案 A：复用现有 443（推荐当前服务器）

旧实例和新 Docker 都用 8787/8788，切换后现有 443 的 `proxy_pass` 不用改。只需要在代理 `/api` 的 `location` 里补 SSE 和长连接参数：

```nginx
location /api/ {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;

  proxy_buffering off;
  proxy_cache off;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
}
```

如果现有配置把 `/` 和 `/api` 都代理到 8787，就在对应 `location` 上加这四行；不要为新 EAB 再写 `server_name 192.168.1.4` 的 80 站点。

现有 nginx 没有 `map $http_upgrade $connection_upgrade` 时，直接写 `proxy_set_header Connection $http_connection;` 透传原始头，避免加 `map` 和已有配置重名。

### 方案 B：给 EAB 单独子域名或端口

用 `deploy\nginx-server-site.conf`：

```powershell
Copy-Item deploy\nginx-server-site.conf C:\nginx\conf\conf.d\eab.conf
```

`C:\nginx` 换成实际安装目录。先确认主配置的 `http {}` 里有：

```nginx
include conf.d/*.conf;
```

没有就加这一行，否则片段不会被加载。片段默认 `listen 80`，当前 80 已被占用，**改成未占用的端口**（例如 `listen 8088;`）或换成独立子域名后再启用。改完先 `nginx.exe -t`，再 `nginx.exe -s reload`。

当前没有正式域名，`server_name` 先保留 `eab.example.com` 并加 `192.168.1.4`。正式上线再换域名和证书。

### 配置说明

- `proxy_pass http://eab_docker_api` → `127.0.0.1:8787`，即 Docker 宿主机上的容器内 nginx。
- `proxy_pass http://eab_docker_admin` → `127.0.0.1:8788`，管理控制台。
- `proxy_buffering off`：SSE `/api/chat/events` 必须关缓冲，否则事件会被 nginx 攒着不发。
- `proxy_read_timeout 3600s`：Agent 长回合可能超过默认 60 秒。
- `proxy_set_header Upgrade/Connection`：桌面桥和浏览器工作台的 WebSocket 需要。
- `X-Forwarded-For / Host / Proto / Port`：控制台登录、绝对链接、审计来源依赖这些头。
- 管理控制台建议加 `allow/deny` 白名单，或只监听内网/VPN 地址。

### 重载

```powershell
C:\nginx\nginx.exe -t -c C:\nginx\conf\nginx.conf
C:\nginx\nginx.exe -s reload -c C:\nginx\conf\nginx.conf
```

如果 nginx 注册成了 Windows 服务，用：

```powershell
Restart-Service nginx
```

### TLS

当前 `https://192.168.1.4` 用的是自签证书，浏览器会提示不受信任。正式上线时在 443 `server` 块替换证书：

```nginx
ssl_certificate     C:/nginx/certs/eab.crt;
ssl_certificate_key C:/nginx/certs/eab.key;
```

Windows nginx 用正斜杠或双反斜杠；证书路径不要用单反斜杠。

## 三、验收

1. 员工端：浏览器打开 `https://192.168.1.4/chat`（自签证书需手动信任），能登录、能发消息。
2. SSE 重连：页面停在会话里，`docker compose stop api` 后恢复，页面自动重连并补回断线期间的消息，不需要刷新。
3. 任务不丢：提交一个长任务，`docker kill <其中一个 api 容器>`，worker 仍继续消费，任务最终完成；控制台队列里不出现“查不到作业”。
4. 控制台：先按当前入口验证（服务器现在 `8788` 可直连，`http://192.168.1.4:8788/admin`）；如果已经套了 nginx 白名单，就走白名单入口。公网应被拒绝。
5. 故障切换：`docker compose stop api` 只停一个副本时，页面请求应能切到另一个副本；全部停掉时 nginx 返回 502，恢复后自动回来。
6. Docker 宿主机重启后：`docker compose ps` 全部 healthy，`Invoke-WebRequest http://127.0.0.1:8787/healthz` 返回 200。

## 四、常见误区

- **不要在测试电脑装 nginx。** 测试电脑只跑 `pnpm dev` 或单进程服务，浏览器直连 `127.0.0.1:8787`。
- **不要在原生 nginx 写 `server api:8787`。** `api` 是 Docker Compose 网络里的服务名，Windows 原生 nginx 解析不到；必须写 `127.0.0.1:8787`（同机）或 Docker 宿主机内网 IP（分机）。
- **不要直接覆盖服务器现有的 `nginx.conf`。** 服务器还在跑其他站点，用 `conf.d` 片段或合并 `server` 块。
- **不要给 `api` 直接映射多个固定宿主端口来做扩容。** `--scale api=N` 和固定 `ports` 冲突；扩容交给容器内 nginx。
- **不要把 `/readyz` 当容器健康检查。** 当前 distributed 能力矩阵里 `relational`、`audit` 仍是 blocked，`/readyz` 会 503。
- **不要让管理控制台走公网 80。** 控制台单独端口 + 白名单/VPN。
