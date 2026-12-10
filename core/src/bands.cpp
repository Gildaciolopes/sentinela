#include "sentinela/bands.hpp"

#include <cmath>

#include "sentinela/fft.hpp"

namespace sentinela {

namespace {

double to_scale(BandScale s, double f) noexcept {
  return s == BandScale::mel ? 2595.0 * std::log10(1.0 + f / 700.0) : f;
}

double from_scale(BandScale s, double v) noexcept {
  return s == BandScale::mel ? 700.0 * (std::pow(10.0, v / 2595.0) - 1.0) : v;
}

}  // namespace

bool FilterBank::build(BandScale scale, float rate_hz, std::size_t fft_size, float f_lo,
                       float f_hi) noexcept {
  ready_ = false;
  if (!(rate_hz > 0.0F) || !(f_lo >= 0.0F) || !(f_hi > f_lo) || f_hi > rate_hz / 2.0F ||
      fft_size < 8 || fft_size > kMaxFftSize || (fft_size & (fft_size - 1U)) != 0U) {
    return false;
  }
  const double bin_hz = static_cast<double>(rate_hz) / static_cast<double>(fft_size);
  const std::size_t max_bin = fft_size / 2;
  const double lo = to_scale(scale, static_cast<double>(f_lo));
  const double hi = to_scale(scale, static_cast<double>(f_hi));
  double edge[kBands + 2];
  for (std::size_t i = 0; i < kBands + 2; ++i) {
    edge[i] = from_scale(
        scale, lo + (hi - lo) * static_cast<double>(i) / static_cast<double>(kBands + 1));
  }
  std::size_t used = 0;
  for (std::size_t b = 0; b < kBands; ++b) {
    const double l = edge[b];
    const double c = edge[b + 1];
    const double r = edge[b + 2];
    std::size_t k0 = static_cast<std::size_t>(std::ceil(l / bin_hz));
    std::size_t k1 = static_cast<std::size_t>(std::floor(r / bin_hz));
    if (k1 > max_bin) {
      k1 = max_bin;
    }
    // Skip bins sitting exactly on an outer edge (weight 0).
    while (k0 <= k1 && static_cast<double>(k0) * bin_hz <= l) {
      ++k0;
    }
    while (k1 >= k0 && k1 > 0 && static_cast<double>(k1) * bin_hz >= r) {
      --k1;
    }
    const bool has_bins = k1 >= k0;
    const std::size_t count = has_bins ? k1 - k0 + 1 : 1;
    if (used + count > kMaxBandWeights) {
      return false;
    }
    count_[b] = static_cast<std::uint16_t>(count);
    offset_[b] = static_cast<std::uint16_t>(used);
    if (has_bins) {
      first_[b] = static_cast<std::uint16_t>(k0);
      for (std::size_t k = k0; k <= k1; ++k) {
        const double f = static_cast<double>(k) * bin_hz;
        const double w = f <= c ? (f - l) / (c - l) : (r - f) / (r - c);
        w_[used++] = static_cast<float>(w > 0.0 ? w : 0.0);
      }
    } else {
      std::size_t nearest = static_cast<std::size_t>(std::floor(c / bin_hz + 0.5));
      if (nearest > max_bin) {
        nearest = max_bin;
      }
      first_[b] = static_cast<std::uint16_t>(nearest);
      w_[used++] = 1.0F;
    }
  }
  ready_ = true;
  return true;
}

void FilterBank::apply(const float* power, float* out) const noexcept {
  for (std::size_t b = 0; b < kBands; ++b) {
    float sum = 0.0F;
    const float* w = &w_[offset_[b]];
    const float* p = &power[first_[b]];
    for (std::size_t i = 0; i < count_[b]; ++i) {
      sum += w[i] * p[i];
    }
    out[b] = sum;
  }
}

}  // namespace sentinela
