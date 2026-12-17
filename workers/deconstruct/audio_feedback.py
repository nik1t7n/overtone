"""Tsumugi-inspired audio-feedback MIDI post-processing for deconstructed stems.

Refines raw Automatic Music Transcription (AMT) notes against the actual stem WAV
energy envelope:
  1. Reconnects falsely split sustained notes when stem energy stays active across a short gap.
  2. Prunes hallucinated ghost notes where actual stem energy falls below a dB floor.
  3. Quantizes micro-jitter onto the 16th-note grid while preserving triplets and rubato/swing.
  4. Calibrates MIDI velocity from real stem RMS energy and estimates stereo pan / width / double-tracking.

Pure Python 3 standard library implementation with optional numpy acceleration when installed.
"""
import io
import math
import struct
from pathlib import Path

try:
    import numpy as _np
except ImportError:  # pragma: no cover - pure stdlib path works identically
    _np = None

_EPS = 1e-12
_VEL_MIN = 28
_VEL_MAX = 122
_VEL_FLOOR_DB = -42.0


def _read_wav_bytes(wav_path_or_bytes):
    """Return raw WAV bytes from a Path, path string, bytes-like object, or readable stream."""
    if isinstance(wav_path_or_bytes, (bytes, bytearray, memoryview)):
        return bytes(wav_path_or_bytes)
    if hasattr(wav_path_or_bytes, "read"):
        return wav_path_or_bytes.read()
    return Path(wav_path_or_bytes).read_bytes()


def _parse_wav_samples(data):
    """Decode PCM (8/16/24/32-bit int) or IEEE float (32/64-bit) WAV into (left, right, sr, channels).

    Returns numpy float32 arrays when numpy is available, otherwise Python lists of floats.
    """
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("not a valid RIFF/WAVE file")

    pos = 12
    fmt_tag = None
    channels = 0
    sample_rate = 0
    bits_per_sample = 0
    pcm_data = None

    while pos + 8 <= len(data):
        chunk_id = data[pos:pos + 4]
        chunk_size = struct.unpack_from("<I", data, pos + 4)[0]
        body_start = pos + 8
        body_end = min(len(data), body_start + chunk_size)
        if chunk_id == b"fmt " and body_end - body_start >= 16:
            fmt_tag, channels, sample_rate, _, _, bits_per_sample = struct.unpack_from(
                "<HHIIHH", data, body_start
            )
            if fmt_tag == 0xFFFE and body_end - body_start >= 40:
                # WAVE_FORMAT_EXTENSIBLE: subformat GUID starts at offset 24; first 2 bytes hold PCM (1) or IEEE float (3).
                fmt_tag = struct.unpack_from("<H", data, body_start + 24)[0]
        elif chunk_id == b"data":
            pcm_data = data[body_start:body_end]
        pos = body_start + chunk_size + (chunk_size & 1)

    if fmt_tag not in (1, 3) or channels <= 0 or sample_rate <= 0 or pcm_data is None:
        raise ValueError(f"unsupported or incomplete WAV format (tag={fmt_tag}, ch={channels}, sr={sample_rate})")

    bytes_per_sample = bits_per_sample // 8
    frame_stride = bytes_per_sample * channels
    if bytes_per_sample <= 0 or frame_stride <= 0:
        raise ValueError(f"invalid WAV bit depth: {bits_per_sample}")
    num_frames = len(pcm_data) // frame_stride
    usable = pcm_data[: num_frames * frame_stride]

    if _np is not None:
        arr = _decode_samples_numpy(usable, fmt_tag, bits_per_sample, channels, num_frames)
        if channels == 1:
            left = arr[:, 0]
            right = left
        else:
            left = arr[:, 0]
            right = arr[:, 1]
        return left, right, int(sample_rate), int(channels), int(num_frames)

    left, right = _decode_samples_stdlib(usable, fmt_tag, bits_per_sample, channels, num_frames)
    return left, right, int(sample_rate), int(channels), int(num_frames)


