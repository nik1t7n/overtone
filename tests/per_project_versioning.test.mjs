import test from "node:test";
import assert from "node:assert/strict";
import { VibeHistory, createSong } from "../web/studio/song_ir.js";

const mem = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test("each project starts its own independent v1, v2, v3 history", () => {
  const h = new VibeHistory(mem(), "k");
  h.commit(createSong({ title: "Song A", bpm: 100 }), "Init A");
  h.commit(createSong({ title: "Song A", bpm: 104 }), "Faster A");
  h.commit(createSong({ title: "Song A", bpm: 108 }), "Chorus A");
  assert.deepEqual(h.log().map((c) => c.v), ["v1", "v2", "v3"]);

  const pB = h.newBranch("Song B");
  assert.equal(h.version, null);
  h.commit(createSong({ title: "Song B", bpm: 128 }), "Init B");
  h.commit(createSong({ title: "Song B", bpm: 132 }), "Drop B");
  assert.deepEqual(h.log().map((c) => c.v), ["v1", "v2"]);
  assert.equal(h.commitOf("v1").ir.title, "Song B");
  assert.equal(h.commitOf("v3"), null, "Song A's v3 must not leak into Song B");

  // Asking to checkout a version that only exists in Song A stays safely inside Song B
  h.checkout(pB, "v3");
  assert.equal(h.working.title, "Song B");
  assert.equal(h.version, "v2");

  // Switching back to Song A restores Song A's own v1..v3 untouched
  h.checkout("main", null);
  assert.equal(h.working.title, "Song A");
  assert.equal(h.version, "v3");
  assert.equal(h.commitOf("v1").ir.bpm, 100);
});

test("duplicateProject starts cleanly at v1 and deleteProject never affects siblings", () => {
  const h = new VibeHistory(mem(), "k");
  h.commit(createSong({ title: "Alpha", bpm: 92 }), "A1");
  h.commit(createSong({ title: "Alpha", bpm: 96 }), "A2");
  const copyId = h.duplicateProject("main", { fromV: "v1", title: "Alpha Alt" });
  assert.deepEqual(h.log(copyId).map((c) => c.v), ["v1"]);
  assert.equal(h.commitOf("v1", copyId).ir.bpm, 92);

  h.deleteProject("main");
  assert.equal(h.branch, copyId);
  assert.equal(h.commitOf("v1").ir.title, "Alpha Alt");
});

test("legacy v1 flat localStorage history migrates cleanly to per-project v1..vK", () => {
  const store = mem();
  const sA1 = createSong({ title: "Legacy A", bpm: 95 });
  const sA2 = createSong({ title: "Legacy A", bpm: 99 });
  const sB1 = createSong({ title: "Legacy B", bpm: 124 });
  const legacy = {
    seq: 3,
    commits: {
      v1: { v: "v1", n: 1, branch: "main", parent: null, message: "A1", at: 1000, ir: sA1, renders: [] },
      v2: { v: "v2", n: 2, branch: "main", parent: "v1", message: "A2", at: 2000, ir: sA2, renders: [] },
      v3: { v: "v3", n: 3, branch: "track-1", parent: null, message: "B1", at: 3000, ir: sB1, renders: [] },
    },
    branches: {
      main: { head: "v2", from: null, label: "Legacy A", updatedAt: 2000 },
      "track-1": { head: "v3", from: null, label: "Legacy B", updatedAt: 3000 },
    },
    current: { branch: "track-1", v: "v3" },
    working: sB1,
    chat: [],
  };
  store.setItem("k", JSON.stringify(legacy));

  const h = new VibeHistory(store, "k");
  assert.equal(h.branch, "track-1");
  assert.equal(h.version, "v1");
  assert.deepEqual(h.log("track-1").map((c) => c.v), ["v1"]);
  assert.equal(h.commitOf("v1", "track-1").ir.title, "Legacy B");
  assert.deepEqual(h.log("main").map((c) => c.v), ["v1", "v2"]);
  assert.equal(h.commitOf("v2", "main").ir.bpm, 99);
});
