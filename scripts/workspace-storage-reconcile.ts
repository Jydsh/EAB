/**
 * P3d 工作区存储对账 CLI。
 *
 * 运行：
 *   pnpm storage:reconcile
 *   pnpm storage:reconcile -- --sample-limit 50 --repair
 *
 * 只读扫描元数据/版本/回收站与 StoragePool 实际对象；`--repair` 仅修正
 * `storage_quotas.used_bytes`，不删除对象、不改配额上限。
 */
import { openDatabase } from '@eab/storage'
import { loadConfig } from '../packages/server/src/config.js'
import { createS3StoragePool } from '../packages/server/src/backends/s3-storage-pool.js'
import { LocalStoragePool } from '../packages/server/src/backends/storage-pool.js'
import {
  reconcileWorkspaceStorage,
  repairWorkspaceQuotaLedger,
} from '../packages/server/src/backends/workspace-storage-reconcile.js'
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
  const root = argValue('--root') ?? workspaceRootFor(config.dbPath, config.workspacesDir)
  const pool =
    createS3StoragePool(config.objectStorage) ??
    new LocalStoragePool({ root: () => root })
  const db = openDatabase({ path: config.dbPath, readOnly: !hasFlag('--repair') })
  try {
    const report = await reconcileWorkspaceStorage({
      db,
      pool,
      root,
      companyId: argValue('--company') ?? config.companyId,
      companyLimitBytes: config.workspaceCompanyQuotaBytes,
      sampleLimit: Number(argValue('--sample-limit') ?? 20),
    })
    const repair = hasFlag('--repair') ? repairWorkspaceQuotaLedger(db, report) : null
    console.log(JSON.stringify({ ...report, repair }, null, 2))
    if (report.missingObjects || report.sizeMismatches || report.company.overLimit) {
      process.exitCode = 1
    }
  } finally {
    db.close()
    await pool.close?.().catch(() => undefined)
  }
}

await main()
