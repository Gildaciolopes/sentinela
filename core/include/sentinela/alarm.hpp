#pragma once

#include <cstdint>
#include <optional>

#include "sentinela/messages.hpp"

namespace sentinela {

/// What a state machine reports when it raises or clears an alarm. The device adds the identity
/// (boot_id, event_id) and the timestamps.
struct AlarmTransition {
  AlarmCode code = AlarmCode::temp_high;
  std::uint8_t channel = 0;
  AlarmKind kind = AlarmKind::raise;
  std::int16_t value = 0;
  std::int16_t threshold = 0;
};

using MaybeTransition = std::optional<AlarmTransition>;

inline constexpr std::uint32_t kMsPerSecond = 1000U;
inline constexpr std::uint32_t kMsPerMinute = 60U * kMsPerSecond;

/// Readings outside -55.00..+125.00 C (or kNoReading) are invalid.
inline constexpr std::int16_t kMinValidTemp = -5500;
inline constexpr std::int16_t kMaxValidTemp = 12500;

inline bool is_valid_temperature(std::int16_t t) noexcept {
  return t != kNoReading && t >= kMinValidTemp && t <= kMaxValidTemp;
}

}  // namespace sentinela
