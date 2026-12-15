# Overtone Architecture & Engineering Decisions

This document explains why Overtone is built the way it is, including the real audio synchronization failures we measured and fixed while building the multi-layer pipeline.

## 1. Why One-Shot Prompt-to-MP3 Breaks Down

Prompt-to-MP3 generators behave like slot machines. Fixing a random seed steers global diffusion trajectories into a nearby neighborhood, yet every instrument and vocal phrase remains coupled inside a single pass. If you love a piano melody in bars 1-16 and ask for punchier drums or a new guitar line, the melody shifts too.

Overtone replaces the slot machine with an explicit **Song IR** (intermediate representation), a **Git-style commit/branch version tree**, and **layer-level locking**:

- **Editable note layers** store exact quantized/humanized note events, drum hits, instruments, lyrics, and per-layer `promptPhrase` cues.
- **Studio audio layers** store Demucs stems, ACE-Step Lego overdubs, Repaint spans, and Cover renders aligned to the same timeline.
- **Locking a layer** tells the AI producer and surgical patch engine to preserve that track verbatim while editing or regenerating everything else.

## 2. The Timing Sync Lesson (Why One-Pass Band Beats Naive Stem Stacking)

Our first multi-layer prototype tried to build a full band by taking a single melodic sketch in the Piano Roll and firing three parallel `ACE-Step 1.5 XL Base` Lego jobs (drums, bass, piano) over a bounced synth WAV.

When we measured onset cross-correlation between the generated stems and the reference melody, two bugs showed up:

1. **Bounce lead/tail offset (fixed in software):** `renderMix` originally added a `50 ms` lead-in and `2.5 s` reverb tail when bouncing the backing audio for Lego, shifting every generated layer early relative to bar 1. Removing the lead/tail for backing bounces (`renderMix({ lead: 0, tail: 0 })`) fixed the constant offset.
2. **Diffusion drift over sparse bare MIDI (fundamental model property):** Even with `0 ms` offset, conditioning `ACE-Step 1.5 Lego` on a single quiet solo-piano synth track with leading rests produced near-zero onset correlation (`xcorr = -0.008` on piano, `0.036` on bass). Without a percussive rhythmic anchor, each independent Lego pass invented its own groove and drifted apart.

### The Architecture That Actually Locks in Time

Overtone uses a **three-stage neural production pipeline** where every model does what it is physically best at:

1. **Melody & Harmony Sketch (`ACE Music V1 Flash` score-only or Piano Roll / Hum):** Fast 5-10s neural melody generation or direct drawing on a `0 ms` MIDI grid, previewed instantly through 37 WebAudio synths and 9 drum kits.
2. **One-Pass Synced Band -> Automatic 6-Stem Split (`render_to_stems`):** `ACE Music V1 Flash` renders the entire band in **one unified diffusion pass** conditioned on the exact ABC score and lyrics (~20s on M3 Ultra MLX). Every instrument is born in the same groove. `Demucs htdemucs_6s` immediately splits that render into 6 time-locked tracks (`Vocals`, `Drums`, `Bass`, `Guitar`, `Piano`, `Other`) and switches playback to `Studio` mode so the dry browser synth never clashes with the real mix.
3. **Surgical Overdubs, Repaints & Lyrics-Swap Covers (`ACE-Step 1.5 XL Base`):**
   - **Lego (`+ Layer`):** Adds one extra instrument or vocal layer *on top of the already-synced studio mix* (which now has real drums and bass, so Lego locks tightly in time).
   - **Repaint:** Regenerates only `[start_sec, end_sec]` with equal-power crossfades and loudness matching against surrounding untouched audio.
   - **Cover (`audio_cover_strength`):** Preserves the melody, phrasing, and groove of an uploaded track while swapping style or lyrics verbatim (~35s on M3 Ultra MLX).

## 3. Compact Song IR & Zero-Build Frontend

- **Compact Song IR (`server/prompt.py`):** Serializing verbose JSON note arrays burns context tokens on every producer turn. Overtone compacts note events into `[pitch, start, dur, vel]` tuples and caps long layers with bar summaries, cutting producer prompt payload size by **~60%** (`25,949 -> 10,471` chars on a 600-event song) while keeping every surgical edit exact.
- **Zero-Build Browser Studio (`web/`):** Plain ES modules, zero bundler, zero `node_modules`. Runs directly from `server/studio_server.py` with `ETag/304` validation.
- **One-Shot Audio Workers (`workers/`):** `stems_worker.py` and `acestep_worker.py` execute as fresh subprocesses serialized behind a single GPU lock (`_heavy`), loading weights, writing outputs, and exiting immediately so GPU memory returns to the OS between jobs.
- **Remote Workstation Streaming (`server/studio_server.py` + `server/sidecar.py`):** When running the UI on a laptop against a remote Mac Studio or Linux GPU box (for example over Tailscale), `sidecar.py` compresses 48 kHz float32 PCM streams to OGG/Opus (`11-16x` smaller), and `studio_server.py` decodes and LRU-caches assets locally.

## 4. Progressive Capability Tiers

Every backend is optional and discovered dynamically via `GET /api/vibe/capabilities`:

| Tier | Required Backend | What Unlocks |
|---|---|---|
| **Tier 0** | Python 3 stdlib + any LLM key/CLI | Full DAW (`Tracks \| Piano`), 37 synths, 9 drum kits, Git versions, MIDI/WAV/ABC export, AI Producer chat |
| **Tier 1** | + ACE Music V1 Flash | Neural melody composition (`abc: true`), one-pass full-band studio renders |
| **Tier 2** | + Demucs `htdemucs_6s` | Automatic 6-stem separation (`Vocals`, `Drums`, `Bass`, `Guitar`, `Piano`, `Other`) |
| **Tier 3** | + ACE-Step 1.5 XL Base | `+ Layer` (Lego overdubs), `Repaint` span edits, `Cover` with lyrics swap |
| **Tier 4** | + SheetSage2 | Hum-to-Melody microphone recording and `Extract Notes` audio-to-MIDI |
