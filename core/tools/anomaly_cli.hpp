#pragma once

// The `sentinela-anomaly` command line (host only). See core/README.md for the usage text, the
// output format and the exit codes.

#include <iosfwd>
#include <string>
#include <vector>

namespace sentinela::tools {

inline constexpr int kExitOk = 0;
inline constexpr int kExitUsage = 1;       // bad or missing arguments
inline constexpr int kExitInput = 2;       // unreadable file or list, unsupported WAV, rate mismatch
inline constexpr int kExitNoData = 3;      // fewer than 2 learning windows

/// Runs the tool; results go to `out`, diagnostics to `err`. `args` excludes the program name.
int run_anomaly_cli(const std::vector<std::string>& args, std::ostream& out, std::ostream& err);

}  // namespace sentinela::tools
