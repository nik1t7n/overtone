"""Server tests: .env loading, the five LLM providers (against local fakes), standalone HTTP endpoints, cover jobs.

Run: python3 -m unittest discover -s tests -p "test_*.py"
"""
import base64
import http.client
import http.server
import json
import os
import socket
import stat
import sys
import tempfile
import textwrap
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import envfile, llm, prompt, sidecar, studio_server  # noqa: E402

CLEAN_ENV = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", "")}


def no_binaries(name):
    return None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---------------------------------------------------------------- .env
class EnvFileTest(unittest.TestCase):
    def test_parse(self):
        values = envfile.parse_env(textwrap.dedent("""\
            # comment
            PLAIN=value
            export EXPORTED=yes
            SPACED = padded   # trailing comment
            DOUBLE="a # not a comment"
            SINGLE='raw $VALUE'
            NEWLINE="one\\ntwo"
            EMPTY=
            not a line
            """))
        self.assertEqual(values, {"PLAIN": "value", "EXPORTED": "yes", "SPACED": "padded",
                                  "DOUBLE": "a # not a comment", "SINGLE": "raw $VALUE", "NEWLINE": "one\ntwo",
                                  "EMPTY": ""})

    def test_load_never_overrides(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"OVERTONE_KEEP": "shell"}):
            path = os.path.join(d, ".env")
            Path(path).write_text("OVERTONE_KEEP=file\nOVERTONE_NEW=file\n")
            added = envfile.load_env(path)
            self.assertEqual(added, ["OVERTONE_NEW"])
            self.assertEqual(os.environ["OVERTONE_KEEP"], "shell")
            self.assertEqual(os.environ["OVERTONE_NEW"], "file")
        self.assertEqual(envfile.load_env("/nonexistent/.env"), [])


# ---------------------------------------------------------------- provider detection
class DetectTest(unittest.TestCase):
    def setUp(self):
        p = mock.patch.dict(os.environ, CLEAN_ENV, clear=True)
        p.start()
        self.addCleanup(p.stop)

    def detect(self, cfg, binaries=()):
        which = lambda name: f"/bin/{name}" if name in binaries else None
        with mock.patch.object(llm.shutil, "which", which):
            return llm.detect_provider(cfg), llm.provider_info(cfg)

    def test_priority_order(self):
        everything = {"ANTHROPIC_API_KEY": "a", "OPENAI_API_KEY": "o", "GEMINI_API_KEY": "g"}
        self.assertEqual(self.detect(everything, ("claude", "codex"))[0], "anthropic")
        self.assertEqual(self.detect({"OPENAI_API_KEY": "o", "GEMINI_API_KEY": "g"}, ("claude",))[0], "openai")
        self.assertEqual(self.detect({"OPENAI_BASE_URL": "http://localhost:11434/v1"})[0], "openai")
        self.assertEqual(self.detect({"GEMINI_API_KEY": "g"}, ("claude", "codex"))[0], "gemini")
        self.assertEqual(self.detect({}, ("claude", "codex"))[0], "claude-cli")
        self.assertEqual(self.detect({}, ("codex",))[0], "codex-cli")
        provider, info = self.detect({})
        self.assertIsNone(provider)
        self.assertEqual(info, {"provider": None, "model": None, "ready": False, "available": []})

    def test_explicit_provider_and_model(self):
        provider, info = self.detect({"OVERTONE_LLM_PROVIDER": "Gemini", "GEMINI_API_KEY": "g",
                                      "ANTHROPIC_API_KEY": "a", "OVERTONE_LLM_MODEL": "gemini-x"})
        self.assertEqual(provider, "gemini")
        self.assertEqual(info["model"], "gemini-x")
        self.assertTrue(info["ready"])
        self.assertEqual(info["available"], ["anthropic", "gemini"])
        _, info = self.detect({"OVERTONE_LLM_PROVIDER": "codex-cli"})
        self.assertFalse(info["ready"])  # chosen but not installed

    def test_default_models(self):
        for cfg, model in (({"ANTHROPIC_API_KEY": "a"}, "claude-sonnet-4-5"), ({"OPENAI_API_KEY": "o"}, "gpt-4o"),
                           ({"GEMINI_API_KEY": "g"}, "gemini-2.5-pro")):
            self.assertEqual(self.detect(cfg)[1]["model"], model)

    def test_local_openai_needs_no_key(self):
        _, info = self.detect({"OPENAI_BASE_URL": "http://127.0.0.1:1234/v1"})
        self.assertTrue(info["ready"])

    def test_env_is_read_when_no_cfg(self):
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "g"}):
            self.assertEqual(self.detect(None)[0], "gemini")


