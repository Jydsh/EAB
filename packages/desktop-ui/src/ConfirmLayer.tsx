import { useEffect, useRef } from 'react'
import { Icon } from './Icons'
import { trapOverlayTab } from './overlayTrap'

interface ConfirmLayerProps {
  open: boolean
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  busy?: boolean
  tone?: 'danger' | 'normal'
  onCancel: () => void
  onConfirm: () => void
}

export function ConfirmLayer(props: ConfirmLayerProps) {
  const cardRef = useRef<HTMLElement | null>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)

  // 关闭态持续记下「最近一次拿到焦点的元素」：层内的取消按钮带 autoFocus，会在打开瞬间
  // 抢走焦点，所以等打开之后再读 activeElement 读到的是层内按钮，关闭时它已随层卸载。
  useEffect(() => {
    if (props.open) return
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      if (!target || target.closest('.eab-confirm-card')) return
      triggerRef.current = target
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [props.open])

  // 关闭后把焦点还给打开它的控件；触发控件若已不在 DOM（随菜单/弹层卸载），什么都不做，
  // 交给调用方自己的回焦逻辑。
  useEffect(() => {
    if (props.open) {
      wasOpenRef.current = true
      return
    }
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    const trigger = triggerRef.current
    triggerRef.current = null
    if (!trigger) return
    setTimeout(() => {
      if (trigger.isConnected && !document.querySelector('.eab-confirm-card')) trigger.focus()
    }, 0)
  }, [props.open])

  if (!props.open) return null
  return (
    <div
      className="eab-dialog-layer is-confirm"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="eab-confirm-title"
      aria-describedby="eab-confirm-message"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !props.busy) props.onCancel()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          // 确认层是最上层模态：Esc 只关这一层，不再往上传给面板 / 页面的 Esc 处理。
          event.stopPropagation()
          if (!props.busy) props.onCancel()
          return
        }
        trapOverlayTab(event, cardRef.current)
      }}
    >
      <section className="eab-confirm-card" ref={cardRef}>
        <div className={`eab-confirm-icon${props.tone === 'danger' ? ' is-danger' : ''}`}>
          <Icon name={props.tone === 'danger' ? 'alert' : 'chat'} />
        </div>
        <h2 id="eab-confirm-title">{props.title}</h2>
        <p id="eab-confirm-message">{props.message}</p>
        <div className="eab-confirm-actions">
          <button type="button" autoFocus disabled={props.busy} onClick={props.onCancel}>
            {props.cancelLabel || '返回'}
          </button>
          <button
            type="button"
            className={props.tone === 'danger' ? 'danger' : 'primary'}
            disabled={props.busy}
            onClick={props.onConfirm}
          >
            {props.busy && <span className="spinner small" />}
            {props.busy ? '处理中…' : (props.confirmLabel || '确认')}
          </button>
        </div>
      </section>
    </div>
  )
}
