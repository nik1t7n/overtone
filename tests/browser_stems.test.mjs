import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hasWebGpu,
  detectTempoAndKey,
  splitStemsLocal,
  encodeStereoWav,
  deconstructAudioInBrowser,
  STEM_NAMES,
  ENGINE_DSP,
  ENGINE_ONNX,
  LABEL_DSP,
  LABEL_ONNX,
} from "../web/studio/browser_stems.js";

const SR = 22050;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");

function rms(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, arr.length));
}

function stereoEnergy(stem) {
  let sum = 0;
  for (let i = 0; i < stem.left.length; i++) {
    sum += stem.left[i] * stem.left[i] + stem.right[i] * stem.right[i];
  }
  return sum;
}

function assertAllFinite(arr, label) {
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) {
      assert.fail(`${label} has non-finite sample ${arr[i]} at index ${i}`);
    }
  }
}

test("hasWebGpu returns boolean safely in Node", () => {
  assert.equal(typeof hasWebGpu(), "boolean");
  assert.equal(hasWebGpu(), false);
});

test("detectTempoAndKey detects 120 BPM pulse and A Minor triad", () => {
  const durSec = 8;
  const n = SR * durSec;
  const samples = new Float32Array(n);
  const beatSamples = Math.round(SR * 0.5); // 120 BPM = 0.5 s per beat

  // Sustained A Minor triad (A3=220, C4=261.63, E4=329.63) + sharp 120 BPM beat pulses.
  const freqs = [220.0, 261.6256, 329.6276];
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let triad = 0;
    for (const f of freqs) triad += 0.14 * Math.sin(2 * Math.PI * f * t);

    const posInBeat = i % beatSamples;
    let pulse = 0;
    if (posInBeat < 600) {
      const env = Math.exp(-posInBeat / 110);
      // Deterministic broadband click + thump for crisp spectral flux onset.
      const noise = Math.sin(i * 12.9898) * 0.35 + Math.sin(2 * Math.PI * 110 * (posInBeat / SR)) * 0.65;
      pulse = 0.65 * env * noise;
    }
    samples[i] = triad + pulse;
  }

  const res = detectTempoAndKey(samples, SR);
  assert.ok(Math.abs(res.bpm - 120) <= 2.0, `Expected ~120 BPM, got ${res.bpm}`);
  assert.equal(res.key, "A Minor");
  assert.equal(res.root, "A");
  assert.equal(res.mode, "Minor");
  assert.equal(res.energyCurve.length, 64);
  assert.ok(res.sections.length >= 1);
});

test("detectTempoAndKey segments contrasting energy sections (Intro / Chorus / Outro)", () => {
  const durSec = 16; // 8 bars at 120 BPM
  const n = SR * durSec;
  const samples = new Float32Array(n);
  const beatSamples = Math.round(SR * 0.5);

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const gain = t < 4 ? 0.18 : t < 12 ? 0.85 : 0.16;
    const posInBeat = i % beatSamples;
    const pulse = posInBeat < 400 ? Math.exp(-posInBeat / 90) * Math.sin(2 * Math.PI * 150 * t) : 0;
    // C Major triad (C4, E4, G4)
    const chord = 0.3 * (Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t) + Math.sin(2 * Math.PI * 392.0 * t));
    samples[i] = gain * (chord + 0.5 * pulse);
  }

  const res = detectTempoAndKey(samples, SR);
  assert.equal(res.key, "C Major");
  const labels = res.sections.map((s) => s.label);
  assert.ok(labels.includes("intro"), `Expected intro in ${labels.join(",")}`);
  assert.ok(labels.includes("chorus"), `Expected chorus in ${labels.join(",")}`);
  assert.ok(labels.includes("outro"), `Expected outro in ${labels.join(",")}`);
});

