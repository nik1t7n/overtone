#!/usr/bin/env python3
"""One-command setup for Overtone Deconstruct: a Python env with the ML stack, YourMT3 code and model weights.

  python3 scripts/setup_deconstruct.py                       # everything, defaults under ./data
  python3 scripts/setup_deconstruct.py --stages stems,chords # only some stages
  python3 scripts/setup_deconstruct.py --skip-download       # packages only, no weights
  python3 scripts/setup_deconstruct.py --check               # report what is installed, change nothing

Uses uv when it is on PATH (fast), else python3 -m venv + pip. Weights land in
<models-dir>/{bs-roformer,allin1,yourmt3,music-flamingo}; downloads run in parallel. At the end it prints the
.env lines that point the studio at this env. Nothing here depends on a particular machine or user.
"""
import argparse
import os
import shutil
import subprocess
import sys
import textwrap
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
STAGES = ("stems", "structure", "chords", "midi", "listener")
YOURMT3_SPACE = "mimbres/YourMT3"
YOURMT3_GIT = "https://huggingface.co/spaces/mimbres/YourMT3"
YOURMT3_EXP = "mc13_256_g4_all_v7_mt3f_sqr_rms_moe_wf4_n8k2_silu_rope_rp_b80_ps2"
FLAMINGO_ID = "nvidia/music-flamingo-2601-hf"

BASE = ["numpy", "scipy", "soundfile", "soxr", "pyyaml", "librosa", "torch", "torchaudio", "huggingface_hub"]
PACKAGES = {
    "stems": ["bs-roformer-infer==0.1.5", "ml_collections"],
    "structure": ["all-in-one-infer==3.1.0"],
    "chords": [],
    "midi": [],  # YourMT3+ runs in its own env (YOURMT3_PACKAGES); the main env only fetches its checkpoint
    "listener": ["transformers>=5", "accelerate"],
}
# YourMT3+'s T5 code needs transformers 4.x (its KV cache API), Music Flamingo needs 5.x: so MIDI gets a sibling
# env, venv-yourmt3, and the worker runs it as a subprocess (OVERTONE_DECONSTRUCT_YOURMT3_PYTHON).
YOURMT3_PACKAGES = ["transformers==4.45.1", "numpy<2", "torch", "torchaudio", "lightning>=2.2.1", "einops", "mido",
                    "deprecated", "mir_eval", "python-dotenv", "soundfile", "soxr", "scipy", "librosa", "wandb"]
YOURMT3_CHECK = "import lightning, einops, mido, torch, transformers; assert transformers.__version__.startswith('4.')"
IMPORT_CHECKS = {
    "stems": "import bs_roformer, ml_collections",
    "structure": "import allin1_infer",
    "chords": "import librosa, soundfile, numpy",
    "midi": "import soundfile, numpy",
    "listener": "from transformers import MusicFlamingoForConditionalGeneration, AutoProcessor",
}


def say(msg):
    print(msg, flush=True)


def run(cmd, env=None, cwd=None):
    say("  $ " + " ".join(str(c) for c in cmd))
    subprocess.run([str(c) for c in cmd], check=True, env=env, cwd=cwd)


def venv_python(venv):
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def ensure_venv(venv, python_version):
    py = venv_python(venv)
    if py.is_file():
        return py
    uv = shutil.which("uv")
    if uv:
        run([uv, "venv", "--python", python_version, venv])
    else:
        run([sys.executable, "-m", "venv", venv])
        run([py, "-m", "pip", "install", "--upgrade", "pip"])
    return py


def install(py, packages):
    uv = shutil.which("uv")
    if uv:
        run([uv, "pip", "install", "--python", py, *packages])
    else:
        run([py, "-m", "pip", "install", *packages])


def clone_yourmt3(repo_dir):
    if (repo_dir / "model_helper.py").is_file():
        say(f"  YourMT3 code already at {repo_dir}")
        return
    repo_dir.parent.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "GIT_LFS_SKIP_SMUDGE": "1"}  # code only; the one checkpoint we use is fetched below
    run(["git", "clone", "--depth", "1", YOURMT3_GIT, repo_dir], env=env)


