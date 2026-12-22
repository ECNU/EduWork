# 变更记录 / Changelog

## 0.1.11 — Unreleased

- 远程设备可以收到电脑的提醒：在设备设置的“设备提醒”里打开后，电脑上有审批、提问、任务完成或失败，以及插件通知时推送到这台设备，正在查看对应对话时不推送，点提醒打开对应对话。提醒只写类别和电脑名称，由电脑直接发给浏览器的推送服务，中继不参与；打开时会先发一条测试提醒，收不到就说明原因并保持关闭。配对页按浏览器和系统版本列出添加到主屏幕的步骤并用箭头指出按钮位置，安卓在配对后提示一次，并先引导允许浏览器添加桌面图标。需要更新中继、电脑端插件和 EduWork 桌面版（desktop-services 提供通知列表）。

- Remote devices can get the computer's notices: once turned on under "Device notices" in the device's settings, approvals, questions, finished or failed tasks and plugin notices on the computer are pushed to the device, except while the conversation is on screen, and tapping one opens its conversation. A notice names only its kind and the computer; the computer sends it straight to the browser's push service, without the relay. Turning notices on sends a test notice first and, if it does not arrive, says why and stays off. The pairing page lists the steps to add it to the Home Screen for the browser and system version in use, with an arrow at the button; Android shows them once after pairing, starting with letting the browser add home screen icons. Update the relay, the computer's plugin and the EduWork desktop app (desktop-services provides the notices).

## 0.1.9 — Unreleased

- 支持 DSH 0.3.0-rc.2。远程设备照常能查看模型列表、为会话和子智能体选择模型，会话的已读和提醒标记与电脑同步，电脑上启用或停用插件后远程界面跟着更新。DSH 0.3 新增的用其他应用打开电脑上的文件、连接器账户、导入 DeepSeek 网站对话和 DSH 自带的远程连接只能在电脑上使用；电脑操控（Computer Use）的设置和系统权限也只能在电脑上管理，智能体请求操控某个应用时，远程设备和其他审批一样可以允许或拒绝。插件推荐卡片在远程设备上只能查看，启用插件要在电脑上操作。只需更新电脑端，中继不用更新。

- Support DSH 0.3.0-rc.2. Remote devices still list models and choose one for a session or subagent, read and reminder marks of sessions follow the computer's, and the remote interface follows plugins the computer turns on or off. What DSH 0.3 adds for opening the computer's files in other applications, connector accounts, importing conversations from the DeepSeek website and DSH's own remote connection is available on the computer only; Computer Use's settings and system permissions are managed on the computer too, and when the agent asks to operate an application, a remote device can allow or deny it like other approvals. Plugin recommendation cards are view-only on remote devices; enable the plugin on the computer. Only computers need updating; the relay does not.

- 用微信、QQ、钉钉、飞书等 App 扫描配对二维码时，配对页先提示点右上角“···”改用浏览器打开，并提供复制链接；仍可选择在 App 里使用，同时说明配对只保存在这个 App 里、不能添加到主屏幕。此前配对保存在 App 里，之后从浏览器打开时显示尚未配对。配对页在配对前就检查浏览器是否支持远程访问，不支持时只提供复制链接，电脑上不再多出一台用不了的设备。电脑上的添加设备说明也提到了这种情况。需要更新中继和电脑端。

- When the pairing QR code is scanned with an app such as WeChat, QQ, DingTalk or Feishu, the pairing page first asks to open it in a browser from the app's ··· menu at the top right and offers to copy the link; it can still pair inside the app, noting that the pairing is kept only in that app and cannot be added to the Home Screen. Such pairings used to stay in the app, so opening the relay in a browser later showed no paired computer. The pairing page now checks before pairing that the browser supports remote access and, where it does not, offers only to copy the link, so the computer no longer lists a device that cannot connect. The computer's instructions for adding a device mention this as well. Update the relay and computers.

## 0.1.8 — Unreleased

- 修复远程设备上机构模型一直加载失败（“Gateway authorization changed; start a new model request”），刷新页面也不恢复，电脑上却正常。中继与机构模型服务同域名时，电脑到中继的连接可能接着用一次模型请求留下的网络连接，那次请求的授权就带进了远程设备的所有请求，重新登录后它失效，模型列表随之失败。电脑到中继的连接现在不再沿用这份授权。只需更新电脑端，中继不用更新。

