$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\packages\desktop\virtual-desktop-frame-health.ps1')
$out = [ordered]@{ verdict = 'failed'; steps = @() }
try {
  Reset-EabFrameHealth
  $initial = Get-EabFrameHealth
  if ($initial.state -ne 'ready' -or $initial.failureStreak -ne 0) { throw '初始状态不是 ready/0' }
  $out.steps += @{ name = 'initial'; health = $initial }

  Set-EabFrameHealthFailure 'simulated-1'
  $first = Get-EabFrameHealth
  if ($first.state -ne 'degraded' -or $first.failureStreak -ne 1) { throw '第一次失败后状态不对' }
  $out.steps += @{ name = 'failure-1'; health = $first }

  Set-EabFrameHealthFailure 'simulated-2'
  $second = Get-EabFrameHealth
  if ($second.state -ne 'degraded' -or $second.failureStreak -ne 2) { throw '第二次失败后状态不对' }
  $out.steps += @{ name = 'failure-2'; health = $second }

  Set-EabFrameHealthFailure 'simulated-3'
  $third = Get-EabFrameHealth
  if ($third.state -ne 'failed' -or $third.failureStreak -ne 3) { throw '第三次失败后没有转 failed' }
  $out.steps += @{ name = 'failure-3'; health = $third }

  Set-EabFrameHealthSuccess 2
  $degraded = Get-EabFrameHealth
  if ($degraded.state -ne 'degraded' -or $degraded.failureStreak -ne 0) { throw '部分窗口不可见没有转 degraded' }
  $out.steps += @{ name = 'partial-success'; health = $degraded }

  Set-EabFrameHealthSuccess 0
  $recovered = Get-EabFrameHealth
  if ($recovered.state -ne 'ready' -or $recovered.failureStreak -ne 0) { throw '恢复后没有回到 ready' }
  $out.steps += @{ name = 'recovered'; health = $recovered }
  $out.verdict = 'passed'
} catch {
  $out.error = $_.Exception.Message
} finally {
  $out | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $PSScriptRoot '..\.eab-dev\virtual-frame-health-state.json') -Encoding UTF8
  $out | ConvertTo-Json -Depth 6
  if ($out.verdict -ne 'passed') { exit 1 }
}
