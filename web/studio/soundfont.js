// SoundFont 2 (.sf2) in plain JS: a RIFF parser, a multi-sample WebAudio player and an IndexedDB cache.
// No dependency, no bundler, no CDN, so it works offline and inside OfflineAudioContext renders. When no bank is
// loaded `ready` stays false and sound.js plays its own synthesized voices; nothing else changes.
//
// SF2 layout: RIFF 'sfbk' { LIST INFO, LIST sdta { smpl: 16-bit PCM }, LIST pdta { phdr pbag pmod pgen inst ibag
// imod igen shdr } }. A preset has zones that point at instruments; an instrument has zones that point at samples.
// Preset generators add to instrument generators (tuning, envelope, attenuation) and narrow key/velocity ranges.

// General MIDI program (0-based) per sound.js instrument. Same numbers as midi.js GM_PROGRAM_MAP (a test checks it).
export const GM_PROGRAMS = {
  piano: 0, felt: 0, epiano: 4, wurlitzer: 4, organ: 16, rock_organ: 18,
  pluck: 24, steel_guitar: 25, jazz_guitar: 26, eguitar: 27, postpunk_guitar: 27, rock_guitar: 29, metal_guitar: 30, synth_guitar: 30,
  juno: 89, lead: 80, poly: 90, supersaw: 81, synthbrass: 62, acid303: 38, hyperlead: 81, fmbell: 10, chiptune: 80,
  sub808: 38, dist808: 38, synthbass: 38, reese: 39, funkbass: 36, rockbass: 34,
  strings: 48, violin: 40, cello: 42, flute: 73, sax: 65, brass: 61, choir: 52,
  harp: 46, kalimba: 108, koto: 107, marimba: 12, synth_plugin: 81,
};

// Acoustic and electric instruments a sampled bank plays better than a synth. Synth-native patches (supersaw, 303,
// 808s, Reese, chiptune, the synth leads and pads) keep their own engine, which is the reference sound for them.
export const SF2_INSTRUMENTS = new Set([
  "piano", "felt", "epiano", "wurlitzer", "organ", "rock_organ",
  "pluck", "steel_guitar", "jazz_guitar", "eguitar", "postpunk_guitar", "rock_guitar", "metal_guitar",
  "funkbass", "rockbass", "strings", "violin", "cello", "flute", "sax", "brass", "choir", "harp", "kalimba", "koto", "marimba",
]);

// Drums: bank 128, GS kit program per drums.js kit, GM key per drum voice (same as midi.js).
export const DRUM_BANK = 128;
export const GM_DRUM_KITS = { lofi: 0, trap808: 25, rock: 16, house: 24, dnb: 0, metal: 16, synthwave: 24, phonk: 25, jazz: 40, indie: 0, acoustic: 0, orchestral: 48 };
export const GM_DRUM_NOTES = { kick: 36, snare: 38, clap: 39, rim: 37, ch: 42, oh: 46, crash: 49, ride: 51, perc: 56, tom: 45 };

const DB_NAME = "overtone.soundfonts.v1", STORE = "files";

// Generator operators used here.
const G = {
  startOffset: 0, endOffset: 1, loopStartOffset: 2, loopEndOffset: 3, startCoarse: 4, filterFc: 8, endCoarse: 12, pan: 17,
  delayVol: 33, attackVol: 34, holdVol: 35, decayVol: 36, sustainVol: 37, releaseVol: 38,
  instrument: 41, keyRange: 43, velRange: 44, loopStartCoarse: 45, attenuation: 48, loopEndCoarse: 50,
  coarseTune: 51, fineTune: 52, sampleID: 53, sampleModes: 54, scaleTuning: 56, rootKey: 58,
};
const RANGE_GENS = new Set([G.keyRange, G.velRange]);
// Generators only meaningful at instrument level (sample addressing); presets must not offset them.
const INST_ONLY = new Set([G.startOffset, G.endOffset, G.loopStartOffset, G.loopEndOffset, G.startCoarse, G.endCoarse, G.loopStartCoarse, G.loopEndCoarse, G.sampleModes, G.rootKey, G.sampleID]);
const DEFAULTS = { [G.filterFc]: 13500, [G.delayVol]: -12000, [G.attackVol]: -12000, [G.holdVol]: -12000, [G.decayVol]: -12000, [G.releaseVol]: -12000, [G.scaleTuning]: 100, [G.rootKey]: -1 };

