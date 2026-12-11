#include "anomaly_cli.hpp"

#include <array>
#include <cstdio>
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <ostream>

#include "sentinela/anomaly_detector.hpp"
#include "wav.hpp"

namespace sentinela::tools {
namespace {

using Window = std::array<float, kBands>;

struct Options {
  bool sound = true;
  bool have_channel = false;
  std::string learn_list;
  std::string score_list;
  long rate = 0;  // 0 = channel default
  long learn_windows = 600;
  bool have_k = false;
  float k = 0.0F;
  bool json = false;
};

void usage(std::ostream& os) {
  os << "usage: sentinela-anomaly --channel sound|vibration --learn LEARN_LIST --score SCORE_LIST\n"
        "                         [--rate N] [--learn-windows L] [--k K] [--json]\n"
        "  --channel C         sound (16 kHz, 32 mel bands) or vibration (1.6 kHz, 32 linear bands)\n"
        "  --learn LIST        text file with one normal-sound WAV path per line ('#' comments)\n"
        "  --score LIST        text file with the WAV paths to score\n"
        "  --rate N            expected WAV sample rate in Hz (default 16000 / 1600); a file with\n"
        "                      another rate is an error\n"
        "  --learn-windows L   detector learning windows (default 600); calibration uses L / 2\n"
        "  --k K               threshold multiplier: threshold = max(T_min, mean + K * std) of the\n"
        "                      calibration scores (0.5..10, default 4, the device default)\n"
        "  --json              one JSON object per line instead of key=value lines\n"
        "exit: 0 ok, 1 usage, 2 unreadable/unsupported file or rate mismatch, 3 < 2 learning windows\n";
}

bool parse_long(const std::string& s, long lo, long hi, long& out) {
  if (s.empty()) {
    return false;
  }
  char* end = nullptr;
  const long v = std::strtol(s.c_str(), &end, 10);
  if (*end != '\0' || v < lo || v > hi) {
    return false;
  }
  out = v;
  return true;
}

bool parse_float(const std::string& s, double lo, double hi, float& out) {
  if (s.empty()) {
    return false;
  }
  char* end = nullptr;
  const double v = std::strtod(s.c_str(), &end);
  if (*end != '\0' || !std::isfinite(v) || v < lo || v > hi) {
    return false;
  }
  out = static_cast<float>(v);
  return true;
}

bool parse_args(const std::vector<std::string>& args, Options& o, std::string& error) {
  for (std::size_t i = 0; i < args.size(); ++i) {
    const std::string& a = args[i];
    auto value = [&](std::string& dst) {
      if (i + 1 >= args.size()) {
        error = a + " needs a value";
        return false;
      }
      dst = args[++i];
      return true;
    };
    std::string v;
    if (a == "--channel") {
      if (!value(v)) return false;
      if (v == "sound") {
        o.sound = true;
      } else if (v == "vibration") {
        o.sound = false;
      } else {
        error = "--channel must be sound or vibration";
        return false;
      }
      o.have_channel = true;
    } else if (a == "--learn") {
      if (!value(o.learn_list)) return false;
    } else if (a == "--score") {
      if (!value(o.score_list)) return false;
    } else if (a == "--rate") {
      if (!value(v)) return false;
      if (!parse_long(v, 100, 192000, o.rate)) {
        error = "--rate must be a sample rate in Hz (100..192000)";
        return false;
      }
    } else if (a == "--learn-windows") {
      if (!value(v)) return false;
      if (!parse_long(v, 2, 1000000, o.learn_windows)) {
        error = "--learn-windows must be an integer >= 2";
        return false;
      }
    } else if (a == "--k") {
      if (!value(v)) return false;
      if (!parse_float(v, 0.5, 10.0, o.k)) {
        error = "--k must be a number from 0.5 to 10";
        return false;
      }
      o.have_k = true;
    } else if (a == "--json") {
      o.json = true;
    } else {
      error = "unknown argument '" + a + "'";
      return false;
    }
  }
  if (!o.have_channel || o.learn_list.empty() || o.score_list.empty()) {
    error = "--channel, --learn and --score are required";
    return false;
  }
  return true;
}

bool read_list(const std::string& path, std::vector<std::string>& out, std::string& error) {
  std::ifstream in(path);
  if (!in) {
    error = path + ": cannot open file list";
    return false;
  }
  std::string line;
  while (std::getline(in, line)) {
    while (!line.empty() && (line.back() == '\r' || line.back() == ' ' || line.back() == '\t')) {
      line.pop_back();
    }
    std::size_t start = 0;
    while (start < line.size() && (line[start] == ' ' || line[start] == '\t')) {
      ++start;
    }
    if (start == line.size() || line[start] == '#') {
      continue;
    }
    out.push_back(line.substr(start));
  }
  if (out.empty()) {
    error = path + ": no files listed";
    return false;
  }
  return true;
}

// Reads a WAV, checks the rate and cuts it into windows (no window straddles two files).
bool windows_of(const std::string& path, const AnomalyConfig& cfg, std::uint32_t rate,
                std::vector<Window>& out, std::string& error) {
  WavData wav;
  std::string why;
  if (!read_wav_file(path, wav, why)) {
    error = path + ": " + why;
    return false;
  }
  if (wav.rate_hz != rate) {
    error = path + ": sample rate " + std::to_string(wav.rate_hz) + " Hz, expected " +
            std::to_string(rate) + " Hz";
    return false;
  }
  FeatureExtractor fx(cfg);
  for (float s : wav.samples) {
    if (fx.push_sample(s)) {
      Window w;
      for (std::size_t b = 0; b < kBands; ++b) {
        w[b] = fx.features()[b];
      }
      out.push_back(w);
    }
  }
  return true;
}

std::string json_escape(const std::string& s) {
  std::string out;
  for (char c : s) {
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (static_cast<unsigned char>(c) < 0x20) {
      char buf[8];
      std::snprintf(buf, sizeof buf, "\\u%04x", static_cast<unsigned>(static_cast<unsigned char>(c)));
      out += buf;
    } else {
      out += c;
    }
  }
  return out;
}

}  // namespace

int run_anomaly_cli(const std::vector<std::string>& args, std::ostream& out, std::ostream& err) {
  Options o;
  std::string error;
  if (!parse_args(args, o, error)) {
    err << "sentinela-anomaly: " << error << "\n";
    usage(err);
    return kExitUsage;
  }

  AnomalyConfig cfg = o.sound ? AnomalyConfig::sound() : AnomalyConfig::vibration();
  const std::uint32_t default_rate = static_cast<std::uint32_t>(cfg.sample_rate_hz);
  const std::uint32_t rate = o.rate != 0 ? static_cast<std::uint32_t>(o.rate) : default_rate;
  cfg.sample_rate_hz = static_cast<float>(rate);
  if (cfg.f_hi_hz > cfg.sample_rate_hz / 2.0F) {
    cfg.f_hi_hz = cfg.sample_rate_hz / 2.0F;  // lower rates: the top band stops at Nyquist
  }
  cfg.learn_windows = static_cast<std::uint32_t>(o.learn_windows);
  if (o.have_k) {
    cfg.k = o.k;
  }
  {
    AnomalyDetector probe(cfg);
    if (!probe.ok()) {
      err << "sentinela-anomaly: invalid detector configuration for rate " << rate << " Hz\n";
      return kExitUsage;
    }
  }

  std::vector<std::string> learn_files;
  std::vector<std::string> score_files;
  if (!read_list(o.learn_list, learn_files, error) || !read_list(o.score_list, score_files, error)) {
    err << "sentinela-anomaly: " << error << "\n";
    return kExitInput;
  }

  std::vector<Window> learn;
  for (const std::string& f : learn_files) {
    if (!windows_of(f, cfg, rate, learn, error)) {
      err << "sentinela-anomaly: " << error << "\n";
      return kExitInput;
    }
  }
  if (learn.size() < 2) {
    err << "sentinela-anomaly: the learning files give " << learn.size()
        << " window(s) (one window is " << (static_cast<std::size_t>(cfg.frame_size) * cfg.window_frames)
        << " samples); at least 2 are needed\n";
    return kExitNoData;
  }

  // Normal case (>= L + L/2 windows): the first L windows learn, the next L/2 calibrate, the
  // rest is not used. Short set: every window learns and the last third calibrates as well
  // (they are scored against a baseline that contains them, so the threshold is a little low).
  const std::size_t full_cal = cfg.learn_windows / 2 != 0 ? cfg.learn_windows / 2 : 1;
  std::size_t cal_first = 0;
  std::size_t cal_count = 0;
  if (learn.size() >= cfg.learn_windows + full_cal) {
    cal_first = cfg.learn_windows;
    cal_count = full_cal;
  } else {
    cfg.learn_windows = static_cast<std::uint32_t>(learn.size());
    cal_count = learn.size() / 3 != 0 ? learn.size() / 3 : 1;
    cal_first = learn.size() - cal_count;
  }
  cfg.calibration_windows = static_cast<std::uint32_t>(cal_count);
  AnomalyDetector det(cfg);
  for (std::size_t i = 0; i < cfg.learn_windows; ++i) {
    det.on_window(learn[i].data());
  }
  for (std::size_t i = 0; i < cal_count; ++i) {
    det.on_window(learn[cal_first + i].data());
  }
  if (det.state() != AnomalyState::normal) {
    err << "sentinela-anomaly: internal error: detector not calibrated\n";
    return kExitNoData;
  }

  char buf[512];
  for (const std::string& f : score_files) {
    std::vector<Window> wins;
    if (!windows_of(f, cfg, rate, wins, error)) {
      err << "sentinela-anomaly: " << error << "\n";
      return kExitInput;
    }
    float max_score = 0.0F;
    double sum = 0.0;
    std::size_t anomalous = 0;
    for (const Window& w : wins) {
      const float s = det.score(w.data());
      sum += static_cast<double>(s);
      if (s > max_score) {
        max_score = s;
      }
      if (s > det.threshold()) {
        ++anomalous;
      }
    }
    const double mean = wins.empty() ? 0.0 : sum / static_cast<double>(wins.size());
    if (o.json) {
      std::snprintf(buf, sizeof buf,
                    "\",\"windows\":%zu,\"max_score\":%.4f,\"mean_score\":%.4f,\"anomaly_windows\":%zu}",
                    wins.size(), static_cast<double>(max_score), mean, anomalous);
      out << "{\"file\":\"" << json_escape(f) << buf << "\n";
    } else {
      std::snprintf(buf, sizeof buf,
                    " windows=%zu max_score=%.4f mean_score=%.4f anomaly_windows=%zu", wins.size(),
                    static_cast<double>(max_score), mean, anomalous);
      out << "file=" << f << buf << "\n";
    }
  }
  if (o.json) {
    std::snprintf(buf, sizeof buf,
                  "{\"threshold\":%.4f,\"learned_windows\":%u,\"calibration_windows\":%zu}",
                  static_cast<double>(det.threshold()), static_cast<unsigned>(det.learned_windows()),
                  cal_count);
  } else {
    std::snprintf(buf, sizeof buf, "threshold=%.4f learned_windows=%u calibration_windows=%zu",
                  static_cast<double>(det.threshold()), static_cast<unsigned>(det.learned_windows()),
                  cal_count);
  }
  out << buf << "\n";
  return kExitOk;
}

}  // namespace sentinela::tools
