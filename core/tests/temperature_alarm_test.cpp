// One named test per row of the temperature table in docs/state-machines.md (SC-001), plus the
// notes below it: boundaries, invalid readings, configuration change, clock wrap.
#include <gtest/gtest.h>

#include "sentinela/temperature_alarm.hpp"

using namespace sentinela;
using State = TemperatureAlarm::State;

namespace {

// high 8.00, low 2.00, hysteresis 1.00, raise 1000 ms, clear 500 ms (small numbers for tests).
TemperatureConfig cfg() {
  TemperatureConfig c;
  c.high = 800;
  c.low = 200;
  c.low_enabled = true;
  c.hysteresis = 100;
  c.raise_delay_ms = 1000;
  c.clear_delay_ms = 500;
  return c;
}

void expect_event(const MaybeTransition& t, AlarmCode code, AlarmKind kind, std::int16_t value,
                  std::int16_t threshold, std::uint8_t channel = 0) {
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, code);
  EXPECT_EQ(t->kind, kind);
  EXPECT_EQ(t->value, value);
  EXPECT_EQ(t->threshold, threshold);
  EXPECT_EQ(t->channel, channel);
}

// Drives a machine into HIGH_ALARM at t=1000 ms with the latest reading 912.
void to_high_alarm(TemperatureAlarm& m) {
  EXPECT_FALSE(m.on_reading(900, 0));
  EXPECT_FALSE(m.on_reading(900, 500));
  EXPECT_TRUE(m.on_reading(912, 1000).has_value());
  ASSERT_EQ(m.state(), State::high_alarm);
}

void to_low_alarm(TemperatureAlarm& m) {
  EXPECT_FALSE(m.on_reading(100, 0));
  EXPECT_TRUE(m.on_reading(80, 1000).has_value());
  ASSERT_EQ(m.state(), State::low_alarm);
}

}  // namespace

// ---- rows ----

TEST(TemperatureRows, Normal_AboveHigh_StartsHighPending) {
  TemperatureAlarm m(0, cfg());
  EXPECT_FALSE(m.on_reading(801, 0));
  EXPECT_EQ(m.state(), State::high_pending);
}

TEST(TemperatureRows, Normal_BelowLow_StartsLowPending) {
  TemperatureAlarm m(0, cfg());
  EXPECT_FALSE(m.on_reading(199, 0));
  EXPECT_EQ(m.state(), State::low_pending);
}

TEST(TemperatureRows, HighPending_BackAtOrBelowHigh_ReturnsToNormalSilently) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  EXPECT_FALSE(m.on_reading(800, 100));  // exactly at the limit counts as back
  EXPECT_EQ(m.state(), State::normal);
}

TEST(TemperatureRows, HighPending_TimerReached_RaisesTempHigh) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  expect_event(m.on_reading(912, 1000), AlarmCode::temp_high, AlarmKind::raise, 912, 800);
  EXPECT_EQ(m.state(), State::high_alarm);
}

TEST(TemperatureRows, HighAlarm_AtOrBelowHighMinusHysteresis_StartsClearing) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  EXPECT_FALSE(m.on_reading(700, 1100));  // exactly high - hysteresis
  EXPECT_EQ(m.state(), State::high_clearing);
}

TEST(TemperatureRows, HighClearing_AboveMargin_ReturnsToHighAlarmSilently) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  m.on_reading(650, 1100);
  EXPECT_FALSE(m.on_reading(701, 1200));
  EXPECT_EQ(m.state(), State::high_alarm);
}

TEST(TemperatureRows, HighClearing_TimerReached_ClearsTempHigh) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  m.on_reading(650, 1100);
  expect_event(m.on_reading(640, 1600), AlarmCode::temp_high, AlarmKind::clear, 640, 800);
  EXPECT_EQ(m.state(), State::normal);
}

TEST(TemperatureRows, LowPending_BackAtOrAboveLow_ReturnsToNormalSilently) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(100, 0);
  EXPECT_FALSE(m.on_reading(200, 100));
  EXPECT_EQ(m.state(), State::normal);
}

TEST(TemperatureRows, LowPending_TimerReached_RaisesTempLow) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(100, 0);
  expect_event(m.on_reading(80, 1000), AlarmCode::temp_low, AlarmKind::raise, 80, 200);
  EXPECT_EQ(m.state(), State::low_alarm);
}

