#include "sentinela/door_alarm.hpp"

#include "sentinela/time.hpp"

namespace sentinela {

std::int16_t DoorAlarm::minutes_open(std::uint32_t now_ms) const noexcept {
  const std::uint32_t minutes = elapsed_ms(now_ms, opened_at_) / kMsPerMinute;
  return static_cast<std::int16_t>(minutes > 32767U ? 32767U : minutes);
}

MaybeTransition DoorAlarm::on_input(bool open, std::uint32_t now_ms) noexcept {
  if (open) {
    if (state_ == State::closed) {
      state_ = State::open;
      opened_at_ = now_ms;
      deadline_ = now_ms + cfg_.max_open_ms;
    }
    return check_timer(now_ms);
  }
  const State before = state_;
  const std::int16_t minutes = minutes_open(now_ms);
  state_ = State::closed;
  if (before == State::open_alarm) {
    AlarmTransition t;
    t.code = AlarmCode::door_open;
    t.kind = AlarmKind::clear;
    t.value = minutes;
    t.threshold = static_cast<std::int16_t>(cfg_.max_open_ms / kMsPerMinute);
    return t;
  }
  return std::nullopt;
}

MaybeTransition DoorAlarm::set_config(const DoorConfig& cfg, std::uint32_t now_ms) noexcept {
  MaybeTransition clear;
  if (state_ == State::open_alarm) {
    AlarmTransition t;
    t.code = AlarmCode::door_open;
    t.kind = AlarmKind::clear;
    t.value = minutes_open(now_ms);
    t.threshold = static_cast<std::int16_t>(cfg_.max_open_ms / kMsPerMinute);
    clear = t;
  }
  cfg_ = cfg;
  state_ = State::closed;
  return clear;
}

MaybeTransition DoorAlarm::poll(std::uint32_t now_ms) noexcept { return check_timer(now_ms); }

MaybeTransition DoorAlarm::check_timer(std::uint32_t now_ms) noexcept {
  if (state_ == State::open && time_reached(now_ms, deadline_)) {
    state_ = State::open_alarm;
    AlarmTransition t;
    t.code = AlarmCode::door_open;
    t.kind = AlarmKind::raise;
    t.value = minutes_open(now_ms);
    t.threshold = static_cast<std::int16_t>(cfg_.max_open_ms / kMsPerMinute);
    return t;
  }
  return std::nullopt;
}

}  // namespace sentinela
