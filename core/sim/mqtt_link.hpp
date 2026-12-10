#pragma once

// libmosquitto adapter: one Transport frame = one QoS 1 publish on sentinela/v1/d/{id}/up.
// libmosquitto runs its own network thread (mosquitto_loop_start); every callback below is
// invoked on that thread, so the owner serialises them with its own mutex.

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>

#include "sentinela/transport.hpp"

struct mosquitto;
struct mosquitto_message;

namespace sentinela::sim {

struct BrokerAddress {
  std::string host = "localhost";
  int port = 1883;
};

/// Accepts mqtt://host[:port], tcp://host[:port] or host[:port].
bool parse_broker_url(const std::string& url, BrokerAddress& out, std::string& error);

class MqttLink final : public Transport {
 public:
  struct Callbacks {
    std::function<void()> on_connected;     // (re)connected, `online` already published
    std::function<void()> on_disconnected;  // connection lost or closed
    std::function<void(const std::uint8_t*, std::size_t)> on_down;  // payload from .../down
  };

  MqttLink(std::string device_id, const BrokerAddress& broker, Callbacks callbacks);
  ~MqttLink();
  MqttLink(const MqttLink&) = delete;
  MqttLink& operator=(const MqttLink&) = delete;

  /// Starts the network thread and the (automatically retried) connection. False on setup error.
  bool start(std::string& error);
  /// Publishes retained `offline`, waits up to `timeout_ms` for in-flight publishes, disconnects
  /// and stops the network thread. Safe to call more than once.
  void shutdown(int timeout_ms);

  /// Transport: publish one frame (QoS 1). False when not connected or refused.
  bool write(const std::uint8_t* frame, std::size_t len) noexcept override;

  /// Username/password for CONNECT; call before start(). Empty username = anonymous.
  void set_credentials(std::string username, std::string password);

  bool connected() const { return connected_.load(); }
  /// True once the broker answered CONNACK with bad credentials or "not authorized".
  bool auth_failed() const { return auth_failed_.load(); }
  const std::string& up_topic() const { return up_topic_; }

 private:
  static void handle_connect(struct mosquitto*, void* self, int rc);
  static void handle_disconnect(struct mosquitto*, void* self, int rc);
  static void handle_publish(struct mosquitto*, void* self, int mid);
  static void handle_message(struct mosquitto*, void* self, const struct mosquitto_message* msg);

  std::string device_id_;
  BrokerAddress broker_;
  Callbacks cb_;
  std::string up_topic_;
  std::string down_topic_;
  std::string status_topic_;
  struct mosquitto* mosq_ = nullptr;
  std::atomic<bool> connected_{false};
  std::atomic<bool> stopped_{false};
  std::atomic<bool> auth_failed_{false};
  std::string username_;
  std::string password_;
  std::atomic<int> in_flight_{0};
  bool started_ = false;
};

}  // namespace sentinela::sim
