// Browser Tier-0 Deconstruct Lite: 100% local, zero-dependency browser audio analysis and 4-stem splitter.
// Runs without a Python sidecar or GPU via pure-JS DSP (M/S + zero-phase Linkwitz-Riley crossover + transient split),
// and supports an optional pluggable ONNX Runtime Web session (WebGPU/WASM) when supplied by the caller.
// Never uses silent fake fallbacks: every result explicitly reports engine, mode, and label.

export const STEM_NAMES = ["vocals", "drums", "bass", "other"];
export const ENGINE_DSP = "browser-dsp";
export const ENGINE_ONNX = "webgpu-onnx";
export const LABEL_DSP = "Browser Local Lite (DSP)";
export const LABEL_ONNX = "Browser WebGPU (ONNX)";

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
// Krumhansl-Kessler tonal hierarchy profiles (C = index 0).
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const EPS = 1e-12;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function hasWebGpu() {
  return typeof navigator !== "undefined" && Boolean(navigator && navigator.gpu);
}

// ---------------------------------------------------------------------------- Audio input normalization

function toFloat32(src) {
  if (src instanceof Float32Array) return src;
  if (ArrayBuffer.isView(src)) return Float32Array.from(src);
  if (Array.isArray(src)) return Float32Array.from(src);
  throw new TypeError("Expected Float32Array, TypedArray, Array, or AudioBuffer");
}

function extractStereo(audioData, fallbackSampleRate = 44100) {
  if (!audioData) throw new TypeError("Missing audioData");
  if (typeof audioData.getChannelData === "function") {
    const ch = Math.max(1, Number(audioData.numberOfChannels || 1));
    const left = toFloat32(audioData.getChannelData(0));
    const right = ch > 1 ? toFloat32(audioData.getChannelData(1)) : left.slice();
    const sr = Number(audioData.sampleRate || fallbackSampleRate);
    return { left, right, sampleRate: sr };
  }
  if (audioData.left && audioData.right) {
    const left = toFloat32(audioData.left);
    const right = toFloat32(audioData.right);
    const n = Math.min(left.length, right.length);
    return {
      left: left.length === n ? left : left.subarray(0, n),
      right: right.length === n ? right : right.subarray(0, n),
      sampleRate: Number(audioData.sampleRate || fallbackSampleRate),
    };
  }
  if (Array.isArray(audioData) && audioData.length === 2 && (ArrayBuffer.isView(audioData[0]) || Array.isArray(audioData[0]))) {
    const left = toFloat32(audioData[0]);
    const right = toFloat32(audioData[1]);
    const n = Math.min(left.length, right.length);
    return { left: left.subarray(0, n), right: right.subarray(0, n), sampleRate: Number(fallbackSampleRate) };
  }
  const mono = toFloat32(audioData);
  return { left: mono, right: mono.slice(), sampleRate: Number(fallbackSampleRate) };
}

function toMono(samples, sampleRate) {
  if (samples && (samples.left || typeof samples.getChannelData === "function" || (Array.isArray(samples) && samples.length === 2 && (ArrayBuffer.isView(samples[0]) || Array.isArray(samples[0]))))) {
    const { left, right, sampleRate: sr } = extractStereo(samples, sampleRate);
    const out = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++) out[i] = 0.5 * (left[i] + right[i]);
    return { mono: out, sampleRate: sr };
  }
  return { mono: toFloat32(samples), sampleRate: Number(sampleRate || 44100) };
}

// ---------------------------------------------------------------------------- Pure-JS Radix-2 FFT

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curRe = 1.0;
      let curIm = 0.0;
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

function makeHannWindow(n) {
  const w = new Float32Array(n);
  const denom = Math.max(1, n - 1);
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  return w;
}

// ---------------------------------------------------------------------------- Tempo, Key & Sections

