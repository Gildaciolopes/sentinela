#include "sentinela/crc16.hpp"

namespace sentinela {

std::uint16_t crc16(const std::uint8_t* data, std::size_t len, std::uint16_t init) noexcept {
  std::uint32_t crc = init;
  for (std::size_t i = 0; i < len; ++i) {
    crc ^= static_cast<std::uint32_t>(data[i]) << 8U;
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x8000U) != 0U ? ((crc << 1U) ^ 0x1021U) : (crc << 1U);
      crc &= 0xFFFFU;
    }
  }
  return static_cast<std::uint16_t>(crc);
}

}  // namespace sentinela
