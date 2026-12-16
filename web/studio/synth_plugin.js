// 3xOsc synth plugin: a three-oscillator subtractive synthesizer in plain WebAudio (AudioContext and
// OfflineAudioContext alike, so live playback and Export render the same voice).
//   osc1/osc2/osc3 x unison voices (detuned, stereo spread) -> resonant multimode filter (filter ADSR, key tracking)
//   -> amp ADSR -> [tremolo] -> dest            LFO -> filter detune (cutoff) | oscillator detune (pitch) | tremolo (amp)
// Every voice gain is scaled by 1 / sqrt(total voices), so wide unison patches sit at the same level as a single
// oscillator instead of piling up into the bus. Sine oscillators play one centred voice: unison on a pure sine only
// beats against itself, it adds no width or harmonics.

export const SYNTH_WAVES = ["sine", "triangle", "sawtooth", "square"];
export const SYNTH_FILTER_TYPES = ["lowpass", "bandpass", "highpass"];
export const SYNTH_LFO_TARGETS = ["cutoff", "pitch", "amp"];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, d) => {
  const x = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof x === "number" && Number.isFinite(x) ? x : d;
};

// Ranges every patch field is clamped to (the same table drives normalizeSynthPatch and any UI knob).
export const SYNTH_RANGES = {
  osc: { octave: [-3, 3], detune: [-100, 100], level: [0, 1] },
  unison: { voices: [1, 7], detune: [0, 100], spread: [0, 1] },
  filter: { cutoff: [20, 20000], resonance: [0, 24], envAmount: [-10000, 10000] },
  ampEnv: { attack: [0.001, 10], decay: [0.005, 10], sustain: [0, 1], release: [0.005, 12] },
  filterEnv: { attack: [0.001, 10], decay: [0.005, 10], sustain: [0, 1] },
  lfo: { rate: [0.05, 20], depth: [0, 1] },
};

const osc = (wave, octave, detune, level) => ({ wave, octave, detune, level });

