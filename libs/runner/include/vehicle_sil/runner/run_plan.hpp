// SPDX-License-Identifier: MIT
//
// What is settled about a run before it begins (RunPlan), made from the check that passed, what
// the caller chose for the run (RunChoices) and the run's waits (RunLimits) by plan_run(), and the
// outcome a run begins with (planned_outcome()).
// Values and pure functions: no state, no thread, no lock, nothing that the run calls back.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/control/variable_map.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/config/time_plan.hpp"

#include <chrono>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::runner {

/// How long a bridge of --connect may report the link or the bus down before the launcher stops the
/// run (RunLimits::outside_lost_after).
inline constexpr std::chrono::milliseconds kOutsideLostAfter{30000};
/// With --strict: how long a bridge of --connect may share its device with a bridge that is not of
/// this run before the launcher stops the run (OutsideState::shared_for()). A bridge that another
/// run started later and that ends before its ECUs start must not take this run down with it.
inline constexpr std::chrono::milliseconds kOutsideSharedAfter{3000};
/// With --strict: the longest the launcher waits, after the bridges run, for the first link line of
/// each, which says whether the device is shared and comes before the bridge starts its lifecycle.
/// A bridge that has not said by then is taken as one that shares nothing.
inline constexpr std::chrono::milliseconds kOutsideFirstLineWait{2000};

/// The waits of a run that no user sets: only tests make them shorter.
struct RunLimits
{
    /// How often the launcher looks at the participants and the simulation.
    std::chrono::milliseconds poll{20};
    /// How long a bridge of --connect may report the link or the bus down (link=down, bus=bus-off)
    /// before the launcher stops the run as for a bridge that ended (OutsideState::lost()).
    std::chrono::milliseconds outside_lost_after = kOutsideLostAfter;
    /// How long the start waits for the hello of each required ECU that describes variables and
    /// offers them in the launcher's version of the messages (it is there before the wait begins,
    /// by the order in which SIL Kit sets the participants up: the limit is a last line).
    std::chrono::milliseconds control_hello_timeout{5000};
    /// Extra margin above start_timeout_ms + stop_timeout_ms given to ecu_main's --start-timeout-ms
    /// when the run does not hold before the first step.
    std::chrono::milliseconds ecu_start_margin{10000};
};

/// Explicit CLI authorization mapping one declared derived plugin name to an absolute shared library path.
struct AllowedDerivedPlugin
{
    std::string name{};
    std::string path{};

    friend bool operator==(const AllowedDerivedPlugin&, const AllowedDerivedPlugin&) = default;
};

/// Free-run every-step sampling selection passed to plan_run() (RunIntent::samples).
struct SamplesSelection
{
    enum class Mode
    {
        Default,      ///< omitted: preserve existing selection behavior
        EveryStep,    ///< "every_step": every enabled, described, supporting virtual-time participant
        Participants, ///< non-empty list of participant names
    };

    Mode mode = Mode::Default;
    std::vector<std::string> participants{};

    [[nodiscard]] bool is_explicit() const noexcept { return mode != Mode::Default; }

    friend bool operator==(const SamplesSelection&, const SamplesSelection&) = default;
};

