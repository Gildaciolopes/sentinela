// FFT, filterbank, baseline statistics, state machine and synthetic-fault tests of the anomaly
// detector (docs/anomaly-detector.md). Synthetic signals come from sim/synth_signal.hpp with
// fixed seeds; everything is simulated and runs on the host.
#include <gtest/gtest.h>

#include <cmath>
#include <cstdio>
#include <vector>

#include "sentinela/anomaly_detector.hpp"
#include "sentinela/bands.hpp"
#include "sentinela/fft.hpp"
#include "synth_signal.hpp"

using namespace sentinela;
using synth::Fault;
using synth::Machine;
using synth::Rng;

// ---------------------------------------------------------------------------------------------
// FFT

namespace {

void reference_dft(const std::vector<double>& x, std::vector<double>& re, std::vector<double>& im) {
  const std::size_t n = x.size();
  re.assign(n / 2 + 1, 0.0);
  im.assign(n / 2 + 1, 0.0);
  for (std::size_t k = 0; k <= n / 2; ++k) {
    for (std::size_t t = 0; t < n; ++t) {
      const double a = -2.0 * M_PI * static_cast<double>(k * t % n) / static_cast<double>(n);
      re[k] += x[t] * std::cos(a);
      im[k] += x[t] * std::sin(a);
    }
  }
}

}  // namespace

TEST(Fft, RejectsUnsupportedSizes) {
  RealFft f;
  EXPECT_FALSE(f.init(0));
  EXPECT_FALSE(f.init(4));
  EXPECT_FALSE(f.init(100));
  EXPECT_FALSE(f.init(2048));
  EXPECT_TRUE(f.init(8));
  EXPECT_TRUE(f.init(1024));
}

TEST(Fft, MatchesAReferenceDftOnRandomSignals) {
  for (std::size_t n : {8U, 16U, 64U, 256U, 1024U}) {
    Rng rng(static_cast<std::uint32_t>(n) * 7919U);
    std::vector<float> x(n);
    std::vector<double> xd(n);
    for (std::size_t i = 0; i < n; ++i) {
      x[i] = static_cast<float>(rng.gauss());
      xd[i] = static_cast<double>(x[i]);
    }
    std::vector<double> rre, rim;
    reference_dft(xd, rre, rim);
    RealFft fft;
    ASSERT_TRUE(fft.init(n));
    std::vector<float> re(n / 2 + 1), im(n / 2 + 1), power(n / 2 + 1);
    fft.spectrum(x.data(), re.data(), im.data());
    fft.power_spectrum(x.data(), power.data());
    double peak = 0.0;
    for (std::size_t k = 0; k <= n / 2; ++k) {
      peak = std::fmax(peak, std::hypot(rre[k], rim[k]));
    }
    const double tol = 1.0e-4 * peak + 1.0e-4;
    for (std::size_t k = 0; k <= n / 2; ++k) {
      EXPECT_NEAR(static_cast<double>(re[k]), rre[k], tol) << "n=" << n << " k=" << k;
      EXPECT_NEAR(static_cast<double>(im[k]), rim[k], tol) << "n=" << n << " k=" << k;
      const double p = rre[k] * rre[k] + rim[k] * rim[k];
      EXPECT_NEAR(static_cast<double>(power[k]), p, 2.0e-4 * peak * peak + 1.0e-4)
          << "n=" << n << " k=" << k;
    }
  }
}

TEST(Fft, DcAndNyquistAreReal) {
  RealFft fft;
  ASSERT_TRUE(fft.init(16));
  std::vector<float> x(16);
  for (std::size_t i = 0; i < 16; ++i) {
    x[i] = (i % 2 == 0) ? 1.0F : -1.0F;  // pure Nyquist
  }
  std::vector<float> re(9), im(9);
  fft.spectrum(x.data(), re.data(), im.data());
  EXPECT_NEAR(re[8], 16.0F, 1.0e-4F);
  EXPECT_NEAR(im[8], 0.0F, 1.0e-4F);
  for (std::size_t k = 0; k < 8; ++k) {
    EXPECT_NEAR(re[k], 0.0F, 1.0e-4F) << k;
  }
}

TEST(Fft, DoesNotModifyItsInput) {
  RealFft fft;
  ASSERT_TRUE(fft.init(64));
  std::vector<float> x(64), copy(64);
  Rng rng(5);
  for (std::size_t i = 0; i < 64; ++i) {
    x[i] = static_cast<float>(rng.uniform());
    copy[i] = x[i];
  }
  std::vector<float> power(33);
  fft.power_spectrum(x.data(), power.data());
  EXPECT_EQ(x, copy);
}

