# SageMath Skill

`sagemath-skill` helps agents write verified SageMath-enabled Python code for exact symbolic and mathematical computation.

The skill bundles a text copy of the SageMath reference manual and a small lookup workflow:

- `SKILL.md`: the agent instructions and required workflow.
- `references/api/`: SageMath reference text files.
- `references/domain_index.md`: compact generated domain index.
- `references/reference_manifest.jsonl`: searchable metadata for reference files.
- `scripts/sage_ref_search.py`: full-text search and focused document inspection.
- `scripts/sagemath_runner.py`: macOS / Linux SageMath runtime probe and execution wrapper.
- `scripts/sagemath_runner_wsl.py`: Windows OpenCode Desktop runner for SageMath installed inside WSL.

## Basic Workflow

Search the bundled reference before writing SageMath code:

```bash
python3 scripts/sage_ref_search.py "multivariate polynomial ideal groebner basis quotient" --examples
```

Inspect a specific matched reference file:

```bash
python3 scripts/sage_ref_search.py --show references/api/polynomial_rings/rings/polynomial/multi_polynomial_ideal.txt --pattern groebner
```

Run verified SageMath-enabled Python on macOS or Linux:

```bash
python3 scripts/sagemath_runner.py /path/to/script.py
```

Run verified SageMath-enabled Python on Windows OpenCode Desktop from inside WSL:

```bash
python3 scripts/sagemath_runner_wsl.py /path/to/script.py
```

The macOS / Linux runner looks for `SAGE_PYTHON`, `sage -python`,
`/usr/local/bin/sage`, and common conda environments such as `sagemath-env`,
`sage_env`, `sage`, and `sagemath`. The Windows WSL runner is run inside WSL
and uses `conda run -n sagemath-env python`.
