// Remote configuration: CONFIG / CONFIG_RESULT messages, validation rules and the device applying
// them (docs/protocol.md "CONFIG", docs/state-machines.md "a configuration change resets").
#include <gtest/gtest.h>

#include <array>
#include <vector>

#include "sentinela/device.hpp"
#include "support/fake_clock.hpp"

using namespace sentinela;
using testsupport::CaptureTransport;

namespace {

constexpr std::uint32_t kBoot = 0x1A2B3C4D;

// A device whose configuration is exactly representable in whole seconds, so base_msg() equals it.
DeviceConfig device_config() {
  DeviceConfig c;
  c.probe_count = 2;
  c.has_door = true;
  for (auto& t : c.temp) {
    t.high = 800;
    t.hysteresis = 100;
    t.raise_delay_ms = 1000;
    t.clear_delay_ms = 1000;
  }
  c.fault_delay_ms = 120000;
  c.door.max_open_ms = 60000;
  c.power.loss_delay_ms = 2000;
  c.telemetry_interval_ms = 10000;
  c.boot_id = kBoot;
  return c;
}

ConfigMessage base_msg(std::uint32_t version) {
  ConfigMessage m;
  m.config_version = version;
  for (auto& p : m.probe) {
    p.flags = 0;
    p.high_c = 800;
    p.low_c = 0;
    p.hysteresis_c = 100;
    p.raise_delay_s = 1;
    p.clear_delay_s = 1;
  }
  m.door_max_open_s = 60;
  m.power_loss_delay_s = 2;
  m.fault_delay_s = 120;
  m.telemetry_interval_s = 10;
  return m;
}

std::vector<std::uint8_t> frame_of(const ConfigMessage& m, std::uint8_t seq = 0) {
  std::array<std::uint8_t, kConfigSize> payload{};
  const std::size_t n = encode(m, payload.data(), payload.size());
  std::vector<std::uint8_t> out(kMaxFrame);
  out.resize(encode_frame(kTypeConfig, seq, payload.data(), n, out.data(), out.size()));
  return out;
}

void send(Device& d, const ConfigMessage& m, std::uint32_t now_ms) {
  const auto f = frame_of(m);
  d.on_bytes(f.data(), f.size(), now_ms);
}

ConfigResult result_at(const CaptureTransport& tp, std::size_t i) {
  const Frame f = tp.decode(i);
  EXPECT_EQ(f.type, kTypeConfigResult);
  ConfigResult r;
  EXPECT_EQ(decode(f.payload, f.len, r), DecodeStatus::ok);
  return r;
}

ConfigResult last_result(const CaptureTransport& tp) {
  return result_at(tp, tp.last_of(kTypeConfigResult));
}

Readings readings(std::int16_t t0, std::int16_t t1 = 450) {
  Readings r;
  r.temp_c[0] = t0;
  r.temp_c[1] = t1;
  r.door = kDoorClosed;
  r.power = kPowerMains;
  r.battery_mv = 4100;
  return r;
}

// Raises TEMP_HIGH on probe 0 (900 > 800 held 1 s). Returns with the alarm raised at t=1000.
void raise_high(Device& d) {
  d.on_readings(readings(900), 0);
  d.poll(1000);
  ASSERT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::temp_high) - 1U));
}

}  // namespace

// ---- messages ----

TEST(ConfigMessages, RoundTripAndStrictLengths) {
  ConfigMessage m = base_msg(0xDEADBEEF);
  m.probe[1] = {1, -1500, -2500, 200, 900, 120};
  m.door_max_open_s = 7200;
  m.telemetry_interval_s = 3600;
  std::array<std::uint8_t, kConfigSize + 4> buf{};
  EXPECT_EQ(encode(m, buf.data(), kConfigSize - 1), 0U);
  EXPECT_EQ(encode(m, nullptr, buf.size()), 0U);
  ASSERT_EQ(encode(m, buf.data(), buf.size()), kConfigSize);
  ConfigMessage back;
  EXPECT_EQ(decode(buf.data(), kConfigSize, back), DecodeStatus::ok);
  EXPECT_EQ(back.config_version, 0xDEADBEEF);
  EXPECT_EQ(back.probe[1].low_c, -2500);
  EXPECT_EQ(back.probe[1].flags, 1);
  EXPECT_EQ(back.door_max_open_s, 7200);
  EXPECT_EQ(back.telemetry_interval_s, 3600);
  EXPECT_EQ(decode(buf.data(), kConfigSize - 1, back), DecodeStatus::bad_length);
  EXPECT_EQ(decode(buf.data(), kConfigSize + 1, back), DecodeStatus::bad_length);
  EXPECT_EQ(decode(nullptr, kConfigSize, back), DecodeStatus::bad_length);
}

