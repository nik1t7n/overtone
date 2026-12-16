"""Tests for the deconstruct worker and its stages (workers/deconstruct_worker.py, workers/deconstruct/*).

Fast and CPU-only: a synthetic 4-second C - G - Am - F progression generated in memory, neural stages mocked.
Tests that need numpy/soundfile/librosa skip on a bare Python; run them with the deconstruct env
(OVERTONE_DECONSTRUCT_PYTHON -m unittest tests/test_deconstruct_worker.py).
"""
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from workers.deconstruct import StageError, listener, midi, stems, structure  # noqa: E402

HAS_AUDIO = all(importlib.util.find_spec(m) for m in ("numpy", "soundfile"))
HAS_LIBROSA = HAS_AUDIO and importlib.util.find_spec("librosa") is not None
SR = 44100
PROG = [((60, 64, 67), 36), ((55, 59, 62), 43), ((57, 60, 64), 45), ((53, 57, 60), 41)]  # C G Am F, bass roots


def _tone(np, midi_pitch, n, partials=4):
    t = np.arange(n) / SR
    f = 440.0 * 2 ** ((midi_pitch - 69) / 12)
    return sum((0.5 ** k) * np.sin(2 * np.pi * f * (k + 1) * t) for k in range(partials))


def synth_parts():
    """{part: mono float32 [4 s]}: guitar triads, bass roots, drums noise hits, vocals melody, quiet piano/other."""
    import numpy as np
    n = SR
    env = np.minimum(1.0, np.linspace(0, 40, n)) * np.linspace(1.0, 0.6, n)
    gtr = np.concatenate([sum(_tone(np, p, n) for p in tri) * env for tri, _ in PROG]) * 0.06
    bass = np.concatenate([_tone(np, b, n, 3) * env for _, b in PROG]) * 0.12
    rng = np.random.default_rng(0)
    drums = np.zeros(4 * n)
    for i in range(8):
        a = i * n // 2
        drums[a:a + 2000] += rng.standard_normal(2000) * np.exp(-np.arange(2000) / 300) * 0.3
    vocals = np.concatenate([_tone(np, tri[2] + 12, n, 2) * env for tri, _ in PROG]) * 0.03
    quiet = np.zeros(4 * n)
    return {"guitar": gtr, "bass": bass, "drums": drums, "vocals": vocals, "piano": quiet.copy(), "other": quiet.copy()}


def write_wav(path, mono):
    import numpy as np
    import soundfile as sf
    sf.write(str(path), np.stack([mono, mono], axis=1).astype(np.float32), SR, subtype="FLOAT")


def write_mix(path):
    parts = synth_parts()
    write_wav(path, sum(parts.values()))
    return parts


STRUCTURE = {
    "backend": "allin1", "device": "cpu", "bpm": 120.0, "bpm_confidence": 0.97, "meter": "2/4", "beat_offset_sec": 0.0,
    "beats": [i * 0.5 for i in range(8)], "downbeats": [0.0, 1.0, 2.0, 3.0],
    "sections": [
        {"id": "verse", "name": "Verse", "label": "verse", "bars": 2, "start_sec": 0.0, "end_sec": 2.0},
        {"id": "chorus", "name": "Chorus", "label": "chorus", "bars": 2, "start_sec": 2.0, "end_sec": 4.0},
    ],
    "fallback": None,
}


def fake_stems_run(wav_path, job_dir, work_dir, backend="bs-roformer", device=None):
    parts = synth_parts()
    wav_dir = Path(work_dir) / "stems_wav"
    wav_dir.mkdir(parents=True, exist_ok=True)
    (Path(job_dir) / "stems").mkdir(exist_ok=True)
    out, paths = [], {}
    for name in ("vocals", "drums", "bass", "guitar", "piano", "other"):
        paths[name] = str(wav_dir / f"{name}.wav")
        write_wav(paths[name], parts[name])
        for ext in ("ogg", "flac"):
            (Path(job_dir) / "stems" / f"{name}.{ext}").write_bytes(b"x")
        quiet = name in ("piano", "other")
        out.append({"name": name, "ogg": f"stems/{name}.ogg", "flac": f"stems/{name}.flac",
                    "peak_db": -90.0 if quiet else -6.0, "rms_db": -120.0 if quiet else -20.0,
                    "active_ratio": 0.0 if quiet else 0.9})
    return {"backend": "bs-roformer", "model": "fake", "device": "cpu", "stems": out, "wav_paths": paths}


def fake_structure_run(wav_path, work_dir, duration, backend="allin1", stem_wavs=None, device=None, allow_fallback=None):
    return json.loads(json.dumps(STRUCTURE))


def fake_midi_run(stem_wavs, stems_meta, st, backend="yourmt3", **kw):
    raw = [{"onset": 0.01, "offset": 0.49, "pitch": 60, "velocity": 90, "program": 27, "is_drum": False}]
    hits = [{"onset": 0.0, "offset": 0.1, "pitch": 36, "velocity": 100, "is_drum": True}]
    return {"backend": "yourmt3", "layers": [midi.build_layer("guitar", raw, st["bpm"], st["beat_offset_sec"]),
                                             midi.build_layer("drums", hits, st["bpm"], st["beat_offset_sec"])],
            "fallback": None}


def fake_listener_run(wav_path, backend="music-flamingo", device=None, allow_fallback=None, facts=None):
    return {"backend": "music-flamingo", "summary": "A bright pop loop.", "why_it_hits": "The minor chord darkens it.",
            "instrumentation": "Clean guitar, round bass.", "arrangement_arc": "Flat and steady.",
            "production_secrets": "Wide guitars.", "mood_tags": ["bright", "hopeful"], "genre": "pop rock",
            "fallback": None}