- Fix organization models that kept failing to load on remote devices ("Gateway authorization changed; start a new model request"), even after reloading, while the computer listed them. With the relay on the domain of the organization's model service, the computer's connection to the relay could take over a network connection a model request had left open, and every request from a remote device then carried that request's authorization, which no longer held once the member signed in again. The computer's relay connections no longer carry it over. Only computers need updating; the relay does not.

- 修复 iOS / iPadOS 16.4–18 上，远程界面里的菜单和卡片出现在窗口角落，而不在所点的按钮旁边：访问模式、模型选择、会话统计、Token 用量、上下文用量、本轮用量以及各处“更多”菜单都受影响。DSH 用 CSS 锚点定位摆放它们，Safari 从 iOS 26 才支持；远程网页现在会在浏览器不支持时自己把它们放到按钮旁边。只需更新中继，电脑端不用更新。

- Fix menus and cards in the remote interface on iOS / iPadOS 16.4–18 that appeared in a corner of the window instead of next to the control that opened them: access mode, model selection, session statistics, token usage, context usage, turn usage and the "more" menus. DSH places them with CSS anchor positioning, which Safari supports only from iOS 26; the remote web page now places them next to their controls when the browser cannot. Only the relay needs updating; computers do not.

- 远程设备现在可以使用侧边聊天。此前电脑拒绝远程设备开启和关闭侧边聊天，设备上反复提示“操作失败，请重试。”需要更新电脑端，中继不用更新；提示反复出现和提示文字看不清的问题由侧边聊天插件 `@eduwork/dsh-side-chat` 修复，电脑上的这个插件也要一并更新。

- Remote devices can now use side chats. The computer used to refuse to open or close one for a remote device, which then kept showing "Something went wrong. Try again." Computers need updating; the relay does not. The repeated and hard-to-read notice is fixed in the side chat plugin `@eduwork/dsh-side-chat`, which computers need to update as well.

## 0.1.7 — 2026-11-15

- 修复 iOS / iPadOS 16.4–17.3 上远程界面白屏：配对成功、电脑上也显示已连接，但设备上什么都不显示。远程网页现在会补上这些系统缺少的浏览器功能，DSH 界面也能正常加载。低于 16.4 的系统会提示版本过低，不再白屏。只需更新中继，电脑端不用更新。

- Fix a blank remote interface on iOS / iPadOS 16.4–17.3, where pairing succeeded and the computer showed the device as connected but nothing appeared on it. The remote web page now fills in the browser features these versions lack, so the DSH interface loads as well. Older versions are told the system is too old instead of showing a blank page. Only the relay needs updating; computers do not.

- 修复电脑启用“思考过程机器翻译”后远控页面无法启动的问题；远端翻译沿用电脑已配置的服务与限制，配置仍仅能在电脑上修改。
- Fix remote workbench startup with reasoning machine translation enabled. Remote translation uses the Host's configured service and limits; preferences remain editable only on the computer.

## 0.1.6 — 2026-11-12

- 兼容 DSH 0.2.2-rc.2；将已验证的 0.2.2 预发布 API 系列纳入有界兼容范围，保留原有受支持的宿主。 适配 Office Kit、搜索 provider、子代理停止及账号通知接口；继续拒绝本机终端和配置管理接口。
- Support DSH 0.2.2-rc.2 and the qualified 0.2.2 prerelease API family while retaining previously supported hosts. Adapt Office Kit, search providers, subagent interruption and account notification RPCs; retain terminal and configuration-management restrictions.
- 补齐新版会话状态与事件、工具结果订阅、文件搜索、会话团队开关、定时任务和 Markdown 导出接口，并以真实 rc.2 网页宿主的接口清单检查允许与拒绝边界。
- Cover new session state/events, tool-result subscriptions, file search, per-session team mode, scheduled tasks and Markdown export. Verify the allow/deny boundary against an actual rc.2 web-host inventory.

## 0.1.5 — 2026-11-07

- 连接在生成配对码时关闭后，及时清理待确认请求。
- Drop a pending approval when the connection closes while its pairing code is being computed.

