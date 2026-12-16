// Studio drum engine: node --test tests/drums_pro.test.mjs
// A strict mock AudioContext (finite values, no exponential ramp to 0, one start per source, stop after start)
// plays every kit and voice through the procedural fallback and through real decoded studio samples (fetch is
// served from the repo's samples/drums folder), so sample-first playback, sculpt, choke and ratchets are checked
// without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  DrumMachine, DRUM_KITS, DRUM_KIT_MAP, DRUM_VOICES, DRUM_VOICE_LABELS, DRUM_SAMPLE_BANKS, DRUM_SAMPLE_BASE,
  preloadDrumSamples, registerCustomDrumSample, decodeCustomDrumSample, listCustomDrumSamples, removeCustomDrumSample,
  normalizeDrumPiece,
} from "../web/studio/drums.js";
import { GM_DRUM_MAP } from "../web/studio/midi.js";

const EM_DASH = String.fromCharCode(0x2014);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLE_DIR = join(ROOT, "web", "studio", "samples", "drums");

class Param {
  constructor(v = 0) { this.value = v; this.events = []; }
  check(v, t) { assert.ok(Number.isFinite(v), `non-finite param value ${v}`); assert.ok(Number.isFinite(t) && t >= 0, `bad time ${t}`); }
  setValueAtTime(v, t) { this.check(v, t); this.events.push(["set", v, t]); return this; }
  linearRampToValueAtTime(v, t) { this.check(v, t); this.events.push(["lin", v, t]); return this; }
  exponentialRampToValueAtTime(v, t) { this.check(v, t); assert.notEqual(v, 0, "exponential ramp to 0 throws in WebAudio"); this.events.push(["exp", v, t]); return this; }
  setTargetAtTime(v, t, tc) { this.check(v, t); assert.ok(Number.isFinite(tc) && tc >= 0); this.events.push(["target", v, t, tc]); return this; }
  cancelScheduledValues(t) { assert.ok(Number.isFinite(t)); this.events.push(["cancel", t]); return this; }
  cancelAndHoldAtTime(t) { assert.ok(Number.isFinite(t)); this.events.push(["hold", t]); return this; }
}
class Node {
  constructor(ctx, kind, params = {}) {
    this.ctx = ctx; this.kind = kind; this.outs = new Set();
    for (const [k, v] of Object.entries(params)) this[k] = new Param(v);
    ctx.nodes.push(this);
  }
  connect(dest) { assert.ok(dest instanceof Node || dest instanceof Param, `connect to ${dest}`); this.outs.add(dest); return dest; }
  disconnect() { this.outs.clear(); }
}
class Source extends Node {
  start(t = 0, offset = 0) {
    assert.ok(!this.started, "start() called twice"); assert.ok(Number.isFinite(t) && Number.isFinite(offset) && offset >= 0);
    this.started = true; this.startTime = t; this.offset = offset; this.ctx.sources.push(this);
  }
  stop(t = 0) { assert.ok(this.started, "stop() before start()"); assert.ok(Number.isFinite(t) && t >= this.startTime); if (this.stopped) throw new Error("InvalidStateError"); this.stopped = true; this.stopTime = t; }
}
const makeBuffer = (ch, len, rate) => {
  const d = Array.from({ length: ch }, () => new Float32Array(len));
  return { numberOfChannels: ch, length: len, sampleRate: rate, duration: len / rate, getChannelData: (i) => d[i] };
};
class MockContext {
  constructor({ decoder = false } = {}) {
    this.nodes = []; this.sources = []; this.currentTime = 0; this.sampleRate = 48000; this.decoded = 0;
    this.destination = new Node(this, "destination");
    if (decoder) {
      // Every decoded file becomes 0.5 s with 20 ms of leading silence, then a transient.
      this.decodeAudioData = (ab) => {
        assert.ok(ab instanceof ArrayBuffer && ab.byteLength > 0, "decode got empty bytes");
        this.decoded++;
        const b = makeBuffer(1, 22050, 44100), d = b.getChannelData(0);
        for (let i = 882; i < d.length; i++) d[i] = 0.8 * Math.exp(-(i - 882) / 4000);
        return Promise.resolve(b);
      };
    }
  }
  createGain() { return new Node(this, "gain", { gain: 1 }); }
  createBiquadFilter() { const n = new Node(this, "biquad", { frequency: 350, Q: 1, gain: 0, detune: 0 }); n.type = "lowpass"; return n; }
  createOscillator() { const n = new Source(this, "osc", { frequency: 440, detune: 0 }); n.type = "sine"; return n; }
  createBufferSource() { return new Source(this, "buffer", { playbackRate: 1, detune: 0 }); }
  createWaveShaper() { const n = new Node(this, "shaper"); n.curve = null; n.oversample = "none"; return n; }
  createConvolver() { return new Node(this, "convolver"); }
  createStereoPanner() { return new Node(this, "panner", { pan: 0 }); }
  createDynamicsCompressor() { return new Node(this, "comp", { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }); }
  createBuffer(ch, len, rate) { return makeBuffer(ch, len, rate); }
}

