import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EAR_CANDY_GROUPS,
  EAR_CANDY_CATALOG,
  EAR_CANDY_MAP,
  renderEarCandyPcm,
  renderEarCandyAudioBuffer,
  earCandyCatalogForPrompt,
  sliceAudioTransients,
} from "../web/studio/ear_candy.js";

import {
  ATMOSPHERE_MACROS,
  ATMOSPHERE_CORNERS,
  xyToAtmosphere,
  computeAtmosphereDsp,
  stepOrbit,
  evaluateMacroBinds,
  buildContextPreviewNotes,
  mutateSongScoped,
} from "../web/studio/atmosphere.js";

import { isInScale } from "../web/studio/theory.js";

function rms(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / Math.max(1, buf.length));
}

function maxAbs(buf) {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

function makeMockAudioContext(sampleRate = 48000) {
  return {
    sampleRate,
    createBuffer(channels, length, sr) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate: sr,
        duration: length / sr,
        getChannelData(ch) { return data[ch]; },
      };
    },
  };
}

function makeSampleSongIr() {
  return {
    id: "song-test-lane4",
    title: "Midnight Groove",
    bpm: 118,
    tempo: 118,
    key: "D minor",
    meter: "4/4",
    sections: [
      { id: "verse", name: "Verse", bars: 4, energy: 70, chords: ["Dm", "Bb", "F", "C"] },
    ],
    bus: { warmth: 35, space: 28, glue: 50, sidechain: 0 },
    layers: [
      {
        id: "locked-lead",
        name: "Locked Lead",
        role: "melody",
        instrument: "lead",
        drumKit: null,
        locked: true,
        muted: false,
        solo: false,
        volume: 0.82,
        fx: { drive: 0.1, chorus: 0.2, delay: 0.25, reverb: 0.3, tone: 0.55, pan: -0.1, width: 1 },
        notes: [
          { pitch: 62, start: 0, dur: 1.0, vel: 96 },
          { pitch: 65, start: 1, dur: 1.0, vel: 100 },
          { pitch: 69, start: 2, dur: 2.0, vel: 104 },
        ],
        drumHits: [],
      },
      {
        id: "keys-chords",
        name: "Warm Keys",
        role: "chords",
        instrument: "epiano",
        drumKit: null,
        locked: false,
        muted: false,
        solo: false,
        volume: 0.78,
        fx: { drive: 0, chorus: 0.2, delay: 0.15, reverb: 0.28, tone: 0.5, pan: 0, width: 1 },
        notes: [
          { pitch: 50, start: 0, dur: 2.0, vel: 88 },
          { pitch: 53, start: 0, dur: 2.0, vel: 86 },
          { pitch: 57, start: 0, dur: 2.0, vel: 84 },
          { pitch: 58, start: 2, dur: 2.0, vel: 90 },
          { pitch: 62, start: 2, dur: 2.0, vel: 88 },
          { pitch: 65, start: 2, dur: 2.0, vel: 86 },
          { pitch: 60, start: 4, dur: 2.0, vel: 90 },
          { pitch: 64, start: 4, dur: 2.0, vel: 88 },
          { pitch: 67, start: 4, dur: 2.0, vel: 86 },
        ],
        drumHits: [],
      },
      {
        id: "bass-line",
        name: "Sub Bass",
        role: "bass",
        instrument: "synthbass",
        drumKit: null,
        locked: false,
        muted: false,
        solo: false,
        volume: 0.85,
        fx: { drive: 0.05, chorus: 0, delay: 0, reverb: 0.05, tone: 0.45, pan: 0, width: 1 },
        notes: [
          { pitch: 38, start: 0, dur: 1.5, vel: 104 },
          { pitch: 45, start: 2, dur: 1.5, vel: 98 },
          { pitch: 46, start: 4, dur: 1.5, vel: 102 },
          { pitch: 41, start: 6, dur: 1.5, vel: 96 },
        ],
        drumHits: [],
      },
      {
        id: "drum-kit",
        name: "Drums",
        role: "drums",
        instrument: "drums",
        drumKit: "lofi",
        locked: false,
        muted: false,
        solo: false,
        volume: 0.84,
        fx: { drive: 0.05, chorus: 0, delay: 0, reverb: 0.14, tone: 0.5, pan: 0, width: 1 },
        notes: [],
        drumHits: [
          { step: 0, drum: "kick", vel: 112 },
          { step: 4, drum: "snare", vel: 104 },
          { step: 8, drum: "kick", vel: 106 },
          { step: 12, drum: "snare", vel: 108 },
          { step: 16, drum: "kick", vel: 110 },
          { step: 20, drum: "snare", vel: 104 },
          { step: 24, drum: "kick", vel: 106 },
          { step: 28, drum: "snare", vel: 108 },
        ],
      },
    ],
  };
}

