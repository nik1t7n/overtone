# Checks server.prompt.compact_song_ir. Run: python3 tests/compact_song_ir_test.py
import json, os, random, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from server.prompt import compact_song_ir
random.seed(7)
def notes(n, lo, hi): return [{"pitch": random.randint(lo, hi), "start": round(i * 0.5, 4), "dur": 0.5, "vel": random.randint(60, 110)} for i in range(n)]
base = {"title": "T", "bpm": 120, "key": "A minor", "meter": "4/4", "lyrics": "la la", "mixSource": "all",
        "vibeDna": {"mood": "dark"}, "sections": [{"id": "a", "name": "Verse", "bars": 25}, {"id": "b", "name": "Chorus", "bars": 25}]}
hdr = lambda i, inst: {"id": i, "name": i, "instrument": inst, "volume": 0.8, "muted": False, "locked": False, "promptPhrase": inst}
# 600 events over three layers: tuples only, nothing dropped
ir = {**base, "layers": [{**hdr("lead", "piano"), "notes": notes(200, 60, 84), "drumHits": []},
                         {**hdr("bass", "bass"), "notes": notes(200, 28, 48), "drumHits": []},
                         {**hdr("drums", "drums"), "notes": [], "drumHits": [{"step": i, "drum": "kick", "vel": 100} for i in range(200)]}]}
full, c = json.dumps(ir, separators=(",", ":")), compact_song_ir(ir)
small = json.dumps(c, separators=(",", ":"))
cut = 1 - len(small) / len(full)
assert cut > 0.55, cut
for k in base: assert c[k] == ir[k], k
for a, b in zip(ir["layers"], c["layers"]):
    for k in hdr("x", "y"): assert a[k] == b[k], k
    assert len(a["notes"]) + len(a["drumHits"]) == len(b["notes"]) + len(b["drumHits"])
    assert all([n["pitch"], n["start"], n["dur"], n["vel"]] == t for n, t in zip(a["notes"], b["notes"]))
# one 400-note layer: first 160 kept, summary covers all 400
big = {**base, "layers": [{**hdr("lead", "piano"), "notes": notes(400, 55, 79), "drumHits": []}]}
cb = compact_song_ir(big)["layers"][0]
assert cb["truncated"] and len(cb["notes"]) == 160 and cb["summary"]["total"] == 400
assert sum(cb["summary"]["bySection"].values()) == 400 and cb["summary"]["pitchRange"] == [min(n["pitch"] for n in big["layers"][0]["notes"]), max(n["pitch"] for n in big["layers"][0]["notes"])]
# small songs untouched
tiny = {**base, "layers": [{**hdr("lead", "piano"), "notes": notes(100, 60, 72), "drumHits": []}]}
assert compact_song_ir(tiny) is tiny
print(f"600 events: {len(full)} -> {len(small)} chars, {cut:.0%} smaller; 400-note layer -> 160 + summary {cb['summary']['bySection']}; small song unchanged")
