"""Tiered acoustic ears for Overtone's AI Producer (Earshot-inspired, pure Python 3 stdlib).

Tier 0 (`analyze_wav`): deterministic sub-200ms acoustic DSP audit on raw WAV bytes (PCM 16/24/32-bit
and IEEE float32, mono or stereo): loudness (400ms gated RMS LUFS estimate), true peak, clipping,
DC offset, dynamic range, click/glitch discontinuities, abrupt cut-tail detection, stereo width,
phase correlation, and 5-band radix-2 FFT tonal balance.

Tier 1 (`listen_with_earshot_cli`): optional local `earshot` CLI semantic description and prompt match.
Tier 2 (`listen_audio` with `sidecar_url`): optional multimodal sidecar listen (e.g. Music Flamingo).
"""
import array
import base64
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

_EPS = 1e-12
_NEG_INF_DB = -96.0
_FFT_SIZE = 2048
_FFT_CACHE = {}

_BAND_ORDER = ("sub_20_80", "low_80_350", "mid_350_2k", "presence_2k_6k", "air_6k_20k")
_BAND_EDGES = (
    ("sub_20_80", 20.0, 80.0),
    ("low_80_350", 80.0, 350.0),
    ("mid_350_2k", 350.0, 2000.0),
    ("presence_2k_6k", 2000.0, 6000.0),
    ("air_6k_20k", 6000.0, 20000.0),
)


# ---------------------------------------------------------------- WAV parsing
def _parse_wav_bytes(wav_bytes):
    """Parse RIFF/WAVE bytes into (sample_rate, channels, left_seq, right_seq_or_None, scale).

    Supports PCM 8/16/24/32-bit, IEEE float 32-bit, and WAVE_FORMAT_EXTENSIBLE wrappers.
    Samples multiplied by `scale` yield normalized floats where +/-1.0 is full scale
    (float32 overshoots are preserved). Keeping compact C array.array sequences avoids
    allocating millions of Python float objects on long tracks.
    """
    if not isinstance(wav_bytes, (bytes, bytearray, memoryview)):
        raise ValueError("wav_bytes must be a bytes-like object")
    mv = memoryview(wav_bytes)
    n_bytes = len(mv)
    if n_bytes < 44 or bytes(mv[0:4]) != b"RIFF" or bytes(mv[8:12]) != b"WAVE":
        raise ValueError("invalid RIFF/WAVE header")

    fmt_tag = None
    channels = 0
    sample_rate = 0
    bits_per_sample = 0
    data_slice = None

    pos = 12
    while pos + 8 <= n_bytes:
        chunk_id = bytes(mv[pos:pos + 4])
        chunk_size = struct.unpack_from("<I", mv, pos + 4)[0]
        chunk_start = pos + 8
        chunk_end = min(chunk_start + chunk_size, n_bytes)

        if chunk_id == b"fmt " and chunk_end - chunk_start >= 16:
            audio_fmt, ch, sr, _br, _ba, bps = struct.unpack_from("<HHIIHH", mv, chunk_start)
            if audio_fmt == 0xFFFE and chunk_end - chunk_start >= 40:
                audio_fmt = struct.unpack_from("<H", mv, chunk_start + 24)[0]
            fmt_tag = audio_fmt
            channels = ch
            sample_rate = sr
            bits_per_sample = bps
        elif chunk_id == b"data":
            data_slice = mv[chunk_start:chunk_end]
            if fmt_tag is not None:
                break

        pos = chunk_start + chunk_size + (chunk_size & 1)

    if fmt_tag is None or data_slice is None or channels <= 0 or sample_rate <= 0:
        raise ValueError("missing fmt or data chunk in WAV")

    bytes_per_sample = bits_per_sample // 8
    if bytes_per_sample <= 0 or bits_per_sample % 8 != 0:
        raise ValueError(f"unsupported bit depth: {bits_per_sample}")

    frame_bytes = channels * bytes_per_sample
    n_frames = len(data_slice) // frame_bytes
    if n_frames == 0:
        return sample_rate, channels, [], ([] if channels >= 2 else None), 1.0

    raw = data_slice[:n_frames * frame_bytes]
    samples, scale = _decode_interleaved(raw, fmt_tag, bits_per_sample, n_frames * channels)

    if channels == 1:
        return sample_rate, 1, samples, None, scale
    if channels == 2:
        return sample_rate, 2, samples[0::2], samples[1::2], scale
    # Multi-channel (>2): take first two channels as stereo pair.
    return sample_rate, channels, samples[0::channels], samples[1::channels], scale


