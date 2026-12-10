#pragma once

#include <cstddef>
#include <cstdint>

namespace sentinela {

inline constexpr std::uint8_t kSof = 0xA5;
inline constexpr std::uint8_t kProtocolVersion = 0x01;
inline constexpr std::size_t kHeaderSize = 6;  // SOF VER TYPE SEQ LEN(2)
inline constexpr std::size_t kCrcSize = 2;
inline constexpr std::size_t kMaxPayload = 256;
inline constexpr std::size_t kMaxFrame = kHeaderSize + kMaxPayload + kCrcSize;  // 264

inline constexpr std::uint8_t kTypeHello = 0x01;
inline constexpr std::uint8_t kTypeTelemetry = 0x02;
inline constexpr std::uint8_t kTypeAlarmEvent = 0x03;
inline constexpr std::uint8_t kTypeAnomalyEvent = 0x04;
inline constexpr std::uint8_t kTypeConfigResult = 0x05;
inline constexpr std::uint8_t kTypeAck = 0x80;
inline constexpr std::uint8_t kTypeConfig = 0x81;

/// A decoded frame. `payload` points into the caller's (or the parser's) buffer.
struct Frame {
  std::uint8_t version = 0;
  std::uint8_t type = 0;
  std::uint8_t seq = 0;
  std::uint16_t len = 0;
  const std::uint8_t* payload = nullptr;
};

/// Encodes one frame into `out`. Returns the frame size, or 0 if the payload is longer than
/// kMaxPayload, `payload` is null with len > 0, or `cap` is too small.
std::size_t encode_frame(std::uint8_t type, std::uint8_t seq, const std::uint8_t* payload,
                         std::size_t len, std::uint8_t* out, std::size_t cap) noexcept;

enum class FrameStatus : std::uint8_t { ok, too_short, bad_sof, bad_version, oversized, bad_length, bad_crc };

/// Decodes exactly one complete frame (checks SOF, version, length and CRC).
FrameStatus decode_frame(const std::uint8_t* data, std::size_t len, Frame& out) noexcept;

}  // namespace sentinela
