import { readFileSync } from 'node:fs'
import { S3StoragePool } from '../backends/s3-storage-pool.js'
import type { ObjectStorageConfig, ServerConfig } from '../config.js'

/**
 * 独立日志桶归档：优先使用 EAB_LOG_S3_* 的 endpoint/凭证，缺省复用工作区 S3。
 * 未配置 EAB_LOG_S3_BUCKET 时返回 undefined，日志只留本地 archive。
 *
 * 归档对象可要求服务端加密（SSE-S3 或 SSE-KMS）；本地日志目录仍由主机磁盘加密
 * 或 ACL 保护，避免逐行加密破坏 Vector 的 JSON 解析。
 */
export function createLogArchiveUploader(config: ServerConfig): ((file: string, key: string) => Promise<void>) | undefined {
  const bucket = config.logS3Bucket?.trim()
  if (!bucket) return undefined

  const base = config.objectStorage
  const endpoint = (config.logS3Endpoint?.trim() || base?.endpoint || '').replace(/\/+$/, '')
  const accessKey = config.logS3AccessKey?.trim() || base?.accessKey || ''
  const secretKey = config.logS3SecretKey?.trim() || base?.secretKey || ''
  if (!endpoint || !accessKey || !secretKey) return undefined

  const prefix = (config.logS3Prefix?.trim() || 'logs').replace(/^\/+|\/+$/g, '')
  const storage: ObjectStorageConfig = {
    driver: 's3',
    endpoint,
    bucket,
    region: config.logS3Region?.trim() || base?.region || 'us-east-1',
    accessKey,
    secretKey,
    prefix,
    forcePathStyle: base?.forcePathStyle ?? true,
    required: false,
  }
  const pool = new S3StoragePool(storage)

  const headers: Record<string, string> = {}
  const sse = config.logS3Sse?.trim()
  if (sse) {
    headers['x-amz-server-side-encryption'] = sse
    if (sse === 'aws:kms' && config.logS3KmsKeyId?.trim()) {
      headers['x-amz-server-side-encryption-aws-kms-key-id'] = config.logS3KmsKeyId.trim()
    }
  }

  return async (file, key) => {
    await pool.put(`archive/${key}`, readFileSync(file), {
      contentType: 'application/x-ndjson',
      overwrite: true,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    })
  }
}
