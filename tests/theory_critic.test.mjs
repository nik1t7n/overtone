// Overtone 2 engine: SF2 parser and player, master bus DSP, music theory, groove, self-critic and the new Song IR
// ops. Run: node --test tests/theory_critic.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSF2, SoundFontBank, GM_PROGRAMS, GM_DRUM_NOTES, GM_DRUM_KITS, SF2_INSTRUMENTS } from "../web/studio/soundfont.js";
import { MasterBus, busForNode, normalizeFx, normalizeBus, makeImpulse, BUS_DEFAULTS } from "../web/studio/dsp.js";
import { parseKey, isInScale, snapToScale, parseChord, chordTimeline, buildChordProgression, buildBassline, buildDrumGroove, humanizeLayerNotes, VOICINGS, BASS_STYLES, DRUM_STYLES } from "../web/studio/theory.js";
import { critiqueSong } from "../web/studio/critic.js";
import { applyPatch, normalize, critiqueSong as critiqueFromIr } from "../web/studio/song_ir.js";
import { GM_PROGRAM_MAP, GM_DRUM_MAP } from "../web/studio/midi.js";
import { SoundEngine, INSTRUMENT_MAP } from "../web/studio/sound.js";
import { DrumMachine } from "../web/studio/drums.js";

// ---------------------------------------------------------------- strict mock AudioContext
class Param {
  constructor(v = 0) { this.value = v; this.events = []; }
  check(v, t) { assert.ok(Number.isFinite(v), `non-finite param value ${v}`); assert.ok(Number.isFinite(t) && t >= 0, `bad time ${t}`); }
  setValueAtTime(v, t) { this.check(v, t); this.events.push(["set", v, t]); return this; }
  linearRampToValueAtTime(v, t) { this.check(v, t); this.events.push(["lin", v, t]); return this; }
  exponentialRampToValueAtTime(v, t) { this.check(v, t); assert.notEqual(v, 0); this.events.push(["exp", v, t]); return this; }
  setTargetAtTime(v, t, tc) { this.check(v, t); assert.ok(Number.isFinite(tc) && tc >= 0); this.events.push(["target", v, t, tc]); return this; }
  cancelScheduledValues(t) { assert.ok(Number.isFinite(t)); return this; }
  cancelAndHoldAtTime(t) { assert.ok(Number.isFinite(t)); return this; }
}
class Node {
  constructor(ctx, kind, params = {}) { this.ctx = ctx; this.kind = kind; this.outs = new Set(); for (const [k, v] of Object.entries(params)) this[k] = new Param(v); ctx.nodes.push(this); }
  connect(dest) { assert.ok(dest instanceof Node || dest instanceof Param, `connect to ${dest}`); this.outs.add(dest); return dest; }
  disconnect() { this.outs.clear(); }
}
class Source extends Node {
  start(t = 0) { assert.ok(!this.started, "start() twice"); assert.ok(Number.isFinite(t)); this.started = true; this.ctx.sources.push(this); }
  stop(t = 0) { assert.ok(this.started, "stop() before start()"); assert.ok(Number.isFinite(t)); if (this.stopped) throw new Error("InvalidStateError"); this.stopped = true; }
}
class MockContext {
  constructor({ convolver = true } = {}) {
    this.nodes = []; this.sources = []; this.currentTime = 0; this.sampleRate = 48000; this.destination = new Node(this, "destination");
    if (!convolver) this.createConvolver = undefined;
  }
  createGain() { return new Node(this, "gain", { gain: 1 }); }
  createBiquadFilter() { const n = new Node(this, "biquad", { frequency: 350, Q: 1, gain: 0, detune: 0 }); n.type = "lowpass"; return n; }
  createOscillator() { const n = new Source(this, "osc", { frequency: 440, detune: 0 }); n.type = "sine"; return n; }
  createBufferSource() { return new Source(this, "buffer", { playbackRate: 1, detune: 0 }); }
  createWaveShaper() { const n = new Node(this, "shaper"); n.curve = null; return n; }
  createConvolver() { return new Node(this, "convolver"); }
  createStereoPanner() { return new Node(this, "panner", { pan: 0 }); }
  createDelay() { return new Node(this, "delay", { delayTime: 0 }); }
  createDynamicsCompressor() { return new Node(this, "comp", { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }); }
  createBuffer(ch, len, rate) { assert.ok(len >= 1 && rate >= 3000); const d = Array.from({ length: ch }, () => new Float32Array(len)); return { numberOfChannels: ch, length: len, sampleRate: rate, getChannelData: (i) => d[i] }; }
  resume() { return Promise.resolve(); }
}
const reaches = (node, target, seen = new Set()) => {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const o of node.outs) if (o instanceof Node && reaches(o, target, seen)) return true;
  return false;
};

// ---------------------------------------------------------------- a tiny SF2, byte by byte
const enc = (s, len = s.length) => { const b = new Uint8Array(len); for (let i = 0; i < Math.min(len, s.length); i++) b[i] = s.charCodeAt(i); return b; };
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
function chunk(id, body) {
  const out = new Uint8Array(8 + body.length + (body.length & 1));
  out.set(enc(id, 4)); new DataView(out.buffer).setUint32(4, body.length, true); out.set(body, 8);
  return out;
}
const list = (type, ...chunks) => chunk("LIST", cat(enc(type, 4), ...chunks));
function records(size, rows, write) { const b = new Uint8Array(size * rows.length), v = new DataView(b.buffer); rows.forEach((r, i) => write(v, i * size, r, b)); return b; }
const gens = (rows) => records(4, rows, (v, o, [oper, a, b]) => { v.setUint16(o, oper, true); if (b === undefined) v.setInt16(o + 2, a, true); else { v.setUint8(o + 2, a); v.setUint8(o + 3, b); } });
const bags = (rows) => records(4, rows, (v, o, g) => { v.setUint16(o, g, true); v.setUint16(o + 2, 0, true); });

