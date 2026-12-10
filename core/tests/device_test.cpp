#include <gtest/gtest.h>

#include "sentinela/device.hpp"
#include "sentinela/version.hpp"
#include "support/fake_clock.hpp"

using namespace sentinela;
using testsupport::CaptureTransport;
using testsupport::make_ack_frame;

namespace {

constexpr std::uint32_t kBoot = 0x1A2B3C4D;

DeviceConfig config() {
  DeviceConfig c;
  c.probe_count = 2;
  c.has_door = true;
  for (auto& t : c.temp) {
    t.raise_delay_ms = 1000;
    t.clear_delay_ms = 500;
  }
  c.temp[1].low = 100;
  c.temp[1].low_enabled = true;
  c.fault_delay_ms = 1000000000U;  // effectively never; the probe-fault test overrides it
  c.door.max_open_ms = 60000;
  c.power.loss_delay_ms = 2000;
  c.telemetry_interval_ms = 10000;
  c.boot_id = kBoot;
  return c;
}

Readings normal(std::uint32_t epoch = 0) {
  Readings r;
  r.temp_c[0] = 400;
  r.temp_c[1] = 450;
  r.door = kDoorClosed;
  r.power = kPowerMains;
  r.battery_mv = 4100;
  r.epoch_s = epoch;
  return r;
}

}  // namespace

TEST(Device, ConnectSendsHelloFirst) {
  CaptureTransport tp;
  Device d(config(), tp);
  EXPECT_TRUE(tp.frames.empty());  // nothing before the link is up
  d.on_connect(0);
  ASSERT_EQ(tp.frames.size(), 1U);
  const Frame f = tp.decode(0);
  EXPECT_EQ(f.type, kTypeHello);
  Hello h;
  ASSERT_EQ(decode(f.payload, f.len, h), DecodeStatus::ok);
  EXPECT_EQ(h.fw_major, kFirmwareVersion.major);
  EXPECT_EQ(h.fw_minor, kFirmwareVersion.minor);
  EXPECT_EQ(h.fw_patch, kFirmwareVersion.patch);
  EXPECT_EQ(h.probe_count, 2);
  EXPECT_EQ(h.boot_id, kBoot);
  EXPECT_EQ(h.config_version, 0U);
  EXPECT_EQ(d.stats().hello_sent, 1U);
}

TEST(Device, SeqCountsEveryFrameAndWraps) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  for (std::uint32_t i = 1; i <= 300; ++i) {
    d.poll(i * 10000);  // one telemetry per poll
  }
  ASSERT_EQ(tp.frames.size(), 301U);
  for (std::size_t i = 0; i < tp.frames.size(); ++i) {
    EXPECT_EQ(tp.decode(i).seq, static_cast<std::uint8_t>(i)) << i;
  }
}

TEST(Device, QueuedEventsFollowHelloOnConnectInOrder) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.poll(0);
  Readings r = normal();
  d.on_readings(r, 0);
  r.power = kPowerBattery;
  d.on_readings(r, 100);
  d.poll(2100);  // POWER_LOSS raised while disconnected
  r.door = kDoorOpen;
  d.on_readings(r, 2200);
  d.poll(62200);  // DOOR_OPEN raised
  EXPECT_TRUE(tp.frames.empty());
  EXPECT_EQ(d.outbox().size(), 2U);

  d.on_connect(70000);
  ASSERT_EQ(tp.frames.size(), 3U);
  EXPECT_EQ(tp.type(0), kTypeHello);
  const AlarmEvent a = tp.event(1);
  const AlarmEvent b = tp.event(2);
  EXPECT_EQ(a.event_id, 1U);
  EXPECT_EQ(a.code, static_cast<std::uint8_t>(AlarmCode::power_loss));
  EXPECT_EQ(b.event_id, 2U);
  EXPECT_EQ(b.code, static_cast<std::uint8_t>(AlarmCode::door_open));
  EXPECT_EQ(a.boot_id, kBoot);
}

