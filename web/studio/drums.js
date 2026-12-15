// WebAudio drum machine: nine synthesized kits, nine voices each, no samples.
//   voice -> channel (layer volume) -> kit color (lowpass + tape drive) -> bus
//   bus -> glue compressor -> limiter -> soft clip -> output, with a short room send.
// Works on any BaseAudioContext, so OfflineAudioContext renders it the same way.
// Every kick calls `onKick(time, velocity)`. When the output belongs to a studio MasterBus (sound.comp), that is
// wired to the bus's sidechain at once, so kicks pump the bass/pad sub-bus whenever the song's sidechain is above 0.
import { busForNode } from "./dsp.js";

export const DRUM_VOICES = ["kick", "snare", "clap", "rim", "ch", "oh", "crash", "perc", "tom"];

export const DRUM_KITS = [
  { id: "lofi", label: "Lo-Fi Kit", prompt: "dusty swung lo-fi hip hop drums, soft warm kick and snare with vinyl texture" },
  { id: "trap808", label: "Trap 808", prompt: "crisp trap drums, booming 808 kick, sharp claps and rolling hi-hats" },
  { id: "rock", label: "Rock Kit", prompt: "punchy live rock drum kit, big roomy snare and toms" },
  { id: "house", label: "House Kit", prompt: "four-on-the-floor house drums, tight kick, offbeat open hats and claps" },
  { id: "dnb", label: "DnB Breaks", prompt: "fast liquid drum and bass breakbeat, snappy snare and rolling hats" },
  { id: "metal", label: "Metal / Punk Kit", prompt: "tight aggressive metal and punk drums, clicky double kick, cracking snare and bright cutting cymbals" },
  { id: "synthwave", label: "80s Synthwave", prompt: "1980s synthwave drums, big gated reverb snare, punchy LinnDrum kick, crisp retro hats and classic toms" },
  { id: "phonk", label: "Phonk / Memphis", prompt: "dark Memphis phonk drums, saturated heavy 808 kick, gritty snare and the signature cowbell" },
  { id: "jazz", label: "Acoustic Jazz", prompt: "warm acoustic jazz drums played with brushes, soft woody kick, shimmering ride and natural rimshots" },
];
export const DRUM_KIT_MAP = Object.fromEntries(DRUM_KITS.map((k) => [k.id, k]));

