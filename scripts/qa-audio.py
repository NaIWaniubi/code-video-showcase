#!/usr/bin/env python3
"""
qa-audio.py — objective audio gate for the code-rendered film.

Checks, with numpy/scipy only (spectrogram is a pure-numpy PNG, v2.5.1):

  • sample peak + **true peak (8× oversampled dBTP)** / RMS / crest / clipping
  • integrated loudness (ITU-R BS.1770 K-weighting + gating, approximated)
  • tempo estimate and beat-grid phase (autocorrelation on a spectral-flux envelope)
  • cue alignment against out/plan.json (default tolerance ±30 ms)
  • high-frequency restraint: 8–16 kHz energy in ornament windows vs the rest
  • silence spans
  • V3 premium: LRA, 20–120 / 250–2000 / 16–24 kHz power share, stereo correlation

    python scripts/qa-audio.py audio/mix.wav --plan out/plan.json \
        --out qa/qa-audio.json --spectrogram qa/spectrogram.png --strict

No model, no network, deterministic. --plan given but missing is a hard error
(exit 2): silently dropping the cue/HF gates is a false green.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import wave

import numpy as np
from scipy import signal

# Windows-CI 实测（v4.13.0 windows-static 首红）：detail 文案含中文，控制台默认
# cp1252 直接 UnicodeEncodeError 崩掉整个闸。stdout/stderr 一律 UTF-8（replace 兜底），
# 与渲染器/CVS 其它组件的输出编码口径一致。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

EPS = 1e-12


# ── loading ────────────────────────────────────────────────────────────────
def _read_wav_any(src: str):
    """Read PCM *and* IEEE-float WAVs. Returns (float64 samples Nxch, sr)."""
    from scipy.io import wavfile
    try:
        sr, data = wavfile.read(src)
        x = np.asarray(data)
        if x.dtype == np.uint8:
            x = (x.astype(np.float64) - 128.0) / 128.0
        elif x.dtype == np.int16:
            x = x.astype(np.float64) / 32768.0
        elif x.dtype == np.int32:
            # scipy 对 24-bit WAV 返回 int32，但样本是左对齐的（满幅 2^31），
            # 不是 2^23。FFmpeg pcm_s24le 实测若按 2^23 除会整体错 256 倍（+48 dB）。
            # stdlib fallback 仍按真实 24-bit 位宽解析；scipy 分支统一除以 2^31。
            x = x.astype(np.float64) / 2147483648.0
        elif x.dtype.kind == "f":
            x = x.astype(np.float64)
        else:
            raise RuntimeError(f"unsupported WAV dtype: {x.dtype}")
        return x, int(sr)
    except Exception:
        # stdlib fallback for plain PCM if scipy cannot parse the header
        with wave.open(src, "rb") as w:
            ch, width, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            raw = w.readframes(n)
        if width == 1:
            x = (np.frombuffer(raw, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
        elif width == 2:
            x = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
        elif width == 3:
            b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
            v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
            v = np.where(v & 0x800000, v - 0x1000000, v)
            x = v.astype(np.float64) / 8388608.0
        elif width == 4:
            x = np.frombuffer(raw, dtype="<i4").astype(np.float64) / 2147483648.0
        else:
            raise RuntimeError(f"unsupported WAV sample width: {width}")
        return x.reshape(-1, ch), sr


def _probe_sample_rate(path: str) -> int | None:
    try:
        result = subprocess.run([
            "ffprobe", "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=sample_rate", "-of", "default=nw=1:nk=1", path,
        ], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
        if result.returncode == 0 and result.stdout.strip().isdigit():
            return int(result.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def load_audio(path: str, sr_expected: int | None = None):
    """Return mono/stereo at 48 kHz plus channel count and original sample rate."""
    src = path
    tmp = None
    probed_sr = _probe_sample_rate(path)
    if not path.lower().endswith(".wav"):
        tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        tmp.close()
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", path,
                        "-ar", "48000", "-ac", "2", tmp.name], check=True, timeout=60)
        src = tmp.name
    try:
        x, sr = _read_wav_any(src)
        if x.ndim == 1:
            x = x.reshape(-1, 1)
        if len(x) == 0:
            raise RuntimeError("audio is empty (no samples)")
    finally:
        if tmp:
            try:
                # v4.19 实测：原写 os.unlink(tmp)——tmp 是 NamedTemporaryFile 包装对象
                # 而非路径，Python 3.12 抛 TypeError（"path should be string… not
                # _TemporaryFileWrapper"），而 except OSError 抓不到它，导致整条 41s
                # 构建 exit 13。必须用 tmp.name。
                os.unlink(tmp.name)
            except OSError:
                pass
    decoded_sr = int(sr)
    original_sr = decoded_sr if path.lower().endswith(".wav") else (probed_sr or decoded_sr)
    if sr_expected and original_sr != sr_expected:
        print(f"[warn] sample rate {original_sr} != expected {sr_expected}", file=sys.stderr)
    stereo = np.zeros((len(x), 2))
    for i in range(min(2, x.shape[1])):
        stereo[:, i] = x[:, i]
    channels = x.shape[1]
    if channels == 1:
        stereo[:, 1] = x[:, 0]
    if decoded_sr != 48000:
        gcd = np.gcd(decoded_sr, 48000)
        stereo = signal.resample_poly(stereo, 48000 // gcd, decoded_sr // gcd, axis=0)
    mono = stereo.mean(axis=1)
    return mono, stereo, 48000, channels, original_sr



# ── loudness (BS.1770, approximate) ────────────────────────────────────────
def k_weight(x: np.ndarray, sr: int) -> np.ndarray:
    # Stage 1: high shelf. Stage 2: RLB high-pass. Coefficients for 48 kHz.
    b1 = np.array([1.53512485958697, -2.69169618940638, 1.19839281085285])
    a1 = np.array([1.0, -1.69065929318241, 0.73248077421585])
    b2 = np.array([1.0, -2.0, 1.0])
    a2 = np.array([1.0, -1.99004745483398, 0.99007225036621])
    return signal.lfilter(b2, a2, signal.lfilter(b1, a1, x, axis=0), axis=0)


def integrated_lufs(stereo: np.ndarray, sr: int, channels: int = 2) -> float:
    y = k_weight(stereo, sr)
    block = int(0.4 * sr)
    step = int(0.1 * sr)
    weight = 0.5 if channels == 1 else 1.0
    if len(y) < block:
        ms = np.mean(y ** 2, axis=0)
        return -0.691 + 10 * np.log10(float(np.sum(ms)) * weight + EPS)
    starts = range(0, len(y) - block + 1, step)
    ms = np.array([np.mean(y[s:s + block] ** 2, axis=0) for s in starts])
    power = ms.sum(axis=1) * weight
    l = -0.691 + 10 * np.log10(power + EPS)
    keep = l > -70
    if not np.any(keep):
        return -70.0
    ungated = -0.691 + 10 * np.log10(float(np.mean(power[keep])) + EPS)
    keep &= l > (ungated - 10)
    if not np.any(keep):
        return float(ungated)
    return float(-0.691 + 10 * np.log10(float(np.mean(power[keep])) + EPS))


def loudness_range_lufs(stereo: np.ndarray, sr: int, channels: int = 2) -> float:
    """EBU R128-style LRA: gated 3 s loudness blocks, 1 s hop, P95-P10."""
    y = k_weight(stereo, sr)
    block = int(3.0 * sr)
    step = int(1.0 * sr)
    weight = 0.5 if channels == 1 else 1.0
    if len(y) < block:
        return 0.0
    starts = range(0, len(y) - block + 1, step)
    power = np.array([np.mean(y[s:s + block] ** 2, axis=0).sum() for s in starts]) * weight
    loud = -0.691 + 10 * np.log10(power + EPS)
    keep = loud > -70
    if not np.any(keep):
        return 0.0
    ungated = -0.691 + 10 * np.log10(float(np.mean(power[keep])) + EPS)
    keep &= loud > (ungated - 20)
    if np.count_nonzero(keep) < 2:
        return 0.0
    values = loud[keep]
    return float(np.percentile(values, 95) - np.percentile(values, 10))


def band_energy_ratios(mono: np.ndarray, sr: int, original_sr: int | None = None):
    """Share of Welch power in V3 bands; a band is N/A if the source could not contain it fully."""
    f, power = signal.welch(mono, fs=sr, nperseg=8192, noverlap=4096)
    total = float(power.sum()) + EPS
    nyquist = (original_sr or sr) / 2.0
    bands = {
        "low20_120": (20, 120),
        "mid250_2000": (250, 2000),
        "high16k_24k": (16000, 24000),
    }
    out = {}
    unavailable = []
    for name, (lo, hi) in bands.items():
        if lo >= nyquist or hi > nyquist + 1e-9:
            out[name] = None
            unavailable.append(name)
        else:
            out[name] = round(float(power[(f >= lo) & (f < hi)].sum() / total), 6)
    out["total"] = 1.0
    return out, unavailable


def stereo_correlation(stereo: np.ndarray) -> float:
    if stereo.shape[1] < 2:
        return 1.0
    left = stereo[:, 0] - float(np.mean(stereo[:, 0]))
    right = stereo[:, 1] - float(np.mean(stereo[:, 1]))
    denom = float(np.sqrt(np.mean(left ** 2) * np.mean(right ** 2))) + EPS
    return float(np.mean(left * right) / denom)


def ffmpeg_loudnorm_metrics(path: str) -> dict | None:
    """Use FFmpeg/BS.1770 for premium LRA when available; numpy remains fallback."""
    try:
        result = subprocess.run([
            "ffmpeg", "-hide_banner", "-i", path, "-af",
            "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-",
        ], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        if result.returncode != 0:
            return None
        matches = re.findall(r"\{\s*\"input_i\".*?\}", result.stderr, flags=re.DOTALL)
        if not matches:
            return None
        return json.loads(matches[-1])
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return None


# ── onset / tempo ──────────────────────────────────────────────────────────
def onset_envelope(mono: np.ndarray, sr: int, hop: int = 512, n_fft: int = 2048):
    # 前置 n_fft 个静音样本：boundary=None 时 t=0 的 onset 没有「前一帧」，flux[0]
    # 恒 0，开场重音永远测不到（fail 级 cue alignment 漏掉最重要的同步点）。
    # 垫一段静音让 t=0 有上升沿，再把峰值时间减去 pad 偏移还原。
    pad = n_fft
    padded = np.concatenate([np.zeros(pad, dtype=mono.dtype), mono])
    f, t, z = signal.stft(padded, fs=sr, nperseg=n_fft, noverlap=n_fft - hop, boundary=None, padded=False)
    mag = np.abs(z)
    flux = np.maximum(0.0, np.diff(mag, axis=1)).sum(axis=0)
    flux = np.concatenate([[0.0], flux])
    if flux.max() > 0:
        flux = flux / flux.max()
    return flux, hop / sr, f, pad / sr


def pick_peaks(env: np.ndarray, frame_dt: float, min_gap: float = 0.08):
    thr = np.median(env) + 0.5 * np.std(env)
    peaks = []
    last = -1e9
    for i in range(1, len(env) - 1):
        if env[i] >= env[i - 1] and env[i] > env[i + 1] and env[i] > thr:
            t = i * frame_dt
            if t - last >= min_gap:
                peaks.append((t, float(env[i])))
                last = t
    return peaks


def estimate_tempo_details(env: np.ndarray, frame_dt: float, lo: float = 60, hi: float = 200,
                          expected: float | None = None):
    if len(env) < 8:
        return {"rawBpm": None, "foldedBpm": None, "confidence": None}
    # Resample envelope to 100 Hz for a stable lag grid.
    t = np.arange(len(env)) * frame_dt
    grid = np.arange(0, t[-1], 0.01)
    e = np.interp(grid, t, env)
    e = e - e.mean()
    # FFT correlation avoids O(n²) on long BGM envelopes.
    ac = signal.correlate(e, e, mode="full", method="fft")[len(e) - 1:]
    ac0 = float(ac[0]) if len(ac) and ac[0] > 0 else 1.0
    ac[0] = 1e-9
    lag_lo = int((60.0 / hi) / 0.01)
    lag_hi = int((60.0 / lo) / 0.01)
    lag_hi = min(lag_hi, len(ac) - 1)
    if lag_hi <= lag_lo:
        return {"rawBpm": None, "foldedBpm": None, "confidence": None}
    seg = ac[lag_lo:lag_hi]
    best = int(np.argmax(seg)) + lag_lo
    if 0 < best < len(ac) - 1:
        y0, y1, y2 = ac[best - 1], ac[best], ac[best + 1]
        denom = (y0 - 2 * y1 + y2)
        frac = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-12 else 0.0
    else:
        frac = 0.0
    lag = (best + frac) * 0.01
    raw_bpm = 60.0 / lag
    conf = float(np.clip(seg.max() / (ac0 + EPS), 0.0, 1.0))
    if conf < 0.05:
        return {"rawBpm": None, "foldedBpm": None, "confidence": conf}
    folded = raw_bpm
    if expected:
        # Report the nearest octave for diagnostics only; never use it as the measured value.
        for k in (-2, -1, 0, 1, 2):
            candidate = raw_bpm * (2 ** k)
            if lo <= candidate <= hi and abs(candidate - expected) < abs(folded - expected):
                folded = candidate
    return {"rawBpm": raw_bpm, "foldedBpm": folded, "confidence": conf}


def estimate_tempo(env: np.ndarray, frame_dt: float, lo: float = 60, hi: float = 200,
                   expected: float | None = None):
    """Compatibility wrapper: returns the advisory folded value, never the raw measurement."""
    details = estimate_tempo_details(env, frame_dt, lo, hi, expected)
    return details["foldedBpm"], details["confidence"]


def grid_phase(peaks, bpm: float, subdiv: int = 1, fixed_off: float | None = None):
    """Phase on a **declared** beat grid (default: every beat).

    v2.3.5: 以前会在 1/2/4 细分里挑命中率最高的那个再断言 ≥0.7——
    等于用「最合身的尺子」量自己。现在细分由 --subdiv 或 plan 显式声明。
    v2.5.2 R2-24: 传入 fixed_off（plan 的 cue 网格锚点）时**不再自由搜索**——
    自由选 offset 等于把挑尺子的自由度从细分挪到了相位（实测 220 ms 的
    offset 照样报「PASS 76.7%」）。fixed 模式下 offset 就是与曲谱对齐的网格，
    音乐偏离它就是偏离，报告如实写。
    v2.7.1 R2-11b: 命中率按 onset 能量加权——与 offset 搜索的 `score += a` 同准则。
    节拍由强 onset（鼓点脉冲）定义；过渡 FX（riser/whoosh 噪声扫频）的**起点**天然
    离网格、落点在网格上，无加权计数把这些弱瞬态与重鼓同权，90BPM 被拖到 0.65。
    加权后 90/120/150BPM = 0.76/0.86/0.87（强 onset top-16 有 87.5% 在网格）。
    无加权计数仍随报告输出（gridHitRateCount），便于核对，不藏数据。
    返回 (offset, 能量加权命中率, subdiv, 无加权命中率)。
    """
    beat = 60.0 / bpm
    step = beat / max(1, int(subdiv))
    if fixed_off is not None:
        best_off = float(fixed_off) % step
    else:
        best_off, best_score = 0.0, -1.0
        for off in np.arange(0.0, step, 0.005):
            score = 0.0
            for t, a in peaks:
                ph = (t - off) % step
                d = min(ph, step - ph)
                if d <= 0.03:
                    score += a
            if score > best_score:
                best_off, best_score = float(off), score
    hit = 0
    hit_w = 0.0
    tot_w = 0.0
    for t, a in peaks:
        ph = (t - best_off) % step
        tot_w += a
        if min(ph, step - ph) <= 0.03:
            hit += 1
            hit_w += a
    rate = hit_w / tot_w if tot_w > 0 else 0.0
    rate_count = hit / max(1, len(peaks))
    return best_off, rate, int(subdiv), rate_count


# ── spectral helpers ───────────────────────────────────────────────────────
def hf_contrast(mono: np.ndarray, sr: int, key_times, duration: float):
    f, t, z = signal.stft(mono, fs=sr, nperseg=2048, noverlap=1536, boundary=None, padded=False)
    p = np.abs(z) ** 2
    hf = p[(f >= 8000) & (f <= 16000)].sum(axis=0)
    total = p.sum(axis=0) + EPS
    hf_db = 10 * np.log10(hf / total + EPS)
    key = np.zeros(len(t), dtype=bool)
    for kt in key_times:
        key |= (t >= kt - 0.35) & (t <= kt + 0.35)
    if not np.any(key) or not np.any(~key):
        return None
    key_med = float(np.median(hf_db[key]))
    rest_med = float(np.median(hf_db[~key]))
    return {"key_db": round(key_med, 2), "rest_db": round(rest_med, 2), "contrast_db": round(key_med - rest_med, 2)}


def silence_spans(mono: np.ndarray, sr: int, threshold_db: float = -45.0, min_len: float = 1.0):
    win = int(0.05 * sr)
    if len(mono) < win:
        return []
    n = len(mono) // win
    rms = np.sqrt(np.mean(mono[: n * win].reshape(n, win) ** 2, axis=1) + EPS)
    db = 20 * np.log10(rms + EPS)
    spans, start = [], None
    for i, v in enumerate(db):
        if v < threshold_db and start is None:
            start = i * 0.05
        elif v >= threshold_db and start is not None:
            if i * 0.05 - start >= min_len:
                spans.append([round(start, 3), round(i * 0.05, 3)])
            start = None
    if start is not None and len(db) * 0.05 - start >= min_len:
        spans.append([round(start, 3), round(len(db) * 0.05, 3)])
    return spans


def _png_write(path: str, rgb: np.ndarray):
    """最小 PNG 编码器（stdlib zlib）：rgb 为 (H, W, 3) uint8。

    频谱图不需要坐标轴——那是 matplotlib 的功能；需要的是「一眼看到能量分布」。
    8 位色 + 一行刻度标注用文字写进报告，图本身保持纯 numpy，甩掉
    Anaconda/NumPy 2.x ABI 冲突这个环境依赖。
    """
    import zlib, struct
    h, w, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[i].tobytes() for i in range(h))  # 0 = filter none
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # 8-bit RGB
    body = chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as fp:
        fp.write(b"\x89PNG\r\n\x1a\n" + body)


def _magma(v: np.ndarray) -> np.ndarray:
    """近似 magma 色表的 5 段线性插值（黑→紫→红→橙→黄白）。v ∈ [0,1]。"""
    stops = np.array([
        [0, 0, 4], [28, 16, 68], [79, 18, 123], [129, 37, 129],
        [181, 54, 122], [229, 80, 100], [251, 135, 97], [254, 194, 135], [252, 253, 191],
    ], dtype=np.float64)
    idx = np.clip(v, 0, 1) * (len(stops) - 1)
    lo = np.floor(idx).astype(int)
    hi = np.minimum(lo + 1, len(stops) - 1)
    frac = (idx - lo)[..., None]
    return (stops[lo] * (1 - frac) + stops[hi] * frac).astype(np.uint8)


def true_peak_dbtp(x: np.ndarray, sr: int, oversample: int = 8) -> float:
    """ITU-R BS.1770 / AES17 真峰值（inter-sample peak），8× 多相过采样。

    R2-01：采样峰值量的是错的物理量——本仓库实测「采样峰 −1.5 dBFS 判 PASS」
    的同一素材，8× 重建波形的 TP 是 −0.94 dBTP，过 AAC 后到 +2.7 dBTP。
    交付门限必须按 DAC 真正重放出来的波形判。
    """
    if x.size == 0:
        return float("-inf")
    y = signal.resample_poly(x, oversample, 1, axis=0)
    return float(20 * np.log10(float(np.max(np.abs(y))) + EPS))


def save_spectrogram(mono: np.ndarray, sr: int, path: str, width: int = 1600, height: int = 480):
    """对数频率轴频谱图，纯 numpy + stdlib PNG（无 matplotlib）。

    log 频率映射：30 Hz .. sr/2 映射到行 0..H；每列 STFT 功率取 dB，
    压到 90 dB 动态范围。左缘 12% 留给频率刻度文字行（黑底，刻度画成 1px 亮线，
    具体数值在 qa-audio.json 里）。
    """
    f, t, z = signal.stft(mono, fs=sr, nperseg=2048, noverlap=1536, boundary=None, padded=False)
    p = 20 * np.log10(np.abs(z) + EPS)
    p = np.clip(p, p.max() - 90, p.max())
    # 时间轴线性重采样到整幅宽度（能量列 → 像素列，逐列插值，不留空洞）
    n_cols = width
    src_cols = np.arange(n_cols) * (p.shape[1] - 1) / max(1, n_cols - 1)
    # log 频率轴：每个像素行 → 一个频率窗口
    f_min, f_max = 30.0, sr / 2
    rows = np.arange(height)
    # 惯例：低频在下。PNG row 0 是顶部 → 顶部 = f_max，底部 = f_min。
    freq_rows = f_max * (f_min / f_max) ** (rows / (height - 1))  # row 0 = 高频(顶)
    img = np.empty((height, n_cols), dtype=np.float64)
    for ci in range(n_cols):
        # 对该像素列位置做相邻 STFT 列的 dB 插值（保留瞬态：取两侧较大者）
        si = src_cols[ci]
        i0, i1 = int(si), min(int(si) + 1, p.shape[1] - 1)
        frac = si - i0
        col_vals = np.maximum(p[:, i0], p[:, i1]) if i1 > i0 else p[:, i0]
        _ = frac
        vals = np.interp(freq_rows, f, col_vals)
        img[:, ci] = np.clip((vals - (p.max() - 90)) / 90.0, 0, 1)
    rgb = _magma(img)
    _png_write(path, rgb)
    return True


# ── main ──────────────────────────────────────────────────────────────────
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--plan", help="out/plan.json for cues and bpm")
    ap.add_argument("--out", default="qa/qa-audio.json")
    ap.add_argument("--spectrogram", default="qa/spectrogram.png")
    ap.add_argument("--tolerance", type=float, default=0.030, help="cue tolerance in seconds")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--subdiv", type=int, default=1, help="declared beat subdivision for the grid check (default 1 = every beat)")
    args = ap.parse_args()

    # R2-02（N07-F5）：--plan 给了却不存在 → 硬错误。旧行为静默把 8 项门禁
    # 缩成 6 项还打全绿——路径打一个错字就能假绿交付。
    if args.plan and not os.path.exists(args.plan):
        print(f"[error] [E_PLAN_MISSING] --plan {args.plan} not found. "
              "Without a plan the cue/HF/tempo gates silently drop — refusing to fake-green.",
              file=sys.stderr)
        sys.exit(2)
    plan = None
    if args.plan:
        try:
            with open(args.plan, encoding="utf-8") as fh:
                plan = json.load(fh)
        except json.JSONDecodeError as e:
            print(f"[error] [E_PLAN_MISSING] --plan {args.plan} is not valid JSON: {e}",
                  file=sys.stderr)
            sys.exit(2)
        try:
            expected_bpm = float(plan["audio"]["bpm"])
            cues = list(plan["audio"].get("cues") or [])
        except (KeyError, TypeError, ValueError):
            # R3-审计（RT-06 F10）：以前合法但残缺的 plan 直接 KeyError 崩成
            # traceback、exit 1——脚本无法路由。降级为硬错误退出码 2，如实说明
            # cue / tempo / HF 这些 gate 无法执行，不再假绿。
            print(f"[error] [E_PLAN_INCOMPLETE] --plan {args.plan} lacks audio.bpm/cues; "
                  "the cue / tempo / HF gates cannot run", file=sys.stderr)
            sys.exit(2)
    else:
        expected_bpm = None
        cues = []

    spec_audio = ((plan or {}).get("spec") or {}).get("audio") or {}
    premium = any(key in spec_audio for key in ("bgm", "beats", "master", "duck"))
    if premium and spec_audio.get("beats", {}).get("bpm"):
        expected_bpm = float(spec_audio["beats"]["bpm"])
    master_cfg = spec_audio.get("master") or {}

    mono, stereo, sr, channels, original_sr = load_audio(args.audio)
    dur = len(mono) / sr
    peak = float(np.max(np.abs(stereo))) if len(stereo) else 0.0
    rms = float(np.sqrt(np.mean(mono ** 2) + EPS))
    clip = int(np.sum(np.abs(stereo) >= 0.999))
    # R2-01（N03+N07 交叉实证）：采样峰不是交付门限，inter-sample 峰才是。
    tp_dbtp = true_peak_dbtp(stereo, sr)
    lra = loudness_range_lufs(stereo, sr, channels)
    bands, band_unavailable = band_energy_ratios(mono, sr, original_sr)
    correlation = stereo_correlation(stereo)
    ffmetrics = ffmpeg_loudnorm_metrics(args.audio) if premium else None
    lra_measured = float(ffmetrics["input_lra"]) if ffmetrics and ffmetrics.get("input_lra") not in (None, "-inf") else lra

    env, frame_dt, _, pad_s = onset_envelope(mono, sr)
    # 减去前置静音偏移还原真实 onset 时间。STFT 窗中心会让峰时偏 ~n_fft/2，
    # t=0 的峰可能落在略负处——允许到 -pad_s 并钳到 0（垫的是静音，不会有假峰）。
    peaks = [(max(0.0, t - pad_s), e) for (t, e) in pick_peaks(env, frame_dt) if t - pad_s >= -pad_s]
    tempo_details = estimate_tempo_details(env, frame_dt, expected=expected_bpm)
    raw_bpm = tempo_details["rawBpm"]
    folded_bpm = tempo_details["foldedBpm"]
    tempo_conf = tempo_details["confidence"]
    bpm = raw_bpm
    # R2-24（N07-F3）：细分与相位都**锚定在 plan 自己的 cue 网格上**——
    # ① subdiv 取「能解释最多 cue 间距的**最粗** 1/2^k」而不是最小间距；
    # ② offset 不再全区间自由搜索（220 ms 的 offset 照样报 PASS，等于把挑尺子
    #    的自由度从细分挪到了相位）。锚不住 plan 网格时如实走低分。
    subdiv = args.subdiv
    grid_off = None
    # R2-25 配套：synth 在 plan.audio.subdiv **声明**自己的拍细分（半拍 hat → 2）。
    # 优先用声明值——这是音乐自己的网格，比从画面 cue 间距推断更准（card 固定秒长
    # 在非 120 BPM 下非拍倍数，cue 推断会漏掉半拍 hat）。锚定到拍起点，不自由搜索。
    declared = (plan or {}).get("audio", {}).get("subdiv")
    if bpm and declared and args.subdiv == 1:
        subdiv = int(declared)
        beat = 60.0 / bpm
        grid_off = (float(cues[0]["t"]) % (beat / subdiv)) if cues else 0.0
    elif bpm and len(cues) >= 3 and args.subdiv == 1:
        beat = 60.0 / bpm
        for k in (1, 2, 4):
            step_try = beat / k
            tol = step_try * 0.12
            t0 = float(cues[0]["t"])
            ok_all = True
            for c in cues[1:]:
                g = float(c["t"]) - t0
                m = g / step_try
                if abs(m - round(m)) * step_try > max(tol, 0.02):
                    ok_all = False
                    break
            if ok_all:
                subdiv = k
                grid_off = t0 % step_try
                break
    offset, hit_rate, grid_subdiv, hit_rate_count = grid_phase(peaks, bpm, subdiv, fixed_off=grid_off) if bpm else (None, None, None, None)

    cue_rows = []
    matched = 0
    near = 0
    for c in cues:
        t = float(c["t"])
        if peaks:
            nearest = min(peaks, key=lambda p: abs(p[0] - t))
            d = nearest[0] - t
        else:
            d = None
        # A cue in a deliberate drop-out may have no onset; exclude it from the
        # denominator but keep it visible in the report.
        has_onset = d is not None and abs(d) <= 0.15
        if has_onset:
            near += 1
        ok = d is not None and abs(d) <= args.tolerance
        if ok:
            matched += 1
        cue_rows.append({"t": t, "id": c.get("id"), "kind": c.get("kind"), "delta": None if d is None else round(d, 4), "near": has_onset, "pass": ok})
    # 分母用**全部 cue**：没有 onset 的 cue 记 miss，而不是从分母里剔除。
    # 旧逻辑 `matched / near` 最坏情况下只要 20%×80% 就 PASS，报告证明不了节奏。
    align_rate = matched / max(1, len(cues))
    coverage = near / max(1, len(cues))

    # R2-05 配套（N08-F3）：关键窗口不只是 card——片头揭示与片尾 impact 同样是
    # 「点缀该亮」的位置；只有 opening 的短 plan 也必须产出 HF 行（N07-F5）。
    # 'start' 从不是真实 cue kind（timeline 发 opening/card/style/more/flash/ending）；
    # 点缀实际落在 card/opening/ending/more，key 窗须与 synth 一致。
    key_times = [c["t"] for c in cues if c.get("kind") in ("card", "opening", "ending", "more")]
    hf = hf_contrast(mono, sr, key_times, dur)
    silences = silence_spans(mono, sr)

    checks = []
    target_lufs = float(master_cfg.get("targetLufs", -14.0)) if premium else -14.0
    peak_ceiling = float(master_cfg.get("truePeakCeiling", -1.0)) if premium else -1.0

    # 三档语义（v2.3.5）：
    #   fail     —— 交付物是错的（削波、卡点错位）
    #   contract —— 交付物不合格但还能修（峰值/响度/死寂）；--strict 下判失败
    #   advisory —— 音乐**好不好听**（节奏网格、HF 克制、BPM 识别）；任何情况下都只提示
    # 之前只有两档 + 「--strict 把所有 WARN 变失败」，等于合成器占位床必然把
    # `build --strict` 打成永久红 —— 红门禁和假绿一样没用。
    def chk(name, ok, detail, level="fail"):
        status = "PASS" if ok else {"fail": "FAIL", "contract": "WARN", "advisory": "ADVISORY"}[level]
        checks.append({"name": name, "status": status, "level": level, "detail": detail})

    # R2-01：峰值门禁以 dBTP 为准（采峰值一并报告，便于定位差异来源）。
    chk("peak (true, 8x)", tp_dbtp <= peak_ceiling,
        f"{tp_dbtp:.2f} dBTP true-peak (≤ {peak_ceiling:.2f} dBTP) · sample {20*np.log10(peak+EPS):.2f} dBFS", level="contract")
    chk("clipping", clip == 0, f"{clip} samples ≥ 0.999")
    chk("integrated loudness", abs(integrated_lufs(stereo, sr, channels) - target_lufs) <= 1.0,
        f"{integrated_lufs(stereo, sr, channels):.2f} LUFS (target {target_lufs:.2f} ±1)", level="contract")
    if expected_bpm:
        if raw_bpm:
            chk("tempo", abs(raw_bpm - expected_bpm) <= 2.0,
                f"raw {raw_bpm:.2f} BPM, folded {folded_bpm:.2f} BPM, expected {expected_bpm} (conf {tempo_conf:.2f}; folded is advisory)",
                level="advisory")
            chk("tempo confidence", tempo_conf is not None and tempo_conf >= 0.05,
                f"raw tempo confidence {tempo_conf:.2f} (floor 0.05)", level="contract")
        else:
            chk("tempo confidence", False,
                f"no reliable raw tempo (confidence {tempo_conf}); folded expectation is not a measurement", level="contract")
    elif raw_bpm:
        chk("tempo", True, f"raw {raw_bpm:.2f} BPM (no plan expectation; folded {folded_bpm:.2f})")
    if cues:
        chk("cue alignment", align_rate >= 0.8,
            f"{matched}/{len(cues)} cues within ±{int(args.tolerance*1000)}ms "
            f"({align_rate*100:.1f}%; {near} cue(s) had a nearby onset)")
    if hit_rate is not None:
        chk("beat grid", hit_rate >= 0.7, f"{hit_rate*100:.1f}% energy-weighted onsets on 1/{grid_subdiv} grid (offset {offset*1000:.0f} ms; {hit_rate_count*100:.0f}% by count)", level="advisory")
    chk("silence", len(silences) == 0, f"{len(silences)} spans ≥1 s below -45 dB", level="contract")
    if hf:
        chk("HF restraint", hf["contrast_db"] >= 6.0, f"8–16 kHz key vs rest: {hf['contrast_db']:+.2f} dB (target ≥ +6)", level="advisory")
    else:
        # 无点缀 key 窗（如纯 flash plan）时 HF 对比不可测——仍要产出这一行，
        # 否则 R2-02「checks complete」会把「少一项」判成 FAIL。advisory 不阻塞。
        chk("HF restraint", True, "no key/rest window split (no ornament cues); HF contrast not measurable", level="advisory")

    if premium:
        chk("loudness range", 6.0 <= lra_measured <= 9.0,
            f"{lra_measured:.2f} LU LRA (target 6–9)", level="contract")
        if bands["mid250_2000"] is None:
            chk("midrange energy", True, "N/A: source sample rate cannot contain 250–2000 Hz", level="advisory")
        else:
            chk("midrange energy", .25 <= bands["mid250_2000"] <= .65,
                f"250–2000 Hz {bands['mid250_2000']*100:.1f}% of power (target 25–65%)", level="contract")
        if bands["low20_120"] is None:
            chk("low-frequency energy", True, "N/A: source sample rate cannot contain 20–120 Hz", level="advisory")
        else:
            chk("low-frequency energy", bands["low20_120"] <= .35,
                f"20–120 Hz {bands['low20_120']*100:.1f}% of power (target ≤35%)", level="contract")
        if bands["high16k_24k"] is None:
            chk("high-frequency limit", True, "N/A: source sample rate cannot contain the full 16–24 kHz band", level="advisory")
        else:
            chk("high-frequency limit", bands["high16k_24k"] <= .05,
                f"16–24 kHz {bands['high16k_24k']*100:.2f}% of power (target ≤5%)", level="contract")
        chk("stereo correlation", correlation < .9,
            f"L/R correlation {correlation:.3f} (target <0.90)", level="contract")

    # R2-02 补完：有 plan 时门禁必须齐全——任何一项被静默吞掉本身就是 FAIL，
    # 而不是「少一项也全绿」。
    if plan is not None:
        present = {c["name"] for c in checks}
        needed = ["peak (true, 8x)", "clipping", "integrated loudness",
                  "cue alignment", "beat grid", "silence", "HF restraint"]
        if premium:
            needed += ["loudness range", "midrange energy", "low-frequency energy",
                       "high-frequency limit", "stereo correlation"]
        if expected_bpm:
            needed += ["tempo confidence"]
        absent = [n for n in needed if n not in present]
        if absent:
            checks.append({"name": "checks complete", "status": "FAIL", "level": "fail",
                           "detail": "gates silently dropped: " + ", ".join(absent)})

    report = {
        "file": os.path.abspath(args.audio),
        "duration": round(dur, 3),
        "sampleRate": original_sr,
        "originalSampleRate": original_sr,
        "measurementSampleRate": sr,
        "channels": channels,
        "expectedBpm": expected_bpm,
        "rawBpm": None if raw_bpm is None else round(raw_bpm, 3),
        "foldedBpm": None if folded_bpm is None else round(folded_bpm, 3),
        "detectedBpm": None if raw_bpm is None else round(raw_bpm, 3),
        "tempoConfidence": None if tempo_conf is None else round(tempo_conf, 3),
        "beatOffset": None if offset is None else round(offset, 4),
        "gridHitRate": None if hit_rate is None else round(hit_rate, 4),
        "gridHitRateCount": None if hit_rate_count is None else round(hit_rate_count, 4),
        "gridSubdivision": grid_subdiv,
        "cueCoverage": round(coverage, 4) if cues else None,
        "peakDbfs": round(20 * np.log10(peak + EPS), 3),
        "rmsDbfs": round(20 * np.log10(rms + EPS), 3),
        "crestDb": round(20 * np.log10(peak / (rms + EPS) + EPS), 3),
        "clippingSamples": clip,
        "peakDbfs": round(20 * np.log10(peak + EPS), 3),
        "truePeakDbtp": round(tp_dbtp, 3),
        "integratedLufs": round(integrated_lufs(stereo, sr, channels), 3),
        "loudnessRangeLu": round(lra_measured, 3),
        "loudnessRangeSource": "ffmpeg-loudnorm" if ffmetrics else "numpy-r128",
        "bandEnergy": bands,
        "bandEnergyUnavailable": band_unavailable,
        "stereoCorrelation": round(correlation, 6),
        "ffmpegLoudnorm": ffmetrics,
        "premium": premium,
        "hf": hf,
        "silence": silences,
        "cues": cue_rows,
        "checks": checks,
        "summary": {
            "pass": sum(1 for c in checks if c["status"] == "PASS"),
            "warn": sum(1 for c in checks if c["status"] == "WARN"),
            "advisory": sum(1 for c in checks if c["status"] == "ADVISORY"),
            "fail": sum(1 for c in checks if c["status"] == "FAIL"),
        },
    }

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    json.dump(report, open(args.out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    if args.spectrogram:
        save_spectrogram(mono, sr, args.spectrogram)

    for c in checks:
        print(f"[{c['status']}] {c['name']}  {c['detail']}")
    s = report["summary"]
    print(f"\n{s['pass']} pass · {s['warn']} warn · {s['advisory']} advisory · {s['fail']} fail  ->  {args.out}")
    # 只有 fail 与 contract-WARN 会让 --strict 失败；advisory 永远不拦交付。
    if s["fail"] or (args.strict and s["warn"]):
        sys.exit(1)


if __name__ == "__main__":
    main()
