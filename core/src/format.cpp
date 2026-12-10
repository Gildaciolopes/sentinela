#include "sentinela/format.hpp"

#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"

namespace sentinela {

namespace {

/// Tiny bounded text writer (no printf, no heap). Counts the full length even when truncated.
class Writer {
 public:
  Writer(char* out, std::size_t cap) noexcept : out_(out), cap_(cap) {}

  void str(const char* s) noexcept {
    while (*s != '\0') {
      put(*s++);
    }
  }

  void u(std::uint32_t v) noexcept {
    char tmp[10];
    std::size_t n = 0;
    do {
      tmp[n++] = static_cast<char>('0' + v % 10U);
      v /= 10U;
    } while (v != 0U);
    while (n > 0) {
      put(tmp[--n]);
    }
  }

  void hex(std::uint32_t v, unsigned digits) noexcept {
    for (unsigned i = digits; i > 0; --i) {
      const unsigned nibble = (v >> (4U * (i - 1U))) & 0xFU;
      put(static_cast<char>(nibble < 10U ? '0' + nibble : 'A' + (nibble - 10U)));
    }
  }

  /// Centi-degrees as "-12.34" followed by "C".
  void temp(std::int16_t centi) noexcept {
    std::int32_t v = centi;
    if (v < 0) {
      put('-');
      v = -v;
    }
    u(static_cast<std::uint32_t>(v / 100));
    put('.');
    const std::uint32_t frac = static_cast<std::uint32_t>(v % 100);
    put(static_cast<char>('0' + frac / 10U));
    put(static_cast<char>('0' + frac % 10U));
    put('C');
  }

  void i(std::int32_t v) noexcept {
    if (v < 0) {
      put('-');
      u(static_cast<std::uint32_t>(-v));
    } else {
      u(static_cast<std::uint32_t>(v));
    }
  }

  std::size_t finish() noexcept {
    if (cap_ > 0) {
      out_[len_ < cap_ ? len_ : cap_ - 1] = '\0';
    }
    return len_;
  }

 private:
  void put(char c) noexcept {
    if (cap_ > 0 && len_ + 1 < cap_) {
      out_[len_] = c;
    }
    ++len_;
  }

