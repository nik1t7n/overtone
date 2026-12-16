#!/usr/bin/env python3
"""Deconstruct a finished recording into an Overtone X-Ray: stems, beat grid, sections, chords, MIDI, analysis.

Usage:
  deconstruct_worker.py JOB_DIR                     (server mode: reads JOB_DIR/request.json)
  deconstruct_worker.py --input SONG.mp3 --out DIR [--stems bs-roformer|demucs|off] [--structure allin1|librosa|off]
                        [--chords chroma|off] [--midi yourmt3|off] [--listener music-flamingo|off] [--title T]

Runs six stages in order (decode, stems, structure, chords, midi, listener) in one fresh process, writing
progress.json atomically at every transition and xray.json LAST (its presence means the job is done). Each model
is released before the next stage loads. A failure writes error.json {"error", "stage", "cancelled": false} and
exits 1; SIGTERM or SIGINT writes {"error": "cancelled by user", "cancelled": true} and exits at once.
"""
import argparse
import json
import os
import re
import shutil
import signal
import sys
import time
import traceback
import unicodedata
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")  # per-op CPU kernels for ops MPS lacks; same results

from workers.deconstruct import (OUT_SR, StageError, chords, clean_text, decode_to_wav, free_torch_memory,  # noqa: E402
                                 listener, log, midi, peak_rss_gb, stems, structure, write_json_atomic)

STAGES = (  # id, label, share of the progress bar
    ("decode", "Decode audio", 3),
    ("stems", "Separate 6 stems", 32),
    ("structure", "BPM, beats & sections", 12),
    ("chords", "Key, chords & energy", 5),
    ("midi", "Editable MIDI layers", 28),
    ("listener", "Musical X-Ray", 20),
)
DEFAULTS = {"stems": "bs-roformer", "structure": "allin1", "chords": "chroma", "midi": "yourmt3", "listener": "music-flamingo"}
BACKEND_LABEL = {"bs-roformer": "BS-RoFormer-SW", "demucs": "Demucs", "allin1": "All-In-One", "librosa": "librosa",
                 "chroma": "chroma HMM", "yourmt3": "YourMT3+", "music-flamingo": "Music Flamingo"}


def resolve_stages(request_stages=None, overrides=None):
    """request.json stages > OVERTONE_DECONSTRUCT_<STAGE> env > defaults; CLI overrides win over all."""
    out = {}
    for k, d in DEFAULTS.items():
        v = (overrides or {}).get(k) or (request_stages or {}).get(k) or os.environ.get(f"OVERTONE_DECONSTRUCT_{k.upper()}") or d
        out[k] = str(v).strip().lower()
    return out


def slugify(text, limit=48):
    s = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:limit].strip("-")


def _q(s):
    return '"' + clean_text(s).replace('"', "'").replace("\n", " ").strip() + '"'


def _flow(items):
    return "[" + ", ".join(_q(x) for x in items if str(x).strip()) + "]"


