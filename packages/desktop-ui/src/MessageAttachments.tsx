import { useEffect, useRef, useState } from 'react'
import type { ChatMessageAttachment, EabClient } from './api'
import { Icon } from './Icons'

export interface ImagePreviewTarget {
  name: string
  src: string
  workspaceFileId?: string
}

interface MessageAttachmentsProps {
  client: EabClient
  attachments: ChatMessageAttachment[]
  onPreviewImage: (target: ImagePreviewTarget) => void
  onDownload: (attachment: ChatMessageAttachment) => void
}

export function MessageAttachments({ client, attachments, onPreviewImage, onDownload }: MessageAttachmentsProps) {
  const visible = attachments.filter((item) => item && item.name)
  if (visible.length === 0) return null
  const images = visible.filter(isImageAttachment)
  return (
    <div className={`message-attachments${images.length === 1 ? ' is-single-image' : ''}`}>
      {visible.map((item, index) => isConversationAttachment(item) ? (
        <span className="message-conversation" key={`conversation-${item.conversationId || item.name}-${index}`}>
          <span className="message-conversation-icon"><Icon name="chat" /></span>
          <span>
            <strong>{item.conversationTitle || item.name}</strong>
            <small>对话历史 · 作为本轮上下文</small>
          </span>
        </span>
      ) : isImageAttachment(item) ? (
        <ImageAttachment
          key={`${item.workspaceFileId || item.name}-${index}`}
          client={client}
          attachment={item}
          onPreview={onPreviewImage}
          onDownload={onDownload}
        />
      ) : (
        <FileAttachment
          key={`${item.workspaceFileId || item.name}-${index}`}
          attachment={item}
          onDownload={onDownload}
        />
      ))}
    </div>
  )
}

function ImageAttachment({
  client,
  attachment,
  onPreview,
  onDownload,
}: {
  client: EabClient
  attachment: ChatMessageAttachment
  onPreview: (target: ImagePreviewTarget) => void
  onDownload: (attachment: ChatMessageAttachment) => void
}) {
  const [src, setSrc] = useState('')
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>(
    attachment.workspaceFileId ? 'loading' : 'failed',
  )
  const urlRef = useRef('')

  useEffect(() => {
    const fileId = String(attachment.workspaceFileId || '')
    if (!fileId) {
      setState('failed')
      return
    }
    let active = true
    setState('loading')
    void client.workspaceFileBlob(fileId, 'preview').then((file) => {
      if (!active) return
      const url = URL.createObjectURL(file.blob)
      urlRef.current = url
      setSrc(url)
      setState('ready')
    }).catch(() => {
      if (active) setState('failed')
    })
    return () => {
      active = false
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current)
        urlRef.current = ''
      }
    }
  }, [attachment.workspaceFileId, client])

  if (state === 'failed') {
    return <FileAttachment attachment={attachment} onDownload={onDownload} note={attachment.workspaceFileId ? '图片预览失败，点此下载' : '未保存到云空间'} />
  }

  return (
    <button
      type="button"
      className={`message-image${state === 'loading' ? ' is-loading' : ''}`}
      onClick={() => src && onPreview({ name: attachment.name, src, workspaceFileId: attachment.workspaceFileId || undefined })}
      title={state === 'ready' ? `查看大图：${attachment.name}` : `正在加载 ${attachment.name}`}
      disabled={state !== 'ready'}
      data-workspace-file-id={attachment.workspaceFileId || ''}
    >
      {state === 'ready' ? <img src={src} alt={attachment.name} /> : <span className="spinner small" />}
      <span className="message-image-caption">
        <span>{attachment.name}</span>
        {attachment.size ? <small>{formatSize(attachment.size)}</small> : null}
      </span>
    </button>
  )
}

function FileAttachment({
  attachment,
  onDownload,
  note,
}: {
  attachment: ChatMessageAttachment
  onDownload: (attachment: ChatMessageAttachment) => void
  note?: string
}) {
  const available = Boolean(attachment.workspaceFileId)
  return (
    <button
      type="button"
      className={`message-file${available ? '' : ' is-unavailable'}`}
      onClick={() => { if (available) onDownload(attachment) }}
      disabled={!available}
      title={available ? `下载 ${attachment.name}` : note || '文件不可用'}
      data-workspace-file-id={attachment.workspaceFileId || ''}
    >
      <i>{fileExtension(attachment.name)}</i>
      <span>
        <strong>{attachment.name}</strong>
        <small>{note || (attachment.size ? formatSize(attachment.size) : '文件')}</small>
      </span>
    </button>
  )
}

export function isConversationAttachment(attachment: ChatMessageAttachment): boolean {
  return Boolean(attachment.conversationId) || String(attachment.type || '') === 'application/x-eab-conversation'
}

export function isImageAttachment(attachment: ChatMessageAttachment): boolean {
  const mime = String(attachment.workspaceMime || attachment.type || '')
  if (/^image\//i.test(mime)) return true
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(attachment.name || ''))
}

function fileExtension(name: string): string {
  const match = /\.([a-z0-9]{1,6})$/i.exec(String(name || ''))
  return match ? match[1].toUpperCase() : 'FILE'
}

function formatSize(size?: number) {
  if (!size) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}