function reaches(node, target, seen = new Set()) {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const o of node.outs) if (o instanceof Node && reaches(o, target, seen)) return true;
  return false;
}

// fetch() served from the repo: only drum sample URLs, counted so the cache can be checked.
let fetchCount = 0;
function installFetch() {
  globalThis.fetch = async (url) => {
    fetchCount++;
    assert.ok(String(url).startsWith(DRUM_SAMPLE_BASE), `unexpected fetch ${url}`);
    const file = join(SAMPLE_DIR, String(url).slice(DRUM_SAMPLE_BASE.length));
    if (!existsSync(file)) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const bytes = readFileSync(file);
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
}
const bankPaths = (bank) => Object.values(bank).flatMap((v) => (typeof v === "string" ? [v] : [v.soft, v.hard]));

test("12 kits, 10 voices with labels and GM keys", () => {
  const ids = DRUM_KITS.map((k) => k.id);
  assert.deepEqual(ids, ["lofi", "trap808", "rock", "house", "dnb", "metal", "synthwave", "phonk", "jazz", "indie", "acoustic", "orchestral"]);
  assert.deepEqual(DRUM_VOICES, ["kick", "snare", "clap", "rim", "ch", "oh", "crash", "ride", "perc", "tom"]);
  for (const v of DRUM_VOICES) { assert.ok(DRUM_VOICE_LABELS[v], v); assert.ok(Number.isInteger(GM_DRUM_MAP[v]), v); }
  assert.equal(GM_DRUM_MAP.ride, 51);
  for (const k of DRUM_KITS) assert.ok(DRUM_KIT_MAP[k.id].label && k.prompt.split(" ").length >= 6, k.id);
});

test("manifest matches the engine's bank table and every file is on disk", () => {
  const manifest = JSON.parse(readFileSync(join(SAMPLE_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.base, DRUM_SAMPLE_BASE);
  assert.deepEqual(Object.keys(manifest.banks).sort(), Object.keys(DRUM_SAMPLE_BANKS).sort());
  assert.ok(Object.keys(manifest.banks).length >= 5);
  let total = 0;
  for (const [id, bank] of Object.entries(manifest.banks)) {
    assert.deepEqual(bank.voices, DRUM_SAMPLE_BANKS[id], `${id} voices drift from drums.js`);
    assert.ok(/^(CC0-1\.0|Public Domain)$/.test(bank.license), `${id} license ${bank.license}`);
    assert.deepEqual(Object.keys(bank.voices).sort(), [...DRUM_VOICES].sort(), `${id} misses a voice`);
    for (const p of bankPaths(bank.voices)) {
      const st = statSync(join(SAMPLE_DIR, p));
      assert.ok(st.size > 1000, `${p} is empty`);
      total += st.size;
    }
  }
  const license = readFileSync(join(SAMPLE_DIR, "LICENSE.txt"), "utf8");
  for (const id of Object.keys(manifest.banks)) assert.ok(license.includes(`${id}/`), `LICENSE.txt has no section for ${id}`);
  assert.ok(!license.includes(EM_DASH));
  // Acoustic banks carry soft + hard layers on kick, snare and closed hat.
  for (const id of ["acoustic-rock", "indie-vintage", "jazz-brushes"]) {
    for (const v of ["kick", "snare", "ch"]) assert.ok(DRUM_SAMPLE_BANKS[id][v].soft && DRUM_SAMPLE_BANKS[id][v].hard, `${id}/${v}`);
  }
  assert.ok(total < 6 * 1024 * 1024, `pack is ${total} bytes`);
});

test("procedural fallback: every voice of every kit triggers and every source stops", () => {
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  for (const kit of DRUM_KITS) {
    const ch = dm.channel(kit.id, 0.8);
    assert.equal(ch.kit, kit.id);
    for (const v of DRUM_VOICES) for (const vel of [1, 64, 127]) {
      const node = dm.trigger(ch, v, 0.1, vel);
      assert.ok(node, `${kit.id}/${v}`);
      assert.ok(reaches(node, ctx.destination), `${kit.id}/${v} not wired to the output`);
    }
    dm.disconnect(ch);
  }
  for (const s of ctx.sources) assert.ok(s.stopped, "a drum source never stops");
  assert.equal(dm.trigger(dm.channel("rock"), "cowbell", 0.1), null, "unknown voice plays nothing");
  assert.equal(dm.trigger(dm.channel("rock"), "kick", 0.1, 100, { piece: { muted: true } }), null);
});

test("samples: preload decodes once per URL, shares raw bytes with an offline context, plays sample-first", async () => {
  installFetch();
  const ctx = new MockContext({ decoder: true });
  const n = await preloadDrumSamples(ctx);
  const allPaths = new Set(Object.values(DRUM_SAMPLE_BANKS).flatMap(bankPaths));
  assert.equal(n, allPaths.size, "every referenced sample decoded");
  assert.equal(fetchCount, allPaths.size);
  // A second context (the offline export) decodes from the shared bytes: zero new network fetches.
  const off = new MockContext({ decoder: true });
  assert.equal(await preloadDrumSamples(off, ["rock", "house"]), new Set([...bankPaths(DRUM_SAMPLE_BANKS["acoustic-rock"]), ...bankPaths(DRUM_SAMPLE_BANKS.tr909)]).size);
  assert.equal(fetchCount, allPaths.size, "offline render re-fetched samples");
  assert.ok(off.decoded > 0);

  const dm = new DrumMachine(ctx, ctx.destination);
  for (const kit of DRUM_KITS) {
    const ch = dm.channel(kit.id, 0.8);
    for (const v of DRUM_VOICES) {
      const before = ctx.sources.length;
      assert.ok(dm.trigger(ch, v, 0.2, 100), `${kit.id}/${v}`);
      const src = ctx.sources.slice(before).find((s) => s.kind === "buffer" && s.buffer && s.buffer.length === 22050);
      assert.ok(src, `${kit.id}/${v} did not play its studio sample`);
      // Leading silence (encoder priming) is skipped so the hit lands on time.
      assert.ok(src.offset > 0.015 && src.offset < 0.021, `${kit.id}/${v} onset ${src.offset}`);
    }
  }
  for (const s of ctx.sources) assert.ok(s.stopped, "a sample source never stops");
});

test("velocity layers, brightness and round-robin variation", async () => {
  installFetch();
  const ctx = new MockContext({ decoder: true });
  await preloadDrumSamples(ctx, ["rock"]);
  const dm = new DrumMachine(ctx, ctx.destination);
  const ch = dm.channel("rock");
  const play = (vel) => { const n = ctx.sources.length; dm.trigger(ch, "snare", 0.1, vel); return ctx.sources.slice(n).find((s) => s.kind === "buffer"); };
  const soft = play(50), hard = play(120);
  assert.notEqual(soft.buffer, hard.buffer, "soft and hard hits use different layers");
  const tone = (src) => [...src.outs][0];
  assert.ok(tone(soft).frequency.value < tone(hard).frequency.value, "ghost notes are darker");
  // Fast repeated hats: playback rate varies within +-0.5%, never twice the same in a row.
  const rates = [];
  for (let i = 0; i < 6; i++) { const n = ctx.sources.length; dm.trigger(ch, "ch", 0.1 + i * 0.06, 100); rates.push(ctx.sources.slice(n).find((s) => s.kind === "buffer").playbackRate.value); }
  for (const r of rates) assert.ok(Math.abs(r - 1) <= 0.0051, `rate ${r}`);
  for (let i = 1; i < rates.length; i++) assert.notEqual(rates[i], rates[i - 1]);
});

test("piece sculpt: kit mix-and-match, tune, decay, punch, drive, pan, volume, room", async () => {
  installFetch();
  const ctx = new MockContext({ decoder: true });
  await preloadDrumSamples(ctx);
  const dm = new DrumMachine(ctx, ctx.destination);
  const ch = dm.channel("rock");
  const last = (fn) => { const n = ctx.nodes.length, s = ctx.sources.length; const r = fn(); return { r, nodes: ctx.nodes.slice(n), src: ctx.sources.slice(s).find((x) => x.kind === "buffer") }; };

  // Mix-and-match: a 909 kick inside the rock kit, on the rock channel.
  const a = last(() => dm.trigger(ch, "kick", 0.1, 110));
  const b = last(() => dm.trigger(ch, "kick", 0.1, 110, { piece: { kit: "house" } }));
  assert.notEqual(a.src.buffer, b.src.buffer);
  assert.ok(reaches(b.r, ch.input));

  const tuned = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { tune: 12 } }));
  assert.ok(Math.abs(tuned.src.playbackRate.value - 2) < 0.02, `tune +12 rate ${tuned.src.playbackRate.value}`);
  const down = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { tune: -12 } }));
  assert.ok(Math.abs(down.src.playbackRate.value - 0.5) < 0.01);

  const full = last(() => dm.trigger(ch, "tom", 0.1, 100));
  const short = last(() => dm.trigger(ch, "tom", 0.1, 100, { piece: { decay: 0.3 } }));
  assert.ok(short.src.stopTime - short.src.startTime < (full.src.stopTime - full.src.startTime) * 0.5, "decay shortens the hit");
  assert.ok(short.r.gain.events.some((e) => e[0] === "exp"));

  const punchy = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { punch: 1 } }));
  const shelf = punchy.nodes.find((x) => x.type === "highshelf");
  assert.ok(shelf && shelf.gain.value > 0, "punch boosts the top");
  const peakOf = (g) => Math.max(...g.gain.events.filter((e) => e[0] === "lin").map((e) => e[1]));
  const plain = last(() => dm.trigger(ch, "snare", 0.1, 100));
  assert.ok(peakOf(punchy.r) > peakOf(plain.r) * 1.3, "punch adds a transient spike");
  const soft = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { punch: -1 } }));
  assert.ok(soft.nodes.find((x) => x.type === "highshelf").gain.value < 0);

  const driven = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { drive: 0.8 } }));
  assert.ok(driven.nodes.some((x) => x.kind === "shaper"));

  const panned = last(() => dm.trigger(ch, "ch", 0.1, 100, { piece: { pan: -0.6 } }));
  const pan = panned.nodes.find((x) => x.kind === "panner");
  assert.equal(pan.pan.value, -0.6);
  assert.ok(reaches(panned.r, pan));

  const loud = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { volume: 1.5 } }));
  const quiet = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { volume: 0.5 } }));
  assert.ok(peakOf(loud.r) > peakOf(quiet.r) * 2.5);

  const roomy = last(() => dm.trigger(ch, "snare", 0.1, 100, { piece: { room: 0.9 } }));
  assert.ok(roomy.nodes.some((x) => x.kind === "gain" && reaches(x, dm.roomIn) && x !== roomy.r && [...x.outs].includes(dm.roomIn)), "room send to the convolver");

  // Sculpt also works on the procedural fallback.
  const bare = new MockContext(), dm2 = new DrumMachine(bare, bare.destination), ch2 = dm2.channel("jazz");
  for (const piece of [{ tune: 5 }, { decay: 0.4 }, { pan: 0.5, volume: 1.2 }, { room: 1 }, { drive: 1 }]) assert.ok(dm2.trigger(ch2, "tom", 0.1, 90, { piece }));
  for (const s of [...ctx.sources, ...bare.sources]) assert.ok(s.stopped);

  assert.deepEqual(normalizeDrumPiece({ tune: 40, decay: 9, punch: -3, pan: 2, volume: -1, room: 3, kit: "nope" }),
    { kit: "", tune: 12, decay: 2, punch: -1, drive: 0, pan: 1, volume: 0, room: 1, muted: false, customSampleId: "" });
});