function buildSF2() {
  const pcm = new Int16Array(492);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i / 5) * 12000);
  const phdr = records(38, [["Test EP", 4, 0, 0], ["Test Kit", 0, 128, 1], ["EOP", 0, 0, 2]], (v, o, [name, prog, bank, bag], b) => {
    b.set(enc(name, 20), o); v.setUint16(o + 20, prog, true); v.setUint16(o + 22, bank, true); v.setUint16(o + 24, bag, true);
  });
  const pgen = gens([[52, 5], [41, 0], [43, 35, 40], [41, 0], [0, 0]]); // fineTune +5, instrument 0 | keyRange 35-40, instrument 0
  const inst = records(22, [["EP Inst", 0], ["EOI", 3]], (v, o, [name, bag], b) => { b.set(enc(name, 20), o); v.setUint16(o + 20, bag, true); });
  const igen = gens([
    [38, 1200],                                   // global zone: release 2 s
    [43, 0, 59], [58, 57], [54, 1], [52, -10], [53, 0], // zone A: keys 0-59, root 57, loop, fine -10, sample 0
    [43, 60, 127], [48, 60], [53, 1],             // zone B: keys 60-127, 6 dB attenuation, sample 1
    [0, 0],
  ]);
  const shdr = records(46, [["S0", 0, 200, 50, 150, 22050, 60, 0], ["S1", 246, 446, 300, 400, 44100, 72, 3], ["EOS", 0, 0, 0, 0, 0, 0, 0]], (v, o, [name, s, e, ls, le, rate, pitch, corr], b) => {
    b.set(enc(name, 20), o); v.setUint32(o + 20, s, true); v.setUint32(o + 24, e, true); v.setUint32(o + 28, ls, true); v.setUint32(o + 32, le, true);
    v.setUint32(o + 36, rate, true); v.setUint8(o + 40, pitch); v.setInt8(o + 41, corr); v.setUint16(o + 42, 0, true); v.setUint16(o + 44, 1, true);
  });
  const body = cat(enc("sfbk"),
    list("INFO", chunk("ifil", new Uint8Array([2, 0, 1, 0])), chunk("INAM", enc("Tiny Bank\0"))),
    list("sdta", chunk("smpl", new Uint8Array(pcm.buffer))),
    list("pdta", chunk("phdr", phdr), chunk("pbag", bags([0, 2, 4])), chunk("pmod", new Uint8Array(10)), chunk("pgen", pgen),
      chunk("inst", inst), chunk("ibag", bags([0, 1, 6, 9])), chunk("imod", new Uint8Array(10)), chunk("igen", igen), chunk("shdr", shdr)));
  return { buffer: chunk("RIFF", body).buffer, pcm };
}

test("parseSF2: presets, instrument zones, root keys, loops, tuning, envelopes and PCM", () => {
  const { buffer, pcm } = buildSF2();
  const sf = parseSF2(buffer);
  assert.equal(sf.name, "Tiny Bank");
  assert.deepEqual(sf.presets.map((p) => [p.name, p.program, p.bank]), [["Test EP", 4, 0], ["Test Kit", 0, 128]]);
  assert.deepEqual(sf.instruments, [{ name: "EP Inst", zones: 2 }]);
  assert.equal(sf.samples.length, 2);
  assert.deepEqual([sf.samples[1].start, sf.samples[1].loopStart, sf.samples[1].sampleRate, sf.samples[1].originalPitch, sf.samples[1].pitchCorrection], [246, 300, 44100, 72, 3]);
  assert.equal(sf.pcm.length, pcm.length);
  assert.equal(sf.pcm[10], pcm[10]);
  assert.equal(sf.pcm[300], pcm[300]);
  const [a, b] = sf.presets[0].regions;
  assert.deepEqual([a.keyLo, a.keyHi, a.rootKey, a.loopMode, a.loopStart, a.loopEnd, a.sampleRate], [0, 59, 57, 1, 50, 150, 22050]);
  assert.equal(a.tune, -5, "instrument fine tune -10 plus preset offset +5");
  assert.ok(Math.abs(a.release - 2) < 1e-9, "global zone release (1200 timecents) is inherited");
  assert.ok(a.attack < 0.002, "default attack is instant");
  assert.deepEqual([b.keyLo, b.keyHi, b.rootKey, b.attenuation, b.tune, b.loopStart, b.loopMode], [60, 127, 72, 6, 8, 54, 0]);
  // The drum preset narrows the key range: zone A intersected to 35..40, zone B falls out entirely.
  assert.deepEqual(sf.presets[1].regions.map((r) => [r.keyLo, r.keyHi]), [[35, 40]]);
  // A typed-array view into a bigger buffer parses the same.
  const wrapped = new Uint8Array(buffer.byteLength + 4); wrapped.set(new Uint8Array(buffer), 2);
  assert.equal(parseSF2(wrapped.subarray(2, 2 + buffer.byteLength)).presets.length, 2);
});

test("parseSF2 rejects junk with a clear error", () => {
  assert.throws(() => parseSF2(new ArrayBuffer(4)), /sf2/);
  assert.throws(() => parseSF2(chunk("RIFF", enc("WAVE")).buffer), /sfbk/);
  assert.throws(() => parseSF2(chunk("RIFF", cat(enc("sfbk"), list("INFO"))).buffer), /sdta or pdta/);
  assert.throws(() => parseSF2(null), /sf2/);
});

test("SoundFontBank plays a pitched, looped, enveloped note and releases it cleanly", async () => {
  const bank = new SoundFontBank();
  assert.equal(bank.ready, false);
  assert.equal(bank.playNote(new MockContext(), null, { program: 4, midi: 60 }), null, "nothing plays before a bank loads");
  assert.equal(bank.load(buildSF2().buffer), true);
  assert.ok(bank.hasProgram(4) && bank.hasProgram(0, 128) && !bank.hasProgram(0));
  const ctx = new MockContext();
  const out = ctx.createGain();
  const release = bank.playNote(ctx, out, { program: 4, midi: 57, time: 0.1, vel: 100 });
  assert.equal(typeof release, "function");
  const src = ctx.sources[0];
  assert.ok(Math.abs(src.playbackRate.value - 2 ** (-0.05 / 12)) < 1e-9, "root key 57, tune -5 cents");
  assert.equal(src.loop, true);
  assert.ok(Math.abs(src.loopStart - 50 / 22050) < 1e-12 && Math.abs(src.loopEnd - 150 / 22050) < 1e-12);
  assert.equal(src.buffer.sampleRate, 22050);
  assert.ok(reaches(src, out));
  release(0.5); release(0.6);
  assert.ok(src.stopped);
  src.onended();
  assert.ok(!reaches(src, out), "voice torn down after it ends");
  // Above key 60 the second sample plays, one-shot, with its own root.
  const r2 = bank.playNote(ctx, out, { program: 4, midi: 72, time: 0, dur: 0.3, vel: 0.5 });
  const src2 = ctx.sources[1];
  assert.ok(r2 && src2.stopped && !src2.loop);
  assert.ok(Math.abs(src2.playbackRate.value - 2 ** (0.08 / 12)) < 1e-9);
  // Buffers are built once per context.
  bank.playNote(ctx, out, { program: 4, midi: 50, time: 0, dur: 0.2 });
  assert.equal(ctx.sources[2].buffer, src.buffer);
  assert.ok(bank.playDrum(ctx, out, { kit: "lofi", drum: "kick", time: 0 }), "GM kick 36 is in the drum preset's 35..40 range");
  assert.equal(bank.playDrum(ctx, out, { kit: "lofi", drum: "crash" }), null, "crash 49 is outside it");
  // No network, no IndexedDB: loadFromUrl resolves false instead of throwing.
  const off = new SoundFontBank();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try { assert.equal(await off.loadFromUrl("/api/soundfont"), false); } finally { globalThis.fetch = prevFetch; }
  assert.equal(off.ready, false);
  assert.match(off.status().error, /404/);
});

