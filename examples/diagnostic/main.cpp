// SPDX-License-Identifier: MIT
//
// SIL entrypoint for the diagnostic example (vehicle_sil_diagnostic).
// Uses standard ecu_main(), Ecu::can(), and Ecu::on_step() with zero Vector XL / vxlapi dependency.
//
//     vehicle_sil_diagnostic --describe
//     vehicle_sil_diagnostic --local --run-for-ms 200
//     vehicle_sil_diagnostic --registry-uri <uri>
#include "diagnostic_core.hpp"

#include "vehicle_sil/simulation/ecu_main.hpp"

#include <cstdint>
#include <string>

namespace {

using namespace vehicle_sil::diagnostic_example;

class DiagnosticEcu
{
public:
    explicit DiagnosticEcu(vehicle_sil::Ecu& ecu)
      : channel_(ecu.can(std::string(kBusName))), client_(channel_)
    {
        ecu.output_enum(
            "diagnostic.result",
            [this]() -> std::int64_t { return static_cast<std::int64_t>(client_.last_outcome()); },
            {
                {"none", static_cast<std::int64_t>(RequestOutcome::None)},
                {"succeeded", static_cast<std::int64_t>(RequestOutcome::Succeeded)},
                {"timed_out", static_cast<std::int64_t>(RequestOutcome::TimedOut)},
                {"send_failed", static_cast<std::int64_t>(RequestOutcome::SendFailed)},
            },
            {.description = "outcome of the diagnostic test request"});
        ecu.output(
            "diagnostic.requests_attempted",
            [this]() -> std::int64_t { return static_cast<std::int64_t>(client_.statistics().requests_attempted); });
        ecu.output(
            "diagnostic.succeeded",
            [this]() -> std::int64_t { return static_cast<std::int64_t>(client_.statistics().succeeded); });
        ecu.output(
            "diagnostic.timed_out",
            [this]() -> std::int64_t { return static_cast<std::int64_t>(client_.statistics().timed_out); });
        ecu.output(
            "diagnostic.send_failed",
            [this]() -> std::int64_t { return static_cast<std::int64_t>(client_.statistics().send_failed); });
        ecu.on_step([this](vehicle_sil::SimTime now) { client_.step(now); });
    }

private:
    vehicle_sil::can::RawChannel& channel_;
    DiagnosticClient client_;
};

} // namespace

int main(int argc, char** argv)
{
    return vehicle_sil::ecu_main<DiagnosticEcu>(
        argc, argv, {.name = "Diagnostic", .step = kDefaultStep, .vector_xl_direct = true});
}
