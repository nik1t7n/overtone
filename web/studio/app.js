import { api, ApiError, SAMPLE_RATE as SR, isSettled, hasOwnScore, fmtTime } from "./api.js";
import { Player } from "./player.js";
import { PianoRoll } from "./roll.js";
import { fromABC, emptyModel } from "./abc.js";
import { sound, INSTRUMENTS, INSTRUMENT_CATEGORIES, INSTRUMENT_MAP, normalizeInstrument } from "./sound.js";
import { MELODY_MOODS } from "./presets.js";
import { createVibe } from "./vibe.js";
import { createAssistant } from "./assistant.js";
import { buildUiManifest } from "./manifest.js";
import { createOnboarding } from "./onboarding.js";
import { encodeWav, isStandalone } from "./stems.js";
import { meterBeats, totalBars, keyToAbc, isStem, isDrums } from "./song_ir.js";

// One screen in two grades. Vibe (default): the song as one Energy Wave with instrument tiles. Studio: the multitrack
// lanes with the master bus strip, the Piano Roll and Cover. The left sidebar is the track library, the Producer runs
// down the right side, and the topbar carries the mode, the transport and the Before / vN compare.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick) => { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; return b; };
const ICON_PLAY = '<svg viewBox="0 0 20 20" width="14" height="14"><path d="M6 4.2v11.6L15.6 10 6 4.2Z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 20 20" width="14" height="14"><rect x="5.2" y="4.2" width="3.3" height="11.6" rx="1" fill="currentColor"/><rect x="11.5" y="4.2" width="3.3" height="11.6" rx="1" fill="currentColor"/></svg>';
const ICON_MORE = '<svg viewBox="0 0 20 20" width="16" height="16"><circle cx="5" cy="10" r="1.4" fill="currentColor"/><circle cx="10" cy="10" r="1.4" fill="currentColor"/><circle cx="15" cy="10" r="1.4" fill="currentColor"/></svg>';
const STAGES = { plan: "Planning", abc: "Score", music: "Rendering" };
const app = document.querySelector(".app");

const state = {
  items: new Map(), order: [], more: false, offset: 0, query: "",
  drawer: null,                // id shown in Track Info
  active: null,                // the library track the Vibe project was opened from
  details: new Map(),
  coverReady: false,           // the Studio can transcribe audio without a score of its own
  coverFor: null,              // track the Cover dialog is for
  hydrating: true,
  stems: false,                // the Studio can split stems (from /api/vibe/capabilities)
  standalone: false,           // no audio engine: the WebAudio DAW and the AI producer only
  sidebarOpen: true,
  rollOpen: false,
  editingLayerId: null,        // the Vibe layer the Piano Roll edits
  mode: "vibe",                // "vibe" | "studio"
  studioView: "tracks",        // "tracks" | "piano" | "cover"
};

// ---------- storage & URL state
const LS = {
  drafts: "studio.drafts.v1",
  player: "studio.player.v1",
  cache: "studio.cache.v1",
  sidebar: "studio.sidebar.open",
  layout: "studio.layout.v1",
  mode: "studio.mode",
};
const loadJSON = (k, fallback = null) => {
  try { const raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
};
const saveJSON = (k, val) => {
  try { localStorage.setItem(k, JSON.stringify(val)); } catch {}
};

function readUrl() {
  const sp = new URLSearchParams(location.search);
  return {
    track: sp.get("track") || sp.get("session") || null,
    score: sp.get("score") || null,
    q: sp.get("q") || "",
    branch: sp.get("branch") || null,
    v: sp.get("v") || null,
    view: sp.get("view") || null,
    mode: sp.get("mode") || null,
  };
}

function buildUrl() {
  const sp = new URLSearchParams();
  const { branch, v } = vibe.urlParams();
  if (v) { sp.set("branch", branch); sp.set("v", v); }
  if (state.mode === "studio") sp.set("mode", "studio");
  if (state.rollOpen) sp.set("view", "piano");
  else if (state.mode === "studio" && state.studioView === "cover") sp.set("view", "cover");
  if (state.drawer) sp.set("track", state.drawer);
  if (state.query) sp.set("q", state.query);
  const qs = sp.toString();
  return qs ? `${location.pathname}?${qs}` : location.pathname;
}

function syncUrl({ push = false } = {}) {
  if (state.hydrating) return;
  const next = buildUrl();
  if (next === location.pathname + location.search) return;
  try { if (push) history.pushState(null, "", next); else history.replaceState(null, "", next); } catch {}
}

let draftTimer, cacheSaveTimer, playerSaveTimer;
function scheduleDraftSave() {
  if (state.hydrating) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDrafts, 200);
}
function flushDrafts() {
  saveJSON(LS.drafts, { coverCaption: $("cover-caption").value, coverKeepLyrics: $("cover-keep-lyrics").checked, coverLyrics: $("cover-lyrics").value,
    coverStrength: Number($("cover-strength").value), melodyCaption: $("melody-caption").value });
}
function schedulePlayerSave() {
  if (state.hydrating) return;
  clearTimeout(playerSaveTimer);
  playerSaveTimer = setTimeout(flushPlayer, 400);
}
function flushPlayer() { saveJSON(LS.player, { volume: player.volume }); }
function scheduleCacheSave() {
  clearTimeout(cacheSaveTimer);
  cacheSaveTimer = setTimeout(flushCache, 350);
}
function flushCache() {
  const sessions = state.order.slice(0, 80).map((id) => {
    const it = state.items.get(id); if (!it) return null;
    const { live, ...plain } = it;
    return plain;
  }).filter(Boolean);
  const details = {};
  for (const s of sessions) if (isSettled(s.status) && state.details.has(s.id)) details[s.id] = state.details.get(s.id);
  saveJSON(LS.cache, { sessions, details, coverReady: state.coverReady, savedAt: Date.now() });
}
function flushAllState() {
  if (state.hydrating) return;
  flushDrafts(); flushPlayer(); flushCache();
  vibe.commitRollEdits();
}
window.addEventListener("pagehide", flushAllState);
window.addEventListener("beforeunload", flushAllState);

// ---------- toast
let toastTimer;
function toast(message) {
  const t = $("toast"); t.textContent = message; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}
const failed = (e) => toast(e instanceof ApiError ? `Studio error: ${e.message}`
  : state.standalone && e instanceof TypeError ? ENGINE_HINT : String(e?.message || "Cannot reach studio"));
const ENGINE_HINT = "Connect a local audio engine to render & split stems";
const LLM_HINT = "Set ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or install Claude/Codex CLI to enable the AI producer";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const typing = (t) => t?.closest?.("input, textarea, select, [contenteditable], dialog");

// ---------- theme (shared between expanded sidebar footer & collapsed left rail)
function toggleTheme(want = null) {
  const next = want === "dark" || want === "light" ? want : (document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("studio.theme", next); } catch {}
  roll?.draw(); vibe?.redraw();
  return next;
}
$("theme").onclick = () => toggleTheme();
if ($("theme-rail")) $("theme-rail").onclick = () => toggleTheme();

// Chips that write an English phrase into a description box. A chip replaces the phrase it wrote before; typed text stays.
function phraseChips(host, options, textarea, { place = "start" } = {}) {
  let current = "";
  const buttons = options.map((o) => {
    const b = btn("chip", o.label); b.setAttribute("aria-pressed", "false");
    b.onclick = () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      for (const x of buttons) x.setAttribute("aria-pressed", "false");
      b.setAttribute("aria-pressed", String(on));
      apply(on ? o.phrase : "");
      scheduleDraftSave();
    };
    host.append(b);
    return b;
  });
  function apply(phrase) {
    let text = textarea.value.trim();
    if (current && text.includes(current)) text = text.replace(current, phrase);
    else if (phrase) text = place === "start" ? [phrase, text].filter(Boolean).join(", ") : [text, phrase].filter(Boolean).join(", ");
    textarea.value = text.replace(/(,\s*){2,}/g, ", ").replace(/^\s*,\s*|\s*,\s*$/g, "");
    current = phrase;
  }
  return { apply };
}

// ---------- Nornwave dual-rail sidebars, drag resizers & left Projects list
const PROJ_COLORS = ["var(--layer-1)", "var(--layer-2)", "var(--layer-3)", "var(--layer-4)", "var(--layer-5)", "var(--layer-6)"];
let sbTab = "songs"; // "songs" | "renders" (renders tab only shown when audio backend is connected)

function setSidebarTab(tab) {
  sbTab = tab === "renders" && !state.standalone ? "renders" : "songs";
  if ($("sb-tab-songs")) $("sb-tab-songs").setAttribute("aria-selected", String(sbTab === "songs"));
  if ($("sb-tab-renders")) $("sb-tab-renders").setAttribute("aria-selected", String(sbTab === "renders"));
  if ($("sb-songs-wrap")) $("sb-songs-wrap").hidden = sbTab !== "songs";
  if ($("sb-renders-wrap")) $("sb-renders-wrap").hidden = sbTab !== "renders";
  $("search").placeholder = sbTab === "renders" ? "Search renders..." : "Search songs...";
}
if ($("sb-tab-songs")) $("sb-tab-songs").onclick = () => { setSidebarTab("songs"); renderProjects(); };
if ($("sb-tab-renders")) $("sb-tab-renders").onclick = () => { setSidebarTab("renders"); loadLibrary(); };

function setSidebar(open, { save = true } = {}) {
  state.sidebarOpen = open;
  app.classList.toggle("sb-open", open);
  $("sb-toggle").setAttribute("aria-expanded", String(open));
  if (save) try { localStorage.setItem(LS.sidebar, open ? "1" : "0"); } catch {}
  requestAnimationFrame(() => { vibe?.redraw(); roll?.layout(); });
}
$("sb-toggle").onclick = () => setSidebar(false);
if ($("sb-rail-open")) $("sb-rail-open").onclick = () => setSidebar(true);
if ($("sb-rail-search")) $("sb-rail-search").onclick = () => { setSidebar(true); setTimeout(() => $("search").focus(), 140); };
const startNewSong = () => { closeRoll(); vibe.act.newBranch(); state.active = null; refreshRows(); renderProjects(); };
$("sb-new").onclick = startNewSong;
if ($("sb-rail-new")) $("sb-rail-new").onclick = startNewSong;

