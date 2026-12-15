#!/usr/bin/env python3
"""One-shot Demucs htdemucs_6s separation: load, separate, write six OGG/Opus stems, exit.

Run by server/sidecar.py in a fresh process per song so no model stays in memory when idle.
Weights come from OVERTONE_DEMUCS_WEIGHTS (a folder of Demucs .th/.yaml files) when it is set, otherwise from
Demucs's own download cache.
Usage: stems_worker.py IN.wav OUT_DIR
Prints one JSON line (the meta) on stdout; everything else goes to stderr.
"""
import json
import os
import resource
import sys
import time
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "1")  # demucs .th files are pickles (sha256 prefix in the name)

import numpy as np
import soundfile as sf
import soxr
import torch

WEIGHTS = Path(os.environ["OVERTONE_DEMUCS_WEIGHTS"]).expanduser() if os.environ.get("OVERTONE_DEMUCS_WEIGHTS") else None
MODEL = "htdemucs_6s"
OUT_SR = 48000  # Opus only takes 8/12/16/24/48 kHz, and ACE Music songs are 48 kHz
# libsndfile writes Opus at a constant bitrate set by compression_level (measured: 513 kbps at 0, ~50 kbps less per 0.1;
# VBR modes fail in this build). 0.83 gives ~96 kbps per stereo stem, the usual near-transparent point for Opus music.
OPUS_LEVEL = float(os.environ.get("STEMS_OPUS_LEVEL", "0.83"))


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def resample(x, sr_in, sr_out):  # x: [n, ch]
    if sr_in == sr_out:
        return x.astype(np.float32)
    return soxr.resample(x, sr_in, sr_out, quality="VHQ").astype(np.float32)


def db(v):
    return round(20 * np.log10(max(float(v), 1e-9)), 1)


def main():
    src, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    x, sr = sf.read(src, dtype="float32", always_2d=True)
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    x = x[:, :2]
    duration = x.shape[0] / sr

    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    model = get_model(MODEL, repo=WEIGHTS) if WEIGHTS else get_model(MODEL)
    model.eval()
    msr = model.samplerate
    t_load = time.time()

    mix = torch.from_numpy(resample(x, sr, msr).T.copy())  # [2, n]
    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    mix_n = (mix - mean) / std
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    with torch.no_grad():
        try:
            out = apply_model(model, mix_n[None], device=device, shifts=1, split=True, overlap=0.25, progress=False)
        except Exception as e:  # an op MPS cannot run: the CPU gives the same result, slower
            log(f"demucs on {device} failed ({type(e).__name__}: {e}); retrying on CPU")
            device = "cpu"
            out = apply_model(model, mix_n[None], device="cpu", shifts=1, split=True, overlap=0.25, progress=False)
    out = (out[0] * std + mean).cpu().numpy()  # [sources, 2, n]
    t_sep = time.time()

    def encode(item):  # libsndfile releases the GIL, so the six encodes run in parallel
        name, s = item
        y = resample(s.T, msr, OUT_SR)
        tmp = out_dir / f".{name}.ogg.tmp"
        sf.write(tmp, y, OUT_SR, format="OGG", subtype="OPUS", compression_level=OPUS_LEVEL)
        os.replace(tmp, out_dir / f"{name}.ogg")
        rms_db = db(np.sqrt(np.mean(y.astype(np.float64) ** 2)))
        return {
            "name": name,
            "peak_db": db(np.abs(y).max()),
            "rms_db": rms_db,
            "active": bool(rms_db > -50.0),  # below this the stem is bleed, not an instrument the song has
            "bytes": (out_dir / f"{name}.ogg").stat().st_size,
        }

    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(len(model.sources)) as pool:
        stems = list(pool.map(encode, zip(model.sources, out)))
    t_end = time.time()

    meta = {
        "status": "ready",
        "model": MODEL,
        "device": device,
        "duration": round(duration, 3),
        "sample_rate": OUT_SR,
        "format": "ogg/opus",
        "opus_compression_level": OPUS_LEVEL,
        "stems": stems,
        "timing_sec": {
            "load": round(t_load - t0, 2),
            "separate": round(t_sep - t_load, 2),
            "encode": round(t_end - t_sep, 2),
            "total": round(t_end - t0, 2),
        },
        "peak_rss_gb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**30, 2),  # bytes on macOS
        "created": time.time(),
    }
    tmp = out_dir / ".meta.json.tmp"
    tmp.write_text(json.dumps(meta, indent=1))
    os.replace(tmp, out_dir / "meta.json")
    print(json.dumps(meta), flush=True)


if __name__ == "__main__":
    main()
