// Pro studio export: pure-JS ZIP archive builder, 16-bit PCM WAV encoder, seamless 2-pass loop extractor,
// Ableton Live 11/12 .als project generator (XML + gzip), and multi-stem studio bundle builder.
// Zero external dependencies; runs identically in modern browsers and Node 18+.

import { normalize, isStem, isDrums, keyParts, meterBeats, sectionSpans, totalBeats } from "./song_ir.js";
import { encodeMidi, GM_DRUM_MAP } from "./midi.js";

const TEXT_ENCODER = new TextEncoder();

// ---------------------------------------------------------------- IEEE 802.3 CRC-32
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  const data = toUint8Array(bytes);
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === "string") return TEXT_ENCODER.encode(input);
  return new Uint8Array(0);
}

function dosTimestamp(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date(2026, 0, 1, 0, 0, 0);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

function sanitizeZipPath(name, fallback) {
  const cleaned = String(name ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .trim();
  return cleaned || fallback;
}

// ---------------------------------------------------------------- RFC 1951 STORE (method 0) ZIP builder
export function buildZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const prepared = [];
  let localTotal = 0;
  let centralTotal = 0;

  for (let i = 0; i < list.length; i++) {
    const entry = list[i] || {};
    const name = sanitizeZipPath(entry.name, `file_${i + 1}`);
    const nameBytes = TEXT_ENCODER.encode(name);
    const data = toUint8Array(entry.data);
    const checksum = crc32(data);
    const { dosTime, dosDate } = dosTimestamp(entry.date);
    const offset = localTotal;
    localTotal += 30 + nameBytes.length + data.length;
    centralTotal += 46 + nameBytes.length;
    prepared.push({ nameBytes, data, checksum, dosTime, dosDate, offset });
  }

  const totalSize = localTotal + centralTotal + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  const UTF8_FLAG = 0x0800;

  // Local file headers + raw stored payloads
  let pos = 0;
  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true); // Local file header signature
    view.setUint16(pos + 4, 20, true);     // Version needed to extract (2.0)
    view.setUint16(pos + 6, UTF8_FLAG, true);
    view.setUint16(pos + 8, 0, true);      // Compression method 0 (STORE)
    view.setUint16(pos + 10, item.dosTime, true);
    view.setUint16(pos + 12, item.dosDate, true);
    view.setUint32(pos + 14, item.checksum, true);
    view.setUint32(pos + 18, item.data.length, true);
    view.setUint32(pos + 22, item.data.length, true);
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);     // Extra field length
    pos += 30;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
    out.set(item.data, pos);
    pos += item.data.length;
  }

  // Central directory headers
  const centralOffset = pos;
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true); // Central directory signature
    view.setUint16(pos + 4, 20, true);     // Version made by
    view.setUint16(pos + 6, 20, true);     // Version needed
    view.setUint16(pos + 8, UTF8_FLAG, true);
    view.setUint16(pos + 10, 0, true);     // Method 0 (STORE)
    view.setUint16(pos + 12, item.dosTime, true);
    view.setUint16(pos + 14, item.dosDate, true);
    view.setUint32(pos + 16, item.checksum, true);
    view.setUint32(pos + 20, item.data.length, true);
    view.setUint32(pos + 24, item.data.length, true);
    view.setUint16(pos + 28, item.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);     // Extra length
    view.setUint16(pos + 32, 0, true);     // Comment length
    view.setUint16(pos + 34, 0, true);     // Disk number start
    view.setUint16(pos + 36, 0, true);     // Internal file attributes
    view.setUint32(pos + 38, 0, true);     // External file attributes
    view.setUint32(pos + 42, item.offset, true);
    pos += 46;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
  }

  // End of central directory record (EOCD)
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralTotal, true);
  view.setUint32(pos + 16, centralOffset, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

// ---------------------------------------------------------------- Stereo 16-bit PCM WAV encoder
function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i) & 0xff);
}

function floatToInt16(sample) {
  if (!Number.isFinite(sample)) return 0;
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0
    ? Math.max(-32768, Math.round(clamped * 32768))
    : Math.min(32767, Math.round(clamped * 32767));
}

