#include "sentinela/c_api.h"

#include <optional>

#include "sentinela/crc16.hpp"
#include "sentinela/device.hpp"
#include "sentinela/format.hpp"
#include "sentinela/version.hpp"

#ifndef SENTINELA_MAX_DEVICES
#define SENTINELA_MAX_DEVICES 4
#endif

static_assert(sentinela::kFirmwareVersion.major == 0 && sentinela::kFirmwareVersion.minor == 1 &&
                  sentinela::kFirmwareVersion.patch == 0,
              "sentinela_version() returns \"0.1.0\": keep it in sync with version.hpp");

namespace {

class CTransport final : public sentinela::Transport {
 public:
  CTransport(sentinela_write_fn fn, void* ctx) noexcept : fn_(fn), ctx_(ctx) {}
  bool write(const std::uint8_t* frame, std::size_t len) noexcept override {
    return fn_(ctx_, frame, len) != 0;
  }

 private:
  sentinela_write_fn fn_;
  void* ctx_;
};

struct Holder {
  Holder(const sentinela::DeviceConfig& cfg, sentinela_write_fn fn, void* ctx) noexcept
      : transport(fn, ctx), device(cfg, transport) {}
  CTransport transport;
  sentinela::Device device;
};

}  // namespace

struct sentinela_device {
  std::optional<Holder> holder;
};

namespace {

sentinela_device g_pool[SENTINELA_MAX_DEVICES];

sentinela::TemperatureConfig to_cpp(const sentinela_temp_config& c) noexcept {
  sentinela::TemperatureConfig t;
  t.high = c.high_c100;
  t.low = c.low_c100;
  t.low_enabled = c.low_enabled != 0;
  t.hysteresis = c.hysteresis_c100;
  t.raise_delay_ms = c.raise_delay_ms;
  t.clear_delay_ms = c.clear_delay_ms;
  return t;
}

sentinela::DeviceConfig to_cpp(const sentinela_config& c) noexcept {
  sentinela::DeviceConfig d;
  d.probe_count = c.probe_count;
  d.has_door = c.has_door != 0;
  for (std::size_t i = 0; i < sentinela::kMaxProbes; ++i) {
    d.temp[i] = to_cpp(c.temp[i]);
  }
  d.fault_delay_ms = c.fault_delay_ms;
  d.door.max_open_ms = c.door_max_open_ms;
  d.power.loss_delay_ms = c.power_loss_delay_ms;
  d.telemetry_interval_ms = c.telemetry_interval_ms;
  d.boot_id = c.boot_id;
  d.config_version = c.config_version;
  return d;
}

}  // namespace

