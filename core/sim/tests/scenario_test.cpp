#include <gtest/gtest.h>

#include <cstdlib>
#include <string>
#include <vector>

#include "headless.hpp"
#include "scenario.hpp"
#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"

using namespace sentinela;
using namespace sentinela::sim;

namespace {

const char* kHeader =
    "device id=sim-test-01 probes=2 door=yes telemetry=30\n"
    "temp 0 high=8.0 low=-2.0 hyst=0.5 raise=600 clear=90\n"
    "door max_open=120\n"
    "power delay=15\n"
    "fault delay=45\n";

Scenario parse_ok(const std::string& body) {
  Scenario s;
  std::string err;
  EXPECT_TRUE(parse_scenario(std::string(kHeader) + body, s, err)) << err;
  return s;
}

std::string parse_error(const std::string& text) {
  Scenario s;
  std::string err;
  EXPECT_FALSE(parse_scenario(text, s, err));
  return err;
}

}  // namespace

TEST(ScenarioParse, ReadsConfigAndComments) {
  Scenario s = parse_ok("# a comment\nat 0 temp 0 3.5   # trailing comment\nend 100\n");
  EXPECT_EQ(s.device_id, "sim-test-01");
  EXPECT_EQ(s.config.probe_count, 2);
  EXPECT_TRUE(s.config.has_door);
  EXPECT_EQ(s.config.telemetry_interval_ms, 30000U);
  EXPECT_EQ(s.config.temp[0].high, 800);
  EXPECT_TRUE(s.config.temp[0].low_enabled);
  EXPECT_EQ(s.config.temp[0].low, -200);
  EXPECT_EQ(s.config.temp[0].hysteresis, 50);
  EXPECT_EQ(s.config.temp[0].raise_delay_ms, 600000U);
  EXPECT_EQ(s.config.temp[0].clear_delay_ms, 90000U);
  EXPECT_EQ(s.config.door.max_open_ms, 120000U);
  EXPECT_EQ(s.config.power.loss_delay_ms, 15000U);
  EXPECT_EQ(s.config.fault_delay_ms, 45000U);
  EXPECT_EQ(s.end_ms, 100000U);
}

TEST(ScenarioParse, LowOffDisablesTheLowLimit) {
  Scenario s = parse_ok("temp 0 low=off\nend 10\n");
  EXPECT_FALSE(s.config.temp[0].low_enabled);
}

TEST(ScenarioParse, ErrorsCarryLineNumbers) {
  EXPECT_EQ(parse_error("device id=sim-a probes=1\nbogus 1\nend 5\n"),
            "line 2: unknown directive 'bogus'");
  EXPECT_EQ(parse_error("# c\ntemp 0 high=8\n"), "line 2: 'temp' before the 'device' line");
  EXPECT_EQ(parse_error("device id=Bad_ID\n"), "line 1: device id must match [a-z0-9-]{3,32}");
  EXPECT_EQ(parse_error("device id=sim-a probes=9\n"), "line 1: probes must be 1..4");
  EXPECT_EQ(parse_error("device id=sim-a probes=1\nat 0 temp 3 1.0\nend 5\n"),
            "line 2: probe index '3' out of range (device has 1 probes)");
  EXPECT_EQ(parse_error("device id=sim-a probes=1 door=no\nat 5 door open\nend 5\n"),
            "line 2: device has door=no");
  EXPECT_EQ(parse_error("device id=sim-a\nat x temp 0 1\nend 5\n"), "line 2: bad time 'x'");
  EXPECT_EQ(parse_error("device id=sim-a\nramp 10 5 temp 0 1 2\nend 5\n"),
            "line 2: ramp end must be after its start");
  EXPECT_EQ(parse_error("device id=sim-a\ntemp 0 high=oops\nend 5\n"),
            "line 2: bad high limit 'oops'");
  EXPECT_EQ(parse_error("device id=sim-a\ntemp 0 hyst=0\nend 5\n"), "line 2: bad hysteresis '0'");
  EXPECT_EQ(parse_error("device id=sim-a\ntemp 0 colour=red\nend 5\n"),
            "line 2: unknown temp key 'colour'");
  EXPECT_EQ(parse_error("device id=sim-a\ntemp 0 high=2 low=1 hyst=1\nend 5\n"),
            "line 2: invalid temperature config (hyst must be > 0 and low < high - 2*hyst)");
  EXPECT_EQ(parse_error("device id=sim-a\ndoor max=5\nend 5\n"),
            "line 2: expected: door max_open=SECONDS (positive)");
  EXPECT_EQ(parse_error("device id=sim-a\n"), "no 'end' line");
  EXPECT_EQ(parse_error("end 5\n"), "line 1: 'end' before the 'device' line");
  EXPECT_EQ(parse_error(""), "no 'device' line");
  EXPECT_EQ(parse_error("device id=sim-a\nend 5\nend 6\n"), "line 3: duplicate 'end' line");
}