function estimateBpm(mono, sampleRate) {
  const n = mono.length;
  const win = sampleRate <= 24000 ? 512 : 1024;
  const hop = win >> 1;
  if (n < win * 4) return { bpm: 120, bpmConfidence: 0 };

  const numFrames = Math.floor((n - win) / hop) + 1;
  const hann = makeHannWindow(win);
  const re = new Float32Array(win);
  const im = new Float32Array(win);
  const half = win >> 1;
  const prevMag = new Float32Array(half);
  const flux = new Float32Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const off = f * hop;
    for (let i = 0; i < win; i++) {
      re[i] = mono[off + i] * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    let sum = 0;
    for (let k = 1; k < half; k++) {
      const mag = Math.log1p(10 * Math.hypot(re[k], im[k]));
      const diff = mag - prevMag[k];
      if (diff > 0) sum += diff;
      prevMag[k] = mag;
    }
    flux[f] = f === 0 ? 0 : sum;
  }

  // Adaptive local mean subtraction + half-wave rectification -> clean onset detection function.
  const odf = new Float32Array(numFrames);
  const rad = 8;
  let odfEnergy = 0;
  for (let i = 0; i < numFrames; i++) {
    const a = Math.max(0, i - rad);
    const b = Math.min(numFrames - 1, i + rad);
    let mean = 0;
    for (let j = a; j <= b; j++) mean += flux[j];
    mean /= (b - a + 1);
    const v = Math.max(0, flux[i] - mean);
    odf[i] = v;
    odfEnergy += v * v;
  }
  if (odfEnergy <= EPS) return { bpm: 120, bpmConfidence: 0 };

  const frameRate = sampleRate / hop;
  const lagMin = Math.max(2, Math.floor((frameRate * 60) / 180));
  const lagMax = Math.min(numFrames - 2, Math.ceil((frameRate * 60) / 60));
  if (lagMax <= lagMin) return { bpm: 120, bpmConfidence: 0 };

  const maxEvalLag = Math.min(numFrames - 1, lagMax * 2 + 2);
  const acf = new Float32Array(maxEvalLag + 1);
  for (let lag = Math.max(2, Math.floor(lagMin / 2)); lag <= maxEvalLag; lag++) {
    let acc = 0;
    const count = numFrames - lag;
    for (let i = 0; i < count; i++) acc += odf[i] * odf[i + lag];
    acf[lag] = count > 0 ? acc / count : 0;
  }

  let bestLag = lagMin;
  let bestScore = -1;
  let scoreSum = 0;
  let scoreCount = 0;

  for (let lag = lagMin; lag <= lagMax; lag++) {
    const candBpm = (frameRate * 60) / lag;
    // Gentle log-tempo prior centered at 118 BPM to resolve exact octave ambiguity cleanly.
    const octDist = Math.log2(candBpm / 118);
    const prior = Math.exp(-0.5 * (octDist / 0.72) * (octDist / 0.72));

    let comb = acf[lag];
    if (lag * 2 <= maxEvalLag) comb += 0.38 * acf[lag * 2];
    if (lag * 3 <= maxEvalLag) comb += 0.16 * acf[lag * 3];

    // If a 2x faster tempo inside [60, 180] has nearly identical autocorrelation, penalize the half-tempo subharmonic.
    const halfLag = Math.round(lag / 2);
    if (halfLag >= lagMin && acf[halfLag] > acf[lag] * 0.72) {
      comb *= 0.65;
    }

    const score = comb * prior;
    scoreSum += score;
    scoreCount++;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // Parabolic interpolation around bestLag for sub-frame precision.
  let refinedLag = bestLag;
  if (bestLag > lagMin && bestLag < lagMax) {
    const y0 = acf[bestLag - 1];
    const y1 = acf[bestLag];
    const y2 = acf[bestLag + 1];
    const denom = 2 * (y0 - 2 * y1 + y2);
    if (Math.abs(denom) > EPS) {
      const delta = clamp((y0 - y2) / denom, -0.5, 0.5);
      refinedLag = bestLag + delta;
    }
  }

  let bpm = clamp((frameRate * 60) / refinedLag, 60, 180);
  const nearestInt = Math.round(bpm);
  if (Math.abs(bpm - nearestInt) < 0.25) bpm = nearestInt;
  else bpm = Math.round(bpm * 10) / 10;

  const meanScore = scoreCount > 0 ? scoreSum / scoreCount : 0;
  const confidence = bestScore > EPS ? clamp(1 - meanScore / (bestScore + EPS), 0, 1) : 0;
  return { bpm, bpmConfidence: Math.round(confidence * 1000) / 1000 };
}

function pearsonCorr(a, b) {
  let meanA = 0, meanB = 0;
  for (let i = 0; i < 12; i++) { meanA += a[i]; meanB += b[i]; }
  meanA /= 12; meanB /= 12;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < 12; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > EPS ? num / den : 0;
}

function estimateKey(mono, sampleRate) {
  const n = mono.length;
  let fftSize = 4096;
  while (fftSize > n && fftSize > 512) fftSize >>= 1;
  if (n < 512) {
    return { key: "C Major", root: "C", mode: "Major", keyConfidence: 0, chroma: new Array(12).fill(0) };
  }

  // Cap frame count so multi-minute songs analyze in a few milliseconds.
  const maxFrames = 96;
  const hop = Math.max(fftSize >> 1, Math.floor((n - fftSize) / maxFrames) || (fftSize >> 1));
  const hann = makeHannWindow(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const half = fftSize >> 1;
  const chroma = new Float64Array(12);

  const minBin = Math.max(1, Math.floor((65 * fftSize) / sampleRate));
  const maxBin = Math.min(half - 1, Math.ceil((4200 * fftSize) / sampleRate));

  for (let off = 0; off + fftSize <= n; off += hop) {
    for (let i = 0; i < fftSize; i++) {
      re[i] = mono[off + i] * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    for (let k = minBin; k <= maxBin; k++) {
      const power = re[k] * re[k] + im[k] * im[k];
      if (power <= EPS) continue;
      const freq = (k * sampleRate) / fftSize;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const lo = Math.floor(midi);
      const frac = midi - lo;
      const pcLo = ((lo % 12) + 12) % 12;
      const pcHi = (pcLo + 1) % 12;
      chroma[pcLo] += power * (1 - frac);
      chroma[pcHi] += power * frac;
    }
  }

  let chromaSum = 0;
  for (let i = 0; i < 12; i++) chromaSum += chroma[i];
  if (chromaSum <= EPS) {
    return { key: "C Major", root: "C", mode: "Major", keyConfidence: 0, chroma: new Array(12).fill(0) };
  }
  const normChroma = Array.from(chroma, (v) => v / chromaSum);

  let bestRoot = 0;
  let bestMode = "Major";
  let bestR = -2;
  let secondR = -2;

  for (let root = 0; root < 12; root++) {
    const rotated = new Array(12);
    for (let i = 0; i < 12; i++) rotated[i] = normChroma[(i + root) % 12];
    const rMaj = pearsonCorr(rotated, KK_MAJOR);
    const rMin = pearsonCorr(rotated, KK_MINOR);

    for (const [mode, r] of [["Major", rMaj], ["Minor", rMin]]) {
      if (r > bestR) {
        secondR = bestR;
        bestR = r;
        bestRoot = root;
        bestMode = mode;
      } else if (r > secondR) {
        secondR = r;
      }
    }
  }

  const rootName = NOTE_NAMES[bestRoot];
  const confidence = clamp(0.5 * (bestR + 1) * clamp(0.5 + (bestR - secondR) * 2.5, 0.25, 1), 0, 1);
  return {
    key: `${rootName} ${bestMode}`,
    root: rootName,
    mode: bestMode,
    keyConfidence: Math.round(confidence * 1000) / 1000,
    chroma: normChroma.map((v) => Math.round(v * 10000) / 10000),
  };
}

function computeEnergyCurve(mono, points = 64) {
  const n = mono.length;
  const out = new Array(points).fill(0);
  if (n === 0) return out;
  let peak = 0;
  for (let p = 0; p < points; p++) {
    const a = Math.floor((p * n) / points);
    const b = Math.max(a + 1, Math.floor(((p + 1) * n) / points));
    let sum = 0;
    for (let i = a; i < b && i < n; i++) sum += mono[i] * mono[i];
    const rms = Math.sqrt(sum / Math.max(1, Math.min(b, n) - a));
    out[p] = rms;
    if (rms > peak) peak = rms;
  }
  if (peak <= EPS) return out.fill(0);
  return out.map((v) => Math.round((v / peak) * 1000) / 1000);
}

function segmentSections(mono, sampleRate, bpm) {
  const durationSec = mono.length / sampleRate;
  const barSec = (4 * 60) / Math.max(40, bpm);
  const totalBars = Math.max(1, Math.round(durationSec / barSec));

  const barRms = new Float32Array(totalBars);
  let maxRms = 0;
  for (let b = 0; b < totalBars; b++) {
    const s0 = Math.floor(b * barSec * sampleRate);
    const s1 = Math.min(mono.length, Math.max(s0 + 1, Math.floor((b + 1) * barSec * sampleRate)));
    let acc = 0;
    for (let i = s0; i < s1; i++) acc += mono[i] * mono[i];
    const r = Math.sqrt(acc / Math.max(1, s1 - s0));
    barRms[b] = r;
    if (r > maxRms) maxRms = r;
  }

  const barEnergy = Array.from(barRms, (r) => (maxRms > EPS ? Math.round((r / maxRms) * 100) : 50));

  // Segment directly on bar-level energy shifts so short intros/outros are never smeared by coarse blocks.
  const merged = [];
  for (let b = 0; b < totalBars; b++) {
    const e = barEnergy[b];
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.energy - e) <= 16 && prev.bars < 16) {
      const nextBars = prev.bars + 1;
      prev.energy = Math.round((prev.energy * prev.bars + e) / nextBars);
      prev.bars = nextBars;
    } else {
      merged.push({ startBar: b, bars: 1, energy: e });
    }
  }

  // Absorb isolated 1-bar blips on multi-bar tracks into the nearest-energy neighbor.
  if (totalBars >= 6 && merged.length > 1) {
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].bars !== 1 || merged.length === 1) continue;
      const left = i > 0 ? merged[i - 1] : null;
      const right = i + 1 < merged.length ? merged[i + 1] : null;
      const target = !left ? right : !right ? left
        : Math.abs(left.energy - merged[i].energy) <= Math.abs(right.energy - merged[i].energy) ? left : right;
      const total = target.bars + merged[i].bars;
      target.energy = Math.round((target.energy * target.bars + merged[i].energy) / total);
      target.startBar = Math.min(target.startBar, merged[i].startBar);
      target.bars = total;
      merged.splice(i, 1);
    }
  }

  if (merged.length === 1) {
    const only = merged[0];
    return [{
      id: "verse",
      name: "Verse",
      label: "verse",
      startBar: 0,
      bars: only.bars,
      startSec: 0,
      endSec: Math.round(durationSec * 1000) / 1000,
      energy: only.energy,
    }];
  }

  const sortedEnergies = merged.map((m) => m.energy).sort((a, b) => a - b);
  const median = sortedEnergies[Math.floor(sortedEnergies.length / 2)];
  const highCut = sortedEnergies[Math.min(sortedEnergies.length - 1, Math.floor(sortedEnergies.length * 0.65))];

  const counts = { intro: 0, verse: 0, chorus: 0, bridge: 0, outro: 0 };
  let seenChorus = false;

  return merged.map((blk, idx) => {
    let role = "verse";
    if (idx === 0 && blk.energy <= median) {
      role = "intro";
    } else if (idx === merged.length - 1 && blk.energy <= median) {
      role = "outro";
    } else if (blk.energy >= highCut && blk.energy >= median + 5) {
      role = "chorus";
      seenChorus = true;
    } else if (seenChorus && idx === merged.length - 2 && blk.energy < median - 5) {
      role = "bridge";
    } else {
      role = "verse";
    }
    counts[role]++;
    const title = role.charAt(0).toUpperCase() + role.slice(1);
    const id = counts[role] > 1 ? `${role}-${counts[role]}` : role;
    const name = counts[role] > 1 ? `${title} ${counts[role]}` : title;
    const startSec = Math.round(blk.startBar * barSec * 1000) / 1000;
    const endSec = Math.round(Math.min(durationSec, (blk.startBar + blk.bars) * barSec) * 1000) / 1000;
    return { id, name, label: role, startBar: blk.startBar, bars: blk.bars, startSec, endSec, energy: blk.energy };
  });
}

