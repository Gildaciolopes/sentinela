#pragma once

#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <vector>

#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"
#include "sentinela/transport.hpp"

namespace testsupport {

/// Manually advanced millisecond clock.
class FakeClock {
 public:
  explicit FakeClock(std::uint32_t start = 0) : now_(start) {}
  std::uint32_t now_ms() const { return now_; }
  void advance(std::uint32_t ms) { now_ += ms; }
  void set(std::uint32_t ms) { now_ = ms; }

 private:
  std::uint32_t now_;
};

/// Transport that records every frame written.
class CaptureTransport final : public sentinela::Transport {
 public:
  bool accept = true;
  std::vector<std::vector<std::uint8_t>> frames;

  bool write(const std::uint8_t* frame, std::size_t len) noexcept override {
    if (!accept) {
      return false;
    }
    frames.emplace_back(frame, frame + len);
    return true;
  }

  sentinela::Frame decode(std::size_t i) const {
    sentinela::Frame f;
    auto status = sentinela::decode_frame(frames.at(i).data(), frames.at(i).size(), f);
    if (status != sentinela::FrameStatus::ok) {
      throw std::runtime_error("captured frame does not decode");
    }
    return f;
  }

  std::uint8_t type(std::size_t i) const { return decode(i).type; }

  sentinela::AlarmEvent event(std::size_t i) const {
    sentinela::Frame f = decode(i);
    sentinela::AlarmEvent e;
    if (sentinela::decode(f.payload, f.len, e) != sentinela::DecodeStatus::ok) {
      throw std::runtime_error("not an alarm event");
    }
    return e;
  }

  sentinela::Telemetry telemetry(std::size_t i) const {
    sentinela::Frame f = decode(i);
    sentinela::Telemetry t;
    if (sentinela::decode(f.payload, f.len, t) != sentinela::DecodeStatus::ok) {
      throw std::runtime_error("not a telemetry frame");
    }
    return t;
  }

  /// Index of the first / last captured frame of a type; throws if there is none.
  std::size_t first_of(std::uint8_t t) const {
    for (std::size_t i = 0; i < frames.size(); ++i) {
      if (type(i) == t) {
        return i;
      }
    }
    throw std::runtime_error("no such frame");
  }
  std::size_t last_of(std::uint8_t t) const {
    for (std::size_t i = frames.size(); i > 0; --i) {
      if (type(i - 1) == t) {
        return i - 1;
      }
    }
    throw std::runtime_error("no such frame");
  }

  /// Number of captured frames of a type.
  std::size_t count(std::uint8_t t) const {
    std::size_t n = 0;
    for (std::size_t i = 0; i < frames.size(); ++i) {
      if (type(i) == t) {
        ++n;
      }
    }
    return n;
  }
};

/// Builds a full ACK frame.
inline std::vector<std::uint8_t> make_ack_frame(std::uint32_t boot_id, std::uint32_t event_id,
                                                std::uint8_t seq = 0) {
  std::uint8_t payload[sentinela::kAckSize];
  sentinela::Ack ack;
  ack.boot_id = boot_id;
  ack.event_id = event_id;
  sentinela::encode(ack, payload, sizeof payload);
  std::vector<std::uint8_t> out(sentinela::kHeaderSize + sizeof payload + sentinela::kCrcSize);
  sentinela::encode_frame(sentinela::kTypeAck, seq, payload, sizeof payload, out.data(), out.size());
  return out;
}

}  // namespace testsupport
