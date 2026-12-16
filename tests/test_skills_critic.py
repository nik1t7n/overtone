"""Producer skills, the music self-critic, the prompt blocks they feed, and the studio endpoints around them.

Run: python3 -m unittest discover -s tests -p "test_*.py"
"""
import http.client
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import critic, prompt, skills, studio_server  # noqa: E402

EXPECTED = {"j-rock-anime", "soviet-post-punk", "stadium-90s-pop", "lofi-hiphop", "parody-cover", "mixing-mastering", "drums-groove"}
EM_DASH = chr(0x2014)


# ---------------------------------------------------------------- songs for the critic
def chord_arp(chords, bars, start=0.0, vel=80):
    out = []
    for b in range(bars):
        ch = chords[b % len(chords)]
        out += [{"pitch": ch[i % len(ch)], "start": start + b * 4 + i * 0.5, "dur": 0.5, "vel": vel} for i in range(8)]
    return out


ROOTS = [44, 46, 43, 48]                                       # Ab Bb G C in the bass
CHORDS = [[68, 72, 75, 79], [70, 74, 77], [67, 70, 74], [72, 75, 79]]  # Abmaj7 Bb Gm Cm, all above C3


def good_song():
    return {
        "key": "Eb major", "meter": "4/4", "bpm": 170,
        "sections": [{"id": "intro", "name": "Intro", "bars": 4, "energy": 35},
                     {"id": "verse", "name": "Verse", "bars": 8, "energy": 60},
                     {"id": "chorus", "name": "Chorus", "bars": 8, "energy": 95}],
        "layers": [
            {"id": "piano", "role": "chords", "instrument": "piano", "volume": 0.8, "notes": chord_arp(CHORDS, 20)},
            {"id": "bass", "role": "bass", "instrument": "bass", "volume": 0.8,
             "notes": [{"pitch": ROOTS[b % 4], "start": b * 4 + i, "dur": 1, "vel": 90}
                       for b in range(20) for i in range(4)]},
            {"id": "drums", "role": "drums", "instrument": "drums", "volume": 0.8,
             "drumHits": [{"step": s, "drum": "kick", "vel": 100} for s in range(0, 320, 4)]},
        ],
    }


def kinds(result):
    return {i["kind"] for i in result["issues"]}


# ---------------------------------------------------------------- skills
class SkillFilesTest(unittest.TestCase):
    def test_six_skills_exist_and_are_clean(self):
        files = sorted((ROOT / "skills").glob("*/SKILL.md"))
        self.assertEqual({f.parent.name for f in files}, EXPECTED)
        for f in files:
            text = f.read_text(encoding="utf-8")
            self.assertNotIn(EM_DASH, text, f)
            meta, body = skills.parse_frontmatter(text)
            self.assertEqual(meta["name"], f.parent.name)
            self.assertGreater(len(meta["description"]), 40, f)
            self.assertIsInstance(meta["triggers"], list)
            self.assertGreaterEqual(len(meta["triggers"]), 8, f)
            self.assertTrue(any(any("Ѐ" <= ch <= "ӿ" for ch in t) for t in meta["triggers"]),
                            f"{f}: needs Russian triggers")
            self.assertLessEqual(len(body.split()), 520, f)
            self.assertTrue(body.startswith("# "), f)

    def test_discover_and_meta(self):
        found = skills.discover_skills()
        self.assertEqual({s["name"] for s in found}, EXPECTED)
        meta = skills.list_skills_meta()
        self.assertEqual([m["name"] for m in meta], sorted(EXPECTED))
        self.assertEqual(set(meta[0]), {"name", "description", "triggers", "chars"})

    def test_frontmatter_subset(self):
        meta, body = skills.parse_frontmatter('---\nname: "x"\ntriggers:\n  - one\n  - "two, three"\n'
                                              "description: d\n---\nBody\n")
        self.assertEqual(meta, {"name": "x", "triggers": ["one", "two, three"], "description": "d"})
        self.assertEqual(body, "Body")
        self.assertEqual(skills.parse_frontmatter("no frontmatter"), ({}, "no frontmatter"))

    def test_custom_dir_and_missing_dir(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "tango"))
            Path(d, "tango", "SKILL.md").write_text("---\nname: tango\ndescription: d\ntriggers: [танго, tango]\n"
                                                    "---\n# Tango\nbandoneon\n", encoding="utf-8")
            with mock.patch.dict(os.environ, {"OVERTONE_SKILLS_DIR": d}):
                self.assertEqual([s["name"] for s in skills.discover_skills()], ["tango"])
                self.assertEqual([s["name"] for s in skills.select_skills("сыграй танго", {})], ["tango"])
        self.assertEqual(skills.discover_skills(os.path.join(ROOT, "no-such-dir")), [])


