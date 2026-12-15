<div align="center">
  <img src="assets/icon-512.png" alt="Overtone logo" width="112" height="112" />
  <h1>Overtone</h1>
  <p><strong>Vibe produce your music - iterative, versioned, multi-layer local AI music studio.</strong></p>

  <p>
    <a href="#why"><img src="https://img.shields.io/badge/v0.2.0-Vibe%20%7C%20Studio%20%2B%20SF2%20DSP-18222c?style=flat-square" height="20" alt="Overtone v0.2.0" /></a>
    <a href="#why"><img src="https://img.shields.io/badge/Open%20Skills-SKILL.md%20%2B%20Self--Critic-1e755e?style=flat-square" height="20" alt="Open Producer Skills" /></a>
    <a href="#ai-producer-providers"><img src="https://img.shields.io/badge/AI%20Producer-Claude%20%7C%20Codex%20%7C%20OpenAI%20%7C%20Gemini%20%7C%20Ollama-2563a8?style=flat-square" height="20" alt="Multi-Provider LLM" /></a>
    <a href="#progressive-audio-tiers"><img src="https://img.shields.io/badge/Local%20Audio-ACE%20Music%20%7C%20Demucs%20%7C%20ACE--Step%201.5-d97706?style=flat-square" height="20" alt="Local Audio Pipeline" /></a>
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

**Overtone** brings **vibe producing** to local music creation - like vibe coding, for music. Describe a feeling, sketch or hum a melody, lock the parts you love, render a unified studio band into 6 synced stems, and iterate layer by layer with Git-style versioning.

It runs with **zero `node_modules`**, **zero frontend bundler**, and **zero required Python packages** for the core studio. Start in 2 seconds on any laptop in Tier 0 (full WebAudio + SF2 SoundFont DAW, Studio Master Bus DSP, Scale-Lock Piano Roll, 37 instruments, 9 drum kits, 4 instant-play starters, and an AI Producer with open `SKILL.md` production playbooks), then plug in local Apple Silicon or CUDA audio models whenever you want neural band rendering, 6-stem splitting, Lego overdubs, Repaint, and 1-to-1 lyrics-swap covers.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/preview-v2-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/preview-v2-light.png" />
    <img src="assets/preview-v2-light.png" alt="Overtone v0.2 Vibe workspace" width="100%" />
  </picture>
</p>

## Why

One-shot prompt-to-MP3 is a parlor trick. Even when you pin a random seed, every instrument and vocal phrase remains coupled inside a single diffusion pass: asking for punchier drums or a new guitar line shifts the melody you wanted to keep.

**Vibe producing treats a song like versioned code:**

- **Graded `Vibe | Studio` Workspace:** Open in calm **Vibe** mode - a unified multi-layer Energy Wave with draggable section dynamics, tactile instrument tiles with lock/mute, 4 instant-play starters, seamless `Tab` A/B diffing (`Before` vs `vN`), and a Nornwave Producer panel (`Cmd+J`) with collapsible execution traces. Flip to **Studio** mode (`Tracks | Piano | Cover`) whenever you want full multitrack lanes, Master Bus DSP (`Warmth / Space / Glue / Sidechain`), or the Scale-Lock Piano Roll.
- **Pro Local Browser Sound (Tier 0):** Pure ES-module SF2 SoundFont2 binary parser (`web/studio/soundfont.js`) cached in IndexedDB (`make soundfont` fetches `GeneralUser-GS.sf2` for all 37 instruments + drum kits), routed through a procedural Studio Master Bus (`web/studio/dsp.js` - convolution reverb, tape warmth, glue compression, and kick-to-bass sidechain ducking).
- **Open Producer Skills + Sub-50ms Self-Critic:** Genre playbooks live as plain `skills/*/SKILL.md` files (`j-rock-anime`, `soviet-post-punk`, `stadium-90s-pop`, `lofi-hiphop`, `parody-cover`, `mixing-mastering`). High-leverage music-theory ops (`apply_chord_progression`, `generate_bassline`, `generate_drum_groove`, `set_section_energy`, `set_bus`, `apply_groove`) cut producer tokens by ~10x, while a deterministic music critic catches semitone clashes, low-end mud, and flat energy arcs before you press Play.
- **Lock What Works, Rewrite the Rest:** Lock any track verbatim, mute/solo stems, loop sections, and branch or roll back across `v1 -> v2 -> v3` commits.
- **One-Pass Synced Band -> 6 Stems -> Surgical Overdubs:** Instead of stacking independent generations over bare MIDI (which drifts in timing), Overtone renders the full band in one unified pass locked to your exact notes, auto-splits it into 6 time-locked stems via Demucs, and lets you overdub single parts (`+ Layer`), regenerate spans (`Repaint`), or swap lyrics 1-to-1 (`Cover`) over an already-locked groove.

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-v2-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-v2-light.svg" />
    <img src="assets/architecture-v2-dark.svg" alt="Overtone v0.2 iterative music studio architecture" width="100%" />
  </picture>
</p>

