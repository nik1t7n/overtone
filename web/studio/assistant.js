// The Assistant: one app-level panel and rail (open with ⌘J), the streaming chat with the Opus producer, the action
// dispatcher that runs its ```studio-actions on any tab, the song-patch hand-off to Vibe, and the hum recorder.
import { setupProducerModel } from "./producer_model.js";
import { stemCapabilities } from "./stems.js";
import { HumRecorder, HUM_MAX_SECONDS, prepareHum, transcribeHum, scoreToMelody } from "./hum.js";
import { fromABC } from "./abc.js";
import { renderMarkdown } from "./markdown.js";
import { deconstructBridge } from "./deconstruct_ui.js";

// Chat pills for a song patch: added / removed layers, kept (locked) layers and every edit badge, including drum piece
// sculpts (set_drum_piece) and synth patches (set_synth_patch). A skipped op reads "Skipped drum piece: locked".
function badgeText(b) {
  const t = String(b?.text ?? "").trim();
  if (!t) return "";
  return b?.kind === "add" ? `Added ${t}` : b?.kind === "remove" ? `Removed ${t}` : t;
}
function skipText(s) {
  if (s == null) return "Skipped";
  if (typeof s !== "object") return String(s);
  const what = String(s.op || "change").replace(/^(set|add)_/, "").replace(/_/g, " ");
  return `Skipped ${what}${s.layerId ? ` on ${s.layerId}` : ""}${s.reason ? `: ${s.reason}` : ""}`;
}

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick) => { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; return b; };
const fmt = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
// The reply shows only prose: action blocks (closed or still streaming) are cut out.
const prose = (text) => String(text || "").replace(/```(song-patch|studio-actions)[\s\S]*?(```|$)/g, "").replace(/```[a-z-]*\s*$/, "").replace(/\s+$/, "");
// Returns "song-patch" or "studio-actions" while the model is streaming inside an unclosed fenced block.
function openBlockKind(text) {
  const re = /```(song-patch|studio-actions)?/g;
  let open = null, m;
  while ((m = re.exec(String(text || "")))) {
    if (open) open = null;
    else if (m[1]) open = m[1];
  }
  return open;
}

// Deconstruct actions run through the same controller as the Vibe header buttons (open, save DNA, X-Ray).
const DECONSTRUCT_ACTIONS = {
  open_deconstruct: () => deconstructCtl().openPicker(),
  save_dna: async ({ title, slug } = {}) => `Saved DNA: ${await deconstructCtl().saveCurrentDna({ title, slug })}`,
  open_xray: () => deconstructCtl().openXray(),
};
function deconstructCtl() {
  if (!deconstructBridge.controller) throw new Error("Deconstruct is not ready yet");
  return deconstructBridge.controller;
}
// The UI manifest's deconstruct block, always from the live controller (job running, X-Ray, saved DNA).
function withDeconstruct(context) {
  const c = deconstructBridge.controller;
  if (!c || !context || typeof context !== "object") return context;
  const state = c.manifest();
  if (context.ui && typeof context.ui === "object") context.ui.deconstruct = state;
  if (context.capabilities && typeof context.capabilities === "object") context.capabilities.deconstruct = state.available;
  return context;
}

const STORE = "studio.assistant.v1";
const CHATS_STORE = "studio.chats.v1";
const OPEN_KEY = "studio.assistant.open";
const MAX_CHATS = 40;
const ICON = {
  send: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M10 15.5V4.5M5 9.5l5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  stop: '<svg viewBox="0 0 20 20" width="14" height="14"><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor"/></svg>',
  chev: '<svg class="as-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6 4.2 10 8l-4 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg class="as-chk" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3.5 8.4 6.6 11.4 12.6 4.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  fail: '<svg class="as-chk fail" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4.8 4.8 11.2 11.2M11.2 4.8 4.8 11.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  keep: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3.5 8.4 6.6 11.4 12.6 4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  undo: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M5.5 3.8 2.8 6.5l2.7 2.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.2 6.5h6a3.6 3.6 0 0 1 0 7.2H7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  ear: '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 10h1.6M6.2 7v6M9.4 4.5v11M12.6 7.5v5M15.8 9v2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  spin: '<span class="as-vspin" aria-hidden="true"></span>',
};

