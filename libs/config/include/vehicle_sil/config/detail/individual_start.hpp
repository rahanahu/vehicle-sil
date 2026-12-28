// SPDX-License-Identifier: MIT
//
// Pure eligibility, bus assignment, and scoped C-plan validation rules for individual peer Start
// (vehicle-sil v0.15.0 operation 02). No filesystem access, no processes, no SIL Kit. Internal.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"

#include <cstddef>
#include <filesystem>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config::detail {

/// One explicit or resolved mapping from an executable's logical port to a simulation bus.
struct BusAssignment
{
    std::string executable_port{};
    std::string simulation_bus{};

    friend bool operator==(const BusAssignment&, const BusAssignment&) = default;
};

/// Immutable RunPlan-derived provenance for one generated `--connect` bridge participant.
struct GeneratedBridgeProvenance
{
    std::size_t slot = 0;
    std::string network{};
    NetworkKind network_kind = NetworkKind::Can;
    std::string participant{};
    std::string tool{};
    std::filesystem::path tool_path{};
    std::string target{};
    std::vector<std::string> arguments{};
    std::string resolved_device{};

    friend bool operator==(const GeneratedBridgeProvenance&, const GeneratedBridgeProvenance&) = default;
};

/// Authoritative live generated-bridge binding recorded on an ActiveOccupant when a RunPlan-generated
/// `--connect` bridge is active (never derived from name prefixes or role alone).
struct ActiveGeneratedBridge
{
    std::size_t slot = 0;
    std::string network{};
    std::string participant{};
    std::string tool{};
    std::filesystem::path executable{};
    std::string target{};
    std::vector<std::string> arguments{};
    std::string resolved_device{};

    friend bool operator==(const ActiveGeneratedBridge&, const ActiveGeneratedBridge&) = default;
};

/// Active (running, starting, or stopping) participant currently occupying buses in a Run.
struct ActiveOccupant
{
    ParticipantConfig effective_participant{};
    ParticipantResult result{};
    std::optional<ActiveGeneratedBridge> generated_bridge{};
    /// Authoritative fixed participant slot index in ActiveOccupantsTable when sourced from a
    /// slot-preserving snapshot; empty when callers supply a synthetic occupant list directly.
    std::optional<std::size_t> slot{};
};

/// Provenance and Run-fixed clean base definition recorded by 07 upon first acceptance of an
/// unregistered peer name in a Run. Re-Starts in the same Run borrow this fixed definition instead
/// of re-reading the peer YAML from disk (never reusing prior bus assignments, inputs, or samples).
struct UnregisteredPeerOrigin
{
    std::string name{};
    std::string resolved_path{};
    /// SHA-256 of the peer definition file when first accepted in this Run.
    std::string sha256{};
    /// Clean base ParticipantConfig (name, command, base_dir, peer_resolved_path; no prior
    /// network_names) fixed for the remainder of the Run.
    std::optional<ParticipantConfig> definition{};
};

/// Read-only Run and vehicle context passed into individual Start pure checks.
struct IndividualStartContext
{
    /// Selected vehicle configuration (with variant and overrides applied), or nullptr when no
    /// vehicle is selected (standalone peer without a vehicle).
    const SimulationConfig* vehicle_config = nullptr;
    /// True when adding to an existing Run (even with 0 active occupants); false for an initial Start.
    bool has_run = false;
    /// All participants that may currently communicate in this Run (running, starting, or stopping).
    std::span<const ActiveOccupant> occupants{};
    /// Unregistered peer origins already accepted earlier in this Run.
    std::span<const UnregisteredPeerOrigin> unregistered_history{};
    /// Bus names currently connected outside (e.g. via --connect).
    std::span<const std::string> outside{};
    /// True when --strict applies to warnings caused by this Start.
    bool strict = false;
    /// True when the Run is a fixed-scenario Run (not pure SIL FreeRun).
    bool has_fixed_scenario = false;
    /// True while a dynamic or fixed scenario is actively running in this Run.
    bool scenario_running = false;
    /// True when the Run uses an external registry (--external-registry).
    bool has_external_registry = false;
    /// True when the Run has active CAN communication faults (from scenario/request/config).
    bool has_faults = false;
    /// Launcher version string for version-mismatch and unsupported-feature diagnostics.
    std::string_view launcher_version{};
    /// Immutable RunPlan-derived provenance for generated `--connect` CAN bridges in this Run.
    std::span<const GeneratedBridgeProvenance> generated_bridges{};
    /// True when the Run is locked to real time (required when external CAN bridges are active).
    bool time_lock_realtime = false;
    /// True when detailed in-process CAN bus simulation is active (unsupported with external bridges).
    bool detailed_can = false;
};

