"""Fast zero-dependency retriever for curated Song-Anatomy breakdowns in knowledge/breakdowns/*.md.

Gives the AI Producer concrete musical craft references (harmonic DNA, hand choreography, syncopation,
motifs, dynamic phrasing) in <2 ms and ~700-1000 tokens per turn without bloated embeddings or rigid rules.
"""
import math
import os
import re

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
