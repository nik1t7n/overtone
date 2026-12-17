"""Stage: editable MIDI layers from the stems with YourMT3+ (multi-instrument transcription).

Each active non-vocal stem (guitar, piano, bass, other, drums) is transcribed on its own, then mapped onto the
Song IR: notes[].start and notes[].dur are in beats counted from audio time 0.0 s (beat = sec * bpm / 60),
snapped to a grid that passes through beat_offset_sec so notes lock to the downbeats; drumHits[].step is in
16th steps from 0.0 s. Stems whose active_ratio is below MIN_ACTIVE_RATIO are skipped (no ghost notes).

Strict policy: a YourMT3 failure raises StageError("midi", ...). With OVERTONE_DECONSTRUCT_ALLOW_FALLBACK=1 the
stage instead returns a chord sketch built from the chords stage (block chords + bass roots, no drums) and an
explicit fallback record.
"""
import contextlib
import os
import sys
import tempfile
import time
from pathlib import Path

from . import (StageError, allow_fallback as env_allow_fallback, fallback_record, free_torch_memory, log, models_dir,
               pick_device, resample_audio, yourmt3_dir)

MIN_ACTIVE_RATIO = 0.03
GLITCH_BEATS = 0.05
MAX_NOTES_PER_LAYER = 4000
MAX_HITS = 8000
TRANSCRIBE_ORDER = ("drums", "bass", "guitar", "piano", "other")

# Overtone's DRUM_VOICES (web/studio/drums.js): kick, snare, clap, rim, ch, oh, crash, ride, perc, tom.
GM_DRUM_VOICE = {
    35: "kick", 36: "kick",
    38: "snare", 40: "snare",
    37: "rim", 39: "clap",
    42: "ch", 44: "ch", 46: "oh",
    49: "crash", 52: "crash", 55: "crash", 57: "crash",
    51: "ride", 59: "ride",
    53: "perc",
    41: "tom", 43: "tom", 45: "tom", 47: "tom", 48: "tom", 50: "tom",
}
DRUM_VOICES = ("kick", "snare", "clap", "rim", "ch", "oh", "crash", "ride", "perc", "tom")

# Stem -> Song IR layer. The instrument is picked from the General MIDI program YourMT3 hears (see
# instrument_for); "default" is used when the stem's programs fall outside its family.
STEM_LAYERS = {
    "guitar": {"id": "midi-guitar", "name": "Guitar (MIDI)", "role": "chords", "default": "postpunk_guitar", "family": range(24, 32)},
    "piano": {"id": "midi-piano", "name": "Piano (MIDI)", "role": "chords", "default": "piano", "family": range(0, 24)},
    "bass": {"id": "midi-bass", "name": "Bass (MIDI)", "role": "bass", "default": "rockbass", "family": range(32, 40)},
    "other": {"id": "midi-other", "name": "Other (MIDI)", "role": "melody", "default": "strings", "family": range(0, 128)},
    "drums": {"id": "midi-drums", "name": "Drums (MIDI)", "role": "drums", "instrument": "drums", "drumKit": "rock"},
}

# General MIDI program -> Overtone instrument id (the inverse of web/studio/soundfont.js GM_PROGRAMS, with each
# GM family filled in by its nearest Overtone voice).
_GM_RANGES = (
    (0, 4, "piano"), (4, 6, "epiano"), (6, 8, "piano"), (8, 12, "fmbell"), (12, 16, "marimba"),
    (16, 18, "organ"), (18, 19, "rock_organ"), (19, 24, "organ"),
    (24, 25, "pluck"), (25, 26, "steel_guitar"), (26, 27, "jazz_guitar"), (27, 29, "eguitar"),
    (29, 30, "rock_guitar"), (30, 31, "metal_guitar"), (31, 32, "rock_guitar"),
    (32, 36, "rockbass"), (36, 38, "funkbass"), (38, 40, "synthbass"),
    (40, 41, "violin"), (41, 42, "violin"), (42, 44, "cello"), (44, 46, "strings"), (46, 47, "harp"),
    (47, 48, "strings"), (48, 52, "strings"), (52, 56, "choir"), (56, 61, "brass"), (61, 62, "brass"),
    (62, 64, "synthbrass"), (64, 72, "sax"), (72, 80, "flute"), (80, 81, "lead"), (81, 82, "supersaw"),
    (82, 88, "lead"), (88, 89, "juno"), (89, 90, "juno"), (90, 91, "poly"), (91, 96, "juno"),
    (96, 104, "juno"), (104, 107, "pluck"), (107, 108, "koto"), (108, 109, "kalimba"), (109, 112, "flute"),
    (112, 120, "marimba"), (120, 128, "juno"),
)

