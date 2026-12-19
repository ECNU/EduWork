# 公共扩展接口与机构插件边界提案

**简体中文** | [English](README_EN.md)

状态：本提案基于当前主线代码盘点已有扩展接缝与残留耦合点，给出最小公开契约与演进规则，并附带不含学校信息的合成示例插件（[`tests/fixtures/example-institution-plugin/index.js`](../../../tests/fixtures/example-institution-plugin/index.js)）及自动化集成测试（[`tests/institution-extension-seam.test.mjs`](../../../tests/institution-extension-seam.test.mjs)）。日历模块细节继续见[日历提案](../calendar/README.md)与[来源与提醒接口](../calendar/INTEGRATION.md)，发行版装配边界见[EDITIONS](../../EDITIONS.md)。

## 目标

明确 EduWork 公共核心已提供的 Host 服务、UI 插槽与装配策略，将“机构专属数据源、身份联动与界面细节”收敛到可选外部插件中，使机构接入不再修改公版通用业务逻辑，且未安装、停用或卸载机构插件时公版保持完整可用。

## 现状盘点与当前耦合点

对照当前仓库实现，公共核心已经具备四条主要扩展接缝，但各接缝存在少量历史兼容字段或单槽位限制：

| 扩展面 | 现状（已实现的公版接口） | 当前耦合点与限制 |
| --- | --- | --- |
| 日历与课表注入 | `dsh-plugins/calendar` 提供 `calendar.registerSource`（`lib/sources.js`）与 `calendar.registerAnnotations`（`lib/annotations.js`）；`packages/dsh-academic-calendar` 提供 `academicCalendar.registerDataset` / `openSubscription` / `importTimetable`（`lib/index.js`、`lib/subscriptions.js`）及校验接口 `inspectDataset` / `eduwork-validate-academic-calendar`；`dsh-plugins/calendar-subscriptions` 提供 `registerFormat` 与 `authorizedServices` 白名单；三包通过 `lib/skills.js` 自动向 `ctx.skills` 注册内置技能（宿主已通过 `DSH_BUNDLED_SKILL_DIR` 托管或配置 `{ skills: false }` 时自动让出） | `academicCalendar.importTimetable` 面向持久化导入，不返回卸载句柄；生命周期受控的机构插件须使用 `registerDataset` / `openSubscription` / `calendar.registerSource`。此前 `openSubscription().setActive()` 在 `dispose()` 后未拦截竞态调用，且损坏或不再兼容校验规则的缓存会导致 `ready` 拒绝（本提案已补充 `if (closed) return` 与 `parseFeed` 异常恢复防护）。 |
| OIDC 身份事件与账户 UI | `packages/dsh-oidc/src/host/index.js` 广播 `oidc/accounts-changed`，并提供 Host-only 方法 `authorizedFetch`、`accountIdentity`、`accountUserInfo`、`identityToken`、`modelAuthorization`（均不注册 `Remote`/Typert，不向渲染层透传凭据）；`service-authorization.js` 强制精确 URL + HTTPS + 只读 GET；客户端声明子槽位 `oidc.account.menu.details` 与 `oidc.account.footer.details` | 两个客户端子槽位均为 `{ kind: 'single', scope: 'root' }`，同时只能由一个插件占槽（高优先级覆盖低优先级而非列表组合）；`profile.js` 仍保留历史字段 `nativeInstitutionID`（已退化为可选字符串）。 |
| 品牌偏好与可选包隔离 | `dsh-plugins/brand-settings-native` 从发行配置读取 `product`（`name`/`logoUrl`/`styleLabels`），仅在用户设置保留视觉样式与侧栏宽度；`scripts/optional-product-bundles.mjs` 与 `dsh-plugins/client-ui-extensions/lib/catalog.js` 管理公版可选包开关；`dsh-host/native-profile.mjs` 在启动时移除盖住自带 bundle 的旧版/同版本 npm 手装覆盖并保留启停状态与本地开发链接；`scripts/audit-eduwork-distribution.mjs` 拦截公版中的机构域名和机构包依赖 | `brand-settings-native` 为兼容历史用户配置保留命名空间 `chatecnu-brand` 与样式值 `ecnu-liwa`；`optional-product-bundles.mjs` 仅接纳 `catalog.js` 中的公版可选包，机构插件须经 `edition/distribution.json`（继承 `coreBase`）或 DSH 原生插件安装进入，不写入 `catalog.js`。 |
| 远程接入与机构中继 | `packages/dsh-remote-access/src/plugin.ts` 提供发行层配置项 `organization: { relay, oidcProfileId }` 与开关 `useOrganization`，通过 `oidcAccounts.identityToken(profileID)` 与 `oidc/accounts-changed` 联动；`config/desktop/eduwork.jsonc` 预留 `remoteAccess.oidcProfileId` 指向 `organizations[].id` | 公版默认 `enabled: false` 且 `organization` 为空；机构中继地址由发行配置下发、不可在设置页改写，保证 ID Token 只发往声明的机构中继；单个插件实例仅绑定一个机构配置段。 |

