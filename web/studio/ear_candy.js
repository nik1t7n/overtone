// Procedural Ear-Candy & Foley Engine + Sample Crate Transient Slicer.
// Zero-dependency ES module: pure code-rendered transitions, impacts, and seamless ambience beds
// with deterministic seeded takes, plus a pure-JS spectral-flux transient slicer for audio drops.

const TWO_PI = Math.PI * 2;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const fin = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const midiToFreq = (m) => 440 * 2 ** ((m - 69) / 12);

// ---------------------------------------------------------------- catalog (18 designs across 3 groups)
export const EAR_CANDY_GROUPS = Object.freeze(["transitions", "impacts", "ambience"]);

export const EAR_CANDY_CATALOG = Object.freeze([
  // Transitions (6)
  Object.freeze({ id: "noise_riser", name: "Noise Riser", group: "transitions", defaultDur: 2.0, seamless: false, summary: "Filtered pink-to-white resonant sweep rising to apex" }),
  Object.freeze({ id: "tonal_swell", name: "Tonal Swell", group: "transitions", defaultDur: 2.4, seamless: false, summary: "Key-tuned detuned harmonic bloom opening into apex" }),
  Object.freeze({ id: "reverse_cymbal", name: "Reverse Cymbal", group: "transitions", defaultDur: 1.8, seamless: false, summary: "Metallic modal wash reversed into a crisp intake" }),
  Object.freeze({ id: "reverse_piano_swell", name: "Reverse Piano Swell", group: "transitions", defaultDur: 2.2, seamless: false, summary: "Key-tuned stiff-string piano chord sucked backwards" }),
  Object.freeze({ id: "sub_drop", name: "Sub Drop", group: "transitions", defaultDur: 1.6, seamless: false, summary: "Punchy mono 808 pitch-drop diving into deep sub" }),
  Object.freeze({ id: "tape_stop", name: "Tape Stop", group: "transitions", defaultDur: 1.2, seamless: false, summary: "Analog motor brake decelerating pitch and brightness to zero" }),

  // Impacts (6)
  Object.freeze({ id: "cinematic_boom", name: "Cinematic Boom", group: "impacts", defaultDur: 2.4, seamless: false, summary: "Deep sub thump with wide diffused hall bloom" }),
  Object.freeze({ id: "metallic_hit", name: "Metallic Hit", group: "impacts", defaultDur: 1.4, seamless: false, summary: "Inharmonic modal steel strike with stereo shimmer" }),
  Object.freeze({ id: "wood_knock", name: "Wood Knock", group: "impacts", defaultDur: 0.45, seamless: false, summary: "Dry resonant hollow woodblock impulse" }),
  Object.freeze({ id: "shutter_click", name: "Shutter Click", group: "impacts", defaultDur: 0.25, seamless: false, summary: "Two-stage mechanical camera curtain click" }),
  Object.freeze({ id: "vinyl_pop", name: "Vinyl Pop", group: "impacts", defaultDur: 0.35, seamless: false, summary: "Lo-fi stylus needle drop with warm micro-hiss" }),
  Object.freeze({ id: "breath_swell", name: "Breath Swell", group: "impacts", defaultDur: 1.1, seamless: false, summary: "Formant-shaped airy vocal inhale into downbeat" }),

  // Ambience (6, all seamless loops)
  Object.freeze({ id: "vinyl_crackle", name: "Vinyl Crackle", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Warm turntable floor with Poisson dust ticks and soft hum" }),
  Object.freeze({ id: "rain_window", name: "Rain on Window", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Muted windowpane rain wash with stereo water droplets" }),
  Object.freeze({ id: "tape_hiss", name: "Tape Hiss", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Smooth analog cassette bias hiss with gentle flutter" }),
  Object.freeze({ id: "warm_room", name: "Warm Room", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Cozy studio room tone with soft low-mid modes" }),
  Object.freeze({ id: "city_night", name: "City Night", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Distant nocturnal traffic rumble and high-altitude breeze" }),
  Object.freeze({ id: "campfire_soft", name: "Soft Campfire", group: "ambience", defaultDur: 4.0, seamless: true, summary: "Warm ember rumble with crisp stereo wood crackles" }),
]);

export const EAR_CANDY_MAP = Object.freeze(Object.fromEntries(EAR_CANDY_CATALOG.map((d) => [d.id, d])));

// ---------------------------------------------------------------- deterministic PRNG & noise
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeRng(seedInput, salt = "") {
  const base = typeof seedInput === "number" && Number.isFinite(seedInput)
    ? (Math.floor(seedInput * 2654435761) >>> 0)
    : hashString(String(seedInput ?? "1"));
  let state = (base ^ hashString(salt) ^ 0x9e3779b9) >>> 0;
  if (state === 0) state = 0x6d2b79f5;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const signed = () => next() * 2 - 1;
  const range = (lo, hi) => lo + next() * (hi - lo);
  const gauss = () => {
    const u1 = Math.max(1e-7, next());
    const u2 = next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(TWO_PI * u2);
  };
  return { next, signed, range, gauss };
}

// Paul Kellet 7-pole pink noise filter
function makePinkNoise(rng) {
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  return () => {
    const w = rng.signed();
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const out = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
    return out;
  };
}

function makeBrownNoise(rng, leak = 0.992) {
  let last = 0;
  return () => {
    last = leak * last + rng.signed() * 0.06;
    return clamp(last * 3.5, -1, 1);
  };
}

// ---------------------------------------------------------------- TPT State Variable Filter
// Andrew Simper's Topology-Preserving Transform SVF: unconditionally stable under fast sweeps and high Q.
function makeSvf(sr) {
  let ic1 = 0;
  let ic2 = 0;
  return {
    reset() { ic1 = 0; ic2 = 0; },
    process(x, cutoffHz, q = 0.707) {
      const fc = clamp(cutoffHz, 18, sr * 0.44);
      const g = Math.tan(Math.PI * fc / sr);
      const k = 1 / clamp(q, 0.25, 24);
      const a1 = 1 / (1 + g * (g + k));
      const a2 = g * a1;
      const a3 = g * a2;
      const v3 = x - ic2;
      const v1 = a1 * ic1 + a2 * v3;
      const v2 = ic2 + a2 * ic1 + a3 * v3;
      ic1 = 2 * v1 - ic1;
      ic2 = 2 * v2 - ic2;
      return { lp: v2, bp: v1, hp: x - k * v1 - v2 };
    },
  };
}

// One-pole DC blocker (~16 Hz highpass). When circular=true, pre-rolls the filter state
// using the tail of the buffer so the loop seam (n-1 -> 0) has zero state discontinuity.
function dcBlock(buf, sr, circular = false) {
  const n = buf.length;
  const r = Math.exp(-TWO_PI * 16 / sr);
  let x1 = 0, y1 = 0;
  if (circular && n > 0) {
    let mean = 0;
    for (let i = 0; i < n; i++) mean += buf[i];
    mean /= n;
    for (let i = 0; i < n; i++) buf[i] -= mean;
    const pre = Math.min(n, Math.round(sr * 0.12));
    for (let i = n - pre; i < n; i++) {
      const x0 = buf[i];
      const y0 = x0 - x1 + r * y1;
      x1 = x0;
      y1 = y0;
    }
  }
  for (let i = 0; i < n; i++) {
    const x0 = buf[i];
    const y0 = x0 - x1 + r * y1;
    x1 = x0;
    y1 = y0;
    buf[i] = y0;
  }
}

// Simple stereo Schroeder-style tap diffuser for cinematic tails and room depth
function applyStereoDiffuse(left, right, sr, wet = 0.35, decaySec = 0.9) {
  const n = left.length;
  const tapMsL = [19.3, 37.1, 61.7, 89.3, 127.9];
  const tapMsR = [23.9, 43.3, 71.9, 103.1, 149.3];
  const tapsL = tapMsL.map((ms) => Math.max(1, Math.round((ms / 1000) * sr)));
  const tapsR = tapMsR.map((ms) => Math.max(1, Math.round((ms / 1000) * sr)));
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const lpL = makeSvf(sr);
  const lpR = makeSvf(sr);

  for (let i = 0; i < n; i++) {
    let accL = 0;
    let accR = 0;
    for (let k = 0; k < tapsL.length; k++) {
      const dL = tapsL[k];
      const dR = tapsR[k];
      const gL = Math.exp(-(dL / sr) / Math.max(0.08, decaySec)) * (k % 2 === 0 ? 1 : -1) * 0.34;
      const gR = Math.exp(-(dR / sr) / Math.max(0.08, decaySec)) * (k % 2 === 0 ? -1 : 1) * 0.34;
      if (i >= dL) accL += (left[i - dL] * 0.7 + right[i - dL] * 0.3) * gL;
      if (i >= dR) accR += (right[i - dR] * 0.7 + left[i - dR] * 0.3) * gR;
    }
    const fL = lpL.process(accL, 3800, 0.7).lp;
    const fR = lpR.process(accR, 3600, 0.7).lp;
    outL[i] = left[i] + wet * fL;
    outR[i] = right[i] + wet * fR;
  }
  left.set(outL);
  right.set(outR);
}

// Raised-cosine tail-over-head crossfade so ambience loops seamlessly with zero edge click
function makeSeamlessLoop(rawL, rawR, targetLen, xfadeLen) {
  const left = new Float32Array(targetLen);
  const right = new Float32Array(targetLen);
  const xf = Math.min(xfadeLen, Math.floor(targetLen * 0.35), rawL.length - targetLen);

  for (let i = 0; i < targetLen; i++) {
    left[i] = rawL[i];
    right[i] = rawR[i];
  }
  if (xf > 4) {
    for (let i = 0; i < xf; i++) {
      const t = i / xf;
      // Equal-power sinusoidal crossfade preserves steady RMS energy across the loop seam
      const wHead = Math.sin(t * Math.PI * 0.5);
      const wTail = Math.cos(t * Math.PI * 0.5);
      left[i] = rawL[i] * wHead + rawL[targetLen + i] * wTail;
      right[i] = rawR[i] * wHead + rawR[targetLen + i] * wTail;
    }
  }
  return { left, right };
}

function applyEdgeFades(left, right, sr, fadeInMs = 3, fadeOutMs = 12) {
  const n = left.length;
  const fi = Math.min(Math.floor(n * 0.25), Math.max(1, Math.round((fadeInMs / 1000) * sr)));
  const fo = Math.min(Math.floor(n * 0.25), Math.max(1, Math.round((fadeOutMs / 1000) * sr)));
  for (let i = 0; i < fi; i++) {
    const g = 0.5 - 0.5 * Math.cos(Math.PI * (i / fi));
    left[i] *= g;
    right[i] *= g;
  }
  for (let i = 0; i < fo; i++) {
    const idx = n - 1 - i;
    const g = 0.5 - 0.5 * Math.cos(Math.PI * (i / fo));
    left[idx] *= g;
    right[idx] *= g;
  }
}

function normalizeStereo(left, right, targetPeak = 0.86, hardCeiling = 0.92) {
  let peak = 0;
  for (let i = 0; i < left.length; i++) {
    const al = Math.abs(left[i]);
    const ar = Math.abs(right[i]);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  if (peak < 1e-9) return -120;
  const gain = Math.min(targetPeak / peak, hardCeiling / peak);
  let finalPeak = 0;
  for (let i = 0; i < left.length; i++) {
    let l = left[i] * gain;
    let r = right[i] * gain;
    if (Math.abs(l) > hardCeiling) l = Math.sign(l) * hardCeiling;
    if (Math.abs(r) > hardCeiling) r = Math.sign(r) * hardCeiling;
    left[i] = l;
    right[i] = r;
    const m = Math.max(Math.abs(l), Math.abs(r));
    if (m > finalPeak) finalPeak = m;
  }
  return Math.round(20 * Math.log10(Math.max(finalPeak, 1e-12)) * 100) / 100;
}

// ---------------------------------------------------------------- individual DSP designs
function synthNoiseRiser(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  const apexIdx = Math.max(1, Math.floor(n * opts.apex));
  const beatHz = opts.bpm / 60;

  for (let i = 0; i < n; i++) {
    const tSec = i / sr;
    const u = i <= apexIdx ? i / apexIdx : 1;
    const tail = i > apexIdx ? Math.exp(-((i - apexIdx) / Math.max(1, n - apexIdx)) * 6.5) : 1;
    const rise = u ** 2.2;
    const pulse = 0.82 + 0.18 * Math.sin(TWO_PI * beatHz * 2 * tSec);
    const env = (0.04 + 0.96 * rise) * pulse * tail;

    const cutoff = 180 * Math.pow(62, rise);
    const q = 0.9 + 5.2 * (rise ** 1.4);
    const whiteMix = 0.25 + 0.75 * rise;
    const srcL = pinkL() * (1 - whiteMix * 0.5) + rng.signed() * whiteMix * 0.45;
    const srcR = pinkR() * (1 - whiteMix * 0.5) + rng.signed() * whiteMix * 0.45;

    // Slight stereo cutoff offset creates expansive stereo motion as the riser peaks
    const oL = svfL.process(srcL, cutoff * 0.96, q);
    const oR = svfR.process(srcR, cutoff * 1.04, q);
    left[i] = (oL.bp * 0.72 + oL.lp * 0.28) * env;
    right[i] = (oR.bp * 0.72 + oR.lp * 0.28) * env;
  }
  applyEdgeFades(left, right, sr, 8, 20);
  return { left, right, targetPeak: 0.86 };
}

function synthTonalSwell(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const rootHz = clamp(midiToFreq(opts.keyMidi), 55, 660);
  const ratios = [1, 1.4983, 2.0, 2.2449]; // root, fifth, octave, ninth
  const detunes = [-0.0045, 0.0045, -0.007, 0.007];
  const phasesL = ratios.map(() => rng.next() * TWO_PI);
  const phasesR = ratios.map(() => rng.next() * TWO_PI);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  const apexIdx = Math.max(1, Math.floor(n * opts.apex));

  for (let i = 0; i < n; i++) {
    const tSec = i / sr;
    const u = i <= apexIdx ? i / apexIdx : 1;
    const tail = i > apexIdx ? Math.exp(-((i - apexIdx) / Math.max(1, n - apexIdx)) * 5.0) : 1;
    const rise = u ** 2.0;
    const env = (0.03 + 0.97 * rise) * tail;
    const pitchLift = 1 + 0.012 * (u ** 4) + 0.002 * Math.sin(TWO_PI * 5.2 * tSec);

    let sumL = 0;
    let sumR = 0;
    for (let k = 0; k < ratios.length; k++) {
      const f = rootHz * ratios[k] * pitchLift;
      phasesL[k] += TWO_PI * f * (1 + detunes[k]) / sr;
      phasesR[k] += TWO_PI * f * (1 - detunes[k]) / sr;
      // Blend warm sine + soft sawtooth harmonics
      const sawL = ((phasesL[k] / Math.PI) % 2) - 1;
      const sawR = ((phasesR[k] / Math.PI) % 2) - 1;
      const w = k === 0 ? 0.42 : k === 1 ? 0.28 : 0.16;
      sumL += (Math.sin(phasesL[k]) * 0.6 + sawL * 0.4) * w;
      sumR += (Math.sin(phasesR[k]) * 0.6 + sawR * 0.4) * w;
    }
    const cutoff = 260 + 6200 * (rise ** 1.8);
    left[i] = svfL.process(sumL, cutoff, 1.4 + 2.0 * rise).lp * env;
    right[i] = svfR.process(sumR, cutoff * 1.03, 1.4 + 2.0 * rise).lp * env;
  }
  applyEdgeFades(left, right, sr, 10, 24);
  return { left, right, targetPeak: 0.84 };
}

function synthReverseCymbal(n, sr, opts, rng) {
  const apexIdx = Math.max(2, Math.floor(n * opts.apex));
  const fwdL = new Float32Array(apexIdx);
  const fwdR = new Float32Array(apexIdx);
  const baseHz = 320 + (opts.keyMidi % 12) * 14;
  // Classic inharmonic cymbal modal ratios
  const modes = [1.0, 1.342, 1.618, 2.054, 2.571, 3.112, 3.749, 4.412, 5.218, 6.19, 7.34, 8.81];
  const phL = modes.map(() => rng.next() * TWO_PI);
  const phR = modes.map(() => rng.next() * TWO_PI);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);

  for (let i = 0; i < apexIdx; i++) {
    const t = i / sr;
    const dur = apexIdx / sr;
    const env = Math.exp(-t * (4.2 / Math.max(0.2, dur))) * (1 - Math.exp(-t * 280));
    let mL = 0;
    let mR = 0;
    for (let k = 0; k < modes.length; k++) {
      const f = baseHz * modes[k];
      phL[k] += TWO_PI * f / sr;
      phR[k] += TWO_PI * (f * (1 + 0.0018 * (k % 2 ? 1 : -1))) / sr;
      const decay = Math.exp(-t * (1.2 + k * 0.45));
      mL += Math.sin(phL[k]) * decay * 0.09;
      mR += Math.sin(phR[k]) * decay * 0.09;
    }
    const nL = svfL.process(rng.signed(), 5800 - 2600 * (t / Math.max(0.1, dur)), 0.7).hp;
    const nR = svfR.process(rng.signed(), 6100 - 2600 * (t / Math.max(0.1, dur)), 0.7).hp;
    fwdL[i] = (mL + nL * 0.55) * env;
    fwdR[i] = (mR + nR * 0.55) * env;
  }

  const left = new Float32Array(n);
  const right = new Float32Array(n);
  // Reverse the cymbal wash into apexIdx
  for (let i = 0; i < apexIdx; i++) {
    left[i] = fwdL[apexIdx - 1 - i];
    right[i] = fwdR[apexIdx - 1 - i];
  }
  // Brief shimmery tail after apex
  const tailLen = n - apexIdx;
  for (let i = 0; i < tailLen; i++) {
    const d = Math.exp(-(i / Math.max(1, tailLen)) * 7.5);
    const srcIdx = Math.min(apexIdx - 1, i);
    left[apexIdx + i] = fwdL[srcIdx] * d * 0.35;
    right[apexIdx + i] = fwdR[srcIdx] * d * 0.35;
  }
  applyEdgeFades(left, right, sr, 8, 16);
  return { left, right, targetPeak: 0.85 };
}

function synthReversePianoSwell(n, sr, opts, rng) {
  const apexIdx = Math.max(2, Math.floor(n * opts.apex));
  const fwdL = new Float32Array(apexIdx);
  const fwdR = new Float32Array(apexIdx);
  // Warm lush open chord rooted on keyMidi (root, fifth, octave, tenth)
  const chordMidis = [opts.keyMidi - 12, opts.keyMidi, opts.keyMidi + 7, opts.keyMidi + 12, opts.keyMidi + 15];
  const B = 0.00028; // piano string inharmonicity coefficient
  const notes = chordMidis.map((m, idx) => ({
    f0: clamp(midiToFreq(m), 55, 1600),
    pan: -0.35 + (idx / Math.max(1, chordMidis.length - 1)) * 0.7,
    phase: rng.next() * TWO_PI,
  }));

  for (let i = 0; i < apexIdx; i++) {
    const t = i / sr;
    const attack = 1 - Math.exp(-t * 320);
    let sL = 0;
    let sR = 0;
    for (let c = 0; c < notes.length; c++) {
      const { f0, pan, phase } = notes[c];
      let val = 0;
      for (let h = 1; h <= 6; h++) {
        const fh = f0 * h * Math.sqrt(1 + B * h * h);
        if (fh > sr * 0.42) break;
        const amp = (1 / (h ** 1.25)) * Math.exp(-t * (1.1 + h * 0.85));
        val += Math.sin(TWO_PI * fh * t + phase * h) * amp;
      }
      val *= attack * 0.24;
      sL += val * (0.5 - pan * 0.45);
      sR += val * (0.5 + pan * 0.45);
    }
    fwdL[i] = sL;
    fwdR[i] = sR;
  }

  applyStereoDiffuse(fwdL, fwdR, sr, 0.32, 0.85);

  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < apexIdx; i++) {
    left[i] = fwdL[apexIdx - 1 - i];
    right[i] = fwdR[apexIdx - 1 - i];
  }
  const tailLen = n - apexIdx;
  for (let i = 0; i < tailLen; i++) {
    const d = Math.exp(-(i / Math.max(1, tailLen)) * 6.0);
    left[apexIdx + i] = fwdL[Math.min(apexIdx - 1, i)] * d * 0.4;
    right[apexIdx + i] = fwdR[Math.min(apexIdx - 1, i)] * d * 0.4;
  }
  applyEdgeFades(left, right, sr, 10, 20);
  return { left, right, targetPeak: 0.85 };
}

function synthSubDrop(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const keyHz = midiToFreq(opts.keyMidi);
  // Fold keyHz into punchy start range (88..150 Hz) and drop to deep ~30 Hz
  let startHz = keyHz;
  while (startHz > 155) startHz *= 0.5;
  while (startHz < 82) startHz *= 2;
  const endHz = 29;
  let phase = 0;
  let phase2 = 0;
  const svf = makeSvf(sr);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const u = i / n;
    const f = endHz + (startHz - endHz) * Math.exp(-t * 3.4);
    phase += TWO_PI * f / sr;
    phase2 += TWO_PI * (f * 2) / sr;
    const attack = 1 - Math.exp(-t * 420);
    const decay = Math.exp(-u * 3.1) * (1 - u ** 5);
    const click = svf.process(rng.signed(), 1100, 1.2).bp * Math.exp(-t * 160) * 0.35;
    const sub = Math.tanh((Math.sin(phase) * 1.15 + Math.sin(phase2) * 0.22) * 1.25);
    const mono = (sub * attack * decay) + click;
    // Keep sub solid mono, tiny stereo width only on click
    left[i] = mono + click * 0.08;
    right[i] = mono - click * 0.08;
  }
  applyEdgeFades(left, right, sr, 1.5, 25);
  return { left, right, targetPeak: 0.88 };
}

function synthTapeStop(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const rootHz = clamp(midiToFreq(opts.keyMidi), 110, 520);
  const chord = [1, 1.25, 1.5, 2.0];
  const phL = chord.map(() => rng.next() * TWO_PI);
  const phR = chord.map(() => rng.next() * TWO_PI);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  const apexIdx = Math.max(2, Math.floor(n * opts.apex));
  let thumpPhase = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const u = clamp(i / apexIdx, 0, 1);
    // Smooth motor deceleration speed curve 1 -> 0 with gentle tape flutter
    const flutter = 1 + 0.004 * Math.sin(TWO_PI * 7.3 * t);
    const speed = Math.max(0, (1 - u ** 1.65) * flutter);
    const env = i <= apexIdx ? (1 - Math.exp(-t * 180)) * (0.25 + 0.75 * Math.sqrt(speed)) : 0;

    let sL = 0;
    let sR = 0;
    for (let k = 0; k < chord.length; k++) {
      const f = rootHz * chord[k] * speed;
      phL[k] += TWO_PI * f * (1 - 0.002 * k) / sr;
      phR[k] += TWO_PI * f * (1 + 0.002 * k) / sr;
      sL += (Math.sin(phL[k]) * 0.65 + Math.sin(phL[k] * 2) * 0.25 + Math.sin(phL[k] * 3) * 0.1) * 0.28;
      sR += (Math.sin(phR[k]) * 0.65 + Math.sin(phR[k] * 2) * 0.25 + Math.sin(phR[k] * 3) * 0.1) * 0.28;
    }
    const cutoff = 180 + 5200 * speed;
    let oL = svfL.process(sL + rng.signed() * 0.015 * speed, cutoff, 0.9).lp * env;
    let oR = svfR.process(sR + rng.signed() * 0.015 * speed, cutoff, 0.9).lp * env;

    // Mechanical reel brake thump right at stop point
    if (i >= apexIdx) {
      const bt = (i - apexIdx) / sr;
      thumpPhase += TWO_PI * (78 * Math.exp(-bt * 18)) / sr;
      const thump = Math.sin(thumpPhase) * Math.exp(-bt * 42) * 0.35;
      oL += thump;
      oR += thump;
    }
    left[i] = oL;
    right[i] = oR;
  }
  applyEdgeFades(left, right, sr, 2, 18);
  return { left, right, targetPeak: 0.86 };
}

function synthCinematicBoom(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  let phase = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 31 + 78 * Math.exp(-t * 14);
    phase += TWO_PI * f / sr;
    const attack = 1 - Math.exp(-t * 600);
    const subEnv = attack * Math.exp(-t * 1.9);
    const sub = Math.tanh(Math.sin(phase) * 1.55) * subEnv * 0.82;

    const chestEnv = attack * Math.exp(-t * 5.2);
    const cutoff = 180 + 1800 * Math.exp(-t * 7.5);
    const nL = svfL.process(pinkL(), cutoff, 1.1).lp * chestEnv * 0.7;
    const nR = svfR.process(pinkR(), cutoff * 1.05, 1.1).lp * chestEnv * 0.7;

    left[i] = sub + nL;
    right[i] = sub + nR;
  }
  applyStereoDiffuse(left, right, sr, 0.45, 1.2);
  applyEdgeFades(left, right, sr, 1.0, 40);
  return { left, right, targetPeak: 0.88 };
}

function synthMetallicHit(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const baseHz = clamp(midiToFreq(opts.keyMidi) * 1.25, 180, 720);
  const ratios = [1.0, 1.47, 2.09, 2.56, 3.18, 3.89, 4.71, 5.63, 6.92];
  const phL = ratios.map(() => rng.next() * TWO_PI);
  const phR = ratios.map(() => rng.next() * TWO_PI);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const attack = 1 - Math.exp(-t * 1200);
    let sL = 0;
    let sR = 0;
    for (let k = 0; k < ratios.length; k++) {
      const f = baseHz * ratios[k];
      if (f > sr * 0.43) continue;
      phL[k] += TWO_PI * f / sr;
      phR[k] += TWO_PI * (f * (1 + (k % 2 ? 0.0032 : -0.0026))) / sr;
      const dec = Math.exp(-t * (2.2 + k * 1.05));
      const amp = (1 / (1 + k * 0.35)) * dec * 0.22;
      // Subtle FM clang on the first 40ms
      const fm = Math.sin(phL[k] * 2.13) * Math.exp(-t * 38) * 1.4;
      sL += Math.sin(phL[k] + fm) * amp;
      sR += Math.sin(phR[k] + fm * 0.9) * amp;
    }
    const strike = Math.exp(-t * 95) * 0.45;
    sL += svfL.process(rng.signed(), 3200, 1.4).bp * strike;
    sR += svfR.process(rng.signed(), 3450, 1.4).bp * strike;
    left[i] = sL * attack;
    right[i] = sR * attack;
  }
  applyStereoDiffuse(left, right, sr, 0.22, 0.55);
  applyEdgeFades(left, right, sr, 0.4, 20);
  return { left, right, targetPeak: 0.86 };
}

function synthWoodKnock(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const f0 = clamp(midiToFreq(opts.keyMidi + 12), 340, 880);
  const modes = [
    { f: f0, g: 1.0, d: 28 },
    { f: f0 * 2.38, g: 0.46, d: 48 },
    { f: f0 * 3.74, g: 0.22, d: 78 },
    { f: f0 * 0.58, g: 0.30, d: 22 }, // cavity thump
  ];
  const svf = makeSvf(sr);
  const pan = rng.range(-0.22, 0.22);
  const gL = Math.cos((pan + 1) * Math.PI * 0.25);
  const gR = Math.sin((pan + 1) * Math.PI * 0.25);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const attack = 1 - Math.exp(-t * 2200);
    let body = 0;
    for (let k = 0; k < modes.length; k++) {
      const m = modes[k];
      body += Math.sin(TWO_PI * m.f * t) * m.g * Math.exp(-t * m.d);
    }
    const tap = svf.process(rng.signed(), f0 * 2.2, 2.5).bp * Math.exp(-t * 260) * 0.65;
    const s = (body * 0.65 + tap) * attack;
    left[i] = s * gL;
    right[i] = s * gR;
  }
  applyStereoDiffuse(left, right, sr, 0.14, 0.22);
  applyEdgeFades(left, right, sr, 0.3, 12);
  return { left, right, targetPeak: 0.86 };
}

function synthShutterClick(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const svf1 = makeSvf(sr);
  const svf2 = makeSvf(sr);
  const secondAt = Math.round(sr * rng.range(0.028, 0.044));

  for (let i = 0; i < n; i++) {
    const t1 = i / sr;
    const e1 = Math.exp(-t1 * 210);
    const spring1 = (Math.sin(TWO_PI * 2280 * t1) * 0.4 + Math.sin(TWO_PI * 4860 * t1) * 0.35 + Math.sin(TWO_PI * 290 * t1) * 0.35) * e1;
    const burst1 = svf1.process(rng.signed(), 5400, 1.8).bp * Math.exp(-t1 * 340) * 0.9;

    let s2 = 0;
    if (i >= secondAt) {
      const t2 = (i - secondAt) / sr;
      const e2 = Math.exp(-t2 * 260);
      const spring2 = (Math.sin(TWO_PI * 2640 * t2) * 0.35 + Math.sin(TWO_PI * 7400 * t2) * 0.3 + Math.sin(TWO_PI * 240 * t2) * 0.4) * e2;
      const burst2 = svf2.process(rng.signed(), 4100, 1.6).bp * Math.exp(-t2 * 390) * 0.8;
      s2 = (spring2 + burst2) * 0.78;
    }
    const total = spring1 + burst1 + s2;
    left[i] = total * 0.96 + burst1 * 0.08;
    right[i] = total * 0.96 - burst1 * 0.08;
  }
  applyEdgeFades(left, right, sr, 0.25, 8);
  return { left, right, targetPeak: 0.85 };
}

function synthVinylPop(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  const popAt = Math.min(Math.floor(n * 0.15), Math.round(sr * 0.012));

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bedEnv = Math.exp(-t * 9.5) * (1 - Math.exp(-t * 200));
    let sL = svfL.process(pinkL(), 2400, 0.7).bp * bedEnv * 0.22;
    let sR = svfR.process(pinkR(), 2600, 0.7).bp * bedEnv * 0.22;

    // Warm stylus thump + sharp asymmetric dust pop
    if (i >= popAt) {
      const tp = (i - popAt) / sr;
      const thump = Math.sin(TWO_PI * 135 * tp) * Math.exp(-tp * 95) * 0.55;
      const spike = (Math.exp(-tp * 1400) - 0.5 * Math.exp(-tp * 380)) * 0.95;
      sL += thump + spike * 0.95;
      sR += thump + spike * 0.72;
    }
    left[i] = sL;
    right[i] = sR;
  }
  applyEdgeFades(left, right, sr, 0.5, 14);
  return { left, right, targetPeak: 0.82 };
}

function synthBreathSwell(n, sr, opts, rng) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const f1L = makeSvf(sr), f2L = makeSvf(sr);
  const f1R = makeSvf(sr), f2R = makeSvf(sr);
  const apexIdx = Math.max(2, Math.floor(n * opts.apex));

  for (let i = 0; i < n; i++) {
    const u = i <= apexIdx ? i / apexIdx : 1 - (i - apexIdx) / Math.max(1, n - apexIdx);
    const env = Math.sin(clamp(u, 0, 1) * Math.PI * 0.5) ** 1.8;
    const form1 = 620 + 340 * u;
    const form2 = 1750 + 680 * u;
    const pL = pinkL() + rng.signed() * 0.14;
    const pR = pinkR() + rng.signed() * 0.14;

    const vL = f1L.process(pL, form1, 3.2).bp * 0.7 + f2L.process(pL, form2, 4.0).bp * 0.5;
    const vR = f1R.process(pR, form1 * 1.03, 3.2).bp * 0.7 + f2R.process(pR, form2 * 0.97, 4.0).bp * 0.5;
    left[i] = vL * env;
    right[i] = vR * env;
  }
  applyEdgeFades(left, right, sr, 10, 18);
  return { left, right, targetPeak: 0.78 };
}

// ---------------------------------------------------------------- seamless ambience beds
function synthVinylCrackle(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.2), Math.round(sr * 0.45));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);
  const popRate = 18 / sr; // ~18 fine crackles/sec
  let popDecayL = 0, popDecayR = 0;

  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const wow = 1 + 0.08 * Math.sin(TWO_PI * 0.55 * t);
    const hum = Math.sin(TWO_PI * 55 * t) * 0.025;
    const floorL = svfL.process(pinkL(), 1900 * wow, 0.75).lp * 0.24;
    const floorR = svfR.process(pinkR(), 2050 * wow, 0.75).lp * 0.24;

    popDecayL *= 0.91;
    popDecayR *= 0.91;
    if (rng.next() < popRate) {
      const amp = (0.18 + 0.75 * (rng.next() ** 2.4)) * (rng.next() < 0.5 ? 1 : -1);
      const pan = rng.range(-0.65, 0.65);
      popDecayL += amp * (0.5 - pan * 0.45);
      popDecayR += amp * (0.5 + pan * 0.45);
    }
    rawL[i] = floorL + hum + popDecayL;
    rawR[i] = floorR + hum + popDecayR;
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.58 };
}

