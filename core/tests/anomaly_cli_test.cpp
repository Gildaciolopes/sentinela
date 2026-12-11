// The sentinela-anomaly command line and its WAV reader (host only).
#include <gtest/gtest.h>

#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include "anomaly_cli.hpp"
#include "synth_signal.hpp"
#include "wav.hpp"

using namespace sentinela;
using namespace sentinela::tools;

namespace {

std::string tmp(const std::string& name) { return ::testing::TempDir() + "sentinela_cli_" + name; }

void write_file(const std::string& path, const std::vector<std::uint8_t>& bytes) {
  std::ofstream f(path, std::ios::binary);
  f.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
}

void write_text(const std::string& path, const std::string& text) {
  std::ofstream f(path);
  f << text;
}

std::vector<std::int16_t> signal(std::uint8_t channel, std::uint32_t seed, std::size_t windows,
                                 synth::Fault fault = synth::Fault::none) {
  const std::size_t per_window = channel == 0 ? 1024U * 16U : 256U * 6U;
  synth::Machine m(channel, seed);
  std::vector<std::int16_t> out(windows * per_window);
  for (auto& s : out) {
    s = static_cast<std::int16_t>(m.next(fault) * 32767.0F);
  }
  return out;
}

struct Result {
  int code;
  std::string out;
  std::string err;
};

Result run(const std::vector<std::string>& args) {
  std::ostringstream o, e;
  const int code = run_anomaly_cli(args, o, e);
  return {code, o.str(), e.str()};
}

// Files: two normal learning clips and three clips to score (normal, imbalance, silence-ish).
struct Fixture {
  std::string learn_list = tmp("learn.txt");
  std::string score_list = tmp("score.txt");
  Fixture() {
    write_file(tmp("learn1.wav"), make_wav16(1600, signal(1, 1, 25)));
    write_file(tmp("learn2.wav"), make_wav16(1600, signal(1, 2, 25)));
    write_file(tmp("good.wav"), make_wav16(1600, signal(1, 3, 12)));
    write_file(tmp("bad.wav"), make_wav16(1600, signal(1, 4, 12, synth::Fault::imbalance)));
    write_text(learn_list, "# normal clips\n" + tmp("learn1.wav") + "\n\n" + tmp("learn2.wav") + "\n");
    write_text(score_list, tmp("good.wav") + "\n" + tmp("bad.wav") + "\n");
  }
};

}  // namespace

TEST(Wav, ReadsMonoAndAveragesStereo) {
  WavData w;
  std::string err;
  ASSERT_TRUE(parse_wav(make_wav16(16000, {0, 16384, -16384, 32767}), w, err)) << err;
  EXPECT_EQ(w.rate_hz, 16000U);
  ASSERT_EQ(w.samples.size(), 4U);
  EXPECT_FLOAT_EQ(w.samples[1], 0.5F);
  EXPECT_FLOAT_EQ(w.samples[2], -0.5F);
  ASSERT_TRUE(parse_wav(make_wav16(1600, {16384, 0, 0, 16384}, 2), w, err)) << err;
  ASSERT_EQ(w.samples.size(), 2U);
  EXPECT_FLOAT_EQ(w.samples[0], 0.25F);
  EXPECT_FLOAT_EQ(w.samples[1], 0.25F);
}

TEST(Wav, RejectsOtherFormats) {
  WavData w;
  std::string err;
  EXPECT_FALSE(parse_wav({}, w, err));
  EXPECT_FALSE(parse_wav(std::vector<std::uint8_t>(64, 0), w, err));
  std::vector<std::uint8_t> b = make_wav16(16000, {1, 2, 3});
  auto patched = [&](std::size_t off, std::uint8_t v) {
    std::vector<std::uint8_t> c = b;
    c[off] = v;
    return c;
  };
  EXPECT_FALSE(parse_wav(patched(20, 3), w, err));  // IEEE float
  EXPECT_NE(err.find("only PCM"), std::string::npos);
  EXPECT_FALSE(parse_wav(patched(34, 8), w, err));  // 8 bit
  EXPECT_NE(err.find("16"), std::string::npos);
  EXPECT_FALSE(parse_wav(patched(34, 24), w, err));
  EXPECT_FALSE(parse_wav(patched(22, 6), w, err));  // 6 channels
  EXPECT_FALSE(parse_wav(patched(0, 'X'), w, err));  // not RIFF
}

TEST(Wav, TruncatedDataIsReadToTheEnd) {
  WavData w;
  std::string err;
  std::vector<std::uint8_t> b = make_wav16(16000, {1, 2, 3, 4, 5, 6});
  b.resize(b.size() - 5);  // cut inside the last samples
  ASSERT_TRUE(parse_wav(b, w, err)) << err;
  EXPECT_EQ(w.samples.size(), 3U);  // 7 bytes left: 3 whole samples
}

