"""Stage: BPM, beats, downbeats, meter and functional sections (All-In-One neural analyzer, allin1_infer).

When the stems stage already ran, its six stems are folded into the four stems allin1 was trained on
(bass, drums, vocals, other = guitar + piano + other) and passed as direct stems input, so allin1 skips its own
Demucs pass. Without stems, allin1 runs its documented full pipeline on the mix.

Strict policy: if allin1 fails and fallback is not allowed, raises StageError("structure", ...). With
OVERTONE_DECONSTRUCT_ALLOW_FALLBACK=1 it falls back to a librosa beat tracker and returns an explicit
"fallback" record.
"""
import contextlib
import inspect
import time
from pathlib import Path

from . import (WORK_SR, StageError, allow_fallback as env_allow_fallback, fallback_record, free_torch_memory, log,
               models_dir, pick_device)

LABEL_NAMES = {
    "intro": "Intro", "start": "Intro", "verse": "Verse", "pre-chorus": "Pre", "prechorus": "Pre", "pre": "Pre",
    "chorus": "Chorus", "bridge": "Bridge", "solo": "Solo", "inst": "Instrumental", "break": "Break",
    "outro": "Outro", "end": "Outro",
}


def normalize_backend(name):
    b = (name or "allin1").strip().lower()
    if b in ("allin1", "all-in-one", "allinone", "allin1-infer"):
        return "allin1"
    if b in ("librosa", "off"):
        return b
    raise StageError("structure", f"unknown structure backend {name!r} (expected allin1, librosa or off)")


def tempo_stats(beats):
    """(bpm, confidence) from beat times: median inter-beat interval and how steady it is (1 = metronomic)."""
    import numpy as np
    b = np.asarray([x for x in beats if x is not None], dtype=np.float64)
    if len(b) < 3:
        return None, 0.0
    ibi = np.diff(b)
    ibi = ibi[ibi > 0.15]
    if not len(ibi):
        return None, 0.0
    med = float(np.median(ibi))
    spread = float(np.median(np.abs(ibi - med)) / med)  # robust relative deviation
    return round(60.0 / med, 2), round(max(0.0, min(1.0, 1.0 - 4.0 * spread)), 2)


def beats_per_bar(beats, downbeats):
    import numpy as np
    if len(downbeats) < 2 or len(beats) < 4:
        return 4
    counts = [sum(1 for b in beats if a - 0.05 <= b < c - 0.05) for a, c in zip(downbeats[:-1], downbeats[1:])]
    counts = [c for c in counts if 2 <= c <= 7]
    return int(np.median(counts)) if counts else 4


def clean_sections(raw_segments, bpm, duration, downbeats, bpb=4):
    """Raw (start, end, label) segments -> contiguous Overtone sections with integer bars and exact seconds."""
    sec_per_bar = 60.0 / max(40.0, min(240.0, float(bpm or 120))) * bpb
    min_len = max(1.0, 0.5 * sec_per_bar)
    merged = []
    for seg in sorted(raw_segments, key=lambda s: float(s["start"])):
        s, e = max(0.0, float(seg["start"])), min(duration, float(seg["end"]))
        if e - s < min_len:
            continue
        label = str(seg.get("label") or "section").strip().lower()
        name = LABEL_NAMES.get(label, label.replace("_", " ").title() or "Section")
        if merged and merged[-1]["name"] == name:
            merged[-1]["end_sec"] = e
        else:
            merged.append({"label": label, "name": name, "start_sec": s, "end_sec": e})
    if not merged:
        merged = [{"label": "song", "name": "Song", "start_sec": 0.0, "end_sec": duration}]
    # Contiguous cover of the whole track: dropped slivers are absorbed by their neighbours.
    merged[0]["start_sec"] = 0.0
    for a, b in zip(merged[:-1], merged[1:]):
        b["start_sec"] = a["end_sec"]
    merged[-1]["end_sec"] = max(merged[-1]["end_sec"], duration)

    out, seen = [], {}
    for m in merged:
        if downbeats and len(downbeats) >= 4:
            n_db = sum(1 for d in downbeats if m["start_sec"] - 0.15 <= d < m["end_sec"] - 0.15)
            bars = n_db or round((m["end_sec"] - m["start_sec"]) / sec_per_bar)
        else:
            bars = round((m["end_sec"] - m["start_sec"]) / sec_per_bar)
        base = m["name"].lower().replace(" ", "-")
        n = seen.get(base, 0) + 1
        seen[base] = n
        out.append({
            "id": base if n == 1 else f"{base}-{n}",
            "name": m["name"] if n == 1 else f"{m['name']} {n}",
            "label": m["label"],
            "bars": int(max(1, bars)),
            "start_sec": round(m["start_sec"], 3),
            "end_sec": round(m["end_sec"], 3),
        })
    return out


