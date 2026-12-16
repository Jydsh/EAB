import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons'
import { trapOverlayTab } from './overlayTrap'

interface ProjectRenameDialogProps {
  name: string
  origin: 'local' | 'cloud'
  busy: boolean
  error: string
  onClose: () => void
  onRename: (name: string) => void
}

/**
 * 项目改名只改 EAB 里的登记名：本机目录、云空间文件夹和已有会话都不动。
 * 和新建项目共用同一套确认卡节奏，Esc、遮罩点击和关闭按钮都遵守 busy 门闩。
 */
export function ProjectRenameDialog(props: ProjectRenameDialogProps) {
  const [name, setName] = useState(props.name)
  const [localError, setLocalError] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    // React 自动聚焦发生在首帧之后，紧接着的 select 可能被下一次渲染冲掉；
    // 等一帧再选，键盘用户打开就能直接改名。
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
    const clean = name.trim()
    if (!clean) {
      setLocalError('项目名称不能为空')
      return
    }
    if (clean === props.name) {
      props.onClose()
      return
    }
    setLocalError('')
    props.onRename(clean)
  }

  return (
    <div
      className="eab-dialog-layer is-project"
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
      <section className="eab-dialog project-dialog project-rename-dialog" role="dialog" aria-modal="true" aria-labelledby="project-rename-title" onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
        <header className="eab-dialog-head">
          <div>
            <span className="eab-dialog-kicker">RENAME PROJECT</span>
            <h2 id="project-rename-title">重命名项目</h2>
            <p>只改侧栏显示的项目名称，{props.origin === 'cloud' ? '云空间里的项目目录' : '这台电脑上的工作目录'}和已有对话都不动。</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" disabled={props.busy} onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>

        <div className="eab-dialog-body">
          <label className="schedule-field">
            <span>项目名称</span>
            <input
              ref={inputRef}
              value={name}
              maxLength={60}
              autoFocus
              placeholder="给项目起一个容易辨认的名字"
              onChange={(event) => {
                setName(event.target.value)
                setLocalError('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !props.busy) {
                  event.preventDefault()
                  submit()
                }
              }}
            />
          </label>

          {(localError || props.error) && <p className="project-dialog-error" role="alert">{localError || props.error}</p>}
        </div>

        <footer className="eab-dialog-foot">
          <button type="button" disabled={props.busy} onClick={props.onClose}>取消</button>
          <button type="button" className="primary" disabled={props.busy} onClick={submit}>
            {props.busy && <span className="spinner small" />}
            {props.busy ? '保存中…' : '保存'}
          </button>
        </footer>
      </section>
    </div>
  )
}