test("closed hat chokes a ringing open hat on the same channel within ~15 ms", () => {
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  const a = dm.channel("house"), b = dm.channel("house");
  const open = dm.trigger(a, "oh", 0.5, 100);
  const other = dm.trigger(b, "oh", 0.5, 100);
  dm.trigger(a, "ch", 0.75, 100);
  const ev = open.gain.events.filter((e) => e[2] >= 0.75 || e[1] >= 0.75);
  const target = ev.find((e) => e[0] === "target");
  assert.ok(target && target[1] === 0 && target[2] === 0.75 && target[3] * 4 <= 0.016, "open hat ramps to silence");
  assert.ok(open.gain.events.some((e) => e[0] === "hold" || e[0] === "cancel"));
  assert.ok(!other.gain.events.some((e) => e[0] === "target"), "another channel's open hat keeps ringing");
});

test("ratchet 2/3/4 schedules N hits over one step with a crescendo", () => {
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  const ch = dm.channel("trap808");
  for (const n of [2, 3, 4]) {
    const hits = dm.trigger(ch, "ch", 1, 100, { ratchet: n, stepSec: 0.12 });
    assert.equal(hits.length, n);
    const starts = hits.map((g) => g.gain.events.find((e) => e[0] === "set")[2]);
    for (let i = 0; i < n; i++) assert.ok(Math.abs(starts[i] - (1 + (i * 0.12) / n)) < 1e-9, `ratchet ${n} hit ${i} at ${starts[i]}`);
    const peaks = hits.map((g) => Math.max(...g.gain.events.filter((e) => e[0] === "lin").map((e) => e[1])));
    for (let i = 1; i < n; i++) assert.ok(peaks[i] > peaks[i - 1], "roll builds up");
  }
  const kicks = [];
  dm.onKick = (t) => kicks.push(t);
  dm.trigger(ch, "kick", 2, 110, { ratchet: 3, stepSec: 0.3 });
  assert.equal(kicks.length, 3, "every ratchet kick pumps the sidechain");
  assert.ok(!Array.isArray(dm.trigger(ch, "snare", 3, 100, { ratchet: 1 })), "ratchet 1 is a single hit");
});

