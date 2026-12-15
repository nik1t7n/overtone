"""Open Producer Skills: genre and mixing playbooks in skills/<name>/SKILL.md, picked per turn for the AI Producer.

A skill is a markdown file with a small YAML frontmatter:
    ---
    name: lofi-hiphop
    description: one line
    triggers: [lofi, chillhop, лоуфай, ...]
    ---
    playbook body
Every language a skill answers to lives in its triggers, so adding a skill or a language never touches this code.
A trigger matches where a word starts in the text, so a stem like "пароди" also matches "пародию" and "parody"
matches "parodies". Triggers of one or two characters ("mj") match whole words only.
Selection is deterministic and cheap (no model call): the last user message counts most, then the song's own
style text (vibeDna, title, layer promptPhrases), then the earlier conversation.
"""
import os
import re

try:
    from . import envfile
except ImportError:  # run as a script
    import envfile

DEFAULT_SKILLS_DIR = os.path.join(envfile.REPO_ROOT, "skills")
WEIGHT_MESSAGE, WEIGHT_SONG, WEIGHT_HISTORY = 3.0, 1.5, 1.0
HISTORY_TURNS = 4        # earlier user turns that still count toward a skill
MIN_PARTIAL_CHARS = 400  # a second skill shorter than this after the budget cut is dropped, not squeezed in

_cache = {}


def skills_dir(path=None):
    return os.path.realpath(path or os.environ.get("OVERTONE_SKILLS_DIR") or DEFAULT_SKILLS_DIR)


# ---------------------------------------------------------------- parsing
def _scalar(text):
    text = text.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        return text[1:-1]
    return text


def _flow_list(text):
    """'[a, "b, c", d]' -> ['a', 'b, c', 'd']."""
    items, cur, quote = [], "", None
    for ch in text.strip()[1:-1]:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur += ch
        elif ch in "\"'":
            quote = ch
        elif ch == ",":
            items.append(cur.strip())
            cur = ""
        else:
            cur += ch
    items.append(cur.strip())
    return [i for i in items if i]


