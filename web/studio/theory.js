// Deterministic music theory and groove engine: keys and scales, chord symbols, voice-led chord parts, basslines,
// drum grooves and seeded micro-timing. Pure functions with no audio and no randomness beyond a seed, so the same
// request always gives the same notes (patches replay identically, tests are exact).
// Time follows the Song IR: notes in beats (quarter notes), drum hits in sixteenth steps.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fin = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const mod12 = (n) => ((n % 12) + 12) % 12;
const r4 = (x) => Math.round(x * 10000) / 10000;

// ---------------------------------------------------------------- keys and scales
const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export const MODES = {
  major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], dorian: [0, 2, 3, 5, 7, 9, 10], phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11], mixolydian: [0, 2, 4, 5, 7, 9, 10], locrian: [0, 1, 3, 5, 6, 8, 10],
  harmonic_minor: [0, 2, 3, 5, 7, 8, 11], melodic_minor: [0, 2, 3, 5, 7, 9, 11],
  major_pentatonic: [0, 2, 4, 7, 9], minor_pentatonic: [0, 3, 5, 7, 10], blues: [0, 3, 5, 6, 7, 10],
};
const MODE_ALIASES = { ionian: "major", maj: "major", aeolian: "minor", min: "minor", m: "minor", natural_minor: "minor", pentatonic: "major_pentatonic" };

function accidental(ch) { return ch === "#" || ch === "♯" ? 1 : ch === "b" || ch === "♭" ? -1 : 0; }

// "A minor", "F# major", "Am", "Eb", "D dorian", "c harmonic minor" -> { rootPc, mode, scalePcs, tonic }.
// Anything unreadable is C major, so callers never need a guard.
export function parseKey(keyStr) {
  const m = String(keyStr ?? "").trim().match(/^([A-Ga-g])\s*([#b♯♭]?)\s*(.*)$/);
  if (!m) return { rootPc: 0, mode: "major", scalePcs: [...MODES.major], tonic: "C" };
  const letter = m[1].toUpperCase();
  const rootPc = mod12(LETTER_PC[letter] + accidental(m[2]));
  let word = m[3].trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!word) word = m[1] === m[1].toLowerCase() ? "minor" : "major"; // "a" alone is A minor, "A" is A major
  if (word.startsWith("maj")) word = "major";
  else if (MODE_ALIASES[word]) word = MODE_ALIASES[word];
  else if (word.startsWith("min") && !MODES[word]) word = "minor";
  const mode = MODES[word] ? word : "major";
  return { rootPc, mode, scalePcs: MODES[mode].map((i) => mod12(rootPc + i)), tonic: `${letter}${m[2] === "♯" ? "#" : m[2] === "♭" ? "b" : m[2]}` };
}

export const isInScale = (midi, keyStr) => parseKey(keyStr).scalePcs.includes(mod12(Math.round(midi)));

// Nearest pitch in the key; a tie between two scale notes goes down (a leading tone resolves home).
export function snapToScale(midi, keyStr) {
  const p = Math.round(fin(midi, 60)), pcs = parseKey(keyStr).scalePcs;
  for (let d = 0; d <= 6; d++) {
    if (pcs.includes(mod12(p - d))) return clamp(p - d, 0, 127);
    if (pcs.includes(mod12(p + d))) return clamp(p + d, 0, 127);
  }
  return p;
}

// ---------------------------------------------------------------- chords
// Quality suffix -> intervals above the root. Longest suffix wins when matching.
const QUALITIES = {
  "": [0, 4, 7], maj: [0, 4, 7], M: [0, 4, 7], m: [0, 3, 7], min: [0, 3, 7], "-": [0, 3, 7],
  "7": [0, 4, 7, 10], maj7: [0, 4, 7, 11], M7: [0, 4, 7, 11], "Δ": [0, 4, 7, 11], "Δ7": [0, 4, 7, 11],
  m7: [0, 3, 7, 10], min7: [0, 3, 7, 10], "-7": [0, 3, 7, 10], mmaj7: [0, 3, 7, 11], m6: [0, 3, 7, 9], "6": [0, 4, 7, 9],
  dim: [0, 3, 6], "°": [0, 3, 6], dim7: [0, 3, 6, 9], "°7": [0, 3, 6, 9], m7b5: [0, 3, 6, 10], "ø": [0, 3, 6, 10], "ø7": [0, 3, 6, 10],
  aug: [0, 4, 8], "+": [0, 4, 8], sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7], "7sus4": [0, 5, 7, 10],
  add9: [0, 4, 7, 14], madd9: [0, 3, 7, 14], "9": [0, 4, 7, 10, 14], m9: [0, 3, 7, 10, 14], maj9: [0, 4, 7, 11, 14],
  "11": [0, 4, 7, 10, 14, 17], m11: [0, 3, 7, 10, 14, 17], "13": [0, 4, 7, 10, 14, 21], "5": [0, 7], "7b9": [0, 4, 7, 10, 13], "7#9": [0, 4, 7, 10, 15],
};
const QUALITY_KEYS = Object.keys(QUALITIES).sort((a, b) => b.length - a.length);
const QUALITY_NAME = (intervals) => {
  const k = intervals.join(",");
  return { "0,4,7": "major", "0,3,7": "minor", "0,4,7,10": "7", "0,4,7,11": "maj7", "0,3,7,10": "m7", "0,3,6": "dim", "0,4,8": "aug",
    "0,2,7": "sus2", "0,5,7": "sus4", "0,4,7,14": "add9", "0,3,7,10,14": "m9", "0,4,7,11,14": "maj9", "0,7": "5" }[k] || "other";
};

const ROMAN = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, vii: 6 };

