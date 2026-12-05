# D9：读取当前前台控件里被选中的文字（UIA TextPattern）。
#
# 两种用法：
#   1. 一次性：powershell -File launcher-context.ps1        → 输出一行 JSON 后退出
#   2. 常驻：  powershell -File launcher-context.ps1 -Serve  → 从 stdin 逐行读 "sel"，
#      每次回一行 JSON。桌面端启动后常驻一个，热键时省掉 PowerShell 冷启动（约 500ms）。
#
# 只读、不改剪贴板、不注入键盘事件；读不到就输出 {"selection":""}，由主进程回退剪贴板。
[CmdletBinding()]
param(
  [int]$MaxLength = 4000,
  [switch]$Serve
)

$ErrorActionPreference = 'Stop'
$uiaReady = $true
try {
  Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
  Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
} catch {
  $uiaReady = $false
}

function Get-FocusedSelection {
  param([int]$Limit)
  if (-not $uiaReady) { return $null }
  try {
    $element = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $element) { return $null }
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
    if ($null -eq $pattern) { return $null }
    $ranges = $pattern.GetSelection()
    if ($null -eq $ranges -or $ranges.Length -eq 0) { return $null }
    $parts = @()
    foreach ($range in $ranges) {
      $value = $range.GetText($Limit)
      if ($value) { $parts += $value }
    }
    $text = ($parts -join "`n").Trim()
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    if ($text.Length -gt $Limit) { $text = $text.Substring(0, $Limit) }
    return $text
  } catch {
    return $null
  }
}

function Emit-Selection {
  param([int]$Limit)
  $text = Get-FocusedSelection -Limit $Limit
  if ([string]::IsNullOrEmpty($text)) {
    '{"selection":"","source":""}'
  } else {
    @{ selection = $text; source = 'uia' } | ConvertTo-Json -Compress
  }
}

if ($Serve) {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $command = $line.Trim().ToLowerInvariant()
    if ($command -eq 'quit') { break }
    if ($command -eq 'sel') {
      try {
        Emit-Selection -Limit $MaxLength
      } catch {
        '{"selection":"","source":""}'
      }
      [Console]::Out.Flush()
    }
  }
  exit 0
}

$result = Emit-Selection -Limit $MaxLength
$result
exit 0