// hooks: context(), song() (the Vibe Song IR), catalog(), applyPatch(patch), actions{name: fn(args) -> label},
// mountHum(mel, meta), mountScore(model, meta), uploadAudio(file), openInVibe(id), useInCover(id), checkout(v),
// toast(text), legacyChat() (older Vibe chat to carry over). v0.5: getFocus() / clearFocus() (the Focus Selection),
// currentVersion() (the version before a patch), discardVersion(prevV, v), renderMasterWav() (the mix as WAV bytes).
export function createAssistant(hooks) {
  const app = document.querySelector(".app");
  const picker = setupProducerModel($("as-model"), stemCapabilities());
  const log = $("as-log"), input = $("as-input");
  let store = loadStore();
  let data = activeChat();
  let streaming = null;
  let unread = false;
  let hint = "";   // one quiet line under the greeting, e.g. when no model is configured
  let hello = "Ask anything about the studio, describe a vibe, or hum a melody.";

  function makeChat({ title = "New chat", projectId = null, messages = [] } = {}) {
    const now = Date.now();
    return { id: `c-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`, title: String(title || "New chat").slice(0, 60), projectId, createdAt: now, updatedAt: now, messages };
  }
  function loadStore() {
    try {
      const s = JSON.parse(localStorage.getItem(CHATS_STORE) || "null");
      if (s && Array.isArray(s.chats) && s.chats.length) {
        if (!s.projectChats || typeof s.projectChats !== "object") s.projectChats = {};
        if (!s.chats.some((c) => c.id === s.activeId)) s.activeId = s.chats[0].id;
        return s;
      }
    } catch {}
    // One-time seamless migration from single-chat studio.assistant.v1
    let msgs = [];
    try { const d = JSON.parse(localStorage.getItem(STORE) || "null"); if (Array.isArray(d?.messages)) msgs = d.messages; } catch {}
    if (!msgs.length) {
      msgs = (hooks.legacyChat?.() || []).filter((m) => m.content).map((m) => ({
        role: m.role, content: m.content, at: m.at, v: m.v,
        pills: (m.badges || []).map((b) => ({ ok: true, text: badgeText(b) || String(b?.text || "") })),
      })).slice(-40);
    }
    const pid = hooks.projectId?.() || null;
    const songTitle = hooks.song?.()?.title;
    const first = makeChat({ title: songTitle && songTitle !== "Untitled Vibe" ? `${songTitle} chat` : "Producer", projectId: pid, messages: msgs });
    return { activeId: first.id, projectChats: pid ? { [pid]: first.id } : {}, chats: [first] };
  }
  function activeChat() {
    let c = store.chats.find((x) => x.id === store.activeId);
    if (!c) { c = store.chats[0] || makeChat({ title: "Producer", projectId: hooks.projectId?.() || null }); if (!store.chats.length) store.chats.push(c); store.activeId = c.id; }
    return c;
  }
  function save() {
    data.messages = data.messages.slice(-80);
    data.updatedAt = Date.now();
    const pid = hooks.projectId?.();
    if (pid && !data.projectId) data.projectId = pid;
    if (pid) store.projectChats[pid] = data.id;
    store.chats.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (store.chats.length > MAX_CHATS) store.chats = store.chats.slice(0, MAX_CHATS);
    try { localStorage.setItem(CHATS_STORE, JSON.stringify(store)); } catch {}
    syncChatHeader();
  }
  function syncChatHeader() {
    const nm = $("as-chat-name");
    if (nm) nm.textContent = data?.title || "Producer";
  }
  function relChatTime(at) {
    if (!at) return "";
    const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (sec < 45) return "Just now";
    if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
    if (sec < 172800) return "Yesterday";
    return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  // ---------- open / closed, the live tile
  function setOpen(open, { focus = true } = {}) {
    app.classList.toggle("as-open", open);
    try { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); } catch {}
    if (open) { unread = false; tile(); requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; if (focus) input.focus(); }); }
    hooks.onResize?.();
  }
  const isOpen = () => app.classList.contains("as-open");
  function tile() {
    const state = streaming || hum.busy || listening ? "working" : unread ? "ready" : "idle";
    for (const t of document.querySelectorAll(".as-tile")) t.dataset.state = state;
    $("as-rail-tile").setAttribute("aria-label", state === "ready" ? "Producer - answer ready" : state === "working" ? "Producer - working" : "Producer");
  }

  // ---------- log
  function render() {
    log.replaceChildren();
    if (!data.messages.length) {
      const box = el("div", "as-hello", hello);
      if (hint) box.append(el("span", "as-hint", hint));
      log.append(box);
    }
    for (const m of data.messages) log.append(messageEl(m));
    log.scrollTop = log.scrollHeight;
  }

  // Language-adaptive Nornwave thinking trace: turns structured server events into calm, human-readable steps
  // matching the language of the user's request, with zero engineering jargon (no char counts, ms, or raw keys).
  const isRu = (text) => /[А-Яа-яЁё]/.test(String(text || ""));
  const msgIsRu = (m) => (m.lang ? m.lang === "ru" : isRu(m.content));
  const ruPlural = (n, one, few, many) => {
    const k = n % 100, d = n % 10;
    if (k >= 11 && k <= 19) return many;
    if (d === 1) return one;
    if (d >= 2 && d <= 4) return few;
    return many;
  };
  const SKILL_NAMES = {
    "j-rock-anime": { en: "J-Rock / Anime", ru: "J-Rock / Аниме" },
    "soviet-post-punk": { en: "Post-Punk", ru: "Пост-панк" },
    "stadium-90s-pop": { en: "90s Stadium Pop", ru: "90s Стадионный поп" },
    "lofi-hiphop": { en: "Lo-Fi Hip-Hop", ru: "Lo-Fi хип-хоп" },
    "parody-cover": { en: "Parody & Cover", ru: "Кавер и пародия" },
    "mixing-mastering": { en: "Mixing & Dynamics", ru: "Сведение и динамика" },
  };
  const ISSUE_NAMES = {
    mud: { en: "low-end mud", ru: "грязь в низах" },
    clash: { en: "harmonic clash", ru: "диссонанс" },
    out_of_scale: { en: "off-key notes", ru: "ноты мимо лада" },
    flat_energy: { en: "flat dynamics", ru: "ровную динамику" },
    clipping: { en: "headroom risk", ru: "перегруз по громкости" },
    empty: { en: "empty track", ru: "пустой слой" },
  };
  // Earshot flags in plain words (the acoustic report's fixed vocabulary).
  const EARS_FLAGS = {
    clipping: { en: "clipping", ru: "перегруз" },
    dc_offset: { en: "DC offset", ru: "смещение постоянной" },
    muddy_low_mids: { en: "muddy low mids", ru: "грязь в низкой середине" },
    harsh_presence: { en: "harsh highs", ru: "резкий верх" },
    thin_low_end: { en: "thin low end", ru: "мало низа" },
    over_compressed: { en: "over-compressed", ru: "пережат" },
    too_quiet: { en: "too quiet", ru: "слишком тихо" },
    narrow_mono: { en: "narrow stereo", ru: "узкая стереобаза" },
    phase_issues: { en: "phase issues", ru: "проблемы с фазой" },
    cut_tail: { en: "cut-off tail", ru: "обрезанный хвост" },
    clicks: { en: "clicks", ru: "щелчки" },
  };
  const prettySkill = (name, ru) => SKILL_NAMES[name]?.[ru ? "ru" : "en"] || String(name || "").replace(/[-_]+/g, " ");
  function humanTraceStep(t, ru, hasSong) {
    if (t.kind === "skill") {
      const label = prettySkill(t.name, ru);
      return ru ? `Ориентир - ${label}` : `Using ${label} playbook`;
    }
    if (t.kind === "reference") {
      const label = t.title || prettySkill(t.name, ru);
      return ru ? `Разбор - ${label}` : `Studied ${label}`;
    }
    if (t.kind === "critic") {
      const score = t.score;
      const issues = Array.isArray(t.issues) ? [...new Set(t.issues)] : [];
      if (score == null) return ru ? "Проверил гармонию и баланс" : "Checked harmony and balance";
      if (!issues.length) {
        return ru ? `Проверил гармонию и баланс - чисто (${score}/100)` : `Checked harmony and balance - clean (${score}/100)`;
      }
      const names = issues.slice(0, 2).map((k) => ISSUE_NAMES[k]?.[ru ? "ru" : "en"] || k).join(", ");
      return ru ? `Проверил микс (${score}/100) - заметил ${names}` : `Checked mix (${score}/100) - spotted ${names}`;
    }
    if (t.kind === "focus") {
      const where = [t.layer, t.section].filter(Boolean).join(" · ");
      return ru ? `Фокус - ${where || "выбранный слой"}` : `Focused on ${where || "the selection"}`;
    }
    if (t.kind === "taste") return ru ? "Учёл твой вкус" : "Applied your taste memory";
    if (t.kind === "ears") {
      const lufs = Number.isFinite(+t.lufs) && t.lufs !== null && t.lufs !== "" ? (+t.lufs).toFixed(1) : null;
      const flags = Array.isArray(t.flags) ? t.flags.slice(0, 2).map((f) => EARS_FLAGS[f]?.[ru ? "ru" : "en"] || String(f).replace(/_/g, " ")) : [];
      const base = ru ? `Прослушал микс${lufs ? ` - ${lufs} LUFS` : ""}` : `Listened to mix${lufs ? ` - ${lufs} LUFS` : ""}`;
      return flags.length ? `${base}, ${ru ? "заметил" : "heard"} ${flags.join(", ")}` : base;
    }
    if (t.kind === "prompt") {
      if (ru) return hasSong ? "Продумываю правки аранжировки..." : "Продумываю аранжировку...";
      return hasSong ? "Composing arrangement updates..." : "Composing arrangement...";
    }
    if (t.kind === "result") {
      const sec = typeof t.seconds === "number" ? (t.seconds < 10 ? t.seconds.toFixed(1) : String(Math.round(t.seconds))) : null;
      if (t.ok === false) return ru ? "Остановился на ошибке" : "Stopped on error";
      return ru ? (sec ? `Готово за ${sec}с` : "Готово") : (sec ? `Finished in ${sec}s` : "Finished");
    }
    return t.step || "";
  }
  function traceEl(m) {
    const ru = msgIsRu(m);
    const live = m.phase === "thinking";
    const hasSong = Boolean(hooks.song?.()?.layers?.length);
    const raw = m.traces || [];
    const shown = live ? raw : raw.filter((t) => t.kind !== "prompt" && t.kind !== "result");
    const res = raw.find((t) => t.kind === "result");
    const secVal = typeof res?.seconds === "number" ? res.seconds : typeof m.seconds === "number" ? m.seconds : null;
    const sec = secVal != null ? (secVal < 10 ? secVal.toFixed(1) : String(Math.round(secVal))) : null;

    let label;
    if (live) {
      const last = raw[raw.length - 1];
      label = last ? humanTraceStep(last, ru, hasSong) : (ru ? "Думаю..." : "Thinking...");
    } else if (ru) {
      label = sec ? `Продумал за ${sec}с` : "Продумал";
    } else {
      label = sec ? `Thought for ${sec}s` : "Thought";
    }

    if (!shown.length) return el("div", `as-trace-solo${live ? " live" : ""}`, label);
    const d = el("details", "as-trace");
    if (m.traceOpen) d.open = true;
    d.ontoggle = () => { m.traceOpen = d.open; };
    const sum = el("summary", live ? "live" : "");
    sum.insertAdjacentHTML("beforeend", ICON.chev);
    sum.append(el("span", "as-trace-label", label));
    const list = el("div", "as-steps");
    for (const t of shown) {
      const text = humanTraceStep(t, ru, hasSong);
      if (!text) continue;
      const row = el("div", "as-step");
      row.append(el("i", "", "·"), el("span", "", text));
      list.append(row);
    }
    d.append(sum, list);
    return d;
  }

  // Nornwave-style collapsible changes footer: one calm single line by default, expands into a quiet left-ruled list.
  function changesEl(m) {
    const ru = msgIsRu(m);
    const pills = m.pills || [];
    const failed = pills.filter((p) => !p.ok).length;
    const makeVer = () => {
      if (!m.v) return null;
      const v = btn("as-ver-tag", m.v, (e) => { e.preventDefault(); e.stopPropagation(); hooks.checkout(m.v); });
      v.title = ru ? `Открыть ${m.v}` : `Open ${m.v} in Vibe`;
      const verdict = verdictEl(m, ru);
      if (!verdict) return v;
      const group = el("span", "as-ver-group");
      group.append(v, verdict);
      return group;
    };
    if (!pills.length) {
      const bar = el("div", "as-chg-single");
      const v = makeVer(); if (v) bar.append(v);
      return bar;
    }
    if (pills.length === 1) {
      const p = pills[0];
      const bar = el("div", `as-chg-single${p.ok ? "" : " has-fail"}`);
      bar.insertAdjacentHTML("beforeend", p.ok ? ICON.check : ICON.fail);
      bar.append(el("span", "as-chg-text", p.text));
      const v = makeVer(); if (v) bar.append(v);
      return bar;
    }
    const d = el("details", `as-changes${failed ? " has-fail" : ""}`);
    if (m.changesOpen) d.open = true;
    d.ontoggle = () => { m.changesOpen = d.open; };
    const sum = el("summary", "as-chg-sum");
    sum.insertAdjacentHTML("beforeend", failed ? ICON.fail : ICON.check);
    const countLabel = ru
      ? `${pills.length} ${ruPlural(pills.length, "изменение", "изменения", "изменений")}`
      : `${pills.length} changes`;
    const title = failed ? `${countLabel} · ${failed} ${ru ? "ошиб." : "failed"}` : countLabel;
    sum.append(el("span", "as-chg-title", title));
    sum.insertAdjacentHTML("beforeend", ICON.chev);
    const v = makeVer();
    if (v) { sum.append(el("span", "grow"), v); }
    const list = el("div", "as-chg-list");
    for (const p of pills) {
      const row = el("div", `as-chg-item${p.ok ? "" : " fail"}`);
      row.insertAdjacentHTML("beforeend", p.ok ? ICON.check : ICON.fail);
      row.append(el("span", "", p.text));
      list.append(row);
    }
    d.append(sum, list);
    return d;
  }

  // Keep / Discard on the newest version a reply made; after a choice, one quiet word in their place.
  const latestVersionMessage = () => { for (let i = data.messages.length - 1; i >= 0; i--) { const x = data.messages[i]; if (x.role !== "user" && x.v) return x; } return null; };
  function verdictEl(m, ru) {
    if (m.verdict) return el("span", `as-verdict-done ${m.verdict}`, m.verdict === "kept" ? (ru ? "Оставлено" : "Kept") : (ru ? "Откачено" : "Discarded"));
    if (m.phase || latestVersionMessage() !== m) return null;
    const box = el("span", "as-verdict");
    const keep = btn("as-ver-tag as-keep-btn", "", (e) => { e.preventDefault(); e.stopPropagation(); decide(m, "kept", box); });
    keep.insertAdjacentHTML("afterbegin", ICON.keep);
    keep.append(el("span", "", ru ? "Оставить" : "Keep"));
    keep.dataset.tip = ru ? "Оставить и запомнить вкус" : "Keep and remember this taste";
    const discard = btn("as-ver-tag as-discard-btn", "", (e) => { e.preventDefault(); e.stopPropagation(); decide(m, "discarded", box); });
    discard.insertAdjacentHTML("afterbegin", ICON.undo);
    discard.append(el("span", "", ru ? "Откатить" : "Discard"));
    discard.dataset.tip = ru ? `Вернуться к ${m.prevV || "прошлой версии"}` : `Back to ${m.prevV || "the previous version"}`;
    box.append(keep, discard);
    return box;
  }
  function tasteMeta(m) {
    const song = hooks.song?.() || {};
    const instruments = [...new Set((song.layers || []).map((l) => l.instrument).filter((x) => x && x !== "stem"))].slice(0, 8);
    return { title: song.title || "", bpm: song.bpm || null, key: song.key || "", instruments, summary: (m.pills || []).map((p) => p.text).slice(0, 4) };
  }
  function tasteSignal(action, meta) {
    fetch("/api/taste/signal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, meta }) }).catch(() => {});
  }
  async function decide(m, verdict, box) {
    if (m.verdict) return;
    const meta = tasteMeta(m); // the version being judged, read before a discard moves away from it
    m.verdict = verdict;
    save();
    const host = box.closest(".as-chg-single, .as-changes");
    if (host) host.replaceWith(changesEl(m));
    if (verdict === "kept") {
      tasteSignal("keep", meta);
      hooks.toast?.("Saved to taste memory");
      return;
    }
    tasteSignal("discard", meta);
    try {
      if (hooks.discardVersion) await hooks.discardVersion(m.prevV || null, m.v);
      else if (m.prevV && hooks.checkout) await hooks.checkout(m.prevV);
      else await hooks.actions?.undo?.();
      hooks.toast?.(m.prevV ? `Back to ${m.prevV}` : "Change discarded");
    } catch (e) { hooks.toast?.(String(e.message || e)); }
  }

  function messageEl(m) {
    const wrap = el("div", `as-msg ${m.role === "user" ? "me" : "ai"}`);
    const text = m.role === "user" ? m.content : prose(m.content);
    if (m.role !== "user" && (m.traces?.length || m.phase === "thinking")) wrap.append(traceEl(m));
    if (text && m.role === "user") wrap.append(el("div", "as-text", text));
    else if (text) { const t = el("div", "as-text md"); t.append(renderMarkdown(text, { partial: Boolean(m.phase) })); wrap.append(t); }
    if (m.role !== "user") {
      if (m.pills?.length || m.v) wrap.append(changesEl(m));
      if (m.error) wrap.append(el("div", "as-error", m.error));
    }
    return wrap;
  }

  function apiMessages() {
    return data.messages.filter((m) => m.content || m.pills?.length).slice(-16).map((m) => ({
      role: m.role,
      content: m.role === "user" ? m.content : `${prose(m.content)}${m.pills?.length ? `\n[done: ${m.pills.map((p) => (p.ok ? p.text : `failed - ${p.text}`)).join("; ")}]` : ""}${m.verdict ? `\n[user ${m.verdict} ${m.v || "this version"}]` : ""}`,
    }));
  }

  // ---------- one turn: stream the reply, run its action blocks in order as they arrive
  async function send(text, opts = {}) {
    text = String(text || "").trim();
    if (!text || streaming) return;
    const listenReport = opts?.listenReport || null;
    const turnFocus = currentFocus();
    if (!isOpen()) setOpen(true, { focus: false });
    input.value = ""; autoSize();
    if (!data.messages.length && (!data.title || data.title === "New chat" || data.title === "Producer")) {
      data.title = text.replace(/\s+/g, " ").slice(0, 42);
      syncChatHeader();
    }
    data.messages.push({ role: "user", content: text, at: Date.now() });
    const reply = { role: "assistant", content: "", at: Date.now(), pills: [], traces: [], lang: isRu(text) ? "ru" : "en", phase: "thinking", verdict: null };
    data.messages.push(reply);
    render();
    const node = log.lastElementChild;
    // Patch each message slot independently so streaming prose tokens never recreate or flicker the trace/changes DOM.
    let traceNode = node.querySelector(".as-trace, .as-trace-solo");
    let textNode = null, applyNode = null, chgNode = null, errNode = null;
    let lastTraceKey = "", lastTextKey = "", lastApplyLabel = "", lastChgKey = "", lastErr = "";
    let pendingOps = 0;
    let rafId = 0;
    const applyingLabel = () => {
      if (!reply.phase && !pendingOps) return "";
      const kind = openBlockKind(reply.content);
      const ru = msgIsRu(reply);
      if (kind === "song-patch") return ru ? "Собираю партии и применяю к треку..." : "Writing layers to track...";
      if (kind === "studio-actions" || pendingOps > 0) return ru ? "Применяю изменения к треку..." : "Applying changes to track...";
      return "";
    };
    const flush = () => {
      rafId = 0;
      const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 64;
      const liveTrace = reply.phase === "thinking";
      const resT = (reply.traces || []).find((t) => t.kind === "result");
      const traceKey = `${liveTrace ? 1 : 0}|${reply.traces.length}|${resT?.seconds ?? reply.seconds ?? ""}`;
      if (traceKey !== lastTraceKey && (reply.traces.length || liveTrace)) {
        lastTraceKey = traceKey;
        const next = traceEl(reply);
        // Update summary text in place when the steps list did not change, so open details never replay reveal animation.
        const sameSteps = traceNode?.tagName === "DETAILS" && next.tagName === "DETAILS"
          && traceNode.querySelector(".as-steps")?.textContent === next.querySelector(".as-steps")?.textContent;
        if (sameSteps) {
          const s0 = traceNode.querySelector("summary"), s1 = next.querySelector("summary");
          if (s0 && s1) {
            s0.className = s1.className;
            const l0 = s0.querySelector(".as-trace-label"), l1 = s1.querySelector(".as-trace-label");
            if (l0 && l1) l0.textContent = l1.textContent;
          }
        } else if (traceNode) {
          traceNode.replaceWith(next);
          traceNode = next;
        } else {
          node.prepend(next);
          traceNode = next;
        }
      }
      const txt = prose(reply.content);
      const textKey = `${txt}|${reply.phase ? 1 : 0}`;
      if (textKey !== lastTextKey) {
        lastTextKey = textKey;
        if (txt) {
          if (!textNode) {
            textNode = el("div", "as-text md");
            if (traceNode) traceNode.after(textNode); else node.prepend(textNode);
          }
          textNode.replaceChildren(renderMarkdown(txt, { partial: Boolean(reply.phase) }));
        } else if (textNode) {
          textNode.remove(); textNode = null;
        }
      }
      const appLbl = applyingLabel();
      if (appLbl !== lastApplyLabel) {
        lastApplyLabel = appLbl;
        app.classList.toggle("is-applying", Boolean(appLbl));
        if (appLbl) {
          if (!applyNode) {
            applyNode = el("div", "as-applying");
            const eq = el("span", "as-eq");
            eq.append(el("i"), el("i"), el("i"));
            applyNode.append(eq, el("span", "as-applying-text", appLbl));
            if (chgNode) chgNode.before(applyNode);
            else if (errNode) errNode.before(applyNode);
            else node.append(applyNode);
          } else {
            const sp = applyNode.querySelector(".as-applying-text");
            if (sp) sp.textContent = appLbl;
          }
        } else if (applyNode) {
          applyNode.remove(); applyNode = null;
        }
      }
      const chgKey = `${reply.v || ""}|${reply.phase ? 1 : 0}|${reply.verdict || ""}|${reply.pills.map((p) => `${p.ok ? 1 : 0}:${p.text}`).join("|")}`;
      if (chgKey !== lastChgKey) {
        lastChgKey = chgKey;
        if (reply.pills.length || reply.v) {
          const next = changesEl(reply);
          if (chgNode) chgNode.replaceWith(next);
          else if (errNode) errNode.before(next);
          else node.append(next);
          chgNode = next;
          // A newer version retires the Keep / Discard choice on older replies.
          if (reply.v) for (const old of log.querySelectorAll(".as-verdict")) if (!node.contains(old)) old.remove();
        } else if (chgNode) {
          chgNode.remove(); chgNode = null;
        }
      }
      const err = reply.error || "";
      if (err !== lastErr) {
        lastErr = err;
        if (err) {
          if (!errNode) { errNode = el("div", "as-error"); node.append(errNode); }
          errNode.textContent = err;
        } else if (errNode) {
          errNode.remove(); errNode = null;
        }
      }
      if (nearBottom) log.scrollTop = log.scrollHeight;
    };
    const update = (immediate = false) => {
      if (immediate) { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } flush(); return; }
      if (!rafId) rafId = requestAnimationFrame(flush);
    };
    const ctrl = new AbortController();
    streaming = ctrl; setSending(true); tile();
    const t0 = performance.now();
    let chain = Promise.resolve();
    const run = (fn) => {
      pendingOps++;
      update(true);
      chain = chain.then(fn)
        .catch((e) => { reply.pills.push({ ok: false, text: String(e.message || e) }); })
        .finally(() => { pendingOps = Math.max(0, pendingOps - 1); update(true); });
    };
    try {
      const producerModel = (await picker)?.();
      const r = await fetch("/api/vibe/chat", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: ctrl.signal,
        body: JSON.stringify({ producerModel, messages: apiMessages(), songIr: hooks.song(), catalog: hooks.catalog(), context: withDeconstruct(hooks.context()), focus: turnFocus, listenReport }),
      });
      if (r.status === 400) throw new Error((await r.json()).error);
      if (!r.ok || !r.body) throw new Error(`Assistant unavailable (HTTP ${r.status})`);
      await readSse(r.body, (event, payload) => {
        if (event === "delta") {
          if (!reply.content) reply.ttft = Math.round(performance.now() - t0);
          reply.content += payload.text; reply.phase = "writing"; update();
        } else if (event === "actions") {
          const list = Array.isArray(payload) ? payload : payload?.actions || [];
          run(() => runActions(list, reply, update, { listened: Boolean(listenReport) }));
        } else if (event === "patch") {
          run(() => {
            if (reply.prevV === undefined) reply.prevV = hooks.currentVersion?.() || null;
            // The Focus Selection the model saw rides on the patch as a hard edit boundary (song_ir applyPatch).
            const patch = !turnFocus ? payload : Array.isArray(payload) ? { ops: payload, _focus: turnFocus } : { ...payload, _focus: payload?._focus || turnFocus };
            const res = hooks.applyPatch(patch);
            for (const b of res.badges || []) { const text = badgeText(b); if (text) reply.pills.push({ ok: true, text }); }
            for (const s of res.skipped || []) reply.pills.push({ ok: false, text: skipText(s) });
            if (res.v) reply.v = res.v;
          });
        } else if (event === "trace") {
          if (payload?.step || payload?.kind) {
            reply.traces.push({
              step: String(payload.step || ""),
              kind: payload.kind || "",
              name: payload.name || "",
              score: payload.score,
              issues: payload.issues,
              ok: payload.ok,
              seconds: payload.seconds,
              layer: payload.layer || "",
              section: payload.section || "",
              tier: payload.tier || "",
              flags: payload.flags,
              lufs: payload.lufs ?? (payload.kind === "ears" ? listenReport?.acoustic?.lufs_est ?? null : null),
            });
            update(true);
          }
        } else if (event === "error") {
          reply.error = payload.message; update(true);
        } else if (event === "done") {
          reply.seconds = payload.seconds;
        }
      });
      await chain;
    } catch (e) {
      reply.error = e.name === "AbortError" ? "Stopped" : String(e.message || e);
    } finally {
      reply.phase = null;
      reply.total = Math.round(performance.now() - t0);
      if (!reply.content && !reply.error && !reply.pills.length) reply.error = "No reply";
      app.classList.remove("is-applying");
      save();
      streaming = null; setSending(false);
      if (!isOpen()) unread = true;
      tile(); update(true);
    }
    // A listen_and_improve action asked during this reply runs now that the stream is free.
    if (queuedListen != null) { const goal = queuedListen; queuedListen = null; listenAndImprove(goal); }
  }

  // Actions the assistant runs itself. listen_and_improve renders and listens once the reply ends; a reply that already
  // answered a listen report cannot queue another, so the loop always closes.
  let queuedListen = null;
  const ownActions = (ctx) => ({
    listen_and_improve: ({ goal } = {}) => {
      if (ctx.listened) return "";
      queuedListen = String(goal || "");
      return "Listening to the mix next";
    },
  });

  async function runActions(list, reply, update, ctx = {}) {
    const own = ownActions(ctx);
    for (const a of list) {
      const fn = own[a?.action] || hooks.actions[a?.action] || DECONSTRUCT_ACTIONS[a?.action];
      if (!fn) { reply.pills.push({ ok: false, text: `Unknown action ${a?.action}` }); update(); continue; }
      try { const label = await fn(a); if (label) reply.pills.push({ ok: true, text: label }); }
      catch (e) { reply.pills.push({ ok: false, text: String(e.message || e) }); }
      update();
    }
  }

  async function readSse(stream, on) {
    const reader = stream.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        let event = "message", body = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) body += line.slice(5).trim();
        }
        try { on(event, body ? JSON.parse(body) : {}); } catch (e) { console.warn("assistant event", e); }
      }
    }
  }

  function setSending(on) {
    const b = $("as-send");
    b.classList.toggle("stop", on);
    b.setAttribute("aria-label", on ? "Stop" : "Send");
    b.innerHTML = on ? ICON.stop : ICON.send;
    $("vb-mic").disabled = on || Boolean(hum.busy) || Boolean(hum.rec) || voice.active;
    if ($("as-voice")) $("as-voice").disabled = on || Boolean(hum.busy) || Boolean(hum.rec);
    if ($("as-listen")) $("as-listen").disabled = on || listening;
  }
  function autoSize() { input.style.height = "auto"; input.style.height = `${Math.min(160, input.scrollHeight + 2)}px`; }

  function newChat({ title = null, projectId = null, focus = true } = {}) {
    streaming?.abort();
    const pid = projectId ?? hooks.projectId?.() ?? null;
    const songTitle = hooks.song?.()?.title;
    const label = title || (songTitle && songTitle !== "Untitled Vibe" ? `${songTitle} chat` : "New chat");
    const c = makeChat({ title: label, projectId: pid });
    store.chats.unshift(c);
    store.activeId = c.id;
    if (pid) store.projectChats[pid] = c.id;
    data = c;
    save(); render();
    if (focus) input.focus();
    return c;
  }
  function selectChat(id) {
    const c = store.chats.find((x) => x.id === id);
    if (!c) return false;
    streaming?.abort();
    store.activeId = c.id;
    data = c;
    const pid = hooks.projectId?.();
    if (pid) store.projectChats[pid] = c.id;
    try { localStorage.setItem(CHATS_STORE, JSON.stringify(store)); } catch {}
    syncChatHeader(); render();
    return true;
  }
  function renameChat(id, title) {
    const c = store.chats.find((x) => x.id === id);
    const clean = String(title || "").trim().slice(0, 60);
    if (!c || !clean) return false;
    c.title = clean;
    try { localStorage.setItem(CHATS_STORE, JSON.stringify(store)); } catch {}
    syncChatHeader();
    return true;
  }
  function clearChat(id = data.id) {
    const c = store.chats.find((x) => x.id === id);
    if (!c) return false;
    if (c.id === data.id) streaming?.abort();
    c.messages = [];
    c.updatedAt = Date.now();
    try { localStorage.setItem(CHATS_STORE, JSON.stringify(store)); } catch {}
    if (c.id === data.id) render();
    return true;
  }
  function deleteChat(id) {
    const idx = store.chats.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    if (store.chats.length <= 1) { clearChat(id); return true; }
    if (id === data.id) streaming?.abort();
    store.chats.splice(idx, 1);
    for (const [k, v] of Object.entries(store.projectChats)) if (v === id) delete store.projectChats[k];
    if (store.activeId === id) { store.activeId = store.chats[0].id; data = store.chats[0]; }
    try { localStorage.setItem(CHATS_STORE, JSON.stringify(store)); } catch {}
    syncChatHeader(); render();
    return true;
  }
  function syncProject(projectId) {
    if (!projectId || streaming) return;
    const mapped = store.projectChats[projectId];
    if (mapped && mapped !== data.id && store.chats.some((c) => c.id === mapped)) {
      selectChat(mapped);
    }
  }
  function openChatPop() {
    const pop = $("chat-pop"), list = $("chat-pop-list");
    if (!pop || !list) return;
    const renderList = () => {
      list.replaceChildren();
      for (const c of store.chats) {
        const row = el("div", `chat-row${c.id === data.id ? " active" : ""}`);
        const info = el("div", "proj-info");
        const nameSpan = el("span", "proj-name", c.title || "New chat");
        const meta = el("span", "proj-meta", `${c.messages.length} ${c.messages.length === 1 ? "msg" : "msgs"}${c.updatedAt ? ` · ${relChatTime(c.updatedAt)}` : ""}`);
        info.append(nameSpan, meta);
        const acts = el("span", "chat-row-acts");
        const ren = btn("proj-mini", "✎", (e) => {
          e.stopPropagation();
          const field = el("input", "proj-rename");
          field.value = c.title || ""; field.maxLength = 60;
          nameSpan.replaceWith(field); field.focus(); field.select();
          let done = false;
          const finish = (ok) => { if (done) return; done = true; if (ok && field.value.trim()) renameChat(c.id, field.value); renderList(); };
          field.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); finish(true); } else if (ev.key === "Escape") { ev.preventDefault(); finish(false); } ev.stopPropagation(); };
          field.onblur = () => finish(true);
        });
        ren.title = "Rename chat";
        const clr = btn("proj-mini", "⌫", (e) => { e.stopPropagation(); clearChat(c.id); renderList(); hooks.toast?.("Chat cleared"); });
        clr.title = "Clear messages";
        const del = btn("proj-mini danger", "✕", (e) => { e.stopPropagation(); deleteChat(c.id); renderList(); });
        del.title = "Delete chat";
        acts.append(ren, clr, del);
        row.append(info, acts);
        row.onclick = () => { selectChat(c.id); pop.hidePopover(); };
        list.append(row);
      }
    };
    renderList();
    pop.showPopover();
    const a = $("as-chat-pick").getBoundingClientRect();
    pop.style.left = `${Math.max(12, Math.min(a.left, innerWidth - pop.offsetWidth - 12))}px`;
    pop.style.top = `${a.bottom + 6}px`;
  }

  // A message from elsewhere in the app (a Lego or Repaint result, a hum), shown as the assistant's.
  function note(m) {
    data.messages.push({ role: "assistant", at: Date.now(), content: m.content || "", v: m.v, pills: (m.badges || []).map((b) => ({ ok: true, text: badgeText(b) || String(b?.text || "") })) });
    save(); render();
    if (!isOpen()) { unread = true; tile(); }
  }

  // ---------- hum to melody: mic or audio file -> WAV -> SheetSage2 -> a locked melody layer in Vibe
  const recBar = $("vb-rec");
  const hum = { rec: null, timer: null, busy: null };

  function progress(text) {
    const wrap = el("span", "vb-progress busy");
    const bar = el("i"); bar.append(el("b"));
    wrap.append(el("span", "", text), bar);
    return wrap;
  }

  function recView(kind, d = {}) {
    recBar.replaceChildren();
    recBar.hidden = kind === "idle";
    $("vb-mic").disabled = kind !== "idle" || Boolean(streaming);
    if (kind === "recording") {
      const time = el("span", "vb-rec-time", "0:00");
      recBar.append(el("span", "vb-rec-dot"), time, el("span", "vb-rec-cap", `/ ${fmt(HUM_MAX_SECONDS)}`), el("span", "grow"),
        btn("btn ghost", "Upload file", () => { cancelRecording(); pickFile(); }),
        btn("btn", "Cancel", cancelRecording),
        btn("btn primary", "Stop", stopRecording));
      return time;
    }
    if (kind === "busy") recBar.append(progress(d.text));
    if (kind === "asking") recBar.append(el("span", "vb-rec-text", "Allow the microphone to start"), el("span", "grow"),
      btn("btn ghost", "Upload file", () => { cancelRecording(); pickFile(); }), btn("btn", "Cancel", cancelRecording));
    if (kind === "error") {
      recBar.append(el("span", "vb-rec-text", d.text), el("span", "grow"));
      if (d.upload) recBar.append(btn("btn primary", "Upload audio file", () => { recView("idle"); pickFile(); }));
      recBar.append(btn("btn ghost", "Close", () => recView("idle")));
    }
    return null;
  }

  async function startRecording() {
    if (hum.rec || hum.busy || streaming) return;
    if (!isOpen()) setOpen(true, { focus: false });
    const rec = new HumRecorder();
    hum.rec = rec;
    const asking = setTimeout(() => { if (hum.rec === rec && !rec.rec) recView("asking"); }, 300);
    try { await rec.start(); } catch (e) { clearTimeout(asking); if (hum.rec === rec) { hum.rec = null; recView("error", { text: e.message, upload: true }); } return; }
    clearTimeout(asking);
    if (hum.rec !== rec) { rec.cancel(); return; } // cancelled while the browser was asking
    const time = recView("recording");
    hum.timer = setInterval(() => {
      time.textContent = fmt(Math.floor(rec.seconds));
      if (rec.seconds >= HUM_MAX_SECONDS) stopRecording();
    }, 200);
  }
  function cancelRecording() { clearInterval(hum.timer); hum.rec?.cancel(); hum.rec = null; recView("idle"); }
  async function stopRecording() {
    const rec = hum.rec; if (!rec) return;
    clearInterval(hum.timer); hum.rec = null;
    const blob = await rec.stop();
    if (blob?.size) processHum(blob, "Hummed melody");
    else recView("error", { text: "Nothing was recorded", upload: true });
  }

  const fileInput = $("vb-file");
  function pickFile() { fileInput.click(); }
  fileInput.onchange = () => { const f = fileInput.files[0]; fileInput.value = ""; if (f) processHum(f, f.name.replace(/\.[^.]+$/, "") || "Audio sketch"); };

  async function processHum(blob, title) {
    if (hum.busy) return;
    hum.busy = title; tile();
    const stage = (text) => recView("busy", { text });
    try {
      stage("Preparing audio...");
      const { wav, seconds, clipped } = await prepareHum(blob);
      const stamp = new Date().toTimeString().slice(0, 5);
      const name = `${title} ${new Date().toISOString().slice(0, 10)} ${stamp.replace(":", "-")}.wav`;
      const res = await transcribeHum(wav, name, (s) => stage(s === "upload" ? `Uploading ${fmt(seconds)} of audio...` : "Listening & transcribing melody..."));
      const mel = scoreToMelody(res.abc);
      const got = hooks.mountHum(mel, { title, seconds, clipped, sessionId: res.sessionId });
      const keyName = got.key.replace(/^(\w)([#b]?)/, (m, t, a) => t + (a === "#" ? "♯" : a === "b" ? "♭" : ""));
      data.messages.push({ role: "user", content: `Hummed a melody (${fmt(seconds)})`, at: Date.now() });
      data.messages.push({
        role: "assistant", at: Date.now(), v: got.v, pills: [{ ok: true, text: "Added Hummed Melody · Grand Piano" }],
        content: `Got your hummed melody in ${keyName} at ${got.bpm} BPM and locked it as Layer 1 (${got.notes} notes, ${got.bars} ${got.bars === 1 ? "bar" : "bars"}${clipped ? `, first ${HUM_MAX_SECONDS} s` : ""}). Tell me what beat, bass or instruments to build around it.`,
      });
      save(); render();
      recView("idle");
      input.focus();
    } catch (e) {
      const msg = String(e.message || e);
      recView("error", { text: /^No |empty/.test(msg) ? msg : `Transcription failed: ${msg}`, upload: true });
    } finally { hum.busy = null; tile(); setSending(Boolean(streaming)); }
  }

  // ---------- a dropped audio file: the person picks what it becomes
  function chooseDrop(file) {
    if (hum.busy || hum.rec) return;
    if (!isOpen()) setOpen(true, { focus: false });
    recBar.replaceChildren(); recBar.hidden = false;
    const name = el("span", "vb-rec-text vb-drop-name", file.name); name.title = file.name;
    const top = el("div", "vb-drop-row"), acts = el("div", "vb-drop-row vb-drop-acts");
    top.append(name, btn("btn ghost", "Cancel", () => recView("idle")));
    acts.append(btn("btn", "Extract Notes", () => fileNotes(file)), btn("btn", "Split 6 Stems", () => fileTo("stems", file)), btn("btn", "Use in Cover", () => fileTo("cover", file)));
    recBar.append(top, acts);
    $("vb-mic").disabled = true;
  }

  const baseName = (file) => file.name.replace(/\.[^.]+$/, "") || "Audio";
  async function busyRun(label, fn) {
    if (hum.busy) return;
    hum.busy = label; tile();
    try { await fn((text) => recView("busy", { text })); recView("idle"); }
    catch (e) { recView("error", { text: String(e.message || e) }); }
    finally { hum.busy = null; tile(); setSending(Boolean(streaming)); }
  }
  const post = (user, reply, pills) => {
    data.messages.push({ role: "user", content: user, at: Date.now() }, { role: "assistant", content: reply, at: Date.now(), pills });
    save(); render();
  };

  // Any length of audio -> SheetSage2 score -> note layers in Vibe (joining the project when it has layers).
  function fileNotes(file) {
    return busyRun(file.name, async (stage) => {
      stage("Preparing audio...");
      const prep = await prepareHum(file, { maxSeconds: 900, quietMessage: "No sound found in this file" });
      const res = await transcribeHum(prep.wav, `${baseName(file)}.wav`, (s) => stage(s === "upload" ? `Uploading ${fmt(prep.seconds)} of audio...` : "Transcribing notes..."));
      const append = hooks.song().layers.length > 0;
      const got = hooks.mountScore(fromABC(res.abc), { title: baseName(file), append });
      post(`Extract notes from ${file.name}`, `${got.notes} notes from ${file.name} are now editable ${got.layers === 1 ? "layer" : "layers"} in Vibe.`, [{ ok: true, text: `Added ${got.title} notes` }]);
    });
  }

  function fileTo(kind, file) {
    return busyRun(file.name, async (stage) => {
      stage(`Uploading ${file.name}...`);
      const up = await hooks.uploadAudio(file);
      if (kind === "stems") {
        hooks.openInVibe(up.id);
        post(`Split ${file.name} into stems`, `Uploaded ${file.name} and started the 6-stem split in Vibe.`, [{ ok: true, text: "Uploaded" }, { ok: true, text: "Splitting stems" }]);
      } else {
        hooks.useInCover(up.id);
        post(`Make a cover of ${file.name}`, `Uploaded ${file.name}. Describe the new style in the Cover window and press Generate Cover.`, [{ ok: true, text: "Uploaded" }]);
      }
    });
  }

  // ---------- Native Claude Voice dictation (inline inside the composer, zero banners or layout shift)
  const MIC_SVG = {
    idle: '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="7.25" y="2.75" width="5.5" height="9.5" rx="2.75" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.75 9.5a5.25 5.25 0 0 0 10.5 0M10 14.75v2.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    active: '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="7" y="2.5" width="6" height="10" rx="3" fill="currentColor"/><path d="M4.75 9.5a5.25 5.25 0 0 0 10.5 0M10 14.75v2.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    spin: '<span class="as-vspin" aria-hidden="true"></span>',
  };
  const voice = {
    engine: null,        // "claude-cli" | "browser" | null
    active: false,
    warming: false,
    finalizing: false,
    prefix: "",
    heard: "",
    poll: 0,
    recog: null,
    pressAt: 0,
    holdTriggered: false,
    origPlaceholder: input.placeholder,
  };
  const voiceBtn = $("as-voice");
  const voiceMeter = $("as-vmeter");
  const composeBox = input.closest(".vb-input");

  async function probeVoice() {
    try {
      const r = await fetch("/api/voice/status");
      if (r.ok) {
        const s = await r.json();
        if (s.available && s.engine === "claude-cli") {
          voice.engine = "claude-cli";
          fetch("/api/voice/warm", { method: "POST" }).catch(() => {});
          return;
        }
      }
    } catch {}
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) voice.engine = "browser";
    else if (voiceBtn) voiceBtn.hidden = true;
  }

  function applyVoiceDraft(heardText) {
    const clean = String(heardText || "").trim();
    voice.heard = clean;
    const join = voice.prefix && clean ? `${voice.prefix} ${clean}` : (voice.prefix || clean);
    input.value = join;
    autoSize();
  }

  function renderVoiceUI() {
    if (!voiceBtn) return;
    const busy = voice.warming || voice.finalizing;
    voiceBtn.classList.toggle("listening", voice.active && !busy);
    voiceBtn.classList.toggle("busy", busy);
    voiceBtn.setAttribute("aria-pressed", String(voice.active));
    voiceBtn.innerHTML = busy ? MIC_SVG.spin : voice.active ? MIC_SVG.active : MIC_SVG.idle;
    const tip = voice.warming ? "Starting dictation..." : voice.finalizing ? "Finishing dictation..." : voice.active ? "Finish dictating  ⌘D · Esc cancel" : "Dictate  ⌘D";
    voiceBtn.dataset.tip = tip;
    voiceBtn.setAttribute("aria-label", tip);
    if (voiceMeter) voiceMeter.hidden = !(voice.active && !busy);
    if (composeBox) composeBox.classList.toggle("is-listening", voice.active);
    input.placeholder = voice.warming ? "Starting dictation..." : voice.active ? "Listening..." : voice.origPlaceholder;
  }

  async function startVoice() {
    if (voice.active || voice.warming || voice.finalizing || streaming || hum.rec || hum.busy) return;
    if (!voice.engine) await probeVoice();
    if (!voice.engine) { hooks.toast?.("Voice dictation needs Claude CLI or a browser with SpeechRecognition"); return; }
    setOpen(true, { focus: false });
    voice.prefix = input.value.trim();
    voice.heard = "";
    if (voice.engine === "claude-cli") {
      voice.warming = true;
      renderVoiceUI();
      try {
        const r = await fetch("/api/voice/start", { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || "Could not start dictation");
        voice.warming = false;
        voice.active = true;
        renderVoiceUI();
        setSending(Boolean(streaming));
        clearInterval(voice.poll);
        voice.poll = setInterval(async () => {
          if (!voice.active) return;
          try {
            const sr = await fetch("/api/voice/status");
            if (!sr.ok) return;
            const sd = await sr.json();
            if (sd.text && sd.text !== voice.heard) applyVoiceDraft(sd.text);
          } catch {}
        }, 80);
      } catch (e) {
        voice.warming = false;
        voice.active = false;
        renderVoiceUI();
        setSending(Boolean(streaming));
        hooks.toast?.(String(e.message || e));
      }
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || "en-US";
    let finalText = "";
    rec.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const t = ev.results[i][0]?.transcript || "";
        if (ev.results[i].isFinal) finalText += (finalText ? " " : "") + t.trim();
        else interim += t;
      }
      applyVoiceDraft([finalText, interim.trim()].filter(Boolean).join(" "));
    };
    rec.onerror = (ev) => {
      if (ev.error !== "aborted") hooks.toast?.(`Voice error: ${ev.error}`);
      voice.active = false; voice.recog = null; renderVoiceUI(); setSending(Boolean(streaming));
    };
    rec.onend = () => {
      if (voice.active) { voice.active = false; voice.recog = null; renderVoiceUI(); setSending(Boolean(streaming)); }
    };
    voice.recog = rec;
    voice.active = true;
    renderVoiceUI();
    setSending(Boolean(streaming));
    try { rec.start(); } catch (e) { voice.active = false; voice.recog = null; renderVoiceUI(); hooks.toast?.(String(e.message || e)); }
  }

  async function stopVoice({ sendAfter = false } = {}) {
    if (!voice.active) return;
    clearInterval(voice.poll); voice.poll = 0;
    voice.active = false;
    if (voice.engine === "claude-cli") {
      voice.finalizing = true;
      renderVoiceUI();
      try {
        const r = await fetch("/api/voice/stop", { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (d.text) applyVoiceDraft(d.text);
      } catch {}
      voice.finalizing = false;
      renderVoiceUI();
      setSending(Boolean(streaming));
      if (sendAfter && input.value.trim()) send(input.value);
      else input.focus();
      return;
    }
    try { voice.recog?.stop(); } catch {}
    voice.recog = null;
    renderVoiceUI();
    setSending(Boolean(streaming));
    if (sendAfter && input.value.trim()) send(input.value);
    else input.focus();
  }

  async function cancelVoice() {
    clearInterval(voice.poll); voice.poll = 0;
    const wasActive = voice.active || voice.warming || voice.finalizing;
    voice.active = false; voice.warming = false; voice.finalizing = false;
    if (voice.engine === "claude-cli" && wasActive) {
      fetch("/api/voice/cancel", { method: "POST" }).catch(() => {});
    }
    try { voice.recog?.abort(); } catch {}
    voice.recog = null;
    input.value = voice.prefix;
    autoSize();
    renderVoiceUI();
    setSending(Boolean(streaming));
  }

  function toggleVoice() {
    if (voice.active) stopVoice({ sendAfter: false });
    else if (voice.warming) cancelVoice();
    else startVoice();
  }

  // ---------- Focus Selection chip: what the Producer may edit, right above the input
  let focusState = null;
  const compose = document.querySelector(".as-compose");
  const focusBar = $("as-focus-bar") || (() => {
    const bar = el("div", "as-focus-bar");
    bar.id = "as-focus-bar"; bar.hidden = true;
    const box = compose?.querySelector(".vb-input");
    if (box) box.before(bar); else compose?.append(bar);
    return bar;
  })();
  const cleanFocus = (f) => (f && typeof f === "object" && f.layerId ? {
    layerId: String(f.layerId), layerName: String(f.layerName || f.layerId),
    ...(f.sectionId ? { sectionId: String(f.sectionId), sectionName: String(f.sectionName || f.sectionId) } : {}),
  } : null);
  function currentFocus() { return cleanFocus(hooks.getFocus?.()) || focusState; }
  function renderFocusBar() {
    if (!focusBar) return;
    focusBar.replaceChildren();
    focusBar.hidden = !focusState;
    if (!focusState) return;
    const label = `Focus: ${focusState.layerName}${focusState.sectionName ? ` · ${focusState.sectionName}` : ""}`;
    const chip = el("span", "as-focus-chip");
    chip.dataset.tip = "The Producer edits only this selection";
    chip.dataset.tipPos = "top";
    chip.append(el("i", "as-focus-dot"), el("span", "as-focus-text", label));
    const clear = btn("as-focus-clear", "×", () => { hooks.clearFocus?.(); setFocus(null); input.focus(); });
    clear.setAttribute("aria-label", "Clear focus");
    clear.dataset.tip = "Clear focus";
    clear.dataset.tipPos = "top";
    chip.append(clear);
    focusBar.append(chip);
  }
  function setFocus(f) { focusState = cleanFocus(f); renderFocusBar(); }
  function syncFocus() { setFocus(hooks.getFocus?.() || null); }

  // ---------- Listen & Improve: render the mix, let Earshot hear it, hand the report to the Producer
  const listenBox = input.closest(".vb-input");
  const listenBtn = $("as-listen") || (() => {
    const b = btn("as-voice as-listen", "");
    b.id = "as-listen";
    b.setAttribute("aria-label", "Listen & improve mix");
    b.dataset.tip = "Listen & improve mix";
    b.dataset.tipPos = "top";
    b.innerHTML = ICON.ear;
    const mic = $("vb-mic");
    if (mic && mic.parentNode === listenBox) mic.before(b); else listenBox?.append(b);
    return b;
  })();
  let listening = false;
  function renderListenUI() {
    if (!listenBtn) return;
    listenBtn.classList.toggle("busy", listening);
    listenBtn.disabled = listening || Boolean(streaming);
    listenBtn.innerHTML = listening ? ICON.spin : ICON.ear;
    const tip = listening ? "Listening to the mix..." : "Listen & improve mix";
    listenBtn.dataset.tip = tip;
    listenBtn.setAttribute("aria-label", tip);
  }
  async function listenAndImprove(goal = "") {
    if (streaming || listening) return null;
    goal = String(goal || "").trim();
    const lastUser = [...data.messages].reverse().find((m) => m.role === "user");
    const ru = isRu(goal || lastUser?.content || "");
    if (!hooks.renderMasterWav) { hooks.toast?.(ru ? "Нечем отрендерить микс" : "The mix renderer is not ready"); return null; }
    listening = true; renderListenUI(); tile();
    let result = null;
    try {
      const wav = await hooks.renderMasterWav();
      const size = wav?.byteLength ?? wav?.size ?? 0;
      if (!size) throw new Error(ru ? "Пока нечего слушать" : "Nothing to listen to yet");
      const q = goal ? `?prompt=${encodeURIComponent(goal.slice(0, 300))}` : "";
      const r = await fetch(`/api/vibe/listen${q}`, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Listening failed (HTTP ${r.status})`);
      result = { tier: d.tier || null, acoustic: d.acoustic || null, semantic: d.semantic || null, prompt_summary: d.prompt_summary || "" };
    } catch (e) {
      hooks.toast?.(String(e.message || e));
    } finally {
      listening = false; renderListenUI(); tile();
    }
    if (!result) return null;
    const ask = ru
      ? (goal ? `Послушай микс и улучши: ${goal}` : "Послушай текущий микс и улучши его по отчёту")
      : (goal ? `Listen to the mix and improve it: ${goal}` : "Listen to the current mix and improve it from the report");
    await send(ask, { listenReport: result });
    return result;
  }

  // ---------- wiring
  $("vb-mic").onclick = startRecording;
  if (listenBtn) listenBtn.onclick = () => listenAndImprove();
  if (voiceBtn) {
    voiceBtn.onpointerdown = (e) => {
      if (e.button !== 0) return;
      voice.pressAt = Date.now();
      voice.holdTriggered = false;
      if (!voice.active && !voice.warming) {
        voice.holdTriggered = true;
        startVoice();
      }
    };
    voiceBtn.onpointerup = () => {
      const heldMs = Date.now() - voice.pressAt;
      if (voice.holdTriggered) {
        voice.holdTriggered = false;
        if (heldMs >= 360 && voice.active) stopVoice({ sendAfter: false });
      } else {
        toggleVoice();
      }
    };
  }
  const panel = $("as-panel");
  panel.addEventListener("dragover", (e) => { if ([...e.dataTransfer.items].some((i) => i.kind === "file")) { e.preventDefault(); panel.classList.add("drop"); } });
  panel.addEventListener("dragleave", (e) => { if (!panel.contains(e.relatedTarget)) panel.classList.remove("drop"); });
  panel.addEventListener("drop", (e) => {
    panel.classList.remove("drop");
    const f = [...e.dataTransfer.files].find((x) => x.type.startsWith("audio/") || /\.(wav|mp3|flac|m4a|ogg|webm|aac)$/i.test(x.name));
    if (!f) return;
    e.preventDefault();
    chooseDrop(f);
  });
  input.addEventListener("input", autoSize);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (voice.active) stopVoice({ sendAfter: true }); else send(input.value); } });
  $("as-send").onclick = () => (streaming ? streaming.abort() : voice.active ? stopVoice({ sendAfter: true }) : send(input.value));
  $("as-new").onclick = () => newChat();
  $("as-rail-new").onclick = () => { setOpen(true); newChat(); };
  $("as-close").onclick = () => setOpen(false);
  $("as-rail-tile").onclick = () => setOpen(!isOpen());
  if ($("as-chat-pick")) $("as-chat-pick").onclick = openChatPop;
  if ($("chat-pop-new")) $("chat-pop-new").onclick = () => { $("chat-pop").hidePopover(); newChat(); };
  if ($("as-rail-hist")) $("as-rail-hist").onclick = () => { setOpen(true, { focus: false }); setTimeout(openChatPop, 180); };
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j") { e.preventDefault(); setOpen(!isOpen()); }
    else if (((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "d") || (e.altKey && !e.metaKey && !e.ctrlKey && e.code === "Space")) { e.preventDefault(); toggleVoice(); }
    else if (e.key === "Escape" && (voice.active || voice.warming)) { e.preventDefault(); cancelVoice(); }
    else if (e.key === "Escape" && hum.rec) cancelRecording();
  });
  probeVoice();

  const stored = localStorage.getItem(OPEN_KEY);
  setOpen(stored == null ? true : stored === "1", { focus: false });
  syncChatHeader(); setSending(false); render(); tile(); syncFocus();

  function setHint(text, greeting = null) {
    const next = String(text || "");
    if (next === hint && (!greeting || greeting === hello)) return;
    hint = next; if (greeting) hello = greeting;
    if (!data.messages.length) render();
  }

  // Open the panel with the cursor in the input, optionally starting a sentence for the person to finish.
  function focusInput(prefix = "") {
    setOpen(true, { focus: false });
    if (prefix && !input.value.trim()) input.value = prefix;
    autoSize();
    requestAnimationFrame(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
  }

  // The X-Ray sheet's "Build an original" hands its prompt to the Producer here.
  deconstructBridge.askProducer = (text) => { setOpen(true, { focus: false }); if (streaming) focusInput(text); else send(text); };

  return {
    send, note, setOpen, isOpen, setHint, focusInput, refreshChips: () => {}, startHum: startRecording, humFile: processHum, chooseFile: chooseDrop,
    newChat, selectChat, renameChat, clearChat, deleteChat, syncProject, openChatPop, listenAndImprove, setFocus, syncFocus,
    chatInfo: () => ({ currentId: data.id, currentTitle: data.title, total: store.chats.length }),
    listChats: () => store.chats.map((c) => ({ id: c.id, title: c.title, count: c.messages.length, active: c.id === data.id })),
    get messages() { return data.messages; },
  };
}
