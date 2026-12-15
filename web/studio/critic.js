// Deterministic music self-critic for a Song IR: a few sweeps over the notes, well under 50 ms for a full song.
// It reports what a producer would hear as a mistake (clashes, mud, a flat arc, silence, clipping risk) with a code,
// where it is and how to fix it with a Song IR op. It never changes the song.
import { normalize, isStem, isDrums, sectionSpans, totalBeats } from "./song_ir.js";
import { parseKey } from "./theory.js";
import { INSTRUMENT_MAP } from "./sound.js";

const PENALTY = { error: 18, warn: 7, info: 2 };
const EPS = 1e-6;
const mod12 = (n) => ((n % 12) + 12) % 12;

// The bass layer: role says bass, or the instrument is a bass, or else the lowest-sounding note layer.
function roleOf(layer) {
  const r = String(layer.role || "").toLowerCase();
  if (r.includes("bass") || INSTRUMENT_MAP[layer.instrument]?.category === "bass") return "bass";
  if (r.includes("chord") || r.includes("pad") || r.includes("keys") || r.includes("harmony")) return "chords";
  return "melody";
}
const avgPitch = (l) => l.notes.reduce((a, n) => a + n.pitch, 0) / Math.max(1, l.notes.length);
const sectionAt = (spans, beat) => spans.find((s) => beat >= s.start - EPS && beat < s.end - EPS) || null;