def parse_frontmatter(text):
    """(meta dict, body) from a SKILL.md. Supports the YAML subset skills use: scalars, [flow] lists and
    '- item' block lists. A file without frontmatter returns ({}, text)."""
    text = text.lstrip("﻿")
    m = re.match(r"---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text, re.S)
    if not m:
        return {}, text
    meta, key = {}, None
    for line in m.group(1).splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        item = re.match(r"\s*-\s+(.*)", line)
        if item and key is not None:
            if not isinstance(meta.get(key), list):
                meta[key] = []
            meta[key].append(_scalar(item.group(1)))
            continue
        kv = re.match(r"([A-Za-z_][\w-]*)\s*:\s*(.*)", line)
        if not kv:
            continue
        key, value = kv.group(1), kv.group(2).strip()
        if value.startswith("[") and value.endswith("]"):
            meta[key] = _flow_list(value)
        elif value:
            meta[key] = _scalar(value)
        else:
            meta[key] = []
    return meta, text[m.end():].strip()


def _load(path, folder):
    with open(path, encoding="utf-8") as f:
        meta, body = parse_frontmatter(f.read())
    triggers = meta.get("triggers") or []
    if isinstance(triggers, str):
        triggers = _flow_list(triggers) if triggers.startswith("[") else [triggers]
    return {"name": str(meta.get("name") or folder), "description": str(meta.get("description") or ""),
            "triggers": [str(t).strip().lower() for t in triggers if str(t).strip()], "body": body,
            "path": path, "chars": len(body)}


def discover_skills(skills_dir_path=None):
    """Every skills/*/SKILL.md, parsed and sorted by name. Re-read only when a file changes."""
    root = skills_dir(skills_dir_path)
    try:
        folders = sorted(d for d in os.listdir(root) if os.path.isfile(os.path.join(root, d, "SKILL.md")))
    except OSError:
        return []
    paths = [os.path.join(root, d, "SKILL.md") for d in folders]
    stamp = tuple((p, os.stat(p).st_mtime_ns) for p in paths)
    hit = _cache.get(root)
    if hit and hit[0] == stamp:
        return hit[1]
    skills = []
    for folder, path in zip(folders, paths):
        try:
            skills.append(_load(path, folder))
        except (OSError, UnicodeDecodeError):
            continue
    skills.sort(key=lambda s: s["name"])
    _cache[root] = (stamp, skills)
    return skills


def list_skills_meta(skills_dir_path=None):
    """Metadata for GET /api/skills: no bodies or paths."""
    return [{"name": s["name"], "description": s["description"], "triggers": s["triggers"], "chars": s["chars"]}
            for s in discover_skills(skills_dir_path)]


# ---------------------------------------------------------------- selection
def _flatten(value):
    if isinstance(value, dict):
        return " ".join(_flatten(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return " ".join(_flatten(v) for v in value)
    return str(value) if value is not None else ""


def _normalize(text):
    return " " + re.sub(r"[\s_]+", " ", str(text or "").lower().replace("ё", "е")) + " "


def _pattern(trigger):
    # "j-rock", "j rock" and "jrock" are one spelling: separators are optional between the parts
    parts = [re.escape(p) for p in re.split(r"[\s\-]+", trigger.replace("ё", "е")) if p]
    t = r"[\s\-]*".join(parts)
    tail = r"(?!\w)" if len(trigger) <= 2 else ""
    return re.compile(r"(?<!\w)" + t + tail)


def _matches(skill, text):
    pats = skill.get("_patterns")
    if pats is None:
        seen, pats = set(), []
        for t in skill["triggers"]:
            p = _pattern(t)
            if p.pattern not in seen:  # "j-rock" and "j rock" are one trigger
                seen.add(p.pattern)
                pats.append((t, p))
        skill["_patterns"] = pats
    return [t for t, p in pats if p.search(text)]


def _song_text(song_ir):
    if not isinstance(song_ir, dict):
        return ""
    parts = [_flatten(song_ir.get("vibeDna")), str(song_ir.get("title") or "")]
    for layer in song_ir.get("layers") or []:
        if isinstance(layer, dict):
            parts.append(str(layer.get("promptPhrase") or ""))
    return " ".join(parts)


def _history_text(history):
    users = [m for m in (history or []) if isinstance(m, dict) and m.get("role") != "assistant"]
    return " ".join(str(m.get("content") or "") for m in users[-HISTORY_TURNS:])


def _fit(body, budget):
    """The body cut at the last paragraph (or line) break that fits the budget."""
    if len(body) <= budget:
        return body
    cut = body[:budget]
    at = cut.rfind("\n\n")
    if at < budget // 2:
        at = cut.rfind("\n")
    return cut[:at if at > 0 else budget].rstrip()


def select_skills(user_message, song_ir=None, history=None, max_skills=2, max_chars=4200, skills_dir_path=None):
    """Up to max_skills skills relevant to this turn, best first, whose bodies together stay within max_chars.
    Each result: {name, description, body, score, matched, truncated}. No match, no skills."""
    sources = ((WEIGHT_MESSAGE, _normalize(user_message)), (WEIGHT_SONG, _normalize(_song_text(song_ir))),
               (WEIGHT_HISTORY, _normalize(_history_text(history))))
    ranked = []
    for skill in discover_skills(skills_dir_path):
        score, matched = 0.0, []
        for weight, text in sources:
            hits = _matches(skill, text) if text.strip() else []
            if hits:
                # the first hit carries the weight, more distinct hits in the same text add a little
                score += weight * (1 + 0.25 * (len(hits) - 1))
                matched += [h for h in hits if h not in matched]
        if score > 0:
            ranked.append((score, skill, matched))
    ranked.sort(key=lambda r: (-r[0], r[1]["name"]))

    picked, left = [], max(0, int(max_chars))
    for score, skill, matched in ranked[:max(0, int(max_skills))]:
        if left <= 0:
            break
        body = _fit(skill["body"], left)
        truncated = len(body) < len(skill["body"])
        if not body or (truncated and picked and len(body) < MIN_PARTIAL_CHARS):
            break
        picked.append({"name": skill["name"], "description": skill["description"], "body": body,
                       "score": round(score, 2), "matched": matched[:6], "truncated": truncated})
        left -= len(body)
    return picked