class MidiGridTest(unittest.TestCase):
    def test_notes_are_beats_from_zero_snapped_to_offset_grid(self):
        # 120 BPM, downbeat grid shifted by 0.1 s = 0.2 beats; a note at 0.62 s = 1.24 beats snaps to 1.2 (1/16 grid)
        raw = [{"onset": 0.62, "offset": 1.13, "pitch": 64, "velocity": 80}]
        notes = midi.quantize_notes(raw, bpm=120, beat_offset_sec=0.1, subdiv=4)
        self.assertEqual(len(notes), 1)
        self.assertAlmostEqual(notes[0]["start"], 1.2, places=4)
        self.assertAlmostEqual(notes[0]["dur"], 1.0, places=4)
        self.assertAlmostEqual((notes[0]["start"] - 0.2) * 4 % 1, 0.0, places=6)

    def test_glitches_dropped_pitches_clamped_same_pitch_merged(self):
        raw = [
            {"onset": 0.0, "offset": 0.01, "pitch": 60, "velocity": 90},   # 0.02 beats: glitch
            {"onset": 1.0, "offset": 1.5, "pitch": 140, "velocity": 300},  # clamped to 127/127
            {"onset": 2.0, "offset": 2.49, "pitch": 62, "velocity": 70},
            {"onset": 2.5, "offset": 3.0, "pitch": 62, "velocity": 75},    # touches the previous one: merged
        ]
        notes = midi.quantize_notes(raw, bpm=120)
        self.assertEqual([(n["pitch"], n["start"], n["dur"], n["vel"]) for n in notes], [(127, 2.0, 1.0, 127), (62, 4.0, 2.0, 75)])

    def test_bass_is_monophonic(self):
        raw = [{"onset": 0.0, "offset": 1.0, "pitch": 43, "velocity": 90},
               {"onset": 0.0, "offset": 1.0, "pitch": 55, "velocity": 90},
               {"onset": 0.5, "offset": 1.0, "pitch": 45, "velocity": 90}]
        notes = midi.quantize_notes(raw, bpm=120, mono=True)
        self.assertEqual([(n["pitch"], n["start"], n["dur"]) for n in notes], [(43, 0.0, 1.0), (45, 1.0, 1.0)])

    def test_drum_hits_use_overtone_drum_voices(self):
        src = (REPO / "web" / "studio" / "drums.js").read_text(encoding="utf-8")
        voices = json.loads(re.search(r"export const DRUM_VOICES = (\[[^\]]*\])", src).group(1))
        kits = set(re.findall(r'\{ id: "([a-z0-9]+)", label:', src))
        self.assertEqual(tuple(voices), midi.DRUM_VOICES)
        self.assertTrue(set(midi.GM_DRUM_VOICE.values()) <= set(voices))
        self.assertIn(midi.STEM_LAYERS["drums"]["drumKit"], kits)
        expect = {35: "kick", 36: "kick", 38: "snare", 40: "snare", 42: "ch", 44: "ch", 46: "oh", 39: "clap", 37: "rim",
                  49: "crash", 57: "crash", 41: "tom", 43: "tom", 45: "tom", 47: "tom", 48: "tom", 50: "tom"}
        for pitch, voice in expect.items():
            self.assertEqual(midi.GM_DRUM_VOICE[pitch], voice)
        raw = [{"onset": 0.5, "pitch": 36, "velocity": 100}, {"onset": 0.51, "pitch": 35, "velocity": 110},
               {"onset": 0.75, "pitch": 42, "velocity": 70}, {"onset": 1.0, "pitch": 81, "velocity": 60}]
        hits = midi.drum_hits(raw, bpm=120)  # 120 BPM: one 16th = 0.125 s, steps counted from 0.0 s
        self.assertEqual(hits, [{"step": 4, "drum": "kick", "vel": 110}, {"step": 6, "drum": "ch", "vel": 70},
                                {"step": 8, "drum": "perc", "vel": 60}])

    def test_instruments_are_real_overtone_ids(self):
        src = (REPO / "web" / "studio" / "soundfont.js").read_text(encoding="utf-8")
        body = re.search(r"export const GM_PROGRAMS = \{(.*?)\};", src, re.S).group(1)
        ids = set(re.findall(r"([a-z0-9_]+):\s*\d+", body))
        used = {inst for _, _, inst in midi._GM_RANGES} | {s["default"] for k, s in midi.STEM_LAYERS.items() if k != "drums"}
        self.assertTrue(used <= ids, used - ids)
        self.assertEqual(midi.instrument_for("guitar", {25: 3.0, 27: 1.0}), "steel_guitar")
        self.assertEqual(midi.instrument_for("bass", {33: 2.0}), "rockbass")
        self.assertEqual(midi.instrument_for("guitar", {0: 9.0}), "postpunk_guitar")  # outside family: default

    def test_layer_shapes(self):
        g = midi.build_layer("guitar", [{"onset": 0, "offset": 0.5, "pitch": 64, "velocity": 90, "program": 29}], 120, 0)
        self.assertEqual((g["id"], g["role"], g["instrument"], g["drumKit"], g["drumHits"]),
                         ("midi-guitar", "chords", "rock_guitar", None, []))
        d = midi.build_layer("drums", [{"onset": 0, "offset": 0.1, "pitch": 38, "velocity": 90, "is_drum": True}], 120, 0)
        self.assertEqual((d["id"], d["role"], d["instrument"], d["notes"], d["drumHits"][0]["drum"]),
                         ("midi-drums", "drums", "drums", [], "snare"))