export function detectTempoAndKey(samples, sampleRate = 44100) {
  const { mono, sampleRate: sr } = toMono(samples, sampleRate);
  const durationSec = mono.length / Math.max(1, sr);
  const { bpm, bpmConfidence } = estimateBpm(mono, sr);
  const { key, root, mode, keyConfidence, chroma } = estimateKey(mono, sr);
  const energyCurve = computeEnergyCurve(mono, 64);
  const sections = segmentSections(mono, sr, bpm);

  return {
    bpm,
    bpmConfidence,
    key,
    root,
    mode,
    keyConfidence,
    meter: "4/4",
    durationSec: Math.round(durationSec * 1000) / 1000,
    chroma,
    energyCurve,
    sections,
  };
}

// ---------------------------------------------------------------------------- Zero-Phase Biquad & DSP Helpers

function butterworthLowpassCoeffs(cutoffHz, sampleRate) {
  const fc = clamp(cutoffHz, 20, sampleRate * 0.45);
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / Math.SQRT2;
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cosW) * 0.5) / a0,
    b1: (1 - cosW) / a0,
    b2: ((1 - cosW) * 0.5) / a0,
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
  };
}

function runBiquadForward(src, dst, c) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < src.length; i++) {
    const x0 = src[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    dst[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
}

function runBiquadBackward(src, dst, c) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = src.length - 1; i >= 0; i--) {
    const x0 = src[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    dst[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
}

// Forward-backward 2nd-order Butterworth -> 4th-order zero-phase Linkwitz-Riley (24 dB/oct, zero phase shift).
function zeroPhaseLowpass(signal, cutoffHz, sampleRate) {
  const n = signal.length;
  const tmp = new Float32Array(n);
  const out = new Float32Array(n);
  if (n === 0) return out;
  const coeffs = butterworthLowpassCoeffs(cutoffHz, sampleRate);
  runBiquadForward(signal, tmp, coeffs);
  runBiquadBackward(tmp, out, coeffs);
  return out;
}

function envelopeFollower(signal, sampleRate, attackMs, releaseMs) {
  const n = signal.length;
  const out = new Float32Array(n);
  const aA = Math.exp(-1 / Math.max(1, (sampleRate * attackMs) / 1000));
  const aR = Math.exp(-1 / Math.max(1, (sampleRate * releaseMs) / 1000));
  let env = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.abs(signal[i]);
    env = v > env ? aA * env + (1 - aA) * v : aR * env + (1 - aR) * v;
    out[i] = env;
  }
  return out;
}

function smoothMask(mask, radius) {
  const n = mask.length;
  const r = Math.max(1, Math.floor(radius));
  const out = new Float32Array(n);
  let acc = 0;
  const firstEnd = Math.min(n - 1, r);
  for (let i = 0; i <= firstEnd; i++) acc += mask[i];
  let winCount = firstEnd + 1;

  for (let i = 0; i < n; i++) {
    out[i] = acc / winCount;
    const addIdx = i + r + 1;
    const remIdx = i - r;
    if (addIdx < n) { acc += mask[addIdx]; winCount++; }
    if (remIdx >= 0) { acc -= mask[remIdx]; winCount--; }
  }
  return out;
}

function stemStats(left, right, sampleRate) {
  const n = left.length;
  if (n === 0) return { peakDb: -120, rmsDb: -120, activeRatio: 0 };
  let peak = 0;
  let sumSq = 0;
  const hop = Math.max(1, Math.round(sampleRate * 0.02));
  const frames = Math.max(1, Math.ceil(n / hop));
  let activeFrames = 0;

  for (let f = 0; f < frames; f++) {
    const a = f * hop;
    const b = Math.min(n, a + hop);
    let fSq = 0;
    for (let i = a; i < b; i++) {
      const lv = left[i], rv = right[i];
      const m = 0.5 * (lv + rv);
      const ap = Math.max(Math.abs(lv), Math.abs(rv));
      if (ap > peak) peak = ap;
      sumSq += 0.5 * (lv * lv + rv * rv);
      fSq += m * m;
    }
    const fRms = Math.sqrt(fSq / Math.max(1, b - a));
    if (fRms > 0.005) activeFrames++;
  }

  const rms = Math.sqrt(sumSq / n);
  const toDb = (v) => Math.round(20 * Math.log10(Math.max(v, 1e-6)) * 10) / 10;
  return {
    peakDb: toDb(peak),
    rmsDb: toDb(rms),
    activeRatio: Math.round((activeFrames / frames) * 1000) / 1000,
  };
}

// ---------------------------------------------------------------------------- Built-in 4-Stem DSP Splitter

function splitStemsDsp(left, right, sampleRate) {
  const n = left.length;
  if (n === 0) {
    const empty = () => ({ left: new Float32Array(0), right: new Float32Array(0), peakDb: -120, rmsDb: -120, activeRatio: 0 });
    return { vocals: empty(), drums: empty(), bass: empty(), other: empty() };
  }

  // 1. Phase-coherent lowpass (< 180 Hz) + exact complementary upper band.
  const lowL = zeroPhaseLowpass(left, 180, sampleRate);
  const lowR = zeroPhaseLowpass(right, 180, sampleRate);
  const hiL = new Float32Array(n);
  const hiR = new Float32Array(n);
  const lowMono = new Float32Array(n);
  const mid = new Float32Array(n);
  const side = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    hiL[i] = left[i] - lowL[i];
    hiR[i] = right[i] - lowR[i];
    lowMono[i] = 0.5 * (lowL[i] + lowR[i]);
    mid[i] = 0.5 * (hiL[i] + hiR[i]);
    side[i] = 0.5 * (hiL[i] - hiR[i]);
  }

  // 2. Separate sharp kick transients from sustained bass inside < 180 Hz.
  const lowFast = envelopeFollower(lowMono, sampleRate, 2.5, 22);
  const lowSlow = envelopeFollower(lowMono, sampleRate, 40, 200);
  const kickRaw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const ratio = lowFast[i] / (lowSlow[i] + 1e-5);
    kickRaw[i] = lowFast[i] > 1e-4 ? clamp((ratio - 1.45) / 1.35, 0, 1) * 0.72 : 0;
  }
  const kickMask = smoothMask(kickRaw, Math.round(sampleRate * 0.004));

  // 3. Split mid (>= 180 Hz) and side into vocal band (220 Hz - 4.5 kHz) and air (> 4.5 kHz).
  const midLo220 = zeroPhaseLowpass(mid, 220, sampleRate);
  const midUp4500 = zeroPhaseLowpass(mid, 4500, sampleRate);
  const midVocal = new Float32Array(n);
  const midAir = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    midVocal[i] = midUp4500[i] - midLo220[i];
    midAir[i] = mid[i] - midUp4500[i];
  }

  const sideLo220 = zeroPhaseLowpass(side, 220, sampleRate);
  const sideUp4500 = zeroPhaseLowpass(side, 4500, sampleRate);
  const sideVocal = new Float32Array(n);
  const sideAir = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    sideVocal[i] = sideUp4500[i] - sideLo220[i];
    sideAir[i] = side[i] - sideUp4500[i];
  }

  // 4. Percussive transient masks for mid (snare/clap/perc) and air (hi-hats/cymbals).
  const midFast = envelopeFollower(midVocal, sampleRate, 1.5, 18);
  const midSlow = envelopeFollower(midVocal, sampleRate, 35, 160);
  const airFast = envelopeFollower(midAir, sampleRate, 1.0, 14);
  const airSlow = envelopeFollower(midAir, sampleRate, 30, 140);

  const percMidRaw = new Float32Array(n);
  const percAirRaw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const rMid = midFast[i] / (midSlow[i] + 1e-5);
    percMidRaw[i] = midFast[i] > 1e-4 ? clamp((rMid - 1.38) / 1.3, 0, 0.92) : 0;
    const rAir = airFast[i] / (airSlow[i] + 1e-5);
    percAirRaw[i] = airFast[i] > 1e-4 ? clamp((rAir - 1.25) / 1.15, 0, 0.95) : 0;
  }
  const percMid = smoothMask(percMidRaw, Math.round(sampleRate * 0.003));
  const percAir = smoothMask(percAirRaw, Math.round(sampleRate * 0.002));

  // 5. Stereo center coherence mask for center-panned vocal extraction.
  const midEnv = envelopeFollower(midVocal, sampleRate, 8, 45);
  const sideEnv = envelopeFollower(sideVocal, sampleRate, 8, 45);
  const centerRaw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const m = midEnv[i];
    const s = sideEnv[i];
    centerRaw[i] = m > 1e-5 ? clamp((m - 0.85 * s) / (m + s + 1e-6), 0, 1) : 0;
  }
  const centerMask = smoothMask(centerRaw, Math.round(sampleRate * 0.008));

  // 6. Exact conservation allocation: vocals + bass + drums + other === original sample-for-sample.
  const vocalsL = new Float32Array(n);
  const vocalsR = new Float32Array(n);
  const drumsL = new Float32Array(n);
  const drumsR = new Float32Array(n);
  const bassL = new Float32Array(n);
  const bassR = new Float32Array(n);
  const otherL = new Float32Array(n);
  const otherR = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const km = kickMask[i];
    const pm = percMid[i];
    const pa = percAir[i];
    const cm = centerMask[i];

    const bL = lowL[i] * (1 - km);
    const bR = lowR[i] * (1 - km);

    const dLowL = lowL[i] * km;
    const dLowR = lowR[i] * km;
    const dMid = (midVocal[i] + midLo220[i]) * pm;
    const dAirM = midAir[i] * pa;
    const dAirS = sideAir[i] * pa * 0.55;
    const dL = dLowL + dMid + dAirM + dAirS;
    const dR = dLowR + dMid + dAirM - dAirS;

    const vMono = midVocal[i] * (1 - pm) * cm + midAir[i] * (1 - pa) * cm * 0.55;

    bassL[i] = bL;
    bassR[i] = bR;
    drumsL[i] = dL;
    drumsR[i] = dR;
    vocalsL[i] = vMono;
    vocalsR[i] = vMono;
    otherL[i] = left[i] - bL - dL - vMono;
    otherR[i] = right[i] - bR - dR - vMono;
  }

  return {
    vocals: { left: vocalsL, right: vocalsR, ...stemStats(vocalsL, vocalsR, sampleRate) },
    drums: { left: drumsL, right: drumsR, ...stemStats(drumsL, drumsR, sampleRate) },
    bass: { left: bassL, right: bassR, ...stemStats(bassL, bassR, sampleRate) },
    other: { left: otherL, right: otherR, ...stemStats(otherL, otherR, sampleRate) },
  };
}

