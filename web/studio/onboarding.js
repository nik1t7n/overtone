// Mascot onboarding tour: one overlay whose spotlight and guide card glide from target to target.
// Pure ES module with no dependencies. The pure parts (steps, mascot SVG, placement maths, auto-start rule)
// are exported for Node tests; createOnboarding() owns the DOM and lives only in the browser.

export const LS_DONE = "overtone.onboarding.done.v1";
export const MASCOT_MOODS = ["wink", "rest", "vibe", "wow", "think", "done"];

// Each step names the element(s) it wraps. `pick: "first"` spotlights the first visible one,
// `pick: "union"` wraps every visible one together. No target means a centered card.
export const ONBOARDING_STEPS = [
  {
    id: "welcome", mood: "wink", center: true, next: "Let's go",
    title: "Hi, I'm your Producer",
    body: "Let me show you around Overtone in under a minute. You'll see how to shape a song, pick sounds and ask me for anything in plain words.",
  },
  {
    id: "energy", mood: "vibe", targets: ["#vv-stage"], tip: "Space to play",
    title: "Shape the energy",
    body: "Each dot is one part of the song. Drag it up to make that part bigger and louder, or down to make it quiet, and drag across the wave to jump around.",
  },
  {
    id: "instruments", mood: "rest", targets: ["#vv-tiles"], tip: "Click a name to focus",
    title: "Your instruments",
    body: "Every row is a live instrument: switch it on or off, hear it alone with Only, open its notes, or tap its sound for 16 ready-made tones. Click a name and I'll work on that track only.",
  },
  {
    id: "lab", mood: "wow", targets: ["#vv-lab"], peek: "Peek inside",
    title: "Sound Lab",
    body: "Your playground behind one button. Drag the mood pad, try safe variations, sprinkle risers, rain or vinyl crackle, or chop up your own samples.",
  },
  {
    id: "deconstruct", mood: "wow", targets: [".vv-dec"],
    title: "Take any song apart",
    body: "Drop in an MP3 or WAV and Overtone splits it into instruments, chords, structure and notes you can edit. It runs on your studio machine or right here in the browser.",
  },
  {
    id: "producer", mood: "think", targets: [".as-compose", "#as-panel"], openProducer: true, tip: "⌘D to dictate",
    title: "Just tell me",
    body: "Describe what you feel in your own words, or press the mic and say it. Tap the ear and I'll listen to your mix and clean up anything muddy or harsh.",
  },
  {
    id: "versions", mood: "rest", targets: ["#ver-btn", "#vv-meta"],
    title: "Nothing gets lost",
    body: "Every change saves a new version of this song, so you can compare any two side by side. Tell me Keep or Discard in the chat and I'll learn your taste.",
  },
  {
    id: "export", mood: "vibe", targets: ["#vb-export", "#mode-seg"], pick: "union",
    title: "Take it with you",
    body: "Download an MP3, a video, separate stems, a seamless loop, MIDI or a ready Ableton project. Flip to Studio for every track, a piano roll and a live spectrum.",
  },
  {
    id: "ready", mood: "done", center: true, next: "Start creating",
    title: "You're ready",
    body: "Go make something you love. Whenever you want this tour again, click my little face at the bottom of the sidebar.",
  },
];

const UI = { back: "Back", next: "Next", done: "Done", close: "Close tour", step: (i, n) => `Step ${i} of ${n}` };

