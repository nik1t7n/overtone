// FX Rack (dsp.js) and 3xOsc synth plugin (synth_plugin.js): node --test tests/dsp_synth_plugin.test.mjs
// Same strict mock AudioContext idea as sound.test.mjs (finite values, one start per source, stop after start,
// tracked connections), plus channel splitter / merger, so every rack module and every preset is wired, played,
// released and torn down without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FX_DEFAULTS, REVERB_TYPES, IMPULSES, MasterBus, makeImpulse, normalizeFx, resolveFx, createChannelStrip } from "../web/studio/dsp.js";
import {
  SYNTH_WAVES, SYNTH_FILTER_TYPES, SYNTH_LFO_TARGETS, SYNTH_PRESETS, SYNTH_PRESET_MAP, normalizeSynthPatch, playSynthPluginNote,
} from "../web/studio/synth_plugin.js";
import { SoundEngine, INSTRUMENT_MAP, effectiveLayerFx } from "../web/studio/sound.js";
import { GM_PROGRAMS, SF2_INSTRUMENTS } from "../web/studio/soundfont.js";

class Param {
  constructor(v = 0) { this.value = v; this.last = v; this.peak = -Infinity; }
  check(v, t) { assert.ok(Number.isFinite(v), `non-finite param value ${v}`); assert.ok(Number.isFinite(t) && t >= 0, `bad time ${t}`); this.last = v; this.peak = Math.max(this.peak, v); }
  setValueAtTime(v, t) { this.check(v, t); return this; }
  linearRampToValueAtTime(v, t) { this.check(v, t); return this; }
  exponentialRampToValueAtTime(v, t) { this.check(v, t); assert.notEqual(v, 0); return this; }
  setTargetAtTime(v, t, tc) { this.check(v, t); assert.ok(Number.isFinite(tc) && tc >= 0, `bad time constant ${tc}`); return this; }
  cancelScheduledValues(t) { assert.ok(Number.isFinite(t)); return this; }
  cancelAndHoldAtTime(t) { assert.ok(Number.isFinite(t)); return this; }
}

class Node {
  constructor(ctx, kind, params = {}) {
    this.ctx = ctx; this.kind = kind; this.outs = new Set();
    for (const [k, v] of Object.entries(params)) this[k] = new Param(v);
    ctx.nodes.push(this);
  }
  connect(dest) { assert.ok(dest instanceof Node || dest instanceof Param, `connect to ${dest}`); this.outs.add(dest); return dest; }
  disconnect(dest) { if (dest) this.outs.delete(dest); else this.outs.clear(); }
}

class Source extends Node {
  start(t = 0) { assert.ok(!this.started, "start() called twice"); assert.ok(Number.isFinite(t)); this.started = true; this.ctx.sources.push(this); }
  stop(t = 0) { assert.ok(this.started, "stop() before start()"); assert.ok(Number.isFinite(t)); this.stopped = true; this.stopAt = t; }
}

class MockContext {
  constructor({ missing = [] } = {}) {
    this.nodes = []; this.sources = []; this.currentTime = 0; this.sampleRate = 48000; this.destination = new Node(this, "destination");
    for (const k of missing) this[k] = undefined;
  }
  createGain() { return new Node(this, "gain", { gain: 1 }); }
  createBiquadFilter() { const n = new Node(this, "biquad", { frequency: 350, Q: 1, gain: 0, detune: 0 }); n.type = "lowpass"; return n; }
  createOscillator() { const n = new Source(this, "osc", { frequency: 440, detune: 0 }); n.type = "sine"; return n; }
  createBufferSource() { return new Source(this, "buffer", { playbackRate: 1, detune: 0 }); }
  createWaveShaper() { const n = new Node(this, "shaper"); n.curve = null; n.oversample = "none"; return n; }
  createConvolver() { return new Node(this, "convolver"); }
  createStereoPanner() { return new Node(this, "panner", { pan: 0 }); }
  createDelay() { return new Node(this, "delay", { delayTime: 0 }); }
  createChannelSplitter() { return new Node(this, "splitter"); }
  createChannelMerger() { return new Node(this, "merger"); }
  createDynamicsCompressor() { return new Node(this, "comp", { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }); }
  createBuffer(ch, len, rate) { const d = Array.from({ length: ch }, () => new Float32Array(len)); return { numberOfChannels: ch, length: len, sampleRate: rate, getChannelData: (i) => d[i] }; }
  resume() { return Promise.resolve(); }
}