function synthRainWindow(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.22), Math.round(sr * 0.5));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const brownL = makeBrownNoise(rng);
  const brownR = makeBrownNoise(rng);
  const svfL = makeSvf(sr);
  const svfR = makeSvf(sr);

  // Continuous muted windowpane rain wash
  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const gust = 0.88 + 0.12 * Math.sin(TWO_PI * 0.28 * t + 0.7);
    const wL = svfL.process(pinkL() * 0.7 + brownL() * 0.5, 2200 * gust, 0.65);
    const wR = svfR.process(pinkR() * 0.7 + brownR() * 0.5, 2350 * gust, 0.65);
    rawL[i] = (wL.lp * 0.65 + wL.bp * 0.35) * 0.45;
    rawR[i] = (wR.lp * 0.65 + wR.bp * 0.35) * 0.45;
  }

  // Poisson-distributed resonant droplet impacts across stereo field
  const dropCount = Math.max(12, Math.round((total / sr) * 14));
  for (let d = 0; d < dropCount; d++) {
    const start = Math.floor(rng.next() * (total - 1));
    const freq = rng.range(850, 3100);
    const len = Math.min(total - start, Math.round(sr * rng.range(0.012, 0.032)));
    const amp = rng.range(0.08, 0.28);
    const pan = rng.range(-0.85, 0.85);
    const gL = amp * (0.5 - pan * 0.45);
    const gR = amp * (0.5 + pan * 0.45);
    for (let k = 0; k < len; k++) {
      const tk = k / sr;
      // Droplets chirp slightly upward as the air bubble closes
      const f = freq * (1 + 0.14 * (k / len));
      const v = Math.sin(TWO_PI * f * tk) * Math.exp(-tk * 165);
      rawL[start + k] += v * gL;
      rawR[start + k] += v * gR;
    }
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.55 };
}

