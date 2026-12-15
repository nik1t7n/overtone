// Thin client for the ACE Music HTTP API (docs/API.md on the studio machine).
export const SAMPLE_RATE = 48000;

export class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

async function call(path, body, init = {}) {
  const options = { ...init };
  if (body !== undefined) {
    options.method = "POST";
    if (body instanceof Blob) options.body = body;
    else { options.body = JSON.stringify(body); options.headers = { "Content-Type": "application/json", ...(init.headers || {}) }; }
  }
  const response = await fetch(path, options);
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) throw new ApiError(data?.error || `HTTP ${response.status}`, response.status, data);
  return data;
}

export const api = {
  info: () => call("/api/info"),
  list: ({ q = "", offset = 0 } = {}) => call(`/api/sessions?${new URLSearchParams({ q, offset, sort: "newest" })}`),
  session: (id) => call(`/api/sessions/${id}`),
  events: (id, since = 0) => call(`/api/sessions/${id}/events?since=${since}`),
  create: (body) => call("/api/sessions", body),
  retake: (id, body) => call(`/api/sessions/${id}/retake`, body),
  score: (id) => call(`/api/sessions/${id}/score`, {}),
  control: (id, action) => call(`/api/sessions/${id}/${action}`, {}),
  coverState: () => call("/api/cover"),
  upload: (file) => call("/api/library/upload", file, {
    headers: { "X-Filename": encodeURIComponent(file.name), "Content-Type": file.type || "application/octet-stream" },
  }),
};

// Reads every event of a session from the start (pages of 256).
export async function allEvents(id) {
  const out = []; let since = 0; let status = "";
  for (;;) {
    const page = await api.events(id, since);
    status = page.status;
    out.push(...page.events);
    if (page.events.length < 256) break;
    since = page.events.at(-1).seq;
  }
  return { events: out, status };
}

export const isSettled = (status) => ["complete", "stopped", "failed", "paused"].includes(status);

// A song's score exists when it was generated with abc=true. Uploads carry abc=true in their
// options but have no score of their own; their score needs SheetSage2.
export const hasOwnScore = (options) => Boolean(options?.abc) && !options?.upload;

export function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
