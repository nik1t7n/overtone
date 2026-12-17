// FX Chain Presets, Partial Presets, Parameter Locks & Spectrum Analyzer tests:
// node --test tests/fx_chains.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FX_DEFAULTS,
  BUS_DEFAULTS,
  REVERB_TYPES,
  normalizeFx,
  resolveFx,
  normalizeBus,
} from "../web/studio/dsp.js";
import {
  FX_CHAINS,
  FX_CHAIN_MAP,
  FX_CATEGORIES,
  FX_SCOPES,
  FX_PARAM_BOUNDS,
  getFxChain,
  listFxChains,
  applyFxChain,
  randomizeLockedFx,
  isParamLocked,
  toggleParamLock,
  fxChainsCatalogForPrompt,
  createSpectrumAnalyzer,
} from "../web/studio/fx_chains.js";

const EXPECTED_IDS = [
  "kino_post_punk",
  "radwimps_hall",
  "lofi_cassette",
  "studio_punch_drums",
  "gated_80s_snare",
  "warm_tube_bass",
  "shoegaze_wash",
  "bedroom_indie_tape",
  "clean_studio_polish",
  "telephone_radio",
  "wide_synth_air",
  "crunch_rock_amp",
  "intimate_felt",
  "dark_club_glue",
  "vintage_vinyl_bus",
  "modern_bright_master",
];

test("FX_CHAINS defines all 16 required presets strictly matching dsp.js schemas and bounds", () => {
  assert.equal(FX_CHAINS.length, 16);
  const ids = FX_CHAINS.map((c) => c.id);
  assert.equal(new Set(ids).size, 16, "All chain IDs must be unique");
  for (const id of EXPECTED_IDS) {
    assert.ok(FX_CHAIN_MAP[id], `Missing expected FX chain preset: ${id}`);
  }

  const validFxKeys = new Set(Object.keys(FX_DEFAULTS));
  const validCats = new Set(FX_CATEGORIES);

  for (const chain of FX_CHAINS) {
    assert.ok(typeof chain.name === "string" && chain.name.length > 0);
    assert.ok(validCats.has(chain.category), `Invalid category ${chain.category} on ${chain.id}`);
    assert.ok(typeof chain.summary === "string" && chain.summary.length > 8);
    assert.ok(!chain.summary.includes("\u2014"), `No em dash allowed in ${chain.id}`);
    assert.ok(chain.fx && typeof chain.fx === "object");
    assert.ok(chain.tone && typeof chain.tone === "object");

    // Every FX key must exist in dsp.js FX_DEFAULTS and lie strictly inside bounds
    for (const [k, v] of Object.entries(chain.fx)) {
      assert.ok(validFxKeys.has(k), `Unknown dsp.js FX key "${k}" in ${chain.id}`);
      const bound = FX_PARAM_BOUNDS[k];
      if (bound.values) {
        assert.ok(REVERB_TYPES.includes(v), `Invalid reverbType "${v}" in ${chain.id}`);
      } else {
        assert.equal(typeof v, "number");
        assert.ok(v >= bound.min && v <= bound.max, `${chain.id}.${k}=${v} out of [${bound.min}, ${bound.max}]`);
      }
    }

    // Round-trip through dsp.js normalizeFx() must be bit-identical
    assert.deepEqual(normalizeFx(chain.fx), { ...chain.fx }, `${chain.id}.fx round-trips cleanly via dsp.js normalizeFx`);

    // Tone view matches resolved fx
    const resolved = resolveFx(chain.fx);
    for (const [tk, tv] of Object.entries(chain.tone)) {
      assert.equal(tv, resolved[tk], `${chain.id}.tone.${tk} matches resolveFx(chain.fx).${tk}`);
    }

    // Master presets include canonical MasterBus settings validated by dsp.js normalizeBus()
    if (chain.category === "master") {
      assert.ok(chain.bus && typeof chain.bus === "object", `Master chain ${chain.id} must define bus settings`);
      for (const bk of Object.keys(BUS_DEFAULTS)) {
        assert.ok(chain.bus[bk] >= 0 && chain.bus[bk] <= 100);
      }
      assert.deepEqual(normalizeBus(chain.bus), { ...chain.bus });
    }
  }
});