# Each download runs inside the new env's Python, so it uses exactly the library versions the worker will use.
DOWNLOADS = {
    "stems": """
import bs_roformer, sys
ckpt, cfg = bs_roformer.ensure_model_assets(bs_roformer.DEFAULT_MODEL, models_dir=sys.argv[1] + "/bs-roformer", download_missing=True)
print("bs-roformer:", ckpt.name)
""",
    "structure": """
import sys
from huggingface_hub import hf_hub_download
from allin1_infer.models.loaders import NAME_TO_FILE
for f in NAME_TO_FILE.values():
    hf_hub_download(repo_id="taejunkim/allinone", filename=f, cache_dir=sys.argv[1] + "/allin1")
print("allin1: %d folds" % len(NAME_TO_FILE))
""",
    "midi": f"""
import os, sys
from pathlib import Path
from huggingface_hub import hf_hub_download
root = Path(sys.argv[1]) / "yourmt3"
dst = root / "logs" / "2024" / "{YOURMT3_EXP}" / "checkpoints" / "model.ckpt"
if not dst.is_file():
    p = hf_hub_download(repo_id="{YOURMT3_SPACE}", repo_type="space",
                        filename="amt/logs/2024/{YOURMT3_EXP}/checkpoints/model.ckpt", local_dir=str(root / ".dl"))
    dst.parent.mkdir(parents=True, exist_ok=True)
    os.replace(p, dst)
print("yourmt3:", dst.name, round(dst.stat().st_size / 2**20), "MB")
""",
    "listener": f"""
import sys
from huggingface_hub import snapshot_download
p = snapshot_download(repo_id="{FLAMINGO_ID}", local_dir=sys.argv[1] + "/music-flamingo")
print("music-flamingo:", p)
""",
}


def download(py, stage, models_dir):
    code = DOWNLOADS.get(stage)
    if not code:
        return stage, True, "no weights"
    r = subprocess.run([str(py), "-c", textwrap.dedent(code), str(models_dir)], capture_output=True, text=True)
    tail = (r.stdout.strip().splitlines() or [""])[-1] if r.returncode == 0 else (r.stderr.strip()[-600:])
    return stage, r.returncode == 0, tail


def _imports_ok(py, code):
    return py.is_file() and subprocess.run([str(py), "-c", code], capture_output=True).returncode == 0


def check(py, stages, models_dir, repo_dir, ymt3_py=None):
    ok = True
    say(f"\nPython: {py}")
    for s in stages:
        good = _imports_ok(py, IMPORT_CHECKS[s])
        say(f"  {'ok  ' if good else 'MISSING'} packages  {s}")
        ok &= good
    if "midi" in stages and ymt3_py is not None:
        good = _imports_ok(ymt3_py, YOURMT3_CHECK)
        say(f"  {'ok  ' if good else 'MISSING'} packages  midi env, transformers 4.x ({ymt3_py})")
        ok &= good
    weights = {
        "stems": models_dir / "bs-roformer",
        "structure": models_dir / "allin1",
        "midi": models_dir / "yourmt3",
        "listener": models_dir / "music-flamingo" / "config.json",
    }
    for s in stages:
        if s in weights:
            p = weights[s]
            good = p.is_file() or (p.is_dir() and any(p.rglob("*.*")))
            say(f"  {'ok  ' if good else 'MISSING'} weights   {s}  ({p})")
            ok &= good
    if "midi" in stages:
        good = (repo_dir / "model_helper.py").is_file()
        say(f"  {'ok  ' if good else 'MISSING'} code      YourMT3 ({repo_dir})")
        ok &= good
    has_ffmpeg = bool(shutil.which("ffmpeg"))
    say(f"  {'ok  ' if has_ffmpeg else 'note   '} ffmpeg    {'on PATH' if has_ffmpeg else 'not on PATH (WAV/FLAC/OGG still decode; MP3/M4A need ffmpeg)'}")
    return ok


