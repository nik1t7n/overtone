// Pro studio export tests: node --test tests/export_pro.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import {
  crc32,
  buildZip,
  encodeWav16,
  makeSeamlessLoopPcm,
  buildAbletonAlsXml,
  exportAbletonAlsBytes,
  buildStemsZip,
  exportStemsZip,
} from "../web/studio/export_pro.js";

function sampleSongIr() {
  return {
    id: "midnight-drive",
    title: "Midnight Drive & Echoes",
    bpm: 118,
    key: "A minor",
    meter: "4/4",
    sections: [
      { id: "intro", name: "Intro", bars: 4, energy: 45, chords: ["Am", "F", "C", "G"] },
      { id: "verse", name: "Verse & Build", bars: 8, energy: 70, chords: ["Am", "G", "F", "E7"] },
      { id: "chorus", name: "Chorus <Big>", bars: 8, energy: 92, chords: ["F", "G", "Am", "C"] },
    ],
    layers: [
      {
        id: "guitar-lead",
        name: "Post-Punk Guitar",
        role: "melody",
        instrument: "postpunk_guitar",
        volume: 0.82,
        fx: { pan: -0.25, chorus: 0.7, reverb: 0.4 },
        notes: [
          { pitch: 69, start: 0, dur: 1.5, vel: 102 },
          { pitch: 72, start: 1.5, dur: 0.5, vel: 94 },
          { pitch: 69, start: 1.0, dur: 1.0, vel: 88 }, // overlaps first A4 to test overlap trim
          { pitch: 76, start: 4.0, dur: 2.0, vel: 110 },
        ],
      },
      {
        id: "drums-main",
        name: "Kit Drums",
        role: "drums",
        instrument: "drums",
        drumKit: "indie",
        volume: 0.9,
        drumHits: [
          { step: 0, drum: "kick", vel: 118 },
          { step: 2, drum: "ch", vel: 82 },
          { step: 4, drum: "snare", vel: 112 },
          { step: 6, drum: "oh", vel: 90 },
          { step: 8, drum: "clap", vel: 100 },
          { step: 10, drum: "rim", vel: 85 },
          { step: 12, drum: "tom", vel: 96 },
          { step: 14, drum: "perc", vel: 78, ratchet: 2 },
          { step: 16, drum: "crash", vel: 115 },
          { step: 20, drum: "ride", vel: 88 },
        ],
      },
      {
        id: "muted-pad",
        name: "Muted Pad",
        role: "chords",
        instrument: "juno",
        muted: true,
        volume: 0.5,
        notes: [{ pitch: 57, start: 0, dur: 4, vel: 80 }],
      },
      {
        id: "stem-vox",
        name: "Audio Stem",
        sourceMode: "stem",
        stemUrl: "/api/stems/vox.wav",
      },
    ],
  };
}

function inspectZipWithPython(zipBytes) {
  const script = `
import io, json, sys, zipfile
raw = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
    bad = zf.testzip()
    info = {}
    for zi in zf.infolist():
        data = zf.read(zi.filename)
        info[zi.filename] = {
            "size": len(data),
            "crc": zi.CRC,
            "compress_type": zi.compress_type,
            "head_hex": data[:16].hex(),
            "text": data.decode("utf-8", errors="replace") if zi.filename.endswith(".txt") else None,
        }
    print(json.dumps({"bad": bad, "files": info}))
`;
  const out = execFileSync("python3", ["-c", script], { input: Buffer.from(zipBytes) });
  return JSON.parse(out.toString("utf8"));
}

test("crc32 matches standard IEEE 802.3 test vector", () => {
  assert.equal(crc32("123456789"), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0x00000000);
});

test("buildZip emits valid RFC 1951 STORE archive verified by PK headers and Python zipfile", () => {
  const payloadA = new TextEncoder().encode("Overtone Pro Export\nLine 2");
  const payloadB = new Uint8Array([0, 1, 2, 3, 255, 128, 64, 32]);
  const zip = buildZip([
    { name: "notes/hello.txt", data: payloadA },
    { name: "bin/raw_bytes.dat", data: payloadB },
    { name: "unicode/cafe_track.txt", data: new TextEncoder().encode("ok") },
  ]);

  assert.ok(zip instanceof Uint8Array);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // Local file header magic PK\x03\x04
  assert.equal(view.getUint32(0, true), 0x04034b50);
  // End of central directory magic PK\x05\x06 at tail
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  // Entry count in EOCD
  assert.equal(view.getUint16(zip.length - 12, true), 3);

  const report = inspectZipWithPython(zip);
  assert.equal(report.bad, null, "Python zipfile.testzip() found no corrupt entries");
  assert.deepEqual(Object.keys(report.files).sort(), [
    "bin/raw_bytes.dat",
    "notes/hello.txt",
    "unicode/cafe_track.txt",
  ]);
  assert.equal(report.files["notes/hello.txt"].compress_type, 0);
  assert.equal(report.files["notes/hello.txt"].crc, crc32(payloadA));
  assert.equal(report.files["notes/hello.txt"].text, "Overtone Pro Export\nLine 2");
  assert.equal(report.files["bin/raw_bytes.dat"].crc, crc32(payloadB));
  assert.equal(report.files["bin/raw_bytes.dat"].head_hex, "00010203ff804020");
});

