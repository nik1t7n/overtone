// Tier 0 detection: which /api/vibe/capabilities answers mean "no audio engine, WebAudio DAW and AI producer only".
import test from "node:test";
import assert from "node:assert/strict";
import { isStandalone, stemCapabilities } from "../web/studio/stems.js";

test("standalone when the server says so or ACE Music is off", () => {
  assert.equal(isStandalone({ mode: "standalone" }), true);
  assert.equal(isStandalone({ acemusic: false, stems: false }), true);
  assert.equal(isStandalone({ mode: "studio", acemusic: true, cover: true }), false);
});

test("older engines without mode or acemusic fields stay in studio mode", () => {
  assert.equal(isStandalone({ stems: true, lego: true }), false);
  assert.equal(isStandalone(null), false);
});

test("an unreachable capabilities route falls back to standalone", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  try { assert.equal(isStandalone(await stemCapabilities(true)), true); }
  finally { globalThis.fetch = real; }
});
