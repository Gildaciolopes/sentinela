#pragma once

#include <cstddef>
#include <cstdint>

namespace sentinela {

/// CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no xor-out.
/// `init` lets a caller continue a running CRC. crc16("123456789") == 0x29B1.
std::uint16_t crc16(const std::uint8_t* data, std::size_t len, std::uint16_t init = 0xFFFFU) noexcept;

}  // namespace sentinela
