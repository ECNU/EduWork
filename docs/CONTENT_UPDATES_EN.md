# Independent configuration and Skills updates

[中文](CONTENT_UPDATES.md) · [Software updates](UPDATES.md) · [Distribution assembly](BUILD.md)

Electron can download small publisher-signed content bundles for organization model catalogs, feature switches, media configuration, the remote access relay and official Skills. Generic EduWork does not enable remote content management by default. Administrators explicitly configure the source, public key and permitted components.

## User experience

Select **Check for updates** in **Settings → About** to check both software and content. Software retains its application version and installation progress. The content section shows separate configuration and Skills revisions, download progress and activation status. The existing small blue sidebar button opens this shared panel.

Content can be downloaded separately. Downloading available software also starts a compatible content download when one is available. Work can continue after download; content activates on the next launch, or through the explicit restart button. Finish running tasks before restarting. Both mechanisms share the stable/development preference; changing channels never downgrades installed content. Missing dependencies require a compatible software update rather than automatic dependency installation.

## Ownership and scope

- Configuration may update `organizations`, `features`, `media` and `remoteAccess` only. Signed defaults merge into the editable file; locally modified fields and custom entries are retained.
- Skills bundles contain a complete publisher Skills snapshot, including references and auxiliary scripts using existing runtimes.
- Program files, plugins, npm packages, Python, Node and browsers remain whole-application updates. Content cannot carry executable binaries or runtime directories.
- Personal/workspace Skills, user models, credentials, conversations and desktop preferences are preserved. Locally modified bundled Skills prevent online replacement and should be saved as personal Skills first.

Configuration updates write the single active `config/eduwork.jsonc`, retaining one `data/configuration/eduwork.previous.jsonc` backup. Untouched defaults update while local edits, additions and deletions survive; conflicts are shown in Settings. Remote content cannot change sources, public keys, product branding or desktop preferences. See [configuration](CONFIGURATION_EN.md).

Each feed provides a complete snapshot of the components it manages. Clients can skip intermediate updates. To activate configuration and Skills together, use a single feed and increment both component revisions in the same bundle.

## Publishing academic calendars with configuration

Set `configuration.academicCalendars` in the publishing plan to a complete list of year JSON files relative to the plan, for example `["calendar/2026-2027.json", "calendar/2027-2028.json"]`. The first entry is the default for users without a saved selection. Use academic calendar schemaVersion 2 and a positive dataset revision. Increment the year's revision for corrections, and increment both the configuration and overall release revisions whenever the list or its contents change. Include only the years offered to the client, within the existing signed manifest size limit.

On startup, desktops with configuration updates enabled materialize a UTF-8 JSON array from the verified snapshot and pass its path to calendar plugins via `EDUWORK_ACADEMIC_CALENDARS_FILE`. Without calendar configuration the plugin uses its offline baseline. Older clients continue to consume the same release's ordinary configuration.

## Source configuration

Add to the base `config/eduwork.jsonc`; replace the public-key placeholder before deployment:

```json
"contentUpdates": {
  "publisher": "example",
  "baseURL": "https://downloads.example.org/eduwork/content",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<Ed25519 SPKI public key>\n-----END PUBLIC KEY-----\n",
  "configuration": true,
  "skills": true,
  "bundled": { "configuration": 1, "skills": 0 }
}
```

Both permission flags default to false. `bundled` records component revisions included in the software package; omitted values or zero mean unversioned built-in content. Increase these revisions when a future full package incorporates newer content so an old cache cannot override it. Never change published bytes under the same revision.

To publish configuration and Skills separately, add `"skillsBaseURL": "https://downloads.example.org/eduwork/skills"` to `contentUpdates` above. `baseURL` then accepts only configuration and `skillsBaseURL` only Skills. Use HTTPS URLs without credentials, query strings or fragments. On the same origin the directories must be distinct and neither may contain the other. Omit `skillsBaseURL` to keep a single feed.

Both feeds share `publisher`, `publicKey` and the selected channel. Each verifies signatures, caches content and enforces its own revision history. One check or download handles all enabled feeds and the panel shows their states separately. Disabling a feed stops requests to it and preserves its revision history. The feeds can activate at different times, and a failed download on one leaves the other usable.

Keep the Ed25519 private signing key outside Git, CI artifacts, client packages and uploaded folders. The client carries only the public key. Change the key or source through base configuration/software distribution, never through a content update. Institution editions can [download signed configuration on first launch](PUBLISHER_BOOTSTRAP_EN.md) and distribute CI artifacts unchanged. Local assembly remains available for static configuration deployments.

For example, run `openssl genpkey -algorithm ED25519 -out content-signing.pem`, then `openssl pkey -in content-signing.pem -pubout -out content-public.pem`. Use a private directory outside the repository and restrict private-key access to the publisher account.

## Dependencies and release plan

Software follows SemVer. Content uses positive integer revisions. **Each feed** uses one increasing release sequence across both channels. Increment each changed component revision and preserve unchanged bytes and revisions. A new Skills feed can start at 1 while configuration continues its existing sequence.

Each Skill must declare dependencies in the release plan and have a matching `<name>/SKILL.md` entry.

