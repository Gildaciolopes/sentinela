// ANOMALY_EVENT in the messages, the formatter, the shared outbox, the Device and the C API.
#include <gtest/gtest.h>

#include <string>
#include <vector>

#include "sentinela/c_api.h"
#include "sentinela/device.hpp"
#include "sentinela/format.hpp"
#include "support/fake_clock.hpp"
#include "synth_signal.hpp"

using namespace sentinela;
using testsupport::CaptureTransport;
using testsupport::make_ack_frame;

namespace {

constexpr std::uint32_t kBoot = 0x1A2B3C4D;

AnomalyEvent sample_event() {
  AnomalyEvent e;
  e.boot_id = kBoot;
  e.event_id = 7;
  e.epoch_s = 1765370000U;
  e.uptime_s = 5400;
  e.channel = 0;
  e.kind = 1;
  e.score_x100 = 742;
  e.threshold_x100 = 400;
  e.top_band = 11;
  return e;
}

std::vector<std::uint8_t> anomaly_frame(const AnomalyEvent& e, std::uint8_t seq = 30) {
  std::uint8_t payload[kAnomalyEventSize];
  encode(e, payload, sizeof payload);
  std::vector<std::uint8_t> out(kMaxFrame);
  out.resize(encode_frame(kTypeAnomalyEvent, seq, payload, sizeof payload, out.data(), out.size()));
  return out;
}

std::string line(const std::vector<std::uint8_t>& f) {
  char buf[kMaxFormattedLine];
  const std::size_t n = format_frame(f.data(), f.size(), buf, sizeof buf);
  EXPECT_EQ(n, std::string(buf).size());
  return buf;
}

}  // namespace

// ---- messages ----

TEST(AnomalyMessage, LayoutIs24BytesLittleEndian) {
  std::uint8_t p[kAnomalyEventSize];
  ASSERT_EQ(encode(sample_event(), p, sizeof p), 24U);
  EXPECT_EQ(p[0], 0x4D);   // boot_id
  EXPECT_EQ(p[4], 0x07);   // event_id
  EXPECT_EQ(p[16], 0);     // channel
  EXPECT_EQ(p[17], 1);     // kind
  EXPECT_EQ(p[18], 0xE6);  // score 742 = 0x02E6
  EXPECT_EQ(p[19], 0x02);
  EXPECT_EQ(p[20], 0x90);  // threshold 400 = 0x0190
  EXPECT_EQ(p[21], 0x01);
  EXPECT_EQ(p[22], 11);    // top_band
  EXPECT_EQ(p[23], 0);     // reserved
}

TEST(AnomalyMessage, RoundTripAndStrictLength) {
  std::uint8_t p[kAnomalyEventSize + 1] = {};
  ASSERT_EQ(encode(sample_event(), p, sizeof p), kAnomalyEventSize);
  AnomalyEvent out;
  ASSERT_EQ(decode(p, kAnomalyEventSize, out), DecodeStatus::ok);
  EXPECT_EQ(out.boot_id, kBoot);
  EXPECT_EQ(out.event_id, 7U);
  EXPECT_EQ(out.epoch_s, 1765370000U);
  EXPECT_EQ(out.uptime_s, 5400U);
  EXPECT_EQ(out.channel, 0);
  EXPECT_EQ(out.kind, 1);
  EXPECT_EQ(out.score_x100, 742);
  EXPECT_EQ(out.threshold_x100, 400);
  EXPECT_EQ(out.top_band, 11);
  EXPECT_EQ(decode(p, kAnomalyEventSize - 1, out), DecodeStatus::bad_length);
  EXPECT_EQ(decode(p, kAnomalyEventSize + 1, out), DecodeStatus::bad_length);
  EXPECT_EQ(decode(nullptr, kAnomalyEventSize, out), DecodeStatus::bad_length);
  EXPECT_EQ(encode(sample_event(), p, kAnomalyEventSize - 1), 0U);
  EXPECT_EQ(encode(sample_event(), nullptr, 24), 0U);
}