def assemble(backend, device, beats, downbeats, raw_segments, duration, bpm_hint=None):
    beats = [round(float(b), 4) for b in beats]
    downbeats = [round(float(b), 4) for b in downbeats]
    bpm, conf = tempo_stats(beats)
    bpm = float(bpm or bpm_hint or 120.0)
    bpb = beats_per_bar(beats, downbeats)
    bar_len = 60.0 / bpm * bpb
    first = downbeats[0] if downbeats else (beats[0] if beats else 0.0)
    return {
        "backend": backend,
        "device": device,
        "bpm": round(bpm, 2),
        "bpm_confidence": conf,
        "meter": f"{bpb}/4",
        "beat_offset_sec": round(first % bar_len if bar_len > 0 else first, 4),
        "beats": beats,
        "downbeats": downbeats,
        "sections": clean_sections(raw_segments, bpm, duration, downbeats, bpb),
        "fallback": None,
    }


@contextlib.contextmanager
def _hf_cache(path):
    """Point huggingface_hub downloads at <models_dir>/allin1 for the call only (allin1 passes no cache_dir)."""
    path.mkdir(parents=True, exist_ok=True)
    try:
        from huggingface_hub import constants
    except ImportError:
        yield
        return
    old = constants.HF_HUB_CACHE
    constants.HF_HUB_CACHE = str(path)
    try:
        yield
    finally:
        constants.HF_HUB_CACHE = old


def _fold_stems_for_allin1(stem_wavs, dst_dir):
    """Six BS-RoFormer stems -> allin1's four (mono int16 at 44.1 kHz, the format its own Demucs path feeds madmom)."""
    import numpy as np
    import soundfile as sf
    from . import resample_audio
    dst_dir.mkdir(parents=True, exist_ok=True)
    groups = {"bass": ["bass"], "drums": ["drums"], "vocals": ["vocals"], "other": ["guitar", "piano", "other"]}
    out = {}
    for name, parts in groups.items():
        acc = None
        for p in parts:
            y, sr = sf.read(str(stem_wavs[p]), dtype="float32", always_2d=True)
            y = resample_audio(y.mean(axis=1), sr, WORK_SR)
            acc = y if acc is None else acc[: min(len(acc), len(y))] + y[: min(len(acc), len(y))]
        path = dst_dir / f"{name}.wav"
        sf.write(str(path), np.clip(acc, -1.0, 1.0), WORK_SR, subtype="PCM_16")
        out[name] = str(path)
    return out


def allin1_device(device):
    """all-in-one-infer 3.1.0 rejects 'mps' ('Device mps is not supported'). Its model is small (about 23 MB) and
    runs in seconds on an Apple Silicon CPU, so on a Mac it runs on 'cpu' by design."""
    return "cpu" if device == "mps" else device


def _run_allin1(wav_path, work_dir, duration, stem_wavs, device):
    import allin1_infer

    device = allin1_device(device)
    work_dir = Path(work_dir)
    kwargs = {"device": device, "demix_dir": str(work_dir / "allin1_demix"), "spec_dir": str(work_dir / "allin1_spec"),
              "keep_byproducts": False, "multiprocess": False, "model": "harmonix-all"}
    if stem_wavs and all(k in stem_wavs for k in ("bass", "drums", "vocals", "guitar", "piano", "other")):
        stems4 = _fold_stems_for_allin1(stem_wavs, work_dir / "allin1_stems")
        kwargs["stems_input"] = allin1_infer.StemsInput(identifier="track", **{k: Path(v) for k, v in stems4.items()})
        source = "stems"
    else:
        kwargs["paths"] = str(wav_path)
        source = "mix"
    accepted = set(inspect.signature(allin1_infer.analyze).parameters)
    kwargs = {k: v for k, v in kwargs.items() if k in accepted}
    log(f"structure: allin1 on {device} from {source}")
    with _hf_cache(models_dir() / "allin1"):
        res = allin1_infer.analyze(**kwargs)
    if isinstance(res, list):
        res = res[0]
    segs = [{"start": float(s.start), "end": float(s.end), "label": str(s.label)} for s in (res.segments or [])]
    out = assemble("allin1", device, res.beats or [], res.downbeats or [], segs, duration, bpm_hint=res.bpm)
    out["source"] = source
    return out


