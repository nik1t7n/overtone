<div align="center">
  <img src="assets/icon-512.png" alt="Overtone logo" width="112" height="112" />
  <h1>Overtone</h1>
  <p><strong>Like vibe coding, but for music.</strong></p>
  <p>Point at one instrument, tell your AI Producer what you feel, let it actually listen to your mix, and ship studio-ready tracks from your browser with zero GPU required.</p>

  <p>
    <a href="#what-you-can-do-with-overtone"><img src="https://img.shields.io/badge/v0.5.0-Acoustic%20Ears%20%2B%20Sound%20Lab%20%2B%20Focus-18222c?style=flat-square" height="20" alt="Overtone v0.5.0" /></a>
    <a href="#what-you-can-do-with-overtone"><img src="https://img.shields.io/badge/Tier%200-Zero%20GPU%20%C2%B7%20Zero%20Build%20%C2%B7%202s%20Start-1e755e?style=flat-square" height="20" alt="Zero Build Local DAW" /></a>
    <a href="#ai-producer-providers"><img src="https://img.shields.io/badge/AI%20Producer-Claude%20%2B%20Voice%20%7C%20Codex%20%7C%20OpenAI%20%7C%20Gemini%20%7C%20Ollama-2563a8?style=flat-square" height="20" alt="Multi-Provider LLM" /></a>
    <a href="#progressive-audio-tiers"><img src="https://img.shields.io/badge/Export-MP3%20%7C%20MP4%20%7C%20Stems%20ZIP%20%7C%20Ableton%20.als-d97706?style=flat-square" height="20" alt="Pro Export Formats" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-334155?style=flat-square" height="20" alt="MIT License" /></a>
  </p>

  <p>
    <a href="#what-you-can-do-with-overtone">Use Cases</a> &middot;
    <a href="#visual-tour">Visual Tour</a> &middot;
    <a href="#quick-start">Quick Start</a> &middot;
    <a href="#ai-producer-providers">Providers</a> &middot;
    <a href="#progressive-audio-tiers">Audio Tiers</a> &middot;
    <a href="#roadmap">Roadmap</a> &middot;
    <a href="docs/architecture.md">Docs</a>
  </p>
</div>

---

One-shot prompt-to-MP3 generators are slot machines. The second you get a melody that gives you chills, asking for punchier drums or a cleaner guitar rewrites the entire song.

**Overtone** replaces the slot machine with **vibe producing** - an iterative, versioned, multi-layer local AI music studio that starts in **2 seconds** on any laptop with **zero `node_modules`**, **zero bundler**, and **zero required Python packages**.

You shape real instruments layer by layer, lock the parts you love, point the Producer at one specific track or section, let it **hear your rendered mix** to fix mud or harshness automatically, reverse-engineer any reference song into stems and MIDI, and export straight to MP3, 30fps video, Stems ZIP, or **Ableton Live (`.als`)**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-v5-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-v5-light.png" />
    <img src="assets/preview-v5-light.png" alt="Overtone v0.5 Vibe workspace with Focus Selection, Acoustic Ears audit, and Keep/Discard taste controls" width="100%" />
  </picture>
</p>

## What You Can Do With Overtone

- **Point & Edit with Surgical Control (`Focus Selection` + `Keep / Discard` + `Taste Memory`):**
  Click any instrument name (or Shift-click a section) to lock the AI Producer strictly inside that selection - every other track stays untouched behind a hard edit boundary. Audition the change, click **Keep** to teach Overtone your taste across projects (`data/taste.json`), or **Discard** to roll back cleanly in one click.
- **Give Your AI Producer Real Ears (`Listen & Improve`):**
  Instead of guessing from MIDI alone, hit the waveform ear button in chat. Overtone renders your live mix and runs built-in **CPU acoustic analysis** in under 150ms (loudness LUFS, clipping, DC offset, clicks, low-end mud, harsh presence, stereo width) - enriched automatically by `earshot` CLI or `NVIDIA Music Flamingo 8B` when connected - then fixes what it actually hears.