TEST(AnomalyCli, ScoresFilesAndSeparatesNormalFromFault) {
  Fixture fx;
  const Result r = run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list,
                        "--learn-windows", "30"});
  ASSERT_EQ(r.code, kExitOk) << r.err;
  // 50 learning windows >= 30 + 15: normal path (first 30 learn, next 15 calibrate).
  std::istringstream in(r.out);
  std::string good, bad, tail;
  std::getline(in, good);
  std::getline(in, bad);
  std::getline(in, tail);
  EXPECT_EQ(good.rfind("file=" + tmp("good.wav") + " windows=12 max_score=", 0), 0U) << good;
  EXPECT_EQ(bad.rfind("file=" + tmp("bad.wav") + " windows=12 max_score=", 0), 0U) << bad;
  EXPECT_NE(good.find(" anomaly_windows=0"), std::string::npos) << good;
  EXPECT_EQ(bad.find(" anomaly_windows=0"), std::string::npos) << bad;
  EXPECT_NE(bad.find(" anomaly_windows=12"), std::string::npos) << bad;
  EXPECT_EQ(tail.rfind("threshold=", 0), 0U) << tail;
  EXPECT_NE(tail.find(" learned_windows=30 calibration_windows=15"), std::string::npos) << tail;
  std::printf("[simulated] cli output:\n%s", r.out.c_str());
}

TEST(AnomalyCli, JsonOutputIsOneObjectPerLineWithTheSummaryLast) {
  Fixture fx;
  const Result r = run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list,
                        "--learn-windows", "30", "--json"});
  ASSERT_EQ(r.code, kExitOk) << r.err;
  std::vector<std::string> lines;
  std::istringstream in(r.out);
  for (std::string l; std::getline(in, l);) {
    lines.push_back(l);
  }
  ASSERT_EQ(lines.size(), 3U);
  EXPECT_EQ(lines[0].rfind("{\"file\":\"" + tmp("good.wav") + "\",\"windows\":12,\"max_score\":", 0), 0U)
      << lines[0];
  EXPECT_NE(lines[0].find(",\"mean_score\":"), std::string::npos);
  EXPECT_NE(lines[1].find(",\"anomaly_windows\":12}"), std::string::npos) << lines[1];
  EXPECT_EQ(lines[2].rfind("{\"threshold\":", 0), 0U) << lines[2];
  EXPECT_NE(lines[2].find(",\"learned_windows\":30,\"calibration_windows\":15}"), std::string::npos)
      << lines[2];
}

TEST(AnomalyCli, ShortLearningSetUsesEveryWindowAndTheLastThirdForCalibration) {
  Fixture fx;
  // 50 windows < 100 + 50: all 50 learn, the last 16 (50 / 3) calibrate.
  const Result r = run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list,
                        "--learn-windows", "100", "--json"});
  ASSERT_EQ(r.code, kExitOk) << r.err;
  EXPECT_NE(r.out.find("\"learned_windows\":50,\"calibration_windows\":16}"), std::string::npos)
      << r.out;
}

TEST(AnomalyCli, SoundChannelAtSixteenKilohertz) {
  // 16 windows >= 10 + 5: the normal path.
  write_file(tmp("s_learn.wav"), make_wav16(16000, signal(0, 7, 16)));
  write_file(tmp("s_good.wav"), make_wav16(16000, signal(0, 8, 3)));
  write_file(tmp("s_bad.wav"), make_wav16(16000, signal(0, 9, 3, synth::Fault::bearing)));
  write_text(tmp("s_learn.txt"), tmp("s_learn.wav") + "\n");
  write_text(tmp("s_score.txt"), tmp("s_good.wav") + "\n" + tmp("s_bad.wav") + "\n");
  const Result r = run({"--channel", "sound", "--learn", tmp("s_learn.txt"), "--score",
                        tmp("s_score.txt"), "--learn-windows", "10", "--json"});
  ASSERT_EQ(r.code, kExitOk) << r.err;
  EXPECT_NE(r.out.find("\"windows\":3,\"max_score\":"), std::string::npos) << r.out;
  EXPECT_NE(r.out.find(",\"anomaly_windows\":0}"), std::string::npos) << r.out;
  EXPECT_NE(r.out.find(",\"anomaly_windows\":3}"), std::string::npos) << r.out;
  EXPECT_NE(r.out.find("\"learned_windows\":10,\"calibration_windows\":5}"), std::string::npos)
      << r.out;
}

TEST(AnomalyCli, Deterministic) {
  Fixture fx;
  const std::vector<std::string> args = {"--channel", "vibration", "--learn", fx.learn_list,
                                         "--score", fx.score_list, "--learn-windows", "30"};
  EXPECT_EQ(run(args).out, run(args).out);
}

