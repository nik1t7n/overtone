"""Pluggable Music Reverse-Engineering (Deconstruct) stages for Overtone.

Each stage is an independent Lego block run by workers/deconstruct_worker.py:
  - stems.py     : BS-RoFormer-SW 6-stem separation (vocals, drums, bass, guitar, piano, other)
  - structure.py : All-In-One neural BPM, beats, downbeats and functional sections
  - chords.py    : beat-synced constant-Q chroma + Viterbi HMM chords, key and per-stem energy curve
  - midi.py      : YourMT3+ per-stem MIDI transcription on the song's beat grid
  - listener.py  : NVIDIA Music Flamingo deep listening ("why this track hits")

No silent fallbacks: every stage reports the engine it ran. A non-stem stage may fall back only when
OVERTONE_DECONSTRUCT_ALLOW_FALLBACK=1, and then it returns an explicit fallback record.

Heavy imports (numpy, soundfile, torch) happen inside functions so this package imports on a bare Python.
"""
import gc
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
STEM_NAMES = ("vocals", "drums", "bass", "guitar", "piano", "other")
OUT_SR = 48000
WORK_SR = 44100
OPUS_LEVEL = float(os.environ.get("STEMS_OPUS_LEVEL", "0.83"))


class StageError(RuntimeError):
    """A configured stage failed. Carries the stage id so the worker can write an exact error.json."""

    def __init__(self, stage, message=None):
        if message is None:  # StageError("message") keeps working for ad-hoc raises
            stage, message = "", stage
        super().__init__(str(message))
        self.stage = str(stage or "")
        self.message = str(message)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def env_flag(name, default=False):
    v = os.environ.get(name)
    if v is None or not v.strip():
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def allow_fallback():
    return env_flag("OVERTONE_DECONSTRUCT_ALLOW_FALLBACK", False)


def fallback_record(stage, src, dst, reason):
    return {"stage": stage, "from": src, "to": dst, "reason": clean_text(str(reason))[:400]}


def models_dir():
    env = os.environ.get("OVERTONE_DECONSTRUCT_MODELS_DIR")
    if env:
        return Path(env).expanduser()
    return REPO_ROOT / "data" / "deconstruct-models"


def yourmt3_dir():
    env = os.environ.get("OVERTONE_DECONSTRUCT_YOURMT3_DIR")
    if env:
        return Path(env).expanduser()
    for cand in (models_dir().parent / "repos" / "YourMT3", REPO_ROOT / "data" / "deconstruct-repos" / "YourMT3"):
        if cand.is_dir():
            return cand
    return REPO_ROOT / "data" / "deconstruct-repos" / "YourMT3"


def pick_device(pref=None):
    """auto -> mps -> cuda -> cpu, or the device named in OVERTONE_DECONSTRUCT_DEVICE."""
    pref = (pref or os.environ.get("OVERTONE_DECONSTRUCT_DEVICE") or "auto").strip().lower()
    if pref in ("cpu", "mps", "cuda"):
        return pref
    try:
        import torch
    except ImportError:
        return "cpu"
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def free_torch_memory():
    """Return accelerator memory to the OS between stages so peak unified RAM stays low."""
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is None:
        return
    try:
        if torch.backends.mps.is_available():
            torch.mps.synchronize()  # let queued MPS kernels finish before their buffers are released
            torch.mps.empty_cache()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # cache release is best-effort and never changes results
        pass


# Unicode hyphens/dashes (U+2010..U+2015, U+2212) -> ASCII "-", and non-breaking spaces (U+00A0, U+202F) -> " ",
# so model text and file names never carry a dash the repo bans or odd whitespace.
_DASHES = str.maketrans({**{chr(c): "-" for c in (*range(0x2010, 0x2016), 0x2212)}, "\u00a0": " ", "\u202f": " "})


def clean_text(s):
    return str(s).translate(_DASHES)


def db(v):
    import math
    return round(20.0 * math.log10(max(float(v), 1e-9)), 1)


def write_json_atomic(path, payload):
    path = Path(path)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1))
    os.replace(tmp, path)


def resample_audio(x, sr_in, sr_out):
    """x: [n] or [n, ch] float array."""
    import numpy as np
    if int(sr_in) == int(sr_out):
        return np.asarray(x, dtype=np.float32)
    try:
        import soxr
        return soxr.resample(x, sr_in, sr_out, quality="VHQ").astype(np.float32)
    except ImportError:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(int(sr_in), int(sr_out))
        return resample_poly(x, int(sr_out) // g, int(sr_in) // g, axis=0).astype(np.float32)


def ffmpeg_bin():
    return os.environ.get("OVERTONE_FFMPEG") or shutil.which("ffmpeg")


def decode_to_wav(src_path, dst_wav, sr=WORK_SR):
    """Decode an upload to stereo float32 WAV at sr. Returns (duration_sec, sr, decoder).

    libsndfile (soundfile) reads WAV/FLAC/OGG/Opus/AIFF/MP3 in-process, so it goes first; ffmpeg runs only for
    containers libsndfile cannot open (M4A/AAC/...). An ffmpeg that is missing or broken (bad dylib, non-zero
    exit) becomes one StageError("decode", ...) naming both reasons.
    """
    import numpy as np
    import soundfile as sf
    src_path, dst_wav = Path(src_path), Path(dst_wav)
    try:
        x, sr_in = sf.read(str(src_path), dtype="float32", always_2d=True)
    except Exception as e:  # libsndfile raises its own error type per format problem
        sf_err = f"{type(e).__name__}: {e}"
    else:
        if not x.size:
            raise StageError("decode", "the upload decodes to zero samples")
        if x.shape[1] == 1:
            x = np.repeat(x, 2, axis=1)
        x = resample_audio(x[:, :2], sr_in, sr)
        sf.write(str(dst_wav), x, sr, subtype="FLOAT")
        return float(x.shape[0] / sr), sr, "soundfile"

    ffmpeg = ffmpeg_bin()
    if not ffmpeg:
        raise StageError("decode", f"soundfile cannot read this file ({sf_err}) and ffmpeg is not on PATH")
    cmd = [ffmpeg, "-y", "-v", "error", "-i", str(src_path), "-ac", "2", "-ar", str(sr), "-c:a", "pcm_f32le", str(dst_wav)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        ff_err = r.stderr.strip()[-400:] if r.returncode != 0 or not dst_wav.is_file() else None
    except (OSError, subprocess.SubprocessError) as e:
        ff_err = f"{type(e).__name__}: {e}"
    if ff_err is not None:
        raise StageError("decode", f"soundfile cannot read this file ({sf_err}); ffmpeg failed too ({ff_err})")
    info = sf.info(str(dst_wav))
    return float(info.duration), int(info.samplerate), "ffmpeg"


def ffmpeg_encode_opus(src, dst, bitrate="96k"):
    """Opus via ffmpeg, for a libsndfile built without Opus. Raises RuntimeError with ffmpeg's reason."""
    ffmpeg = ffmpeg_bin()
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not on PATH")
    cmd = [ffmpeg, "-y", "-v", "error", "-i", str(src), "-c:a", "libopus", "-b:a", bitrate, "-f", "ogg", str(dst)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    except (OSError, subprocess.SubprocessError) as e:
        raise RuntimeError(f"{type(e).__name__}: {e}") from e
    if r.returncode != 0 or not Path(dst).is_file():
        raise RuntimeError(r.stderr.strip()[-400:] or f"exit {r.returncode}")


def peak_rss_gb():
    import resource
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(rss / 2**30 if sys.platform == "darwin" else rss / 2**20, 2)


def now():
    return time.time()
