# Diagrams (draw.io)

[中文](README.md)

EduWork's diagram plugin: open and edit `.drawio` files offline in the right sidebar, while the Agent reads, writes, checks and exports the same figure. Modified from [civilization-os/dsh-drawio](https://github.com/civilization-os/dsh-drawio) 0.4.6.

## Features

- **Offline canvas**: any `.drawio` file opened from the file workbench opens in the draw.io canvas, with no connection to diagrams.net. Changes the Agent makes load into the canvas within seconds when it has no unsaved edits; when a save finds the file changed, it overwrites nothing and shows the conflict, and the user chooses to keep their edits or load the new version. Switching to another tab and back keeps the canvas and its unsaved edits.
- **Agent tools**:
  - `diagram_inspect`: reads a figure as pages, nodes, edges and coordinates;
  - `diagram_edit`: adds, changes and removes nodes, edges and pages by id, in batches;
  - `diagram_write`: writes a complete draw.io XML document;
  - before these two tools write, orthogonal edges without bends of their own are routed around the other shapes; shapes never move;
  - `diagram_check`: checks one page as draw.io draws it: overlapping shapes, text that leaves its shape or covers something else, lines through shapes or text, lines lying on each other, shapes leaving their container, and whether the fonts are large enough for the figure's purpose; a model that takes images also gets a preview;
  - `diagram_export`: exports one page into the workspace as PNG (2× by default), SVG or PDF.
- **Sizes by purpose**: 16:9 slides, Word body text (160 mm text width), single-column (85 mm) and double-column (180 mm) papers. `diagram_check` scales the figure to the target width and checks its smallest font; the Skill gives each purpose's canvas size and font size.
- **Exports for Word and PowerPoint**: use PNG. draw.io's SVG keeps its text as HTML, which Word and similar applications cannot show; use PDF for LaTeX. PNG and SVG exports embed the source, so draw.io can open them for further editing.

Checks, exports, and writing or editing a page with edges (which routes them) run the bundled draw.io in a background browser; editing a page without edges and inspecting a diagram need none. With the `DSH_MEDIA_BROWSER` environment variable set, only the Chromium it names is used, and when it cannot start, the error says why instead of another browser being tried; without it, an installed Chrome, then Edge, then Playwright's own Chromium are tried. Text is drawn with this computer's fonts, and checks measure it as drawn; on Linux, install a Chinese font first (such as `fonts-noto-cjk`), or Chinese text is drawn as boxes.

## Installation

For the DSH 0.3.0-rc.4 web profile, install the plugin with the following command.

```sh
dsh plugin --profile web add @eduwork/dsh-diagram
```

If your EduWork distribution already includes the plugin, enable it in the plugin list. For source builds and checks, see the [public package guide](https://github.com/ECNU/EduWork/blob/main/docs/PACKAGES_EN.md).

## Origin and license

Apache-2.0. Modified from civilization-os/dsh-drawio 0.4.6; the changes are listed in [NOTICE](NOTICE). The bundled draw.io 31.4.5 is extracted by hash from the official draw.war at build time; its edge router, libavoid-js, is LGPL-2.1. Licenses and sources are described in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
