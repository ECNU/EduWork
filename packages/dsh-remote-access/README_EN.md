# Remote access

[简体中文](README.md)

`@eduwork/dsh-remote-access` lets you use DeepSeek Harness (DSH) on another computer from a browser on your phone or a second computer: view and start conversations, continue or cancel tasks, approve, answer questions, and view and download results. The connection passes through a self-hosted relay server and is end-to-end encrypted, so the relay cannot read it. Each device connects only after you compare a pairing code and confirm it on the computer, and you can remove it at any time.

The package has two parts:

- **DSH plugin**: runs on the computer being accessed. Its settings page switches remote access on and off and adds and removes devices.
- **Relay service**: runs on a server with a public address. It forwards ciphertext and serves the page you open on your phone.

## Use

### Deploy the relay

You need Node.js 24.22.1 or later and a reverse proxy that serves HTTPS for the relay's domain and forwards WebSockets.

```sh
RELAY_URL=https://remote.example.edu/ RELAY_ACCESS_KEYS=replace-with-a-random-key \
  npx --yes --package=@eduwork/dsh-remote-access@0.1.7 eduwork-remote-relay
```

`RELAY_URL` is the public address users reach the relay at; `RELAY_ACCESS_KEYS` are the comma-separated access keys you give to computer owners. The relay listens on `127.0.0.1:8787` by default; change it with `HOST` and `PORT`. `<RELAY_URL>healthz` answers `ok` for monitoring.

For servers, the [Docker deployment guide](docs/docker/README_EN.md) provides a Dockerfile and Compose setup that builds from a pinned npm version and starts with `docker compose up -d --build`. The [relay deployment guide](docs/DEPLOYMENT_EN.md) also covers key generation, Windows PowerShell commands, HTTPS/Nginx, path prefixes, persistent systemd operation, organization sign-in, iframe integration, verification and troubleshooting.

The relay can also share a domain under its own path, such as `RELAY_URL=https://example.edu/eduwork-remote/`. Preserve the prefix in proxy requests and enter the same complete URL on the computer. Paths do not isolate browser privileges: the operator must accept the shared trust boundary between the site's applications and paired computers (see [Security](#security)). A site-wide Service Worker must also leave this path alone.

A school or company can instead let its members use the relay with their own sign-in, without handing out access keys: set `RELAY_OIDC_ISSUER` to the issuer of the organization's OpenID Connect sign-in (for example `https://sso.example.edu`) and `RELAY_OIDC_CLIENT_IDS` to the desktop application's client IDs in it, separated by commas. Computers register with the ID Token their sign-in issued; the relay checks it against the keys the issuer publishes and keeps only the user's identifier, never the token. Computers switch to a new token before theirs expires; if one expires without being renewed, the relay ends that computer's remote connections. When the organization sign-in has lapsed and needs signing in again, the computer stops connecting to the relay and the settings page asks the user to sign in again. Both ways can be enabled together.

The relay lets each account register at most 5 computers at a time and each computer accept at most 60 device connections a minute; an address with 10 refused registrations in a minute has to wait. Behind a reverse proxy, set `RELAY_CLIENT_IP_HEADER` to the header in which the proxy passes the client's address (for example `x-real-ip`); otherwise all users share the proxy's address.

By default no other page may embed the relay's page. When an organization's site needs to embed it in an iframe, list the origins of the pages allowed to in `RELAY_FRAME_ANCESTORS`, separated by spaces: `self` for pages of the relay's own origin, or an origin such as `https://portal.example.edu` for others. Shells and env files strip quotes, so `self` and `'self'` are the same; quote the whole value when it lists several, for example `RELAY_FRAME_ANCESTORS="self https://portal.example.edu"`. Do not give the iframe a `sandbox` attribute: the relay's page runs scripts, registers a Service Worker and downloads files. The embedding page should be on the same site as the relay (the same registrable domain, such as `portal.example.edu` and `remote.example.edu`): embedded across sites, Safari and other WebKit browsers cannot load the computer's interface in it.

### Turn it on on the computer

Install the plugin in DSH and restart it:

```sh
dsh plugin --profile web add @eduwork/dsh-remote-access
```

Open Settings → Remote access, enter the relay server and the access key, and select "Allow remote access". Once it shows "Connected", you can add devices. Remote access is off by default. "Test connection" tells separately whether the relay can be reached and whether it accepts this computer, also before remote access is on; when the connection fails, "Retry" starts it again.

An organization's distribution can preset its relay and sign-in (plugin setting `organization: { relay, oidcProfileId }`, where `oidcProfileId` names the organization's [dsh-oidc](../dsh-oidc/README_EN.md) profile). The settings page then uses the organization's account by default: it shows whether you are signed in and lets you sign in, after which you select "Allow remote access". Signing out stops remote access. The distribution decides the relay; the settings page neither shows nor changes it. Users can still choose "Use your own relay server" and enter a relay and an access key.

Organization sign-in also requires `@eduwork/dsh-oidc@0.3.1` or a later compatible version on the host, providing `identityToken(profileID)`; the older `0.3.0` does not include this API. Standalone deployments using an access key do not depend on the OIDC plugin.

### Add and remove devices

1. On the computer, choose "Add a device". A QR code and a link appear; the link works once, for 10 minutes.
2. On the phone, scan the code or open the link, enter a device name and choose "Pair".
3. Check that the phone and the computer show the same 6-digit pairing code, then choose "Allow" on the computer.

From then on, opening the relay address on that device connects to the computer, and it reconnects by itself after a drop. iPhone and iPad need iOS / iPadOS 16.4 or later; add the page to the Home Screen first, open it from there and paste the pairing link: a pairing made only in Safari is lost after 7 days without use and cannot get notices. The pairing page lists the steps for the browser and system version in use, with an arrow at the button to tap. Android pairs in the browser and shows the steps once after pairing, starting with letting the browser add home screen icons, which Xiaomi, Huawei and other phones refuse by default; they can be opened again later under "Device notices" in the settings. Adding to the Home Screen is a suggestion; remote access works without it.

