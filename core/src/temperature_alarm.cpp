#include "sentinela/temperature_alarm.hpp"

#include "sentinela/time.hpp"

namespace sentinela {

bool is_valid(const TemperatureConfig& cfg) noexcept {
  if (cfg.hysteresis <= 0 || cfg.raise_delay_ms == 0) {
    return false;
  }
  if (cfg.low_enabled) {
    const std::int32_t limit = static_cast<std::int32_t>(cfg.high) - 2 * static_cast<std::int32_t>(cfg.hysteresis);
    if (static_cast<std::int32_t>(cfg.low) >= limit) {
      return false;
    }
  }
  return true;
}

TemperatureAlarm::TemperatureAlarm(std::uint8_t channel, const TemperatureConfig& cfg) noexcept
    : channel_(channel), cfg_(is_valid(cfg) ? cfg : TemperatureConfig{}) {}

MaybeTransition TemperatureAlarm::make(AlarmCode code, AlarmKind kind,
                                       std::int16_t threshold) const noexcept {
  AlarmTransition t;
  t.code = code;
  t.channel = channel_;
  t.kind = kind;
  t.value = last_;
  t.threshold = threshold;
  return t;
}

MaybeTransition TemperatureAlarm::on_reading(std::int16_t t, std::uint32_t now_ms) noexcept {
  if (!is_valid_temperature(t)) {
    return std::nullopt;
  }
  last_ = t;
  const std::int32_t v = t;
  const std::int32_t high = cfg_.high;
  const std::int32_t low = cfg_.low;
  const std::int32_t hyst = cfg_.hysteresis;
  switch (state_) {
    case State::normal:
      if (v > high) {
        state_ = State::high_pending;
        deadline_ = now_ms + cfg_.raise_delay_ms;
      } else if (cfg_.low_enabled && v < low) {
        state_ = State::low_pending;
        deadline_ = now_ms + cfg_.raise_delay_ms;
      }
      break;
    case State::high_pending:
      if (v <= high) {
        state_ = State::normal;
      }
      break;
    case State::high_alarm:
      if (v <= high - hyst) {
        state_ = State::high_clearing;
        deadline_ = now_ms + cfg_.clear_delay_ms;
      }
      break;
    case State::high_clearing:
      if (v > high - hyst) {
        state_ = State::high_alarm;
      }
      break;
    case State::low_pending:
      if (v >= low) {
        state_ = State::normal;
      }
      break;
    case State::low_alarm:
      if (v >= low + hyst) {
        state_ = State::low_clearing;
        deadline_ = now_ms + cfg_.clear_delay_ms;
      }
      break;
    case State::low_clearing:
      if (v < low + hyst) {
        state_ = State::low_alarm;
      }
      break;
  }
  return check_timer(now_ms);
}

MaybeTransition TemperatureAlarm::poll(std::uint32_t now_ms) noexcept { return check_timer(now_ms); }

MaybeTransition TemperatureAlarm::check_timer(std::uint32_t now_ms) noexcept {
  switch (state_) {
    case State::high_pending:
      if (time_reached(now_ms, deadline_)) {
        state_ = State::high_alarm;
        return make(AlarmCode::temp_high, AlarmKind::raise, cfg_.high);
      }
      break;
    case State::high_clearing:
      if (time_reached(now_ms, deadline_)) {
        state_ = State::normal;
        return make(AlarmCode::temp_high, AlarmKind::clear, cfg_.high);
      }
      break;
    case State::low_pending:
      if (time_reached(now_ms, deadline_)) {
        state_ = State::low_alarm;
        return make(AlarmCode::temp_low, AlarmKind::raise, cfg_.low);
      }
      break;
    case State::low_clearing:
      if (time_reached(now_ms, deadline_)) {
        state_ = State::normal;
        return make(AlarmCode::temp_low, AlarmKind::clear, cfg_.low);
      }
      break;
    default:
      break;
  }
  return std::nullopt;
}

TemperatureAlarm::ConfigResult TemperatureAlarm::set_config(const TemperatureConfig& cfg) noexcept {
  ConfigResult result;
  if (!is_valid(cfg)) {
    return result;
  }
  result.accepted = true;
  switch (state_) {
    case State::high_alarm:
    case State::high_clearing:
      result.clear = make(AlarmCode::temp_high, AlarmKind::clear, cfg_.high);
      break;
    case State::low_alarm:
    case State::low_clearing:
      result.clear = make(AlarmCode::temp_low, AlarmKind::clear, cfg_.low);
      break;
    default:
      break;
  }
  cfg_ = cfg;
  state_ = State::normal;
  return result;
}

}  // namespace sentinela
