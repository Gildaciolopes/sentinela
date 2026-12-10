// Rows of the door table in docs/state-machines.md.
#include <gtest/gtest.h>

#include "sentinela/door_alarm.hpp"

using namespace sentinela;
using State = DoorAlarm::State;

namespace {
constexpr std::uint32_t kMin = 60000;

DoorConfig cfg() {
  DoorConfig c;
  c.max_open_ms = 5 * kMin;
  return c;
}
}  // namespace

TEST(DoorRows, Closed_Open_StartsOpenSilently) {
  DoorAlarm m(cfg());
  EXPECT_FALSE(m.on_input(true, 0));
  EXPECT_EQ(m.state(), State::open);
}

TEST(DoorRows, Open_Closed_ReturnsToClosedSilently) {
  DoorAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_FALSE(m.on_input(false, 4 * kMin));
  EXPECT_EQ(m.state(), State::closed);
}

TEST(DoorRows, Open_TimerReached_RaisesDoorOpenWithMinutes) {
  DoorAlarm m(cfg());
  m.on_input(true, 1000);
  EXPECT_FALSE(m.poll(1000 + 5 * kMin - 1));
  const MaybeTransition t = m.poll(1000 + 5 * kMin);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::door_open);
  EXPECT_EQ(t->kind, AlarmKind::raise);
  EXPECT_EQ(t->channel, 0);
  EXPECT_EQ(t->value, 5);
  EXPECT_EQ(t->threshold, 5);
  EXPECT_EQ(m.state(), State::open_alarm);
}

TEST(DoorRows, OpenAlarm_Closed_ClearsDoorOpenWithMinutesOpen) {
  DoorAlarm m(cfg());
  m.on_input(true, 0);
  m.poll(5 * kMin);
  const MaybeTransition t = m.on_input(false, 12 * kMin + 30000);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->code, AlarmCode::door_open);
  EXPECT_EQ(t->kind, AlarmKind::clear);
  EXPECT_EQ(t->value, 12);  // minutes open, floored
  EXPECT_EQ(t->threshold, 5);
  EXPECT_EQ(m.state(), State::closed);
}

TEST(Door, RepeatingTheCurrentInputChangesNothing) {
  DoorAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_FALSE(m.on_input(true, 3 * kMin));  // does not restart the timer
  EXPECT_FALSE(m.poll(5 * kMin - 1));
  EXPECT_TRUE(m.poll(5 * kMin).has_value());
  EXPECT_FALSE(m.on_input(true, 6 * kMin));  // already in alarm
  EXPECT_EQ(m.state(), State::open_alarm);
  EXPECT_TRUE(m.on_input(false, 7 * kMin).has_value());  // clear event emitted
  EXPECT_FALSE(m.on_input(false, 8 * kMin));
}

TEST(Door, ReadingAtExpiryRaisesWithoutPoll) {
  DoorAlarm m(cfg());
  m.on_input(true, 0);
  EXPECT_TRUE(m.on_input(true, 5 * kMin).has_value());
}

TEST(Door, BriefOpenNeverAlarms) {
  DoorAlarm m(cfg());
  m.on_input(true, 0);
  m.on_input(false, kMin);
  EXPECT_FALSE(m.poll(60 * kMin));
}

TEST(Door, MinutesAreCappedAt32767) {
  DoorConfig c;
  c.max_open_ms = kMin;
  DoorAlarm m(c);
  m.on_input(true, 0);
  m.poll(kMin);
  // 2^31 - 1 ms is the longest wrap-safe span: ~35791 minutes, above the cap.
  const MaybeTransition t = m.on_input(false, 0x7FFFFFFFU);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->value, 32767);
}

TEST(Door, ClockWrapDuringOpen) {
  DoorAlarm m(cfg());
  const std::uint32_t start = 0xFFFFFF00U;
  m.on_input(true, start);
  EXPECT_FALSE(m.poll(start + 5 * kMin - 1));
  const MaybeTransition t = m.poll(start + 5 * kMin);
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->value, 5);
}
