import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import type { WorkspaceFileEntry, WorkspaceQuotaView, WorkspaceRecycleItem } from './api'
import { createClient } from './api'
import { Icon } from './Icons'
import { ConfirmLayer } from './ConfirmLayer'
import { PageSkeleton, useDelayedLoading } from './Skeleton'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

type Client = ReturnType<typeof createClient>

interface CloudPageProps {
  client: Client
  onClose: () => void
  embedded?: boolean
}

interface FolderNode {
  name: string
  path: string
  fileCount: number
  updatedAt: string
  shared: boolean
}

interface NameDialog {
  kind: 'folder' | 'file' | 'rename-file' | 'rename-folder'
  title: string
  value: string
  targetId?: string
  targetPath?: string
}

interface DeleteTarget {
  kind: 'file' | 'folder' | 'recycle'
  id?: string
  path?: string
  name: string
}

interface PreviewState {
  kind: 'image' | 'text' | 'none'
  imageUrl?: string
  text?: string
  truncated?: boolean
  error?: string
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'yaml', 'yml', 'xml', 'html', 'css', 'js', 'mjs', 'ts', 'tsx', 'py', 'sql', 'sh', 'bat', 'ini'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'])

export function CloudPage(props: CloudPageProps) {
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([])
  const [quota, setQuota] = useState<WorkspaceQuotaView | null>(null)
  const [path, setPath] = useState('')
  const [selected, setSelected] = useState<WorkspaceFileEntry | null>(null)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [recycle, setRecycle] = useState<WorkspaceRecycleItem[]>([])
  const [recycleOpen, setRecycleOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null)
  const nameDialogTriggerRef = useRef<HTMLElement | null>(null)

  function openNameDialog(dialog: NameDialog) {
    const active = captureOverlayTrigger()
    // 从行菜单里点进对话框时，焦点已经落在菜单项上，而菜单项随对话框关闭就没了，不能拿它回焦。
    if (active && !active.closest('[role="menu"]')) nameDialogTriggerRef.current = active
    setNameDialog(dialog)
  }

  function closeNameDialog() {
    setNameDialog(null)
    restoreOverlayTrigger(nameDialogTriggerRef.current)
  }
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  /** 网页端云空间没有行内「⋯」，是行上右键在光标处弹菜单；这里存 id 与光标坐标。 */
  const [rowMenu, setRowMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null)
  const [editor, setEditor] = useState<{ id: string; text: string } | null>(null)
  const editRequestRef = useRef<string | null>(null)
  const [quotaOpen, setQuotaOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const uploadRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)

  async function loadAll(preferredId?: string) {
    try {
      const [list, quotaView] = await Promise.all([
        props.client.listWorkspaceFiles(),
        props.client.workspaceQuota().catch(() => null),
      ])
      const items = (list.items || []).filter((item) => item.exists !== false)
      setFiles(items)
      setQuota(quotaView)
      setError('')
      if (preferredId) {
        const found = items.find((item) => item.id === preferredId) || null
        setSelected(found)
      } else if (selected) {
        setSelected(items.find((item) => item.id === selected.id) || null)
      }
    } catch (failed) {
      setError((failed as Error).message || '加载云空间失败')
    } finally {
      setLoading(false)
    }
  }

  async function loadRecycle() {
    try {
      const result = await props.client.listWorkspaceRecycle()
      setRecycle(result.items || [])
      setError('')
    } catch (failed) {
      setError((failed as Error).message || '加载回收区失败')
    }
  }

  useEffect(() => {
    void loadAll()
    // 进入页面只拉一次；上传/增删改后显式刷新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!rowMenu && !blankMenu) return
    const close = (event: globalThis.MouseEvent) => {
      const target = event.target as HTMLElement
      if (target.closest('.cloud-row-menu')) return
      setRowMenu(null)
      setBlankMenu(null)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRowMenu(null)
        setBlankMenu(null)
      }
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [rowMenu, blankMenu])

  useEffect(() => {
    let cancelled = false
    let objectUrl = ''
    setPreview(null)
    if (!selected) return
    const image = isImageFile(selected)
    const text = isTextFile(selected)
    if (!image && !text) {
      setPreview({ kind: 'none' })
      return
    }
    if (text && Number(selected.size) > 2 * 1024 * 1024) {
      setPreview({ kind: 'none', error: '文本超过 2MB，下载后查看更稳。' })
      return
    }
    void (async () => {
      try {
        if (image) {
          const result = await props.client.workspaceFileBlob(selected.id, 'preview')
          objectUrl = URL.createObjectURL(result.blob)
          if (cancelled) {
            URL.revokeObjectURL(objectUrl)
            return
          }
          setPreview({ kind: 'image', imageUrl: objectUrl })
          return
        }
        const result = await props.client.workspaceFileBlob(selected.id, 'download')
        const content = await result.blob.text()
        if (cancelled) return
        setPreview({
          kind: 'text',
          text: content.slice(0, 30000),
          truncated: content.length > 30000,
        })
        if (editRequestRef.current === selected.id) {
          editRequestRef.current = null
          setEditor({ id: selected.id, text: content })
        }
      } catch (failed) {
        if (!cancelled) setPreview({ kind: 'none', error: (failed as Error).message || '预览失败' })
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [selected?.id])

  const currentPrefix = path ? `${path}/` : ''
  const folders: FolderNode[] = []
  const directFiles: WorkspaceFileEntry[] = []
  const folderMap = new Map<string, FolderNode>()
  for (const item of files) {
    if (!item.relPath.startsWith(currentPrefix)) continue
    const rest = item.relPath.slice(currentPrefix.length)
    if (!rest || rest === '.gitkeep') continue
    const slash = rest.indexOf('/')
    if (slash >= 0) {
      const name = rest.slice(0, slash)
      const folderPath = currentPrefix + name
      const node = folderMap.get(folderPath) || {
        name,
        path: folderPath,
        fileCount: 0,
        updatedAt: item.updatedAt,
        shared: item.shared,
      }
      if (!rest.endsWith('/.gitkeep')) node.fileCount += 1
      if (item.updatedAt > node.updatedAt) node.updatedAt = item.updatedAt
      node.shared = node.shared && item.shared
      folderMap.set(folderPath, node)
      continue
    }
    if (item.name === '.gitkeep') continue
    directFiles.push(item)
  }
  folders.push(...folderMap.values())
  const textQuery = query.trim().toLowerCase()
  const visibleFolders = folders
    .filter((folder) => !textQuery || folder.name.toLowerCase().includes(textQuery))
    .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
  const visibleFiles = directFiles
    .filter((file) => !textQuery || file.name.toLowerCase().includes(textQuery))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))

  const crumbs = path ? path.split('/').filter(Boolean) : []
  const selectedPreviewTitle = preview?.kind === 'text' || preview?.kind === 'image'
    ? '内联预览'
    : '文件信息'

  async function submitNameDialog() {
    if (!nameDialog) return
    const value = nameDialog.value.trim()
    if (!value) return
    setBusy(true)
    setError('')
    try {
      if (nameDialog.kind === 'folder') {
        const parent = nameDialog.targetPath ?? path
        const target = parent ? `${parent}/${value}` : value
        await props.client.createWorkspaceFolder(target)
        setNotice(`已新建文件夹「${value}」`)
        closeNameDialog()
        await loadAll()
        if (nameDialog.targetPath && nameDialog.targetPath !== path) setPath(nameDialog.targetPath)
      } else if (nameDialog.kind === 'file') {
        const parent = nameDialog.targetPath ?? path
        const target = parent ? `${parent}/${value}` : value
        await props.client.createWorkspaceTextFile(target, '')
        setNotice(`已新建文件「${value}」`)
        closeNameDialog()
        await loadAll()
        if (nameDialog.targetPath && nameDialog.targetPath !== path) setPath(nameDialog.targetPath)
      } else if (nameDialog.kind === 'rename-folder' && nameDialog.targetPath) {
        await props.client.renameWorkspaceFolder(nameDialog.targetPath, value)
        setNotice('文件夹已重命名')
        closeNameDialog()
        if (path === nameDialog.targetPath || path.startsWith(`${nameDialog.targetPath}/`)) {
          setPath(path.replace(nameDialog.targetPath, parentPath(nameDialog.targetPath) ? `${parentPath(nameDialog.targetPath)}/${value}` : value))
        }
        await loadAll()
      } else if (nameDialog.kind === 'rename-file' && nameDialog.targetId && selected) {
        const parent = parentPath(selected.relPath)
        const target = parent ? `${parent}/${value}` : value
        const updated = await props.client.renameWorkspaceFile(nameDialog.targetId, target)
        setNotice('文件已重命名')
        closeNameDialog()
        setSelected(updated)
        await loadAll(updated.id)
      }
    } catch (failed) {
      setError((failed as Error).message || '操作失败')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setBusy(true)
    setError('')
    try {
      if (deleteTarget.kind === 'folder' && deleteTarget.path) {
        await props.client.deleteWorkspaceFolder(deleteTarget.path)
        setNotice(`已删除文件夹「${deleteTarget.name}」`)
        if (path === deleteTarget.path || path.startsWith(`${deleteTarget.path}/`)) setPath(parentPath(deleteTarget.path))
      } else if (deleteTarget.kind === 'file' && deleteTarget.id) {
        await props.client.deleteWorkspaceFile(deleteTarget.id)
        setNotice(`已将「${deleteTarget.name}」移入回收区`)
        if (selected?.id === deleteTarget.id) setSelected(null)
      } else if (deleteTarget.kind === 'recycle') {
        await props.client.purgeWorkspaceRecycle()
        setNotice('回收区已清空')
      }
      setDeleteTarget(null)
      await loadAll()
      if (recycleOpen) await loadRecycle()
    } catch (failed) {
      setError((failed as Error).message || '删除失败')
    } finally {
      setBusy(false)
    }
  }

  async function uploadFiles(fileList: FileList | File[]) {
    const items = Array.from(fileList)
    if (!items.length) return
    setUploading((count) => count + items.length)
    setError('')
    let uploaded = 0
    for (const file of items) {
      const target = currentPrefix ? `${currentPrefix}${file.name}` : file.name
      try {
        await props.client.uploadWorkspaceFile(file, target)
        uploaded += 1
      } catch (failed) {
        setError(`${file.name}：${(failed as Error).message || '上传失败'}`)
      } finally {
        setUploading((count) => Math.max(0, count - 1))
      }
    }
    if (uploaded > 0) {
      setNotice(`已上传 ${uploaded} 个文件到${path ? `「${crumbName(path)}」` : '云空间根目录'}`)
      await loadAll()
    }
  }

  async function downloadSelected() {
    if (!selected) return
    setBusy(true)
    try {
      const result = await props.client.workspaceFileBlob(selected.id, 'download')
      saveBlob(result.blob, result.filename || selected.name)
      setNotice('已开始下载')
    } catch (failed) {
      setError((failed as Error).message || '下载失败')
    } finally {
      setBusy(false)
    }
  }

  async function sendToDingTalk() {
    if (!selected) return
    setBusy(true)
    try {
      await props.client.sendWorkspaceFileToDingTalk(selected.id)
      setNotice('已发送到钉钉')
    } catch (failed) {
      setError((failed as Error).message || '发送钉钉失败')
    } finally {
      setBusy(false)
    }
  }

  /** 行菜单里的「发送到钉钉」：不走选中态，直接按这一行发。 */
  async function sendFileToDingTalk(file: WorkspaceFileEntry) {
    setBusy(true)
    try {
      await props.client.sendWorkspaceFileToDingTalk(file.id)
      setNotice(`已发送「${file.name}」到钉钉`)
    } catch (failed) {
      setError((failed as Error).message || '发送钉钉失败')
    } finally {
      setBusy(false)
    }
  }

  /** 复制到我的云空间：沿用网页端行为，落在当前目录。 */
  async function copyFileHere(file: WorkspaceFileEntry) {
    setBusy(true)
    try {
      const copied = await props.client.copyWorkspaceFile(file.id, path)
      setNotice(`已复制为「${copied.name}」`)
      await loadAll(copied.id)
    } catch (failed) {
      setError((failed as Error).message || '复制失败')
    } finally {
      setBusy(false)
    }
  }

  /** 编辑：照网页端 editWorkspaceFile，先打开预览，文本落定后进编辑态。 */
  function openEditor(file: WorkspaceFileEntry) {
    setError('')
    if (!isTextFile(file)) {
      setError('这个文件类型不支持在线编辑，请下载后编辑。')
      return
    }
    if (Number(file.size) > 5 * 1024 * 1024) {
      setError('文本文件超过 5 MB，请下载后编辑。')
      return
    }
    if (selected?.id === file.id && preview?.kind === 'text') {
      setEditor({ id: file.id, text: preview.text || '' })
      return
    }
    editRequestRef.current = file.id
    setSelected(file)
  }

  function cancelEditor() {
    setEditor(null)
  }

  async function saveEditor() {
    if (!selected || !editor) return
    setBusy(true)
    setError('')
    try {
      await props.client.saveWorkspaceText(selected.relPath, editor.text, selected.mime || undefined)
      setPreview({ kind: 'text', text: editor.text, truncated: false })
      setEditor(null)
      setNotice('文件内容已保存')
      await loadAll(selected.id)
    } catch (failed) {
      setError((failed as Error).message || '保存失败')
    } finally {
      setBusy(false)
    }
  }

  async function restoreRecycle(item: WorkspaceRecycleItem) {
    setBusy(true)
    try {
      await props.client.restoreWorkspaceFile(item.id)
      setNotice(`已还原「${item.name}」`)
      await loadRecycle()
      await loadAll()
    } catch (failed) {
      setError((failed as Error).message || '还原失败')
    } finally {
      setBusy(false)
    }
  }

  function openRowMenu(id: string, event: ReactMouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    // 菜单项点完会消失，回焦目标记在这条行上。
    nameDialogTriggerRef.current = (event.currentTarget as HTMLElement) || null
    setRowMenu({ id, x: event.clientX, y: event.clientY })
  }

  /** 行右键菜单：照网页端 #file-menu（标题行 + 菜单项 + 可选提示），贴着光标弹出并夹在窗口内。 */
  function renderMenu(
    at: { x: number; y: number },
    title: string,
    items: Array<{ label: string; danger?: boolean; disabled?: boolean; title?: string; run: () => void }>,
    hint?: string,
  ) {
    const width = 168
    const height = items.length * 32 + 38 + (hint ? 54 : 0)
    const left = Math.max(8, Math.min(at.x, window.innerWidth - width - 8))
    const top = Math.max(8, Math.min(at.y, window.innerHeight - height - 8))
    return (
      <div
        className="cloud-row-menu"
        role="menu"
        style={{ left, top }}
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => { event.preventDefault(); event.stopPropagation() }}
      >
        <div className="cloud-row-menu-title">{title}</div>
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            className={item.danger ? 'is-danger' : undefined}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              if (item.disabled) return
              setRowMenu(null)
              setBlankMenu(null)
              item.run()
            }}
          >{item.label}</button>
        ))}
        {hint ? <div className="cloud-row-menu-hint">{hint}</div> : null}
      </div>
    )
  }

  function renderRowMenu(
    title: string,
    items: Array<{ label: string; danger?: boolean; disabled?: boolean; title?: string; run: () => void }>,
    hint?: string,
  ) {
    if (!rowMenu) return null
    return renderMenu(rowMenu, title, items, hint)
  }

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="cloud" />
      : <section className="workbench-page cloud-page page-hold" aria-busy="true" aria-label="正在加载云空间" />
  }

  return (
    <section className={`workbench-page cloud-page${props.embedded ? ' is-embedded' : ''}`} aria-label="云空间">
      <header className="cloud-pane-head">
        {!props.embedded && (
          <button type="button" className="page-stage-back" onClick={props.onClose}>
            <Icon name="back" />返回
          </button>
        )}
        <div className="cloud-page-crumb">
          <span className="cloud-page-crumb-icon" aria-hidden="true"><Icon name="cloud" /></span>
          <nav className="cloud-pane-path" aria-label="云空间路径">
            <span className="cloud-crumb-root">云空间</span>
            <span className="cloud-crumb-sep" aria-hidden="true">/</span>
            <button type="button" onClick={() => { setRecycleOpen(false); setPath(''); setSelected(null) }}>全部文件</button>
            {!recycleOpen && crumbs.map((crumb, index) => {
              const crumbPath = crumbs.slice(0, index + 1).join('/')
              return (
                <span key={crumbPath}>
                  <span className="cloud-crumb-sep" aria-hidden="true">/</span>
                  <button type="button" onClick={() => { setPath(crumbPath); setSelected(null) }}>{crumb}</button>
                </span>
              )
            })}
            {recycleOpen && (
              <span>
                <span className="cloud-crumb-sep" aria-hidden="true">/</span>
                <span className="cloud-crumb-current">回收区</span>
              </span>
            )}
          </nav>
        </div>
        <div className="cloud-page-quota">
          <button
            type="button"
            className="cloud-quota-badge"
            aria-label="查看云空间容量"
            aria-haspopup="dialog"
            aria-expanded={quotaOpen}
            title={quota ? `${quota.percent}% · ${formatSize(quota.user.used)} / ${formatSize(quota.user.limit)}` : '容量读取中'}
            onClick={() => setQuotaOpen((current) => !current)}
          >?</button>
          {quotaOpen && (
            <div className="cloud-quota-popover" role="dialog" aria-label="云空间容量">
              <div className="ws-quota-head">
                <span className="ws-quota-label">云空间容量</span>
                <span className="ws-quota-value">
                  <strong>{quota ? formatSize(quota.user.used) : '—'}</strong>
                  <span className="ws-quota-sep">/</span>
                  {quota ? formatSize(quota.user.limit) : '—'}
                </span>
              </div>
              <div
                className="ws-quota-bar"
                role="progressbar"
                aria-label="云空间已用空间"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(quota?.percent || 0)}
                title={quota ? `已用 ${formatSize(quota.user.used)}，最大 ${formatSize(quota.user.limit)}` : '容量读取中'}
              >
                <span
                  className={`ws-quota-fill${(quota?.percent || 0) > 0 ? ' has-usage' : ''}`}
                  style={{ width: `${Math.min(100, quota?.percent || 0)}%` }}
                />
              </div>
            </div>
          )}
        </div>
        <div className="cloud-pane-actions">
          {!recycleOpen && (
            <>
              <button type="button" className="cloud-action" title="新建文件夹" onClick={() => openNameDialog({ kind: 'folder', title: '新建文件夹', value: '' })}>
                <Icon name="folder" /><span>新建文件夹</span>
              </button>
              <button type="button" className="cloud-action" title="上传文件" onClick={() => uploadRef.current?.click()}>
                <Icon name="upload" /><span>上传</span>
              </button>
            </>
          )}
          <button type="button" className={`cloud-icon-btn${recycleOpen ? ' is-active' : ''}`} title="回收区" aria-label="回收区" onClick={() => {
            const next = !recycleOpen
            setRecycleOpen(next)
            setSelected(null)
            if (next) void loadRecycle()
            else void loadAll()
          }}>
            <Icon name="trash" />
          </button>
          <button type="button" className="cloud-icon-btn" title="刷新" aria-label="刷新" onClick={() => { setRecycleOpen(false); setPath(''); setSelected(null); void loadAll() }}>
            <Icon name="refresh" />
          </button>
        </div>
      </header>

      {(error || notice) && (
        <span className={`wb-banner cloud-pane-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
          {error || notice}
        </span>
      )}

      <input
        ref={uploadRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          if (event.target.files) void uploadFiles(event.target.files)
          event.target.value = ''
        }}
      />

      <div
        className={`cloud-body${dragging ? ' is-dragging' : ''}`}
        onDragEnter={(event) => {
          event.preventDefault()
          dragDepthRef.current += 1
          setDragging(true)
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
          if (dragDepthRef.current === 0) setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          dragDepthRef.current = 0
          setDragging(false)
          if (!recycleOpen && event.dataTransfer.files?.length) void uploadFiles(event.dataTransfer.files)
        }}
      >
        <div className="cloud-main">
          {recycleOpen ? (
            <RecycleList
              items={recycle}
              busy={busy}
              onRestore={(item) => void restoreRecycle(item)}
              onClear={() => setDeleteTarget({ kind: 'recycle', name: '回收区全部文件' })}
            />
          ) : (
            <>
              {(uploading > 0 || busy) && (
                <div className="cloud-status-line" role="status">
                  <span className="spinner tiny" />
                  {uploading > 0 ? `正在上传 ${uploading} 个文件…` : '正在处理…'}
                </div>
              )}
              <div
                className="cloud-list"
                role="list"
                aria-label={`${path || '云空间'}文件列表`}
                onContextMenu={(event) => {
                  if ((event.target as HTMLElement).closest('.cloud-row')) return
                  event.preventDefault()
                  nameDialogTriggerRef.current = event.currentTarget as HTMLElement
                  setRowMenu(null)
                  setBlankMenu({ x: event.clientX, y: event.clientY })
                }}
              >
                {visibleFolders.map((folder) => (
                  <div className="cloud-row-wrap" key={folder.path}>
                    <div
                      className="cloud-row is-folder"
                      role="row"
                      tabIndex={0}
                      onClick={() => { setPath(folder.path); setSelected(null); setQuery('') }}
                      onContextMenu={(event) => openRowMenu(folder.path, event)}
                      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setPath(folder.path)
                          setSelected(null)
                          setQuery('')
                        }
                      }}
                    >
                      <span className="cloud-file-icon is-folder"><Icon name="folder" /></span>
                      <span className="cloud-row-main">
                        <span className="cloud-row-name">{folder.name}</span>
                        <span className="cloud-row-meta">{folder.fileCount ? `${folder.fileCount} 个文件` : '空文件夹'}</span>
                      </span>
                      <span className="cloud-row-tail" aria-hidden="true">›</span>
                      {rowMenu?.id === folder.path && renderRowMenu(folder.name, [
                        { label: '打开', run: () => { setPath(folder.path); setSelected(null); setQuery('') } },
                        { label: '新建子文件夹', run: () => openNameDialog({ kind: 'folder', title: '新建子文件夹', value: '', targetPath: folder.path }) },
                        { label: '新建文件', run: () => openNameDialog({ kind: 'file', title: '新建文件', value: '', targetPath: folder.path }) },
                        {
                          label: '重命名',
                          disabled: folder.shared,
                          title: folder.shared ? '文件夹含他人共享文件' : undefined,
                          run: () => openNameDialog({ kind: 'rename-folder', title: '重命名文件夹', value: folder.name, targetPath: folder.path }),
                        },
                        {
                          label: '删除',
                          danger: true,
                          disabled: folder.shared,
                          title: folder.shared ? '文件夹含他人共享文件' : undefined,
                          run: () => setDeleteTarget({ kind: 'folder', path: folder.path, name: folder.name }),
                        },
                      ], folder.shared ? '文件夹里有其他成员共享的文件，暂不支持整体重命名或删除。' : undefined)}
                    </div>
                  </div>
                ))}
                {visibleFiles.map((file) => (
                  <div className="cloud-row-wrap" key={file.id}>
                    <div
                      className={`cloud-row is-file${selected?.id === file.id ? ' is-active' : ''}`}
                      role="row"
                      tabIndex={0}
                      onClick={() => setSelected(file)}
                      onContextMenu={(event) => openRowMenu(file.id, event)}
                      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setSelected(file)
                        }
                      }}
                    >
                      <span className={`cloud-file-icon ${isImageFile(file) ? 'is-image' : isTextFile(file) ? 'is-text' : ''}`}>
                        <Icon name={isImageFile(file) ? 'image' : isTextFile(file) ? 'text' : 'file'} />
                      </span>
                      <span className="cloud-row-main">
                        <span className="cloud-row-name">
                          {file.name}
                          {file.shared && <span className="cloud-row-badge">共享</span>}
                        </span>
                        <span className="cloud-row-meta">{formatSize(file.size)} · 更新于 {formatDate(file.updatedAt)}</span>
                      </span>
                      <span className="cloud-row-tail is-open">打开</span>
                      {rowMenu?.id === file.id && renderRowMenu(file.name, [
                        { label: '打开', run: () => setSelected(file) },
                        { label: '下载', run: () => { setSelected(file); void downloadBlob(props.client, file, setError, setNotice) } },
                        { label: '复制到我的云空间', run: () => { void copyFileHere(file) } },
                        ...(!file.shared
                          ? [
                              { label: '重命名', run: () => openNameDialog({ kind: 'rename-file', title: '重命名文件', value: file.name, targetId: file.id }) },
                              { label: '编辑', run: () => openEditor(file) },
                              { label: '发送到钉钉', run: () => { void sendFileToDingTalk(file) } },
                              { label: '删除', danger: true, run: () => setDeleteTarget({ kind: 'file', id: file.id, name: file.name }) },
                            ]
                          : [{ label: '发送到钉钉', run: () => { void sendFileToDingTalk(file) } }]),
                      ])}
                    </div>
                  </div>
                ))}
                {visibleFolders.length === 0 && visibleFiles.length === 0 && (
                  <div className="cloud-empty">
                    <span className="cloud-empty-icon"><Icon name="cloud" /></span>
                    <strong>{query ? '没有匹配的文件' : '这个文件夹还是空的'}</strong>
                    {!query && <button type="button" className="wb-detail-actions-primary" onClick={() => uploadRef.current?.click()}>上传文件</button>}
                  </div>
                )}
                {blankMenu && renderMenu(blankMenu, path ? `云空间 / ${path.split('/').join(' / ')}` : '云空间根目录', [
                  { label: '新建文件夹', run: () => openNameDialog({ kind: 'folder', title: '新建文件夹', value: '', targetPath: path }) },
                  { label: '新建文件', run: () => openNameDialog({ kind: 'file', title: '新建文件', value: '', targetPath: path }) },
                  { label: '上传文件', run: () => uploadRef.current?.click() },
                ])}
                <div className="cloud-drop-layer" aria-hidden="true">
                  <Icon name="upload" />
                  <strong>松开即可上传到{path ? `「${crumbName(path)}」` : '云空间'}</strong>
                </div>
              </div>
            </>
          )}
        </div>

        {!recycleOpen && (
          <aside className="cloud-preview" aria-label="文件预览与详情">
            {!selected ? (
              <div className="cloud-preview-empty">
                <span><Icon name="file" /></span>
                <strong>未选择文件</strong>
              </div>
            ) : (
              <>
                <header className="cloud-preview-head">
                  <div className="cloud-preview-title">
                    <span className={`cloud-file-icon ${isImageFile(selected) ? 'is-image' : isTextFile(selected) ? 'is-text' : ''}`}>
                      <Icon name={isImageFile(selected) ? 'image' : isTextFile(selected) ? 'text' : 'file'} />
                    </span>
                    <div>
                      <strong>{selected.name}</strong>
                      <small>{selectedPreviewTitle}</small>
                    </div>
                  </div>
                  <button type="button" className="icon-button" title="关闭预览" onClick={() => setSelected(null)}><Icon name="close" /></button>
                </header>
                <div className="cloud-preview-body">
                  {preview?.kind === 'image' && preview.imageUrl && (
                    <a className="cloud-image-preview" href={preview.imageUrl} target="_blank" rel="noreferrer" title="打开原图">
                      <img src={preview.imageUrl} alt={selected.name} />
                    </a>
                  )}
                  {preview?.kind === 'text' && (
                    editor && editor.id === selected.id ? (
                      <textarea
                        className="cloud-text-editor"
                        value={editor.text}
                        autoFocus
                        spellCheck={false}
                        onChange={(event) => setEditor({ id: editor.id, text: event.target.value })}
                        onKeyDown={(event) => {
                          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                            event.preventDefault()
                            if (!busy) void saveEditor()
                          }
                        }}
                      />
                    ) : (
                      <pre className="cloud-text-preview">{preview.text}{preview.truncated ? '\n\n… 内容较长，仅显示前 30000 字' : ''}</pre>
                    )
                  )}
                  {preview?.kind === 'none' && (
                    <div className="cloud-preview-fallback">
                      <span><Icon name="file" /></span>
                      <strong>{preview.error || '这个文件不支持内联预览'}</strong>
                      
                    </div>
                  )}
                  {!preview && <div className="cloud-preview-loading"><span className="spinner" /><p>正在读取预览…</p></div>}
                </div>
                <div className="cloud-preview-facts">
                  <div><span>类型</span><strong>{typeLabel(selected)}</strong></div>
                  <div><span>大小</span><strong>{formatSize(selected.size)}</strong></div>
                  <div><span>更新时间</span><strong>{formatDate(selected.updatedAt)}</strong></div>
                  <div><span>来源</span><strong>{selected.shared ? '共享给我' : '我的文件'}</strong></div>
                  <div className="is-wide"><span>路径</span><strong title={selected.relPath}>{selected.relPath}</strong></div>
                </div>
                <footer className="cloud-preview-actions">
                  {editor && editor.id === selected.id ? (
                    <>
                      <button type="button" disabled={busy} onClick={cancelEditor}>取消</button>
                      <button type="button" className="primary" disabled={busy} onClick={() => void saveEditor()}>{busy ? '保存中…' : '保存'}</button>
                    </>
                  ) : (
                    <>
                      {isTextFile(selected) && !selected.shared && (
                        <button type="button" disabled={busy} onClick={() => openEditor(selected)}><Icon name="text" />编辑</button>
                      )}
                      <button type="button" className="primary" disabled={busy} onClick={() => void downloadSelected()}><Icon name="download" />下载</button>
                      <button type="button" disabled={busy} onClick={() => void sendToDingTalk()}><Icon name="send" />发送钉钉</button>
                      {!selected.shared && (
                        <>
                          <button type="button" disabled={busy} onClick={() => openNameDialog({ kind: 'rename-file', title: '重命名文件', value: selected.name, targetId: selected.id })}><Icon name="rename" />重命名</button>
                          <button type="button" className="is-danger" disabled={busy} onClick={() => setDeleteTarget({ kind: 'file', id: selected.id, name: selected.name })}><Icon name="trash" />删除</button>
                        </>
                      )}
                    </>
                  )}
                </footer>
              </>
            )}
          </aside>
        )}
      </div>

      {nameDialog && (
        <div className="eab-dialog-layer" role="dialog" aria-modal="true" aria-labelledby="cloud-name-dialog-title" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) closeNameDialog() }} onKeyDown={(event) => { if (!busy && closeOverlayOnEscape(event, closeNameDialog, nameDialogTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}>
          <form className="cloud-name-dialog" onSubmit={(event) => { event.preventDefault(); void submitNameDialog() }}>
            <h2 id="cloud-name-dialog-title">{nameDialog.title}</h2>
            <p>{nameDialog.kind === 'folder' || nameDialog.kind === 'file'
              ? `新建到${(nameDialog.targetPath ?? path) ? `「${crumbName(nameDialog.targetPath ?? path)}」` : '云空间根目录'}`
              : '保存后会同步到所有终端。'}</p>
            <input
              autoFocus
              value={nameDialog.value}
              onChange={(event) => setNameDialog({ ...nameDialog, value: event.target.value })}
              maxLength={120}
              placeholder={nameDialog.kind === 'folder' ? '文件夹名称' : nameDialog.kind === 'file' ? '未命名.txt' : '新名称'}
            />
            <div className="cloud-dialog-actions">
              <button type="button" disabled={busy} onClick={() => closeNameDialog()}>取消</button>
              <button type="submit" className="primary" disabled={busy || !nameDialog.value.trim()}>{busy ? '保存中…' : '保存'}</button>
            </div>
          </form>
        </div>
      )}

      <ConfirmLayer
        open={Boolean(deleteTarget)}
        tone="danger"
        busy={busy}
        title={deleteTarget?.kind === 'recycle' ? '清空回收区？' : deleteTarget?.kind === 'folder' ? '删除这个文件夹？' : '删除这个文件？'}
        message={deleteTarget?.kind === 'recycle'
          ? `回收区里的 ${recycle.length} 个文件会被永久删除，无法恢复。`
          : `「${deleteTarget?.name || ''}」会${deleteTarget?.kind === 'folder' ? '连同文件夹里的文件一起' : ''}移入回收区，所有终端都不再显示。`}
        confirmLabel={deleteTarget?.kind === 'recycle' ? '永久清空' : '移入回收区'}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  )
}

function RecycleList(props: {
  items: WorkspaceRecycleItem[]
  busy: boolean
  onRestore: (item: WorkspaceRecycleItem) => void
  onClear: () => void
}) {
  return (
    <div className="cloud-recycle">
      <div className="cloud-recycle-head">
        <div>
          <strong>回收区</strong>
          <span>{props.items.length} 个文件 · {formatSize(props.items.reduce((sum, item) => sum + Number(item.size || 0), 0))}</span>
        </div>
        {props.items.length > 0 && <button type="button" className="wb-text-button is-danger" disabled={props.busy} onClick={props.onClear}><Icon name="trash" />清空回收区</button>}
      </div>
      {props.items.length === 0 ? (
        <div className="cloud-empty">
          <span className="cloud-empty-icon"><Icon name="trash" /></span>
          <strong>回收区是空的</strong>
        </div>
      ) : (
        <div className="cloud-recycle-list">
          {props.items.map((item) => (
            <div className="cloud-recycle-row" key={item.id}>
              <span className="cloud-file-icon"><Icon name={extension(item.name) && IMAGE_EXTENSIONS.has(extension(item.name)) ? 'image' : 'file'} /></span>
              <div>
                <strong>{item.name}</strong>
                <small>{item.relPath}{item.projectPath ? ` · 项目 ${item.projectPath}` : ''}</small>
              </div>
              <span>{formatSize(item.size)}</span>
              <span>{formatDate(new Date(item.deletedAt).toISOString())}</span>
              <button type="button" disabled={props.busy} onClick={() => props.onRestore(item)}>还原</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

async function downloadBlob(
  client: Client,
  file: WorkspaceFileEntry,
  setError: (message: string) => void,
  setNotice: (message: string) => void,
) {
  try {
    const result = await client.workspaceFileBlob(file.id, 'download')
    saveBlob(result.blob, result.filename || file.name)
    setNotice('已开始下载')
  } catch (failed) {
    setError((failed as Error).message || '下载失败')
  }
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function isImageFile(file: WorkspaceFileEntry): boolean {
  return String(file.mime || '').startsWith('image/') || IMAGE_EXTENSIONS.has(extension(file.name))
}

function isTextFile(file: WorkspaceFileEntry): boolean {
  const mime = String(file.mime || '')
  return mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') || TEXT_EXTENSIONS.has(extension(file.name))
}

function typeLabel(file: WorkspaceFileEntry): string {
  if (isImageFile(file)) return '图片'
  if (isTextFile(file)) return '文本'
  const ext = extension(file.name)
  return ext ? `${ext.toUpperCase()} 文件` : '文件'
}

function formatSize(bytes: number): string {
  const value = Number(bytes || 0)
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date)
}

function parentPath(value: string): string {
  const index = value.lastIndexOf('/')
  return index > 0 ? value.slice(0, index) : ''
}

function crumbName(value: string): string {
  const segments = value.split('/').filter(Boolean)
  return segments[segments.length - 1] || '云空间'
}