// Panel resizers (Nornwave PanelResizer: drag to resize, keyboard arrows, double-click resets)
function loadLayoutWidths() {
  const saved = loadJSON(LS.layout) || {};
  const lw = Math.round(Math.min(360, Math.max(200, Number(saved.left) || 252)));
  const rw = Math.round(Math.min(540, Math.max(300, Number(saved.right) || 380)));
  app.style.setProperty("--sb-w", `${lw}px`);
  app.style.setProperty("--as-w", `${rw}px`);
}
function saveLayoutWidth(side, val) {
  const saved = loadJSON(LS.layout) || {};
  saved[side] = val;
  saveJSON(LS.layout, saved);
}
function bindPanelResizer(handle, cssVar, side, min, max, fallback) {
  if (!handle) return;
  const sign = side === "left" ? 1 : -1;
  const applyW = (w) => {
    const clamped = Math.round(Math.min(max, Math.max(min, w)));
    app.style.setProperty(cssVar, `${clamped}px`);
    handle.setAttribute("aria-valuenow", String(clamped));
    saveLayoutWidth(side, clamped);
    requestAnimationFrame(() => { vibe?.redraw(); roll?.layout(); });
  };
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = parseFloat(getComputedStyle(app).getPropertyValue(cssVar)) || fallback;
    app.classList.add("is-resizing"); handle.classList.add("active");
    const move = (ev) => applyW(startW + sign * (ev.clientX - startX));
    const up = () => {
      app.classList.remove("is-resizing"); handle.classList.remove("active");
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
  handle.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
    if (!step) return;
    e.preventDefault();
    const cur = parseFloat(getComputedStyle(app).getPropertyValue(cssVar)) || fallback;
    applyW(cur + sign * step);
  });
  handle.addEventListener("dblclick", () => applyW(fallback));
}
loadLayoutWidths();
bindPanelResizer($("resize-left"), "--sb-w", "left", 200, 360, 252);
bindPanelResizer($("resize-right"), "--as-w", "right", 300, 540, 380);

let vibe = null;
let assistant = null;

function renderProjects() {
  const host = $("proj-list"), dots = $("sb-rail-dots");
  if (!host || !vibe) return;
  const q = $("search").value.trim().toLowerCase();
  const list = vibe.projects();
  host.replaceChildren();
  if (dots) dots.replaceChildren();
  const todayStr = new Date().toDateString();
  let lastGroup = "";
  let shown = 0;
  list.forEach((p, i) => {
    const color = PROJ_COLORS[i % PROJ_COLORS.length];
    if (dots && i < 10) {
      const d = btn(`rail-btn${p.active ? " active" : ""}`, "", () => { closeRoll(); vibe.openProject(p.id); });
      d.dataset.tip = p.title;
      d.setAttribute("aria-label", p.title);
      const m = el("span", "rail-dot-mark"); m.style.background = color;
      d.append(m);
      dots.append(d);
    }
    if (q && !`${p.title} ${p.key} ${p.bpm}`.toLowerCase().includes(q)) return;
    shown++;
    const group = (!p.updatedAt || new Date(p.updatedAt).toDateString() === todayStr) ? "Today" : "Earlier";
    if (group !== lastGroup) { lastGroup = group; host.append(el("div", "proj-group", group)); }
    const row = el("div", `proj-row${p.active ? " active" : ""}`);
    row.tabIndex = 0;
    const dot = el("span", "proj-dot"); dot.style.background = color;
    const info = el("div", "proj-info");
    const nameEl = el("span", "proj-name", p.title);
    const metaParts = [`${p.bpm} BPM`, p.key.replace(/ (\w)/, (m, c) => ` ${c.toUpperCase()}`)];
    if (p.versionCount > 0) metaParts.push(`${p.versionCount}v`);
    info.append(nameEl, el("span", "proj-meta", metaParts.join(" · ")));
    const acts = el("span", "proj-acts");
    const ren = btn("proj-mini", "✎", (e) => {
      e.stopPropagation();
      const field = el("input", "proj-rename");
      field.value = p.title; field.maxLength = 60;
      nameEl.replaceWith(field); field.focus(); field.select();
      let done = false;
      const finish = (ok) => { if (done) return; done = true; if (ok && field.value.trim()) vibe.renameProject(p.id, field.value); else renderProjects(); };
      field.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); finish(true); } else if (ev.key === "Escape") { ev.preventDefault(); finish(false); } ev.stopPropagation(); };
      field.onblur = () => finish(true);
    });
    ren.title = "Rename song";
    const dup = btn("proj-mini", "⧉", (e) => { e.stopPropagation(); closeRoll(); vibe.duplicateProject(p.id); });
    dup.title = "Duplicate song";
    const del = btn("proj-mini danger", "✕", (e) => {
      e.stopPropagation();
      if (list.length <= 1 && p.layerCount > 0 && !confirm(`Delete "${p.title}" and start a blank song?`)) return;
      closeRoll(); vibe.deleteProject(p.id);
    });
    del.title = "Delete song";
    acts.append(ren, dup, del);
    row.append(dot, info, acts);
    row.onclick = () => { if (!p.active) { closeRoll(); vibe.openProject(p.id); } };
    row.onkeydown = (e) => { if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); if (!p.active) { closeRoll(); vibe.openProject(p.id); } } };
    host.append(row);
  });
  if (!shown) host.append(el("div", "empty", q ? "No matching songs" : "No songs yet"));
}

async function startSongs(request) {
  try {
    const reply = await request();
    const ids = reply.batch?.length ? reply.batch : [reply.id];
    for (const id of [...ids].reverse()) {
      upsert({ id, title: id === reply.id ? reply.song?.title : "", caption: reply.options?.caption || "", status: reply.status,
        seconds: 0, cover: `/api/sessions/${id}/cover?v=draft`, live: { stage: reply.status === "queued" ? "queued" : "plan", frontier: 0 } }, true);
      watch(id);
    }
    list.parentElement.scrollTop = 0;
    return reply;
  } catch (e) { failed(e); return null; }
}

// ---------- library
const list = $("tracks");
const rows = new Map();

function upsert(item, atTop = false) {
  const old = state.items.get(item.id);
  const merged = old ? { ...old, ...item, live: item.live || old.live } : item;
  state.items.set(item.id, merged);
  if (!state.order.includes(item.id)) atTop ? state.order.unshift(item.id) : state.order.push(item.id);
  renderRow(merged);
  return merged;
}
const refreshRows = () => { for (const id of state.order) { const it = state.items.get(id); if (it) renderRow(it); } };

function standaloneLibrary() {
  state.order = []; rows.clear(); state.offset = 0; state.more = false;
  $("more").hidden = true;
  list.replaceChildren(el("li", "empty hint", ENGINE_HINT));
}

async function loadLibrary({ append = false } = {}) {
  if (state.standalone) { standaloneLibrary(); return; }
  try {
    const page = await api.list({ q: state.query, offset: append ? state.offset : 0 });
    if (!append) {
      const live = state.order.filter((id) => state.items.get(id)?.live && !isSettled(state.items.get(id).status));
      state.order = [...live]; list.replaceChildren(); rows.clear();
      for (const id of live) renderRow(state.items.get(id));
      state.offset = 0;
    }
    for (const s of page.sessions) upsert({ ...s, live: state.items.get(s.id)?.live });
    state.offset += page.sessions.length; state.more = page.more;
    $("more").hidden = !page.more;
    if (!state.order.length) list.replaceChildren(el("li", "empty", state.query ? "No matches" : "No tracks yet"));
    if (!state.query && !append) scheduleCacheSave();
    if (state.mode === "studio" && state.studioView === "cover") renderCoverPanel();
    if (!state.stems) vibe.refreshCaps();
    prefetchDetails(page.sessions.map((s) => s.id));
  } catch (e) { failed(e); }
}
$("more").onclick = () => loadLibrary({ append: true });
let searchTimer;
$("search").oninput = () => {
  if (sbTab === "songs") { renderProjects(); return; }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = $("search").value.trim(); syncUrl(); loadLibrary(); }, 220);
};

// Whether a song has a score comes from its options; fetch only uncached ones.
async function prefetchDetails(ids) {
  const queue = ids.filter((id) => !state.details.has(id));
  if (!queue.length) return;
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try { await detailOf(id); const item = state.items.get(id); if (item) renderRow(item); } catch {}
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  scheduleCacheSave();
}

async function detailOf(id, fresh = false) {
  if (!fresh && state.details.has(id)) return state.details.get(id);
  const d = await api.session(id);
  state.details.set(id, d);
  return d;
}

const playable = (item) => (item.live ? item.live.frontier > 0 : item.seconds > 0);
const rendering = (item) => Boolean(item.live && !isSettled(item.status));
const finished = (item) => item.status === "complete" && item.seconds > 0 && !rendering(item);
const hasNotes = (item) => isSettled(item.status) && item.status !== "failed" && hasOwnScore(state.details.get(item.id)?.options);
const canOpenNotes = (item) => hasNotes(item) || (state.coverReady && finished(item));

function renderRow(item) {
  if (!state.order.includes(item.id)) return;
  let li = rows.get(item.id);
  if (!li) {
    li = el("li", "trk"); li.dataset.id = item.id; li.tabIndex = 0;
    li.innerHTML = '<div class="art"><img alt=""><button class="ov" type="button" aria-label="Play"></button></div><div class="t-title"></div><div class="t-meta"></div><button class="t-more" type="button" aria-label="Track actions" aria-haspopup="menu"></button><div class="prog" hidden><i></i></div>';
    li.querySelector(".t-more").innerHTML = ICON_MORE;
    li.onclick = (e) => {
      if (e.target.closest(".ov")) { e.stopPropagation(); playItem(item.id); return; }
      if (e.target.closest(".t-more")) { e.stopPropagation(); openRowMenu(item.id, e.target.closest(".t-more")); return; }
      openRow(item.id);
    };
    li.onkeydown = (e) => { if (e.target === li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openRow(item.id); } };
    rows.set(item.id, li);
    list.querySelector(".empty")?.remove();
  }
  const idx = state.order.indexOf(item.id);
  if (list.children[idx] !== li) list.insertBefore(li, list.children[idx] || null);
  const img = li.querySelector("img");
  if (item.cover && img.getAttribute("src") !== item.cover) img.src = item.cover;
  const title = item.title || "Untitled";
  li.querySelector(".t-title").textContent = title;
  li.title = title;
  const meta = li.querySelector(".t-meta");
  const live = rendering(item);
  li.classList.toggle("failed", item.status === "failed");
  li.classList.toggle("live", live);
  if (live) {
    const stage = item.status === "queued" ? "Queued" : item.status === "paused" ? "Paused" : STAGES[item.live.stage] || "Planning";
    meta.textContent = `${stage} · ${Math.round(progressOf(item) * 100)}%`;
  } else meta.textContent = item.status === "failed" ? "Failed" : item.seconds ? fmtTime(item.seconds) : hasNotes(item) ? "Notes" : "";
  const ov = li.querySelector(".ov");
  ov.disabled = !playable(item);
  const isCurrent = player.track?.id === item.id;
  li.classList.toggle("playing", isCurrent && player.playing);
  ov.innerHTML = isCurrent && player.playing ? ICON_PAUSE : ICON_PLAY;
  ov.setAttribute("aria-label", isCurrent && player.playing ? "Pause" : "Play");
  li.setAttribute("aria-current", String(state.active === item.id || state.drawer === item.id));
  syncProgress(item, li);
}

// The 2px bar under a row: the render's progress while it runs, the preview position while it plays.
function syncProgress(item, li = rows.get(item.id)) {
  if (!li) return;
  const prog = li.querySelector(".prog");
  const isCurrent = player.track?.id === item.id && (player.playing || player.pos > 0);
  const frac = rendering(item) ? progressOf(item) : isCurrent && player.span ? player.pos / player.span : null;
  prog.hidden = frac == null;
  if (frac != null) prog.firstChild.style.width = `${(Math.min(1, frac) * 100).toFixed(1)}%`;
}

