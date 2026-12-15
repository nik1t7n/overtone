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
