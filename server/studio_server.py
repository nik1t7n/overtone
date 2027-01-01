#!/usr/bin/env python3
"""Overtone studio server (pure Python standard library).

- Serves the web studio from web/ at '/', '/studio/*' and '/fonts/*' with ETag/304 validation.
- POST /api/vibe/chat streams the AI Producer as SSE: `status`, `trace` (skills loaded, critic score, result),
  `delta` text, `patch` and `actions` (parsed fenced blocks), `error`, `done`. The LLM is any provider
  server/llm.py supports. Before the prompt is built, matching skills/*/SKILL.md playbooks are picked
  (server/skills.py) and the song is audited (server/critic.py); both go into the prompt only when they apply.
- POST /api/references/save writes a song-anatomy breakdown (e.g. a deconstructed track's DNA) into
  knowledge/breakdowns/, standalone or with a sidecar; GET /api/references lists them.
- GET /api/skills lists the installed skills. GET|HEAD /api/soundfont serves the General MIDI SoundFont
  (OVERTONE_SOUNDFONT, else the first .sf2/.sf3 in data/soundfonts/; `make soundfont` downloads one).
- Everything else goes to an optional audio backend: the Overtone sidecar (OVERTONE_SIDECAR_URL, which fronts ACE
  Music with stems, Lego, Repaint and Cover) or ACE Music directly (OVERTONE_ACEMUSIC_URL). PCM comes from the
  sidecar as Opus (11-16x smaller), is decoded back to exact float32 48 kHz stereo with ffmpeg, and is cached in
  RAM with immutable covers, examples, scores and stems.
- With no backend configured, or one that does not answer, the studio runs standalone: capabilities, info,
  sessions and cover state answer with clean empty JSON, so the WebAudio DAW and the AI Producer work at once.

Configuration is environment only (a .env in the repo root is loaded first); see .env.example.
"""
import base64
import binascii
import collections
import http.client
import http.server
import json
import mimetypes
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

try:
    from . import claude_voice, critic, earshot_ears, envfile, llm, prompt, references, skills, taste
except ImportError:  # run as a script: python3 server/studio_server.py
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import claude_voice
    import critic
    import earshot_ears
    import envfile
    import llm
    import prompt
    import references
    import skills
    import taste

MAX_PCM_CACHE_BYTES = 128 * 1024 * 1024
MAX_ASSET_CACHE_BYTES = 256 * 1024 * 1024  # covers, examples, scores and Demucs stems (~1.7 MB each)
UPSTREAM_TIMEOUT_S = 300
STREAM_BODY_ABOVE = 1024 * 1024  # request bodies past this go to the backend as they arrive, never held whole
DECONSTRUCT_MAX_UPLOAD_BYTES = 80 * 1024 * 1024  # matches the sidecar: a full lossless WAV track
LISTEN_MAX_BYTES = 40 * 1024 * 1024  # a rendered mix for Listen & Improve: ~3.5 min of 48 kHz stereo 16-bit WAV
TASTE_MAX_BODY_BYTES = 64 * 1024
IMMUTABLE = "public, max-age=31536000, immutable"
DOWN_RETRY_S = 10  # after a failed connect, answer standalone for this long before trying the backend again
UI_PREFIXES = ("/studio/", "/fonts/")
SOUNDFONT_DIR = os.path.join(envfile.REPO_ROOT, "data", "soundfonts")
SOUNDFONT_EXTS = (".sf2", ".sf3")
SOUNDFONT_CACHE = "public, max-age=604800"
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2",
    ".ttf": "font/ttf", ".png": "image/png", ".mp3": "audio/mpeg", ".txt": "text/plain; charset=utf-8",
}
LOOPBACK = ("127.0.0.1", "localhost", "::1", "0.0.0.0", "")

STANDALONE_CAPABILITIES = {"stems": False, "lego": False, "repaint": False, "cover": False, "sheetsage2": False,
                           "acemusic": False, "deconstruct": False, "deconstruct_stages": None}
DECONSTRUCT_NEEDS_SIDECAR = ("Deconstruct requires the Overtone audio sidecar (set OVERTONE_SIDECAR_URL and run "
                             "make setup-deconstruct)")
STANDALONE_REPLIES = {
    "/api/info": {"readiness": "standalone", "mode": "standalone", "busy": False, "running": [], "queued": []},
    "/api/sessions": {"sessions": [], "more": False},
    "/api/cover": {"ready": False},
}


# ---------------------------------------------------------------- configuration
class Settings:
    def __init__(self, host="127.0.0.1", port=23765, upstream=None, upstream_kind=None, web_root=None, ffmpeg=None,
                 connect_timeout=2.0):
        self.host, self.port = host, int(port)
        self.upstream_kind = upstream_kind if upstream else None
        self.upstream = Upstream(upstream, connect_timeout) if upstream else None
        self.web_root = os.path.realpath(web_root or os.path.join(envfile.REPO_ROOT, "web"))
        self.ffmpeg = ffmpeg

    @classmethod
    def from_env(cls, env=None):
        env = os.environ if env is None else env
        host = env.get("OVERTONE_HOST") or "127.0.0.1"
        port = int(env.get("OVERTONE_PORT") or 23765)
        url, kind = env.get("OVERTONE_SIDECAR_URL"), "sidecar"
        if not url and env.get("ACEMUSIC_REMOTE_HOST"):  # legacy names
            url = f"http://{env['ACEMUSIC_REMOTE_HOST']}:{env.get('ACEMUSIC_REMOTE_PORT') or 23766}"
        if not url:
            url, kind = env.get("OVERTONE_ACEMUSIC_URL"), "acemusic"
        if url and _points_at_self(url, host, port):
            print(f"overtone: ignoring backend {url}: it is this server's own address", file=sys.stderr)
            url = None
        ffmpeg = env.get("OVERTONE_FFMPEG") or shutil.which("ffmpeg")
        return cls(host, port, url or None, kind, env.get("OVERTONE_WEB_ROOT"), ffmpeg,
                   float(env.get("OVERTONE_UPSTREAM_CONNECT_TIMEOUT") or 2.0))


