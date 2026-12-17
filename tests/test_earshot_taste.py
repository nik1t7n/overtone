"""Comprehensive unittest suite for server/earshot_ears.py and server/taste.py."""
import http.server
import json
import math
import os
import struct
import tempfile
import threading
import time
import unittest
from unittest import mock

from server import earshot_ears, taste


# ---------------------------------------------------------------- Synthetic WAV builders
def _pack_wav(left, right=None, sr=44100, fmt="pcm16"):
    """Build valid RIFF/WAVE bytes in PCM 16-bit, PCM 24-bit, or IEEE float32."""
    channels = 1 if right is None else 2
    n = len(left)
    if channels == 1:
        interleaved = list(left)
    else:
        interleaved = []
        for l_val, r_val in zip(left, right):
            interleaved.append(l_val)
            interleaved.append(r_val)

    if fmt == "pcm16":
        audio_fmt = 1
        bps = 16
        ints = [max(-32768, min(32767, int(round(s * 32767.0)))) for s in interleaved]
        data = struct.pack(f"<{len(ints)}h", *ints)
    elif fmt == "pcm24":
        audio_fmt = 1
        bps = 24
        buf = bytearray(len(interleaved) * 3)
        for i, s in enumerate(interleaved):
            val = max(-8388608, min(8388607, int(round(s * 8388607.0))))
            if val < 0:
                val += 0x1000000
            j = i * 3
            buf[j] = val & 0xFF
            buf[j + 1] = (val >> 8) & 0xFF
            buf[j + 2] = (val >> 16) & 0xFF
        data = bytes(buf)
    elif fmt == "float32":
        audio_fmt = 3
        bps = 32
        data = struct.pack(f"<{len(interleaved)}f", *interleaved)
    else:
        raise ValueError(f"unknown fmt {fmt}")

    block_align = channels * (bps // 8)
    byte_rate = sr * block_align
    fmt_chunk = struct.pack("<4sIHHIIHH", b"fmt ", 16, audio_fmt, channels, sr, byte_rate, block_align, bps)
    data_chunk = struct.pack("<4sI", b"data", len(data)) + data
    riff_size = 4 + len(fmt_chunk) + len(data_chunk)
    return struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE") + fmt_chunk + data_chunk


def _fade_envelope(i, n, fade_in=441, fade_out=2205):
    env = 1.0
    if fade_in > 0 and i < fade_in:
        env *= i / float(fade_in)
    if fade_out > 0 and i >= n - fade_out:
        env *= max(0.0, (n - 1 - i) / float(fade_out))
    return env


def _make_clean_chord_mix(duration_s=1.2, sr=44100, fmt="pcm16"):
    """Balanced stereo chord + bass + gentle shimmer with natural dynamic swell and clean fade-out."""
    n = int(sr * duration_s)
    left = [0.0] * n
    right = [0.0] * n
    two_pi = 2.0 * math.pi
    for i in range(n):
        t = i / float(sr)
        # Gentle musical swell so dynamic range is realistic.
        swell = 0.45 + 0.55 * (0.5 - 0.5 * math.cos(two_pi * 1.0 * t))
        env = _fade_envelope(i, n, fade_in=int(sr * 0.02), fade_out=int(sr * 0.08)) * swell
        sub = 0.14 * math.sin(two_pi * 65.4 * t)
        bass = 0.22 * math.sin(two_pi * 130.8 * t)
        # Stereo triad spread with slight phase/detune differences for healthy stereo width.
        c4_l = 0.20 * math.sin(two_pi * 440.0 * t)
        e4_l = 0.18 * math.sin(two_pi * 554.37 * t + 0.3)
        g4_r = 0.20 * math.sin(two_pi * 659.25 * t + 1.1)
        b4_r = 0.16 * math.sin(two_pi * 880.0 * t + 0.5)
        pres = 0.07 * math.sin(two_pi * 2600.0 * t)
        air = 0.04 * math.sin(two_pi * 8200.0 * t)
        left[i] = env * (sub + bass + c4_l + e4_l + 0.35 * g4_r + pres + air)
        right[i] = env * (sub + bass + 0.35 * c4_l + g4_r + b4_r + pres + air)
    return _pack_wav(left, right, sr=sr, fmt=fmt)


def _make_sine_wav(freq=440.0, amp=0.4, duration_s=0.8, sr=44100, dc=0.0, fade_out=True,
                   stereo=False, fmt="pcm16", clip_gain=1.0):
    n = int(sr * duration_s)
    two_pi = 2.0 * math.pi
    fo = int(sr * 0.06) if fade_out else 0
    sig = []
    for i in range(n):
        t = i / float(sr)
        env = _fade_envelope(i, n, fade_in=int(sr * 0.01), fade_out=fo)
        val = (amp * math.sin(two_pi * freq * t) * env) * clip_gain + dc
        if fmt != "float32":
            val = max(-1.0, min(1.0, val))
        sig.append(val)
    return _pack_wav(sig, sig if stereo else None, sr=sr, fmt=fmt)


# ---------------------------------------------------------------- Tier-0 Acoustic Tests
class EarshotEarsTest(unittest.TestCase):
    def test_clean_chord_mix_is_clean_and_fast(self):
        wav = _make_clean_chord_mix(duration_s=1.2, sr=44100, fmt="pcm16")
        t0 = time.perf_counter()
        res = earshot_ears.analyze_wav(wav)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        self.assertLess(elapsed_ms, 200.0, f"Tier-0 took {elapsed_ms:.1f}ms (budget <200ms)")
        self.assertAlmostEqual(res["duration_s"], 1.2, places=2)
        self.assertEqual(res["sample_rate"], 44100)
        self.assertEqual(res["channels"], 2)
        self.assertEqual(res["clipped_samples"], 0)
        self.assertAlmostEqual(res["dc_offset"], 0.0, places=2)
        self.assertFalse(res["tail_cut"])
        self.assertEqual(res["clicks_detected"], 0)
        self.assertGreater(res["stereo_width"], 0.15)
        self.assertGreater(res["phase_correlation"], 0.2)
        self.assertGreater(res["dynamic_range_db"], 5.0)
        self.assertEqual(res["flags"], [], f"Unexpected flags on clean mix: {res['flags']}")
        self.assertNotIn("\u2014", res["summary"])

        tb = res["tonal_balance"]
        self.assertEqual(set(tb.keys()), {"sub_20_80", "low_80_350", "mid_350_2k", "presence_2k_6k", "air_6k_20k"})
        self.assertAlmostEqual(sum(tb.values()), 100.0, delta=0.5)

    def test_clipped_signal_detected(self):
        wav = _make_sine_wav(freq=440.0, amp=0.8, duration_s=0.6, clip_gain=2.5, stereo=True)
        res = earshot_ears.analyze_wav(wav)
        self.assertIn("clipping", res["flags"])
        self.assertGreater(res["clipped_samples"], 100)
        self.assertGreaterEqual(res["peak_db"], -0.1)

    def test_dc_offset_detected(self):
        wav = _make_sine_wav(freq=440.0, amp=0.35, duration_s=0.6, dc=0.18, stereo=True)
        res = earshot_ears.analyze_wav(wav)
        self.assertIn("dc_offset", res["flags"])
        self.assertAlmostEqual(res["dc_offset"], 0.18, delta=0.015)

    def test_muddy_220hz_boom_detected(self):
        sr = 44100
        n = int(sr * 0.8)
        two_pi = 2.0 * math.pi
        sig = [
            _fade_envelope(i, n, 441, 2205) * (0.55 * math.sin(two_pi * 220.0 * i / sr) + 0.12 * math.sin(two_pi * 880.0 * i / sr))
            for i in range(n)
        ]
        wav = _pack_wav(sig, sig, sr=sr)
        res = earshot_ears.analyze_wav(wav)
        self.assertIn("muddy_low_mids", res["flags"])
        self.assertGreater(res["tonal_balance"]["low_80_350"], 70.0)
        self.assertAlmostEqual(sum(res["tonal_balance"].values()), 100.0, delta=0.5)

    def test_harsh_4khz_screech_detected(self):
        sr = 44100
        n = int(sr * 0.8)
        two_pi = 2.0 * math.pi
        sig = [
            _fade_envelope(i, n, 441, 2205) * (0.45 * math.sin(two_pi * 4000.0 * i / sr) + 0.10 * math.sin(two_pi * 600.0 * i / sr))
            for i in range(n)
        ]
        wav = _pack_wav(sig, sig, sr=sr)
        res = earshot_ears.analyze_wav(wav)
        self.assertIn("harsh_presence", res["flags"])
        self.assertIn("thin_low_end", res["flags"])
        self.assertGreater(res["tonal_balance"]["presence_2k_6k"], 70.0)
        # Stationary 4kHz sine must NOT cause false-positive click detections.
        self.assertEqual(res["clicks_detected"], 0)

    def test_mono_vs_wide_stereo_and_phase_cancellation(self):
        sr = 44100
        n = int(sr * 0.6)
        two_pi = 2.0 * math.pi
        l_mono = [_fade_envelope(i, n) * 0.4 * math.sin(two_pi * 440.0 * i / sr) for i in range(n)]
        mono_wav = _pack_wav(l_mono, None, sr=sr)
        dual_mono_wav = _pack_wav(l_mono, l_mono, sr=sr)

        # Wide stereo: orthogonal frequencies/phases in L and R.
        l_wide = [_fade_envelope(i, n) * 0.35 * math.sin(two_pi * 330.0 * i / sr) for i in range(n)]
        r_wide = [_fade_envelope(i, n) * 0.35 * math.sin(two_pi * 523.25 * i / sr + 1.2) for i in range(n)]
        wide_wav = _pack_wav(l_wide, r_wide, sr=sr)

        # Phase-inverted stereo: R = -L.
        r_inv = [-v for v in l_mono]
        inv_wav = _pack_wav(l_mono, r_inv, sr=sr)

        res_mono = earshot_ears.analyze_wav(mono_wav)
        res_dual = earshot_ears.analyze_wav(dual_mono_wav)
        res_wide = earshot_ears.analyze_wav(wide_wav)
        res_inv = earshot_ears.analyze_wav(inv_wav)

        self.assertEqual(res_mono["stereo_width"], 0.0)
        self.assertEqual(res_mono["phase_correlation"], 1.0)
        self.assertIn("narrow_mono", res_mono["flags"])

        self.assertLess(res_dual["stereo_width"], 0.02)
        self.assertGreater(res_dual["phase_correlation"], 0.99)
        self.assertIn("narrow_mono", res_dual["flags"])

        self.assertGreater(res_wide["stereo_width"], 0.7)
        self.assertNotIn("narrow_mono", res_wide["flags"])
        self.assertNotIn("phase_issues", res_wide["flags"])

        self.assertLess(res_inv["phase_correlation"], -0.95)
        self.assertIn("phase_issues", res_inv["flags"])

    def test_abrupt_cut_tail_vs_clean_fade(self):
        cut_wav = _make_sine_wav(freq=440.0, amp=0.45, duration_s=0.6, fade_out=False)
        faded_wav = _make_sine_wav(freq=440.0, amp=0.45, duration_s=0.6, fade_out=True)

        res_cut = earshot_ears.analyze_wav(cut_wav)
        res_faded = earshot_ears.analyze_wav(faded_wav)

        self.assertTrue(res_cut["tail_cut"])
        self.assertIn("cut_tail", res_cut["flags"])
        self.assertFalse(res_faded["tail_cut"])
        self.assertNotIn("cut_tail", res_faded["flags"])

    def test_clicks_detected_on_discontinuities(self):
        sr = 44100
        n = int(sr * 0.8)
        two_pi = 2.0 * math.pi
        sig = [_fade_envelope(i, n) * 0.25 * math.sin(two_pi * 300.0 * i / sr) for i in range(n)]
        # Inject 3 sharp single-sample glitches well spaced apart.
        for idx in (8000, 16000, 24000):
            sig[idx] = max(-1.0, min(1.0, sig[idx] + 0.65))
        wav = _pack_wav(sig, None, sr=sr)
        res = earshot_ears.analyze_wav(wav)
        self.assertGreaterEqual(res["clicks_detected"], 3)
        self.assertIn("clicks", res["flags"])

    def test_over_compressed_and_too_quiet_flags(self):
        sr = 44100
        n = int(sr * 0.8)
        two_pi = 2.0 * math.pi
        # Brickwall square-like loud wave -> crest factor ~0.5 dB, LUFS > -3 dB.
        squashed = [_fade_envelope(i, n, 200, 1500) * (0.85 if math.sin(two_pi * 220.0 * i / sr) >= 0 else -0.85) for i in range(n)]
        res_sq = earshot_ears.analyze_wav(_pack_wav(squashed, squashed, sr=sr))
        self.assertIn("over_compressed", res_sq["flags"])
        self.assertLess(res_sq["dynamic_range_db"], 3.0)

        quiet_wav = _make_sine_wav(freq=440.0, amp=0.015, duration_s=0.8)
        res_q = earshot_ears.analyze_wav(quiet_wav)
        self.assertIn("too_quiet", res_q["flags"])
        self.assertLess(res_q["lufs_est"], -26.0)

    def test_ieee_float32_and_pcm24_wav_parsing(self):
        wav_f32 = _make_clean_chord_mix(duration_s=0.8, sr=48000, fmt="float32")
        res_f32 = earshot_ears.analyze_wav(wav_f32)
        self.assertEqual(res_f32["sample_rate"], 48000)
        self.assertEqual(res_f32["channels"], 2)
        self.assertEqual(res_f32["flags"], [])

        # Float32 overshoot (> 1.0) must be preserved and flagged as clipping.
        wav_hot_f32 = _make_sine_wav(freq=440.0, amp=0.8, duration_s=0.5, clip_gain=1.8, fmt="float32")
        res_hot = earshot_ears.analyze_wav(wav_hot_f32)
        self.assertIn("clipping", res_hot["flags"])
        self.assertGreater(res_hot["peak_db"], 1.0)

        wav_24 = _make_clean_chord_mix(duration_s=0.8, sr=44100, fmt="pcm24")
        res_24 = earshot_ears.analyze_wav(wav_24)
        self.assertEqual(res_24["sample_rate"], 44100)
        self.assertEqual(res_24["flags"], [])

    def test_invalid_wav_raises_value_error(self):
        with self.assertRaises(ValueError):
            earshot_ears.analyze_wav(b"not a wav file")


# ---------------------------------------------------------------- Tiered listen_audio Tests
class ListenAudioTest(unittest.TestCase):
    def test_tier0_listen_audio_acoustic_only_and_summary(self):
        wav = _make_clean_chord_mix(duration_s=0.8)
        with mock.patch.object(earshot_ears, "detect_earshot_cli", return_value=None):
            t0 = time.perf_counter()
            out = earshot_ears.listen_audio(wav, prompt="warm stereo neo-soul chords")
            dt_ms = (time.perf_counter() - t0) * 1000.0

        self.assertLess(dt_ms, 200.0)
        self.assertEqual(out["tier"], "acoustic-only")
        self.assertIsNone(out["semantic"])
        self.assertIsInstance(out["acoustic"], dict)
        self.assertIn("Acoustic Ears", out["prompt_summary"])
        self.assertIn("LUFS", out["prompt_summary"])
        self.assertNotIn("\u2014", out["prompt_summary"])

    def test_unreachable_sidecar_gracefully_falls_back(self):
        wav = _make_clean_chord_mix(duration_s=0.5)
        with mock.patch.object(earshot_ears, "detect_earshot_cli", return_value=None):
            out = earshot_ears.listen_audio(wav, prompt="check mix", sidecar_url="http://localhost:1")
        self.assertEqual(out["tier"], "acoustic-only")
        self.assertIsNone(out["semantic"])
        self.assertIn("acoustic", out)

    def test_earshot_cli_tier_enrichment(self):
        wav = _make_clean_chord_mix(duration_s=0.5)
        fake_cli_result = {
            "describe": "Warm mellow electric chord texture with soft stereo movement.",
            "match": {"score": 0.88, "verdict": "strong match"},
        }
        with mock.patch.object(earshot_ears, "detect_earshot_cli", return_value="/usr/bin/earshot"), \
             mock.patch.object(earshot_ears, "listen_with_earshot_cli", return_value=fake_cli_result):
            out = earshot_ears.listen_audio(wav, prompt="warm electric chords")

        self.assertEqual(out["tier"], "earshot-cli")
        self.assertEqual(out["semantic"], fake_cli_result)
        self.assertIn("Semantic listen:", out["prompt_summary"])
        self.assertIn("Prompt match:", out["prompt_summary"])

    def test_sidecar_multimodal_listen_tier(self):
        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                resp = {
                    "ok": True,
                    "tier": "music-flamingo",
                    "description": f"Lush stereo keys matching prompt: {body.get('prompt')}",
                }
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, _fmt, *_args):
                return

        srv = http.server.ThreadingHTTPServer(("localhost", 0), _Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            wav = _make_clean_chord_mix(duration_s=0.5)
            out = earshot_ears.listen_audio(
                wav,
                prompt="lush stereo keys",
                sidecar_url=f"http://localhost:{port}",
            )
        finally:
            srv.shutdown()
            srv.server_close()

        self.assertEqual(out["tier"], "music-flamingo")
        self.assertIn("Lush stereo keys", out["semantic"]["description"])
        self.assertIn("tier=music-flamingo", out["prompt_summary"])


# ---------------------------------------------------------------- Taste Memory Tests
class TasteMemoryTest(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.taste_path = os.path.join(self._tmpdir.name, "taste.json")

    def tearDown(self):
        self._tmpdir.cleanup()

    def test_empty_load_and_empty_format_block(self):
        t = taste.load_taste(path=self.taste_path)
        for key in (
            "kept_patterns",
            "discarded_patterns",
            "preferred_instruments",
            "avoided_instruments",
            "preferred_fx",
            "pinned_references",
            "notes",
            "stats",
        ):
            self.assertIn(key, t)
        self.assertEqual(taste.format_taste_block(t), "")
        self.assertEqual(taste.format_taste_block({}), "")

    def test_keep_discard_learning_and_score_reversal(self):
        taste.record_signal(
            "keep",
            {
                "instruments": ["rhodes", "upright_bass"],
                "fx": ["tape_sat", "spring_reverb"],
                "vibe": "warm neo-soul",
                "pattern": "syncopated rhodes 9th chords",
            },
            path=self.taste_path,
        )
        taste.record_signal(
            "keep",
            {
                "instrument": "rhodes",
                "fx": {"chorus": 0.4, "tape_sat": 0.7},
                "mood": "warm neo-soul",
                "pattern": "late-night rhodes voicings",
            },
            path=self.taste_path,
        )
        t = taste.record_signal(
            "discard",
            {
                "instruments": ["supersaw_lead"],
                "fx": ["bitcrush"],
                "pattern": "harsh edm drop",
            },
            path=self.taste_path,
        )

        self.assertEqual(t["preferred_instruments"][0], "rhodes")
        self.assertIn("upright_bass", t["preferred_instruments"])
        self.assertIn("supersaw_lead", t["avoided_instruments"])
        self.assertEqual(t["preferred_fx"][0], "tape_sat")
        self.assertIn("syncopated rhodes 9th chords", t["kept_patterns"])
        self.assertIn("harsh edm drop", t["discarded_patterns"])
        self.assertEqual(t["stats"]["keeps"], 2)
        self.assertEqual(t["stats"]["discards"], 1)

        # Keeping a previously discarded instrument twice flips it from avoided to preferred.
        taste.record_signal("keep", {"instrument": "supersaw_lead"}, path=self.taste_path)
        t2 = taste.record_signal("keep", {"instrument": "supersaw_lead"}, path=self.taste_path)
        self.assertNotIn("supersaw_lead", t2["avoided_instruments"])
        self.assertIn("supersaw_lead", t2["preferred_instruments"])

    def test_note_and_validation_errors(self):
        t = taste.record_signal("note", {"note": "Prefer dry tight kick drums - no boomy 808 tails"}, path=self.taste_path)
        self.assertEqual(t["stats"]["notes"], 1)
        self.assertEqual(len(t["notes"]), 1)

        with self.assertRaises(ValueError):
            taste.record_signal("love", {"instrument": "piano"}, path=self.taste_path)

    def test_bounded_history_and_atomic_persistence(self):
        for i in range(55):
            taste.record_signal(
                "keep" if i % 2 == 0 else "discard",
                {"instrument": f"inst_{i % 6}", "pattern": f"pattern_{i}"},
                path=self.taste_path,
            )

        reloaded = taste.load_taste(path=self.taste_path)
        self.assertEqual(len(reloaded["history"]), 40)
        self.assertLessEqual(len(reloaded["kept_patterns"]), taste.MAX_PATTERNS)
        self.assertLessEqual(len(reloaded["discarded_patterns"]), taste.MAX_PATTERNS)
        self.assertEqual(reloaded["stats"]["keeps"] + reloaded["stats"]["discards"], 55)

        # Ensure atomic writes leave no stray temporary files behind.
        files = os.listdir(self._tmpdir.name)
        self.assertEqual(files, ["taste.json"])

    def test_multi_reference_role_pinning_and_unpinning(self):
        for role in taste.VALID_ROLES:
            taste.pin_reference_role(
                role,
                {"title": f"Ref Track {role}", "artist": "Reference Artist", "notes": f"use {role} pocket"},
                path=self.taste_path,
            )

        loaded = taste.load_taste(path=self.taste_path)
        self.assertEqual(set(loaded["pinned_references"].keys()), set(taste.VALID_ROLES))
        self.assertEqual(loaded["pinned_references"]["drums"]["title"], "Ref Track drums")

        after_unpin = taste.unpin_reference_role("vocals", path=self.taste_path)
        self.assertNotIn("vocals", after_unpin["pinned_references"])
        self.assertEqual(len(after_unpin["pinned_references"]), len(taste.VALID_ROLES) - 1)

        with self.assertRaises(ValueError):
            taste.pin_reference_role("kazoo", {"title": "Bad"}, path=self.taste_path)
        with self.assertRaises(ValueError):
            taste.unpin_reference_role("kazoo", path=self.taste_path)

    def test_reset_taste_clears_and_persists(self):
        taste.record_signal("keep", {"instrument": "rhodes", "pattern": "warm chords"}, path=self.taste_path)
        taste.pin_reference_role("drums", {"title": "Tight Break"}, path=self.taste_path)

        cleared = taste.reset_taste(path=self.taste_path)
        self.assertEqual(cleared["preferred_instruments"], [])
        self.assertEqual(cleared["pinned_references"], {})
        self.assertEqual(cleared["stats"]["keeps"], 0)
        self.assertEqual(taste.format_taste_block(taste.load_taste(path=self.taste_path)), "")

    def test_format_taste_block_compact_and_bounded(self):
        taste.pin_reference_role("drums", {"title": "Nujabes Luv(sic)", "notes": "dusty swung snare"}, path=self.taste_path)
        taste.pin_reference_role("keys", {"title": "Tom Misch Beat Tape", "notes": "warm Rhodes 9ths"}, path=self.taste_path)
        for i in range(10):
            taste.record_signal(
                "keep",
                {
                    "instruments": [f"rhodes_{i}", "upright_bass"],
                    "fx": ["tape_sat", "spring_reverb"],
                    "vibe": "warm neo-soul",
                    "pattern": f"syncopated jazz chord progression variation {i} with ghost snare",
                },
                path=self.taste_path,
            )
        taste.record_signal("discard", {"instrument": "harsh_saw", "pattern": "over-compressed trance lead"}, path=self.taste_path)
        taste.record_signal("note", {"note": "Always keep bass mono below 120Hz and leave breathing room"}, path=self.taste_path)

        loaded = taste.load_taste(path=self.taste_path)
        block = taste.format_taste_block(loaded, max_chars=1100)
        self.assertTrue(block)
        self.assertLessEqual(len(block), 1100)
        self.assertIn("Pinned references:", block)
        self.assertIn("Nujabes Luv(sic)", block)
        self.assertIn("Preferred instruments:", block)
        self.assertIn("Avoid instruments:", block)
        self.assertIn("Preferred FX:", block)
        self.assertNotIn("\u2014", block)

        tight = taste.format_taste_block(loaded, max_chars=180)
        self.assertTrue(tight)
        self.assertLessEqual(len(tight), 180)
        self.assertNotIn("\u2014", tight)


if __name__ == "__main__":
    unittest.main()
