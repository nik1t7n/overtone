// Single source of truth for Overtone's live UI capabilities & action parity.
// Keeps the Producer agent 100% synchronized with every UI feature, export format, project, version, and chat
// in ~160 tokens - zero stale hardcoded UI descriptions in prompts.
import { FX_CHAINS } from "./fx_chains.js";
import { EAR_CANDY_CATALOG } from "./ear_candy.js";

// Studio racks the Producer can drive with set_drum_piece, set_layer_fx and set_synth_patch.
const DRUM_RACK = Object.freeze({ voices: 10, kits: 12, features: ["step_sequencer", "per_piece_sculpt", "mix_and_match_kits", "custom_oneshot_drop", "ratchet_rolls", "hihat_choke"] });
const FX_RACK = Object.freeze({ modules: ["eq3", "punch", "comp", "drive", "chorus", "delay", "reverb_types", "lofi", "width", "pan"] });
const SYNTH_PLUGIN = Object.freeze({ instrument: "synth_plugin", presets: ["supersaw", "sub_3xosc", "warm_juno", "acid_303", "pluck_arp", "reese_bass", "glass_bell", "hyper_lead", "chill_keys", "retro_brass"] });

export function buildUiManifest({
  mode = "vibe",
  studioView = "tracks",
  theme = "light",
  leftOpen = true,
  rightOpen = true,
  caps = {},
  mp4Prefs = { ratio: "16:9", theme: "auto" },
  projects = [],
  versions = {},
  chats = {},
  hasAudio = false,
  hasDraft = false,
  deconstructActive = false,
  xray = null,
  focus = null,
  atmosphere = null,
} = {}) {
  const ffmpeg = caps?.export?.ffmpeg !== false;
  const formats = [];
  if (hasAudio) {
    if (ffmpeg) formats.push("mp3", "mp4");
    formats.push("wav");
    if (ffmpeg) formats.push("m4a", "flac");
  }
  if (hasDraft) formats.push("mid", "abc");
  // Pro exports: per-layer stems in a zip and a seamless loop from any render, an Ableton set from the notes.
  if (hasAudio || hasDraft) formats.push("stems_zip", "loop_wav");
  if (hasDraft) formats.push("als");

  const ui = {
    mode,
    view: mode === "studio" ? studioView : "vibe",
    theme,
    sidebars: { leftProjectsOpen: Boolean(leftOpen), rightProducerOpen: Boolean(rightOpen) },
    export: {
      formats,
      ...(ffmpeg && hasAudio ? {
        mp4: {
          visual: "Harmonic Orb 30fps",
          ratios: ["16:9", "1:1", "9:16"],
          themes: ["auto", "dark", "light"],
          current: { ratio: mp4Prefs?.ratio || "16:9", theme: mp4Prefs?.theme || "auto" },
        },
      } : {}),
    },
    projects: (projects || []).slice(0, 12).map((p) => ({
      id: p.id,
      title: p.title,
      bpm: p.bpm,
      key: p.key,
      versions: p.versionCount,
      ...(p.active ? { active: true } : {}),
    })),
    versions: {
      current: versions.current || null,
      latest: versions.latest || null,
      total: versions.total || 0,
      ...(versions.comparing ? { comparing: versions.comparing } : {}),
    },
    chats: {
      current: chats.currentTitle || null,
      total: chats.total || 1,
    },
    layerFx: {
      controls: ["drive", "chorus", "delay", "reverb", "sustain", "tone", "pan"],
      guitarVoices: ["postpunk_guitar", "jazz_guitar", "steel_guitar", "eguitar", "rock_guitar", "pluck", "metal_guitar", "synth_guitar"],
      uiHint: "Hover tile sliders icon or right-click any layer to sculpt Tone & FX live",
    },
    drumRack: DRUM_RACK,
    fxRack: FX_RACK,
    synthPlugin: SYNTH_PLUGIN,
    deconstruct: deconstructManifest({ caps, deconstructActive, xray }),
    deconstructLite: true,
    fxChainsCount: FX_CHAINS.length,
    earCandyCount: EAR_CANDY_CATALOG.length,
    focus: focusManifest(focus),
    atmosphere: atmosphereManifest(atmosphere),
  };
  return ui;
}

// Deconstruct state the Producer sees: can it run here, is a job running, does this project carry an X-Ray.
export function deconstructManifest({ caps = {}, deconstructActive = false, xray = null } = {}) {
  return {
    available: Boolean(caps?.deconstruct),
    stages: caps?.deconstruct_stages || null,
    activeJob: Boolean(deconstructActive),
    hasXray: Boolean(xray),
    dnaSavedId: xray?.dnaSavedId || null,
  };
}

// The Focus Selection the user pinned (edits stay inside it), or null.
export function focusManifest(focus) {
  if (!focus || typeof focus !== "object" || !focus.layerId) return null;
  return {
    layerId: String(focus.layerId),
    ...(focus.layerName ? { layerName: String(focus.layerName) } : {}),
    ...(focus.sectionId ? { sectionId: String(focus.sectionId) } : {}),
    ...(focus.sectionName ? { sectionName: String(focus.sectionName) } : {}),
  };
}

// Where the song sits on the Atmosphere pad, rounded to two places, or null.
export function atmosphereManifest(atmo) {
  if (!atmo || typeof atmo !== "object") return null;
  const r = (v) => (Number.isFinite(+v) ? Math.round(+v * 100) / 100 : null);
  const out = {};
  for (const k of ["x", "y", "tension", "scatter", "diffuse"]) if (r(atmo[k]) != null) out[k] = r(atmo[k]);
  if (atmo.orbit) out.orbit = typeof atmo.orbit === "string" ? atmo.orbit : atmo.orbit.mode || null;
  return Object.keys(out).length ? out : null;
}
