// Vibe workspace: arrangement of Song IR layers, synchronous multitrack playback (19 instruments + 5 drum
// kits + Demucs studio stems), git-style versions, the studio render, Lego / Repaint audio layers and the master
// WAV export. The chat lives in the app-level Assistant (assistant.js), which drives this through the returned API.
import { sound, SoundEngine, INSTRUMENTS, INSTRUMENT_MAP, INSTRUMENT_CATEGORIES, normalizeInstrument } from "./sound.js";
import { splitStems, ensureStem, loadedStem, encodeWav, download, stemCapabilities, isStandalone } from "./stems.js";
import { api } from "./api.js";
import { fromABC } from "./abc.js";
import { midiBlob } from "./midi.js";
import { prepareHum, transcribeHum } from "./hum.js";
import { DrumMachine, DRUM_KITS, DRUM_KIT_MAP, DRUM_VOICES } from "./drums.js";
import {
  VibeHistory, applyPatch, normalize, createSong, isDrums, isStem, meterBeats, totalBeats, timelineBeats, sectionSpans,
  songIrToAbc, songIrToCaption, songSeconds, keyToKeyscale, patchSummary, keyParts, findSection,
  scoreToLayerNotes, richestVoice, partSections, totalBars,
} from "./song_ir.js";
import { KEY_NAMES } from "./presets.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick) => { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; return b; };
const LAYER_VARS = ["--layer-1", "--layer-2", "--layer-3", "--layer-4", "--layer-5", "--layer-6"];
const SR = 48000;
const ICON = {
  play: '<svg class="i-play" viewBox="0 0 20 20" width="14" height="14"><path d="M6 4.2v11.6L15.6 10 6 4.2Z" fill="currentColor"/></svg>',
  stop: '<svg class="i-stop" viewBox="0 0 20 20" width="14" height="14"><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor"/></svg>',
  lock: '<svg viewBox="0 0 16 16" width="12" height="12"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2" fill="currentColor"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  notes: '<svg viewBox="0 0 20 20" width="14" height="14"><path d="M8 14.5V4.8l8-1.6v9.4" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="6" cy="14.6" r="2" fill="currentColor"/><circle cx="14" cy="12.6" r="2" fill="currentColor"/></svg>',
  more: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/></svg>',
  chev: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4.2 6.2 8 10l3.8-3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const layerColor = (i) => cssVar(LAYER_VARS[i % LAYER_VARS.length]);
const layerLabel = (l) => (isDrums(l) ? DRUM_KIT_MAP[l.drumKit]?.label : INSTRUMENT_MAP[l.instrument]?.label) || l.instrument;
const titleCase = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const fmt = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// ---------------------------------------------------------------- playback
class MixEngine {
  constructor(onTick) { this.onTick = onTick; this.playing = false; this.channels = new Map(); this.events = []; this.loop = null; this.ir = null; this.pos = 0; }

  setSong(ir) {
    this.ir = ir;
    const bpb = meterBeats(ir.meter);
    this.events = ir.layers.map((l) => {
      if (isStem(l)) return { id: l.id, stem: true, url: l.stemUrl, offset: l.offsetSec || 0, list: [] };
      const sw = l.swing * 0.125; // beats an off-sixteenth is pushed at full swing
      if (isDrums(l)) return { id: l.id, drum: true, list: l.drumHits.map((h) => ({ beat: h.step / 4 + (h.step % 2 ? sw : 0), drum: h.drum, vel: h.vel })).sort((a, b) => a.beat - b.beat) };
      return { id: l.id, drum: false, list: l.notes.map((n) => { const s16 = n.start * 4; const off = Math.abs(s16 - Math.round(s16)) < 1e-6 && Math.round(s16) % 2 ? sw : 0; return { beat: n.start + off, dur: n.dur, pitch: n.pitch, vel: n.vel }; }).sort((a, b) => a.beat - b.beat) };
    });
    this.bpb = bpb;
    if (this.ctx) this.syncChannels();
  }

  get length() { return this.ir ? timelineBeats(this.ir) : 0; }
  get spb() { return 60 / (this.ir?.bpm || 90); }
  range() { const L = this.length; return this.loop && this.loop.end <= L + 1e-9 ? this.loop : { start: 0, end: L }; }

  ensure() {
    if (this.ctx) return this.ctx;
    this.ctx = sound.ensure();
    this.drums = new DrumMachine(this.ctx, sound.comp);
    this.syncChannels();
    return this.ctx;
  }

  // Mute, solo, and the Draft / Stems / All switch decide what sounds; the export uses the same rule.
  audible(l) {
    const src = this.ir.mixSource;
    if ((src === "draft" && isStem(l)) || (src === "stem" && !isStem(l))) return false;
    const solo = this.ir.layers.some((x) => x.solo && (src === "all" || (src === "stem") === isStem(x)));
    return !l.muted && (!solo || l.solo);
  }

  syncChannels() {
    const ctx = this.ctx; if (!ctx || !this.ir) return;
    const live = new Set();
    for (const l of this.ir.layers) {
      live.add(l.id);
      let ch = this.channels.get(l.id);
      const drum = isDrums(l), stem = isStem(l);
      if (ch && (ch.drum !== drum || ch.stem !== stem || (drum && ch.kit !== l.drumKit))) { this.dropChannel(ch); ch = null; }
      if (!ch) {
        if (drum) { const dc = this.drums.channel(l.drumKit, 0); ch = { drum: true, stem: false, kit: l.drumKit, dc, gain: dc.input }; }
        else { const g = ctx.createGain(); g.gain.value = 0; g.connect(stem ? sound.comp : sound.bus); ch = { drum: false, stem, gain: g }; }
        this.channels.set(l.id, ch);
      }
      ch.instrument = l.instrument;
      const target = this.audible(l) ? l.volume * (drum ? 1 : 1.1) : 0;
      ch.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
    }
    for (const [id, ch] of this.channels) if (!live.has(id)) { this.dropChannel(ch); this.channels.delete(id); }
  }

  dropChannel(ch) {
    const t = this.ctx.currentTime;
    ch.gain.gain.setTargetAtTime(0, t, 0.01);
    setTimeout(() => { if (ch.drum) this.drums.disconnect(ch.dc); else { try { ch.gain.disconnect(); } catch {} } }, 120);
  }

  play(fromBeat = this.pos) {
    const ctx = this.ensure();
    sound.resume();
    sound.preload().catch(() => {});
    if (!this.length) return;
    const r = this.range();
    if (fromBeat < r.start || fromBeat >= r.end) fromBeat = r.start;
    this.syncChannels();
    this.from = fromBeat;
    this.tStart = ctx.currentTime + 0.08;
    this.cursor = 0; // unwrapped beats elapsed since tStart already scheduled
    this.stemPass = -1; this.sources = [];
    this.playing = true;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.schedule(), 25);
    this.schedule();
    const frame = () => { if (!this.playing) return; this.pos = this.beatAt(this.ctx.currentTime); this.onTick(this.pos); this.raf = requestAnimationFrame(frame); };
    this.raf = requestAnimationFrame(frame);
  }

  // Wrapped song beat for an unwrapped beat count since tStart.
  wrap(u) {
    const r = this.range(), L = r.end - r.start;
    const first = r.end - this.from;
    if (u < first) return this.from + u;
    return r.start + ((u - first) % L);
  }
  beatAt(time) { return this.wrap(Math.max(0, (time - this.tStart) / this.spb)); }

  schedule() {
    if (!this.playing) return;
    const ctx = this.ctx, spb = this.spb, r = this.range(), L = r.end - r.start;
    if (L <= 0) return;
    const horizon = (ctx.currentTime + 0.16 - this.tStart) / spb;
    while (this.cursor < horizon) {
      // Stems are one buffer source per pass through the range, started at the pass's first beat.
      const first = r.end - this.from;
      const pass = this.cursor < first ? 0 : 1 + Math.floor((this.cursor - first) / L + 1e-9);
      if (pass !== this.stemPass) {
        this.stemPass = pass;
        const passStart = pass === 0 ? this.from : r.start;
        this.startStems(passStart, r.end, this.tStart + (pass === 0 ? 0 : first + (pass - 1) * L) * spb);
      }
      const w0 = this.wrap(this.cursor);
      const segEnd = r.end;
      const span = Math.min(horizon - this.cursor, segEnd - w0);
      const w1 = w0 + span;
      const base = this.tStart + (this.cursor - w0) * spb; // time of wrapped beat 0 in this pass
      for (const ev of this.events) this.fire(ev, w0, w1, base);
      this.cursor += span;
      if (span <= 1e-9) this.cursor += 1e-6;
    }
  }

  startStems(fromBeat, toBeat, when) {
    const ctx = this.ctx, spb = this.spb;
    for (const track of this.events) {
      if (!track.stem) continue;
      const ch = this.channels.get(track.id), buf = loadedStem(track.url)?.buffer;
      if (!ch || !buf) continue;
      // Song time [from, to] maps to buffer time minus the layer's offset (a Lego layer may start at 0:30).
      const late = Math.max(0, ctx.currentTime - when), o = track.offset || 0;
      let songFrom = fromBeat * spb + late, startAt = when + late;
      const songTo = toBeat * spb;
      if (songFrom < o) { startAt += o - songFrom; songFrom = o; }
      const bufOff = songFrom - o, dur = Math.min(songTo - songFrom, buf.duration - bufOff);
      if (bufOff >= buf.duration || dur <= 0.01) continue;
      const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ch.gain);
      src.start(startAt, bufOff, dur);
      this.sources.push(src);
      src.onended = () => { this.sources = this.sources.filter((x) => x !== src); };
    }
  }

  fire(track, w0, w1, base) {
    if (track.stem) return;
    const ch = this.channels.get(track.id); if (!ch) return;
    const layer = this.ir.layers.find((l) => l.id === track.id);
    if (!layer || !this.audible(layer)) return;
    const spb = this.spb, list = track.list;
    let lo = 0, hi = list.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].beat < w0 - 1e-9) lo = m + 1; else hi = m; }
    for (let i = lo; i < list.length && list[i].beat < w1 - 1e-9; i++) {
      const ev = list[i], when = base + ev.beat * spb;
      if (when < this.ctx.currentTime - 0.01) continue;
      if (track.drum) this.drums.trigger(ch.dc, ev.drum, when, ev.vel);
      else {
        const end = Math.min(ev.beat + ev.dur, this.range().end);
        sound.note(ev.pitch, when, Math.max(0.05, (end - ev.beat) * spb * 0.98), ev.vel / 127, layer.instrument, ch.gain);
      }
    }
  }

  stop() {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.timer); cancelAnimationFrame(this.raf);
    for (const src of this.sources || []) { try { src.stop(this.ctx.currentTime + 0.05); } catch {} }
    this.sources = [];
    for (const ch of this.channels.values()) this.dropChannel(ch);
    this.channels = new Map();
    this.syncChannels();
    this.onTick(this.pos);
  }

  seek(beat) { const was = this.playing; if (was) this.stop(); this.pos = Math.max(0, Math.min(beat, this.length)); this.onTick(this.pos); if (was) this.play(this.pos); }
  toggle() { if (this.playing) this.stop(); else this.play(); }
}