TEST(AnomalyMessage, CheckPayloadLengthKnowsTheType) {
  const std::vector<std::uint8_t> f = anomaly_frame(sample_event());
  Frame fr;
  ASSERT_EQ(decode_frame(f.data(), f.size(), fr), FrameStatus::ok);
  EXPECT_EQ(fr.type, 0x04);
  EXPECT_EQ(check_payload_length(fr), DecodeStatus::ok);
}

TEST(AnomalyFormat, RaiseAndClearLines) {
  EXPECT_EQ(line(anomaly_frame(sample_event())),
            "ANOMALY_EVENT seq=30 boot=1A2B3C4D id=7 sound raise score=7.42 threshold=4.00 band=11");
  AnomalyEvent e = sample_event();
  e.channel = 1;
  e.kind = 2;
  e.score_x100 = 180;
  e.threshold_x100 = 400;
  e.top_band = kNoBand;
  EXPECT_EQ(line(anomaly_frame(e, 31)),
            "ANOMALY_EVENT seq=31 boot=1A2B3C4D id=7 vibration clear score=1.80 threshold=4.00 band=--");
  e.score_x100 = 5;
  EXPECT_EQ(line(anomaly_frame(e, 31)),
            "ANOMALY_EVENT seq=31 boot=1A2B3C4D id=7 vibration clear score=0.05 threshold=4.00 band=--");
}

TEST(AnomalyFormat, WrongLengthIsFlagged) {
  std::uint8_t payload[23] = {};
  std::vector<std::uint8_t> out(kMaxFrame);
  out.resize(encode_frame(kTypeAnomalyEvent, 9, payload, sizeof payload, out.data(), out.size()));
  EXPECT_EQ(line(out), "ANOMALY_EVENT seq=9 BAD_LENGTH len=23");
}

// ---- outbox ----

TEST(AnomalyOutbox, SharesTheQueueTheScheduleAndTheAck) {
  Outbox box;
  AlarmEvent a;
  a.boot_id = kBoot;
  a.event_id = 1;
  AnomalyEvent n = sample_event();
  n.event_id = 2;
  box.push(a);
  box.push(n);
  ASSERT_EQ(box.size(), 2U);
  EXPECT_FALSE(box.at(0).is_anomaly);
  EXPECT_TRUE(box.at(1).is_anomaly);
  std::vector<bool> kinds;
  box.send_due(0, [&](const Outbox::Entry& e) {
    kinds.push_back(e.is_anomaly);
    return true;
  });
  EXPECT_EQ(kinds, (std::vector<bool>{false, true}));
  // Not due again before 5 s; due after.
  EXPECT_EQ(box.send_due(4999, [](const Outbox::Entry&) { return true; }), 0U);
  EXPECT_EQ(box.send_due(5000, [](const Outbox::Entry&) { return true; }), 2U);
  EXPECT_TRUE(box.ack(kBoot, 2));  // an ACK removes an anomaly event like an alarm
  EXPECT_EQ(box.size(), 1U);
  EXPECT_FALSE(box.at(0).is_anomaly);
  EXPECT_TRUE(box.ack(kBoot, 1));
  EXPECT_TRUE(box.empty());
}

namespace {
AlarmEvent alarm_ev(std::uint32_t id) {
  AlarmEvent a;
  a.boot_id = kBoot;
  a.event_id = id;
  return a;
}
AnomalyEvent anomaly_ev(std::uint32_t id, std::uint8_t kind = 1) {
  AnomalyEvent n = sample_event();
  n.event_id = id;
  n.kind = kind;
  return n;
}
}  // namespace

TEST(AnomalyOutbox, FullOfAnomaliesAnAlarmEvictsTheOldestAnomaly) {
  Outbox box;
  for (std::uint32_t i = 1; i <= Outbox::kCapacity; ++i) {
    EXPECT_FALSE(box.push(anomaly_ev(i)));
  }
  EXPECT_TRUE(box.push(alarm_ev(100)));
  ASSERT_EQ(box.size(), Outbox::kCapacity);
  EXPECT_EQ(box.at(0).anomaly.event_id, 2U);  // event 1 evicted
  EXPECT_FALSE(box.at(Outbox::kCapacity - 1).is_anomaly);
  EXPECT_EQ(box.at(Outbox::kCapacity - 1).event.event_id, 100U);
  EXPECT_EQ(box.counters().overflows, 1U);
  EXPECT_EQ(box.counters().anomaly_evictions, 1U);
  EXPECT_EQ(box.counters().anomaly_drops, 0U);
}

