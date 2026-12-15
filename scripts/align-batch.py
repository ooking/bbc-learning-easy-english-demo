#!/usr/bin/env python3
"""Batch-align every episode skeleton that lacks timestamps.

Same method as align.py (faster-whisper base.en word timestamps matched
against the official transcript), parallelised across processes. MP3s are
downloaded to temp files only and deleted after alignment.

Usage: [EPISODES_DIR=public/data/spotlight/episodes] WHISPER_MODEL=tiny.en .venv/bin/python scripts/align-batch.py [workers]
"""
import difflib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from multiprocessing import Pool
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EP_DIR = Path(os.environ.get("EPISODES_DIR", ROOT / "public/data/episodes"))
MODEL = os.environ.get("WHISPER_MODEL", "base.en")

_model = None


def norm(word: str) -> str:
    return re.sub(r"[^a-z0-9']", "", word.lower())


def decode_audio(path: str):
    import numpy as np
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ar", "16000", "-ac", "1",
         "-f", "f32le", "-"],
        capture_output=True, check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def align_one(ep_path_str: str) -> str:
    global _model
    ep_path = Path(ep_path_str)
    episode = json.loads(ep_path.read_text())
    sentences = episode["sentences"]
    if sentences and all(s.get("start") is not None for s in sentences):
        return f"skip {episode['id']} (already aligned)"
    if _model is None:
        from faster_whisper import WhisperModel
        _model = WhisperModel(MODEL, device="cpu", compute_type="int8",
                              cpu_threads=2)
    tmp = tempfile.NamedTemporaryFile(suffix=".mp3", delete=False)
    tmp.close()
    try:
        req = urllib.request.Request(
            episode["audioUrl"], headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=120) as r, \
                open(tmp.name, "wb") as f:
            f.write(r.read())
        audio = decode_audio(tmp.name)
    finally:
        os.unlink(tmp.name)
    duration = len(audio) / 16000
    segments, _ = _model.transcribe(
        audio, language="en", word_timestamps=True, vad_filter=True, beam_size=1)
    heard = []
    for seg in segments:
        for w in seg.words or []:
            n = norm(w.word)
            if n:
                heard.append((n, w.start, w.end))
    official = []
    for i, s in enumerate(sentences):
        for token in s["en"].split():
            n = norm(token)
            if n:
                official.append((n, i))
    matcher = difflib.SequenceMatcher(
        a=[w for w, _, _ in heard], b=[w for w, _ in official],
        autojunk=False)
    word_time = {}
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                _, start, end = heard[i1 + k]
                word_time[j1 + k] = (start, end)
    starts = [None] * len(sentences)
    ends = [None] * len(sentences)
    for j, (_, si) in enumerate(official):
        if j in word_time:
            start, end = word_time[j]
            if starts[si] is None:
                starts[si] = start
            ends[si] = end
    last_end = 0.0
    for i in range(len(sentences)):
        if starts[i] is None:
            starts[i] = last_end
        if ends[i] is None or ends[i] <= starts[i]:
            nxt = next((starts[k] for k in range(i + 1, len(sentences))
                        if starts[k] is not None), duration)
            ends[i] = max(starts[i] + 0.4, min(nxt, starts[i] + 8))
        last_end = ends[i]
    # Re-read before writing so concurrent translation merges survive.
    episode = json.loads(ep_path.read_text())
    for i, s in enumerate(episode["sentences"]):
        s["start"] = round(float(starts[i]), 2)
        s["end"] = round(float(ends[i]), 2)
    episode["duration"] = round(duration, 2)
    ep_path.write_text(json.dumps(episode, ensure_ascii=False, indent=2) + "\n")
    pct = len(word_time) / max(1, len(official))
    return f"aligned {episode['id']} {episode['title'][:48]} match={pct:.0%}"


def main() -> None:
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 3
    files = sorted(str(p) for p in EP_DIR.glob("*.json"))
    todo = []
    for f in files:
        ep = json.loads(Path(f).read_text())
        if ep["sentences"] and any(s.get("start") is None
                                   for s in ep["sentences"]):
            todo.append(f)
    print(f"{len(todo)} episodes to align, {workers} workers", flush=True)
    done = 0
    with Pool(workers) as pool:
        for result in pool.imap_unordered(align_one, todo):
            done += 1
            print(f"[{done}/{len(todo)}] {result}", flush=True)


if __name__ == "__main__":
    main()
