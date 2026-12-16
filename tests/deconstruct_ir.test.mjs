import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeconstructedSong, normalize, cleanXray, applyPatch, VibeHistory } from "../web/studio/song_ir.js";
import { buildUiManifest } from "../web/studio/manifest.js";
import { audioFileProblem, slugify, MAX_UPLOAD_BYTES } from "../web/studio/deconstruct_ui.js";

const STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"];
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

function sampleXray(over = {}) {
  return {
    version: 1,
    title: "Bi2 - Ee glaza",
    source_filename: "Bi2 - Ee glaza.mp3",
    duration_sec: 229.6,
    bpm: 120,
    key: "E minor",
    meter: "4/4",
    beat_offset_sec: 0.12,
    beats: Array.from({ length: 400 }, (_, i) => i * 0.5),
    sections: [
      { id: "intro", name: "Intro", label: "intro", bars: 8, start_sec: 0, end_sec: 16, energy: 35, chords: ["Em", "C", "G", "D"] },
      { id: "verse", name: "Verse", label: "verse", bars: 16, start_sec: 16, end_sec: 48, energy: 55, chords: ["Em", "C"] },
      { id: "chorus", name: "Chorus", label: "chorus", bars: 8, start_sec: 48, end_sec: 64, energy: 88, chords: ["G", "D", "Em", "C"] },
    ],
    chords_by_bar: [{ bar: 1, start_sec: 0.12, end_sec: 2.12, chord: "Em", bass: "E", confidence: 0.88 }],
    energy_curve: { points: 4, total: [0.18, 0.4, 0.92, 0.5], stems: { vocals: [0, 0.4, 0.9, 0.3], drums: [0.1, 0.6, 1, 0.5] } },
    stems: STEMS.map((name) => ({ name, ogg: `stems/${name}.ogg`, flac: `stems/${name}.flac`, peak_db: -2.1, rms_db: -18.4, active_ratio: name === "piano" ? 0.004 : 0.62 })),
    midi_layers: [
      { id: "midi-guitar", stem: "guitar", name: "Guitar (MIDI)", role: "chords", instrument: "postpunk_guitar", drumKit: null, notes: [{ pitch: 64, start: 0, dur: 1, vel: 92 }, { pitch: 67, start: 4, dur: 2, vel: 80 }], drumHits: [] },
      { id: "midi-drums", stem: "drums", name: "Drums (MIDI)", role: "drums", instrument: "drums", drumKit: "rock", notes: [], drumHits: [{ step: 0, drum: "kick", vel: 110 }, { step: 4, drum: "snare", vel: 100 }] },
    ],
    analysis: {
      backend: "music-flamingo", summary: "Melancholic alt-rock", why_it_hits: "The chorus lifts a minor sixth.",
      instrumentation: "Jangly guitars", arrangement_arc: "Slow build", production_secrets: "Doubled vocals", mood_tags: ["melancholic", "cinematic"], genre: "alternative rock",
    },
    dna_markdown: "---\nid: bi2-ee-glaza\n---\n# DNA",
    models_used: { stems: "bs-roformer", structure: "allin1", chords: "chroma", midi: "yourmt3", listener: "music-flamingo" },
    fallbacks: [],
    warnings: [],
    timing_sec: { total: 59.1 },
    ...over,
  };
}

const jobStems = (jid) => STEMS.map((name) => ({
  name, url: `/api/vibe/deconstruct/${jid}/stems/${name}`, flac_url: `/api/vibe/deconstruct/${jid}/stems/${name}?format=flac`,
  peak_db: -2.1, rms_db: -18.4, active_ratio: name === "piano" ? 0.004 : 0.62,
}));

