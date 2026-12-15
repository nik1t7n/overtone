// Studio master bus and per-track FX, plain WebAudio (AudioContext and OfflineAudioContext alike).
//   duck (bass/pad sub-bus, kick sidechain) -\
//   input -> warmth shelves -> tape drive -> tape curve -> makeup -> glue -> dry ------------> limiter -> safety -> out
//                                                                      \-> space send -> reverb -> wet -/
//   track channel: input -> drive -> curve -> makeup -> dry + chorus -> pan -> bus input (or duck)
//                                                                         \-> reverb send
// Waveshaper curves and impulse responses are built once and shared; a channel or a kick allocates nodes only.
// A context without createConvolver (a Node mock) simply has no reverb path.

export const BUS_DEFAULTS = { warmth: 35, space: 28, glue: 50, sidechain: 0 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fin = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const SMOOTH = 0.03; // seconds, time constant of every settings change

// Unity up to 0.7, then a smooth knee that never reaches 1 (inputs past +-1 hold the end value).
export function makeSafetyCurve() {
  const n = 4097, c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1, a = Math.abs(x);
    c[i] = Math.sign(x) * (a <= 0.7 ? a : 0.7 + 0.28 * Math.tanh((a - 0.7) / 0.28));
  }
  return c;
}

// Symmetric tanh tape curve. Driven softly it is linear; pushed it rounds peaks and adds odd harmonics.
export function makeTapeCurve(n = 1024, k = 1.6) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) c[i] = Math.tanh(k * ((i * 2) / (n - 1) - 1));
  return c;
}

let sharedTape = null, sharedSafety = null;
const tapeCurve = () => (sharedTape ||= makeTapeCurve());
const safetyCurve = () => (sharedSafety ||= makeSafetyCurve());

// Small-signal gain of a curve at 0, so a drive stage can be made level-neutral.
function curveSlope(curve) {
  const n = curve.length, mid = (n - 1) / 2, i0 = Math.floor(mid) - 1, i1 = Math.ceil(mid) + 1;
  const dx = ((i1 - i0) * 2) / (n - 1);
  return Math.max(1e-3, (curve[i1] - curve[i0]) / dx);
}

// Seeded generator: the same impulse every load, every render.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Procedural impulse responses. Each is decaying noise with a pre-delay, a handful of early reflections and a
// lowpass that closes along the tail (air absorbs highs first), decorrelated per ear for width.
export const IMPULSES = {
  hall: { seconds: 2.8, decay: 0.62, predelay: 0.014, early: [0.011, 0.019, 0.027, 0.041, 0.053], bright: 0.55, damp: 0.45, level: 0.5 },
  room: { seconds: 0.9, decay: 0.18, predelay: 0.004, early: [0.005, 0.009, 0.013, 0.017, 0.024, 0.031], bright: 0.62, damp: 0.4, level: 0.62 },
  plate: { seconds: 1.9, decay: 0.48, predelay: 0, early: [], bright: 0.8, damp: 0.25, level: 0.42 },
};
const irCache = new WeakMap();

export function makeImpulse(ctx, type = "hall") {
  const spec = IMPULSES[type] || IMPULSES.hall;
  let perCtx = irCache.get(ctx);
  if (!perCtx) { perCtx = new Map(); irCache.set(ctx, perCtx); }
  if (perCtx.has(type)) return perCtx.get(type);
  const rate = ctx.sampleRate, length = Math.max(1, Math.floor(rate * spec.seconds));
  const buffer = ctx.createBuffer(2, length, rate);
  const pre = Math.floor(rate * spec.predelay), fade = Math.max(1, Math.floor(rate * 0.002));
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch), rand = rng(9173 + ch * 7919 + type.length * 131);
    let low = 0;
    for (let i = pre; i < length; i++) {
      const t = (i - pre) / rate;
      const k = spec.bright - spec.damp * Math.min(1, t / spec.seconds);
      low += k * ((rand() * 2 - 1) - low);
      data[i] = low * Math.exp(-t / spec.decay) * spec.level * Math.min(1, (i - pre) / fade);
    }
    for (const [j, at] of spec.early.entries()) {
      const i = pre + Math.floor(rate * at * (ch ? 1.07 : 1));
      if (i < length) data[i] += (j % 2 ? -1 : 1) * 0.5 * spec.level * Math.exp(-at / 0.03);
    }
  }
  perCtx.set(type, buffer);
  return buffer;
}

