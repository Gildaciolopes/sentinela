#include "sentinela/messages.hpp"

namespace sentinela {

namespace {

void put8(std::uint8_t* p, std::size_t off, std::uint8_t v) noexcept { p[off] = v; }

void put16(std::uint8_t* p, std::size_t off, std::uint16_t v) noexcept {
  p[off] = static_cast<std::uint8_t>(v & 0xFFU);
  p[off + 1] = static_cast<std::uint8_t>((v >> 8U) & 0xFFU);
}

void put32(std::uint8_t* p, std::size_t off, std::uint32_t v) noexcept {
  for (std::size_t i = 0; i < 4; ++i) {
    p[off + i] = static_cast<std::uint8_t>((v >> (8U * i)) & 0xFFU);
  }
}

void puti16(std::uint8_t* p, std::size_t off, std::int16_t v) noexcept {
  put16(p, off, static_cast<std::uint16_t>(v));
}

std::uint8_t get8(const std::uint8_t* p, std::size_t off) noexcept { return p[off]; }

std::uint16_t get16(const std::uint8_t* p, std::size_t off) noexcept {
  return static_cast<std::uint16_t>(static_cast<unsigned>(p[off]) |
                                    (static_cast<unsigned>(p[off + 1]) << 8U));
}

std::uint32_t get32(const std::uint8_t* p, std::size_t off) noexcept {
  std::uint32_t v = 0;
  for (std::size_t i = 0; i < 4; ++i) {
    v |= static_cast<std::uint32_t>(p[off + i]) << (8U * i);
  }
  return v;
}

std::int16_t geti16(const std::uint8_t* p, std::size_t off) noexcept {
  return static_cast<std::int16_t>(get16(p, off));
}

}  // namespace

const char* alarm_code_name(std::uint8_t code) noexcept {
  switch (code) {
    case 1:
      return "TEMP_HIGH";
    case 2:
      return "TEMP_LOW";
    case 3:
      return "PROBE_FAULT";
    case 4:
      return "DOOR_OPEN";
    case 5:
      return "POWER_LOSS";
    default:
      return "UNKNOWN";
  }
}

const char* config_error_name(ConfigError e) noexcept {
  switch (e) {
    case ConfigError::none:
      return "none";
    case ConfigError::bad_version:
      return "bad_version";
    case ConfigError::bad_flags:
      return "bad_flags";
    case ConfigError::high_range:
      return "high_range";
    case ConfigError::hysteresis_range:
      return "hysteresis_range";
    case ConfigError::raise_delay_range:
      return "raise_delay_range";
    case ConfigError::clear_delay_range:
      return "clear_delay_range";
    case ConfigError::low_inconsistent:
      return "low_inconsistent";
    case ConfigError::door_range:
      return "door_range";
    case ConfigError::power_range:
      return "power_range";
    case ConfigError::fault_range:
      return "fault_range";
    case ConfigError::telemetry_range:
      return "telemetry_range";
  }
  return "unknown";
}

ConfigError validate(const ConfigMessage& m, std::size_t probe_count) noexcept {
  if (m.config_version == 0) {
    return ConfigError::bad_version;
  }
  const std::size_t n = probe_count < kMaxProbes ? probe_count : kMaxProbes;
  for (std::size_t i = 0; i < n; ++i) {
    const ConfigProbe& p = m.probe[i];
    if ((p.flags & ~kConfigFlagLowEnabled) != 0) {
      return ConfigError::bad_flags;
    }
    if (p.high_c < -5500 || p.high_c > 12500) {
      return ConfigError::high_range;
    }
    if (p.hysteresis_c < 1 || p.hysteresis_c > 2000) {
      return ConfigError::hysteresis_range;
    }
    if (p.raise_delay_s < 1 || p.raise_delay_s > 43200) {
      return ConfigError::raise_delay_range;
    }
    if (p.clear_delay_s < 1 || p.clear_delay_s > 43200) {
      return ConfigError::clear_delay_range;
    }
    if ((p.flags & kConfigFlagLowEnabled) != 0 &&
        static_cast<std::int32_t>(p.low_c) >=
            static_cast<std::int32_t>(p.high_c) - 2 * static_cast<std::int32_t>(p.hysteresis_c)) {
      return ConfigError::low_inconsistent;
    }
  }
  if (m.door_max_open_s < 1 || m.door_max_open_s > 7200) {
    return ConfigError::door_range;
  }
  if (m.power_loss_delay_s < 1 || m.power_loss_delay_s > 3600) {
    return ConfigError::power_range;
  }
  if (m.fault_delay_s < 10 || m.fault_delay_s > 3600) {
    return ConfigError::fault_range;
  }
  if (m.telemetry_interval_s < 5 || m.telemetry_interval_s > 3600) {
    return ConfigError::telemetry_range;
  }
  return ConfigError::none;
}

std::size_t encode(const Hello& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kHelloSize) {
    return 0;
  }
  put8(out, 0, m.fw_major);
  put8(out, 1, m.fw_minor);
  put8(out, 2, m.fw_patch);
  put8(out, 3, m.probe_count);
  put32(out, 4, m.boot_id);
  put32(out, 8, m.config_version);
  return kHelloSize;
}

