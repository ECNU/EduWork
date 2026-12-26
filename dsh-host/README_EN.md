# Shared desktop Host

[简体中文](README.md)

This directory adapts the desktop Host from the DSH commit pinned in [`config/desktop-build.json`](../config/desktop-build.json) for EduWork's local, single-user Electron client. For full desktop builds and end-to-end debugging flows, see [BUILD.md](../docs/BUILD.md) and [DSH-0.3.md](../docs/DSH-0.3.md).

## Preparing the adapter

Standard desktop pipelines invoke `prepare-native.mjs` via [`scripts/lib/pinned-source-stages.mjs`](../scripts/lib/pinned-source-stages.mjs). To prepare the Host adapter standalone with Node 24 from the repository root:

```powershell
node dsh-host/prepare-native.mjs --upstream <pinned-source-directory> --output <new-host-directory>
```

The script verifies every imported upstream source file against its pinned SHA-256 manifest and transforms TypeScript using Node's built-in type stripping without installing Electron or a separate compiler. The output directory must not exist. Outputs include:

- Main-process transport and helper modules: `host-process.mjs`, `node-environment.mjs`, `web-document.mjs`, `redacted-log.mjs`, plus `parent-authentication.mjs` on the 0.3 baseline.
- Private `desktop-host/` overlay package (`lib/index.js`, `distribution-policy.patch.json`, `settings-migration.mjs`, `update-tasks.js`, `quit-inspection.js`, etc.).
- Upstream MIT licenses and `receipt.json` recording all input/output SHA-256 digests and applied adaptations.

The adaptations stay narrowly scoped:

- **Parent authentication and startup buffering**: reuses upstream desktop parent authentication (disabling browser token login and browser auto-open on desktop) and adds the startup keep-alive buffer (`desktop-keep-alive.mjs`) on 0.3.
- **Private stdin bootstrap**: delivers optional desktop bootstrap data over one stdin JSON line (up to 2,048 bytes) so credentials never appear in CLI arguments, environment variables, receipts, or browser state.
- **Node environment isolation**: uses upstream `desktopNodeEnvironment` when running with Electron's built-in Node (`electronNode: true`), and strips `ELECTRON_RUN_AS_NODE` in standalone Node mode so external Electron tools do not enter Node mode.
- **Redacted logging and diagnostics**: applies bounded, redacted logging to stdout/stderr and redacts IPC fatal diagnostics (`redacted-log.mjs`) while reporting lifecycle failures to the host owner.
- **Product settings and quit boundaries**: installs product settings migration (`settings-migration.mjs`), the distribution privacy overlay (`distribution-policy.patch.json`), the prepended update admission hook, and cold-session schedule quit inspection.

## Validation

Unit tests that do not require an upstream checkout:

```powershell
node --test dsh-host/test/native-030.test.mjs dsh-host/test/product-profile.test.mjs dsh-host/test/quit-inspection.test.mjs
```

To verify pinned upstream source hashes and emitted outputs locally, prepare the pinned source checkout per [DSH-0.3.md](../docs/DSH-0.3.md) and run:

```powershell
$env:EDUWORK_TEST_DSH030_UPSTREAM = '<pinned-source-directory>'
node --test dsh-host/test/native-030.test.mjs
```

> Legacy note: `prepare.mjs` and `test/prepare.test.mjs` remain only for historical DSH `0.1.5-rc.2` compatibility tests and are not part of the active desktop build pipeline.

Product profiles, organization sign-in, previews, and native windows require separate acceptance on assembled candidates. Generated adapters, logs, profiles, and user credentials belong in ignored build or test directories.
