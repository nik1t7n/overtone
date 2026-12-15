import test from "node:test";
import assert from "node:assert/strict";
import { scoreToLayerNotes, richestVoice, partSections } from "../web/studio/song_ir.js";

// fromABC-shaped model: times in whole notes, 4/4 so one bar = 1 whole note = 4 beats.
const model = {
  meter: "4/4",
  voices: [
    { head: 'name="Lead"', notes: [{ pitch: 64, start: 2, dur: 0.25 }, { pitch: 67, start: 2.25, dur: 0.5 }, { pitch: 69, start: 3.5, dur: 1 }] },
    { head: "", notes: [] },
    { head: 'snm="Bs."', notes: [{ pitch: 40, start: 2.5, dur: 1 }] },
  ],
};

test("leading empty bars are dropped for every voice by the same amount", () => {
  const v = scoreToLayerNotes(model);
  assert.equal(v.length, 2);
  assert.deepEqual(v[0], { idx: 0, name: "Lead", notes: [{ pitch: 64, start: 0, dur: 1, vel: 96 }, { pitch: 67, start: 1, dur: 2, vel: 96 }, { pitch: 69, start: 6, dur: 4, vel: 96 }] });
  assert.deepEqual(v[1], { idx: 2, name: "Bs", notes: [{ pitch: 40, start: 2, dur: 4, vel: 96 }] });
  assert.equal(richestVoice(v).name, "Lead");
});

test("a first note mid-bar keeps its place in the bar", () => {
  const v = scoreToLayerNotes({ meter: "3/4", voices: [{ notes: [{ pitch: 60, start: 1.75 + 0.25, dur: 0.25 }] }] });
  // 3/4 bar = 3 beats; first note at beat 8 -> bar 3 starts at beat 6 -> lands on beat 2 of bar 1
  assert.equal(v[0].notes[0].start, 2);
});

test("lengthBeats drops notes past the song and cuts the last one to fit", () => {
  const v = scoreToLayerNotes(model, { lengthBeats: 8 });
  assert.deepEqual(v[0].notes.map((n) => [n.start, n.dur]), [[0, 1], [1, 2], [6, 2]]);
  assert.equal(scoreToLayerNotes(model, { lengthBeats: 0.5 })[1], undefined);
});

test("no notes, no voices", () => {
  assert.deepEqual(scoreToLayerNotes({ voices: [{ notes: [] }] }), []);
  assert.deepEqual(partSections(6), [{ id: "part-1", name: "Part 1", bars: 6 }]);
  assert.deepEqual(partSections(26).map((s) => s.bars), [8, 8, 10]);
});
