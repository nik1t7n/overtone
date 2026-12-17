"""Overtone v0.5 server parity: Acoustic Ears and Taste APIs, capabilities, and Producer prompt/SSE wiring.

Every test talks to a real ephemeral StudioServer over HTTP. Taste memory goes to a temp file through
OVERTONE_TASTE_FILE, so the user's data/taste.json is never touched.

Run: python3 -m unittest discover -s tests -p "test_*.py"
"""
import base64
import http.client
import json
import math
import os
import struct
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import earshot_ears, prompt, studio_server, taste  # noqa: E402


def sine_wav(seconds=1.0, sr=44100, freq=220.0, amp=0.4):
    """A stereo 16-bit PCM sine as RIFF/WAVE bytes."""
    n = int(seconds * sr)
    frames = []
    for i in range(n):
        v = int(round(amp * math.sin(2 * math.pi * freq * i / sr) * 32767))
        frames.append(v)
        frames.append(v)
    data = struct.pack(f"<{len(frames)}h", *frames)
    fmt = struct.pack("<4sIHHIIHH", b"fmt ", 16, 1, 2, sr, sr * 4, 4, 16)
    chunk = struct.pack("<4sI", b"data", len(data)) + data
    return struct.pack("<4sI4s", b"RIFF", 4 + len(fmt) + len(chunk), b"WAVE") + fmt + chunk


def sse_events(data):
    return [(b.split("\n", 1)[0][7:], json.loads(b.split("\n", 1)[1][6:]))
            for b in data.decode().split("\n\n") if b.startswith("event: ")]