test("encodeWav16 writes compliant stereo 16-bit PCM RIFF/WAVE header and accurate samples", () => {
  const left = new Float32Array([0, 0.5, -0.5, 1.0, -1.0, 1.5, -2.0, Number.NaN]);
  const right = new Float32Array([0, -0.25, 0.25, -1.0, 1.0, 0.0, 0.0, 0.1]);
  const sr = 48000;
  const wav = encodeWav16(left, right, sr);

  assert.equal(wav.length, 44 + left.length * 4);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (off, len) => String.fromCharCode(...wav.slice(off, off + len));

  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(view.getUint32(4, true), 36 + left.length * 4);
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(ascii(12, 4), "fmt ");
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 2); // Stereo
  assert.equal(view.getUint32(24, true), sr);
  assert.equal(view.getUint32(28, true), sr * 4);
  assert.equal(view.getUint16(32, true), 4);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), "data");
  assert.equal(view.getUint32(40, true), left.length * 4);

  // Sample integrity checks (frame i starts at 44 + i * 4)
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), 0);
  assert.equal(view.getInt16(48, true), Math.round(0.5 * 32767));
  assert.equal(view.getInt16(50, true), Math.round(-0.25 * 32768));
  assert.equal(view.getInt16(56, true), 32767);
  assert.equal(view.getInt16(58, true), -32768);
  assert.equal(view.getInt16(64, true), 32767);  // clamped +1.5
  assert.equal(view.getInt16(68, true), -32768); // clamped -2.0
  assert.equal(view.getInt16(72, true), 0);      // NaN -> 0
});

test("makeSeamlessLoopPcm extracts pass #2 with smooth equal-power wrap continuity", async () => {
  const sampleRate = 44100;
  const onePassFrames = 4410; // 100 ms loop
  const totalFrames = onePassFrames * 2;

  // Simulate a 2-pass render where pass 1 + pass 2 have an asynchronous slow chorus + reverb tail
  const renderTwoPasses = (frames) => {
    assert.equal(frames, totalFrames);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const t = i / sampleRate;
      // Non-integer cycles per pass plus an accumulating tail creates a discontinuity without crossfade
      const tail = i < onePassFrames ? 0.15 * (i / onePassFrames) : 0.15 + 0.08 * ((i - onePassFrames) / onePassFrames);
      left[i] = 0.45 * Math.sin(2 * Math.PI * 223.7 * t) + tail;
      right[i] = 0.45 * Math.cos(2 * Math.PI * 311.3 * t) - tail;
    }
    return { left, right, sampleRate };
  };

  const rawTwoPass = renderTwoPasses(totalFrames);
  const loop = makeSeamlessLoopPcm(renderTwoPasses, onePassFrames, { sampleRate, crossfadeMs: 4 });

  assert.equal(loop.left.length, onePassFrames);
  assert.equal(loop.right.length, onePassFrames);
  assert.equal(loop.crossfadeFrames, Math.round(0.004 * sampleRate));

  // Interior of loop matches pass #2 verbatim (preserving ringing reverb/delay tail from pass #1)
  assert.equal(loop.left[0], rawTwoPass.left[onePassFrames]);
  assert.equal(loop.left[1000], rawTwoPass.left[onePassFrames + 1000]);
  assert.equal(loop.right[2000], rawTwoPass.right[onePassFrames + 2000]);

  // Wrap jump out[N-1] -> out[0] equals the exact continuous 1-sample derivative across the pass-1/pass-2 seam
  const continuousStepL = Math.abs(rawTwoPass.left[onePassFrames] - rawTwoPass.left[onePassFrames - 1]);
  const wrapStepL = Math.abs(loop.left[0] - loop.left[onePassFrames - 1]);
  const continuousStepR = Math.abs(rawTwoPass.right[onePassFrames] - rawTwoPass.right[onePassFrames - 1]);
  const wrapStepR = Math.abs(loop.right[0] - loop.right[onePassFrames - 1]);

  assert.ok(Math.abs(wrapStepL - continuousStepL) < 1e-6, "Left wrap step matches continuous derivative");
  assert.ok(Math.abs(wrapStepR - continuousStepR) < 1e-6, "Right wrap step matches continuous derivative");
  assert.ok(wrapStepL < 0.02, "No click discontinuity on left loop wrap");
  assert.ok(wrapStepR < 0.02, "No click discontinuity on right loop wrap");

  // Also works with async render function
  const asyncLoop = await makeSeamlessLoopPcm(async () => rawTwoPass, onePassFrames, { sampleRate });
  assert.equal(asyncLoop.left.length, onePassFrames);
  assert.equal(asyncLoop.left[onePassFrames - 1], loop.left[onePassFrames - 1]);

  // Throws RangeError if buffer is shorter than 2 passes
  assert.throws(() => makeSeamlessLoopPcm({ left: new Float32Array(100), right: new Float32Array(100) }, 100), RangeError);
});

