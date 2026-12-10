// Rows of the probe health table in docs/state-machines.md.
#include <gtest/gtest.h>

#include "sentinela/probe_health.hpp"

using namespace sentinela;
using State = ProbeHealth::State;

namespace {
ProbeHealthConfig cfg() {
  ProbeHealthConfig c;
  c.fault_delay_ms = 1000;
  return c;
}
}  // namespace

TEST(ProbeHealthRows, Ok_NoValidReadingForFaultDelay_RaisesProbeFault) {
  ProbeHealth m(3, cfg());
  EXPECT_FALSE(m.on_reading(true, 0));
  EXPECT_FALSE(m.poll(999));
  const MaybeTransition t = m.poll(1000);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::probe_fault);
  EXPECT_EQ(t->kind, AlarmKind::raise);
  EXPECT_EQ(t->channel, 3);
  EXPECT_EQ(t->value, 0);
  EXPECT_EQ(t->threshold, 0);
  EXPECT_EQ(m.state(), State::fault);
}

TEST(ProbeHealthRows, Fault_ValidReading_ClearsProbeFault) {
  ProbeHealth m(1, cfg());
  m.on_reading(true, 0);
  m.poll(1000);
  ASSERT_EQ(m.state(), State::fault);
  const MaybeTransition t = m.on_reading(true, 1500);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::probe_fault);
  EXPECT_EQ(t->kind, AlarmKind::clear);
  EXPECT_EQ(t->channel, 1);
  EXPECT_EQ(m.state(), State::ok);
}

TEST(ProbeHealth, TimerRestartsOnEveryValidReading) {
  ProbeHealth m(0, cfg());
  m.on_reading(true, 0);
  m.on_reading(true, 900);
  EXPECT_FALSE(m.poll(1899));
  EXPECT_TRUE(m.poll(1900).has_value());
}

TEST(ProbeHealth, InvalidReadingsDoNotRestartTheTimer) {
  ProbeHealth m(0, cfg());
  m.on_reading(true, 0);
  EXPECT_FALSE(m.on_reading(false, 500));
  EXPECT_FALSE(m.on_reading(false, 999));
  EXPECT_TRUE(m.on_reading(false, 1000).has_value());  // raised even though readings keep coming
}

TEST(ProbeHealth, AtBootTheTimerStartsAtTheFirstPoll) {
  ProbeHealth m(0, cfg());
  EXPECT_FALSE(m.poll(5000));  // first poll starts the timer, never raises
  EXPECT_FALSE(m.poll(5999));
  EXPECT_TRUE(m.poll(6000).has_value());
}

TEST(ProbeHealth, FaultStaysRaisedWithoutValidReadings) {
  ProbeHealth m(0, cfg());
  m.poll(0);
  EXPECT_TRUE(m.poll(1000).has_value());
  EXPECT_FALSE(m.poll(2000));
  EXPECT_FALSE(m.on_reading(false, 3000));
  EXPECT_EQ(m.state(), State::fault);
}

TEST(ProbeHealth, ClockWrap) {
  ProbeHealth m(0, cfg());
  const std::uint32_t start = 0xFFFFFF00U;
  m.on_reading(true, start);
  EXPECT_FALSE(m.poll(start + 999));
  EXPECT_TRUE(m.poll(start + 1000).has_value());
}