std::size_t encode(const Telemetry& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kTelemetrySize) {
    return 0;
  }
  put32(out, 0, m.counter);
  put32(out, 4, m.uptime_s);
  put32(out, 8, m.epoch_s);
  put8(out, 12, m.probe_count);
  put8(out, 13, m.door);
  put8(out, 14, m.power);
  put8(out, 15, m.active_alarms);
  put16(out, 16, m.battery_mv);
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    puti16(out, 18 + 2 * i, m.temp_c[i]);
  }
  return kTelemetrySize;
}

std::size_t encode(const AlarmEvent& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kAlarmEventSize) {
    return 0;
  }
  put32(out, 0, m.boot_id);
  put32(out, 4, m.event_id);
  put32(out, 8, m.epoch_s);
  put32(out, 12, m.uptime_s);
  put8(out, 16, m.code);
  put8(out, 17, m.channel);
  put8(out, 18, m.kind);
  put8(out, 19, m.reserved);
  puti16(out, 20, m.value);
  puti16(out, 22, m.threshold);
  return kAlarmEventSize;
}

std::size_t encode(const AnomalyEvent& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kAnomalyEventSize) {
    return 0;
  }
  put32(out, 0, m.boot_id);
  put32(out, 4, m.event_id);
  put32(out, 8, m.epoch_s);
  put32(out, 12, m.uptime_s);
  put8(out, 16, m.channel);
  put8(out, 17, m.kind);
  put16(out, 18, m.score_x100);
  put16(out, 20, m.threshold_x100);
  put8(out, 22, m.top_band);
  put8(out, 23, m.reserved);
  return kAnomalyEventSize;
}

std::size_t encode(const Ack& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kAckSize) {
    return 0;
  }
  put32(out, 0, m.boot_id);
  put32(out, 4, m.event_id);
  return kAckSize;
}

std::size_t encode(const ConfigMessage& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kConfigSize) {
    return 0;
  }
  put32(out, 0, m.config_version);
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    const std::size_t o = 4 + kConfigProbeSize * i;
    const ConfigProbe& p = m.probe[i];
    put8(out, o, p.flags);
    puti16(out, o + 1, p.high_c);
    puti16(out, o + 3, p.low_c);
    put16(out, o + 5, p.hysteresis_c);
    put16(out, o + 7, p.raise_delay_s);
    put16(out, o + 9, p.clear_delay_s);
  }
  put16(out, 48, m.door_max_open_s);
  put16(out, 50, m.power_loss_delay_s);
  put16(out, 52, m.fault_delay_s);
  put16(out, 54, m.telemetry_interval_s);
  return kConfigSize;
}