# YourMT3 checkpoints (exp ids in the Hugging Face Space) and the model flags each was trained with.
_MOE = ["-tk", "mc13_full_plus_256", "-dec", "multi-t5", "-nl", "26", "-enc", "perceiver-tf", "-sqr", "1", "-ff", "moe",
        "-wf", "4", "-nmoe", "8", "-kmoe", "2", "-act", "silu", "-epe", "rope", "-rp", "1", "-ac", "spec", "-hop", "300",
        "-atc", "1"]
CHECKPOINT_ARGS = {
    "mc13_256_g4_all_v7_mt3f_sqr_rms_moe_wf4_n8k2_silu_rope_rp_b80_ps2": _MOE,
    "mc13_256_g4_all_v7_mt3f_sqr_rms_moe_wf4_n8k2_silu_rope_rp_b36_nops": _MOE,
    "notask_all_cross_v6_xk2_amp0811_gm_ext_plus_nops_b72": [],
}
PREFERRED_EXP = "mc13_256_g4_all_v7_mt3f_sqr_rms_moe_wf4_n8k2_silu_rope_rp_b80_ps2"


def instrument_for(stem, programs):
    """programs: {gm_program: weight}. The heaviest program inside the stem's family picks the voice."""
    spec = STEM_LAYERS[stem]
    fam = [(w, p) for p, w in programs.items() if p in spec["family"]]
    if not fam:
        return spec["default"]
    prog = max(fam)[1]
    for lo, hi, inst in _GM_RANGES:
        if lo <= prog < hi:
            return inst
    return spec["default"]


def snap(beat, origin, subdiv):
    return origin + round((beat - origin) * subdiv) / subdiv


def quantize_notes(raw, bpm, beat_offset_sec=0.0, subdiv=4, mono=False, velocity_of=None):
    """raw: [{onset, offset, pitch, velocity}] in seconds -> Song IR notes [{pitch, start, dur, vel}] in beats."""
    k = float(bpm) / 60.0
    origin = float(beat_offset_sec) * k
    step = 1.0 / subdiv
    notes = []
    for n in raw:
        on, off = float(n["onset"]) * k, float(n["offset"]) * k
        if off - on < GLITCH_BEATS:
            continue
        s, e = snap(on, origin, subdiv), snap(off, origin, subdiv)
        s = max(0.0, s)
        e = max(e, s + step)
        v = int(n.get("velocity") or 0)
        if v <= 1 and velocity_of is not None:  # the model did not predict loudness: read it from the stem
            v = velocity_of(float(n["onset"]))
        notes.append({"pitch": max(0, min(127, int(n["pitch"]))), "start": s, "dur": e - s,
                      "vel": max(1, min(127, v if v > 1 else 96))})

    merged = []  # same pitch touching or overlapping after the snap -> one note
    for n in sorted(notes, key=lambda x: (x["pitch"], x["start"])):
        last = merged[-1] if merged and merged[-1]["pitch"] == n["pitch"] else None
        if last and n["start"] <= last["start"] + last["dur"] + GLITCH_BEATS:
            end = max(last["start"] + last["dur"], n["start"] + n["dur"])
            last["dur"] = end - last["start"]
            last["vel"] = max(last["vel"], n["vel"])
        else:
            merged.append(dict(n))
    merged.sort(key=lambda x: (x["start"], x["pitch"]))

    if mono:  # one note at a time: the lowest at each onset, cut where the next one starts
        by_start = {}
        for n in merged:
            if n["start"] not in by_start or n["pitch"] < by_start[n["start"]]["pitch"]:
                by_start[n["start"]] = n
        merged = [by_start[s] for s in sorted(by_start)]
        for a, b in zip(merged[:-1], merged[1:]):
            a["dur"] = max(step, min(a["dur"], b["start"] - a["start"]))

    if len(merged) > MAX_NOTES_PER_LAYER:  # keep the loudest and longest, in time order
        keep = sorted(merged, key=lambda x: (x["vel"], x["dur"]), reverse=True)[:MAX_NOTES_PER_LAYER]
        merged = sorted(keep, key=lambda x: (x["start"], x["pitch"]))
    return [{"pitch": n["pitch"], "start": round(n["start"], 4), "dur": round(n["dur"], 4), "vel": n["vel"]}
            for n in merged]