TEST(ConfigMessages, ResultRoundTripAndStrictLengths) {
  ConfigResult r;
  r.config_version = 0x01020304;
  r.result = static_cast<std::uint8_t>(ConfigResultCode::stale);
  std::array<std::uint8_t, kConfigResultSize> buf{};
  EXPECT_EQ(encode(r, buf.data(), buf.size() - 1), 0U);
  ASSERT_EQ(encode(r, buf.data(), buf.size()), kConfigResultSize);
  EXPECT_EQ(buf[0], 0x04);
  EXPECT_EQ(buf[3], 0x01);
  EXPECT_EQ(buf[4], 2);
  EXPECT_EQ(buf[5] | buf[6] | buf[7], 0);
  ConfigResult back;
  EXPECT_EQ(decode(buf.data(), buf.size(), back), DecodeStatus::ok);
  EXPECT_EQ(back.config_version, 0x01020304U);
  EXPECT_EQ(back.result, 2);
  EXPECT_EQ(decode(buf.data(), buf.size() + 1, back), DecodeStatus::bad_length);
  EXPECT_EQ(decode(buf.data(), buf.size() - 1, back), DecodeStatus::bad_length);
}

TEST(ConfigMessages, CheckPayloadLengthKnowsBothTypes) {
  Frame f;
  f.type = kTypeConfig;
  f.len = kConfigSize;
  EXPECT_EQ(check_payload_length(f), DecodeStatus::ok);
  f.len = kConfigSize - 1;
  EXPECT_EQ(check_payload_length(f), DecodeStatus::bad_length);
  f.type = kTypeConfigResult;
  f.len = kConfigResultSize;
  EXPECT_EQ(check_payload_length(f), DecodeStatus::ok);
  f.len = 9;
  EXPECT_EQ(check_payload_length(f), DecodeStatus::bad_length);
}

TEST(ConfigValidate, BaseIsValid) { EXPECT_EQ(validate(base_msg(1)), ConfigError::none); }

TEST(ConfigValidate, EveryRuleAtItsBoundaries) {
  auto with = [](auto mutate) {
    ConfigMessage m = base_msg(1);
    mutate(m);
    return validate(m);
  };
  EXPECT_EQ(with([](ConfigMessage& m) { m.config_version = 0; }), ConfigError::bad_version);
  EXPECT_EQ(with([](ConfigMessage& m) { m.config_version = 1; }), ConfigError::none);

  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].flags = 0x02; }), ConfigError::bad_flags);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[3].flags = 0x81; }), ConfigError::bad_flags);

  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].high_c = -5500; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].high_c = 12500; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].high_c = -5501; }), ConfigError::high_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].high_c = 12501; }), ConfigError::high_range);

  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].hysteresis_c = 0; }),
            ConfigError::hysteresis_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].hysteresis_c = 1; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].hysteresis_c = 2000; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].hysteresis_c = 2001; }),
            ConfigError::hysteresis_range);

  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].raise_delay_s = 0; }),
            ConfigError::raise_delay_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].raise_delay_s = 43200; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].raise_delay_s = 43201; }),
            ConfigError::raise_delay_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].clear_delay_s = 0; }),
            ConfigError::clear_delay_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].clear_delay_s = 43200; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[1].clear_delay_s = 43201; }),
            ConfigError::clear_delay_range);

  // low < high - 2 * hysteresis (800 - 200 = 600): 599 passes, 600 fails.
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].flags = 1; m.probe[0].low_c = 599; }),
            ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].flags = 1; m.probe[0].low_c = 600; }),
            ConfigError::low_inconsistent);
  // A disabled low limit is ignored whatever it holds.
  EXPECT_EQ(with([](ConfigMessage& m) { m.probe[0].flags = 0; m.probe[0].low_c = 700; }),
            ConfigError::none);

  EXPECT_EQ(with([](ConfigMessage& m) { m.door_max_open_s = 0; }), ConfigError::door_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.door_max_open_s = 1; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.door_max_open_s = 7200; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.door_max_open_s = 7201; }), ConfigError::door_range);

  EXPECT_EQ(with([](ConfigMessage& m) { m.power_loss_delay_s = 0; }), ConfigError::power_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.power_loss_delay_s = 3600; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.power_loss_delay_s = 3601; }), ConfigError::power_range);

  EXPECT_EQ(with([](ConfigMessage& m) { m.fault_delay_s = 9; }), ConfigError::fault_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.fault_delay_s = 10; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.fault_delay_s = 3600; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.fault_delay_s = 3601; }), ConfigError::fault_range);

  EXPECT_EQ(with([](ConfigMessage& m) { m.telemetry_interval_s = 4; }),
            ConfigError::telemetry_range);
  EXPECT_EQ(with([](ConfigMessage& m) { m.telemetry_interval_s = 5; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.telemetry_interval_s = 3600; }), ConfigError::none);
  EXPECT_EQ(with([](ConfigMessage& m) { m.telemetry_interval_s = 3601; }),
            ConfigError::telemetry_range);
}

