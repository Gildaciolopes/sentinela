#include "scenario.hpp"

#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <sstream>

namespace sentinela::sim {
namespace {

std::vector<std::string> split(const std::string& line) {
  std::vector<std::string> out;
  std::istringstream in(line);
  std::string tok;
  while (in >> tok) {
    out.push_back(tok);
  }
  return out;
}

bool parse_double(const std::string& s, double& out) {
  if (s.empty()) {
    return false;
  }
  char* end = nullptr;
  errno = 0;
  double v = std::strtod(s.c_str(), &end);
  if (errno != 0 || end == s.c_str() || *end != '\0' || !std::isfinite(v)) {
    return false;
  }
  out = v;
  return true;
}

bool parse_int(const std::string& s, long& out) {
  if (s.empty()) {
    return false;
  }
  char* end = nullptr;
  errno = 0;
  long v = std::strtol(s.c_str(), &end, 10);
  if (errno != 0 || end == s.c_str() || *end != '\0') {
    return false;
  }
  out = v;
  return true;
}

constexpr double kMaxSeconds = 1.0e6;  // far below the 2^31 ms limit of the device clock

bool parse_seconds(const std::string& s, std::uint32_t& ms) {
  double v = 0;
  if (!parse_double(s, v) || v < 0 || v > kMaxSeconds) {
    return false;
  }
  ms = static_cast<std::uint32_t>(std::llround(v * 1000.0));
  return true;
}

bool parse_celsius(const std::string& s, std::int16_t& centi) {
  double v = 0;
  if (!parse_double(s, v) || v < kMinValidTemp / 100.0 || v > kMaxValidTemp / 100.0) {
    return false;
  }
  centi = static_cast<std::int16_t>(std::lround(v * 100.0));
  return true;
}

struct KeyValue {
  std::string key;
  std::string value;
};

KeyValue split_kv(const std::string& tok) {
  std::size_t eq = tok.find('=');
  if (eq == std::string::npos) {
    return {tok, std::string()};
  }
  return {tok.substr(0, eq), tok.substr(eq + 1)};
}

class Parser {
 public:
  explicit Parser(Scenario& s) : s_(s) {}

  bool run(const std::string& text, std::string& error) {
    std::istringstream in(text);
    std::string line;
    int n = 0;
    while (std::getline(in, line)) {
      ++n;
      std::size_t hash = line.find('#');
      if (hash != std::string::npos) {
        line.erase(hash);
      }
      std::vector<std::string> tok = split(line);
      if (tok.empty()) {
        continue;
      }
      std::string msg;
      if (!directive(tok, msg)) {
        error = "line " + std::to_string(n) + ": " + msg;
        return false;
      }
    }
    if (!have_device_) {
      error = "no 'device' line";
      return false;
    }
    if (!have_end_) {
      error = "no 'end' line";
      return false;
    }
    return true;
  }

 private:
  bool directive(const std::vector<std::string>& t, std::string& msg) {
    const std::string& kw = t[0];
    if (kw == "device") {
      return device(t, msg);
    }
    if (!have_device_) {
      msg = "'" + kw + "' before the 'device' line";
      return false;
    }
    if (kw == "temp") {
      return temp(t, msg);
    }
    if (kw == "door") {
      return single_seconds(t, "max_open", s_.config.door.max_open_ms, msg);
    }
    if (kw == "power") {
      return single_seconds(t, "delay", s_.config.power.loss_delay_ms, msg);
    }
    if (kw == "fault") {
      return single_seconds(t, "delay", s_.config.fault_delay_ms, msg);
    }
    if (kw == "anomaly") {
      return anomaly(t, msg);
    }
    if (kw == "at") {
      return at(t, msg);
    }
    if (kw == "ramp") {
      return ramp(t, msg);
    }
    if (kw == "end") {
      return end(t, msg);
    }
    msg = "unknown directive '" + kw + "'";
    return false;
  }

