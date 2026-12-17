// Producer FX Chain Presets, Sentinel-style Partial Presets, Parameter Locks, Musical Randomizer,
// and 60fps Logarithmic Spectrum Analyzer - aligned 100% with studio/dsp.js parameter schemas.

import { FX_DEFAULTS, BUS_DEFAULTS, REVERB_TYPES, normalizeFx, resolveFx, normalizeBus } from "./dsp.js";

// Exact parameter bounds matching dsp.js normalizeFx() / resolveFx()
export const FX_PARAM_BOUNDS = Object.freeze({
  drive:      Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.drive }),
  chorus:     Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.chorus }),
  delay:      Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.delay }),
  reverb:     Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.reverb }),
  sustain:    Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.sustain }),
  tone:       Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.tone }),
  pan:        Object.freeze({ min: -1, max: 1, default: FX_DEFAULTS.pan }),
  eqLow:      Object.freeze({ min: -12, max: 12, default: FX_DEFAULTS.eqLow }),
  eqMid:      Object.freeze({ min: -12, max: 12, default: FX_DEFAULTS.eqMid }),
  eqHigh:     Object.freeze({ min: -12, max: 12, default: FX_DEFAULTS.eqHigh }),
  punch:      Object.freeze({ min: -1, max: 1, default: FX_DEFAULTS.punch }),
  comp:       Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.comp }),
  lofi:       Object.freeze({ min: 0, max: 1, default: FX_DEFAULTS.lofi }),
  width:      Object.freeze({ min: 0, max: 2, default: FX_DEFAULTS.width }),
  reverbType: Object.freeze({ values: Object.freeze([...REVERB_TYPES]), default: FX_DEFAULTS.reverbType }),
});

export const FX_SCOPES = Object.freeze({
  eq_only:    Object.freeze(["eqLow", "eqMid", "eqHigh", "tone"]),
  space_only: Object.freeze(["reverb", "reverbType", "delay", "chorus", "width"]),
  color_only: Object.freeze(["drive", "punch", "comp", "lofi", "sustain"]),
  all:        Object.freeze([
    "eqLow", "eqMid", "eqHigh", "tone",
    "reverb", "reverbType", "delay", "chorus", "width",
    "drive", "punch", "comp", "lofi", "sustain", "pan",
  ]),
});

export const FX_CATEGORIES = Object.freeze([
  "guitar", "drums", "bass", "keys", "lead", "master", "creative",
]);

const TONE_KEYS = ["drive", "chorus", "delay", "reverb", "sustain", "tone"];

function makeChain({ id, name, category, summary, fx, bus = null }) {
  const normalizedFx = Object.freeze(normalizeFx(fx));
  const resolved = resolveFx(normalizedFx);
  const tone = Object.freeze(
    Object.fromEntries(TONE_KEYS.map((k) => [k, resolved[k]])),
  );
  const entry = { id, name, category, summary, fx: normalizedFx, tone };
  if (bus) entry.bus = Object.freeze(normalizeBus(bus));
  return Object.freeze(entry);
}

