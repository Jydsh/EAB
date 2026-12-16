/**
 * 分享链接落地页（`GET /s/:token`）。
 *
 * 收链接的人没有账号，页面只做三件事：说清这是谁的哪条对话、把正文按顺序摆出来、
 * 说明链接什么时候失效。不引脚本、不引外部字体，手机浏览器打开即读。
 */
import { SHARE_MAX_DAYS } from './chat-share.js'

function esc(value: string): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch)
}

function stamp(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return ''
  const ms = typeof value === 'number' ? value : Number(value)
  const date = new Date(Number.isFinite(ms) ? ms : String(value))
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex, nofollow" />
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light; --ink:#16211f; --sub:#6b7774; --line:#e8ecea; --brand:#0f6b5c; --bg:#f6f8f7; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink);
    font: 16px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .wrap { max-width: 720px; margin: 0 auto; padding: 28px 18px 56px; }
  .card { background:#fff; border-radius:16px; padding:20px 18px; box-shadow:0 1px 2px rgba(16,33,30,.05); }
  h1 { margin:0 0 6px; font-size:20px; line-height:1.45; font-weight:650; }
  .meta { color:var(--sub); font-size:13px; }
  .msg { padding:16px 0; border-top:1px solid var(--line); }
  .msg:first-of-type { border-top:0; }
  .who { font-size:12px; letter-spacing:.04em; color:var(--sub); margin-bottom:6px; }
  .me .who { color:var(--brand); }
  .txt { white-space:pre-wrap; word-break:break-word; }
  .empty, .dead { color:var(--sub); }
  .dead h1 { color:var(--ink); }
  .foot { margin-top:16px; text-align:center; color:var(--sub); font-size:12px; }
  a { color:var(--brand); }
</style>
</head>
<body><div class="wrap">${body}</div></body>
</html>`
}

export interface SharePageInput {
  title: string
  createdAt: number | string
  expiresAt: number | null
  messages: { role: string; text: string; created_at: number | string }[]
}

export function sharePageHtml(input: SharePageInput): string {
  const rows = input.messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim())
    .map((m) => {
      const mine = m.role === 'user'
      return `<div class="msg${mine ? ' me' : ''}">
  <div class="who">${mine ? '提问' : 'EAB'}</div>
  <div class="txt">${esc(m.text)}</div>
</div>`
    })
    .join('\n')
  const body = `<div class="card">
  <h1>${esc(input.title || '未命名对话')}</h1>
  <div class="meta">${esc(stamp(input.createdAt))}${input.messages.length ? ` · ${input.messages.length} 条` : ''}</div>
  ${rows || '<div class="msg empty">这条对话还没有正文。</div>'}
</div>
<div class="foot">只读分享${input.expiresAt ? ` · 链接 ${esc(stamp(input.expiresAt))} 前有效` : ''}</div>`
  return shell(input.title || '对话分享', body)
}

export function shareDeadPageHtml(reason: 'missing' | 'expired'): string {
  const text = reason === 'expired' ? '这个分享链接已经到期。' : '这个分享链接已失效。'
  const body = `<div class="card dead">
  <h1>${text}</h1>
  <div class="meta">可以让分享的人重新发一条链接，最长 ${SHARE_MAX_DAYS} 天。</div>
</div>`
  return shell('分享链接已失效', body)
}