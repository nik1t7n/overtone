<div align="center">
  <img src="assets/icon-512.png" alt="Overtone logo" width="112" height="112" />
  <h1>Overtone</h1>
  <p><strong>Like vibe coding, but for music - iterative, versioned, multi-layer local AI music studio.</strong></p>

  <p>
    <a href="#why"><img src="https://img.shields.io/badge/v0.4.0-Studio%20Drums%20%2B%20Drum%20Rack%20%2B%20Deconstruct-18222c?style=flat-square" height="20" alt="Overtone v0.4.0" /></a>
    <a href="#why"><img src="https://img.shields.io/badge/Open%20Skills-SKILL.md%20%2B%20Save%20DNA-1e755e?style=flat-square" height="20" alt="Open Producer Skills" /></a>
    <a href="#ai-producer-providers"><img src="https://img.shields.io/badge/AI%20Producer-Claude%20%2B%20Voice%20%7C%20Codex%20%7C%20OpenAI%20%7C%20Gemini%20%7C%20Ollama-2563a8?style=flat-square" height="20" alt="Multi-Provider LLM" /></a>
    <a href="#progressive-audio-tiers"><img src="https://img.shields.io/badge/Local%20Audio-RoFormer%20%7C%20YourMT3%2B%20%7C%20Flamingo%20%7C%20ACE-d97706?style=flat-square" height="20" alt="Local Audio Pipeline" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-334155?style=flat-square" height="20" alt="MIT License" /></a>
  </p>

  <p>
    <a href="#why">Why</a> &middot;
    <a href="#architecture">Architecture</a> &middot;
    <a href="#quick-start">Quick Start</a> &middot;
    <a href="#ai-producer-providers">Providers</a> &middot;
    <a href="#progressive-audio-tiers">Audio Tiers</a> &middot;
    <a href="#roadmap">Roadmap</a> &middot;
    <a href="docs/architecture.md">Docs</a>
  </p>
</div>

---

**Overtone** brings **vibe producing** to local music creation - like vibe coding, but for music. Describe a feeling (or dictate natively via Claude Voice), sketch or hum a melody, reverse-engineer any reference track into stems + MIDI + musical DNA, lock the parts you love, and iterate layer by layer with isolated per-project version history.

It runs with **zero `node_modules`**, **zero frontend bundler**, and **zero required Python packages** for the core studio. Start in 2 seconds on any laptop in Tier 0 (full WebAudio DAW with built-in CC0 studio multi-samples for piano, Fender guitars, and 12 real sampled drum kits, an FL-style Drum Rack step sequencer, modular per-layer FX Rack, 3xOsc subtractive synth plugin, SF2 SoundFont2 parser, Scale-Lock Piano Roll, 30fps Harmonic Orb MP4 export, and an AI Producer with open `SKILL.md` playbooks), then plug in local Apple Silicon or CUDA audio models whenever you want neural band rendering, 6-stem splitting, 5-stage track deconstruction, Lego overdubs, Repaint, and 1-to-1 lyrics-swap covers.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-v4-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-v4-light.png" />
    <img src="assets/preview-v4-light.png" alt="Overtone v0.4 Vibe workspace with Channel Rows and Energy Wave" width="100%" />
  </picture>
</p>

## Why

One-shot prompt-to-MP3 is a parlor trick. Even when you pin a random seed, every instrument and vocal phrase remains coupled inside a single diffusion pass: asking for punchier drums or a new guitar line shifts the melody you wanted to keep.

**Vibe producing treats a song like versioned code:**

