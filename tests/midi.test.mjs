// SMF export: node --test test/midi.test.mjs
// The verifier below parses the file byte by byte and rejects anything a strict MIDI reader would: wrong chunk
// lengths, overlong or unterminated VLQs, running status, data bytes >= 0x80, events after End of Track, a missing
// End of Track, trailing bytes, a track count that does not match the header, and notes that never end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeMidi, midiBlob, GM_PROGRAM_MAP, GM_DRUM_MAP, PPQ, keySignature } from "../web/studio/midi.js";
import { INSTRUMENTS } from "../web/studio/sound.js";
import { DRUM_VOICES } from "../web/studio/drums.js";

function parseSmf(bytes) {
  assert.ok(bytes instanceof Uint8Array, "encodeMidi must return a Uint8Array");
  let p = 0;
  const need = (n) => assert.ok(p + n <= bytes.length, `truncated at byte ${p}`);
  const u8 = () => { need(1); return bytes[p++]; };
  const u16 = () => (u8() << 8) | u8();
  const u32 = () => ((u8() << 24) >>> 0) + (u8() << 16) + (u8() << 8) + u8();
  const tag = () => { need(4); const s = String.fromCharCode(...bytes.slice(p, p + 4)); p += 4; return s; };
  const vlq = () => {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const b = u8();
      if (i === 0) assert.notEqual(b, 0x80, "VLQ with a leading zero group is not minimal");
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    assert.fail("VLQ longer than 4 bytes");
  };
  const data = () => { const b = u8(); assert.ok(b < 0x80, `data byte 0x${b.toString(16)} >= 0x80`); return b; };

  assert.equal(tag(), "MThd");
  assert.equal(u32(), 6, "MThd length");
  const format = u16(), ntrks = u16(), division = u16();
  assert.equal(format, 1);
  assert.ok(!(division & 0x8000), "division must be ticks per quarter");
  const tracks = [];
  for (let t = 0; t < ntrks; t++) {
    assert.equal(tag(), "MTrk", `track ${t} tag`);
    const len = u32(), end = p + len;
    assert.ok(end <= bytes.length, `track ${t} length runs past the file`);
    const events = [];
    let tick = 0, ended = false;
    while (p < end) {
      assert.ok(!ended, `track ${t}: events after End of Track`);
      tick += vlq();
      const status = u8();
      assert.ok(status & 0x80, `track ${t}: running status or stray data byte at ${p - 1}`);
      if (status === 0xff) {
        const type = u8(), n = vlq(); need(n);
        const d = bytes.slice(p, p + n); p += n;
        events.push({ tick, meta: type, data: d });
        if (type === 0x2f) { assert.equal(n, 0, "End of Track has length 0"); ended = true; }
      } else if (status === 0xf0 || status === 0xf7) {
        const n = vlq(); need(n); p += n; events.push({ tick, sysex: true });
      } else {
        const hi = status & 0xf0, ch = status & 0x0f;
        assert.ok(hi >= 0x80 && hi <= 0xe0, `track ${t}: unknown status 0x${status.toString(16)}`);
        const d = hi === 0xc0 || hi === 0xd0 ? [data()] : [data(), data()];
        events.push({ tick, status, type: hi, ch, d });
      }
    }
    assert.equal(p, end, `track ${t}: chunk length does not match its events`);
    assert.ok(ended, `track ${t}: no End of Track`);
    const last = events[events.length - 1];
    assert.equal(last.meta, 0x2f);
    tracks.push({ events, endTick: last.tick });
  }
  assert.equal(p, bytes.length, "trailing bytes after the last track");

  // Every Note On is matched by a Note Off on the same channel and key, with no second strike while it sounds.
  for (const [i, tr] of tracks.entries()) {
    const sounding = new Map();
    for (const e of tr.events) {
      const isOn = e.type === 0x90 && e.d[1] > 0, isOff = e.type === 0x80 || (e.type === 0x90 && e.d[1] === 0);
      const k = `${e.ch}:${e.d?.[0]}`;
      if (isOn) { assert.ok(!sounding.has(k), `track ${i}: key ${k} struck again at ${e.tick} while sounding`); sounding.set(k, e.tick); }
      if (isOff) { assert.ok(sounding.has(k), `track ${i}: Note Off for silent key ${k} at ${e.tick}`); assert.ok(e.tick > sounding.get(k), "zero-length note"); sounding.delete(k); }
    }
    assert.equal(sounding.size, 0, `track ${i}: notes left hanging`);
  }
  return { format, ntrks, division, tracks };
}

