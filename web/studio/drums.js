// WebAudio drum machine: sample-first studio hybrid engine with twelve kits and ten voices.
//   hit -> velocity layer (soft/hard) -> velocity brightness -> punch -> drive -> VCA -> pan -> channel
//   channel (layer volume) -> kit color (lowpass + tape drive) -> bus, with a room send
//   bus -> glue compressor -> limiter -> soft clip -> output.
// Real CC0 / Public Domain studio one-shots live in studio/samples/drums (see LICENSE.txt there). Until a kit's
// samples are decoded (or in Node tests with no fetch), every voice falls back to clean procedural synthesis, so a
// song always sounds. Works on any BaseAudioContext, so an OfflineAudioContext export renders the same hits.
// Every kick calls `onKick(time, velocity)`. When the output belongs to a studio MasterBus (sound.comp), that is
// wired to the bus's sidechain at once, so kicks pump the bass/pad sub-bus whenever the song's sidechain is above 0.
import { busForNode } from "./dsp.js";

export const DRUM_VOICES = ["kick", "snare", "clap", "rim", "ch", "oh", "crash", "ride", "perc", "tom"];

export const DRUM_VOICE_LABELS = {
  kick: "Kick", snare: "Snare", clap: "Clap", rim: "Rim", ch: "Closed Hat", oh: "Open Hat",
  crash: "Crash", ride: "Ride", perc: "Perc", tom: "Tom",
};

export const DRUM_KITS = [
  { id: "lofi", label: "Lo-Fi MPC", prompt: "dusty swung lo-fi hip hop drums, soft warm kick and snare with vinyl texture" },
  { id: "trap808", label: "Trap 808", prompt: "crisp trap drums, booming 808 kick, sharp claps and rolling hi-hats" },
  { id: "rock", label: "Studio Rock", prompt: "punchy live rock drum kit, big roomy snare and toms" },
  { id: "house", label: "TR-909 House", prompt: "four-on-the-floor house drums, tight 909 kick, offbeat open hats and claps" },
  { id: "dnb", label: "DnB Breaks", prompt: "fast liquid drum and bass breakbeat, snappy snare and rolling hats" },
  { id: "metal", label: "Metal / Punk", prompt: "tight aggressive metal and punk drums, clicky double kick, cracking snare and bright cutting cymbals" },
  { id: "synthwave", label: "80s LinnDrum", prompt: "1980s synthwave drums, big gated reverb snare, punchy LinnDrum kick, crisp retro hats and classic toms" },
  { id: "phonk", label: "Phonk / Memphis", prompt: "dark Memphis phonk drums, saturated heavy 808 kick, gritty snare and the signature cowbell" },
  { id: "jazz", label: "Acoustic Jazz", prompt: "warm acoustic jazz drums played with brushes, soft woody kick, shimmering ride and natural rimshots" },
  { id: "indie", label: "Indie / Post-Punk", prompt: "dry woody indie and post-punk drum kit, tight vintage snare, trashy hats and a punchy dead kick" },
  { id: "acoustic", label: "Studio Pop Acoustic", prompt: "polished studio pop acoustic drums, round kick, crisp snare and smooth hi-hats" },
  { id: "orchestral", label: "Cinematic Percussion", prompt: "cinematic orchestral percussion, booming concert bass drum, timpani, concert snare, clash cymbals and gong" },
];
export const DRUM_KIT_MAP = Object.fromEntries(DRUM_KITS.map((k) => [k.id, k]));

