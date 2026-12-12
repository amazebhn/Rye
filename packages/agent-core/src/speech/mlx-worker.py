"""
Rye's warm speech-to-text worker (speech/warm.ts): mlx_whisper with the model loaded once, answering
transcription requests for as long as Rye keeps it running.

    python mlx-worker.py <model>

Protocol, one JSON object per line:
  stdout, once:   {"ready": true}  or  {"ready": false, "error": "..."}
  stdin:          {"id": 1, "path": "/tmp/.../1.wav", "prompt": "SQL, ETL, Marvin."}   (prompt optional)
  stdout:         {"id": 1, "text": "..."}  or  {"id": 1, "error": "..."}

It exits when stdin closes (Rye stopped or let it go). Anything libraries print goes to stderr, so
stdout carries only the protocol.
"""

import json
import os
import sys
import wave

PROTOCOL = sys.stdout
sys.stdout = sys.stderr
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MODEL = sys.argv[1] if len(sys.argv) > 1 else "mlx-community/whisper-large-v3-turbo"


def send(message):
    PROTOCOL.write(json.dumps(message) + "\n")
    PROTOCOL.flush()


def load_audio(path, np):
    """16-bit mono 16 kHz WAV (what voice mode and dictation send) is read here; anything else goes to ffmpeg."""
    if not path.endswith(".wav"):
        return path
    try:
        with wave.open(path, "rb") as w:
            if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != 16000:
                return path
            frames = w.readframes(w.getnframes())
        return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    except Exception:
        return path


try:
    import numpy as np
    import mlx_whisper

    # Loads the model and runs it once, so the first real request is as fast as the rest.
    mlx_whisper.transcribe(np.zeros(16000, dtype=np.float32), path_or_hf_repo=MODEL, verbose=None)
except Exception as exc:  # noqa: BLE001 - reported to Rye, which falls back to the command
    send({"ready": False, "error": str(exc)[:300]})
    sys.exit(1)

send({"ready": True})

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
    except ValueError:
        continue
    request_id = request.get("id")
    # Whisper's initial prompt: the user's vocabulary and the words they corrected (speech/vocabulary.ts). Never printed.
    prompt = request.get("prompt")
    prompt = prompt if isinstance(prompt, str) and prompt.strip() else None
    try:
        result = mlx_whisper.transcribe(load_audio(request["path"], np), path_or_hf_repo=MODEL, verbose=None, initial_prompt=prompt)
        send({"id": request_id, "text": str(result.get("text") or "").strip()})
    except Exception as exc:  # noqa: BLE001
        send({"id": request_id, "error": str(exc)[:300]})