// Bare minimum a browser-less caller might hand in: gains, oscillators, filters without detune, nothing else.
class MinimalContext {
  constructor() { this.nodes = []; this.sources = []; this.currentTime = 0; this.sampleRate = 44100; }
  createGain() { return new Node(this, "gain", { gain: 1 }); }
  createOscillator() { const n = new Source(this, "osc", { frequency: 440 }); n.type = "sine"; return n; }
  createBiquadFilter() { const n = new Node(this, "biquad", { frequency: 350, Q: 1 }); n.type = "lowpass"; return n; }
}

function reaches(node, target, seen = new Set()) {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const o of node.outs) if (o instanceof Node && reaches(o, target, seen)) return true;
  return false;
}
const kinds = (ctx, from = 0) => ctx.nodes.slice(from).map((n) => n.kind);

const RACK_KEYS = ["eqLow", "eqMid", "eqHigh", "punch", "comp", "lofi", "width", "reverbType"];

test("FX_DEFAULTS: all 15 parameters, neutral values, tone/sustain keep the stored 0.5", () => {
  assert.equal(Object.keys(FX_DEFAULTS).length, 15);
  assert.deepEqual(FX_DEFAULTS, {
    drive: 0, chorus: 0, delay: 0, reverb: 0, sustain: 0.5, tone: 0.5, pan: 0,
    eqLow: 0, eqMid: 0, eqHigh: 0, punch: 0, comp: 0, lofi: 0, width: 1, reverbType: "hall",
  });
  assert.ok(Object.isFrozen(FX_DEFAULTS));
  assert.deepEqual(REVERB_TYPES, ["hall", "room", "plate", "gated"]);
});

test("normalizeFx: rack fields clamp, parse, and are omitted at their defaults", () => {
  const base = { pan: 0, reverb: 0, drive: 0, chorus: 0, delay: 0, tone: 0.5, sustain: 0.5 };
  assert.deepEqual(normalizeFx({}), base, "untouched FX keep the 7-key stored shape");
  assert.deepEqual(normalizeFx({ eqLow: 0, punch: 0, comp: 0, lofi: 0, width: 1, reverbType: "hall" }), base);
  assert.deepEqual(resolveFx(null), { ...FX_DEFAULTS });
  const n = normalizeFx({ eqLow: 30, eqMid: -40, eqHigh: "3.5", punch: -150, comp: 40, lofi: "0.3", width: 150, reverbType: " Gated " });
  assert.deepEqual(n, { ...base, eqLow: 12, eqMid: -12, eqHigh: 3.5, punch: -1, comp: 0.4, lofi: 0.3, width: 1.5, reverbType: "gated" });
  assert.deepEqual(normalizeFx({ punch: 0.4, comp: 1.7, lofi: -2, width: 0 }), { ...base, punch: 0.4, comp: 0.017, width: 0 }, "values above 1 read as %");
  assert.deepEqual(normalizeFx({ width: -3, eqLow: "x", reverbType: "cathedral", punch: NaN }), { ...base, width: 0 });
  for (const ty of REVERB_TYPES) assert.equal(resolveFx({ reverbType: ty.toUpperCase() }).reverbType, ty);
  const full = resolveFx({ width: 2, comp: 1 });
  assert.equal(Object.keys(full).length, 15);
  assert.equal(full.width, 2); assert.equal(full.comp, 1); assert.equal(full.reverbType, "hall");
  // The existing 7 fields behave exactly as before.
  assert.deepEqual(normalizeFx({ pan: -250, reverb: 35, drive: "0.5", chorus: "x", delay: 42, tone: 75, sustain: 85 }),
    { pan: -1, reverb: 0.35, drive: 0.5, chorus: 0, delay: 0.42, tone: 0.75, sustain: 0.85 });
});

test("effectiveLayerFx passes every FX Rack field through, for guitars and synths alike", () => {
  const raw = { eqLow: 3, eqMid: -2, eqHigh: 4, punch: 0.5, comp: 0.3, lofi: 0.2, width: 1.6, reverbType: "plate" };
  for (const id of ["postpunk_guitar", "rock_guitar", "lead", "synth_plugin"]) {
    const e = effectiveLayerFx(id, raw);
    for (const k of RACK_KEYS) assert.equal(e[k], raw[k], `${id}.${k}`);
  }
  const untouched = effectiveLayerFx("postpunk_guitar", {});
  for (const k of RACK_KEYS) assert.ok(!(k in untouched), `${k} stays out of an untouched guitar`);
});

