// Deconstruct: drop a finished track, get it back as 6 synced stems, editable MIDI, its structure and its DNA.
// One controller owns the whole flow so every entry point (the header button, a drop anywhere on the window, the
// Producer's open_deconstruct / save_dna actions) runs the same code: validate, upload, follow the job stage by
// stage, open the result as a brand-new project, show the X-Ray and save the DNA to the reference library.
import { startDeconstruct, pollDeconstructJob, cancelDeconstructJob, fetchDeconstructXray, saveDnaToLibrary } from "./stems.js";
import { buildDeconstructedSong } from "./song_ir.js";
import { deconstructManifest } from "./manifest.js";
import { deconstructAudioInBrowser, LABEL_DSP } from "./browser_stems.js";

export const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;
export const AUDIO_EXTENSIONS = ["mp3", "wav", "flac", "ogg", "m4a", "aiff", "aif"];
const AUDIO_MIME = /^audio\/(mpeg|mp3|wav|x-wav|wave|vnd\.wave|flac|x-flac|ogg|vorbis|mp4|x-m4a|m4a|aac|aiff|x-aiff)$/i;
const JOB_KEY = "overtone.deconstruct.job";
const SETUP_COMMAND = "make setup-deconstruct";
const MAX_TRANSIENT_ERRORS = 5;
const POLL_MS = 1000;

export const STAGES = [
  { id: "decode", label: "Decode" },
  { id: "stems", label: "6 Stems" },
  { id: "structure", label: "Structure" },
  { id: "chords", label: "Chords & Energy" },
  { id: "midi", label: "MIDI" },
  { id: "listener", label: "Musical X-Ray" },
];
const BACKENDS = {
  ffmpeg: "ffmpeg", "bs-roformer": "BS-RoFormer", demucs: "Demucs", allin1: "All-In-One", librosa: "librosa",
  chroma: "Chroma", yourmt3: "YourMT3+", "music-flamingo": "Music Flamingo", off: "Off",
};
// Local Browser Lite: the same sheet, four stems split in this tab. Each browser step maps onto the sheet's stages;
// MIDI never runs locally, and the listener is the browser's own short report.
const LITE_LABELS = { stems: "4 Stems", listener: "X-Ray Report" };
const LITE_BACKENDS = { decode: "Web Audio", stems: LABEL_DSP, structure: "Browser DSP", chords: "Browser Chroma", listener: "Browser Local Lite" };
const LITE_FLOW = { decode: ["decode"], structure: ["structure", "chords"], stems: ["stems"], encode: ["listener"] };
export function liteStages(stage, done = false) {
  const order = ["decode", "structure", "stems", "encode"];
  const at = done ? order.length : Math.max(0, order.indexOf(stage));
  const status = {};
  order.forEach((k, i) => { for (const id of LITE_FLOW[k]) status[id] = i < at ? "done" : i === at ? "running" : "pending"; });
  return STAGES.map((s) => ({ id: s.id, status: s.id === "midi" ? "skipped" : status[s.id] || "pending", backend: s.id === "midi" ? "off" : LITE_BACKENDS[s.id] }));
}
// What the sidecar would have run, per stage, so the X-Ray says plainly what ran here instead.
const LITE_FALLBACKS = [
  { stage: "stems", from: "bs-roformer", reason: "Split locally in the browser (Local Lite): 4 stems from DSP band and mid/side separation" },
  { stage: "structure", from: "allin1", to: "Browser DSP", reason: "Tempo and sections from onset flux in the browser" },
  { stage: "chords", from: "chroma", to: "Browser Chroma", reason: "Key from a browser chroma profile; no per-section chord map" },
  { stage: "midi", from: "yourmt3", to: "off", reason: "MIDI transcription needs the local audio sidecar" },
];
export const backendLabel = (b) => BACKENDS[String(b || "").toLowerCase()] || String(b || "");

// Shared between modules that cannot import each other's instances: Vibe registers the controller, the assistant
// registers how to ask the Producer something.
export const deconstructBridge = { controller: null, askProducer: null };