// ---------------------------------------------------------------------------------------------
// Filterbanks

namespace {

// Index of the band with the most energy for a pure tone (Hann-windowed).
std::size_t loudest_band(const FilterBank& bank, RealFft& fft, std::size_t n, double rate,
                         double freq) {
  std::vector<float> x(n);
  for (std::size_t i = 0; i < n; ++i) {
    const double w = 0.5 * (1.0 - std::cos(2.0 * M_PI * static_cast<double>(i) / static_cast<double>(n)));
    x[i] = static_cast<float>(w * std::sin(2.0 * M_PI * freq * static_cast<double>(i) / rate));
  }
  std::vector<float> power(n / 2 + 1);
  fft.power_spectrum(x.data(), power.data());
  float e[kBands];
  bank.apply(power.data(), e);
  std::size_t best = 0;
  for (std::size_t b = 1; b < kBands; ++b) {
    if (e[b] > e[best]) {
      best = b;
    }
  }
  return best;
}

}  // namespace

TEST(Bands, RejectsBadParameters) {
  FilterBank b;
  EXPECT_FALSE(b.build(BandScale::mel, 0.0F, 1024, 50.0F, 8000.0F));
  EXPECT_FALSE(b.build(BandScale::mel, 16000.0F, 1024, 8000.0F, 50.0F));
  EXPECT_FALSE(b.build(BandScale::mel, 16000.0F, 1024, 50.0F, 9000.0F));  // above Nyquist
  EXPECT_FALSE(b.build(BandScale::mel, 16000.0F, 1000, 50.0F, 8000.0F));
  EXPECT_FALSE(b.ready());
  EXPECT_TRUE(b.build(BandScale::mel, 16000.0F, 1024, 50.0F, 8000.0F));
  EXPECT_TRUE(b.ready());
}

TEST(Bands, EveryBandHasBinsWithWeightsInZeroOne) {
  FilterBank sound, vib;
  ASSERT_TRUE(sound.build(BandScale::mel, 16000.0F, 1024, 50.0F, 8000.0F));
  ASSERT_TRUE(vib.build(BandScale::linear, 1600.0F, 256, 5.0F, 800.0F));
  for (const FilterBank* bank : {&sound, &vib}) {
    std::size_t prev_first = 0;
    for (std::size_t b = 0; b < kBands; ++b) {
      EXPECT_GE(bank->bin_count(b), 1U) << b;
      EXPECT_GE(bank->first_bin(b), prev_first) << b;  // bands move up in frequency
      prev_first = bank->first_bin(b);
      float peak = 0.0F;
      for (std::size_t i = 0; i < bank->bin_count(b); ++i) {
        EXPECT_GE(bank->weight(b, i), 0.0F);
        EXPECT_LE(bank->weight(b, i), 1.0F);
        peak = std::fmax(peak, bank->weight(b, i));
      }
      EXPECT_GT(peak, 0.4F) << b;
    }
  }
}

TEST(Bands, MelBandsGetWiderWithFrequency) {
  FilterBank bank;
  ASSERT_TRUE(bank.build(BandScale::mel, 16000.0F, 1024, 50.0F, 8000.0F));
  EXPECT_LT(bank.bin_count(0), bank.bin_count(31));
}

TEST(Bands, PureToneLandsInTheRightBand) {
  RealFft fft;
  ASSERT_TRUE(fft.init(1024));
  FilterBank mel;
  ASSERT_TRUE(mel.build(BandScale::mel, 16000.0F, 1024, 50.0F, 8000.0F));
  std::size_t previous = 0;
  for (double f : {100.0, 400.0, 1000.0, 3200.0, 6000.0}) {
    const std::size_t band = loudest_band(mel, fft, 1024, 16000.0, f);
    // The tone's bin must lie inside the winning band's span.
    const std::size_t bin = static_cast<std::size_t>(std::lround(f / 15.625));
    EXPECT_GE(bin + 1, mel.first_bin(band)) << f;
    EXPECT_LE(bin, mel.first_bin(band) + mel.bin_count(band)) << f;
    EXPECT_GE(band, previous) << f;
    previous = band;
  }
  // 3.2 kHz is high in the mel scale, 100 Hz low.
  EXPECT_GT(loudest_band(mel, fft, 1024, 16000.0, 3200.0), 20U);
  EXPECT_LT(loudest_band(mel, fft, 1024, 16000.0, 100.0), 6U);

  RealFft fft_v;
  ASSERT_TRUE(fft_v.init(256));
  FilterBank lin;
  ASSERT_TRUE(lin.build(BandScale::linear, 1600.0F, 256, 5.0F, 800.0F));
  // Linear bands: edge spacing (800 - 5) / 33 Hz; the 25 Hz tone is in band 0 or 1, 400 Hz near 16.
  EXPECT_LE(loudest_band(lin, fft_v, 256, 1600.0, 25.0), 1U);
  const std::size_t mid = loudest_band(lin, fft_v, 256, 1600.0, 400.0);
  EXPECT_GE(mid, 15U);
  EXPECT_LE(mid, 17U);
}