// ---------------------------------------------------------------- studio sample banks
// Paths are relative to DRUM_SAMPLE_BASE and mirror samples/drums/manifest.json (a test keeps them equal).
// A voice is one file, or { soft, hard } velocity layers.
export const DRUM_SAMPLE_BASE = "/studio/samples/drums/";
const layers = (bank, voice) => ({ soft: `${bank}/${voice}_soft.mp3`, hard: `${bank}/${voice}_hard.mp3` });
const one = (bank, voice) => `${bank}/${voice}.mp3`;
const STUDIO_CLAP = one("acoustic-rock", "clap");
export const DRUM_SAMPLE_BANKS = {
  "acoustic-rock": {
    kick: layers("acoustic-rock", "kick"), snare: layers("acoustic-rock", "snare"), clap: STUDIO_CLAP,
    rim: one("acoustic-rock", "rim"), ch: layers("acoustic-rock", "ch"), oh: one("acoustic-rock", "oh"),
    crash: one("acoustic-rock", "crash"), ride: one("acoustic-rock", "ride"), perc: one("acoustic-rock", "perc"), tom: one("acoustic-rock", "tom"),
  },
  "indie-vintage": {
    kick: layers("indie-vintage", "kick"), snare: layers("indie-vintage", "snare"), clap: STUDIO_CLAP,
    rim: one("indie-vintage", "rim"), ch: layers("indie-vintage", "ch"), oh: one("indie-vintage", "oh"),
    crash: one("indie-vintage", "crash"), ride: one("indie-vintage", "ride"), perc: one("indie-vintage", "perc"), tom: one("indie-vintage", "tom"),
  },
  "jazz-brushes": {
    kick: layers("jazz-brushes", "kick"), snare: layers("jazz-brushes", "snare"), clap: one("jazz-brushes", "clap"),
    rim: one("jazz-brushes", "rim"), ch: layers("jazz-brushes", "ch"), oh: one("jazz-brushes", "oh"),
    crash: one("jazz-brushes", "crash"), ride: one("jazz-brushes", "ride"), perc: one("jazz-brushes", "perc"), tom: one("jazz-brushes", "tom"),
  },
  tr808: Object.fromEntries(DRUM_VOICES.map((v) => [v, one("tr808", v)])),
  tr909: { ...Object.fromEntries(DRUM_VOICES.map((v) => [v, one("tr909", v)])), perc: one("linndrum", "conga") },
  linndrum: Object.fromEntries(DRUM_VOICES.map((v) => [v, one("linndrum", v)])),
  orchestral: {
    kick: layers("orchestral", "kick"), snare: layers("orchestral", "snare"), clap: STUDIO_CLAP,
    rim: one("orchestral", "rim"), ch: one("orchestral", "ch"), oh: one("orchestral", "oh"),
    crash: one("orchestral", "crash"), ride: one("orchestral", "ride"), perc: one("orchestral", "perc"), tom: one("orchestral", "tom"),
  },
};

// Peak gain of each voice at full velocity before the bus: samples are all normalized to the same peak, so the
// mix balance lives here (kits can override a voice with `level`).
const VOICE_LEVEL = { kick: 0.9, snare: 0.72, clap: 0.58, rim: 0.42, ch: 0.3, oh: 0.3, crash: 0.32, ride: 0.28, perc: 0.34, tom: 0.62 };