  bool device(const std::vector<std::string>& t, std::string& msg) {
    if (have_device_) {
      msg = "duplicate 'device' line";
      return false;
    }
    bool have_id = false;
    long probes = 1;
    std::uint32_t telemetry_ms = 60U * kMsPerSecond;
    for (std::size_t i = 1; i < t.size(); ++i) {
      KeyValue kv = split_kv(t[i]);
      if (kv.key == "id") {
        if (!valid_device_id(kv.value)) {
          msg = "device id must match [a-z0-9-]{3,32}";
          return false;
        }
        s_.device_id = kv.value;
        have_id = true;
      } else if (kv.key == "probes") {
        if (!parse_int(kv.value, probes) || probes < 1 || probes > static_cast<long>(kMaxProbes)) {
          msg = "probes must be 1..4";
          return false;
        }
      } else if (kv.key == "door") {
        if (kv.value != "yes" && kv.value != "no") {
          msg = "door must be yes or no";
          return false;
        }
        s_.config.has_door = kv.value == "yes";
      } else if (kv.key == "telemetry") {
        if (!parse_seconds(kv.value, telemetry_ms) || telemetry_ms == 0) {
          msg = "telemetry must be a positive number of seconds";
          return false;
        }
      } else {
        msg = "unknown device key '" + kv.key + "'";
        return false;
      }
    }
    if (!have_id) {
      msg = "device needs id=...";
      return false;
    }
    s_.config.probe_count = static_cast<std::uint8_t>(probes);
    s_.config.telemetry_interval_ms = telemetry_ms;
    have_device_ = true;
    return true;
  }

  bool temp(const std::vector<std::string>& t, std::string& msg) {
    if (t.size() < 2) {
      msg = "temp needs a probe index";
      return false;
    }
    std::uint8_t probe = 0;
    if (!probe_index(t[1], probe, msg)) {
      return false;
    }
    TemperatureConfig cfg = s_.config.temp[probe];
    for (std::size_t i = 2; i < t.size(); ++i) {
      KeyValue kv = split_kv(t[i]);
      if (kv.key == "high") {
        if (!parse_celsius(kv.value, cfg.high)) {
          msg = "bad high limit '" + kv.value + "'";
          return false;
        }
      } else if (kv.key == "low") {
        if (kv.value == "off") {
          cfg.low_enabled = false;
        } else if (parse_celsius(kv.value, cfg.low)) {
          cfg.low_enabled = true;
        } else {
          msg = "bad low limit '" + kv.value + "' (use off or a temperature)";
          return false;
        }
      } else if (kv.key == "hyst") {
        double v = 0;
        if (!parse_double(kv.value, v) || v <= 0 || v > 100) {
          msg = "bad hysteresis '" + kv.value + "'";
          return false;
        }
        cfg.hysteresis = static_cast<std::int16_t>(std::llround(v * 100.0));
      } else if (kv.key == "raise") {
        if (!parse_seconds(kv.value, cfg.raise_delay_ms)) {
          msg = "bad raise delay '" + kv.value + "'";
          return false;
        }
      } else if (kv.key == "clear") {
        if (!parse_seconds(kv.value, cfg.clear_delay_ms)) {
          msg = "bad clear delay '" + kv.value + "'";
          return false;
        }
      } else {
        msg = "unknown temp key '" + kv.key + "'";
        return false;
      }
    }
    if (!is_valid(cfg)) {
      msg = "invalid temperature config (hyst must be > 0 and low < high - 2*hyst)";
      return false;
    }
    s_.config.temp[probe] = cfg;
    return true;
  }

  bool single_seconds(const std::vector<std::string>& t, const char* key, std::uint32_t& out,
                      std::string& msg) {
    std::uint32_t v = 0;
    if (t.size() != 2) {
      msg = "expected: " + t[0] + " " + key + "=SECONDS";
      return false;
    }
    KeyValue kv = split_kv(t[1]);
    if (kv.key != key || !parse_seconds(kv.value, v) || v == 0) {
      msg = "expected: " + t[0] + " " + key + "=SECONDS (positive)";
      return false;
    }
    out = v;
    return true;
  }

  bool probe_index(const std::string& tok, std::uint8_t& probe, std::string& msg) {
    long v = 0;
    if (!parse_int(tok, v) || v < 0 || v >= s_.config.probe_count) {
      msg = "probe index '" + tok + "' out of range (device has " +
            std::to_string(s_.config.probe_count) + " probes)";
      return false;
    }
    probe = static_cast<std::uint8_t>(v);
    return true;
  }

  bool anomaly(const std::vector<std::string>& t, std::string& msg) {
    if (t.size() < 2) {
      msg = "expected: anomaly learn=WINDOWS [calibration=WINDOWS]";
      return false;
    }
    long learn = 0;
    long calibration = 0;
    bool have_learn = false;
    for (std::size_t i = 1; i < t.size(); ++i) {
      KeyValue kv = split_kv(t[i]);
      if (kv.key == "learn") {
        if (!parse_int(kv.value, learn) || learn < 2 || learn > 100000) {
          msg = "anomaly learn must be 2..100000 windows";
          return false;
        }
        have_learn = true;
      } else if (kv.key == "calibration") {
        if (!parse_int(kv.value, calibration) || calibration < 1 || calibration > 100000) {
          msg = "anomaly calibration must be 1..100000 windows";
          return false;
        }
      } else {
        msg = "unknown anomaly key '" + kv.key + "'";
        return false;
      }
    }
    if (!have_learn) {
      msg = "anomaly needs learn=WINDOWS";
      return false;
    }
    for (AnomalyConfig& a : s_.config.anomaly) {
      a.learn_windows = static_cast<std::uint32_t>(learn);
      a.calibration_windows = static_cast<std::uint32_t>(calibration);
    }
    return true;
  }