// ---------------------------------------------------------------------------------------------
// Baseline statistics and the state machine, with crafted feature streams

namespace {

// Small and quick: L = 10, calibration 5 windows, R = 3, C = 4.
AnomalyConfig small_config() {
  AnomalyConfig c = AnomalyConfig::vibration();
  c.learn_windows = 10;
  c.calibration_windows = 5;
  c.raise_windows = 3;
  c.clear_windows = 4;
  return c;
}

void fill(float* f, float v) {
  for (std::size_t b = 0; b < kBands; ++b) {
    f[b] = v;
  }
}

// Learns 10 windows whose bands alternate base +- 1 (mean base, variance 1), then calibrates
// with 5 windows scoring exactly 1: threshold = max(2, 1 + 4 * 0) = 2.
void learn_and_calibrate(AnomalyDetector& d, float base = 5.0F) {
  float f[kBands];
  for (int i = 0; i < 10; ++i) {
    fill(f, base + (i % 2 == 0 ? 1.0F : -1.0F));
    EXPECT_FALSE(d.on_window(f).has_value());
  }
  ASSERT_EQ(d.state(), AnomalyState::calibrating);
  for (int i = 0; i < 5; ++i) {
    fill(f, base + (i % 2 == 0 ? 1.0F : -1.0F));
    EXPECT_FALSE(d.on_window(f).has_value());
  }
  ASSERT_EQ(d.state(), AnomalyState::normal);
}

}  // namespace

TEST(AnomalyConfigTest, Defaults) {
  const AnomalyConfig s = AnomalyConfig::sound();
  EXPECT_EQ(s.frame_size, 1024);
  EXPECT_EQ(s.window_frames, 16);
  EXPECT_EQ(s.scale, BandScale::mel);
  EXPECT_EQ(s.learn_windows, 600U);
  EXPECT_FLOAT_EQ(s.k, 4.0F);
  EXPECT_FLOAT_EQ(s.t_min, 2.0F);
  EXPECT_EQ(s.raise_windows, 5);
  EXPECT_EQ(s.clear_windows, 10);
  const AnomalyConfig v = AnomalyConfig::vibration();
  EXPECT_EQ(v.frame_size, 256);
  EXPECT_EQ(v.window_frames, 6);
  EXPECT_EQ(v.scale, BandScale::linear);
}

TEST(AnomalyDetectorTest, InvalidConfigIsInert) {
  AnomalyConfig c = AnomalyConfig::sound();
  c.frame_size = 1000;
  AnomalyDetector d(c);
  EXPECT_FALSE(d.ok());
  EXPECT_FALSE(d.push_sample(0.5F).has_value());
  c = AnomalyConfig::sound();
  c.learn_windows = 1;
  EXPECT_FALSE(AnomalyDetector(c).ok());
  c = AnomalyConfig::sound();
  c.raise_windows = 0;
  EXPECT_FALSE(AnomalyDetector(c).ok());
}

TEST(AnomalyDetectorTest, WelfordMeanAndVariance) {
  AnomalyDetector d(small_config());
  ASSERT_TRUE(d.ok());
  // Band b of window i is i + b: mean 4.5 + b, population variance (10^2 - 1) / 12 = 8.25.
  float f[kBands];
  for (int i = 0; i < 10; ++i) {
    for (std::size_t b = 0; b < kBands; ++b) {
      f[b] = static_cast<float>(i) + static_cast<float>(b);
    }
    d.on_window(f);
  }
  ASSERT_EQ(d.state(), AnomalyState::calibrating);
  EXPECT_EQ(d.learned_windows(), 10U);
  for (std::size_t b = 0; b < kBands; ++b) {
    EXPECT_NEAR(d.mean(b), 4.5F + static_cast<float>(b), 1.0e-4F) << b;
    EXPECT_NEAR(d.sigma(b), std::sqrt(8.25F), 1.0e-4F) << b;
  }
}

