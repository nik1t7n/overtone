"""Stage: key, bar-by-bar chords with slash bass, per-section energy and the 64-point per-stem energy curve.

Harmony is read from the harmonic stems (guitar + piano + bass + other, never vocals or drums) when the stems
stage ran, else from the harmonic part of the full mix. Constant-Q chroma is averaged per beat, decoded with a
Viterbi HMM over 96 chord templates (12 roots x 8 qualities) plus a no-chord state, then voted per bar. The bass
stem's low chroma names the bass note, which turns inversions into slash chords (G/B, D/F#). The key is the
Krumhansl-Schmuckler profile that best correlates with the song's chroma.
"""
import time
from pathlib import Path

from . import STEM_NAMES, StageError

NOTE_SHARP = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
NOTE_FLAT = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
FLAT_KEYS = {("F", "major"), ("Bb", "major"), ("Eb", "major"), ("Ab", "major"), ("Db", "major"), ("Gb", "major"),
             ("D", "minor"), ("G", "minor"), ("C", "minor"), ("F", "minor"), ("Bb", "minor"), ("Eb", "minor")}
KS_MAJ = (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
KS_MIN = (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)
# (suffix, intervals, prior): triads first, so a plain triad wins over a seventh that only adds a faint tone.
CHORD_SHAPES = (
    ("", (0, 4, 7), 1.00), ("m", (0, 3, 7), 1.00), ("maj7", (0, 4, 7, 11), 0.94), ("m7", (0, 3, 7, 10), 0.95),
    ("7", (0, 4, 7, 10), 0.94), ("sus4", (0, 5, 7), 0.88), ("sus2", (0, 2, 7), 0.88), ("dim", (0, 3, 6), 0.85),
)
HARMONIC_STEMS = ("guitar", "piano", "bass", "other")
SR = 22050
HOP = 512
CURVE_POINTS = 64
SILENT_BELOW_PEAK_DB = 45.0
P_STAY = 0.86  # per-beat chance a chord continues: chords usually last a bar or more
TEMPERATURE = 0.04


def _templates():
    import numpy as np
    labels, mats = [], []
    for r in range(12):
        for suffix, ints, prior in CHORD_SHAPES:
            v = np.zeros(12)
            for i, iv in enumerate(ints):
                v[(r + iv) % 12] = 1.15 if i == 0 else (1.0 if i < 3 else 0.72)
            labels.append((r, suffix, prior, frozenset((r + iv) % 12 for iv in ints)))
            mats.append(v / np.linalg.norm(v))
    return labels, np.stack(mats)


def detect_key(chroma_mean):
    import numpy as np
    cm = np.asarray(chroma_mean, dtype=np.float64)
    cm = cm - cm.mean()
    best, best_score = (0, "major"), -1e9
    for r in range(12):
        for mode, prof in (("major", KS_MAJ), ("minor", KS_MIN)):
            p = np.roll(np.asarray(prof), r)
            p = p - p.mean()
            score = float(np.dot(cm, p) / ((np.linalg.norm(cm) + 1e-9) * np.linalg.norm(p)))
            if score > best_score:
                best, best_score = (r, mode), score
    root, mode = best
    flats = (NOTE_FLAT[root], mode) in FLAT_KEYS
    return f"{(NOTE_FLAT if flats else NOTE_SHARP)[root]} {mode}", flats


def _name(pc, flats):
    return (NOTE_FLAT if flats else NOTE_SHARP)[pc % 12]


def viterbi(log_emit, p_stay=P_STAY):
    """log_emit: [T, K]. Uniform switching HMM; returns the best state path."""
    import numpy as np
    T, K = log_emit.shape
    ls, lw = np.log(p_stay), np.log((1.0 - p_stay) / max(1, K - 1))
    dp = log_emit[0].copy()
    back = np.zeros((T, K), dtype=np.int32)
    for t in range(1, T):
        j = int(np.argmax(dp))
        stay, switch = dp + ls, dp[j] + lw
        use_stay = stay >= switch
        back[t] = np.where(use_stay, np.arange(K), j)
        dp = np.where(use_stay, stay, switch) + log_emit[t]
    path = np.zeros(T, dtype=np.int32)
    path[-1] = int(np.argmax(dp))
    for t in range(T - 1, 0, -1):
        path[t - 1] = back[t, path[t]]
    return path


def grid_period(times, fallback):
    """The grid's normal step: median interval when there are enough of them, else the tempo-derived fallback."""
    import statistics
    gaps = [b - a for a, b in zip(times[:-1], times[1:]) if b > a]
    if len(gaps) >= 3:
        return statistics.median(gaps)
    return fallback


def fill_grid(times, period, duration, max_gap=1.5):
    """Fill the holes a tracker leaves where its cue is missing (beats and downbeats come mostly from drums, so a
    drumless intro, breakdown or tail has none). Every gap wider than max_gap periods gets evenly spaced points:
    between two detected times it is split into round(gap / period) equal parts; before the first and after the
    last it is stepped at the period from the detected point, so the filled grid keeps the detected phase."""
    times = sorted(t for t in times if 0.0 <= t < duration)
    if not times or period <= 0:
        return times
    out = []
    t = times[0] - period
    while t > 0.35 * period:  # a lead-in shorter than that stays a pickup before the first full step
        out.append(t)
        t -= period
    out.reverse()
    for a, b in zip(times[:-1], times[1:]):
        out.append(a)
        if b - a > max_gap * period:
            n = max(1, round((b - a) / period))
            out += [a + (b - a) * k / n for k in range(1, n)]
    out.append(times[-1])
    t = times[-1] + period
    while t < duration - 0.35 * period:
        out.append(t)
        t += period
    return [round(x, 4) for x in out]


def beat_grid(structure, duration):
    """Beat and bar boundaries (seconds) from the structure stage, with gaps filled (see fill_grid), or a grid
    built from bpm, offset and meter when the tracker gave too little."""
    bpm = float(structure.get("bpm") or 120.0)
    bpb = int(str(structure.get("meter") or "4/4").split("/")[0] or 4)
    spb = 60.0 / max(30.0, bpm)
    off = float(structure.get("beat_offset_sec") or 0.0)
    beats = [float(b) for b in (structure.get("beats") or []) if 0 <= float(b) < duration]
    if len(beats) < 4:
        beats = [off + i * spb for i in range(int((duration - off) / spb) + 1)]
    beats = fill_grid(beats, grid_period(beats, spb), duration)
    downbeats = [float(b) for b in (structure.get("downbeats") or []) if 0 <= float(b) < duration]
    if len(downbeats) < 2:
        downbeats = beats[::bpb]
    downbeats = fill_grid(downbeats, grid_period(downbeats, spb * bpb), duration)
    return beats, downbeats


def _load_mono(paths):
    import librosa
    ys = [librosa.load(str(p), sr=SR, mono=True)[0] for p in paths]
    n = min(len(y) for y in ys)
    return sum(y[:n] for y in ys)


def _segments(times, duration):
    edges = sorted({0.0, *[t for t in times if 0.0 < t < duration], duration})
    return [(a, b) for a, b in zip(edges[:-1], edges[1:]) if b - a > 0.05]


def _seg_mean(feat, feat_t, a, b):
    import numpy as np
    m = (feat_t >= a) & (feat_t < b)
    if not np.any(m):
        i = int(np.clip(np.searchsorted(feat_t, (a + b) / 2), 0, feat.shape[-1] - 1))
        return feat[..., i]
    return feat[..., m].mean(axis=-1)


def decode_chords(y_harm, y_bass, structure, duration):
    """Returns (key, chords_by_bar)."""
    import librosa
    import numpy as np

    chroma = librosa.feature.chroma_cqt(y=y_harm, sr=SR, hop_length=HOP, bins_per_octave=36)
    ct = librosa.frames_to_time(np.arange(chroma.shape[1]), sr=SR, hop_length=HOP)
    rms = librosa.feature.rms(y=y_harm, hop_length=HOP)[0]
    rt = librosa.frames_to_time(np.arange(len(rms)), sr=SR, hop_length=HOP)
    bass_c = bass_t = None
    if y_bass is not None and np.sqrt(np.mean(y_bass ** 2)) > 1e-4:
        bass_c = librosa.feature.chroma_cqt(y=y_bass, sr=SR, hop_length=HOP, fmin=librosa.note_to_hz("C1"), n_octaves=3)
        bass_t = librosa.frames_to_time(np.arange(bass_c.shape[1]), sr=SR, hop_length=HOP)

    beats, downbeats = beat_grid(structure, duration)
    segs = _segments(beats, duration)
    seg_chroma = np.stack([_seg_mean(chroma, ct, a, b) for a, b in segs])
    seg_db = np.array([20 * np.log10(_seg_mean(rms[None], rt, a, b)[0] + 1e-9) for a, b in segs])
    silent = seg_db < seg_db.max() - SILENT_BELOW_PEAK_DB
    seg_bass = np.stack([_seg_mean(bass_c, bass_t, a, b) for a, b in segs]) if bass_c is not None else None

    weights = np.array([b - a for a, b in segs]) * (~silent)
    key, flats = detect_key((seg_chroma * weights[:, None]).sum(axis=0) if weights.sum() > 0 else seg_chroma.mean(axis=0))

    labels, T = _templates()
    priors = np.array([lab[2] for lab in labels])
    roots = np.array([lab[0] for lab in labels])
    cn = seg_chroma / (np.linalg.norm(seg_chroma, axis=1, keepdims=True) + 1e-9)
    score = (cn @ T.T) * priors
    if seg_bass is not None:
        bn = seg_bass / (np.linalg.norm(seg_bass, axis=1, keepdims=True) + 1e-9)
        score = score + 0.2 * bn[:, roots]
    n_score = np.where(silent, score.max(axis=1) + 0.5, score.min(axis=1))  # no-chord wins only on silence
    score = np.concatenate([score, n_score[:, None]], axis=1)
    logp = score / TEMPERATURE
    logp = logp - np.logaddexp.reduce(logp, axis=1, keepdims=True)
    path = viterbi(logp)
    n_state = len(labels)

    bars = []
    bar_edges = sorted({0.0, *[d for d in downbeats if 0.0 < d < duration], duration})
    if bar_edges[1] - bar_edges[0] < 0.35 * (bar_edges[2] - bar_edges[1] if len(bar_edges) > 2 else 1.0):
        bar_edges = bar_edges[1:]  # a tiny pickup sliver is not a bar
        bar_edges[0] = 0.0
    centers = np.array([(a + b) / 2 for a, b in segs])
    for i, (a, b) in enumerate(zip(bar_edges[:-1], bar_edges[1:])):
        idx = np.where((centers >= a) & (centers < b))[0]
        if not len(idx):
            continue
        states, counts = np.unique(path[idx], return_counts=True)
        k = int(states[np.argmax(counts)])
        conf = float(np.exp(logp[idx, k]).mean())
        if k == n_state:
            bars.append({"bar": len(bars) + 1, "start_sec": round(a, 3), "end_sec": round(b, 3), "chord": "N",
                         "bass": None, "confidence": round(conf, 2)})
            continue
        r, suffix, _, pcs = labels[k]
        sym, bass_pc = f"{_name(r, flats)}{suffix}", r
        if seg_bass is not None:
            bv = seg_bass[idx].mean(axis=0)
            if bv.max() > 1e-4:
                cand = int(np.argmax(bv))
                if cand != r and cand in pcs and bv[cand] > 1.35 * bv[r]:
                    sym, bass_pc = f"{sym}/{_name(cand, flats)}", cand
        bars.append({"bar": len(bars) + 1, "start_sec": round(a, 3), "end_sec": round(b, 3), "chord": sym,
                     "bass": _name(bass_pc, flats), "confidence": round(conf, 2)})
    return key, bars


def section_progression(symbols, cap=8):
    """Bar chords of one section -> its loop: consecutive repeats dropped, then the shortest repeating cycle."""
    seq = []
    for s in symbols:
        if s and s != "N" and (not seq or seq[-1] != s):
            seq.append(s)
    for p in range(1, len(seq) + 1):
        if sum(seq[i] == seq[i % p] for i in range(len(seq))) >= 0.85 * len(seq):
            return seq[:min(p, cap)]
    return seq[:cap]


def rms_windows(y, n_points=CURVE_POINTS):
    import numpy as np
    y = np.asarray(y, dtype=np.float64)
    edges = np.linspace(0, len(y), n_points + 1).astype(int)
    return np.array([np.sqrt(np.mean(y[a:b] ** 2)) if b > a else 0.0 for a, b in zip(edges[:-1], edges[1:])])


def to_unit(values, ref_peak, floor_db=48.0):
    """Amplitude -> [0, 1] on a dB scale: ref_peak maps to 1, ref_peak - floor_db to 0, lightly smoothed."""
    import numpy as np
    d = 20 * np.log10(np.asarray(values) + 1e-12)
    top = 20 * np.log10(ref_peak + 1e-12)
    v = np.clip((d - (top - floor_db)) / floor_db, 0.0, 1.0)
    if len(v) >= 3:
        v = np.convolve(np.pad(v, 1, mode="edge"), [0.25, 0.5, 0.25], mode="valid")
    return [round(float(x), 3) for x in v]


def energy_map(y_full, stem_ys, sections, duration):
    """64-point total and per-stem curves in [0, 1], plus per-section energy 20..100."""
    import numpy as np
    total = rms_windows(y_full)
    curve = {"points": CURVE_POINTS, "total": to_unit(total, total.max()), "stems": {}}
    stem_w = {n: rms_windows(y) for n, y in stem_ys.items()}
    if stem_w:
        peak = max(float(w.max()) for w in stem_w.values())
        curve["stems"] = {n: to_unit(stem_w[n], peak) for n in STEM_NAMES if n in stem_w}

    sec_rms = []
    for s in sections:
        a = int(s["start_sec"] / max(duration, 1e-9) * len(y_full))
        b = int(s["end_sec"] / max(duration, 1e-9) * len(y_full))
        seg = y_full[a:b]
        sec_rms.append(float(np.sqrt(np.mean(np.asarray(seg, dtype=np.float64) ** 2))) if len(seg) else 0.0)
    out = []
    if sec_rms:  # no smoothing across sections: each one keeps its own level, loudest = 100
        d = 20 * np.log10(np.asarray(sec_rms) + 1e-12)
        units = np.clip((d - (d.max() - 30.0)) / 30.0, 0.0, 1.0)
        out = [{**s, "energy": int(round(20 + 80 * float(u)))} for s, u in zip(sections, units)]
    return curve, out


def run(wav_path, structure, stem_wavs=None, duration=None, backend="chroma"):
    backend = (backend or "chroma").strip().lower()
    if backend == "off":
        return {"backend": "off", "key": None, "chords_by_bar": [], "sections": list(structure.get("sections") or []),
                "energy_curve": {"points": CURVE_POINTS, "total": [], "stems": {}}, "skipped": True}
    if backend not in ("chroma", "chroma-hmm"):
        raise StageError("chords", f"unknown chords backend {backend!r} (expected chroma or off)")
    try:
        import librosa
        import numpy  # noqa: F401
    except ImportError as e:
        raise StageError("chords", f"librosa/numpy are not installed in this Python ({e}). Run `make setup-deconstruct`.") from e

    t0 = time.time()
    stem_wavs = {k: v for k, v in (stem_wavs or {}).items() if v and Path(v).is_file()}
    y_full = librosa.load(str(wav_path), sr=SR, mono=True)[0]
    duration = float(duration or len(y_full) / SR)
    harm = [stem_wavs[k] for k in HARMONIC_STEMS if k in stem_wavs]
    if harm:
        y_harm, source = _load_mono(harm), "stems"
    else:
        y_harm, source = librosa.effects.harmonic(y_full), "mix"
    y_bass = _load_mono([stem_wavs["bass"]]) if "bass" in stem_wavs else None

    key, bars = decode_chords(y_harm, y_bass, structure, duration)
    stem_ys = {n: _load_mono([stem_wavs[n]]) for n in STEM_NAMES if n in stem_wavs}
    curve, sections = energy_map(y_full, stem_ys, list(structure.get("sections") or []), duration)
    for sec in sections:
        mids = [b["chord"] for b in bars if sec["start_sec"] <= (b["start_sec"] + b["end_sec"]) / 2 < sec["end_sec"]]
        sec["chords"] = section_progression(mids)
    return {
        "backend": "chroma",
        "source": source,
        "key": key,
        "chords_by_bar": bars,
        "sections": sections,
        "energy_curve": curve,
        "elapsed_sec": round(time.time() - t0, 2),
    }
