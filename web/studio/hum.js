// Hum to melody: record or load a short audio sketch, prepare it as WAV, transcribe it with SheetSage2 on the
// Studio, and turn the score into one Song IR melody layer. No model runs in the browser.
import { api } from "./api.js";
import { fromABC } from "./abc.js";
import { encodeWav } from "./stems.js";
import { keyParts } from "./song_ir.js";

export const HUM_MAX_SECONDS = 30;
// 16 kHz mono 16-bit: the hum's pitch and harmonics stay intact and SheetSage2 resamples anyway. Measured on the
// test arpeggio: the same ABC as 48 kHz at a third of the bytes, which matters on a ~24 KB/s uplink to the Studio.
const RATE = 16000;
const LEAD_S = 0.25;   // silence kept before the first sound
const TAIL_S = 2;      // silence after the last sound: SheetSage2 rejects notes past its last decoded beat

export class HumRecorder {
  constructor() { this.rec = null; this.stream = null; this.chunks = []; this.startedAt = 0; }

  // Throws an Error whose `reason` is "unavailable", "denied" or "nomic".
  async start() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw Object.assign(new Error("Recording is not available in this browser"), { reason: "unavailable" });
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      const reason = e.name === "NotAllowedError" || e.name === "SecurityError" ? "denied" : e.name === "NotFoundError" ? "nomic" : "unavailable";
      throw Object.assign(new Error(reason === "denied" ? "Microphone access is blocked" : reason === "nomic" ? "No microphone found" : "Microphone unavailable"), { reason });
    }
    this.chunks = [];
    this.rec = new MediaRecorder(this.stream);
    this.rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.rec.start(250);
    this.startedAt = performance.now();
  }

  get seconds() { return this.rec ? (performance.now() - this.startedAt) / 1000 : 0; }

  stop() {
    return new Promise((resolve) => {
      const rec = this.rec; if (!rec) { resolve(null); return; }
      rec.onstop = () => { const blob = new Blob(this.chunks, { type: rec.mimeType || "audio/webm" }); this.release(); resolve(blob); };
      rec.stop();
    });
  }

  cancel() { if (this.rec && this.rec.state !== "inactive") { this.rec.onstop = null; this.rec.stop(); } this.release(); }
  release() { this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null; this.rec = null; }
}

// Decode any browser-readable audio, keep the sounding part (up to maxSeconds), pad it with silence, normalize,
// and encode WAV. Returns { wav, seconds, clipped, offsetSec } where seconds is the sounding length and offsetSec
// is where the WAV's time 0 sits in the original audio (negative while the lead silence plays), so a transcription
// of the WAV maps back onto the source timeline.
export async function prepareHum(blob, { maxSeconds = HUM_MAX_SECONDS, quietMessage = "No melody heard - hum a little louder" } = {}) {
  const raw = await blob.arrayBuffer();
  const decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(raw);
  const n = decoded.length, ch = decoded.numberOfChannels;
  const mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = decoded.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / ch; }

  // Sounding region from 20 ms frame energy, relative to the loudest frame.
  const hop = Math.round(RATE * 0.02), frames = Math.floor(n / hop);
  const rms = new Float32Array(frames);
  let top = 0;
  for (let f = 0; f < frames; f++) { let s = 0; for (let i = f * hop; i < (f + 1) * hop; i++) s += mono[i] * mono[i]; rms[f] = Math.sqrt(s / hop); top = Math.max(top, rms[f]); }
  if (top < 0.002) throw new Error(quietMessage);
  const gate = Math.max(top * 0.08, 0.002);
  let a = 0, b = frames - 1;
  while (a < frames && rms[a] < gate) a++;
  while (b > a && rms[b] < gate) b--;
  const start = Math.max(0, a * hop - Math.round(RATE * 0.1));
  const end = Math.min(n, start + RATE * maxSeconds, (b + 1) * hop + Math.round(RATE * 0.2));

  const lead = Math.round(RATE * LEAD_S), tail = Math.round(RATE * TAIL_S);
  const out = new AudioBuffer({ length: lead + (end - start) + tail, numberOfChannels: 1, sampleRate: RATE });
  const data = out.getChannelData(0);
  let peak = 0; for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(mono[i]));
  const gain = peak > 0 ? 0.89 / peak : 1;
  for (let i = start; i < end; i++) data[lead + i - start] = mono[i] * gain;
  return { wav: encodeWav(out), seconds: (end - start) / RATE, clipped: (b + 1) * hop - start > RATE * maxSeconds, offsetSec: (start - lead) / RATE };
}

// Upload the WAV to the library, then ask SheetSage2 for its score. `onStage` gets "upload" then "transcribe".
export async function transcribeHum(wav, name, onStage = () => {}) {
  onStage("upload");
  const file = new File([wav], name, { type: "audio/wav" });
  const session = await api.upload(file);
  onStage("transcribe");
  const score = await api.score(session.id);
  if (!score?.abc) throw new Error("The transcription came back empty");
  return { sessionId: session.id, abc: score.abc, transcribeSeconds: score.transcribe_seconds };
}

const meterBeatsOf = (meter) => { const m = String(meter).match(/(\d+)\s*\/\s*(\d+)/); return m ? (Number(m[1]) * 4) / Number(m[2]) : 4; };

// Score to melody: the voice with the most notes, whole notes to beats, leading empty bars dropped.
export function scoreToMelody(abc) {
  const model = fromABC(abc);
  const voice = model.voices.reduce((best, v) => (v.notes.length > best.notes.length ? v : best), model.voices[0]);
  if (!voice?.notes.length) throw new Error("No notes found in the recording - try a clearer, steadier hum");
  const meter = /^\d+\s*\/\s*\d+$/.test(model.meter) ? model.meter.replace(/\s/g, "") : "4/4";
  const bpb = meterBeatsOf(meter);
  let notes = voice.notes.map((x) => ({ pitch: x.pitch, start: x.start * 4, dur: x.dur * 4, vel: 96 })).sort((p, q) => p.start - q.start);
  const shift = Math.floor(notes[0].start / bpb + 1e-9) * bpb;
  notes = notes.map((x) => ({ ...x, start: +(x.start - shift).toFixed(4) }));
  const end = Math.max(...notes.map((x) => x.start + x.dur));
  const { tonic, acc, mode } = keyParts(model.key);
  return { bpm: model.tempo, key: `${tonic}${acc} ${mode}`, meter, bars: Math.max(1, Math.ceil(end / bpb - 1e-9)), notes };
}
