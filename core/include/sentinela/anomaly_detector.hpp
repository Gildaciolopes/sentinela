#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>

#include "sentinela/bands.hpp"
#include "sentinela/fft.hpp"
#include "sentinela/messages.hpp"

namespace sentinela {

/// Parameters of one detector instance (see docs/anomaly-detector.md).
struct AnomalyConfig {
  std::uint16_t frame_size = 1024;   // FFT length N, power of two, 8..1024
  std::uint16_t window_frames = 16;  // W frames averaged into one window
  float sample_rate_hz = 16000.0F;
  BandScale scale = BandScale::mel;
  float f_lo_hz = 50.0F;
  float f_hi_hz = 8000.0F;

  std::uint32_t learn_windows = 600;        // L (>= 2)
  std::uint32_t calibration_windows = 0;    // 0 = L / 2
  float k = 4.0F;                           // threshold = max(t_min, mean + k * std)
  float t_min = 2.0F;
  float clear_ratio = 0.8F;                 // clears below clear_ratio * threshold
  std::uint16_t raise_windows = 5;          // R
  std::uint16_t clear_windows = 10;         // C
  float variance_floor = 1.0e-4F;

  /// Channel 0: microphone, 16 kHz, N = 1024, W = 16, 32 mel bands 50 Hz .. 8 kHz.
  static AnomalyConfig sound() noexcept;
  /// Channel 1: accelerometer, 1.6 kHz, N = 256, W = 6, 32 linear bands 5 .. 800 Hz.
  static AnomalyConfig vibration() noexcept;
};

enum class AnomalyState : std::uint8_t { learning, calibrating, normal, anomaly };
const char* anomaly_state_name(AnomalyState s) noexcept;

/// Samples -> frames -> windows. Hann window, real FFT, triangular filterbank, log10(E + 1e-10),
/// averaged over `window_frames` frames without overlap. No heap; about 20 KB of state (sized for N = 1024).
class FeatureExtractor {
 public:
  FeatureExtractor() noexcept = default;
  explicit FeatureExtractor(const AnomalyConfig& cfg) noexcept { init(cfg); }
  bool init(const AnomalyConfig& cfg) noexcept;
  bool ok() const noexcept { return ok_; }

  /// Adds one sample (full scale = +-1.0). Returns true when it completed a window; the feature
  /// vector is then in features().
  bool push_sample(float x) noexcept;
  const float* features() const noexcept { return features_; }
  /// Drops the partial frame and window (a break in the signal).
  void reset() noexcept;

 private:
  bool ok_ = false;
  std::uint16_t frame_size_ = 0;
  std::uint16_t window_frames_ = 0;
  std::uint16_t fill_ = 0;
  std::uint16_t frames_in_window_ = 0;
  RealFft fft_;
  FilterBank bank_;
  float frame_[kMaxFftSize] = {};
  float power_[kMaxFftSize / 2 + 1] = {};
  float sum_[kBands] = {};
  float features_[kBands] = {};
};

struct AnomalyTransition {
  AlarmKind kind = AlarmKind::raise;
  float score = 0.0F;
  float threshold = 0.0F;
  std::uint8_t top_band = kNoBand;
};
using MaybeAnomaly = std::optional<AnomalyTransition>;

/// One detector (one channel): learns the baseline of a machine, then scores every window.
/// Learning and calibration windows never produce events.
class AnomalyDetector {
 public:
  AnomalyDetector() noexcept = default;
  explicit AnomalyDetector(const AnomalyConfig& cfg) noexcept { init(cfg); }
  /// False (detector stays inert) when the config is invalid.
  bool init(const AnomalyConfig& cfg) noexcept;
  bool ok() const noexcept { return ok_; }

  /// Feeds one sample; returns the transition when its window completes one.
  MaybeAnomaly push_sample(float x) noexcept;

  /// Feeds samples (float: full scale +-1.0; int16: divided by 32768); `on_transition` is called
  /// with each AnomalyTransition.
  template <class F>
  void push(const float* x, std::size_t n, F&& on_transition) noexcept {
    for (std::size_t i = 0; i < n; ++i) {
      if (const MaybeAnomaly t = push_sample(x[i])) {
        on_transition(*t);
      }
    }
  }
  template <class F>
  void push(const std::int16_t* x, std::size_t n, F&& on_transition) noexcept {
    for (std::size_t i = 0; i < n; ++i) {
      if (const MaybeAnomaly t = push_sample(static_cast<float>(x[i]) * (1.0F / 32768.0F))) {
        on_transition(*t);
      }
    }
  }

  /// Runs one precomputed feature vector (kBands values) through the state machine.
  MaybeAnomaly on_window(const float* features) noexcept;

  /// Score of a feature vector against the frozen baseline (state calibrating, normal or
  /// anomaly); 0 while learning. `top_band` receives argmax |z| when not null.
  float score(const float* features, std::uint8_t* top_band = nullptr) const noexcept;

  AnomalyState state() const noexcept { return state_; }
  /// Windows processed since start (1-based count of the last window).
  std::uint32_t windows() const noexcept { return windows_; }
  float threshold() const noexcept { return threshold_; }
  float last_score() const noexcept { return last_score_; }
  std::uint32_t learned_windows() const noexcept { return learned_; }
  std::uint32_t calibration_target() const noexcept { return calib_target_; }
  float mean(std::size_t band) const noexcept { return mean_[band]; }
  /// Standard deviation used for z (variance floor applied) once the baseline is frozen.
  float sigma(std::size_t band) const noexcept;
  std::uint16_t raise_run() const noexcept { return raise_run_; }
  std::uint16_t clear_run() const noexcept { return clear_run_; }
  const AnomalyConfig& config() const noexcept { return cfg_; }

  /// Restarts from LEARNING (a relearn request). From ANOMALY it returns a clear transition
  /// (last window score, current threshold) so the alarm can be closed; otherwise nullopt.
  MaybeAnomaly relearn() noexcept;

 private:
  void reset_learning() noexcept;
  void freeze_baseline() noexcept;

  AnomalyConfig cfg_;
  bool ok_ = false;
  FeatureExtractor extractor_;
  AnomalyState state_ = AnomalyState::learning;
  std::uint32_t windows_ = 0;
  std::uint32_t learned_ = 0;
  std::uint32_t calib_target_ = 0;
  std::uint32_t calib_n_ = 0;
  float calib_mean_ = 0.0F;
  float calib_m2_ = 0.0F;
  float threshold_ = 0.0F;
  float last_score_ = 0.0F;
  std::uint16_t raise_run_ = 0;
  std::uint16_t clear_run_ = 0;
  float mean_[kBands] = {};
  float m2_[kBands] = {};
  float inv_sigma_[kBands] = {};
};

}  // namespace sentinela