TEST(ConfigValidate, ReportsTheFirstViolatedRuleAndOnlyChecksActiveProbes) {
  ConfigMessage m = base_msg(1);
  m.probe[0].high_c = 20000;       // high_range
  m.probe[0].hysteresis_c = 0;     // would be hysteresis_range
  m.telemetry_interval_s = 1;      // would be telemetry_range
  EXPECT_EQ(validate(m), ConfigError::high_range);
  m = base_msg(1);
  m.door_max_open_s = 0;
  m.telemetry_interval_s = 1;
  EXPECT_EQ(validate(m), ConfigError::door_range);
  // Probes beyond probe_count are ignored.
  m = base_msg(1);
  m.probe[2].high_c = 20000;
  m.probe[3].flags = 0xFF;
  EXPECT_EQ(validate(m, 2), ConfigError::none);
  EXPECT_EQ(validate(m, 3), ConfigError::high_range);
  EXPECT_EQ(validate(m, 4), ConfigError::high_range);
  EXPECT_STREQ(config_error_name(ConfigError::high_range), "high_range");
  EXPECT_STREQ(config_error_name(ConfigError::none), "none");
}

// ---- device ----

TEST(ConfigDevice, AppliedAnswersWithTheVersionAndCountsIt) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  EXPECT_EQ(d.config_version(), 0U);
  ConfigMessage m = base_msg(5);
  m.probe[0].high_c = 600;
  send(d, m, 100);
  EXPECT_EQ(d.config_version(), 5U);
  ASSERT_EQ(tp.count(kTypeConfigResult), 1U);
  const ConfigResult r = last_result(tp);
  EXPECT_EQ(r.config_version, 5U);
  EXPECT_EQ(r.result, static_cast<std::uint8_t>(ConfigResultCode::applied));
  EXPECT_EQ(r.reserved[0] | r.reserved[1] | r.reserved[2], 0);
  EXPECT_EQ(d.stats().configs_applied, 1U);
  EXPECT_EQ(d.stats().configs_rejected, 0U);
  EXPECT_EQ(d.stats().configs_stale, 0U);
  EXPECT_EQ(d.stats().rx_frames, 1U);
}

TEST(ConfigDevice, LoweredLimitClearsFirstThenNewLimitDecides) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  raise_high(d);  // TEMP_HIGH raised at 1000 (limit 800, reading 900)
  const std::size_t before = tp.frames.size();

  // Raise the limit to 1000: the alarm raised under 800 clears first, then the result.
  ConfigMessage m = base_msg(1);
  m.probe[0].high_c = 1000;
  send(d, m, 2000);
  ASSERT_EQ(tp.frames.size(), before + 2);
  EXPECT_EQ(tp.type(before), kTypeAlarmEvent);
  const AlarmEvent clear = tp.event(before);
  EXPECT_EQ(clear.code, static_cast<std::uint8_t>(AlarmCode::temp_high));
  EXPECT_EQ(clear.kind, static_cast<std::uint8_t>(AlarmKind::clear));
  EXPECT_EQ(clear.channel, 0);
  EXPECT_EQ(clear.value, 900);
  EXPECT_EQ(clear.threshold, 800);  // the limit the alarm was raised under
  EXPECT_EQ(tp.type(before + 1), kTypeConfigResult);
  EXPECT_EQ(d.active_alarms(), 0);

  // 900 is above the old limit but below the new one: no alarm now.
  d.on_readings(readings(900), 2100);
  d.poll(10000);
  EXPECT_EQ(d.active_alarms(), 0);
  EXPECT_EQ(d.stats().events_raised, 2U);  // the raise and the clear only

  // Above the new limit it raises after the new delay, reporting the new threshold.
  d.on_readings(readings(1100), 10100);
  d.poll(11100);
  EXPECT_EQ(d.active_alarms(), 1);
  const AlarmEvent again = tp.event(tp.last_of(kTypeAlarmEvent));
  EXPECT_EQ(again.kind, static_cast<std::uint8_t>(AlarmKind::raise));
  EXPECT_EQ(again.threshold, 1000);
}

