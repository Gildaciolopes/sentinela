#include "sentinela/device.hpp"

#include "sentinela/time.hpp"
#include "sentinela/version.hpp"

namespace sentinela {

namespace {
bool config_valid(const DeviceConfig& cfg) noexcept {
  if (cfg.probe_count < 1 || cfg.probe_count > kMaxProbes || cfg.boot_id == 0 ||
      cfg.telemetry_interval_ms == 0 || cfg.fault_delay_ms == 0 || cfg.door.max_open_ms == 0 ||
      cfg.power.loss_delay_ms == 0) {
    return false;
  }
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    if (!is_valid(cfg.temp[i])) {
      return false;
    }
  }
  return true;
}

bool same_temperature_config(const TemperatureConfig& a, const TemperatureConfig& b) noexcept {
  return a.high == b.high && a.low_enabled == b.low_enabled && (!a.low_enabled || a.low == b.low) &&
         a.hysteresis == b.hysteresis && a.raise_delay_ms == b.raise_delay_ms &&
         a.clear_delay_ms == b.clear_delay_ms;
}
}  // namespace

Device::Device(const DeviceConfig& cfg, Transport& transport) noexcept
    : cfg_(cfg), transport_(transport), door_(cfg.door), power_(cfg.power) {
  if (!config_valid(cfg_)) {
    config_ok_ = false;
    if (cfg_.probe_count < 1 || cfg_.probe_count > kMaxProbes) {
      cfg_.probe_count = 1;
    }
    if (cfg_.boot_id == 0) {
      cfg_.boot_id = 1;
    }
    if (cfg_.telemetry_interval_ms == 0) {
      cfg_.telemetry_interval_ms = 60U * kMsPerSecond;
    }
    // A zero delay would raise on the first poll or skip the pending state: use the defaults.
    if (cfg_.fault_delay_ms == 0) {
      cfg_.fault_delay_ms = ProbeHealthConfig{}.fault_delay_ms;
    }
    if (cfg_.door.max_open_ms == 0) {
      cfg_.door = DoorConfig{};
    }
    if (cfg_.power.loss_delay_ms == 0) {
      cfg_.power = PowerConfig{};
    }
    for (auto& t : cfg_.temp) {
      if (!is_valid(t)) {
        t = TemperatureConfig{};  // keep cfg_ equal to what the machine actually runs
      }
    }
    door_ = DoorAlarm(cfg_.door);
    power_ = PowerAlarm(cfg_.power);
  }
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    // TemperatureAlarm falls back to its defaults for an invalid limit set.
    temp_[i] = TemperatureAlarm(static_cast<std::uint8_t>(i), cfg_.temp[i]);
    ProbeHealthConfig hc;
    hc.fault_delay_ms = cfg_.fault_delay_ms;
    health_[i] = ProbeHealth(static_cast<std::uint8_t>(i), hc);
  }
  for (std::size_t i = 0; i < kAnomalyChannels; ++i) {
    if (!anomaly_[i].init(cfg_.anomaly[i])) {
      config_ok_ = false;
      cfg_.anomaly[i] = i == 0 ? AnomalyConfig::sound() : AnomalyConfig::vibration();
      anomaly_[i].init(cfg_.anomaly[i]);
    }
  }
  sync_stats();
}

std::uint8_t Device::active_alarms() const noexcept {
  std::uint8_t mask = 0;
  for (std::size_t i = 0; i < active_channels_.size(); ++i) {
    if (active_channels_[i] != 0) {
      mask = static_cast<std::uint8_t>(mask | (1U << i));
    }
  }
  return mask;
}

void Device::note_epoch(std::uint32_t epoch_s, std::uint32_t now_ms) noexcept {
  if (epoch_s != 0) {
    epoch_base_s_ = epoch_s;
    epoch_base_ms_ = now_ms;
  }
}

std::uint32_t Device::epoch_at(std::uint32_t now_ms) const noexcept {
  if (epoch_base_s_ == 0) {
    return 0;
  }
  return epoch_base_s_ + elapsed_ms(now_ms, epoch_base_ms_) / kMsPerSecond;
}

bool Device::send_payload(std::uint8_t type, const std::uint8_t* payload, std::size_t len) noexcept {
  std::array<std::uint8_t, kMaxFrame> frame{};
  const std::size_t n = encode_frame(type, seq_, payload, len, frame.data(), frame.size());
  if (n == 0) {
    return false;
  }
  if (!transport_.write(frame.data(), n)) {
    ++stats_.write_failures;
    return false;
  }
  ++seq_;
  ++stats_.frames_sent;
  return true;
}