TEST(ScenarioParse, LoadReportsMissingFile) {
  Scenario s;
  std::string err;
  EXPECT_FALSE(load_scenario("/nonexistent/x.scn", s, err));
  EXPECT_EQ(err, "/nonexistent/x.scn: cannot open file");
}

TEST(ScenarioReadings, RampInterpolatesThenHolds) {
  Scenario s = parse_ok("at 0 temp 0 1.0\nramp 100 200 temp 0 2.0 6.0\nend 300\n");
  EXPECT_EQ(s.readings_at(0).temp_c[0], 100);
  EXPECT_EQ(s.readings_at(99000).temp_c[0], 100);      // before the ramp: earlier `at`
  EXPECT_EQ(s.readings_at(100000).temp_c[0], 200);     // ramp start
  EXPECT_EQ(s.readings_at(125000).temp_c[0], 300);     // 25%
  EXPECT_EQ(s.readings_at(150000).temp_c[0], 400);     // 50%
  EXPECT_EQ(s.readings_at(175000).temp_c[0], 500);
  EXPECT_EQ(s.readings_at(200000).temp_c[0], 600);     // ramp end
  EXPECT_EQ(s.readings_at(299000).temp_c[0], 600);     // holds B
}

TEST(ScenarioReadings, LaterStepsOverrideEarlierOnes) {
  Scenario s = parse_ok(
      "at 0 temp 0 1.0\nat 50 temp 0 4.0\nat 50 temp 0 5.0\nramp 100 200 temp 0 5.0 7.0\n"
      "at 150 temp 0 none\nend 300\n");
  EXPECT_EQ(s.readings_at(60000).temp_c[0], 500);  // same time: the later line wins
  EXPECT_EQ(s.readings_at(120000).temp_c[0], 540);
  EXPECT_EQ(s.readings_at(150000).temp_c[0], kNoReading);
  EXPECT_EQ(s.readings_at(250000).temp_c[0], kNoReading);  // `at` after the ramp end wins
}

TEST(ScenarioReadings, UnsetProbeHasNoReadingAndDefaults) {
  Scenario s = parse_ok("at 0 temp 0 3.0\nend 10\n");
  Readings r = s.readings_at(0);
  EXPECT_EQ(r.temp_c[1], kNoReading);
  EXPECT_EQ(r.door, kDoorClosed);
  EXPECT_EQ(r.power, kPowerMains);
}

TEST(ScenarioReadings, DoorAndPowerFollowTheirSteps) {
  Scenario s = parse_ok(
      "at 10 door open\nat 20 door closed\nat 30 power battery\nat 40 power mains\nend 100\n");
  EXPECT_EQ(s.readings_at(9000).door, kDoorClosed);
  EXPECT_EQ(s.readings_at(10000).door, kDoorOpen);
  EXPECT_EQ(s.readings_at(20000).door, kDoorClosed);
  EXPECT_EQ(s.readings_at(29000).power, kPowerMains);
  EXPECT_EQ(s.readings_at(30000).power, kPowerBattery);
  EXPECT_EQ(s.readings_at(40000).power, kPowerMains);
}

