#!/usr/bin/env python3
"""Run SageMath-flavored Python code and report diagnostics."""

from __future__ import annotations

import argparse
import json
import os
import re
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


RUNTIME_BLOCK_RE = re.compile(
    r"```sagemath-runtime\s*(\{.*?\})\s*```", re.DOTALL
)


def skill_root() -> Path:
    return Path(__file__).resolve().parents[1]


def command_from(value: object) -> list[str] | None:
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    if isinstance(value, list) and value and all(isinstance(part, str) for part in value):
        return [part for part in value if part]
    return None


def local_runtime_commands() -> list[list[str]]:
    skill_file = skill_root() / "SKILL.md"
    if not skill_file.exists():
        return []
    try:
        text = skill_file.read_text(encoding="utf-8")
    except OSError:
        return []

    commands: list[list[str]] = []
    for match in RUNTIME_BLOCK_RE.finditer(text):
        try:
            runtime = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue

        python_command = command_from(runtime.get("python_command"))
        if python_command:
            commands.append(python_command)

        sage_command = command_from(runtime.get("sage_command"))
        if sage_command:
            commands.append(sage_command + ["-python"])
    return commands


def candidate_python_commands() -> list[list[str]]:
    commands: list[list[str]] = []
    commands.extend(local_runtime_commands())

    env_python = os.environ.get("SAGE_PYTHON")
    if env_python:
        commands.append([env_python])

    sage = shutil.which("sage")
    if sage:
        commands.append([sage, "-python"])

    common_sage = Path("/usr/local/bin/sage")
    if common_sage.exists():
        commands.append([str(common_sage), "-python"])

    conda = shutil.which("conda")
    if conda:
        env_names = []
        preferred = os.environ.get("SAGE_CONDA_ENV")
        if preferred:
            env_names.append(preferred)
        env_names.extend(["sagemath-env", "sage_env", "sage", "sagemath"])
        seen = set()
        for env_name in env_names:
            if env_name in seen:
                continue
            seen.add(env_name)
            commands.append([conda, "run", "-n", env_name, "python"])

    python = shutil.which("python3") or shutil.which("python")
    if python:
        commands.append([python])

    unique_commands: list[list[str]] = []
    seen: set[tuple[str, ...]] = set()
    for command in commands:
        key = tuple(command)
        if key in seen:
            continue
        seen.add(key)
        unique_commands.append(command)
    return unique_commands


def command_supports_sage(command: list[str]) -> bool:
    try:
        result = subprocess.run(
            command + ["-c", PROBE],
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=20,
        )
    except Exception:
        return False
    return result.returncode == 0


def choose_command() -> list[str]:
    for command in candidate_python_commands():
        if command_supports_sage(command):
            return command
    raise SystemExit(
        "No Python command with SageMath import support was found. "
        "Activate the conda SageMath environment, set SAGE_PYTHON, or install SageMath."
    )


def run_code(command: list[str], code: str, timeout: int) -> subprocess.CompletedProcess[str]:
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
    args = parser.parse_args()

    command = choose_command()
    if args.script:
        code = Path(args.script).read_text(encoding="utf-8")
    else:
        code = sys.stdin.read()
    result = run_code(command, code, args.timeout)
    payload = {
        "command": command,
        "returncode": result.returncode,
        "stdout": result.stdout,
        "stderr": result.stderr,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"command: {' '.join(command)}")
        print(f"returncode: {result.returncode}")
        if result.stdout:
            print("\n[stdout]\n" + result.stdout.rstrip())
        if result.stderr:
            print("\n[stderr]\n" + result.stderr.rstrip())
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
