#pragma once

// Minimal WAV reader for the host tools (standard library, heap allowed: not part of the
// portable core).

#include <cstdint>
#include <string>
#include <vector>

namespace sentinela::tools {

struct WavData {
  std::uint32_t rate_hz = 0;
  std::vector<float> samples;  // mono, full scale +-1.0 (stereo is averaged to mono)
};

/// Reads a RIFF/WAVE file with PCM 16-bit samples, mono or stereo. Any other format (float,
/// 8/24/32 bit, more than two channels, compressed, not RIFF) fails with a message in `error`.
/// A data chunk longer than the file is read up to the end of the file.
bool read_wav_file(const std::string& path, WavData& out, std::string& error);

/// Same on an in-memory image (for tests).
bool parse_wav(const std::vector<std::uint8_t>& bytes, WavData& out, std::string& error);

/// Builds a 16-bit PCM WAV image from interleaved samples (tests and tools).
std::vector<std::uint8_t> make_wav16(std::uint32_t rate_hz, const std::vector<std::int16_t>& interleaved,
                                     unsigned channels = 1);

}  // namespace sentinela::tools
