# Usage

## Runtime requirements

Use Node.js 24.18+ and a [compatible DSH host](RC1_COMPATIBILITY.md). Studio pins an exact version of Artifact Services in its package manifest. Verify both versions are available before installing from npm.

For a source build, run the following in `EduWork/packages/dsh-knowledge-studio`.

```sh
npm ci
npm run build
npm run pack:release
```

Copy the two archives listed in `dist/packages/packages.json` into the target Profile project. Replace the placeholders with their filenames without the `.tgz` suffix and install both together.

```sh
npm install "./<artifact-services-archive>.tgz" "./<studio-archive>.tgz"
```

Choose versions compatible with the host. Do not bypass peer dependency checks with `--force` or `--legacy-peer-deps`.

After installing into a Profile project, add `@eduwork/dsh-knowledge-studio` to its existing `dsh.profile.bundles` list without replacing other entries. The bundle patch registers `@eduwork/dsh-artifact-services/dsh` and Studio. Restart the host. A custom assembly that registers these services itself must not also activate a second Studio bundle.

For an existing Web Profile using the standard base and web bundles, the relevant `package.json` fragment is:

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@eduwork/dsh-knowledge-studio"
      ]
    }
  }
}
```

Merge only the Studio entry into the actual Profile; preserve its dependencies, existing bundles and other configuration. This fragment is not a replacement manifest or a desktop installation command. For a disposable development Web host, use `npm run dev:web` in the source checkout after preparing its dependencies.

## Office

Provision Python and the shared package's requirements explicitly:

```sh
python -m venv .venv
.venv/bin/python -m pip install -r packages/artifact-services/python/requirements.txt
export DSH_OFFICE_PYTHON="$PWD/.venv/bin/python"
```

On PowerShell:

```powershell
python -m venv .venv
& .venv/Scripts/python.exe -m pip install -r packages/artifact-services/python/requirements.txt
$env:DSH_OFFICE_PYTHON = (Resolve-Path .venv/Scripts/python.exe).Path
```

For an npm installation, the requirements file is under `node_modules/@eduwork/dsh-artifact-services/python/requirements.txt`. Production generation uses this package's bundled Python source. Optional presentation branding is supplied via `DSH_OFFICE_BRAND_ASSETS`; no school assets are required.

## Browser, speech and BGM

Independent PDF/video rendering prepares Remotion's Chromium if needed. Studio capability discovery is read-only; provision the media environment before expecting its media actions to become available. For a pre-provisioned or offline deployment, set **both** `DSH_MEDIA_NODE_ENV` (absolute directory containing package.json and node_modules) and `DSH_MEDIA_BROWSER` (absolute Chromium executable path). The environment must contain the pinned Remotion 4.0.520 modules, mediabunny 1.55.5 and React/React DOM 18.3.1. With explicit configuration the service never falls back to downloading a browser. Video posters use FFmpeg from the selected media dependency owner without preparing a browser.

Windows System.Speech supplies the included local adapter. Voices depend on installed OS voices; other platforms require an extension provider for narrated media. Unavailable providers remain unavailable instead of silently changing the requested voice. Videos can omit narration and BGM. Six 192 kbps MP3 loops are included, with scores, master hashes and individual license metadata; dialogue and Studio read the same catalog. They may be extended through the shared registry. This is a licensed project asset library, not a claim that AI-generated music has no copyright.

## Workspace flow

Enter an existing workspace conversation in DSH, expand the official right sidebar, and select **Studio** on its **Start** page. If another file tab is active, use **New tab** to return to Start. Use the host’s **Fullscreen / Exit fullscreen** controls for reading. Studio has no separate expand-reading button or portal. Blank conversations and global panels follow the official host’s navigation; a missing blank-session entry is not an installation error. Choose a source scope, output type and parameters. Reports, slides and tables produce editable files; sources and scripts are secondary, collapsible details. Quizzes and flashcards save interaction state.

An artifact's collapsed revision history identifies saved versions and distinguishes successful intermediate versions from failed, cancelled or interrupted attempts. When the latest revision fails and the task keeps an earlier usable result, a visible notice identifies the displayed version. The current result remains previewable and downloadable; earlier revision files and records are retained.

The artifact toolbar provides a **下载…** (Download) menu with names describing the contents, rather than treating every download as another format of the same result:

| Result | Downloads |
| --- | --- |
| Audio | WAV audio, Markdown transcript, and SRT/WebVTT subtitles when generated |
| Video | MP4 video, Markdown scenes and narration, and SRT/WebVTT subtitles when generated |
| Report | DOCX, PDF, and Markdown report text |
| Slides | PPTX, PDF, HTML preview, and Markdown outline and speaker notes |
| Table | XLSX and CSV |
| Mindmap | PNG/SVG diagram and Markdown outline |
| Quiz / flashcards | Markdown and printable PDF, including answers / both card sides |

Audio/video Markdown contains editable text, not playable media. Subtitle downloads contain narration text with segment timings; they do not contain sound or video. Generic audio/video PDFs and JSON artifact metadata are omitted from the ordinary download menu. Existing export APIs and previously saved files remain available for integrations.

### Sources and citations

Opening Studio does not scan the whole workspace or start a model task. At generation time, Studio reads supported files through the host and selects relevant passages within its size and file-count limits. If you set `pathPrefix`, use a workspace-relative input file or directory. When the selected path has no readable material, check the path and file contents before retrying. A generated artifact may cover only part of the selected material.

Text citations refer to line numbers. PDF citations count pages from the beginning of the file, so the numbers may differ from those printed in the document. For a mind map, click a node to see its explanation and sources, or switch to **文字大纲** to read them inline. **仅看标题** gives a compact view.

Opening an artifact citation renders its saved source excerpt as Markdown, including headings, lists, tables and code. The source path, location and original-file action remain available, and excerpts that cannot be checked against the original remain available as saved snapshots. This also applies to older artifacts with no verifiable file reference. Raw HTML is skipped, unsafe links are filtered, and source images are shown as text placeholders without automatically requesting external images.

Studio selects excerpts locally and sends relevant passages to the configured model for generation. Host permissions and provider policies apply.

## Configuration ownership

Studio uses the host’s model configuration. The public plugin requires no institution login or private endpoint. Preserve existing settings namespaces and artifact paths during [upgrades](MIGRATION.md).

Shared configuration supports `skills:false` when the host manages the same packaged skills, `bgmRoot` for an integrity-checked catalog, `transcription.local` for host-provisioned whisper.cpp, and `images.enabled:true` for explicitly enabled image-provider tools. Image tools are not an infographic Studio. Load `@eduwork/dsh-artifact-services/dsh` only once; the Studio bundle already includes it. Credentials and provider URLs belong in host configuration or a thin extension, never in the public package or browser payload.

For local ASR configuration and provider registration, see the [shared transcription guide](https://github.com/ecnu/EduWork/blob/main/packages/dsh-knowledge-studio/packages/artifact-services/docs/TRANSCRIPTION.md). TTS consumes text and emits WAV; ASR consumes an audio file and emits text. Microphone capture and realtime transcription are outside this release.
