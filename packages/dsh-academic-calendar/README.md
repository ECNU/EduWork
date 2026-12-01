# 教育校历与课表

**简体中文** | [English](README_EN.md)

为 DSH 日历提供学年、学期、教学周、单双周、考试与假期背景，以及按教学班组织的完整课表。用户在日历面板的「日历管理 → 日历来源 → 选择校历」中切换适用校历，选择保存在本机；不需要 EduWork 桌面桥接或学校登录插件即可使用公开校历。

## 独立安装

在干净的官方 DSH 环境中，通过单条命令安装本包即可带齐 `@eduwork/dsh-calendar` 和 `@eduwork/dsh-calendar-subscriptions`，应用 [cordis.patch.yml](cordis.patch.yml) 挂载日历服务、面板、订阅与全部工具：

```bash
dsh plugin --profile web add @eduwork/dsh-academic-calendar
```

启用后，三个包会通过 `ctx.skills` 自动注册内置技能：`calendar-management`、`calendar-subscriptions` 和 `academic-calendar`（按 DSH 标准内置优先级注册，不覆盖项目级或用户级同名技能）。如果宿主已经通过 `DSH_BUNDLED_SKILL_DIR` 托管了同名内置技能（例如 EduWork 桌面装配），或在插件配置中显式传入 `{ skills: false }`，包内提供方会自动让出，避免重复注册，原有日程、订阅、备注与提醒保持兼容。

## 订阅校历、切换学校与查看状态

订阅插件启用后，本包自动注册 `academic-calendar` 和 `academic-timetable` 两种订阅格式。添加公开校历订阅可以直接在对话中使用 `calendar_subscribe`，或调用服务接口 `ctx.calendarSubscriptions.addFeed(...)`：

```json
{
  "label": "示例综合大学 2026-2027 校历",
  "url": "https://calendar.example.edu/university/2026-2027.json",
  "format": "academic-calendar",
  "intervalHours": 24
}
```

更多订阅示例见 [examples/subscriptions.json](examples/subscriptions.json)。

- 切换学校或学年：同时订阅多份 `academic-calendar` 后，在日历面板的「日历管理 → 日历来源 → 选择校历」中切换（或调用 `calendar.selectAnnotations({ group: 'academic-calendar', id })`），不需要修改插件代码。只有当前选中的校历显示背景和校历事项；未选中的校历仍会在后台按周期刷新。
- 查看与管理同步状态：用 `calendar_subscriptions` 查看每个订阅的上次成功时间、刷新周期和最近错误；用 `calendar_refresh_subscriptions` 立即刷新，用 `calendar_update_subscription` 暂停/恢复或改名，用 `calendar_unsubscribe` 退订。
- 失败保护与离线可用：请求失败、JSON 格式损坏、校验不通过、版本回退或同 `revision` 内容冲突时，都会拒绝覆盖并保留最近一次有效快照；离线重启后继续使用本地缓存，恢复网络后再自动更新。

## 公开校历与个人课表的边界

- 公开校历（`academic-calendar`）：只包含全校公开的学期、教学周、阶段、寒暑假和校级事项。由学校或维护者发布为静态 HTTPS JSON 即可在任意 DSH Profile 中订阅使用，不涉及账号登录。
- 个人课表（`academic-timetable` / `academic_import_timetable`）：属于个人账号数据。自动远程拉取需要宿主在订阅配置中显式批准 `authorizedServices: [{ profileID, url }]` 并配合机构 OIDC 登录，订阅记录不保存令牌，账号切换或退出时旧来源立即隐藏；账号身份始终来自宿主，响应体不能指定或替换账号。
- 无学校接口时的本地导入：这些格式提供统一接入通路，不代表学校已经开放个人课表 API。没有校方接口时，仍可让 Agent 解析本地课表文件并经人工核对后通过 `academic_import_timetable` 导入（格式见 [examples/timetable.json](examples/timetable.json)），或直接导入 ICS 文件。

## 校历数据格式与规则（schemaVersion 2）

完整模板见 [示例综合大学（三学期制含暑期小学期）](examples/university-three-term.json) 与 [示例理工学院（两学期制、周中开课）](examples/college-two-semester.json)。

顶层字段：

- `schemaVersion`：必填，固定为 `2`。
- `academicYear`：必填，非空学年标识（如 `"2026-2027"`）。
- `revision`：可选正整数；用于在线订阅或签名内容更新时强烈建议填写，每次修改递增。同 `revision` 内容变化或回退到更小值会被拒绝，重启和退订不会清除版本保护。
- `institution`：可选非空学校或机构名称，便于校历维护和校验报告识别。
- `terms`：必填，非空学期数组；各学期与 `breaks` 之间不能日期重叠。
- `breaks`：可选，假期数组，每项含唯一 `id`、`name`、`firstDay`、`lastDay`。寒暑假不编教学周。
- `events`：可选，具体校级事项数组，每项含唯一 `uid`、`title`、`date`，可选 `lastDay`（跨天事项）和 `note`（官方口径说明，例如「放假及调休安排以学校通知为准」）。只有 `events` 会写入日历日程；学期、教学周与阶段只作为背景标注。