## 可复用的上游 DSH 机制

公版不重复建设通用插件框架，直接复用 DSH 已有能力：

1. Cordis 服务注入与生命周期：`ctx.inject(['calendar', ...])` 声明可选依赖，`ctx.effect(() => () => handle.dispose())` 绑定卸载回收，确保停用或卸载外部插件时释放全部句柄。
2. DSH UI 插槽体系：`sidebar.panellist`、`main`、`sidebar.right.pane.tab` 及 `dsh-oidc` 提供的子槽位 `oidc.account.menu.details`、`oidc.account.footer.details`，并在无插件接入时保留公版默认 `fallback`。
3. DSH 存储域与权限隔离：`storageDomain` 按插件独立建域，`tools/pre-execute` 统一执行工具审批，`audit-eduwork-distribution.mjs` 在构建与 CI 阶段核查公版不包含机构包、机构域名和真实 `clientId`。

## 建议边界与最小公开契约

### 1. 日历与校历/课表注入契约

- 身份隔离：机构插件通过 `calendar.registerSource({ provider, account, feed, label, replaceInstances?, allowAgentUpdates?, active? })` 或 `academicCalendar.openSubscription({ kind, identity, label, active? })` 获取受来源绑定的只读句柄；系统将 `(provider, account, feed)` 映射为不透明 `sync:<hash>` 命名空间，与个人 `manual` 日程、其他来源及不同账号完全隔离。
- 写入边界：普通 `applySource`、`importIcs`、`importSnapshot` 与 `deleteCalendar` 均拒绝越权修改 `sync:` 托管来源；Agent 批量工具默认被拒绝（`source_agent_write_denied`），除非 Host 在注册时显式设置 `allowAgentUpdates: true`；日历核心（`calendar.registerSource`）不承载抓数、轮询或登录逻辑（注册参数出现 `fetch`/`pollIntervalMs`/`timeoutMs` 直接报错）。
- 注解隔离：`calendar.registerAnnotations({ id, label, selectionGroup, annotationsFor })` 作为纯展示层修饰，单次读取带 3 秒超时与严格 Zod 校验；异常或超时提供方仅在当次读取丢弃，不影响核心日程与其他提供方。
- 卸载与停用语义：调用 `setActive(false)` 或 `dispose()` 立即隐藏对应来源与课程查询结果并使在途批次返回 `superseded`，但保留用户写在 `calendar_personal` 域的笔记与设置，且个人 `manual` 日程继续正常读写。

### 2. OIDC 身份联动与账户扩展边界

- 凭据留驻 Host：Access Token 与 ID Token 仅在 Host 侧使用，绝不经 Typert Remote 或前端状态传给渲染层；机构插件需要访问机构只读接口时，通过 `oidcAccounts.authorizedFetch(profileID, endpoint, init, authorization)` 发起请求，受 `serviceReadAllowed` 约束（必须为已批准的精确 HTTPS URL、只读 `GET` 且无请求体，禁止跨域漂移或非授权写入）。
- 账号状态联动：机构插件监听 `ctx.on('oidc/accounts-changed', ({ profileID, state, authorizationChanged }))`，并通过 Host-only 的 `oidcAccounts.accountIdentity(profileID)` 读取稳定 `{ profileID, accountID }` 标识（不含凭据）。收到登出或账号切换时，必须立即停用原账号对应的数据句柄（`setActive(false)`）并丢弃晚到的异步身份查询结果，新账号使用独立 `accountID` 登记，避免跨账号串数或清空旧账号数据。
- 客户端账户扩展：机构插件仅可挂载 `oidc.account.menu.details` 与 `oidc.account.footer.details` 子槽位；未安装或卸载插件时，菜单与底栏自动回退到公版默认内容（`defaultContent` / `null`）。若后续需要多个独立插件同时向账户菜单追加项，再另案将槽位演进为列表槽并保持单槽位注册兼容。

