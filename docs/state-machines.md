# Alarm state machines

> Draft. Implemented in `core/` (portable C++17) and tested transition by transition with an
> injected clock. Alarms are decided on the device and never depend on the network or the AI.

All times are a 32-bit millisecond clock injected by the platform; comparisons are wrap-safe
(`int32_t(now - deadline) >= 0`). Temperatures are centi-degrees Celsius (`int16`). Each machine
is updated with a new reading (`on_reading`) and with the clock alone (`poll`), so a delay expires
even when readings stop changing. A transition that raises or clears an alarm emits one
`ALARM_EVENT` (see [protocol.md](protocol.md)); every other transition is silent.

## Temperature (one per probe)

Configuration per probe (defaults in brackets):

| Field | Meaning |
|---|---|
| `high` | high limit [+8.00 °C] |
| `low` | low limit [disabled]; when enabled must be below `high − 2 × hysteresis` |
| `hysteresis` | clearing margin [1.00 °C], > 0 |
| `raise_delay` | time beyond a limit before the alarm is raised [15 min] |
| `clear_delay` | time back inside the margin before the alarm clears [1 min] |

```
NORMAL ──t > high──▶ HIGH_PENDING ──held raise_delay──▶ HIGH_ALARM (raise TEMP_HIGH)
  ▲                      │ t ≤ high                          │ t ≤ high − hysteresis
  └──────────────────────┘                                   ▼
  ▲                                                     HIGH_CLEARING
  │                                   t > high − hysteresis │      │ held clear_delay
  │                                   (back to HIGH_ALARM) ◀┘      ▼
  └──────────────────────────────────────────────────── NORMAL (clear TEMP_HIGH)
```

`LOW_PENDING`, `LOW_ALARM` and `LOW_CLEARING` mirror the high side with `t < low` and
`t ≥ low + hysteresis`.

| State | Input | Next | Event |
|---|---|---|---|
| `NORMAL` | `t > high` | `HIGH_PENDING` (start timer) | — |
| `NORMAL` | `t < low` | `LOW_PENDING` (start timer) | — |
| `HIGH_PENDING` | `t ≤ high` | `NORMAL` | — |
| `HIGH_PENDING` | timer ≥ `raise_delay` | `HIGH_ALARM` | raise `TEMP_HIGH` (value = latest reading) |
| `HIGH_ALARM` | `t ≤ high − hysteresis` | `HIGH_CLEARING` (start timer) | — |
| `HIGH_CLEARING` | `t > high − hysteresis` | `HIGH_ALARM` | — |
| `HIGH_CLEARING` | timer ≥ `clear_delay` | `NORMAL` | clear `TEMP_HIGH` |
| `LOW_*` | mirror of `HIGH_*` | | `TEMP_LOW` |

- A reading only moves the machine through one transition; a timer is checked after the reading
  is applied.
- An invalid reading (`-32768`, or outside −55.00…+125.00 °C) is ignored by this machine: timers
  keep running on the last valid reading. Probe health is a separate machine.
- A configuration change resets the machine to `NORMAL`; if an alarm was raised, a clear event
  is emitted first. Remote configuration (`CONFIG`, see protocol.md) applies the same rule to the
  temperature, door and power machines of every changed setting: clear first, then reset. The probe
  health machine only takes the new fault delay (its state is kept; the timer restarts).

## Probe health (one per probe)

| State | Input | Next | Event |
|---|---|---|---|
| `OK` | no valid reading for `fault_delay` [2 min] | `FAULT` | raise `PROBE_FAULT` |
| `FAULT` | a valid reading | `OK` | clear `PROBE_FAULT` |

The timer restarts on every valid reading. At boot the timer starts at the first `poll`.

## Door

Configuration: `max_open` [5 min]. A device without a door sensor disables this machine.

| State | Input | Next | Event |
|---|---|---|---|
| `CLOSED` | open | `OPEN` (start timer) | — |
| `OPEN` | closed | `CLOSED` | — |
| `OPEN` | timer ≥ `max_open` | `OPEN_ALARM` | raise `DOOR_OPEN` (value = minutes open, threshold = `max_open` in minutes) |
| `OPEN_ALARM` | closed | `CLOSED` | clear `DOOR_OPEN` (value = minutes open) |

A changed `max_open` (remote configuration) resets the machine to `CLOSED`, clearing a raised
`DOOR_OPEN` first, like the temperature machine; an open door starts its timer again at the next
reading.

## Power

Configuration: `loss_delay` [30 s].

| State | Input | Next | Event |
|---|---|---|---|
| `MAINS` | on battery | `LOSS_PENDING` (start timer) | — |
| `LOSS_PENDING` | mains back | `MAINS` | — |
| `LOSS_PENDING` | timer ≥ `loss_delay` | `LOSS_ALARM` | raise `POWER_LOSS` |
| `LOSS_ALARM` | mains back | `MAINS` | clear `POWER_LOSS` |

A changed `loss_delay` (remote configuration) resets the machine to `MAINS`, clearing a raised
`POWER_LOSS` first; a battery input starts its timer again at the next reading.

Repeating the current input (open while open, battery while on battery) changes nothing.

## Server-side alarms

The device cannot report its own silence. The server raises a "device silent" alarm when no
telemetry arrives for a configurable time; it is specified with device ingestion.
