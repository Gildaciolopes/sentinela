#include "sentinela/parser.hpp"

#include <cstring>

namespace sentinela {

void Parser::reset() noexcept {
  size_ = 0;
  counters_ = ParserCounters{};
}

void Parser::drop(std::size_t n) noexcept {
  if (n >= size_) {
    size_ = 0;
    return;
  }
  std::memmove(buf_.data(), buf_.data() + n, size_ - n);
  size_ -= n;
}

std::size_t Parser::scan(Callback cb, void* ctx) noexcept {
  std::size_t delivered = 0;
  for (;;) {
    std::size_t skip = 0;
    while (skip < size_ && buf_[skip] != kSof) {
      ++skip;
    }
    if (skip > 0) {
      counters_.discarded_bytes += static_cast<std::uint32_t>(skip);
      drop(skip);
    }
    if (size_ < 2) {
      return delivered;
    }
    if (buf_[1] != kProtocolVersion) {
      ++counters_.bad_version;
      ++counters_.discarded_bytes;
      drop(1);
      continue;
    }
    if (size_ < kHeaderSize) {
      return delivered;
    }
    const std::size_t len =
        static_cast<std::size_t>(buf_[4]) | (static_cast<std::size_t>(buf_[5]) << 8U);
    if (len > kMaxPayload) {
      ++counters_.oversized;
      ++counters_.discarded_bytes;
      drop(1);
      continue;
    }
    const std::size_t total = kHeaderSize + len + kCrcSize;
    if (size_ < total) {
      return delivered;
    }
    Frame frame;
    if (decode_frame(buf_.data(), total, frame) != FrameStatus::ok) {
      ++counters_.bad_crc;
      ++counters_.discarded_bytes;
      drop(1);
      continue;
    }
    ++counters_.frames;
    ++delivered;
    if (cb != nullptr) {
      cb(ctx, frame);
    }
    drop(total);
  }
}

std::size_t Parser::feed(const std::uint8_t* data, std::size_t len, Callback cb,
                         void* ctx) noexcept {
  if (data == nullptr) {
    return 0;
  }
  std::size_t delivered = 0;
  for (std::size_t i = 0; i < len; ++i) {
    // scan() after every byte keeps size_ below kMaxFrame here.
    buf_[size_++] = data[i];
    delivered += scan(cb, ctx);
  }
  return delivered;
}

}  // namespace sentinela