  bool signal(const std::vector<std::string>& t, std::uint32_t start, std::string& msg) {
    if (t.size() < 5 || (t[3] != "sound" && t[3] != "vibration")) {
      msg = "expected: at T signal sound|vibration MODE [level=X] [to=Y over=SECONDS] [seed=N]";
      return false;
    }
    SignalStep step;
    step.start_ms = start;
    step.channel = t[3] == "sound" ? 0 : 1;
    const std::string& mode = t[4];
    if (mode == "off") {
      step.mode = SignalMode::off;
    } else if (mode == "normal") {
      step.mode = SignalMode::normal;
    } else if (step.channel == 0 && mode == "bearing") {
      step.mode = SignalMode::bearing;
    } else if (step.channel == 0 && mode == "noise") {
      step.mode = SignalMode::noise;
    } else if (step.channel == 1 && mode == "imbalance") {
      step.mode = SignalMode::imbalance;
    } else {
      msg = step.channel == 0 ? "sound mode must be normal, bearing, noise or off"
                              : "vibration mode must be normal, imbalance or off";
      return false;
    }
    bool have_to = false;
    for (std::size_t i = 5; i < t.size(); ++i) {
      KeyValue kv = split_kv(t[i]);
      double v = 0;
      if (kv.key == "level") {
        if (!parse_double(kv.value, v) || v <= 0 || v > 1000) {
          msg = "bad level '" + kv.value + "'";
          return false;
        }
        step.level = v;
      } else if (kv.key == "to") {
        if (!parse_double(kv.value, v) || v <= 0 || v > 1000) {
          msg = "bad 'to' level '" + kv.value + "'";
          return false;
        }
        step.level_to = v;
        have_to = true;
      } else if (kv.key == "over") {
        if (!parse_seconds(kv.value, step.over_ms) || step.over_ms == 0) {
          msg = "bad 'over' time '" + kv.value + "'";
          return false;
        }
      } else if (kv.key == "seed") {
        long seed = 0;
        if (!parse_int(kv.value, seed) || seed < 1 || seed > 2147483647L) {
          msg = "seed must be 1..2147483647";
          return false;
        }
        s_.signal_seed[step.channel] = static_cast<std::uint32_t>(seed);
      } else {
        msg = "unknown signal key '" + kv.key + "'";
        return false;
      }
    }
    step.ramp = have_to || step.over_ms != 0;
    if (step.ramp && (!have_to || step.over_ms == 0 || step.level == 0.0 ||
                      step.mode == SignalMode::off || step.mode == SignalMode::normal)) {
      msg = "a ramp needs a fault mode, level=, to= and over=";
      return false;
    }
    s_.signals.push_back(step);
    return true;
  }

  bool at(const std::vector<std::string>& t, std::string& msg) {
    if (t.size() < 4) {
      msg = "expected: at T temp N X|none, at T door open|closed, at T power mains|battery, at T signal ...";
      return false;
    }
    std::uint32_t start = 0;
    if (!parse_seconds(t[1], start)) {
      msg = "bad time '" + t[1] + "'";
      return false;
    }
    if (t[2] == "signal") {
      return signal(t, start, msg);
    }
    if (t[2] == "temp") {
      if (t.size() != 5) {
        msg = "expected: at T temp N X|none";
        return false;
      }
      TempStep step;
      step.start_ms = start;
      if (!probe_index(t[3], step.probe, msg)) {
        return false;
      }
      if (t[4] == "none") {
        step.a = kNoReading;
      } else if (!parse_celsius(t[4], step.a)) {
        msg = "bad temperature '" + t[4] + "' (use -55..125 or none)";
        return false;
      }
      s_.temps.push_back(step);
      return true;
    }
    if (t[2] == "door") {
      if (t.size() != 4 || (t[3] != "open" && t[3] != "closed")) {
        msg = "expected: at T door open|closed";
        return false;
      }
      if (!s_.config.has_door) {
        msg = "device has door=no";
        return false;
      }
      s_.doors.push_back({start, t[3] == "open"});
      return true;
    }
    if (t[2] == "power") {
      if (t.size() != 4 || (t[3] != "mains" && t[3] != "battery")) {
        msg = "expected: at T power mains|battery";
        return false;
      }
      s_.powers.push_back({start, t[3] == "battery"});
      return true;
    }
    msg = "unknown input '" + t[2] + "' (temp, door, power or signal)";
    return false;
  }

