"""Fast zero-dependency retriever for curated Song-Anatomy breakdowns in knowledge/breakdowns/*.md.

Gives the AI Producer concrete musical craft references (harmonic DNA, hand choreography, syncopation,
motifs, dynamic phrasing) in <2 ms and ~700-1000 tokens per turn without bloated embeddings or rigid rules.
"""
import hashlib
import math
import os
import re
import unicodedata

try:
    from . import envfile, skills
except ImportError:
    import envfile
    import skills

DEFAULT_BREAKDOWNS_DIR = os.path.join(envfile.REPO_ROOT, "knowledge", "breakdowns")
_cache = {}


def breakdowns_dir(path=None):
    return os.path.realpath(path or os.environ.get("OVERTONE_BREAKDOWNS_DIR") or DEFAULT_BREAKDOWNS_DIR)


def _norm(text):
    return re.sub(r"[\s_]+", " ", str(text or "").lower().replace("ё", "е")).strip()


def _tokens(text):
    return re.findall(r"[a-zа-я0-9#]+", _norm(text))


def _load_one(path, stem):
    with open(path, encoding="utf-8") as f:
        meta, body = skills.parse_frontmatter(f.read())
    def _list(k):
        v = meta.get(k) or []
        if isinstance(v, str):
            return [x.strip().lower() for x in v.split(",") if x.strip()]
        return [str(x).strip().lower() for x in v if str(x).strip()]
    triggers = _list("triggers")
    moods = _list("moods")
    instruments = _list("instruments")
    title = str(meta.get("title") or meta.get("name") or stem)
    name = str(meta.get("name") or stem)
    searchable = _tokens(" ".join([name, title, " ".join(triggers), " ".join(moods), " ".join(instruments), body[:500]]))
    tf = {}
    for tok in searchable:
        tf[tok] = tf.get(tok, 0) + 1
    return {
        "name": name,
        "title": title,
        "triggers": triggers,
        "moods": moods,
        "instruments": instruments,
        "body": body,
        "chars": len(body),
        "path": path,
        "tf": tf,
        "doc_len": max(1, len(searchable)),
    }


def discover_breakdowns(dir_path=None):
    """Load all knowledge/breakdowns/*.md files, cached by mtime."""
    root = breakdowns_dir(dir_path)
    try:
        files = sorted(f for f in os.listdir(root) if f.endswith(".md") and not f.startswith("_"))
    except OSError:
        return []
    paths = [os.path.join(root, f) for f in files]
    stamp = tuple((p, os.stat(p).st_mtime_ns) for p in paths)
    hit = _cache.get(root)
    if hit and hit[0] == stamp:
        return hit[1]
    docs = []
    for fname, path in zip(files, paths):
        try:
            docs.append(_load_one(path, fname[:-3]))
        except (OSError, UnicodeDecodeError):
            continue
    # Precompute IDF across the corpus for clean BM25 scoring.
    n_docs = max(1, len(docs))
    df = {}
    for d in docs:
        for tok in d["tf"]:
            df[tok] = df.get(tok, 0) + 1
    avg_len = sum(d["doc_len"] for d in docs) / n_docs
    idf = {tok: math.log(1.0 + (n_docs - c + 0.5) / (c + 0.5)) for tok, c in df.items()}
    bundle = (docs, idf, avg_len)
    _cache[root] = (stamp, bundle)
    return bundle


def _stem_hit(needle, haystack):
    """Prefix/word-boundary match supporting Russian & English stems (e.g. 'душевн' matches 'душевную')."""
    n = _norm(needle)
    if not n:
        return False
    parts = [re.escape(p) for p in re.split(r"[\s\-]+", n) if p]
    if not parts:
        return False
    pat = r"(?<!\w)" + r"[\s\-]*".join(parts) + (r"(?!\w)" if len(n) <= 2 else "")
    return bool(re.search(pat, haystack))


