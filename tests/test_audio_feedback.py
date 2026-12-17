"""Unit tests for workers/deconstruct/audio_feedback.py and its midi.py integration."""
import math
import re
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from workers.deconstruct import audio_feedback as af  # noqa: E402
from workers.deconstruct import midi  # noqa: E402

SR = 16000


def _encode_wav_pcm16(left, right=None, sr=SR):
    """Build a minimal PCM16 WAV byte string in pure Python stdlib."""
    if right is None:
        channels = 1
        samples = [max(-1.0, min(1.0, float(x))) for x in left]
        raw = struct.pack(f"<{len(samples)}h", *[int(round(v * 32767)) for v in samples])
    else:
        channels = 2
        n = min(len(left), len(right))
        interleaved = []
        for i in range(n):
            interleaved.append(int(round(max(-1.0, min(1.0, float(left[i]))) * 32767)))
            interleaved.append(int(round(max(-1.0, min(1.0, float(right[i]))) * 32767)))
        raw = struct.pack(f"<{len(interleaved)}h", *interleaved)
    byte_rate = sr * channels * 2
    block_align = channels * 2
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(raw), b"WAVE",
        b"fmt ", 16, 1, channels, sr, byte_rate, block_align, 16,
        b"data", len(raw),
    )
    return header + raw


def _encode_wav_float32(left, right, sr=SR):
    """Build an IEEE float32 stereo WAV byte string in pure Python stdlib."""
    n = min(len(left), len(right))
    interleaved = []
    for i in range(n):
        interleaved.append(float(left[i]))
        interleaved.append(float(right[i]))
    raw = struct.pack(f"<{len(interleaved)}f", *interleaved)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(raw), b"WAVE",
        b"fmt ", 16, 3, 2, sr, sr * 8, 8, 32,
        b"data", len(raw),
    )
    return header + raw


def _sine(n, freq=440.0, amp=0.5, sr=SR, phase=0.0):
    w = 2.0 * math.pi * freq / sr
    return [amp * math.sin(w * i + phase) for i in range(n)]


class ExtractEnvelopeTest(unittest.TestCase):
    def test_pcm16_and_float32_and_stdlib_fallback(self):
        n = SR  # 1.0 s
        sig = _sine(n, freq=440.0, amp=0.5)
        wav16 = _encode_wav_pcm16(sig, sig, sr=SR)
        env16 = af.extract_stem_envelope(wav16, hop_ms=10.0)
        self.assertEqual(env16["sample_rate"], SR)
        self.assertEqual(env16["channels"], 2)
        self.assertEqual(env16["num_frames"], 100)
        expected_rms = 0.5 / math.sqrt(2.0)
        self.assertAlmostEqual(env16["peak_rms"], expected_rms, delta=0.02)
        self.assertAlmostEqual(env16["mono"][50], expected_rms, delta=0.02)

        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "stem_f32.wav"
            p.write_bytes(_encode_wav_float32(sig, sig, sr=SR))
            env32 = af.extract_stem_envelope(p, hop_ms=10.0)
        self.assertAlmostEqual(env32["peak_rms"], expected_rms, delta=0.02)

        # Force pure-stdlib decode path (no numpy) and verify identical values.
        with mock.patch.object(af, "_np", None):
            env_std = af.extract_stem_envelope(wav16, hop_ms=10.0)
        self.assertEqual(env_std["num_frames"], env16["num_frames"])
        self.assertAlmostEqual(env_std["peak_rms"], env16["peak_rms"], delta=1e-4)


