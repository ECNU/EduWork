<p align="center">
  <img src="assets/eduwork/icon-red.svg" width="72" height="72" alt="EduWork red logo">
</p>

<h1 align="center">EduWork</h1>

<p align="center"><strong>An education distribution built on DSH.</strong><br><sub>Institution access · Create from your materials · Plugins & skills</sub></p>

<div align="center">

[![License: MulanPSL-2.0](https://img.shields.io/badge/license-MulanPSL--2.0-3DA66B?style=flat-square)](LICENSE) [![DSH: 0.3.0-rc.5](https://img.shields.io/badge/DSH-0.3.0--rc.5-4169e1?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.5) [![Platform: Windows x64 / macOS arm64 / x64](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%20%2F%20x64-9f2636?style=flat-square)](#installation-and-use)

[简体中文](README.md) | **English**

[Website](https://ecnu.github.io/EduWork/?lang=en) · [Bundled plugins](#bundled-plugins) · [Installation & use](#installation-and-use) · [Data & privacy](#data-and-privacy) · [Documentation](#documentation) · [Citation](#citation) · [Roadmap discussion](https://github.com/ECNU/EduWork/issues/95)

</div>

EduWork builds on [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), combining plugins, skills and a desktop environment for teaching, research and office work. Chat, create and learn with local materials, using your own model service or a compatible school or organization account.

**The public edition disables DSH's extra session-log uploads, product interaction and device analytics, plugin inventory reports, and official session-feedback uploads.** Normal model and tool calls still send task data to the services you choose. See [data and privacy](#data-and-privacy).

![EduWork workspace: conversations, materials and artifact previews](docs/images/workspace.png)

## From DSH to institution editions

DSH provides the agent runtime and plugin system. EduWork reuses its conversations, tools, browser and file capabilities and maintains a shared distribution for education. Institutions connect their own models, services and branding through configuration and plugins. [EduWork@ECNU](https://github.com/ECNU/EduWork-ECNU) is one example.

## Bundled plugins

These plugins ship with the public desktop edition. Under **Plugins → EduWork extensions** in the sidebar, you can turn annotations, side chat, literature search, mail, remote access and external agents on or off without losing their settings or data. Select a plugin below for instructions.

<a id="knowledge-studio"></a>

<!-- BEGIN GENERATED PLUGINS -->
| Plugin | What it does |
| --- | --- |
| [Identity & model access](packages/dsh-oidc/README_EN.md) | Sign in to a compatible gateway through your browser, discover models and renew tokens. Supports LiteLLM OAuth and experimental oidc-llm integration. |
| [Knowledge Studio](packages/dsh-knowledge-studio/README_EN.md) | Turn materials into reports, presentations, mind maps, quizzes and flashcards, with companion artifact services for Office previews and media creation shared with conversations. |
| [Response annotations](packages/dsh-annotation/README_EN.md) | Comment on selected passages, keep numbered references and send multiple annotations together using DSH’s composer and drafts. |
| [Side chat](packages/dsh-side-chat/README_EN.md) | Ask follow-up questions from a message or selection with a snapshot of the source history. Side chats run separately, archive on close and optionally integrate with annotations. |
| [Decision tools](packages/dsh-decision/README_EN.md) | Classify, estimate condition probabilities and score against rubrics through a SystemOne service, with a companion skill. Configure the endpoint, model and authentication before enabling it. |
| [Diagrams (draw.io)](packages/dsh-diagram/README_EN.md) | Edit .drawio files offline in the sidebar and ask the agent to check layouts or export PNG, SVG or PDF files. Disabled by default. Enable it in Plugins. |
| [VeryMath research](packages/dsh-verymath/README_EN.md) | Select official mathematics workflows, check environments, manage a glossary and explore paper dependency graphs. Disabled by default; enable it in Plugins and choose individual skills. |
| [Literature search](packages/dsh-literature/README_EN.md) | Search DBLP and arXiv, retrieve BibTeX and available full text, and bring research sources into your next task. |
| [Local memory](packages/dsh-memory/README_EN.md) | Manage local memory and search past conversations so new tasks can pick up existing context. Memories are managed on your machine. |
| [Mail assistant](packages/dsh-mail/README_EN.md) | Search mail over IMAP and send via SMTP with authorization. Turn on new-mail reminders to see the sender, subject and a short excerpt without marking messages as read. |
| [Calendar & schedule](dsh-plugins/calendar/README_EN.md) | Plan events, recurrences and reminders in month or week view, or add an event in chat. Import, export or subscribe to ICS calendars. Connecting an institutional calendar adds teaching weeks and an academic-year overview. |
| [Desktop pet](packages/dsh-desktop-pet/README_EN.md) | Choose a companion in Settings to see task updates and plugin notifications on your desktop. To show new mail, also enable reminders in the mail assistant. |
| [External agents](packages/dsh-external-agents/README_EN.md) | Connect local Codex, Cursor or other ACP agents and delegate tasks from a conversation. Disabled by default; enable it and configure connections from the Plugins page. |
| [Remote access](packages/dsh-remote-access/README_EN.md) | Pair a phone or another computer to continue a desktop conversation and handle approvals in its browser. Configure and test a relay first; institutional editions can provide a relay and account sign-in. |
| [Message editing](packages/dsh-message-edit/README_EN.md) | Edit a sent message and continue from that turn, keeping the original conversation in the archive. Initially enabled; disable it in Plugins. |
| [Automatic approval](packages/dsh-auto-approval/README_EN.md) | Review command and file-tool escalation requests and the browser's and calendar's confirmations under a dedicated permission preset, asking you when uncertain. Disabled by default; requires a decision service and permission preset. |
<!-- END GENERATED PLUGINS -->

Plugins are also maintained as independent npm packages for compatible DSH applications. Configure external models, mailboxes and media services as needed; the public edition does not include model credits or private credentials.

### Bundled skills

Skills guide tasks using plugins and tools. Built-in guidance covers documents, presentations, spreadsheets, PDFs, images, speech, video, Studio, browsing and skill creation. Enable or disable skills in settings, or import your own. Conversations and Studio share creation capabilities; images and cloud speech need configured services. [User guide](docs/USER_GUIDE.md) · [Media setup](docs/MEDIA.md)

## Installation and use

Desktop packages support **Windows x64** and **macOS 15+ on Apple Silicon (arm64) and Intel (x64)**. Each user runs EduWork on their own computer; ordinary local use needs no additional EduWork server.

### 1. Get the client

Download the appropriate desktop package from the [latest stable release](https://github.com/ECNU/EduWork/releases/latest):

- **Windows**: download `setup.zip`, extract it, run the installer and choose a new writable directory. Alternatively, extract the complete Electron ZIP and run `EduWork-Electron.exe`, keeping all accompanying resources.
- **macOS**: choose the arm64 or x64 DMG for your processor and drag the app into Applications. A matching ZIP is also available. See the [macOS guide](docs/MACOS.md) for first-launch security prompts.

- **Linux x86_64** — Download the AppImage and matching `.sha256` file from [Releases](https://github.com/ECNU/EduWork/releases). Run `sha256sum -c <checksum-file>`, then `chmod +x <AppImage-file>` and launch it. See [Linux requirements](docs/BUILD.md#linux-x64-appimage). Under Settings → About, check for updates, confirm the download and restart when ready. If the app directs you to GitHub, download and verify the new file manually, then quit the old version before running it. Conversations and settings stay in your user directory.

The Source code downloads are source archives, not desktop installers. See the [build guide](docs/BUILD.md) to run from source.

### 2. Connect a model

| Your service | How to start |
| --- | --- |
| Personal model API | Open **Settings → Models** and enter your API key, endpoint and model. |
| LiteLLM gateway account | Open **Settings → Open configuration file**, add your organization using `examples/litellm.jsonc`, then sign in through your browser. [Setup guide](packages/dsh-oidc/docs/gateway-auth/litellm-setup.en.md) |
| School or organization configuration | Merge the organization entry into `organizations` in the active `eduwork.jsonc`, save, fully quit and restart, then sign in. [Configuration examples](config/desktop/examples/README_EN.md) |

<a id="configuration-steps"></a>

Use the configuration file opened from settings; changing an example alone has no effect. Institution access, media services and update feeds live in `eduwork.jsonc`; personal API keys are managed in model settings. Put only public connection information and credential references in the configuration file, not passwords or login tokens.

### 3. Start working

Choose a local folder as your workspace, add a set of lecture notes and ask: **“Make a study guide from these notes and write five practice questions.”** Preview the result in Studio on the right. Select a passage in a reply to annotate it or ask a separate question in side chat. For web tasks, the agent can read a page, click or fill in a form in the conversation’s sidebar browser, subject to your approval settings.

A tour introduces the workspace on first launch. To reopen the offline quick start, choose **Application → User guide** (in the system menu bar on macOS).

Closing the window keeps the app in the tray by default; use the tray or application menu to quit fully. In **Settings → About**, check for updates, choose a channel and inspect component versions. Automatic checks run periodically and after waking or reconnecting. Replay the feature tour here when one is included. After migrating a portable Windows installation, this page also shows program and data locations and the workspace migration record. See the [Windows update guide](docs/UPDATES.md) and [macOS update guide](docs/MACOS_UPDATES.md).

<a id="school-and-enterprise-integration"></a>
<a id="open-enterprise-integration"></a>
<a id="sso-and-open-model-access"></a>
<a id="extend-internal-capabilities-through-plugins"></a>
<a id="extend-and-contribute"></a>

## Institution access and contribution

Configuration is enough to connect models; add plugins and skills for institution-specific services. Institutions can use native LiteLLM OAuth or explore the experimental oidc-llm open integration draft. The connected service manages accounts, model access and quotas.

[Identity plugin](packages/dsh-oidc/README_EN.md) · [Open integration initiative](packages/dsh-oidc/docs/open-integration.en.md) · [oidc-llm draft](packages/dsh-oidc/docs/gateway-auth/oidc-llm-draft.en.md) · [Edition boundaries](docs/EDITIONS.md)

Contribute code, plugins, skills, documentation or practical experience. [Contributing](CONTRIBUTING.md) · [Issues & feedback](https://github.com/ECNU/EduWork/issues) · [Roadmap discussion](https://github.com/ECNU/EduWork/issues/95) · [Suggest a skill](https://github.com/ECNU/EduWork/issues/126) · [Suggest a plugin](https://github.com/ECNU/EduWork/issues/127)

## Documentation

| Guide | Contents |
| --- | --- |
| [User guide](docs/USER_GUIDE.md) | Models, search, speech, files and troubleshooting. |
| [Configuration](docs/CONFIGURATION_EN.md) · [Examples](config/desktop/examples/README_EN.md) | Institution login, branding, media and update feeds. |
| [Plugin documentation](#bundled-plugins) · [Media setup](docs/MEDIA.md) | Plugin features, usage and service requirements. |
| [Versions and upgrades](docs/RELEASE.md) · [History import](docs/数据导入.md) | Release channels, upgrades and data migration. |
| [Configuration and skill updates](docs/CONTENT_UPDATES.md) | Update institution configuration and official skills independently. |
| [Build guide](docs/BUILD.md) · [macOS guide](docs/MACOS.md) | Source development, desktop assembly and platform support. |
| [Package maintenance](docs/PACKAGES_EN.md) · [Contributing](CONTRIBUTING.md) | Extension development and participation. |

## Data and privacy

Conversations, workspace references and memories are managed locally. The public distribution disables the following DSH reporting capabilities through its [distribution policy](dsh-host/distribution-policy.mjs). The policy applies at startup and on configuration reload, with no separate opt-out required:

| Reporting capability | Public edition policy |
| --- | --- |
| Extra session logs | Disables session-log uploads attached to native DeepSeek model requests. |
| Product interaction and device analytics | Disables official product behavior and device analytics reporting. |
| Plugin inventory | Disables reports of plugin package names and versions. |
| Official session feedback | Disables official feedback entry points and their session-context upload channel. |

**Normal service calls still use the network.** Remote models, search, mail, media and other online tools receive the data needed for the task. Model adapters may still send request identifiers used by the selected protocol; this policy does not change normal API requests or guarantee anonymity. The selected service's data policies apply. Review the behavior of any plugins you add or distribution changes you make.

**You decide whether to share diagnostic files.** Exporting a diagnostic ZIP or session log does not automatically submit it to maintainers. Session logs may contain conversations and tool results, so review them before sharing; see the [user guide](docs/USER_GUIDE.md#故障诊断). When moving to another computer, copy workspace files outside the client directory separately. Screenshots use demo materials.

## Citation

If you use EduWork in your research, you can cite it with the following BibTeX entry. To help others reproduce your work, please mention the version you used in your paper.

```bibtex
@misc{eduwork2026,
  author       = {{East China Normal University}},
  title        = {{EduWork}},
  year         = {2026},
  publisher    = {GitHub},
  journal      = {GitHub repository},
  howpublished = {\url{https://github.com/ECNU/EduWork}}
}
```

<a id="acknowledgments-and-license"></a>

## License

EduWork original contributions use [Mulan PSL v2](LICENSE); historical MIT code and exceptions are described in the [licensing scope](LICENSING.md). EduWork is built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Knowledge Studio’s source-based creation and learning interactions are inspired by NotebookLM. Third-party components retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).

## Star History

<a href="https://www.star-history.com/?repos=ECNU%2FEduWork&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=ECNU/EduWork&amp;type=date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=ECNU/EduWork&amp;type=date" />
    <img alt="EduWork GitHub star history" src="https://api.star-history.com/chart?repos=ECNU/EduWork&amp;type=date" />
  </picture>
</a>
