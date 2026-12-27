// SPDX-License-Identifier: MIT
//
// Pure helpers shared by the RunControls tests in tests/launch/ (both test_run_controls_local.cpp
// and test_run_controls.cpp), without pulling in SIL Kit or core runtime headers.

#pragma once

#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/run_controls.hpp"

#include <string>
#include <vector>

namespace vehicle_sil::launch::test {

inline runner::Command command(const std::string& name)
{
    runner::Command c;
    c.name = name;
    c.accepted = true;
    return c;
}

/// The request of a run of `file`, as a user names it.
inline RunRequest request_of(const std::string& file)
{
    RunRequest request;
    request.host.config = file;
    return request;
}

/// Controls whose states are kept as they are told; of a run with a control server unless
/// `control_server` says otherwise.
struct Told
{
    explicit Told(bool start_paused = false, bool scenario = false, bool control_server = true) :
      controls(stops, start_paused, observers(), scenario)
    {
        controls.set_control_server(control_server);
        // A run that is not connected outside: no state is told for it, and the commands are
        // decided as they come.
        controls.set_time_lock({});
    }

    runner::RunControls::Observers observers()
    {
        runner::RunControls::Observers out;
        out.on_state = [this](const runner::RunState& s) { states.push_back(s); };
        return out;
    }

    runner::StopRequests stops;
    std::vector<runner::RunState> states;
    runner::RunControls controls;
};

} // namespace vehicle_sil::launch::test