/// What the caller chose for one run, as plan_run() takes it: the request's fields that the plan
/// reads (RunIntent and RunHost of request.hpp, which the launcher copies here: run_choices()).
/// The plan, and so the Runner, reads nothing else of the request.
struct RunChoices
{
    /// RunIntent::speed: omitted (use the default), a multiplier, or explicitly fastest.
    std::optional<std::optional<double>> speed{};
    /// RunIntent::start_paused: with a control server, the run holds before the first step.
    bool start_paused = false;
    /// RunIntent::strict (--strict): a bridge that shares its device stops the run.
    bool strict = false;
    /// RunHost::log_dir: a file of each participant's output in this directory; empty: none.
    std::filesystem::path log_dir{};
    /// RunHost::timeline: the file of the scenario's timeline as the user gave it (UTF-8); empty: none.
    std::string timeline{};
    /// RunHost::timeout: wall-clock limit from 1 to config::kMaxMillis ms; empty: no limit.
    std::optional<std::chrono::milliseconds> timeout{};
    std::optional<std::int64_t> stop_at_ms{};
    std::int64_t late_tolerance_ms = config::kDefaultLateToleranceMs;
    std::int64_t start_timeout_ms = 30000;
    std::int64_t stop_timeout_ms = 10000;
    /// Opt-in (--control-metrics): capture HubTransport::stats() inside close_connection_within().
    bool collect_control_metrics = false;
    /// Opt-in (--external-registry): loopback `silkit://<host>:<port>` of a user-started external
    /// registry; empty: start an in-process registry for the run.
    std::string external_registry_uri{};
    /// What to do after the scenario passes: stop the simulation (default) or pause for handover.
    config::AfterScenario after_scenario = config::AfterScenario::Stop;
    /// Resolved extra variables to record in the timeline (Checked::recorded_variables).
    std::vector<scenario::RecordedVariable> recorded_variables{};
    /// Virtual-time post-failure tail recording duration (RunIntent::record_after_fail_ms); empty = off.
    std::optional<std::chrono::milliseconds> record_after_fail{};
    /// Opt-in virtual-timestamped structured ECU event recording (RunIntent::record_events).
    bool record_events = false;
    /// Opt-in virtual-timestamped CAN frame recording (RunIntent::record_can).
    bool record_can = false;
    /// Byte budget for the C++ binary CAN ring buffer (RunIntent::can_max_bytes; 0 = default 64 MiB).
    std::uint64_t can_max_bytes = 0;
    /// Opt-in dynamic scenario execution (RunIntent::allow_scenarios).
    bool allow_scenarios = false;
    /// Opt-in free-run every-step sampling selection (RunIntent::samples).
    SamplesSelection samples{};
    /// Opt-in live CAN event streaming (RunIntent::record_can when RunLent::events is present).
    bool live_can = false;
    /// Per-run selective CAN fault rules from RunIntent::faults.
    std::vector<config::CanFaultConfig> faults{};
    /// Declaring file for `faults` (request file path if from --request, else empty).
    std::string intent_faults_file{};
    /// Resolved executable path for vehicle_sil_can_bus_simulator (used only when merged faults are non-empty).
    std::filesystem::path can_bus_simulator_executable{};
    /// Opt-in in-process detailed CAN bus simulation (arbitration & transmission time via CanBusSimulator).
    /// Mutually exclusive with selective CAN `faults`.
    bool detailed_can = false;
    /// Optional validated declarative derived-variable manifest (`--derived <manifest.json>`).
    std::optional<scenario::DerivedManifest> derived_manifest{};
    /// Explicit CLI authorizations (`--allow-derived-plugin <name>=<abs-path>`).
    std::vector<AllowedDerivedPlugin> allowed_derived_plugins{};
    /// Interpret speed as a fallback, as in CheckOptions::fastest_by_default for C++ test callers.
    bool speed_is_default = false;
};

/// What the plan knows of one participant of the run beside its entry in the configuration: what
/// the run itself adds to the file. The configuration (ParticipantConfig) is what the file says.
struct RunMember
{
    /// Set for a bridge that the run starts for --connect (detail::with_bridges() added its
    /// participant): the network it connects, the target as given, its tool and its arguments
    /// (the entry of CheckReport::outside). Such a participant is started before the others, is
    /// waited for, and stops the run when it ends. Empty for a participant of the file, also one
    /// whose role in the file is bridge.
    std::optional<config::NetworkOutside> outside{};
    /// The run gives the participant's executable --sample-every-step (union of static scenario
    /// reads, allow_scenarios, recorded timeline variables, and explicit free-run `samples`).
    bool sample_every_step = false;
};

