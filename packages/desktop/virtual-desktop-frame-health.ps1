# 预览抓帧健康状态：连续失败的计数与宿主状态只放在这里，方便独立测试。
# 单位是“帧请求”，不是“窗口”：一次整桌面请求可能包含多个失败窗口。
$script:EabFrameFailureStreak = 0
$script:EabFrameState = 'ready'
$script:EabFrameLastError = ''
$script:EabFrameFailureThreshold = 3

function Reset-EabFrameHealth {
  $script:EabFrameFailureStreak = 0
  $script:EabFrameState = 'ready'
  $script:EabFrameLastError = ''
}

function Set-EabFrameHealthFailure {
  param([string]$Message = '预览抓帧失败')
  $script:EabFrameFailureStreak = [int]$script:EabFrameFailureStreak + 1
  $script:EabFrameLastError = $Message
  if ($script:EabFrameFailureStreak -ge $script:EabFrameFailureThreshold) {
    $script:EabFrameState = 'failed'
  } else {
    $script:EabFrameState = 'degraded'
  }
}

function Set-EabFrameHealthSuccess {
  param([int]$UnavailableCount = 0)
  $script:EabFrameFailureStreak = 0
  $script:EabFrameLastError = ''
  if ($UnavailableCount -gt 0) {
    # 有窗口抓不到但整帧还有可用内容：保持降级，不算连续失败。
    $script:EabFrameState = 'degraded'
    $script:EabFrameLastError = "$UnavailableCount 个窗口暂不可见"
  } else {
    $script:EabFrameState = 'ready'
  }
}

function Get-EabFrameHealth {
  [pscustomobject]@{
    state = [string]$script:EabFrameState
    failureStreak = [int]$script:EabFrameFailureStreak
    failureThreshold = [int]$script:EabFrameFailureThreshold
    lastError = [string]$script:EabFrameLastError
  }
}