// Per-kit design. `bank` picks the studio samples, `sample` sculpts them (tune in semitones, decay multiplier,
// punch, drive, level, or another bank for one voice). Everything else is the procedural fallback.
const KITS = {
  lofi: {
    bank: "indie-vintage", color: { lp: 5200, drive: 1.6, room: 0.16 },
    sample: { all: { tune: -1.2, punch: -0.25 }, ch: { decay: 0.8 } },
    kick: { f0: 120, f1: 48, sweep: 0.09, decay: 0.42, level: 0.85, click: 0.05 },
    snare: { tone: 190, toneDecay: 0.07, toneLevel: 0.28, hp: 900, lp: 5200, noiseDecay: 0.16, noiseLevel: 0.36 },
    clap: { freq: 1150, decay: 0.16, level: 0.42 },
    hat: { metal: false, hp: 6200, lp: 9500, closed: 0.045, open: 0.32, level: 0.16 },
    crash: { decay: 1.3, level: 0.2 },
    perc: "shaker", tom: { f0: 120, decay: 0.32, level: 0.55 },
  },
  trap808: {
    bank: "tr808", color: { lp: 17000, drive: 1.05, room: 0.08 },
    sample: { kick: { level: 0.95 } },
    kick: { f0: 160, f1: 46, sweep: 0.06, decay: 1.15, level: 0.8, click: 0.1, drive: 2.2 },
    snare: { tone: 230, toneDecay: 0.05, toneLevel: 0.22, hp: 1800, lp: 12000, noiseDecay: 0.13, noiseLevel: 0.42 },
    clap: { freq: 1350, decay: 0.2, level: 0.55 },
    hat: { metal: true, hp: 7800, lp: 16000, closed: 0.035, open: 0.28, level: 0.16, scale: 1.08 },
    crash: { decay: 1.6, level: 0.22 },
    perc: "cowbell", tom: { f0: 150, decay: 0.38, level: 0.55 },
  },
  rock: {
    bank: "acoustic-rock", color: { lp: 16000, drive: 1.22, room: 0.22 },
    sample: { kick: { punch: 0.25 }, snare: { punch: 0.2 } },
    kick: { f0: 140, f1: 56, sweep: 0.05, decay: 0.34, level: 0.85, click: 0.22 },
    snare: { tone: 200, toneDecay: 0.09, toneLevel: 0.34, hp: 700, lp: 9000, noiseDecay: 0.24, noiseLevel: 0.48 },
    clap: { freq: 1200, decay: 0.18, level: 0.45 },
    hat: { metal: true, hp: 6800, lp: 13000, closed: 0.05, open: 0.42, level: 0.15, scale: 0.94 },
    crash: { decay: 2.0, level: 0.26 },
    perc: "tambourine", tom: { f0: 130, decay: 0.42, level: 0.62 },
  },
  house: {
    bank: "tr909", color: { lp: 18000, drive: 1.1, room: 0.12 },
    sample: {},
    kick: { f0: 130, f1: 50, sweep: 0.07, decay: 0.38, level: 0.88, click: 0.12 },
    snare: { tone: 210, toneDecay: 0.05, toneLevel: 0.2, hp: 1400, lp: 11000, noiseDecay: 0.12, noiseLevel: 0.38 },
    clap: { freq: 1250, decay: 0.22, level: 0.52 },
    hat: { metal: true, hp: 7400, lp: 15000, closed: 0.04, open: 0.24, level: 0.15, scale: 1 },
    crash: { decay: 1.5, level: 0.2 },
    perc: "conga", tom: { f0: 140, decay: 0.3, level: 0.5 },
  },
  dnb: {
    bank: "acoustic-rock", color: { lp: 16000, drive: 1.15, room: 0.1 },
    // Breakbeat feel: the studio kit tuned up, shortened and snappier.
    sample: { all: { tune: 2, decay: 0.78 }, kick: { punch: 0.35, decay: 0.6 }, snare: { punch: 0.45, tune: 3 } },
    kick: { f0: 180, f1: 58, sweep: 0.04, decay: 0.24, level: 0.84, click: 0.18 },
    snare: { tone: 250, toneDecay: 0.06, toneLevel: 0.3, hp: 1200, lp: 13000, noiseDecay: 0.15, noiseLevel: 0.46 },
    clap: { freq: 1400, decay: 0.15, level: 0.45 },
    hat: { metal: true, hp: 8200, lp: 16000, closed: 0.03, open: 0.2, level: 0.14, scale: 1.12 },
    crash: { decay: 1.4, level: 0.22 },
    perc: "ride", tom: { f0: 160, decay: 0.28, level: 0.52 },
  },
  metal: {
    bank: "acoustic-rock", color: { lp: 16000, drive: 1.3, room: 0.12 },
    // Short, clicky kick so fast double-kick runs stay separate notes; cracking snare.
    sample: { kick: { punch: 0.8, decay: 0.42, tune: 0.5 }, snare: { punch: 0.5 }, tom: { punch: 0.4, decay: 0.8 } },
    kick: { f0: 210, f1: 62, sweep: 0.025, decay: 0.2, level: 0.86, click: 0.34, clickFreq: 4500 },
    snare: { tone: 245, toneDecay: 0.07, toneLevel: 0.34, hp: 1000, lp: 12000, noiseDecay: 0.18, noiseLevel: 0.5 },
    clap: { freq: 1300, decay: 0.16, level: 0.42 },
    hat: { metal: true, hp: 8200, lp: 16000, closed: 0.045, open: 0.36, level: 0.15, scale: 1.15 },
    crash: { decay: 2.2, level: 0.26 },
    perc: "ride", tom: { f0: 150, decay: 0.34, level: 0.6 },
  },
  synthwave: {
    bank: "linndrum", color: { lp: 13000, drive: 1.2, room: 0.24 },
    sample: { snare: { gate: true } },
    kick: { f0: 150, f1: 52, sweep: 0.05, decay: 0.36, level: 0.86, click: 0.14 },
    // Gated reverb: a bright noise bloom held for a quarter second, then cut, the 1980s LinnDrum snare.
    snare: { tone: 190, toneDecay: 0.08, toneLevel: 0.3, hp: 800, lp: 9000, noiseDecay: 0.12, noiseLevel: 0.4, gate: { time: 0.26, level: 0.26 } },
    clap: { freq: 1200, decay: 0.2, level: 0.45 },
    hat: { metal: true, hp: 7600, lp: 14000, closed: 0.04, open: 0.3, level: 0.14, scale: 1.02 },
    crash: { decay: 1.8, level: 0.22 },
    perc: "tambourine", tom: { f0: 175, decay: 0.45, level: 0.6, sweep: 0.55 },
  },
  phonk: {
    bank: "tr808", color: { lp: 11000, drive: 1.9, room: 0.06 },
    sample: { kick: { level: 1.05 }, perc: { level: 0.42 } },
    kick: { f0: 150, f1: 44, sweep: 0.07, decay: 0.9, level: 1.1, click: 0.08, drive: 3.2 }, // level makes up for the heavier drive
    snare: { tone: 210, toneDecay: 0.06, toneLevel: 0.3, hp: 1200, lp: 9000, noiseDecay: 0.14, noiseLevel: 0.44 },
    clap: { freq: 1300, decay: 0.18, level: 0.5 },
    hat: { metal: true, hp: 7800, lp: 14000, closed: 0.035, open: 0.26, level: 0.15, scale: 1.05 },
    crash: { decay: 1.5, level: 0.2 },
    perc: "cowbell", tom: { f0: 140, decay: 0.36, level: 0.55 },
  },
  jazz: {
    bank: "jazz-brushes", color: { lp: 9000, drive: 1.08, room: 0.2 },
    sample: { kick: { level: 0.75 } },
    kick: { f0: 95, f1: 52, sweep: 0.06, decay: 0.32, level: 0.78, click: 0.03 },
    // Brushes: a soft swish that fades in instead of a stick crack; almost no drum-head tone.
    snare: { tone: 180, toneDecay: 0.05, toneLevel: 0.12, hp: 1500, lp: 7000, noiseDecay: 0.22, noiseLevel: 0.3, noiseAttack: 0.014 },
    clap: { freq: 1100, decay: 0.12, level: 0.3 },
    hat: { metal: true, hp: 6000, lp: 11000, closed: 0.06, open: 0.5, level: 0.12, scale: 0.9 },
    crash: { decay: 2.4, level: 0.17 },
    perc: "ride", tom: { f0: 110, decay: 0.4, level: 0.5 },
  },
  indie: {
    bank: "indie-vintage", color: { lp: 12000, drive: 1.18, room: 0.14 },
    sample: { kick: { punch: 0.2, decay: 0.8 } },
    kick: { f0: 125, f1: 54, sweep: 0.05, decay: 0.3, level: 0.84, click: 0.14 },
    snare: { tone: 185, toneDecay: 0.08, toneLevel: 0.32, hp: 800, lp: 8000, noiseDecay: 0.18, noiseLevel: 0.44 },
    clap: { freq: 1150, decay: 0.16, level: 0.42 },
    hat: { metal: true, hp: 6600, lp: 12000, closed: 0.05, open: 0.36, level: 0.15, scale: 0.96 },
    crash: { decay: 1.7, level: 0.23 },
    perc: "tambourine", tom: { f0: 125, decay: 0.38, level: 0.6 },
  },
  acoustic: {
    bank: "acoustic-rock", color: { lp: 15000, drive: 1.08, room: 0.18 },
    sample: { all: { punch: -0.1 } },
    kick: { f0: 130, f1: 54, sweep: 0.05, decay: 0.32, level: 0.84, click: 0.15 },
    snare: { tone: 195, toneDecay: 0.08, toneLevel: 0.3, hp: 800, lp: 9500, noiseDecay: 0.2, noiseLevel: 0.44 },
    clap: { freq: 1200, decay: 0.17, level: 0.44 },
    hat: { metal: true, hp: 7000, lp: 13500, closed: 0.045, open: 0.38, level: 0.14, scale: 0.95 },
    crash: { decay: 1.9, level: 0.24 },
    perc: "shaker", tom: { f0: 135, decay: 0.4, level: 0.6 },
  },
  orchestral: {
    bank: "orchestral", color: { lp: 16000, drive: 1.02, room: 0.34 },
    sample: { kick: { level: 1.0 }, perc: { level: 0.4 }, tom: { level: 0.7 } },
    kick: { f0: 80, f1: 42, sweep: 0.08, decay: 0.9, level: 0.9, click: 0.02 },
    snare: { tone: 210, toneDecay: 0.06, toneLevel: 0.2, hp: 1200, lp: 9000, noiseDecay: 0.3, noiseLevel: 0.42 },
    clap: { freq: 1150, decay: 0.18, level: 0.4 },
    hat: { metal: true, hp: 7000, lp: 15000, closed: 0.06, open: 0.9, level: 0.12, scale: 1.3 },
    crash: { decay: 2.8, level: 0.28 },
    perc: "ride", tom: { f0: 95, decay: 0.8, level: 0.65 },
  },
};

