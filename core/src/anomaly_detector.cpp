#include "sentinela/anomaly_detector.hpp"

#include <cmath>

namespace sentinela {

AnomalyConfig AnomalyConfig::sound() noexcept {
  AnomalyConfig c;
  c.frame_size = 1024;
  c.window_frames = 16;
  c.sample_rate_hz = 16000.0F;
  c.scale = BandScale::mel;
  c.f_lo_hz = 50.0F;
  c.f_hi_hz = 8000.0F;
  return c;
}

AnomalyConfig AnomalyConfig::vibration() noexcept {
  AnomalyConfig c;
  c.frame_size = 256;
  c.window_frames = 6;
  c.sample_rate_hz = 1600.0F;
  c.scale = BandScale::linear;
  c.f_lo_hz = 5.0F;
  c.f_hi_hz = 800.0F;
  return c;
}

const char* anomaly_state_name(AnomalyState s) noexcept {
  switch (s) {
    case AnomalyState::learning:
      return "LEARNING";
    case AnomalyState::calibrating:
      return "CALIBRATING";
    case AnomalyState::normal:
      return "NORMAL";
    case AnomalyState::anomaly:
      return "ANOMALY";
  }
  return "UNKNOWN";
}

// ---- FeatureExtractor ----

bool FeatureExtractor::init(const AnomalyConfig& cfg) noexcept {
  ok_ = false;
  if (cfg.window_frames == 0 || !fft_.init(cfg.frame_size) ||
      !bank_.build(cfg.scale, cfg.sample_rate_hz, cfg.frame_size, cfg.f_lo_hz, cfg.f_hi_hz)) {
    return false;
  }
  frame_size_ = cfg.frame_size;
  window_frames_ = cfg.window_frames;
  reset();
  ok_ = true;
  return true;
}

void FeatureExtractor::reset() noexcept {
  fill_ = 0;
  frames_in_window_ = 0;
  for (float& s : sum_) {
    s = 0.0F;
  }
}

bool FeatureExtractor::push_sample(float x) noexcept {
  if (!ok_) {
    return false;
  }
  frame_[fill_++] = x;
  if (fill_ < frame_size_) {
    return false;
  }
  fill_ = 0;
  // Periodic Hann window: 0.5 (1 - cos(2 pi i / N)), from the FFT's cosine table.
  const std::size_t n = frame_size_;
  for (std::size_t i = 0; i < n; ++i) {
    const float c = fft_.cos_table(i <= n / 2 ? i : n - i);
    frame_[i] *= 0.5F * (1.0F - c);
  }
  fft_.power_spectrum(frame_, power_);
  float energy[kBands];
  bank_.apply(power_, energy);
  for (std::size_t b = 0; b < kBands; ++b) {
    sum_[b] += std::log10(energy[b] + 1.0e-10F);
  }
  if (++frames_in_window_ < window_frames_) {
    return false;
  }
  const float inv = 1.0F / static_cast<float>(window_frames_);
  for (std::size_t b = 0; b < kBands; ++b) {
    features_[b] = sum_[b] * inv;
    sum_[b] = 0.0F;
  }
  frames_in_window_ = 0;
  return true;
}

// ---- AnomalyDetector ----

bool AnomalyDetector::init(const AnomalyConfig& cfg) noexcept {
  ok_ = false;
  cfg_ = cfg;
  if (cfg.learn_windows < 2 || cfg.raise_windows == 0 || cfg.clear_windows == 0 ||
      !(cfg.k >= 0.0F) || !(cfg.t_min > 0.0F) || !(cfg.clear_ratio > 0.0F) ||
      !(cfg.variance_floor > 0.0F) || !extractor_.init(cfg)) {
    return false;
  }
  ok_ = true;
  reset_learning();
  return true;
}

MaybeAnomaly AnomalyDetector::relearn() noexcept {
  MaybeAnomaly out;
  if (ok_ && state_ == AnomalyState::anomaly) {
    out = AnomalyTransition{AlarmKind::clear, last_score_, threshold_, kNoBand};
  }
  reset_learning();
  return out;
}

void AnomalyDetector::reset_learning() noexcept {
  state_ = AnomalyState::learning;
  windows_ = 0;
  learned_ = 0;
  calib_n_ = 0;
  calib_mean_ = 0.0F;
  calib_m2_ = 0.0F;
  threshold_ = 0.0F;
  last_score_ = 0.0F;
  raise_run_ = 0;
  clear_run_ = 0;
  calib_target_ = cfg_.calibration_windows != 0 ? cfg_.calibration_windows
                                                : (cfg_.learn_windows / 2 != 0 ? cfg_.learn_windows / 2 : 1);
  for (std::size_t b = 0; b < kBands; ++b) {
    mean_[b] = 0.0F;
    m2_[b] = 0.0F;
    inv_sigma_[b] = 0.0F;
  }
  extractor_.reset();
}

float AnomalyDetector::sigma(std::size_t band) const noexcept {
  if (state_ == AnomalyState::learning || inv_sigma_[band] <= 0.0F) {
    return 0.0F;
  }
  return 1.0F / inv_sigma_[band];
}

void AnomalyDetector::freeze_baseline() noexcept {
  const float n = static_cast<float>(learned_);
  for (std::size_t b = 0; b < kBands; ++b) {
    float var = m2_[b] / n;  // population variance
    if (!(var >= cfg_.variance_floor)) {
      var = cfg_.variance_floor;
    }
    inv_sigma_[b] = 1.0F / std::sqrt(var);
  }
}

float AnomalyDetector::score(const float* f, std::uint8_t* top_band) const noexcept {
  if (state_ == AnomalyState::learning) {
    if (top_band != nullptr) {
      *top_band = kNoBand;
    }
    return 0.0F;
  }
  float sum = 0.0F;
  float best = -1.0F;
  std::uint8_t best_band = kNoBand;
  for (std::size_t b = 0; b < kBands; ++b) {
    const float z = (f[b] - mean_[b]) * inv_sigma_[b];
    const float z2 = z * z;
    sum += z2;
    if (z2 > best) {
      best = z2;
      best_band = static_cast<std::uint8_t>(b);
    }
  }
  if (top_band != nullptr) {
    *top_band = best_band;
  }
  return std::sqrt(sum / static_cast<float>(kBands));
}

MaybeAnomaly AnomalyDetector::on_window(const float* f) noexcept {
  if (!ok_) {
    return std::nullopt;
  }
  for (std::size_t b = 0; b < kBands; ++b) {
    if (!std::isfinite(f[b])) {
      raise_run_ = 0;  // a corrupt window is dropped and breaks any run in progress
      clear_run_ = 0;
      return std::nullopt;
    }
  }
  ++windows_;
  switch (state_) {
    case AnomalyState::learning: {
      ++learned_;
      const float n = static_cast<float>(learned_);
      for (std::size_t b = 0; b < kBands; ++b) {  // Welford
        const float delta = f[b] - mean_[b];
        mean_[b] += delta / n;
        m2_[b] += delta * (f[b] - mean_[b]);
      }
      if (learned_ >= cfg_.learn_windows) {
        freeze_baseline();
        state_ = AnomalyState::calibrating;
      }
      return std::nullopt;
    }
    case AnomalyState::calibrating: {
      const float s = score(f);
      last_score_ = s;
      ++calib_n_;
      const float delta = s - calib_mean_;
      calib_mean_ += delta / static_cast<float>(calib_n_);
      calib_m2_ += delta * (s - calib_mean_);
      if (calib_n_ >= calib_target_) {
        const float sd = std::sqrt(calib_m2_ / static_cast<float>(calib_n_));
        const float t = calib_mean_ + cfg_.k * sd;
        threshold_ = t > cfg_.t_min ? t : cfg_.t_min;
        state_ = AnomalyState::normal;
      }
      return std::nullopt;
    }
    case AnomalyState::normal: {
      std::uint8_t band = kNoBand;
      const float s = score(f, &band);
      last_score_ = s;
      if (s > threshold_) {
        if (++raise_run_ >= cfg_.raise_windows) {
          raise_run_ = 0;
          clear_run_ = 0;
          state_ = AnomalyState::anomaly;
          return AnomalyTransition{AlarmKind::raise, s, threshold_, band};
        }
      } else {
        raise_run_ = 0;
      }
      return std::nullopt;
    }
    case AnomalyState::anomaly: {
      std::uint8_t band = kNoBand;
      const float s = score(f, &band);
      last_score_ = s;
      if (s < cfg_.clear_ratio * threshold_) {
        if (++clear_run_ >= cfg_.clear_windows) {
          clear_run_ = 0;
          raise_run_ = 0;
          state_ = AnomalyState::normal;
          return AnomalyTransition{AlarmKind::clear, s, threshold_, band};
        }
      } else {
        clear_run_ = 0;
      }
      return std::nullopt;
    }
  }
  return std::nullopt;
}

MaybeAnomaly AnomalyDetector::push_sample(float x) noexcept {
  if (!ok_ || !extractor_.push_sample(x)) {
    return std::nullopt;
  }
  return on_window(extractor_.features());
}

}  // namespace sentinela