class SelectSkillsTest(unittest.TestCase):
    def top(self, message, song=None, history=None):
        picked = skills.select_skills(message, song, history)
        return picked[0]["name"] if picked else None

    def test_english(self):
        self.assertEqual(self.top("make it sound like RADWIMPS"), "j-rock-anime")
        self.assertEqual(self.top("a Kino style post-punk bassline"), "soviet-post-punk")
        self.assertEqual(self.top("Michael Jackson new jack swing groove"), "stadium-90s-pop")
        self.assertEqual(self.top("chill lofi beat for studying"), "lofi-hiphop")
        self.assertEqual(self.top("write a parody with new lyrics"), "parody-cover")
        self.assertEqual(self.top("the low end is muddy, fix the mix"), "mixing-mastering")

    def test_russian(self):
        self.assertEqual(self.top("сделай как у Цоя, группа крови"), "soviet-post-punk")
        self.assertEqual(self.top("хочу аниме опенинг как радвимпс"), "j-rock-anime")
        self.assertEqual(self.top("спокойная ночь, дождь за окном"), "lofi-hiphop")
        self.assertEqual(self.top("лоуфай бит"), "lofi-hiphop")
        self.assertEqual(self.top("сделай кавер, пародию на эту песню"), "parody-cover")
        self.assertEqual(self.top("сведение: бас мутный"), "mixing-mastering")
        self.assertEqual(self.top("припев слишком тихий"), "mixing-mastering")

    def test_song_and_history_count(self):
        song = {"vibeDna": {"style": "dusty lo-fi hip hop with Rhodes"}, "layers": []}
        self.assertEqual(self.top("add drums", song), "lofi-hiphop")
        self.assertEqual(self.top("add drums", None, [{"role": "user", "content": "kino vibe please"}]),
                         "soviet-post-punk")
        self.assertIsNone(self.top("add drums"))
        self.assertIsNone(self.top(""))
        # the message outranks the song's own style
        self.assertEqual(self.top("now a parody cover", song), "parody-cover")

    def test_short_triggers_match_whole_words(self):
        self.assertEqual(self.top("MJ style beat"), "stadium-90s-pop")
        self.assertIsNone(self.top("mjolnir sounds"))

    def test_budget(self):
        both = skills.select_skills("j-rock chorus lift and a muddy mix", {})
        self.assertEqual({s["name"] for s in both}, {"j-rock-anime", "mixing-mastering"})
        self.assertLessEqual(sum(len(s["body"]) for s in both), 4200)
        for cap in (300, 1200, 2600):
            picked = skills.select_skills("j-rock chorus lift and a muddy mix", {}, max_chars=cap)
            self.assertTrue(picked)
            self.assertLessEqual(sum(len(s["body"]) for s in picked), cap)
        self.assertEqual(skills.select_skills("radwimps", {}, max_chars=0), [])
        self.assertEqual(len(skills.select_skills("radwimps kino lofi parody mix", {}, max_skills=1)), 1)


