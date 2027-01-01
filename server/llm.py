"""One streaming LLM adapter for the Overtone AI Producer, pure Python standard library.

Five providers, chosen by OVERTONE_LLM_PROVIDER or detected in this order when it is unset:
  anthropic   ANTHROPIC_API_KEY             POST {ANTHROPIC_BASE_URL}/v1/messages, SSE text_delta events
  openai      OPENAI_API_KEY or _BASE_URL   POST {OPENAI_BASE_URL}/chat/completions, SSE delta.content
                                            (OpenAI, OpenRouter, Ollama, LM Studio, vLLM, MLX; no key needed on localhost)
  gemini      GEMINI_API_KEY                POST .../models/{model}:streamGenerateContent?alt=sse
  claude-cli  `claude` in PATH              local Claude Code CLI, stream-json partial messages
  codex-cli   `codex` in PATH               local `codex exec`, stdout streamed as it arrives

stream_chat(system, user, cfg) yields text deltas and raises LLMError on any failure. cfg is an optional dict of
the same variable names that overrides the environment (handy for tests and for per-request settings).
"""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request

PROVIDERS = ("anthropic", "openai", "gemini", "claude-cli", "codex-cli")
DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-4-5",
    "openai": "gpt-4o",
    "gemini": "gemini-2.5-pro",
    "claude-cli": None,  # the CLI's own default model
    "codex-cli": None,
}
OPENAI_DEFAULT_BASE = "https://api.openai.com/v1"
ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com"
GEMINI_DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta"


class LLMError(RuntimeError):
    pass


def _get(cfg, key, default=None):
    if cfg and cfg.get(key) not in (None, ""):
        return cfg[key]
    v = os.environ.get(key)
    return v if v not in (None, "") else default


def _timeout(cfg):
    return float(_get(cfg, "OVERTONE_LLM_TIMEOUT", 420))


def _claude_bin(cfg):
    return _get(cfg, "OVERTONE_CLAUDE_BIN") or shutil.which("claude")


def _codex_bin(cfg):
    return _get(cfg, "OVERTONE_CODEX_BIN") or shutil.which("codex")


def _is_local_url(url):
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or host.endswith(".local")


def available_providers(cfg=None):
    """Providers whose credentials or binaries are present, in detection order."""
    out = []
    if _get(cfg, "ANTHROPIC_API_KEY"):
        out.append("anthropic")
    if _get(cfg, "OPENAI_API_KEY") or _get(cfg, "OPENAI_BASE_URL"):
        out.append("openai")
    if _get(cfg, "GEMINI_API_KEY"):
        out.append("gemini")
    if _claude_bin(cfg):
        out.append("claude-cli")
    if _codex_bin(cfg):
        out.append("codex-cli")
    return out


def detect_provider(cfg=None):
    """The configured provider, else the first available one, else None."""
    explicit = (_get(cfg, "OVERTONE_LLM_PROVIDER") or "").strip().lower()
    if explicit:
        return explicit
    avail = available_providers(cfg)
    return avail[0] if avail else None


def _model(provider, cfg):
    return _get(cfg, "OVERTONE_LLM_MODEL") or DEFAULT_MODELS.get(provider)


def provider_info(cfg=None):
    provider = detect_provider(cfg)
    avail = available_providers(cfg)
    ready = provider in PROVIDERS and provider in avail
    if provider == "openai" and ready:
        base = _get(cfg, "OPENAI_BASE_URL", OPENAI_DEFAULT_BASE)
        ready = bool(_get(cfg, "OPENAI_API_KEY")) or _is_local_url(base) or base != OPENAI_DEFAULT_BASE
    info = {"provider": provider, "model": _model(provider, cfg) if provider else None, "ready": ready,
            "available": avail}
    if _get(None, "OVERTONE_LLM_MODEL"):
        info["modelLocked"] = True
    return info


def producer_config(req):
    """Accept only a model choice for the current provider, never client credentials or URLs."""
    choice = req.get("producerModel")
    if choice is None:
        return None
    info = provider_info()
    if not isinstance(choice, dict) or not info["ready"] or choice.get("provider") != info["provider"]:
        raise ValueError("Producer provider changed. Reload to choose a model.")
    if info.get("modelLocked"):
        raise ValueError("The server now sets the Producer model. Reload to continue.")
    model = choice.get("model")
    if (not isinstance(model, str) or not model.strip() or model.strip().startswith("-")
            or any(ord(c) < 32 for c in model)):
        raise ValueError("Invalid Producer model")
    return {"OVERTONE_LLM_MODEL": model.strip()}