test("track channel at neutral rack settings adds no node at all (clean JC-120 headroom untouched)", () => {
  const ctx = new MockContext();
  const bus = new MasterBus(ctx, ctx.destination);
  for (const rig of [null, "postpunk", "clean", "metal"]) {
    const a0 = ctx.nodes.length; const a = bus.createTrackChannel({ drive: 0, chorus: 0.4 }, { rig }); const na = ctx.nodes.length - a0;
    const b0 = ctx.nodes.length;
    const b = bus.createTrackChannel({ drive: 0, chorus: 0.4, eqLow: 0, eqMid: 0, eqHigh: 0, punch: 0, comp: 0, lofi: 0, width: 1, reverbType: "hall" }, { rig });
    assert.equal(ctx.nodes.length - b0, na, `${rig}: explicit neutral rack builds the same graph`);
    assert.deepEqual(a.rack(), []); assert.deepEqual(b.rack(), []);
    assert.ok(!kinds(ctx, b0).includes("splitter"));
    assert.ok(reaches(a.input, bus.input));
    a.disconnect(); b.disconnect();
  }
  assert.equal(bus.reverbInputs.size, 0, "no extra convolver for untouched channels");
});

test("FX Rack modules splice in, keep order, drive their params, and splice out at neutral", () => {
  const ctx = new MockContext();
  const bus = new MasterBus(ctx, ctx.destination);
  const ch = bus.createTrackChannel({}, {});
  const before = ctx.nodes.length;
  ch.setFx({ width: 1.8, lofi: 0.5, eqMid: 4, comp: 0.6, punch: 0.7 });
  assert.deepEqual(ch.rack(), ["eq", "punch", "comp", "lofi", "width"]);
  const added = ctx.nodes.slice(before);
  assert.ok(reaches(ch.input, bus.input), "signal still reaches the bus through the rack");
  // EQ: 3 bands at 120 Hz / 1.2 kHz / 6.5 kHz, only the mid moved.
  const eq = added.filter((n) => n.kind === "biquad" && ["lowshelf", "peaking", "highshelf"].includes(n.type)).slice(0, 3);
  assert.deepEqual(eq.map((n) => [n.type, n.frequency.value]), [["lowshelf", 120], ["peaking", 1200], ["highshelf", 6500]]);
  assert.deepEqual(eq.map((n) => n.gain.last), [0, 4, 0]);
  assert.equal(eq[1].Q.value, 0.9);
  // Punch > 0: presence boost, mud cut, slow-attack transient compressor.
  const presence = added.find((n) => n.kind === "biquad" && n.frequency.value === 3600);
  const mud = added.find((n) => n.kind === "biquad" && n.frequency.value === 280);
  assert.ok(presence.gain.last > 3 && mud.gain.last < 0);
  const comps = added.filter((n) => n.kind === "comp");
  assert.equal(comps.length, 2, "punch contour + OTT comp");
  assert.ok(comps[0].attack.last > 0.02, "punch lets the attack through");
  assert.ok(comps[1].ratio.last > 4 && comps[1].threshold.last < -20, "comp 0.6 compresses hard");
  // Lo-fi: shared staircase curve, lowpass heading below 18 kHz.
  const crush = added.find((n) => n.kind === "shaper");
  assert.ok(crush.curve instanceof Float32Array && new Set(crush.curve).size <= 49, "staircase curve");
  const lofiLp = added.find((n) => n.kind === "biquad" && n.type === "lowpass");
  assert.ok(lofiLp.frequency.last < 18000 && lofiLp.frequency.last > 3800);
  // Width: M/S matrix with side boosted, output trimmed.
  assert.ok(added.some((n) => n.kind === "splitter") && added.some((n) => n.kind === "merger"));
  const ms = added.filter((n) => n.kind === "gain" && n.outs.size === 1 && [...n.outs][0].kind === "merger");
  assert.equal(ms.length, 4);
  assert.deepEqual(ms.map((n) => n.gain.last).sort((x, y) => x - y), [-0.4, -0.4, 1.4, 1.4]);
  // Returning to neutral splices everything out again; turning it back on reuses the built modules.
  ch.setFx({});
  assert.deepEqual(ch.rack(), []);
  assert.ok(reaches(ch.input, bus.input));
  for (const n of added) if (n.kind === "splitter") assert.ok(!reaches(ch.input, n), "width is off the path");
  const rebuilt = ctx.nodes.length;
  ch.setFx({ lofi: 0.2, width: 0 });
  assert.equal(ctx.nodes.length, rebuilt, "modules are built once per channel");
  assert.deepEqual(ch.rack(), ["lofi", "width"]);
  ch.setFx({ lofi: 0.9 });
  assert.deepEqual(ch.rack(), ["lofi"]);
  // A second channel shares the cached lo-fi curve.
  const ch2 = bus.createTrackChannel({ lofi: 0.4 });
  const curves = new Set(ctx.nodes.filter((n) => n.kind === "shaper" && n.curve && new Set(n.curve).size <= 49).map((n) => n.curve));
  assert.equal(curves.size, 1);
  ch.disconnect(); ch2.disconnect();
  for (const n of added) assert.equal(n.outs.size, 0, `${n.kind} left connected after disconnect`);
});