void Device::send_hello() noexcept {
  Hello h;
  h.fw_major = kFirmwareVersion.major;
  h.fw_minor = kFirmwareVersion.minor;
  h.fw_patch = kFirmwareVersion.patch;
  h.probe_count = cfg_.probe_count;
  h.boot_id = cfg_.boot_id;
  h.config_version = cfg_.config_version;
  std::array<std::uint8_t, kHelloSize> payload{};
  const std::size_t n = encode(h, payload.data(), payload.size());
  if (send_payload(kTypeHello, payload.data(), n)) {
    ++stats_.hello_sent;
  }
}

void Device::send_telemetry(std::uint32_t now_ms) noexcept {
  Telemetry t;
  t.counter = telemetry_counter_ + 1;
  t.uptime_s = now_ms / kMsPerSecond;
  t.epoch_s = epoch_at(now_ms);
  t.probe_count = cfg_.probe_count;
  t.door = cfg_.has_door ? last_.door : kDoorNone;
  t.power = last_.power;
  t.active_alarms = active_alarms();
  t.battery_mv = last_.battery_mv;
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    t.temp_c[i] = (i < cfg_.probe_count && is_valid_temperature(last_.temp_c[i])) ? last_.temp_c[i]
                                                                                   : kNoReading;
  }
  std::array<std::uint8_t, kTelemetrySize> payload{};
  const std::size_t n = encode(t, payload.data(), payload.size());
  if (send_payload(kTypeTelemetry, payload.data(), n)) {
    ++telemetry_counter_;
    ++stats_.telemetry_sent;
  }
}

void Device::emit(const MaybeTransition& transition, std::uint32_t now_ms) noexcept {
  if (!transition) {
    return;
  }
  const AlarmTransition& tr = *transition;
  AlarmEvent ev;
  ev.boot_id = cfg_.boot_id;
  ev.event_id = next_event_id_++;
  ev.epoch_s = epoch_at(now_ms);
  ev.uptime_s = now_ms / kMsPerSecond;
  ev.code = static_cast<std::uint8_t>(tr.code);
  ev.channel = tr.channel;
  ev.kind = static_cast<std::uint8_t>(tr.kind);
  ev.value = tr.value;
  ev.threshold = tr.threshold;
  const std::size_t code_index = static_cast<std::size_t>(ev.code) - 1U;
  const std::uint8_t bit = static_cast<std::uint8_t>(1U << (tr.channel & 3U));
  if (tr.kind == AlarmKind::raise) {
    active_channels_[code_index] = static_cast<std::uint8_t>(active_channels_[code_index] | bit);
  } else {
    active_channels_[code_index] = static_cast<std::uint8_t>(active_channels_[code_index] & ~bit);
  }
  outbox_.push(ev);
  ++stats_.events_raised;
}

namespace {
std::uint16_t x100(float v) noexcept {
  if (!(v > 0.0F)) {
    return 0;
  }
  const float scaled = v * 100.0F + 0.5F;
  return scaled >= 65535.0F ? static_cast<std::uint16_t>(65535U) : static_cast<std::uint16_t>(scaled);
}
}  // namespace

void Device::emit_anomaly(std::uint8_t channel, const AnomalyTransition& tr,
                          std::uint32_t now_ms) noexcept {
  AnomalyEvent ev;
  ev.boot_id = cfg_.boot_id;
  ev.event_id = next_event_id_++;
  ev.epoch_s = epoch_at(now_ms);
  ev.uptime_s = now_ms / kMsPerSecond;
  ev.channel = channel;
  ev.kind = static_cast<std::uint8_t>(tr.kind);
  ev.score_x100 = x100(tr.score);
  ev.threshold_x100 = x100(tr.threshold);
  ev.top_band = tr.top_band;
  outbox_.push(ev);
  ++stats_.events_raised;
  ++stats_.anomaly_events;
}

void Device::relearn_anomaly(std::uint8_t channel, std::uint32_t now_ms) noexcept {
  if (channel >= kAnomalyChannels || !cfg_.anomaly_enabled[channel]) {
    return;
  }
  if (const MaybeAnomaly t = anomaly_[channel].relearn()) {
    emit_anomaly(channel, *t, now_ms);
    flush(now_ms);
  }
  sync_stats();
}

template <class T>
void Device::feed_anomaly(std::uint8_t channel, const T* samples, std::size_t count,
                          std::uint32_t now_ms) noexcept {
  if (channel >= kAnomalyChannels || !cfg_.anomaly_enabled[channel] || samples == nullptr) {
    return;
  }
  anomaly_[channel].push(samples, count, [this, channel, now_ms](const AnomalyTransition& tr) noexcept {
    emit_anomaly(channel, tr, now_ms);
  });
  flush(now_ms);
  sync_stats();
}