# ---------------------------------------------------------------- critic
class CriticTest(unittest.TestCase):
    def test_clean_song_scores_high(self):
        r = critic.critique_song_ir(good_song())
        self.assertEqual(r["issues"], [])
        self.assertEqual(r["score"], 100)
        self.assertTrue(r["ok"])
        self.assertIn("0 clashes", r["summary"])
        self.assertNotIn(EM_DASH, r["summary"])

    def test_low_end_mud(self):
        song = good_song()
        song["layers"].append({"id": "pad", "role": "chords", "instrument": "pad", "volume": 0.6,
                               "notes": [{"pitch": p, "start": b * 4, "dur": 4, "vel": 70}
                                         for b in range(20) for p in (39, 43, 46)]})  # Eb major triad under C3
        r = critic.critique_song_ir(song)
        self.assertEqual(kinds(r), {"mud"})
        self.assertEqual(r["issues"][0]["layer"], "pad")
        self.assertLess(r["score"], 100)

    def test_semitone_clash_and_out_of_scale(self):
        song = good_song()
        song["layers"].append({"id": "lead", "role": "lead", "instrument": "synth", "volume": 0.7,
                               "notes": [{"pitch": ROOTS[b % 4] + 25, "start": b * 4, "dur": 2, "vel": 90}
                                         for b in range(20)]})  # a minor 9th over every bass root
        r = critic.critique_song_ir(song)
        self.assertIn("clash", kinds(r))
        self.assertIn("out_of_scale", kinds(r))
        self.assertGreaterEqual(r["clashes"], 20)
        self.assertFalse(r["ok"])
        self.assertEqual(r["issues"][0]["kind"], "clash")  # high severity first

    def test_major_seventh_over_bass_is_not_a_clash(self):
        song = good_song()
        song["layers"].append({"id": "lead", "role": "lead", "volume": 0.7,
                               "notes": [{"pitch": 55, "start": b * 4, "dur": 2, "vel": 90} for b in range(0, 20, 4)]})
        self.assertNotIn("clash", kinds(critic.critique_song_ir(song)))  # G over Ab is a major 7th

    def test_flat_energy(self):
        song = good_song()
        for s in song["sections"]:
            s["energy"] = 60
        self.assertEqual(kinds(critic.critique_song_ir(song)), {"flat_energy"})
        for s in song["sections"]:
            s["energy"] = 0.6  # 0..1 scale too
        self.assertEqual(kinds(critic.critique_song_ir(song)), {"flat_energy"})
        for s in song["sections"]:
            del s["energy"]  # inferred from density x velocity: the same loop everywhere is flat
        self.assertEqual(kinds(critic.critique_song_ir(song)), {"flat_energy"})

    def test_empty_silent_and_clipping(self):
        song = good_song()
        song["layers"].append({"id": "ghost", "instrument": "piano", "volume": 0.8, "notes": []})
        song["layers"][0]["volume"] = 0
        self.assertEqual(kinds(critic.critique_song_ir(song)), {"empty_layer", "silent_layer"})
        loud = good_song()
        for i in range(5):
            loud["layers"].append({"id": f"dbl{i}", "role": "chords", "volume": 1.0, "notes": chord_arp(CHORDS, 20)})
        self.assertIn("clipping", kinds(critic.critique_song_ir(loud)))
        muted = good_song()
        for i in range(5):
            muted["layers"].append({"id": f"m{i}", "volume": 1.0, "muted": True, "notes": chord_arp(CHORDS, 20)})
        self.assertNotIn("clipping", kinds(critic.critique_song_ir(muted)))

    def test_tuples_stems_and_junk(self):
        song = prompt.compact_song_ir(good_song())  # 240 events: notes and hits arrive as tuples
        self.assertEqual(song["layers"][0]["notesFormat"], "tuple[pitch,start,dur,vel]")
        self.assertEqual(critic.critique_song_ir(song)["issues"], [])
        song["sections"] = [[x[0], x[1], x[2], 60] for x in song["sections"]]  # tuple sections are read too
        self.assertEqual(kinds(critic.critique_song_ir(song)), {"flat_energy"})
        stems = {"sections": [], "layers": [{"id": "vocals", "sourceMode": "stem", "kind": "stem", "volume": 0.8}]}
        self.assertEqual(critic.critique_song_ir(stems)["issues"], [])
        self.assertTrue(critic.critique_song_ir(None)["ok"])
        self.assertTrue(critic.critique_song_ir({"layers": [None, 3, {"id": "x", "notes": [{"pitch": "?"}]}]}))

    def test_parse_key(self):
        self.assertEqual(critic.parse_key("F# minor")[0], 6)
        self.assertEqual(critic.parse_key("Eb major")[0], 3)
        self.assertIn(11, critic.parse_key("C minor")[1])     # raised 7th allowed in minor
        self.assertNotIn(10, critic.parse_key("C major")[1])
        self.assertIn(10, critic.parse_key("C mixolydian")[1])
        self.assertIsNone(critic.parse_key(""))

    def test_fast(self):
        song = good_song()
        for i in range(8):  # about 2000 notes
            song["layers"].append({"id": f"x{i}", "role": "chords", "volume": 0.2, "notes": chord_arp(CHORDS, 20)})
        t = time.perf_counter()
        critic.critique_song_ir(song)
        self.assertLess((time.perf_counter() - t) * 1000, 50)  # well under 10 ms on a laptop; loose for CI