// A node -> the MasterBus it belongs to, so a DrumMachine built on `sound.comp` can find the sidechain by itself.
const busOfNode = new WeakMap();
export const busForNode = (node) => (node && typeof node === "object" ? busOfNode.get(node) || null : null);

const ramp = (param, v, t) => { if (param) param.setTargetAtTime(v, t, SMOOTH); };

export class MasterBus {
  constructor(ctx, destination = ctx.destination, { tapeCurve: tc = null, safetyCurve: sc = null, impulse = "hall" } = {}) {
    this.ctx = ctx;
    this.tapeCurve = tc || tapeCurve();
    this.safetyCurve = sc || safetyCurve();
    this.tapeSlope = curveSlope(this.tapeCurve);
    this.settings = { ...BUS_DEFAULTS };

    this.input = ctx.createGain(); this.input.gain.value = 1;
    this.duck = ctx.createGain(); this.duck.gain.value = 1;
    this.lowShelf = ctx.createBiquadFilter(); this.lowShelf.type = "lowshelf"; this.lowShelf.frequency.value = 160;
    this.highShelf = ctx.createBiquadFilter(); this.highShelf.type = "highshelf"; this.highShelf.frequency.value = 9000;
    this.drive = ctx.createGain();
    this.tape = ctx.createWaveShaper(); this.tape.curve = this.tapeCurve; this.tape.oversample = "2x";
    this.makeup = ctx.createGain();
    this.glue = ctx.createDynamicsCompressor();
    this.glue.knee.value = 12; this.glue.attack.value = 0.005; this.glue.release.value = 0.2;
    this.dry = ctx.createGain();
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1; this.limiter.knee.value = 0; this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002; this.limiter.release.value = 0.1;
    // A compressor has no hard ceiling (fast transients pass its attack); the last stage bends toward, never past, 0 dBFS.
    this.safety = ctx.createWaveShaper(); this.safety.curve = this.safetyCurve; this.safety.oversample = "none";

    this.duck.connect(this.input);
    this.input.connect(this.lowShelf).connect(this.highShelf).connect(this.drive).connect(this.tape).connect(this.makeup).connect(this.glue);
    this.glue.connect(this.dry).connect(this.limiter);
    this.reverbIn = ctx.createGain(); this.reverbIn.gain.value = 1;
    this.send = ctx.createGain(); this.wet = ctx.createGain();
    this.reverb = null;
    if (typeof ctx.createConvolver === "function") {
      this.reverb = ctx.createConvolver();
      this.reverb.buffer = makeImpulse(ctx, impulse);
      this.glue.connect(this.send).connect(this.reverbIn);
      this.reverbIn.connect(this.reverb).connect(this.wet).connect(this.limiter);
    }
    this.limiter.connect(this.safety).connect(destination);
    for (const n of [this.input, this.duck, this.glue]) busOfNode.set(n, this);
    this.applySettings(this.settings, 0);
  }

  // Every value 0..100; only the given keys change.
  applySettings(s = {}, at = null) {
    const t = at ?? this.ctx.currentTime;
    const cur = this.settings;
    for (const k of Object.keys(BUS_DEFAULTS)) if (s && typeof s[k] === "number" && Number.isFinite(s[k])) cur[k] = clamp(s[k], 0, 100);
    const w = cur.warmth / 100, sp = cur.space / 100, g = cur.glue / 100;
    // Warmth: a little low-shelf body, a gentle top roll-off and tape drive that rises with it.
    ramp(this.lowShelf.gain, 3.5 * w, t);
    ramp(this.highShelf.gain, -4.5 * w, t);
    const drive = 0.12 + 0.55 * w;
    ramp(this.drive.gain, drive, t);
    ramp(this.makeup.gain, 1 / (drive * this.tapeSlope), t);
    // Space: the same dry/wet law the engine always used, so existing mixes keep their balance.
    ramp(this.wet.gain, sp * 1.35, t);
    ramp(this.dry.gain, 1 - sp * 0.42, t);
    ramp(this.send.gain, 1, t);
    // Glue: 50 is the engine's classic -16 dB 3:1 bus compression.
    ramp(this.glue.threshold, -6 - 20 * g, t);
    ramp(this.glue.ratio, 1.5 + 3 * g, t);
    return { ...cur };
  }