- **Dial Studio Sound in One Click (`Sound Lab` + 16 FX Chains):**
  Open any track's FX Rack to load **16 producer-grade chains** (`Kino Post-Punk Chorus`, `RADWIMPS Concert Hall`, `Lo-Fi Cassette Dust`, `80s Gated Room`, `Shoegaze Wash`, `Warm Tube Sub`), apply partial slices (`EQ`, `Space`, `Color`), lock sliders you love, or hit **Shuffle** on unlocked knobs. Open **Sound Lab** to drag the 2D **Atmosphere XY** mood pad (`Intimate / Driving / Dreamy / Explosive`), run safe **Mutate** variations without breaking key or tempo, synthesize **18 procedural Ear-Candy** risers, impacts, rain, and vinyl beds in pure Web Audio, or drop any `.wav/.mp3` into **Crate** to auto-slice transients onto playable pads.
- **Reverse-Engineer Any Song (`Deconstruct 2.0` - Studio Pro & Browser Lite):**
  Drop any MP3 or WAV to uncover why a track hits emotionally. With a local audio sidecar, Overtone runs a 5-stage pipeline (`BS-RoFormer-SW` 6 stems, `All-In-One` structure, Chroma chords, `YourMT3+` MIDI with **Audio-Feedback refinement** that reconnects split notes, prunes ghosts, calibrates dynamics, and detects L/R double-tracked guitars, plus `Music Flamingo 8B` musical DNA). On any laptop with zero GPU, **Local Browser Lite** splits 4 playable stems and detects BPM, key, and sections right inside your browser.
- **Play Real Instruments Out of the Box (`Tier 0` Studio Engine):**
  Ships with built-in CC0 studio multi-samples (**Salamander Grand Piano**, **FreePats Fender Clean**, **Fender Jazz**, **Spanish Classical Guitar**, and **79 studio drum samples** across 12 kits and 10 voices with multi-velocity, hi-hat choke, and trap ratchet rolls), a full **FL-style Drum Rack**, a **3xOsc subtractive synth plugin**, a pure-JS **SF2 SoundFont2 parser**, a **Scale-Lock Piano Roll**, a **60fps live Spectrum Analyzer**, and **Context Preview** that auditions instruments as real musical phrases in your song's current key and BPM.
- **Export Anywhere (`Export Pro`):**
  Download **MP3** (320 kbps), **Master WAV** (48 kHz lossless), **Seamless Loop WAV** (2-pass tail-wrapped with zero clicks), **M4A**, **FLAC**, **30fps Harmonic Orb MP4** (`16:9`, `1:1`, `9:16` in Auto/Dark/Light), **Multitrack MIDI**, **Stems Bundle (`ZIP`)** with every layer WAV + MIDI + `.als` + `README.txt`, or a native **Ableton Live (`.als`)** project with sections as locators.
- **Learn the Whole Studio in 60 Seconds (Animated Mascot Tour):**
  Overtone's animated Producer mascot greets new users with a gliding spotlight tour across every core tool - click the mascot icon in the bottom-left corner anytime to replay it.

## Visual Tour

### Sound Lab - Atmosphere XY, Safe Mutate, 18 Procedural Ear-Candy & Sample Slicer

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-sound-lab-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-sound-lab-light.png" />
    <img src="assets/preview-sound-lab-light.png" alt="Overtone v0.5 Sound Lab popover with Atmosphere XY morph pad and motion controls" width="100%" />
  </picture>
</p>

### Animated Mascot Onboarding - Interactive Gliding Spotlight Tour

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-onboarding-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-onboarding-light.png" />
    <img src="assets/preview-onboarding-light.png" alt="Overtone v0.5 animated Producer mascot guiding users with a live spotlight" width="100%" />
  </picture>
</p>

### FL-Style Drum Rack & Modular FX Rack

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-drum-rack-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-drum-rack-light.png" />
    <img src="assets/preview-drum-rack-light.png" alt="Overtone FL-style Drum Rack step sequencer with multi-velocity studio kits and ratchet rolls" width="100%" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-fx-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-fx-light.png" />
    <img src="assets/preview-fx-light.png" alt="Overtone per-layer Tone, 1-click FX Chains, parameter locks, and 3xOsc synth rack" width="100%" />
  </picture>
