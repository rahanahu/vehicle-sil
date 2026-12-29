// SPDX-License-Identifier: MIT
//
// Individual peer Start preparation and pre-spawn revalidation (vehicle-sil v0.15.0 operation 02).
// Orchestrates pre-describe version/authorization checks, single-participant live --describe with
// ExecutableIdentity verification, pure bus assignment and scoped C-plan rules (libs/config),
// initial single-peer time planning, and 07 pre-spawn revalidation without reverse runner->launch
// dependencies. Internal.
#pragma once

#include "usecases/check_describe.hpp"
#include "usecases/peer_start_available.hpp"

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/individual_start.hpp"
#include "vehicle_sil/config/time_plan.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/variable_map.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::launch::detail {

/// Snapshot binding a SelectionRequired response to the exact manager, Run, configuration/peer
/// versions, target, executable path, working directory, and file identity that produced it.
/// Any change on resubmission invalidates the selection and forces re-confirmation.
struct SelectionPrerequisite
{
    std::string manager_id{};
    std::optional<std::string> run_id{};
    /// Normalized canonical vehicle configuration / Run base directory (empty only for standalone
    /// peer Start without a vehicle or Run); prevents replaying a selection across identical YAML
    /// files in different directories while allowing relative/symlink aliases to the same entity.
    std::string config_base_dir{};
    std::string config_file_sha256{};
    std::string config_inputs_sha256{};
    std::string variant{};
    /// Normalized (sorted, deduplicated) overrides for initial vehicle Start (!has_run); empty
    /// when adding to an existing Run.
    std::vector<std::string> override_disable{};
    std::vector<std::string> override_enable{};
    std::vector<std::string> override_manual{};
    std::string peer_resolved_path{};
    std::string peer_sha256{};
    std::string target_name{};
    std::string executable_path{};
    ExecutableIdentity executable_identity{};

    friend bool operator==(const SelectionPrerequisite&, const SelectionPrerequisite&) = default;
};

/// Single-operation handoff of validated initial inputs bound to one target participant.
/// Consumed at most once by 07/06; never applied by 02 itself.
struct InitialInputsHandoff
{
    std::string target_name{};
    std::vector<control::Write> writes{};
    bool consumed = false;

    /// Moves the requested writes out once; subsequent calls return an empty optional.
    [[nodiscard]] std::optional<std::vector<control::Write>> take_once()
    {
        if (consumed)
        {
            return std::nullopt;
        }
        consumed = true;
        return std::move(writes);
    }
};

/// Self-contained value moved from 02 to 07 when individual Start preparation succeeds (Ready).
/// Owns all data by value so temporary request views or files may disappear safely while 07
/// holds it.
struct PreparedIndividualPeer
{
    bool is_registered = false;
    bool verify_origin_file = false;
    /// Run-fixed provenance and clean base definition for an unregistered peer (empty if registered).
    /// 07 records this in Run history upon first acceptance so same-Run re-Starts reuse the fixed
    /// definition without re-reading disk (never reusing prior bus wiring, inputs, or samples).
    std::optional<config::detail::UnregisteredPeerOrigin> unregistered_origin{};
    /// Effective ParticipantConfig copy (enabled = true for this operation only; never mutates the
    /// batch configuration's enabled flags). Holds placement/SIL Kit name, effective network_names,
    /// j1939_nodes, variables, command, and base_dir.
    config::ParticipantConfig effective_participant{};
    /// Live --describe result (absolute executable path, Status::Described, ReportedEcu).
    config::ParticipantResult result{};
    /// ExecutableIdentity (including canonical working directory) verified before and immediately
    /// after --describe.
    ExecutableIdentity executable_identity{};
    /// Fixed executable_port -> simulation_bus assignments (never re-selected on revalidation).
    std::vector<config::detail::BusAssignment> resolved_assignments{};
    /// Effective bus definitions for this operation (derived ephemeral virtual buses only for an
    /// initial standalone Start without vehicle or Run; otherwise the assigned buses from the
    /// fixed bus table).
    std::vector<config::NetworkConfig> effective_buses{};
    /// Mapped variable schema (from SeenEcu::variables()) for 06/07 handoff.
    control::MappedSchema mapped_variables{};
    /// Optional validated initial inputs passed once to 07/06.
    std::optional<InitialInputsHandoff> initial_inputs{};
    /// Whether --sample-every-step was requested and verified.
    bool sample_every_step = false;
    /// True only when starting the first peer without an existing Run (!has_run).
    bool is_initial_run = false;
    /// Full Run-fixed SimulationConfig to keep for the Run lifetime when `is_initial_run` is true
    /// (preserves all vehicle participant definitions, original batch enabled flags, and full bus
    /// table; does not promote the initial peer to batch required monitoring).
    std::optional<config::SimulationConfig> run_fixed_config{};
    /// Canonical vehicle configuration base directory pinned before --describe when `is_initial_run`.
    std::filesystem::path run_participant_base{};
    /// Single-peer initial timing plan computed only when `is_initial_run` is true.
    std::optional<config::RunTiming> initial_timing{};
    /// Vehicle configuration provenance (initial vehicle-selected Start).
    std::string file_sha256{};
    std::vector<PeerFileRecord> peer_files{};
    std::string inputs_sha256{};
    /// Strict flag and launcher version captured for pre-spawn revalidation.
    bool strict = false;
    std::string launcher_version{};
    /// Additional required features captured for pre-spawn revalidation.
    std::vector<std::string> required_features{};
};