def _decode_samples_numpy(usable, fmt_tag, bits_per_sample, channels, num_frames):
    if num_frames == 0:
        return _np.zeros((0, channels), dtype=_np.float32)
    if fmt_tag == 3 and bits_per_sample == 32:
        raw = _np.frombuffer(usable, dtype="<f4").astype(_np.float32, copy=False)
    elif fmt_tag == 3 and bits_per_sample == 64:
        raw = _np.frombuffer(usable, dtype="<f8").astype(_np.float32)
    elif fmt_tag == 1 and bits_per_sample == 16:
        raw = _np.frombuffer(usable, dtype="<i2").astype(_np.float32) / 32768.0
    elif fmt_tag == 1 and bits_per_sample == 32:
        raw = _np.frombuffer(usable, dtype="<i4").astype(_np.float32) / 2147483648.0
    elif fmt_tag == 1 and bits_per_sample == 8:
        raw = (_np.frombuffer(usable, dtype=_np.uint8).astype(_np.float32) - 128.0) / 128.0
    elif fmt_tag == 1 and bits_per_sample == 24:
        b = _np.frombuffer(usable, dtype=_np.uint8).reshape(-1, 3)
        val = (b[:, 0].astype(_np.int32)
               | (b[:, 1].astype(_np.int32) << 8)
               | (b[:, 2].astype(_np.int32) << 16))
        val = _np.where(val >= 0x800000, val - 0x1000000, val)
        raw = val.astype(_np.float32) / 8388608.0
    else:
        raise ValueError(f"unsupported WAV bit depth {bits_per_sample} for format {fmt_tag}")
    return raw.reshape(num_frames, channels)


def _decode_samples_stdlib(usable, fmt_tag, bits_per_sample, channels, num_frames):
    if num_frames == 0:
        return [], []
    total = num_frames * channels
    if fmt_tag == 3 and bits_per_sample == 32:
        vals = struct.unpack(f"<{total}f", usable)
    elif fmt_tag == 3 and bits_per_sample == 64:
        vals = struct.unpack(f"<{total}d", usable)
    elif fmt_tag == 1 and bits_per_sample == 16:
        vals = [v / 32768.0 for v in struct.unpack(f"<{total}h", usable)]
    elif fmt_tag == 1 and bits_per_sample == 32:
        vals = [v / 2147483648.0 for v in struct.unpack(f"<{total}i", usable)]
    elif fmt_tag == 1 and bits_per_sample == 8:
        vals = [(v - 128.0) / 128.0 for v in usable]
    elif fmt_tag == 1 and bits_per_sample == 24:
        vals = []
        for idx in range(0, len(usable), 3):
            v = usable[idx] | (usable[idx + 1] << 8) | (usable[idx + 2] << 16)
            if v >= 0x800000:
                v -= 0x1000000
            vals.append(v / 8388608.0)
    else:
        raise ValueError(f"unsupported WAV bit depth {bits_per_sample} for format {fmt_tag}")

    if channels == 1:
        left = list(vals)
        return left, list(left)
    left = [float(vals[i * channels]) for i in range(num_frames)]
    right = [float(vals[i * channels + 1]) for i in range(num_frames)]
    return left, right


