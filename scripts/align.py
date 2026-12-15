#!/usr/bin/env python3
"""Align an episode skeleton's sentences to the audio with Whisper.

The BBC transcript has no timestamps, so we transcribe the MP3 locally with
faster-whisper (word timestamps), then match the official transcript words
against the recognised words (difflib) to give every sentence a start/end.
The MP3 is only read locally for alignment — it is never committed.

Setup:
    python3 -m venv .venv && .venv/bin/pip install faster-whisper numpy
    # ffmpeg must be on PATH (used to decode mp3 -> 16kHz mono float32)

Usage:
    .venv/bin/python scripts/align.py public/data/episodes/261211.json episode.mp3
    .venv/bin/python scripts/align.py public/data/episodes/261211.json --download
        # --download fetches the episode's audioUrl to a temp file first
"""
import difflib
import json
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel

MODEL = "base.en"


def decode_audio(path: str) -> np.ndarray:
    """Decode any audio file to 16kHz mono float32 via ffmpeg.

    Feeding faster-whisper a numpy array also avoids its PyAV dependency,
    whose API breaks across versions.
    """
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ar", "16000", "-ac", "1",
         "-f", "f32le", "-"],
        capture_output=True, check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def norm(word: str) -> str:
    return re.sub(r"[^a-z0-9']", "", word.lower())


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    ep_path = Path(sys.argv[1])
    episode = json.loads(ep_path.read_text())
    sentences = episode["sentences"]

    if sys.argv[2] == "--download":
        tmp = tempfile.NamedTemporaryFile(suffix=".mp3", delete=False)
        print(f"downloading {episode['audioUrl']} (temp only, not committed)")
        urllib.request.urlretrieve(episode["audioUrl"], tmp.name)
        audio_path = tmp.name
    else:
        audio_path = sys.argv[2]

    audio = decode_audio(audio_path)
    duration = len(audio) / 16000
    print(f"audio {duration:.1f}s, transcribing with {MODEL}…")
    model = WhisperModel(MODEL, device="cpu", compute_type="int8")
    segments, _ = model.transcribe(
        audio, language="en", word_timestamps=True, vad_filter=True,
    )
    heard = []  # (norm_word, start, end)
    for seg in segments:
        for w in seg.words or []:
            n = norm(w.word)
            if n:
                heard.append((n, w.start, w.end))
    print(f"recognised {len(heard)} words")

    # Flatten official transcript into words, remembering sentence index.
    official = []  # (norm_word, sentence_index)
    for i, s in enumerate(sentences):
        for token in s["en"].split():
            n = norm(token)
            if n:
                official.append((n, i))

    matcher = difflib.SequenceMatcher(
        a=[w for w, _, _ in heard], b=[w for w, _ in official], autojunk=False,
    )
    # Map each official word index to a heard timestamp where matched.
    word_time: dict[int, tuple[float, float]] = {}
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                _, start, end = heard[i1 + k]
                word_time[j1 + k] = (start, end)
    matched = len(word_time)
    print(f"matched {matched}/{len(official)} transcript words "
          f"({matched / max(1, len(official)):.0%})")

    # Sentence start/end from its first/last matched words; interpolate gaps.
    starts: list[float | None] = [None] * len(sentences)
    ends: list[float | None] = [None] * len(sentences)
    for j, (_, si) in enumerate(official):
        if j in word_time:
            start, end = word_time[j]
            if starts[si] is None:
                starts[si] = start
            ends[si] = end

    # Fill missing boundaries from neighbours so every sentence is seekable.
    last_end = 0.0
    for i in range(len(sentences)):
        if starts[i] is None:
            starts[i] = last_end
        if ends[i] is None or ends[i] <= starts[i]:
            nxt = next((starts[k] for k in range(i + 1, len(sentences))
                        if starts[k] is not None), duration)
            ends[i] = max(starts[i] + 0.4, min(nxt, starts[i] + 8))
        last_end = ends[i]

    for i, s in enumerate(sentences):
        s["start"] = round(float(starts[i]), 2)
        s["end"] = round(float(ends[i]), 2)
        print(f"{s['start']:7.2f}-{s['end']:7.2f} {s['speaker']:8s} {s['en'][:72]}")

    episode["duration"] = round(duration, 2)
    ep_path.write_text(json.dumps(episode, ensure_ascii=False, indent=2) + "\n")
    print(f"wrote {ep_path}")


if __name__ == "__main__":
    main()