describe("Ear-Candy Procedural Engine", () => {
  it("exposes all 18 catalog designs across transitions, impacts, and ambience", () => {
    assert.equal(EAR_CANDY_CATALOG.length, 18);
    assert.deepEqual([...EAR_CANDY_GROUPS], ["transitions", "impacts", "ambience"]);

    const expected = {
      transitions: ["noise_riser", "tonal_swell", "reverse_cymbal", "reverse_piano_swell", "sub_drop", "tape_stop"],
      impacts: ["cinematic_boom", "metallic_hit", "wood_knock", "shutter_click", "vinyl_pop", "breath_swell"],
      ambience: ["vinyl_crackle", "rain_window", "tape_hiss", "warm_room", "city_night", "campfire_soft"],
    };

    for (const [group, ids] of Object.entries(expected)) {
      const actual = EAR_CANDY_CATALOG.filter((d) => d.group === group).map((d) => d.id);
      assert.deepEqual(actual, ids);
    }

    for (const item of EAR_CANDY_CATALOG) {
      assert.equal(EAR_CANDY_MAP[item.id], item);
      assert.equal(typeof item.name, "string");
      assert.equal(typeof item.summary, "string");
      assert.ok(item.defaultDur > 0);
      assert.equal(item.seamless, item.group === "ambience");
    }

    const promptText = earCandyCatalogForPrompt();
    for (const item of EAR_CANDY_CATALOG) {
      assert.ok(promptText.includes(item.id), `prompt catalog missing ${item.id}`);
    }
  });

  it("renders all 18 designs with finite samples, bounded peak <= 0.95, and non-silent energy", () => {
    for (const item of EAR_CANDY_CATALOG) {
      const dur = Math.min(item.defaultDur, 0.5);
      const pcm = renderEarCandyPcm(item.id, {
        seed: 42,
        durationSec: dur,
        sampleRate: 24000,
        apex: 0.85,
        keyMidi: 57,
        bpm: 120,
      });

      assert.ok(pcm.left instanceof Float32Array);
      assert.ok(pcm.right instanceof Float32Array);
      assert.equal(pcm.left.length, pcm.right.length);
      assert.equal(pcm.left.length, Math.round(dur * 24000));
      assert.equal(pcm.sampleRate, 24000);
      assert.equal(pcm.seamless, item.seamless);
      assert.ok(Number.isFinite(pcm.peakDb), `${item.id} peakDb must be finite`);

      for (let i = 0; i < pcm.left.length; i++) {
        assert.ok(Number.isFinite(pcm.left[i]), `${item.id} non-finite left sample at ${i}`);
        assert.ok(Number.isFinite(pcm.right[i]), `${item.id} non-finite right sample at ${i}`);
      }

      const pkL = maxAbs(pcm.left);
      const pkR = maxAbs(pcm.right);
      assert.ok(pkL <= 0.95 && pkR <= 0.95, `${item.id} peak exceeded 0.95 (${pkL}, ${pkR})`);

      const eL = rms(pcm.left);
      const eR = rms(pcm.right);
      assert.ok(eL > 1e-4 && eR > 1e-4, `${item.id} rendered too quiet (${eL}, ${eR})`);
    }
  });

  it("is strictly deterministic per seed and varies across different seeds", () => {
    const a = renderEarCandyPcm("noise_riser", { seed: 777, durationSec: 0.4, sampleRate: 24000 });
    const b = renderEarCandyPcm("noise_riser", { seed: 777, durationSec: 0.4, sampleRate: 24000 });
    const c = renderEarCandyPcm("noise_riser", { seed: 999, durationSec: 0.4, sampleRate: 24000 });

    assert.deepEqual(a.left, b.left);
    assert.deepEqual(a.right, b.right);

    let diffCount = 0;
    for (let i = 0; i < a.left.length; i++) {
      if (Math.abs(a.left[i] - c.left[i]) > 1e-6) diffCount++;
    }
    assert.ok(diffCount > a.left.length * 0.5, "different seeds should produce distinct takes");
  });

  it("maintains seamless loop continuity across all 6 ambience beds", () => {
    const ambiences = EAR_CANDY_CATALOG.filter((d) => d.group === "ambience");
    assert.equal(ambiences.length, 6);

    for (const item of ambiences) {
      const pcm = renderEarCandyPcm(item.id, { seed: 19, durationSec: 1.0, sampleRate: 24000 });
      const n = pcm.left.length;
      const seamJumpL = Math.abs(pcm.left[0] - pcm.left[n - 1]);
      const seamJumpR = Math.abs(pcm.right[0] - pcm.right[n - 1]);
      assert.ok(seamJumpL < 0.15, `${item.id} left loop seam jump too large: ${seamJumpL}`);
      assert.ok(seamJumpR < 0.15, `${item.id} right loop seam jump too large: ${seamJumpR}`);

      // Head and tail energy should both be alive (no fade-to-zero gap at loop wrap)
      const headRms = rms(pcm.left.subarray(0, 2000));
      const tailRms = rms(pcm.left.subarray(n - 2000, n));
      assert.ok(headRms > 1e-3 && tailRms > 1e-3, `${item.id} loop edges lost energy`);
    }
  });

  it("wraps PCM cleanly into a Web Audio AudioBuffer and rejects unknown ids", () => {
    const ctx = makeMockAudioContext(44100);
    const buf = renderEarCandyAudioBuffer(ctx, "wood_knock", { seed: 5, durationSec: 0.25 });
    assert.equal(buf.numberOfChannels, 2);
    assert.equal(buf.sampleRate, 44100);
    assert.equal(buf.length, Math.round(0.25 * 44100));
    assert.ok(maxAbs(buf.getChannelData(0)) > 0.1);
    assert.throws(() => renderEarCandyPcm("not_a_real_design"), /Unknown ear-candy/);
  });
});

