/**
 * Pages that another app opens itself, as WeChat or QQ do after scanning the
 * pairing QR code. Their storage belongs to the app, they cannot be added to
 * the Home Screen, and only the user can move them to the system browser,
 * from the app's menu. Known only by the app's own token in the User-Agent:
 * a browser must never be sent to a browser, and an app page this misses
 * still meets the capability check before pairing. The tokens of apps from
 * outside China follow inapp-spy (MIT).
 */
const APPS = [
  /\bMicroMessenger\//i, // WeChat, and WeCom, which names it too
  /\bQQ\/\d/i, // the QQ app; QQ Browser says MQQBrowser and is a browser
  /\bDingTalk\b/i,
  /\bLark\//i, // Feishu
  /\bAlipayClient\//i,
  /\bAliApp\(TB\//i, // Taobao
  /__weibo__/i,
  /\baweme|\bBytedanceWebview\//i, // Douyin and other ByteDance apps
  /\bbaiduboxapp\//i,
  /\bFB[\w_]+\//, // Facebook and Messenger
  /\bInstagram\b/,
  /\bLine\/[\d.]+/,
  /\bLinkedInApp\b/,
  /\bmusical_ly|\bTikTok\b/i,
] as const

export const isInAppBrowser = (userAgent: string): boolean => APPS.some(app => app.test(userAgent))
