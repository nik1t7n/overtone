// Studio stems (Demucs 6-stem split on the Studio) and the master WAV export.
// The split runs remotely; this file only asks for it, downloads the stems the proxy caches, decodes them in the
// browser and draws their peaks.

const decoded = new Map();   // url -> Promise<{ buffer, peaks }>
let capabilities = null;

export async function stemCapabilities(force = false) {
  if (capabilities && !force) return capabilities;
  try {
    const r = await fetch("/api/vibe/capabilities");
    if (r.ok) {
      capabilities = await r.json();
      return capabilities;
    }
  } catch {}
  // No answer at all means no audio engine behind this page: the studio runs standalone.
  return { stems: false, mode: "standalone", acemusic: false };
}

// Tier 0: no audio models running, only the WebAudio DAW and the AI producer.
export const isStandalone = (caps) => caps?.mode === "standalone" || caps?.acemusic === false;

// Split a finished session (cached splits answer at once). Returns { session_id, duration, stems: [...] }.
export async function splitStems(sessionId) {
  const r = await fetch(`/api/stems/${encodeURIComponent(sessionId)}`, { method: "POST" });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!r.ok || data?.status !== "ready") throw new Error(data?.error || data?.detail || `Stem split failed (HTTP ${r.status})`);
  return data;
}

// Decode one stem into an AudioBuffer plus ~2000 peak buckets for the lane waveform. Shared across contexts.
export function loadStem(url) {
  if (decoded.has(url)) return decoded.get(url);
  const job = (async () => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`stem ${url}: HTTP ${r.status}`);
    const bytes = await r.arrayBuffer();
    const ctx = new OfflineAudioContext(2, 1, 48000);
    const buffer = await ctx.decodeAudioData(bytes);
    return { buffer, peaks: peaksOf(buffer, 2000) };
  })();
  decoded.set(url, job);
  job.catch(() => decoded.delete(url));
  return job;
}

export function loadedStem(url) { return stemCache.get(url) || null; }
const stemCache = new Map();
export async function ensureStem(url) { const s = await loadStem(url); stemCache.set(url, s); return s; }

function peaksOf(buffer, buckets) {
  const n = buffer.length, per = Math.max(1, Math.floor(n / buckets)), out = new Float32Array(Math.ceil(n / per));
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  for (let b = 0; b < out.length; b++) {
    let m = 0;
    const end = Math.min(n, (b + 1) * per);
    for (const d of chans) for (let i = b * per; i < end; i += 4) { const a = Math.abs(d[i]); if (a > m) m = a; }
    out[b] = m;
  }
  return { data: out, seconds: buffer.duration };
}

// 16-bit PCM stereo WAV from an AudioBuffer.
export function encodeWav(buffer) {
  const ch = Math.min(2, buffer.numberOfChannels), rate = buffer.sampleRate, frames = buffer.length;
  const data = Array.from({ length: ch }, (_, i) => buffer.getChannelData(i));
  const block = ch * 2, bytes = 44 + frames * block, view = new DataView(new ArrayBuffer(bytes));
  const tag = (o, s) => { for (let i = 0; i < 4; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  tag(0, "RIFF"); view.setUint32(4, bytes - 8, true); tag(8, "WAVE");
  tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * block, true); view.setUint16(32, block, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, frames * block, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (const d of data) {
      const x = Math.max(-1, Math.min(1, d[i] || 0));
      view.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); o += 2;
    }
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

export function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---------------------------------------------------------------- Deconstruct (music reverse-engineering)
// The sidecar runs the pipeline; these calls start a job, follow it, cancel it, read its X-Ray and save its DNA.
async function jsonOf(r, what) {
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) {
    const err = new Error(data?.error || data?.detail || `${what} failed (HTTP ${r.status})`);
    err.status = r.status; err.body = data;
    throw err;
  }
  return data;
}

// Upload one audio file. Returns { id, status, status_url, cancel_url, progress }.
export async function startDeconstruct(file, { title, stages } = {}) {
  const form = new FormData();
  form.append("audio", file, file?.name || "track");
  if (title) form.append("title", String(title));
  for (const [k, v] of Object.entries(stages && typeof stages === "object" ? stages : {})) if (v != null && v !== "") form.append(k, String(v));
  return jsonOf(await fetch("/api/vibe/deconstruct", { method: "POST", body: form }), "Deconstruct");
}

export async function pollDeconstructJob(jobId, { signal } = {}) {
  return jsonOf(await fetch(`/api/vibe/jobs/${encodeURIComponent(jobId)}`, { signal, cache: "no-store" }), "Job status");
}

export async function cancelDeconstructJob(jobId) {
  return jsonOf(await fetch(`/api/vibe/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" }), "Cancel");
}

export async function fetchDeconstructXray(jobId) {
  return jsonOf(await fetch(`/api/vibe/deconstruct/${encodeURIComponent(jobId)}/xray`), "X-Ray");
}

// Save a track's DNA into knowledge/breakdowns/. Returns { ok, id, path, reference }.
export async function saveDnaToLibrary({ title, slug, markdown, xray } = {}) {
  const body = { title, slug, markdown, xray };
  return jsonOf(await fetch("/api/references/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), "Save DNA");
}