test("buildAbletonAlsXml generates well-formed Ableton Live 11/12 XML with Tempo, Locators, melodic & GM drum tracks", () => {
  const ir = sampleSongIr();
  const xml = buildAbletonAlsXml(ir);

  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<Ableton MajorVersion="5" MinorVersion="11\.0_433"[^>]*Creator="Overtone"/);

  // Validate strict XML well-formedness & structure via Python ElementTree
  const py = `
import json, sys, xml.etree.ElementTree as ET
root = ET.fromstring(sys.stdin.read())
ls = root.find("LiveSet")
tempo = float(ls.find("./MasterTrack/DeviceChain/Mixer/Tempo/Manual").attrib["Value"])
num = int(ls.find("./MasterTrack/DeviceChain/Mixer/TimeSignature/TimeSignatures/RemoteableTimeSignature/Numerator").attrib["Value"])
den = int(ls.find("./MasterTrack/DeviceChain/Mixer/TimeSignature/TimeSignatures/RemoteableTimeSignature/Denominator").attrib["Value"])
loop_len = float(ls.find("./Transport/LoopLength").attrib["Value"])
locators = [
    {"name": l.find("Name").attrib["Value"], "time": float(l.find("Time").attrib["Value"])}
    for l in ls.findall("./Locators/Locators/Locator")
]
tracks = []
for t in ls.findall("./Tracks/MidiTrack"):
    name = t.find("./Name/EffectiveName").attrib["Value"]
    notes = []
    for kt in t.findall(".//KeyTrack"):
        midi_key = int(kt.find("MidiKey").attrib["Value"])
        for ev in kt.findall("./Notes/MidiNoteEvent"):
            notes.append({
                "key": midi_key,
                "time": float(ev.attrib["Time"]),
                "dur": float(ev.attrib["Duration"]),
                "vel": int(ev.attrib["Velocity"]),
            })
    tracks.append({"name": name, "notes": notes})
print(json.dumps({"tempo": tempo, "num": num, "den": den, "loop_len": loop_len, "locators": locators, "tracks": tracks}))
`;
  const parsed = JSON.parse(execFileSync("python3", ["-c", py], { input: xml, encoding: "utf8" }));

  assert.equal(parsed.tempo, 118);
  assert.equal(parsed.num, 4);
  assert.equal(parsed.den, 4);
  assert.equal(parsed.loop_len, 80); // (4 + 8 + 8) bars * 4 beats

  // Exact section locators including unescaped special characters
  assert.deepEqual(parsed.locators, [
    { name: "Intro", time: 0 },
    { name: "Verse & Build", time: 16 },
    { name: "Chorus <Big>", time: 48 },
  ]);

  // Only active melodic + drum layers included (muted pad & audio stem skipped)
  assert.equal(parsed.tracks.length, 2);
  assert.equal(parsed.tracks[0].name, "Post-Punk Guitar");
  assert.equal(parsed.tracks[1].name, "Kit Drums");

  // Melodic overlap trimmed cleanly: pitch 69 at t=0 trimmed from 1.5 -> 1.0 before second pitch 69 at t=1.0
  const a4Notes = parsed.tracks[0].notes.filter((n) => n.key === 69);
  assert.equal(a4Notes.length, 2);
  assert.equal(a4Notes[0].time, 0);
  assert.equal(a4Notes[0].dur, 1);
  assert.equal(a4Notes[1].time, 1);
  assert.equal(a4Notes[1].dur, 1);

  // All GM drum pitches mapped correctly (including 2-hit ratchet on perc=56)
  const drumKeys = new Set(parsed.tracks[1].notes.map((n) => n.key));
  for (const expectedKey of [36, 38, 39, 37, 42, 46, 49, 51, 56, 45]) {
    assert.ok(drumKeys.has(expectedKey), `Missing GM drum MIDI key ${expectedKey}`);
  }
  const percHits = parsed.tracks[1].notes.filter((n) => n.key === 56);
  assert.equal(percHits.length, 2, "Ratchet=2 produces two sub-hits");
  assert.equal(percHits[0].time, 3.5);
  assert.equal(percHits[1].time, 3.625);
});

