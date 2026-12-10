/* The C API used from plain C99: no C++ headers, no C++ types. Exits non-zero on failure. */
#include <stdio.h>
#include <string.h>

#include "sentinela/c_api.h"

static int failures = 0;

#define CHECK(cond)                                                   \
  do {                                                                \
    if (!(cond)) {                                                    \
      fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                     \
    }                                                                 \
  } while (0)

struct sink {
  uint8_t frames[8][300];
  size_t lens[8];
  int count;
};

static int write_cb(void* ctx, const uint8_t* frame, size_t len) {
  struct sink* s = (struct sink*)ctx;
  if (s->count < 8 && len <= sizeof s->frames[0]) {
    memcpy(s->frames[s->count], frame, len);
    s->lens[s->count] = len;
    s->count++;
  }
  return 1;
}

int main(void) {
  struct sink sink;
  sentinela_config cfg;
  sentinela_readings r;
  sentinela_stats st;
  sentinela_device* dev;
  char line[256];
  uint8_t ack[16];
  uint16_t crc;
  const uint8_t check[9] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};

  memset(&sink, 0, sizeof sink);
  CHECK(strcmp(sentinela_version(), "0.1.0") == 0);
  crc = sentinela_crc16(check, 9);
  CHECK(crc == 0x29B1);

  sentinela_config_defaults(&cfg);
  cfg.probe_count = 1;
  cfg.has_door = 0;
  cfg.boot_id = 0x01020304U;
  cfg.temp[0].raise_delay_ms = 1000U;
  cfg.telemetry_interval_ms = 10000U;

  dev = sentinela_device_create(&cfg, write_cb, &sink);
  CHECK(dev != NULL);
  if (dev == NULL) {
    return 1;
  }
  CHECK(sentinela_device_on_connect(dev, 0) == SENTINELA_OK);
  CHECK(sink.count == 1);
  CHECK(sentinela_format_frame(sink.frames[0], sink.lens[0], line, sizeof line) > 0U);
  CHECK(strcmp(line, "HELLO seq=0 fw=0.1.0 probes=1 boot=01020304 config=0") == 0);

  sentinela_readings_defaults(&r);
  r.temp_c[0] = 950; /* 9.50 C, above the 8.00 C default limit */
  CHECK(sentinela_device_on_readings(dev, &r, 0) == SENTINELA_OK);
  CHECK(sentinela_device_poll(dev, 1000) == SENTINELA_OK);
  CHECK(sink.count == 2);
  CHECK(sentinela_format_frame(sink.frames[1], sink.lens[1], line, sizeof line) > 0U);
  CHECK(strcmp(line,
               "ALARM_EVENT seq=1 boot=01020304 id=1 TEMP_HIGH ch=0 raise value=9.50C threshold=8.00C") == 0);

  /* Hand-built ACK for (boot 0x01020304, event 1), seq 0: frame_tool.py build 80 0 04030201 01000000 */
  {
    static const uint8_t frame_prefix[14] = {0xA5, 0x01, 0x80, 0x00, 0x08, 0x00, 0x04,
                                             0x03, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00};
    uint16_t c = 0xFFFFU;
    size_t i;
    int bit;
    memcpy(ack, frame_prefix, sizeof frame_prefix);
    for (i = 1; i < sizeof frame_prefix; ++i) {
      c = (uint16_t)(c ^ (uint16_t)(frame_prefix[i] << 8));
      for (bit = 0; bit < 8; ++bit) {
        c = (c & 0x8000U) ? (uint16_t)((c << 1) ^ 0x1021U) : (uint16_t)(c << 1);
      }
    }
    ack[14] = (uint8_t)(c & 0xFFU);
    ack[15] = (uint8_t)(c >> 8);
  }
  CHECK(sentinela_device_on_bytes(dev, ack, sizeof ack, 1100) == SENTINELA_OK);
  CHECK(sentinela_device_get_stats(dev, &st) == SENTINELA_OK);
  CHECK(st.events_raised == 1U);
  CHECK(st.acks_applied == 1U);
  CHECK(st.outbox_depth == 0U);

  CHECK(sentinela_device_config_version(dev) == 0U);
  CHECK(sentinela_device_config_version(NULL) == 0U);
  CHECK(st.configs_applied == 0U && st.configs_rejected == 0U && st.configs_stale == 0U);

  /* Anomaly samples (the detector needs minutes of signal before it can raise anything) */
  {
    static const int16_t quiet[256] = {0};
    static const float quiet_f[256] = {0.0F};
    CHECK(sentinela_device_on_samples(dev, 1, quiet, 256, 1200) == SENTINELA_OK);
    CHECK(sentinela_device_on_samples_f32(dev, 0, quiet_f, 256, 1200) == SENTINELA_OK);
    CHECK(sentinela_device_on_samples(dev, 2, quiet, 256, 1200) == SENTINELA_ERR_INVALID);
    CHECK(sentinela_device_on_samples(NULL, 1, quiet, 256, 1200) == SENTINELA_ERR_NULL);
  }

  /* NULL safety */
  CHECK(sentinela_device_poll(NULL, 0) == SENTINELA_ERR_NULL);
  CHECK(sentinela_device_on_readings(dev, NULL, 0) == SENTINELA_ERR_NULL);
  CHECK(sentinela_device_create(&cfg, NULL, NULL) == NULL);
  sentinela_device_destroy(NULL);

  sentinela_device_destroy(dev);
  CHECK(sentinela_device_poll(dev, 0) == SENTINELA_ERR_NULL);

  if (failures != 0) {
    fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  puts("c_api_c_test: ok");
  return 0;
}
