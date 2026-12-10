// sentinela-sim: the device role (core/) running on the host and publishing over MQTT, driven by
// a scenario file. Everything it reports is simulated.

#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <chrono>
#include <memory>
#include <mutex>
#include <random>
#include <string>
#include <thread>

#include "headless.hpp"
#include "mqtt_link.hpp"
#include "runner.hpp"
#include "scenario.hpp"
#include "sentinela/format.hpp"
#include "sentinela/version.hpp"

using namespace sentinela;
using namespace sentinela::sim;

namespace {

volatile std::sig_atomic_t g_stop = 0;

extern "C" void on_signal(int) { g_stop = 1; }

struct Options {
  std::string scenario;
  std::string broker = "mqtt://localhost:1883";
  double speed = 1.0;
  bool loop = false;
  bool headless = false;
  bool have_epoch = false;
  std::uint32_t epoch_start = 0;
  std::string device_id;
  std::string username;  // default: the device id
  std::string password;  // default: $SENTINELA_SIM_PASSWORD
  long anomaly_learn = 0;  // 0 = the scenario / default (600 windows)
};

void usage(std::FILE* out) {
  std::fputs(
      "usage: sentinela-sim --scenario FILE [--broker mqtt://host:port] [--speed N] [--loop]\n"
      "                     [--epoch-start N] [--device-id ID] [--username U] [--password P]\n"
      "                     [--headless] [--anomaly-learn L]\n"
      "  --scenario FILE    scenario to run (required)\n"
      "  --broker URL       MQTT broker (default mqtt://localhost:1883)\n"
      "  --speed N          simulated seconds per wall second (default 1)\n"
      "  --loop             restart the scenario (new boot id) when it ends\n"
      "  --epoch-start N    Unix seconds at scenario start (default: now)\n"
      "  --device-id ID     overrides the id in the scenario\n"
      "  --username U       MQTT user name (default: the device id)\n"
      "  --password P       MQTT password (default: $SENTINELA_SIM_PASSWORD; prefer the variable,\n"
      "                     a flag is visible in the process list)\n"
      "  --headless         no MQTT: run as fast as possible and print the frames\n"
      "  --anomaly-learn L  anomaly detector learning windows (default 600, about 10 min of\n"
      "                     simulated signal; calibration takes L / 2 more); overrides the\n"
      "                     scenario's 'anomaly learn=' line. Only scenarios with 'signal' lines\n"
      "                     feed the detectors\n",
      out);
}

bool parse_args(int argc, char** argv, Options& o, std::string& error) {
  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    auto value = [&](std::string& dst) {
      if (i + 1 >= argc) {
        error = a + " needs a value";
        return false;
      }
      dst = argv[++i];
      return true;
    };
    std::string v;
    if (a == "--scenario") {
      if (!value(o.scenario)) return false;
    } else if (a == "--broker") {
      if (!value(o.broker)) return false;
    } else if (a == "--device-id") {
      if (!value(o.device_id)) return false;
    } else if (a == "--username") {
      if (!value(o.username)) return false;
    } else if (a == "--password") {
      if (!value(o.password)) return false;
    } else if (a == "--speed") {
      if (!value(v)) return false;
      char* end = nullptr;
      o.speed = std::strtod(v.c_str(), &end);
      if (end == v.c_str() || *end != '\0' || !(o.speed > 0) || o.speed > 100000) {
        error = "--speed must be a number in (0, 100000]";
        return false;
      }
    } else if (a == "--epoch-start") {
      if (!value(v)) return false;
      char* end = nullptr;
      unsigned long long e = std::strtoull(v.c_str(), &end, 10);
      if (v.empty() || *end != '\0' || v[0] == '-' || e > 0xFFFFFFFFULL) {
        error = "--epoch-start must be Unix seconds (0..4294967295)";
        return false;
      }
      o.have_epoch = true;
      o.epoch_start = static_cast<std::uint32_t>(e);
    } else if (a == "--anomaly-learn") {
      if (!value(v)) return false;
      char* end = nullptr;
      o.anomaly_learn = std::strtol(v.c_str(), &end, 10);
      if (v.empty() || *end != '\0' || o.anomaly_learn < 2 || o.anomaly_learn > 100000) {
        error = "--anomaly-learn must be an integer in 2..100000";
        return false;
      }
    } else if (a == "--loop") {
      o.loop = true;
    } else if (a == "--headless") {
      o.headless = true;
    } else if (a == "--help" || a == "-h") {
      usage(stdout);
      std::exit(0);
    } else {
      error = "unknown argument '" + a + "'";
      return false;
    }
  }
  if (o.scenario.empty()) {
    error = "--scenario is required";
    return false;
  }
  if (!o.device_id.empty() && !valid_device_id(o.device_id)) {
    error = "--device-id must match [a-z0-9-]{3,32}";
    return false;
  }
  return true;
}