const fileName = (item, ext) => `${(item.title || "track").replace(/[\\/:*?"<>|]+/g, " ").trim()}.${ext}`;

function progressOf(item) {
  const l = item.live; if (!l) return 0;
  if (item.status === "queued") return 0.02;
  if (l.frontier && l.duration) return 0.3 + 0.7 * Math.min(1, l.frontier / SR / l.duration);
  return { plan: 0.06, abc: 0.18, music: 0.3 }[l.stage] || 0.04;
}

// A row click opens the track in the workspace: finished audio opens as 6 synced stems, notes-only opens its editable notes.
async function openRow(id) {
  const item = state.items.get(id); if (!item) return;
  if (state.active === id && !rendering(item)) { closeRoll(); renderRow(item); return; }
  try {
    if (finished(item)) {
      await vibe.refreshCaps();
      if (state.stems) await openInVibe(id);
      else openDrawer(id);
    } else if (hasNotes(item)) {
      await importScoreToVibe(id);
    } else {
      openDrawer(id);
    }
  } catch (e) { failed(e); }
}

// ---------- row menu
const rowMenu = el("div", "popover vb-menu row-menu"); rowMenu.setAttribute("popover", ""); rowMenu.setAttribute("role", "menu");
document.body.append(rowMenu);
function openRowMenu(id, anchor) {
  const item = state.items.get(id); if (!item) return;
  rowMenu.replaceChildren();
  const add = (label, fn) => {
    const b = btn("vb-menu-item", label, () => { rowMenu.hidePopover(); Promise.resolve().then(fn).catch(failed); });
    b.setAttribute("role", "menuitem"); rowMenu.append(b);
  };
  const done = finished(item);
  if (canOpenNotes(item)) add("Open Notes", () => openNotes(id));
  if (done && state.stems) add("Split 6 Stems", () => openInVibe(id));
  if (canOpenNotes(item) && vibe.ir.layers.length) add("Add Notes to Current", () => importScoreToVibe(id, { append: true }));
  if (done && !state.standalone) add("Make Cover...", () => openCoverDialog(id));
  if (done) {
    const a = el("a", "vb-menu-item", "Download MP3"); a.href = `/api/sessions/${id}/mp3`; a.download = fileName(item, "mp3"); a.setAttribute("role", "menuitem");
    a.onclick = () => rowMenu.hidePopover();
    rowMenu.append(a);
  }
  add("Track Info", () => openDrawer(id));
  anchor.setAttribute("aria-expanded", "true");
  rowMenu.showPopover();
  const r = anchor.getBoundingClientRect();
  const top = r.bottom + 4 + rowMenu.offsetHeight > innerHeight - 8 ? r.top - 4 - rowMenu.offsetHeight : r.bottom + 4;
  rowMenu.style.top = `${Math.max(8, top)}px`;
  rowMenu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - rowMenu.offsetWidth - 8))}px`;
  rowMenu.addEventListener("toggle", (e) => { if (e.newState === "closed") anchor.setAttribute("aria-expanded", "false"); }, { once: true });
}

// ---------- live generation
const watching = new Set();
async function watch(id) {
  if (watching.has(id)) return;
  watching.add(id);
  let since = 0;
  for (;;) {
    let page;
    try { page = await api.events(id, since); } catch { await sleep(1500); continue; }
    const item = state.items.get(id) || upsert({ id, title: "", status: page.status, seconds: 0, cover: `/api/sessions/${id}/cover?v=draft`, live: { stage: "plan", frontier: 0 } }, true);
    const live = item.live ||= { stage: "plan", frontier: 0 };
    for (const e of page.events) {
      since = e.seq;
      if (e.event === "metadata") { live.duration = e.metadata?.duration; live.meta = e.metadata; }
      else if (e.event === "lm_progress" && STAGES[e.stage]) live.stage = e.stage;
      else if (e.event === "audio") { live.frontier = e.end; live.stage = "music"; }
      else if (e.event === "abc" || e.event === "abc_final") live.abc = e.text;
      else if (e.event === "error") live.error = e.message;
    }
    item.status = page.status;
    if (player.track?.id === id) {
      if (live.duration) player.setExpected(live.duration);
      player.setFrontier(live.frontier, isSettled(page.status));
    }
    live.onUpdate?.(item);
    renderRow(item);
    if (state.drawer === id) updateDrawerLive(item);
    if (isSettled(page.status)) {
      watching.delete(id);
      try {
        const s = await detailOf(id, true);
        item.title = s.song?.title || item.title;
        item.cover = s.song?.cover || item.cover;
        item.caption = s.options?.caption || item.caption;
      } catch {}
      item.seconds = live.frontier / SR;
      if (page.status === "failed") toast(live.error ? `Failed: ${live.error}` : "Generation failed");
      renderRow(item);
      if (state.drawer === id) renderDrawer();
      return;
    }
    await sleep(page.events.length >= 256 ? 0 : 700);
  }
}

// ---------- library preview: plays from the row cover; Vibe playback and preview never sound together
const player = new Player(onPlayerState);
player.onError = () => toast("Failed to load audio");
let lastRowSync = { id: null, playing: null };
function onPlayerState(p) {
  if (lastRowSync.id !== p.track?.id || lastRowSync.playing !== p.playing) {
    const prev = lastRowSync.id;
    lastRowSync = { id: p.track?.id, playing: p.playing };
    for (const id of new Set([prev, p.track?.id])) if (id && state.items.get(id)) renderRow(state.items.get(id));
    const dp = document.querySelector("#drawer-body [data-act='play']");
    if (dp) dp.innerHTML = (p.track?.id === state.drawer && p.playing ? ICON_PAUSE + "Pause" : ICON_PLAY + "Play");
    if (p.playing) vibe.act.stop();
  }
  const it = p.track && state.items.get(p.track.id);
  if (it) syncProgress(it);
}

function playItem(id) {
  const item = state.items.get(id);
  if (!item || !playable(item)) return;
  if (player.track?.id === id) { player.toggle(); return; }
  const frontier = item.live?.frontier || Math.round(item.seconds * SR);
  player.load({ id, frontier, complete: !rendering(item), expected: item.live?.duration || item.seconds });
  player.play();
}

// ---------- keyboard
document.addEventListener("keydown", (e) => {
  const mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
  if (mod && e.code === "KeyB") { e.preventDefault(); setSidebar(!state.sidebarOpen); return; }
  if (e.key === "Escape") {
    if (state.drawer) { closeDrawer(); return; }
    if (state.rollOpen && !typing(e.target) && !document.querySelector(":popover-open, dialog[open]")) { closeRoll(); return; }
  }
  // Spacebar while a sound picker is open: a short phrase on that sound in the song's own key and tempo.
  if (e.code === "Space" && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if ($("inst-dialog")?.open && !e.target.closest?.("input, textarea, select")) {
      e.preventDefault();
      const v = rollModel.voices[roll?.activeVoice ?? 0];
      vibe.previewInstrumentInContext(instPreviewId, { layerId: v?.vibeLayerId || null });
      return;
    }
    if ($("fx-pop")?.matches(":popover-open") && !typing(e.target) && vibe.previewOpenLayer()) { e.preventDefault(); return; }
  }
  if (typing(e.target)) return;
  // Tab flips Before / vN without touching playback (only when this version has one before it).
  if (e.key === "Tab" && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !document.querySelector("dialog[open]") && vibe.canCompare()) {
    e.preventDefault(); vibe.toggleAb(); return;
  }
  if (state.rollOpen && roll && !document.querySelector(":popover-open")) { if (roll.key(e)) return; }
  // DAW mix & transport shortcuts (work in any keyboard layout via e.code when not typing or in Piano Roll).
  if (!state.rollOpen && !e.metaKey && !e.ctrlKey && !e.repeat && !document.querySelector("dialog[open], :popover-open")) {
    if (e.code === "Digit0" || e.key === "Home") { if (vibe.rewind()) { e.preventDefault(); return; } }
    if (/^Digit[1-9]$/.test(e.code)) {
      const idx = Number(e.code.slice(5)) - 1;
      const ok = e.altKey ? vibe.soloLayer(idx, { additive: e.shiftKey }) : vibe.toggleLayerMute(idx);
      if (ok) { e.preventDefault(); return; }
    }
    if (e.code === "KeyS" && !e.altKey && !e.shiftKey && vibe.clearSolo()) { e.preventDefault(); return; }
    if (e.code === "KeyM" && !e.altKey && !e.shiftKey && vibe.resetMix()) { e.preventDefault(); return; }
  }
  if (e.code !== "Space" || e.repeat || e.target.closest?.("button, a")) return;
  e.preventDefault();
  vibe.toggle();
});
document.addEventListener("keyup", (e) => { if (state.rollOpen && roll) roll.keyUp(e); });

// ---------- Track Info
function openDrawer(id, { push = true } = {}) {
  state.drawer = id;
  $("drawer").hidden = false; $("backdrop").hidden = false;
  refreshRows();
  syncUrl({ push });
  renderDrawer();
}
function closeDrawer({ sync = true } = {}) {
  if (!state.drawer) return;
  state.drawer = null; $("drawer").hidden = true; $("backdrop").hidden = true;
  refreshRows();
  if (sync) syncUrl();
}
$("drawer-close").onclick = () => closeDrawer();
$("backdrop").onclick = () => closeDrawer();

async function renderDrawer() {
  const id = state.drawer, body = $("drawer-body");
  const item = state.items.get(id);
  body.replaceChildren();
  if (!item) return;
  const img = el("img", "dr-cover"); img.alt = ""; img.src = item.cover || "";
  const title = el("h2", "dr-title", item.title || "Untitled");
  const facts = el("div", "dr-facts"); facts.id = "dr-facts";
  const actions = el("div", "dr-actions"); actions.id = "dr-actions";
  const retakeHost = el("div"); retakeHost.id = "retake-host";
  body.append(img, title, facts, actions, retakeHost);
  let detail = null;
  try { detail = await detailOf(id); } catch (e) { failed(e); }
  if (state.drawer !== id) return;
  const o = detail?.options || {};
  let meta = item.live?.meta;
  if (!meta && detail) {
    try { meta = (await api.events(id, 0)).events.find((e) => e.event === "metadata")?.metadata; } catch {}
    if (state.drawer !== id) return;
  }
  const settled = isSettled(item.status);
  if (!settled) updateDrawerLive(item);
  else {
    const f = [];
    if (item.seconds > 0) f.push(fmtTime(item.seconds));
    if (meta?.bpm || o.bpm) f.push(`${meta?.bpm || o.bpm} BPM`);
    if (meta?.keyscale || o.keyscale) f.push(meta?.keyscale || o.keyscale);
    if (meta?.timesignature || o.timesignature) f.push(`${meta?.timesignature || o.timesignature}/4`);
    facts.replaceChildren(...f.map((x) => el("span", "", x)));
  }
  if (playable(item) && !actions.querySelector("[data-act='play']")) actions.append(playButton(id));
  if (settled && item.seconds > 0) {
    for (const fmt of ["mp3", "flac"]) { const a = el("a", "btn", `Download ${fmt.toUpperCase()}`); a.href = `/api/sessions/${id}/${fmt}`; a.download = fileName(item, fmt); actions.append(a); }
    if (!state.standalone) actions.append(btn("btn", "Make Cover", () => { closeDrawer(); openCoverDialog(id); }));
    if (!o.upload) actions.append(btn("btn", "Retake Ending", () => toggleRetake(item)));
    if (state.stems) actions.append(btn("btn", "Split Stems", () => openInVibe(id).catch(failed)));
  }
  if (canOpenNotes(item)) actions.append(btn("btn", "Open Notes", () => openNotes(id).catch(failed)));
  if (!settled) actions.append(btn("btn", "Stop", async () => { try { await api.control(id, "stop"); } catch (e) { failed(e); } }));
  if (o.lyrics) {
    const sec = el("section", "dr-sec"); sec.append(el("h3", "", "Lyrics"));
    const pre = el("pre", "lyrics-view");
    for (const line of o.lyrics.split("\n")) {
      if (/^\s*\[.*\]\s*$/.test(line)) pre.append(el("span", "sect", line.trim()), "\n"); else pre.append(line + "\n");
    }
    sec.append(pre); body.append(sec);
  }
  const desc = o.caption || item.caption;
  if (desc) { const sec = el("section", "dr-sec"); sec.append(el("h3", "", "Style"), el("p", "caption-view", desc)); body.append(sec); }
}

function playButton(id) {
  const b = btn("btn primary", "", () => playItem(id)); b.dataset.act = "play";
  b.innerHTML = player.track?.id === id && player.playing ? ICON_PAUSE + "Pause" : ICON_PLAY + "Play";
  return b;
}

function updateDrawerLive(item) {
  const facts = $("dr-facts"); if (!facts) return;
  const l = item.live || {};
  const parts = [item.status === "queued" ? "Queued" : STAGES[l.stage] || "Planning"];
  if (l.frontier) parts.push(fmtTime(l.frontier / SR) + (l.duration ? ` / ${fmtTime(l.duration)}` : ""));
  if (l.meta?.bpm) parts.push(`${l.meta.bpm} BPM`);
  if (l.meta?.keyscale) parts.push(l.meta.keyscale);
  facts.replaceChildren(...parts.map((f) => el("span", "", f)));
  const actions = $("dr-actions");
  if (actions && playable(item) && !actions.querySelector("[data-act='play']")) actions.prepend(playButton(item.id));
}

function toggleRetake(item) {
  const host = $("retake-host");
  if (host.firstChild) { host.replaceChildren(); return; }
  const total = item.seconds;
  const start = player.track?.id === item.id && player.pos > 1 ? player.pos : total * 0.66;
  const box = el("div", "retake-box");
  const range = el("input"); range.type = "range"; range.min = "1"; range.max = String(Math.max(1, Math.floor(total - 1))); range.step = "0.5"; range.value = String(Math.floor(start));
  range.setAttribute("aria-label", "Retake start point");
  const val = el("span", "val", fmtTime(Number(range.value)));
  range.oninput = () => { val.textContent = fmtTime(Number(range.value)); };
  const go = btn("btn primary", "Retake from here");
  go.onclick = async () => {
    go.disabled = true;
    const r = await startSongs(() => api.retake(item.id, { seconds: Number(range.value), seed: Math.floor(Math.random() * 2 ** 31) }));
    go.disabled = false;
    if (r) openDrawer(r.id);
  };
  box.append(val, range, go);
  host.append(box);
}

// ---------- Cover dialog: a finished track re-made in a new style. With ACE-Step Cover on the engine it works from
// the track's audio (new lyrics, melody strength); otherwise ACE Music re-sings it over its own score.
const syncCoverFields = () => {
  $("cover-lyrics").hidden = $("cover-keep-lyrics").checked;
  $("cover-strength-row").hidden = !vibe.caps?.cover;
  $("v-cover-strength").textContent = Number($("cover-strength").value).toFixed(2);
};
// The Cover form lives in the dialog and, in Studio · Cover, inline under a track picker: one form, moved between them.
const coverBody = $("cover-dialog").querySelector(".modal-body");
function renderCoverPanel() {
  const sel = $("cover-source"), none = $("cover-none");
  const done = state.order.map((id) => state.items.get(id)).filter((it) => it && finished(it));
  sel.replaceChildren(...done.map((it) => new Option(it.title || "Untitled", it.id)));
  const ok = !state.standalone && done.length > 0;
  sel.closest("label").hidden = !ok;
  none.hidden = ok;
  none.textContent = state.standalone ? "Connect a local audio engine to make covers" : "Finished tracks from the library can be covered here";
  if (!ok) { coverBody.hidden = true; return; }
  if (!done.some((it) => it.id === state.coverFor)) state.coverFor = done[0].id;
  sel.value = state.coverFor;
  coverBody.hidden = false;
  $("cp-inner").append(coverBody);
  syncCoverFields();
}
$("cover-source").onchange = () => { state.coverFor = $("cover-source").value; };
$("cover-dialog").addEventListener("close", () => { if (state.mode === "studio" && state.studioView === "cover") renderCoverPanel(); });

function openCoverDialog(id) {
  const item = state.items.get(id); if (!item) return;
  state.coverFor = id;
  $("cover-dialog").append(coverBody); coverBody.hidden = false;
  $("cover-title").textContent = `Cover of ${item.title || "Untitled"}`;
  syncCoverFields();
  $("cover-dialog").showModal();
  $("cover-caption").focus();
}
$("cover-close").onclick = () => $("cover-dialog").close();
$("cover-dialog").addEventListener("click", (e) => { if (e.target === $("cover-dialog")) $("cover-dialog").close(); });
$("cover-keep-lyrics").addEventListener("change", syncCoverFields);
$("cover-strength").addEventListener("input", () => { syncCoverFields(); scheduleDraftSave(); });
$("cover-make").onclick = async () => {
  const text = $("cover-caption").value.trim();
  if (!text) { $("cover-caption").focus(); toast("Describe the new style"); return; }
  const button = $("cover-make"); button.disabled = true;
  const keepLyrics = $("cover-keep-lyrics").checked, native = Boolean(vibe.caps?.cover);
  try {
    await makeCover(state.items.get(state.coverFor), {
      style: text, keepLyrics, lyrics: keepLyrics ? "" : $("cover-lyrics").value, strength: native ? Number($("cover-strength").value) : null, native,
    });
    if ($("cover-dialog").open) $("cover-dialog").close(); else toast("Cover started");
  } catch (e) { failed(e); }
  finally { button.disabled = false; }
};

// native: true forces ACE-Step Cover, false forces ACE Music, null picks ACE-Step when new lyrics or a melody
// strength are asked for, or when ACE Music is not running.
async function makeCover(t, { style, keepLyrics = true, lyrics = "", strength = null, duration = null, native = null }) {
  if (!t) throw new Error("Which track?");
  if (state.standalone) throw new Error("Connect a local audio engine to make covers");
  const caps = vibe.caps || {};
  const d = await detailOf(t.id);
  const newLyrics = String(lyrics || "").trim();
  const words = newLyrics || (keepLyrics ? String(d.options?.lyrics || "").trim() : "");
  const seconds = Math.round(Number(duration) > 0 ? Number(duration) : t.seconds || d.options?.duration || 0);
  const useNative = Boolean(caps.cover) && (native ?? (Boolean(newLyrics) || strength != null || caps.acemusic === false));
  if (!useNative && caps.acemusic !== false) {
    let score = null;
    try { score = await api.score(t.id); } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
      if (!caps.cover) throw new Error(`${t.title || "That track"} has no score to cover`);
    }
    if (score) {
      const body = { caption: style, score: score.abc, abc: true, music: true };
      if (seconds) body.duration = seconds;
      if (words) body.lyrics = words;
      setSidebar(true, { save: false });
      const reply = await startSongs(() => api.create(body));
      if (!reply) throw new Error("The studio did not start the cover");
      return `Started a cover of ${t.title || "the track"}`;
    }
  }
  if (!caps.cover) throw new Error("Cover needs ACE Music or ACE-Step Cover running");
  return vibe.act.cover({ sessionId: t.id, title: t.title || "", prompt: style, lyrics: words || "[Instrumental]", strength: strength ?? 0.72,
    bpm: d.options?.bpm, key: d.options?.keyscale, duration: seconds || null });
}

// ---------- Piano Roll drawer: every melodic Vibe layer is one voice. The edited layer is the active voice, the
// others show as ghost notes. Edits and instrument changes flow straight into the layer; one commit on close or switch.
let roll = null;
let rollModel = emptyModel();
let rollVibeSent = new Map(); // layer id -> notes signature last written to Vibe
const melodic = (ir) => ir.layers.filter((l) => !isStem(l) && !isDrums(l));
const toWhole = (notes) => notes.map((n) => ({ pitch: n.pitch, start: n.start / 4, dur: n.dur / 4 }));
const notesSig = (notes) => notes.map((n) => `${n.pitch}@${n.start.toFixed(4)}+${n.dur.toFixed(4)}`).join(",");
const voiceName = (v) => (v?.head.match(/snm="([^"]+)"/)?.[1] || v?.id || "").replace(/\.$/, "");

function ensureRoll() {
  sound.preload().catch(() => toast("Failed to load piano samples"));
  if (roll) return;
  roll = new PianoRoll($("roll-host"), {
    onChange: (m) => { rollModel = m; syncRollToVibe(); },
    onVoices: (voices, active) => { renderVoices(voices, active); syncPatchButton(); },
  });
}

function syncPatchButton() {
  const id = roll ? roll.instrumentForVoice() : sound.settings.instrument;
  $("inst-label").textContent = (INSTRUMENT_MAP[normalizeInstrument(id)] || INSTRUMENTS[0]).label;
}

function renderVoices(voices, active) {
  const host = $("roll-voices"); host.replaceChildren();
  const vars = ["--ink", "--voice-2", "--voice-3", "--voice-4"];
  voices.forEach((v, i) => {
    const b = btn("chip voice-chip", "", () => switchRollLayer(i));
    const dot = el("i"); dot.style.background = `var(${vars[i % vars.length]})`;
    const label = voiceName(v);
    b.append(dot, el("span", "voice-name", label)); b.title = label;
    b.setAttribute("aria-pressed", String(i === active));
    host.append(b);
  });
}

function switchRollLayer(i) {
  const v = rollModel.voices[i]; if (!v || !roll) return;
  vibe.commitRollEdits();
  roll.setVoice(i);
  state.editingLayerId = v.vibeLayerId;
  syncPatchButton();
}

const center = document.querySelector(".center");

function syncViewSwitch() {
  if (state.rollOpen) state.studioView = "piano";
  else if (state.studioView === "piano") state.studioView = "tracks";
  const view = state.studioView;
  center.classList.toggle("mode-piano", view === "piano");
  center.classList.toggle("mode-cover", view === "cover");
  $("cover-panel").hidden = view !== "cover";
  for (const [id, v] of [["view-tracks", "tracks"], ["view-piano", "piano"], ["view-cover", "cover"]]) $(id).setAttribute("aria-pressed", String(view === v));
}

// ---------- Vibe | Studio
function setMode(mode, { save = true, sync = true } = {}) {
  const next = mode === "studio" ? "studio" : "vibe";
  if (next === "vibe" && state.rollOpen) closeRoll({ sync: false });
  state.mode = next;
  app.classList.toggle("is-vibe", next === "vibe");
  app.classList.toggle("is-studio", next === "studio");
  for (const b of $("mode-seg").children) b.setAttribute("aria-pressed", String(b.dataset.mode === next));
  if (save) try { localStorage.setItem(LS.mode, next); } catch {}
  if (next === "studio" && state.studioView === "cover") renderCoverPanel();
  if (sync) syncUrl();
  requestAnimationFrame(() => { vibe.redraw(); if (state.rollOpen) roll?.layout(); });
}
for (const b of $("mode-seg").children) b.onclick = () => setMode(b.dataset.mode);

function setStudioView(view) {
  setMode("studio", { sync: false });
  if (view === "piano") { toggleRoll(true); syncUrl(); return; }
  if (state.rollOpen) closeRoll({ sync: false });
  state.studioView = view === "cover" ? "cover" : "tracks";
  syncViewSwitch();
  if (state.studioView === "cover") renderCoverPanel();
  syncUrl();
  requestAnimationFrame(() => vibe.redraw());
}

function openRoll() {
  if (state.mode !== "studio") setMode("studio", { sync: false });
  vibe.leaveAb();
  if (!state.rollOpen) {
    state.rollOpen = true;
    $("roll-drawer").hidden = false;
    syncViewSwitch();
    syncUrl();
  }
  ensureRoll();
  requestAnimationFrame(() => roll.layout());
}

function closeRoll({ sync = true } = {}) {
  if (!state.rollOpen) return;
  vibe.commitRollEdits();
  roll?.releaseHeld(); roll?.stop();
  state.rollOpen = false; state.editingLayerId = null;
  $("roll-drawer").hidden = true;
  syncViewSwitch();
  if (sync) syncUrl();
  requestAnimationFrame(() => vibe.redraw());
}
$("view-tracks").onclick = () => setStudioView("tracks");
$("view-piano").onclick = () => setStudioView("piano");
$("view-cover").onclick = () => setStudioView("cover");

// Scale Lock: on by default, remembered; the roll dims out-of-key rows and snaps every placed pitch into the key.
function syncScaleLock() {
  const on = roll ? roll.scaleLock : (() => { try { return localStorage.getItem("studio.roll.scaleLock") !== "0"; } catch { return true; } })();
  $("roll-scale-lock").setAttribute("aria-pressed", String(on));
}
$("roll-scale-lock").onclick = () => {
  ensureRoll();
  roll.setScaleLock(!roll.scaleLock);
  syncScaleLock();
};
syncScaleLock();

// The roll's model from the song: all melodic layers as voices, the given layer active.
function loadRoll(layerId, ir, { keepView = false } = {}) {
  const layers = melodic(ir);
  const bar = meterBeats(ir.meter) / 4;
  const quote = (t) => String(t).replace(/"/g, "");
  const view = keepView ? roll.getViewState() : null;
  rollModel = {
    tempo: ir.bpm, key: keyToAbc(ir.key), meter: ir.meter, bars: Array(Math.max(1, totalBars(ir))).fill(bar),
    voices: layers.map((l, i) => ({ id: String(i + 1), head: `name="${quote(l.name)}" snm="${quote(l.name)}"`, vibeLayerId: l.id, notes: toWhole(l.notes) })),
    chords: [], chordVoice: 0,
  };
  rollVibeSent = new Map(rollModel.voices.map((v) => [v.vibeLayerId, notesSig(v.notes)]));
  roll.voiceInstruments = {};
  roll.setScaleKey(ir.key);
  roll.setModel(rollModel, { keepRange: keepView });
  layers.forEach((l, i) => roll.setVoiceInstrument(l.instrument, i));
  const active = Math.max(0, layers.findIndex((l) => l.id === layerId));
  state.editingLayerId = layers[active]?.id || null;
  roll.setVoice(active);
  if (view) roll.restoreViewState(view);
  syncPatchButton();
}

function openLayerInRoll(layer, ir) {
  if (state.rollOpen && state.editingLayerId !== layer.id) vibe.commitRollEdits();
  openRoll();
  loadRoll(layer.id, ir);
}

// The song changed outside the roll (assistant, undo, a new version): follow it unless the change came from the roll.
function followSong() {
  if (!state.rollOpen || !roll) return;
  const ir = vibe.ir, layers = melodic(ir);
  if (!layers.length) { closeRoll(); return; }
  const same = layers.length === rollModel.voices.length
    && layers.every((l, i) => rollModel.voices[i].vibeLayerId === l.id && rollVibeSent.get(l.id) === notesSig(toWhole(l.notes)))
    && rollModel.tempo === ir.bpm && rollModel.bars.length === Math.max(1, totalBars(ir));
  if (same) {
    layers.forEach((l, i) => { if (roll.instrumentForVoice(i) !== l.instrument) roll.setVoiceInstrument(l.instrument, i); });
    syncPatchButton();
    return;
  }
  loadRoll(layers.some((l) => l.id === state.editingLayerId) ? state.editingLayerId : layers[0].id, ir, { keepView: true });
}

// Write back every voice whose notes changed (an undo can touch any voice, not just the active one).
function syncRollToVibe() {
  for (const v of rollModel.voices) {
    if (!v.vibeLayerId) continue;
    const sig = notesSig(v.notes);
    if (rollVibeSent.get(v.vibeLayerId) === sig) continue;
    rollVibeSent.set(v.vibeLayerId, sig);
    vibe.syncLayerNotes(v.vibeLayerId, v.notes);
  }
}

// One way to change the roll's instrument: the active voice plays it, and its layer follows.
function setRollInstrument(instrumentId) {
  if (roll) roll.setVoiceInstrument(instrumentId); else sound.set("instrument", instrumentId);
  const v = roll && rollModel.voices[roll.activeVoice];
  if (v?.vibeLayerId) vibe.syncLayerInstrument(v.vibeLayerId, instrumentId);
  syncPatchButton();
}

$("roll-undo").onclick = () => roll?.undo();
$("roll-clear").onclick = () => roll?.clearVoice();
$("zoom-in").onclick = () => roll?.setZoom(roll.zoom * 1.25);
$("zoom-out").onclick = () => roll?.setZoom(roll.zoom / 1.25);

new ResizeObserver(() => { if (state.rollOpen) roll?.layout(); }).observe(center);

// ---------- instrument browser for the edited layer
let instCat = "all";
let instPreviewId = sound.settings.instrument;

function openInstrumentModal() {
  sound.preload().catch(() => {});
  const v = rollModel.voices[roll?.activeVoice ?? 0];
  $("inst-modal-title").textContent = v ? `Instrument · ${voiceName(v)}` : "Instruments";
  instPreviewId = roll ? roll.instrumentForVoice() : sound.settings.instrument;
  renderInstrumentCats();
  renderInstrumentGrid();
  updateInstFooter();
  $("inst-dialog").showModal();
  $("inst-search").value = "";
  $("inst-search").focus();
}

function renderInstrumentCats() {
  const host = $("inst-cats"); host.replaceChildren();
  for (const c of INSTRUMENT_CATEGORIES) {
    const b = btn("chip", c.label, () => {
      instCat = c.id;
      for (const x of host.children) x.setAttribute("aria-pressed", String(x === b));
      renderInstrumentGrid();
    });
    b.setAttribute("aria-pressed", String(c.id === instCat));
    host.append(b);
  }
}

function updateInstFooter() {
  $("inst-foot-info").textContent = (INSTRUMENT_MAP[normalizeInstrument(instPreviewId)] || INSTRUMENTS[0]).label;
}

function renderInstrumentGrid() {
  const q = $("inst-search").value.trim().toLowerCase();
  const grid = $("inst-grid"); grid.replaceChildren();
  const activeId = roll ? roll.instrumentForVoice() : sound.settings.instrument;
  const catLabel = Object.fromEntries(INSTRUMENT_CATEGORIES.map((c) => [c.id, c.label]));
  for (const inst of INSTRUMENTS) {
    if (instCat !== "all" && inst.category !== instCat) continue;
    if (q && !`${inst.label} ${inst.desc} ${inst.prompt} ${inst.category}`.toLowerCase().includes(q)) continue;
    const card = btn("inst-card", "");
    card.setAttribute("aria-pressed", String(inst.id === activeId));
    const top = el("div", "inst-card-top");
    top.append(el("b", "", inst.label), el("small", "", catLabel[inst.category] || ""));
    card.append(top, el("span", "", inst.desc));
    card.onclick = () => {
      instPreviewId = inst.id;
      sound.previewInstrument(inst.id);
      setRollInstrument(inst.id);
      renderInstrumentGrid();
      updateInstFooter();
    };
    grid.append(card);
  }
  if (!grid.children.length) grid.append(el("div", "empty", "No matching instruments"));
}

$("inst-open").onclick = () => openInstrumentModal();
$("inst-search").oninput = () => renderInstrumentGrid();
$("inst-audition").onclick = () => sound.previewInstrument(instPreviewId);
$("inst-close").onclick = () => $("inst-dialog").close();
$("inst-done").onclick = () => $("inst-dialog").close();
$("inst-dialog").addEventListener("click", (e) => { if (e.target === $("inst-dialog")) $("inst-dialog").close(); });

// Tone sliders popover
const BRIGHT_MIN = 800, BRIGHT_MAX = 12000;
const toBright = (v) => Math.round(BRIGHT_MIN * (BRIGHT_MAX / BRIGHT_MIN) ** v);
const fromBright = (hz) => Math.log(hz / BRIGHT_MIN) / Math.log(BRIGHT_MAX / BRIGHT_MIN);
function syncSound() {
  const s = sound.settings;
  $("s-brightness").value = String(fromBright(s.brightness)); $("v-brightness").textContent = `${(s.brightness / 1000).toFixed(1)} kHz`;
  $("s-space").value = String(s.space); $("v-space").textContent = `${Math.round(s.space * 100)}%`;
  $("s-pedal").value = String(s.pedal); $("v-pedal").textContent = `${s.pedal.toFixed(2)} s`;
}
$("s-brightness").oninput = (e) => { sound.set("brightness", toBright(Number(e.target.value))); syncSound(); };
$("s-space").oninput = (e) => { sound.set("space", Number(e.target.value)); syncSound(); };
$("s-pedal").oninput = (e) => { sound.set("pedal", Number(e.target.value)); syncSound(); };
for (const s of ["s-brightness", "s-space", "s-pedal"]) $(s).addEventListener("change", () => roll?.audition(64, 1.0));
syncSound();

// Popovers open next to the button that opened them, inside the window.
for (const [pop, opener] of [["sound-pop", "sound-open"], ["invent-pop", "invent-open"]]) {
  $(pop).addEventListener("toggle", (e) => {
    if (e.newState !== "open") return;
    const r = $(opener).getBoundingClientRect(), w = $(pop).offsetWidth, h = $(pop).offsetHeight;
    $(pop).style.top = `${r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - 6 - h) : r.bottom + 6}px`;
    $(pop).style.left = `${Math.max(12, Math.min(r.left, innerWidth - w - 12))}px`;
    if (pop === "invent-pop") $("melody-caption").focus();
  });
}

// Generate Melody writes into the edited layer, through the same composer the assistant uses.
phraseChips($("melody-chips"), MELODY_MOODS, $("melody-caption"), { place: "start" });
$("invent-btn").onclick = async () => {
  const text = $("melody-caption").value.trim();
  if (!text) { $("melody-caption").focus(); toast("Describe the melody mood"); return; }
  const layerId = state.editingLayerId;
  if (!layerId) return;
  $("invent-pop").hidePopover();
  const opener = $("invent-open"); opener.disabled = true; opener.textContent = "Composing...";
  try {
    vibe.commitRollEdits();
    await vibe.act.composeScoreLayer({ prompt: text, mode: "replace", targetLayerId: layerId });
  } catch (e) { failed(e); }
  finally { opener.disabled = false; opener.textContent = "Generate Melody"; }
};

// ---------- library tracks into the workspace
// A track's own score: imported into Vibe, then its fullest layer opens in the Piano Roll.
async function openNotes(id) {
  await importScoreToVibe(id);
  const best = melodic(vibe.ir).reduce((a, l) => (!a || l.notes.length > a.notes.length ? l : a), null);
  if (best) openLayerInRoll(structuredClone(best), structuredClone(vibe.ir));
}

async function importScoreToVibe(trackRef, { append = false } = {}) {
  const t = findTrack(trackRef);
  let abc, d;
  try { [{ abc }, d] = await Promise.all([api.score(t.id), detailOf(t.id)]); }
  catch (e) { if (e instanceof ApiError && e.status === 409) throw new Error(`${t.title || "That track"} has no score`); throw e; }
  if (!abc) throw new Error(`${t.title || "That track"} has no score`);
  const res = vibe.mountScore(fromABC(abc), { title: t.title || d.song?.title || "Imported Score", caption: d.options?.caption || t.caption || "", append });
  if (!append) state.active = t.id;
  closeDrawer({ sync: false });
  refreshRows();
  syncUrl();
  return `Imported ${res.title} notes (${res.notes} notes, ${res.layers} ${res.layers === 1 ? "layer" : "layers"})`;
}

// Any finished track opens in Vibe as studio stems, with its tempo and key when the project is new.
async function openInVibe(id) {
  const item = state.items.get(id);
  closeDrawer({ sync: false });
  closeRoll();
  const d = state.details.get(id);
  const meta = { title: item?.title || d?.song?.title || "", bpm: d?.options?.bpm, keyscale: d?.options?.keyscale };
  state.active = id; refreshRows();
  await vibe.openTrack(id, meta);
}

// Upload: the assistant asks what the file becomes (notes, stems or a cover).
$("upload-btn").onclick = () => $("upload-input").click();
$("upload-input").onchange = (e) => {
  const file = e.target.files[0]; e.target.value = "";
  if (file) assistant.chooseFile(file);
};

vibe = createVibe({
  onCapabilities: (c) => {
    const was = state.standalone;
    state.stems = Boolean(c?.stems);
    state.standalone = isStandalone(c);
    app.classList.toggle("standalone", state.standalone);
    if ($("sb-tabs")) $("sb-tabs").hidden = state.standalone;
    if (state.standalone && sbTab === "renders") setSidebarTab("songs");
    assistant?.setHint(c?.llm?.ready === false ? LLM_HINT : "",
      state.standalone ? "Ask anything about the studio or describe a vibe." : "Ask anything about the studio, describe a vibe, or hum a melody.");
    if (state.standalone !== was) loadLibrary(); else refreshRows();
    if (state.drawer) renderDrawer();
  },
  toast,
  syncUrl: () => syncUrl(),
  startRender: (body) => startSongs(() => api.create(body)),
  watchTrack: (id, cb) => {
    if (!state.items.has(id)) upsert({ id, title: "", status: "running", seconds: 0, cover: `/api/sessions/${id}/cover?v=draft`, live: { stage: "plan", frontier: 0 } }, true);
    vibeWatch(id, cb);
  },
  trackItem: (id) => state.items.get(id) || null,
  playTrack: (id) => playItem(id),
  openLayerInRoll,
  showTracks: () => closeRoll(),
  note: (m) => assistant.note(m),
  startHum: () => assistant.startHum(),
  pickAudio: () => $("upload-input").click(),
  openInVibe: (id) => openInVibe(id),
  composeScore,
  uploadAudio: (file) => uploadAudio(file),
  onTransport: (playing) => { if (playing && player.playing) player.pause(); },
  onSongChange: () => { followSong(); renderProjects(); assistant?.refreshChips(); },
  onProjectsChange: () => { renderProjects(); },
  onProjectSwitch: (pid) => { renderProjects(); assistant?.syncProject(pid); },
  focusProducer: (prefix) => assistant.focusInput(prefix),
  showStudio: () => setStudioView("tracks"),
  onFocusChange: (f) => assistant?.setFocus?.(f),
});

// ---------- Assistant: the global panel. It sees the whole studio and runs its actions.
// A library track by id, else by the words of its title (all words found beats some words found; finished first).
function findTrack(ref) {
  const q = String(ref || "").trim();
  if (!q) throw new Error("Which track?");
  if (state.items.has(q)) return state.items.get(q);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  let best = null, bestScore = 0;
  for (const id of state.order) {
    const it = state.items.get(id); if (!it) continue;
    const title = (it.title || "").toLowerCase();
    if (!title) continue;
    const hit = words.filter((w) => title.includes(w)).length / words.length;
    const score = hit + (title === q.toLowerCase() ? 1 : 0) + (it.seconds > 0 ? 0.01 : 0);
    if (hit > 0 && score > bestScore) { best = it; bestScore = score; }
  }
  if (!best) throw new Error(`No track matching "${q}"`);
  return best;
}

function appContext() {
  const caps = vibe.caps || {};
  const ctx = {
    ui: buildUiManifest({
      mode: state.mode,
      studioView: state.studioView,
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      leftOpen: state.sidebarOpen,
      rightOpen: assistant?.isOpen?.() ?? true,
      caps,
      mp4Prefs: vibe.mp4Prefs(),
      projects: vibe.projects(),
      versions: vibe.versionsInfo(),
      chats: assistant?.chatInfo?.() || {},
      hasAudio: vibe.hasAudio(),
      hasDraft: vibe.hasDraft(),
    }),
    view: { sidebarOpen: state.sidebarOpen, pianoRollOpen: state.rollOpen, editingLayerId: state.editingLayerId },
    capabilities: { mode: state.standalone ? "standalone" : caps.mode || "studio", acemusic: caps.acemusic !== false && !state.standalone, cover: Boolean(caps.cover),
      stems: Boolean(caps.stems), lego: Boolean(caps.lego), repaint: Boolean(caps.repaint), sheetsage2: Boolean(caps.sheetsage2), lego_roles: caps.lego_roles || [] },
    vibe: vibe.context(),
    library: state.order.slice(0, 15).map((id) => state.items.get(id)).filter(Boolean).map((it) => {
      const det = state.details.get(it.id);
      const row = { id: it.id, title: it.title || "Untitled", seconds: Math.round(it.seconds || 0), status: it.status, hasScore: det ? hasOwnScore(det.options) : null };
      return det ? { ...row, ...trackFacts(det, it) } : row;
    }),
    player: { loadedTrackTitle: player.track ? state.items.get(player.track.id)?.title || null : null, playing: Boolean(player.playing) },
    openTrackInfo: state.drawer || null,
  };
  // The notes themselves are the Vibe layers; while the roll is open, which layer it edits and on what sound.
  if (state.rollOpen && roll) {
    const v = rollModel.voices[roll.activeVoice];
    ctx.pianoRoll = { editingLayer: v ? voiceName(v) : null, activeInstrument: roll.instrumentForVoice(), noteCount: v ? v.notes.length : 0 };
  }
  return ctx;
}

// A score-only ACE Music session (the composer): starts it, lists it in the library like any melody, and resolves
// with its ABC once it settles. The watch keeps running after a timeout; only the wait ends.
async function composeScore(body, timeoutMs = 90000) {
  const reply = await api.create({ ...body, abc: true, music: false });
  const id = reply.id;
  upsert({ id, title: reply.song?.title, caption: body.caption, status: reply.status, seconds: 0, cover: reply.song?.cover, live: { stage: "plan", frontier: 0 } }, true);
  const item = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The composer is taking too long; the melody will still appear in Tracks")), timeoutMs);
    vibeWatch(id, (it) => { if (isSettled(it.status)) { clearTimeout(timer); resolve(it); } });
  });
  if (item.status !== "complete") throw new Error("The composer did not finish");
  const abc = item.live?.abc || (await api.score(id)).abc;
  if (!abc) throw new Error("The composer returned no score");
  return { id, abc };
}

// What a cached track detail says in a few tokens: its style, tempo, key and whether it is sung.
function trackFacts(d, item = null) {
  const o = d?.options || {};
  const cap = String(o.caption || item?.caption || "").trim();
  return { caption: cap.length > 140 ? `${cap.slice(0, 137)}...` : cap, bpm: o.bpm ?? null, key: o.keyscale ?? null, hasLyrics: Boolean(String(o.lyrics || "").trim()) };
}

// An audio file into the library. The Studio reads WAV, FLAC and MP3 only (no FFmpeg there), so anything else is
// decoded here and sent as a 44.1 kHz stereo WAV.
async function uploadAudio(file) {
  let up = file;
  if (!/\.(wav|flac|mp3)$/i.test(file.name)) {
    const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await file.arrayBuffer());
    up = new File([encodeWav(buf)], `${file.name.replace(/\.[^.]+$/, "") || "audio"}.wav`, { type: "audio/wav" });
  }
  const reply = await api.upload(up);
  state.details.set(reply.id, reply);
  await loadLibrary();
  return reply;
}

// The track a cover starts from: the one named, or the current Vibe project's finished studio render.
function coverSourceOf(ref) {
  if (ref && !/^(vibe|current|render|latest)$/i.test(String(ref).trim())) return findTrack(ref);
  const r = vibe.context().studioRender;
  if (r?.status === "complete" && state.items.has(r.id)) return state.items.get(r.id);
  throw new Error("Name a track, or render the Vibe project first");
}

function toggleRoll(open) {
  const want = typeof open === "boolean" ? open : !state.rollOpen;
  if (!want) { closeRoll(); return "Closed Piano Roll"; }
  if (state.rollOpen) return "Piano Roll is open";
  const ir = vibe.ir;
  const l = melodic(ir).find((x) => !x.locked) || melodic(ir)[0];
  if (!l) { vibe.drawNotes(); return "Opened Piano Roll on a new Piano layer"; }
  openLayerInRoll(structuredClone(l), structuredClone(ir));
  return `Opened ${l.name} in Piano Roll`;
}

const actions = {
  toggle_piano_roll: ({ open } = {}) => toggleRoll(open),
  toggle_sidebar: ({ open } = {}) => { setSidebar(typeof open === "boolean" ? open : !state.sidebarOpen); return state.sidebarOpen ? "Opened Tracks" : "Closed Tracks"; },
  // Older chats name tabs; each maps onto the one screen.
  switch_tab: ({ tab } = {}) => {
    const t = String(tab || "").toLowerCase();
    if (/piano|roll/.test(t)) return toggleRoll(true);
    if (/create|cover|library|track/.test(t)) { setSidebar(true); return "Opened Tracks"; }
    closeRoll(); return "Showing the arrangement";
  },
  set_bpm: ({ bpm }) => vibe.act.setBpm(bpm),
  set_key: ({ key }) => vibe.act.setKey(key),
  set_layer: (a) => vibe.act.setLayer(a.layer ?? a.id ?? a.name, a),
  open_track_in_vibe: async ({ track }) => {
    const t = findTrack(track);
    if (!(t.seconds > 0)) throw new Error(`${t.title || "That track"} has no audio yet`);
    await openInVibe(t.id);
    if (vibe.ir.stemSet?.sessionId !== t.id) throw new Error(`Could not load ${t.title} stems`);
    return `Loaded ${t.title || "track"} stems`;
  },
  import_score_to_vibe: async ({ track, append } = {}) => importScoreToVibe(track, { append: Boolean(append) }),
  open_track_in_piano: async ({ track }) => {
    const t = findTrack(track);
    await openNotes(t.id);
    return `Opened ${t.title || "track"} notes in Piano Roll`;
  },
  open_track_drawer: ({ track }) => { const t = findTrack(track); openDrawer(t.id); return `Opened ${t.title || "track"}`; },
  play_track: ({ track }) => { const t = findTrack(track); if (!playable(t)) throw new Error(`${t.title || "That track"} has no audio yet`); if (!(player.track?.id === t.id && player.playing)) playItem(t.id); return `Playing ${t.title || "track"}`; },
  pause_track: () => { if (player.playing) player.pause(); return "Paused"; },
  vibe_play: () => vibe.act.play(),
  vibe_stop: () => vibe.act.stop(),
  export_audio: async ({ format = "mp3", ratio, theme } = {}) => {
    const f = String(format || "mp3").toLowerCase().replace(/^\./, "");
    if (f === "mid" || f === "midi") return vibe.act.exportMidi();
    if (f === "abc" || f === "score") return vibe.act.exportAbc();
    if (f === "stems_zip" || f === "zip") return vibe.act.exportStemsZip();
    if (f === "loop_wav" || f === "loop") return vibe.act.exportSeamlessLoop();
    if (f === "als" || f === "ableton") return vibe.act.exportAbletonAls();
    if (!["wav", "mp3", "m4a", "flac", "mp4"].includes(f)) throw new Error(`Unsupported export format "${format}"`);
    const opts = {};
    if (ratio && ["16:9", "1:1", "9:16"].includes(String(ratio))) opts.ratio = String(ratio);
    if (theme && ["auto", "dark", "light"].includes(String(theme).toLowerCase())) opts.theme = String(theme).toLowerCase();
    await vibe.exportAudio(f, opts);
    const extra = f === "mp4" ? ` (${opts.ratio || vibe.mp4Prefs().ratio} · ${opts.theme || vibe.mp4Prefs().theme})` : "";
    return vibe.lastExport ? `Exported ${vibe.lastExport.name}${extra}` : `Exported ${f.toUpperCase()}${extra}`;
  },
  export_master: () => vibe.act.exportMaster(),
  // v0.5 Producer parity: FX chains, Atmosphere, Mutate, Ear-Candy, Listen & Improve, taste pins, Focus Selection.
  apply_fx_chain: ({ layer, chain, scope = "all" } = {}) => vibe.act.applyFxChain(layer, chain, scope),
  set_atmosphere: ({ x, y, tension, scatter, diffuse, orbit } = {}) => vibe.act.setAtmosphere({ x, y, tension, scatter, diffuse, orbit }),
  mutate_song: ({ scope = "variation" } = {}) => vibe.act.mutateSong(scope),
  add_ear_candy: ({ id, section, atBar, duration, volume } = {}) => vibe.act.addEarCandy({ id, section, atBar, duration, volume }),
  listen_and_improve: async ({ goal = "" } = {}) => {
    if (!assistant?.listenAndImprove) throw new Error("Listening is not available");
    // The listen pass sends its own follow-up turn, so this action only starts it.
    setTimeout(() => assistant.listenAndImprove(goal), 0);
    return goal ? `Listening to the mix for: ${String(goal).slice(0, 80)}` : "Listening to the mix";
  },
  pin_reference_role: async ({ role, title, note, unpin = false } = {}) => {
    if (!role) throw new Error("Give the role this reference guides");
    const ref = { ...(title ? { title: String(title) } : {}), ...(note ? { notes: String(note) } : {}) };
    const r = await fetch("/api/taste/pin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role, ref, unpin: unpin === true }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Pin failed (HTTP ${r.status})`);
    const what = [role, title].filter(Boolean).join(": ");
    return unpin === true ? `Unpinned ${what}` : `Pinned ${what}`;
  },
  set_focus: ({ layer, section, clear } = {}) => vibe.act.setFocus({ layer, section, clear: clear === true }),
  export_midi: () => vibe.act.exportMidi(),
  export_abc: () => vibe.act.exportAbc(),
  manage_project: ({ op = "new", project, title } = {}) => {
    const kind = String(op || "").toLowerCase();
    if (kind === "new" || kind === "create") { closeRoll(); state.active = null; refreshRows(); vibe.act.newBranch(title); return `Started "${vibe.ir.title}"`; }
    if (kind === "open" || kind === "switch") {
      const p = vibe.findProject(project || title);
      if (!p) throw new Error(`No saved song matching "${project || title}"`);
      closeRoll(); vibe.openProject(p.id); return `Opened "${p.title}"`;
    }
    if (kind === "rename") {
      const p = project ? vibe.findProject(project) : { id: vibe.projectId() };
      if (!p || !title) throw new Error("Give a song name");
      vibe.renameProject(p.id, title); return `Renamed song to "${title}"`;
    }
    if (kind === "duplicate" || kind === "copy") {
      const p = project ? vibe.findProject(project) : { id: vibe.projectId() };
      if (!p) throw new Error(`No saved song matching "${project}"`);
      closeRoll(); vibe.duplicateProject(p.id, { title }); return `Saved copy "${vibe.ir.title}"`;
    }
    if (kind === "delete" || kind === "remove") {
      const p = project ? vibe.findProject(project) : { id: vibe.projectId() };
      if (!p) throw new Error(`No saved song matching "${project}"`);
      closeRoll(); vibe.deleteProject(p.id); return "Deleted song";
    }
    throw new Error(`Unknown project op "${op}"`);
  },
  manage_versions: ({ op = "checkout", v } = {}) => {
    const kind = String(op || "").toLowerCase();
    if (kind === "checkout" || kind === "open") return vibe.act.checkout(v);
    if (kind === "compare") {
      if (!v) { if (!vibe.toggleAb()) throw new Error("No previous version to compare"); return "Comparing with previous version"; }
      if (!vibe.startCompare(v)) throw new Error(`Cannot compare with ${v}`);
      return `Comparing ${v} with ${vibe.versionsInfo().current}`;
    }
    if (kind === "exit_compare") { vibe.leaveAb(); return "Exited compare"; }
    if (kind === "restore") {
      const c = vibe.restoreVersion(v);
      if (!c) throw new Error(`No version ${v}`);
      return `Restored ${v} as ${c.v}`;
    }
    throw new Error(`Unknown version op "${op}"`);
  },
  mix_action: ({ op, layer } = {}) => {
    const kind = String(op || "").toLowerCase();
    if (kind === "reset_mix") return vibe.resetMix() ? "Reset mute and solo" : "Mix already open";
    if (kind === "clear_solo") return vibe.clearSolo() ? "Cleared solo" : "No solo active";
    if (kind === "unlock_all") return vibe.unlockAll() ? "Unlocked all layers" : "No layers locked";
    if (kind === "solo") {
      const idx = vibe.ir.layers.findIndex((l) => l.id === layer || l.name.toLowerCase() === String(layer || "").toLowerCase() || l.name.toLowerCase().includes(String(layer || "").toLowerCase()));
      if (idx < 0) throw new Error(`No layer "${layer}"`);
      vibe.soloLayer(idx); return `Soloed ${vibe.ir.layers[idx].name}`;
    }
    if (kind === "mute" || kind === "unmute") return vibe.act.setLayer(layer, { muted: kind === "mute" });
    throw new Error(`Unknown mix op "${op}"`);
  },
  start_onboarding: ({ step } = {}) => { onboarding.start(Number.isFinite(+step) ? +step : 0); return "Started Studio Tour"; },
  set_ui: ({ mode, view, leftSidebar, rightSidebar, theme } = {}) => {
    const done = [];
    if (mode === "vibe" || mode === "studio") { setMode(mode); done.push(`${mode} mode`); }
    if (view && ["tracks", "piano", "cover"].includes(view)) { setStudioView(view); done.push(`${view} view`); }
    if (typeof leftSidebar === "boolean") { setSidebar(leftSidebar); done.push(leftSidebar ? "opened songs sidebar" : "collapsed songs sidebar"); }
    if (typeof rightSidebar === "boolean") { assistant.setOpen(rightSidebar, { focus: false }); done.push(rightSidebar ? "opened Producer" : "collapsed Producer"); }
    if (theme === "light" || theme === "dark") { toggleTheme(theme); done.push(`${theme} theme`); }
    return done.length ? done.join(", ") : "UI unchanged";
  },
  manage_chat: ({ op = "new", title } = {}) => {
    const kind = String(op || "").toLowerCase();
    if (kind === "new") { assistant.newChat({ title }); return "Started new chat"; }
    if (kind === "rename" && title) { assistant.renameChat(assistant.chatInfo().currentId, title); return `Renamed chat to "${title}"`; }
    if (kind === "clear") { assistant.clearChat(); return "Cleared chat"; }
    throw new Error(`Unknown chat op "${op}"`);
  },
  compose_score_layer: (p = {}) => vibe.act.composeScoreLayer(p),
  render_to_stems: (p = {}) => vibe.act.renderToStems(p),
  jam_to_stems: (p = {}) => vibe.act.jamToStems(p),
  loop_section: ({ section, play } = {}) => vibe.act.loopSection(section, play === true),
  seek: (a = {}) => vibe.act.seek(a),
  undo: () => vibe.act.undo(),
  set_mix_source: ({ source } = {}) => vibe.act.setMixSource(source),
  add_stem: ({ stem } = {}) => vibe.act.addStem(stem),
  inspect_track: async ({ track } = {}) => {
    const t = findTrack(track);
    const d = await detailOf(t.id, true);
    const f = trackFacts(d, t);
    const bits = [f.bpm ? `${f.bpm} BPM` : null, f.key, f.hasLyrics ? "sung" : "instrumental", t.seconds > 0 ? fmtTime(t.seconds) : null, hasOwnScore(d.options) ? "has notes" : null].filter(Boolean);
    return `${t.title || "Track"}: ${bits.join(", ")}`;
  },
  render_studio_track: () => vibe.act.render(),
  fork_branch: () => vibe.act.fork(),
  new_project: ({ title } = {}) => { closeRoll(); state.active = null; refreshRows(); return vibe.act.newBranch(title); },
  checkout_version: ({ v }) => vibe.act.checkout(v),
  add_audio_layer: (a) => vibe.act.addAudioLayer(a),
  repaint_section: (a) => vibe.act.repaint(a),
  set_piano_instrument: ({ instrument }) => {
    const inst = INSTRUMENT_MAP[instrument]; if (!inst) throw new Error(`Unknown instrument "${instrument}"`);
    setRollInstrument(inst.id);
    return `Piano Roll on ${inst.label}`;
  },
  open_layer_in_piano: ({ layer }) => {
    const l = vibe.findLayer(layer);
    if (!l) throw new Error(`No layer "${layer}" in this project`);
    if (isStem(l) || isDrums(l)) throw new Error(`${l.name} has no notes to edit`);
    openLayerInRoll(l, structuredClone(vibe.ir));
    return `Opened ${l.name} in Piano Roll`;
  },
  extract_layer_notes: ({ layer }) => vibe.act.extractLayerNotes(layer),
  create_cover: async ({ track, caption: style, keep_lyrics, duration, lyrics, strength } = {}) => {
    const text = String(style || "").trim(); if (!text) throw new Error("A cover needs a new style description");
    const t = coverSourceOf(track);
    const s = Number.isFinite(+strength) && strength !== null && strength !== "" ? Math.max(0.2, Math.min(1, +strength)) : null;
    return makeCover(t, { style: text, keepLyrics: keep_lyrics !== false, lyrics: typeof lyrics === "string" ? lyrics : "", strength: s, duration });
  },
  retake_ending: async ({ track, seconds } = {}) => {
    const t = findTrack(track);
    if (!(t.seconds > 2)) throw new Error(`${t.title || "That track"} has no audio to retake`);
    const from = Math.max(1, Math.min(t.seconds - 1, Number.isFinite(+seconds) && seconds !== null && seconds !== "" ? +seconds : t.seconds * 0.66));
    setSidebar(true, { save: false });
    const r = await startSongs(() => api.retake(t.id, { seconds: from, seed: Math.floor(Math.random() * 2 ** 31) }));
    if (!r) throw new Error("The studio did not start the retake");
    return `Retaking ${t.title || "the track"} from ${fmtTime(from)}`;
  },
  set_piano_tone: ({ brightness, space, pedal } = {}) => {
    const done = [];
    if (Number(brightness) > 0) { sound.set("brightness", Math.max(BRIGHT_MIN, Math.min(BRIGHT_MAX, Number(brightness)))); done.push(`brightness ${(sound.settings.brightness / 1000).toFixed(1)} kHz`); }
    if (Number.isFinite(+space) && space !== null && space !== "") { sound.set("space", Math.max(0, Math.min(0.65, +space))); done.push(`space ${Math.round(sound.settings.space * 100)}%`); }
    if (Number(pedal) > 0) { sound.set("pedal", Math.max(0.12, Math.min(1.8, Number(pedal)))); done.push(`sustain ${sound.settings.pedal.toFixed(2)} s`); }
    if (!done.length) throw new Error("Give brightness, space or pedal");
    syncSound();
    return `Tone: ${done.join(", ")}`;
  },
  generate_track: async (a) => {
    const caption = String(a.caption || "").trim(); if (!caption) throw new Error("A track needs a style description");
    const body = { caption, abc: true };
    if (a.lyrics) body.lyrics = String(a.lyrics);
    if (Number(a.duration) > 0) body.duration = Math.round(Number(a.duration));
    if (Number(a.bpm) > 0) body.bpm = Math.round(Number(a.bpm));
    if (a.key) body.keyscale = String(a.key);
    setSidebar(true, { save: false });
    const reply = await startSongs(() => api.create(body));
    if (!reply) throw new Error("The studio did not start the track");
    return "Started a new track";
  },
};

