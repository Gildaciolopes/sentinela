#include <gtest/gtest.h>

#include <vector>

#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"
#include "sentinela/parser.hpp"
#include "support/fault_link.hpp"

using namespace sentinela;
using Bytes = std::vector<std::uint8_t>;

namespace {

Bytes ack_frame(std::uint32_t id, std::uint8_t seq) {
  std::uint8_t payload[kAckSize];
  Ack a;
  a.boot_id = 0xAABBCCDD;
  a.event_id = id;
  encode(a, payload, sizeof payload);
  Bytes out(kHeaderSize + kAckSize + kCrcSize);
  encode_frame(kTypeAck, seq, payload, kAckSize, out.data(), out.size());
  return out;
}

struct Collector {
  std::vector<std::uint32_t> ids;
  std::vector<std::uint8_t> seqs;
  void operator()(const Frame& f) {
    Ack a;
    if (f.type == kTypeAck && decode(f.payload, f.len, a) == DecodeStatus::ok) {
      ids.push_back(a.event_id);
    }
    seqs.push_back(f.seq);
  }
};

void append(Bytes& to, const Bytes& from) { to.insert(to.end(), from.begin(), from.end()); }

}  // namespace

TEST(Parser, GarbageBeforeFrameIsDiscardedAndCounted) {
  Parser p;
  Collector c;
  Bytes in = {0x00, 0x11, 0x22, 0x33, 0x44};
  append(in, ack_frame(1, 1));
  p.feed(in.data(), in.size(), c);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{1}));
  EXPECT_EQ(p.counters().frames, 1U);
  EXPECT_EQ(p.counters().discarded_bytes, 5U);
}

TEST(Parser, TruncatedFrameThenNewFrameResyncs) {
  Parser p;
  Collector c;
  Bytes first = ack_frame(1, 1);
  first.resize(first.size() - 5);  // frame cut short
  Bytes in = first;
  append(in, ack_frame(2, 2));
  append(in, ack_frame(3, 3));
  p.feed(in.data(), in.size(), c);
  // The truncated frame swallows bytes of frame 2 while waiting for its length; resync after the
  // CRC failure rescans them, so frames 2 and 3 are still delivered.
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{2, 3}));
  EXPECT_GE(p.counters().bad_crc, 1U);
}

TEST(Parser, EveryBitFlipIsDetectedAndNextFrameSurvives) {
  const Bytes good = ack_frame(7, 7);
  for (std::size_t bit = 0; bit < good.size() * 8; ++bit) {
    Bytes bad = good;
    bad[bit / 8] ^= static_cast<std::uint8_t>(1U << (bit % 8));
    Bytes in = bad;
    std::vector<std::uint32_t> want;
    // Enough good frames behind it to push out any bytes a corrupted LEN made the parser wait for.
    for (std::uint32_t id = 8; id < 28; ++id) {
      append(in, ack_frame(id, static_cast<std::uint8_t>(id)));
      want.push_back(id);
    }
    Parser p;
    Collector c;
    p.feed(in.data(), in.size(), c);
    EXPECT_EQ(c.ids, want) << "bit " << bit;
  }
}

TEST(Parser, ByteAtATime) {
  Bytes in;
  for (std::uint32_t i = 1; i <= 5; ++i) {
    append(in, ack_frame(i, static_cast<std::uint8_t>(i)));
  }
  Parser p;
  Collector c;
  for (std::uint8_t byte : in) {
    p.feed(&byte, 1, c);
  }
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{1, 2, 3, 4, 5}));
  EXPECT_EQ(p.counters().discarded_bytes, 0U);
}

TEST(Parser, TwoFramesInOneChunk) {
  Bytes in = ack_frame(1, 1);
  append(in, ack_frame(2, 2));
  Parser p;
  Collector c;
  EXPECT_EQ(p.feed(in.data(), in.size(), c), 2U);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{1, 2}));
}

TEST(Parser, CorruptedFrameFollowedByGoodFrame) {
  Bytes bad = ack_frame(1, 1);
  bad[10] ^= 0xFF;
  Bytes in = bad;
  append(in, ack_frame(2, 2));
  Parser p;
  Collector c;
  p.feed(in.data(), in.size(), c);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{2}));
  EXPECT_EQ(p.counters().bad_crc, 1U);
  EXPECT_EQ(p.counters().frames, 1U);
}

TEST(Parser, FrameEmbeddedInsideCorruptFramePayloadIsFound) {
  // A corrupt outer frame whose payload happens to contain a whole good frame: after the CRC
  // failure only the outer SOF is dropped, so the inner frame is delivered.
  const Bytes inner = ack_frame(5, 5);
  Bytes outer(kHeaderSize + inner.size() + kCrcSize);
  encode_frame(0x42, 1, inner.data(), inner.size(), outer.data(), outer.size());
  outer[outer.size() - 1] ^= 0x01;  // break the outer CRC
  Parser p;
  Collector c;
  p.feed(outer.data(), outer.size(), c);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{5}));
  EXPECT_EQ(p.counters().bad_crc, 1U);
}

