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
inline constexpr std::size_t kAnomalyEventSize = 24;
inline constexpr std::size_t kAckSize = 8;
inline constexpr std::size_t kConfigProbeSize = 11;
inline constexpr std::size_t kConfigSize = 56;
inline constexpr std::size_t kConfigResultSize = 8;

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

/// ANOMALY_EVENT (device -> server): the anomaly detector of one channel raised or cleared.
/// Shares the event_id sequence, the outbox and the ACK with AlarmEvent.
struct AnomalyEvent {
  std::uint32_t boot_id = 0;
  std::uint32_t event_id = 0;
  std::uint32_t epoch_s = 0;
  std::uint32_t uptime_s = 0;
  std::uint8_t channel = 0;  // 0 sound, 1 vibration
  std::uint8_t kind = 0;     // AlarmKind
  std::uint16_t score_x100 = 0;
  std::uint16_t threshold_x100 = 0;
  std::uint8_t top_band = 255;  // 0..31, 255 = none
  std::uint8_t reserved = 0;
};
inline constexpr std::uint8_t kNoBand = 255;

struct Ack {
  std::uint32_t boot_id = 0;
  std::uint32_t event_id = 0;
};

/// One probe block of CONFIG (centi-degrees Celsius, seconds). Bit 0 of `flags`: low limit enabled.
struct ConfigProbe {
  std::uint8_t flags = 0;
  std::int16_t high_c = 800;
  std::int16_t low_c = 0;
  std::uint16_t hysteresis_c = 100;
  std::uint16_t raise_delay_s = 900;
  std::uint16_t clear_delay_s = 60;
};
inline constexpr std::uint8_t kConfigFlagLowEnabled = 0x01;

/// CONFIG (server -> device): the whole alarm configuration, versioned.
struct ConfigMessage {
  std::uint32_t config_version = 0;
  ConfigProbe probe[kMaxProbes];
  std::uint16_t door_max_open_s = 300;
  std::uint16_t power_loss_delay_s = 30;
  std::uint16_t fault_delay_s = 120;
  std::uint16_t telemetry_interval_s = 60;
};

enum class ConfigResultCode : std::uint8_t { applied = 0, rejected = 1, stale = 2 };

/// CONFIG_RESULT (device -> server): the answer to one CONFIG.
struct ConfigResult {
  std::uint32_t config_version = 0;
  std::uint8_t result = 0;  // ConfigResultCode
  std::uint8_t reserved[3] = {0, 0, 0};
};

/// The first rule a CONFIG breaks (see docs/protocol.md), or none.
enum class ConfigError : std::uint8_t {
  none,
  bad_version,        // config_version == 0
  bad_flags,          // a reserved flag bit is set
  high_range,         // high outside -5500..12500
  hysteresis_range,   // hysteresis outside 1..2000
  raise_delay_range,  // raise delay outside 1..43200
  clear_delay_range,  // clear delay outside 1..43200
  low_inconsistent,   // low enabled and low >= high - 2 * hysteresis
  door_range,         // door max open outside 1..7200
  power_range,        // power loss delay outside 1..3600
  fault_range,        // fault delay outside 10..3600
  telemetry_range,    // telemetry interval outside 5..3600
};

const char* config_error_name(ConfigError e) noexcept;

/// Validates a CONFIG and returns the first violated rule. Only the first `probe_count` probe
/// blocks are checked (the others are ignored by the protocol); probe_count is clamped to 4.
ConfigError validate(const ConfigMessage& m, std::size_t probe_count = kMaxProbes) noexcept;

/// Encoders write the payload (not the frame) and return its size, or 0 if `cap` is too small.
std::size_t encode(const Hello& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const Telemetry& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const AlarmEvent& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const AnomalyEvent& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const Ack& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const ConfigMessage& m, std::uint8_t* out, std::size_t cap) noexcept;
std::size_t encode(const ConfigResult& m, std::uint8_t* out, std::size_t cap) noexcept;

/// Decoders read a payload; bad_length unless `len` is exactly the message size.
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Hello& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Telemetry& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, AlarmEvent& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, AnomalyEvent& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, Ack& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, ConfigMessage& out) noexcept;
DecodeStatus decode(const std::uint8_t* p, std::size_t len, ConfigResult& out) noexcept;

/// Checks that the payload length of a known TYPE matches; unknown types return unknown_type.
DecodeStatus check_payload_length(const Frame& frame) noexcept;

}  // namespace sentinela
