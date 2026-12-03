#requires -Version 5.1
<#
  在 EAB 应用服务器（Windows + Docker Desktop）上执行。
  只负责构建、启动、健康检查，不停止旧实例、不改 nginx 配置。

  用法：
    .\deploy\server-deploy.ps1 -Root 'D:\EAB' -ApiCount 2
    .\deploy\server-deploy.ps1 -Root 'D:\EAB' -Migrate
    .\deploy\server-deploy.ps1 -Root 'D:\EAB' -SkipBuild
#>
param(
  [string]$Root = 'D:\EAB',
  [int]$ApiCount = 2,
  [switch]$Migrate,
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $Root

if (-not (Test-Path -LiteralPath '.env')) {
  throw "缺少 $Root\.env。先复制 .env.example 并填写数据库、口令、端口。"
}
if (-not (Test-Path -LiteralPath 'docker-compose.yml')) {
  throw "当前目录不是 EAB 仓库根：$Root"
}

Write-Host '==> 检查 Docker Desktop'
docker info *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop 未运行，或当前用户无权访问 Docker 引擎' }

Write-Host '==> 校验 compose 配置'
docker compose config *> $null
if ($LASTEXITCODE -ne 0) { throw 'docker compose config 失败' }

if ($Migrate) {
  Write-Host '==> 执行 PostgreSQL 迁移'
  docker compose run --rm --build migrate
  if ($LASTEXITCODE -ne 0) { throw '迁移失败' }
}

if (-not $SkipBuild) {
  Write-Host '==> 构建镜像'
  docker compose build
  if ($LASTEXITCODE -ne 0) { throw '镜像构建失败' }
}

Write-Host "==> 启动 api×$ApiCount + worker + nginx"
docker compose up -d --scale "api=$ApiCount"
if ($LASTEXITCODE -ne 0) { throw 'docker compose up 失败' }

Write-Host '==> 等待 /healthz'
$ok = $false
for ($i = 0; $i -lt 60; $i++) {
  try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/healthz' -TimeoutSec 3
    if ($r.ok) { $ok = $true; break }
  } catch {}
  Start-Sleep -Seconds 2
}
if (-not $ok) {
  docker compose ps
  docker compose logs --tail 80 api
  throw '180 秒内 /healthz 未就绪'
}

Write-Host '==> 当前实例'
docker compose ps

Write-Host '==> api/health'
$health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/api/health' -TimeoutSec 5
$health | ConvertTo-Json -Depth 6

Write-Host ''
Write-Host '完成。下一步：'
Write-Host '  1) 确认 api/health 的 multiInstance=true；'
Write-Host '  2) 在浏览器验证 https://<服务器>/chat 的 SSE 重连；'
Write-Host '  3) docker kill 一个 api 容器，确认任务仍完成。'
