#!/usr/bin/env python3
"""Merge Chinese translations from /tmp/zh-spotlight/<id>.json into the
Spotlight episode files and mark complete episodes ready.

Translation files: {"sentences": [zh, ...],
                    "vocab": [{"term", "definition", "zh"}, ...]}
An episode becomes "ready" only when every sentence has zh + timestamps
and it has vocab. Run after align-batch.py finishes for the Spotlight dir:
  EPISODES_DIR=public/data/spotlight/episodes WHISPER_MODEL=tiny.en \
    .venv/bin/python scripts/align-batch.py 3
Also syncs status back into public/data/spotlight/episodes.json.
"""
import html
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EP_DIR = ROOT / "public/data/spotlight/episodes"
CATALOG = ROOT / "public/data/spotlight/episodes.json"
ZH_DIR = Path("/tmp/zh-spotlight")


def main() -> None:
    merged = ready = 0
    problems = []
    status_by_id = {}
    for ep_path in sorted(EP_DIR.glob("*.json")):
        ep = json.loads(ep_path.read_text())
        zh_path = ZH_DIR / f"{ep['id']}.json"
        if zh_path.exists():
            zh = json.loads(zh_path.read_text())
            if len(zh["sentences"]) != len(ep["sentences"]):
                problems.append(f"{ep['id']}: sentence count mismatch")
                continue
            if any(not s.strip() for s in zh["sentences"]):
                problems.append(f"{ep['id']}: empty zh")
                continue
            for s, text in zip(ep["sentences"], zh["sentences"]):
                s["zh"] = text
            ep["vocab"] = zh["vocab"]
            merged += 1
        for s in ep["sentences"]:
            s["en"] = html.unescape(s["en"])
        # Clamp timestamps to monotonic starts (alignment jitter).
        last = 0.0
        for s in ep["sentences"]:
            if s.get("start") is not None:
                s["start"] = max(s["start"], last)
                last = s["start"]
                if s.get("end") is not None and s["end"] < s["start"]:
                    s["end"] = s["start"]
        complete = bool(ep["sentences"]) and bool(ep["vocab"]) and all(
            s.get("zh") and s.get("start") is not None
            for s in ep["sentences"])
        ep["status"] = "ready" if complete else "skeleton"
        status_by_id[ep["id"]] = ep["status"]
        if complete:
            ready += 1
        ep_path.write_text(
            json.dumps(ep, ensure_ascii=False, indent=2) + "\n")
    catalog = json.loads(CATALOG.read_text())
    for ep in catalog["episodes"]:
        if ep["id"] in status_by_id:
            ep["status"] = status_by_id[ep["id"]]
    CATALOG.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    print(f"merged {merged} translation files, {ready} episodes ready")
    for p in problems:
        print("PROBLEM:", p)


if __name__ == "__main__":
    main()
