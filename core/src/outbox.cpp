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
  bool dropped = false;
  if (size_ == kCapacity) {
    for (std::size_t i = 1; i < size_; ++i) {
      entries_[i - 1] = entries_[i];
    }
    --size_;
    ++counters_.overflows;
    dropped = true;
  }
  Entry e;
  e.event = event;
  entries_[size_++] = e;
  return dropped;
}

bool Outbox::ack(std::uint32_t boot_id, std::uint32_t event_id) noexcept {
  for (std::size_t i = 0; i < size_; ++i) {
    if (entries_[i].event.boot_id == boot_id && entries_[i].event.event_id == event_id) {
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
