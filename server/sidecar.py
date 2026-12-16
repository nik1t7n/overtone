#!/usr/bin/env python3
"""Overtone sidecar: the audio host in front of ACE Music.

- Proxies everything else to ACE Music (OVERTONE_ACEMUSIC_URL); GET .../pcm with X-Accept-Opus: 1 comes back as
  OGG/Opus (11-16x smaller over slow links), which the studio server decodes back to exact PCM.
- /api/stems/<id>: Demucs htdemucs_6s six-stem split, run on demand in a fresh process (workers/stems_worker.py)
  so no model stays in memory between jobs; results are cached under OVERTONE_SONGS_DIR/<id>/stems/.
- /api/vibe/lego, /api/vibe/repaint, /api/vibe/cover: ACE-Step 1.5 jobs, one fresh process each
  (workers/acestep_worker.py); /api/vibe/jobs/<id> for status, /api/vibe/audio/<id> for the result (Opus,
  ?format=flac). Jobs take JSON (session_id, job_id or audio_b64), multipart/form-data with an audio file, or a raw
  audio body with the fields in the query string.
- /api/vibe/deconstruct: Music reverse-engineering of an uploaded track (workers/deconstruct_worker.py): stems,
  beats and sections, chords, editable MIDI layers and a listening analysis, with live progress.json, cancel at
  /api/vibe/jobs/<id>/cancel and the results at /api/vibe/deconstruct/<id>/{xray,dna,stems/<name>}. Every stage
  runs the engine it is configured for; a fallback happens only when allowed and is always reported.
- /api/vibe/capabilities: which features this host really has, detected from the configured workers.
Heavy jobs run one at a time: the GPU is usually shared with other work.

Configuration is environment only (a .env in the repo root is loaded first); see .env.example.
"""
import base64
import email.parser
import email.policy
import functools
import http.client
import http.server
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

try:
    from . import envfile
except ImportError:  # run as a script: python3 server/sidecar.py
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import envfile

REPO_ROOT = Path(envfile.REPO_ROOT)
WORKERS_DIR = REPO_ROOT / "workers"
STEMS_WORKER = WORKERS_DIR / "stems_worker.py"
ACESTEP_WORKER = WORKERS_DIR / "acestep_worker.py"
DECONSTRUCT_WORKER = WORKERS_DIR / "deconstruct_worker.py"
STEM_NAMES = ("vocals", "drums", "bass", "guitar", "piano", "other")
LEGO_ROLES = ["vocals", "backing_vocals", "drums", "bass", "guitar", "keyboard", "piano", "keys", "synth", "strings",
              "brass", "woodwinds", "percussion", "fx"]
SID_RE = re.compile(r"^[0-9a-f]{32}$")
JOB_RE = re.compile(r"^[0-9a-f]{32}$")
JOB_TIMEOUT = 900
WAIT_SEC = 240  # a POST answers with the result when the job ends within this; otherwise 202 + status_url
JOB_TASKS = ("lego", "repaint", "cover")  # ACE-Step jobs; deconstruct has its own route and runner
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
DECONSTRUCT_MAX_UPLOAD_BYTES = 80 * 1024 * 1024  # a full lossless WAV track
DECONSTRUCT_TIMEOUT = 900
DECONSTRUCT_STAGE_CHOICES = {
    "stems": ("bs-roformer", "demucs", "off"),
    "structure": ("allin1", "librosa", "off"),
    "chords": ("chroma", "off"),
    "midi": ("yourmt3", "off"),
    "listener": ("music-flamingo", "off"),
}
DECONSTRUCT_STAGE_DEFAULTS = {"stems": "bs-roformer", "structure": "allin1", "chords": "chroma", "midi": "yourmt3",
                              "listener": "music-flamingo"}
DECONSTRUCT_STAGE_LABELS = (("decode", "Decode audio"), ("stems", "Separate 6 stems"),
                            ("structure", "BPM, beats & sections"), ("chords", "Key, chords & energy"),
                            ("midi", "Editable MIDI layers"), ("listener", "Musical X-Ray"))
CANCEL_GRACE_SEC = 3


def _bool(v):
    if isinstance(v, str):
        return v.strip().lower() not in ("", "0", "false", "no", "off")
    return bool(v)