/// Run entry point. Retains only live, validated preparations for this invocation.
[[nodiscard]] Checked check_file_with_starts(
    const RunRequest& request, const CheckOptions& options,
    const std::function<void(const config::TimeLock&)>& on_time_lock,
    std::vector<PreparedIndividualPeer>* starts);

/// Request for preparing a single individual peer Start (initial without vehicle, initial with
/// vehicle, or adding to an existing Run).
struct IndividualStartRequest
{
    /// Manager / controller identity expectation (if expected_manager_id is non-empty, must match
    /// current_manager_id).
    std::string expected_manager_id{};
    std::string current_manager_id{};
    /// Upper-layer (10/12) execution authorization for this request.
    bool authorized = true;
    /// Expected Run ID vs current active Run ID (empty optional = initial Start without a Run).
    std::optional<std::string> expected_run_id{};
    std::optional<std::string> current_run_id{};
    /// True when the active Run is currently stopping.
    bool run_stopping = false;

    // --- Vehicle / Run source ---
    /// Initial Start with a selected vehicle YAML file (used only when !current_run_id).
    std::string vehicle_config_path{};
    config::EnabledOverrides overrides{};
    /// Optional pre-describe expected version checks for initial vehicle Start.
    std::optional<std::string> expected_file_sha256{};
    std::optional<std::string> expected_inputs_sha256{};
    std::optional<std::string> expected_variant{};

    /// Existing Run fixed configuration and base directory (used only when current_run_id is set;
    /// registered rows in an existing Run are never re-read from YAML on disk).
    const config::SimulationConfig* run_config = nullptr;
    std::filesystem::path run_participant_base{};
    /// Current occupancy and unregistered provenance history lent by 07.
    std::span<const config::detail::ActiveOccupant> occupants{};
    std::span<const config::detail::UnregisteredPeerOrigin> unregistered_history{};
    /// Bus names currently connected outside (e.g. --connect).
    std::span<const std::string> outside{};
    /// Immutable RunPlan-derived provenance for generated `--connect` CAN bridges in this Run.
    std::span<const config::detail::GeneratedBridgeProvenance> generated_bridges{};
    bool time_lock_realtime = false;
    bool detailed_can = false;
    bool has_fixed_scenario = false;
    bool scenario_running = false;
    bool has_external_registry = false;
    bool has_faults = false;

    // --- Target (exactly one of registered_name or unregistered_peer_path) ---
    std::string registered_name{};
    std::string unregistered_peer_path{};
    /// Optional pre-describe expected version checks for an unregistered peer definition file.
    std::optional<std::string> expected_peer_resolved_path{};
    std::optional<std::string> expected_peer_sha256{};

    // --- Explicit wiring, selection prerequisite, inputs, options ---
    std::vector<config::detail::BusAssignment> explicit_assignments{};
    std::optional<SelectionPrerequisite> expected_selection{};
    bool request_choices = false;
    std::function<bool()> may_describe{};
    std::vector<control::Write> initial_inputs{};
    bool sample_every_step = false;
    std::vector<std::string> required_features{};
    bool strict = false;

    // --- Initial Run timing intent (used only when !current_run_id) ---
    std::optional<std::int64_t> stop_at_ms{};
    std::optional<std::optional<double>> speed{};
    std::int64_t late_tolerance_ms = config::kDefaultLateToleranceMs;

    /// Timeout for live --describe execution.
    std::chrono::milliseconds describe_timeout{5000};
    /// If supplied, check the approved target before running its executable.
    std::optional<std::string> expected_peer_name{};
};