class Job:
    def __init__(self, job_dir, src_file, title, filename, stage_backends):
        self.dir = Path(job_dir)
        self.work = self.dir / ".work"
        self.src = Path(src_file)
        self.filename = filename or self.src.name
        self.title = clean_text(title or Path(self.filename).stem).strip() or "Untitled"
        self.backends = stage_backends
        self.t0 = time.time()
        self.current = None
        self.fallbacks, self.warnings = [], []
        self.timing = {}
        self.state = [{"id": sid, "label": label, "status": "pending",
                       "backend": "soundfile" if sid == "decode" else stage_backends[sid]} for sid, label, _ in STAGES]
        self.message = "Queued"
        self.sub = 0.0
        self.started = {}

    # ------------------------------------------------------------------ progress
    def _entry(self, sid):
        return next(s for s in self.state if s["id"] == sid)

    def pct(self):
        total = sum(w for _, _, w in STAGES)
        done = sum(w for (sid, _, w) in STAGES if self._entry(sid)["status"] in ("done", "skipped"))
        if self.current:
            w = next(w for sid, _, w in STAGES if sid == self.current)
            done += w * max(0.0, min(0.95, self.sub))
        return int(round(100 * done / total))

    def write_progress(self):
        idx = next((i for i, (sid, _, _) in enumerate(STAGES) if sid == self.current), len(STAGES) - 1)
        payload = {
            "stage": self.current or "done", "stage_index": idx + 1, "stages_total": len(STAGES),
            "pct": 100 if self.current is None and all(s["status"] in ("done", "skipped") for s in self.state) else self.pct(),
            "message": self.message, "stages": self.state, "fallbacks": self.fallbacks,
            "elapsed_sec": round(time.time() - self.t0, 2), "updated": round(time.time(), 2),
        }
        write_json_atomic(self.dir / "progress.json", payload)

    def start(self, sid, message):
        self.current, self.sub, self.message = sid, 0.0, message
        e = self._entry(sid)
        e["status"] = "running"
        self.started[sid] = time.time()
        self.write_progress()
        log(f"stage {sid}: {message}")

    def finish(self, sid, backend=None, status="done", fallback=None):
        e = self._entry(sid)
        elapsed = round(time.time() - self.started.pop(sid, time.time()), 2)
        e.update(status=status, elapsed_sec=elapsed)
        if backend:
            e["backend"] = backend
        if fallback:
            self.fallbacks.append(fallback)
            e["fallback"] = fallback
        self.timing[sid] = elapsed
        self.current, self.sub = None, 0.0
        free_torch_memory()
        self.write_progress()

    def skip(self, sid):
        e = self._entry(sid)
        e.update(status="skipped", backend="off")
        self.timing[sid] = 0.0
        self.write_progress()

    def fail(self, message, stage=None, cancelled=False):
        stage = stage or self.current or ""
        if stage:
            self._entry(stage)["status"] = "error"
        self.message = "Cancelled" if cancelled else clean_text(message)[:300]
        try:
            self.write_progress()
        except OSError:
            pass
        write_json_atomic(self.dir / "error.json", {"error": clean_text(message), "stage": stage, "cancelled": cancelled})

    # ------------------------------------------------------------------ pipeline
    def run(self):
        self.dir.mkdir(parents=True, exist_ok=True)
        self.work.mkdir(parents=True, exist_ok=True)
        for stale in ("xray.json", "error.json"):
            (self.dir / stale).unlink(missing_ok=True)
        self.write_progress()
        b = self.backends

        self.start("decode", "Decoding audio")
        mix = self.work / "mix.wav"
        duration, _, decoder = decode_to_wav(self.src, mix)
        self.finish("decode", decoder)

        st = {"backend": "off", "stems": [], "wav_paths": {}}
        if b["stems"] == "off":
            self.skip("stems")
            self.warnings.append("stems stage is off: no stems, MIDI is transcribed from the full mix")
        else:
            self.start("stems", f"Separating 6 stems with {BACKEND_LABEL.get(b['stems'], b['stems'])}")
            st = stems.run(mix, self.dir, self.work, backend=b["stems"])
            self.finish("stems", st["backend"])

        if b["structure"] == "off":
            sx = structure.run(mix, self.work, duration, backend="off")
            self.skip("structure")
            self.warnings.append("structure stage is off: a 120 BPM 4/4 grid from 0.0 s is assumed")
        else:
            self.start("structure", f"Finding BPM, beats and sections with {BACKEND_LABEL.get(b['structure'], b['structure'])}")
            sx = structure.run(mix, self.work, duration, backend=b["structure"], stem_wavs=st["wav_paths"])
            self.finish("structure", sx["backend"], fallback=sx.get("fallback"))

        ch = {"backend": "off", "key": None, "chords_by_bar": [], "sections": sx["sections"],
              "energy_curve": {"points": 64, "total": [], "stems": {}}}
        if b["chords"] == "off":
            self.skip("chords")
        else:
            self.start("chords", "Reading key, chords and energy")
            ch = chords.run(mix, sx, st["wav_paths"], duration, backend=b["chords"])
            self.finish("chords", ch["backend"])

        md = {"backend": "off", "layers": []}
        if b["midi"] == "off":
            self.skip("midi")
        else:
            self.start("midi", f"Transcribing MIDI with {BACKEND_LABEL.get(b['midi'], b['midi'])}")

            def on_stem(name, i, n):
                self.sub, self.message = i / max(1, n), f"Transcribing {name} ({i + 1}/{n}) with YourMT3+"
                self.write_progress()
            md = midi.run(st["wav_paths"], st["stems"], sx, backend=b["midi"], chords_by_bar=ch["chords_by_bar"],
                          mix_wav=mix, on_stem=on_stem)
            self.finish("midi", md["backend"], fallback=md.get("fallback"))

        an = None
        if b["listener"] == "off":
            self.skip("listener")
        else:
            self.start("listener", f"Listening with {BACKEND_LABEL.get(b['listener'], b['listener'])}")
            facts = {"bpm": sx["bpm"], "meter": sx["meter"], "key": ch.get("key"), "sections": ch["sections"],
                     "stems": st["stems"]}
            an = listener.run(mix, backend=b["listener"], facts=facts)
            self.finish("listener", an["backend"], fallback=an.get("fallback"))

        xray = self.assemble(duration, st, sx, ch, md, an)
        (self.dir / "dna.md").write_text(xray["dna_markdown"], encoding="utf-8")
        self.message = "Done"
        self.write_progress()
        write_json_atomic(self.dir / "xray.json", xray)  # last: its presence tells the server the job is done
        if os.environ.get("OVERTONE_DECONSTRUCT_KEEP_WORK", "").strip() not in ("1", "true", "yes"):
            shutil.rmtree(self.work, ignore_errors=True)
        return xray

    def assemble(self, duration, st, sx, ch, md, an):
        sections = []
        for s in ch.get("sections") or sx["sections"]:
            sections.append({k: s.get(k) for k in ("id", "name", "label", "bars", "start_sec", "end_sec")}
                            | {"energy": s.get("energy"), "chords": s.get("chords") or []})
        analysis = None
        if an and an.get("backend") != "off":
            analysis = {"backend": an["backend"], **{k: an.get(k) or ("" if k != "mood_tags" else [])
                                                     for k in ("summary", "why_it_hits", "instrumentation", "arrangement_arc",
                                                               "production_secrets", "mood_tags", "genre")}}
        models = {"stems": st["backend"], "structure": sx["backend"], "chords": ch["backend"], "midi": md["backend"],
                  "listener": an["backend"] if an else "off"}
        timing = dict(self.timing)
        timing["total"] = round(time.time() - self.t0, 2)
        xray = {
            "version": 1,
            "title": self.title,
            "source_filename": self.filename,
            "duration_sec": round(float(duration), 3),
            "sample_rate": OUT_SR,
            "bpm": sx["bpm"],
            "bpm_confidence": sx["bpm_confidence"],
            "key": ch.get("key"),
            "meter": sx["meter"],
            "beat_offset_sec": sx["beat_offset_sec"],
            "beats": sx["beats"],
            "downbeats": sx["downbeats"],
            "sections": sections,
            "chords_by_bar": ch.get("chords_by_bar") or [],
            "energy_curve": ch.get("energy_curve") or {"points": 64, "total": [], "stems": {}},
            "stems": [{k: s[k] for k in ("name", "ogg", "flac", "peak_db", "rms_db", "active_ratio")} for s in st["stems"]],
            "midi_layers": md.get("layers") or [],
            "analysis": analysis,
            "models_used": models,
            "fallbacks": self.fallbacks,
            "warnings": self.warnings,
            "timing_sec": timing,
            "peak_rss_gb": peak_rss_gb(),
        }
        xray["dna_markdown"] = build_dna(xray)
        return xray