# ---------------------------------------------------------------- stream parsers
class ParserTest(unittest.TestCase):
    def test_anthropic(self):
        lines = ["event: message_start", 'data: {"type":"message_start"}', "",
                 "event: content_block_delta", 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}', "",
                 ": keep-alive", "",
                 "event: content_block_delta", 'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"x"}}', "",
                 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}', "",
                 'data: {"type":"message_stop"}', ""]
        self.assertEqual("".join(llm.parse_anthropic_sse(lines)), "Hello")
        with self.assertRaisesRegex(llm.LLMError, "overloaded"):
            list(llm.parse_anthropic_sse(["event: error", 'data: {"type":"error","error":{"message":"overloaded"}}', ""]))

    def test_openai(self):
        lines = [b'data: {"choices":[{"delta":{"role":"assistant"}}]}\n', b"\n",
                 b'data: {"choices":[{"delta":{"content":"Hi "}}]}\n', b"\n",
                 b'data: {"choices":[{"delta":{"content":"there"}}]}\r\n', b"\r\n",
                 b"data: [DONE]\n", b"\n", b'data: {"choices":[{"delta":{"content":"ignored"}}]}\n', b"\n"]
        self.assertEqual("".join(llm.parse_openai_sse(lines)), "Hi there")
        with self.assertRaisesRegex(llm.LLMError, "bad key"):
            list(llm.parse_openai_sse(['data: {"error":{"message":"bad key"}}', ""]))

    def test_gemini(self):
        lines = ['data: {"candidates":[{"content":{"parts":[{"text":"plan","thought":true},{"text":"A"}]}}]}', "",
                 'data: {"candidates":[{"content":{"parts":[{"text":"B"},{"text":"C"}]}}]}', "",
                 'data: {"usageMetadata":{}}', ""]
        self.assertEqual("".join(llm.parse_gemini_sse(lines)), "ABC")

    def test_claude_stream_json(self):
        ev = lambda t: json.dumps({"type": "stream_event", "event": {"type": "content_block_delta",
                                                                      "delta": {"type": "text_delta", "text": t}}})
        lines = [b'{"type":"system"}\n', ev("One ").encode(), b"not json\n", ev("two").encode(),
                 b'{"type":"result","is_error":false,"result":"One two"}\n']
        self.assertEqual("".join(llm.parse_claude_stream_json(lines)), "One two")
        # without partial messages the final result is the reply
        self.assertEqual(list(llm.parse_claude_stream_json(['{"type":"result","result":"whole"}'])), ["whole"])
        with self.assertRaisesRegex(llm.LLMError, "limit"):
            list(llm.parse_claude_stream_json(['{"type":"result","is_error":true,"result":"usage limit"}']))