function synthTapeHiss(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.22), Math.round(sr * 0.5));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const lpL = makeSvf(sr), lpR = makeSvf(sr);
  const hpL = makeSvf(sr), hpR = makeSvf(sr);

  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const flutter = 0.92 + 0.05 * Math.sin(TWO_PI * 1.15 * t) + 0.03 * Math.sin(TWO_PI * 5.7 * t);
    const sL = pinkL() * 0.65 + rng.signed() * 0.25;
    const sR = pinkR() * 0.65 + rng.signed() * 0.25;
    const bandL = hpL.process(lpL.process(sL, 8400 * flutter, 0.65).lp, 320, 0.7).hp;
    const bandR = hpR.process(lpR.process(sR, 8200 * flutter, 0.65).lp, 340, 0.7).hp;
    rawL[i] = bandL * flutter;
    rawR[i] = bandR * flutter;
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.42 };
}

function synthWarmRoom(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.22), Math.round(sr * 0.5));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const brownL = makeBrownNoise(rng, 0.994);
  const brownR = makeBrownNoise(rng, 0.994);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const bodyL = makeSvf(sr), bodyR = makeSvf(sr);
  const modeL = makeSvf(sr), modeR = makeSvf(sr);

  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const breath = 0.92 + 0.08 * Math.sin(TWO_PI * 0.22 * t);
    const srcL = brownL() * 0.72 + pinkL() * 0.28;
    const srcR = brownR() * 0.72 + pinkR() * 0.28;
    const baseL = bodyL.process(srcL, 950, 0.7).lp;
    const baseR = bodyR.process(srcR, 980, 0.7).lp;
    const resL = modeL.process(srcL, 168, 3.4).bp * 0.25;
    const resR = modeR.process(srcR, 184, 3.4).bp * 0.25;
    rawL[i] = (baseL + resL) * breath;
    rawR[i] = (baseR + resR) * breath;
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.46 };
}

