#include "sentinela/fft.hpp"

#include <cmath>

namespace sentinela {

bool RealFft::init(std::size_t n) noexcept {
  n_ = 0;
  if (n < 8 || n > kMaxFftSize || (n & (n - 1U)) != 0U) {
    return false;
  }
  const double two_pi = 6.283185307179586476925286766559;
  for (std::size_t k = 0; k <= n / 2; ++k) {
    const double a = two_pi * static_cast<double>(k) / static_cast<double>(n);
    cos_[k] = static_cast<float>(std::cos(a));
    sin_[k] = static_cast<float>(std::sin(a));
  }
  n_ = n;
  return true;
}

void RealFft::transform(const float* x) noexcept {
  const std::size_t m = n_ / 2;
  // Pack even samples as the real part and odd samples as the imaginary part, in bit-reversed
  // order, then run an in-place radix-2 decimation-in-time FFT of length m.
  std::size_t bits = 0;
  while ((static_cast<std::size_t>(1) << bits) < m) {
    ++bits;
  }
  for (std::size_t i = 0; i < m; ++i) {
    std::size_t r = 0;
    for (std::size_t b = 0; b < bits; ++b) {
      r |= ((i >> b) & 1U) << (bits - 1U - b);
    }
    re_[r] = x[2 * i];
    im_[r] = x[2 * i + 1];
  }
  for (std::size_t len = 2; len <= m; len <<= 1U) {
    const std::size_t half = len / 2;
    const std::size_t step = n_ / len;  // twiddle index step in the n-point tables
    for (std::size_t base = 0; base < m; base += len) {
      for (std::size_t j = 0; j < half; ++j) {
        const float c = cos_[j * step];
        const float s = sin_[j * step];  // w = c - i s
        const std::size_t a = base + j;
        const std::size_t b = a + half;
        const float tr = re_[b] * c + im_[b] * s;
        const float ti = im_[b] * c - re_[b] * s;
        re_[b] = re_[a] - tr;
        im_[b] = im_[a] - ti;
        re_[a] += tr;
        im_[a] += ti;
      }
    }
  }
}

// X[k] = E[k] + w^k O[k] from the half-length transform Z (even/odd split), for k = 0..n/2.
void RealFft::spectrum(const float* x, float* re, float* im) noexcept {
  if (n_ == 0) {
    return;
  }
  transform(x);
  const std::size_t m = n_ / 2;
  for (std::size_t k = 0; k <= m; ++k) {
    const std::size_t ka = k % m;
    const std::size_t kb = (m - k) % m;
    const float ar = re_[ka];
    const float ai = im_[ka];
    const float br = re_[kb];
    const float bi = im_[kb];
    const float er = 0.5F * (ar + br);
    const float ei = 0.5F * (ai - bi);
    const float orr = 0.5F * (ai + bi);
    const float oi = -0.5F * (ar - br);
    const float c = cos_[k];
    const float s = sin_[k];
    re[k] = er + c * orr + s * oi;
    im[k] = ei + c * oi - s * orr;
  }
}

void RealFft::power_spectrum(const float* x, float* power) noexcept {
  if (n_ == 0) {
    return;
  }
  transform(x);
  const std::size_t m = n_ / 2;
  for (std::size_t k = 0; k <= m; ++k) {
    const std::size_t ka = k % m;
    const std::size_t kb = (m - k) % m;
    const float ar = re_[ka];
    const float ai = im_[ka];
    const float br = re_[kb];
    const float bi = im_[kb];
    const float er = 0.5F * (ar + br);
    const float ei = 0.5F * (ai - bi);
    const float orr = 0.5F * (ai + bi);
    const float oi = -0.5F * (ar - br);
    const float c = cos_[k];
    const float s = sin_[k];
    const float xr = er + c * orr + s * oi;
    const float xi = ei + c * oi - s * orr;
    power[k] = xr * xr + xi * xi;
  }
}

}  // namespace sentinela