- **Zero-Build Browser Studio (`web/`):** Vanilla ES modules, zero-dep SF2 SoundFont2 parser + IndexedDB cache, Studio Master Bus DSP (`dsp.js`), deterministic music theory & human groove engine (`theory.js`), 37 instruments, 9 drum kits, Scale-Lock Canvas Piano Roll, offline master WAV renderer, and SMF Type 1 MIDI + ABC exporter.
- **Open Skills, Self-Critic & Compact Song IR (`skills/`, `server/`):** Trigger-matched `skills/*/SKILL.md` production playbooks, sub-10ms deterministic music critic (`server/critic.py`, `web/studio/critic.js`), SSE agent traces, and ~60%-smaller tuple Song IR compaction with atomic musical & surgical ops.
- **One-Shot GPU Workers (`workers/`):** Demucs (`htdemucs_6s`) and ACE-Step 1.5 XL Base (`lego`, `repaint`, `cover`) run in serialized one-shot processes so VRAM/unified memory returns to zero between jobs.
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

To connect local neural audio models (ACE Music V1 Flash, Demucs 6-Stem, ACE-Step 1.5 XL Base, SheetSage2), copy `.env.example` to `.env`, set the model paths, and start the audio sidecar:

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
| **Claude CLI** | `OVERTONE_LLM_PROVIDER=claude-cli` (uses `claude` in `PATH`) | CLI default |
| **Codex CLI** | `OVERTONE_LLM_PROVIDER=codex-cli` (uses `codex` in `PATH`) | CLI default |

Override any model via `OVERTONE_LLM_MODEL`. If `OVERTONE_LLM_PROVIDER` is unset, Overtone auto-detects the first configured provider.

## Progressive Audio Tiers

The UI discovers active capabilities dynamically from `GET /api/vibe/capabilities` and unlocks controls automatically:

| Tier | Backend | Unlocks | Measured M3 Ultra Speed |
|---|---|---|---|
| **Tier 0** | Built-in WebAudio + SF2 + LLM | `Vibe \| Studio`, Energy Wave, Tab A/B Diff, SF2 SoundFont + Master Bus DSP, Scale-Lock Piano Roll, `SKILL.md` Producer, Git versions, WAV/MIDI/ABC export | Instant |
| **Tier 1** | + [ACE Music V1 Flash](https://acemusic.ai/) | Neural melody generation & one-pass full-band renders (4-bit MLX) | ~20s for 40s song (~2x RT) |
| **Tier 2** | + Demucs `htdemucs_6s` | Automatic 6-stem separation (`Vocals`, `Drums`, `Bass`, `Guitar`, `Piano`, `Other`) | ~3.7s for 52s song |
| **Tier 3** | + [ACE-Step 1.5 XL Base](https://github.com/ace-step/ACE-Step-1.5) | `+ Layer` (Lego overdubs), `Repaint` span edits, `Cover` (1-to-1 lyrics swap) | ~35-58s (MLX DiT + VAE) |
| **Tier 4** | + SheetSage2 | Hum-to-Melody microphone recording & `Extract Notes` audio-to-MIDI | ~10-20s per clip |

## Roadmap

Overtone is built in the open for anyone who wants iterative, agent-native music production without heavyweight installs or cloud lock-in:

- **v0.3 - Pro Local Sound & Open Skills**
  - Custom `.sf2` SoundFont drag-and-drop and per-track stereo pan, send reverb, and drive controls with full UI-to-Producer parity.
  - Automatic Producer self-repair loop - run the deterministic music critic after every patch and silently resolve clashes or low-end mud before playback.
  - Expanded open-source `skills/*/SKILL.md` library (synthwave, phonk, orchestral, indie acoustic, house/DnB) plus one-command community skill install.
- **v0.4 - Pluggable Neural Backends**
  - Unified model adapter across local and hosted music models (ACE Music V1 Flash, ACE-Step 1.5 XL, YuE2, MusicGen, and cloud APIs for laptops without local GPUs).
  - One-click hybrid stem loop directly from Vibe mode (`Vibe -> Render -> 6 Stems -> Lock -> Overdub / Cover`).
  - Lyrics & Parody Studio with bar-locked syllable alignment and automatic cover-strength tuning.
- **v0.5 - Shareable Projects & Agent Ecosystem**
  - Single-file `.overtone.json` project export/import preserving full `v1 -> vN` Git history, energy curves, and master bus settings.
  - Built-in **Overtone MCP server** so external coding agents (Claude Code, Codex, Cursor) can compose, mix, and audition tracks live in your browser.

## Testing

```bash
make test
```

Runs the full zero-dependency JavaScript test suite (`tests/*.mjs`: SF2 parser, Master Bus DSP, music theory & groove, self-critic, 4 starters, Song IR surgical & generative ops, SMF Type 1 MIDI export, 37 instruments + 9 drum kits, markdown renderer, ABC scoring) and Python server/skills/critic/IR tests (`tests/test_server.py`, `tests/test_skills_critic.py`, `tests/compact_song_ir_test.py`).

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

Built on top of the open-source audio ecosystem: [ACE Music](https://acemusic.ai/), [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5) (`@StepFun_ai`), Meta Demucs, SheetSage2, and [Apple MLX](https://github.com/ml-explore/mlx). Sister project to [nik1t7n/undertow](https://github.com/nik1t7n/undertow).

Released under the [MIT License](LICENSE).
