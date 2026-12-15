// Song IR atomic ops: node --test test/song_ir.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, normalize, songIrToCaption, sectionSpans, transposeKey, findSection } from "../web/studio/song_ir.js";

// 4/4, sections A (2 bars = 8 beats), B (2 bars), C (1 bar): A 0-8, B 8-16, C 16-20.
function song(extra = {}) {
  return normalize({
    title: "T", bpm: 100, key: "C major", meter: "4/4",
    sections: [{ id: "a", name: "A", bars: 2 }, { id: "b", name: "B", bars: 2 }, { id: "c", name: "C", bars: 1 }],
    layers: [
      { id: "lead", name: "Lead", role: "melody", instrument: "piano", notes: [
        { pitch: 60, start: 0, dur: 1, vel: 80 }, { pitch: 64, start: 2.1, dur: 1, vel: 80 },
        { pitch: 67, start: 8, dur: 2, vel: 80 }, { pitch: 72, start: 16, dur: 1, vel: 80 }] },
      { id: "keys", name: "Keys", role: "chords", instrument: "piano", notes: [
        { pitch: 48, start: 0, dur: 4, vel: 70 }, { pitch: 72, start: 0, dur: 4, vel: 70 }, { pitch: 50, start: 8, dur: 4, vel: 70 }] },
      { id: "drums", name: "Drums", role: "drums", drumKit: "lofi", drumHits: [
        { step: 0, drum: "kick", vel: 100 }, { step: 4, drum: "snare", vel: 100 }, { step: 33, drum: "kick", vel: 100 }] },
      { id: "stem-bass", name: "Bass", sourceMode: "stem", stemUrl: "/x", duration: 10 },
    ],
    ...extra,
  });
}
const run = (ir, ...ops) => applyPatch(ir, { ops });
const layer = (ir, id) => ir.layers.find((l) => l.id === id);
const pitches = (ir, id) => layer(ir, id).notes.map((n) => n.pitch);
const starts = (ir, id) => layer(ir, id).notes.map((n) => +n.start.toFixed(4));
const steps = (ir) => layer(ir, "drums").drumHits.map((h) => `${h.step}${h.drum[0]}`);

test("lyrics: normalized, set_lyrics and set_meta, caption drops instrumental", () => {
  const base = song();
  assert.equal(base.lyrics, "");
  assert.match(songIrToCaption(base), /instrumental$/);
  const r = run(base, { op: "set_lyrics", lyrics: "[verse]\nhello" });
  assert.equal(r.ir.lyrics, "[verse]\nhello");
  assert.doesNotMatch(songIrToCaption(r.ir), /instrumental/);
  assert.deepEqual(r.badges.map((b) => b.text), ["Lyrics"]);
  assert.equal(run(base, { op: "set_meta", lyrics: "la la" }).ir.lyrics, "la la");
  assert.equal(normalize({ lyrics: "x".repeat(9000) }).lyrics.length, 8000);
  assert.match(songIrToCaption(run(r.ir, { op: "set_lyrics", lyrics: "   " }).ir), /instrumental$/);
});

test("transpose: one layer, section only, clamps, ignores drums and stems", () => {
  const r = run(song(), { op: "transpose", layerId: "lead", semitones: 2, sectionId: "b" });
  assert.deepEqual(pitches(r.ir, "lead"), [60, 64, 69, 72]);
  assert.equal(r.ir.key, "C major");
  const hi = run(song(), { op: "transpose", layerId: "lead", semitones: 100 });
  assert.ok(pitches(hi.ir, "lead").every((p) => p === 127));
  assert.equal(run(song(), { op: "transpose", layerId: "drums", semitones: 2 }).skipped[0].reason, "drum layer has no pitches");
  assert.equal(run(song(), { op: "transpose", layerId: "stem-bass", semitones: 2 }).skipped[0].reason, "studio audio has no notes");
  assert.equal(run(song(), { op: "transpose", layerId: "lead", semitones: 0 }).applied.length, 0);
});

