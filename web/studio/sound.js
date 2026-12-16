// Piano roll audio engine: 41 musical instruments across 6 DAW categories feeding the studio master bus (dsp.js).
//   voices -> brightness lowpass -> MasterBus: warmth + tape -> glue -> dry/space reverb -> limiter -> safety -> out
//   bass/pad voices (and their track channels) enter the bus through its sidechain sub-bus, so kicks can pump them.
// Grand Piano and Felt Piano use 21 local Salamander Grand Piano samples (A1..A6). When a SoundFont 2 bank is
// loaded (soundfont.js), acoustic and electric instruments play its multi-samples; every other patch, and every
// patch without a bank, is synthesized with warm envelopes, filtered harmonics and levels matched to the piano.
// Overdrive curves are built once per engine, so a note allocates nodes only. Works on AudioContext and
// OfflineAudioContext alike (Vibe Export Master renders through the same voices).
import { MasterBus, BUS_DEFAULTS, makeSafetyCurve, normalizeBus, normalizeFx } from "./dsp.js";
import { SoundFontBank, GM_PROGRAMS, SF2_INSTRUMENTS } from "./soundfont.js";
import { playSynthPluginNote } from "./synth_plugin.js";

// Authentic guitar rigs, natural string ring ("let ring") and CC0 studio Fender multi-samples shared across live
// playback, Piano Roll preview, Studio multitrack, offline export and the Layer Tone & FX popover.
export const GUITAR_PROFILES = {
  postpunk_guitar: {
    rig: "postpunk", bank: "clean", minRelease: 1.05, releaseScale: 2.1, vibrato: null,
    defaults: { drive: 0.0, chorus: 0.62, delay: 0.34, reverb: 0.36, tone: 0.58, sustain: 0.80 },
  },
  eguitar: {
    rig: "clean", bank: "clean", minRelease: 0.95, releaseScale: 1.9, vibrato: null,
    defaults: { drive: 0.0, chorus: 0.42, delay: 0.24, reverb: 0.30, tone: 0.60, sustain: 0.74 },
  },
  jazz_guitar: {
    rig: "clean", bank: "jazz", minRelease: 1.05, releaseScale: 2.0, vibrato: null,
    defaults: { drive: 0.0, chorus: 0.18, delay: 0.20, reverb: 0.28, tone: 0.50, sustain: 0.80 },
  },
  steel_guitar: {
    rig: "acoustic", bank: null, minRelease: 0.95, releaseScale: 1.9, vibrato: null,
    defaults: { drive: 0.0, chorus: 0.06, delay: 0.06, reverb: 0.26, tone: 0.56, sustain: 0.76 },
  },
  pluck: {
    rig: "acoustic", bank: "nylon", minRelease: 1.05, releaseScale: 1.9, vibrato: null,
    defaults: { drive: 0.0, chorus: 0.04, delay: 0.04, reverb: 0.24, tone: 0.54, sustain: 0.78 },
  },
  rock_guitar: {
    rig: "overdrive", bank: "clean", minRelease: 0.82, releaseScale: 1.8,
    vibrato: { rate: 4.5, depth: 5, delay: 0.45, rise: 0.42 },
    defaults: { drive: 0.52, chorus: 0.14, delay: 0.28, reverb: 0.32, tone: 0.54, sustain: 0.78 },
  },
  metal_guitar: {
    rig: "metal", bank: "clean", minRelease: 0.26, releaseScale: 1.1, vibrato: null,
    defaults: { drive: 0.78, chorus: 0.08, delay: 0.08, reverb: 0.18, tone: 0.58, sustain: 0.42 },
  },
  synth_guitar: {
    rig: "overdrive", bank: null, minRelease: 0.50, releaseScale: 1.5, vibrato: null,
    defaults: { drive: 0.48, chorus: 0.18, delay: 0.22, reverb: 0.28, tone: 0.60, sustain: 0.68 },
  },
};

export const GUITAR_PRESETS = [
  { id: "kino", label: "Kino Chorus", fx: { drive: 0.0, chorus: 0.62, delay: 0.34, reverb: 0.36, tone: 0.58, sustain: 0.80 } },
  { id: "singing", label: "Singing Lead", fx: { drive: 0.52, chorus: 0.18, delay: 0.32, reverb: 0.34, tone: 0.54, sustain: 0.84 } },
  { id: "warm", label: "Warm Clean", fx: { drive: 0.0, chorus: 0.20, delay: 0.18, reverb: 0.28, tone: 0.48, sustain: 0.76 } },
  { id: "shoegaze", label: "Shoegaze", fx: { drive: 0.24, chorus: 0.82, delay: 0.56, reverb: 0.65, tone: 0.52, sustain: 0.90 } },
  { id: "tight", label: "Dry Tight", fx: { drive: 0.0, chorus: 0.0, delay: 0.0, reverb: 0.10, tone: 0.64, sustain: 0.32 } },
];

export function effectiveLayerFx(instrumentId, rawFx = {}) {
  const id = normalizeInstrument(instrumentId);
  const prof = GUITAR_PROFILES[id];
  const n = normalizeFx(rawFx);
  if (!prof) return n;
  // Detect untouched default FX so every guitar sounds studio-ready out of the box, while any manual/agent edit wins.
  const untouched = !rawFx || (
    (n.drive === 0) && (n.chorus === 0) && (n.delay === 0) && (n.reverb === 0)
    && Math.abs(n.tone - 0.5) < 1e-4 && Math.abs(n.sustain - 0.5) < 1e-4
  );
  if (untouched) return { ...n, ...prof.defaults, pan: n.pan };
  return n;
}

const SAMPLE_NAMES = ["A1", "C2", "Ds2", "Fs2", "A2", "C3", "Ds3", "Fs3", "A3", "C4", "Ds4", "Fs4", "A4", "C5", "Ds5", "Fs5", "A5", "C6", "Ds6", "Fs6", "A6"];
const SAMPLE_MIDI = SAMPLE_NAMES.map((_, i) => 33 + i * 3); // A1 = 33
// CC0 FreePats studio guitar multi-samples (13 notes each, natural unlooped string sustain).
const GUITAR_SAMPLE_NAMES = ["C2", "F2", "A2", "C3", "E3", "G3", "B3", "E4", "G4", "B4", "D5", "Gs5", "Cs6"];
const GUITAR_SAMPLE_MIDI = [36, 41, 45, 48, 52, 55, 59, 64, 67, 71, 74, 80, 85];
const NYLON_SAMPLE_NAMES = ["C2", "F2", "A2", "C3", "E3", "G3", "B3", "E4", "G4", "B4", "D5", "Gs5", "C6"];
const NYLON_SAMPLE_MIDI = [36, 41, 45, 48, 52, 55, 59, 64, 67, 71, 74, 80, 84];

export const INSTRUMENT_CATEGORIES = [
  { id: "all", label: "All" },
  { id: "keys", label: "Keys" },
  { id: "guitars", label: "Guitars" },
  { id: "synths", label: "Synths" },
  { id: "bass", label: "Bass" },
  { id: "orchestral", label: "Orchestral" },
  { id: "world", label: "World" },
];