TEST(ScenarioReadings, NoDoorSensorReportsNone) {
  Scenario s;
  std::string err;
  ASSERT_TRUE(parse_scenario("device id=sim-nodoor door=no\nend 5\n", s, err)) << err;
  EXPECT_EQ(s.readings_at(0).door, kDoorNone);
}

// ---------------------------------------------------------------------------------------------
// Headless runs of the shipped scenarios.

namespace {

struct Event {
  std::uint8_t code;
  std::uint8_t kind;
  std::uint8_t channel;
  std::uint32_t uptime_s;
};

struct ScenarioRun {
  std::vector<Event> events;  // first transmission of every event, in event_id order
  std::size_t telemetry = 0;
  std::size_t acks = 0;
};

ScenarioRun run_scenario(const std::string& name) {
  Scenario s;
  std::string err;
  EXPECT_TRUE(load_scenario(std::string(SENTINELA_SCENARIO_DIR) + "/" + name, s, err)) << err;
  ScenarioRun run;
  std::uint32_t seen = 0;
  run_headless(s, 0xC0FFEE, 1700000000U,
               [&](std::uint32_t, bool to_server, const std::uint8_t* f, std::size_t n) {
                 Frame fr;
                 ASSERT_EQ(decode_frame(f, n, fr), FrameStatus::ok);
                 if (!to_server) {
                   ++run.acks;
                   return;
                 }
                 if (fr.type == kTypeTelemetry) {
                   ++run.telemetry;
                 } else if (fr.type == kTypeAlarmEvent) {
                   AlarmEvent e;
                   ASSERT_EQ(decode(fr.payload, fr.len, e), DecodeStatus::ok);
                   if (e.event_id > seen) {
                     seen = e.event_id;
                     run.events.push_back({e.code, e.kind, e.channel, e.uptime_s});
                   }
                 }
               });
  return run;
}

void expect_event(const ScenarioRun& run, std::size_t i, AlarmCode code, AlarmKind kind,
                  std::uint8_t channel, std::uint32_t expected_s) {
  ASSERT_LT(i, run.events.size());
  const Event& e = run.events[i];
  EXPECT_EQ(e.code, static_cast<std::uint8_t>(code)) << "event " << i;
  EXPECT_EQ(e.kind, static_cast<std::uint8_t>(kind)) << "event " << i;
  EXPECT_EQ(e.channel, channel) << "event " << i;
  EXPECT_NEAR(static_cast<double>(e.uptime_s), static_cast<double>(expected_s), 5.0)
      << "event " << i;
}

}  // namespace

TEST(Scenarios, NormalRaisesNothing) {
  ScenarioRun run = run_scenario("normal.scn");
  EXPECT_TRUE(run.events.empty());
  EXPECT_GT(run.telemetry, 30U);  // 2400 s at one per 60 s
  EXPECT_EQ(run.acks, 0U);
}

TEST(Scenarios, DoorLeftOpen) {
  ScenarioRun run = run_scenario("door-left-open.scn");
  ASSERT_EQ(run.events.size(), 2U);
  expect_event(run, 0, AlarmCode::door_open, AlarmKind::raise, 0, 360);
  expect_event(run, 1, AlarmCode::door_open, AlarmKind::clear, 0, 600);
  EXPECT_EQ(run.acks, 2U);
}

TEST(Scenarios, ColdRoomWarming) {
  ScenarioRun run = run_scenario("cold-room-warming.scn");
  ASSERT_EQ(run.events.size(), 1U);
  expect_event(run, 0, AlarmCode::temp_high, AlarmKind::raise, 0, 2153);
}