def _points_at_self(url, host, port):
    u = urllib.parse.urlparse(url)
    return (u.port or (443 if u.scheme == "https" else 80)) == port and (u.hostname or "") in LOOPBACK \
        and host in LOOPBACK


class Upstream:
    """The audio backend, with a short connect timeout and a brief 'down' memory so a missing backend costs
    one connect attempt every DOWN_RETRY_S, not one per request."""

    def __init__(self, url, connect_timeout=2.0):
        u = urllib.parse.urlparse(url if "://" in url else "http://" + url)
        self.url = url
        self.https = u.scheme == "https"
        self.host = u.hostname or "127.0.0.1"
        self.port = u.port or (443 if self.https else 80)
        self.connect_timeout = connect_timeout
        self.down_until = 0.0

    @property
    def netloc(self):
        return f"{self.host}:{self.port}"

    def is_down(self):
        return time.time() < self.down_until

    def connect(self, timeout=UPSTREAM_TIMEOUT_S):
        """An open connection, or OSError (and the backend marked down for a while)."""
        if self.is_down():
            raise ConnectionRefusedError("audio backend is down")
        cls = http.client.HTTPSConnection if self.https else http.client.HTTPConnection
        conn = cls(self.host, self.port, timeout=self.connect_timeout)
        try:
            conn.connect()
        except OSError:
            conn.close()
            self.down_until = time.time() + DOWN_RETRY_S
            raise
        conn.sock.settimeout(timeout)
        self.down_until = 0.0
        return conn

    def get_json(self, path, timeout=5):
        conn = self.connect(timeout)
        try:
            conn.request("GET", path, headers={"Host": self.netloc})
            resp = conn.getresponse()
            data = resp.read()
        finally:
            conn.close()
        try:
            return resp.status, json.loads(data)
        except ValueError:
            return resp.status, None


def find_soundfont(env=None):
    """The SoundFont to serve: OVERTONE_SOUNDFONT when it is a file, else the first .sf2/.sf3 in data/soundfonts/."""
    env = os.environ if env is None else env
    path = env.get("OVERTONE_SOUNDFONT")
    if path:
        return path if os.path.isfile(path) else None
    try:
        names = sorted(n for n in os.listdir(SOUNDFONT_DIR) if n.lower().endswith(SOUNDFONT_EXTS))
    except OSError:
        return None
    return next((os.path.join(SOUNDFONT_DIR, n) for n in names if os.path.isfile(os.path.join(SOUNDFONT_DIR, n))),
                None)


def soundfont_info():
    path = find_soundfont()
    if not path:
        return {"ready": False, "name": None, "bytes": 0}
    return {"ready": True, "name": os.path.basename(path), "bytes": os.path.getsize(path)}


EXPORT_FORMATS = {
    "mp3": ("audio/mpeg", "mp3"),
    "m4a": ("audio/mp4", "m4a"),
    "flac": ("audio/flac", "flac"),
    "mp4": ("video/mp4", "mp4"),
}
MAX_EXPORT_BYTES = 160 * 1024 * 1024


BROWSER_EXPORT_FORMATS = ["wav", "mid", "abc", "stems_zip", "loop_wav", "als"]  # built in the browser, no ffmpeg


def export_info():
    has_ffmpeg = shutil.which("ffmpeg") is not None
    transcoded = list(EXPORT_FORMATS) if has_ffmpeg else []
    return {"ffmpeg": has_ffmpeg, "formats": BROWSER_EXPORT_FORMATS[:1] + transcoded + BROWSER_EXPORT_FORMATS[1:]}


def capabilities(settings):
    """What the studio can do right now; standalone when no backend answers."""
    local = {"llm": llm.provider_info(), "soundfont": soundfont_info(), "export": export_info(),
             "voice": claude_voice.voice_info(),
             "ears": {"acoustic": True, "earshotCli": bool(earshot_ears.detect_earshot_cli()),
                      "sidecarListen": settings.upstream_kind == "sidecar"},
             "deconstructLite": True}
    up = settings.upstream
    if up is None:
        return {**STANDALONE_CAPABILITIES, **local, "mode": "standalone"}
    try:
        status, caps = up.get_json("/api/vibe/capabilities")
        if status == 200 and isinstance(caps, dict):
            return {**STANDALONE_CAPABILITIES, **caps, "acemusic": bool(caps.get("acemusic", True)), **local,
                    "mode": "sidecar"}
        status, _ = up.get_json("/api/info")  # ACE Music without the sidecar: generation only
        if status == 200:
            return {**STANDALONE_CAPABILITIES, "acemusic": True, **local, "mode": "acemusic"}
    except (OSError, http.client.HTTPException):
        pass
    return {**STANDALONE_CAPABILITIES, **local, "mode": "standalone"}