test("buildAbletonAlsXml supports alias ir.tempo and drum layer.hits (hat/closed/openHat)", () => {
  const xml = buildAbletonAlsXml({
    title: "Alias Check",
    tempo: 134,
    meter: "3/4",
    sections: [{ name: "Loop", bars: 2 }],
    layers: [
      {
        id: "kit",
        name: "Drums",
        role: "drums",
        hits: [
          { step: 0, drum: "kick", vel: 120 },
          { step: 2, drum: "hat", vel: 80 },
          { step: 4, drum: "closed", vel: 85 },
          { step: 6, drum: "openHat", vel: 92 },
        ],
      },
    ],
  });

  assert.match(xml, /<Manual Value="134" \/>/);
  assert.match(xml, /<Numerator Value="3" \/>/);
  assert.match(xml, /<MidiKey Value="36" \/>/);
  assert.match(xml, /<MidiKey Value="42" \/>/);
  assert.match(xml, /<MidiKey Value="46" \/>/);
});

test("exportAbletonAlsBytes produces valid gzip archive decompressing to Ableton XML", async () => {
  const ir = sampleSongIr();
  const gz = await exportAbletonAlsBytes(ir);
  assert.ok(gz instanceof Uint8Array);
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);
  const inflated = gunzipSync(gz).toString("utf8");
  assert.equal(inflated, buildAbletonAlsXml(ir));
});

test("buildStemsZip and exportStemsZip bundle WAV stems, song.mid, project.als, and README.txt", async () => {
  const ir = sampleSongIr();
  const frames = 256;
  const sine = new Float32Array(frames).map((_, i) => Math.sin(i * 0.1) * 0.4);
  const renderedLayers = [
    { id: "guitar-lead", name: "Post-Punk Guitar", left: sine, right: sine, sampleRate: 44100 },
    { id: "drums-main", name: "Kit Drums", left: sine, right: sine, sampleRate: 44100 },
  ];

  // Sync buildStemsZip with MIDI
  const syncZip = buildStemsZip(ir, renderedLayers, { includeMidi: true, sampleRate: 44100 });
  const syncReport = inspectZipWithPython(syncZip);
  assert.equal(syncReport.bad, null);
  assert.ok("01_post_punk_guitar.wav" in syncReport.files);
  assert.ok("02_kit_drums.wav" in syncReport.files);
  assert.ok("song.mid" in syncReport.files);
  assert.ok("README.txt" in syncReport.files);
  assert.equal(syncReport.files["01_post_punk_guitar.wav"].head_hex.slice(0, 8), "52494646"); // RIFF
  assert.equal(syncReport.files["song.mid"].head_hex.slice(0, 8), "4d546864"); // MThd
  assert.match(syncReport.files["README.txt"].text, /Midnight Drive & Echoes/);
  assert.match(syncReport.files["README.txt"].text, /BPM: 118/);
  assert.match(syncReport.files["README.txt"].text, /Key: A minor/);
  assert.match(syncReport.files["README.txt"].text, /Am - F - C - G/);
  assert.match(syncReport.files["README.txt"].text, /01_post_punk_guitar\.wav/);

  // Async exportStemsZip with both MIDI and Ableton .als
  const fullZip = await exportStemsZip(ir, renderedLayers, { includeMidi: true, includeAls: true, sampleRate: 44100 });
  const fullReport = inspectZipWithPython(fullZip);
  assert.equal(fullReport.bad, null);
  assert.ok("project.als" in fullReport.files);
  assert.equal(fullReport.files["project.als"].head_hex.slice(0, 4), "1f8b"); // gzip magic
});
