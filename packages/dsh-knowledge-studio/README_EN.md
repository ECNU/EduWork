# DSH Knowledge Studio

Requires Node.js 24.18+ and a [compatible DSH host](docs/RC1_COMPATIBILITY.md). No EduWork desktop bridge or institution account is required.

[简体中文](README.md)

A workspace-native knowledge and creation studio for DeepSeek Harness, with source-grounded documents, learning tools, audio, and video.

When you create a report, slide deck, table, mind map, quiz, flashcard set, audio overview or video overview, Studio reads source files directly from the selected workspace scope through the host. It uses your existing conversation and model configuration. Sidebar fullscreen preserves the conversation and draft. Quizzes and flashcards keep your progress.

Select a citation to read the excerpt saved at generation time. Locations refer to text lines or the page order in the PDF, which can differ from printed page numbers. Treat excerpts as historical snapshots when Studio cannot verify the original.

Open Studio from the official Sidebar Start page. The host manages tabs, collapse and fullscreen. Interactive controls inherit blue/red and light/dark themes; exported files retain their authored colors.

On DSH 0.2 desktop builds, saved Word documents, spreadsheets and presentations open in the official file viewer through **Open file preview**, using the same entry as conversation files. Studio retains generation, downloads, speaker notes, citations and artifact management; quizzes, flashcards, mind maps and media remain interactive. Older hosts retain the previous Office preview adapter. The official spreadsheet view primarily displays cell content; use Office or WPS for complex layout and embedded objects.

Office skills reuse the host's official processing workflows. Studio reports, tables and slides share official validation and conversion with conversations; PDF exports convert the actual saved Office files. See [Office workflows](https://github.com/ECNU/EduWork/blob/main/packages/dsh-knowledge-studio/packages/artifact-services/docs/OFFICE_PROCESSING_EN.md) for host dependencies and legacy-format support.

## Packages

- `@eduwork/dsh-knowledge-studio` reads workspace files, manages citations and artifacts, displays the Studio UI and saves learning progress.
- `@eduwork/dsh-artifact-services` supplies Office and preview tools, TTS/ASR, media services, conversation tools and generic skills. Other plugins can use this package independently of Studio or institution services.

Studio installs its matching shared-services package automatically. The plugin uses the Host’s existing model configuration; Office, speech and media operations additionally require the runtimes described below.

To install in an existing Web Profile, replace `<version>` with a published Studio version compatible with your host.

```sh
dsh plugin --profile web add "@eduwork/dsh-knowledge-studio@<version>"
```

After [building from source](docs/USAGE.md) and installing local archives, enable Studio in the target Profile. See [usage and Profile activation](docs/USAGE.md). The Studio bundle registers shared services. Avoid activating duplicate services or legacy Office plugins.

Completion and failure can use the host's [plugin notification protocol](https://github.com/ECNU/EduWork/blob/main/docs/PLUGIN_NOTIFICATIONS.md). This service is optional: Studio continues to work without it and owns its artifact status and navigation.

## Capabilities and runtime

Conversation tools and Studio use the same generation and actual-file preview services, with Studio adding source citations and learning interactions. Editable React video projects are a conversation tool capability, not a separate Studio editor. Editable DOCX/PPTX/XLSX use the shared Python engine; PDF, CSV, HTML and Markdown are additional export formats. Audio/video output includes WAV/MP4, optional narration, captions, BGM and video previews. Speech providers share one application interface; Windows System.Speech and macOS system say provide offline narration with installed voices. Other platforms need an extension provider.

Provision Python 3.12+ with `packages/artifact-services/python/requirements.txt` and set `DSH_OFFICE_PYTHON` to its absolute interpreter path. Chromium may be prepared on first independent rendering or explicitly supplied by the deployment. Studio capability discovery never downloads it. Managed media uses Remotion `4.0.520`, mediabunny `1.55.5` and React/React DOM `18.3.1`. Local ASR requires a separately provisioned whisper.cpp executable and model; neither is bundled. No generation request installs Python dependencies.

Opening Studio does not scan the entire workspace or call a model. During generation, Studio selects excerpts locally and sends them to your configured model. The provider’s charges and data policies apply.

Office support is structural, not a full Office replacement; it does not add macros, tracked changes or animation editing; formula recalculation uses the official LibreOffice Kit. Captions use measured speech segments, not word-level alignment. Render only trusted editable React projects.

[Architecture and extension APIs](docs/ARCHITECTURE.md) · [Development](docs/DEVELOPMENT.md) · [Migration](docs/MIGRATION.md) · [Changelog](CHANGELOG.md) · [Releasing](https://github.com/ecnu/EduWork/blob/main/packages/dsh-knowledge-studio/docs/RELEASING.md)

New original contributions use [Mulan PSL v2](LICENSE), with historical MIT grants preserved; see [LICENSING.md](LICENSING.md). Remotion, Chromium, PDF.js and other dependencies retain their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md) and [BGM provenance](https://github.com/ecnu/EduWork/blob/main/packages/dsh-knowledge-studio/packages/artifact-services/media/BGM-USAGE.md).

Platform support depends on provisioned speech, Office and media runtimes. See [platform requirements](https://github.com/ecnu/EduWork/blob/main/packages/dsh-knowledge-studio/packages/artifact-services/docs/PLATFORMS.md) for speech and native media dependencies.

Source, issues and PRs are maintained in [EduWork](https://github.com/ecnu/EduWork/tree/main/packages/dsh-knowledge-studio). Run development commands from `EduWork/packages/dsh-knowledge-studio`. npm installation remains independent. See [package publication](https://github.com/ecnu/EduWork/blob/main/docs/PACKAGES_EN.md).