// ---------- mascot onboarding tour (first visit, the sidebar mascot button, or the start_onboarding action)
const onboarding = createOnboarding({
  ensureStarter: () => { if (!vibe.ir.layers.length) { vibe.loadStarter("kino-midnight"); vibe.act.stop(); } },
  openProducer: () => assistant.setOpen(true, { focus: false }),
  openSoundLab: () => vibe.openSoundLab(),
  closePopovers: () => { for (const p of document.querySelectorAll(":popover-open:not(.ob-root)")) try { p.hidePopover(); } catch {} },
  getMode: () => state.mode,
  setMode: (m) => setMode(m),
});
for (const id of ["tour-btn", "tour-rail"]) if ($(id)) $(id).onclick = () => onboarding.start(0);

assistant = createAssistant({
  context: appContext,
  song: () => vibe.ir,
  projectId: () => vibe.projectId(),
  catalog: () => vibe.catalog(),
  applyPatch: (patch) => vibe.applyPatch(patch),
  actions,
  mountHum: (mel, meta) => vibe.mountHum(mel, meta),
  mountScore: (model, meta) => vibe.mountScore(model, meta),
  uploadAudio,
  openInVibe: (id) => openInVibe(id),
  useInCover: (id) => openCoverDialog(id),
  checkout: (v) => { try { vibe.act.checkout(v); } catch (e) { toast(e.message); } },
  toast,
  legacyChat: () => vibe.history.chat,
  getFocus: () => vibe.getFocus(),
  clearFocus: () => vibe.clearFocus(),
  currentVersion: () => vibe.versionsInfo().current,
  discardVersion: (prevV, curV) => vibe.discardVersion(prevV, curV),
  // The ears get the opening 45 s as WAV bytes (the assistant posts them as the request body).
  renderMasterWav: async () => (await vibe.renderMasterWav({ maxSeconds: 45 })).wavBytes,
  onResize: () => requestAnimationFrame(() => { vibe.redraw(); roll?.layout(); }),
});

