#pragma once

#include <cstdint>

#include "sentinela/alarm.hpp"

namespace sentinela {

struct DoorConfig {
  std::uint32_t max_open_ms = 5U * kMsPerMinute;
};

class DoorAlarm {
 public:
  enum class State : std::uint8_t { closed, open, open_alarm };

  explicit DoorAlarm(const DoorConfig& cfg = {}) noexcept : cfg_(cfg) {}

  /// Door input; repeating the current input changes nothing.
  MaybeTransition on_input(bool open, std::uint32_t now_ms) noexcept;
  MaybeTransition poll(std::uint32_t now_ms) noexcept;

  /// Replaces the limit and restarts from CLOSED; if DOOR_OPEN was raised, its clear is returned
  /// first. The next open input starts the timer again.
  MaybeTransition set_config(const DoorConfig& cfg, std::uint32_t now_ms) noexcept;

  State state() const noexcept { return state_; }
  const DoorConfig& config() const noexcept { return cfg_; }

 private:
  std::int16_t minutes_open(std::uint32_t now_ms) const noexcept;
  MaybeTransition check_timer(std::uint32_t now_ms) noexcept;

  DoorConfig cfg_;
  State state_ = State::closed;
  std::uint32_t opened_at_ = 0;
  std::uint32_t deadline_ = 0;
};

}  // namespace sentinela
