#pragma once

#include <cstddef>
#include <cstdint>

namespace sentinela {

/// Outbound byte sink injected by the platform. One write() call carries exactly one complete
/// frame (the MQTT adapter publishes one message per call). Returns false if the frame could not
/// be accepted; the device then retries on a later poll.
class Transport {
 public:
  virtual bool write(const std::uint8_t* frame, std::size_t len) noexcept = 0;

 protected:
  ~Transport() = default;
};

}  // namespace sentinela