TEST(AnomalyCli, UsageErrors) {
  Fixture fx;
  EXPECT_EQ(run({}).code, kExitUsage);
  EXPECT_EQ(run({"--channel", "heat", "--learn", fx.learn_list, "--score", fx.score_list}).code, kExitUsage);
  EXPECT_EQ(run({"--channel", "sound", "--learn", fx.learn_list}).code, kExitUsage);
  EXPECT_EQ(run({"--channel", "sound", "--learn", fx.learn_list, "--score", fx.score_list, "--rate", "x"}).code,
            kExitUsage);
  EXPECT_EQ(run({"--channel", "sound", "--learn", fx.learn_list, "--score", fx.score_list, "--bogus"}).code,
            kExitUsage);
  const Result r = run({"--channel"});
  EXPECT_EQ(r.code, kExitUsage);
  EXPECT_NE(r.err.find("usage:"), std::string::npos);
}

TEST(AnomalyCli, InputErrors) {
  Fixture fx;
  // Missing list.
  EXPECT_EQ(run({"--channel", "vibration", "--learn", tmp("nope.txt"), "--score", fx.score_list}).code,
            kExitInput);
  // Rate mismatch: the clips are 1600 Hz, the sound channel expects 16000.
  Result r = run({"--channel", "sound", "--learn", fx.learn_list, "--score", fx.score_list});
  EXPECT_EQ(r.code, kExitInput);
  EXPECT_NE(r.err.find("sample rate 1600 Hz, expected 16000 Hz"), std::string::npos) << r.err;
  // --rate makes the expectation explicit.
  r = run({"--channel", "vibration", "--rate", "8000", "--learn", fx.learn_list, "--score", fx.score_list});
  EXPECT_EQ(r.code, kExitInput);
  // Unsupported WAV (8 bit).
  std::vector<std::uint8_t> eight = make_wav16(1600, signal(1, 1, 3));
  eight[34] = 8;
  write_file(tmp("eight.wav"), eight);
  write_text(tmp("eight.txt"), tmp("eight.wav") + "\n");
  r = run({"--channel", "vibration", "--learn", tmp("eight.txt"), "--score", fx.score_list});
  EXPECT_EQ(r.code, kExitInput);
  EXPECT_NE(r.err.find("only 16"), std::string::npos) << r.err;
  // Missing audio file in the score list.
  write_text(tmp("ghost.txt"), tmp("ghost.wav") + "\n");
  r = run({"--channel", "vibration", "--learn", fx.learn_list, "--score", tmp("ghost.txt"),
           "--learn-windows", "30"});
  EXPECT_EQ(r.code, kExitInput);
}

TEST(AnomalyCli, TooLittleLearningDataExitsWithThree) {
  write_file(tmp("tiny.wav"), make_wav16(1600, signal(1, 1, 1)));
  write_text(tmp("tiny.txt"), tmp("tiny.wav") + "\n");
  Fixture fx;
  const Result r = run({"--channel", "vibration", "--learn", tmp("tiny.txt"), "--score", fx.score_list});
  EXPECT_EQ(r.code, kExitNoData);
  EXPECT_NE(r.err.find("at least 2"), std::string::npos) << r.err;
}

namespace {
// The value of "threshold" in the summary line of a --json run.
double threshold_of(const std::string& out) {
  const std::size_t at = out.rfind("{\"threshold\":");
  return at == std::string::npos ? -1.0 : std::strtod(out.c_str() + at + 13, nullptr);
}
}  // namespace

TEST(AnomalyCli, KFlagChangesTheThresholdAndTheDefaultIsFour) {
  Fixture fx;
  const std::vector<std::string> base = {"--channel", "vibration", "--learn", fx.learn_list, "--score",
                                         fx.score_list, "--learn-windows", "30", "--json"};
  auto with_k = [&](const std::string& k) {
    std::vector<std::string> a = base;
    if (!k.empty()) {
      a.push_back("--k");
      a.push_back(k);
    }
    const Result r = run(a);
    EXPECT_EQ(r.code, kExitOk) << r.err;
    return threshold_of(r.out);
  };
  const double t_default = with_k("");
  const double t4 = with_k("4");
  const double t1 = with_k("1");
  const double t8 = with_k("8");
  EXPECT_DOUBLE_EQ(t_default, t4);
  EXPECT_LE(t1, t4);
  EXPECT_LE(t4, t8);
  EXPECT_LT(t1, t8);
}

TEST(AnomalyCli, KFlagRejectsOutOfRangeAndGarbage) {
  Fixture fx;
  for (const char* bad : {"0.4", "10.5", "-1", "abc", "", "nan", "inf", "2x"}) {
    const Result r = run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list,
                          "--k", bad});
    EXPECT_EQ(r.code, kExitUsage) << bad;
    EXPECT_NE(r.err.find("--k"), std::string::npos) << bad;
  }
  EXPECT_EQ(run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list, "--k"}).code,
            kExitUsage);
  for (const char* ok : {"0.5", "10", "2.5"}) {
    EXPECT_EQ(run({"--channel", "vibration", "--learn", fx.learn_list, "--score", fx.score_list,
                   "--learn-windows", "30", "--k", ok})
                  .code,
              kExitOk)
        << ok;
  }
}