class Config:
    def __init__(self, env=None):
        env = os.environ if env is None else env
        self.host = env.get("OVERTONE_SIDECAR_HOST") or "127.0.0.1"
        self.port = int(env.get("OVERTONE_SIDECAR_PORT") or 23766)
        u = urllib.parse.urlparse(env.get("OVERTONE_ACEMUSIC_URL") or "http://127.0.0.1:23764")
        self.up_https = u.scheme == "https"
        self.up_host = u.hostname or "127.0.0.1"
        self.up_port = u.port or (443 if self.up_https else 80)
        data = REPO_ROOT / "data"
        self.songs = Path(env.get("OVERTONE_SONGS_DIR") or data / "songs").expanduser()
        self.jobs = Path(env.get("OVERTONE_JOBS_DIR") or data / "jobs").expanduser()
        self.demucs_python = env.get("OVERTONE_DEMUCS_PYTHON") or sys.executable
        self.acestep_root = Path(env.get("OVERTONE_ACESTEP_ROOT") or WORKERS_DIR).expanduser().resolve()
        repo = self.acestep_root / "ACE-Step-1.5"
        self.acestep_repo = repo if repo.is_dir() else self.acestep_root
        self.acestep_python = env.get("OVERTONE_ACESTEP_PYTHON") or str(self.acestep_repo / ".venv" / "bin" / "python")
        self.acestep_model = env.get("OVERTONE_ACESTEP_MODEL") or "acestep-v15-xl-base"
        self.sheetsage_python = env.get("OVERTONE_SHEETSAGE_PYTHON")
        self.sheetsage_dir = env.get("OVERTONE_SHEETSAGE_DIR")
        self.ffmpeg = env.get("OVERTONE_FFMPEG") or shutil.which("ffmpeg")
        self.deconstruct_python = env.get("OVERTONE_DECONSTRUCT_PYTHON") or ""
        self.deconstruct_models_dir = Path(env.get("OVERTONE_DECONSTRUCT_MODELS_DIR")
                                           or data / "deconstruct-models").expanduser()
        self.deconstruct_yourmt3_dir = env.get("OVERTONE_DECONSTRUCT_YOURMT3_DIR") or ""
        self.deconstruct_stages = {k: (env.get(f"OVERTONE_DECONSTRUCT_{k.upper()}") or v).strip().lower()
                                   for k, v in DECONSTRUCT_STAGE_DEFAULTS.items()}
        self.deconstruct_allow_fallback = "1" if _bool(env.get("OVERTONE_DECONSTRUCT_ALLOW_FALLBACK") or "0") else "0"
        self.deconstruct_device = (env.get("OVERTONE_DECONSTRUCT_DEVICE") or "auto").strip().lower()


CFG = Config()
_heavy = threading.Lock()  # one heavy model process at a time
_sid_locks = {}
_sid_guard = threading.Lock()
_jobs = {}  # id -> {"task", "status", "event", "started", "ended", "proc", "cancelled"}
_jobs_guard = threading.Lock()


def _sid_lock(sid):
    with _sid_guard:
        return _sid_locks.setdefault(sid, threading.Lock())


# ---------------------------------------------------------------- ACE Music
def _upstream(timeout):
    cls = http.client.HTTPSConnection if CFG.up_https else http.client.HTTPConnection
    return cls(CFG.up_host, CFG.up_port, timeout=timeout)


def _upstream_netloc():
    return f"{CFG.up_host}:{CFG.up_port}"


def _upstream_get(path, timeout=30):
    """(status, body bytes); (0, b"") when ACE Music does not answer."""
    conn = _upstream(timeout)
    try:
        conn.request("GET", path, headers={"Host": _upstream_netloc()})
        resp = conn.getresponse()
        return resp.status, resp.read()
    except (OSError, http.client.HTTPException):
        return 0, b""
    finally:
        conn.close()


def _upstream_json(path, timeout=30):
    status, data = _upstream_get(path, timeout)
    try:
        return status, json.loads(data)
    except ValueError:
        return status, None