const text = (d) => new TextDecoder().decode(d);
const metaOf = (tr, type) => tr.events.filter((e) => e.meta === type);
const chan = (tr, type) => tr.events.filter((e) => e.type === type);
const name = (tr) => text(metaOf(tr, 0x03)[0].data);
const notesOf = (tr) => {
  const out = [], open = new Map();
  for (const e of tr.events) {
    if (e.type === 0x90) open.set(e.d[0], e);
    if (e.type === 0x80) { const on = open.get(e.d[0]); out.push({ pitch: e.d[0], on: on.tick, off: e.tick, vel: on.d[1], ch: e.ch }); open.delete(e.d[0]); }
  }
  return out.sort((a, b) => a.on - b.on || a.pitch - b.pitch);
};

function song(extra = {}) {
  return {
    title: "Neon Rust", bpm: 120, key: "E minor", meter: "6/8",
    sections: [{ id: "a", name: "Verse", bars: 2 }, { id: "b", name: "Hook", bars: 2 }],
    layers: [
      { id: "lead", name: "Lead Gtr", role: "melody", instrument: "rock_guitar", volume: 0.8, notes: [
        { pitch: 64, start: 0, dur: 1, vel: 90 }, { pitch: 64, start: 1, dur: 1, vel: 100 }, // repeated, back to back
        { pitch: 67, start: 2, dur: 2, vel: 80 }, { pitch: 67, start: 3, dur: 2, vel: 70 }, // overlapping same pitch
        { pitch: 71, start: 2.5, dur: 0.5, vel: 60 }] },
      { id: "bass", name: "Reese", role: "bass", instrument: "reese", volume: 0.5, notes: [
        { pitch: 40, start: 0, dur: 3, vel: 110 }, { pitch: 43, start: 3, dur: 3, vel: 100 }] },
      { id: "drums", name: "Kit", role: "drums", drumKit: "metal", volume: 1, drumHits: [
        { step: 0, drum: "kick", vel: 120 }, { step: 6, drum: "snare", vel: 100 }, { step: 0, drum: "ch", vel: 70 }, { step: 12, drum: "crash", vel: 110 }] },
      { id: "fl", name: "Flute", role: "melody", instrument: "flute", muted: true, notes: [{ pitch: 76, start: 0, dur: 1, vel: 80 }] },
      { id: "stem-voc", name: "Vocal", sourceMode: "stem", stemUrl: "/stems/voc.ogg", duration: 12 },
    ],
    ...extra,
  };
}

test("maps cover every instrument in sound.js and every drum voice", () => {
  for (const i of INSTRUMENTS) assert.ok(Number.isInteger(GM_PROGRAM_MAP[i.id]) && GM_PROGRAM_MAP[i.id] >= 0 && GM_PROGRAM_MAP[i.id] < 128, i.id);
  assert.deepEqual(Object.keys(GM_PROGRAM_MAP).sort(), INSTRUMENTS.map((i) => i.id).sort());
  for (const v of DRUM_VOICES) assert.ok(GM_DRUM_MAP[v] >= 35 && GM_DRUM_MAP[v] <= 81, v);
  assert.deepEqual(GM_DRUM_MAP, { kick: 36, snare: 38, clap: 39, rim: 37, ch: 42, oh: 46, crash: 49, ride: 51, perc: 56, tom: 45 });
});