TEST(AnomalyOutbox, AlarmsAreNeverDisplacedByAnomalies) {
  Outbox box;
  for (std::uint32_t i = 1; i <= 3; ++i) {
    box.push(alarm_ev(i));
  }
  for (std::uint32_t i = 10; i < 10 + Outbox::kCapacity - 3; ++i) {
    box.push(anomaly_ev(i));
  }
  ASSERT_EQ(box.size(), Outbox::kCapacity);
  EXPECT_TRUE(box.push(alarm_ev(50)));  // evicts the oldest anomaly (10), keeps alarms 1-3
  EXPECT_EQ(box.at(0).event.event_id, 1U);
  EXPECT_EQ(box.at(3).anomaly.event_id, 11U);
  EXPECT_TRUE(box.push(anomaly_ev(60)));  // evicts the oldest anomaly again
  EXPECT_EQ(box.at(0).event.event_id, 1U);
  EXPECT_EQ(box.at(1).event.event_id, 2U);
  EXPECT_EQ(box.at(2).event.event_id, 3U);
  EXPECT_EQ(box.counters().anomaly_evictions, 2U);
}

TEST(AnomalyOutbox, FullOfAlarmsANewAnomalyIsDroppedAndAnAlarmEvictsTheOldestAlarm) {
  Outbox box;
  for (std::uint32_t i = 1; i <= Outbox::kCapacity; ++i) {
    box.push(alarm_ev(i));
  }
  EXPECT_TRUE(box.push(anomaly_ev(99)));
  ASSERT_EQ(box.size(), Outbox::kCapacity);
  EXPECT_EQ(box.at(0).event.event_id, 1U);
  for (std::size_t i = 0; i < box.size(); ++i) {
    EXPECT_FALSE(box.at(i).is_anomaly);
  }
  EXPECT_EQ(box.counters().anomaly_drops, 1U);
  EXPECT_EQ(box.counters().anomaly_evictions, 0U);
  EXPECT_EQ(box.counters().overflows, 1U);
  EXPECT_TRUE(box.push(alarm_ev(200)));  // alarm vs alarm: oldest alarm goes
  EXPECT_EQ(box.at(0).event.event_id, 2U);
  EXPECT_EQ(box.counters().overflows, 2U);
  EXPECT_EQ(box.counters().anomaly_drops, 1U);
}

// ---- device ----

namespace {

DeviceConfig vib_config() {
  DeviceConfig c;
  c.boot_id = kBoot;
  c.telemetry_interval_ms = 1000000;
  c.temp[0].raise_delay_ms = 1000;
  c.anomaly[1].learn_windows = 20;  // calibration 10: 30 windows of 0.96 s
  c.anomaly_enabled[0] = false;
  return c;
}

constexpr std::size_t kVibWindow = 256 * 6;

// Feeds `windows` windows of the synthetic vibration signal in chunks of 1000 samples.
void feed_vibration(Device& d, synth::Machine& m, std::uint32_t& t_ms, std::size_t windows,
                    synth::Fault fault = synth::Fault::none) {
  std::vector<float> chunk;
  for (std::size_t left = windows * kVibWindow; left > 0;) {
    const std::size_t n = left < 1000 ? left : 1000;
    chunk.resize(n);
    for (float& s : chunk) {
      s = m.next(fault);
    }
    t_ms += static_cast<std::uint32_t>(n * 1000 / 1600);
    d.on_samples(kAnomalyChannelVibration, chunk.data(), n, t_ms);
    left -= n;
  }
}

}  // namespace

