#include "mqtt_link.hpp"

#include <mosquitto.h>

#include <chrono>
#include <cstdlib>
#include <thread>

namespace sentinela::sim {

bool parse_broker_url(const std::string& url, BrokerAddress& out, std::string& error) {
  std::string rest = url;
  for (const char* scheme : {"mqtt://", "tcp://"}) {
    std::string s(scheme);
    if (rest.compare(0, s.size(), s) == 0) {
      rest.erase(0, s.size());
      break;
    }
  }
  if (rest.find("://") != std::string::npos) {
    error = "unsupported broker URL scheme in '" + url + "' (use mqtt://host:port)";
    return false;
  }
  while (!rest.empty() && rest.back() == '/') {
    rest.pop_back();
  }
  BrokerAddress addr;
  std::size_t colon = rest.rfind(':');
  if (colon != std::string::npos) {
    char* end = nullptr;
    long port = std::strtol(rest.c_str() + colon + 1, &end, 10);
    if (end == rest.c_str() + colon + 1 || *end != '\0' || port < 1 || port > 65535) {
      error = "bad port in broker URL '" + url + "'";
      return false;
    }
    addr.port = static_cast<int>(port);
    rest.erase(colon);
  }
  if (rest.empty()) {
    error = "empty host in broker URL '" + url + "'";
    return false;
  }
  addr.host = rest;
  out = addr;
  return true;
}

MqttLink::MqttLink(std::string device_id, const BrokerAddress& broker, Callbacks callbacks)
    : device_id_(std::move(device_id)), broker_(broker), cb_(std::move(callbacks)) {
  std::string base = "sentinela/v1/d/" + device_id_;
  up_topic_ = base + "/up";
  down_topic_ = base + "/down";
  status_topic_ = base + "/status";
}

MqttLink::~MqttLink() { shutdown(0); }

void MqttLink::set_credentials(std::string username, std::string password) {
  username_ = std::move(username);
  password_ = std::move(password);
}

bool MqttLink::start(std::string& error) {
  mosquitto_lib_init();
  mosq_ = mosquitto_new(("sentinela-sim-" + device_id_).c_str(), true, this);
  if (mosq_ == nullptr) {
    error = "mosquitto_new failed";
    return false;
  }
  static const char kOffline[] = "offline";
  if (mosquitto_will_set(mosq_, status_topic_.c_str(), static_cast<int>(sizeof kOffline - 1),
                         kOffline, 1, true) != MOSQ_ERR_SUCCESS) {
    error = "mosquitto_will_set failed";
    return false;
  }
  if (!username_.empty()) {
    if (mosquitto_username_pw_set(mosq_, username_.c_str(),
                                  password_.empty() ? nullptr : password_.c_str()) !=
        MOSQ_ERR_SUCCESS) {
      error = "mosquitto_username_pw_set failed";
      return false;
    }
  }
  mosquitto_reconnect_delay_set(mosq_, 1, 10, false);
  mosquitto_connect_callback_set(mosq_, &MqttLink::handle_connect);
  mosquitto_disconnect_callback_set(mosq_, &MqttLink::handle_disconnect);
  mosquitto_publish_callback_set(mosq_, &MqttLink::handle_publish);
  mosquitto_message_callback_set(mosq_, &MqttLink::handle_message);
  int rc = mosquitto_connect_async(mosq_, broker_.host.c_str(), broker_.port, 30);
  if (rc != MOSQ_ERR_SUCCESS) {
    error = std::string("mosquitto_connect_async: ") + mosquitto_strerror(rc);
    return false;
  }
  rc = mosquitto_loop_start(mosq_);
  if (rc != MOSQ_ERR_SUCCESS) {
    error = std::string("mosquitto_loop_start: ") + mosquitto_strerror(rc);
    return false;
  }
  started_ = true;
  return true;
}

void MqttLink::shutdown(int timeout_ms) {
  if (mosq_ == nullptr || stopped_.exchange(true)) {
    return;
  }
  if (started_) {
    if (connected_.load()) {
      static const char kOffline[] = "offline";
      mosquitto_publish(mosq_, nullptr, status_topic_.c_str(), static_cast<int>(sizeof kOffline - 1),
                        kOffline, 1, true);
      in_flight_.fetch_add(1);
    }
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (in_flight_.load() > 0 && connected_.load() &&
           std::chrono::steady_clock::now() < deadline) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    mosquitto_disconnect(mosq_);
    mosquitto_loop_stop(mosq_, false);
  }
  mosquitto_destroy(mosq_);
  mosq_ = nullptr;
  mosquitto_lib_cleanup();
}

bool MqttLink::write(const std::uint8_t* frame, std::size_t len) noexcept {
  if (mosq_ == nullptr || !connected_.load() || stopped_.load()) {
    return false;
  }
  int rc = mosquitto_publish(mosq_, nullptr, up_topic_.c_str(), static_cast<int>(len), frame, 1,
                             false);
  if (rc != MOSQ_ERR_SUCCESS) {
    return false;
  }
  in_flight_.fetch_add(1);
  return true;
}

void MqttLink::handle_connect(struct mosquitto* m, void* self, int rc) {
  auto* link = static_cast<MqttLink*>(self);
  if (rc != 0) {
    // CONNACK 4 = bad user name or password, 5 = not authorized: retrying will not help.
    if (rc == 4 || rc == 5) {
      link->auth_failed_.store(true);
    }
    return;  // refused; libmosquitto retries otherwise
  }
  link->connected_.store(true);
  mosquitto_subscribe(m, nullptr, link->down_topic_.c_str(), 1);
  static const char kOnline[] = "online";
  mosquitto_publish(m, nullptr, link->status_topic_.c_str(), static_cast<int>(sizeof kOnline - 1),
                    kOnline, 1, true);
  link->in_flight_.fetch_add(1);
  if (link->cb_.on_connected) {
    link->cb_.on_connected();
  }
}

void MqttLink::handle_disconnect(struct mosquitto*, void* self, int) {
  auto* link = static_cast<MqttLink*>(self);
  link->connected_.store(false);
  link->in_flight_.store(0);
  if (link->cb_.on_disconnected) {
    link->cb_.on_disconnected();
  }
}

void MqttLink::handle_publish(struct mosquitto*, void* self, int) {
  auto* link = static_cast<MqttLink*>(self);
  int v = link->in_flight_.load();
  while (v > 0 && !link->in_flight_.compare_exchange_weak(v, v - 1)) {
  }
}

void MqttLink::handle_message(struct mosquitto*, void* self, const struct mosquitto_message* msg) {
  auto* link = static_cast<MqttLink*>(self);
  if (msg == nullptr || msg->payload == nullptr || msg->payloadlen <= 0) {
    return;
  }
  if (link->cb_.on_down) {
    link->cb_.on_down(static_cast<const std::uint8_t*>(msg->payload),
                      static_cast<std::size_t>(msg->payloadlen));
  }
}

}  // namespace sentinela::sim
