/**
 * P3c 工作区存量迁移：本地 workspacesDir → S3 对象存储。
 *
 * 运行：
 *   pnpm storage:migrate
 *   pnpm storage:migrate -- --company <companyId> --no-verify --concurrency 4
 *
 * 只复制，不删除本地文件；迁移完成后本地目录作为只读/读写缓存继续保留。
 * 对账方式：上传后重新下载对象，逐个比对 SHA-256。
 */
import { loadConfig } from '../packages/server/src/config.js'
import { createS3StoragePool } from '../packages/server/src/backends/s3-storage-pool.js'
import { WorkspaceStorageCache } from '../packages/server/src/backends/workspace-storage-cache.js'
import { workspaceRootFor } from '../packages/server/src/workspace-recycle.js'

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name)
}

async function main(): Promise<void> {
  const config = loadConfig()
  const pool = createS3StoragePool(config.objectStorage)
  if (!pool) {
    console.error('未配置 EAB_S3_ENDPOINT / EAB_S3_BUCKET / 密钥，无法迁移到对象存储。')
    process.exitCode = 1
    return
  }

  const root = argValue('--root') ?? workspaceRootFor(config.dbPath, config.workspacesDir)
  const concurrency = Number(argValue('--concurrency') ?? 1)
  const cache = new WorkspaceStorageCache({
    pool,
    root,
    enabled: true,
    onError: (error, context) => console.warn(`[workspace-migrate] ${context}`, error),
  })

  console.log(`迁移目录：${root}`)
  console.log(`对象存储：${config.objectStorage?.endpoint}/${config.objectStorage?.bucket} 前缀 ${config.objectStorage?.prefix || '(空)'}`)
  const stats = await cache.migrateFromLocal({
    companyId: argValue('--company'),
    concurrency: Number.isFinite(concurrency) ? concurrency : 1,
    verify: !hasFlag('--no-verify'),
  })
  console.log(JSON.stringify(stats, null, 2))
  if (stats.failed || stats.mismatch) process.exitCode = 1
}

await main()
