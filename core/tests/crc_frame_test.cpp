#include <gtest/gtest.h>

#include <array>
#include <cstring>
#include <vector>

#include "sentinela/crc16.hpp"
#include "sentinela/frame.hpp"

using namespace sentinela;

TEST(Crc16, CheckValue) {
  const char* s = "123456789";
  EXPECT_EQ(crc16(reinterpret_cast<const std::uint8_t*>(s), 9), 0x29B1);
}

TEST(Crc16, EmptyIsInit) { EXPECT_EQ(crc16(nullptr, 0), 0xFFFF); }

TEST(Crc16, ContinuesAcrossChunks) {
  const char* s = "123456789";
  const auto* p = reinterpret_cast<const std::uint8_t*>(s);
  EXPECT_EQ(crc16(p + 4, 5, crc16(p, 4)), 0x29B1);
}

TEST(Frame, EncodeLayoutAndRoundTrip) {
  const std::uint8_t payload[3] = {1, 2, 3};
  std::array<std::uint8_t, 32> buf{};
  const std::size_t n = encode_frame(0x42, 7, payload, 3, buf.data(), buf.size());
  ASSERT_EQ(n, 11U);
  EXPECT_EQ(buf[0], 0xA5);
  EXPECT_EQ(buf[1], 0x01);
  EXPECT_EQ(buf[2], 0x42);
  EXPECT_EQ(buf[3], 7);
  EXPECT_EQ(buf[4], 3);  // LEN little-endian
  EXPECT_EQ(buf[5], 0);
  Frame f;
  ASSERT_EQ(decode_frame(buf.data(), n, f), FrameStatus::ok);
  EXPECT_EQ(f.type, 0x42);
  EXPECT_EQ(f.seq, 7);
  ASSERT_EQ(f.len, 3);
  EXPECT_EQ(std::memcmp(f.payload, payload, 3), 0);
}

TEST(Frame, MaxPayloadFitsAndOneMoreDoesNot) {
  std::vector<std::uint8_t> payload(kMaxPayload + 1, 0x5A);
  std::array<std::uint8_t, kMaxFrame + 8> buf{};
  EXPECT_EQ(encode_frame(0x42, 0, payload.data(), kMaxPayload, buf.data(), buf.size()), kMaxFrame);
  EXPECT_EQ(encode_frame(0x42, 0, payload.data(), kMaxPayload + 1, buf.data(), buf.size()), 0U);
}

TEST(Frame, EncodeRejectsSmallBufferAndNullPayload) {
  std::array<std::uint8_t, 10> buf{};
  const std::uint8_t payload[3] = {1, 2, 3};
  EXPECT_EQ(encode_frame(1, 0, payload, 3, buf.data(), buf.size()), 0U);
  EXPECT_EQ(encode_frame(1, 0, nullptr, 3, buf.data(), buf.size()), 0U);
  EXPECT_EQ(encode_frame(1, 0, nullptr, 0, buf.data(), buf.size()), 8U);
}

TEST(Frame, DecodeStatuses) {
  std::array<std::uint8_t, 32> buf{};
  const std::uint8_t payload[2] = {9, 9};
  const std::size_t n = encode_frame(0x42, 1, payload, 2, buf.data(), buf.size());
  Frame f;
  EXPECT_EQ(decode_frame(buf.data(), 4, f), FrameStatus::too_short);
  EXPECT_EQ(decode_frame(buf.data(), n - 1, f), FrameStatus::bad_length);
  auto bad = buf;
  bad[0] = 0;
  EXPECT_EQ(decode_frame(bad.data(), n, f), FrameStatus::bad_sof);
  bad = buf;
  bad[1] = 2;
  EXPECT_EQ(decode_frame(bad.data(), n, f), FrameStatus::bad_version);
  bad = buf;
  bad[n - 1] ^= 1;
  EXPECT_EQ(decode_frame(bad.data(), n, f), FrameStatus::bad_crc);
  bad = buf;
  bad[4] = 0x01;
  bad[5] = 0x01;  // LEN 257
  EXPECT_EQ(decode_frame(bad.data(), n, f), FrameStatus::oversized);
}