# ---------------------------------------------------------------- caches and audio helpers
class ByteLRUCache:
    def __init__(self, max_bytes):
        self.max_bytes = max_bytes
        self.lock = threading.Lock()
        self.items = collections.OrderedDict()
        self.total = 0

    def get(self, key):
        with self.lock:
            val = self.items.get(key)
            if val is not None:
                self.items.move_to_end(key)
            return val

    def put(self, key, data, headers):
        with self.lock:
            if key in self.items:
                old_data, _ = self.items.pop(key)
                self.total -= len(old_data)
            if len(data) > self.max_bytes:
                return
            self.items[key] = (data, headers)
            self.total += len(data)
            while self.total > self.max_bytes and self.items:
                _, (old_data, _) = self.items.popitem(last=False)
                self.total -= len(old_data)


_pcm_cache = ByteLRUCache(MAX_PCM_CACHE_BYTES)
_asset_cache = ByteLRUCache(MAX_ASSET_CACHE_BYTES)


def _is_stem_audio(path):
    parts = path.split("/")
    return len(parts) == 5 and parts[1] == "api" and parts[2] == "stems" and bool(parts[3]) and bool(parts[4])


def _is_vibe_audio(path):
    """/api/vibe/audio/<job id>: a finished Lego, Repaint or Cover render, written once and never changed."""
    parts = path.split("/")
    return len(parts) == 5 and parts[1:4] == ["api", "vibe", "audio"] and bool(parts[4])


def _is_deconstruct_stem(path):
    """/api/vibe/deconstruct/<job id>/stems/<name>: a stem of a finished deconstruct job, never changed."""
    parts = path.split("/")
    return len(parts) == 7 and parts[1:4] == ["api", "vibe", "deconstruct"] and bool(re.fullmatch(r"[0-9a-f]{32}", parts[4])) \
        and parts[5] == "stems" and bool(parts[6])


def _is_deconstruct_xray(path):
    parts = path.split("/")
    return len(parts) == 6 and parts[1:4] == ["api", "vibe", "deconstruct"] \
        and bool(re.fullmatch(r"[0-9a-f]{32}", parts[4])) and parts[5] == "xray"


class _BodyReader:
    """The rest of a request body as a file object, so http.client streams it to the backend in blocks."""

    def __init__(self, rfile, length):
        self.rfile, self.left = rfile, length

    def read(self, n=-1):
        if self.left <= 0:
            return b""
        n = self.left if n is None or n < 0 else min(n, self.left)
        data = self.rfile.read(n)
        self.left -= len(data)
        if not data:
            self.left = 0
        return data


def decode_opus_to_f32(ffmpeg, opus_bytes, expected_len):
    p = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "ogg", "-i", "pipe:0",
         "-f", "f32le", "-ar", "48000", "-ac", "2", "pipe:1"],
        input=opus_bytes, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True,
    )
    out = p.stdout
    if len(out) > expected_len:
        out = out[:expected_len]
    elif len(out) < expected_len:
        out = out + b"\x00" * (expected_len - len(out))
    return out