// Per-kit voice design. Levels are peak gains at full velocity before the bus.
const KITS = {
  lofi: {
    color: { lp: 5200, drive: 1.6, room: 0.16 },
    kick: { f0: 120, f1: 48, sweep: 0.09, decay: 0.42, level: 0.85, click: 0.05 },
    snare: { tone: 190, toneDecay: 0.07, toneLevel: 0.28, hp: 900, lp: 5200, noiseDecay: 0.16, noiseLevel: 0.36 },
    clap: { freq: 1150, decay: 0.16, level: 0.42 },
    hat: { metal: false, hp: 6200, lp: 9500, closed: 0.045, open: 0.32, level: 0.16 },
    crash: { decay: 1.3, level: 0.2 },
    perc: "shaker", tom: { f0: 120, decay: 0.32, level: 0.55 },
  },
  trap808: {
    color: { lp: 17000, drive: 1.05, room: 0.08 },
    kick: { f0: 160, f1: 46, sweep: 0.06, decay: 1.15, level: 0.8, click: 0.1, drive: 2.2 },
    snare: { tone: 230, toneDecay: 0.05, toneLevel: 0.22, hp: 1800, lp: 12000, noiseDecay: 0.13, noiseLevel: 0.42 },
    clap: { freq: 1350, decay: 0.2, level: 0.55 },
    hat: { metal: true, hp: 7800, lp: 16000, closed: 0.035, open: 0.28, level: 0.16, scale: 1.08 },
    crash: { decay: 1.6, level: 0.22 },
    perc: "cowbell", tom: { f0: 150, decay: 0.38, level: 0.55 },
  },
  rock: {
    color: { lp: 14000, drive: 1.25, room: 0.22 },
    kick: { f0: 140, f1: 56, sweep: 0.05, decay: 0.34, level: 0.85, click: 0.22 },
    snare: { tone: 200, toneDecay: 0.09, toneLevel: 0.34, hp: 700, lp: 9000, noiseDecay: 0.24, noiseLevel: 0.48 },
    clap: { freq: 1200, decay: 0.18, level: 0.45 },
    hat: { metal: true, hp: 6800, lp: 13000, closed: 0.05, open: 0.42, level: 0.15, scale: 0.94 },
    crash: { decay: 2.0, level: 0.26 },
    perc: "tambourine", tom: { f0: 130, decay: 0.42, level: 0.62 },
  },
  house: {
    color: { lp: 18000, drive: 1.1, room: 0.12 },
    kick: { f0: 130, f1: 50, sweep: 0.07, decay: 0.38, level: 0.88, click: 0.12 },
    snare: { tone: 210, toneDecay: 0.05, toneLevel: 0.2, hp: 1400, lp: 11000, noiseDecay: 0.12, noiseLevel: 0.38 },
    clap: { freq: 1250, decay: 0.22, level: 0.52 },
    hat: { metal: true, hp: 7400, lp: 15000, closed: 0.04, open: 0.24, level: 0.15, scale: 1 },
    crash: { decay: 1.5, level: 0.2 },
    perc: "conga", tom: { f0: 140, decay: 0.3, level: 0.5 },
  },
  dnb: {
    color: { lp: 16000, drive: 1.15, room: 0.1 },
    kick: { f0: 180, f1: 58, sweep: 0.04, decay: 0.24, level: 0.84, click: 0.18 },
    snare: { tone: 250, toneDecay: 0.06, toneLevel: 0.3, hp: 1200, lp: 13000, noiseDecay: 0.15, noiseLevel: 0.46 },
    clap: { freq: 1400, decay: 0.15, level: 0.45 },
    hat: { metal: true, hp: 8200, lp: 16000, closed: 0.03, open: 0.2, level: 0.14, scale: 1.12 },
    crash: { decay: 1.4, level: 0.22 },
    perc: "ride", tom: { f0: 160, decay: 0.28, level: 0.52 },
  },
  metal: {
    color: { lp: 16000, drive: 1.3, room: 0.12 },
    // Short decay and a high, loud beater click: fast double-kick runs stay separate notes.
    kick: { f0: 210, f1: 62, sweep: 0.025, decay: 0.2, level: 0.86, click: 0.34, clickFreq: 4500 },
    snare: { tone: 245, toneDecay: 0.07, toneLevel: 0.34, hp: 1000, lp: 12000, noiseDecay: 0.18, noiseLevel: 0.5 },
    clap: { freq: 1300, decay: 0.16, level: 0.42 },
    hat: { metal: true, hp: 8200, lp: 16000, closed: 0.045, open: 0.36, level: 0.15, scale: 1.15 },
    crash: { decay: 2.2, level: 0.26 },
    perc: "ride", tom: { f0: 150, decay: 0.34, level: 0.6 },
  },
  synthwave: {
    color: { lp: 13000, drive: 1.2, room: 0.24 },
    kick: { f0: 150, f1: 52, sweep: 0.05, decay: 0.36, level: 0.86, click: 0.14 },
    // Gated reverb: a bright noise bloom held for a quarter second, then cut, the 1980s LinnDrum snare.
    snare: { tone: 190, toneDecay: 0.08, toneLevel: 0.3, hp: 800, lp: 9000, noiseDecay: 0.12, noiseLevel: 0.4, gate: { time: 0.26, level: 0.26 } },
    clap: { freq: 1200, decay: 0.2, level: 0.45 },
    hat: { metal: true, hp: 7600, lp: 14000, closed: 0.04, open: 0.3, level: 0.14, scale: 1.02 },
    crash: { decay: 1.8, level: 0.22 },
    perc: "tambourine", tom: { f0: 175, decay: 0.45, level: 0.6, sweep: 0.55 },
  },
  phonk: {
    color: { lp: 11000, drive: 1.9, room: 0.06 },
    kick: { f0: 150, f1: 44, sweep: 0.07, decay: 0.9, level: 1.1, click: 0.08, drive: 3.2 }, // level makes up for the heavier drive
    snare: { tone: 210, toneDecay: 0.06, toneLevel: 0.3, hp: 1200, lp: 9000, noiseDecay: 0.14, noiseLevel: 0.44 },
    clap: { freq: 1300, decay: 0.18, level: 0.5 },
    hat: { metal: true, hp: 7800, lp: 14000, closed: 0.035, open: 0.26, level: 0.15, scale: 1.05 },
    crash: { decay: 1.5, level: 0.2 },
    perc: "cowbell", tom: { f0: 140, decay: 0.36, level: 0.55 },
  },
  jazz: {
    color: { lp: 9000, drive: 1.08, room: 0.2 },
    kick: { f0: 95, f1: 52, sweep: 0.06, decay: 0.32, level: 0.78, click: 0.03 },
    // Brushes: a soft swish that fades in instead of a stick crack; almost no drum-head tone.
    snare: { tone: 180, toneDecay: 0.05, toneLevel: 0.12, hp: 1500, lp: 7000, noiseDecay: 0.22, noiseLevel: 0.3, noiseAttack: 0.014 },
    clap: { freq: 1100, decay: 0.12, level: 0.3 },
    hat: { metal: true, hp: 6000, lp: 11000, closed: 0.06, open: 0.5, level: 0.12, scale: 0.9 },
    crash: { decay: 2.4, level: 0.17 },
    perc: "ride", tom: { f0: 110, decay: 0.4, level: 0.5 },
  },
};