test("transpose: whole song moves the key, bar range does not", () => {
  const r = run(song(), { op: "transpose", semitones: -3 });
  assert.deepEqual(pitches(r.ir, "keys"), [45, 69, 47]);
  assert.equal(r.ir.key, "A major");
  assert.equal(run(song(), { op: "transpose", layerId: "all", semitones: 1 }).ir.key, "Db major");
  assert.equal(run(song(), { op: "transpose", semitones: 1, updateKey: false }).ir.key, "C major");
  const bars = run(song(), { op: "transpose", semitones: 12, startBar: 2, endBar: 4 });
  assert.deepEqual(pitches(bars.ir, "lead"), [60, 64, 79, 72]);
  assert.equal(bars.ir.key, "C major");
  assert.equal(transposeKey("A minor", 4), "C# minor");
  assert.equal(transposeKey("F# minor", -1), "F minor");
  assert.equal(transposeKey("Bb major", 2), "C major");
});

test("transpose: a locked layer is kept and the key stays", () => {
  const ir = song(); layer(ir, "lead").locked = true;
  const r = run(ir, { op: "transpose", semitones: 2 });
  assert.deepEqual(pitches(r.ir, "lead"), [60, 64, 67, 72]);
  assert.deepEqual(pitches(r.ir, "keys"), [50, 74, 52]);
  assert.equal(r.ir.key, "C major");
  assert.ok(r.badges.some((b) => b.kind === "lock" && b.text === "Kept Lead"));
  assert.ok(r.skipped.some((s) => /key kept/.test(s.reason)));
  const forced = applyPatch(ir, { overrideLocked: true, ops: [{ op: "transpose", semitones: 2 }] });
  assert.deepEqual(pitches(forced.ir, "lead"), [62, 66, 69, 74]);
  assert.equal(forced.ir.key, "D major");
});

test("scale_time: half-time inside a section clips at its end; double-time compresses", () => {
  const half = run(song(), { op: "scale_time", layerId: "lead", factor: 2, sectionId: "a" });
  assert.deepEqual(starts(half.ir, "lead"), [0, 4.2, 8, 16]);
  assert.equal(layer(half.ir, "lead").notes[0].dur, 2);
  assert.equal(layer(half.ir, "lead").notes[1].dur, 2);
  const dbl = run(song(), { op: "scale_time", layerId: "lead", factor: 0.5 });
  assert.deepEqual(starts(dbl.ir, "lead"), [0, 1.05, 4, 8]);
  const cut = run(song(), { op: "scale_time", layerId: "lead", factor: 4, sectionId: "a" });
  assert.deepEqual(starts(cut.ir, "lead"), [0, 8, 16]);
  assert.ok(layer(cut.ir, "lead").notes[0].dur <= 8);
  const drums = run(song(), { op: "scale_time", layerId: "drums", factor: 2, sectionId: "a" });
  assert.deepEqual(steps(drums.ir), ["0k", "8s", "33k"]);
  assert.equal(run(song(), { op: "scale_time", layerId: "lead", factor: -1 }).applied.length, 0);
});

test("shift_notes: beats or steps, events leaving the span are dropped", () => {
  const r = run(song(), { op: "shift_notes", layerId: "lead", beats: 1, sectionId: "a" });
  assert.deepEqual(starts(r.ir, "lead"), [1, 3.1, 8, 16]);
  const back = run(song(), { op: "shift_notes", layerId: "lead", beats: -1, sectionId: "a" });
  assert.deepEqual(starts(back.ir, "lead"), [1.1, 8, 16]);
  const d = run(song(), { op: "shift_notes", layerId: "drums", steps: 2 });
  assert.deepEqual(steps(d.ir), ["2k", "6s", "35k"]);
  const edge = run(song(), { op: "shift_notes", layerId: "lead", beats: 4 });
  assert.deepEqual(starts(edge.ir, "lead"), [4, 6.1, 12]);
  assert.equal(layer(edge.ir, "lead").notes.at(-1).dur, 2);
});