test("GM tables align with midi.js and cover every instrument", () => {
  assert.deepEqual(GM_PROGRAMS, GM_PROGRAM_MAP);
  assert.deepEqual(GM_DRUM_NOTES, GM_DRUM_MAP);
  for (const id of Object.keys(INSTRUMENT_MAP)) assert.ok(Number.isInteger(GM_PROGRAMS[id]), id);
  for (const id of SF2_INSTRUMENTS) assert.ok(INSTRUMENT_MAP[id], id);
  for (const p of Object.values(GM_DRUM_KITS)) assert.ok(p >= 0 && p < 128);
});

test("sound engine: SF2 voices when a bank is loaded, synths otherwise, same API", () => {
  const ctx = new MockContext();
  const eng = new SoundEngine();
  eng.preload = () => Promise.resolve();
  eng.ensure(ctx);
  assert.equal(eng.soundFontStatus().ready, false);
  const before = ctx.sources.length;
  eng.noteOn(57, 0, 0.8, "epiano")(0.4);
  assert.ok(ctx.sources.slice(before).every((s) => s.kind === "osc"), "synth Rhodes without a bank");
  eng.soundfont.load(buildSF2().buffer);
  assert.ok(eng.soundFontStatus().ready);
  const mid = ctx.sources.length;
  eng.noteOn(57, 0, 0.8, "epiano")(0.4);
  const sf = ctx.sources.slice(mid);
  assert.equal(sf.length, 1); assert.equal(sf[0].kind, "buffer"); assert.equal(sf[0].loop, true);
  assert.ok(reaches(sf[0], eng.bus), "SF2 voice goes through the engine bus");
  const synth = ctx.sources.length;
  eng.noteOn(48, 0, 0.8, "supersaw")(0.3); // synth-native patches keep their engine
  assert.ok(ctx.sources.slice(synth).every((s) => s.kind === "osc"));
  eng.useSoundFont = false;
  const off = ctx.sources.length;
  eng.noteOn(57, 0, 0.8, "epiano")(0.3);
  assert.ok(ctx.sources.slice(off).every((s) => s.kind === "osc"));
});

test("master bus: chain, settings, sidechain, track channels, no-convolver fallback", () => {
  const ctx = new MockContext();
  const bus = new MasterBus(ctx);
  assert.ok(reaches(bus.input, ctx.destination) && reaches(bus.duck, ctx.destination));
  assert.ok(bus.limiter.outs.has(bus.safety) && bus.safety.outs.has(ctx.destination));
  assert.ok(bus.reverb && reaches(bus.glue, bus.reverb));
  assert.equal(busForNode(bus.glue), bus);
  assert.equal(busForNode(ctx.createGain()), null);
  assert.deepEqual(bus.applySettings({ warmth: 200, glue: -5, space: "x" }), { ...BUS_DEFAULTS, warmth: 100, glue: 0 });
  assert.equal(bus.triggerSidechain(0.5), 0, "sidechain 0 does nothing");
  bus.applySettings({ sidechain: 100 });
  assert.equal(bus.triggerSidechain(0.5), 6);
  const ev = bus.duck.gain.events.filter((e) => e[0] === "target");
  const dip = ev[ev.length - 2], back = ev[ev.length - 1];
  assert.ok(Math.abs(dip[1] - 10 ** (-6 / 20)) < 1e-9 && dip[2] === 0.5, "ducks 6 dB at the kick");
  assert.equal(back[1], 1); assert.ok(back[2] > 0.5 && back[2] + back[3] * 3 < 0.5 + 0.2, "recovers within about 140 ms");
  assert.equal(bus.triggerSidechain(1, 50), 3, "amount as a percent");
  const ch = bus.createTrackChannel({ pan: -0.5, reverb: 40, drive: 0.3, chorus: 0.2 }, { duck: true });
  assert.ok(reaches(ch.input, bus.duck) && reaches(ch.input, bus.reverbIn));
  assert.deepEqual(ch.setFx({ pan: 3 }), { pan: 0.03, reverb: 0, drive: 0, chorus: 0, delay: 0, tone: 0.5, sustain: 0.5 });
  ch.disconnect();
  assert.ok(!reaches(ch.input, bus.duck));
  assert.ok(ctx.sources.every((s) => s.stopped), "chorus LFO stops with the channel");
  const bare = new MockContext({ convolver: false });
  const b2 = new MasterBus(bare);
  assert.equal(b2.reverb, null);
  assert.ok(reaches(b2.input, bare.destination));
  // Impulses are deterministic and cached per context.
  assert.equal(makeImpulse(ctx, "plate"), makeImpulse(ctx, "plate"));
  assert.deepEqual([...makeImpulse(new MockContext(), "room").getChannelData(0).slice(300, 305)], [...makeImpulse(new MockContext(), "room").getChannelData(0).slice(300, 305)]);
});

test("drums pump the sidechain on every kick when they feed a master bus", () => {
  const ctx = new MockContext();
  const eng = new SoundEngine();
  eng.preload = () => Promise.resolve();
  eng.ensure(ctx);
  eng.setBus({ sidechain: 80 });
  const dm = new DrumMachine(ctx, eng.comp);
  assert.equal(typeof dm.onKick, "function");
  const calls = [];
  const orig = eng.master.triggerSidechain.bind(eng.master);
  eng.master.triggerSidechain = (t, a) => { calls.push(t); return orig(t, a); };
  const ch = dm.channel("rock");
  dm.trigger(ch, "kick", 0.25); dm.trigger(ch, "snare", 0.5); dm.trigger(ch, "kick", 0.75);
  assert.deepEqual(calls, [0.25, 0.75]);
  assert.equal(new DrumMachine(ctx, ctx.destination).onKick, null, "a plain output has no sidechain");
  // Bass instruments land on the ducked sub-bus; layer channels route by instrument.
  const n0 = ctx.nodes.length;
  eng.noteOn(36, 0, 0.8, "synthbass")(0.2);
  assert.ok(ctx.nodes.slice(n0).some((n) => reaches(n, eng.master.duck)));
  const bassCh = eng.layerChannel("rockbass", { pan: 0.2 });
  assert.ok(reaches(bassCh.input, eng.master.duck));
  const keysCh = eng.layerChannel("piano");
  assert.ok(reaches(keysCh.input, eng.master.input) && !reaches(keysCh.input, eng.master.duck));
  assert.deepEqual(eng.setBus({ warmth: 70 }), { ...BUS_DEFAULTS, warmth: 70 });
  assert.equal(eng.setBus(null), null);
});

