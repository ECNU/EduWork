# EduWork official Electron desktop integration

[简体中文](README.md)

This directory contains EduWork's Electron desktop shell and cross-platform assembly entry points. `dsh-desktop/` retains Windows Go helpers (portable updater/extractor and installer/migration utilities); the desktop Host adapter lives in `../dsh-host/`.

The core runtime, Web client, Desktop Host, and Electron desktop modules are derived from the lock pinned in [`config/desktop-build.json`](../config/desktop-build.json) and orchestrated by [`scripts/lib/pinned-source-stages.mjs`](../scripts/lib/pinned-source-stages.mjs) (see [BUILD.md](../docs/BUILD.md) and [DSH-0.3.md](../docs/DSH-0.3.md) for current lock details and end-to-end debugging workflows). The shell reuses upstream window factory, preload bridge, isolated browser guests, shortcuts, directory picker, theme and locale sync, Host lifecycle, quit confirmation, and fatal recovery. Build receipts record input hashes and product adaptations without modifying upstream source caches.

Product adapters retain organization sign-in and OS-encrypted credentials, installed/portable updates, signed configuration and skill updates, task notifications, and Studio. Microphone access retains upstream owner-window, main-frame, and OS checks; other permissions default to denial except clipboard writes from the application main frame. External pages use isolated native guests without bypassing CSP or `X-Frame-Options`. Recovery offers exit and restart without disabling essential distribution plugins. This is not a repackaged official installer and does not inherit its signature.

Search, the interactive browser, Studio exports, and video rendering launch the EduWork executable itself as Chromium so releases ship no separate browser. [`desktop-main.mjs`](src/desktop-main.mjs) branches before any desktop module runs: `--remote-debugging-pipe` (Playwright), or `--remote-debugging-port` together with `--enable-automation` (Remotion), enters [automation browser](src/automation-browser.mjs) mode. That process takes no single-instance lock, reads or writes no application configuration, and uses only the caller's `--user-data-dir`. The main process implements browser-level CDP with windows and session partitions and relays page commands through `webContents.debugger`. Playwright uses the pipe; Remotion uses a WebSocket listening only on `127.0.0.1` behind a random path, keeping Chromium's own debugging port closed. Site permission requests are denied except clipboard writes and fullscreen, no client certificate is presented, downloads are cancelled, and the user agent matches Chrome. Launching with only `--remote-debugging-port` still runs the ordinary desktop for window acceptance.

The startup page displays the bundled logo above the product name while retaining upstream loading progress and failure reporting. Initial configuration downloads and legacy migration use the same main window and continue into the workspace when ready. Preparation follows the system appearance until DSH loads theme settings. It works offline before the Host and plugins are ready, falling back to the product name if the icon is unavailable.

On macOS, the running Dock icon and the next startup page icon follow the red/blue color scheme. The preference is cached in `visual-style.json` under the application user-data directory without modifying the app bundle or signature. A native Dock tile plugin reads the same cache after exit to retain the selected color. Finder and Launchpad keep the default brand icon; Stage Manager sync is not guaranteed. After first upgrading to a version with the Dock plugin, remove and re-add an existing pinned tile if it still reverts to the default color.

## Build entry points

For complete local or cross-platform test packages, use the Node.js pipeline entries documented in [BUILD.md](../docs/BUILD.md):

```sh
# Local development build (builds, verifies, and optionally installs for the current OS)
node scripts/local-desktop-pipeline.mjs

# Platform-specific isolated development packages (no Release created; output directory must not exist)
node scripts/ci-eduwork-windows-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-windows-dev
node scripts/ci-eduwork-macos-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-macos-dev
node scripts/ci-eduwork-linux-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-linux-dev
```

To build and probe the shell standalone, use the `--pinned-dsh-source` entry (the legacy non-pinned shell build is retired) with source, Host, npm Runtime, and `desktop-tools` prepared from the same lock:

```powershell
node dsh-electron/scripts/build-shell.mjs --pinned-dsh-source --upstream $Upstream --host $HostBuild --runtime $Runtime --desktop-tools $DesktopTools --output $ShellBuild
node dsh-electron/scripts/probe-native-desktop.mjs --shell $ShellBuild --runtime $Runtime --desktop-tools $DesktopTools --electron $ElectronExecutable --output $Evidence
```

