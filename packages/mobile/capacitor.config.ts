import type { CapacitorConfig } from '@capacitor/cli'

/**
 * EAB 安卓壳配置。
 *
 * 设计口径见 docs/EAB-安卓端-服务环境管理-2026-12-11.md：
 * - 壳不再写死服务地址：启动进本地「服务环境」页，地址存在本地，可增删改；
 * - 因此 server.url 必须留空（留了就会被硬编码地址接管，永远回不到管理页）；
 * - allowNavigation 用通配，让用户在页面上填的任意域名/IP 都留在 App 内打开，
 *   而不是被系统浏览器接管；
 * - webDir 只放这一张管理页（兼网络诊断兜底页），防白屏。
 */
const config: CapacitorConfig = {
  appId: 'com.eab.workbench',
  appName: 'EAB',
  webDir: 'www',
  server: {
    // 本地源固定为 https://localhost，管理页常驻在这里，聊天页切走也不影响它
    hostname: 'localhost',
    androidScheme: 'https',
    // 允许内网 http 地址（桌面端也支持），https 页面里不做混发
    cleartext: true,
    allowNavigation: ['*'],
    // 远程页加载失败时落到本地管理页：那页能跑 NetCheck，并把地址管理一并摊开
    errorPath: 'index.html',
  },
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
}

export default config