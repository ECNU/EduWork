# Academic calendars and timetables

[简体中文](README.md) | **English**

Adds academic years, terms, numbered teaching and examination weeks, breaks, and short terms to the DSH calendar, alongside complete meeting lists grouped by teaching class. Users switch active school calendars under Manage calendars → Calendar sources → Select calendar; selection persists locally and works without EduWork desktop integration or school sign-in plugins.

## Standalone installation

In a clean official DSH profile, installing this package alone pulls in `@eduwork/dsh-calendar` and `@eduwork/dsh-calendar-subscriptions` as runtime dependencies and applies [cordis.patch.yml](cordis.patch.yml) to mount the calendar service, panel, subscriptions, and all Agent tools:

```bash
dsh plugin --profile web add @eduwork/dsh-academic-calendar
```

When the host provides `ctx.skills`, the three packages automatically register their bundled Skills (`calendar-management`, `calendar-subscriptions`, and `academic-calendar`) at DSH's standard bundled rank so project or user overrides still win. When the host already manages the same Skill names under `DSH_BUNDLED_SKILL_DIR` (as in EduWork desktop assembly) or passes `{ skills: false }` in plugin config, the package providers yield automatically without duplicating skills. Existing schedules, subscriptions, notes, and reminders remain compatible.

## Subscribing, switching schools, and checking status

With the subscriptions plugin active, this package registers the `academic-calendar` and `academic-timetable` formats. Subscribe to a public school calendar via `calendar_subscribe` or `ctx.calendarSubscriptions.addFeed(...)`:

```json
{
  "label": "Example Comprehensive University 2026-2027",
  "url": "https://calendar.example.edu/university/2026-2027.json",
  "format": "academic-calendar",
  "intervalHours": 24
}
```

See [examples/subscriptions.json](examples/subscriptions.json) for multi-school and timetable subscription examples.

- Switching schools or academic years: subscribe to multiple `academic-calendar` feeds and switch via Manage calendars → Calendar sources → Select calendar (or `calendar.selectAnnotations({ group: 'academic-calendar', id })`). No plugin code changes are required. Only the selected calendar's background and school events are shown while unselected calendars continue refreshing in the background.
- Checking sync status: call `calendar_subscriptions` to inspect each feed's `lastSuccessAt`, refresh interval, and `lastError`. Use `calendar_refresh_subscriptions` to refresh now, `calendar_update_subscription` to pause, resume, or rename, and `calendar_unsubscribe` to remove a feed.
- Failure protection and offline retention: HTTP failures, malformed JSON, schema errors, revision downgrades, and same-revision content conflicts are rejected while retaining the last accepted snapshot. Offline restarts keep the cached snapshot and resume updates once connectivity returns.

## Public school calendars vs. login-gated personal timetables

- Public school calendars (`academic-calendar`): contain only public institution-wide terms, teaching weeks, phases, breaks, and campus events. Schools or maintainers publish a static HTTPS JSON file that any DSH profile can subscribe to without sign-in.
- Personal timetables (`academic-timetable` / `academic_import_timetable`): belong to an individual user account. Automated remote syncing requires the host to allowlist the exact HTTPS URL in `authorizedServices: [{ profileID, url }]` together with an OIDC sign-in; subscriptions never store tokens, account sign-out or switch hides old sources immediately, and account identity always comes from the host rather than the feed response.
- Local import without a school API: these adapters provide a reusable transport contract rather than claiming a school timetable API already exists. When no school API is available, users can still import reviewed JSON via `academic_import_timetable` (see [examples/timetable.json](examples/timetable.json)) or import ICS files directly.

## Academic calendar schema and rules (schemaVersion 2)

Complete templates live in [examples/university-three-term.json](examples/university-three-term.json) (two regular semesters plus a 4-week summer short term) and [examples/college-two-semester.json](examples/college-two-semester.json) (standard two-semester college with mid-week class start).

Top-level fields:

- `schemaVersion`: required, must be `2`.
- `academicYear`: required non-empty string (for example `"2026-2027"`).
- `revision`: optional positive integer; strongly recommended for online subscriptions and signed updates. Increment monotonically on every edit; same-revision content changes and rollbacks are rejected across restarts and unsubscriptions.
- `institution`: optional non-empty school or institution name.
- `terms`: required non-empty array of terms. Top-level `terms` and `breaks` must not overlap.
- `breaks`: optional array of breaks (`id`, `name`, `firstDay`, `lastDay`). Breaks have no teaching weeks.
- `events`: optional array of concrete whole-school items (`uid`, `title`, `date`, optional `lastDay` for spans, optional `note` for official wording such as holiday notices). Only `events` become calendar entries; terms, weeks, and phases remain background annotations.