const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800];
const velGain = (vel) => { const v = Math.min(127, Math.max(1, Number(vel) || 100)) / 127; return 0.12 + 0.88 * v ** 1.6; };

// Drive curves are cached per drive amount: a kick hit or a new channel reuses the table instead of building it.
const curveCache = new Map();
function softCurve(drive) {
  let c = curveCache.get(drive);
  if (c) return c;
  const n = 1024; c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i * 2) / (n - 1) - 1; c[i] = Math.tanh(drive * x) / drive; }
  curveCache.set(drive, c);
  return c;
}
// Unity up to 0.7, then a smooth knee that never reaches 1 (inputs past +-1 hold the end value).
function safetyCurve() {
  const n = 4097, c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1, a = Math.abs(x);
    c[i] = Math.sign(x) * (a <= 0.7 ? a : 0.7 + 0.28 * Math.tanh((a - 0.7) / 0.28));
  }
  return c;
}

function noiseBuffer(ctx, seconds = 2) {
  const len = Math.floor(ctx.sampleRate * seconds), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
  let seed = 12345;
  for (let i = 0; i < len; i++) { seed = (seed * 1103515245 + 12345) >>> 0; d[i] = (seed / 4294967295) * 2 - 1; }
  return buf;
}
function roomImpulse(ctx, seconds = 0.7) {
  const rate = ctx.sampleRate, len = Math.floor(rate * seconds), buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch); let low = 0, seed = 777 + ch * 31;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const t = i / rate; low += 0.5 * (((seed / 4294967295) * 2 - 1) - low);
      d[i] = low * Math.exp(-t / 0.16) * 0.6;
    }
  }
  return buf;
}

export class DrumMachine {
  constructor(ctx, output) {
    this.ctx = ctx;
    this.noise = noiseBuffer(ctx);
    this.bus = ctx.createGain(); this.bus.gain.value = 1;
    this.glue = ctx.createDynamicsCompressor();
    this.glue.threshold.value = -14; this.glue.knee.value = 8; this.glue.ratio.value = 3.5; this.glue.attack.value = 0.004; this.glue.release.value = 0.12;
    this.makeup = ctx.createGain(); this.makeup.gain.value = 1.25;
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -4; this.limiter.knee.value = 0; this.limiter.ratio.value = 20; this.limiter.attack.value = 0.001; this.limiter.release.value = 0.09;
    this.safety = ctx.createWaveShaper(); this.safety.curve = safetyCurve(); this.safety.oversample = "none";
    this.room = ctx.createConvolver(); this.room.buffer = roomImpulse(ctx);
    this.roomIn = ctx.createGain(); this.roomIn.gain.value = 1;
    this.bus.connect(this.glue);
    this.roomIn.connect(this.room).connect(this.glue);
    this.glue.connect(this.makeup).connect(this.limiter).connect(this.safety).connect(output);
    this.openHats = new WeakMap();
    const master = busForNode(output);
    this.onKick = master ? (time) => master.triggerSidechain(time) : null;
  }

  // One input per drum layer: its volume, then the kit's color, then the bus.
  channel(kitId, volume = 0.8) {
    const ctx = this.ctx, kit = KITS[kitId] || KITS.lofi;
    const input = ctx.createGain(); input.gain.value = volume;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = kit.color.lp; lp.Q.value = 0.5;
    const drive = ctx.createWaveShaper(); drive.curve = softCurve(kit.color.drive); drive.oversample = "2x";
    const send = ctx.createGain(); send.gain.value = kit.color.room;
    input.connect(lp).connect(drive);
    drive.connect(this.bus); drive.connect(send).connect(this.roomIn);
    return { input, kit: kitId in KITS ? kitId : "lofi", nodes: [input, lp, drive, send] };
  }

