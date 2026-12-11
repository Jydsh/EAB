param(
  [string]$OutputPath = ''
)

$ErrorActionPreference = 'Stop'
if (-not $OutputPath) {
  $OutputPath = Join-Path (Split-Path -Parent $PSScriptRoot) '.eab-dev\r3-preflight.json'
}
$outDir = Split-Path -Parent $OutputPath
if (-not (Test-Path -LiteralPath $outDir)) { [void](New-Item -ItemType Directory -Path $outDir -Force) }

$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$systemDrive = Get-PSDrive C -ErrorAction SilentlyContinue
$features = @(
  'Containers',
  'Containers-DisposableClientVM',
  'Microsoft-Hyper-V-All',
  'Microsoft-Hyper-V-Hypervisor',
  'VirtualMachinePlatform',
  'HypervisorPlatform'
) | ForEach-Object {
  $f = Get-CimInstance Win32_OptionalFeature -ErrorAction SilentlyContinue | Where-Object Name -eq $_
  [ordered]@{ name = $_; installState = if ($f) { [int]$f.InstallState } else { $null }; present = [bool]$f }
}

$services = @('vmms', 'vmcompute', 'hvhost', 'LxssManager') | ForEach-Object {
  $s = Get-Service -Name $_ -ErrorAction SilentlyContinue
  [ordered]@{ name = $_; exists = [bool]$s; status = if ($s) { [string]$s.Status } else { '' }; startType = if ($s) { [string]$s.StartType } else { '' } }
}

$sandboxExe = Test-Path -LiteralPath 'C:\Windows\System32\WindowsSandbox.exe'
$sandboxClient = Test-Path -LiteralPath 'C:\Windows\System32\WindowsSandboxClient.exe'
$hyperVService = [bool](Get-Service vmms -ErrorAction SilentlyContinue)
$wsl = [bool](Get-Command wsl.exe -ErrorAction SilentlyContinue)
$build = [int]$os.BuildNumber

$reasons = @()
$verdict = 'not-ready'
if ($build -lt 19041) { $reasons += '系统版本低于 Windows 10 2004，作为生产基线已过旧' }
if (-not $sandboxExe -and -not $hyperVService) { $reasons += 'Windows Sandbox 与 Hyper-V 角色都未启用' }
if ($sandboxExe -or $hyperVService) { $verdict = 'feature-present' }
if ($build -ge 19041 -and ($sandboxExe -or $hyperVService)) { $verdict = 'ready-for-poc' }
if ($cs.HypervisorPresent) { $reasons += '已检测到 Hypervisor；启用 Sandbox/Hyper-V 前需确认嵌套虚拟化' }
if (-not $cpu.VirtualizationFirmwareEnabled) { $reasons += '固件虚拟化标志为 False；可能是 Hypervisor/VBS 已接管，也可能 BIOS 未开虚拟化' }

$result = [ordered]@{
  checkedAt = (Get-Date).ToString('o')
  host = [ordered]@{
    manufacturer = [string]$cs.Manufacturer
    model = [string]$cs.Model
    hypervisorPresent = [bool]$cs.HypervisorPresent
    totalMemoryGB = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
    logicalProcessors = [int]$cs.NumberOfLogicalProcessors
  }
  os = [ordered]@{
    caption = [string]$os.Caption
    version = [string]$os.Version
    build = $build
    architecture = [string]$os.OSArchitecture
  }
  cpu = [ordered]@{
    name = [string]$cpu.Name
    virtualizationFirmwareEnabled = [bool]$cpu.VirtualizationFirmwareEnabled
    vmMonitorModeExtensions = [bool]$cpu.VMMonitorModeExtensions
  }
  disk = [ordered]@{
    cFreeGB = if ($systemDrive) { [math]::Round($systemDrive.Free / 1GB, 1) } else { $null }
  }
  features = $features
  services = $services
  sandbox = [ordered]@{
    windowsSandboxExe = $sandboxExe
    windowsSandboxClientExe = $sandboxClient
    hyperVService = $hyperVService
    wslExe = $wsl
  }
  verdict = $verdict
  reasons = $reasons
  recommendation = @(
    'R3-A PoC 优先 Hyper-V；Windows Sandbox 仅作为一次性不可信任务候选',
    '验证机建议升级到 Windows 10 22H2 或 Windows 11 后再作为生产基线',
    '启用 Hyper-V/Sandbox 前确认 BIOS 虚拟化与 Hypervisor 嵌套虚拟化',
    'R3-B RTC 延后，不把当前隐藏桌面直接串流当作隔离'
  )
}

$json = $result | ConvertTo-Json -Depth 8
Set-Content -LiteralPath $OutputPath -Value $json -Encoding UTF8
$json
if ($verdict -eq 'not-ready') { exit 2 }