`$ElectronExecutable` must be the pristine Electron runtime executable, not a packaged application's EXE, and output directories must not exist. [Source candidate qualification](../.github/workflows/validate-pinned-dsh-source.yml) launches real Electron on Windows/macOS against synthetic pages to verify native bridges, frame-protected pages, permission boundaries, and lifecycle behavior. [Development desktop CI](../.github/workflows/development-desktop.yml) and [desktop candidates](../.github/workflows/desktop-candidates.yml) separately verify complete archives, installers, native runtimes, and startup. Real organization sign-in, OS microphone consent, live upgrades, and manual macOS interactions still require separate acceptance.

## Local data and updates

Each distribution keeps its own application identity, browser cache, DSH data, and credentials. Platform and layout paths are resolved centrally by [`src/desktop-paths.mjs`](src/desktop-paths.mjs):

- **Windows standard installed layout** (`dataLayout: "installed"`): installs program files under `%LOCALAPPDATA%\Programs\EduWork\<distribution>` by default while separating user data under `%LOCALAPPDATA%\EduWork\<distribution>`, so upgrades and default uninstalls leave personal data untouched. Uses `electron-updater` (channel feeds and `.blockmap` deltas); see [UPDATES.md](../docs/UPDATES.md).
- **Windows portable layout**: stores data under `<installation>/data/<distribution>-electron/{dsh,browser,logs}` (with OS-encrypted credentials stored under `browser`). Uses the Go portable updater via [`src/portable-updates.mjs`](src/portable-updates.mjs) and supports one-click migration into the installed layout (`src/portable-import.mjs`, `src/first-run.mjs`). Ordinary startup never scans unrelated installations.
- **macOS**: stores data under `<appData>/<distribution>-electron` and updates through Sparkle; see [MACOS.md](../docs/MACOS.md) and [MACOS_UPDATES.md](../docs/MACOS_UPDATES.md).
- **Linux AppImage**: runs from a read-only image and stores user data in `~/.config/eduwork-electron`; see [BUILD.md](../docs/BUILD.md#linux-x64-appimage).

When software updates are enabled, the client checks at startup and every four hours while running, including in the tray. On wake it checks whether a query is due; the main process polls network status once a minute and catches up on overdue or failed checks once connectivity returns. Failures use bounded backoff and concurrent triggers are coalesced. Automatic checks pause during downloads, pending installation, or shutdown, and stop when software updates are disabled while preserving manual checks. Configuration and Skills updates keep their own controls and flows.

See [desktop notifications](../docs/DESKTOP_NOTIFICATIONS_EN.md) for task alerts and pending tray items. Institutional editions reuse the public implementation; native delivery requires platform-specific acceptance.

## Verification

Unit tests (no full candidate required):

```powershell
node --test dsh-electron/tests/desktop-paths.test.mjs dsh-electron/tests/native-vault.test.mjs dsh-electron/tests/lifecycle.test.mjs dsh-electron/tests/media-transport.test.mjs dsh-host/test/product-profile.test.mjs
```

Smoke and targeted checks on assembled candidates (for standalone DSH 0.3 debugging commands, see [DSH-0.3.md](../docs/DSH-0.3.md)):

```powershell
node dsh-electron/tests/desktop-smoke.mjs --shell electron --product $Product --cdp http://127.0.0.1:9333 --data-root $TestData --evidence $Evidence
```

- Window checks can explicitly enable the local debugging port via `--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1` (closed by default). `EDUWORK_DESKTOP_TEST_DATA_ROOT` isolates synthetic test data.
- Real-file preview/upload acceptance uses `tests/desktop-preview-acceptance.mjs`; OIDC native vault and Host integration tests are documented in [oidc-native-vault.md](tests/oidc-native-vault.md). Record verified scope and limitations in release receipts rather than checking internal test logs or user data into source.
- Ordinary web links open in the system browser while keeping the app on the local workbench. `dsh-electron/tests/external-navigation.electron.mjs` runs hidden Electron pages to test same/new-window links and capture browser launches without a debugging port; static navigation policy is covered by `external-navigation.test.mjs`.
- macOS color-scheme and native Dock checks: run `dsh-electron/tests/dock-theme.electron.mjs` with Electron (covering isolated preload, red/blue switching, startup cache persistence, and untrusted message rejection), and `node --test dsh-electron/tests/dock-plugin.test.mjs` to compile and verify the stopped-app Dock plugin (requires Xcode Command Line Tools).