class ReconnectSplitNotesTest(unittest.TestCase):
    def test_merges_fragmented_sustain_when_audio_active(self):
        sig = _sine(SR, freq=330.0, amp=0.6)
        env = af.extract_stem_envelope(_encode_wav_pcm16(sig, sig), hop_ms=10.0)
        notes = [
            {"onset": 0.05, "offset": 0.30, "pitch": 64, "velocity": 80},
            {"onset": 0.35, "offset": 0.65, "pitch": 64, "velocity": 85},
            {"onset": 0.70, "offset": 0.95, "pitch": 64, "velocity": 78},
            {"onset": 0.10, "offset": 0.40, "pitch": 67, "velocity": 70},  # different pitch stays separate
        ]
        merged, count = af.reconnect_split_notes(notes, env, max_gap_s=0.08, sustain_ratio=0.35)
        self.assertEqual(count, 2)
        self.assertEqual(len(merged), 2)
        p64 = next(n for n in merged if n["pitch"] == 64)
        self.assertAlmostEqual(p64["onset"], 0.05, places=4)
        self.assertAlmostEqual(p64["offset"], 0.95, places=4)
        self.assertEqual(p64["velocity"], 85)

    def test_preserves_distinct_notes_separated_by_silence_or_long_gap(self):
        # Active [0.0..0.30], silent [0.30..0.36], active [0.36..0.70]
        part1 = _sine(int(0.30 * SR), freq=330.0, amp=0.6)
        gap = [0.0] * int(0.06 * SR)
        part2 = _sine(int(0.34 * SR), freq=330.0, amp=0.6)
        sig = part1 + gap + part2
        env = af.extract_stem_envelope(_encode_wav_pcm16(sig, sig), hop_ms=10.0)

        notes = [
            {"onset": 0.05, "offset": 0.29, "pitch": 64, "velocity": 80},
            {"onset": 0.36, "offset": 0.65, "pitch": 64, "velocity": 80},
        ]
        merged, count = af.reconnect_split_notes(notes, env, max_gap_s=0.08, sustain_ratio=0.35)
        self.assertEqual(count, 0)
        self.assertEqual(len(merged), 2)

        # Continuous sustain, but gap exceeds max_gap_s (0.12s > 0.08s) -> must not merge.
        full = _sine(SR, freq=330.0, amp=0.6)
        env_full = af.extract_stem_envelope(_encode_wav_pcm16(full, full), hop_ms=10.0)
        far_notes = [
            {"onset": 0.05, "offset": 0.25, "pitch": 64, "velocity": 80},
            {"onset": 0.37, "offset": 0.65, "pitch": 64, "velocity": 80},
        ]
        merged_far, count_far = af.reconnect_split_notes(far_notes, env_full, max_gap_s=0.08)
        self.assertEqual(count_far, 0)
        self.assertEqual(len(merged_far), 2)


class PruneGhostNotesTest(unittest.TestCase):
    def test_prunes_silent_and_sub_floor_hallucinations(self):
        loud = _sine(int(0.5 * SR), freq=440.0, amp=0.7)
        quiet_bleed = _sine(int(0.5 * SR), freq=440.0, amp=0.002)  # ~ -51 dB relative to 0.7
        silent = [0.0] * int(0.5 * SR)
        sig = loud + quiet_bleed + silent
        env = af.extract_stem_envelope(_encode_wav_pcm16(sig, sig), hop_ms=10.0)

        notes = [
            {"onset": 0.05, "offset": 0.45, "pitch": 69, "velocity": 90},  # real
            {"onset": 0.60, "offset": 0.90, "pitch": 72, "velocity": 60},  # -51 dB bleed -> ghost
            {"onset": 1.10, "offset": 1.40, "pitch": 60, "velocity": 50},  # silence -> ghost
        ]
        kept, pruned = af.prune_ghost_notes(notes, env, floor_db=-40.0)
        self.assertEqual(pruned, 2)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["pitch"], 69)


class RubatoSafeQuantizeTest(unittest.TestCase):
    def test_snaps_micro_jitter_and_preserves_triplets_and_swing(self):
        # 120 BPM -> beat = 0.5 s, 16th = 0.125 s, max_snap = 0.18 * 0.125 = 0.0225 s
        triplet_1 = (1.0 / 3.0) * 0.5  # 0.166667 s (1/3 beat)
        triplet_2 = (2.0 / 3.0) * 0.5  # 0.333333 s (2/3 beat)
        swing_note = 0.80              # 1.60 beats -> 0.40 of a 16th off 1.50 (outside snap window)
        notes = [
            {"onset": 0.012, "offset": 0.12, "pitch": 60, "velocity": 90},       # jitter +12ms -> snaps to 0.0
            {"onset": triplet_1 + 0.002, "offset": triplet_1 + 0.10, "pitch": 62, "velocity": 90},  # triplet
            {"onset": triplet_2 - 0.002, "offset": triplet_2 + 0.10, "pitch": 64, "velocity": 90},  # triplet
            {"onset": 0.511, "offset": 0.65, "pitch": 65, "velocity": 90},       # jitter +11ms -> snaps to 0.5
            {"onset": swing_note, "offset": 0.95, "pitch": 67, "velocity": 90},  # expressive swing -> preserved
            {"onset": 0.990, "offset": 1.15, "pitch": 69, "velocity": 90},       # jitter -10ms -> snaps to 1.0
        ]
        q, count = af.rubato_safe_quantize(notes, bpm=120.0, max_snap_ratio=0.18, triplet_tolerance=0.08)
        self.assertEqual(count, 3)
        by_pitch = {n["pitch"]: n for n in q}
        self.assertAlmostEqual(by_pitch[60]["onset"], 0.0, places=5)
        self.assertAlmostEqual(by_pitch[65]["onset"], 0.5, places=5)
        self.assertAlmostEqual(by_pitch[69]["onset"], 1.0, places=5)
        # Triplets and swing note untouched
        self.assertAlmostEqual(by_pitch[62]["onset"], triplet_1 + 0.002, places=5)
        self.assertAlmostEqual(by_pitch[64]["onset"], triplet_2 - 0.002, places=5)
        self.assertAlmostEqual(by_pitch[67]["onset"], swing_note, places=5)

    def test_rubato_phrase_with_high_local_spread_is_not_snapped(self):
        # Five closely spaced notes drifting heavily off the 16th grid (rubato), with one passing near 0.50s.
        notes = [
            {"onset": 0.052, "offset": 0.15, "pitch": 60, "velocity": 80},  # 0.416 of a 16th
            {"onset": 0.180, "offset": 0.28, "pitch": 62, "velocity": 80},  # 0.44 of a 16th
            {"onset": 0.305, "offset": 0.40, "pitch": 64, "velocity": 80},  # 0.44 of a 16th
            {"onset": 0.510, "offset": 0.60, "pitch": 65, "velocity": 80},  # only 0.08 of a 16th, inside rubato phrase
            {"onset": 0.680, "offset": 0.78, "pitch": 67, "velocity": 80},  # 0.44 of a 16th
        ]
        q, count = af.rubato_safe_quantize(notes, bpm=120.0, max_snap_ratio=0.18)
        self.assertEqual(count, 0)
        self.assertAlmostEqual(q[3]["onset"], 0.510, places=5)


