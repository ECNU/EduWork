# 变更记录 / Changelog

## 0.1.0 — Unreleased

- 首个 EduWork 版本，基于 civilization-os/dsh-drawio 0.4.6：保留离线画板和 `diagram_inspect`、`diagram_edit`、`diagram_write`（原 `drawio_*`）。
- 修正 `diagram_edit` 的 `update` 不改连线的 `source`、`target`：参数里有这两项，原来不报错也不生效。
- 新增 `diagram_check`：按 draw.io 实际画出的样子检查重叠、文字和连线，并按用途（幻灯片、Word 文档、论文单栏或双栏）检查字号；能看图的模型附带预览图。
- 新增 `diagram_export`：由 Agent 把 PNG、SVG、PDF 导出到工作区，写入遵守会话的权限模式。
- `diagram_write`、`diagram_edit` 写入前给没有自己折点的正交连线自动走线（draw.io 自带的 libavoid），图形不动，也不从端点图形有文字的一边出入；画板里拖动图形时这些连线跟着重新走线。
- 随包的 draw.io 31.4.5 在构建时从官方 draw.war 按哈希取出，不进 Git。

- First EduWork release, based on civilization-os/dsh-drawio 0.4.6: keeps the offline canvas and `diagram_inspect`, `diagram_edit` and `diagram_write` (formerly `drawio_*`).
- `diagram_edit`'s `update` now changes an edge's `source` and `target`; the parameters offered them, but they were silently ignored.
- New `diagram_check`: checks overlaps, text and lines as draw.io draws them, and font sizes for the figure's purpose (slides, Word documents, single- or double-column papers); a model that takes images also gets a preview.
- New `diagram_export`: the Agent exports PNG, SVG and PDF into the workspace; writes follow the session's permission mode.
- `diagram_write` and `diagram_edit` route orthogonal edges without bends of their own around the other shapes before writing (draw.io's libavoid), without moving shapes or attaching to the side an end's text is on; the canvas keeps routing them when shapes are dragged.
- The bundled draw.io 31.4.5 is extracted by hash from the official draw.war at build time and not kept in Git.