test("width: 0 sums to mono, 1 is passthrough (no module), 2 doubles the side within headroom", () => {
  const ctx = new MockContext();
  const bus = new MasterBus(ctx, ctx.destination);
  for (const [w, same, cross] of [[0, 0.5, 0.5], [2, 1.5, -0.5]]) {
    const b0 = ctx.nodes.length;
    const ch = bus.createTrackChannel({ width: w });
    const ms = ctx.nodes.slice(b0).filter((n) => n.kind === "gain" && [...n.outs][0]?.kind === "merger").map((n) => n.gain.last);
    assert.deepEqual(ms.sort((x, y) => x - y), [cross, cross, same, same].sort((x, y) => x - y));
    const out = ctx.nodes.slice(b0).find((n) => n.kind === "merger").outs.values().next().value;
    if (w > 1) assert.ok(out.gain.last < 1 && out.gain.last * (same + Math.abs(cross)) <= 1.6, "wide output trims");
    else assert.equal(out.gain.last, 1);
    ch.disconnect();
  }
});

test("reverbType: every type routes the send to one shared convolver per bus", () => {
  const ctx = new MockContext();
  const bus = new MasterBus(ctx, ctx.destination);
  assert.equal(bus.reverbInputFor("hall"), bus.reverbIn);
  for (const ty of REVERB_TYPES) {
    const a = bus.createTrackChannel({ reverb: 0.5, reverbType: ty });
    const b = bus.createTrackChannel({ reverb: 0.3, reverbType: ty });
    assert.equal(a.reverbType(), ty);
    const target = bus.reverbInputFor(ty);
    assert.ok(target && reaches(a.input, target) && reaches(b.input, target), `${ty}: send reaches its reverb`);
    assert.ok(reaches(target, bus.limiter), `${ty}: wet return reaches the limiter`);
    a.disconnect(); b.disconnect();
  }
  assert.equal(bus.reverbInputs.size, 3, "room, plate and gated built once each; hall is the bus reverb");
  // Switching type live moves the send; reverb 0 never allocates a new type.
  const fresh = new MasterBus(ctx, ctx.destination);
  const ch = fresh.createTrackChannel({ reverb: 0.4, reverbType: "room" });
  ch.setFx({ reverb: 0.4, reverbType: "gated" });
  assert.ok(reaches(ch.input, fresh.reverbInputFor("gated")));
  assert.ok(!reaches(ch.input, fresh.reverbInputFor("room")), "old reverb no longer fed");
  const idle = new MasterBus(ctx, ctx.destination);
  idle.createTrackChannel({ reverb: 0, reverbType: "plate" });
  assert.equal(idle.reverbInputs.size, 0);
  fresh.disconnect();
  assert.equal(fresh.reverbInputs.size, 0);
  // Standalone strips (offline chunk export) honour reverbFor.
  const targets = Object.fromEntries(REVERB_TYPES.map((t) => [t, ctx.createGain()]));
  const dest = ctx.createGain();
  const strip = createChannelStrip(ctx, { reverb: 0.5, reverbType: "plate" }, { dest, reverbFor: (t) => targets[t] });
  assert.ok(reaches(strip.input, targets.plate) && !reaches(strip.input, targets.hall));
  const legacy = createChannelStrip(ctx, { reverb: 0.5, reverbType: "plate" }, { dest, reverbIn: targets.hall });
  assert.ok(reaches(legacy.input, targets.hall), "without reverbFor every send keeps going to reverbIn");
});