export const INSTRUMENTS = [
  // Keys
  { id: "piano", label: "Grand Piano", category: "keys", desc: "Salamander concert samples", prompt: "acoustic grand piano", preview: [60, 64, 67] },
  { id: "felt", label: "Felt Piano", category: "keys", desc: "Soft intimate lo-fi keys", prompt: "intimate soft felt piano", preview: [60, 63, 67] },
  { id: "epiano", label: "Rhodes EP", category: "keys", desc: "Warm tine & stereo tremolo", prompt: "warm Rhodes electric piano", preview: [60, 64, 67, 71] },
  { id: "wurlitzer", label: "Wurlitzer EP", category: "keys", desc: "Warm barky reed electric piano", prompt: "warm barky Wurlitzer electric piano with gentle tremolo", preview: [60, 63, 67, 70] },
  { id: "organ", label: "Hammond Organ", category: "keys", desc: "Drawbar B3 with rotary", prompt: "warm Hammond B3 organ", preview: [60, 64, 67] },
  { id: "rock_organ", label: "Overdrive Organ", category: "keys", desc: "Crunchy rotary rock B3", prompt: "crunchy overdriven Hammond B3 rock organ with a spinning rotary speaker", preview: [55, 60, 62, 67] },
  // Guitars
  { id: "postpunk_guitar", label: "Post-Punk Chorus Guitar", category: "guitars", desc: "Kino / Cure singing JC-120 chorus & echo", prompt: "singing post-punk clean electric guitar with lush Roland JC-120 stereo chorus, analog tape echo and long natural sustain, Viktor Tsoi Kino style", preview: [52, 59, 64, 67] },
  { id: "eguitar", label: "Dream Guitar", category: "guitars", desc: "Chorus clean electric with warm echo", prompt: "chorus-drenched clean electric guitar with warm tape delay and ringing sustain", preview: [57, 64, 69] },
  { id: "jazz_guitar", label: "Hollow-Body Guitar", category: "guitars", desc: "Warm velvet neck-pickup singing tone", prompt: "warm hollow-body jazz electric guitar on neck pickup with smooth singing sustain", preview: [57, 60, 64, 69] },
  { id: "steel_guitar", label: "Steel Acoustic Guitar", category: "guitars", desc: "Bright resonant steel-string folk", prompt: "resonant steel-string acoustic guitar with natural wood body and ringing strings", preview: [52, 59, 64, 68] },
  { id: "pluck", label: "Nylon Acoustic Guitar", category: "guitars", desc: "Warm fingerpicked nylon strings", prompt: "warm fingerpicked nylon acoustic guitar", preview: [57, 60, 64] },
  { id: "rock_guitar", label: "Overdrive Lead Guitar", category: "guitars", desc: "Singing tube amp lead & chords", prompt: "singing overdriven electric rock guitar through a warm tube amp with sustain, vibrato and tape echo", preview: [52, 59, 64] },
  { id: "metal_guitar", label: "High-Gain Metal Guitar", category: "guitars", desc: "Tight scooped palm-mute chug", prompt: "tight high-gain distorted metal guitar with palm-muted chugs and a scooped amp tone", preview: [40, 47, 52] },
  { id: "synth_guitar", label: "Electro Rock Guitar", category: "guitars", desc: "Overdrive with a synth saw edge", prompt: "overdriven electric guitar layered with an aggressive synth saw edge, electro rock and cyberpunk anime rock", preview: [52, 59, 64, 71] },
  // Synths
  { id: "juno", label: "Juno Pad", category: "synths", desc: "Lush 80s analog sweep", prompt: "lush 1980s Juno analog synth pads", preview: [57, 60, 64] },
  { id: "lead", label: "Analog Lead", category: "synths", desc: "Fat Moog-style filter lead", prompt: "warm analog synth lead", preview: [64, 67, 72] },
  { id: "poly", label: "80s Polysynth", category: "synths", desc: "Bright Prophet chord stab", prompt: "bright 1980s analog polysynth chords", preview: [60, 64, 67] },
  { id: "supersaw", label: "Supersaw Lead", category: "synths", desc: "Lush detuned trance wall", prompt: "lush detuned supersaw lead, euphoric trance and EDM", preview: [60, 64, 67, 72] },
  { id: "synthbrass", label: "Synthwave Brass", category: "synths", desc: "80s analog brass swell", prompt: "lush 1980s analog synth brass swells, synthwave", preview: [53, 57, 60, 65] },
  { id: "acid303", label: "Acid 303", category: "synths", desc: "Squelchy resonant acid line", prompt: "squelchy resonant TB-303 acid synth line", preview: [45, 52, 57, 48] },
  { id: "hyperlead", label: "Cyber Hyperlead", category: "synths", desc: "Bright FM shimmer, pitch snap", prompt: "bright glossy FM hyperpop lead with a snappy pitch attack", preview: [67, 71, 74, 79] },
  { id: "fmbell", label: "FM Crystal", category: "synths", desc: "Glassy DX7 electric bell", prompt: "glassy DX7 FM electric bells", preview: [67, 71, 74] },
  { id: "chiptune", label: "Retro 8-Bit", category: "synths", desc: "Warm chiptune pulse wave", prompt: "nostalgic 8-bit chiptune synth", preview: [60, 64, 67, 72] },
  { id: "synth_plugin", label: "3xOsc Synth", category: "synths", desc: "3 oscillators, unison, filter env & LFO", prompt: "customizable 3-oscillator subtractive synthesizer with unison, filter envelope and LFO", preview: [57, 60, 64, 69] },
  // Bass
  { id: "sub808", label: "808 Sub Bass", category: "bass", desc: "Deep boom & pitch drop", prompt: "deep booming 808 sub bass", preview: [41, 45] },
  { id: "dist808", label: "Distorted 808", category: "bass", desc: "Saturated phonk & trap boom", prompt: "heavy distorted 808 bass with warm grit, phonk and trap", preview: [41, 44] },
  { id: "synthbass", label: "Synth Bass", category: "bass", desc: "Punchy resonant analog", prompt: "punchy analog synth bass", preview: [45, 48] },
  { id: "reese", label: "Reese Bass", category: "bass", desc: "Dark detuned moving low end", prompt: "dark detuned Reese bass, drum and bass and darkwave", preview: [40, 43] },
  { id: "funkbass", label: "Slap Bass", category: "bass", desc: "Tight muted funk groove", prompt: "funky slap bass guitar", preview: [43, 46] },
  { id: "rockbass", label: "Picked Rock Bass", category: "bass", desc: "Punchy pick with amp grit", prompt: "punchy picked electric bass guitar with amp grit", preview: [40, 47] },
  // Orchestral & voices
  { id: "strings", label: "Warm Strings", category: "orchestral", desc: "Lush cinematic ensemble", prompt: "lush cinematic string ensemble", preview: [57, 60, 64] },
  { id: "violin", label: "Solo Violin", category: "orchestral", desc: "Expressive bow & late vibrato", prompt: "expressive solo violin with a warm bowed tone and gentle vibrato", preview: [69, 72, 76] },
  { id: "cello", label: "Deep Cello", category: "orchestral", desc: "Rich resonant low bow", prompt: "rich deep solo cello with a warm resonant bowed tone", preview: [43, 50, 55] },
  { id: "flute", label: "Soft Flute", category: "orchestral", desc: "Breathy mellow woodwind", prompt: "breathy expressive flute", preview: [69, 72] },
  { id: "sax", label: "Warm Saxophone", category: "orchestral", desc: "Smooth reed with breath", prompt: "smooth warm tenor saxophone with breathy vibrato", preview: [62, 65, 69] },
  { id: "brass", label: "Cinema Brass", category: "orchestral", desc: "Warm orchestral horn swell", prompt: "warm cinematic brass horns", preview: [53, 57, 60] },
  { id: "choir", label: "Ethereal Choir", category: "orchestral", desc: "Airy Ah / Ooh voices", prompt: "ethereal airy choir singing soft ah and ooh vowels", preview: [57, 60, 64, 69] },
  // World & plucks
  { id: "harp", label: "Concert Harp", category: "world", desc: "Airy shimmering arpeggio", prompt: "airy concert harp", preview: [60, 64, 67, 72] },
  { id: "koto", label: "Japanese Koto", category: "world", desc: "Crisp plucked silk with bend", prompt: "crisp plucked Japanese koto with subtle pitch bends", preview: [57, 62, 64, 69] },
  { id: "kalimba", label: "Kalimba", category: "world", desc: "Woody thumb piano", prompt: "woody melodic kalimba", preview: [64, 67, 71] },
  { id: "marimba", label: "Warm Marimba", category: "world", desc: "Woody tuned mallets", prompt: "warm woody marimba", preview: [60, 64, 67, 72] },
];

export const INSTRUMENT_MAP = Object.fromEntries(INSTRUMENTS.map((i) => [i.id, i]));

// Natural instrument names (from saves, URLs, the Vibe assistant or a user) -> catalog ids.
const ALIAS_MAP = {
  pad: "juno", synth_pad: "juno", warm_pad: "juno",
  keys: "piano", grand_piano: "piano", acoustic_piano: "piano", soft_piano: "felt",
  electric_piano: "epiano", rhodes: "epiano", ep: "epiano", wurli: "wurlitzer",
  hammond: "organ", b3: "organ", overdrive_organ: "rock_organ", distorted_organ: "rock_organ",
  guitar: "eguitar", clean_guitar: "eguitar", clean_electric: "eguitar",
  post_punk_guitar: "postpunk_guitar", kino_guitar: "postpunk_guitar", kino: "postpunk_guitar", tsoi_guitar: "postpunk_guitar", chorus_guitar: "postpunk_guitar",
  steel_acoustic: "steel_guitar", acoustic_steel: "steel_guitar", folk_guitar: "steel_guitar",
  hollow_guitar: "jazz_guitar", warm_guitar: "jazz_guitar", ballad_guitar: "jazz_guitar",
  acoustic_guitar: "steel_guitar", nylon_guitar: "pluck", classical_guitar: "pluck",
  electric_guitar: "rock_guitar", lead_guitar: "rock_guitar", distortion_guitar: "rock_guitar", distorted_guitar: "rock_guitar",
  overdrive_guitar: "rock_guitar", overdriven_guitar: "rock_guitar", rock: "rock_guitar",
  heavy_guitar: "metal_guitar", metal: "metal_guitar", high_gain_guitar: "metal_guitar",
  electro_guitar: "synth_guitar", electro_rock_guitar: "synth_guitar", cyber_guitar: "synth_guitar",
  synth: "lead", synth_lead: "lead", lead_synth: "lead", polysynth: "poly", trance: "supersaw", saw: "supersaw",
  acid: "acid303", tb303: "acid303", "303": "acid303", synth_brass: "synthbrass", hyperpop: "hyperlead",
  bell: "fmbell", bells: "fmbell", chip: "chiptune", "8bit": "chiptune",
  bass: "synthbass", "808": "sub808", sub_bass: "sub808", distorted_808: "dist808", phonk_808: "dist808",
  slap_bass: "funkbass", bass_guitar: "rockbass", electric_bass: "rockbass", picked_bass: "rockbass",
  string: "strings", orchestra: "strings", fiddle: "violin", saxophone: "sax", tenor_sax: "sax",
  horns: "brass", horn: "brass", trumpet: "brass", vocals: "choir", voice: "choir", voices: "choir", vox: "choir",
  thumb_piano: "kalimba", mallets: "marimba", vibraphone: "marimba", xylophone: "marimba",
};

const DEFAULTS = { instrument: "piano", brightness: 5800, space: 0.28, pedal: 0.55 };
// Sustained low and pad instruments ride the sidechain sub-bus, so a kick can pump them.
const PAD_IDS = new Set(["juno", "strings", "choir", "synthbrass"]);
const isDuckable = (id) => INSTRUMENT_MAP[id]?.category === "bass" || PAD_IDS.has(id);
const freq = (p) => 440 * 2 ** ((p - 69) / 12);