# ---------------------------------------------------------------- HTTP providers against a local fake
class FakeLLMHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    requests = []
    bodies = {
        "/v1/messages": ['event: content_block_delta',
                         'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"anthropic ok"}}', ''],
        "/v1/chat/completions": ['data: {"choices":[{"delta":{"content":"openai ok"}}]}', '', 'data: [DONE]', ''],
        "/v1beta/models/gemini-2.5-pro:streamGenerateContent": [
            'data: {"candidates":[{"content":{"parts":[{"text":"gemini ok"}]}}]}', ''],
    }

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        path = self.path.split("?", 1)[0]
        FakeLLMHandler.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
        if path == "/v1/fail/chat/completions":
            data = b'{"error":{"message":"invalid model"}}'
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
        else:
            data = ("\n".join(self.bodies[path]) + "\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class HTTPProviderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeLLMHandler)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        FakeLLMHandler.requests.clear()
        p = mock.patch.dict(os.environ, CLEAN_ENV, clear=True)
        p.start()
        self.addCleanup(p.stop)

    def run_chat(self, cfg):
        with mock.patch.object(llm.shutil, "which", no_binaries):
            return "".join(llm.stream_chat("SYS", "USER", cfg)), FakeLLMHandler.requests[-1]

    def test_anthropic(self):
        text, req = self.run_chat({"ANTHROPIC_API_KEY": "sk-a", "ANTHROPIC_BASE_URL": self.base})
        self.assertEqual(text, "anthropic ok")
        self.assertEqual(req["headers"]["x-api-key"], "sk-a")
        self.assertEqual(req["headers"]["anthropic-version"], "2023-06-01")
        self.assertEqual(req["body"]["system"], "SYS")
        self.assertEqual(req["body"]["messages"], [{"role": "user", "content": "USER"}])
        self.assertTrue(req["body"]["stream"])
        self.assertEqual(req["body"]["model"], "claude-sonnet-4-5")

    def test_openai_compatible_local_without_key(self):
        text, req = self.run_chat({"OPENAI_BASE_URL": self.base + "/v1/", "OVERTONE_LLM_MODEL": "qwen3"})
        self.assertEqual(text, "openai ok")
        self.assertNotIn("authorization", req["headers"])
        self.assertEqual(req["body"]["model"], "qwen3")
        self.assertEqual([m["role"] for m in req["body"]["messages"]], ["system", "user"])

    def test_openai_with_key(self):
        _, req = self.run_chat({"OPENAI_API_KEY": "sk-o", "OPENAI_BASE_URL": self.base + "/v1"})
        self.assertEqual(req["headers"]["authorization"], "Bearer sk-o")

    def test_openai_http_error(self):
        with self.assertRaisesRegex(llm.LLMError, "HTTP 404: invalid model"):
            self.run_chat({"OPENAI_BASE_URL": self.base + "/v1/fail"})

    def test_gemini(self):
        text, req = self.run_chat({"GEMINI_API_KEY": "g-key", "GEMINI_BASE_URL": self.base + "/v1beta"})
        self.assertEqual(text, "gemini ok")
        self.assertTrue(req["path"].endswith(":streamGenerateContent?alt=sse"))
        self.assertNotIn("g-key", req["path"])
        self.assertEqual(req["headers"]["x-goog-api-key"], "g-key")
        self.assertEqual(req["body"]["systemInstruction"]["parts"][0]["text"], "SYS")
        self.assertEqual(req["body"]["contents"][0]["parts"][0]["text"], "USER")

    def test_unreachable(self):
        with self.assertRaisesRegex(llm.LLMError, "could not reach"):
            self.run_chat({"OPENAI_BASE_URL": f"http://127.0.0.1:{free_port()}/v1"})

    def test_no_provider(self):
        with self.assertRaisesRegex(llm.LLMError, "no LLM configured"):
            self.run_chat({})
        with self.assertRaisesRegex(llm.LLMError, "unknown OVERTONE_LLM_PROVIDER"):
            self.run_chat({"OVERTONE_LLM_PROVIDER": "nope"})


# ---------------------------------------------------------------- CLI providers against fake binaries
class CLIProviderTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        p = mock.patch.dict(os.environ, {**CLEAN_ENV, "CLAUDECODE": "1"}, clear=True)
        p.start()
        self.addCleanup(p.stop)

    def fake(self, name, body):
        path = Path(self.dir.name) / name
        path.write_text(f"#!{sys.executable}\n" + textwrap.dedent(body))
        path.chmod(path.stat().st_mode | stat.S_IEXEC)
        return str(path)

    def test_claude_cli(self):
        log = Path(self.dir.name) / "argv.json"
        binary = self.fake("claude", f"""\
            import json, os, sys
            prompt = sys.stdin.read()
            json.dump({{"argv": sys.argv[1:], "stdin": prompt, "claudecode": os.environ.get("CLAUDECODE")}},
                      open({str(log)!r}, "w"))
            for t in ("Hello ", "world"):
                print(json.dumps({{"type": "stream_event", "event": {{"type": "content_block_delta",
                                  "delta": {{"type": "text_delta", "text": t}}}}}}), flush=True)
            print(json.dumps({{"type": "result", "is_error": False, "result": "Hello world"}}))
            """)
        text = "".join(llm.stream_chat("SYS", "USER", {"OVERTONE_LLM_PROVIDER": "claude-cli",
                                                      "OVERTONE_CLAUDE_BIN": binary, "OVERTONE_LLM_MODEL": "opus"}))
        self.assertEqual(text, "Hello world")
        seen = json.loads(log.read_text())
        argv = seen["argv"]
        for flag in ("-p", "--verbose", "--include-partial-messages", "--no-session-persistence",
                     "--strict-mcp-config"):
            self.assertIn(flag, argv)
        self.assertEqual(argv[argv.index("--output-format") + 1], "stream-json")
        self.assertEqual(argv[argv.index("--tools") + 1], "")
        self.assertEqual(argv[argv.index("--system-prompt") + 1], "SYS")
        self.assertEqual(argv[argv.index("--model") + 1], "opus")
        self.assertEqual(seen["stdin"], "USER")
        self.assertIsNone(seen["claudecode"])  # the parent session's variables do not leak into the child

    def test_claude_cli_failure(self):
        binary = self.fake("claude", "import sys; sys.stdin.read(); sys.stderr.write('not logged in'); sys.exit(3)\n")
        with self.assertRaisesRegex(llm.LLMError, "exited 3: not logged in"):
            list(llm.stream_chat("S", "U", {"OVERTONE_LLM_PROVIDER": "claude-cli", "OVERTONE_CLAUDE_BIN": binary}))

    def test_codex_cli(self):
        log = Path(self.dir.name) / "argv.json"
        binary = self.fake("codex", f"""\
            import json, sys
            prompt = sys.stdin.read()
            json.dump({{"argv": sys.argv[1:], "stdin": prompt}}, open({str(log)!r}, "w"))
            sys.stdout.write("Привет, ")
            sys.stdout.flush()
            sys.stdout.write("producer")
            """)
        text = "".join(llm.stream_chat("SYS", "USER", {"OVERTONE_LLM_PROVIDER": "codex-cli",
                                                      "OVERTONE_CODEX_BIN": binary, "OVERTONE_LLM_MODEL": "gpt-5"}))
        self.assertEqual(text, "Привет, producer")
        seen = json.loads(log.read_text())
        self.assertEqual(seen["argv"][0], "exec")
        self.assertEqual(seen["argv"][-1], "-")
        self.assertIn("--skip-git-repo-check", seen["argv"])
        self.assertEqual(seen["argv"][seen["argv"].index("--model") + 1], "gpt-5")
        self.assertIn("SYS", seen["stdin"])
        self.assertIn("USER", seen["stdin"])
        self.assertLess(seen["stdin"].index("SYS"), seen["stdin"].index("USER"))


# ---------------------------------------------------------------- prompt helpers
class PromptTest(unittest.TestCase):
    def test_prompt_is_clean(self):
        self.assertNotIn(chr(0x2014), prompt.PRODUCER_PROMPT)  # em dash
        self.assertIn("Overtone", prompt.PRODUCER_PROMPT)
        self.assertIn('"create_cover"', prompt.PRODUCER_PROMPT)
        self.assertIn('"strength"', prompt.PRODUCER_PROMPT)
        self.assertIn("capabilities.cover", prompt.PRODUCER_PROMPT)

    def test_build_prompt(self):
        msgs = [{"role": "user", "content": "make it darker"}, {"role": "assistant", "content": "done"},
                {"role": "user", "content": "  "}, "junk"]
        p = prompt.build_prompt(msgs, {"bpm": 90}, {"piano": "Piano"}, {"view": "tracks"})
        self.assertIn('<song_ir>\n{"bpm":90}\n</song_ir>', p)
        self.assertIn("[user]\nmake it darker\n\n[producer]\ndone", p)
        self.assertIn("<catalog>", p)
        self.assertIn("<app>", p)
        self.assertNotIn("<catalog>", prompt.build_prompt([], None))

    def test_block_stream(self):
        bs = prompt.BlockStream()
        reply = ('Sure.\n\n```studio-actions\n[{"action":"vibe_play"},]\n```\n'
                 '```song-patch\n{"message":"m","ops":[]}\n```\n```song-patch\n{broken\n```')
        events = []
        for i in range(0, len(reply), 7):  # arrives in small chunks, like a stream
            events += bs.feed(reply[i:i + 7])
        self.assertEqual([e for e, _ in events], ["actions", "patch", "error"])
        self.assertEqual(events[0][1], [{"action": "vibe_play"}])
        self.assertFalse(bs.unclosed())
        self.assertTrue(prompt.BlockStream().feed("```song-patch\n{") == [] )


# ---------------------------------------------------------------- studio server, standalone
class StudioStandaloneTest(unittest.TestCase):
    upstream = None

    @classmethod
    def setUpClass(cls):
        cls.settings = studio_server.Settings(host="127.0.0.1", port=0, upstream=cls.upstream,
                                              upstream_kind="sidecar" if cls.upstream else None)
        cls.srv = studio_server.StudioServer(cls.settings)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def get_json(self, path):
        status, headers, data = self.request("GET", path)
        self.assertEqual(status, 200, path)
        self.assertIn("application/json", headers["Content-Type"])
        return json.loads(data)

    def test_index_and_etag(self):
        status, headers, data = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"<", data)
        self.assertTrue(headers["Content-Type"].startswith("text/html"))
        status, _, data = self.request("GET", "/", headers={"If-None-Match": headers["ETag"]})
        self.assertEqual((status, data), (304, b""))
        self.assertEqual(self.request("GET", "/studio/app.js")[0], 200)
        self.assertEqual(self.request("GET", "/studio/missing.js")[0], 404)
        self.assertEqual(self.request("GET", "/studio/../../server/llm.py")[0], 404)

    def test_standalone_endpoints(self):
        with mock.patch.dict(os.environ, CLEAN_ENV, clear=True), mock.patch.object(llm.shutil, "which", no_binaries):
            caps = self.get_json("/api/vibe/capabilities")
        self.assertEqual(caps["mode"], "standalone")
        for k in ("stems", "lego", "repaint", "cover", "sheetsage2", "acemusic"):
            self.assertIs(caps[k], False, k)
        self.assertEqual(caps["llm"], {"provider": None, "model": None, "ready": False, "available": []})
        self.assertEqual(self.get_json("/api/info"),
                         {"readiness": "standalone", "mode": "standalone", "busy": False, "running": [], "queued": []})
        self.assertEqual(self.get_json("/api/sessions?q=&offset=0&sort=newest"), {"sessions": [], "more": False})
        self.assertEqual(self.get_json("/api/cover"), {"ready": False})
        self.assertEqual(self.request("HEAD", "/api/info")[0], 200)

    def test_backend_routes_answer_cleanly(self):
        status, _, data = self.request("POST", "/api/vibe/cover", body=b"{}", headers={"Content-Type": "application/json"})
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(data)["mode"], "standalone")

    def test_producer_model_is_per_request_and_server_pins_win(self):
        cfg = {"OVERTONE_LLM_PROVIDER": "openai", "OPENAI_BASE_URL": "http://localhost:9000/v1"}
        choice = {"provider": "openai", "model": "org/chat:small", "OPENAI_BASE_URL": "ignored"}
        body = json.dumps({"producerModel": choice}).encode()
        with mock.patch.dict(os.environ, cfg, clear=True), mock.patch.object(
                studio_server.llm, "stream_chat", return_value=iter(["ok"])) as stream:
            status, _, data = self.request("POST", "/api/vibe/chat", body=body)
            self.assertEqual(status, 200)
            self.assertIn(b"org/chat:small", data)
            self.assertEqual(stream.call_args.args[2], {"OVERTONE_LLM_MODEL": "org/chat:small"})
            self.assertNotIn("OVERTONE_LLM_MODEL", os.environ)
            os.environ["OVERTONE_LLM_MODEL"] = "pinned"
            self.assertTrue(llm.provider_info()["modelLocked"])
            self.assertEqual(self.request("POST", "/api/vibe/chat", body=body)[0], 400)
            stream.assert_called_once()

    def test_producer_rejects_stale_or_invalid_choice(self):
        with mock.patch.dict(os.environ, {"OPENAI_BASE_URL": "http://localhost:9000/v1"}, clear=True):
            for choice in ([], {"provider": "openai", "model": "--help"},
                           {"provider": "openai", "model": 5}, {"provider": "codex-cli", "model": "other"}):
                body = json.dumps({"producerModel": choice}).encode()
                self.assertEqual(self.request("POST", "/api/vibe/chat", body=body)[0], 400)

    def test_model_list_preserves_gateway_path_and_handles_missing_route(self):
        from io import BytesIO
        cfg = {"OVERTONE_LLM_PROVIDER": "openai", "OPENAI_BASE_URL": "https://gateway.example/v1/",
               "OPENAI_API_KEY": "dummy"}
        response = BytesIO(b'{"data":[{"id":"beta"},null,{"id":"a"},{"id":"beta"}]}')
        with mock.patch.dict(os.environ, cfg, clear=True), mock.patch.object(
                llm.urllib.request, "urlopen", return_value=response) as send:
            models = llm.openai_models()
            self.assertEqual(models, ["a", "beta"])
            req = send.call_args.args[0]
            self.assertEqual(req.full_url, "https://gateway.example/v1/models")
            self.assertEqual(req.get_header("Authorization"), "Bearer dummy")
            self.assertNotIn("Authorization", req.headers)
            send.side_effect = OSError("offline")
            with self.assertRaises(llm.LLMError):
                llm.openai_models()
            os.environ["OVERTONE_LLM_MODEL"] = "pinned"
            self.assertEqual(llm.openai_models(), [])
            self.assertEqual(send.call_count, 2)

    def test_chat_streams_sse(self):
        reply = 'Here you go.\n```song-patch\n{"message":"tempo","ops":[{"op":"set_meta","bpm":96}]}\n```'
        with mock.patch.object(studio_server.llm, "stream_chat", lambda s, u, cfg=None: iter([reply[:20], reply[20:]])):
            status, headers, data = self.request("POST", "/api/vibe/chat", body=json.dumps(
                {"messages": [{"role": "user", "content": "slower"}], "songIr": {"bpm": 120}}).encode())
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", headers["Content-Type"])
        events = [(b.split("\n", 1)[0][7:], json.loads(b.split("\n", 1)[1][6:]))
                  for b in data.decode().split("\n\n") if b.startswith("event: ")]
        kinds = [e for e, _ in events]
        self.assertEqual(kinds[0], "status")
        self.assertEqual(kinds.count("delta"), 2)
        self.assertIn(("patch", {"message": "tempo", "ops": [{"op": "set_meta", "bpm": 96}]}), events)
        self.assertEqual(kinds[-1], "done")
        self.assertTrue(events[-1][1]["ok"])

    def test_chat_reports_llm_errors(self):
        def failing(s, u, cfg=None):
            yield "partial "
            raise llm.LLMError("quota exceeded")
        with mock.patch.object(studio_server.llm, "stream_chat", failing):
            _, _, data = self.request("POST", "/api/vibe/chat", body=b'{"messages":[]}')
        text = data.decode()
        self.assertIn("event: error", text)
        self.assertIn("quota exceeded", text)
        self.assertIn('"ok": false', text)
        self.assertEqual(self.request("POST", "/api/vibe/chat", body=b"[1]")[0], 400)