// Pure checks so a bad file never reaches the network. Returns null when the file is fine, else a short reason.
export function audioFileProblem(file) {
  if (!file || typeof file !== "object") return "No file";
  const name = String(file.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const okType = AUDIO_EXTENSIONS.includes(ext) || (!ext && AUDIO_MIME.test(String(file.type || "")));
  if (!okType) return `${ext ? `.${ext}` : "This file"} is not supported. Use MP3, WAV, FLAC, OGG, M4A or AIFF`;
  if (!(file.size > 0)) return "The file is empty";
  if (file.size > MAX_UPLOAD_BYTES) return `${(file.size / 1048576).toFixed(0)} MB is over the 80 MB limit`;
  return null;
}

export function slugify(text) {
  return String(text || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
}

const fmtClock = (sec) => { const s = Math.max(0, Math.floor(sec)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const titleOf = (name) => String(name || "").replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim().slice(0, 80) || "Deconstructed Track";

const ICON = {
  check: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3.5 8.4 6.6 11.4 12.6 4.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cross: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  min: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 9.5h8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  xray: '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M2.5 10h2.2l1.6-4.5 2.6 9 2.4-7 1.6 4.2 1.3-1.7h3.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  split: '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M3 6.5h4.5M3 10h7M3 13.5h4.5M12.5 6.5h4.5M14.5 10H17M12.5 13.5h4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  copy: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10.5 3.5H4.6a1.1 1.1 0 0 0-1.1 1.1v5.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
};

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function button(cls, text, onclick) { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; return b; }
function waveBars(n, cls = "dec-wave") {
  const w = el("span", cls); w.setAttribute("aria-hidden", "true");
  for (let i = 0; i < n; i++) { const b = el("i"); b.style.setProperty("--i", String(i)); b.style.setProperty("--h", String(0.35 + 0.65 * Math.abs(Math.sin(i * 1.7 + 0.4)))); w.append(b); }
  return w;
}

// ctx: getCaps(), refreshCaps(force) -> caps, getSong() -> Song IR, openSong(song, message) (always a new project),
// patchXray(fields, message), warmStems(urls), toast(text), onStateChange().
export function createDeconstructController(ctx) {
  let job = null;        // { id, title, fileName, startedAt, phase, progress, stems, error, failures }
  let pollTimer = 0, clockTimer = 0;
  let collapsed = false;
  let dom = null;
  let cancelArmed = 0;
  let dropHideTimer = 0;
  let savingDna = false;
  let pendingFile = null; // a dropped file waiting while the setup hint offers Local Lite

  const active = () => Boolean(job && ["upload", "running", "finishing"].includes(job.phase));
  const changed = () => { try { ctx.onStateChange?.(); } catch {} };

  // ---------- DOM, built once on first use
  function ensureDom() {
    if (dom) return dom;
    const input = el("input"); input.type = "file"; input.hidden = true;
    input.accept = `${AUDIO_EXTENSIONS.map((x) => `.${x}`).join(",")},audio/*`;
    input.onchange = () => { const f = input.files?.[0]; input.value = ""; if (f) start(f); };
    const liteInput = el("input"); liteInput.type = "file"; liteInput.hidden = true; liteInput.accept = input.accept;
    liteInput.onchange = () => { const f = liteInput.files?.[0]; liteInput.value = ""; if (f) startLocalLite(f); };

    const drop = el("div", "dec-drop-overlay"); drop.hidden = true;
    const dropCard = el("div", "dec-drop-card");
    const dropText = el("div", "dec-drop-text", "Drop track to deconstruct");
    const dropActs = el("div", "dec-drop-acts");
    const dropPick = button("btn dec-drop-pick", "Choose file", () => { hideDrop(); input.click(); });
    const dropClose = button("dec-icon", "", () => hideDrop()); dropClose.innerHTML = ICON.cross; dropClose.setAttribute("aria-label", "Close");
    const dropLite = button("btn ghost dec-drop-lite", "Local Lite (no GPU)", () => { hideDrop(); liteInput.click(); });
    dropLite.dataset.tip = "Split into 4 stems right in this browser";
    dropActs.append(dropPick, dropLite, dropClose);
    dropCard.append(waveBars(9, "dec-wave dec-wave-lg"), dropText, dropActs);
    drop.append(dropCard);
    drop.addEventListener("click", (e) => { if (e.target === drop) hideDrop(); });

    const sheet = el("section", "dec-sheet"); sheet.hidden = true; sheet.setAttribute("aria-live", "polite"); sheet.setAttribute("aria-label", "Deconstruct progress");
    const head = el("div", "dec-head");
    const wave = waveBars(12);
    const title = el("div", "dec-title");
    const clock = el("span", "dec-clock", "0:00");
    const minBtn = button("dec-icon", "", () => setCollapsed(true)); minBtn.innerHTML = ICON.min; minBtn.setAttribute("aria-label", "Minimize"); minBtn.dataset.tip = "Minimize";
    head.append(wave, title, clock, minBtn);
    const bar = el("div", "dec-bar"); const fill = el("span", "dec-bar-fill"); bar.append(fill);
    const list = el("ol", "dec-stages");
    const rows = new Map();
    for (const s of STAGES) {
      const li = el("li", "dec-stage"); li.dataset.status = "pending";
      const dot = el("span", "dec-dot");
      const label = el("span", "dec-stage-label", s.label);
      const pill = el("span", "dec-backend"); pill.hidden = true;
      const time = el("span", "dec-stage-time");
      li.append(dot, label, pill, time);
      list.append(li); rows.set(s.id, { li, dot, label, pill, time });
    }
    const fallbacks = el("div", "dec-fallbacks"); fallbacks.hidden = true;
    const foot = el("div", "dec-foot");
    const msg = el("span", "dec-msg");
    const cancel = button("btn dec-cancel", "Cancel", onCancelClick);
    foot.append(msg, cancel);
    sheet.append(head, bar, list, fallbacks, foot);

    const pill = button("dec-pill", "", () => setCollapsed(false)); pill.hidden = true; pill.setAttribute("aria-label", "Show Deconstruct progress");
    const pillText = el("span", "dec-pill-text"), pillClock = el("span", "dec-pill-clock");
    pill.append(waveBars(5, "dec-wave dec-wave-sm"), pillText, pillClock);

    const setup = el("div", "popover dec-setup"); setup.setAttribute("popover", "");
    const code = el("code", "dec-code", SETUP_COMMAND);
    const copy = button("dec-icon", "", async () => {
      try { await navigator.clipboard.writeText(SETUP_COMMAND); copy.innerHTML = ICON.check; copy.classList.add("ok"); setTimeout(() => { copy.innerHTML = ICON.copy; copy.classList.remove("ok"); }, 1400); }
      catch { ctx.toast?.("Copy failed"); }
    });
    copy.innerHTML = ICON.copy; copy.setAttribute("aria-label", "Copy command"); copy.dataset.tip = "Copy";
    const codeRow = el("div", "dec-code-row"); codeRow.append(code, copy);
    const lite = button("btn primary dec-setup-lite", "Deconstruct locally in browser (Lite)", () => {
      try { setup.hidePopover(); } catch {}
      const f = pendingFile; pendingFile = null;
      if (f) startLocalLite(f); else liteInput.click();
    });
    lite.dataset.tip = "4 stems, tempo and key in this browser. No MIDI";
    setup.append(el("div", "dec-setup-title", "Deconstruct runs on the local audio sidecar"), codeRow, lite);
    setup.addEventListener("toggle", (e) => { if (e.newState === "closed") document.querySelectorAll("[data-dec-anchor]").forEach((a) => { a.removeAttribute("data-dec-anchor"); a.removeAttribute("aria-expanded"); }); });

    const xray = el("dialog", "dec-xray-sheet");
    xray.addEventListener("click", (e) => { if (e.target === xray) xray.close(); });

    document.body.append(input, liteInput, drop, sheet, pill, setup, xray);
    dom = { input, liteInput, drop, dropText, dropPick, dropActs, sheet, wave, title, clock, bar, fill, rows, fallbacks, msg, cancel, pill, pillText, pillClock, setup, xray };
    return dom;
  }

  // ---------- drop anywhere on the window (the Producer panel keeps its own drop for hum and cover)
  function showDrop(text, { armed = false, invalid = false } = {}) {
    const d = ensureDom();
    d.dropText.textContent = text;
    d.drop.classList.toggle("armed", armed);
    d.drop.classList.toggle("invalid", invalid);
    d.dropActs.hidden = !armed;
    if (d.drop.hidden) { d.drop.hidden = false; requestAnimationFrame(() => d.drop.classList.add("on")); }
  }
  function hideDrop() {
    if (!dom || dom.drop.hidden) return;
    dom.drop.classList.remove("on", "armed", "invalid");
    dom.drop.hidden = true;
  }
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const inProducer = (e) => Boolean(e.target?.closest?.("#as-panel, .as-pane"));
  const dragLooksAudio = (e) => {
    const items = [...(e.dataTransfer?.items || [])].filter((i) => i.kind === "file");
    return !items.length || items.some((i) => !i.type || i.type.startsWith("audio/"));
  };
  function onDragOver(e) {
    if (!hasFiles(e)) return;
    if (inProducer(e)) { if (!dom?.drop.classList.contains("armed")) hideDrop(); return; }
    e.preventDefault();
    const audio = dragLooksAudio(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = audio && !active() ? "copy" : "none";
    if (active()) showDrop("Deconstruct in progress", { invalid: true });
    else if (!audio) showDrop("Audio files only", { invalid: true });
    else showDrop("Drop track to deconstruct");
    clearTimeout(dropHideTimer);
    dropHideTimer = setTimeout(() => { if (!dom?.drop.classList.contains("armed")) hideDrop(); }, 220);
  }
  function onDrop(e) {
    if (!hasFiles(e) || inProducer(e) || e.defaultPrevented) return;
    e.preventDefault();
    clearTimeout(dropHideTimer); hideDrop();
    const f = e.dataTransfer?.files?.[0];
    if (f) start(f);
  }

  // ---------- setup hint when no sidecar can run Deconstruct
  function showSetup(anchor = null) {
    const d = ensureDom();
    try { d.setup.showPopover(); } catch { return; }
    if (anchor?.setAttribute) { anchor.setAttribute("aria-expanded", "true"); anchor.setAttribute("data-dec-anchor", ""); }
    const r = anchor?.getBoundingClientRect?.();
    const w = d.setup.offsetWidth, h = d.setup.offsetHeight;
    const left = r ? Math.min(innerWidth - w - 12, Math.max(12, r.right - w)) : (innerWidth - w) / 2;
    const top = r ? Math.min(innerHeight - h - 12, r.bottom + 8) : innerHeight * 0.28;
    d.setup.style.left = `${Math.round(left)}px`; d.setup.style.top = `${Math.round(top)}px`;
  }
  async function available() {
    let caps = ctx.getCaps?.() || {};
    if (!caps.deconstruct) { try { caps = (await ctx.refreshCaps?.(true)) || caps; } catch {} }
    return Boolean(caps?.deconstruct);
  }

  // ---------- the job
  async function start(file, { anchor = null } = {}) {
    if (active()) { setCollapsed(false); flash(); ctx.toast?.("Deconstruct in progress"); return false; }
    const problem = audioFileProblem(file);
    if (problem) { ctx.toast?.(problem); return false; }
    // Claim the single flight lock before anything async.
    job = { id: null, title: titleOf(file.name), fileName: file.name, startedAt: Date.now(), phase: "upload", progress: null, stems: null, error: null, failures: 0 };
    if (!(await available())) { job = null; pendingFile = file; showSetup(anchor || document.querySelector(".vv-dec")); changed(); return false; }
    openSheet();
    render();
    try {
      const reply = await startDeconstruct(file, { title: job.title });
      if (!reply?.id) throw new Error("The sidecar did not return a job id");
      job.id = reply.id; job.phase = "running"; job.progress = reply.progress || null;
      persist();
      render();
      schedulePoll(300);
      return true;
    } catch (e) {
      fail(String(e?.message || e));
      return false;
    }
  }

  // Local Browser Lite, only ever started by an explicit click: decode in Web Audio, split 4 stems in this tab and
  // open them as a new project whose X-Ray names every browser model and every stage the sidecar did not run.
  async function startLocalLite(file) {
    if (active()) { setCollapsed(false); flash(); ctx.toast?.("Deconstruct in progress"); return false; }
    const problem = audioFileProblem(file);
    if (problem) { ctx.toast?.(problem); return false; }
    pendingFile = null;
    const run = { id: null, local: true, title: titleOf(file.name), fileName: file.name, startedAt: Date.now(), phase: "running", labels: LITE_LABELS,
      progress: { pct: 1, stages: liteStages("decode"), message: "Decoding audio in the browser" }, stems: null, error: null, failures: 0 };
    job = run;
    openSheet(); render();
    const live = () => job === run && run.phase === "running";
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) throw new Error("This browser cannot decode audio");
      const ac = new AC();
      let audio;
      try { audio = await ac.decodeAudioData(await file.arrayBuffer()); } finally { ac.close?.().catch?.(() => {}); }
      if (!live()) return false;
      const r = await deconstructAudioInBrowser(audio, file.name, ({ pct, stage, message } = {}) => {
        if (!live()) return;
        run.progress = { pct: Number.isFinite(+pct) ? +pct : run.progress.pct, stages: liteStages(stage, stage === "done"), message: message || run.progress.message };
        render();
      });
      if (!live()) return false;
      const label = r.label || LABEL_DSP;
      const fallbacks = [...LITE_FALLBACKS.map((f) => ({ ...f, to: f.to || label })), ...(r.xray?.fallbacks || [])];
      const xray = { ...r.xray, title: r.xray?.title || run.title, models_used: { ...(r.xray?.models_used || {}), stems: label, structure: "Browser DSP", chords: "Browser Chroma", midi: "off" }, fallbacks };
      const entries = Object.values(r.stems || {}).map((st) => ({ name: st.name, url: st.url, peak_db: st.peakDb, rms_db: st.rmsDb, active_ratio: st.activeRatio }));
      if (!entries.some((e) => e.url)) throw new Error("The browser could not create playable stems");
      const song = buildDeconstructedSong(xray, entries, { jobId: r.xray?.jobId || "" });
      run.phase = "done";
      run.progress = { pct: 100, stages: liteStages("done", true), fallbacks: song.xray?.fallbacks || fallbacks, message: `Ready (${label})` };
      await ctx.openSong(song, `Deconstructed ${song.title} locally (${label})`);
      ctx.warmStems?.(song.layers.filter((l) => l.sourceMode === "stem" && !l.muted).map((l) => l.stemUrl));
      render(); stopClock(); changed();
      ctx.toast?.(`Opened "${song.title}" from Local Lite`);
      return true;
    } catch (e) {
      if (job === run) fail(`Local Lite failed: ${String(e?.message || e)}`);
      return false;
    }
  }

  function persist() {
    try { if (job?.id && active()) sessionStorage.setItem(JOB_KEY, JSON.stringify({ id: job.id, title: job.title, fileName: job.fileName, startedAt: job.startedAt })); else sessionStorage.removeItem(JOB_KEY); } catch {}
  }

  function schedulePoll(ms = POLL_MS) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms); }

  async function poll() {
    if (!job?.id || job.phase !== "running") return;
    const id = job.id;
    let st;
    try {
      const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined;
      st = await pollDeconstructJob(id, { signal });
      if (job?.id !== id) return;
      job.failures = 0;
    } catch (e) {
      if (job?.id !== id) return;
      const transient = !e?.status || e.status >= 500 || e.status === 429;
      if (transient && ++job.failures <= MAX_TRANSIENT_ERRORS) {
        job.netNote = `Reconnecting (${job.failures}/${MAX_TRANSIENT_ERRORS})`;
        render(); schedulePoll(POLL_MS * (1 + job.failures));
        return;
      }
      fail(e?.status === 404 ? "The sidecar no longer knows this job" : String(e?.message || e));
      return;
    }
    job.netNote = "";
    if (Number.isFinite(+st?.elapsed_sec)) {
      // Follow the server clock, so a reattached job keeps its real elapsed time.
      const serverStart = Date.now() - st.elapsed_sec * 1000;
      if (Math.abs(serverStart - job.startedAt) > 2000) job.startedAt = serverStart;
    }
    if (st?.progress) job.progress = st.progress;
    if (st?.status === "ready") { job.stems = st.stems || null; job.summary = st.summary || null; await finish(); return; }
    if (st?.status === "error" || st?.status === "cancelled") {
      if (st.cancelled || st.status === "cancelled") { ctx.toast?.("Deconstruct cancelled"); close(); return; }
      fail(st.error || "Deconstruct failed", st.stage);
      return;
    }
    render();
    schedulePoll();
  }

  async function finish() {
    job.phase = "finishing"; render();
    const id = job.id;
    try {
      let xray = null;
      for (let i = 0; ; i++) {
        try { xray = await fetchDeconstructXray(id); break; }
        catch (e) { if (i >= 3 || (e?.status && e.status < 500)) throw e; await new Promise((r) => setTimeout(r, 800 * (i + 1))); }
      }
      const song = buildDeconstructedSong({ ...xray, title: xray?.title || job.title }, job.stems, { jobId: id });
      job.phase = "done";
      job.progress = { ...(job.progress || {}), pct: 100, stages: (job.progress?.stages || STAGES).map((s) => (s.status === "skipped" || s.status === "error" ? s : { ...s, status: "done" })), fallbacks: xray?.fallbacks?.length ? xray.fallbacks : job.progress?.fallbacks || [] };
      persist();
      await ctx.openSong(song, `Deconstructed ${song.title}`);
      ctx.warmStems?.(song.layers.filter((l) => l.sourceMode === "stem" && !l.muted).map((l) => l.stemUrl));
      render();
      stopClock();
      changed();
      const fb = song.xray?.fallbacks?.length || 0;
      ctx.toast?.(`Opened "${song.title}" as a new project${fb ? ` · ${fb} fallback${fb > 1 ? "s" : ""}` : ""}`);
      // A fallback stays on screen until it is read; a clean run folds away by itself.
      if (!fb) setTimeout(() => { if (job?.phase === "done" && job.id === id) close(); }, 1800);
    } catch (e) {
      fail(`Could not open the result: ${String(e?.message || e)}`);
    }
  }

  function fail(message, stage = null) {
    if (!job) return;
    job.phase = "error"; job.error = message; job.errorStage = stage || job.progress?.stage || null;
    clearTimeout(pollTimer); stopClock();
    persist(); render(); setCollapsed(false); changed();
  }

  function onCancelClick() {
    if (!job) return;
    if (!active()) { close(); return; }
    if (!cancelArmed) {
      dom.cancel.textContent = "Stop job"; dom.cancel.classList.add("armed");
      cancelArmed = setTimeout(() => { cancelArmed = 0; if (dom) { dom.cancel.textContent = "Cancel"; dom.cancel.classList.remove("armed"); } }, 3000);
      return;
    }
    clearTimeout(cancelArmed); cancelArmed = 0;
    cancel();
  }

  async function cancel() {
    if (!job) return false;
    const id = job.id;
    clearTimeout(pollTimer);
    if (!id) { ctx.toast?.("Deconstruct cancelled"); close(); return true; }
    try { await cancelDeconstructJob(id); }
    catch (e) { if (e?.status !== 409 && e?.status !== 404) { ctx.toast?.(String(e?.message || e)); schedulePoll(); return false; } }
    ctx.toast?.("Deconstruct cancelled");
    close();
    return true;
  }

  function close() {
    clearTimeout(pollTimer); stopClock();
    job = null; collapsed = false;
    persist();
    if (dom) {
      dom.sheet.classList.remove("on"); dom.pill.classList.remove("on");
      setTimeout(() => { if (!job && dom) { dom.sheet.hidden = true; dom.pill.hidden = true; } }, 260);
      dom.cancel.textContent = "Cancel"; dom.cancel.classList.remove("armed");
    }
    changed();
  }

  // ---------- sheet + pill
  function openSheet() {
    const d = ensureDom();
    collapsed = false;
    d.pill.classList.remove("on"); d.pill.hidden = true;
    d.sheet.hidden = false;
    requestAnimationFrame(() => d.sheet.classList.add("on"));
    startClock();
    changed();
  }
  function setCollapsed(on) {
    if (!job) return;
    const d = ensureDom();
    collapsed = Boolean(on);
    if (collapsed) {
      d.sheet.classList.remove("on");
      setTimeout(() => { if (collapsed) d.sheet.hidden = true; }, 200);
      d.pill.hidden = false; requestAnimationFrame(() => d.pill.classList.add("on"));
    } else {
      d.pill.classList.remove("on"); d.pill.hidden = true;
      d.sheet.hidden = false; requestAnimationFrame(() => d.sheet.classList.add("on"));
    }
    render();
  }
  function flash() { if (!dom) return; dom.sheet.classList.remove("flash"); void dom.sheet.offsetWidth; dom.sheet.classList.add("flash"); }
  function startClock() { stopClock(); clockTimer = setInterval(tickClock, 500); tickClock(); }
  function stopClock() { clearInterval(clockTimer); clockTimer = 0; tickClock(); }
  function tickClock() {
    if (!dom || !job) return;
    const end = job.phase === "done" || job.phase === "error" ? (job.endedAt ||= Date.now()) : Date.now();
    const t = fmtClock((end - job.startedAt) / 1000);
    dom.clock.textContent = t; dom.pillClock.textContent = t;
  }

  function stageList() {
    const given = Array.isArray(job?.progress?.stages) ? job.progress.stages : [];
    return STAGES.map((s) => ({ ...s, ...(given.find((g) => g?.id === s.id) || {}), label: job?.labels?.[s.id] || s.label }));
  }

  function render() {
    if (!dom || !job) return;
    const d = dom, p = job.progress || {};
    const stages = stageList();
    const phase = job.phase;
    d.sheet.dataset.phase = phase; d.pill.dataset.phase = phase;
    d.title.textContent = job.title;
    d.title.title = job.fileName || "";
    let pct = Number.isFinite(+p.pct) ? Math.max(0, Math.min(100, +p.pct)) : 0;
    if (phase === "upload") pct = 2;
    if (phase === "done") pct = 100;
    d.fill.style.transform = `scaleX(${(pct / 100).toFixed(3)})`;
    d.bar.classList.toggle("indet", phase === "upload" || phase === "finishing");
    for (const s of stages) {
      const row = d.rows.get(s.id); if (!row) continue;
      let status = ["pending", "running", "done", "skipped", "error"].includes(s.status) ? s.status : "pending";
      if (phase === "error" && job.errorStage === s.id) status = "error";
      if (phase === "done" && status !== "skipped" && status !== "error") status = "done";
      row.li.dataset.status = status;
      if (row.label.textContent !== s.label) row.label.textContent = s.label;
      row.dot.innerHTML = status === "done" ? ICON.check : status === "error" ? ICON.cross : "";
      const be = backendLabel(s.backend);
      row.pill.hidden = !be || status === "skipped";
      row.pill.textContent = be;
      row.time.textContent = status === "done" && Number.isFinite(+s.elapsed_sec) ? `${(+s.elapsed_sec).toFixed(1)}s` : status === "skipped" ? "skipped" : "";
    }
    // Every fallback is shown: amber, from -> to, the reason on hover.
    const fbs = Array.isArray(p.fallbacks) ? p.fallbacks : [];
    d.fallbacks.hidden = !fbs.length;
    d.fallbacks.replaceChildren(...fbs.map((f) => {
      const chip = el("span", "dec-fallback", `${STAGES.find((s) => s.id === f.stage)?.label || f.stage || "Stage"}: ${backendLabel(f.from)} -> ${backendLabel(f.to)}`);
      if (f.reason) { chip.dataset.tip = String(f.reason).slice(0, 160); chip.tabIndex = 0; }
      return chip;
    }));
    const running = stages.find((s) => s.status === "running");
    const text = phase === "upload" ? "Uploading"
      : phase === "finishing" ? "Opening the project"
      : phase === "done" ? "Opened as a new project"
      : phase === "error" ? job.error
      : job.netNote || p.message || (running ? `${running.label}` : "Queued");
    d.msg.textContent = text;
    d.msg.classList.toggle("err", phase === "error");
    d.cancel.hidden = phase === "done" && !fbs.length;
    if (!cancelArmed) d.cancel.textContent = active() ? "Cancel" : "Close";
    d.cancel.classList.toggle("ghost", !active());
    d.pillText.textContent = phase === "error" ? "Deconstruct failed" : phase === "done" ? "Ready" : `${running?.label || (phase === "upload" ? "Uploading" : "Deconstruct")} · ${Math.round(pct)}%`;
    tickClock();
  }

  // ---------- reattach after a reload or open a finished job via ?deconstruct=<jobId>
  function resume() {
    if (job) return false;
    let saved = null;
    try {
      const u = new URL(location.href);
      const qid = (u.searchParams.get("deconstruct") || "").trim();
      if (/^[a-f0-9]{16,64}$/i.test(qid)) {
        saved = { id: qid, title: "Loading deconstructed track...", fileName: "", startedAt: Date.now() };
        u.searchParams.delete("deconstruct");
        history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
      }
    } catch {}
    if (!saved) {
      try { saved = JSON.parse(sessionStorage.getItem(JOB_KEY) || "null"); } catch {}
    }
    if (!saved?.id) return false;
    job = { id: saved.id, title: saved.title || "Deconstruct", fileName: saved.fileName || "", startedAt: saved.startedAt || Date.now(), phase: "running", progress: null, stems: null, error: null, failures: 0 };
    ensureDom();
    openSheet();
    setCollapsed(true);
    render();
    schedulePoll(100);
    return true;
  }

  // ---------- header controls in the Vibe song header
  let head = null;
  function mountHeader(host, before = null) {
    if (!host || head) return;
    const dec = button("vv-pillbtn vv-dec", "", (e) => openPicker({ anchor: e.currentTarget }));
    dec.innerHTML = `${ICON.split}<span>Deconstruct</span>`;
    dec.dataset.tip = "Reverse-engineer MP3/WAV into stems, MIDI & DNA";
    const xr = button("vv-pillbtn vv-xray", "", () => openXray());
    xr.innerHTML = `${ICON.xray}<span>X-Ray</span>`;
    xr.dataset.tip = "What makes this track work";
    const dna = button("vv-pillbtn vv-dna", "", () => {
      if (ctx.getSong?.()?.xray?.dnaSavedId) { openXray(); return; }
      saveCurrentDna().then((id) => ctx.toast?.(`Saved DNA: ${id}`), (e) => ctx.toast?.(String(e?.message || e)));
    });
    host.insertBefore(xr, before); host.insertBefore(dna, before); host.insertBefore(dec, before);
    head = { dec, xr, dna };
    syncHeader();
  }
  function syncHeader() {
    if (!head) return;
    const x = ctx.getSong?.()?.xray || null;
    head.xr.hidden = !x; head.dna.hidden = !x;
    head.dec.parentElement?.classList.toggle("has-xray", Boolean(x));
    const saved = Boolean(x?.dnaSavedId);
    head.dna.classList.toggle("saved", saved);
    head.dna.classList.toggle("busy", savingDna);
    head.dna.disabled = savingDna;
    head.dna.innerHTML = saved ? `${ICON.check}<span>DNA Saved</span>` : `<span>${savingDna ? "Saving" : "Save DNA"}</span>`;
    head.dna.dataset.tip = saved ? `In your references as ${x.dnaSavedId}` : "Save this track's DNA to your reference library";
    head.dec.classList.toggle("live", active());
    head.dec.setAttribute("aria-busy", String(active()));
  }

  // ---------- public actions (buttons and Producer actions call the same functions)
  function openPicker({ anchor = null } = {}) {
    if (active()) { setCollapsed(false); flash(); return "Deconstruct in progress"; }
    const d = ensureDom();
    available().then((ok) => {
      if (!ok) { showSetup(anchor || head?.dec); return; }
      // A file dialog needs a real click; from chat, arm the drop zone with its own Choose file button instead.
      const ua = navigator.userActivation;
      if (!ua || ua.isActive) d.input.click();
      else showDrop("Drop track to deconstruct", { armed: true });
    });
    return "Opened Deconstruct";
  }

  async function saveCurrentDna({ title, slug } = {}) {
    const song = ctx.getSong?.();
    const x = song?.xray;
    if (!x) throw new Error("This project has no X-Ray. Deconstruct a track first");
    if (savingDna) throw new Error("Already saving");
    const name = String(title || x.sourceTitle || song.title || "Deconstructed Track").trim().slice(0, 80);
    const id = slugify(slug || name) || `track-${Date.now().toString(36)}`;
    const songId = song.id;
    savingDna = true; syncHeader(); renderXray();
    try {
      const res = await saveDnaToLibrary({ title: name, slug: id, markdown: x.dnaMarkdown || "", xray: x });
      const saved = String(res?.id || id);
      if (ctx.getSong?.()?.id === songId) ctx.patchXray?.({ dnaSavedId: saved }, `Saved DNA ${saved}`);
      return saved;
    } finally {
      savingDna = false; syncHeader(); renderXray();
    }
  }

  function xrayPrompt(song) {
    const x = song.xray || {};
    const name = x.sourceTitle || song.title;
    return `Use the X-Ray of "${name}" (${song.key}, ${Math.round(song.bpm)} BPM) to build an original track: keep its energy arc, groove and production secrets, but write a new melody, new chord colours and new lyrics, no copied hooks. Start in a new project.`;
  }

  function renderXray() {
    if (!dom || !dom.xray.open) return;
    const song = ctx.getSong?.();
    const x = song?.xray;
    const box = dom.xray;
    if (!x) { box.close(); return; }
    const a = x.analysis || {};
    const wrap = el("div", "dec-xr");
    const body = el("div", "dec-xray-body");
    body.append(wrap);
    const top = el("header", "dec-xr-head");
    const h = el("h2", "dec-xr-title", x.sourceTitle || song.title);
    const close = button("dec-icon", "", () => box.close()); close.innerHTML = ICON.cross; close.setAttribute("aria-label", "Close");
    top.append(h, close);
    const facts = el("div", "dec-xr-facts");
    facts.append(el("span", "dec-fact", song.key), el("span", "dec-fact", `${Math.round(song.bpm)} BPM`));
    if (a.genre) facts.append(el("span", "dec-fact", a.genre));
    for (const m of a.mood_tags || []) facts.append(el("span", "dec-mood", m));
    const models = el("div", "dec-xr-models");
    for (const [stage, b] of Object.entries(x.modelsUsed || {})) {
      if (!b || b === "off") continue;
      const chip = el("span", "dec-model", backendLabel(b)); chip.dataset.tip = STAGES.find((s) => s.id === stage)?.label || stage; chip.tabIndex = 0;
      models.append(chip);
    }
    wrap.append(top, facts);
    if (models.childElementCount) wrap.append(models);
    if (x.fallbacks?.length || x.warnings?.length) {
      const warn = el("div", "dec-xr-warn");
      for (const f of x.fallbacks || []) {
        const row = el("div", "dec-xr-warn-row", `${STAGES.find((s) => s.id === f.stage)?.label || f.stage}: ${backendLabel(f.from)} -> ${backendLabel(f.to)}`);
        if (f.reason) { row.dataset.tip = f.reason.slice(0, 160); row.tabIndex = 0; }
        warn.append(row);
      }
      for (const w of x.warnings || []) warn.append(el("div", "dec-xr-warn-row", w));
      wrap.append(warn);
    }
    if (a.summary) wrap.append(el("p", "dec-xr-lead", a.summary));
    for (const [k, label] of [["why_it_hits", "Why It Hits"], ["arrangement_arc", "Arrangement Arc"], ["instrumentation", "Instrumentation"], ["production_secrets", "Production Secrets"]]) {
      if (!a[k]) continue;
      const sec = el("section", "dec-xr-block");
      sec.append(el("h3", "", label), el("p", "", a[k]));
      wrap.append(sec);
    }
    const map = (x.sectionsSummary || []).filter((s) => s.chords?.length || s.name);
    if (map.length) {
      const sec = el("section", "dec-xr-block");
      sec.append(el("h3", "", "Chord Map"));
      const grid = el("div", "dec-chordmap");
      for (const s of map) {
        const row = el("div", "dec-chordrow");
        const name = el("span", "dec-chordsec", s.name);
        const energy = el("span", "dec-energy"); energy.style.setProperty("--e", String((s.energy ?? 0) / 100)); energy.dataset.tip = `Energy ${s.energy ?? 0}`;
        const chords = el("span", "dec-chords");
        for (const c of s.chords || []) chords.append(el("span", "dec-chord", c));
        row.append(name, energy, chords);
        grid.append(row);
      }
      sec.append(grid);
      wrap.append(sec);
    }
    const acts = el("footer", "dec-xr-acts");
    const saved = Boolean(x.dnaSavedId);
    const save = button(`btn dec-save${saved ? " saved" : ""}`, "", () => {
      if (saved) return;
      saveCurrentDna().then((id) => ctx.toast?.(`Saved DNA: ${id}`), (e) => ctx.toast?.(String(e?.message || e)));
    });
    save.innerHTML = saved ? `${ICON.check}<span>DNA Saved</span>` : `<span>${savingDna ? "Saving" : "Save DNA"}</span>`;
    save.disabled = savingDna;
    if (saved) save.dataset.tip = x.dnaSavedId;
    const ask = button("btn dec-ask", "Build an original from it", () => {
      const fn = deconstructBridge.askProducer;
      if (!fn) { ctx.toast?.("Open the Producer to continue"); return; }
      box.close(); fn(xrayPrompt(song));
    });
    acts.append(save, ask);
    // Scroll position survives a re-render (Save DNA redraws the sheet).
    const keep = box.querySelector(".dec-xray-body")?.scrollTop || 0;
    box.replaceChildren(body, acts);
    body.scrollTop = keep;
  }

  function openXray() {
    const song = ctx.getSong?.();
    if (!song?.xray) throw new Error("This project has no X-Ray. Deconstruct a track first");
    const d = ensureDom();
    if (!d.xray.open) d.xray.showModal();
    renderXray();
    return "Opened X-Ray";
  }

  // ---------- global guards
  if (typeof window !== "undefined") {
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragleave", (e) => { if (!e.relatedTarget && !dom?.drop.classList.contains("armed")) { clearTimeout(dropHideTimer); dropHideTimer = setTimeout(hideDrop, 60); } });
    window.addEventListener("keydown", (e) => { if (e.key === "Escape" && dom?.drop.classList.contains("armed")) hideDrop(); });
    window.addEventListener("beforeunload", (e) => {
      if (!active()) return;
      e.preventDefault();
      e.returnValue = "Track deconstruction is still running. Leave anyway?";
      return e.returnValue;
    });
  }

  const controller = {
    start, startLocalLite, cancel, openPicker, openXray, saveCurrentDna, resume, mountHeader, syncHeader,
    pickLocalLite: () => { ensureDom().liteInput.click(); return "Opened Local Lite"; },
    isActive: active,
    get job() { return job ? { id: job.id, title: job.title, phase: job.phase, pct: job.progress?.pct ?? null } : null; },
    manifest: () => deconstructManifest({ caps: ctx.getCaps?.() || {}, deconstructActive: active(), xray: ctx.getSong?.()?.xray || null }),
  };
  deconstructBridge.controller = controller;
  return controller;
}
