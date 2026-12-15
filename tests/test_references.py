"""Tests for fast song-anatomy reference retrieval (server/references.py) and factual critic telemetry."""
import time
import unittest

from server import critic, prompt, references


class ReferencesTest(unittest.TestCase):
    def test_discovers_breakdowns_and_retrieves_fast(self):
        meta = references.list_breakdowns_meta()
        self.assertGreaterEqual(len(meta), 8)
        t0 = time.perf_counter()
        hits = references.select_breakdowns("сделай мне пианино в стиле radwimps grand escape")
        dt_ms = (time.perf_counter() - t0) * 1000
        self.assertLess(dt_ms, 50.0, f"retrieval took {dt_ms:.1f}ms")
        self.assertTrue(hits)
        self.assertEqual(hits[0]["name"], "radwimps-shinkai-piano")

    def test_diverse_moods_and_languages_match_right_breakdowns(self):
        cases = [
            ("веселый игривый фанк грув для игры", "playful-whimsical-groove"),
            ("нежное ностальгическое пианино как у хисаиси гибли", "ghibli-hisaishi-lyrical"),
            ("соло гитара в стиле спокойная ночь кино", "kino-soviet-postpunk"),
            ("minimalist emotional piano like ludovico einaudi", "einaudi-cinematic-minimalism"),
            ("warm neo-soul rhodes chords like tom misch", "neosoul-lofi-keys"),
        ]
        for query, expected in cases:
            hits = references.select_breakdowns(query)
            self.assertTrue(hits, f"no hit for: {query}")
            self.assertEqual(hits[0]["name"], expected, f"query={query!r} got {[h['name'] for h in hits]}")

    def test_pure_ui_question_returns_empty_and_prompt_embeds_refs(self):
        self.assertEqual(references.select_breakdowns("how do I export an mp3?"), [])
        hits = references.select_breakdowns("grand escape radwimps piano")
        text = prompt.build_prompt([{"role": "user", "content": "grand escape piano"}], {"bpm": 92}, references=hits)
        self.assertIn("<reference-breakdowns>", text)
        self.assertIn("broken 10ths", text)

    def test_critic_profile_is_factual_without_hardcoded_penalties(self):
        ir = {
            "bpm": 92, "key": "Eb major", "meter": "4/4",
            "sections": [{"id": "a", "name": "Intro", "bars": 2, "energy": 40},
                         {"id": "b", "name": "Chorus", "bars": 2, "energy": 90}],
            "layers": [{"id": "piano", "name": "Piano", "instrument": "piano", "volume": 0.8,
                        "notes": [{"pitch": 63, "start": i, "dur": 1, "vel": 70} for i in range(16)]}],
        }
        res = critic.critique_song_ir(ir)
        self.assertEqual(res["score"], 100)
        self.assertEqual(len(res["profile"]), 1)
        self.assertEqual(res["profile"][0]["vel"], "70..70")
        self.assertEqual(prompt._critic_text(res), "")
        self.assertIn("Factual observations", prompt._snapshot_text(res))


if __name__ == "__main__":
    unittest.main()