describe("Sample Crate Transient Slicer", () => {
  it("detects exact synthetic transient pulses at 0.0s, 0.5s, 1.0s, and 1.5s", () => {
    const sr = 48000;
    const totalSec = 2.0;
    const buf = new Float32Array(sr * totalSec);
    const hitTimes = [0.0, 0.5, 1.0, 1.5];

    // Synthesize 4 crisp decaying percussive hits (alternating low thump and bright click)
    for (let h = 0; h < hitTimes.length; h++) {
      const start = Math.round(hitTimes[h] * sr);
      const len = Math.round(0.14 * sr);
      const freq = h % 2 === 0 ? 180 : 2800;
      for (let i = 0; i < len && start + i < buf.length; i++) {
        const t = i / sr;
        const env = Math.exp(-t * 36);
        buf[start + i] += Math.sin(2 * Math.PI * freq * t) * env * 0.85;
      }
    }

    const slices = sliceAudioTransients(buf, sr, { minSliceMs: 80, sensitivity: 0.5, maxSlices: 16 });
    assert.equal(slices.length, 4, `expected 4 slices, got ${slices.length}: ${JSON.stringify(slices)}`);

    for (let i = 0; i < 4; i++) {
      const s = slices[i];
      assert.equal(s.index, i);
      assert.ok(Math.abs(s.startSec - hitTimes[i]) < 0.02, `slice ${i} startSec ${s.startSec} too far from ${hitTimes[i]}`);
      assert.ok(s.endSample > s.startSample);
      assert.ok(s.peakDb > -6 && s.peakDb <= 0.1);
      assert.ok(s.brightness >= 0 && s.brightness <= 1);
    }

    // Brighter hits (2800 Hz at indices 1, 3) must measure higher spectral brightness than dark hits (180 Hz at indices 0, 2)
    assert.ok(slices[1].brightness > slices[0].brightness + 0.15, "bright slice should have higher brightness than dark slice");
    assert.ok(slices[3].brightness > slices[2].brightness + 0.15);
  });

  it("caps slices to maxSlices and returns empty array for silence", () => {
    const sr = 24000;
    const silent = new Float32Array(sr);
    assert.deepEqual(sliceAudioTransients(silent, sr), []);

    const dense = new Float32Array(sr * 2);
    for (let h = 0; h < 10; h++) {
      const st = Math.round(h * 0.18 * sr);
      for (let i = 0; i < 600 && st + i < dense.length; i++) {
        dense[st + i] = Math.sin(2 * Math.PI * 900 * (i / sr)) * Math.exp(-(i / sr) * 60) * 0.8;
      }
    }
    const capped = sliceAudioTransients(dense, sr, { minSliceMs: 80, sensitivity: 0.6, maxSlices: 5 });
    assert.equal(capped.length, 5);
    for (let i = 1; i < capped.length; i++) {
      assert.ok(capped[i].startSample > capped[i - 1].startSample);
    }
  });
});

