/* C API of the Sentinela core: valid C99 and C++, no C++ types, every function NULL-safe and
 * never throws. Memory: no heap. Devices live in a static pool of SENTINELA_MAX_DEVICES slots
 * (default 4, override at build time with -DSENTINELA_MAX_DEVICES=n for the library); create
 * returns NULL when every slot is taken. The pool is not thread-safe: create, destroy and use
 * of one device must come from one thread (or be serialised by the caller).
 *
 * Memory: a device with both anomaly detectors is about 43 KB (about 20 KB of state per
 * detector). A device must never live on a task stack; the pool is static. Firmware builds
 * should compile the library with -DSENTINELA_MAX_DEVICES=1 (one device, ~43 KB of .bss);
 * the default of 4 is meant for host tools and tests. */
#ifndef SENTINELA_C_API_H
#define SENTINELA_C_API_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum sentinela_status {
  SENTINELA_OK = 0,
  SENTINELA_ERR_NULL = 1,
  SENTINELA_ERR_INVALID = 2
} sentinela_status;

#define SENTINELA_NO_READING (-32768)
#define SENTINELA_DOOR_CLOSED 0
#define SENTINELA_DOOR_OPEN 1
#define SENTINELA_DOOR_NONE 0xFF
#define SENTINELA_POWER_MAINS 0
#define SENTINELA_POWER_BATTERY 1
#define SENTINELA_MAX_PROBES 4

const char* sentinela_version(void);                       /* "0.1.0" */
uint16_t sentinela_crc16(const uint8_t* data, size_t len); /* NULL with len 0 -> 0xFFFF */

/* Formats one complete frame as one log line (see format.hpp). Returns the length the full line
 * needs (without NUL) or 0 if `frame` is not exactly one valid frame. Writes at most cap-1
 * characters plus a NUL; 256 bytes always suffice. */
size_t sentinela_format_frame(const uint8_t* frame, size_t len, char* out, size_t cap);

/* Outbound frames: one call carries exactly one complete frame. Return nonzero when accepted. */
typedef int (*sentinela_write_fn)(void* ctx, const uint8_t* frame, size_t len);

typedef struct sentinela_temp_config {
  int16_t high_c100;       /* centi-degrees C, default 800 */
  int16_t low_c100;        /* used only when low_enabled */
  uint8_t low_enabled;     /* default 0 */
  int16_t hysteresis_c100; /* > 0, default 100 */
  uint32_t raise_delay_ms; /* default 15 min */
  uint32_t clear_delay_ms; /* default 1 min */
} sentinela_temp_config;

typedef struct sentinela_config {
  uint8_t probe_count; /* 1..4 */
  uint8_t has_door;
  sentinela_temp_config temp[SENTINELA_MAX_PROBES];
  uint32_t fault_delay_ms;         /* default 2 min */
  uint32_t door_max_open_ms;       /* default 5 min */
  uint32_t power_loss_delay_ms;    /* default 30 s */
  uint32_t telemetry_interval_ms;  /* default 60 s */
  uint32_t boot_id;                /* random per boot, never 0 */
  uint32_t config_version;
} sentinela_config;

typedef struct sentinela_readings {
  int16_t temp_c[SENTINELA_MAX_PROBES]; /* centi-degrees C or SENTINELA_NO_READING */
  uint8_t door;                         /* SENTINELA_DOOR_* */
  uint8_t power;                        /* SENTINELA_POWER_* */
  uint16_t battery_mv;
  uint32_t epoch_s; /* 0 = clock not synced */
} sentinela_readings;

typedef struct sentinela_stats {
  uint32_t frames_sent, hello_sent, telemetry_sent, event_sends, retransmissions, write_failures;
  uint32_t events_raised, acks_applied, unknown_acks, outbox_overflows, outbox_depth;
  uint32_t rx_frames, rx_ignored, rx_bad_length, rx_discarded_bytes, rx_bad_version,
      rx_oversized, rx_bad_crc;
  uint32_t configs_applied, configs_rejected, configs_stale;
  /* Of outbox_overflows: anomaly events evicted to make room / new anomaly events dropped
   * because the outbox was full of alarms. Alarm events are never displaced by anomaly events. */
  uint32_t outbox_anomaly_evictions, outbox_anomaly_drops;
} sentinela_stats;

void sentinela_config_defaults(sentinela_config* cfg);
void sentinela_readings_defaults(sentinela_readings* r); /* all probes NO_READING, door NONE */

typedef struct sentinela_device sentinela_device;

/* cfg NULL = defaults with boot_id 1. Returns NULL on NULL write, invalid config (probe_count,
 * boot_id 0, hysteresis <= 0, low >= high - 2*hysteresis, telemetry interval 0) or a full pool. */
sentinela_device* sentinela_device_create(const sentinela_config* cfg, sentinela_write_fn write,
                                          void* ctx);
void sentinela_device_destroy(sentinela_device* dev);

sentinela_status sentinela_device_on_connect(sentinela_device* dev, uint32_t now_ms);
sentinela_status sentinela_device_on_disconnect(sentinela_device* dev);
sentinela_status sentinela_device_on_readings(sentinela_device* dev, const sentinela_readings* r,
                                              uint32_t now_ms);
/* Anomaly detector input. channel 0 = sound (16 kHz mono, int16 full scale), channel 1 =
 * vibration (1.6 kHz accelerometer magnitude minus gravity, int16 full scale). Samples must be
 * contiguous; `now_ms` is the time of the last sample of the chunk. Detector transitions are
 * queued as ANOMALY_EVENT frames next to the alarms. channel > 1 -> SENTINELA_ERR_INVALID. */
sentinela_status sentinela_device_on_samples(sentinela_device* dev, uint8_t channel,
                                             const int16_t* samples, size_t count, uint32_t now_ms);
/* Same with float samples (full scale +-1.0). */
sentinela_status sentinela_device_on_samples_f32(sentinela_device* dev, uint8_t channel,
                                                 const float* samples, size_t count,
                                                 uint32_t now_ms);
/* Restarts the detector of `channel` from LEARNING. If it was in ANOMALY, an ANOMALY_EVENT clear
 * (score of the last window, current threshold) is queued first so the server can close the
 * alarm. A disabled detector queues nothing. channel > 1 -> SENTINELA_ERR_INVALID. There is no
 * remote command for this yet. */
sentinela_status sentinela_device_relearn_anomaly(sentinela_device* dev, uint8_t channel,
                                                  uint32_t now_ms);
sentinela_status sentinela_device_poll(sentinela_device* dev, uint32_t now_ms);
sentinela_status sentinela_device_on_bytes(sentinela_device* dev, const uint8_t* data, size_t len,
                                           uint32_t now_ms);
sentinela_status sentinela_device_get_stats(const sentinela_device* dev, sentinela_stats* out);
/* Version of the configuration in force (0 = the one given at create). NULL device -> 0.
 * Remote CONFIG frames fed to on_bytes are applied by the device itself. */
uint32_t sentinela_device_config_version(const sentinela_device* dev);

#ifdef __cplusplus
}
#endif

#endif /* SENTINELA_C_API_H */