test("applyFxChain supports Sentinel-style partial scopes (space_only, eq_only, color_only, all)", () => {
  const baseLayer = {
    id: "lead-gtr",
    name: "Lead Guitar",
    fx: normalizeFx({
      drive: 0.62,
      eqLow: 3.0,
      eqMid: -2.0,
      eqHigh: 1.5,
      tone: 0.42,
      punch: 0.4,
      comp: 0.35,
      lofi: 0.2,
      sustain: 0.65,
      reverb: 0.05,
      reverbType: "room",
      delay: 0.0,
      chorus: 0.0,
      width: 0.9,
      pan: -0.35,
    }),
  };

  // space_only keeps EQ, tone, drive, punch, comp, lofi, sustain, and pan intact
  const spaceApplied = applyFxChain(baseLayer, "kino_post_punk", { scope: "space_only" });
  const spaceFx = resolveFx(spaceApplied.fx);
  const chainFx = resolveFx(getFxChain("kino_post_punk").fx);

  assert.equal(spaceFx.reverb, chainFx.reverb);
  assert.equal(spaceFx.reverbType, chainFx.reverbType);
  assert.equal(spaceFx.delay, chainFx.delay);
  assert.equal(spaceFx.chorus, chainFx.chorus);
  assert.equal(spaceFx.width, chainFx.width);

  assert.equal(spaceFx.drive, 0.62, "space_only must keep existing drive");
  assert.equal(spaceFx.eqLow, 3.0, "space_only must keep existing eqLow");
  assert.equal(spaceFx.eqMid, -2.0, "space_only must keep existing eqMid");
  assert.equal(spaceFx.eqHigh, 1.5, "space_only must keep existing eqHigh");
  assert.equal(spaceFx.tone, 0.42, "space_only must keep existing tone");
  assert.equal(spaceFx.punch, 0.4, "space_only must keep existing punch");
  assert.equal(spaceFx.lofi, 0.2, "space_only must keep existing lofi");
  assert.equal(spaceFx.pan, -0.35, "space_only must keep existing pan");

  // Original layer is untouched (pure update by default)
  assert.equal(resolveFx(baseLayer.fx).chorus, 0);

  // eq_only updates only EQ + tone
  const eqApplied = applyFxChain(baseLayer, "telephone_radio", { scope: "eq_only" });
  const eqFx = resolveFx(eqApplied.fx);
  const radioFx = resolveFx(getFxChain("telephone_radio").fx);
  assert.equal(eqFx.eqLow, radioFx.eqLow);
  assert.equal(eqFx.eqMid, radioFx.eqMid);
  assert.equal(eqFx.eqHigh, radioFx.eqHigh);
  assert.equal(eqFx.tone, radioFx.tone);
  assert.equal(eqFx.drive, 0.62);
  assert.equal(eqFx.reverb, 0.05);

  // color_only updates drive, punch, comp, lofi, sustain only
  const colorApplied = applyFxChain(baseLayer, "lofi_cassette", { scope: "color_only" });
  const colorFx = resolveFx(colorApplied.fx);
  const lofiFx = resolveFx(getFxChain("lofi_cassette").fx);
  assert.equal(colorFx.drive, lofiFx.drive);
  assert.equal(colorFx.lofi, lofiFx.lofi);
  assert.equal(colorFx.punch, lofiFx.punch);
  assert.equal(colorFx.eqLow, 3.0);
  assert.equal(colorFx.reverb, 0.05);

  // Full scope preserves user pan unless resetPan is requested
  const allKeepPan = applyFxChain(baseLayer, "shoegaze_wash");
  assert.equal(resolveFx(allKeepPan.fx).pan, -0.35);
  const allResetPan = applyFxChain(baseLayer, "shoegaze_wash", { resetPan: true });
  assert.equal(resolveFx(allResetPan.fx).pan, 0);

  assert.throws(() => applyFxChain(baseLayer, "nonexistent_chain"), /Unknown FX chain/);
  assert.throws(() => applyFxChain(baseLayer, "kino_post_punk", { scope: "bogus" }), /Unknown FX scope/);
});