class StudioUnreachableBackendTest(StudioStandaloneTest):
    """A configured backend that does not answer behaves exactly like none at all."""
    upstream = f"http://127.0.0.1:{free_port()}"

    def test_backend_routes_answer_cleanly(self):
        status, _, data = self.request("GET", "/api/sessions/" + "0" * 32)
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(data)["mode"], "standalone")


class StudioWithSidecarTest(unittest.TestCase):
    """A reachable sidecar: capabilities are merged and enriched, other routes are proxied."""

    def test_capabilities_enriched_and_proxy(self):
        class FakeSidecar(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path == "/api/vibe/capabilities":
                    body = {"stems": True, "lego": True, "repaint": True, "cover": True, "sheetsage2": False,
                            "acemusic": True, "lego_roles": ["drums"]}
                else:
                    body = {"path": self.path}
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        up = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeSidecar)
        threading.Thread(target=up.serve_forever, daemon=True).start()
        settings = studio_server.Settings(port=0, upstream=f"http://127.0.0.1:{up.server_address[1]}",
                                          upstream_kind="sidecar")
        srv = studio_server.StudioServer(settings)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
            conn.request("GET", "/api/vibe/capabilities")
            caps = json.loads(conn.getresponse().read())
            self.assertEqual(caps["mode"], "sidecar")
            self.assertTrue(caps["cover"] and caps["acemusic"] and caps["stems"])
            self.assertIn("provider", caps["llm"])
            conn.request("GET", "/api/sessions?q=x")
            self.assertEqual(json.loads(conn.getresponse().read()), {"path": "/api/sessions?q=x"})
            conn.close()
        finally:
            for s in (srv, up):
                s.shutdown()
                s.server_close()


