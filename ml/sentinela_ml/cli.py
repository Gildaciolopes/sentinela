"""Run the `sentinela-anomaly` host CLI and parse its JSON Lines output."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BINARY = REPO_ROOT / "build" / "core" / "sentinela-anomaly"


@dataclass(frozen=True)
class ClipScore:
    file: str
    windows: int
    max_score: float
    mean_score: float
    anomaly_windows: int


@dataclass(frozen=True)
class Baseline:
    threshold: float
    learned_windows: int
    calibration_windows: int


def binary_path() -> Path:
    path = Path(os.environ.get("SENTINELA_ANOMALY", DEFAULT_BINARY))
    if not path.exists():
        raise FileNotFoundError(f"{path} not found; run `make core-host` first")
    return path


def run(
    channel: str,
    learn: list[Path],
    score: list[Path],
    learn_windows: int | None = None,
    rate: int | None = None,
    k: float | None = None,
) -> tuple[list[ClipScore], Baseline]:
    """Learn from `learn` WAV files, then score `score` WAV files (absolute paths are used)."""
    with tempfile.TemporaryDirectory() as tmp:
        learn_list = Path(tmp) / "learn.txt"
        score_list = Path(tmp) / "score.txt"
        learn_list.write_text("".join(f"{p.resolve()}\n" for p in learn))
        score_list.write_text("".join(f"{p.resolve()}\n" for p in score))
        cmd = [
            str(binary_path()),
            "--channel",
            channel,
            "--learn",
            str(learn_list),
            "--score",
            str(score_list),
            "--json",
        ]
        if learn_windows is not None:
            cmd += ["--learn-windows", str(learn_windows)]
        if rate is not None:
            cmd += ["--rate", str(rate)]
        if k is not None:
            cmd += ["--k", str(k)]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"sentinela-anomaly exit {proc.returncode}: {proc.stderr.strip()}")
    return parse(proc.stdout)


def parse(output: str) -> tuple[list[ClipScore], Baseline]:
    clips: list[ClipScore] = []
    baseline: Baseline | None = None
    for line in output.splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        if "file" in obj:
            clips.append(
                ClipScore(
                    obj["file"],
                    int(obj["windows"]),
                    float(obj["max_score"]),
                    float(obj["mean_score"]),
                    int(obj["anomaly_windows"]),
                )
            )
        else:
            baseline = Baseline(
                float(obj["threshold"]),
                int(obj["learned_windows"]),
                int(obj["calibration_windows"]),
            )
    if baseline is None:
        raise RuntimeError("no baseline line in sentinela-anomaly output")
    return clips, baseline