Requirements include mandatory `minClient` and `capabilities`, optional `maxClientExclusive`, and an optional exact `dsh` version. The bundle requirements must cover every Skill; an individual upper client bound must match the bundle bound. Installed capability names come from `resources/product/assembly.json`: `package:<name>` for `managedPackages` and `plugin:<name>` for `localPlugins`. Presence does not prove account/model availability. Use client version bounds for required tool API versions; dependencies are never installed by this mechanism.

Declare compatibility from the configuration fields and tool APIs actually used. Ordinary configuration should omit `requires.dsh` and list only necessary capabilities, not the complete installed plugin inventory. Use the optional exact `dsh` restriction only for content that depends on a particular kernel implementation; it also applies to cached offline content. An upstream rc version change alone does not require new configuration or excluding older clients.

Configuration with `remoteAccess` should also require the `package:@eduwork/dsh-remote-access` capability and set `minClient` to the first client version that supports `remoteAccess`: earlier clients do not know the section and would reject the whole configuration bundle, whereas with both they only ask to update the software first.

To correct requirements alone, increment and sign the manifest revision while preserving unchanged component bytes and revisions. Signatures, hashes, rollback protection and required capability checks remain enforced. Build inputs, including kernel commits and npm archives, remain pinned independently of these compatibility declarations.

Use optional `platforms` with `win32`, `darwin` or `linux` for platform-specific scripts. Omission means all platforms and requires publisher validation. A platform compatibility check does not replace installation and runtime acceptance on that operating system.

Save a private release plan, with paths relative to the plan file:

```json
{
  "channel": "development",
  "revision": 2,
  "requires": {
    "minClient": "0.3.6-dev.20260916.1",
    "capabilities": ["package:@eduwork/dsh-oidc"]
  },
  "configuration": { "revision": 2, "path": "configuration.json" },
  "skills": {
    "revision": 1,
    "path": "official-skills",
    "entries": [{
      "name": "example",
      "requires": {
        "minClient": "0.3.6-dev.20260916.1",
        "capabilities": []
      }
    }]
  }
}
```

The example is for a single feed managing both components. If the feed manages only one, include only that component. The configuration patch is plain JSON, for example `{"features":{"visionFallback":true}}`. The Skills directory is the complete official snapshot and must not contain personal Skills. Auxiliary scripts do not run installation hooks, npm or pip.

**Sign separate feeds independently.** Keep `channel`, `revision` and `requires` in each plan. Include exactly one of `configuration` or `skills` and set the requirements and revisions for that feed. The script selects the URL from the component and rejects combined plans. For a configuration-only change, run just the configuration plan.

## Building and publishing content

With Node 24, run from the source root:

```powershell
node scripts/create-content-update.mjs --config /private/eduwork.jsonc --plan /private/plan.json --key /private/content-signing.pem --output /private/new-content-output
```

Use a separate, new output directory for each plan. The script validates the signing key, configuration, paths and dependencies and writes files locally without uploading. The example produces the following files.

```text
new-content-output/
  bundles/content-2-<sha256>.json
  development/latest.json
  content-2-offline.json
  receipt.json
```

Test downloading, restart activation and rollback in an isolated client first. Upload immutable bundle files before the channel's `latest.json`. For stable content, sign separate stable and development manifests referencing the same bundle so development users receive stable content too. Revisions must remain monotonic across channels.

Fetch each manifest from `<feed URL>/<stable|development>/latest.json`. Bundles must remain under the corresponding HTTPS origin and base path. Redirects, login cookies, URL credentials and temporary signed download URLs are unsupported. Disable caching for `latest.json` and cache immutable hash-named bundles long-term. Removing a manifest stops new downloads and leaves applied content in place.

The `schemaVersion: 1` envelope contains base64url JSON `payload` and an Ed25519 `signature`. The signed payload binds publisher, channel, release revision, requirements, component revisions and bundle URL/size/SHA-256. Bundles are JSON; each Skill file has a relative path, size, SHA-256 and base64 bytes. The total limit is 16 MiB. Validation rejects path traversal, duplicate files, symlinks, undeclared Skill entries and executable binaries.

## Recovery and diagnostics

Downloads stage under `data/content-updates/` without changing application files. Failed downloads can be retried after checking again; small content bundles are downloaded afresh. The journal distinguishes file application from desktop startup, and only successful desktop loading commits the trial. Failed or interrupted startup restores the previous usable content and the single configuration backup while preserving local edits.

Local permission, file-lock or disk-space errors, and file transactions interrupted before desktop startup, leave the same signed content retryable after the local problem is fixed. Genuine startup failures still stop automatic retries; publishers must use a higher revision for changed content. An explicit update check, startup retry or signed offline import from the startup window can revalidate and retry the exact failed bundle at the highest received revision, including legacy rejection records. Background checks do not authorize this recovery. Signature, channel, dependency, component revision and anti-rollback checks remain mandatory; older revisions and different bundles at the same revision stay blocked.

Startup also checks bundled revisions and client/DSH compatibility. Once usable configuration is available, an unavailable content server does not prevent startup. See [Startup and recovery](PUBLISHER_BOOTSTRAP_EN.md#startup-and-recovery) for first-run requirements. The diagnostic ZIP includes software/content states, revisions and errors, without private keys, credentials or full content bundles. Existing clients must first receive software that implements this mechanism. Legacy Go clients retain their whole-package upgrade path.