// ---------------------------------------------------------------- theory
test("keys and scales: parse, membership, snapping", () => {
  assert.deepEqual(parseKey("A minor"), { rootPc: 9, mode: "minor", scalePcs: [9, 11, 0, 2, 4, 5, 7], tonic: "A" });
  assert.equal(parseKey("F# major").rootPc, 6);
  assert.equal(parseKey("Bb").mode, "major");
  assert.equal(parseKey("am").mode, "minor");
  assert.equal(parseKey("D dorian").mode, "dorian");
  assert.equal(parseKey("c harmonic minor").mode, "harmonic_minor");
  assert.equal(parseKey("Eb aeolian").mode, "minor");
  assert.deepEqual(parseKey("nonsense"), { rootPc: 0, mode: "major", scalePcs: [0, 2, 4, 5, 7, 9, 11], tonic: "C" });
  assert.ok(isInScale(60, "C major") && !isInScale(61, "C major") && isInScale(66, "G major"));
  assert.equal(snapToScale(61, "C major"), 60, "tie goes down");
  assert.equal(snapToScale(66, "C major"), 65);
  assert.equal(snapToScale(70, "A minor"), 69);
  assert.equal(snapToScale(64, "C major"), 64);
});

test("chord symbols: qualities, accidentals, slash bass, Roman numerals, junk", () => {
  const pcs = (s, k) => parseChord(s, k)?.pcs;
  assert.deepEqual(pcs("C"), [0, 4, 7]);
  assert.deepEqual(pcs("Am"), [9, 0, 4]);
  assert.deepEqual(pcs("G7"), [7, 11, 2, 5]);
  assert.deepEqual(pcs("Fmaj7"), [5, 9, 0, 4]);
  assert.deepEqual(pcs("Dm7"), [2, 5, 9, 0]);
  assert.deepEqual(pcs("Bdim"), [11, 2, 5]);
  assert.deepEqual(pcs("Caug"), [0, 4, 8]);
  assert.deepEqual(pcs("Dsus2"), [2, 4, 9]);
  assert.deepEqual(pcs("Gsus4"), [7, 0, 2]);
  assert.deepEqual(pcs("Cadd9"), [0, 4, 7, 2]);
  assert.deepEqual(pcs("Am9"), [9, 0, 4, 7, 11]);
  assert.deepEqual(pcs("Fmaj9"), [5, 9, 0, 4, 7]);
  assert.deepEqual(pcs("E5"), [4, 11]);
  assert.deepEqual(pcs("Eb"), [3, 7, 10]);
  assert.deepEqual(pcs("F#m"), [6, 9, 1]);
  assert.deepEqual(pcs("Bbmaj7"), [10, 2, 5, 9]);
  const gb = parseChord("G/B");
  assert.equal(gb.rootPc, 7); assert.equal(gb.bassPc, 11); assert.equal(gb.quality, "major");
  assert.equal(parseChord("Am7").quality, "m7");
  assert.deepEqual(pcs("vi", "C major"), [9, 0, 4]);
  assert.deepEqual(pcs("V7", "C major"), [7, 11, 2, 5]);
  assert.deepEqual(pcs("bVII", "C major"), [10, 2, 5]);
  assert.deepEqual(pcs("VI", "D minor"), [10, 2, 5]);
  assert.deepEqual(pcs("bVI", "D minor"), [10, 2, 5]);
  for (const junk of ["", "H", "Cxyz", "vi", null, 42, "C/Q"]) assert.equal(parseChord(junk), null, String(junk));
  const tl = chordTimeline("Am F | C-G", 20, 4);
  assert.deepEqual(tl.map((c) => [c.chord.symbol, c.start, c.beats]), [["Am", 0, 4], ["F", 4, 4], ["C", 8, 4], ["G", 12, 4], ["Am", 16, 4]]);
  assert.deepEqual(chordTimeline([{ chord: "C", beats: 2 }, { symbol: "G", bars: 1 }, "junk"], 6, 4).map((c) => [c.chord.symbol, c.beats]), [["C", 2], ["G", 4]]);
});

const span = (notes) => [Math.min(...notes.map((n) => n.start)), Math.max(...notes.map((n) => n.start + n.dur))];
const validNote = (n) => Number.isInteger(n.pitch) && n.pitch >= 0 && n.pitch <= 127 && n.start >= 0 && n.dur > 0 && n.vel >= 1 && n.vel <= 127;

test("chord voicings: every style is valid, in the span, made of chord tones, voice-led", () => {
  const prog = "Am F C G";
  const chordAt = (b) => [parseChord("Am"), parseChord("F"), parseChord("C"), parseChord("G")][Math.floor((b - 8) / 4) % 4];
  for (const voicing of VOICINGS) {
    const notes = buildChordProgression({ chords: prog, spanStart: 8, spanBeats: 16, voicing, energy: 70 });
    assert.ok(notes.length >= 8, `${voicing}: ${notes.length}`);
    assert.ok(notes.every(validNote), voicing);
    const [a, b] = span(notes);
    assert.ok(a >= 8 && b <= 24 + 1e-9, `${voicing} leaves its span: ${a}..${b}`);
    for (const n of notes) assert.ok(chordAt(n.start).pcs.includes(n.pitch % 12), `${voicing}: ${n.pitch} at ${n.start} not in chord`);
    assert.deepEqual(buildChordProgression({ chords: prog, spanStart: 8, spanBeats: 16, voicing, energy: 70 }), notes, `${voicing} is deterministic`);
  }
  // Voice leading: the right hand of Am -> F moves by small steps, not a jump.
  const piano = buildChordProgression({ chords: "Am F", spanBeats: 8, voicing: "pad", energy: 50, octave: 4 });
  const upper = (t) => piano.filter((n) => n.start === t).map((n) => n.pitch).slice(1);
  const move = upper(0).reduce((acc, p, i) => acc + Math.abs(p - upper(4)[i]), 0);
  assert.ok(move <= 4, `pad voice leading moved ${move} semitones`);
  // Energy drives density and velocity.
  const calm = buildChordProgression({ chords: prog, spanBeats: 16, voicing: "piano", energy: 20 });
  const peak = buildChordProgression({ chords: prog, spanBeats: 16, voicing: "piano", energy: 95 });
  assert.ok(peak.length > calm.length);
  const avg = (ns) => ns.reduce((a, n) => a + n.vel, 0) / ns.length;
  assert.ok(avg(peak) > avg(calm) + 20);
  assert.deepEqual(buildChordProgression({ chords: "junk", spanBeats: 8 }), []);
  // Guitar strums ripple low to high on a downstroke.
  const strum = buildChordProgression({ chords: "E", spanBeats: 4, voicing: "guitar_strum", energy: 20 });
  assert.ok(strum.length >= 4 && strum.every((n, i) => !i || (n.start > strum[i - 1].start && n.pitch > strum[i - 1].pitch)));
  // Power chords are root, fifth, octave of the chord root, even over a slash bass.
  const pc = buildChordProgression({ chords: "A/C#", spanBeats: 1, voicing: "power_chords", energy: 20 });
  assert.deepEqual(pc.map((n) => n.pitch % 12).sort(), [4, 9, 9]);
});

