#!/usr/bin/env python3
"""Search or inspect the bundled SageMath reference text files."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path


WORD_RE = re.compile(r"[A-Za-z0-9_]+")


def skill_root() -> Path:
    return Path(__file__).resolve().parents[1]


def load_manifest(root: Path) -> list[dict[str, object]]:
    manifest = root / "references" / "reference_manifest.jsonl"
    if not manifest.exists():
        raise SystemExit(
            f"Missing {manifest}. Run scripts/build_reference_index.py first."
        )
    rows: list[dict[str, object]] = []
    with manifest.open(encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def terms_for(query: str) -> list[str]:
    return [term.lower() for term in WORD_RE.findall(query) if len(term) > 1]


def as_text(value: object) -> str:
    if isinstance(value, list):
        return " ".join(as_text(item) for item in value)
    return str(value or "")


def score_row(row: dict[str, object], query: str, terms: list[str], text: str) -> int:
    query_l = query.lower().strip()
    title = as_text(row.get("title")).lower()
    path = as_text(row.get("api_path")).lower()
    symbols = as_text(row.get("symbols")).lower()
    methods = as_text(row.get("methods")).lower()
    headings = as_text(row.get("headings")).lower()
    preview = as_text(row.get("preview")).lower()
    text_l = text.lower()

    score = 0
    if query_l:
        if query_l in title:
            score += 90
        if query_l in path:
            score += 70
        if query_l in symbols:
            score += 80
        if query_l in methods:
            score += 75
        if query_l in headings:
            score += 55
        if query_l in preview:
            score += 35
        if query_l in text_l:
            score += 25

    for term in terms:
        score += 16 if term in title else 0
        score += 12 if term in symbols else 0
        score += 10 if term in methods else 0
        score += 8 if term in path else 0
        score += 6 if term in headings else 0
        score += 4 if term in preview else 0
        count = text_l.count(term)
        if count:
            score += min(18, count)
    return score


def find_excerpt(lines: list[str], query: str, terms: list[str], context: int = 2) -> str:
    query_l = query.lower().strip()
    term_set = set(terms)
    for index, line in enumerate(lines):
        lowered = line.lower()
        if (query_l and query_l in lowered) or any(term in lowered for term in term_set):
            start = max(0, index - context)
            stop = min(len(lines), index + context + 1)
            snippet = []
            for lineno in range(start, stop):
                value = lines[lineno].rstrip()
                if value:
                    snippet.append(f"{lineno + 1}: {value}")
            return "\n".join(snippet)
    return ""


def read_doc(root: Path, row: dict[str, object]) -> tuple[str, list[str]]:
    path = root / str(row["path"])
    text = path.read_text(encoding="utf-8", errors="replace")
    return text, text.splitlines()


def print_markdown(results: list[dict[str, object]], *, show_examples: bool) -> None:
    for rank, item in enumerate(results, 1):
        row = item["row"]
        print(f"## {rank}. {row.get('title') or row.get('api_path')}")
        print(f"- score: {item['score']}")
        print(f"- domain: `{row.get('domain')}`")
        print(f"- path: `{row.get('path')}`")
        symbols = row.get("symbols") or []
        methods = row.get("methods") or []
        if symbols:
            print("- symbols: " + ", ".join(f"`{s}`" for s in symbols[:10]))
        if methods:
            print("- methods: " + ", ".join(f"`{m}`" for m in methods[:14]))
        excerpt = item.get("excerpt")
        if excerpt:
            print("\n```text")
            print(excerpt)
            print("```")
        if show_examples and row.get("examples"):
            print("\n```python")
            print(str(row["examples"][0]))
            print("```")
        print()


def show_document(root: Path, path_value: str, pattern: str | None, context: int) -> None:
    path = Path(path_value)
    if not path.is_absolute():
        path = root / path
    if not path.exists():
        alt = root / "references" / "api" / path_value
        if alt.exists():
            path = alt
    if not path.exists():
        raise SystemExit(f"Document not found: {path_value}")
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    if not pattern:
        print("\n".join(lines[:250]))
        if len(lines) > 250:
            print(f"\n... truncated; {len(lines) - 250} more lines ...")
        return
    pattern_l = pattern.lower()
    emitted = 0
    for index, line in enumerate(lines):
        if pattern_l in line.lower():
            start = max(0, index - context)
            stop = min(len(lines), index + context + 1)
            print(f"--- match at line {index + 1} ---")
            for lineno in range(start, stop):
                print(f"{lineno + 1}: {lines[lineno]}")
            emitted += 1
            if emitted >= 12:
                break
    if emitted == 0:
        print(f"No matches for {pattern!r} in {path}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("query", nargs="?", help="Search phrase, e.g. 'Groebner basis'.")
    parser.add_argument("--limit", type=int, default=8)
    parser.add_argument("--json", action="store_true", help="Emit JSON results.")
    parser.add_argument(
        "--examples", action="store_true", help="Show the first indexed Python example."
    )
    parser.add_argument("--show", help="Show a document path instead of searching.")
    parser.add_argument("--pattern", help="When using --show, print matches for this text.")
    parser.add_argument("--context", type=int, default=3)
    args = parser.parse_args()

    root = skill_root()
    if args.show:
        show_document(root, args.show, args.pattern, args.context)
        return 0
    if not args.query:
        raise SystemExit("Provide a query or use --show PATH.")

    rows = load_manifest(root)
    terms = terms_for(args.query)
    results: list[dict[str, object]] = []
    for row in rows:
        text, lines = read_doc(root, row)
        score = score_row(row, args.query, terms, text)
        if score <= 0:
            continue
        results.append(
            {
                "score": score,
                "row": row,
                "excerpt": find_excerpt(lines, args.query, terms, args.context),
            }
        )
    results.sort(key=lambda item: (-int(item["score"]), str(item["row"]["path"])))
    results = results[: args.limit]

    if args.json:
        serializable = [
            {
                "score": item["score"],
                "path": item["row"]["path"],
                "api_path": item["row"]["api_path"],
                "domain": item["row"]["domain"],
                "title": item["row"]["title"],
                "symbols": item["row"].get("symbols", [])[:20],
                "methods": item["row"].get("methods", [])[:30],
                "excerpt": item.get("excerpt", ""),
                "examples": item["row"].get("examples", []) if args.examples else [],
            }
            for item in results
        ]
        print(json.dumps(serializable, ensure_ascii=False, indent=2))
    else:
        print_markdown(results, show_examples=args.examples)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
