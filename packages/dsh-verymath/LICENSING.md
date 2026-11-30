# 许可范围 / Licensing

本包是多来源内容的集合，各组成部分保留自己的许可。`package.json` 指向本文件，不代表整包所有文件使用同一种许可证。

| 路径 | 许可与来源 |
| --- | --- |
| `src/`、`client/`、自有 `scripts/`、`test/` 及装配代码 | 本项目原创集成，MulanPSL-2.0，见 [LICENSE](LICENSE) |
| `skills/AI4Math-MathTool/`、`AI4Math-Paper-Reading/`、`AI4Math-Auto-Research/`、`AI4Math-Optimization/`、`AI4Math-Computational-Mathematics/`、`AI4Math-Lean-Agents/`、`AI4Math-Evolving/`、`AI4Math-Writing/`、`co-mathematician/` | 各官方仓库 MIT；原始权利人和许可文本保存在各仓库快照的 `LICENSE` 中 |
| `skills/AI4Math-Sagemath-skill/` | 官方仓库 GPL-3.0，完整文本见 [该目录 LICENSE](skills/AI4Math-Sagemath-skill/LICENSE)；包含可读 Python 脚本源码 |
| `skills/AI4Math-Sagemath-skill/sagemath-skill/references/api/` | SageMath 官方参考手册，CC BY-SA 3.0；保留原作者、来源与许可声明，见 [History and License](skills/AI4Math-Sagemath-skill/sagemath-skill/references/api/history_and_license/index.txt)、[参考手册首页](skills/AI4Math-Sagemath-skill/sagemath-skill/references/api/index.txt)及[许可条款](https://creativecommons.org/licenses/by-sa/3.0/) |

上表目录均位于 `skills/` 下。各仓库的根许可证、文件内声明和第三方署名继续适用；不要删除这些声明，也不要把 GPL 或 CC BY-SA 内容标为 MIT/木兰。固定版本、逐文件原始哈希和本地补丁记录见 [UPSTREAM.json](UPSTREAM.json)。MIT 原许可补充文本保留在 [LICENSE-MIT](LICENSE-MIT)。

官方资源原样收录，唯一记录的修改是 MIT 许可 Lean 检查脚本的声明删除校验，补丁在 `patches/`。Sage 文档已由上游从官方手册转换为文本，本项目不再改变内容。模板及示例内的原始署名随完整目录保留。

外部 Python、SageMath、TeX Live、Lean、MATLAB 与 Co-Math CLI 的程序安装不包含在此包内；本包包含的 Skill 脚本和参考材料不等同于这些程序的完整发行版。

This is a multi-component distribution. Original integration code uses MulanPSL-2.0; official MIT repositories retain their own grants and copyright holders. The complete SageMath skill snapshot retains GPL-3.0, while the included Sage reference documentation retains CC BY-SA 3.0 and its attribution. Per-file notices remain applicable. Source snapshots, hashes and the single Lean patch are recorded in `UPSTREAM.json`. Do not replace these component licenses with the integration license.