/// One individual Start target (either a registered participant name or an approved unregistered
/// peer definition).
struct IndividualStartTarget
{
    /// Target participant placement name.
    std::string name{};
    /// Non-null only for an unregistered peer definition; nullptr for a registered vehicle row.
    const ParticipantConfig* unregistered = nullptr;
    /// Canonical/resolved origin path for an unregistered peer (for same-Run origin verification).
    std::string unregistered_resolved_path{};
    /// Explicit port->bus assignments requested by the caller (vector so duplicates and collisions
    /// are detected before any map conversion).
    std::vector<BusAssignment> explicit_assignments{};
    /// True when the request supplies initial inputs (requires "initial-inputs" feature and control).
    bool has_initial_inputs = false;
    /// Optional additional feature words required in the executable's --describe "features".
    std::vector<std::string> required_features{};
};

/// Result of pre-describe target resolution and eligibility checks.
struct TargetEligibility
{
    std::optional<ParticipantConfig> candidate{};
    bool is_registered = false;
    std::vector<Finding> findings{};

    [[nodiscard]] bool ok() const;
};

/// Outcome of post-describe bus assignment and scoped C-plan validation.
enum class IndividualStartStatus
{
    Ready,             ///< Uniquely assigned and passed all participant and scoped bus rules.
    SelectionRequired, ///< Multiple valid bus assignments exist; caller must ask user to choose.
    Rejected,          ///< Refused with error (or --strict warning) findings.
};

/// Candidate simulation buses for one unassigned executable port.
struct PortBusChoices
{
    std::string executable_port{};
    NetworkKind kind = NetworkKind::Can;
    std::vector<std::string> candidate_buses{};

    friend bool operator==(const PortBusChoices&, const PortBusChoices&) = default;
};

/// Result of post-describe individual Start evaluation.
struct IndividualStartEvaluation
{
    IndividualStartStatus status = IndividualStartStatus::Rejected;
    /// Finalized effective participant copy (enabled = true, finalized network_names) when Ready.
    std::optional<ParticipantConfig> effective_participant{};
    /// Effective bus definitions for the target (for initial standalone without vehicle/Run, the
    /// derived ephemeral virtual buses; otherwise the target's assigned buses from the fixed table).
    std::vector<NetworkConfig> effective_buses{};
    /// Complete port->bus mapping when Ready, or already-fixed mappings when SelectionRequired.
    std::vector<BusAssignment> resolved_assignments{};
    /// Per-port candidate buses when status == SelectionRequired.
    std::vector<PortBusChoices> pending_choices{};
    /// All diagnostics produced during evaluation.
    std::vector<Finding> findings{};

    [[nodiscard]] bool ready() const noexcept { return status == IndividualStartStatus::Ready; }
};

/// Pre-describe pure eligibility check: resolves registered vs unregistered target, checks name
/// reservations and active occupancy, pure-SIL Run constraints, and participant manageability.
[[nodiscard]] TargetEligibility check_individual_target_eligibility(const IndividualStartContext& ctx,
                                                                    const IndividualStartTarget& target);

/// Post-describe pure evaluation: checks described status, virtual-time step and required features,
/// extracts logical ports via seen_networks(), resolves bus assignments (or returns choices/errors),
/// and runs C-plan scoped participant + bus checks with count-aware --strict pre-existing warning
/// subtraction.
[[nodiscard]] IndividualStartEvaluation evaluate_individual_start(const IndividualStartContext& ctx,
                                                                  const IndividualStartTarget& target,
                                                                  const ParticipantConfig& base_candidate,
                                                                  bool is_registered,
                                                                  const ParticipantResult& described_target);

} // namespace vehicle_sil::config::detail