export function encodeWav16(leftF32, rightF32, sampleRate = 44100) {
  const left = leftF32 || new Float32Array(0);
  const right = rightF32 || left;
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 44100));
  const frames = Math.max(left.length, right.length);
  const numChannels = 2;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sr * blockAlign;
  const dataBytes = frames * blockAlign;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);           // PCM fmt chunk size
  view.setUint16(20, 1, true);            // AudioFormat 1 = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < frames; i++) {
    view.setInt16(pos, floatToInt16(i < left.length ? left[i] : 0), true);
    view.setInt16(pos + 2, floatToInt16(i < right.length ? right[i] : 0), true);
    pos += 4;
  }
  return out;
}

// ---------------------------------------------------------------- Seamless 2-pass loop extractor
function unpackStereoBuffer(buf) {
  if (!buf || typeof buf !== "object") {
    throw new TypeError("Expected stereo render buffer with { left, right } Float32Array channels");
  }
  if (typeof buf.getChannelData === "function") {
    const left = buf.getChannelData(0);
    const right = buf.numberOfChannels > 1 ? buf.getChannelData(1) : left;
    return { left, right, sampleRate: buf.sampleRate };
  }
  const left = buf.left || buf.L || buf[0];
  const right = buf.right || buf.R || buf[1] || left;
  if (!left || typeof left.length !== "number") {
    throw new TypeError("Stereo render buffer is missing Float32Array left channel");
  }
  return { left, right, sampleRate: buf.sampleRate };
}

function extractSeamlessLoop(rawBuf, onePassFrames, opts = {}) {
  const N = Math.floor(Number(onePassFrames));
  if (!Number.isFinite(N) || N <= 0) {
    throw new RangeError("onePassFrames must be a positive integer");
  }
  const { left: srcL, right: srcR, sampleRate: bufSr } = unpackStereoBuffer(rawBuf);
  if (srcL.length < N * 2 || srcR.length < N * 2) {
    throw new RangeError(`2-pass render requires at least ${N * 2} frames, received ${Math.min(srcL.length, srcR.length)}`);
  }

  const sampleRate = Math.max(8000, Math.round(Number(opts.sampleRate || bufSr) || 44100));
  const crossfadeMs = Math.max(0, Number(opts.crossfadeMs ?? 4));
  const xfade = Math.min(Math.round((crossfadeMs / 1000) * sampleRate), Math.floor(N / 4));

  const outL = new Float32Array(N);
  const outR = new Float32Array(N);

  // Copy pass #2 verbatim: reverb/delay tails from pass #1 are already ringing across the bar-1 seam.
  outL.set(srcL.subarray(N, N * 2), 0);
  outR.set(srcR.subarray(N, N * 2), 0);

  // Equal-power boundary crossfade over the final xfade samples of pass #2 toward the final xfade samples
  // of pass #1 (which directly precede sample N = out[0]), guaranteeing zero discontinuity on loop wrap.
  if (xfade > 0) {
    const halfPi = Math.PI * 0.5;
    for (let k = 0; k < xfade; k++) {
      const t = (k + 1) / xfade;
      const fadeOut = Math.cos(t * halfPi);
      const fadeIn = Math.sin(t * halfPi);
      const idx = N - xfade + k;
      outL[idx] = srcL[N + idx] * fadeOut + srcL[idx] * fadeIn;
      outR[idx] = srcR[N + idx] * fadeOut + srcR[idx] * fadeIn;
    }
  }

  return { left: outL, right: outR, sampleRate, crossfadeFrames: xfade };
}

export function makeSeamlessLoopPcm(renderTwoPassesFn, onePassFrames, opts = {}) {
  const rendered = typeof renderTwoPassesFn === "function"
    ? renderTwoPassesFn(onePassFrames * 2, onePassFrames)
    : renderTwoPassesFn;
  if (rendered && typeof rendered.then === "function") {
    return rendered.then((buf) => extractSeamlessLoop(buf, onePassFrames, opts));
  }
  return extractSeamlessLoop(rendered, onePassFrames, opts);
}

