"""Stage: deep musical listening with NVIDIA Music Flamingo (audio-language model, transformers).

The model hears the decoded mix and answers a structured prompt: what the track is, why it hits, its
instrumentation, arrangement arc, production secrets, mood tags and genre. The title is never given, so the
answer comes from the audio. Measured facts from the earlier stages (BPM, key, sections) are passed as context.

Strict policy: a failure raises StageError("listener", ...). With OVERTONE_DECONSTRUCT_ALLOW_FALLBACK=1 the
stage instead writes a factual "descriptor" analysis from the measured facts and an explicit fallback record.
"""
import json
import re
import time

from . import (StageError, allow_fallback as env_allow_fallback, clean_text, env_flag, fallback_record,
               free_torch_memory, log, models_dir, pick_device)

HF_ID = "nvidia/music-flamingo-2601-hf"
MAX_NEW_TOKENS = 700
TEXT_KEYS = ("summary", "why_it_hits", "instrumentation", "arrangement_arc", "production_secrets", "genre")
ALL_KEYS = TEXT_KEYS[:-1] + ("mood_tags", "genre")

PROMPT = """Listen to this whole recording carefully and analyze it as an experienced producer and arranger.
Judge only from what you hear in the audio.
{facts}
Answer with one JSON object and nothing else, using exactly these keys:
"summary": a 2-3 sentence musical portrait of the track.
"why_it_hits": the concrete musical mechanics that make it move a listener: contrasts, harmonic tension and
release, how voice and instruments interact, space, dynamics.
"instrumentation": the instruments and timbres you hear, their effects (chorus, reverb, delay, distortion) and
which register each one occupies.
"arrangement_arc": how energy, density and texture change from the intro to the end.
"production_secrets": mix space, stereo width, transitions, ear candy, drops and builds.
"mood_tags": a list of 3 to 6 short lowercase mood words.
"genre": a concise genre name."""


def build_prompt(facts=None):
    lines = []
    f = facts or {}
    if f.get("bpm"):
        lines.append(f"Measured tempo: {round(float(f['bpm']))} BPM, meter {f.get('meter') or '4/4'}.")
    if f.get("key"):
        lines.append(f"Measured key: {f['key']}.")
    if f.get("sections"):
        parts = [f"{s.get('name')} {s.get('start_sec', 0):.0f}-{s.get('end_sec', 0):.0f}s" for s in f["sections"][:16]]
        lines.append("Detected sections: " + ", ".join(parts) + ".")
    facts_txt = ("Measured facts you may use as a reference:\n" + "\n".join(lines)) if lines else ""
    return PROMPT.format(facts=facts_txt)


def _as_text(v):
    if isinstance(v, (list, tuple)):
        v = "; ".join(str(x) for x in v)
    return clean_text(str(v or "")).strip()


def _tags(v):
    if isinstance(v, str):
        v = re.split(r"[,;/\n]+", v)
    tags = []
    for t in v or []:
        t = clean_text(str(t)).strip().strip("\"'#.-* ").lower()
        if t and len(t) <= 32 and t not in tags:
            tags.append(t)
    return tags[:6]


