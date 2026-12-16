"""Stage: 6-stem separation with BS-RoFormer-SW (default) or Demucs htdemucs_6s (only when asked for by name).

Strict policy: when the backend is bs-roformer, a failure raises StageError("stems", ...). It never falls back
to Demucs. Writes stems/<name>.ogg (Opus) and stems/<name>.flac at 48 kHz stereo for the studio, plus 44.1 kHz
WAV copies in the work dir for the downstream structure, chord and MIDI stages.
"""
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import (OPUS_LEVEL, OUT_SR, STEM_NAMES, WORK_SR, StageError, db, env_flag, ffmpeg_encode_opus,
               free_torch_memory, log, models_dir, pick_device, resample_audio)

BACKENDS = ("bs-roformer", "demucs", "off")
ACTIVE_FRAME_DB = -45.0  # a 100 ms frame quieter than this is bleed or silence, not the instrument playing


def normalize_backend(name):
    b = (name or "bs-roformer").strip().lower().replace("_", "-")
    if b in ("bs-roformer", "roformer", "bsroformer"):
        return "bs-roformer"
    if b in ("demucs", "htdemucs", "htdemucs-6s"):
        return "demucs"
    if b == "off":
        return "off"
    raise StageError("stems", f"unknown stems backend {name!r} (expected one of {', '.join(BACKENDS)})")


def stem_stats(y, sr):
    """peak_db, rms_db and active_ratio (share of 100 ms frames above ACTIVE_FRAME_DB) for a [n, ch] array."""
    import numpy as np
    y = np.asarray(y, dtype=np.float64)
    mono = y.mean(axis=1) if y.ndim == 2 else y
    hop = max(1, int(sr * 0.1))
    n = len(mono) // hop
    if n:
        frames = mono[: n * hop].reshape(n, hop)
        frame_db = 20.0 * np.log10(np.sqrt(np.mean(frames ** 2, axis=1)) + 1e-12)
        active = float(np.mean(frame_db > ACTIVE_FRAME_DB))
    else:
        active = 0.0
    return {
        "peak_db": db(np.abs(y).max() if y.size else 0.0),
        "rms_db": db(np.sqrt(np.mean(y ** 2)) if y.size else 0.0),
        "active_ratio": round(active, 3),
    }


def _write_stem(name, arr, msr, stems_dir, wav_dir):
    """arr: [2, n] float at msr. Writes ogg + flac at 48 kHz and a 44.1 kHz work wav."""
    import numpy as np
    import soundfile as sf
    y = np.asarray(arr, dtype=np.float32).T
    if y.ndim == 1:
        y = np.stack([y, y], axis=1)
    if y.shape[1] == 1:
        y = np.repeat(y, 2, axis=1)
    y = y[:, :2]

    wav_path = wav_dir / f"{name}.wav"
    sf.write(str(wav_path), resample_audio(y, msr, WORK_SR), WORK_SR, subtype="FLOAT")

    y48 = resample_audio(y, msr, OUT_SR)
    flac = stems_dir / f"{name}.flac"
    tmp = stems_dir / f".{name}.flac.tmp"
    sf.write(str(tmp), np.clip(y48, -1.0, 1.0), OUT_SR, format="FLAC", subtype="PCM_16")
    os.replace(tmp, flac)
    tmp = stems_dir / f".{name}.ogg.tmp"
    try:
        sf.write(str(tmp), y48, OUT_SR, format="OGG", subtype="OPUS", compression_level=OPUS_LEVEL)
    except Exception as e:  # a libsndfile without Opus: same 48 kHz Opus from ffmpeg, else a clear error
        tmp.unlink(missing_ok=True)
        log(f"stems: libsndfile could not write Opus ({e}); encoding {name}.ogg with ffmpeg")
        try:
            ffmpeg_encode_opus(flac, tmp)
        except RuntimeError as fe:
            raise StageError("stems", f"cannot write {name}.ogg: libsndfile ({e}), ffmpeg ({fe})") from fe
    os.replace(tmp, stems_dir / f"{name}.ogg")

    return {"name": name, "ogg": f"stems/{name}.ogg", "flac": f"stems/{name}.flac", **stem_stats(y48, OUT_SR),
            "wav_path": str(wav_path)}