test("basslines: every style stays low, on the grid, and lands on the chord root", () => {
  for (const style of BASS_STYLES) {
    const notes = buildBassline({ chords: "Am F C G", spanStart: 4, spanBeats: 16, style, energy: 75, key: "A minor" });
    assert.ok(notes.length >= 4 && notes.every(validNote), style);
    const [a, b] = span(notes);
    assert.ok(a >= 4 && b <= 20 + 1e-9, style);
    assert.ok(notes.every((n) => n.pitch >= 24 && n.pitch <= 67), `${style} register`);
    // The first note of each chord (offbeat for house) is the root.
    for (const [i, root] of [9, 5, 0, 7].entries()) {
      const first = notes.find((n) => n.start >= 4 + i * 4 - 1e-9);
      assert.equal(first.pitch % 12, root, `${style} chord ${i}`);
    }
  }
  const walk = buildBassline({ chords: "C G", spanBeats: 8, style: "walking", key: "C major" });
  assert.equal(walk.length, 8);
  assert.ok(walk.every((n) => isInScale(n.pitch, "C major")), "walking approaches stay in the key when it is given");
  assert.deepEqual(buildBassline({ chords: "C", spanBeats: 4, style: "sub_duck" }).length, 1);
});

test("drum grooves: every style, ghost notes, hat dynamics, fills, determinism", () => {
  for (const style of DRUM_STYLES) {
    const hits = buildDrumGroove({ spanStartStep: 32, spanSteps: 64, style, energy: 80, fill: true });
    assert.ok(hits.length > 20, style);
    assert.ok(hits.every((h) => h.step >= 32 && h.step < 96 && h.vel >= 1 && h.vel <= 127), style);
    assert.ok(hits.some((h) => h.drum === "kick" && h.step === 32), `${style} kick on the downbeat`);
    assert.ok(hits.some((h) => h.drum === "snare" || h.drum === "clap"), style);
    assert.ok(hits.some((h) => h.drum === "crash" && h.step === 32), `${style} crash into the section`);
    const fill = hits.filter((h) => h.step >= 88 && (h.drum === "tom" || h.drum === "snare" || h.drum === "clap"));
    assert.ok(fill.length >= 3, `${style} fill`);
    assert.ok(fill[fill.length - 1].vel > fill[0].vel, `${style} fill builds`);
    assert.deepEqual(buildDrumGroove({ spanStartStep: 32, spanSteps: 64, style, energy: 80, fill: true }), hits);
    const keys = hits.map((h) => `${h.step}:${h.drum}`);
    assert.equal(new Set(keys).size, keys.length, `${style}: one hit per drum per step`);
  }
  const pop = buildDrumGroove({ spanSteps: 16, style: "pop", energy: 60 });
  const ghosts = pop.filter((h) => h.drum === "snare" && h.vel < 50);
  assert.ok(ghosts.length >= 1, "ghost snares");
  const hats = pop.filter((h) => h.drum === "ch");
  assert.ok(Math.max(...hats.map((h) => h.vel)) - Math.min(...hats.map((h) => h.vel)) >= 10, "hats accent the beat");
  const calm = buildDrumGroove({ spanSteps: 64, style: "house", energy: 10 }), loud = buildDrumGroove({ spanSteps: 64, style: "house", energy: 95 });
  assert.ok(loud.length > calm.length && !calm.some((h) => h.drum === "crash"));
  const metal = buildDrumGroove({ spanSteps: 16, style: "metal", energy: 95 });
  assert.equal(metal.filter((h) => h.drum === "kick").length, 16, "double kick 16ths at peak");
});

test("humanize: seeded, swing on off-beat 8ths, strum low to high, ends kept", () => {
  const chord = [{ pitch: 67, start: 0, dur: 2, vel: 80 }, { pitch: 60, start: 0, dur: 2, vel: 80 }, { pitch: 64, start: 0, dur: 2, vel: 80 }, { pitch: 72, start: 0.5, dur: 0.5, vel: 80 }];
  const frozen = JSON.stringify(chord);
  const a = humanizeLayerNotes(chord, { swing: 0.6, strumMs: 20, bpm: 120 });
  assert.equal(JSON.stringify(chord), frozen, "input untouched");
  const at = (arr, p) => arr.find((n) => n.pitch === p);
  assert.equal(at(a, 60).start, 0);
  assert.ok(Math.abs(at(a, 64).start - 0.04) < 1e-4 && Math.abs(at(a, 67).start - 0.08) < 1e-4, "20 ms per string at 120 BPM");
  assert.ok(Math.abs(at(a, 72).start - (0.5 + 0.6 / 6)) < 1e-4, "swing pushes the off-beat 8th");
  assert.ok(Math.abs(at(a, 67).start + at(a, 67).dur - 2) < 1e-4, "ends stay put");
  const h1 = humanizeLayerNotes(chord, { humanizeMs: 15, bpm: 100, seed: "s" }), h2 = humanizeLayerNotes(chord, { humanizeMs: 15, bpm: 100, seed: "s" });
  assert.deepEqual(h1, h2);
  assert.notDeepEqual(h1, humanizeLayerNotes(chord, { humanizeMs: 15, bpm: 100, seed: "t" }));
  assert.ok(h1.every((n) => n.start >= 0 && Math.abs(n.start - chord.find((c) => c.pitch === n.pitch).start) <= 0.025 + 1e-9));
  assert.deepEqual(humanizeLayerNotes(null), []);
  assert.deepEqual(humanizeLayerNotes([{ pitch: 60, start: 1, dur: 1, vel: 90 }], { swing: 50 }), [{ pitch: 60, start: 1, dur: 1, vel: 90 }]);
});

