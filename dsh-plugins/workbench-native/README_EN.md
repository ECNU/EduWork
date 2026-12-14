# Workbench services

[简体中文](README.md)

Provides generic skill management, desktop updates and diagnostics. The skill center reads actual skill directories without requiring an institution account; desktop operations reuse authenticated host-boundary services.

## Skill entry

DSH 0.1.7 provides a direct Skills sidebar entry alongside Plugins through the official `sidebar.panellist` and `main` slots. The official navigation handles selection and sidebar collapse. Search, toggles, import, creation, personal-skill removal and current-project discovery reuse the same service; switching pages preserves the current session. The plugin list and Settings no longer duplicate the skill entry. DSH 0.1.5 keeps Settings → Plugins → Skills.

Distributions can set `metadata.eduwork.displayName` and `displayDescription` in bundled `SKILL.md` files to supply each card's name and summary. Unspecified fields retain the public product text. These fields do not change skill identifiers, model-facing descriptions, toggles or service availability.

## Updates and diagnostics

Sidebar reminders for software or content updates follow the current theme. Settings and shortcuts share download progress. Closing the panel does not stop a download.

Check for updates is next to the version in Settings → About. Export a diagnostics archive just above the feedback link. Windows users can open the program and data folders under Installation and data. After a migration, About retains the directory and workspace details. Development and public-beta channels use theme-colored buttons; conflicting actions are disabled while busy. Switching channels neither downgrades the app nor changes its installed-version badge. The development channel also receives newer public-beta versions. Diagnostic exports include component, startup and update information plus redacted logs; conversation bodies are exported separately.

## Import history

Expand Import history under Settings → About → Installation and data. Select the old client's application root, including `data/`, and exit that client first. Supported layouts include `data/dsh` and Wails/Electron distribution data directories. Logs are copied to isolated staging and read through official JSONL/Zstd persistence APIs. Old plugins are never executed.

Import merges sessions, internal workspaces and attachments. Duplicates are skipped, conflicting sessions receive a new ID, and conflicting files are retained as separate copies. When an external workspace is missing on another machine, history is preserved with an empty workspace placeholder and a request to copy the source files separately. Configuration and login remain unchanged. Browser caches, logs and Memory databases are outside this import scope.

Directory selection uses official `uiWorkspace.pickDirectory` or Go `Startup.PickDirectory`. `inspectImport` returns the inspection state; a `ready` result may be confirmed through `importData(id)` or cancelled. Only staging is used before confirmation. Compatibility is determined from log headers and record-body versions. Unknown versions produce explicit errors, without silently skipping them or substituting an older copy for an unreadable new log. Results are saved under `dsh/imports`; reopen the session after the current task finishes.

When DSH 0.1.7 imports v0–v3 logs, it first collects direct children and their own descriptors per source data directory, then uses the official migration API to produce v4. Fork-inherited descriptors are excluded from the child's own evidence. Inspection never modifies source files. A corrupt child is reported separately; if its header is readable, its parent retains an explicit unknown-child entry. Source file or directory changes during inspection require another inspection.

## Model requests

The setting controls total concurrency for this Host, defaulting to 3 across main conversations, subagents and auxiliary requests. Legacy subagent limits migrate to total concurrency; see [concurrency control](../request-concurrency/README_EN.md).

## Verification

Set `EDUWORK_TEST_RUNTIME` to a prepared DSH runtime and run `node --test test/*.test.mjs`. `test/import-browser.mjs` uses the real React interface, strict import schemas and Edge, with TypeScript tooling prepared in `main.cache/client-build-tools`. Tests use synthetic data only.

Verify the 0.1.7 sidebar entry with an assembled real Host and Edge: `node test/skills-sidebar-browser.mjs --product <product-directory> --host <native-host-directory> --output <new-evidence-directory>`. It covers peer navigation, collapse, skill management and current-project skills. Reports and screenshots stay in the isolated output directory; no model or login credentials are needed.