def openai_models():
    """List only on request. Never send a configured key on to a redirect target."""
    info = provider_info()
    if info["provider"] != "openai" or not info["ready"] or info.get("modelLocked"):
        return []
    base = _get(None, "OPENAI_BASE_URL", OPENAI_DEFAULT_BASE).rstrip("/")
    request = urllib.request.Request(base + "/models", headers={"Accept": "application/json"})
    key = _get(None, "OPENAI_API_KEY")
    if key:
        request.add_unredirected_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            payload = json.load(response)
    except (OSError, ValueError) as exc:
        raise LLMError("Model list unavailable. Enter a model ID instead.") from exc
    rows = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return []
    return sorted({row["id"] for row in rows if isinstance(row, dict)
                   and isinstance(row.get("id"), str) and row["id"].strip()})


# ---------------------------------------------------------------- stream parsers (pure, unit tested)
def iter_sse(lines):
    """(event, data) pairs from SSE lines (str or bytes). Multi-line data joins with newlines."""
    event, data = None, []
    for line in lines:
        if isinstance(line, bytes):
            line = line.decode("utf-8", "replace")
        line = line.rstrip("\r\n")
        if not line:
            if data:
                yield event, "\n".join(data)
            event, data = None, []
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if field == "event":
            event = value
        elif field == "data":
            data.append(value)
    if data:
        yield event, "\n".join(data)


def _loads(data):
    try:
        return json.loads(data)
    except ValueError:
        return None


def _error_text(err):
    if isinstance(err, dict):
        return str(err.get("message") or err.get("type") or err)
    return str(err)


def parse_anthropic_sse(lines):
    for event, data in iter_sse(lines):
        d = _loads(data)
        if not isinstance(d, dict):
            continue
        kind = d.get("type") or event
        if kind == "content_block_delta":
            delta = d.get("delta") or {}
            if delta.get("type") == "text_delta" and delta.get("text"):
                yield delta["text"]
        elif kind == "error":
            raise LLMError(_error_text(d.get("error")))
        elif kind == "message_stop":
            return


def parse_openai_sse(lines):
    for _, data in iter_sse(lines):
        if data.strip() == "[DONE]":
            return
        d = _loads(data)
        if not isinstance(d, dict):
            continue
        if d.get("error"):
            raise LLMError(_error_text(d["error"]))
        for choice in d.get("choices") or []:
            text = (choice.get("delta") or {}).get("content")
            if text:
                yield text


def parse_gemini_sse(lines):
    for _, data in iter_sse(lines):
        d = _loads(data)
        if not isinstance(d, dict):
            continue
        if d.get("error"):
            raise LLMError(_error_text(d["error"]))
        cands = d.get("candidates") or []
        if not cands:
            continue
        for part in (cands[0].get("content") or {}).get("parts") or []:
            if part.get("text") and not part.get("thought"):
                yield part["text"]


def parse_claude_stream_json(lines):
    """Text deltas from `claude -p --output-format stream-json --include-partial-messages`."""
    streamed = False
    for line in lines:
        d = _loads(line)
        if not isinstance(d, dict):
            continue
        kind = d.get("type")
        if kind == "stream_event":
            ev = d.get("event") or {}
            delta = ev.get("delta") or {}
            if ev.get("type") == "content_block_delta" and delta.get("type") == "text_delta" and delta.get("text"):
                streamed = True
                yield delta["text"]
        elif kind == "result":
            if d.get("is_error"):
                raise LLMError(str(d.get("result") or "claude reported an error"))
            if not streamed and d.get("result"):  # a CLI without partial messages: the whole reply at once
                yield str(d["result"])
            return


# ---------------------------------------------------------------- HTTP providers
def _post_stream(url, headers, body, cfg):
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "text/event-stream",
                                          **headers})
    try:
        return urllib.request.urlopen(req, timeout=_timeout(cfg))
    except urllib.error.HTTPError as e:
        detail = e.read()[:600].decode("utf-8", "replace")
        d = _loads(detail)
        if isinstance(d, dict) and d.get("error"):
            detail = _error_text(d["error"])
        raise LLMError(f"HTTP {e.code}: {detail.strip() or e.reason}") from None
    except urllib.error.URLError as e:
        raise LLMError(f"could not reach the LLM endpoint: {e.reason}") from None


def _stream_anthropic(system, user, cfg):
    base = _get(cfg, "ANTHROPIC_BASE_URL", ANTHROPIC_DEFAULT_BASE).rstrip("/")
    key = _get(cfg, "ANTHROPIC_API_KEY")
    if not key:
        raise LLMError("ANTHROPIC_API_KEY is not set")
    body = {"model": _model("anthropic", cfg), "max_tokens": int(_get(cfg, "OVERTONE_LLM_MAX_TOKENS", 8192)),
            "system": system, "messages": [{"role": "user", "content": user}], "stream": True}
    headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
    with _post_stream(base + "/v1/messages", headers, body, cfg) as resp:
        yield from parse_anthropic_sse(resp)


