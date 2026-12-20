// SPDX-License-Identifier: MIT
//
// A command of a run (stop, pause, resume, step, run_until, speed) as it was read from standard
// input or came from a control server (Command). Read by parse_command() (command_input.hpp), decided and
// done by TimeCommands (time_commands.hpp), written as the event "command" (events.hpp). Internal;
// the commands: docs/simulation-events.md.
#pragma once

#include "vehicle_sil/config/config.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::runner {

/// The largest "id" of a command: 2^53, which every JSON reader keeps exactly.
inline constexpr std::int64_t kMaxCommandId = std::int64_t{1} << 53;

/// One line of standard input, read as a command.
struct Command
{
    /// The value of "command" if the line is a JSON object whose "command" is a string.
    std::optional<std::string> name{};
    bool accepted = false;
    /// Only in what TimeCommands::apply() returns: the command waits to be decided (the run has
    /// not read its configuration yet, so it is not known whether its time is locked). It is
    /// neither accepted nor refused (`accepted` is false, no reason), and no command event has
    /// been written: both come when it is decided. Never in a command event.
    bool pending = false;
    /// Why it was not accepted (one line), or "".
    std::string message{};
    /// Not accepted: the code of why (reason::* of control_rules.hpp; the command event's
    /// "reason"), or "".
    std::string reason{};
    /// The line's "id" if it has one (a whole number from 0 to kMaxCommandId): the sender's number
    /// for this command, written back in its command event so that the sender finds its answer.
    std::optional<std::int64_t> id{};
    /// step: its "ms" as read; once applied (TimeCommands), how far the simulation goes (the
    /// command event's "ms").
    std::optional<std::int64_t> ms{};
    /// speed: its "value" (empty: "max").
    std::optional<double> speed{};
    /// run_until (from standard input or a control server) and pause at a time (a control server
    /// only): pause at, and run_until, this virtual time; once applied
    /// (TimeCommands), where the simulation will stand (the command event's "at_ms"), a whole
    /// number of the controller's steps. step: not read; once applied, where the step ends.
    std::optional<std::int64_t> at_ms{};
    /// Optional optimistic-locking guard for step / run_until from stdin (compared against
    /// TimeCommands' time_epoch under its mutex; mismatch is refused with reason::kEpochMismatch).
    std::optional<std::uint64_t> if_time_epoch{};
    /// Monotonic time_epoch at which TimeCommands decided this command (after incrementing when
    /// accepted and state-changing); empty for refusals emitted before TimeCommands.
    std::optional<std::uint64_t> time_epoch{};
    /// Structured diagnostic findings attached to a refusal (e.g. run_scenario check failure).
    std::vector<config::Finding> findings{};
    /// Default file label for `findings` whose own `file` is empty.
    std::string findings_file{};

    /// Constructs a well-formed command ready for TimeCommands::apply() or an accepted command event.
    [[nodiscard]] static Command make(std::string name, std::optional<std::int64_t> id = std::nullopt)
    {
        Command c;
        c.name = std::move(name);
        c.id = id;
        c.accepted = true;
        return c;
    }

    /// Constructs a refused command with `reason` and `message`.
    [[nodiscard]] static Command refused(std::string reason, std::string message, std::string name = {},
                                         std::optional<std::int64_t> id = std::nullopt)
    {
        Command c;
        if (!name.empty())
        {
            c.name = std::move(name);
        }
        c.id = id;
        c.accepted = false;
        c.reason = std::move(reason);
        c.message = std::move(message);
        return c;
    }

    /// Whether this command already carries a refusal (e.g. from parse_command() before apply()).
    [[nodiscard]] bool is_refused() const noexcept
    {
        return !accepted && (!reason.empty() || !message.empty());
    }

    [[nodiscard]] bool is_stop() const { return accepted && name == "stop"; }
    /// pause, resume, step, run_until or speed (TimeCommands applies it).
    [[nodiscard]] bool is_time() const { return accepted && name && *name != "stop" && *name != "run_scenario"; }
};

} // namespace vehicle_sil::runner
