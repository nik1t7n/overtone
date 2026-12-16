"""Producer parity for the FL-style studio: the drums-groove skill, the prompt documenting the new ops, compaction that
keeps drum sculpts, synth patches and hit rolls, and a critic that stays quiet about them.

Run: python3 -m unittest tests/test_fl_producer_parity.py
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import critic, prompt, skills  # noqa: E402

EM_DASH = chr(0x2014)


def drum_song(n_bars=8, pieces=None, synth=None):
    """A small song with a ride/ratchet drum layer and a synth_plugin lead, sized by n_bars."""
    hits = []
    for bar in range(n_bars):
        s = bar * 16
        hits += [{"step": s, "drum": "kick", "vel": 108}, {"step": s + 4, "drum": "snare", "vel": 112},
                 {"step": s + 7, "drum": "snare", "vel": 40}, {"step": s + 12, "drum": "snare", "vel": 116}]
        hits += [{"step": s + i, "drum": "ride", "vel": 84 if i % 4 == 0 else 62} for i in range(0, 16, 2)]
        hits.append({"step": s + 14, "drum": "ch", "vel": 70, "ratchet": 3, "offset": 0.1})
    chords = [57, 60, 64]
    notes = [{"pitch": chords[i % 3] + 12, "start": i * 0.5, "dur": 0.5, "vel": 70 + (i % 4) * 8} for i in range(n_bars * 8)]
    drums = {"id": "drums", "name": "Drums", "role": "drums", "instrument": "drums", "drumKit": "rock", "drumHits": hits}
    if pieces is not None:
        drums["drumPieces"] = pieces
    lead = {"id": "lead", "name": "Lead", "role": "lead", "instrument": "synth_plugin", "notes": notes}
    if synth is not None:
        lead["synth"] = synth
    return {"title": "t", "bpm": 120, "key": "A minor", "meter": "4/4",
            "sections": [{"id": "verse", "name": "Verse", "bars": n_bars // 2, "energy": 60},
                         {"id": "chorus", "name": "Chorus", "bars": n_bars - n_bars // 2, "energy": 90}],
            "layers": [drums, lead]}


class DrumsGrooveSkillTest(unittest.TestCase):
    def test_discovered_and_clean(self):
        found = {s["name"]: s for s in skills.discover_skills()}
        self.assertIn("drums-groove", found)
        text = (ROOT / "skills" / "drums-groove" / "SKILL.md").read_text(encoding="utf-8")
        self.assertNotIn(EM_DASH, text)
        body = found["drums-groove"]["body"]
        for needle in ("set_drum_piece", "ratchet", "ride", "indie", "synthwave", "orchestral", "trap808"):
            self.assertIn(needle, body)

    def test_picked_for_drum_requests_only(self):
        top = lambda m: [s["name"] for s in skills.select_skills(m, {})][:1]  # noqa: E731
        self.assertEqual(top("add ghost notes and a hi-hat roll"), ["drums-groove"])
        self.assertEqual(top("сделай сбивку и хай-хэт пожирнее"), ["drums-groove"])
        self.assertEqual(top("add drums"), [])  # a plain request stays generic


class PromptParityTest(unittest.TestCase):
    def test_prompt_documents_new_ops_and_kits(self):
        for needle in ('"op":"set_drum_piece"', '"op":"set_synth_patch"', "eqLow", "reverbType", "ratchet", "offset",
                       "ride", "synth_plugin", "3xOsc", "orchestral", "indie", "boom_bap", "cinematic"):
            self.assertIn(needle, prompt.PRODUCER_PROMPT, needle)
        self.assertNotIn(EM_DASH, prompt.PRODUCER_PROMPT)

    def test_turn_prompt_carries_pieces_and_synth(self):
        song = drum_song(2, pieces={"snare": {"kit": "synthwave", "room": 0.55}}, synth={"preset": "warm_juno"})
        text = prompt.build_prompt([{"role": "user", "content": "make the snare gated"}], song)
        self.assertIn('"drumPieces":{"snare":{"kit":"synthwave","room":0.55}}', text)
        self.assertIn('"synth":{"preset":"warm_juno"}', text)
        self.assertIn('"ratchet":3', text)

    def test_compact_small_song_unchanged(self):
        song = drum_song(2, pieces={"snare": {"kit": "synthwave", "tune": -2}}, synth={"preset": "warm_juno"})
        self.assertIs(prompt.compact_song_ir(song), song)

    def test_compact_big_song_keeps_pieces_synth_and_rolls(self):
        pieces = {"snare": {"kit": "synthwave", "tune": -2, "decay": 1, "muted": False}, "kick": {"tune": 0}}
        synth = {"preset": "acid_303", "filter": {"cutoff": 900, "resonance": 12}}
        c = prompt.compact_song_ir(drum_song(16, pieces=pieces, synth=synth))
        drums, lead = c["layers"]
        self.assertEqual(drums["drumPieces"], {"snare": {"kit": "synthwave", "tune": -2}})
        self.assertEqual(lead["synth"], synth)
        self.assertEqual(drums["hitsFormat"], "tuple[step,drum,vel,ratchet,offset]")
        self.assertIn([14, "ch", 70, 3, 0.1], drums["drumHits"])
        self.assertIn([0, "kick", 108, 1, 0], drums["drumHits"])

    def test_compact_plain_hits_keep_three_columns(self):
        song = drum_song(16)
        for h in song["layers"][0]["drumHits"]:
            h.pop("ratchet", None)
            h.pop("offset", None)
        drums = prompt.compact_song_ir(song)["layers"][0]
        self.assertEqual(drums["hitsFormat"], "tuple[step,drum,vel]")
        self.assertNotIn("drumPieces", drums)


class CriticParityTest(unittest.TestCase):
    def test_ride_ratchet_pieces_and_synth_plugin_raise_nothing(self):
        song = drum_song(8, pieces={"kick": {"kit": "house", "punch": 0.3}}, synth={"preset": "hyper_lead"})
        result = critic.critique_song_ir(song)
        self.assertEqual([i["kind"] for i in result["issues"]], [])
        self.assertEqual(result["score"], 100)

    def test_compacted_song_critiques_the_same(self):
        song = drum_song(16, synth={"preset": "supersaw"})
        self.assertEqual(critic.critique_song_ir(prompt.compact_song_ir(song))["issues"],
                         critic.critique_song_ir(song)["issues"])


if __name__ == "__main__":
    unittest.main()