/// Optional dependency overrides for prepare_individual_start() (used in tests; production defaults
/// to live describe_by_running() and vehicle_sil::version()).
struct IndividualStartOptions
{
    /// When empty, defaults to live describe_by_running(request.describe_timeout, default_base).
    /// Saved descriptions are never used for individual Start.
    DescribeSource describe{};
    /// When empty, defaults to vehicle_sil::version().
    std::string launcher_version{};
};

/// Outcome of prepare_individual_start().
struct IndividualStartPreparation
{
    config::detail::IndividualStartStatus status = config::detail::IndividualStartStatus::Rejected;
    /// Populated ONLY when `status == Ready`.
    std::optional<PreparedIndividualPeer> prepared{};
    /// Resolved assignments (complete when Ready; already-fixed assignments when SelectionRequired).
    std::vector<config::detail::BusAssignment> resolved_assignments{};
    /// Per-port choices when `status == SelectionRequired`.
    std::vector<config::detail::PortBusChoices> pending_choices{};
    /// Snapshot required on resubmission when `status == SelectionRequired`.
    std::optional<SelectionPrerequisite> selection_prerequisite{};
    /// Sorted findings (errors, warnings, notes).
    std::vector<config::Finding> findings{};

    [[nodiscard]] bool ready() const noexcept
    {
        return status == config::detail::IndividualStartStatus::Ready && prepared.has_value();
    }
};

/// Prepares one individual peer Start (validation, single-target live --describe with
/// ExecutableIdentity verification, bus assignment, scoped C-plan checks, initial single-peer
/// timing when !has_run, and 06/07 handoff validation). Starts no simulation participant process.
[[nodiscard]] IndividualStartPreparation prepare_individual_start(const IndividualStartRequest& request,
                                                                  const IndividualStartOptions& options = {});

/// Live state lent by 07 right before spawning a prepared child process.
struct IndividualRevalidationContext
{
    std::string expected_manager_id{};
    std::string current_manager_id{};
    std::optional<std::string> expected_run_id{};
    std::optional<std::string> current_run_id{};
    bool run_stopping = false;
    bool has_fixed_scenario = false;
    bool scenario_running = false;
    bool has_external_registry = false;
    bool has_faults = false;
    /// Current Run's fixed SimulationConfig (nullptr only for an initial standalone Start with no
    /// vehicle and no Run yet).
    const config::SimulationConfig* vehicle_config = nullptr;
    /// Fixed base directory for resolving direct participant executables.
    std::filesystem::path default_base{};
    std::span<const config::detail::ActiveOccupant> occupants{};
    std::span<const config::detail::UnregisteredPeerOrigin> unregistered_history{};
    std::span<const std::string> outside{};
    std::span<const config::detail::GeneratedBridgeProvenance> generated_bridges{};
    bool time_lock_realtime = false;
    bool detailed_can = false;
    /// Optional observer invoked immediately before scoped bus conflict evaluation.
    std::function<void()> on_bus_evaluation{};
};

/// Result of pre-spawn revalidation for 07.
struct IndividualRevalidationResult
{
    bool ok = false;
    std::vector<config::Finding> findings{};
};

/// Pre-spawn revalidation invoked right before 07 spawns the child process (directly from launch
/// or via a callback injected into runner so runner never includes launch headers).
/// Re-checks manager/Run/stop/scenario state, target eligibility and same-name occupancy,
/// C-plan bus conflict rules under the FIXED resolved_assignments (never re-selecting another
/// bus), and finally executable path/status/cwd/ExecutableIdentity right before child spawn.
/// Per contract-07, binding a PreparedIndividualPeer to one Run and one reservation lifetime is
/// owned by 07 (07 passes the reservation's expected_run_id against live current_run_id and never
/// carries a PreparedIndividualPeer across Runs).
[[nodiscard]] IndividualRevalidationResult revalidate_prepared_individual_start(
    const PreparedIndividualPeer& prepared,
    const IndividualRevalidationContext& ctx);

/// Optional preparation overrides and pre-spawn hook for run_initial_individual_peer().
struct IndividualInitialRunOptions
{
    IndividualStartOptions prepare{};
    /// Invoked once on the main thread right before pre-spawn revalidation when preparation
    /// succeeded and no stop request intervened before child creation.
    std::function<void(const PreparedIndividualPeer&)> before_revalidate{};
    /// Invoked once on the main thread right before bus conflict re-evaluation inside pre-spawn
    /// revalidation.
    std::function<void(const PreparedIndividualPeer&)> during_bus_revalidation{};
};