const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800];
const clampNum = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const velGain = (vel) => { const v = clampNum(vel, 1, 127, 100) / 127; return 0.12 + 0.88 * v ** 1.6; };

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

// ---------------------------------------------------------------- sample cache
// Raw bytes are fetched once per URL and shared by every context, so an OfflineAudioContext export decodes from
// memory instead of going back to the network. AudioBuffers are kept per context, and any decoded buffer is also
// shared as a fallback (an AudioBuffer plays in any context; the source resamples it).
const rawCache = new Map();            // url -> Promise<ArrayBuffer>
const ctxBuffers = new WeakMap();      // BaseAudioContext -> Map<url, AudioBuffer>
const sharedBuffers = new Map();       // url -> AudioBuffer
const onsetCache = new WeakMap();      // AudioBuffer -> seconds of leading silence to skip
const customSamples = new Map();       // id -> { buffer, name }

const sampleUrl = (rel) => DRUM_SAMPLE_BASE + rel;
const layerPaths = (spec) => (typeof spec === "string" ? [spec] : spec ? [spec.soft, spec.hard].filter(Boolean) : []);

// MP3 decoders differ on encoder-delay trimming (Safari keeps ~25 ms of priming silence). Skipping to the first
// sample above -50 dB (minus a short pre-roll that keeps the transient) makes hits land on time in every browser.
function onsetOf(buffer) {
  if (!buffer || typeof buffer.getChannelData !== "function") return 0;
  let o = onsetCache.get(buffer);
  if (o !== undefined) return o;
  const d = buffer.getChannelData(0), rate = buffer.sampleRate || 44100, lim = Math.min(d.length, Math.floor(rate * 0.08));
  let i = 0;
  while (i < lim && Math.abs(d[i]) < 0.0032) i++;
  o = i >= lim ? 0 : Math.max(0, i - Math.floor(rate * 0.0007)) / rate;
  onsetCache.set(buffer, o);
  return o;
}