TEST(Scenarios, PowerOutage) {
  ScenarioRun run = run_scenario("power-outage.scn");
  ASSERT_EQ(run.events.size(), 4U);
  expect_event(run, 0, AlarmCode::power_loss, AlarmKind::raise, 0, 150);
  expect_event(run, 1, AlarmCode::temp_high, AlarmKind::raise, 0, 2820);
  expect_event(run, 2, AlarmCode::power_loss, AlarmKind::clear, 0, 3120);
  expect_event(run, 3, AlarmCode::temp_high, AlarmKind::clear, 0, 3820);
}

// ---------------------------------------------------------------------------------------------
// Remote configuration: a CONFIG frame injected into the headless run at a simulated time.

namespace {

// The CONFIG that equals what the scenario's device already runs (second granularity).
ConfigMessage config_like(const Scenario& s, std::uint32_t version) {
  ConfigMessage m;
  m.config_version = version;
  for (std::size_t i = 0; i < kMaxProbes; ++i) {
    const TemperatureConfig& t = s.config.temp[i];
    m.probe[i].flags = t.low_enabled ? kConfigFlagLowEnabled : 0;
    m.probe[i].high_c = t.high;
    m.probe[i].low_c = t.low;
    m.probe[i].hysteresis_c = static_cast<std::uint16_t>(t.hysteresis);
    m.probe[i].raise_delay_s = static_cast<std::uint16_t>(t.raise_delay_ms / kMsPerSecond);
    m.probe[i].clear_delay_s = static_cast<std::uint16_t>(t.clear_delay_ms / kMsPerSecond);
  }
  m.door_max_open_s = static_cast<std::uint16_t>(s.config.door.max_open_ms / kMsPerSecond);
  m.power_loss_delay_s = static_cast<std::uint16_t>(s.config.power.loss_delay_ms / kMsPerSecond);
  m.fault_delay_s = static_cast<std::uint16_t>(s.config.fault_delay_ms / kMsPerSecond);
  m.telemetry_interval_s =
      static_cast<std::uint16_t>(s.config.telemetry_interval_ms / kMsPerSecond);
  return m;
}

std::vector<std::uint8_t> config_frame(const ConfigMessage& m) {
  std::uint8_t payload[kConfigSize];
  encode(m, payload, sizeof payload);
  std::vector<std::uint8_t> out(kMaxFrame);
  out.resize(encode_frame(kTypeConfig, 0, payload, sizeof payload, out.data(), out.size()));
  return out;
}

struct ConfigRun {
  std::vector<Event> events;
  std::vector<std::int16_t> thresholds;  // of the events above
  std::vector<std::uint8_t> results;     // CONFIG_RESULT codes, in order
  std::size_t config_frames_logged = 0;
};

Scenario load(const std::string& name) {
  Scenario s;
  std::string err;
  EXPECT_TRUE(load_scenario(std::string(SENTINELA_SCENARIO_DIR) + "/" + name, s, err)) << err;
  return s;
}

ConfigRun run_with_config(const Scenario& s, const std::vector<InboundFrame>& inbound) {
  ConfigRun run;
  std::uint32_t seen = 0;
  run_headless(
      s, 0xC0FFEE, 1700000000U,
      [&](std::uint32_t, bool to_server, const std::uint8_t* f, std::size_t n) {
        Frame fr;
        ASSERT_EQ(decode_frame(f, n, fr), FrameStatus::ok);
        if (!to_server && fr.type == kTypeConfig) {
          ++run.config_frames_logged;
        } else if (to_server && fr.type == kTypeConfigResult) {
          ConfigResult r;
          ASSERT_EQ(decode(fr.payload, fr.len, r), DecodeStatus::ok);
          run.results.push_back(r.result);
        } else if (to_server && fr.type == kTypeAlarmEvent) {
          AlarmEvent e;
          ASSERT_EQ(decode(fr.payload, fr.len, e), DecodeStatus::ok);
          if (e.event_id > seen) {
            seen = e.event_id;
            run.events.push_back({e.code, e.kind, e.channel, e.uptime_s});
            run.thresholds.push_back(e.threshold);
          }
        }
      },
      inbound);
  return run;
}

}  // namespace

