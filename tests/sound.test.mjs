// Instrument catalog and drum kits: node --test test/sound.test.mjs
// A strict mock AudioContext enforces the WebAudio rules browsers throw on (finite values, exponential ramps
// never to 0, one start per source, stop after start) and tracks connections, so every instrument and every drum
// voice is played, released and torn down without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SoundEngine, INSTRUMENTS, INSTRUMENT_CATEGORIES, INSTRUMENT_MAP, normalizeInstrument } from "../web/studio/sound.js";
import { DrumMachine, DRUM_KITS, DRUM_VOICES, DRUM_KIT_MAP } from "../web/studio/drums.js";

class Param {
  constructor(v = 0) { this.value = v; }
  check(v, t) { assert.ok(Number.isFinite(v), `non-finite param value ${v}`); assert.ok(Number.isFinite(t) && t >= 0, `bad time ${t}`); }
  setValueAtTime(v, t) { this.check(v, t); return this; }
  linearRampToValueAtTime(v, t) { this.check(v, t); return this; }
  exponentialRampToValueAtTime(v, t) { this.check(v, t); assert.notEqual(v, 0, "exponential ramp to 0 throws in WebAudio"); return this; }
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
  connect(dest) {
    assert.ok(dest instanceof Node || dest instanceof Param, `connect to ${dest}`);
    this.outs.add(dest); return dest;
  }
  disconnect() { this.outs.clear(); }
}

class Source extends Node {
  start(t = 0) { assert.ok(!this.started, "start() called twice"); assert.ok(Number.isFinite(t)); this.started = true; this.ctx.sources.push(this); }
  stop(t = 0) { assert.ok(this.started, "stop() before start()"); assert.ok(Number.isFinite(t)); if (this.stopped) throw new Error("InvalidStateError"); this.stopped = true; }
}

class MockContext {
  constructor() { this.nodes = []; this.sources = []; this.currentTime = 0; this.sampleRate = 48000; this.destination = new Node(this, "destination"); }
  createGain() { return new Node(this, "gain", { gain: 1 }); }
  createBiquadFilter() { const n = new Node(this, "biquad", { frequency: 350, Q: 1, gain: 0, detune: 0 }); n.type = "lowpass"; return n; }
  createOscillator() { const n = new Source(this, "osc", { frequency: 440, detune: 0 }); n.type = "sine"; return n; }
  createBufferSource() { return new Source(this, "buffer", { playbackRate: 1, detune: 0 }); }
  createWaveShaper() { const n = new Node(this, "shaper"); n.curve = null; n.oversample = "none"; return n; }
  createConvolver() { return new Node(this, "convolver"); }
  createStereoPanner() { return new Node(this, "panner", { pan: 0 }); }
  createDelay() { return new Node(this, "delay", { delayTime: 0 }); }
  createDynamicsCompressor() { return new Node(this, "comp", { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }); }
  createBuffer(ch, len, rate) { const d = Array.from({ length: ch }, () => new Float32Array(len)); return { numberOfChannels: ch, length: len, sampleRate: rate, getChannelData: (i) => d[i] }; }
  resume() { return Promise.resolve(); }
}

// Nodes still wired toward `target` (directly or through any chain).
function reaches(node, target, seen = new Set()) {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const o of node.outs) if (o instanceof Node && reaches(o, target, seen)) return true;
  return false;
}

function engine() {
  const ctx = new MockContext();
  const eng = new SoundEngine();
  eng.preload = () => Promise.resolve(); // no fetch in Node
  eng.ensure(ctx);
  eng.samples = Array.from({ length: 21 }, () => ctx.createBuffer(2, 4800, 48000)); // stand-in Salamander buffers
  return { ctx, eng };
}

test("catalog: unique ids, valid categories, rich prompts, previews, all 19 original ids kept", () => {
  const ids = INSTRUMENTS.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate instrument id");
  assert.ok(ids.length >= 36, `only ${ids.length} instruments`);
  const cats = new Set(INSTRUMENT_CATEGORIES.map((c) => c.id));
  assert.deepEqual([...cats], ["all", "keys", "guitars", "synths", "bass", "orchestral", "world"]);
  for (const c of cats) if (c !== "all") assert.ok(INSTRUMENTS.some((i) => i.category === c), `empty category ${c}`);
  for (const i of INSTRUMENTS) {
    assert.deepEqual(Object.keys(i).sort(), ["category", "desc", "id", "label", "preview", "prompt"], i.id);
    assert.ok(cats.has(i.category) && i.category !== "all", `${i.id}: category ${i.category}`);
    assert.ok(i.label && i.desc && i.prompt.split(" ").length >= 2, `${i.id}: label/desc/prompt`);
    assert.ok(Array.isArray(i.preview) && i.preview.length && i.preview.every((p) => Number.isInteger(p) && p >= 24 && p <= 96), `${i.id}: preview`);
    assert.equal(typeof SoundEngine.prototype[i.id], "function", `${i.id}: no voice method`);
  }
  for (const id of ["piano", "felt", "epiano", "organ", "juno", "lead", "poly", "fmbell", "chiptune", "pluck", "eguitar", "harp", "kalimba", "sub808", "synthbass", "funkbass", "strings", "flute", "brass"]) {
    assert.ok(INSTRUMENT_MAP[id], `original id ${id} missing`);
  }
});

