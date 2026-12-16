import { useEffect, useRef, useState } from 'react'

interface SplitResizerProps {
  /** 分界线左侧是可调宽度的区域时用 left，右侧是可调宽度的区域时用 right。 */
  side: 'left' | 'right'
  value: number
  min: number
  max: number
  label: string
  onChange: (value: number) => void
  onCommit?: (value: number) => void
}

/**
 * 桌面端分界线：默认只保留 1px 结构线，悬停 / 拖拽 / 键盘聚焦时出现中心胶囊。
 * 交互语义与服务端 `file-split-resizer` 一致：pointer 捕获、Arrow 步进、Home/End 到边界。
 */
export function SplitResizer(props: SplitResizerProps) {
  const dragRef = useRef<{ pointerId: number; startX: number; startValue: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const latestRef = useRef(props.value)
  latestRef.current = props.value
  // 指针移动后 React 可能还没重渲染，松手时不能依赖 latestRef，先用本次拖拽算出的值兜底。
  const pendingRef = useRef<number | null>(null)

  const clamp = (value: number) => Math.round(Math.min(props.max, Math.max(props.min, value)))

  useEffect(() => () => {
    document.body.classList.remove('is-resizing-split')
  }, [])

  function finish(pointerId?: number) {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    document.body.classList.remove('is-resizing-split')
    if (pointerId !== undefined) {
      try {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
      } catch {
        // 忽略失焦失败。
      }
    }
    props.onCommit?.(pendingRef.current ?? latestRef.current)
    pendingRef.current = null
  }

  return (
    <button
      type="button"
      className={`layout-resizer is-${props.side}${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuenow={Math.round(props.value)}
      aria-valuemin={props.min}
      aria-valuemax={Math.round(props.max)}
      title={`${props.label}（拖动调整，键盘 ← → 微调）`}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startValue: props.value }
        pendingRef.current = props.value
        setDragging(true)
        document.body.classList.add('is-resizing-split')
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          // 合成事件或指针已释放时捕获会失败，拖拽仍按事件坐标继续。
        }
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const delta = event.clientX - drag.startX
        const next = props.side === 'left' ? drag.startValue + delta : drag.startValue - delta
        const clamped = clamp(next)
        pendingRef.current = clamped
        props.onChange(clamped)
      }}
      onPointerUp={(event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return
        try {
          event.currentTarget.releasePointerCapture(event.pointerId)
        } catch {
          // 指针已释放。
        }
        finish(event.pointerId)
      }}
      onPointerCancel={() => finish()}
      onLostPointerCapture={() => {
        if (dragRef.current) finish()
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 32 : 16
        let next = props.value
        if (event.key === 'ArrowLeft') next += props.side === 'left' ? -step : step
        else if (event.key === 'ArrowRight') next += props.side === 'left' ? step : -step
        else if (event.key === 'Home') next = props.side === 'left' ? props.min : props.max
        else if (event.key === 'End') next = props.side === 'left' ? props.max : props.min
        else return
        event.preventDefault()
        const clamped = clamp(next)
        props.onChange(clamped)
        props.onCommit?.(clamped)
      }}
    />
  )
}
