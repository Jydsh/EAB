import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * 页签列表（role=tablist）统一键盘模型：左右方向键循环、Home/End 跳首末。
 * 先 focus 再 click，保证焦点与 aria-selected 落在同一项上；调用方需为页签设置
 * roving tabIndex（选中项 0，其余 -1），这样一组页签只占一个 Tab 位。
 */
export interface TablistKeyDownOptions {
  /** 换页签前的一次回调：需要区分「键盘切换」与「鼠标点击」的调用方在这里打标记。 */
  onNavigate?: () => void
}

export function tablistKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
  options?: TablistKeyDownOptions,
) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
  const nodes = container
    ? Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter((node) => !node.disabled)
    : []
  if (nodes.length === 0) return
  const focusIndex = nodes.findIndex((node) => node === document.activeElement)
  const selectedIndex = nodes.findIndex((node) => node.getAttribute('aria-selected') === 'true')
  const index = focusIndex >= 0 ? focusIndex : selectedIndex >= 0 ? selectedIndex : 0
  let next = index
  if (event.key === 'ArrowLeft') next = index <= 0 ? nodes.length - 1 : index - 1
  else if (event.key === 'ArrowRight') next = (index + 1) % nodes.length
  else if (event.key === 'Home') next = 0
  else next = nodes.length - 1
  event.preventDefault()
  options?.onNavigate?.()
  nodes[next].focus()
  nodes[next].click()
  // 有些面板挂载时把焦点吸到第一个输入框（例如安装来源的仓库地址），
  // 键盘切换后要把焦点收回到页签本身，否则后续方向键全部失效。
  const active = nodes[next]
  window.requestAnimationFrame(() => {
    if (active.isConnected) active.focus()
  })
}