def extract_stem_envelope(wav_path_or_bytes, hop_ms=10.0):
    """Extract frame-by-frame RMS energy (mono, left, right, side) and peak RMS from a WAV stem."""
    hop_ms = max(1.0, float(hop_ms))
    data = _read_wav_bytes(wav_path_or_bytes)
    left, right, sr, channels, num_samples = _parse_wav_samples(data)
    hop_samples = max(1, int(round(sr * hop_ms / 1000.0)))
    hop_sec = hop_samples / float(sr)
    duration_sec = num_samples / float(sr)

    if num_samples == 0:
        return {
            "sample_rate": sr,
            "channels": channels,
            "duration_sec": 0.0,
            "hop_ms": hop_ms,
            "hop_sec": hop_sec,
            "num_frames": 0,
            "mono": [],
            "left": [],
            "right": [],
            "side": [],
            "peak_rms": 0.0,
            "peak_left": 0.0,
            "peak_right": 0.0,
        }

    if _np is not None and isinstance(left, _np.ndarray):
        n_full = num_samples // hop_samples
        rem = num_samples - n_full * hop_samples
        if n_full > 0:
            l_blocks = left[: n_full * hop_samples].reshape(n_full, hop_samples)
            r_blocks = right[: n_full * hop_samples].reshape(n_full, hop_samples)
            m_blocks = 0.5 * (l_blocks + r_blocks)
            s_blocks = 0.5 * (l_blocks - r_blocks)
            left_rms = _np.sqrt(_np.mean(l_blocks * l_blocks, axis=1)).tolist()
            right_rms = _np.sqrt(_np.mean(r_blocks * r_blocks, axis=1)).tolist()
            mono_rms = _np.sqrt(_np.mean(m_blocks * m_blocks, axis=1)).tolist()
            side_rms = _np.sqrt(_np.mean(s_blocks * s_blocks, axis=1)).tolist()
        else:
            left_rms, right_rms, mono_rms, side_rms = [], [], [], []
        if rem > 0:
            lt = left[n_full * hop_samples:]
            rt = right[n_full * hop_samples:]
            mt = 0.5 * (lt + rt)
            st = 0.5 * (lt - rt)
            left_rms.append(float(_np.sqrt(_np.mean(lt * lt))))
            right_rms.append(float(_np.sqrt(_np.mean(rt * rt))))
            mono_rms.append(float(_np.sqrt(_np.mean(mt * mt))))
            side_rms.append(float(_np.sqrt(_np.mean(st * st))))
    else:
        left_rms, right_rms, mono_rms, side_rms = [], [], [], []
        for start in range(0, num_samples, hop_samples):
            end = min(num_samples, start + hop_samples)
            count = end - start
            sum_l = 0.0
            sum_r = 0.0
            sum_m = 0.0
            sum_s = 0.0
            for i in range(start, end):
                lv = left[i]
                rv = right[i]
                mv = 0.5 * (lv + rv)
                sv = 0.5 * (lv - rv)
                sum_l += lv * lv
                sum_r += rv * rv
                sum_m += mv * mv
                sum_s += sv * sv
            inv = 1.0 / count
            left_rms.append(math.sqrt(sum_l * inv))
            right_rms.append(math.sqrt(sum_r * inv))
            mono_rms.append(math.sqrt(sum_m * inv))
            side_rms.append(math.sqrt(sum_s * inv))

    peak_rms = max(mono_rms) if mono_rms else 0.0
    peak_left = max(left_rms) if left_rms else 0.0
    peak_right = max(right_rms) if right_rms else 0.0
    return {
        "sample_rate": sr,
        "channels": channels,
        "duration_sec": duration_sec,
        "hop_ms": hop_ms,
        "hop_sec": hop_sec,
        "num_frames": len(mono_rms),
        "mono": mono_rms,
        "left": left_rms,
        "right": right_rms,
        "side": side_rms,
        "peak_rms": float(peak_rms),
        "peak_left": float(peak_left),
        "peak_right": float(peak_right),
    }


# ---------------------------------------------------------------------------- note schema adapters

def _note_times(note):
    """Read (onset_sec, offset_sec) from onset/offset, start/end, or start/dur notes."""
    if "onset" in note:
        on = float(note["onset"])
        if "offset" in note:
            off = float(note["offset"])
        else:
            off = on + float(note.get("dur", 0.05))
        return on, max(on, off)
    on = float(note.get("start", 0.0))
    if "end" in note:
        off = float(note["end"])
    elif "dur" in note:
        off = on + float(note["dur"])
    else:
        off = on + 0.05
    return on, max(on, off)