void print_frame(std::uint32_t t_ms, const char* dir, const std::uint8_t* frame, std::size_t len) {
  char line[kMaxFormattedLine];
  if (format_frame(frame, len, line, sizeof line) == 0) {
    std::snprintf(line, sizeof line, "INVALID frame len=%zu", len);
  }
  std::printf("t=%08.1fs %s %s\n", static_cast<double>(t_ms) / 1000.0, dir, line);
}

std::uint32_t random_boot_id() {
  std::random_device rd;
  std::uint32_t v = 0;
  while (v == 0) {
    v = rd();
  }
  return v;
}

std::uint32_t now_epoch_s() {
  return static_cast<std::uint32_t>(
      std::chrono::duration_cast<std::chrono::seconds>(
          std::chrono::system_clock::now().time_since_epoch())
          .count());
}

int run_headless_mode(const Scenario& scenario, const Options& o) {
  std::uint32_t epoch = o.have_epoch ? o.epoch_start : now_epoch_s();
  run_headless(scenario, random_boot_id(), epoch,
               [](std::uint32_t t_ms, bool to_server, const std::uint8_t* f, std::size_t n) {
                 print_frame(t_ms, to_server ? "TX" : "RX", f, n);
               });
  std::printf("t=%08.1fs END %s\n", static_cast<double>(scenario.end_ms) / 1000.0,
              scenario.device_id.c_str());
  return 0;
}

struct Shared {
  std::mutex mu;
  std::unique_ptr<Runner> runner;
  bool link_up = false;
  std::uint32_t last_t_ms = 0;  // simulated time of the last advance, monotonic
};

