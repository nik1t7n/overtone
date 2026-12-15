// Interactive FL-Studio-style piano roll with 2D internal scrolling, sticky keyboard and ruler.
// Sound comes from sound.js; the toolbar lives in the page.
import { GRID, coverNotes, modelLength } from "./abc.js";
import { sound } from "./sound.js";
import { isInScale, snapToScale } from "./theory.js";

const KEYS_W = 72;          // sticky keyboard strip, px
const RULER_H = 26;         // sticky bar ruler, px
const BASE_PX = 210;        // px per whole note at zoom 1 (comfortable DAW spacing)
const ROW_H = 22;           // fixed clickable semitone height, px
const MIN_BARS = 16;        // minimum scrollable workspace bars
const BLACK = new Set([1, 3, 6, 8, 10]);
const VOICE_VARS = ["--ink", "--voice-2", "--voice-3", "--voice-4"];
const SCALE_LOCK_KEY = "studio.roll.scaleLock";

// Standard DAW computer-keyboard mapping: one octave+ from A, black keys on the row above.
const QWERTY = { KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14 };
const QWERTY_LABEL = Object.fromEntries(Object.entries(QWERTY).map(([code, semi]) => [semi, code.replace("Key", "")]));

const snap = (t, step = GRID) => Math.round(t / step) * step;
const snapDown = (t, step = GRID) => Math.floor(t / step + 1e-9) * step;
const clone = (m) => JSON.parse(JSON.stringify(m));
export const noteName = (p) => ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"][p % 12] + (Math.floor(p / 12) - 1);

export class PianoRoll {
  constructor(host, { onChange = () => {}, onPlayState = () => {}, onPosition = () => {}, onVoices = () => {}, onCursor = () => {}, onOctave = () => {}, onView = () => {} } = {}) {
    Object.assign(this, { onChange, onPlayState, onPosition, onVoices, onCursor, onOctave, onView });
    this.wrap = document.createElement("div"); this.wrap.className = "roll-wrap";
    this.scroller = document.createElement("div"); this.scroller.className = "roll-scroll";
    this.canvas = document.createElement("canvas"); this.canvas.className = "roll-canvas"; this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", "Piano Roll");
    this.spacer = document.createElement("div"); this.spacer.className = "roll-spacer";
    this.scroller.append(this.canvas, this.spacer);
    this.wrap.append(this.scroller);
    host.append(this.wrap);

    this.model = null; this.selected = null; this.activeVoice = 0; this.position = 0; this.zoom = 1;
    this.voiceInstruments = {};
    this.history = []; this.playing = false; this.lastDur = 0.25; this.releases = [];
    this.lit = new Map(); this.held = new Map(); this.heldPitch = new Map();
    this.pointerKey = null; // { pitch, release } while holding/glissando on left keys
    this.octave = 0; this.hover = null; this.drag = null; this.needsCenter = true;
    this.followPlayhead = true; this.programmaticScroll = false; this.lastScrollLeft = 0;
    // Scale Lock: out-of-key rows dim and every placed or typed pitch snaps into the song's key.
    this.scaleLock = (() => { try { return localStorage.getItem(SCALE_LOCK_KEY) !== "0"; } catch { return true; } })();
    this.scaleKey = null;

    this.scroller.addEventListener("scroll", () => {
      const curLeft = this.scroller.scrollLeft;
      if (!this.programmaticScroll && Math.abs(curLeft - this.lastScrollLeft) > 1) {
        this.followPlayhead = false;
      }
      this.lastScrollLeft = curLeft;
      this.draw();
      this.onView();
    }, { passive: true });
    this.scroller.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.resize = new ResizeObserver(() => this.layout()); this.resize.observe(this.scroller);
    this.bindPointer();
    window.addEventListener("blur", () => { this.releaseHeld(); this.releasePointerKey(); });
  }

  get px() { return BASE_PX * this.zoom; }

  // The key pitches lock to, or null when Scale Lock is off (the song's key, else the score's ABC key).
  get lockKey() { return this.scaleLock ? this.scaleKey || this.model?.key || null : null; }
  fitPitch(p) { const k = this.lockKey; return k ? snapToScale(p, k) : p; }
  setScaleLock(on) {
    this.scaleLock = Boolean(on);
    try { localStorage.setItem(SCALE_LOCK_KEY, this.scaleLock ? "1" : "0"); } catch {}
    this.draw();
  }
  setScaleKey(key) { this.scaleKey = key || null; this.draw(); }

  // Snap to 1/16 when zoomed comfortably, 1/8 when zoomed far out so clicks stay accurate.
  get snapGrid() { return this.px * GRID >= 10 ? GRID : GRID * 2; }

  // Virtual bar count: real model bars + comfortable scrollable workspace.
  displayBars() {
    if (!this.model) return Array(MIN_BARS).fill(1);
    const bars = [...this.model.bars];
    const barLen = bars.at(-1) || 1;
    const target = Math.max(MIN_BARS, bars.length + 4);
    while (bars.length < target) bars.push(barLen);
    return bars;
  }

  displayLength() { return this.displayBars().reduce((a, b) => a + b, 0); }

  setModel(model, { keepRange = false } = {}) {
    this.stop();
    this.model = model; this.selected = null;
    if (!keepRange) {
      const counts = model.voices.map((v) => v.notes.length);
      this.activeVoice = counts.indexOf(Math.max(...counts));
      this.range = null; this.position = 0; this.scroller.scrollLeft = 0;
      this.needsCenter = true;
    }
    if (this.activeVoice >= model.voices.length) this.activeVoice = 0;
    this.onVoices(model.voices, this.activeVoice);
    this.layout(); this.emitPosition();
  }

