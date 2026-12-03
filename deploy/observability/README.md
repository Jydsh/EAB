# EAB 日志集中采集

EAB 默认把 JSONL 写到 `<dataDir>/logs`，按天/50MiB 分片，旧分片进入 `logs/archive/<日期>/`。
本目录提供 Loki + Vector 的最小部署，用于跨节点查询和长期归档。

## 启动（Docker）

```bash
cd deploy/observability
EAB_LOG_DIR=/var/lib/eab/logs docker compose up -d
```

`docker-compose.yml` 会把宿主机日志目录只读挂到容器的 `/var/lib/eab/logs`，并给 Vector 注入
`EAB_LOG_DIR`/`EAB_LOG_ENDPOINT`。容器内 Loki 端点是 `http://loki:3100`。

然后在每台 EAB 节点设置：

```bash
EAB_LOG_LOKI_URL=http://<loki-host>:3100
```

EAB 的 `GET /api/console/logs` 会优先查 Loki，Loki 不可用时回退本地文件；命令行用：

```bash
pnpm logs:query -- --trace <traceId> --limit 50
```

## 不用 Docker 时的最小拓扑

Loki 3.7.11 / Vector 0.63.0 的 Linux 二进制已验证可直跑：

```bash
# 1) Loki
./loki-linux-amd64 -config.file=loki-config.yaml

# 2) Vector：把配置里的 /var/lib/eab/logs 改为本机日志目录，
#    把 http://loki:3100 改为 http://127.0.0.1:3100
./vector --config vector.yaml
```

Vector 的 `file` source 首次从文件头补采（`read_from: beginning`），之后依赖 checkpoint，
重启不会重复灌库。正式配置校验用：

```bash
vector validate deploy/vector-eab.yaml
```

## 查询语义

- Vector 把 `instance`、`role`、`level` 作为 Loki label；`level` 是可读级别
  （`trace/debug/info/warn/error/fatal`），不是数字。
- `GET /api/console/logs?source=loki&instance=<host:pid>&level=warn` 直接按 label 过滤；
  `trace=<traceId>` 会追加 `| json | traceId="..."`。
- 本地与 Loki 的过滤逻辑统一在 `packages/server/src/log-query.ts`。

## 独立日志桶

如果要把归档再写一份到独立 S3 bucket：

```bash
EAB_LOG_S3_BUCKET=eab-logs
EAB_LOG_S3_PREFIX=prod
```

endpoint、region、AK/SK 复用现有 `EAB_S3_*`。归档键为
`<EAB_LOG_S3_PREFIX>/archive/<日期>/<文件名>.jsonl`，本地 archive 仍保留到保留期结束。

## 权限与加密

- Windows 启动时对日志目录执行 ACL 收紧，只保留当前账号、SYSTEM、Administrators；
- Linux 目录 0700、文件 0600；
- `EAB_LOG_SYNC=1`（默认）每条日志同步 append，进程被 SIGKILL 时已写入的行不丢；`0` 改回异步缓冲；
- 传输到 Loki 走内网明文 HTTP，生产应在 Loki 前面加 TLS 反向代理或 mTLS；
- 独立日志桶可设 `EAB_LOG_S3_SSE=AES256` 或 `EAB_LOG_S3_SSE=aws:kms`（配合 `EAB_LOG_S3_KMS_KEY_ID`）做服务端加密；
- 本地日志落盘加密由主机磁盘/卷加密（BitLocker、LUKS）负责，EAB 不内置逐行加密，避免破坏 Vector JSON 解析。
