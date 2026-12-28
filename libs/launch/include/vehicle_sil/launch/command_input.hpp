// SPDX-License-Identifier: MIT
//
// The commands of `run --stdin-commands` and of `serve` as they are read: one JSON object per line
// of standard input, each read into a Command (command.hpp; serve: a ServeCommand). Internal; the
// commands: docs/simulation-events.md.
#pragma once

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/runner/command.hpp"
#include "vehicle_sil/runner/run_controls.hpp"

#include <cstddef>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {

/// The longest command line read; a longer one is not accepted.
inline constexpr std::size_t kMaxCommandLine = 64 * 1024;
/// Maximum number of entries in `run.initial_inputs` (matches gRPC StartPeer limit).
inline constexpr std::size_t kMaxInitialInputs = 4096;

/// Reads `line` (without its line end; a "\r" at its end is ignored) as a command: {"command":
/// "stop"}, {"command":"pause"}, {"command":"resume"}, {"command":"step","ms":<1 to kMaxMillis>},
/// {"command":"run_until","at_ms":<0 to kMaxMillis>}, {"command":"speed","value":<a speed,
/// parse_speed()>}, each with or without "id":<0 to kMaxCommandId>. Unknown keys (including
/// serve-only keys such as "run" and "force") are rejected with `invalid-argument`. A line that is
/// not accepted has its `reason`. Only the form is read: whether the command can be done now is
/// TimeCommands' part. Empty for a line of white space only (it is skipped).
[[nodiscard]] std::optional<runner::Command> parse_command(std::string_view line);

/// A line of standard input as serve reads it: the command, and what serve adds to it.
struct ServeCommand
{
    /// As parse_command() reads it, but "run", "prepare" and "status" are commands too.
    runner::Command command{};
    /// "run": the ID of the run the command is for (as its "run_start" said it); empty if the
    /// line has none. Every run-targeted command needs it (the launcher compares it).
    std::optional<std::string> run{};
    /// run: "request", the request file of the run (as run --request reads it); "" for none.
    std::string request{};
    /// run: inline run-request JSON object (mutually exclusive with `request`).
    std::optional<std::string> intent_json{};
    /// run: "timeline", the file the run writes its timeline to (as run --timeline); "" for none.
    std::string timeline{};
    /// stop: explicit force flag (true -> Force, false or nullopt -> Graceful).
    std::optional<bool> force{};
    /// prepare: optional preview overrides against the launcher's bound configuration.
    std::optional<std::string> variant{};
    std::vector<std::string> disable{};
    std::vector<std::string> enable{};
    std::vector<std::string> manual{};
    /// run_scenario: dynamic scenario request (present when command.name == "run_scenario" and accepted).
    std::optional<runner::DynamicScenarioRequest> dynamic_scenario{};
    /// run: optional registered participant name for an initial single-peer pure-SIL run.
    std::optional<std::string> peer{};
    /// run: optional initial input writes applied before step 0 of `peer` (requires `peer`).
    std::vector<control::Write> initial_inputs{};
    /// run: the owning GUI's Operator name for this run only, never a token.
    std::string gui_operator{};
};

/// Reads `line` as serve does: as parse_command(), plus {"command":"run"} (with optional
/// "request"/"intent", "timeline", "peer", "initial_inputs" and "gui_operator"), {"command":"prepare"} (with
/// optional "variant", "disable", "enable", "manual"), {"command":"status"}, {"command":"stop"}
/// with optional boolean "force", and "run" (a non-empty string) on run-targeted commands (`stop`,
/// `pause`, `resume`, `step`, `run_until`, `speed`). Unknown keys are rejected with
/// `invalid-argument`. A line that is not accepted has its `reason` (its "run" too, if it could be
/// read).
[[nodiscard]] std::optional<ServeCommand> parse_serve_command(std::string_view line);

/// Cuts the bytes of standard input into lines and reads each as a command (parse_command()). A
/// line longer than kMaxCommandLine is one command that is not accepted, and the rest of it up to
/// its line end is skipped. Not thread safe: one reader.
class CommandInput
{
public:
    /// The commands of serve (parse_serve_command()), for the constructor below.
    struct Serve
    {
    };
    /// Single-run commands (run --stdin-commands) delivered as full ServeCommand (including run_scenario).
    struct SingleRun
    {
    };

    explicit CommandInput(std::function<void(const runner::Command&)> on_command) :
      on_command_([cb = std::move(on_command)](const ServeCommand& s) { cb(s.command); }), single_run_(true)
    {
    }
    /// run --stdin-commands: each line as a single-run ServeCommand (carries dynamic_scenario payload).
    CommandInput(SingleRun, std::function<void(const ServeCommand&)> on_command) :
      on_command_(std::move(on_command)), single_run_(true)
    {
    }
    /// serve: each line as parse_serve_command() reads it (a line that is too long has no "run").
    CommandInput(Serve, std::function<void(const ServeCommand&)> on_command) :
      on_command_(std::move(on_command)), single_run_(false)
    {
    }
    /// What was read.
    void append(std::string_view bytes);
    /// The end of input: a last line without a line end is read too.
    void finish();

private:
    void line(std::string_view text);

    /// A line that is not accepted for its length (without "run" in serve).
    void too_long(const runner::Command& command);

    std::function<void(const ServeCommand&)> on_command_;
    bool single_run_ = false;
    std::string pending_;
    bool skipping_ = false; ///< in a line that was too long, until its end
};

} // namespace vehicle_sil::launch
