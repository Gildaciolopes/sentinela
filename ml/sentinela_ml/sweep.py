"""Threshold multiplier k: validation split, false-alarm rate and the selection rule.

Pure functions, no I/O. The device threshold is T = max(T_min, mean + k * std) of the calibration
scores; the evaluation sweeps k on NORMAL validation clips only (never the test clips).
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

K_GRID: tuple[float, ...] = (1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0)
DEFAULT_K = 4.0  # the device default (AnomalyConfig::k)
MAX_FALSE_ALARM_RATE = 0.05
VALIDATION_CLIPS = 100


def validation_split(
    train: Sequence[Path], learn_clips: int, validation_clips: int = VALIDATION_CLIPS
) -> tuple[list[Path], list[Path]]:
    """(learning clips, validation clips) from the normal train clips of one machine ID.

    Sorted by file name: the first `learn_clips` learn, the next up to `validation_clips` are
    validation. The two sets never overlap.
    """
    ordered = sorted(train, key=lambda p: p.name)
    learn = ordered[:learn_clips]
    return learn, ordered[learn_clips : learn_clips + validation_clips]


def false_alarm_rate(scores: Sequence[float], threshold: float) -> float:
    """Share of normal clips whose clip score (max window score) is above the threshold."""
    if not scores:
        raise ValueError("need at least one validation clip")
    return sum(1 for s in scores if s > threshold) / len(scores)


def select_k(
    macro_far: dict[float, float],
    max_rate: float = MAX_FALSE_ALARM_RATE,
    default: float = DEFAULT_K,
) -> float:
    """Smallest k whose macro-average validation false-alarm rate is <= max_rate, else default."""
    ok = [k for k, far in macro_far.items() if far <= max_rate]
    return min(ok) if ok else default
