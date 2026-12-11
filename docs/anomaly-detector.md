# Anomaly detector

> Draft. Implemented in `core/` (portable C++17: no heap, no exceptions, injected clock) and
> evaluated offline in `ml/`. Results are published in the README only with the dataset, the
> subset and the date of the run.

The detector learns what one machine normally sounds and feels like, then scores how far each new
window is from that baseline. It runs on the device; raw audio never leaves it. A sustained high
score becomes an `ANOMALY_EVENT` (see [protocol.md](protocol.md)).

## Channels

| Channel | Source | Sample rate | Frame (N) | Bands |
|---|---|---|---|---|
| 0 sound | microphone, mono | 16 000 Hz | 1024 samples (64 ms) | 32 mel-spaced bands, 50 Hz – 8 kHz |
| 1 vibration | accelerometer, magnitude of 3 axes minus gravity | 1 600 Hz | 256 samples (160 ms) | 32 linear bands, 5 – 800 Hz |

Each channel is an independent detector instance with the same algorithm.

## Features

1. Hann window, real FFT (radix-2, in place, twiddles computed once at start-up), power spectrum.
2. Band energies by triangular filters, `log10(energy + 1e-10)`.
3. A **window** averages the band vectors of `W` consecutive frames without overlap (sound:
   `W = 16`, ≈ 1 s; vibration: `W = 6`, ≈ 1 s). The window's feature vector `f` has 32 values.

## Baseline

- **Learning** (`L` windows, default 600 ≈ 10 min): running mean and variance per band (Welford).
  The variance has a floor (`1e-4`) so silent bands cannot dominate.
- **Calibration** (next `L / 2` windows): each window is scored against the frozen baseline; the
  threshold is `T = max(T_min, mean(score) + k · std(score))` with `k = 4`, `T_min = 2.0`.
- After calibration the baseline and the threshold are frozen until a relearn is requested
  (remote command, later) or the device reboots with a different machine profile.

## Score

`z_b = (f_b − μ_b) / σ_b`, `score = sqrt(mean_b z_b²)`, `top_band = argmax_b |z_b|`.

## Hysteresis

| State | Input | Next | Event |
|---|---|---|---|
| `LEARNING` | window `L` reached | `CALIBRATING` | — |
| `CALIBRATING` | window `L + L/2` reached | `NORMAL` | — |
| `NORMAL` | `score > T` for `R` consecutive windows (default 5) | `ANOMALY` | raise |
| `ANOMALY` | `score < 0.8 · T` for `C` consecutive windows (default 10) | `NORMAL` | clear |

Any window that breaks a run resets its counter. No events are emitted while learning or
calibrating.

## Evaluation

`ml/` runs the same C++ code (a host CLI that reads WAV files and prints window scores) over a
labelled public dataset: for each machine, the baseline is learned from its normal training clips,
then every test clip gets a clip score (the maximum window score) and a label from the device's
own threshold. The report gives, per machine type and ID, the ROC AUC of the clip score and the
precision and recall at the device threshold, plus the same on synthetic faults (bearing tone,
broadband noise rise, imbalance at the rotation frequency) generated with fixed seeds in CI.

Results: first run [ml/results/2026-12-10-dcase2020-pump.md](../ml/results/2026-12-10-dcase2020-pump.md);
threshold sweep on normal validation clips [ml/results/2026-12-11-dcase2020-pump.md](../ml/results/2026-12-11-dcase2020-pump.md)
(method, dataset, date and limits are in the file; see also [ml/README.md](../ml/README.md)).

## Implementation notes

Details the sections above leave open, as implemented in `core/` (see
[core/README.md](../core/README.md)):

- Samples are full scale ±1.0 (`int16` input is divided by 32768), the Hann window is the periodic
  one (`0.5 (1 − cos(2πi / N))`), and band energies are the weighted sums of the power spectrum
  `|X[k]|²` of the windowed frame, with unnormalised triangular filters. Mel edges follow
  `2595 · log10(1 + f / 700)`; the 34 edges are evenly spaced on the chosen scale.
- The baseline variance is the population variance (`M2 / n`), floored at `1e-4` before the square
  root. The calibration threshold uses the population standard deviation of the calibration scores.
- Calibration length is `L / 2` by default and can be set separately. A window with a non-finite
  band value is dropped and not counted, and it resets both run counters: any window that breaks
  a run (a quiet window, a loud window or a corrupt one) resets that run's counter.
- The raise and clear events carry the score and `top_band` of the window that completed the run;
  `score_x100` and `threshold_x100` are rounded and saturate at 65535.
- Events found while processing a chunk of samples are stamped with the chunk's `now_ms`, not with
  the instant of the window that completed the run. Callers should feed at most about 1 s of
  samples per call so the timestamp error stays within a second.
- A relearn request while the detector is in ANOMALY returns a clear transition (score of the last
  window, current threshold) before restarting from LEARNING; the device emits it as an
  `ANOMALY_EVENT` clear so the server can close the alarm. There is no remote command yet.
- Samples must arrive contiguously. A gap (sensor off) is not detected: the partial frame simply
  continues with the next sample.
- Offline scoring (`sentinela-anomaly`) cuts each WAV file into windows separately and scores each
  window against the frozen baseline; its `anomaly_windows` counts windows over the threshold
  without the `R`/`C` hysteresis. When the learning files give fewer than `L + L / 2` windows, all
  of them learn and the last third also calibrates.