// Studio-voiced presets. Levels, cutoffs and resonance were chosen so each sits at a musical, non-fatiguing level
// next to the built-in instruments: no preset relies on raw unfiltered square or saw energy above ~5 kHz.
export const SYNTH_PRESETS = [
  {
    id: "supersaw", label: "Anthem Supersaw",
    osc1: osc("sawtooth", 0, 0, 0.8), osc2: osc("sawtooth", 0, 9, 0.55), osc3: osc("sine", -1, 0, 0.35),
    unison: { voices: 5, detune: 22, spread: 0.8 },
    filter: { type: "lowpass", cutoff: 3200, resonance: 1.2, envAmount: 3000 },
    ampEnv: { attack: 0.012, decay: 0.4, sustain: 0.8, release: 0.45 },
    filterEnv: { attack: 0.01, decay: 0.5, sustain: 0.4 },
    lfo: { rate: 0.3, depth: 0, target: "cutoff" },
  },
  {
    id: "sub_3xosc", label: "3xOsc Deep Sub",
    osc1: osc("sine", 0, 0, 0.9), osc2: osc("triangle", 1, 0, 0.22), osc3: osc("square", 0, 0, 0),
    unison: { voices: 1, detune: 0, spread: 0 },
    filter: { type: "lowpass", cutoff: 900, resonance: 0.5, envAmount: 900 },
    ampEnv: { attack: 0.004, decay: 0.25, sustain: 0.85, release: 0.12 },
    filterEnv: { attack: 0.002, decay: 0.09, sustain: 0 },
    lfo: { rate: 1, depth: 0, target: "cutoff" },
  },
  {
    id: "warm_juno", label: "Warm Juno Pad",
    osc1: osc("sawtooth", 0, 0, 0.7), osc2: osc("square", 0, -6, 0.4), osc3: osc("sine", -1, 0, 0.35),
    unison: { voices: 3, detune: 12, spread: 0.9 },
    filter: { type: "lowpass", cutoff: 1400, resonance: 1, envAmount: 600 },
    ampEnv: { attack: 0.45, decay: 1.2, sustain: 0.85, release: 1.4 },
    filterEnv: { attack: 0.6, decay: 1.5, sustain: 0.6 },
    lfo: { rate: 0.35, depth: 0.18, target: "cutoff" },
  },
  {
    id: "acid_303", label: "Acid 303 Bass",
    osc1: osc("sawtooth", 0, 0, 0.85), osc2: osc("square", 0, 0, 0.25), osc3: osc("sine", -1, 0, 0),
    unison: { voices: 1, detune: 0, spread: 0 },
    filter: { type: "lowpass", cutoff: 420, resonance: 14, envAmount: 2600 },
    ampEnv: { attack: 0.003, decay: 0.3, sustain: 0.6, release: 0.08 },
    filterEnv: { attack: 0.002, decay: 0.22, sustain: 0.1 },
    lfo: { rate: 2, depth: 0, target: "cutoff" },
  },
  {
    id: "pluck_arp", label: "Silky Pluck Arp",
    osc1: osc("sawtooth", 0, 0, 0.7), osc2: osc("square", 1, 5, 0.3), osc3: osc("triangle", 0, 0, 0.4),
    unison: { voices: 2, detune: 10, spread: 0.6 },
    filter: { type: "lowpass", cutoff: 700, resonance: 3, envAmount: 5200 },
    ampEnv: { attack: 0.002, decay: 0.35, sustain: 0, release: 0.25 },
    filterEnv: { attack: 0.001, decay: 0.16, sustain: 0 },
    lfo: { rate: 1, depth: 0, target: "cutoff" },
  },
  {
    id: "reese_bass", label: "Dark Reese Bass",
    osc1: osc("sawtooth", 0, 0, 0.75), osc2: osc("sawtooth", 0, 18, 0.75), osc3: osc("sine", -1, 0, 0.5),
    unison: { voices: 2, detune: 14, spread: 0.25 },
    filter: { type: "lowpass", cutoff: 650, resonance: 2, envAmount: 500 },
    ampEnv: { attack: 0.006, decay: 0.3, sustain: 0.9, release: 0.2 },
    filterEnv: { attack: 0.01, decay: 0.4, sustain: 0.5 },
    lfo: { rate: 0.25, depth: 0.15, target: "cutoff" },
  },
  {
    id: "glass_bell", label: "Crystal Bell",
    osc1: osc("sine", 0, 0, 0.75), osc2: osc("triangle", 1, 3, 0.3), osc3: osc("sine", 2, -4, 0.18),
    unison: { voices: 1, detune: 0, spread: 0 },
    filter: { type: "lowpass", cutoff: 9000, resonance: 0.5, envAmount: 2000 },
    ampEnv: { attack: 0.002, decay: 2.2, sustain: 0.12, release: 1.8 },
    filterEnv: { attack: 0.001, decay: 0.8, sustain: 0.3 },
    lfo: { rate: 5.5, depth: 0.08, target: "amp" },
  },
  {
    id: "hyper_lead", label: "Soaring Lead",
    osc1: osc("sawtooth", 0, 0, 0.8), osc2: osc("square", 0, 7, 0.45), osc3: osc("sawtooth", 1, -5, 0.2),
    unison: { voices: 3, detune: 14, spread: 0.5 },
    filter: { type: "lowpass", cutoff: 3600, resonance: 2.2, envAmount: 2400 },
    ampEnv: { attack: 0.01, decay: 0.3, sustain: 0.85, release: 0.3 },
    filterEnv: { attack: 0.01, decay: 0.35, sustain: 0.5 },
    lfo: { rate: 5.6, depth: 0.25, target: "pitch" },
  },
  {
    id: "chill_keys", label: "Lo-Fi Keys",
    osc1: osc("triangle", 0, 0, 0.8), osc2: osc("sine", 1, 0, 0.3), osc3: osc("sine", 0, 6, 0.3),
    unison: { voices: 2, detune: 6, spread: 0.4 },
    filter: { type: "lowpass", cutoff: 2200, resonance: 0.6, envAmount: 1200 },
    ampEnv: { attack: 0.005, decay: 0.9, sustain: 0.35, release: 0.5 },
    filterEnv: { attack: 0.003, decay: 0.5, sustain: 0.2 },
    lfo: { rate: 4.2, depth: 0.1, target: "amp" },
  },
  {
    id: "retro_brass", label: "80s Poly Brass",
    osc1: osc("sawtooth", 0, 0, 0.8), osc2: osc("sawtooth", 0, -8, 0.6), osc3: osc("square", -1, 0, 0.2),
    unison: { voices: 2, detune: 10, spread: 0.6 },
    filter: { type: "lowpass", cutoff: 900, resonance: 2.4, envAmount: 2400 },
    ampEnv: { attack: 0.06, decay: 0.5, sustain: 0.8, release: 0.3 },
    filterEnv: { attack: 0.12, decay: 0.6, sustain: 0.45 },
    lfo: { rate: 5, depth: 0.08, target: "pitch" },
  },
];