def _run_librosa(wav_path, duration):
    import librosa
    import numpy as np
    y, sr = librosa.load(str(wav_path), sr=22050, mono=True)
    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
    beats = [float(t) for t in librosa.frames_to_time(beat_frames, sr=sr)]
    # Downbeats: the beat phase (0..3) whose onsets are strongest on average.
    onset = librosa.onset.onset_strength(y=y, sr=sr)
    strength = [float(onset[min(len(onset) - 1, f)]) for f in beat_frames]
    phase = int(np.argmax([np.mean(strength[p::4]) if strength[p::4] else 0.0 for p in range(4)])) if strength else 0
    downbeats = beats[phase::4]

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=12)
    feat = np.vstack([librosa.util.normalize(chroma), librosa.util.normalize(mfcc)])
    k = max(3, min(8, round(duration / 28.0)))
    bounds = librosa.segment.agglomerative(feat, k=k)
    times = sorted({0.0, *[float(t) for t in librosa.frames_to_time(bounds, sr=sr) if 2.0 < t < duration - 2.0], duration})
    rms = librosa.feature.rms(y=y)[0]
    rms_t = librosa.frames_to_time(np.arange(len(rms)), sr=sr)
    seg_e = [float(np.mean(rms[(rms_t >= a) & (rms_t < b)])) if np.any((rms_t >= a) & (rms_t < b)) else 0.0
             for a, b in zip(times[:-1], times[1:])]
    hi = max(seg_e) if seg_e and max(seg_e) > 0 else 1.0
    segs = []
    for i, (a, b) in enumerate(zip(times[:-1], times[1:])):
        rel = seg_e[i] / hi
        lbl = ("intro" if i == 0 and rel < 0.72 else "outro" if i == len(seg_e) - 1 and rel < 0.72
               else "chorus" if rel >= 0.80 else "verse")
        segs.append({"start": a, "end": b, "label": lbl})
    return assemble("librosa", "cpu", beats, downbeats, segs, duration, bpm_hint=float(np.atleast_1d(tempo)[0]))


def run(wav_path, work_dir, duration, backend="allin1", stem_wavs=None, device=None, allow_fallback=None):
    backend = normalize_backend(backend)
    allow = env_allow_fallback() if allow_fallback is None else bool(allow_fallback)
    if backend == "off":
        out = assemble("off", None, [], [], [], duration, bpm_hint=120.0)
        out["skipped"] = True
        return out
    t0 = time.time()
    if backend == "librosa":
        out = _run_librosa(wav_path, duration)
    else:
        device = pick_device(device)
        try:
            out = _run_allin1(wav_path, work_dir, duration, stem_wavs, device)
        except ImportError as e:
            err = f"all-in-one-infer is not installed in this Python ({e}). Run `make setup-deconstruct`."
            out = _fallback_or_raise(err, wav_path, duration, allow, e)
        except Exception as e:
            out = _fallback_or_raise(f"allin1 failed on {device}: {type(e).__name__}: {e}", wav_path, duration, allow, e)
        finally:
            free_torch_memory()
    out["elapsed_sec"] = round(time.time() - t0, 2)
    return out


def _fallback_or_raise(reason, wav_path, duration, allow, cause):
    if not allow:
        raise StageError("structure", reason) from cause
    log(f"structure: explicit fallback allin1 -> librosa ({reason})")
    out = _run_librosa(wav_path, duration)
    out["fallback"] = fallback_record("structure", "allin1", "librosa", reason)
    return out
