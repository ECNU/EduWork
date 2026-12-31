# Package development and publication

[简体中文](PACKAGES.md) | **English**

EduWork maintains its public plugins in one source repository. Each npm package retains its identity, version and independent installation/publication. Issues, PRs, protocols and development documentation belong to `ECNU/EduWork`; institutional implementations remain in EduWork-ECNU. Each plugin documents its host requirements. The desktop pet requires the EduWork Electron desktop bridge; other DSH clients must integrate that interface first.

| npm package | Source and documentation | Installation root |
| --- | --- | --- |
| `@eduwork/dsh-calendar` | [Calendar and schedule](../dsh-plugins/calendar/README_EN.md) | `dsh-plugins/calendar` |
| `@eduwork/dsh-calendar-subscriptions` | [Calendar subscriptions](../dsh-plugins/calendar-subscriptions/README_EN.md) | `dsh-plugins/calendar-subscriptions` |
| `@eduwork/dsh-academic-calendar` | [Academic calendar and data providers](../packages/dsh-academic-calendar/README_EN.md) | `packages/dsh-academic-calendar` |
| `@eduwork/dsh-external-agents` | [外部智能体连接 / External agent connections](../packages/dsh-external-agents/README_EN.md) | `packages/dsh-external-agents` |
| `@eduwork/dsh-decision` | [SystemOne decision tool and skill](../packages/dsh-decision/README_EN.md) | `packages/dsh-decision` |
| `@eduwork/dsh-auto-approval` | [Command auto-approval](../packages/dsh-auto-approval/README_EN.md) | `packages/dsh-auto-approval` |
| `@eduwork/dsh-annotation` | [Selection quotes and notes](../packages/dsh-annotation/README_EN.md) | `packages/dsh-annotation` |
| `@eduwork/dsh-side-chat` | [Side conversations and selection questions](../packages/dsh-side-chat/README_EN.md) | `packages/dsh-side-chat` |
| `@eduwork/dsh-message-edit` | [Message editing](../packages/dsh-message-edit/README_EN.md) | `packages/dsh-message-edit` |
| `@eduwork/dsh-desktop-pet` | [Desktop pet and host requirements](../packages/dsh-desktop-pet/README_EN.md) | `packages/dsh-desktop-pet` |
| `@eduwork/dsh-literature` | [Literature search, citations and full text](../packages/dsh-literature/README_EN.md) | `packages/dsh-literature` |
| `@eduwork/dsh-oidc` | [Identity, credentials and models](../packages/dsh-oidc/README_EN.md) | `packages/dsh-oidc` |
| `@eduwork/dsh-memory` | [Local memory and retrieval](../packages/dsh-memory/README_EN.md) | `packages/dsh-memory` |
| `@eduwork/dsh-mail` | [Mail assistant](../packages/dsh-mail/README_EN.md) | `packages/dsh-mail` |
| `@eduwork/dsh-knowledge-studio` | [Studio](../packages/dsh-knowledge-studio/README_EN.md) | `packages/dsh-knowledge-studio` |
| `@eduwork/dsh-verymath` | [Math research: papers, glossary, writing, computation](../packages/dsh-verymath/README_EN.md) | `packages/dsh-verymath` |
| `@eduwork/dsh-diagram` | [Diagrams: editable draw.io figures](../packages/dsh-diagram/README_EN.md) | `packages/dsh-diagram` |
| `@eduwork/dsh-artifact-services` | [Office, speech, images and media](../packages/dsh-knowledge-studio/packages/artifact-services/README_EN.md) | Studio's existing workspace |
| `@eduwork/dsh-remote-access` | [Remote access and self-hosted relay](../packages/dsh-remote-access/README_EN.md) | `packages/dsh-remote-access` |
| `@eduwork/dsh-webapp-pool` | [Local web app pool](../packages/dsh-webapp-pool/README_EN.md) | `packages/dsh-webapp-pool` |

Each development root retains its own dependency lock without repository-wide hoisting. Studio keeps its existing `packages/artifact-services` workspace; each package still produces its own tarball. Other packages communicate through public npm exports, not relative imports into another package's implementation.

Side chat independently opens from message actions. With annotation `>=0.1.1 <0.2.0` also enabled, it joins the shared selection toolbar through the optional `annotationSelection` service. Install and enable each plugin separately. Side-chat checks and publication use the pinned DSH `0.3.0-rc.5` Runtime to test real sessions, archiving and failure notices with synthetic model inputs.

## Develop and check