void Device::on_samples(std::uint8_t channel, const std::int16_t* samples, std::size_t count,
                        std::uint32_t now_ms) noexcept {
  feed_anomaly(channel, samples, count, now_ms);
}

void Device::on_samples(std::uint8_t channel, const float* samples, std::size_t count,
                        std::uint32_t now_ms) noexcept {
  feed_anomaly(channel, samples, count, now_ms);
}

void Device::flush(std::uint32_t now_ms) noexcept {
  if (!connected_) {
    return;
  }
  outbox_.send_due(now_ms, [this](const Outbox::Entry& entry) noexcept {
    std::array<std::uint8_t, kAlarmEventSize> payload{};
    const std::size_t n = entry.is_anomaly ? encode(entry.anomaly, payload.data(), payload.size())
                                           : encode(entry.event, payload.data(), payload.size());
    static_assert(kAlarmEventSize == kAnomalyEventSize, "events share one payload buffer");
    if (!send_payload(entry.is_anomaly ? kTypeAnomalyEvent : kTypeAlarmEvent, payload.data(), n)) {
      return false;
    }
    ++stats_.event_sends;
    if (entry.ever_sent) {
      ++stats_.retransmissions;
    }
    return true;
  });
}

void Device::on_connect(std::uint32_t now_ms) noexcept {
  connected_ = true;
  send_hello();
  next_telemetry_ms_ = now_ms + cfg_.telemetry_interval_ms;
  outbox_.mark_all_due();
  flush(now_ms);
  sync_stats();
}

void Device::on_disconnect() noexcept { connected_ = false; }

void Device::on_readings(const Readings& r, std::uint32_t now_ms) noexcept {
  note_epoch(r.epoch_s, now_ms);
  last_ = r;
  for (std::uint8_t i = 0; i < cfg_.probe_count; ++i) {
    emit(health_[i].on_reading(is_valid_temperature(r.temp_c[i]), now_ms), now_ms);
    emit(temp_[i].on_reading(r.temp_c[i], now_ms), now_ms);
  }
  if (cfg_.has_door && r.door != kDoorNone) {
    emit(door_.on_input(r.door == kDoorOpen, now_ms), now_ms);
  }
  emit(power_.on_input(r.power == kPowerBattery, now_ms), now_ms);
  flush(now_ms);
  sync_stats();
}

void Device::poll(std::uint32_t now_ms) noexcept {
  for (std::uint8_t i = 0; i < cfg_.probe_count; ++i) {
    emit(health_[i].poll(now_ms), now_ms);
    emit(temp_[i].poll(now_ms), now_ms);
  }
  if (cfg_.has_door) {
    emit(door_.poll(now_ms), now_ms);
  }
  emit(power_.poll(now_ms), now_ms);
  if (connected_ && time_reached(now_ms, next_telemetry_ms_)) {
    send_telemetry(now_ms);
    next_telemetry_ms_ += cfg_.telemetry_interval_ms;
    if (time_reached(now_ms, next_telemetry_ms_)) {
      next_telemetry_ms_ = now_ms + cfg_.telemetry_interval_ms;
    }
  }
  flush(now_ms);
  sync_stats();
}

bool Device::set_temperature_config(std::uint8_t probe, const TemperatureConfig& cfg,
                                    std::uint32_t now_ms) noexcept {
  if (probe >= cfg_.probe_count) {
    return false;
  }
  const TemperatureAlarm::ConfigResult result = temp_[probe].set_config(cfg);
  if (!result.accepted) {
    return false;
  }
  cfg_.temp[probe] = cfg;
  emit(result.clear, now_ms);
  flush(now_ms);
  sync_stats();
  return true;
}

void Device::send_config_result(std::uint32_t version, ConfigResultCode result) noexcept {
  ConfigResult r;
  r.config_version = version;
  r.result = static_cast<std::uint8_t>(result);
  std::array<std::uint8_t, kConfigResultSize> payload{};
  const std::size_t n = encode(r, payload.data(), payload.size());
  send_payload(kTypeConfigResult, payload.data(), n);
}