def drum_hits(raw, bpm, velocity_of=None):
    """raw drum notes (GM pitches, seconds) -> [{step, drum, vel}] in 16th steps from 0.0 s, one hit per voice/step."""
    k = float(bpm) / 15.0
    best = {}
    for n in raw:
        voice = GM_DRUM_VOICE.get(int(n["pitch"]), "perc")
        step = max(0, int(round(float(n["onset"]) * k)))
        v = int(n.get("velocity") or 0)
        if v <= 1 and velocity_of is not None:
            v = velocity_of(float(n["onset"]))
        v = max(1, min(127, v if v > 1 else 100))
        key = (step, voice)
        if key not in best or v > best[key]:
            best[key] = v
    hits = [{"step": s, "drum": d, "vel": v} for (s, d), v in best.items()]
    hits.sort(key=lambda h: (h["step"], DRUM_VOICES.index(h["drum"])))
    return hits[:MAX_HITS]


def build_layer(stem, raw_notes, bpm, beat_offset_sec, subdiv=4, velocity_of=None):
    spec = STEM_LAYERS[stem]
    base = {"id": spec["id"], "stem": stem, "name": spec["name"], "role": spec["role"]}
    if stem == "drums":
        hits = drum_hits([n for n in raw_notes if n.get("is_drum", True)], bpm, velocity_of)
        return {**base, "instrument": "drums", "drumKit": spec["drumKit"], "notes": [], "drumHits": hits}
    pitched = [n for n in raw_notes if not n.get("is_drum")]
    programs = {}
    for n in pitched:
        p = int(n.get("program", -1))
        programs[p] = programs.get(p, 0.0) + max(0.0, float(n["offset"]) - float(n["onset"]))
    notes = quantize_notes(pitched, bpm, beat_offset_sec, subdiv, mono=(stem == "bass"), velocity_of=velocity_of)
    return {**base, "instrument": instrument_for(stem, programs), "drumKit": None, "notes": notes, "drumHits": []}