test("adjust_velocity: scale, delta, ramp, humanize is deterministic and clamped", () => {
  const sc = run(song(), { op: "adjust_velocity", layerId: "lead", scale: 2 });
  assert.ok(layer(sc.ir, "lead").notes.every((n) => n.vel === 127));
  const dl = run(song(), { op: "adjust_velocity", layerId: "lead", delta: -200 });
  assert.ok(layer(dl.ir, "lead").notes.every((n) => n.vel === 1));
  const ramp = run(song(), { op: "adjust_velocity", layerId: "lead", fromVel: 40, toVel: 120, sectionId: "a" });
  assert.deepEqual(layer(ramp.ir, "lead").notes.map((n) => n.vel), [40, 61, 80, 80]);
  const d = run(song(), { op: "adjust_velocity", layerId: "drums", fromVel: 20, toVel: 100 });
  assert.deepEqual(layer(d.ir, "drums").drumHits.map((h) => h.vel), [20, 24, 53]);
  const h1 = run(song(), { op: "adjust_velocity", layerId: "keys", humanize: 1 });
  const h2 = run(song(), { op: "adjust_velocity", layerId: "keys", humanize: 1 });
  assert.deepEqual(h1.ir.layers, h2.ir.layers);
  for (const n of layer(h1.ir, "keys").notes) assert.ok(n.vel >= 58 && n.vel <= 82 && n.start >= 0);
  assert.ok(layer(h1.ir, "keys").notes.some((n, i) => n.vel !== 70 || n.start !== [0, 0, 8][i]));
  assert.equal(run(song(), { op: "adjust_velocity", layerId: "lead" }).applied.length, 0);
});

test("quantize: grid strings and numbers, strength, drums on coarser grids", () => {
  const ir = song();
  layer(ir, "lead").notes = [{ pitch: 60, start: 0.1, dur: 1, vel: 80 }, { pitch: 62, start: 1.4, dur: 1, vel: 80 }, { pitch: 64, start: 2.3, dur: 1, vel: 80 }];
  assert.deepEqual(starts(run(ir, { op: "quantize", layerId: "lead", grid: "1/8" }).ir, "lead"), [0, 1.5, 2.5]);
  assert.deepEqual(starts(run(ir, { op: "quantize", layerId: "lead", grid: "1/4", strength: 0.5 }).ir, "lead"), [0.05, 1.2, 2.15]);
  assert.deepEqual(starts(run(ir, { op: "quantize", layerId: "lead", grid: 1 }).ir, "lead"), [0, 1, 2]);
  assert.deepEqual(starts(run(ir, { op: "quantize", layerId: "lead", grid: "1/12" }).ir, "lead"), [0, 1.3333, 2.3333]);
  assert.deepEqual(starts(run(ir, { op: "quantize", layerId: "lead" }).ir, "lead"), [0, 1.5, 2.25]);
  const d = run(song(), { op: "quantize", layerId: "drums", grid: "1/4" });
  assert.deepEqual(steps(d.ir), ["0k", "4s", "32k"]);
  assert.equal(run(ir, { op: "quantize", layerId: "lead", grid: "abc" }).skipped[0].reason, "bad grid");
});