def _decode_interleaved(raw_mv, fmt_tag, bits_per_sample, total_samples):
    """Decode interleaved PCM or IEEE float32 samples into (sequence, float_scale)."""
    if fmt_tag == 1 and bits_per_sample == 16:
        arr = array.array("h")
        arr.frombytes(raw_mv)
        if sys.byteorder != "little":
            arr.byteswap()
        return arr, 1.0 / 32768.0

    if fmt_tag == 3 and bits_per_sample == 32:
        arr = array.array("f")
        arr.frombytes(raw_mv)
        if sys.byteorder != "little":
            arr.byteswap()
        if arr and not (math.isfinite(min(arr)) and math.isfinite(max(arr))):
            arr = array.array("f", (s if math.isfinite(s) else 0.0 for s in arr))
        return arr, 1.0

    if fmt_tag == 1 and bits_per_sample == 24:
        b = raw_mv.tobytes() if not isinstance(raw_mv, bytes) else raw_mv
        inv = 1.0 / 8388608.0
        out = [0.0] * total_samples
        j = 0
        for i in range(total_samples):
            val = b[j] | (b[j + 1] << 8) | (b[j + 2] << 16)
            if val & 0x800000:
                val -= 0x1000000
            out[i] = val * inv
            j += 3
        return out, 1.0

    if fmt_tag == 1 and bits_per_sample == 32:
        arr = array.array("i")
        arr.frombytes(raw_mv)
        if sys.byteorder != "little":
            arr.byteswap()
        return arr, 1.0 / 2147483648.0

    if fmt_tag == 1 and bits_per_sample == 8:
        inv = 1.0 / 128.0
        return [(b - 128) * inv for b in raw_mv], 1.0

    raise ValueError(f"unsupported WAV format tag={fmt_tag} bits={bits_per_sample}")


# ---------------------------------------------------------------- Radix-2 FFT
def _fft_tables(n):
    """Cached bit-reversal indices, per-stage twiddle factors, and Hann window for radix-2 size n."""
    hit = _FFT_CACHE.get(n)
    if hit is not None:
        return hit

    bits = n.bit_length() - 1
    rev = [0] * n
    for i in range(n):
        r = 0
        x = i
        for _ in range(bits):
            r = (r << 1) | (x & 1)
            x >>= 1
        rev[i] = r

    stages = []
    size = 2
    while size <= n:
        half = size >> 1
        step = -2.0 * math.pi / size
        wr = [math.cos(step * k) for k in range(half)]
        wi = [math.sin(step * k) for k in range(half)]
        stages.append((size, half, wr, wi))
        size <<= 1

    hann = [0.5 * (1.0 - math.cos(2.0 * math.pi * i / (n - 1))) for i in range(n)] if n > 1 else [1.0]
    tables = (rev, stages, hann)
    _FFT_CACHE[n] = tables
    return tables


def _fft_power_spectrum(frame, n):
    """Compute one-sided power spectrum |X[k]|^2 for k = 0..n//2 using iterative radix-2 Cooley-Tukey FFT."""
    rev, stages, hann = _fft_tables(n)
    re = [0.0] * n
    im = [0.0] * n
    m = min(len(frame), n)
    for i in range(m):
        re[rev[i]] = frame[i] * hann[i]

    for size, half, wr, wi in stages:
        for start in range(0, n, size):
            for k in range(half):
                i0 = start + k
                i1 = i0 + half
                tr = wr[k] * re[i1] - wi[k] * im[i1]
                ti = wr[k] * im[i1] + wi[k] * re[i1]
                ur = re[i0]
                ui = im[i0]
                re[i0] = ur + tr
                im[i0] = ui + ti
                re[i1] = ur - tr
                im[i1] = ui - ti

    half_n = n // 2
    return [re[k] * re[k] + im[k] * im[k] for k in range(half_n + 1)]