TEST(AnomalyDetectorTest, VarianceFloorKeepsSilentBandsFromDominating) {
  AnomalyDetector d(small_config());
  float f[kBands];
  for (int i = 0; i < 10; ++i) {
    fill(f, 3.0F);  // zero variance
    d.on_window(f);
  }
  for (std::size_t b = 0; b < kBands; ++b) {
    EXPECT_NEAR(d.sigma(b), 0.01F, 1.0e-6F);  // sqrt(1e-4)
  }
}

TEST(AnomalyDetectorTest, ScoreIsRmsOfZAndTopBandIsArgmax) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float f[kBands];
  fill(f, 5.0F + 3.0F);  // z = 3 everywhere
  f[7] = 5.0F - 10.0F;   // z = -10 in band 7
  std::uint8_t top = 0;
  const float s = d.score(f, &top);
  EXPECT_NEAR(s, std::sqrt((31.0F * 9.0F + 100.0F) / 32.0F), 1.0e-4F);
  EXPECT_EQ(top, 7);
}

TEST(AnomalyDetectorTest, LearningThenCalibratingThenNormalAndNoEventsMeanwhile) {
  AnomalyDetector d(small_config());
  float f[kBands];
  for (int i = 1; i <= 10; ++i) {
    // Wild windows during learning must never produce an event.
    fill(f, static_cast<float>((i * 37) % 11) * 100.0F);
    EXPECT_EQ(d.state(), AnomalyState::learning);
    EXPECT_FALSE(d.on_window(f).has_value());
    EXPECT_EQ(d.windows(), static_cast<std::uint32_t>(i));
  }
  EXPECT_EQ(d.state(), AnomalyState::calibrating);  // window L reached
  for (int i = 1; i <= 5; ++i) {
    fill(f, 1.0e6F);  // far from the baseline, still no event
    EXPECT_EQ(d.state(), AnomalyState::calibrating);
    EXPECT_FALSE(d.on_window(f).has_value());
  }
  EXPECT_EQ(d.state(), AnomalyState::normal);  // window L + calibration reached
  EXPECT_EQ(d.windows(), 15U);
  EXPECT_GT(d.threshold(), 2.0F);              // calibrated on the wild windows
}

TEST(AnomalyDetectorTest, ThresholdIsMaxOfTMinAndMeanPlusKStd) {
  {
    AnomalyDetector d(small_config());
    learn_and_calibrate(d);
    EXPECT_FLOAT_EQ(d.threshold(), 2.0F);  // scores all 1: mean + 4 std = 1 < t_min
  }
  {
    AnomalyDetector d(small_config());
    float f[kBands];
    for (int i = 0; i < 10; ++i) {
      fill(f, 5.0F + (i % 2 == 0 ? 1.0F : -1.0F));
      d.on_window(f);
    }
    // Calibration scores alternate 1 and 3 (mean 2 would need exact math): use 0.0 and 2.0 offsets
    // from the mean: scores 0, 2, 0, 2, 0 -> mean 0.8, population std sqrt(0.96).
    const float offsets[5] = {0.0F, 2.0F, 0.0F, 2.0F, 0.0F};
    for (float o : offsets) {
      fill(f, 5.0F + o);
      d.on_window(f);
    }
    ASSERT_EQ(d.state(), AnomalyState::normal);
    const float mean = 0.8F;
    const float sd = std::sqrt(0.96F);
    EXPECT_NEAR(d.threshold(), std::fmax(2.0F, mean + 4.0F * sd), 1.0e-4F);
  }
}

TEST(AnomalyDetectorTest, RaisesAfterRConsecutiveWindowsAboveTheThreshold) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float f[kBands];
  fill(f, 5.0F + 3.0F);
  f[7] = 5.0F + 11.0F;  // top band 7
  EXPECT_FALSE(d.on_window(f).has_value());
  EXPECT_EQ(d.raise_run(), 1U);
  EXPECT_FALSE(d.on_window(f).has_value());
  const MaybeAnomaly t = d.on_window(f);  // third consecutive window
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->kind, AlarmKind::raise);
  EXPECT_NEAR(t->score, std::sqrt((31.0F * 9.0F + 121.0F) / 32.0F), 1.0e-4F);
  EXPECT_FLOAT_EQ(t->threshold, 2.0F);
  EXPECT_EQ(t->top_band, 7);
  EXPECT_EQ(d.state(), AnomalyState::anomaly);
  EXPECT_EQ(d.windows(), 18U);
  // Further high windows stay quiet.
  EXPECT_FALSE(d.on_window(f).has_value());
}

