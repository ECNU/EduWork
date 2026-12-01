# Mathematics research

[中文](README.md)

An optional VeryMath plugin for EduWork. Official Skills supply mathematical workflows; the native plugin supplies skill selection, environment checks, glossary management and interactive paper dependency graphs. It includes 30 top-level skills across the nine requested workflow families plus MathTool, preserving nested skills, scripts, references and templates in their original layouts.

## Enable and select

In a distribution that includes this package, enable the default-off **Mathematics research** entry under **Plugins → EduWork extensions**. Open VeryMath in the sidebar and select workflows in its **Skills** tab. Selected entries register with DSH's general Skills system. Deselection removes registration, choices persist across restarts, and disabling the plugin unloads its skills and tools.

All 30 bundled workflows are selected on first enablement; you can deselect them individually. Distributions decide whether to preinstall the package, and earlier clients may not include it. See [development](DEVELOPMENT.md) for source testing. Hosts without writable settings show a read-only list; `disabledSkills` can be configured explicitly.

## Included workflows

- Paper reading, structured extraction and post-OCR review: AI4Math-Paper-Reading.
- Problem exploration and proof planning: AI4Math-Auto-Research.
- Optimization modeling and solving: AI4Math-Optimization.
- Computation and reproducibility: AI4Math-Computational-Mathematics.
- Lean setup and formal proofs: AI4Math-Lean-Agents.
- SageMath exact computation and reference search: AI4Math-Sagemath-skill.
- Mathematical search and program evolution: AI4Math-Evolving.
- Paper writing and Beamer: AI4Math-Writing.
- Long-term research and collaboration: co-mathematician.
- Bilingual glossaries and MATLAB: AI4Math-MathTool.

All repositories are under [VeryMath](https://github.com/VeryMath); exact commits and paths are in [UPSTREAM.json](UPSTREAM.json). Relative resources resolve from each official skill directory. Nested modules are preserved without duplicate global registrations. The plugin supplies 14 helper tools, while workflows may also use local programs as documented upstream.

## Native panel

- **Environment** checks tools and offers setup guidance; it does not install software or execute repairs automatically.
- **Glossary** supports search, create, edit and delete, preserving all examples and allowing optional fields to be cleared. Changes append to the sibling `修改记录.md`; journal failure is reported separately from JSON persistence. Unlike the official Flask UI, this panel does not overwrite Excel automatically: use the included official `glossary_export.py` when needed. The official Flask files remain intact.
- **Paper graph** merges selected batches from the same paper, validates combined dependencies, and shows node details, external references and reproduction order.
- **Skills** selects registered workflows; it does not individually disable the plugin's helper tools.

The panel uses an explicitly selected registered workspace. Chat tools continue to use the session workspace and host file permissions.

## Try it

Ask to build `glossary/glossary.json` from `source.csv`, then query a term. Or ask to read a paper, extract definitions and theorems in batches, merge them and show the main theorem's dependencies with source locations. See [capability examples](docs/capability-examples.md) for inputs and existing examples.

## Boundaries

Python, SageMath, TeX Live, Lean/elan, MATLAB and the Co-Math CLI are not installed by this package. Python resolution uses plugin configuration, `DSH_OFFICE_PYTHON`, PATH and common environment locations consistently across the panel and tools. Sage reference data is included, but Sage execution still requires a local environment. MATLAB requires its own license and MCP service.

Graph validation checks structure, not mathematical correctness. The Lean patch guard now reports removed or renamed declarations, but lexical checks do not replace compilation or mathematical review.

Official resources are pinned and hashed, with one documented Lean deletion-check patch. Component licenses are preserved, including MIT, GPL-3.0 and CC BY-SA 3.0 for Sage documentation; they are not relicensed as MulanPSL. See [licensing](LICENSING.md) and [attribution](NOTICE.md).
