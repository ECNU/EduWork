# Live interpretation captions proposal

> Note: this proposal and its reference implementation were written with the assistance of EduWork (DeepSeek Harness).

[简体中文](README.md) | **English**

Status: draft. Not implemented in the public edition yet; a working standalone reference implementation exists for Windows.

## Goal

Add a live-captions capability to EduWork: listen to audio played on this machine or to the microphone, recognise it locally, translate locally, and show an always-on-top caption bar. Target scenarios are online courses, meetings, lectures and live streams. Audio never leaves the machine. Captions only, no speech output.

## Why a separate plugin

- The capture pipeline is always-on and lives outside the session and file lifecycle;
- Captions need their own always-on-top window, draggable and movable to a second display;
- Models and runtime are roughly 3.6 GB, too large for the repository or an npm package;
- Disabled by default; models are downloaded or located on first enable.

## Reference implementation

A standalone Windows app (Python + Tkinter, with PyInstaller packaging and installer scripts): WASAPI loopback or microphone capture, Silero VAD segmentation, SenseVoice int8 multilingual recognition (zh/en/ja/ko/yue, optional streaming zh/en Zipformer), Hy-MT3-1.8B Q8_0 translation through llama.cpp (CUDA optional, 102 languages), an always-on-top caption bar with transparency/font/colour controls, a full-screen second-display projection, and per-session txt + srt records. End-to-end latency 0.3-1.8 s on a Ryzen 7 4800H + GTX 1650 4 GB machine.

## Suggested integration

1. New plugin `dsh-plugins/live-caption`, disabled by default, with an entry on the left side;
2. Run capture and inference in a sidecar process and talk to it over a local pipe or HTTP, so a crash cannot take down the main app;
3. Model management page: list recognition/translation models and runtime, show size and source, verify sha256 after download, allow pointing at existing directories;
4. Caption window: transparent, always-on-top Electron window with original/translation/bilingual and opacity/font settings;
5. Commands and settings: start/stop, input device, source and target language, recognition engine; kill the sidecar on exit;
6. If #146 (voice input) lands first, share the SenseVoice model and unpacking flow.

## Data and privacy

Audio is processed on this machine and never sent to a model service. No network access is needed after models are installed. Records are written only to a directory the user chooses. Settings store device names, languages, model paths and window position only.

## Boundaries

Windows x64 first (WASAPI loopback and the always-on-top window are Windows-specific); single audio path; recognition zh/en/ja/ko/yue; translation 102 languages; caption-level latency 0.3-1.8 s rather than telephone-level 500 ms; model licences: Hy-MT3 Apache-2.0, SenseVoice FunASR Model License v1.1 (attribution), Silero VAD MIT, llama.cpp MIT.

## Acceptance criteria

1. Devices, languages and engine can be selected and persist across restarts;
2. Captions appear within 1 s of start; continuous speech is segmented without dropouts; stopping releases the audio device;
3. Missing models or runtime produce actionable guidance instead of a crash;
4. Installed models keep working offline;
5. Closing the app, disabling the plugin or a crash terminates the sidecar and llama-server;
6. Busy or unplugged devices produce a notice and recover after reselection;
7. The caption bar can be dragged, pinned, restyled and moved to a second display.

## Risks

Package size and memory; interactions with #119 (bundled Node/Python runtime); shared models with #146; cross-platform differences; ongoing maintenance of third-party notices.

## References

- Reference implementation: a standalone Windows app, BH4GKQ (Python + Tkinter); code can be shared after review or in a separate repository
- Related: #127 (DSH plugin call), #146 (voice input proposal)