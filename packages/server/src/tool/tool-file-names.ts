/** xlsx 与 xlsm 共用 OOXML 内容层；xlsm 只多一个 vbaProject 部件，局部改 XML 不会丢宏。 */
export function isXlsxFileName(name: string): boolean {
  return /\.(xlsx|xlsm)$/i.test(name)
}

export function isPptxFileName(name: string): boolean {
  return /\.pptx$/i.test(name)
}

/** Windows 盘符绝对路径或 POSIX 绝对路径；用来判断模型是不是把本机路径塞进了 path。 */
export function looksLikeAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}