def main(argv=None):
    p = argparse.ArgumentParser(description="Set up Overtone Deconstruct (ML env, YourMT3 code, model weights)")
    p.add_argument("--models-dir", default=os.environ.get("OVERTONE_DECONSTRUCT_MODELS_DIR") or str(REPO_ROOT / "data" / "deconstruct-models"))
    p.add_argument("--venv-dir", default=str(REPO_ROOT / "data" / "deconstruct-venv"))
    p.add_argument("--yourmt3-venv-dir", default=None, help="YourMT3+ env (default: venv-yourmt3 next to --venv-dir)")
    p.add_argument("--yourmt3-dir", default=os.environ.get("OVERTONE_DECONSTRUCT_YOURMT3_DIR"))
    p.add_argument("--stages", default="all", help="all, or a comma list of: " + ",".join(STAGES))
    p.add_argument("--python", default="3.12", help="Python version for uv (default 3.12)")
    p.add_argument("--with-demucs", action="store_true", help="also install Demucs, for OVERTONE_DECONSTRUCT_STEMS=demucs")
    p.add_argument("--skip-download", action="store_true", help="install packages only, no model weights")
    p.add_argument("--check", action="store_true", help="only report what is installed")
    a = p.parse_args(argv)

    stages = list(STAGES) if a.stages.strip() == "all" else [s.strip() for s in a.stages.split(",") if s.strip()]
    bad = [s for s in stages if s not in STAGES]
    if bad:
        p.error(f"unknown stages {bad}; choose from {', '.join(STAGES)}")
    models_dir = Path(a.models_dir).expanduser().resolve()
    venv = Path(a.venv_dir).expanduser().resolve()
    repo_dir = Path(a.yourmt3_dir).expanduser().resolve() if a.yourmt3_dir else models_dir.parent / "repos" / "YourMT3"
    py = venv_python(venv)
    ymt3_venv = Path(a.yourmt3_venv_dir).expanduser().resolve() if a.yourmt3_venv_dir else venv.parent / "venv-yourmt3"
    ymt3_py = venv_python(ymt3_venv)

    if a.check:
        return 0 if check(py, stages, models_dir, repo_dir, ymt3_py) else 1

    say(f"1/4 Python env at {venv}")
    py = ensure_venv(venv, a.python)
    say("2/4 Packages")
    pkgs = list(BASE)
    for s in stages:
        pkgs += [x for x in PACKAGES[s] if x not in pkgs]
    if a.with_demucs:
        pkgs.append("demucs")
    install(py, pkgs)
    if "midi" in stages:
        say(f"3/4 YourMT3+ env at {ymt3_venv} (transformers 4.45.1) and its code")
        ymt3_py = ensure_venv(ymt3_venv, a.python)
        install(ymt3_py, YOURMT3_PACKAGES)
        clone_yourmt3(repo_dir)
    else:
        say("3/4 YourMT3 code: skipped (midi stage not selected)")

    if a.skip_download:
        say("4/4 Weights: skipped (--skip-download)")
    else:
        say(f"4/4 Weights into {models_dir} (in parallel)")
        models_dir.mkdir(parents=True, exist_ok=True)
        todo = [s for s in stages if s in DOWNLOADS]
        failed = []
        with ThreadPoolExecutor(max(1, len(todo))) as pool:
            for stage, good, msg in pool.map(lambda s: download(py, s, models_dir), todo):
                say(f"  {'ok' if good else 'FAILED'} {stage}: {msg}")
                if not good:
                    failed.append(stage)
        if failed:
            say(f"\nDownloads failed for: {', '.join(failed)}. Fix the error above and rerun; finished files are kept.")
            return 1

    ok = check(py, stages, models_dir, repo_dir, ymt3_py)
    say("\nAdd these lines to .env:\n")
    say(f"OVERTONE_DECONSTRUCT_PYTHON={py}")
    say(f"OVERTONE_DECONSTRUCT_MODELS_DIR={models_dir}")
    if "midi" in stages:
        say(f"OVERTONE_DECONSTRUCT_YOURMT3_DIR={repo_dir}")
        say(f"OVERTONE_DECONSTRUCT_YOURMT3_PYTHON={ymt3_py}")
    off = [s for s in STAGES if s not in stages]
    for s in off:
        say(f"OVERTONE_DECONSTRUCT_{s.upper()}=off")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
