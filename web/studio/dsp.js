// Studio master bus and per-track FX, plain WebAudio (AudioContext and OfflineAudioContext alike).
//   duck (bass/pad sub-bus, kick sidechain) -\
//   input -> warmth shelves -> tape drive -> tape curve -> makeup -> glue -> dry ------------> limiter -> safety -> out
//                                                                      \-> space send -> reverb -> wet -/
//   track channel: input -> drive -> curve -> makeup -> tone -> [EQ -> punch -> comp -> lofi] -> dry + chorus + echo
//                  -> [width] -> pan -> bus input (or duck)
//                                \-> reverb send (hall | room | plate | gated, one shared convolver per bus and type)
// Bracketed FX Rack modules are built the first time their setting leaves neutral and spliced out again when it
// returns exactly to neutral, so an untouched channel carries no extra node and sounds bit-identical to before.
// Waveshaper curves and impulse responses are built once and shared; a channel or a kick allocates nodes only.
// A context without createConvolver (a Node mock) simply has no reverb path.

export const BUS_DEFAULTS = { warmth: 35, space: 28, glue: 50, sidechain: 0 };

// Every track FX parameter at its neutral value. tone and sustain are 0..1 with 0.5 neutral (the stored IR range);
// the FX Rack fields after them are all neutral here, so a song that never touches them sounds exactly as before.
export const FX_DEFAULTS = Object.freeze({
  drive: 0, chorus: 0, delay: 0, reverb: 0, sustain: 0.5, tone: 0.5, pan: 0,
  eqLow: 0, eqMid: 0, eqHigh: 0, punch: 0, comp: 0, lofi: 0, width: 1, reverbType: "hall",
});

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

// Asymmetric tube preamp curve: even + odd harmonics for warm, singing electric guitar bloom.
export function makeTubeCurve(n = 1024, k = 3.2, bias = 0.14) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = Math.tanh(k * (x + bias)) - Math.tanh(k * bias);
  }
  return c;
}

// Deterministic staircase (bit-depth reduction): `levels` flat steps across -1..1, mid-tread so silence stays silent.
export function makeStaircaseCurve(n = 4097, levels = 48) {
  const c = new Float32Array(n), step = 2 / levels;
  for (let i = 0; i < n; i++) c[i] = clamp(Math.round(((i * 2) / (n - 1) - 1) / step) * step, -1, 1);
  return c;
}

let sharedTape = null, sharedTube = null, sharedSafety = null, sharedStair = null;
const tapeCurve = () => (sharedTape ||= makeTapeCurve());
const tubeCurve = () => (sharedTube ||= makeTubeCurve());
const safetyCurve = () => (sharedSafety ||= makeSafetyCurve());
const stairCurve = () => (sharedStair ||= makeStaircaseCurve());

