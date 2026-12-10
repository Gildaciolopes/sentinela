#pragma once

// Deterministic, seeded, two-sided lossy link for host tests (heap and std::function are fine
// here: this is test code). Adapted from the iot-product-stack fault_link template (MIT).

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <utility>
#include <vector>

#include "sentinela/transport.hpp"
#include "support/fake_clock.hpp"

namespace testsupport {

/// Deterministic PRNG (same sequence on every platform and standard library).
class SplitMix64 {
 public:
  explicit SplitMix64(std::uint64_t seed) : state_(seed) {}
  std::uint64_t next() {
    state_ += 0x9E3779B97F4A7C15ULL;
    std::uint64_t z = state_;
    z = (z ^ (z >> 30U)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27U)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31U);
  }
  /// Value in [0, n); n must be > 0.
  std::uint64_t below(std::uint64_t n) { return next() % n; }

 private:
  std::uint64_t state_;
};

/// Per-direction fault probabilities in parts per million (1,000,000 = always).
struct FaultConfig {
  std::uint32_t drop_ppm = 0;
  std::uint32_t duplicate_ppm = 0;
  std::uint32_t reorder_ppm = 0;
  std::uint32_t corrupt_ppm = 0;
  std::uint32_t delay_ms = 10;
};

struct LinkStats {
  std::uint32_t sent = 0;
  std::uint32_t dropped = 0;
  std::uint32_t duplicated = 0;
  std::uint32_t reordered = 0;
  std::uint32_t corrupted = 0;
  std::uint32_t delivered = 0;
};

/// Faults per packet, in order: drop, corrupt one bit, schedule at now + delay (reorder adds
/// 1..3 x delay; duplicate schedules a second copy with its own extra delay). One write() is
/// one packet (one frame).
class FaultyLink {
 public:
  using Deliver = std::function<void(const std::uint8_t*, std::size_t)>;

  FaultyLink(std::uint64_t seed, const FakeClock& clock, FaultConfig a_to_b, FaultConfig b_to_a)
      : rng_(seed), clock_(clock), cfg_{a_to_b, b_to_a}, side_a_(*this, 0), side_b_(*this, 1) {}

  FaultyLink(const FaultyLink&) = delete;
  FaultyLink& operator=(const FaultyLink&) = delete;

  sentinela::Transport& side_a() { return side_a_; }  // writes from A travel to B
  sentinela::Transport& side_b() { return side_b_; }

  /// Delivers every packet due at clock.now_ms(), in due-time then insertion order.
  void deliver(const Deliver& to_a, const Deliver& to_b) {
    const std::uint64_t now = clock_.now_ms();
    std::vector<Packet> due;
    std::vector<Packet> rest;
    for (Packet& p : queue_) {
      (p.due <= now ? due : rest).push_back(std::move(p));
    }
    queue_ = std::move(rest);
    std::stable_sort(due.begin(), due.end(), [](const Packet& x, const Packet& y) {
      return x.due != y.due ? x.due < y.due : x.order < y.order;
    });
    for (const Packet& p : due) {
      ++stats_[p.dir].delivered;
      const Deliver& cb = (p.dir == 0) ? to_b : to_a;
      if (cb) {
        cb(p.bytes.data(), p.bytes.size());
      }
    }
  }

  const LinkStats& stats_a_to_b() const { return stats_[0]; }
  const LinkStats& stats_b_to_a() const { return stats_[1]; }
  bool idle() const { return queue_.empty(); }

 private:
  struct Packet {
    std::uint64_t due;
    std::uint64_t order;
    std::size_t dir;
    std::vector<std::uint8_t> bytes;
  };

  class Side final : public sentinela::Transport {
   public:
    Side(FaultyLink& link, std::size_t dir) : link_(link), dir_(dir) {}
    bool write(const std::uint8_t* data, std::size_t len) noexcept override {
      link_.send(dir_, data, len);
      return true;
    }

   private:
    FaultyLink& link_;
    std::size_t dir_;
  };

  bool roll(std::uint32_t ppm) { return rng_.below(1'000'000) < ppm; }

  void send(std::size_t dir, const std::uint8_t* data, std::size_t len) {
    const FaultConfig& cfg = cfg_[dir];
    LinkStats& st = stats_[dir];
    ++st.sent;
    if (roll(cfg.drop_ppm)) {
      ++st.dropped;
      return;
    }
    std::vector<std::uint8_t> bytes(data, data + len);
    if (roll(cfg.corrupt_ppm) && len > 0) {
      const std::uint64_t bit = rng_.below(static_cast<std::uint64_t>(len) * 8U);
      bytes[static_cast<std::size_t>(bit / 8U)] ^= static_cast<std::uint8_t>(1U << (bit % 8U));
      ++st.corrupted;
    }
    std::uint64_t due = static_cast<std::uint64_t>(clock_.now_ms()) + cfg.delay_ms;
    if (roll(cfg.reorder_ppm)) {
      due += (1U + rng_.below(3)) * cfg.delay_ms;
      ++st.reordered;
    }
    queue_.push_back(Packet{due, next_order_++, dir, bytes});
    if (roll(cfg.duplicate_ppm)) {
      const std::uint64_t extra = (1U + rng_.below(3)) * cfg.delay_ms;
      queue_.push_back(Packet{due + extra, next_order_++, dir, std::move(bytes)});
      ++st.duplicated;
    }
  }

  SplitMix64 rng_;
  const FakeClock& clock_;
  FaultConfig cfg_[2];
  LinkStats stats_[2];
  std::vector<Packet> queue_;
  std::uint64_t next_order_ = 0;
  Side side_a_;
  Side side_b_;
};

}  // namespace testsupport