function bufferFor(ctx, rel) {
  const url = sampleUrl(rel);
  return ctxBuffers.get(ctx)?.get(url) || sharedBuffers.get(url) || null;
}

function bankUrls(kitIds) {
  const ids = kitIds == null ? Object.keys(KITS) : [].concat(kitIds).filter((k) => KITS[k]);
  const rels = new Set();
  for (const id of ids) {
    const kit = KITS[id];
    for (const v of DRUM_VOICES) {
      const bank = kit.sample?.[v]?.bank || kit.bank;
      for (const p of layerPaths(DRUM_SAMPLE_BANKS[bank]?.[v])) rels.add(p);
    }
  }
  return [...rels];
}

function decode(ctx, raw) {
  // decodeAudioData detaches its input, so every context gets its own copy of the shared bytes.
  const copy = raw.slice(0);
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(copy, resolve, reject);
    if (p && typeof p.then === "function") p.then(resolve, reject);
  });
}

// Fetch and decode the studio samples of the given kits (all kits when null) into this context's cache.
// Resolves with the number of buffers ready. Safe no-op where there is no fetch or decoder (Node tests).
export async function preloadDrumSamples(ctx, kitIds = null) {
  if (!ctx || typeof ctx.decodeAudioData !== "function" || typeof fetch !== "function") return 0;
  let map = ctxBuffers.get(ctx);
  if (!map) { map = new Map(); ctxBuffers.set(ctx, map); }
  const results = await Promise.all(bankUrls(kitIds).map(async (rel) => {
    const url = sampleUrl(rel);
    if (map.has(url)) return true;
    try {
      let raw = rawCache.get(url);
      if (!raw) {
        raw = fetch(url).then((r) => { if (!r.ok) throw new Error(`drum sample ${rel}: ${r.status}`); return r.arrayBuffer(); });
        rawCache.set(url, raw);
        raw.catch(() => rawCache.delete(url));
      }
      const buf = await decode(ctx, await raw);
      map.set(url, buf);
      if (!sharedBuffers.has(url)) sharedBuffers.set(url, buf);
      onsetOf(buf);
      return true;
    } catch { return false; }
  }));
  return results.filter(Boolean).length;
}

// ---------------------------------------------------------------- custom one-shots
export function registerCustomDrumSample(id, audioBuffer, { name } = {}) {
  const key = String(id ?? "").trim();
  if (!key) throw new Error("custom drum sample needs an id");
  if (!audioBuffer || typeof audioBuffer.getChannelData !== "function" || !(audioBuffer.length > 0)) throw new Error("custom drum sample needs a decoded AudioBuffer");
  customSamples.set(key, { buffer: audioBuffer, name: String(name || key) });
  onsetOf(audioBuffer);
  return { id: key, name: String(name || key), duration: audioBuffer.length / (audioBuffer.sampleRate || 44100) };
}