# ---------------------------------------------------------------- prompt
class PromptBlocksTest(unittest.TestCase):
    def test_music_ops_documented(self):
        for op in ("apply_chord_progression", "generate_bassline", "generate_drum_groove", "set_section_energy",
                   "set_bus", "set_layer_fx", "apply_groove"):
            self.assertIn(f'"op":"{op}"', prompt.PRODUCER_PROMPT)
        for word in ("staccato_funk", "post_punk", "stadium_90s", "sub_duck", "<active-skills>", "<critic>"):
            self.assertIn(word, prompt.PRODUCER_PROMPT)
        self.assertNotIn(EM_DASH, prompt.PRODUCER_PROMPT)

    def test_blocks_only_when_present(self):
        bare = prompt.build_prompt([{"role": "user", "content": "hi"}], {"bpm": 90})
        self.assertNotIn("<active-skills>", bare)
        self.assertNotIn("<critic>", bare)
        clean = critic.critique_song_ir(good_song())
        self.assertNotIn("<critic>", prompt.build_prompt([], good_song(), critic=clean))
        picked = skills.select_skills("радвимпс", {})
        song = good_song()
        for s in song["sections"]:
            s["energy"] = 50
        p = prompt.build_prompt([{"role": "user", "content": "радвимпс"}], song, skills=picked,
                                critic=critic.critique_song_ir(song))
        self.assertIn("<active-skills>\n### skill: j-rock-anime\n# J-rock anime", p)
        self.assertIn("<critic>\nscore 90/100", p)
        self.assertIn("energy barely moves", p)
        self.assertLess(p.index("</active-skills>"), p.index("<conversation>"))