test("duplicate_layer: unlocked copy after the source, transposed, new instrument and kit", () => {
  const ir = song(); layer(ir, "lead").locked = true;
  const r = run(ir, { op: "duplicate_layer", layerId: "lead", name: "Lead Oct", instrument: "strings", transpose: 12, volume: 0.5 });
  const ids = r.ir.layers.map((l) => l.id);
  assert.equal(ids[1], "lead-oct");
  const c = layer(r.ir, "lead-oct");
  assert.equal(c.locked, false); assert.equal(c.volume, 0.5);
  assert.deepEqual(c.notes.map((n) => n.pitch), [72, 76, 79, 84]);
  assert.deepEqual(pitches(r.ir, "lead"), [60, 64, 67, 72]);
  const twice = run(run(song(), { op: "duplicate_layer", layerId: "keys" }).ir, { op: "duplicate_layer", layerId: "keys" });
  assert.deepEqual(twice.ir.layers.filter((l) => l.id.startsWith("keys")).map((l) => l.id), ["keys", "keys-copy-2", "keys-copy"]);
  const d = run(song(), { op: "duplicate_layer", layerId: "drums", drumKit: "trap808" });
  assert.equal(layer(d.ir, "drums-copy").drumKit, "trap808");
  assert.equal(run(song(), { op: "duplicate_layer", layerId: "stem-bass" }).applied.length, 0);
});

test("split_layer_by_pitch: two layers in place of one, or next to it", () => {
  const r = run(song(), { op: "split_layer_by_pitch", layerId: "keys", upperName: "Right Hand", lowerName: "Left Hand", lowerInstrument: "bass" });
  const ids = r.ir.layers.map((l) => l.id);
  assert.deepEqual(ids, ["lead", "keys-upper", "keys-lower", "drums", "stem-bass"]);
  assert.deepEqual(pitches(r.ir, "keys-upper"), [72]);
  assert.deepEqual(pitches(r.ir, "keys-lower"), [48, 50]);
  assert.equal(layer(r.ir, "keys-upper").name, "Right Hand");
  assert.ok(r.badges.some((b) => b.kind === "remove" && b.text === "Keys"));
  const keep = run(song(), { op: "split_layer_by_pitch", layerId: "keys", keepOriginal: true, splitPitch: 49 });
  assert.deepEqual(keep.ir.layers.map((l) => l.id).slice(0, 4), ["lead", "keys", "keys-upper", "keys-lower"]);
  assert.deepEqual(pitches(keep.ir, "keys-lower"), [48]);
  const lockedIr = song(); layer(lockedIr, "keys").locked = true;
  assert.equal(run(lockedIr, { op: "split_layer_by_pitch", layerId: "keys" }).skipped[0].reason, "locked");
  assert.equal(run(lockedIr, { op: "split_layer_by_pitch", layerId: "keys", keepOriginal: true }).applied.length, 1);
  assert.match(run(song(), { op: "split_layer_by_pitch", layerId: "lead", splitPitch: 30 }).skipped[0].reason, /at or above/);
});

test("copy_section and clear_section: replace, merge, tile into a longer section, all layers", () => {
  const r = run(song(), { op: "copy_section", fromSectionId: "c", toSectionId: "b", layerId: "lead" });
  assert.deepEqual(starts(r.ir, "lead"), [0, 2.1, 8, 12, 16]);
  assert.deepEqual(pitches(r.ir, "lead"), [60, 64, 72, 72, 72]);
  const merge = run(song(), { op: "copy_section", fromSectionId: "c", toSectionId: "b", layerId: "lead", mode: "merge" });
  assert.deepEqual(starts(merge.ir, "lead"), [0, 2.1, 8, 8, 12, 16]);
  const all = run(song(), { op: "copy_section", fromSectionId: "A", toSectionId: "B" });
  assert.deepEqual(steps(all.ir), ["0k", "4s", "32k", "36s"]);
  assert.deepEqual(starts(all.ir, "keys"), [0, 0, 8, 8]);
  const lockedIr = song(); layer(lockedIr, "keys").locked = true;
  const kept = run(lockedIr, { op: "clear_section", sectionId: "a" });
  assert.deepEqual(starts(kept.ir, "keys"), [0, 0, 8]);
  assert.deepEqual(starts(kept.ir, "lead"), [8, 16]);
  assert.deepEqual(steps(kept.ir), ["33k"]);
  assert.equal(run(song(), { op: "clear_section", sectionId: "zzz" }).skipped[0].reason, "no such section");
});