class NoSilentFallbackTest(unittest.TestCase):
    def test_bs_roformer_failure_never_runs_demucs(self):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(stems, "_separate_bs_roformer", side_effect=RuntimeError("MPS out of memory")), \
                mock.patch.object(stems, "_separate_demucs") as demucs:
            with self.assertRaises(StageError) as cm:
                stems.run(Path(d) / "mix.wav", d, Path(d) / ".work", backend="bs-roformer", device="cpu")
        self.assertEqual(cm.exception.stage, "stems")
        self.assertIn("MPS out of memory", str(cm.exception))
        demucs.assert_not_called()

    def test_demucs_runs_only_when_named(self):
        self.assertEqual(stems.normalize_backend(None), "bs-roformer")
        self.assertEqual(stems.normalize_backend("demucs"), "demucs")
        with self.assertRaises(StageError):
            stems.normalize_backend("spleeter")

    def test_structure_strict_raises_and_allowed_fallback_is_recorded(self):
        boom = mock.patch.object(structure, "_run_allin1", side_effect=RuntimeError("allin1 exploded"))
        with boom, mock.patch.object(structure, "_run_librosa") as lib:
            with self.assertRaises(StageError) as cm:
                structure.run("mix.wav", ".", 4.0, backend="allin1", device="cpu", allow_fallback=False)
            lib.assert_not_called()
        self.assertEqual(cm.exception.stage, "structure")
        fake = json.loads(json.dumps(STRUCTURE)) | {"backend": "librosa"}
        with boom, mock.patch.object(structure, "_run_librosa", return_value=fake):
            out = structure.run("mix.wav", ".", 4.0, backend="allin1", device="cpu", allow_fallback=True)
        self.assertEqual(out["backend"], "librosa")
        self.assertEqual(out["fallback"]["stage"], "structure")
        self.assertEqual((out["fallback"]["from"], out["fallback"]["to"]), ("allin1", "librosa"))
        self.assertIn("allin1 exploded", out["fallback"]["reason"])

    def test_structure_env_flag_controls_default(self):
        with mock.patch.object(structure, "_run_allin1", side_effect=RuntimeError("x")), \
                mock.patch.dict(os.environ, {"OVERTONE_DECONSTRUCT_ALLOW_FALLBACK": "0"}):
            with self.assertRaises(StageError):
                structure.run("mix.wav", ".", 4.0, device="cpu")

    def test_midi_strict_and_explicit_chord_sketch(self):
        bars = [{"bar": 1, "start_sec": 0.0, "end_sec": 2.0, "chord": "Am", "bass": "A"},
                {"bar": 2, "start_sec": 2.0, "end_sec": 4.0, "chord": "G/B", "bass": "B"}]
        with tempfile.NamedTemporaryFile(suffix=".wav") as f, \
                mock.patch.object(midi, "load_yourmt3", side_effect=FileNotFoundError("no checkpoint")):
            with self.assertRaises(StageError) as cm:
                midi.run({"bass": f.name}, [], STRUCTURE, device="cpu", allow_fallback=False, chords_by_bar=bars)
            self.assertEqual(cm.exception.stage, "midi")
            out = midi.run({"bass": f.name}, [], STRUCTURE, device="cpu", allow_fallback=True, chords_by_bar=bars)
        self.assertEqual(out["backend"], "chord-sketch")
        self.assertEqual(out["fallback"]["stage"], "midi")
        bass = next(l for l in out["layers"] if l["role"] == "bass")
        self.assertEqual([n["pitch"] for n in bass["notes"]], [45, 47])
        chords_layer = next(l for l in out["layers"] if l["id"] == "midi-chords")
        self.assertEqual(sorted(n["pitch"] for n in chords_layer["notes"] if n["start"] == 0.0), [57, 60, 64])

    def test_listener_strict_and_explicit_descriptor(self):
        with mock.patch.object(listener, "_generate", side_effect=RuntimeError("weights missing")):
            with self.assertRaises(StageError) as cm:
                listener.run("mix.wav", device="cpu", allow_fallback=False)
            self.assertEqual(cm.exception.stage, "listener")
            out = listener.run("mix.wav", device="cpu", allow_fallback=True,
                               facts={"bpm": 120, "key": "C major", "sections": STRUCTURE["sections"]})
        self.assertEqual(out["backend"], "descriptor")
        self.assertEqual(out["fallback"]["to"], "descriptor")
        self.assertIn("120 BPM", out["summary"])


class ListenerParseTest(unittest.TestCase):
    def test_json_in_fences_with_em_dash(self):
        text = 'Sure.\n```json\n{"summary": "Dark \u2014 and driving", "why_it_hits": "contrast", "mood_tags": ["Dark", "Cold", "dark"], "genre": "post-punk"}\n```'
        a = listener.parse_analysis(text)
        self.assertEqual(a["summary"], "Dark - and driving")
        self.assertEqual(a["mood_tags"], ["dark", "cold"])
        self.assertEqual(a["genre"], "post-punk")
        self.assertEqual(a["production_secrets"], "")

    def test_labeled_sections_without_json(self):
        text = "Summary: A slow ballad.\nWhy it hits: The bridge drops out.\nMood tags: tender, nocturnal\nGenre: soul"
        a = listener.parse_analysis(text)
        self.assertEqual((a["summary"], a["why_it_hits"], a["genre"]), ("A slow ballad.", "The bridge drops out.", "soul"))
        self.assertEqual(a["mood_tags"], ["tender", "nocturnal"])


