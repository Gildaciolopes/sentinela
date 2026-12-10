#pragma once

#include <cstdint>

#include "sentinela/alarm.hpp"

namespace sentinela {

struct PowerConfig {
  std::uint32_t loss_delay_ms = 30U * kMsPerSecond;
};

class PowerAlarm {
 public:
  enum class State : std::uint8_t { mains, loss_pending, loss_alarm };

  explicit PowerAlarm(const PowerConfig& cfg = {}) noexcept : cfg_(cfg) {}

  /// Power input; repeating the current input changes nothing.
  MaybeTransition on_input(bool on_battery, std::uint32_t now_ms) noexcept;
  MaybeTransition poll(std::uint32_t now_ms) noexcept;

  /// Replaces the delay and restarts from MAINS; if POWER_LOSS was raised, its clear is returned
  /// first. The next battery input starts the timer again.
  MaybeTransition set_config(const PowerConfig& cfg) noexcept;

  State state() const noexcept { return state_; }
  const PowerConfig& config() const noexcept { return cfg_; }

 private:
  MaybeTransition check_timer(std::uint32_t now_ms) noexcept;

  PowerConfig cfg_;
  State state_ = State::mains;
  std::uint32_t deadline_ = 0;
};

}  // namespace sentinela
