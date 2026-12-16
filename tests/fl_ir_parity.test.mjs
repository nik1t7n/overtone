// FL-style studio parity in the Song IR: drum hit rolls and micro-timing, per-piece drum sculpts, 3xOsc synth
// patches, the 12 groove styles and the UI manifest racks. Run: node --test tests/fl_ir_parity.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { normalize, applyPatch, cleanDrumPieces, cleanSynthPatch, SYNTH_PRESET_IDS } from "../web/studio/song_ir.js";
import { buildDrumGroove, DRUM_STYLES } from "../web/studio/theory.js";
import { buildUiManifest } from "../web/studio/manifest.js";

const song = (extra = {}) => normalize({
  key: "A minor", bpm: 120,
  sections: [{ id: "a", bars: 2, energy: 60 }, { id: "b", bars: 2, energy: 90 }],
  layers: [
    { id: "drums", role: "drums", instrument: "drums", drumKit: "rock", drumHits: [{ step: 0, drum: "kick", vel: 100 }, { step: 4, drum: "snare", vel: 110 }] },
    { id: "lead", role: "lead", instrument: "piano", notes: [{ pitch: 69, start: 0, dur: 1, vel: 90 }] },
  ],
  ...extra,
});
const L = (ir, id) => ir.layers.find((l) => l.id === id);
const run = (ir, ...ops) => applyPatch(ir, { ops });

test("drum hits keep ride, ratchet and offset, and stay identical without them", () => {
  const ir = normalize({ layers: [{ id: "d", role: "drums", drumHits: [
    { step: 0, drum: "ride", vel: 90 },
    { step: 1, drum: "ch", vel: 60, ratchet: 3 },
    { step: 2, drum: "ch", vel: 60, ratchet: 9, offset: 0.9 },
    { step: 3, drum: "snare", vel: 40, ratchet: 1, offset: 0 },
    { step: 4, drum: "snare", vel: 40, offset: -0.12345 },
    { step: 5, drum: "ch", vel: 60, ratchet: "2" },
  ] }] });
  const [ride, r3, capped, plain, late, str2] = ir.layers[0].drumHits;
  assert.deepEqual(ride, { step: 0, drum: "ride", vel: 90 });
  assert.equal(r3.ratchet, 3);
  assert.deepEqual([capped.ratchet, capped.offset], [4, 0.45]);
  assert.deepEqual(plain, { step: 3, drum: "snare", vel: 40 }, "defaults are left out");
  assert.equal(late.offset, -0.123);
  assert.equal(str2.ratchet, 2);
});

test("ratchet and offset survive tiling, dedupe and section copies", () => {
  let ir = song();
  ir = run(ir, { op: "patch_section", layerId: "drums", sectionId: "a", loopBars: 1, drumHits: [{ step: 14, drum: "ch", vel: 70, ratchet: 3, offset: 0.1 }] }).ir;
  const rolls = L(ir, "drums").drumHits.filter((h) => h.ratchet === 3 && h.offset === 0.1);
  assert.deepEqual(rolls.map((h) => h.step), [14, 30]);
  const copied = run(ir, { op: "copy_section", layerId: "drums", fromSectionId: "a", toSectionId: "b" });
  assert.equal(copied.applied.length, 1, JSON.stringify(copied.skipped));
  ir = copied.ir;
  assert.deepEqual(L(ir, "drums").drumHits.filter((h) => h.ratchet === 3 && h.offset === 0.1).map((h) => h.step), [14, 30, 46, 62]);
  ir = run(ir, { op: "shift_notes", layerId: "drums", sectionId: "b", steps: -1 }).ir;
  assert.deepEqual(L(ir, "drums").drumHits.filter((h) => h.ratchet === 3 && h.offset === 0.1).map((h) => h.step), [14, 30, 45, 61]);
});