def build_dna(x):
    """Song-anatomy markdown with frontmatter that server/references.py loads like any curated breakdown."""
    title = x["title"]
    artist, song = (title.split(" - ", 1) + [""])[:2] if " - " in title else ("", title)
    a = x.get("analysis") or {}
    instruments = []
    for l in x.get("midi_layers") or []:
        if l.get("instrument") and l["instrument"] not in instruments:
            instruments.append(l["instrument"])
    sid = slugify(title) or "deconstruct"
    genres = [g.strip() for g in re.split(r"[,/;]", a.get("genre") or "") if g.strip()]
    moods = list(a.get("mood_tags") or [])
    triggers = [t for t in (artist.strip().lower(), song.strip().lower()) if t]
    bpm = round(float(x["bpm"])) if x.get("bpm") else ""
    fm = [
        "---",
        f"id: {sid}",
        f"name: {sid}",
        f"title: {_q(title)}",
        f"artist: {_q(artist)}",
        f"genres: {_flow(genres)}",
        f"moods: {_flow(moods)}",
        f"instruments: {_flow(instruments)}",
        f"bpm: {bpm}",
        f"key: {_q(x.get('key') or '')}",
        f"tags: {_flow(['deconstruct', *genres[:2]])}",
        f"triggers: {_flow(triggers)}",
        "---",
    ]
    body = [f"# Anatomy: {clean_text(title)}", ""]
    if a.get("summary"):
        body += [clean_text(a["summary"]), ""]
    body += ["## Harmony", f"- Key **{x.get('key') or 'unknown'}**, {x['meter']}, **{bpm} BPM**."]
    for s in x["sections"]:
        if s.get("chords"):
            body.append(f"- {s['name']}: `{' - '.join(s['chords'])}`")
    body += ["", "## Arrangement Arc"]
    for s in x["sections"]:
        energy = f", energy {s['energy']}" if s.get("energy") is not None else ""
        body.append(f"- **{s['name']}** {s['bars']} bars ({s['start_sec']:.0f}-{s['end_sec']:.0f}s){energy}")
    if a.get("arrangement_arc"):
        body += ["", clean_text(a["arrangement_arc"])]
    body += ["", "## Instrumentation & Texture"]
    active = [f"{s['name']} ({s['rms_db']} dB)" for s in x.get("stems") or [] if float(s.get("active_ratio") or 0) >= 0.03]
    if active:
        body.append("- Stems heard: " + ", ".join(active) + ".")
    for l in x.get("midi_layers") or []:
        n = len(l.get("notes") or []) or len(l.get("drumHits") or [])
        body.append(f"- {l['name']}: `{l['instrument']}`" + (f" kit `{l['drumKit']}`" if l.get("drumKit") else "") + f", {n} events.")
    if a.get("instrumentation"):
        body += ["", clean_text(a["instrumentation"])]
    if a.get("why_it_hits"):
        body += ["", "## Why It Hits", clean_text(a["why_it_hits"])]
    if a.get("production_secrets"):
        body += ["", "## Production Notes", clean_text(a["production_secrets"])]
    return clean_text("\n".join(fm + body).strip() + "\n")


