/**
 * 模型多模态（图片 / 视觉）能力判断纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯标签 / 能力数组匹配，不碰 DB、模块级 Map 或全局状态。
 */
import { normalizeCapability } from '../model/model-registry.js'

const VISION_TAGS = new Set([
  'vision',
  'image',
  'images',
  'visual',
  'multimodal',
  'multi_modal',
  'multimodal_input',
  '图片',
  '图片识别',
  '视觉',
  '多模态',
])

/** 模型是否声明了图片 / 多模态输入能力；用于自动选模与图片消息前置校验。 */
export function modelSupportsVision(tags: readonly string[], capabilities: readonly string[] = []): boolean {
  return [...(tags || []), ...(capabilities || [])].some((tag) =>
    VISION_TAGS.has(normalizeCapability(String(tag || '')).replace(/[-\s]+/g, '_')),
  )
}