def _with_times(note, onset, offset):
    out = dict(note)
    onset = max(0.0, float(onset))
    offset = max(onset + 1e-4, float(offset))
    if "onset" in out:
        out["onset"] = round(onset, 6)
        if "offset" in out or "dur" not in out:
            out["offset"] = round(offset, 6)
        if "dur" in out:
            out["dur"] = round(offset - onset, 6)
    elif "end" in out:
        out["start"] = round(onset, 6)
        out["end"] = round(offset, 6)
    else:
        out["start"] = round(onset, 6)
        out["dur"] = round(offset - onset, 6)
    return out


def _note_vel(note):
    if "velocity" in note:
        return int(note["velocity"])
    if "vel" in note:
        return int(note["vel"])
    return 96


def _with_vel(note, vel):
    out = dict(note)
    v = int(max(1, min(127, round(vel))))
    if "vel" in out and "velocity" not in out:
        out["vel"] = v
    elif "velocity" in out and "vel" not in out:
        out["velocity"] = v
    elif "vel" in out and "velocity" in out:
        out["vel"] = v
        out["velocity"] = v
    else:
        out["velocity" if "onset" in out else "vel"] = v
    return out


def _envelope_hop_sec(envelope):
    if "hop_sec" in envelope and float(envelope["hop_sec"]) > 0:
        return float(envelope["hop_sec"])
    return max(0.001, float(envelope.get("hop_ms", 10.0)) / 1000.0)


def _window_rms(frames, hop_sec, start_s, end_s):
    """RMS energy across envelope frames overlapping [start_s, end_s]."""
    n = len(frames)
    if n == 0:
        return 0.0
    if end_s <= start_s:
        idx = min(n - 1, max(0, int(round(start_s / hop_sec))))
        return float(frames[idx])
    i0 = max(0, int(math.floor(start_s / hop_sec)))
    i1 = min(n, max(i0 + 1, int(math.ceil(end_s / hop_sec))))
    if i0 >= n:
        return 0.0
    seg = frames[i0:i1]
    if not seg:
        return 0.0
    return math.sqrt(sum(v * v for v in seg) / len(seg))


def _window_min(frames, hop_sec, start_s, end_s):
    """Minimum RMS energy across envelope frames inside [start_s, end_s]."""
    n = len(frames)
    if n == 0:
        return 0.0
    if end_s <= start_s:
        idx = min(n - 1, max(0, int(round(start_s / hop_sec))))
        return float(frames[idx])
    i0 = max(0, int(math.floor(start_s / hop_sec)))
    i1 = min(n, max(i0 + 1, int(math.ceil(end_s / hop_sec))))
    if i0 >= n:
        return 0.0
    seg = frames[i0:i1]
    return float(min(seg)) if seg else 0.0


# ---------------------------------------------------------------------------- Stage 1: Reconnect split notes