TEST(ScenarioRemoteConfig, LoweringTheHighLimitMidRunRaisesTempHighEarlier) {
  const Scenario s = load("cold-room-warming.scn");
  // Baseline: TEMP_HIGH is raised at about 2153 s (limit 8.00 C).
  const ConfigRun baseline = run_with_config(s, {});
  ASSERT_EQ(baseline.events.size(), 1U);
  EXPECT_NEAR(static_cast<double>(baseline.events[0].uptime_s), 2153.0, 5.0);
  EXPECT_EQ(baseline.thresholds[0], 800);
  EXPECT_TRUE(baseline.results.empty());

  // At t=600 s the server lowers the limit to 5.00 C (the ramp is at 4.92 C). 5.00 C is crossed
  // at about 618 s, so the alarm is raised 900 s later, at about 1520 s.
  ConfigMessage m = config_like(s, 1);
  m.probe[0].high_c = 500;
  const ConfigRun run = run_with_config(s, {{600000, config_frame(m)}});
  EXPECT_EQ(run.config_frames_logged, 1U);
  ASSERT_EQ(run.results.size(), 1U);
  EXPECT_EQ(run.results[0], static_cast<std::uint8_t>(ConfigResultCode::applied));
  ASSERT_EQ(run.events.size(), 1U);
  EXPECT_EQ(run.events[0].code, static_cast<std::uint8_t>(AlarmCode::temp_high));
  EXPECT_EQ(run.events[0].kind, static_cast<std::uint8_t>(AlarmKind::raise));
  EXPECT_NEAR(static_cast<double>(run.events[0].uptime_s), 1520.0, 5.0);
  EXPECT_EQ(run.thresholds[0], 500);
  EXPECT_LT(run.events[0].uptime_s, baseline.events[0].uptime_s);
}

TEST(ScenarioRemoteConfig, ARejectedConfigLeavesTheScenarioOutcomeUnchanged) {
  const Scenario s = load("cold-room-warming.scn");
  ConfigMessage m = config_like(s, 1);
  m.probe[0].high_c = 500;
  m.telemetry_interval_s = 1;  // invalid: the whole message is refused
  const ConfigRun run = run_with_config(s, {{600000, config_frame(m)}});
  ASSERT_EQ(run.results.size(), 1U);
  EXPECT_EQ(run.results[0], static_cast<std::uint8_t>(ConfigResultCode::rejected));
  ASSERT_EQ(run.events.size(), 1U);
  EXPECT_NEAR(static_cast<double>(run.events[0].uptime_s), 2153.0, 5.0);
  EXPECT_EQ(run.thresholds[0], 800);
}

// ---------------------------------------------------------------------------------------------
// Anomaly detector scenarios: synthetic signals fed to the device on the simulated clock.

namespace {

struct AnomalyRun {
  std::vector<AnomalyEvent> events;  // first transmission of each event_id
  std::size_t alarm_events = 0;
  std::size_t acks = 0;
  std::size_t frames = 0;
};

AnomalyRun run_anomaly_scenario(const Scenario& s) {
  AnomalyRun run;
  std::uint32_t seen = 0;
  run_headless(s, 0xC0FFEE, 1700000000U,
               [&](std::uint32_t, bool to_server, const std::uint8_t* f, std::size_t n) {
                 Frame fr;
                 ASSERT_EQ(decode_frame(f, n, fr), FrameStatus::ok);
                 ++run.frames;
                 if (!to_server) {
                   ++run.acks;
                   return;
                 }
                 if (fr.type == kTypeAlarmEvent) {
                   ++run.alarm_events;
                 } else if (fr.type == kTypeAnomalyEvent) {
                   AnomalyEvent e;
                   ASSERT_EQ(decode(fr.payload, fr.len, e), DecodeStatus::ok);
                   if (e.event_id > seen) {
                     seen = e.event_id;
                     run.events.push_back(e);
                   }
                 }
               });
  return run;
}

}  // namespace