TEST(AnomalyDetectorTest, AWindowAtOrBelowTheThresholdBreaksTheRaiseRun) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float hi[kBands], lo[kBands];
  fill(hi, 5.0F + 3.0F);
  fill(lo, 5.0F + 1.9F);  // score 1.9: below the threshold of 2
  EXPECT_FALSE(d.on_window(hi).has_value());
  EXPECT_FALSE(d.on_window(hi).has_value());
  EXPECT_FALSE(d.on_window(lo).has_value());
  EXPECT_EQ(d.raise_run(), 0U);
  EXPECT_FALSE(d.on_window(hi).has_value());
  EXPECT_FALSE(d.on_window(hi).has_value());
  EXPECT_EQ(d.state(), AnomalyState::normal);
  EXPECT_TRUE(d.on_window(hi).has_value());
  EXPECT_EQ(d.state(), AnomalyState::anomaly);
}

TEST(AnomalyDetectorTest, ClearsAfterCConsecutiveWindowsBelowEightyPercentOfTheThreshold) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float hi[kBands], ok[kBands], mid[kBands];
  fill(hi, 5.0F + 3.0F);
  fill(ok, 5.0F + 1.0F);   // score 1 < 1.6
  fill(mid, 5.0F + 1.7F);  // score 1.7: below T but not below 0.8 T
  for (int i = 0; i < 3; ++i) {
    d.on_window(hi);
  }
  ASSERT_EQ(d.state(), AnomalyState::anomaly);
  for (int i = 0; i < 3; ++i) {
    EXPECT_FALSE(d.on_window(ok).has_value());
  }
  EXPECT_EQ(d.clear_run(), 3U);
  EXPECT_FALSE(d.on_window(mid).has_value());  // breaks the run
  EXPECT_EQ(d.clear_run(), 0U);
  EXPECT_FALSE(d.on_window(hi).has_value());   // so does a high window
  for (int i = 0; i < 3; ++i) {
    EXPECT_FALSE(d.on_window(ok).has_value());
  }
  EXPECT_EQ(d.state(), AnomalyState::anomaly);
  const MaybeAnomaly t = d.on_window(ok);      // fourth in a row
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->kind, AlarmKind::clear);
  EXPECT_NEAR(t->score, 1.0F, 1.0e-4F);
  EXPECT_FLOAT_EQ(t->threshold, 2.0F);
  EXPECT_EQ(d.state(), AnomalyState::normal);
}

TEST(AnomalyDetectorTest, FullCycleLearningToAnomalyAndBackToNormal) {
  AnomalyDetector d(small_config());
  EXPECT_EQ(d.state(), AnomalyState::learning);
  learn_and_calibrate(d);
  float hi[kBands], ok[kBands];
  fill(hi, 5.0F + 4.0F);
  fill(ok, 5.0F);
  std::vector<AlarmKind> kinds;
  std::vector<std::uint32_t> at;
  for (int i = 0; i < 40; ++i) {
    const MaybeAnomaly t = d.on_window(i >= 5 && i < 15 ? hi : ok);
    if (t) {
      kinds.push_back(t->kind);
      at.push_back(d.windows());
    }
  }
  ASSERT_EQ(kinds.size(), 2U);
  EXPECT_EQ(kinds[0], AlarmKind::raise);
  EXPECT_EQ(kinds[1], AlarmKind::clear);
  EXPECT_EQ(at[0], 15U + 5U + 3U);       // third high window (R = 3)
  EXPECT_EQ(at[1], 15U + 15U + 4U);      // fourth quiet window (C = 4)
  EXPECT_EQ(d.state(), AnomalyState::normal);
}

TEST(AnomalyDetectorTest, RelearnRestartsFromLearning) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  d.relearn();
  EXPECT_EQ(d.state(), AnomalyState::learning);
  EXPECT_EQ(d.windows(), 0U);
  EXPECT_EQ(d.learned_windows(), 0U);
}

TEST(AnomalyDetectorTest, RelearnFromNormalReturnsNothing) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  EXPECT_FALSE(d.relearn().has_value());
}