test("gated impulse: dense bloom for ~220 ms, then a hard gate to silence; old impulses unchanged", () => {
  const ctx = new MockContext();
  const ir = makeImpulse(ctx, "gated");
  assert.equal(makeImpulse(ctx, "gated"), ir, "cached per context");
  const rate = ctx.sampleRate, d = ir.getChannelData(0);
  const rms = (a, b) => Math.sqrt(d.slice(Math.floor(a * rate), Math.floor(b * rate)).reduce((s, x) => s + x * x, 0) / ((b - a) * rate));
  const early = rms(0.02, 0.08), late = rms(0.16, 0.21);
  assert.ok(early > 0.01 && late > early * 0.5, `stays dense up to the gate (${early}, ${late})`);
  assert.equal(rms(0.24, IMPULSES.gated.seconds), 0, "silent after the gate");
  for (let ch = 0; ch < 2; ch++) assert.ok(ir.getChannelData(ch).every(Number.isFinite));
  assert.notDeepEqual(ir.getChannelData(0).slice(1000, 1100), ir.getChannelData(1).slice(1000, 1100), "decorrelated per ear");
  for (const ty of ["hall", "room", "plate"]) assert.ok(makeImpulse(ctx, ty).getChannelData(0).some((x) => x !== 0));
});

test("rack degrades cleanly on contexts without splitter, compressor or convolver", () => {
  const fx = { eqLow: 3, punch: -0.5, comp: 0.8, lofi: 0.3, width: 2, reverb: 0.6, reverbType: "gated" };
  const ctx = new MockContext({ missing: ["createChannelSplitter", "createChannelMerger", "createConvolver"] });
  const bus = new MasterBus(ctx, ctx.destination);
  assert.equal(bus.reverb, null);
  const ch = bus.createTrackChannel(fx, { rig: "clean" });
  assert.deepEqual(ch.rack(), ["eq", "punch", "comp", "lofi"], "width needs a splitter the context lacks");
  assert.equal(bus.reverbInputFor("gated"), null);
  assert.ok(reaches(ch.input, bus.input));
  ch.setFx({ punch: 0.4 });
  ch.disconnect();
  // A standalone strip on a context with no compressor either: punch keeps its EQ half, comp is skipped.
  const bare = new MockContext({ missing: ["createChannelSplitter", "createChannelMerger", "createConvolver", "createDynamicsCompressor"] });
  const dest = bare.createGain();
  const strip = createChannelStrip(bare, fx, { dest });
  assert.deepEqual(strip.rack(), ["eq", "punch", "lofi"]);
  assert.ok(reaches(strip.input, dest));
  assert.ok(!bare.nodes.some((n) => n.kind === "comp"));
});

test("synth catalog: constants, 10 presets, registration in sound.js and soundfont.js", () => {
  assert.deepEqual(SYNTH_WAVES, ["sine", "triangle", "sawtooth", "square"]);
  assert.deepEqual(SYNTH_FILTER_TYPES, ["lowpass", "bandpass", "highpass"]);
  assert.deepEqual(SYNTH_LFO_TARGETS, ["cutoff", "pitch", "amp"]);
  const ids = ["supersaw", "sub_3xosc", "warm_juno", "acid_303", "pluck_arp", "reese_bass", "glass_bell", "hyper_lead", "chill_keys", "retro_brass"];
  assert.deepEqual(SYNTH_PRESETS.map((p) => p.id), ids);
  for (const p of SYNTH_PRESETS) {
    assert.ok(p.label, p.id);
    assert.equal(SYNTH_PRESET_MAP[p.id], p);
    const n = normalizeSynthPatch(p);
    assert.equal(n.preset, p.id);
    for (const k of ["osc1", "osc2", "osc3", "unison", "filter", "ampEnv", "filterEnv", "lfo"]) assert.deepEqual(n[k], p[k], `${p.id}.${k} already in range`);
  }
  const inst = INSTRUMENT_MAP.synth_plugin;
  assert.equal(inst.label, "3xOsc Synth"); assert.equal(inst.category, "synths");
  assert.equal(inst.prompt, "customizable 3-oscillator subtractive synthesizer with unison, filter envelope and LFO");
  assert.equal(GM_PROGRAMS.synth_plugin, 81);
  assert.ok(!SF2_INSTRUMENTS.has("synth_plugin"), "the synth plugin is its own engine, never a GM sample");
});