test("multi-layer song: conductor, programs, channels, notes and ticks", () => {
  const smf = parseSmf(encodeMidi(song()));
  assert.equal(smf.division, 480);
  assert.equal(smf.ntrks, 4, "conductor + lead + bass + drums (muted flute and stem skipped)");
  const [cond, lead, bass, drums] = smf.tracks;

  assert.equal(name(cond), "Neon Rust");
  assert.deepEqual([...metaOf(cond, 0x51)[0].data], [0x07, 0xa1, 0x20], "120 BPM = 500000 us per beat");
  assert.deepEqual([...metaOf(cond, 0x58)[0].data], [6, 3, 24, 8], "6/8");
  assert.deepEqual([...metaOf(cond, 0x59)[0].data], [1, 1], "E minor: 1 sharp, minor");
  assert.deepEqual(metaOf(cond, 0x06).map((e) => [e.tick, text(e.data)]), [[0, "Verse"], [2 * 3 * PPQ, "Hook"]]);
  assert.equal(cond.endTick, 4 * 3 * PPQ, "conductor ends at the song end (4 bars of 6/8)");
  assert.ok(cond.events.every((e) => e.meta !== undefined), "conductor holds only meta events");

  assert.deepEqual([name(lead), name(bass), name(drums)], ["Lead Gtr", "Reese", "Kit"]);
  assert.deepEqual(chan(lead, 0xc0).map((e) => [e.ch, e.d[0]]), [[0, 29]], "rock_guitar = GM 29 on channel 0");
  assert.deepEqual(chan(bass, 0xc0).map((e) => [e.ch, e.d[0]]), [[1, 39]], "reese = GM 39 on channel 1");
  assert.deepEqual(chan(lead, 0xb0).map((e) => e.d), [[7, 102]]);
  assert.deepEqual(chan(bass, 0xb0).map((e) => e.d), [[7, 64]]);
  assert.deepEqual(chan(drums, 0xb0).map((e) => [e.ch, ...e.d]), [[9, 7, 127]]);

  // Setup comes before the first note.
  for (const tr of [lead, bass, drums]) {
    const firstNote = tr.events.findIndex((e) => e.type === 0x90);
    assert.ok(tr.events.findIndex((e) => e.type === 0xb0) < firstNote && tr.events.findIndex((e) => e.meta === 0x03) < firstNote);
  }

  assert.deepEqual(notesOf(lead).map(({ pitch, on, off, vel }) => [pitch, on, off, vel]), [
    [64, 0, 480, 90], [64, 480, 960, 100],
    [67, 960, 1440, 80], // cut where the second strike of the same key begins
    [71, 1200, 1440, 60],
    [67, 1440, 2400, 70],
  ]);
  assert.deepEqual(notesOf(bass).map(({ pitch, on, off }) => [pitch, on, off]), [[40, 0, 1440], [43, 1440, 2880]]);

  const statuses = drums.events.filter((e) => e.status).map((e) => e.status);
  assert.ok(statuses.includes(0x99) && statuses.includes(0x89) && statuses.every((s) => (s & 0x0f) === 9), "drums on channel 10");
  assert.deepEqual(notesOf(drums).map(({ pitch, on, off, vel }) => [pitch, on, off, vel]), [
    [36, 0, 30, 120], [42, 0, 30, 70], [38, 720, 750, 100], [49, 1440, 1470, 110],
  ]);
});

test("repeated same-pitch notes: Note Off comes before Note On at the same tick", () => {
  const lead = parseSmf(encodeMidi(song())).tracks[1];
  const at480 = lead.events.filter((e) => e.tick === 480 && e.d?.[0] === 64);
  assert.deepEqual(at480.map((e) => e.type), [0x80, 0x90]);
  const at1440 = lead.events.filter((e) => e.tick === 1440 && e.status);
  assert.equal(at1440.findIndex((e) => e.type === 0x90), at1440.length - 1, "every Off at the tick precedes the On");
});