  disconnect(channel) { for (const n of channel?.nodes || []) { try { n.disconnect(); } catch {} } }

  // Schedule one hit. vel is 1..127.
  trigger(channel, drum, when, vel = 100) {
    const kit = KITS[channel.kit] || KITS.lofi;
    const t = Math.max(when, this.ctx.currentTime);
    const v = velGain(vel);
    const out = channel.input;
    switch (drum) {
      case "kick":
        if (typeof this.onKick === "function") { try { this.onKick(t, v); } catch {} }
        return this.kick(t, v, kit.kick, out);
      case "snare": return this.snare(t, v, kit.snare, out);
      case "clap": return this.clap(t, v, kit.clap, out);
      case "rim": return this.rim(t, v, out);
      case "ch": this.choke(channel, t); return this.hat(t, v, kit.hat, kit.hat.closed, out);
      case "oh": { this.choke(channel, t); const g = this.hat(t, v, kit.hat, kit.hat.open, out); this.openHats.set(channel, g); return g; }
      case "crash": return this.crash(t, v, kit.crash, kit.hat, out);
      case "perc": return this[kit.perc](t, v, out);
      case "tom": return this.tom(t, v, kit.tom, out);
      default: return null;
    }
  }

  choke(channel, t) {
    const g = this.openHats.get(channel); if (!g) return;
    try { g.gain.cancelScheduledValues(t); g.gain.setTargetAtTime(0, t, 0.008); } catch {}
    this.openHats.delete(channel);
  }