  setVoice(i) { this.activeVoice = i; this.onVoices(this.model.voices, i); this.draw(); this.onView(); }

  instrumentForVoice(vi = this.activeVoice) {
    return this.voiceInstruments[vi] || sound.settings.instrument;
  }

  setVoiceInstrument(instrumentId, vi = this.activeVoice) {
    this.voiceInstruments[vi] = instrumentId;
    sound.set("instrument", instrumentId);
    this.onView();
  }

  usedInstruments() {
    if (!this.model) return [sound.settings.instrument];
    const out = [];
    this.model.voices.forEach((v, i) => {
      if (v.notes.length || i === this.activeVoice) {
        const id = this.instrumentForVoice(i);
        if (!out.includes(id)) out.push(id);
      }
    });
    return out.length ? out : [sound.settings.instrument];
  }

  setZoom(z, anchorX = null) {
    const w = this.scroller.clientWidth;
    const pivot = anchorX == null ? w / 2 : anchorX;
    const centerTime = (this.scroller.scrollLeft + pivot - KEYS_W) / this.px;
    this.zoom = Math.max(0.4, Math.min(3.5, z));
    this.layout();
    this.scroller.scrollLeft = Math.max(0, centerTime * this.px - pivot + KEYS_W);
    this.draw();
    this.onView();
  }

  getViewState() {
    return {
      zoom: this.zoom,
      octave: this.octave,
      activeVoice: this.activeVoice,
      scrollLeft: Math.round(this.scroller.scrollLeft),
      scrollTop: Math.round(this.scroller.scrollTop),
      position: this.position,
      lastDur: this.lastDur,
      voiceInstruments: { ...this.voiceInstruments },
    };
  }

  restoreViewState(view) {
    if (!view || !this.model) return;
    if (view.voiceInstruments && typeof view.voiceInstruments === "object") {
      this.voiceInstruments = { ...view.voiceInstruments };
    }
    if (Number.isFinite(view.zoom)) this.zoom = Math.max(0.4, Math.min(3.5, view.zoom));
    if (Number.isFinite(view.octave)) { this.octave = Math.max(-2, Math.min(2, view.octave)); this.onOctave(this.octave); }
    if (Number.isFinite(view.activeVoice) && view.activeVoice >= 0 && view.activeVoice < this.model.voices.length) {
      this.activeVoice = view.activeVoice;
      this.onVoices(this.model.voices, this.activeVoice);
    }
    if (Number.isFinite(view.lastDur) && view.lastDur >= GRID) this.lastDur = view.lastDur;
    if (Number.isFinite(view.position) && view.position >= 0) { this.position = view.position; this.emitPosition(); }
    this.pendingScroll = {
      left: Number.isFinite(view.scrollLeft) ? Math.max(0, view.scrollLeft) : null,
      top: Number.isFinite(view.scrollTop) ? Math.max(0, view.scrollTop) : null,
    };
    if (this.pendingScroll.top != null) this.needsCenter = false;
    this.layout();
  }