const ascii = (bytes, off, len) => { let s = ""; for (let i = 0; i < len; i++) { const c = bytes[off + i]; if (!c) break; s += String.fromCharCode(c); } return s.trim(); };

// Walk RIFF chunks in [start, end): { id, offset (data), size, list (LIST type or null) }.
function chunks(view, bytes, start, end) {
  const out = [];
  for (let p = start; p + 8 <= end;) {
    const id = ascii(bytes, p, 4), size = view.getUint32(p + 4, true), offset = p + 8;
    if (offset + size > end) throw new Error(`sf2: chunk ${id} overruns its parent`);
    out.push({ id, offset, size, list: id === "LIST" ? ascii(bytes, offset, 4) : null });
    p = offset + size + (size & 1);
  }
  return out;
}

function readGens(view, c) {
  const n = Math.floor(c.size / 4), out = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = c.offset + i * 4, oper = view.getUint16(p, true);
    out[i] = RANGE_GENS.has(oper) ? { oper, lo: view.getUint8(p + 2), hi: view.getUint8(p + 3) } : { oper, amount: oper === G.instrument || oper === G.sampleID ? view.getUint16(p + 2, true) : view.getInt16(p + 2, true) };
  }
  return out;
}
const readBags = (view, c) => Array.from({ length: Math.floor(c.size / 4) }, (_, i) => view.getUint16(c.offset + i * 4, true));

// Zones of item i: bag indices [bagNdx[i], bagNdx[i+1]) and each bag's generators [genNdx[b], genNdx[b+1]).
function zonesOf(first, next, bags, gens, terminal) {
  const zones = [];
  for (let b = first; b < next && b + 1 < bags.length; b++) {
    const z = { gens: new Map(), key: [0, 127], vel: [0, 127], target: null };
    for (let g = bags[b]; g < bags[b + 1] && g < gens.length; g++) {
      const gen = gens[g];
      if (gen.oper === G.keyRange) z.key = [gen.lo, gen.hi];
      else if (gen.oper === G.velRange) z.vel = [gen.lo, gen.hi];
      else if (gen.oper === terminal) z.target = gen.amount;
      else z.gens.set(gen.oper, gen.amount);
    }
    zones.push(z);
  }
  // The first zone is global when it has no terminal generator (instrument / sampleID).
  const global = zones.length && zones[0].target == null ? zones.shift() : null;
  return { global, zones: zones.filter((z) => z.target != null) };
}

const tc = (v) => 2 ** (v / 1200); // timecents -> seconds

