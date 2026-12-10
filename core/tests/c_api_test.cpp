// The C API exercised from C++ (the same API is exercised from plain C in c_api_c_test.c).
#include <gtest/gtest.h>

#include <vector>

#include "sentinela/c_api.h"
#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"

namespace {

struct Sink {
  std::vector<std::vector<std::uint8_t>> frames;
  int result = 1;
};

int write_cb(void* ctx, const uint8_t* frame, size_t len) {
  auto* s = static_cast<Sink*>(ctx);
  if (s->result != 0) {
    s->frames.emplace_back(frame, frame + len);
  }
  return s->result;
}

sentinela_config small_config() {
  sentinela_config c;
  sentinela_config_defaults(&c);
  c.probe_count = 1;
  c.boot_id = 0xCAFE0001;
  c.temp[0].raise_delay_ms = 1000;
  c.telemetry_interval_ms = 10000;
  return c;
}

std::vector<std::uint8_t> ack_frame(std::uint32_t boot, std::uint32_t id) {
  std::uint8_t payload[sentinela::kAckSize];
  sentinela::Ack a;
  a.boot_id = boot;
  a.event_id = id;
  sentinela::encode(a, payload, sizeof payload);
  std::vector<std::uint8_t> f(sentinela::kHeaderSize + sizeof payload + sentinela::kCrcSize);
  sentinela::encode_frame(sentinela::kTypeAck, 1, payload, sizeof payload, f.data(), f.size());
  return f;
}

}  // namespace

