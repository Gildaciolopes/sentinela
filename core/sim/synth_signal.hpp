#pragma once

// Deterministic synthetic machine signals for the anomaly detector (host only: tests and the
// simulator). Everything is plain arithmetic plus a seeded xorshift generator, so the same seed
// gives the same samples on every platform (no std distributions, no libm in the sample loop).
//
//   sound (16 kHz):     hum at 50/100/150/200/300 Hz + low white noise
//     bearing:          + a tone at 3.2 kHz (level = amplitude, full scale 1.0)
//     noise:            noise floor raised by `level` dB (broadband)
//   vibration (1.6 kHz): rotation at 25 Hz with its 2nd and 3rd harmonics + low white noise
//     imbalance:        the rotation tone times `level` (default x2)

#include <cmath>
#include <cstddef>
#include <cstdint>

namespace sentinela::synth {

enum class Fault : std::uint8_t { none, bearing, noise, imbalance };

class Rng {
 public:
  explicit Rng(std::uint32_t seed = 1) noexcept : s_(seed == 0 ? 0x9E3779B9U : seed) {}
  std::uint32_t next() noexcept {
    s_ ^= s_ << 13U;
    s_ ^= s_ >> 17U;
    s_ ^= s_ << 5U;
    return s_;
  }
  /// Uniform in [0, 1).
  double uniform() noexcept { return static_cast<double>(next() >> 8U) / 16777216.0; }
  /// Approximately N(0, 1): the Irwin-Hall sum of four uniforms, standardised.
  double gauss() noexcept {
    return (uniform() + uniform() + uniform() + uniform() - 2.0) * 1.7320508075688772;
  }

 private:
  std::uint32_t s_;
};

/// A sine oscillator advanced by a complex rotation (no sin() per sample).
class Osc {
 public:
  Osc() = default;
  Osc(double freq_hz, double rate_hz) {
    const double w = 6.283185307179586 * freq_hz / rate_hz;
    cr_ = std::cos(w);
    sr_ = std::sin(w);
  }
  double next() noexcept {
    const double out = s_;
    const double c = c_ * cr_ - s_ * sr_;
    const double s = s_ * cr_ + c_ * sr_;
    c_ = c;
    s_ = s;
    if (++n_ >= 2048) {  // keep |z| = 1
      const double inv = 1.0 / std::sqrt(c_ * c_ + s_ * s_);
      c_ *= inv;
      s_ *= inv;
      n_ = 0;
    }
    return out;
  }

 private:
  double c_ = 1.0;
  double s_ = 0.0;
  double cr_ = 1.0;
  double sr_ = 0.0;
  unsigned n_ = 0;
};

inline constexpr double kBearingHz = 3200.0;
inline constexpr double kDefaultBearingAmp = 0.02;
inline constexpr double kDefaultNoiseDb = 12.0;
inline constexpr double kDefaultImbalance = 2.0;

class Machine {
 public:
  /// channel 0: sound at 16 kHz; channel 1: vibration at 1.6 kHz.
  Machine(std::uint8_t channel, std::uint32_t seed) : channel_(channel), rng_(seed) {
    const double rate = channel == 0 ? 16000.0 : 1600.0;
    if (channel == 0) {
      const double hz[kTones] = {50.0, 100.0, 150.0, 200.0, 300.0};
      const double amp[kTones] = {0.10, 0.05, 0.03, 0.02, 0.01};
      for (std::size_t i = 0; i < kTones; ++i) {
        osc_[i] = Osc(hz[i], rate);
        amp_[i] = amp[i];
      }
      noise_ = 0.003;
      bearing_ = Osc(kBearingHz, rate);
    } else {
      const double hz[kTones] = {25.0, 50.0, 75.0, 0.0, 0.0};
      const double amp[kTones] = {0.05, 0.02, 0.01, 0.0, 0.0};
      for (std::size_t i = 0; i < kTones; ++i) {
        osc_[i] = Osc(hz[i], rate);
        amp_[i] = amp[i];
      }
      noise_ = 0.002;
    }
  }

  /// One sample (full scale +-1.0). `level` meaning depends on `fault` (see the file comment);
  /// pass 0 to use the default of that fault.
  float next(Fault fault = Fault::none, double level = 0.0) noexcept {
    double v = 0.0;
    for (std::size_t i = 0; i < kTones; ++i) {
      double a = amp_[i];
      if (channel_ == 1 && i == 0 && fault == Fault::imbalance) {
        a *= level > 0.0 ? level : kDefaultImbalance;
      }
      v += a * osc_[i].next();
    }
    double sigma = noise_;
    if (fault == Fault::noise) {
      sigma *= std::pow(10.0, (level > 0.0 ? level : kDefaultNoiseDb) / 20.0);
    }
    v += sigma * rng_.gauss();
    const double b = bearing_.next();
    if (channel_ == 0 && fault == Fault::bearing) {
      v += (level > 0.0 ? level : kDefaultBearingAmp) * b;
    }
    return static_cast<float>(v);
  }

 private:
  static constexpr std::size_t kTones = 5;
  std::uint8_t channel_;
  Rng rng_;
  Osc osc_[kTones];
  double amp_[kTones] = {};
  double noise_ = 0.0;
  Osc bearing_;
};

}  // namespace sentinela::synth
