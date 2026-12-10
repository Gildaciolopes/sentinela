#include <gtest/gtest.h>

#include <string>
#include <vector>

#include "sentinela/format.hpp"
#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"

using namespace sentinela;

namespace {

template <class M>
std::vector<std::uint8_t> frame_of(std::uint8_t type, std::uint8_t seq, const M& m) {
  std::uint8_t payload[kMaxPayload];
  const std::size_t n = encode(m, payload, sizeof payload);
  std::vector<std::uint8_t> out(kMaxFrame);
  out.resize(encode_frame(type, seq, payload, n, out.data(), out.size()));
  return out;
}

std::string line(const std::vector<std::uint8_t>& f) {
  char buf[kMaxFormattedLine];
  const std::size_t n = format_frame(f.data(), f.size(), buf, sizeof buf);
  EXPECT_EQ(n, std::string(buf).size());
  return buf;
}

AlarmEvent event(std::uint8_t code, std::uint8_t ch, std::uint8_t kind, std::int16_t v,
                 std::int16_t th) {
  AlarmEvent e;
  e.boot_id = 0x1A2B3C4D;
  e.event_id = 1;
  e.code = code;
  e.channel = ch;
  e.kind = kind;
  e.value = v;
  e.threshold = th;
  return e;
}

}  // namespace

TEST(Format, AlarmEventTempHigh) {
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 3, event(1, 0, 1, 912, 800))),
            "ALARM_EVENT seq=3 boot=1A2B3C4D id=1 TEMP_HIGH ch=0 raise value=9.12C threshold=8.00C");
}

TEST(Format, AlarmEventNegativeTemperatures) {
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 5, event(2, 3, 1, -2510, -2200))),
            "ALARM_EVENT seq=5 boot=1A2B3C4D id=1 TEMP_LOW ch=3 raise value=-25.10C threshold=-22.00C");
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 5, event(2, 0, 2, -5, 0))),
            "ALARM_EVENT seq=5 boot=1A2B3C4D id=1 TEMP_LOW ch=0 clear value=-0.05C threshold=0.00C");
}

TEST(Format, AlarmEventOtherCodes) {
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 6, event(3, 1, 1, 0, 0))),
            "ALARM_EVENT seq=6 boot=1A2B3C4D id=1 PROBE_FAULT ch=1 raise");
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 7, event(4, 0, 1, 5, 5))),
            "ALARM_EVENT seq=7 boot=1A2B3C4D id=1 DOOR_OPEN ch=0 raise value=5min threshold=5min");
  EXPECT_EQ(line(frame_of(kTypeAlarmEvent, 8, event(5, 0, 2, 0, 0))),
            "ALARM_EVENT seq=8 boot=1A2B3C4D id=1 POWER_LOSS ch=0 clear");
}

TEST(Format, Hello) {
  Hello h;
  h.fw_minor = 1;
  h.probe_count = 2;
  h.boot_id = 0x1A2B3C4D;
  EXPECT_EQ(line(frame_of(kTypeHello, 0, h)), "HELLO seq=0 fw=0.1.0 probes=2 boot=1A2B3C4D config=0");
}

TEST(Format, Telemetry) {
  Telemetry t;
  t.counter = 1;
  t.uptime_s = 60;
  t.epoch_s = 1765360800;
  t.probe_count = 2;
  t.door = kDoorClosed;
  t.power = kPowerMains;
  t.battery_mv = 4100;
  t.temp_c[0] = 350;
  t.temp_c[1] = -1820;
  EXPECT_EQ(line(frame_of(kTypeTelemetry, 1, t)),
            "TELEMETRY seq=1 counter=1 uptime=60s epoch=1765360800 door=closed power=mains "
            "battery=4100mV alarms=0x00 temps=3.50C,-18.20C");
  t.door = kDoorNone;
  t.power = kPowerBattery;
  t.active_alarms = 0x18;
  t.probe_count = 1;
  t.temp_c[0] = kNoReading;
  EXPECT_EQ(line(frame_of(kTypeTelemetry, 2, t)),
            "TELEMETRY seq=2 counter=1 uptime=60s epoch=1765360800 door=none power=battery "
            "battery=4100mV alarms=0x18 temps=--");
}

TEST(Format, Ack) {
  Ack a;
  a.boot_id = 0x1A2B3C4D;
  a.event_id = 5;
  EXPECT_EQ(line(frame_of(kTypeAck, 9, a)), "ACK seq=9 boot=1A2B3C4D id=5");
}