  env(t, peak, decay, out, attack = 0.001) {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0008, t + attack + decay);
    g.gain.setValueAtTime(0, t + attack + decay + 0.005);
    g.connect(out);
    return g;
  }
  noiseSrc(t, dur) {
    const s = this.ctx.createBufferSource(); s.buffer = this.noise;
    s.start(t, Math.random() * 0.5); s.stop(t + dur + 0.05);
    return s;
  }
  filter(type, freq, q = 0.7) { const f = this.ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; return f; }
  osc(type, freq, t, dur) { const o = this.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t); o.start(t); o.stop(t + dur + 0.05); return o; }

  kick(t, v, k, out) {
    const g = this.env(t, k.level * v, k.decay, out, 0.002);
    const o = this.osc("sine", k.f0, t, k.decay);
    o.frequency.exponentialRampToValueAtTime(k.f1, t + k.sweep);
    if (k.drive) { const ws = this.ctx.createWaveShaper(); ws.curve = softCurve(k.drive); o.connect(ws).connect(g); }
    else o.connect(g);
    if (k.click) {
      const cg = this.env(t, k.click * v, 0.012, out);
      this.noiseSrc(t, 0.02).connect(this.filter("bandpass", k.clickFreq || 3200, 0.8)).connect(cg);
    }
    return g;
  }

  snare(t, v, s, out) {
    const tg = this.env(t, s.toneLevel * v, s.toneDecay, out);
    const o = this.osc("triangle", s.tone, t, s.toneDecay);
    o.frequency.exponentialRampToValueAtTime(s.tone * 0.82, t + 0.05);
    o.connect(tg);
    const ng = this.env(t, s.noiseLevel * v, s.noiseDecay, out, s.noiseAttack || 0.001);
    this.noiseSrc(t, s.noiseDecay).connect(this.filter("highpass", s.hp)).connect(this.filter("lowpass", s.lp)).connect(ng);
    if (s.gate) {
      const gg = this.ctx.createGain(); gg.connect(out);
      const p = s.gate.level * v, end = t + s.gate.time;
      gg.gain.setValueAtTime(0, t);
      gg.gain.linearRampToValueAtTime(p, t + 0.012);
      gg.gain.linearRampToValueAtTime(p * 0.7, end);
      gg.gain.linearRampToValueAtTime(0, end + 0.018);
      this.noiseSrc(t, s.gate.time + 0.03).connect(this.filter("bandpass", 1900, 0.6)).connect(this.filter("lowpass", 7000)).connect(gg);
    }
    return ng;
  }

  clap(t, v, c, out) {
    const g = this.ctx.createGain(); g.connect(out);
    const p = c.level * v;
    g.gain.setValueAtTime(0, t);
    for (const k of [0, 0.011, 0.022]) { g.gain.setValueAtTime(p, t + k); g.gain.exponentialRampToValueAtTime(p * 0.12, t + k + 0.009); }
    g.gain.setValueAtTime(p * 0.9, t + 0.031);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.031 + c.decay);
    g.gain.setValueAtTime(0, t + 0.036 + c.decay);
    this.noiseSrc(t, 0.04 + c.decay).connect(this.filter("bandpass", c.freq, 1.1)).connect(this.filter("highpass", 600)).connect(g);
    return g;
  }

  rim(t, v, out) {
    const g = this.env(t, 0.32 * v, 0.03, out);
    const bp = this.filter("bandpass", 1900, 2.5); bp.connect(g);
    this.osc("square", 510, t, 0.04).connect(bp);
    this.osc("triangle", 1660, t, 0.04).connect(bp);
    return g;
  }

  metalSource(t, dur, scale, dest) {
    const mix = this.ctx.createGain(); mix.gain.value = 0.22; mix.connect(dest);
    for (const f of METAL) this.osc("square", f * scale, t, dur).connect(mix);
  }

  hat(t, v, h, decay, out) {
    const g = this.env(t, h.level * v, decay, out);
    const hp = this.filter("highpass", h.hp); const lp = this.filter("lowpass", h.lp); hp.connect(lp).connect(g);
    if (h.metal) { const bp = this.filter("bandpass", 10000, 0.8); bp.connect(hp); this.metalSource(t, decay, h.scale, bp); }
    const nGain = this.ctx.createGain(); nGain.gain.value = h.metal ? 0.35 : 1; nGain.connect(hp);
    this.noiseSrc(t, decay).connect(nGain);
    return g;
  }

  crash(t, v, c, h, out) {
    const g = this.env(t, c.level * v, c.decay, out, 0.003);
    const hp = this.filter("highpass", 4200); hp.connect(g);
    this.noiseSrc(t, c.decay).connect(hp);
    const mg = this.ctx.createGain(); mg.gain.value = 0.5; mg.connect(hp);
    this.metalSource(t, c.decay, (h.scale || 1) * 1.6, mg);
    return g;
  }

  tom(t, v, k, out) {
    const g = this.env(t, k.level * v, k.decay, out, 0.002);
    const o = this.osc("sine", k.f0, t, k.decay);
    o.frequency.exponentialRampToValueAtTime(k.f0 * (k.sweep || 0.68), t + k.decay);
    o.connect(g);
    const ng = this.env(t, 0.06 * v, 0.05, out);
    this.noiseSrc(t, 0.06).connect(this.filter("lowpass", 3000)).connect(ng);
    return g;
  }

  shaker(t, v, out) {
    const g = this.env(t, 0.16 * v, 0.07, out, 0.012);
    this.noiseSrc(t, 0.1).connect(this.filter("bandpass", 6200, 1.2)).connect(g);
    return g;
  }
  cowbell(t, v, out) {
    const g = this.env(t, 0.2 * v, 0.24, out);
    const bp = this.filter("bandpass", 1600, 1.4); bp.connect(g);
    this.osc("square", 540, t, 0.26).connect(bp); this.osc("square", 800, t, 0.26).connect(bp);
    return g;
  }
  tambourine(t, v, out) {
    const g = this.ctx.createGain(); g.connect(out);
    const p = 0.2 * v;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(p, t + 0.002); g.gain.exponentialRampToValueAtTime(p * 0.2, t + 0.03);
    g.gain.setValueAtTime(p * 0.7, t + 0.035); g.gain.exponentialRampToValueAtTime(0.0008, t + 0.2); g.gain.setValueAtTime(0, t + 0.21);
    this.noiseSrc(t, 0.22).connect(this.filter("highpass", 7000)).connect(this.filter("peaking", 9500, 2)).connect(g);
    return g;
  }
  conga(t, v, out) {
    const g = this.env(t, 0.42 * v, 0.2, out, 0.002);
    const o = this.osc("sine", 340, t, 0.22); o.frequency.exponentialRampToValueAtTime(290, t + 0.06); o.connect(g);
    return g;
  }
  ride(t, v, out) {
    const g = this.env(t, 0.1 * v, 0.6, out);
    const bp = this.filter("bandpass", 5200, 1.2); bp.connect(g);
    this.metalSource(t, 0.6, 1.9, bp);
    return g;
  }
}
