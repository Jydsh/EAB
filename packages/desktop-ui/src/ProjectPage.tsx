import { useEffect, useRef, useState } from 'react'
import type { EabClient, LocalProjectView, ProjectFileEntry, SessionSummary, WorkTaskArtifact } from './api'
import { Icon } from './Icons'
import { desktopBridge } from './desktop'
import { tablistKeyDown } from './tablist'
import { trapOverlayTab } from './overlayTrap'

interface ProjectArtifactView extends WorkTaskArtifact {
  taskTitle: string
  sessionTitle: string
  sortAt: number
}

interface ArtifactPreview {
  title: string
  meta: string
  kind: 'loading' | 'image' | 'text' | 'none'
  imageUrl?: string
  text?: string
  truncated?: boolean
  error?: string
}

interface ProjectPageProps {
  project: LocalProjectView
  sessions: SessionSummary[]
  client: EabClient
  onClose: () => void
  onOpenSession: (id: string) => void
  onNewChat: () => void
  onOpenFolder: () => void
  onOpenWorkspace: () => void
  onProjectUpdated?: (project: LocalProjectView) => void
}

type ProjectTab = 'chat' | 'files' | 'artifacts' | 'config'

export function ProjectPage({ project, sessions, client, onClose, onOpenSession, onNewChat, onOpenFolder, onOpenWorkspace, onProjectUpdated }: ProjectPageProps) {
  const isLocal = project.origin === 'local'
  const path = isLocal
    ? project.rootPath || project.projectPath || ''
    : project.projectPath || ''
  const sorted = [...sessions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const fileUsage = project.fileCount
    ? `${project.fileCount} 个 · ${formatBytes(project.fileBytes)}`
    : ''
  const [tab, setTab] = useState<ProjectTab>('chat')
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const [currentPath, setCurrentPath] = useState('')
  const [entries, setEntries] = useState<ProjectFileEntry[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesLoaded, setFilesLoaded] = useState(false)
  const [filesError, setFilesError] = useState('')
  const requestIdRef = useRef(0)
  const [artifacts, setArtifacts] = useState<ProjectArtifactView[]>([])
  const [artifactsLoading, setArtifactsLoading] = useState(false)
  const [artifactsLoaded, setArtifactsLoaded] = useState(false)
  const [artifactsError, setArtifactsError] = useState('')
  const artifactsRequestRef = useRef(0)
  const [preview, setPreview] = useState<ArtifactPreview | null>(null)
  const previewObjectUrlRef = useRef('')
  const [instructionsDraft, setInstructionsDraft] = useState(project.instructions || '')
  const [instructionsEditing, setInstructionsEditing] = useState(false)
  const [configSaving, setConfigSaving] = useState(false)
  const [configNotice, setConfigNotice] = useState('')

  useEffect(() => {
    requestIdRef.current += 1
    artifactsRequestRef.current += 1
    setTab('chat')
    setCurrentPath('')
    setEntries([])
    setFilesError('')
    setFilesLoading(false)
    setFilesLoaded(false)
    setArtifacts([])
    setArtifactsError('')
    setArtifactsLoading(false)
    setArtifactsLoaded(false)
    setInstructionsDraft(project.instructions || '')
    setInstructionsEditing(false)
    setConfigNotice('')
    setPreview(null)
  }, [project.id])

  useEffect(() => () => {
    if (previewObjectUrlRef.current) URL.revokeObjectURL(previewObjectUrlRef.current)
  }, [])

  // 产物预览是临时浮层：Esc 直接关掉，不把焦点或滚动位置留在项目页上。
  useEffect(() => {
    if (!preview) return
    const close = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setPreview(null) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [preview])

  async function loadFiles(targetPath: string) {
    const requestId = ++requestIdRef.current
    setFilesLoading(true)
    setFilesError('')
    try {
      const data = await client.listProjectFiles(project.id, { path: targetPath })
      if (requestId !== requestIdRef.current) return
      setCurrentPath(normalizePath(data.path || targetPath))
      setEntries(Array.isArray(data.entries) ? data.entries : [])
      setFilesLoaded(true)
    } catch (error) {
      if (requestId !== requestIdRef.current) return
      setFilesError((error as Error)?.message || '读取项目文件失败')
    } finally {
      if (requestId === requestIdRef.current) setFilesLoading(false)
    }
  }

  function openFilesTab() {
    setTab('files')
    if (entries.length === 0 && !filesLoading && !filesError) void loadFiles('')
  }

  async function loadArtifacts() {
    const requestId = ++artifactsRequestRef.current
    setArtifactsLoading(true)
    setArtifactsError('')
    try {
      const data = await client.listWorkTasks({ projectId: project.id, limit: 200 })
      const candidates = (data.tasks || []).filter((task) => Number(task.artifactCount) > 0).slice(0, 30)
      const details = await Promise.all(candidates.map((task) =>
        client.getWorkTask(task.id, { events: false, runs: false }).catch(() => null)))
      if (requestId !== artifactsRequestRef.current) return
      const sessionMap = new Map(sessions.map((session) => [session.id, session]))
      const seen = new Set<string>()
      const items: ProjectArtifactView[] = []
      for (const detail of details) {
        if (!detail?.task) continue
        const session = sessionMap.get(detail.task.sessionId)
        for (const artifact of detail.artifacts || []) {
          const key = artifact.fileId || `${artifact.relPath || ''}::${artifact.name || ''}`
          if (seen.has(key)) continue
          seen.add(key)
          items.push({
            ...artifact,
            taskTitle: detail.task.title || '工作任务',
            sessionTitle: session?.title || '',
            sortAt: Number(artifact.updatedAt || artifact.createdAt || detail.task.updatedAt) || 0,
          })
        }
      }
      items.sort((a, b) => b.sortAt - a.sortAt)
      setArtifacts(items)
      setArtifactsLoaded(true)
    } catch (error) {
      if (requestId !== artifactsRequestRef.current) return
      setArtifactsError((error as Error)?.message || '读取对话产物失败')
    } finally {
      if (requestId === artifactsRequestRef.current) setArtifactsLoading(false)
    }
  }

  function openArtifactsTab() {
    setTab('artifacts')
    if (!artifactsLoaded && !artifactsLoading && !artifactsError) void loadArtifacts()
  }

  function resetPreviewObjectUrl() {
    if (previewObjectUrlRef.current) {
      URL.revokeObjectURL(previewObjectUrlRef.current)
      previewObjectUrlRef.current = ''
    }
  }

  function closePreview() {
    resetPreviewObjectUrl()
    setPreview(null)
  }

  async function openArtifact(artifact: ProjectArtifactView) {
    resetPreviewObjectUrl()
    const name = artifact.name || baseName(artifact.relPath) || '未命名产物'
    const meta = [artifact.taskTitle, artifact.sessionTitle].filter(Boolean).join(' · ')
    setPreview({ title: name, meta, kind: 'loading' })
    const image = isImageName(name) || String(artifact.kind || '').toLowerCase() === 'image'
    try {
      if (artifact.relPath) {
        const absolute = projectJoin(project.rootPath || project.projectPath || '', artifact.relPath)
        const bridge = desktopBridge()
        if (!bridge?.filePeek) throw new Error('桌面文件预览不可用')
        const result = await bridge.filePeek(absolute)
        if (!result?.ok) {
          if (String(result?.error || '').includes('binary')) throw new Error('这个文件不支持文本预览')
          throw new Error(result?.error || '读取文件失败')
        }
        if (result.kind === 'image' && result.dataUrl) {
          setPreview({ title: name, meta, kind: 'image', imageUrl: result.dataUrl })
          return
        }
        setPreview({
          title: name,
          meta,
          kind: 'text',
          text: result.text || '',
          truncated: Boolean(result.text && result.text.length >= 256 * 1024),
        })
        return
      }
      if (!artifact.fileId) throw new Error('这个产物没有可预览的文件路径')
      if (image) {
        const result = await client.workspaceFileBlob(artifact.fileId, 'preview')
        const url = URL.createObjectURL(result.blob)
        previewObjectUrlRef.current = url
        setPreview({ title: name, meta, kind: 'image', imageUrl: url })
        return
      }
      const result = await client.workspaceFileBlob(artifact.fileId, 'download')
      const content = await result.blob.text()
      setPreview({ title: name, meta, kind: 'text', text: content.slice(0, 30000), truncated: content.length > 30000 })
    } catch (error) {
      setPreview({ title: name, meta, kind: 'none', error: (error as Error)?.message || '预览失败' })
    }
  }

  function startEditInstructions() {
    setInstructionsDraft(project.instructions || '')
    setConfigNotice('')
    setInstructionsEditing(true)
  }

  function cancelEditInstructions() {
    setInstructionsDraft(project.instructions || '')
    setInstructionsEditing(false)
    setConfigNotice('')
  }

  async function saveInstructions() {
    if (configSaving) return
    setConfigSaving(true)
    setConfigNotice('正在保存…')
    try {
      const value = instructionsDraft.trim()
      const data = await client.updateProject(project.id, { instructions: value })
      setInstructionsEditing(false)
      setConfigNotice('项目指令已保存')
      onProjectUpdated?.(data.project)
    } catch (error) {
      setConfigNotice((error as Error)?.message || '保存项目指令失败')
    } finally {
      setConfigSaving(false)
    }
  }

  const visibleEntries = entries.filter((entry) => dirOf(entry.path) === currentPath)
  const childCounts = new Map<string, number>()
  for (const entry of entries) {
    const dir = dirOf(entry.path)
    childCounts.set(dir, (childCounts.get(dir) || 0) + 1)
  }
  const segments = currentPath.split('/').filter(Boolean)

  return (
    <section className="project-page" aria-label={`${project.name} 项目主页`}>
      <header className="project-page-head">
        <div className="project-page-identity">
          <span className="project-page-avatar" aria-hidden="true"><Icon name="folder" /></span>
          <div className="project-page-title">
            <h2>{project.name}</h2>
            <div className="project-page-meta">
              <span>{isLocal ? '本地项目' : '云空间项目'}</span>
              <i aria-hidden="true" />
              <span>{sorted.length} 个对话</span>
              {path && <><i aria-hidden="true" /><span className="project-page-path" title={path}>{path}</span></>}
            </div>
          </div>
        </div>
        <div className="project-page-actions">
          {isLocal && path && (
            <>
              <button type="button" className="project-page-action" onClick={onOpenWorkspace}>
                <Icon name="directory" />文件工作区
              </button>
              <button type="button" className="project-page-action" onClick={onOpenFolder}>
                <Icon name="folder" />打开文件夹
              </button>
            </>
          )}
          <button type="button" className="project-page-action is-primary" onClick={onNewChat}>
            <Icon name="plus" />新建对话
          </button>
          <button type="button" className="project-page-close" title="关闭项目主页" aria-label="关闭项目主页" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </header>

      <div className="project-page-tabs" role="tablist" aria-label="项目主页" ref={tabsRef} onKeyDown={(event) => tablistKeyDown(event, tabsRef.current)}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'chat'}
          tabIndex={tab === 'chat' ? 0 : -1}
          className={tab === 'chat' ? 'is-active' : ''}
          onClick={() => setTab('chat')}
        >
          对话<span>{sorted.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          tabIndex={tab === 'files' ? 0 : -1}
          className={tab === 'files' ? 'is-active' : ''}
          onClick={openFilesTab}
        >
          文件{filesLoaded && !filesLoading && !filesError && !currentPath ? <span>{visibleEntries.length}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'artifacts'}
          tabIndex={tab === 'artifacts' ? 0 : -1}
          className={tab === 'artifacts' ? 'is-active' : ''}
          onClick={openArtifactsTab}
        >
          对话产物{artifactsLoaded && artifacts.length > 0 ? <span>{artifacts.length}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'config'}
          tabIndex={tab === 'config' ? 0 : -1}
          className={tab === 'config' ? 'is-active' : ''}
          onClick={() => setTab('config')}
        >
          项目配置
        </button>
      </div>

      <div className="project-page-body">
        <main className="project-page-main">
          {tab === 'chat' ? (
            <>
              <div className="project-page-section-head">
                <strong>最近对话</strong>
                <span>{sorted.length}</span>
              </div>
              {sorted.length === 0 ? (
                <div className="project-page-empty">
                  <span>还没有对话</span>
                  <button type="button" onClick={onNewChat}>新建</button>
                </div>
              ) : (
                <div className="project-page-list">
                  {sorted.map((session) => (
                    <button
                      type="button"
                      className="project-page-session"
                      key={session.id}
                      onClick={() => onOpenSession(session.id)}
                      title={session.title}
                    >
                      <span className={`project-page-session-icon${session.projectMode === 'task' ? ' is-task' : ''}`} aria-hidden="true">
                        <Icon name={session.projectMode === 'task' ? 'compose' : 'chat'} />
                      </span>
                      <span className="project-page-session-copy">
                        <strong>{session.title || '新对话'}</strong>
                        <small>{session.projectMode === 'task' ? '工作任务' : '对话'}</small>
                      </span>
                      {session.unread && <i className="project-page-unread" aria-label="有新回复" />}
                      <time dateTime={session.updatedAt}>{shortTime(session.updatedAt)}</time>
                      <span className="project-page-open" aria-hidden="true"><Icon name="forward" /></span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : tab === 'files' ? (
            <>
              <div className="project-page-files-head">
                <div className="project-page-crumbs">
                  <button type="button" onClick={() => void loadFiles('')}>{project.name}</button>
                  {segments.map((segment, index) => {
                    const target = segments.slice(0, index + 1).join('/')
                    return (
                      <span key={target}>
                        <Icon name="forward" />
                        <button
                          type="button"
                          className={index === segments.length - 1 ? 'is-current' : ''}
                          onClick={() => { if (index < segments.length - 1) void loadFiles(target) }}
                        >
                          {segment}
                        </button>
                      </span>
                    )
                  })}
                </div>
                <button type="button" className="project-page-refresh" onClick={() => void loadFiles(currentPath)}>
                  <Icon name="refresh" />刷新
                </button>
              </div>
              {filesLoading && entries.length === 0 ? (
                <div className="project-page-empty"><span>正在读取文件</span></div>
              ) : filesError ? (
                <div className="project-page-empty">
                  <span>{filesError}</span>
                  <button type="button" onClick={() => void loadFiles(currentPath)}>重试</button>
                </div>
              ) : (
                <div className="project-page-file-list">
                  {currentPath && (
                    <button type="button" className="project-page-file is-dir" onClick={() => void loadFiles(dirOf(currentPath))}>
                      <span className="project-page-file-icon"><Icon name="back" /></span>
                      <span className="project-page-file-name">返回上级</span>
                    </button>
                  )}
                  {visibleEntries.length === 0 ? (
                    <div className="project-page-empty"><span>这个文件夹是空的</span></div>
                  ) : visibleEntries.map((entry) => {
                    const isDir = entry.type === 'dir'
                    const meta = isDir
                      ? `${childCounts.get(normalizePath(entry.path)) || 0} 项`
                      : formatBytes(entry.size)
                    const content = (
                      <>
                        <span className="project-page-file-icon">
                          <Icon name={isDir ? 'folder' : fileIcon(entry.name)} />
                        </span>
                        <span className="project-page-file-name">{entry.name || baseName(entry.path)}</span>
                        <span className="project-page-file-meta">{meta}</span>
                      </>
                    )
                    return isDir ? (
                      <button
                        type="button"
                        key={entry.path}
                        className="project-page-file is-dir"
                        onClick={() => void loadFiles(normalizePath(entry.path))}
                        title={entry.path}
                      >
                        {content}
                      </button>
                    ) : (
                      <div className="project-page-file is-static" key={entry.path} title={entry.path}>
                        {content}
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          ) : tab === 'artifacts' ? (
            <>
              <div className="project-page-files-head">
                <div className="project-page-panel-title">
                  <strong>对话产物</strong>
                  <span>{artifactsLoaded ? `跨对话汇总 · ${artifacts.length} 项` : '跨对话汇总'}</span>
                </div>
                <button type="button" className="project-page-refresh" onClick={() => void loadArtifacts()}>
                  <Icon name="refresh" />刷新
                </button>
              </div>
              {artifactsLoading ? (
                <div className="project-page-empty"><span>正在汇总对话产物</span></div>
              ) : artifactsError ? (
                <div className="project-page-empty">
                  <span>{artifactsError}</span>
                  <button type="button" onClick={() => void loadArtifacts()}>重试</button>
                </div>
              ) : artifacts.length === 0 ? (
                <div className="project-page-empty">
                  <span>还没有对话产物</span>
                  <small>任务生成的文件会归到这里；普通对话上传的文件仍在各自对话的资源区。</small>
                </div>
              ) : (
                <div className="project-page-artifact-list">
                  {artifacts.map((artifact) => (
                    <button
                      type="button"
                      className="project-page-artifact"
                      key={artifact.id || `${artifact.relPath}:${artifact.name}`}
                      onClick={() => void openArtifact(artifact)}
                      title={artifact.relPath || artifact.name}
                    >
                      <span className="project-page-file-icon">
                        <Icon name={artifact.kind === 'image' ? 'image' : fileIcon(artifact.name)} />
                      </span>
                      <span className="project-page-artifact-main">
                        <strong>{artifact.name || '未命名产物'}</strong>
                        <small>
                          {[artifact.taskTitle, artifact.sessionTitle].filter(Boolean).join(' · ') || '工作任务'}
                          {artifact.sortAt ? ` · ${shortTime(new Date(artifact.sortAt).toISOString())}` : ''}
                        </small>
                      </span>
                      <span className="project-page-artifact-open">预览</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="project-page-config">
              <section className="project-page-config-row">
                <div className="project-page-config-head">
                  <div className="project-page-config-copy">
                    <strong>项目指令</strong>
                    {!instructionsEditing && (
                      <span>{project.instructions?.trim() ? previewText(project.instructions, 120) : '还没有项目指令'}</span>
                    )}
                  </div>
                  {!instructionsEditing && (
                    <button type="button" className="project-page-config-action" onClick={startEditInstructions}>
                      编辑
                    </button>
                  )}
                </div>
                {instructionsEditing && (
                  <div className="project-page-config-editor">
                    <textarea
                      value={instructionsDraft}
                      maxLength={8000}
                      rows={6}
                      placeholder="补充项目背景，让这个项目里的回复更贴合实际。"
                      onChange={(event) => setInstructionsDraft(event.target.value)}
                    />
                    <div className="project-page-config-foot">
                      <span role="status">{configNotice}</span>
                      <button type="button" className="project-page-config-text" onClick={cancelEditInstructions} disabled={configSaving}>取消</button>
                      <button type="button" className="project-page-config-save" onClick={() => void saveInstructions()} disabled={configSaving}>
                        {configSaving ? '保存中…' : '保存'}
                      </button>
                    </div>
                  </div>
                )}
                {!instructionsEditing && configNotice && <span className="project-page-config-notice" role="status">{configNotice}</span>}
              </section>

              {!isLocal && (
                <section className="project-page-config-row">
                  <div className="project-page-config-head">
                    <div className="project-page-config-copy">
                      <strong>云端资源</strong>
                      <span>项目内所有对话可引用的资料</span>
                    </div>
                  </div>
                  <div className="project-page-config-chips">
                    {(project.cloudRefs || []).length > 0
                      ? (project.cloudRefs || []).map((ref) => (
                        <span key={ref} title={ref}>{String(ref).split('/').pop() || ref}</span>
                      ))
                      : <em>还没有关联云端资源</em>}
                  </div>
                </section>
              )}

              <section className="project-page-config-row">
                <div className="project-page-config-head">
                  <div className="project-page-config-copy">
                    <strong>{isLocal ? '工作目录' : '云端路径'}</strong>
                    <span>{isLocal ? '项目文件与终端的工作位置' : '项目文件在个人云空间的位置'}</span>
                  </div>
                  {isLocal && path && (
                    <button type="button" className="project-page-config-text" onClick={onOpenFolder}>打开</button>
                  )}
                </div>
                <div className="project-page-config-folder">
                  <Icon name={isLocal ? 'folder' : 'cloud'} />
                  <div>
                    <strong>{project.name}</strong>
                    <em title={path}>{path || '未绑定'}</em>
                  </div>
                  {isLocal && <span>主要</span>}
                </div>
              </section>

              <section className="project-page-config-row">
                <div className="project-page-config-head">
                  <div className="project-page-config-copy">
                    <strong>执行与权限</strong>
                    <span>本项目对话的执行边界</span>
                  </div>
                </div>
                <div className="project-page-config-chips is-plain">
                  <span>按需确认</span><span>自动模型</span><span>串行执行</span>
                </div>
              </section>

              {isLocal && (
                <section className="project-page-config-row">
                  <div className="project-page-config-head">
                    <div className="project-page-config-copy">
                      <strong>设备</strong>
                      <span>{project.deviceOnline === false ? '当前离线' : '在线'}</span>
                    </div>
                  </div>
                  <div className="project-page-config-chips is-plain">
                    <span>{project.deviceName || '本机'}</span>
                  </div>
                </section>
              )}
            </div>
          )}
        </main>

        <aside className="project-page-side" aria-label="项目信息">
          <h3>项目信息</h3>
          <dl>
            <div><dt>来源</dt><dd>{isLocal ? '本地项目' : '云空间项目'}</dd></div>
            <div><dt>{isLocal ? '工作目录' : '云端路径'}</dt><dd title={path}>{path || '未绑定'}</dd></div>
            {isLocal && <div><dt>设备</dt><dd>{project.deviceName || '本机'}</dd></div>}
            {!isLocal && project.fileCount !== undefined && <div><dt>文件</dt><dd>{fileUsage || '空项目'}</dd></div>}
            <div><dt>对话</dt><dd>{sorted.length}</dd></div>
          </dl>
        </aside>
      </div>

      {preview && (
        <div className="project-page-preview-mask" role="presentation" onClick={closePreview}>
          <div className="project-page-preview" role="dialog" aria-modal="true" aria-label={`预览 ${preview.title}`} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
            <header className="project-page-preview-head">
              <div>
                <strong>{preview.title}</strong>
                {preview.meta && <span>{preview.meta}</span>}
              </div>
              <button type="button" className="project-page-close" title="关闭预览" aria-label="关闭预览" autoFocus onClick={closePreview}>
                <Icon name="close" />
              </button>
            </header>
            <div className="project-page-preview-body">
              {preview.kind === 'loading' && <div className="project-page-empty"><span>正在打开</span></div>}
              {preview.kind === 'image' && preview.imageUrl && <img src={preview.imageUrl} alt={preview.title} />}
              {preview.kind === 'text' && (
                <pre>
                  {preview.text}
                  {preview.truncated ? '\n\n… 内容较长，仅显示前面部分' : ''}
                </pre>
              )}
              {preview.kind === 'none' && <div className="project-page-empty"><span>{preview.error || '这个文件不支持预览'}</span></div>}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function normalizePath(value?: string | null) {
  return String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function dirOf(value?: string | null) {
  const path = normalizePath(value)
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

function baseName(value?: string | null) {
  const path = normalizePath(value)
  return path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path
}

function isImageName(name: string) {
  return fileIcon(name) === 'image'
}

function projectJoin(root: string, relPath: string) {
  const base = String(root || '').replace(/[\\/]+$/, '')
  const rest = String(relPath || '').replace(/^[\\/]+/, '').replace(/\//g, '\\')
  if (!base) return rest
  return `${base}\\${rest}`
}

function previewText(value: string, limit: number) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function fileIcon(name: string) {
  const ext = String(name || '').split('.').pop()?.toLowerCase() || ''
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'heic'].includes(ext)) return 'image'
  if (['html', 'htm', 'md', 'markdown', 'txt', 'log', 'json', 'yml', 'yaml', 'ini', 'toml', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'ps1', 'bat', 'c', 'h', 'cpp', 'hpp', 'java', 'go', 'rs', 'sql', 'xml'].includes(ext)) return 'text'
  return 'file'
}

function shortTime(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function formatBytes(size?: number) {
  if (!size) return '0B'
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)}MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)}GB`
}
