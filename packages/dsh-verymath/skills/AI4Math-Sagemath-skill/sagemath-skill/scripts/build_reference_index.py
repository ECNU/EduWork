#!/usr/bin/env python3
"""Build compact indexes for the bundled SageMath text reference."""

from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from pathlib import Path


CLASS_OR_FUNCTION_RE = re.compile(
    r"^(?:class)?sage\.[A-Za-z0-9_][A-Za-z0-9_.]*(?:\([^)]*\))?"
)
METHOD_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\([^)]*\)\[source\]")
SPACE_RE = re.compile(r"\s+")


def clean_line(line: str) -> str:
    return SPACE_RE.sub(" ", line.strip()).strip()


def strip_heading_marker(text: str) -> str:
    return text.rstrip("\u00b6").strip()


def relative(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def first_nonempty(lines: list[str]) -> str:
    for line in lines:
        value = strip_heading_marker(clean_line(line))
        if value:
            return value
    return ""


def preview_text(lines: list[str], limit: int = 700) -> str:
    chunks: list[str] = []
    total = 0
    for line in lines:
        value = clean_line(line)
        if not value:
            continue
        chunks.append(value)
        total += len(value) + 1
        if total >= limit:
            break
    return " ".join(chunks)[:limit]


def extract_python_examples(lines: list[str], max_examples: int = 2) -> list[str]:
    examples: list[str] = []
    i = 0
    while i < len(lines):
        if clean_line(lines[i]) != "Python":
            i += 1
            continue
        block: list[str] = []
        i += 1
        while i < len(lines):
            line = lines[i].rstrip()
            stripped = line.strip()
            if stripped in {"Sage", "Python", "EXAMPLES:", "INPUT:", "OUTPUT:"}:
                break
            if stripped.startswith(">>>") or stripped.startswith("..."):
                block.append(stripped)
            elif block and stripped:
                block.append(stripped)
            elif block:
                break
            i += 1
        if block:
            examples.append("\n".join(block[:12]))
            if len(examples) >= max_examples:
                break
        else:
            i += 1
    return examples


def extract_metadata(path: Path, api_root: Path, skill_root: Path) -> dict[str, object]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines()
    api_parts = path.relative_to(api_root).parts
    domain = api_parts[0] if len(api_parts) > 1 else "_root"
    title = first_nonempty(lines)

    headings: list[str] = []
    symbols: list[str] = []
    methods: list[str] = []
    for line in lines:
        value = clean_line(line)
        if not value:
            continue
        if value.endswith("\u00b6"):
            heading = strip_heading_marker(value)
            if heading and heading not in headings:
                headings.append(heading)
        match = CLASS_OR_FUNCTION_RE.match(value)
        if match:
            symbol = strip_heading_marker(match.group(0))
            if symbol not in symbols:
                symbols.append(symbol)
        if METHOD_RE.match(value):
            method = strip_heading_marker(value)
            if method not in methods:
                methods.append(method)

    return {
        "path": relative(path, skill_root),
        "api_path": relative(path, api_root),
        "domain": domain,
        "title": title,
        "headings": headings[:80],
        "symbols": symbols[:120],
        "methods": methods[:160],
        "examples": extract_python_examples(lines),
        "preview": preview_text(lines),
        "bytes": path.stat().st_size,
        "lines": len(lines),
    }


def write_jsonl(path: Path, rows: list[dict[str, object]]) -> None:
    with path.open("w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")


def build_domain_index(rows: list[dict[str, object]]) -> dict[str, object]:
    grouped: dict[str, list[dict[str, object]]] = defaultdict(list)
    for row in rows:
        grouped[str(row["domain"])].append(row)

    index: dict[str, object] = {}
    for domain, items in sorted(grouped.items()):
        root_docs = [
            item for item in items if Path(str(item["api_path"])).parent.as_posix() == "."
        ]
        key_docs = sorted(
            items,
            key=lambda item: (
                str(item["api_path"]) not in {
                    f"{domain}/index.txt",
                    f"{domain}/all.txt",
                    f"{domain}/constructor.txt",
                },
                -len(item.get("symbols", [])),
                str(item["api_path"]),
            ),
        )[:25]
        index[domain] = {
            "documents": len(items),
            "bytes": sum(int(item["bytes"]) for item in items),
            "root_documents": [
                {"path": item["path"], "title": item["title"]} for item in root_docs[:20]
            ],
            "key_documents": [
                {
                    "path": item["path"],
                    "title": item["title"],
                    "symbols": item.get("symbols", [])[:8],
                    "methods": item.get("methods", [])[:8],
                }
                for item in key_docs
            ],
        }
    return index


def write_domain_markdown(path: Path, domain_index: dict[str, object]) -> None:
    lines = [
        "# SageMath Domain Index",
        "",
        "Generated from `references/api/`. Use this as a light map before opening full API files.",
        "",
        "| Domain | Docs | Useful entry points |",
        "| --- | ---: | --- |",
    ]
    for domain, info_obj in domain_index.items():
        info = dict(info_obj)  # type: ignore[arg-type]
        docs = info["documents"]
        key_docs = info["key_documents"][:5]
        entries = []
        for item in key_docs:
            title = item["title"] or item["path"]
            entries.append(f"`{item['path']}` ({title})")
        lines.append(f"| `{domain}` | {docs} | {'<br>'.join(entries)} |")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--skill-root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Path to the skill root.",
    )
    args = parser.parse_args()

    skill_root = args.skill_root.resolve()
    api_root = skill_root / "references" / "api"
    if not api_root.exists():
        raise SystemExit(f"Missing API directory: {api_root}")

    docs = sorted(api_root.rglob("*.txt"))
    rows = [extract_metadata(path, api_root, skill_root) for path in docs]
    references = skill_root / "references"
    write_jsonl(references / "reference_manifest.jsonl", rows)
    domain_index = build_domain_index(rows)
    (references / "domain_index.json").write_text(
        json.dumps(domain_index, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    write_domain_markdown(references / "domain_index.md", domain_index)

    print(f"Indexed {len(rows)} documents from {api_root}")
    print(f"Wrote {references / 'reference_manifest.jsonl'}")
    print(f"Wrote {references / 'domain_index.json'}")
    print(f"Wrote {references / 'domain_index.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
