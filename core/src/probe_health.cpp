#include "sentinela/probe_health.hpp"

#include "sentinela/time.hpp"

namespace sentinela {

namespace {
AlarmTransition make(std::uint8_t channel, AlarmKind kind) noexcept {
  AlarmTransition t;
  t.code = AlarmCode::probe_fault;
  t.channel = channel;
  t.kind = kind;
  return t;
}
}  // namespace

MaybeTransition ProbeHealth::on_reading(bool valid, std::uint32_t now_ms) noexcept {
  if (!valid) {
    return poll(now_ms);
  }
  started_ = true;
  deadline_ = now_ms + cfg_.fault_delay_ms;
  if (state_ == State::fault) {
    state_ = State::ok;
    return make(channel_, AlarmKind::clear);
  }
  return std::nullopt;
}

void ProbeHealth::set_config(const ProbeHealthConfig& cfg, std::uint32_t now_ms) noexcept {
  cfg_ = cfg;
  if (started_) {
    deadline_ = now_ms + cfg_.fault_delay_ms;
  }
}

MaybeTransition ProbeHealth::poll(std::uint32_t now_ms) noexcept {
  if (!started_) {
    started_ = true;
    deadline_ = now_ms + cfg_.fault_delay_ms;
    return std::nullopt;
  }
  if (state_ == State::ok && time_reached(now_ms, deadline_)) {
    state_ = State::fault;
    return make(channel_, AlarmKind::raise);
  }
  return std::nullopt;
}

}  // namespace sentinela
