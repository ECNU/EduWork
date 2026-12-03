<h1 align="center">AI4Math · SageMath Skill</h1>

<p align="center">
面向数学 agent 的 SageMath 可核查计算：先查 reference，再写代码，再运行验证。
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="#contributors">Contributors</a> ·
  <a href="#skill-package">Skill package</a> ·
  <a href="#安装">安装</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#参考资料">参考资料</a> ·
  <a href="#安全模型">安全模型</a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.1.0-blue">
  <img alt="skills" src="https://img.shields.io/badge/skills-1-success">
  <img alt="license" src="https://img.shields.io/badge/license-GPL--3.0-green">
</p>

<p align="center">
  如果这个项目对你有帮助，欢迎为仓库点 Star ⭐
  <a href="https://github.com/VeryMath/AI4Math-Sagemath-skill"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/VeryMath/AI4Math-Sagemath-skill?style=social"></a>
</p>

## 中文说明

`sagemath-skill` 帮助 agent 使用 SageMath 做可核查的数学计算。agent 会先检索随包提供的 SageMath 参考文档，再编写 Python 形式的 SageMath 代码，并通过本地 runner 执行得到真实输出。

适合的问题包括代数、数论、组合数学、图论、多项式环、矩阵、微积分、有限域、椭圆曲线、Galois 群、编码理论、密码学、流形、模形式等需要精确计算的任务。

## Contributors

VeryMath / AI4Math project.

欢迎通过 issue 或 pull request 改进示例、安装流程、reference 索引和 runner。

## Skill package

OpenCode / Codex 安装时使用仓库中的 `sagemath-skill/` 目录作为完整 skill。

核心能力：

- 检索本地 SageMath reference，减少 API 幻觉。
- 生成 Python 形式的 SageMath 代码，避免依赖 Sage REPL preparser 写法。
- 在 macOS / Linux 上通过 `scripts/sagemath_runner.py` 验证计算。
- 在 Windows 上进入 WSL 后，通过 `scripts/sagemath_runner_wsl.py` 验证计算。
- 本机缺少 SageMath 时，引导安装 Miniconda 和 SageMath 10.9。

## 安装

在 OpenCode Desktop 或 Codex 中输入：

```text
请从下面的 GitHub 仓库安装 VeryMath SageMath Skill：

https://github.com/VeryMath/AI4Math-Sagemath-skill

skill 目录是仓库中的 sagemath-skill/。请自动下载仓库，并将这个目录作为完整 skill 安装。
```

如果访问 GitHub 较慢，也可以下载压缩包后让 agent 从本地路径安装 `sagemath-skill/`。

Windows 用户先安装 WSL，并在 WSL 中安装和运行 SageMath；不要使用 Windows 原生 conda 安装 SageMath。

## 快速开始

安装后可以直接问：

```text
请使用 sagemath-skill，计算 x^4 - 2 在 QQ 上的因式分解、判别式、Galois 群、Galois 群阶数，以及分裂域次数。请给出 SageMath 代码、真实运行结果和数学解释。
```

也可以测试图论计算：

```text
请使用 sagemath-skill，构造一个小型有向网络，分别用最大流算法和割集穷举验证最小割最大流定理，并给出 SageMath 运行结果。
```

## 参考资料

`sagemath-skill/references/api/` 中包含整理后的 SageMath 文本参考文档。agent 会使用 `scripts/sage_ref_search.py` 先检索相关构造器、方法和示例，再写代码运行。

常用入口：

- `sagemath-skill/SKILL.md`
- `sagemath-skill/references/domain_index.md`
- `sagemath-skill/references/install_sagemath.md`
- `sagemath-skill/scripts/sage_ref_search.py`

## 安全模型

这个 skill 会指导 agent 执行本地命令来检索文档、运行 SageMath 代码或安装环境。执行安装、下载、创建 conda 环境等操作前，应先让用户确认。

Windows 路线只使用 WSL 中的 Linux conda；WSL runner 会拒绝 `/mnt/c/...` 下暴露出来的 Windows conda。计算结果必须来自 runner 的真实输出，不能用纯语言模型猜测代替。
