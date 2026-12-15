# Contributing to Overtone

Thanks for helping build Overtone. The project stays intentionally lightweight: zero `node_modules`, zero frontend bundler, and pure Python stdlib on the server.

## Local Setup

Requires **Python 3.10+** and **Node.js 20+** (for running JS tests). Optional `ffmpeg` enables MP3, M4A, FLAC, and MP4 export.

```bash
git clone https://github.com/nik1t7n/overtone.git
cd overtone
make soundfont   # optional (~31 MB GeneralUser-GS.sf2 for browser multi-samples)
make run         # http://127.0.0.1:23765
```

## Before Opening a PR

Run the full test suite and leak check:

```bash
make test
make check-leaks
```

All Python tests (`tests/test_*.py`), Song IR compaction checks, and zero-dependency JS tests (`tests/*.mjs`) must pass. Keep new code free of external dependencies unless strictly justified in the PR description.

## Commit Style (Conventional Commits)

We follow [Conventional Commits](https://www.conventionalcommits.org/) so the changelog and git history stay clean and readable:

```text
<type>(<scope>): <short imperative summary>
```

Common types:
- `feat` - new user-facing capability (`feat(skills): add synthwave SKILL.md playbook`)
- `fix` - bug fix (`fix(ui): constrain export menu height with internal scroll`)
- `perf` - measurable speed or memory improvement (`perf(export): parallelize offline SF2 mix render`)
- `docs` - README, architecture notes, or guides (`docs: add contributor guide`)
- `refactor` - internal cleanup with no behavior change
- `test` - adding or improving tests

Keep the subject line under 72 characters, use lowercase imperative mood, and add a short body explaining **why** whenever the reason is not obvious from the diff.

## High-Impact Areas to Contribute

- **Producer Skills (`skills/<name>/SKILL.md`):** Add genre or workflow playbooks (frontmatter `name`, `description`, `triggers` + concise musical recipes under 500 words).
- **Audio Backends (`workers/`):** Add adapters for local or hosted music models.
- **Browser DAW & DSP (`web/studio/`):** Improve SoundFont playback, instruments, Piano Roll ergonomics, or Master Bus effects.
