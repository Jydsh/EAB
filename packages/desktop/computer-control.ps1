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

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);

  // 按进程主窗口枚举会漏掉「一个进程多个窗口」和对话框（保存框、确认框都不是主窗口）。
  // 这里直接用 EnumWindows 把所有可见且有标题的顶层窗口都收进来。
  public static IntPtr[] TopWindows() {
    System.Collections.Generic.List<IntPtr> found = new System.Collections.Generic.List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr extra) {
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // GW_OWNER：跳过工具窗/属主弹窗
      StringBuilder title = new StringBuilder(256);
      if (GetWindowText(hWnd, title, 256) <= 0) return true;
      found.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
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
    foreach ($handle in [EabWin]::TopWindows()) {
      $ptr = [IntPtr]$handle
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($ptr, $title, 512)
      if (-not $title.Length) { continue }
      $processId = [uint32]0
      [void][EabWin]::GetWindowThreadProcessId($ptr, [ref]$processId)
      $processName = ''
      try { $processName = (Get-Process -Id $processId -ErrorAction SilentlyContinue).ProcessName } catch { $processName = '' }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($ptr, [ref]$rect)
      $items += [pscustomobject]@{
        windowId = $handle.ToInt64()
        pid = [int]$processId
        process = $processName
        title = $title.ToString()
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

  # ── D11 AX-first：UIA 快照 + 控件动作（坐标只兜底） ──────────────────
  # 每条动作都是一次独立的 pwsh 进程，元素引用 e1… 靠「窗口内子节点下标路径」持久化到
  # %LOCALAPPDATA%\EAB\ax-cache\win-<窗口id>.json，下次进来按路径重新定位，路径对不上
  # 再用 AutomationId / 名称在窗口里搜一次。这样模型可以跨调用稳定地点同一个控件。
  $script:UiaOk = $false
  try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $script:AE = [System.Windows.Automation.AutomationElement]
    $script:TScope = [System.Windows.Automation.TreeScope]
    $script:UiaOk = $true
  } catch {
    $script:UiaOk = $false
  }
  $script:AxCacheDir = Join-Path $env:LOCALAPPDATA 'EAB\ax-cache'

  function Ax-ControlName($element) {
    try { return (([string]$element.Current.ControlType.ProgrammaticName) -replace '^ControlType\.', '') } catch { return 'Unknown' }
  }

  function Ax-PatternObject($element, $patternId, [ref]$holder) {
    if (-not $script:UiaOk) { return $false }
    $obj = $null
    try {
      if (-not $element.TryGetCurrentPattern($patternId, [ref]$obj)) { return $false }
    } catch {
      return $false
    }
    $holder.Value = $obj
    return $true
  }

  function Ax-Patterns($element) {
    $names = @()
    $pairs = @(
      @{ name = 'invoke'; id = [System.Windows.Automation.InvokePattern]::Pattern },
      @{ name = 'toggle'; id = [System.Windows.Automation.TogglePattern]::Pattern },
      @{ name = 'select'; id = [System.Windows.Automation.SelectionItemPattern]::Pattern },
      @{ name = 'expandCollapse'; id = [System.Windows.Automation.ExpandCollapsePattern]::Pattern },
      @{ name = 'value'; id = [System.Windows.Automation.ValuePattern]::Pattern },
      @{ name = 'scroll'; id = [System.Windows.Automation.ScrollPattern]::Pattern }
    )
    foreach ($pair in $pairs) {
      $holder = $null
      if (Ax-PatternObject $element $pair.id ([ref]$holder)) { $names += $pair.name }
    }
    return @($names)
  }

  function Ax-State($element) {
    $parts = @()
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder)) {
        $parts += 'toggle=' + [string]$holder.Current.ToggleState
      }
    } catch { }
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        if ($holder.Current.IsSelected) { $parts += 'selected' }
      }
    } catch { }
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$holder)) {
        $parts += 'expand=' + [string]$holder.Current.ExpandCollapseState
      }
    } catch { }
    return ($parts -join ',')
  }

  # 快照：从窗口元素往下按「子节点下标」编号，带上可用的 UIA 模式，供后续动作挑选。
  # 只收屏幕内、有名字或有可用模式或有焦点的元素，避免把整个骨架刷给模型。
  function Ax-Snapshot([IntPtr]$handle, [int]$maxElements, [int]$maxDepth) {
    $root = $script:AE::FromHandle($handle)
    if ($null -eq $root) { throw '这个窗口读不到界面结构（可能没有开启辅助功能）' }
    $items = New-Object System.Collections.ArrayList
    $stack = New-Object System.Collections.Stack
    $stack.Push(@{ node = $root; path = ''; depth = 0 })
    $trueCondition = [System.Windows.Automation.Condition]::TrueCondition
    while ($stack.Count -gt 0 -and $items.Count -lt $maxElements) {
      $frame = $stack.Pop()
      $element = $frame.node
      $children = @()
      try { $children = @($element.FindAll($script:TScope::Children, $trueCondition)) } catch { $children = @() }
      if ($frame.depth -lt $maxDepth) {
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $childPath = if ($frame.path) { "$($frame.path)/$i" } else { "$i" }
          $stack.Push(@{ node = $children[$i]; path = $childPath; depth = $frame.depth + 1 })
        }
      }
      if ($frame.depth -eq 0) { continue }
      $name = ''
      $autoId = ''
      $className = ''
      $typeName = 'Unknown'
      $offscreen = $true
      $enabled = $false
      $focusable = $false
      try {
        $current = $element.Current
        $name = [string]$current.Name
        $autoId = [string]$current.AutomationId
        $className = [string]$current.ClassName
        $offscreen = [bool]$current.IsOffscreen
        $enabled = [bool]$current.IsEnabled
        $focusable = [bool]$current.IsKeyboardFocusable
        $typeName = Ax-ControlName $element
      } catch {
        continue
      }
      if ($offscreen) { continue }
      $patterns = Ax-Patterns $element
      $informative = $name -match '\S'
      $interactive = ($patterns.Count -gt 0) -or $focusable
      $typed = $typeName -match '^(Button|CheckBox|RadioButton|ComboBox|Edit|Document|Hyperlink|ListItem|MenuItem|TabItem|TreeItem|Slider|Spinner|Text|List|Menu|Tab|ToolBar|DataGrid|DataItem|Table|Window|ToolTip|Pane)$'
      if (-not ($informative -or $interactive -or $typed)) { continue }
      $rect = $null
      try {
        $r = $element.Current.BoundingRectangle
        if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $rect = @{
            x = [int]$r.X
            y = [int]$r.Y
            width = [int][Math]::Max(0, $r.Width)
            height = [int][Math]::Max(0, $r.Height)
          }
        }
      } catch { $rect = $null }
      $valueText = $null
      try {
        $holder = $null
        if (Ax-PatternObject $element ([System.Windows.Automation.ValuePattern]::Pattern) ([ref]$holder)) {
          $valueText = [string]$holder.Current.Value
          if ($valueText.Length -gt 200) { $valueText = $valueText.Substring(0, 200) }
          # 密码框不回内容，只标记存在
          if ([bool]$holder.Current.IsPassword) { $valueText = '(密码)' }
        }
      } catch { $valueText = $null }
      $displayName = if ($name.Length -gt 80) { $name.Substring(0, 80) } else { $name }
      $items.Add([pscustomobject]@{
        ref = "e$($items.Count + 1)"
        path = $frame.path
        type = $typeName
        name = $displayName
        automationId = $autoId
        className = $className
        enabled = $enabled
        focusable = $focusable
        patterns = ($patterns -join ',')
        state = (Ax-State $element)
        bounds = $rect
        value = $valueText
      }) | Out-Null
    }
    return @($items)
  }

  function Ax-CachePath([int64]$windowId) { Join-Path $script:AxCacheDir ("win-$windowId.json") }

  function Ax-SaveCache([int64]$windowId, $elements) {
    New-Item -ItemType Directory -Force -Path $script:AxCacheDir | Out-Null
    $payload = @{
      windowId = $windowId
      capturedAt = (Get-Date).ToString('o')
      count = @($elements).Count
      elements = @($elements)
    }
    $payload | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Ax-CachePath $windowId) -Encoding UTF8
    # 快照只是「上一次看到的界面」，不清理会一直涨；只留最近 20 个窗口。
    try {
      Get-ChildItem -LiteralPath $script:AxCacheDir -Filter 'win-*.json' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 |
        Remove-Item -Force -ErrorAction SilentlyContinue
    } catch { }
  }

  function Ax-LoadItem([int64]$windowId, [string]$ref) {
    $path = Ax-CachePath $windowId
    if (-not (Test-Path -LiteralPath $path)) { throw '还没有这个窗口的界面快照，请先 axSnapshot' }
    $cache = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $hit = @($cache.elements | Where-Object { $_.ref -eq $ref }) | Select-Object -First 1
    if (-not $hit) { throw "快照里没有 $ref，请重新 axSnapshot" }
    return $hit
  }

  function Ax-LatestWindowId {
    if (-not (Test-Path -LiteralPath $script:AxCacheDir)) { return [int64]0 }
    $latest = Get-ChildItem -LiteralPath $script:AxCacheDir -Filter 'win-*.json' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { return [int64]0 }
    $number = [int64]0
    if ([int64]::TryParse(($latest.BaseName -replace '^win-', ''), [ref]$number)) { return $number }
    return [int64]0
  }

  function Ax-FromPath([IntPtr]$handle, [string]$path, [string]$autoId, [string]$name) {
    $root = $script:AE::FromHandle($handle)
    if ($null -eq $root) { throw '目标窗口读不到界面结构，请重新 axSnapshot' }
    $element = $root
    foreach ($segment in ($path -split '/')) {
      $children = @()
      try { $children = @($element.FindAll($script:TScope::Children, [System.Windows.Automation.Condition]::TrueCondition)) } catch { $children = @() }
      $index = [int]$segment
      if ($index -lt 0 -or $index -ge $children.Count) { $element = $null; break }
      $element = $children[$index]
    }
    if ($null -ne $element) {
      try {
        if ($autoId) {
          if ([string]$element.Current.AutomationId -eq $autoId) { return $element }
        } elseif ([string]$element.Current.Name -eq $name) {
          return $element
        }
      } catch { }
    }
    if ($autoId) {
      try {
        $byId = $root.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::AutomationIdProperty, $autoId)))
        if ($null -ne $byId) { return $byId }
      } catch { }
    }
    if ($name) {
      try {
        $byName = $root.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $name)))
        if ($null -ne $byName) { return $byName }
      } catch { }
    }
    throw '界面上已经找不到这个控件了，请重新 axSnapshot'
  }

  function Ax-Target {
    $windowId = [int64]$request.windowId
    if ($windowId -le 0) {
      $handle = Find-Window
      if ($handle -ne [IntPtr]::Zero) { $windowId = $handle.ToInt64() }
    }
    if ($windowId -le 0) { $windowId = Ax-LatestWindowId }
    if ($windowId -le 0) { throw '不知道要操作哪个窗口：请先 axSnapshot，或传 windowId' }
    $handle = [IntPtr]$windowId
    if (-not [EabWin]::IsWindowVisible($handle)) { throw '目标窗口已经关闭，请重新 axSnapshot' }
    $ref = ([string]$request.ref).Trim()
    if (-not $ref) { throw '需要 ref（axSnapshot 里给的元素编号，如 e3）' }
    $item = Ax-LoadItem $windowId $ref
    $element = Ax-FromPath $handle ([string]$item.path) ([string]$item.automationId) ([string]$item.name)
    return @{ windowId = $windowId; handle = $handle; item = $item; element = $element }
  }

  function Ax-Result($target, [string]$via, [hashtable]$extra) {
    $payload = @{
      ok = $true
      via = $via
      ref = $target.item.ref
      controlType = $target.item.type
      name = $target.item.name
      automationId = $target.item.automationId
      windowId = $target.windowId
    }
    if ($extra) { foreach ($key in $extra.Keys) { $payload[$key] = $extra[$key] } }
    return $payload
  }

  function Ax-RequireUia {
    if (-not $script:UiaOk) { Reply @{ ok = $false; error = '这台机器没有可用的 UI 自动化组件（UIA），请改用截图 + 坐标操作' } }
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
    'axSnapshot' {
      Ax-RequireUia
      $handle = Find-Window
      if ($handle -eq [IntPtr]::Zero) {
        $foreground = [EabWin]::GetForegroundWindow()
        if ($foreground -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
        $handle = $foreground
      }
      $maxElements = [int]$request.maxElements
      if ($maxElements -le 0) { $maxElements = 120 }
      if ($maxElements -gt 400) { $maxElements = 400 }
      $maxDepth = [int]$request.depth
      if ($maxDepth -le 0) { $maxDepth = 12 }
      if ($maxDepth -gt 30) { $maxDepth = 30 }
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($handle, $title, 512)
      $elements = Ax-Snapshot $handle $maxElements $maxDepth
      $windowId = $handle.ToInt64()
      Ax-SaveCache $windowId $elements
      Reply @{
        ok = $true
        windowId = $windowId
        title = $title.ToString()
        count = @($elements).Count
        truncated = (@($elements).Count -ge $maxElements)
        maxDepth = $maxDepth
        hint = '优先用 axInvoke / axSetValue / axFocus / axSelect 按 ref 操作；ref 失效时重新 axSnapshot'
        elements = @($elements)
      }
    }
    'axFocus' {
      Ax-RequireUia
      $target = Ax-Target
      $target.element.SetFocus()
      Start-Sleep -Milliseconds 60
      Reply (Ax-Result $target 'focus' $null)
    }
    'axSetValue' {
      Ax-RequireUia
      $target = Ax-Target
      $text = [string]$request.text
      $holder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.ValuePattern]::Pattern) ([ref]$holder)) {
        $valuePattern = $holder -as [System.Windows.Automation.ValuePattern]
        if ($null -ne $valuePattern -and -not [bool]$valuePattern.Current.IsReadOnly) {
          $valuePattern.SetValue($text)
          Start-Sleep -Milliseconds 60
          Reply (Ax-Result $target 'value' @{ chars = $text.Length })
        }
      }
      # 没有 ValuePattern（比如网页编辑器、某些 Win32 输入框）：聚焦后粘贴，仍不走坐标。
      $target.element.SetFocus()
      Start-Sleep -Milliseconds 120
      $previous = ''
      $hadText = $false
      try { $previous = [System.Windows.Forms.Clipboard]::GetText(); $hadText = $true } catch { $hadText = $false }
      [System.Windows.Forms.Clipboard]::SetText($text)
      Start-Sleep -Milliseconds 80
      Send-Combo 'ctrl+v'
      Start-Sleep -Milliseconds 500
      try {
        if ($hadText -and $previous) { [System.Windows.Forms.Clipboard]::SetText($previous) } else { [System.Windows.Forms.Clipboard]::Clear() }
      } catch { }
      Reply (Ax-Result $target 'paste' @{ chars = $text.Length })
    }
    'axToggle' {
      Ax-RequireUia
      $target = Ax-Target
      $holder = $null
      if (-not (Ax-PatternObject $target.element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder))) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref)（$($target.item.type)）不支持勾选切换" }
      }
      $togglePattern = $holder -as [System.Windows.Automation.TogglePattern]
      $togglePattern.Toggle()
      Start-Sleep -Milliseconds 60
      Reply (Ax-Result $target 'toggle' @{ state = [string]$togglePattern.Current.ToggleState })
    }
    'axSelect' {
      Ax-RequireUia
      $target = Ax-Target
      $option = ([string]$request.option).Trim()
      if (-not $option) { Reply @{ ok = $false; error = 'axSelect 需要 option（要选中的项目名）' } }
      $holder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 60
        Reply (Ax-Result $target 'selectItem' @{ option = $target.item.name })
      }
      $expandHolder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$expandHolder)) {
        $expand = $expandHolder -as [System.Windows.Automation.ExpandCollapsePattern]
        if ([string]$expand.Current.ExpandCollapseState -ne 'Expanded') { $expand.Expand(); Start-Sleep -Milliseconds 260 }
      }
      $byName = $null
      try {
        $byName = $target.element.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $option)))
      } catch { $byName = $null }
      if ($null -eq $byName) {
        try {
          $byName = $target.element.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $option, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)))
        } catch { $byName = $null }
      }
      if ($null -eq $byName) { Reply @{ ok = $false; error = "下拉里没有找到「$option」，先 axSnapshot 看 items" } }
      $itemHolder = $null
      if (Ax-PatternObject $byName ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 60
        Reply (Ax-Result $target 'selectItem' @{ option = $option })
      }
      try { $byName.SetFocus() } catch { }
      Start-Sleep -Milliseconds 80
      Reply (Ax-Result $target 'selectFocus' @{ option = $option; note = '项目不支持 SelectionItemPattern，只做了聚焦，请确认是否选中' })
    }
    'axInvoke' {
      Ax-RequireUia
      $target = Ax-Target
      $element = $target.element
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
        $invoke = $holder -as [System.Windows.Automation.InvokePattern]
        $invoke.Invoke()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'invoke' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder)) {
        $toggle = $holder -as [System.Windows.Automation.TogglePattern]
        $toggle.Toggle()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'toggle' @{ state = [string]$toggle.Current.ToggleState })
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'selectItem' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$holder)) {
        $expand = $holder -as [System.Windows.Automation.ExpandCollapsePattern]
        if ([string]$expand.Current.ExpandCollapseState -eq 'Expanded') { $expand.Collapse() } else { $expand.Expand() }
        Start-Sleep -Milliseconds 260
        Reply (Ax-Result $target 'expandCollapse' @{ state = [string]$expand.Current.ExpandCollapseState })
      }
      # 坐标兜底：控件没有任何可用模式（自绘按钮、部分网页元素）时点它的中心。
      $rect = $element.Current.BoundingRectangle
      if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref) 既不支持 UIA 动作、也没有可点区域，请改用截图坐标点击" }
      }
      $cx = [int]($rect.X + $rect.Width / 2)
      $cy = [int]($rect.Y + $rect.Height / 2)
      Move-Cursor $cx $cy
      Click-Button 'left' 1
      Start-Sleep -Milliseconds 120
      Reply (Ax-Result $target 'coords' @{ fallback = $true; x = $cx; y = $cy })
    }
    'axClick' {
      Ax-RequireUia
      $target = Ax-Target
      $element = $target.element
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
        $invoke = $holder -as [System.Windows.Automation.InvokePattern]
        $invoke.Invoke()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'invoke' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'selectItem' $null)
      }
      $rect = $element.Current.BoundingRectangle
      if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref) 没有可点区域，请先 axSnapshot 换一个 ref" }
      }
      $cx = [int]($rect.X + $rect.Width / 2)
      $cy = [int]($rect.Y + $rect.Height / 2)
      Move-Cursor $cx $cy
      Click-Button ([string]$request.button) ([int]$request.count)
      Start-Sleep -Milliseconds 120
      Reply (Ax-Result $target 'coords' @{ fallback = $true; x = $cx; y = $cy })
    }
    default {
      Reply @{ ok = $false; error = "不支持的电脑操作：$action" }
    }
  }
} catch {
  Reply @{ ok = $false; error = $_.Exception.Message }
}
