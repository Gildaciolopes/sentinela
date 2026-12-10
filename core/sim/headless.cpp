#include "headless.hpp"

#include <utility>
#include <vector>

#include "runner.hpp"
#include "sentinela/frame.hpp"
#include "sentinela/messages.hpp"

namespace sentinela::sim {
namespace {

struct PendingAck {
  std::uint32_t due_ms;
  std::vector<std::uint8_t> frame;
};

}  // namespace

void run_headless(const Scenario& scenario, std::uint32_t boot_id, std::uint32_t epoch_start_s,
                  const FrameLog& log, const std::vector<InboundFrame>& inbound) {
  constexpr std::uint32_t kStepMs = 1000;
  constexpr std::uint32_t kAckDelayMs = 100;
  std::vector<PendingAck> acks;
  std::uint8_t server_seq = 0;

  Runner runner(scenario, boot_id, epoch_start_s,
                [&](std::uint32_t t_ms, const std::uint8_t* frame, std::size_t len) {
                  log(t_ms, true, frame, len);
                  Frame f;
                  if (decode_frame(frame, len, f) == FrameStatus::ok && (f.type == kTypeAlarmEvent || f.type == kTypeAnomalyEvent)) {
                    // Both events are 24 bytes with boot_id and event_id first: one decode serves.
                    AlarmEvent e;
                    if (decode(f.payload, f.len, e) == DecodeStatus::ok) {
                      Ack ack;
                      ack.boot_id = e.boot_id;
                      ack.event_id = e.event_id;
                      std::uint8_t payload[kAckSize];
                      encode(ack, payload, sizeof payload);
                      std::vector<std::uint8_t> out(kHeaderSize + kAckSize + kCrcSize);
                      encode_frame(kTypeAck, server_seq++, payload, sizeof payload, out.data(),
                                   out.size());
                      acks.push_back({t_ms + kAckDelayMs, std::move(out)});
                    }
                  }
                  return true;
                });

  runner.connect(0);
  for (std::uint32_t t = 0;; t += kStepMs) {
    if (t > scenario.end_ms) {
      t = scenario.end_ms;
    }
    // Deliver due ACKs before the device runs this step.
    for (std::size_t i = 0; i < acks.size();) {
      if (acks[i].due_ms <= t) {
        log(acks[i].due_ms, false, acks[i].frame.data(), acks[i].frame.size());
        std::vector<std::uint8_t> frame = std::move(acks[i].frame);
        acks.erase(acks.begin() + static_cast<std::ptrdiff_t>(i));
        runner.receive(frame.data(), frame.size(), t);
      } else {
        ++i;
      }
    }
    for (const InboundFrame& in : inbound) {
      if (in.at_ms <= t && in.at_ms + kStepMs > t) {
        log(t, false, in.frame.data(), in.frame.size());
        runner.receive(in.frame.data(), in.frame.size(), t);
      }
    }
    runner.advance_to(t);
    if (t >= scenario.end_ms) {
      break;
    }
  }
}

}  // namespace sentinela::sim