def _read_mix(wav_path, sr_out):
    import numpy as np
    import soundfile as sf
    x, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    return resample_audio(x[:, :2], sr, sr_out).T.copy()  # [2, n]


def _demix_track_safe(config, model, mix, device):
    """Bit-exact overlap-add matching bs_roformer.demix_track, but keeps the full-track result/counter buffers on CPU
    and synchronizes per chunk via .cpu() so Apple Silicon MPS never piles up dozens of unsynchronized GPU command
    buffers and segfaults on long tracks."""
    import numpy as np
    import torch
    import torch.nn.functional as F

    if hasattr(config.inference, "chunk_size"):
        C = int(config.inference.chunk_size)
    elif hasattr(config, "audio") and hasattr(config.audio, "chunk_size"):
        C = int(config.audio.chunk_size)
    else:
        C = 588800
    N = int(config.inference.num_overlap)
    step = max(1, C // N)
    fade = C // 10
    border = C - step

    orig_len = mix.shape[1]
    padded = orig_len > 2 * border and border > 0
    if padded:
        mix = F.pad(mix, (border, border), mode="reflect")

    windowing = torch.ones(C, dtype=torch.float32)
    if fade > 0:
        windowing[:fade] *= torch.linspace(0.0, 1.0, fade)
        windowing[-fade:] *= torch.linspace(1.0, 0.0, fade)

    instruments = ([config.training.target_instrument] if config.training.target_instrument is not None
                   else list(config.training.instruments))
    result = torch.zeros((len(instruments),) + tuple(mix.shape), dtype=torch.float32)
    counter = torch.zeros((len(instruments),) + tuple(mix.shape), dtype=torch.float32)

    total_length = mix.shape[1]
    i = 0
    with torch.no_grad():
        while i < total_length:
            part = mix[:, i:i + C]
            length = part.shape[-1]
            if length < C:
                if length > C // 2 + 1:
                    part = F.pad(part, (0, C - length), mode="reflect")
                else:
                    part = F.pad(part, (0, C - length, 0, 0), mode="constant", value=0.0)
            x = model(part.unsqueeze(0).to(device))[0].detach().to("cpu", dtype=torch.float32)
            w = windowing.clone()
            if i == 0 and fade > 0:
                w[:fade] = 1.0
            elif i + C >= total_length and fade > 0:
                w[-fade:] = 1.0
            result[..., i:i + length] += x[..., :length] * w[:length]
            counter[..., i:i + length] += w[:length]
            i += step

    estimated = (result / counter.clamp_min(1e-8)).numpy()
    np.nan_to_num(estimated, copy=False, nan=0.0)
    if padded:
        estimated = estimated[..., border:-border]
    return {k: v for k, v in zip(instruments, estimated)}


def _separate_bs_roformer(wav_path, device):
    """Returns ({name: [2, n]}, model_sr, meta). Raises on any failure; the caller turns it into StageError."""
    import torch
    import yaml
    from ml_collections import ConfigDict
    import bs_roformer
    from bs_roformer.inference import SafeLoaderWithTuple

    t0 = time.time()
    root = models_dir() / "bs-roformer"
    root.mkdir(parents=True, exist_ok=True)
    ckpt_path, cfg_path = bs_roformer.ensure_model_assets(
        bs_roformer.DEFAULT_MODEL, models_dir=root, download_missing=env_flag("OVERTONE_DECONSTRUCT_ALLOW_DOWNLOAD"))
    with open(cfg_path, encoding="utf-8") as f:
        config = ConfigDict(yaml.load(f, Loader=SafeLoaderWithTuple))
    model = bs_roformer.get_model_from_config("bs_roformer", config)
    state = torch.load(str(ckpt_path), map_location="cpu", weights_only=False)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    model.load_state_dict(state)
    model.eval().to(device)
    t_load = time.time()

    audio_cfg = getattr(config, "audio", None)
    msr = int(getattr(audio_cfg, "sample_rate", WORK_SR) or WORK_SR) if audio_cfg is not None else WORK_SR
    mix = torch.from_numpy(_read_mix(wav_path, msr))
    log(f"stems: bs-roformer separating {mix.shape[1] / msr:.1f}s on {device}")
    try:
        res = _demix_track_safe(config, model, mix, device)
    finally:
        del model
        free_torch_memory()
    t_sep = time.time()
    out = {str(k).lower(): v for k, v in res.items()}
    meta = {"model": str(bs_roformer.DEFAULT_MODEL), "load_sec": round(t_load - t0, 2), "separate_sec": round(t_sep - t_load, 2)}
    return out, msr, meta


def _separate_demucs(wav_path, device):
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    t0 = time.time()
    weights = os.environ.get("OVERTONE_DEMUCS_WEIGHTS")
    model = get_model("htdemucs_6s", repo=Path(weights).expanduser()) if weights else get_model("htdemucs_6s")
    model.eval()
    msr = model.samplerate
    t_load = time.time()
    mix = torch.from_numpy(_read_mix(wav_path, msr))
    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    try:
        with torch.no_grad():
            out = apply_model(model, ((mix - mean) / std)[None], device=device, shifts=1, split=True, overlap=0.25,
                              progress=False)
        out = (out[0] * std + mean).cpu().numpy()
        names = list(model.sources)
    finally:
        del model
        free_torch_memory()
    meta = {"model": "htdemucs_6s", "load_sec": round(t_load - t0, 2), "separate_sec": round(time.time() - t_load, 2)}
    return {n: out[i] for i, n in enumerate(names)}, msr, meta


def run(wav_path, job_dir, work_dir, backend="bs-roformer", device=None):
    """Separate the mix into the six stems. Returns a dict with stems metadata and work wav paths."""
    backend = normalize_backend(backend)
    if backend == "off":
        return {"backend": "off", "stems": [], "wav_paths": {}, "skipped": True}
    device = pick_device(device)
    stems_dir = Path(job_dir) / "stems"
    wav_dir = Path(work_dir) / "stems_wav"
    stems_dir.mkdir(parents=True, exist_ok=True)
    wav_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    separate = _separate_bs_roformer if backend == "bs-roformer" else _separate_demucs
    try:
        sep, msr, meta = separate(wav_path, device)
    except StageError:
        raise
    except ImportError as e:
        raise StageError("stems", f"{backend} is not installed in this Python ({e}). Run `make setup-deconstruct`.") from e
    except Exception as e:
        raise StageError("stems", f"{backend} separation failed on {device}: {type(e).__name__}: {e}") from e

    missing = [n for n in STEM_NAMES if n not in sep]
    if missing:
        raise StageError("stems", f"{backend} returned {sorted(sep)}; missing stems {missing}")

    t_enc = time.time()
    with ThreadPoolExecutor(len(STEM_NAMES)) as pool:  # libsndfile releases the GIL
        stems = list(pool.map(lambda n: _write_stem(n, sep[n], msr, stems_dir, wav_dir), STEM_NAMES))
    sep.clear()  # drop the separated arrays before the next stage loads its model
    wav_paths = {s["name"]: s.pop("wav_path") for s in stems}
    return {
        "backend": backend,
        "model": meta.get("model"),
        "device": device,
        "sample_rate": OUT_SR,
        "stems": stems,
        "wav_paths": wav_paths,
        "timing_sec": {"load": meta.get("load_sec"), "separate": meta.get("separate_sec"),
                       "encode": round(time.time() - t_enc, 2), "total": round(time.time() - t0, 2)},
    }