# ---------------------------------------------------------------- studio endpoints
class StudioSkillsEndpointsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = studio_server.StudioServer(studio_server.Settings(host="127.0.0.1", port=0))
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

    def test_skills_endpoint(self):
        status, headers, data = self.request("GET", "/api/skills")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers["Content-Type"])
        self.assertEqual({s["name"] for s in json.loads(data)["skills"]}, EXPECTED)

    def test_soundfont_absent(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(studio_server, "SOUNDFONT_DIR", d), \
                mock.patch.dict(os.environ, {"OVERTONE_SOUNDFONT": ""}):
            status, headers, data = self.request("GET", "/api/soundfont")
            self.assertEqual(status, 404)
            self.assertIn("application/json", headers["Content-Type"])
            self.assertIn("error", json.loads(data))
            caps = json.loads(self.request("GET", "/api/vibe/capabilities")[2])
            self.assertEqual(caps["soundfont"], {"ready": False, "name": None, "bytes": 0})
        with mock.patch.dict(os.environ, {"OVERTONE_SOUNDFONT": "/nonexistent/x.sf2"}):
            self.assertEqual(self.request("HEAD", "/api/soundfont")[0], 404)

    def test_soundfont_present(self):
        body = b"RIFF" + os.urandom(70000) + b"sfbk"
        with tempfile.TemporaryDirectory() as d, mock.patch.object(studio_server, "SOUNDFONT_DIR", d), \
                mock.patch.dict(os.environ, {"OVERTONE_SOUNDFONT": ""}):
            Path(d, "notes.txt").write_text("not a soundfont")
            Path(d, "Tiny.sf3").write_bytes(body)
            status, headers, data = self.request("GET", "/api/soundfont")
            self.assertEqual(status, 200)
            self.assertEqual(data, body)
            self.assertEqual(headers["Content-Type"], "application/octet-stream")
            self.assertEqual(headers["Cache-Control"], "public, max-age=604800")
            self.assertEqual(headers["Content-Length"], str(len(body)))
            etag = headers["ETag"]
            status, headers, data = self.request("HEAD", "/api/soundfont")
            self.assertEqual((status, data, headers["Content-Length"], headers["ETag"]), (200, b"", str(len(body)), etag))
            self.assertEqual(self.request("GET", "/api/soundfont", headers={"If-None-Match": etag})[:3:2], (304, b""))
            caps = json.loads(self.request("GET", "/api/vibe/capabilities")[2])
            self.assertEqual(caps["soundfont"], {"ready": True, "name": "Tiny.sf3", "bytes": len(body)})
            # OVERTONE_SOUNDFONT wins over the folder
            other = Path(d, "elsewhere.sf2")
            other.write_bytes(b"RIFF1234")
            with mock.patch.dict(os.environ, {"OVERTONE_SOUNDFONT": str(other)}):
                self.assertEqual(self.request("GET", "/api/soundfont")[2], b"RIFF1234")

    def chat(self, messages, song):
        seen = {}

        def fake(system, user, cfg=None):
            seen["user"] = user
            yield "Kept it locked."
            yield '\n```song-patch\n{"message":"lift","ops":[{"op":"set_section_energy","sectionId":"chorus","energy":95}]}\n```'
        with mock.patch.object(studio_server.llm, "stream_chat", fake):
            status, _, data = self.request("POST", "/api/vibe/chat",
                                           body=json.dumps({"messages": messages, "songIr": song}).encode())
        self.assertEqual(status, 200)
        events = [(b.split("\n", 1)[0][7:], json.loads(b.split("\n", 1)[1][6:]))
                  for b in data.decode().split("\n\n") if b.startswith("event: ")]
        return events, seen["user"]

    def test_chat_traces_skills_and_critic(self):
        song = good_song()
        song["layers"].append({"id": "pad", "role": "chords", "volume": 0.6,
                               "notes": [{"pitch": p, "start": b * 4, "dur": 4, "vel": 70}
                                         for b in range(20) for p in (39, 43, 46)]})
        events, user_prompt = self.chat([{"role": "user", "content": "сделай припев как у радвимпс"}], song)
        names = [e for e, _ in events]
        self.assertEqual(names[0], "status")
        traces = [d for e, d in events if e == "trace"]
        steps = [t["step"] for t in traces]
        self.assertIn("Loaded skill: j-rock-anime", steps)
        self.assertIn("Loaded skill: mixing-mastering", steps)
        critic_trace = next(t for t in traces if t["kind"] == "critic")
        self.assertTrue(critic_trace["step"].startswith("Critic: score 90 · 0 clashes"))
        self.assertEqual(critic_trace["issues"], ["mud"])
        # skill and critic traces arrive before the first text, the result trace after the last block
        self.assertLess(names.index("trace"), names.index("delta"))
        self.assertEqual(traces[-1]["kind"], "result")
        self.assertGreater(names.index("patch"), names.index("delta"))
        self.assertEqual(names[-2:], ["trace", "done"])
        self.assertEqual(events[-1][1]["skills"], ["j-rock-anime", "mixing-mastering"])
        self.assertIn("<active-skills>", user_prompt)
        self.assertIn("<critic>", user_prompt)
        for _, d in events:
            self.assertNotIn(EM_DASH, json.dumps(d, ensure_ascii=False))

    def test_chat_clean_song_has_no_critic_block(self):
        events, user_prompt = self.chat([{"role": "user", "content": "add a bridge"}], good_song())
        traces = [d for e, d in events if e == "trace"]
        self.assertEqual([t["kind"] for t in traces], ["critic", "prompt", "result"])
        self.assertIn("score 100", traces[0]["step"])
        self.assertNotIn("<critic>", user_prompt)
        self.assertNotIn("<active-skills>", user_prompt)


if __name__ == "__main__":
    unittest.main()