test("normalizeSynthPatch: defaults, preset base, partial overrides, clamping, junk", () => {
  const def = normalizeSynthPatch();
  assert.equal(def.preset, "supersaw");
  assert.deepEqual(Object.keys(def), ["preset", "osc1", "osc2", "osc3", "unison", "filter", "ampEnv", "filterEnv", "lfo"]);
  assert.deepEqual(normalizeSynthPatch("warm_juno"), normalizeSynthPatch({ preset: "warm_juno" }));
  assert.equal(normalizeSynthPatch({ preset: "nope" }).preset, "supersaw");
  const p = normalizeSynthPatch({
    preset: "acid_303",
    osc1: { wave: "SQUARE", octave: 9.4, detune: -400, level: 3 },
    osc2: { wave: "noise" },
    unison: { voices: 12.6, detune: -5, spread: 2 },
    filter: { type: "notch", cutoff: 5, resonance: 99, envAmount: "2000" },
    ampEnv: { attack: 0, decay: 50, sustain: -1, release: "x" },
    filterEnv: { attack: -1 },
    lfo: { rate: 100, depth: 0.5, target: "PITCH" },
  });
  assert.deepEqual(p.osc1, { wave: "square", octave: 3, detune: -100, level: 1 });
  assert.deepEqual(p.osc2, SYNTH_PRESET_MAP.acid_303.osc2, "bad wave falls back to the preset");
  assert.deepEqual(p.unison, { voices: 7, detune: 0, spread: 1 });
  assert.deepEqual(p.filter, { type: "lowpass", cutoff: 20, resonance: 24, envAmount: 2000 });
  assert.deepEqual(p.ampEnv, { attack: 0.001, decay: 10, sustain: 0, release: SYNTH_PRESET_MAP.acid_303.ampEnv.release });
  assert.equal(p.filterEnv.attack, 0.001);
  assert.deepEqual(p.lfo, { rate: 20, depth: 0.5, target: "pitch" });
  assert.deepEqual(normalizeSynthPatch(null), def);
  assert.deepEqual(normalizeSynthPatch(42), def);
});

// Plays one note, releases it, fires onended, then checks nothing it built still reaches `dest`.
function playAndTearDown(ctx, dest, patch, { dur = 0.5, midi = 60, vel = 0.9, inspect = null } = {}) {
  const n0 = ctx.nodes.length, s0 = ctx.sources.length;
  const release = playSynthPluginNote(ctx, dest, midi, 0.01, dur, vel, patch);
  assert.equal(typeof release, "function");
  release(0.3); release(0.9); // an earlier release wins, a later one is ignored
  const built = ctx.nodes.slice(n0), sources = ctx.sources.slice(s0);
  assert.ok(sources.length > 0, "no sources started");
  assert.ok(built.some((n) => reaches(n, dest)), "the voice reaches its destination");
  inspect?.(built);
  for (const s of sources) assert.ok(s.stopped && s.stopAt > 0.3, "every source stops after the release tail");
  const enders = sources.filter((s) => typeof s.onended === "function");
  assert.equal(enders.length, 1);
  enders[0].onended();
  for (const n of built) assert.ok(!reaches(n, dest), `a ${n.kind} node stays connected`);
  return { built, sources };
}

test("every preset plays, scales unison by 1/sqrt(voices), releases and leaks nothing", () => {
  for (const preset of SYNTH_PRESETS) {
    const ctx = new MockContext(), dest = ctx.createGain();
    for (const midi of [28, 48, 72, 96]) {
      for (const vel of [0.05, 0.8, 1, 127]) {
        const p = normalizeSynthPatch(preset);
        const oscs = ["osc1", "osc2", "osc3"].map((k) => p[k]).filter((o) => o.level > 0.0005);
        const total = oscs.reduce((n, o) => n + (o.wave === "sine" ? 1 : p.unison.voices), 0);
        playAndTearDown(ctx, dest, preset, { midi, vel, inspect(built) {
          const voices = built.filter((n) => n.kind === "osc" && n.frequency.value > 15);
          assert.equal(voices.length, total, `${preset.id}: voice count`);
          const vgains = voices.map((o) => [...o.outs][0].gain.value);
          assert.ok(vgains.every((g) => g <= 1 / Math.sqrt(total) + 1e-9), `${preset.id}: voice gain above 1/sqrt(n)`);
          const filter = built.find((n) => n.kind === "biquad");
          assert.ok(filter.frequency.last >= 20 && filter.frequency.last <= 20000, `${preset.id}: cutoff ${filter.frequency.last}`);
          const amp = built.find((n) => n.kind === "gain");
          assert.equal(amp.gain.last, 0, `${preset.id}: amp releases to 0`);
          assert.ok(amp.gain.peak > 0 && amp.gain.peak <= 0.28, `${preset.id}: amp peak ${amp.gain.peak} stays at instrument level`);
        } });
      }
    }
  }
});