// 16 producer-grade 1-click FX chain presets calibrated to dsp.js's exact curves, EQ bands, and IRs.
export const FX_CHAINS = Object.freeze([
  makeChain({
    id: "kino_post_punk",
    name: "Kino Post-Punk Chorus",
    category: "guitar",
    summary: "Liquid BBD stereo chorus, crisp upper-mid chime, tight low cut, and cold hall depth",
    fx: {
      drive: 0.14, chorus: 0.72, delay: 0.24, reverb: 0.42, reverbType: "hall",
      tone: 0.66, sustain: 0.56, eqLow: -2.5, eqMid: 2.0, eqHigh: 3.0,
      punch: 0.22, comp: 0.2, lofi: 0, width: 1.38,
    },
  }),
  makeChain({
    id: "radwimps_hall",
    name: "RADWIMPS Concert Hall",
    category: "keys",
    summary: "Sweeping anime OST hall bloom, shimmering top air, singing sustain, and delicate echo",
    fx: {
      drive: 0.06, chorus: 0.16, delay: 0.28, reverb: 0.64, reverbType: "hall",
      tone: 0.62, sustain: 0.72, eqLow: 1.2, eqMid: -0.8, eqHigh: 2.8,
      punch: 0.12, comp: 0.18, lofi: 0, width: 1.42,
    },
  }),
  makeChain({
    id: "lofi_cassette",
    name: "Lo-Fi Cassette Dust",
    category: "creative",
    summary: "Warm cassette saturation, staircase vinyl grit, dark rolled-off highs, and woozy chorus",
    fx: {
      drive: 0.28, chorus: 0.36, delay: 0.18, reverb: 0.26, reverbType: "room",
      tone: 0.3, sustain: 0.52, eqLow: 2.2, eqMid: 1.4, eqHigh: -4.8,
      punch: -0.25, comp: 0.24, lofi: 0.58, width: 0.88,
    },
  }),
  makeChain({
    id: "studio_punch_drums",
    name: "Studio Punch Drums",
    category: "drums",
    summary: "Snappy transient punch, focused low weight, OTT parallel glue, and tight wood room",
    fx: {
      drive: 0.18, chorus: 0, delay: 0, reverb: 0.14, reverbType: "room",
      tone: 0.58, sustain: 0.46, eqLow: 2.8, eqMid: -1.8, eqHigh: 2.4,
      punch: 0.68, comp: 0.42, lofi: 0, width: 1.05,
    },
  }),
  makeChain({
    id: "gated_80s_snare",
    name: "80s Gated Room",
    category: "drums",
    summary: "Classic 80s gated reverb burst with cracking attack punch and thick studio squeeze",
    fx: {
      drive: 0.24, chorus: 0.08, delay: 0.08, reverb: 0.62, reverbType: "gated",
      tone: 0.64, sustain: 0.5, eqLow: 1.5, eqMid: 1.8, eqHigh: 3.4,
      punch: 0.62, comp: 0.48, lofi: 0, width: 1.28,
    },
  }),
  makeChain({
    id: "warm_tube_bass",
    name: "Warm Tube Sub",
    category: "bass",
    summary: "Focused mono-tight low anchor, harmonic tube warmth, clean mid scoop, and steady comp",
    fx: {
      drive: 0.34, chorus: 0, delay: 0, reverb: 0.04, reverbType: "room",
      tone: 0.38, sustain: 0.54, eqLow: 4.2, eqMid: -2.2, eqHigh: -3.0,
      punch: 0.28, comp: 0.5, lofi: 0, width: 0.45,
    },
  }),
  makeChain({
    id: "shoegaze_wash",
    name: "Shoegaze Wash",
    category: "guitar",
    summary: "Swirling wall-of-sound drive, deep chorus modulation, long tape echo, and wide cavern hall",
    fx: {
      drive: 0.56, chorus: 0.68, delay: 0.54, reverb: 0.78, reverbType: "hall",
      tone: 0.46, sustain: 0.78, eqLow: -1.5, eqMid: 1.2, eqHigh: 1.8,
      punch: -0.32, comp: 0.36, lofi: 0.14, width: 1.65,
    },
  }),
  makeChain({
    id: "bedroom_indie_tape",
    name: "Bedroom Indie Tape",
    category: "guitar",
    summary: "Warm 4-track jangle with gentle tape drive, light wobbly chorus, dry room, and subtle dust",
    fx: {
      drive: 0.22, chorus: 0.32, delay: 0.16, reverb: 0.28, reverbType: "room",
      tone: 0.44, sustain: 0.52, eqLow: -1.0, eqMid: 1.6, eqHigh: -1.8,
      punch: 0.08, comp: 0.2, lofi: 0.24, width: 1.12,
    },
  }),
  makeChain({
    id: "clean_studio_polish",
    name: "Clean Studio Polish",
    category: "keys",
    summary: "Transparent studio sheen with sub-mud trim, silky plate space, and gentle leveling",
    fx: {
      drive: 0.04, chorus: 0.08, delay: 0.1, reverb: 0.24, reverbType: "plate",
      tone: 0.58, sustain: 0.54, eqLow: -0.8, eqMid: 0.4, eqHigh: 2.2,
      punch: 0.16, comp: 0.22, lofi: 0, width: 1.15,
    },
  }),
  makeChain({
    id: "telephone_radio",
    name: "Radio Telephone",
    category: "creative",
    summary: "Band-limited AM midrange focus, gritty drive, lo-fi bandwidth rolloff, and narrow mono image",
    fx: {
      drive: 0.44, chorus: 0, delay: 0.12, reverb: 0.14, reverbType: "room",
      tone: 0.24, sustain: 0.42, eqLow: -10.0, eqMid: 7.5, eqHigh: -8.5,
      punch: 0.15, comp: 0.55, lofi: 0.62, width: 0.15,
    },
  }),
  makeChain({
    id: "wide_synth_air",
    name: "Wide Synth Air",
    category: "lead",
    summary: "Supersized stereo width, glassy high air, shimmering chorus, ping-pong echo, and lush plate",
    fx: {
      drive: 0.12, chorus: 0.48, delay: 0.38, reverb: 0.46, reverbType: "plate",
      tone: 0.72, sustain: 0.62, eqLow: -2.0, eqMid: 0.5, eqHigh: 3.8,
      punch: 0.18, comp: 0.28, lofi: 0, width: 1.72,
    },
  }),
  makeChain({
    id: "crunch_rock_amp",
    name: "Crunch Rock Amp",
    category: "guitar",
    summary: "Punchy overdrive bite, forward midrange bark, tight low end, and live studio room",
    fx: {
      drive: 0.66, chorus: 0.06, delay: 0.14, reverb: 0.2, reverbType: "room",
      tone: 0.56, sustain: 0.6, eqLow: -1.8, eqMid: 3.4, eqHigh: 1.6,
      punch: 0.46, comp: 0.34, lofi: 0, width: 1.1,
    },
  }),
  makeChain({
    id: "intimate_felt",
    name: "Intimate Felt Room",
    category: "keys",
    summary: "Close-miked felt warmth, softened attack transients, darkened treble, and cozy wood room",
    fx: {
      drive: 0.06, chorus: 0.06, delay: 0.08, reverb: 0.32, reverbType: "room",
      tone: 0.34, sustain: 0.64, eqLow: 1.8, eqMid: -1.0, eqHigh: -3.2,
      punch: -0.34, comp: 0.14, lofi: 0.12, width: 1.08,
    },
  }),
  makeChain({
    id: "dark_club_glue",
    name: "Dark Club Glue",
    category: "master",
    summary: "Nocturnal club punch, deep sub weight, tight compressed glue, and darkened top edge",
    fx: {
      drive: 0.2, chorus: 0, delay: 0.06, reverb: 0.16, reverbType: "room",
      tone: 0.4, sustain: 0.5, eqLow: 3.2, eqMid: -1.4, eqHigh: -2.0,
      punch: 0.38, comp: 0.52, lofi: 0.08, width: 1.18,
    },
    bus: { warmth: 62, space: 20, glue: 78, sidechain: 55 },
  }),
  makeChain({
    id: "vintage_vinyl_bus",
    name: "Vintage Vinyl Master",
    category: "master",
    summary: "Analog tape warmth, rounded highs, cozy bus glue, and subtle vinyl texture",
    fx: {
      drive: 0.22, chorus: 0.08, delay: 0.06, reverb: 0.22, reverbType: "plate",
      tone: 0.38, sustain: 0.52, eqLow: 2.0, eqMid: 0.8, eqHigh: -2.8,
      punch: -0.1, comp: 0.32, lofi: 0.32, width: 0.94,
    },
    bus: { warmth: 74, space: 30, glue: 64, sidechain: 15 },
  }),
  makeChain({
    id: "modern_bright_master",
    name: "Modern Bright Master",
    category: "master",
    summary: "Radio-ready clarity, crisp air shelf, tight punch, wide stereo polish, and clean glue",
    fx: {
      drive: 0.08, chorus: 0, delay: 0, reverb: 0.14, reverbType: "plate",
      tone: 0.66, sustain: 0.5, eqLow: 1.4, eqMid: -0.6, eqHigh: 2.8,
      punch: 0.34, comp: 0.38, lofi: 0, width: 1.26,
    },
    bus: { warmth: 26, space: 24, glue: 62, sidechain: 25 },
  }),
]);