class VelocityAndStereoPanTest(unittest.TestCase):
    def test_velocity_scales_with_energy_inside_28_to_122(self):
        loud = _sine(int(0.4 * SR), freq=440.0, amp=0.8)
        mid = _sine(int(0.4 * SR), freq=440.0, amp=0.2)
        soft = _sine(int(0.4 * SR), freq=440.0, amp=0.03)
        sig = loud + mid + soft
        env = af.extract_stem_envelope(_encode_wav_pcm16(sig, sig), hop_ms=10.0)
        notes = [
            {"onset": 0.05, "offset": 0.35, "pitch": 60, "velocity": 1},
            {"onset": 0.45, "offset": 0.75, "pitch": 62, "velocity": 1},
            {"onset": 0.85, "offset": 1.15, "pitch": 64, "velocity": 1},
        ]
        cal, meta = af.calibrate_velocity_and_pan(notes, env)
        v_loud, v_mid, v_soft = [n["velocity"] for n in cal]
        self.assertGreaterEqual(v_soft, 28)
        self.assertLessEqual(v_loud, 122)
        self.assertGreater(v_loud, v_mid + 10)
        self.assertGreater(v_mid, v_soft + 15)
        self.assertAlmostEqual(meta["pan"], 0.0, delta=0.05)
        self.assertAlmostEqual(meta["stereo_width"], 0.0, delta=0.05)
        self.assertFalse(meta["double_tracked"])

    def test_stereo_pan_and_double_track_detection(self):
        n = SR
        tone = _sine(n, freq=330.0, amp=0.6)
        zeros = [0.0] * n
        dummy = [{"onset": 0.1, "offset": 0.5, "pitch": 64, "velocity": 80}]

        # Hard-left mono stem -> pan ~ -1.0, not double-tracked.
        _, meta_l = af.calibrate_velocity_and_pan(dummy, af.extract_stem_envelope(_encode_wav_pcm16(tone, zeros)))
        self.assertLess(meta_l["pan"], -0.95)
        self.assertFalse(meta_l["double_tracked"])

        # Hard-right mono stem -> pan ~ +1.0, not double-tracked.
        _, meta_r = af.calibrate_velocity_and_pan(dummy, af.extract_stem_envelope(_encode_wav_pcm16(zeros, tone)))
        self.assertGreater(meta_r["pan"], 0.95)
        self.assertFalse(meta_r["double_tracked"])

        # Double-tracked guitars: distinct alternating L/R phrasing + phase/pitch decorrelation.
        left = []
        right = []
        for i in range(n):
            t = i / SR
            env_l = 0.5 + 0.5 * math.sin(2.0 * math.pi * 4.0 * t)
            env_r = 0.5 - 0.5 * math.sin(2.0 * math.pi * 4.0 * t)
            left.append(0.6 * env_l * math.sin(2.0 * math.pi * 330.0 * t))
            right.append(0.6 * env_r * math.sin(2.0 * math.pi * 333.5 * t + 1.3))
        _, meta_dt = af.calibrate_velocity_and_pan(dummy, af.extract_stem_envelope(_encode_wav_pcm16(left, right)))
        self.assertLess(abs(meta_dt["pan"]), 0.25)
        self.assertGreaterEqual(meta_dt["stereo_width"], 0.45)
        self.assertTrue(meta_dt["double_tracked"])


