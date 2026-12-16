import { useEffect, useState } from 'react'
import { Icon } from './Icons'
import { trapOverlayTab } from './overlayTrap'

export type ProjectDraftOrigin = 'local' | 'cloud'

export interface ProjectDraftValue {
  name: string
  path: string
  instructions: string
}

interface ProjectDialogProps {
  origin: ProjectDraftOrigin
  deviceName: string
  busy: boolean
  error: string
  onClose: () => void
  onPickFolder: () => Promise<{ canceled: boolean; path: string; name?: string } | null>
  onCreate: (draft: ProjectDraftValue) => void
}

/** 取路径最后一段作为默认项目名，Windows 与 UNC 路径都按分隔符处理。 */
function folderName(path: string): string {
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || ''
}

/**
 * 新建项目弹层：云项目只填名字，由服务端在个人云空间建目录；
 * 本地项目由桌面主进程选目录，或直接粘贴那台电脑上的路径，服务端再让桌面桥校验。
 */
export function ProjectDialog(props: ProjectDialogProps) {
  const isCloud = props.origin === 'cloud'
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [instructions, setInstructions] = useState('')
  const [localError, setLocalError] = useState('')
  const [picking, setPicking] = useState(false)

  const canPick = Boolean(window.eabDesktop?.pickDirectory)

  useEffect(() => {
    const closeByKeyboard = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || props.busy || picking) return
      event.preventDefault()
      event.stopPropagation()
      props.onClose()
    }
    window.addEventListener('keydown', closeByKeyboard, true)
    return () => window.removeEventListener('keydown', closeByKeyboard, true)
  }, [props.busy, picking, props.onClose])

  async function pickFolder() {
    if (props.busy || picking) return
    setLocalError('')
    setPicking(true)
    try {
      const picked = await props.onPickFolder()
      if (!picked || picked.canceled) return
      setPath(picked.path)
      setName((current) => current.trim() ? current : (picked.name || folderName(picked.path)))
    } catch (error) {
      setLocalError((error as Error).message || '打开文件夹选择器失败')
    } finally {
      setPicking(false)
    }
  }

  function submit() {
    const cleanName = name.trim()
    const cleanPath = path.trim()
    if (isCloud && !cleanName) {
      setLocalError('请先给项目起个名字')
      return
    }
    if (!isCloud && !cleanPath) {
      setLocalError('请先选择项目工作目录')
      return
    }
    setLocalError('')
    props.onCreate({ name: cleanName, path: cleanPath, instructions: instructions.trim() })
  }

  return (
    <div
      className="eab-dialog-layer is-project"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !props.busy && !picking) props.onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !props.busy && !picking) {
          event.stopPropagation()
          props.onClose()
        }
      }}
    >
      <section className="eab-dialog project-dialog" role="dialog" aria-modal="true" aria-labelledby="project-dialog-title" onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
        <header className="eab-dialog-head">
          <div>
            <span className="eab-dialog-kicker">NEW PROJECT</span>
            <h2 id="project-dialog-title">{isCloud ? '新建云空间项目' : '新建项目'}</h2>
            <p>{isCloud ? '项目文件建在个人云空间，云电脑可直接执行。' : '项目目录留在这台电脑，对话与任务都按这里的文件执行。'}</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" disabled={props.busy || picking} onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>

        <div className="eab-dialog-body">
          <label className="schedule-field">
            <span>项目名称 {!isCloud && <em>可选</em>}</span>
            <input
              value={name}
              maxLength={60}
              autoFocus
              placeholder={isCloud ? '例如：市场调研' : '留空就用文件夹名，例如：官网重构'}
              onChange={(event) => {
                setName(event.target.value)
                setLocalError('')
              }}
            />
          </label>

          {!isCloud && (
            <div className="schedule-field project-folder-field">
              <span>工作目录</span>
              <div className="project-folder-row">
                <input
                  value={path}
                  placeholder="选择或粘贴这台电脑上的目录"
                  spellCheck={false}
                  onChange={(event) => {
                    setPath(event.target.value)
                    setLocalError('')
                  }}
                />
                <button
                  type="button"
                  className="project-folder-pick"
                  disabled={props.busy || picking || !canPick}
                  title={canPick ? '打开系统文件夹选择器' : '当前环境不支持选择本机文件夹'}
                  onClick={() => void pickFolder()}
                >
                  <Icon name="folder" />
                  {picking ? '选择中…' : '选择文件夹'}
                </button>
              </div>
              <small>只登记这台电脑上的目录，不会上传到服务器；目录是否存在、能否读写由桌面端校验。</small>
            </div>
          )}

          <label className="schedule-field">
            <span>项目指令 <em>可选</em></span>
            <textarea
              value={instructions}
              rows={4}
              maxLength={8000}
              placeholder="告诉 Agent 这个项目的长期规则、技术栈、交付标准或偏好。项目内所有对话和工作任务都会遵守。"
              onChange={(event) => setInstructions(event.target.value)}
            />
          </label>

          <div className="project-device-note">
            <Icon name={isCloud ? 'cloud' : 'folder'} />
            <div>
              <strong>{isCloud ? '个人云空间' : (props.deviceName || '本机')}</strong>
              <span>
                {isCloud
                  ? `文件保存在服务端 projects/${name.trim() || '<项目名>'}/，所有端共享。`
                  : '项目文件保存在这台电脑上；桌面端关闭或离线的项目不能执行。'}
              </span>
            </div>
          </div>

          {(localError || props.error) && <p className="project-dialog-error" role="alert">{localError || props.error}</p>}
        </div>

        <footer className="eab-dialog-foot">
          <button type="button" disabled={props.busy || picking} onClick={props.onClose}>取消</button>
          <button type="button" className="primary" disabled={props.busy || picking} onClick={submit}>
            {props.busy && <span className="spinner small" />}
            {props.busy ? '创建中…' : '创建'}
          </button>
        </footer>
      </section>
    </div>
  )
}