// First visit for a real person: no done flag, not a WebDriver run, not ?notour=1. ?tour=1 always opens.
export function shouldAutoStart({ search = "", done = null, webdriver = false } = {}) {
  const q = new URLSearchParams(search);
  if (q.get("tour") === "1") return true;
  if (q.get("notour") === "1") return false;
  return !done && !webdriver;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r1 = (v) => Math.round(v * 100) / 100;

// Eyes lean toward a point, at most `max` px along each axis.
export function gazeToward(from, to, max = 3) {
  const vx = to.x - from.x, vy = to.y - from.y, len = Math.hypot(vx, vy);
  if (!(len > 1)) return { dx: 0, dy: 0 };
  return { dx: r1(clamp((vx / len) * max, -max, max)), dy: r1(clamp((vy / len) * max * 0.85, -max, max)) };
}

// Card placement beside the spotlight. Wide targets prefer below/above, narrow ones right/left.
// Falls back to the side with the most room, always clamped inside the viewport.
export function placeCard(spot, card, view, { gap = 14, margin = 12 } = {}) {
  const { w, h } = card;
  const maxX = Math.max(margin, view.w - w - margin), maxY = Math.max(margin, view.h - h - margin);
  if (!spot) return { x: r1(clamp((view.w - w) / 2, margin, maxX)), y: r1(clamp((view.h - h) / 2, margin, maxY)), side: "center" };
  const cx = spot.x + spot.w / 2, cy = spot.y + spot.h / 2;
  const sides = {
    right: { x: spot.x + spot.w + gap, y: clamp(cy - h / 2, margin, maxY), room: view.w - (spot.x + spot.w + gap) - margin - w },
    left: { x: spot.x - gap - w, y: clamp(cy - h / 2, margin, maxY), room: spot.x - gap - w - margin },
    bottom: { x: clamp(cx - w / 2, margin, maxX), y: spot.y + spot.h + gap, room: view.h - (spot.y + spot.h + gap) - margin - h },
    top: { x: clamp(cx - w / 2, margin, maxX), y: spot.y - gap - h, room: spot.y - gap - h - margin },
  };
  const order = spot.w > view.w * 0.42 ? ["bottom", "top", "left", "right"] : ["right", "left", "bottom", "top"];
  let side = order.find((s) => sides[s].room >= 0);
  if (!side) side = order.reduce((a, b) => (sides[b].room > sides[a].room ? b : a));
  const p = sides[side];
  return { x: r1(clamp(p.x, margin, maxX)), y: r1(clamp(p.y, margin, maxY)), side };
}

// ---------- mascot
// 52x52 squircle in the Producer tile's ink, a flowing emerald-to-amber harmonic crest along the bottom,
// and Meridian-style white eyes. Groups: gaze (translate toward the target) > open (eyes open on a mood
// change) > face (the mood's own motion), so the three motions never fight over one transform.
const EYE_L = 18.7, EYE_R = 33.3, EYE_Y = 23;
const pill = (cx, cls, y = 15.5, h = 15) => `<rect class="ob-e ${cls}" x="${r1(cx - 3.25)}" y="${y}" width="6.5" height="${h}" rx="3.25" fill="#fff"/>`;
const arc = (cx, cls) => `<path class="ob-e ${cls}" d="M${r1(cx - 4.9)} 25.4q4.9-7.3 9.8 0" stroke="#fff" stroke-width="3.7" stroke-linecap="round" fill="none"/>`;
const dot = (cx, cls) => `<circle class="ob-e ${cls}" cx="${cx}" cy="${EYE_Y}" r="5.3" fill="#fff"/>`;

const EYES = {
  rest: () => pill(EYE_L, "ob-e-l") + pill(EYE_R, "ob-e-r"),
  wink: () => pill(EYE_L, "ob-e-l") + arc(EYE_R, "ob-e-r"),
  vibe: () => pill(EYE_L, "ob-e-l", 16.5, 13) + pill(EYE_R, "ob-e-r", 16.5, 13),
  wow: () => dot(EYE_L, "ob-e-l") + dot(EYE_R, "ob-e-r"),
  think: () => pill(EYE_L + 1.2, "ob-e-l", 14.5, 15) + pill(EYE_R + 1.2, "ob-e-r", 17.5, 9),
  done: () => arc(EYE_L, "ob-e-l") + arc(EYE_R, "ob-e-r"),
};

// One wave period is 13 units; the crest is drawn wide enough to slide left by a full period forever.
const CREST = `M-13 43.5${"q3.25-2.6 6.5 0t6.5 0".repeat(6)}`;

export function renderMascotSvg(mood = "rest", gaze = {}) {
  const m = MASCOT_MOODS.includes(mood) ? mood : "rest";
  const dx = r1(clamp(Number(gaze.dx) || 0, -3, 3)), dy = r1(clamp(Number(gaze.dy) || 0, -3, 3));
  return `<svg class="ob-mascot" data-mood="${m}" viewBox="0 0 52 52" width="52" height="52" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">`
    + `<defs><clipPath id="ob-m-clip"><rect width="52" height="52" rx="13"/></clipPath>`
    + `<linearGradient id="ob-m-grad" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#f59e0b"/></linearGradient></defs>`
    + `<rect class="ob-m-body" width="52" height="52" rx="13" fill="#111820"/>`
    + `<g clip-path="url(#ob-m-clip)"><g class="ob-m-flow">`
    + `<path class="ob-m-fill" d="${CREST}V60H-13Z" fill="url(#ob-m-grad)" opacity=".16"/>`
    + `<path class="ob-m-wave" d="${CREST}" fill="none" stroke="url(#ob-m-grad)" stroke-width="1.6" stroke-linecap="round"/>`
    + `</g></g>`
    + `<g class="ob-m-gaze" style="transform:translate(${dx}px,${dy}px)"><g class="ob-m-open"><g class="ob-m-face">${EYES[m]()}</g></g></g>`
    + `<rect class="ob-m-rim" x=".5" y=".5" width="51" height="51" rx="12.5" fill="none" stroke="#fff" stroke-opacity=".07"/>`
    + `</svg>`;
}

// ---------- the live tour
export function createOnboarding(hooks = {}) {
  const steps = ONBOARDING_STEPS;
  // Browser storage only: outside a page (Node tests) the tour simply remembers nothing.
  const ls = () => (typeof document === "undefined" ? null : globalThis.localStorage);
  const store = {
    get: (k) => { try { return ls()?.getItem(k) ?? null; } catch { return null; } },
    set: (k, v) => { try { ls()?.setItem(k, v); } catch {} },
  };
  // The app rewrites the address bar while it boots, so ?tour=1 / ?notour=1 are read now.
  const bootSearch = typeof location === "undefined" ? "" : location.search;
  let root = null, spot = null, card = null, backdrop = null, els = {};
  let idx = -1, open = false, peeking = false, mood = null, frame = 0, settle = 0, ro = null, observed = null;

  const reduced = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  function visible(el) {
    if (!el || !el.isConnected || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 ? r : null;
  }

  function targetRect(step) {
    if (step.center) return null;
    const sels = peeking && step.peek ? [...step.targets, "#lab-pop"] : step.targets;
    const union = step.pick === "union" || (peeking && step.peek);
    const rects = [];
    let el = null;
    for (const sel of sels) {
      const node = document.querySelector(sel), r = visible(node);
      if (!r) continue;
      el ||= node;
      rects.push(r);
      if (!union) break;
    }
    if (!rects.length) return null;
    const x = Math.min(...rects.map((r) => r.left)), y = Math.min(...rects.map((r) => r.top));
    const x2 = Math.max(...rects.map((r) => r.right)), y2 = Math.max(...rects.map((r) => r.bottom));
    return { x, y, w: x2 - x, h: y2 - y, el };
  }

  function build() {
    if (root) return;
    root = document.createElement("div");
    root.className = "ob-root";
    root.setAttribute("popover", "manual");
    root.innerHTML = `<div class="ob-backdrop"></div><div class="ob-spot" aria-hidden="true"></div>`
      + `<section class="ob-card" role="dialog" aria-modal="false" aria-labelledby="ob-title">`
      + `<header class="ob-head"><span class="ob-mascot-wrap"></span><h2 class="ob-title" id="ob-title"></h2>`
      + `<button class="ob-x" type="button"><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></header>`
      + `<p class="ob-body"></p><div class="ob-extra"></div>`
      + `<footer class="ob-foot"><div class="ob-dots" role="group"></div><span class="ob-grow"></span>`
      + `<button class="ob-btn ob-back" type="button"></button><button class="ob-btn ob-next" type="button"></button></footer></section>`;
    document.body.append(root);
    backdrop = root.querySelector(".ob-backdrop");
    spot = root.querySelector(".ob-spot");
    card = root.querySelector(".ob-card");
    els = {
      mascot: root.querySelector(".ob-mascot-wrap"), title: root.querySelector(".ob-title"), body: root.querySelector(".ob-body"),
      extra: root.querySelector(".ob-extra"), dots: root.querySelector(".ob-dots"), back: root.querySelector(".ob-back"),
      next: root.querySelector(".ob-next"), x: root.querySelector(".ob-x"),
    };
    els.dots.innerHTML = steps.map((_, i) => `<button type="button" class="ob-dot" data-i="${i}"></button>`).join("");
    els.dots.onclick = (e) => { const b = e.target.closest(".ob-dot"); if (b) go(Number(b.dataset.i)); };
    els.back.onclick = () => back();
    els.next.onclick = () => next();
    els.x.onclick = () => stop();
    ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;
  }

  function setMood(m) {
    if (m === mood) return;
    mood = m;
    els.mascot.innerHTML = renderMascotSvg(m);
    // The eyes open into the new mood; the very first render skips it so the card simply fades in.
    if (root.classList.contains("is-live")) els.mascot.firstElementChild.classList.add("ob-swap");
  }

  function render() {
    const step = steps[idx], last = idx === steps.length - 1;
    root.dataset.step = step.id;
    root.classList.toggle("is-center", Boolean(step.center));
    setMood(step.mood);
    els.title.textContent = step.title;
    els.body.textContent = step.body;
    els.extra.replaceChildren();
    if (step.tip) {
      const tip = document.createElement("span");
      tip.className = "ob-tip"; tip.textContent = step.tip;
      els.extra.append(tip);
    }
    if (step.peek && hooks.openSoundLab) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ob-peek"; b.textContent = step.peek;
      b.setAttribute("aria-pressed", String(peeking));
      b.onclick = () => togglePeek();
      els.extra.append(b);
    }
    els.extra.hidden = !els.extra.childElementCount;
    els.back.textContent = UI.back;
    els.back.hidden = idx === 0 || last;
    els.next.textContent = step.next || (last ? UI.done : UI.next);
    els.x.setAttribute("aria-label", UI.close);
    els.dots.setAttribute("aria-label", UI.step(idx + 1, steps.length));
    [...els.dots.children].forEach((d, i) => {
      d.classList.toggle("on", i === idx);
      d.classList.toggle("seen", i < idx);
      d.setAttribute("aria-label", UI.step(i + 1, steps.length));
      if (i === idx) d.setAttribute("aria-current", "step"); else d.removeAttribute("aria-current");
    });
  }

  function layout() {
    frame = 0;
    if (!open || idx < 0) return;
    const step = steps[idx], vw = innerWidth, vh = innerHeight, pad = 8;
    const tr = targetRect(step);
    let s = null;
    if (tr) {
      const x = clamp(tr.x - pad, 4, vw - 8), y = clamp(tr.y - pad, 4, vh - 8);
      s = { x, y, w: Math.max(8, Math.min(tr.x + tr.w + pad, vw - 4) - x), h: Math.max(8, Math.min(tr.y + tr.h + pad, vh - 4) - y) };
    }
    root.classList.toggle("is-center", !s);
    if (s) {
      spot.style.transform = `translate(${r1(s.x)}px, ${r1(s.y)}px)`;
      spot.style.width = `${r1(s.w)}px`; spot.style.height = `${r1(s.h)}px`;
    } else {
      spot.style.transform = `translate(${r1(vw / 2)}px, ${r1(vh / 2)}px)`;
      spot.style.width = "0px"; spot.style.height = "0px";
    }
    const size = { w: card.offsetWidth, h: card.offsetHeight };
    const p = placeCard(s, size, { w: vw, h: vh });
    card.style.transform = `translate(${p.x}px, ${p.y}px)`;
    card.dataset.side = p.side;
    // The mascot sits in the card's top-left corner: 16px padding plus half its 52px size.
    const g = s ? gazeToward({ x: p.x + 42, y: p.y + 40 }, { x: s.x + s.w / 2, y: s.y + s.h / 2 }) : { dx: 0, dy: 0 };
    const gz = els.mascot.querySelector(".ob-m-gaze");
    if (gz) gz.style.transform = `translate(${g.dx}px, ${g.dy}px)`;
    const el = tr?.el || null;
    if (ro && el !== observed) { if (observed) ro.unobserve(observed); if (el) ro.observe(el); observed = el; }
  }

  function schedule() { if (open && !frame) frame = requestAnimationFrame(layout); }

  function togglePeek(force) {
    const want = typeof force === "boolean" ? force : !peeking;
    if (want === peeking) return;
    peeking = want;
    if (peeking) {
      hooks.openSoundLab?.();
      raise();
      const lab = document.getElementById("lab-pop");
      lab?.addEventListener("toggle", onLabToggle);
    } else {
      const lab = document.getElementById("lab-pop");
      lab?.removeEventListener("toggle", onLabToggle);
      try { if (lab?.matches(":popover-open")) lab.hidePopover(); } catch {}
    }
    const b = els.extra.querySelector(".ob-peek");
    if (b) b.setAttribute("aria-pressed", String(peeking));
    schedule();
    setTimeout(schedule, 60);
  }
  function onLabToggle(e) { if (e.newState === "closed" && peeking) togglePeek(false); }

  // A manual popover opened after the Sound Lab sits above it in the top layer.
  function raise() {
    try { if (root.matches(":popover-open")) root.hidePopover(); root.showPopover(); } catch {}
  }

  function go(i) {
    if (!open) return;
    const n = clamp(Math.round(Number(i) || 0), 0, steps.length - 1);
    if (peeking) togglePeek(false);
    hooks.closePopovers?.();
    idx = n;
    const step = steps[n];
    if (n > 0 && !step.center) { try { hooks.ensureStarter?.(); } catch {} }
    if (step.openProducer) { try { hooks.openProducer?.(); } catch {} }
    render();
    schedule();
    // Panels and starter songs settle over a few frames; re-measure once they have.
    clearTimeout(settle);
    settle = setTimeout(schedule, 380);
  }

  function next() {
    if (idx >= steps.length - 1) stop(); else go(idx + 1);
  }
  function back() { if (idx > 0) go(idx - 1); }

  function onKey(e) {
    if (!open || e.isComposing) return;
    const typing = e.target instanceof Element && e.target.matches("input, textarea, select, [contenteditable='true']");
    const onButton = e.target instanceof Element && card.contains(e.target) && e.target.matches("button");
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowRight" || (e.key === "Enter" && !onButton)) { e.preventDefault(); e.stopPropagation(); next(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); back(); }
  }
  // Sidebars animate the grid; once any transition outside the tour ends, the spotlight re-locks.
  function onTransitionEnd(e) { if (!root.contains(e.target)) schedule(); }

  function start(stepIndex = 0) {
    build();
    if (!open) {
      open = true;
      if (hooks.getMode?.() === "studio") { try { hooks.setMode?.("vibe"); } catch {} }
      root.classList.remove("is-live", "is-leaving");
      root.classList.toggle("no-motion", Boolean(reduced()));
      try { root.showPopover(); } catch { root.classList.add("is-shown"); }
      // The first frame lays out with the spotlight collapsed at the center, then everything glides in.
      spot.style.transition = "none"; card.style.transition = "none";
      spot.style.transform = `translate(${innerWidth / 2}px, ${innerHeight / 2}px)`;
      spot.style.width = "0px"; spot.style.height = "0px";
      document.addEventListener("keydown", onKey, true);
      document.addEventListener("transitionend", onTransitionEnd, true);
      addEventListener("resize", schedule);
      addEventListener("scroll", schedule, true);
      if (ro) ro.observe(document.documentElement);
      go(stepIndex);
      cancelAnimationFrame(frame); frame = 0;
      layout();
      void card.offsetWidth;
      spot.style.transition = ""; card.style.transition = "";
      requestAnimationFrame(() => { root.classList.add("is-live"); schedule(); });
      setTimeout(() => { try { els.next.focus({ preventScroll: true }); } catch {} }, 60);
    } else {
      go(stepIndex);
    }
    return true;
  }

  function stop({ remember = true } = {}) {
    if (remember) store.set(LS_DONE, "1");
    if (!open) return false;
    open = false;
    if (peeking) togglePeek(false);
    clearTimeout(settle);
    cancelAnimationFrame(frame); frame = 0;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("transitionend", onTransitionEnd, true);
    removeEventListener("resize", schedule);
    removeEventListener("scroll", schedule, true);
    if (ro) ro.disconnect();
    observed = null;
    root.classList.remove("is-live");
    root.classList.add("is-leaving");
    const hide = () => { if (open) return; root.classList.remove("is-leaving", "is-shown"); try { root.hidePopover(); } catch {} };
    if (reduced()) hide(); else setTimeout(hide, 240);
    idx = -1; mood = null;
    return true;
  }

  function autoStart({ delay = 700 } = {}) {
    const ok = shouldAutoStart({ search: bootSearch, done: store.get(LS_DONE), webdriver: Boolean(navigator.webdriver) });
    if (ok) setTimeout(() => { if (!open) start(0); }, delay);
    return ok;
  }

  function destroy() { stop({ remember: false }); root?.remove(); root = null; }

  return {
    start, stop: () => stop(), next, back, isOpen: () => open,
    get step() { return idx; }, steps, autoStart, destroy,
  };
}
