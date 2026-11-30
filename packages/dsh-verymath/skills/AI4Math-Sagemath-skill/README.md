<h1 align="center">AI4Math · SageMath Skill</h1>

<p align="center">
Verified SageMath computation for mathematical agents: reference lookup, executable Python code, and reproducible results.
</p>

<p align="center">
  <a href="README.zh-CN.md">中文说明</a> ·
  <a href="#contributors">Contributors</a> ·
  <a href="#skill-package">Skill package</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#references">References</a> ·
  <a href="#security-model">Security model</a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.1.0-blue">
  <img alt="skills" src="https://img.shields.io/badge/skills-1-success">
  <img alt="license" src="https://img.shields.io/badge/license-GPL--3.0-green">
</p>

<p align="center">
  If this project helps your work, please consider giving the repository a Star ⭐
  <a href="https://github.com/VeryMath/AI4Math-Sagemath-skill"><img alt="GitHub stars" src="https://img.shields.io/github/stars/VeryMath/AI4Math-Sagemath-skill?style=social"></a>
</p>

## Overview

`sagemath-skill` helps mathematical agents use SageMath for verified computation. The agent searches the bundled SageMath reference first, writes SageMath code in ordinary Python form, executes the code locally, and reports results backed by real runtime output.

It is designed for exact computation in algebra, number theory, combinatorics, graph theory, polynomial rings, matrices, calculus, finite fields, elliptic curves, Galois groups, coding theory, cryptography, manifolds, modular forms, and related mathematical domains.

## Contributors

VeryMath / AI4Math project.

Contributions are welcome for examples, installation notes, reference indexing, and runner improvements.

## Skill package

OpenCode / Codex should install the repository's `sagemath-skill/` directory as the complete skill package.

Core capabilities:

- Search the bundled SageMath reference before writing code.
- Write SageMath code in Python form and avoid Sage REPL preparser-only syntax.
- Verify computations on macOS / Linux with `scripts/sagemath_runner.py`.
- Verify computations on Windows from inside WSL with `scripts/sagemath_runner_wsl.py`.
- Guide Miniconda and SageMath 10.9 installation when SageMath is missing.

## Installation

In OpenCode Desktop or Codex, ask:

```text
Please install the VeryMath SageMath Skill from this GitHub repository:

https://github.com/VeryMath/AI4Math-Sagemath-skill

The skill directory is sagemath-skill/. Please download the repository and install that directory as the complete skill.
```

If GitHub access is slow, download the archive first and ask the agent to install `sagemath-skill/` from the local path.

Windows users should install WSL first, then install and run SageMath inside WSL. Do not use Windows-native conda for SageMath.

## Quick start

After installation, try:

```text
Use sagemath-skill to compute the factorization, discriminant, Galois group, Galois group order, and splitting field degree of x^4 - 2 over QQ. Provide SageMath code, the real runtime output, and a mathematical explanation.
```

Graph theory smoke test:

```text
Use sagemath-skill to construct a small directed network, verify max-flow min-cut by both the maximum flow algorithm and exhaustive cut enumeration, and report the SageMath runtime output.
```

## References

`sagemath-skill/references/api/` contains the processed SageMath text reference. The agent uses `scripts/sage_ref_search.py` to locate relevant constructors, methods, and examples before writing code.

Useful entry points:

- `sagemath-skill/SKILL.md`
- `sagemath-skill/references/domain_index.md`
- `sagemath-skill/references/install_sagemath.md`
- `sagemath-skill/scripts/sage_ref_search.py`

## Security model

This skill may guide the agent to execute local commands for reference search, SageMath code execution, or environment installation. Installation, downloads, and conda environment creation should be confirmed by the user first.

On Windows, the intended path uses Linux conda inside WSL. The WSL runner refuses Windows conda exposed under `/mnt/c/...`. Mathematical results should come from runner output, not from language-model guessing.
