#include "wav.hpp"

#include <fstream>
#include <iterator>

namespace sentinela::tools {
namespace {

std::uint32_t u32(const std::vector<std::uint8_t>& b, std::size_t o) {
  return static_cast<std::uint32_t>(b[o]) | (static_cast<std::uint32_t>(b[o + 1]) << 8U) |
         (static_cast<std::uint32_t>(b[o + 2]) << 16U) | (static_cast<std::uint32_t>(b[o + 3]) << 24U);
}

std::uint16_t u16(const std::vector<std::uint8_t>& b, std::size_t o) {
  return static_cast<std::uint16_t>(b[o] | (b[o + 1] << 8U));
}

bool tag(const std::vector<std::uint8_t>& b, std::size_t o, const char* t) {
  return b[o] == static_cast<std::uint8_t>(t[0]) && b[o + 1] == static_cast<std::uint8_t>(t[1]) &&
         b[o + 2] == static_cast<std::uint8_t>(t[2]) && b[o + 3] == static_cast<std::uint8_t>(t[3]);
}

}  // namespace

bool parse_wav(const std::vector<std::uint8_t>& b, WavData& out, std::string& error) {
  out = WavData();
  if (b.size() < 12 || !tag(b, 0, "RIFF") || !tag(b, 8, "WAVE")) {
    error = "not a RIFF/WAVE file";
    return false;
  }
  bool have_fmt = false;
  std::uint16_t format = 0;
  std::uint16_t channels = 0;
  std::uint16_t bits = 0;
  std::size_t pos = 12;
  while (pos + 8 <= b.size()) {
    const std::size_t size = u32(b, pos + 4);
    const std::size_t body = pos + 8;
    if (tag(b, pos, "fmt ")) {
      if (size < 16 || body + 16 > b.size()) {
        error = "truncated fmt chunk";
        return false;
      }
      format = u16(b, body);
      channels = u16(b, body + 2);
      out.rate_hz = u32(b, body + 4);
      bits = u16(b, body + 14);
      have_fmt = true;
    } else if (tag(b, pos, "data")) {
      if (!have_fmt) {
        error = "data chunk before fmt chunk";
        return false;
      }
      if (format != 1) {
        error = "unsupported WAV format " + std::to_string(format) + " (only PCM is supported)";
        return false;
      }
      if (bits != 16) {
        error = "unsupported sample size " + std::to_string(bits) + " bits (only 16 is supported)";
        return false;
      }
      if (channels != 1 && channels != 2) {
        error = "unsupported channel count " + std::to_string(channels) + " (mono or stereo only)";
        return false;
      }
      if (out.rate_hz == 0) {
        error = "sample rate is 0";
        return false;
      }
      const std::size_t avail = b.size() - body;
      const std::size_t len = size < avail ? size : avail;
      const std::size_t frame_bytes = 2U * channels;
      const std::size_t frames = len / frame_bytes;
      out.samples.resize(frames);
      for (std::size_t i = 0; i < frames; ++i) {
        float acc = 0.0F;
        for (std::size_t c = 0; c < channels; ++c) {
          const std::size_t o = body + i * frame_bytes + 2 * c;
          acc += static_cast<float>(static_cast<std::int16_t>(u16(b, o)));
        }
        out.samples[i] = acc / (static_cast<float>(channels) * 32768.0F);
      }
      return true;
    }
    pos = body + size + (size & 1U);
  }
  error = have_fmt ? "no data chunk" : "no fmt chunk";
  return false;
}

bool read_wav_file(const std::string& path, WavData& out, std::string& error) {
  std::ifstream in(path, std::ios::binary);
  if (!in) {
    error = "cannot open file";
    return false;
  }
  const std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(in)),
                                        std::istreambuf_iterator<char>());
  return parse_wav(bytes, out, error);
}

std::vector<std::uint8_t> make_wav16(std::uint32_t rate_hz, const std::vector<std::int16_t>& samples,
                                     unsigned channels) {
  std::vector<std::uint8_t> b;
  auto put16 = [&b](std::uint16_t v) {
    b.push_back(static_cast<std::uint8_t>(v & 0xFFU));
    b.push_back(static_cast<std::uint8_t>(v >> 8U));
  };
  auto put32 = [&b](std::uint32_t v) {
    for (unsigned i = 0; i < 4; ++i) {
      b.push_back(static_cast<std::uint8_t>((v >> (8U * i)) & 0xFFU));
    }
  };
  auto put_tag = [&b](const char* t) {
    for (int i = 0; i < 4; ++i) {
      b.push_back(static_cast<std::uint8_t>(t[i]));
    }
  };
  const std::uint32_t data_bytes = static_cast<std::uint32_t>(samples.size() * 2);
  put_tag("RIFF");
  put32(36U + data_bytes);
  put_tag("WAVE");
  put_tag("fmt ");
  put32(16);
  put16(1);
  put16(static_cast<std::uint16_t>(channels));
  put32(rate_hz);
  put32(rate_hz * channels * 2U);
  put16(static_cast<std::uint16_t>(channels * 2U));
  put16(16);
  put_tag("data");
  put32(data_bytes);
  for (std::int16_t s : samples) {
    put16(static_cast<std::uint16_t>(s));
  }
  return b;
}

}  // namespace sentinela::tools
