"""Evaluate the device detector on one DCASE 2020 Task 2 machine type and write the results.

    uv run python -m sentinela_ml.report --machine pump [--keep-data]

Per machine ID: learn from the first LEARN_CLIPS `train/normal_*` clips (sorted by name), score
every `test/` clip (label from the file name prefix), report ROC AUC of the clip score
(`max_score`) and precision/recall/F1 at the threshold the device's own calibration produced.
Nothing is tuned on the test clips.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from datetime import date
from pathlib import Path

from . import cli, dcase
from .metrics import Metrics, evaluate

ML_DIR = Path(__file__).resolve().parents[1]
RESULTS_DIR = ML_DIR / "results"

LEARN_WINDOWS = 600  # L, the device default
CALIBRATION_WINDOWS = LEARN_WINDOWS // 2  # L / 2, the device default
# A 10 s clip at 16 kHz gives 9 windows (16 frames of 1024 samples each, 16384 samples per
# window), so 100 clips give 900 = L + L / 2 windows.
LEARN_CLIPS = 100
CHANNEL = "sound"
SAMPLE_RATE = 16000


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], capture_output=True, text=True, check=True, cwd=ML_DIR
    ).stdout.strip()


def core_commit() -> str:
    """Latest commit that touched core/ (what the CLI was built from, if the tree is clean)."""
    sha = git("log", "-1", "--format=%H", "--", "../core")
    dirty = git("status", "--porcelain", "--", "../core")
    return f"{sha} (dirty: core/ has uncommitted changes)" if dirty else sha


def evaluate_id(learn: list[Path], test: list[Path]) -> tuple[Metrics, cli.Baseline, int, int]:
    clips, baseline = cli.run(CHANNEL, learn, test, learn_windows=LEARN_WINDOWS, rate=SAMPLE_RATE)
    by_name = {Path(c.file).name: c for c in clips}
    scores = [by_name[p.name].max_score for p in test]
    labels = [1 if p.name.startswith("anomaly_") else 0 for p in test]
    metrics = evaluate(scores, labels, baseline.threshold)
    return metrics, baseline, labels.count(0), labels.count(1)


def macro(per_id: dict[str, dict]) -> dict[str, float]:
    keys = ("auc", "precision", "recall", "f1")
    return {k: sum(v["metrics"][k] for v in per_id.values()) / len(per_id) for k in keys}


def render_markdown(result: dict) -> str:
    ds = result["dataset"]
    det = result["detector"]
    lines = [
        f"# Anomaly detector: DCASE 2020 Task 2, {result['machine']} ({result['date']})",
        "",
        "Offline evaluation of the device detector (the C++ code in `core/`, run through the",
        "`sentinela-anomaly` host CLI) on recorded machine sound. Real recordings of one machine",
        "type, not Sentinela hardware.",
        "",
        "## Setup",
        "",
        f"- Date of the run: {result['date']}",
        f"- Dataset: {ds['name']}, machine type `{result['machine']}` "
        f"(MIMII), [{ds['doi']}]({ds['record']})",
        f"- File: `{ds['file']}` ({ds['size_bytes']} bytes)",
        f"- MD5 (Zenodo, verified): `{ds['md5']}`",
        f"- SHA-256 (computed): `{ds['sha256']}`",
        f"- License: {ds['license']} (see `ml/DATASETS.md`)",
        f"- Core commit (last change under `core/`): `{result['core_commit']}`",
        f"- Channel `{det['channel']}`, sample rate {det['sample_rate_hz']} Hz, learning windows "
        f"L = {det['learn_windows']}, calibration windows {det['calibration_windows']}, "
        "all other parameters are the device defaults (docs/anomaly-detector.md)",
        f"- Learning data per machine ID: the first {det['learn_clips']} `train/normal_*` clips "
        f"by file name (10 s each, 9 windows of about 1 s each, so {det['learn_clips'] * 9} "
        "windows = L + L/2), as in the device: the first L learn, the next L/2 set the threshold",
        "- Test data per machine ID: every clip in `test/`, label from the file name "
        "(`normal_` = 0, `anomaly_` = 1)",
        "- Clip score: the maximum window score of the clip. Flagged when the score is above the "
        "device threshold (no tuning on test data)",
        "",
        "## Results",
        "",
        "| Machine ID | Normal | Anomaly | Threshold | ROC AUC | Precision | Recall | F1 "
        "| TP | FP | TN | FN |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for mid, v in result["per_id"].items():
        m = v["metrics"]
        lines.append(
            f"| {mid} | {v['normal_clips']} | {v['anomaly_clips']} | {m['threshold']:.4f} "
            f"| {m['auc']:.4f} | {m['precision']:.4f} | {m['recall']:.4f} | {m['f1']:.4f} "
            f"| {m['tp']} | {m['fp']} | {m['tn']} | {m['fn']} |"
        )
    mac = result["macro"]
    lines += [
        f"| **macro average** | | | | {mac['auc']:.4f} | {mac['precision']:.4f} "
        f"| {mac['recall']:.4f} | {mac['f1']:.4f} | | | | |",
        "",
        "Precision is 0 when no clip is flagged.",
        "",
        "## What this means, and its limits",
        "",
        "- These are lab and factory recordings of one machine type from a public dataset, not a "
        "refrigeration compressor in a real cold room, and not audio from Sentinela hardware. "
        "They say how the detector behaves on real machine sound, not how it will behave in a "
        "customer's kitchen.",
        "- One machine type only, and only the development split of the challenge; a different "
        "type can look better or worse.",
        "- The metric is per clip (10 s, maximum window score), and the anomaly labels are the "
        "dataset's own; the dataset's anomalies are short or subtle faults that the device's "
        "sustained-score rule (R windows over, C windows to clear) might treat differently.",
        "- The threshold comes from the device's own calibration on normal clips "
        "(max(2.0, mean + 4 std) of the calibration window scores), with no tuning on the "
        "test clips. A threshold chosen by calibration alone can sit far from the best "
        "operating point, so ROC AUC (threshold independent) and precision/recall (at the "
        "device threshold) can disagree.",
        f"- Only the first {det['learn_clips']} normal training clips per ID are used, because "
        "that is how much one device learns in about 15 minutes; the rest of the training data "
        "is unused.",
        "- The device threshold is conservative by design (few false alarms, mean + 4 std), so "
        "recall at that threshold can be low even when the clip score separates the classes "
        "(ROC AUC above 0.5). Read both numbers; do not read either as the product's accuracy.",
        "- Each ID is evaluated alone, with its own baseline, as the device would run on a "
        "single machine.",
        "",
        "Numbers are what the run produced, good or bad. Re-run: "
        f"`make ml-eval MACHINE={result['machine']}` (downloads about "
        f"{ds['size_bytes'] / 1e9:.1f} GB the first time; see `ml/README.md`).",
        "",
    ]
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--machine", default="pump", choices=sorted(dcase.FILES))
    ap.add_argument("--keep-data", action="store_true", help="keep the zip and unpacked clips")
    ap.add_argument("--data-dir", type=Path, default=dcase.DATA_DIR)
    args = ap.parse_args()

    zip_path, root, sha256 = dcase.fetch(args.machine, args.data_dir)
    info = dcase.FILES[args.machine]
    groups = dcase.clips_by_id(root)
    if not groups:
        raise SystemExit(f"no train/test clips found under {root}")

    per_id: dict[str, dict] = {}
    for mid, (train, test) in groups.items():
        learn = train[:LEARN_CLIPS]
        metrics, baseline, n_normal, n_anomaly = evaluate_id(learn, test)
        print(
            f"{mid}: learn {baseline.learned_windows}+{baseline.calibration_windows} windows, "
            f"AUC {metrics.auc:.4f} P {metrics.precision:.4f} R {metrics.recall:.4f}"
        )
        per_id[mid] = {
            "normal_clips": n_normal,
            "anomaly_clips": n_anomaly,
            "learn_clips": len(learn),
            "learned_windows": baseline.learned_windows,
            "calibration_windows": baseline.calibration_windows,
            "metrics": metrics.as_dict(),
        }

    result = {
        "date": date.today().isoformat(),
        "machine": args.machine,
        "dataset": {
            "name": "DCASE 2020 Challenge Task 2 Development Dataset",
            "doi": dcase.DOI,
            "record": dcase.RECORD,
            "file": info.name,
            "size_bytes": info.size,
            "md5": info.md5,
            "sha256": sha256,
            "license": dcase.LICENSE,
        },
        "core_commit": core_commit(),
        "detector": {
            "channel": CHANNEL,
            "sample_rate_hz": SAMPLE_RATE,
            "learn_windows": LEARN_WINDOWS,
            "calibration_windows": CALIBRATION_WINDOWS,
            "learn_clips": LEARN_CLIPS,
        },
        "per_id": per_id,
    }
    result["macro"] = macro(per_id)

    RESULTS_DIR.mkdir(exist_ok=True)
    stem = RESULTS_DIR / f"{result['date']}-dcase2020-{args.machine}"
    stem.with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    stem.with_suffix(".md").write_text(render_markdown(result))
    print(f"wrote {stem}.md and .json; macro {result['macro']}")

    if not args.keep_data:
        dcase.remove(args.machine, args.data_dir)
        print(f"removed {zip_path.name} and unpacked clips (re-run downloads again)")


if __name__ == "__main__":
    main()