export async function decodeCustomDrumSample(ctx, id, arrayBuffer, { name } = {}) {
  if (!ctx || typeof ctx.decodeAudioData !== "function") throw new Error("no audio decoder");
  const buf = await decode(ctx, arrayBuffer);
  return registerCustomDrumSample(id, buf, { name });
}

export function listCustomDrumSamples() {
  return [...customSamples].map(([id, s]) => ({ id, name: s.name, duration: s.buffer.length / (s.buffer.sampleRate || 44100) }));
}

export function removeCustomDrumSample(id) { return customSamples.delete(String(id ?? "")); }

// ---------------------------------------------------------------- piece sculpt
const PIECE_DEFAULTS = { kit: "", tune: 0, decay: 1, punch: 0, drive: 0, pan: 0, volume: 1, room: null, muted: false, customSampleId: "" };

export function normalizeDrumPiece(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  return {
    kit: KITS[p.kit] ? p.kit : "",
    tune: clampNum(p.tune, -12, 12, 0),
    decay: clampNum(p.decay, 0.15, 2, 1),
    punch: clampNum(p.punch, -1, 1, 0),
    drive: clampNum(p.drive, 0, 1, 0),
    pan: clampNum(p.pan, -1, 1, 0),
    volume: clampNum(p.volume, 0, 1.5, 1),
    room: p.room == null || p.room === "" ? null : clampNum(p.room, 0, 1, null),
    muted: !!p.muted,
    customSampleId: typeof p.customSampleId === "string" ? p.customSampleId : "",
  };
}

// Kit-level sample sculpt for one voice, merged over the kit's `all` entry.
function kitVoice(kit, voice) {
  const s = kit.sample || {};
  return { tune: 0, decay: 1, punch: 0, level: VOICE_LEVEL[voice], ...(s.all || {}), ...(s[voice] || {}) };
}