function synthCityNight(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.22), Math.round(sr * 0.5));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const brownL = makeBrownNoise(rng, 0.995);
  const brownR = makeBrownNoise(rng, 0.995);
  const pinkL = makePinkNoise(rng);
  const pinkR = makePinkNoise(rng);
  const lowL = makeSvf(sr), lowR = makeSvf(sr);
  const windL = makeSvf(sr), windR = makeSvf(sr);

  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const trafficSwell = 0.78 + 0.22 * Math.sin(TWO_PI * 0.19 * t + 1.1);
    const windFreq = 780 + 260 * Math.sin(TWO_PI * 0.31 * t);
    const rL = lowL.process(brownL(), 210, 0.75).lp * trafficSwell * 0.85;
    const rR = lowR.process(brownR(), 225, 0.75).lp * trafficSwell * 0.85;
    const wL = windL.process(pinkL(), windFreq, 2.2).bp * 0.28;
    const wR = windR.process(pinkR(), windFreq * 1.07, 2.2).bp * 0.28;
    const hum = Math.sin(TWO_PI * 98 * t) * 0.015 * trafficSwell;
    rawL[i] = rL + wL + hum;
    rawR[i] = rR + wR + hum;
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.52 };
}

function synthCampfireSoft(n, sr, opts, rng) {
  const xfade = Math.min(Math.floor(n * 0.22), Math.round(sr * 0.5));
  const total = n + xfade;
  const rawL = new Float32Array(total);
  const rawR = new Float32Array(total);
  const brownL = makeBrownNoise(rng, 0.993);
  const brownR = makeBrownNoise(rng, 0.993);
  const lowL = makeSvf(sr), lowR = makeSvf(sr);

  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const flicker = 0.76 + 0.14 * Math.sin(TWO_PI * 1.8 * t) + 0.10 * Math.sin(TWO_PI * 4.3 * t + 0.9);
    rawL[i] = lowL.process(brownL(), 260 * flicker, 0.8).lp * 0.55;
    rawR[i] = lowR.process(brownR(), 280 * flicker, 0.8).lp * 0.55;
  }

  // Crisp wood crackles and pops distributed in stereo
  const crackleCount = Math.max(16, Math.round((total / sr) * 20));
  for (let c = 0; c < crackleCount; c++) {
    const start = Math.floor(rng.next() * (total - 1));
    const len = Math.min(total - start, Math.round(sr * rng.range(0.0025, 0.014)));
    const amp = rng.range(0.15, 0.72) ** 1.4;
    const pan = rng.range(-0.85, 0.85);
    const f = rng.range(1600, 5200);
    const gL = amp * (0.5 - pan * 0.45);
    const gR = amp * (0.5 + pan * 0.45);
    for (let k = 0; k < len; k++) {
      const tk = k / sr;
      const v = (rng.signed() * 0.65 + Math.sin(TWO_PI * f * tk) * 0.45) * Math.exp(-tk * 380);
      rawL[start + k] += v * gL;
      rawR[start + k] += v * gR;
    }
  }
  const { left, right } = makeSeamlessLoop(rawL, rawR, n, xfade);
  return { left, right, targetPeak: 0.60 };
}