// ---------------------------------------------------------------- critic
const song = (layers, sections = [{ id: "a", bars: 2 }, { id: "b", bars: 2 }]) => normalize({ key: "C major", bpm: 120, sections, layers });

test("critic: catches bass/lead semitone clashes", () => {
  const ir = song([
    { id: "bass", role: "bass", instrument: "synthbass", notes: [0, 2, 4, 6].map((s) => ({ pitch: 36, start: s, dur: 2, vel: 90 })) },
    { id: "lead", role: "melody", instrument: "lead", notes: [0, 2, 4, 6].map((s) => ({ pitch: 61, start: s, dur: 2, vel: 90 })) },
  ]);
  const r = critiqueSong(ir);
  const clash = r.issues.find((i) => i.code === "semitone_clash");
  assert.ok(clash && clash.severity === "error" && clash.layerId === "lead" && clash.sectionId === "a", JSON.stringify(r.issues));
  assert.ok(!r.ok && r.score < 85);
  assert.ok(r.issues.some((i) => i.code === "out_of_scale" && i.layerId === "lead"));
  // A short passing tone does not count.
  const passing = song([
    { id: "bass", role: "bass", instrument: "synthbass", notes: [{ pitch: 36, start: 0, dur: 4, vel: 90 }] },
    { id: "lead", instrument: "lead", notes: [{ pitch: 61, start: 1, dur: 0.25, vel: 90 }, { pitch: 64, start: 1.25, dur: 2, vel: 90 }] },
  ]);
  assert.ok(!critiqueSong(passing).issues.some((i) => i.code === "semitone_clash"));
});

test("critic: catches muddy low clusters, not low fifths and octaves", () => {
  const mud = song([{ id: "keys", role: "chords", instrument: "piano", notes: [0, 4, 8, 12].flatMap((s) => [36, 40, 43].map((pitch) => ({ pitch, start: s, dur: 4, vel: 80 }))) }]);
  const r = critiqueSong(mud);
  assert.ok(r.issues.some((i) => i.code === "muddy_low_register" && i.layerId === "keys"));
  const power = song([{ id: "gtr", instrument: "rock_guitar", notes: [0, 4, 8, 12].flatMap((s) => [28, 35, 40].map((pitch) => ({ pitch, start: s, dur: 4, vel: 80 }))) }]);
  assert.ok(!critiqueSong(power).issues.some((i) => i.code === "muddy_low_register"));
});

test("critic: flat energy, empty and silent layers, out of bounds, overlaps, clipping risk", () => {
  const flat = song([{ id: "keys", instrument: "piano", notes: Array.from({ length: 24 }, (_, i) => ({ pitch: 60 + (i % 3) * 4, start: i, dur: 1, vel: 80 })) }],
    [{ id: "a", bars: 2 }, { id: "b", bars: 2 }, { id: "c", bars: 2 }]);
  assert.ok(critiqueSong(flat).issues.some((i) => i.code === "flat_energy"));
  const bad = song([
    { id: "empty", instrument: "piano", notes: [] },
    { id: "quiet", instrument: "piano", volume: 0, notes: [{ pitch: 60, start: 0, dur: 1, vel: 5 }] },
    { id: "late", instrument: "piano", notes: [{ pitch: 60, start: 40, dur: 1, vel: 80 }, { pitch: 64, start: 0, dur: 1, vel: 80 }, { pitch: 64, start: 0.5, dur: 1, vel: 80 }] },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `loud${i}`, instrument: "piano", volume: 1, notes: [{ pitch: 72, start: i, dur: 1, vel: 127 }] })),
  ]);
  const codes = new Set(critiqueSong(bad).issues.map((i) => `${i.code}:${i.layerId || ""}`));
  for (const want of ["empty_layer:empty", "silent_layer:quiet", "out_of_bounds:late", "note_overlap:late", "clipping_risk:"]) assert.ok(codes.has(want), want);
  const r = critiqueSong(bad);
  assert.equal(r.ok, false);
  assert.ok(r.issues[0].severity === "error", "most severe first");
  assert.ok(r.issues.every((i) => i.message && i.fixHint && ["error", "warn", "info"].includes(i.severity)));
  assert.equal(critiqueSong({}).issues[0].code, "no_layers");
  assert.equal(critiqueSong(null).score >= 0, true);
});

test("critic: a generated arrangement with an energy arc scores clean, fast", () => {
  let ir = normalize({ key: "A minor", bpm: 120, sections: [{ id: "intro", bars: 4, energy: 35 }, { id: "verse", bars: 8, energy: 55 }, { id: "chorus", bars: 8, energy: 90 }] });
  ir = applyPatch(ir, { ops: [
    { op: "apply_chord_progression", layerId: "keys", chords: "Am F C G", voicing: "piano" },
    { op: "generate_bassline", layerId: "bass", chords: "Am F C G", style: "eighth_rock" },
    { op: "generate_drum_groove", layerId: "drums", style: "jrock" },
  ] }).ir;
  const r = critiqueSong(ir);
  assert.ok(r.ok && r.score >= 95, JSON.stringify(r.issues));
  assert.equal(critiqueFromIr, critiqueSong, "song_ir re-exports the critic");
  // A long, dense song still critiques well under 50 ms.
  const big = normalize({ ...ir, sections: Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, bars: 8, energy: 40 + i * 5 })) });
  const filled = applyPatch(big, { ops: [
    { op: "apply_chord_progression", layerId: "keys", chords: "Am F C G", voicing: "guitar_strum" },
    { op: "apply_chord_progression", layerId: "arp", chords: "Am F C G", voicing: "arpeggio", octave: 5 },
    { op: "generate_bassline", layerId: "bass", chords: "Am F C G", style: "post_punk" },
    { op: "generate_drum_groove", layerId: "drums", style: "metal" },
  ] }).ir;
  assert.ok(filled.layers.reduce((a, l) => a + l.notes.length + l.drumHits.length, 0) > 4000);
  critiqueSong(filled);
  const t0 = performance.now();
  critiqueSong(filled);
  assert.ok(performance.now() - t0 < 50, `critic took ${(performance.now() - t0).toFixed(1)} ms`);
});

