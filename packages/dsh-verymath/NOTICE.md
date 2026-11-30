# 来源与修改声明

本包接入 VeryMath 官方 Skills。`skills/<仓库名>/` 内保留选定根目录及所有配套文件，包含嵌套技能、测试、脚本、示例和参考资料；不扁平化、不把官方流程改写成插件专用教程。

固定提交、收录根目录、逐文件大小、Git blob 与 SHA-256 见 [UPSTREAM.json](UPSTREAM.json)。[SKILLS.json](SKILLS.json) 只声明哪些顶层入口注册为 DSH 技能，不修改其正文。上游材料中的宿主名称、命令和相对路径保留原文；特定外部工具仍需按官方要求安装。

## 上游内容

收录 VeryMath 的 AI4Math-MathTool、AI4Math-Paper-Reading、AI4Math-Auto-Research、AI4Math-Optimization、AI4Math-Computational-Mathematics、AI4Math-Lean-Agents、AI4Math-Sagemath-skill、AI4Math-Evolving、AI4Math-Writing、co-mathematician。各根目录保留该仓库许可证；权利人以原文为准。包括 VeryMath 及其贡献者、Co-Math 的 Conan Xu 和 SageMath 文档作者，不转移至 EduWork。

## 唯一记录的上游补丁

`AI4Math-Lean-Agents/skills/lean-runtime/scripts/validate_patch.py`：原先未将旧声明被删除/改名视为 statement change；现将缺失声明和声明头改变一起报告。见 [补丁](patches/lean-deleted-declaration.patch)与 [PR 评论](https://github.com/ECNU/EduWork/pull/301#issuecomment-7284180260)。原始哈希与修改后哈希同时保留，不能据此宣称该脚本实现完整的 Lean 语义证明检查。

两处 `.npmignore` 是新增的 EduWork 打包元数据，仅用于让 npm 保留官方 `.gitignore`；没有修改对应官方文件。位置见 `UPSTREAM.json` 的 `packagingOverlays`。

## EduWork 原生实现

技能注册及选择、环境检测面板、术语库 HTTP/对话工具、论文依赖图和宿主配置持久化是本项目集成代码。术语库仍使用官方 JSON 数据约定，面板并非 Flask 服务的逐字移植；Excel 导出需显式执行官方脚本，界面会提示。论文图合并批次后进行结构校验，不做数学正确性判断。许可映射见 [LICENSING.md](LICENSING.md)。
