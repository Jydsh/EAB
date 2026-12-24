import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { Icon } from './Icons'
import { trapOverlayTab } from './overlayTrap'

interface ExpertImportDialogProps {
  busy?: boolean
  error?: string
  onClose: () => void
  onImport: (payload: Record<string, unknown>) => void
}

type ImportMode = 'text' | 'url'

/** 专家模板导入弹窗：粘贴 JSON / Markdown / CSV / 纯文本，或填外部链接；解析与校验都在服务端。 */
export function ExpertImportDialog(props: ExpertImportDialogProps) {
  const [mode, setMode] = useState<ImportMode>('text')
  const [text, setText] = useState('')
  const [url, setUrl] = useState('')
  const [fileName, setFileName] = useState('')
  const [localError, setLocalError] = useState('')
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const urlRef = useRef<HTMLInputElement | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  async function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > 1_000_000) {
      setLocalError('文件过大（限 1MB）')
      return
    }
    let fileText: string
    try {
      fileText = await file.text()
    } catch {
      setLocalError('读取文件失败')
      return
    }
    // 不再要求 JSON：文件名交给服务端按后缀识别 Markdown / CSV / JSONL。
    setText(fileText)
    setFileName(file.name)
    setMode('text')
    setLocalError('')
  }

  useEffect(() => {
    const frame = requestAnimationFrame(() => (mode === 'text' ? areaRef.current : urlRef.current)?.focus())
    return () => cancelAnimationFrame(frame)
  }, [mode])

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
    if (mode === 'url') {
      const link = url.trim()
      if (!link) {
        setLocalError('请填写模板链接')
        return
      }
      setLocalError('')
      props.onImport({ url: link })
      return
    }
    const raw = text.trim()
    if (!raw) {
      setLocalError('请先粘贴或载入模板内容')
      return
    }
    setLocalError('')
    props.onImport({ text: raw, ...(fileName ? { filename: fileName } : {}) })
  }

  const canSubmit = props.busy ? false : mode === 'url' ? Boolean(url.trim()) : Boolean(text.trim())

  return (
    <div
      className="eab-dialog-layer is-expert-import"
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
        className="expert-import-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="expert-import-title"
        onKeyDown={(event) => trapOverlayTab(event, event.currentTarget)}
      >
        <header className="expert-import-head">
          <h2 id="expert-import-title">导入专家模板</h2>
          <button type="button" className="icon-button" aria-label="关闭" disabled={props.busy} onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>
        <div className="expert-import-tabs">
          <button type="button" className={`expert-import-tab${mode === 'text' ? ' is-on' : ''}`} onClick={() => setMode('text')}>
            粘贴内容
          </button>
          <button type="button" className={`expert-import-tab${mode === 'url' ? ' is-on' : ''}`} onClick={() => setMode('url')}>
            链接
          </button>
        </div>
        {mode === 'text' ? (
          <>
            <textarea
              ref={areaRef}
              value={text}
              rows={8}
              aria-label="模板内容"
              placeholder='{"name":"角色名","description":"职责","prompt":"角色提示词","skills":["技能"],"tools":["工具 id"]}'
              onChange={(event) => {
                setText(event.target.value)
                setFileName('')
                setLocalError('')
              }}
            />
            <div className="expert-import-file-row">
              <button type="button" onClick={() => fileRef.current?.click()}>选择本地文件</button>
              <input
                ref={fileRef}
                type="file"
                accept=".json,.jsonl,.md,.markdown,.csv,.tsv,.txt,application/json,text/markdown,text/csv,text/plain"
                hidden
                onChange={onFileChange}
              />
            </div>
          </>
        ) : (
          <input
            ref={urlRef}
            type="url"
            value={url}
            aria-label="模板链接"
            placeholder="https://example.com/agent.json"
            onChange={(event) => {
              setUrl(event.target.value)
              setLocalError('')
            }}
          />
        )}
        {(localError || props.error) && <p className="expert-import-error" role="alert">{localError || props.error}</p>}
        <footer className="expert-import-foot">
          <button type="button" disabled={props.busy} onClick={props.onClose}>取消</button>
          <button type="button" className="primary" disabled={!canSubmit} onClick={submit}>
            {props.busy && <span className="spinner small" />}
            导入
          </button>
        </footer>
      </section>
    </div>
  )
}