export const SYNTH_PRESET_MAP = Object.fromEntries(SYNTH_PRESETS.map((p) => [p.id, p]));
export const DEFAULT_SYNTH_PRESET = "supersaw";

const pick = (v, list, d) => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return list.includes(s) ? s : d;
};
const clampSection = (raw, base, ranges, { ints = [] } = {}) => {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(ranges)) {
    let v = clamp(num(src[k], base[k]), lo, hi);
    if (ints.includes(k)) v = Math.round(v);
    out[k] = v;
  }
  return out;
};

// Any partial patch (or a preset id string) -> a complete, clamped patch. A known `preset` (or `id`) is the base
// every missing field falls back to; unknown presets fall back to the default preset.
export function normalizeSynthPatch(raw) {
  const r = typeof raw === "string" ? { preset: raw } : raw && typeof raw === "object" ? raw : {};
  const want = pick(r.preset ?? r.id, Object.keys(SYNTH_PRESET_MAP), DEFAULT_SYNTH_PRESET);
  const base = SYNTH_PRESET_MAP[want];
  const out = { preset: want };
  for (const k of ["osc1", "osc2", "osc3"]) {
    const o = clampSection(r[k], base[k], SYNTH_RANGES.osc, { ints: ["octave"] });
    out[k] = { wave: pick(r[k]?.wave, SYNTH_WAVES, base[k].wave), ...o };
  }
  out.unison = clampSection(r.unison, base.unison, SYNTH_RANGES.unison, { ints: ["voices"] });
  out.filter = { type: pick(r.filter?.type, SYNTH_FILTER_TYPES, base.filter.type), ...clampSection(r.filter, base.filter, SYNTH_RANGES.filter) };
  out.ampEnv = clampSection(r.ampEnv, base.ampEnv, SYNTH_RANGES.ampEnv);
  out.filterEnv = clampSection(r.filterEnv, base.filterEnv, SYNTH_RANGES.filterEnv);
  out.lfo = { ...clampSection(r.lfo, base.lfo, SYNTH_RANGES.lfo), target: pick(r.lfo?.target, SYNTH_LFO_TARGETS, base.lfo.target) };
  return out;
}

// Built-in synth voices sum their unison stacks unscaled; after 1 / sqrt(voices) this peak lands the presets within
// about 2 dB RMS of them (measured on OfflineAudioContext renders through the master bus).
const AMP_PEAK = 0.28;
const fn = (o, k) => typeof o?.[k] === "function";