class V05ServerParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.env = mock.patch.dict(os.environ, {"OVERTONE_TASTE_FILE": os.path.join(cls.tmp.name, "taste.json")})
        cls.env.start()
        cls.no_cli = mock.patch.object(earshot_ears, "detect_earshot_cli", lambda: None)  # stay deterministic
        cls.no_cli.start()
        cls.srv = studio_server.StudioServer(studio_server.Settings(host="127.0.0.1", port=0))
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.no_cli.stop()
        cls.env.stop()
        cls.tmp.cleanup()

    def setUp(self):
        taste.reset_taste()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def post_json(self, path, obj):
        status, _, data = self.request("POST", path, body=json.dumps(obj).encode(),
                                       headers={"Content-Type": "application/json"})
        return status, json.loads(data)

    # ------------------------------------------------------------ capabilities
    def test_capabilities_report_ears_and_v05_exports(self):
        status, _, data = self.request("GET", "/api/vibe/capabilities")
        self.assertEqual(status, 200)
        caps = json.loads(data)
        self.assertEqual(caps["ears"], {"acoustic": True, "earshotCli": False, "sidecarListen": False})
        self.assertIs(caps["deconstructLite"], True)
        for fmt in ("wav", "mid", "abc", "stems_zip", "loop_wav", "als"):
            self.assertIn(fmt, caps["export"]["formats"], fmt)

    def test_export_formats_without_ffmpeg(self):
        with mock.patch.object(studio_server.shutil, "which", lambda name: None):
            info = studio_server.export_info()
        self.assertFalse(info["ffmpeg"])
        self.assertEqual(info["formats"], ["wav", "mid", "abc", "stems_zip", "loop_wav", "als"])
        with mock.patch.object(studio_server.shutil, "which", lambda name: "ffmpeg"):
            info = studio_server.export_info()
        self.assertEqual(set(info["formats"]),
                         {"wav", "mp3", "m4a", "flac", "mp4", "mid", "abc", "stems_zip", "loop_wav", "als"})

    # ------------------------------------------------------------ acoustic ears
    def assert_listen_report(self, body):
        self.assertTrue(body["ok"])
        self.assertEqual(body["tier"], "acoustic-only")
        self.assertIsNone(body["semantic"])
        self.assertAlmostEqual(body["acoustic"]["duration_s"], 1.0, places=1)
        self.assertIn("[Acoustic Ears | tier=acoustic-only]", body["prompt_summary"])
        self.assertNotIn(chr(0x2014), body["prompt_summary"])

    def test_listen_raw_wav(self):
        status, headers, data = self.request("POST", "/api/vibe/listen?prompt=warm%20bass", body=sine_wav(),
                                             headers={"Content-Type": "audio/wav"})
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers["Content-Type"])
        self.assert_listen_report(json.loads(data))

    def test_listen_octet_stream(self):
        status, _, data = self.request("POST", "/api/vibe/listen", body=sine_wav(),
                                       headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(status, 200)
        self.assert_listen_report(json.loads(data))

    def test_listen_json_base64(self):
        b64 = base64.b64encode(sine_wav()).decode("ascii")
        status, body = self.post_json("/api/vibe/listen", {"wavBase64": b64, "prompt": "is it muddy"})
        self.assertEqual(status, 200)
        self.assert_listen_report(body)
        status, body = self.post_json("/api/vibe/listen", {"wavBase64": "data:audio/wav;base64," + b64})
        self.assertEqual(status, 200)
        self.assert_listen_report(body)

    def test_listen_rejects_bad_audio(self):
        status, _, data = self.request("POST", "/api/vibe/listen", body=b"not a wav file at all, just text" * 3,
                                       headers={"Content-Type": "audio/wav"})
        self.assertEqual(status, 400)
        self.assertFalse(json.loads(data)["ok"])
        self.assertEqual(self.post_json("/api/vibe/listen", {"prompt": "no audio"})[0], 400)
        self.assertEqual(self.post_json("/api/vibe/listen", [1, 2])[0], 400)
        self.assertEqual(self.request("POST", "/api/vibe/listen", body=b"")[0], 400)

    def test_listen_rejects_oversized_body(self):
        huge = studio_server.LISTEN_MAX_BYTES * 2
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest("POST", "/api/vibe/listen")
            conn.putheader("Content-Type", "audio/wav")
            conn.putheader("Content-Length", str(huge))
            conn.endheaders()
            resp = conn.getresponse()
            self.assertEqual(resp.status, 413)
            resp.read()
        finally:
            conn.close()

    # ------------------------------------------------------------ taste memory
    def test_taste_roundtrip(self):
        status, _, data = self.request("GET", "/api/taste")
        self.assertEqual(status, 200)
        body = json.loads(data)
        self.assertTrue(body["ok"])
        self.assertEqual(body["taste"]["stats"]["keeps"], 0)

        status, body = self.post_json("/api/taste/signal", {"action": "keep", "meta": {
            "instruments": ["rhodes"], "fx": ["tape"], "vibe": "dreamy", "pattern": "lazy swung hats"}})
        self.assertEqual(status, 200)
        self.assertEqual(body["taste"]["stats"]["keeps"], 1)
        self.assertIn("rhodes", body["taste"]["preferred_instruments"])
        status, body = self.post_json("/api/taste/signal", {"action": "note", "meta": {"note": "no trap hats"}})
        self.assertEqual(status, 200)
        self.assertIn("no trap hats", body["taste"]["notes"])
        self.assertEqual(self.post_json("/api/taste/signal", {"action": "explode"})[0], 400)

        status, body = self.post_json("/api/taste/pin", {"role": "drums", "ref": {"title": "Kino groove"}})
        self.assertEqual(status, 200)
        self.assertEqual(body["taste"]["pinned_references"]["drums"]["title"], "Kino groove")
        self.assertEqual(self.post_json("/api/taste/pin", {"role": "kazoo", "ref": {"title": "x"}})[0], 400)
        self.assertEqual(self.post_json("/api/taste/pin", {"role": "bass", "ref": {}})[0], 400)
        status, body = self.post_json("/api/taste/pin", {"role": "drums", "unpin": True})
        self.assertEqual(status, 200)
        self.assertNotIn("drums", body["taste"]["pinned_references"])

        on_disk = json.loads(Path(os.environ["OVERTONE_TASTE_FILE"]).read_text())
        self.assertEqual(on_disk["stats"]["keeps"], 1)
        status, body = self.post_json("/api/taste/reset", {})
        self.assertEqual(status, 200)
        self.assertEqual(body["taste"]["stats"]["keeps"], 0)
        self.assertEqual(json.loads(self.request("GET", "/api/taste")[2])["taste"]["stats"]["keeps"], 0)

    def test_taste_unknown_routes(self):
        self.assertEqual(self.post_json("/api/taste/nope", {})[0], 404)
        self.assertEqual(self.request("DELETE", "/api/taste")[0], 405)
        self.assertEqual(self.request("POST", "/api/taste/signal", body=b"{broken")[0], 400)

    # ------------------------------------------------------------ Producer prompt and SSE
    def test_build_prompt_blocks_present_and_omitted(self):
        msgs = [{"role": "user", "content": "tighten the bass"}]
        bare = prompt.build_prompt(msgs, {"bpm": 90})
        for tag in ("<focus-selection>", "<producer-taste>", "<acoustic-ears>"):
            self.assertNotIn(tag, bare)
        empty = prompt.build_prompt(msgs, {"bpm": 90}, taste_text="  ", focus={"layerId": ""},
                                    listen_report={"tier": "acoustic-only"})
        self.assertEqual(empty, bare)

        full = prompt.build_prompt(msgs, {"bpm": 90}, taste_text="## User Taste Memory\n- Preferred FX: tape",
                                   focus={"layerId": "bass", "layerName": "Bass", "sectionName": "Chorus",
                                          "startBar": 9, "endBar": 16},
                                   listen_report={"prompt_summary": "[Acoustic Ears | tier=acoustic-only]\nFlags: mud"})
        self.assertIn("<focus-selection>\nUser focused on: layer: Bass (id: bass); section: Chorus; bars: 9-16.", full)
        self.assertIn("<producer-taste>\n## User Taste Memory\n- Preferred FX: tape\n</producer-taste>", full)
        self.assertIn("<acoustic-ears>\n[Acoustic Ears | tier=acoustic-only]\nFlags: mud\n</acoustic-ears>", full)
        self.assertLess(full.index("</song_ir>"), full.index("<focus-selection>"))
        self.assertLess(full.index("</acoustic-ears>"), full.index("<conversation>"))
        short = prompt.build_prompt(msgs, None, focus={"section": "Bridge"}, listen_report="raw ears text")
        self.assertIn("User focused on: section: Bridge. Do not modify sections outside this focus.", short)
        self.assertIn("<acoustic-ears>\nraw ears text\n</acoustic-ears>", short)

    def test_producer_prompt_lists_every_v05_action(self):
        p = prompt.PRODUCER_PROMPT
        for action in ("apply_fx_chain", "set_atmosphere", "mutate_song", "add_ear_candy", "listen_and_improve",
                       "pin_reference_role", "set_focus"):
            self.assertIn(f'"action":"{action}"', p, action)
        for fmt in ("stems_zip", "loop_wav", "als"):
            self.assertIn(fmt, p)
        for tag in ("<focus-selection>", "<producer-taste>", "<acoustic-ears>"):
            self.assertIn(tag, p)
        self.assertNotIn(chr(0x2014), p)

    def test_chat_applies_focus_taste_and_ears(self):
        taste.record_signal("keep", {"instruments": ["rhodes"], "pattern": "lazy swung hats"})
        seen = {}

        def fake_stream(system, user, cfg=None):
            seen["user"] = user
            return iter(["Done."])

        report = {"tier": "acoustic-only", "acoustic": {"flags": ["mud", "clipping"]},
                  "prompt_summary": "[Acoustic Ears | tier=acoustic-only]\nFlags: mud, clipping"}
        with mock.patch.object(studio_server.llm, "stream_chat", fake_stream):
            status, _, data = self.request("POST", "/api/vibe/chat", body=json.dumps({
                "messages": [{"role": "user", "content": "clean up the low end"}], "songIr": {"bpm": 100},
                "focus": {"layerId": "bass", "layerName": "Bass", "sectionId": "s2", "sectionName": "Chorus"},
                "listenReport": report}).encode())
        self.assertEqual(status, 200)
        traces = {p["kind"]: p for e, p in sse_events(data) if e == "trace"}
        self.assertEqual(traces["focus"]["layer"], "Bass")
        self.assertEqual(traces["focus"]["section"], "Chorus")
        self.assertEqual(traces["taste"]["step"], "Applied Producer taste memory")
        self.assertEqual(traces["ears"]["tier"], "acoustic-only")
        self.assertEqual(traces["ears"]["flags"], ["mud", "clipping"])
        self.assertIn("<focus-selection>", seen["user"])
        self.assertIn("rhodes", seen["user"])
        self.assertIn("Flags: mud, clipping", seen["user"])

    def test_chat_without_extras_emits_no_extra_traces(self):
        with mock.patch.object(studio_server.llm, "stream_chat", lambda s, u, cfg=None: iter(["ok"])):
            _, _, data = self.request("POST", "/api/vibe/chat", body=json.dumps({
                "messages": [{"role": "user", "content": "hi"}], "focus": {}, "listenReport": {}}).encode())
        kinds = {p.get("kind") for e, p in sse_events(data) if e == "trace"}
        self.assertFalse(kinds & {"focus", "taste", "ears"})


if __name__ == "__main__":
    unittest.main()
