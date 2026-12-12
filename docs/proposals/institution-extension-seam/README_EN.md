# Public extension seams and institution plugin boundaries proposal

[简体中文](README.md) | **English**

Status: This proposal inventories the existing extension seams and remaining coupling points in the current repository, defines the minimal public contract and evolution rules, and includes a runnable institution-free example plugin ([`tests/fixtures/example-institution-plugin/index.js`](../../../tests/fixtures/example-institution-plugin/index.js)) with automated integration tests ([`tests/institution-extension-seam.test.mjs`](../../../tests/institution-extension-seam.test.mjs)). See the [calendar proposal](../calendar/README_EN.md), [calendar integration contract](../calendar/INTEGRATION_EN.md), and [edition boundaries](../../EDITIONS.md) for module-specific details.

## Goal

Keep the public EduWork core focused on reusable data models, UI slots, and host services so institution-specific data sources, identity hooks, and overlays plug in as optional external extensions without modifying shared core logic. Uninstalling or disabling an institution plugin must leave public core features intact.

## Current state and coupling points

| Seam | Current public interface | Existing coupling points and limits |
| --- | --- | --- |
| Calendar & timetable injection | `dsh-plugins/calendar` exposes `calendar.registerSource` (`lib/sources.js`) and `calendar.registerAnnotations` (`lib/annotations.js`); `packages/dsh-academic-calendar` exposes `academicCalendar.registerDataset` / `openSubscription` / `importTimetable` (`lib/index.js`, `lib/subscriptions.js`) plus `inspectDataset` / `eduwork-validate-academic-calendar`; `dsh-plugins/calendar-subscriptions` exposes `registerFormat` and host-approved `authorizedServices`; all three packages auto-register bundled skills via `lib/skills.js` and `ctx.skills` while yielding to host-managed `DSH_BUNDLED_SKILL_DIR` or `{ skills: false }`. | `academicCalendar.importTimetable` targets durable user/agent imports and returns no unload handle; lifecycle-managed institution plugins should use `registerDataset`, `openSubscription`, or `calendar.registerSource`. Previously `openSubscription().setActive()` could throw if invoked after `dispose()` during an async account-change race, and corrupt or schema-incompatible cached payloads rejected `ready` (both guarded in this proposal). |
| OIDC lifecycle & account UI | `packages/dsh-oidc/src/host/index.js` emits `oidc/accounts-changed` and provides host-only `authorizedFetch`, `accountIdentity`, `accountUserInfo`, `identityToken`, and `modelAuthorization` (deliberately excluded from `Remote` / Typert so tokens never reach the renderer); `service-authorization.js` enforces exact HTTPS URL and read-only GET without body; the client exposes `oidc.account.menu.details` and `oidc.account.footer.details`. | Both client child slots use `{ kind: 'single', scope: 'root' }`, so only one extension can occupy each slot at a time (higher priority shadows lower priority rather than composing a list). `profile.js` still retains legacy optional `nativeInstitutionID` for configuration compatibility. |
| Brand preferences & optional bundles | `dsh-plugins/brand-settings-native` reads `product` (`name`/`logoUrl`/`styleLabels`) from distribution composition while persisting only user style and panel width; `scripts/optional-product-bundles.mjs` and `dsh-plugins/client-ui-extensions/lib/catalog.js` govern public optional bundles; `dsh-host/native-profile.mjs` retires older/equal-version npm registry installs shadowing bundled plugins at startup while preserving activation state and local links; `scripts/audit-eduwork-distribution.mjs` blocks institution domains and package dependencies in generic builds. | `brand-settings-native` keeps the legacy namespace `chatecnu-brand` and visual style ID `ecnu-liwa` to preserve existing user profiles. `optional-product-bundles.mjs` only admits first-party bundles listed in `catalog.js`; institution plugins enter through `edition/distribution.json` (`coreBase`) or DSH `pluginManager` rather than `catalog.js`. |
| Remote access & organization relay | `packages/dsh-remote-access/src/plugin.ts` exposes distribution-owned `organization: { relay, oidcProfileId }` plus `useOrganization`, binding to `oidcAccounts.identityToken(profileID)` and `oidc/accounts-changed`; `config/desktop/eduwork.jsonc` documents `remoteAccess.oidcProfileId` referencing `organizations[].id`. | Public builds default to `enabled: false` with an empty `organization` block. Because `organization.relay` is immutable from the settings page, the OIDC ID token can never be redirected to an unapproved relay; one plugin instance binds to at most one organization relay block. |

## Reusable upstream DSH primitives

Public EduWork reuses upstream DSH mechanisms instead of introducing a parallel plugin framework:

1. Cordis dependency injection and scoped disposal: optional dependencies via `ctx.inject(...)` and deterministic teardown via `ctx.effect(() => () => handle.dispose())`.
2. DSH client slot system: `sidebar.panellist`, `main`, `sidebar.right.pane.tab`, and `dsh-oidc` child slots `oidc.account.menu.details` and `oidc.account.footer.details`, all with public fallbacks when no extension is registered.
3. DSH storage domains and permission gates: isolated per-plugin `storageDomain` tables, unified `tools/pre-execute` approval hooks, and distribution auditing via `scripts/audit-eduwork-distribution.mjs`.

## Proposed boundaries and minimal public contract

### 1. Calendar, academic calendar, and timetable injection

