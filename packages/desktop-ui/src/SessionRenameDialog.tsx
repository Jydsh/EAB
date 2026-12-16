import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons'
import { trapOverlayTab } from './overlayTrap'

interface SessionRenameDialogProps {
  title: string
  busy?: boolean
  error?: string
  onClose: () => void
  onRename: (title: string) => void
}

/**
 * 对话头标题旁那颗铅笔打开的卡片：一张窄卡、只有一个输入框。
 * 打开即全选当前名字，和豆包那张「编辑对话名称」一致；Esc 与遮罩点击都收层。
 */
export function SessionRenameDialog(props: SessionRenameDialogProps) {
  const [title, setTitle] = useState(props.title)
  const [localError, setLocalError] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    // 等一帧再聚焦并全选：React 的 autoFocus 之后紧接着的 select 会被下一次渲染冲掉。
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  useEffect(() => {
    const closeByKeyboard = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || props.busy) return
      event.preventDefault()
      event.stopPropagation()
      props.onClose()
    }
    window.addEventListener('keydown', closeByKeyboard, true)
    return () => window.removeEventListener('keydown', closeByKeyboard, true)
  }, [props.busy, props.onClose])

  function submit() {
    const clean = title.trim()
    if (!clean) {
      setLocalError('对话名称不能为空')
      return
    }
    if (clean === props.title) {
      props.onClose()
      return
    }
    setLocalError('')
    props.onRename(clean)
  }

  return (
    <div
      className="eab-dialog-layer is-session-rename"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !props.busy) props.onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !props.busy) {
          event.stopPropagation()
          props.onClose()
        }
      }}
    >
      <section
        className="session-rename-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-rename-title"
        onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}
      >
        <header className="session-rename-head">
          <h2 id="session-rename-title">编辑对话名称</h2>
          <button type="button" className="icon-button" aria-label="关闭" disabled={props.busy} onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>
        <input
          ref={inputRef}
          value={title}
          maxLength={60}
          autoFocus
          aria-label="对话名称"
          aria-invalid={Boolean(localError || props.error)}
          onChange={(event) => {
            setTitle(event.target.value)
            setLocalError('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !props.busy) {
              event.preventDefault()
              submit()
            }
          }}
        />
        {(localError || props.error) && <p className="session-rename-error" role="alert">{localError || props.error}</p>}
        <footer className="session-rename-foot">
          <button type="button" disabled={props.busy} onClick={props.onClose}>取消</button>
          <button type="button" className="primary" disabled={props.busy || !title.trim()} onClick={submit}>
            {props.busy && <span className="spinner small" />}
            确定
          </button>
        </footer>
      </section>
    </div>
  )
}