// Plays one note on any BaseAudioContext. vel is 0..1 (values above 1 read as MIDI 1..127). durSec > 0 schedules
// the release; null / 0 holds until the returned release(atTime) is called. Each oscillator is stopped after the
// release tail and every node is disconnected when the first oscillator ends, so nothing stays on the bus.
export function playSynthPluginNote(ctx, dest, midi, startTime, durSec, vel, patch) {
  const p = normalizeSynthPatch(patch);
  const start = Math.max(num(startTime, 0), ctx.currentTime || 0);
  const v = clamp(num(vel, 0.8) > 1 ? num(vel, 0.8) / 127 : num(vel, 0.8), 0, 1);
  const f = 440 * 2 ** ((num(midi, 60) - 69) / 12);
  const nyq = (ctx.sampleRate || 48000) / 2, maxF = Math.min(20000, nyq * 0.92);
  const nodes = [];
  const make = (factory) => { const n = factory(); nodes.push(n); return n; };

  // Amp envelope (with resonance compensation so a screaming filter peak never jumps out of the mix).
  const { attack, decay, sustain, release: rel } = p.ampEnv;
  const peak = AMP_PEAK * v / (1 + p.filter.resonance * 0.04);
  const amp = make(() => ctx.createGain());
  amp.gain.setValueAtTime(0, start);
  amp.gain.linearRampToValueAtTime(peak, start + attack);
  amp.gain.setTargetAtTime(peak * sustain, start + attack, Math.max(0.002, decay / 3));
  let out = amp;

  // Filter + envelope, gently key-tracked and opened by velocity.
  const filter = make(() => ctx.createBiquadFilter());
  filter.type = p.filter.type;
  filter.Q.value = p.filter.type === "bandpass" ? Math.max(0.3, p.filter.resonance) : p.filter.resonance;
  const kt = clamp((f / 261.63) ** 0.3, 0.6, 1.8), velMod = 0.55 + 0.45 * v;
  const fe = p.filterEnv, env = p.filter.envAmount * velMod;
  const fAt = (x) => clamp(x * kt, 20, maxF);
  filter.frequency.setValueAtTime(fAt(p.filter.cutoff), start);
  filter.frequency.linearRampToValueAtTime(fAt(p.filter.cutoff + env), start + fe.attack);
  filter.frequency.setTargetAtTime(fAt(p.filter.cutoff + env * fe.sustain), start + fe.attack, Math.max(0.002, fe.decay / 3));
  filter.connect(amp);

  // LFO (only when it does something). Pitch vibrato fades in over 300 ms, like a player's delayed vibrato.
  const sources = [];
  const lfo = p.lfo;
  let lfoGain = null;
  if (lfo.depth > 0.001 && fn(ctx, "createOscillator")) {
    const o = make(() => ctx.createOscillator()); o.type = "sine"; o.frequency.value = lfo.rate;
    lfoGain = make(() => ctx.createGain());
    o.connect(lfoGain);
    if (lfo.target === "cutoff" && filter.detune) {
      lfoGain.gain.value = lfo.depth * 2400; // cents, depth 1 = +-2 octaves
      lfoGain.connect(filter.detune);
    } else if (lfo.target === "amp") {
      const trem = make(() => ctx.createGain());
      trem.gain.value = 1 - lfo.depth * 0.5;
      lfoGain.gain.value = lfo.depth * 0.5;
      lfoGain.connect(trem.gain);
      amp.connect(trem); out = trem;
    } else if (lfo.target === "pitch") {
      lfoGain.gain.setValueAtTime(0, start);
      lfoGain.gain.linearRampToValueAtTime(lfo.depth * 60, start + 0.3);
    }
    sources.push(o);
  }
  out.connect(dest);

  // Oscillators x unison voices.
  const oscs = ["osc1", "osc2", "osc3"].map((k) => p[k]).filter((o) => o.level > 0.0005);
  const voicesOf = (o) => (o.wave === "sine" ? 1 : p.unison.voices);
  const total = Math.max(1, oscs.reduce((n, o) => n + voicesOf(o), 0));
  const norm = 1 / Math.sqrt(total);
  const canPan = fn(ctx, "createStereoPanner");
  for (const o of oscs) {
    const n = voicesOf(o);
    for (let i = 0; i < n; i++) {
      const pos = n === 1 ? 0 : (i / (n - 1)) * 2 - 1; // -1..1 across the unison stack
      const s = make(() => ctx.createOscillator());
      s.type = o.wave;
      s.frequency.value = f * 2 ** o.octave;
      if (s.detune) s.detune.value = o.detune + pos * p.unison.detune;
      const g = make(() => ctx.createGain()); g.gain.value = o.level * norm;
      s.connect(g);
      if (canPan && n > 1 && p.unison.spread > 0) {
        const pan = make(() => ctx.createStereoPanner()); pan.pan.value = pos * p.unison.spread;
        g.connect(pan).connect(filter);
      } else g.connect(filter);
      if (lfo.target === "pitch" && lfoGain && s.detune) lfoGain.connect(s.detune);
      sources.push(s);
    }
  }
  for (const s of sources) s.start(start);

  let releasedAt = Infinity, cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const n of nodes) { try { n.disconnect(); } catch {} }
  };
  if (sources.length) sources[0].onended = cleanup;
  const releaseNote = (at) => {
    const tr = Math.max(num(at, ctx.currentTime || 0), start, ctx.currentTime || 0);
    if (tr >= releasedAt) return;
    releasedAt = tr;
    const g = amp.gain;
    if (fn(g, "cancelAndHoldAtTime")) g.cancelAndHoldAtTime(tr);
    else { if (fn(g, "cancelScheduledValues")) g.cancelScheduledValues(tr); g.setValueAtTime(g.value, tr); }
    g.setTargetAtTime(0, tr, Math.max(0.002, rel / 4));
    const stopAt = tr + rel * 1.75 + 0.05;
    for (const s of sources) { try { s.stop(stopAt); } catch {} }
    if (!sources.length) cleanup();
  };
  if (num(durSec, 0) > 0) releaseNote(start + Math.max(0.02, durSec));
  return releaseNote;
}