/** Parse a .sf2 ArrayBuffer into { name, presets, instruments, samples, pcm }. Throws on a file that is not SF2. */
export function parseSF2(arrayBuffer) {
  const buf = arrayBuffer instanceof ArrayBuffer ? arrayBuffer : arrayBuffer?.buffer;
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 12) throw new Error("sf2: not an ArrayBuffer");
  const base = arrayBuffer instanceof ArrayBuffer ? 0 : arrayBuffer.byteOffset;
  const total = arrayBuffer instanceof ArrayBuffer ? buf.byteLength : arrayBuffer.byteLength;
  const view = new DataView(buf, base, total), bytes = new Uint8Array(buf, base, total);
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "sfbk") throw new Error("sf2: missing RIFF sfbk header");
  const top = chunks(view, bytes, 12, Math.min(total, 8 + view.getUint32(4, true)));
  const list = (type) => top.find((c) => c.list === type);
  const info = list("INFO"), sdta = list("sdta"), pdta = list("pdta");
  if (!sdta || !pdta) throw new Error("sf2: missing sdta or pdta");
  let name = "";
  if (info) { const inam = chunks(view, bytes, info.offset + 4, info.offset + info.size).find((c) => c.id === "INAM"); if (inam) name = ascii(bytes, inam.offset, inam.size); }
  const smpl = chunks(view, bytes, sdta.offset + 4, sdta.offset + sdta.size).find((c) => c.id === "smpl");
  if (!smpl) throw new Error("sf2: missing smpl");
  const pd = Object.fromEntries(chunks(view, bytes, pdta.offset + 4, pdta.offset + pdta.size).map((c) => [c.id, c]));
  for (const id of ["phdr", "pbag", "pgen", "inst", "ibag", "igen", "shdr"]) if (!pd[id]) throw new Error(`sf2: missing ${id}`);

  // 16-bit little-endian PCM. A zero-copy view when the platform and offset allow it, else a copy.
  const count = Math.floor(smpl.size / 2), at = base + smpl.offset;
  let pcm;
  const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  if (littleEndian && at % 2 === 0) pcm = new Int16Array(buf, at, count);
  else { pcm = new Int16Array(count); for (let i = 0; i < count; i++) pcm[i] = view.getInt16(smpl.offset + i * 2, true); }

  const samples = [];
  for (let i = 0; i + 1 < Math.floor(pd.shdr.size / 46); i++) { // the last record is the EOS terminator
    const p = pd.shdr.offset + i * 46;
    samples.push({
      name: ascii(bytes, p, 20), start: view.getUint32(p + 20, true), end: view.getUint32(p + 24, true),
      loopStart: view.getUint32(p + 28, true), loopEnd: view.getUint32(p + 32, true), sampleRate: view.getUint32(p + 36, true) || 44100,
      originalPitch: view.getUint8(p + 40), pitchCorrection: view.getInt8(p + 41), link: view.getUint16(p + 42, true), type: view.getUint16(p + 44, true),
    });
  }

  const ibags = readBags(view, pd.ibag), igens = readGens(view, pd.igen);
  const instRecs = Array.from({ length: Math.floor(pd.inst.size / 22) }, (_, i) => ({ name: ascii(bytes, pd.inst.offset + i * 22, 20), bag: view.getUint16(pd.inst.offset + i * 22 + 20, true) }));
  const instruments = [];
  for (let i = 0; i + 1 < instRecs.length; i++) {
    const { global, zones } = zonesOf(instRecs[i].bag, instRecs[i + 1].bag, ibags, igens, G.sampleID);
    instruments.push({ name: instRecs[i].name, global, zones: zones.filter((z) => samples[z.target]) });
  }

  const pbags = readBags(view, pd.pbag), pgens = readGens(view, pd.pgen);
  const phRecs = Array.from({ length: Math.floor(pd.phdr.size / 38) }, (_, i) => {
    const p = pd.phdr.offset + i * 38;
    return { name: ascii(bytes, p, 20), program: view.getUint16(p + 20, true), bank: view.getUint16(p + 22, true), bag: view.getUint16(p + 24, true) };
  });
  const presets = [];
  for (let i = 0; i + 1 < phRecs.length; i++) {
    const { global, zones } = zonesOf(phRecs[i].bag, phRecs[i + 1].bag, pbags, pgens, G.instrument);
    const regions = [];
    for (const pz of zones) {
      const inst = instruments[pz.target];
      if (!inst) continue;
      for (const iz of inst.zones) {
        const region = buildRegion(global, pz, inst.global, iz, samples[iz.target], iz.target);
        if (region) regions.push(region);
      }
    }
    presets.push({ name: phRecs[i].name, program: phRecs[i].program, bank: phRecs[i].bank, regions });
  }
  return { name, presets, instruments: instruments.map((x) => ({ name: x.name, zones: x.zones.length })), samples, pcm };
}

