// Vibe starters: every one is a complete, critic-clean song. Run: node --test tests/starters.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { STARTERS, buildStarter } from "../web/studio/starters.js";
import { normalize, critiqueSong, isDrums, sectionSpans } from "../web/studio/song_ir.js";

test("four starters with distinct ids, titles and tempos", () => {
  assert.deepEqual(STARTERS.map((s) => s.id), ["tokyo-rain", "kino-midnight", "stadium-90s", "midnight-lofi"]);
  assert.equal(new Set(STARTERS.map((s) => s.title)).size, 4);
  for (const s of STARTERS) assert.equal(s.tag.split(/\s+/).length, 2, `${s.id} mood tag is two words`);
  assert.equal(buildStarter("nope"), null);
});

for (const meta of STARTERS) {
  test(`${meta.id}: normalizes, has full layers, a rising arc and a clean critique`, () => {
    const ir = buildStarter(meta.id);
    assert.deepEqual(normalize(ir), ir, "already normalized");
    assert.equal(ir.bpm, meta.bpm);
    assert.equal(ir.key, meta.key);
    assert.ok(ir.layers.length >= 3);
    for (const l of ir.layers) assert.ok(isDrums(l) ? l.drumHits.length : l.notes.length, `${l.name} has events`);
    assert.ok(ir.layers.some(isDrums), "has drums");
    const spans = sectionSpans(ir);
    assert.deepEqual(spans.map((s) => s.name), ["Intro", "Verse", "Pre", "Chorus"]);
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i].energy > spans[i - 1].energy, "energy rises into the chorus");
    for (const s of spans) assert.ok(s.energy >= 0 && s.energy <= 100);
    const review = critiqueSong(ir);
    assert.equal(review.issues.filter((i) => i.severity === "error").length, 0, review.summary);
    assert.ok(review.score >= 80, review.summary);
  });
}

test("starters are deterministic", () => {
  for (const s of STARTERS) assert.deepEqual(buildStarter(s.id), buildStarter(s.id));
});