When the code is scanned with an app such as WeChat, QQ, DingTalk or Feishu, the link opens inside that app: the pairing could only be kept there, and the page cannot be added to the Home Screen. The pairing page first asks to open it in a browser from the app's ··· menu at the top right, and can still pair inside the app if asked to. Where an app's page cannot use remote access, the pairing page says so before pairing and offers only to copy the link, so the computer never lists a device that cannot connect.

Choose "Remove" under "Paired devices" on the computer to disconnect a device at once and keep it from connecting again.

### Device notices

On the remote device, open "Device notices" in the settings and turn on "Push notices". Approvals, questions, finished or failed tasks and plugin notices such as mail and calendar on the computer are then pushed to this device, following the computer's notification settings, but none while the conversation is on screen. A notice names only its kind and the computer, such as "EduWork (Lab PC): An approval is waiting", in the device's language, never the conversation; tapping it opens the conversation.

- Turning notices on makes the computer send a test notice. If it does not arrive within 30 seconds, the device cannot reach the browser's push service and the switch turns off again. Chrome and Edge on Android deliver through Google's push service, which is mostly unreachable in mainland China.
- On iPhone and iPad, only remote access opened from the Home Screen gets notices.
- The computer sends notices straight to the browser's push service, without the relay. No notice can be sent while the computer sleeps, quits or is offline.
- A device paired with several computers turns notices on once: each computer starts sending them the next time the device connects to it. Turning notices off on the device, or removing a computer there, ends the push subscription; only the computers still paired get the new one.

## What remote devices can do

They can choose an existing workspace, view and start conversations, continue and cancel tasks, approve or answer questions, and view and download results. Studio results and the calendar are also available when those plugins are installed on the host.

A phone shows DSH's own interface. From DSH 0.2.2, DSH fits it to phone screens itself: the session list opens as a drawer from the top-left corner and closes once you pick a session or a panel, and settings fill the screen with the sections as a row of tabs. Settings are view only on remote devices. Conversations show durations, retries, approvals and questions as on the computer.

Remote devices cannot directly call APIs that open local windows or programs or show notifications, register or remove workspaces, change settings, manage accounts, plugins, credentials, skills, memories or remote access, or access terminal and code-execution APIs. **Tasks submitted through the Agent can still execute commands under the session's permission and approval rules**; blocking direct terminal APIs does not disable Agent tools. The full list is in [src/gate/gate.ts](src/gate/gate.ts); anything not listed is refused.

## Security

- Traffic between the computer and the device is end-to-end encrypted; the relay only forwards ciphertext. The pairing link pins the computer's public key, so the relay cannot impersonate the computer.
- The browser generates the device key as non-extractable; the computer stores only its public key. Every connection is signed with the device key.
- An access key or an organization sign-in only decides who may use the relay; neither can be used to connect to someone else's computer. The access key is kept in DSH's credentials (`EDUWORK_REMOTE_ACCESS_KEY`), not in the plugin's settings; the ID Token of an organization sign-in goes only to the relay the distribution preset, which the settings page cannot change.
- The relay serves the page you open on your phone, so whoever runs the relay can change it. Use only relays you trust.
- The DSH interface on your phone comes from the paired computer and shares the relay's origin. Browsers isolate data by origin (scheme, host and port), not path, so one computer's interface can use this browser's pairings with other computers to connect to them. Pair only with your own computers.
- Likewise, sites sharing the relay's origin can use its pairings, and the interface of any paired computer can access those sites as the user and read browser data available to scripts. A separate domain narrows this trust boundary. Same-origin path integration accepts the shared boundary; neither path prefixes nor ordinary iframes provide isolation.
- Pages allowed to embed the relay's page can show it within their own and cover parts of it to trick users into clicking (approving a command, say). Allow only pages you trust.

See the [protocol document](docs/PROTOCOL.md) (Chinese) for details.

## Contribution origins

[@JunieXD](https://github.com/JunieXD) implemented this plugin in [#192](https://github.com/ECNU/EduWork/pull/192), building on [@Paraso42](https://github.com/Paraso42)'s remote-access prototype in [#180](https://github.com/ECNU/EduWork/pull/180): mapping DSH host integration points, endpoint allowlists and refusal reasons, the device trust and revocation model, and validation scenarios for reconnection, avoiding duplicate execution, and deployment across networks. @Paraso42 is a co-contributor to remote access; #192 defines the current protocol and implementation.

## Development

From this package directory:

```sh
npm ci
npm run check
node scripts/check-web.ts
```

`check-web.ts` goes through pairing, loading, requests, reconnection and device removal in Chromium and WebKit. It needs Playwright's browsers installed locally and does not run in CI.

After a DSH upgrade, `list-endpoints.ts` lists the Gateway RPCs and streams and exact `/api` routes the new Runtime's official web app registers on the current platform with this plugin installed (the Gateway's own `$events` have their own tests; routes registered on the web server directly never reach the tunnel and are not listed). Save it under `test/gate/`, add it to the snapshot list in `test/gate/gate.test.ts`, then classify in [src/gate/gate.ts](src/gate/gate.ts) the new APIs the test reports:

```sh
node scripts/build.ts
node scripts/list-endpoints.ts --runtime <prepared Runtime directory> --output test/gate/dsh-<version>-web.json
```

[Package maintenance and publishing](https://github.com/ecnu/EduWork/blob/main/docs/PACKAGES_EN.md) · [Changelog](CHANGELOG.md) · [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