std::size_t encode(const ConfigResult& m, std::uint8_t* out, std::size_t cap) noexcept {
  if (out == nullptr || cap < kConfigResultSize) {
    return 0;
  }
  put32(out, 0, m.config_version);
  put8(out, 4, m.result);
  put8(out, 5, m.reserved[0]);
  put8(out, 6, m.reserved[1]);
  put8(out, 7, m.reserved[2]);
  return kConfigResultSize;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, Hello& out) noexcept {
  if (p == nullptr || len != kHelloSize) {
    return DecodeStatus::bad_length;
  }
  out.fw_major = get8(p, 0);
  out.fw_minor = get8(p, 1);
  out.fw_patch = get8(p, 2);
  out.probe_count = get8(p, 3);
  out.boot_id = get32(p, 4);
  out.config_version = get32(p, 8);
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, Telemetry& out) noexcept {
  if (p == nullptr || len != kTelemetrySize) {
    return DecodeStatus::bad_length;
  }
  out.counter = get32(p, 0);
  out.uptime_s = get32(p, 4);
  out.epoch_s = get32(p, 8);
  out.probe_count = get8(p, 12);
  out.door = get8(p, 13);
  out.power = get8(p, 14);
  out.active_alarms = get8(p, 15);
  out.battery_mv = get16(p, 16);
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    out.temp_c[i] = geti16(p, 18 + 2 * i);
  }
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, AlarmEvent& out) noexcept {
  if (p == nullptr || len != kAlarmEventSize) {
    return DecodeStatus::bad_length;
  }
  out.boot_id = get32(p, 0);
  out.event_id = get32(p, 4);
  out.epoch_s = get32(p, 8);
  out.uptime_s = get32(p, 12);
  out.code = get8(p, 16);
  out.channel = get8(p, 17);
  out.kind = get8(p, 18);
  out.reserved = get8(p, 19);
  out.value = geti16(p, 20);
  out.threshold = geti16(p, 22);
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, AnomalyEvent& out) noexcept {
  if (p == nullptr || len != kAnomalyEventSize) {
    return DecodeStatus::bad_length;
  }
  out.boot_id = get32(p, 0);
  out.event_id = get32(p, 4);
  out.epoch_s = get32(p, 8);
  out.uptime_s = get32(p, 12);
  out.channel = get8(p, 16);
  out.kind = get8(p, 17);
  out.score_x100 = get16(p, 18);
  out.threshold_x100 = get16(p, 20);
  out.top_band = get8(p, 22);
  out.reserved = get8(p, 23);
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, Ack& out) noexcept {
  if (p == nullptr || len != kAckSize) {
    return DecodeStatus::bad_length;
  }
  out.boot_id = get32(p, 0);
  out.event_id = get32(p, 4);
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, ConfigMessage& out) noexcept {
  if (p == nullptr || len != kConfigSize) {
    return DecodeStatus::bad_length;
  }
  out.config_version = get32(p, 0);
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    const std::size_t o = 4 + kConfigProbeSize * i;
    ConfigProbe& q = out.probe[i];
    q.flags = get8(p, o);
    q.high_c = geti16(p, o + 1);
    q.low_c = geti16(p, o + 3);
    q.hysteresis_c = get16(p, o + 5);
    q.raise_delay_s = get16(p, o + 7);
    q.clear_delay_s = get16(p, o + 9);
  }
  out.door_max_open_s = get16(p, 48);
  out.power_loss_delay_s = get16(p, 50);
  out.fault_delay_s = get16(p, 52);
  out.telemetry_interval_s = get16(p, 54);
  return DecodeStatus::ok;
}

DecodeStatus decode(const std::uint8_t* p, std::size_t len, ConfigResult& out) noexcept {
  if (p == nullptr || len != kConfigResultSize) {
    return DecodeStatus::bad_length;
  }
  out.config_version = get32(p, 0);
  out.result = get8(p, 4);
  out.reserved[0] = get8(p, 5);
  out.reserved[1] = get8(p, 6);
  out.reserved[2] = get8(p, 7);
  return DecodeStatus::ok;
}

DecodeStatus check_payload_length(const Frame& frame) noexcept {
  std::size_t want = 0;
  switch (frame.type) {
    case kTypeHello:
      want = kHelloSize;
      break;
    case kTypeTelemetry:
      want = kTelemetrySize;
      break;
    case kTypeAlarmEvent:
      want = kAlarmEventSize;
      break;
    case kTypeAnomalyEvent:
      want = kAnomalyEventSize;
      break;
    case kTypeAck:
      want = kAckSize;
      break;
    case kTypeConfig:
      want = kConfigSize;
      break;
    case kTypeConfigResult:
      want = kConfigResultSize;
      break;
    default:
      return DecodeStatus::unknown_type;
  }
  return frame.len == want ? DecodeStatus::ok : DecodeStatus::bad_length;
}

}  // namespace sentinela