TEST(AnomalyDetectorTest, RelearnFromAnomalyReturnsAClearThenRestarts) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float hi[kBands];
  fill(hi, 5.0F + 3.0F);
  d.on_window(hi);
  d.on_window(hi);
  ASSERT_TRUE(d.on_window(hi).has_value());
  ASSERT_EQ(d.state(), AnomalyState::anomaly);
  const float score = d.last_score();
  const float thr = d.threshold();
  const MaybeAnomaly t = d.relearn();
  ASSERT_TRUE(t.has_value());
  EXPECT_EQ(t->kind, AlarmKind::clear);
  EXPECT_FLOAT_EQ(t->score, score);
  EXPECT_FLOAT_EQ(t->threshold, thr);
  EXPECT_EQ(d.state(), AnomalyState::learning);
  EXPECT_FALSE(d.relearn().has_value());  // already learning: nothing to close
}

TEST(AnomalyDetectorTest, NonFiniteWindowsAreDropped) {
  AnomalyDetector d(small_config());
  float f[kBands];
  fill(f, 1.0F);
  f[3] = NAN;
  EXPECT_FALSE(d.on_window(f).has_value());
  EXPECT_EQ(d.windows(), 0U);
}

TEST(AnomalyDetectorTest, NonFiniteWindowBreaksTheRaiseAndClearRuns) {
  AnomalyDetector d(small_config());
  learn_and_calibrate(d);
  float hi[kBands], bad[kBands], lo[kBands];
  fill(hi, 5.0F + 3.0F);
  fill(bad, 1.0F);
  bad[0] = NAN;
  fill(lo, 5.0F);
  d.on_window(hi);
  d.on_window(hi);
  ASSERT_EQ(d.raise_run(), 2U);
  EXPECT_FALSE(d.on_window(bad).has_value());
  EXPECT_EQ(d.raise_run(), 0U);
  d.on_window(hi);
  d.on_window(hi);
  ASSERT_TRUE(d.on_window(hi).has_value());  // needs three fresh windows after the corrupt one
  d.on_window(lo);
  d.on_window(lo);
  ASSERT_EQ(d.clear_run(), 2U);
  EXPECT_FALSE(d.on_window(bad).has_value());
  EXPECT_EQ(d.clear_run(), 0U);
}

TEST(AnomalyDetectorTest, SameInputGivesTheSameOutput) {
  auto run = [] {
    AnomalyDetector d(small_config());
    learn_and_calibrate(d);
    Rng rng(99);
    std::vector<float> scores;
    std::vector<std::uint32_t> events;
    float f[kBands];
    for (int i = 0; i < 200; ++i) {
      const float shift = (i / 25) % 2 == 1 ? 4.0F : 0.0F;
      for (std::size_t b = 0; b < kBands; ++b) {
        f[b] = 5.0F + shift + static_cast<float>(rng.gauss());
      }
      if (d.on_window(f)) {
        events.push_back(d.windows());
      }
      scores.push_back(d.last_score());
    }
    return std::make_pair(scores, events);
  };
  const auto a = run();
  const auto b = run();
  EXPECT_EQ(a.first, b.first);  // bit-identical on one machine and compiler
  EXPECT_EQ(a.second, b.second);
  EXPECT_FALSE(a.second.empty());
}

// ---------------------------------------------------------------------------------------------
// Samples -> windows

TEST(AnomalyDetectorTest, OneWindowEveryWFramesOfNSamples) {
  AnomalyConfig c = AnomalyConfig::vibration();  // 256 * 6 = 1536 samples per window
  c.learn_windows = 4;
  AnomalyDetector d(c);
  Machine m(1, 3);
  for (int i = 0; i < 1535; ++i) {
    d.push_sample(m.next());
  }
  EXPECT_EQ(d.windows(), 0U);
  d.push_sample(m.next());
  EXPECT_EQ(d.windows(), 1U);
  for (int i = 0; i < 1536 * 2; ++i) {
    d.push_sample(m.next());
  }
  EXPECT_EQ(d.windows(), 3U);
}

TEST(AnomalyDetectorTest, Int16AndFloatInputsAgree) {
  AnomalyConfig c = AnomalyConfig::vibration();
  c.learn_windows = 3;
  AnomalyDetector a(c), b(c);
  Machine m(1, 4);
  std::vector<std::int16_t> pcm(1536 * 4);
  std::vector<float> fl(pcm.size());
  for (std::size_t i = 0; i < pcm.size(); ++i) {
    pcm[i] = static_cast<std::int16_t>(std::lround(m.next() * 32768.0F));
    fl[i] = static_cast<float>(pcm[i]) / 32768.0F;
  }
  a.push(pcm.data(), pcm.size(), [](const AnomalyTransition&) {});
  b.push(fl.data(), fl.size(), [](const AnomalyTransition&) {});
  EXPECT_EQ(a.windows(), 4U);
  for (std::size_t band = 0; band < kBands; ++band) {
    EXPECT_FLOAT_EQ(a.mean(band), b.mean(band));
  }
}