def _parse_args(argv):
    p = argparse.ArgumentParser(description="Overtone deconstruct worker")
    p.add_argument("job_dir", nargs="?")
    p.add_argument("--input")
    p.add_argument("--out")
    p.add_argument("--title")
    for k in DEFAULTS:
        p.add_argument(f"--{k}")
    return p.parse_args(argv)


def main(argv=None):
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    overrides = {k: getattr(args, k) for k in DEFAULTS if getattr(args, k)}
    if args.job_dir:
        job_dir = Path(args.job_dir)
        req = json.loads((job_dir / "request.json").read_text(encoding="utf-8"))
        src = job_dir / (req.get("src_file") or "src.audio")
        job = Job(job_dir, src, args.title or req.get("title"), req.get("filename"),
                  resolve_stages(req.get("stages"), overrides))
    elif args.input and args.out:
        job = Job(args.out, args.input, args.title, Path(args.input).name, resolve_stages(None, overrides))
    else:
        print("usage: deconstruct_worker.py JOB_DIR | --input SONG --out DIR", file=sys.stderr)
        return 2

    def on_signal(signum, _frame):
        try:
            midi.terminate_children()  # an isolated YourMT3 process must not outlive a cancelled job
            job.fail("cancelled by user", cancelled=True)
        finally:
            os._exit(128 + signum)
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    try:
        xray = job.run()
    except StageError as e:
        log(f"deconstruct failed in {e.stage or job.current}: {e}")
        job.fail(str(e), stage=e.stage or job.current)
        return 1
    except Exception as e:
        traceback.print_exc()
        job.fail(f"{type(e).__name__}: {e}", stage=job.current)
        return 1
    print(json.dumps({"status": "ready", "title": xray["title"], "bpm": xray["bpm"], "key": xray["key"],
                      "fallbacks": xray["fallbacks"], "timing_sec": xray["timing_sec"],
                      "peak_rss_gb": xray["peak_rss_gb"]}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
