// Device <-> fake server over the seeded fault link (drop, duplicate, reorder, corrupt).
//
// The scenario is scripted, so the list of alarm events is known. Every run asserts that each
// event reaches the server exactly once (dedupe by boot_id + event_id) and that the outbox ends
// empty. The reference-seed tests also assert EXACT numbers (retransmissions, simulated time to
// empty); they never change because the PRNG and the simulation are integer-only. The numbers
// are published in core/README.md (simulated, host test).
#include <gtest/gtest.h>

#include <map>
#include <utility>
#include <vector>

#include "sentinela/device.hpp"
#include "sentinela/parser.hpp"
#include "support/fake_clock.hpp"
#include "support/fault_link.hpp"

using namespace sentinela;
using namespace testsupport;

namespace {

constexpr std::uint32_t kBoot = 0x1A2B3C4D;
constexpr std::uint32_t kStepMs = 10;
constexpr std::uint32_t kLastEventMs = 1430U * 1000U;  // the last scripted event is raised here
constexpr std::uint32_t kGiveUpMs = 3U * 3600U * 1000U;
constexpr std::uint32_t kEpoch0 = 1765360000;

DeviceConfig device_config() {
  DeviceConfig c;
  c.probe_count = 2;
  c.has_door = true;
  for (auto& t : c.temp) {
    t.raise_delay_ms = 60000;
    t.clear_delay_ms = 30000;
  }
  c.temp[1].low = 200;
  c.temp[1].low_enabled = true;
  c.fault_delay_ms = 120000;
  c.door.max_open_ms = 60000;
  c.power.loss_delay_ms = 30000;
  c.telemetry_interval_ms = 30000;
  c.boot_id = kBoot;
  return c;
}

// Scripted inputs, in simulated seconds (sampled every 5 s).
Readings readings_at(std::uint32_t s) {
  Readings r;
  r.temp_c[0] = (s >= 100 && s < 300) ? 900 : 350;
  r.temp_c[1] = (s >= 900 && s < 1100) ? kNoReading : ((s >= 1200 && s < 1400) ? 50 : 450);
  r.door = (s >= 400 && s < 600) ? kDoorOpen : kDoorClosed;
  r.power = (s >= 700 && s < 800) ? kPowerBattery : kPowerMains;
  r.battery_mv = 4100;
  r.epoch_s = kEpoch0 + s;
  return r;
}

struct Expected {
  std::uint32_t id;
  std::uint8_t code;
  std::uint8_t channel;
  std::uint8_t kind;
  std::int16_t value;
  std::int16_t threshold;
  std::uint32_t uptime_s;
};

// The events the scenario must produce, in event_id order.
const std::vector<Expected>& expected_events() {
  static const std::vector<Expected> e = {
      {1, 1, 0, 1, 900, 800, 160},   // TEMP_HIGH raise: 900 from t=100, delay 60 s
      {2, 1, 0, 2, 350, 800, 330},   // clear: back at t=300, clear delay 30 s
      {3, 4, 0, 1, 1, 1, 460},       // DOOR_OPEN raise: open at 400, limit 1 min
      {4, 4, 0, 2, 3, 1, 600},       // DOOR_OPEN clear: open 200 s = 3 min
      {5, 5, 0, 1, 0, 0, 730},       // POWER_LOSS raise: battery at 700, delay 30 s
      {6, 5, 0, 2, 0, 0, 800},       // POWER_LOSS clear
      {7, 3, 1, 1, 0, 0, 1015},      // PROBE_FAULT raise: last valid 895 + 120 s
      {8, 3, 1, 2, 0, 0, 1100},      // PROBE_FAULT clear
      {9, 2, 1, 1, 50, 200, 1260},   // TEMP_LOW raise: probe 1 at 0.50 C from t=1200
      {10, 2, 1, 2, 450, 200, 1430}, // TEMP_LOW clear
  };
  return e;
}

/// Fake server: parser + ACK on every ALARM_EVENT, dedupe by (boot_id, event_id).
class FakeServer {
 public:
  explicit FakeServer(Transport& tp) : tp_(tp) {}

  void on_bytes(const std::uint8_t* data, std::size_t len) {
    parser_.feed(data, len, [this](const Frame& f) { on_frame(f); });
  }

  std::map<std::pair<std::uint32_t, std::uint32_t>, AlarmEvent> events;
  std::uint32_t event_frames = 0;       // ALARM_EVENT frames received, duplicates included
  std::uint32_t duplicate_events = 0;
  std::uint32_t conflicting_duplicates = 0;  // same id, different content: must stay 0
  std::uint32_t acks_sent = 0;
  std::uint32_t hellos = 0;
  std::map<std::uint32_t, bool> telemetry_counters;
  const Parser& parser() const { return parser_; }

