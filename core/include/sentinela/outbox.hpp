#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

#include "sentinela/messages.hpp"
#include "sentinela/time.hpp"

namespace sentinela {

struct OutboxCounters {
  std::uint32_t overflows = 0;     // events lost because the outbox was full (evicted or dropped)
  std::uint32_t anomaly_evictions = 0;  // of which queued anomaly events evicted to make room
  std::uint32_t anomaly_drops = 0;      // of which new anomaly events dropped (outbox full of alarms)
  std::uint32_t unknown_acks = 0;  // ACKs for events not (or no longer) queued
  std::uint32_t acked = 0;
};

/// Fixed-capacity queue of alarm events waiting for an ACK. Retry schedule per event, from its
/// last send: 5, 10, 20, 40, 60, 60... s. A reconnect makes every event due at once (oldest
/// first) and restarts the schedule.
class Outbox {
 public:
  static constexpr std::size_t kCapacity = 32;

  struct Entry {
    AlarmEvent event;             // valid when !is_anomaly
    AnomalyEvent anomaly;         // valid when is_anomaly
    bool is_anomaly = false;
    bool ever_sent = false;       // sent at least once (a later send is a retransmission)
    bool due_now = true;          // never sent since enqueue / reconnect
    std::uint8_t sends = 0;       // sends since enqueue / reconnect (saturating)
    std::uint32_t next_due = 0;   // valid when !due_now
  };

  /// Delay before the next resend, after `sends` sends (1-based): 5 s, 10, 20, 40, then 60.
  static std::uint32_t retry_delay_ms(std::uint8_t sends) noexcept;

  /// Queues an event. Returns true if an event was lost to make room. When full, the oldest
  /// ANOMALY entry is evicted first (alarms are never displaced by anomaly events); with no
  /// anomaly entry queued, a new alarm evicts the oldest alarm.
  bool push(const AlarmEvent& event) noexcept;

  /// Same, for an ANOMALY_EVENT (shares the queue, the schedule and the ACK). When the outbox
  /// is full of alarms the new anomaly event itself is dropped (returns true).
  bool push(const AnomalyEvent& event) noexcept;

  /// Removes the event; false (and counted) when it is not queued.
  bool ack(std::uint32_t boot_id, std::uint32_t event_id) noexcept;

  /// Every queued event becomes due immediately and its schedule restarts.
  void mark_all_due() noexcept;

  /// Sends due events oldest first with `send(const Entry&) -> bool`; a failed send leaves
  /// the event due. Returns the number of successful sends.
  template <class F>
  std::size_t send_due(std::uint32_t now_ms, F&& send) noexcept {
    std::size_t sent = 0;
    for (std::size_t i = 0; i < size_; ++i) {
      Entry& e = entries_[i];
      if (!e.due_now && !time_reached(now_ms, e.next_due)) {
        continue;
      }
      if (!send(static_cast<const Entry&>(e))) {
        continue;
      }
      e.ever_sent = true;
      e.due_now = false;
      if (e.sends < 255) {
        ++e.sends;
      }
      e.next_due = now_ms + retry_delay_ms(e.sends);
      ++sent;
    }
    return sent;
  }

  std::size_t size() const noexcept { return size_; }
  bool empty() const noexcept { return size_ == 0; }
  const Entry& at(std::size_t i) const noexcept { return entries_[i]; }
  const OutboxCounters& counters() const noexcept { return counters_; }

 private:
  bool push_entry(const Entry& entry) noexcept;

  std::array<Entry, kCapacity> entries_{};
  std::size_t size_ = 0;
  OutboxCounters counters_{};
};

}  // namespace sentinela
