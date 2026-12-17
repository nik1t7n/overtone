"""Cross-project musical taste memory and TEMPU-style multi-reference role pinning.

Pure Python 3 stdlib with atomic JSON persistence (temp file + os.replace) at
`REPO_ROOT / "data" / "taste.json"` (overrideable via `path` argument or `OVERTONE_TASTE_FILE`).
"""
import datetime
import json
import os
import re
import tempfile

try:
    from . import envfile
except ImportError:
    import envfile

DEFAULT_TASTE_PATH = os.path.join(envfile.REPO_ROOT, "data", "taste.json")

VALID_ACTIONS = ("keep", "discard", "note")
VALID_ROLES = ("drums", "bass", "guitar", "keys", "vocals", "harmony", "texture", "vibe")

MAX_HISTORY = 40
MAX_PATTERNS = 20
MAX_NOTES = 20
MAX_AFFINITY_ITEMS = 12
MAX_SCORE_KEYS = 60


def _resolve_path(path=None):
    if path is not None:
        return os.fspath(path)
    return os.environ.get("OVERTONE_TASTE_FILE") or DEFAULT_TASTE_PATH


def _utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clean_text(value, max_len=140):
    text = str(value or "").replace("\u2014", "-").replace("\u2013", "-")
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > max_len:
        text = text[: max_len - 3].rstrip() + "..."
    return text


def _clean_token(value, max_len=48):
    text = _clean_text(value, max_len=max_len).lower()
    text = re.sub(r"[^a-z0-9_+#\- ]+", "", text).strip()
    return text


def _extract_tokens(meta, keys):
    """Extract normalized unique tokens from string, list, tuple, set, or dict fields."""
    out = []
    seen = set()
    for key in keys:
        val = meta.get(key)
        if val is None:
            continue
        raw_items = []
        if isinstance(val, str):
            raw_items = [p.strip() for p in re.split(r"[,;/]+", val) if p.strip()]
        elif isinstance(val, dict):
            raw_items = [k for k, v in val.items() if v]
        elif isinstance(val, (list, tuple, set)):
            for item in val:
                if isinstance(item, dict):
                    name = item.get("name") or item.get("id") or item.get("type")
                    if name:
                        raw_items.append(name)
                else:
                    raw_items.append(item)
        for item in raw_items:
            tok = _clean_token(item)
            if tok and tok not in seen:
                seen.add(tok)
                out.append(tok)
    return out


def _empty_taste():
    return {
        "version": 1,
        "kept_patterns": [],
        "discarded_patterns": [],
        "preferred_instruments": [],
        "avoided_instruments": [],
        "preferred_fx": [],
        "pinned_references": {},
        "notes": [],
        "history": [],
        "scores": {
            "instruments": {},
            "fx": {},
            "vibes": {},
        },
        "stats": {
            "keeps": 0,
            "discards": 0,
            "notes": 0,
            "updated_at": "",
        },
    }


def _recompute_derived(taste):
    """Recompute sorted bounded preference lists from affinity score maps."""
    scores = taste.setdefault("scores", {})
    inst_scores = scores.setdefault("instruments", {})
    fx_scores = scores.setdefault("fx", {})
    vibe_scores = scores.setdefault("vibes", {})

    # Prune score maps if they grow overly large, keeping strongest magnitudes.
    for bucket in (inst_scores, fx_scores, vibe_scores):
        if len(bucket) > MAX_SCORE_KEYS:
            ranked = sorted(bucket.items(), key=lambda kv: (-abs(kv[1]), kv[0]))[:MAX_SCORE_KEYS]
            bucket.clear()
            bucket.update(ranked)

    pref_inst = [
        k for k, v in sorted(inst_scores.items(), key=lambda kv: (-kv[1], kv[0])) if v > 0
    ][:MAX_AFFINITY_ITEMS]
    avoid_inst = [
        k for k, v in sorted(inst_scores.items(), key=lambda kv: (kv[1], kv[0])) if v < 0
    ][:MAX_AFFINITY_ITEMS]
    pref_fx = [
        k for k, v in sorted(fx_scores.items(), key=lambda kv: (-kv[1], kv[0])) if v > 0
    ][:MAX_AFFINITY_ITEMS]

    taste["preferred_instruments"] = pref_inst
    taste["avoided_instruments"] = avoid_inst
    taste["preferred_fx"] = pref_fx
    return taste