The decision plugin uses native DSH bundles, tools and skills and is preinstalled from its published npm archive. The decision service remains disabled until configured and enabled. It supports explicit API-key, optional OIDC and unauthenticated service configuration. Checks use the locked DSH `0.3.0-rc.5` Runtime (`EDUWORK_DECISION_RUNTIME`) without live model requests.

The command auto-approval plugin calls the decision service through the decision plugin's public `./core` export. It is preinstalled as an optional plugin and disabled by default; enabling it also requires the matching preset in the permission plugin configuration. Checks run the real approval flow on the locked DSH `0.3.0-rc.5` Runtime (`EDUWORK_AUTO_APPROVAL_RUNTIME`) without live model requests.

The diagram plugin is modified from civilization-os/dsh-drawio 0.4.6 (Apache-2.0); the package's `NOTICE` lists the changes. It ships the draw.io web app: `npm run build` downloads draw.war as pinned in `drawio.lock.json`, verifies its SHA-256, extracts the files the canvas and the renderer need, lays the entry page and offline configuration from `drawio/` over them and puts the result in `vendor/drawio` (not tracked in Git). The npm package carries those files; nothing is downloaded at run time. Checks use the locked `0.3.0-rc.5` Runtime (`EDUWORK_TEST_RUNTIME`) and render in a real Chromium (an installed Chrome or Edge on the CI Linux and Windows runners), without live model requests. The product lock determines whether a desktop build includes the plugin.

Desktop assembly reuses DSH's auto-review artwork for the `auto-approval` preset in both the menu and current-mode trigger. This input-hash-checked presentation adapter does not change preset IDs, sandboxing, approval rules, defaults or published npm archives.

The message-editing plugin resends an edited message through a native DSH fork. It is initially enabled in desktop assembly and can be disabled in Plugins. Its build and checks use the locked DSH `0.3.0-rc.5` Runtime (`EDUWORK_MESSAGE_EDIT_RUNTIME`) without live model requests; its browser acceptance script runs locally, outside regular CI.

Package checks and pre-publication builds use Node.js 24.22.3. Side chat, message editing, decision, auto-approval, calendar, calendar subscriptions, academic calendar and diagram use the isolated [DSH 0.3.0-rc.5 lock](../third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json). Run these commands from the repository root to reproduce CI. The check installs the official Runtime in a temporary directory, verifies the receipt and plugin compatibility, then removes the directory. The desktop release lock stays unchanged.

```sh
node scripts/packages/manage.mjs install dsh-message-edit
node scripts/packages/manage.mjs check dsh-message-edit --prepare-runtime
```

To reuse a [prepared Runtime](DSH-0.3.md), set the environment variable documented by the package and omit `--prepare-runtime`. Other packages retain their own checks. The following example uses OIDC.

```sh
node scripts/packages/manage.mjs list
node scripts/packages/manage.mjs install dsh-oidc
node scripts/packages/manage.mjs check dsh-oidc
node scripts/packages/manage.mjs pack dsh-oidc
```

Existing commands also work from each development root. Run `check` before `pack`; packaging deliberately uses already-built files. Outputs under `dist/npm-packages/<id>/` include the archive, file list, version, source commit, dirty-source flag and checksums. Select `dsh-artifact-services` for shared services; its checks cover Studio as well.

Studio/shared-service Node tests generate real Office files. Prepare a separate Python 3.12+ environment, run `python -m pip install -r packages/dsh-knowledge-studio/packages/artifact-services/python/requirements.txt` and set `DSH_OFFICE_PYTHON` to that interpreter's absolute path. CI performs this setup automatically, without a browser or enterprise login.

CI selects affected development roots and checks them on Linux; `dsh-auto-approval` and `dsh-webapp-pool`, which handle host paths, are also checked on Windows. Shared-service changes also select Studio. Markdown/image-only changes run documentation and entry-point checks. Browser, real login/mail, Office and media acceptance remain targeted local work for relevant behavior changes. Ordinary CI does not install browsers, call real models or publish packages/desktop Releases.

## Localized approval prompts

When a plugin asks for approval through `tools/pre-execute`, retain the existing `reason` as a stable explanation and supply `displayReason: { zh: '中文提示', en: 'English prompt' }`. The official DSH approval panel resolves that copy in the current UI language. Do not select a single string using the Host's system language or replace the approval panel. Legacy requests without `displayReason` still display `reason`.

Translate only fixed plugin copy. Keep tool names, paths, recipients and user/model-provided content intact. Language changes must not affect permission modes, denial conditions, approval triggers or allow-once semantics. New approval points should cover both languages, language changes and existing permission branches; see the official-panel regression in `scripts/test/plugin-locale.test.mjs`.