// Follow a render: a settled one answers at once; anything else is polled (cached items arrive without `live`).
function vibeWatch(id, cb) {
  const item = state.items.get(id);
  if (isSettled(item.status)) { cb(item); return; }
  const live = item.live ||= { stage: "plan", frontier: 0 };
  const prev = live.onUpdate;
  live.onUpdate = (it) => { prev?.(it); cb(it); };
  watch(id);
}

for (const id of ["cover-caption", "cover-lyrics", "melody-caption"]) $(id).addEventListener("input", scheduleDraftSave);
$("cover-keep-lyrics").addEventListener("change", scheduleDraftSave);

function restoreLocalState() {
  const cached = loadJSON(LS.cache);
  if (cached) {
    if (cached.details) for (const [id, d] of Object.entries(cached.details)) state.details.set(id, d);
    if (typeof cached.coverReady === "boolean") state.coverReady = cached.coverReady;
    if (Array.isArray(cached.sessions)) for (const s of cached.sessions) upsert(s);
  }
  const d = loadJSON(LS.drafts);
  if (d) {
    if (typeof d.coverCaption === "string") $("cover-caption").value = d.coverCaption;
    if (typeof d.coverKeepLyrics === "boolean") $("cover-keep-lyrics").checked = d.coverKeepLyrics;
    if (typeof d.coverLyrics === "string") $("cover-lyrics").value = d.coverLyrics;
    if (Number(d.coverStrength) >= 0.2 && Number(d.coverStrength) <= 1) $("cover-strength").value = String(d.coverStrength);
    if (typeof d.melodyCaption === "string") $("melody-caption").value = d.melodyCaption;
  }
  const sp = loadJSON(LS.player);
  if (Number.isFinite(sp?.volume)) player.setVolume(sp.volume);
  const sb = localStorage.getItem(LS.sidebar);
  setSidebar(sb === null ? innerWidth >= 1280 : sb === "1", { save: false });
}