// ---------------------------------------------------------------- workspace
export function createVibe(hooks) {
  const history = new VibeHistory();
  let ir = history.working;
  let pendingRollEdit = null;
  let stemJob = null;     // { text } while a split or stem download runs
  let caps = { stems: false };
  const jobs = new Map(); // Studio Lego / Repaint jobs in flight: id -> { id, task, branch, startedAt, status, meta }
  const pendingLanes = new Map(); // key -> { name, sub, kind: "notes"|"audio", branch }
  const freshIds = new Set();     // newly landed layer ids that animate in once
  let exporting = false;
  let loopId = null;
  const engine = new MixEngine((beat) => drawPlayhead(beat));
  engine.setSong(ir);

  const root = document.querySelector('.view[data-view="vibe"]');
  const lanes = $("vb-lanes"), ruler = $("vb-ruler"), playhead = $("vb-playhead");

  // ---------- state changes
  function setWorking(next, { commit = null, quiet = false } = {}) {
    ir = normalize(next);
    let c = null;
    if (commit) c = history.commit(ir, commit);
    else { history.working = ir; history.save(); }
    engine.setSong(ir);
    if (loopId && !sectionSpans(ir).some((x) => x.id === loopId)) loopId = null;
    applyLoop();
    if (!quiet) render();
    if (commit) hooks.syncUrl();
    hooks.onSongChange?.();
    return c;
  }

  function editLayer(id, fn, commitMessage = null) {
    const next = structuredClone(ir);
    const l = next.layers.find((x) => x.id === id); if (!l) return;
    fn(l, next);
    setWorking(next, { commit: commitMessage });
  }

  // ---------- render
  function render() { renderTransport(); renderRuler(); renderLanes(); drawPlayhead(engine.pos); }

  function renderTransport() {
    $("vb-bpm").value = String(ir.bpm);
    const keySel = $("vb-key");
    const ks = keyToKeyscale(ir.key);
    if (![...keySel.options].some((o) => o.value === ks)) keySel.append(new Option(ks.replace(/ (\w)/, (m, c) => ` ${c.toUpperCase()}`), ks));
    keySel.value = ks;
    $("vb-play").classList.toggle("on", engine.playing);
    hooks.onTransport?.(engine.playing);
    $("vb-play").lastChild.textContent = engine.playing ? "Stop" : "Play";
    const ver = $("vb-ver");
    const vLabel = history.version || history.branchLabel(history.branch);
    ver.dataset.tip = vLabel ? `Song settings · ${vLabel}` : "Song settings";
    ver.title = "";
    renderRenderStatus();
  }

  // ---------- song settings & versions popover: BPM/Key (in HTML header) + branches, versions, stems, mix, Fork, New, Legacy
  const verMenu = $("vb-vermenu");
  const verBody = $("vb-vermenu-body");
  function openVersionMenu() {
    verBody.replaceChildren();
    const section = (label) => verBody.append(el("div", "vb-menu-cat", label));
    if (history.branches.length > 1) {
      section("Branch");
      for (const b of history.branches) verBody.append(menuItem(history.branchLabel(b), b === history.branch, () => { verMenu.hidePopover(); checkout(b, null); }));
    }
    const commits = [...history.log()].reverse();
    if (commits.length) {
      section("Versions");
      const list = el("div", "vb-vers");
      for (const c of commits) {
        const b = menuItem("", c.v === history.version, () => { verMenu.hidePopover(); checkout(history.branch, c.v); });
        b.append(el("b", "", c.v), el("span", "", c.message));
        list.append(b);
      }
      verBody.append(list);
    }
    const r = renderOf();
    if (r?.status === "complete") {
      section("Studio track");
      const play = menuItem(`Play studio track · ${fmt(r.seconds)}`, false, () => { verMenu.hidePopover(); hooks.playTrack(r.id); });
      verBody.append(play);
      if (caps.stems && ir.stemSet?.sessionId !== r.id && !stemJob) verBody.append(menuItem("Split into stems", false, () => { verMenu.hidePopover(); openStems(r.id, { title: r.title }); }));
    }
    const extra = (ir.stemSet?.stems || []).filter((st) => !ir.layers.some((l) => isStem(l) && l.stemUrl === st.url));
    if (extra.length && !stemJob) {
      section("More stems");
      const row = el("div", "vb-menu-row");
      for (const st of extra) {
        const b = btn("vb-stem-chip", `+ ${titleCase(st.name)}`, () => { verMenu.hidePopover(); mountStems(ir.stemSet, [st.name], `Add ${titleCase(st.name)} stem`); });
        b.title = st.active ? "Load this stem" : `Nearly silent (${st.peakDb ?? "?"} dB peak) - load anyway`;
        row.append(b);
      }
      verBody.append(row);
    }
    if (ir.layers.some(isStem) && ir.layers.some((l) => !isStem(l))) {
      section("What plays");
      const seg = el("div", "seg seg-inline vb-source");
      for (const [v, label] of [["draft", "Draft"], ["stem", "Studio"], ["all", "All"]]) {
        const b = btn("", label, () => { setWorking({ ...ir, mixSource: v }, { quiet: true }); render(); for (const x of seg.children) x.setAttribute("aria-pressed", String(x === b)); });
        b.setAttribute("aria-pressed", String(ir.mixSource === v)); seg.append(b);
      }
      verBody.append(seg);
    }
    const row = el("div", "vb-menu-row vb-menu-foot");
    const fork = btn("btn", "Fork", () => { verMenu.hidePopover(); forkBranch(); });
    fork.disabled = !history.version;
    const legacy = el("a", "vb-legacy-link", "Legacy UI");
    legacy.href = "/legacy";
    row.append(fork, btn("btn", "New project", () => { verMenu.hidePopover(); newProject(); }), legacy);
    verBody.append(row);
    verMenu.showPopover();
    const a = $("vb-ver").getBoundingClientRect();
    verMenu.style.left = `${Math.max(12, Math.min(a.right - verMenu.offsetWidth, innerWidth - verMenu.offsetWidth - 12))}px`;
    verMenu.style.top = `${a.bottom + 6}px`;
    verBody.querySelector('.vb-vers [aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }
  function forkBranch() { const name = history.fork(); history.save(); render(); hooks.syncUrl(); hooks.toast(`${name.replace("fork-", "Fork ")} ready - changes now land here`); return name; }
  // Start by hand: the first unlocked melodic layer, or a new empty Piano layer, opens in the Piano Roll.
  function drawNotes() {
    let l = ir.layers.find((x) => !isStem(x) && !isDrums(x) && !x.locked);
    if (!l) {
      const next = structuredClone(ir);
      const taken = new Set(next.layers.map((x) => x.id));
      l = { id: slugId("Piano", taken), name: "Piano", role: "melody", instrument: "piano", locked: false, volume: 0.85, notes: [], promptPhrase: "expressive acoustic grand piano" };
      next.layers.push(l);
      setWorking(next, { commit: "Add Piano layer" });
      l = ir.layers.find((x) => x.id === l.id);
    }
    hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
  }

  // A clean canvas: a new branch when there is work to keep, otherwise a reset.
  function startCanvas(title) {
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    if (ir.layers.length) history.newBranch(String(title || "New idea").slice(0, 28));
    else history.reset();
    ir = history.working; engine.setSong(ir); render(); hooks.syncUrl();
  }

  function newProject() {
    if (ir.layers.length && !confirm("Start a new project? The current one and its versions are cleared.")) return;
    engine.stop(); history.reset(); ir = history.working; loopId = null; engine.loop = null; engine.pos = 0; engine.setSong(ir);
    render(); hooks.syncUrl();
  }
  function renderOf() {
    const r = history.commitOf(history.version)?.renders?.[0]; if (!r) return null;
    const item = hooks.trackItem(r.id);
    return { ...r, status: item?.status || r.status, seconds: item?.seconds || r.seconds || 0, title: item?.title || r.title };
  }

  function activePending() {
    const out = [];
    for (const [key, p] of pendingLanes) if (!p.branch || p.branch === history.branch) out.push({ key, ...p });
    for (const j of jobs.values()) {
      if (j.branch !== history.branch || (j.task !== "lego" && j.task !== "cover")) continue;
      out.push({ key: `job:${j.id}`, name: j.task === "cover" ? "Cover" : titleCase(j.meta?.role || "Audio Layer"), sub: `${jobText(j)}`, kind: "audio" });
    }
    return out;
  }

  function renderRuler() {
    ruler.replaceChildren();
    ruler.hidden = !ir.layers.length && !activePending().length;
    if (ruler.hidden) return;
    const head = el("div", "vb-ruler-head");
    ruler.append(head);
    const track = el("div", "vb-ruler-track");
    const spans = sectionSpans(ir), L = totalBeats(ir);
    for (const s of spans) {
      const b = btn("vb-sec");
      b.style.flex = `${s.end - s.start} 0 0`;
      b.append(el("span", "vb-sec-name", s.name), el("span", "vb-sec-bar", String(s.startBar + 1)));
      b.setAttribute("aria-pressed", String(loopId === s.id));
      b.dataset.tip = loopId === s.id ? "Loop off" : `Loop ${s.name}`;
      b.onclick = () => { loopId = loopId === s.id ? null : s.id; applyLoop(); engine.seek(loopId ? s.start : engine.pos); renderRuler(); };
      track.append(b);
    }
    const tail = timelineBeats(ir) - L;
    if (tail > 0.01) { const f = el("div", "vb-sec-tail"); f.style.flex = `${tail} 0 0`; track.append(f); }
    ruler.append(track);
  }

  function applyLoop() {
    const s = sectionSpans(ir).find((x) => x.id === loopId);
    engine.loop = s ? { start: s.start, end: s.end } : null;
  }

  function pendingLaneFor(item, i) {
    const lane = el("div", `vb-lane pending ${item.kind === "audio" ? "is-audio" : "is-notes"}`);
    lane.dataset.pending = item.key;
    lane.style.setProperty("--lc", `var(${LAYER_VARS[i % LAYER_VARS.length]})`);
    const head = el("div", "vb-lane-head");
    const top = el("div", "vb-lane-row");
    top.append(el("span", "vb-lane-name", item.name));
    const bottom = el("div", "vb-lane-row vb-pending-sub");
    bottom.append(el("span", "vb-pending-dot"), el("span", "vb-pending-text", item.sub || "Generating..."));
    head.append(top, bottom);

    const track = el("div", "vb-pending-clips");
    const spans = sectionSpans(ir);
    const list = spans.length ? spans : [{ bars: 8, start: 0, end: 32 }];
    const L = Math.max(1, timelineBeats(ir));
    list.forEach((s, si) => {
      const clip = el("div", "vb-pending-clip");
      clip.style.flex = `${Math.max(1, s.end - s.start)} 0 0`;
      clip.style.setProperty("--d", `${(si * 0.14).toFixed(2)}s`);
      const ghost = el("div", "vb-pending-ghost");
      if (item.kind === "audio") {
        const bars = [34, 62, 48, 76, 40, 84, 54, 68, 42, 74, 50, 60];
        bars.forEach((pct, bi) => {
          const b = el("i"); b.style.height = `${pct}%`; b.style.setProperty("--i", String(bi));
          ghost.append(b);
        });
      } else {
        const notes = [[12, 22, 16], [38, 34, 18], [60, 18, 22], [80, 44, 12], [22, 56, 20], [50, 48, 16]];
        notes.forEach(([x, y, w], ni) => {
          const n = el("i");
          n.style.left = `${x}%`; n.style.top = `${y}%`; n.style.width = `${w}%`;
          n.style.setProperty("--i", String(ni));
          ghost.append(n);
        });
      }
      clip.append(ghost);
      track.append(clip);
    });
    const tail = L - totalBeats(ir);
    if (tail > 0.01 && spans.length) {
      const pad = el("div", "vb-pending-tail"); pad.style.flex = `${tail} 0 0`; track.append(pad);
    }
    lane.append(head, track);
    return lane;
  }

  function renderLanes() {
    const pending = activePending();
    lanes.replaceChildren();
    if (!ir.layers.length && !pending.length) {
      const empty = el("div", "vb-empty");
      const acts = el("div", "vb-empty-acts");
      acts.append(btn("btn", "Draw notes", () => drawNotes()));
      if (!isStandalone(caps)) acts.append(btn("btn", "Hum a melody", () => hooks.startHum?.()), btn("btn", "Upload audio", () => hooks.pickAudio?.()));
      empty.append(el("b", "", "Start a track"), el("span", "", "Describe a track in the assistant, or start directly"), acts);
      lanes.append(empty);
      playhead.hidden = true;
      return;
    }
    playhead.hidden = !ir.layers.length;
    ir.layers.forEach((l, i) => {
      const node = laneFor(l, i);
      if (freshIds.has(l.id)) node.classList.add("entering");
      lanes.append(node);
    });
    freshIds.clear();
    pending.forEach((p, idx) => lanes.append(pendingLaneFor(p, ir.layers.length + idx)));
    if (ir.layers.length) requestAnimationFrame(drawClips);
  }

  function laneFor(l, i) {
    const lane = el("div", "vb-lane"); lane.dataset.id = l.id;
    lane.style.setProperty("--lc", `var(${LAYER_VARS[i % LAYER_VARS.length]})`);
    lane.classList.toggle("muted", !engine.ir || !engine.audible(l));
    const head = el("div", "vb-lane-head");
    const top = el("div", "vb-lane-row");
    const name = el("span", "vb-lane-name", l.name); name.title = l.promptPhrase || l.name;
    // Studio audio says what kind it is on the second row (a note layer shows its instrument there instead).
    const badgeText = l.kind === "stem" ? "Studio Stem" : l.kind === "repaint" ? "Repaint" : "AI Layer";
    if (l.kind === "repaint" && l.region) name.textContent = `${fmt(l.region.start)}-${fmt(l.region.end)}`;
    const badge = isStem(l) ? el("span", "vb-badge stem", badgeText) : null;
    const tog = (label, key, tip) => {
      const b = btn(`vb-tog ${key}`, ""); b.setAttribute("aria-pressed", String(Boolean(l[key]))); b.title = tip; b.setAttribute("aria-label", tip);
      if (key === "locked") b.innerHTML = ICON.lock; else b.textContent = label;
      b.onclick = () => editLayer(l.id, (x) => { x[key] = !x[key]; });
      return b;
    };
    const ms = el("div", "vb-ms");
    ms.append(tog("M", "muted", "Mute"), tog("S", "solo", "Solo"));
    const more = btn("vb-more", ""); more.innerHTML = ICON.more; more.title = "Layer actions"; more.setAttribute("aria-label", `${l.name} actions`); more.setAttribute("aria-haspopup", "menu");
    more.onclick = (e) => openLayerMenu(l, e.currentTarget);
    top.append(name, el("span", "grow"), ms, tog("L", "locked", l.locked ? "Unlock" : "Lock - the producer keeps it"), more);
    const bottom = el("div", "vb-lane-row");
    const pill = btn("vb-pill", "");
    pill.append(el("span", "", layerLabel(l)));
    pill.insertAdjacentHTML("beforeend", ICON.chev);
    pill.onclick = (e) => openSoundMenu(l, e.currentTarget);
    if (isStem(l)) pill.hidden = true;
    const vol = el("input", "vb-vol"); vol.type = "range"; vol.min = "0"; vol.max = "1"; vol.step = "0.01"; vol.value = String(l.volume);
    vol.style.setProperty("--v", `${Math.round(l.volume * 100)}%`);
    vol.setAttribute("aria-label", `${l.name} volume`);
    vol.oninput = () => { const v = Number(vol.value); vol.style.setProperty("--v", `${Math.round(v * 100)}%`); const layer = ir.layers.find((x) => x.id === l.id); if (!layer) return; layer.volume = v; engine.setSong(ir); };
    vol.onchange = () => setWorking(ir, { quiet: true });
    bottom.append(...[badge, pill, vol].filter(Boolean));
    if (isStem(l) && l.flacUrl) {
      const a = el("a", "vb-mini", "FLAC"); a.href = l.flacUrl; a.download = `${l.name}.flac`; a.title = "Download FLAC";
      bottom.append(a);
    }
    if (isStem(l) && (l.kind === "repaint" || l.kind === "cover") && caps.stems) bottom.append(btn("vb-mini", "Stems", () => resplit(l)));
    if (!isDrums(l) && !isStem(l)) {
      const ins = btn("icon-btn vb-inspect", ""); ins.innerHTML = ICON.notes; ins.title = "Inspect Notes"; ins.setAttribute("aria-label", "Inspect Notes");
      ins.onclick = () => hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
      bottom.append(ins);
    }
    head.append(top, bottom);
    const clip = el("canvas", "vb-clip");
    clip.onpointerdown = (e) => { const b = clip.getBoundingClientRect(); engine.seek(((e.clientX - b.left) / b.width) * timelineBeats(ir)); };
    if (!isDrums(l) && !isStem(l)) clip.ondblclick = () => hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
    lane.append(head, clip);
    return lane;
  }

  function drawClips() {
    const L = timelineBeats(ir) || 1, spans = sectionSpans(ir), bpb = meterBeats(ir.meter);
    const line = cssVar("--line-soft");
    const dark = document.documentElement.dataset.theme === "dark";
    for (const lane of lanes.querySelectorAll(".vb-lane")) {
      const l = ir.layers.find((x) => x.id === lane.dataset.id); if (!l) continue;
      const c = lane.querySelector("canvas"), dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
      if (!w || !h) continue;
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
      const color = layerColor(ir.layers.indexOf(l));
      const audible = engine.audible(l);
      const px = (b) => (b / L) * w;
      x.fillStyle = line;
      for (const s of spans) if (s.start > 0) x.fillRect(Math.round(px(s.start)), 0, 1, h);
      if (isStem(l)) { drawStem(x, l, color, w, h, L, dark, audible); continue; }

      // Compute shared pitch/drum row mapping across the whole lane so melodies stay visually coherent across sections.
      let lo = 127, hi = 0, range = 12, pad = 0, drumRows = [];
      if (isDrums(l)) {
        drumRows = DRUM_VOICES.filter((d) => l.drumHits.some((hh) => hh.drum === d));
      } else if (l.notes.length) {
        for (const n of l.notes) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); }
        range = Math.max(12, hi - lo + 1);
        pad = (range - (hi - lo + 1)) / 2;
      }

      const y0 = 6, ch = h - 12, r = 6;
      const innerTop = y0 + 9, innerH = Math.max(10, ch - 16);

      for (const s of spans) {
        const has = isDrums(l)
          ? l.drumHits.some((hh) => hh.step / 4 >= s.start && hh.step / 4 < s.end)
          : l.notes.some((n) => n.start < s.end && n.start + n.dur > s.start);
        if (!has) continue;
        const x0 = Math.round(px(s.start)) + 2, x1 = Math.round(px(s.end)) - 2, cw = x1 - x0;
        if (cw < 4) continue;

        // Clip region body, top accent strip, subtle bar grid, and clipped rounded notes.
        x.save();
        roundRect(x, x0, y0, cw, ch, r);
        x.clip();

        x.fillStyle = color;
        x.globalAlpha = audible ? (dark ? 0.13 : 0.08) : (dark ? 0.06 : 0.04);
        x.fillRect(x0, y0, cw, ch);

        // Crisp 2.5px DAW clip header accent bar.
        x.globalAlpha = audible ? (dark ? 0.85 : 0.72) : 0.28;
        x.fillRect(x0, y0, cw, 2.5);

        // Subtle internal bar gridlines inside the clip.
        if (bpb > 0 && px(bpb) >= 18) {
          x.globalAlpha = dark ? 0.09 : 0.08;
          for (let b = s.start + bpb; b < s.end - 1e-6; b += bpb) {
            x.fillRect(Math.round(px(b)), y0 + 2.5, 1, ch - 2.5);
          }
        }

        // Inset note viewport so notes never touch the clip edges.
        x.beginPath();
        x.rect(x0 + 3, y0 + 4, Math.max(0, cw - 6), ch - 7);
        x.clip();

        const baseAlpha = audible ? 0.92 : 0.3;
        if (isDrums(l) && drumRows.length) {
          const rh = innerH / Math.max(drumRows.length, 1);
          const nh = Math.min(4.5, Math.max(2, rh * 0.62));
          for (const hh of l.drumHits) {
            const bt = hh.step / 4;
            if (bt < s.start - 0.1 || bt >= s.end) continue;
            const row = drumRows.indexOf(hh.drum);
            const nx = Math.max(x0 + 3, px(bt));
            const nw = Math.min(4, Math.max(2, px(0.14)));
            const ny = innerTop + row * rh + (rh - nh) / 2;
            const vScale = 0.5 + 0.5 * ((hh.vel ?? 100) / 127);
            x.globalAlpha = baseAlpha * vScale;
            roundRect(x, nx, ny, nw, nh, 1);
            x.fill();
          }
        } else if (l.notes.length) {
          const nh = Math.min(4.5, Math.max(2, (innerH / range) * 0.78));
          for (const n of l.notes) {
            if (n.start >= s.end || n.start + n.dur <= s.start) continue;
            const ns = Math.max(n.start, s.start), ne = Math.min(n.start + n.dur, s.end);
            const nx = Math.max(x0 + 3, px(ns) + 0.5);
            const right = Math.min(x1 - 3, px(ne) - 1);
            const nw = Math.max(2.5, right - nx);
            const ny = innerTop + ((hi + pad - n.pitch) / range) * (innerH - nh);
            const vScale = 0.62 + 0.38 * ((n.vel ?? 96) / 127);
            x.globalAlpha = baseAlpha * vScale;
            roundRect(x, nx, ny, nw, nh, Math.min(1.8, nh / 2));
            x.fill();
          }
        }
        x.restore();

        // Delicate outer hairline border.
        x.save();
        x.strokeStyle = color;
        x.globalAlpha = audible ? (dark ? 0.28 : 0.22) : 0.14;
        x.lineWidth = 1;
        roundRect(x, x0 + 0.5, y0 + 0.5, cw - 1, ch - 1, r);
        x.stroke();
        x.restore();
      }
      x.globalAlpha = 1;
    }
  }

  // Rendered stem: one clip over its length and its real peaks, mirrored around the middle.
  function drawStem(x, l, color, w, h, L, dark, audible) {
    const secToPx = (sec) => ((sec * ir.bpm) / 60 / L) * w;
    const x0 = Math.round(Math.min(w - 8, secToPx(l.offsetSec || 0))) + 2;
    const x1 = Math.round(Math.min(w, secToPx((l.offsetSec || 0) + (l.duration || 0))) || w) - 2;
    const cw = Math.max(4, x1 - x0), y0 = 6, ch = h - 12, r = 6;
    if (l.region) {
      x.globalAlpha = dark ? 0.16 : 0.12; x.fillStyle = color;
      x.fillRect(secToPx(l.region.start), 0, Math.max(2, secToPx(l.region.end) - secToPx(l.region.start)), h);
    }
    x.save();
    roundRect(x, x0, y0, cw, ch, r);
    x.clip();
    x.fillStyle = color;
    x.globalAlpha = audible ? (dark ? 0.13 : 0.08) : (dark ? 0.06 : 0.04);
    x.fillRect(x0, y0, cw, ch);
    x.globalAlpha = audible ? (dark ? 0.85 : 0.72) : 0.28;
    x.fillRect(x0, y0, cw, 2.5);
    const st = loadedStem(l.stemUrl);
    x.globalAlpha = audible ? 0.88 : 0.28;
    const mid = y0 + 2.5 + (ch - 2.5) / 2, amp = (ch - 14) / 2;
    if (!st) {
      x.fillRect(x0 + 6, mid - 0.5, Math.max(0, cw - 12), 1);
    } else {
      const { data } = st.peaks;
      let top = 0.05; for (const v of data) if (v > top) top = v;
      const padX = 5, innerW = Math.max(2, cw - padX * 2);
      for (let i = 0; i < innerW; i += 2.5) {
        const a = Math.floor((i / innerW) * data.length), b = Math.max(a + 1, Math.floor(((i + 2.5) / innerW) * data.length));
        let m = 0; for (let k = a; k < b && k < data.length; k++) if (data[k] > m) m = data[k];
        const bh = Math.max(1.2, (m / top) * amp);
        roundRect(x, x0 + padX + i, mid - bh, 1.6, bh * 2, 0.8);
        x.fill();
      }
    }
    x.restore();
    x.save();
    x.strokeStyle = color;
    x.globalAlpha = audible ? (dark ? 0.28 : 0.22) : 0.14;
    x.lineWidth = 1;
    roundRect(x, x0 + 0.5, y0 + 0.5, cw - 1, ch - 1, r);
    x.stroke();
    x.restore();
    x.globalAlpha = 1;
  }

  function roundRect(x, a, b, w, h, r) { x.beginPath(); x.roundRect ? x.roundRect(a, b, w, h, r) : x.rect(a, b, w, h); }

  function drawPlayhead(beat) {
    const bpb = meterBeats(ir.meter), bar = Math.floor(beat / bpb) + 1, inBar = Math.floor(beat % bpb) + 1;
    $("vb-pos").textContent = `Bar ${bar}.${inBar}`;
    const first = lanes.querySelector(".vb-clip");
    if (!first) return;
    const host = $("vb-arrange").getBoundingClientRect(), b = first.getBoundingClientRect();
    const L = timelineBeats(ir) || 1;
    playhead.style.transform = `translateX(${b.left - host.left + (beat / L) * b.width}px)`;
    if (!engine.playing && $("vb-play").classList.contains("on")) renderTransport();
  }

  // ---------- sound menu (instrument or drum kit pill)
  const menu = el("div", "popover vb-menu"); menu.setAttribute("popover", ""); document.body.append(menu);
  function openSoundMenu(l, anchor) {
    menu.replaceChildren();
    if (isDrums(l)) {
      for (const k of DRUM_KITS) menu.append(menuItem(k.label, k.id === l.drumKit, () => {
        engine.ensure(); const ch = engine.drums.channel(k.id, 0.8);
        const t = engine.ctx.currentTime + 0.03;
        engine.drums.trigger(ch, "kick", t, 115); engine.drums.trigger(ch, "ch", t + 0.18, 90); engine.drums.trigger(ch, "snare", t + 0.36, 110);
        setTimeout(() => engine.drums.disconnect(ch), 1500);
        editLayer(l.id, (x) => { x.drumKit = k.id; }, `Switch ${l.name} to ${k.label}`);
        menu.hidePopover();
      }));
    } else {
      for (const cat of INSTRUMENT_CATEGORIES.filter((c) => c.id !== "all")) {
        menu.append(el("div", "vb-menu-cat", cat.label));
        for (const inst of INSTRUMENTS.filter((i) => i.category === cat.id)) menu.append(menuItem(inst.label, inst.id === l.instrument, () => {
          sound.previewInstrument(inst.id);
          editLayer(l.id, (x) => { x.instrument = inst.id; }, `Switch ${l.name} to ${inst.label}`);
          menu.hidePopover();
        }));
      }
    }
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.min(r.left, innerWidth - menu.offsetWidth - 12)}px`;
    menu.style.top = `${Math.max(12, Math.min(r.bottom + 6, innerHeight - menu.offsetHeight - 12))}px`;
  }
  const menuItem = (label, on, fn) => { const b = btn("vb-menu-item", label, fn); b.setAttribute("aria-pressed", String(on)); return b; };

  // ---------- layer actions (the lane's "⋯"): every action is a song-patch op, committed as one version
  function runOps(ops, message) {
    const res = applyPatch(ir, { ops, message });
    if (!res.applied.length) { hooks.toast(res.skipped[0]?.reason ? `Not changed: ${res.skipped[0].reason}` : "Nothing changed"); return null; }
    return setWorking(res.ir, { commit: res.message });
  }

  function openLayerMenu(l, anchor) {
    menu.replaceChildren();
    const item = (label, fn, { locks = false, danger = false } = {}) => {
      const b = menuItem(label, false, () => { menu.hidePopover(); fn(); });
      if (danger) b.classList.add("danger");
      if (locks && l.locked) { b.disabled = true; b.title = "Locked - unlock to change"; }
      menu.append(b);
    };
    const melodic = !isStem(l) && !isDrums(l);
    if (!isStem(l)) item("Duplicate", () => runOps([{ op: "duplicate_layer", layerId: l.id }], `Duplicate ${l.name}`));
    if (melodic) {
      item("Octave +1", () => runOps([{ op: "transpose", layerId: l.id, semitones: 12 }], `${l.name} up an octave`), { locks: true });
      item("Octave -1", () => runOps([{ op: "transpose", layerId: l.id, semitones: -12 }], `${l.name} down an octave`), { locks: true });
      item("Split at C4", () => runOps([{ op: "split_layer_by_pitch", layerId: l.id, splitPitch: 60 }], `Split ${l.name} at C4`), { locks: true });
    }
    if (isStem(l) && caps.sheetsage2) {
      item("Extract Notes", () => extractLayerNotes(l.id).catch((e) => hooks.toast(String(e.message || e))));
      if (extracts.has(l.id)) menu.lastChild.disabled = true;
    }
    item("Rename", () => renameLayer(l.id));
    item("Delete", () => runOps([{ op: "remove_layer", layerId: l.id }], `Remove ${l.name}`), { locks: true, danger: true });
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 12))}px`;
  }

  // In place: the lane name becomes a field; Enter or leaving it saves, Escape cancels.
  function renameLayer(id) {
    const nameEl = lanes.querySelector(`.vb-lane[data-id="${CSS.escape(id)}"] .vb-lane-name`);
    const l = ir.layers.find((x) => x.id === id);
    if (!nameEl || !l) return;
    const field = el("input", "vb-rename"); field.value = l.name; field.maxLength = 40; field.setAttribute("aria-label", "Layer name");
    nameEl.replaceWith(field); field.focus(); field.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const next = field.value.trim();
      if (save && next && next !== l.name) editLayer(id, (x) => { x.name = next; }, `Rename ${l.name} to ${next}`);
      else renderLanes();
    };
    field.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); finish(true); } else if (e.key === "Escape") { e.preventDefault(); finish(false); } e.stopPropagation(); };
    field.onblur = () => finish(true);
  }

  // ---------- stem audio -> editable notes (SheetSage2 on the Studio)
  const extracts = new Map(); // layer id -> progress text

  // Score time -> seconds at the score's own tempo, shifted by where the transcribed audio starts on this
  // project's timeline, then seconds -> beats at the project tempo. Every voice lands in the one layer.
  function scoreNotesAt(abc, startSec) {
    const model = fromABC(abc);
    const spw = 240 / (model.tempo || 120), bps = ir.bpm / 60;
    return model.voices.flatMap((v) => v.notes)
      .map((n) => ({ pitch: n.pitch, start: +((startSec + n.start * spw) * bps).toFixed(4), dur: +Math.max(1 / 64, n.dur * spw * bps).toFixed(4), vel: 96 }))
      .filter((n) => n.start >= 0)
      .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  }

  // ---------- neural composing
  const keyName = (k) => { const { tonic, acc, mode } = keyParts(k); return `${tonic}${acc} ${mode}`; };
  const slugId = (name, taken) => {
    const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "layer";
    let id = base, n = 2;
    while (taken.has(id)) id = `${base.slice(0, 20)}-${n++}`;
    taken.add(id); return id;
  };

  // A note layer composed by ACE Music in score-only mode (the engine behind Generate Melody), locked to this song's
  // tempo, key, meter and length. Always appends onto the current song (or replaces targetLayerId) - never resets or
  // abandons the user's current branch.
  async function composeScoreLayer(p = {}) {
    const prompt = String(p.prompt || "").trim();
    if (!prompt) throw new Error("Describe what to compose");
    const mode = p.mode === "replace" ? "replace" : "append";
    let target = null;
    if (mode === "replace") {
      target = findLayer(p.targetLayerId);
      if (!target) throw new Error(`No layer "${p.targetLayerId}" to replace`);
      if (isStem(target) || isDrums(target)) throw new Error(`${target.name} is not a note layer`);
      if (target.locked) throw new Error(`${target.name} is locked`);
    }
    const empty = !ir.layers.length;
    const bpm = empty && Number(p.bpm) > 0 ? Math.min(220, Math.max(40, Number(p.bpm))) : ir.bpm;
    const key = empty && p.key ? keyName(p.key) : ir.key;
    const bpb = meterBeats(ir.meter);
    const bars = Number(p.bars) > 0 ? Math.min(64, Math.round(Number(p.bars))) : empty ? Math.max(4, Math.round((30 * bpm) / 60 / bpb)) : totalBars(ir);
    const name = String(p.name || "").trim().slice(0, 40) || target?.name || titleCase(String(p.role || "melody"));
    const inst = p.instrument ? String(p.instrument) : null;
    const instLabel = inst ? (INSTRUMENT_MAP[normalizeInstrument(inst)]?.label || inst) : null;
    const busy = `compose:${Date.now()}`;
    extracts.set(busy, `Composing ${name}...`);
    pendingLanes.set(busy, { name, sub: instLabel ? `Composing · ${instLabel}` : "Composing notes...", kind: "notes", branch: history.branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    try {
      const body = { caption: prompt, abc: true, music: false, duration: Math.round(Math.min(240, Math.max(10, (bars * bpb * 60) / bpm))), bpm: Math.round(bpm), keyscale: keyToKeyscale(key) };
      const beats = Number(ir.meter.split("/")[0]);
      if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
      const { abc } = await hooks.composeScore(body);
      // The song may have changed while the composer worked: mount onto what is there now.
      const fill = !ir.layers.length;
      // The composer writes a score of its own length; the requested bars (or the song) are the limit.
      const want = bars * bpb;
      const voices = scoreToLayerNotes(fromABC(abc), { lengthBeats: fill ? want : Math.min(totalBeats(ir), Number(p.bars) > 0 ? want : Infinity) });
      if (!voices.length) throw new Error("The composer returned no notes");
      const pick = mode !== "replace" && (fill || p.splitVoices === true) ? voices : [richestVoice(voices)];
      const next = structuredClone(ir);
      let count = 0;
      if (mode === "replace") {
        const t = next.layers.find((l) => l.id === target.id);
        if (!t) throw new Error(`${target.name} is no longer in the project`);
        Object.assign(t, { notes: pick[0].notes, promptPhrase: prompt }, inst ? { instrument: inst } : {}, p.role ? { role: String(p.role) } : {});
        freshIds.add(t.id);
        count = t.notes.length;
      } else {
        const taken = new Set(next.layers.map((l) => l.id));
        pick.forEach((v, i) => {
          const nm = i === 0 ? name : `${name} ${v.name || i + 1}`;
          const id = slugId(nm, taken);
          next.layers.push({ id, name: nm.slice(0, 40), role: i === 0 ? String(p.role || "melody") : "chords", instrument: inst || "piano", locked: false, volume: 0.85, notes: v.notes, promptPhrase: prompt });
          freshIds.add(id);
          count += v.notes.length;
        });
        if (fill) {
          const end = Math.max(...pick.flatMap((v) => v.notes.map((n) => n.start + n.dur)));
          Object.assign(next, { bpm, key, sections: partSections(Math.max(4, Math.ceil(end / bpb - 1e-9))) });
          if (next.title === "Untitled Vibe") next.title = name;
        }
      }
      pendingLanes.delete(busy);
      setWorking(next, { commit: `Compose ${name}` });
      return `Composed ${name} (${count} notes)`;
    } finally { extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus(); }
  }

  // A whole band from a prompt: a full ACE Music track, then its 6 Demucs stems as Vibe lanes once it is done.
  async function jamToStems(p = {}) {
    const caption = String(p.caption || "").trim();
    if (!caption) throw new Error("Describe the band and the song");
    if (!caps.stems) throw new Error("Stem splitting is not available");
    const body = { caption, abc: true, music: true, duration: Math.round(Math.min(600, Math.max(10, Number(p.duration) || 120))) };
    if (String(p.lyrics || "").trim()) body.lyrics = String(p.lyrics).trim();
    if (Number(p.bpm) > 0) body.bpm = Math.round(Math.min(220, Math.max(40, Number(p.bpm))));
    if (p.key) body.keyscale = keyToKeyscale(keyName(p.key));
    const reply = await hooks.startRender(body);
    if (!reply?.id) throw new Error("ACE Music did not start the track");
    const busy = `jam:${reply.id}`;
    extracts.set(busy, "Composing the band...");
    pendingLanes.set(busy, { name: "Live Band", sub: "Composing band...", kind: "audio", branch: history.branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    let done = false;
    hooks.watchTrack(reply.id, (item) => {
      if (done) return;
      if (!["complete", "stopped", "failed", "paused"].includes(item.status)) {
        const label = `Composing band · ${Math.round(progressOf(item) * 100)}%`;
        extracts.set(busy, label);
        const p = pendingLanes.get(busy); if (p) { p.sub = label; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = label; }
        renderRenderStatus(); return;
      }
      done = true; extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
      if (item.status === "complete") hooks.openInVibe(reply.id); else hooks.toast("The band track did not finish");
    });
    return `Composing the band (${fmt(body.duration)}), then 6 stems`;
  }

  async function extractLayerNotes(ref, { quiet = false } = {}) {
    const l = findLayer(ref);
    if (!l) throw new Error(`No layer "${ref}" in this project`);
    if (!isStem(l)) throw new Error(`${l.name} already has notes`);
    if (!caps.sheetsage2) throw new Error("Note extraction is not available on the Studio");
    if (extracts.has(l.id)) throw new Error(`${l.name} is already being transcribed`);
    const url = l.flacUrl || l.stemUrl;
    if (!url) throw new Error(`${l.name} has no audio to read`);
    const stage = (text) => {
      extracts.set(l.id, text);
      pendingLanes.set(l.id, { name: `${l.name} Notes`.slice(0, 40), sub: text, kind: "notes", branch: history.branch });
      const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(l.id)}"] .vb-pending-text`);
      if (elText) elText.textContent = text; else { renderRuler(); renderLanes(); }
      renderRenderStatus();
    };
    try {
      stage(`Reading ${l.name}...`);
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Could not read ${l.name} (HTTP ${r.status})`);
      const prep = await prepareHum(await r.blob(), { maxSeconds: 900, quietMessage: `${l.name} is silent` });
      const res = await transcribeHum(prep.wav, `${ir.title} - ${l.name}.wav`.replace(/[\\/:*?"<>|]+/g, " "), (s) => stage(s === "upload" ? `Uploading ${l.name}...` : `Transcribing ${l.name}...`));
      const notes = scoreNotesAt(res.abc, (l.offsetSec || 0) + prep.offsetSec);
      if (!notes.length) throw new Error(`No notes found in ${l.name}`);
      if (!ir.layers.some((x) => x.id === l.id)) throw new Error(`${l.name} is no longer in this project`);
      const next = structuredClone(ir);
      let id = `${l.id}-notes`.slice(0, 32);
      while (next.layers.some((x) => x.id === id)) id = `${id}-2`;
      const layer = { id, name: `${l.name} Notes`.slice(0, 40), role: "melody", instrument: "piano", notes, volume: 0.8 };
      next.layers.splice(next.layers.findIndex((x) => x.id === l.id) + 1, 0, layer);
      freshIds.add(id);
      pendingLanes.delete(l.id);
      const c = setWorking(next, { commit: `Extract notes from ${l.name}` });
      const label = `${layer.name} · ${INSTRUMENT_MAP.piano?.label || "Piano"}`;
      if (!quiet) hooks.note?.({ content: `Transcribed ${l.name} into ${notes.length} editable notes, placed on its timeline. Change the instrument or open it in the Piano Roll.`, v: c?.v, badges: [{ kind: "add", text: label }] });
      return { label: `Extracted ${notes.length} notes from ${l.name}`, v: c?.v };
    } finally { extracts.delete(l.id); pendingLanes.delete(l.id); renderRuler(); renderLanes(); renderRenderStatus(); }
  }

  // ---------- versions
  function checkout(branch, v) {
    const wasPlaying = engine.playing;
    history.checkout(branch, v);
    ir = history.working; engine.setSong(ir); applyLoop(); ensureLoaded();
    if (loopId && !sectionSpans(ir).some((s) => s.id === loopId)) { loopId = null; applyLoop(); }
    render();
    hooks.syncUrl();
    if (wasPlaying) { engine.stop(); engine.play(); }
  }

  // ---------- render to ACE Music
  async function renderTrack() {
    const button = $("vb-render") || { disabled: false };
    if (!history.version) setWorking(ir, { commit: "Snapshot for render" });
    const v = history.version;
    const body = { caption: songIrToCaption(ir), score: songIrToAbc(ir), abc: true, music: true, duration: Math.round(Math.min(600, Math.max(10, songSeconds(ir)))), bpm: Math.round(ir.bpm), keyscale: keyToKeyscale(ir.key) };
    if (ir.lyrics.trim()) body.lyrics = ir.lyrics.trim();
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    button.disabled = true;
    try {
      const reply = await hooks.startRender(body);
      if (!reply) return;
      history.addRender(v, { id: reply.id, at: Date.now(), status: reply.status || "queued", title: ir.title });
      followRender(reply.id);
      renderRenderStatus();
    } finally { button.disabled = false; renderTransport(); }
  }

  function followRender(id) {
    hooks.watchTrack(id, (item) => {
      const settled = ["complete", "stopped", "failed", "paused"].includes(item.status);
      history.updateRender(id, { status: item.status, seconds: item.seconds || (item.live?.frontier || 0) / SR, title: item.title || undefined, progress: progressOf(item) });
      renderRenderStatus();
      if (settled && item.status === "complete") hooks.toast("Studio track ready");
    });
  }
  function progressOf(item) {
    const l = item.live || {};
    if (l.frontier && l.duration) return 0.3 + 0.7 * Math.min(1, l.frontier / SR / l.duration);
    return { plan: 0.06, abc: 0.18, music: 0.3 }[l.stage] || 0.03;
  }

  function renderRenderStatus() {
    const host = $("vb-render-status"); host.replaceChildren();
    const r = renderOf();
    if (r && r.status !== "complete") {
      if (r.status === "failed" || r.status === "stopped") host.append(el("span", "vb-render-fail", "Render failed"));
      else host.append(progress(r.status === "queued" ? "Queued" : "Rendering", r.progress || 0.03));
    }
    for (const j of jobs.values()) if (j.branch === history.branch) host.append(progress(jobText(j), null));
    if (stemJob) host.append(progress(stemJob.text, null));
    for (const text of extracts.values()) host.append(progress(text, null));
    renderActions();
  }

  function progress(text, value) {
    const wrap = el("span", "vb-progress");
    wrap.append(el("span", "", text));
    const bar = el("i"); const fill = el("b");
    if (value == null) wrap.classList.add("busy"); else fill.style.width = `${Math.round(value * 100)}%`;
    bar.append(fill); wrap.append(bar);
    return wrap;
  }

  // One-shot synced band from the user's current notes: ACE Music Flash renders the whole band in one pass
  // locked to the song's exact ABC score, then Demucs splits it into 6 synced stems and mutes the dry MIDI draft
  // (mixSource = "stem") so the user hears a tight studio band immediately and can mix or layer on top.
  async function renderToStems(p = {}) {
    if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) {
      throw new Error("Add or import a melody first so the band has notes to follow");
    }
    const next = structuredClone(ir);
    let touched = false;
    if (String(p.prompt || "").trim()) { next.vibeDna = String(p.prompt).trim().slice(0, 1200); touched = true; }
    if (p.lyrics !== undefined && p.lyrics !== null) { next.lyrics = String(p.lyrics).slice(0, 8000); touched = true; }
    if (touched || !history.version) setWorking(next, { commit: "Arrange full band" });
    const v = history.version;
    const branch = history.branch;
    const dur = Math.round(Math.min(600, Math.max(10, Number(p.duration) > 0 ? Number(p.duration) : songSeconds(ir))));
    const body = {
      caption: songIrToCaption(ir),
      score: songIrToAbc(ir),
      abc: true,
      music: true,
      duration: dur,
      bpm: Math.round(ir.bpm),
      keyscale: keyToKeyscale(ir.key),
    };
    if (ir.lyrics.trim()) body.lyrics = ir.lyrics.trim();
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    const reply = await hooks.startRender(body);
    if (!reply?.id) throw new Error("ACE Music did not start the render");
    history.addRender(v, { id: reply.id, at: Date.now(), status: reply.status || "queued", title: ir.title });
    const busy = `band:${reply.id}`;
    extracts.set(busy, "Rendering studio band...");
    pendingLanes.set(busy, { name: "Studio Band", sub: "Rendering full band...", kind: "audio", branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    let done = false;
    hooks.watchTrack(reply.id, async (item) => {
      if (done) return;
      const settled = ["complete", "stopped", "failed", "paused"].includes(item.status);
      const pct = Math.round(progressOf(item) * 100);
      history.updateRender(reply.id, { status: item.status, seconds: item.seconds || (item.live?.frontier || 0) / SR, title: item.title || undefined, progress: progressOf(item) });
      if (!settled) {
        const label = `Rendering band · ${pct}%`;
        extracts.set(busy, label);
        const pen = pendingLanes.get(busy);
        if (pen) { pen.sub = label; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = label; }
        renderRenderStatus();
        return;
      }
      done = true;
      if (item.status !== "complete") {
        extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
        hooks.toast("Studio band render did not finish");
        return;
      }
      await refreshCaps();
      if (caps.stems) {
        const splitLabel = "Splitting into 6 synced tracks...";
        extracts.set(busy, splitLabel);
        const pen = pendingLanes.get(busy);
        if (pen) { pen.sub = splitLabel; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = splitLabel; }
        renderRenderStatus();
        try {
          if (branch && branch !== history.branch && history.branches.includes(branch)) checkout(branch, null);
          const count = await openStems(reply.id, { title: ir.title, studioOnly: true, quietPending: true });
          extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
          if (count > 0) {
            hooks.showTracks?.();
            hooks.note?.({
              content: `Full studio band is ready (${count} synced tracks) - switched playback to Studio so the dry synth draft stays out of the way. Press **Play** to hear the band locked to your melody, mute or solo any track, or add one extra layer with **+ Layer**.`,
              v: history.version,
              badges: [{ kind: "add", text: `Studio Band (${count} stems)` }],
            });
            hooks.toast(`Studio band ready · ${count} tracks`);
          }
        } catch (e) {
          extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
          hooks.toast(String(e.message || e));
        }
      } else {
        extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
        hooks.toast("Studio track ready");
      }
    });
    return `Rendering full band (${fmt(dur)}), then splitting into stems`;
  }

  // ---------- studio stems
  // Split a finished session on the Studio, mount its audible stems as lanes and load them in parallel.
  async function openStems(sessionId, meta = {}) {
    if (stemJob) return 0;
    const penKey = meta.quietPending ? null : `stems:${sessionId}`;
    stemJob = { text: "Splitting 6 stems..." };
    if (penKey) {
      pendingLanes.set(penKey, { name: meta.title || "Studio Stems", sub: "Splitting into 6 synced tracks...", kind: "audio", branch: history.branch });
      renderRuler(); renderLanes();
    }
    renderRenderStatus();
    try {
      const reply = await splitStems(sessionId);
      const set = { sessionId, title: meta.title || "", duration: reply.duration, stems: reply.stems.map((x) => ({ name: x.name, url: x.url, active: x.active, peakDb: x.peak_db, rmsDb: x.rms_db })) };
      if (!ir.layers.length) {
        // An empty project takes the track's tempo, key and length so the timeline and bars line up.
        const bpm = Number(meta.bpm) || ir.bpm;
        const key = meta.keyscale ? String(meta.keyscale).replace("♯", "#").replace("♭", "b") : ir.key;
        const bars = Math.max(1, Math.ceil((reply.duration * bpm) / 60 / meterBeats(ir.meter)));
        ir = normalize({ ...ir, bpm, key, title: meta.title || ir.title, sections: [{ id: "track", name: "Track", bars }] });
      }
      const names = set.stems.filter((x) => x.active).map((x) => x.name);
      if (penKey) pendingLanes.delete(penKey);
      await mountStems(set, names, `Studio stems${meta.title ? ` · ${meta.title}` : ""}`, { replace: true, mute: meta.mute || [], studioOnly: Boolean(meta.studioOnly) });
      return names.length;
    } catch (e) {
      hooks.toast(String(e.message || e));
      return 0;
    } finally {
      if (penKey) pendingLanes.delete(penKey);
      stemJob = null; renderRuler(); renderLanes(); renderRenderStatus(); renderTransport();
    }
  }

  async function mountStems(set, names, message, { replace = false, mute = [], studioOnly = false } = {}) {
    const next = structuredClone(ir);
    if (replace) next.layers = next.layers.filter((l) => !(isStem(l) && l.kind === "stem"));
    for (const l of next.layers) if (mute.includes(l.id)) l.muted = true;
    next.stemSet = set;
    for (const name of names) {
      const st = set.stems.find((x) => x.name === name);
      if (!st || next.layers.some((l) => isStem(l) && l.stemUrl === st.url)) continue;
      const id = `stem-${name}`;
      next.layers.push({ id, name: titleCase(name), sourceMode: "stem", stemUrl: st.url, stemName: name, sessionId: set.sessionId, duration: set.duration, peakDb: st.peakDb, rmsDb: st.rmsDb, volume: 0.85 });
      freshIds.add(id);
    }
    if (!next.layers.some((l) => !isStem(l))) next.mixSource = "all";
    else if (studioOnly) next.mixSource = "stem";
    setWorking(next, { commit: message });
    await loadStems(names.map((n) => set.stems.find((x) => x.name === n)?.url).filter(Boolean));
  }

  async function loadStems(urls) {
    const todo = urls.filter((u) => !loadedStem(u));
    if (!todo.length) return;
    let done = 0;
    const own = !stemJob;
    const tick = () => { if (own || stemJob) { stemJob = { text: `Loading ${todo.length} ${todo.length === 1 ? "stem" : "stems"} · ${done}/${todo.length}` }; renderRenderStatus(); } };
    tick();
    await Promise.all(todo.map((u) => ensureStem(u).then(() => { done++; tick(); drawClips(); renderTransport(); }).catch((e) => { done++; hooks.toast(`Stem failed: ${e.message}`); })));
    if (own) { stemJob = null; renderRenderStatus(); }
    engine.setSong(ir);
  }

  function ensureLoaded() { loadStems(ir.layers.filter(isStem).map((l) => l.stemUrl)); }

  // ---------- master export
  // The whole timeline rendered offline with today's mute, solo, volume and source switch, through a second copy
  // of the live sound graph. Export Master writes it as WAV; Lego and Repaint can send it as their source.
  async function renderMix({ lead = 0.05, tail = 2.5 } = {}) {
    await sound.preload().catch(() => {});
    const spb = 60 / ir.bpm, L = timelineBeats(ir);
    const totalSec = Math.max(0.5, L * spb + lead + tail);
    const off = new OfflineAudioContext(2, Math.ceil(totalSec * SR), SR);
    const snd = new SoundEngine();
    Object.assign(snd.settings, sound.settings);
    snd.samples = sound.samples; snd.loading = Promise.resolve(sound.samples);
    snd.ensure(off);
    const dm = new DrumMachine(off, snd.comp);
    engine.setSong(ir);
    for (const l of ir.layers) {
      if (!engine.audible(l)) continue;
      const track = engine.events.find((e) => e.id === l.id);
      if (isStem(l)) {
        const st = loadedStem(l.stemUrl); if (!st) continue;
        const g = off.createGain(); g.gain.value = l.volume; g.connect(snd.comp);
        const src = off.createBufferSource(); src.buffer = st.buffer; src.connect(g); src.start(lead + (l.offsetSec || 0));
      } else if (isDrums(l)) {
        const ch = dm.channel(l.drumKit, l.volume);
        for (const ev of track.list) if (ev.beat < L) dm.trigger(ch, ev.drum, lead + ev.beat * spb, ev.vel);
      } else {
        const g = off.createGain(); g.gain.value = l.volume * 1.1; g.connect(snd.bus);
        for (const ev of track.list) if (ev.beat < L) snd.note(ev.pitch, lead + ev.beat * spb, Math.max(0.05, ev.dur * spb * 0.98), ev.vel / 127, l.instrument, g);
      }
    }
    return off.startRendering();
  }

  async function exportMaster() {
    if (exporting) return;
    exporting = true; renderTransport();
    try {
      const t0 = performance.now();
      const buf = await renderMix();
      const t1 = performance.now();
      const wav = encodeWav(buf);
      const t2 = performance.now();
      const name = `${fileBase()}.wav`;
      download(wav, name);
      lastExport = { bytes: wav.size, seconds: buf.duration, name, renderMs: Math.round(t1 - t0), encodeMs: Math.round(t2 - t1) };
      hooks.toast(`Exported ${name}`);
    } catch (e) {
      hooks.toast(`Export failed: ${e.message || e}`);
    } finally { exporting = false; renderTransport(); }
  }
  let lastExport = null;
  const fileBase = () => `${(ir.title || "vibe").replace(/[\\/:*?"<>|]+/g, " ").trim() || "vibe"}${history.version ? ` ${history.version}` : ""}`;
  const hasDraft = () => ir.layers.some((l) => !isStem(l) && (l.notes.length || l.drumHits.length));
  // The draft as a Standard MIDI File and as an ABC score: instant, built from the notes alone.
  function exportMidi() {
    if (!hasDraft()) throw new Error("No note or drum layers to export");
    const name = `${fileBase()}.mid`; download(midiBlob(ir), name); hooks.toast(`Exported ${name}`); return name;
  }
  function exportAbc() {
    if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) throw new Error("No note layers to export");
    const name = `${fileBase()}.abc`; download(new Blob([songIrToAbc(ir)], { type: "text/plain" }), name); hooks.toast(`Exported ${name}`); return name;
  }
  const canWav = () => ir.layers.some((l) => engine.audible(l) && (isStem(l) ? loadedStem(l.stemUrl) : l.notes.length || l.drumHits.length));
  function openExportMenu(anchor) {
    menu.replaceChildren();
    const item = (label, fn, enabled = true) => {
      const b = menuItem(label, false, () => { menu.hidePopover(); try { fn(); } catch (e) { hooks.toast(String(e.message || e)); } });
      b.disabled = !enabled; menu.append(b);
    };
    item("Master WAV", exportMaster, canWav());
    item("MIDI (.mid)", exportMidi);
    item("Score (.abc)", exportAbc, ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length));
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 12))}px`;
    menu.style.top = `${r.bottom + 6}px`;
  }

  // ---------- ACE-Step Lego (add a real audio layer) and Repaint (regenerate a time span), run on the Studio
  const JOBS_KEY = "studio.vibe.jobs";
  const roleLabel = (r) => String(r).split("_").map(titleCase).join(" ");
  const saveJobs = () => localStorage.setItem(JOBS_KEY, JSON.stringify([...jobs.values()].map(({ id, task, branch, startedAt, status, meta }) => ({ id, task, branch, startedAt, status, meta }))));
  const TASK_LABEL = { lego: "Audio layer", repaint: "Repaint", cover: "Cover" };
  const jobText = (j) => {
    const secs = Math.max(0, Math.round((Date.now() - j.startedAt) / 1000));
    const what = j.task === "lego" ? `Generating ${roleLabel(j.meta.role).toLowerCase()} layer` : j.task === "cover" ? "Making the cover" : `Repainting ${fmt(j.meta.start)}-${fmt(j.meta.end)}`;
    return `${j.status === "queued" ? "Queued" : what} · ${secs}s`;
  };
  const secOf = (beat) => (beat * 60) / ir.bpm;

  // What the Studio works from, best first: the newest Repaint, the split session, a finished render of this
  // version, and only then the current mix bounced to WAV in the browser.
  function audioSource() {
    const rep = [...ir.layers].reverse().find((l) => isStem(l) && l.kind === "repaint" && !l.muted && l.jobId);
    if (rep) return { body: { job_id: rep.jobId }, kind: "repaint", layerId: rep.id };
    const sid = ir.stemSet?.sessionId || ir.layers.find((l) => isStem(l) && l.kind === "stem")?.sessionId;
    if (sid) return { body: { session_id: sid }, kind: "stems" };
    const r = history.commitOf(history.version)?.renders?.find((x) => (hooks.trackItem(x.id)?.status || x.status) === "complete");
    if (r) return { body: { session_id: r.id }, kind: "render" };
    return { body: null, kind: "bounce" };
  }

  // Studio audio when the project has it; otherwise the mix is bounced in the browser and uploaded to the library
  // once, then reused for as long as the mix sounds the same (keyed by a hash of everything that shapes the bounce).
  const BACKING_KEY = "studio.vibe.backing";
  const backing = new Map((() => { try { return Object.entries(JSON.parse(localStorage.getItem(BACKING_KEY) || "{}")); } catch { return []; } })());
  const mixSignature = () => {
    const text = JSON.stringify(["zero-lead-v2", BACKING_RATE, 1, ir.bpm, ir.meter, ir.mixSource, ir.sections.map((x) => x.bars), ir.layers.map(({ name, promptPhrase, role, ...l }) => l), sound.settings]);
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
  };
  const backingInFlight = new Map(); // signature -> upload promise, so two jobs on one mix share one upload
  // Lego only reads tempo, harmony and rhythm from its source, and the link to the Studio uploads at about 0.1 MB/s,
  // so the reference goes as 22.05 kHz mono: a quarter of the 48 kHz stereo bytes (24 s: 1.06 MB instead of 4.6 MB).
  const BACKING_RATE = 22050;
  async function referenceMix(buf) {
    const off = new OfflineAudioContext(1, Math.ceil(buf.duration * BACKING_RATE), BACKING_RATE);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    return off.startRendering();
  }
  async function bounceAndUpload(sig) {
    stemJob = { text: "Bouncing the mix..." }; renderRenderStatus();
    // Exact zero-lead, zero-tail bounce so generated Lego/Repaint audio aligns sample-for-sample at beat 0.
    const buf = await referenceMix(await renderMix({ lead: 0, tail: 0 }));
    stemJob = { text: "Uploading the mix..." }; renderRenderStatus();
    const up = await hooks.uploadAudio(new File([encodeWav(buf)], `${fileBase()} mix.wav`, { type: "audio/wav" }));
    if (!up?.id) throw new Error("The mix upload failed");
    const b = { sessionId: up.id, duration: +buf.duration.toFixed(2), version: history.version, at: Date.now() };
    backing.set(sig, b);
    const keep = [...backing.entries()].sort((x, y) => y[1].at - x[1].at).slice(0, 12);
    try { localStorage.setItem(BACKING_KEY, JSON.stringify(Object.fromEntries(keep))); } catch {}
    return b;
  }
  async function ensureBackingSession() {
    const src = audioSource();
    if (src.body) return src;
    const sig = mixSignature();
    let b = backing.get(sig);
    if (!b) {
      if (!backingInFlight.has(sig)) backingInFlight.set(sig, bounceAndUpload(sig).finally(() => backingInFlight.delete(sig)));
      b = await backingInFlight.get(sig);
    }
    return { body: { session_id: b.sessionId }, kind: "mix" };
  }

  // Only what can be done now: Render for a draft, the studio track once rendered, + Layer and Repaint over studio
  // audio, Export whenever something sounds. Nothing at all on an empty project.
  function renderActions() {
    const host = $("vb-studio"); host.replaceChildren();
    if (!ir.layers.length) return;
    const studio = ir.layers.some(isStem);
    const r = renderOf();
    // + Layer works over any project: studio audio as it is, notes bounced and uploaded once.
    if (caps.lego) host.append(btn("btn", "+ Layer", () => openLegoDialog()));
    if (studio) {
      if (caps.repaint) host.append(btn("btn", "Repaint", () => openRepaintDialog()));
    } else if (r?.status === "complete") {
      const b = btn("btn vb-track", "", () => hooks.playTrack(r.id)); b.innerHTML = ICON.play;
      b.append(el("span", "", "Studio Track"), el("span", "vb-track-len", fmt(r.seconds))); b.title = r.title || "";
      host.append(b);
      if (caps.stems && !stemJob) host.append(btn("btn", "Split Stems", () => openStems(r.id, { title: r.title, studioOnly: true })));
    } else if (!isStandalone(caps) && ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) {
      const b = btn("btn", "Render", () => (caps.stems ? renderToStems().catch((e) => hooks.toast(String(e.message || e))) : renderTrack())); b.id = "vb-render"; b.title = "Render full synced studio band on ACE Music and split into tracks";
      b.disabled = !ir.layers.some((l) => !l.muted && !isDrums(l) && !isStem(l) && l.notes.length) || (r && r.status !== "failed" && r.status !== "stopped");
      host.append(b);
    }
    // Studio audio only: Export is the WAV. With note layers it opens WAV, MIDI and ABC.
    if (hasDraft()) {
      const e = btn("btn primary vb-export", "", (ev) => openExportMenu(ev.currentTarget)); e.id = "vb-export"; e.disabled = exporting;
      e.append(document.createTextNode(exporting ? "Exporting..." : "Export")); e.insertAdjacentHTML("beforeend", ICON.chev);
      e.setAttribute("aria-haspopup", "menu");
      host.append(e);
    } else if (canWav()) {
      const e = btn("btn primary", exporting ? "Exporting..." : "Export", exportMaster); e.id = "vb-export"; e.disabled = exporting;
      e.title = "Master WAV, 48 kHz 16-bit, the mix as you hear it";
      host.append(e);
    }
  }

  // A small modal built on <dialog>; resolves with the submitted fields or null.
  function dialog(title, build, submitLabel) {
    return new Promise((resolve) => {
      const d = el("dialog", "vb-dialog");
      const form = el("form"); form.method = "dialog";
      form.append(el("h2", "", title));
      const read = build(form);
      const row = el("div", "vb-dialog-actions");
      const cancel = btn("btn", "Cancel", () => d.close("cancel"));
      const ok = el("button", "btn primary", submitLabel); ok.type = "submit"; ok.value = "ok";
      row.append(cancel, ok); form.append(row); d.append(form);
      form.onsubmit = (e) => { const v = read(); if (!v) { e.preventDefault(); return; } d._value = v; };
      d.onclose = () => { resolve(d.returnValue === "ok" ? d._value : null); d.remove(); };
      document.body.append(d); d.showModal();
      form.querySelector("textarea")?.focus();
    });
  }
  const field = (label, control) => { const f = el("label", "vb-field"); f.append(el("span", "", label), control); return f; };
  function rangeSelect(withFull) {
    const sel = el("select");
    if (withFull) sel.append(new Option("Full track", "full"));
    for (const sp of sectionSpans(ir)) sel.append(new Option(`${sp.name} · ${fmt(secOf(sp.start))}-${fmt(secOf(sp.end))}`, sp.id));
    const cur = loopId || sectionSpans(ir).find((sp) => engine.pos >= sp.start && engine.pos < sp.end)?.id;
    sel.value = loopId || (withFull ? "full" : cur || sel.options[0]?.value);
    return sel;
  }

  async function openLegoDialog(pre = {}) {
    const roles = caps.lego_roles || [];
    const v = await dialog("Add Audio Layer", (form) => {
      const chips = el("div", "vb-roles"); let role = roles.includes(pre.role) ? pre.role : roles.includes("guitar") ? "guitar" : roles[0];
      for (const r of roles) {
        const b = btn("vb-role", roleLabel(r), () => { role = r; for (const c of chips.children) c.setAttribute("aria-pressed", String(c === b)); });
        b.setAttribute("aria-pressed", String(r === role)); chips.append(b);
      }
      const prompt = el("textarea"); prompt.rows = 3; prompt.placeholder = "Dreamy chorus electric guitar arpeggios, shimmering reverb"; prompt.value = pre.prompt || "";
      const range = rangeSelect(true);
      if (pre.section && [...range.options].some((o) => o.value === pre.section)) range.value = pre.section;
      form.append(field("Role", chips), field("Prompt", prompt), field("Where", range));
      let notes = null;
      if (caps.sheetsage2) {
        const row = el("label", "vb-check"); notes = el("input"); notes.type = "checkbox"; notes.checked = Boolean(pre.extractNotes);
        row.append(notes, el("span", "", "Extract notes too")); form.append(row);
      }
      return () => {
        const text = prompt.value.trim(); if (!text) { prompt.focus(); return null; }
        return { role, prompt: text, range: range.value, extractNotes: Boolean(notes?.checked) };
      };
    }, "Generate Layer");
    if (v) legoJob({ role: v.role, prompt: v.prompt, section: v.range, extractNotes: v.extractNotes });
  }

  // A Lego job from plain fields: a section, or start_sec (+ duration), or the full track.
  function legoJob({ role, prompt, section, start_sec, duration, extractNotes = false }) {
    const sp = section && section !== "full" ? findSection(ir, section) : null;
    if (section && section !== "full" && !sp) throw new Error(`No section "${section}"`);
    let start = sp ? secOf(sp.start) : Number.isFinite(+start_sec) && start_sec !== null && start_sec !== "" ? Math.max(0, +start_sec) : null;
    let end = sp ? secOf(sp.end) : start != null && +duration > 0 ? start + +duration : null;
    const meta = { role, prompt, start: start ?? 0, end, extractNotes: Boolean(extractNotes) };
    const body = { stem_role: role, prompt, bpm: Math.round(ir.bpm), wait_sec: 0 };
    if (/^[A-G][#b]? (major|minor)$/.test(ir.key)) body.key = ir.key;
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    if (start != null) { body.start_sec = +start.toFixed(3); if (end != null) body.duration = +(end - start).toFixed(3); }
    return enqueueLego(body, meta);
  }

  // Sequential Lego layering: when several AI audio layers are requested together (e.g. drums, then piano, then bass),
  // each one waits for the previous layer to mount & load so its backing bounce INCLUDES the prior layers and the whole
  // band locks to one groove. (The Studio GPU runs heavy jobs one at a time anyway, so total wall time is identical.)
  let legoChain = Promise.resolve();
  function enqueueLego(body, meta) {
    const qKey = `lego-q:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const branch = history.branch;
    const label = roleLabel(meta.role);
    const queued = jobs.size > 0 || [...pendingLanes.keys()].some((k) => k.startsWith("lego-q:"));
    pendingLanes.set(qKey, { name: `AI ${label}`, sub: queued ? "Waiting for previous layer..." : `Preparing ${label.toLowerCase()}...`, kind: "audio", branch });
    renderRuler(); renderLanes(); renderRenderStatus();

    const run = async () => {
      try {
        const p = pendingLanes.get(qKey);
        if (p) { p.sub = "Bouncing current mix..."; renderLanes(); }
        const job = await submitJob("lego", body, meta, { qKey });
        if (!job) return null;
        pendingLanes.delete(qKey);
        renderRuler(); renderLanes();
        await job._done;
        return job;
      } finally {
        pendingLanes.delete(qKey);
        renderRuler(); renderLanes();
      }
    };
    legoChain = legoChain.catch(() => {}).then(run);
    return Promise.resolve({ queued: true, role: meta.role });
  }

  async function openRepaintDialog(pre = {}) {
    const L = secOf(timelineBeats(ir));
    const v = await dialog("Repaint Section", (form) => {
      const range = rangeSelect(false);
      const start = el("input"), end = el("input");
      for (const x of [start, end]) { x.type = "number"; x.step = "0.1"; x.min = "0"; x.max = String(Math.floor(L * 10) / 10); }
      const fill = () => { const sp = sectionSpans(ir).find((x) => x.id === range.value); if (sp) { start.value = secOf(sp.start).toFixed(1); end.value = Math.min(L, secOf(sp.end)).toFixed(1); } };
      range.onchange = fill; fill();
      if (Number.isFinite(+pre.start_sec) && Number.isFinite(+pre.end_sec)) { start.value = (+pre.start_sec).toFixed(1); end.value = Math.min(L, +pre.end_sec).toFixed(1); }
      const times = el("div", "vb-times"); times.append(field("Start, s", start), field("End, s", end));
      const prompt = el("textarea"); prompt.rows = 3; prompt.placeholder = "Half-time breakdown, big toms, rising synth swell"; prompt.value = pre.prompt || "";
      const lyrics = el("textarea"); lyrics.rows = 2; lyrics.placeholder = "Optional"; lyrics.value = pre.lyrics || "";
      form.append(field("Section", range), times, field("Prompt", prompt), field("Lyrics", lyrics));
      return () => {
        const a = Number(start.value), b = Number(end.value), text = prompt.value.trim();
        if (!(a >= 0 && b > a + 0.5 && b <= L + 0.01)) { end.focus(); return null; }
        if (!text) { prompt.focus(); return null; }
        return { start: a, end: b, prompt: text, lyrics: lyrics.value.trim() };
      };
    }, "Repaint");
    if (v) repaintJob(v);
  }

  function repaintJob({ start, end, prompt, lyrics }) {
    const L = secOf(timelineBeats(ir));
    if (!(start >= 0 && end > start + 0.5 && end <= L + 0.01)) throw new Error(`Repaint needs 0 <= start < end <= ${L.toFixed(1)} s, at least 0.5 s long`);
    const body = { start_sec: start, end_sec: end, prompt, match_loudness: true, wait_sec: 0 };
    if (lyrics) body.lyrics = lyrics;
    return submitJob("repaint", body, { start, end, prompt });
  }

  // ACE-Step 1.5 Cover: a library track re-made in a new style, its melody kept as strongly as asked. A track this
  // project does not hold gets a branch of its own, so the cover never lands on an unrelated song.
  function coverJob({ sessionId, title = "", prompt, lyrics = "", strength = 0.72, bpm = null, key = null, duration = null }) {
    if (!caps.cover) throw new Error("Cover is not available on this engine");
    const text = String(prompt || "").trim(); if (!text) throw new Error("A cover needs a new style description");
    const s = Math.max(0.2, Math.min(1, Number.isFinite(+strength) && strength !== null && strength !== "" ? +strength : 0.72));
    const own = history.hasRender(sessionId) || ir.stemSet?.sessionId === sessionId || ir.layers.some((l) => l.sessionId === sessionId);
    if (ir.layers.length && !own) openBranch(`Cover of ${title || "Track"}`);
    const body = { session_id: sessionId, prompt: text, lyrics: String(lyrics || ""), strength: +s.toFixed(2), wait_sec: 0 };
    if (Number(bpm) > 0) body.bpm = Math.round(Number(bpm));
    if (key) body.key = String(key);
    if (Number(duration) > 0) body.duration = Math.round(Number(duration));
    return submitJob("cover", body, { prompt: text, title, bpm: body.bpm || null, strength: body.strength }, { source: { body: {}, kind: "cover" } });
  }

  function openBranch(title) {
    engine.stop(); engine.pos = 0; loopId = null;
    history.newBranch(title);
    ir = history.working; engine.setSong(ir); applyLoop(); render(); hooks.syncUrl();
  }

  async function submitJob(task, body, meta, { qKey = null, source = null } = {}) {
    let src = { kind: "none" };
    stemJob = { text: "Sending to the Studio..." }; renderRenderStatus();
    try {
      src = source || await ensureBackingSession();
      stemJob = { text: "Sending to the Studio..." }; renderRenderStatus();
      Object.assign(body, src.body);
      const r = await fetch(`/api/vibe/${task}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.id) throw new Error(data.error || `HTTP ${r.status}`);
      let resolveDone;
      const done = new Promise((res) => { resolveDone = res; });
      const job = { id: data.id, task, branch: history.branch, startedAt: Date.now(), status: data.status || "queued", meta: { ...meta, source: src.kind, sourceLayer: src.layerId || null }, _done: done, _resolve: resolveDone };
      if (qKey) pendingLanes.delete(qKey);
      jobs.set(job.id, job); saveJobs();
      renderRuler(); renderLanes(); renderRenderStatus();
      pollJob(job);
      return job;
    } catch (e) {
      hooks.toast(`${TASK_LABEL[task]} failed: ${e.message || e}`);
      return null;
    } finally { stemJob = null; renderRenderStatus(); }
  }

  async function pollJob(job) {
    for (;;) {
      if (!jobs.has(job.id)) { job._resolve?.(); return; }
      let data = null;
      try { const r = await fetch(`/api/vibe/jobs/${job.id}`); data = await r.json(); if (!r.ok && !data?.status) throw new Error(data?.error || `HTTP ${r.status}`); }
      catch (e) { data = { status: job.status }; }
      if (data.status === "ready") { jobs.delete(job.id); saveJobs(); try { await mountJob(job, data); } finally { job._resolve?.(); } return; }
      if (data.status === "error") { jobs.delete(job.id); saveJobs(); hooks.toast(`${TASK_LABEL[job.task] || "Job"} failed: ${data.error || "the engine stopped"}`); renderRuler(); renderLanes(); renderRenderStatus(); job._resolve?.(); return; }
      job.status = data.status || job.status;
      const pEl = lanes.querySelector(`.vb-lane[data-pending="job:${CSS.escape(job.id)}"] .vb-pending-text`);
      if (pEl) pEl.textContent = jobText(job);
      renderRenderStatus();
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // Suggested gain from the Studio when it has one, else bring the layer's RMS near -18 dB (never louder).
  function gainVolume(data) {
    const db = Number.isFinite(data.suggested_gain_db) ? data.suggested_gain_db : Number.isFinite(data.rms_db) ? Math.max(-12, Math.min(0, -18 - data.rms_db)) : -3;
    return +Math.max(0.05, Math.min(1, 0.85 * 10 ** (db / 20))).toFixed(2);
  }

  async function mountJob(job, data) {
    if (job.branch && job.branch !== history.branch && history.branches.includes(job.branch)) checkout(job.branch, null);
    const before = history.version;
    const next = structuredClone(ir);
    const audio = { sourceMode: "stem", stemUrl: data.audio_url, flacUrl: data.flac_url || "", jobId: data.id, duration: data.duration, peakDb: data.peak_db, rmsDb: data.rms_db, volume: gainVolume(data), promptPhrase: job.meta.prompt };
    const taken = new Set(next.layers.map((l) => l.id));
    const uid = (base) => { let id = base, n = 2; while (taken.has(id)) id = `${base}-${n++}`; return id; };
    let layer, message, note;
    if (job.task === "lego") {
      const label = roleLabel(job.meta.role);
      const o = Number.isFinite(data.offset_sec) ? data.offset_sec : job.meta.start || 0;
      layer = { ...audio, id: uid(`ai-${job.meta.role}`), name: `AI ${label}`, kind: "lego", offsetSec: o };
      message = `+ AI ${label} Layer`;
      note = `AI ${label} layer is in at ${fmt(o)}-${fmt(o + data.duration)}.`;
    } else if (job.task === "cover") {
      // The cover is a whole new mix: everything that sounded before is muted, one click away to compare.
      for (const l of next.layers) if (engine.audible(l)) l.muted = true;
      if (!ir.layers.length && job.meta.bpm) next.bpm = job.meta.bpm;
      layer = { ...audio, id: uid("cover"), name: `Cover${job.meta.title ? ` of ${job.meta.title}` : ""}`, kind: "cover", offsetSec: data.offset_sec || 0 };
      message = layer.name;
      note = ir.layers.length ? `${layer.name} is in. What played before is muted: unmute it to compare.` : `${layer.name} is in.`;
    } else {
      const { start, end } = job.meta;
      // The repaint is the new full mix: what it was made from stops sounding, so nothing doubles.
      for (const l of next.layers) {
        const src = job.meta.source;
        if ((src === "repaint" && l.id === job.meta.sourceLayer) || (src === "stems" && isStem(l) && l.kind === "stem") || (src === "render" && !isStem(l)) || (src === "mix" && engine.audible(l))) l.muted = true;
      }
      layer = { ...audio, id: uid("repaint"), name: `Repaint ${fmt(start)}-${fmt(end)}`, kind: "repaint", offsetSec: data.offset_sec || 0, region: { start, end } };
      message = `Repaint ${fmt(start)}-${fmt(end)}`;
    }
    next.layers.push(layer);
    if (!next.layers.some((l) => !isStem(l)) || next.mixSource === "draft") next.mixSource = "all";
    if (!ir.layers.length) {
      const bars = Math.max(1, Math.ceil(((layer.offsetSec + data.duration) * next.bpm) / 60 / meterBeats(next.meter)));
      next.sections = [{ id: "track", name: "Track", bars }];
    }
    const c = setWorking(next, { commit: message });
    if (job.task === "repaint") note = before ? `Repainted ${fmt(job.meta.start)}-${fmt(job.meta.end)}. ${before} is before, ${c.v} is after: click either to compare.` : `Repainted ${fmt(job.meta.start)}-${fmt(job.meta.end)}.`;
    hooks.note?.({ content: note, v: c?.v, badges: [{ kind: "add", text: layer.name }], summary: `added studio audio layer "${layer.id}" (${layer.kind})` });
    hooks.toast(job.task === "repaint" ? "Repaint ready" : `${layer.name} ready`);
    await loadStems([layer.stemUrl]);
    if (job.task === "lego" && job.meta.extractNotes && caps.sheetsage2) extractLayerNotes(layer.id).catch((e) => hooks.toast(String(e.message || e)));
  }

  // Demucs splits only library sessions, so the repaint goes back to the library first, then splits like any track.
  async function resplit(l) {
    if (stemJob) return;
    try {
      stemJob = { text: "Fetching the repaint..." }; renderRenderStatus();
      const blob = await (await fetch(l.flacUrl || `${l.stemUrl}?format=flac`)).blob();
      stemJob = { text: `Uploading the repaint · ${(blob.size / 1e6).toFixed(1)} MB` }; renderRenderStatus();
      const up = await api.upload(new File([blob], `${ir.title || "Vibe"} ${l.name}.flac`, { type: "audio/flac" }));
      stemJob = null;
      await openStems(up.id, { title: l.name, mute: [l.id] });
    } catch (e) {
      stemJob = null; hooks.toast(`Stems failed: ${e.message || e}`); renderRenderStatus();
    }
  }

  try { for (const j of JSON.parse(localStorage.getItem(JOBS_KEY) || "[]")) if (j?.id) { jobs.set(j.id, j); pollJob(j); } } catch {}

  // ---------- score / Piano Roll to editable Vibe layers
  // Imports any score model (from Piano Roll or a library track's ABC) as real editable note layers in Vibe.
  // Notes arrive in whole-note units and become quarter-note beats; voices keep their relative alignment and instruments.
  function mountScore(model, meta = {}) {
    const voices = scoreToLayerNotes(model);
    if (!voices.length) throw new Error("No notes found in this score");
    const meter = /^\d+\s*\/\s*\d+$/.test(String(model.meter || "")) ? String(model.meter).replace(/\s/g, "") : "4/4";
    const bpb = meterBeats(meter);
    const bpm = Math.max(40, Math.min(220, Math.round(Number(model.tempo) || 120)));
    const { tonic, acc, mode } = keyParts(model.key || "C major");
    const key = `${tonic}${acc} ${mode}`;
    let maxEnd = 0;
    const seenIds = new Set(meta.append ? ir.layers.map((l) => l.id) : []);
    const makeId = (raw, fallback) => {
      let id = String(raw || fallback).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || fallback;
      let n = 2;
      while (seenIds.has(id)) id = `${id.slice(0, 20)}-${n++}`;
      seenIds.add(id);
      return id;
    };
    const imported = voices.map(({ idx, name, notes }, pos) => {
      const cleanName = name || (voices.length === 1 ? "Melody" : `Voice ${pos + 1}`);
      const inst = meta.instruments?.[idx] || "piano";
      for (const n of notes) if (n.start + n.dur > maxEnd) maxEnd = n.start + n.dur;
      const role = pos === 0 || /vocal|melody|lead/i.test(cleanName) ? "melody" : "chords";
      const instPrompt = INSTRUMENT_MAP[inst]?.prompt || "acoustic grand piano";
      return {
        id: makeId(cleanName, pos === 0 ? "melody" : `voice-${pos + 1}`),
        name: cleanName.slice(0, 40),
        role,
        instrument: inst,
        locked: false,
        volume: 0.85,
        notes,
        promptPhrase: `${cleanName.toLowerCase()}, ${instPrompt}`,
      };
    });
    const bars = Math.max(4, Math.ceil(maxEnd / bpb - 1e-9));
    const sections = partSections(bars);
    const chords = [...new Set((model.chords || []).map((c) => c.symbol).filter(Boolean))].slice(0, 12);
    const dnaParts = [String(meta.caption || "").trim(), chords.length ? `chord progression: ${chords.join(" - ")}` : ""].filter(Boolean);
    const title = String(meta.title || "Imported Score").trim().slice(0, 60) || "Imported Score";

    engine.stop(); engine.pos = 0; loopId = null;
    let next;
    if (meta.append && ir.layers.length) {
      const mergedBars = Math.max(totalBeats(ir) / meterBeats(ir.meter), bars);
      next = normalize({
        ...ir,
        vibeDna: ir.vibeDna || dnaParts.join(", "),
        sections: mergedBars > totalBeats(ir) / meterBeats(ir.meter) ? sections : ir.sections,
        layers: [...ir.layers, ...imported],
      });
    } else {
      if (ir.layers.length) history.newBranch(title.slice(0, 28));
      const base = history.working;
      next = normalize({
        ...base,
        title,
        bpm,
        key,
        meter,
        vibeDna: dnaParts.join(", "),
        sections,
        layers: imported,
      });
    }
    ir = next; engine.setSong(ir); applyLoop();
    const c = setWorking(next, { commit: `Import ${title} notes` });
    render();
    const totalNotes = imported.reduce((sum, l) => sum + l.notes.length, 0);
    return { v: c?.v, title: ir.title, bpm: ir.bpm, key: ir.key, bars, layers: imported.length, notes: totalNotes };
  }

  // ---------- hum to melody (the recorder lives in the assistant panel; the melody lands here)
  // The hum becomes Layer 1 of a fresh project. A project that already has layers keeps them: the hum opens on a
  // branch of its own, so nothing on the current line is replaced.
  function mountHum(mel, meta) {
    engine.stop(); engine.pos = 0; loopId = null;
    if (ir.layers.length) history.newBranch(`Hum ${new Date().toTimeString().slice(0, 5)}`);
    const base = history.working;
    const next = normalize({
      ...base, title: base.title && ir.layers.length === 0 ? base.title : "Hummed Melody",
      bpm: mel.bpm, key: mel.key, meter: mel.meter,
      sections: [{ id: "melody", name: "Melody", bars: mel.bars }],
      layers: [{ id: "hum", name: "Hummed Melody", role: "melody", instrument: "piano", locked: true, volume: 0.9, notes: mel.notes, promptPhrase: "hummed lead melody, acoustic grand piano" }],
    });
    ir = next; engine.setSong(ir); applyLoop();
    const c = setWorking(next, { commit: "Hummed Melody" });
    render();
    return { v: c?.v, key: ir.key, bpm: ir.bpm, notes: mel.notes.length, bars: mel.bars };
  }

  // ---------- assistant API: what the Vibe holds right now, patches, and layer edits by name
  const catalog = () => ({
    instruments: INSTRUMENTS.map((i) => ({ id: i.id, label: i.label, category: i.category })),
    drumKits: DRUM_KITS.map((k) => ({ id: k.id, label: k.label })),
    drums: DRUM_VOICES,
  });

  function context() {
    const spb = 60 / ir.bpm, r = renderOf();
    return {
      title: ir.title, bpm: ir.bpm, key: ir.key, meter: ir.meter, lyrics: ir.lyrics.trim() ? `${ir.lyrics.trim().length} chars` : "none",
      branch: history.branchLabel(history.branch), version: history.version,
      versions: history.log().slice(-12).map((c) => `${c.v}: ${c.message}`),
      sections: sectionSpans(ir).map((x) => ({ id: x.id, name: x.name, startSec: +(x.start * spb).toFixed(1), endSec: +(x.end * spb).toFixed(1) })),
      lengthSec: +(timelineBeats(ir) * spb).toFixed(1),
      layers: ir.layers.map((l) => ({
        id: l.id, name: l.name, kind: isStem(l) ? l.kind : isDrums(l) ? "drums" : "draft",
        ...(isStem(l) ? { offsetSec: l.offsetSec, durationSec: l.duration } : isDrums(l) ? { drumKit: l.drumKit, hits: l.drumHits.length } : { role: l.role, instrument: l.instrument, notes: l.notes.length }),
        locked: l.locked, muted: l.muted, solo: l.solo, volume: l.volume,
      })),
      mixSource: ir.mixSource, loopSection: loopId, playing: engine.playing,
      studioRender: r ? { id: r.id, status: r.status } : null,
      studioStems: ir.stemSet ? { sessionId: ir.stemSet.sessionId, notLoaded: ir.stemSet.stems.filter((st) => !ir.layers.some((l) => l.stemUrl === st.url)).map((st) => st.name) } : null,
      jobsRunning: [...jobs.values()].map((j) => ({ task: j.task, status: j.status })),
    };
  }

  function applyAssistantPatch(data) {
    const res = applyPatch(ir, data);
    let c = null;
    if (res.applied.length) c = setWorking(res.ir, { commit: res.message });
    return { badges: res.badges, summary: patchSummary(res), v: c?.v, skipped: res.skipped, errors: res.errors };
  }

  // A layer by id, then by name, then by a name that contains the words ("drums" finds the Drums stem).
  function findLayer(ref) {
    const q = String(ref || "").trim().toLowerCase();
    if (!q) return null;
    return ir.layers.find((l) => l.id.toLowerCase() === q) || ir.layers.find((l) => l.name.toLowerCase() === q)
      || ir.layers.find((l) => (l.stemName || "").toLowerCase() === q)
      || ir.layers.find((l) => l.name.toLowerCase().includes(q) || l.id.toLowerCase().includes(q));
  }

  function setLayer(ref, p = {}) {
    const l = findLayer(ref);
    if (!l) throw new Error(`No layer "${ref}" in this project`);
    if (p.remove) { const next = structuredClone(ir); next.layers = next.layers.filter((x) => x.id !== l.id); setWorking(next, { commit: `Remove ${l.name}` }); return `Removed ${l.name}`; }
    const done = [];
    const next = structuredClone(ir), x = next.layers.find((y) => y.id === l.id);
    let commit = null;
    if (p.instrument != null && !isStem(l)) {
      if (isDrums(l)) { if (!DRUM_KIT_MAP[p.instrument]) throw new Error(`Unknown drum kit "${p.instrument}"`); x.drumKit = p.instrument; done.push(`${l.name} on ${DRUM_KIT_MAP[p.instrument].label}`); }
      else { if (!INSTRUMENT_MAP[p.instrument]) throw new Error(`Unknown instrument "${p.instrument}"`); x.instrument = p.instrument; done.push(`${l.name} on ${INSTRUMENT_MAP[p.instrument].label}`); }
      commit = done[0];
    }
    for (const [k, on, off] of [["muted", "Muted", "Unmuted"], ["solo", "Soloed", "Unsoloed"], ["locked", "Locked", "Unlocked"]]) {
      if (typeof p[k] === "boolean") { x[k] = p[k]; done.push(`${p[k] ? on : off} ${l.name}`); }
    }
    if (Number.isFinite(+p.volume) && p.volume !== null && p.volume !== "") { x.volume = Math.max(0, Math.min(1, +p.volume)); done.push(`${l.name} volume ${Math.round(x.volume * 100)}%`); }
    if (!done.length) throw new Error("Nothing to change on that layer");
    setWorking(next, { commit });
    return done.join(", ");
  }

  // ---------- wire static controls
  $("vb-play").onclick = () => { engine.toggle(); renderTransport(); };
  $("vb-bpm").onchange = () => {
    const v = Number($("vb-bpm").value);
    if (!(v >= 40 && v <= 220)) { $("vb-bpm").value = String(ir.bpm); return; }
    setWorking({ ...ir, bpm: v }, { commit: `Tempo ${v} BPM` });
  };
  const keySel = $("vb-key");
  for (const k of KEY_NAMES) keySel.append(new Option(k.label, k.value));
  keySel.onchange = () => setWorking({ ...ir, key: keySel.value.replace("♯", "#").replace("♭", "b") }, { commit: `Key ${keySel.value}` });
  $("vb-ver").onclick = openVersionMenu;
  async function refreshCaps(force = false) {
    if (caps.stems && !force) return caps;
    const c = await stemCapabilities(force);
    caps = c || { stems: false };
    renderRenderStatus(); renderLanes();
    hooks.onCapabilities?.(caps);
    return caps;
  }
  refreshCaps();
  new ResizeObserver(() => { drawClips(); drawPlayhead(engine.pos); }).observe(lanes);

  // Resume following renders still in flight from an earlier visit.
  for (const c of Object.values(history.s.commits)) for (const r of c.renders || []) {
    if (!["complete", "failed", "stopped"].includes(r.status)) setTimeout(() => followRender(r.id), 0);
  }

  render(); ensureLoaded();

  return {
    // Piano Roll edits land in the working song as they happen; one commit when the roll closes or moves on.
    commitRollEdits() {
      if (!pendingRollEdit) return null;
      const name = pendingRollEdit; pendingRollEdit = null;
      return setWorking(ir, { commit: `Edit ${name} in Piano Roll` });
    },
    toggle() { engine.toggle(); renderTransport(); },
    redraw() { drawClips(); drawPlayhead(engine.pos); },
    drawNotes,
    urlParams() { return { branch: history.branch, v: history.version }; },
    applyUrl({ branch, v }) {
      if (!branch && !v) return;
      if (branch === history.branch && (!v || v === history.version)) return;
      checkout(branch || history.branch, v || null);
    },
    // Notes edited in the Piano Roll (whole-note units) flow back into the layer; one commit when Vibe opens again.
    syncLayerInstrument(layerId, instrumentId) {
      const layer = ir.layers.find((l) => l.id === layerId);
      if (!layer || isStem(layer) || isDrums(layer) || !INSTRUMENT_MAP[instrumentId] || layer.instrument === instrumentId) return;
      layer.instrument = instrumentId;
      pendingRollEdit = layer.name;
      setWorking(ir, { quiet: true }); renderLanes();
    },
    syncLayerNotes(layerId, wholeNotes) {
      const layer = ir.layers.find((l) => l.id === layerId); if (!layer) return;
      const old = new Map(layer.notes.map((n) => [`${n.pitch}@${n.start.toFixed(4)}`, n.vel]));
      layer.notes = wholeNotes.map((n) => { const start = n.start * 4; return { pitch: n.pitch, start, dur: n.dur * 4, vel: old.get(`${n.pitch}@${start.toFixed(4)}`) ?? 96 }; });
      pendingRollEdit = layer.name;
      setWorking(ir, { quiet: true }); drawClips();
    },
    // From the library: a track already in this project splits here; any other opens on a branch of its own.
    openTrack(sessionId, meta) {
      if (ir.layers.length && !history.hasRender(sessionId) && ir.stemSet?.sessionId !== sessionId) openBranch(meta.title || "Track");
      return openStems(sessionId, { studioOnly: true, ...meta });
    },
    get lastExport() { return lastExport; },
    get history() { return history; },
    mountHum,
    mountScore,
    findLayer: (ref) => { const l = findLayer(ref); return l ? structuredClone(l) : null; },
    get ir() { return ir; },
    get caps() { return caps; },
    refreshCaps,
    catalog,
    context,
    applyPatch: applyAssistantPatch,
    // Actions the assistant runs; each returns a short past-tense label for the chat, or throws.
    act: {
      setBpm(bpm) { const v = Math.round(Number(bpm)); if (!(v >= 40 && v <= 220)) throw new Error("BPM must be 40 to 220"); setWorking({ ...ir, bpm: v }, { commit: `Tempo ${v} BPM` }); return `Tempo ${v} BPM`; },
      setKey(key) {
        const { tonic, acc, mode } = keyParts(key);
        const k = `${tonic}${acc} ${mode === "minor" ? "minor" : "major"}`;
        setWorking({ ...ir, key: k }, { commit: `Key ${k}` }); return `Key ${k}`;
      },
      setLayer(ref, props) { return setLayer(ref, props); },
      play() { engine.play(); renderTransport(); return "Playing"; },
      stop() { engine.stop(); renderTransport(); return "Stopped"; },
      async exportMaster() { await exportMaster(); return lastExport ? `Exported ${lastExport.name}` : "Export"; },
      fork() { return `Forked to ${forkBranch().replace("fork-", "Fork ")}`; },
      newBranch(title) { startCanvas(title); return "Started clean canvas"; },
      composeScoreLayer: (p) => composeScoreLayer(p),
      renderToStems: (p) => renderToStems(p),
      jamToStems: (p) => jamToStems(p),
      checkout(v) { if (!history.commitOf(v)) throw new Error(`No version ${v}`); const c = history.commitOf(v); checkout(c.branch in history.s.branches ? c.branch : history.branch, v); return `Opened ${v}`; },
      async render() { if (isStandalone(caps)) throw new Error("Connect a local audio engine to render"); if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) throw new Error("Nothing to render yet"); return caps.stems ? renderToStems() : (await renderTrack(), "Render started"); },
      // run: true starts the Studio job at once when the fields are complete; otherwise the form opens filled in.
      async addAudioLayer(p) {
        if (!caps.lego) throw new Error("Lego is not available");
        if (!ir.layers.length) throw new Error("Add something to Vibe first: the layer is generated over the current mix");
        const ready = (caps.lego_roles || []).includes(p.role) && String(p.prompt || "").trim();
        if (p.run === true && ready) {
          if (!(await legoJob({ role: p.role, prompt: String(p.prompt).trim(), section: p.section, start_sec: p.start_sec, duration: p.duration, extractNotes: p.extractNotes === true }))) throw new Error("The Studio did not take the job");
          return `Generating ${roleLabel(p.role).toLowerCase()} layer`;
        }
        openLegoDialog(p); return `Opened + Layer for ${p.role || "a layer"}`;
      },
      async extractLayerNotes(ref) { return (await extractLayerNotes(ref, { quiet: true })).label; },
      async repaint(p) {
        if (!caps.repaint) throw new Error("Repaint is not available");
        if (audioSource().kind === "bounce") throw new Error("Needs studio audio in Vibe first");
        const a = +p.start_sec, b = +p.end_sec, text = String(p.prompt || "").trim();
        if (p.run === true && Number.isFinite(a) && Number.isFinite(b) && text) {
          if (!(await repaintJob({ start: a, end: b, prompt: text, lyrics: String(p.lyrics || "").trim() }))) throw new Error("The Studio did not take the job");
          return `Repainting ${fmt(a)}-${fmt(b)}`;
        }
        openRepaintDialog(p); return "Opened Repaint";
      },
      async cover(p) {
        if (!(await coverJob(p))) throw new Error("The Studio did not take the cover");
        return `Making a cover${p.title ? ` of ${p.title}` : ""}`;
      },
      exportMidi: () => `Exported ${exportMidi()}`,
      exportAbc: () => `Exported ${exportAbc()}`,
      loopSection(ref, play = false) {
        const off = ref == null || /^(|off|none|null)$/i.test(String(ref).trim());
        const s = off ? null : findSection(ir, ref);
        if (!off && !s) throw new Error(`No section "${ref}"`);
        loopId = s ? s.id : null; applyLoop();
        if (s && play) { engine.seek(s.start); if (!engine.playing) engine.play(); }
        renderRuler(); renderTransport();
        return s ? `Looping ${s.name}${play ? ", playing" : ""}` : "Loop off";
      },
      seek({ bar, beat, seconds } = {}) {
        const bpb = meterBeats(ir.meter);
        let at;
        if (Number.isFinite(+seconds) && seconds !== null && seconds !== "") at = (+seconds * ir.bpm) / 60;
        else if (Number.isFinite(+bar) && bar !== null && bar !== "") at = (Math.max(1, +bar) - 1) * bpb + (Number.isFinite(+beat) ? +beat : 0);
        else if (Number.isFinite(+beat) && beat !== null && beat !== "") at = +beat;
        else throw new Error("Give bar, beat or seconds");
        at = Math.max(0, Math.min(timelineBeats(ir), at));
        engine.seek(at); drawPlayhead(at);
        return `At bar ${Math.floor(at / bpb) + 1}.${Math.floor(at % bpb) + 1}`;
      },
      undo() {
        const c = history.commitOf(history.version);
        if (!c?.parent || !history.commitOf(c.parent)) throw new Error("Nothing to undo");
        checkout(history.branch, c.parent);
        return `Back to ${c.parent}`;
      },
      setMixSource(source) {
        if (!["all", "draft", "stem"].includes(source)) throw new Error("source must be all, draft or stem");
        if (!(ir.layers.some(isStem) && ir.layers.some((l) => !isStem(l)))) throw new Error("Needs both note layers and studio audio");
        setWorking({ ...ir, mixSource: source }, { quiet: true }); render();
        return source === "all" ? "Playing everything" : source === "draft" ? "Playing the draft only" : "Playing studio audio only";
      },
      async addStem(name) {
        const st = ir.stemSet?.stems.find((x) => x.name.toLowerCase() === String(name || "").trim().toLowerCase());
        if (!st) throw new Error(ir.stemSet ? `No ${name} stem; there are ${ir.stemSet.stems.map((x) => x.name).join(", ")}` : "No split stems in this project");
        if (ir.layers.some((l) => isStem(l) && l.stemUrl === st.url)) throw new Error(`${titleCase(st.name)} is already on the timeline`);
        await mountStems(ir.stemSet, [st.name], `Add ${titleCase(st.name)} stem`);
        return `Added ${titleCase(st.name)} stem`;
      },
    },
  };
}

export { createSong };