class SettingsTest(unittest.TestCase):
    def test_from_env(self):
        s = studio_server.Settings.from_env({})
        self.assertEqual((s.host, s.port, s.upstream), ("127.0.0.1", 23765, None))
        s = studio_server.Settings.from_env({"OVERTONE_SIDECAR_URL": "http://studio.local:23766",
                                             "OVERTONE_ACEMUSIC_URL": "http://127.0.0.1:23764"})
        self.assertEqual((s.upstream_kind, s.upstream.host, s.upstream.port), ("sidecar", "studio.local", 23766))
        s = studio_server.Settings.from_env({"OVERTONE_ACEMUSIC_URL": "http://127.0.0.1:23764", "OVERTONE_PORT": "8080"})
        self.assertEqual((s.upstream_kind, s.upstream.port, s.port), ("acemusic", 23764, 8080))
        s = studio_server.Settings.from_env({"ACEMUSIC_REMOTE_HOST": "gpu-box"})
        self.assertEqual((s.upstream_kind, s.upstream.host, s.upstream.port), ("sidecar", "gpu-box", 23766))
        with mock.patch("sys.stderr"):
            s = studio_server.Settings.from_env({"OVERTONE_ACEMUSIC_URL": "http://127.0.0.1:23765"})
        self.assertIsNone(s.upstream)  # pointing at itself would loop forever