test("edit_sections insert and delete shift every later note and hit", () => {
  const ins = run(song(), { op: "edit_sections", action: "insert", name: "Bridge", bars: 1, index: 1 });
  assert.deepEqual(ins.ir.sections.map((s) => s.id), ["a", "bridge", "b", "c"]);
  assert.deepEqual(starts(ins.ir, "lead"), [0, 2.1, 12, 20]);
  assert.deepEqual(steps(ins.ir), ["0k", "4s", "49k"]);
  const del = run(song(), { op: "edit_sections", action: "delete", sectionId: "a" });
  assert.deepEqual(del.ir.sections.map((s) => s.id), ["b", "c"]);
  assert.deepEqual(starts(del.ir, "lead"), [0, 8]);
  assert.deepEqual(steps(del.ir), ["1k"]);
  const lockedIr = song(); layer(lockedIr, "keys").locked = true;
  const blocked = run(lockedIr, { op: "edit_sections", action: "delete", sectionId: "b" });
  assert.equal(blocked.applied.length, 0);
  assert.equal(blocked.ir.sections.length, 3);
  assert.ok(blocked.badges.some((b) => b.text === "Kept Keys"));
  assert.equal(run(lockedIr, { op: "edit_sections", action: "delete", sectionId: "c" }).ir.sections.length, 2);
});

test("edit_sections move carries each section's music; resize trims and shifts; rename keeps ids", () => {
  const mv = run(song(), { op: "edit_sections", action: "move", sectionId: "c", toIndex: 0 });
  assert.deepEqual(mv.ir.sections.map((s) => s.id), ["c", "a", "b"]);
  assert.deepEqual(starts(mv.ir, "lead"), [0, 4, 6.1, 12]);
  assert.deepEqual(pitches(mv.ir, "lead"), [72, 60, 64, 67]);
  assert.deepEqual(steps(mv.ir), ["16k", "20s", "49k"]);
  assert.equal(layer(mv.ir, "keys").notes.find((n) => n.pitch === 50).start, 12);
  const grow = run(song(), { op: "edit_sections", action: "resize", sectionId: "a", bars: 3 });
  assert.deepEqual(starts(grow.ir, "lead"), [0, 2.1, 12, 20]);
  const shrink = run(song(), { op: "edit_sections", action: "resize", sectionId: "a", bars: 1 });
  assert.deepEqual(starts(shrink.ir, "lead"), [0, 2.1, 4, 12]);
  assert.ok(layer(shrink.ir, "keys").notes.every((n) => n.start + n.dur <= 4 + 1e-9 || n.start >= 4));
  const rn = run(song(), { op: "edit_sections", action: "rename", sectionId: "b", name: "Hook" });
  assert.deepEqual(rn.ir.sections.map((s) => `${s.id}:${s.name}`), ["a:A", "b:Hook", "c:C"]);
  assert.equal(findSection(rn.ir, "hook").id, "b");
  assert.deepEqual(rn.ir.layers, song().layers);
  assert.equal(sectionSpans(grow.ir).at(-1).end, 24);
});

test("ops never mutate the input and survive junk", () => {
  const ir = song();
  const before = JSON.stringify(ir);
  run(ir, { op: "transpose", semitones: 5 }, { op: "edit_sections", action: "delete", sectionId: "a" }, { op: "quantize", layerId: "lead" });
  assert.equal(JSON.stringify(ir), before);
  const junk = run(ir, null, { op: "transpose", semitones: "x" }, { op: "edit_sections", action: "explode", sectionId: "a" }, { op: "shift_notes", layerId: "nope", beats: 1 }, { op: "nope" });
  assert.equal(junk.applied.length, 0);
  assert.equal(junk.skipped.length, 4);
  assert.deepEqual(junk.ir.layers, ir.layers);
});
