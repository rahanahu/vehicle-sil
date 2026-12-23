// SPDX-License-Identifier: MIT
//
// Direct Vector XL entrypoint for the diagnostic example (vehicle_sil_diagnostic_xl).
// Built only on Windows when the Vector XL SDK is detected (vehicle_sil::vector_xl), and in tests
// against the test-only fake XL driver (vehicle_sil_diagnostic_xl_on_fake).
//
// Exit codes:
//   0: normal stop (SIGINT / SIGTERM / Ctrl+Break / console closed) or --help
//   1: runtime fault (device removed, bus-off restart failure, driver step failure)
//   3: setup failure (driver unavailable, channel missing/mismatch/indistinguishable, open/activate failed)
//   4: invalid command line arguments
#include "diagnostic_xl_runner.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/cli/utf8.hpp"

#include <exception>
#include <string>
#include <string_view>
#include <vector>

int main(int argc, char** argv)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::diagnostic_example;

    DirectXlOptions options;
    try
    {
        const std::vector<std::string> arguments = cli::utf8_arguments(argc, argv);
        options = parse_direct_xl_options(std::vector<std::string_view>(arguments.begin(), arguments.end()));
    }
    catch (const DirectXlUsageError& e)
    {
        cli::print(stderr, "error: %s\nRun 'vehicle_sil_diagnostic_xl --help' for the options.\n", e.what());
        return cli::kExitUsage;
    }

    if (options.help)
    {
        cli::write_text(stdout, direct_xl_usage());
        return cli::kExitOk;
    }

    int exitCode = cli::kExitSetupFailed;
    try
    {
        const DirectXlRunResult result = run_direct_xl(options);
        exitCode = result.exit_code;
    }
    catch (const std::exception& e)
    {
        cli::print(stderr, "error: %s\n", e.what());
        exitCode = cli::kExitSetupFailed;
    }

    finish_direct_xl_console_close(exitCode);
    return exitCode;
}
