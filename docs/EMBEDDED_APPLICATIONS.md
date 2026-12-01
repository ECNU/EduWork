# 桌面内嵌应用宿主

[English](EMBEDDED_APPLICATIONS_EN.md)

此可选源码能力通过 Host 专用的 `desktopServices.embedded` 承载机构网页。网页入口、协议名、控制器名、目标标识和已验证身份由受信任的 Host 插件提供；公版不包含机构地址、业务范围或默认入口。

桌面为每个应用创建临时隔离的 WebContentsView。远程页面只有固定消息桥，不获得桌面预加载脚本、Node、OAuth 凭据、文件系统或 Agent 浏览器。原生进程核对消息的真实顶层 frame、精确 URL、协议和目标。票据回复还核对挑战、文档代次和有效期，ready 身份不匹配会关闭并清理。

Host 支持 `supported`、`open`、`events`、`layout`、`reply` 和 `close`，没有面向 renderer 的任意脚本、URL 或下载 RPC。调用经过原有的原生 bridge 鉴权。UI 只拿不透明 handle，并通过机构插件的所有者权限检查报告几何区域。单调递增的布局修订防止迟到的请求重新显示已隐藏页面。切换面板隐藏而保留页面；Host 心跳中断、关闭或账号变化清理页面、下载和存储。

只允许入口页与明确配置的消费路径进行顶层导航。下载来源受限，外链交给系统浏览器。网页自身的业务请求沿用 Chromium 的正常网络行为：宿主不改写请求头，不判断 Key、签名算法、认证协议或存储厂商；鉴权与对象权限由目标服务验证。Cookie、CORS 和重定向由浏览器处理，不关闭 Web 安全检查。

网页会话与桌面、普通浏览器及 Agent 浏览器隔离。宿主不会向网页请求注入桌面 OAuth 凭据或原生 bridge 密钥；学校等机构插件通过绑定挑战的一次性票据建立网页自己的会话。机构插件负责配置可信入口并接入原有登录退出生命周期。

合成测试：`node --test dsh-electron/tests/embedded-policy.test.mjs dsh-electron/tests/native-vault.test.mjs`。真实 Electron 隐藏窗口测试入口为 `dsh-electron/tests/embedded.electron.mjs`，设置独立 `EDUWORK_TEST_OUTPUT` 并使用 Electron 运行。其结果仅验证本机宿主，不替代远程服务或文件业务联调。

`dsh-electron/tests/embedded-upload.electron.mjs` 使用隐藏窗口和本机 HTTPS 接收端验证模拟 PDF 上传、网页请求头透传、会话隔离、CORS 及重定向。除独立输出目录外，通过 `EDUWORK_TEST_TLS_CERT`、`EDUWORK_TEST_TLS_KEY` 提供一次性的 localhost 证书和私钥（例如用 OpenSSL 生成自签证书）。证书仅在测试的隔离 session 中按指纹接受，不安装系统信任；测试不调用外部服务。