test("splitStemsLocal separates bass, center vocals, stereo sides, and reconstructs cleanly", async () => {
  const durSec = 2;
  const n = SR * durSec;

  // 1. Pure low-frequency bass (80 Hz) -> bass stem isolates > 90% of energy.
  const bassTone = new Float32Array(n);
  for (let i = 0; i < n; i++) bassTone[i] = 0.6 * Math.sin((2 * Math.PI * 80 * i) / SR);
  const bassSplit = await splitStemsLocal({ left: bassTone, right: bassTone }, SR);
  assert.equal(bassSplit.mode, ENGINE_DSP);
  assert.equal(bassSplit.engine, ENGINE_DSP);
  assert.equal(bassSplit.label, LABEL_DSP);
  assert.equal(bassSplit.fallback, null);

  const totalBassE = STEM_NAMES.reduce((acc, k) => acc + stereoEnergy(bassSplit.stems[k]), 0);
  const bassShare = stereoEnergy(bassSplit.stems.bass) / totalBassE;
  assert.ok(bassShare > 0.9, `Expected bass share > 0.90, got ${bassShare.toFixed(3)}`);

  // 2. Center vocal (900 Hz, L == R) vs Stereo wide guitar (1300 Hz, L = +x, R = -x) + percussive hits.
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const bass = 0.35 * Math.sin(2 * Math.PI * 75 * t);
    const vocal = 0.35 * Math.sin(2 * Math.PI * 900 * t);
    const side = 0.35 * Math.sin(2 * Math.PI * 1300 * t);
    const p = i % Math.round(SR * 0.5);
    const drum = p < 350 ? 0.55 * Math.exp(-p / 60) * Math.sin(i * 17.31) : 0;
    left[i] = bass + vocal + side + drum;
    right[i] = bass + vocal - side + drum;
  }

  const mixSplit = await splitStemsLocal({ left, right }, SR);
  assert.deepEqual(Object.keys(mixSplit.stems).sort(), [...STEM_NAMES].sort());

  // Check finiteness and exact sample reconstruction (vocals + bass + drums + other == original).
  let maxErr = 0;
  for (const name of STEM_NAMES) {
    assertAllFinite(mixSplit.stems[name].left, `${name}.left`);
    assertAllFinite(mixSplit.stems[name].right, `${name}.right`);
  }
  for (let i = 0; i < n; i++) {
    const sumL = STEM_NAMES.reduce((a, k) => a + mixSplit.stems[k].left[i], 0);
    const sumR = STEM_NAMES.reduce((a, k) => a + mixSplit.stems[k].right[i], 0);
    maxErr = Math.max(maxErr, Math.abs(sumL - left[i]), Math.abs(sumR - right[i]));
  }
  assert.ok(maxErr < 1e-5, `Reconstruction error too large: ${maxErr}`);

  // Pure center vocal test -> vocals dominates other.
  const centerSig = new Float32Array(n);
  for (let i = 0; i < n; i++) centerSig[i] = 0.5 * Math.sin((2 * Math.PI * 900 * i) / SR);
  const centerSplit = await splitStemsLocal({ left: centerSig, right: centerSig }, SR);
  assert.ok(
    rms(centerSplit.stems.vocals.left) > rms(centerSplit.stems.other.left) * 3,
    "Expected center vocal energy to dominate residual other"
  );

  // Pure stereo side test (L = +x, R = -x) -> other dominates vocals.
  const sideL = centerSig;
  const sideR = Float32Array.from(centerSig, (v) => -v);
  const sideSplit = await splitStemsLocal({ left: sideL, right: sideR }, SR);
  assert.ok(
    rms(sideSplit.stems.other.left) > rms(sideSplit.stems.vocals.left) * 10,
    "Expected stereo side signal to land in other, not vocals"
  );
  assert.ok(rms(mixSplit.stems.drums.left) > 0.01, "Expected drums stem to capture percussive bursts");
});