TEST(TemperatureRows, LowAlarm_AtOrAboveLowPlusHysteresis_StartsClearing) {
  TemperatureAlarm m(0, cfg());
  to_low_alarm(m);
  EXPECT_FALSE(m.on_reading(300, 1100));  // exactly low + hysteresis
  EXPECT_EQ(m.state(), State::low_clearing);
}

TEST(TemperatureRows, LowClearing_BelowMargin_ReturnsToLowAlarmSilently) {
  TemperatureAlarm m(0, cfg());
  to_low_alarm(m);
  m.on_reading(350, 1100);
  EXPECT_FALSE(m.on_reading(299, 1200));
  EXPECT_EQ(m.state(), State::low_alarm);
}

TEST(TemperatureRows, LowClearing_TimerReached_ClearsTempLow) {
  TemperatureAlarm m(0, cfg());
  to_low_alarm(m);
  m.on_reading(350, 1100);
  expect_event(m.on_reading(360, 1600), AlarmCode::temp_low, AlarmKind::clear, 360, 200);
  EXPECT_EQ(m.state(), State::normal);
}

// ---- boundaries and notes ----

TEST(Temperature, ExactlyAtHighLimitDoesNotStartDelay) {
  TemperatureAlarm m(0, cfg());
  EXPECT_FALSE(m.on_reading(800, 0));
  EXPECT_EQ(m.state(), State::normal);
  EXPECT_FALSE(m.poll(100000));
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, ExactlyAtLowLimitDoesNotStartDelay) {
  TemperatureAlarm m(0, cfg());
  EXPECT_FALSE(m.on_reading(200, 0));
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, LowDisabledNeverStartsLowPending) {
  TemperatureConfig c = cfg();
  c.low_enabled = false;
  TemperatureAlarm m(0, c);
  EXPECT_FALSE(m.on_reading(-3000, 0));
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, DelayExpiresOnPollWithoutNewReadings) {
  TemperatureAlarm m(2, cfg());
  m.on_reading(900, 0);
  EXPECT_FALSE(m.poll(999));
  expect_event(m.poll(1000), AlarmCode::temp_high, AlarmKind::raise, 900, 800, 2);
}

TEST(Temperature, ClearDelayExpiresOnPoll) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  m.on_reading(600, 1100);
  EXPECT_FALSE(m.poll(1599));
  expect_event(m.poll(1600), AlarmCode::temp_high, AlarmKind::clear, 600, 800);
}

TEST(Temperature, HighAlarmStaysBetweenMarginAndLimit) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  EXPECT_FALSE(m.on_reading(750, 1100));  // below high but not below high - hysteresis
  EXPECT_EQ(m.state(), State::high_alarm);
}

TEST(Temperature, ReadingAppliesOneTransitionThenTimerIsChecked) {
  // A reading that ends the pending state does not also raise: one transition per reading.
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  EXPECT_FALSE(m.on_reading(700, 5000));  // delay long past, but the reading is back inside
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, TimerIsCheckedAfterTheReadingIsApplied) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  // The reading that arrives exactly at expiry is above the limit: raise with that reading.
  expect_event(m.on_reading(950, 1000), AlarmCode::temp_high, AlarmKind::raise, 950, 800);
}

TEST(Temperature, ReadingBackInsideAndOutAgainRestartsTheTimer) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  m.on_reading(800, 400);  // back at the limit
  m.on_reading(900, 500);  // pending again: deadline 1500
  EXPECT_FALSE(m.poll(1499));
  EXPECT_TRUE(m.poll(1500).has_value());
}

TEST(Temperature, InvalidReadingsAreIgnoredAndTimersKeepRunning) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);
  EXPECT_FALSE(m.on_reading(kNoReading, 500));
  EXPECT_FALSE(m.on_reading(12501, 600));   // above +125.00 C
  EXPECT_FALSE(m.on_reading(-5501, 700));   // below -55.00 C
  EXPECT_EQ(m.state(), State::high_pending);
  // The timer kept running on the last valid reading (900).
  expect_event(m.poll(1000), AlarmCode::temp_high, AlarmKind::raise, 900, 800);
}

TEST(Temperature, InvalidReadingDoesNotEndPendingOrAlarm) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  EXPECT_FALSE(m.on_reading(kNoReading, 1100));
  EXPECT_EQ(m.state(), State::high_alarm);
}

TEST(Temperature, ValidRangeEdgesAreAccepted) {
  EXPECT_TRUE(is_valid_temperature(-5500));
  EXPECT_TRUE(is_valid_temperature(12500));
  EXPECT_FALSE(is_valid_temperature(-5501));
  EXPECT_FALSE(is_valid_temperature(12501));
  EXPECT_FALSE(is_valid_temperature(kNoReading));
}