TEST(ConfigDevice, LoweringTheLimitMakesAnOldlyNormalReadingAlarm) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  d.on_readings(readings(750), 0);
  d.poll(5000);
  EXPECT_EQ(d.active_alarms(), 0);
  ConfigMessage m = base_msg(1);
  m.probe[0].high_c = 700;
  m.probe[0].raise_delay_s = 3;
  send(d, m, 5100);
  d.on_readings(readings(750), 5200);
  d.poll(8100);
  EXPECT_EQ(d.active_alarms(), 0);  // 3 s not yet elapsed
  d.poll(8200);
  EXPECT_EQ(d.active_alarms(), 1);
  EXPECT_EQ(tp.event(tp.last_of(kTypeAlarmEvent)).threshold, 700);
}

TEST(ConfigDevice, EnablingTheLowLimitAppliesIt) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  ConfigMessage m = base_msg(1);
  m.probe[1].flags = kConfigFlagLowEnabled;
  m.probe[1].low_c = 300;
  send(d, m, 0);
  d.on_readings(readings(400, 200), 100);
  d.poll(1100);
  EXPECT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::temp_low) - 1U));
  const AlarmEvent e = tp.event(tp.last_of(kTypeAlarmEvent));
  EXPECT_EQ(e.code, static_cast<std::uint8_t>(AlarmCode::temp_low));
  EXPECT_EQ(e.channel, 1);
  EXPECT_EQ(e.threshold, 300);
}

TEST(ConfigDevice, UnchangedMachinesAreNotReset) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  raise_high(d);
  const std::size_t before = tp.frames.size();
  ConfigMessage m = base_msg(1);  // identical limits, only the telemetry interval differs
  m.telemetry_interval_s = 20;
  send(d, m, 2000);
  ASSERT_EQ(tp.frames.size(), before + 1);  // just the result: no clear
  EXPECT_EQ(tp.type(before), kTypeConfigResult);
  EXPECT_EQ(d.active_alarms(), 1);
}

TEST(ConfigDevice, DoorChangeClearsARaisedAlarmFirstThenRestarts) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  Readings r = readings(400);
  r.door = kDoorOpen;
  d.on_readings(r, 0);
  d.poll(60000);  // open for 60 s: DOOR_OPEN raised
  ASSERT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::door_open) - 1U));
  const auto ack1 = testsupport::make_ack_frame(kBoot, 1);  // keep retransmissions out of the way
  d.on_bytes(ack1.data(), ack1.size(), 60100);
  const std::size_t before = tp.frames.size();

  ConfigMessage m = base_msg(1);
  m.door_max_open_s = 120;
  send(d, m, 70000);
  ASSERT_EQ(tp.frames.size(), before + 2);
  const AlarmEvent clear = tp.event(before);
  EXPECT_EQ(clear.code, static_cast<std::uint8_t>(AlarmCode::door_open));
  EXPECT_EQ(clear.kind, static_cast<std::uint8_t>(AlarmKind::clear));
  EXPECT_EQ(clear.value, 1);      // minutes open
  EXPECT_EQ(clear.threshold, 1);  // the old limit
  EXPECT_EQ(tp.type(before + 1), kTypeConfigResult);
  EXPECT_EQ(d.active_alarms(), 0);

  // The door is still open: the new 120 s timer starts at the next reading.
  const auto ack2 = testsupport::make_ack_frame(kBoot, 2);
  d.on_bytes(ack2.data(), ack2.size(), 70050);
  d.on_readings(r, 70100);
  d.on_readings(r, 130000);  // keeps the probe-fault timer quiet; the door input is unchanged
  d.poll(190000);
  EXPECT_EQ(d.active_alarms(), 0);
  d.poll(190100);
  EXPECT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::door_open) - 1U));
  EXPECT_EQ(tp.event(tp.last_of(kTypeAlarmEvent)).threshold, 2);
}