test("splitStemsLocal supports pluggable ONNX session with zero silent fallback", async () => {
  const n = 512;
  const left = new Float32Array(n).fill(0.25);
  const right = new Float32Array(n).fill(0.25);

  const mockSession = {
    inputNames: ["mix"],
    async run(feeds) {
      assert.ok(feeds.mix);
      const makeStem = (val) => ({ data: new Float32Array(n * 2).fill(val) });
      return {
        vocals: makeStem(0.1),
        drums: makeStem(0.05),
        bass: makeStem(0.05),
        other: makeStem(0.05),
      };
    },
  };

  const onnxRes = await splitStemsLocal({ left, right }, SR, { ortSession: mockSession });
  assert.equal(onnxRes.mode, ENGINE_ONNX);
  assert.equal(onnxRes.engine, ENGINE_ONNX);
  assert.equal(onnxRes.label, LABEL_ONNX);
  assert.equal(onnxRes.fallback, null);
  assert.ok(Math.abs(onnxRes.stems.vocals.left[0] - 0.1) < 1e-6);

  // Failing ONNX session MUST throw unless allowDspFallback is explicitly opted in.
  const brokenSession = { async run() { throw new Error("WebGPU adapter lost"); } };
  await assert.rejects(() => splitStemsLocal({ left, right }, SR, { ortSession: brokenSession }), /WebGPU adapter lost/);

  const explicitFallback = await splitStemsLocal({ left, right }, SR, {
    ortSession: brokenSession,
    allowDspFallback: true,
  });
  assert.equal(explicitFallback.mode, ENGINE_DSP);
  assert.equal(explicitFallback.fallback?.from, ENGINE_ONNX);
  assert.equal(explicitFallback.fallback?.to, ENGINE_DSP);
});

test("deconstructAudioInBrowser produces Song IR patch, WAV stems, and transparent X-ray", async () => {
  const n = SR * 4;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    left[i] = 0.3 * Math.sin(2 * Math.PI * 110 * t) + 0.25 * Math.sin(2 * Math.PI * 440 * t);
    right[i] = 0.3 * Math.sin(2 * Math.PI * 110 * t) + 0.25 * Math.sin(2 * Math.PI * 440 * t);
  }
  const fakeAudioBuffer = {
    numberOfChannels: 2,
    sampleRate: SR,
    getChannelData: (ch) => (ch === 0 ? left : right),
  };

  const progress = [];
  const res = await deconstructAudioInBrowser(fakeAudioBuffer, "Midnight_Demo.mp3", (p) => progress.push(p));

  assert.equal(res.engine, ENGINE_DSP);
  assert.equal(res.label, LABEL_DSP);
  assert.equal(res.songPatch.title, "Midnight Demo");
  assert.equal(res.songPatch.layers.length, 4);
  assert.equal(res.xray.models_used.stems, LABEL_DSP);
  assert.equal(res.xray.energy_curve.total.length, 64);
  assert.ok(progress.length >= 4 && progress[progress.length - 1].pct === 100);

  // Verify valid RIFF/WAVE header on encoded WAV buffers.
  for (const name of STEM_NAMES) {
    const wav = res.stems[name].wav;
    assert.ok(wav instanceof Uint8Array && wav.length > 44);
    assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
    assert.equal(String.fromCharCode(...wav.slice(8, 12)), "WAVE");
  }

  const standaloneWav = encodeStereoWav(left.subarray(0, 128), right.subarray(0, 128), SR);
  assert.equal(standaloneWav.length, 44 + 128 * 4);
});

test("hygiene: zero em dashes and zero private paths in browser_stems files", () => {
  const bad = new RegExp(`/${"Users"}/|/${"opt"}/${"homebrew"}|/home/[a-z]|\\b192\\.168\\.\\d+\\.\\d+|\\b100\\.\\d+\\.\\d+\\.\\d+`);
  for (const rel of ["web/studio/browser_stems.js", "tests/browser_stems.test.mjs"]) {
    const text = fs.readFileSync(path.join(REPO, rel), "utf8");
    assert.equal(text.includes("\u2014"), false, `${rel} contains em dash`);
    assert.equal(bad.test(text), false, `${rel} contains private path or IP`);
  }
});