/// Combined preparation, pre-spawn revalidation, and RunReport outcome of starting a fresh
/// pure-SIL Run with a single individually prepared participant.
struct IndividualInitialRunResult
{
    IndividualStartPreparation preparation{};
    std::optional<IndividualRevalidationResult> revalidation{};
    RunReport report{};
};

/// Prepares and executes a fresh pure-SIL Run for a single participant (registered row including
/// standby `enabled: false`, vehicle-present unregistered peer, or vehicle-less standalone saved
/// peer) through prepare_individual_start(), pre-spawn revalidate_prepared_individual_start(),
/// single-use initial-inputs handoff, and the shared Runner execution, reaping, and assessment
/// pipeline. Spawns zero participant processes when preparation returns SelectionRequired or
/// Rejected, when a stop request arrives before spawn, or when pre-spawn revalidation fails.
[[nodiscard]] IndividualInitialRunResult run_initial_individual_peer(
    const IndividualStartRequest& start_request,
    const RunRequest& run_request = {},
    const runner::RunObservers& observers = {},
    const RunLent& lent = {},
    const runner::RunLimits& limits = {},
    const IndividualInitialRunOptions& options = {});

/// Prepares a mid-run individual peer Start into an existing Run by requiring the
/// `autonomous-late-join` executable capability alongside all standard prepare_individual_start()
/// validation, live --describe, and bus checks. An unregistered diagnostic peer requires an
/// approved resolved path and digest plus an explicit CAN selection in the Run's bus table.
/// Only the effective copy is marked required for monitoring once it joins. No participant
/// process is started here.
[[nodiscard]] IndividualStartPreparation prepare_mid_run_individual_start(
    IndividualStartRequest request, const IndividualStartOptions& options = {});

/// Constructs a runner::PeerStartRequest from a ready PreparedIndividualPeer, consuming any
/// validated InitialInputsHandoff at most once via take_once() and wiring `before_spawn` to
/// revalidate_prepared_individual_start() using the live context supplied by `context_provider`.
[[nodiscard]] runner::PeerStartRequest make_mid_run_peer_start_request(
    PreparedIndividualPeer prepared,
    std::function<IndividualRevalidationContext()> context_provider,
    std::function<void(const runner::PeerStartDecision&)> on_decision = {},
    std::function<void(const runner::PeerStartOutcome&)> on_complete = {});

/// Immutable value snapshot copied from RunPlan before Runner::run() so mid-run --describe and
/// pre-spawn revalidation never reference RunPlan or Runner after teardown.
struct MidRunPeerContext
{
    config::SimulationConfig run_fixed_config{};
    std::filesystem::path run_participant_base{};
    std::string run_id{"run"};
    std::vector<std::string> outside{};
    std::vector<config::detail::GeneratedBridgeProvenance> generated_bridges{};
    bool time_lock_realtime = false;
    bool detailed_can = false;
    bool has_fixed_scenario = false;
    bool has_external_registry = false;
    bool has_faults = false;
    bool allow_scenarios = false;
    bool sample_every_step_all = false;
    std::map<std::string, bool> member_sample_every_step{};
    std::vector<scenario::RecordedVariable> recorded_variables{};
    bool has_timeline = false;
    bool strict = false;
    std::chrono::milliseconds describe_timeout{5000};
};

/// Captures an immutable MidRunPeerContext from `plan` (never retaining references to `plan`).
[[nodiscard]] MidRunPeerContext make_mid_run_peer_context(const runner::RunPlan& plan, std::string run_id = {});

/// Computes whether a mid-run peer start must pass `--sample-every-step` from the run's immutable
/// RunPlan settings (allow_scenarios, sample_every_step_all, member flag, or recorded timeline var).
[[nodiscard]] bool should_sample_every_step_for_peer(const MidRunPeerContext& ctx, std::string_view peer_name);

/// Builds thread-safe PeerControlOps bridging ControlEndpoint StartPeer/StopPeer RPCs to
/// prepare_mid_run_individual_start(), RunControls::request_peer_start()/request_peer_stop(),
/// and ActiveOccupantsTable. Holds `context` and `occupants` via shared_ptr and gates every
/// short RunControls access behind an `active_controls_calls` counter so detach() completes
/// without waiting on `--describe` or `on_complete`.
[[nodiscard]] std::shared_ptr<PeerControlOps> make_launch_peer_control_ops(
    MidRunPeerContext context,
    runner::RunControls& controls,
    std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants,
    IndividualStartOptions prepare_options = {});

} // namespace vehicle_sil::launch::detail
