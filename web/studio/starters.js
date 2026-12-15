// Four instant-play Vibe starters: complete multi-layer songs built from the theory engine (voice-led chords,
// basslines, grooves) plus a chord-tone hook, so a blank studio becomes music in one click. Pure and deterministic:
// the same starter always gives the same notes, and every one passes the self-critic cleanly.
import { buildChordProgression, buildBassline, buildDrumGroove, humanizeLayerNotes, chordTimeline, seededRandom } from "./theory.js";
import { normalize, meterBeats } from "./song_ir.js";

const SECTION_BARS = { intro: 4, verse: 8, pre: 4, chorus: 8 };
const SECTION_NAMES = { intro: "Intro", verse: "Verse", pre: "Pre", chorus: "Chorus" };

// A hook from chord tones: each chord gets one rhythm cell, pitches walk by small steps along a rising-then-falling
// phrase, accents land on the beat. Chord tones only, so it never rubs against the harmony.
function buildHook({ chords, spanStart, spanBeats, key, energy, cells, low, high, seed }) {
  const rand = seededRandom(seed);
  const out = [];
  let prev = Math.round((low + high) / 2);
  chordTimeline(chords, spanBeats, 4, key).forEach(({ chord, start, beats }, ci) => {
    const cell = cells[ci % cells.length];
    const pool = [];
    for (let p = low; p <= high; p++) if (chord.pcs.includes(((p % 12) + 12) % 12)) pool.push(p);
    cell.forEach(([at, dur], k) => {
      if (at >= beats - 1e-9) return;
      const rise = ci % 2 === 0 ? 1 : -1;
      const aim = prev + rise * (k === 0 ? 1 : 2) + Math.round((rand() - 0.5) * 3);
      const pitch = pool.reduce((a, b) => (Math.abs(b - aim) < Math.abs(a - aim) || (Math.abs(b - aim) === Math.abs(a - aim) && b !== prev) ? b : a), pool[0]);
      const next = cell[k + 1]?.[0] ?? beats;
      out.push({ pitch, start: +(spanStart + start + at).toFixed(4), dur: +Math.max(0.125, Math.min(dur, next - at - 0.02, beats - at)).toFixed(4),
        vel: Math.min(122, Math.round(66 + energy * 0.34 + (at % 1 === 0 ? 8 : 0) - k)) });
      prev = pitch;
    });
  });
  return out;
}

const rhythmOf = (bars) => bars.map((cell) => cell.map(([at, dur]) => [at, dur]));

const STARTER_DEFS = [
  {
    id: "tokyo-rain", title: "Tokyo Rain", genre: "J-Rock", tag: "Neon anthem", bpm: 126, key: "Eb major",
    energy: { intro: 35, verse: 58, pre: 78, chorus: 95 },
    bus: { warmth: 38, space: 36, glue: 55, sidechain: 20 },
    chords: { intro: "Ab Bb Gm Cm", verse: "Eb Bb Cm Ab", pre: "Fm Gm Ab Bb", chorus: "Ab Bb Gm Cm" },
    parts: [
      { id: "felt-piano", name: "Felt Piano", role: "chords", instrument: "felt", kind: "chords", voicing: "felt", octave: 4, volume: 0.72, groove: { strumMs: 14, humanizeMs: 5 } },
      { id: "lead-guitar", name: "Singing Electric Guitar", role: "melody", instrument: "rock_guitar", kind: "hook", sections: ["pre", "chorus"], low: 70, high: 86, volume: 0.62,
        cells: rhythmOf([[[0, 1.5], [1.5, 0.5], [2, 1], [3, 1]], [[0, 0.5], [0.5, 1.5], [2, 2]]]) },
      { id: "rock-bass", name: "Eighth Rock Bass", role: "bass", instrument: "rockbass", kind: "bass", style: "eighth_rock", volume: 0.78 },
      { id: "jrock-drums", name: "J-Rock Drums", role: "drums", drumKit: "rock", kind: "drums", style: "jrock", volume: 0.82 },
    ],
  },
  {
    id: "kino-midnight", title: "Kino Midnight", genre: "Post-Punk", tag: "Cold romance", bpm: 128, key: "E minor",
    energy: { intro: 40, verse: 62, pre: 76, chorus: 90 },
    bus: { warmth: 52, space: 48, glue: 45, sidechain: 15 },
    chords: { intro: "Em C", verse: "Em C G D", pre: "Am C Em D", chorus: "C G D Em" },
    parts: [
      { id: "post-punk-bass", name: "Melodic Post-Punk Bass", role: "bass", instrument: "rockbass", kind: "bass", style: "post_punk", volume: 0.78, fx: { chorus: 0.35, drive: 0.14 } },
      { id: "chorus-guitar", name: "Post-Punk Chorus Guitar", role: "chords", instrument: "postpunk_guitar", kind: "chords", voicing: "arpeggio", octave: 4, volume: 0.68, fx: { drive: 0.16, chorus: 0.82, delay: 0.42, reverb: 0.45, tone: 0.52, sustain: 0.86, pan: -0.18 } },
      { id: "singing-lead", name: "Kino Singing Lead", role: "melody", instrument: "postpunk_guitar", kind: "hook", sections: ["verse", "pre", "chorus"], low: 62, high: 76, volume: 0.66, fx: { drive: 0.22, chorus: 0.76, delay: 0.48, reverb: 0.50, tone: 0.55, sustain: 0.90, pan: 0.22 },
        cells: rhythmOf([[[0, 1.5], [1.5, 1.0], [2.5, 1.5]], [[0, 2.0], [2.0, 1.0], [3.0, 1.0]]]) },
      { id: "post-punk-drums", name: "Post-Punk Drums", role: "drums", drumKit: "rock", kind: "drums", style: "post_punk", volume: 0.8 },
      { id: "atmo-pad", name: "Atmospheric Pad", role: "pad", instrument: "juno", kind: "chords", voicing: "pad", octave: 4, volume: 0.40, sections: ["intro", "pre", "chorus"] },
    ],
  },
  {
    id: "stadium-90s", title: "90s Stadium", genre: "Funk Pop", tag: "Arena funk", bpm: 116, key: "Bb minor",
    energy: { intro: 45, verse: 68, pre: 82, chorus: 96 },
    bus: { warmth: 32, space: 26, glue: 65, sidechain: 40 },
    chords: { intro: "Bbm Gb", verse: "Bbm Ab Gb Ab", pre: "Gb Ab Fm Bbm", chorus: "Gb Ab Bbm Bbm" },
    parts: [
      { id: "funk-keys", name: "Staccato Funk Keys", role: "chords", instrument: "epiano", kind: "chords", voicing: "staccato_funk", octave: 4, volume: 0.66 },
      { id: "synth-bass", name: "Punchy Synth Bass", role: "bass", instrument: "synthbass", kind: "bass", style: "eighth_rock", volume: 0.76 },
      { id: "stadium-drums", name: "Stadium 90s Drums", role: "drums", drumKit: "rock", kind: "drums", style: "stadium_90s", volume: 0.84 },
      { id: "brass-lead", name: "Brass Synth Lead", role: "melody", instrument: "synthbrass", kind: "hook", sections: ["verse", "pre", "chorus"], low: 68, high: 82, volume: 0.56,
        cells: rhythmOf([[[0, 0.5], [0.75, 0.5], [1.5, 1], [3, 0.5]], [[0, 1], [1.5, 0.5], [2, 1.5]]]) },
    ],
  },
  {
    id: "midnight-lofi", title: "Midnight Lo-Fi", genre: "Chillhop", tag: "Rainy calm", bpm: 82, key: "F major",
    energy: { intro: 38, verse: 55, pre: 62, chorus: 72 },
    bus: { warmth: 80, space: 55, glue: 50, sidechain: 55 },
    chords: { intro: "Bbmaj7 Am7", verse: "Bbmaj7 Am7 Gm7 C7", pre: "Dm7 Am7 Bbmaj7 C7", chorus: "Fmaj7 Am7 Bbmaj7 C7" },
    parts: [
      { id: "warm-rhodes", name: "Warm Rhodes Chords", role: "chords", instrument: "epiano", kind: "chords", voicing: "piano", octave: 4, volume: 0.7, groove: { swing: 0.4, strumMs: 22, humanizeMs: 8 } },
      { id: "sub-bass", name: "Sub-Duck Bass", role: "bass", instrument: "sub808", kind: "bass", style: "sub_duck", volume: 0.74 },
      { id: "lofi-drums", name: "Swung Lo-Fi Drums", role: "drums", drumKit: "lofi", kind: "drums", style: "lofi", volume: 0.78, swing: 0.5 },
    ],
  },
];

