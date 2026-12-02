# Embedded desktop application host

[中文](EMBEDDED_APPLICATIONS.md)

The optional Host-only `desktopServices.embedded` transport hosts trusted institution web applications. Host adapters supply the entry URL, protocol, controller name, target and verified identity. The public product contains no institution endpoints or default business entries.

Each application uses an isolated temporary WebContentsView session. Its narrow message bridge exposes neither Node, filesystem access, OAuth credentials, the desktop preload nor the Agent browser. The native host validates the actual top-level frame, exact URL, protocol and target. Ticket replies additionally bind the challenge, document generation and expiry. A mismatched ready identity closes and clears the view.

Operations are `supported`, `open`, `events`, `layout`, `reply` and `close`, behind the authenticated native bridge. There is no generic renderer RPC for URLs, scripts or downloads. Owner-authorized UI receives opaque handles and reports geometry; increasing layout revisions prevent stale requests from redisplaying hidden pages. Switching panels preserves the page; closure, account changes or lost Host heartbeats release it and its storage.

Top-level navigation is limited to the entry and configured exchange path. Downloads use permitted origins and the native save flow; external web links use the system browser. Page requests follow Chromium's normal network behavior. The host does not rewrite headers or interpret keys, signing algorithms, authentication schemes or storage providers. The destination service validates credentials and permissions. Chromium handles cookies, CORS and redirects with Web security enabled.

The page session is isolated from the desktop, ordinary browser and Agent browser. The host injects neither desktop OAuth credentials nor the native bridge secret into page requests. Institution adapters establish the page's own session through a challenge-bound one-time ticket, and remain responsible for trusted entry configuration and sign-in lifecycle integration.

Run synthetic policy checks with `node --test dsh-electron/tests/embedded-policy.test.mjs dsh-electron/tests/native-vault.test.mjs`. Run `dsh-electron/tests/embedded.electron.mjs` using Electron with an isolated `EDUWORK_TEST_OUTPUT`. The hidden native fixture verifies the host, not production services or real file workflows. No SDK layout patch or default application is included.

`dsh-electron/tests/embedded-upload.electron.mjs` uses a hidden window and loopback HTTPS receiver to check synthetic PDF uploads, page request headers, session isolation, CORS and redirects. In addition to isolated output, supply a disposable localhost certificate/key through `EDUWORK_TEST_TLS_CERT` and `EDUWORK_TEST_TLS_KEY` (for example, generate a self-signed certificate with OpenSSL). Only the isolated test session accepts that certificate fingerprint; no system trust is installed and no external service is contacted.
