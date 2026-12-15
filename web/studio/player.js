// Gapless PCM player over /api/sessions/{id}/pcm (the local proxy fetches it Opus-compressed
// from the studio and caches it). Chunks sit on a fixed grid so the proxy cache keys repeat.
import { SAMPLE_RATE as SR } from "./api.js";

const CHUNK = 15 * SR;            // frames per request (API limit is 32 s)
const PEAK = SR / 50;             // frames per waveform peak
const PARALLEL = 3;
const REFETCH = 2 * SR;           // refetch a growing chunk after this much new audio

export class Player {
  constructor(onState) {
    this.onState = onState; this.volume = 0.9; this.track = null; this.chunks = []; this.sources = new Set();
    this.inflight = 0; this.gen = 0; this.pos = 0; this.playing = false; this.buffering = false;
    setInterval(() => this.tick(), 50);
  }

  get duration() { return this.frontier / SR; }
  get span() { return Math.max(this.duration, this.track?.expected || 0); }

  ensureCtx() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ latencyHint: "playback" });
    this.gain = this.ctx.createGain(); this.gain.gain.value = this.volume;
    this.gain.connect(this.ctx.destination);
  }

  load(track) {
    this.stopSources();
    this.gen++; this.track = track; this.chunks = []; this.frontier = track.frontier || 0;
    this.complete = Boolean(track.complete); this.pos = 0; this.playing = false; this.buffering = false;
    this.fetchMissing(); this.emit();
  }

  setFrontier(frontier, complete) {
    if (!this.track) return;
    const grew = frontier > this.frontier, flipped = complete && !this.complete;
    if (!grew && !flipped) return;
    this.frontier = Math.max(this.frontier, frontier); this.complete = complete;
    this.fetchMissing(); this.emit();
  }

  setExpected(seconds) { if (this.track) { this.track.expected = seconds; this.emit(); } }

  fetchMissing() {
    if (!this.track) return;
    const count = Math.ceil(this.frontier / CHUNK);
    const first = Math.min(Math.floor((this.pos * SR) / CHUNK), Math.max(0, count - 1));
    const order = [...Array(count).keys()].sort((a, b) => ((a - first + count) % count) - ((b - first + count) % count));
    for (const i of order) {
      if (this.inflight >= PARALLEL) return;
      const want = Math.min((i + 1) * CHUNK, this.frontier);
      const c = this.chunks[i];
      if (c?.loading) continue;
      const have = c?.end || 0;
      if (have >= want) continue;
      if (c && want - have < REFETCH && want < (i + 1) * CHUNK && !this.complete) continue;
      this.fetchChunk(i, want);
    }
  }

  async fetchChunk(i, end) {
    const gen = this.gen, id = this.track.id;
    const c = this.chunks[i] ||= { start: i * CHUNK, end: 0, buffer: null, peaks: null };
    c.loading = true; this.inflight++;
    const mix = this.complete ? "track" : "preview";
    try {
      const r = await fetch(`/api/sessions/${id}/pcm?start=${c.start}&end=${end}&mix=${mix}`);
      if (!r.ok) throw new Error(`pcm ${r.status}`);
      const data = new Float32Array(await r.arrayBuffer());
      if (gen !== this.gen) return;
      const frames = data.length >> 1;
      if (frames <= 0) return;
      const buffer = new AudioBuffer({ length: frames, numberOfChannels: 2, sampleRate: SR });
      const L = buffer.getChannelData(0), R = buffer.getChannelData(1);
      const peaks = new Float32Array(Math.ceil(frames / PEAK));
      for (let f = 0, k = 0; f < frames; f++, k += 2) {
        const l = data[k], r = data[k + 1];
        L[f] = l; R[f] = r;
        const a = Math.abs(l + r) * 0.5, p = (f / PEAK) | 0;
        if (a > peaks[p]) peaks[p] = a;
      }
      c.buffer = buffer; c.peaks = peaks; c.end = c.start + frames;
      this.chunkReady(c);
    } catch (e) {
      if (gen === this.gen) this.onError?.(e);
    } finally {
      c.loading = false; this.inflight--;
      if (gen === this.gen) { this.fetchMissing(); this.emit(); }
    }
  }

  chunkReady(c) {
    if (!this.playing) return;
    if (this.buffering) { if (this.loadedEnd(this.pos) > this.pos * SR + 0.25 * SR || this.complete) this.startAt(this.pos); return; }
    this.schedule(c);
  }

  // End (frames) of audio loaded without a gap from `seconds` on.
  loadedEnd(seconds) {
    let i = Math.floor((seconds * SR) / CHUNK), end = seconds * SR;
    for (;;) {
      const c = this.chunks[i];
      if (!c?.buffer || c.end <= end - 1) return end;
      end = c.end;
      if (c.end < (i + 1) * CHUNK) return end;
      i++;
    }
  }

  schedule(c) {
    if (!c.buffer || !this.ctx) return;
    const cs = c.start / SR, ce = c.end / SR, now = this.ctx.currentTime;
    let from = Math.max(cs, c.scheduledTo ?? this.startPos);
    if (from >= ce - 1e-4) return;
    let when = this.anchor + from;
    if (when < now) { from += now - when; when = now; if (from >= ce) return; }
    const src = this.ctx.createBufferSource();
    src.buffer = c.buffer; src.connect(this.gain);
    src.start(when, from - cs, ce - from);
    this.sources.add(src);
    src.onended = () => { this.sources.delete(src); src.disconnect(); };
    c.scheduledTo = ce;
  }

  startAt(seconds) {
    this.stopSources();
    this.ensureCtx();
    this.pos = seconds; this.startPos = seconds; this.buffering = false;
    this.anchor = this.ctx.currentTime + 0.04 - seconds;
    for (const c of this.chunks) if (c) c.scheduledTo = undefined;
    for (const c of this.chunks) if (c?.buffer) this.schedule(c);
    this.emit();
  }

  stopSources() {
    for (const s of this.sources) { try { s.stop(); } catch {} }
    this.sources.clear();
  }

  async play() {
    if (!this.track) return;
    this.ensureCtx();
    await this.ctx.resume();
    if (this.complete && this.pos >= this.duration - 0.05) this.pos = 0;
    this.playing = true;
    this.startAt(this.pos);
  }

  pause() {
    if (this.playing && !this.buffering && this.ctx) this.pos = Math.min(this.ctx.currentTime - this.anchor, this.duration);
    this.playing = false; this.buffering = false; this.stopSources(); this.emit();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  seek(seconds) {
    if (!this.track) return;
    this.pos = Math.max(0, Math.min(seconds, this.duration));
    if (this.playing) this.startAt(this.pos);
    this.fetchMissing(); this.emit();
  }

  setVolume(v) { this.volume = v; if (this.gain) this.gain.gain.value = v; }

  tick() {
    if (!this.playing || !this.ctx) return;
    if (this.buffering) {
      if (this.loadedEnd(this.pos) > this.pos * SR + 0.25 * SR) this.startAt(this.pos);
      return;
    }
    const pos = Math.max(this.startPos, this.ctx.currentTime - this.anchor);
    const end = this.loadedEnd(this.startPos) / SR;
    if (pos >= end - 0.01) {
      if (this.complete && end >= this.duration - 0.01) {
        this.playing = false; this.pos = this.duration; this.stopSources();
      } else { this.pos = end; this.buffering = true; this.stopSources(); }
    } else this.pos = pos;
    this.emit();
  }

  // Loudest peak between two times, or -1 where nothing is loaded.
  peak(t0, t1) {
    let best = -1;
    const f0 = Math.floor(t0 * SR), f1 = Math.max(f0 + 1, Math.floor(t1 * SR));
    for (let i = Math.floor(f0 / CHUNK); i <= Math.floor((f1 - 1) / CHUNK); i++) {
      const c = this.chunks[i];
      if (!c?.peaks) continue;
      const a = Math.max(0, Math.floor((f0 - c.start) / PEAK)), b = Math.min(c.peaks.length, Math.ceil((f1 - c.start) / PEAK));
      for (let k = a; k < b; k++) if (c.peaks[k] > best) best = c.peaks[k];
    }
    return best;
  }

  emit() { this.onState?.(this); }
}
