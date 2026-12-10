// Rows of the power table in docs/state-machines.md.
#include <gtest/gtest.h>

#include "sentinela/power_alarm.hpp"

using namespace sentinela;
using State = PowerAlarm::State;

namespace {
PowerConfig cfg() {
  PowerConfig c;
  c.loss_delay_ms = 30000;
  return c;
}
}  // namespace

TEST(PowerRows, Mains_OnBattery_StartsLossPendingSilently) {
  PowerAlarm m(cfg());
  EXPECT_FALSE(m.on_input(true, 0));
  EXPECT_EQ(m.state(), State::loss_pending);
}

TEST(PowerRows, LossPending_MainsBack_ReturnsToMainsSilently) {
  PowerAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_FALSE(m.on_input(false, 10000));
  EXPECT_EQ(m.state(), State::mains);
  EXPECT_FALSE(m.poll(60000));  // the cancelled timer never fires
}

TEST(PowerRows, LossPending_TimerReached_RaisesPowerLoss) {
  PowerAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_FALSE(m.poll(29999));
  const MaybeTransition t = m.poll(30000);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::power_loss);
  EXPECT_EQ(t->kind, AlarmKind::raise);
  EXPECT_EQ(t->channel, 0);
  EXPECT_EQ(t->value, 0);
  EXPECT_EQ(t->threshold, 0);
  EXPECT_EQ(m.state(), State::loss_alarm);
}

TEST(PowerRows, LossAlarm_MainsBack_ClearsPowerLoss) {
  PowerAlarm m(cfg());
  m.on_input(true, 0);
  m.poll(30000);
  const MaybeTransition t = m.on_input(false, 40000);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::power_loss);
  EXPECT_EQ(t->kind, AlarmKind::clear);
  EXPECT_EQ(m.state(), State::mains);
}

TEST(Power, RepeatingTheCurrentInputChangesNothing) {
  PowerAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_FALSE(m.on_input(true, 20000));  // does not restart the timer
  EXPECT_TRUE(m.poll(30000).has_value());
  EXPECT_FALSE(m.on_input(true, 40000));  // already in alarm
  EXPECT_TRUE(m.on_input(false, 50000).has_value());  // clear event emitted
  EXPECT_FALSE(m.on_input(false, 60000));  // mains while on mains
}

TEST(Power, ReadingAtExpiryRaisesWithoutPoll) {
  PowerAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_TRUE(m.on_input(true, 30000).has_value());
}

TEST(Power, ClockWrapDuringPendingDelay) {
  PowerAlarm m(cfg());
  const std::uint32_t start = 0xFFFFFF00U;
  m.on_input(true, start);
  EXPECT_FALSE(m.poll(start + 29999));
  EXPECT_TRUE(m.poll(start + 30000).has_value());
}