// ---------------------------------------------------------------------------- Pluggable ONNX Runtime Web hook

async function splitStemsOnnx(left, right, sampleRate, opts) {
  const session = opts.ortSession;
  const n = left.length;
  let outputs;

  if (typeof opts.runOnnx === "function") {
    outputs = await opts.runOnnx(session, left, right, sampleRate);
  } else {
    const packed = new Float32Array(n * 2);
    packed.set(left, 0);
    packed.set(right, n);
    const inputName = opts.inputName || (Array.isArray(session.inputNames) && session.inputNames[0]) || "input";
    const TensorCtor = opts.Tensor || (typeof globalThis !== "undefined" ? globalThis.ort?.Tensor : null);
    const inputTensor = TensorCtor ? new TensorCtor("float32", packed, [1, 2, n]) : { type: "float32", data: packed, dims: [1, 2, n] };
    outputs = await session.run({ [inputName]: inputTensor });
  }

  const stems = {};
  const hasNamed = STEM_NAMES.every((name) => outputs && outputs[name]);
  if (hasNamed) {
    for (const name of STEM_NAMES) {
      const t = outputs[name];
      const data = toFloat32(t.data || t);
      const sL = data.length >= n * 2 ? data.slice(0, n) : data.slice(0, n);
      const sR = data.length >= n * 2 ? data.slice(n, n * 2) : sL.slice();
      stems[name] = { left: sL, right: sR, ...stemStats(sL, sR, sampleRate) };
    }
    return stems;
  }

  // Support stacked [1, 4, 2, N] or [4, 2, N] single-output models.
  const firstKey = outputs ? Object.keys(outputs)[0] : null;
  const stacked = firstKey ? outputs[firstKey] : null;
  const buf = stacked ? toFloat32(stacked.data || stacked) : null;
  if (!buf || buf.length < 4 * 2 * n) {
    throw new Error("ONNX stem session output did not contain named stems (vocals/drums/bass/other) or a [1,4,2,N] tensor");
  }
  const order = Array.isArray(opts.stemOrder) && opts.stemOrder.length === 4 ? opts.stemOrder : ["drums", "bass", "other", "vocals"];
  for (let s = 0; s < 4; s++) {
    const base = s * 2 * n;
    const sL = buf.slice(base, base + n);
    const sR = buf.slice(base + n, base + 2 * n);
    const name = order[s];
    stems[name] = { left: sL, right: sR, ...stemStats(sL, sR, sampleRate) };
  }
  return stems;
}