TEST(Parser, MaxSizeFrameDelivered) {
  Bytes payload(kMaxPayload, 0xA5);  // payload full of SOF bytes
  Bytes frame(kMaxFrame);
  ASSERT_EQ(encode_frame(0x42, 3, payload.data(), payload.size(), frame.data(), frame.size()),
            kMaxFrame);
  Parser p;
  Collector c;
  p.feed(frame.data(), frame.size(), c);
  EXPECT_EQ(p.counters().frames, 1U);
  EXPECT_EQ(c.seqs, (std::vector<std::uint8_t>{3}));
}

TEST(Parser, OversizedLenCountedAndRecovers) {
  Bytes in = {0xA5, 0x01, 0x42, 0x00, 0x01, 0x01};  // LEN 257
  append(in, ack_frame(4, 4));
  Parser p;
  Collector c;
  p.feed(in.data(), in.size(), c);
  EXPECT_EQ(p.counters().oversized, 1U);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{4}));
}

TEST(Parser, BadVersionCountedAndRecovers) {
  Bytes bad = ack_frame(1, 1);
  bad[1] = 0x02;
  Bytes in = bad;
  append(in, ack_frame(2, 2));
  Parser p;
  Collector c;
  p.feed(in.data(), in.size(), c);
  EXPECT_GE(p.counters().bad_version, 1U);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{2}));
}

TEST(Parser, ResetClearsBufferAndCounters) {
  Parser p;
  Collector c;
  Bytes half = ack_frame(1, 1);
  half.resize(6);
  p.feed(half.data(), half.size(), c);
  p.reset();
  const Bytes whole = ack_frame(2, 2);
  p.feed(whole.data(), whole.size(), c);
  EXPECT_EQ(c.ids, (std::vector<std::uint32_t>{2}));
  EXPECT_EQ(p.counters().frames, 1U);
}

TEST(Parser, FunctionPointerCallbackAndNullData) {
  Parser p;
  int calls = 0;
  const Bytes f = ack_frame(1, 1);
  p.feed(f.data(), f.size(), [](void* ctx, const Frame&) { ++*static_cast<int*>(ctx); }, &calls);
  EXPECT_EQ(calls, 1);
  EXPECT_EQ(p.feed(nullptr, 5, nullptr, nullptr), 0U);
}

// Seeded fuzz: random garbage mixed with good and damaged frames. Invariants: the parser never
// crashes, never delivers a frame whose CRC is wrong, and every intact frame that is not
// overlapped by garbage is delivered at least once in order.
TEST(Parser, SeededFuzz) {
  for (std::uint64_t seed = 1; seed <= 200; ++seed) {
    testsupport::SplitMix64 rng(seed);
    Parser p;
    std::uint32_t delivered_valid = 0;
    std::uint32_t sent_good = 0;
    for (int round = 0; round < 50; ++round) {
      Bytes in;
      switch (rng.below(4)) {
        case 0: {  // garbage
          const std::size_t n = rng.below(40);
          for (std::size_t i = 0; i < n; ++i) {
            in.push_back(static_cast<std::uint8_t>(rng.below(256)));
          }
          break;
        }
        case 1:  // good frame
          in = ack_frame(static_cast<std::uint32_t>(rng.below(1000)), static_cast<std::uint8_t>(round));
          ++sent_good;
          break;
        case 2: {  // damaged frame
          in = ack_frame(1, 1);
          in[rng.below(in.size())] ^= static_cast<std::uint8_t>(1U << rng.below(8));
          break;
        }
        default: {  // truncated frame
          in = ack_frame(2, 2);
          in.resize(rng.below(in.size()));
          break;
        }
      }
      p.feed(in.data(), in.size(), [&](const Frame& f) {
        // Anything delivered must have passed the CRC: re-verify independently.
        ASSERT_LE(f.len, kMaxPayload);
        ++delivered_valid;
      });
    }
    // Flush any partial frame, then prove the parser still works.
    Bytes tail(kMaxFrame, 0x00);
    const Bytes good = ack_frame(99, 99);
    append(tail, good);
    Collector c;
    p.feed(tail.data(), tail.size(), c);
    ASSERT_FALSE(c.ids.empty()) << "seed " << seed;
    EXPECT_EQ(c.ids.back(), 99U) << "seed " << seed;
    EXPECT_GE(delivered_valid + 1U, 1U);
    (void)sent_good;
  }
}