class MusicFlamingoOutputTest(unittest.TestCase):
    """Output shapes Music Flamingo 8B really produced on a full song (labeled prose, Python dict literals)."""

    def test_labeled_prose_with_quotes_apostrophes_and_unicode_dashes(self):
        text = (
            "Summary: A melancholic Russian rock ballad from the late 90s " + "\u2014" + " the singer's voice is up front.\n"
            "**Why it hits:** The verse holds back; the chorus opens up when he sings 'ee glaza' over a lifted chord.\n"
            "Instrumentation: Clean chorus guitar (mid register),\nround bass, brushed drums, a long reverb tail.\n"
            "Arrangement arc: Sparse intro, fuller verse, a guitar solo, a quiet outro.\n"
            "Production secrets: Wide stereo guitars, dry centred vocal, tape" + "\u2011" + "style delay throws.\n"
            "Genre: Russian rock" + "\u2013" + "ballad\n"
            "Mood tags: melancholic, nostalgic, Tender, warm\n")
        a = listener.parse_analysis(text)
        self.assertEqual(a["summary"], "A melancholic Russian rock ballad from the late 90s - the singer's voice is up front.")
        self.assertEqual(a["why_it_hits"], "The verse holds back; the chorus opens up when he sings 'ee glaza' over a lifted chord.")
        self.assertEqual(a["instrumentation"], "Clean chorus guitar (mid register),\nround bass, brushed drums, a long reverb tail.")
        self.assertEqual(a["production_secrets"], "Wide stereo guitars, dry centred vocal, tape-style delay throws.")
        self.assertEqual(a["genre"], "Russian rock-ballad")
        self.assertEqual(a["mood_tags"], ["melancholic", "nostalgic", "tender", "warm"])

    def test_python_single_quoted_dict_literal(self):
        text = ("Here is the analysis:\n{'summary': \"A ballad that doesn't rush.\", 'why_it_hits': 'Space between lines.', "
                "'instrumentation': ['clean guitar', 'bass'], 'arrangement_arc': 'Builds to a solo.', "
                "'production_secrets': 'Wide guitars.', 'mood_tags': ['Melancholic', 'warm'], 'genre': 'russian rock'}")
        a = listener.parse_analysis(text)
        self.assertEqual(a["summary"], "A ballad that doesn't rush.")
        self.assertEqual(a["instrumentation"], "clean guitar; bass")
        self.assertEqual(a["mood_tags"], ["melancholic", "warm"])
        self.assertEqual(a["genre"], "russian rock")

    def test_prompt_asks_for_labeled_sections(self):
        prompt = listener.build_prompt({"bpm": 76.2, "key": "E minor"})
        for label in ("Summary:", "Why it hits:", "Instrumentation:", "Arrangement arc:", "Production secrets:",
                      "Genre:", "Mood tags:"):
            self.assertIn("\n" + label, prompt)
        self.assertNotIn("JSON", prompt)
        self.assertIn("76 BPM", prompt)

    def test_clean_text_maps_every_unicode_dash(self):
        from workers.deconstruct import clean_text
        dashes = "".join(chr(c) for c in (0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212))
        self.assertEqual(clean_text("a" + dashes + "b"), "a-------b")

    def test_generate_clears_stored_max_length_and_allows_900_new_tokens(self):
        import contextlib
        import types
        seen = {}

        class Batch(dict):
            def to(self, device):
                return self

        class Ids:
            shape = (1, 5000)

        class Out:
            def __getitem__(self, idx):
                return "new-tokens"

        class Processor:
            @staticmethod
            def from_pretrained(src):
                return Processor()

            def apply_chat_template(self, conv, **kw):
                return Batch(input_ids=Ids())

            def batch_decode(self, out, skip_special_tokens=True):
                return ["Summary: fine."]

        class Model:
            def __init__(self):
                self.generation_config = types.SimpleNamespace(max_length=1200)

            @classmethod
            def from_pretrained(cls, src, **kw):
                return cls()

            def to(self, device):
                return self

            def eval(self):
                return self

            def generate(self, **kw):
                seen.update(max_length=self.generation_config.max_length, max_new_tokens=kw["max_new_tokens"])
                return Out()
        fake_torch = types.SimpleNamespace(float32="f32", bfloat16="bf16", no_grad=contextlib.nullcontext)
        fake_tf = types.SimpleNamespace(AutoProcessor=Processor, MusicFlamingoForConditionalGeneration=Model)
        with mock.patch.dict(sys.modules, {"torch": fake_torch, "transformers": fake_tf}), \
                mock.patch.object(listener, "_model_source", return_value="music-flamingo"), \
                mock.patch.object(listener, "free_torch_memory"):
            text, _ = listener._generate("mix.wav", "cpu", None)
        self.assertEqual(text, "Summary: fine.")
        self.assertEqual(seen, {"max_length": None, "max_new_tokens": listener.MAX_NEW_TOKENS})

    def test_native_music_flamingo_headings_parse_into_schema(self):
        from workers.deconstruct import listener
        raw = (
            "A melancholic rock ballad rooted in B minor.\n"
            "Instrumentation & production: Warm piano, clean bass, lush strings with wide reverb.\n"
            "Vocal characteristics: Deep baritone voice with hall tail.\n"
            "Lyrical themes: Bittersweet longing and farewells.\n"
            "Song structure & dynamics: Quiet intro rising to wide final chorus.\n"
        )
        out = listener.parse_analysis(raw)
        self.assertIn("melancholic rock ballad", out["summary"])
        self.assertIn("Warm piano", out["instrumentation"])
        self.assertIn("Deep baritone", out["why_it_hits"])
        self.assertIn("Bittersweet longing", out["why_it_hits"])
        self.assertIn("Quiet intro", out["arrangement_arc"])


class GridFillTest(unittest.TestCase):
    def test_late_first_downbeat_gets_bars_back_in_phase(self):
        from workers.deconstruct import chords
        # drumless intro: the tracker's first downbeat is at 63.4 s, bars are 3.0 s afterwards
        detected = [63.4 + 3.0 * i for i in range(10)]
        filled = chords.fill_grid(detected, chords.grid_period(detected, 3.0), 100.0)
        intro = [t for t in filled if t < 63.4]
        self.assertEqual(len(intro), 20)                          # 3.4, 6.4, ... 60.4: one bar every 3.0 s
        self.assertAlmostEqual(intro[0], 3.4, places=3)
        self.assertTrue(all(abs(b - a - 3.0) < 1e-6 for a, b in zip(filled[:-1], filled[1:])))
        self.assertAlmostEqual(filled[-1], 96.4, places=3)        # the tail after the last downbeat is filled too

    def test_breakdown_gap_split_evenly_between_detected_downbeats(self):
        from workers.deconstruct import chords
        detected = [0.0, 3.0, 6.0, 9.0, 21.2, 24.2, 27.2]         # drums drop out between 9.0 and 21.2
        filled = chords.fill_grid(detected, chords.grid_period(detected, 3.0), 30.0)
        self.assertEqual([round(t, 2) for t in filled if 9.0 <= t <= 21.2], [9.0, 12.05, 15.1, 18.15, 21.2])
        self.assertEqual(chords.fill_grid([0.0, 3.0, 6.0], 3.0, 9.0), [0.0, 3.0, 6.0])  # nothing missing: unchanged