// Authentic speaker cabinet & acoustic body formant profiles for guitars.
// Clean / Post-Punk / Jazz run through crystal-clean solid-state headroom (JC-120 style, zero dirt at drive=0);
// Overdrive / Metal engage the asymmetric tube crunch stage.
export const GUITAR_RIGS = {
  postpunk: { hp: 95,  lp: 6800, peaks: [[240, 0.85, 1.8], [3200, 1.1, 0.9]], comp: true, tube: false, baseDrive: 0.0 },
  clean:    { hp: 90,  lp: 7400, peaks: [[240, 0.85, 1.5]], comp: true, tube: false, baseDrive: 0.0 },
  overdrive:{ hp: 100, lp: 3900, peaks: [[220, 0.9, 2.4], [950, 1.0, 2.2], [3200, 1.4, -2.5]], comp: true, tube: true, baseDrive: 0.48 },
  metal:    { hp: 115, lp: 4200, peaks: [[180, 1.1, 3.0], [720, 1.3, -3.5], [2400, 1.1, 2.0]], comp: true, tube: true, baseDrive: 0.78 },
  acoustic: { hp: 80,  lp: 9000, peaks: [[200, 1.0, 1.6], [3400, 1.1, 0.6]], comp: false, tube: false, baseDrive: 0.0 },
};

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
  // 80s gated reverb: a dense, bright, barely decaying bloom held for 220 ms, then a hard gate closes it in ~12 ms.
  gated: { seconds: 0.26, decay: 0.9, predelay: 0.004, early: [0.003, 0.007, 0.011, 0.016], bright: 0.82, damp: 0.12, level: 0.5, gate: 0.22, gateFade: 0.012, seed: 4421 },
};
export const REVERB_TYPES = Object.keys(IMPULSES);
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
    const data = buffer.getChannelData(ch), rand = rng((spec.seed ?? 9173 + type.length * 131) + ch * 7919);
    let low = 0;
    for (let i = pre; i < length; i++) {
      const t = (i - pre) / rate;
      const k = spec.bright - spec.damp * Math.min(1, t / spec.seconds);
      low += k * ((rand() * 2 - 1) - low);
      const gate = spec.gate ? clamp(1 - (t - spec.gate) / spec.gateFade, 0, 1) : 1;
      data[i] = low * Math.exp(-t / spec.decay) * spec.level * Math.min(1, (i - pre) / fade) * gate;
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
const snap = (param, v, t) => { if (param) param.setValueAtTime(v, t); };

// ---- FX Rack insert modules ----------------------------------------------------------------------------------
// Each module: { active(c), build() -> { input, output, set(c, t, go) } }. build() leaves every param neutral; set()
// moves params with `go`, which jumps straight to the value when the channel is created (no ramp-in on the first
// note) and glides afterwards, so turning a knob mid-playback is click-free.

const biquad = (ctx, type, f, q, gainDb = 0) => {
  const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; b.gain.value = gainDb;
  return b;
};
const neutralComp = (ctx, attack, release) => {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = 0; c.ratio.value = 1; c.knee.value = 6; c.attack.value = attack; c.release.value = release;
  return c;
};
const dbToGain = (db) => 10 ** (db / 20);
// A DynamicsCompressorNode adds its own automatic makeup gain, (1 / gain at 0 dBFS) ^ 0.6 per the WebAudio spec,
// tuned for full-scale input. A channel peaks far lower (about -20 dBFS), so that makeup alone would lift it 10+ dB.
// The trim swaps it for makeup that undoes the reduction at -20 dBFS, plus the module's own `netDb`.
const REF_DB = -20;
const compTrim = (thresholdDb, ratio, netDb = 0) => {
  const slope = 1 - 1 / ratio;
  return dbToGain(netDb + slope * Math.max(0, REF_DB - thresholdDb) - 0.6 * -thresholdDb * slope);
};

// 3-band EQ: low shelf 120 Hz, peaking mid 1.2 kHz (Q 0.9), high shelf 6.5 kHz; 0 dB each is exact passthrough.
function eqModule(ctx, nodes) {
  return {
    active: (c) => c.eqLow !== 0 || c.eqMid !== 0 || c.eqHigh !== 0,
    build() {
      const lo = biquad(ctx, "lowshelf", 120, 0.7), mid = biquad(ctx, "peaking", 1200, 0.9), hi = biquad(ctx, "highshelf", 6500, 0.7);
      lo.connect(mid).connect(hi);
      nodes.push(lo, mid, hi);
      return { input: lo, output: hi, set: (c, t, go) => { go(lo.gain, c.eqLow, t); go(mid.gain, c.eqMid, t); go(hi.gain, c.eqHigh, t); } };
    },
  };
}

// Punch: presence EQ (3.6 kHz) plus a transient contour. punch > 0 adds snap and trims 280 Hz mud, and a slow-attack
// fast-release compressor lets each attack through before it clamps the body (transients stand out); punch < 0
// rounds harsh attacks with a fast-attack compressor and a presence cut.
function punchModule(ctx, nodes) {
  const dyn = typeof ctx.createDynamicsCompressor === "function";
  return {
    active: (c) => c.punch !== 0,
    build() {
      const presence = biquad(ctx, "peaking", 3600, 0.8), mud = biquad(ctx, "peaking", 280, 1.0);
      presence.connect(mud);
      nodes.push(presence, mud);
      let comp = null, makeup = null, output = mud;
      if (dyn) {
        comp = neutralComp(ctx, 0.028, 0.07); makeup = ctx.createGain(); makeup.gain.value = 1;
        mud.connect(comp).connect(makeup); output = makeup;
        nodes.push(comp, makeup);
      }
      return {
        input: presence, output,
        set(c, t, go) {
          const p = c.punch, a = Math.abs(p);
          go(presence.gain, p * (p > 0 ? 4.5 : 5), t);
          go(mud.gain, p > 0 ? -2.5 * p : 0, t);
          if (!comp) return;
          go(comp.attack, p > 0 ? 0.028 : 0.0015, t);
          go(comp.release, p > 0 ? 0.07 : 0.09, t);
          const thr = p > 0 ? -10 - 18 * a : -8 - 16 * a, ratio = p > 0 ? 1 + 2.5 * a : 1 + 2 * a;
          go(comp.threshold, thr, t);
          go(comp.ratio, ratio, t);
          go(makeup.gain, compTrim(thr, ratio, (p > 0 ? 1.5 : 1) * a), t);
        },
      };
    },
  };
}

// OTT-style channel crunch: threshold and ratio rise smoothly with comp (max 8:1 at -36 dB); net level grows by up
// to about +2 dB as quiet detail comes up, never the compressor's own 15-20 dB automatic makeup.
function compModule(ctx, nodes) {
  return {
    active: (c) => c.comp > 0,
    supported: typeof ctx.createDynamicsCompressor === "function",
    build() {
      const comp = neutralComp(ctx, 0.003, 0.12), makeup = ctx.createGain(); makeup.gain.value = 1;
      comp.connect(makeup);
      nodes.push(comp, makeup);
      return {
        input: comp, output: makeup,
        set(c, t, go) {
          const thr = -14 - 22 * c.comp, ratio = 1 + 7 * c.comp;
          go(comp.threshold, thr, t);
          go(comp.ratio, ratio, t);
          go(makeup.gain, compTrim(thr, ratio, 2 * c.comp), t);
        },
      };
    },
  };
}

// Lo-fi: a cached staircase curve blended in parallel (bit grit grows with lofi), then a warm lowpass gliding
// 18 kHz -> 3.8 kHz and a gentle 850 Hz body bump.
function lofiModule(ctx, nodes, curve) {
  const topHz = Math.min(20000, (ctx.sampleRate || 48000) * 0.45);
  return {
    active: (c) => c.lofi > 0,
    build() {
      const input = ctx.createGain(), dry = ctx.createGain(), wet = ctx.createGain(), sum = ctx.createGain();
      input.gain.value = 1; dry.gain.value = 1; wet.gain.value = 0; sum.gain.value = 1;
      const crush = ctx.createWaveShaper(); crush.curve = curve; crush.oversample = "none";
      const lp = biquad(ctx, "lowpass", topHz, 0.6), warm = biquad(ctx, "peaking", 850, 0.7);
      input.connect(dry).connect(sum);
      input.connect(crush).connect(wet).connect(sum);
      sum.connect(lp).connect(warm);
      nodes.push(input, dry, wet, sum, crush, lp, warm);
      return {
        input, output: warm,
        set(c, t, go) {
          const l = c.lofi;
          go(wet.gain, 0.5 * l, t);
          go(dry.gain, 1 - 0.4 * l, t);
          go(lp.frequency, Math.min(topHz, 18000 * (3800 / 18000) ** l), t);
          go(warm.gain, 2.5 * l, t);
        },
      };
    },
  };
}

// Stereo width by Mid-Side: L' = M + w*S, R' = M - w*S. 0 = mono, 1 = exact passthrough, 2 = double side; above 1
// the output trims gently (-1.9 dB at 2) so widening never pushes peaks into the bus.
function widthModule(ctx, nodes) {
  return {
    active: (c) => c.width !== 1,
    supported: typeof ctx.createChannelSplitter === "function" && typeof ctx.createChannelMerger === "function",
    build() {
      const input = ctx.createGain(); input.gain.value = 1;
      input.channelCount = 2; input.channelCountMode = "explicit"; input.channelInterpretation = "speakers"; // mono -> L=R
      const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
      const g = () => { const n = ctx.createGain(); n.gain.value = 0; return n; };
      const ll = g(), rl = g(), rr = g(), lr = g(), output = ctx.createGain();
      ll.gain.value = 1; rr.gain.value = 1; output.gain.value = 1;
      input.connect(split);
      split.connect(ll, 0); split.connect(lr, 0); split.connect(rr, 1); split.connect(rl, 1);
      ll.connect(merge, 0, 0); rl.connect(merge, 0, 0); rr.connect(merge, 0, 1); lr.connect(merge, 0, 1);
      merge.connect(output);
      nodes.push(input, split, ll, rl, rr, lr, merge, output);
      return {
        input, output,
        set(c, t, go) {
          const w = c.width, same = (1 + w) / 2, cross = (1 - w) / 2;
          go(ll.gain, same, t); go(rr.gain, same, t); go(rl.gain, cross, t); go(lr.gain, cross, t);
          go(output.gain, w > 1 ? 1 / (1 + 0.25 * (w - 1)) : 1, t);
        },
      };
    },
  };
}

// A run of insert modules spliced between two fixed nodes. `from` must feed only this run.
function insertRun(from, to, mods) {
  let live = [];
  const links = (list) => {
    const out = []; let prev = from;
    for (const m of list) { out.push([prev, m.unit.input]); prev = m.unit.output; }
    out.push([prev, to]);
    return out;
  };
  from.connect(to);
  return {
    update(c, t, initial = false) {
      const want = mods.filter((m) => m.supported !== false && m.active(c));
      for (const m of want) { m.unit ||= m.build(); m.unit.set(c, t, initial ? snap : ramp); }
      if (want.length === live.length && want.every((m, i) => m === live[i])) return;
      for (const [a, b] of links(live)) { try { a.disconnect(b); } catch {} }
      live = want;
      for (const [a, b] of links(live)) a.connect(b);
    },
    active: () => live.map((m) => m.name),
  };
}

export class MasterBus {
  constructor(ctx, destination = ctx.destination, { tapeCurve: tc = null, safetyCurve: sc = null, tubeCurve: tub = null, impulse = "hall" } = {}) {
    this.ctx = ctx;
    this.tapeCurve = tc || tapeCurve();
    this.safetyCurve = sc || safetyCurve();
    this.tubeCurve = tub || tubeCurve();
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
    this.impulseType = IMPULSES[impulse] ? impulse : "hall";
    this.reverbInputs = new Map(); // extra per-type convolvers, built on first channel that asks for them
    if (typeof ctx.createConvolver === "function") {
      this.reverb = ctx.createConvolver();
      this.reverb.buffer = makeImpulse(ctx, this.impulseType);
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

  // Reverb input for one impulse type: the bus reverb for its own type, otherwise one shared convolver per type
  // (built once, impulse cached per context) feeding the same space-controlled wet return. null without a convolver.
  reverbInputFor(type = this.impulseType) {
    if (!this.reverb) return null;
    const ty = IMPULSES[type] ? type : this.impulseType;
    if (ty === this.impulseType) return this.reverbIn;
    let r = this.reverbInputs.get(ty);
    if (!r) {
      const input = this.ctx.createGain(); input.gain.value = 1;
      const conv = this.ctx.createConvolver(); conv.buffer = makeImpulse(this.ctx, ty);
      input.connect(conv).connect(this.wet);
      r = { input, conv };
      this.reverbInputs.set(ty, r);
    }
    return r.input;
  }

  // A per-track studio channel strip (optional guitar amp/cab rig + dual-voice stereo BBD chorus + warm analog tape
  // echo + tone tilt + pan + reverb send). Works identically in AudioContext and OfflineAudioContext (Export).
  createTrackChannel(fx = {}, { duck = false, dest = null, rig = null, bpm = 120 } = {}) {
    const ctx = this.ctx;
    const spec = typeof rig === "string" ? GUITAR_RIGS[rig] || null : rig;
    const hasPan = typeof ctx.createStereoPanner === "function";
    const input = ctx.createGain(); input.gain.value = 1;
    const nodes = [input];
    let chain = input;

    // Gentle optical leveling compressor (evens pick dynamics cleanly without pumping or crunch).
    if (spec?.comp && typeof ctx.createDynamicsCompressor === "function") {
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = spec.tube ? -18 : -14; comp.knee.value = 18; comp.ratio.value = spec.tube ? 3.0 : 2.0;
      comp.attack.value = 0.015; comp.release.value = 0.22;
      chain.connect(comp); chain = comp; nodes.push(comp);
    }

    const pre = ctx.createGain();
    const curve = spec?.tube ? (this.tubeCurve || tubeCurve()) : this.tapeCurve;
    const slope = curveSlope(curve);
    const shaper = ctx.createWaveShaper(); shaper.curve = curve; shaper.oversample = "2x";
    const post = ctx.createGain();
    chain.connect(pre).connect(shaper).connect(post);
    chain = post;
    nodes.push(pre, shaper, post);

    // Optional speaker cabinet / acoustic body formant EQ + live Tone lowpass filter.
    let toneLp = null;
    if (spec) {
      const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = spec.hp; hp.Q.value = 0.7;
      chain.connect(hp); chain = hp; nodes.push(hp);
      for (const [fr, q, gainDb] of spec.peaks) {
        const pk = ctx.createBiquadFilter(); pk.type = "peaking"; pk.frequency.value = fr; pk.Q.value = q; pk.gain.value = gainDb;
        chain.connect(pk); chain = pk; nodes.push(pk);
      }
      toneLp = ctx.createBiquadFilter(); toneLp.type = "lowpass"; toneLp.frequency.value = spec.lp; toneLp.Q.value = 0.7;
      chain.connect(toneLp); chain = toneLp; nodes.push(toneLp);
    } else {
      toneLp = ctx.createBiquadFilter(); toneLp.type = "lowpass"; toneLp.frequency.value = 16000; toneLp.Q.value = 0.5;
      chain.connect(toneLp); chain = toneLp; nodes.push(toneLp);
    }

    // FX Rack inserts (EQ -> punch -> comp -> lofi) between the tone filter and the dry/chorus/echo split.
    const rackOut = ctx.createGain(); rackOut.gain.value = 1; nodes.push(rackOut);
    const named = (name, m) => Object.assign(m, { name });
    const preRack = insertRun(chain, rackOut, [
      named("eq", eqModule(ctx, nodes)), named("punch", punchModule(ctx, nodes)),
      named("comp", compModule(ctx, nodes)), named("lofi", lofiModule(ctx, nodes, this.stairCurve || stairCurve())),
    ]);
    chain = rackOut;

    const dry = ctx.createGain();
    // True dual-voice analog BBD stereo chorus (Roland JC-120 / Boss CE-2 shimmer: warm 3.4 kHz BBD lowpass
    // removes harsh comb-filter ringing while slow L/R modulation opens liquid stereo width).
    const chLp = ctx.createBiquadFilter(); chLp.type = "lowpass"; chLp.frequency.value = 3400; chLp.Q.value = 0.6;
    const chDelayL = ctx.createDelay(0.05); chDelayL.delayTime.value = 0.014;
    const chDelayR = ctx.createDelay(0.05); chDelayR.delayTime.value = 0.020;
    const chGainL = ctx.createGain(); chGainL.gain.value = 0;
    const chGainR = ctx.createGain(); chGainR.gain.value = 0;
    const lfoL = ctx.createOscillator(); lfoL.type = "sine"; lfoL.frequency.value = 0.38;
    const lfoR = ctx.createOscillator(); lfoR.type = "sine"; lfoR.frequency.value = 0.49;
    const lfoDepthL = ctx.createGain(); lfoDepthL.gain.value = 0.0018;
    const lfoDepthR = ctx.createGain(); lfoDepthR.gain.value = 0.0022;
    lfoL.connect(lfoDepthL).connect(chDelayL.delayTime);
    lfoR.connect(lfoDepthR).connect(chDelayR.delayTime);

    // Warm tempo-aware analog tape echo (lowpass inside feedback loop so repeats stay velvety, never harsh).
    const spb = 60 / Math.max(40, Math.min(220, Number(bpm) || 120));
    const echoTimeL = clamp(spb * 0.75, 0.16, 0.48); // dotted-8th feel
    const echoTimeR = clamp(spb * 0.5, 0.12, 0.36);  // slapback / 8th stereo answer
    const echoDelayL = ctx.createDelay(0.6); echoDelayL.delayTime.value = echoTimeL;
    const echoDelayR = ctx.createDelay(0.6); echoDelayR.delayTime.value = echoTimeR;
    const echoTone = ctx.createBiquadFilter(); echoTone.type = "lowpass"; echoTone.frequency.value = 2300; echoTone.Q.value = 0.6;
    const echoFb = ctx.createGain(); echoFb.gain.value = 0.28;
    const echoWetL = ctx.createGain(); echoWetL.gain.value = 0;
    const echoWetR = ctx.createGain(); echoWetR.gain.value = 0;

    const sum = ctx.createGain(); sum.gain.value = 1;
    const panner = hasPan ? ctx.createStereoPanner() : null;
    const mix = panner || ctx.createGain();
    // Stereo width sits on the summed dry + chorus + echo image, before the panner.
    const postRack = insertRun(sum, mix, [named("width", widthModule(ctx, nodes))]);
    const send = ctx.createGain(); send.gain.value = 0;

    chain.connect(dry).connect(sum);
    chain.connect(chLp);
    if (hasPan) {
      const pL = ctx.createStereoPanner(); pL.pan.value = -0.82;
      const pR = ctx.createStereoPanner(); pR.pan.value = 0.82;
      chLp.connect(chDelayL).connect(chGainL).connect(pL).connect(sum);
      chLp.connect(chDelayR).connect(chGainR).connect(pR).connect(sum);
      const ePL = ctx.createStereoPanner(); ePL.pan.value = -0.55;
      const ePR = ctx.createStereoPanner(); ePR.pan.value = 0.55;
      chain.connect(echoDelayL).connect(echoTone);
      echoTone.connect(echoWetL).connect(ePL).connect(sum);
      echoTone.connect(echoDelayR).connect(echoWetR).connect(ePR).connect(sum);
      echoDelayR.connect(echoFb).connect(echoDelayL);
      nodes.push(pL, pR, ePL, ePR);
    } else {
      chLp.connect(chDelayL).connect(chGainL).connect(sum);
      chLp.connect(chDelayR).connect(chGainR).connect(sum);
      chain.connect(echoDelayL).connect(echoTone);
      echoTone.connect(echoWetL).connect(sum);
      echoTone.connect(echoDelayR).connect(echoWetR).connect(sum);
      echoDelayR.connect(echoFb).connect(echoDelayL);
    }

    mix.connect(dest || (duck ? this.duck : this.input));
    // Reverb send: routed to the shared convolver of the channel's reverbType (a type is only allocated once the
    // channel actually sends to it; an untouched channel keeps the bus reverb, exactly as before).
    const reverbFor = typeof this.reverbInputFor === "function" ? (ty) => this.reverbInputFor(ty)
      : typeof this.reverbFor === "function" ? this.reverbFor : () => this.reverbIn || null;
    mix.connect(send);
    let sendType = null, sendTarget = null;
    const routeSend = (c) => {
      const ty = c.reverb > 0 ? c.reverbType : (sendType || "hall");
      if (ty === sendType) return;
      const target = reverbFor(ty) || null;
      sendType = ty;
      if (target === sendTarget) return;
      if (sendTarget) { try { send.disconnect(sendTarget); } catch {} }
      if (target) send.connect(target);
      sendTarget = target;
    };
    lfoL.start(ctx.currentTime);
    lfoR.start(ctx.currentTime);
    nodes.push(dry, chLp, chDelayL, chDelayR, chGainL, chGainR, lfoL, lfoR, lfoDepthL, lfoDepthR, echoDelayL, echoDelayR, echoTone, echoFb, echoWetL, echoWetR, sum, send);
    nodes.push(mix);

    const baseLp = spec ? spec.lp : 16000;
    const baseDrive = spec ? spec.baseDrive : 0;
    const applyFx = (f = {}, at = null, initial = false) => {
      const t = at ?? ctx.currentTime, n = normalizeFx(f), c = { ...FX_DEFAULTS, ...n };
      const drv = clamp(Math.max(c.drive, baseDrive * 0.5), 0, 1);
      // At drive = 0, pre.gain sits deep in the linear zone (0.10 -> THD < 0.1%, crystal clean!);
      // pushing Drive up smoothly saturates into warm tube/tape overdrive.
      const k = spec?.tube ? (0.14 + 2.8 * (drv ** 1.25)) : (0.10 + 2.4 * (drv ** 1.35));
      ramp(pre.gain, k, t);
      ramp(post.gain, 1 / Math.max(0.08, k * slope * (spec?.tube ? 0.84 : 1)), t);
      ramp(chGainL.gain, 0.34 * c.chorus, t);
      ramp(chGainR.gain, 0.32 * c.chorus, t);
      ramp(dry.gain, 1 - 0.12 * c.chorus, t);
      ramp(echoWetL.gain, 0.42 * c.delay, t);
      ramp(echoWetR.gain, 0.30 * c.delay, t);
      ramp(echoFb.gain, c.delay > 0.01 ? (0.18 + 0.32 * c.delay) : 0, t);
      if (toneLp) {
        const mult = 2 ** ((c.tone - 0.5) * 2.1); // 0 -> ~0.48x dark warm, 0.5 -> 1x, 1 -> ~2.05x bright chime
        ramp(toneLp.frequency, clamp(baseLp * mult, 900, 18000), t);
      }
      if (panner) ramp(panner.pan, c.pan, t);
      ramp(send.gain, 0.95 * c.reverb, t);
      preRack.update(c, t, initial);
      postRack.update(c, t, initial);
      routeSend(c);
      return n;
    };
    const setFx = (f = {}, at = null) => applyFx(f, at);
    applyFx(fx, 0, true);
    let stopped = false;
    const disconnect = () => {
      if (!stopped) { stopped = true; try { lfoL.stop(); } catch {} try { lfoR.stop(); } catch {} }
      for (const n of nodes) { try { n.disconnect(); } catch {} }
    };
    return { input, setFx, disconnect, nodes, rack: () => [...preRack.active(), ...postRack.active()], reverbType: () => sendType };
  }

  disconnect() {
    for (const n of [this.input, this.duck, this.lowShelf, this.highShelf, this.drive, this.tape, this.makeup, this.glue, this.dry, this.send, this.reverbIn, this.reverb, this.wet, this.limiter, this.safety]) {
      try { n?.disconnect(); } catch {}
    }
    for (const r of this.reverbInputs.values()) { try { r.input.disconnect(); } catch {} try { r.conv.disconnect(); } catch {} }
    this.reverbInputs.clear();
  }
}

// Standalone per-track strip for offline chunk export (identical guitar amp/cab/chorus/echo/tone/pan DSP without MasterBus overhead).
// `reverbFor(type)` (optional) returns the convolver input for "hall" | "room" | "plate" | "gated", so an offline
// render can honour each channel's reverbType; without it every send goes to `reverbIn`.
export function createChannelStrip(ctx, fx = {}, { dest, reverbIn = null, reverbFor = null, tapeCurve: tc = null, tubeCurve: tub = null, rig = null, bpm = 120 } = {}) {
  return MasterBus.prototype.createTrackChannel.call(
    { ctx, tapeCurve: tc || tapeCurve(), tubeCurve: tub || tubeCurve(), input: dest, duck: dest, reverbIn, reverbFor },
    fx,
    { dest, rig, bpm },
  );
}

// Track FX in canonical ranges: pan -1..1, the rest 0..1 (tone & sustain default to 0.5 neutral). Values > 1 read as %.
// FX Rack fields: eqLow / eqMid / eqHigh -12..12 dB, punch -1..1, comp 0..1, lofi 0..1, width 0..2 (1 = natural),
// reverbType "hall" | "room" | "plate" | "gated". They are written only when they differ from FX_DEFAULTS, so a
// song that never touches the rack keeps its exact stored shape; resolveFx() gives the full object.
export function normalizeFx(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const num = (v, def) => (v === undefined || v === null || v === "" ? def : fin(typeof v === "string" ? Number(v) : v, def));
  const unit = (v, def = 0) => { const x = num(v, def); return clamp(x > 1 ? x / 100 : x, 0, 1); };
  const signed = (v) => { let x = num(v, 0); if (Math.abs(x) > 1) x /= 100; return clamp(x, -1, 1); };
  const out = {
    pan: signed(f.pan),
    reverb: unit(f.reverb, 0),
    drive: unit(f.drive, 0),
    chorus: unit(f.chorus, 0),
    delay: unit(f.delay, 0),
    tone: unit(f.tone, 0.5),
    sustain: unit(f.sustain, 0.5),
  };
  for (const k of ["eqLow", "eqMid", "eqHigh"]) { const db = clamp(num(f[k], 0), -12, 12); if (db !== 0) out[k] = db; }
  const punch = signed(f.punch); if (punch !== 0) out.punch = punch;
  const comp = unit(f.comp, 0); if (comp !== 0) out.comp = comp;
  const lofi = unit(f.lofi, 0); if (lofi !== 0) out.lofi = lofi;
  let width = num(f.width, 1); if (width > 2) width /= 100;
  width = clamp(width, 0, 2); if (width !== 1) out.width = width;
  const rt = typeof f.reverbType === "string" ? f.reverbType.trim().toLowerCase() : "";
  if (rt !== "hall" && REVERB_TYPES.includes(rt)) out.reverbType = rt;
  return out;
}

// Every one of the 15 FX parameters, normalized, with defaults filled in (what a channel strip actually applies).
export const resolveFx = (raw) => ({ ...FX_DEFAULTS, ...normalizeFx(raw) });

export function normalizeBus(raw) {
  const b = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const [k, d] of Object.entries(BUS_DEFAULTS)) {
    const v = typeof b[k] === "string" && b[k].trim() !== "" ? Number(b[k]) : b[k];
    out[k] = Math.round(clamp(fin(v, d), 0, 100));
  }
  return out;
}
