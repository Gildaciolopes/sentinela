import zipfile
from pathlib import Path

import pytest

from sentinela_ml.dcase import unpack


def make_zip(path: Path, names: list[str]) -> None:
    with zipfile.ZipFile(path, "w") as z:
        for n in names:
            z.writestr(n, b"x")


def test_unpack_extracts_and_leaves_no_partial(tmp_path: Path) -> None:
    zp = tmp_path / "a.zip"
    make_zip(zp, ["fan/train/normal_id_00_0.wav"])
    root = tmp_path / "dcase2020" / "fan"
    unpack(zp, root)
    assert (root / "fan/train/normal_id_00_0.wav").exists()
    assert not root.with_name("fan.partial").exists()


def test_stale_partial_directory_is_discarded(tmp_path: Path) -> None:
    zp = tmp_path / "a.zip"
    make_zip(zp, ["ok.wav"])
    root = tmp_path / "dcase2020" / "fan"
    stale = root.with_name("fan.partial")
    stale.mkdir(parents=True)
    (stale / "half.wav").write_bytes(b"truncated")
    unpack(zp, root)
    assert (root / "ok.wav").exists()
    assert not (root / "half.wav").exists()


def test_failed_extraction_never_creates_the_final_directory(tmp_path: Path) -> None:
    zp = tmp_path / "bad.zip"
    make_zip(zp, ["../evil.wav"])
    root = tmp_path / "dcase2020" / "fan"
    with pytest.raises(RuntimeError):
        unpack(zp, root)
    assert not root.exists()
    assert not root.with_name("fan.partial").exists()