// Any spelling of a known name resolves ("Electric Guitar", "electric-guitar"); anything else plays as piano.
export function normalizeInstrument(id) {
  if (INSTRUMENT_MAP[id]) return id;
  const key = String(id ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const mapped = INSTRUMENT_MAP[key] ? key : ALIAS_MAP[key];
  return mapped && INSTRUMENT_MAP[mapped] ? mapped : "piano";
}

export class SoundEngine {
  constructor() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("studio.sound") || "{}"); } catch {}
    this.settings = { ...DEFAULTS, ...saved };
    this.settings.instrument = normalizeInstrument(this.settings.instrument);
    this.samples = null;
    this.guitarClean = null;
    this.guitarJazz = null;
    this.guitarNylon = null;
    this.loading = null;
    this.noiseBuf = null;
    this.softClipCurve = makeSoftClipCurve();
    // Overdrive transfer curves, shared by every note (2048-point tables, built once).
    this.tubeCurve = makeTubeCurve(4.5, 0.18);      // rock crunch: asymmetric, even harmonics
    this.highGainCurve = makeTubeCurve(14, 0.1);    // metal: hard but still rounded
    this.organDriveCurve = makeTubeCurve(2.6, 0.12); // organ growl, Leslie preamp style
    this.gritCurve = makeTubeCurve(3.2, 0.06);       // 808 / bass grit
    this.safetyCurve = makeSafetyCurve();
    this.soundfont = new SoundFontBank();
    this.useSoundFont = true;
    this.busSettings = null; // a song's { warmth, space, glue, sidechain }; null follows the space knob
  }

  save() { try { localStorage.setItem("studio.sound", JSON.stringify(this.settings)); } catch {} }

  // Decoding needs no running context, so Salamander piano & CC0 studio Fender guitar samples warm up together.
  preload() {
    if (this.loading) return this.loading;
    const decoder = new OfflineAudioContext(2, 1, 48000);
    const loadBank = (dir, names) => Promise.all(names.map(async (name) => {
      const r = await fetch(`/studio/samples/${dir}/${name}.mp3`);
      if (!r.ok) throw new Error(`sample ${dir}/${name}: ${r.status}`);
      return decoder.decodeAudioData(await r.arrayBuffer());
    }));
    const pPiano = loadBank("piano", SAMPLE_NAMES).then((b) => { this.samples = b; return b; });
    const pClean = loadBank("guitar-clean", GUITAR_SAMPLE_NAMES).then((b) => { this.guitarClean = b; return b; }).catch(() => null);
    const pJazz = loadBank("guitar-jazz", GUITAR_SAMPLE_NAMES).then((b) => { this.guitarJazz = b; return b; }).catch(() => null);
    const pNylon = loadBank("guitar-nylon", NYLON_SAMPLE_NAMES).then((b) => { this.guitarNylon = b; return b; }).catch(() => null);
    this.loading = Promise.all([pPiano, pClean, pJazz, pNylon]).then(([piano]) => piano)
      .catch((e) => { this.loading = null; throw e; });
    return this.loading;
  }

  // Builds the graph on first use. `context` lets an offline render (Vibe Export Master) reuse the same voices.
  ensure(context = null) {
    if (this.ctx) return this.ctx;
    const ctx = this.ctx = context || new AudioContext({ latencyHint: "interactive" });
    this.bus = ctx.createGain(); this.bus.gain.value = 0.8;
    this.tone = ctx.createBiquadFilter(); this.tone.type = "lowpass"; this.tone.Q.value = 0.5;
    // The master bus reuses the engine's shared curves, so no waveshaper ever gets a table built for it alone.
    this.master = new MasterBus(ctx, ctx.destination, { tapeCurve: this.softClipCurve, safetyCurve: this.safetyCurve, tubeCurve: this.tubeCurve });
    // Old names stay valid: Vibe routes drums and stems into `comp`, tests check `limiter -> safety -> out`.
    this.comp = this.master.glue; this.limiter = this.master.limiter; this.safety = this.master.safety;
    this.dry = this.master.dry; this.wet = this.master.wet; this.reverb = this.master.reverb;
    this.bus.connect(this.tone).connect(this.master.input);
    // Sidechain sub-bus: same brightness filter, then the bus's ducking gain.
    this.duckBus = ctx.createGain(); this.duckBus.gain.value = 0.8;
    this.duckTone = ctx.createBiquadFilter(); this.duckTone.type = "lowpass"; this.duckTone.Q.value = 0.5;
    this.duckBus.connect(this.duckTone).connect(this.master.duck);
    this.noiseBuf = makeNoiseBuffer(ctx, 1.0);
    this.apply();
    this.preload().catch(() => {});
    return ctx;
  }

  apply() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime, s = this.settings;
    this.tone.frequency.setTargetAtTime(s.brightness, t, 0.03);
    this.duckTone.frequency.setTargetAtTime(s.brightness, t, 0.03);
    this.master.applySettings({ ...BUS_DEFAULTS, space: s.space * 100, ...(this.busSettings || {}) }, t);
  }

  // A song's master bus ({ warmth, space, glue, sidechain }, each 0..100); null returns to the knob settings.
  setBus(bus) {
    this.busSettings = bus && typeof bus === "object" ? normalizeBus(bus) : null;
    this.apply();
    return this.busSettings;
  }

  // Kick hit at `time`: pumps the bass/pad sub-bus by the song's sidechain amount (or `amount`, 0..1).
  triggerSidechain(time, amount = null) { return this.master ? this.master.triggerSidechain(time, amount) : 0; }

  // A mix strip for one layer (guitar amp/cab rig when applicable, pan, drive, stereo BBD chorus, analog echo, tone,
  // reverb send). Bass and pad instruments enter through the sidechain sub-bus.
  layerChannel(instrumentId, fx = {}, { bpm = 120 } = {}) {
    this.ensure();
    const id = normalizeInstrument(instrumentId);
    const duck = isDuckable(id);
    const prof = GUITAR_PROFILES[id];
    const eff = effectiveLayerFx(id, fx);
    const ch = this.master.createTrackChannel(eff, { dest: duck ? this.duckBus : this.bus, rig: prof?.rig || null, bpm });
    const rawSetFx = ch.setFx;
    ch.setFx = (nextFx = {}, at = null) => rawSetFx(effectiveLayerFx(id, nextFx), at);
    return ch;
  }

  // Cached studio guitar rig for standalone noteOn / Piano Roll / Instrument Preview (when no layerChannel is passed).
  guitarPreviewRig(id) {
    const prof = GUITAR_PROFILES[id];
    if (!prof || !this.master) return null;
    this.previewRigs ||= new Map();
    const key = `${id}:${this.ctx ? "live" : "off"}`;
    let ch = this.previewRigs.get(key);
    if (!ch) {
      ch = this.master.createTrackChannel(prof.defaults, { dest: this.bus, rig: prof.rig, bpm: 112 });
      this.previewRigs.set(key, ch);
    }
    return ch.input;
  }

  // Load a SoundFont 2 bank (cached in IndexedDB). Resolves true when it is ready; never rejects.
  loadSoundFont(url = "/api/soundfont") { return this.soundfont.loadFromUrl(url); }
  soundFontStatus() { return { ...this.soundfont.status(), enabled: this.useSoundFont }; }

  // The studio guitar multi-sample bank for this instrument when loaded, or null.
  guitarSampleBank(id) {
    const bank = GUITAR_PROFILES[id]?.bank;
    if (bank === "clean" && this.guitarClean) return { buffers: this.guitarClean, midis: GUITAR_SAMPLE_MIDI };
    if (bank === "jazz" && this.guitarJazz) return { buffers: this.guitarJazz, midis: GUITAR_SAMPLE_MIDI };
    if (bank === "nylon" && this.guitarNylon) return { buffers: this.guitarNylon, midis: NYLON_SAMPLE_MIDI };
    return null;
  }

  // The GM program to play from the SoundFont for this instrument, or null to use local studio samples / synth.
  soundFontProgram(id) {
    if (!this.useSoundFont || !this.soundfont.ready || !SF2_INSTRUMENTS.has(id)) return null;
    if ((id === "piano" || id === "felt") && this.samples) return null; // Salamander is the better piano
    if (this.guitarSampleBank(id)) return null; // CC0 studio Fender multi-samples beat 1990s GM guitar by miles
    const program = GM_PROGRAMS[id];
    return program != null && this.soundfont.hasProgram(program) ? program : null;
  }

  set(key, value) {
    if (key === "instrument") value = normalizeInstrument(value);
    this.settings[key] = value;
    this.apply();
    this.save();
  }

  resume() { return this.ensure().resume(); }

  resolveKind(instrumentId) {
    const id = normalizeInstrument(instrumentId || this.settings.instrument);
    if ((id === "piano" || id === "felt") && !this.samples) return "epiano";
    return id;
  }

  // Start a note; returns a release function (atTime). `output` routes it into a node instead of the
  // shared bus (a Vibe layer's volume), which must itself lead into `this.bus`.
  // Optional `opts.sustain` (0..1) scales natural string ring ("let ring") on guitars. `opts.synth` (a 3xOsc patch,
  // see synth_plugin.js) plays the 3xOsc engine for "synth_plugin" and for any synth-category layer that carries one.
  noteOn(pitch, when = 0, velocity = 0.8, instrumentId = null, output = null, opts = null) {
    const ctx = this.ensure();
    const start = Math.max(when, ctx.currentTime);
    const id = normalizeInstrument(instrumentId || this.settings.instrument);
    if (id === "synth_plugin" || (opts?.synth && INSTRUMENT_MAP[id]?.category === "synths")) {
      return playSynthPluginNote(ctx, output || this.bus, pitch, start, null, velocity, opts?.synth ?? null);
    }
    const prof = GUITAR_PROFILES[id];
    const gBank = this.guitarSampleBank(id);
    if (gBank) {
      const dest = output || (prof ? this.guitarPreviewRig(id) : null) || this.bus;
      return this.playSampledGuitar(ctx, dest, gBank, pitch, start, velocity, prof, opts);
    }
    const program = this.soundFontProgram(id);
    if (program != null) {
      const dest = output || (prof ? this.guitarPreviewRig(id) : null) || (isDuckable(id) ? this.duckBus : this.bus);
      let minRelease = prof?.minRelease || 0;
      let releaseScale = prof?.releaseScale || 1;
      if (prof && opts?.sustain != null && Number.isFinite(opts.sustain)) {
        const s = Math.max(0, Math.min(1, opts.sustain));
        minRelease = minRelease * (0.28 + 1.45 * s);
        releaseScale = releaseScale * (0.45 + 1.2 * s);
      }
      const sfDest = id === "felt" ? this.feltFilter(ctx, dest) : dest;
      const release = this.soundfont.playNote(ctx, sfDest, {
        program, midi: pitch, time: start, vel: velocity,
        minRelease, releaseScale, vibrato: prof?.vibrato || null,
      });
      if (release) return release;
    }
    const dest = output || (isDuckable(id) ? this.duckBus : this.bus);
    const kind = this.resolveKind(id);
    this.output = dest;
    try { return this[kind](ctx, pitch, start, velocity); } finally { this.output = null; }
  }

  // Real studio guitar playback (13 natural unlooped CC0 multi-samples, velocity tone, singing ring).
  playSampledGuitar(ctx, dest, bank, pitch, start, velocity, prof, opts = null) {
    const { buffers, midis } = bank;
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < midis.length; i++) {
      const d = Math.abs(pitch - midis[i]);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    const src = ctx.createBufferSource();
    src.buffer = buffers[best];
    src.playbackRate.value = 2 ** ((pitch - midis[best]) / 12);
    const v = Math.max(0.05, Math.min(1, velocity));
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.5;
    lp.frequency.value = 3200 + 10000 * (v ** 1.1);
    const env = ctx.createGain();
    const peak = 0.35 * (0.16 + 0.84 * (v ** 1.4));
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(peak, start + 0.006);
    const nodes = [src, lp, env];
    let lfo = null;
    const vib = prof?.vibrato || null;
    if (vib && src.detune && typeof ctx.createOscillator === "function") {
      lfo = ctx.createOscillator(); lfo.type = "sine"; lfo.frequency.value = vib.rate || 4.5;
      const lg = ctx.createGain();
      const dly = start + (vib.delay ?? 0.45), rise = dly + (vib.rise ?? 0.42);
      lg.gain.setValueAtTime(0, start);
      lg.gain.setValueAtTime(0, dly);
      lg.gain.linearRampToValueAtTime(vib.depth ?? 5, rise);
      lfo.connect(lg).connect(src.detune);
      lfo.start(start);
      nodes.push(lfo, lg);
    }
    src.connect(lp).connect(env).connect(dest);
    src.start(start);
    const sus = opts?.sustain != null && Number.isFinite(opts.sustain) ? Math.max(0, Math.min(1, opts.sustain)) : (prof?.defaults?.sustain ?? 0.75);
    const baseRel = (prof?.minRelease || 0.9) * (0.24 + 1.48 * sus);
    const rel = Math.min(2.8, Math.max(0.14, baseRel));
    let releasedAt = Infinity;
    return (at) => {
      const tr = Math.max(at ?? ctx.currentTime, start, ctx.currentTime);
      if (tr >= releasedAt) return;
      releasedAt = tr;
      if (env.gain.cancelAndHoldAtTime) env.gain.cancelAndHoldAtTime(tr);
      else { env.gain.cancelScheduledValues(tr); env.gain.setValueAtTime(env.gain.value, tr); }
      env.gain.setTargetAtTime(0, tr, rel / 3.4);
      const stopAt = tr + rel + 0.15;
      try { src.stop(stopAt); } catch {}
      if (lfo) { try { lfo.stop(stopAt); } catch {} }
      src.onended = () => { for (const n of nodes) { try { n.disconnect(); } catch {} } };
    };
  }

  // Felt from a sampled piano: the same soft hammer lowpass as the Salamander felt voice, shared per destination.
  feltFilter(ctx, dest) {
    this.feltFilters ||= new WeakMap();
    let lp = this.feltFilters.get(dest);
    if (!lp) { lp = this.filt(ctx, "lowpass", 1150, 0.4); lp.connect(dest); this.feltFilters.set(dest, lp); }
    return lp;
  }

  note(pitch, when, seconds, velocity = 0.8, instrumentId = null, output = null, opts = null) {
    const release = this.noteOn(pitch, when, velocity, instrumentId, output, opts);
    const start = Math.max(when, this.ctx.currentTime);
    release(start + Math.max(0.06, seconds));
    return release;
  }

  // Play a short musical audition for an instrument card (rolled chord or bass groove).
  previewInstrument(instrumentId) {
    const inst = INSTRUMENT_MAP[normalizeInstrument(instrumentId)];
    if (!inst) return;
    this.resume();
    const ctx = this.ensure();
    const now = ctx.currentTime + 0.02;
    const isBass = inst.category === "bass";
    const step = isBass ? 0.24 : 0.065;
    const dur = isBass ? 0.34 : 0.65;
    inst.preview.forEach((p, idx) => {
      this.note(p, now + idx * step, dur, 0.78, inst.id);
    });
  }

  envelope(ctx, start, peak, attack) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(peak, start + attack);
    g.connect(this.output || this.bus);
    return g;
  }

  releaser(ctx, gain, sources, tail) {
    let releasedAt = Infinity;
    return (at) => {
      const t = Math.max(at ?? ctx.currentTime, ctx.currentTime);
      if (t >= releasedAt) return;
      releasedAt = t;
      const r = Math.max(0.05, this.settings.pedal * tail);
      if (gain.gain.cancelAndHoldAtTime) gain.gain.cancelAndHoldAtTime(t);
      else { gain.gain.cancelScheduledValues(t); gain.gain.setValueAtTime(gain.gain.value, t); }
      gain.gain.setTargetAtTime(0, t, r / 4);
      const stopAt = t + r * 1.7 + 0.06;
      for (const s of sources) { try { s.stop(stopAt); } catch {} }
      // Every source stops at the same moment; tear the voice down so nothing stays attached to the bus.
      sources[0].onended = () => {
        try { gain.disconnect(); } catch {}
        for (const s of sources) { try { s.disconnect(); } catch {} }
      };
    };
  }

  osc(ctx, type, f, detune = 0) {
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; if (detune) o.detune.value = detune;
    return o;
  }

  filt(ctx, type, f, q = 0.7, gainDb = 0) {
    const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; if (gainDb) b.gain.value = gainDb;
    return b;
  }

  shaper(ctx, curve) {
    const w = ctx.createWaveShaper(); w.curve = curve; w.oversample = "4x"; // 4x keeps drive from aliasing into fizz
    return w;
  }

  // A short filtered noise burst (pick, bow or mallet contact) into `dest`; returns the source.
  burst(ctx, start, dest, { f = 2500, q = 1, level = 0.5, decay = 0.02, type = "bandpass" } = {}) {
    const n = ctx.createBufferSource(); n.buffer = this.noiseBuf;
    const bp = this.filt(ctx, type, f, q);
    const g = ctx.createGain(); g.gain.setValueAtTime(level, start); g.gain.exponentialRampToValueAtTime(0.0005, start + decay);
    n.connect(bp).connect(g).connect(dest);
    n.start(start); n.stop(start + decay + 0.05);
    return n;
  }

  // Subtle stereo body: the voice left of centre, a 12 ms copy right of centre.
  widen(ctx, input, dest, amount = 0.55) {
    const l = ctx.createStereoPanner(); l.pan.value = -0.35;
    const d = ctx.createDelay(0.05); d.delayTime.value = 0.012;
    const dg = ctx.createGain(); dg.gain.value = amount;
    const r = ctx.createStereoPanner(); r.pan.value = 0.35;
    input.connect(l).connect(dest);
    input.connect(d).connect(dg).connect(r).connect(dest);
  }

  // Delayed vibrato (cents) on the given detune params; returns the LFO to start/stop with the voice.
  vibrato(ctx, start, params, { rate = 5.4, depth = 12, delay = 0.3, rise = 0.4 } = {}) {
    const lfo = this.osc(ctx, "sine", rate);
    const lg = ctx.createGain(); lg.gain.setValueAtTime(0, start); lg.gain.setValueAtTime(0, start + delay);
    lg.gain.linearRampToValueAtTime(depth, start + delay + rise);
    lfo.connect(lg);
    for (const p of params) lg.connect(p);
    return lfo;
  }

  nearestSample(pitch) {
    let k = 0;
    for (let i = 1; i < SAMPLE_MIDI.length; i++) {
      if (Math.abs(SAMPLE_MIDI[i] - pitch) < Math.abs(SAMPLE_MIDI[k] - pitch)) k = i;
    }
    return k;
  }

  // ---- KEYS ----
  piano(ctx, pitch, start, velocity) {
    const k = this.nearestSample(pitch);
    const src = ctx.createBufferSource();
    src.buffer = this.samples[k];
    src.playbackRate.value = 2 ** ((pitch - SAMPLE_MIDI[k]) / 12);
    const g = this.envelope(ctx, start, 1.3 * (0.45 + 0.55 * velocity), 0.004);
    src.connect(g); src.start(start);
    return this.releaser(ctx, g, [src], 1.0);
  }

  felt(ctx, pitch, start, velocity) {
    const k = this.nearestSample(pitch);
    const src = ctx.createBufferSource();
    src.buffer = this.samples[k];
    src.playbackRate.value = 2 ** ((pitch - SAMPLE_MIDI[k]) / 12);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 1150; lp.Q.value = 0.4;
    const g = this.envelope(ctx, start, 1.55 * (0.45 + 0.55 * velocity), 0.018);
    src.connect(lp).connect(g); src.start(start);
    return this.releaser(ctx, g, [src], 1.35);
  }

  epiano(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.14 * velocity, 0.005);
    g.gain.setTargetAtTime(0.065 * velocity, start + 0.005, 0.9);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = Math.min(3200, f * 6); lp.Q.value = 0.3;
    const trem = ctx.createGain(); trem.gain.value = 0.9;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 4.6;
    const lfoG = ctx.createGain(); lfoG.gain.value = 0.1;
    lfo.connect(lfoG).connect(trem.gain);
    lp.connect(trem).connect(g);
    // Two tines a few cents apart: the slow beating is the warm chorus of a real Rhodes.
    const body = this.osc(ctx, "sine", f, -3), body2 = this.osc(ctx, "sine", f, 4);
    const b2g = ctx.createGain(); b2g.gain.value = 0.45;
    body.connect(lp); body2.connect(b2g).connect(lp);
    // The tine bark: harder hits ring the second harmonic louder and longer.
    const tine = ctx.createOscillator(); tine.type = "sine"; tine.frequency.value = f * 2;
    const tg = ctx.createGain(); tg.gain.setValueAtTime(0.16 + 0.2 * velocity, start); tg.gain.setTargetAtTime(0, start, 0.09 + 0.08 * velocity);
    tine.connect(tg).connect(lp);
    const bell = ctx.createOscillator(); bell.type = "sine"; bell.frequency.value = f * 4;
    const bg = ctx.createGain(); bg.gain.setValueAtTime(f < 1200 ? 0.07 : 0.02, start); bg.gain.setTargetAtTime(0, start, 0.05);
    bell.connect(bg).connect(lp);
    const srcs = [body, body2, tine, bell, lfo];
    for (const o of srcs) o.start(start);
    return this.releaser(ctx, g, srcs, 1.0);
  }

  organ(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.21 * velocity, 0.012);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3400; lp.Q.value = 0.5;
    lp.connect(g);
    const drawbars = [[0.5, 0.45], [1, 0.8], [1.5, 0.32], [2, 0.42], [3, 0.16]];
    const lfo = ctx.createOscillator(); lfo.frequency.value = 5.8;
    const lfoG = ctx.createGain(); lfoG.gain.value = 3.5;
    lfo.connect(lfoG);
    const oscs = [lfo];
    for (const [mult, amp] of drawbars) {
      const o = ctx.createOscillator(); o.type = "sine"; o.frequency.value = f * mult;
      lfoG.connect(o.detune);
      const dg = ctx.createGain(); dg.gain.value = amp * 0.42;
      o.connect(dg).connect(lp);
      oscs.push(o);
    }
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 0.35);
  }

  // ---- SYNTHS ----
  juno(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.095 * velocity, 0.18);
    g.gain.setTargetAtTime(0.075 * velocity, start + 0.18, 0.5);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.8;
    lp.frequency.setValueAtTime(Math.min(2000, f * 3.2), start);
    lp.frequency.linearRampToValueAtTime(Math.min(1150, f * 2.1), start + 1.2);
    lp.connect(g);
    const oscs = [-8, 8].map((cents) => {
      const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = f; o.detune.value = cents;
      o.connect(lp); return o;
    });
    const sub = ctx.createOscillator(); sub.type = "sine"; sub.frequency.value = f / 2;
    const sg = ctx.createGain(); sg.gain.value = 0.55; sub.connect(sg).connect(lp);
    oscs.push(sub);
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 1.8);
  }

  lead(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.12 * velocity, 0.01);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 2.4;
    lp.frequency.setValueAtTime(Math.min(4800, f * 7), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(380, Math.min(2200, f * 2.8)), start + 0.24);
    lp.connect(g);
    const a = ctx.createOscillator(); a.type = "sawtooth"; a.frequency.value = f; a.detune.value = -5;
    const b = ctx.createOscillator(); b.type = "triangle"; b.frequency.value = f; b.detune.value = 5;
    a.connect(lp); b.connect(lp);
    a.start(start); b.start(start);
    return this.releaser(ctx, g, [a, b], 0.55);
  }

  poly(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.11 * velocity, 0.008);
    g.gain.setTargetAtTime(0.065 * velocity, start + 0.02, 0.45);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 1.6;
    lp.frequency.setValueAtTime(Math.min(5400, f * 8), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(420, Math.min(1800, f * 2.4)), start + 0.3);
    lp.connect(g);
    const oscs = [-10, 0, 10].map((c) => {
      const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = f; o.detune.value = c;
      o.connect(lp); return o;
    });
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 0.9);
  }

  fmbell(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.15 * velocity, 0.003);
    g.gain.setTargetAtTime(0.02 * velocity, start + 0.01, 0.55);
    const carrier = ctx.createOscillator(); carrier.type = "sine"; carrier.frequency.value = f;
    const mod = ctx.createOscillator(); mod.type = "sine"; mod.frequency.value = f * 3;
    const modGain = ctx.createGain();
    modGain.gain.setValueAtTime(f * 2.4 * velocity, start);
    modGain.gain.exponentialRampToValueAtTime(Math.max(1, f * 0.08), start + 0.45);
    mod.connect(modGain).connect(carrier.frequency);
    const shimmer = ctx.createOscillator(); shimmer.type = "sine"; shimmer.frequency.value = f * 2;
    const sg = ctx.createGain(); sg.gain.setValueAtTime(0.16, start); sg.gain.setTargetAtTime(0, start, 0.25);
    carrier.connect(g); shimmer.connect(sg).connect(g);
    for (const o of [carrier, mod, shimmer]) o.start(start);
    return this.releaser(ctx, g, [carrier, mod, shimmer], 1.45);
  }

  chiptune(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.105 * velocity, 0.003);
    g.gain.setTargetAtTime(0.065 * velocity, start + 0.006, 0.22);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2600; lp.Q.value = 0.6;
    lp.connect(g);
    const sq = ctx.createOscillator(); sq.type = "square"; sq.frequency.value = f;
    const sub = ctx.createOscillator(); sub.type = "triangle"; sub.frequency.value = f / 2;
    const sg = ctx.createGain(); sg.gain.value = 0.35;
    sq.connect(lp); sub.connect(sg).connect(lp);
    sq.start(start); sub.start(start);
    return this.releaser(ctx, g, [sq, sub], 0.28);
  }

  // ---- PLUCKED (guitars: pluck, eguitar; world: harp, kalimba) ----
  pluck(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.22 * velocity, 0.002);
    g.gain.setTargetAtTime(0, start + 0.002, 0.30 + 65 / (f + 120));
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.6;
    lp.frequency.setValueAtTime(Math.min(5000, f * 8), start);
    lp.frequency.setTargetAtTime(Math.min(900, f * 1.5), start, 0.12);
    lp.connect(g);
    const a = ctx.createOscillator(); a.type = "triangle"; a.frequency.value = f;
    const b = ctx.createOscillator(); b.type = "sine"; b.frequency.value = f * 2;
    const bg = ctx.createGain(); bg.gain.value = 0.25; b.connect(bg).connect(lp);
    // A second course a few cents sharp: the shimmer of two strings and a wooden body.
    const c = this.osc(ctx, "triangle", f, 6);
    const cg = ctx.createGain(); cg.gain.value = 0.35; c.connect(cg).connect(lp);
    a.connect(lp);
    const pick = this.burst(ctx, start, g, { f: Math.min(4200, f * 6), q: 0.9, level: 0.12 * velocity, decay: 0.01 });
    a.start(start); b.start(start); c.start(start);
    return this.releaser(ctx, g, [a, b, c, pick], 0.55);
  }

  eguitar(ctx, pitch, start, velocity) {
    // Singing chorus clean electric guitar (post-punk / dream-pop lead): warm pickup body, gentle chorus LFO,
    // delayed finger vibrato on held notes, long natural sustain and a subtle slapback echo so melodies flow.
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.135 * velocity, 0.008);
    g.gain.setTargetAtTime(0.082 * velocity, start + 0.03, 0.85);
    const cab = this.filt(ctx, "lowpass", Math.min(3400, Math.max(1400, f * 5.2)), 0.7);
    const hp = this.filt(ctx, "highpass", 105, 0.6);
    const warm = this.filt(ctx, "peaking", 850, 0.8, 2.2);
    const clip = this.shaper(ctx, this.softClipCurve);
    const pre = ctx.createGain(); pre.gain.value = 1.25;
    // Short subtle stereo-style echo tap for singing legato continuity (works in OfflineAudioContext too).
    const tap = ctx.createDelay(0.5); tap.delayTime.value = 0.24;
    const tapLp = this.filt(ctx, "lowpass", 1800, 0.5);
    const tapG = ctx.createGain(); tapG.gain.value = 0.22;
    pre.connect(clip).connect(hp).connect(warm).connect(cab);
    cab.connect(g);
    cab.connect(tap).connect(tapLp).connect(tapG).connect(g);

    const chorusLfo = this.osc(ctx, "sine", 0.75);
    const chA = ctx.createGain(); chA.gain.value = 9;
    const chB = ctx.createGain(); chB.gain.value = -9;
    chorusLfo.connect(chA); chorusLfo.connect(chB);

    // Expressive finger vibrato blooms gently on sustained notes (>0.28s).
    const vib = this.osc(ctx, "sine", 5.1);
    const vibG = ctx.createGain();
    vibG.gain.setValueAtTime(0, start);
    vibG.gain.linearRampToValueAtTime(0, start + 0.22);
    vibG.gain.linearRampToValueAtTime(11, start + 0.65);
    vib.connect(vibG);

    const a = this.osc(ctx, "triangle", f, -4);
    const b = this.osc(ctx, "sawtooth", f, 4);
    const c = this.osc(ctx, "sine", f * 2, 0);
    const bg = ctx.createGain(); bg.gain.value = 0.36;
    const cg = ctx.createGain(); cg.gain.setValueAtTime(0.22, start); cg.gain.setTargetAtTime(0.06, start + 0.02, 0.25);
    chA.connect(a.detune); chB.connect(b.detune);
    vibG.connect(a.detune); vibG.connect(b.detune); vibG.connect(c.detune);
    a.connect(pre); b.connect(bg).connect(pre); c.connect(cg).connect(pre);
    const srcs = [a, b, c, chorusLfo, vib];
    for (const o of srcs) o.start(start);
    return this.releaser(ctx, g, srcs, 1.45);
  }

  // Synth fallbacks for the 3 new guitars (when no SoundFont is loaded, they still sound rich & singing).
  postpunk_guitar(ctx, pitch, start, velocity) { return this.eguitar(ctx, pitch, start, velocity); }
  jazz_guitar(ctx, pitch, start, velocity) { return this.eguitar(ctx, pitch, start, velocity * 0.95); }
  steel_guitar(ctx, pitch, start, velocity) { return this.pluck(ctx, pitch, start, velocity); }

  harp(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.19 * velocity, 0.003);
    g.gain.setTargetAtTime(0, start + 0.004, 0.62);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass";
    lp.frequency.setValueAtTime(Math.min(6200, f * 9), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(500, f * 2), start + 0.4);
    lp.connect(g);
    const a = ctx.createOscillator(); a.type = "sine"; a.frequency.value = f;
    const b = ctx.createOscillator(); b.type = "triangle"; b.frequency.value = f * 2;
    const bg = ctx.createGain(); bg.gain.setValueAtTime(0.32, start); bg.gain.setTargetAtTime(0, start, 0.16);
    a.connect(lp); b.connect(bg).connect(lp);
    a.start(start); b.start(start);
    return this.releaser(ctx, g, [a, b], 1.5);
  }

  kalimba(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.21 * velocity, 0.002);
    g.gain.setTargetAtTime(0, start + 0.003, 0.26);
    const body = ctx.createOscillator(); body.type = "sine"; body.frequency.value = f;
    const overtone = ctx.createOscillator(); overtone.type = "sine"; overtone.frequency.value = f * 2.95;
    const og = ctx.createGain(); og.gain.setValueAtTime(0.24, start); og.gain.setTargetAtTime(0, start, 0.032);
    body.connect(g); overtone.connect(og).connect(g);
    const knock = ctx.createBufferSource(); knock.buffer = this.noiseBuf;
    const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = Math.min(2800, f * 3.5); bp.Q.value = 3;
    const kg = ctx.createGain(); kg.gain.setValueAtTime(0.18 * velocity, start); kg.gain.exponentialRampToValueAtTime(0.001, start + 0.018);
    knock.connect(bp).connect(kg).connect(g);
    body.start(start); overtone.start(start); knock.start(start);
    return this.releaser(ctx, g, [body, overtone, knock], 0.45);
  }

  // ---- BASS ----
  sub808(ctx, pitch, start, velocity) {
    // Keep 808 firmly in sub range if played on upper octaves while tracking pitch.
    const f = freq(pitch > 64 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.30 * velocity, 0.004);
    g.gain.setTargetAtTime(0.16 * velocity, start + 0.02, 0.38);
    const shaper = ctx.createWaveShaper(); shaper.curve = this.softClipCurve;
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 420; lp.Q.value = 0.7;
    shaper.connect(lp).connect(g);
    const o = ctx.createOscillator(); o.type = "sine";
    o.frequency.setValueAtTime(f * 2.1, start);
    o.frequency.exponentialRampToValueAtTime(f, start + 0.042);
    o.connect(shaper); o.start(start);
    return this.releaser(ctx, g, [o], 0.9);
  }

  synthbass(ctx, pitch, start, velocity) {
    const f = freq(pitch > 64 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.19 * velocity, 0.004);
    g.gain.setTargetAtTime(0.11 * velocity, start + 0.01, 0.32);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 3.2;
    lp.frequency.setValueAtTime(Math.min(2200, f * 9), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(180, f * 2.1), start + 0.16);
    lp.connect(g);
    const saw = ctx.createOscillator(); saw.type = "sawtooth"; saw.frequency.value = f;
    const saw2 = this.osc(ctx, "sawtooth", f, 7);
    const s2g = ctx.createGain(); s2g.gain.value = 0.45;
    const sub = ctx.createOscillator(); sub.type = "sine"; sub.frequency.value = f;
    const sg = ctx.createGain(); sg.gain.value = 0.7;
    saw.connect(lp); saw2.connect(s2g).connect(lp); sub.connect(sg).connect(lp);
    // Punch: a short click on the attack so the note speaks through a dense mix.
    const click = this.burst(ctx, start, g, { f: 1400, q: 0.8, level: 0.2 * velocity, decay: 0.008 });
    saw.start(start); saw2.start(start); sub.start(start);
    return this.releaser(ctx, g, [saw, saw2, sub, click], 0.45);
  }

  funkbass(ctx, pitch, start, velocity) {
    const f = freq(pitch > 64 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.22 * velocity, 0.002);
    g.gain.setTargetAtTime(0.05 * velocity, start + 0.01, 0.16);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 4.2;
    lp.frequency.setValueAtTime(Math.min(3400, f * 12), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(220, f * 1.9), start + 0.11);
    lp.connect(g);
    const a = ctx.createOscillator(); a.type = "sawtooth"; a.frequency.value = f;
    const b = ctx.createOscillator(); b.type = "square"; b.frequency.value = f * 2;
    const bg = ctx.createGain(); bg.gain.setValueAtTime(0.22, start); bg.gain.setTargetAtTime(0, start, 0.045);
    a.connect(lp); b.connect(bg).connect(lp);
    a.start(start); b.start(start);
    return this.releaser(ctx, g, [a, b], 0.32);
  }

  // ---- ORCHESTRAL ----
  strings(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.085 * velocity, 0.24);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = Math.min(2600, f * 4.2); lp.Q.value = 0.5;
    lp.connect(g);
    const oscs = [-9, 0, 9].map((c) => {
      const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = f; o.detune.value = c;
      o.connect(lp); return o;
    });
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 1.5);
  }

  flute(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.145 * velocity, 0.075);
    const body = ctx.createOscillator(); body.type = "sine"; body.frequency.value = f;
    const over = ctx.createOscillator(); over.type = "sine"; over.frequency.value = f * 2;
    const og = ctx.createGain(); og.gain.value = 0.12;
    const vib = ctx.createOscillator(); vib.frequency.value = 5.2;
    const vibG = ctx.createGain(); vibG.gain.setValueAtTime(0, start); vibG.gain.linearRampToValueAtTime(7, start + 0.35);
    vib.connect(vibG).connect(body.detune);
    body.connect(g); over.connect(og).connect(g);
    const breath = ctx.createBufferSource(); breath.buffer = this.noiseBuf; breath.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = Math.min(4000, f * 2.2); bp.Q.value = 2.5;
    const bg = ctx.createGain(); bg.gain.setValueAtTime(0.055 * velocity, start); bg.gain.setTargetAtTime(0.012 * velocity, start + 0.04, 0.12);
    breath.connect(bp).connect(bg).connect(g);
    for (const o of [body, over, vib, breath]) o.start(start);
    return this.releaser(ctx, g, [body, over, vib, breath], 0.5);
  }

  brass(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.105 * velocity, 0.065);
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 1.4;
    lp.frequency.setValueAtTime(Math.max(320, f * 1.4), start);
    lp.frequency.exponentialRampToValueAtTime(Math.min(3400, f * 5.2), start + 0.14);
    lp.frequency.setTargetAtTime(Math.min(2000, f * 3.0), start + 0.16, 0.3);
    lp.connect(g);
    const a = ctx.createOscillator(); a.type = "sawtooth"; a.frequency.value = f; a.detune.value = -4;
    const b = ctx.createOscillator(); b.type = "sawtooth"; b.frequency.value = f; b.detune.value = 4;
    a.connect(lp); b.connect(lp);
    a.start(start); b.start(start);
    return this.releaser(ctx, g, [a, b], 0.65);
  }

  // ---- KEYS (new) ----
  wurlitzer(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.135 * velocity, 0.004);
    g.gain.setTargetAtTime(0.05 * velocity, start + 0.006, 0.7);
    const trem = ctx.createGain(); trem.gain.value = 0.86;
    const lfo = this.osc(ctx, "sine", 5.6);
    const lfoG = ctx.createGain(); lfoG.gain.value = 0.14;
    lfo.connect(lfoG).connect(trem.gain);
    const lp = this.filt(ctx, "lowpass", Math.min(2800, f * 5), 0.5);
    lp.connect(trem).connect(g);
    // The reed bark: harder hits push the reed into the pickup's soft clip, so the tone opens with velocity.
    const drive = ctx.createGain(); drive.gain.value = 0.8 + 2.2 * velocity;
    const clip = this.shaper(ctx, this.softClipCurve);
    const post = ctx.createGain(); post.gain.value = 0.55;
    drive.connect(clip).connect(post).connect(lp);
    const reed = this.osc(ctx, "triangle", f);
    const rg = ctx.createGain(); rg.gain.setValueAtTime(0.9, start); rg.gain.setTargetAtTime(0.35, start, 0.35);
    reed.connect(rg).connect(drive);
    const body = this.osc(ctx, "sine", f); body.connect(lp);
    const bark = this.osc(ctx, "sine", f * 3);
    const bg = ctx.createGain(); bg.gain.setValueAtTime(0.22 * velocity, start); bg.gain.setTargetAtTime(0, start, 0.07);
    bark.connect(bg).connect(drive);
    for (const o of [reed, body, bark, lfo]) o.start(start);
    return this.releaser(ctx, g, [reed, body, bark, lfo], 0.8);
  }

  rock_organ(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.15 * velocity, 0.008);
    // Rotary horn: amplitude wobble plus a little Doppler, at the fast Leslie speed.
    const rot = ctx.createGain(); rot.gain.value = 0.85;
    const lfo = this.osc(ctx, "sine", 6.6);
    const lfoAmp = ctx.createGain(); lfoAmp.gain.value = 0.15; lfo.connect(lfoAmp).connect(rot.gain);
    const lfoPitch = ctx.createGain(); lfoPitch.gain.value = 6; lfo.connect(lfoPitch);
    const cab = this.filt(ctx, "lowpass", 3600, 0.6);
    const hp = this.filt(ctx, "highpass", 90, 0.6);
    cab.connect(hp).connect(rot).connect(g);
    const pre = ctx.createGain(); pre.gain.value = 1.6;
    pre.connect(this.shaper(ctx, this.organDriveCurve)).connect(cab);
    const oscs = [lfo];
    for (const [mult, amp] of [[0.5, 0.5], [1, 0.8], [1.5, 0.45], [2, 0.5], [3, 0.3], [4, 0.2]]) {
      const o = this.osc(ctx, "sine", f * mult);
      lfoPitch.connect(o.detune);
      const dg = ctx.createGain(); dg.gain.value = amp * 0.32;
      o.connect(dg).connect(pre); oscs.push(o);
    }
    // Percussion on the 3rd harmonic: the B3 click that makes rock comping bite.
    const perc = this.osc(ctx, "sine", f * 3);
    const pg = ctx.createGain(); pg.gain.setValueAtTime(0.3 * velocity, start); pg.gain.setTargetAtTime(0, start, 0.09);
    perc.connect(pg).connect(pre); oscs.push(perc);
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 0.3);
  }

  // ---- GUITARS (new) ----
  // Shared amp path: pickup lowpass -> string decay -> drive -> tube curve -> cabinet -> stereo body -> envelope.
  guitarAmp(ctx, start, velocity, { f, curve, drive, tight, cab, level, sustain, decay, pick, chug = 0 }) {
    const g = this.envelope(ctx, start, level * velocity, 0.003);
    g.gain.setTargetAtTime(sustain * velocity, start + 0.04, decay);
    const cabIn = this.filt(ctx, "highpass", cab.hp, 0.7);
    let node = cabIn;
    for (const [fr, q, gain] of cab.peaks) { const p = this.filt(ctx, "peaking", fr, q, gain); node.connect(p); node = p; }
    const lp1 = this.filt(ctx, "lowpass", cab.lp, 0.75), lp2 = this.filt(ctx, "lowpass", cab.lp * 1.45, 0.5);
    node.connect(lp1).connect(lp2);
    this.widen(ctx, lp2, g);
    const sh = this.shaper(ctx, curve);
    sh.connect(cabIn);
    const pre = ctx.createGain(); pre.gain.value = drive;
    const tightHp = this.filt(ctx, "highpass", tight, 0.6); // cut lows before the drive so chords stay defined
    tightHp.connect(pre).connect(sh);
    const string = ctx.createGain();
    string.gain.setValueAtTime(1, start);
    if (chug) string.gain.setTargetAtTime(chug, start + 0.012, 0.09); // palm mute: the string chokes quickly
    string.gain.setTargetAtTime(0.25, start + 0.02, 1.4);
    const pickup = this.filt(ctx, "lowpass", Math.min(3200, f * 7), 0.7);
    pickup.connect(string).connect(tightHp);
    const noise = this.burst(ctx, start, tightHp, { f: pick.f, q: 0.9, level: pick.level * velocity, decay: pick.decay });
    return { g, input: pickup, noise };
  }

  rock_guitar(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const amp = this.guitarAmp(ctx, start, velocity, {
      f, curve: this.tubeCurve, drive: 2.8, tight: 95, level: 0.145, sustain: 0.105, decay: 1.15,
      cab: { hp: 110, lp: 3300, peaks: [[380, 1, -1.2], [1450, 0.9, 2.5]] }, pick: { f: 1900, level: 0.18, decay: 0.016 },
    });
    const vib = this.osc(ctx, "sine", 5.2);
    const vibG = ctx.createGain();
    vibG.gain.setValueAtTime(0, start);
    vibG.gain.linearRampToValueAtTime(0, start + 0.25);
    vibG.gain.linearRampToValueAtTime(10, start + 0.65);
    vib.connect(vibG);
    const a = this.osc(ctx, "sawtooth", f, -4), b = this.osc(ctx, "triangle", f, 4);
    const bg = ctx.createGain(); bg.gain.value = 0.6;
    vibG.connect(a.detune); vibG.connect(b.detune);
    a.connect(amp.input); b.connect(bg).connect(amp.input);
    a.start(start); b.start(start); vib.start(start);
    return this.releaser(ctx, amp.g, [a, b, vib], 0.85);
  }

  metal_guitar(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const amp = this.guitarAmp(ctx, start, velocity, {
      f, curve: this.highGainCurve, drive: 4.5, tight: 180, level: 0.15, sustain: 0.1, decay: 0.7, chug: 0.55,
      cab: { hp: 90, lp: 4200, peaks: [[120, 0.8, 2.5], [750, 0.9, -6], [2800, 1.1, 3]] }, pick: { f: 3200, level: 0.7, decay: 0.018 },
    });
    const a = this.osc(ctx, "sawtooth", f, -9), b = this.osc(ctx, "sawtooth", f, 9);
    a.connect(amp.input); b.connect(amp.input);
    a.start(start); b.start(start);
    return this.releaser(ctx, amp.g, [a, b], 0.3);
  }

  synth_guitar(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const amp = this.guitarAmp(ctx, start, velocity, {
      f, curve: this.tubeCurve, drive: 3.6, tight: 120, level: 0.125, sustain: 0.08, decay: 0.9,
      cab: { hp: 110, lp: 3800, peaks: [[1600, 0.9, 2.5]] }, pick: { f: 2600, level: 0.5, decay: 0.02 },
    });
    const a = this.osc(ctx, "sawtooth", f, -5), b = this.osc(ctx, "square", f, 5);
    const bg = ctx.createGain(); bg.gain.value = 0.4;
    a.connect(amp.input); b.connect(bg).connect(amp.input);
    // The electronic edge: two clean detuned saws an octave up through a sweeping resonant filter, beside the amp.
    const edge = this.filt(ctx, "lowpass", 1, 3.2);
    edge.frequency.setValueAtTime(Math.min(6000, f * 16), start);
    edge.frequency.exponentialRampToValueAtTime(Math.max(900, Math.min(2600, f * 5)), start + 0.35);
    const eg = ctx.createGain(); eg.gain.value = 0.32;
    edge.connect(eg).connect(amp.g);
    const s1 = this.osc(ctx, "sawtooth", f * 2, -14), s2 = this.osc(ctx, "sawtooth", f * 2, 14);
    const sg = ctx.createGain(); sg.gain.value = 0.5 * 0.12;
    s1.connect(sg); s2.connect(sg); sg.connect(edge);
    for (const o of [a, b, s1, s2]) o.start(start);
    return this.releaser(ctx, amp.g, [a, b, s1, s2], 0.45);
  }

  // ---- SYNTHS (new) ----
  supersaw(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.16 * velocity, 0.012);
    g.gain.setTargetAtTime(0.13 * velocity, start + 0.03, 0.6);
    const lp = this.filt(ctx, "lowpass", 1, 1.1);
    lp.frequency.setValueAtTime(Math.min(7000, f * 9), start);
    lp.frequency.setTargetAtTime(Math.min(3800, f * 4.5), start + 0.02, 0.4);
    const hp = this.filt(ctx, "highpass", 120, 0.6);
    lp.connect(hp).connect(g);
    const voices = [[-24, -0.6], [-11, -0.3], [0, 0], [11, 0.3], [24, 0.6]].map(([cents, pan]) => {
      const o = this.osc(ctx, "sawtooth", f, cents);
      const vg = ctx.createGain(); vg.gain.value = 0.55;
      const p = ctx.createStereoPanner(); p.pan.value = pan;
      o.connect(vg).connect(p).connect(lp);
      return o;
    });
    for (const o of voices) o.start(start);
    return this.releaser(ctx, g, voices, 0.75);
  }

  synthbrass(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.125 * velocity, 0.07);
    g.gain.setTargetAtTime(0.1 * velocity, start + 0.1, 0.5);
    // The swell: the filter opens over ~150 ms, then settles, like a CS-80 brass patch.
    const lp = this.filt(ctx, "lowpass", 1, 1.6);
    lp.frequency.setValueAtTime(Math.max(300, f * 1.3), start);
    lp.frequency.exponentialRampToValueAtTime(Math.min(4200, f * 6), start + 0.15);
    lp.frequency.setTargetAtTime(Math.min(2400, f * 3.4), start + 0.16, 0.35);
    lp.connect(g);
    const oscs = [[-7, -0.25], [7, 0.25], [-16, 0]].map(([c, pan]) => {
      const o = this.osc(ctx, "sawtooth", f, c);
      const p = ctx.createStereoPanner(); p.pan.value = pan;
      const og = ctx.createGain(); og.gain.value = 1;
      o.connect(og).connect(p).connect(lp); return o;
    });
    const lfo = this.vibrato(ctx, start, oscs.map((o) => o.detune), { rate: 5.2, depth: 6, delay: 0.35, rise: 0.5 });
    oscs.push(lfo);
    for (const o of oscs) o.start(start);
    return this.releaser(ctx, g, oscs, 0.7);
  }

  // 3xOsc Synth with its default preset (noteOn passes a layer's own patch from opts.synth).
  synth_plugin(ctx, pitch, start, velocity) {
    return playSynthPluginNote(ctx, this.output || this.bus, pitch, start, null, velocity, null);
  }

  acid303(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.12 * velocity, 0.003);
    g.gain.setTargetAtTime(0.08 * velocity, start + 0.02, 0.3);
    const tame = this.filt(ctx, "lowpass", 3400, 0.5);
    tame.connect(g);
    const drive = ctx.createGain(); drive.gain.value = 1.4;
    drive.connect(this.shaper(ctx, this.gritCurve)).connect(tame);
    // The squelch: a high-resonance lowpass slammed open and closed by its envelope; velocity sets the accent.
    const lp = this.filt(ctx, "lowpass", 1, 9);
    lp.frequency.setValueAtTime(Math.min(4200, f * (8 + 10 * velocity)), start);
    lp.frequency.exponentialRampToValueAtTime(Math.max(180, f * 1.6), start + 0.22);
    lp.connect(drive);
    const saw = this.osc(ctx, "sawtooth", f);
    const sg = ctx.createGain(); sg.gain.value = 0.5;
    saw.connect(sg).connect(lp);
    saw.start(start);
    return this.releaser(ctx, g, [saw], 0.25);
  }

  hyperlead(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.12 * velocity, 0.004);
    g.gain.setTargetAtTime(0.075 * velocity, start + 0.02, 0.5);
    const lp = this.filt(ctx, "lowpass", Math.min(6500, f * 9), 0.6);
    lp.connect(g);
    const carrier = this.osc(ctx, "sine", f), mod = this.osc(ctx, "sine", f * 2);
    const idx = ctx.createGain();
    idx.gain.setValueAtTime(f * 2.6, start);
    idx.gain.setTargetAtTime(f * 0.9, start, 0.18);
    mod.connect(idx).connect(carrier.frequency);
    const top = this.osc(ctx, "square", f * 2);
    const tg = ctx.createGain(); tg.gain.value = 0.12;
    top.connect(tg).connect(lp);
    carrier.connect(lp);
    // Pitch snap: every oscillator drops from 5 semitones up in 45 ms.
    for (const o of [carrier, mod, top]) { o.detune.setValueAtTime(500, start); o.detune.exponentialRampToValueAtTime(1, start + 0.045); }
    const lfo = this.vibrato(ctx, start, [carrier.detune, top.detune], { rate: 6, depth: 10, delay: 0.25, rise: 0.3 });
    for (const o of [carrier, mod, top, lfo]) o.start(start);
    return this.releaser(ctx, g, [carrier, mod, top, lfo], 0.5);
  }

  // ---- BASS (new) ----
  dist808(ctx, pitch, start, velocity) {
    const f = freq(pitch > 64 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.2 * velocity, 0.004);
    g.gain.setTargetAtTime(0.12 * velocity, start + 0.03, 0.45);
    const lp = this.filt(ctx, "lowpass", 1100, 0.6), hp = this.filt(ctx, "highpass", 28, 0.7);
    lp.connect(hp).connect(g);
    const pre = ctx.createGain(); pre.gain.value = 2.6;
    pre.connect(this.shaper(ctx, this.gritCurve)).connect(lp);
    const o = this.osc(ctx, "sine", f);
    o.frequency.setValueAtTime(f * 2.3, start);
    o.frequency.exponentialRampToValueAtTime(f, start + 0.05);
    o.connect(pre); o.start(start);
    return this.releaser(ctx, g, [o], 0.9);
  }

  reese(ctx, pitch, start, velocity) {
    const f = freq(pitch > 60 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.3 * velocity, 0.01);
    g.gain.setTargetAtTime(0.24 * velocity, start + 0.03, 0.6);
    const lp = this.filt(ctx, "lowpass", Math.min(700, f * 9), 1.4);
    // Slow filter movement keeps the detuned pair breathing.
    const lfo = this.osc(ctx, "sine", 0.35);
    const lg = ctx.createGain(); lg.gain.value = Math.min(260, f * 3);
    lfo.connect(lg).connect(lp.frequency);
    const clip = this.shaper(ctx, this.softClipCurve);
    lp.connect(clip).connect(g);
    const a = this.osc(ctx, "sawtooth", f, -17), b = this.osc(ctx, "sawtooth", f, 17);
    const sub = this.osc(ctx, "sine", f);
    const sawG = ctx.createGain(); sawG.gain.value = 0.42;
    const subG = ctx.createGain(); subG.gain.value = 0.55;
    a.connect(sawG); b.connect(sawG); sawG.connect(lp);
    sub.connect(subG).connect(g);
    for (const o of [a, b, sub, lfo]) o.start(start);
    return this.releaser(ctx, g, [a, b, sub, lfo], 0.45);
  }

  rockbass(ctx, pitch, start, velocity) {
    const f = freq(pitch > 64 ? pitch - 12 : pitch);
    const g = this.envelope(ctx, start, 0.2 * velocity, 0.003);
    g.gain.setTargetAtTime(0.11 * velocity, start + 0.02, 0.5);
    const hp = this.filt(ctx, "highpass", 38, 0.7), tone = this.filt(ctx, "lowpass", 2600, 0.6);
    hp.connect(tone).connect(g);
    const pre = ctx.createGain(); pre.gain.value = 1.5;
    pre.connect(this.shaper(ctx, this.gritCurve)).connect(hp);
    const lp = this.filt(ctx, "lowpass", 1, 1.2);
    lp.frequency.setValueAtTime(Math.min(2400, f * 12), start);
    lp.frequency.setTargetAtTime(Math.max(260, f * 3.2), start, 0.12);
    lp.connect(pre);
    const saw = this.osc(ctx, "sawtooth", f), sq = this.osc(ctx, "square", f);
    const sqG = ctx.createGain(); sqG.gain.value = 0.3;
    saw.connect(lp); sq.connect(sqG).connect(lp);
    const pick = this.burst(ctx, start, pre, { f: 1800, q: 1, level: 0.35 * velocity, decay: 0.015 });
    saw.start(start); sq.start(start);
    return this.releaser(ctx, g, [saw, sq, pick], 0.35);
  }

  // ---- ORCHESTRAL & VOICES (new) ----
  // Bowed string: saw -> body resonances -> envelope, with bow-hair noise at the attack and a late vibrato.
  bowed(ctx, pitch, start, velocity, { level, attack, lp, peaks, vib, tail, bite }) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, level * velocity, attack);
    let node = this.filt(ctx, "lowpass", Math.min(lp, f * 7), 0.6);
    const first = node;
    for (const [fr, q, gain] of peaks) { const p = this.filt(ctx, "peaking", fr, q, gain); node.connect(p); node = p; }
    node.connect(g);
    const a = this.osc(ctx, "sawtooth", f, -3), b = this.osc(ctx, "sawtooth", f, 4);
    const og = ctx.createGain(); og.gain.value = 0.5;
    a.connect(og); b.connect(og); og.connect(first);
    const lfo = this.vibrato(ctx, start, [a.detune, b.detune], vib);
    const n = this.burst(ctx, start, first, { f: bite, q: 1.2, level: 0.12 * velocity, decay: attack + 0.05 });
    for (const o of [a, b, lfo]) o.start(start);
    return this.releaser(ctx, g, [a, b, lfo, n], tail);
  }

  violin(ctx, pitch, start, velocity) {
    return this.bowed(ctx, pitch, start, velocity, {
      level: 0.175, attack: 0.08, lp: 6000, tail: 0.8, bite: 3200,
      peaks: [[450, 1.4, 3], [2600, 1, 4], [4800, 1, -3]], vib: { rate: 5.6, depth: 14, delay: 0.28, rise: 0.45 },
    });
  }

  cello(ctx, pitch, start, velocity) {
    return this.bowed(ctx, pitch, start, velocity, {
      level: 0.165, attack: 0.12, lp: 3800, tail: 1.0, bite: 1800,
      peaks: [[200, 1.2, 3.5], [1100, 1, 2], [3000, 1, -4]], vib: { rate: 5, depth: 11, delay: 0.32, rise: 0.5 },
    });
  }

  sax(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.12 * velocity, 0.035);
    g.gain.setTargetAtTime(0.1 * velocity, start + 0.06, 0.4);
    const f1 = this.filt(ctx, "peaking", 1250, 1.3, 4), f2 = this.filt(ctx, "peaking", 2700, 1.5, 3);
    const top = this.filt(ctx, "lowpass", 4200, 0.6);
    f1.connect(f2).connect(top).connect(g);
    const reed = ctx.createGain(); reed.gain.value = 1.3; // gentle growl from the reed's soft clip
    reed.connect(this.shaper(ctx, this.softClipCurve)).connect(f1);
    const lp = this.filt(ctx, "lowpass", 1, 0.9);
    lp.frequency.setValueAtTime(Math.min(3600, f * (4 + 3 * velocity)), start);
    lp.frequency.setTargetAtTime(Math.min(2600, f * 3.5), start + 0.05, 0.3);
    lp.connect(reed);
    const sq = this.osc(ctx, "square", f), saw = this.osc(ctx, "sawtooth", f);
    const sqG = ctx.createGain(); sqG.gain.value = 0.35; const sawG = ctx.createGain(); sawG.gain.value = 0.3;
    sq.connect(sqG).connect(lp); saw.connect(sawG).connect(lp);
    const breath = ctx.createBufferSource(); breath.buffer = this.noiseBuf; breath.loop = true;
    const bp = this.filt(ctx, "bandpass", Math.min(4000, f * 3), 1.8);
    const bg = ctx.createGain(); bg.gain.setValueAtTime(0.06 * velocity, start); bg.gain.setTargetAtTime(0.015 * velocity, start + 0.05, 0.15);
    breath.connect(bp).connect(bg).connect(g);
    const lfo = this.vibrato(ctx, start, [sq.detune, saw.detune], { rate: 5.1, depth: 13, delay: 0.3, rise: 0.4 });
    for (const o of [sq, saw, breath, lfo]) o.start(start);
    return this.releaser(ctx, g, [sq, saw, breath, lfo], 0.5);
  }

  choir(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.35 * velocity, 0.28);
    const out = this.filt(ctx, "lowpass", 5000, 0.5);
    out.connect(g);
    const src = ctx.createGain(); src.gain.value = 1;
    const voices = [-9, 0, 8].map((c) => { const o = this.osc(ctx, "sawtooth", f, c); o.connect(src); return o; });
    // Two vowel banks (Ah and Ooh) of resonant bandpass formants, slowly crossfaded so the pad breathes.
    const vowel = (formants, gainNode) => {
      for (const [fr, q, amp] of formants) {
        const bp = this.filt(ctx, "bandpass", fr, q);
        const a = ctx.createGain(); a.gain.value = amp;
        src.connect(bp).connect(a).connect(gainNode);
      }
      gainNode.connect(out);
    };
    const ah = ctx.createGain(), ooh = ctx.createGain();
    vowel([[800, 7, 1.0], [1150, 8, 0.55], [2900, 10, 0.22]], ah);
    vowel([[350, 6, 1.0], [700, 7, 0.4], [2700, 10, 0.12]], ooh);
    const morph = this.osc(ctx, "sine", 0.22);
    const mg = ctx.createGain(); mg.gain.value = 0.3;
    ah.gain.value = 0.6; ooh.gain.value = 0.6;
    const inv = ctx.createGain(); inv.gain.value = -0.3;
    morph.connect(mg).connect(ah.gain); morph.connect(inv).connect(ooh.gain);
    const breath = ctx.createBufferSource(); breath.buffer = this.noiseBuf; breath.loop = true;
    const bb = this.filt(ctx, "bandpass", 2400, 0.8);
    const bg = ctx.createGain(); bg.gain.value = 0.008;
    breath.connect(bb).connect(bg).connect(out);
    const lfo = this.vibrato(ctx, start, voices.map((o) => o.detune), { rate: 4.8, depth: 9, delay: 0.2, rise: 0.6 });
    const all = [...voices, morph, breath, lfo];
    for (const o of all) o.start(start);
    return this.releaser(ctx, g, all, 1.6);
  }

  // ---- WORLD (new) ----
  koto(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.2 * velocity, 0.002);
    g.gain.setTargetAtTime(0, start + 0.003, 0.35 + 50 / (f + 100));
    const body = this.filt(ctx, "peaking", 900, 1.2, 3);
    const lp = this.filt(ctx, "lowpass", 1, 0.8);
    lp.frequency.setValueAtTime(Math.min(6500, f * 10), start);
    lp.frequency.setTargetAtTime(Math.min(1600, f * 2.5), start, 0.09);
    lp.connect(body).connect(g);
    const a = this.osc(ctx, "sawtooth", f), b = this.osc(ctx, "triangle", f);
    const ag = ctx.createGain(); ag.gain.value = 0.35;
    a.connect(ag).connect(lp); b.connect(lp);
    // A silk string pulled sharp by the pluck settles back to pitch.
    for (const o of [a, b]) { o.detune.setValueAtTime(28, start); o.detune.setTargetAtTime(0, start + 0.01, 0.05); }
    const knock = this.burst(ctx, start, g, { f: 1300, q: 1.5, level: 0.4 * velocity, decay: 0.02 });
    a.start(start); b.start(start);
    return this.releaser(ctx, g, [a, b, knock], 0.6);
  }

  marimba(ctx, pitch, start, velocity) {
    const f = freq(pitch);
    const g = this.envelope(ctx, start, 0.22 * velocity, 0.002);
    g.gain.setTargetAtTime(0, start + 0.003, 0.18 + 45 / (f + 80));
    const fund = this.osc(ctx, "sine", f);
    fund.connect(g);
    // Marimba bars are tuned so the first overtone sits two octaves up; it rings briefly at the attack.
    const ov = this.osc(ctx, "sine", f * 4);
    const og = ctx.createGain(); og.gain.setValueAtTime(f * 4 < 9000 ? 0.32 : 0, start); og.gain.setTargetAtTime(0, start, 0.03);
    ov.connect(og).connect(g);
    const mallet = this.burst(ctx, start, g, { f: Math.min(2400, f * 2), q: 0.8, level: 0.22 * velocity, decay: 0.012, type: "lowpass" });
    fund.start(start); ov.start(start);
    return this.releaser(ctx, g, [fund, ov, mallet], 0.5);
  }
}

function makeNoiseBuffer(ctx, seconds) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

// tanh tube stage with a DC bias: asymmetric clipping adds the even harmonics of a real valve; the output is
// re-centred and normalized to +-1 so drive changes tone, not level.
function makeTubeCurve(drive, bias) {
  const n = 2048, curve = new Float32Array(n);
  const off = Math.tanh(drive * bias);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(drive * (x + bias)) - off;
    peak = Math.max(peak, Math.abs(curve[i]));
  }
  for (let i = 0; i < n; i++) curve[i] /= peak;
  return curve;
}

function makeSoftClipCurve() {
  const n = 256, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * 1.6);
  }
  return curve;
}

export const sound = new SoundEngine();