学期（`terms[]`）与阶段（`phases[]`）规则：

- `term.firstDay` 必须是周一：它表示「第 1 教学周周一锚点」，用于按 7 天步进计算教学周号并在月视图周一格显示周次标签。**不要为了通过校验把学校实际的周末报到日或周中开课日改写成周一。**
- 实际报到或开课日不是周一时的写法：
  - 若报到在周末（如第 1 周周一前的周六/周日），`term.firstDay` 填第 1 教学周周一，可选在 `term.actualFirstDay` 记录真实开学/报到日期，并在 `events` 中按原文记录报到注册事项（见 [university-three-term.json](examples/university-three-term.json)）。
  - 若第 1 周前半周为报到/入学教育、周中（如周三）正式开课，`term.firstDay` 仍填该周周一，可选设 `term.actualFirstDay` 为真实开课日，教学阶段的 `phase.firstDay` 可直接填写第 1 周内的真实开课日期（见 [college-two-semester.json](examples/college-two-semester.json)）。
- `term.weekCount`：可选正整数；填写时必须等于 `Math.ceil((lastDay - firstDay + 1) / 7)`，允许末周在周五等非周日截断。不编教学周的短阶段或特殊学期可省略 `weekCount`。
- `term.shortTerm`：可选布尔值；设为 `true` 时（如 4 周暑期小学期）保留独立周次编号并采用低对比度背景条展示。
- `phase.kind`：仅支持 `teaching`（常规教学、军训、实践、小学期等，通过 `phase.name` 区分具体名称）和 `examination`（考试周/集中考核）。同校历的寒暑假放 `breaks`，具体活动节点放 `events`。
- `phase.weeks`：可选 `[起始周, 结束周]`。填写时，同一学期的阶段周号区间不能重叠；`phase.firstDay` 须落在起始周（周一至周日）内，`phase.lastDay` 须落在结束周（周一至周日）内。日历界面显示阶段原始起止日期，日期查询按整周归类并截于学期边界。若同一周内既有教学又有考试，可对拆分阶段省略 `weeks`，仅保留精确 `firstDay`/`lastDay`。

## 校历校验与跨学年维护

本包提供独立校验命令，学校维护者在发布 JSON 前可直接校验：

```bash
# 已安装本包时
npx eduwork-validate-academic-calendar ./my-school-2026-2027.json

# 在源码目录中运行
node bin/validate-calendar.mjs examples/university-three-term.json examples/college-two-semester.json

# CI 使用：输出 JSON 并将告警视为失败
node bin/validate-calendar.mjs --json --strict ./my-school-2026-2027.json
```

也可以在脚本中调用 `import { inspectDataset, validateDataset } from '@eduwork/dsh-academic-calendar/model'`。

常见维护操作：

- 新增学校：基于 [university-three-term.json](examples/university-three-term.json) 或 [college-two-semester.json](examples/college-two-semester.json) 填入校历原文，运行校验器确认零报错，托管到可访问的 HTTPS 静态地址即可供用户通过 `academic-calendar` 格式订阅。
- 学年内修订日期：在原 JSON 文件中修改日期或补充事项，将 `revision` 严格加 1，校验通过后覆盖发布。客户端下次刷新自动应用新版本；如果忘记递增 `revision`，客户端会报 `revision_conflict` 并保留旧快照。
- 跨学年更新：建议按学年使用独立 URL（例如 `.../2026-2027.json` 与 `.../2027-2028.json`），新学年发布新地址，用户新增订阅后即可在「选择校历」中保留旧学年并切换至新学年；若希望固定地址滚动覆盖，则保持同一 URL 并确保新学年 JSON 的 `revision` 大于上一学年最终版本。

## 课表导入与 Agent 工具

机构插件可通过 `ctx.academicCalendar.registerDataset({ id, label, dataset })` 注册静态校历，通过 `ctx.academicCalendar.importTimetable({ institution, account, dataset })` 导入完整课表快照。有学校提供的稳定 `meeting.id` 时，调课保留个人笔记与提醒；没有编号时按教学班和起止时间标识，时间变化后旧个人内容留在日历待确认列表中，不做猜测迁移。法定节假日独立展示，不自动改写课程。

Agent 工具：

- `academic_calendar_query`：查询指定或当前所选校历的学期、教学周、单双周、考试与假期状态（单次最多 366 天）。
- `academic_courses`：读取本插件保留的教学班与完整上课列表。
- `academic_import_timetable`：导入经用户核对的结构化课表 JSON（空课程列表表示明确清空该机构、账号、学期的课表；写操作遵循宿主权限策略）。

具体日程、笔记与提醒继续由 [通用日历插件](../../dsh-plugins/calendar/README.md) 与 [日历订阅插件](../../dsh-plugins/calendar-subscriptions/README.md) 的工具管理。