const SYNTH_DISPATCH = {
  noise_riser: synthNoiseRiser,
  tonal_swell: synthTonalSwell,
  reverse_cymbal: synthReverseCymbal,
  reverse_piano_swell: synthReversePianoSwell,
  sub_drop: synthSubDrop,
  tape_stop: synthTapeStop,
  cinematic_boom: synthCinematicBoom,
  metallic_hit: synthMetallicHit,
  wood_knock: synthWoodKnock,
  shutter_click: synthShutterClick,
  vinyl_pop: synthVinylPop,
  breath_swell: synthBreathSwell,
  vinyl_crackle: synthVinylCrackle,
  rain_window: synthRainWindow,
  tape_hiss: synthTapeHiss,
  warm_room: synthWarmRoom,
  city_night: synthCityNight,
  campfire_soft: synthCampfireSoft,
};

// ---------------------------------------------------------------- public render APIs
export function renderEarCandyPcm(id, opts = {}) {
  const spec = EAR_CANDY_MAP[id];
  if (!spec) throw new Error(`Unknown ear-candy design: ${id}`);

  const sampleRate = clamp(Math.round(fin(opts.sampleRate, 48000)), 8000, 192000);
  const durationSec = clamp(fin(opts.durationSec, spec.defaultDur), 0.08, 30);
  const apex = clamp(fin(opts.apex, 0.88), 0.15, 0.99);
  const keyMidi = clamp(Math.round(fin(opts.keyMidi, 60)), 21, 108);
  const bpm = clamp(fin(opts.bpm, 120), 40, 240);
  const seed = opts.seed ?? 1;

  const n = Math.max(64, Math.round(durationSec * sampleRate));
  const rng = makeRng(seed, id);
  const synth = SYNTH_DISPATCH[id];
  const { left, right, targetPeak } = synth(n, sampleRate, { apex, keyMidi, bpm, durationSec }, rng);

  // Remove any DC offset; circular pre-roll preserves exact loop-seam continuity for seamless beds
  dcBlock(left, sampleRate, spec.seamless);
  dcBlock(right, sampleRate, spec.seamless);

  const peakDb = normalizeStereo(left, right, targetPeak ?? 0.86, 0.92);
  return {
    id: spec.id,
    left,
    right,
    sampleRate,
    durationSec: n / sampleRate,
    peakDb,
    seamless: spec.seamless,
  };
}