// A chord symbol -> { symbol, rootPc, bassPc, quality, intervals, pcs }, or null. With a key, Roman numerals work
// too ("vi", "IV", "bVII", "V7", "ii7"): case gives the triad quality, the numeral the scale degree.
export function parseChord(symbol, keyStr = null) {
  const s = String(symbol ?? "").trim().replace(/\s+/g, "");
  if (!s) return null;
  let m = s.match(/^([A-G])([#b♯♭]?)(.*?)(?:\/([A-G])([#b♯♭]?))?$/);
  if (m) {
    const rootPc = mod12(LETTER_PC[m[1]] + accidental(m[2]));
    const suffix = m[3];
    const q = QUALITY_KEYS.find((k) => k === suffix);
    if (q == null) return null;
    const intervals = QUALITIES[q];
    const bassPc = m[4] ? mod12(LETTER_PC[m[4]] + accidental(m[5])) : rootPc;
    return { symbol: s, rootPc, bassPc, quality: QUALITY_NAME(intervals), intervals: [...intervals], pcs: [...new Set(intervals.map((i) => mod12(rootPc + i)))] };
  }
  m = s.match(/^([#b♯♭]?)(VII|VI|IV|V|III|II|I|vii|vi|iv|v|iii|ii|i)(°|ø|\+|dim|aug)?(maj7|7|9|sus2|sus4|add9)?$/);
  if (!m || keyStr == null) return null;
  const key = parseKey(keyStr), degree = ROMAN[m[2].toLowerCase()];
  // A bare numeral follows the key's mode ("VI" in D minor is Bb); with an accidental it is read against the
  // major scale, the usual borrowed-chord spelling ("bVI" is Bb in D minor and Ab in C major).
  const degrees = m[1] || MODES[key.mode].length !== 7 ? MODES.major : MODES[key.mode];
  const rootPc = mod12(key.rootPc + degrees[degree] + accidental(m[1]));
  const lower = m[2] === m[2].toLowerCase();
  const base = m[3] === "°" || m[3] === "dim" ? "dim" : m[3] === "ø" ? "m7b5" : m[3] === "+" || m[3] === "aug" ? "aug" : lower ? "m" : "";
  const ext = m[4] || "";
  const suffix = !ext ? base
    : base === "m" ? ({ 7: "m7", 9: "m9", add9: "madd9", maj7: "mmaj7" }[ext] || ext)
    : base === "dim" ? (ext === "7" ? "dim7" : "dim") : base === "" ? ext : base;
  const intervals = QUALITIES[suffix] || QUALITIES[""];
  return { symbol: s, rootPc, bassPc: rootPc, quality: QUALITY_NAME(intervals), intervals: [...intervals], pcs: [...new Set(intervals.map((i) => mod12(rootPc + i)))] };
}

// Chords as a timeline [{ chord, start, beats }] (start relative to the span), cycled to fill spanBeats.
// `chords` is "Am F C G", "Am | F | C G", ["Am", "F"] or [{ chord: "Am", beats: 2 }, { symbol: "F", bars: 1 }].
// Bare symbols last one bar each; unreadable symbols are skipped.
export function chordTimeline(chords, spanBeats, meterBeats = 4, keyStr = null) {
  const list = typeof chords === "string" ? chords.split(/[\s,|]+|(?<=[A-Za-z0-9#b°ø+)])-(?=[A-G#bIViv])/).filter(Boolean) : Array.isArray(chords) ? chords : [];
  const items = [];
  for (const c of list) {
    const sym = typeof c === "string" ? c : c && typeof c === "object" ? c.chord ?? c.symbol ?? c.name : null;
    const parsed = parseChord(sym, keyStr);
    if (!parsed) continue;
    const beats = typeof c === "object" ? fin(c.beats, fin(c.bars, NaN) * meterBeats) : NaN;
    items.push({ chord: parsed, beats: clamp(Number.isFinite(beats) && beats > 0 ? beats : meterBeats, 0.25, 64) });
  }
  const out = [];
  if (!items.length || !(spanBeats > 0)) return out;
  for (let at = 0, i = 0; at < spanBeats - 1e-9; i++) {
    const it = items[i % items.length];
    const beats = Math.min(it.beats, spanBeats - at);
    out.push({ chord: it.chord, start: r4(at), beats: r4(beats) });
    at += it.beats;
  }
  return out;
}

// ---------------------------------------------------------------- voice leading
// Every inversion of the chord's tones stacked closely from below `center`, within one octave of it.
function voicingCandidates(pcs, center) {
  const out = [];
  for (let r = 0; r < pcs.length; r++) {
    const order = [...pcs.slice(r), ...pcs.slice(0, r)];
    for (const base of [-12, 0]) {
      let prev = center - 7 + base;
      const notes = [];
      for (const pc of order) {
        let p = prev + mod12(pc - prev);
        if (notes.length && p === notes[notes.length - 1]) p += 12;
        notes.push(p); prev = p + 1;
      }
      if (notes[0] >= center - 12 && notes[notes.length - 1] <= center + 14) out.push(notes);
    }
  }
  return out.length ? out : [pcs.map((pc) => center - 6 + mod12(pc - (center - 6)))].map((n) => n.sort((a, b) => a - b));
}

// The inversion that moves the fewest semitones from `prev` (or sits closest to `center` for the first chord).
function voiceLead(pcs, prev, center) {
  let best = null, bestCost = Infinity;
  for (const cand of voicingCandidates(pcs, center)) {
    const mid = (cand[0] + cand[cand.length - 1]) / 2;
    let cost = Math.abs(mid - center) * 0.35;
    if (prev?.length) {
      const n = Math.min(prev.length, cand.length);
      for (let i = 0; i < n; i++) cost += Math.abs(cand[Math.round((i * (cand.length - 1)) / Math.max(1, n - 1))] - prev[Math.round((i * (prev.length - 1)) / Math.max(1, n - 1))]);
    }
    if (cost < bestCost) { bestCost = cost; best = cand; }
  }
  return best;
}

// Tones a hand would actually play: 9ths and 11ths fold into the octave, 5-note chords drop the 5th.
function handTones(chord) {
  const ints = [...new Set(chord.intervals.map((i) => (i >= 12 ? i - 12 : i)))].sort((a, b) => a - b);
  const trimmed = ints.length > 4 ? ints.filter((i) => i !== 7) : ints;
  return trimmed.map((i) => mod12(chord.rootPc + i));
}

const nearest = (pc, center) => center + ((mod12(pc - center) + 6) % 12) - 6;
const vel = (energy, accent = 0, lo = 1, hi = 127) => clamp(Math.round(48 + energy * 0.55 + accent), lo, hi);
// Seeded generator for small velocity variation.
export function seededRandom(seed) {
  let h = 2166136261;
  for (const c of String(seed)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  let s = h >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function emit(out, pitch, start, dur, v, spanStart, spanEnd) {
  const s = spanStart + start;
  if (s >= spanEnd - 1e-9 || pitch < 0 || pitch > 127) return;
  out.push({ pitch, start: r4(s), dur: r4(Math.max(1 / 32, Math.min(dur, spanEnd - s))), vel: clamp(Math.round(v), 1, 127) });
}
const sortNotes = (notes) => notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);

export const VOICINGS = ["piano", "felt", "guitar_strum", "arpeggio", "pad", "power_chords", "staccato_funk", "anime_piano", "cinematic_ballad", "neo_soul"];

/**
 * Chord part over a span. octave sets the register (4 = right hand around middle C); energy 0..100 drives rhythm
 * density and velocity. Returns notes { pitch, start, dur, vel } in absolute beats.
 */
export function buildChordProgression({ chords, spanStart = 0, spanBeats = 16, voicing = "piano", octave = 4, energy = 70, meterBeats = 4, key = null } = {}) {
  const e = clamp(fin(energy, 70), 0, 100), bpb = clamp(fin(meterBeats, 4), 1, 32), s0 = Math.max(0, fin(spanStart, 0));
  const span = clamp(fin(spanBeats, 16), 0, 4096), end = s0 + span;
  const style = VOICINGS.includes(voicing) ? voicing : "piano";
  const center = clamp(Math.round(12 * (clamp(fin(octave, 4), 1, 7) + 1) + 4), 30, 96);
  const tl = chordTimeline(chords, span, bpb, key);
  const out = [];
  let prev = null;
  for (const { chord, start, beats } of tl) {
    const tones = handTones(chord);
    const upper = voiceLead(tones, prev, center);
    prev = upper;
    let bass = nearest(chord.bassPc, center - 12);
    while (bass >= upper[0]) bass -= 12; // the left hand stays under the right
    const above = (pc) => bass + (mod12(pc - bass) || 12); // a chord tone placed just above the bass
    switch (style) {
      case "piano": {
        // Left hand root, right hand voice-led. Calm: one hit per chord; driving: half notes; peak: quarter comping.
        const step = e >= 80 ? 1 : e >= 50 ? Math.min(2, beats) : beats;
        for (let t = 0; t < beats - 1e-9; t += step) {
          const downbeat = (start + t) % bpb < 1e-9;
          const len = Math.min(step, beats - t) * (e >= 80 ? 0.8 : 0.96);
          emit(out, bass, start + t, len, vel(e, downbeat ? 6 : -4), s0, end);
          for (const [i, p] of upper.entries()) emit(out, p, start + t, len, vel(e, (downbeat ? 2 : -6) - i), s0, end);
        }
        break;
      }
      case "felt": {
        // Soft and intimate: a slow upward roll, low velocities, held for the whole chord.
        const roll = 0.04;
        emit(out, bass, start, beats * 0.98, vel(e * 0.45, -8), s0, end);
        for (const [i, p] of upper.entries()) emit(out, p, start + (i + 1) * roll, beats * 0.98 - (i + 1) * roll, vel(e * 0.45, -10 - i * 2), s0, end);
        break;
      }
      case "pad": {
        const all = [nearest(chord.bassPc, center - 12), ...upper];
        for (const [i, p] of all.entries()) emit(out, p, start, beats, vel(e * 0.6, -6 - i), s0, end);
        break;
      }
      case "guitar_strum": {
        // Six-string-like voicing: root, fifth, octave, then the voice-led upper tones.
        const fifth = chord.intervals.includes(7) ? above(chord.rootPc + 7) : above(chord.rootPc);
        const strings = [...new Set([bass, fifth, above(chord.rootPc), ...upper])].filter((p) => p >= bass).sort((a, b) => a - b).slice(0, 6);
        // Strum grid within a bar: D at 0, D/U pattern by energy.
        const pattern = e < 35 ? [[0, "D"]] : e < 70 ? [[0, "D"], [1, "D"], [1.5, "U"], [2.5, "U"], [3, "D"], [3.5, "U"]] : [[0, "D"], [0.5, "U"], [1, "D"], [1.5, "U"], [2, "D"], [2.5, "U"], [3, "D"], [3.5, "U"]];
        const scale = bpb / 4;
        const hits = [];
        for (let barAt = 0; barAt < beats - 1e-9; barAt += bpb) for (const [b, dir] of pattern) { const t = barAt + b * scale; if (t < beats - 1e-9) hits.push([t, dir]); }
        for (const [hi, [t, dir]] of hits.entries()) {
          const next = hi + 1 < hits.length ? hits[hi + 1][0] : beats;
          const order = dir === "D" ? strings : [...strings].reverse().slice(0, 4);
          for (const [i, p] of order.entries()) {
            const off = i * 0.018;
            emit(out, p, start + t + off, Math.max(0.1, next - t - off) * 0.95, vel(e, (dir === "D" ? 4 : -10) - i * 1.5 + (t % bpb < 1e-9 ? 5 : 0)), s0, end);
          }
        }
        break;
      }
      case "arpeggio": {
        // Flowing "let ring" arpeggio with organic phrase velocity contour instead of flat robotic ticks.
        const step = 0.5;
        const up = [...upper, upper[0] + 12];
        const cycle = [...up, ...up.slice(1, -1).reverse()];
        for (let t = 0, k = 0; t < beats - 1e-9; t += step, k++) {
          const phraseWave = Math.round(Math.sin((t / Math.max(1, beats)) * Math.PI) * 10);
          const onBeat = (start + t) % 1 < 1e-9;
          const ring = Math.min(beats - t, step * 2.6);
          emit(out, cycle[k % cycle.length], start + t, ring, vel(e, (onBeat ? 3 : -7) + phraseWave - 3), s0, end);
        }
        if (e >= 35) emit(out, bass, start, beats * 0.96, vel(e, -8), s0, end);
        break;
      }
      case "anime_piano": {
        // RADWIMPS / Shinkai two-hand accompaniment: flowing broken-tenth left hand + syncopated 3+3+2 right-hand shimmer.
        const hasFifth = chord.intervals.includes(7);
        const fifth = hasFifth ? above(chord.rootPc + 7) : above(chord.rootPc);
        const lhWave = [bass, fifth, bass + 12, upper[0], bass + 12, fifth, upper[0], upper[Math.min(1, upper.length - 1)]];
        const rhTop = upper[upper.length - 1];
        const bell = rhTop + 12 <= 96 ? rhTop + 12 : rhTop;
        for (let barAt = 0; barAt < beats - 1e-9; barAt += bpb) {
          const rem = Math.min(bpb, beats - barAt);
          if (e < 45) {
            // Fragile Intro: wide bass + sparse crystalline upper shimmer with generous air.
            emit(out, bass, start + barAt, rem * 0.96, vel(e * 0.7, -8), s0, end);
            if (rem >= 1.5) emit(out, fifth, start + barAt + 0.5, Math.min(rem - 0.5, 2.5), vel(e * 0.65, -14), s0, end);
            for (const [idx, off] of [[0, 1.0], [1, 2.5], [2, 3.5]]) {
              if (off < rem - 1e-9) emit(out, idx === 2 ? bell : upper[idx % upper.length], start + barAt + off, Math.min(rem - off, 1.8), vel(e * 0.72, idx === 2 ? -6 : -10), s0, end);
            }
          } else {
            // Flowing broken-tenth left hand (overlapping sustain pedal feel).
            const lhSteps = e >= 75 ? [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5] : [0, 0.5, 1, 1.5, 2, 2.5, 3];
            for (let k = 0; k < lhSteps.length; k++) {
              const t = barAt + lhSteps[k] * (bpb / 4);
              if (t >= beats - 1e-9) break;
              const p = lhWave[k % lhWave.length];
              const isDown = k === 0;
              emit(out, p, start + t, Math.min(beats - t, isDown ? rem * 0.95 : 1.6), vel(e, isDown ? 4 : -12 + (k % 4 === 2 ? 4 : 0)), s0, end);
              if (isDown && e >= 80 && bass - 12 >= 28) emit(out, bass - 12, start + t, rem * 0.92, vel(e, 2), s0, end);
            }
            // Right-hand syncopated 3+3+2 shimmer (0, 1.5, 3.0) + delicate upper sparkle.
            const rhGrid = e >= 80 ? [0, 1.5, 2.5, 3.0] : [0, 1.5, 3.0];
            for (const [gi, g] of rhGrid.entries()) {
              const t = barAt + g * (bpb / 4);
              if (t >= beats - 1e-9) continue;
              const len = Math.min(beats - t, gi === 0 ? 1.45 : 1.25);
              for (const [i, p] of upper.entries()) {
                emit(out, p, start + t + i * 0.012, len, vel(e, (g === 0 ? 2 : g === 1.5 ? 5 : -2) - i * 2), s0, end);
              }
              if (e >= 75 && g === 1.5) emit(out, bell, start + t + 0.025, Math.min(beats - t, 1.8), vel(e, 6), s0, end);
            }
          }
        }
        break;
      }
      case "cinematic_ballad": {
        // Film-score piano: deep warm bass, gently rolled middle harmony, and delicate high bell echoes.
        const top = upper[upper.length - 1];
        const sparkle = top + 12 <= 96 ? top + 12 : top;
        const lowOct = bass - 12 >= 28 ? bass - 12 : bass;
        emit(out, bass, start, beats * 0.98, vel(e * 0.85, -4), s0, end);
        if (e >= 65 && lowOct !== bass) emit(out, lowOct, start, beats * 0.96, vel(e * 0.85, -6), s0, end);
        for (const [i, p] of upper.entries()) {
          const off = (i + 1) * 0.035;
          if (off < beats) emit(out, p, start + off, Math.max(0.25, beats * 0.96 - off), vel(e * 0.8, -6 - i * 2), s0, end);
        }
        if (beats >= 2.5) emit(out, sparkle, start + beats * 0.55, Math.min(beats * 0.45, 1.8), vel(e * 0.72, -10), s0, end);
        if (beats >= 3.5 && e >= 45) emit(out, upper[0] + 12 <= 92 ? upper[0] + 12 : top, start + beats * 0.82, Math.min(beats * 0.25, 1.2), vel(e * 0.65, -14), s0, end);
        break;
      }
      case "neo_soul": {
        // Warm rolled chords + behind-the-beat soft ghost comping stabs.
        for (let barAt = 0; barAt < beats - 1e-9; barAt += bpb) {
          const rem = Math.min(bpb, beats - barAt);
          emit(out, bass, start + barAt, rem * 0.92, vel(e * 0.82, -2), s0, end);
          for (const [i, p] of upper.entries()) {
            const off = i * 0.028;
            if (barAt + off < beats) emit(out, p, start + barAt + off, Math.min(rem - off, rem * 0.62), vel(e * 0.82, -4 - i * 2), s0, end);
          }
          // Soft syncopated ghost re-strikes on the "and of 2" and "and of 4".
          const ghosts = e >= 60 ? [1.75, 3.5] : [2.5];
          for (const g of ghosts) {
            const t = barAt + g * (bpb / 4);
            if (t >= beats - 1e-9) continue;
            for (const [i, p] of upper.slice(-3).entries()) {
              emit(out, p, start + t + i * 0.015, Math.min(beats - t, 0.42), vel(e * 0.75, -16 - i * 2), s0, end);
            }
          }
        }
        break;
      }
      case "power_chords": {
        // Root, fifth, octave low on the neck; palm-muted 8ths when driving, ringing half notes when calm.
        const root = nearest(chord.rootPc, clamp(center - 18, 38, 52)); // power chords ignore a slash bass
        const voice = [root, root + 7, root + 12];
        const step = e >= 60 ? 0.5 : e >= 35 ? 1 : Math.min(2, beats);
        for (let t = 0; t < beats - 1e-9; t += step) {
          const accent = (start + t) % bpb < 1e-9 ? 8 : (start + t) % 1 < 1e-9 ? 0 : -8;
          const len = step <= 0.5 ? step * 0.55 : step * 0.95;
          for (const [i, p] of voice.entries()) emit(out, p, start + t + i * 0.006, len, vel(e, accent - i * 2), s0, end);
        }
        break;
      }
      case "staccato_funk": {
        // Upper-structure stabs (3rd, 7th, 9th region) on a syncopated 16th grid.
        const stab = upper.slice(-3);
        const grid = e >= 70 ? [0, 0.75, 1.5, 2, 2.75, 3.5] : [0, 1.5, 2.75];
        for (let barAt = 0; barAt < beats - 1e-9; barAt += bpb) {
          for (const g of grid) {
            const t = barAt + g * (bpb / 4);
            if (t >= beats - 1e-9) continue;
            for (const [i, p] of stab.entries()) emit(out, p, start + t, 0.18, vel(e, (g === 0 ? 6 : -2) - i), s0, end);
          }
        }
        break;
      }
    }
  }
  return sortNotes(out);
}

export const BASS_STYLES = ["root", "eighth_rock", "walking", "house", "sub_duck", "post_punk"];

// Bassline over a span; register sits around E1..G2 (post-punk plays an octave up, melodic, like a lead bass).
export function buildBassline({ chords, spanStart = 0, spanBeats = 16, style = "root", energy = 70, meterBeats = 4, key = null } = {}) {
  const e = clamp(fin(energy, 70), 0, 100), bpb = clamp(fin(meterBeats, 4), 1, 32), s0 = Math.max(0, fin(spanStart, 0));
  const span = clamp(fin(spanBeats, 16), 0, 4096), end = s0 + span;
  const st = BASS_STYLES.includes(style) ? style : "root";
  const tl = chordTimeline(chords, span, bpb, key);
  const out = [];
  const home = st === "post_punk" ? 47 : st === "sub_duck" ? 33 : 38; // post-punk bass plays high, like a lead
  for (const [ci, { chord, start, beats }] of tl.entries()) {
    const root = nearest(chord.bassPc, home);
    const tone = (pc) => root + (mod12(pc - root) || 12); // a chord tone above the bass note
    const third = tone(chord.pcs[1] ?? chord.rootPc + 7);
    const fifth = tone(chord.rootPc + (chord.intervals.includes(7) ? 7 : chord.intervals.includes(6) ? 6 : 8));
    const nextRoot = tl[ci + 1] ? nearest(tl[ci + 1].chord.bassPc, home) : root;
    // Approach into the next chord: a half step below or above, else a scale step, else its fifth; the first that
    // stays in the key and puts no chord tone a minor 9th above it (that rub is the one ears hear as a mistake).
    const approach = () => {
      const scale = key != null ? parseKey(key).scalePcs : null;
      const ok = (p) => (!scale || scale.includes(mod12(p))) && !chord.pcs.some((pc) => mod12(pc - p) === 1);
      const below = scale ? [1, 2].map((d) => nextRoot - d).find((p) => scale.includes(mod12(p))) : nextRoot - 2;
      const above = scale ? [1, 2].map((d) => nextRoot + d).find((p) => scale.includes(mod12(p))) : nextRoot + 2;
      return [nextRoot - 1, nextRoot + 1, below, above, nextRoot - 5].find((p) => p != null && ok(p)) ?? root;
    };
    switch (st) {
      case "root": {
        const step = e >= 55 ? Math.min(2, beats) : beats;
        for (let t = 0; t < beats - 1e-9; t += step) emit(out, root, start + t, Math.min(step, beats - t) * 0.94, vel(e, t === 0 ? 4 : -4), s0, end);
        break;
      }
      case "sub_duck":
        // One long sub per chord: leaves room for the kick, the sidechain does the pumping.
        emit(out, root, start, beats * 0.98, vel(e * 0.8, 4), s0, end);
        break;
      case "eighth_rock": {
        for (let t = 0, k = 0; t < beats - 1e-9; t += 0.5, k++) {
          const last = t >= beats - 0.5 - 1e-9;
          // Driving 8ths on the root, the octave on the final 8th at high energy, an approach into the next chord.
          let p = root;
          if (last && tl[ci + 1] && nextRoot !== root) p = approach();
          else if (last && e >= 70) p = root + 12;
          emit(out, p, start + t, 0.42, vel(e, k % 2 ? -8 : (start + t) % bpb < 1e-9 ? 6 : 0), s0, end);
        }
        break;
      }
      case "walking": {
        for (let t = 0, k = 0; t < beats - 1e-9; t += 1, k++) {
          const last = t >= beats - 1 - 1e-9;
          const p = k === 0 ? root : last && tl[ci + 1] ? approach() : [third, fifth, root + 12, fifth][k % 4];
          emit(out, p, start + t, 0.9, vel(e, k === 0 ? 4 : -4), s0, end);
        }
        break;
      }
      case "house": {
        // Off-beat 8ths, octave jump on every other one.
        for (let t = 0.5, k = 0; t < beats - 1e-9; t += 1, k++) emit(out, k % 2 && e >= 50 ? root + 12 : root, start + t, 0.4, vel(e, k % 2 ? -4 : 2), s0, end);
        break;
      }
      case "post_punk": {
        // Melodic driving 8ths: root, root, fifth, octave, a falling answer in the second half of the bar.
        const figure = [root, root, fifth, root + 12, fifth + (e >= 60 ? 5 : 0), fifth, third, root];
        for (let t = 0, k = 0; t < beats - 1e-9; t += 0.5, k++) emit(out, figure[k % 8], start + t, 0.44, vel(e, k % 8 === 0 ? 8 : k % 2 ? -6 : 0), s0, end);
        break;
      }
    }
  }
  return sortNotes(out);
}

// ---------------------------------------------------------------- drums
export const DRUM_STYLES = ["jrock", "post_punk", "stadium_90s", "lofi", "house", "trap", "metal", "pop", "boom_bap", "dnb", "jazz", "cinematic"];

// One 16-step bar per style. kick/snare/clap: main hits; ghosts: quiet snare on off-beat 16ths; hats: 4, 8 or 16 per
// bar; open: open-hat steps from energy 60; lift: the cymbal a high-energy section (energy >= 82) rides instead of
// the closed hat; rolls: hat ratchets on the turnaround; fill: how the last two beats of a section speak.
const GROOVES = {
  pop: { kick: [0, 8, 10], snare: [4, 12], ghosts: [7, 15], hats: 8, open: [14], lift: "ride", fill: "rock" },
  jrock: { kick: [0, 7, 8, 10], snare: [4, 12], ghosts: [3, 11, 15], hats: 8, open: [14], lift: "ride", fill: "rock" },
  post_punk: { kick: [0, 8, 10], snare: [4, 12], ghosts: [7], hats: 16, open: [], tomAccent: [14], lift: "oh", fill: "rock" },
  stadium_90s: { kick: [0, 8, 9], snare: [4, 12], ghosts: [], hats: 8, open: [2, 6, 10, 14], lift: "ride", fill: "rock" },
  lofi: { kick: [0, 7, 10], snare: [4, 12], ghosts: [9, 15], hats: 8, open: [], rim: [14], fill: "sparse" },
  house: { kick: [0, 4, 8, 12], clap: [4, 12], ghosts: [], hats: 16, open: [2, 6, 10, 14], fill: "clap" },
  trap: { kick: [0, 7, 11], snare: [8], clapOnSnare: true, ghosts: [], hats: 8, rolls: true, open: [], fill: "roll" },
  metal: { kick: [0, 2, 4, 6, 8, 10, 12, 14], snare: [4, 12], ghosts: [], hats: 8, open: [], lift: "ride", fill: "rock" },
  boom_bap: { kick: [0, 7, 10], snare: [4, 12], ghosts: [3, 11, 15], hats: 8, open: [], fill: "sparse" },
  dnb: { kick: [0, 10], snare: [4, 12], ghosts: [7, 9, 15], hats: 8, open: [], lift: "ride", dnbRoll: true, fill: "roll" },
  jazz: { kick: [0, 8], feather: true, snare: [], ghosts: [3, 11, 14], hats: 0, open: [], ridePattern: [0, 4, 6, 8, 12, 14], footHat: [4, 12], fill: "jazz" },
  cinematic: { kick: [0, 8], snare: [12], ghosts: [], hats: 4, open: [], tomAccent: [6, 10, 14], lift: "ride", fill: "toms" },
};
const GHOST_STYLES = new Set(["pop", "jrock", "post_punk", "lofi", "boom_bap", "jazz", "dnb"]);

/**
 * Drum hits { step, drum, vel, ratchet? } for a span of sixteenth steps. energy 0..100 thickens hats, adds ghost
 * notes, opens hats, lifts the cymbal to a ride or open hat at 82 and up, crashes the downbeat; fill (true, or the
 * number of steps) closes the span with a style-shaped turnaround over its last two beats.
 */
export function buildDrumGroove({ spanStartStep = 0, spanSteps = 64, style = "pop", energy = 70, fill = false, stepsPerBar = 16, seed = "" } = {}) {
  const e = clamp(fin(energy, 70), 0, 100), spb = clamp(Math.round(fin(stepsPerBar, 16)), 4, 64);
  const s0 = Math.max(0, Math.round(fin(spanStartStep, 0))), n = clamp(Math.round(fin(spanSteps, 64)), 0, 1 << 16);
  const st = DRUM_STYLES.includes(style) ? style : "pop";
  const g = GROOVES[st];
  const rand = seededRandom(`${st}:${seed}:${s0}`);
  const jit = (v, amt = 4) => clamp(Math.round(v + (rand() * 2 - 1) * amt), 1, 127);
  const fillLen = fill === true ? Math.min(spb / 2, n) : clamp(Math.round(fin(fill, 0)), 0, n);
  const hits = new Map();
  const put = (step, drum, v, ratchet = 0) => {
    if (step < 0 || step >= n) return;
    const k = `${step}:${drum}`, prev = hits.get(k);
    if (!prev || prev.vel < v) hits.set(k, { step: s0 + step, drum, vel: clamp(Math.round(v), 1, 127), ...(ratchet > 1 ? { ratchet: clamp(ratchet, 2, 4) } : {}) });
  };
  const base = 60 + e * 0.5; // 60..110
  const scale = spb / 16;
  const at = (barStart, s16) => barStart + Math.round(s16 * scale);
  const grooveEnd = n - fillLen;
  const lifted = Boolean(g.lift) && e >= 82;
  const ghostVel = () => clamp(jit(34 + (e - 35) * 0.25, 4), 34, 52);
  for (let bar = 0, bs = 0; bs < grooveEnd; bar++, bs += spb) {
    const inBar = (s16) => at(bs, s16) < grooveEnd;
    // Kick: metal doubles to 16ths at peak energy; low energy keeps the downbeats only. Downbeats lead, pickups and
    // the "and" sit lower, so the low end breathes instead of hammering.
    const kicks = st === "metal" && e >= 80 ? Array.from({ length: 16 }, (_, i) => i) : e < 30 ? g.kick.filter((s) => s % 8 === 0) : g.kick;
    for (const s of kicks) {
      if (!inBar(s)) continue;
      const accent = s % 8 === 0 ? 10 : s % 4 === 0 ? 2 : s % 2 === 0 ? -6 : -12;
      put(at(bs, s), "kick", g.feather ? jit(36 + e * 0.12, 4) : jit(base + accent));
    }
    // Backbeat: beat 4 a touch harder than beat 2, like a drummer leaning into the bar line.
    for (const s of g.snare || []) {
      if (!inBar(s)) continue;
      put(at(bs, s), "snare", jit(base + (s >= 12 ? 14 : 10), 3));
      if (g.clapOnSnare && e >= 50) put(at(bs, s), "clap", jit(base, 3));
    }
    for (const s of g.clap || []) if (inBar(s)) put(at(bs, s), "clap", jit(base + 6, 3));
    // Ghost notes: quiet snare strokes on off-beat 16ths, from medium energy up (34..52 velocity).
    if (e >= 35) for (const s of g.ghosts) if (inBar(s)) put(at(bs, s), "snare", ghostVel());
    for (const s of g.rim || []) if (e >= 35 && inBar(s)) put(at(bs, s), "rim", jit(40 + e * 0.15, 4));
    if (g.ridePattern) {
      // Jazz: the ride carries time (beats plus the skip notes), the hat foot closes on 2 and 4.
      for (const s of g.ridePattern) if (inBar(s)) put(at(bs, s), "ride", jit(base - (s % 4 === 0 ? 14 : 26), 5));
      for (const s of g.footHat) if (inBar(s)) put(at(bs, s), "ch", jit(42 + e * 0.1, 3));
    } else if (lifted) {
      // Chorus lift: 8ths on a ride (bell-ish accent on the beat) or a washy half-open hat instead of the closed hat.
      for (let s = 0; s < 16; s += 2) if (inBar(s)) put(at(bs, s), g.lift, jit(base - (g.lift === "oh" ? 20 : 12) - (s % 4 === 0 ? 0 : 14), 5));
    } else if (g.hats) {
      // Hats: quarters, 8ths or 16ths by style and energy, accents on the beat, a softer "and"; open hats from 60 up.
      const hatStep = g.hats === 4 ? 4 : g.hats === 16 || e >= 85 ? 1 : 2;
      for (let s = 0; s < 16; s += hatStep) {
        if (!inBar(s)) continue;
        if (e >= 60 && g.open.includes(s)) { put(at(bs, s), "oh", jit(base - 18)); continue; }
        const accent = s % 4 === 0 ? 0 : s % 2 === 0 ? -14 : -24;
        put(at(bs, s), "ch", jit(base - 22 + accent, 6));
      }
    }
    // Trap rolls: the last beat of every other bar turns into hat ratchets that rise (a 16th, a triplet, a 32nd).
    if (g.rolls && e >= 55 && bar % 2 === 1) {
      [[12, 2], [13, 0], [14, 3], [15, e >= 80 ? 4 : 2]].forEach(([s, r], i) => { if (inBar(s)) put(at(bs, s), "ch", jit(54 + i * 11, 3), r); });
    }
    // DnB: a short hat flick into every fourth bar.
    if (g.dnbRoll && e >= 70 && bar % 4 === 3 && inBar(15)) put(at(bs, 15), lifted ? "ride" : "ch", jit(64, 3), 2);
    for (const s of g.tomAccent || []) if (e >= (st === "cinematic" ? 40 : 70) && inBar(s)) put(at(bs, s), "tom", jit(base - 6 - (s === 14 ? 0 : 8)));
    // Crash on the first downbeat of the span, and every 4 bars at peak energy.
    if ((bar === 0 && e >= 60) || (e >= 85 && bar % 4 === 0)) put(at(bs, 0), "crash", jit(base));
  }
  if (fillLen > 0) {
    // Turnaround over the last steps, rising into the next section (its crash belongs to that section).
    const f0 = n - fillLen;
    for (let s = f0; s < n; s++) {
      const i = s - f0, p = (i + 1) / fillLen, half = i < fillLen / 2;
      const v = 55 + p * (40 + e * 0.25);
      switch (g.fill) {
        case "clap": put(s, s % 2 ? "snare" : "clap", v); break;
        case "roll":
          // Snare roll: steady 16ths that turn into ratchets near the end (trap and DnB build-ups).
          put(s, "snare", v, p > 0.75 ? 3 : p > 0.5 ? 2 : 0);
          break;
        case "sparse": if (i % 2 === 0 || i === fillLen - 1) put(s, half ? "snare" : "tom", v - 6); break;
        case "jazz": if (i % 3 !== 1) put(s, i % 3 === 0 ? "snare" : "tom", v - 10); break;
        case "toms": put(s, half && i % 2 ? "snare" : "tom", v + 4); break;
        default: put(s, half ? "snare" : "tom", half && i % 2 ? v - 14 : v);
      }
      if (s % 4 === 0) put(s, "kick", g.feather ? 50 : base);
    }
  }
  return [...hits.values()].sort((a, b) => a.step - b.step || a.drum.localeCompare(b.drum));
}

// ---------------------------------------------------------------- groove
/**
 * Seeded micro-timing. swing 0..1 delays off-beat 8ths up to a triplet feel; strumMs spreads notes that start
 * together from low to high; humanizeMs nudges every start (and velocity a little) by a repeatable amount.
 * Ends stay where they were, so legato lines stay legato. Returns new notes sorted by start; input is untouched.
 */
export function humanizeLayerNotes(notes, { swing = 0, strumMs = 0, humanizeMs = 0, bpm = 120, seed = "groove" } = {}) {
  const list = Array.isArray(notes) ? notes.filter((n) => n && Number.isFinite(n.start) && Number.isFinite(n.pitch)) : [];
  let sw = fin(swing, 0); if (sw > 1) sw /= 100;
  sw = clamp(sw, 0, 1);
  const beatsPerMs = clamp(fin(bpm, 120), 20, 400) / 60000;
  const strum = clamp(fin(strumMs, 0), 0, 120) * beatsPerMs, human = clamp(fin(humanizeMs, 0), 0, 60) * beatsPerMs;
  const rand = seededRandom(seed);
  const chordRank = new Map();
  if (strum > 0) {
    const groups = new Map();
    for (const n of list) { const k = r4(n.start); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
    for (const g of groups.values()) if (g.length > 1) [...g].sort((a, b) => a.pitch - b.pitch).forEach((n, i) => chordRank.set(n, i));
  }
  const out = list.map((n) => {
    let start = n.start;
    const frac = ((n.start % 1) + 1) % 1;
    if (sw > 0 && Math.abs(frac - 0.5) < 0.02) start += sw * (1 / 6);
    if (chordRank.has(n)) start += chordRank.get(n) * strum;
    const r1 = rand(), r2 = rand();
    if (human > 0) start += (r1 * 2 - 1) * human;
    start = Math.max(0, start);
    const endAt = n.start + (n.dur ?? 0.25);
    const v = Number.isFinite(n.vel) ? clamp(Math.round(n.vel + (human > 0 ? (r2 * 2 - 1) * 4 : 0)), 1, 127) : n.vel;
    return { ...n, start: r4(start), dur: r4(Math.max(1 / 64, endAt - start)), ...(v != null ? { vel: v } : {}) };
  });
  return out.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}