TEST(AnomalyDevice, NoEventsWhileLearningAndCalibrating) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  d.on_connect(0);
  synth::Machine m(1, 11);
  std::uint32_t t = 0;
  feed_vibration(d, m, t, 29);
  ASSERT_NE(d.anomaly_detector(1), nullptr);
  EXPECT_EQ(d.anomaly_detector(1)->state(), AnomalyState::calibrating);
  EXPECT_EQ(tp.count(kTypeAnomalyEvent), 0U);
  EXPECT_EQ(d.stats().anomaly_events, 0U);
}

TEST(AnomalyDevice, FaultBecomesAnAnomalyEventThatIsAckedLikeAnAlarm) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  d.on_connect(0);
  synth::Machine m(1, 11);
  std::uint32_t t = 0;
  feed_vibration(d, m, t, 40);
  EXPECT_EQ(d.anomaly_detector(1)->state(), AnomalyState::normal);
  EXPECT_EQ(tp.count(kTypeAnomalyEvent), 0U);
  feed_vibration(d, m, t, 8, synth::Fault::imbalance);
  ASSERT_EQ(tp.count(kTypeAnomalyEvent), 1U);
  const Frame f = tp.decode(tp.first_of(kTypeAnomalyEvent));
  AnomalyEvent e;
  ASSERT_EQ(decode(f.payload, f.len, e), DecodeStatus::ok);
  EXPECT_EQ(e.boot_id, kBoot);
  EXPECT_EQ(e.event_id, 1U);
  EXPECT_EQ(e.channel, 1);
  EXPECT_EQ(e.kind, 1);
  EXPECT_GE(e.score_x100, e.threshold_x100);
  EXPECT_GE(e.threshold_x100, 200);
  EXPECT_LT(e.top_band, kBands);
  EXPECT_GE(e.uptime_s, 40U * 960U / 1000U);  // stamped with the time of the chunk
  EXPECT_LE(e.uptime_s, t / 1000);
  EXPECT_EQ(d.stats().anomaly_events, 1U);
  EXPECT_EQ(d.stats().events_raised, 1U);
  EXPECT_EQ(d.stats().event_sends, 1U);
  EXPECT_EQ(d.outbox().size(), 1U);

  // Not acknowledged: retransmitted by the outbox schedule (5 s later), same event_id.
  d.poll(t + 5000);
  ASSERT_EQ(tp.count(kTypeAnomalyEvent), 2U);
  EXPECT_EQ(d.stats().retransmissions, 1U);
  const Frame again = tp.decode(tp.last_of(kTypeAnomalyEvent));
  AnomalyEvent e2;
  ASSERT_EQ(decode(again.payload, again.len, e2), DecodeStatus::ok);
  EXPECT_EQ(e2.event_id, 1U);

  const std::vector<std::uint8_t> ack = make_ack_frame(kBoot, 1);
  d.on_bytes(ack.data(), ack.size(), t + 5100);
  EXPECT_EQ(d.stats().acks_applied, 1U);
  EXPECT_TRUE(d.outbox().empty());
  d.poll(t + 100000);
  EXPECT_EQ(tp.count(kTypeAnomalyEvent), 2U);  // nothing more once acknowledged
}

TEST(AnomalyDevice, RelearnFromAnomalyQueuesAClearThenLearnsAgain) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  d.on_connect(0);
  synth::Machine m(1, 11);
  std::uint32_t t = 0;
  feed_vibration(d, m, t, 40);
  feed_vibration(d, m, t, 8, synth::Fault::imbalance);
  ASSERT_EQ(d.anomaly_detector(1)->state(), AnomalyState::anomaly);
  ASSERT_EQ(tp.count(kTypeAnomalyEvent), 1U);
  d.relearn_anomaly(kAnomalyChannelVibration, t + 10);
  EXPECT_EQ(d.anomaly_detector(1)->state(), AnomalyState::learning);
  ASSERT_EQ(tp.count(kTypeAnomalyEvent), 2U);
  const Frame f = tp.decode(tp.last_of(kTypeAnomalyEvent));
  AnomalyEvent e;
  ASSERT_EQ(decode(f.payload, f.len, e), DecodeStatus::ok);
  EXPECT_EQ(e.kind, 2);  // clear
  EXPECT_EQ(e.channel, 1);
  EXPECT_EQ(e.event_id, 2U);
  EXPECT_GT(e.threshold_x100, 0);
  EXPECT_EQ(d.stats().anomaly_events, 2U);
  // Relearning while learning, a disabled or an unknown channel queues nothing.
  d.relearn_anomaly(kAnomalyChannelVibration, t + 20);
  d.relearn_anomaly(kAnomalyChannelSound, t + 20);
  d.relearn_anomaly(7, t + 20);
  EXPECT_EQ(tp.count(kTypeAnomalyEvent), 2U);
}