test("muted layers: skipped by default, exported with includeMuted; solo exports only soloed layers", () => {
  const all = parseSmf(encodeMidi(song(), { includeMuted: true }));
  assert.equal(all.ntrks, 5);
  const flute = all.tracks.find((t) => t.events.some((e) => e.meta === 0x03 && text(e.data) === "Flute"));
  assert.deepEqual(chan(flute, 0xc0).map((e) => e.d[0]), [73]);
  assert.equal(chan(flute, 0xc0)[0].ch, 2, "next free melodic channel");

  const s = song(); s.layers[1].solo = true;
  const solo = parseSmf(encodeMidi(s));
  assert.deepEqual(solo.tracks.slice(1).map(name), ["Reese"]);
  assert.equal(parseSmf(encodeMidi(s, { includeMuted: true })).ntrks, 5);
});

test("empty song and empty layers still give valid files", () => {
  for (const ir of [{}, { layers: [] }, null]) {
    const smf = parseSmf(encodeMidi(ir));
    assert.equal(smf.ntrks, 1);
    assert.ok(metaOf(smf.tracks[0], 0x51).length === 1 && metaOf(smf.tracks[0], 0x58).length === 1 && metaOf(smf.tracks[0], 0x59).length === 1);
  }
  const smf = parseSmf(encodeMidi({ layers: [{ id: "x", instrument: "sax", notes: [] }, { id: "d", role: "drums", drumHits: [] }] }));
  assert.equal(smf.ntrks, 3);
  assert.equal(chan(smf.tracks[1], 0x90).length + chan(smf.tracks[2], 0x90).length, 0);
});

test("more than 15 melodic layers wrap across channels and never land on the drum channel", () => {
  const layers = Array.from({ length: 20 }, (_, i) => ({ id: `l${i}`, instrument: "piano", notes: [{ pitch: 60, start: i, dur: 1, vel: 90 }] }));
  const smf = parseSmf(encodeMidi({ layers }));
  const chans = smf.tracks.slice(1).map((t) => chan(t, 0xc0)[0].ch);
  assert.deepEqual(chans.slice(0, 15), [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(chans.slice(15), [0, 1, 2, 3, 4]);
});

test("VLQ: large deltas round-trip exactly", () => {
  const starts = [0, 127 / PPQ, 128 / PPQ, 16383 / PPQ, 16384 / PPQ, 2000];
  const smf = parseSmf(encodeMidi({ layers: [{ id: "x", instrument: "piano", notes: starts.map((s, i) => ({ pitch: 40 + i, start: s, dur: 0.25, vel: 90 })) }] }));
  assert.deepEqual(notesOf(smf.tracks[1]).map((n) => n.on), [0, 127, 128, 16383, 16384, 960000]);
});

test("key signatures follow the parent major scale and keep the written spelling", () => {
  const cases = { "C major": [0, false], "A minor": [0, true], "F# major": [6, false], "Gb major": [-6, false], "Bb minor": [-5, true],
    "C# minor": [4, true], "Eb major": [-3, false], "D dorian": [0, false], "A mixolydian": [2, false], "F major": [-1, false], "B minor": [2, true] };
  for (const [k, [sf, minor]] of Object.entries(cases)) assert.deepEqual(keySignature(k), { sf, minor }, k);
  const smf = parseSmf(encodeMidi({ key: "Bb minor" }));
  assert.deepEqual([...metaOf(smf.tracks[0], 0x59)[0].data], [256 - 5, 1], "flats stored as a signed byte");
});

test("midiBlob wraps the same bytes as audio/midi", async () => {
  const blob = midiBlob(song());
  assert.equal(blob.type, "audio/midi");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), encodeMidi(song()));
});
