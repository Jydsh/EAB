import type { KeyboardEvent } from 'react'

/** 浮层内可聚焦控件：排除禁用项与显式 tabindex=-1 的装饰节点。 */
export const OVERLAY_FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * aria-modal 浮层的 Tab 焦点陷阱：末尾再 Tab 回到首项，Shift+Tab 从首项绕到末项。
 * 焦点还在层外时（层没设 autoFocus，或刚被鼠标点到遮罩）按下 Tab 先把焦点收进层内，
 * 否则默认行为会把焦点交给层背后的控件。
 * 层内没有可用控件时（例如提交中按钮全禁用）不接管，避免把焦点锁死。
 * 返回 true 表示本次 Tab 已被接管。
 */
export function trapOverlayTab(event: KeyboardEvent, container: HTMLElement | null): boolean {
  if (event.key !== 'Tab' || !container) return false
  const items = Array.from(container.querySelectorAll<HTMLElement>(OVERLAY_FOCUSABLE)).filter(
    (item) => item.offsetParent !== null || item === document.activeElement,
  )
  if (items.length === 0) return false
  const first = items[0]
  const last = items[items.length - 1]
  const active = document.activeElement
  if (!active || !container.contains(active)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
    return true
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
    return true
  }
  if (event.shiftKey && active === first) {
    event.preventDefault()
    last.focus()
    return true
  }
  return false
}

/**
 * 打开浮层前记下当时聚焦的控件（就是触发它的那颗按钮）。
 * 在打开浮层的那次点击/快捷键里调用，不要放在渲染里。
 */
export function captureOverlayTrigger(): HTMLElement | null {
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body ? active : null
}

/** 收层后把焦点还回去；用户已经自己把焦点放到别处时不抢。 */
export function restoreOverlayTrigger(trigger: HTMLElement | null): void {
  // 收层时 DOM 还没重排完，等一拍再判断，否则读到的 activeElement 一定是那张正在消失的卡片。
  setTimeout(() => {
    const active = document.activeElement
    if (active && active !== document.body && document.contains(active)) return
    if (trigger && document.contains(trigger)) trigger.focus()
  }, 0)
}

/**
 * Esc 收层：叠层时只收最上面这一层（先 stopPropagation，避免把底下的层一起关掉），
 * 收完把焦点还给触发控件。返回 true 表示这次 Esc 已被本层处理。
 * 忙着的层（提交中）由调用方决定传什么 onClose，通常忙时传空实现即可。
 */
export function closeOverlayOnEscape(event: KeyboardEvent, onClose: () => void, trigger: HTMLElement | null = null): boolean {
  if (event.key !== 'Escape') return false
  event.stopPropagation()
  event.preventDefault()
  onClose()
  restoreOverlayTrigger(trigger)
  return true
}
