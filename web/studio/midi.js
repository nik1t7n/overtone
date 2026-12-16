// Standard MIDI File export (SMF type 1, 480 PPQ) of a Song IR, no dependencies.
//   Track 0: conductor - title, tempo, time signature, key signature, a marker per section.
//   Then one track per draft melodic layer (channels 0-8 and 10-15) and one per drum layer (channel 10, GM drums).
// Stem layers are audio only and are skipped. What is exported follows what sounds: muted layers, and layers left
// out by a solo, are skipped unless includeMuted is set.

import { normalize, isStem, isDrums, keyParts, meterBeats, sectionSpans, totalBeats } from "./song_ir.js";

export const PPQ = 480;
const DRUM_CHANNEL = 9;
const MELODIC_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
const DRUM_HIT_TICKS = PPQ / 16; // a short, crisp hit: 1/16 of a beat

// General MIDI program (0-based) for every instrument in studio/sound.js.
export const GM_PROGRAM_MAP = {
  piano: 0, felt: 0, epiano: 4, wurlitzer: 4, organ: 16, rock_organ: 18,
  pluck: 24, steel_guitar: 25, jazz_guitar: 26, eguitar: 27, postpunk_guitar: 27, rock_guitar: 29, metal_guitar: 30, synth_guitar: 30,
  juno: 89, lead: 80, poly: 90, supersaw: 81, synth_plugin: 81, synthbrass: 62, acid303: 38, hyperlead: 81, fmbell: 10, chiptune: 80,
  sub808: 38, dist808: 38, synthbass: 38, reese: 39, funkbass: 36, rockbass: 34,
  strings: 48, violin: 40, cello: 42, flute: 73, sax: 65, brass: 61, choir: 52,
  harp: 46, kalimba: 108, koto: 107, marimba: 12,
};

// GM percussion key for every drum voice in studio/drums.js.
export const GM_DRUM_MAP = { kick: 36, snare: 38, clap: 39, rim: 37, ch: 42, oh: 46, crash: 49, ride: 51, perc: 56, tom: 45 };

// GM2 / GS drum-set program per kit (Standard 0, Power 16, Electronic 24, TR-808 25, Jazz 32, Brush 40, Orchestra 48).
// Plain GM players ignore it and use their one kit.
const DRUM_KIT_PROGRAM = { lofi: 0, trap808: 25, rock: 16, house: 24, dnb: 0, metal: 16, synthwave: 24, phonk: 25, jazz: 40, indie: 0, acoustic: 0, orchestral: 48 };

// ---------------------------------------------------------------- bytes
function vlq(n) {
  n = Math.max(0, Math.floor(n));
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
}
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const utf8 = (s) => Array.from(new TextEncoder().encode(String(s ?? "")));
const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data];

// Events are { tick, order, bytes }; `order` breaks ties: meta/setup first, then Note Off, then Note On, so a
// repeated note is released before it is struck again at the same tick.
const ORDER = { setup: 0, off: 1, on: 2 };

function trackChunk(events, endTick = 0) {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order || a.seq - b.seq);
  const body = [];
  let last = 0;
  for (const e of events) { body.push(...vlq(e.tick - last), ...e.bytes); last = e.tick; }
  body.push(...vlq(Math.max(0, endTick - last)), 0xff, 0x2f, 0x00);
  return [0x4d, 0x54, 0x72, 0x6b, ...u32(body.length), ...body];
}

function pusher(events) {
  let seq = 0;
  return (tick, kind, bytes) => events.push({ tick: Math.max(0, Math.round(tick)), order: ORDER[kind], seq: seq++, bytes });
}

// ---------------------------------------------------------------- music
const MAJOR_SF = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7 };
const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const PC_SF = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5]; // the usual spelling of each major key by pitch class
// Semitones from a mode's tonic down to its parent major key.
const MODE_SHIFT = { major: 0, minor: 9, dorian: 2, phrygian: 4, lydian: 5, mixolydian: 7, locrian: 11 };

// Key signature: sharps (+) or flats (-) of the key's parent major scale, and the minor flag.
export function keySignature(key) {
  const { tonic, acc, mode } = keyParts(key);
  const shift = MODE_SHIFT[mode] ?? MODE_SHIFT[Object.keys(MODE_SHIFT).find((m) => mode.startsWith(m.slice(0, 3)))] ?? 0;
  const pc = (PC[tonic] + (acc === "#" ? 1 : acc === "b" ? -1 : 0) + 12) % 12;
  const parent = (pc - shift + 12) % 12;
  const names = Object.entries(MAJOR_SF).filter(([n]) => (PC[n[0]] + (n[1] === "#" ? 1 : n[1] === "b" ? -1 : 0) + 12) % 12 === parent);
  // Keep the spelling the key was written in (F# major, not Gb) when both exist.
  const pick = names.find(([n]) => shift === 0 && n === tonic + acc) || names.find(([, sf]) => (acc === "#" ? sf > 0 : acc === "b" ? sf < 0 : false));
  const sf = pick ? pick[1] : PC_SF[parent];
  return { sf, minor: shift === MODE_SHIFT.minor };
}

