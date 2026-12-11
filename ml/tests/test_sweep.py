from pathlib import Path

import pytest

from sentinela_ml.sweep import false_alarm_rate, select_k, validation_split


def clips(n: int) -> list[Path]:
    return [Path(f"normal_id_00_{i:08d}.wav") for i in range(n)]


def test_split_takes_the_clips_after_the_learning_ones():
    learn, val = validation_split(clips(300), 100)
    assert [p.name for p in learn] == [p.name for p in clips(100)]
    assert [p.name for p in val] == [p.name for p in clips(200)[100:]]
    assert not {p.name for p in learn} & {p.name for p in val}


def test_split_sorts_by_name_and_handles_short_sets():
    shuffled = list(reversed(clips(130)))
    learn, val = validation_split(shuffled, 100)
    assert len(learn) == 100 and len(val) == 30
    assert val[0].name == "normal_id_00_00000100.wav"
    assert validation_split(clips(50), 100) == (clips(50), [])


def test_false_alarm_rate_is_strictly_above_threshold():
    assert false_alarm_rate([1.0, 2.0, 3.0, 4.0], 2.0) == 0.5
    assert false_alarm_rate([1.0, 2.0], 5.0) == 0.0
    with pytest.raises(ValueError):
        false_alarm_rate([], 1.0)


def test_select_k_smallest_that_meets_the_limit():
    far = {1.0: 0.4, 2.0: 0.2, 3.0: 0.05, 4.0: 0.0}
    assert select_k(far) == 3.0  # 0.05 is allowed (<=)


def test_select_k_is_not_fooled_by_order():
    far = {4.0: 0.0, 3.0: 0.01, 2.0: 0.2}
    assert select_k(far) == 3.0


def test_select_k_falls_back_to_the_device_default():
    assert select_k({1.0: 0.5, 2.0: 0.3, 4.0: 0.06}) == 4.0
    assert select_k({}) == 4.0