test("cleanDrumPieces clamps, drops neutral fields and unknown voices, returns null when empty", () => {
  assert.equal(cleanDrumPieces(null), null);
  assert.equal(cleanDrumPieces({ kick: { tune: 0, decay: 1, volume: 1, muted: false } }), null);
  assert.deepEqual(cleanDrumPieces({
    kick: { kit: "house", tune: 30, decay: 0.01, punch: 2, drive: -1, pan: 5, volume: 9, room: 2, muted: true, solo: true, customSampleId: "my-kick" },
    cowbell: { tune: 3 },
    snare: { kit: "nope", tune: -2.345 },
  }), {
    kick: { kit: "house", tune: 12, decay: 0.15, punch: 1, pan: 1, volume: 1.5, room: 1, muted: true, solo: true, customSampleId: "my-kick" },
    snare: { tune: -2.35 },
  });
});

test("set_drum_piece merges, clamps, resets and respects locks", () => {
  let r = run(song(), { op: "set_drum_piece", layerId: "drums", voice: "snare", kit: "synthwave", tune: -2, room: 0.55 });
  assert.deepEqual(L(r.ir, "drums").drumPieces, { snare: { kit: "synthwave", tune: -2, room: 0.55 } });
  assert.ok(r.badges.some((b) => b.text === "Sculpted snare on drums"), JSON.stringify(r.badges));
  r = run(r.ir, { op: "set_drum_piece", layer: "drums", voice: "snare", decay: 5, tune: 0 }, { op: "set_drum_piece", layerId: "drums", voice: "kick", kit: "house", punch: 0.4 });
  assert.deepEqual(L(r.ir, "drums").drumPieces, { snare: { kit: "synthwave", decay: 2, room: 0.55 }, kick: { kit: "house", punch: 0.4 } });
  r = run(r.ir, { op: "set_drum_piece", layerId: "drums", voice: "snare", reset: true });
  assert.deepEqual(L(r.ir, "drums").drumPieces, { kick: { kit: "house", punch: 0.4 } });
  r = run(r.ir, { op: "set_drum_piece", layerId: "drums", voice: "kick", reset: true });
  assert.equal("drumPieces" in L(r.ir, "drums"), false, "no sculpts, no field");
  // ride is a sculptable voice
  r = run(r.ir, { op: "set_drum_piece", layerId: "drums", voice: "ride", volume: 0.7 });
  assert.deepEqual(L(r.ir, "drums").drumPieces, { ride: { volume: 0.7 } });

  const locked = song(); L(locked, "drums").locked = true;
  const lk = run(locked, { op: "set_drum_piece", layerId: "drums", voice: "kick", tune: 3 });
  assert.equal("drumPieces" in L(lk.ir, "drums"), false);
  assert.ok(lk.skipped.some((s) => s.reason === "locked") && lk.badges.some((b) => b.kind === "lock"));
  const ov = applyPatch(locked, { overrideLocked: true, ops: [{ op: "set_drum_piece", layerId: "drums", voice: "kick", tune: 3 }] });
  assert.deepEqual(L(ov.ir, "drums").drumPieces, { kick: { tune: 3 } });

  for (const bad of [{ voice: "cowbell", tune: 1 }, { voice: "kick" }, { layerId: "lead", voice: "kick", tune: 1 }, { layerId: "ghost", voice: "kick", tune: 1 }]) {
    const res = run(song(), { op: "set_drum_piece", layerId: "drums", ...bad });
    assert.equal(res.applied.length, 0, JSON.stringify(bad));
    assert.equal(res.skipped.length, 1);
  }
});

test("cleanSynthPatch keeps a preset plus clamped changed parameters only", () => {
  assert.equal(cleanSynthPatch(undefined), null);
  assert.equal(cleanSynthPatch({ preset: "kazoo" }), null);
  assert.deepEqual(cleanSynthPatch({
    preset: "WARM_JUNO",
    osc1: { wave: "Sawtooth", octave: 9, detune: -400, level: 2 },
    osc2: { wave: "noise" },
    unison: { voices: 20, detune: 16.44, spread: 0.7 },
    filter: { type: "lowpass", cutoff: 5, resonance: 99, envAmount: 3200 },
    ampEnv: { attack: 0, release: 99 },
    lfo: { rate: 3.5, depth: 0.2, target: "volume" },
    junk: { a: 1 },
  }), {
    preset: "warm_juno",
    osc1: { wave: "sawtooth", octave: 3, detune: -100, level: 1 },
    unison: { voices: 8, detune: 16.4, spread: 0.7 },
    filter: { type: "lowpass", cutoff: 20, resonance: 30, envAmount: 3200 },
    ampEnv: { attack: 0.001, release: 8 },
    lfo: { rate: 3.5, depth: 0.2 },
  });
  assert.equal(SYNTH_PRESET_IDS.length, 10);
});

