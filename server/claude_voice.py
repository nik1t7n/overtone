"""Native Claude Code voice dictation bridge (stdlib Python, zero extra dependencies).

Runs one hidden `claude` CLI in a pseudo-terminal with voice mode enabled
(`--settings '{"voice":{"enabled":true,"mode":"hold","autoSubmit":false}}'`).
The account's sign-in and microphone capture stay inside `claude` itself; Overtone
never reads any credential file. Holding Space (sending ' ' every 35 ms) drives
Claude's own speech stream, and a small VT100 screen reads live interim and final
transcripts right off the prompt line. Nothing is ever submitted to the hidden CLI.
"""

import atexit
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import termios
import threading
import time


class VoiceError(RuntimeError):
    """Raised when native Claude voice dictation cannot start or complete."""


class VTScreen:
    """Minimal VT100/xterm screen sufficient to read Claude Code's prompt line."""

    def __init__(self, rows: int = 40, cols: int = 160):
        self.rows = rows
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.faint = [[False] * cols for _ in range(rows)]
        self.is_faint = False
        self.r = 0
        self.c = 0
        self.saved = (0, 0)
        self.pending = bytearray()

    def text(self) -> str:
        return "\n".join("".join(row) for row in self.grid)

    def prompt_text(self):
        """Return text inside the active prompt (skipping faint placeholder cells), or None."""
        start = None
        for y in range(self.rows - 1, -1, -1):
            ch0 = self.grid[y][0]
            ch1 = self.grid[y][1] if self.cols > 1 else ""
            if ch0 in ("\u276f", ">") and ch1 in (" ", "\u00a0"):
                start = y
                break
        if start is None:
            return None
        has_rule = any(self.grid[y][0] == "\u2500" for y in range(start + 1, self.rows))
        if not has_rule:
            return None
        parts = []
        y = start
        while y < self.rows and (y == start or self.grid[y][0] != "\u2500"):
            line_chars = [self.grid[y][x] for x in range(2, self.cols) if not self.faint[y][x]]
            parts.append("".join(line_chars).rstrip())
            y += 1
        return "\n".join(parts).replace("\u00a0", " ").strip("\r\n")

    def feed(self, raw: bytes) -> list[str]:
        data = bytes(self.pending) + raw
        self.pending.clear()
        replies: list[str] = []

        # Keep an incomplete trailing UTF-8 multibyte sequence for the next read.
        end = len(data)
        k = end - 1
        while k >= 0 and k >= end - 4:
            b = data[k]
            if (b & 0xC0) == 0x80:
                k -= 1
                continue
            need = 4 if b >= 0xF0 else 3 if b >= 0xE0 else 2 if b >= 0xC0 else 1
            if end - k < need:
                self.pending.extend(data[k:end])
                end = k
            break

        s = data[:end].decode("utf-8", errors="replace")
        i = 0
        n_s = len(s)
        while i < n_s:
            ch = s[i]
            if ch == "\x1b":
                if i + 1 >= n_s:
                    self.pending = bytearray(s[i:].encode("utf-8")) + self.pending
                    break
                nxt = s[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n_s and not (s[j].isalpha() or s[j] in "@`~"):
                        j += 1
                    if j >= n_s:
                        self.pending = bytearray(s[i:].encode("utf-8")) + self.pending
                        break
                    self._csi(s[i + 2 : j], s[j], replies)
                    i = j + 1
                    continue
                if nxt in "]P_^":
                    j = i + 2
                    while j < n_s and s[j] != "\x07" and not (s[j] == "\x1b" and j + 1 < n_s and s[j + 1] == "\\"):
                        j += 1
                    if j >= n_s:
                        self.pending = bytearray(s[i:].encode("utf-8")) + self.pending
                        break
                    i = j + 1 if s[j] == "\x07" else j + 2
                    continue
                if nxt == "7":
                    self.saved = (self.r, self.c)
                    i += 2
                    continue
                if nxt == "8":
                    self.r, self.c = self.saved
                    i += 2
                    continue
                if nxt in "()":
                    i += 3
                    continue
                i += 2
                continue

            if ch == "\r":
                self.c = 0
            elif ch == "\n":
                self._line_feed()
            elif ch == "\x08":
                self.c = max(0, self.c - 1)
            elif ch == "\t":
                self.c = min(self.cols - 1, (self.c // 8 + 1) * 8)
            else:
                if ord(ch) >= 32:
                    if self.c >= self.cols:
                        self.c = 0
                        self._line_feed()
                    self.grid[self.r][self.c] = ch
                    self.faint[self.r][self.c] = self.is_faint
                    self.c += 1
            i += 1
        return replies

    def _line_feed(self):
        if self.r == self.rows - 1:
            self.grid.pop(0)
            self.grid.append([" "] * self.cols)
            self.faint.pop(0)
            self.faint.append([False] * self.cols)
        else:
            self.r += 1

    def _csi(self, body: str, final: str, replies: list[str]):
        priv = bool(body) and body[0] in "?>=<"
        raw_nums = body[1:] if priv else body
        nums = []
        if raw_nums:
            for part in raw_nums.split(";"):
                try:
                    nums.append(int(part) if part else 0)
                except ValueError:
                    nums.append(0)
        n = max(1, nums[0] if nums else 1)

        if priv:
            if body in (">0", ">") and final == "q":
                replies.append("\x1bP>|xterm(388)\x1b\\")
            if body == "?" and final == "u":
                replies.append("\x1b[?0u")
            return

        if final == "A":
            self.r = max(0, self.r - n)
        elif final == "B":
            self.r = min(self.rows - 1, self.r + n)
        elif final == "C":
            self.c = min(self.cols - 1, self.c + n)
        elif final == "D":
            self.c = max(0, self.c - n)
        elif final == "E":
            self.r = min(self.rows - 1, self.r + n)
            self.c = 0
        elif final == "F":
            self.r = max(0, self.r - n)
            self.c = 0
        elif final in ("G", "`"):
            self.c = min(self.cols - 1, n - 1)
        elif final == "d":
            self.r = min(self.rows - 1, n - 1)
        elif final in ("H", "f"):
            self.r = min(self.rows - 1, max(0, (nums[0] if nums else 1) - 1))
            self.c = min(self.cols - 1, max(0, (nums[1] if len(nums) > 1 else 1) - 1))
        elif final == "K":
            m = nums[0] if nums else 0
            cc = min(self.c, self.cols)
            if m == 0:
                for k in range(cc, self.cols):
                    self.grid[self.r][k] = " "
                    self.faint[self.r][k] = False
            elif m == 1:
                for k in range(0, min(cc + 1, self.cols)):
                    self.grid[self.r][k] = " "
                    self.faint[self.r][k] = False
            else:
                self.grid[self.r] = [" "] * self.cols
                self.faint[self.r] = [False] * self.cols
        elif final == "J":
            m = nums[0] if nums else 0
            if m == 0:
                for k in range(min(self.c, self.cols), self.cols):
                    self.grid[self.r][k] = " "
                    self.faint[self.r][k] = False
                for y in range(self.r + 1, self.rows):
                    self.grid[y] = [" "] * self.cols
                    self.faint[y] = [False] * self.cols
            elif m == 1:
                for y in range(0, self.r):
                    self.grid[y] = [" "] * self.cols
                    self.faint[y] = [False] * self.cols
            else:
                self.grid = [[" "] * self.cols for _ in range(self.rows)]
                self.faint = [[False] * self.cols for _ in range(self.rows)]
        elif final == "m":
            ps = nums if nums else [0]
            k = 0
            while k < len(ps):
                code = ps[k]
                if code in (0, 22):
                    self.is_faint = False
                elif code == 2:
                    self.is_faint = True
                elif code in (38, 48, 58):
                    k += 2 if (k + 1 < len(ps) and ps[k + 1] == 5) else 4
                k += 1
        elif final == "c":
            replies.append("\x1b[?62;22c")
        elif final == "n" and nums and nums[0] == 6:
            replies.append(f"\x1b[{self.r + 1};{self.c + 1}R")
        elif final == "s":
            self.saved = (self.r, self.c)
        elif final == "u":
            self.r, self.c = self.saved


def find_claude_binary():
    home = os.path.expanduser("~")
    candidates = []
    found = shutil.which("claude")
    if found:
        candidates.append(found)
    candidates.extend([
        os.path.join(home, ".local", "bin", "claude"),
        os.path.join(home, ".claude", "local", "claude"),
        "/usr/local/bin/claude",
    ])
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def heard(prompt_text) -> str:
    # Strip Claude CLI's own inline Unicode VU-meter block chars (U+2581..U+2588) and leading/trailing whitespace.
    raw = prompt_text or ""
    cleaned = "".join(ch for ch in raw if not ("\u2581" <= ch <= "\u2588"))
    return cleaned.strip()


class ClaudeVoiceBridge:
    """Process manager for a warm hidden `claude` CLI voice PTY."""

    IDLE_SHUTDOWN_S = 600.0

    def __init__(self, cwd: str | None = None):
        self.default_cwd = cwd or os.getcwd()
        self._lock = threading.RLock()
        self._proc = None
        self._master_fd = -1
        self._screen = VTScreen(40, 160)
        self._reader_thread = None
        self._hold_stop = threading.Event()
        self._hold_thread = None
        self._idle_timer = None
        self._state = "idle"  # idle | warming | listening | finalizing
        self._started_at = 0.0
        self._last_text = ""

    def is_running(self) -> bool:
        with self._lock:
            return self._proc is not None and self._proc.poll() is None and self._master_fd >= 0

    def prompt_text(self):
        with self._lock:
            return self._screen.prompt_text()

    def status(self) -> dict:
        with self._lock:
            text = heard(self._screen.prompt_text()) if self.is_running() else self._last_text
            if self._state in ("listening", "finalizing") and text:
                self._last_text = text
            return {
                "available": find_claude_binary() is not None,
                "engine": "claude-cli" if find_claude_binary() else None,
                "state": self._state,
                "running": self.is_running(),
                "text": text if self._state in ("listening", "finalizing") else self._last_text,
                "elapsed": round(time.time() - self._started_at, 2) if self._state == "listening" and self._started_at else 0.0,
            }

    def _write_locked(self, data: str):
        if self._master_fd < 0:
            return
        try:
            os.write(self._master_fd, data.encode("utf-8"))
        except OSError:
            pass

    def _cancel_idle_locked(self):
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_locked(self):
        self._cancel_idle_locked()
        t = threading.Timer(self.IDLE_SHUTDOWN_S, self.stop_now)
        t.daemon = True
        t.start()
        self._idle_timer = t

    def _start_pty_locked(self, cwd: str):
        if self.is_running():
            return
        self._stop_locked()
        bin_path = find_claude_binary()
        if not bin_path:
            raise VoiceError("Claude CLI is not installed, so native Claude voice dictation is unavailable.")

        master_fd, slave_fd = pty.openpty()
        ws = struct.pack("HHHH", self._screen.rows, self._screen.cols, 0, 0)
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, ws)
        except OSError:
            pass

        settings = json.dumps({"voice": {"enabled": True, "mode": "hold", "autoSubmit": False}}, separators=(",", ":"))
        cmd = [bin_path, "--settings", settings, "--strict-mcp-config", "--disable-slash-commands"]
        env = dict(os.environ)
        env["TERM"] = "xterm-256color"
        env["COLUMNS"] = str(self._screen.cols)
        env["LINES"] = str(self._screen.rows)
        env.pop("CLAUDE_CODE_CHILD_SESSION", None)

        try:
            proc = subprocess.Popen(
                cmd,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=cwd,
                env=env,
                start_new_session=True,
                close_fds=True,
            )
        except OSError as e:
            os.close(master_fd)
            os.close(slave_fd)
            raise VoiceError(f"Failed to launch Claude voice process: {e}") from e
        os.close(slave_fd)

        self._proc = proc
        self._master_fd = master_fd
        self._screen = VTScreen(40, 160)
        th = threading.Thread(target=self._reader_loop, args=(master_fd,), daemon=True, name="claude-voice-pty")
        th.start()
        self._reader_thread = th

    def _reader_loop(self, fd: int):
        while True:
            try:
                rlist, _, _ = select.select([fd], [], [], 0.25)
            except (OSError, ValueError):
                break
            if not rlist:
                with self._lock:
                    if fd != self._master_fd or self._proc is None or self._proc.poll() is not None:
                        break
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            with self._lock:
                if fd != self._master_fd:
                    break
                replies = self._screen.feed(chunk)
                for rep in replies:
                    self._write_locked(rep)
        with self._lock:
            if fd == self._master_fd:
                self._stop_locked()

    def ensure_ready(self, cwd: str | None = None, timeout: float = 25.0):
        target_cwd = cwd or self.default_cwd
        with self._lock:
            self._cancel_idle_locked()
            if not self.is_running():
                self._state = "warming"
                self._start_pty_locked(target_cwd)
        deadline = time.time() + timeout
        last_down = 0.0
        yes_since = None
        trust_asked = None
        while time.time() < deadline:
            with self._lock:
                if not self.is_running():
                    self._state = "idle"
                    raise VoiceError("Claude voice process exited before becoming ready.")
                if self._screen.prompt_text() is not None:
                    return
                screen_text = self._screen.text()
            if "trust this folder" in screen_text:
                trust_asked = trust_asked or time.time()
                marked = next((ln for ln in screen_text.splitlines() if "\u276f" in ln), "")
                if "Yes" in marked:
                    yes_since = yes_since or time.time()
                    if time.time() - yes_since >= 0.3:
                        with self._lock:
                            self._write_locked("\r")
                        yes_since = None
                        time.sleep(0.5)
                        continue
                else:
                    yes_since = None
                    if time.time() - last_down > 0.4:
                        with self._lock:
                            self._write_locked("\x1b[B")
                        last_down = time.time()
                if time.time() - trust_asked > 8.0:
                    raise VoiceError("Claude Code has not trusted this folder yet. Run `claude` once here and try again.")
            time.sleep(0.08)
        with self._lock:
            if self._state == "warming":
                self._state = "idle"
        raise VoiceError("Timed out starting Claude voice dictation. Try again.")

    def warm_async(self, cwd: str | None = None):
        if not find_claude_binary() or self.is_running():
            return
        def _run():
            try:
                self.ensure_ready(cwd=cwd)
                with self._lock:
                    if self._state == "warming":
                        self._state = "idle"
                    self._schedule_idle_locked()
            except Exception:
                with self._lock:
                    if self._state == "warming":
                        self._state = "idle"
        threading.Thread(target=_run, daemon=True, name="claude-voice-warm").start()

    def _stop_hold_locked(self):
        self._hold_stop.set()
        self._hold_thread = None

    def start(self, cwd: str | None = None) -> dict:
        self.ensure_ready(cwd=cwd)
        with self._lock:
            self._stop_hold_locked()
            self._write_locked("\x15\x15\x15")
            self._last_text = ""
        time.sleep(0.08)
        with self._lock:
            self._hold_stop = threading.Event()
            stop_ev = self._hold_stop
            self._state = "listening"
            self._started_at = time.time()

            def _hold():
                while not stop_ev.is_set():
                    with self._lock:
                        if stop_ev.is_set() or self._master_fd < 0:
                            break
                        self._write_locked(" ")
                    stop_ev.wait(0.035)

            th = threading.Thread(target=_hold, daemon=True, name="claude-voice-hold")
            th.start()
            self._hold_thread = th
        return self.status()

    def stop(self) -> dict:
        with self._lock:
            self._stop_hold_locked()
            if self._state not in ("listening", "finalizing"):
                return {"ok": True, "text": self._last_text, "final": True, "state": "idle"}
            self._state = "finalizing"
            text = heard(self._screen.prompt_text()) or self._last_text

        stable_since = time.time()
        deadline = time.time() + 5.5
        while time.time() < deadline:
            time.sleep(0.08)
            cur = heard(self.prompt_text())
            if cur != text:
                text = cur
                stable_since = time.time()
                with self._lock:
                    self._last_text = text
            if time.time() - stable_since >= 0.85:
                break

        with self._lock:
            self._last_text = text
            self._write_locked("\x15\x15\x15")
            self._state = "idle"
            self._started_at = 0.0
            self._schedule_idle_locked()
        return {"ok": True, "text": text, "final": True, "state": "idle"}

    def cancel(self) -> dict:
        with self._lock:
            self._stop_hold_locked()
            self._write_locked("\x15\x15\x15")
            self._last_text = ""
            self._state = "idle"
            self._started_at = 0.0
            if self.is_running():
                self._schedule_idle_locked()
        return {"ok": True, "cancelled": True, "state": "idle"}

    def _stop_locked(self):
        self._cancel_idle_locked()
        self._stop_hold_locked()
        fd = self._master_fd
        self._master_fd = -1
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        proc = self._proc
        self._proc = None
        if proc is not None and proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except OSError:
                try:
                    proc.terminate()
                except OSError:
                    pass
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except OSError:
                    try:
                        proc.kill()
                    except OSError:
                        pass
        self._state = "idle"
        self._started_at = 0.0

    def stop_now(self):
        with self._lock:
            self._stop_locked()


_bridge = ClaudeVoiceBridge()
atexit.register(_bridge.stop_now)


def bridge() -> ClaudeVoiceBridge:
    return _bridge


def voice_info() -> dict:
    has_claude = find_claude_binary() is not None
    return {"available": has_claude, "engine": "claude-cli" if has_claude else None}
