"""Download, verify and unpack one machine type of the DCASE 2020 Task 2 development dataset.

Zenodo record 3678171 (MIMII fan, pump, slider, valve; ToyADMOS ToyCar, ToyConveyor). See
`ml/DATASETS.md` for the license and the checksums.
"""

from __future__ import annotations

import hashlib
import re
import shutil
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parents[1] / ".data"
RECORD = "https://zenodo.org/records/3678171"
DOI = "10.5281/zenodo.3678171"
LICENSE = "CC BY-NC-SA 4.0"


@dataclass(frozen=True)
class DatasetFile:
    name: str
    size: int
    md5: str

    @property
    def url(self) -> str:
        return f"https://zenodo.org/api/records/3678171/files/{self.name}/content"


# Sizes and MD5 as listed by the Zenodo API for record 3678171.
FILES: dict[str, DatasetFile] = {
    "fan": DatasetFile("dev_data_fan.zip", 1354774772, "649bdfc06263ae7a838963f43b6641e6"),
    "pump": DatasetFile("dev_data_pump.zip", 1031279015, "90e7091ef722b7238a7f1009365779cd"),
    "slider": DatasetFile("dev_data_slider.zip", 1002998966, "da24a757719f0d94d5aa2d646bbfdc86"),
    "valve": DatasetFile("dev_data_valve.zip", 1013925627, "34d2672f55bb041589ef79c10dc89934"),
}


def md5_of(path: Path) -> str:
    h = hashlib.md5(usedforsecurity=False)
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def download(info: DatasetFile, dest: Path) -> None:
    """Resumable download (HTTP Range); a complete file is left alone."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    have = dest.stat().st_size if dest.exists() else 0
    if have > info.size:
        dest.unlink()
        have = 0
    if have < info.size:
        req = urllib.request.Request(info.url)
        if have:
            req.add_header("Range", f"bytes={have}-")
        with urllib.request.urlopen(req, timeout=60) as resp:
            if have and resp.status != 206:  # server ignored Range: start over
                have = 0
            with dest.open("ab" if have else "wb") as out:
                done = have
                while chunk := resp.read(1 << 20):
                    out.write(chunk)
                    done += len(chunk)
                    print(f"\rdownload {done / 1e6:8.1f} / {info.size / 1e6:.1f} MB", end="")
        print()
    if dest.stat().st_size != info.size:
        raise RuntimeError(f"{dest} has {dest.stat().st_size} bytes, expected {info.size}")


def unpack(zip_path: Path, root: Path) -> None:
    """Extract into a temporary sibling directory, then rename it to `root` once complete.

    A directory that exists at `root` is therefore always complete; an interrupted extraction
    only leaves a `.partial` directory, which the next call discards.
    """
    partial = root.with_name(root.name + ".partial")
    shutil.rmtree(partial, ignore_errors=True)
    partial.mkdir(parents=True)
    try:
        with zipfile.ZipFile(zip_path) as z:
            for member in z.namelist():
                target = (partial / member).resolve()
                if not target.is_relative_to(partial.resolve()):
                    raise RuntimeError(f"unsafe path in zip: {member}")
            z.extractall(partial)
        partial.rename(root)
    except BaseException:
        shutil.rmtree(partial, ignore_errors=True)
        raise


def fetch(machine: str, data_dir: Path = DATA_DIR) -> tuple[Path, Path, str]:
    """Return (zip path, unpacked machine dir, sha256 of the zip), downloading when needed."""
    if machine not in FILES:
        raise SystemExit(f"unknown machine {machine!r}; choose one of {sorted(FILES)}")
    info = FILES[machine]
    zip_path = data_dir / info.name
    root = data_dir / "dcase2020" / machine
    if not zip_path.exists() or zip_path.stat().st_size != info.size:
        download(info, zip_path)
    got = md5_of(zip_path)
    if got != info.md5:
        raise RuntimeError(f"MD5 mismatch for {zip_path}: {got} != {info.md5}")
    sha256 = sha256_of(zip_path)
    if not root.exists():
        unpack(zip_path, root)
    return zip_path, root, sha256


def remove(machine: str, data_dir: Path = DATA_DIR) -> None:
    """Delete the zip and the unpacked files of one machine type."""
    shutil.rmtree(data_dir / "dcase2020" / machine, ignore_errors=True)
    shutil.rmtree(data_dir / "dcase2020" / f"{machine}.partial", ignore_errors=True)
    (data_dir / FILES[machine].name).unlink(missing_ok=True)


_ID = re.compile(r"id_(\d+)")


def machine_id(path: Path) -> str:
    m = _ID.search(path.name)
    if not m:
        raise ValueError(f"no machine id in {path.name}")
    return f"id_{m.group(1)}"


def clips_by_id(root: Path) -> dict[str, tuple[list[Path], list[Path]]]:
    """Per machine ID: (train normal clips, test clips), both sorted by name."""
    train: dict[str, list[Path]] = {}
    test: dict[str, list[Path]] = {}
    for p in sorted(root.rglob("*.wav")):
        if p.parent.name == "train" and p.name.startswith("normal_"):
            train.setdefault(machine_id(p), []).append(p)
        elif p.parent.name == "test" and p.name.startswith(("normal_", "anomaly_")):
            test.setdefault(machine_id(p), []).append(p)
    ids = sorted(set(train) & set(test))
    return {i: (train[i], test[i]) for i in ids}
