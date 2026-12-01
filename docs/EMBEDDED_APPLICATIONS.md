# 桌面内嵌应用宿主

[English](EMBEDDED_APPLICATIONS_EN.md)

此可选源码能力通过 Host 专用的 `desktopServices.embedded` 承载机构网页。网页入口、协议名、控制器名、目标标识和已验证身份由受信任的 Host 插件提供；公版不包含机构地址、业务范围或默认入口。

桌面为每个应用创建临时隔离的 WebContentsView。远程页面只有固定消息桥，不获得桌面预加载脚本、Node、OAuth 凭据、文件系统或 Agent 浏览器。原生进程核对消息的真实顶层 frame、精确 URL、协议和目标。票据回复还核对挑战、文档代次和有效期，ready 身份不匹配会关闭并清理。

Host 支持 `supported`、`open`、`events`、`layout`、`reply` 和 `close`，没有面向 renderer 的任意脚本、URL 或下载 RPC。调用经过原有的原生 bridge 鉴权。UI 只拿不透明 handle，并通过机构插件的所有者权限检查报告几何区域。单调递增的布局修订防止迟到的请求重新显示已隐藏页面。切换面板隐藏而保留页面；Host 心跳中断、关闭或账号变化清理页面、下载和存储。

只允许入口页与明确配置的消费路径进行顶层导航。下载来源受限，外链交给系统浏览器。跨域请求仍移除 Cookie、CSRF 及 Bearer、Basic 等登录凭据；HTTPS XHR/fetch 请求携带 STS 临时令牌及 OSS V1/V4 请求签名时保留签名，支持网页直接上传对象。签名有效性和对象权限仍由存储服务验证，宿主不提供原生 OAuth 凭据，也不修改浏览器的 CORS 或跨域重定向规则。机构插件负责限制业务范围、配置可信来源并接入原有登录退出生命周期。

请求头规则识别 OSS 的 [V1](https://www.alibabacloud.com/help/en/oss/developer-reference/include-signatures-in-the-authorization-header) 与 [V4](https://www.alibabacloud.com/help/en/oss/developer-reference/recommend-to-use-signature-version-4) 签名格式；不要求配置机构存储域名。HTTP、导航请求、缺少 STS 令牌及不支持的认证格式不适用此例外。


合成测试：`node --test dsh-electron/tests/embedded-policy.test.mjs dsh-electron/tests/embedded-request-headers.test.mjs dsh-electron/tests/native-vault.test.mjs`。真实 Electron 隐藏窗口测试入口为 `dsh-electron/tests/embedded.electron.mjs`，设置独立 `EDUWORK_TEST_OUTPUT` 并使用 Electron 运行。其结果仅验证本机宿主，不替代远程服务或文件业务联调。

`dsh-electron/tests/embedded-upload.electron.mjs` 使用隐藏窗口和本机 HTTPS 接收端验证模拟 PDF 上传、登录凭据过滤及跨域重定向。除独立输出目录外，通过 `EDUWORK_TEST_TLS_CERT`、`EDUWORK_TEST_TLS_KEY` 提供一次性的 localhost 证书和私钥（例如用 OpenSSL 生成自签证书）。证书仅在测试的隔离 session 中按指纹接受，不安装系统信任；测试不调用外部服务。