// Round-robin micro-variation: a fixed cycle (so offline renders match live ones) of +-0.5% pitch and +-0.4 dB.
const RR_RATE = [0, 0.0045, -0.0035, 0.002, -0.005, 0.003];
const RR_DB = [0, -0.35, 0.2, -0.15, 0.4, -0.25];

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
    this.rr = new WeakMap();
    this.kitChannels = new Map();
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
    return { input, kit: kitId in KITS ? kitId : "lofi", room: kit.color.room, nodes: [input, lp, drive, send] };
  }

  disconnect(channel) { for (const n of channel?.nodes || []) { try { n.disconnect(); } catch {} } }

  // Kit-id form: play(kitId, drum, time, vel, opts) uses one shared channel per kit.
  play(kitId, drum, when, vel = 100, ...rest) { return this.trigger(kitId, drum, when, vel, ...rest); }

  // Schedule one hit. vel is 1..127. `opts`: { piece, ratchet: 2|3|4, stepSec, onKick }.
  // The first argument is a channel from channel(), or a kit id (then the 5th argument may be a destination
  // node, ignored, and the 6th the opts, matching trigger(kitId, drum, time, vel, dest, opts)).
  trigger(channel, drum, when, vel = 100, opts = {}, opts2 = undefined) {
    if (typeof channel === "string") {
      const kitId = KITS[channel] ? channel : "lofi";
      let ch = this.kitChannels.get(kitId);
      if (!ch) { ch = this.channel(kitId, 0.8); this.kitChannels.set(kitId, ch); }
      channel = ch;
      if (opts2 && typeof opts2 === "object") opts = opts2;
      else if (opts && typeof opts.connect === "function") opts = {};
    }
    opts = opts || {};
    if (!channel || !DRUM_VOICES.includes(drum)) return null;
    const ratchet = Math.round(Number(opts.ratchet) || 0);
    if (ratchet >= 2 && ratchet <= 4) {
      const stepSec = clampNum(opts.stepSec, 0.02, 2, 0.125), sub = stepSec / ratchet, base = clampNum(vel, 1, 127, 100);
      const hits = [];
      for (let i = 0; i < ratchet; i++) {
        // A roll builds into the beat: soft first stroke, crescendo to the last (slightly eased, like a drummer).
        const k = ratchet === 1 ? 1 : i / (ratchet - 1);
        const v = Math.max(1, Math.round(base * (0.62 + 0.38 * Math.sin((k * Math.PI) / 2))));
        const h = this.hit(channel, drum, when + i * sub, v, opts);
        if (h) hits.push(h);
      }
      return hits.length ? hits : null;
    }
    return this.hit(channel, drum, when, vel, opts);
  }

  hit(channel, drum, when, vel, opts) {
    const piece = normalizeDrumPiece(opts.piece);
    if (piece.muted) return null;
    const kitId = piece.kit || channel.kit, kit = KITS[kitId] || KITS.lofi;
    const t = Math.max(Number(when) || 0, this.ctx.currentTime);
    const v = velGain(vel);
    if (drum === "kick") {
      if (typeof this.onKick === "function") { try { this.onKick(t, v); } catch {} }
      if (typeof opts.onKick === "function") { try { opts.onKick(t, v); } catch {} }
    }
    // Hats share one physical pair of cymbals: any new hat closes a ringing open hat on this channel.
    if (drum === "ch" || drum === "oh") this.choke(channel, t);
    const node = this.sampleHit(channel, kitId, kit, drum, t, vel, v, piece) || this.synthHit(channel, kit, drum, t, v, piece);
    if (drum === "oh" && node) this.openHats.set(channel, node);
    return node;
  }

  choke(channel, t) {
    const g = this.openHats.get(channel); if (!g) return;
    try {
      if (typeof g.gain.cancelAndHoldAtTime === "function") g.gain.cancelAndHoldAtTime(t);
      else g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(0, t, 0.004); // ~15 ms to silence, no click
      g.gain.setValueAtTime(0, t + 0.03);
    } catch {}
    this.openHats.delete(channel);
  }

  // Next round-robin index for this channel and voice.
  nextRR(channel, drum) {
    let m = this.rr.get(channel);
    if (!m) { m = {}; this.rr.set(channel, m); }
    const i = m[drum] || 0; m[drum] = i + 1;
    return i % RR_RATE.length;
  }

  // The piece's own output: pan and room send, then the channel. Returns the node a voice connects to.
  pieceOut(channel, piece) {
    const ctx = this.ctx;
    let out = channel.input;
    if (piece.pan && typeof ctx.createStereoPanner === "function") {
      const p = ctx.createStereoPanner(); p.pan.value = piece.pan; p.connect(out); out = p;
    }
    if (piece.room != null) {
      const extra = Math.max(0, piece.room - (channel.room || 0));
      if (extra > 0) {
        const tap = ctx.createGain(); tap.connect(out);
        const send = ctx.createGain(); send.gain.value = extra * 0.9; tap.connect(send).connect(this.roomIn);
        out = tap;
      }
    }
    return out;
  }

  sampleHit(channel, kitId, kit, drum, t, vel, v, piece) {
    const ctx = this.ctx;
    const kv = kitVoice(kit, drum);
    let buffer = null;
    if (piece.customSampleId && customSamples.has(piece.customSampleId)) buffer = customSamples.get(piece.customSampleId).buffer;
    if (!buffer) {
      const spec = DRUM_SAMPLE_BANKS[kv.bank || kit.bank]?.[drum];
      if (!spec) return null;
      if (typeof spec === "string") buffer = bufferFor(ctx, spec);
      else {
        const want = clampNum(vel, 1, 127, 100) <= 72 ? spec.soft : spec.hard;
        buffer = bufferFor(ctx, want) || bufferFor(ctx, want === spec.soft ? spec.hard : spec.soft);
      }
    }
    if (!buffer || typeof ctx.createBufferSource !== "function") return null;

    const rr = this.nextRR(channel, drum);
    const tune = clampNum((kv.tune || 0) + piece.tune, -24, 24, 0);
    const rate = 2 ** (tune / 12) * (1 + RR_RATE[rr]);
    const decay = clampNum((kv.decay || 1) * piece.decay, 0.1, 2, 1);
    const punch = clampNum((kv.punch || 0) + piece.punch, -1, 1, 0);
    const drive = Math.max(piece.drive, 0);
    const peak = (kv.level ?? VOICE_LEVEL[drum]) * v * piece.volume * 10 ** (RR_DB[rr] / 20);

    const onset = onsetOf(buffer);
    const natural = Math.max(0.02, (buffer.duration ?? buffer.length / (buffer.sampleRate || 44100)) - onset) / rate;
    const len = decay < 1 ? Math.max(0.03, natural * decay) : natural;

    const src = ctx.createBufferSource(); src.buffer = buffer; src.playbackRate.value = rate;
    // Velocity to brightness: ghost notes come out darker and rounder, accents snap bright.
    const vn = clampNum(vel, 1, 127, 100) / 127;
    const tone = ctx.createBiquadFilter(); tone.type = "lowpass"; tone.Q.value = 0.5;
    tone.frequency.value = Math.min(20000, 1800 + 18200 * vn ** 1.7);
    src.connect(tone);
    let last = tone;
    if (punch) {
      const snap = ctx.createBiquadFilter(); snap.type = "highshelf"; snap.frequency.value = 3500; snap.gain.value = punch * 6;
      last.connect(snap); last = snap;
    }
    const kickDrive = drum === "kick" && kit.kick?.drive ? kit.kick.drive : 0;
    const driveAmt = kickDrive || (drive > 0 ? Math.round((1 + drive * 5) * 4) / 4 : 0);
    if (driveAmt) {
      const ws = ctx.createWaveShaper(); ws.curve = softCurve(driveAmt); ws.oversample = "2x";
      last.connect(ws); last = ws;
    }
    const vca = ctx.createGain();
    last.connect(vca);
    vca.connect(this.pieceOut(channel, piece));

    // Envelope: punch > 0 adds a transient spike that settles in 30 ms; punch < 0 softens the attack.
    const g = vca.gain, attack = punch < 0 ? 0.001 + 0.012 * -punch : 0.0006;
    g.setValueAtTime(0, t);
    if (punch > 0) {
      g.linearRampToValueAtTime(peak * (1 + 0.9 * punch), t + attack);
      g.linearRampToValueAtTime(peak, t + 0.03);
    } else g.linearRampToValueAtTime(peak, t + attack);
    if (decay < 1) {
      const hold = t + Math.max(attack + 0.005, len * 0.3);
      g.setValueAtTime(peak, hold);
      g.exponentialRampToValueAtTime(0.0008, t + len);
      g.setValueAtTime(0, t + len + 0.005);
    }
    src.start(t, onset);
    src.stop(t + len + 0.03);

    // The 80s gated snare: a short bright noise bloom on top of the LinnDrum sample.
    if (drum === "snare" && kv.gate && KITS.synthwave.snare.gate) {
      this.gateBloom(t, v * piece.volume, KITS.synthwave.snare.gate, vca);
    }
    return vca;
  }

  // Procedural voices: used until samples are decoded, and in Node.
  synthHit(channel, kit, drum, t, v, piece) {
    const sculpted = piece.tune || piece.decay !== 1 || piece.volume !== 1 || piece.pan || piece.room != null || piece.drive;
    let out = channel.input;
    if (sculpted) {
      out = this.pieceOut(channel, piece);
      if (piece.volume !== 1 || piece.drive) {
        const g = this.ctx.createGain(); g.gain.value = piece.volume;
        if (piece.drive) {
          const ws = this.ctx.createWaveShaper(); ws.curve = softCurve(Math.round((1 + piece.drive * 5) * 4) / 4); ws.connect(out);
          g.connect(ws);
        } else g.connect(out);
        out = g;
      }
    }
    const r = 2 ** (piece.tune / 12), d = piece.decay;
    const tuned = (o) => {
      if (!o || (r === 1 && d === 1)) return o;
      const c = { ...o };
      for (const k of ["f0", "f1", "tone", "freq", "clickFreq"]) if (c[k]) c[k] *= r;
      for (const k of ["decay", "toneDecay", "noiseDecay", "closed", "open"]) if (c[k]) c[k] *= d;
      return c;
    };
    switch (drum) {
      case "kick": return this.kick(t, v, tuned(kit.kick), out);
      case "snare": return this.snare(t, v, tuned(kit.snare), out);
      case "clap": return this.clap(t, v, tuned(kit.clap), out);
      case "rim": return this.rim(t, v, out);
      case "ch": { const h = tuned(kit.hat); return this.hat(t, v, h, h.closed, out); }
      case "oh": { const h = tuned(kit.hat); return this.hat(t, v, h, h.open, out); }
      case "crash": return this.crash(t, v, tuned(kit.crash), kit.hat, out);
      case "ride": return this.ride(t, v, out);
      case "perc": return this[kit.perc](t, v, out);
      case "tom": return this.tom(t, v, tuned(kit.tom), out);
      default: return null;
    }
  }

  gateBloom(t, v, gate, out) {
    const gg = this.ctx.createGain(); gg.connect(out);
    const p = gate.level * v, end = t + gate.time;
    gg.gain.setValueAtTime(0, t);
    gg.gain.linearRampToValueAtTime(p, t + 0.012);
    gg.gain.linearRampToValueAtTime(p * 0.7, end);
    gg.gain.linearRampToValueAtTime(0, end + 0.018);
    this.noiseSrc(t, gate.time + 0.03).connect(this.filter("bandpass", 1900, 0.6)).connect(this.filter("lowpass", 7000)).connect(gg);
    return gg;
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
    if (s.gate) this.gateBloom(t, v, s.gate, out);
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
