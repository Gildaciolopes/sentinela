#pragma once

// Drives a Device from a Scenario on an injected simulated clock. No MQTT here, so the same
// code runs headless (tests, CI logs) and behind the MQTT link.

#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <vector>

#include "scenario.hpp"
#include "sentinela/device.hpp"
#include "synth_signal.hpp"

namespace sentinela::sim {

/// Readings are sampled at this period of simulated time.
inline constexpr std::uint32_t kSamplePeriodMs = 5U * kMsPerSecond;

class Runner {
 public:
  /// Receives every frame the device writes; `t_ms` is the simulated time. Returns false to
  /// refuse the frame (the device retries later).
  using Sink = std::function<bool(std::uint32_t t_ms, const std::uint8_t* frame, std::size_t len)>;

  Runner(const Scenario& scenario, std::uint32_t boot_id, std::uint32_t epoch_start_s, Sink sink);
  Runner(const Runner&) = delete;
  Runner& operator=(const Runner&) = delete;

  void connect(std::uint32_t t_ms) { device_.on_connect(t_ms); }
  void disconnect() { device_.on_disconnect(); }
  /// Server bytes (ACK frames) for the device.
  void receive(const std::uint8_t* data, std::size_t len, std::uint32_t t_ms) {
    now_ms_ = t_ms;
    device_.on_bytes(data, len, t_ms);
  }
  /// Runs every sample tick up to and including `t_ms`, then polls the device at `t_ms`. Signal
  /// samples (sound 16 kHz, vibration 1.6 kHz) are generated up to each tick and fed to the
  /// anomaly detectors in chunks of up to 1024 samples; only channels with a `signal` step.
  /// `t_ms` must not go backwards.
  void advance_to(std::uint32_t t_ms);

  bool finished(std::uint32_t t_ms) const { return t_ms >= scenario_.end_ms; }
  const Scenario& scenario() const { return scenario_; }
  Device& device() { return device_; }

 private:
  struct Out final : Transport {
    Runner* owner = nullptr;
    bool write(const std::uint8_t* frame, std::size_t len) noexcept override;
  };

  /// Synthetic samples of one channel, generated on the simulated clock.
  struct SignalFeed {
    std::optional<synth::Machine> machine;
    std::vector<SignalStep> steps;  // this channel's steps, ordered by start (file order on ties)
    std::uint64_t done = 0;         // samples generated so far
  };
  void feed_signals(std::uint32_t t_ms);
  void feed_channel(std::uint8_t channel, std::uint32_t t_ms);

  Scenario scenario_;
  std::uint32_t epoch_start_s_;
  Sink sink_;
  Out out_;
  Device device_;
  std::uint32_t now_ms_ = 0;
  std::uint32_t next_sample_ms_ = 0;
  SignalFeed feeds_[2];
};

}  // namespace sentinela::sim