TEST(Device, EventIdsStartAtOneAndCarryTimestampsAndValues) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal(1765360000);
  d.on_readings(r, 0);
  r.temp_c[0] = 912;
  r.epoch_s = 1765360010;
  d.on_readings(r, 10000);
  d.poll(11000);  // delay 1000 ms: raised by the clock alone
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 1U);
  const AlarmEvent e = tp.event(tp.first_of(kTypeAlarmEvent));
  EXPECT_EQ(e.event_id, 1U);
  EXPECT_EQ(e.boot_id, kBoot);
  EXPECT_EQ(e.code, 1);
  EXPECT_EQ(e.channel, 0);
  EXPECT_EQ(e.kind, 1);
  EXPECT_EQ(e.reserved, 0);
  EXPECT_EQ(e.value, 912);
  EXPECT_EQ(e.threshold, 800);
  EXPECT_EQ(e.uptime_s, 11U);
  EXPECT_EQ(e.epoch_s, 1765360011U);  // last synced epoch + elapsed seconds
}

TEST(Device, EpochStaysZeroUntilTheClockIsSynced) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal(0);
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.on_readings(r, 1000);
  EXPECT_EQ(tp.event(1).epoch_s, 0U);
}

TEST(Device, EventIsSentAtOnceWhenConnected) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 0U);
  d.poll(1000);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 1U);
  EXPECT_EQ(d.stats().events_raised, 1U);
  EXPECT_EQ(d.stats().event_sends, 1U);
}

TEST(Device, UnackedEventIsResentOnTheRetrySchedule) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.poll(1000);  // first send at t=1000
  d.poll(5999);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 1U);
  d.poll(6000);  // +5 s
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 2U);
  d.poll(15999);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 2U);
  d.poll(16000);  // +10 s
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 3U);
  EXPECT_EQ(d.stats().retransmissions, 2U);
}

TEST(Device, AckStopsRetransmission) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.poll(1000);
  const auto ack = make_ack_frame(kBoot, 1);
  d.on_bytes(ack.data(), ack.size(), 1100);
  EXPECT_EQ(d.stats().acks_applied, 1U);
  EXPECT_EQ(d.stats().outbox_depth, 0U);
  d.poll(60000);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 1U);
}

TEST(Device, UnknownAndWrongBootAcksAreCountedAndIgnored) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  auto a = make_ack_frame(kBoot, 55);
  d.on_bytes(a.data(), a.size(), 10);
  a = make_ack_frame(kBoot + 1, 1);
  d.on_bytes(a.data(), a.size(), 10);
  EXPECT_EQ(d.stats().unknown_acks, 2U);
  EXPECT_EQ(d.stats().acks_applied, 0U);
  EXPECT_EQ(d.stats().rx_frames, 2U);
}

TEST(Device, InboundGarbageAndOtherFramesAreCounted) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  const std::uint8_t junk[] = {1, 2, 3, 4};
  d.on_bytes(junk, sizeof junk, 0);
  EXPECT_EQ(d.stats().rx_discarded_bytes, 4U);
  std::uint8_t unknown[16];
  const std::uint8_t pl[2] = {1, 2};
  const std::size_t n = encode_frame(0x42, 1, pl, 2, unknown, sizeof unknown);
  d.on_bytes(unknown, n, 0);
  EXPECT_EQ(d.stats().rx_ignored, 1U);
  // A known type with the wrong LEN.
  std::uint8_t bad_len[32];
  const std::uint8_t nine[9] = {};
  const std::size_t m = encode_frame(kTypeAck, 2, nine, 9, bad_len, sizeof bad_len);
  d.on_bytes(bad_len, m, 0);
  EXPECT_EQ(d.stats().rx_bad_length, 1U);
  // A flipped bit.
  auto ack = make_ack_frame(kBoot, 1);
  ack[9] ^= 0x10;
  d.on_bytes(ack.data(), ack.size(), 0);
  EXPECT_EQ(d.stats().rx_bad_crc, 1U);
}

TEST(Device, ReconnectSendsHelloThenEveryUnackedEventAtOnce) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.poll(1000);  // event 1 sent, unacked
  r.power = kPowerBattery;
  d.on_readings(r, 1100);
  d.poll(3100);  // event 2 sent, unacked
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 2U);
  tp.frames.clear();

  d.on_disconnect();
  d.poll(70000);  // nothing is sent while down (not even telemetry or retries)
  EXPECT_TRUE(tp.frames.empty());
  d.on_connect(80000);
  ASSERT_EQ(tp.frames.size(), 3U);
  EXPECT_EQ(tp.type(0), kTypeHello);
  EXPECT_EQ(tp.event(1).event_id, 1U);
  EXPECT_EQ(tp.event(2).event_id, 2U);
  EXPECT_EQ(d.stats().retransmissions, 2U);
  EXPECT_EQ(d.stats().hello_sent, 2U);
}