export async function splitStemsLocal(audioData, sampleRate = 44100, opts = {}) {
  const { left, right, sampleRate: sr } = extractStereo(audioData, sampleRate);
  const durationSec = Math.round((left.length / Math.max(1, sr)) * 1000) / 1000;
  const webgpu = hasWebGpu();

  if (opts && opts.ortSession) {
    try {
      const stems = await splitStemsOnnx(left, right, sr, opts);
      return {
        mode: ENGINE_ONNX,
        engine: ENGINE_ONNX,
        label: LABEL_ONNX,
        webgpu,
        sampleRate: sr,
        durationSec,
        stems,
        fallback: null,
      };
    } catch (err) {
      if (!opts.allowDspFallback) throw err;
      const stems = splitStemsDsp(left, right, sr);
      return {
        mode: ENGINE_DSP,
        engine: ENGINE_DSP,
        label: LABEL_DSP,
        webgpu,
        sampleRate: sr,
        durationSec,
        stems,
        fallback: { stage: "stems", from: ENGINE_ONNX, to: ENGINE_DSP, reason: String(err?.message || err) },
      };
    }
  }

  const stems = splitStemsDsp(left, right, sr);
  return {
    mode: ENGINE_DSP,
    engine: ENGINE_DSP,
    label: LABEL_DSP,
    webgpu,
    sampleRate: sr,
    durationSec,
    stems,
    fallback: null,
  };
}

