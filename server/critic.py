"""The music self-critic: a fast deterministic audit of a Song IR before the AI Producer sees it.

critique_song_ir(ir) -> {"score": 0..100, "ok": bool, "issues": [...], "summary": str, "clashes": n}
Checks, all on the notes themselves (no audio, no model):
  - out-of-scale notes per melodic layer, against the song key (minor also allows the raised 6th and 7th)
  - harsh minor-second / minor-ninth clashes between the bass and the layers above it while both sound
  - low-register mud: 3 or more distinct pitches below MIDI 48 (C3) sounding at one onset, across layers
  - a flat energy arc: sections without a real lift (section energy when given, else note density x velocity)
  - empty or silent layers, and a layer sum loud enough to clip the bus
Each issue: {kind, severity: high|medium|low, message, fix, layer?, section?, count?}. The studio injects the
issues into the producer prompt only when there are some, and shows the summary as one trace line.
Typical songs take well under 10 ms.
"""
import re

LOW_REGISTER = 48          # C3: chords below this turn to mud
MUD_MIN_NOTES = 3
MUD_MIN_ONSETS = 2         # one muddy hit is a choice, two is a habit
OUT_OF_SCALE_RATIO = 0.15  # chromatic passing notes are fine up to this share of a layer
OUT_OF_SCALE_MIN = 4
CLASH_MIN = 3
CLASH_MIN_OVERLAP = 0.25   # beats both notes must sound together to count as a clash
FLAT_SPREAD = 0.15         # energy spread (0..1) below which the arc is flat
FLAT_MIN_SECTIONS = 3
CLIP_POWER = 2.0           # sqrt(sum of squared layer volumes) above which the bus risks clipping
PENALTY = {"high": 20, "medium": 10, "low": 5}

PITCH_CLASS = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}
MAJOR = (0, 2, 4, 5, 7, 9, 11)
MINOR = (0, 2, 3, 5, 7, 8, 10, 9, 11)  # natural minor plus the raised 6th and 7th (melodic and harmonic)
MODES = {"dorian": (0, 2, 3, 5, 7, 9, 10), "phrygian": (0, 1, 3, 5, 7, 8, 10), "lydian": (0, 2, 4, 6, 7, 9, 11),
         "mixolydian": (0, 2, 4, 5, 7, 9, 10), "locrian": (0, 1, 3, 5, 6, 8, 10)}


def parse_key(key):
    """'F# minor' -> (6, set of pitch classes); None when the key cannot be read."""
    m = re.match(r"\s*([A-Ga-g])\s*([#b♯♭]?)\s*(.*)", str(key or ""))
    if not m:
        return None
    tonic = (PITCH_CLASS[m.group(1).lower()] + {"#": 1, "♯": 1, "b": -1, "♭": -1}.get(m.group(2), 0)) % 12
    mode = m.group(3).strip().lower()
    if mode.startswith("m") and not mode.startswith("maj") and mode not in MODES and not mode.startswith("mix"):
        steps = MINOR  # "minor", "min", "m"
    else:
        steps = next((v for k, v in MODES.items() if mode.startswith(k[:3])), MAJOR)
    return tonic, {(tonic + s) % 12 for s in steps}


def _beats_per_bar(meter):
    m = re.match(r"\s*(\d+)\s*/\s*(\d+)", str(meter or "4/4"))
    return int(m.group(1)) * 4 / int(m.group(2)) if m and int(m.group(2)) else 4.0


def _notes(layer):
    """(pitch, start, dur, vel) for object or compact tuple notes."""
    out = []
    for n in layer.get("notes") or []:
        try:
            if isinstance(n, dict):
                out.append((int(n["pitch"]), float(n.get("start") or 0), float(n.get("dur") or 0.25),
                            float(n.get("vel") or 90)))
            else:
                out.append((int(n[0]), float(n[1]), float(n[2]), float(n[3]) if len(n) > 3 else 90.0))
        except (KeyError, IndexError, TypeError, ValueError):
            continue
    return out


def _hits(layer):
    out = []
    for h in layer.get("drumHits") or []:
        try:
            step, vel = (h.get("step"), h.get("vel")) if isinstance(h, dict) else (h[0], h[2] if len(h) > 2 else 90)
            out.append((float(step) / 4, float(vel or 90)))
        except (IndexError, TypeError, ValueError):
            continue
    return out


def _is_stem(layer):
    return layer.get("sourceMode") == "stem" or layer.get("kind") in ("stem", "lego", "repaint")


def _is_drums(layer):
    return layer.get("role") == "drums" or layer.get("instrument") == "drums" or \
        (bool(layer.get("drumHits")) and not layer.get("notes"))