test("set_synth_patch merges, reseeds on a new preset, switches instrument and respects locks", () => {
  let r = run(song(), { op: "set_synth_patch", layerId: "lead", preset: "warm_juno", filter: { cutoff: 2600, resonance: 2.4 } });
  let lead = L(r.ir, "lead");
  assert.deepEqual(lead.synth, { preset: "warm_juno", filter: { cutoff: 2600, resonance: 2.4 } });
  assert.equal(lead.instrument, "piano", "instrument only changes on request");
  assert.ok(r.badges.some((b) => b.text === "Warm juno synth on lead"), JSON.stringify(r.badges));
  r = run(r.ir, { op: "set_synth_patch", layer: "lead", filter: { type: "bandpass", cutoff: 99999 }, lfo: { rate: 6, target: "pitch" }, setInstrument: true });
  lead = L(r.ir, "lead");
  assert.deepEqual(lead.synth, { preset: "warm_juno", filter: { type: "bandpass", cutoff: 20000, resonance: 2.4 }, lfo: { rate: 6, target: "pitch" } });
  assert.equal(lead.instrument, "synth_plugin");
  // Same preset keeps the tweaks; a different preset starts from its own defaults.
  r = run(r.ir, { op: "set_synth_patch", layerId: "lead", preset: "warm_juno" });
  assert.equal(L(r.ir, "lead").synth.filter.cutoff, 20000);
  r = run(r.ir, { op: "set_synth_patch", layerId: "lead", preset: "acid_303", filter: { resonance: 12 } });
  assert.deepEqual(L(r.ir, "lead").synth, { preset: "acid_303", filter: { resonance: 12 } });
  // Normalize round trip keeps it, and drum layers never carry a synth.
  assert.deepEqual(L(normalize(JSON.parse(JSON.stringify(r.ir))), "lead").synth, { preset: "acid_303", filter: { resonance: 12 } });
  assert.equal("synth" in L(normalize({ layers: [{ id: "d", role: "drums", synth: { preset: "supersaw" } }] }), "d"), false);

  const locked = song(); L(locked, "lead").locked = true;
  const lk = run(locked, { op: "set_synth_patch", layerId: "lead", preset: "supersaw", setInstrument: true });
  assert.equal("synth" in L(lk.ir, "lead"), false);
  assert.equal(L(lk.ir, "lead").instrument, "piano");
  assert.ok(lk.skipped.some((s) => s.reason === "locked"));
  for (const bad of [{ preset: "kazoo" }, {}, { layerId: "drums", preset: "supersaw" }]) {
    const res = run(song(), { op: "set_synth_patch", layerId: "lead", ...bad });
    assert.equal(res.applied.length, 0, JSON.stringify(bad));
  }
});

test("set_layer_fx accepts the FX Rack keys", () => {
  const r = run(song(), { op: "set_layer_fx", layerId: "drums", eqLow: 3, comp: 0.4, reverbType: "gated" });
  assert.equal(r.applied.length, 1, JSON.stringify(r.skipped));
  assert.ok(r.badges.some((b) => b.text === "drums · fx"));
});