def select_breakdowns(user_message, song_ir=None, history=None, max_refs=2, max_chars=3600, dir_path=None):
    """Return top 1-2 song-anatomy breakdowns relevant to the current turn, in <2 ms.

    Combines exact artist/style trigger matching, mood/instrument cues, and BM25 lexical similarity.
    Returns [] on pure app-control questions with no musical creation intent.
    """
    bundle = discover_breakdowns(dir_path)
    if not bundle:
        return []
    docs, idf, avg_len = bundle
    if not docs:
        return []

    msg_text = _norm(user_message)
    hist_text = _norm(" ".join(str(h) for h in (history or [])[-3:]))
    song_parts = []
    song_insts = set()
    if isinstance(song_ir, dict):
        for k in ("title", "vibeDna", "key"):
            if song_ir.get(k):
                song_parts.append(str(song_ir[k]))
        for l in song_ir.get("layers") or []:
            if isinstance(l, dict):
                if l.get("instrument"):
                    song_insts.add(str(l["instrument"]).lower())
                if l.get("promptPhrase"):
                    song_parts.append(str(l["promptPhrase"]))
    song_text = _norm(" ".join(song_parts))

    q_toks = _tokens(msg_text)
    if not q_toks and not song_text:
        return []

    scored = []
    for d in docs:
        score = 0.0
        # 1. Strong signal: artist / reference / style triggers in message, song, or recent history.
        for trig in d["triggers"]:
            if _stem_hit(trig, msg_text):
                score += 9.0 if " " in trig else 6.5
            elif song_text and _stem_hit(trig, song_text):
                score += 2.5
            elif hist_text and _stem_hit(trig, hist_text):
                score += 1.8

        # 2. Emotional mood cues (English + Russian stems).
        for mood in d["moods"]:
            if _stem_hit(mood, msg_text):
                score += 3.2
            elif song_text and _stem_hit(mood, song_text):
                score += 1.0

        # 3. Instrument cues (boosts piano breakdowns when user asks for piano, guitar for guitar, etc.).
        inst_hits = 0
        for inst in d["instruments"]:
            if _stem_hit(inst, msg_text) or (inst == "piano" and _stem_hit("пианин", msg_text)) or (
                inst in ("postpunk_guitar", "jazz_guitar", "rock_guitar", "eguitar") and _stem_hit("гитар", msg_text)
            ):
                inst_hits += 1
        if inst_hits:
            score += min(3.0, inst_hits * 1.5)
        if song_insts and any(i in song_insts for i in d["instruments"]):
            score += 0.6

        # 4. General BM25 lexical similarity over message tokens.
        k1, b = 1.4, 0.75
        bm25 = 0.0
        for tok in set(q_toks):
            if len(tok) < 3:
                continue
            f = d["tf"].get(tok, 0)
            if f:
                bm25 += idf.get(tok, 0.5) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d["doc_len"] / max(1.0, avg_len)))
        score += bm25 * 0.9

        if score >= 3.0:
            scored.append((score, d))

    if not scored:
        return []
    scored.sort(key=lambda x: (-x[0], x[1]["name"]))

    # Pick top match, plus a second distinct match only if it scores meaningfully and fits budget.
    top_score = scored[0][0]
    chosen, used = [], 0
    for sc, d in scored:
        if len(chosen) >= max_refs:
            break
        if chosen and sc < top_score * 0.42:
            break
        if chosen and used + d["chars"] > max_chars:
            continue
        chosen.append({"name": d["name"], "title": d["title"], "body": d["body"], "score": round(sc, 2)})
        used += d["chars"]
    return chosen


def list_breakdowns_meta(dir_path=None):
    bundle = discover_breakdowns(dir_path)
    if not bundle:
        return []
    return [{"name": d["name"], "title": d["title"], "moods": d["moods"], "instruments": d["instruments"], "chars": d["chars"]}
            for d in bundle[0]]


# ---------------------------------------------------------------- saving reverse-engineered DNA
SLUG_MAX = 48
EM_DASH = "\u2014"
# Russian/Ukrainian/Belarusian letters to Latin, so a Cyrillic title still gets a readable file name.
_CYR = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюяєіїґў",
                ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t",
                 "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "yu", "ya", "ye", "i", "yi", "g", "u"]))
_FRONT_ORDER = ("id", "name", "title", "artist", "genres", "moods", "instruments", "bpm", "key", "tags", "triggers")


def slugify_breakdown_id(text):
    """A safe breakdown id: lowercase ASCII [a-z0-9-], at most 48 chars, no leading or trailing hyphen.
    Raises ValueError when nothing usable is left."""
    low = str(text or "").lower()
    low = "".join(_CYR.get(ch, ch) for ch in low)
    ascii_text = unicodedata.normalize("NFKD", low).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_text).strip("-")
    slug = slug[:SLUG_MAX].rstrip("-")
    if not slug:
        raise ValueError("the breakdown id is empty after removing unsafe characters")
    return slug


