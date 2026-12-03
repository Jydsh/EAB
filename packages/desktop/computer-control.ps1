param()
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Reply($payload) {
  $payload | ConvertTo-Json -Depth 8 -Compress
  exit 0
}

try {
  $raw = [Console]::In.ReadToEnd()
  if (-not $raw.Trim()) { Reply @{ ok = $false; error = '缺少操作参数' } }
  $request = $raw | ConvertFrom-Json
  $action = [string]$request.action

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class EabWin {
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out System.Drawing.Point point);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
'@

  $LEFTDOWN = 0x0002
  $LEFTUP = 0x0004
  $RIGHTDOWN = 0x0008
  $RIGHTUP = 0x0010
  $MIDDLEDOWN = 0x0020
  $MIDDLEUP = 0x0040
  $WHEEL = 0x0800
  $KEYUP = 0x0002

  function Get-TopWindows {
    $foreground = [EabWin]::GetForegroundWindow()
    $items = @()
    foreach ($process in Get-Process) {
      $handle = $process.MainWindowHandle
      if ($handle -eq 0) { continue }
      $ptr = [IntPtr]$handle
      if (-not [EabWin]::IsWindowVisible($ptr)) { continue }
      $title = [string]$process.MainWindowTitle
      if (-not $title) { continue }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($ptr, [ref]$rect)
      $items += [pscustomobject]@{
        windowId = $handle.ToInt64()
        pid = $process.Id
        process = $process.ProcessName
        title = $title
        x = $rect.Left
        y = $rect.Top
        width = [Math]::Max(0, $rect.Right - $rect.Left)
        height = [Math]::Max(0, $rect.Bottom - $rect.Top)
        active = ($ptr -eq $foreground)
      }
    }
    return @($items | Sort-Object -Property @{ Expression = 'active'; Descending = $true }, process)
  }

  function Find-Window {
    $windowId = [int64]($request.windowId)
    if ($windowId -gt 0) {
      $ptr = [IntPtr]$windowId
      if ([EabWin]::IsWindowVisible($ptr)) { return $ptr }
    }
    $pidValue = [int]($request.pid)
    if ($pidValue -gt 0) {
      $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
      if ($process -and $process.MainWindowHandle -ne 0) { return [IntPtr]$process.MainWindowHandle }
    }
    $needle = ([string]$request.window).Trim().ToLowerInvariant()
    if ($needle) {
      foreach ($window in Get-TopWindows) {
        if ($window.title.ToLowerInvariant().Contains($needle) -or $window.process.ToLowerInvariant().Contains($needle)) {
          return [IntPtr]$window.windowId
        }
      }
    }
    return [IntPtr]::Zero
  }

  function Get-VirtualKey([string]$name) {
    $key = $name.Trim().ToLowerInvariant()
    $map = @{
      'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'meta' = 0x5B;
      'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B;
      'space' = 0x20; 'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D;
      'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27;
      'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22;
      'capslock' = 0x14; 'numlock' = 0x90; 'scrolllock' = 0x91; 'printscreen' = 0x2C;
      'pause' = 0x13; 'apps' = 0x5D; 'menu' = 0x5D;
      '`' = 0xC0; '-' = 0xBD; '=' = 0xBB; '[' = 0xDB; ']' = 0xDD; '\' = 0xDC;
      ';' = 0xBA; "'" = 0xDE; ',' = 0xBC; '.' = 0xBE; '/' = 0xBF;
    }
    if ($map.ContainsKey($key)) { return [byte]$map[$key] }
    if ($key -match '^f(\d{1,2})$') {
      $n = [int]$Matches[1]
      if ($n -ge 1 -and $n -le 12) { return [byte](0x70 + $n - 1) }
    }
    if ($key.Length -eq 1) {
      $code = [int][char]([char]::ToUpperInvariant($key))
      if (($code -ge 48 -and $code -le 57) -or ($code -ge 65 -and $code -le 90)) { return [byte]$code }
    }
    throw "不支持的按键：$name"
  }

  function Send-Combo([string]$combo) {
    $parts = @($combo.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($parts.Count -eq 0) { throw '按键为空' }
    $virtualKeys = @($parts | ForEach-Object { Get-VirtualKey $_ })
    foreach ($vk in $virtualKeys) { [EabWin]::keybd_event($vk, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
    for ($i = $virtualKeys.Count - 1; $i -ge 0; $i--) {
      [EabWin]::keybd_event($virtualKeys[$i], 0, $KEYUP, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12
    }
  }

  function Move-Cursor([int]$x, [int]$y) {
    [void][EabWin]::SetCursorPos($x, $y)
    Start-Sleep -Milliseconds 30
  }

  function Click-Button([string]$button, [int]$count) {
    $down = $LEFTDOWN
    $up = $LEFTUP
    if ($button -eq 'right') { $down = $RIGHTDOWN; $up = $RIGHTUP }
    elseif ($button -eq 'middle') { $down = $MIDDLEDOWN; $up = $MIDDLEUP }
    $times = [Math]::Max(1, [Math]::Min(3, $count))
    for ($i = 0; $i -lt $times; $i++) {
      [EabWin]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 35
      [EabWin]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      if ($i -lt $times - 1) { Start-Sleep -Milliseconds 70 }
    }
  }

  switch ($action) {
    'windows' {
      $windows = Get-TopWindows
      Reply @{ ok = $true; windows = @($windows); count = $windows.Count }
    }
    'status' {
      $point = [System.Drawing.Point]::new(0, 0)
      [void][EabWin]::GetCursorPos([ref]$point)
      $foreground = [EabWin]::GetForegroundWindow()
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($foreground, $title, 512)
      Reply @{ ok = $true; cursor = @{ x = $point.X; y = $point.Y }; foreground = @{ windowId = $foreground.ToInt64(); title = $title.ToString() } }
    }
    'focus' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      [void][EabWin]::ShowWindow($window, 9)
      [void][EabWin]::SetForegroundWindow($window)
      Start-Sleep -Milliseconds 180
      Reply @{ ok = $true; windowId = $window.ToInt64() }
    }
    'window' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      $state = [string]$request.state
      if ($state -eq 'minimize') { [void][EabWin]::ShowWindow($window, 6) }
      elseif ($state -eq 'maximize') { [void][EabWin]::ShowWindow($window, 3) }
      elseif ($state -eq 'restore') { [void][EabWin]::ShowWindow($window, 9) }
      elseif ($state -eq 'close') { [void][EabWin]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
      else { Reply @{ ok = $false; error = "不支持的窗口状态：$state" } }
      Reply @{ ok = $true; windowId = $window.ToInt64(); state = $state }
    }
    'launch' {
      $target = [string]$request.target
      if (-not $target.Trim()) { Reply @{ ok = $false; error = 'launch 需要 target' } }
      $args = [string]$request.arguments
      $cwd = [string]$request.cwd
      $startArgs = @{}
      if ($args.Trim()) { $startArgs['ArgumentList'] = $args }
      if ($cwd.Trim()) { $startArgs['WorkingDirectory'] = $cwd }
      $started = Start-Process -FilePath $target -PassThru @startArgs
      Start-Sleep -Milliseconds 220
      Reply @{ ok = $true; pid = $started.Id; target = $target }
    }
    'move' {
      Move-Cursor ([int]$request.x) ([int]$request.y)
      Reply @{ ok = $true; x = [int]$request.x; y = [int]$request.y }
    }
    'click' {
      if ($null -ne $request.x -and $null -ne $request.y) { Move-Cursor ([int]$request.x) ([int]$request.y) }
      Click-Button ([string]$request.button) ([int]$request.count)
      Reply @{ ok = $true; button = [string]$request.button; count = [Math]::Max(1, [Math]::Min(3, [int]$request.count)) }
    }
    'drag' {
      $fromX = [int]$request.fromX
      $fromY = [int]$request.fromY
      $toX = [int]$request.toX
      $toY = [int]$request.toY
      Move-Cursor $fromX $fromY
      [EabWin]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
      $steps = 20
      for ($i = 1; $i -le $steps; $i++) {
        $x = [int]($fromX + (($toX - $fromX) * $i / $steps))
        $y = [int]($fromY + (($toY - $fromY) * $i / $steps))
        [void][EabWin]::SetCursorPos($x, $y)
        Start-Sleep -Milliseconds 18
      }
      [EabWin]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      Reply @{ ok = $true; from = @{ x = $fromX; y = $fromY }; to = @{ x = $toX; y = $toY } }
    }
    'scroll' {
      if ($null -ne $request.x -and $null -ne $request.y) { Move-Cursor ([int]$request.x) ([int]$request.y) }
      $notches = [int]$request.delta
      if ($notches -eq 0) { $notches = 3 }
      $notches = [Math]::Max(-30, [Math]::Min(30, $notches))
      [EabWin]::mouse_event($WHEEL, 0, 0, ($notches * 120), [UIntPtr]::Zero)
      Reply @{ ok = $true; delta = $notches }
    }
    'key' {
      $combo = [string]$request.key
      if (-not $combo.Trim()) { Reply @{ ok = $false; error = 'key 需要按键组合' } }
      Send-Combo $combo
      Reply @{ ok = $true; key = $combo }
    }
    'type' {
      $text = [string]$request.text
      if (-not $text) { Reply @{ ok = $false; error = 'type 需要 text' } }
      $old = ''
      $hadText = $false
      try {
        $old = [System.Windows.Forms.Clipboard]::GetText()
        $hadText = $true
      } catch {
        $hadText = $false
      }
      [System.Windows.Forms.Clipboard]::SetText($text)
      Start-Sleep -Milliseconds 80
      Send-Combo 'ctrl+v'
      Start-Sleep -Milliseconds 650
      if ($request.enter -eq $true) {
        Send-Combo 'enter'
        Start-Sleep -Milliseconds 80
      }
      try {
        if ($hadText -and $old) { [System.Windows.Forms.Clipboard]::SetText($old) }
        else { [System.Windows.Forms.Clipboard]::Clear() }
      } catch {
        # 剪贴板恢复失败不影响已完成的输入
      }
      Reply @{ ok = $true; chars = $text.Length; enter = ($request.enter -eq $true) }
    }
    'clipboardRead' {
      $text = ''
      try { $text = [System.Windows.Forms.Clipboard]::GetText() } catch { $text = '' }
      Reply @{ ok = $true; text = $text }
    }
    'clipboardWrite' {
      [System.Windows.Forms.Clipboard]::SetText([string]$request.text)
      Reply @{ ok = $true }
    }
    default {
      Reply @{ ok = $false; error = "不支持的电脑操作：$action" }
    }
  }
} catch {
  Reply @{ ok = $false; error = $_.Exception.Message }
}