 private:
  void on_frame(const Frame& f) {
    if (check_payload_length(f) != DecodeStatus::ok) {
      return;
    }
    if (f.type == kTypeHello) {
      ++hellos;
    } else if (f.type == kTypeTelemetry) {
      Telemetry t;
      decode(f.payload, f.len, t);
      telemetry_counters[t.counter] = true;
    } else if (f.type == kTypeAlarmEvent) {
      AlarmEvent e;
      decode(f.payload, f.len, e);
      ++event_frames;
      const auto key = std::make_pair(e.boot_id, e.event_id);
      auto it = events.find(key);
      if (it == events.end()) {
        events.emplace(key, e);
      } else {
        ++duplicate_events;
        const AlarmEvent& o = it->second;
        if (o.code != e.code || o.value != e.value || o.uptime_s != e.uptime_s) {
          ++conflicting_duplicates;
        }
      }
      send_ack(e.boot_id, e.event_id);  // acknowledge duplicates again, without re-applying
    }
  }

  void send_ack(std::uint32_t boot, std::uint32_t id) {
    Ack a;
    a.boot_id = boot;
    a.event_id = id;
    std::uint8_t payload[kAckSize];
    encode(a, payload, sizeof payload);
    std::uint8_t frame[kHeaderSize + kAckSize + kCrcSize];
    const std::size_t n = encode_frame(kTypeAck, seq_++, payload, sizeof payload, frame, sizeof frame);
    tp_.write(frame, n);
    ++acks_sent;
  }

  Transport& tp_;
  Parser parser_;
  std::uint8_t seq_ = 0;
};

struct Outage {
  std::uint32_t from_s = 0;
  std::uint32_t to_s = 0;  // 0 = no outage
};

struct Result {
  bool emptied = false;
  std::uint32_t empty_at_ms = 0;   // simulated time at which all events were raised and the outbox was empty
  DeviceStats device;
  LinkStats up;    // device -> server
  LinkStats down;  // server -> device
  std::uint32_t stored = 0;
  std::uint32_t event_frames = 0;
  std::uint32_t duplicate_events = 0;
  std::uint32_t conflicting_duplicates = 0;
  std::uint32_t acks_sent = 0;
  std::uint32_t telemetry_unique = 0;
  std::uint32_t hellos = 0;
  bool content_ok = false;
};

bool content_matches(const FakeServer& srv) {
  const auto& want = expected_events();
  if (srv.events.size() != want.size()) {
    return false;
  }
  for (const Expected& w : want) {
    auto it = srv.events.find({kBoot, w.id});
    if (it == srv.events.end()) {
      return false;
    }
    const AlarmEvent& e = it->second;
    if (e.code != w.code || e.channel != w.channel || e.kind != w.kind || e.value != w.value ||
        e.threshold != w.threshold || e.uptime_s != w.uptime_s || e.epoch_s != kEpoch0 + w.uptime_s ||
        e.reserved != 0) {
      return false;
    }
  }
  return true;
}

Result run(std::uint64_t seed, const FaultConfig& up_cfg, const FaultConfig& down_cfg,
           Outage outage = {}) {
  FakeClock clock;
  FaultyLink link(seed, clock, up_cfg, down_cfg);
  Device device(device_config(), link.side_a());
  FakeServer server(link.side_b());
  Result res;
  bool connected = false;
  device.on_connect(0);
  connected = true;
  for (std::uint32_t t = 0; t <= kGiveUpMs; t += kStepMs) {
    clock.set(t);
    link.deliver([&](const std::uint8_t* p, std::size_t n) { device.on_bytes(p, n, t); },
                 [&](const std::uint8_t* p, std::size_t n) { server.on_bytes(p, n); });
    if (outage.to_s != 0) {
      const std::uint32_t s = t / 1000;
      if (connected && t % 1000 == 0 && s == outage.from_s) {
        device.on_disconnect();
        connected = false;
      } else if (!connected && t % 1000 == 0 && s == outage.to_s) {
        device.on_connect(t);
        connected = true;
      }
    }
    if (t % 5000 == 0) {  // sensors keep being sampled after the script ends (all normal)
      device.on_readings(readings_at(t / 1000), t);
    }
    device.poll(t);
    if (device.stats().events_raised == 10 && device.outbox().empty()) {
      res.emptied = true;
      res.empty_at_ms = t;
      break;
    }
  }
  res.device = device.stats();
  res.up = link.stats_a_to_b();
  res.down = link.stats_b_to_a();
  res.stored = static_cast<std::uint32_t>(server.events.size());
  res.event_frames = server.event_frames;
  res.duplicate_events = server.duplicate_events;
  res.conflicting_duplicates = server.conflicting_duplicates;
  res.acks_sent = server.acks_sent;
  res.telemetry_unique = static_cast<std::uint32_t>(server.telemetry_counters.size());
  res.hellos = server.hellos;
  res.content_ok = content_matches(server);
  return res;
}

FaultConfig clean() { return FaultConfig{}; }

// 30% loss each way plus duplication, reordering and corruption.
FaultConfig mixed() {
  FaultConfig c;
  c.drop_ppm = 300000;
  c.duplicate_ppm = 100000;
  c.reorder_ppm = 150000;
  c.corrupt_ppm = 50000;
  c.delay_ms = 20;
  return c;
}

void expect_all_events_stored_exactly_once(const Result& r) {
  EXPECT_TRUE(r.emptied);
  EXPECT_EQ(r.device.events_raised, 10U);
  EXPECT_EQ(r.stored, 10U);
  EXPECT_TRUE(r.content_ok);
  EXPECT_EQ(r.conflicting_duplicates, 0U);
  EXPECT_EQ(r.device.outbox_depth, 0U);
  EXPECT_EQ(r.device.outbox_overflows, 0U);
  // Every received ALARM_EVENT frame is either the first copy or a counted duplicate.
  EXPECT_EQ(r.event_frames, r.stored + r.duplicate_events);
  EXPECT_EQ(r.acks_sent, r.event_frames);
}

}  // namespace