// ---------------------------------------------------------------------------------------------
// Synthetic faults (simulated signals, fixed seeds, host run)

namespace {

struct Ev {
  AlarmKind kind;
  std::uint32_t window;  // detector window count when it happened
  float score;
  float threshold;
  std::uint8_t top_band;
};

struct Rig {
  AnomalyDetector det;
  Machine machine;
  std::size_t samples_per_window;
  std::vector<Ev> events;

  Rig(const AnomalyConfig& c, std::uint8_t channel, std::uint32_t seed)
      : det(c),
        machine(channel, seed),
        samples_per_window(static_cast<std::size_t>(c.frame_size) * c.window_frames) {}

  void run_windows(std::uint32_t n, Fault fault = Fault::none, double level = 0.0) {
    for (std::size_t i = 0; i < static_cast<std::size_t>(n) * samples_per_window; ++i) {
      if (const MaybeAnomaly t = det.push_sample(machine.next(fault, level))) {
        events.push_back({t->kind, det.windows(), t->score, t->threshold, t->top_band});
      }
    }
  }
};

AnomalyConfig sound_cfg() {
  AnomalyConfig c = AnomalyConfig::sound();
  c.learn_windows = 120;  // 2 min instead of 10 to keep the tests quick
  return c;
}

AnomalyConfig vibration_cfg() { return AnomalyConfig::vibration(); }  // full defaults, L = 600

constexpr std::uint32_t kSoundSeed = 1234;
constexpr std::uint32_t kVibSeed = 5678;

}  // namespace

TEST(SyntheticFaults, NormalSoundIsLearnedAndCalibrated) {
  Rig r(sound_cfg(), 0, kSoundSeed);
  r.run_windows(120 + 60);
  EXPECT_EQ(r.det.state(), AnomalyState::normal);
  EXPECT_TRUE(r.events.empty());
  std::printf("[simulated] sound baseline: threshold %.3f after %u windows\n",
              static_cast<double>(r.det.threshold()), r.det.windows());
  EXPECT_GE(r.det.threshold(), 2.0F);
  EXPECT_LT(r.det.threshold(), 3.0F);
}

namespace {

void expect_fault_raises_and_clears(const AnomalyConfig& cfg, std::uint8_t channel,
                                    std::uint32_t seed, Fault fault, double level,
                                    const char* label) {
  Rig r(cfg, channel, seed);
  const std::uint32_t calibrated = cfg.learn_windows + cfg.learn_windows / 2;
  r.run_windows(calibrated + 30);  // quiet normal operation first
  ASSERT_TRUE(r.events.empty()) << label;
  const std::uint32_t fault_start = r.det.windows();
  r.run_windows(20, fault, level);
  ASSERT_GE(r.events.size(), 1U) << label;
  EXPECT_EQ(r.events[0].kind, AlarmKind::raise) << label;
  // The fault fills whole windows from the first one: raise on the R-th (here the 5th).
  EXPECT_EQ(r.events[0].window, fault_start + cfg.raise_windows) << label;
  EXPECT_GT(r.events[0].score, r.events[0].threshold) << label;
  std::printf("[simulated] %s: raised at window %u (+%u), score %.2f, threshold %.2f, band %u\n",
              label, r.events[0].window, r.events[0].window - fault_start,
              static_cast<double>(r.events[0].score), static_cast<double>(r.events[0].threshold),
              static_cast<unsigned>(r.events[0].top_band));
  ASSERT_EQ(r.events.size(), 1U) << label;
  // Back to normal: clears after C quiet windows.
  const std::uint32_t back = r.det.windows();
  r.run_windows(30);
  ASSERT_EQ(r.events.size(), 2U) << label;
  EXPECT_EQ(r.events[1].kind, AlarmKind::clear) << label;
  EXPECT_EQ(r.events[1].window, back + cfg.clear_windows) << label;
  EXPECT_EQ(r.det.state(), AnomalyState::normal) << label;
}

}  // namespace

TEST(SyntheticFaults, BearingToneAt3200HzRaisesWithinRWindows) {
  expect_fault_raises_and_clears(sound_cfg(), 0, kSoundSeed, Fault::bearing, 0.0, "bearing 3.2 kHz");
}