// ---------------------------------------------------------------------------- Stereo 16-bit PCM WAV Encoder

export function encodeStereoWav(left, right, sampleRate) {
  const l = toFloat32(left);
  const r = toFloat32(right);
  const n = Math.min(l.length, r.length);
  const sr = Math.max(8000, Math.round(Number(sampleRate || 44100)));
  const dataBytes = n * 4; // 2 channels * 2 bytes per sample
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < n; i++) {
    const sl = clamp(l[i], -1, 1);
    const srSample = clamp(r[i], -1, 1);
    view.setInt16(pos, sl < 0 ? Math.round(sl * 32768) : Math.round(sl * 32767), true);
    view.setInt16(pos + 2, srSample < 0 ? Math.round(srSample * 32768) : Math.round(srSample * 32767), true);
    pos += 4;
  }
  return new Uint8Array(buffer);
}

// ---------------------------------------------------------------------------- Full Browser Tier-0 Orchestrator

function titleFromFilename(fileName) {
  return String(fileName || "")
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .trim()
    .slice(0, 80) || "Local Track";
}

function makeBlobUrl(wavBytes) {
  if (typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      return URL.createObjectURL(new Blob([wavBytes], { type: "audio/wav" }));
    } catch {
      return "";
    }
  }
  return "";
}