def _safe_slug(title, slug):
    if slug not in (None, ""):
        raw = str(slug)
        if ".." in raw or "/" in raw or "\\" in raw:
            raise ValueError("slug must not contain '..', '/' or '\\'")
        return slugify_breakdown_id(raw)
    if not str(title or "").strip():
        raise ValueError("give a title or a slug")
    try:
        return slugify_breakdown_id(title)
    except ValueError:  # a title in a script with no Latin reading: a stable id from its text
        return "track-" + hashlib.sha1(str(title).encode("utf-8")).hexdigest()[:10]


def _clean(text):
    return str(text if text is not None else "").replace(EM_DASH, "-")


def _yaml_scalar(v):
    text = re.sub(r"\s+", " ", _clean(v)).strip().replace('"', "'")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return text
    return f'"{text}"' if re.search(r"[:#\[\]{},&*!|>'%@`]", text) or text != text.strip() or not text else text


def _yaml_list(items):
    out = []
    for it in items or []:
        t = re.sub(r"\s+", " ", _clean(it)).strip().replace('"', "'")
        if t and t not in out:
            out.append(t)
    return "[" + ", ".join(f'"{t}"' if re.search(r"[,\[\]:#']", t) else t for t in out) + "]"


def _frontmatter(meta):
    lines = ["---"]
    keys = [k for k in _FRONT_ORDER if k in meta] + [k for k in meta if k not in _FRONT_ORDER]
    for k in keys:
        if not re.fullmatch(r"[A-Za-z_][\w-]*", str(k)):
            continue
        v = meta[k]
        if v is None or v == "" or v == []:
            continue
        lines.append(f"{k}: {_yaml_list(v) if isinstance(v, (list, tuple)) else _yaml_scalar(v)}")
    lines.append("---")
    return "\n".join(lines)


def _as_list(v):
    if isinstance(v, str):
        return [x.strip() for x in v.split(",") if x.strip()]
    return [str(x).strip() for x in (v or []) if str(x).strip()]