TEST(AnomalyDevice, SharesTheEventIdSequenceWithAlarms) {
  CaptureTransport tp;
  DeviceConfig c = vib_config();
  Device d(c, tp);
  d.on_connect(0);
  Readings r;
  r.temp_c[0] = 900;  // above 8.00 C
  d.on_readings(r, 0);
  d.poll(2000);  // TEMP_HIGH raised: event_id 1
  ASSERT_EQ(tp.count(kTypeAlarmEvent), 1U);
  synth::Machine m(1, 11);
  std::uint32_t t = 2000;
  feed_vibration(d, m, t, 40);
  feed_vibration(d, m, t, 8, synth::Fault::imbalance);
  ASSERT_EQ(tp.count(kTypeAnomalyEvent), 1U);
  const Frame f = tp.decode(tp.first_of(kTypeAnomalyEvent));
  AnomalyEvent e;
  ASSERT_EQ(decode(f.payload, f.len, e), DecodeStatus::ok);
  EXPECT_EQ(e.event_id, 2U);
  EXPECT_EQ(tp.event(tp.first_of(kTypeAlarmEvent)).event_id, 1U);
  EXPECT_EQ(d.active_alarms(), 0x01);  // telemetry bits are alarm codes only
}

TEST(AnomalyDevice, EventRaisedWhileOfflineWaitsForTheLink) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  synth::Machine m(1, 11);
  std::uint32_t t = 0;
  feed_vibration(d, m, t, 40);
  feed_vibration(d, m, t, 8, synth::Fault::imbalance);  // detection never depends on the link
  EXPECT_TRUE(tp.frames.empty());
  EXPECT_EQ(d.outbox().size(), 1U);
  d.on_connect(t);
  EXPECT_EQ(tp.type(0), kTypeHello);
  EXPECT_EQ(tp.type(1), kTypeAnomalyEvent);
}

TEST(AnomalyDevice, DisabledAndUnknownChannelsAreIgnored) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  std::vector<float> chunk(1536 * 40, 0.1F);
  d.on_samples(0, chunk.data(), chunk.size(), 1000);  // sound is disabled in vib_config()
  d.on_samples(2, chunk.data(), chunk.size(), 1000);
  d.on_samples(1, static_cast<const float*>(nullptr), 5, 1000);
  EXPECT_EQ(d.anomaly_detector(0)->windows(), 0U);
  EXPECT_EQ(d.anomaly_detector(2), nullptr);
}

TEST(AnomalyDevice, Int16SamplesFeedTheSameDetector) {
  CaptureTransport tp;
  Device d(vib_config(), tp);
  synth::Machine m(1, 11);
  std::vector<std::int16_t> pcm(kVibWindow * 2);
  for (auto& s : pcm) {
    s = static_cast<std::int16_t>(m.next() * 32767.0F);
  }
  d.on_samples(kAnomalyChannelVibration, pcm.data(), pcm.size(), 1000);
  EXPECT_EQ(d.anomaly_detector(1)->windows(), 2U);
}

TEST(AnomalyDevice, InvalidAnomalyConfigFallsBackToDefaults) {
  CaptureTransport tp;
  DeviceConfig c = vib_config();
  c.anomaly[1].frame_size = 1000;
  Device d(c, tp);
  EXPECT_FALSE(d.config_ok());
  EXPECT_TRUE(d.anomaly_detector(1)->ok());
  EXPECT_EQ(d.anomaly_detector(1)->config().frame_size, 256);
}