test("LFO targets: cutoff modulates filter detune, pitch every oscillator, amp a tremolo gain", () => {
  const ctx = new MockContext(), dest = ctx.createGain();
  const held = (target, depth = 0.5) => {
    const n0 = ctx.nodes.length;
    playSynthPluginNote(ctx, dest, 60, 0, null, 0.8, { preset: "pluck_arp", unison: { voices: 2 }, lfo: { rate: 4, depth, target } });
    const built = ctx.nodes.slice(n0);
    const lfo = built.find((n) => n.kind === "osc" && n.frequency.value === 4);
    return { built, lfoGain: lfo && [...lfo.outs][0] };
  };
  let { built, lfoGain } = held("cutoff");
  assert.ok(lfoGain.outs.has(built.find((n) => n.kind === "biquad").detune));
  ({ built, lfoGain } = held("pitch"));
  const voices = built.filter((n) => n.kind === "osc" && n.frequency.value !== 4);
  assert.ok(voices.length >= 4);
  for (const v of voices) assert.ok(lfoGain.outs.has(v.detune), "vibrato reaches every voice");
  ({ built, lfoGain } = held("amp"));
  const trem = built.find((n) => n.kind === "gain" && [...lfoGain.outs].includes(n.gain));
  assert.ok(trem && trem.outs.has(dest) && trem.gain.value === 0.75);
  assert.equal(held("amp", 0).lfoGain, undefined, "depth 0 builds no LFO");
});

test("works on a minimal context (no panner, no detune params)", () => {
  for (const preset of SYNTH_PRESETS) {
    const ctx = new MinimalContext(), dest = ctx.createGain();
    playAndTearDown(ctx, dest, preset);
  }
});

test("SoundEngine routes synth_plugin and synth layers with opts.synth to the 3xOsc engine", () => {
  const ctx = new MockContext();
  const eng = new SoundEngine();
  eng.preload = () => Promise.resolve();
  eng.ensure(ctx);
  const sevenSaws = { preset: "supersaw", osc1: { wave: "sawtooth", level: 1 }, osc2: { level: 0 }, osc3: { level: 0 }, unison: { voices: 7, detune: 30 } };
  const sawCount = (from) => ctx.nodes.slice(from).filter((n) => n.kind === "osc" && n.type === "sawtooth").length;
  for (const inst of ["synth_plugin", "lead", "supersaw", "juno"]) {
    const n0 = ctx.nodes.length;
    const release = eng.noteOn(60, 0.01, 0.8, inst, null, { synth: sevenSaws });
    assert.equal(sawCount(n0), 7, `${inst}: plays the given patch`);
    release(0.4);
  }
  // A non-synth layer ignores a stray patch; synth_plugin without a patch plays the default preset.
  let n0 = ctx.nodes.length;
  eng.noteOn(60, 0.01, 0.8, "strings", null, { synth: sevenSaws })(0.4);
  assert.notEqual(sawCount(n0), 7);
  n0 = ctx.nodes.length;
  eng.note(60, 0.01, 0.3, 0.8, "synth_plugin");
  const def = normalizeSynthPatch();
  assert.equal(sawCount(n0), def.unison.voices * 2, "default supersaw: two saw oscillators x unison");
  // A layer output is honoured.
  const out = ctx.createGain(); out.connect(eng.bus);
  n0 = ctx.nodes.length;
  eng.note(48, 0.01, 0.3, 0.8, "synth_plugin", out, { synth: "reese_bass" });
  assert.ok(ctx.nodes.slice(n0).some((n) => n.outs.has(out)));
});
