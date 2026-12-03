# 变更记录 / Changelog

## 0.1.7 — 未发布 / Unreleased

- 修复形象选择器的动作预览调用参数，使预览通过真实 Gateway 加载；浏览预览不修改当前桌宠设置。
- Fix action preview arguments in the character picker so previews load through the actual Gateway without changing the selected desktop pet.

## 0.1.6 — 未发布 / Unreleased

- 在桌宠设置中新增自适应形象选择器。宽窗口并排展示形象列表和动作预览，窄窗口可在两者之间切换。点击「使用此形象」才会保存，保存后可继续浏览。
- 动作预览随预览区等比缩放，并循环播放。可通过右上角的圆形按钮暂停和继续。动作栏空间不足时可横向滚动。
- Add an adaptive character picker to desktop pet settings. Wide windows show the character list alongside the action preview. Narrow windows let users switch between them. “Use this character” saves the choice and leaves the picker open for further browsing.
- Scale the action preview to fit its display area and play the animation in a loop. The round button in the upper-right corner pauses and resumes playback. Action rows scroll horizontally when space is limited.

## 0.1.5 — Unreleased

- 兼容 DSH 0.2.2-rc.2；将已验证的 0.2.2 预发布 API 系列纳入有界兼容范围，保留原有受支持的宿主。
- Support DSH 0.2.2-rc.2 and the qualified 0.2.2 prerelease API family while retaining previously supported hosts.

## 0.1.4 — Unreleased

- 兼容声明接纳已验证的 DSH 0.2.2-rc.1 与 Cordis 4.1；保留原有功能、配置及受支持的旧宿主范围。
- Accept qualified DSH 0.2.2-rc.1 and Cordis 4.1 peers, retaining existing behavior, configuration and supported older hosts.

## 0.1.3 — 未发布 / Unreleased

- 新增内置形象花狮娘（`ecnu-huashi-girl`），作者 Emily，素材许可 CC BY-SA 4.0。
- Add the built-in character Huashi Girl (`ecnu-huashi-girl`) by Emily, with artwork licensed under CC BY-SA 4.0.

## 0.1.2 — 2026-11-02

- 动画可声明 `facing`（`left` 默认、`right`）：朝右画的拖动、探头动画不再方向相反。
- Animations may declare `facing` (`left` by default, or `right`), so drag and peek artwork drawn facing right no longer runs backwards.

## 0.1.1

- 按插件通知协议 1 的通用属性展示来源事件，移除 Studio／日历专用判断。
- 保留 Agent 授权优先级；普通通知不触发成功庆祝，静默更新不重复气泡。
- Render source events through generic protocol 1 properties, without Studio/calendar branches.
- Preserve Agent approval priority; ordinary notices do not celebrate success, and quiet updates do not repeat bubbles.

## 0.1.0

- 首次独立打包，提供桌宠设置、状态与动画、内置小页（红、蓝）、大肥鱼和小花狮。
- 依赖兼容的 DSH 0.2 API 与 EduWork Electron 桌面桥接；悬浮窗口及通知事项由宿主提供。
- 保留原有插件标识、设置和桌宠行为。

- Initial standalone package with settings, state and animation, and four built-in characters: Page (red and blue), Dafeiyu and Huashi.
- Requires compatible DSH 0.2 APIs and the EduWork Electron desktop bridge; the host provides the floating window and notification items.
- Preserves the existing plugin identity, settings and pet behavior.