  bool ramp(const std::vector<std::string>& t, std::string& msg) {
    if (t.size() != 7 || t[3] != "temp") {
      msg = "expected: ramp T0 T1 temp N A B";
      return false;
    }
    TempStep step;
    step.ramp = true;
    if (!parse_seconds(t[1], step.start_ms) || !parse_seconds(t[2], step.end_ms)) {
      msg = "bad ramp time";
      return false;
    }
    if (step.end_ms <= step.start_ms) {
      msg = "ramp end must be after its start";
      return false;
    }
    if (!probe_index(t[4], step.probe, msg)) {
      return false;
    }
    if (!parse_celsius(t[5], step.a) || !parse_celsius(t[6], step.b)) {
      msg = "bad ramp temperature (-55..125)";
      return false;
    }
    s_.temps.push_back(step);
    return true;
  }

  bool end(const std::vector<std::string>& t, std::string& msg) {
    if (have_end_) {
      msg = "duplicate 'end' line";
      return false;
    }
    if (t.size() != 2 || !parse_seconds(t[1], s_.end_ms) || s_.end_ms == 0) {
      msg = "expected: end T (positive seconds)";
      return false;
    }
    have_end_ = true;
    return true;
  }

  Scenario& s_;
  bool have_device_ = false;
  bool have_end_ = false;
};

// Latest step that started at or before t_ms; later lines win ties on the start time.
template <typename Step, typename Match>
const Step* latest(const std::vector<Step>& steps, std::uint32_t t_ms, Match match) {
  const Step* best = nullptr;
  for (const Step& s : steps) {
    if (match(s) && s.start_ms <= t_ms && (best == nullptr || s.start_ms >= best->start_ms)) {
      best = &s;
    }
  }
  return best;
}

std::int16_t temp_value(const TempStep& s, std::uint32_t t_ms) {
  if (!s.ramp) {
    return s.a;
  }
  if (t_ms >= s.end_ms) {
    return s.b;
  }
  double f = static_cast<double>(t_ms - s.start_ms) / static_cast<double>(s.end_ms - s.start_ms);
  return static_cast<std::int16_t>(std::lround(s.a + (s.b - s.a) * f));
}

}  // namespace

bool valid_device_id(const std::string& id) {
  if (id.size() < 3 || id.size() > 32) {
    return false;
  }
  for (char c : id) {
    bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
    if (!ok) {
      return false;
    }
  }
  return true;
}

bool parse_scenario(const std::string& text, Scenario& out, std::string& error) {
  out = Scenario();
  Parser p(out);
  return p.run(text, error);
}

bool load_scenario(const std::string& path, Scenario& out, std::string& error) {
  std::ifstream f(path);
  if (!f) {
    error = path + ": cannot open file";
    return false;
  }
  std::stringstream buf;
  buf << f.rdbuf();
  std::string err;
  if (!parse_scenario(buf.str(), out, err)) {
    error = path + ": " + err;
    return false;
  }
  return true;
}

bool Scenario::has_signal(std::uint8_t channel) const {
  for (const SignalStep& s : signals) {
    if (s.channel == channel) {
      return true;
    }
  }
  return false;
}

Readings Scenario::readings_at(std::uint32_t t_ms) const {
  Readings r;
  for (std::uint8_t p = 0; p < config.probe_count; ++p) {
    const TempStep* best =
        latest(temps, t_ms, [p](const TempStep& s) { return s.probe == p; });
    r.temp_c[p] = best != nullptr ? temp_value(*best, t_ms) : kNoReading;
  }
  r.door = kDoorNone;
  if (config.has_door) {
    const DoorStep* d = latest(doors, t_ms, [](const DoorStep&) { return true; });
    r.door = (d != nullptr && d->open) ? kDoorOpen : kDoorClosed;
  }
  const PowerStep* pw = latest(powers, t_ms, [](const PowerStep&) { return true; });
  bool battery = pw != nullptr && pw->battery;
  r.power = battery ? kPowerBattery : kPowerMains;
  r.battery_mv = battery ? 3700 : 0;
  return r;
}

}  // namespace sentinela::sim