def _is_bass(layer, notes):
    text = f"{layer.get('role') or ''} {layer.get('id') or ''} {layer.get('name') or ''} {layer.get('instrument') or ''}"
    if "bass" in text.lower():
        return True
    pitches = sorted(p for p, *_ in notes)
    return bool(pitches) and pitches[len(pitches) // 2] < 48 and layer.get("role") not in ("chords", "melody", "lead")


def _label(layer):
    return str(layer.get("name") or layer.get("id") or "layer")


def _audible(layers):
    solo = any(l.get("solo") for l in layers)
    return [l for l in layers if not l.get("muted") and (l.get("solo") or not solo)]


# ---------------------------------------------------------------- checks
def _check_scale(ir, melodic, issues):
    key = parse_key(ir.get("key"))
    if not key:
        return
    _, scale = key
    for layer, notes in melodic:
        if len(notes) < OUT_OF_SCALE_MIN:
            continue
        out = sum(1 for p, *_ in notes if p % 12 not in scale)
        if out >= OUT_OF_SCALE_MIN and out / len(notes) > OUT_OF_SCALE_RATIO:
            issues.append({"kind": "out_of_scale", "severity": "medium", "layer": layer.get("id"), "count": out,
                           "message": f"{_label(layer)}: {out} of {len(notes)} notes are outside {ir.get('key')}",
                           "fix": "transpose or rewrite the stray notes into the key, or set_meta the real key"})


def _check_clashes(bass_layers, upper_layers, issues):
    """Upper notes a minor 2nd or minor 9th above a sounding bass note. Bucketed by beat: linear in practice."""
    buckets = {}
    for layer, notes in upper_layers:
        for p, s, d, _ in notes:
            for b in range(int(s), int(s + max(d, 0.01)) + 1):
                buckets.setdefault(b, []).append((p, s, s + d, layer.get("id")))
    total = 0
    for layer, notes in bass_layers:
        count, where = 0, {}
        for bp, bs, bd, _ in notes:
            be, seen = bs + bd, set()
            for b in range(int(bs), int(be) + 1):
                for p, s, e, lid in buckets.get(b, ()):
                    key = (p, s, lid)
                    if key in seen or (p - bp) % 12 != 1 or p <= bp:
                        continue
                    if min(be, e) - max(bs, s) >= CLASH_MIN_OVERLAP:
                        seen.add(key)
                        count += 1
                        where[lid] = where.get(lid, 0) + 1
        total += count
        if count >= CLASH_MIN:
            other = max(where, key=where.get)
            issues.append({"kind": "clash", "severity": "high", "layer": layer.get("id"), "count": count,
                           "message": f"{_label(layer)} clashes a semitone (minor 9th) with {other} {count} times",
                           "fix": "generate_bassline on the real chords, or move the bass to the chord root"})
    return total


def _check_mud(melodic, issues):
    events = sorted((s, s + d, p) for _, notes in melodic for p, s, d, _ in notes if p < LOW_REGISTER)
    if len(events) < MUD_MIN_NOTES:
        return
    onsets, active, i = [], [], 0
    for onset in sorted({round(s * 8) / 8 for s, _, _ in events}):
        while i < len(events) and events[i][0] <= onset + 1e-6:
            active.append(events[i])
            i += 1
        active = [e for e in active if e[1] > onset + 1e-6]
        if len({p for _, _, p in active}) >= MUD_MIN_NOTES:
            onsets.append(onset)
    if len(onsets) >= MUD_MIN_ONSETS:
        layers = sorted({str(l.get("id")) for l, notes in melodic
                         if any(p < LOW_REGISTER for p, *_ in notes) and not _is_bass(l, notes)})
        issues.append({"kind": "mud", "severity": "medium", "count": len(onsets),
                       "layer": layers[0] if len(layers) == 1 else None,
                       "message": f"{len(onsets)} spots stack {MUD_MIN_NOTES}+ notes below C3 ({', '.join(layers) or 'bass'})",
                       "fix": "voice chords above C3: apply_chord_progression with octave 4, or transpose +12"})


def _section_energy(ir, sections, layers, bpb):
    """0..1 per section: the given energy, else note density x average velocity."""
    given = [s.get("energy") for s in sections]
    if all(isinstance(e, (int, float)) for e in given):
        scale = 100.0 if max(given) > 1 else 1.0
        return [e / scale for e in given], True
    spans, at = [], 0.0
    for s in sections:
        end = at + float(s.get("bars") or 0) * bpb
        spans.append((at, end))
        at = end
    sums = [[0, 0.0] for _ in sections]
    for layer in layers:
        events = [(s, v) for _, s, _, v in _notes(layer)] + _hits(layer)
        for start, vel in events:
            for i, (a, e) in enumerate(spans):
                if a <= start < e:
                    sums[i][0] += 1
                    sums[i][1] += vel
                    break
    dens = [(n / max(e - a, 1)) * (v / n / 127 if n else 0) for (n, v), (a, e) in zip(sums, spans)]
    top = max(dens) if dens else 0
    return ([d / top for d in dens] if top else dens), False


def _check_energy(ir, layers, issues):
    sections = []
    for s in ir.get("sections") or []:  # objects, or compact [id, name, bars, energy?] tuples
        if isinstance(s, dict):
            sections.append(s)
        elif isinstance(s, (list, tuple)) and len(s) >= 3:
            sections.append({"id": s[0], "name": s[1], "bars": s[2], "energy": s[3] if len(s) > 3 else None})
    if len(sections) < FLAT_MIN_SECTIONS:
        return
    energy, given = _section_energy(ir, sections, layers, _beats_per_bar(ir.get("meter")))
    if not given and sum(len(l.get("notes") or []) + len(l.get("drumHits") or []) for l in layers) < 16:
        return  # a sketch, not an arrangement yet
    spread = max(energy) - min(energy)
    if spread < FLAT_SPREAD:
        issues.append({"kind": "flat_energy", "severity": "medium",
                       "message": f"energy barely moves across {len(sections)} sections "
                                  f"({round(min(energy) * 100)} to {round(max(energy) * 100)})",
                       "fix": "set_section_energy along Intro 35, Verse 60, Pre 75, Chorus 95"})


def _check_levels(layers, issues):
    for layer in layers:
        if _is_stem(layer):
            continue
        if not layer.get("notes") and not layer.get("drumHits"):
            issues.append({"kind": "empty_layer", "severity": "low", "layer": layer.get("id"),
                           "message": f"{_label(layer)} has no notes", "fix": "fill it or remove_layer"})
    audible = _audible(layers)
    for layer in audible:
        vol = layer.get("volume")
        if isinstance(vol, (int, float)) and vol <= 0.001 and (layer.get("notes") or layer.get("drumHits")):
            issues.append({"kind": "silent_layer", "severity": "low", "layer": layer.get("id"),
                           "message": f"{_label(layer)} plays at volume 0", "fix": "set_layer volume 0.7 or mute it"})
    vols = [float(l.get("volume")) if isinstance(l.get("volume"), (int, float)) else 0.8 for l in audible
            if l.get("notes") or l.get("drumHits") or _is_stem(l)]
    power = sum(v * v for v in vols) ** 0.5
    if power > CLIP_POWER:
        issues.append({"kind": "clipping", "severity": "medium", "count": len(vols),
                       "message": f"{len(vols)} layers sum to {power:.2f}x full scale, the bus may clip",
                       "fix": "lower the two loudest layers to about 0.65"})


_NOTE_NAMES = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")


def _midi_name(p):
    return f"{_NOTE_NAMES[p % 12]}{(p // 12) - 1}"


def _song_profile(melodic):
    """Purely factual musical telemetry per melodic layer (zero penalties, zero hardcoded rules).
    Gives the Producer objective visibility into range, dynamics, rhythm variety and polyphony."""
    out = []
    for layer, notes in melodic[:8]:
        if not notes:
            continue
        pitches = [p for p, *_ in notes]
        vels = [v for *_, v in notes]
        durs = {round(d * 8) / 8 for _, _, d, _ in notes}
        onsets = {}
        for p, s, _, _ in notes:
            k = round(s * 8) / 8
            onsets[k] = onsets.get(k, 0) + 1
        chord_share = sum(1 for c in onsets.values() if c >= 3) / max(1, len(onsets))
        texture = "chords" if chord_share > 0.65 else ("polyphonic" if chord_share > 0.15 else "single-line")
        out.append({
            "layer": _label(layer),
            "notes": len(notes),
            "range": f"{_midi_name(min(pitches))}..{_midi_name(max(pitches))}",
            "vel": f"{round(min(vels))}..{round(max(vels))}",
            "rhythmValues": len(durs),
            "texture": texture,
        })
    return out


# ---------------------------------------------------------------- entry point
def critique_song_ir(ir):
    if not isinstance(ir, dict):
        return {"score": 100, "ok": True, "issues": [], "clashes": 0, "profile": [], "summary": "score 100 · empty song"}
    layers = [l for l in ir.get("layers") or [] if isinstance(l, dict)]
    issues = []
    melodic = [(l, _notes(l)) for l in layers if not _is_drums(l) and not _is_stem(l)]
    melodic = [(l, n) for l, n in melodic if n]
    playing = [(l, n) for l, n in melodic if not l.get("muted")]
    _check_scale(ir, melodic, issues)
    bass = [(l, n) for l, n in playing if _is_bass(l, n)]
    upper = [(l, n) for l, n in playing if not _is_bass(l, n)]
    clashes = _check_clashes(bass, upper, issues) if bass and upper else 0
    _check_mud(playing, issues)
    _check_energy(ir, [l for l in layers if not _is_stem(l)], issues)
    _check_levels(layers, issues)
    profile = _song_profile(playing)

    issues.sort(key=lambda i: -PENALTY[i["severity"]])
    score = max(0, 100 - sum(PENALTY[i["severity"]] for i in issues))
    ok = score >= 80 and not any(i["severity"] == "high" for i in issues)
    kinds = sorted({i["kind"] for i in issues if i["kind"] != "clash"})
    summary = f"score {score} · {clashes} clash{'es' if clashes != 1 else ''}"
    summary += f" · {', '.join(k.replace('_', ' ') for k in kinds)}" if kinds else " · clean"
    return {"score": score, "ok": ok, "issues": issues, "clashes": clashes, "profile": profile, "summary": summary}

