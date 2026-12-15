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

// Asymmetric tube preamp curve: even + odd harmonics for warm, singing electric guitar bloom.
export function makeTubeCurve(n = 1024, k = 3.2, bias = 0.14) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = Math.tanh(k * (x + bias)) - Math.tanh(k * bias);
  }
  return c;
}

let sharedTape = null, sharedTube = null, sharedSafety = null;
const tapeCurve = () => (sharedTape ||= makeTapeCurve());
const tubeCurve = () => (sharedTube ||= makeTubeCurve());
const safetyCurve = () => (sharedSafety ||= makeSafetyCurve());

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
    const mix = panner || sum;
    if (panner) sum.connect(panner);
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
    if (this.reverbIn) mix.connect(send).connect(this.reverbIn);
    lfoL.start(ctx.currentTime);
    lfoR.start(ctx.currentTime);
    nodes.push(dry, chLp, chDelayL, chDelayR, chGainL, chGainR, lfoL, lfoR, lfoDepthL, lfoDepthR, echoDelayL, echoDelayR, echoTone, echoFb, echoWetL, echoWetR, sum, send);
    if (panner) nodes.push(panner);

    const baseLp = spec ? spec.lp : 16000;
    const baseDrive = spec ? spec.baseDrive : 0;
    const setFx = (f = {}, at = null) => {
      const t = at ?? ctx.currentTime, c = normalizeFx(f);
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
      return c;
    };
    setFx(fx, 0);
    let stopped = false;
    const disconnect = () => {
      if (!stopped) { stopped = true; try { lfoL.stop(); } catch {} try { lfoR.stop(); } catch {} }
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

// Standalone per-track strip for offline chunk export (identical guitar amp/cab/chorus/echo/tone/pan DSP without MasterBus overhead).
export function createChannelStrip(ctx, fx = {}, { dest, reverbIn = null, tapeCurve: tc = null, tubeCurve: tub = null, rig = null, bpm = 120 } = {}) {
  return MasterBus.prototype.createTrackChannel.call(
    { ctx, tapeCurve: tc || tapeCurve(), tubeCurve: tub || tubeCurve(), input: dest, duck: dest, reverbIn },
    fx,
    { dest, rig, bpm },
  );
}

// Track FX in canonical ranges: pan -1..1, the rest 0..1 (tone & sustain default to 0.5 neutral). Values > 1 read as %.
export function normalizeFx(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const unit = (v, def = 0) => {
    if (v === undefined || v === null || v === "") return def;
    const x = fin(typeof v === "string" ? Number(v) : v, def);
    return clamp(x > 1 ? x / 100 : x, 0, 1);
  };
  let pan = fin(typeof f.pan === "string" ? Number(f.pan) : f.pan, 0);
  if (Math.abs(pan) > 1) pan /= 100;
  return {
    pan: clamp(pan, -1, 1),
    reverb: unit(f.reverb, 0),
    drive: unit(f.drive, 0),
    chorus: unit(f.chorus, 0),
    delay: unit(f.delay, 0),
    tone: unit(f.tone, 0.5),
    sustain: unit(f.sustain, 0.5),
  };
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
