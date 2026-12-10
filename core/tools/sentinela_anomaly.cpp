// sentinela-anomaly: scores WAV files with the same anomaly detector code the device runs.
#include <iostream>
#include <string>
#include <vector>

#include "anomaly_cli.hpp"

int main(int argc, char** argv) {
  std::vector<std::string> args;
  for (int i = 1; i < argc; ++i) {
    args.emplace_back(argv[i]);
  }
  return sentinela::tools::run_anomaly_cli(args, std::cout, std::cerr);
}
