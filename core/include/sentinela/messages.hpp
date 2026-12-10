#pragma once

#include <cstddef>
#include <cstdint>

#include "sentinela/frame.hpp"

namespace sentinela {

inline constexpr std::int16_t kNoReading = -32768;
inline constexpr std::uint8_t kDoorClosed = 0;
inline constexpr std::uint8_t kDoorOpen = 1;
inline constexpr std::uint8_t kDoorNone = 0xFF;
inline constexpr std::uint8_t kPowerMains = 0;
inline constexpr std::uint8_t kPowerBattery = 1;
inline constexpr std::size_t kMaxProbes = 4;

inline constexpr std::size_t kHelloSize = 12;
inline constexpr std::size_t kTelemetrySize = 26;
inline constexpr std::size_t kAlarmEventSize = 24;
inline constexpr std::size_t kAckSize = 8;

enum class DecodeStatus : std::uint8_t { ok, bad_length, unknown_type };

enum class AlarmCode : std::uint8_t {
  temp_high = 1,
  temp_low = 2,
  probe_fault = 3,
  door_open = 4,
  power_loss = 5,
};
inline constexpr std::uint8_t kAlarmCodeCount = 5;

enum class AlarmKind : std::uint8_t { raise = 1, clear = 2 };

const char* alarm_code_name(std::uint8_t code) noexcept;  // "TEMP_HIGH" ..., "UNKNOWN"

struct Hello {
  std::uint8_t fw_major = 0;
  std::uint8_t fw_minor = 0;
  std::uint8_t fw_patch = 0;
  std::uint8_t probe_count = 0;
  std::uint32_t boot_id = 0;
  std::uint32_t config_version = 0;
};

struct Telemetry {
  std::uint32_t counter = 0;
  std::uint32_t uptime_s = 0;
  std::uint32_t epoch_s = 0;
  std::uint8_t probe_count = 0;
  std::uint8_t door = kDoorNone;
  std::uint8_t power = kPowerMains;
  std::uint8_t active_alarms = 0;
  std::uint16_t battery_mv = 0;
  std::int16_t temp_c[kMaxProbes] = {kNoReading, kNoReading, kNoReading, kNoReading};
};

struct AlarmEvent {
  std::uint32_t boot_id = 0;
  std::uint32_t event_id = 0;
  std::uint32_t epoch_s = 0;
  std::uint32_t uptime_s = 0;
  std::uint8_t code = 0;  // AlarmCode
  std::uint8_t channel = 0;
  std::uint8_t kind = 0;  // AlarmKind
  std::uint8_t reserved = 0;
  std::int16_t value = 0;
  std::int16_t threshold = 0;
};

struct Ack {
  std::uint32_t boot_id = 0;
  std::uint32_t event_id = 0;
};

/// Encoders write the payload (not the frame) and return its size, or 0 if `cap` is too small.
std::size_t encode(const Hello& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const Telemetry& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const AlarmEvent& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const Ack& m, std::uint8_t* out, std::size_t cap) noexcept;

/// Decoders read a payload; bad_length unless `len` is exactly the message size.
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Hello& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Telemetry& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, AlarmEvent& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Ack& out) noexcept;

/// Checks that the payload length of a known TYPE matches; unknown types return unknown_type.
DecodeStatus check_payload_length(const Frame& frame) noexcept;

}  // namespace sentinela
