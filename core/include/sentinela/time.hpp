#pragma once

#include <cstdint>

namespace sentinela {

/// Wrap-safe helpers for the injected 32-bit millisecond clock. Valid while the two instants are
/// less than 2^31 ms (about 24.8 days) apart.

/// True when `now` is at or past `deadline`.
inline bool time_reached(std::uint32_t now, std::uint32_t deadline) noexcept {
  return static_cast<std::int32_t>(now - deadline) >= 0;
}

/// Milliseconds from `start` to `now` (modulo 2^32).
inline std::uint32_t elapsed_ms(std::uint32_t now, std::uint32_t start) noexcept {
  return now - start;
}

}  // namespace sentinela
