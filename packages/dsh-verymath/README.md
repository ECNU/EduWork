# 数学科研

[English](README_EN.md)

EduWork 的可选 VeryMath 插件：官方 Skills 提供数学工作流程，原生插件提供技能选择、环境检查、术语库管理和论文依赖图。收录九个工作方向及原有 MathTool，共 30 个顶层技能；子技能、脚本、参考资料与模板保留官方目录结构。

## 启用与选择技能

在已装配本包的发行版里，打开「插件 → EduWork 扩展」，启用默认关闭的「数学科研」。左侧出现 VeryMath 面板，进入其「技能」页签，勾选需要加载的工作流程。选中的内容通过 DSH 注册到通用「技能」列表；取消勾选会移除相应注册，选择保存到宿主配置，重启后保留。关闭整个插件会卸载全部技能和工具。

首次启用默认选中随包的 30 项工作流程，可以逐项取消。是否预装由发行版决定，较早的客户端可能不包含本包。源码试用见[构建指南](DEVELOPMENT.md)。不具备可写设置接口的宿主只显示列表，可在插件配置中设置 `disabledSkills`。

## 能做什么

| 工作方向 | 官方来源 |
| --- | --- |
| 论文精读、结构提取与 OCR 后审校 | [AI4Math-Paper-Reading](https://github.com/VeryMath/AI4Math-Paper-Reading) |
| 数学问题探索与证明思路分析 | [AI4Math-Auto-Research](https://github.com/VeryMath/AI4Math-Auto-Research) |
| 优化建模与求解 | [AI4Math-Optimization](https://github.com/VeryMath/AI4Math-Optimization) |
| 数学计算与代码复现 | [AI4Math-Computational-Mathematics](https://github.com/VeryMath/AI4Math-Computational-Mathematics) |
| Lean 环境与形式化证明 | [AI4Math-Lean-Agents](https://github.com/VeryMath/AI4Math-Lean-Agents) |
| SageMath 精确计算与参考查询 | [AI4Math-Sagemath-skill](https://github.com/VeryMath/AI4Math-Sagemath-skill) |
| 数学搜索与程序改进 | [AI4Math-Evolving](https://github.com/VeryMath/AI4Math-Evolving) |
| 论文写作与 Beamer 课件 | [AI4Math-Writing](https://github.com/VeryMath/AI4Math-Writing) |
| 长期数学研究与协作 | [co-mathematician](https://github.com/VeryMath/co-mathematician) |
| 双语术语库与 MATLAB 接入 | [AI4Math-MathTool](https://github.com/VeryMath/AI4Math-MathTool) |

技能中的相对资源从各自官方目录加载，嵌套模块不会重复列成全局技能。插件提供 14 个辅助工具；Skills 也可以按官方说明调用本机环境，不要求每个步骤都改写成插件工具。

## 原生面板

- **环境**：探测工具链，提供缺失项说明和修复指引，不自动安装或执行修复命令。
- **术语库**：查询、新增、编辑和删除；保留多条例句，支持清空可选字段。修改后写入同目录 `修改记录.md`；JSON 已保存但记录失败时会单独提示。与官方 Flask 页面不同，面板不自动覆盖 Excel，需要时运行随包官方 `glossary_export.py`。官方 Flask 工具本身仍完整保留。
- **论文图**：选择同一篇论文的一个或多个结构批次，合并校验后显示可交互依赖图、节点详情、外部引用和复现顺序。
- **技能**：按需选择官方工作流程；这个选择控制技能注册，不单独卸载插件的辅助工具。

面板显式选择已打开的工作区；多工作区时不会猜测目标目录。对话工具继续使用会话的工作区与宿主文件权限。

## 先试两句

```text
从 source.csv 构建一份中英数学术语表，输出 glossary/glossary.json；然后查「同调」对应的英文。
```

```text
读取论文全文，分批提取定义、引理和定理，生成结构 JSON；合并批次后展示主定理的依赖关系，并标明原文位置。
```

输入样例、既有能力示例见[能力示例](docs/capability-examples.md)。外部程序是否可用取决于本机环境。

## 能力与来源边界

Python、SageMath、TeX Live、Lean/elan、MATLAB 和 Co-Math CLI 不随包安装。Python 按插件配置、`DSH_OFFICE_PYTHON`、PATH 与常见环境目录解析；面板和工具共用解析结果。Sage 参考资料随技能保留，执行 Sage 仍需要用户准备环境。MATLAB 需要自备许可及对应 MCP 服务。

论文图只校验结构和依赖，不判断数学证明是否正确。Lean 补丁检查会报告已删除或改名的声明，但词法检查不能代替 Lean 编译或数学审查。

官方文件按 [UPSTREAM.json](UPSTREAM.json) 中的固定提交收录，逐文件记录哈希；唯一正文外补丁是已标明的 Lean 声明删除检查。许可证按组件保留，包含 MIT、GPL-3.0 及 Sage 文档的 CC BY-SA 3.0，不统一改成木兰许可。详见[许可说明](LICENSING.md)与[来源声明](NOTICE.md)。
