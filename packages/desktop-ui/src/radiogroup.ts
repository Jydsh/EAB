import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * 单选组（role=radiogroup）统一键盘模型：右/下 → 下一项，左/上 → 上一项，
 * Home/End 跳首末，首尾双向绕回。与原生 radio 一致，方向键即选中，无需回车。
 * 调用方需为单选按钮设置 roving tabIndex（选中项 0，其余 -1）。
 */
export function radioGroupKeyDown(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  const keys = ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End']
  if (!keys.includes(event.key)) return
  const nodes = container
    ? Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]')).filter((node) => !node.disabled)
    : []
  if (nodes.length === 0) return
  const focusIndex = nodes.findIndex((node) => node === document.activeElement)
  const checkedIndex = nodes.findIndex((node) => node.getAttribute('aria-checked') === 'true')
  const index = focusIndex >= 0 ? focusIndex : checkedIndex >= 0 ? checkedIndex : 0
  let next = index
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % nodes.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = index <= 0 ? nodes.length - 1 : index - 1
  else if (event.key === 'Home') next = 0
  else next = nodes.length - 1
  const target = nodes[next]
  event.preventDefault()
  target.focus()
  target.click()
  // 选中后服务端可能刷新整组（例如音色列表重排），一帧后把焦点收回到该项。
  window.requestAnimationFrame(() => {
    if (target.isConnected) target.focus()
  })
}