def parse_analysis(text):
    """Model text -> analysis dict. Accepts a JSON object anywhere in the text (fenced or not), else 'key: value'
    sections named by the schema keys. Never raises; missing fields come back empty."""
    text = clean_text(text or "")
    data = None
    start = text.find("{")
    while start != -1 and data is None:
        depth = 0
        for i in range(start, len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    try:
                        data = json.loads(text[start:i + 1])
                    except ValueError:
                        pass
                    break
        if data is None:
            start = text.find("{", start + 1)
    if not isinstance(data, dict):
        data = {}
        names = "|".join(k.replace("_", "[ _]") for k in ALL_KEYS)
        pat = re.compile(rf"^[\s#*\-\"]*({names})[\"*\s]*[:=]\s*", re.I | re.M)
        marks = list(pat.finditer(text))
        for m, nxt in zip(marks, marks[1:] + [None]):
            key = m.group(1).lower().replace(" ", "_")
            data[key] = text[m.end(): nxt.start() if nxt else len(text)].strip().strip(",\"")
        if not marks and text.strip():
            data["summary"] = text.strip()
    norm = {str(k).strip().lower().replace(" ", "_"): v for k, v in data.items()}
    out = {k: _as_text(norm.get(k)) for k in TEXT_KEYS}
    out["mood_tags"] = _tags(norm.get("mood_tags") or norm.get("moods"))
    return out


def descriptor(facts):
    """A factual analysis from measured numbers only, used solely as the explicit fallback."""
    f = facts or {}
    secs = f.get("sections") or []
    active = [s["name"] for s in (f.get("stems") or []) if float(s.get("active_ratio") or 0) >= 0.03]
    bits = []
    if f.get("bpm"):
        bits.append(f"{round(float(f['bpm']))} BPM")
    if f.get("key"):
        bits.append(f"in {f['key']}")
    if f.get("meter"):
        bits.append(f"{f['meter']} time")
    arc = ", ".join(f"{s.get('name')} {s.get('energy', '?')}" for s in secs)
    peak = max(secs, key=lambda s: s.get("energy") or 0) if secs else None
    low = min(secs, key=lambda s: s.get("energy") or 0) if secs else None
    return {
        "summary": f"A track at {' '.join(bits)} with {len(secs)} sections." if bits else f"A track with {len(secs)} sections.",
        "why_it_hits": (f"The energy rises from {low['name']} ({low.get('energy')}) to {peak['name']} ({peak.get('energy')})."
                        if peak and low and peak is not low else ""),
        "instrumentation": ("Active stems: " + ", ".join(active) + ".") if active else "",
        "arrangement_arc": f"Section energy (20-100): {arc}." if arc else "",
        "production_secrets": "",
        "mood_tags": [],
        "genre": "",
    }


def _model_source():
    local = models_dir() / "music-flamingo"
    if (local / "config.json").is_file():
        return str(local)
    if env_flag("OVERTONE_DECONSTRUCT_ALLOW_DOWNLOAD"):
        return HF_ID
    raise FileNotFoundError(f"Music Flamingo weights not found at {local} (run `make setup-deconstruct`, "
                            "or set OVERTONE_DECONSTRUCT_ALLOW_DOWNLOAD=1)")


def _generate(wav_path, device, facts):
    import torch
    from transformers import AutoProcessor, MusicFlamingoForConditionalGeneration

    src = _model_source()
    dtype = torch.float32 if device == "cpu" else torch.bfloat16
    processor = AutoProcessor.from_pretrained(src)
    try:
        model = MusicFlamingoForConditionalGeneration.from_pretrained(src, dtype=dtype)
    except TypeError:  # transformers releases before the dtype= rename
        model = MusicFlamingoForConditionalGeneration.from_pretrained(src, torch_dtype=dtype)
    model = model.to(device).eval()
    try:
        conversation = [{"role": "user", "content": [
            {"type": "text", "text": build_prompt(facts)},
            {"type": "audio", "path": str(wav_path)},
        ]}]
        inputs = processor.apply_chat_template(conversation, tokenize=True, add_generation_prompt=True,
                                               return_dict=True, return_tensors="pt")
        inputs = inputs.to(device)
        if device != "cpu" and "input_features" in inputs:
            inputs["input_features"] = inputs["input_features"].to(dtype)
        with torch.no_grad():
            out = model.generate(**inputs, max_new_tokens=MAX_NEW_TOKENS, do_sample=False)
        text = processor.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
    finally:
        del model
        free_torch_memory()
    return text, src


def run(wav_path, backend="music-flamingo", device=None, allow_fallback=None, facts=None):
    backend = (backend or "music-flamingo").strip().lower()
    if backend == "off":
        return {"backend": "off", "skipped": True}
    if backend not in ("music-flamingo", "musicflamingo", "flamingo"):
        raise StageError("listener", f"unknown listener backend {backend!r} (expected music-flamingo or off)")
    allow = env_allow_fallback() if allow_fallback is None else bool(allow_fallback)
    device = pick_device(device)
    t0 = time.time()
    try:
        text, src = _generate(wav_path, device, facts)
    except Exception as e:
        reason = f"Music Flamingo failed on {device}: {type(e).__name__}: {e}"
        if isinstance(e, ImportError):
            reason = f"transformers with MusicFlamingo is not installed in this Python ({e}). Run `make setup-deconstruct`."
        if not allow:
            raise StageError("listener", reason) from e
        log(f"listener: explicit fallback music-flamingo -> descriptor ({reason})")
        return {"backend": "descriptor", **descriptor(facts),
                "fallback": fallback_record("listener", "music-flamingo", "descriptor", reason),
                "elapsed_sec": round(time.time() - t0, 2)}
    analysis = parse_analysis(text)
    if not any(analysis[k] for k in TEXT_KEYS):
        raise StageError("listener", f"Music Flamingo returned no usable analysis: {clean_text(text)[:300]!r}")
    return {"backend": "music-flamingo", "model": src.rsplit("/", 1)[-1], "device": device, **analysis,
            "fallback": None, "elapsed_sec": round(time.time() - t0, 2)}