TEST(Format, UnknownTypeAndBadLength) {
  const std::uint8_t pl[2] = {1, 2};
  std::uint8_t f[32];
  std::size_t n = encode_frame(0x42, 10, pl, 2, f, sizeof f);
  char buf[kMaxFormattedLine];
  format_frame(f, n, buf, sizeof buf);
  EXPECT_STREQ(buf, "UNKNOWN type=0x42 seq=10 len=2");
  const std::uint8_t nine[9] = {};
  n = encode_frame(kTypeAck, 14, nine, 9, f, sizeof f);
  format_frame(f, n, buf, sizeof buf);
  EXPECT_STREQ(buf, "ACK seq=14 BAD_LENGTH len=9");
}

TEST(Format, InvalidFramesGiveZeroAndEmptyString) {
  Ack a;
  auto f = frame_of(kTypeAck, 1, a);
  f.back() ^= 1;  // bad CRC
  char buf[64] = "junk";
  EXPECT_EQ(format_frame(f.data(), f.size(), buf, sizeof buf), 0U);
  EXPECT_STREQ(buf, "");
  EXPECT_EQ(format_frame(nullptr, 0, buf, sizeof buf), 0U);
  f = frame_of(kTypeAck, 1, a);
  f.push_back(0);  // trailing byte: not exactly one frame
  EXPECT_EQ(format_frame(f.data(), f.size(), buf, sizeof buf), 0U);
}

TEST(Format, TruncatesButReportsFullLength) {
  Ack a;
  a.boot_id = 0x1A2B3C4D;
  a.event_id = 5;
  const auto f = frame_of(kTypeAck, 9, a);
  char small[8];
  const std::size_t n = format_frame(f.data(), f.size(), small, sizeof small);
  EXPECT_EQ(n, std::string("ACK seq=9 boot=1A2B3C4D id=5").size());
  EXPECT_STREQ(small, "ACK seq");
  EXPECT_EQ(format_frame(f.data(), f.size(), nullptr, 0), n);
}

TEST(Format, Config) {
  ConfigMessage c;
  c.config_version = 7;
  c.probe[0] = {0, 500, 0, 100, 600, 60};
  c.probe[1] = {1, -1500, -2500, 200, 900, 120};
  c.door_max_open_s = 180;
  c.power_loss_delay_s = 45;
  c.fault_delay_s = 90;
  c.telemetry_interval_s = 30;
  EXPECT_EQ(line(frame_of(kTypeConfig, 20, c)),
            "CONFIG seq=20 version=7 p0=5.00C/--/1.00C/600/60 p1=-15.00C/-25.00C/2.00C/900/120 "
            "p2=8.00C/--/1.00C/900/60 p3=8.00C/--/1.00C/900/60 door=180s power=45s fault=90s "
            "telemetry=30s");
}

TEST(Format, ConfigWorstCaseFitsTheLineBuffer) {
  ConfigMessage c;
  c.config_version = 0xFFFFFFFFU;
  for (auto& p : c.probe) {
    p = {1, -5500, -32768, 65535, 65535, 65535};
  }
  c.door_max_open_s = c.power_loss_delay_s = c.fault_delay_s = c.telemetry_interval_s = 65535;
  const auto f = frame_of(kTypeConfig, 255, c);
  char buf[kMaxFormattedLine];
  const std::size_t n = format_frame(f.data(), f.size(), buf, sizeof buf);
  EXPECT_GT(n, 0U);
  EXPECT_LT(n, kMaxFormattedLine);
}

TEST(Format, ConfigResult) {
  ConfigResult r;
  r.config_version = 7;
  r.result = 0;
  EXPECT_EQ(line(frame_of(kTypeConfigResult, 21, r)), "CONFIG_RESULT seq=21 version=7 applied");
  r.result = 1;
  EXPECT_EQ(line(frame_of(kTypeConfigResult, 22, r)), "CONFIG_RESULT seq=22 version=7 rejected");
  r.result = 2;
  EXPECT_EQ(line(frame_of(kTypeConfigResult, 23, r)), "CONFIG_RESULT seq=23 version=7 stale");
  r.result = 9;
  EXPECT_EQ(line(frame_of(kTypeConfigResult, 24, r)), "CONFIG_RESULT seq=24 version=7 ?");
}