async function openTrackLink(id) {
  if (!state.items.has(id)) {
    const d = await detailOf(id);
    const s = d.song || {};
    upsert({ id, title: s.title || d.options?.caption || "", caption: d.options?.caption || "", status: d.status || "complete", seconds: s.duration || 0, cover: s.cover || `/api/sessions/${id}/cover` });
  }
  openDrawer(id, { push: false });
}

async function applyUrl(u) {
  if (u.q !== state.query) { state.query = u.q; $("search").value = u.q; loadLibrary(); }
  vibe.applyUrl(u);
  if (u.mode !== "studio" && !u.view) setMode("vibe", { save: false, sync: false });
  else if (u.view === "piano") toggleRoll(true);
  else setStudioView(u.view === "cover" ? "cover" : "tracks");
  if (u.track) await openTrackLink(u.track).catch(() => {});
  else closeDrawer({ sync: false });
}

window.addEventListener("popstate", () => {
  state.hydrating = true;
  applyUrl(readUrl()).finally(() => { state.hydrating = false; });
});

// ---------- start
(async function start() {
  restoreLocalState();
  const initialUrl = readUrl();
  if (initialUrl.q) { state.query = initialUrl.q; $("search").value = initialUrl.q; }
  vibe.applyUrl(initialUrl);
  const savedMode = (() => { try { return localStorage.getItem(LS.mode); } catch { return null; } })();
  setMode(initialUrl.mode === "studio" || initialUrl.view ? "studio" : initialUrl.mode === "vibe" ? "vibe" : savedMode || "vibe", { save: false, sync: false });
  renderProjects();
  if (initialUrl.view === "piano") toggleRoll(true);
  else if (initialUrl.view === "cover") setStudioView("cover");
  // The General MIDI SoundFont loads in the background (IndexedDB-cached); until then every instrument is synthesized.
  sound.loadSoundFont("/api/soundfont").then(() => vibe.refreshSoundFont()).catch(() => {});
  vibe.refreshSoundFont();
  state.hydrating = false;
  syncUrl();
  onboarding.autoStart();

  await vibe.refreshCaps(true);
  if (state.standalone) { standaloneLibrary(); return; }
  api.coverState().then((c) => { state.coverReady = Boolean(c.ready); scheduleCacheSave(); refreshRows(); }).catch(() => {});
  await loadLibrary();
  if (initialUrl.track) await openTrackLink(initialUrl.track).catch(() => {});
  if (initialUrl.score) await openNotes(initialUrl.score).catch(failed);

  try {
    const info = await api.info();
    for (const id of [...(info.running || []), ...(info.queued || [])]) {
      if (!state.items.has(id)) upsert({ id, title: "", status: "running", seconds: 0, cover: `/api/sessions/${id}/cover?v=draft`, live: { stage: "plan", frontier: 0 } }, true);
      else state.items.get(id).live ||= { stage: "plan", frontier: 0 };
      watch(id);
    }
  } catch {}
})();