TEST(Device, ReconnectFlushesAllQueuedEventsInOrder) {
  CaptureTransport tp;
  Device d(config(), tp);
  // Ten alarm transitions while the link is down.
  Readings r = normal();
  d.poll(0);
  std::uint32_t t = 0;
  for (int i = 0; i < 5; ++i) {
    r.temp_c[0] = 900;
    d.on_readings(r, t);
    t += 1000;
    d.on_readings(r, t);  // raise
    r.temp_c[0] = 600;
    d.on_readings(r, t);
    t += 500;
    d.on_readings(r, t);  // clear
    t += 100;
  }
  EXPECT_EQ(d.outbox().size(), 10U);
  d.on_connect(t);
  ASSERT_EQ(tp.frames.size(), 11U);
  for (std::size_t i = 0; i < 10; ++i) {
    EXPECT_EQ(tp.event(i + 1).event_id, i + 1);
    EXPECT_EQ(tp.event(i + 1).kind, i % 2 == 0 ? 1 : 2);
  }
}

TEST(Device, OutboxOverflowDropsOldestAndCounts) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.poll(0);
  Readings r = normal();
  std::uint32_t t = 0;
  for (int i = 0; i < 20; ++i) {  // 40 events while down; capacity is 32
    r.temp_c[0] = 900;
    d.on_readings(r, t);
    t += 1000;
    d.on_readings(r, t);
    r.temp_c[0] = 600;
    d.on_readings(r, t);
    t += 500;
    d.on_readings(r, t);
  }
  EXPECT_EQ(d.stats().events_raised, 40U);
  EXPECT_EQ(d.stats().outbox_overflows, 8U);
  EXPECT_EQ(d.stats().outbox_depth, 32U);
  d.on_connect(t);
  ASSERT_EQ(tp.frames.size(), 33U);
  EXPECT_EQ(tp.event(1).event_id, 9U);  // 1..8 were dropped
  EXPECT_EQ(tp.event(32).event_id, 40U);
}

TEST(Device, ActiveAlarmsStillReportedAfterItsEventWasDropped) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.poll(0);
  Readings r = normal();
  r.power = kPowerBattery;
  d.on_readings(r, 0);
  d.poll(2000);  // POWER_LOSS raised: event 1
  // 32 more events push event 1 out.
  std::uint32_t t = 3000;
  for (int i = 0; i < 16; ++i) {
    r.temp_c[0] = 900;
    d.on_readings(r, t);
    t += 1000;
    d.on_readings(r, t);
    r.temp_c[0] = 600;
    d.on_readings(r, t);
    t += 500;
    d.on_readings(r, t);
  }
  EXPECT_GE(d.stats().outbox_overflows, 1U);
  EXPECT_EQ(d.active_alarms() & 0x10, 0x10);  // POWER_LOSS (bit 4) still raised
  d.on_connect(t);
  d.poll(t + 10000);
  const Telemetry tel = tp.telemetry(tp.last_of(kTypeTelemetry));
  EXPECT_EQ(tel.active_alarms & 0x10, 0x10);
}

TEST(Device, TelemetryCadenceCounterAndFields) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal(1765360800);
  d.on_readings(r, 0);
  d.poll(9999);
  EXPECT_EQ(tp.count(kTypeTelemetry), 0U);
  d.poll(10000);
  ASSERT_EQ(tp.count(kTypeTelemetry), 1U);
  Telemetry t = tp.telemetry(1);
  EXPECT_EQ(t.counter, 1U);
  EXPECT_EQ(t.uptime_s, 10U);
  EXPECT_EQ(t.epoch_s, 1765360810U);
  EXPECT_EQ(t.probe_count, 2);
  EXPECT_EQ(t.door, kDoorClosed);
  EXPECT_EQ(t.power, kPowerMains);
  EXPECT_EQ(t.active_alarms, 0);
  EXPECT_EQ(t.battery_mv, 4100);
  EXPECT_EQ(t.temp_c[0], 400);
  EXPECT_EQ(t.temp_c[1], 450);
  EXPECT_EQ(t.temp_c[2], kNoReading);  // unused probes
  EXPECT_EQ(t.temp_c[3], kNoReading);

  d.poll(19999);
  EXPECT_EQ(tp.count(kTypeTelemetry), 1U);
  d.poll(20000);
  d.poll(30000);
  ASSERT_EQ(tp.count(kTypeTelemetry), 3U);
  EXPECT_EQ(tp.telemetry(2).counter, 2U);
  EXPECT_EQ(tp.telemetry(3).counter, 3U);
  EXPECT_EQ(d.stats().telemetry_sent, 3U);
}