TEST(ScenarioSignals, ParseSignalAndAnomalyLines) {
  Scenario s = parse_ok(
      "anomaly learn=50 calibration=20\n"
      "at 0 signal sound normal seed=7\n"
      "at 60 signal sound bearing level=0.01 to=0.05 over=120\n"
      "at 90 signal vibration imbalance\n"
      "at 200 signal sound off\n"
      "end 300\n");
  ASSERT_EQ(s.signals.size(), 4U);
  EXPECT_EQ(s.signals[0].channel, 0);
  EXPECT_EQ(s.signals[0].mode, SignalMode::normal);
  EXPECT_EQ(s.signal_seed[0], 7U);
  EXPECT_EQ(s.signal_seed[1], 2U);
  EXPECT_EQ(s.signals[1].mode, SignalMode::bearing);
  EXPECT_TRUE(s.signals[1].ramp);
  EXPECT_DOUBLE_EQ(s.signals[1].level, 0.01);
  EXPECT_DOUBLE_EQ(s.signals[1].level_to, 0.05);
  EXPECT_EQ(s.signals[1].over_ms, 120000U);
  EXPECT_EQ(s.signals[2].channel, 1);
  EXPECT_EQ(s.signals[3].mode, SignalMode::off);
  EXPECT_TRUE(s.has_signal(0));
  EXPECT_TRUE(s.has_signal(1));
  EXPECT_EQ(s.config.anomaly[0].learn_windows, 50U);
  EXPECT_EQ(s.config.anomaly[1].learn_windows, 50U);
  EXPECT_EQ(s.config.anomaly[0].calibration_windows, 20U);
}

TEST(ScenarioSignals, NoSignalLineNoSignalChannel) {
  Scenario s = parse_ok("end 10\n");
  EXPECT_FALSE(s.has_signal(0));
  EXPECT_FALSE(s.has_signal(1));
  EXPECT_EQ(s.config.anomaly[0].learn_windows, 600U);  // the detector defaults
}

TEST(ScenarioSignals, ErrorsCarryLineNumbers) {
  const std::string head(kHeader);
  EXPECT_NE(parse_error(head + "at 0 signal sound imbalance\nend 5\n").find("line 6"),
            std::string::npos);
  EXPECT_NE(parse_error(head + "at 0 signal vibration bearing\nend 5\n").find("vibration mode"),
            std::string::npos);
  EXPECT_NE(parse_error(head + "at 0 signal engine normal\nend 5\n").find("expected: at T signal"),
            std::string::npos);
  EXPECT_NE(parse_error(head + "at 0 signal sound bearing level=-1\nend 5\n").find("bad level"),
            std::string::npos);
  EXPECT_NE(parse_error(head + "at 0 signal sound bearing to=0.1\nend 5\n").find("a ramp needs"),
            std::string::npos);
  EXPECT_NE(
      parse_error(head + "at 0 signal sound normal level=0.1 to=0.2 over=5\nend 5\n").find("a ramp needs"),
      std::string::npos);
  EXPECT_NE(parse_error(head + "at 0 signal sound normal seed=0\nend 5\n").find("seed"),
            std::string::npos);
  EXPECT_NE(parse_error(head + "anomaly learn=1\nend 5\n").find("anomaly learn"), std::string::npos);
  EXPECT_NE(parse_error(head + "anomaly\nend 5\n").find("expected: anomaly"), std::string::npos);
  EXPECT_NE(parse_error(head + "anomaly calibration=5\nend 5\n").find("needs learn"),
            std::string::npos);
}

