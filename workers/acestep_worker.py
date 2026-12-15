#!/usr/bin/env python3
"""One ACE-Step 1.5 job (lego, repaint or cover) in a fresh process: load, generate, write, exit.

Run by server/sidecar.py with the ACE-Step venv, one process per job, so nothing stays in memory between jobs.
Usage: acestep_worker.py JOB_DIR   (JOB_DIR/request.json in, JOB_DIR/audio.ogg + audio.flac + meta.json out)
OVERTONE_ACESTEP_ROOT is the ACE-Step install: its checkpoints/ folder and the ACE-Step-1.5 source (either in an
ACE-Step-1.5/ subfolder or the root itself). Without it the worker looks next to this file.

lego:    a new instrument track generated to fit the source audio (the track alone, same length as the source
         excerpt), for the UI to mix over the original.
repaint: the source song with [start_sec, end_sec] regenerated. Only a context window around the region goes
         through the model (cost scales with the audio length the DiT sees), and only the region itself, with short
         crossfades, is pasted back, so the rest of the song stays bit for bit.
cover:   the source (or a start_sec + duration excerpt of it) re-performed in the caption's style by the native
         ACE-Step 1.5 cover task, keeping melody, structure and timing. New lyrics give a 1-to-1 lyrics swap or
         parody; strength (0.0-1.0, default 0.72) sets how closely it follows the source audio.
"""
import json
import os
import resource
import sys
import time
import traceback
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ["HF_HUB_OFFLINE"] = "1"  # every weight is already in checkpoints/; never download at run time

ROOT = Path(os.environ.get("OVERTONE_ACESTEP_ROOT") or Path(__file__).resolve().parent).expanduser().resolve()
REPO = ROOT / "ACE-Step-1.5" if (ROOT / "ACE-Step-1.5").is_dir() else ROOT
sys.path.insert(0, str(REPO))

import numpy as np
import soundfile as sf

SR = 48000
CONTEXT_SEC = 10.0   # audio kept on each side of a repaint region so the model hears what it must join
XFADE_SEC = 0.05     # equal-power crossfade where the repainted region meets the original
OPUS_LEVEL = 0.83    # ~96 kbps stereo, same as the stems
CEILING = 10 ** (-1 / 20)  # -1 dBFS peak ceiling for anything the model writes
LAYER_BELOW_MIX_DB = 6.0  # starting level of a new lego layer under the song it was made for
COVER_STRENGTH = 0.72     # default pull of the source audio on a cover: keeps the melody, frees the arrangement

# The words the UI uses -> ACE-Step's lego track names (acestep.constants.TRACK_NAMES)
TRACKS = {
    "woodwinds": "woodwinds", "brass": "brass", "fx": "fx", "synth": "synth", "strings": "strings",
    "percussion": "percussion", "keyboard": "keyboard", "keys": "keyboard", "piano": "keyboard",
    "guitar": "guitar", "bass": "bass", "drums": "drums", "backing_vocals": "backing_vocals",
    "vocals": "vocals",
}


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def load_audio(path):
    x, sr = sf.read(path, dtype="float32", always_2d=True)
    x = np.repeat(x, 2, axis=1) if x.shape[1] == 1 else x[:, :2]
    if sr != SR:
        import soxr
        x = soxr.resample(x, sr, SR, quality="VHQ").astype(np.float32)
    return x


def write_outputs(job, y):
    y = np.clip(y, -1.0, 1.0).astype(np.float32)
    sf.write(job / ".audio.flac.tmp", y, SR, format="FLAC", subtype="PCM_24")
    sf.write(job / ".audio.ogg.tmp", y, SR, format="OGG", subtype="OPUS", compression_level=OPUS_LEVEL)
    os.replace(job / ".audio.flac.tmp", job / "audio.flac")
    os.replace(job / ".audio.ogg.tmp", job / "audio.ogg")


def level_hint(task, out, excerpt):
    """Loudness of the result and of the song audio it was made for, so the UI can set a starting fader.

    The base model writes a lego layer several dB above the whole mix (measured +6.6 dB); a single new part usually
    sits below the mix, so the hint puts it LAYER_BELOW_MIX_DB under the excerpt. The audio itself is untouched."""
    rms = lambda z: 10 * np.log10(max(float(np.mean(z.astype(np.float64) ** 2)), 1e-18))
    hint = {"rms_db": round(rms(out), 1), "context_rms_db": round(rms(excerpt), 1)}
    if task == "lego":
        hint["suggested_gain_db"] = round(min(0.0, hint["context_rms_db"] - LAYER_BELOW_MIX_DB - hint["rms_db"]), 1)
    return hint


