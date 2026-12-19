import { useEffect } from 'react'
import { desktopBridge } from './desktop'

/**
 * 原生标签（网页 / 文件工作区）的公共部分。
 * 正文由主进程 WebContentsView 承载、画在右栏里（见 RailNativePane），
 * 这里只放两件与任何界面无关的事：地址归一化、按对话切换主进程活动会话。
 */

/** 地址栏输入归一化：裸域名补 https，带端口/localhost 补 http，其余原样。 */
export function normalizeAddress(raw: string) {
  const value = raw.trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3}|[\w.-]+:\d+)([/:?#]|$)/i.test(value)) return `http://${value}`
  if (/^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(value)) return `https://${value}`
  return ''
}

/**
 * 原生网页/文件标签按对话归属：切会话时先把主进程的活动会话换成新的。
 * 正文在右栏，右栏收起时这条同步也要一直在，所以它挂在应用根上。
 */
export function NativeTabSessionSync({ sessionId }: { userId: string; sessionId: string }) {
  useEffect(() => {
    const api = desktopBridge()
    if (!api?.setBrowserSession) return
    void Promise.resolve(api.setBrowserSession(sessionId)).catch(() => null)
  }, [sessionId])
  return null
}
