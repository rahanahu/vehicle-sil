// SPDX-License-Identifier: MIT
#pragma once

#include "time_commands_internal.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::runner::detail {

/// A command can be accepted before its acknowledgement callback records the stop.
inline bool operator_stop_requested(RunControls& controls) noexcept
{
    const int first = controls.stops().first();
    return first != 0 ? stop_kind(first) == StopKind::Operator : TimeCommandsAccess::stop_requested(controls.time());
}

/// The engine's way to the ECUs: the hub, and a wait until each agent has answered.
///
/// write() only hands the request to the hub, so the writes of a tick go out one after the other
/// and their round trips overlap; settle() then waits for all of them. The order of the writes to
/// one agent is kept: the hub numbers each write (seq, increasing), sends the commands of a peer
/// in that order through one sender (Hub::flush()), and an agent applies the commands due in one
/// step in the order of their times, and of their numbers for one time (Agent::on_step_begin()).
/// settle() runs before the step is released, so every command is there before that step.
///
/// No limit of its own on how many writes are open: an agent's room (max_pending) counts every
/// command that is queued and not yet applied, and the writes of a tick are all queued before
/// any step at their times runs, whether they are waited for one by one or together.
class ScenarioHubPort final : public scenario::ScenarioPort
{
public:
    ScenarioHubPort(control::Hub& hub, RunControls& controls) : hub_(hub), controls_(controls) {}

    // Unwind the current engine call without inventing a ticket or a rejection. The
    // runner still owns the guard, pending job and final cut_short() after shutdown.
    struct OperatorStop
    {
    };

    void check_stop() const
    {
        if (operator_stop_requested(controls_))
        {
            throw OperatorStop{};
        }
    }

    // Once the watch has selected a planned end, stopped_at() may still read results.
    bool finalizing = false;
    std::optional<std::map<std::string, control::PeerTarget>> targets{};
    std::function<scenario::PeerActionResult(const scenario::ScenarioStep&, bool)> action{};

    scenario::PeerActionResult peer_action(const scenario::ScenarioStep& step, bool submit) override
    {
        if (submit || !finalizing)
        {
            check_stop();
        }
        return action ? action(step, submit) : ScenarioPort::peer_action(step, submit);
    }

    /// Ends the wait of settle() (the run is ending). Set while no write runs.
    std::function<bool()> give_up{};

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override;
    void settle() override;
    std::optional<control::OperationResult> result(std::uint64_t ticket) override;
    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override;

private:
    control::Hub& hub_;
    RunControls& controls_;
    /// Handed out since the last settle(), in the order sent.
    std::vector<std::uint64_t> open_{};
};

} // namespace vehicle_sil::runner::detail