// ---------------------------------------------------------------- Ableton Live 11/12 (.als) XML exporter
export const ABLETON_GM_DRUM_MAP = Object.freeze({
  ...GM_DRUM_MAP,
  kick: 36, bd: 36, bassdrum: 36,
  snare: 38, sd: 38,
  clap: 39, cp: 39,
  rim: 37, rimshot: 37, rs: 37,
  ch: 42, hat: 42, closed: 42, closedhat: 42, closed_hat: 42, hihat: 42,
  oh: 46, openhat: 46, open_hat: 46, open: 46,
  crash: 49, cymbal: 49,
  ride: 51,
  perc: 56, cowbell: 56, shaker: 56,
  tom: 45, lowtom: 45, midtom: 47, hitom: 50,
});

const ABLETON_TRACK_COLORS = [19, 14, 24, 60, 4, 34, 52, 9];
const KEY_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function xmlEsc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmtNum(n, digits = 6) {
  const v = Number.isFinite(n) ? n : 0;
  const rounded = Math.round(v * 10 ** digits) / 10 ** digits;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function parseMeter(meter) {
  const m = String(meter || "4/4").match(/(\d+)\s*\/\s*(\d+)/);
  const numerator = Math.max(1, Math.min(32, Number(m?.[1]) || 4));
  const denominator = Math.max(1, Math.min(32, Number(m?.[2]) || 4));
  return { numerator, denominator };
}

function normalizeIrForExport(rawIr) {
  const raw = rawIr && typeof rawIr === "object" ? rawIr : {};
  const rawTempo = Number(raw.tempo ?? raw.bpm);
  const patched = { ...raw };
  if (Number.isFinite(rawTempo)) patched.bpm = rawTempo;
  if (Array.isArray(raw.layers)) {
    patched.layers = raw.layers.map((layer) => {
      if (!layer || typeof layer !== "object") return layer;
      // Preserve alternate `hits` array used by external callers while keeping Overtone's `drumHits`
      if (!Array.isArray(layer.drumHits) && Array.isArray(layer.hits)) {
        return { ...layer, drumHits: layer.hits };
      }
      return layer;
    });
  }
  const normalized = normalize(patched);
  // Keep raw drum hit aliases (e.g., "hat", "closed", "openHat") if cleanHit filtered them out
  if (Array.isArray(raw.layers)) {
    for (let i = 0; i < normalized.layers.length && i < raw.layers.length; i++) {
      const src = raw.layers[i];
      const dst = normalized.layers[i];
      if (!src || !isDrums(dst)) continue;
      const rawHits = Array.isArray(src.drumHits) ? src.drumHits : (Array.isArray(src.hits) ? src.hits : null);
      if (rawHits && rawHits.length > dst.drumHits.length) {
        dst._rawHits = rawHits;
      }
    }
  }
  return normalized;
}

function activeExportLayers(ir, includeMuted = false) {
  const layers = (ir.layers || []).filter((l) => !isStem(l));
  if (includeMuted) return layers;
  const hasSolo = layers.some((l) => l.solo);
  return layers.filter((l) => !l.muted && (!hasSolo || l.solo));
}

function mapDrumPitch(drumName) {
  const key = String(drumName || "").trim().toLowerCase().replace(/[\s-]+/g, "");
  return ABLETON_GM_DRUM_MAP[key] ?? ABLETON_GM_DRUM_MAP[String(drumName || "").trim().toLowerCase()] ?? null;
}

function collectLayerMidiEvents(layer) {
  const byPitch = new Map();
  const push = (pitch, time, duration, velocity) => {
    const p = Math.max(0, Math.min(127, Math.round(pitch)));
    const t = Math.max(0, Number(time) || 0);
    const d = Math.max(1 / 64, Number(duration) || 0.25);
    const v = Math.max(1, Math.min(127, Math.round(Number(velocity) || 100)));
    let list = byPitch.get(p);
    if (!list) { list = []; byPitch.set(p, list); }
    list.push({ time: t, duration: d, velocity: v });
  };

  if (isDrums(layer)) {
    const hits = Array.isArray(layer._rawHits) ? layer._rawHits : (layer.drumHits || []);
    for (const h of hits) {
      if (!h || typeof h !== "object") continue;
      const pitch = mapDrumPitch(h.drum ?? h.voice ?? h.piece);
      if (pitch == null) continue;
      const baseTime = typeof h.step === "number" && Number.isFinite(h.step)
        ? (h.step + (Number(h.offset) || 0)) / 4
        : (Number(h.time ?? h.start) || 0);
      const ratchet = Math.max(1, Math.min(4, Math.round(Number(h.ratchet) || 1)));
      const hitDur = 0.25 / ratchet;
      const vel = Number(h.vel ?? h.velocity ?? 100);
      for (let r = 0; r < ratchet; r++) {
        push(pitch, baseTime + r * hitDur, hitDur, vel);
      }
    }
  } else {
    for (const n of layer.notes || []) {
      if (!n || typeof n !== "object") continue;
      const pitch = Number(n.pitch ?? n.midi);
      const start = Number(n.start ?? n.time);
      const dur = Number(n.dur ?? n.duration ?? 0.5);
      const vel = Number(n.vel ?? n.velocity ?? 96);
      if (!Number.isFinite(pitch) || !Number.isFinite(start)) continue;
      push(pitch, start, dur, vel);
    }
  }

  // Sort pitches ascending and events by start time; trim same-pitch overlaps cleanly
  const tracks = [];
  for (const pitch of Array.from(byPitch.keys()).sort((a, b) => a - b)) {
    const events = byPitch.get(pitch).sort((a, b) => a.time - b.time || b.duration - a.duration);
    const cleaned = [];
    for (const ev of events) {
      const prev = cleaned[cleaned.length - 1];
      if (prev && Math.abs(prev.time - ev.time) < 1e-6) {
        prev.duration = Math.max(prev.duration, ev.duration);
        prev.velocity = Math.max(prev.velocity, ev.velocity);
        continue;
      }
      if (prev && prev.time + prev.duration > ev.time) {
        prev.duration = Math.max(1 / 64, ev.time - prev.time);
      }
      cleaned.push({ ...ev });
    }
    tracks.push({ pitch, events: cleaned });
  }
  return tracks;
}

export function buildAbletonAlsXml(songIr, opts = {}) {
  const ir = normalizeIrForExport(songIr);
  const { numerator, denominator } = parseMeter(ir.meter);
  const songBeats = Math.max(meterBeats(ir.meter), totalBeats(ir));
  const spans = sectionSpans(ir);
  const layers = activeExportLayers(ir, Boolean(opts.includeMuted));
  const { tonic, acc, mode } = keyParts(ir.key);
  const rootPc = ((KEY_PC[tonic] ?? 0) + (acc === "#" ? 1 : acc === "b" ? -1 : 0) + 12) % 12;
  const scaleName = mode === "minor" ? "Minor" : mode === "dorian" ? "Dorian" : mode === "phrygian" ? "Phrygian"
    : mode === "lydian" ? "Lydian" : mode === "mixolydian" ? "Mixolydian" : "Major";

  let nextId = 100;
  const allocId = () => nextId++;
  let nextNoteId = 1;
  const allocNoteId = () => nextNoteId++;

  const trackBlocks = layers.map((layer, idx) => {
    const trackId = allocId();
    const clipId = allocId();
    const color = ABLETON_TRACK_COLORS[idx % ABLETON_TRACK_COLORS.length];
    const volume = Math.max(0, Math.min(1, Number(layer.volume ?? 0.85)));
    const pan = Math.max(-1, Math.min(1, Number(layer.fx?.pan ?? 0)));
    const speakerOn = !layer.muted;
    const keyTracks = collectLayerMidiEvents(layer);

    const keyTrackXml = keyTracks.map(({ pitch, events }) => {
      const ktId = allocId();
      const noteXml = events.map((ev) => (
        `                        <MidiNoteEvent Time="${fmtNum(ev.time)}" Duration="${fmtNum(ev.duration)}" Velocity="${ev.velocity}" VelocityDeviation="0" OffVelocity="64" Probability="1" IsEnabled="true" NoteId="${allocNoteId()}" />`
      )).join("\n");
      return [
        `                      <KeyTrack Id="${ktId}">`,
        `                        <Notes>`,
        noteXml,
        `                        </Notes>`,
        `                        <MidiKey Value="${pitch}" />`,
        `                      </KeyTrack>`,
      ].join("\n");
    }).join("\n");

    return [
      `      <MidiTrack Id="${trackId}">`,
      `        <LomId Value="0" />`,
      `        <Name>`,
      `          <EffectiveName Value="${xmlEsc(layer.name)}" />`,
      `          <UserName Value="${xmlEsc(layer.name)}" />`,
      `          <Annotation Value="${xmlEsc(`${layer.role || "track"} / ${layer.drumKit || layer.instrument || ""}`.trim())}" />`,
      `        </Name>`,
      `        <Color Value="${color}" />`,
      `        <DeviceChain>`,
      `          <Mixer>`,
      `            <Speaker><Manual Value="${speakerOn ? "true" : "false"}" /></Speaker>`,
      `            <Volume><Manual Value="${fmtNum(volume, 4)}" /></Volume>`,
      `            <Pan><Manual Value="${fmtNum(pan, 4)}" /></Pan>`,
      `          </Mixer>`,
      `          <MainSequencer>`,
      `            <ClipTimeable>`,
      `              <ArrangerAutomation>`,
      `                <Events>`,
      `                  <MidiClip Id="${clipId}" Time="0">`,
      `                    <LomId Value="0" />`,
      `                    <CurrentStart Value="0" />`,
      `                    <CurrentEnd Value="${fmtNum(songBeats)}" />`,
      `                    <Loop>`,
      `                      <LoopStart Value="0" />`,
      `                      <LoopEnd Value="${fmtNum(songBeats)}" />`,
      `                      <StartRelative Value="0" />`,
      `                      <LoopOn Value="true" />`,
      `                      <OutMarker Value="${fmtNum(songBeats)}" />`,
      `                      <HiddenLoopStart Value="0" />`,
      `                      <HiddenLoopEnd Value="${fmtNum(songBeats)}" />`,
      `                    </Loop>`,
      `                    <Name Value="${xmlEsc(layer.name)}" />`,
      `                    <Annotation Value="${xmlEsc(layer.promptPhrase || "")}" />`,
      `                    <Color Value="${color}" />`,
      `                    <TimeSignature>`,
      `                      <TimeSignatures>`,
      `                        <RemoteableTimeSignature Id="0">`,
      `                          <Numerator Value="${numerator}" />`,
      `                          <Denominator Value="${denominator}" />`,
      `                          <Time Value="0" />`,
      `                        </RemoteableTimeSignature>`,
      `                      </TimeSignatures>`,
      `                    </TimeSignature>`,
      `                    <Notes>`,
      `                      <KeyTracks>`,
      keyTrackXml,
      `                      </KeyTracks>`,
      `                    </Notes>`,
      `                  </MidiClip>`,
      `                </Events>`,
      `              </ArrangerAutomation>`,
      `            </ClipTimeable>`,
      `          </MainSequencer>`,
      `        </DeviceChain>`,
      `      </MidiTrack>`,
    ].join("\n");
  }).join("\n");

  const locatorXml = spans.map((s, idx) => {
    const chords = Array.isArray(s.chords) && s.chords.length ? s.chords.join(" | ") : "";
    return [
      `        <Locator Id="${idx}">`,
      `          <LomId Value="0" />`,
      `          <Time Value="${fmtNum(s.start)}" />`,
      `          <Name Value="${xmlEsc(s.name)}" />`,
      `          <Annotation Value="${xmlEsc(chords)}" />`,
      `          <IsSongStart Value="${idx === 0 ? "true" : "false"}" />`,
      `        </Locator>`,
    ].join("\n");
  }).join("\n");

  const nextPointee = nextId + 1;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Ableton MajorVersion="5" MinorVersion="11.0_433" SchemaChangeCount="3" Creator="Overtone" Revision="">`,
    `  <LiveSet>`,
    `    <NextPointeeId Value="${nextPointee}" />`,
    `    <OverwriteProtectionNumber Value="2817" />`,
    `    <LomId Value="0" />`,
    `    <LomIdView Value="0" />`,
    `    <Tracks>`,
    trackBlocks,
    `    </Tracks>`,
    `    <MasterTrack>`,
    `      <Name>`,
    `        <EffectiveName Value="Master" />`,
    `        <UserName Value="Master" />`,
    `        <Annotation Value="${xmlEsc(ir.title)}" />`,
    `      </Name>`,
    `      <DeviceChain>`,
    `        <Mixer>`,
    `          <Tempo>`,
    `            <LomId Value="0" />`,
    `            <Manual Value="${fmtNum(ir.bpm, 3)}" />`,
    `          </Tempo>`,
    `          <TimeSignature>`,
    `            <TimeSignatures>`,
    `              <RemoteableTimeSignature Id="0">`,
    `                <Numerator Value="${numerator}" />`,
    `                <Denominator Value="${denominator}" />`,
    `                <Time Value="0" />`,
    `              </RemoteableTimeSignature>`,
    `            </TimeSignatures>`,
    `          </TimeSignature>`,
    `        </Mixer>`,
    `      </DeviceChain>`,
    `    </MasterTrack>`,
    `    <Transport>`,
    `      <LoopOn Value="true" />`,
    `      <LoopStart Value="0" />`,
    `      <LoopLength Value="${fmtNum(songBeats)}" />`,
    `      <Metronome Value="false" />`,
    `    </Transport>`,
    `    <Locators>`,
    `      <Locators>`,
    locatorXml,
    `      </Locators>`,
    `    </Locators>`,
    `    <ScaleInformation>`,
    `      <RootNote Value="${rootPc}" />`,
    `      <Name Value="${scaleName}" />`,
    `    </ScaleInformation>`,
    `  </LiveSet>`,
    `</Ableton>`,
    ``,
  ].join("\n");
}

async function gzipBytes(bytes) {
  if (typeof CompressionStream === "function") {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  // Graceful Node stdlib fallback when running on older runtimes without Web Streams CompressionStream
  try {
    const zlib = await import("node:zlib");
    if (typeof zlib.gzipSync === "function") {
      return new Uint8Array(zlib.gzipSync(bytes));
    }
  } catch {
    // Fall through to clean error below
  }
  throw new Error("Gzip compression is unavailable in this runtime (requires CompressionStream or node:zlib)");
}

export async function exportAbletonAlsBytes(songIr, opts = {}) {
  const xml = buildAbletonAlsXml(songIr, opts);
  return gzipBytes(TEXT_ENCODER.encode(xml));
}

// ---------------------------------------------------------------- Multi-stem studio ZIP bundler
function fileSlug(name, fallback) {
  const s = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 36);
  return s || fallback;
}

function resolveStemWavBytes(layerRender, fallbackSampleRate) {
  if (layerRender?.wav instanceof Uint8Array) return layerRender.wav;
  if (layerRender?.data instanceof Uint8Array) return layerRender.data;
  if (layerRender?.buffer && typeof layerRender.buffer.getChannelData === "function") {
    const b = layerRender.buffer;
    const left = b.getChannelData(0);
    const right = b.numberOfChannels > 1 ? b.getChannelData(1) : left;
    return encodeWav16(left, right, b.sampleRate || fallbackSampleRate);
  }
  const left = layerRender?.left || layerRender?.L;
  const right = layerRender?.right || layerRender?.R || left;
  if (left && typeof left.length === "number") {
    return encodeWav16(left, right, layerRender.sampleRate || fallbackSampleRate);
  }
  throw new TypeError(`Rendered layer "${layerRender?.name || layerRender?.id || "unknown"}" has no WAV bytes or stereo PCM channels`);
}

function buildReadmeText(ir, stemFiles, opts) {
  const spans = sectionSpans(ir);
  const beats = totalBeats(ir);
  const totalSec = Math.round((beats * 60) / Math.max(1, ir.bpm));
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  const sr = opts.sampleRate || 44100;

  const lines = [
    `${ir.title}`,
    `${"=".repeat(Math.max(8, ir.title.length))}`,
    ``,
    `BPM: ${ir.bpm}`,
    `Key: ${ir.key}`,
    `Meter: ${ir.meter}`,
    `Length: ${spans.reduce((a, s) => a + s.bars, 0)} bars (${mins}:${secs})`,
    `Format: Stereo 16-bit PCM WAV @ ${sr} Hz`,
    ``,
    `Sections`,
    `--------`,
  ];

  const chordLines = [];
  for (const s of spans) {
    const startBar = Math.round(s.startBar) + 1;
    const endBar = startBar + s.bars - 1;
    const chords = Array.isArray(s.chords) && s.chords.length ? ` | Chords: ${s.chords.join(" - ")}` : "";
    lines.push(`- ${s.name}: Bars ${startBar}-${endBar} (${s.bars} bars, energy ${s.energy}%)${chords}`);
    if (Array.isArray(s.chords) && s.chords.length) {
      chordLines.push(`${s.name}: ${s.chords.join(" | ")}`);
    }
  }

  if (chordLines.length) {
    lines.push(``, `Chords`, `------`, ...chordLines.map((c) => `- ${c}`));
  }

  lines.push(``, `Stems`, `-----`);
  for (const item of stemFiles) {
    const meta = item.meta ? ` (${item.meta})` : "";
    lines.push(`- ${item.filename}: ${item.label}${meta}`);
  }

  const extras = [];
  if (opts.hasMidi) extras.push(opts.midiFilename || "song.mid");
  if (opts.hasAls) extras.push(opts.alsFilename || "project.als");
  if (extras.length) {
    lines.push(``, `Project Files`, `-------------`, ...extras.map((f) => `- ${f}`));
  }

  lines.push(``, `Exported with Overtone Studio.`);
  return lines.join("\n") + "\n";
}

export function buildStemsZip(songIr, renderedLayers = [], opts = {}) {
  const ir = normalizeIrForExport(songIr);
  const sampleRate = Math.max(8000, Math.round(Number(opts.sampleRate) || 44100));
  const entries = [];
  const stemFiles = [];
  const layerById = new Map((ir.layers || []).map((l) => [l.id, l]));

  if (opts.master) {
    const masterBytes = resolveStemWavBytes(opts.master, sampleRate);
    entries.push({ name: "00_master.wav", data: masterBytes });
    stemFiles.push({ filename: "00_master.wav", label: "Master Mix", meta: "full stereo mix" });
  }

  for (let i = 0; i < renderedLayers.length; i++) {
    const item = renderedLayers[i];
    const irLayer = item?.id ? layerById.get(item.id) : ir.layers?.[i];
    const label = item?.name || irLayer?.name || item?.id || `Track ${i + 1}`;
    const num = String(i + 1).padStart(2, "0");
    const filename = `${num}_${fileSlug(label, `track_${i + 1}`)}.wav`;
    const wavBytes = resolveStemWavBytes(item, sampleRate);
    entries.push({ name: filename, data: wavBytes });
    const meta = irLayer ? `${irLayer.role}, ${irLayer.drumKit || irLayer.instrument}` : "";
    stemFiles.push({ filename, label, meta });
  }

  let midiBytes = opts.midiBytes instanceof Uint8Array ? opts.midiBytes : null;
  if (!midiBytes && opts.includeMidi) {
    midiBytes = encodeMidi(ir, { includeMuted: Boolean(opts.includeMuted) });
  }
  const midiFilename = opts.midiFilename || "song.mid";
  if (midiBytes) {
    entries.push({ name: midiFilename, data: midiBytes });
  }

  const alsBytes = opts.alsBytes instanceof Uint8Array ? opts.alsBytes : null;
  const alsFilename = opts.alsFilename || "project.als";
  if (alsBytes) {
    entries.push({ name: alsFilename, data: alsBytes });
  }

  const readme = buildReadmeText(ir, stemFiles, {
    sampleRate,
    hasMidi: Boolean(midiBytes),
    hasAls: Boolean(alsBytes),
    midiFilename,
    alsFilename,
  });
  entries.push({ name: "README.txt", data: TEXT_ENCODER.encode(readme) });

  return buildZip(entries);
}

export async function exportStemsZip(songIr, renderedLayers = [], opts = {}) {
  let alsBytes = opts.alsBytes instanceof Uint8Array ? opts.alsBytes : null;
  if (!alsBytes && opts.includeAls) {
    alsBytes = await exportAbletonAlsBytes(songIr, { includeMuted: Boolean(opts.includeMuted) });
  }
  return buildStemsZip(songIr, renderedLayers, { ...opts, alsBytes });
}