describe("Sol4 Atmosphere XY, Orbit & Macro Binds", () => {
  it("interpolates corners accurately via xyToAtmosphere", () => {
    assert.deepEqual([...ATMOSPHERE_MACROS], ["tension", "scatter", "diffuse"]);

    const intimate = xyToAtmosphere(0, 0);
    assert.equal(intimate.dominant, "intimate");
    assert.equal(intimate.tension, ATMOSPHERE_CORNERS.intimate.tension);
    assert.equal(intimate.scatter, ATMOSPHERE_CORNERS.intimate.scatter);
    assert.equal(intimate.diffuse, ATMOSPHERE_CORNERS.intimate.diffuse);

    const driving = xyToAtmosphere(1, 0);
    assert.equal(driving.dominant, "driving");
    assert.equal(driving.tension, ATMOSPHERE_CORNERS.driving.tension);

    const dreamy = xyToAtmosphere(0, 1);
    assert.equal(dreamy.dominant, "dreamy");
    assert.equal(dreamy.diffuse, ATMOSPHERE_CORNERS.dreamy.diffuse);

    const explosive = xyToAtmosphere(1, 1);
    assert.equal(explosive.dominant, "explosive");
    assert.equal(explosive.tension, ATMOSPHERE_CORNERS.explosive.tension);

    const center = xyToAtmosphere(0.5, 0.5);
    const avgTension = (
      ATMOSPHERE_CORNERS.intimate.tension +
      ATMOSPHERE_CORNERS.driving.tension +
      ATMOSPHERE_CORNERS.dreamy.tension +
      ATMOSPHERE_CORNERS.explosive.tension
    ) / 4;
    assert.ok(Math.abs(center.tension - avgTension) < 1e-3);

    // Clamping out-of-range coordinates
    const clamped = xyToAtmosphere(-5, 9);
    assert.equal(clamped.x, 0);
    assert.equal(clamped.y, 1);
  });

  it("maps atmosphere macros into musical DSP deltas via computeAtmosphereDsp", () => {
    const dspIntimate = computeAtmosphereDsp(xyToAtmosphere(0, 0));
    const dspDriving = computeAtmosphereDsp(xyToAtmosphere(1, 0));
    const dspDreamy = computeAtmosphereDsp(xyToAtmosphere(0, 1));
    const dspExplosive = computeAtmosphereDsp({ x: 1, y: 1 });

    assert.ok(dspDriving.drive > dspIntimate.drive);
    assert.ok(dspDriving.brightness > dspIntimate.brightness);
    assert.ok(dspDriving.dynamicsPunch > dspIntimate.dynamicsPunch);

    assert.ok(dspDreamy.reverbWet > dspIntimate.reverbWet);
    assert.ok(dspDreamy.stereoWidth > dspIntimate.stereoWidth);
    assert.ok(dspDreamy.chorusWet > dspIntimate.chorusWet);

    assert.ok(dspExplosive.drive > dspDreamy.drive);
    assert.ok(dspExplosive.delayWet > dspIntimate.delayWet);

    for (const d of [dspIntimate, dspDriving, dspDreamy, dspExplosive]) {
      for (const k of ["brightness", "drive", "stereoWidth", "reverbWet", "delayWet", "chorusWet", "dynamicsPunch"]) {
        assert.ok(Number.isFinite(d[k]), `DSP field ${k} not finite`);
      }
    }
  });

  it("steps smooth bounded motion in stepOrbit across breathe, orbit, drift, and still modes", () => {
    for (const mode of ["breathe", "orbit", "drift"]) {
      const pts = [0, 0.7, 1.4, 2.3, 3.8].map((t) => stepOrbit(t, mode, 0.35));
      for (const p of pts) {
        assert.equal(p.mode, mode);
        assert.ok(p.x >= 0 && p.x <= 1);
        assert.ok(p.y >= 0 && p.y <= 1);
        assert.ok(p.tension >= 0 && p.tension <= 1);
      }
      assert.notEqual(pts[0].x, pts[2].x);
    }

    const s0 = stepOrbit(0, "still", 0.5, { centerX: 0.3, centerY: 0.7 });
    const s1 = stepOrbit(10, "still", 0.5, { centerX: 0.3, centerY: 0.7 });
    assert.equal(s0.x, 0.3);
    assert.equal(s0.y, 0.7);
    assert.equal(s1.x, 0.3);
    assert.equal(s1.y, 0.7);
  });

  it("evaluates Sentinel-style macro binds across linear, exp, log, smooth, and inverted curves", () => {
    const binds = [
      { targetLayerId: "keys", param: "tone", min: 0.2, max: 0.9, curve: "linear" },
      { targetLayerId: "keys", param: "drive", min: 0.0, max: 1.0, curve: "exp" },
      { targetLayerId: "pad", param: "reverb", min: 0.0, max: 1.0, curve: "log" },
      { targetLayerId: "bass", param: "cutoff", min: 1.0, max: 0.2, curve: "linear" },
    ];

    const at0 = evaluateMacroBinds(0, binds);
    assert.equal(at0.length, 4);
    assert.equal(at0[0].value, 0.2);
    assert.equal(at0[1].value, 0);
    assert.equal(at0[2].value, 0);
    assert.equal(at0[3].value, 1.0);

    const at1 = evaluateMacroBinds(1, binds);
    assert.equal(at1[0].value, 0.9);
    assert.equal(at1[1].value, 1);
    assert.equal(at1[2].value, 1);
    assert.equal(at1[3].value, 0.2);

    const atHalf = evaluateMacroBinds(0.5, binds);
    assert.equal(atHalf[0].value, 0.55);
    assert.ok(atHalf[1].value < 0.5, `exp curve at 0.5 should be < 0.5, got ${atHalf[1].value}`);
    assert.ok(atHalf[2].value > 0.5, `log curve at 0.5 should be > 0.5, got ${atHalf[2].value}`);
    assert.equal(atHalf[3].value, 0.6);
  });
});