TEST(SyntheticFaults, BroadbandNoiseRiseOf12DbRaisesWithinRWindows) {
  expect_fault_raises_and_clears(sound_cfg(), 0, kSoundSeed, Fault::noise, 12.0, "noise +12 dB");
}

TEST(SyntheticFaults, ImbalanceAtTheRotationFrequencyDoubledRaisesWithinRWindows) {
  expect_fault_raises_and_clears(vibration_cfg(), 1, kVibSeed, Fault::imbalance, 2.0,
                                 "imbalance x2");
}

TEST(SyntheticFaults, BearingToneTopBandIsTheOneAroundItsFrequency) {
  Rig r(sound_cfg(), 0, kSoundSeed);
  r.run_windows(180 + 10);
  r.run_windows(10, Fault::bearing);
  ASSERT_FALSE(r.events.empty());
  FilterBank bank;
  ASSERT_TRUE(bank.build(BandScale::mel, 16000.0F, 1024, 50.0F, 8000.0F));
  const std::size_t bin = static_cast<std::size_t>(std::lround(3200.0 / 15.625));
  const std::uint8_t band = r.events[0].top_band;
  ASSERT_LT(band, kBands);
  EXPECT_GE(bin + 1, bank.first_bin(band));
  EXPECT_LE(bin, bank.first_bin(band) + bank.bin_count(band));
}

TEST(SyntheticFaults, SmallerFaultsStayBelowTheThreshold) {
  // A 6 dB broadband rise is also caught, a 0.3 dB one is not: the threshold has real margin.
  {
    Rig r(sound_cfg(), 0, kSoundSeed);
    r.run_windows(180 + 10);
    r.run_windows(20, Fault::noise, 0.3);
    EXPECT_TRUE(r.events.empty());
  }
  {
    Rig r(sound_cfg(), 0, kSoundSeed);
    r.run_windows(180 + 10);
    r.run_windows(20, Fault::noise, 6.0);
    EXPECT_FALSE(r.events.empty());
  }
}

TEST(SyntheticFaults, UnchangedSoundNeverRaisesInThirtySimulatedMinutes) {
  Rig r(sound_cfg(), 0, kSoundSeed);
  r.run_windows(180);
  ASSERT_EQ(r.det.state(), AnomalyState::normal);
  float max_score = 0.0F;
  const std::uint32_t windows_30_min = 30 * 60;  // W = 16 frames of 64 ms ~ 1.024 s per window
  for (std::uint32_t i = 0; i < windows_30_min; ++i) {
    r.run_windows(1);
    max_score = std::fmax(max_score, r.det.last_score());
  }
  EXPECT_TRUE(r.events.empty());
  std::printf("[simulated] sound, %u windows (~%u min): max score %.3f, threshold %.3f\n",
              windows_30_min, windows_30_min * 1024U / 60000U, static_cast<double>(max_score),
              static_cast<double>(r.det.threshold()));
  EXPECT_LT(max_score, r.det.threshold());
}

TEST(SyntheticFaults, UnchangedVibrationNeverRaisesInThirtySimulatedMinutes) {
  Rig r(vibration_cfg(), 1, kVibSeed);
  r.run_windows(600 + 300);
  ASSERT_EQ(r.det.state(), AnomalyState::normal);
  float max_score = 0.0F;
  const std::uint32_t windows_30_min = 30 * 60 * 1000U / 960U;  // W = 6 frames of 160 ms = 0.96 s
  for (std::uint32_t i = 0; i < windows_30_min; ++i) {
    r.run_windows(1);
    max_score = std::fmax(max_score, r.det.last_score());
  }
  EXPECT_TRUE(r.events.empty());
  std::printf("[simulated] vibration, %u windows (30 min): max score %.3f, threshold %.3f\n",
              windows_30_min, static_cast<double>(max_score), static_cast<double>(r.det.threshold()));
  EXPECT_LT(max_score, r.det.threshold());
}

TEST(SyntheticFaults, SameSeedSameResult) {
  auto run = [] {
    Rig r(sound_cfg(), 0, kSoundSeed);
    r.run_windows(180 + 10);
    r.run_windows(10, Fault::bearing);
    return std::make_pair(r.events[0].window, r.events[0].score);
  };
  const auto a = run();
  const auto b = run();
  EXPECT_EQ(a.first, b.first);
  EXPECT_EQ(a.second, b.second);
}