## Publish independently

`@eduwork/dsh-literature` is a fork of `SihanLv/dsh-literature` maintained by EduWork. The desktop installs the published npm version selected by the component lock, with its version, integrity, tarball SHA-256 and source commit recorded in `third_party/dsh/candidate-v0.3.0-rc.5/literature.json`. Source assembly does not overwrite this package. Historical builds retain the original `@shlv/dsh-literature` lock.

Each package keeps its own SemVer, public exports, configuration IDs and persisted paths. Use a new version for every publication; never overwrite an existing npm version. If shared services change version, update Studio's exact dependency and lock; publish and verify shared services before Studio.

Use **Package npm module**, `.github/workflows/packages-release.yml`. Select one package. The default `publish=false` builds, tests and packages without publishing. Plugins publish only to npm, without plugin GitHub Releases or Git tags. GitHub release entries are reserved for desktop client versions.

1. Review the package version, changelog and relevant local acceptance, then commit source and locks.
2. Merge and push the reviewed changes to `main`, then record the full 40-character commit SHA intended for publication.
3. Select `main` as the **Run workflow** source, enter that SHA in `source_commit`, select the package and set `publish=true`. The workflow pins the triggering commit; a mismatch with the supplied SHA stops publication so the source can be reviewed again. Use `latest` for stable versions and `dev` for prereleases. Product versions do not control package versions.
4. CI publishes the checked archive from the same run, verifying its source, identity and hashes without rebuilding or lifecycle scripts. Verify the resulting npm version, integrity and provenance before updating product locks.