// One playable region: instrument values (zone over global, defaults beneath) plus preset offsets, ranges intersected.
function buildRegion(pGlobal, pz, iGlobal, iz, sample, sampleIndex) {
  const key = [Math.max(pz.key[0], iz.key[0], pGlobal?.key[0] ?? 0, iGlobal?.key[0] ?? 0), Math.min(pz.key[1], iz.key[1], pGlobal?.key[1] ?? 127, iGlobal?.key[1] ?? 127)];
  const vel = [Math.max(pz.vel[0], iz.vel[0], pGlobal?.vel[0] ?? 0, iGlobal?.vel[0] ?? 0), Math.min(pz.vel[1], iz.vel[1], pGlobal?.vel[1] ?? 127, iGlobal?.vel[1] ?? 127)];
  if (key[0] > key[1] || vel[0] > vel[1]) return null;
  const v = (oper) => {
    const inst = iz.gens.has(oper) ? iz.gens.get(oper) : iGlobal?.gens.has(oper) ? iGlobal.gens.get(oper) : DEFAULTS[oper] ?? 0;
    if (INST_ONLY.has(oper)) return inst;
    const pre = pz.gens.has(oper) ? pz.gens.get(oper) : pGlobal?.gens.get(oper) ?? 0;
    return inst + pre;
  };
  const start = sample.start + v(G.startOffset) + 32768 * v(G.startCoarse);
  const end = sample.end + v(G.endOffset) + 32768 * v(G.endCoarse);
  const loopStart = sample.loopStart + v(G.loopStartOffset) + 32768 * v(G.loopStartCoarse);
  const loopEnd = sample.loopEnd + v(G.loopEndOffset) + 32768 * v(G.loopEndCoarse);
  if (!(end > start)) return null;
  const rk = v(G.rootKey);
  return {
    sample: sampleIndex, keyLo: key[0], keyHi: key[1], velLo: vel[0], velHi: vel[1],
    start, end, loopStart: loopStart - start, loopEnd: loopEnd - start, loopMode: v(G.sampleModes) & 3,
    rootKey: rk >= 0 && rk <= 127 ? rk : sample.originalPitch <= 127 ? sample.originalPitch : 60,
    tune: v(G.coarseTune) * 100 + v(G.fineTune) + sample.pitchCorrection, scaleTuning: v(G.scaleTuning),
    attenuation: Math.max(0, v(G.attenuation)) / 10, pan: Math.max(-500, Math.min(500, v(G.pan))) / 500,
    filterFc: v(G.filterFc), sampleRate: sample.sampleRate,
    delay: tc(v(G.delayVol)), attack: tc(v(G.attackVol)), hold: tc(v(G.holdVol)), decay: tc(v(G.decayVol)),
    sustain: 10 ** (-Math.max(0, Math.min(1440, v(G.sustainVol))) / 200), release: tc(v(G.releaseVol)),
  };
}

// ---------------------------------------------------------------- IndexedDB cache
function openDb() {
  const idb = globalThis.indexedDB;
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function cacheGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try { const r = db.transaction(STORE, "readonly").objectStore(STORE).get(key); r.onsuccess = () => resolve(r.result || null); r.onerror = () => resolve(null); }
    catch { resolve(null); }
  });
}
async function cachePut(key, value) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try { const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).put(value, key); tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false); }
    catch { resolve(false); }
  });
}

// ---------------------------------------------------------------- player
export class SoundFontBank {
  constructor() {
    this.ready = false; this.loading = null; this.error = null; this.url = null; this.name = "";
    this.font = null; this.byProgram = new Map(); this.buffers = new WeakMap(); this.fromCache = false;
  }

  status() {
    return { ready: this.ready, loading: Boolean(this.loading), error: this.error, url: this.url, name: this.name, presets: this.font?.presets.length || 0, fromCache: this.fromCache };
  }