def loudness_velocity(wav_path):
    """A velocity reader from the stem's own envelope: 100 Hz RMS, mapped from (peak - 36 dB .. peak) to 40..127."""
    import numpy as np
    import soundfile as sf
    y, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    y = y.mean(axis=1)
    hop = max(1, sr // 100)
    n = len(y) // hop
    if not n:
        return lambda t: 96
    env = 20 * np.log10(np.sqrt(np.mean(y[: n * hop].reshape(n, hop) ** 2, axis=1)) + 1e-9)
    peak = float(env.max())

    def vel(t):
        i = int(t * 100)
        seg = env[max(0, i): min(n, i + 8)]  # the 80 ms after the onset
        u = (float(seg.max()) - (peak - 36.0)) / 36.0 if len(seg) else 0.5
        return int(round(40 + 87 * max(0.0, min(1.0, u))))
    return vel


# ---------------------------------------------------------------------------------------------- YourMT3 runtime

def find_checkpoint():
    """<models_dir>/yourmt3/logs/<project>/<exp>/checkpoints/*.ckpt, the PS MoE model first. Git LFS pointers skipped."""
    roots = [models_dir() / "yourmt3", yourmt3_dir() / "amt" / "logs"]
    found = []
    for root in roots:
        if root.is_dir():
            found += [p for p in root.rglob("*.ckpt") if p.stat().st_size > 1_000_000]
    if not found:
        raise FileNotFoundError(f"no YourMT3 checkpoint under {roots[0]} (run `make setup-deconstruct`)")
    found.sort(key=lambda p: (PREFERRED_EXP not in str(p), p.parent.parent.name not in CHECKPOINT_ARGS, str(p)))
    return found[0]


@contextlib.contextmanager
def _yourmt3_workdir(ckpt):
    """YourMT3 resolves checkpoints as ./amt/logs/<project>/<exp>/checkpoints/<name>: give it a private cwd."""
    exp_dir = ckpt.parent.parent
    logs_root = exp_dir.parent.parent
    old = os.getcwd()
    with tempfile.TemporaryDirectory(prefix="ymt3-") as tmp:
        (Path(tmp) / "amt").mkdir()
        os.symlink(logs_root, Path(tmp) / "amt" / "logs")
        os.chdir(tmp)
        try:
            yield
        finally:
            os.chdir(old)


def load_yourmt3(device):
    repo = yourmt3_dir()
    if not (repo / "model_helper.py").is_file():
        raise FileNotFoundError(f"YourMT3 code not found at {repo} (set OVERTONE_DECONSTRUCT_YOURMT3_DIR)")
    for p in (str(repo / "amt" / "src"), str(repo)):
        if p not in sys.path:
            sys.path.insert(0, p)
    ckpt = find_checkpoint()
    exp_id, project = ckpt.parent.parent.name, ckpt.parent.parent.parent.name
    if exp_id not in CHECKPOINT_ARGS:
        raise RuntimeError(f"unknown YourMT3 checkpoint {exp_id}; known: {sorted(CHECKPOINT_ARGS)}")
    args = [f"{exp_id}@{ckpt.name}", "-p", project, *CHECKPOINT_ARGS[exp_id], "-pr", "16" if device == "cuda" else "32"]
    import transformers
    if int(transformers.__version__.split(".")[0]) >= 5:
        raise RuntimeError(f"YourMT3+ needs transformers 4.x (its T5 KV cache), this Python has {transformers.__version__}; "
                           "point OVERTONE_DECONSTRUCT_YOURMT3_PYTHON at its own env (make setup-deconstruct creates it)")
    with _yourmt3_workdir(ckpt):
        from model_helper import load_model_checkpoint
        model = load_model_checkpoint(args=args, device="cpu")
    return model.to(device).eval(), exp_id


def transcribe(model, wav_path, device):
    """One stem -> [{onset, offset, pitch, velocity, program, is_drum}] in seconds (YourMT3's own post-processing)."""
    import numpy as np
    import soundfile as sf
    import torch
    from utils.audio import slice_padded_array
    from utils.event2note import merge_zipped_note_events_and_ties_to_notes
    from utils.note2event import mix_notes

    cfg = model.audio_cfg
    y, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    y = resample_audio(y.mean(axis=1), sr, int(cfg["sample_rate"]))
    segs = slice_padded_array(y[None, :], cfg["input_frames"], cfg["input_frames"])
    x = torch.from_numpy(np.asarray(segs, dtype=np.float32)).to(device).unsqueeze(1)
    with torch.no_grad():
        pred, _ = model.inference_file(bsz=8, audio_segments=x)
    starts = [cfg["input_frames"] * i / cfg["sample_rate"] for i in range(x.shape[0])]
    per_ch = []
    for ch in range(model.task_manager.num_decoding_channels):
        zipped, _, _ = model.task_manager.detokenize_list_batches([a[:, ch, :] for a in pred], starts, return_events=True)
        notes_ch, _ = merge_zipped_note_events_and_ties_to_notes(zipped)
        per_ch.append(notes_ch)
    inv = getattr(model, "midi_output_inverse_vocab", None) or {}
    out = []
    for n in mix_notes(per_ch):
        prog = int(n.program) if n.is_drum else int(inv.get(n.program, [n.program])[0])
        out.append({"onset": float(n.onset), "offset": float(n.offset), "pitch": int(n.pitch),
                    "velocity": int(n.velocity), "program": prog, "is_drum": bool(n.is_drum)})
    del x, pred
    return out


def _active(stems_meta, name):
    for s in stems_meta or []:
        if s.get("name") == name:
            return float(s.get("active_ratio") or 0.0) >= MIN_ACTIVE_RATIO
    return True


def chord_sketch(chords_by_bar, bpm, beat_offset_sec):
    """Fallback layers from the chords stage: a block-chord layer and a root bass layer, on the same beat grid."""
    from .chords import NOTE_FLAT, NOTE_SHARP, CHORD_SHAPES
    names = {n: i for i, n in enumerate(NOTE_SHARP)} | {n: i for i, n in enumerate(NOTE_FLAT)}
    shapes = {s: ints for s, ints, _ in CHORD_SHAPES}
    raw_c, raw_b = [], []
    for bar in chords_by_bar or []:
        sym = str(bar.get("chord") or "N")
        if sym == "N":
            continue
        head = sym.split("/")[0]
        root = head[:2] if head[:2] in names else head[:1]
        if root not in names:
            continue
        ints = shapes.get(head[len(root):], (0, 4, 7))
        a, b = float(bar["start_sec"]), float(bar["end_sec"])
        r = names[root]
        base = 60 + r if r < 7 else 48 + r  # roots C..F# voiced from C4, G..B from G3
        raw_c += [{"onset": a, "offset": b, "pitch": base + iv, "velocity": 80} for iv in ints]
        bass = names.get(bar.get("bass") or root, r)
        raw_b.append({"onset": a, "offset": b, "pitch": 36 + bass, "velocity": 90})
    layers = []
    if raw_c:
        layers.append({**build_layer("piano", raw_c, bpm, beat_offset_sec), "id": "midi-chords", "name": "Chords (sketch)"})
    if raw_b:
        layers.append({**build_layer("bass", raw_b, bpm, beat_offset_sec), "name": "Bass (sketch)"})
    return layers


def split_mix_notes(raw):
    """Full-mix transcription -> {stem: notes} by General MIDI family (used when the stems stage is off)."""
    out = {}
    for n in raw:
        p = int(n.get("program", 0))
        stem = ("drums" if n.get("is_drum") else "bass" if 32 <= p < 40 else "guitar" if 24 <= p < 32
                else "piano" if 0 <= p < 8 else "other")
        out.setdefault(stem, []).append(n)
    return out


def _apply_audio_feedback(stem_name, raw_notes, wav_path, bpm):
    """Run audio-feedback MIDI refinement when wav_path is a readable WAV stem."""
    if not raw_notes or not wav_path or not Path(wav_path).is_file():
        return raw_notes, None
    try:
        from .audio_feedback import refine_stem_notes
        refined = refine_stem_notes(raw_notes, wav_path, bpm, is_drums=(stem_name == "drums"))
        return refined["notes"], refined["metrics"]
    except (OSError, ValueError) as e:
        log(f"midi: audio-feedback skipped for {stem_name} ({e})")
        return raw_notes, None


def transcribe_layers(stem_wavs, stems_meta, bpm, offset, subdiv=4, device=None, mix_wav=None, on_stem=None):
    """YourMT3+ on the active stems (or the mix) -> Song IR layers. Raises on any failure; run() decides what follows."""
    stem_wavs = {k: v for k, v in (stem_wavs or {}).items() if v and Path(v).is_file()}
    targets = [n for n in TRANSCRIBE_ORDER if n in stem_wavs and _active(stems_meta, n)]
    skipped = [n for n in TRANSCRIBE_ORDER if n in stem_wavs and n not in targets]
    device = pick_device(device)
    model = None
    refinement = {}
    try:
        model, exp_id = load_yourmt3(device)
        layers = []
        if stem_wavs:
            for i, name in enumerate(targets):
                if on_stem:
                    on_stem(name, i, len(targets))
                raw = transcribe(model, stem_wavs[name], device)
                raw, metrics = _apply_audio_feedback(name, raw, stem_wavs[name], bpm)
                if metrics is not None:
                    refinement[name] = metrics
                layer = build_layer(name, raw, bpm, offset, subdiv, velocity_of=loudness_velocity(stem_wavs[name]))
                if layer["notes"] or layer["drumHits"]:
                    layers.append(layer)
                log(f"midi: {name} -> {len(layer['notes'])} notes, {len(layer['drumHits'])} hits")
        else:  # stems off: YourMT3 is multi-instrument, so the mix splits into layers by GM family
            if on_stem:
                on_stem("mix", 0, 1)
            by_stem = split_mix_notes(transcribe(model, mix_wav, device))
            vel = loudness_velocity(mix_wav)
            for name in TRANSCRIBE_ORDER:
                if by_stem.get(name):
                    raw_part, metrics = _apply_audio_feedback(name, by_stem[name], mix_wav, bpm)
                    if metrics is not None:
                        refinement[name] = metrics
                    layer = build_layer(name, raw_part, bpm, offset, subdiv, velocity_of=vel)
                    if layer["notes"] or layer["drumHits"]:
                        layers.append(layer)
    finally:
        del model
        free_torch_memory()
    return {"model": exp_id, "device": device, "layers": layers, "skipped_stems": skipped, "refinement": refinement}


# ---------------------------------------------------------------------------------------- isolated YourMT3 env

PROGRESS_PREFIX = "MIDI_PROGRESS "
_children = set()


def yourmt3_python():
    """The Python that runs YourMT3+, when it is not this one: OVERTONE_DECONSTRUCT_YOURMT3_PYTHON, else a sibling
    venv-yourmt3 next to the active venv. YourMT3+ needs transformers 4.x while Music Flamingo needs 5.x."""
    env = os.environ.get("OVERTONE_DECONSTRUCT_YOURMT3_PYTHON", "").strip()
    cand = Path(env).expanduser() if env else None
    if cand is None and sys.prefix != sys.base_prefix:
        sibling = Path(sys.prefix).parent / "venv-yourmt3" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        cand = sibling if sibling.is_file() else None
    if cand is None:
        return None
    if not cand.is_file():
        raise StageError("midi", f"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON={cand} does not exist")
    # Unresolved paths on purpose: two venvs' python links usually resolve to the same base interpreter, yet each
    # venv brings its own site-packages (transformers 4 vs 5).
    return None if os.path.abspath(cand) == os.path.abspath(sys.executable) else str(cand)


def terminate_children():
    """Stop a running YourMT3 subprocess (the worker calls this on cancel, before it exits)."""
    for p in list(_children):
        try:
            p.terminate()
            p.wait(timeout=3)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass


def _transcribe_in_subprocess(python, stem_wavs, stems_meta, bpm, offset, subdiv, device, mix_wav, on_stem):
    """Same transcribe_layers(), in YourMT3's own env. JSON in, JSON out through a temp dir; stderr streams through.
    When the child exits, the OS takes back all of its RAM and MPS memory."""
    import json
    import subprocess
    from . import REPO_ROOT
    with tempfile.TemporaryDirectory(prefix="ymt3-job-") as tmp:
        args_path, out_path = Path(tmp) / "args.json", Path(tmp) / "result.json"
        args_path.write_text(json.dumps({"stem_wavs": stem_wavs, "stems_meta": stems_meta, "bpm": bpm, "offset": offset,
                                         "subdiv": subdiv, "device": device, "mix_wav": str(mix_wav) if mix_wav else None}))
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(REPO_ROOT), os.environ.get("PYTHONPATH", "")]).rstrip(os.pathsep)}
        env.pop("OVERTONE_DECONSTRUCT_YOURMT3_PYTHON", None)  # the child runs YourMT3 itself
        log(f"midi: YourMT3+ in its own env ({python})")
        p = subprocess.Popen([python, "-m", "workers.deconstruct.midi", "--args", str(args_path), "--out", str(out_path)],
                             cwd=str(REPO_ROOT), env=env, stdout=subprocess.PIPE, text=True)
        _children.add(p)
        try:
            with p.stdout:
                for line in p.stdout:
                    if line.startswith(PROGRESS_PREFIX) and on_stem:
                        name, i, n = line[len(PROGRESS_PREFIX):].split()
                        on_stem(name, int(i), int(n))
            code = p.wait()
        finally:
            _children.discard(p)
        result = json.loads(out_path.read_text()) if out_path.is_file() else None
    if not result or not result.get("ok"):
        why = (result or {}).get("error") or f"exited with code {code} and no result"
        raise RuntimeError(f"YourMT3 subprocess: {why}")
    return result["result"]