### 3. 发行配置与可选包隔离边界

- 公版核心（`config/distributions/generic.json`）不内置任何学校地址、账号、`clientId`、校历 JSON 或机构插件依赖；发行品牌文案通过 `brand.product` 注入，不作为开启机构服务的开关。
- 机构插件以独立包置于机构发行层的 `edition/plugins/`，经 `edition/distribution.json`（`coreBase`）或用户侧 DSH `pluginManager` 装配；公共包不反向依赖机构包，也不在 `dsh-plugins/client-ui-extensions/lib/catalog.js` 中登记机构专属包。
- Profile 覆盖与演进边界：`dsh-host/native-profile.mjs` 仅在启动时移除盖住产品自带 bundle 的旧版或同版本 npm 手装覆盖（同时保留启停状态、更高版本以及本地路径 / `dsh plugin link` / Git / 压缩包 / 别名安装）；未进入产品 `bundles` 列表的外部机构插件不受影响，继续由用户 Profile 的 `pluginManager` 独立管理（详见[包维护与发布](../../PACKAGES.md)）。

### 4. 远程接入与机构中继边界 (`dsh-remote-access`)

- 发行层声明、设置页只读：机构中继通过发行配置写入 `dsh-remote-access` 的 `organization: { relay, oidcProfileId }`（或桌面端配置 `remoteAccess.oidcProfileId` 对应 `organizations[].id`），设置页不能修改该中继地址，防止登录颁发的 ID Token 漂移到其他地址。
- OIDC 生命周期绑定：启用 `useOrganization` 时，Host 仅在目标 `oidcProfileId` 已登录期间调用 `oidcAccounts.identityToken(profileID)` 接入机构中继，并监听 `oidc/accounts-changed` 随登出或切换账号自动停止连接；凭据保留在 Host 侧，不暴露给渲染层或远端设备。
- 公版独立可用与退出路径：公版发行默认关闭远程接入（`enabled: false`）且不预置机构中继；用户也可关闭 `useOrganization` 改用自建中继与访问密钥，发行版亦可通过 `excludedOptionalBundles` 完整移除 `@eduwork/dsh-remote-access` 而不影响公版核心。

## 接口变更与兼容策略

1. 契约分层：仅将文档明确列出的 Host 服务方法、事件名、数据结构与 UI 子槽位视为公开扩展面；内部存储表名、文件名与未导出辅助函数不承诺兼容。
2. 增量演进：数据结构携带 `schemaVersion`（如日程 `schemaVersion: 2`、课表 `schemaVersion: 1`、企业配置 `dsh-oidc/v1alpha1`）。新增可选字段不升级主版本，未识别字段保留在 `extensions`；移除字段或改变语义须递增 `schemaVersion` 并给出显式拒绝或迁移路径。
3. 最小接入验证：任何公开扩展面变更都须保持合成示例插件（无学校信息）在“加载 -> 写入/读取 -> 账号切换/登出 -> 卸载/停用 -> 恢复公版核心功能”全链路通过自动化测试。

## 最小可运行示例与验收

本仓库提供不含任何学校信息的示例插件与自动化测试：

- 示例插件：[`tests/fixtures/example-institution-plugin/index.js`](../../../tests/fixtures/example-institution-plugin/index.js)（合成“示例大学 / `example-university`”，演示日历/校历/课表注入、`oidc/accounts-changed` 响应、只读授权校验与账户子槽位挂载，以及卸载回收）。
- 集成测试：[`tests/institution-extension-seam.test.mjs`](../../../tests/institution-extension-seam.test.mjs)（在无外部运行时依赖下直接验证公版来源隔离、权限校验、账号切换、客户端槽位回退与可选包隔离；设置 `EDUWORK_TEST_RUNTIME` 后附加完整 Cordis + `CalendarService` + `AcademicCalendar` + `storageDomain` 端到端加载/卸载测试）。

关联文档：[双协议网关认证提案](../gateway-auth/README.md)、[教育校历包](../../../packages/dsh-academic-calendar/README.md)、[企业登录包](../../../packages/dsh-oidc/README.md)。