@unittest.skipUnless(HAS_LIBROSA, "needs numpy, soundfile and librosa (the deconstruct env)")
class ChordsTest(unittest.TestCase):
    def test_progression_key_and_energy_curve(self):
        from workers.deconstruct import chords
        with tempfile.TemporaryDirectory() as d:
            parts = synth_parts()
            mix = Path(d) / "mix.wav"
            write_wav(mix, sum(parts.values()))
            wavs = {}
            for name, y in parts.items():
                wavs[name] = str(Path(d) / f"{name}.wav")
                write_wav(wavs[name], y)
            out = chords.run(mix, STRUCTURE, wavs, 4.0)
        self.assertEqual(out["source"], "stems")
        self.assertEqual([b["chord"] for b in out["chords_by_bar"]], ["C", "G", "Am", "F"])
        self.assertEqual([b["bass"] for b in out["chords_by_bar"]], ["C", "G", "A", "F"])
        self.assertTrue(all(0 < b["confidence"] <= 1 for b in out["chords_by_bar"]))
        self.assertEqual(out["key"], "C major")
        self.assertEqual([s["chords"] for s in out["sections"]], [["C", "G"], ["Am", "F"]])
        self.assertTrue(all(20 <= s["energy"] <= 100 for s in out["sections"]))
        curve = out["energy_curve"]
        self.assertEqual(curve["points"], 64)
        self.assertEqual(len(curve["total"]), 64)
        self.assertEqual(set(curve["stems"]), {"vocals", "drums", "bass", "guitar", "piano", "other"})
        for vals in [curve["total"], *curve["stems"].values()]:
            self.assertEqual(len(vals), 64)
            self.assertTrue(all(0.0 <= v <= 1.0 for v in vals))
        self.assertGreater(max(curve["stems"]["guitar"]), 0.5)
        self.assertEqual(max(curve["stems"]["piano"]), 0.0)

    def _long_track(self, d, n_bars):
        """C G Am F repeated, one chord per 1.0 s bar (2/4 at 120 BPM)."""
        import numpy as np
        env = np.minimum(1.0, np.linspace(0, 40, SR)) * np.linspace(1.0, 0.6, SR)
        y = np.concatenate([(sum(_tone(np, p, SR) for p in PROG[i % 4][0]) * 0.06 + _tone(np, PROG[i % 4][1], SR, 3) * 0.12) * env
                            for i in range(n_bars)])
        mix = Path(d) / "mix.wav"
        write_wav(mix, y)
        return mix

    def _structure(self, n_bars, downbeats, beats):
        return {"bpm": 120.0, "meter": "2/4", "beat_offset_sec": 0.0, "beats": beats, "downbeats": downbeats,
                "sections": [{"id": "intro", "name": "Intro", "label": "intro", "bars": 4, "start_sec": 0.0, "end_sec": 4.0},
                             {"id": "verse", "name": "Verse", "label": "verse", "bars": n_bars - 4, "start_sec": 4.0,
                              "end_sec": float(n_bars)}]}

    def test_drumless_intro_bars_each_get_their_chord(self):
        from workers.deconstruct import chords
        # the tracker found downbeats and beats only once the drums came in at 4.0 s
        st = self._structure(8, [4.0, 5.0, 6.0, 7.0], [4.0 + 0.5 * i for i in range(8)])
        with tempfile.TemporaryDirectory() as d:
            out = chords.run(self._long_track(d, 8), st, None, 8.0)
        bars = out["chords_by_bar"]
        self.assertEqual([(b["start_sec"], b["end_sec"]) for b in bars][:4], [(0.0, 1.0), (1.0, 2.0), (2.0, 3.0), (3.0, 4.0)])
        self.assertEqual([b["chord"] for b in bars], ["C", "G", "Am", "F"] * 2)
        self.assertEqual(out["sections"][0]["chords"], ["C", "G", "Am", "F"])

    def test_drumless_breakdown_bars_each_get_their_chord(self):
        from workers.deconstruct import chords
        down = [0.0, 1.0, 6.0, 7.0]                                  # nothing detected from 2.0 to 6.0
        beats = [0.0, 0.5, 1.0, 1.5, 6.0, 6.5, 7.0, 7.5]
        with tempfile.TemporaryDirectory() as d:
            out = chords.run(self._long_track(d, 8), self._structure(8, down, beats), None, 8.0)
        self.assertEqual([b["chord"] for b in out["chords_by_bar"]], ["C", "G", "Am", "F"] * 2)

    def test_full_mix_without_stems(self):
        from workers.deconstruct import chords
        with tempfile.TemporaryDirectory() as d:
            mix = Path(d) / "mix.wav"
            write_mix(mix)
            out = chords.run(mix, STRUCTURE, None, 4.0)
        self.assertEqual(out["source"], "mix")
        self.assertEqual([b["chord"] for b in out["chords_by_bar"]], ["C", "G", "Am", "F"])
        self.assertEqual(out["energy_curve"]["stems"], {})