Configure Trusted publishing on **each npm package**: GitHub Actions, organization `ECNU`, repository `EduWork`, workflow `packages-release.yml`, environment `npm`. The binding and package repository URL must match GitHub's canonical `ECNU/EduWork` casing; npm provenance verification is case-sensitive. The GitHub environment has the same name. The provenance-based publication path requires a public repository and a valid binding. Use `publish=false` to check and package without publishing. See [npm's requirements](https://docs.npmjs.com/trusted-publishers/).

Maintainers can inspect a binding with `npm trust list @eduwork/dsh-oidc --json`, substituting the other package names as needed. To change the repository, workflow or environment, inspect existing bindings first, create the replacement and remove only the matching obsolete binding. Preserve other valid publishers. npm may require account verification in the system browser.

Do not store long-lived npm tokens. If publication is explicitly authorized before CI publication is verified, a maintainer can publish an inspected archive with an authenticated npm CLI and interactive verification, without claiming GitHub provenance.

## Compatibility declarations and build locks

`peerDependencies` describes supported host APIs. Development dependencies, `package-lock.json` and product locks identify exact build inputs. For a verified compatible API series, prefer a bounded peer range over enumerating every rc version. Check prerelease matching and exercise actual plugin loading and tool calls across the supported range; adjacent versions alone do not establish compatibility, and `*` is not a substitute for a boundary.

Reuse an existing npm archive when its declared range covers a kernel upgrade and compatibility checks pass. Published metadata is immutable, so correcting a narrow range requires a new plugin version.

For the 0.3.0 series, most plugins declare `>=0.3.0-rc.2 <0.3.1-0` in their DSH peers and, where present, `engines.dsh`. This includes later 0.3.0 release candidates and 0.3.0 final. It excludes 0.3.1 prereleases and later versions. Preserve each plugin’s actual lower bound. Check the published manifests against the target Runtime with `scripts/dsh030/check.test.mjs` and load the published plugins in the assembled product before updating the desktop pin.

Desktop-specific extensions are still built during assembly; their adaptation only qualifies that product build. Independently published plugins use npm artifacts without rebuilding their clients, rewriting peers or modifying bundles. Each package maintains its compatibility range through its own release workflow.

## Product assembly

`@eduwork/dsh-desktop-pet` is installed from its published npm version. `third_party/dsh/candidate-v0.3.0-rc.5/desktop-pet.json` records its version, source commit, integrity and tarball SHA-256; the adjacent `source-probe/package-lock.json` pins installation. The product keeps the shell's floating-window support but never overwrites this package from workspace source or rebuilds its settings client. Publish and verify the plugin before updating the product lock.


The desktop installs the npm plugins pinned in the [product manifest](../third_party/dsh/candidate-v0.3.0-rc.5/source-probe/package.json). Plugins remain independently maintained and can also be installed in compatible DSH clients. Per-package JSON locks under `third_party/dsh/candidate-v0.3.0-rc.5/` record versions, source commits, tarball SHA-256 and npm integrity; `source-probe/package.json` and `package-lock.json` pin installation. The retained `source-probe` directory name does not imply installing plugin source. The web app pool is registered as source only and is not in this product inventory yet; after npm publication and verification, update the component lock in the order described below.

Message editing is preinstalled as `@eduwork/dsh-message-edit` and initially enabled. Users can disable it through the native plugin manager; saved opt-outs survive upgrades and restarts.

Automatic approval is preinstalled as `@eduwork/dsh-auto-approval` and disabled by default. Enabling the bundle still requires a decision service and selection of its permission preset; assembly does not change existing conversations' permission choices. Desktop configuration accepts `auto-approval` options when its bundle is installed and `permission` presets from the base bundle. Editions may provide configuration while saved user settings retain precedence.

VeryMath is preinstalled as `@eduwork/dsh-verymath` and disabled by default. First enablement registers its 30 bundled official workflows; users can deselect individual entries in the VeryMath panel and save their selection. Disabling the plugin unloads its skills and tools. Complete upstream directories and resources remain inside the npm package, without copying skills into an always-on directory or automatically installing mathematical toolchains. Desktop configuration accepts installed `verymath` options and preserves the published package's selection behavior.

Annotations, side chat, remote access and decision use native DSH bundles, registered once when first provided by the product. The native plugin manager then owns activation. `optionalBundles` in `assembly.json` identifies these optional bundled packages, and the profile records which names have been provisioned. Prior manual installs retain their activation without duplicate registration; disabled bundles remain disabled after restart. A bundle the user installed from plugin management before the product shipped it would shadow the shipped copy, since DSH loads the profile's copy first; at startup such an install from the npm registry is removed from the profile (dependency, package link and lockfile entry) unless its version is newer than the shipped one or cannot be compared, keeping its activation and without going online; installs from a local path, Git, a tarball or under an alias stay. The source is what the pnpm lockfile resolved, so a development copy linked with `dsh plugin link` stays too. If installed files are missing, the profile uses the resolved version from the lockfile or an exact dependency pin for comparison. A range alone is left intact. A failed removal does not stop startup: an install whose link could not be removed keeps loading, and one whose link went while the lockfile could not be written loads from the product, its dependency and lockfile entries left for the next start to clear. Existing core bundle rules stay unchanged. The remote relay connection remains off until the user configures an endpoint and access method and enables it; the product does not connect to a public relay automatically. See the [relay deployment guide](../packages/dsh-remote-access/docs/DEPLOYMENT_EN.md).

Assembly validates the npm inputs before building product-owned extensions. Media templates, the PDF runtime, plugin clients and bundled skills come from published packages. Nothing under `packages/` overwrites them. `assembly.json` distinguishes `externalPackages` from `sourcePackages` and records package file hashes, checked after assembly and edition preparation. Missing packages, inconsistent locks or workspace links fail without a source fallback.

Top-level dependencies shared with the DSH Runtime must have identical versions and integrity. npm nests incompatible transitive versions beneath their consumers. Assembly checks this constraint so merging directories cannot silently change a plugin dependency. The complete plugin install lock is retained as `d/.eduwork-plugin-install-lock.json`, with its hash in the assembly receipt.

The sequence is: test source → publish npm → verify registry bytes → update component and npm locks → qualify the assembled product. Compatibility ranges remain separate from exact product locks; production assembly never selects `latest`. Local development still uses each package's development root. Editions reuse the public npm dependencies and may add extensions, configuration and skills, but cannot overwrite locked public packages.

The historical DSH 0.1.5 recipe keeps `config/assembly.eduwork.json` and its exact version/SRI/SHA-256 locks under `third_party/npm-015-rc1/`; it is not the current default desktop recipe. Editing package source cannot silently change a desktop build. Follow [the build guide](BUILD.md): publish, verify the registry, update locks, then build the product. A development workspace link is not release evidence.

Component locks record each npm version, source commit and content hashes. Verify the actual registry archive before updating a lock. Development workspace links are not distribution inputs.

## Source licenses and published archives

Mulan PSL v2 is the project's primary license. Migrated source manifests use `MulanPSL-2.0 AND MIT` for new contributions and historical MIT portions; the literature plugin retains MIT. Ship `LICENSE`, `LICENSE-MIT`, and `LICENSING.md` together, preserving separate dependency and artwork notices.

This migration does not overwrite old npm versions or alter licenses/hashes in published dependency locks. The source version number does not authorize republishing an existing version. Use a new version for the next npm publication, verify license files in the archive, then update product locks.
