# ml

Offline evaluation of the Sentinela anomaly detector ([docs/anomaly-detector.md](../docs/anomaly-detector.md)).
It never runs in the request path and is not part of the product. Python 3.12, [uv](https://docs.astral.sh/uv/),
numpy, scikit-learn.

The evaluated code is the C++ detector in `core/`, driven through the `sentinela-anomaly` host CLI
(`build/core/sentinela-anomaly`, built by `make core-host`; set `SENTINELA_ANOMALY` to use another
binary). Python only generates or fetches WAV files, runs the CLI and computes metrics.

## What is evaluated

For each machine, the baseline is learned from normal clips (900 one-second windows: 600 learn, 300
calibrate, the device defaults), then every test clip gets a clip score (the maximum window score)
and a label from the device's own threshold. Reported: ROC AUC of the clip score, and precision,
recall and F1 at the device threshold, with the confusion counts. The threshold is never tuned on
test data.

- **Synthetic faults** (`make ml-synthetic`, runs in CI): clips generated with fixed seeds for
  normal operation and three faults (a 3.2 kHz bearing tone, a 12 dB broadband noise rise on the
  sound channel, doubled imbalance at the rotation frequency on the vibration channel). The
  tests assert exact results (`ml/tests/test_synthetic.py`). No network.
- **DCASE 2020 Task 2 development data** (`make ml-eval MACHINE=pump`, on demand): one MIMII
  machine type per run, one baseline per machine ID. Downloads about 1 GB from Zenodo into
  `ml/.data/` (gitignored, resumable, MD5 checked), writes `ml/results/<date>-dcase2020-<machine>.md`
  and `.json`, then deletes the download. Pass `--keep-data` (run `uv run python -m sentinela_ml.report
  --machine pump --keep-data`) to keep it. Dataset, checksums and license: [DATASETS.md](DATASETS.md).

## Run

```bash
make ml-synthetic              # build the CLI, run the synthetic evaluation (pytest)
make ml-eval MACHINE=pump      # fan | pump | slider | valve
cd ml && uv run ruff check . && uv run pytest
```

## Results

Latest: [results/2026-12-11-dcase2020-pump.md](results/2026-12-11-dcase2020-pump.md), with the
threshold sweep on normal validation clips; first run:
[results/2026-12-10-dcase2020-pump.md](results/2026-12-10-dcase2020-pump.md) (the
JSON next to it has the same numbers). Results are lab recordings of one machine type, not a real
cold room; the file says what they do and do not mean.