int run_mqtt_mode(const Scenario& scenario, const Options& o) {
  BrokerAddress broker;
  std::string error;
  if (!parse_broker_url(o.broker, broker, error)) {
    std::fprintf(stderr, "sentinela-sim: %s\n", error.c_str());
    return 2;
  }
  const std::uint32_t epoch = o.have_epoch ? o.epoch_start : now_epoch_s();

  Shared shared;
  MqttLink* link_ptr = nullptr;

  auto make_runner = [&]() {
    return std::make_unique<Runner>(
        scenario, random_boot_id(), epoch,
        [&](std::uint32_t t_ms, const std::uint8_t* frame, std::size_t len) {
          if (link_ptr == nullptr || !link_ptr->write(frame, len)) {
            return false;
          }
          print_frame(t_ms, "TX", frame, len);
          return true;
        });
  };

  MqttLink::Callbacks cb;
  cb.on_connected = [&]() {
    std::lock_guard<std::mutex> lock(shared.mu);
    shared.link_up = true;
    std::printf("t=%08.1fs LINK connected to %s:%d\n",
                static_cast<double>(shared.last_t_ms) / 1000.0, broker.host.c_str(), broker.port);
    if (shared.runner) {
      shared.runner->connect(shared.last_t_ms);
    }
  };
  cb.on_disconnected = [&]() {
    std::lock_guard<std::mutex> lock(shared.mu);
    shared.link_up = false;
    std::printf("t=%08.1fs LINK disconnected\n", static_cast<double>(shared.last_t_ms) / 1000.0);
    if (shared.runner) {
      shared.runner->disconnect();
    }
  };
  cb.on_down = [&](const std::uint8_t* data, std::size_t len) {
    std::lock_guard<std::mutex> lock(shared.mu);
    print_frame(shared.last_t_ms, "RX", data, len);
    if (shared.runner) {
      shared.runner->receive(data, len, shared.last_t_ms);
    }
  };

  MqttLink link(scenario.device_id, broker, cb);
  link_ptr = &link;
  {
    std::string password = o.password;
    if (password.empty()) {
      const char* from_env = std::getenv("SENTINELA_SIM_PASSWORD");
      if (from_env != nullptr) password = from_env;
    }
    link.set_credentials(o.username.empty() ? scenario.device_id : o.username, password);
  }
  shared.runner = make_runner();
  std::printf("sentinela-sim: SIMULATED device %s, scenario end at %.0f s, speed x%g, broker %s:%d\n",
              scenario.device_id.c_str(), static_cast<double>(scenario.end_ms) / 1000.0, o.speed,
              broker.host.c_str(), broker.port);
  if (!link.start(error)) {
    std::fprintf(stderr, "sentinela-sim: %s\n", error.c_str());
    return 1;
  }

  using Clock = std::chrono::steady_clock;
  Clock::time_point origin = Clock::now();
  while (g_stop == 0) {
    if (link.auth_failed()) {
      std::fprintf(stderr,
                   "sentinela-sim: the broker refused the credentials (not authorized) for user "
                   "'%s'; check --username/--password or SENTINELA_SIM_PASSWORD\n",
                   o.username.empty() ? scenario.device_id.c_str() : o.username.c_str());
      link.shutdown(0);
      return 1;
    }
    double wall_s = std::chrono::duration<double>(Clock::now() - origin).count();
    double sim_ms = wall_s * o.speed * 1000.0;
    std::uint32_t end_ms = scenario.end_ms;
    std::uint32_t t = sim_ms >= end_ms ? end_ms : static_cast<std::uint32_t>(sim_ms);
    bool done = false;
    {
      std::lock_guard<std::mutex> lock(shared.mu);
      shared.last_t_ms = t;
      shared.runner->advance_to(t);
      done = shared.runner->finished(t);
    }
    if (done) {
      if (!o.loop) {
        break;
      }
      std::lock_guard<std::mutex> lock(shared.mu);
      std::printf("t=%08.1fs LOOP restart with a new boot id\n", static_cast<double>(t) / 1000.0);
      shared.runner = make_runner();
      shared.last_t_ms = 0;
      if (shared.link_up) {
        shared.runner->connect(0);
      }
      origin = Clock::now();
      continue;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }

  // Let in-flight QoS 1 publishes complete (up to 2 s), announce `offline`, disconnect.
  link.shutdown(2000);
  {
    std::lock_guard<std::mutex> lock(shared.mu);
    shared.runner.reset();
  }
  std::printf("sentinela-sim: %s\n", g_stop != 0 ? "stopped by signal" : "scenario finished");
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  std::setvbuf(stdout, nullptr, _IOLBF, 0);
  Options o;
  std::string error;
  if (!parse_args(argc, argv, o, error)) {
    std::fprintf(stderr, "sentinela-sim: %s\n", error.c_str());
    usage(stderr);
    return 2;
  }
  Scenario scenario;
  if (!load_scenario(o.scenario, scenario, error)) {
    std::fprintf(stderr, "sentinela-sim: %s\n", error.c_str());
    return 1;
  }
  if (!o.device_id.empty()) {
    scenario.device_id = o.device_id;
  }
  if (o.anomaly_learn != 0) {
    for (AnomalyConfig& a : scenario.config.anomaly) {
      a.learn_windows = static_cast<std::uint32_t>(o.anomaly_learn);
      a.calibration_windows = 0;
    }
  }

  struct sigaction sa;
  sa.sa_handler = on_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGINT, &sa, nullptr);
  sigaction(SIGTERM, &sa, nullptr);

  return o.headless ? run_headless_mode(scenario, o) : run_mqtt_mode(scenario, o);
}