def _normalize_taste(raw):
    """Normalize loaded JSON into the canonical taste schema without losing valid data."""
    base = _empty_taste()
    if not isinstance(raw, dict):
        return base

    base["kept_patterns"] = [
        _clean_text(x, 120) for x in (raw.get("kept_patterns") or []) if _clean_text(x, 120)
    ][-MAX_PATTERNS:]
    base["discarded_patterns"] = [
        _clean_text(x, 120) for x in (raw.get("discarded_patterns") or []) if _clean_text(x, 120)
    ][-MAX_PATTERNS:]
    base["notes"] = [
        _clean_text(x, 160) for x in (raw.get("notes") or []) if _clean_text(x, 160)
    ][-MAX_NOTES:]

    raw_hist = raw.get("history")
    if isinstance(raw_hist, list):
        base["history"] = [h for h in raw_hist if isinstance(h, dict)][-MAX_HISTORY:]

    raw_pins = raw.get("pinned_references")
    if isinstance(raw_pins, dict):
        pins = {}
        for role, ref in raw_pins.items():
            rk = str(role or "").strip().lower()
            if rk in VALID_ROLES and isinstance(ref, dict):
                pins[rk] = dict(ref)
        base["pinned_references"] = pins

    raw_scores = raw.get("scores")
    if isinstance(raw_scores, dict):
        for bucket_name in ("instruments", "fx", "vibes"):
            b = raw_scores.get(bucket_name)
            if isinstance(b, dict):
                cleaned = {}
                for k, v in b.items():
                    tok = _clean_token(k)
                    if tok and isinstance(v, (int, float)):
                        cleaned[tok] = round(float(v), 3)
                base["scores"][bucket_name] = cleaned

    # Support legacy/manually-edited taste files without explicit `scores`.
    if not base["scores"]["instruments"]:
        for k in raw.get("preferred_instruments") or []:
            tok = _clean_token(k)
            if tok:
                base["scores"]["instruments"][tok] = 1.0
        for k in raw.get("avoided_instruments") or []:
            tok = _clean_token(k)
            if tok:
                base["scores"]["instruments"][tok] = -1.0
    if not base["scores"]["fx"]:
        for k in raw.get("preferred_fx") or []:
            tok = _clean_token(k)
            if tok:
                base["scores"]["fx"][tok] = 1.0

    raw_stats = raw.get("stats")
    if isinstance(raw_stats, dict):
        base["stats"]["keeps"] = int(raw_stats.get("keeps") or 0)
        base["stats"]["discards"] = int(raw_stats.get("discards") or 0)
        base["stats"]["notes"] = int(raw_stats.get("notes") or 0)
        base["stats"]["updated_at"] = str(raw_stats.get("updated_at") or "")

    return _recompute_derived(base)