  onWheel(e) {
    if (!this.model) return;
    // Pinch-to-zoom on macOS trackpad or Ctrl/Cmd + wheel zooms horizontally around the cursor.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const box = this.canvas.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.004);
      this.setZoom(this.zoom * factor, e.clientX - box.left);
      return;
    }
    // Shift + vertical mouse wheel pans horizontally like FL Studio.
    if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      this.scroller.scrollLeft += e.deltaY;
    }
  }

  pitchRange() {
    if (this.range) return this.range;
    const pitches = this.model.voices.flatMap((v) => v.notes.map((n) => n.pitch));
    const minNote = pitches.length ? Math.min(...pitches) - 4 : 36;
    const maxNote = pitches.length ? Math.max(...pitches) + 4 : 96;
    // Always keep at least 5 full playable octaves (C2..C7), expanding if a track reaches further.
    this.range = { lo: Math.max(21, Math.min(36, minNote)), hi: Math.min(108, Math.max(96, maxNote)) };
    return this.range;
  }

  expandRange(pitch) {
    const r = this.pitchRange();
    let changed = false;
    if (pitch < r.lo + 1 && r.lo > 21) { r.lo = Math.max(21, pitch - 3); changed = true; }
    if (pitch > r.hi - 1 && r.hi < 108) { r.hi = Math.min(108, pitch + 3); changed = true; }
    if (changed) this.layout();
  }

  centerVertically() {
    const h = this.scroller.clientHeight;
    if (!h || !this.model) return;
    const r = this.pitchRange();
    const activeNotes = this.model.voices[this.activeVoice]?.notes || [];
    const allNotes = activeNotes.length ? activeNotes : this.model.voices.flatMap((v) => v.notes);
    let targetPitch = 66; // F#4: puts C4..C5 right in the middle of the viewport
    if (allNotes.length) {
      const sorted = allNotes.map((n) => n.pitch).sort((a, b) => a - b);
      targetPitch = sorted[Math.floor(sorted.length / 2)];
    }
    const rows = r.hi - r.lo + 1;
    const totalH = RULER_H + rows * ROW_H;
    const y = (r.hi - targetPitch + 0.5) * ROW_H - (h - RULER_H) / 2;
    this.scroller.scrollTop = Math.max(0, Math.min(Math.max(0, totalH - h), y));
  }

  layout() {
    if (!this.model) return;
    const w = this.scroller.clientWidth, h = this.scroller.clientHeight;
    if (!w || !h) return;
    const { lo, hi } = this.pitchRange();
    const rows = hi - lo + 1;
    const totalW = Math.max(w, Math.round(KEYS_W + this.displayLength() * this.px + 80));
    const totalH = Math.max(h, Math.round(RULER_H + rows * ROW_H));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.spacer.style.width = `${totalW}px`;
    this.spacer.style.height = `${totalH}px`;
    this.spacer.style.marginTop = `-${h}px`;
    if (this.pendingScroll) {
      const ps = this.pendingScroll;
      this.pendingScroll = null;
      this.programmaticScroll = true;
      if (ps.left != null) this.scroller.scrollLeft = Math.min(Math.max(0, totalW - w), ps.left);
      if (ps.top != null) this.scroller.scrollTop = Math.min(Math.max(0, totalH - h), ps.top);
      this.lastScrollLeft = this.scroller.scrollLeft;
      requestAnimationFrame(() => { this.programmaticScroll = false; });
    } else if (this.needsCenter) {
      this.needsCenter = false;
      this.centerVertically();
    }
    this.draw();
  }

  colors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name) => cs.getPropertyValue(name).trim();
    return {
      surface: v("--surface"), paper: v("--paper"), fill: v("--fill"), line: v("--line"), soft: v("--line-soft"),
      ink: v("--ink"), text2: v("--text2"), text3: v("--text3"), voices: VOICE_VARS.map(v),
      amber: v("--amber"), amberSoft: v("--amber-soft"), onNote: v("--on-note"),
      keyWhite: v("--key-white"), keyWhiteHover: v("--key-white-hover") || "#E6EAEF", keyBlackHover: v("--key-black-hover"),
      barAlt: v("--bar-alt") || "rgba(24,34,44,0.025)",
    };
  }

  geometry() {
    const { lo, hi } = this.pitchRange();
    return { lo, hi, rows: hi - lo + 1, rowH: ROW_H, scrollX: this.scroller.scrollLeft, scrollY: this.scroller.scrollTop };
  }

  xOf(t, g) { return KEYS_W + t * this.px - g.scrollX; }
  yOf(p, g) { return RULER_H + (g.hi - p) * g.rowH - g.scrollY; }

  // Pitches sounding now: notes under the playhead, held keys, pointer key and recent clicks.
  sounding() {
    const now = performance.now(), set = new Set();
    for (const [p, until] of this.lit) if (until > now) set.add(p); else this.lit.delete(p);
    for (const p of this.heldPitch.values()) set.add(p);
    if (this.pointerKey) set.add(this.pointerKey.pitch);
    if (this.playing) for (const v of this.model.voices) for (const n of v.notes)
      if (n.start <= this.position && n.start + n.dur > this.position) set.add(n.pitch);
    return set;
  }

  flash(pitch, ms = 260) { this.lit.set(pitch, performance.now() + ms); this.draw(); setTimeout(() => this.draw(), ms + 20); }

  draw() {
    const c = this.canvas, dpr = devicePixelRatio || 1;
    const w = this.scroller.clientWidth, h = this.scroller.clientHeight;
    if (!w || !h || !this.model) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0);
    const col = this.colors(), g = this.geometry(), on = this.sounding();
    const hv = this.hover, hoverNote = hv?.note;
    const bars = this.displayBars();
    const t0 = (g.scrollX - 60) / this.px, t1 = (g.scrollX + w) / this.px;
    const pMin = Math.max(g.lo, g.hi - Math.ceil((h - RULER_H + g.scrollY) / g.rowH) - 1);
    const pMax = Math.min(g.hi, g.hi - Math.floor(g.scrollY / g.rowH) + 1);

    x.fillStyle = col.surface; x.fillRect(0, 0, w, h);

    // 1. Scrollable grid & notes clipped strictly inside (KEYS_W..w, RULER_H..h).
    x.save();
    x.beginPath(); x.rect(KEYS_W, RULER_H, w - KEYS_W, h - RULER_H); x.clip();

    // Alternating subtle bar shading for instant bar-boundary recognition.
    let bt = 0;
    bars.forEach((len, i) => {
      if (i % 2 === 1 && bt + len >= t0 && bt <= t1) {
        const bx = this.xOf(bt, g);
        x.fillStyle = col.barAlt;
        x.fillRect(bx, RULER_H, len * this.px, h - RULER_H);
      }
      bt += len;
    });

    // Pitch rows: black-key tint, hovered row, sounding row, and subtle horizontal lane lines.
    x.lineWidth = 1;
    const lock = this.lockKey;
    const outOfKey = lock ? new Set([...Array(12).keys()].filter((pc) => !isInScale(pc, lock))) : null;
    for (let p = pMin; p <= pMax; p++) {
      const y = this.yOf(p, g);
      if (outOfKey ? outOfKey.has(p % 12) : BLACK.has(p % 12)) { x.fillStyle = col.paper; x.fillRect(KEYS_W, y, w - KEYS_W, g.rowH); }
      if (outOfKey?.has(p % 12)) { x.fillStyle = col.fill; x.globalAlpha = 0.7; x.fillRect(KEYS_W, y, w - KEYS_W, g.rowH); x.globalAlpha = 1; }
      if (on.has(p)) { x.fillStyle = col.amberSoft; x.fillRect(KEYS_W, y, w - KEYS_W, g.rowH); }
      else if (hv && hv.pitch === p) { x.fillStyle = col.fill; x.fillRect(KEYS_W, y, w - KEYS_W, g.rowH); }
      const ly = Math.round(y + g.rowH) + 0.5;
      x.strokeStyle = p % 12 === 0 ? col.line : col.soft;
      x.globalAlpha = p % 12 === 0 ? 0.95 : 0.65;
      x.beginPath(); x.moveTo(KEYS_W, ly); x.lineTo(w, ly); x.stroke();
      x.globalAlpha = 1;
    }

    // Hovered beat column.
    if (hv && hv.time >= 0 && !hoverNote) {
      const bx = this.xOf(Math.floor(hv.time / 0.25 + 1e-9) * 0.25, g);
      x.fillStyle = col.fill; x.globalAlpha = 0.45; x.fillRect(bx, RULER_H, 0.25 * this.px, h - RULER_H); x.globalAlpha = 1;
    }

    // Vertical grid lines (16ths, beats, bars).
    const sixteenth = this.px * GRID >= 10;
    let t = 0;
    bars.forEach((len) => {
      if (t + len >= t0 && t <= t1) {
        if (sixteenth) {
          x.strokeStyle = col.soft; x.globalAlpha = 0.55; x.beginPath();
          for (let b = GRID; b < len - 1e-9; b += GRID) {
            if (Math.abs(b / 0.25 - Math.round(b / 0.25)) < 1e-6) continue;
            const bx = Math.round(this.xOf(t + b, g)) + 0.5;
            x.moveTo(bx, RULER_H); x.lineTo(bx, h);
          }
          x.stroke(); x.globalAlpha = 1;
        }
        x.strokeStyle = col.soft; x.beginPath();
        for (let b = 0.25; b < len - 1e-9; b += 0.25) {
          const bx = Math.round(this.xOf(t + b, g)) + 0.5;
          x.moveTo(bx, RULER_H); x.lineTo(bx, h);
        }
        x.stroke();
        const bx = Math.round(this.xOf(t, g)) + 0.5;
        x.strokeStyle = col.text3; x.globalAlpha = 0.55; x.beginPath(); x.moveTo(bx, RULER_H); x.lineTo(bx, h); x.stroke(); x.globalAlpha = 1;
      }
      t += len;
    });

    // Notes: background voices behind, active voice in front.
    const order = this.model.voices.map((_, i) => i).sort((a, b) => (a === this.activeVoice) - (b === this.activeVoice));
    x.font = "600 10.5px Onest, system-ui"; x.textBaseline = "middle";
    for (const vi of order) {
      const color = col.voices[vi % col.voices.length];
      for (const n of this.model.voices[vi].notes) {
        if (n.start > t1 || n.start + n.dur < t0 || n.pitch < pMin || n.pitch > pMax) continue;
        const nx = this.xOf(n.start, g) + 0.5, ny = this.yOf(n.pitch, g) + 1.5;
        const nw = Math.max(5, n.dur * this.px - 2), nh = Math.max(4, g.rowH - 3);
        const playing = this.playing && n.start <= this.position && n.start + n.dur > this.position;
        const active = vi === this.activeVoice;
        x.globalAlpha = active ? 1 : 0.32;
        x.fillStyle = playing ? col.amber : color;
        roundRect(x, nx, ny, nw, nh, 3); x.fill();
        if (active && nw > 26) {
          x.fillStyle = playing ? "#18222C" : col.onNote;
          x.save(); x.beginPath(); x.rect(nx, ny, nw - 7, nh); x.clip();
          x.fillText(noteName(n.pitch), nx + 6, ny + nh / 2 + 0.5); x.restore();
        }
        if (n === hoverNote || n === this.selected) {
          x.globalAlpha = 0.75; x.fillStyle = playing ? "#18222C" : col.onNote;
          x.fillRect(nx + nw - 4.5, ny + 3, 2, Math.max(2, nh - 6)); x.globalAlpha = 1;
        }
        if (n === this.selected) {
          x.globalAlpha = 1; x.strokeStyle = col.amber; x.lineWidth = 2;
          roundRect(x, nx - 1, ny - 1, nw + 2, nh + 2, 4); x.stroke(); x.lineWidth = 1;
        }
      }
    }
    x.globalAlpha = 1;

    // Ghost note preview showing exact placement + pitch label.
    if (hv && !hoverNote && !this.drag && hv.time >= 0 && hv.pitch >= g.lo && hv.pitch <= g.hi) {
      const gx = this.xOf(snapDown(hv.time, this.snapGrid), g) + 0.5, gy = this.yOf(hv.pitch, g) + 1.5;
      const gw = Math.max(6, this.lastDur * this.px - 2), gh = Math.max(4, g.rowH - 3);
      const voiceCol = col.voices[this.activeVoice % col.voices.length];
      x.fillStyle = voiceCol; x.globalAlpha = 0.16;
      roundRect(x, gx, gy, gw, gh, 3); x.fill();
      x.globalAlpha = 0.72; x.setLineDash([3, 2]); x.strokeStyle = voiceCol;
      roundRect(x, gx, gy, gw, gh, 3); x.stroke(); x.setLineDash([]);
      if (gw > 28) {
        x.fillStyle = voiceCol; x.globalAlpha = 0.85;
        x.font = "600 10px Onest, system-ui"; x.textBaseline = "middle";
        x.fillText(noteName(hv.pitch), gx + 6, gy + gh / 2 + 0.5);
      }
      x.globalAlpha = 1;
    }

    // Playhead vertical line in the grid.
    const px = this.xOf(this.position, g);
    if (px >= KEYS_W) {
      x.strokeStyle = col.amber; x.lineWidth = 1.5;
      x.beginPath(); x.moveTo(px, RULER_H); x.lineTo(px, h); x.stroke(); x.lineWidth = 1;
    }
    x.restore();

    // 2. Sticky left piano keyboard clipped below the ruler.
    x.save();
    x.beginPath(); x.rect(0, RULER_H, KEYS_W + 1, h - RULER_H); x.clip();
    this.drawKeys(x, g, h, on, col, pMin, pMax);
    x.restore();

    // 3. Sticky top bar ruler + playhead handle + top-left corner cell.
    this.drawRuler(x, g, w, col, bars, t0, t1, px);
  }

  drawRuler(x, g, w, col, bars, t0, t1, playheadX) {
    x.fillStyle = col.surface;
    x.fillRect(0, 0, w, RULER_H);

    x.save();
    x.beginPath(); x.rect(KEYS_W, 0, w - KEYS_W, RULER_H); x.clip();
    let t = 0;
    bars.forEach((len, i) => {
      if (t + len >= t0 && t <= t1) {
        x.strokeStyle = col.soft; x.lineWidth = 1; x.beginPath();
        for (let b = 0.25; b < len - 1e-9; b += 0.25) {
          const bx = Math.round(this.xOf(t + b, g)) + 0.5;
          x.moveTo(bx, RULER_H - 6); x.lineTo(bx, RULER_H);
        }
        x.stroke();
        const bx = Math.round(this.xOf(t, g)) + 0.5;
        x.strokeStyle = col.line; x.beginPath(); x.moveTo(bx, 0); x.lineTo(bx, RULER_H); x.stroke();
        x.fillStyle = col.text2; x.font = "600 11px Onest, system-ui"; x.textBaseline = "middle";
        x.fillText(String(i + 1), bx + 6, RULER_H / 2 + 0.5);
      }
      t += len;
    });

    // Playhead cap triangle in the ruler (FL Studio / DAW style).
    if (playheadX >= KEYS_W - 6 && playheadX <= w + 6) {
      x.fillStyle = col.amber;
      x.beginPath();
      x.moveTo(playheadX - 6, 3);
      x.lineTo(playheadX + 6, 3);
      x.lineTo(playheadX + 6, 13);
      x.lineTo(playheadX, 22);
      x.lineTo(playheadX - 6, 13);
      x.closePath();
      x.fill();
    }
    x.restore();

    // Top-left corner cell above the keyboard.
    x.fillStyle = col.paper;
    x.fillRect(0, 0, KEYS_W, RULER_H);
    x.strokeStyle = col.line; x.lineWidth = 1;
    x.beginPath(); x.moveTo(KEYS_W + 0.5, 0); x.lineTo(KEYS_W + 0.5, RULER_H); x.stroke();
    x.beginPath(); x.moveTo(0, RULER_H - 0.5); x.lineTo(w, RULER_H - 0.5); x.stroke();
  }

  // Real piano keyboard: white keys span their row plus half of adjacent black keys,
  // with a crisp divider under every white key and dark ink black keys on top.
  drawKeys(x, g, h, on, col, pMin, pMax) {
    const hoverPitch = this.hover?.pitch;
    const baseMidi = 60 + 12 * this.octave;
    x.fillStyle = col.keyWhite; x.fillRect(0, RULER_H, KEYS_W, h - RULER_H);
    x.textBaseline = "middle";

    const blackW = Math.round(KEYS_W * 0.52);
    const lo = Math.max(g.lo, pMin - 1), hi = Math.min(g.hi, pMax + 1);
    for (let p = lo; p <= hi; p++) {
      if (BLACK.has(p % 12)) continue;
      const y = this.yOf(p, g);
      const top = BLACK.has((p + 1) % 12) && p + 1 <= g.hi ? y - g.rowH / 2 : y;
      const bottom = BLACK.has((p - 1) % 12) && p - 1 >= g.lo ? y + g.rowH * 1.5 : y + g.rowH;
      if (on.has(p)) { x.fillStyle = col.amber; x.fillRect(0, top, KEYS_W, bottom - top); }
      else if (hoverPitch === p) { x.fillStyle = col.keyWhiteHover; x.fillRect(0, top, KEYS_W, bottom - top); }
      x.strokeStyle = col.line; x.lineWidth = 1;
      x.beginPath(); const yy = Math.round(bottom) + 0.5; x.moveTo(0, yy); x.lineTo(KEYS_W, yy); x.stroke();

      const isC = p % 12 === 0;
      const qwerty = QWERTY_LABEL[p - baseMidi];
      x.textAlign = "right";
      x.font = isC ? "700 10.5px Onest, system-ui" : "500 9.5px Onest, system-ui";
      // White piano keys stay light in both themes, so labels are always crisp dark ink.
      x.fillStyle = on.has(p) ? "#18222C" : isC ? "#18222C" : "#64727E";
      const label = isC || hoverPitch === p ? noteName(p) : noteName(p).replace(/-?\d+$/, "");
      x.fillText(label, KEYS_W - 6, y + g.rowH / 2 + 0.5);
      // Subtle QWERTY hint in a clean aligned column to the right of black keys.
      if (qwerty && hoverPitch !== p) {
        x.textAlign = "left";
        x.font = "600 8.5px Onest, system-ui";
        x.fillStyle = on.has(p) ? "rgba(24,34,44,0.8)" : "#7A8793";
        x.globalAlpha = on.has(p) ? 1 : 0.65;
        x.fillText(qwerty, blackW + 4, y + g.rowH / 2 + 0.5);
        x.globalAlpha = 1;
      }
    }

    x.textAlign = "left";
    for (let p = lo; p <= hi; p++) {
      if (!BLACK.has(p % 12)) continue;
      const y = this.yOf(p, g);
      x.fillStyle = on.has(p) ? col.amber : hoverPitch === p ? col.keyBlackHover : "#18222C";
      roundRect(x, 0, y + 1, blackW, g.rowH - 2, 2.5); x.fill();
      if (!on.has(p)) {
        x.fillStyle = "rgba(255,255,255,0.12)";
        x.fillRect(blackW - 4, y + 3, 2, Math.max(2, g.rowH - 6));
      }
      const qwerty = QWERTY_LABEL[p - baseMidi];
      if (qwerty) {
        x.font = "500 8.5px Onest, system-ui";
        x.fillStyle = on.has(p) ? "#18222C" : "rgba(255,255,255,0.45)";
        x.fillText(qwerty, 5, y + g.rowH / 2 + 0.5);
      }
    }
    // Scale Lock: keys outside the song's key fade back so the playable ones stand out.
    const lock = this.lockKey;
    if (lock) {
      x.fillStyle = col.surface; x.globalAlpha = 0.6;
      for (let p = lo; p <= hi; p++) if (!isInScale(p, lock) && !on.has(p)) x.fillRect(0, this.yOf(p, g), KEYS_W, g.rowH);
      x.globalAlpha = 1;
    }
    x.strokeStyle = col.line; x.lineWidth = 1;
    x.beginPath(); x.moveTo(KEYS_W + 0.5, RULER_H); x.lineTo(KEYS_W + 0.5, h); x.stroke();
  }

  // Accurate piano-key hit-testing matching visual white/black key geometry.
  keyPitchAt(px, py, g) {
    const raw = g.hi - Math.floor((py - RULER_H + g.scrollY) / g.rowH);
    if (raw < g.lo || raw > g.hi) return raw;
    if (!BLACK.has(raw % 12)) return raw;
    if (px <= Math.round(KEYS_W * 0.52)) return raw;
    const rowTop = this.yOf(raw, g);
    const upperHalf = (py - rowTop) < g.rowH / 2;
    return upperHalf ? Math.min(g.hi, raw + 1) : Math.max(g.lo, raw - 1);
  }

  at(event) {
    const box = this.canvas.getBoundingClientRect(), g = this.geometry();
    const px = event.clientX - box.left, py = event.clientY - box.top;
    const gridPitch = g.hi - Math.floor((py - RULER_H + g.scrollY) / g.rowH);
    const pitch = px < KEYS_W && py >= RULER_H ? this.keyPitchAt(px, py, g) : gridPitch;
    return { px, py, time: (px - KEYS_W + g.scrollX) / this.px, pitch, g };
  }

  hit(time, pitch) {
    const order = [this.activeVoice, ...this.model.voices.map((_, i) => i).filter((i) => i !== this.activeVoice)];
    for (const vi of order) {
      const n = this.model.voices[vi].notes.find((m) => m.pitch === pitch && m.start <= time + 1e-9 && m.start + m.dur >= time - 1e-9);
      if (n) return { note: n, voice: vi };
    }
    return null;
  }

  audition(pitch, seconds = 0.5) {
    sound.resume();
    sound.note(pitch, 0, seconds, 0.75, this.instrumentForVoice(this.activeVoice));
    this.flash(pitch, Math.min(900, seconds * 1000 + 120));
  }

  pressPointerKey(pitch) {
    if (this.pointerKey?.pitch === pitch) return;
    this.releasePointerKey();
    sound.resume();
    this.pointerKey = { pitch, release: sound.noteOn(pitch, 0, 0.78, this.instrumentForVoice(this.activeVoice)) };
    this.draw();
  }

  releasePointerKey() {
    if (!this.pointerKey) return;
    this.pointerKey.release();
    this.pointerKey = null;
    this.draw();
  }

  remember() { this.history.push(clone(this.model)); if (this.history.length > 100) this.history.shift(); }
  undo() {
    const prev = this.history.pop(); if (!prev) return;
    this.model = prev; this.selected = null; this.onVoices(this.model.voices, this.activeVoice); this.layout(); this.onChange(this.model);
  }
  // Empties the active voice only: every voice is a Vibe layer of its own.
  clearVoice(vi = this.activeVoice) { const v = this.model.voices[vi]; if (!v?.notes.length) return; this.remember(); v.notes = []; this.selected = null; this.changed(); }
  changed() { coverNotes(this.model); this.layout(); this.onChange(this.model); }

  bindPointer() {
    const c = this.canvas;
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("pointerleave", () => { if (!this.drag) { this.hover = null; this.onCursor(""); this.draw(); } });

    c.addEventListener("pointerdown", (e) => {
      if (!this.model) return;
      c.focus({ preventScroll: true });
      const a = this.at(e);

      // FL Studio right-click delete + hold-and-swipe erase.
      if (e.button === 2) {
        if (a.px <= KEYS_W || a.py <= RULER_H) return;
        this.remember();
        const h = this.hit(a.time, a.pitch);
        let erased = false;
        if (h) { this.removeNoteRaw(h); erased = true; }
        this.drag = { mode: "erase", erased };
        c.setPointerCapture(e.pointerId);
        this.draw();
        return;
      }

      if (e.button !== 0) return;

      // Top bar ruler: click or drag to scrub playhead.
      if (a.py < RULER_H) {
        if (a.px >= KEYS_W) {
          this.seek(Math.max(0, a.time));
          this.drag = { mode: "seek" };
          c.setPointerCapture(e.pointerId);
        }
        return;
      }

      if (a.pitch < a.g.lo || a.pitch > a.g.hi) return;

      // Left piano keyboard: hold to sustain + drag for smooth glissando.
      if (a.px < KEYS_W) {
        this.pressPointerKey(a.pitch);
        this.drag = { mode: "keys" };
        c.setPointerCapture(e.pointerId);
        this.onCursor(noteName(a.pitch));
        return;
      }

      const h = this.hit(a.time, a.pitch);
      this.remember();
      const spw = 240 / this.model.tempo;
      if (h) {
        if (e.detail >= 2) { this.history.pop(); this.removeNote(h); return; }
        this.selected = h.note;
        if (h.voice !== this.activeVoice) this.setVoice(h.voice);
        const edge = this.xOf(h.note.start + h.note.dur, a.g) - a.px;
        const resize = edge < 9 && h.note.dur > GRID / 2;
        this.drag = {
          mode: resize ? "resize" : "move", note: h.note,
          t: a.time, p: a.pitch, start: h.note.start, pitch: h.note.pitch, moved: false,
        };
        this.audition(h.note.pitch, Math.min(0.7, h.note.dur * spw));
      } else {
        const step = this.snapGrid;
        const note = { pitch: this.fitPitch(a.pitch), start: Math.max(0, snapDown(a.time, step)), dur: this.lastDur };
        this.model.voices[this.activeVoice].notes.push(note);
        this.selected = note;
        // Start in "create" mode: clean click preserves lastDur; drag vertically moves pitch; drag horizontally resizes.
        this.drag = {
          mode: "create", note, startX: e.clientX, startY: e.clientY,
          resizing: false, moved: true,
        };
        this.audition(note.pitch, Math.min(0.7, note.dur * spw));
      }
      c.setPointerCapture(e.pointerId);
      this.draw();
    });

    c.addEventListener("pointermove", (e) => {
      if (!this.model) return;
      const a = this.at(e), d = this.drag;
      if (!d) {
        const inGrid = a.px > KEYS_W && a.py > RULER_H;
        const h = inGrid ? this.hit(a.time, a.pitch) : null;
        c.style.cursor = h
          ? (this.xOf(h.note.start + h.note.dur, a.g) - a.px < 9 ? "ew-resize" : "grab")
          : a.py < RULER_H ? (a.px >= KEYS_W ? "pointer" : "default")
          : a.px < KEYS_W ? "pointer" : "crosshair";
        const hover = a.py >= RULER_H && a.pitch >= a.g.lo && a.pitch <= a.g.hi
          ? { pitch: a.pitch, time: a.px > KEYS_W ? a.time : -1, note: h?.note || null } : null;
        this.hover = hover; this.draw();
        this.onCursor(hover ? `${noteName(hover.pitch)}${hover.time >= 0 ? " · Bar " + this.positionText(hover.time) : ""}` : "");
        return;
      }

      if (d.mode === "seek") { this.seek(Math.max(0, a.time)); return; }
      if (d.mode === "keys") {
        if (a.py >= RULER_H && a.pitch >= a.g.lo && a.pitch <= a.g.hi) {
          this.pressPointerKey(a.pitch);
          this.hover = { pitch: a.pitch, time: -1, note: null };
          this.onCursor(noteName(a.pitch));
        }
        return;
      }
      if (d.mode === "erase") {
        if (a.px > KEYS_W && a.py > RULER_H) {
          const h = this.hit(a.time, a.pitch);
          if (h) { this.removeNoteRaw(h); d.erased = true; this.draw(); }
        }
        return;
      }

      const step = this.snapGrid;
      if (d.mode === "create") {
        const dx = Math.abs(e.clientX - d.startX);
        const pitch = this.fitPitch(Math.max(21, Math.min(108, a.pitch)));
        if (pitch !== d.note.pitch && a.py >= RULER_H) {
          d.note.pitch = pitch;
          this.audition(pitch, 0.25);
        }
        if (dx > 8) d.resizing = true;
        if (d.resizing) {
          d.note.dur = Math.max(step, snap(a.time - d.note.start + step / 2, step));
        }
        this.onCursor(`${noteName(d.note.pitch)} · Bar ${this.positionText(d.note.start)}`);
      } else if (d.mode === "move") {
        const start = Math.max(0, snap(d.start + a.time - d.t, step));
        const pitch = this.fitPitch(Math.max(21, Math.min(108, d.pitch + a.pitch - d.p)));
        if (pitch !== d.note.pitch) this.audition(pitch, 0.25);
        if (start !== d.note.start || pitch !== d.note.pitch) d.moved = true;
        d.note.start = start; d.note.pitch = pitch;
        this.onCursor(`${noteName(d.note.pitch)} · Bar ${this.positionText(d.note.start)}`);
      } else if (d.mode === "resize") {
        const dur = Math.max(step, snap(a.time - d.note.start + step / 2, step));
        if (dur !== d.note.dur) d.moved = true;
        d.note.dur = dur;
      }
      this.draw();
    });

    const end = () => {
      const d = this.drag; this.drag = null;
      if (!d) return;
      if (d.mode === "keys") { this.releasePointerKey(); return; }
      if (d.mode === "seek") return;
      if (d.mode === "erase") {
        if (!d.erased) { this.history.pop(); return; }
        this.changed();
        return;
      }
      if (!d.moved) { this.history.pop(); this.draw(); return; }
      if (d.mode === "resize" || (d.mode === "create" && d.resizing)) this.lastDur = d.note.dur;
      this.changed();
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);
  }

  removeNoteRaw({ note, voice }) {
    const list = this.model.voices[voice].notes;
    const idx = list.indexOf(note);
    if (idx >= 0) list.splice(idx, 1);
    if (this.selected === note) this.selected = null;
  }

  removeNote(hit) {
    this.remember();
    this.removeNoteRaw(hit);
    this.changed();
  }

  // Keyboard handling for the piano view. Returns true when the key was used.
  key(e) {
    if (!this.model) return false;
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyZ") { e.preventDefault(); this.undo(); return true; }
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    if (e.code === "KeyZ" || e.code === "KeyX") {
      e.preventDefault();
      this.octave = Math.max(-2, Math.min(2, this.octave + (e.code === "KeyX" ? 1 : -1)));
      this.onOctave(this.octave);
      this.draw();
      this.onView();
      return true;
    }
    if (e.code in QWERTY) {
      e.preventDefault();
      if (e.repeat || this.held.has(e.code)) return true;
      const pitch = this.fitPitch(60 + 12 * this.octave + QWERTY[e.code]);
      sound.resume();
      this.held.set(e.code, sound.noteOn(pitch, 0, 0.78, this.instrumentForVoice(this.activeVoice)));
      this.heldPitch.set(e.code, pitch);
      this.expandRange(pitch);
      this.ensurePitchVisible(pitch);
      this.draw();
      return true;
    }
    const n = this.selected; if (!n) return false;
    const voice = this.model.voices.findIndex((v) => v.notes.includes(n));
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); this.removeNote({ note: n, voice }); return true; }
    const step = this.snapGrid;
    const moves = { ArrowUp: [0, e.shiftKey ? 12 : 1], ArrowDown: [0, e.shiftKey ? -12 : -1], ArrowLeft: [-step, 0], ArrowRight: [step, 0] };
    const m = moves[e.key]; if (!m) return false;
    e.preventDefault(); this.remember();
    n.start = Math.max(0, n.start + m[0]);
    let pitch = Math.max(21, Math.min(108, n.pitch + m[1]));
    // Locked: an arrow step goes to the next note of the key in that direction.
    if (this.lockKey && Math.abs(m[1]) === 1) while (pitch > 21 && pitch < 108 && !isInScale(pitch, this.lockKey)) pitch += m[1];
    n.pitch = pitch;
    if (m[1]) { this.expandRange(n.pitch); this.ensurePitchVisible(n.pitch); this.audition(n.pitch, 0.3); }
    this.changed();
    return true;
  }

  ensurePitchVisible(pitch) {
    const g = this.geometry(), h = this.scroller.clientHeight;
    const y = this.yOf(pitch, g);
    if (y < RULER_H + 20) this.scroller.scrollTop = Math.max(0, this.scroller.scrollTop - (RULER_H + 40 - y));
    else if (y + g.rowH > h - 20) this.scroller.scrollTop += (y + g.rowH) - (h - 40);
  }

  keyUp(e) {
    const release = this.held.get(e.code);
    if (!release) return false;
    release();
    this.held.delete(e.code);
    this.heldPitch.delete(e.code);
    this.draw();
    return true;
  }

  releaseHeld() {
    for (const release of this.held.values()) release();
    this.held.clear(); this.heldPitch.clear(); this.draw();
  }

  positionText(time = this.position) {
    let t = 0, bar = 0;
    const bars = this.displayBars();
    while (bar < bars.length - 1 && t + bars[bar] <= time + 1e-9) { t += bars[bar]; bar++; }
    const beat = Math.floor((time - t) / 0.25 + 1e-9) + 1;
    return `${bar + 1}.${beat}`;
  }
  emitPosition() { this.onPosition(`Bar ${this.positionText()}`); }

  seek(t) {
    this.position = Math.min(t, this.displayLength());
    this.followPlayhead = true;
    if (this.playing) this.startPlayback();
    this.emitPosition(); this.draw(); this.onView();
  }

  toggle() { if (this.playing) this.stop(); else this.play(); }

  play() {
    if (!this.model) return;
    sound.resume();
    const len = this.playbackLength();
    if (this.position >= len - 1e-6) this.position = 0;
    this.playing = true; this.followPlayhead = true; this.onPlayState(true);
    this.startPlayback();
  }

  playbackLength() {
    const end = Math.max(0, ...this.model.voices.flatMap((v) => v.notes.map((n) => n.start + n.dur)));
    return Math.max(end ? Math.ceil(end) : 0, modelLength(this.model));
  }

  startPlayback() {
    this.silence();
    const ctx = sound.ensure();
    this.clock = { at: ctx.currentTime + 0.06, from: this.position };
    this.scheduled = this.position;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 25);
    this.tick();
  }

  tick() {
    if (!this.playing) return;
    const ctx = sound.ctx, spw = 240 / this.model.tempo, length = this.playbackLength();
    this.position = Math.max(this.clock.from, this.clock.from + (ctx.currentTime - this.clock.at) / spw);
    const until = Math.min(length, this.position + 0.25 / spw);
    this.model.voices.forEach((v, vi) => {
      const instId = this.instrumentForVoice(vi);
      for (const n of v.notes) {
        if (n.start >= this.scheduled - 1e-9 && n.start < until) {
          const when = this.clock.at + (n.start - this.clock.from) * spw;
          this.releases.push(sound.note(n.pitch, when, n.dur * spw, 0.72, instId));
        }
      }
    });
    this.scheduled = until;
    if (this.releases.length > 600) this.releases = this.releases.slice(-300);
    if (this.followPlayhead) {
      const x = this.position * this.px, s = this.scroller;
      if (x > s.scrollLeft + s.clientWidth - KEYS_W - 60) {
        this.programmaticScroll = true;
        s.scrollLeft = Math.max(0, x - 60);
        this.lastScrollLeft = s.scrollLeft;
        requestAnimationFrame(() => { this.programmaticScroll = false; });
      }
    }
    if (this.position >= length) { this.stop(); this.position = 0; }
    this.emitPosition();
    this.draw();
  }

  silence() {
    const now = sound.ctx?.currentTime || 0;
    for (const r of this.releases) r(now);
    this.releases = [];
  }

  stop() {
    if (!this.playing) return;
    this.playing = false; clearInterval(this.timer); this.silence();
    this.onPlayState(false);
    this.draw();
  }
}

function roundRect(x, X, Y, W, H, r) {
  r = Math.max(0, Math.min(r, W / 2, H / 2));
  x.beginPath(); x.moveTo(X + r, Y); x.arcTo(X + W, Y, X + W, Y + H, r); x.arcTo(X + W, Y + H, X, Y + H, r);
  x.arcTo(X, Y + H, X, Y, r); x.arcTo(X, Y, X + W, Y, r); x.closePath();
}