# ---------------------------------------------------------------- DSP metrics
def _to_db(val):
    if val <= _EPS:
        return _NEG_INF_DB
    return 20.0 * math.log10(val)


def _power_to_db(power):
    if power <= _EPS * _EPS:
        return _NEG_INF_DB
    return 10.0 * math.log10(power)


def _percentile(sorted_vals, pct):
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(idx))
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def _stride_step(n_frames, max_frames):
    if n_frames <= max_frames:
        return 1
    return max(1, n_frames // max_frames)


def _compute_loudness_and_dr(left, right, sr, peak_db, scale=1.0):
    """Compute approximate integrated LUFS (400ms gated RMS windows) and dynamic range."""
    n = len(left)
    if n == 0:
        return _NEG_INF_DB, 0.0, 0.0, 0.0

    # Stride lightly only on long audio (>5s) to stay well under 200ms even on 60s renders.
    step = _stride_step(n, 220500)
    eff_sr = sr / step
    l_view = left if step == 1 else left[::step]
    r_view = right if (right is None or step == 1) else right[::step]
    m = len(l_view)
    sq_scale = scale * scale

    # Prefix sum of per-frame average channel power for O(1) arbitrary window RMS.
    prefix = [0.0] * (m + 1)
    acc = 0.0
    if r_view is None:
        for i in range(m):
            v = l_view[i]
            acc += v * v
            prefix[i + 1] = acc
    else:
        for i in range(m):
            vl = l_view[i]
            vr = r_view[i]
            acc += 0.5 * (vl * vl + vr * vr)
            prefix[i + 1] = acc

    total_power = (acc / m) * sq_scale
    overall_rms = math.sqrt(total_power)
    overall_rms_db = _power_to_db(total_power)
    if total_power <= _EPS * _EPS:
        return _NEG_INF_DB, 0.0, 0.0, 0.0

    # 400ms windows, 100ms hop (ITU-R BS.1770 style two-stage gating).
    win_len = max(1, int(round(eff_sr * 0.400)))
    hop_len = max(1, int(round(eff_sr * 0.100)))
    if win_len >= m:
        block_powers = [total_power]
    else:
        block_powers = []
        inv_w = sq_scale / win_len
        for start in range(0, m - win_len + 1, hop_len):
            block_powers.append((prefix[start + win_len] - prefix[start]) * inv_w)
        if not block_powers:
            block_powers = [total_power]

    # Stage 1: absolute gate at -70 dB.
    abs_thresh = 10.0 ** ((-70.0 + 0.691) / 10.0)
    above_abs = [p for p in block_powers if p > abs_thresh]
    if not above_abs:
        lufs_est = max(-70.0, -0.691 + overall_rms_db)
    else:
        mean_abs = sum(above_abs) / len(above_abs)
        rel_thresh = mean_abs * (10.0 ** (-10.0 / 10.0))
        above_rel = [p for p in above_abs if p > rel_thresh]
        gated_power = (sum(above_rel) / len(above_rel)) if above_rel else mean_abs
        lufs_est = -0.691 + _power_to_db(gated_power)

    # Dynamic range: combine 200ms active window P95 - P20 with crest factor.
    dr_win = max(1, int(round(eff_sr * 0.200)))
    dr_hop = max(1, int(round(eff_sr * 0.050)))
    win_dbs = []
    if dr_win < m:
        inv_dw = sq_scale / dr_win
        for start in range(0, m - dr_win + 1, dr_hop):
            p = (prefix[start + dr_win] - prefix[start]) * inv_dw
            if p > abs_thresh:
                win_dbs.append(_power_to_db(p))

    window_dr = 0.0
    if len(win_dbs) >= 5:
        win_dbs.sort()
        window_dr = max(0.0, _percentile(win_dbs, 95.0) - _percentile(win_dbs, 20.0))

    crest_db = max(0.0, peak_db - overall_rms_db)
    dynamic_range_db = max(window_dr, crest_db)
    return lufs_est, dynamic_range_db, window_dr, overall_rms


def _detect_clicks_channel(samples, sr, scale=1.0):
    """Count sharp sample-to-sample discontinuities exceeding local high-pass envelope."""
    n = len(samples)
    if n < 32:
        return 0

    # Scan 100% on clips <= 4s; on longer tracks inspect 5 evenly spaced 0.8s windows.
    max_scan = int(sr * 4)
    if n <= max_scan:
        segments = [(0, n)]
    else:
        seg_len = int(sr * 0.8)
        segments = []
        for idx in range(5):
            start = int(idx * (n - seg_len) / 4)
            segments.append((start, min(n, start + seg_len)))

    block_len = max(64, int(sr * 0.020))  # 20ms local envelope block
    cooldown = max(8, int(sr * 0.002))    # 2ms merge window per click event
    clicks = 0
    inv_scale = 1.0 / scale if scale > 0 else 1.0
    min_d2_raw = 0.18 * inv_scale
    min_d1_raw = 0.10 * inv_scale

    for seg_start, seg_end in segments:
        # Avoid the very last 2ms (tail cut is evaluated separately).
        end = min(seg_end - 2, n - 2)
        start = max(seg_start + 2, 2)
        if end <= start + 16:
            continue

        last_click = -cooldown - 1
        for b0 in range(start, end, block_len):
            b1 = min(end, b0 + block_len)
            m = b1 - b0
            if m < 8:
                continue

            # Compute second-difference residual and robust local floor (excluding top 2 spikes).
            e_vals = [0.0] * m
            max1 = 0.0
            max2 = 0.0
            sum_sq = 0.0
            for k in range(m):
                i = b0 + k
                d2 = abs(samples[i] - 2.0 * samples[i - 1] + samples[i - 2])
                e_vals[k] = d2
                sq = d2 * d2
                sum_sq += sq
                if sq > max1:
                    max2 = max1
                    max1 = sq
                elif sq > max2:
                    max2 = sq

            adj_sq = max(0.0, sum_sq - max1 - max2)
            local_rms = math.sqrt(adj_sq / max(1, m - 2))
            thresh_d2 = max(min_d2_raw, 9.0 * local_rms)

            for k in range(m):
                if e_vals[k] > thresh_d2:
                    i = b0 + k
                    d1 = max(abs(samples[i] - samples[i - 1]), abs(samples[i - 1] - samples[i - 2]))
                    if d1 >= min_d1_raw and (i - last_click) > cooldown:
                        clicks += 1
                        last_click = i

    return clicks


def _detect_tail_cut(left, right, sr, overall_rms, scale=1.0):
    """Detect abrupt non-zero ending in the last 20ms of the audio."""
    n = len(left)
    if n < 32 or overall_rms < 1e-3:
        return False

    tail_len = max(16, min(n, int(round(sr * 0.020))))
    end_len = max(4, min(tail_len, int(round(sr * 0.003))))

    def _chan_rms(arr, start):
        sl = arr[start:]
        if not sl:
            return 0.0
        return math.sqrt(sum(v * v for v in sl) / len(sl)) * scale

    def _chan_max_abs(arr, start):
        sl = arr[start:]
        if not sl:
            return 0.0
        return max(abs(min(sl)), abs(max(sl))) * scale

    if right is None:
        tail_rms = _chan_rms(left, n - tail_len)
        end_rms = _chan_rms(left, n - end_len)
        end_peak = _chan_max_abs(left, n - end_len)
    else:
        tail_rms = math.sqrt(0.5 * (_chan_rms(left, n - tail_len) ** 2 + _chan_rms(right, n - tail_len) ** 2))
        end_rms = math.sqrt(0.5 * (_chan_rms(left, n - end_len) ** 2 + _chan_rms(right, n - end_len) ** 2))
        end_peak = max(_chan_max_abs(left, n - end_len), _chan_max_abs(right, n - end_len))

    # Abrupt cut: last 20ms still carries substantial energy AND last 3ms has not faded out.
    if tail_rms < 0.025 or tail_rms < 0.18 * overall_rms:
        return False
    if end_peak < 0.025:
        return False
    return end_rms >= 0.45 * tail_rms


def _compute_stereo_metrics(left, right):
    """Return (stereo_width in 0..1, phase_correlation in -1..+1)."""
    if right is None or not left:
        return 0.0, 1.0

    n = len(left)
    step = _stride_step(n, 150000)
    l_view = left if step == 1 else left[::step]
    r_view = right if step == 1 else right[::step]

    e_l = 0.0
    e_r = 0.0
    dot_lr = 0.0
    e_m = 0.0
    e_s = 0.0
    for vl, vr in zip(l_view, r_view):
        e_l += vl * vl
        e_r += vr * vr
        dot_lr += vl * vr
        mid = 0.5 * (vl + vr)
        side = 0.5 * (vl - vr)
        e_m += mid * mid
        e_s += side * side

    denom_corr = math.sqrt(e_l * e_r)
    if denom_corr <= _EPS:
        phase_corr = 1.0 if (e_l <= _EPS and e_r <= _EPS) else 0.0
    else:
        phase_corr = max(-1.0, min(1.0, dot_lr / denom_corr))

    m_rms = math.sqrt(e_m)
    s_rms = math.sqrt(e_s)
    if (m_rms + s_rms) <= _EPS:
        width = 0.0
    else:
        width = min(1.0, (2.0 * s_rms) / (m_rms + s_rms))
    return width, phase_corr


def _compute_tonal_balance(left, right, sr, scale=1.0):
    """Compute 5-band normalized spectral energy percentages via Hann-windowed radix-2 FFT."""
    n = len(left)
    zeros = {name: 0.0 for name in _BAND_ORDER}
    if n == 0 or sr <= 0:
        return zeros

    fft_n = _FFT_SIZE
    num_frames = 1 if n <= fft_n else min(16, max(4, n // (fft_n * 2)))
    starts = [0] if num_frames == 1 else [
        int(i * (n - fft_n) / (num_frames - 1)) for i in range(num_frames)
    ]

    band_energy = {name: 0.0 for name in _BAND_ORDER}
    bin_hz = sr / float(fft_n)

    # Pre-assign FFT bins 1..fft_n//2 to bands (bin 0 is DC, excluded).
    bin_bands = []
    for k in range(1, (fft_n // 2) + 1):
        freq = k * bin_hz
        assigned = None
        for bname, lo, hi in _BAND_EDGES:
            if lo <= freq < hi or (bname == "air_6k_20k" and lo <= freq <= hi):
                assigned = bname
                break
        if assigned is not None:
            bin_bands.append((k, assigned))

    half_scale = 0.5 * scale
    for st in starts:
        end = min(n, st + fft_n)
        if right is None:
            frame = [left[i] * scale for i in range(st, end)]
        else:
            frame = [(left[i] + right[i]) * half_scale for i in range(st, end)]
        spec = _fft_power_spectrum(frame, fft_n)
        for k, bname in bin_bands:
            band_energy[bname] += spec[k]

    total = sum(band_energy.values())
    if total <= _EPS:
        return zeros

    pcts = {name: round((band_energy[name] / total) * 100.0, 1) for name in _BAND_ORDER}
    # Correct rounding drift on the dominant band so percentages sum cleanly to 100.0.
    drift = round(100.0 - sum(pcts.values()), 1)
    if abs(drift) <= 0.5 and drift != 0.0:
        top_band = max(_BAND_ORDER, key=lambda b: band_energy[b])
        pcts[top_band] = round(max(0.0, pcts[top_band] + drift), 1)
    return pcts


# ---------------------------------------------------------------- Public Tier-0 API
def analyze_wav(wav_bytes: bytes) -> dict:
    """Analyze WAV audio bytes (PCM 16/24/32-bit or IEEE float32, mono or stereo) in <200ms."""
    sr, channels, left, right, scale = _parse_wav_bytes(wav_bytes)
    n_frames = len(left)
    duration_s = round(n_frames / float(sr), 3) if sr > 0 else 0.0

    if n_frames == 0:
        empty_tb = {name: 0.0 for name in _BAND_ORDER}
        return {
            "duration_s": 0.0,
            "sample_rate": sr,
            "channels": channels,
            "lufs_est": _NEG_INF_DB,
            "peak_db": _NEG_INF_DB,
            "clipped_samples": 0,
            "dc_offset": 0.0,
            "dynamic_range_db": 0.0,
            "clicks_detected": 0,
            "tail_cut": False,
            "stereo_width": 0.0,
            "phase_correlation": 1.0,
            "tonal_balance": empty_tb,
            "flags": ["too_quiet"],
            "summary": "Empty WAV clip (0.0s, silent).",
        }

    # Peak, clipping, and DC offset (fast built-in C loops on array.array/list).
    min_l, max_l = min(left), max(left)
    peak_abs = max(abs(min_l), abs(max_l)) * scale
    dc_l = (sum(left) * scale) / n_frames
    if right is not None:
        min_r, max_r = min(right), max(right)
        peak_abs = max(peak_abs, abs(min_r) * scale, abs(max_r) * scale)
        dc_r = (sum(right) * scale) / n_frames
        dc_offset = dc_l if abs(dc_l) >= abs(dc_r) else dc_r
    else:
        dc_offset = dc_l

    peak_db = _to_db(peak_abs)

    clip_thresh = 0.999
    clipped_samples = 0
    if peak_abs >= clip_thresh:
        raw_thresh = clip_thresh / scale
        clipped_samples += sum(1 for v in left if v >= raw_thresh or v <= -raw_thresh)
        if right is not None:
            clipped_samples += sum(1 for v in right if v >= raw_thresh or v <= -raw_thresh)

    lufs_est, dynamic_range_db, window_dr, overall_rms = _compute_loudness_and_dr(
        left, right, sr, peak_db, scale=scale
    )
    clicks_detected = _detect_clicks_channel(left, sr, scale=scale)
    if right is not None:
        clicks_detected = max(clicks_detected, _detect_clicks_channel(right, sr, scale=scale))
    tail_cut = _detect_tail_cut(left, right, sr, overall_rms, scale=scale)
    stereo_width, phase_corr = _compute_stereo_metrics(left, right)
    tonal_balance = _compute_tonal_balance(left, right, sr, scale=scale)

    # Diagnostic flags.
    flags = []
    is_silent = overall_rms < 1e-4

    if clipped_samples >= 3 or (peak_abs > 1.0 and clipped_samples > 0):
        flags.append("clipping")
    if abs(dc_offset) >= 0.02:
        flags.append("dc_offset")
    if not is_silent:
        if tonal_balance["low_80_350"] >= 55.0:
            flags.append("muddy_low_mids")
        if tonal_balance["presence_2k_6k"] >= 40.0:
            flags.append("harsh_presence")
        if (tonal_balance["sub_20_80"] + tonal_balance["low_80_350"]) < 10.0 and (
            tonal_balance["mid_350_2k"] + tonal_balance["presence_2k_6k"] + tonal_balance["air_6k_20k"]
        ) >= 90.0:
            flags.append("thin_low_end")
        if (dynamic_range_db < 2.8) or (dynamic_range_db < 5.0 and window_dr < 2.5 and lufs_est > -9.0):
            flags.append("over_compressed")
    if is_silent or lufs_est < -26.0:
        flags.append("too_quiet")
    if not is_silent and stereo_width < 0.08:
        flags.append("narrow_mono")
    if not is_silent and channels >= 2 and phase_corr < 0.0:
        flags.append("phase_issues")
    if tail_cut:
        flags.append("cut_tail")
    if clicks_detected > 0:
        flags.append("clicks")

    lufs_r = round(lufs_est, 2)
    peak_r = round(peak_db, 2)
    dc_r_val = round(dc_offset, 4)
    dr_r = round(dynamic_range_db, 2)
    width_r = round(stereo_width, 3)
    corr_r = round(phase_corr, 3)

    summary = _build_acoustic_summary(
        duration_s=duration_s,
        lufs_est=lufs_r,
        peak_db=peak_r,
        dynamic_range_db=dr_r,
        clipped_samples=clipped_samples,
        dc_offset=dc_r_val,
        clicks_detected=clicks_detected,
        stereo_width=width_r,
        phase_corr=corr_r,
        tonal_balance=tonal_balance,
        flags=flags,
    )

    return {
        "duration_s": duration_s,
        "sample_rate": sr,
        "channels": channels,
        "lufs_est": lufs_r,
        "peak_db": peak_r,
        "clipped_samples": clipped_samples,
        "dc_offset": dc_r_val,
        "dynamic_range_db": dr_r,
        "clicks_detected": clicks_detected,
        "tail_cut": tail_cut,
        "stereo_width": width_r,
        "phase_correlation": corr_r,
        "tonal_balance": tonal_balance,
        "flags": flags,
        "summary": summary,
    }


def _build_acoustic_summary(
    duration_s,
    lufs_est,
    peak_db,
    dynamic_range_db,
    clipped_samples,
    dc_offset,
    clicks_detected,
    stereo_width,
    phase_corr,
    tonal_balance,
    flags,
):
    """Build a crisp 1-2 sentence acoustic diagnosis with zero em dashes."""
    tb = tonal_balance
    base = (
        f"{duration_s:.1f}s render at {lufs_est:.1f} LUFS (peak {peak_db:.1f} dBFS, "
        f"DR {dynamic_range_db:.1f} dB, width {stereo_width:.2f}, corr {phase_corr:+.2f})."
    )
    if not flags:
        return (
            f"Clean mix: {base} Balanced spectrum "
            f"(sub {tb['sub_20_80']:.0f}%, low {tb['low_80_350']:.0f}%, "
            f"mid {tb['mid_350_2k']:.0f}%, pres {tb['presence_2k_6k']:.0f}%, air {tb['air_6k_20k']:.0f}%)."
        )

    notes = []
    for flag in flags:
        if flag == "clipping":
            notes.append(f"clipping ({clipped_samples} samples)")
        elif flag == "dc_offset":
            notes.append(f"DC offset ({dc_offset:+.3f})")
        elif flag == "muddy_low_mids":
            notes.append(f"muddy low-mids ({tb['low_80_350']:.0f}% in 80-350 Hz)")
        elif flag == "harsh_presence":
            notes.append(f"harsh presence ({tb['presence_2k_6k']:.0f}% in 2-6 kHz)")
        elif flag == "thin_low_end":
            notes.append(f"thin low end ({tb['sub_20_80'] + tb['low_80_350']:.0f}% below 350 Hz)")
        elif flag == "over_compressed":
            notes.append(f"over-compressed ({dynamic_range_db:.1f} dB DR)")
        elif flag == "too_quiet":
            notes.append(f"too quiet ({lufs_est:.1f} LUFS)")
        elif flag == "narrow_mono":
            notes.append("narrow mono image")
        elif flag == "phase_issues":
            notes.append(f"phase cancellation (corr {phase_corr:+.2f})")
        elif flag == "cut_tail":
            notes.append("abrupt cut tail")
        elif flag == "clicks":
            notes.append(f"{clicks_detected} click transient(s)")
        else:
            notes.append(flag.replace("_", " "))

    return f"{base} Acoustic flags: {', '.join(notes)}."


# ---------------------------------------------------------------- Tier 1 & Tier 2
def detect_earshot_cli() -> str | None:
    """Return path to `earshot` CLI on PATH if installed, else None."""
    return shutil.which("earshot")


def _parse_cli_output(stdout_text):
    text = (stdout_text or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return text


def listen_with_earshot_cli(wav_path: str, prompt: str = "", timeout: float = 25.0) -> dict | None:
    """Run local `earshot` CLI describe (and optional match) on wav_path, returning dict or None."""
    cli = detect_earshot_cli()
    if not cli or not wav_path or not os.path.isfile(wav_path):
        return None

    result = {}
    try:
        proc = subprocess.run(
            [cli, "describe", wav_path],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode == 0:
            parsed = _parse_cli_output(proc.stdout)
            if parsed is not None:
                result["describe"] = parsed
    except (OSError, subprocess.SubprocessError):
        return None

    prompt_clean = str(prompt or "").strip()
    if prompt_clean:
        try:
            proc_m = subprocess.run(
                [cli, "match", wav_path, prompt_clean],
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
            if proc_m.returncode == 0:
                parsed_m = _parse_cli_output(proc_m.stdout)
                if parsed_m is not None:
                    result["match"] = parsed_m
        except (OSError, subprocess.SubprocessError):
            pass

    if not result:
        return None
    return result


def _try_sidecar_listen(wav_bytes, prompt, sidecar_url, timeout=8.0):
    """Optionally query a multimodal listen sidecar endpoint; fail gracefully on any error."""
    base = str(sidecar_url or "").strip().rstrip("/")
    if not base:
        return None
    url = f"{base}/api/deconstruct/listen"
    payload = json.dumps({
        "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
        "prompt": str(prompt or ""),
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if getattr(resp, "status", 200) != 200:
                return None
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            if isinstance(data, dict) and data.get("ok") is not False:
                return data
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        return None
    return None


def _format_prompt_summary(tier, acoustic, semantic):
    """Build compact Listen & Improve block ready for Producer prompt injection (no em dashes)."""
    tb = acoustic["tonal_balance"]
    lines = [
        f"[Acoustic Ears | tier={tier}]",
        (
            f"Levels: {acoustic['lufs_est']:.1f} LUFS, peak {acoustic['peak_db']:.1f} dBFS, "
            f"DR {acoustic['dynamic_range_db']:.1f} dB, duration {acoustic['duration_s']:.1f}s"
        ),
        (
            f"Space: width {acoustic['stereo_width']:.2f}, phase {acoustic['phase_correlation']:+.2f} | "
            f"Tonal: sub {tb['sub_20_80']:.0f}% / low {tb['low_80_350']:.0f}% / "
            f"mid {tb['mid_350_2k']:.0f}% / pres {tb['presence_2k_6k']:.0f}% / air {tb['air_6k_20k']:.0f}%"
        ),
        f"Flags: {', '.join(acoustic['flags']) if acoustic['flags'] else 'none'}",
        f"Diagnosis: {acoustic['summary']}",
    ]
    if isinstance(semantic, dict):
        desc = semantic.get("description") or semantic.get("describe") or semantic.get("summary")
        if desc:
            desc_str = desc if isinstance(desc, str) else json.dumps(desc, ensure_ascii=False)
            lines.append(f"Semantic listen: {desc_str[:320].replace(chr(8212), '-')}")
        match = semantic.get("match")
        if match is not None:
            match_str = match if isinstance(match, str) else json.dumps(match, ensure_ascii=False)
            lines.append(f"Prompt match: {match_str[:220].replace(chr(8212), '-')}")
    return "\n".join(lines)


def listen_audio(wav_bytes: bytes, prompt: str = "", sidecar_url: str | None = None) -> dict:
    """Run Tier-0 acoustic analysis always, plus optional sidecar (Music Flamingo) or earshot CLI."""
    acoustic = analyze_wav(wav_bytes)
    tier = "acoustic-only"
    semantic = None

    if sidecar_url:
        sidecar_res = _try_sidecar_listen(wav_bytes, prompt, sidecar_url)
        if sidecar_res:
            semantic = sidecar_res
            tier = str(sidecar_res.get("tier") or "music-flamingo")

    if semantic is None and detect_earshot_cli():
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                tf.write(wav_bytes)
                tmp_path = tf.name
            cli_res = listen_with_earshot_cli(tmp_path, prompt=prompt)
            if cli_res:
                semantic = cli_res
                tier = "earshot-cli"
        except OSError:
            pass
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    prompt_summary = _format_prompt_summary(tier, acoustic, semantic)
    return {
        "tier": tier,
        "acoustic": acoustic,
        "semantic": semantic,
        "prompt_summary": prompt_summary,
    }