def run(stem_wavs, stems_meta, structure, backend="yourmt3", device=None, allow_fallback=None, chords_by_bar=None,
        subdiv=None, on_stem=None, mix_wav=None):
    backend = (backend or "yourmt3").strip().lower()
    if backend == "off":
        return {"backend": "off", "layers": [], "skipped": True}
    if backend != "yourmt3":
        raise StageError("midi", f"unknown midi backend {backend!r} (expected yourmt3 or off)")
    allow = env_allow_fallback() if allow_fallback is None else bool(allow_fallback)
    bpm = float(structure.get("bpm") or 120.0)
    offset = float(structure.get("beat_offset_sec") or 0.0)
    subdiv = int(subdiv or os.environ.get("OVERTONE_DECONSTRUCT_MIDI_GRID") or 4)
    stem_wavs = {k: str(v) for k, v in (stem_wavs or {}).items() if v and Path(v).is_file()}
    t0 = time.time()
    if not stem_wavs and not (mix_wav and Path(mix_wav).is_file()):
        return _fallback_or_raise("no audio to transcribe", allow, chords_by_bar, bpm, offset, None)

    python = yourmt3_python()
    try:
        if python:
            out = _transcribe_in_subprocess(python, stem_wavs, stems_meta, bpm, offset, subdiv, device, mix_wav, on_stem)
        else:
            out = transcribe_layers(stem_wavs, stems_meta, bpm, offset, subdiv, device, mix_wav, on_stem)
    except StageError:
        raise
    except Exception as e:
        reason = f"YourMT3 failed: {type(e).__name__}: {e}"
        if isinstance(e, ImportError):
            reason = f"YourMT3 dependencies are missing in this Python ({e}). Run `make setup-deconstruct`."
        return _fallback_or_raise(reason, allow, chords_by_bar, bpm, offset, e)
    return {"backend": "yourmt3", **out, "refinement": out.get("refinement") or {},
            "env": "isolated" if python else "in-process", "grid": f"1/{subdiv * 4}",
            "fallback": None, "elapsed_sec": round(time.time() - t0, 2)}