describe("Sol4 Context Preview & Scoped Mutate", () => {
  it("builds in-key, tempo-accurate context previews for melodic, bass, and drum roles", () => {
    const irFast = { key: "F# minor", tempo: 140, meter: "4/4" };
    const irSlow = { key: "F# minor", tempo: 70, meter: "4/4" };

    for (const [role, instrument] of [["keys", "piano"], ["guitar", "postpunk_guitar"], ["lead", "violin"], ["bass", "synthbass"]]) {
      const fast = buildContextPreviewNotes(irFast, { role, instrument, bars: 2 });
      const slow = buildContextPreviewNotes(irSlow, { role, instrument, bars: 2 });

      assert.equal(fast.kind, "notes");
      assert.equal(fast.key, "F# minor");
      assert.equal(fast.tempo, 140);
      assert.ok(fast.notes.length >= 4, `${role} should generate musical phrase`);
      assert.ok(Math.abs(slow.durationSec - fast.durationSec * 2) < 1e-3, "durationSec must scale inversely with tempo");

      for (const n of fast.notes) {
        assert.ok(isInScale(n.pitch, "F# minor"), `${role} pitch ${n.pitch} is out of key F# minor`);
        assert.ok(n.dur > 0 && n.vel >= 1 && n.vel <= 127);
        if (role === "bass") assert.ok(n.pitch <= 62, `bass pitch ${n.pitch} too high`);
      }
    }

    // Drums role returns drumHits instead of notes
    const drums = buildContextPreviewNotes({ key: "Eb major", tempo: 124, meter: "4/4" }, { role: "drums", drumKit: "house", bars: 1 });
    assert.equal(drums.kind, "drums");
    assert.equal(drums.notes.length, 0);
    assert.ok(drums.drumHits.length >= 8);
    assert.equal(drums.tempo, 124);
  });

  it("mutates sounds_only while keeping all notes, drumHits, locked layers, key, and tempo intact", () => {
    const ir = makeSampleSongIr();
    const snapshot = JSON.stringify(ir);

    const res = mutateSongScoped(ir, "sounds_only", 101);
    assert.equal(JSON.stringify(ir), snapshot, "input IR must never be mutated");
    assert.equal(res.ir.bpm, ir.bpm);
    assert.equal(res.ir.tempo, ir.tempo);
    assert.equal(res.ir.key, ir.key);
    assert.equal(res.ir.meter, ir.meter);

    // Locked layer must be byte-for-byte identical
    assert.deepEqual(res.ir.layers[0], ir.layers[0]);
    assert.ok(res.skipped.some((s) => s.layerId === "locked-lead"));

    // Unlocked layers swapped instruments/kits while preserving 100% of notes and drumHits
    assert.notEqual(res.ir.layers[1].instrument, ir.layers[1].instrument);
    assert.deepEqual(res.ir.layers[1].notes, ir.layers[1].notes);
    assert.notEqual(res.ir.layers[2].instrument, ir.layers[2].instrument);
    assert.deepEqual(res.ir.layers[2].notes, ir.layers[2].notes);
    assert.notEqual(res.ir.layers[3].drumKit, ir.layers[3].drumKit);
    assert.deepEqual(res.ir.layers[3].drumHits, ir.layers[3].drumHits);
    assert.ok(res.changes.length >= 4);
  });

  it("mutates controls_only while keeping notes, drumHits, instruments, kits, locked layers, key, and tempo intact", () => {
    const ir = makeSampleSongIr();
    const res = mutateSongScoped(ir, "controls_only", 202);

    assert.equal(res.ir.bpm, ir.bpm);
    assert.equal(res.ir.tempo, ir.tempo);
    assert.equal(res.ir.key, ir.key);
    assert.equal(res.ir.meter, ir.meter);
    assert.deepEqual(res.ir.layers[0], ir.layers[0]);

    for (let i = 1; i < ir.layers.length; i++) {
      assert.equal(res.ir.layers[i].instrument, ir.layers[i].instrument);
      assert.equal(res.ir.layers[i].drumKit, ir.layers[i].drumKit);
      assert.deepEqual(res.ir.layers[i].notes, ir.layers[i].notes);
      assert.deepEqual(res.ir.layers[i].drumHits, ir.layers[i].drumHits);
    }

    assert.ok(res.ir.atmosphere && typeof res.ir.atmosphere.tension === "number");
    assert.ok(res.changes.length >= 4);
  });

  it("mutates variation musically in-key while protecting locked layers, key, and tempo", () => {
    const ir = makeSampleSongIr();
    const resA = mutateSongScoped(ir, "variation", 303);
    const resB = mutateSongScoped(ir, "variation", 303);
    const resC = mutateSongScoped(ir, "variation", 909);

    // Deterministic per seed
    assert.deepEqual(resA.ir, resB.ir);
    assert.notDeepEqual(resA.ir, resC.ir);

    // Tempo, key, meter, and locked layer strictly untouched
    assert.equal(resA.ir.bpm, ir.bpm);
    assert.equal(resA.ir.tempo, ir.tempo);
    assert.equal(resA.ir.key, ir.key);
    assert.equal(resA.ir.meter, ir.meter);
    assert.deepEqual(resA.ir.layers[0], ir.layers[0]);

    // Every note in mutated unlocked melodic/bass layers stays strictly in D minor
    for (const idx of [1, 2]) {
      assert.ok(resA.ir.layers[idx].notes.length >= ir.layers[idx].notes.length);
      for (const n of resA.ir.layers[idx].notes) {
        assert.ok(isInScale(n.pitch, ir.key), `variation produced out-of-key pitch ${n.pitch} in ${ir.key}`);
      }
    }

    // Drums gained variation (velocity contour and/or ghost hits) while preserving core hits
    assert.ok(resA.ir.layers[3].drumHits.length >= ir.layers[3].drumHits.length);
    assert.ok(resA.changes.length >= 3);
  });
});
