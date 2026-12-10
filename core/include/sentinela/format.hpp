#pragma once

#include <cstddef>
#include <cstdint>

namespace sentinela {

/// Upper bound for one formatted line (including the NUL).
inline constexpr std::size_t kMaxFormattedLine = 256;

/// Formats one complete frame as one human-readable line, for logs and the simulator, e.g.
///   ALARM_EVENT seq=3 boot=1A2B3C4D id=1 TEMP_HIGH ch=0 raise value=9.12C threshold=8.00C
/// Writes at most cap-1 characters plus a NUL and returns the line length the full text needs
/// (without the NUL), or 0 (and an empty string) if `frame` is not exactly one valid frame.
/// CONFIG prints each probe as high/low/hysteresis/raise_s/clear_s, e.g.
///   CONFIG seq=20 version=7 p0=5.00C/--/1.00C/600/60 ... door=180s power=45s fault=90s telemetry=30s
/// Frames with an unknown TYPE print as `UNKNOWN type=0xNN seq=N len=N`; a known TYPE with the
/// wrong length prints as `<NAME> seq=N BAD_LENGTH len=N`.
std::size_t format_frame(const std::uint8_t* frame, std::size_t len, char* out, std::size_t cap) noexcept;

}  // namespace sentinela