  char* out_;
  std::size_t cap_;
  std::size_t len_ = 0;
};

void head(Writer& w, const char* name, const Frame& f) noexcept {
  w.str(name);
  w.str(" seq=");
  w.u(f.seq);
}

const char* door_name(std::uint8_t d) noexcept {
  switch (d) {
    case kDoorClosed:
      return "closed";
    case kDoorOpen:
      return "open";
    case kDoorNone:
      return "none";
    default:
      return "?";
  }
}

void format_hello(Writer& w, const Frame& f) noexcept {
  Hello m;
  head(w, "HELLO", f);
  decode(f.payload, f.len, m);
  w.str(" fw=");
  w.u(m.fw_major);
  w.str(".");
  w.u(m.fw_minor);
  w.str(".");
  w.u(m.fw_patch);
  w.str(" probes=");
  w.u(m.probe_count);
  w.str(" boot=");
  w.hex(m.boot_id, 8);
  w.str(" config=");
  w.u(m.config_version);
}

void format_telemetry(Writer& w, const Frame& f) noexcept {
  Telemetry m;
  head(w, "TELEMETRY", f);
  decode(f.payload, f.len, m);
  w.str(" counter=");
  w.u(m.counter);
  w.str(" uptime=");
  w.u(m.uptime_s);
  w.str("s epoch=");
  w.u(m.epoch_s);
  w.str(" door=");
  w.str(door_name(m.door));
  w.str(" power=");
  w.str(m.power == kPowerMains ? "mains" : (m.power == kPowerBattery ? "battery" : "?"));
  w.str(" battery=");
  w.u(m.battery_mv);
  w.str("mV alarms=0x");
  w.hex(m.active_alarms, 2);
  w.str(" temps=");
  const std::size_t n = m.probe_count < kMaxProbes ? m.probe_count : kMaxProbes;
  for (std::size_t i = 0; i < n; ++i) {
    if (i > 0) {
      w.str(",");
    }
    if (m.temp_c[i] == kNoReading) {
      w.str("--");
    } else {
      w.temp(m.temp_c[i]);
    }
  }
}

void format_alarm(Writer& w, const Frame& f) noexcept {
  AlarmEvent m;
  head(w, "ALARM_EVENT", f);
  decode(f.payload, f.len, m);
  w.str(" boot=");
  w.hex(m.boot_id, 8);
  w.str(" id=");
  w.u(m.event_id);
  w.str(" ");
  w.str(alarm_code_name(m.code));
  w.str(" ch=");
  w.u(m.channel);
  w.str(m.kind == static_cast<std::uint8_t>(AlarmKind::raise)
            ? " raise"
            : (m.kind == static_cast<std::uint8_t>(AlarmKind::clear) ? " clear" : " ?"));
  const bool temperature = m.code == static_cast<std::uint8_t>(AlarmCode::temp_high) ||
                           m.code == static_cast<std::uint8_t>(AlarmCode::temp_low);
  if (temperature) {
    w.str(" value=");
    w.temp(m.value);
    w.str(" threshold=");
    w.temp(m.threshold);
  } else if (m.code == static_cast<std::uint8_t>(AlarmCode::door_open)) {
    w.str(" value=");
    w.i(m.value);
    w.str("min threshold=");
    w.i(m.threshold);
    w.str("min");
  }
}

/// Hundredths as "7.42".
void hundredths(Writer& w, std::uint16_t v) noexcept {
  w.u(v / 100U);
  w.str(".");
  w.u((v % 100U) / 10U);
  w.u(v % 10U);
}

void format_anomaly(Writer& w, const Frame& f) noexcept {
  AnomalyEvent m;
  head(w, "ANOMALY_EVENT", f);
  decode(f.payload, f.len, m);
  w.str(" boot=");
  w.hex(m.boot_id, 8);
  w.str(" id=");
  w.u(m.event_id);
  w.str(m.channel == 0 ? " sound" : (m.channel == 1 ? " vibration" : " ch?"));
  w.str(m.kind == static_cast<std::uint8_t>(AlarmKind::raise)
            ? " raise"
            : (m.kind == static_cast<std::uint8_t>(AlarmKind::clear) ? " clear" : " ?"));
  w.str(" score=");
  hundredths(w, m.score_x100);
  w.str(" threshold=");
  hundredths(w, m.threshold_x100);
  w.str(" band=");
  if (m.top_band == kNoBand) {
    w.str("--");
  } else {
    w.u(m.top_band);
  }
}

void format_ack(Writer& w, const Frame& f) noexcept {
  Ack m;
  head(w, "ACK", f);
  decode(f.payload, f.len, m);
  w.str(" boot=");
  w.hex(m.boot_id, 8);
  w.str(" id=");
  w.u(m.event_id);
}

void format_config(Writer& w, const Frame& f) noexcept {
  ConfigMessage m;
  head(w, "CONFIG", f);
  decode(f.payload, f.len, m);
  w.str(" version=");
  w.u(m.config_version);
  // Per probe: high/low/hysteresis/raise seconds/clear seconds ("--" when the low limit is off).
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    const ConfigProbe& p = m.probe[i];
    w.str(" p");
    w.u(static_cast<std::uint32_t>(i));
    w.str("=");
    w.temp(p.high_c);
    w.str("/");
    if ((p.flags & kConfigFlagLowEnabled) != 0) {
      w.temp(p.low_c);
    } else {
      w.str("--");
    }
    w.str("/");
    w.temp(static_cast<std::int16_t>(p.hysteresis_c));
    w.str("/");
    w.u(p.raise_delay_s);
    w.str("/");
    w.u(p.clear_delay_s);
  }
  w.str(" door=");
  w.u(m.door_max_open_s);
  w.str("s power=");
  w.u(m.power_loss_delay_s);
  w.str("s fault=");
  w.u(m.fault_delay_s);
  w.str("s telemetry=");
  w.u(m.telemetry_interval_s);
  w.str("s");
}

void format_config_result(Writer& w, const Frame& f) noexcept {
  ConfigResult m;
  head(w, "CONFIG_RESULT", f);
  decode(f.payload, f.len, m);
  w.str(" version=");
  w.u(m.config_version);
  w.str(" ");
  switch (m.result) {
    case static_cast<std::uint8_t>(ConfigResultCode::applied):
      w.str("applied");
      break;
    case static_cast<std::uint8_t>(ConfigResultCode::rejected):
      w.str("rejected");
      break;
    case static_cast<std::uint8_t>(ConfigResultCode::stale):
      w.str("stale");
      break;
    default:
      w.str("?");
      break;
  }
}

}  // namespace

std::size_t format_frame(const std::uint8_t* frame, std::size_t len, char* out,
                         std::size_t cap) noexcept {
  Frame f;
  if (decode_frame(frame, len, f) != FrameStatus::ok) {
    if (out != nullptr && cap > 0) {
      out[0] = '\0';
    }
    return 0;
  }
  Writer w(out, cap);
  const DecodeStatus status = check_payload_length(f);
  const char* name = nullptr;
  switch (f.type) {
    case kTypeHello:
      name = "HELLO";
      break;
    case kTypeTelemetry:
      name = "TELEMETRY";
      break;
    case kTypeAlarmEvent:
      name = "ALARM_EVENT";
      break;
    case kTypeAnomalyEvent:
      name = "ANOMALY_EVENT";
      break;
    case kTypeAck:
      name = "ACK";
      break;
    case kTypeConfig:
      name = "CONFIG";
      break;
    case kTypeConfigResult:
      name = "CONFIG_RESULT";
      break;
    default:
      break;
  }
  if (status == DecodeStatus::unknown_type) {
    w.str("UNKNOWN type=0x");
    w.hex(f.type, 2);
    w.str(" seq=");
    w.u(f.seq);
    w.str(" len=");
    w.u(f.len);
  } else if (status == DecodeStatus::bad_length) {
    head(w, name, f);
    w.str(" BAD_LENGTH len=");
    w.u(f.len);
  } else if (f.type == kTypeHello) {
    format_hello(w, f);
  } else if (f.type == kTypeTelemetry) {
    format_telemetry(w, f);
  } else if (f.type == kTypeAlarmEvent) {
    format_alarm(w, f);
  } else if (f.type == kTypeAnomalyEvent) {
    format_anomaly(w, f);
  } else if (f.type == kTypeConfig) {
    format_config(w, f);
  } else if (f.type == kTypeConfigResult) {
    format_config_result(w, f);
  } else {
    format_ack(w, f);
  }
  return w.finish();
}

}  // namespace sentinela