test("custom one-shots: register, decode, list, play on a piece", async () => {
  const ctx = new MockContext({ decoder: true });
  const buf = makeBuffer(1, 4410, 44100);
  buf.getChannelData(0).fill(0.5, 10);
  const info = registerCustomDrumSample("my-snap", buf, { name: "My Snap" });
  assert.deepEqual(info, { id: "my-snap", name: "My Snap", duration: 0.1 });
  assert.throws(() => registerCustomDrumSample("", buf));
  assert.throws(() => registerCustomDrumSample("x", { length: 0 }));
  const dec = await decodeCustomDrumSample(ctx, "dropped", new ArrayBuffer(16), { name: "Dropped.wav" });
  assert.equal(dec.name, "Dropped.wav");
  assert.deepEqual(listCustomDrumSamples().map((s) => s.id).sort(), ["dropped", "my-snap"]);

  const dm = new DrumMachine(ctx, ctx.destination);
  const ch = dm.channel("indie");
  const n = ctx.sources.length;
  assert.ok(dm.trigger(ch, "clap", 0.1, 100, { piece: { customSampleId: "my-snap", tune: 2 } }));
  const src = ctx.sources.slice(n).find((s) => s.kind === "buffer" && s.buffer === buf);
  assert.ok(src, "the custom sample played");
  assert.ok(Math.abs(src.playbackRate.value - 2 ** (2 / 12)) < 0.012);
  assert.ok(removeCustomDrumSample("dropped"));
  assert.deepEqual(listCustomDrumSamples().map((s) => s.id), ["my-snap"]);
  // An unknown custom id falls back to the kit's own voice.
  assert.ok(dm.trigger(ch, "clap", 0.2, 100, { piece: { customSampleId: "missing" } }));
});

test("kit-id form and sidechain wiring stay intact", () => {
  const ctx = new MockContext();
  const dm = new DrumMachine(ctx, ctx.destination);
  const kicks = [];
  dm.onKick = (t, v) => kicks.push([t, v]);
  const extra = [];
  assert.ok(dm.trigger("rock", "kick", 0.25, 127, null, { onKick: (t) => extra.push(t) }));
  assert.ok(dm.play("house", "snare", 0.5, 90));
  assert.ok(dm.trigger("nope", "ride", 0.6));
  assert.equal(kicks.length, 1);
  assert.equal(kicks[0][0], 0.25);
  assert.deepEqual(extra, [0.25]);
  assert.equal(dm.kitChannels.size, 3);
});

test("no em dashes in the drum engine sources", () => {
  for (const f of ["web/studio/drums.js", "web/studio/midi.js", "tests/drums_pro.test.mjs", "web/studio/samples/drums/manifest.json"]) {
    assert.ok(!readFileSync(join(ROOT, f), "utf8").includes(EM_DASH), f);
  }
});