test("buildDeconstructedSong: 6 audio stems first, then muted editable MIDI, meta from the X-Ray", () => {
  const song = buildDeconstructedSong(sampleXray(), jobStems("j1"), { jobId: "j1" });
  assert.equal(song.title, "Bi2 - Ee glaza");
  assert.equal(song.bpm, 120);
  assert.equal(song.key, "E minor");
  assert.equal(song.meter, "4/4");
  const stems = song.layers.filter((l) => l.sourceMode === "stem");
  assert.equal(stems.length, 6);
  assert.deepEqual(stems.map((l) => l.name), ["Vocals", "Drums", "Bass", "Guitar", "Piano", "Other"]);
  assert.deepEqual(song.layers.slice(0, 6).map((l) => l.sourceMode), Array(6).fill("stem"));
  const vocals = stems[0];
  assert.equal(vocals.kind, "stem");
  assert.equal(vocals.stemUrl, "/api/vibe/deconstruct/j1/stems/vocals");
  assert.equal(vocals.flacUrl, "/api/vibe/deconstruct/j1/stems/vocals?format=flac");
  assert.equal(vocals.stemName, "vocals");
  assert.equal(vocals.duration, 229.6);
  assert.equal(vocals.volume, 0.85);
  assert.equal(vocals.peakDb, -2.1);
  assert.equal(vocals.muted, false);
  assert.equal(stems.find((l) => l.stemName === "piano").muted, true, "a nearly silent stem starts muted");
  const midi = song.layers.slice(6);
  assert.deepEqual(midi.map((l) => l.id), ["midi-guitar", "midi-drums"]);
  for (const l of midi) { assert.equal(l.sourceMode, "draft"); assert.equal(l.muted, true); }
  assert.equal(midi[0].instrument, "postpunk_guitar");
  assert.equal(midi[0].notes.length, 2);
  assert.equal(midi[1].drumKit, "rock");
  assert.equal(midi[1].drumHits.length, 2);
  assert.deepEqual(song.sections.map((s) => [s.id, s.bars, s.energy]), [["intro", 8, 35], ["verse", 16, 55], ["chorus", 8, 88]]);
  assert.deepEqual(song.sections[0].chords, ["Em", "C", "G", "D"]);
});

test("buildDeconstructedSong: compact X-Ray kept, raw beat and per-bar lists dropped", () => {
  const song = buildDeconstructedSong(sampleXray({ fallbacks: [{ stage: "structure", from: "allin1", to: "librosa", reason: "allin1 missing" }] }), jobStems("j2"), { jobId: "j2" });
  const x = song.xray;
  assert.equal(x.jobId, "j2");
  assert.equal(x.sourceFilename, "Bi2 - Ee glaza.mp3");
  assert.equal(x.durationSec, 229.6);
  assert.equal(x.beatOffsetSec, 0.12);
  assert.equal(x.modelsUsed.stems, "bs-roformer");
  assert.deepEqual(x.fallbacks, [{ stage: "structure", from: "allin1", to: "librosa", reason: "allin1 missing" }]);
  assert.equal(x.analysis.why_it_hits, "The chorus lifts a minor sixth.");
  assert.deepEqual(x.analysis.mood_tags, ["melancholic", "cinematic"]);
  assert.deepEqual(x.energyCurve.total, [0.18, 0.4, 0.92, 0.5]);
  assert.deepEqual(x.sectionsSummary.map((s) => s.chords.join(" ")), ["Em C G D", "Em C", "G D Em C"]);
  assert.equal(x.dnaMarkdown.startsWith("---"), true);
  assert.equal(x.dnaSavedId, null);
  const json = JSON.stringify(x);
  assert.ok(!("beats" in x) && !json.includes("chords_by_bar"), "no raw beat grid in localStorage");
  assert.ok(json.length < 4000, `X-Ray stays compact (${json.length} bytes)`);
});

test("buildDeconstructedSong: stem urls from the job id when the job list is missing; defaults for an empty X-Ray", () => {
  const song = buildDeconstructedSong(sampleXray(), null, { jobId: "abc" });
  assert.equal(song.layers[0].stemUrl, "/api/vibe/deconstruct/abc/stems/vocals");
  const bare = buildDeconstructedSong({}, []);
  assert.equal(bare.title, "Deconstructed Track");
  assert.equal(bare.key, "A minor");
  assert.equal(bare.meter, "4/4");
  assert.ok(bare.xray, "an X-Ray object is always present");
});

