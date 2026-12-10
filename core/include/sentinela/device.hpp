#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

#include "sentinela/alarm.hpp"
#include "sentinela/door_alarm.hpp"
#include "sentinela/messages.hpp"
#include "sentinela/outbox.hpp"
#include "sentinela/parser.hpp"
#include "sentinela/power_alarm.hpp"
#include "sentinela/probe_health.hpp"
#include "sentinela/temperature_alarm.hpp"
#include "sentinela/transport.hpp"

namespace sentinela {

/// One sensor reading set. Invalid temperatures are kNoReading (or any value outside
/// -55.00..+125.00 C). `door` is kDoorClosed/kDoorOpen/kDoorNone, `power` kPowerMains/
/// kPowerBattery. `epoch_s` is Unix seconds, 0 when the clock is not synced.
struct Readings {
  std::int16_t temp_c[kMaxProbes] = {kNoReading, kNoReading, kNoReading, kNoReading};
  std::uint8_t door = kDoorNone;
  std::uint8_t power = kPowerMains;
  std::uint16_t battery_mv = 0;
  std::uint32_t epoch_s = 0;
};

struct DeviceConfig {
  std::uint8_t probe_count = 1;  // 1..4
  bool has_door = false;
  TemperatureConfig temp[kMaxProbes];
  std::uint32_t fault_delay_ms = 2U * kMsPerMinute;
  DoorConfig door;
  PowerConfig power;
  std::uint32_t telemetry_interval_ms = 60U * kMsPerSecond;
  std::uint32_t boot_id = 1;  // random per boot on a real device, never 0
  std::uint32_t config_version = 0;
};

struct DeviceStats {
  std::uint32_t frames_sent = 0;
  std::uint32_t hello_sent = 0;
  std::uint32_t telemetry_sent = 0;
  std::uint32_t event_sends = 0;       // ALARM_EVENT frames written, retransmissions included
  std::uint32_t retransmissions = 0;   // event sends of an event already sent before
  std::uint32_t write_failures = 0;    // Transport::write returned false
  std::uint32_t events_raised = 0;     // events created (one per alarm transition)
  std::uint32_t acks_applied = 0;      // ACKs that removed a queued event
  std::uint32_t unknown_acks = 0;      // ACKs for events not queued
  std::uint32_t outbox_overflows = 0;
  std::uint32_t outbox_depth = 0;
  std::uint32_t rx_frames = 0;         // valid inbound frames
  std::uint32_t rx_ignored = 0;        // valid frames of an unknown or unexpected type
  std::uint32_t rx_bad_length = 0;     // known TYPE with the wrong LEN
  std::uint32_t rx_discarded_bytes = 0;
  std::uint32_t rx_bad_version = 0;
  std::uint32_t rx_oversized = 0;
  std::uint32_t rx_bad_crc = 0;
  std::uint32_t configs_applied = 0;   // CONFIGs applied (a repeat of the version in force is not counted)
  std::uint32_t configs_rejected = 0;  // CONFIGs refused as invalid
  std::uint32_t configs_stale = 0;     // CONFIGs older than the version in force
};

/// The device role: alarm machines, telemetry timer and the reliable alarm outbox. No I/O, no
/// threads, no heap; time and transport are injected. Alarms are decided here whether or not the
/// link is up; the outbox keeps events until the server acknowledges them.
class Device {
 public:
  Device(const DeviceConfig& cfg, Transport& transport) noexcept;

  /// Link is up: HELLO, then every queued event immediately, in order.
  void on_connect(std::uint32_t now_ms) noexcept;
  /// Link is down: nothing is sent until on_connect(); alarms keep running.
  void on_disconnect() noexcept;
  void on_readings(const Readings& readings, std::uint32_t now_ms) noexcept;
  /// Timers, telemetry and event retries.
  void poll(std::uint32_t now_ms) noexcept;
  /// Inbound bytes from the server (ACK and CONFIG frames).
  void on_bytes(const std::uint8_t* data, std::size_t len, std::uint32_t now_ms) noexcept;

  /// Replaces a probe's limits. An invalid config is rejected (false). A raised alarm of that
  /// probe is cleared first (event emitted) and the machine restarts from NORMAL.
  bool set_temperature_config(std::uint8_t probe, const TemperatureConfig& cfg,
                              std::uint32_t now_ms) noexcept;

  const DeviceStats& stats() const noexcept { return stats_; }
  const Outbox& outbox() const noexcept { return outbox_; }
  bool connected() const noexcept { return connected_; }
  /// False when the config handed to the constructor was invalid and defaults were used.
  bool config_ok() const noexcept { return config_ok_; }
  std::uint8_t active_alarms() const noexcept;
  std::uint32_t boot_id() const noexcept { return cfg_.boot_id; }
  /// Version of the configuration in force (0 = the one handed to the constructor).
  std::uint32_t config_version() const noexcept { return cfg_.config_version; }

 private:
  void emit(const MaybeTransition& transition, std::uint32_t now_ms) noexcept;
  void flush(std::uint32_t now_ms) noexcept;
  void send_hello() noexcept;
  void send_telemetry(std::uint32_t now_ms) noexcept;
  bool send_payload(std::uint8_t type, const std::uint8_t* payload, std::size_t len) noexcept;
  std::uint32_t epoch_at(std::uint32_t now_ms) const noexcept;
  void note_epoch(std::uint32_t epoch_s, std::uint32_t now_ms) noexcept;
  void on_frame(const Frame& frame, std::uint32_t now_ms) noexcept;
  void on_config(const ConfigMessage& msg, std::uint32_t now_ms) noexcept;
  void send_config_result(std::uint32_t version, ConfigResultCode result) noexcept;
  void sync_stats() noexcept;

  DeviceConfig cfg_;
  Transport& transport_;
  bool config_ok_ = true;
  std::array<TemperatureAlarm, kMaxProbes> temp_;
  std::array<ProbeHealth, kMaxProbes> health_;
  DoorAlarm door_;
  PowerAlarm power_;
  Outbox outbox_;
  Parser parser_;
  DeviceStats stats_;

  bool connected_ = false;
  std::uint8_t seq_ = 0;
  std::uint32_t next_event_id_ = 1;
  std::uint32_t telemetry_counter_ = 0;
  std::uint32_t next_telemetry_ms_ = 0;
  Readings last_;
  std::uint32_t epoch_base_s_ = 0;
  std::uint32_t epoch_base_ms_ = 0;
  std::uint32_t other_boot_acks_ = 0;
  std::array<std::uint8_t, kAlarmCodeCount> active_channels_{};  // bit per channel, per code
};

}  // namespace sentinela
