# Web app pool

[简体中文](README.md) | **English**

The Apps page in the sidebar brings adding, starting, stopping, restarting, opening and recent logs for local web apps into one place. The same app started by a session or outside the pool is recognized read-only: it can still be opened, but the pool does not start a second copy, stop, restart or take it over, and does not collect its logs.

## Install

Add `@eduwork/dsh-webapp-pool` on the Plugins page of a compatible DSH client, then install and enable it. It requires DSH `>=0.3.0-rc.4 <0.3.1-0`. Automatic scanning and read-only recognition depend on process metadata from Windows. Other systems can still add, start and open apps manually, but scanning reports that it is unsupported and session or external instances cannot be recognized.

## Usage

1. Open Apps in the sidebar, then select Add app.
2. Select Scan running apps. The plugin lists local web apps that are running and whose root URL returns an HTML page. The scan only reads local listening ports, process metadata and loopback pages. It does not start, stop or take over any process. Ports already registered in the app list are skipped.
3. When the scan returns one candidate and the name, project directory, startup command, port and URL are all empty, the fields are filled automatically. With several candidates or any of these fields already filled, select a candidate and use Fill manually. Automatic fill and manual Fill / Fill again both keep the current Start with EduWork setting; manual fill replaces those five fields. The results also explain why automatic fill did not run, how many already-registered ports were skipped, and which directory or command values are missing. Fill data comes from the running process, and a startup command may contain sensitive arguments, so review it before saving. Complete any missing project directory or startup command manually.
4. Apps found by scanning are already running. After saving, when the app pool refreshes status it reads the listener on the registered port and checks whether the project directory or startup command matches the app. An app started from an EduWork session shows Running (session); the same app started outside the pool shows Running (external). Both are read-only: Open remains available, but the pool does not start another copy, stop, restart or take over the process, and does not keep its logs. If the program on the port does not match the registered app, the card still shows Port in use and can be opened; close the original process before managing it from the pool. Recognition runs in a background scan after the port state changes, so it may appear one refresh later. Only registered ports are recognized: a session using another port does not show Running (session), and an ownership change while the port stays occupied is not guaranteed to be recognized immediately.
5. When adding an app manually, Name, Project directory, Startup command and Port (1–65535) are required. The project directory must be an existing absolute path. If the interface offers a directory picker, use Choose project directory beside the field. The startup command runs through the system shell in that directory; add only trusted local commands.
6. After saving, the card provides Start, Stop, Restart, Open, View logs, Start with EduWork and Delete. The page refreshes status every two seconds. A process launched by the pool shows Running after its port begins listening. An app running in a session or outside the pool disables Start, Stop and Restart, and View logs becomes Log explanation, explaining that the pool does not record logs for those instances.
7. Open uses the configured http(s) URL; when it is empty, it uses `http://127.0.0.1:<port>/`.
8. View logs shows only the latest output (the last 20,000 characters) of a managed process started by the pool. Restarting clears the previous log. A log read failure appears in the log area. A session or external instance does not show app pool logs in its card and produces none.
9. With Start with EduWork checked, the plugin tries to start the app the next time EduWork opens and loads it. If the registered port is already listening, for example because the same app is running in a session or externally, both Start with EduWork and Start all skip it without starting another copy or reporting an error.
10. Cancel clears the draft and closes the form; Collapse add keeps the draft for later.

The app list is stored in `$DSH_HOME/webapp-pool/apps.json` (webapp-pool/apps.json under the DSH home directory).

## Status and failures

- If a process has started but its port is still not listening after 30 seconds, the state remains Starting and the card shows that the process has started but the port is not yet listening. Check the startup command or port, or stop and restart the app manually; the host does not terminate the process automatically.
- If another program occupies a registered port and cannot be identified as the registered app by directory or startup command, the card shows Port in use. Open remains available, but this plugin does not take over, start or stop that external process.
- A running app appears when a managed process holds a handle and was started by the pool. Session or external instances recognized read-only do not create managed handles, so they do not appear in the managed running count and are not stopped when the plugin is disabled, reloaded or exits. Those instances do not provide output in the log area; view it in the session or terminal that started them.
- If the app list is corrupt, malformed or unreadable, the page keeps reporting the problem, disables Add app and pauses writes so the original data is not overwritten. Fix or move the file, then restart EduWork.
- The expected app list format is `{"version":1,"apps":[...]}`; a legacy top-level array is also readable.
- The browser validates required fields and port ranges first. Duplicate names, missing directories, URL format and save failures are returned by the host service and shown at the top of the page, where the message can be dismissed.
- Only one app operation, such as start, stop, restart, automatic start or delete, runs at a time; the affected buttons are disabled while it is in progress.

## Boundaries and compatibility

- The plugin targets local web apps on a single machine. It has no interface for editing an existing app, environment variables, multiple instances, remote hosts or access control. To change an existing app, delete it and add it again.
- Startup commands run through `cmd.exe` on Windows or `/bin/sh` elsewhere; add only trusted commands.
- Automatic scanning currently supports Windows only, and only covers HTTP(S) services on local loopback that return HTML. Other systems report that it is unsupported.
- Read-only recognition also depends on Windows process metadata and inspects only listeners on registered ports. It matches an app by project directory or startup command, and distinguishes Session from External by whether a DSH session component appears among ancestor processes; it does not guess when no match is found. A session using another port, several apps sharing a port, or an uninterrupted ownership change will not show up or will not update immediately.
- Disabling or reloading the plugin stops processes it started; managed child processes are reclaimed when EduWork exits.
- Automatic start depends on the plugin being loaded while EduWork starts.
- This version was validated on DSH 0.3.0-rc.5; remote interfaces and UI compatibility must be verified again after a DSH upgrade.