TEST(ScenarioSignals, BearingWearRaisesAnAnomalyOnTheSoundChannel) {
  Scenario s;
  std::string err;
  ASSERT_TRUE(load_scenario(std::string(SENTINELA_SCENARIO_DIR) + "/compressor-bearing-wear.scn", s, err))
      << err;
  const AnomalyRun run = run_anomaly_scenario(s);
  for (const AnomalyEvent& e : run.events) {
    std::printf("[simulated] ANOMALY_EVENT id=%u uptime=%us channel=%u kind=%u score=%.2f threshold=%.2f band=%u\n",
                e.event_id, e.uptime_s, e.channel, e.kind, e.score_x100 / 100.0,
                e.threshold_x100 / 100.0, e.top_band);
  }
  EXPECT_EQ(run.alarm_events, 0U);
  ASSERT_EQ(run.events.size(), 1U);  // raised once, never cleared (the tone keeps growing)
  const AnomalyEvent& e = run.events[0];
  EXPECT_EQ(e.channel, 0);
  EXPECT_EQ(e.kind, static_cast<std::uint8_t>(AlarmKind::raise));
  EXPECT_EQ(e.event_id, 1U);
  EXPECT_NEAR(static_cast<double>(e.uptime_s), 653.0, 15.0);  // documented in the scenario file
  EXPECT_GT(e.uptime_s, 600U);                                // not before the tone starts
  EXPECT_GT(e.score_x100, e.threshold_x100);
  EXPECT_GE(e.threshold_x100, 200);
  EXPECT_EQ(e.epoch_s, 1700000000U + e.uptime_s);
  EXPECT_LT(e.top_band, kBands);
  EXPECT_EQ(run.acks, 1U);  // the loopback server acknowledges ANOMALY_EVENTs like alarms
}

TEST(ScenarioSignals, VibrationImbalanceRaisesAndClearsOnTheVibrationChannel) {
  const Scenario s = parse_ok(
      "anomaly learn=30\n"
      "at 0 temp 0 4.0\n"
      "at 0 temp 1 4.0\n"
      "at 0 signal vibration normal\n"
      "at 100 signal vibration imbalance\n"
      "at 130 signal vibration normal\n"
      "end 200\n");
  const AnomalyRun run = run_anomaly_scenario(s);
  ASSERT_EQ(run.events.size(), 2U);
  EXPECT_EQ(run.events[0].channel, 1);
  EXPECT_EQ(run.events[0].kind, static_cast<std::uint8_t>(AlarmKind::raise));
  EXPECT_NEAR(static_cast<double>(run.events[0].uptime_s), 105.0, 3.0);  // 5 windows of 0.96 s
  EXPECT_EQ(run.events[1].kind, static_cast<std::uint8_t>(AlarmKind::clear));
  EXPECT_NEAR(static_cast<double>(run.events[1].uptime_s), 140.0, 3.0);  // back to normal + 10 windows
  EXPECT_EQ(run.acks, 2U);
}

TEST(ScenarioSignals, SensorOffStopsTheDetector) {
  // Learning needs 30 windows (~29 s); the sensor is off from 10 s to 150 s, so the faulty signal
  // after it still falls in the calibration phase and raises nothing.
  const Scenario s = parse_ok(
      "anomaly learn=30\n"
      "at 0 temp 0 4.0\n"
      "at 0 temp 1 4.0\n"
      "at 0 signal vibration normal\n"
      "at 10 signal vibration off\n"
      "at 150 signal vibration imbalance\n"
      "end 170\n");
  const AnomalyRun run = run_anomaly_scenario(s);
  EXPECT_TRUE(run.events.empty());
}

TEST(ScenarioSignals, ScenariosWithoutSignalsNeverFeedTheDetectors) {
  const Scenario s = parse_ok("at 0 temp 0 4.0\nat 0 temp 1 4.0\nend 600\n");
  const AnomalyRun run = run_anomaly_scenario(s);
  EXPECT_TRUE(run.events.empty());
  EXPECT_EQ(run.alarm_events, 0U);
}