function timeSignature(meter) {
  const m = String(meter).match(/(\d+)\s*\/\s*(\d+)/);
  const nn = Math.min(255, Math.max(1, Number(m?.[1]) || 4));
  const dd = Math.min(7, Math.max(0, Math.round(Math.log2(Number(m?.[2]) || 4)))); // MIDI stores log2 of the denominator
  return [nn, dd, 24, 8];
}

// Same-pitch notes may not overlap on one channel: a later strike ends the earlier note at that tick (two notes
// struck on the same tick merge into one, the longer and louder).
function noteSpans(notes) {
  const byPitch = new Map();
  for (const n of notes) {
    const on = Math.round(n.start * PPQ), off = Math.max(on + 1, Math.round((n.start + n.dur) * PPQ));
    const list = byPitch.get(n.pitch) || [];
    list.push({ pitch: n.pitch, on, off, vel: n.vel });
    byPitch.set(n.pitch, list);
  }
  const out = [];
  for (const list of byPitch.values()) {
    list.sort((a, b) => a.on - b.on || b.off - a.off);
    const kept = [];
    for (const n of list) {
      const prev = kept[kept.length - 1];
      if (prev && prev.on === n.on) { prev.off = Math.max(prev.off, n.off); prev.vel = Math.max(prev.vel, n.vel); continue; }
      if (prev && prev.off > n.on) prev.off = n.on;
      kept.push({ ...n });
    }
    out.push(...kept);
  }
  return out;
}

function includedLayers(ir, includeMuted) {
  const layers = ir.layers.filter((l) => !isStem(l));
  if (includeMuted) return layers;
  const solo = layers.some((l) => l.solo);
  return layers.filter((l) => !l.muted && (!solo || l.solo));
}

// ---------------------------------------------------------------- export
export function encodeMidi(songIr, { includeMuted = false } = {}) {
  const ir = normalize(songIr);
  const chunks = [];
  const songEnd = Math.round(totalBeats(ir) * PPQ);

  // Conductor track
  const conductor = [], put = pusher(conductor);
  const usPerBeat = Math.round(60_000_000 / ir.bpm);
  const ks = keySignature(ir.key);
  put(0, "setup", meta(0x03, utf8(ir.title)));
  put(0, "setup", meta(0x51, [(usPerBeat >> 16) & 255, (usPerBeat >> 8) & 255, usPerBeat & 255]));
  put(0, "setup", meta(0x58, timeSignature(ir.meter)));
  put(0, "setup", meta(0x59, [ks.sf & 255, ks.minor ? 1 : 0]));
  for (const s of sectionSpans(ir)) put(s.start * PPQ, "setup", meta(0x06, utf8(s.name)));
  chunks.push(trackChunk(conductor, songEnd));

  let melodic = 0;
  for (const l of includedLayers(ir, includeMuted)) {
    const events = [], add = pusher(events);
    const drums = isDrums(l);
    const ch = drums ? DRUM_CHANNEL : MELODIC_CHANNELS[melodic++ % MELODIC_CHANNELS.length];
    add(0, "setup", meta(0x03, utf8(l.name)));
    add(0, "setup", [0xc0 | ch, drums ? (DRUM_KIT_PROGRAM[l.drumKit] ?? 0) : (GM_PROGRAM_MAP[l.instrument] ?? 0)]);
    add(0, "setup", [0xb0 | ch, 7, Math.round(l.volume * 127)]);
    if (drums) {
      for (const h of l.drumHits) {
        const key = GM_DRUM_MAP[h.drum];
        if (key == null) continue;
        const on = h.step * (PPQ / 4);
        add(on, "on", [0x90 | ch, key, h.vel]);
        add(on + DRUM_HIT_TICKS, "off", [0x80 | ch, key, 0x40]);
      }
    } else {
      for (const n of noteSpans(l.notes)) {
        add(n.on, "on", [0x90 | ch, n.pitch, n.vel]);
        add(n.off, "off", [0x80 | ch, n.pitch, 0x40]);
      }
    }
    chunks.push(trackChunk(events));
  }

  const header = [0x4d, 0x54, 0x68, 0x64, ...u32(6), 0, 1, (chunks.length >> 8) & 255, chunks.length & 255, (PPQ >> 8) & 255, PPQ & 255];
  const bytes = new Uint8Array(header.length + chunks.reduce((a, c) => a + c.length, 0));
  bytes.set(header, 0);
  let at = header.length;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return bytes;
}

export function midiBlob(songIr, opts) {
  return new Blob([encodeMidi(songIr, opts)], { type: "audio/midi" });
}
