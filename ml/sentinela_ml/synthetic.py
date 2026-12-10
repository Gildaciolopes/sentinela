"""Deterministic synthetic machine clips, mirroring core/sim/synth_signal.hpp.

Same model as the C++ generator (hum or rotation tones plus low white noise, three faults),
but the noise comes from numpy's seeded PCG64, so the samples are not bit-identical to the C++
ones. Fixed seeds make every run reproducible.

  sound (16 kHz):      hum at 50/100/150/200/300 Hz + white noise (sigma 0.003)
    bearing:           + tone at 3.2 kHz, amplitude 0.02
    noise:             noise floor raised 12 dB, broadband
  vibration (1.6 kHz): rotation at 25 Hz with 2nd and 3rd harmonics + white noise (sigma 0.002)
    imbalance:         the rotation tone times 2
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .wav import write_wav

SOUND_RATE = 16000
VIBRATION_RATE = 1600
CLIP_SECONDS = 10
BEARING_HZ = 3200.0
BEARING_AMP = 0.02
NOISE_DB = 12.0
IMBALANCE = 2.0

# (fault, channel) pairs evaluated against the normal clips of the same channel.
FAULTS: tuple[tuple[str, str], ...] = (
    ("bearing", "sound"),
    ("noise", "sound"),
    ("imbalance", "vibration"),
)


def rate_for(channel: str) -> int:
    return SOUND_RATE if channel == "sound" else VIBRATION_RATE


def clip(channel: str, seed: int, fault: str = "none", seconds: int = CLIP_SECONDS) -> np.ndarray:
    """One clip of `seconds` seconds as float64 samples in [-1, 1]."""
    rate = rate_for(channel)
    n = rate * seconds
    t = np.arange(n) / rate
    if channel == "sound":
        tones = [(50.0, 0.10), (100.0, 0.05), (150.0, 0.03), (200.0, 0.02), (300.0, 0.01)]
        sigma = 0.003
    else:
        tones = [(25.0, 0.05), (50.0, 0.02), (75.0, 0.01)]
        sigma = 0.002
    signal = np.zeros(n)
    for i, (hz, amp) in enumerate(tones):
        if channel == "vibration" and i == 0 and fault == "imbalance":
            amp *= IMBALANCE
        signal += amp * np.sin(2.0 * np.pi * hz * t)
    if fault == "noise":
        sigma *= 10.0 ** (NOISE_DB / 20.0)
    rng = np.random.default_rng(seed)
    signal += sigma * rng.standard_normal(n)
    if channel == "sound" and fault == "bearing":
        signal += BEARING_AMP * np.sin(2.0 * np.pi * BEARING_HZ * t)
    return signal


def write_clips(
    out_dir: Path, channel: str, fault: str, count: int, seed0: int, prefix: str
) -> list[Path]:
    """Write `count` clips named `<prefix>_<i>.wav` with seeds seed0, seed0 + 1, ..."""
    out_dir.mkdir(parents=True, exist_ok=True)
    rate = rate_for(channel)
    paths = []
    for i in range(count):
        path = out_dir / f"{prefix}_{i:04d}.wav"
        write_wav(path, clip(channel, seed0 + i, fault), rate)
        paths.append(path)
    return paths
