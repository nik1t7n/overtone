// ABC score <-> editable note model.
// Reading uses ABCJS (studio/vendor: a copy of the abcjs 6.5.2 the service ships), so every construct the
// service writes (voices, ties, chords, inline meter changes) is understood the same way.
// Writing produces the service's own style: L:1/32, one V: block per voice, four bars a line.

export const UNIT = 1 / 32;          // whole notes per ABC length unit
export const GRID = 1 / 16;          // edit grid, whole notes

const NATURAL = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const MAJOR_FIFTHS = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7 };
const MODE_SHIFT = { "": 0, maj: 0, ion: 0, mix: -1, dor: -2, m: -3, min: -3, aeo: -3, phr: -4, loc: -5, lyd: 1 };
const SHARP_ORDER = "FCGDAEB";
const FLAT_ORDER = "BEADGCF";
const PITCH_CLASS = (n) => ((n % 12) + 12) % 12;

// Accidentals implied by a K: value, e.g. "Bb", "F#m", "D dor".
export function keySignature(key) {
  const match = String(key || "C").trim().match(/^([A-Ga-g])([#b]?)\s*([A-Za-z]*)/);
  if (!match) return { acc: {}, flats: false };
  const tonic = match[1].toUpperCase() + match[2];
  const word = match[3].toLowerCase();
  const shift = word === "m" ? -3 : MODE_SHIFT[word.slice(0, 3)] ?? 0;
  const tonicPc = PITCH_CLASS(NATURAL[tonic[0]] + (tonic[1] === "#" ? 1 : tonic[1] === "b" ? -1 : 0));
  let base = MAJOR_FIFTHS[tonic];
  if (base === undefined) base = Object.entries(MAJOR_FIFTHS).find(([name]) =>
    PITCH_CLASS(NATURAL[name[0]] + (name[1] === "#" ? 1 : name[1] === "b" ? -1 : 0)) === tonicPc)?.[1] ?? 0;
  let fifths = base + shift;
  if (fifths > 7) fifths -= 12;
  if (fifths < -7) fifths += 12;
  const acc = {};
  if (fifths > 0) for (const letter of SHARP_ORDER.slice(0, fifths)) acc[letter] = 1;
  if (fifths < 0) for (const letter of FLAT_ORDER.slice(0, -fifths)) acc[letter] = -1;
  return { acc, flats: fifths < 0 };
}

export function emptyModel() {
  return {
    tempo: 100, key: "C", meter: "4/4",
    bars: Array(8).fill(1),
    voices: [{ id: "1", head: "", notes: [] }],
    chords: [], chordVoice: 0,
  };
}

const meterLength = (text) => {
  const m = String(text || "").match(/(\d+)\s*\/\s*(\d+)/);
  if (m) return Number(m[1]) / Number(m[2]);
  if (/^C\|/.test(text)) return 1;
  if (/^C/.test(text)) return 1;
  return 1;
};

// Parse ABC text into the note model. Throws when ABCJS cannot read it.
export function fromABC(source) {
  const ABCJS = globalThis.ABCJS;
  if (!ABCJS) throw new Error("ABCJS is not loaded");
  const tune = ABCJS.parseOnly(source)[0];
  if (!tune || !tune.lines?.length) throw new Error("empty score");
  const sound = tune.setUpAudio({ chordsOff: true });
  const header = source.split(/\n/);
  const field = (name) => header.find((line) => line.startsWith(name + ":"))?.slice(name.length + 1).trim();
  const meter = field("M") || "4/4";
  const key = (field("K") || "C").replace(/%.*/, "").trim() || "C";

  // Voice declarations, in order of first appearance.
  const declared = [];
  for (const m of source.matchAll(/^V:\s*(\S+)([^\n]*)$/gm)) if (!declared.some((v) => v.id === m[1])) declared.push({ id: m[1], head: m[2].trim() });

  // Walk the staff lines for bar positions and chord symbols per voice.
  const walks = new Map();
  for (const line of tune.lines) (line.staff || []).forEach((staff, s) => (staff.voices || []).forEach((elements, v) => {
    const k = `${s}:${v}`;
    const walk = walks.get(k) || { time: 0, bars: [], chords: [] };
    for (const el of elements) {
      if (el.el_type === "note") {
        if (el.chord?.length) walk.chords.push({ time: walk.time, name: el.chord[0].name });
        walk.time += el.duration || 0;
      } else if (el.el_type === "bar" && walk.time > (walk.bars.at(-1) ?? 0) + 1e-9) walk.bars.push(walk.time);
    }
    walks.set(k, walk);
  }));
  const walkList = [...walks.values()];
  const first = walkList[0] || { bars: [], chords: [], time: 0 };
  const bars = [];
  let prev = 0;
  for (const t of first.bars) { bars.push(t - prev); prev = t; }
  if (first.time > prev + 1e-9) bars.push(first.time - prev);

  const tracks = sound.tracks.map((track) => track.filter((e) => e.cmd === "note").map((e) => ({ pitch: e.pitch, start: e.start, dur: e.duration })));
  const count = Math.max(tracks.length, declared.length, 1);
  const voices = Array.from({ length: count }, (_, i) => ({
    id: declared[i]?.id || String(i + 1), head: declared[i]?.head || "", notes: tracks[i] || [],
  }));
  const chordVoice = Math.max(0, walkList.findIndex((w) => w.chords.length));
  const model = {
    tempo: Math.round(sound.tempo || tune.getBpm?.() || 120), key, meter,
    bars: bars.length ? bars : [meterLength(meter)], voices,
    chords: walkList[chordVoice]?.chords || [], chordVoice,
  };
  coverNotes(model);
  return model;
}

// Make sure the bars reach past the last note.
export function coverNotes(model) {
  const end = Math.max(0, ...model.voices.flatMap((v) => v.notes.map((n) => n.start + n.dur)));
  let total = model.bars.reduce((a, b) => a + b, 0);
  const last = model.bars.at(-1) || meterLength(model.meter);
  while (total < end - 1e-9) { model.bars.push(last); total += last; }
  return model;
}

export const modelLength = (model) => model.bars.reduce((a, b) => a + b, 0);

function meterText(length, model) {
  if (Math.abs(length - meterLength(model.meter)) < 1e-9) return model.meter;
  for (const d of [4, 8, 16, 32]) { const n = length * d; if (Math.abs(n - Math.round(n)) < 1e-9) return `${Math.round(n)}/${d}`; }
  return model.meter;
}

function spell(midi, keyAcc, barAcc, preferFlat) {
  const options = [];
  for (const letter of "CDEFGAB") for (const alter of [0, 1, -1]) {
    const base = midi - alter;
    if (PITCH_CLASS(base) !== NATURAL[letter]) continue;
    const octave = Math.floor(base / 12) - 5;
    const slot = letter + octave;
    const current = barAcc.has(slot) ? barAcc.get(slot) : (keyAcc[letter] || 0);
    options.push({ letter, alter, octave, slot, free: current === alter, inKey: (keyAcc[letter] || 0) === alter });
  }
  const rank = (o) => (o.free && o.inKey ? 0 : o.free ? 1 : o.inKey ? 2 : o.alter === 0 ? 3 : (o.alter === -1) === preferFlat ? 4 : 5);
  options.sort((a, b) => rank(a) - rank(b));
  const pick = options[0];
  let prefix = "";
  if (!pick.free) { prefix = pick.alter === 1 ? "^" : pick.alter === -1 ? "_" : "="; barAcc.set(pick.slot, pick.alter); }
  const name = pick.octave >= 1 ? pick.letter.toLowerCase() + "'".repeat(pick.octave - 1)
    : pick.letter + ",".repeat(-pick.octave);
  return prefix + name;
}

const lengthToken = (units) => (units === 1 ? "" : String(units));
const chordName = (name) => name.replace(/♯/g, "#").replace(/♭/g, "b").replace(/"/g, "");

function writeBar(notes, chords, barStart, barLength, sig, multiplier = 1) {
  const units = Math.round(barLength / UNIT);
  const barAcc = new Map();
  const toUnit = (t) => Math.round((t - barStart) / UNIT);
  const events = [];
  for (const n of notes) {
    const end = n.start + n.dur;
    if (n.start >= barStart + barLength - 1e-9 || end <= barStart + 1e-9) continue;
    const s = Math.max(0, toUnit(n.start));
    const e = Math.min(units, toUnit(end));
    if (e <= s) continue;
    events.push({ s, e, pitch: n.pitch, tie: end > barStart + barLength + 1e-9 });
  }
  events.sort((a, b) => a.s - b.s || a.pitch - b.pitch);
  const groups = [];
  for (const ev of events) {
    const g = groups.at(-1);
    if (g && g.s === ev.s) g.notes.push(ev); else groups.push({ s: ev.s, notes: [ev] });
  }
  const marks = chords.map((c) => ({ at: toUnit(c.time), name: chordName(c.name) })).filter((c) => c.at >= 0 && c.at < units);
  const out = [];
  let cursor = 0, gi = 0;
  const chordFor = (a, b) => {
    const i = marks.findIndex((m) => m.at >= a && m.at < b);
    if (i < 0) return "";
    const [m] = marks.splice(i, 1);
    return `"${m.name}"`;
  };
  while (cursor < units) {
    const g = groups[gi];
    if (g && g.s <= cursor) {
      const next = groups[gi + 1]?.s ?? units;
      const end = Math.max(cursor + 1, Math.min(next, Math.max(...g.notes.map((n) => n.e))));
      const len = end - cursor;
      const tie = end === units && g.notes.some((n) => n.tie && n.e === units);
      const pitches = [...new Set(g.notes.map((n) => n.pitch))];
      const body = pitches.map((p) => spell(p, sig.acc, barAcc, sig.flats));
      const token = (body.length > 1 ? `[${body.join("")}]` : body[0]) + lengthToken(len * multiplier) + (tie ? "-" : "");
      out.push(chordFor(cursor, end) + token);
      cursor = end; gi++;
      while (groups[gi] && groups[gi].s < cursor) gi++;
    } else {
      let end = g ? g.s : units;
      const nextMark = marks.filter((m) => m.at > cursor && m.at < end).map((m) => m.at)[0];
      if (nextMark !== undefined) end = nextMark;
      out.push(chordFor(cursor, end) + "z" + lengthToken((end - cursor) * multiplier));
      cursor = end;
    }
  }
  return out.join("");
}

export function toABC(model) {
  const sig = keySignature(model.key);
  const multi = model.voices.length > 1 || model.voices[0].head;
  const lines = ["X:1", "T:", `M:${model.meter}`, "L:1/32", `Q:1/4=${Math.round(model.tempo)}`];
  if (multi) for (const v of model.voices) lines.push(`V: ${v.id}${v.head ? " " + v.head : ""}`);
  lines.push(`K:${model.key}`);
  const starts = [];
  let t = 0;
  for (const len of model.bars) { starts.push(t); t += len; }
  const sorted = model.voices.map((v) => [...v.notes].sort((a, b) => a.start - b.start));
  for (let b = 0; b < model.bars.length; b += 4) {
    model.voices.forEach((voice, vi) => {
      if (multi) lines.push(`V: ${voice.id}`);
      let text = "";
      for (let k = b; k < Math.min(b + 4, model.bars.length); k++) {
        const len = model.bars[k];
        const prevLen = k === 0 ? meterLength(model.meter) : model.bars[k - 1];
        if (Math.abs(len - prevLen) > 1e-9) text += `[M:${meterText(len, model)}]`;
        const chords = vi === model.chordVoice ? model.chords.filter((c) => c.time >= starts[k] - 1e-9 && c.time < starts[k] + len - 1e-9) : [];
        text += writeBar(sorted[vi], chords, starts[k], len, sig) + "|";
      }
      lines.push(text);
    });
  }
  return lines.join("\n") + "\n";
}