// ---------------------------------------------------------------- Song IR: new fields and ops
const base = () => normalize({
  title: "T", bpm: 100, key: "C major", meter: "4/4",
  sections: [{ id: "a", name: "A", bars: 2, energy: 40 }, { id: "b", name: "B", bars: 2 }],
  layers: [
    { id: "lead", name: "Lead", instrument: "piano", notes: [{ pitch: 60, start: 0, dur: 1, vel: 80 }, { pitch: 64, start: 8, dur: 1, vel: 80 }] },
    { id: "drums", name: "Drums", role: "drums", drumKit: "rock", drumHits: [{ step: 0, drum: "kick", vel: 100 }, { step: 36, drum: "snare", vel: 100 }] },
    { id: "stem", name: "Stem", sourceMode: "stem", stemUrl: "/x", duration: 4 },
  ],
});
const run = (ir, ...ops) => applyPatch(ir, { ops });
const L = (ir, id) => ir.layers.find((l) => l.id === id);

test("normalize: section energy, bus, layer fx and groove with defaults and clamping", () => {
  const ir = base();
  assert.deepEqual(ir.sections.map((s) => s.energy), [40, 70]);
  assert.deepEqual(ir.bus, BUS_DEFAULTS);
  assert.deepEqual(L(ir, "lead").fx, { pan: 0, reverb: 0, drive: 0, chorus: 0, delay: 0, tone: 0.5, sustain: 0.5 });
  assert.deepEqual(L(ir, "lead").groove, { swing: 0, strumMs: 0, humanizeMs: 0 });
  assert.deepEqual(L(ir, "stem").fx, { pan: 0, reverb: 0, drive: 0, chorus: 0, delay: 0, tone: 0.5, sustain: 0.5 });
  const odd = normalize({ sections: [{ id: "x", bars: 1, energy: 900 }], bus: { warmth: "55", space: -3, glue: null, sidechain: 1e9 },
    layers: [{ id: "a", instrument: "piano", fx: { pan: -250, reverb: 35, drive: "0.5", chorus: "x", delay: 42, tone: 75, sustain: 85 }, groove: { swing: 40, strumMs: 999, humanizeMs: -4 } }] });
  assert.equal(odd.sections[0].energy, 100);
  assert.deepEqual(odd.bus, { warmth: 55, space: 0, glue: 50, sidechain: 100 });
  assert.deepEqual(odd.layers[0].fx, { pan: -1, reverb: 0.35, drive: 0.5, chorus: 0, delay: 0.42, tone: 0.75, sustain: 0.85 });
  assert.deepEqual(odd.layers[0].groove, { swing: 0.4, strumMs: 120, humanizeMs: 0 });
  assert.equal(odd.layers[0].swing, 0.4);
  assert.deepEqual(normalize(JSON.parse(JSON.stringify(odd))), odd, "normalize is idempotent");
  // Section edits keep energy.
  const moved = run(ir, { op: "edit_sections", action: "move", sectionId: "a", toIndex: 1 }, { op: "edit_sections", action: "insert", name: "Drop", bars: 1, energy: 95 });
  assert.deepEqual(moved.ir.sections.map((s) => `${s.id}:${s.energy}`), ["b:70", "a:40", "drop:95"]);
});

test("set_section_energy: sets energy, optionally scales velocity in that section only", () => {
  const ir = base(), frozen = JSON.stringify(ir);
  const r = run(ir, { op: "set_section_energy", sectionId: "b", energy: 100, scaleVelocity: true });
  assert.equal(JSON.stringify(ir), frozen, "input not mutated");
  assert.equal(r.ir.sections[1].energy, 100);
  assert.deepEqual(L(r.ir, "lead").notes.map((n) => n.vel), [80, 92]);
  assert.deepEqual(L(r.ir, "drums").drumHits.map((h) => h.vel), [100, 115]);
  assert.deepEqual(L(run(ir, { op: "set_section_energy", sectionId: "b", energy: 20 }).ir, "lead").notes.map((n) => n.vel), [80, 80], "no scaling unless asked");
  for (const bad of [{ sectionId: "zz", energy: 50 }, { sectionId: "a" }, { sectionId: "a", energy: "loud" }]) {
    const x = run(ir, { op: "set_section_energy", ...bad });
    assert.equal(x.applied.length, 0); assert.equal(x.skipped.length, 1);
  }
});

test("set_bus and set_layer_fx: merge, clamp, respect locks, reject empty ops", () => {
  const ir = base();
  const r = run(ir, { op: "set_bus", warmth: 80, sidechain: 150 }, { op: "set_layer_fx", layerId: "lead", pan: -0.4, reverb: 30 }, { op: "set_layer_fx", layerId: "lead", chorus: 0.5 });
  assert.deepEqual(r.ir.bus, { warmth: 80, space: 28, glue: 50, sidechain: 100 });
  assert.deepEqual(L(r.ir, "lead").fx, { pan: -0.4, reverb: 0.3, drive: 0, chorus: 0.5, delay: 0, tone: 0.5, sustain: 0.5 });
  assert.deepEqual(ir.bus, BUS_DEFAULTS);
  assert.equal(run(ir, { op: "set_bus" }).skipped.length, 1);
  assert.equal(run(ir, { op: "set_layer_fx", layerId: "nope", pan: 1 }).skipped[0].reason, "no such layer");
  assert.equal(run(ir, { op: "set_layer_fx", layerId: "lead" }).skipped.length, 1);
  const locked = base(); L(locked, "lead").locked = true;
  const k = run(locked, { op: "set_layer_fx", layerId: "lead", pan: 1 });
  assert.equal(L(k.ir, "lead").fx.pan, 0);
  assert.ok(k.badges.some((b) => b.kind === "lock"));
  assert.equal(L(run(ir, { op: "set_layer_fx", layerId: "stem", reverb: 0.5 }).ir, "stem").fx.reverb, 0.5, "stems get mix fx too");
});

test("apply_groove: swing as playback setting, strum and humanize written into notes, deterministic", () => {
  const ir = normalize({ ...base(), layers: [
    { id: "keys", instrument: "piano", notes: [60, 64, 67].map((pitch) => ({ pitch, start: 4, dur: 2, vel: 80 })) },
    { id: "drums", role: "drums", drumKit: "lofi", drumHits: [{ step: 0, drum: "kick", vel: 100 }] },
  ] });
  const r = run(ir, { op: "apply_groove", swing: 0.3, strumMs: 30, humanizeMs: 0 });
  assert.deepEqual(L(r.ir, "keys").groove, { swing: 0.3, strumMs: 30, humanizeMs: 0 });
  assert.equal(L(r.ir, "keys").swing, 0.3);
  assert.equal(L(r.ir, "drums").swing, 0.3);
  assert.deepEqual(L(r.ir, "keys").notes.map((n) => n.start), [4, 4.05, 4.1], "30 ms at 100 BPM is 0.05 beat per string");
  assert.deepEqual(L(r.ir, "drums").drumHits, L(ir, "drums").drumHits);
  const h = run(ir, { op: "apply_groove", layerId: "keys", humanizeMs: 10 });
  assert.deepEqual(h.ir.layers, run(ir, { op: "apply_groove", layerId: "keys", humanizeMs: 10 }).ir.layers);
  assert.ok(L(h.ir, "keys").notes.every((n) => n.start >= 4 - 0.02 && n.start <= 4 + 0.02));
  assert.equal(run(ir, { op: "apply_groove", layerId: "nope", swing: 1 }).skipped[0].reason, "no such layer");
});