export const STARTERS = STARTER_DEFS.map(({ id, title, genre, tag, bpm, key }) => ({ id, title, genre, tag, bpm, key }));

// The full Song IR of a starter, normalized, or null for an unknown id.
export function buildStarter(id) {
  const def = STARTER_DEFS.find((d) => d.id === id);
  if (!def) return null;
  const sections = Object.keys(SECTION_BARS).map((sid) => ({ id: sid, name: SECTION_NAMES[sid], bars: SECTION_BARS[sid], energy: def.energy[sid] }));
  const bpb = meterBeats("4/4");
  let at = 0;
  const spans = sections.map((s) => { const sp = { ...s, start: at, beats: s.bars * bpb }; at += sp.beats; return sp; });
  const total = at;
  const layers = def.parts.map((p) => {
    const inside = spans.filter((s) => !p.sections || p.sections.includes(s.id));
    const layer = { id: p.id, name: p.name, role: p.role, volume: p.volume, locked: false };
    if (p.fx) layer.fx = p.fx;
    if (p.kind === "drums") {
      Object.assign(layer, { instrument: "drums", drumKit: p.drumKit, swing: p.swing || 0 });
      layer.drumHits = inside.flatMap((s) => buildDrumGroove({
        spanStartStep: s.start * 4, spanSteps: s.beats * 4, style: p.style, energy: s.energy, fill: s.start + s.beats < total, seed: `${def.id}:${p.id}`,
      }));
      return layer;
    }
    layer.instrument = p.instrument;
    let notes = inside.flatMap((s) => {
      const args = { chords: def.chords[s.id], spanStart: s.start, spanBeats: s.beats, energy: s.energy, meterBeats: bpb, key: def.key };
      if (p.kind === "bass") return buildBassline({ ...args, style: p.style });
      if (p.kind === "hook") return buildHook({ ...args, cells: p.cells, low: p.low, high: p.high, seed: `${def.id}:${s.id}` });
      return buildChordProgression({ ...args, voicing: p.voicing, octave: p.octave });
    });
    if (p.groove) {
      notes = humanizeLayerNotes(notes, { ...p.groove, bpm: def.bpm, seed: `${def.id}:${p.id}` });
      layer.groove = { strumMs: p.groove.strumMs || 0, humanizeMs: p.groove.humanizeMs || 0 };
    }
    layer.notes = notes;
    return layer;
  });
  return normalize({
    id: `starter-${def.id}`, title: def.title, bpm: def.bpm, key: def.key, meter: "4/4", sections, layers, bus: def.bus,
    vibeDna: `${def.genre}, ${def.tag.toLowerCase()}, ${def.bpm} BPM, ${def.key}`,
  });
}
