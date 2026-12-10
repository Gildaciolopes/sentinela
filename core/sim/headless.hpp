#pragma once

// Offline run of a scenario against a loopback server that acknowledges every ALARM_EVENT. No
// MQTT and no wall clock: simulated time advances as fast as the CPU allows.

#include <cstddef>
#include <cstdint>
#include <functional>
#include <vector>

#include "scenario.hpp"

namespace sentinela::sim {

/// Called for every frame: `to_server` is true for device frames, false for the server's ACKs.
using FrameLog =
    std::function<void(std::uint32_t t_ms, bool to_server, const std::uint8_t* frame, std::size_t len)>;

/// A server frame (for example a CONFIG) delivered to the device at the first 1 s step at or
/// after `at_ms` of simulated time.
struct InboundFrame {
  std::uint32_t at_ms = 0;
  std::vector<std::uint8_t> frame;
};

/// Runs the scenario from t=0 to its `end`, stepping 1 s of simulated time. Each ACK is delivered
/// 100 ms after the event frame it answers.
void run_headless(const Scenario& scenario, std::uint32_t boot_id, std::uint32_t epoch_start_s,
                  const FrameLog& log, const std::vector<InboundFrame>& inbound = {});

}  // namespace sentinela::sim