def reconnect_split_notes(notes, envelope, max_gap_s=0.08, sustain_ratio=0.35):
    """Merge fragmented same-pitch notes separated by < max_gap_s when stem audio sustains across the gap."""
    if not notes:
        return [], 0

    mono = envelope.get("mono") or []
    hop_sec = _envelope_hop_sec(envelope)
    max_gap_s = max(0.0, float(max_gap_s))
    sustain_ratio = max(0.0, float(sustain_ratio))

    # Keep drum notes untouched while grouping pitched notes by MIDI pitch.
    drum_notes = []
    by_pitch = {}
    for n in notes:
        if n.get("is_drum"):
            drum_notes.append(dict(n))
            continue
        pitch = int(n.get("pitch", 0))
        by_pitch.setdefault(pitch, []).append(dict(n))

    merged_all = list(drum_notes)
    reconnected = 0

    for pitch, group in by_pitch.items():
        group.sort(key=lambda x: _note_times(x)[0])
        acc = [group[0]]
        for cur in group[1:]:
            prev = acc[-1]
            p_on, p_off = _note_times(prev)
            c_on, c_off = _note_times(cur)
            gap = c_on - p_off

            if -1e-6 <= gap < max_gap_s:
                gap_start = min(p_off, c_on)
                gap_end = max(p_off, c_on)
                if gap_end - gap_start < hop_sec:
                    mid_t = 0.5 * (gap_start + gap_end)
                    gap_floor = _window_min(mono, hop_sec, mid_t - 0.5 * hop_sec, mid_t + 0.5 * hop_sec)
                else:
                    gap_floor = _window_min(mono, hop_sec, gap_start, gap_end)

                tail_span = min(0.08, max(hop_sec, p_off - p_on))
                head_span = min(0.08, max(hop_sec, c_off - c_on))
                prev_ref = _window_rms(mono, hop_sec, max(p_on, p_off - tail_span), p_off)
                cur_ref = _window_rms(mono, hop_sec, c_on, min(c_off, c_on + head_span))
                ref_rms = 0.5 * (prev_ref + cur_ref)

                if ref_rms > _EPS and gap_floor >= sustain_ratio * ref_rms:
                    combined = _with_times(prev, p_on, max(p_off, c_off))
                    combined = _with_vel(combined, max(_note_vel(prev), _note_vel(cur)))
                    acc[-1] = combined
                    reconnected += 1
                    continue
            acc.append(cur)
        merged_all.extend(acc)

    merged_all.sort(key=lambda x: (_note_times(x)[0], int(x.get("pitch", 0))))
    return merged_all, reconnected


# ---------------------------------------------------------------------------- Stage 2: Prune ghost notes

def prune_ghost_notes(notes, envelope, floor_db=-40.0):
    """Remove hallucinated notes whose stem audio energy lies below floor_db relative to stem peak."""
    if not notes:
        return [], 0

    mono = envelope.get("mono") or []
    hop_sec = _envelope_hop_sec(envelope)
    peak_rms = float(envelope.get("peak_rms") or (max(mono) if mono else 0.0))

    if peak_rms <= _EPS or not mono:
        return [], len(notes)

    threshold = peak_rms * (10.0 ** (float(floor_db) / 20.0))
    kept = []
    pruned = 0

    for n in notes:
        on, off = _note_times(n)
        win_rms = _window_rms(mono, hop_sec, on, off)
        onset_end = min(max(off, on + hop_sec), on + 0.05)
        attack_rms = _window_rms(mono, hop_sec, on, onset_end)
        energy = max(win_rms, attack_rms)
        if energy < threshold:
            pruned += 1
        else:
            kept.append(dict(n))

    return kept, pruned


# ---------------------------------------------------------------------------- Stage 3: Rubato-safe quantize

