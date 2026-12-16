import type { FastifyInstance } from 'fastify'
import type { ServerDeps } from '../deps.js'
import {
  compareDesktopVersions,
  desktopReleaseDownloadUrl,
  latestDesktopRelease,
} from '../desktop/desktop-releases.js'

/**
 * 手机端自更新清单。
 *
 * 安装包和管理后台是同一套：管理员在「安装包管理」里选 Android 磁贴上传统一的
 * universal APK，手机端只读这里最新的 stable 记录，不再维护第二份版本表。
 *
 * 手机端拿原生读到的 versionName 来问「有没有比我新的」，服务端只回答这个事实，
 * 不猜设备、不区分渠道；比较用 desktop-releases 里同一套版本号比较（2026.12.12 这种）。
 */
export function registerMobileAppRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/mobile/app/update', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const query = (req.query || {}) as Record<string, unknown>
    const currentVersion = String(query.currentVersion || '').trim().replace(/^v/i, '')

    const release = latestDesktopRelease(deps.db, 'android', 'universal', 'stable')
    if (!release || !release.enabled) {
      return {
        ok: false,
        error: {
          code: 'MOBILE_RELEASE_MISSING',
          message: '服务端还没有上传 Android 安装包',
        },
      }
    }

    const hasUpdate = !currentVersion || compareDesktopVersions(release.version, currentVersion) > 0
    return {
      ok: true,
      data: {
        platform: 'android',
        channel: 'stable',
        version: release.version,
        currentVersion,
        hasUpdate,
        downloadUrl: desktopReleaseDownloadUrl(release.id),
        fileName: release.fileName,
        size: release.size,
        sha256: release.sha256,
        notes: release.notes,
        publishedAt: new Date(release.createdAt).toISOString(),
      },
    }
  })
}