# ---------------------------------------------------------------- worker detection
@functools.lru_cache(maxsize=None)
def _python_has(python, modules):
    """True when `python` exists and can find every module (find_spec only: no heavy import)."""
    if not python or not (os.path.isfile(python) or shutil.which(python)):
        return False
    code = ("import importlib.util as u, sys; "
            f"sys.exit(0 if all(u.find_spec(m) for m in {list(modules)!r}) else 1)")
    try:
        return subprocess.run([python, "-c", code], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def stems_ready():
    return STEMS_WORKER.is_file() and _python_has(CFG.demucs_python, ("demucs", "torch", "soundfile", "soxr"))


def acestep_ready():
    weights = CFG.acestep_root / "checkpoints" / CFG.acestep_model / "model.safetensors.index.json"
    return ACESTEP_WORKER.is_file() and os.path.isfile(CFG.acestep_python) and weights.is_file() \
        and (CFG.acestep_repo / "acestep").is_dir()


def deconstruct_ready():
    return DECONSTRUCT_WORKER.is_file() and bool(CFG.deconstruct_python) \
        and _python_has(CFG.deconstruct_python, ("torch", "soundfile", "librosa", "scipy"))


def sheetsage_local():
    return bool(CFG.sheetsage_python and CFG.sheetsage_dir and os.path.isfile(CFG.sheetsage_python)
                and os.path.isdir(CFG.sheetsage_dir))


def capabilities():
    status, cover = _upstream_json("/api/cover", timeout=5)
    acemusic = status != 0 and _upstream_get("/api/info", timeout=5)[0] == 200
    vibe = acestep_ready()
    stems = stems_ready()
    return {
        "acemusic": acemusic,
        "stems": stems,
        "stem_names": list(STEM_NAMES),
        "lego": vibe,
        "repaint": vibe,
        "cover": vibe,
        "lego_roles": LEGO_ROLES,
        "sheetsage2": bool(status == 200 and isinstance(cover, dict) and cover.get("ready")),
        "sheetsage_local": sheetsage_local(),
        "deconstruct": deconstruct_ready(),
        "deconstruct_stages": dict(CFG.deconstruct_stages),
        "model": {"stems": "htdemucs_6s" if stems else None, "lego": CFG.acestep_model if vibe else None,
                  "repaint": CFG.acestep_model if vibe else None, "cover": CFG.acestep_model if vibe else None},
    }


# ---------------------------------------------------------------- stems
def _stems_dir(sid):
    return CFG.songs / sid / "stems"


def _stems_reply(sid, meta, cached, elapsed):
    by_name = {s["name"]: s for s in meta["stems"]}
    return {
        "session_id": sid, "status": "ready", "cached": cached, "elapsed_sec": round(elapsed, 3),
        "duration": meta["duration"], "model": meta["model"], "format": meta["format"],
        "stems": [{"name": n, "url": f"/api/stems/{sid}/{n}", "peak_db": by_name[n]["peak_db"],
                   "rms_db": by_name[n]["rms_db"], "active": by_name[n]["active"]}
                  for n in STEM_NAMES if n in by_name],
    }


def _cached_meta(sid):
    try:
        meta = json.loads((_stems_dir(sid) / "meta.json").read_text())
    except (OSError, ValueError):
        return None
    if all((_stems_dir(sid) / f"{n}.ogg").is_file() for n in STEM_NAMES):
        return meta
    return None


def separate_stems(sid):
    """(http_status, body). Runs Demucs once per song; later calls read the cache."""
    t0 = time.time()
    meta = _cached_meta(sid)
    if meta:
        return 200, _stems_reply(sid, meta, True, time.time() - t0)
    if not stems_ready():
        return 503, {"error": "Demucs is not installed on this host (set OVERTONE_DEMUCS_PYTHON)", "session_id": sid}
    with _sid_lock(sid):
        meta = _cached_meta(sid)  # another request may have finished it while we waited
        if meta:
            return 200, _stems_reply(sid, meta, True, time.time() - t0)
        status, info = _upstream_json(f"/api/sessions/{sid}")
        if status != 200 or not isinstance(info, dict):
            return 404, {"error": "unknown session", "session_id": sid}
        if info.get("status") != "complete":
            return 409, {"error": "song is not finished", "session_id": sid, "song_status": info.get("status")}
        status, data = _upstream_get(f"/api/sessions/{sid}/wav", timeout=120)
        if status != 200 or len(data) < 1024:
            return 502, {"error": f"could not read the song audio (HTTP {status})", "session_id": sid}
        out = _stems_dir(sid)
        out.mkdir(parents=True, exist_ok=True)
        src = out / ".source.wav"
        src.write_bytes(data)
        try:
            with _heavy:
                proc = subprocess.run([CFG.demucs_python, str(STEMS_WORKER), str(src), str(out)],
                                      capture_output=True, text=True, timeout=JOB_TIMEOUT)
        except subprocess.TimeoutExpired:
            return 504, {"error": f"separation took longer than {JOB_TIMEOUT} s", "session_id": sid}
        finally:
            src.unlink(missing_ok=True)
        meta = _cached_meta(sid)
        if proc.returncode != 0 or not meta:
            return 500, {"error": "separation failed", "session_id": sid, "detail": proc.stderr[-2000:]}
        return 200, _stems_reply(sid, meta, False, time.time() - t0)


# ---------------------------------------------------------------- ACE-Step jobs: lego / repaint / cover
_NUMERIC = ("bpm", "duration", "start_sec", "end_sec", "steps", "cfg", "seed", "strength")
_TEXT = ("prompt", "caption", "lyrics", "stem_role", "key")
_BOOL = ("match_loudness", "instrumental")


def sniff_audio(raw):
    """True for the containers the worker reads (WAV, AIFF, FLAC, OGG, MP3), by their magic bytes."""
    head = raw[:12]
    return (head[:4] == b"RIFF" and head[8:12] == b"WAVE") or (head[:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC")) \
        or head[:4] in (b"fLaC", b"OggS") or head[:3] == b"ID3" or (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0)


def validate_job(task, body):
    """Check a job request before anything touches the disk. Returns (error or None, request dict for the worker).

    body may carry the audio as session_id (a finished ACE Music song), job_id (an earlier job's result),
    audio_b64 (base64 or a data: URL) or audio_bytes (an uploaded file)."""
    if task not in JOB_TASKS:
        return f"unknown task {task!r}", None
    if not isinstance(body, dict):
        return "send a JSON object", None
    req = {}
    for k in _TEXT:
        if body.get(k) not in (None, ""):
            req[k] = str(body[k])
    for k in _NUMERIC:
        if body.get(k) in (None, ""):
            continue
        try:
            v = float(body[k])
        except (TypeError, ValueError):
            return f"{k} must be a number", None
        req[k] = int(v) if k in ("steps", "seed") else v
    for k in _BOOL:
        if body.get(k) not in (None, ""):
            req[k] = _bool(body[k])

    sources = [k for k in ("session_id", "job_id", "audio_b64", "audio_bytes") if body.get(k)]
    if not sources:
        return "give session_id, job_id, audio_b64 or an audio file", None
    if len(sources) > 1:
        return f"give one audio source, not {', '.join(sources)}", None
    if body.get("session_id") and not SID_RE.match(str(body["session_id"])):
        return "bad session_id", None
    if body.get("job_id") and not JOB_RE.match(str(body["job_id"])):
        return "bad job_id", None

    if req.get("start_sec", 0) < 0:
        return "start_sec must be 0 or more", None
    if "duration" in req and req["duration"] <= 0:
        return "duration must be more than 0", None
    if task == "repaint":
        if "start_sec" not in req or "end_sec" not in req:
            return "repaint needs numeric start_sec and end_sec", None
        if not req["start_sec"] < req["end_sec"]:
            return "need 0 <= start_sec < end_sec", None
    elif task == "lego":
        if not req.get("stem_role"):
            return "lego needs stem_role", None
    elif task == "cover":
        if "strength" in req and not 0.0 <= req["strength"] <= 1.0:
            return "strength must be between 0.0 and 1.0", None
        req["caption"] = req.get("caption") or req.get("prompt") or ""
        if not req["caption"].strip() and not (req.get("lyrics") or "").strip():
            return "cover needs a caption (prompt) or lyrics", None
    req.update(task=task, source={"session_id": body.get("session_id"), "job_id": body.get("job_id")})
    return None, req


def _read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def _write_json_atomic(path, obj):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj))
    os.replace(tmp, path)


def _deconstruct_view(jid, d, live, view):
    """Status of a deconstruct job from its files: xray.json (ready), error.json (error) or progress.json."""
    progress = _read_json(d / "progress.json")
    xray = _read_json(d / "xray.json") if (d / "xray.json").is_file() else None
    if live and live.get("ended"):
        view["elapsed_sec"] = round(live["ended"] - live["started"], 2)
    elif live:
        view["elapsed_sec"] = round(time.time() - live["started"], 2)
    if isinstance(xray, dict):
        base = f"/api/vibe/deconstruct/{jid}"
        stems = []
        for st in xray.get("stems") or []:
            name = st.get("name") if isinstance(st, dict) else None
            if name in STEM_NAMES and (d / "stems" / f"{name}.ogg").is_file():
                stems.append({"name": name, "url": f"{base}/stems/{name}", "flac_url": f"{base}/stems/{name}?format=flac",
                              "peak_db": st.get("peak_db"), "rms_db": st.get("rms_db"),
                              "active_ratio": st.get("active_ratio")})
        timing = xray.get("timing_sec") or {}
        if "elapsed_sec" not in view and isinstance(timing, dict) and timing.get("total") is not None:
            view["elapsed_sec"] = timing["total"]
        view.update(
            status="ready", xray_url=f"{base}/xray", dna_url=f"{base}/dna", stems=stems,
            summary={
                "title": xray.get("title"), "bpm": xray.get("bpm"), "key": xray.get("key"),
                "duration_sec": xray.get("duration_sec"), "sections_count": len(xray.get("sections") or []),
                "stems_count": len(stems), "midi_layers_count": len(xray.get("midi_layers") or []),
                "models_used": xray.get("models_used") or {}, "fallbacks": xray.get("fallbacks") or [],
                "warnings": xray.get("warnings") or [], "timing_sec": timing,
            },
        )
        return view
    err = _read_json(d / "error.json") if (d / "error.json").is_file() else None
    if err is not None:
        err = err if isinstance(err, dict) else {"error": str(err)}
        view.update(status="error", error=err.get("error") or "deconstruct failed", stage=err.get("stage"),
                    cancelled=bool(err.get("cancelled")), progress=progress)
        return view
    view.update(status=(live or {}).get("status", "lost"), cancel_url=f"/api/vibe/jobs/{jid}/cancel",
                progress=progress)
    return view


def _job_view(jid):
    d = CFG.jobs / jid
    with _jobs_guard:
        live = _jobs.get(jid)
    view = {"id": jid, "status_url": f"/api/vibe/jobs/{jid}"}
    try:
        req = json.loads((d / "request.json").read_text())
        view["task"] = req.get("task")
    except (OSError, ValueError):
        return None
    if view["task"] == "deconstruct":
        return _deconstruct_view(jid, d, live, view)
    if (d / "meta.json").is_file() and (d / "audio.ogg").is_file():
        meta = json.loads((d / "meta.json").read_text())
        view.update(
            status="ready", audio_url=f"/api/vibe/audio/{jid}", flac_url=f"/api/vibe/audio/{jid}?format=flac",
            duration=meta["duration"], offset_sec=meta.get("offset_sec", 0.0), model=meta.get("model"),
            peak_db=meta.get("peak_db"), rms_db=meta.get("rms_db"), context_rms_db=meta.get("context_rms_db"),
            suggested_gain_db=meta.get("suggested_gain_db"), gain_db=meta.get("gain_db"),
            timing_sec=meta.get("timing_sec"), peak_rss_gb=meta.get("peak_rss_gb"),
        )
        if live and live.get("ended"):
            view["elapsed_sec"] = round(live["ended"] - live["started"], 2)
        return view
    if (d / "error.json").is_file():
        err = _read_json(d / "error.json") or {}
        view.update(status="error", error=err.get("error"))
        if err.get("cancelled"):
            view["cancelled"] = True
        return view
    view["status"] = (live or {}).get("status", "lost")  # "lost": the server restarted while it ran
    if live:
        view["elapsed_sec"] = round(time.time() - live["started"], 2)
        view["cancel_url"] = f"/api/vibe/jobs/{jid}/cancel"
    return view


def _stop_proc(proc):
    """SIGTERM the worker's process group (the worker and anything it started), SIGKILL after CANCEL_GRACE_SEC."""
    if proc.poll() is not None:
        return
    for sig, wait in ((signal.SIGTERM, CANCEL_GRACE_SEC), (signal.SIGKILL, 5)):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            try:
                proc.send_signal(sig)
            except ProcessLookupError:
                return
        try:
            proc.wait(timeout=wait)
            return
        except subprocess.TimeoutExpired:
            continue


def _cancel_error(d):
    stage = (_read_json(d / "progress.json") or {}).get("stage")
    return {"error": "cancelled by user", "stage": stage, "cancelled": True}


def _run_worker_job(jid, argv, env, timeout):
    """Run one job's worker in its own process group, waiting for the heavy lock first. The live job keeps the
    process so cancel_job() can stop it; every way out leaves a final state (the worker's result or error.json)."""
    d = CFG.jobs / jid
    with _jobs_guard:
        job = _jobs[jid]
    is_deconstruct = job.get("task") == "deconstruct"
    try:
        with _heavy:
            with _jobs_guard:
                if job.get("cancelled"):
                    return  # cancelled while queued: cancel_job() already wrote error.json
                job["status"] = "running"
                logf = open(d / "worker.log", "w")
                try:
                    proc = subprocess.Popen(argv, env=env, stdout=subprocess.DEVNULL, stderr=logf,
                                            start_new_session=True)
                except BaseException:
                    logf.close()
                    raise
                job["proc"] = proc
            try:
                rc = proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                _stop_proc(proc)
                stage = (_read_json(d / "progress.json") or {}).get("stage")
                _write_json_atomic(d / "error.json", {"error": f"job took longer than {timeout} s", "stage": stage,
                                                      "cancelled": False})
                return
            finally:
                logf.close()
        if job.get("cancelled"):
            _write_json_atomic(d / "error.json", _cancel_error(d))
            return
        done_file = d / ("xray.json" if is_deconstruct else "meta.json")
        if (rc != 0 or not done_file.is_file()) and not (d / "error.json").is_file():
            stage = (_read_json(d / "progress.json") or {}).get("stage")
            try:
                tail = (d / "worker.log").read_text(errors="replace")[-600:].strip()
            except OSError:
                tail = ""
            msg = f"worker exited with code {rc}" if rc != 0 else "worker finished without a result"
            out = {"error": msg, "stage": stage, "cancelled": False}
            if tail:
                out["detail"] = tail
            _write_json_atomic(d / "error.json", out)
    except Exception as e:  # never leave a job without a final state
        _write_json_atomic(d / "error.json", {"error": f"{type(e).__name__}: {e}", "cancelled": False})
    finally:
        job["ended"] = time.time()
        job["status"] = "done"
        job["proc"] = None
        job["event"].set()


def _run_job(jid):
    env = {**os.environ, "OVERTONE_ACESTEP_ROOT": str(CFG.acestep_root)}
    _run_worker_job(jid, [CFG.acestep_python, str(ACESTEP_WORKER), str(CFG.jobs / jid)], env, JOB_TIMEOUT)


def cancel_job(jid):
    """(http_status, body). Stops a queued or running job of this sidecar; a settled job answers 409."""
    d = CFG.jobs / jid
    if not JOB_RE.match(jid) or not (d / "request.json").is_file():
        return 404, {"error": "unknown job", "id": jid}
    with _jobs_guard:
        job = _jobs.get(jid)
        settled = job is None or job["status"] == "done" or job.get("cancelled") \
            or (d / "xray.json").is_file() or (d / "error.json").is_file()
        if settled:
            view = _job_view(jid) if job is None else None
        else:
            job["cancelled"] = True
            proc = job.get("proc")
    if settled:
        return 409, {"error": "the job has already finished", "id": jid,
                     "status": (view or {}).get("status") or (job or {}).get("status")}
    if proc is not None:
        _stop_proc(proc)
    _write_json_atomic(d / "error.json", _cancel_error(d))
    return 200, {"id": jid, "status": "cancelled"}


def _stage_source(d, body, m4a=False):
    """Write the source audio into the job dir. Returns (error, http status) or (src_file name, None)."""
    if body.get("session_id"):
        sid = body["session_id"]
        status, data = _upstream_get(f"/api/sessions/{sid}/wav", timeout=120)
        if status != 200 or len(data) < 1024:
            return f"could not read the song audio (HTTP {status})", 404
        (d / "src.wav").write_bytes(data)
        return "src.wav", None
    if body.get("job_id"):
        f = CFG.jobs / str(body["job_id"]) / "audio.flac"
        if not f.is_file():
            return "unknown job_id", 404
        try:
            os.link(f, d / "src.flac")
        except OSError:
            shutil.copyfile(f, d / "src.flac")
        return "src.flac", None
    raw = body.get("audio_bytes")
    if raw is None:
        try:
            raw = base64.b64decode(str(body["audio_b64"]).split(",", 1)[-1], validate=False)
        except ValueError:
            return "audio_b64 is not base64", 400
    if not (sniff_audio(raw) or (m4a and raw[4:8] == b"ftyp")):
        return f"the audio is not WAV, AIFF, FLAC, MP3{', M4A' if m4a else ''} or OGG", 400
    (d / "src.audio").write_bytes(raw)
    return "src.audio", None


def _new_job(task):
    return {"task": task, "status": "queued", "event": threading.Event(), "started": time.time(), "ended": None,
            "proc": None, "cancelled": False}


def _wait_and_view(jid, job, body, default_wait):
    try:
        wait = float(body.get("wait_sec", default_wait))
    except (TypeError, ValueError):
        wait = default_wait
    job["event"].wait(max(0.0, min(wait, WAIT_SEC)))
    view = _job_view(jid)
    if view["status"] == "ready":
        return 200, view
    if view["status"] == "error":
        return 500, view
    return 202, view


def start_vibe_job(task, body):
    """Validate, stage the source audio, start the job; return (http_status, body)."""
    err, req = validate_job(task, body)
    if err:
        return 400, {"error": err}
    if not acestep_ready():
        return 503, {"error": "ACE-Step 1.5 is not installed on this host (set OVERTONE_ACESTEP_ROOT)"}
    jid = os.urandom(16).hex()
    d = CFG.jobs / jid
    d.mkdir(parents=True)
    src_file, status = _stage_source(d, body)
    if status:
        shutil.rmtree(d, ignore_errors=True)
        out = {"error": src_file}
        if body.get("session_id"):
            out["session_id"] = body["session_id"]
        return status, out
    req.update(src_file=src_file, model=CFG.acestep_model)
    (d / "request.json").write_text(json.dumps(req))
    job = _new_job(task)
    with _jobs_guard:
        _jobs[jid] = job
    threading.Thread(target=_run_job, args=(jid,), daemon=True).start()
    return _wait_and_view(jid, job, body, WAIT_SEC)


# ---------------------------------------------------------------- deconstruct (music reverse-engineering)
def validate_deconstruct(body):
    """(error or None, http status, request dict for the worker). Stage overrides come as top-level fields or a
    `stages` object; a stage not given uses this host's OVERTONE_DECONSTRUCT_<STAGE> default."""
    if not isinstance(body, dict):
        return "send a JSON object", 400, None
    sources = [k for k in ("session_id", "job_id", "audio_b64", "audio_bytes") if body.get(k)]
    if not sources:
        return "upload an audio file (audio or file field), audio_b64, session_id or job_id", 400, None
    if len(sources) > 1:
        return f"give one audio source, not {', '.join(sources)}", 400, None
    if body.get("session_id") and not SID_RE.match(str(body["session_id"])):
        return "bad session_id", 400, None
    if body.get("job_id") and not JOB_RE.match(str(body["job_id"])):
        return "bad job_id", 400, None
    given = body.get("stages") if isinstance(body.get("stages"), dict) else {}
    if body.get("stages") not in (None, "") and not isinstance(body.get("stages"), dict):
        return "stages must be an object", 400, None
    stages = {}
    for stage, choices in DECONSTRUCT_STAGE_CHOICES.items():
        override = body.get(stage) if body.get(stage) not in (None, "") else given.get(stage)
        if override not in (None, ""):
            value = str(override).strip().lower()
            if value not in choices:
                return f"{stage} must be one of {', '.join(choices)} (got {override!r})", 400, None
        else:
            value = CFG.deconstruct_stages.get(stage, DECONSTRUCT_STAGE_DEFAULTS[stage])
            if value not in choices:
                return (f"OVERTONE_DECONSTRUCT_{stage.upper()}={value!r} on this host is not one of "
                        f"{', '.join(choices)}"), 503, None
        stages[stage] = value
    req = {"task": "deconstruct", "stages": stages}
    if body.get("title") not in (None, ""):
        req["title"] = str(body["title"]).strip()[:200]
    if body.get("filename") not in (None, ""):
        req["filename"] = os.path.basename(str(body["filename"]).replace("\\", "/")).strip()[:200]
    req["source"] = {"session_id": body.get("session_id"), "job_id": body.get("job_id")}
    return None, None, req


def _initial_progress(stages):
    rows = [{"id": sid, "label": label, "backend": "ffmpeg" if sid == "decode" else stages[sid],
             "status": "skipped" if sid != "decode" and stages[sid] == "off" else "pending"}
            for sid, label in DECONSTRUCT_STAGE_LABELS]
    return {"status": "queued", "stage": "queued", "stage_index": 0, "stages_total": len(rows), "pct": 0,
            "message": "Waiting for the audio engine", "stages": rows, "fallbacks": []}


def _deconstruct_env(stages):
    env = {**os.environ,
           "OVERTONE_DECONSTRUCT_MODELS_DIR": str(CFG.deconstruct_models_dir),
           "OVERTONE_DECONSTRUCT_ALLOW_FALLBACK": CFG.deconstruct_allow_fallback,
           "OVERTONE_DECONSTRUCT_DEVICE": CFG.deconstruct_device,
           "PYTHONUNBUFFERED": "1"}
    if CFG.deconstruct_yourmt3_dir:
        env["OVERTONE_DECONSTRUCT_YOURMT3_DIR"] = CFG.deconstruct_yourmt3_dir
    for stage, value in stages.items():
        env[f"OVERTONE_DECONSTRUCT_{stage.upper()}"] = value
    return env


def _run_deconstruct_job(jid):
    req = _read_json(CFG.jobs / jid / "request.json") or {}
    stages = req.get("stages") or dict(CFG.deconstruct_stages)
    _run_worker_job(jid, [CFG.deconstruct_python, str(DECONSTRUCT_WORKER), str(CFG.jobs / jid)],
                    _deconstruct_env(stages), DECONSTRUCT_TIMEOUT)


def start_deconstruct_job(body):
    """Validate, stage the track, queue the job; return (http_status, body). Answers at once (202) by default."""
    err, status, req = validate_deconstruct(body)
    if err:
        return status, {"error": err}
    if not deconstruct_ready():
        return 503, {"error": "Deconstruct is not installed on this host: run make setup-deconstruct or set "
                              "OVERTONE_DECONSTRUCT_PYTHON to a Python with torch, soundfile, librosa and scipy"}
    jid = os.urandom(16).hex()
    d = CFG.jobs / jid
    d.mkdir(parents=True)
    src_file, status = _stage_source(d, body, m4a=True)
    if status:
        shutil.rmtree(d, ignore_errors=True)
        return status, {"error": src_file}
    req["src_file"] = src_file
    _write_json_atomic(d / "progress.json", _initial_progress(req["stages"]))
    (d / "request.json").write_text(json.dumps(req))
    job = _new_job("deconstruct")
    with _jobs_guard:
        _jobs[jid] = job
    threading.Thread(target=_run_deconstruct_job, args=(jid,), daemon=True).start()
    return _wait_and_view(jid, job, body, 0)


def parse_job_body(content_type, raw, query=""):
    """A job request as a dict from JSON, multipart/form-data (audio in an `audio` or `file` part) or a raw audio
    body (fields in the query string). Raises ValueError on a malformed body."""
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    if ctype.startswith("multipart/"):
        msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(
            b"Content-Type: " + content_type.encode("latin-1") + b"\r\n\r\n" + raw)
        if not msg.is_multipart():
            raise ValueError("malformed multipart body")
        body = {}
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if not name:
                continue
            data = part.get_payload(decode=True) or b""
            if part.get_filename() is not None or name in ("audio", "file"):
                body["audio_bytes"] = data
                if part.get_filename() and not body.get("filename"):
                    body["filename"] = part.get_filename()
            else:
                body[name] = data.decode(part.get_content_charset() or "utf-8", "replace")
        return body
    if ctype.startswith("audio/") or ctype == "application/octet-stream":
        body = {k: v[-1] for k, v in urllib.parse.parse_qs(query).items()}
        body["audio_bytes"] = raw
        return body
    body = json.loads(raw or b"{}")
    if not isinstance(body, dict):
        raise ValueError("send a JSON object")
    return body


# ---------------------------------------------------------------- Opus for PCM
def encode_f32_to_opus(pcm_bytes):
    """float32 48 kHz stereo PCM -> OGG/Opus bytes, or None when no encoder is installed."""
    try:
        import numpy as np
        import soundfile as sf
        import io
        buf = io.BytesIO()
        sf.write(buf, np.frombuffer(pcm_bytes, dtype="<f4").reshape(-1, 2), 48000, format="OGG", subtype="OPUS")
        return buf.getvalue()
    except ImportError:
        pass
    if not CFG.ffmpeg:
        return None
    p = subprocess.run([CFG.ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", "48000", "-ac", "2",
                        "-i", "pipe:0", "-c:a", "libopus", "-b:a", "160k", "-f", "ogg", "pipe:1"],
                       input=pcm_bytes, capture_output=True)
    return p.stdout if p.returncode == 0 and p.stdout else None


# ---------------------------------------------------------------- HTTP
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "OvertoneSidecar"

    def log_message(self, fmt, *args):
        pass

    def _read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n > 0 else b""

    def _send_json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _send_file(self, path, ctype="audio/ogg", cache="public, max-age=86400"):
        size = path.stat().st_size
        start, end = 0, size - 1
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", self.headers.get("Range", "").strip())
        partial = bool(m and (m.group(1) or m.group(2)))
        if partial:
            if m.group(1):
                start = int(m.group(1))
                end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
            else:
                start = max(0, size - int(m.group(2)))
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", cache)
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:
            f.seek(start)
            self.wfile.write(f.read(end - start + 1))

    def _deconstruct_asset(self, jid, rest, query):
        """xray.json, dna.md and stems of a finished deconstruct job, immutable once written."""
        d = CFG.jobs / jid
        if not JOB_RE.match(jid) or not (d / "request.json").is_file():
            self._send_json(404, {"error": "unknown job", "id": jid})
            return
        immutable = "public, max-age=31536000, immutable"
        if not (d / "xray.json").is_file():
            self._send_json(409, _job_view(jid) or {"error": "not ready", "id": jid})
            return
        if rest == ["xray"]:
            self._send_file(d / "xray.json", "application/json", immutable)
        elif rest == ["dna"] and (d / "dna.md").is_file():
            self._send_file(d / "dna.md", "text/markdown; charset=utf-8", immutable)
        elif len(rest) == 2 and rest[0] == "stems":
            name = urllib.parse.unquote(rest[1])
            flac = "format=flac" in query or name.endswith(".flac")
            name = name.removesuffix(".flac").removesuffix(".ogg")
            f = d / "stems" / f"{name}.{'flac' if flac else 'ogg'}"
            if name not in STEM_NAMES or not f.is_file():
                self._send_json(404, {"error": "no such stem", "id": jid, "stem": name})
                return
            self._send_file(f, "audio/flac" if flac else "audio/ogg", immutable)
        else:
            self._send_json(404, {"error": "not found", "id": jid})

    def _local(self):
        """Handle Overtone routes; return False when the request belongs to ACE Music."""
        path, _, query = self.path.partition("?")
        parts = path.strip("/").split("/")
        if path == "/api/vibe/capabilities" and self.command in ("GET", "HEAD"):
            self._send_json(200, capabilities())
            return True
        if len(parts) == 3 and parts[:2] == ["api", "vibe"] and parts[2] in JOB_TASKS and self.command == "POST":
            if int(self.headers.get("Content-Length") or 0) > MAX_UPLOAD_BYTES:
                self.close_connection = True
                self._send_json(413, {"error": f"upload is larger than {MAX_UPLOAD_BYTES // 2**20} MB"})
                return True
            try:
                body = parse_job_body(self.headers.get("Content-Type"), self._read_body(), query)
            except ValueError as e:
                self._send_json(400, {"error": f"bad request body: {e}"})
                return True
            status, out = start_vibe_job(parts[2], body)
            self._send_json(status, out)
            return True
        if path == "/api/vibe/deconstruct" and self.command == "POST":
            if int(self.headers.get("Content-Length") or 0) > DECONSTRUCT_MAX_UPLOAD_BYTES:
                self.close_connection = True
                self._send_json(413, {"error": f"upload is larger than {DECONSTRUCT_MAX_UPLOAD_BYTES // 2**20} MB"})
                return True
            try:
                body = parse_job_body(self.headers.get("Content-Type"), self._read_body(), query)
            except ValueError as e:
                self._send_json(400, {"error": f"bad request body: {e}"})
                return True
            status, out = start_deconstruct_job(body)
            self._send_json(status, out)
            return True
        if len(parts) == 5 and parts[:3] == ["api", "vibe", "jobs"] and parts[4] == "cancel" \
                and self.command == "POST":
            self._read_body()
            status, out = cancel_job(parts[3])
            self._send_json(status, out)
            return True
        if len(parts) in (5, 6) and parts[:3] == ["api", "vibe", "deconstruct"] and self.command in ("GET", "HEAD"):
            self._deconstruct_asset(parts[3], parts[4:], query)
            return True
        if len(parts) == 4 and parts[:3] in (["api", "vibe", "jobs"], ["api", "vibe", "audio"]) \
                and self.command in ("GET", "HEAD"):
            jid = parts[3]
            view = _job_view(jid) if JOB_RE.match(jid) else None
            if view is None:
                self._send_json(404, {"error": "unknown job", "id": jid})
            elif parts[2] == "jobs":
                self._send_json(200, view)
            elif view["status"] != "ready":
                self._send_json(409, view)
            elif "format=flac" in query:
                self._send_file(CFG.jobs / jid / "audio.flac", "audio/flac", "public, max-age=31536000, immutable")
            else:
                self._send_file(CFG.jobs / jid / "audio.ogg", "audio/ogg", "public, max-age=31536000, immutable")
            return True
        if len(parts) < 3 or parts[:2] != ["api", "stems"]:
            return False
        sid = parts[2]
        if not SID_RE.match(sid):
            self._read_body()
            self._send_json(400, {"error": "bad session id"})
            return True
        if len(parts) == 3 and self.command == "POST":
            self._read_body()
            status, body = separate_stems(sid)
            self._send_json(status, body)
            return True
        if len(parts) == 3 and self.command in ("GET", "HEAD"):
            meta = _cached_meta(sid)
            if meta:
                self._send_json(200, _stems_reply(sid, meta, True, 0.0))
            else:
                self._send_json(404, {"session_id": sid, "status": "none"})
            return True
        if len(parts) == 4 and self.command in ("GET", "HEAD"):
            name = parts[3].removesuffix(".ogg")
            f = _stems_dir(sid) / f"{name}.ogg"
            if name not in STEM_NAMES or not f.is_file():
                self._send_json(404, {"error": "no such stem", "session_id": sid, "stem": name})
                return True
            self._send_file(f)
            return True
        self._read_body()
        self._send_json(405, {"error": "method not allowed"})
        return True

    def _route(self):
        try:
            if not self._local():
                self._proxy()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _proxy(self):
        want_opus = self.command == "GET" and ("/pcm?" in self.path or self.path.endswith("/pcm")) \
            and self.headers.get("X-Accept-Opus") == "1"
        body = self._read_body() if "Content-Length" in self.headers else None
        fwd = {k: v for k, v in self.headers.items()
               if k.lower() not in ("host", "connection", "proxy-connection", "x-accept-opus")}
        fwd["Host"] = _upstream_netloc()
        conn = _upstream(300)
        try:
            try:
                conn.request(self.command, self.path, body=body, headers=fwd)
                resp = conn.getresponse()
            except OSError:
                self._send_json(502, {"error": "ACE Music is not reachable"})
                return

            if want_opus and resp.status == 200:
                pcm = resp.read()
                opus = encode_f32_to_opus(pcm) if len(pcm) >= 16384 and len(pcm) % 8 == 0 else None
                self.send_response(200)
                for k, v in resp.getheaders():
                    if k.lower() not in ("content-length", "transfer-encoding", "connection"):
                        self.send_header(k, v)
                if opus is not None:
                    self.send_header("X-Opus-Encoded", "1")
                    self.send_header("X-PCM-Bytes", str(len(pcm)))
                out = pcm if opus is None else opus
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
                return

            ctype = (resp.getheader("Content-Type") or "").lower()
            is_stream = "text/event-stream" in ctype or resp.getheader("Transfer-Encoding", "").lower() == "chunked"
            if not is_stream:
                data = resp.read()
                self.send_response(resp.status, resp.reason)
                for k, v in resp.getheaders():
                    if k.lower() not in ("content-length", "transfer-encoding", "connection"):
                        self.send_header(k, v)
                upstream_len = resp.getheader("Content-Length") if self.command == "HEAD" else None
                self.send_header("Content-Length", upstream_len or str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return

            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                    self.send_header(k, v)
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            while True:
                chunk = resp.read(4096) if "text/event-stream" not in ctype else resp.read1(1024)
                if not chunk:
                    break
                self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            self.close_connection = True
        finally:
            conn.close()

    do_GET = _route
    do_POST = _route
    do_PUT = _route
    do_DELETE = _route
    do_PATCH = _route
    do_HEAD = _route
    do_OPTIONS = _route


class SidecarServer(http.server.ThreadingHTTPServer):
    daemon_threads = True


def main():
    global CFG
    envfile.load_repo_env()
    CFG = Config()
    CFG.songs.mkdir(parents=True, exist_ok=True)
    CFG.jobs.mkdir(parents=True, exist_ok=True)
    srv = SidecarServer((CFG.host, CFG.port), Handler)
    print(f"Overtone sidecar on http://{CFG.host}:{CFG.port} -> ACE Music {_upstream_netloc()}  "
          f"stems: {'yes' if stems_ready() else 'no'}  ace-step (lego/repaint/cover): "
          f"{'yes' if acestep_ready() else 'no'}  deconstruct: {'yes' if deconstruct_ready() else 'no'}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