- **Channel Rows `Vibe | Studio` Workspace & Per-Project Versioning:** Open in calm **Vibe** mode with collapsible, drag-resizable **Projects** and **Producer** sidebars (folding cleanly into symmetric `54px` icon rails), a responsive Energy Wave with playhead scrubbing and draggable section dynamics, and fixed-height scrollable **Channel Rows** with laser-aligned columns (explicit ON/OFF switch, human instrument names, Sound & FX selector, live volume slider, Headphones `Only` solo, uniform `Drum Rack` / `Notes` buttons, and Producer Lock). Every song owns its own isolated `v1 -> vN` version history with live `Tab` A/B compare, diff summary, restore, and save-as-new-song.
- **Real Sampled Studio Drums + FL-Style Drum Rack (Tier 0):** Ships with **79 local CC0 / Public Domain studio drum samples** (2.1 MB across 7 banks: Virtuosity Acoustic Rock, Big Rusty Indie Vintage, Jazz Brushes, VCSL Orchestral, LinnDrum LM-2, TR-808, TR-909) powering **12 kits** and **10 voices** including ride, multi-velocity layers, round-robin micro-variation, real hi-hat choke, trap ratchet rolls (`2x / 3x / 4x`), per-piece sculpting (`Tune`, `Decay`, `Punch`, `Drive`, `Pan`, `Vol`, `Room`), mix-and-match kits, and drag-and-drop custom `.wav/.mp3` one-shots inside a full 16/32-step **Drum Rack** (`drum_rack_ui.js`) with sticky beat ruler and `Velocity | Roll` lane.
- **Modular FX Rack, 3xOsc Synth & Studio Guitar Rigs (Tier 0):** Built-in CC0 studio multi-samples (**Salamander Grand Piano** plus **FreePats Fender Clean**, **Fender Jazz**, and **Spanish Classical Guitar**) paired with a pure ES-module SF2 SoundFont2 parser (`web/studio/soundfont.js`). Every melodic layer gets a tabbed **Tone | FX Rack | Synth** strip with 3-band EQ, transient `Punch`, `OTT Comp`, `Lo-Fi` vinyl/bitcrusher, M/S stereo `Width`, 4 reverb types (`Hall / Room / Plate / Gated`), JC-120 / tube guitar rigs, and a built-in **3xOsc subtractive synth plugin** (`synth_plugin.js`, 3 oscillators + unison + filter env + ADSR + LFO + 10 presets), identical in live playback and offline export.
- **5-Stage Music Reverse-Engineering ("Deconstruct") + Save DNA:** Drop any MP3 or WAV to dissect why a track hits emotionally: `BS-RoFormer-SW` 6-stem separation, `All-In-One` beat/bar/section structure, Chroma chord timeline, `YourMT3+` polyphonic MIDI transcription, and `NVIDIA Music Flamingo 8B` musical analysis. Audition stems, tweak MIDI layers, and click **Save DNA** to store its musical craft into `knowledge/breakdowns/` so the Producer learns from real records.
- **Native Voice Chat, Full UI Parity & Open Skills:** Dictate directly to the AI Producer inline inside the composer (`⌘D` / `⌥Space`) via native `claude` CLI voice mode (`server/claude_voice.py`, with browser `SpeechRecognition` fallback). A single-source live UI manifest (`web/studio/manifest.js`) keeps the Producer synchronized with every drum piece, synth patch, FX knob, project, and version, backed by open `skills/*/SKILL.md` playbooks (`drums-groove`, `j-rock-anime`, `soviet-post-punk`, `stadium-90s-pop`, `lofi-hiphop`, `parody-cover`, `mixing-mastering`) and a sub-50ms deterministic music critic.
- **Fast Multi-Format Export + 30fps Harmonic Orb MP4:** Parallel chunked offline rendering exports studio-grade `MP3` (320 kbps), `WAV` (48 kHz lossless), `M4A`, `FLAC`, `SMF Type 1 MIDI`, `ABC` sheet scores, and a **30fps Harmonic Orb MP4** video card (`16:9`, `1:1`, `9:16` in Auto/Dark/Light theme).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-drum-rack-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-drum-rack-light.png" />
    <img src="assets/preview-drum-rack-light.png" alt="Overtone v0.4 FL-style Drum Rack step sequencer and per-piece sculpt drawer" width="100%" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-fx-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-fx-light.png" />
    <img src="assets/preview-fx-light.png" alt="Overtone v0.4 Per-Layer Tone, FX Rack, and 3xOsc Synth popover" width="100%" />
  </picture>
</p>

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-v2-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-v2-light.svg" />
    <img src="assets/architecture-v2-dark.svg" alt="Overtone iterative music studio architecture" width="100%" />
  </picture>
</p>