def _save_atomic(taste, path=None):
    target = _resolve_path(path)
    parent = os.path.dirname(os.path.abspath(target))
    os.makedirs(parent, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=parent,
            prefix=".taste_",
            suffix=".tmp",
            delete=False,
        ) as tf:
            tmp_path = tf.name
            json.dump(taste, tf, ensure_ascii=False, indent=2, sort_keys=False)
            tf.write("\n")
            tf.flush()
            os.fsync(tf.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def _append_unique_bounded(items, value, limit):
    clean = _clean_text(value, 120)
    if not clean:
        return
    if clean in items:
        items.remove(clean)
    items.append(clean)
    if len(items) > limit:
        del items[:-limit]


# ---------------------------------------------------------------- Public API
def load_taste(path=None) -> dict:
    """Load and normalize cross-project taste memory from disk (returns empty profile if absent)."""
    target = _resolve_path(path)
    try:
        with open(target, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return _empty_taste()
    return _normalize_taste(data)


def record_signal(action: str, meta: dict, path=None) -> dict:
    """Record a keep, discard, or note signal, updating affinity scores and bounded history."""
    act = str(action or "").strip().lower()
    if act not in VALID_ACTIONS:
        raise ValueError(f"invalid action {action!r}; expected one of {VALID_ACTIONS}")

    meta = dict(meta) if isinstance(meta, dict) else {}
    taste = load_taste(path=path)
    now = _utc_now()

    instruments = _extract_tokens(meta, ("instruments", "instrument", "synth", "layer_instrument"))
    fx_list = _extract_tokens(meta, ("fx", "effects", "effect", "chain"))
    vibes = _extract_tokens(meta, ("vibe", "vibes", "mood", "moods", "genre", "style"))
    pattern = _clean_text(
        meta.get("pattern") or meta.get("summary") or meta.get("label") or meta.get("description") or "",
        max_len=120,
    )
    note_text = _clean_text(meta.get("note") or meta.get("text") or pattern, max_len=160)

    inst_scores = taste["scores"]["instruments"]
    fx_scores = taste["scores"]["fx"]
    vibe_scores = taste["scores"]["vibes"]

    weight = float(meta.get("weight", 1.0)) if isinstance(meta.get("weight"), (int, float)) else 1.0
    weight = max(0.25, min(3.0, weight))

    if act == "keep":
        delta = weight
        taste["stats"]["keeps"] += 1
        for tok in instruments:
            inst_scores[tok] = round(inst_scores.get(tok, 0.0) + delta, 3)
        for tok in fx_list:
            fx_scores[tok] = round(fx_scores.get(tok, 0.0) + delta, 3)
        for tok in vibes:
            vibe_scores[tok] = round(vibe_scores.get(tok, 0.0) + delta, 3)
        if pattern:
            _append_unique_bounded(taste["kept_patterns"], pattern, MAX_PATTERNS)
            if pattern in taste["discarded_patterns"]:
                taste["discarded_patterns"].remove(pattern)
    elif act == "discard":
        delta = -weight
        taste["stats"]["discards"] += 1
        for tok in instruments:
            inst_scores[tok] = round(inst_scores.get(tok, 0.0) + delta, 3)
        for tok in fx_list:
            fx_scores[tok] = round(fx_scores.get(tok, 0.0) + delta, 3)
        for tok in vibes:
            vibe_scores[tok] = round(vibe_scores.get(tok, 0.0) + delta, 3)
        if pattern:
            _append_unique_bounded(taste["discarded_patterns"], pattern, MAX_PATTERNS)
            if pattern in taste["kept_patterns"]:
                taste["kept_patterns"].remove(pattern)
    elif act == "note":
        taste["stats"]["notes"] += 1
        if note_text:
            _append_unique_bounded(taste["notes"], note_text, MAX_NOTES)

    entry = {"action": act, "ts": now}
    if instruments:
        entry["instruments"] = instruments[:6]
    if fx_list:
        entry["fx"] = fx_list[:6]
    if vibes:
        entry["vibes"] = vibes[:4]
    if pattern:
        entry["pattern"] = pattern
    if act == "note" and note_text:
        entry["note"] = note_text
    if meta.get("bpm") is not None:
        entry["bpm"] = meta["bpm"]
    if meta.get("key"):
        entry["key"] = _clean_text(meta["key"], 24)

    taste["history"].append(entry)
    if len(taste["history"]) > MAX_HISTORY:
        taste["history"] = taste["history"][-MAX_HISTORY:]

    taste["stats"]["updated_at"] = now
    _recompute_derived(taste)
    _save_atomic(taste, path=path)
    return taste


def pin_reference_role(role: str, ref: dict, path=None) -> dict:
    """Pin a reference track/stem to a musical role for TEMPU-style multi-reference guidance."""
    rk = str(role or "").strip().lower()
    if rk not in VALID_ROLES:
        raise ValueError(f"invalid role {role!r}; expected one of {VALID_ROLES}")
    if not isinstance(ref, dict) or not ref:
        raise ValueError("ref must be a non-empty dict")

    taste = load_taste(path=path)
    now = _utc_now()

    clean_ref = {"role": rk, "pinned_at": now}
    for key in ("title", "name", "track", "artist", "stem", "source", "key", "notes", "vibe"):
        if ref.get(key) is not None:
            val = _clean_text(ref[key], max_len=140)
            if val:
                clean_ref[key] = val
    if isinstance(ref.get("bpm"), (int, float)):
        clean_ref["bpm"] = round(float(ref["bpm"]), 2)
    if ref.get("id") is not None:
        clean_ref["id"] = _clean_text(ref["id"], max_len=64)

    taste["pinned_references"][rk] = clean_ref
    taste["stats"]["updated_at"] = now
    _save_atomic(taste, path=path)
    return taste


def unpin_reference_role(role: str, path=None) -> dict:
    """Remove a pinned reference for the given role."""
    rk = str(role or "").strip().lower()
    if rk not in VALID_ROLES:
        raise ValueError(f"invalid role {role!r}; expected one of {VALID_ROLES}")

    taste = load_taste(path=path)
    if rk in taste["pinned_references"]:
        del taste["pinned_references"][rk]
        taste["stats"]["updated_at"] = _utc_now()
        _save_atomic(taste, path=path)
    return taste


def reset_taste(path=None) -> dict:
    """Clear all taste memory and persist a fresh empty profile atomically."""
    fresh = _empty_taste()
    _save_atomic(fresh, path=path)
    return fresh


def _format_ref_item(role, ref):
    label = ref.get("title") or ref.get("name") or ref.get("track") or ref.get("source") or ref.get("id") or "ref"
    artist = ref.get("artist")
    stem = ref.get("stem")
    notes = ref.get("notes")
    parts = [f"{artist} - {label}" if artist and artist.lower() not in label.lower() else label]
    if stem:
        parts.append(f"stem:{stem}")
    if notes:
        parts.append(notes)
    return f"{role}: {', '.join(parts)}"


def format_taste_block(taste: dict, max_chars: int = 1100) -> str:
    """Format taste memory into a compact prompt block for server/prompt.py; returns '' if empty."""
    if not isinstance(taste, dict) or max_chars <= 0:
        return ""

    norm = _normalize_taste(taste)
    pins = norm.get("pinned_references") or {}
    pref_inst = norm.get("preferred_instruments") or []
    avoid_inst = norm.get("avoided_instruments") or []
    pref_fx = norm.get("preferred_fx") or []
    kept = norm.get("kept_patterns") or []
    discarded = norm.get("discarded_patterns") or []
    notes = norm.get("notes") or []
    vibe_scores = (norm.get("scores") or {}).get("vibes") or {}
    top_vibes = [k for k, v in sorted(vibe_scores.items(), key=lambda kv: (-kv[1], kv[0])) if v > 0][:6]

    if not any((pins, pref_inst, avoid_inst, pref_fx, top_vibes, kept, discarded, notes)):
        return ""

    lines = ["## User Taste Memory (cross-project preferences)"]

    if pins:
        ordered_roles = [r for r in VALID_ROLES if r in pins]
        pin_parts = [_format_ref_item(r, pins[r]) for r in ordered_roles]
        lines.append("- Pinned references: " + " | ".join(pin_parts))

    if pref_inst:
        lines.append("- Preferred instruments: " + ", ".join(pref_inst[:8]))
    if avoid_inst:
        lines.append("- Avoid instruments: " + ", ".join(avoid_inst[:6]))
    if pref_fx:
        lines.append("- Preferred FX: " + ", ".join(pref_fx[:8]))
    if top_vibes:
        lines.append("- Preferred vibes: " + ", ".join(top_vibes[:6]))
    if kept:
        lines.append("- Kept patterns: " + "; ".join(kept[-5:]))
    if discarded:
        lines.append("- Avoid patterns: " + "; ".join(discarded[-4:]))
    if notes:
        lines.append("- Producer notes: " + "; ".join(notes[-4:]))

    text = "\n".join(lines).replace("\u2014", "-")
    if len(text) <= max_chars:
        return text

    # Fit cleanly within max_chars line-by-line, truncating the last fitting line with '...'.
    kept_lines = []
    used = 0
    for line in lines:
        line = line.replace("\u2014", "-")
        sep = 1 if kept_lines else 0
        if used + sep + len(line) <= max_chars:
            kept_lines.append(line)
            used += sep + len(line)
        else:
            rem = max_chars - used - sep
            if rem >= 12:
                kept_lines.append(line[: rem - 3].rstrip() + "...")
            break

    if not kept_lines:
        return text[: max(0, max_chars - 3)].rstrip() + ("..." if max_chars >= 3 else text[:max_chars])
    return "\n".join(kept_lines)
