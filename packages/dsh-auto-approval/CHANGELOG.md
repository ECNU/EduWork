# 变更记录 / Changelog

## 0.1.2 — Unreleased

- 插件标记为可以审查（`reviewable: true`）的确认也审查：浏览器插件标记的确认（包括智能体通过 `browser_act` 的 `confirm` 发起的；拖放和不知道网站的上传不标记），以及日历、日历订阅和课表导入插件的写入。只问用户是否明确要求了这一步，对象、网站、日期和内容是否一致，问法要求付款即使用户要求过也交给用户，最终按分数，概率不低于 0.7 就放行；送审时带上当前时间。没有标记的询问，例如用户 hooks 的，照常交给用户；插件先让后面的策略决定。
- Confirmations a plugin marks for review (`reviewable: true`) are reviewed too: the browser plugin's marked ones, including those the Agent asks for through `browser_act`'s `confirm` (drops and uploads to a website it cannot name are not marked), and the writes of the calendar, calendar subscription and timetable import plugins. One question, whether the user asked for this very step with the same object, website, date and content, allowed at 0.7 or more by score alone, the question asking that paying go to the user even when they asked for it; the review is sent the current time. Asks without the mark, such as a user's hooks', go to the user as before; the plugins let the policies after them decide first.

## 0.1.0 — Unreleased

- 首个版本：在专门的权限预设下，用固定规则和 SystemOne 兼容的决策模型审查 bash/pwsh 越出沙箱的申请，判断用户会同意的放行一次，其余交给用户确认。
- 审查限时（默认 10 秒），网络错误、429 和 5xx 重试一次，同一会话连续失败 3 次暂停 5 分钟；支持 API Key、可选 OIDC 和免鉴权服务，默认关闭。
- 每个审查的申请随命令结果在轨迹里留一条记录，写明结果和分数；对话模型只得知是自动放行还是问过用户。
- 会话里有申请被用户在确认卡上拒绝或被客户端直接拒绝后（不论是否经过审查，撤回后才到的拒绝不算），到用户发下一条消息之前，不再审查，直接交给用户；拒绝时还在审查的申请也不放行。
- 文件工具 write、edit、apply_patch 的越界申请也审查：按效果相同的命令或补丁展示，列出每个文件的真实路径和状态；改本次会话之前就有的文件，要模型判断用户要求过才放行。
- 用户在提问卡上的回答算作用户的消息。
- 写入 `~/Library/LaunchAgents` 的登录启动项算改软件配置。
- 未登录机构账号、没有 Key 或无法确认文件是否存在时，交给用户，记录里写明原因，不算失败，不暂停审查。
- Initial release: under a dedicated permission preset, review bash/pwsh sandbox escalation requests with fixed rules and a SystemOne-compatible decision model, allowing once what the user would agree to and asking the user otherwise.
- Time-limited review (10 seconds by default), one retry for network errors, 429 and 5xx, and a 5-minute pause after 3 failures in a row in a session; supports API keys, optional OIDC and unauthenticated services; disabled by default.
- Each reviewed request leaves a notice in the trajectory with the outcome and score; the conversation model learns only whether it was allowed automatically or the user was asked.
- After the user rejects a request in the session on the confirmation card or a client rejects it directly, reviewed or not and not after it was withdrawn, requests go straight to the user until the user writes again; one still under review at the rejection is not allowed either.
- Escalations from the file tools write, edit and apply_patch are reviewed too, shown as the command or patch with the same effect, with each file's real path and state; a change to a file that was there before the session is allowed only when the model judges it requested.
- Answers on question cards count as user messages.
- Writing login items to `~/Library/LaunchAgents` counts as changing software configuration.
- Without organization sign-in or a key, or when it cannot be told whether a target file exists, the request goes to the user, the notice gives the reason, and it is not counted as a failure towards a pause.
