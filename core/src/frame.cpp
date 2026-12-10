#include "sentinela/frame.hpp"

#include <cstring>

#include "sentinela/crc16.hpp"

namespace sentinela {

std::size_t encode_frame(std::uint8_t type, std::uint8_t seq, const std::uint8_t* payload,
                         std::size_t len, std::uint8_t* out, std::size_t cap) noexcept {
  if (len > kMaxPayload || (payload == nullptr && len > 0) || out == nullptr) {
    return 0;
  }
  const std::size_t total = kHeaderSize + len + kCrcSize;
  if (cap < total) {
    return 0;
  }
  out[0] = kSof;
  out[1] = kProtocolVersion;
  out[2] = type;
  out[3] = seq;
  out[4] = static_cast<std::uint8_t>(len & 0xFFU);
  out[5] = static_cast<std::uint8_t>((len >> 8U) & 0xFFU);
  if (len > 0) {
    std::memcpy(out + kHeaderSize, payload, len);
  }
  const std::uint16_t crc = crc16(out + 1, 5 + len);
  out[kHeaderSize + len] = static_cast<std::uint8_t>(crc & 0xFFU);
  out[kHeaderSize + len + 1] = static_cast<std::uint8_t>(crc >> 8U);
  return total;
}

FrameStatus decode_frame(const std::uint8_t* data, std::size_t len, Frame& out) noexcept {
  if (data == nullptr || len < kHeaderSize + kCrcSize) {
    return FrameStatus::too_short;
  }
  if (data[0] != kSof) {
    return FrameStatus::bad_sof;
  }
  if (data[1] != kProtocolVersion) {
    return FrameStatus::bad_version;
  }
  const std::size_t payload_len =
      static_cast<std::size_t>(data[4]) | (static_cast<std::size_t>(data[5]) << 8U);
  if (payload_len > kMaxPayload) {
    return FrameStatus::oversized;
  }
  if (len != kHeaderSize + payload_len + kCrcSize) {
    return FrameStatus::bad_length;
  }
  const std::uint16_t want = crc16(data + 1, 5 + payload_len);
  const std::uint16_t got = static_cast<std::uint16_t>(
      static_cast<unsigned>(data[kHeaderSize + payload_len]) |
      (static_cast<unsigned>(data[kHeaderSize + payload_len + 1]) << 8U));
  if (want != got) {
    return FrameStatus::bad_crc;
  }
  out.version = data[1];
  out.type = data[2];
  out.seq = data[3];
  out.len = static_cast<std::uint16_t>(payload_len);
  out.payload = data + kHeaderSize;
  return FrameStatus::ok;
}

}  // namespace sentinela