test("normalizeInstrument: ids, aliases, spellings and unknowns", () => {
  for (const i of INSTRUMENTS) assert.equal(normalizeInstrument(i.id), i.id);
  const cases = {
    pad: "juno", guitar: "eguitar", electric_guitar: "rock_guitar", distortion_guitar: "rock_guitar",
    overdrive_guitar: "rock_guitar", electro_guitar: "synth_guitar", heavy_guitar: "metal_guitar", bass: "synthbass",
    808: "sub808", vocals: "choir", synth: "lead", keys: "piano", drums: "piano",
    "Electric Guitar": "rock_guitar", "electric-guitar": "rock_guitar", " Rock_Guitar ": "rock_guitar", SAX: "sax",
    nonsense: "piano", "": "piano", undefined: "piano",
  };
  for (const [name, want] of Object.entries(cases)) assert.equal(normalizeInstrument(name), want, name);
  assert.equal(normalizeInstrument(null), "piano");
  assert.equal(normalizeInstrument(undefined), "piano");
});

test("every instrument plays, releases and leaves nothing attached to the bus", () => {
  for (const inst of INSTRUMENTS) {
    const { ctx, eng } = engine();
    const before = ctx.nodes.length;
    for (const p of [...inst.preview, 36, 84]) {
      for (const vel of [0.05, 0.8, 1]) {
        const release = eng.noteOn(p, 0.01, vel, inst.id);
        assert.equal(typeof release, "function", inst.id);
        release(0.5); release(0.6); // a second release is ignored
      }
    }
    const voiceNodes = ctx.nodes.slice(before);
    assert.ok(voiceNodes.length > 0, inst.id);
    // Every voice must actually start sound and route into the bus before teardown.
    assert.ok(ctx.sources.length > 0, `${inst.id}: no sources started`);
    for (const s of ctx.sources) assert.ok(s.stopped, `${inst.id}: a source never stops`);
    // Fire onended (the browser does this when the stopped sources finish), then nothing may still reach the bus.
    const enders = ctx.sources.filter((s) => typeof s.onended === "function");
    assert.ok(enders.length > 0, `${inst.id}: no onended cleanup`);
    for (const s of enders) s.onended();
    for (const n of voiceNodes) assert.ok(!reaches(n, eng.bus), `${inst.id}: a ${n.kind} node stays connected after release`);
  }
});

test("waveshaper curves are shared tables built once, never per note", () => {
  const { ctx, eng } = engine();
  const shared = new Set([eng.softClipCurve, eng.tubeCurve, eng.highGainCurve, eng.organDriveCurve, eng.gritCurve, eng.safetyCurve]);
  for (const c of shared) assert.ok(c instanceof Float32Array && c.length >= 256);
  for (const inst of INSTRUMENTS) eng.note(60, 0.01, 0.4, 0.8, inst.id);
  const shapers = ctx.nodes.filter((n) => n.kind === "shaper");
  assert.ok(shapers.length > 5);
  for (const s of shapers) assert.ok(shared.has(s.curve), "a waveshaper got a curve built for one note");
  for (const c of shared) { const peak = Math.max(...c.map(Math.abs)); assert.ok(peak <= 1 + 1e-6, `curve peak ${peak}`); }
  assert.ok(Math.max(...eng.safetyCurve.map(Math.abs)) < 1, "safety curve must stay below full scale");
});

test("the master chain ends in the safety curve", () => {
  const { ctx, eng } = engine();
  assert.ok(eng.limiter.outs.has(eng.safety) && eng.safety.outs.has(ctx.destination));
  assert.ok(reaches(eng.bus, ctx.destination));
});

test("drum kits: 9 kits, original ids kept, every voice of every kit triggers", () => {
  assert.ok(DRUM_KITS.length >= 9);
  const ids = DRUM_KITS.map((k) => k.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ["lofi", "trap808", "rock", "house", "dnb", "metal", "synthwave", "phonk", "jazz"]) assert.ok(DRUM_KIT_MAP[id], id);
  for (const k of DRUM_KITS) assert.ok(k.label && k.prompt.split(" ").length >= 4, k.id);
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  for (const kit of DRUM_KITS) {
    const ch = dm.channel(kit.id, 0.8);
    assert.equal(ch.kit, kit.id, `${kit.id} fell back to another kit`);
    for (const v of DRUM_VOICES) for (const vel of [1, 64, 127]) assert.ok(dm.trigger(ch, v, 0.1, vel), `${kit.id}/${v}`);
    dm.disconnect(ch);
  }
  for (const s of ctx.sources) assert.ok(s.stopped, "a drum source never stops");
});

test("drum drive curves are cached, not rebuilt per hit", () => {
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  const a = dm.channel("phonk"), b = dm.channel("phonk");
  dm.trigger(a, "kick", 0.1); dm.trigger(b, "kick", 0.2);
  const curves = new Set(ctx.nodes.filter((n) => n.kind === "shaper").map((n) => n.curve));
  assert.equal(curves.size, 3, "expected one channel curve, one kick curve, one safety curve");
});
