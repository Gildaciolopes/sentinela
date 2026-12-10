#include "runner.hpp"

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
}

void Runner::advance_to(std::uint32_t t_ms) {
  while (time_reached(t_ms, next_sample_ms_)) {
    std::uint32_t s = next_sample_ms_;
    now_ms_ = s;
    device_.poll(s);
    Readings r = scenario_.readings_at(s);
    r.epoch_s = epoch_start_s_ + s / kMsPerSecond;
    device_.on_readings(r, s);
    next_sample_ms_ += kSamplePeriodMs;
  }
  now_ms_ = t_ms;
  device_.poll(t_ms);
}

}  // namespace sentinela::sim
