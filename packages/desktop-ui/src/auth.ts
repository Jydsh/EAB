/**
 * 与服务端 `deriveClientVerifier` 同口径：
 * PBKDF2-HMAC-SHA256、固定盐 `eab-client-v1:v1`、5 万次、32 字节输出、hex。
 * 明文密码不离开渲染进程，只提交派生材料。
 */
export async function deriveClientVerifier(password: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode('eab-client-v1:v1'),
      iterations: 50_000,
      hash: 'SHA-256',
    },
    key,
    256,
  )
  return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