/// One run as it is settled before anything starts: a value, made by plan_run() and never written
/// while the run lasts. What the run calls back (the lines, the events) and what it borrows (its
/// controls, a control server) are not in it.
struct RunPlan
{
    /// The check that passed, with one participant at the end for each bridge of --connect
    /// (detail::with_bridges()): the participants of the run, in the order the run keeps
    /// everywhere (config->participants[i], participants[i], RunOutcome::participants[i]).
    config::CheckReport check;
    /// run --scenario: a copy of the scenario that the check read (plan_run()'s `scenario`); empty
    /// without one. scenario() is the scenario itself.
    std::optional<scenario::ScenarioCheck> scenario_check;
    /// One for each participant of `check`, in the same order (members[i] is of
    /// config().participants[i]): which of them are bridges of --connect, and what each connects.
    /// What changes while a bridge runs (its link, its counts) is kept per participant by the
    /// run's output, under its lock; this says only where to look.
    std::vector<RunMember> members;
    /// The directory of the simulation file: what the participants' relative paths start from.
    std::filesystem::path base;
    /// The step of the launcher's controller, the speed the run starts at (empty: as fast as
    /// possible) and the late tolerance; the numbers a run measures are 0. The run reads its
    /// settings here; the speed at its end and what it measured are in RunOutcome::timing.
    config::RunTiming timing;
    /// --strict (RunChoices::strict): a bridge that shares its device stops the run.
    bool strict = false;
    /// run --start-paused with a control server: the run holds before the first step.
    bool holds_before_start = false;
    /// RunChoices::log_dir and timeline: the path of the timeline's file, and its name as given.
    std::filesystem::path log_dir;
    std::filesystem::path timeline;
    std::string timeline_shown;
    /// RunLimits::poll, outside_lost_after, control_hello_timeout and ecu_start_margin, and RunChoices::timeout, as given.
    std::chrono::milliseconds poll{};
    std::chrono::milliseconds outside_lost_after{};
    std::optional<std::chrono::milliseconds> timeout;
    std::chrono::milliseconds control_hello_timeout{};
    std::chrono::milliseconds ecu_start_margin{10000};
    std::optional<std::int64_t> stop_at_ms{};
    std::int64_t start_timeout_ms = 30000;
    std::int64_t stop_timeout_ms = 10000;
    bool collect_control_metrics = false;
    std::string external_registry_uri{};
    config::AfterScenario after_scenario = config::AfterScenario::Stop;
    /// Resolved extra variables to record in the timeline (RunChoices::recorded_variables).
    std::vector<scenario::RecordedVariable> recorded_variables{};
    /// Virtual-time post-failure tail recording duration (RunChoices::record_after_fail); empty = off.
    std::optional<std::chrono::milliseconds> record_after_fail{};
    /// Opt-in virtual-timestamped structured ECU event recording (RunChoices::record_events).
    bool record_events = false;
    /// Opt-in virtual-timestamped CAN frame recording (RunChoices::record_can).
    bool record_can = false;
    /// Effective byte budget for the C++ binary CAN ring buffer (default 64 MiB).
    std::uint64_t can_max_bytes = 0;
    /// Opt-in dynamic scenario execution (RunChoices::allow_scenarios).
    bool allow_scenarios = false;
    /// True when RunChoices::samples requested every-step sampling for all virtual-time participants.
    bool sample_every_step_all = false;
    /// Opt-in live CAN event streaming (RunChoices::live_can).
    bool live_can = false;
    /// True when a control server is attached (RunHost::control or lent RunLent::control_endpoint).
    bool control_server = false;
    /// Derived once by plan_run(): pure SIL without static scenario where every enabled participant
    /// is a launcher-managed standard virtual-time ECU supporting --autonomous-batch-start.
    /// Shared across controller workflow separation, child startup arguments, watch, and post-reap checks.
    bool autonomous_batch_start = false;
    /// When `autonomous_batch_start` is false, a concise human-readable summary of why individual
    /// peer start/stop operations are unavailable in this run (empty when `autonomous_batch_start` is true).
    std::string peer_control_disabled_reason{};
    /// Valid NetworkKind::Can network names from config.networks, in config order.
    std::vector<std::string> can_networks{};
    /// Merged selective CAN fault rules for this run in deterministic order
    /// (config.faults, then scenario.faults, then intent.faults). Isolated per run.
    std::vector<config::FaultEntry> faults{};
    /// Resolved executable path of vehicle_sil_can_bus_simulator (empty when `faults` is empty).
    std::filesystem::path can_bus_simulator_executable{};
    /// Opt-in in-process detailed CAN bus simulation (RunChoices::detailed_can).
    bool detailed_can = false;
    /// Optional validated declarative derived-variable manifest (RunChoices::derived_manifest).
    std::optional<scenario::DerivedManifest> derived_manifest{};
    /// Explicit CLI authorizations (RunChoices::allowed_derived_plugins).
    std::vector<AllowedDerivedPlugin> allowed_derived_plugins{};