TEST(Device, TelemetryReportsInvalidTemperaturesAsNoReading) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = kNoReading;
  r.temp_c[1] = 13000;  // out of range
  d.on_readings(r, 0);
  d.poll(10000);
  const Telemetry t = tp.telemetry(1);
  EXPECT_EQ(t.temp_c[0], kNoReading);
  EXPECT_EQ(t.temp_c[1], kNoReading);
}

TEST(Device, TelemetryWithoutDoorSensorReportsNone) {
  CaptureTransport tp;
  DeviceConfig c = config();
  c.has_door = false;
  Device d(c, tp);
  d.on_connect(0);
  Readings r = normal();
  r.door = kDoorOpen;  // ignored: no door sensor configured
  d.on_readings(r, 0);
  d.poll(10000);
  d.poll(1000000);
  EXPECT_EQ(tp.telemetry(1).door, kDoorNone);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 0U);
}

TEST(Device, TelemetrySkippedWhileDisconnectedAndCounterStaysContiguous) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  d.poll(10000);
  d.on_disconnect();
  d.poll(20000);
  d.poll(30000);
  d.on_connect(40000);
  d.poll(50000);
  std::vector<std::uint32_t> counters;
  for (std::size_t i = 0; i < tp.frames.size(); ++i) {
    if (tp.type(i) == kTypeTelemetry) {
      counters.push_back(tp.telemetry(i).counter);
    }
  }
  EXPECT_EQ(counters, (std::vector<std::uint32_t>{1, 2}));
}

TEST(Device, ActiveAlarmsBitmaskPerCodeAcrossChannels) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;   // TEMP_HIGH probe 0 -> bit 0
  r.temp_c[1] = 50;    // TEMP_LOW probe 1 (low 1.00 C) -> bit 1
  r.door = kDoorOpen;  // DOOR_OPEN after 60 s -> bit 3
  r.power = kPowerBattery;  // POWER_LOSS after 2 s -> bit 4
  d.on_readings(r, 0);
  EXPECT_EQ(d.active_alarms(), 0x00);
  d.poll(1000);
  EXPECT_EQ(d.active_alarms(), 0x03);
  d.poll(2000);
  EXPECT_EQ(d.active_alarms(), 0x13);
  d.on_readings(r, 4000);  // keep probes fresh
  d.on_readings(r, 8000);
  d.poll(60000);
  EXPECT_EQ(d.active_alarms() & 0x08, 0x08);
  d.poll(70000);
  const Telemetry t = tp.telemetry(tp.last_of(kTypeTelemetry));
  EXPECT_EQ(t.active_alarms & 0x1B, 0x1B);
}

TEST(Device, ProbeFaultBitAndClear) {
  CaptureTransport tp;
  DeviceConfig cfg = config();
  cfg.fault_delay_ms = 5000;
  Device d(cfg, tp);
  d.on_connect(0);
  Readings r = normal();
  d.on_readings(r, 0);
  r.temp_c[1] = kNoReading;
  d.on_readings(r, 1000);
  d.on_readings(r, 5000);  // 5 s fault delay since the last valid reading at t=0
  EXPECT_EQ(d.active_alarms(), 0x04);  // PROBE_FAULT = code 3 = bit 2
  r.temp_c[1] = 450;
  d.on_readings(r, 6000);
  EXPECT_EQ(d.active_alarms(), 0x00);
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 2U);
  EXPECT_EQ(tp.event(1).channel, 1);
  EXPECT_EQ(tp.event(1).kind, 1);
  EXPECT_EQ(tp.event(2).kind, 2);
}

