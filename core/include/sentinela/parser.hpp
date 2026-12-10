#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <type_traits>

#include "sentinela/frame.hpp"

namespace sentinela {

struct ParserCounters {
  std::uint32_t frames = 0;           // frames delivered
  std::uint32_t discarded_bytes = 0;  // bytes dropped while hunting for a frame
  std::uint32_t bad_version = 0;
  std::uint32_t oversized = 0;
  std::uint32_t bad_crc = 0;
};

/// Streaming frame parser. The internal buffer holds at most one maximum-size frame. After any
/// rejection only the leading SOF byte is dropped and the remaining buffered bytes are rescanned,
/// so a corrupted frame never swallows the good frames behind it.
class Parser {
 public:
  using Callback = void (*)(void* ctx, const Frame& frame);

  /// Feeds bytes; calls `cb` once per valid frame, in order. The frame's payload pointer is only
  /// valid during the callback. Returns the number of frames delivered by this call.
  std::size_t feed(const std::uint8_t* data, std::size_t len, Callback cb, void* ctx) noexcept;

  /// Convenience for any callable `void(const Frame&)` (no heap, no type-erased wrapper).
  template <class F>
  std::size_t feed(const std::uint8_t* data, std::size_t len, F&& on_frame) noexcept {
    using Fn = std::remove_reference_t<F>;
    return feed(
        data, len, [](void* ctx, const Frame& frame) { (*static_cast<Fn*>(ctx))(frame); },
        static_cast<void*>(&on_frame));
  }

  const ParserCounters& counters() const noexcept { return counters_; }
  void reset() noexcept;

 private:
  std::size_t scan(Callback cb, void* ctx) noexcept;
  void drop(std::size_t n) noexcept;

  std::array<std::uint8_t, kMaxFrame> buf_{};
  std::size_t size_ = 0;
  ParserCounters counters_{};
};

}  // namespace sentinela
