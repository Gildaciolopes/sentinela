#pragma once

#include <cstddef>

namespace sentinela {

/// Largest supported transform length (real samples).
inline constexpr std::size_t kMaxFftSize = 1024;

/// Radix-2 FFT of a real signal, computed through a complex FFT of half the length. All storage
/// is inside the object (no heap); the twiddle tables are filled once by init().
class RealFft {
 public:
  /// `n` must be a power of two in 8..kMaxFftSize. Returns false (and leaves the object unusable)
  /// otherwise.
  bool init(std::size_t n) noexcept;
  std::size_t size() const noexcept { return n_; }

  /// Spectrum of x[0..n): re/im of bins 0..n/2 (n/2 + 1 values each). `x` is not modified.
  void spectrum(const float* x, float* re, float* im) noexcept;

  /// Power spectrum |X[k]|^2 for k = 0..n/2 (n/2 + 1 values).
  void power_spectrum(const float* x, float* power) noexcept;

  /// cos(2 pi k / n) for k = 0..n/2 (used for the Hann window).
  float cos_table(std::size_t k) const noexcept { return cos_[k]; }

 private:
  void transform(const float* x) noexcept;  // fills re_/im_ with the half-length FFT

  std::size_t n_ = 0;
  float cos_[kMaxFftSize / 2 + 1] = {};
  float sin_[kMaxFftSize / 2 + 1] = {};
  float re_[kMaxFftSize / 2] = {};
  float im_[kMaxFftSize / 2] = {};
};

}  // namespace sentinela
