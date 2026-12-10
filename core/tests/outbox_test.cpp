#include <gtest/gtest.h>

#include <vector>

#include "sentinela/outbox.hpp"

using namespace sentinela;

namespace {

AlarmEvent ev(std::uint32_t id, std::uint32_t boot = 7) {
  AlarmEvent e;
  e.boot_id = boot;
  e.event_id = id;
  return e;
}

// Sends everything due and returns the ids sent, oldest first.
std::vector<std::uint32_t> run(Outbox& o, std::uint32_t now) {
  std::vector<std::uint32_t> ids;
  o.send_due(now, [&](const Outbox::Entry& e) {
    ids.push_back(e.event.event_id);
    return true;
  });
  return ids;
}

}  // namespace

TEST(Outbox, CapacityIs32) { EXPECT_EQ(Outbox::kCapacity, 32U); }

TEST(Outbox, RetryDelayScheduleIs5_10_20_40_60_60) {
  EXPECT_EQ(Outbox::retry_delay_ms(1), 5000U);
  EXPECT_EQ(Outbox::retry_delay_ms(2), 10000U);
  EXPECT_EQ(Outbox::retry_delay_ms(3), 20000U);
  EXPECT_EQ(Outbox::retry_delay_ms(4), 40000U);
  EXPECT_EQ(Outbox::retry_delay_ms(5), 60000U);
  EXPECT_EQ(Outbox::retry_delay_ms(6), 60000U);
  EXPECT_EQ(Outbox::retry_delay_ms(255), 60000U);
}

TEST(Outbox, NewEventIsSentAtOnceThenFollowsTheRetrySchedule) {
  Outbox o;
  o.push(ev(1));
  EXPECT_EQ(run(o, 1000), (std::vector<std::uint32_t>{1}));  // first send at t=1000
  // Resends measured from the last send: +5 s, +10 s, +20 s, +40 s, +60 s, +60 s.
  std::uint32_t t = 1000;
  const std::uint32_t gaps[] = {5000, 10000, 20000, 40000, 60000, 60000, 60000};
  for (std::uint32_t gap : gaps) {
    EXPECT_TRUE(run(o, t + gap - 1).empty()) << "gap " << gap;
    t += gap;
    EXPECT_EQ(run(o, t), (std::vector<std::uint32_t>{1})) << "gap " << gap;
  }
}

TEST(Outbox, EachEventHasItsOwnTimerFromItsOwnLastSend) {
  Outbox o;
  o.push(ev(1));
  run(o, 0);
  o.push(ev(2));
  EXPECT_EQ(run(o, 3000), (std::vector<std::uint32_t>{2}));  // event 2 first send
  EXPECT_EQ(run(o, 5000), (std::vector<std::uint32_t>{1}));  // event 1 due at 5000
  EXPECT_EQ(run(o, 8000), (std::vector<std::uint32_t>{2}));  // event 2 due at 3000 + 5000
}

TEST(Outbox, DueEventsGoOldestFirst) {
  Outbox o;
  for (std::uint32_t i = 1; i <= 5; ++i) {
    o.push(ev(i));
  }
  EXPECT_EQ(run(o, 0), (std::vector<std::uint32_t>{1, 2, 3, 4, 5}));
  EXPECT_EQ(run(o, 5000), (std::vector<std::uint32_t>{1, 2, 3, 4, 5}));
}

TEST(Outbox, ReconnectFlushesEveryEventInOrderAndRestartsTheSchedule) {
  Outbox o;
  o.push(ev(1));
  o.push(ev(2));
  run(o, 0);
  run(o, 5000);   // second send
  run(o, 15000);  // third send: next gap would be 20 s
  o.mark_all_due();
  EXPECT_EQ(run(o, 16000), (std::vector<std::uint32_t>{1, 2}));
  EXPECT_TRUE(run(o, 20999).empty());
  EXPECT_EQ(run(o, 21000), (std::vector<std::uint32_t>{1, 2}));  // back to the 5 s step
}

TEST(Outbox, FailedSendLeavesTheEventDue) {
  Outbox o;
  o.push(ev(1));
  int calls = 0;
  o.send_due(0, [&](const Outbox::Entry&) {
    ++calls;
    return false;
  });
  EXPECT_EQ(calls, 1);
  EXPECT_EQ(run(o, 1), (std::vector<std::uint32_t>{1}));  // retried at the next opportunity
}

TEST(Outbox, EntryReportsRetransmission) {
  Outbox o;
  o.push(ev(1));
  std::vector<bool> flags;
  auto f = [&](const Outbox::Entry& e) {
    flags.push_back(e.ever_sent);
    return true;
  };
  o.send_due(0, f);
  o.send_due(5000, f);
  EXPECT_EQ(flags, (std::vector<bool>{false, true}));
}

TEST(Outbox, OverflowDropsOldestAndCounts) {
  Outbox o;
  for (std::uint32_t i = 1; i <= 32; ++i) {
    EXPECT_FALSE(o.push(ev(i)));
  }
  EXPECT_EQ(o.size(), 32U);
  EXPECT_TRUE(o.push(ev(33)));
  EXPECT_TRUE(o.push(ev(34)));
  EXPECT_EQ(o.size(), 32U);
  EXPECT_EQ(o.counters().overflows, 2U);
  EXPECT_EQ(o.at(0).event.event_id, 3U);   // 1 and 2 are gone
  EXPECT_EQ(o.at(31).event.event_id, 34U);
  EXPECT_FALSE(o.ack(7, 1));               // the dropped event is unknown now
}

TEST(Outbox, AckRemovesByBootAndEventId) {
  Outbox o;
  o.push(ev(1));
  o.push(ev(2));
  o.push(ev(3));
  EXPECT_TRUE(o.ack(7, 2));
  EXPECT_EQ(o.size(), 2U);
  EXPECT_EQ(o.at(0).event.event_id, 1U);
  EXPECT_EQ(o.at(1).event.event_id, 3U);
  EXPECT_EQ(o.counters().acked, 1U);
  EXPECT_EQ(run(o, 0), (std::vector<std::uint32_t>{1, 3}));  // the acknowledged one is not resent
}

TEST(Outbox, AckForOtherBootIsUnknown) {
  Outbox o;
  o.push(ev(1, 7));
  EXPECT_FALSE(o.ack(8, 1));
  EXPECT_EQ(o.size(), 1U);
  EXPECT_EQ(o.counters().unknown_acks, 1U);
}

TEST(Outbox, UnknownAndDuplicateAcksAreCountedAndHarmless) {
  Outbox o;
  o.push(ev(1));
  EXPECT_FALSE(o.ack(7, 99));
  EXPECT_TRUE(o.ack(7, 1));
  EXPECT_FALSE(o.ack(7, 1));  // duplicate ACK
  EXPECT_TRUE(o.empty());
  EXPECT_EQ(o.counters().unknown_acks, 2U);
  EXPECT_EQ(o.counters().acked, 1U);
}

TEST(Outbox, ClockWrapDuringRetryDelay) {
  Outbox o;
  o.push(ev(1));
  const std::uint32_t t0 = 0xFFFFFFF0U;
  run(o, t0);
  EXPECT_TRUE(run(o, t0 + 4999).empty());
  EXPECT_EQ(run(o, t0 + 5000), (std::vector<std::uint32_t>{1}));
}