def _stream_openai(system, user, cfg):
    base = _get(cfg, "OPENAI_BASE_URL", OPENAI_DEFAULT_BASE).rstrip("/")
    key = _get(cfg, "OPENAI_API_KEY")
    if not key and base == OPENAI_DEFAULT_BASE:
        raise LLMError("OPENAI_API_KEY is not set")
    body = {"model": _model("openai", cfg), "stream": True,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    with _post_stream(base + "/chat/completions", headers, body, cfg) as resp:
        yield from parse_openai_sse(resp)


def _stream_gemini(system, user, cfg):
    base = _get(cfg, "GEMINI_BASE_URL", GEMINI_DEFAULT_BASE).rstrip("/")
    key = _get(cfg, "GEMINI_API_KEY")
    if not key:
        raise LLMError("GEMINI_API_KEY is not set")
    model = urllib.parse.quote(_model("gemini", cfg), safe="")
    body = {"systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}]}
    # The key travels in the x-goog-api-key header (same API as ?key=) so it never lands in a URL or a log line.
    url = f"{base}/models/{model}:streamGenerateContent?alt=sse"
    with _post_stream(url, {"x-goog-api-key": key}, body, cfg) as resp:
        yield from parse_gemini_sse(resp)


# ---------------------------------------------------------------- CLI providers
def _cli_env():
    # A server started from inside Claude Code must not hand its session variables to a child CLI.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDECODE", "CLAUDE_CODE_", "CLAUDE_AGENT_"))}
    env.setdefault("HOME", os.path.expanduser("~"))
    return env


def _workdir():
    d = os.path.join(tempfile.gettempdir(), "overtone-llm")  # neutral cwd: no project instructions or settings
    os.makedirs(d, exist_ok=True)
    return d


def _run_cli(cmd, stdin_text, cfg, parse):
    proc = subprocess.Popen(cmd, cwd=_workdir(), env=_cli_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)
    killer = threading.Timer(_timeout(cfg), proc.kill)
    killer.daemon = True
    killer.start()
    err_chunks = []
    drain = threading.Thread(target=lambda: err_chunks.append(proc.stderr.read()), daemon=True)
    drain.start()
    try:
        proc.stdin.write(stdin_text.encode("utf-8"))
        proc.stdin.close()
        yield from parse(proc.stdout)
        rc = proc.wait(timeout=30)
        drain.join(timeout=5)
        if rc != 0:
            err = b"".join(c for c in err_chunks if c).decode("utf-8", "replace").strip()[-400:]
            raise LLMError(f"{os.path.basename(cmd[0])} exited {rc}: {err or 'no output'}")
    finally:
        killer.cancel()
        if proc.poll() is None:
            proc.kill()


def _stream_claude_cli(system, user, cfg):
    binary = _claude_bin(cfg)
    if not binary:
        raise LLMError("the claude CLI is not installed")
    cmd = [binary, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
           "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
           "--disable-slash-commands", "--setting-sources", "project", "--system-prompt", system]
    model = _model("claude-cli", cfg)
    if model:
        cmd += ["--model", model]
    effort = _get(cfg, "OVERTONE_LLM_EFFORT")
    if effort:
        cmd += ["--effort", effort]
    yield from _run_cli(cmd, user, cfg, lambda out: parse_claude_stream_json(iter(out.readline, b"")))


def _chunks(stream):
    fd = stream.fileno()
    while True:
        chunk = os.read(fd, 4096)
        if not chunk:
            return
        yield chunk


def _decode_chunks(chunks):
    import codecs
    dec = codecs.getincrementaldecoder("utf-8")("replace")
    for c in chunks:
        text = dec.decode(c)
        if text:
            yield text
    tail = dec.decode(b"", final=True)
    if tail:
        yield tail


def codex_prompt(system, user):
    """codex exec has no system prompt flag, so both go on stdin in clearly separated blocks."""
    return (f"<instructions>\n{system}\n</instructions>\n\n{user}\n\n"
            "Answer with the reply text only. Do not run commands or edit files.")


def _stream_codex_cli(system, user, cfg):
    binary = _codex_bin(cfg)
    if not binary:
        raise LLMError("the codex CLI is not installed")
    cmd = [binary, "exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--color", "never"]
    model = _model("codex-cli", cfg)
    if model:
        cmd += ["--model", model]
    cmd.append("-")
    yield from _run_cli(cmd, codex_prompt(system, user), cfg, lambda out: _decode_chunks(_chunks(out)))


_STREAMERS = {
    "anthropic": _stream_anthropic,
    "openai": _stream_openai,
    "gemini": _stream_gemini,
    "claude-cli": _stream_claude_cli,
    "codex-cli": _stream_codex_cli,
}


def stream_chat(system_prompt, user_prompt, cfg=None):
    """Yield text deltas of one reply from the configured provider."""
    provider = detect_provider(cfg)
    if not provider:
        raise LLMError("no LLM configured: set ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENAI_BASE_URL or GEMINI_API_KEY, "
                       "or install the claude or codex CLI")
    fn = _STREAMERS.get(provider)
    if not fn:
        raise LLMError(f"unknown OVERTONE_LLM_PROVIDER {provider!r}; use one of {', '.join(PROVIDERS)}")
    yield from fn(system_prompt, user_prompt, cfg)