export const FX_CHAIN_MAP = Object.freeze(
  Object.fromEntries(FX_CHAINS.map((c) => [c.id, c])),
);

export function getFxChain(chainId) {
  if (!chainId) return null;
  if (typeof chainId === "object" && chainId.fx) return chainId;
  return FX_CHAIN_MAP[String(chainId).trim()] || null;
}

export function listFxChains(category = null) {
  if (!category || String(category).trim().toLowerCase() === "all") {
    return [...FX_CHAINS];
  }
  const cat = String(category).trim().toLowerCase();
  return FX_CHAINS.filter((c) => c.category === cat);
}

// ---------------------------------------------------------------- Parameter Locks
function collectLockSet(locksA, locksB) {
  const locked = new Set();
  const addFrom = (src) => {
    if (!src) return;
    if (src instanceof Set || Array.isArray(src)) {
      for (const k of src) if (typeof k === "string" && k) locked.add(k);
    } else if (typeof src === "object") {
      for (const [k, v] of Object.entries(src)) if (v) locked.add(k);
    }
  };
  addFrom(locksA);
  addFrom(locksB);
  return locked;
}

export function isParamLocked(layer, paramKey, extraLocks = null) {
  return collectLockSet(layer?.paramLocks, extraLocks).has(paramKey);
}

