"""Evaluate the device detector on one DCASE 2020 Task 2 machine type and write the results.

    uv run python -m sentinela_ml.report --machine pump [--keep-data]

Per machine ID: learn from the first LEARN_CLIPS `train/normal_*` clips (sorted by name), score
every `test/` clip (label from the file name prefix), report ROC AUC of the clip score
(`max_score`) and precision/recall/F1 at the threshold the device's own calibration produced.
Nothing is tuned on the test clips.

Threshold sweep: the threshold multiplier k (device default 4) is swept on a validation split of
NORMAL training clips only (the clips after the learning ones), one global k is selected by the
rule in `sweep.py`, and test precision/recall is reported at k = 4 and at the selected k.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from datetime import date
from pathlib import Path

from . import cli, dcase
from .metrics import evaluate
from .sweep import (
    DEFAULT_K,
    K_GRID,
    MAX_FALSE_ALARM_RATE,
    VALIDATION_CLIPS,
    false_alarm_rate,
    select_k,
    validation_split,
)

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


def evaluate_id(
    learn: list[Path], validation: list[Path], test: list[Path]
) -> tuple[dict[float, dict], cli.Baseline, int, int]:
    """Per k in K_GRID: threshold, validation false-alarm rate, test metrics.

    The clip scores do not depend on k (only the threshold does), so each run scores the
    validation and test clips; the CLI is run once per k.
    """
    labels = [1 if p.name.startswith("anomaly_") else 0 for p in test]
    per_k: dict[float, dict] = {}
    baseline: cli.Baseline | None = None
    for k in K_GRID:
        clips, baseline = cli.run(
            CHANNEL, learn, validation + test, learn_windows=LEARN_WINDOWS, rate=SAMPLE_RATE, k=k
        )
        by_name = {Path(c.file).name: c for c in clips}
        val_scores = [by_name[p.name].max_score for p in validation]
        test_scores = [by_name[p.name].max_score for p in test]
        per_k[k] = {
            "threshold": baseline.threshold,
            "validation_clips": len(validation),
            "validation_false_alarm_rate": false_alarm_rate(val_scores, baseline.threshold),
            "metrics": evaluate(test_scores, labels, baseline.threshold).as_dict(),
        }
    assert baseline is not None
    return per_k, baseline, labels.count(0), labels.count(1)


def macro_metrics(metrics: list[dict]) -> dict[str, float]:
    keys = ("auc", "precision", "recall", "f1")
    return {k: sum(m[k] for m in metrics) / len(metrics) for k in keys}


def macro(per_id: dict[str, dict]) -> dict[str, float]:
    return macro_metrics([v["metrics"] for v in per_id.values()])


def sweep_summary(per_id: dict[str, dict]) -> dict:
    """Macro validation false-alarm rate and macro test metrics per k, and the selected k."""
    by_k: dict[float, dict] = {}
    for k in K_GRID:
        rows = [v["sweep"][str(k)] for v in per_id.values()]
        by_k[k] = {
            "validation_false_alarm_rate": sum(r["validation_false_alarm_rate"] for r in rows)
            / len(rows),
            "macro": macro_metrics([r["metrics"] for r in rows]),
        }
    selected = select_k({k: v["validation_false_alarm_rate"] for k, v in by_k.items()})
    return {
        "grid": list(K_GRID),
        "rule": f"smallest k with macro validation false-alarm rate <= {MAX_FALSE_ALARM_RATE}; "
        f"{DEFAULT_K:g} if none",
        "max_false_alarm_rate": MAX_FALSE_ALARM_RATE,
        "validation_clips_max": VALIDATION_CLIPS,
        "selected_k": selected,
        "qualified": any(
            v["validation_false_alarm_rate"] <= MAX_FALSE_ALARM_RATE for v in by_k.values()
        ),
        "by_k": {str(k): v for k, v in by_k.items()},
    }


def _fmt_k(k: float) -> str:
    return f"{k:g}"


def render_sweep(result: dict) -> list[str]:
    sw = result["sweep"]
    sel = sw["selected_k"]
    k4 = sw["by_k"][str(DEFAULT_K)]
    ks = sw["by_k"][str(sel)]
    lines = [
        "## Threshold sweep and validation",
        "",
        "The device threshold is `T = max(T_min, mean + k * std)` of the calibration scores, with "
        f"k = {_fmt_k(DEFAULT_K)}. This section sweeps k to see what a lower multiplier does to "
        "false alarms and recall. The device default in `core/` is not changed.",
        "",
        "- **Validation split (normal clips only).** Per machine ID, the `train/normal_*` clips "
        f"after the {result['detector']['learn_clips']} used for learning (sorted by file name), "
        f"up to {sw['validation_clips_max']} of them. They are scored like extra normal clips; "
        "they are never part of learning or of the test set.",
        "- **Validation false-alarm rate.** Share of validation clips whose clip score (maximum "
        "window score) is above the threshold. Every validation clip is normal, so every flag is "
        "a false alarm.",
        f"- **Selection rule (one global k).** {sw['rule']}. The grid is "
        f"{', '.join(_fmt_k(k) for k in sw['grid'])}. The macro average is the mean over the "
        "machine IDs.",
        "- **Selection used normal validation clips only.** No test clip, label or score took "
        "part in choosing k. Test clips are used afterwards, once per k, only to report what "
        "the chosen k does.",
        "",
        f"Selected k = **{_fmt_k(sel)}**"
        + ("" if sw["qualified"] else " (no k met the limit, so the default applies)")
        + f"; macro validation false-alarm rate at it {ks['validation_false_alarm_rate']:.4f}.",
        "",
        "### Test metrics, device default vs selected k (macro average over IDs)",
        "",
        "| k | Macro validation false-alarm rate | Precision | Recall | F1 |",
        "|---|---|---|---|---|",
        f"| {_fmt_k(DEFAULT_K)} (device default) | {k4['validation_false_alarm_rate']:.4f} "
        f"| {k4['macro']['precision']:.4f} | {k4['macro']['recall']:.4f} "
        f"| {k4['macro']['f1']:.4f} |",
    ]
    if sel != DEFAULT_K:
        lines.append(
            f"| {_fmt_k(sel)} (selected) | {ks['validation_false_alarm_rate']:.4f} "
            f"| {ks['macro']['precision']:.4f} | {ks['macro']['recall']:.4f} "
            f"| {ks['macro']['f1']:.4f} |"
        )
    lines += [
        "",
        f"ROC AUC does not depend on k (macro {result['macro']['auc']:.4f}).",
        "",
        "### Full sweep, macro average",
        "",
        "| k | Macro validation false-alarm rate | Precision | Recall | F1 |",
        "|---|---|---|---|---|",
    ]
    for k in sw["grid"]:
        v = sw["by_k"][str(k)]
        lines.append(
            f"| {_fmt_k(k)} | {v['validation_false_alarm_rate']:.4f} "
            f"| {v['macro']['precision']:.4f} | {v['macro']['recall']:.4f} "
            f"| {v['macro']['f1']:.4f} |"
        )
    lines += [
        "",
        "### Full sweep, per machine ID",
        "",
        "| Machine ID | k | Threshold | Validation clips | Validation false-alarm rate "
        "| Precision | Recall | F1 | TP | FP | TN | FN |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for mid, v in result["per_id"].items():
        for k in sw["grid"]:
            r = v["sweep"][str(k)]
            m = r["metrics"]
            lines.append(
                f"| {mid} | {_fmt_k(k)} | {r['threshold']:.4f} | {r['validation_clips']} "
                f"| {r['validation_false_alarm_rate']:.4f} | {m['precision']:.4f} "
                f"| {m['recall']:.4f} | {m['f1']:.4f} | {m['tp']} | {m['fp']} | {m['tn']} "
                f"| {m['fn']} |"
            )
    lines += [
        "",
        "Limits of this validation: the validation clips come from the same training pool as the "
        "learning clips (same recording conditions), so the false-alarm rate on them can be "
        "lower than on the test clips, which the dataset recorded separately. A lower k raises "
        "recall and false alarms together; the 5% limit is a choice, not a property of the "
        "data. One machine type and one dataset: the selected k says nothing about other "
        "machines, and the device default is unchanged.",
        "",
    ]
    return lines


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
        f"- Validation data per machine ID (threshold sweep only): up to {VALIDATION_CLIPS} "
        "normal `train/` clips after the learning ones, never test clips",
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
        "Precision is 0 when no clip is flagged. This table is at the device default k = 4.",
        "",
    ]
    lines += render_sweep(result)
    lines += [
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
        learn, validation = validation_split(train, LEARN_CLIPS)
        sweep, baseline, n_normal, n_anomaly = evaluate_id(learn, validation, test)
        metrics = sweep[DEFAULT_K]["metrics"]
        print(
            f"{mid}: learn {baseline.learned_windows}+{baseline.calibration_windows} windows, "
            f"{len(validation)} validation clips, AUC {metrics['auc']:.4f} "
            f"P {metrics['precision']:.4f} R {metrics['recall']:.4f} (k={DEFAULT_K:g})"
        )
        per_id[mid] = {
            "normal_clips": n_normal,
            "anomaly_clips": n_anomaly,
            "learn_clips": len(learn),
            "learned_windows": baseline.learned_windows,
            "calibration_windows": baseline.calibration_windows,
            "validation_clips": len(validation),
            "metrics": metrics,
            "sweep": {str(k): v for k, v in sweep.items()},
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
            "k": DEFAULT_K,
        },
        "per_id": per_id,
    }
    result["macro"] = macro(per_id)
    result["sweep"] = sweep_summary(per_id)

    RESULTS_DIR.mkdir(exist_ok=True)
    stem = RESULTS_DIR / f"{result['date']}-dcase2020-{args.machine}"
    stem.with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    stem.with_suffix(".md").write_text(render_markdown(result))
    print(f"wrote {stem}.md and .json; macro {result['macro']}")
    print(f"selected k {result['sweep']['selected_k']:g}")

    if not args.keep_data:
        dcase.remove(args.machine, args.data_dir)
        print(f"removed {zip_path.name} and unpacked clips (re-run downloads again)")


if __name__ == "__main__":
    main()