- 修复 DSH 0.2.2 上手机布局错位：远程设备上侧栏打开后是空白遮罩、左上角出现两套按钮。DSH 0.2.2 已自带手机布局，插件不再覆盖它的布局，只保留远程设备上设置仅可查看的提示。兼容范围改为 DSH 0.2.2-rc.1 及以上，DSH 0.2.1 宿主请继续使用 0.1.4。

- Fix the phone layout on DSH 0.2.2, where a remote device's sidebar opened as an empty mask and the top-left corner showed two sets of buttons. DSH 0.2.2 fits itself to phones, so the plugin no longer overrides its layout and only keeps settings view only on remote devices. The plugin now requires DSH 0.2.2-rc.1 or later; DSH 0.2.1 hosts should keep 0.1.4.

## 0.1.3 — Unreleased

- 兼容声明接纳已验证的 DSH 0.2.2-rc.1 与 Cordis 4.1；保留原有功能、配置及受支持的旧宿主范围。
- Accept qualified DSH 0.2.2-rc.1 and Cordis 4.1 peers, retaining existing behavior, configuration and supported older hosts.

## 0.1.2 — 2026-10-26

- 修复运行中安装或启用远控插件后，远端无法保存预览版说明确认状态的问题。
- 设置页支持机构账号与自建中继切换、机构登录、连接测试和重试；添加设备入口始终显示，并说明不可用原因。
- 机构鉴权被拒绝时显示通用排错提示，不再将所有失败都关联到固定的电脑数量上限。

- Fix saving the preview notice acknowledgment remotely after installing or enabling the plugin while DSH is running.
- Add organization/account and self-hosted relay selection, organization sign-in, connection testing and retry actions. Keep the add-device entry visible with an explanation when unavailable.
- Show general recovery guidance for rejected organization authentication instead of associating every failure with a fixed computer limit.

## 0.1.1 — 2026-10-24

- 随 npm 包提供中英文自托管中继部署指南：固定版本启动、Key、HTTPS/Nginx、路径前缀、systemd、OIDC、iframe 与排错。
- 澄清同源集成的信任范围，以及直接终端接口与 Agent 权限的区别；运行代码与协议不变。

- Include bilingual relay deployment guides covering pinned npm startup, access keys, HTTPS/Nginx, path prefixes, systemd, OIDC, iframe integration and troubleshooting.
- Clarify same-origin trust boundaries and direct terminal APIs versus Agent permissions; runtime code and protocol are unchanged.

## 0.1.0 — 2026-10-23

- 首个版本：在手机或其他电脑的浏览器中使用本机的 DSH，包含 DSH 插件与设置页、可自托管的中继和网页客户端。
- 连接端到端加密；新设备须在电脑上核对配对码并允许，可逐台移除。
- 远程设备可查看与新建会话、继续或停止任务、审批与回答提问、预览与下载成果；设置只能查看，账号、凭据、插件管理等仅限本机。
- 手机上沿用 DSH 自己的界面，按窄屏调整侧栏与设置弹窗。
- 中继可凭机构登录的 ID Token 或接入密钥接纳电脑，并限制每个账号的电脑数和连接频率；发行版可预置机构的中继，用户登录后即可使用。
- 支持带路径前缀的中继地址；通过 `RELAY_FRAME_ANCESTORS` 配置允许嵌入的门户来源，默认禁止嵌入。
- 随包提供协议文档；Node.js 最低版本为 24.22.1，与部署说明中的安全更新基线一致。

- First version: use DSH on this computer from a browser on a phone or another computer, with the DSH plugin and its settings page, a self-hostable relay and the web client.
- Connections are end-to-end encrypted; a new device must be allowed on the computer after checking its pairing code, and devices can be removed one by one.
- Remote devices can view and start sessions, continue or stop tasks, approve and answer questions, and preview and download results; settings are view only, and accounts, credentials and plugin management stay on the computer.
- Phones get DSH's own interface, with the sidebar and the settings dialog fitted to narrow screens.
- The relay admits computers by an organization's ID Token or by an access key, and limits computers per account and connection rates; a distribution can preset its organization's relay, ready once the user signs in.
- Relay URLs support path prefixes; `RELAY_FRAME_ANCESTORS` configures which portals may embed the page, with embedding denied by default.
- Includes the protocol documentation; requires Node.js 24.22.1 or newer, matching the security update baseline in the deployment guide.
