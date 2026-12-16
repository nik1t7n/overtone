"""Deconstruct (music reverse-engineering) on the server side: saving DNA breakdowns, the <song-xray> prompt block,
the sidecar job flow (upload, progress, ready, assets, cancel) with a fake worker, and the studio server's save
route, stem cache and upload streaming."""
import http.client
import http.server
import json
import os
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import prompt, references, sidecar, studio_server  # noqa: E402

EM_DASH = chr(0x2014)
WAV = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 64
XRAY = {
    "version": 1, "title": "Bi2 - Ee glaza", "source_filename": "Bi2 - Ee glaza.mp3", "duration_sec": 229.6,
    "bpm": 120.0, "key": "E minor", "meter": "4/4",
    "sections": [{"id": "intro", "name": "Intro", "bars": 8, "energy": 35, "chords": ["Em", "C", "G", "D"]},
                 {"id": "chorus", "name": "Chorus", "bars": 8, "energy": 92, "chords": ["C", "G", "D", "Em"]}],
    "stems": [{"name": "vocals", "peak_db": -2.1, "rms_db": -18.4, "active_ratio": 0.62},
              {"name": "guitar", "peak_db": -4.0, "rms_db": -20.0, "active_ratio": 0.8}],
    "midi_layers": [{"id": "midi-guitar", "stem": "guitar", "instrument": "postpunk_guitar", "notes": []}],
    "analysis": {"backend": "music-flamingo", "summary": "A brooding " + EM_DASH + " cinematic rock ballad.",
                 "why_it_hits": "The chorus lifts from Em to C, a bittersweet plagal glow over a steady eighth pulse.",
                 "instrumentation": "Chorused clean guitars, warm bass, restrained drums.",
                 "arrangement_arc": "Sparse intro, swelling chorus.", "production_secrets": "Wide doubled guitars.",
                 "mood_tags": ["melancholic", "cinematic"], "genre": "alternative rock"},
    "models_used": {"stems": "bs-roformer", "structure": "allin1", "chords": "chroma", "midi": "yourmt3",
                    "listener": "music-flamingo"},
    "fallbacks": [], "warnings": [], "timing_sec": {"total": 59.1},
}


# ---------------------------------------------------------------- references.save_breakdown
class SaveBreakdownTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_slugify(self):
        self.assertEqual(references.slugify_breakdown_id("Bi2 - Ee Glaza!"), "bi2-ee-glaza")
        self.assertEqual(references.slugify_breakdown_id("  --Hello__World--  "), "hello-world")
        self.assertEqual(references.slugify_breakdown_id("Би-2 Её глаза"), "bi-2-ee-glaza")
        self.assertLessEqual(len(references.slugify_breakdown_id("x" * 200)), 48)
        with self.assertRaises(ValueError):
            references.slugify_breakdown_id("!!!")

    def test_rejects_path_traversal(self):
        for slug in ("../evil", "a/b", "a\\b", ".."):
            with self.assertRaises(ValueError, msg=slug):
                references.save_breakdown("T", markdown="# x", slug=slug, dir_path=self.dir)
        with self.assertRaises(ValueError):
            references.save_breakdown("T", dir_path=self.dir)  # nothing to save
        self.assertEqual(os.listdir(self.dir), [])

    def test_from_xray_roundtrips_through_discovery_and_selection(self):
        out = references.save_breakdown(None, xray=XRAY, dir_path=self.dir)
        self.assertEqual(out["id"], "bi2-ee-glaza")
        text = Path(self.dir, "bi2-ee-glaza.md").read_text()
        self.assertNotIn(EM_DASH, text)
        for heading in ("## Harmony & Key", "## Arrangement Arc", "## Instrumentation & Texture", "## Why It Hits",
                        "## Production Notes"):
            self.assertIn(heading, text)
        ref = out["reference"]
        self.assertEqual((ref["title"], ref["key"], ref["bpm"], ref["artist"]), ("Bi2 - Ee glaza", "E minor", 120.0, "Bi2"))
        self.assertEqual(ref["genres"], ["alternative rock"])
        self.assertIn("melancholic", ref["moods"])
        names = [m["name"] for m in references.list_breakdowns_meta(self.dir)]
        self.assertEqual(names, ["bi2-ee-glaza"])
        hits = references.select_breakdowns("write me something like bi2 ee glaza", dir_path=self.dir)
        self.assertEqual(hits[0]["name"], "bi2-ee-glaza")
        self.assertFalse([f for f in os.listdir(self.dir) if f.endswith(".tmp")])

    def test_from_markdown_injects_frontmatter_and_strips_em_dashes(self):
        out = references.save_breakdown("My Track", markdown="# Anatomy " + EM_DASH + " mine\n\nBody.", dir_path=self.dir)
        self.assertEqual(out["id"], "my-track")
        text = Path(self.dir, "my-track.md").read_text()
        self.assertTrue(text.startswith("---\nid: my-track\n"))
        self.assertNotIn(EM_DASH, text)
        self.assertEqual(out["reference"]["title"], "My Track")

        md = "---\ntitle: Other: Song\nmoods: [dark, cold]\nid: wrong\n---\nBody " + EM_DASH + " here"
        out = references.save_breakdown(None, markdown=md, slug="Custom Slug", dir_path=self.dir)
        self.assertEqual(out["id"], "custom-slug")
        self.assertEqual((out["reference"]["title"], out["reference"]["moods"]), ("Other: Song", ["dark", "cold"]))
        self.assertIn("Body - here", Path(self.dir, "custom-slug.md").read_text())

    def test_render_dna_markdown_is_parseable(self):
        md = references.render_dna_markdown("Bi2 - Ee glaza", XRAY)
        from server import skills
        meta, body = skills.parse_frontmatter(md)
        self.assertEqual((meta["id"], meta["key"], meta["genres"]), ("bi2-ee-glaza", "E minor", ["alternative rock"]))
        self.assertIn("`Em C G D`", body)