- **Zero-Build Browser Studio (`web/`):** Vanilla ES modules, local CC0 multi-samples (Salamander Grand Piano, FreePats Fender Clean/Jazz/Classical Guitars, 79 studio drum MP3s across 7 banks), FL-style Drum Rack (`drum_rack_ui.js`), 3xOsc synth plugin (`synth_plugin.js`), tabbed FX Rack UI (`plugin_rack_ui.js`), zero-dep SF2 SoundFont2 parser + IndexedDB cache, per-layer Guitar Rig & Studio Master Bus DSP (`dsp.js`), deterministic music theory & 12-style drum groove engine (`theory.js`), 40+ instruments, 12 studio drum kits, Scale-Lock Canvas Piano Roll, parallel chunked offline renderer, 30fps Harmonic Orb MP4 video encoder (`video.js`), live UI manifest (`manifest.js`), and SMF Type 1 MIDI + ABC exporter.
- **Open Skills, Native Voice & Compact Song IR (`skills/`, `server/`):** Trigger-matched `skills/*/SKILL.md` production playbooks, curated `knowledge/breakdowns/` musical DNA library, native `claude` CLI voice dictation bridge (`server/claude_voice.py`), sub-10ms deterministic music critic (`server/critic.py`, `web/studio/critic.js`), SSE agent traces, and ~60%-smaller tuple Song IR compaction with atomic musical & surgical ops.
- **Pluggable GPU Workers (`workers/`):** One-shot `BS-RoFormer-SW`, `All-In-One`, `YourMT3+`, `NVIDIA Music Flamingo 8B` (Deconstruct X-Ray), Demucs (`htdemucs_6s`), and ACE-Step 1.5 XL Base (`lego`, `repaint`, `cover`) run in isolated workers so unified memory/VRAM returns cleanly between jobs.
- **Local or Two-Machine Opus Streaming:** Run everything on one machine, or keep the lightweight UI on your laptop while streaming Opus-compressed audio (`11-16x` smaller) from a remote Mac Studio or Linux GPU box.

## Quick Start

Tier 0 requires only **Python 3.10+** (zero `pip install`, zero `npm install`):

```bash
git clone https://github.com/nik1t7n/overtone.git
cd overtone

# Pick any AI Producer provider (or skip to use the DAW without chat)
export ANTHROPIC_API_KEY="sk-ant-..."
# or: export OPENAI_API_KEY="sk-..."          (works with OpenAI, OpenRouter, Ollama, MLX)
# or: export GEMINI_API_KEY="..."
# or: export OVERTONE_LLM_PROVIDER="claude-cli"  (or "codex-cli")

make soundfont   # Optional (~31 MB): fetches GeneralUser-GS.sf2 for multi-sampled browser playback
make run
# Open http://127.0.0.1:23765
```

To connect local neural audio models (ACE Music V1 Flash, Demucs 6-Stem, ACE-Step 1.5 XL Base, SheetSage2, and the 5-stage Deconstruct pipeline), copy `.env.example` to `.env`, set the model paths, and start the audio sidecar:

```bash
cp .env.example .env
# Edit .env with your local or remote backend paths
make sidecar   # Terminal 1: audio workers + Opus streaming (:23766)
make run       # Terminal 2: Overtone UI + AI Producer (:23765)
```

## AI Producer Providers

`server/llm.py` implements native streaming for all five backends using only the Python standard library:

| Provider | Env / Setup | Default Model |
|---|---|---|
| **Anthropic API** | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| **OpenAI-Compatible** | `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL` for OpenRouter, Ollama, MLX, vLLM) | `gpt-4o` |
| **Google Gemini API** | `GEMINI_API_KEY` | `gemini-2.5-pro` |
| **Claude CLI** | `OVERTONE_LLM_PROVIDER=claude-cli` (uses `claude` in `PATH`, also unlocks native Claude Voice `⌘D`) | CLI default |
| **Codex CLI** | `OVERTONE_LLM_PROVIDER=codex-cli` (uses `codex` in `PATH`) | CLI default |

Override any model via `OVERTONE_LLM_MODEL`. If `OVERTONE_LLM_PROVIDER` is unset, Overtone auto-detects the first configured provider.

## Progressive Audio Tiers

The UI discovers active capabilities dynamically from `GET /api/vibe/capabilities` and unlocks controls automatically:

| Tier | Backend | Unlocks | Measured M3 Ultra Speed |
|---|---|---|---|
| **Tier 0** | Built-in WebAudio + Studio Samples + SF2 + LLM | `Vibe \| Studio` Channel Rows, isolated per-project `v1 -> vN` versions, CC0 Piano/Guitar/79 Studio Drum samples (12 kits), FL-style Drum Rack, Modular FX Rack, 3xOsc Synth plugin, Scale-Lock Piano Roll, inline Voice chat (`⌘D`), `SKILL.md` Producer, MP3/MP4/WAV/M4A/FLAC/MIDI/ABC export | Instant |
| **Tier 1** | + [ACE Music V1 Flash](https://acemusic.ai/) | Neural melody generation & one-pass full-band renders (4-bit MLX) | ~20s for 40s song (~2x RT) |
| **Tier 2** | + Demucs `htdemucs_6s` | Automatic 6-stem separation (`Vocals`, `Drums`, `Bass`, `Guitar`, `Piano`, `Other`) | ~3.7s for 52s song |
| **Tier 3** | + [ACE-Step 1.5 XL Base](https://github.com/ace-step/ACE-Step-1.5) | `+ Layer` (Lego overdubs), `Repaint` span edits, `Cover` (1-to-1 lyrics swap) | ~35-58s (MLX DiT + VAE) |
| **Tier 4** | + SheetSage2 & 5-Stage Deconstruct | Hum-to-Melody, `Extract Notes`, and full track X-Ray (`BS-RoFormer-SW` + `All-In-One` + Chroma + `YourMT3+` + `Music Flamingo 8B` + `Save DNA`) | ~172s for full 3:50 track |

## Roadmap

Overtone is built in the open for anyone who wants iterative, agent-native music production without heavyweight installs or cloud lock-in:

- **v0.4 (Shipped) - Sampled Studio Drums, FL Drum Rack, FX Rack, 3xOsc Synth, Deconstruct X-Ray & Channel Rows**
  - 79 built-in CC0/PD studio drum samples across 7 banks (12 kits, 10 voices, multi-velocity, hi-hat choke, trap ratchet rolls, custom `.wav/.mp3` drop) + FL-style Drum Rack step sequencer with per-piece sculpting.
  - Modular per-layer FX Rack (3-band EQ, Punch, OTT Comp, Lo-Fi, M/S Width, Hall/Room/Plate/Gated reverb) + built-in 3xOsc subtractive synth plugin (10 presets) with full Producer parity.
  - 5-stage Music Reverse-Engineering ("Deconstruct") pipeline (`BS-RoFormer-SW`, `All-In-One`, Chroma chords, `YourMT3+`, `NVIDIA Music Flamingo 8B`) + 1-click `Save DNA` into `knowledge/breakdowns/`.
  - Channel Rows Vibe UI, isolated per-project `v1 -> vN` versioning, and inline native Claude CLI voice dictation (`⌘D`).
- **v0.5 - Shareable Projects, More Instruments & Agent Ecosystem**
  - Custom `.sf2` SoundFont drag-and-drop plus expanded CC0 studio multi-samples (acoustic steel guitar, upright/electric bass, brass & strings).
  - Single-file `.overtone.json` project export/import preserving full `v1 -> vN` version history, energy curves, per-layer FX, drum sculpts, and synth patches.
  - Built-in **Overtone MCP server** so external coding agents (Claude Code, Codex, Cursor) can compose, mix, and audition tracks live in your browser.
  - Unified model adapter across local and hosted music models for laptops without local GPUs.

## Testing

```bash
make test
```

Runs the full zero-dependency JavaScript test suite (`tests/*.mjs`: 119 tests covering sampled studio drums, FX Rack, 3xOsc synth, per-project versioning, Deconstruct IR, SF2 parser, Master Bus DSP, music theory & 12 drum grooves, self-critic, 4 starters, Song IR surgical & generative ops, SMF Type 1 MIDI export) and Python test suite (`tests/test_*.py`: 144 tests covering server routes, native Claude Voice VT100 bridge, Deconstruct workers, skills, critic, and IR compaction).

## Documentation & Layout

- [docs/architecture.md](docs/architecture.md) - Sync measurements, Song IR compaction, and three-stage neural production design
- [docs/backends.md](docs/backends.md) - Step-by-step setup for Tiers 0-4 and two-machine remote streaming
- [CONTRIBUTING.md](CONTRIBUTING.md) - Local dev setup, test checks, and Conventional Commits guide

```text
web/       Zero-build browser studio (index.html, studio/*.js, app.css, fonts/)
skills/    Open-source Producer SKILL.md playbooks (genre, cover, mixing)
server/    Stdlib HTTP studio server, skill loader, self-critic, multi-provider LLM streamer, sidecar
workers/   One-shot GPU workers (Demucs 6-stem, ACE-Step 1.5 Lego/Repaint/Cover)
tests/     JavaScript & Python unit and integration test suites (140 tests)
docs/      Architecture decisions and backend setup guides
assets/    Logo, dual-theme architecture diagrams, OpenGraph banner, screenshots
```

## Credits & License

Built on top of the open-source audio ecosystem: [FreePats](https://freepats.zenvoid.org/) (CC0 1.0 Public Domain studio Fender Clean, Fender Jazz, and Spanish Classical Guitar multi-samples), Salamander Grand Piano, [GeneralUser GS](https://schristiancollins.com/generaluser.php), [ACE Music](https://acemusic.ai/), [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5) (`@StepFun_ai`), Meta Demucs, SheetSage2, and [Apple MLX](https://github.com/ml-explore/mlx). Sister project to [nik1t7n/undertow](https://github.com/nik1t7n/undertow).

Released under the [MIT License](LICENSE).