TEST(CApi, VersionAndCrc) {
  EXPECT_STREQ(sentinela_version(), "0.1.0");
  const uint8_t data[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
  EXPECT_EQ(sentinela_crc16(data, 9), 0x29B1);
  EXPECT_EQ(sentinela_crc16(nullptr, 5), 0xFFFF);
}

TEST(CApi, DefaultsMatchTheDocumentedValues) {
  sentinela_config c;
  sentinela_config_defaults(&c);
  EXPECT_EQ(c.probe_count, 1);
  EXPECT_EQ(c.temp[0].high_c100, 800);
  EXPECT_EQ(c.temp[0].low_enabled, 0);
  EXPECT_EQ(c.temp[0].hysteresis_c100, 100);
  EXPECT_EQ(c.temp[0].raise_delay_ms, 900000U);
  EXPECT_EQ(c.temp[0].clear_delay_ms, 60000U);
  EXPECT_EQ(c.fault_delay_ms, 120000U);
  EXPECT_EQ(c.door_max_open_ms, 300000U);
  EXPECT_EQ(c.power_loss_delay_ms, 30000U);
  EXPECT_EQ(c.telemetry_interval_ms, 60000U);
  EXPECT_NE(c.boot_id, 0U);
}

TEST(CApi, NullSafety) {
  sentinela_config_defaults(nullptr);
  sentinela_readings_defaults(nullptr);
  sentinela_device_destroy(nullptr);
  EXPECT_EQ(sentinela_device_on_connect(nullptr, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_disconnect(nullptr), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_poll(nullptr, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_readings(nullptr, nullptr, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_bytes(nullptr, nullptr, 0, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_get_stats(nullptr, nullptr), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_create(nullptr, nullptr, nullptr), nullptr);
  char buf[16];
  EXPECT_EQ(sentinela_format_frame(nullptr, 0, buf, sizeof buf), 0U);
  Sink sink;
  sentinela_device* d = sentinela_device_create(nullptr, write_cb, &sink);
  ASSERT_NE(d, nullptr);
  EXPECT_EQ(sentinela_device_on_readings(d, nullptr, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_bytes(d, nullptr, 3, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_bytes(d, nullptr, 0, 0), SENTINELA_OK);
  EXPECT_EQ(sentinela_device_get_stats(d, nullptr), SENTINELA_ERR_NULL);
  sentinela_device_destroy(d);
  EXPECT_EQ(sentinela_device_poll(d, 0), SENTINELA_ERR_NULL);  // destroyed handle is rejected
  sentinela_device_destroy(d);                                 // double destroy is harmless
}

TEST(CApi, InvalidConfigIsRejected) {
  Sink sink;
  sentinela_config c = small_config();
  c.boot_id = 0;
  EXPECT_EQ(sentinela_device_create(&c, write_cb, &sink), nullptr);
  c = small_config();
  c.probe_count = 5;
  EXPECT_EQ(sentinela_device_create(&c, write_cb, &sink), nullptr);
  c = small_config();
  c.temp[0].hysteresis_c100 = 0;
  EXPECT_EQ(sentinela_device_create(&c, write_cb, &sink), nullptr);
  c = small_config();
  c.temp[0].low_enabled = 1;
  c.temp[0].low_c100 = 700;  // not below high - 2 * hysteresis
  EXPECT_EQ(sentinela_device_create(&c, write_cb, &sink), nullptr);
}

TEST(CApi, PoolIsBoundedAndSlotsAreReused) {
  Sink sink;
  std::vector<sentinela_device*> devices;
  for (int i = 0; i < 64; ++i) {
    sentinela_device* d = sentinela_device_create(nullptr, write_cb, &sink);
    if (d == nullptr) {
      break;
    }
    devices.push_back(d);
  }
  EXPECT_EQ(devices.size(), 4U);  // SENTINELA_MAX_DEVICES default
  EXPECT_EQ(sentinela_device_create(nullptr, write_cb, &sink), nullptr);
  sentinela_device_destroy(devices[1]);
  EXPECT_NE(sentinela_device_create(nullptr, write_cb, &sink), nullptr);
  for (sentinela_device* d : devices) {
    sentinela_device_destroy(d);
  }
}

TEST(CApi, EndToEndHelloEventAckAndStats) {
  Sink sink;
  const sentinela_config c = small_config();
  sentinela_device* d = sentinela_device_create(&c, write_cb, &sink);
  ASSERT_NE(d, nullptr);
  ASSERT_EQ(sentinela_device_on_connect(d, 0), SENTINELA_OK);
  ASSERT_EQ(sink.frames.size(), 1U);
  char line[256];
  EXPECT_GT(sentinela_format_frame(sink.frames[0].data(), sink.frames[0].size(), line, sizeof line), 0U);
  EXPECT_STREQ(line, "HELLO seq=0 fw=0.1.0 probes=1 boot=CAFE0001 config=0");

  sentinela_readings r;
  sentinela_readings_defaults(&r);
  r.temp_c[0] = 900;
  r.power = SENTINELA_POWER_MAINS;
  ASSERT_EQ(sentinela_device_on_readings(d, &r, 0), SENTINELA_OK);
  ASSERT_EQ(sentinela_device_poll(d, 1000), SENTINELA_OK);
  ASSERT_EQ(sink.frames.size(), 2U);
  sentinela_format_frame(sink.frames[1].data(), sink.frames[1].size(), line, sizeof line);
  EXPECT_STREQ(line,
               "ALARM_EVENT seq=1 boot=CAFE0001 id=1 TEMP_HIGH ch=0 raise value=9.00C threshold=8.00C");

  sentinela_stats s;
  ASSERT_EQ(sentinela_device_get_stats(d, &s), SENTINELA_OK);
  EXPECT_EQ(s.events_raised, 1U);
  EXPECT_EQ(s.outbox_depth, 1U);
  EXPECT_EQ(s.hello_sent, 1U);

  const auto ack = ack_frame(0xCAFE0001, 1);
  ASSERT_EQ(sentinela_device_on_bytes(d, ack.data(), ack.size(), 1100), SENTINELA_OK);
  sentinela_device_get_stats(d, &s);
  EXPECT_EQ(s.acks_applied, 1U);
  EXPECT_EQ(s.outbox_depth, 0U);

  sentinela_device_poll(d, 10000);  // telemetry
  EXPECT_EQ(sink.frames.size(), 3U);
  sentinela_device_destroy(d);
}

TEST(CApi, WriteCallbackFailureIsCounted) {
  Sink sink;
  sink.result = 0;
  const sentinela_config c = small_config();
  sentinela_device* d = sentinela_device_create(&c, write_cb, &sink);
  ASSERT_NE(d, nullptr);
  sentinela_device_on_connect(d, 0);
  sentinela_stats s;
  sentinela_device_get_stats(d, &s);
  EXPECT_EQ(s.write_failures, 1U);
  EXPECT_EQ(s.hello_sent, 0U);
  sentinela_device_destroy(d);
}

TEST(CApi, FormatFrameReturnsZeroForGarbage) {
  const uint8_t junk[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
  char buf[32] = "x";
  EXPECT_EQ(sentinela_format_frame(junk, sizeof junk, buf, sizeof buf), 0U);
  EXPECT_STREQ(buf, "");
}

TEST(CApi, RemoteConfigIsAppliedFromInboundBytes) {
  Sink sink;
  const sentinela_config c = small_config();
  sentinela_device* d = sentinela_device_create(&c, write_cb, &sink);
  ASSERT_NE(d, nullptr);
  EXPECT_EQ(sentinela_device_config_version(d), 0U);
  EXPECT_EQ(sentinela_device_config_version(nullptr), 0U);
  sentinela_device_on_connect(d, 0);

  sentinela::ConfigMessage m;
  m.config_version = 4;
  m.probe[0].high_c = 1000;
  std::uint8_t payload[sentinela::kConfigSize];
  ASSERT_EQ(sentinela::encode(m, payload, sizeof payload), sentinela::kConfigSize);
  std::vector<std::uint8_t> f(sentinela::kMaxFrame);
  f.resize(sentinela::encode_frame(sentinela::kTypeConfig, 0, payload, sizeof payload, f.data(),
                                   f.size()));
  ASSERT_EQ(sentinela_device_on_bytes(d, f.data(), f.size(), 100), SENTINELA_OK);
  EXPECT_EQ(sentinela_device_config_version(d), 4U);
  sentinela_stats s;
  ASSERT_EQ(sentinela_device_get_stats(d, &s), SENTINELA_OK);
  EXPECT_EQ(s.configs_applied, 1U);
  EXPECT_EQ(s.configs_rejected, 0U);
  EXPECT_EQ(s.configs_stale, 0U);

  char line[256];
  const auto& last = sink.frames.back();
  EXPECT_GT(sentinela_format_frame(last.data(), last.size(), line, sizeof line), 0U);
  EXPECT_STREQ(line, "CONFIG_RESULT seq=1 version=4 applied");
  sentinela_device_destroy(d);
  EXPECT_EQ(sentinela_device_config_version(d), 0U);  // destroyed handle
}