export function renderEarCandyAudioBuffer(audioCtx, id, opts = {}) {
  if (!audioCtx || typeof audioCtx.createBuffer !== "function") {
    throw new Error("renderEarCandyAudioBuffer requires a valid Web Audio context");
  }
  const sr = opts.sampleRate ?? audioCtx.sampleRate ?? 48000;
  const pcm = renderEarCandyPcm(id, { ...opts, sampleRate: sr });
  const buf = audioCtx.createBuffer(2, pcm.left.length, pcm.sampleRate);
  buf.getChannelData(0).set(pcm.left);
  buf.getChannelData(1).set(pcm.right);
  return buf;
}

export function earCandyCatalogForPrompt() {
  const lines = ["Ear-Candy Procedural SFX (seedable, zero external files):"];
  for (const group of EAR_CANDY_GROUPS) {
    const items = EAR_CANDY_CATALOG.filter((d) => d.group === group)
      .map((d) => `${d.id}(${d.defaultDur}s${d.seamless ? ",loop" : ""})`);
    lines.push(`- ${group}: ${items.join(", ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- Sample Crate Transient Slicer (TEMPU pattern)
// Pure-JS iterative radix-2 Cooley-Tukey FFT (in-place on re/im Float64Arrays of power-of-2 length)
function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = -TWO_PI / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function toMonoFloat32(input) {
  if (input && typeof input === "object" && !ArrayBuffer.isView(input) && !Array.isArray(input)) {
    if (input.left && input.right) {
      const len = Math.min(input.left.length, input.right.length);
      const mono = new Float32Array(len);
      for (let i = 0; i < len; i++) mono[i] = 0.5 * (input.left[i] + input.right[i]);
      return mono;
    }
  }
  if (input instanceof Float32Array) return input;
  if (ArrayBuffer.isView(input) || Array.isArray(input)) return Float32Array.from(input);
  return new Float32Array(0);
}

export function sliceAudioTransients(samplesF32, sampleRate = 48000, opts = {}) {
  const mono = toMonoFloat32(samplesF32);
  const n = mono.length;
  const sr = clamp(Math.round(fin(sampleRate, 48000)), 8000, 192000);
  if (n < 64) return [];

  // Check overall signal level; skip pure silence
  let globalPeak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(mono[i]);
    if (a > globalPeak) globalPeak = a;
  }
  if (globalPeak < 1e-4) return [];

  const minSliceMs = clamp(fin(opts.minSliceMs, 80), 15, 2000);
  const sensitivity = clamp(fin(opts.sensitivity, 0.5), 0, 1);
  const maxSlices = clamp(Math.round(fin(opts.maxSlices, 16)), 1, 128);

  const frameSize = 512;
  const hopSize = 128;
  const halfBins = frameSize >> 1;

  // Causal zero-padding before sample 0 so a transient at t = 0.0s creates a clean onset peak
  const padLeft = frameSize;
  const padded = new Float32Array(padLeft + n + frameSize);
  padded.set(mono, padLeft);

  const hann = new Float64Array(frameSize);
  for (let i = 0; i < frameSize; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / (frameSize - 1));
  }

  // Frame index f corresponds to window ending near (f * hopSize) in original signal
  const startOffset = padLeft - frameSize + hopSize;
  const numFrames = Math.max(1, Math.floor((n + frameSize - hopSize) / hopSize));
  const odf = new Float64Array(numFrames);
  const frameRms = new Float64Array(numFrames);

  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);
  const prevLogMag = new Float64Array(halfBins + 1);

  // Band weights emphasize crisp low-mid punch and high-frequency attack transients
  const binHz = sr / frameSize;
  const weights = new Float64Array(halfBins + 1);
  for (let k = 1; k <= halfBins; k++) {
    const f = k * binHz;
    weights[k] = f < 250 ? 1.15 : f < 2400 ? 1.0 : 1.35;
  }

  let prevRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const base = startOffset + f * hopSize;
    let sq = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = padded[base + i];
      sq += s * s;
      re[i] = s * hann[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sq / frameSize);
    frameRms[f] = rms;

    fftRadix2(re, im);

    let flux = 0;
    for (let k = 1; k <= halfBins; k++) {
      const mag = Math.hypot(re[k], im[k]);
      const logMag = Math.log1p(12 * mag);
      const diff = logMag - prevLogMag[k];
      if (diff > 0) flux += diff * weights[k];
      prevLogMag[k] = logMag;
    }

    const energyRise = Math.max(0, rms - prevRms);
    prevRms = rms;
    odf[f] = (flux / halfBins) + energyRise * 8.0;
  }

  // Normalize ODF to 0..1
  let maxOdf = 0;
  for (let f = 0; f < numFrames; f++) {
    if (odf[f] > maxOdf) maxOdf = odf[f];
  }
  if (maxOdf < 1e-9) return [];
  for (let f = 0; f < numFrames; f++) odf[f] /= maxOdf;

  // Adaptive local threshold + global floor scaled by sensitivity
  const winHalf = Math.max(3, Math.round((0.08 * sr) / hopSize));
  const mult = 1.95 - sensitivity * 1.15; // sensitivity 0.5 -> ~1.375, higher sens -> lower bar
  const floor = 0.24 - sensitivity * 0.18; // sensitivity 0.5 -> ~0.15
  const minGapFrames = Math.max(1, Math.round(((minSliceMs / 1000) * sr) / hopSize));

  const peaks = [];
  for (let f = 0; f < numFrames; f++) {
    const val = odf[f];
    const leftVal = f > 0 ? odf[f - 1] : 0;
    const rightVal = f + 1 < numFrames ? odf[f + 1] : 0;
    if (val < leftVal || val < rightVal || val <= 0) continue;

    // Local mean around f
    const lo = Math.max(0, f - winHalf);
    const hi = Math.min(numFrames - 1, f + winHalf);
    let sum = 0;
    for (let j = lo; j <= hi; j++) sum += odf[j];
    const localMean = sum / (hi - lo + 1);
    const thresh = Math.max(floor, localMean * mult + floor * 0.35);

    if (val >= thresh) {
      if (peaks.length && f - peaks[peaks.length - 1].frame < minGapFrames) {
        if (val > peaks[peaks.length - 1].strength) {
          peaks[peaks.length - 1] = { frame: f, strength: val };
        }
      } else {
        peaks.push({ frame: f, strength: val });
      }
    }
  }

  if (!peaks.length) return [];

  // Limit to top maxSlices strongest peaks, then sort chronologically
  let chosen = peaks;
  if (chosen.length > maxSlices) {
    chosen = [...chosen].sort((a, b) => b.strength - a.strength).slice(0, maxSlices);
    chosen.sort((a, b) => a.frame - b.frame);
  }

  // Refine each onset frame back to the exact sample where the attack crosses above local noise floor
  const starts = [];
  const minGapSamples = Math.round((minSliceMs / 1000) * sr);
  for (const pk of chosen) {
    const approx = clamp(pk.frame * hopSize, 0, n - 1);
    const searchLo = Math.max(0, approx - frameSize);
    const searchHi = Math.min(n - 1, approx + hopSize);

    let localPeak = 0;
    for (let i = searchLo; i <= searchHi; i++) {
      const a = Math.abs(mono[i]);
      if (a > localPeak) localPeak = a;
    }
    const attackGate = Math.max(localPeak * 0.12, globalPeak * 0.015);
    let exact = approx;
    for (let i = searchLo; i <= searchHi; i++) {
      if (Math.abs(mono[i]) >= attackGate) {
        exact = i;
        break;
      }
    }
    // Snap very small lead-ins (< 2.5 ms from 0) directly to sample 0
    if (exact < Math.round(sr * 0.0025)) exact = 0;

    if (!starts.length || exact - starts[starts.length - 1] >= Math.floor(minGapSamples * 0.75)) {
      starts.push(exact);
    }
  }

  // Build slice metadata (peakDb + spectral centroid brightness 0..1)
  const slices = [];
  for (let idx = 0; idx < starts.length; idx++) {
    const startSample = starts[idx];
    const endSample = idx + 1 < starts.length ? starts[idx + 1] : n;
    if (endSample <= startSample) continue;

    let pk = 0;
    for (let i = startSample; i < endSample; i++) {
      const a = Math.abs(mono[i]);
      if (a > pk) pk = a;
    }
    const peakDb = Math.round(20 * Math.log10(Math.max(pk, 1e-12)) * 100) / 100;

    // Spectral centroid over the attack/body window (up to 512 samples)
    const winLen = Math.min(frameSize, endSample - startSample);
    for (let i = 0; i < frameSize; i++) {
      re[i] = i < winLen ? mono[startSample + i] * hann[i] : 0;
      im[i] = 0;
    }
    fftRadix2(re, im);
    let weightedSum = 0;
    let magSum = 0;
    for (let k = 1; k <= halfBins; k++) {
      const mag = Math.hypot(re[k], im[k]);
      weightedSum += (k * binHz) * mag;
      magSum += mag;
    }
    const centroidHz = magSum > 1e-12 ? weightedSum / magSum : 0;
    const brightness = Math.round(clamp((centroidHz - 180) / 5600, 0, 1) * 1000) / 1000;

    slices.push({
      index: slices.length,
      startSample,
      endSample,
      startSec: Math.round((startSample / sr) * 10000) / 10000,
      endSec: Math.round((endSample / sr) * 10000) / 10000,
      peakDb,
      brightness,
    });
  }

  return slices;
}