extern "C" {

const char* sentinela_version(void) { return "0.1.0"; }

uint16_t sentinela_crc16(const uint8_t* data, size_t len) {
  return sentinela::crc16(data, data == nullptr ? 0 : len);
}

size_t sentinela_format_frame(const uint8_t* frame, size_t len, char* out, size_t cap) {
  if (frame == nullptr) {
    if (out != nullptr && cap > 0) {
      out[0] = '\0';
    }
    return 0;
  }
  return sentinela::format_frame(frame, len, out, out == nullptr ? 0 : cap);
}

void sentinela_config_defaults(sentinela_config* cfg) {
  if (cfg == nullptr) {
    return;
  }
  const sentinela::DeviceConfig d;
  cfg->probe_count = d.probe_count;
  cfg->has_door = d.has_door ? 1 : 0;
  for (std::size_t i = 0; i < sentinela::kMaxProbes; ++i) {
    cfg->temp[i].high_c100 = d.temp[i].high;
    cfg->temp[i].low_c100 = d.temp[i].low;
    cfg->temp[i].low_enabled = d.temp[i].low_enabled ? 1 : 0;
    cfg->temp[i].hysteresis_c100 = d.temp[i].hysteresis;
    cfg->temp[i].raise_delay_ms = d.temp[i].raise_delay_ms;
    cfg->temp[i].clear_delay_ms = d.temp[i].clear_delay_ms;
  }
  cfg->fault_delay_ms = d.fault_delay_ms;
  cfg->door_max_open_ms = d.door.max_open_ms;
  cfg->power_loss_delay_ms = d.power.loss_delay_ms;
  cfg->telemetry_interval_ms = d.telemetry_interval_ms;
  cfg->boot_id = d.boot_id;
  cfg->config_version = d.config_version;
}

void sentinela_readings_defaults(sentinela_readings* r) {
  if (r == nullptr) {
    return;
  }
  for (std::size_t i = 0; i < SENTINELA_MAX_PROBES; ++i) {
    r->temp_c[i] = SENTINELA_NO_READING;
  }
  r->door = SENTINELA_DOOR_NONE;
  r->power = SENTINELA_POWER_MAINS;
  r->battery_mv = 0;
  r->epoch_s = 0;
}

sentinela_device* sentinela_device_create(const sentinela_config* cfg, sentinela_write_fn write,
                                          void* ctx) {
  if (write == nullptr) {
    return nullptr;
  }
  sentinela_config defaults;
  if (cfg == nullptr) {
    sentinela_config_defaults(&defaults);
    cfg = &defaults;
  }
  const sentinela::DeviceConfig dc = to_cpp(*cfg);
  if (dc.probe_count < 1 || dc.probe_count > sentinela::kMaxProbes || dc.boot_id == 0 ||
      dc.telemetry_interval_ms == 0) {
    return nullptr;
  }
  for (std::size_t i = 0; i < sentinela::kMaxProbes; ++i) {
    if (!sentinela::is_valid(dc.temp[i])) {
      return nullptr;
    }
  }
  for (sentinela_device& slot : g_pool) {
    if (!slot.holder.has_value()) {
      slot.holder.emplace(dc, write, ctx);
      return &slot;
    }
  }
  return nullptr;
}

void sentinela_device_destroy(sentinela_device* dev) {
  if (dev != nullptr) {
    dev->holder.reset();
  }
}

#define SENTINELA_REQUIRE_DEVICE(dev) \
  if ((dev) == nullptr || !(dev)->holder.has_value()) return SENTINELA_ERR_NULL

sentinela_status sentinela_device_on_connect(sentinela_device* dev, uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  dev->holder->device.on_connect(now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_on_disconnect(sentinela_device* dev) {
  SENTINELA_REQUIRE_DEVICE(dev);
  dev->holder->device.on_disconnect();
  return SENTINELA_OK;
}

sentinela_status sentinela_device_on_readings(sentinela_device* dev, const sentinela_readings* r,
                                              uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  if (r == nullptr) {
    return SENTINELA_ERR_NULL;
  }
  sentinela::Readings cpp;
  for (std::size_t i = 0; i < sentinela::kMaxProbes; ++i) {
    cpp.temp_c[i] = r->temp_c[i];
  }
  cpp.door = r->door;
  cpp.power = r->power;
  cpp.battery_mv = r->battery_mv;
  cpp.epoch_s = r->epoch_s;
  dev->holder->device.on_readings(cpp, now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_on_samples(sentinela_device* dev, uint8_t channel,
                                             const int16_t* samples, size_t count,
                                             uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  if (samples == nullptr && count > 0) {
    return SENTINELA_ERR_NULL;
  }
  if (channel >= sentinela::kAnomalyChannels) {
    return SENTINELA_ERR_INVALID;
  }
  dev->holder->device.on_samples(channel, samples, count, now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_on_samples_f32(sentinela_device* dev, uint8_t channel,
                                                 const float* samples, size_t count,
                                                 uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  if (samples == nullptr && count > 0) {
    return SENTINELA_ERR_NULL;
  }
  if (channel >= sentinela::kAnomalyChannels) {
    return SENTINELA_ERR_INVALID;
  }
  dev->holder->device.on_samples(channel, samples, count, now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_relearn_anomaly(sentinela_device* dev, uint8_t channel,
                                                  uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  if (channel >= sentinela::kAnomalyChannels) {
    return SENTINELA_ERR_INVALID;
  }
  dev->holder->device.relearn_anomaly(channel, now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_poll(sentinela_device* dev, uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  dev->holder->device.poll(now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_on_bytes(sentinela_device* dev, const uint8_t* data, size_t len,
                                           uint32_t now_ms) {
  SENTINELA_REQUIRE_DEVICE(dev);
  if (data == nullptr && len > 0) {
    return SENTINELA_ERR_NULL;
  }
  dev->holder->device.on_bytes(data, len, now_ms);
  return SENTINELA_OK;
}

sentinela_status sentinela_device_get_stats(const sentinela_device* dev, sentinela_stats* out) {
  if (dev == nullptr || !dev->holder.has_value() || out == nullptr) {
    return SENTINELA_ERR_NULL;
  }
  const sentinela::DeviceStats& s = dev->holder->device.stats();
  out->frames_sent = s.frames_sent;
  out->hello_sent = s.hello_sent;
  out->telemetry_sent = s.telemetry_sent;
  out->event_sends = s.event_sends;
  out->retransmissions = s.retransmissions;
  out->write_failures = s.write_failures;
  out->events_raised = s.events_raised;
  out->acks_applied = s.acks_applied;
  out->unknown_acks = s.unknown_acks;
  out->outbox_overflows = s.outbox_overflows;
  out->outbox_depth = s.outbox_depth;
  out->outbox_anomaly_evictions = s.outbox_anomaly_evictions;
  out->outbox_anomaly_drops = s.outbox_anomaly_drops;
  out->rx_frames = s.rx_frames;
  out->rx_ignored = s.rx_ignored;
  out->rx_bad_length = s.rx_bad_length;
  out->rx_discarded_bytes = s.rx_discarded_bytes;
  out->rx_bad_version = s.rx_bad_version;
  out->rx_oversized = s.rx_oversized;
  out->rx_bad_crc = s.rx_bad_crc;
  out->configs_applied = s.configs_applied;
  out->configs_rejected = s.configs_rejected;
  out->configs_stale = s.configs_stale;
  return SENTINELA_OK;
}

uint32_t sentinela_device_config_version(const sentinela_device* dev) {
  if (dev == nullptr || !dev->holder.has_value()) {
    return 0;
  }
  return dev->holder->device.config_version();
}

}  // extern "C"