  // Load a parsed or raw bank directly (tests, drag-and-drop).
  load(source) {
    const font = source && source.presets && source.pcm ? source : parseSF2(source);
    this.font = font; this.name = font.name;
    this.byProgram = new Map(font.presets.filter((p) => p.regions.length).map((p) => [`${p.bank}:${p.program}`, p]));
    this.buffers = new WeakMap();
    this.ready = this.byProgram.size > 0;
    this.error = this.ready ? null : "no playable presets";
    return this.ready;
  }

  // Fetch (or read from IndexedDB) and parse. Never rejects: a missing bank leaves `ready` false.
  loadFromUrl(url = "/api/soundfont") {
    if (this.loading && this.url === url) return this.loading;
    this.url = url; this.error = null;
    this.loading = (async () => {
      try {
        let data = await cacheGet(url);
        this.fromCache = Boolean(data);
        if (!data) {
          const r = await fetch(url);
          if (!r.ok) throw new Error(`soundfont ${r.status}`);
          data = await r.arrayBuffer();
          cachePut(url, data).catch(() => {});
        }
        this.load(data);
      } catch (e) {
        this.ready = false; this.error = String(e?.message || e);
      } finally { this.loading = null; }
      return this.ready;
    })();
    return this.loading;
  }

  preset(program, bank = 0) {
    return this.byProgram.get(`${bank}:${program}`) || (bank === DRUM_BANK ? this.byProgram.get(`${DRUM_BANK}:0`) : this.byProgram.get(`0:${program}`)) || null;
  }
  hasProgram(program, bank = 0) { return this.ready && this.byProgram.has(`${bank}:${program}`); }

  // A region's PCM as a mono AudioBuffer, built once per context.
  bufferFor(ctx, region) {
    let perCtx = this.buffers.get(ctx);
    if (!perCtx) { perCtx = new Map(); this.buffers.set(ctx, perCtx); }
    const key = `${region.sample}:${region.start}:${region.end}`;
    let b = perCtx.get(key);
    if (b) return b;
    const pcm = this.font.pcm, s = Math.max(0, region.start), e = Math.min(pcm.length, region.end), len = Math.max(1, e - s);
    b = ctx.createBuffer(1, len, Math.min(192000, Math.max(3000, region.sampleRate)));
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = pcm[s + i] / 32768;
    perCtx.set(key, b);
    return b;
  }

  // Play one note; returns release(at). vel is 0..1 or 1..127. With dur the release is scheduled at time + dur.
  // Optional expressive modifiers: minRelease / releaseScale (for natural guitar "let ring"), vibrato ({ rate, depth, delay, rise }).
  playNote(ctx, dest, { program = 0, bank = 0, midi = 60, time = 0, dur = null, vel = 0.8, gain = 0.38, minRelease = 0, releaseScale = 1, vibrato = null } = {}) {
    const preset = this.ready ? this.preset(program, bank) : null;
    if (!preset) return null;
    const v = vel > 1 ? Math.min(127, vel) / 127 : Math.max(0, vel);
    const v127 = Math.max(1, Math.round(v * 127));
    const regions = preset.regions.filter((r) => midi >= r.keyLo && midi <= r.keyHi && v127 >= r.velLo && v127 <= r.velHi).slice(0, 4);
    if (!regions.length) return null;
    const t = Math.max(time, ctx.currentTime);
    const voices = regions.map((r) => this.voice(ctx, dest, r, midi, t, v, gain, vibrato));
    let releasedAt = Infinity;
    const release = (at) => {
      const tr = Math.max(at ?? ctx.currentTime, t, ctx.currentTime);
      if (tr >= releasedAt) return;
      releasedAt = tr;
      for (const x of voices) {
        const p = x.env.gain;
        if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(tr); else { p.cancelScheduledValues(tr); p.setValueAtTime(p.value, tr); }
        const baseRel = Math.max(x.release * releaseScale, minRelease);
        const rel = Math.min(3.2, Math.max(0.03, baseRel));
        const tau = minRelease > 0 ? rel / 3.2 : rel / 5;
        p.setTargetAtTime(0, tr, tau);
        const stopAt = tr + rel + 0.12;
        try { x.src.stop(stopAt); } catch {}
        if (x.lfo) { try { x.lfo.stop(stopAt); } catch {} }
        x.src.onended = () => { for (const n of x.nodes) { try { n.disconnect(); } catch {} } };
      }
    };
    if (dur != null && Number.isFinite(dur)) release(t + Math.max(0.02, dur));
    return release;
  }