export function toggleParamLock(layer, paramKey, forceState = null) {
  const nextLocks = { ...(layer?.paramLocks && typeof layer.paramLocks === "object" ? layer.paramLocks : {}) };
  const locked = forceState === null ? !nextLocks[paramKey] : Boolean(forceState);
  if (locked) nextLocks[paramKey] = true;
  else delete nextLocks[paramKey];
  return { ...layer, paramLocks: nextLocks };
}

// ---------------------------------------------------------------- Partial Preset Application
export function applyFxChain(layer, chainId, opts = {}) {
  const chain = getFxChain(chainId);
  if (!chain) {
    throw new Error(`Unknown FX chain: ${String(chainId)}`);
  }
  const scopeName = String(opts.scope || "all").trim().toLowerCase();
  const scopeKeys = FX_SCOPES[scopeName];
  if (!scopeKeys) {
    throw new Error(`Unknown FX scope: ${scopeName} (expected all | eq_only | space_only | color_only)`);
  }

  const locked = collectLockSet(layer?.paramLocks, opts.paramLocks);
  const current = resolveFx(layer?.fx);
  const target = resolveFx(chain.fx);
  const merged = { ...current };

  for (const key of scopeKeys) {
    if (locked.has(key)) continue;
    // Preserve user stereo pan unless the chain applies a non-zero pan or resetPan is explicitly requested
    if (key === "pan" && target.pan === 0 && !opts.resetPan) continue;
    merged[key] = target[key];
  }

  const nextFx = normalizeFx(merged);
  if (opts.mutate && layer && typeof layer === "object") {
    layer.fx = nextFx;
    return layer;
  }
  return { ...(layer && typeof layer === "object" ? layer : {}), fx: nextFx };
}