</p>

## Quick Start

Tier 0 requires only **Python 3.10+** (zero `pip install`, zero `npm install`):

```bash
git clone https://github.com/nik1t7n/overtone.git
cd overtone

# Pick any AI Producer provider (or skip to use the DAW without chat)
export ANTHROPIC_API_KEY="sk-ant-..."
# or: export OPENAI_API_KEY="sk-..."            (OpenAI, OpenRouter, Ollama, MLX, vLLM)
# or: export GEMINI_API_KEY="..."
# or: export OVERTONE_LLM_PROVIDER="claude-cli"  (unlocks native inline Voice dictation ⌘D)
# or: export OVERTONE_LLM_PROVIDER="codex-cli"

make soundfont   # Optional (~31 MB): fetches GeneralUser-GS.sf2 for full GM browser playback
make run
# Open http://127.0.0.1:23765
```

To unlock local GPU neural band rendering, 6-stem splitting, 5-stage Studio Pro Deconstruct, Lego overdubs, Repaint, and 1-to-1 lyrics-swap covers, copy `.env.example` to `.env` and start the sidecar:

```bash
cp .env.example .env
make sidecar   # Terminal 1: local or remote GPU audio workers + Opus streaming (:23766)
make run       # Terminal 2: Overtone Studio UI + AI Producer (:23765)
```

## AI Producer Providers

`server/llm.py` streams natively from all five providers using only the Python standard library:

| Provider | Env / Setup | Default Model |
|---|---|---|
| **Anthropic API** | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| **OpenAI-Compatible** | `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL` for OpenRouter, Ollama, MLX, vLLM) | `gpt-4o` |
| **Google Gemini API** | `GEMINI_API_KEY` | `gemini-2.5-pro` |
| **Claude CLI** | `OVERTONE_LLM_PROVIDER=claude-cli` (uses `claude` in `PATH`, unlocks native Voice `⌘D`) | CLI default |
| **Codex CLI** | `OVERTONE_LLM_PROVIDER=codex-cli` (uses `codex` in `PATH`) | CLI default |

Producer shows the active provider above the message box. Enter a model ID there to change the next request without restarting Studio. The browser remembers it per provider. Clear it to use the default. A server setting of `OVERTONE_LLM_MODEL` takes precedence and locks the field. If `OVERTONE_LLM_PROVIDER` is unset, Overtone auto-detects the first configured provider.

For an OpenAI-compatible server, **List models** requests its catalog only when clicked. Choose a streaming chat model. If the server has no catalog, type the ID directly.

| Example | Server `OPENAI_BASE_URL` | Producer model |
| --- | --- | --- |
| Ollama | `http://localhost:11434/v1` | Your installed chat model |
| Deftrouter | `https://api.deftrouter.com/v1` | `openai-gpt-5-4-mini` |

Set `OVERTONE_LLM_PROVIDER=openai` for these examples. Keep any required `OPENAI_API_KEY` on the server. After changing gateways, check the saved model ID before sending a message. Hosted services receive the chat and project context and may charge for requests.

## Progressive Audio Tiers

The UI discovers active capabilities dynamically from `GET /api/vibe/capabilities` and unlocks every tier automatically:

| Tier | Backend | Unlocks | Measured M3 Ultra Speed |
|---|---|---|---|
| **Tier 0** | Built-in WebAudio + Studio Samples + SF2 + CPU Ears + LLM | `Vibe \| Studio` Channel Rows, isolated per-project `v1 -> vN` versions, Focus Selection, Keep/Discard Taste Memory, Earshot CPU Acoustic Ears (`Listen & Improve`), Sound Lab (Atmosphere XY, Mutate, 18 Ear-Candy, Sample Crate), 16 FX Chains + Param Locks, 60fps Spectrum Analyzer, Browser Local Lite 4-stem Deconstruct, CC0 Piano/Guitar/79 Studio Drum samples (12 kits), FL Drum Rack, 3xOsc Synth, Scale-Lock Piano Roll, Mascot Onboarding, Export Pro (`MP3 / MP4 / WAV / Seamless Loop / Stems ZIP / Ableton .als / MIDI / ABC`) | Instant |
| **Tier 1** | + [ACE Music V1 Flash](https://acemusic.ai/) | Neural melody generation & one-pass full-band renders (4-bit MLX) | ~20s for 40s song (~2x RT) |
| **Tier 2** | + Demucs `htdemucs_6s` | Automatic 6-stem separation (`Vocals`, `Drums`, `Bass`, `Guitar`, `Piano`, `Other`) | ~3.7s for 52s song |
| **Tier 3** | + [ACE-Step 1.5 XL Base](https://github.com/ace-step/ACE-Step-1.5) | `+ Layer` (Lego overdubs), `Repaint` span edits, `Cover` (1-to-1 lyrics swap) | ~35-58s (MLX DiT + VAE) |
| **Tier 4** | + SheetSage2 & 5-Stage Deconstruct Pro | Hum-to-Melody, `Extract Notes`, and Studio Pro X-Ray (`BS-RoFormer-SW` + `All-In-One` + Chroma + `YourMT3+` with Audio-Feedback refinement + `NVIDIA Music Flamingo 8B` + `Save DNA`) | ~172s for full 3:50 track |

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-v2-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-v2-light.svg" />
    <img src="assets/architecture-v2-dark.svg" alt="Overtone iterative music studio architecture" width="100%" />
  </picture>
</p>

- **Zero-Build Browser Studio (`web/`):** Vanilla ES modules covering CC0 studio multi-samples, FL-style Drum Rack (`drum_rack_ui.js`), 3xOsc synth (`synth_plugin.js`), 16 FX Chains + Param Locks + 60fps Spectrum (`fx_chains.js`, `plugin_rack_ui.js`), Sound Lab Atmosphere XY + Context Preview + Scoped Mutate (`atmosphere.js`), 18 procedural Ear-Candy + Transient Slicer (`ear_candy.js`), Export Pro ZIP/Loop/Ableton `.als` (`export_pro.js`), Browser Local Lite 4-stem Deconstruct (`browser_stems.js`), animated Mascot Onboarding (`onboarding.js`), SF2 parser (`soundfont.js`), and 30fps Harmonic Orb MP4 encoder (`video.js`).
- **Stdlib Python Server & Acoustic Ears (`server/`):** Zero-dependency HTTP/SSE studio server (`studio_server.py`), pure-Python CPU acoustic analyzer + optional `earshot` CLI / `Music Flamingo 8B` listener (`earshot_ears.py`), atomic cross-project taste memory (`taste.py`), trigger-matched `skills/*/SKILL.md` playbooks, native `claude` CLI voice bridge (`claude_voice.py`), sub-10ms deterministic music critic (`critic.py`), and ~60%-smaller compact Song IR (`prompt.py`).
- **Pluggable Audio Workers (`workers/`):** Isolated GPU workers (`BS-RoFormer-SW`, `All-In-One`, `YourMT3+` + Tsumugi-style `audio_feedback.py` refiner, `Music Flamingo 8B`, Demucs, ACE-Step 1.5 XL Base) with Opus-compressed streaming (`11-16x` smaller) for single-machine or laptop-to-workstation setups.

## Roadmap

- **v0.5 (Shipped) - Acoustic Ears, Focus Selection, Taste Memory, Sound Lab, Export Pro, Deconstruct 2.0 & Mascot Tour**
  - Focus Selection hard edit boundaries, Keep/Discard versioning with cross-project `data/taste.json` memory, and `Listen & Improve` closed-loop acoustic auditing (`earshot_ears.py` + optional `earshot` CLI / `Music Flamingo 8B`).
  - Sound Lab (Atmosphere XY morph pad + `Breathe / Orbit`, Scoped Mutate, 18 procedural Ear-Candy designs, Sample Crate transient slicer), 16 ready-made FX Chains with parameter locks, Context Preview in song key/BPM, and 60fps live Spectrum Analyzer.
  - Export Pro: **Stems Bundle (`ZIP`)**, **Seamless Loop (`WAV`)**, and native **Ableton Live (`.als`)**.
  - Deconstruct 2.0: Audio-Feedback MIDI post-processing (note reconnection, ghost pruning, rubato-safe quantize, velocity/pan/double-track calibration) + **Browser Local Lite** 4-stem separation with zero GPU.
  - Animated Producer Mascot Onboarding Tour with gliding spotlight and live eye-gaze tracking.
- **v0.6 (Next) - Live Vocal Recording, DNA Mixer & MCP Ecosystem**
  - Live microphone vocal / hum recording directly over your arrangement (`R` key) with preserved dry takes, 1-click vocal FX chains, and neural band/cover handoff.
  - Visual **Multi-Reference DNA Mixer** to blend drum groove, harmonic color, and timbre DNA from 2-3 deconstructed tracks into fresh original songs.
  - Multi-pass autonomous **Auto-Polish Loop** (compose -> listen -> refine -> A/B compare).
  - Built-in **Overtone MCP server** so external coding agents (Claude Code, Codex, Cursor) can compose, mix, and audition tracks live in your browser, plus single-file `.overtone.json` project sharing and WebGPU neural ONNX stem models.

## Testing

```bash
make test
make check-leaks
```

Runs **372 automated tests** with zero external test frameworks:
- **182 JavaScript tests (`tests/*.test.mjs`):** Focus boundaries, Export Pro (`.zip`, `.als`, seamless loop), 16 FX Chains & parameter locks, 18 procedural Ear-Candy & transient slicer, Atmosphere XY & Context Preview, Browser Local Lite stem splitter, Mascot Onboarding, sampled studio drums, 3xOsc synth, per-project versioning, Deconstruct IR, SF2 parser, Master Bus DSP, music theory & 12 drum grooves, self-critic, 4 starters, Song IR ops, and MIDI export.
- **190 Python tests (`tests/test_*.py` + `compact_song_ir_test.py`):** Earshot CPU acoustic WAV analyzer, cross-project taste memory, v0.5 server HTTP endpoints & capabilities, Tsumugi Audio-Feedback MIDI refinement, Deconstruct workers, native Claude Voice VT100 bridge, skills, critic, and IR compaction.

## Documentation & Layout

- [docs/architecture.md](docs/architecture.md) - Sync measurements, Song IR compaction, and three-stage neural production design
- [docs/backends.md](docs/backends.md) - Step-by-step setup for Tiers 0-4 and two-machine remote streaming
- [CONTRIBUTING.md](CONTRIBUTING.md) - Local dev setup, test checks, and Conventional Commits guide

```text
web/       Zero-build browser studio (index.html, studio/*.js, app.css, fonts/)
skills/    Open-source Producer SKILL.md playbooks (genre, cover, mixing)
server/    Stdlib HTTP studio server, Earshot acoustic ears, taste memory, voice bridge, LLM streamer, sidecar
workers/   Deconstruct 2.0 (Audio-Feedback refiner + 5-stage pipeline) & GPU workers (Demucs, ACE-Step 1.5)
tests/     372 JavaScript & Python unit and integration tests
docs/      Architecture decisions and backend setup guides
assets/    Logo, dual-theme architecture diagrams, OpenGraph banners, Light/Dark previews
```

## Credits & License

Built on top of the open-source audio ecosystem: [FreePats](https://freepats.zenvoid.org/) (CC0 1.0 studio guitars), Salamander Grand Piano, [GeneralUser GS](https://schristiancollins.com/generaluser.php), [earshot](https://github.com/Leonxlnx/earshot), [TEMPU](https://github.com/ethanplusai/tempu), [Tsumugi](https://github.com/anime-song/tsumugi), [ACE Music](https://acemusic.ai/), [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5) (`@StepFun_ai`), Meta Demucs, SheetSage2, and [Apple MLX](https://github.com/ml-explore/mlx). Sister project to [nik1t7n/undertow](https://github.com/nik1t7n/undertow).

Released under the [MIT License](LICENSE).