def _split_artist(title):
    """'Artist - Song' -> ('Artist', 'Song'), the usual file-name convention; otherwise (None, title)."""
    parts = re.split(r"\s+[-\u2013\u2014]\s+", str(title or ""), maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[0].strip(), parts[1].strip()
    return None, str(title or "").strip()


def _xray_meta(title, xray, slug):
    xray = xray if isinstance(xray, dict) else {}
    analysis = xray.get("analysis") if isinstance(xray.get("analysis"), dict) else {}
    title = str(title or xray.get("title") or xray.get("sourceTitle") or slug).strip()
    artist = xray.get("artist") or _split_artist(title)[0]
    genres = _as_list(analysis.get("genre") or xray.get("genres"))
    moods = _as_list(analysis.get("mood_tags"))
    instruments = []
    for st in xray.get("stems") or []:
        if isinstance(st, dict) and st.get("name") and (st.get("active_ratio") is None or st["active_ratio"] >= 0.05):
            instruments.append(str(st["name"]))
    for ml in xray.get("midi_layers") or []:
        if isinstance(ml, dict) and ml.get("instrument"):
            instruments.append(str(ml["instrument"]))
    triggers = [t for t in [artist, _split_artist(title)[1], title] if t]
    return {
        "id": slug, "name": slug, "title": title, "artist": artist, "genres": genres, "moods": moods,
        "instruments": instruments, "bpm": round(float(xray["bpm"]), 1) if isinstance(xray.get("bpm"), (int, float)) else None,
        "key": xray.get("key"), "tags": ["deconstructed"] + genres[:3], "triggers": [t.lower() for t in triggers],
    }


def _sections(xray):
    secs = xray.get("sections") or xray.get("sectionsSummary") or []
    return [s for s in secs if isinstance(s, dict)]


def _fmt_secs(secs, with_chords):
    out = []
    for s in secs[:16]:
        name = s.get("name") or s.get("label") or s.get("id") or "section"
        bits = []
        if s.get("bars"):
            bits.append(f"{s['bars']} bars")
        if s.get("energy") is not None:
            bits.append(f"energy {s['energy']}")
        chords = [str(c) for c in (s.get("chords") or [])][:8]
        if with_chords and chords:
            bits.append("`" + " ".join(chords) + "`")
        out.append(f"- **{_clean(name)}**" + (": " + ", ".join(bits) if bits else ""))
    return out


def render_dna_markdown(title, xray, slug=None):
    """A breakdown document (frontmatter + concise musical sections) from a deconstruct xray dict, in the shape
    discover_breakdowns() reads."""
    xray = xray if isinstance(xray, dict) else {}
    slug = _safe_slug(title or xray.get("title"), slug)
    meta = _xray_meta(title, xray, slug)
    analysis = xray.get("analysis") if isinstance(xray.get("analysis"), dict) else {}
    secs = _sections(xray)
    body = [f"# Anatomy: {_clean(meta['title'])}", ""]
    if analysis.get("summary"):
        body += [_clean(analysis["summary"]).strip(), ""]

    harmony = []
    facts = [f"Key **{xray['key']}**" if xray.get("key") else "",
             f"**{meta['bpm']:g} BPM**" if meta.get("bpm") else "",
             f"meter {xray['meter']}" if xray.get("meter") else ""]
    facts = [f for f in facts if f]
    if facts:
        harmony.append("- " + ", ".join(facts) + ".")
    harmony += _fmt_secs([s for s in secs if s.get("chords")], True)
    if harmony:
        body += ["## Harmony & Key", *harmony, ""]

    arc = []
    if analysis.get("arrangement_arc"):
        arc.append(_clean(analysis["arrangement_arc"]).strip())
    arc += _fmt_secs(secs, False)
    if arc:
        body += ["## Arrangement Arc", *arc, ""]

    tex = []
    if analysis.get("instrumentation"):
        tex.append(_clean(analysis["instrumentation"]).strip())
    stems = [s for s in xray.get("stems") or [] if isinstance(s, dict) and s.get("name")]
    if stems:
        tex.append("- Stems: " + ", ".join(
            f"{s['name']}" + (f" ({round(float(s['active_ratio']) * 100)}% active)"
                              if isinstance(s.get("active_ratio"), (int, float)) else "") for s in stems) + ".")
    if tex:
        body += ["## Instrumentation & Texture", *tex, ""]

    why = _clean(analysis.get("why_it_hits") or "").strip()
    if why:
        body += ["## Why It Hits", why, ""]

    prod = []
    if analysis.get("production_secrets"):
        prod.append(_clean(analysis["production_secrets"]).strip())
    prod.append("- Reuse the emotional mechanics (harmonic color, tension and release, texture contrast, groove), "
                "never the melody or lyrics.")
    body += ["## Production Notes", *prod, ""]
    return _frontmatter(meta) + "\n" + "\n".join(body).rstrip() + "\n"


def _num_or_none(v):
    try:
        return float(v) if v not in (None, "", []) else None
    except (TypeError, ValueError):
        return None


def _relpath(path):
    root = os.path.realpath(envfile.REPO_ROOT)
    return os.path.relpath(path, root) if path.startswith(root + os.sep) else path


def save_breakdown(title, markdown=None, xray=None, slug=None, dir_path=None):
    """Save a breakdown as knowledge/breakdowns/<slug>.md (atomic write) and return
    {"id", "path", "reference"}, read back through the same parser discover_breakdowns() uses.
    Raises ValueError on an unsafe slug or when there is nothing to save."""
    if markdown in (None, "") and not isinstance(xray, dict):
        raise ValueError("give markdown or an xray to save")
    meta, body = skills.parse_frontmatter(_clean(markdown)) if markdown not in (None, "") else ({}, "")
    xray_title = xray.get("title") if isinstance(xray, dict) else None
    safe = _safe_slug(title or meta.get("title") or xray_title, slug)
    if markdown in (None, ""):
        text = render_dna_markdown(title, xray, safe)
    else:
        base = _xray_meta(title or meta.get("title"), xray, safe) if (isinstance(xray, dict) or not meta) else {}
        merged = {**{k: v for k, v in base.items() if v not in (None, "", [])}, **meta}
        merged["id"] = merged["name"] = safe
        if title:
            merged["title"] = str(title)
        merged.setdefault("title", safe)
        text = _frontmatter(merged) + "\n" + body.strip() + "\n"
    text = _clean(text)
    root = breakdowns_dir(dir_path)
    os.makedirs(root, exist_ok=True)
    path = os.path.join(root, f"{safe}.md")
    if os.path.dirname(os.path.realpath(path)) != root:
        raise ValueError("the breakdown path escapes the breakdowns folder")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)
    doc = _load_one(path, safe)
    with open(path, encoding="utf-8") as f:
        meta, _ = skills.parse_frontmatter(f.read())
    reference = {"id": safe, "name": doc["name"], "title": doc["title"], "artist": meta.get("artist") or None,
                 "genres": _as_list(meta.get("genres")), "moods": doc["moods"], "instruments": doc["instruments"],
                 "bpm": _num_or_none(meta.get("bpm")), "key": meta.get("key") or None, "chars": doc["chars"]}
    return {"id": safe, "path": _relpath(path), "reference": reference}
