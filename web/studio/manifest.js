// Single source of truth for Overtone's live UI capabilities & action parity.
// Keeps the Producer agent 100% synchronized with every UI feature, export format, project, version, and chat
// in ~160 tokens - zero stale hardcoded UI descriptions in prompts.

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
} = {}) {
  const ffmpeg = caps?.export?.ffmpeg !== false;
  const formats = [];
  if (hasAudio) {
    if (ffmpeg) formats.push("mp3", "mp4");
    formats.push("wav");
    if (ffmpeg) formats.push("m4a", "flac");
  }
  if (hasDraft) formats.push("mid", "abc");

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
    deconstruct: deconstructManifest({ caps, deconstructActive, xray }),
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