# ---------------------------------------------------------------- prompt
class XrayPromptTest(unittest.TestCase):
    SONG = {"bpm": 120, "key": "E minor", "layers": [], "xray": {
        "jobId": "ab" * 16, "sourceTitle": "Bi2 - Ee glaza", "durationSec": 229.6, "modelsUsed": XRAY["models_used"],
        "fallbacks": [{"stage": "midi", "from": "yourmt3", "to": "off", "reason": "checkpoint missing"}],
        "warnings": [], "sectionsSummary": XRAY["sections"], "analysis": XRAY["analysis"],
        "dnaMarkdown": "---\nid: x\n---\n" + "long " * 600, "dnaSavedId": None}}

    def test_block_is_compact_and_flags_fallbacks(self):
        block = prompt.xray_block(self.SONG)
        self.assertIn('"Bi2 - Ee glaza"', block)
        self.assertIn("120 BPM", block)
        self.assertIn("Intro, 8 bars, energy 35: Em C G D", block)
        self.assertIn("FALLBACKS", block)
        self.assertIn("midi: yourmt3 -> off (checkpoint missing)", block)
        self.assertIn("why it hits:", block)
        self.assertIn("DNA: not saved yet", block)
        self.assertNotIn(EM_DASH, block)
        self.assertLess(len(block), 2000)
        saved = {**self.SONG, "xray": {**self.SONG["xray"], "dnaSavedId": "bi2-ee-glaza", "fallbacks": []}}
        block = prompt.xray_block(saved)
        self.assertIn("DNA: saved as bi2-ee-glaza", block)
        self.assertNotIn("FALLBACKS", block)

    def test_build_prompt_injects_after_song_and_drops_raw_xray(self):
        p = prompt.build_prompt([{"role": "user", "content": "why does this hit?"}], self.SONG)
        self.assertLess(p.index("</song_ir>"), p.index("<song-xray>"))
        self.assertNotIn("dnaMarkdown", p)
        self.assertNotIn("long long", p)
        self.assertNotIn("<song-xray>", prompt.build_prompt([], {"bpm": 90}))
        self.assertEqual(prompt.xray_block({"bpm": 90}), "")

    def test_system_prompt_teaches_new_actions(self):
        for needle in ('"save_dna"', '"open_deconstruct"', "<song-xray>", "never copy its melody or lyrics"):
            self.assertIn(needle, prompt.PRODUCER_PROMPT)
        self.assertNotIn(EM_DASH, prompt.PRODUCER_PROMPT)


