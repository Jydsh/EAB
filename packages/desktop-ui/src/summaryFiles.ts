/**
 * 右栏摘要「最近文件」的纯计算部分：与渲染解耦，方便直接跑用例。
 * 口径对齐网页版 chat.js：图片行先按缩略图渲染且暂不占位，取不到内容的整行撤掉，不留点进去是空的条目。
 */

/** 能出缩略图的图片后缀，与网页版 SUMMARY_THUMB_EXTS 一致。 */
export const SUMMARY_THUMB_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

export function fileExtOf(name: string): string {
  const raw = String(name || '')
  if (!raw.includes('.')) return ''
  return (raw.split('.').pop() || '').toLowerCase()
}

/** 这一条是不是要走缩略图：图片后缀且拿到了文件 id（没有 id 就取不到 preview）。 */
export function needsThumb(file: { id?: string; name?: string }): boolean {
  return Boolean(file.id) && SUMMARY_THUMB_EXTS.has(fileExtOf(file.name || ''))
}

/**
 * 真正列出来的最近文件：
 * - 非图片行原样保留；
 * - 图片行只有缩略图到手才出现（网页版 is-thumb-pending 的等价物），没到手或取不到都不列。
 */
export function visibleSummaryFiles<T extends { id?: string; name?: string }>(
  files: T[],
  thumbs: Record<string, string>,
): T[] {
  return files.filter((file) => {
    if (!needsThumb(file)) return true
    return Boolean(thumbs[String(file.id || '')])
  })
}
