"""Synthetic-fault evaluation: fixed seeds, the real CLI, exact asserted results (no network)."""

from __future__ import annotations

from pathlib import Path

import pytest

from sentinela_ml import cli, synthetic
from sentinela_ml.metrics import Metrics, evaluate

LEARN_CLIPS = 100  # 100 x 10 s = 900 sound windows (9 per clip) = L + L / 2 with L = 600
TEST_CLIPS = 20  # per class
LEARN_SEED = 1000
NORMAL_SEED = 2000
FAULT_SEED = 3000


def run_case(tmp: Path, channel: str, fault: str) -> tuple[Metrics, cli.Baseline]:
    learn = synthetic.write_clips(tmp / "learn", channel, "none", LEARN_CLIPS, LEARN_SEED, "n")
    normal = synthetic.write_clips(tmp / "test", channel, "none", TEST_CLIPS, NORMAL_SEED, "normal")
    faulty = synthetic.write_clips(tmp / "test", channel, fault, TEST_CLIPS, FAULT_SEED, "anomaly")
    test = normal + faulty
    clips, baseline = cli.run(channel, learn, test)
    by_name = {Path(c.file).name: c for c in clips}
    scores = [by_name[p.name].max_score for p in test]
    labels = [0] * len(normal) + [1] * len(faulty)
    return evaluate(scores, labels, baseline.threshold), baseline


@pytest.mark.parametrize(("fault", "channel"), synthetic.FAULTS)
def test_fault_is_detected(tmp_path: Path, fault: str, channel: str) -> None:
    m, baseline = run_case(tmp_path, channel, fault)
    assert baseline.learned_windows == 600
    assert baseline.calibration_windows == 300
    assert m.auc == 1.0
    assert (m.tp, m.fn) == (TEST_CLIPS, 0)  # every fault clip is flagged
    assert (m.fp, m.tn) == (0, TEST_CLIPS)  # no normal clip is flagged
    assert (m.precision, m.recall, m.f1) == (1.0, 1.0, 1.0)


def test_normal_against_normal_is_quiet(tmp_path: Path) -> None:
    """Fresh normal clips (other seeds) must stay under the device threshold."""
    learn = synthetic.write_clips(tmp_path / "learn", "sound", "none", LEARN_CLIPS, LEARN_SEED, "n")
    fresh = synthetic.write_clips(tmp_path / "test", "sound", "none", TEST_CLIPS, NORMAL_SEED, "n")
    clips, baseline = cli.run("sound", learn, fresh)
    assert all(c.max_score <= baseline.threshold for c in clips)
    assert all(c.anomaly_windows == 0 for c in clips)