def rubato_safe_quantize(notes, bpm, max_snap_ratio=0.18, triplet_tolerance=0.08):
    """Snap micro-jitter (< max_snap_ratio of a 16th note) to the 16th grid while keeping triplets and rubato.

    Inspects local timing spread across neighboring notes within +-2 beats so expressive rubato passages
    stay organic, and explicitly protects 1/3-beat triplets (1/3 and 2/3 of a beat).
    """
    if not notes or float(bpm) <= 0:
        return [dict(n) for n in (notes or [])], 0

    beat_sec = 60.0 / float(bpm)
    step16_sec = beat_sec / 4.0
    max_snap_ratio = max(0.0, float(max_snap_ratio))
    triplet_tol_beats = max(0.0, float(triplet_tolerance)) / 3.0  # fraction of a 1/3-beat triplet step

    parsed = []
    for idx, n in enumerate(notes):
        on, off = _note_times(n)
        beat = on / beat_sec
        nearest_16th_idx = round(beat * 4.0)
        nearest_16th_beat = nearest_16th_idx / 4.0
        err_16th_ratio = abs(beat - nearest_16th_beat) * 4.0  # in units of 16th-note steps (0..0.5)

        frac = beat - math.floor(beat)
        dist_triplet = min(abs(frac - (1.0 / 3.0)), abs(frac - (2.0 / 3.0)))
        dist_16th_beats = abs(beat - nearest_16th_beat)
        is_triplet = (dist_triplet <= triplet_tol_beats) and (dist_triplet < dist_16th_beats)

        parsed.append({
            "idx": idx,
            "note": n,
            "on": on,
            "off": off,
            "beat": beat,
            "nearest_16th_sec": max(0.0, nearest_16th_idx * step16_sec),
            "err_16th_ratio": err_16th_ratio,
            "is_triplet": is_triplet,
        })

    # Inspect local timing spread (excluding intentional triplets) to detect rubato phrases.
    out = []
    quantized = 0

    for item in parsed:
        n = item["note"]
        if item["is_triplet"]:
            out.append(dict(n))
            continue

        # Local timing spread among non-triplet neighbors within +-2 beats.
        b0 = item["beat"]
        local_errs = [
            other["err_16th_ratio"]
            for other in parsed
            if not other["is_triplet"] and abs(other["beat"] - b0) <= 2.0
        ]
        in_rubato_phrase = False
        if len(local_errs) >= 4:
            sorted_errs = sorted(local_errs)
            median_err = sorted_errs[len(sorted_errs) // 2]
            if median_err > max_snap_ratio * 1.25:
                in_rubato_phrase = True

        if not in_rubato_phrase and item["err_16th_ratio"] < max_snap_ratio:
            target_on = item["nearest_16th_sec"]
            if abs(target_on - item["on"]) > 1e-6:
                dur = max(1e-4, item["off"] - item["on"])
                out.append(_with_times(n, target_on, target_on + dur))
                quantized += 1
            else:
                out.append(dict(n))
        else:
            out.append(dict(n))

    out.sort(key=lambda x: (_note_times(x)[0], int(x.get("pitch", 0))))
    return out, quantized


# ---------------------------------------------------------------------------- Stage 4: Velocity & Stereo Pan

def _analyze_stereo_field(envelope):
    """Compute pan (-1..+1), stereo_width (0..1), and double_tracked flag from stem L/R/side envelopes."""
    left = envelope.get("left") or envelope.get("mono") or []
    right = envelope.get("right") or envelope.get("mono") or []
    mono = envelope.get("mono") or []
    side = envelope.get("side")

    n = min(len(left), len(right))
    if n == 0:
        return {"pan": 0.0, "stereo_width": 0.0, "double_tracked": False}

    peak_lr = max(max(left[:n]), max(right[:n]))
    if peak_lr <= _EPS:
        return {"pan": 0.0, "stereo_width": 0.0, "double_tracked": False}

    active_thresh = peak_lr * 0.05
    act_l = []
    act_r = []
    act_m = []
    act_s = []
    for i in range(n):
        lv = float(left[i])
        rv = float(right[i])
        if max(lv, rv) >= active_thresh:
            act_l.append(lv)
            act_r.append(rv)
            act_m.append(float(mono[i]) if i < len(mono) else 0.5 * (lv + rv))
            if side is not None and i < len(side):
                act_s.append(float(side[i]))

    if not act_l:
        return {"pan": 0.0, "stereo_width": 0.0, "double_tracked": False}

    e_l = math.sqrt(sum(v * v for v in act_l) / len(act_l))
    e_r = math.sqrt(sum(v * v for v in act_r) / len(act_r))
    pan = (e_r - e_l) / max(e_r + e_l, _EPS)
    pan = max(-1.0, min(1.0, pan))

    # Envelope divergence across active frames.
    lr_diff_ratio = sum(abs(lv - rv) / max(lv + rv, _EPS) for lv, rv in zip(act_l, act_r)) / len(act_l)

    # Pearson correlation between L and R envelopes.
    mean_l = sum(act_l) / len(act_l)
    mean_r = sum(act_r) / len(act_r)
    cov = sum((lv - mean_l) * (rv - mean_r) for lv, rv in zip(act_l, act_r))
    var_l = sum((lv - mean_l) ** 2 for lv in act_l)
    var_r = sum((rv - mean_r) ** 2 for rv in act_r)
    if var_l > _EPS and var_r > _EPS:
        corr_lr = cov / math.sqrt(var_l * var_r)
    else:
        corr_lr = 1.0 if abs(e_l - e_r) <= 0.05 * max(e_l, e_r, _EPS) else 0.0

    if act_s:
        e_m = math.sqrt(sum(v * v for v in act_m) / len(act_m))
        e_s = math.sqrt(sum(v * v for v in act_s) / len(act_s))
        ms_width = min(1.0, e_s / max(e_m, _EPS))
        stereo_width = min(1.0, max(ms_width, lr_diff_ratio))
    else:
        stereo_width = min(1.0, max(lr_diff_ratio, 0.5 * (1.0 - max(0.0, corr_lr))))

    balance_ratio = min(e_l, e_r) / max(e_l, e_r, _EPS)
    double_tracked = bool(
        abs(pan) < 0.45
        and balance_ratio > 0.45
        and (stereo_width >= 0.40 or (lr_diff_ratio >= 0.20 and corr_lr < 0.75))
    )

    return {
        "pan": round(pan, 3),
        "stereo_width": round(stereo_width, 3),
        "double_tracked": double_tracked,
    }


def calibrate_velocity_and_pan(notes, envelope):
    """Calibrate MIDI velocity (28..122) from stem RMS energy and estimate stem stereo pan/width."""
    mono = envelope.get("mono") or []
    hop_sec = _envelope_hop_sec(envelope)
    peak_rms = float(envelope.get("peak_rms") or (max(mono) if mono else 0.0))
    stereo = _analyze_stereo_field(envelope)

    calibrated = []
    for n in notes:
        on, off = _note_times(n)
        if peak_rms <= _EPS or not mono:
            vel = _VEL_MIN
        else:
            win_rms = _window_rms(mono, hop_sec, on, off)
            attack_rms = _window_rms(mono, hop_sec, on, min(max(off, on + hop_sec), on + 0.06))
            note_rms = max(win_rms, attack_rms)
            rel_db = 20.0 * math.log10(max(note_rms / peak_rms, 1e-6))
            norm = max(0.0, min(1.0, (rel_db - _VEL_FLOOR_DB) / abs(_VEL_FLOOR_DB)))
            # Gentle musical compression so soft passages stay articulate and peaks punch cleanly.
            curved = norm ** 0.85
            vel = int(round(_VEL_MIN + (_VEL_MAX - _VEL_MIN) * curved))
            vel = max(_VEL_MIN, min(_VEL_MAX, vel))
        calibrated.append(_with_vel(n, vel))

    meta = {
        "pan": stereo["pan"],
        "stereo_width": stereo["stereo_width"],
        "double_tracked": stereo["double_tracked"],
        "calibrated": len(calibrated),
    }
    return calibrated, meta


# ---------------------------------------------------------------------------- Full pipeline

def refine_stem_notes(notes, wav_path_or_bytes, bpm, is_drums=False):
    """Run the full audio-feedback MIDI refinement pipeline on one stem's raw notes.

    For drums: skips pitch reconnection, keeps ghost pruning, micro-quantization, and velocity/pan calibration.
    """
    envelope = extract_stem_envelope(wav_path_or_bytes)
    cur = [dict(n) for n in (notes or [])]

    cur, pruned_ghosts = prune_ghost_notes(cur, envelope)
    if is_drums:
        reconnected = 0
    else:
        cur, reconnected = reconnect_split_notes(cur, envelope)
    cur, quantized = rubato_safe_quantize(cur, bpm)
    cur, stereo_meta = calibrate_velocity_and_pan(cur, envelope)

    return {
        "notes": cur,
        "metrics": {
            "reconnected": int(reconnected),
            "pruned_ghosts": int(pruned_ghosts),
            "quantized": int(quantized),
            "calibrated": int(stereo_meta["calibrated"]),
            "pan": stereo_meta["pan"],
            "stereo_width": stereo_meta["stereo_width"],
            "double_tracked": stereo_meta["double_tracked"],
        },
    }
