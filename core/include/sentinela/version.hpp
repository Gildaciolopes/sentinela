#pragma once

#include <cstdint>

namespace sentinela {

struct FirmwareVersion {
  std::uint8_t major;
  std::uint8_t minor;
  std::uint8_t patch;
};

inline constexpr FirmwareVersion kFirmwareVersion{0, 1, 0};

}  // namespace sentinela