@unittest.skipUnless(HAS_LIBROSA, "needs numpy, soundfile and librosa (the deconstruct env)")
class PipelineTest(unittest.TestCase):
    def _job(self, d, stages=None):
        write_mix(Path(d) / "src.audio.wav")
        (Path(d) / "request.json").write_text(json.dumps({
            "task": "deconstruct", "src_file": "src.audio.wav", "title": "", "filename": "Test Band - Loop Song.mp3",
            "stages": stages or {}}))

    def _run(self, d, structure_run=fake_structure_run):
        import workers.deconstruct_worker as w
        with mock.patch.object(w.stems, "run", side_effect=fake_stems_run), \
                mock.patch.object(w.structure, "run", side_effect=structure_run), \
                mock.patch.object(w.midi, "run", side_effect=fake_midi_run), \
                mock.patch.object(w.listener, "run", side_effect=fake_listener_run):
            return w.main([d])

    def test_end_to_end_contract(self):
        from server import references
        with tempfile.TemporaryDirectory() as d:
            self._job(d)
            self.assertEqual(self._run(d), 0)
            prog = json.loads((Path(d) / "progress.json").read_text())
            xray = json.loads((Path(d) / "xray.json").read_text())
            dna_path = Path(d) / "dna.md"
            dna = dna_path.read_text()
            doc = references._load_one(str(dna_path), "test-band-loop-song")
            self.assertFalse((Path(d) / "error.json").exists())
            self.assertFalse((Path(d) / ".work").exists())
        self.assertEqual(prog["pct"], 100)
        self.assertEqual([s["id"] for s in prog["stages"]], ["decode", "stems", "structure", "chords", "midi", "listener"])
        self.assertTrue(all(s["status"] == "done" and "elapsed_sec" in s for s in prog["stages"]))
        for k in ("version", "title", "source_filename", "duration_sec", "sample_rate", "bpm", "bpm_confidence", "key",
                  "meter", "beat_offset_sec", "beats", "downbeats", "sections", "chords_by_bar", "energy_curve", "stems",
                  "midi_layers", "analysis", "dna_markdown", "models_used", "fallbacks", "warnings", "timing_sec",
                  "peak_rss_gb"):
            self.assertIn(k, xray)
        self.assertEqual((xray["title"], xray["sample_rate"], xray["key"]), ("Test Band - Loop Song", 48000, "C major"))
        self.assertAlmostEqual(xray["duration_sec"], 4.0, places=2)
        self.assertEqual(set(xray["sections"][0]), {"id", "name", "label", "bars", "start_sec", "end_sec", "energy", "chords"})
        self.assertEqual(xray["sections"][0]["chords"], ["C", "G"])
        self.assertEqual([s["name"] for s in xray["stems"]], ["vocals", "drums", "bass", "guitar", "piano", "other"])
        self.assertEqual(set(xray["stems"][0]), {"name", "ogg", "flac", "peak_db", "rms_db", "active_ratio"})
        self.assertEqual([l["id"] for l in xray["midi_layers"]], ["midi-guitar", "midi-drums"])
        self.assertEqual(xray["models_used"], {"stems": "bs-roformer", "structure": "allin1", "chords": "chroma",
                                               "midi": "yourmt3", "listener": "music-flamingo"})
        self.assertEqual(set(xray["timing_sec"]), {"decode", "stems", "structure", "chords", "midi", "listener", "total"})
        self.assertEqual(xray["analysis"]["mood_tags"], ["bright", "hopeful"])
        self.assertEqual(xray["dna_markdown"], dna)
        self.assertEqual(doc["title"], "Test Band - Loop Song")
        self.assertEqual(doc["moods"], ["bright", "hopeful"])
        self.assertIn("eguitar", doc["instruments"])
        self.assertIn("test band", doc["triggers"])
        self.assertIn("## Why It Hits", dna)
        self.assertNotIn("\u2014", json.dumps(xray, ensure_ascii=False) + dna)

    def test_off_stages_are_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            self._job(d, {"midi": "off", "listener": "off"})
            self.assertEqual(self._run(d), 0)
            prog = json.loads((Path(d) / "progress.json").read_text())
            xray = json.loads((Path(d) / "xray.json").read_text())
        status = {s["id"]: s["status"] for s in prog["stages"]}
        self.assertEqual((status["midi"], status["listener"]), ("skipped", "skipped"))
        self.assertEqual((xray["models_used"]["midi"], xray["models_used"]["listener"]), ("off", "off"))
        self.assertEqual((xray["midi_layers"], xray["analysis"]), ([], None))

    def test_fallback_surfaces_in_progress_and_xray(self):
        def librosa_fallback(*a, **kw):
            return fake_structure_run(*a, **kw) | {"backend": "librosa", "fallback": {
                "stage": "structure", "from": "allin1", "to": "librosa", "reason": "allin1 failed on mps"}}
        with tempfile.TemporaryDirectory() as d:
            self._job(d)
            self.assertEqual(self._run(d, librosa_fallback), 0)
            prog = json.loads((Path(d) / "progress.json").read_text())
            xray = json.loads((Path(d) / "xray.json").read_text())
        self.assertEqual(prog["fallbacks"], xray["fallbacks"])
        self.assertEqual(xray["fallbacks"][0]["to"], "librosa")
        self.assertEqual(xray["models_used"]["structure"], "librosa")

    def test_stage_error_writes_error_json(self):
        def broken(*a, **kw):
            raise StageError("stems", "bs-roformer separation failed on mps: boom")
        import workers.deconstruct_worker as w
        with tempfile.TemporaryDirectory() as d:
            self._job(d)
            with mock.patch.object(w.stems, "run", side_effect=broken):
                self.assertEqual(w.main([d]), 1)
            err = json.loads((Path(d) / "error.json").read_text())
            prog = json.loads((Path(d) / "progress.json").read_text())
            self.assertFalse((Path(d) / "xray.json").exists())
        self.assertEqual((err["stage"], err["cancelled"]), ("stems", False))
        self.assertIn("boom", err["error"])
        self.assertEqual(next(s for s in prog["stages"] if s["id"] == "stems")["status"], "error")

    def test_sigterm_cancels_cleanly(self):
        code = (
            "import sys, time; sys.path.insert(0, %r)\n"
            "import workers.deconstruct_worker as w\n"
            "def slow(*a, **kw):\n"
            "    open(sys.argv[1] + '/started', 'w').close(); time.sleep(60)\n"
            "w.stems.run = slow\n"
            "sys.exit(w.main([sys.argv[1]]))\n" % str(REPO))
        with tempfile.TemporaryDirectory() as d:
            self._job(d)
            p = subprocess.Popen([sys.executable, "-c", code, d], stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
            for _ in range(300):
                if (Path(d) / "started").exists():
                    break
                time.sleep(0.05)
            p.send_signal(signal.SIGTERM)
            p.wait(timeout=10)
            err = json.loads((Path(d) / "error.json").read_text())
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(err, {"error": "cancelled by user", "stage": "stems", "cancelled": True})


@unittest.skipUnless(HAS_AUDIO, "needs numpy and soundfile (the deconstruct env)")
class AudioIoTest(unittest.TestCase):
    def test_decode_uses_soundfile_without_touching_ffmpeg(self):
        import soundfile as sf
        from workers import deconstruct
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "song.flac"
            parts = synth_parts()
            sf.write(str(src), parts["guitar"].astype("float32"), 48000, format="FLAC")  # mono 48 kHz in
            with mock.patch.object(deconstruct.subprocess, "run", side_effect=AssertionError("ffmpeg called")):
                dur, sr, decoder = deconstruct.decode_to_wav(src, Path(d) / "mix.wav")
            info = sf.info(str(Path(d) / "mix.wav"))
        self.assertEqual((decoder, sr, info.samplerate, info.channels), ("soundfile", 44100, 44100, 2))
        self.assertAlmostEqual(dur, 4.0 * 44100 / 48000, places=2)

    def test_unreadable_container_with_broken_ffmpeg_is_one_clear_error(self):
        from workers import deconstruct
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "song.m4a"
            src.write_bytes(b"\x00\x00\x00\x20ftypM4A not audio libsndfile knows")
            broken = OSError("dyld: Library not loaded: libavdevice")
            with mock.patch.object(deconstruct, "ffmpeg_bin", return_value="ffmpeg"), \
                    mock.patch.object(deconstruct.subprocess, "run", side_effect=broken):
                with self.assertRaises(StageError) as cm:
                    deconstruct.decode_to_wav(src, Path(d) / "mix.wav")
        self.assertEqual(cm.exception.stage, "decode")
        self.assertIn("libavdevice", str(cm.exception))

    def test_stem_writer_makes_48k_opus_and_flac_with_soundfile(self):
        import numpy as np
        import soundfile as sf
        from workers import deconstruct
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(deconstruct.subprocess, "run", side_effect=AssertionError("ffmpeg called")):
            y = synth_parts()["bass"]
            meta = stems._write_stem("bass", np.stack([y, y]), 44100, Path(d), Path(d))
            ogg, flac = sf.info(str(Path(d) / "bass.ogg")), sf.info(str(Path(d) / "bass.flac"))
        self.assertEqual((ogg.format, ogg.subtype, ogg.samplerate, ogg.channels), ("OGG", "OPUS", 48000, 2))
        self.assertEqual((flac.format, flac.samplerate, flac.channels), ("FLAC", 48000, 2))
        self.assertEqual((meta["ogg"], meta["flac"]), ("stems/bass.ogg", "stems/bass.flac"))
        self.assertGreater(meta["active_ratio"], 0.9)

    def test_stem_writer_uses_ffmpeg_only_when_opus_write_fails(self):
        import numpy as np
        import soundfile as sf
        real_write = sf.write

        def no_opus(path, data, sr, **kw):
            if kw.get("subtype") == "OPUS":
                raise sf.LibsndfileError(0, "Opus not supported")
            return real_write(path, data, sr, **kw)

        def fake_ffmpeg(src, dst, bitrate="96k"):
            Path(dst).write_bytes(b"OggS")
        with tempfile.TemporaryDirectory() as d, mock.patch.object(sf, "write", side_effect=no_opus), \
                mock.patch.object(stems, "ffmpeg_encode_opus", side_effect=fake_ffmpeg) as enc:
            y = synth_parts()["bass"]
            stems._write_stem("bass", np.stack([y, y]), 44100, Path(d), Path(d))
            self.assertTrue((Path(d) / "bass.ogg").is_file())
        enc.assert_called_once()


FAKE_YOURMT3_CHILD = """
import json, sys
argv = sys.argv[1:]
assert argv[:2] == ["-m", "workers.deconstruct.midi"], argv
args = json.loads(open(argv[argv.index("--args") + 1]).read())
out = argv[argv.index("--out") + 1]
mode = args["stem_wavs"].get("mode_marker", "")
if "fail" in open(mode).read():
    json.dump({"ok": False, "error": "RuntimeError: MPS kernel failed"}, open(out, "w")); sys.exit(1)
print("MIDI_PROGRESS bass 0 1", flush=True)
layer = {"id": "midi-bass", "stem": "bass", "name": "Bass (MIDI)", "role": "bass", "instrument": "rockbass",
         "drumKit": None, "notes": [{"pitch": 40, "start": args["offset"] * args["bpm"] / 60, "dur": 1.0, "vel": 90}],
         "drumHits": []}
json.dump({"ok": True, "result": {"model": "fake-exp", "device": args["device"], "layers": [layer],
                                  "skipped_stems": [], "seen": sorted(args["stem_wavs"])}}, open(out, "w"))
"""


class YourMT3IsolatedEnvTest(unittest.TestCase):
    def _fake_python(self, d):
        py = Path(d) / "venv-yourmt3" / "bin" / "python"
        py.parent.mkdir(parents=True)
        py.write_text("#!" + sys.executable + "\n" + FAKE_YOURMT3_CHILD)
        py.chmod(0o755)
        return py

    def _stems(self, d, mode):
        marker = Path(d) / "mode.txt"
        marker.write_text(mode)
        bass = Path(d) / "bass.wav"
        bass.write_bytes(b"RIFF")
        return {"bass": str(bass), "mode_marker": str(marker)}

    def test_env_python_runs_transcription_as_subprocess(self):
        with tempfile.TemporaryDirectory() as d:
            py = self._fake_python(d)
            seen = []
            with mock.patch.dict(os.environ, {"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON": str(py)}), \
                    mock.patch.object(midi, "transcribe_layers", side_effect=AssertionError("ran in-process")):
                self.assertEqual(midi.yourmt3_python(), str(py))
                out = midi.run(self._stems(d, "ok"), [], STRUCTURE | {"beat_offset_sec": 0.5}, device="mps",
                               allow_fallback=False, on_stem=lambda *a: seen.append(a))
        self.assertEqual((out["backend"], out["env"], out["model"], out["device"]), ("yourmt3", "isolated", "fake-exp", "mps"))
        self.assertEqual(out["layers"][0]["notes"][0]["start"], 1.0)  # bpm and offset reached the child
        self.assertEqual(seen, [("bass", 0, 1)])                          # progress lines reached the worker
        self.assertEqual(midi._children, set())

    def test_child_failure_is_strict_or_explicit_fallback(self):
        bars = [{"bar": 1, "start_sec": 0.0, "end_sec": 2.0, "chord": "Am", "bass": "A"}]
        with tempfile.TemporaryDirectory() as d:
            py = self._fake_python(d)
            stems_in = self._stems(d, "fail")
            with mock.patch.dict(os.environ, {"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON": str(py)}):
                with self.assertRaises(StageError) as cm:
                    midi.run(stems_in, [], STRUCTURE, device="cpu", allow_fallback=False, chords_by_bar=bars)
                out = midi.run(stems_in, [], STRUCTURE, device="cpu", allow_fallback=True, chords_by_bar=bars)
        self.assertEqual(cm.exception.stage, "midi")
        self.assertIn("MPS kernel failed", str(cm.exception))
        self.assertEqual((out["backend"], out["fallback"]["to"]), ("chord-sketch", "chord-sketch"))

    def test_sibling_venv_is_discovered_and_own_python_is_not_delegated(self):
        with tempfile.TemporaryDirectory() as d:
            py = self._fake_python(d)
            main_venv = Path(d) / "deconstruct-venv"
            main_venv.mkdir()
            env = {k: v for k, v in os.environ.items() if k != "OVERTONE_DECONSTRUCT_YOURMT3_PYTHON"}
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(midi.sys, "prefix", str(main_venv)), \
                    mock.patch.object(midi.sys, "base_prefix", "/usr"):
                self.assertEqual(midi.yourmt3_python(), str(py))
            with mock.patch.dict(os.environ, {"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON": sys.executable}):
                self.assertIsNone(midi.yourmt3_python())
            with mock.patch.dict(os.environ, {"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON": str(Path(d) / "missing")}):
                with self.assertRaises(StageError):
                    midi.yourmt3_python()

    def test_child_entrypoint_writes_result_json(self):
        fake = {"model": "exp", "device": "cpu", "layers": [], "skipped_stems": ["piano"]}
        with tempfile.TemporaryDirectory() as d:
            args = Path(d) / "args.json"
            args.write_text(json.dumps({"stem_wavs": {}, "stems_meta": [], "bpm": 120, "offset": 0.0, "subdiv": 4,
                                        "device": "cpu", "mix_wav": None}))
            with mock.patch.object(midi, "transcribe_layers", return_value=fake) as tl:
                self.assertEqual(midi.main(["--args", str(args), "--out", str(Path(d) / "r.json")]), 0)
            ok = json.loads((Path(d) / "r.json").read_text())
            with mock.patch.object(midi, "transcribe_layers", side_effect=RuntimeError("no checkpoint")):
                self.assertEqual(midi.main(["--args", str(args), "--out", str(Path(d) / "e.json")]), 1)
            err = json.loads((Path(d) / "e.json").read_text())
        self.assertEqual(ok, {"ok": True, "result": fake})
        self.assertEqual(tl.call_args.args[:4], ({}, [], 120, 0.0))
        self.assertEqual(err, {"ok": False, "error": "RuntimeError: no checkpoint"})


class DeviceTest(unittest.TestCase):
    def test_allin1_runs_on_cpu_when_device_is_mps(self):
        import types
        seen = {}

        def analyze(paths=None, device="cpu", demix_dir=None, spec_dir=None, keep_byproducts=False, multiprocess=True,
                    model="harmonix-all", stems_input=None):
            seen["device"] = device
            return types.SimpleNamespace(bpm=120, beats=STRUCTURE["beats"], downbeats=STRUCTURE["downbeats"], segments=[])
        fake = types.SimpleNamespace(analyze=analyze, StemsInput=None)
        self.assertEqual((structure.allin1_device("mps"), structure.allin1_device("cuda")), ("cpu", "cuda"))
        with mock.patch.dict(sys.modules, {"allin1_infer": fake}), mock.patch.object(structure, "assemble",
                                                                                     side_effect=lambda b, d, *a, **k: {"device": d}):
            out = structure._run_allin1("mix.wav", tempfile.gettempdir(), 4.0, None, "mps")
        self.assertEqual((seen["device"], out["device"]), ("cpu", "cpu"))

    def test_free_memory_synchronizes_mps_before_emptying_cache(self):
        import types
        from workers import deconstruct
        calls = mock.Mock()
        mps = types.SimpleNamespace(synchronize=calls.synchronize, empty_cache=calls.empty_cache)
        fake_torch = types.SimpleNamespace(
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)), mps=mps,
            cuda=types.SimpleNamespace(is_available=lambda: False))
        with mock.patch.dict(sys.modules, {"torch": fake_torch}):
            deconstruct.free_torch_memory()
        self.assertEqual([c[0] for c in calls.mock_calls], ["synchronize", "empty_cache"])


class HygieneTest(unittest.TestCase):
    FILES = ["workers/deconstruct/__init__.py", "workers/deconstruct/stems.py", "workers/deconstruct/structure.py",
             "workers/deconstruct/chords.py", "workers/deconstruct/midi.py", "workers/deconstruct/listener.py",
             "workers/deconstruct_worker.py", "scripts/setup_deconstruct.py", "tests/test_deconstruct_worker.py"]

    def test_no_em_dash_or_private_paths(self):
        home, brew = "/" + "Users/", "/" + "opt/" + "homebrew"  # split so make check-leaks does not flag this line
        bad = re.compile(home + "|" + brew + r"|/home/[a-z]|\b192\.168\.\d+\.\d+")
        for rel in self.FILES:
            text = (REPO / rel).read_text(encoding="utf-8")
            self.assertNotIn("\u2014", text, rel)
            self.assertIsNone(bad.search(text), rel)


if __name__ == "__main__":
    unittest.main()