test("buildDeconstructedSong: BPM clamped and MIDI rescaled so notes keep their audio time", () => {
  const raw = 119.63;
  const song = buildDeconstructedSong(sampleXray({ bpm: raw }), jobStems("j3"));
  assert.equal(song.bpm, 119.6);
  const n = song.layers.find((l) => l.id === "midi-guitar").notes[1];
  const secondsRaw = (4 * 60) / raw, secondsIr = (n.start * 60) / song.bpm;
  assert.ok(Math.abs(secondsRaw - secondsIr) < 1e-9, `note stays at ${secondsRaw}s (got ${secondsIr}s)`);
  assert.equal(buildDeconstructedSong(sampleXray({ bpm: 400 }), []).bpm, 220);
  assert.equal(buildDeconstructedSong(sampleXray({ bpm: 12 }), []).bpm, 40);
});

test("normalize and clone roundtrip the X-Ray, including a saved DNA id", () => {
  const song = buildDeconstructedSong(sampleXray(), jobStems("j4"), { jobId: "j4" });
  const saved = normalize({ ...song, xray: { ...song.xray, dnaSavedId: "bi2-ee-glaza" } });
  const again = normalize(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(again.xray, saved.xray);
  assert.equal(again.xray.dnaSavedId, "bi2-ee-glaza");
  assert.deepEqual(again.sections, saved.sections);
  // History keeps it through a commit and a checkout.
  const h = new VibeHistory(memory(), "t");
  h.commit(saved, "Deconstructed");
  const reloaded = new VibeHistory(h.storage, "t");
  assert.equal(reloaded.working.xray.dnaSavedId, "bi2-ee-glaza");
  // Song edits keep the X-Ray and each section's chords.
  const res = applyPatch(saved, { ops: [{ op: "set_section_energy", sectionId: "verse", energy: 60 }, { op: "edit_sections", action: "resize", sectionId: "chorus", bars: 4 }] });
  assert.equal(res.ir.xray.dnaSavedId, "bi2-ee-glaza");
  assert.deepEqual(res.ir.sections.find((s) => s.id === "chorus").chords, ["G", "D", "Em", "C"]);
});

test("a normal song carries no X-Ray and no section chords", () => {
  const ir = normalize({ title: "Plain", sections: [{ id: "a", name: "A", bars: 4 }], layers: [] });
  assert.equal("xray" in ir, false);
  assert.equal("chords" in ir.sections[0], false);
  assert.equal(cleanXray(null), null);
  assert.equal(cleanXray([1, 2]), null);
});

test("buildUiManifest reports the Deconstruct state", () => {
  const off = buildUiManifest({});
  assert.deepEqual(off.deconstruct, { available: false, stages: null, activeJob: false, hasXray: false, dnaSavedId: null });
  const stages = { stems: "bs-roformer", structure: "allin1", chords: "chroma", midi: "yourmt3", listener: "music-flamingo" };
  const on = buildUiManifest({ caps: { deconstruct: true, deconstruct_stages: stages }, deconstructActive: true, xray: { dnaSavedId: "bi2-ee-glaza" } });
  assert.deepEqual(on.deconstruct, { available: true, stages, activeJob: true, hasXray: true, dnaSavedId: "bi2-ee-glaza" });
});

test("audio file checks run before any upload", () => {
  assert.equal(audioFileProblem({ name: "song.mp3", type: "audio/mpeg", size: 1000 }), null);
  assert.equal(audioFileProblem({ name: "Song.AIFF", type: "", size: 1000 }), null);
  assert.equal(audioFileProblem({ name: "noext", type: "audio/wav", size: 1000 }), null);
  assert.match(audioFileProblem({ name: "notes.pdf", type: "application/pdf", size: 1000 }), /not supported/);
  assert.match(audioFileProblem({ name: "big.wav", type: "audio/wav", size: MAX_UPLOAD_BYTES + 1 }), /80 MB/);
  assert.match(audioFileProblem({ name: "empty.wav", type: "audio/wav", size: 0 }), /empty/);
  assert.equal(slugify("Bi-2 - Ee Glaza!"), "bi-2-ee-glaza");
  assert.equal(slugify("Café del Mar"), "cafe-del-mar");
  assert.ok(slugify("x".repeat(80)).length <= 48);
});
