#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-check script for stateless-analysis artifacts (generic, reusable across SKILLs).

This script is the only entry point for validating the legitimacy and schema of
stateless-analysis skill artifacts; run this script directly and do not generate
any ad-hoc temporary validation scripts (even one-off inline commands count).

Validation targets:
  - JSON (stateless-analysis-data.json / stateless-analysis-post-data.json):
    parseable by a standard parser + conforms to the SKILL "Transformation JSON Schema".
  - HTML (stateless-analysis-report.html / stateless-analysis-post-report.html):
    non-empty, no unreplaced {{ / {% template placeholders, and the <head> theme code
    (<style> / data-theme / report-theme-toggle) fully preserved.

Usage:
  # specify individually
  python3 validate_artifacts.py \
      --json .stateless/stateless-analysis-data.json \
      --html .stateless/stateless-analysis-report.html

  # scan all relevant artifacts under .stateless in the project root in one go
  # (validates whichever exist)
  python3 validate_artifacts.py --project <project_root>

Exit codes:
  0 = all passed; 1 = validation errors exist; 2 = argument error.
"""

import argparse
import json
import re
import sys
from pathlib import Path

# ---------- Schema constants (kept in sync with the SKILL "Transformation JSON Schema") ----------

KINDS = {"global_state", "handler", "background", "config", "cache", "io"}
VERDICTS = {"keep", "externalize", "downscope", "remove", "rebuild"}
RISK_LEVELS = {"low", "medium", "high"}

REQUIRED_ITEM_FIELDS = [
    "id", "kind", "where", "what", "verdict", "reason",
    "confidence", "risk_level", "reviewed", "is_delta", "note",
]

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

KNOWN_JSON_FILES = [
    "stateless-analysis-data.json",
    "stateless-analysis-post-data.json",
]
KNOWN_HTML_FILES = [
    "stateless-analysis-report.html",
    "stateless-analysis-post-report.html",
]


# ---------- JSON validation ----------

def _type_name(v):
    return type(v).__name__


def check_where(w, ctx, errors):
    if not isinstance(w, dict):
        errors.append(f"{ctx}: where must be an object, got {_type_name(w)}")
        return
    if not isinstance(w.get("file"), str) or not w.get("file", "").strip():
        errors.append(f"{ctx}: where.file is missing or empty")
    lr = w.get("line_range")
    if not isinstance(lr, list) or len(lr) != 2:
        errors.append(f"{ctx}: where.line_range must be an array of length 2 [start, end]")
    else:
        s, e = lr
        if isinstance(s, bool) or not isinstance(s, int):
            errors.append(f"{ctx}: where.line_range start must be an integer")
        elif isinstance(e, bool) or not isinstance(e, int):
            errors.append(f"{ctx}: where.line_range end must be an integer")
        elif s > e:
            errors.append(f"{ctx}: where.line_range start({s}) > end({e})")
    if not isinstance(w.get("symbol"), str) or not w.get("symbol", "").strip():
        errors.append(f"{ctx}: where.symbol is missing or empty")


def check_item(item, seen_ids, errors):
    if not isinstance(item, dict):
        errors.append("items[] contains a non-object element")
        return
    item_id = item.get("id")
    if isinstance(item_id, str):
        if item_id in seen_ids:
            errors.append(f"item {item_id}: duplicate id")
        seen_ids.add(item_id)
        ctx = f"item {item_id}"
    else:
        ctx = "an item in items[]"
        errors.append(f"{ctx}: id is missing or not a string")

    for f in REQUIRED_ITEM_FIELDS:
        if f not in item:
            errors.append(f"{ctx}: missing required field {f}")

    kind = item.get("kind")
    if kind not in KINDS:
        errors.append(f"{ctx}: kind={kind!r} is not in the allowed enum {sorted(KINDS)}")

    verdict = item.get("verdict")
    if verdict not in VERDICTS:
        errors.append(f"{ctx}: verdict={verdict!r} is not in the allowed enum {sorted(VERDICTS)}")

    risk = item.get("risk_level")
    if risk not in RISK_LEVELS:
        errors.append(f"{ctx}: risk_level={risk!r} is not in the allowed enum {sorted(RISK_LEVELS)}")

    check_where(item.get("where"), ctx, errors)

    for f in ("what", "reason"):
        v = item.get(f)
        if not isinstance(v, str) or not v.strip():
            errors.append(f"{ctx}: {f} is missing or an empty string")

    conf = item.get("confidence")
    if isinstance(conf, bool) or not isinstance(conf, (int, float)):
        errors.append(f"{ctx}: confidence={conf!r} must be a number between 0 and 1")
    elif not (0 <= conf <= 1):
        errors.append(f"{ctx}: confidence={conf} is outside the [0,1] range")

    for f in ("reviewed", "is_delta"):
        if not isinstance(item.get(f), bool):
            errors.append(f"{ctx}: {f} must be a boolean, got {_type_name(item.get(f))}")

    if not isinstance(item.get("note"), str):
        errors.append(f"{ctx}: note must be a string, got {_type_name(item.get('note'))}")

    verify = item.get("verify")
    if verify is not None and not isinstance(verify, list):
        errors.append(f"{ctx}: verify must be an array of strings")
    elif verdict != "keep" and not (
        isinstance(verify, list)
        and len(verify) > 0
        and all(isinstance(v, str) and v.strip() for v in verify)
    ):
        errors.append(f"{ctx}: when verdict={verdict}, verify must have at least one non-empty acceptance criterion")
    elif verdict == "keep" and isinstance(verify, list):
        if any(not isinstance(v, str) or not v.strip() for v in verify):
            errors.append(f"{ctx}: elements of verify must be non-empty strings")

    pf = item.get("post_findings")
    if pf is not None:
        if not isinstance(pf, list):
            errors.append(f"{ctx}: post_findings must be an array of objects, got {_type_name(pf)}")
        else:
            for i, entry in enumerate(pf):
                if not isinstance(entry, dict):
                    errors.append(f"{ctx}: post_findings[{i}] must be an object")
                    continue
                rnd = entry.get("round")
                if isinstance(rnd, bool) or not isinstance(rnd, int):
                    errors.append(f"{ctx}: post_findings[{i}].round must be an integer")
                ev = entry.get("verdict")
                if ev not in VERDICTS:
                    errors.append(
                        f"{ctx}: post_findings[{i}].verdict={ev!r} "
                        f"is not in the allowed enum {sorted(VERDICTS)}"
                    )
                rs = entry.get("reason")
                if not isinstance(rs, str) or not rs.strip():
                    errors.append(f"{ctx}: post_findings[{i}].reason is missing or an empty string")


def check_project(proj, errors):
    if not isinstance(proj, dict):
        errors.append("project is missing or not an object")
        return
    for f in ("language", "framework", "version"):
        if not isinstance(proj.get(f), str) or not proj.get(f, "").strip():
            errors.append(f"project.{f} is missing or empty")
    stores = proj.get("default_stores")
    if not isinstance(stores, list) or not all(
        isinstance(s, str) and s.strip() for s in stores
    ):
        errors.append("project.default_stores must be an array of strings (may be [])")
    sel = proj.get("selected_store")
    if not isinstance(sel, str) or not sel.strip():
        errors.append("project.selected_store must be a non-empty string")
    ref = proj.get("store_ref")
    if not isinstance(ref, str) or not ref.strip():
        errors.append("project.store_ref must be a non-empty string")
    date = proj.get("date")
    if not isinstance(date, str) or not DATE_RE.match(date):
        errors.append(f"project.date={date!r} must be in YYYY-MM-DD format")
    score = proj.get("stateless_score")
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        errors.append(f"project.stateless_score must be an integer between 0 and 100, got {_type_name(score)}")
    elif not (0 <= score <= 100):
        errors.append(f"project.stateless_score={score} is outside the [0,100] range")
    elif float(score) != int(score):
        errors.append(f"project.stateless_score={score} is not an integer")


def check_json(path):
    errors = []
    try:
        raw = Path(path).read_text(encoding="utf-8")
    except UnicodeDecodeError as e:
        errors.append(f"not valid UTF-8 text: {e}")
        return errors
    except OSError as e:
        errors.append(f"failed to read: {e}")
        return errors
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        errors.append(f"JSON parse failed: {e}")
        return errors
    if not isinstance(data, dict):
        errors.append("top level must be an object")
        return errors
    check_project(data.get("project"), errors)
    items = data.get("items")
    if not isinstance(items, list):
        errors.append("items must be an array")
        return errors
    seen = set()
    for item in items:
        check_item(item, seen, errors)
    return errors


# ---------- HTML validation ----------

def check_html(path):
    errors = []
    try:
        content = Path(path).read_text(encoding="utf-8")
    except UnicodeDecodeError as e:
        return [f"not valid UTF-8 text: {e}"]
    except OSError as e:
        return [f"failed to read: {e}"]
    if not content.strip():
        return ["file is empty"]

    for lineno, line in enumerate(content.splitlines(), 1):
        for pat in ("{{", "{%"):
            pos = line.find(pat)
            if pos != -1:
                errors.append(
                    f"line {lineno}: found unreplaced template placeholder {pat}: "
                    f"{line.strip()[:80]}"
                )
    for token, desc in (
        ("<style", "inline <style> in <head> (theme styles)"),
        ("data-theme", "data-theme (theme parsing script)"),
        ("report-theme-toggle", "report-theme-toggle (theme toggle button)"),
    ):
        if token not in content:
            errors.append(f"missing {desc}; the <head> theme code must be preserved as-is")
    if "</html>" not in content:
        errors.append("missing </html> closing tag")
    return errors


# ---------- Entry point ----------

def collect_files(args):
    """Return (json_paths, html_paths)."""
    json_paths, html_paths = [], []
    if args.project:
        st = Path(args.project) / ".stateless"
        for name in KNOWN_JSON_FILES:
            p = st / name
            if p.is_file():
                json_paths.append(str(p))
        for name in KNOWN_HTML_FILES:
            p = st / name
            if p.is_file():
                html_paths.append(str(p))
        if not json_paths and not html_paths:
            print(f"[warn] no stateless-analysis artifacts found under {st}, nothing to validate")
        return json_paths, html_paths
    json_paths = args.json or []
    html_paths = args.html or []
    return json_paths, html_paths


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Validate the legitimacy and schema of stateless-analysis artifacts (HTML/JSON)"
    )
    parser.add_argument("--json", action="append", metavar="FILE",
                        help="JSON artifact to validate; may be specified multiple times")
    parser.add_argument("--html", action="append", metavar="FILE",
                        help="HTML artifact to validate; may be specified multiple times")
    parser.add_argument("--project", metavar="DIR",
                        help="project root: automatically scan all artifacts under .stateless")
    args = parser.parse_args(argv)
    if not args.project and not args.json and not args.html:
        parser.error("must provide --project or at least one --json/--html")

    json_paths, html_paths = collect_files(args)
    if not json_paths and not html_paths:
        return 0

    has_error = False
    for p in json_paths:
        errs = check_json(p)
        if errs:
            has_error = True
            print(f"[FAIL] JSON {p}")
            for e in errs:
                print(f"    - {e}")
        else:
            print(f"[PASS] JSON {p} (parsed OK, schema-compliant)")
    for p in html_paths:
        errs = check_html(p)
        if errs:
            has_error = True
            print(f"[FAIL] HTML {p}")
            for e in errs:
                print(f"    - {e}")
        else:
            print(f"[PASS] HTML {p} (no placeholders, theme code intact)")

    return 1 if has_error else 0


if __name__ == "__main__":
    sys.exit(main())
