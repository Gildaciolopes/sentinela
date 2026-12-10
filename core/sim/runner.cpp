#include "runner.hpp"

#include <algorithm>
#include <utility>

namespace sentinela::sim {

namespace {
DeviceConfig with_boot(const Scenario& s, std::uint32_t boot_id) {
  DeviceConfig cfg = s.config;
  cfg.boot_id = boot_id == 0 ? 1U : boot_id;
  return cfg;
}
}  // namespace

bool Runner::Out::write(const std::uint8_t* frame, std::size_t len) noexcept {
  return owner->sink_(owner->now_ms_, frame, len);
}

Runner::Runner(const Scenario& scenario, std::uint32_t boot_id, std::uint32_t epoch_start_s,
               Sink sink)
    : scenario_(scenario),
      epoch_start_s_(epoch_start_s),
      sink_(std::move(sink)),
      device_(with_boot(scenario_, boot_id), out_) {
  out_.owner = this;
  for (std::uint8_t ch = 0; ch < 2; ++ch) {
    if (!scenario_.has_signal(ch)) {
      continue;
    }
    SignalFeed& feed = feeds_[ch];
    feed.machine.emplace(ch, scenario_.signal_seed[ch]);
    for (const SignalStep& s : scenario_.signals) {
      if (s.channel == ch) {
        feed.steps.push_back(s);
      }
    }
    std::stable_sort(feed.steps.begin(), feed.steps.end(),
                     [](const SignalStep& a, const SignalStep& b) { return a.start_ms < b.start_ms; });
  }
}

namespace {

constexpr std::size_t kSignalChunk = 1024;

std::uint32_t rate_of(std::uint8_t channel) { return channel == 0 ? 16000U : 1600U; }

// First sample index at or after `ms` of simulated time.
std::uint64_t sample_at(std::uint8_t channel, std::uint32_t ms) {
  return (static_cast<std::uint64_t>(ms) * rate_of(channel) + 999U) / 1000U;
}

}  // namespace

void Runner::feed_channel(std::uint8_t channel, std::uint32_t t_ms) {
  SignalFeed& feed = feeds_[channel];
  if (!feed.machine.has_value()) {
    return;
  }
  const std::uint32_t rate = rate_of(channel);
  const std::uint64_t target = static_cast<std::uint64_t>(t_ms) * rate / 1000U;
  float buf[kSignalChunk];
  while (feed.done < target) {
    // The step in force at the first sample of this chunk, and the next step's first sample.
    const SignalStep* step = nullptr;
    std::uint64_t boundary = target;
    for (const SignalStep& s : feed.steps) {
      const std::uint64_t first = sample_at(channel, s.start_ms);
      if (first <= feed.done) {
        step = &s;
      } else {
        boundary = std::min(boundary, first);
        break;
      }
    }
    const std::uint64_t n = std::min<std::uint64_t>(boundary - feed.done, kSignalChunk);
    const std::uint32_t chunk_ms = static_cast<std::uint32_t>(feed.done * 1000U / rate);
    if (step != nullptr && step->mode != SignalMode::off) {
      synth::Fault fault = synth::Fault::none;
      switch (step->mode) {
        case SignalMode::bearing:
          fault = synth::Fault::bearing;
          break;
        case SignalMode::noise:
          fault = synth::Fault::noise;
          break;
        case SignalMode::imbalance:
          fault = synth::Fault::imbalance;
          break;
        default:
          break;
      }
      double level = step->level;
      if (step->ramp) {
        const double since = chunk_ms > step->start_ms ? static_cast<double>(chunk_ms - step->start_ms) : 0.0;
        const double frac = std::min(1.0, since / static_cast<double>(step->over_ms));
        level = step->level + (step->level_to - step->level) * frac;
      }
      for (std::uint64_t i = 0; i < n; ++i) {
        buf[i] = feed.machine->next(fault, level);
      }
      const std::uint32_t end_ms = static_cast<std::uint32_t>((feed.done + n) * 1000U / rate);
      now_ms_ = end_ms;
      device_.on_samples(channel, buf, static_cast<std::size_t>(n), end_ms);
    }
    feed.done += n;
  }
}

void Runner::feed_signals(std::uint32_t t_ms) {
  feed_channel(0, t_ms);
  feed_channel(1, t_ms);
}

void Runner::advance_to(std::uint32_t t_ms) {
  while (time_reached(t_ms, next_sample_ms_)) {
    std::uint32_t s = next_sample_ms_;
    feed_signals(s);
    now_ms_ = s;
    device_.poll(s);
    Readings r = scenario_.readings_at(s);
    r.epoch_s = epoch_start_s_ + s / kMsPerSecond;
    device_.on_readings(r, s);
    next_sample_ms_ += kSamplePeriodMs;
  }
  feed_signals(t_ms);
  now_ms_ = t_ms;
  device_.poll(t_ms);
}

}  // namespace sentinela::sim
