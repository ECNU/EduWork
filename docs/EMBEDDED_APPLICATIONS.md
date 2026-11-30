# 桌面内嵌应用宿主

[English](EMBEDDED_APPLICATIONS_EN.md)

此可选源码能力通过 Host 专用的 `desktopServices.embedded` 承载机构网页。网页入口、协议名、控制器名、目标标识和已验证身份由受信任的 Host 插件提供；公版不包含机构地址、业务范围或默认入口。

桌面为每个应用创建临时隔离的 WebContentsView。远程页面只有固定消息桥，不获得桌面预加载脚本、Node、OAuth 凭据、文件系统或 Agent 浏览器。原生进程核对消息的真实顶层 frame、精确 URL、协议和目标。票据回复还核对挑战、文档代次和有效期，ready 身份不匹配会关闭并清理。

Host 支持 `supported`、`open`、`events`、`layout`、`reply` 和 `close`，没有面向 renderer 的任意脚本、URL 或下载 RPC。调用经过原有的原生 bridge 鉴权。UI 只拿不透明 handle，并通过机构插件的所有者权限检查报告几何区域。单调递增的布局修订防止迟到的请求重新显示已隐藏页面。切换面板隐藏而保留页面；Host 心跳中断、关闭或账号变化清理页面、下载和存储。

只允许入口页与明确配置的消费路径进行顶层导航。下载来源受限，外链交给系统浏览器，跨域请求移除凭据头。机构插件负责限制业务范围、配置可信来源并接入原有登录退出生命周期。


合成测试：`node --test dsh-electron/tests/embedded-policy.test.mjs dsh-electron/tests/native-vault.test.mjs`。真实 Electron 隐藏窗口测试入口为 `dsh-electron/tests/embedded.electron.mjs`，设置独立 `EDUWORK_TEST_OUTPUT` 并使用 Electron 运行。其结果仅验证本机宿主，不替代远程服务或文件业务联调。
