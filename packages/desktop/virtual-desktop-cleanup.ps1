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

# 宿主每次启动应用都会记一行 <pid>\t<进程名>；宿主自己被强杀时 finally 跑不到，
# 这里按清单把残留进程收掉（进程名对不上就跳过，避免 PID 复用误杀）。
$pidFile = Join-Path $env:LOCALAPPDATA ("EAB\virtual-desktops\" + $target + ".pids")
$reclaimed = @()
if (Test-Path -LiteralPath $pidFile) {
  foreach ($line in @(Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue)) {
    $parts = ([string]$line) -split "`t"
    $recorded = 0
    if (-not [int]::TryParse($parts[0], [ref]$recorded)) { continue }
    if ($recorded -le 0 -or $recorded -eq $PID) { continue }
    if ($killed -contains $recorded) { continue }
    $expectName = if ($parts.Count -gt 1) { ([string]$parts[1]).Trim() } else { '' }
    $proc = Get-Process -Id $recorded -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    if ($expectName -and $proc.ProcessName -ne $expectName) { continue }
    try {
      $proc.Kill()
      $reclaimed += $recorded
    } catch {
      $errors += "回收进程 $recorded 失败：$($_.Exception.Message)"
    }
  }
  try { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue } catch { }
}

if (-not ('EabVdReclaim' -as [type])) {
  Add-Type -Namespace '' -Name 'EabVdReclaim' -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
[DllImport("user32.dll", SetLastError = true)]
public static extern bool CloseDesktop(IntPtr desk);
[DllImport("user32.dll", SetLastError = true)]
public static extern bool EnumDesktopWindows(IntPtr desk, EnumProc callback, IntPtr param);
[DllImport("user32.dll", SetLastError = true)]
public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool TerminateProcess(IntPtr proc, uint code);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool CloseHandle(IntPtr handle);
public delegate bool EnumProc(IntPtr hwnd, IntPtr param);
public const uint DESKTOP_READOBJECTS = 0x0001;
public const uint DESKTOP_ENUMERATE = 0x0040;
public const uint PROCESS_TERMINATE = 0x0001;
public static System.Collections.Generic.List<int> Pids(IntPtr desk) {
  var list = new System.Collections.Generic.List<int>();
  EnumDesktopWindows(desk, delegate(IntPtr hwnd, IntPtr param) {
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    if (pid > 0 && !list.Contains((int)pid)) list.Add((int)pid);
    return true;
  }, IntPtr.Zero);
  return list;
}
public static bool Kill(int pid) {
  IntPtr handle = OpenProcess(PROCESS_TERMINATE, false, pid);
  if (handle == IntPtr.Zero) return false;
  bool ok = TerminateProcess(handle, 1);
  CloseHandle(handle);
  return ok;
}
'@
}

# 桌面还开着的时候（宿主没被强杀、只是 Job 没兜住）直接按桌面枚举窗口收一遍。
try {
  $desk = [EabVdReclaim]::OpenDesktop($target, 0, $false, ([EabVdReclaim]::DESKTOP_READOBJECTS -bor [EabVdReclaim]::DESKTOP_ENUMERATE))
  if ($desk -ne [IntPtr]::Zero) {
    try {
      foreach ($pidValue in [EabVdReclaim]::Pids($desk)) {
        if ([int]$pidValue -eq $PID) { continue }
        if ($killed -contains [int]$pidValue) { continue }
        if ([EabVdReclaim]::Kill([int]$pidValue)) { $reclaimed += [int]$pidValue }
      }
    } finally {
      [void][EabVdReclaim]::CloseDesktop($desk)
    }
  }
} catch {
  $errors += "回收隐藏桌面进程失败：$($_.Exception.Message)"
}

[ordered]@{
  ok = ($errors.Count -eq 0)
  desktopName = $target
  killed = @($killed)
  count = $killed.Count
  reclaimed = @($reclaimed)
  reclaimedCount = $reclaimed.Count
  errors = @($errors)
} | ConvertTo-Json -Compress