test("buildDrumGroove: 12 styles, ghost notes, chorus lifts, ratchet rolls, fills, no flat grids", () => {
  assert.equal(DRUM_STYLES.length, 12);
  for (const s of ["jrock", "post_punk", "stadium_90s", "lofi", "house", "trap", "metal", "pop", "boom_bap", "dnb", "jazz", "cinematic"]) assert.ok(DRUM_STYLES.includes(s), s);
  for (const style of DRUM_STYLES) {
    const hits = buildDrumGroove({ spanStartStep: 0, spanSteps: 64, style, energy: 75, fill: true, seed: "t" });
    const vels = new Set(hits.map((h) => h.vel));
    assert.ok(vels.size >= 8, `${style}: velocities vary (${vels.size})`);
    assert.ok(!hits.some((h) => h.vel === 127), `${style}: nothing pinned at max`);
    const fill = hits.filter((h) => h.step >= 56 && ["snare", "tom", "clap"].includes(h.drum));
    assert.ok(fill.length >= 3 && fill[fill.length - 1].vel > fill[0].vel, `${style}: fill rises into the next section`);
    assert.deepEqual(buildDrumGroove({ spanStartStep: 0, spanSteps: 64, style, energy: 75, fill: true, seed: "t" }), hits, `${style}: deterministic`);
  }
  for (const style of ["pop", "jrock", "lofi", "boom_bap", "jazz"]) {
    const ghosts = buildDrumGroove({ spanSteps: 32, style, energy: 70 }).filter((h) => h.drum === "snare" && h.step % 2 === 1);
    assert.ok(ghosts.length >= 2, `${style}: ghost snares on off-beat 16ths`);
    assert.ok(ghosts.every((h) => h.vel >= 34 && h.vel <= 52), `${style}: ghosts sit at 34..52`);
  }
  for (const style of ["pop", "jrock", "metal", "dnb", "cinematic"]) {
    const verse = buildDrumGroove({ spanSteps: 32, style, energy: 70 }), chorus = buildDrumGroove({ spanSteps: 32, style, energy: 90 });
    assert.ok(!verse.some((h) => h.drum === "ride"), `${style}: verse keeps the hat`);
    assert.ok(chorus.filter((h) => h.drum === "ride").length >= 8 && !chorus.some((h) => h.drum === "ch"), `${style}: chorus lifts to the ride`);
  }
  const pp = buildDrumGroove({ spanSteps: 32, style: "post_punk", energy: 90 });
  assert.ok(pp.filter((h) => h.drum === "oh").length >= 8, "post-punk lifts to a half-open hat");
  const trap = buildDrumGroove({ spanSteps: 64, style: "trap", energy: 80 });
  const rolls = trap.filter((h) => h.drum === "ch" && h.ratchet);
  assert.ok(rolls.length >= 4 && rolls.some((h) => h.ratchet === 3) && rolls.every((h) => h.ratchet >= 2 && h.ratchet <= 4), "trap hat ratchets");
  assert.ok(rolls.every((h) => (h.step % 16) >= 12), "rolls live on the turnaround beat");
  const build = buildDrumGroove({ spanSteps: 32, style: "trap", energy: 80, fill: true }).filter((h) => h.drum === "snare" && h.step >= 24);
  assert.ok(build.some((h) => h.ratchet >= 2), "trap snare build-up rolls in the fill");
  const jazz = buildDrumGroove({ spanSteps: 32, style: "jazz", energy: 60 });
  assert.ok(jazz.filter((h) => h.drum === "ride").length >= 10 && jazz.filter((h) => h.drum === "kick").every((h) => h.vel < 60), "jazz rides with a feathered kick");
});

test("generate_drum_groove runs the new styles and picks a fitting kit", () => {
  for (const [style, kit] of [["boom_bap", "lofi"], ["dnb", "dnb"], ["jazz", "jazz"], ["cinematic", "rock"]]) {
    const r = applyPatch(normalize({ sections: [{ id: "a", bars: 2, energy: 85 }] }), { ops: [{ op: "generate_drum_groove", layerId: "beat", style }] });
    const beat = L(r.ir, "beat");
    assert.equal(beat.drumKit, kit, style);
    assert.ok(beat.drumHits.length > 10, style);
  }
});

test("buildUiManifest lists the drum rack, FX rack and synth plugin", () => {
  const ui = buildUiManifest({});
  assert.deepEqual(ui.drumRack, { voices: 10, kits: 12, features: ["step_sequencer", "per_piece_sculpt", "mix_and_match_kits", "custom_oneshot_drop", "ratchet_rolls", "hihat_choke"] });
  assert.deepEqual(ui.fxRack.modules, ["eq3", "punch", "comp", "drive", "chorus", "delay", "reverb_types", "lofi", "width", "pan"]);
  assert.equal(ui.synthPlugin.instrument, "synth_plugin");
  assert.deepEqual(ui.synthPlugin.presets, SYNTH_PRESET_IDS);
  assert.ok(JSON.stringify({ d: ui.drumRack, f: ui.fxRack, s: ui.synthPlugin }).length < 520, "stays compact");
});
