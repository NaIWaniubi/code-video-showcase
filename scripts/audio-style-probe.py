#!/usr/bin/env python3
"""Test helper: expose per-style synth family config and measured audio features."""
from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path

import numpy as np
from scipy import signal
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parents[1]


def load_synth():
    spec = importlib.util.spec_from_file_location("cvs_synth_audio", ROOT / "templates" / "synth_audio.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def features(samples: np.ndarray, sr: int) -> dict:
    mono = samples.mean(axis=1) if samples.ndim == 2 else samples
    if len(mono) == 0:
        return {"rms": 0.0, "centroidHz": 0.0, "low20_120": 0.0, "mid250_2000": 0.0, "high8k_16k": 0.0, "zcr": 0.0}
    f, power = signal.welch(mono, fs=sr, nperseg=min(4096, len(mono)), noverlap=min(2048, max(0, len(mono) // 2)))
    total = float(power.sum()) + 1e-12
    centroid = float((f * power).sum() / total)
    zero = float(np.mean(np.abs(np.diff(np.signbit(mono)))))
    return {
        "rms": round(float(np.sqrt(np.mean(mono ** 2))), 8),
        "centroidHz": round(centroid, 3),
        "low20_120": round(float(power[(f >= 20) & (f < 120)].sum() / total), 6),
        "mid250_2000": round(float(power[(f >= 250) & (f < 2000)].sum() / total), 6),
        "high8k_16k": round(float(power[(f >= 8000) & (f < 16000)].sum() / total), 6),
        "zcr": round(zero, 6),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio")
    ap.add_argument("--plan")
    ap.add_argument("--dump-config", action="store_true")
    args = ap.parse_args()
    synth = load_synth()
    doctrine = synth._load_doctrine()
    if args.dump_config:
        print(json.dumps({"familyConfig": synth.FAMILY_CONFIG, "audioFamilies": doctrine["audioFamilies"]}, ensure_ascii=False))
        return 0
    if not args.audio or not args.plan:
        ap.error("--audio and --plan are required unless --dump-config is used")
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    sr, samples = wavfile.read(args.audio)
    if samples.dtype.kind in "iu":
        samples = samples.astype(np.float64) / float(np.iinfo(samples.dtype).max)
    else:
        samples = samples.astype(np.float64)
    rows = []
    for start, end, style in synth._style_timeline(plan, doctrine):
        family, palette, cfg = synth._family_for(style, doctrine)
        i0, i1 = int(round(start * sr)), int(round(end * sr))
        rows.append({
            "start": start, "end": end, "style": style, "family": family,
            "config": {
                "leadWave": cfg[0], "transpose": cfg[1], "cutoff": cfg[2], "pattern": cfg[3],
                "arp": cfg[4], "padGain": cfg[5], "leadGain": cfg[6], "swing": cfg[7],
                "width": cfg[8], "padWave": cfg[9],
            },
            "features": features(samples[i0:i1], sr),
        })
    print(json.dumps({"sampleRate": int(sr), "rows": rows}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
