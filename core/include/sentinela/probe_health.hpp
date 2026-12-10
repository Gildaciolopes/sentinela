#pragma once

#include <cstdint>

#include "sentinela/alarm.hpp"

namespace sentinela {

struct ProbeHealthConfig {
  std::uint32_t fault_delay_ms = 2U * kMsPerMinute;
};

/// OK -> FAULT when no valid reading arrives for fault_delay; a valid reading clears it. The
/// timer restarts on every valid reading and, at boot, at the first poll().
class ProbeHealth {
 public:
  enum class State : std::uint8_t { ok, fault };

  explicit ProbeHealth(std::uint8_t channel = 0, const ProbeHealthConfig& cfg = {}) noexcept
      : channel_(channel), cfg_(cfg) {}

  /// `valid` tells whether the reading was a usable temperature.
  MaybeTransition on_reading(bool valid, std::uint32_t now_ms) noexcept;
  MaybeTransition poll(std::uint32_t now_ms) noexcept;

  /// Replaces the fault delay. The state is kept (a raised fault stays until a valid reading); a
  /// running timer restarts from now with the new delay.
  void set_config(const ProbeHealthConfig& cfg, std::uint32_t now_ms) noexcept;

  State state() const noexcept { return state_; }

 private:
  std::uint8_t channel_;
  ProbeHealthConfig cfg_;
  State state_ = State::ok;
  bool started_ = false;
  std::uint32_t deadline_ = 0;
};

}  // namespace sentinela
