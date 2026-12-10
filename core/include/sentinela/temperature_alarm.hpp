#pragma once

#include <cstdint>

#include "sentinela/alarm.hpp"

namespace sentinela {

/// Per-probe limits (centi-degrees Celsius). See docs/state-machines.md.
struct TemperatureConfig {
  std::int16_t high = 800;        // +8.00 C
  std::int16_t low = 0;           // used only when low_enabled
  bool low_enabled = false;
  std::int16_t hysteresis = 100;  // 1.00 C, must be > 0
  std::uint32_t raise_delay_ms = 15U * kMsPerMinute;
  std::uint32_t clear_delay_ms = 1U * kMsPerMinute;
};

/// hysteresis > 0 and, when the low limit is enabled, low < high - 2 * hysteresis.
bool is_valid(const TemperatureConfig& cfg) noexcept;

class TemperatureAlarm {
 public:
  enum class State : std::uint8_t {
    normal,
    high_pending,
    high_alarm,
    high_clearing,
    low_pending,
    low_alarm,
    low_clearing,
  };

  /// An invalid config falls back to the defaults (check with is_valid() first).
  explicit TemperatureAlarm(std::uint8_t channel = 0, const TemperatureConfig& cfg = {}) noexcept;

  /// A new reading. Invalid readings are ignored (timers keep running; use poll()).
  MaybeTransition on_reading(std::int16_t t, std::uint32_t now_ms) noexcept;
  /// Clock only: expires the raise/clear delay.
  MaybeTransition poll(std::uint32_t now_ms) noexcept;

  struct ConfigResult {
    bool accepted = false;
    MaybeTransition clear;  // emitted first when an alarm was raised
  };
  /// Rejects an invalid config (nothing changes). Otherwise resets to normal; if an alarm was
  /// raised, its clear event is returned.
  ConfigResult set_config(const TemperatureConfig& cfg) noexcept;

  State state() const noexcept { return state_; }
  const TemperatureConfig& config() const noexcept { return cfg_; }
  bool raised() const noexcept {
    return state_ == State::high_alarm || state_ == State::high_clearing ||
           state_ == State::low_alarm || state_ == State::low_clearing;
  }

 private:
  MaybeTransition check_timer(std::uint32_t now_ms) noexcept;
  MaybeTransition make(AlarmCode code, AlarmKind kind, std::int16_t threshold) const noexcept;

  std::uint8_t channel_;
  TemperatureConfig cfg_;
  State state_ = State::normal;
  std::uint32_t deadline_ = 0;
  std::int16_t last_ = kNoReading;
};

}  // namespace sentinela