// ---------------------------------------------------------------- Sentinel-style Musical Randomizer
function hashSeed(seed) {
  if (typeof seed === "number" && Number.isFinite(seed)) return (seed * 2654435761) >>> 0;
  const s = String(seed ?? Date.now());
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeMulberry32(seed) {
  let state = hashSeed(seed) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Safe musical ranges (keeps audio warm, spacious, and punchy without harsh clipping or mud)
const SAFE_RANDOM_RANGES = Object.freeze({
  drive:   [0.0, 0.42, 2],
  chorus:  [0.0, 0.55, 2],
  delay:   [0.0, 0.40, 2],
  reverb:  [0.06, 0.55, 2],
  tone:    [0.32, 0.76, 2],
  sustain: [0.38, 0.72, 2],
  eqLow:   [-3.5, 3.5, 1],
  eqMid:   [-3.0, 3.0, 1],
  eqHigh:  [-3.0, 3.5, 1],
  punch:   [-0.35, 0.50, 2],
  comp:    [0.0, 0.45, 2],
  lofi:    [0.0, 0.35, 2],
  width:   [0.75, 1.45, 2],
  pan:     [-0.45, 0.45, 2],
});

const roundStep = (val, decimals) => {
  const m = 10 ** decimals;
  return Math.round(val * m) / m;
};

export function randomizeLockedFx(layer, seed = Date.now(), opts = {}) {
  const scopeName = String(opts.scope || "all").trim().toLowerCase();
  const scopeKeys = FX_SCOPES[scopeName];
  if (!scopeKeys) {
    throw new Error(`Unknown FX scope: ${scopeName}`);
  }
  const rand = makeMulberry32(seed);
  const locked = collectLockSet(layer?.paramLocks, opts.paramLocks);
  const next = resolveFx(layer?.fx);

  for (const key of scopeKeys) {
    if (locked.has(key)) continue;
    if (key === "pan" && !opts.includePan) continue;
    if (key === "reverbType") {
      const r = rand();
      next.reverbType = r < 0.35 ? "hall" : r < 0.65 ? "room" : r < 0.88 ? "plate" : "gated";
      continue;
    }
    const spec = SAFE_RANDOM_RANGES[key];
    if (!spec) continue;
    const [lo, hi, dec] = spec;
    // Keep lofi and chorus clean roughly half the time so randomized patches stay balanced
    if ((key === "lofi" || key === "chorus") && rand() < 0.45) {
      next[key] = 0;
      continue;
    }
    const v = lo + rand() * (hi - lo);
    next[key] = key.startsWith("eq") ? Math.round(v * 2) / 2 : roundStep(v, dec);
  }

  const nextFx = normalizeFx(next);
  if (opts.mutate && layer && typeof layer === "object") {
    layer.fx = nextFx;
    return layer;
  }
  return { ...(layer && typeof layer === "object" ? layer : {}), fx: nextFx };
}

// ---------------------------------------------------------------- Compact AI Producer Catalog
export function fxChainsCatalogForPrompt() {
  const byCategory = new Map();
  for (const cat of FX_CATEGORIES) byCategory.set(cat, []);
  for (const c of FX_CHAINS) {
    if (!byCategory.has(c.category)) byCategory.set(c.category, []);
    byCategory.get(c.category).push(`${c.id} (${c.name})`);
  }
  const lines = [
    "FX Chains (apply by id; partial scopes: all|eq_only|space_only|color_only; respects paramLocks):",
  ];
  for (const [cat, items] of byCategory.entries()) {
    if (!items.length) continue;
    lines.push(`- ${cat}: ${items.join(", ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- 60fps Logarithmic Spectrum Analyzer
const MIN_HZ = 20;
const MAX_HZ = 20000;

function readThemePalette(canvas) {
  let ink = "#161C22";
  let accent = "#1E755E";
  let peak = "#F5A524";
  let track = "rgba(22, 28, 34, 0.08)";
  let dark = false;

  if (typeof getComputedStyle === "function" && canvas && typeof canvas.ownerDocument === "object") {
    try {
      const style = getComputedStyle(canvas);
      const getVar = (name, fallback) => {
        const v = style.getPropertyValue(name)?.trim();
        return v || fallback;
      };
      const rootTheme = canvas.ownerDocument?.documentElement?.getAttribute?.("data-theme");
      dark = rootTheme === "dark" || style.colorScheme === "dark";
      ink = getVar("--ink", dark ? "#EEF2F5" : "#161C22");
      accent = getVar("--layer-1", dark ? "#3FAE8C" : "#1E755E");
      peak = getVar("--amber", dark ? "#F2AE3D" : "#F5A524");
      track = getVar("--line-soft", dark ? "#1D242C" : "#ECEAE5");
    } catch {
      // Headless or detached canvas: keep clean defaults
    }
  }
  return { ink, accent, peak, track, dark };
}

function buildLogBandBins(barCount, binCount, sampleRate) {
  const nyquist = sampleRate * 0.5;
  const maxFreq = Math.min(MAX_HZ, nyquist);
  const ratio = maxFreq / MIN_HZ;
  const bands = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    const fLo = MIN_HZ * (ratio ** (i / barCount));
    const fHi = MIN_HZ * (ratio ** ((i + 1) / barCount));
    let bLo = Math.floor((fLo / nyquist) * binCount);
    let bHi = Math.ceil((fHi / nyquist) * binCount);
    bLo = Math.max(0, Math.min(binCount - 1, bLo));
    bHi = Math.max(bLo + 1, Math.min(binCount, bHi));
    bands[i] = [bLo, bHi];
  }
  return bands;
}

export function createSpectrumAnalyzer(analyserNode, canvas, opts = {}) {
  const bars = Math.max(8, Math.min(128, Math.round(Number(opts.bars) || 40)));
  const attack = Math.max(0.05, Math.min(1, Number(opts.attack ?? 0.55)));
  const release = Math.max(0.02, Math.min(1, Number(opts.release ?? 0.18)));
  const peakHoldFrames = Math.max(1, Math.round(Number(opts.peakHoldFrames ?? 18)));
  const peakFall = Math.max(0.002, Math.min(0.1, Number(opts.peakFall ?? 0.012)));

  const ctx2d = canvas?.getContext?.("2d") || null;
  const binCount = Math.max(16, Number(analyserNode?.frequencyBinCount) || 512);
  const sampleRate = Math.max(8000, Number(analyserNode?.context?.sampleRate || opts.sampleRate) || 44100);
  const freqData = new Uint8Array(binCount);
  const bands = buildLogBandBins(bars, binCount, sampleRate);
  const smooth = new Float32Array(bars);
  const peaks = new Float32Array(bars);
  const hold = new Uint16Array(bars);

  let rafId = null;
  let running = false;
  let destroyed = false;
  let width = 300;
  let height = 80;
  let dpr = 1;
  let palette = readThemePalette(canvas);
  let frameCounter = 0;

  function resize() {
    if (!canvas || destroyed) return { width, height };
    dpr = (typeof globalThis.devicePixelRatio === "number" && globalThis.devicePixelRatio > 0)
      ? Math.min(2, globalThis.devicePixelRatio)
      : 1;
    const cssW = Math.max(1, Math.round(canvas.clientWidth || canvas.width || 300));
    const cssH = Math.max(1, Math.round(canvas.clientHeight || canvas.height || 80));
    width = cssW;
    height = cssH;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    palette = readThemePalette(canvas);
    return { width, height };
  }

  function sampleLevels() {
    if (analyserNode && typeof analyserNode.getByteFrequencyData === "function") {
      analyserNode.getByteFrequencyData(freqData);
    } else {
      freqData.fill(0);
    }
    for (let i = 0; i < bars; i++) {
      const [bLo, bHi] = bands[i];
      let sum = 0;
      let peakBin = 0;
      for (let b = bLo; b < bHi; b++) {
        const v = freqData[b];
        sum += v;
        if (v > peakBin) peakBin = v;
      }
      const avg = sum / Math.max(1, bHi - bLo);
      // Blend bin peak + band average for musical low/high balance
      const norm = Math.min(1, ((peakBin * 0.65 + avg * 0.35) / 255) ** 1.08);
      const prev = smooth[i];
      smooth[i] = norm > prev ? prev + (norm - prev) * attack : prev + (norm - prev) * release;
      if (smooth[i] >= peaks[i]) {
        peaks[i] = smooth[i];
        hold[i] = peakHoldFrames;
      } else if (hold[i] > 0) {
        hold[i]--;
      } else {
        peaks[i] = Math.max(smooth[i], peaks[i] - peakFall);
      }
    }
  }

  function renderFrame() {
    if (destroyed) return;
    sampleLevels();
    if (!ctx2d) return;

    // Refresh theme palette periodically so light/dark toggles apply instantaneously
    if ((frameCounter++ % 30) === 0) palette = readThemePalette(canvas);

    ctx2d.save();
    ctx2d.setTransform?.(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, width, height);

    const padX = 2;
    const padY = 3;
    const innerW = Math.max(1, width - padX * 2);
    const innerH = Math.max(1, height - padY * 2);
    const step = innerW / bars;
    const gap = Math.max(1, Math.min(3, step * 0.24));
    const barW = Math.max(1.5, step - gap);
    const baseY = height - padY;

    // Subtle baseline track
    ctx2d.fillStyle = palette.track;
    ctx2d.fillRect(padX, baseY - 1, innerW, 1);

    // Smooth vertical gradient from accent to peak highlight (zero text clutter)
    let fillStyle = palette.accent;
    if (typeof ctx2d.createLinearGradient === "function") {
      const grad = ctx2d.createLinearGradient(0, padY, 0, baseY);
      grad.addColorStop(0, palette.peak);
      grad.addColorStop(0.35, palette.accent);
      grad.addColorStop(1, palette.accent);
      fillStyle = grad;
    }

    ctx2d.fillStyle = fillStyle;
    const radius = Math.min(2, barW * 0.4);
    for (let i = 0; i < bars; i++) {
      const h = Math.max(1.5, smooth[i] * innerH);
      const x = padX + i * step + gap * 0.5;
      const y = baseY - h;
      if (typeof ctx2d.roundRect === "function") {
        ctx2d.beginPath();
        ctx2d.roundRect(x, y, barW, h, [radius, radius, 0, 0]);
        ctx2d.fill();
      } else {
        ctx2d.fillRect(x, y, barW, h);
      }
    }

    // Continuous peak-hold polyline hovering over bars
    ctx2d.beginPath();
    ctx2d.strokeStyle = palette.peak;
    ctx2d.lineWidth = 1.25;
    ctx2d.globalAlpha = palette.dark ? 0.85 : 0.78;
    for (let i = 0; i < bars; i++) {
      const cx = padX + i * step + step * 0.5;
      const py = baseY - Math.max(2, peaks[i] * innerH) - 1;
      if (i === 0) ctx2d.moveTo(cx, py);
      else ctx2d.lineTo(cx, py);
    }
    ctx2d.stroke();
    ctx2d.restore();
  }

  function tick() {
    if (!running || destroyed) return;
    renderFrame();
    if (typeof globalThis.requestAnimationFrame === "function") {
      rafId = globalThis.requestAnimationFrame(tick);
    }
  }

  function start() {
    if (destroyed || running) return;
    running = true;
    resize();
    if (typeof globalThis.requestAnimationFrame === "function") {
      rafId = globalThis.requestAnimationFrame(tick);
    } else {
      renderFrame();
    }
  }

  function stop() {
    running = false;
    if (rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function destroy() {
    stop();
    destroyed = true;
    smooth.fill(0);
    peaks.fill(0);
    hold.fill(0);
    if (ctx2d && canvas) {
      try { ctx2d.clearRect(0, 0, width, height); } catch {}
    }
  }

  resize();
  return { start, stop, resize, destroy, renderFrame };
}

// Re-export bus defaults so UI panels using fx_chains can read canonical bus bounds cleanly
export { BUS_DEFAULTS };