TEST(AnomalyDevice, HelloAndTelemetryAreUnchanged) {
  CaptureTransport tp;
  DeviceConfig c = vib_config();
  c.telemetry_interval_ms = 60000;
  Device d(c, tp);
  d.on_connect(0);
  Readings r;
  r.temp_c[0] = 400;
  d.on_readings(r, 0);
  d.poll(60000);
  ASSERT_EQ(tp.frames.size(), 2U);
  EXPECT_EQ(tp.frames[0].size(), kHeaderSize + kHelloSize + kCrcSize);
  EXPECT_EQ(tp.frames[1].size(), kHeaderSize + kTelemetrySize + kCrcSize);
}

// ---- C API ----

namespace {
struct Sink {
  std::vector<std::vector<std::uint8_t>> frames;
};
int write_cb(void* ctx, const uint8_t* frame, size_t len) {
  static_cast<Sink*>(ctx)->frames.emplace_back(frame, frame + len);
  return 1;
}
}  // namespace

TEST(AnomalyCApi, SamplesInEventOutAndArgumentChecks) {
  Sink sink;
  sentinela_config cfg;
  sentinela_config_defaults(&cfg);
  cfg.boot_id = 0xCAFE0002;
  sentinela_device* d = sentinela_device_create(&cfg, write_cb, &sink);
  ASSERT_NE(d, nullptr);
  const int16_t one = 0;
  EXPECT_EQ(sentinela_device_on_samples(nullptr, 1, &one, 1, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_samples(d, 1, nullptr, 5, 0), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_on_samples(d, 2, &one, 1, 0), SENTINELA_ERR_INVALID);
  EXPECT_EQ(sentinela_device_on_samples(d, 1, nullptr, 0, 0), SENTINELA_OK);
  EXPECT_EQ(sentinela_device_on_samples_f32(d, 2, nullptr, 0, 0), SENTINELA_ERR_INVALID);
  ASSERT_EQ(sentinela_device_on_connect(d, 0), SENTINELA_OK);

  // Default detector: 600 + 300 windows to calibrate, then an imbalance. Vibration, int16.
  synth::Machine m(1, 21);
  std::vector<int16_t> chunk(1536);
  uint32_t t = 0;
  auto feed = [&](std::size_t windows, synth::Fault f) {
    for (std::size_t w = 0; w < windows; ++w) {
      for (auto& s : chunk) {
        s = static_cast<int16_t>(m.next(f) * 32767.0F);
      }
      t += 960;
      ASSERT_EQ(sentinela_device_on_samples(d, 1, chunk.data(), chunk.size(), t), SENTINELA_OK);
    }
  };
  feed(900 + 10, synth::Fault::none);
  ASSERT_EQ(sink.frames.size(), 1U);  // HELLO only
  feed(8, synth::Fault::imbalance);
  ASSERT_EQ(sink.frames.size(), 2U);
  char buf[256];
  ASSERT_GT(sentinela_format_frame(sink.frames[1].data(), sink.frames[1].size(), buf, sizeof buf), 0U);
  EXPECT_EQ(std::string(buf).rfind("ANOMALY_EVENT seq=1 boot=CAFE0002 id=1 vibration raise score=", 0), 0U)
      << buf;
  EXPECT_EQ(sentinela_device_relearn_anomaly(nullptr, 1, t), SENTINELA_ERR_NULL);
  EXPECT_EQ(sentinela_device_relearn_anomaly(d, 2, t), SENTINELA_ERR_INVALID);
  ASSERT_EQ(sentinela_device_relearn_anomaly(d, 1, t + 5), SENTINELA_OK);
  ASSERT_EQ(sink.frames.size(), 3U);  // the clear that closes the raised alarm
  ASSERT_GT(sentinela_format_frame(sink.frames[2].data(), sink.frames[2].size(), buf, sizeof buf), 0U);
  EXPECT_EQ(std::string(buf).rfind("ANOMALY_EVENT seq=2 boot=CAFE0002 id=2 vibration clear score=", 0), 0U)
      << buf;
  sentinela_device_destroy(d);
}