# ---------------------------------------------------------------- sidecar deconstruct flow
FAKE_WORKER = f"#!{sys.executable}\n" + textwrap.dedent("""\
    import json, os, pathlib, sys, time
    if sys.argv[1] == "-c":  # the sidecar's module probe
        sys.exit(0)
    job = pathlib.Path(sys.argv[2])
    req = json.loads((job / "request.json").read_text())
    def progress(stage, pct):
        tmp = job / "progress.json.tmp"
        tmp.write_text(json.dumps({"stage": stage, "pct": pct, "stages": [], "fallbacks": [],
                                   "env_stems": os.environ.get("OVERTONE_DECONSTRUCT_STEMS")}))
        os.replace(tmp, job / "progress.json")
    progress("stems", 20)
    if req.get("title") == "slow":
        time.sleep(60)
    if req.get("title") == "crash":
        sys.stderr.write("CUDA out of memory\\n")
        sys.exit(3)
    (job / "stems").mkdir()
    for n in ("vocals", "guitar"):
        (job / "stems" / (n + ".ogg")).write_bytes(b"OggS" + n.encode() * 50)
        (job / "stems" / (n + ".flac")).write_bytes(b"fLaC" + n.encode() * 50)
    (job / "dna.md").write_text("---\\nid: x\\n---\\n# DNA")
    xray = json.loads(os.environ["FAKE_XRAY"])
    xray["models_used"]["stems"] = req["stages"]["stems"]
    tmp = job / "xray.json.tmp"
    tmp.write_text(json.dumps(xray))
    os.replace(tmp, job / "xray.json")
    """)


class SidecarDeconstructTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        fake = root / "python"
        fake.write_text(FAKE_WORKER)
        fake.chmod(0o755)
        worker = root / "deconstruct_worker.py"
        worker.write_text("# stand-in\n")
        cls.root = root
        env = {"OVERTONE_DECONSTRUCT_PYTHON": str(fake), "OVERTONE_JOBS_DIR": str(root / "jobs"),
               "OVERTONE_ACESTEP_ROOT": str(root), "OVERTONE_DEMUCS_PYTHON": str(root / "nope"),
               "OVERTONE_DECONSTRUCT_LISTENER": "off"}
        cls.patches = [mock.patch.object(sidecar, "CFG", sidecar.Config(env)),
                       mock.patch.object(sidecar, "DECONSTRUCT_WORKER", worker),
                       mock.patch.dict(os.environ, {"FAKE_XRAY": json.dumps(XRAY)})]
        for p in cls.patches:
            p.start()
        sidecar.CFG.jobs.mkdir(parents=True)
        cls.srv = sidecar.SidecarServer(("127.0.0.1", 0), sidecar.Handler)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        for p in reversed(cls.patches):
            p.stop()
        cls.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def upload(self, title, extra=""):
        boundary = "B0undary"
        raw = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\n{title}\r\n" + extra.format(b=boundary)
               + f"--{boundary}\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"Bi2 - Ee glaza.wav\"\r\n"
               f"Content-Type: audio/wav\r\n\r\n").encode() + WAV + f"\r\n--{boundary}--\r\n".encode()
        status, _, data = self.request("POST", "/api/vibe/deconstruct", raw,
                                       {"Content-Type": f"multipart/form-data; boundary={boundary}"})
        return status, json.loads(data)

    def wait_settled(self, jid, timeout=15):
        t0 = time.time()
        while time.time() - t0 < timeout:
            view = json.loads(self.request("GET", f"/api/vibe/jobs/{jid}")[2])
            if view["status"] in ("ready", "error"):
                return view
            time.sleep(0.05)
        self.fail(f"job {jid} did not settle")

    def test_capabilities(self):
        caps = sidecar.capabilities()
        self.assertTrue(caps["deconstruct"])
        self.assertEqual(caps["deconstruct_stages"], {"stems": "bs-roformer", "structure": "allin1", "chords": "chroma",
                                                      "midi": "yourmt3", "listener": "off"})

    def test_upload_progress_ready_and_assets(self):
        extra = "--{b}\r\nContent-Disposition: form-data; name=\"stems\"\r\n\r\ndemucs\r\n"
        status, out = self.upload("Bi2 - Ee glaza", extra)
        self.assertEqual(status, 202, out)
        jid = out["id"]
        self.assertEqual((out["task"], out["status_url"], out["cancel_url"]),
                         ("deconstruct", f"/api/vibe/jobs/{jid}", f"/api/vibe/jobs/{jid}/cancel"))
        self.assertIn(out["status"], ("queued", "running"))
        self.assertIn("stage", out["progress"])
        req = json.loads((sidecar.CFG.jobs / jid / "request.json").read_text())
        self.assertEqual((req["filename"], req["title"], req["src_file"]), ("Bi2 - Ee glaza.wav", "Bi2 - Ee glaza", "src.audio"))
        self.assertEqual(req["stages"], {"stems": "demucs", "structure": "allin1", "chords": "chroma", "midi": "yourmt3",
                                         "listener": "off"})

        view = self.wait_settled(jid)
        self.assertEqual(view["status"], "ready", view)
        self.assertEqual(view["xray_url"], f"/api/vibe/deconstruct/{jid}/xray")
        self.assertEqual(view["dna_url"], f"/api/vibe/deconstruct/{jid}/dna")
        self.assertEqual([s["name"] for s in view["stems"]], ["vocals", "guitar"])
        self.assertEqual(view["stems"][0]["flac_url"], f"/api/vibe/deconstruct/{jid}/stems/vocals?format=flac")
        self.assertEqual(view["stems"][0]["active_ratio"], 0.62)
        summary = view["summary"]
        self.assertEqual((summary["bpm"], summary["key"], summary["sections_count"], summary["midi_layers_count"]),
                         (120.0, "E minor", 2, 1))
        self.assertEqual(summary["models_used"]["stems"], "demucs")
        self.assertEqual(summary["fallbacks"], [])
        progress = json.loads((sidecar.CFG.jobs / jid / "progress.json").read_text())
        self.assertEqual(progress["env_stems"], "demucs")  # the stage choice reaches the worker's environment

        status, headers, data = self.request("GET", view["xray_url"])
        self.assertEqual((status, headers["Content-Type"]), (200, "application/json"))
        self.assertIn("immutable", headers["Cache-Control"])
        self.assertEqual(json.loads(data)["key"], "E minor")
        status, headers, data = self.request("GET", view["dna_url"])
        self.assertEqual((status, headers["Content-Type"], data), (200, "text/markdown; charset=utf-8",
                                                                     b"---\nid: x\n---\n# DNA"))
        status, headers, data = self.request("GET", view["stems"][0]["url"])
        self.assertEqual((status, headers["Content-Type"], data[:4]), (200, "audio/ogg", b"OggS"))
        status, headers, data = self.request("GET", view["stems"][0]["flac_url"])
        self.assertEqual((status, headers["Content-Type"], data[:4]), (200, "audio/flac", b"fLaC"))
        status, _, data = self.request("GET", view["stems"][0]["url"], headers={"Range": "bytes=0-3"})
        self.assertEqual((status, data), (206, b"OggS"))
        self.assertEqual(self.request("GET", f"/api/vibe/deconstruct/{jid}/stems/drums")[0], 404)
        self.assertEqual(self.request("GET", f"/api/vibe/deconstruct/{jid}/stems/..%2Fxray.json")[0], 404)
        self.assertEqual(self.request("GET", f"/api/vibe/deconstruct/{'0' * 32}/xray")[0], 404)
        self.assertEqual(self.request("POST", f"/api/vibe/jobs/{jid}/cancel")[0], 409)

    def test_cancel_running_job(self):
        status, out = self.upload("slow")
        self.assertEqual(status, 202, out)
        jid = out["id"]
        t0 = time.time()
        while json.loads(self.request("GET", f"/api/vibe/jobs/{jid}")[2])["status"] != "running":
            self.assertLess(time.time() - t0, 10)
            time.sleep(0.05)
        status, _, data = self.request("POST", f"/api/vibe/jobs/{jid}/cancel")
        self.assertEqual((status, json.loads(data)), (200, {"id": jid, "status": "cancelled"}))
        view = self.wait_settled(jid)
        self.assertEqual((view["status"], view["cancelled"], view["error"]), ("error", True, "cancelled by user"))
        self.assertLess(time.time() - t0, 10)  # SIGTERM stopped the 60 s sleep
        self.assertEqual(self.request("POST", f"/api/vibe/jobs/{jid}/cancel")[0], 409)
        self.assertEqual(self.request("POST", f"/api/vibe/jobs/{'0' * 32}/cancel")[0], 404)

    def test_worker_crash_reports_stage(self):
        status, out = self.upload("crash")
        view = self.wait_settled(out["id"])
        self.assertEqual((view["status"], view["stage"], view["cancelled"]), ("error", "stems", False))
        self.assertIn("code 3", view["error"])

    def test_invalid_requests(self):
        extra = "--{b}\r\nContent-Disposition: form-data; name=\"midi\"\r\n\r\nbasic-pitch\r\n"
        status, out = self.upload("x", extra)
        self.assertEqual(status, 400)
        self.assertIn("midi must be one of", out["error"])
        status, _, data = self.request("POST", "/api/vibe/deconstruct", b"<html>", {"Content-Type": "audio/mpeg"})
        self.assertEqual(status, 400)
        status, _, data = self.request("POST", "/api/vibe/deconstruct", json.dumps({"title": "x"}).encode(),
                                       {"Content-Type": "application/json"})
        self.assertEqual(status, 400)
        status, _, data = self.request("POST", "/api/vibe/deconstruct", b"x",
                                       {"Content-Type": "audio/wav",
                                        "Content-Length": str(sidecar.DECONSTRUCT_MAX_UPLOAD_BYTES + 1)})
        self.assertEqual(status, 413)

    def test_json_body_with_stages_object(self):
        import base64
        body = {"audio_b64": base64.b64encode(WAV).decode(), "filename": "../../a.mp3", "stages": {"chords": "off"}}
        status, _, data = self.request("POST", "/api/vibe/deconstruct", json.dumps(body).encode(),
                                       {"Content-Type": "application/json"})
        out = json.loads(data)
        self.assertEqual(status, 202, out)
        req = json.loads((sidecar.CFG.jobs / out["id"] / "request.json").read_text())
        self.assertEqual((req["filename"], req["stages"]["chords"]), ("a.mp3", "off"))
        self.wait_settled(out["id"])

    def test_not_ready_answers_503(self):
        with mock.patch.object(sidecar, "CFG", sidecar.Config({"OVERTONE_JOBS_DIR": str(self.root / "jobs2")})):
            caps_ready = sidecar.deconstruct_ready()
            status, out = sidecar.start_deconstruct_job({"audio_bytes": WAV})
        self.assertFalse(caps_ready)
        self.assertEqual(status, 503)
        self.assertIn("make setup-deconstruct", out["error"])
        self.assertIn("OVERTONE_DECONSTRUCT_PYTHON", out["error"])