test("Parameter Locks prevent overwrite during applyFxChain and randomizeLockedFx", () => {
  let layer = {
    id: "synth-lead",
    name: "Synth Lead",
    fx: normalizeFx({
      drive: 0.51,
      reverb: 0.77,
      reverbType: "gated",
      eqLow: 4.5,
      chorus: 0.12,
      tone: 0.33,
    }),
    paramLocks: { drive: true, reverb: true, reverbType: true },
  };

  assert.equal(isParamLocked(layer, "drive"), true);
  assert.equal(isParamLocked(layer, "chorus"), false);
  layer = toggleParamLock(layer, "eqLow", true);
  assert.equal(isParamLocked(layer, "eqLow"), true);

  // applyFxChain must never touch locked params
  const afterPreset = applyFxChain(layer, "wide_synth_air");
  const afterPresetFx = resolveFx(afterPreset.fx);
  const airFx = resolveFx(getFxChain("wide_synth_air").fx);

  assert.equal(afterPresetFx.drive, 0.51, "Locked drive preserved");
  assert.equal(afterPresetFx.reverb, 0.77, "Locked reverb preserved");
  assert.equal(afterPresetFx.reverbType, "gated", "Locked reverbType preserved");
  assert.equal(afterPresetFx.eqLow, 4.5, "Locked eqLow preserved");
  assert.equal(afterPresetFx.chorus, airFx.chorus, "Unlocked chorus updated");
  assert.equal(afterPresetFx.width, airFx.width, "Unlocked width updated");

  // randomizeLockedFx must never touch locked params across many seeds and must keep unlocked params safe
  for (const seed of [1, 42, 999, "studio-seed-a", "studio-seed-b"]) {
    const randLayer = randomizeLockedFx(layer, seed);
    const fx = resolveFx(randLayer.fx);

    assert.equal(fx.drive, 0.51, `Seed ${seed}: locked drive preserved`);
    assert.equal(fx.reverb, 0.77, `Seed ${seed}: locked reverb preserved`);
    assert.equal(fx.reverbType, "gated", `Seed ${seed}: locked reverbType preserved`);
    assert.equal(fx.eqLow, 4.5, `Seed ${seed}: locked eqLow preserved`);

    // Safe musical bounds on unlocked params
    assert.ok(fx.chorus >= 0 && fx.chorus <= 0.55);
    assert.ok(fx.delay >= 0 && fx.delay <= 0.40);
    assert.ok(fx.tone >= 0.32 && fx.tone <= 0.76);
    assert.ok(fx.eqMid >= -3.0 && fx.eqMid <= 3.0);
    assert.ok(fx.eqHigh >= -3.0 && fx.eqHigh <= 3.5);
    assert.ok(fx.punch >= -0.35 && fx.punch <= 0.50);
    assert.ok(fx.comp >= 0 && fx.comp <= 0.45);
    assert.ok(fx.lofi >= 0 && fx.lofi <= 0.35);
    assert.ok(fx.width >= 0.75 && fx.width <= 1.45);
    assert.deepEqual(normalizeFx(randLayer.fx), randLayer.fx);
  }

  // Determinism check for identical seed
  const r1 = randomizeLockedFx(layer, 12345);
  const r2 = randomizeLockedFx(layer, 12345);
  const r3 = randomizeLockedFx(layer, 54321);
  assert.deepEqual(r1.fx, r2.fx);
  assert.notDeepEqual(r1.fx, r3.fx);
});

test("listFxChains filters by category and fxChainsCatalogForPrompt is concise with all 16 IDs", () => {
  assert.equal(listFxChains().length, 16);
  assert.equal(listFxChains("all").length, 16);
  const guitars = listFxChains("guitar");
  assert.ok(guitars.length >= 4);
  assert.ok(guitars.every((c) => c.category === "guitar"));
  assert.equal(listFxChains("master").length, 3);

  const catalog = fxChainsCatalogForPrompt();
  assert.ok(catalog.length < 1200, `Catalog should be compact, got ${catalog.length} chars`);
  assert.ok(!catalog.includes("\u2014"), "No em dashes in prompt catalog");
  for (const id of EXPECTED_IDS) {
    assert.ok(catalog.includes(id), `Catalog missing chain id ${id}`);
  }
});

test("createSpectrumAnalyzer renders 40 log-spaced bars + peak line with zero text clutter", () => {
  let fillCalls = 0;
  let strokeCalls = 0;
  let textCalls = 0;
  let lineToCalls = 0;

  const mockCtx = {
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    beginPath() {},
    roundRect() { fillCalls++; },
    fillRect() { fillCalls++; },
    fill() {},
    moveTo() {},
    lineTo() { lineToCalls++; },
    stroke() { strokeCalls++; },
    fillText() { textCalls++; },
    strokeText() { textCalls++; },
    createLinearGradient() { return { addColorStop() {} }; },
  };
  const mockCanvas = {
    width: 320,
    height: 72,
    clientWidth: 320,
    clientHeight: 72,
    getContext: (type) => (type === "2d" ? mockCtx : null),
  };
  let freqReadCount = 0;
  const mockAnalyser = {
    frequencyBinCount: 512,
    context: { sampleRate: 48000 },
    getByteFrequencyData(arr) {
      freqReadCount++;
      for (let i = 0; i < arr.length; i++) arr[i] = Math.round(180 * Math.exp(-i / 120));
    },
  };

  const spec = createSpectrumAnalyzer(mockAnalyser, mockCanvas, { bars: 40 });
  assert.equal(typeof spec.start, "function");
  assert.equal(typeof spec.stop, "function");
  assert.equal(typeof spec.resize, "function");
  assert.equal(typeof spec.destroy, "function");

  spec.renderFrame();
  assert.equal(freqReadCount, 1);
  assert.equal(fillCalls, 41, "1 baseline track + 40 spectrum bars");
  assert.equal(lineToCalls, 39, "Peak hold polyline connects 40 bar centers");
  assert.equal(strokeCalls, 1, "Single peak hold stroke");
  assert.equal(textCalls, 0, "Zero text clutter on spectrum canvas");

  spec.start();
  spec.stop();
  spec.resize();
  spec.destroy();
});

test("FX_SCOPES covers all dsp.js parameters cleanly", () => {
  const union = new Set([...FX_SCOPES.eq_only, ...FX_SCOPES.space_only, ...FX_SCOPES.color_only, "pan"]);
  assert.deepEqual([...union].sort(), Object.keys(FX_DEFAULTS).sort());
});
