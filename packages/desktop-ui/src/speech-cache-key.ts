/**
 * 语音缓存键：把「谁在说话」和「说的哪句」分开。
 *
 * 同一句文本在不同音色方案下是两段不同的音频（换了「我的声音」、改了音色描述、换了 seed
 * 都会换人），所以键里必须带方案指纹；否则用户换配音后重播一句，放出来还是旧音色。
 * 方案未知（旧服务端不回 `x-tts-scheme`）用 `-` 占位，退化成只按声音 id 分桶。
 */
export function speechCacheKey(voiceId: string | undefined, scheme: string | undefined, text: string): string {
  return `${voiceId || 'default'}|${String(scheme || '').trim() || '-'}|${text}`
}
