#include "sentinela/outbox.hpp"

namespace sentinela {

std::uint32_t Outbox::retry_delay_ms(std::uint8_t sends) noexcept {
  switch (sends) {
    case 0:
    case 1:
      return 5000U;
    case 2:
      return 10000U;
    case 3:
      return 20000U;
    case 4:
      return 40000U;
    default:
      return 60000U;
  }
}

bool Outbox::push(const AlarmEvent& event) noexcept {
  Entry e;
  e.event = event;
  return push_entry(e);
}

bool Outbox::push(const AnomalyEvent& event) noexcept {
  Entry e;
  e.anomaly = event;
  e.is_anomaly = true;
  return push_entry(e);
}

bool Outbox::push_entry(const Entry& e) noexcept {
  bool dropped = false;
  if (size_ == kCapacity) {
    // Alarms are never displaced by anomaly events: evict the oldest anomaly entry first.
    std::size_t victim = 0;
    bool found_anomaly = false;
    for (std::size_t i = 0; i < size_; ++i) {
      if (entries_[i].is_anomaly) {
        victim = i;
        found_anomaly = true;
        break;
      }
    }
    if (!found_anomaly && e.is_anomaly) {
      // Full of alarms: the new anomaly event is the one dropped.
      ++counters_.overflows;
      ++counters_.anomaly_drops;
      return true;
    }
    for (std::size_t i = victim + 1; i < size_; ++i) {
      entries_[i - 1] = entries_[i];
    }
    --size_;
    ++counters_.overflows;
    if (found_anomaly) {
      ++counters_.anomaly_evictions;
    }
    dropped = true;
  }
  entries_[size_++] = e;
  return dropped;
}

bool Outbox::ack(std::uint32_t boot_id, std::uint32_t event_id) noexcept {
  for (std::size_t i = 0; i < size_; ++i) {
    const Entry& q = entries_[i];
    const std::uint32_t qb = q.is_anomaly ? q.anomaly.boot_id : q.event.boot_id;
    const std::uint32_t qe = q.is_anomaly ? q.anomaly.event_id : q.event.event_id;
    if (qb == boot_id && qe == event_id) {
      for (std::size_t j = i + 1; j < size_; ++j) {
        entries_[j - 1] = entries_[j];
      }
      --size_;
      ++counters_.acked;
      return true;
    }
  }
  ++counters_.unknown_acks;
  return false;
}

void Outbox::mark_all_due() noexcept {
  for (std::size_t i = 0; i < size_; ++i) {
    entries_[i].due_now = true;
    entries_[i].sends = 0;
  }
}

}  // namespace sentinela