TEST(ConfigDevice, PowerChangeClearsARaisedAlarmFirstThenRestarts) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  Readings r = readings(400);
  r.power = kPowerBattery;
  d.on_readings(r, 0);
  d.poll(2000);  // POWER_LOSS raised
  ASSERT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::power_loss) - 1U));
  const std::size_t before = tp.frames.size();

  ConfigMessage m = base_msg(1);
  m.power_loss_delay_s = 4;
  send(d, m, 3000);
  ASSERT_EQ(tp.frames.size(), before + 2);
  const AlarmEvent clear = tp.event(before);
  EXPECT_EQ(clear.code, static_cast<std::uint8_t>(AlarmCode::power_loss));
  EXPECT_EQ(clear.kind, static_cast<std::uint8_t>(AlarmKind::clear));
  EXPECT_EQ(tp.type(before + 1), kTypeConfigResult);
  EXPECT_EQ(d.active_alarms(), 0);

  d.on_readings(r, 3100);
  d.poll(7099);
  EXPECT_EQ(d.active_alarms(), 0);
  d.poll(7100);
  EXPECT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::power_loss) - 1U));
}

TEST(ConfigDevice, DuplicateVersionIsAnsweredAgainWithoutReapplying) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  ConfigMessage m = base_msg(3);
  m.probe[0].high_c = 1000;
  send(d, m, 100);
  // The alarm cannot be raised at 900 now; push the probe above the new limit and raise it.
  d.on_readings(readings(1100), 200);
  d.poll(1200);
  ASSERT_EQ(d.active_alarms(), 1);
  const std::size_t before = tp.frames.size();

  // Same version again (even with different content): answered, not re-applied.
  ConfigMessage again = base_msg(3);
  again.probe[0].high_c = 2000;
  send(d, again, 1300);
  ASSERT_EQ(tp.frames.size(), before + 1);
  const ConfigResult r = result_at(tp, before);
  EXPECT_EQ(r.config_version, 3U);
  EXPECT_EQ(r.result, static_cast<std::uint8_t>(ConfigResultCode::applied));
  EXPECT_EQ(d.active_alarms(), 1);  // no reset, no clear
  EXPECT_EQ(d.stats().configs_applied, 1U);
  EXPECT_EQ(d.stats().configs_stale, 0U);
  EXPECT_EQ(d.config_version(), 3U);
}

TEST(ConfigDevice, StaleVersionIsAnsweredStaleAndIgnored) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  send(d, base_msg(5), 100);
  ConfigMessage old = base_msg(3);
  old.probe[0].high_c = 100;
  send(d, old, 200);
  ASSERT_EQ(tp.count(kTypeConfigResult), 2U);
  const ConfigResult r = last_result(tp);
  EXPECT_EQ(r.config_version, 3U);
  EXPECT_EQ(r.result, static_cast<std::uint8_t>(ConfigResultCode::stale));
  EXPECT_EQ(d.config_version(), 5U);
  EXPECT_EQ(d.stats().configs_applied, 1U);
  EXPECT_EQ(d.stats().configs_stale, 1U);
  // The stale limit (1.00 C) must not be in force: 400 stays normal.
  d.on_readings(readings(400), 300);
  d.poll(5000);
  EXPECT_EQ(d.active_alarms(), 0);
}

TEST(ConfigDevice, InvalidConfigIsRejectedAndTheCurrentOneStays) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  raise_high(d);
  const std::size_t before = tp.frames.size();

  ConfigMessage bad = base_msg(2);
  bad.probe[0].high_c = 900;       // valid on its own ...
  bad.probe[1].hysteresis_c = 0;   // ... but the whole message is refused (atomic)
  send(d, bad, 2000);
  ASSERT_EQ(tp.frames.size(), before + 1);  // no clear event: nothing was applied
  const ConfigResult r = result_at(tp, before);
  EXPECT_EQ(r.config_version, 2U);
  EXPECT_EQ(r.result, static_cast<std::uint8_t>(ConfigResultCode::rejected));
  EXPECT_EQ(d.config_version(), 0U);
  EXPECT_EQ(d.active_alarms(), 1);
  EXPECT_EQ(d.stats().configs_rejected, 1U);
  EXPECT_EQ(d.stats().configs_applied, 0U);
}

TEST(ConfigDevice, VersionZeroIsRejected) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  send(d, base_msg(0), 100);
  const ConfigResult r = last_result(tp);
  EXPECT_EQ(r.config_version, 0U);
  EXPECT_EQ(r.result, static_cast<std::uint8_t>(ConfigResultCode::rejected));
  EXPECT_EQ(d.stats().configs_rejected, 1U);
  EXPECT_EQ(d.config_version(), 0U);
}