TEST(FaultLink, FaultyLinkIsDeterministicPerSeed) {
  const Result a = run(7, mixed(), mixed());
  const Result b = run(7, mixed(), mixed());
  EXPECT_EQ(a.empty_at_ms, b.empty_at_ms);
  EXPECT_EQ(a.device.retransmissions, b.device.retransmissions);
  EXPECT_EQ(a.up.dropped, b.up.dropped);
  const Result c = run(8, mixed(), mixed());
  EXPECT_TRUE(c.up.dropped != a.up.dropped || c.device.retransmissions != a.device.retransmissions ||
              c.empty_at_ms != a.empty_at_ms);
}

TEST(FaultLink, CleanLinkNeedsNoRetransmissions) {
  const Result r = run(1, clean(), clean());
  expect_all_events_stored_exactly_once(r);
  EXPECT_EQ(r.device.retransmissions, 0U);
  EXPECT_EQ(r.duplicate_events, 0U);
  EXPECT_EQ(r.device.event_sends, 10U);
  EXPECT_EQ(r.hellos, 1U);
  EXPECT_EQ(r.up.dropped, 0U);
  // The last event (t=1430 s) is sent at once; the ACK returns after two 10 ms link delays.
  EXPECT_EQ(r.empty_at_ms, kLastEventMs + 20U);
}

TEST(FaultLink, ReferenceSeedMixedFaultsExactNumbers) {
  const Result r = run(42, mixed(), mixed());
  expect_all_events_stored_exactly_once(r);
  // Exact, deterministic results for seed 42 (simulated, host test).
  EXPECT_EQ(r.device.events_raised, 10U);
  EXPECT_EQ(r.device.event_sends, 21U);       // 10 first sends + 11 retransmissions
  EXPECT_EQ(r.device.retransmissions, 11U);
  EXPECT_EQ(r.duplicate_events, 7U);          // copies the server received and de-duplicated
  EXPECT_EQ(r.empty_at_ms, 1430040U);         // 40 ms after the last event was raised (t=1430 s)
  EXPECT_EQ(r.up.sent, 69U);
  EXPECT_EQ(r.up.dropped, 25U);
  EXPECT_EQ(r.up.corrupted, 2U);
  EXPECT_EQ(r.down.dropped, 5U);
  EXPECT_EQ(r.telemetry_unique, 26U);
}

TEST(FaultLink, ReferenceSeedWithLinkOutageExactNumbers) {
  Outage outage;
  outage.from_s = 380;  // link down while the door alarm is raised and cleared
  outage.to_s = 700;
  const Result r = run(42, mixed(), mixed(), outage);
  expect_all_events_stored_exactly_once(r);
  EXPECT_EQ(r.device.hello_sent, 2U);  // connect and reconnect; HELLO is not retransmitted
  EXPECT_EQ(r.device.event_sends, 25U);
  EXPECT_EQ(r.device.retransmissions, 15U);
  EXPECT_EQ(r.duplicate_events, 7U);
  EXPECT_EQ(r.empty_at_ms, 1430080U);
}

TEST(FaultLink, TenSeedsAt30PercentLossEachWayWithMixedFaults) {
  for (std::uint64_t seed = 1; seed <= 10; ++seed) {
    const Result r = run(seed, mixed(), mixed());
    SCOPED_TRACE("seed " + std::to_string(seed));
    expect_all_events_stored_exactly_once(r);
    EXPECT_GT(r.up.dropped, 0U);
    EXPECT_LT(r.empty_at_ms, kLastEventMs + 15U * 60U * 1000U);
  }
}

TEST(FaultLink, TenSeedsWithHeavyOneWayAckLoss) {
  FaultConfig down = mixed();
  down.drop_ppm = 700000;  // 70% of ACKs lost: many duplicates, still exactly-once storage
  for (std::uint64_t seed = 100; seed < 110; ++seed) {
    const Result r = run(seed, mixed(), down);
    SCOPED_TRACE("seed " + std::to_string(seed));
    expect_all_events_stored_exactly_once(r);
  }
}

TEST(FaultLink, OutageWithManySeeds) {
  Outage outage;
  outage.from_s = 380;
  outage.to_s = 700;
  for (std::uint64_t seed = 200; seed < 205; ++seed) {
    const Result r = run(seed, mixed(), mixed(), outage);
    SCOPED_TRACE("seed " + std::to_string(seed));
    expect_all_events_stored_exactly_once(r);
  }
}
