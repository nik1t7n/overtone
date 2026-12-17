// v0.5 Focus Selection boundary, Song IR extras and the live UI manifest: node --test tests/v05_focus_and_ir.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, normalize } from "../web/studio/song_ir.js";
import { buildUiManifest, focusManifest, atmosphereManifest } from "../web/studio/manifest.js";
import { FX_CHAINS } from "../web/studio/fx_chains.js";
import { EAR_CANDY_CATALOG } from "../web/studio/ear_candy.js";
import { liteStages, STAGES } from "../web/studio/deconstruct_ui.js";

// 4/4, sections verse (2 bars, beats 0-8) and chorus (2 bars, beats 8-16).
function song(extra = {}) {
  return normalize({
    title: "Focus", bpm: 100, key: "C major", meter: "4/4",
    sections: [{ id: "verse", name: "Verse", bars: 2 }, { id: "chorus", name: "Chorus", bars: 2 }],
    layers: [
      { id: "lead", name: "Lead", role: "melody", instrument: "piano", notes: [{ pitch: 60, start: 0, dur: 1, vel: 80 }, { pitch: 64, start: 8, dur: 1, vel: 80 }] },
      { id: "bass", name: "Bass", role: "bass", instrument: "rockbass", notes: [{ pitch: 36, start: 0, dur: 2, vel: 90 }, { pitch: 38, start: 8, dur: 2, vel: 90 }] },
      { id: "drums", name: "Drums", role: "drums", drumKit: "lofi", drumHits: [{ step: 0, drum: "kick", vel: 100 }, { step: 36, drum: "snare", vel: 100 }] },
    ],
    ...extra,
  });
}
const layer = (ir, id) => ir.layers.find((l) => l.id === id);
const pitches = (ir, id) => layer(ir, id).notes.map((n) => n.pitch);
const FOCUS_BASS = { layerId: "bass", layerName: "Bass" };

test("focus: ops aimed at another layer are skipped as outside the selection", () => {
  const ir = song();
  const res = applyPatch(ir, { _focus: FOCUS_BASS, ops: [
    { op: "transpose", layerId: "lead", semitones: 2 },
    { op: "set_instrument", layerId: "lead", instrument: "felt" },
    { op: "remove_layer", layerId: "drums" },
    { op: "set_layer_fx", layerId: "lead", reverb: 0.8 },
    { op: "upsert_layer", layer: { id: "pad", name: "Pad", instrument: "juno", notes: [] } },
    { op: "transpose", layerId: "bass", semitones: 2 },
  ] });
  assert.deepEqual(pitches(res.ir, "lead"), [60, 64]);
  assert.equal(layer(res.ir, "lead").instrument, ir.layers[0].instrument);
  assert.ok(layer(res.ir, "drums"), "drums survive");
  assert.ok(!layer(res.ir, "pad"), "no new layer outside the focus");
  assert.deepEqual(pitches(res.ir, "bass"), [38, 40]);
  const outside = res.skipped.filter((s) => s.reason === "outside focus selection");
  assert.equal(outside.length, 5);
  assert.deepEqual(outside.slice(0, 3).map((s) => s.layerId), ["lead", "lead", "drums"]);
  assert.equal(res.applied.length, 1);
});

test("focus: layerless and \"all\" surgical ops are scoped to the focused layer only", () => {
  const ir = song();
  const res = applyPatch(ir, { _focus: FOCUS_BASS, ops: [
    { op: "transpose", semitones: -12 },
    { op: "adjust_velocity", layerId: "all", delta: 10 },
    { op: "quantize", grid: "1/4" },
    { op: "apply_groove", swing: 0.3 },
  ] });
  assert.deepEqual(pitches(res.ir, "bass"), [24, 26]);
  assert.deepEqual(pitches(res.ir, "lead"), [60, 64], "lead did not move");
  assert.equal(res.ir.key, "C major", "a scoped transpose never moves the song key");
  assert.deepEqual(layer(res.ir, "bass").notes.map((n) => n.vel), [100, 100]);
  assert.deepEqual(layer(res.ir, "lead").notes.map((n) => n.vel), [80, 80]);
  assert.deepEqual(layer(res.ir, "drums").drumHits.map((h) => h.vel), [100, 100]);
  assert.equal(layer(res.ir, "bass").swing, 0.3);
  assert.equal(layer(res.ir, "lead").swing, 0);
  assert.equal(res.skipped.length, 0);
  assert.equal(res.applied.every((op) => op.layerId === "bass"), true);
});

test("focus: a focused section narrows span ops that name no span", () => {
  const res = applyPatch(song(), { _focus: { ...FOCUS_BASS, sectionId: "chorus", sectionName: "Chorus" }, ops: [{ op: "transpose", semitones: 5 }] });
  assert.deepEqual(pitches(res.ir, "bass"), [36, 43], "only the chorus note moved");
  const explicit = applyPatch(song(), { _focus: { ...FOCUS_BASS, sectionId: "chorus" }, ops: [{ op: "transpose", semitones: 5, sectionId: "verse" }] });
  assert.deepEqual(pitches(explicit.ir, "bass"), [41, 38], "an explicit span is respected");
});

test("focus: overrideFocus lifts the boundary, and no _focus changes nothing", () => {
  const ops = [{ op: "transpose", semitones: 2 }];
  const lifted = applyPatch(song(), { _focus: FOCUS_BASS, overrideFocus: true, ops });
  const plain = applyPatch(song(), { ops });
  const nulled = applyPatch(song(), { _focus: null, ops });
  for (const res of [lifted, plain, nulled]) {
    assert.deepEqual(pitches(res.ir, "lead"), [62, 66]);
    assert.deepEqual(pitches(res.ir, "bass"), [38, 40]);
    assert.equal(res.ir.key, "D major");
  }
  assert.deepEqual(plain.ir, { ...nulled.ir, id: plain.ir.id });
});