TEST(ConfigDevice, ProbesBeyondTheProbeCountAreIgnored) {
  CaptureTransport tp;
  Device d(device_config(), tp);  // 2 probes
  d.on_connect(0);
  ConfigMessage m = base_msg(1);
  m.probe[2].high_c = 20000;
  m.probe[3].flags = 0xFF;
  send(d, m, 100);
  EXPECT_EQ(last_result(tp).result, static_cast<std::uint8_t>(ConfigResultCode::applied));
}

TEST(ConfigDevice, WrongLengthConfigIsCountedAndNotAnswered) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  std::array<std::uint8_t, kConfigSize> payload{};
  encode(base_msg(1), payload.data(), payload.size());
  std::vector<std::uint8_t> f(kMaxFrame);
  f.resize(encode_frame(kTypeConfig, 0, payload.data(), kConfigSize - 1, f.data(), f.size()));
  d.on_bytes(f.data(), f.size(), 100);
  EXPECT_EQ(d.stats().rx_bad_length, 1U);
  EXPECT_EQ(tp.count(kTypeConfigResult), 0U);
  EXPECT_EQ(d.config_version(), 0U);
}

TEST(ConfigDevice, ConfigResultFromTheWrongDirectionIsIgnored) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  ConfigResult r;
  r.config_version = 1;
  std::array<std::uint8_t, kConfigResultSize> payload{};
  encode(r, payload.data(), payload.size());
  std::vector<std::uint8_t> f(kMaxFrame);
  f.resize(encode_frame(kTypeConfigResult, 0, payload.data(), payload.size(), f.data(), f.size()));
  d.on_bytes(f.data(), f.size(), 100);
  EXPECT_EQ(d.stats().rx_ignored, 1U);
  EXPECT_EQ(tp.count(kTypeConfigResult), 0U);
}

TEST(ConfigDevice, TelemetryIntervalChangeReschedulesFromNow) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);  // next telemetry at 10000
  ConfigMessage m = base_msg(1);
  m.telemetry_interval_s = 30;
  send(d, m, 3000);  // next telemetry at 33000
  d.poll(10000);
  d.poll(32999);
  EXPECT_EQ(tp.count(kTypeTelemetry), 0U);
  d.poll(33000);
  EXPECT_EQ(tp.count(kTypeTelemetry), 1U);
  d.poll(62999);
  EXPECT_EQ(tp.count(kTypeTelemetry), 1U);
  d.poll(63000);
  EXPECT_EQ(tp.count(kTypeTelemetry), 2U);
}

TEST(ConfigDevice, UnchangedTelemetryIntervalKeepsTheSchedule) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  send(d, base_msg(1), 9000);
  d.poll(10000);
  EXPECT_EQ(tp.count(kTypeTelemetry), 1U);
}

TEST(ConfigDevice, FaultDelayChangeAppliesToTheProbeHealthTimer) {
  CaptureTransport tp;
  Device d(device_config(), tp);  // fault delay 120 s
  d.on_connect(0);
  d.on_readings(readings(400), 0);
  d.poll(0);
  ConfigMessage m = base_msg(1);
  m.fault_delay_s = 30;
  send(d, m, 10000);
  // Probe 0 and 1 go silent; the 30 s timer restarted at the CONFIG.
  d.poll(39999);
  EXPECT_EQ(d.active_alarms(), 0);
  d.poll(40000);
  EXPECT_EQ(d.active_alarms(), 1U << (static_cast<unsigned>(AlarmCode::probe_fault) - 1U));
}

TEST(ConfigDevice, HelloReportsTheVersionInForce) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  Hello h;
  Frame f = tp.decode(tp.first_of(kTypeHello));
  ASSERT_EQ(decode(f.payload, f.len, h), DecodeStatus::ok);
  EXPECT_EQ(h.config_version, 0U);

  send(d, base_msg(9), 100);
  d.on_disconnect();
  tp.frames.clear();
  d.on_connect(200);
  f = tp.decode(tp.first_of(kTypeHello));
  ASSERT_EQ(decode(f.payload, f.len, h), DecodeStatus::ok);
  EXPECT_EQ(h.config_version, 9U);
}

TEST(ConfigDevice, ConfigSplitAcrossByteChunksIsStillApplied) {
  CaptureTransport tp;
  Device d(device_config(), tp);
  d.on_connect(0);
  const auto f = frame_of(base_msg(2));
  for (std::uint8_t byte : f) {
    d.on_bytes(&byte, 1, 50);
  }
  EXPECT_EQ(d.config_version(), 2U);
  EXPECT_EQ(tp.count(kTypeConfigResult), 1U);
}