Term (`terms[]`) and phase (`phases[]`) rules:

- `term.firstDay` must be a Monday: it anchors Teaching Week 1 so 7-day week numbering and Monday week badges in the calendar grid stay aligned. **Do not rewrite a school's real weekend registration day or mid-week class start day to Monday just to pass validation.**
- Representing non-Monday opening dates faithfully:
  - Weekend registration before Week 1 Monday: set `term.firstDay` to Week 1 Monday, optionally set `term.actualFirstDay` to the real opening/registration date, and record exact registration dates in `events` (see [university-three-term.json](examples/university-three-term.json)).
  - Mid-week classes starting inside Week 1 (for example Mon–Tue orientation, classes beginning Wednesday): keep `term.firstDay` on Week 1 Monday, optionally set `term.actualFirstDay` to the Wednesday date, and set the teaching phase's `phase.firstDay` directly to that Wednesday while keeping `weeks: [1, ...]` (see [college-two-semester.json](examples/college-two-semester.json)).
- `term.weekCount`: optional positive integer; when supplied it must equal `Math.ceil((lastDay - firstDay + 1) / 7)`, allowing the final week to end before Sunday. Omit `weekCount` for terms whose weeks are not numbered.
- `term.shortTerm`: optional boolean; `true` keeps a short term (such as a 4-week summer session) on the quiet visual band while still displaying its own week numbers.
- `phase.kind`: `teaching` (classes, orientation, fieldwork, short sessions — differentiated via `phase.name`) or `examination`. Put inter-term vacations in `breaks` and discrete milestones in `events`.
- `phase.weeks`: optional `[startWeek, endWeek]`. Sibling numbered phases may not overlap in week numbers; `phase.firstDay` may fall on any day inside `startWeek` (Monday–Sunday) and `phase.lastDay` on any day inside `endWeek` (Monday–Sunday). The UI displays official phase dates while date queries classify full teaching weeks capped at the term boundary. If two phases share the same week, omit `weeks` on the split phases and rely on exact dates.

## Validating and maintaining school data

Validate any school JSON file before publishing with the bundled CLI:

```bash
# When installed as a package
npx eduwork-validate-academic-calendar ./my-school-2026-2027.json

# From source
node bin/validate-calendar.mjs examples/university-three-term.json examples/college-two-semester.json

# Machine-readable CI mode treating warnings as errors
node bin/validate-calendar.mjs --json --strict ./my-school-2026-2027.json
```

Programmatic validation is exported from `@eduwork/dsh-academic-calendar/model` (`inspectDataset` and `validateDataset`).

Maintenance workflows:

- Adding a school: start from [university-three-term.json](examples/university-three-term.json) or [college-two-semester.json](examples/college-two-semester.json), fill in the official dates, verify zero errors with the validator, and publish the JSON over HTTPS for `academic-calendar` subscription.
- Revising dates during a year: edit the JSON, increment `revision` by 1, re-validate, and publish. Clients pick up the update on the next refresh; forgetting to bump `revision` triggers `revision_conflict` and preserves the previous snapshot.
- Rolling over to a new academic year: publish a dedicated URL per academic year (for example `.../2026-2027.json` and `.../2027-2028.json`) so users can keep prior years selectable while adding the new year, or reuse a single rolling URL with a strictly higher `revision`.

## Timetable imports and Agent tools

Institution plugins may register static calendars via `ctx.academicCalendar.registerDataset({ id, label, dataset })` and import complete timetable snapshots via `ctx.academicCalendar.importTimetable({ institution, account, dataset })`. Stable school-issued `meeting.id` values preserve personal notes and reminders across reschedules; without an ID, meetings are keyed by class and start/end time, leaving unlinked personal notes preserved for review rather than guessed. Legal holidays stay separate and never rewrite classes.

Agent tools:

- `academic_calendar_query`: query a specified or selected academic calendar for terms, teaching weeks, odd/even weeks, examinations, and breaks (up to 366 days).
- `academic_courses`: read teaching classes and concrete meeting lists retained by this plugin.
- `academic_import_timetable`: import a reviewed structured timetable JSON snapshot (an empty `courses` array explicitly clears that institution/account/term timetable; gated by host write permissions).

Ordinary events, notes, reminders, and subscriptions are managed by [@eduwork/dsh-calendar](../../dsh-plugins/calendar/README_EN.md) and [@eduwork/dsh-calendar-subscriptions](../../dsh-plugins/calendar-subscriptions/README_EN.md).