# ---------------------------------------------------------------- sidecar cover jobs
WAV = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 64
SID = "ab" * 16


class CoverJobTest(unittest.TestCase):
    def test_valid_cover(self):
        err, req = sidecar.validate_job("cover", {"session_id": SID, "prompt": "bossa nova", "lyrics": "new words",
                                                  "strength": "0.85", "start_sec": "12", "duration": 30, "bpm": 120,
                                                  "key": "A minor", "seed": "7"})
        self.assertIsNone(err)
        self.assertEqual(req["task"], "cover")
        self.assertEqual(req["caption"], "bossa nova")
        self.assertEqual((req["strength"], req["start_sec"], req["duration"], req["seed"]), (0.85, 12.0, 30.0, 7))
        self.assertEqual(req["source"], {"session_id": SID, "job_id": None})
        self.assertNotIn("audio_bytes", req)

    def test_lyrics_only_cover_and_default_strength(self):
        err, req = sidecar.validate_job("cover", {"job_id": "cd" * 16, "lyrics": "[verse]\nla"})
        self.assertIsNone(err)
        self.assertNotIn("strength", req)  # the worker applies its default

    def test_invalid_covers(self):
        cases = [
            ({"session_id": SID, "prompt": "x", "strength": 1.5}, "strength must be between"),
            ({"session_id": SID, "prompt": "x", "strength": "loud"}, "strength must be a number"),
            ({"session_id": SID}, "caption"),
            ({"prompt": "x"}, "give session_id"),
            ({"session_id": SID, "audio_b64": "AAAA", "prompt": "x"}, "one audio source"),
            ({"session_id": "../etc", "prompt": "x"}, "bad session_id"),
            ({"session_id": SID, "prompt": "x", "start_sec": -1}, "start_sec"),
            ({"session_id": SID, "prompt": "x", "duration": 0}, "duration"),
        ]
        for body, msg in cases:
            err, _ = sidecar.validate_job("cover", body)
            self.assertIsNotNone(err, body)
            self.assertIn(msg, err, body)
        self.assertIn("unknown task", sidecar.validate_job("remix", {})[0])
        self.assertIn("stem_role", sidecar.validate_job("lego", {"session_id": SID})[0])
        self.assertIn("end_sec", sidecar.validate_job("repaint", {"session_id": SID, "start_sec": 5})[0])

    def test_multipart_and_raw_bodies(self):
        boundary = "XyZ"
        raw = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"prompt\"\r\n\r\nlo-fi\r\n"
               f"--{boundary}\r\nContent-Disposition: form-data; name=\"strength\"\r\n\r\n0.6\r\n"
               f"--{boundary}\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"a.wav\"\r\n"
               f"Content-Type: audio/wav\r\n\r\n").encode() + WAV + f"\r\n--{boundary}--\r\n".encode()
        body = sidecar.parse_job_body(f"multipart/form-data; boundary={boundary}", raw)
        self.assertEqual((body["prompt"], body["strength"], body["audio_bytes"]), ("lo-fi", "0.6", WAV))
        err, req = sidecar.validate_job("cover", body)
        self.assertIsNone(err)
        self.assertEqual(req["strength"], 0.6)

        body = sidecar.parse_job_body("audio/wav", WAV, "prompt=jazz&strength=0.9")
        self.assertEqual((body["prompt"], body["audio_bytes"]), ("jazz", WAV))
        self.assertEqual(sidecar.parse_job_body("application/json", b'{"prompt":"x"}'), {"prompt": "x"})
        with self.assertRaises(ValueError):
            sidecar.parse_job_body("application/json", b"[1]")

    def test_sniff_audio(self):
        self.assertTrue(sidecar.sniff_audio(WAV))
        for magic in (b"fLaC", b"OggS", b"ID3\x04", b"\xff\xfb\x90\x00", b"FORM\x00\x00\x00\x00AIFF"):
            self.assertTrue(sidecar.sniff_audio(magic + b"\x00" * 16), magic)
        self.assertFalse(sidecar.sniff_audio(b"<html>hello</html>"))

    def test_capabilities_without_workers(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"OVERTONE_ACESTEP_ROOT": d, "OVERTONE_DEMUCS_PYTHON": os.path.join(d, "nope"),
                   "OVERTONE_ACEMUSIC_URL": f"http://127.0.0.1:{free_port()}"}
            with mock.patch.object(sidecar, "CFG", sidecar.Config(env)):
                caps = sidecar.capabilities()
                status, out = sidecar.start_vibe_job("cover", {"session_id": SID, "prompt": "x"})
        self.assertEqual({k: caps[k] for k in ("acemusic", "stems", "lego", "repaint", "cover", "sheetsage2")},
                         dict.fromkeys(("acemusic", "stems", "lego", "repaint", "cover", "sheetsage2"), False))
        self.assertEqual(status, 503)
        self.assertIn("OVERTONE_ACESTEP_ROOT", out["error"])

    def test_cover_detected_and_job_runs(self):
        """A fake ACE-Step install: capabilities report cover, and a cover job runs the worker end to end."""
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "checkpoints" / "acestep-v15-xl-base").mkdir(parents=True)
            (root / "checkpoints" / "acestep-v15-xl-base" / "model.safetensors.index.json").write_text("{}")
            (root / "acestep").mkdir()
            fake_python = root / "python"
            # Stands in for the ACE-Step interpreter: writes the outputs the real worker would, from request.json.
            fake_python.write_text(f"#!{sys.executable}\n" + textwrap.dedent("""\
                import json, sys, pathlib
                job = pathlib.Path(sys.argv[2])
                req = json.loads((job / "request.json").read_text())
                assert sys.argv[1].endswith("acestep_worker.py")
                (job / "audio.ogg").write_bytes(b"OggS")
                (job / "audio.flac").write_bytes(b"fLaC")
                (job / "meta.json").write_text(json.dumps({"duration": 30.0, "offset_sec": req.get("start_sec", 0),
                                                            "model": req["model"], "task": req["task"]}))
                """))
            fake_python.chmod(0o755)
            env = {"OVERTONE_ACESTEP_ROOT": d, "OVERTONE_ACESTEP_PYTHON": str(fake_python),
                   "OVERTONE_JOBS_DIR": str(root / "jobs"), "OVERTONE_ACEMUSIC_URL": f"http://127.0.0.1:{free_port()}"}
            with mock.patch.object(sidecar, "CFG", sidecar.Config(env)):
                self.assertTrue(sidecar.capabilities()["cover"])
                status, view = sidecar.start_vibe_job("cover", {"audio_b64": "data:audio/wav;base64,"
                                                                + base64.b64encode(WAV).decode(),
                                                                "prompt": "synthwave", "start_sec": 4, "strength": 0.9,
                                                                "wait_sec": 30})
                self.assertEqual(status, 200, view)
                self.assertEqual((view["task"], view["status"], view["offset_sec"]), ("cover", "ready", 4.0))
                req = json.loads((root / "jobs" / view["id"] / "request.json").read_text())
                self.assertEqual((req["task"], req["caption"], req["strength"], req["src_file"]),
                                 ("cover", "synthwave", 0.9, "src.audio"))
                status, out = sidecar.start_vibe_job("cover", {"audio_b64": base64.b64encode(b"<html>").decode(),
                                                               "prompt": "x"})
                self.assertEqual(status, 400)
                self.assertEqual(len(list((root / "jobs").iterdir())), 1)  # the rejected upload left nothing behind


if __name__ == "__main__":
    unittest.main()