TEST(Device, EventOrderWhenOneReadingSetCausesSeveralTransitions) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  r.power = kPowerBattery;
  d.on_readings(r, 0);
  d.on_readings(r, 2000);  // both delays elapsed: TEMP_HIGH (probe) first, then POWER_LOSS
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 2U);
  EXPECT_EQ(tp.event(1).code, 1);
  EXPECT_EQ(tp.event(1).event_id, 1U);
  EXPECT_EQ(tp.event(2).code, 5);
  EXPECT_EQ(tp.event(2).event_id, 2U);
}

TEST(Device, ConfigChangeClearsRaisedAlarmFirst) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.on_readings(r, 1000);
  ASSERT_EQ(d.active_alarms(), 0x01);
  TemperatureConfig c = config().temp[0];
  c.high = 1000;
  EXPECT_TRUE(d.set_temperature_config(0, c, 1100));
  EXPECT_EQ(d.active_alarms(), 0x00);
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 2U);
  EXPECT_EQ(tp.event(2).kind, 2);
  EXPECT_EQ(tp.event(2).threshold, 800);  // clear carries the old limit
  TemperatureConfig bad = c;
  bad.hysteresis = 0;
  EXPECT_FALSE(d.set_temperature_config(0, bad, 1200));
  EXPECT_FALSE(d.set_temperature_config(3, c, 1200));  // probe not present
}

TEST(Device, InvalidConfigFallsBackAndIsReported) {
  CaptureTransport tp;
  DeviceConfig c = config();
  c.boot_id = 0;
  c.probe_count = 9;
  Device d(c, tp);
  EXPECT_FALSE(d.config_ok());
  EXPECT_EQ(d.boot_id(), 1U);
  d.on_connect(0);
  Hello h;
  const Frame f = tp.decode(0);
  ASSERT_EQ(decode(f.payload, f.len, h), DecodeStatus::ok);
  EXPECT_EQ(h.probe_count, 1);
  EXPECT_TRUE(Device(config(), tp).config_ok());
}

TEST(Device, FailedWriteIsRetriedOnTheNextPoll) {
  CaptureTransport tp;
  Device d(config(), tp);
  d.on_connect(0);
  tp.accept = false;
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, 0);
  d.poll(1000);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 0U);
  EXPECT_GE(d.stats().write_failures, 1U);
  tp.accept = true;
  d.poll(1001);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 1U);
  EXPECT_EQ(d.stats().retransmissions, 0U);  // first successful send is not a retransmission
}

TEST(Device, ClockWrapKeepsTimersAndTelemetryWorking) {
  CaptureTransport tp;
  Device d(config(), tp);
  const std::uint32_t t0 = 0xFFFFFF00U;
  d.on_connect(t0);
  Readings r = normal();
  r.temp_c[0] = 900;
  d.on_readings(r, t0);
  d.poll(t0 + 999);
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 0U);
  d.poll(t0 + 1000);  // wrapped past zero during the pending delay
  EXPECT_EQ(tp.count(kTypeAlarmEvent), 1U);
  d.poll(t0 + 10000);
  EXPECT_EQ(tp.count(kTypeTelemetry), 1U);
}

TEST(Device, ZeroDelaysAreRejectedAndFallBackToDefaults) {
  CaptureTransport tp;
  DeviceConfig c = config();
  c.fault_delay_ms = 0;
  c.door.max_open_ms = 0;
  c.power.loss_delay_ms = 0;
  c.temp[0].raise_delay_ms = 0;
  Device d(c, tp);
  EXPECT_FALSE(d.config_ok());

  // A zero fault delay would raise PROBE_FAULT on the first poll; the 2 min default does not.
  d.on_connect(0);
  d.poll(1000);
  for (const auto& f : tp.frames) {
    EXPECT_NE(f[2], kTypeAlarmEvent) << "no alarm may be raised at boot";
  }

  // A zero door limit would raise on the first open; the 5 min default holds it back.
  Readings r = normal();
  r.door = kDoorOpen;
  for (std::uint32_t t = 2000; t <= 2000 + 4U * 60U * 1000U; t += 10000) {
    d.on_readings(r, t);
    d.poll(t);
  }
  for (const auto& f : tp.frames) {
    EXPECT_NE(f[2], kTypeAlarmEvent);
  }
}
