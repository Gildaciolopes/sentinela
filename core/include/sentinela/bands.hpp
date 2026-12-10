#pragma once

#include <cstddef>
#include <cstdint>

namespace sentinela {

inline constexpr std::size_t kBands = 32;
inline constexpr std::size_t kMaxBandWeights = 1280;

enum class BandScale : std::uint8_t { mel, linear };

/// 32 triangular filters over the power spectrum, with their coefficients precomputed into fixed
/// arrays by build(). The 34 edges are evenly spaced on the mel scale (2595 log10(1 + f / 700))
/// or on the linear scale between `f_lo` and `f_hi`; filter b rises from edge b to edge b + 1 and
/// falls to edge b + 2. Filters are not area-normalised. A filter that would catch no FFT bin
/// takes the bin nearest to its centre with weight 1.
class FilterBank {
 public:
  /// `fft_size` is the real transform length; bins are k * rate_hz / fft_size, k = 0..n/2.
  /// Returns false for rate <= 0, f_lo >= f_hi, f_hi above Nyquist or an unsupported fft_size.
  bool build(BandScale scale, float rate_hz, std::size_t fft_size, float f_lo, float f_hi) noexcept;

  /// Band energies: out[b] = sum over the filter's bins of weight * power[bin].
  void apply(const float* power, float* out) const noexcept;

  bool ready() const noexcept { return ready_; }
  std::size_t first_bin(std::size_t band) const noexcept { return first_[band]; }
  std::size_t bin_count(std::size_t band) const noexcept { return count_[band]; }
  float weight(std::size_t band, std::size_t i) const noexcept { return w_[offset_[band] + i]; }

 private:
  bool ready_ = false;
  std::uint16_t first_[kBands] = {};
  std::uint16_t count_[kBands] = {};
  std::uint16_t offset_[kBands] = {};
  float w_[kMaxBandWeights] = {};
};

}  // namespace sentinela
