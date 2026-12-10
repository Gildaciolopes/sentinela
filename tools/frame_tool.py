#!/usr/bin/env python3
"""Build and check Sentinela protocol frames (docs/protocol.md) so hex vectors are never
hand-computed. Independent of the C++ and TypeScript codecs, which are both tested against the
vectors it writes.

  frame_tool.py build 02 7 0C00            # TYPE(hex) SEQ(decimal) payload(hex) -> frame
  frame_tool.py check A5010200000000...    # decode and verify a frame
  frame_tool.py crc 313233343536373839     # -> 0x29B1 (check value)
  frame_tool.py vectors > core/tests/vectors/frames.txt
"""
import struct
import sys

SOF = 0xA5
VER = 0x01
NO_READING = -32768

HELLO, TELEMETRY, ALARM_EVENT, ACK = 0x01, 0x02, 0x03, 0x80
CONFIG_RESULT, CONFIG = 0x05, 0x81
ANOMALY_EVENT = 0x04


def crc16_ccitt_false(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def build(type_: int, seq: int, payload: bytes, ver: int = VER) -> bytes:
    body = bytes([ver, type_, seq & 0xFF]) + struct.pack("<H", len(payload)) + payload
    return bytes([SOF]) + body + struct.pack("<H", crc16_ccitt_false(body))


def hello(fw=(0, 1, 0), probe_count=1, boot_id=1, config_version=0) -> bytes:
    return struct.pack("<BBBBII", *fw, probe_count, boot_id, config_version)


def telemetry(counter, uptime_s, epoch_s, probe_count, door, power, active_alarms, battery_mv,
              temps) -> bytes:
    temps = list(temps) + [NO_READING] * (4 - len(temps))
    return struct.pack("<IIIBBBBH4h", counter, uptime_s, epoch_s, probe_count, door, power,
                       active_alarms, battery_mv, *temps)


def alarm(boot_id, event_id, epoch_s, uptime_s, code, channel, kind, value, threshold) -> bytes:
    return struct.pack("<IIIIBBBBhh", boot_id, event_id, epoch_s, uptime_s, code, channel, kind, 0,
                       value, threshold)


def anomaly(boot_id, event_id, epoch_s, uptime_s, channel, kind, score_x100, threshold_x100,
            top_band) -> bytes:
    return struct.pack("<IIIIBBHHBB", boot_id, event_id, epoch_s, uptime_s, channel, kind,
                       score_x100, threshold_x100, top_band, 0)


def ack(boot_id, event_id) -> bytes:
    return struct.pack("<II", boot_id, event_id)


def probe_block(high, low=None, hyst=100, raise_s=900, clear_s=60) -> bytes:
    flags = 1 if low is not None else 0
    return struct.pack("<BhhHHH", flags, high, low if low is not None else 0, hyst, raise_s, clear_s)


def config(version, probes, door_s=300, power_s=30, fault_s=120, telemetry_s=60) -> bytes:
    blocks = list(probes) + [probe_block(800)] * (4 - len(probes))
    return struct.pack("<I", version) + b"".join(blocks) + struct.pack(
        "<HHHH", door_s, power_s, fault_s, telemetry_s)


def config_result(version, result) -> bytes:
    return struct.pack("<IB3x", version, result)


def vectors():
    """Named vectors. Valid frames first, then frames every parser must reject."""
    boot = 0x1A2B3C4D
    yield "hello", build(HELLO, 0, hello((0, 1, 0), 2, boot, 0))
    yield "telemetry_normal", build(TELEMETRY, 1, telemetry(
        1, 60, 1765360800, 2, 0, 0, 0, 4100, [350, -1820]))
    yield "telemetry_no_door_no_battery_one_probe", build(TELEMETRY, 2, telemetry(
        2, 120, 0, 1, 0xFF, 0, 0, 0, [412]))
    yield "telemetry_alarms_active", build(TELEMETRY, 255, telemetry(
        4294967295, 4294967295, 1765364400, 4, 1, 1, 0b11000, 3650, [920, -32768, -5500, 12500]))
    yield "alarm_temp_high_raise", build(ALARM_EVENT, 3, alarm(
        boot, 1, 1765361700, 960, 1, 0, 1, 912, 800))
    yield "alarm_temp_high_clear", build(ALARM_EVENT, 4, alarm(
        boot, 2, 1765362600, 1860, 1, 0, 2, 690, 800))
    yield "alarm_temp_low_raise_probe3", build(ALARM_EVENT, 5, alarm(
        boot, 3, 0, 100, 2, 3, 1, -2510, -2200))
    yield "alarm_probe_fault_raise", build(ALARM_EVENT, 6, alarm(
        boot, 4, 0, 200, 3, 1, 1, 0, 0))
    yield "alarm_door_open_raise", build(ALARM_EVENT, 7, alarm(
        boot, 5, 1765361000, 300, 4, 0, 1, 5, 5))
    yield "alarm_power_loss_clear", build(ALARM_EVENT, 8, alarm(
        boot, 6, 1765365000, 4200, 5, 0, 2, 0, 0))
    yield "anomaly_sound_raise", build(ANOMALY_EVENT, 30, anomaly(
        boot, 7, 1765370000, 5400, 0, 1, 742, 400, 11))
    yield "anomaly_vibration_clear", build(ANOMALY_EVENT, 31, anomaly(
        boot, 8, 0, 9000, 1, 2, 180, 400, 255))
    yield "ack", build(ACK, 9, ack(boot, 5))
    yield "config_two_probes", build(CONFIG, 20, config(
        7, [probe_block(500, None, 100, 600, 60), probe_block(-1500, -2500, 200, 900, 120)],
        door_s=180, power_s=45, fault_s=90, telemetry_s=30))
    yield "config_result_applied", build(CONFIG_RESULT, 21, config_result(7, 0))
    yield "config_result_rejected", build(CONFIG_RESULT, 22, config_result(8, 1))
    yield "reject_bad_length_anomaly", build(ANOMALY_EVENT, 32, anomaly(
        boot, 9, 0, 1, 0, 1, 1, 1, 0)[:23])
    yield "reject_bad_length_config", build(CONFIG, 23, config(7, [probe_block(500)])[:55])
    yield "unknown_type_valid_crc", build(0x42, 10, b"\x01\x02")
    yield "empty_payload_unknown_type", build(0x7F, 11, b"")

    good = build(ACK, 12, ack(boot, 1))
    bad_crc = bytearray(good)
    bad_crc[-1] ^= 0xFF
    yield "reject_bad_crc", bytes(bad_crc)
    yield "reject_bad_version", build(ACK, 13, ack(boot, 1), ver=0x02)
    yield "reject_bad_length_ack", build(ACK, 14, ack(boot, 1) + b"\x00")
    yield "reject_bad_length_telemetry", build(TELEMETRY, 15, b"\x00" * 25)
    oversized = bytearray(build(0x42, 16, b""))
    oversized[4:6] = struct.pack("<H", 257)
    yield "reject_oversized_len", bytes(oversized[:6])


def parse_hex(args) -> bytes:
    return bytes.fromhex("".join(args).replace(":", "").replace(",", "").replace(" ", ""))


def check(frame: bytes) -> str:
    if len(frame) < 8 or frame[0] != SOF:
        return "INVALID: too short or no SOF"
    length = struct.unpack_from("<H", frame, 4)[0]
    if len(frame) != 8 + length:
        return f"INVALID: LEN={length} but {len(frame) - 8} payload bytes"
    want = crc16_ccitt_false(frame[1:6 + length])
    got = struct.unpack_from("<H", frame, 6 + length)[0]
    status = "OK" if want == got else f"BAD (expected 0x{want:04X})"
    return (f"VER=0x{frame[1]:02X} TYPE=0x{frame[2]:02X} SEQ={frame[3]} LEN={length} "
            f"payload={frame[6:6 + length].hex().upper()} crc={status}")


def main(argv) -> int:
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd, rest = argv[1], argv[2:]
    if cmd == "build":
        print(build(int(rest[0], 16), int(rest[1]), parse_hex(rest[2:])).hex().upper())
    elif cmd == "check":
        print(check(parse_hex(rest)))
    elif cmd == "crc":
        print(f"0x{crc16_ccitt_false(parse_hex(rest)):04X}")
    elif cmd == "vectors":
        print("# Generated by tools/frame_tool.py vectors. Do not edit by hand.")
        print("# name hex; names starting with reject_ must be rejected by the parser.")
        for name, frame in vectors():
            print(f"{name} {frame.hex().upper()}")
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