  // Duck the bass/pad sub-bus for about 140 ms. amount 0..1 (or 0..100) scales the 6 dB maximum; default follows
  // the sidechain setting. Returns the depth in dB actually scheduled (0 when nothing happens).
  triggerSidechain(time = this.ctx.currentTime, amount = null) {
    let a = amount == null ? this.settings.sidechain / 100 : fin(amount, 0);
    if (a > 1) a /= 100;
    a = clamp(a, 0, 1);
    const db = 6 * a;
    if (db <= 0.01) return 0;
    const t = Math.max(fin(time, 0), this.ctx.currentTime), p = this.duck.gain;
    p.cancelScheduledValues(t);
    p.setTargetAtTime(10 ** (-db / 20), t, 0.006);
    p.setTargetAtTime(1, t + 0.04, 0.035);
    return db;
  }

  // A per-track strip. fx: pan -1..1, reverb/drive/chorus 0..1. opts.duck routes it through the sidechain sub-bus,
  // opts.dest overrides where it lands. Returns { input, setFx, disconnect }.
  createTrackChannel(fx = {}, { duck = false, dest = null } = {}) {
    const ctx = this.ctx;
    const input = ctx.createGain(); input.gain.value = 1;
    const pre = ctx.createGain();
    const shaper = ctx.createWaveShaper(); shaper.curve = this.tapeCurve; shaper.oversample = "2x";
    const post = ctx.createGain();
    const dry = ctx.createGain();
    const chorusDelay = ctx.createDelay(0.05); chorusDelay.delayTime.value = 0.014;
    const chorusGain = ctx.createGain(); chorusGain.gain.value = 0;
    const lfo = ctx.createOscillator(); lfo.type = "sine"; lfo.frequency.value = 0.8;
    const lfoDepth = ctx.createGain(); lfoDepth.gain.value = 0.0035;
    const panner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;
    const mix = panner || ctx.createGain();
    const send = ctx.createGain(); send.gain.value = 0;
    input.connect(pre).connect(shaper).connect(post);
    post.connect(dry).connect(mix);
    post.connect(chorusDelay).connect(chorusGain).connect(mix);
    lfo.connect(lfoDepth).connect(chorusDelay.delayTime);
    mix.connect(dest || (duck ? this.duck : this.input));
    mix.connect(send).connect(this.reverbIn);
    lfo.start(ctx.currentTime);
    const nodes = [input, pre, shaper, post, dry, chorusDelay, chorusGain, lfo, lfoDepth, mix, send];
    const slope = this.tapeSlope;
    const setFx = (f = {}, at = null) => {
      const t = at ?? ctx.currentTime, c = normalizeFx(f);
      const k = 0.25 + 2.75 * c.drive;
      ramp(pre.gain, k, t); ramp(post.gain, 1 / (k * slope), t);
      ramp(chorusGain.gain, 0.6 * c.chorus, t); ramp(dry.gain, 1 - 0.25 * c.chorus, t);
      if (panner) ramp(panner.pan, c.pan, t);
      ramp(send.gain, 0.9 * c.reverb, t);
      return c;
    };
    setFx(fx, 0);
    let stopped = false;
    const disconnect = () => {
      if (!stopped) { stopped = true; try { lfo.stop(); } catch {} }
      for (const n of nodes) { try { n.disconnect(); } catch {} }
    };
    return { input, setFx, disconnect, nodes };
  }

  disconnect() {
    for (const n of [this.input, this.duck, this.lowShelf, this.highShelf, this.drive, this.tape, this.makeup, this.glue, this.dry, this.send, this.reverbIn, this.reverb, this.wet, this.limiter, this.safety]) {
      try { n?.disconnect(); } catch {}
    }
  }
}

// Track FX in canonical ranges: pan -1..1, the rest 0..1. Values above 1 are read as percents.
export function normalizeFx(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const unit = (v) => { const x = fin(typeof v === "string" ? Number(v) : v, 0); return clamp(x > 1 ? x / 100 : x, 0, 1); };
  let pan = fin(typeof f.pan === "string" ? Number(f.pan) : f.pan, 0);
  if (Math.abs(pan) > 1) pan /= 100;
  return { pan: clamp(pan, -1, 1), reverb: unit(f.reverb), drive: unit(f.drive), chorus: unit(f.chorus) };
}

export function normalizeBus(raw) {
  const b = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const [k, d] of Object.entries(BUS_DEFAULTS)) {
    const v = typeof b[k] === "string" && b[k].trim() !== "" ? Number(b[k]) : b[k];
    out[k] = Math.round(clamp(fin(v, d), 0, 100));
  }
  return out;
}