def make_handler(model_name, device, use_mlx_dit=True):
    from acestep.handler import AceStepHandler

    dit = AceStepHandler()
    # The upstream pre-check downloads the turbo DiT and the 1.7B LM when they are missing; these jobs need neither,
    # so check only what this run loads (offline: a missing file is an error, never a download).
    dit._ensure_models_present = lambda **kw: None
    status, ok = dit.initialize_service(project_root=str(ROOT), config_path=model_name, device=device,
                                        use_mlx_dit=use_mlx_dit)
    if not ok:
        raise RuntimeError(status)
    log(status)
    return dit, status


def main():
    job = Path(sys.argv[1])
    req = json.loads((job / "request.json").read_text())
    t0 = time.time()
    task = req["task"]
    model_name = req.get("model") or "acestep-v15-xl-base"
    device = req.get("device") or "mps"
    src = load_audio(job / req["src_file"])
    song_len = src.shape[0] / SR

    if task in ("lego", "cover"):
        start = max(0.0, float(req.get("start_sec") or 0.0))
        dur = float(req.get("duration") or (song_len - start))
        end = min(song_len, start + dur)
        if end - start < 1.0:
            raise ValueError(f"the excerpt {start:.2f}-{end:.2f} s is shorter than a second (song is {song_len:.2f} s)")
        excerpt = src[int(start * SR):int(end * SR)]
        region = None
    elif task == "repaint":
        rs, re_ = float(req["start_sec"]), float(req["end_sec"])
        if not (0 <= rs < re_ <= song_len + 1e-3):
            raise ValueError(f"repaint window {rs}-{re_} s is outside the song (0-{song_len:.2f} s)")
        start, end = max(0.0, rs - CONTEXT_SEC), min(song_len, re_ + CONTEXT_SEC)
        excerpt = src[int(start * SR):int(end * SR)]
        region = (rs - start, re_ - start)
    else:
        raise ValueError(f"unknown task {task}")
    excerpt_file = job / "excerpt.wav"
    sf.write(excerpt_file, excerpt, SR, subtype="FLOAT")

    from acestep.inference import GenerationConfig, GenerationParams, generate_music
    from acestep.constants import TASK_INSTRUCTIONS

    t_prep = time.time()
    dit, status = make_handler(model_name, device, use_mlx_dit=req.get("mlx_dit", True))
    t_load = time.time()

    lyrics = req.get("lyrics") or ""
    common = dict(
        src_audio=str(excerpt_file),
        caption=req.get("caption") or req.get("prompt") or "",
        lyrics=lyrics,
        instrumental=bool(req["instrumental"]) if req.get("instrumental") is not None else not lyrics.strip(),
        bpm=req.get("bpm"),
        keyscale=req.get("key") or "",
        inference_steps=int(req.get("steps") or 50),
        guidance_scale=float(req.get("cfg") or 7.0),
        seed=int(req.get("seed") if req.get("seed") is not None else -1),
        thinking=False,
        # Upstream normalizes every output to -1 dBFS. A lego layer must keep the level the model gave it relative to
        # the song, and a repaint region must match the untouched audio around it, so keep the raw level.
        enable_normalization=False,
        use_cot_metas=False, use_cot_caption=False, use_cot_language=False,
    )
    if task == "lego":
        track = TRACKS.get((req.get("stem_role") or "").lower().strip())
        if not track:
            raise ValueError(f"stem_role must be one of {sorted(TRACKS)}")
        params = GenerationParams(
            task_type="lego",
            instruction=TASK_INSTRUCTIONS["lego"].format(TRACK_NAME=track),
            repainting_start=0.0, repainting_end=-1,
            **common,
        )
    elif task == "cover":
        params = GenerationParams(
            task_type="cover",
            instruction=TASK_INSTRUCTIONS["cover"],
            audio_cover_strength=float(req.get("strength", COVER_STRENGTH)),
            # A cover is a whole new performance, not a layer or a splice, so the usual -1 dBFS normalization fits.
            **dict(common, enable_normalization=True),
        )
    else:
        params = GenerationParams(
            task_type="repaint",
            instruction=TASK_INSTRUCTIONS["repaint"],
            repainting_start=region[0], repainting_end=region[1],
            chunk_mask_mode="explicit",
            **common,
        )
    config = GenerationConfig(batch_size=1, use_random_seed=params.seed < 0, audio_format="flac")
    result = generate_music(dit, None, params, config, save_dir=None)
    if not result.success or not result.audios:
        raise RuntimeError(result.error or "generation returned no audio")
    a = result.audios[0]
    y = a["tensor"].float().cpu().numpy().T  # [n, 2]
    if a["sample_rate"] != SR:
        import soxr
        y = soxr.resample(y, a["sample_rate"], SR, quality="VHQ").astype(np.float32)
    t_gen = time.time()
    if os.environ.get("OVERTONE_SAVE_RAW"):  # debugging: the model output before any splice
        sf.write(job / "raw.flac", np.clip(y, -1, 1), SR, format="FLAC", subtype="PCM_24")

    gain_db = 0.0
    if task in ("lego", "cover"):
        out = y
        offset = start
        peak = float(np.abs(out).max())
        if peak > CEILING:  # attenuate only: the layer keeps the level the model gave it, minus any clipping
            gain_db = 20 * np.log10(CEILING / peak)
            out = out * (CEILING / peak)
    else:
        # Paste only the repainted region back into the original song, with equal-power crossfades.
        out = src.copy()
        a0, a1 = int(region[0] * SR), int(region[1] * SR)  # region inside the excerpt
        g0 = int(start * SR)                               # excerpt start inside the song
        x = int(XFADE_SEC * SR)
        lo, hi = max(0, a0 - x), min(y.shape[0], a1 + x)
        w = np.ones(hi - lo, dtype=np.float32)
        ramp = np.sin(np.linspace(0, np.pi / 2, x, dtype=np.float32))
        w[: a0 - lo] = ramp[-(a0 - lo):] if a0 > lo else w[:0]
        if hi - a1 > 0:
            w[-(hi - a1):] = ramp[::-1][: hi - a1]
        seg_new, seg_old = y[lo:hi], out[g0 + lo:g0 + hi]
        if req.get("match_loudness", True):
            # The base model writes a repainted region several dB hotter than the audio it replaces (measured +5 to
            # +8 dB on MLX and on the PyTorch MPS path alike, at CFG 3-7), which is a jump in the middle of a song.
            # Keep the replaced section's loudness; match_loudness=false keeps the model's level.
            rms = lambda z: float(np.sqrt(np.mean(z.astype(np.float64) ** 2)) + 1e-12)
            g = rms(src[g0 + a0:g0 + a1]) / rms(y[a0:a1])
            seg_new = seg_new * g
            gain_db = 20 * np.log10(g)
        peak = float(np.abs(seg_new).max())
        if peak > CEILING:
            seg_new = seg_new * (CEILING / peak)
            gain_db += 20 * np.log10(CEILING / peak)
        n = min(len(seg_new), len(seg_old))
        ww = w[:n, None]
        out[g0 + lo:g0 + lo + n] = seg_old[:n] * np.sqrt(1 - ww ** 2) + seg_new[:n] * ww
        offset = 0.0
    write_outputs(job, out)
    t_end = time.time()

    meta = {
        "status": "ready",
        "task": task,
        "model": model_name,
        "device": device,
        "backend": status.splitlines()[:12],
        "duration": round(out.shape[0] / SR, 3),
        "offset_sec": round(offset, 3),
        "gain_db": round(float(gain_db), 2),
        "model_audio_sec": round(excerpt.shape[0] / SR, 3),
        "peak_db": round(20 * np.log10(max(float(np.abs(out).max()), 1e-9)), 1),
        **level_hint(task, out, excerpt),
        "seed": a["params"].get("seed") if isinstance(a.get("params"), dict) else None,
        "timing_sec": {
            "prepare": round(t_prep - t0, 2),
            "load": round(t_load - t_prep, 2),
            "generate": round(t_gen - t_load, 2),
            "write": round(t_end - t_gen, 2),
            "total": round(t_end - t0, 2),
        },
        "peak_rss_gb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**30, 2),
    }
    (job / "meta.json").write_text(json.dumps(meta, indent=1))
    excerpt_file.unlink(missing_ok=True)
    print(json.dumps(meta), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        job = Path(sys.argv[1])
        (job / "error.json").write_text(json.dumps({"status": "error", "error": f"{type(e).__name__}: {e}",
                                                    "trace": traceback.format_exc()[-4000:]}))
        traceback.print_exc()
        sys.exit(1)