# ---------------------------------------------------------------- studio server
class StudioDeconstructTest(unittest.TestCase):
    def serve(self, settings):
        srv = studio_server.StudioServer(settings)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv.server_address[1]

    def request(self, port, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def test_path_detection(self):
        jid = "ab" * 16
        self.assertTrue(studio_server._is_deconstruct_stem(f"/api/vibe/deconstruct/{jid}/stems/vocals"))
        self.assertFalse(studio_server._is_deconstruct_stem(f"/api/vibe/deconstruct/{jid}/xray"))
        self.assertFalse(studio_server._is_deconstruct_stem("/api/vibe/deconstruct/nothex/stems/vocals"))
        self.assertTrue(studio_server._is_deconstruct_xray(f"/api/vibe/deconstruct/{jid}/xray"))
        self.assertFalse(studio_server._is_deconstruct_xray(f"/api/vibe/deconstruct/{jid}/dna"))

    def test_standalone_save_and_deconstruct_503(self):
        port = self.serve(studio_server.Settings(port=0))
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"OVERTONE_BREAKDOWNS_DIR": d}):
            status, _, data = self.request(port, "POST", "/api/references/save",
                                           json.dumps({"title": "Bi2 - Ee glaza", "xray": XRAY}).encode(),
                                           {"Content-Type": "application/json"})
            out = json.loads(data)
            self.assertEqual(status, 200, out)
            self.assertEqual((out["ok"], out["id"]), (True, "bi2-ee-glaza"))
            self.assertTrue(Path(d, "bi2-ee-glaza.md").is_file())
            status, _, data = self.request(port, "GET", "/api/references")
            self.assertIn("bi2-ee-glaza", [r["name"] for r in json.loads(data)["references"]])
            status, _, data = self.request(port, "POST", "/api/references/save",
                                           json.dumps({"title": "x", "slug": "../up", "markdown": "# x"}).encode())
            self.assertEqual(status, 400)
            self.assertFalse(json.loads(data)["ok"])
            self.assertEqual(self.request(port, "POST", "/api/references/save", b"[1]")[0], 400)
        status, _, data = self.request(port, "POST", "/api/vibe/deconstruct", WAV, {"Content-Type": "audio/wav"})
        self.assertEqual(status, 503)
        self.assertIn("make setup-deconstruct", json.loads(data)["error"])
        caps = json.loads(self.request(port, "GET", "/api/vibe/capabilities")[2])
        self.assertIs(caps["deconstruct"], False)
        self.assertIsNone(caps["deconstruct_stages"])

    def test_proxy_caches_stems_and_streams_uploads(self):
        seen = {"stem_gets": 0, "upload": None}
        jid = "cd" * 16

        class FakeSidecar(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def reply(self, data, ctype="application/json"):
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if "/stems/" in self.path:
                    seen["stem_gets"] += 1
                    self.reply(b"OggS" + b"x" * 96, "audio/ogg")
                else:
                    self.reply(json.dumps({"deconstruct": True, "deconstruct_stages": {"stems": "bs-roformer"}}).encode())

            def do_POST(self):
                n = int(self.headers["Content-Length"])
                body = self.rfile.read(n)
                seen["upload"] = (n, body[:4], body[-4:])
                self.reply(json.dumps({"id": jid, "status": "queued"}).encode())

        up = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeSidecar)
        threading.Thread(target=up.serve_forever, daemon=True).start()
        self.addCleanup(up.server_close)
        self.addCleanup(up.shutdown)
        port = self.serve(studio_server.Settings(port=0, upstream=f"http://127.0.0.1:{up.server_address[1]}",
                                                 upstream_kind="sidecar"))
        caps = json.loads(self.request(port, "GET", "/api/vibe/capabilities")[2])
        self.assertEqual((caps["deconstruct"], caps["mode"]), (True, "sidecar"))

        path = f"/api/vibe/deconstruct/{jid}/stems/vocals"
        status, headers, data = self.request(port, "GET", path)
        self.assertEqual((status, data[:4]), (200, b"OggS"))
        self.assertIn("immutable", headers["Cache-Control"])
        status, headers, data = self.request(port, "GET", path, headers={"Range": "bytes=0-3"})
        self.assertEqual((status, data, headers.get("X-Local-Cache")), (206, b"OggS", "HIT"))
        self.assertEqual(seen["stem_gets"], 1)

        big = b"RIFF" + os.urandom(studio_server.STREAM_BODY_ABOVE + 12345) + b"TAIL"
        status, _, data = self.request(port, "POST", "/api/vibe/deconstruct", big, {"Content-Type": "audio/wav"})
        self.assertEqual((status, json.loads(data)["id"]), (200, jid))
        self.assertEqual(seen["upload"], (len(big), b"RIFF", b"TAIL"))
        status, _, _ = self.request(port, "POST", "/api/vibe/deconstruct", b"x",
                                    {"Content-Type": "audio/wav",
                                     "Content-Length": str(studio_server.DECONSTRUCT_MAX_UPLOAD_BYTES + 1)})
        self.assertEqual(status, 413)


if __name__ == "__main__":
    unittest.main()