void Device::on_config(const ConfigMessage& msg, std::uint32_t now_ms) noexcept {
  if (msg.config_version == 0) {
    ++stats_.configs_rejected;
    send_config_result(0, ConfigResultCode::rejected);
    return;
  }
  if (msg.config_version == cfg_.config_version) {
    // Already in force: answer again without touching the machines.
    send_config_result(msg.config_version, ConfigResultCode::applied);
    return;
  }
  if (msg.config_version < cfg_.config_version) {
    ++stats_.configs_stale;
    send_config_result(msg.config_version, ConfigResultCode::stale);
    return;
  }
  if (validate(msg, cfg_.probe_count) != ConfigError::none) {
    ++stats_.configs_rejected;
    send_config_result(msg.config_version, ConfigResultCode::rejected);
    return;
  }
  // Valid and newer: apply atomically (nothing below can fail).
  for (std::uint8_t i = 0; i < cfg_.probe_count; ++i) {
    const ConfigProbe& p = msg.probe[i];
    TemperatureConfig t;
    t.high = p.high_c;
    t.low = p.low_c;
    t.low_enabled = (p.flags & kConfigFlagLowEnabled) != 0;
    t.hysteresis = static_cast<std::int16_t>(p.hysteresis_c);
    t.raise_delay_ms = static_cast<std::uint32_t>(p.raise_delay_s) * kMsPerSecond;
    t.clear_delay_ms = static_cast<std::uint32_t>(p.clear_delay_s) * kMsPerSecond;
    if (!same_temperature_config(t, cfg_.temp[i])) {
      set_temperature_config(i, t, now_ms);
    }
  }
  const std::uint32_t fault_ms = static_cast<std::uint32_t>(msg.fault_delay_s) * kMsPerSecond;
  if (fault_ms != cfg_.fault_delay_ms) {
    cfg_.fault_delay_ms = fault_ms;
    ProbeHealthConfig hc;
    hc.fault_delay_ms = fault_ms;
    for (auto& h : health_) {
      h.set_config(hc, now_ms);
    }
  }
  const std::uint32_t door_ms = static_cast<std::uint32_t>(msg.door_max_open_s) * kMsPerSecond;
  if (door_ms != cfg_.door.max_open_ms) {
    cfg_.door.max_open_ms = door_ms;
    emit(door_.set_config(cfg_.door, now_ms), now_ms);
  }
  const std::uint32_t power_ms = static_cast<std::uint32_t>(msg.power_loss_delay_s) * kMsPerSecond;
  if (power_ms != cfg_.power.loss_delay_ms) {
    cfg_.power.loss_delay_ms = power_ms;
    emit(power_.set_config(cfg_.power), now_ms);
  }
  const std::uint32_t telemetry_ms =
      static_cast<std::uint32_t>(msg.telemetry_interval_s) * kMsPerSecond;
  if (telemetry_ms != cfg_.telemetry_interval_ms) {
    cfg_.telemetry_interval_ms = telemetry_ms;
    next_telemetry_ms_ = now_ms + telemetry_ms;
  }
  cfg_.config_version = msg.config_version;
  ++stats_.configs_applied;
  flush(now_ms);  // clear events go out before the result
  send_config_result(msg.config_version, ConfigResultCode::applied);
}

void Device::on_frame(const Frame& frame, std::uint32_t now_ms) noexcept {
  ++stats_.rx_frames;
  const DecodeStatus length = check_payload_length(frame);
  if (length == DecodeStatus::bad_length) {
    ++stats_.rx_bad_length;
    return;
  }
  if (length == DecodeStatus::unknown_type ||
      (frame.type != kTypeAck && frame.type != kTypeConfig)) {
    ++stats_.rx_ignored;
    return;
  }
  if (frame.type == kTypeConfig) {
    ConfigMessage msg;
    if (decode(frame.payload, frame.len, msg) != DecodeStatus::ok) {
      ++stats_.rx_bad_length;
      return;
    }
    on_config(msg, now_ms);
    return;
  }
  Ack ack;
  if (decode(frame.payload, frame.len, ack) != DecodeStatus::ok) {
    ++stats_.rx_bad_length;
    return;
  }
  if (ack.boot_id != cfg_.boot_id) {
    // An ACK for another boot can never match; count it like any other unknown ACK.
    ++other_boot_acks_;
  } else if (outbox_.ack(ack.boot_id, ack.event_id)) {
    ++stats_.acks_applied;
  }
}

void Device::on_bytes(const std::uint8_t* data, std::size_t len, std::uint32_t now_ms) noexcept {
  parser_.feed(data, len, [this, now_ms](const Frame& frame) noexcept { on_frame(frame, now_ms); });
  sync_stats();
}

void Device::sync_stats() noexcept {
  stats_.unknown_acks = outbox_.counters().unknown_acks + other_boot_acks_;
  stats_.outbox_overflows = outbox_.counters().overflows;
  stats_.outbox_anomaly_evictions = outbox_.counters().anomaly_evictions;
  stats_.outbox_anomaly_drops = outbox_.counters().anomaly_drops;
  stats_.outbox_depth = static_cast<std::uint32_t>(outbox_.size());
  const ParserCounters& pc = parser_.counters();
  stats_.rx_discarded_bytes = pc.discarded_bytes;
  stats_.rx_bad_version = pc.bad_version;
  stats_.rx_oversized = pc.oversized;
  stats_.rx_bad_crc = pc.bad_crc;
}

}  // namespace sentinela