TEST(Temperature, ConfigChangeWhileNormalResetsSilently) {
  TemperatureAlarm m(0, cfg());
  m.on_reading(900, 0);  // pending
  TemperatureConfig c = cfg();
  c.high = 1000;
  const auto r = m.set_config(c);
  EXPECT_TRUE(r.accepted);
  EXPECT_FALSE(r.clear.has_value());
  EXPECT_EQ(m.state(), State::normal);
  EXPECT_EQ(m.config().high, 1000);
}

TEST(Temperature, ConfigChangeWhileHighAlarmEmitsClearFirstThenResets) {
  TemperatureAlarm m(1, cfg());
  to_high_alarm(m);
  TemperatureConfig c = cfg();
  c.high = 1000;
  const auto r = m.set_config(c);
  EXPECT_TRUE(r.accepted);
  expect_event(r.clear, AlarmCode::temp_high, AlarmKind::clear, 912, 800, 1);  // old limit
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, ConfigChangeWhileHighClearingEmitsClear) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  m.on_reading(650, 1100);
  const auto r = m.set_config(cfg());
  expect_event(r.clear, AlarmCode::temp_high, AlarmKind::clear, 650, 800);
}

TEST(Temperature, ConfigChangeWhileLowAlarmEmitsLowClear) {
  TemperatureAlarm m(0, cfg());
  to_low_alarm(m);
  const auto r = m.set_config(cfg());
  expect_event(r.clear, AlarmCode::temp_low, AlarmKind::clear, 80, 200);
  EXPECT_EQ(m.state(), State::normal);
}

TEST(Temperature, InvalidConfigChangeIsRejectedAndChangesNothing) {
  TemperatureAlarm m(0, cfg());
  to_high_alarm(m);
  TemperatureConfig bad = cfg();
  bad.hysteresis = 0;
  const auto r = m.set_config(bad);
  EXPECT_FALSE(r.accepted);
  EXPECT_FALSE(r.clear.has_value());
  EXPECT_EQ(m.state(), State::high_alarm);
}

TEST(Temperature, ConfigValidation) {
  TemperatureConfig c;  // defaults
  EXPECT_TRUE(is_valid(c));
  EXPECT_EQ(c.high, 800);
  EXPECT_FALSE(c.low_enabled);
  EXPECT_EQ(c.hysteresis, 100);
  EXPECT_EQ(c.raise_delay_ms, 15U * 60U * 1000U);
  EXPECT_EQ(c.clear_delay_ms, 60U * 1000U);

  c.hysteresis = 0;
  EXPECT_FALSE(is_valid(c));
  c.hysteresis = -5;
  EXPECT_FALSE(is_valid(c));

  c = cfg();  // low 200, high 800, hyst 100: limit is 600
  c.low = 599;
  EXPECT_TRUE(is_valid(c));
  c.low = 600;  // must be strictly below high - 2 * hysteresis
  EXPECT_FALSE(is_valid(c));
  c.low = 700;
  EXPECT_FALSE(is_valid(c));
  c.low_enabled = false;  // an unused low limit is not checked
  EXPECT_TRUE(is_valid(c));
}

TEST(Temperature, InvalidConstructorConfigFallsBackToDefaults) {
  TemperatureConfig bad;
  bad.hysteresis = 0;
  TemperatureAlarm m(0, bad);
  EXPECT_EQ(m.config().hysteresis, 100);
}

TEST(Temperature, ClockWrapDuringPendingDelay) {
  TemperatureAlarm m(0, cfg());
  const std::uint32_t start = 0xFFFFFF00U;  // 256 ms before the 32-bit wrap
  m.on_reading(900, start);
  EXPECT_FALSE(m.poll(start + 500));   // wrapped: now = 0x000000F4
  EXPECT_FALSE(m.poll(start + 999));
  expect_event(m.poll(start + 1000), AlarmCode::temp_high, AlarmKind::raise, 900, 800);
}

TEST(Temperature, ClockWrapDuringClearingDelay) {
  TemperatureAlarm m(0, cfg());
  const std::uint32_t start = 0xFFFFFF00U;
  m.on_reading(900, start);
  m.poll(start + 1000);
  ASSERT_EQ(m.state(), State::high_alarm);
  m.on_reading(600, start + 1100);
  EXPECT_FALSE(m.poll(start + 1599));
  EXPECT_TRUE(m.poll(start + 1600).has_value());
}