def _fallback_or_raise(reason, allow, chords_by_bar, bpm, offset, cause):
    if not allow:
        raise StageError("midi", reason) from cause
    if not chords_by_bar:
        raise StageError("midi", f"{reason}; the chord-sketch fallback needs the chords stage, which produced nothing") from cause
    log(f"midi: explicit fallback yourmt3 -> chord-sketch ({reason})")
    return {"backend": "chord-sketch", "layers": chord_sketch(chords_by_bar, bpm, offset), "skipped_stems": [],
            "fallback": fallback_record("midi", "yourmt3", "chord-sketch", reason)}


def main(argv=None):
    """python -m workers.deconstruct.midi --args ARGS.json --out RESULT.json (run by _transcribe_in_subprocess)."""
    import argparse
    import json
    ap = argparse.ArgumentParser(description="YourMT3+ transcription for one deconstruct job")
    ap.add_argument("--args", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    req = json.loads(Path(a.args).read_text())

    def on_stem(name, i, n):
        print(f"{PROGRESS_PREFIX}{name} {i} {n}", flush=True)
    try:
        res = {"ok": True, "result": transcribe_layers(req["stem_wavs"], req.get("stems_meta"), req["bpm"], req["offset"],
                                                       req.get("subdiv") or 4, req.get("device"), req.get("mix_wav"), on_stem)}
    except Exception as e:
        res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    tmp = Path(a.out).with_suffix(".tmp")
    tmp.write_text(json.dumps(res))
    os.replace(tmp, a.out)
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
