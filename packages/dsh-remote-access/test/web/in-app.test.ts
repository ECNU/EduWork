import assert from 'node:assert/strict'
import test from 'node:test'
import { isInAppBrowser } from '../../src/web/in-app.ts'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1.230804.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.120 Mobile Safari/537.36'

const apps = {
  'WeChat on iPhone': `${IPHONE} Mobile/15E148 MicroMessenger/8.0.49(0x18003137) NetType/WIFI Language/zh_CN`,
  'WeChat on Android': `${ANDROID} XWEB/1220099 MMWEBSDK/20240404 MMWEBID/2307 MicroMessenger/8.0.49.2600(0x28003133) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64`,
  'WeCom': `${IPHONE} Mobile/15E148 wxwork/4.1.22 MicroMessenger/7.0.1 Language/zh ColorScheme/Light`,
  'QQ on iPhone': `${IPHONE} Mobile/15E148 QQ/9.0.60.611 V1_IPH_SQ_9.0.60_1_APP_A Pixel/1179 Core/WKWebView Device/Apple(iPhone 15 Pro) NetType/WIFI QBWebViewType/1 WKType/1`,
  'QQ on Android': `${ANDROID} V1_AND_SQ_9.0.56_6372_YYB_D QQ/9.0.56.16020 NetType/WIFI WebP/0.4.1 AppId/537215580 Pixel/1080`,
  'DingTalk on Android': `${ANDROID} AliApp(DingTalk/7.5.20) com.alibaba.android.rimet/38157218 Channel/700159 language/zh-CN abi/64`,
  'DingTalk on iPhone': `${IPHONE} Mobile/15E148 AliApp(DingTalk/7.5.20) com.laiwang.DingTalk/37567781 Channel/201200 language/zh-Hans-CN WK`,
  'Feishu on Android': `${ANDROID} Lark/7.20.5 LarkLocale/zh_CN ChannelName/Feishu TTWebView/1200130032112`,
  'Feishu on iPhone': `${IPHONE} Mobile/15E148 Lark/7.20.0 LarkLocale/zh_CN ChannelName/Feishu`,
  'Alipay': `${IPHONE} Mobile/15E148 Ariver/1.1.0 AliApp(AP/10.6.10.6000) Nebula WK AlipayClient/10.6.10.6000 Language/zh-Hans Region/CN NebulaX/1.0.0`,
  'Taobao': `${IPHONE} Mobile/15E148 AliApp(TB/10.38.10) WindVane/8.7.2 1179x2556 WK`,
  'Weibo': `${IPHONE} Mobile/15E148 Weibo (iPhone15,2__weibo__14.6.1__iphone__os17.5)`,
  'Douyin': `${IPHONE} Mobile/15E148 aweme_30.6.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/zh Region/CN AppTheme/light BytedanceWebview/d8a21c6`,
  'Baidu': `${IPHONE} Mobile/15E148 SP-engine/2.98.0 main%2F1.0 baiduboxapp/13.62.0.10 (Baidu; P2 17.5) NABar/1.0`,
  'Facebook': `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.40.97;FBBV/621134;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBLC/en_US;FBOP/5]`,
  'Instagram': `${IPHONE} Mobile/15E148 Instagram 336.0.0.18.94 (iPhone15,2; iOS 17_5; en_US; en; scale=3.00; 1179x2556; 612345678)`,
  'LINE': `${IPHONE} Mobile/15E148 Safari Line/14.8.0`,
}

const browsers = {
  'Safari on iPhone': `${IPHONE} Version/17.5 Mobile/15E148 Safari/604.1`,
  // A Home Screen web app says no Safari either, like an app's page: it must not be sent to a browser.
  'a Home Screen web app': `${IPHONE} Mobile/15E148`,
  'Chrome on iPhone': `${IPHONE} CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1`,
  'Chrome on Android': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  'Edge on Android': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 EdgA/126.0.2592.80',
  'QQ Browser': 'Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.86 MQQBrowser/14.8 Mobile Safari/537.36 COVC/046701',
  'UC Browser': 'Mozilla/5.0 (Linux; U; Android 14; zh-CN; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 UCBrowser/17.0.6.1340 Mobile Safari/537.36',
  'Quark': 'Mozilla/5.0 (Linux; U; Android 14; zh-CN; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 Quark/7.2.0.580 Mobile Safari/537.36',
  'Huawei Browser': 'Mozilla/5.0 (Linux; Android 12; HarmonyOS; NOH-AN00; HMSCore 6.13.0.302) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 HuaweiBrowser/15.0.4.312 Mobile Safari/537.36',
  'Safari on a Mac': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Chrome on Windows': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}

test('pages that an app opens itself are recognised by the app\'s token', () => {
  for (const [app, userAgent] of Object.entries(apps)) assert.equal(isInAppBrowser(userAgent), true, app)
})

test('browsers, the Home Screen app among them, are never taken for an app\'s page', () => {
  for (const [browser, userAgent] of Object.entries(browsers)) assert.equal(isInAppBrowser(userAgent), false, browser)
})
