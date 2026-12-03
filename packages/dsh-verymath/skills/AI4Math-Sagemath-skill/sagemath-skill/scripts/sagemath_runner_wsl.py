#!/usr/bin/env python3
"""Run SageMath-flavored Python code from inside WSL."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


PROBE = """
try:
    from sage.all import *
except Exception:
    from sageall import *
print(factor(2024))
R = PolynomialRing(QQ, names=("x",))
(x,) = R._first_ngens(1)
print((x**2 - 1).factor())
print(Matrix(ZZ, [[1, 2], [3, 4]]).det())
"""


def reject_windows_host() -> None:
    if os.name == "nt":
        raise SystemExit(
            "This runner must be run inside WSL, not from Windows Python. "
            "Open a WSL shell, cd into the skill directory, then run python3 scripts/sagemath_runner_wsl.py."
        )


def is_windows_conda(path: Path) -> bool:
    return path.as_posix().startswith("/mnt/c/")


def find_conda() -> str:
    candidates: list[Path] = []

    env_conda = os.environ.get("CONDA_EXE")
    if env_conda:
        candidates.append(Path(env_conda))

    discovered = shutil.which("conda")
    if discovered:
        candidates.append(Path(discovered))

    home = Path.home()
    candidates.extend(
        [
            home / "miniconda3" / "bin" / "conda",
            home / "miniconda3" / "condabin" / "conda",
        ]
    )

    seen: set[Path] = set()
    for candidate in candidates:
        candidate = candidate.expanduser()
        if candidate in seen:
            continue
        seen.add(candidate)
        if is_windows_conda(candidate):
            continue
        if candidate.exists() and os.access(candidate, os.X_OK):
            return str(candidate)

    raise SystemExit(
        "No Linux conda was found in WSL. Install Miniconda inside WSL first."
    )


def sage_python_command(conda: str, conda_env: str) -> list[str]:
    return [conda, "run", "-n", conda_env, "python"]


def command_supports_sage(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command + ["-c", PROBE],
        check=False,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
    )


def run_code(
    command: list[str],
    code: str,
    timeout: int,
) -> subprocess.CompletedProcess[str]:
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as handle:
        handle.write(code)
        script_path = Path(handle.name)
    try:
        return subprocess.run(
            command + [str(script_path)],
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    finally:
        script_path.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("script", nargs="?", help="Python file to run. Reads stdin if omitted.")
    parser.add_argument("--timeout", type=int, default=120)
    parser.add_argument("--json", action="store_true")
    parser.add_argument(
        "--conda-env",
        default=os.environ.get("SAGE_CONDA_ENV", "sagemath-env"),
        help="Conda environment inside WSL. Defaults to sagemath-env or SAGE_CONDA_ENV.",
    )
    args = parser.parse_args()

    reject_windows_host()
    conda = find_conda()
    command = sage_python_command(conda, args.conda_env)

    probe = command_supports_sage(command)
    if probe.returncode != 0:
        payload = {
            "runner": "wsl",
            "conda_environment": args.conda_env,
            "command": command,
            "returncode": probe.returncode,
            "stdout": probe.stdout,
            "stderr": probe.stderr,
        }
        if args.json:
            print(json.dumps(payload, ensure_ascii=False, indent=2))
        else:
            print("runner: wsl")
            print(f"conda_environment: {args.conda_env}")
            print(f"command: {' '.join(command)}")
            print("SageMath probe failed before running the target script.")
            if probe.stdout:
                print("\n[stdout]\n" + probe.stdout.rstrip())
            if probe.stderr:
                print("\n[stderr]\n" + probe.stderr.rstrip())
        return probe.returncode

    if args.script:
        code = Path(args.script).read_text(encoding="utf-8")
    else:
        code = sys.stdin.read()

    result = run_code(command, code, args.timeout)
    payload = {
        "runner": "wsl",
        "conda_environment": args.conda_env,
        "command": command,
        "returncode": result.returncode,
        "stdout": result.stdout,
        "stderr": result.stderr,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print("runner: wsl")
        print(f"conda_environment: {args.conda_env}")
        print(f"command: {' '.join(command)}")
        print(f"returncode: {result.returncode}")
        if result.stdout:
            print("\n[stdout]\n" + result.stdout.rstrip())
        if result.stderr:
            print("\n[stderr]\n" + result.stderr.rstrip())
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