    /// True only for a managed single-peer initial Run created by plan_individual_initial_run().
    bool individual_initial_start = false;
    /// Untouched Run-fixed SimulationConfig when `individual_initial_start` is true (`check.config`
    /// places the single active initial peer at index 0 and retains the other defined participants
    /// from `fixed_config` as disabled standby slots).
    std::optional<config::SimulationConfig> fixed_config{};
    /// Verified working directory for the single initial peer when `individual_initial_start` is true.
    std::string initial_working_directory{};
    /// Mapped variable schema and validated seen initial inputs for the single initial peer.
    std::optional<control::MappedSchema> initial_mapped_variables{};
    std::vector<control::Write> initial_inputs{};

    /// The initial execution configuration of `check` (a check that passed has one).
    [[nodiscard]] const config::SimulationConfig& config() const { return *check.config; }
    /// The Run's fixed configuration (`*fixed_config` when set, else `*check.config`).
    [[nodiscard]] const config::SimulationConfig& run_fixed_config() const
    {
        return fixed_config ? *fixed_config : *check.config;
    }
    /// run --scenario: the scenario the check read; null without one. Points into `scenario_check`.
    [[nodiscard]] const scenario::Scenario* scenario() const
    {
        return scenario_check && scenario_check->scenario ? &*scenario_check->scenario : nullptr;
    }
};

/// The plan of a run of the check `check` with what the caller chose (`choices`). `check`: the
/// check of the file, which passed (as check_file() returned it: the bridges of --connect are added
/// here); `scenario`: run --scenario, the scenario the check read (copied to
/// RunPlan::scenario_check), or null; `base`: the directory of the file; `control_server`: the run
/// has one (RunHost::control, or a lent RunLent::control_endpoint). Throws std::invalid_argument for
/// a check without a configuration or one that did not pass, invalid timing values, a stop time
/// off the fixed step, or timing choices that differ from the run that the check resolved. A check
/// without resolved timing is supported; timing ranges and step alignment are checked before planning.
/// `scenario`: the check's scenario, null for a run without one; from a Checked, pass
/// detail::scenario_of() (a Checked passed as the CheckReport alone loses it).
/// The plan has copies of what it reads of `scenario`, `choices` and `limits`: none is kept.
/// - planned_speed() uses the requested speed, or the policy's default when it was omitted.
/// - The step is independent of speed and whether there is a scenario.
/// - The bridges are participants at the end of the plan's check, marked in RunPlan::members, and
///   do not count for the step: the step is planned from the participants of the file. One whose
///   role in the file is bridge is a participant of the file, and counts as any other.
[[nodiscard]] RunPlan plan_run(const config::CheckReport& check, const scenario::ScenarioCheck* scenario, std::filesystem::path base,
                               const RunChoices& choices, const RunLimits& limits = {}, bool control_server = false);

/// The outcome a run of `plan` begins with: what the plan already says of the result (the limits,
/// the timing, the participants in the plan's order, the scenario as not run, the networks
/// connected outside), and nothing of what the run finds.
/// Pre-inspected single-peer initial Run input passed from individual Start preparation without
/// reverse runner -> launch dependencies.
struct IndividualInitialStartInput
{
    std::string file{};
    config::SimulationConfig fixed_config{};
    std::filesystem::path participant_base{};
    config::ParticipantConfig effective_participant{};
    config::ParticipantResult result{};
    std::string working_directory{};
    config::RunTiming initial_timing{};
    control::MappedSchema mapped_variables{};
    std::vector<control::Write> initial_inputs{};
    bool sample_every_step = false;
    std::vector<config::Finding> findings{};
};

/// Builds a `RunPlan` for a managed single-peer initial Run, keeping `input.fixed_config`
/// untouched (original `enabled` flags and full bus table, or 0 buses for a portless standalone
/// peer) while placing the active initial target peer at index 0 and preserving other participants
/// defined in `input.fixed_config` as unprobed `enabled = false` (`Disabled`) standby slots.
[[nodiscard]] RunPlan plan_individual_initial_run(IndividualInitialStartInput input,
                                                  const RunChoices& choices,
                                                  const RunLimits& limits = {},
                                                  bool control_server = false);

[[nodiscard]] RunOutcome planned_outcome(const RunPlan& plan);

} // namespace vehicle_sil::runner