/** critiqueSong(ir) -> { score 0..100, ok, issues: [{ severity, code, layerId?, sectionId?, message, fixHint }], summary } */
export function critiqueSong(input) {
  const ir = normalize(input);
  const issues = [];
  const add = (severity, code, message, fixHint, where = {}) => issues.push({ severity, code, ...where, message, fixHint });
  const spans = sectionSpans(ir), total = totalBeats(ir);
  const live = ir.layers.filter((l) => !isStem(l) && !l.muted);
  const notesLayers = live.filter((l) => !isDrums(l));
  const drumLayers = live.filter((l) => isDrums(l));
  const key = parseKey(ir.key), scale = new Set(key.scalePcs);

  if (!live.length) add("info", "no_layers", "The song has no playable layers yet.", "Add a layer with upsert_layer, or generate one with apply_chord_progression / generate_bassline / generate_drum_groove.");

  // Empty, silent and out-of-bounds layers.
  for (const l of live) {
    const events = isDrums(l) ? l.drumHits : l.notes;
    if (!events.length) { add("warn", "empty_layer", `${l.name} has no notes.`, "Write notes into it or remove_layer.", { layerId: l.id }); continue; }
    if (l.volume <= 0.02) add("info", "silent_layer", `${l.name} is at zero volume.`, "Raise its volume or mute it on purpose.", { layerId: l.id });
    const maxVel = Math.max(...events.map((e) => e.vel));
    if (maxVel < 12) add("info", "silent_layer", `${l.name} plays only near-silent velocities.`, "Use adjust_velocity to bring it into 40..110.", { layerId: l.id });
    const past = isDrums(l) ? l.drumHits.filter((h) => h.step >= Math.round(total * 4)).length : l.notes.filter((n) => n.start >= total - EPS).length;
    if (past) add("error", "out_of_bounds", `${l.name} has ${past} ${past === 1 ? "event" : "events"} after the song ends.`, "clear them, or edit_sections insert/resize to make room.", { layerId: l.id });
    if (!isDrums(l)) {
      const tails = l.notes.filter((n) => n.start < total - EPS && n.start + n.dur > total + 0.5).length;
      if (tails) add("info", "tail_past_end", `${l.name} holds ${tails} ${tails === 1 ? "note" : "notes"} past the last bar.`, "Shorten the last notes so the ending is clean.", { layerId: l.id });
    }
  }

  // Same-pitch overlaps inside a layer: the second attack cuts or doubles the first.
  for (const l of notesLayers) {
    const byPitch = new Map();
    for (const n of l.notes) { if (!byPitch.has(n.pitch)) byPitch.set(n.pitch, []); byPitch.get(n.pitch).push(n); }
    let overlaps = 0;
    for (const list of byPitch.values()) {
      list.sort((a, b) => a.start - b.start);
      for (let i = 1; i < list.length; i++) if (list[i].start < list[i - 1].start + list[i - 1].dur - 0.05) overlaps++;
    }
    if (overlaps) add(overlaps > 4 ? "warn" : "info", "note_overlap", `${l.name} has ${overlaps} overlapping repeats of the same pitch.`, "quantize, or shorten notes so each ends before the next starts.", { layerId: l.id });
  }

  // Out-of-scale notes. Short passing tones are normal, so only notes of an 8th or longer count.
  for (const l of notesLayers) {
    if (!l.notes.length) continue;
    const held = l.notes.filter((n) => n.dur >= 0.5 - EPS);
    const outside = held.filter((n) => !scale.has(mod12(n.pitch)));
    if (!held.length || !outside.length) continue;
    const ratio = outside.length / held.length;
    const sec = sectionAt(spans, outside[0].start);
    add(ratio > 0.2 ? "warn" : "info", "out_of_scale", `${l.name}: ${outside.length} of ${held.length} held notes are outside ${ir.key}.`,
      "transpose the layer into the key, or set_meta key if the song really moved.", { layerId: l.id, ...(sec ? { sectionId: sec.id } : {}) });
  }

  // Semitone clashes: a lead/chord note a minor 2nd (or minor 9th) above the bass, or two upper parts a semitone
  // apart, sounding together for at least an 8th.
  const layerRole = new Map(notesLayers.map((l) => [l, roleOf(l)]));
  if (notesLayers.length > 1 && ![...layerRole.values()].includes("bass")) {
    const low = notesLayers.filter((l) => l.notes.length).reduce((a, b) => (avgPitch(b) < avgPitch(a) ? b : a), notesLayers[0]);
    if (avgPitch(low) < 52) layerRole.set(low, "bass");
  }
  const events = [];
  for (const l of notesLayers) for (const n of l.notes) events.push({ l, role: layerRole.get(l), p: n.pitch, s: n.start, e: n.start + n.dur });
  events.sort((a, b) => a.s - b.s);
  const clashes = new Map(); // "a|b" -> { count, first }
  const active = [];
  for (const ev of events) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].e <= ev.s + EPS) active.splice(i, 1);
    for (const o of active) {
      if (o.l === ev.l) continue;
      // Shorter than an 8th together is a passing tone, which is how bass approaches and fast runs work.
      const overlap = Math.min(o.e, ev.e) - ev.s;
      if (overlap < 0.5 - EPS) continue;
      const [lo, hi] = o.p <= ev.p ? [o, ev] : [ev, o];
      const bassPair = lo.role === "bass" && hi.role !== "bass" && mod12(hi.p - lo.p) === 1;
      const upperPair = lo.role !== "bass" && hi.role !== "bass" && hi.p - lo.p === 1;
      if (!bassPair && !upperPair) continue;
      const k = `${lo.l.id}|${hi.l.id}`;
      const c = clashes.get(k) || { count: 0, first: ev.s, a: lo.l, b: hi.l, bass: bassPair };
      c.count++; clashes.set(k, c);
    }
    active.push(ev);
  }
  for (const c of clashes.values()) {
    const sec = sectionAt(spans, c.first);
    const what = c.bass ? `a minor 2nd above the bass in ${c.a.name}` : `a semitone from ${c.a.name}`;
    add(c.count >= 4 ? "error" : "warn", "semitone_clash", `${c.b.name} sits ${what} ${c.count} ${c.count === 1 ? "time" : "times"}.`,
      "Move the upper note to a chord tone (transpose that section, or regenerate with apply_chord_progression).", { layerId: c.b.id, ...(sec ? { sectionId: sec.id } : {}) });
  }

  // Mud: three or more notes below MIDI 48 (C3) sounding at once, with a second or a third among them.
  const lowEvents = events.filter((x) => x.p < 48);
  let muddy = 0, muddyAt = null;
  const lowActive = [];
  for (const ev of lowEvents) {
    for (let i = lowActive.length - 1; i >= 0; i--) if (lowActive[i].e <= ev.s + EPS) lowActive.splice(i, 1);
    lowActive.push(ev);
    // Fourths, fifths and octaves (power chords, octave bass) stay clear down there; seconds and thirds blur.
    if (lowActive.length >= 3) {
      const ps = [...new Set(lowActive.map((x) => x.p))].sort((a, b) => a - b);
      if (ps.some((p, i) => i && p - ps[i - 1] < 5)) { muddy++; if (muddyAt == null) muddyAt = ev; }
    }
  }
  if (muddy) {
    const sec = sectionAt(spans, muddyAt.s);
    add(muddy >= 4 ? "warn" : "info", "muddy_low_register", `${muddy} moments stack 3+ notes below C3, which blurs the low end.`,
      "Keep one bass note down there: transpose chord layers up an octave or use split_layer_by_pitch.", { layerId: muddyAt.l.id, ...(sec ? { sectionId: sec.id } : {}) });
  }

  // Energy arc: density x velocity per bar for each section. All the same means the song never lifts.
  if (spans.length >= 3 && live.length) {
    const profile = spans.map((s) => {
      let count = 0, velSum = 0;
      for (const l of notesLayers) for (const n of l.notes) if (n.start >= s.start - EPS && n.start < s.end - EPS) { count++; velSum += n.vel; }
      for (const l of drumLayers) for (const h of l.drumHits) if (h.step >= Math.round(s.start * 4) && h.step < Math.round(s.end * 4)) { count++; velSum += h.vel; }
      return { id: s.id, v: (count / Math.max(1, s.bars)) * (count ? velSum / count : 0), energy: s.energy };
    });
    const vals = profile.map((p) => p.v), mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    const energies = new Set(profile.map((p) => p.energy));
    if (mean > 0 && sd / mean < 0.08) add("warn", "flat_energy", "Every section has the same density and dynamics, so the song never builds.",
      `Use set_section_energy (with scaleVelocity) and thin the quieter sections${energies.size <= 1 ? "; all sections also share one energy value" : ""}.`);
  }

  // Clipping risk: many loud layers at full volume add up past the bus headroom.
  const load = live.reduce((a, l) => {
    const ev = isDrums(l) ? l.drumHits : l.notes;
    if (!ev.length) return a;
    return a + l.volume * (Math.max(...ev.map((e) => e.vel)) / 127);
  }, 0);
  if (load > 4.2) add("warn", "clipping_risk", `Layer gains add up to ${load.toFixed(1)} (about ${Math.round(20 * Math.log10(load))} dB over one layer at full scale).`,
    "Lower some layer volumes with upsert_layer, or raise set_bus glue.");

  issues.sort((a, b) => PENALTY[b.severity] - PENALTY[a.severity]);
  const score = Math.max(0, Math.min(100, 100 - issues.reduce((a, i) => a + PENALTY[i.severity], 0)));
  const errors = issues.filter((i) => i.severity === "error").length, warns = issues.filter((i) => i.severity === "warn").length;
  const ok = errors === 0 && score >= 70;
  const summary = issues.length ? `${score}/100: ${errors} ${errors === 1 ? "error" : "errors"}, ${warns} ${warns === 1 ? "warning" : "warnings"}${issues[0] ? `; first: ${issues[0].message}` : ""}` : `${score}/100: clean, nothing to fix.`;
  return { score, ok, issues, summary };
}