  voice(ctx, dest, r, midi, t, v, gain, vibrato = null) {
    const src = ctx.createBufferSource();
    src.buffer = this.bufferFor(ctx, r);
    const semis = ((midi - r.rootKey) * r.scaleTuning) / 100 + r.tune / 100;
    src.playbackRate.value = 2 ** (semis / 12);
    if ((r.loopMode === 1 || r.loopMode === 3) && r.loopEnd > r.loopStart + 8) {
      src.loop = true; src.loopStart = r.loopStart / r.sampleRate; src.loopEnd = r.loopEnd / r.sampleRate;
    }
    // Velocity shapes level (a soft power curve) and brightness (a lowpass that opens with harder playing).
    const peak = gain * 10 ** (-r.attenuation / 20) * (0.08 + 0.92 * v ** 1.6);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.5;
    const fc = r.filterFc < 13500 ? 8.176 * 2 ** (r.filterFc / 1200) : 20000;
    lp.frequency.value = Math.max(200, Math.min(20000, fc * (0.35 + 0.65 * v) + 600 * v));
    const env = ctx.createGain();
    const a0 = t + Math.min(2, r.delay), a1 = a0 + Math.max(0.002, Math.min(4, r.attack)), h1 = a1 + Math.min(4, r.hold);
    env.gain.setValueAtTime(0, t);
    env.gain.setValueAtTime(0, a0);
    env.gain.linearRampToValueAtTime(peak, a1);
    env.gain.setValueAtTime(peak, h1);
    env.gain.setTargetAtTime(peak * r.sustain, h1, Math.max(0.01, Math.min(20, r.decay)) / 4);
    const nodes = [src, lp, env];
    let lfo = null;
    if (vibrato && src.detune && typeof ctx.createOscillator === "function") {
      lfo = ctx.createOscillator(); lfo.type = "sine"; lfo.frequency.value = vibrato.rate || 5.1;
      const lg = ctx.createGain();
      const dly = t + (vibrato.delay ?? 0.24), rise = dly + (vibrato.rise ?? 0.35);
      lg.gain.setValueAtTime(0, t);
      lg.gain.setValueAtTime(0, dly);
      lg.gain.linearRampToValueAtTime(vibrato.depth ?? 9, rise);
      lfo.connect(lg).connect(src.detune);
      lfo.start(t);
      nodes.push(lfo, lg);
    }
    src.connect(lp).connect(env);
    if (r.pan && typeof ctx.createStereoPanner === "function") { const p = ctx.createStereoPanner(); p.pan.value = r.pan; env.connect(p).connect(dest); nodes.push(p); }
    else env.connect(dest);
    src.start(t);
    return { src, env, nodes, lfo, release: r.release };
  }

  // One drum hit from bank 128; returns the release function or null when the kit or key is missing.
  playDrum(ctx, dest, { kit = "lofi", drum = "kick", time = 0, vel = 100 } = {}) {
    const key = GM_DRUM_NOTES[drum];
    if (key == null) return null;
    return this.playNote(ctx, dest, { program: GM_DRUM_KITS[kit] ?? 0, bank: DRUM_BANK, midi: key, time, dur: 0.6, vel });
  }
}