# ---------------------------------------------------------------- HTTP handler
class StudioHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Overtone"

    def log_message(self, fmt, *args):
        pass

    @property
    def settings(self):
        return self.server.settings

    # ------------------------------------------------------------ small senders
    def _send_bytes(self, status, data, ctype, extra=()):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        for k, v in extra:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _send_json(self, status, obj):
        self._send_bytes(status, json.dumps(obj).encode(), "application/json", [("Cache-Control", "no-store")])

    def _drain_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n > 0 else b""

    # ------------------------------------------------------------ static UI
    def _static_file(self):
        """The UI file for this request, False when it is a UI path with no file, None when it is not a UI path."""
        path = urllib.parse.unquote(self.path.split("?", 1)[0].split("#", 1)[0])
        if path == "/":
            rel = "index.html"
        elif path.startswith(UI_PREFIXES):
            rel = path.lstrip("/")
        else:
            return None
        root = self.settings.web_root
        full = os.path.realpath(os.path.join(root, rel))
        if not full.startswith(root + os.sep) or not os.path.isfile(full):
            return False
        return full

    def _serve_static(self, full):
        if full is False:
            self._send_bytes(404, b"not found\n", "text/plain")
            return
        st = os.stat(full)
        etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
        ext = os.path.splitext(full)[1].lower()
        immutable = ext in (".woff2", ".ttf") or f"{os.sep}samples{os.sep}" in full
        cache_ctrl = "public, max-age=31536000, immutable" if immutable else "no-cache"
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_ctrl)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with open(full, "rb") as f:
            data = f.read()
        ctype = STATIC_TYPES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        self._send_bytes(200, data, ctype, [("ETag", etag), ("Cache-Control", cache_ctrl)])

    # ------------------------------------------------------------ SoundFont
    def _export_transcode(self):
        qs = urllib.parse.parse_qs(self.path.partition("?")[2])
        fmt = (qs.get("format") or [""])[0].strip().lower()
        if fmt not in EXPORT_FORMATS:
            self._drain_body()
            self._send_json(400, {"error": f"unsupported format: {fmt}"})
            return
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            self._drain_body()
            self._send_json(503, {"error": "ffmpeg is not installed on this machine"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 44 or length > MAX_EXPORT_BYTES:
            self._drain_body()
            self._send_json(400, {"error": "audio payload missing or too large"})
            return
        body = self.rfile.read(length)
        ctype = (self.headers.get("Content-Type") or "").lower()
        cover_png = None
        h264_bytes = None
        wav_bytes = body
        if ctype.startswith("application/x-overtone-h264"):
            if len(body) < 8:
                self._send_json(400, {"error": "malformed h264 payload"})
                return
            v_len = struct.unpack(">I", body[:4])[0]
            if v_len <= 0 or v_len > len(body) - 48:
                self._send_json(400, {"error": "malformed h264 header"})
                return
            h264_bytes = body[4:4 + v_len]
            wav_bytes = body[4 + v_len:]
        elif ctype.startswith("application/x-overtone-video"):
            if len(body) < 8:
                self._send_json(400, {"error": "malformed video payload"})
                return
            png_len = struct.unpack(">I", body[:4])[0]
            if png_len > len(body) - 48:
                self._send_json(400, {"error": "malformed cover header"})
                return
            cover_png = body[4:4 + png_len] if png_len > 0 else None
            wav_bytes = body[4 + png_len:]
        mime, ext = EXPORT_FORMATS[fmt]
        with tempfile.TemporaryDirectory(prefix="overtone-export-") as tmp:
            in_wav = os.path.join(tmp, "in.wav")
            out_path = os.path.join(tmp, f"out.{ext}")
            with open(in_wav, "wb") as fh:
                fh.write(wav_bytes)
            if fmt == "mp3":
                cmd = [ffmpeg, "-y", "-i", in_wav, "-c:a", "libmp3lame", "-b:a", "320k", out_path]
            elif fmt == "m4a":
                cmd = [ffmpeg, "-y", "-i", in_wav, "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", out_path]
            elif fmt == "flac":
                cmd = [ffmpeg, "-y", "-i", in_wav, "-c:a", "flac", "-compression_level", "5", out_path]
            elif h264_bytes is not None:
                try:
                    fps = max(12, min(60, int((qs.get("fps") or ["30"])[0])))
                except ValueError:
                    fps = 30
                in_h264 = os.path.join(tmp, "in.h264")
                with open(in_h264, "wb") as fh:
                    fh.write(h264_bytes)
                cmd = [
                    ffmpeg, "-y", "-r", str(fps), "-f", "h264", "-i", in_h264, "-i", in_wav,
                    "-map", "0:v:0", "-map", "1:a:0",
                    "-c:v", "copy", "-bsf:v", f"setts=dts=N/{fps}/TB:pts=N/{fps}/TB",
                    "-c:a", "aac", "-b:a", "256k",
                    "-shortest", "-movflags", "+faststart", out_path,
                ]
            else:
                if cover_png:
                    cover_path = os.path.join(tmp, "cover.png")
                    with open(cover_path, "wb") as fh:
                        fh.write(cover_png)
                    v_in = ["-loop", "1", "-framerate", "1", "-i", cover_path]
                else:
                    v_in = ["-f", "lavfi", "-i", "color=c=0x0b0e12:s=1280x720:r=1"]
                cmd = [
                    ffmpeg, "-y", *v_in, "-i", in_wav,
                    "-c:v", "libx264", "-tune", "stillimage", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k",
                    "-shortest", "-movflags", "+faststart", out_path,
                ]
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
            if proc.returncode != 0 or not os.path.isfile(out_path):
                err = proc.stderr.decode("utf-8", "replace").strip().splitlines()[-1:] or ["ffmpeg failed"]
                self._send_json(500, {"error": f"transcode failed: {err[0]}"})
                return
            with open(out_path, "rb") as fh:
                out_bytes = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(out_bytes)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(out_bytes)

    def _serve_soundfont(self):
        path = find_soundfont()
        if not path:
            self._send_json(404, {"error": "no SoundFont installed", "hint": "run make soundfont"})
            return
        st = os.stat(path)
        etag = f'"sf-{st.st_mtime_ns:x}-{st.st_size:x}"'
        common = [("ETag", etag), ("Cache-Control", SOUNDFONT_CACHE)]
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            for k, v in common:
                self.send_header(k, v)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        for k, v in common:
            self.send_header(k, v)
        self.send_header("Content-Disposition", f'inline; filename="{os.path.basename(path)}"')
        self.send_header("Content-Length", str(st.st_size))
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:  # about 30 MB: streamed, never held in memory
            shutil.copyfileobj(f, self.wfile, 1 << 20)

    # ------------------------------------------------------------ cached upstream assets
    def _is_pcm(self):
        return "/pcm?" in self.path or self.path.endswith("/pcm")

    def _asset_cache_key(self):
        """Cache key + Cache-Control header for cacheable upstream assets, or (None, None)."""
        path, _, query = self.path.partition("?")
        if self.command in ("GET", "HEAD") and _is_stem_audio(path):
            return ("GET:" + path, "public, max-age=86400")  # split stems never change; HEAD reuses the GET copy
        if self.command in ("GET", "HEAD") and _is_vibe_audio(path):
            # Lego / Repaint / Cover audio is immutable too; the key keeps ?format=flac apart from the Opus copy.
            return ("GET:" + path + ("?" + query if query else ""), "public, max-age=86400")
        if self.command in ("GET", "HEAD") and _is_deconstruct_stem(path):
            return ("GET:" + path + ("?format=flac" if "format=flac" in query else ""), IMMUTABLE)
        if self.command in ("GET", "HEAD") and _is_deconstruct_xray(path):
            return ("GET:" + path, IMMUTABLE)
        if self.command == "GET":
            if path == "/examples.json":
                return ("GET:" + path, "public, max-age=86400")
            if path.startswith("/api/sessions/") and path.endswith("/cover") and "v=draft" not in query:
                return ("GET:" + self.path, "public, max-age=86400")
        elif self.command == "POST":
            if path.startswith("/api/sessions/") and path.endswith("/score"):
                return ("POST:" + path, None)
        return (None, None)

    @staticmethod
    def _is_audio_key(key):
        path = key[4:].partition("?")[0] if key.startswith("GET:") else ""
        return _is_stem_audio(path) or _is_vibe_audio(path) or _is_deconstruct_stem(path)

    def _send_cached(self, data, hdrs, cache_ctrl=None):
        self.send_response(200)
        has_cc = False
        for k, v in hdrs:
            if k.lower() == "cache-control":
                if cache_ctrl:
                    continue
                has_cc = True
            self.send_header(k, v)
        if cache_ctrl and not has_cc:
            self.send_header("Cache-Control", cache_ctrl)
        self.send_header("X-Local-Cache", "HIT")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _send_range(self, data, hdrs, rng, cache_ctrl):
        """Serve one 'bytes=a-b' range of a cached body as 206. False when the header is not a single range."""
        m = re.fullmatch(r"\s*bytes=(\d*)-(\d*)\s*", rng)
        if not m or (m.group(1) == "" and m.group(2) == ""):
            return False
        size = len(data)
        if m.group(1) == "":
            start, end = max(0, size - int(m.group(2))), size - 1
        else:
            start = int(m.group(1))
            end = min(size - 1, int(m.group(2))) if m.group(2) else size - 1
        if start >= size or start > end:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True
        part = data[start:end + 1]
        self.send_response(206)
        for k, v in hdrs:
            if k.lower() not in ("cache-control", "content-range", "accept-ranges"):
                self.send_header(k, v)
        self.send_header("Cache-Control", cache_ctrl)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("X-Local-Cache", "HIT")
        self.send_header("Content-Length", str(len(part)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(part)
        return True

    # ------------------------------------------------------------ routing
    def _route(self):
        path = self.path.split("?", 1)[0]
        try:
            if self.command == "POST" and path == "/api/vibe/chat":
                self._vibe_chat()
                return
            if self.command == "POST" and path == "/api/export/transcode":
                self._export_transcode()
                return
            if self.command == "POST" and path == "/api/references/save":
                self._save_reference()
                return
            if self.command == "POST" and path == "/api/vibe/listen":
                self._vibe_listen()
                return
            if path == "/api/taste" or path.startswith("/api/taste/"):
                self._handle_taste(path)
                return
            if path.startswith("/api/voice/"):
                self._handle_voice(path)
                return
            if path.startswith("/api/vibe/deconstruct") and self.settings.upstream_kind != "sidecar":
                self._drain_body()
                self._send_json(503, {"error": DECONSTRUCT_NEEDS_SIDECAR, "mode": self._mode_name()})
                return
            if self.command in ("GET", "HEAD"):
                static = self._static_file()
                if static is not None:
                    self._serve_static(static)
                    return
                if path == "/api/vibe/capabilities":
                    self._send_json(200, capabilities(self.settings))
                    return
                if path == "/api/vibe/models":
                    try:
                        self._send_json(200, {"models": llm.openai_models()})
                    except llm.LLMError as exc:
                        self._send_json(502, {"error": str(exc)})
                    return
                if path == "/api/skills":
                    self._send_json(200, {"skills": skills.list_skills_meta()})
                    return
                if path == "/api/references":
                    self._send_json(200, {"references": references.list_breakdowns_meta()})
                    return
                if path == "/api/soundfont":
                    self._serve_soundfont()
                    return
                if path in STANDALONE_REPLIES and self._standalone():
                    self._send_json(200, STANDALONE_REPLIES[path])
                    return
            if self.settings.upstream is None:
                self._drain_body()
                self._send_json(503, {"error": "no audio backend is connected", "mode": "standalone"})
                return
            self._proxy()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _mode_name(self):
        return self.settings.upstream_kind or "standalone"

    def _save_reference(self):
        try:
            req = json.loads(self._drain_body() or b"{}")
            if not isinstance(req, dict):
                raise ValueError("send a JSON object")
            xray = req.get("xray")
            if xray is not None and not isinstance(xray, dict):
                raise ValueError("xray must be an object")
            markdown = req.get("markdown")
            if markdown is not None and not isinstance(markdown, str):
                raise ValueError("markdown must be a string")
            out = references.save_breakdown(req.get("title"), markdown=markdown, xray=xray, slug=req.get("slug"))
        except ValueError as e:
            self._send_json(400, {"ok": False, "error": str(e)})
            return
        except OSError as e:
            self._send_json(500, {"ok": False, "error": f"could not write the breakdown: {e}"})
            return
        self._send_json(200, {"ok": True, **out})

    # ------------------------------------------------------------ Acoustic ears
    def _vibe_listen(self):
        """Listen & Improve: raw WAV body (?prompt=...) or JSON {"wavBase64", "prompt"} -> acoustic report."""
        length = int(self.headers.get("Content-Length") or 0)
        if length > LISTEN_MAX_BYTES * 4 // 3 + 4096:  # base64 JSON is a third larger than the WAV it carries
            self.close_connection = True
            self._send_json(413, {"ok": False, "error": f"audio is over {LISTEN_MAX_BYTES // (1024 * 1024)} MB"})
            return
        body = self._drain_body()
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        query = urllib.parse.parse_qs(self.path.partition("?")[2])
        prompt_text = (query.get("prompt") or [""])[0]
        try:
            if ctype == "application/json":
                req = json.loads(body or b"{}")
                if not isinstance(req, dict):
                    raise ValueError("send a JSON object")
                b64 = req.get("wavBase64")
                if not isinstance(b64, str) or not b64:
                    raise ValueError("wavBase64 is required")
                if "," in b64[:64]:  # a data: URL
                    b64 = b64.split(",", 1)[1]
                wav = base64.b64decode(b64, validate=False)
                prompt_text = str(req.get("prompt") or prompt_text)
            else:
                wav = body
            if not wav:
                raise ValueError("no audio in the request body")
            if len(wav) > LISTEN_MAX_BYTES:
                self._send_json(413, {"ok": False, "error": f"audio is over {LISTEN_MAX_BYTES // (1024 * 1024)} MB"})
                return
            up = self.settings.upstream
            sidecar_url = None
            if self.settings.upstream_kind == "sidecar" and up and not up.is_down():
                sidecar_url = f"{'https' if up.https else 'http'}://{up.netloc}"
            result = earshot_ears.listen_audio(wav, prompt=prompt_text[:500], sidecar_url=sidecar_url)
        except (ValueError, binascii.Error) as e:
            self._send_json(400, {"ok": False, "error": f"bad audio: {e}"})
            return
        self._send_json(200, {"ok": True, **result})

    # ------------------------------------------------------------ Taste memory
    def _handle_taste(self, path):
        try:
            if path == "/api/taste" and self.command in ("GET", "HEAD"):
                self._send_json(200, {"ok": True, "taste": taste.load_taste()})
                return
            if self.command != "POST" or path not in ("/api/taste/signal", "/api/taste/pin", "/api/taste/reset"):
                self._drain_body()
                self._send_json(404 if self.command == "POST" else 405, {"ok": False, "error": "unknown taste route"})
                return
            if int(self.headers.get("Content-Length") or 0) > TASTE_MAX_BODY_BYTES:
                self.close_connection = True
                self._send_json(413, {"ok": False, "error": "taste request is too large"})
                return
            req = json.loads(self._drain_body() or b"{}")
            if not isinstance(req, dict):
                raise ValueError("send a JSON object")
            if path == "/api/taste/signal":
                updated = taste.record_signal(req.get("action"), req.get("meta") or {})
            elif path == "/api/taste/pin":
                if req.get("unpin"):
                    updated = taste.unpin_reference_role(req.get("role"))
                else:
                    updated = taste.pin_reference_role(req.get("role"), req.get("ref"))
            else:
                updated = taste.reset_taste()
        except ValueError as e:
            self._send_json(400, {"ok": False, "error": str(e)})
            return
        except OSError as e:
            self._send_json(500, {"ok": False, "error": f"could not write taste memory: {e}"})
            return
        self._send_json(200, {"ok": True, "taste": updated})

    def _standalone(self):
        up = self.settings.upstream
        return up is None or up.is_down()

    def _proxy(self):
        up = self.settings.upstream
        path, _, query = self.path.partition("?")
        upstream_path = self.path
        if self.command in ("GET", "HEAD") and path in ("/legacy", "/legacy/"):
            upstream_path = "/" + ("?" + query if query else "")  # the backend's own page

        is_pcm = self.command == "GET" and self._is_pcm()
        pcm_cc = "public, max-age=31536000, immutable" if (is_pcm and "mix=track" in self.path) else None
        if is_pcm:
            hit = _pcm_cache.get(self.path)
            if hit is not None:
                self._send_cached(hit[0], hit[1], pcm_cc)
                return

        asset_key, asset_cc = self._asset_cache_key()
        if asset_key is not None:
            hit = _asset_cache.get(asset_key)
            if hit is not None:
                self._drain_body()  # keep a keep-alive connection clean before replying
                rng = self.headers.get("Range")
                if rng and self._is_audio_key(asset_key) and self._send_range(hit[0], hit[1], rng, asset_cc):
                    return
                self._send_cached(hit[0], hit[1], asset_cc)
                return

        body = None
        length = int(self.headers.get("Content-Length") or 0) if "Content-Length" in self.headers else None
        if path == "/api/vibe/deconstruct" and length and length > DECONSTRUCT_MAX_UPLOAD_BYTES:
            self.close_connection = True  # the body stays unread
            self._send_json(413, {"error": f"upload is larger than {DECONSTRUCT_MAX_UPLOAD_BYTES // 2**20} MB"})
            return
        if length is not None and length > STREAM_BODY_ABOVE and asset_key is None:
            body = _BodyReader(self.rfile, length)
            self.close_connection = True  # a body cut short by a failed upload must not poison keep-alive
        elif length is not None:
            body = self._drain_body()

        fwd_headers = {k: v for k, v in self.headers.items()
                       if k.lower() not in ("host", "connection", "proxy-connection", "accept-encoding")}
        fwd_headers["Host"] = up.netloc
        want_opus = is_pcm and self.settings.upstream_kind == "sidecar" and bool(self.settings.ffmpeg)
        if want_opus:
            fwd_headers["X-Accept-Opus"] = "1"
        # Cacheable audio: fetch the whole file once (no Range upstream), cache it, then answer the range locally.
        want_range = None
        if asset_key is not None and self._is_audio_key(asset_key) and self.command == "GET":
            want_range = next((v for k, v in fwd_headers.items() if k.lower() == "range"), None)
            for k in [k for k in fwd_headers if k.lower() in ("range", "if-range")]:
                del fwd_headers[k]

        try:
            conn = up.connect()
        except OSError:
            if self.command in ("GET", "HEAD") and path in STANDALONE_REPLIES:
                self._send_json(200, STANDALONE_REPLIES[path])
            else:
                self._send_json(503, {"error": "the audio backend is not reachable", "mode": "standalone"})
            return
        conn.blocksize = 1 << 18  # streamed uploads go out in 256 KB blocks
        try:
            conn.request(self.command, upstream_path, body=body, headers=fwd_headers)
            resp = conn.getresponse()

            if resp.status in (502, 503, 504) and path in STANDALONE_REPLIES and self.command in ("GET", "HEAD"):
                resp.read()  # the sidecar is up but ACE Music behind it is not
                self._send_json(200, STANDALONE_REPLIES[path])
                return

            if want_opus and resp.status == 200 and resp.getheader("X-Opus-Encoded") == "1":
                opus_bytes = resp.read()
                pcm = decode_opus_to_f32(self.settings.ffmpeg, opus_bytes, int(resp.getheader("X-PCM-Bytes", "0")))
                out_hdrs = [(k, v) for k, v in resp.getheaders() if k.lower() not in (
                    "content-length", "transfer-encoding", "connection", "x-opus-encoded", "x-pcm-bytes", "server",
                    "date", "cache-control")]
                _pcm_cache.put(self.path, pcm, out_hdrs)
                extra = out_hdrs + ([("Cache-Control", pcm_cc)] if pcm_cc else []) + [("X-Local-Cache", "MISS")]
                self.send_response(200)
                for k, v in extra:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(pcm)))
                self.end_headers()
                self.wfile.write(pcm)
                return

            ctype = (resp.getheader("Content-Type") or "").lower()
            is_stream = "text/event-stream" in ctype or resp.getheader("Transfer-Encoding", "").lower() == "chunked"

            if not is_stream:
                data = resp.read()
                out_hdrs = [(k, v) for k, v in resp.getheaders()
                            if k.lower() not in ("content-length", "transfer-encoding", "connection", "server", "date")]
                if is_pcm and resp.status == 200 and len(data) > 0:
                    _pcm_cache.put(self.path, data, out_hdrs)
                elif asset_key is not None and resp.status == 200 and len(data) > 0:
                    _asset_cache.put(asset_key, data, out_hdrs)
                    if want_range and self._send_range(data, out_hdrs, want_range, asset_cc):
                        return
                self.send_response(resp.status, resp.reason)
                for k, v in out_hdrs:
                    if asset_cc and k.lower() == "cache-control":
                        continue
                    self.send_header(k, v)
                if asset_cc and resp.status == 200:
                    self.send_header("Cache-Control", asset_cc)
                if pcm_cc and resp.status == 200:
                    self.send_header("Cache-Control", pcm_cc)
                # A HEAD reply has no body: keep the length the backend announced.
                upstream_len = resp.getheader("Content-Length") if self.command == "HEAD" else None
                self.send_header("Content-Length", upstream_len or str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return

            # Streaming (SSE / chunked) passthrough without buffering
            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                if k.lower() in ("transfer-encoding", "connection", "content-length", "server", "date"):
                    continue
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
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                self._send_bytes(502, f"proxy error: {e}\n".encode(), "text/plain")
            except Exception:
                pass
        finally:
            conn.close()

    # ------------------------------------------------------------ Native Claude Voice
    def _handle_voice(self, path):
        bridge = claude_voice.bridge()
        if self.command == "GET" and path == "/api/voice/status":
            self._send_json(200, bridge.status())
            return
        if self.command != "POST":
            self._send_json(405, {"error": "method not allowed"})
            return
        self._drain_body()
        try:
            if path == "/api/voice/warm":
                bridge.warm_async(envfile.REPO_ROOT)
                self._send_json(200, bridge.status())
            elif path == "/api/voice/start":
                self._send_json(200, bridge.start(envfile.REPO_ROOT))
            elif path == "/api/voice/stop":
                self._send_json(200, bridge.stop())
            elif path == "/api/voice/cancel":
                self._send_json(200, bridge.cancel())
            else:
                self._send_json(404, {"error": "unknown voice route"})
        except claude_voice.VoiceError as e:
            self._send_json(503, {"error": str(e), "available": False})
        except Exception as e:
            self._send_json(500, {"error": f"voice error: {e}"})

    # ------------------------------------------------------------ AI Producer SSE
    def _sse(self, event, data):
        payload = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8")
        self.wfile.write(f"{len(payload):x}\r\n".encode("ascii") + payload + b"\r\n")
        self.wfile.flush()

    def _vibe_chat(self):
        try:
            req = json.loads(self._drain_body() or b"{}")
            if not isinstance(req, dict):
                raise ValueError("body must be a JSON object")
            cfg = llm.producer_config(req)
        except ValueError as e:
            self._send_json(400, {"error": f"bad request: {e}"})
            return
        messages = req.get("messages") if isinstance(req.get("messages"), list) else []
        song = req.get("songIr")
        users = [m for m in messages if isinstance(m, dict) and m.get("role") != "assistant"]
        last = str(users[-1].get("content") or "") if users else ""
        t_prep = time.perf_counter()
        active = skills.select_skills(last, song, users[:-1])
        refs = references.select_breakdowns(last, song, [m.get("content") for m in users[:-1]])
        review = critic.critique_song_ir(song) if isinstance(song, dict) and song.get("layers") else None
        focus = prompt.normalize_focus(req.get("focus"))
        listen_report = req.get("listenReport")
        if not (prompt.ears_text(listen_report)):
            listen_report = None
        taste_text = taste.format_taste_block(taste.load_taste())
        user_prompt = prompt.build_prompt(messages, song, req.get("catalog"), req.get("context"),
                                          skills=active, critic=review, references=refs,
                                          taste_text=taste_text, focus=focus, listen_report=listen_report)
        prep_ms = round((time.perf_counter() - t_prep) * 1000, 1)
        info = llm.provider_info(cfg)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        t0 = time.time()
        blocks = prompt.BlockStream()
        failed = False
        stream = llm.stream_chat(prompt.PRODUCER_PROMPT, user_prompt, cfg)
        try:
            self._sse("status", {"state": "thinking", "provider": info["provider"], "model": info["model"]})
            for sk in active:
                self._sse("trace", {"step": f"Loaded skill: {sk['name']}", "kind": "skill", "name": sk["name"],
                                    "matched": sk["matched"]})
            for rf in refs:
                self._sse("trace", {"step": f"Reference: {rf['title']}", "kind": "reference", "name": rf["name"],
                                    "title": rf["title"]})
            if focus:
                layer = focus.get("layerName") or focus.get("layerId")
                section = focus.get("sectionName") or focus.get("sectionId")
                where = " / ".join(x for x in (layer, section) if x)
                self._sse("trace", {"step": f"Focus: {where}", "kind": "focus", "layer": layer, "section": section})
            if taste_text:
                self._sse("trace", {"step": "Applied Producer taste memory", "kind": "taste"})
            if listen_report:
                tier = listen_report.get("tier") if isinstance(listen_report, dict) else None
                acoustic = listen_report.get("acoustic") if isinstance(listen_report, dict) else None
                flags = list(acoustic.get("flags") or []) if isinstance(acoustic, dict) else []
                self._sse("trace", {"step": f"Ears: {tier or 'report'} · {', '.join(flags) if flags else 'no flags'}",
                                    "kind": "ears", "tier": tier, "flags": flags})
            if review is not None:
                self._sse("trace", {"step": f"Critic: {review['summary']}", "kind": "critic", "score": review["score"],
                                    "ok": review["ok"], "issues": [i["kind"] for i in review["issues"]]})
            self._sse("trace", {"step": f"Prompt ready in {prep_ms} ms · {len(user_prompt) // 1000}k chars",
                                "kind": "prompt", "chars": len(user_prompt), "ms": prep_ms})
            try:
                for chunk in stream:
                    self._sse("delta", {"text": chunk})
                    for event, payload in blocks.feed(chunk):
                        self._sse(event, payload)
            except llm.LLMError as e:
                failed = True
                self._sse("error", {"message": str(e)})
            if not failed and blocks.unclosed():
                self._sse("error", {"message": "an action block was not closed"})
            seconds = round(time.time() - t0, 2)
            self._sse("trace", {"step": f"Producer {'replied' if not failed else 'stopped'} in {seconds}s · "
                                        f"{blocks.emitted} block{'s' if blocks.emitted != 1 else ''}",
                                "kind": "result", "ok": not failed, "blocks": blocks.emitted, "seconds": seconds})
            self._sse("done", {"ok": not failed, "seconds": seconds, "patches": blocks.emitted,
                               "provider": info["provider"], "model": info["model"],
                               "skills": [sk["name"] for sk in active], "critic": review["score"] if review else None})
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                self._sse("error", {"message": f"server error: {e}"})
                self._sse("done", {"ok": False, "seconds": round(time.time() - t0, 2), "patches": blocks.emitted})
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except Exception:
                pass
        finally:
            close = getattr(stream, "close", None)
            if close:
                close()  # stops a CLI child process when the browser goes away

    do_GET = _route
    do_POST = _route
    do_PUT = _route
    do_DELETE = _route
    do_PATCH = _route
    do_HEAD = _route
    do_OPTIONS = _route


class StudioServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, settings):
        self.settings = settings
        family = socket.AF_INET6 if ":" in settings.host else socket.AF_INET
        self.address_family = family
        super().__init__((settings.host, settings.port), StudioHandler)


def main():
    envfile.load_repo_env()
    settings = Settings.from_env()
    srv = StudioServer(settings)
    info = llm.provider_info()
    backend = f"{settings.upstream_kind} at {settings.upstream.url}" if settings.upstream else "none (standalone)"
    print(f"Overtone studio on http://{settings.host}:{srv.server_address[1]}  backend: {backend}  "
          f"llm: {info['provider'] or 'none'}{' ' + info['model'] if info['model'] else ''}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