test("apply_chord_progression: fills a section or the song, creates or reuses the layer, follows section energy", () => {
  const ir = base();
  const r = run(ir, { op: "apply_chord_progression", layerId: "keys", sectionId: "b", chords: "C G", voicing: "pad" });
  const keys = L(r.ir, "keys");
  assert.ok(keys && keys.instrument === "juno" && keys.role === "chords");
  assert.ok(keys.notes.length && keys.notes.every((n) => n.start >= 8 && n.start < 16));
  assert.ok(r.badges.some((b) => b.kind === "add" && b.layerId === "keys"));
  // Into an existing layer: only the target section is replaced.
  const into = run(ir, { op: "apply_chord_progression", layerId: "lead", sectionId: "a", chords: ["Am", "F"], voicing: "piano", energy: 90 });
  const lead = L(into.ir, "lead");
  assert.ok(lead.notes.some((n) => n.start === 8 && n.pitch === 64), "section B note kept");
  assert.ok(!lead.notes.some((n) => n.pitch === 60 && n.start === 0 && n.dur === 1), "section A replaced");
  assert.equal(lead.instrument, "piano");
  // Whole song: each section uses its own energy (A=40 sustains, B=70 re-attacks).
  const whole = L(run(ir, { op: "apply_chord_progression", layerId: "k2", chords: "C", voicing: "piano" }).ir, "k2");
  const hits = (a, b) => new Set(whole.notes.filter((n) => n.start >= a && n.start < b).map((n) => n.start)).size;
  assert.ok(hits(8, 16) > hits(0, 8));
  // Roman numerals use the song key.
  const roman = L(run(ir, { op: "apply_chord_progression", layerId: "r", chords: "I V vi IV", voicing: "pad" }).ir, "r");
  assert.ok(roman.notes.every((n) => isInScale(n.pitch, "C major")));
  for (const bad of [{ layerId: "x", chords: "zzz" }, { layerId: "x", chords: "C", voicing: "kazoo" }, { layerId: "drums", chords: "C" }, { layerId: "stem", chords: "C" }, { layerId: "x" }, { layerId: "x", chords: "C", sectionId: "nope" }]) {
    const x = run(ir, { op: "apply_chord_progression", ...bad });
    assert.equal(x.applied.length, 0, JSON.stringify(bad));
    assert.equal(x.ir.layers.length, 3, `${JSON.stringify(bad)} must not leave a half-made layer`);
  }
});

test("generate_bassline and generate_drum_groove: layers, kits, fills between sections, locks", () => {
  const ir = base();
  const r = run(ir, { op: "generate_bassline", layerId: "bass", chords: "C F", style: "sub_duck" }, { op: "generate_drum_groove", layerId: "beat", style: "trap", energy: 90 });
  const bass = L(r.ir, "bass"), beat = L(r.ir, "beat");
  assert.equal(bass.instrument, "sub808"); assert.equal(bass.role, "bass");
  assert.deepEqual(bass.notes.map((n) => n.start), [0, 4, 8, 12]);
  assert.equal(beat.drumKit, "trap808"); assert.equal(beat.instrument, "drums");
  assert.ok(beat.drumHits.every((h) => h.step < 64));
  // Fill closes section A (steps 24..31) but not the last section.
  const fillA = beat.drumHits.filter((h) => h.step >= 24 && h.step < 32 && (h.drum === "snare" || h.drum === "clap"));
  const endB = beat.drumHits.filter((h) => h.step >= 56 && (h.drum === "snare" || h.drum === "clap"));
  assert.ok(fillA.length >= 4 && endB.length < fillA.length);
  const noFill = L(run(ir, { op: "generate_drum_groove", layerId: "beat", style: "trap", energy: 90, fill: false }).ir, "beat");
  assert.ok(noFill.drumHits.filter((h) => h.step >= 24 && h.step < 32 && (h.drum === "snare" || h.drum === "clap")).length < fillA.length);
  // Existing drum layer, one section: other sections untouched.
  const d = run(ir, { op: "generate_drum_groove", layerId: "drums", sectionId: "a", style: "house", drumKit: "phonk" });
  const drums = L(d.ir, "drums");
  assert.equal(drums.drumKit, "rock", "an existing layer keeps its kit");
  assert.ok(drums.drumHits.some((h) => h.step === 36 && h.drum === "snare"));
  assert.ok(drums.drumHits.filter((h) => h.step < 32).length > 10);
  const locked = base(); L(locked, "drums").locked = true;
  const lk = run(locked, { op: "generate_drum_groove", layerId: "drums", style: "pop" });
  assert.deepEqual(L(lk.ir, "drums").drumHits, L(locked, "drums").drumHits);
  assert.ok(lk.badges.some((b) => b.kind === "lock"));
  for (const bad of [{ op: "generate_drum_groove", layerId: "lead", style: "pop" }, { op: "generate_drum_groove", layerId: "x", style: "polka" }, { op: "generate_bassline", layerId: "drums", chords: "C" }, { op: "generate_bassline", layerId: "x", chords: "C", style: "slap" }]) {
    assert.equal(run(ir, bad).applied.length, 0, JSON.stringify(bad));
  }
});

test("new ops survive junk and keep the IR valid", () => {
  const ir = base();
  const junk = run(ir, null, 7, { op: "set_bus", warmth: {} }, { op: "set_section_energy" }, { op: "set_layer_fx", pan: 1 }, { op: "apply_groove", layerId: 5 },
    { op: "apply_chord_progression", chords: 12 }, { op: "generate_bassline", chords: [null, {}, 3] }, { op: "generate_drum_groove", style: null },
    { op: "apply_groove", swing: "x", strumMs: Infinity, humanizeMs: NaN });
  assert.deepEqual(normalize(junk.ir), junk.ir);
  assert.equal(junk.ir.layers.length, base().layers.length + 1, "only the default-style drum groove (no layerId) adds a layer");
  for (const l of junk.ir.layers) {
    assert.ok(l.notes.every(validNote));
    assert.ok(l.groove == null || (l.groove.swing >= 0 && l.groove.swing <= 1 && Number.isFinite(l.groove.strumMs)));
  }
});
