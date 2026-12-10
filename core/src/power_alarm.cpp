#include "sentinela/power_alarm.hpp"

#include "sentinela/time.hpp"

namespace sentinela {

namespace {
AlarmTransition make(AlarmKind kind) noexcept {
  AlarmTransition t;
  t.code = AlarmCode::power_loss;
  t.kind = kind;
  return t;
}
}  // namespace

MaybeTransition PowerAlarm::on_input(bool on_battery, std::uint32_t now_ms) noexcept {
  if (on_battery) {
    if (state_ == State::mains) {
      state_ = State::loss_pending;
      deadline_ = now_ms + cfg_.loss_delay_ms;
    }
    return check_timer(now_ms);
  }
  const State before = state_;
  state_ = State::mains;
  if (before == State::loss_alarm) {
    return make(AlarmKind::clear);
  }
  return std::nullopt;
}

MaybeTransition PowerAlarm::set_config(const PowerConfig& cfg) noexcept {
  MaybeTransition clear;
  if (state_ == State::loss_alarm) {
    clear = make(AlarmKind::clear);
  }
  cfg_ = cfg;
  state_ = State::mains;
  return clear;
}

MaybeTransition PowerAlarm::poll(std::uint32_t now_ms) noexcept { return check_timer(now_ms); }

MaybeTransition PowerAlarm::check_timer(std::uint32_t now_ms) noexcept {
  if (state_ == State::loss_pending && time_reached(now_ms, deadline_)) {
    state_ = State::loss_alarm;
    return make(AlarmKind::raise);
  }
  return std::nullopt;
}

}  // namespace sentinela
