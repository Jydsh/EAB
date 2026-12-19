/**
 * 内容生成（AGT-19 多模态内容工具 v1）。
 *
 * 独立于对话主链路：只做「文字 → 图片」，结果落进个人云空间，
 * 不复用聊天上下文，也不把图片写进消息历史。
 * 模型选择走用途路由 `image.default`，供应商协议是 OpenAI 兼容的 /images/generations。
 */
import type { FastifyInstance } from 'fastify'
import { basename } from 'node:path'
import { EC, EabError, SC, ulid } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor, type RequestActor } from '../auth/session.js'
import { callImageGeneration } from '../llm.js'
import { resolveModelForPurpose } from '../model/model-registry.js'
import { analyzeVideoBuffer, renderVideoReport, type VideoAnalysisResult } from '../tool/video-analysis.js'
import {
  readUserWorkspaceFileAsync,
  saveUserWorkspaceFile,
  type SavedWorkspaceFile,
} from './workspace.js'

export interface GeneratedImageAsset {
  readonly file: SavedWorkspaceFile
  readonly downloadUrl: string
  readonly modelKey: string
  readonly revisedPrompt?: string
}

export interface VideoAnalysisAsset {
  readonly result: VideoAnalysisResult
  readonly reportFile: SavedWorkspaceFile
  readonly downloadUrl: string
}

function extensionFor(mime: string): string {
  if (mime === 'image/jpeg') return '.jpg'
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/gif') return '.gif'
  return '.png'
}

function videoMimeOf(name: string, mime: string | null): string | null {
  if (mime?.startsWith('video/')) return mime
  const lower = name.toLowerCase()
  if (lower.endsWith('.mp4')) return 'video/mp4'
  if (lower.endsWith('.mov')) return 'video/quicktime'
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.mkv')) return 'video/x-matroska'
  if (lower.endsWith('.avi')) return 'video/x-msvideo'
  return null
}

/** 文字生成图片并存入个人云空间；接口与内置工具共用这一条路径。 */
export async function generateImageToWorkspace(
  deps: ServerDeps,
  actor: RequestActor,
  input: { prompt: string; size?: string; channel?: string; traceId?: string | null },
): Promise<GeneratedImageAsset> {
  const model = resolveModelForPurpose(deps.db, actor.subject.companyId, 'image.default')
  if (!model) {
    throw new EabError(EC.VALIDATION, '还没有可用的图片生成模型', {
      hint: '请在控制台模型页接入 OpenAI 兼容的 /images/generations 端点，并把「图片生成」用途路由到它',
    })
  }
  const result = await callImageGeneration(
    deps.db,
    deps.config.dbPath,
    actor.subject.companyId,
    model.id,
    input.prompt,
    { size: input.size },
  )
  const stamp = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const name = `生成图片-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}-${ulid().slice(-6).toLowerCase()}${extensionFor(result.mime)}`
  const file = saveUserWorkspaceFile(deps, actor, {
    relPath: name,
    buffer: result.image,
    mime: result.mime,
    channel: input.channel ?? 'agent',
    traceId: input.traceId ?? null,
  })
  return {
    file,
    downloadUrl: `/api/workspace/files/${file.id}/download`,
    modelKey: result.modelKey,
    revisedPrompt: result.revisedPrompt,
  }
}

/**
 * 分析个人云空间里的视频文件，并把 Markdown 报告存回同一个云空间。
 * 不新开视频上传通道：网页/桌面/渠道附件先走既有 workspace_files。
 */
export async function analyzeVideoToWorkspace(
  deps: ServerDeps,
  actor: RequestActor,
  input: { fileId: string; prompt?: string; channel?: string; traceId?: string | null },
): Promise<VideoAnalysisAsset> {
  const fileId = String(input.fileId ?? '').trim()
  if (!fileId) throw new EabError(EC.VALIDATION, '需要视频文件 ID')
  const content = await readUserWorkspaceFileAsync(deps, actor, fileId)
  const mime = videoMimeOf(content.name, content.mime)
  if (!mime) {
    throw new EabError(EC.VALIDATION, '这个文件不是视频，无法做视频理解', {
      hint: '支持 MP4 / MOV / WebM / MKV / AVI',
    })
  }
  const result = await analyzeVideoBuffer(deps.db, deps.config.dbPath, actor.subject.companyId, {
    buffer: content.buffer,
    fileName: content.name,
    mime,
    prompt: input.prompt,
  })
  const stamp = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stem = basename(content.name).replace(/\.(mp4|mov|webm|mkv|avi)$/i, '').slice(0, 60) || '视频'
  const name = `视频分析-${stem}-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}-${ulid().slice(-6).toLowerCase()}.md`
  const reportFile = saveUserWorkspaceFile(deps, actor, {
    relPath: name,
    buffer: Buffer.from(renderVideoReport(result), 'utf8'),
    mime: 'text/markdown',
    channel: input.channel ?? 'agent',
    traceId: input.traceId ?? null,
  })
  return {
    result,
    reportFile,
    downloadUrl: `/api/workspace/files/${reportFile.id}/download`,
  }
}

export function registerContentRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 独立内容接口：不进入 /api/chat，避免图片生成污染对话上下文。 */
  app.post<{ Body: { prompt?: string; size?: string } }>('/api/content/images', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    requireScope(actor.subject, SC.WORKSPACE_WRITE)
    const body = req.body ?? {}
    const prompt = String(body.prompt ?? '').trim()
    if (!prompt) throw new EabError(EC.VALIDATION, '请填写图片描述')
    const asset = await generateImageToWorkspace(deps, actor, {
      prompt,
      size: body.size,
      channel: 'web',
      traceId: String(req.id),
    })
    return ok({
      file: asset.file,
      downloadUrl: asset.downloadUrl,
      modelKey: asset.modelKey,
      revisedPrompt: asset.revisedPrompt,
    })
  })

  /** 视频理解：输入个人云空间 fileId，输出摘要、转写、逐帧时间点与 Markdown 报告。 */
  app.post<{ Body: { fileId?: string; prompt?: string } }>('/api/content/videos/analyze', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    requireScope(actor.subject, SC.WORKSPACE_WRITE)
    const body = req.body ?? {}
    const fileId = String(body.fileId ?? '').trim()
    const prompt = String(body.prompt ?? '').trim().slice(0, 1000)
    if (!fileId) throw new EabError(EC.VALIDATION, '请提供视频文件 ID')
    const asset = await analyzeVideoToWorkspace(deps, actor, {
      fileId,
      prompt,
      channel: 'web',
      traceId: String(req.id),
    })
    return ok({
      result: asset.result,
      reportFile: asset.reportFile,
      downloadUrl: asset.downloadUrl,
    })
  })
}
