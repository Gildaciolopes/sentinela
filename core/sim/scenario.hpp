#pragma once

// Host-only scenario description for the device simulator (the standard library is fine here).

#include <cstdint>
#include <string>
#include <vector>

#include "sentinela/device.hpp"

namespace sentinela::sim {

struct TempStep {
  std::uint32_t start_ms = 0;
  std::uint32_t end_ms = 0;  // ramps only
  std::uint8_t probe = 0;
  bool ramp = false;
  std::int16_t a = kNoReading;  // value, or ramp start value
  std::int16_t b = kNoReading;  // ramp end value
};

struct DoorStep {
  std::uint32_t start_ms = 0;
  bool open = false;
};

struct PowerStep {
  std::uint32_t start_ms = 0;
  bool battery = false;
};

/// Synthetic sound (channel 0) or vibration (channel 1) signal for the anomaly detectors, see
/// synth_signal.hpp. `off` stops feeding samples (sensor unplugged). `level` selects the fault
/// size: bearing = tone amplitude (full scale 1.0), noise = dB above the noise floor, imbalance =
/// rotation amplitude factor; 0 = the fault's default (0.02, 12 dB, x2). With `ramp` the level
/// moves linearly to `level_to` over `over_ms` from `start_ms`, then holds.
enum class SignalMode : std::uint8_t { off, normal, bearing, noise, imbalance };

struct SignalStep {
  std::uint32_t start_ms = 0;
  std::uint8_t channel = 0;
  SignalMode mode = SignalMode::off;
  double level = 0.0;
  bool ramp = false;
  double level_to = 0.0;
  std::uint32_t over_ms = 0;
};

class Scenario {
 public:
  std::string device_id;
  DeviceConfig config;  // boot_id is left at its default; the runner sets it
  std::uint32_t end_ms = 0;
  std::vector<TempStep> temps;
  std::vector<DoorStep> doors;
  std::vector<PowerStep> powers;
  std::vector<SignalStep> signals;        // file order; a channel's detector is fed only when the
                                          // scenario has a signal step for it
  std::uint32_t signal_seed[2] = {1, 2};  // PRNG seeds of the sound and vibration signals

  bool has_signal(std::uint8_t channel) const;

  /// Sensor readings at scenario time `t_ms`: the latest `at`/`ramp` that started at or before
  /// `t_ms` wins per input (file order breaks ties); a ramp interpolates linearly and then holds
  /// its end value. `epoch_s` is left 0 for the caller to fill.
  Readings readings_at(std::uint32_t t_ms) const;
};

/// Device ids match [a-z0-9-]{3,32} (the MQTT topic segment).
bool valid_device_id(const std::string& id);

/// Parses the text of a .scn file. On failure returns false and sets `error` to
/// "line N: message".
bool parse_scenario(const std::string& text, Scenario& out, std::string& error);

/// Reads and parses a file. `error` is prefixed with the path.
bool load_scenario(const std::string& path, Scenario& out, std::string& error);

}  // namespace sentinela::sim