class RefineStemNotesAndMidiWireTest(unittest.TestCase):
    def test_full_pipeline_pitched_and_drums(self):
        # 1.0 s sustained tone + 0.5 s silence.
        sig = _sine(SR, freq=440.0, amp=0.7) + [0.0] * (SR // 2)
        wav = _encode_wav_pcm16(sig, sig)
        raw = [
            {"onset": 0.012, "offset": 0.30, "pitch": 69, "velocity": 50},  # jittered fragment 1
            {"onset": 0.34, "offset": 0.70, "pitch": 69, "velocity": 50},   # fragment 2 -> reconnects
            {"onset": 1.15, "offset": 1.40, "pitch": 69, "velocity": 90},   # ghost in silence -> pruned
        ]
        res = af.refine_stem_notes(raw, wav, bpm=120.0, is_drums=False)
        m = res["metrics"]
        self.assertEqual(m["pruned_ghosts"], 1)
        self.assertEqual(m["reconnected"], 1)
        self.assertEqual(m["quantized"], 1)
        self.assertEqual(m["calibrated"], 1)
        self.assertEqual(len(res["notes"]), 1)
        self.assertAlmostEqual(res["notes"][0]["onset"], 0.0, places=4)
        self.assertGreaterEqual(res["notes"][0]["velocity"], 90)
        for key in ("reconnected", "pruned_ghosts", "quantized", "calibrated", "pan", "stereo_width", "double_tracked"):
            self.assertIn(key, m)

        # Drums mode must skip pitch reconnection while keeping ghost pruning + micro-quantize + calibration.
        drum_raw = [
            {"onset": 0.010, "offset": 0.08, "pitch": 36, "velocity": 1, "is_drum": True},
            {"onset": 0.120, "offset": 0.20, "pitch": 36, "velocity": 1, "is_drum": True},
            {"onset": 1.20, "offset": 1.30, "pitch": 38, "velocity": 90, "is_drum": True},
        ]
        dres = af.refine_stem_notes(drum_raw, wav, bpm=120.0, is_drums=True)
        self.assertEqual(dres["metrics"]["reconnected"], 0)
        self.assertEqual(dres["metrics"]["pruned_ghosts"], 1)
        self.assertEqual(len(dres["notes"]), 2)

    def test_midi_stage_wires_refinement_metrics(self):
        sig = _sine(SR, freq=220.0, amp=0.65) + [0.0] * (SR // 2)
        with tempfile.TemporaryDirectory() as d:
            gtr_wav = Path(d) / "guitar.wav"
            gtr_wav.write_bytes(_encode_wav_pcm16(sig, sig))
            fake_raw = [
                {"onset": 0.01, "offset": 0.30, "pitch": 57, "velocity": 1, "program": 27, "is_drum": False},
                {"onset": 0.34, "offset": 0.65, "pitch": 57, "velocity": 1, "program": 27, "is_drum": False},
                {"onset": 1.20, "offset": 1.40, "pitch": 64, "velocity": 80, "program": 27, "is_drum": False},
            ]
            with mock.patch.object(midi, "yourmt3_python", return_value=None), \
                    mock.patch.object(midi, "load_yourmt3", return_value=(object(), "fake-exp")), \
                    mock.patch.object(midi, "transcribe", return_value=fake_raw), \
                    mock.patch.object(midi, "loudness_velocity", return_value=lambda t: 88):
                out = midi.run({"guitar": str(gtr_wav)}, [], {"bpm": 120.0, "beat_offset_sec": 0.0}, device="cpu")
        self.assertIn("refinement", out)
        self.assertIn("guitar", out["refinement"])
        self.assertEqual(out["refinement"]["guitar"]["pruned_ghosts"], 1)
        self.assertEqual(out["refinement"]["guitar"]["reconnected"], 1)
        self.assertEqual(len(out["layers"]), 1)
        self.assertEqual(len(out["layers"][0]["notes"]), 1)


class AudioFeedbackHygieneTest(unittest.TestCase):
    def test_no_em_dash_or_private_paths(self):
        home, brew = "/" + "Users/", "/" + "opt/" + "homebrew"
        bad = re.compile(home + "|" + brew + r"|/home/[a-z]|\b192\.168\.\d+\.\d+|\b100\.\d+\.\d+\.\d+")
        for rel in ("workers/deconstruct/audio_feedback.py", "tests/test_audio_feedback.py"):
            text = (REPO / rel).read_text(encoding="utf-8")
            self.assertNotIn("\u2014", text, rel)
            self.assertIsNone(bad.search(text), rel)


if __name__ == "__main__":
    unittest.main()
