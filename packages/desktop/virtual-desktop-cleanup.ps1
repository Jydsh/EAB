param([string]$DesktopName = 'EAB-Agent-VD')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# 只清同名虚拟桌面的旧宿主。EAB 上一次崩溃/强杀后，旧 pwsh 可能仍占着
# winsta0\<桌面名> 和它自己的 Job；新宿主启动前先把旧进程结束，Job 句柄关闭后
# 隐藏桌面里的应用会一起被系统回收，再重建才是干净桌面。
$target = ([string]$DesktopName).Trim()
if (-not $target) { $target = 'EAB-Agent-VD' }

function Get-HostDesktopName([string]$commandLine) {
  $match = [regex]::Match($commandLine, '(?i)-DesktopName\s+(?:"([^"]*)"|''([^'']*)''|(\S+))')
  if (-not $match.Success) { return 'EAB-Agent-VD' }
  for ($index = 1; $index -le 3; $index++) {
    if ($match.Groups[$index].Success) { return $match.Groups[$index].Value }
  }
  return 'EAB-Agent-VD'
}

$killed = @()
$errors = @()
try {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='powershell.exe'" -ErrorAction Stop)
} catch {
  $processes = @()
  $errors += "枚举宿主进程失败：$($_.Exception.Message)"
}

foreach ($item in $processes) {
  if ([int]$item.ProcessId -eq $PID) { continue }
  $commandLine = [string]$item.CommandLine
  if (-not $commandLine) { continue }
  if ($commandLine.IndexOf('virtual-desktop-host.ps1', [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
  if ((Get-HostDesktopName $commandLine) -ine $target) { continue }
  try {
    Stop-Process -Id ([int]$item.ProcessId) -Force -ErrorAction Stop
    $killed += [int]$item.ProcessId
  } catch {
    $errors += "结束宿主 $($item.ProcessId) 失败：$($_.Exception.Message)"
  }
}

# 给 Job 关闭和子进程退出留一点时间，避免新宿主立刻 OpenDesktop 时还看到旧窗口。
if ($killed.Count -gt 0) {
  $deadline = [DateTime]::UtcNow.AddSeconds(2)
  while ([DateTime]::UtcNow -lt $deadline) {
    $alive = @(Get-Process -Id $killed -ErrorAction SilentlyContinue)
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  }
  $alive = @(Get-Process -Id $killed -ErrorAction SilentlyContinue)
  foreach ($item in $alive) {
    $errors += "宿主 $($item.Id) 未在 2 秒内退出"
  }
}

[ordered]@{
  ok = ($errors.Count -eq 0)
  desktopName = $target
  killed = @($killed)
  count = $killed.Count
  errors = @($errors)
} | ConvertTo-Json -Compress
