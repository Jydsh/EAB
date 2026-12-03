# EAB 服务器一键切换：原生旧实例 -> Docker 双 API 节点
# 在 192.168.1.4 上以管理员身份运行；默认读取 D:\EAB\.env。
# 前置：D:\EAB-deploy-2026-12-03.zip 已复制到服务器；Docker Desktop 已启动。
param(
  [string]$Root = 'D:\EAB',
  [string]$Zip = 'D:\EAB-deploy-2026-12-03.zip',
  [int]$ApiReplicas = 2,
  [switch]$SkipBuild,
  [switch]$SkipBackup
)

$ErrorActionPreference = 'Stop'

function Assert-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $argList = @('-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$PSCommandPath`"",'-Root',"`"$Root`"",'-Zip',"`"$Zip`"",'-ApiReplicas',$ApiReplicas)
    if ($SkipBuild) { $argList += '-SkipBuild' }
    if ($SkipBackup) { $argList += '-SkipBackup' }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
    exit 0
  }
}

Assert-Admin

function Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }
function Fail([string]$Text) { Write-Host "!! $Text" -ForegroundColor Red; exit 1 }

Step '检查 Docker Desktop'
& docker version *> $null
if ($LASTEXITCODE -ne 0) { Fail 'Docker 不可用，请先启动 Docker Desktop 并等待引擎就绪' }
& docker compose version *> $null
if ($LASTEXITCODE -ne 0) { Fail 'docker compose v2 不可用' }

if (-not (Test-Path -LiteralPath $Root)) { New-Item -ItemType Directory -Path $Root | Out-Null }

Step '备份现有 PostgreSQL（eab schema）'
if (-not $SkipBackup) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $dump = Join-Path $Root "eab-backup-$stamp.dump"
  & docker exec pgsql pg_dump -U postgres -d postgres -n eab -Fc -f /tmp/eab-backup.dump
  if ($LASTEXITCODE -ne 0) { Fail 'pg_dump 失败，停止切换' }
  & docker cp pgsql:/tmp/eab-backup.dump $dump
  if ($LASTEXITCODE -ne 0) { Fail '备份文件复制失败，停止切换' }
  Write-Host "备份：$dump"
}

Step '停止占用 8787/8788 的旧 EAB 进程'
$ports = 8787, 8788
$pids = @()
foreach ($port in $ports) {
  $conns = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
  if ($conns) { $pids += ($conns | Select-Object -ExpandProperty OwningProcess) }
}
$pids = $pids | Sort-Object -Unique | Where-Object { $_ -and $_ -ne 0 }
foreach ($procId in $pids) {
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -notmatch 'docker|com.docker') {
    Write-Host "停止 PID $procId（$($proc.ProcessName)）"
    Stop-Process -Id $procId -Force
  }
}
Start-Sleep -Seconds 3
foreach ($port in $ports) {
  if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
    Fail "端口 $port 仍被占用，请手动停止旧 EAB 服务后重试"
  }
}

Step '解压部署源码'
if (-not (Test-Path -LiteralPath $Zip)) { Fail "找不到 $Zip；请通过 RDP 映射盘先复制部署包" }
Expand-Archive -LiteralPath $Zip -DestinationPath $Root -Force

$envFile = Join-Path $Root '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
  Fail "缺少 $envFile。请从旧实例目录复制 .env，或按 .env.example 配置 EAB_POSTGRES_URL、EAB_PG_SCHEMA=eab、EAB_ADMIN_PASSWORD"
}
$content = Get-Content -LiteralPath $envFile -Raw
if ($content -match '127\.0\.0\.1:5432') {
  Step '把 .env 中的 127.0.0.1:5432 改为 host.docker.internal:5432'
  $content = $content -replace '127\.0\.0\.1:5432', 'host.docker.internal:5432'
}
function Set-EnvValue([string]$Text, [string]$Name, [string]$Value) {
  if ($Text -match "(?m)^$Name=") {
    return ($Text -replace "(?m)^$Name=.*$", "$Name=$Value")
  }
  return $Text.TrimEnd() + "`r`n$Name=$Value`r`n"
}
$content = Set-EnvValue $content 'EAB_PG_SCHEMA' 'eab'
$content = Set-EnvValue $content 'EAB_RUNTIME_PROFILE' 'distributed'
$content = Set-EnvValue $content 'EAB_MULTI_INSTANCE' '1'
$content = Set-EnvValue $content 'EAB_RELATIONAL_STORE' 'postgres'
$content = Set-EnvValue $content 'EAB_RELATIONAL_STORE_ALLOW_PARTIAL' '1'
$content = Set-EnvValue $content 'EAB_CHAT_WRITE' 'postgres'
$content = Set-EnvValue $content 'EAB_CHAT_READ' 'postgres'
Set-Content -LiteralPath $envFile -Value $content -NoNewline

Step '校验 compose 配置'
Push-Location $Root
try {
  & docker compose config *> $null
  if ($LASTEXITCODE -ne 0) { Fail 'docker compose config 失败' }

  if (-not $SkipBuild) {
    Step '构建镜像'
    & docker compose build
    if ($LASTEXITCODE -ne 0) { Fail '镜像构建失败' }
  }

  Step '执行 PG 迁移（复用 eab schema）'
  & docker compose --profile migrate run --rm -e EAB_RELATIONAL_STORE=postgres migrate
  if ($LASTEXITCODE -ne 0) { Fail 'PG 迁移失败' }

  Step "启动 api（$ApiReplicas 副本）、worker、nginx"
  & docker compose up -d --scale "api=$ApiReplicas"
  if ($LASTEXITCODE -ne 0) { Fail 'docker compose up 失败' }
} finally {
  Pop-Location
}

Step '等待 8787 健康'
$deadline = (Get-Date).AddMinutes(3)
$ok = $false
while ((Get-Date) -lt $deadline) {
  try {
    $res = Invoke-WebRequest -Uri 'http://127.0.0.1:8787/healthz' -UseBasicParsing -TimeoutSec 5
    if ($res.StatusCode -eq 200) { $ok = $true; break }
  } catch { }
  Start-Sleep -Seconds 5
}
if (-not $ok) { Fail '8787 未在 3 分钟内返回 200，请 docker compose logs api 排查' }

Step '核对多实例状态'
$health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/api/health' -TimeoutSec 10
$health | ConvertTo-Json -Depth 8
if ($health.multiInstance -ne $true) { Fail 'api/health 的 multiInstance 不是 true' }

Step '核对 PG 历史会话未丢'
$sql = 'SELECT count(*) FROM eab.eab_chat_sessions;'
& docker exec pgsql psql -U postgres -d postgres -t -A -c $sql
if ($LASTEXITCODE -ne 0) { Fail '查询 eab.eab_chat_sessions 失败' }

Write-Host ''
Write-Host '切换完成。下一步验收：' -ForegroundColor Green
Write-Host '1. 打开 https://192.168.1.4/chat，确认历史会话数正常；'
Write-Host '2. docker ps 应看到 2 个 api、1 个 worker、1 个 nginx；'
Write-Host '3. docker kill <其中一个 api 容器>，浏览器 SSE 应在 30 秒内重连；'
Write-Host '4. 控制台 http://192.168.1.4:8788/admin 提交一个任务，杀掉一个 api 后任务仍应完成。'
