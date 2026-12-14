#!/usr/bin/env python3
"""synth_audio.py — deterministic legacy synth + opt-in V3 premium score.

Legacy specs (no audio.bgm/beats/master/duck) keep the original byte path. V3 opts in
through those optional fields and adds style-aware 27-family orchestration, CC0 drum
one-shots, card dropout, cue impacts/risers, VO ducking, stereo width, corrective band
balance, gated LUFS mastering and a lookahead true-peak limiter.

`python synth_audio.py --out audio/demo.wav` writes the unchanged 8 s legacy demo.
`python synth_audio.py --plan out/plan.json --out out/audio/mix.wav` consumes the plan;
premium behavior is selected only when plan.spec.audio contains a V3 opt-in field.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

# 必须在 import numpy 之前钉死 BLAS 线程数：负载高的机器上 OpenBLAS 默认线程池
# 会 "Memory allocation still failed after 10 retries" 直接崩掉整段合成
# （v4.14.0 出 demo 实测）。音频 DSP 是单流，1 线程足够且更可复现。
for _v in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS'):
    os.environ.setdefault(_v, '1')

import numpy as np
from scipy import signal
from scipy.io import wavfile

SR = 48000
BPM = 120
BEAT = 60.0 / BPM          # 0.5 s
BAR = 4 * BEAT             # 2.0 s

# ----------------------------------------------------------------------------- utils
def t_axis(dur: float) -> np.ndarray:
    return np.arange(int(round(dur * SR)), dtype=np.float64) / SR


def place(buf: np.ndarray, x: np.ndarray, start_sec: float, gain: float = 1.0) -> None:
    i = int(round(start_sec * SR))
    if i >= buf.shape[-1]:
        return
    n = min(len(x), buf.shape[-1] - i)
    buf[..., i:i + n] += gain * x[..., :n]


def lowpass(x: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, min(cutoff, SR / 2 - 100) / (SR / 2), btype="low", output="sos")
    return signal.sosfilt(sos, x, axis=-1)


def highpass(x: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, max(cutoff, 20) / (SR / 2), btype="high", output="sos")
    return signal.sosfilt(sos, x, axis=-1)


def bandpass(x: np.ndarray, lo: float, hi: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, [lo / (SR / 2), min(hi, SR / 2 - 100) / (SR / 2)], btype="band", output="sos")
    return signal.sosfilt(sos, x, axis=-1)


def adsr(n: int, a: float = 0.005, d: float = 0.08, s: float = 0.6, r: float = 0.12) -> np.ndarray:
    a_n, d_n, r_n = (max(1, int(v * SR)) for v in (a, d, r))
    s_n = max(1, n - a_n - d_n - r_n)
    env = np.concatenate([
        np.linspace(0, 1, a_n, endpoint=False),
        np.linspace(1, s, d_n, endpoint=False),
        np.full(s_n, s),
        np.linspace(s, 0, r_n),
    ])
    return env[:n] if len(env) >= n else np.pad(env, (0, n - len(env)))


def exp_decay(t: np.ndarray, k: float) -> np.ndarray:
    return np.exp(-k * t)


def noise(n: int, seed: int = 7) -> np.ndarray:
    return np.random.default_rng(seed).standard_normal(n)


def note_freq(name: str) -> float:
    """'A3' / 'C#4' / 'Bb2' -> Hz."""
    names = {"C": 0, "C#": 1, "Db": 1, "D": 2, "D#": 3, "Eb": 3, "E": 4, "F": 5,
             "F#": 6, "Gb": 6, "G": 7, "G#": 8, "Ab": 8, "A": 9, "A#": 10, "Bb": 10, "B": 11}
    pitch = names[name[:-1]]
    octave = int(name[-1])
    return 440.0 * (2 ** ((pitch - 9) / 12 + (octave - 4)))


CHORDS = {
    "Am": ["A3", "C4", "E4"], "C": ["C4", "E4", "G4"], "F": ["F3", "A3", "C4"],
    "G": ["G3", "B3", "D4"], "Dm": ["D4", "F4", "A4"], "Em": ["E4", "G4", "B4"],
    "E": ["E4", "G#4", "B4"],  # harmonic-minor V of Am (segment 7 ends on E)
}
CHORD_TABLE = [("Am", "F"), ("C", "G"), ("F", "G"), ("C", "F"), ("Am", "G"), ("Am", "Em"),
               ("Dm", "E"), ("C", "G"), ("Dm", "G"), ("F", "G"), ("Am", "F")]

# ----------------------------------------------------------------------------- instruments
def kick(dur: float = 0.5, f0: float = 52, f1: float = 110, decay: float = 11) -> np.ndarray:
    t = t_axis(dur)
    freq = f0 + f1 * np.exp(-t * 30)
    phase = 2 * np.pi * np.cumsum(freq) / SR
    x = np.sin(phase) * exp_decay(t, decay)
    return np.tanh(x * 1.4)


def snare(dur: float = 0.25, seed: int = 3) -> np.ndarray:
    t = t_axis(dur)
    tone = np.sin(2 * np.pi * 180 * t) * exp_decay(t, 22) * 0.5
    n = noise(len(t), seed) * exp_decay(t, 18) * 0.8
    return highpass(tone + n, 900)


def clap(dur: float = 0.25, seed: int = 11) -> np.ndarray:
    t = t_axis(dur)
    n = noise(len(t), seed)
    out = np.zeros_like(t)
    for delay in (0.0, 0.011, 0.023):
        shifted = np.zeros_like(t)
        i = int(delay * SR)
        shifted[i:] = n[:len(t) - i]
        out += shifted * exp_decay(t, 40)
    return bandpass(out, 900, 5000)


def hat(dur: float = 0.07, seed: int = 5, open_: bool = False) -> np.ndarray:
    t = t_axis(dur if not open_ else 0.35)
    n = noise(len(t), seed)
    return highpass(n * exp_decay(t, 12 if open_ else 55), 7000)


def crash(dur: float = 2.2, seed: int = 21) -> np.ndarray:
    t = t_axis(dur)
    n = noise(len(t), seed)
    return highpass(n * exp_decay(t, 2.5), 4000) * 0.7


def sub_boom(dur: float = 0.9) -> np.ndarray:
    t = t_axis(dur)
    return np.sin(2 * np.pi * 45 * t) * exp_decay(t, 3.2)


def riser(dur: float = 2.0, seed: int = 9) -> np.ndarray:
    t = t_axis(dur)
    n = noise(len(t), seed)
    env = np.linspace(0, 1, len(t)) ** 2
    # sweep the band centre upwards
    out = np.zeros_like(n)
    for i in range(0, len(n), 4096):
        seg = n[i:i + 4096]
        centre = 400 + 6000 * (i / len(n))
        out[i:i + len(seg)] = bandpass(seg, centre * 0.7, centre * 1.4)
    return out * env * 0.5


def reverse_crash(dur: float = 1.2, seed: int = 31) -> np.ndarray:
    return crash(dur, seed)[::-1]


def whoosh(dur: float = 0.5, seed: int = 41) -> np.ndarray:
    t = t_axis(dur)
    n = noise(len(t), seed)
    out = np.zeros_like(n)
    for i in range(0, len(n), 1024):
        seg = n[i:i + 1024]
        k = i / len(n)
        out[i:i + len(seg)] = lowpass(highpass(seg, 300 + 3000 * k), 1200 + 6000 * k)
    env = np.sin(np.linspace(0, np.pi, len(t))) ** 2
    return out * env * 0.45


def pluck(freq: float, dur: float = 0.8, harmonics: int = 8, decay: float = 5) -> np.ndarray:
    t = t_axis(dur)
    x = np.zeros_like(t)
    for n in range(1, harmonics + 1):
        x += (1.0 / n) * np.sin(2 * np.pi * freq * n * t) * exp_decay(t, decay * (0.4 + 0.35 * n))
    return x * 0.5


def epiano(freq: float, dur: float = 0.6, index: float = 1.6, ratio: float = 2.0) -> np.ndarray:
    t = t_axis(dur)
    mod = np.sin(2 * np.pi * freq * ratio * t) * index * exp_decay(t, 3.5)
    return np.sin(2 * np.pi * freq * t + mod) * adsr(len(t), 0.003, 0.2, 0.35, 0.2)


def bell(freq: float, dur: float = 1.4, ratio: float = 2.76) -> np.ndarray:
    t = t_axis(dur)
    mod = np.sin(2 * np.pi * freq * ratio * t) * 2.0 * exp_decay(t, 2.0)
    return np.sin(2 * np.pi * freq * t + mod) * exp_decay(t, 1.6)


def supersaw(freq: float, dur: float = 0.5, voices: int = 5, detune: float = 0.12) -> np.ndarray:
    t = t_axis(dur)
    x = np.zeros_like(t)
    for v in range(voices):
        f = freq * (1 + detune * (v - (voices - 1) / 2))
        saw = 2 * ((f * t) % 1.0) - 1
        x += saw
    return lowpass(x / voices, 4500) * adsr(len(t), 0.01, 0.1, 0.8, 0.15)


def square_lead(freq: float, dur: float = 0.2) -> np.ndarray:
    t = t_axis(dur)
    return np.sign(np.sin(2 * np.pi * freq * t)) * exp_decay(t, 8) * 0.3


def triangle_lead(freq: float, dur: float = 0.2) -> np.ndarray:
    t = t_axis(dur)
    return (2 / np.pi) * np.arcsin(np.sin(2 * np.pi * freq * t)) * exp_decay(t, 6) * 0.4


def eight08(freq: float, dur: float = 0.9) -> np.ndarray:
    t = t_axis(dur)
    x = np.sin(2 * np.pi * freq * t) * exp_decay(t, 2.5)
    return np.tanh(x * 2.2) * 0.6


def flute(freq: float, dur: float = 0.8) -> np.ndarray:
    t = t_axis(dur)
    vib = 1 + 0.006 * np.sin(2 * np.pi * 5 * t)
    x = np.sin(2 * np.pi * freq * vib * t) + 0.18 * np.sin(2 * np.pi * 3 * freq * t)
    breath = bandpass(noise(len(t), 13), 1200, 3200) * 0.08
    return (x * 0.5 + breath) * adsr(len(t), 0.03, 0.1, 0.7, 0.2)


# ----------------------------------------------------------------------------- mix utilities
def make_ir(dur: float = 2.2, seed: int = 77) -> np.ndarray:
    t = t_axis(dur)
    n = len(t)
    rng = np.random.default_rng(seed)
    ir = np.zeros((2, n))
    for ch in range(2):
        ir[ch] = rng.standard_normal(n) * exp_decay(t, 3.2)
        ir[ch] = lowpass(ir[ch], 9000)
    ir /= np.sqrt((ir ** 2).sum(axis=1, keepdims=True))
    return ir


def reverb_stereo(x: np.ndarray, ir: np.ndarray, wet: float = 0.22) -> np.ndarray:
    """x: mono (n,) -> stereo (2,n)."""
    if x.ndim == 2:
        x = x.mean(axis=0)
    out = np.vstack([
        signal.fftconvolve(x, ir[ch])[:len(x)] for ch in range(2)
    ])
    dry = np.vstack([x, x])
    return dry * (1 - wet) + out * wet


def kick_sidechain(n: int, kicks: list[float], depth: float = 0.55) -> np.ndarray:
    """Kick 侧链：压 music 总线。

    v2.5.1：释放从 120 ms 指数改成 320 ms 余弦——原曲线在 kick 后 ~0.12 s
    会形成一个「能量回升」的假 onset，qa 的 beat grid 把它当成拍点之外的音头，
    命中率被拖到 60%。余弦包络的导数是连续的，回升是斜坡不是音头。
    """
    env = np.ones(n)
    a = int(0.005 * SR)
    r = int(0.32 * SR)
    span = max(1, a + r)
    # 余弦下降沿：1 → 0，两端斜率为 0（无拐点 = 无 flux 峰）
    shape = 0.5 * (1 + np.cos(np.linspace(0, np.pi, span)))
    for k in kicks:
        i = int(round(k * SR))
        if i >= n:
            continue
        seg = shape[:min(n - i, span)]
        env[i:i + len(seg)] *= 1 - depth * seg
    return env


def _k_weight(x: np.ndarray, sr: int) -> np.ndarray:
    """ITU-R BS.1770-4 K-weighting（高频架 + 高通），用于 LUFS 测量。"""
    from scipy import signal
    if sr == 48000:
        b1 = [1.53512485958697, -2.69169618940638, 1.19839281085285]
        a1 = [1.0, -1.69065929318241, 0.73248077421585]
        b2 = [1.0, -2.0, 1.0]
        a2 = [1.0, -1.99004745483398, 0.99007225036621]
    else:
        # 非 48k：用双线性变换从模拟原型近似（架 +4dB@1681Hz，高通 38Hz）。
        import math
        f0 = 1681.0; G = 4.0; Q = 0.707
        A = 10 ** (G / 40); w0 = 2 * math.pi * f0 / sr
        cw = math.cos(w0); sw = math.sin(w0); alpha = sw / (2 * Q)
        b0 = A * ((A + 1) + (A - 1) * cw + 2 * math.sqrt(A) * alpha)
        b1c = -2 * A * ((A - 1) + (A + 1) * cw)
        b2c = A * ((A + 1) + (A - 1) * cw - 2 * math.sqrt(A) * alpha)
        a0 = (A + 1) - (A - 1) * cw + 2 * math.sqrt(A) * alpha
        a1c = 2 * ((A - 1) - (A + 1) * cw)
        a2c = (A + 1) - (A - 1) * cw - 2 * math.sqrt(A) * alpha
        b1 = [b0 / a0, b1c / a0, b2c / a0]; a1 = [1.0, a1c / a0, a2c / a0]
        wc = 2 * math.pi * 38.0 / sr; c = math.cos(wc); s = math.sin(wc)
        al = s / (2 * 0.5)
        b2 = [1.0, -2.0, 1.0]; a2 = [1 + al, -2 * c, 1 - al]
        a2 = [v / a2[0] for v in a2]
    axis = 1 if (x.ndim == 2 and x.shape[0] <= 2) else 0
    y = signal.lfilter(b1, a1, x, axis=axis)
    return signal.lfilter(b2, a2, y, axis=axis)


def integrated_lufs_synth(x: np.ndarray, sr: int) -> float:
    """K-weighted 积分响度（无门限近似；密集配乐床与门限版差 <0.3 LU）。"""
    y = _k_weight(x, sr)
    if y.ndim == 1:
        return -0.691 + 10 * np.log10(float(np.mean(y ** 2)) + 1e-12)
    time_axis = 1 if y.shape[0] <= 2 else 0
    ms = np.mean(y ** 2, axis=time_axis)
    return -0.691 + 10 * np.log10(float(np.sum(ms)) + 1e-12)


def master(x: np.ndarray, peak_db: float = -1.5, drive: float = 1.1,
           target_lufs: float = -14.0) -> np.ndarray:
    """Master bus: soft-clip → LUFS 闭环归一 → 峰值天花板。

    v2.3.5: 峰值 -0.6→-1.5 dB，留余量给 AAC/loudnorm。
    v2.5.2 R2-27（N07-F7）：旧版只做峰值归一，响度随 BPM/时长漂 2.9 dB
    （8s@90=-10.9、41s@120=-12.5 LUFS），独立 `qa:audio` 量直出 wav 必 WARN。
    现在 BS.1770 闭环迭代到 -14 LUFS，再压峰值天花板——直出即交付级响度，
    与 concat 的 loudnorm 目标一致（后者此时增益≈0）。
    """
    x = np.tanh(x * drive)
    ceiling = 10 ** (peak_db / 20)
    for _ in range(3):
        lufs = integrated_lufs_synth(x, SR)
        x = x * (10 ** ((target_lufs - lufs) / 20))
        peak = np.max(np.abs(x)) or 1.0
        if peak > ceiling:
            x = x / peak * ceiling
    return x


# ----------------------------------------------------------------------------- V3 premium score
ROOT = Path(__file__).resolve().parents[1]
DOCTRINE_PATH = ROOT / "content" / "style-doctrine.json"
DRUM_MANIFEST = ROOT / "assets" / "audio" / "drums" / "manifest.json"

RECIPE_ALIASES = {
    "8bit": "pixel-8bit", "datarace": "data-viz", "glitch": "cyber-glitch",
    "threed": "three-d", "inkwash": "ink-wash", "greatwall": "great-wall",
    "cyberpixel": "cyber-pixel",
}

# lead wave, transpose, cutoff, drum pattern, arp, pad gain, lead gain, swing, width, pad wave
FAMILY_CONFIG = {
    "chiptune-neon": ("square", 0, 4200, "pop", (0, 7, 12, 7), .10, .10, .000, .80, "square"),
    "glitch-signal": ("square", -2, 2600, "glitch", (0, 1, 6, 7), .08, .12, .010, .90, "saw"),
    "8bit-arcade": ("chip", 2, 5000, "arcade", (0, 4, 7, 12), .09, .11, .000, .70, "square"),
    "ink-breath": ("flute", 0, 1800, "sparse", (0, 3, 7, 10), .12, .08, .000, 1.10, "string"),
    "ritual-bronze": ("bell", 0, 3000, "ceremonial", (0, 7, 12, 16), .11, .09, .000, .85, "bell"),
    "epic-landscape": ("supersaw", -5, 3200, "trailer", (0, 3, 7, 12), .16, .10, .000, 1.20, "string"),
    "marker-pluck": ("marimba", 2, 3800, "light", (0, 4, 7, 9), .08, .12, .000, .75, "marimba"),
    "material-resonance": ("metal", -3, 3400, "industrial", (0, 6, 10, 13), .10, .10, .000, .95, "metal"),
    "data-ticks": ("triangle", 0, 4600, "ticks", (0, 2, 4, 7), .07, .13, .000, .80, "triangle"),
    "ui-clicks": ("epiano", 0, 4200, "light", (0, 5, 7, 12), .08, .10, .000, .70, "epiano"),
    "pop-geometry": ("marimba", 0, 4000, "pop", (0, 4, 7, 12), .09, .12, .000, .85, "marimba"),
    "minimal-piano": ("epiano", 0, 2400, "sparse", (0, 7, 12, 16), .10, .07, .000, .65, "epiano"),
    "vertical-pulse": ("square", 0, 4800, "drive", (0, 3, 7, 10), .08, .13, .000, .90, "square"),
    "kinetic-vocal": ("supersaw", -2, 3600, "drive", (0, 1, 3, 7), .09, .14, .010, 1.00, "saw"),
    "swiss-mechanical": ("triangle", 0, 3400, "mechanical", (0, 2, 5, 9), .08, .11, .000, .75, "triangle"),
    "editorial-strings": ("pluck", -2, 2800, "brush", (0, 3, 7, 10), .13, .09, .000, 1.05, "string"),
    "brutal-industrial": ("supersaw", -4, 2400, "industrial", (0, 1, 6, 11), .10, .13, .000, .95, "saw"),
    "vapor-pad": ("supersaw", -3, 3000, "boombap", (0, 3, 7, 10), .16, .10, .020, 1.25, "string"),
    "blueprint-pulse": ("triangle", 0, 3000, "ticks", (0, 5, 7, 12), .08, .11, .000, .80, "pulse"),
    "riso-lofi": ("pluck", 1, 2300, "lofi", (0, 3, 5, 10), .11, .09, .030, 1.00, "marimba"),
    "generative-granular": ("bell", 0, 5200, "sparse", (0, 2, 7, 14), .09, .10, .000, 1.20, "glass"),
    "wireframe-air": ("glass", -2, 4200, "sparse", (0, 7, 12, 19), .12, .08, .000, 1.20, "string"),
    "skeleton-mechanism": ("metal", -1, 3200, "mechanical", (0, 3, 6, 10), .08, .12, .000, .85, "metal"),
    "fractal-shepard": ("bell", 0, 5600, "sparse", (0, 12, 19, 24), .10, .09, .000, 1.25, "glass"),
    "firework-cinematic": ("bell", 0, 4800, "cinematic", (0, 7, 12, 16), .12, .12, .000, 1.15, "glass"),
    "terrain-drone": ("supersaw", -5, 1800, "sparse", (0, 3, 7, 14), .15, .07, .000, 1.10, "string"),
    "network-pulse": ("chip", 0, 4400, "ticks", (0, 4, 7, 11), .08, .12, .000, .90, "pulse"),
    "electronic-generic": ("supersaw", 0, 3600, "pop", (0, 7, 12, 7), .10, .10, .000, .90, "string"),
}

# kick, snare/clap, hat, bass positions inside a 4-beat bar
DRUM_PATTERNS = {
    "pop": ((0, 2.5), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.5, 2.5)),
    "sparse": ((0,), (2,), (0, 1, 2, 3), (0, 2)),
    "glitch": ((0, 1.75, 2.5), (1, 3), (0, .75, 1.5, 2, 2.75, 3.5), (0, 1.5, 2.75)),
    "arcade": ((0, 2), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1, 2, 3)),
    "ceremonial": ((0, 2), (2,), (0, 1, 2, 3), (0, 2)),
    "trailer": ((0, 1.5, 2.5), (2,), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.5, 2.5)),
    "light": ((0, 2), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 2, 3)),
    "industrial": ((0, 1.5, 2.5), (1, 3), (0, .25, 1, 1.75, 2, 2.5, 3, 3.5), (0, .75, 2, 2.75)),
    "ticks": ((0, 2), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.5, 2.5)),
    "drive": ((0, 1.5, 2.5), (1, 3), (0, .25, .5, .75, 1, 1.5, 2, 2.5, 3, 3.5), (0, .75, 1.5, 2.5, 3.25)),
    "mechanical": ((0, 2), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1, 2, 3)),
    "brush": ((0, 2.5), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.5, 2.5)),
    "boombap": ((0, 1.75, 2.5), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.5, 2.5)),
    "lofi": ((0, 2.25), (1, 3), (0, .5, 1, 1.5, 2, 2.5, 3, 3.5), (0, 1.75, 2.5)),
    "cinematic": ((0, 2), (1, 3), (0, 1, 2, 3), (0, 2)),
}


def _premium_requested(plan: dict | None) -> bool:
    audio = ((plan or {}).get("spec") or {}).get("audio") or {}
    return any(key in audio for key in ("bgm", "beats", "master", "duck"))


def _load_doctrine() -> dict:
    with open(DOCTRINE_PATH, encoding="utf-8") as fh:
        return json.load(fh)


def _style_from_page(page: str) -> str:
    raw = str(page or "").split("?", 1)[0]
    name = Path(raw).stem
    if name.startswith("recipe-"):
        name = name[len("recipe-"):]
    return RECIPE_ALIASES.get(name, name)


def _style_timeline(plan: dict, doctrine: dict) -> list[tuple[float, float, str]]:
    known = set((doctrine.get("styles") or {}).keys())
    rows = []
    for segment in (plan or {}).get("segments") or []:
        if segment.get("kind") != "style":
            continue
        style = _style_from_page(segment.get("page", ""))
        if style not in known:
            style = str((segment.get("copy") or {}).get("style") or "")
        if style in known:
            rows.append((float(segment.get("start", 0)), float(segment.get("end", 0)), style))
    return sorted(rows)


def _style_at(rows: list[tuple[float, float, str]], t: float, fallback: str) -> str:
    chosen = fallback
    for start, end, style in rows:
        if start <= t < end:
            return style
        if start <= t:
            chosen = style
    return chosen or (rows[0][2] if rows else fallback)


def _family_for(style_id: str, doctrine: dict):
    family = (doctrine.get("audioFamilies") or {}).get(style_id, "electronic-generic")
    palette = ((doctrine.get("styles") or {}).get(style_id) or {}).get("soundPalette", "")
    if family not in FAMILY_CONFIG:
        family = "electronic-generic"
    return family, palette, FAMILY_CONFIG[family]


def _palette_seed(style_id: str, palette: str) -> int:
    return int.from_bytes(hashlib.sha256((style_id + "|" + palette).encode("utf-8")).digest()[:4], "big")


def marimba(freq: float, dur: float = 0.55) -> np.ndarray:
    t = t_axis(dur)
    x = np.sin(2 * np.pi * freq * t) * exp_decay(t, 7)
    x += .32 * np.sin(2 * np.pi * freq * 3.97 * t) * exp_decay(t, 15)
    return x * adsr(len(t), .002, .04, .25, .12)


def glass(freq: float, dur: float = 1.1) -> np.ndarray:
    t = t_axis(dur)
    mod = np.sin(2 * np.pi * freq * 3.01 * t) * 1.1 * exp_decay(t, 3)
    return np.sin(2 * np.pi * freq * t + mod) * exp_decay(t, 2.2)


def metal(freq: float, dur: float = 0.7) -> np.ndarray:
    t = t_axis(dur)
    x = np.zeros_like(t)
    for ratio, gain in ((1, .5), (1.41, .25), (2.17, .18), (2.76, .12), (4.1, .08)):
        x += gain * np.sin(2 * np.pi * freq * ratio * t) * exp_decay(t, 4 + ratio)
    return x


def reed(freq: float, dur: float = 0.7) -> np.ndarray:
    t = t_axis(dur)
    saw = signal.sawtooth(2 * np.pi * freq * t)
    breath = bandpass(noise(len(t), 13), 1200, 3600) * .06
    return lowpass(saw + breath, 3200) * adsr(len(t), .025, .12, .65, .18)


def string_pad(freq: float, dur: float = 1.0, seed: int = 1) -> np.ndarray:
    t = t_axis(dur)
    rng = np.random.default_rng(seed)
    x = np.zeros_like(t)
    for _ in range(4):
        detune = 1 + rng.uniform(-.0025, .0025)
        phase = rng.uniform(0, 2 * np.pi)
        x += np.sin(2 * np.pi * freq * detune * t + phase)
        x += .18 * signal.sawtooth(2 * np.pi * freq * detune * t + phase)
    return lowpass(x / 4, 3600) * adsr(len(t), .08, .25, .75, .25)


def chip(freq: float, dur: float = 0.22, duty: float = .25) -> np.ndarray:
    t = t_axis(dur)
    phase = (freq * t) % 1.0
    return np.where(phase < duty, 1.0, -1.0) * exp_decay(t, 7) * .28


def _voice(wave: str, freq: float, dur: float, seed: int = 1) -> np.ndarray:
    if wave == "square": return square_lead(freq, dur)
    if wave == "chip" or wave == "pulse": return chip(freq, dur, .25 if wave == "chip" else .5)
    if wave == "triangle": return triangle_lead(freq, dur)
    if wave == "saw": return supersaw(freq, dur, voices=5, detune=.16)
    if wave == "string": return string_pad(freq, dur, seed)
    if wave == "flute": return flute(freq, dur)
    if wave == "marimba": return marimba(freq, dur)
    if wave == "glass": return glass(freq, dur)
    if wave == "metal": return metal(freq, dur)
    if wave == "bell": return bell(freq, dur)
    if wave == "reed": return reed(freq, dur)
    if wave == "pluck": return pluck(freq, dur)
    return epiano(freq, dur)


def _place_stereo(buf: np.ndarray, x: np.ndarray, start_sec: float, gain: float = 1.0, pan: float = 0.0) -> None:
    angle = (max(-1.0, min(1.0, pan)) + 1.0) * np.pi / 4.0
    place(buf[0], x, start_sec, gain * np.cos(angle))
    place(buf[1], x, start_sec, gain * np.sin(angle))


def _read_float_wav(path: Path) -> tuple[np.ndarray, int]:
    sr, data = wavfile.read(path)
    x = np.asarray(data)
    if x.dtype == np.uint8:
        x = (x.astype(np.float64) - 128.0) / 128.0
    elif x.dtype == np.int16:
        x = x.astype(np.float64) / 32768.0
    elif x.dtype == np.int32:
        x = x.astype(np.float64) / 2147483648.0
    elif x.dtype.kind == "f":
        x = x.astype(np.float64)
    else:
        raise RuntimeError(f"unsupported audio dtype {x.dtype}: {path}")
    if x.ndim == 1:
        x = x[:, None]
    return x, int(sr)


def _load_drum_samples() -> dict[str, list[np.ndarray]]:
    if not DRUM_MANIFEST.exists():
        return {}
    manifest = json.loads(DRUM_MANIFEST.read_text(encoding="utf-8"))
    if str(manifest.get("license", "")).lower() not in ("cc0", "cc0-1.0") or manifest.get("allowRedistribution") is not True:
        raise RuntimeError("bundled drum manifest must be CC0 and redistributable")
    out: dict[str, list[np.ndarray]] = {}
    total = 0
    for asset in manifest.get("assets", []):
        file = DRUM_MANIFEST.parent / str(asset["path"])
        raw = file.read_bytes()
        total += len(raw)
        if len(raw) != int(asset["bytes"]) or hashlib.sha256(raw).hexdigest() != asset["sha256"]:
            raise RuntimeError(f"drum sample integrity mismatch: {file}")
        x, sr = _read_float_wav(file)
        if sr != SR:
            gcd = np.gcd(sr, SR)
            x = signal.resample_poly(x, SR // gcd, sr // gcd, axis=0)
        x = x.mean(axis=1)
        peak = float(np.max(np.abs(x))) or 1.0
        out.setdefault(str(asset["kind"]), []).append(x / peak)
    if total > 8 * 1024 * 1024:
        raise RuntimeError("bundled drum samples exceed the 8MB default budget")
    return out


def _drum(samples: dict[str, list[np.ndarray]], kind: str, variant: int, fallback) -> np.ndarray:
    values = samples.get(kind) or []
    return values[variant % len(values)] if values else fallback()


def _resolve_bgm_asset(cfg: dict, spec: dict, project_root: str | None) -> tuple[Path, dict]:
    """Resolve BGM through project realpath and require a complete redistributable asset record."""
    root = Path(project_root or ROOT).resolve()
    assets = spec.get("assets") or []
    asset = None
    if cfg.get("assetId"):
        asset = next((a for a in assets if isinstance(a, dict) and a.get("id") == cfg["assetId"]), None)
        if asset is None:
            raise RuntimeError(f"audio.bgm assetId not found: {cfg['assetId']}")
    rel = asset.get("path") if asset else cfg.get("path")
    if not isinstance(rel, str) or not rel.strip():
        raise RuntimeError("audio.bgm requires path or a resolved assetId")
    portable = rel.replace("\\", "/")
    if Path(rel).is_absolute() or portable.startswith("//") or (len(portable) >= 2 and portable[1] == ":") or ".." in portable.split("/"):
        raise RuntimeError(f"BGM path must be project-relative: {rel}")
    candidate = (root / Path(*portable.split("/"))).resolve()
    try:
        inside = os.path.commonpath([os.path.normcase(str(root)), os.path.normcase(str(candidate))]) == os.path.normcase(str(root))
    except ValueError:
        inside = False
    if not inside:
        raise RuntimeError(f"BGM path escapes project root: {rel}")
    if asset is None:
        matches = [a for a in assets if isinstance(a, dict) and str(a.get("path", "")).replace("\\", "/") == portable]
        if len(matches) != 1:
            raise RuntimeError("audio.bgm path requires exactly one complete asset record in spec.assets")
        asset = matches[0]
    if cfg.get("path") and str(cfg["path"]).replace("\\", "/") != str(asset.get("path", "")).replace("\\", "/"):
        raise RuntimeError("audio.bgm path does not match its assetId record")
    for key in ("id", "kind", "path"):
        if not isinstance(asset.get(key), str) or not asset[key].strip():
            raise RuntimeError(f"BGM asset record missing {key}")
    if asset.get("kind") != "audio":
        raise RuntimeError("BGM asset record kind must be audio")
    if not candidate.is_file():
        raise RuntimeError(f"BGM not found: {candidate}")
    stat = candidate.stat()
    if int(asset.get("bytes", -1)) != stat.st_size:
        raise RuntimeError("BGM asset bytes mismatch")
    if stat.st_size > 8 * 1024 * 1024:
        raise RuntimeError("BGM asset exceeds the 8MB default budget")
    digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
    if digest != asset.get("sha256"):
        raise RuntimeError("BGM asset sha256 mismatch")
    license_name = str(asset.get("license") or "").strip()
    normalized = license_name.lower()
    clear = {"cc0", "cc0-1.0", "public-domain", "pd"}
    attribution = {"cc-by-4.0", "cc-by-3.0"}
    if not license_name:
        raise RuntimeError("BGM asset license is required")
    if any(token in normalized for token in ("nc", "nd", "sampling+")) or normalized not in clear | attribution:
        raise RuntimeError(f"BGM asset license is not allowed: {license_name}")
    if normalized in attribution and not str(asset.get("attribution") or "").strip():
        raise RuntimeError("BGM asset attribution is required")
    if asset.get("allowRedistribution") is not True:
        raise RuntimeError("BGM asset allowRedistribution must be true")
    return candidate, asset


def _load_bgm(cfg: dict, spec: dict, n: int, project_root: str | None = None) -> np.ndarray:
    offset_sec = float(cfg.get("offset", 0))
    if not np.isfinite(offset_sec) or offset_sec < 0:
        raise RuntimeError("audio.bgm.offset must be a finite non-negative number")
    gain = float(cfg.get("gain", 1.0))
    if not np.isfinite(gain) or gain < 0 or gain > 2:
        raise RuntimeError("audio.bgm.gain must be in 0..2")
    src, _asset = _resolve_bgm_asset(cfg, spec, project_root)
    tmp = None
    try:
        if src.suffix.lower() != ".wav":
            tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
            tmp.close()
            subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(src),
                            "-ar", str(SR), "-ac", "2", tmp.name], check=True)
            src = Path(tmp.name)
        x, sr = _read_float_wav(src)
        if x.size == 0 or len(x) == 0:
            raise RuntimeError("BGM is empty (no audio samples)")
        if sr != SR:
            gcd = np.gcd(sr, SR)
            x = signal.resample_poly(x, SR // gcd, sr // gcd, axis=0)
        if x.shape[1] == 1:
            x = np.repeat(x, 2, axis=1)
        x = x[:, :2]
        offset = int(round(offset_sec * SR))
        out = np.zeros((n, 2), dtype=np.float64)
        if offset < n:
            take = min(len(x), n - offset)
            out[offset:offset + take] = x[:take]
            if cfg.get("loop", False) and take < n - offset:
                cursor = offset + take
                while cursor < n:
                    chunk = x[:min(len(x), n - cursor)]
                    if len(chunk) == 0:
                        raise RuntimeError("BGM loop made no progress")
                    out[cursor:cursor + len(chunk)] = chunk
                    cursor += len(chunk)
        return out.T
    finally:
        if tmp:
            try: os.unlink(tmp.name)
            except OSError: pass


def _peaking_eq(x: np.ndarray, f0: float, q: float, db: float) -> np.ndarray:
    a = 10 ** (db / 40.0)
    w0 = 2 * np.pi * f0 / SR
    alpha = np.sin(w0) / (2 * q)
    b0 = 1 + alpha * a; b1 = -2 * np.cos(w0); b2 = 1 - alpha * a
    a0 = 1 + alpha / a; a1 = -2 * np.cos(w0); a2 = 1 - alpha / a
    return signal.lfilter([b0 / a0, b1 / a0, b2 / a0], [1.0, a1 / a0, a2 / a0], x, axis=-1)


def _band_power_ratio(x: np.ndarray, lo: float, hi: float) -> float:
    mono = x.mean(axis=0)
    f, power = signal.welch(mono, fs=SR, nperseg=8192, noverlap=4096)
    return float(power[(f >= lo) & (f < hi)].sum() / (power.sum() + 1e-12))


def _balance_bands(x: np.ndarray) -> np.ndarray:
    """Deterministic corrective band trim keeps sparse and bass-heavy families in range."""
    for _ in range(3):
        low = _band_power_ratio(x, 20, 120)
        if low > .26:
            band = bandpass(x, 20, 120)
            x = x + band * (np.sqrt(.26 / low) - 1.0)
        mid = _band_power_ratio(x, 250, 2000)
        if mid > .52:
            band = bandpass(x, 250, 2000)
            x = x + band * (np.sqrt(.52 / mid) - 1.0)
        elif mid < .30:
            band = bandpass(x, 250, 2000)
            x = x + band * (np.sqrt(.32 / mid) - 1.0)
    return x


def _stereo_width(x: np.ndarray, width: float) -> np.ndarray:
    mid = (x[0] + x[1]) * .5
    side = (x[0] - x[1]) * .5 * width
    return np.vstack([mid + side, mid - side])


def _stereo_reverb(x: np.ndarray, ir: np.ndarray, wet: float = .16) -> np.ndarray:
    left = signal.fftconvolve(x[0], ir[0])[:x.shape[1]] + .22 * signal.fftconvolve(x[1], ir[1])[:x.shape[1]]
    right = signal.fftconvolve(x[1], ir[1])[:x.shape[1]] + .22 * signal.fftconvolve(x[0], ir[0])[:x.shape[1]]
    return x * (1 - wet) + np.vstack([left, right]) * wet


def _interval_gain(env: np.ndarray, start: float, end: float, target: float, attack: float, release: float, replace: bool = False) -> None:
    n = len(env)
    i0 = max(0, int(round(start * SR)))
    i1 = min(n, int(round(end * SR)))
    if i1 <= i0:
        return
    a = min(max(1, int(attack * SR)), max(1, (i1 - i0) // 2))
    r = min(max(1, int(release * SR)), max(1, (i1 - i0) // 2))
    curve = np.full(i1 - i0, target, dtype=np.float64)
    curve[:a] = np.linspace(1.0, target, a)
    curve[-r:] = np.linspace(target, 1.0, r)
    if replace:
        env[i0:i1] = curve
    else:
        env[i0:i1] = np.minimum(env[i0:i1], curve)


def _automation(n: int, segments: list[dict], dur: float) -> np.ndarray:
    env = np.ones(n, dtype=np.float64)
    intro = min(n, int(min(4.0, dur * .25) * SR))
    if intro > 1:
        env[:intro] *= np.linspace(.30, 1.0, intro)
    for segment in segments:
        start = float(segment.get("start", 0)); end = float(segment.get("end", 0))
        if segment.get("kind") == "card":
            _interval_gain(env, max(0.0, start - .98), min(dur, end + .98), .024, .10, .15)
            _interval_gain(env, start, end, .06, .025, .045, replace=True)
        elif segment.get("kind") == "style" and end > start:
            _interval_gain(env, max(start, end - .18), end, .18, .02, .06)
    tail = min(n, int(1.5 * SR))
    if tail > 1:
        env[-tail:] *= np.linspace(1.0, .35, tail)
        fade = min(tail, int(.45 * SR))
        env[-fade:] *= np.linspace(1.0, 0.0, fade)
    return env


def _duck_envelope(n: int, audio: dict, vo_timings: list[dict] | None = None) -> np.ndarray:
    cfg = audio.get("duck")
    if not cfg:
        return np.ones(n, dtype=np.float64)
    depth = float(cfg.get("depth", 6)); attack = float(cfg.get("attack", .02)); release = float(cfg.get("release", .3))
    target = 10 ** (-depth / 20.0)
    intervals = []
    if vo_timings is not None:
        if not isinstance(vo_timings, list) or not vo_timings:
            raise RuntimeError("audio.duck requires non-empty actual VO timings")
        for index, token in enumerate(vo_timings):
            try:
                start = float(token["start"]); duration = float(token["duration"])
            except (KeyError, TypeError, ValueError) as exc:
                raise RuntimeError(f"invalid VO timing at index {index}") from exc
            if not np.isfinite(start) or not np.isfinite(duration) or start < 0 or duration <= 0:
                raise RuntimeError(f"invalid VO timing at index {index}")
            intervals.append((start, start + duration))
    else:
        for line in audio.get("vo") or []:
            start = float(line.get("start", 0))
            if cfg.get("source") == "words":
                words = line.get("words") or []
                if not words:
                    raise RuntimeError("audio.duck source=words requires actual word timings")
                for word in words:
                    t0 = float(word.get("t0", start)); t1 = float(word.get("t1", start))
                    if t1 > t0:
                        intervals.append((t0, t1))
            else:
                if "duration" not in line:
                    raise RuntimeError("audio.duck requires actual VO duration or --vo-timings")
                duration = float(line["duration"])
                if not np.isfinite(duration) or duration <= 0:
                    raise RuntimeError("audio.duck requires a positive actual VO duration")
                intervals.append((start, start + duration))
    env = np.ones(n, dtype=np.float64)
    for start, end in intervals:
        _interval_gain(env, start, end, target, attack, release)
    return env


def _true_peak_dbtp(x: np.ndarray, oversample: int = 4) -> float:
    y = signal.resample_poly(x, oversample, 1, axis=-1)
    return float(20 * np.log10(float(np.max(np.abs(y))) + 1e-12))


def _integrated_lufs_gated(x: np.ndarray) -> float:
    """BS.1770-style gated loudness matching qa-audio.py for premium mastering."""
    y = _k_weight(x, SR)
    block = int(.4 * SR)
    step = int(.1 * SR)
    if y.shape[1] < block:
        ms = np.mean(y ** 2, axis=1)
        return -0.691 + 10 * np.log10(float(np.sum(ms)) + 1e-12)
    starts = range(0, y.shape[1] - block + 1, step)
    ms = np.array([np.mean(y[:, s:s + block] ** 2, axis=1) for s in starts])
    power = ms.sum(axis=1)
    loud = -0.691 + 10 * np.log10(power + 1e-12)
    keep = loud > -70
    if not np.any(keep):
        return -70.0
    ungated = -0.691 + 10 * np.log10(float(np.mean(power[keep])) + 1e-12)
    keep &= loud > (ungated - 10)
    return float(-0.691 + 10 * np.log10(float(np.mean(power[keep])) + 1e-12))


def _limit_peaks(x: np.ndarray, ceiling: float) -> np.ndarray:
    """Lookahead linked-stereo limiter; only peaks are reduced, not the whole mix."""
    from scipy import ndimage
    peak = np.max(np.abs(x), axis=0)
    look = max(1, int(.005 * SR))
    envelope = ndimage.maximum_filter1d(peak, size=look * 2 + 1, mode="nearest")
    desired = np.minimum(1.0, ceiling / (envelope + 1e-12))
    release = np.exp(-1.0 / (.085 * SR))
    released = signal.lfilter([1.0 - release], [1.0, -release], desired)
    gain = np.minimum(desired, released)
    return x * gain


def _master_premium(x: np.ndarray, target_lufs: float, ceiling_db: float) -> np.ndarray:
    x = np.tanh(x * 2.2) / 2.2
    ceiling = 10 ** (ceiling_db / 20.0)
    for _ in range(5):
        lufs = _integrated_lufs_gated(x)
        x = x * (10 ** ((target_lufs - lufs) / 20.0))
        x = _limit_peaks(x, ceiling)
    return x


def _build_arrangement_premium(plan: dict, vo_timings: list[dict] | None = None, apply_master: bool = True) -> np.ndarray:
    spec = plan.get("spec") or {}
    audio = spec.get("audio") or {}
    dur = float(plan["stats"]["duration"])
    beats_cfg = audio.get("beats") or {}
    bpm = float(beats_cfg.get("bpm") or plan["audio"]["bpm"])
    beat = 60.0 / bpm
    bar = 4 * beat
    grid_offset = float(beats_cfg.get("offset", 0.0))
    n = int(round(dur * SR))
    doctrine = _load_doctrine()
    style_rows = _style_timeline(plan, doctrine)
    fallback_style = str((spec.get("look") or {}).get("style") or (style_rows[0][2] if style_rows else "generic"))
    samples = _load_drum_samples()
    music = np.zeros((2, n), dtype=np.float64)
    drums = np.zeros((2, n), dtype=np.float64)
    fx = np.zeros((2, n), dtype=np.float64)
    cue_bus = np.zeros((2, n), dtype=np.float64)
    kicks: list[float] = []

    bgm = audio.get("bgm")
    if bgm:
        music += _load_bgm(bgm, spec, n, (plan.get("meta") or {}).get("root")) * float(bgm.get("gain", 1.0))

    for bar_i in range(int(dur / bar + .999)):
        t0 = grid_offset + bar_i * bar
        if t0 >= dur:
            break
        style_id = _style_at(style_rows, max(0.0, t0), fallback_style)
        family, palette, cfg = _family_for(style_id, doctrine)
        lead_wave, transpose, cutoff, pattern_name, arp, pad_gain, lead_gain, swing, width, pad_wave = cfg
        seed = _palette_seed(style_id, palette)
        kick_pos, snare_pos, hat_pos, bass_pos = DRUM_PATTERNS[pattern_name]
        first, second = CHORD_TABLE[bar_i % len(CHORD_TABLE)]

        for pos in kick_pos:
            when = t0 + pos * beat
            sample = _drum(samples, "kick", bar_i * 7 + int(pos * 2), lambda: kick())
            _place_stereo(drums, sample, when, .42, 0.0)
            kicks.append(when)
        for pos in snare_pos:
            when = t0 + pos * beat + swing
            sample = _drum(samples, "snare", bar_i * 5 + int(pos), lambda: snare())
            _place_stereo(drums, sample, when, .27, -.08)
            if pattern_name in ("drive", "industrial", "cinematic"):
                clap_sample = _drum(samples, "clap", bar_i + int(pos), lambda: clap())
                _place_stereo(drums, clap_sample, when, .16, .12)
        for hi, pos in enumerate(hat_pos):
            when = t0 + pos * beat + (swing if pos % 1 else 0)
            open_ = pos == hat_pos[-1] and pattern_name in ("pop", "boombap", "lofi")
            kind = "open-hat" if open_ else "hat"
            sample = _drum(samples, kind, bar_i * 11 + hi, lambda: hat(open_=open_))
            _place_stereo(drums, lowpass(sample, min(15000, cutoff + 5000)), when, .10 if not open_ else .07, (-.45 if hi % 2 == 0 else .45) * width)

        for chord_name, off in ((first, 0.0), (second, 2 * beat)):
            notes = CHORDS[chord_name]
            for ni, note in enumerate(notes):
                freq = note_freq(note) * (2 ** (transpose / 12.0))
                voice = _voice(pad_wave, freq, 2 * beat + .18, seed + ni)
                pan = (ni - (len(notes) - 1) / 2) * .42 * width
                _place_stereo(music, voice, t0 + off, pad_gain * 1.6 / max(1, len(notes) - 1), pan)

        # Midrange chord body keeps the score from collapsing into sub/kick energy.
        for stab_i, pos in enumerate((0.0, 2.0)):
            notes = CHORDS[first if stab_i == 0 else second]
            for ni, note in enumerate(notes):
                freq = note_freq(note) * (2 ** (transpose / 12.0))
                voice = _voice("epiano", freq, .48, seed + 40 + ni)
                _place_stereo(music, voice, t0 + pos * beat, .075, (ni - 1) * .32 * width)

        for pos in bass_pos:
            when = t0 + pos * beat
            root = note_freq(CHORDS[first][0]) * .5 * (2 ** (transpose / 12.0))
            bass = eight08(root, .42)
            _place_stereo(music, bass, when, .09, 0.0)

        for step in range(8):
            when = t0 + step * beat / 2
            if when >= dur:
                break
            note_name = CHORDS[first if step < 4 else second][step % 3]
            freq = note_freq(note_name) * (2 ** (transpose / 12.0)) * 2
            interval = arp[step % len(arp)]
            freq *= 2 ** (interval / 12.0)
            voice = _voice(lead_wave, freq, .34 if lead_wave not in ("string", "supersaw") else .5, seed + step)
            pan = (-.55 if step % 2 == 0 else .55) * width
            _place_stereo(music, lowpass(voice, cutoff), when, lead_gain * 1.20 * (.75 if step % 2 else 1.0), pan)

    for cue in (plan.get("audio") or {}).get("cues") or []:
        tc = float(cue.get("t", -1))
        if not (0 <= tc < dur):
            continue
        kind = cue.get("kind")
        if kind in ("card-keyword", "style-beat2", "flash"):
            _place_stereo(cue_bus, lowpass(hat(.05, seed), 4200), tc, .24, -.15 if int(tc * 10) % 2 else .15)
        else:
            _place_stereo(cue_bus, kick(), tc, .20, 0.0)
        style_id = _style_at(style_rows, tc, fallback_style)
        family, palette, cfg = _family_for(style_id, doctrine)
        seed = _palette_seed(style_id, palette)
        if kind == "style":
            _place_stereo(fx, sub_boom(), tc, .24, 0)
            _place_stereo(fx, crash(.55, seed), tc, .20, .1)
            _place_stereo(fx, riser(max(.35, beat), seed), max(0, tc - beat), .16, -.2)
            _place_stereo(fx, reverse_crash(.45, seed + 1), max(0, tc - .45), .14, .2)
        elif kind in ("opening", "ending"):
            _place_stereo(fx, sub_boom(), tc, .30, 0)
            _place_stereo(fx, crash(.7, seed), tc, .22, 0)
        elif kind in ("card", "more"):
            _place_stereo(fx, whoosh(.35, seed), tc, .12, -.25 if int(tc * 10) % 2 else .25)

    automation = _automation(n, plan.get("segments") or [], dur)
    music *= automation
    drums *= automation
    fx *= automation
    if audio.get("duck"):
        music *= _duck_envelope(n, audio, vo_timings)

    mix = drums * .82 + music * .90 + fx * .62 + cue_bus * .55
    mix = _peaking_eq(mix, 60, .75, -9.0)
    mix = _peaking_eq(mix, 1100, .7, 1.5)
    mix = _peaking_eq(mix, 3200, .8, 1.5)
    mix = highpass(mix, 32)
    mix = lowpass(mix, 16000)
    mix = _balance_bands(mix)
    mix = _stereo_width(mix, 1.22)
    mix = _stereo_reverb(mix, make_ir(1.6, _palette_seed(fallback_style, str((doctrine.get("styles") or {}).get(fallback_style, {}).get("soundPalette", "")))), wet=.15)
    master_cfg = audio.get("master") or {}
    if not apply_master:
        return mix
    return _master_premium(mix, float(master_cfg.get("targetLufs", -14.0)), float(master_cfg.get("truePeakCeiling", -1.5)) - 1.20)


# ----------------------------------------------------------------------------- demo arrangement
def _build_arrangement_legacy(plan: dict | None = None) -> np.ndarray:
    """8 s demo, or a full-length cue-aligned bed when plan.json is supplied.

    `--plan out/plan.json` reads stats.duration + audio.cues, so every segment
    start / card beat lands on the same time base as the picture. The musical
    material is still the simple demo loop; replace the per-style instruments
    with references/audio-recipes.md for a finished score.
    """
    if plan:
        dur = float(plan["stats"]["duration"])
        bpm = float(plan["audio"]["bpm"])
        beat = 60.0 / bpm
        bar = 4 * beat
        chord_seq = CHORD_TABLE
    else:
        dur = 8.0
        beat, bar = BEAT, BAR
        chord_seq = [("Am", "F"), ("Am", "F")]  # 2 bars of demo
    n = int(round(dur * SR))
    music = np.zeros(n)       # mono bus for pads/keys/lead
    drums = np.zeros(n)       # kick/snare/hat
    fx = np.zeros(n)          # risers / impacts / whooshes

    kicks: list[float] = []

    for beat_i in range(int(dur / beat + 0.5)):
        tb = beat_i * beat
        if tb >= dur:
            break
        # 主拍底鼓（低频能量担当）
        place(drums, kick(), tb, 0.9); kicks.append(tb)
        # 频率克制（audio-recipes §7）：**非关键段把高频压下去**，HF 对比度才有来源。
        # hat 原本 highpass 7000、open hat 更亮——它们是全片 8–16 kHz 的主要来源，
        # 盖住了关键节点的点缀。现在统一 lowpass 到 5.5 kHz（保住「嚓」的质感，
        # 去掉 8 kHz 以上的空气声）；军鼓同样收顶。
        if beat_i % 4 in (1, 3):
            place(drums, lowpass(snare(), 5500), tb, 0.4)
        if beat_i % 4 == 2:
            place(drums, clap(), tb, 0.28)          # clap 自带 bandpass 900–5000，本就克制
        place(drums, lowpass(hat(), 5500), tb, 0.16)
        place(drums, lowpass(hat(open_=True), 5500), tb + beat / 2, 0.08)
        # bass: root every beat（低频承担音乐性，不需要高音琶音铺底）
        bar_idx = int(tb // bar)
        root = note_freq(CHORDS[chord_seq[bar_idx % len(chord_seq)][0]][0]) / 2
        place(music, eight08(root, 0.45), tb, 0.22)
        # v2.5.1 频率克制：删掉「8 分 epiano 高八度琶音铺底」——它是 HF restraint
        # WARN 的主因（非点缀段的 8–16 kHz 能量被琶音抬高）。音乐性交给
        # 低音 + pad + 鼓组；金属点缀只保留下面 3 处关键节点。
        place(music, epiano(root * 2, 0.4), tb, 0.07)  # 低八度和弦根音，贴 pad 同区

    # pad per bar（lowpass 1800，天然低频床）
    for bar_i in range(int(dur / bar + 0.5)):
        first, second = chord_seq[bar_i % len(chord_seq)]
        for chord_name, off in ((first, 0.0), (second, 2 * beat)):
            freqs = [note_freq(x) for x in CHORDS[chord_name]]
            t = t_axis(2 * beat)
            pad = sum(np.sin(2 * np.pi * f * t) for f in freqs) / len(freqs)
            pad = lowpass(pad, 1800) * adsr(len(t), 0.05, 0.2, 0.8, 0.2)
            place(music, pad, bar_i * bar + off, 0.12)

    # impacts / riser
    place(fx, sub_boom(), 0.0, 0.8)
    place(fx, reverse_crash(0.6), beat, 0.5)
    place(fx, whoosh(), 2 * beat, 0.2)
    place(fx, riser(2.0), max(0.0, dur - 2.0), 0.22)

    # v2: land the picture cues on the same grid (segment starts, card keyword,
    # style second beat). This is what makes qa-audio's ±30 ms check meaningful.
    # v2.5.1 频率克制：金属点缀（FM 钟声）只落 3 处关键节点——
    #   ① 片头揭示（第一个 opening cue）② 第一张卡的 keyword ③ 片尾（ending cue）。
    # 其余 cue 用低频鼓点（sub+kick+clap），不用铃音代替鼓点。
    if plan:
        plan_cues = plan.get("audio", {}).get("cues", [])
        # 3 处金属点缀的落点（references/audio-recipes.md §7：标题揭示 / 结尾 impact /
        # 唯一一次 resolve）。bell 基频取根音 ×16（≈3.5kHz+），FM 边带（ratio 2.76）
        # 落进 8–16 kHz——×4 时铃音能量只在 2.4 kHz，HF 窗口根本测不到。
        key_idx = set()
        for i, c in enumerate(plan_cues):
            if c.get("kind") == "opening":
                key_idx.add(i)                      # ① 片头揭示
            elif c.get("kind") == "card-keyword" and "key_card1" not in key_idx:
                key_idx.add(i); key_idx.add("key_card1")  # ② 唯一一次 resolve（第一张卡）
            elif c.get("kind") == "ending":
                key_idx.add(i)                      # ③ 结尾 impact
        bell_budget = 3
        for ci, cue in enumerate(plan_cues):
            tc = float(cue.get("t", -1))
            if not (0 <= tc < dur):
                continue
            kind = cue.get("kind")
            place(fx, sub_boom(), tc, 0.55)
            place(drums, kick(), tc, 0.7); kicks.append(tc)
            # 'start' 从不是真实 cue kind（段首 cue 的 kind 是 opening/card/style/…），
            # 旧写法里它永不命中；clap 实际落在 card-keyword（第二拍重音）。
            if kind == "card-keyword":
                place(drums, clap(), tc, 0.26)
            if kind == "flash":
                # 八连闪：低频 click（短 hat 低通），不用高频爆裂
                place(drums, lowpass(hat(0.05), 2500), tc, 0.35)
            # HF restraint 的正向来源：关键节点（卡片/片头/片尾）给**音调型**
            # 高频点缀。这里刻意不用 crash 噪声：0.4 s 的噪声爆裂自身会产出
            # 3–4 个随机 flux 峰（卡片后 +75/+171 ms 这类），qa 的拍网格把它们
            # 记成拍点外音头。triangle_lead 在 3.5 kHz 起振、谐波铺到 16 kHz，
            # 一个音头、能量足、尾巴干净。
            if kind in ("card", "opening", "ending", "more"):
                chord_name = CHORD_TABLE[ci % len(CHORD_TABLE)][0]
                accent = note_freq(CHORDS[chord_name][0]) * 16
                place(fx, triangle_lead(accent, 0.22), tc, 0.5)
                place(fx, crash(0.3), tc, 0.3)
            if ci in key_idx and bell_budget > 0:
                chord_name = CHORD_TABLE[ci % len(CHORD_TABLE)][0]
                bell_root = note_freq(CHORDS[chord_name][0])
                place(fx, bell(bell_root * 16, 1.2), tc, 0.3)
                bell_budget -= 1

    sc = kick_sidechain(n, kicks, 0.5)
    music *= sc

    mix = drums * 0.9 + music * 0.8 + fx
    # 0.6 s fade at the tail so the film ends on silence, not a cut.
    fade_n = min(n, int(0.6 * SR))
    if fade_n > 1:
        mix[-fade_n:] *= np.linspace(1.0, 0.0, fade_n)
    # v2.5.1：混响收短到 1.4 s、wet 降到 0.14 —— 2.2 s 的噪声 IR 会把关键节点的
    # crash 尾巴拉成一片密集 flux 峰（卡片后每 ~85 ms 一个），qa 的拍网格把它们
    # 当成拍点外音头。干声更贴近卡点片的听感，也更利于自动质检。
    stereo = reverb_stereo(mix, make_ir(1.4), wet=0.14)
    return master(stereo)


def build_arrangement(plan: dict | None = None, vo_timings: list[dict] | None = None, apply_master: bool = True) -> np.ndarray:
    """Legacy bytes stay untouched unless an opt-in V3 audio field is present."""
    if _premium_requested(plan):
        return _build_arrangement_premium(plan, vo_timings, apply_master)
    return _build_arrangement_legacy(plan)


def main() -> int:
    ap = argparse.ArgumentParser(description="numpy/scipy synth toolkit")
    ap.add_argument("--out", default=os.path.join("audio", "demo.wav"))
    ap.add_argument("--plan", help="out/plan.json: render the full duration and land every cue on the timeline")
    ap.add_argument("--vo-timings", help="actual VO token timings JSON used as the sole ducking envelope source")
    ap.add_argument("--no-master", action="store_true", help="defer loudness mastering to the post-VO unified cvs master pass")
    args = ap.parse_args()
    try:
        if args.plan:
            with open(args.plan, encoding="utf-8") as fh:
                plan = json.load(fh)
        else:
            plan = None
        if plan and "stats" not in plan:
            raise RuntimeError(f"{args.plan} is not a timeline plan (missing stats)")
        vo_timings = None
        if args.vo_timings:
            with open(args.vo_timings, encoding="utf-8") as fh:
                vo_timings = json.load(fh)
            if not isinstance(vo_timings, list):
                raise RuntimeError("--vo-timings must contain a JSON array")
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        audio = build_arrangement(plan, vo_timings, apply_master=not args.no_master)
        wavfile.write(args.out, SR, np.ascontiguousarray(audio.T.astype(np.float32)))
        peak = float(np.max(np.abs(audio)))
        print(f"wrote {args.out}  {audio.shape[1] / SR:.2f}s  {SR} Hz stereo  peak={peak:.3f} ({20*np.log10(peak):.1f} dBFS)")
        return 0
    except (RuntimeError, ValueError, OSError, json.JSONDecodeError, subprocess.CalledProcessError) as exc:
        print(f"[error] {exc}", file=sys.stderr)
        return 14


if __name__ == "__main__":
    sys.exit(main())