test("focus: locks still win inside the focus, and meta ops are untouched", () => {
  const ir = song();
  ir.layers[1].locked = true;
  const res = applyPatch(ir, { _focus: FOCUS_BASS, ops: [{ op: "transpose", semitones: 2 }, { op: "set_meta", bpm: 120 }] });
  assert.deepEqual(pitches(res.ir, "bass"), [36, 38]);
  assert.equal(res.ir.bpm, 120);
  assert.ok(res.skipped.some((s) => s.reason === "locked"));
});

test("normalize keeps paramLocks, earCandy and song.atmosphere, and cleans them", () => {
  const ir = normalize({
    atmosphere: { x: 0.2, y: 1.4, tension: 0.31, scatter: "0.5", diffuse: -1, orbit: { mode: "drift", speed: 9 } },
    layers: [
      { id: "lead", instrument: "piano", paramLocks: { reverb: true, drive: false, "": true }, earCandy: { id: "noise_riser", seed: 7.6, atBeat: 12, durationSec: 2.4, seamless: 0 } },
      { id: "amb", sourceMode: "stem", stemUrl: "/a", earCandy: { id: "rain_window", seamless: true }, paramLocks: { width: true } },
      { id: "plain", instrument: "piano", paramLocks: { tone: "yes" }, earCandy: { seed: 3 } },
    ],
  });
  assert.deepEqual(ir.atmosphere, { x: 0.2, y: 1, tension: 0.31, scatter: 0.5, diffuse: 0, orbit: { mode: "drift", speed: 4 } });
  assert.deepEqual(ir.layers[0].paramLocks, { reverb: true });
  assert.deepEqual(ir.layers[0].earCandy, { id: "noise_riser", seed: 8, atBeat: 12, durationSec: 2.4, seamless: false });
  assert.deepEqual(ir.layers[1].paramLocks, { width: true });
  assert.equal(ir.layers[1].earCandy.seamless, true);
  assert.ok(!("paramLocks" in ir.layers[2]) && !("earCandy" in ir.layers[2]), "empty extras are dropped");
  assert.ok(!("atmosphere" in normalize({})), "no atmosphere unless set");
  assert.deepEqual(normalize(ir), ir, "normalize is idempotent");
  assert.equal(normalize({ atmosphere: { orbit: "breathe" } }).atmosphere.orbit, "breathe");
});

test("extras survive applyPatch edits of the same layer", () => {
  const ir = normalize({ atmosphere: { x: 0.9, y: 0.1 }, layers: [{ id: "lead", instrument: "piano", paramLocks: { reverb: true }, notes: [{ pitch: 60, start: 0, dur: 1 }] }] });
  const res = applyPatch(ir, { ops: [{ op: "transpose", layerId: "lead", semitones: 1 }, { op: "set_layer_fx", layerId: "lead", reverb: 0.4 }] });
  assert.deepEqual(res.ir.layers[0].paramLocks, { reverb: true });
  assert.equal(res.ir.atmosphere.x, 0.9);
});

test("manifest: focus, atmosphere, pro export formats, Lite and catalog counts", () => {
  const ui = buildUiManifest({ hasDraft: true, hasAudio: true, focus: { layerId: "bass", layerName: "Bass", sectionId: "chorus", sectionName: "Chorus" }, atmosphere: { x: 0.333, y: 0.5, tension: 0.12345, scatter: 0.4, diffuse: 0.9, orbit: { mode: "orbit", speed: 1 } } });
  assert.deepEqual(ui.focus, { layerId: "bass", layerName: "Bass", sectionId: "chorus", sectionName: "Chorus" });
  assert.deepEqual(ui.atmosphere, { x: 0.33, y: 0.5, tension: 0.12, scatter: 0.4, diffuse: 0.9, orbit: "orbit" });
  for (const f of ["stems_zip", "loop_wav", "als", "mid", "wav"]) assert.ok(ui.export.formats.includes(f), f);
  assert.equal(ui.deconstructLite, true);
  assert.equal(ui.fxChainsCount, FX_CHAINS.length);
  assert.equal(ui.earCandyCount, EAR_CANDY_CATALOG.length);
  const empty = buildUiManifest({});
  assert.equal(empty.focus, null);
  assert.equal(empty.atmosphere, null);
  assert.deepEqual(empty.export.formats, []);
  assert.ok(!buildUiManifest({ hasAudio: true }).export.formats.includes("als"), "an Ableton set needs notes");
  assert.equal(focusManifest({ layerName: "x" }), null);
  assert.equal(atmosphereManifest("nope"), null);
  assert.ok(JSON.stringify({ f: ui.focus, a: ui.atmosphere, l: ui.deconstructLite, c: ui.fxChainsCount, e: ui.earCandyCount }).length < 240, "stays compact");
});

test("Local Lite stages: browser steps map onto the sheet, MIDI is skipped", () => {
  const at = (stage, done) => Object.fromEntries(liteStages(stage, done).map((s) => [s.id, s.status]));
  assert.deepEqual(liteStages("decode").map((s) => s.id), STAGES.map((s) => s.id));
  assert.deepEqual(at("decode"), { decode: "running", stems: "pending", structure: "pending", chords: "pending", midi: "skipped", listener: "pending" });
  assert.deepEqual(at("stems"), { decode: "done", stems: "running", structure: "done", chords: "done", midi: "skipped", listener: "pending" });
  assert.deepEqual(at("done", true), { decode: "done", stems: "done", structure: "done", chords: "done", midi: "skipped", listener: "done" });
  assert.equal(liteStages("stems").find((s) => s.id === "stems").backend, "Browser Local Lite (DSP)");
});