export async function deconstructAudioInBrowser(audioBuffer, fileName = "track.wav", onProgress = null, opts = {}) {
  const report = (pct, stage, message) => {
    if (typeof onProgress === "function") {
      try { onProgress({ pct, stage, message }); } catch {}
    }
  };

  report(5, "decode", "Reading stereo audio in browser");
  const { left, right, sampleRate } = extractStereo(audioBuffer, opts.sampleRate || 44100);
  const title = titleFromFilename(fileName);
  const jobId = `local-${Date.now().toString(36)}`;

  report(25, "structure", "Detecting BPM, musical key, and sections");
  const analysis = detectTempoAndKey({ left, right, sampleRate }, sampleRate);

  report(55, "stems", opts.ortSession ? "Separating 4 stems with WebGPU ONNX" : "Separating 4 stems locally (DSP)");
  const split = await splitStemsLocal({ left, right, sampleRate }, sampleRate, opts);

  report(85, "encode", "Encoding playable stem buffers and X-Ray report");
  const stemCurves = {};
  const stemBuffers = {};
  const layers = [];

  for (const name of STEM_NAMES) {
    const s = split.stems[name];
    const mono = new Float32Array(s.left.length);
    for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (s.left[i] + s.right[i]);
    stemCurves[name] = computeEnergyCurve(mono, 64);
    const wav = encodeStereoWav(s.left, s.right, sampleRate);
    const url = makeBlobUrl(wav);

    stemBuffers[name] = {
      name,
      left: s.left,
      right: s.right,
      wav,
      url,
      peakDb: s.peakDb,
      rmsDb: s.rmsDb,
      activeRatio: s.activeRatio,
    };

    layers.push({
      id: `stem-${name}`,
      name: name.charAt(0).toUpperCase() + name.slice(1),
      sourceMode: "stem",
      kind: "stem",
      stemName: name,
      stemUrl: url,
      jobId,
      duration: analysis.durationSec,
      peakDb: s.peakDb,
      rmsDb: s.rmsDb,
      volume: 0.85,
      muted: s.activeRatio < 0.02,
      notes: [],
      drumHits: [],
    });
  }

  const fallbacks = split.fallback ? [split.fallback] : [];
  const warnings = split.engine === ENGINE_DSP
    ? ["Running Browser Tier-0 Lite (DSP M/S + band separation). Connect the local Python sidecar for 6-stem BS-RoFormer and YourMT3+ MIDI."]
    : [];

  const dnaMarkdown = [
    `# ${title}`,
    `- Tempo: ${analysis.bpm} BPM (${analysis.meter})`,
    `- Key: ${analysis.key}`,
    `- Duration: ${analysis.durationSec.toFixed(1)} s`,
    `- Engine: ${split.label}`,
    `- Sections: ${analysis.sections.map((s) => `${s.name} (${s.bars} bars)`).join(", ")}`,
  ].join("\n");

  const xray = {
    job_id: jobId,
    jobId,
    title,
    source_filename: String(fileName || ""),
    duration_sec: analysis.durationSec,
    beat_offset_sec: 0,
    bpm: analysis.bpm,
    key: analysis.key,
    meter: analysis.meter,
    sections: analysis.sections,
    energy_curve: {
      points: analysis.energyCurve.length,
      total: analysis.energyCurve,
      stems: stemCurves,
    },
    models_used: {
      stems: split.label,
      structure: "Browser Onset-Flux + Chroma",
      midi: "off",
      listener: "Browser Local Lite",
    },
    fallbacks,
    warnings,
    analysis: {
      backend: split.engine,
      summary: `${title} runs at ${analysis.bpm} BPM in ${analysis.key} across ${analysis.sections.length} energy sections (${split.label}).`,
      why_it_hits: "",
      instrumentation: "Separated locally into Vocals, Drums, Bass, and Other stems.",
      arrangement_arc: analysis.sections.map((s) => `${s.name} (${s.energy}%)`).join(" -> "),
      production_secrets: "",
      genre: "",
      mood_tags: [],
    },
    dna_markdown: dnaMarkdown,
  };

  const songPatch = {
    title,
    bpm: analysis.bpm,
    key: analysis.key,
    meter: analysis.meter,
    sections: analysis.sections.map((s) => ({ id: s.id, name: s.name, bars: s.bars, energy: s.energy })),
    layers,
    mixSource: "all",
    xray,
  };

  report(100, "done", `Ready (${split.label})`);

  return {
    mode: split.mode,
    engine: split.engine,
    label: split.label,
    webgpu: split.webgpu,
    sampleRate,
    analysis,
    stems: stemBuffers,
    songPatch,
    xray,
  };
}
