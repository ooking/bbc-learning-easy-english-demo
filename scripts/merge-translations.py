#!/usr/bin/env python3
"""Merge Chinese translations from /tmp/zh-translations/<id>.json into the
episode files, clean parser artefacts, and mark complete episodes ready.

An episode becomes "ready" only when every sentence has zh + timestamps.
Run after scripts/align-batch.py finishes.
"""
import html
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EP_DIR = ROOT / "public/data/episodes"
ZH_DIR = Path("/tmp/zh-translations")
KNOWN_SPEAKERS = {"Becca", "Georgie", "Neil", "Beth", "Phil", ""}
# BBC page typo: definition copied from another episode.
DEFINITION_FIXES = {("250620", "chilled"): "relaxed and calm"}


def main() -> None:
    merged = ready = 0
    problems = []
    for ep_path in sorted(EP_DIR.glob("*.json")):
        ep = json.loads(ep_path.read_text())
        zh_path = ZH_DIR / f"{ep['id']}.json"
        if zh_path.exists():
            zh = json.loads(zh_path.read_text())
            if len(zh["sentences"]) != len(ep["sentences"]):
                problems.append(f"{ep['id']}: sentence count mismatch")
                continue
            if len(zh["vocab"]) != len(ep["vocab"]):
                problems.append(f"{ep['id']}: vocab count mismatch")
                continue
            for s, text in zip(ep["sentences"], zh["sentences"]):
                s["zh"] = text
            for v, text in zip(ep["vocab"], zh["vocab"]):
                v["zh"] = text
            merged += 1
        for s in ep["sentences"]:
            s["en"] = html.unescape(s["en"])
            if s["speaker"] not in KNOWN_SPEAKERS:
                s["speaker"] = ""
        for v in ep["vocab"]:
            v["term"] = html.unescape(v["term"])
            v["definition"] = html.unescape(v["definition"])
            fix = DEFINITION_FIXES.get((ep["id"], v["term"]))
            if fix:
                v["definition"] = fix
        complete = ep["sentences"] and all(
            s.get("zh") and s.get("start") is not None
            for s in ep["sentences"])
        ep["status"] = "ready" if complete else "skeleton"
        if complete:
            ready += 1
        ep_path.write_text(
            json.dumps(ep, ensure_ascii=False, indent=2) + "\n")
    print(f"merged {merged} translation files, {ready} episodes ready")
    for p in problems:
        print("PROBLEM:", p)


if __name__ == "__main__":
    main()
