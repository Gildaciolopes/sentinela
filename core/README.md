# core

Portable C++17 shared by the ESP32-S3 firmware and the host device simulator: telemetry protocol,
alarm state machines, the on-device anomaly detector, the device role with its reliable event
outbox, and a C API. The wire format is [docs/protocol.md](../docs/protocol.md); alarm behaviour is
[docs/state-machines.md](../docs/state-machines.md); the detector is
[docs/anomaly-detector.md](../docs/anomaly-detector.md).

Status: implemented and tested on the host (macOS and Linux GCC). **Firmware is not built yet**
and nothing here has run on hardware. Every anomaly-detector result below comes from synthetic
signals on the host (simulated), not from a real machine.

## What is in it

| Header (`include/sentinela/`) | Role |
|---|---|
| `crc16.hpp`, `frame.hpp`, `parser.hpp` | CRC-16/CCITT-FALSE, frame encode/decode, streaming parser with resync and counters (`frames`, `discarded_bytes`, `bad_version`, `oversized`, `bad_crc`) |
| `messages.hpp` | `HELLO`, `TELEMETRY`, `ALARM_EVENT`, `ANOMALY_EVENT`, `ACK`, `CONFIG`, `CONFIG_RESULT`: structs, explicit little-endian encode/decode, `DecodeStatus` (`ok`, `bad_length`, `unknown_type`), and `validate(ConfigMessage)` returning the first violated range rule |
| `time.hpp` | wrap-safe helpers for the injected 32-bit millisecond clock |
| `temperature_alarm.hpp`, `probe_health.hpp`, `door_alarm.hpp`, `power_alarm.hpp` | the four alarm machines; each has `on_reading`/`on_input` and `poll(now)` returning an optional event |
| `fft.hpp`, `bands.hpp`, `anomaly_detector.hpp` | the anomaly detector: real FFT (radix-2, N up to 1024), 32 triangular mel or linear bands, `FeatureExtractor` (samples to windows) and `AnomalyDetector` (learn, calibrate, score, hysteresis). See [Anomaly detector](#anomaly-detector) |
| `outbox.hpp` | fixed outbox of 32 events (`ALARM_EVENT` and `ANOMALY_EVENT` share it): retry schedule 5, 10, 20, 40, 60, 60... s, ACK removal, overflow evicts the oldest anomaly event first (alarms are never displaced by anomaly events); a new anomaly event is dropped when the outbox is full of alarms |
| `device.hpp`, `transport.hpp` | `Device`: machines + detectors + telemetry timer + outbox over an injected `Transport`; applies `CONFIG` frames fed to `on_bytes`; `on_samples` feeds the detectors |
| `format.hpp` | one human-readable line per frame, e.g. `ALARM_EVENT seq=3 boot=1A2B3C4D id=1 TEMP_HIGH ch=0 raise value=9.12C threshold=8.00C` |
| `c_api.h` | opaque `sentinela_device*` for C and Swift; NULL-safe, no C++ types; `sentinela_device_on_samples` (int16) and `sentinela_device_on_samples_f32` feed the detectors |

Portability rules (checked by the build and by review): no I/O, threads, platform headers, heap or
exceptions in the library (`-fno-exceptions -fno-rtti`; the detector uses `<cmath>` and float math
only, with fixed-size state: `sizeof(AnomalyDetector)` is about 20 KB per channel whatever N, so a
`Device` is about 43 KB on a 64-bit host, 41 KB of it the two detectors), `-Wall -Wextra -Wpedantic -Wconversion
-Wsign-conversion -Werror`, time and transport injected. The C API keeps its devices in a static
pool (`SENTINELA_MAX_DEVICES`, default 4); it is not thread-safe.

Memory: a `Device` with both detectors is about 43 KB, so it must never live on a task stack
(use static storage). Firmware builds should compile the library with
`-DSENTINELA_MAX_DEVICES=1` (one device, about 43 KB of `.bss`); keep the default of 4 for host
tools and tests. Outbox priority: when the 32-entry outbox is full, the oldest `ANOMALY_EVENT` is
evicted first (`outbox_anomaly_evictions`); a new alarm event with no anomaly event queued evicts
the oldest alarm; a new `ANOMALY_EVENT` with only alarms queued is dropped
(`outbox_anomaly_drops`). `Device::relearn_anomaly(channel, now_ms)` (C:
`sentinela_device_relearn_anomaly`) restarts a detector and, when it was in ANOMALY, queues a
clear event first so the server can close the alarm. Feed at most about 1 s of samples per
`on_samples` call: every event raised in a call is stamped with that call's `now_ms`.

Conventions worth knowing when writing a platform adapter:

- `Device::on_bytes` is a byte stream. With one frame per MQTT message, an adapter may call
  `decode_frame` per message instead; a streaming parser that sees a corrupted `LEN` waits for up
  to 263 bytes before it resynchronises, which delays the frames behind it on a quiet link.
- `seq` is a fresh per-sender counter on every frame written, retransmissions included.
- After a reconnect every queued event is sent at once and its retry schedule starts again at 5 s.
- Remote configuration: a `CONFIG` fed to `Device::on_bytes` is validated as a whole and applied
  atomically, then answered with `CONFIG_RESULT` (`applied`, `rejected` or `stale`). Each machine
  whose settings changed resets as in state-machines.md: a raised alarm is cleared first (its
  clear event is queued before the result), the machine restarts from its normal state, and a door
  or power input that is still active starts its timer again at the next reading. A machine whose
  settings did not change is left alone. A repeat of the version in force is answered `applied`
  again without re-applying; an older version is answered `stale`; version 0 and any value out of
  range are `rejected` and leave the configuration in force. A changed telemetry interval
  reschedules the next telemetry from the moment the `CONFIG` arrives. `HELLO` reports
  `Device::config_version()` (0 until the first `CONFIG`), and `DeviceStats` counts
  `configs_applied`, `configs_rejected` and `configs_stale`. The configuration lives in RAM only;
  the firmware will persist it. From C: `sentinela_device_config_version()` and the same counters
  in `sentinela_stats`.
- The first `TELEMETRY` after a connect is sent one interval later; telemetry is not sent while
  disconnected and `counter` stays contiguous.

## Build and test

```bash
make core-host     # CMake + GoogleTest 1.17 on this machine (build/core)
make core-linux    # the same in Docker on GCC 14 (core/Dockerfile, stage "test")
make core          # both
```

Needs CMake 3.20 or newer; GoogleTest is fetched at configure time (tests only). The simulator
(`core/sim`) is built when libmosquitto is found (`-DSENTINELA_BUILD_SIM=AUTO`, the default); `ON`
makes a missing libmosquitto an error and `OFF` skips the `sentinela-sim` binary; the scenario,
signal and headless-runner code and their tests build with the unit tests either way. See [Device simulator](#device-simulator).

The suite has 256 tests (255 GoogleTest cases and the C test) plus 22 simulator tests (scenario
parser, signals and headless scenario runs, which need no libmosquitto; the MQTT link's own test
needs it) and runs in about 8 s in a Debug build. Test vectors come from
[`tests/vectors/frames.txt`](tests/vectors/frames.txt), generated by `tools/frame_tool.py`; every
vector is decoded with its field values hard-coded in the test and every `reject_` vector must be
rejected.

## Anomaly detector

Design: [docs/anomaly-detector.md](../docs/anomaly-detector.md). One `AnomalyDetector` per channel
(0 sound, 16 kHz, N = 1024, W = 16, 32 mel bands 50 Hz to 8 kHz; 1 vibration, 1.6 kHz, N = 256,
W = 6, 32 linear bands 5 to 800 Hz). `Device::on_samples(channel, samples, count, now_ms)` takes
contiguous samples (`int16_t`, full scale 32768, or `float`, full scale 1.0); a detector
transition becomes an `ANOMALY_EVENT` in the same outbox, with the next `event_id`, and is
acknowledged by `ACK` like an alarm. Telemetry bits, `HELLO` and the alarm machines are
unchanged, and alarms never wait for the detector. `DeviceConfig::anomaly_enabled[2]` (default on
for both) and `DeviceConfig::anomaly[2]` (`AnomalyConfig`: `learn_windows` L = 600, `k` = 4,
`t_min` = 2.0, `raise_windows` R = 5, `clear_windows` C = 10, `calibration_windows` 0 = L / 2)
configure them; a detector config that is invalid falls back to the channel default and
`config_ok()` reports false. No events are emitted while learning or calibrating.

Tests (`tests/anomaly_test.cpp`, `anomaly_device_test.cpp`, `anomaly_cli_test.cpp`, 59 cases): FFT
against a reference DFT on random signals (N = 8 to 1024), pure tones landing in the right band,
Welford mean and variance, variance floor, each state transition with crafted feature streams
(learning, calibrating, normal, anomaly and back; run breaks reset the counters; no events early),
determinism, the device path (events, ACK, shared `event_id`, offline queueing), the C API and the
CLI.

### Synthetic results (simulated, host, fixed seeds)

Signals from `sim/synth_signal.hpp` (seeded xorshift, platform independent arithmetic): sound is
hum at 50, 100, 150, 200 and 300 Hz plus white noise (sigma 0.003 of full scale); vibration is a
25 Hz rotation with its 2nd and 3rd harmonics plus noise. Sound runs use L = 120 to keep the test
quick, vibration the default L = 600. The fault starts on a window boundary. All window indices
below are asserted by `ctest`; the scores are printed (and were identical in Debug and Release
builds with Apple clang 21 on arm64; the tests do not assert exact scores).

| Fault | Raised at | Score / threshold | Top band | Clear after the fault ends |
|---|---|---|---|---|
| bearing tone at 3.2 kHz, amplitude 0.02 | 5th faulty window (R = 5) | 21.50 / 2.00 | 21 (contains 3.2 kHz) | 10th normal window (C = 10) |
| broadband noise +12 dB | 5th faulty window | 38.06 / 2.00 | 31 | 10th normal window |
| imbalance, rotation tone x2 amplitude | 5th faulty window | 10.68 / 2.00 | 0 (25 Hz) | 10th normal window |
| unchanged sound, 1800 windows (about 30 min) | no event | max score 1.444 | n/a | n/a |
| unchanged vibration, 1875 windows (30 min) | no event | max score 1.508 | n/a | n/a |

A 6 dB noise rise is also detected and a 0.3 dB one is not (both asserted). These are clean
synthetic signals: they show the code works, not how it performs on real machines. The real
evaluation is on public datasets in `ml/`.

### `sentinela-anomaly` (host CLI)

Built with the tests (`build/core/sentinela-anomaly`). It scores WAV files with the same detector
code the device runs; `ml/` drives it.

```
sentinela-anomaly --channel sound|vibration --learn LEARN_LIST --score SCORE_LIST
                  [--rate N] [--learn-windows L] [--k K] [--json]
```

- `LEARN_LIST` and `SCORE_LIST` are text files with one WAV path per line (blank lines and `#`
  comments are ignored; paths are used as written, relative to the working directory).
- WAV: RIFF PCM 16-bit, mono or stereo (stereo is averaged to mono). Anything else is an error, as
  is a file whose sample rate differs from `--rate` (default 16000 for sound, 1600 for vibration;
  a lower `--rate` also lowers the top band edge to Nyquist).
- Each file is cut into windows on its own (no window straddles two files; a partial window at the
  end is dropped). Learning windows come from the learn files in order: with at least L + L / 2
  windows (`--learn-windows L`, default 600) the first L learn and the next L / 2 calibrate, the
  rest is unused. With fewer, all windows learn and the last third also calibrates (scored against
  a baseline that contains them, so the threshold is somewhat low); fewer than 2 windows is an
  error.
- `--k K` sets the threshold multiplier (threshold = max(T_min, mean + K * std) of the calibration
  scores). Range 0.5 to 10; default 4, the device default, which this flag does not change. It
  exists so `ml/` can choose K on normal validation clips.
- For each score file it prints a summary of the window scores against the frozen baseline;
  `anomaly_windows` counts windows with `score > threshold` (no hysteresis; the clip score is
  `max_score`). The last line is the baseline summary.

Text output (values with four decimals):

```
file=<path> windows=<N> max_score=<x.xxxx> mean_score=<x.xxxx> anomaly_windows=<N>
...
threshold=<x.xxxx> learned_windows=<N> calibration_windows=<N>
```

`--json` prints JSON Lines instead, same fields, the baseline object last:

```
{"file":"<path>","windows":<N>,"max_score":<x.xxxx>,"mean_score":<x.xxxx>,"anomaly_windows":<N>}
{"threshold":<x.xxxx>,"learned_windows":<N>,"calibration_windows":<N>}
```

Exit codes: 0 ok; 1 usage error (usage text on stderr); 2 unreadable list or file, unsupported
WAV, rate mismatch (message on stderr; lines already printed for earlier score files stay); 3
fewer than 2 learning windows. A score file shorter than one window prints `windows=0` with zeros.

## Device simulator

`sentinela-sim` (`core/sim`) is the device role running on the host: the same `Device` as the
firmware, fed by a scenario file instead of sensors, publishing frames over MQTT to the topics in
[docs/protocol.md](../docs/protocol.md). **Everything it reports is simulated; no hardware is
involved.** It is host-only C++ (standard library, threads and libmosquitto are fine there); the
portable core stays free of them.

Build and test in Docker (no libmosquitto needed on the host):

```bash
docker build -f core/sim/Dockerfile --target test .          # core + simulator unit tests
docker build -f core/sim/Dockerfile -t sentinela-sim:dev .   # runtime image
```

On the host, install libmosquitto (`apt install libmosquitto-dev`, `brew install mosquitto`) and
`make core-host` builds `build/core/sim/sentinela-sim` as well; without it the simulator is
skipped with a status message.

Run against the Compose stack (`make up` starts Mosquitto). The broker requires credentials: the
simulator logs in with the device id as user name and the password from `SENTINELA_SIM_PASSWORD`
(Compose passes the development seed password, `SEED_DEVICE_PASSWORD`, so the seeded devices
`sim-door-01`, `sim-normal-01`, `sim-power-01` and `sim-warming-01` work out of the box).

```bash
docker compose -f infra/compose.yaml --profile sim up simulator       # normal.scn, x60, looping
docker compose -f infra/compose.yaml run --rm simulator \
  --scenario /scenarios/door-left-open.scn --broker mqtt://mosquitto:1883 --speed 60
docker run --rm sentinela-sim:dev --scenario /scenarios/door-left-open.scn --headless  # no MQTT
```

```
sentinela-sim --scenario FILE [--broker mqtt://host:port] [--speed N] [--loop]
              [--epoch-start N] [--device-id ID] [--username U] [--password P] [--headless]
              [--anomaly-learn L]
```

`--username` defaults to the device id (the broker's ACLs tie a device to its own topics, so the
user name must equal the id). `--password` defaults to `$SENTINELA_SIM_PASSWORD`; prefer the
variable, because a flag is visible in the process list. The password is never printed. If the
broker answers "not authorized" the simulator exits 1 with a message instead of retrying.

Simulated time is the start time plus wall time times `--speed`; readings are sampled every 5
simulated seconds. Each frame sent or received prints one line, e.g.
`t=000360.0s TX ALARM_EVENT seq=13 boot=1021F9BA id=1 DOOR_OPEN ch=0 raise value=5min threshold=5min`.
`--headless` runs without MQTT as fast as possible and acknowledges every event itself. Without
`--loop` it exits 0 at `end` after giving in-flight publishes up to 2 s; `SIGINT`/`SIGTERM` publish
the retained `offline` status and disconnect cleanly. A `CONFIG` published to the device's `down`
topic is applied by the simulated device and answered with a `CONFIG_RESULT` (both print as lines,
e.g. `RX CONFIG seq=1 version=1 p0=5.00C/--/1.00C/900/60 ...` and `TX CONFIG_RESULT seq=7 version=1
applied`); the scenario file only provides the initial configuration (version 0), and a `--loop`
restart returns to it. The headless runner can deliver injected frames at a given simulated time
(`run_headless(..., inbound)`), which `sentinela_sim_tests` uses to show a mid-run `CONFIG` changing
the alarm outcome. The scenario format is in the header
comments of `core/sim/scenarios/*.scn` (directives `device`, `temp`, `door`, `power`, `fault`,
`anomaly`, `at`, `ramp`, `end`).

Signals for the anomaly detectors: `at T signal sound normal|bearing|noise|off` and
`at T signal vibration normal|imbalance|off`, with optional `level=X` (bearing: tone amplitude,
full scale 1.0; noise: dB above the noise floor; imbalance: rotation amplitude factor; omitted
means 0.02, 12 dB, x2), a linear ramp `level=X to=Y over=SECONDS`, and `seed=N` (default 1 for
sound, 2 for vibration). Real samples are generated on the simulated clock (16 kHz and 1.6 kHz)
in chunks of 1024 and fed to `Device::on_samples`; `off` stops feeding (a sensor unplugged). A
channel's detector is fed only when the scenario has a `signal` line for it, so the other
scenarios behave exactly as before. `anomaly learn=N [calibration=M]` (or `--anomaly-learn L`,
which wins) shortens the learning phase from the default 600 windows (about 10 min of signal, 5
more to calibrate). Generating and analysing the sound signal costs about 0.2 ms of CPU per
simulated second in a Release build and about 1 ms in Debug (measured on an Apple M-series host),
so `--speed 60` is far below the CPU limit. The headless runner's loopback server acknowledges
`ANOMALY_EVENT` like `ALARM_EVENT`.

| Scenario | Story | Alarm events (simulated time, asserted within 5 s by `sentinela_sim_tests`) |
|---|---|---|
| `normal.scn` | healthy cold room, two probes, brief door opening | none |
| `door-left-open.scn` | door open for 9 minutes | `DOOR_OPEN` raise 360 s, clear 600 s |
| `cold-room-warming.scn` | compressor failing, room drifts 3.5 to 12 C | `TEMP_HIGH` raise about 2155 s, no clear |
| `compressor-bearing-wear.scn` | healthy compressor sound, then a 3.2 kHz bearing tone grows from t = 600 s (`anomaly learn=120`: armed from t = 184 s) | `ANOMALY_EVENT` raise on channel 0 (sound) at about 653 s (score 2.31 over threshold 2.00, band 21), no clear; asserted within 15 s |
| `power-outage.scn` | 50 minutes on battery, room warms | `POWER_LOSS` raise 150 s; `TEMP_HIGH` raise about 2825 s; `POWER_LOSS` clear 3120 s; `TEMP_HIGH` clear about 3820 s |

## Fault-link results (simulated, host test)

`tests/fault_link_test.cpp` runs a `Device` against a fake server over a seeded link that drops,
duplicates, reorders and corrupts frames in both directions. The fake server parses the stream,
acknowledges every `ALARM_EVENT` and de-duplicates by `(boot_id, event_id)`. The scripted
scenario (two probes, a door, mains power; 1500 s of simulated time, readings every 5 s) produces
exactly 10 events: temperature high raise/clear, door open raise/clear, power loss raise/clear,
probe fault raise/clear, temperature low raise/clear (the last at t = 1430 s). Link: 20 ms
delay, 30% drop, 10% duplicate, 15% reorder, 5% corrupt in each direction.

Asserted for every run: each event stored exactly once with the right content, outbox empty at the
end, no overflow, every received event frame acknowledged.

Reference seed 42 (numbers are exact and asserted):

| Measure | Mixed faults | Same, link down from t = 380 s to 700 s |
|---|---|---|
| Events raised / stored once | 10 / 10 | 10 / 10 |
| `ALARM_EVENT` frames sent by the device | 21 | 25 |
| Retransmissions | 11 | 15 |
| Duplicate copies de-duplicated by the server | 7 | 7 |
| Simulated time until the outbox is empty | 1430.040 s (40 ms after the last event) | 1430.080 s |
| Device to server frames / dropped / corrupted | 69 / 25 / 2 | not asserted |
| ACKs dropped | 5 | not asserted |
| Unique telemetry messages received | 26 | not asserted |

Other seeds: 1 to 10 under the same faults, 100 to 109 with 70% of ACKs lost, and 200 to 204 with
the outage. Each stores all 10 events exactly once.