- Namespace isolation: institution plugins register stable `(provider, account, feed)` identities via `calendar.registerSource(...)` or `academicCalendar.openSubscription(...)` and receive a frozen source-bound handle under an opaque `sync:<hash>` namespace. Managed sources cannot collide with personal `manual` records, other feeds, or other accounts.
- Write boundaries: plain `applySource`, `importIcs`, `importSnapshot`, and `deleteCalendar` reject mutations targeting `sync:` sources; agent bulk writes are denied by default (`source_agent_write_denied`) unless host registration explicitly sets `allowAgentUpdates: true`; registering transport keys (`fetch`, `pollIntervalMs`, `timeoutMs`) is rejected because network fetching belongs to the data plugin.
- Annotation isolation: `calendar.registerAnnotations(...)` supplies display-only week labels and range bands with a 3-second deadline and strict Zod validation; throwing or malformed providers are dropped per read without affecting stored events or other providers.
- Disable and unload semantics: `setActive(false)` or `dispose()` hides managed events and academic queries and marks in-flight batches `superseded`, while preserving personal notes/settings in `calendar_personal` and keeping personal `manual` events fully operational.

### 2. OIDC identity hooks and account UI slots

- Host-only credentials: access tokens and ID tokens stay inside Host code and are never forwarded over Typert Remote to renderers. Host plugins reading institution endpoints use `oidcAccounts.authorizedFetch(profileID, endpoint, init, authorization)`, which `serviceReadAllowed` restricts to an exact approved HTTPS URL and read-only GET without a body.
- Account lifecycle isolation: institution plugins subscribe to `oidc/accounts-changed` and read the stable host-only `{ profileID, accountID }` tuple via `oidcAccounts.accountIdentity(profileID)` (never raw credentials). On sign-out or account switch, the plugin immediately deactivates the previous account's handles (`setActive(false)`), discards stale async identity lookups superseded by a newer event, and registers the new account under its own `accountID` so one account never reads or clears another account's schedule.
- Client account extension slots: extensions mount only into `oidc.account.menu.details` and `oidc.account.footer.details`. When uninstalled or disabled, `dsh-oidc` falls back cleanly to `defaultContent` / `null`. Converting either slot from `single` to list composition remains a separate future decision.

### 3. Distribution config and optional bundle isolation

- The public distribution (`config/distributions/generic.json`) ships no school endpoints, accounts, live `clientId` values, academic-year JSON, or institution package dependencies. Brand metadata in `brand.product` never enables institution services.
- Institution plugins live in the institution overlay (`edition/plugins/`) and attach via `edition/distribution.json` (`coreBase`) or user-level DSH `pluginManager`. Public packages never depend on institution packages and never list institution-only plugins in `dsh-plugins/client-ui-extensions/lib/catalog.js`.
- Profile shadowing boundary: `dsh-host/native-profile.mjs` retires at startup only older or equal-version npm registry installs that would shadow a bundle already shipped by the product, preserving activation state as well as newer versions and local-path / `dsh plugin link` / Git / tarball / alias installs; external institution bundles outside the product `bundles` list remain untouched under the user profile's `pluginManager` (see [Package development and publication](../../PACKAGES_EN.md)).

### 4. Remote access and organization relay boundary (`dsh-remote-access`)

- Distribution-owned relay target: an institution overlay supplies `organization: { relay, oidcProfileId }` in `dsh-remote-access` config (or `remoteAccess.oidcProfileId` linked to `organizations[].id` in desktop config). The settings page cannot alter that relay URL, so the OIDC ID token is sent only to the declared organization relay.
- OIDC lifecycle coupling: when `useOrganization` is active, Host code requests `oidcAccounts.identityToken(profileID)` only while that `oidcProfileId` is signed in and listens to `oidc/accounts-changed` to start and stop the relay link automatically. Credentials remain Host-only and are never forwarded to renderers or remote devices.
- Public fallback and opt-out: public builds keep remote access disabled by default (`enabled: false`) with no preset organization relay. Users may disable `useOrganization` to connect through their own relay and access key, and editions may drop `@eduwork/dsh-remote-access` via `excludedOptionalBundles` without affecting core functionality.

## Compatibility and evolution policy

1. Public surface vs internals: only the documented Host service methods, events, schemas, and UI child slots form the public contract; internal storage table names, file paths, and unexported helpers are not stable extension targets.
2. Schema evolution: public payloads carry explicit versions (calendar `schemaVersion: 2`, timetable `schemaVersion: 1`, enterprise profile `dsh-oidc/v1alpha1`). Adding optional fields preserves the major version and unknown metadata stays under `extensions`; breaking changes increment the schema version with explicit rejection or migration behavior.
3. Minimum verification bar: changes to public extension seams must keep the institution-free example plugin green across load, write/read, account switch/sign-out, unload/disable, and post-unload public core checks.

## Runnable example and verification

- Example plugin: [`tests/fixtures/example-institution-plugin/index.js`](../../../tests/fixtures/example-institution-plugin/index.js) (synthetic "Example University" / `example-university`, demonstrating calendar/academic-calendar/timetable registration, `oidc/accounts-changed` handling, read-only authorization enforcement, account UI slot mounting, and clean disposal).
- Automated integration test: [`tests/institution-extension-seam.test.mjs`](../../../tests/institution-extension-seam.test.mjs) (verifies source isolation, permission boundaries, account switching, client slot fallback, and optional bundle isolation with zero external runtime dependencies, plus a full Cordis + `CalendarService` + `AcademicCalendar` + `storageDomain` lifecycle suite when `EDUWORK_TEST_RUNTIME` is configured).

Related docs: [Dual-protocol gateway authentication proposal](../gateway-auth/README_EN.md), [Academic calendar package](../../../packages/dsh-academic-calendar/README_EN.md), [OIDC package](../../../packages/dsh-oidc/README_EN.md).
