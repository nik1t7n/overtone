# Setting Up Local Audio Backends

Overtone runs immediately in **Tier 0 (Standalone)** with zero model downloads: just run `make run`. Whenever you want local neural audio rendering, stem splitting, Lego overdubs, covers, or transcription, enable any combination of the tiers below.

All paths are configured via `.env` (see [.env.example](../.env.example)).

## Tier 0: AI Producer LLM (Zero Audio Models)

Overtone's AI Producer works with any of 5 providers (pure Python stdlib, no SDK installs required):

| Provider | Environment Variables | Notes |
|---|---|---|
| **Anthropic API** | `ANTHROPIC_API_KEY` | Default `claude-sonnet-4-5`, override via `OVERTONE_LLM_MODEL` |
| **OpenAI / OpenRouter / Ollama / MLX** | `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Works with any OpenAI-compatible `/chat/completions` endpoint; API key optional for `localhost` |
| **Google Gemini API** | `GEMINI_API_KEY` | Default `gemini-2.5-pro`, override via `OVERTONE_LLM_MODEL` |
| **Claude CLI** | `OVERTONE_LLM_PROVIDER=claude-cli` | Uses local `claude` CLI in `PATH` with `--tools ""` |
| **Codex CLI** | `OVERTONE_LLM_PROVIDER=codex-cli` | Uses local `codex` CLI in `PATH` |

If `OVERTONE_LLM_PROVIDER` is unset, Overtone auto-detects in order: `anthropic` -> `openai` -> `gemini` -> `claude-cli` -> `codex-cli`.

## Tier 1: ACE Music V1 Flash (Melody + Full-Band Renders)

Install and start [ACE Music](https://acemusic.ai/) (MLX 4-bit on Apple Silicon takes ~10-12 GiB unified memory and renders 40s audio in ~20s on M3 Ultra):

```bash
acemusic service start --models /path/to/models --out /path/to/songs --backend mlx --bits 4 --port 23764
```

Point Overtone directly at ACE Music (without sidecar):

```env
OVERTONE_ACEMUSIC_URL=http://127.0.0.1:23764
```

Or run `server/sidecar.py` in front of it to unlock Tiers 2-4 and Opus streaming.

## Tier 2: Demucs 6-Stem Split (`htdemucs_6s`)

Create a Python environment with `demucs`, `soundfile`, `soxr`, and `torch`, then configure `.env`:

```env
OVERTONE_SONGS_DIR=/path/to/songs
OVERTONE_DEMUCS_PYTHON=/path/to/demucs-venv/bin/python
# Optional: offline weights folder (otherwise Demucs downloads htdemucs_6s on first split)
OVERTONE_DEMUCS_WEIGHTS=/path/to/demucs-weights
```

Each split runs as a one-shot process (`workers/stems_worker.py`) and exits immediately after writing the 6 OGG/Opus stems (~3.7s for 52s of audio on Apple Silicon MPS).

## Tier 3: ACE-Step 1.5 XL Base (Lego, Repaint, Lyrics Cover)

Clone [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5), download the `acestep-v15-xl-base`, `vae`, and `Qwen3-Embedding-0.6B` checkpoints under `<root>/checkpoints/`, and point `.env` at it:

```env
OVERTONE_ACESTEP_ROOT=/path/to/acestep-15
OVERTONE_ACESTEP_PYTHON=/path/to/acestep-15/ACE-Step-1.5/.venv/bin/python
```

`workers/acestep_worker.py` uses native MLX DiT + MLX VAE on Apple Silicon (or PyTorch CUDA on Linux) and supports:
- `lego` (`+ Layer` over an existing studio mix)
- `repaint` (time-span regeneration with equal-power crossfades)
- `cover` (melody-preserving style/lyrics-swap cover via `audio_cover_strength`)

## Tier 4: SheetSage2 (Hum-to-Melody & Extract Notes)

Install SheetSage2 in a Python venv and configure:

```env
OVERTONE_SHEETSAGE_DIR=/path/to/sheetsage2
OVERTONE_SHEETSAGE_PYTHON=/path/to/sheetsage2/.venv/bin/python
```

## Tier 5: Deconstruct (Music Reverse-Engineering)

Drop any MP3, WAV, FLAC, OGG, M4A or AIFF track (up to 80 MB) into the studio and get it back as a living project: six synced stems you can mute, solo and run through FX, the beat grid and sections, chords per bar, editable MIDI layers, and a Musical X-Ray that explains why the track hits. The Producer reads the X-Ray, and one click saves the track's DNA into `knowledge/breakdowns/` so its craft can inspire future original songs.

One command sets it up on the sidecar host:

```bash
make setup-deconstruct
```

It builds a dedicated Python environment and downloads the weights under `data/deconstruct-models/`. Then point the sidecar at that Python:

```env
OVERTONE_DECONSTRUCT_PYTHON=/path/to/deconstruct-venv/bin/python
```

### The five-stage pipeline

Every stage is an independent block (`workers/deconstruct/`), run one job at a time in a fresh process (`workers/deconstruct_worker.py`) that exits when it is done, so no model stays in memory between jobs.

| Stage | Default engine | What it gives | Variable (choices) |
|---|---|---|---|
| Stems | **BS-RoFormer-SW** | 6 stems: vocals, drums, bass, guitar, piano, other (48 kHz) | `OVERTONE_DECONSTRUCT_STEMS` (`bs-roformer`, `demucs`, `off`) |
| Structure | **All-In-One** | BPM, beats, downbeats, functional sections | `OVERTONE_DECONSTRUCT_STRUCTURE` (`allin1`, `librosa`, `off`) |
| Chords | **Chroma + Viterbi** | key, chords per bar, energy per stem | `OVERTONE_DECONSTRUCT_CHORDS` (`chroma`, `off`) |
| MIDI | **YourMT3+** | multi-instrument MIDI layers on the beat grid | `OVERTONE_DECONSTRUCT_MIDI` (`yourmt3`, `off`) |
| Listener | **NVIDIA Music Flamingo 8B** | the X-Ray: summary, why it hits, instrumentation, arrangement arc, production secrets, moods, genre | `OVERTONE_DECONSTRUCT_LISTENER` (`music-flamingo`, `off`) |

A request can override any stage (`stems=demucs`, `listener=off`, ...). `OVERTONE_DECONSTRUCT_DEVICE` picks `mps`, `cuda` or `cpu` (default `auto`), `OVERTONE_DECONSTRUCT_MODELS_DIR` moves the weights and `OVERTONE_DECONSTRUCT_YOURMT3_DIR` points at a YourMT3 checkout.

### No silent fallbacks

What you configure is what runs. A stage that fails stops the job with its error and the stage name. Stems never fall back: Demucs runs only when you choose `demucs`. With `OVERTONE_DECONSTRUCT_ALLOW_FALLBACK=1` a structure, MIDI or listener stage may switch to its lighter engine, and every such switch is recorded as `{stage, from, to, reason}` in the job progress, the result, the studio UI and the Producer's view of the track. `models_used` always names the engine each stage really ran.

### API

| Route | Purpose |
|---|---|
| `POST /api/vibe/deconstruct` | multipart (`audio` or `file`), a raw audio body, or JSON `{audio_b64, filename, title, stages}`; answers `202` at once |
| `GET /api/vibe/jobs/<id>` | live `progress` per stage, then `ready` with stem URLs and a summary, or `error` |
| `POST /api/vibe/jobs/<id>/cancel` | stops a queued or running job |
| `GET /api/vibe/deconstruct/<id>/xray` | the full X-Ray JSON |
| `GET /api/vibe/deconstruct/<id>/dna` | the DNA breakdown as Markdown |
| `GET /api/vibe/deconstruct/<id>/stems/<name>` | a stem as Opus (`?format=flac` for lossless) |
| `POST /api/references/save` | saves DNA into `knowledge/breakdowns/<slug>.md` (works with or without the sidecar) |

The studio server streams large uploads straight to the sidecar and caches finished stems in RAM with range requests, like the other stems.

## Two-Machine Setup (Laptop UI + Remote GPU / Mac Studio)

Run the audio engines and sidecar on your workstation:

```bash
# On Mac Studio / GPU server
OVERTONE_SIDECAR_HOST=0.0.0.0 OVERTONE_SIDECAR_PORT=23766 make sidecar
```

Run only the lightweight UI + LLM server on your laptop (zero local ML models, Opus-compressed audio streaming):

```bash
# On laptop
OVERTONE_SIDECAR_URL=http://<workstation-ip>:23766 make run
```
