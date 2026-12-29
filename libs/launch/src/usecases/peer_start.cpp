// SPDX-License-Identifier: MIT
//
// Individual peer Start preparation and pre-spawn revalidation (peer_start.hpp).
#include "usecases/peer_start.hpp"

#include "usecases/sha256.hpp"
#include "usecases/local_peer.hpp"

#include "vehicle_sil/config/codec_loader.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <map>
#include <mutex>
#include <random>
#include <set>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::launch::detail {

namespace {

using config::Finding;
using config::Severity;
using config::detail::IndividualStartContext;
using config::detail::IndividualStartEvaluation;
using config::detail::IndividualStartStatus;
using config::detail::IndividualStartTarget;

std::vector<std::string> normalize_names(const std::vector<std::string>& raw)
{
    std::vector<std::string> out = raw;
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    return out;
}

void add_error(std::vector<Finding>& findings, std::string code, std::string message, std::size_t line = 0,
               std::string participant = {}, std::string file = {})
{
    Finding f;
    f.severity = Severity::Error;
    f.code = std::move(code);
    f.message = std::move(message);
    f.line = line;
    f.participant = std::move(participant);
    f.file = std::move(file);
    findings.push_back(std::move(f));
}

bool has_blocking_finding(const std::vector<Finding>& findings, bool strict)
{
    return std::any_of(findings.begin(), findings.end(), [strict](const Finding& f) {
        return f.severity == Severity::Error || (strict && f.severity == Severity::Warning);
    });
}

IndividualStartPreparation finish_rejected(std::vector<Finding> findings)
{
    config::sort_findings(findings);
    IndividualStartPreparation out;
    out.status = IndividualStartStatus::Rejected;
    out.findings = std::move(findings);
    return out;
}

bool validate_control_link(const config::ParticipantConfig& participant, const config::SeenEcu& seen,
                           std::string_view reason_label, std::vector<Finding>& findings)
{
    if (!seen.control())
    {
        add_error(findings, "control-link-unsupported",
                  "participant '" + participant.name + "': " + std::string(reason_label) +
                      " requires a control link, but the executable does not offer one",
                  participant.line, participant.name);
        return false;
    }
    if (seen.control()->transport != "silkit")
    {
        add_error(findings, "control-link-unsupported",
                  "participant '" + participant.name + "': " + std::string(reason_label) +
                      " requires silkit control transport, but the executable offers '" + seen.control()->transport + "'",
                  participant.line, participant.name);
        return false;
    }
    if (seen.control()->wire_version != static_cast<int>(control::wire::kVersion))
    {
        add_error(findings, "control-link-unsupported",
                  "participant '" + participant.name + "': control wire version " +
                      std::to_string(seen.control()->wire_version) + " does not match launcher version " +
                      std::to_string(control::wire::kVersion),
                  participant.line, participant.name);
        return false;
    }
    return true;
}

bool validate_initial_inputs(const config::ParticipantConfig& participant, const config::SeenEcu& seen,
                             const control::MappedSchema& mapped, const std::vector<control::Write>& writes,
                             std::vector<Finding>& findings)
{
    if (writes.empty())
    {
        return true;
    }
    if (!seen.has_variables())
    {
        add_error(findings, "initial-input-unknown",
                  "participant '" + participant.name +
                      "': initial inputs were given, but the executable reports no variables in --describe",
                  participant.line, participant.name);
        return false;
    }
    bool ok = true;
    std::set<std::string> seen_names;
    const auto& seen_schema = mapped.schema();
    const auto& actual_schema = seen.own_variables();
    for (const control::Write& w : writes)
    {
        if (w.name.empty())
        {
            add_error(findings, "initial-input-invalid",
                      "participant '" + participant.name + "': initial input variable name cannot be empty",
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        if (!seen_names.insert(w.name).second)
        {
            add_error(findings, "initial-input-duplicate",
                      "participant '" + participant.name + "': duplicate initial input for variable '" + w.name + "'",
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        if (const std::string* blocked = mapped.not_writable(w.name); blocked != nullptr)
        {
            add_error(findings, "initial-input-not-writable",
                      "participant '" + participant.name + "': initial input '" + w.name + "' cannot be written: " +
                          *blocked,
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        const auto it = std::find_if(seen_schema.begin(), seen_schema.end(),
                                     [&w](const control::VariableInfo& v) { return v.name == w.name; });
        if (it == seen_schema.end())
        {
            add_error(findings, "initial-input-unknown",
                      "participant '" + participant.name + "': unknown initial input variable '" + w.name + "'",
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        const std::size_t idx = static_cast<std::size_t>(it - seen_schema.begin());
        const control::VariableInfo& actual_info = actual_schema[idx];
        if (actual_info.causality == control::Causality::Output)
        {
            add_error(findings, "initial-input-not-writable",
                      "participant '" + participant.name + "': variable '" + w.name + "' is read-only (output)",
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        // Validate on a local copy using the exact 06 Hub->Agent pipeline (MappedSchema::to_actual
        // followed by shared control::detail::check_write_against_info on the executable's actual
        // VariableInfo), preserving request.initial_inputs unmodified for single-use handoff.
        control::Write converted = w;
        if (const std::optional<std::string> err = mapped.to_actual(converted))
        {
            add_error(findings, "initial-input-value",
                      "participant '" + participant.name + "': initial input '" + w.name + "': " + *err,
                      participant.line, participant.name);
            ok = false;
            continue;
        }
        control::Value normalized;
        if (const auto err = control::detail::check_write_against_info(actual_info, converted.value, normalized))
        {
            const char* code = err->kind == control::detail::WriteCheckError::NotWritable ? "initial-input-not-writable"
                               : err->kind == control::detail::WriteCheckError::Type      ? "initial-input-type"
                                                                                          : "initial-input-value";
            add_error(findings, code,
                      "participant '" + participant.name + "': initial input: " + mapped.reason_to_seen(err->reason),
                      participant.line, participant.name);
            ok = false;
            continue;
        }
    }
    return ok;
}

bool check_pre_describe_selection_prerequisite(const SelectionPrerequisite& expected,
                                               const std::string& current_manager_id,
                                               const std::optional<std::string>& current_run_id,
                                               const std::string& config_base_dir,
                                               const std::string& file_sha256,
                                               const std::string& inputs_sha256,
                                               const std::string& variant,
                                               const std::vector<std::string>& override_disable,
                                               const std::vector<std::string>& override_enable,
                                               const std::vector<std::string>& override_manual,
                                               const std::string& peer_resolved_path,
                                               const std::string& peer_sha256,
                                               const std::string& target_name,
                                               std::vector<Finding>& findings)
{
    if (expected.manager_id != current_manager_id || expected.run_id != current_run_id ||
        expected.config_base_dir != config_base_dir || expected.config_file_sha256 != file_sha256 ||
        expected.config_inputs_sha256 != inputs_sha256 || expected.variant != variant ||
        expected.override_disable != override_disable || expected.override_enable != override_enable ||
        expected.override_manual != override_manual || expected.peer_resolved_path != peer_resolved_path ||
        expected.peer_sha256 != peer_sha256 || expected.target_name != target_name)
    {
        add_error(findings, "selection-stale",
                  "the selection prerequisite no longer matches the current manager, Run, configuration/peer version, "
                  "overrides, or target: discard the previous bus selection and start again",
                  0, target_name);
        return false;
    }
    return true;
}

std::optional<config::ParticipantConfig> read_peer_definition(
    const std::string& path, const std::optional<std::string>& expected_path,
    const std::optional<std::string>& expected_sha, std::string& peer_resolved_path,
    std::string& peer_sha256, std::vector<Finding>& findings)
{
    const config::PeerFileReader standalone_reader = peer_files_in_directory(std::filesystem::path{});
    std::string problem;
    std::optional<config::PeerDocument> doc = standalone_reader(path, problem);
    if (!doc)
    {
        add_error(findings, "peer-file",
                  problem.empty() ? std::string("cannot read the peer definition file") : problem, 0, "",
                  path);
        return std::nullopt;
    }
    peer_resolved_path = canonical_inputs_path(doc->resolved_path);
    peer_sha256 = sha256_hex(doc->text);
    if ((expected_path && *expected_path != peer_resolved_path) ||
        (expected_sha && *expected_sha != peer_sha256))
    {
        add_error(findings, "peer-version-mismatch",
                  "the peer definition file changed since it was approved: reload and confirm before starting",
                  0, "", doc->file);
        return std::nullopt;
    }
    config::PeerRead peer_read = config::read_standalone_peer_config(doc->text);
    for (Finding& f : peer_read.findings)
    {
        if (f.file.empty())
        {
            f.file = doc->file;
        }
        findings.push_back(std::move(f));
    }
    if (!peer_read.peer ||
        std::any_of(findings.begin(), findings.end(),
                    [](const Finding& f) { return f.severity == Severity::Error; }))
    {
        return std::nullopt;
    }
    return config::make_standalone_participant(*peer_read.peer, *doc);
}

IndividualStartPreparation prepare_start(const IndividualStartRequest& request, const IndividualStartOptions& options,
                                         bool mid_run)
{
    std::vector<Finding> findings;
    const std::string launcher_ver =
        options.launcher_version.empty() ? std::string(vehicle_sil::version()) : options.launcher_version;

    // 1. Pre-I/O manager, authorization, Run identity, stop, and target shape checks.
    if (!request.expected_manager_id.empty() && request.expected_manager_id != request.current_manager_id)
    {
        add_error(findings, "manager-changed",
                  "the expected launcher manager does not match the current manager: refresh and retry");
        return finish_rejected(std::move(findings));
    }
    if (!request.authorized)
    {
        add_error(findings, "not-authorized",
                  "this individual Start request is not authorized to launch the requested target");
        return finish_rejected(std::move(findings));
    }
    if (request.expected_run_id != request.current_run_id)
    {
        add_error(findings, "run-changed",
                  "the active Run changed before this individual Start was processed: confirm the current Run and retry");
        return finish_rejected(std::move(findings));
    }
    if (request.run_stopping)
    {
        add_error(findings, "run-stopping",
                  "the active Run is stopping and cannot start new participants");
        return finish_rejected(std::move(findings));
    }
    const bool has_registered = !request.registered_name.empty();
    const bool has_unregistered = !request.unregistered_peer_path.empty();
    if (has_registered == has_unregistered)
    {
        add_error(findings, "usage",
                  "individual Start requires exactly one of a registered participant name or an approved peer definition");
        return finish_rejected(std::move(findings));
    }

    const bool has_run = request.current_run_id.has_value();

    // Validate initial Run timing ranges before reading or describing anything.
    if (!has_run)
    {
        config::TimingValues tv;
        tv.stop_at_ms = request.stop_at_ms;
        tv.late_tolerance_ms = request.late_tolerance_ms;
        tv.speed = request.speed;
        tv.describe_timeout_ms = request.describe_timeout.count();
        if (std::vector<Finding> bad_timing = config::validate_timing_values(tv); !bad_timing.empty())
        {
            return finish_rejected(std::move(bad_timing));
        }
    }

    // 2. Load vehicle configuration (initial Start with vehicle YAML) or borrow fixed Run config.
    std::optional<config::SimulationConfig> loaded_vehicle_config;
    std::filesystem::path default_base;
    std::string file_sha256;
    std::vector<PeerFileRecord> peer_files;
    std::string inputs_sha256;
    std::string effective_variant;
    std::vector<std::string> effective_override_disable;
    std::vector<std::string> effective_override_enable;
    std::vector<std::string> effective_override_manual;
    if (!has_run)
    {
        effective_override_disable = normalize_names(request.overrides.disable);
        effective_override_enable = normalize_names(request.overrides.enable);
        effective_override_manual = normalize_names(request.overrides.manual);
    }

    if (has_run)
    {
        if (!request.run_participant_base.empty())
        {
            const std::string canonical_base = canonical_directory_utf8(request.run_participant_base);
            default_base =
                canonical_base.empty() ? request.run_participant_base : process::path_from_utf8(canonical_base);
        }
        if (request.run_config != nullptr)
        {
            effective_variant = request.run_config->variant;
        }
    }
    else if (!request.vehicle_config_path.empty())
    {
        if (std::vector<Finding> conflicts = config::override_conflicts(request.overrides); !conflicts.empty())
        {
            return finish_rejected(std::move(conflicts));
        }
        // Resolve-first: pin the canonical main vehicle YAML and its base directory once BEFORE
        // opening the file so YAML bytes, peer references, codecs, executable resolution, and
        // run_participant_base all come from the same resolved directory even if a parent symlink
        // retargets concurrently.
        const std::filesystem::path raw_config_path = process::path_from_utf8(request.vehicle_config_path);
        std::error_code canonical_ec;
        const std::filesystem::path resolved_config_path = std::filesystem::canonical(raw_config_path, canonical_ec);
        const std::filesystem::path& config_path = canonical_ec ? raw_config_path : resolved_config_path;
        std::string text;
        if (const std::string problem = read_config_file(config_path, text); !problem.empty())
        {
            add_error(findings, "file", problem, 0, "", request.vehicle_config_path);
            return finish_rejected(std::move(findings));
        }
        const std::filesystem::path raw_base =
            config_path.parent_path().empty() ? std::filesystem::path(".") : config_path.parent_path();
        const std::string canonical_base = canonical_directory_utf8(raw_base);
        default_base =
            canonical_base.empty() ? std::filesystem::absolute(raw_base) : process::path_from_utf8(canonical_base);

        file_sha256 = sha256_hex(text);
        std::map<std::string, CachedPeerResult> peer_cache;
        const config::PeerFileReader peer_reader =
            make_recording_peer_reader(make_cached_peer_reader(default_base, peer_cache), peer_files);
        const config::ConfigInputFormat input_format = config::config_input_format_for_path(raw_config_path);
        config::ConfigRead read =
            config::read_config_for_individual_start(text, request.overrides, input_format, peer_reader);
        sort_peer_records(peer_files);
        inputs_sha256 = compute_inputs_sha256(file_sha256, peer_files);

        if (!read.override_errors.empty())
        {
            return finish_rejected(std::move(read.override_errors));
        }
        for (Finding& f : read.findings)
        {
            findings.push_back(std::move(f));
        }
        if (!read.config ||
            std::any_of(findings.begin(), findings.end(),
                        [](const Finding& f) { return f.severity == Severity::Error; }))
        {
            return finish_rejected(std::move(findings));
        }
        effective_variant = read.config->variant;

        // Pre-describe expected version verification for vehicle YAML and referenced peer files.
        if ((request.expected_file_sha256 && *request.expected_file_sha256 != file_sha256) ||
            (request.expected_inputs_sha256 && *request.expected_inputs_sha256 != inputs_sha256))
        {
            add_error(findings, "config-version-mismatch",
                      "the vehicle configuration or referenced peer definitions changed since they were loaded: "
                      "reload and confirm before starting",
                      0, "", request.vehicle_config_path);
            return finish_rejected(std::move(findings));
        }
        loaded_vehicle_config = std::move(read.config);
    }

    // Pre-describe expected variant verification for both initial Start and existing Run.
    if (request.expected_variant && *request.expected_variant != effective_variant)
    {
        add_error(findings, "config-version-mismatch",
                  has_run ? "the active Run's variant does not match the expected variant: refresh and confirm before starting"
                          : "the vehicle configuration variant changed since it was loaded: reload and confirm before starting",
                  0, "", request.vehicle_config_path);
        return finish_rejected(std::move(findings));
    }

    // Validate CAN network codecs on initial vehicle Start before running --describe (using the
    // pinned canonical default_base resolved before opening the vehicle YAML).
    if (loaded_vehicle_config)
    {
        std::vector<Finding> codec_findings = config::check_network_codecs(
            *loaded_vehicle_config, request.vehicle_config_path,
            files_in_directory(default_base, "the codec file", "the configuration file's directory"));
        const bool codec_blocked = has_blocking_finding(codec_findings, request.strict);
        for (Finding& f : codec_findings)
        {
            findings.push_back(std::move(f));
        }
        if (codec_blocked)
        {
            return finish_rejected(std::move(findings));
        }
    }

    const config::SimulationConfig* vehicle_config =
        has_run ? request.run_config : (loaded_vehicle_config ? &*loaded_vehicle_config : nullptr);
    const std::string config_base_dir =
        (vehicle_config != nullptr && !default_base.empty()) ? canonical_inputs_path(default_base) : std::string{};

    // 3. Load and validate unregistered peer definition (if requested):
    //    - In an existing Run, if 07's unregistered_history already holds the fixed clean base
    //      definition for the same origin path, borrow it without re-reading disk (surviving edits
    //      or deletion of peer.yaml while still rejecting mismatched expected versions and still
    //      resolving/describing the executable live).
    //    - Otherwise read via resolve-first peer reader.
    std::optional<config::ParticipantConfig> unregistered_participant;
    std::string peer_resolved_path;
    std::string peer_sha256;
    if (has_unregistered)
    {
        const config::detail::UnregisteredPeerOrigin* fixed_origin = nullptr;
        if (has_run)
        {
            const std::filesystem::path req_peer_path = process::path_from_utf8(request.unregistered_peer_path);
            // Run-fixed paths are identities. Files at two approved locations may have
            // become links to each other since acceptance, or may no longer exist.
            const auto requested_path = canonical_inputs_path(req_peer_path);
            if (mid_run && request.expected_peer_resolved_path && *request.expected_peer_resolved_path != requested_path)
            {
                add_error(findings, "peer-version-mismatch", "the requested peer path differs from the approved path");
                return finish_rejected(std::move(findings));
            }
            for (const config::detail::UnregisteredPeerOrigin& prev : request.unregistered_history)
            {
                if (prev.definition && !prev.resolved_path.empty() &&
                    (mid_run ? requested_path == prev.resolved_path
                             : same_file_path(req_peer_path, process::path_from_utf8(prev.resolved_path))))
                {
                    fixed_origin = &prev;
                    break;
                }
            }
        }
        // An already accepted definition is itself the Run's approval. Never fall back to
        // opening a new file without an explicit approval if the requested path no longer matches.
        if (mid_run && (!fixed_origin || fixed_origin->sha256.empty()) &&
            (!request.expected_peer_resolved_path || request.expected_peer_resolved_path->empty() ||
             !request.expected_peer_sha256 || request.expected_peer_sha256->empty()))
        {
            add_error(findings, "peer-version-mismatch", "confirm the peer definition path and version before adding it");
            return finish_rejected(std::move(findings));
        }
        if (fixed_origin != nullptr)
        {
            peer_resolved_path = fixed_origin->resolved_path;
            peer_sha256 = fixed_origin->sha256;
            if ((request.expected_peer_resolved_path && *request.expected_peer_resolved_path != peer_resolved_path) ||
                (request.expected_peer_sha256 && *request.expected_peer_sha256 != peer_sha256))
            {
                add_error(findings, "peer-version-mismatch",
                          "the peer definition file changed since it was approved: reload and confirm before starting",
                          0, fixed_origin->name, request.unregistered_peer_path);
                return finish_rejected(std::move(findings));
            }
            unregistered_participant = *fixed_origin->definition;
            unregistered_participant->network_names.clear();
            if (default_base.empty())
            {
                default_base = unregistered_participant->base_dir;
            }
        }
        else
        {
            unregistered_participant = read_peer_definition(request.unregistered_peer_path,
                request.expected_peer_resolved_path, request.expected_peer_sha256,
                peer_resolved_path, peer_sha256, findings);
            if (!unregistered_participant)
            {
                return finish_rejected(std::move(findings));
            }
            if (default_base.empty())
            {
                default_base = unregistered_participant->base_dir;
            }
        }
    }

    const std::string target_name = has_registered ? request.registered_name : unregistered_participant->name;
    if (request.expected_peer_name && *request.expected_peer_name != target_name)
    {
        add_error(findings, "peer-version-mismatch", "the peer name differs from the approved definition");
        return finish_rejected(std::move(findings));
    }

    // 4. Pre-describe selection prerequisite check (manager/run/config-base/config/overrides/peer/target).
    if (request.expected_selection)
    {
        if (!check_pre_describe_selection_prerequisite(*request.expected_selection, request.current_manager_id,
                                                       request.current_run_id, config_base_dir, file_sha256,
                                                       inputs_sha256, effective_variant, effective_override_disable,
                                                       effective_override_enable, effective_override_manual,
                                                       peer_resolved_path, peer_sha256, target_name, findings))
        {
            return finish_rejected(std::move(findings));
        }
    }

    // 5. Pre-describe pure target eligibility & Run pure-SIL checks.
    IndividualStartContext cfg_ctx;
    cfg_ctx.vehicle_config = vehicle_config;
    cfg_ctx.has_run = has_run;
    cfg_ctx.occupants = request.occupants;
    cfg_ctx.unregistered_history = request.unregistered_history;
    cfg_ctx.outside = request.outside;
    cfg_ctx.generated_bridges = request.generated_bridges;
    cfg_ctx.time_lock_realtime = request.time_lock_realtime;
    cfg_ctx.detailed_can = request.detailed_can;
    cfg_ctx.strict = request.strict;
    cfg_ctx.has_fixed_scenario = request.has_fixed_scenario;
    cfg_ctx.scenario_running = request.scenario_running;
    cfg_ctx.has_external_registry = request.has_external_registry;
    cfg_ctx.has_faults = request.has_faults;
    cfg_ctx.launcher_version = launcher_ver;

    IndividualStartTarget cfg_target;
    cfg_target.name = target_name;
    cfg_target.unregistered = unregistered_participant ? &*unregistered_participant : nullptr;
    cfg_target.unregistered_resolved_path = peer_resolved_path;
    cfg_target.explicit_assignments = request.explicit_assignments;
    cfg_target.has_initial_inputs = !request.initial_inputs.empty();
    cfg_target.required_features = request.required_features;
    if (request.sample_every_step &&
        std::find(cfg_target.required_features.begin(), cfg_target.required_features.end(),
                  ecu_executable::kFeatureSampleEveryStep) == cfg_target.required_features.end())
    {
        cfg_target.required_features.emplace_back(ecu_executable::kFeatureSampleEveryStep);
    }

    config::detail::TargetEligibility eligibility = config::detail::check_individual_target_eligibility(cfg_ctx, cfg_target);
    for (Finding& f : eligibility.findings)
    {
        findings.push_back(std::move(f));
    }
    if (!eligibility.ok())
    {
        return finish_rejected(std::move(findings));
    }

    // Activate ONLY a copy of the resolved candidate for executable resolution and --describe.
    config::ParticipantConfig active_candidate = *eligibility.candidate;
    active_candidate.enabled = true;

    // Pre-describe selection prerequisite check on resolved executable, working directory, and identity.
    if (request.expected_selection)
    {
        const std::string default_working_dir = canonical_directory_utf8(default_base);
        const PreparedSingleDescribe probe =
            prepare_participant_describe(active_candidate, default_base, default_working_dir);
        if (!probe.should_describe)
        {
            if (probe.finding)
            {
                findings.push_back(*probe.finding);
            }
            add_error(findings, "selection-stale",
                      "participant '" + target_name +
                          "': the target executable is no longer runnable; discard the previous selection and retry",
                      active_candidate.command_line, target_name);
            return finish_rejected(std::move(findings));
        }
        const std::optional<ExecutableIdentity> current_id =
            capture_executable_identity(probe.result.executable, probe.working_directory);
        if (!current_id ||
            !same_launch_executable_path(probe.result.executable,
                                         process::path_from_utf8(request.expected_selection->executable_path)) ||
            *current_id != request.expected_selection->executable_identity)
        {
            add_error(findings, "selection-stale",
                      "participant '" + target_name +
                          "': the executable or its working directory changed since bus selection was requested; "
                          "discard the previous selection and confirm again",
                      active_candidate.command_line, target_name);
            return finish_rejected(std::move(findings));
        }
    }

    // 6. Live --describe of the single target only (never saved descriptions).
    const DescribeSource describe =
        options.describe ? options.describe : describe_by_running(request.describe_timeout, default_base);
    SingleDescribeOutcome described = describe_approved_peer(
        active_candidate, default_base, describe,
        [&](const std::filesystem::path& executable, const ExecutableIdentity& identity) {
            return (!request.may_describe || request.may_describe()) &&
                   (!request.expected_selection ||
                    (same_launch_executable_path(executable, process::path_from_utf8(request.expected_selection->executable_path)) &&
                     identity == request.expected_selection->executable_identity));
        });
    for (Finding& f : described.findings)
    {
        findings.push_back(std::move(f));
    }
    if (described.result.status != config::ParticipantStatus::Described || !described.result.ecu ||
        !described.identity_after)
    {
        return finish_rejected(std::move(findings));
    }
    if (request.expected_selection &&
        (!same_launch_executable_path(described.result.executable,
                                      process::path_from_utf8(request.expected_selection->executable_path)) ||
         *described.identity_after != request.expected_selection->executable_identity))
    {
        add_error(findings, "selection-stale",
                  "participant '" + target_name +
                      "': the executable changed during --describe; discard the previous selection and confirm again",
                  active_candidate.command_line, target_name);
        return finish_rejected(std::move(findings));
    }

    // 7. Post-describe pure bus assignment and scoped C-plan validation.
    IndividualStartEvaluation eval = config::detail::evaluate_individual_start(
        cfg_ctx, cfg_target, *eligibility.candidate, eligibility.is_registered, described.result);
    for (Finding& f : eval.findings)
    {
        findings.push_back(std::move(f));
    }

    if (eval.status == IndividualStartStatus::SelectionRequired ||
        (request.request_choices && eval.status == IndividualStartStatus::Ready))
    {
        config::sort_findings(findings);
        SelectionPrerequisite prereq;
        prereq.manager_id = request.current_manager_id;
        prereq.run_id = request.current_run_id;
        prereq.config_base_dir = config_base_dir;
        prereq.config_file_sha256 = file_sha256;
        prereq.config_inputs_sha256 = inputs_sha256;
        prereq.variant = effective_variant;
        prereq.override_disable = effective_override_disable;
        prereq.override_enable = effective_override_enable;
        prereq.override_manual = effective_override_manual;
        prereq.peer_resolved_path = peer_resolved_path;
        prereq.peer_sha256 = peer_sha256;
        prereq.target_name = target_name;
        prereq.executable_path = process::shown_path(described.result.executable);
        prereq.executable_identity = *described.identity_after;

        IndividualStartPreparation out;
        out.status = IndividualStartStatus::SelectionRequired;
        out.resolved_assignments = std::move(eval.resolved_assignments);
        out.pending_choices = std::move(eval.pending_choices);
        out.selection_prerequisite = std::move(prereq);
        out.findings = std::move(findings);
        return out;
    }

    if (eval.status != IndividualStartStatus::Ready || !eval.effective_participant)
    {
        return finish_rejected(std::move(findings));
    }

    // 8. Validate control link and mapped variable schema.
    const config::SeenEcu seen(*eval.effective_participant, *described.result.ecu);
    control::MappedSchema mapped = seen.variables();
    if (!validate_control_link(*eval.effective_participant, seen,
                               request.sample_every_step ? "--sample-every-step" : "individual Start", findings))
    {
        return finish_rejected(std::move(findings));
    }
    if (!validate_initial_inputs(*eval.effective_participant, seen, mapped, request.initial_inputs, findings))
    {
        return finish_rejected(std::move(findings));
    }

    // 9. Initial Run (!has_run): compute timing from the single initial peer only while keeping
    // the full fixed vehicle configuration & bus table intact (never promoting the first peer to
    // batch required monitoring). Existing Runs (including 0-occupant Runs) never replan timing.
    std::optional<config::RunTiming> initial_timing;
    std::optional<config::SimulationConfig> run_fixed_config;
    if (!has_run)
    {
        config::SimulationConfig timing_config;
        if (vehicle_config != nullptr)
        {
            timing_config.time_step_ms = vehicle_config->time_step_ms;
            timing_config.networks = vehicle_config->networks;
        }
        else
        {
            timing_config.networks = eval.effective_buses;
        }
        timing_config.participants.push_back(*eval.effective_participant);

        config::CheckReport timing_check;
        timing_check.participants.push_back(described.result);

        config::RunTiming planned = config::detail::plan_time_step(timing_config, timing_check, request.stop_at_ms);
        planned.speed = config::planned_speed(timing_check.time_lock, request.speed, std::nullopt);
        planned.late_tolerance_ms = request.late_tolerance_ms;

        if (auto bad_stop = config::detail::stop_not_on_step(request.stop_at_ms, planned.time_step_ms))
        {
            findings.push_back(std::move(*bad_stop));
        }
        if (auto coarse = config::detail::coarse_time_step(planned))
        {
            findings.push_back(std::move(*coarse));
        }
        if (has_blocking_finding(findings, request.strict))
        {
            return finish_rejected(std::move(findings));
        }
        initial_timing = std::move(planned);

        if (vehicle_config != nullptr)
        {
            // Keep all participant definitions and their original batch enabled flags untouched.
            run_fixed_config = *vehicle_config;
        }
        else
        {
            // Standalone initial Start without vehicle: Run fixes the derived virtual bus table
            // with an empty registered participant list (unregistered provenance is tracked by 07).
            config::SimulationConfig standalone_config;
            standalone_config.networks = eval.effective_buses;
            run_fixed_config = std::move(standalone_config);
        }
    }

    if (has_blocking_finding(findings, request.strict))
    {
        return finish_rejected(std::move(findings));
    }

    // 10. Assemble self-contained PreparedIndividualPeer for 07.
    PreparedIndividualPeer prepared;
    prepared.is_registered = eligibility.is_registered;
    if (!eligibility.is_registered)
    {
        config::detail::UnregisteredPeerOrigin origin;
        origin.name = target_name;
        origin.resolved_path = std::move(peer_resolved_path);
        origin.sha256 = std::move(peer_sha256);
        origin.definition = std::move(*unregistered_participant);
        prepared.unregistered_origin = std::move(origin);
    }
    prepared.effective_participant = std::move(*eval.effective_participant);
    prepared.result = std::move(described.result);
    prepared.executable_identity = std::move(*described.identity_after);
    prepared.resolved_assignments = std::move(eval.resolved_assignments);
    prepared.effective_buses = std::move(eval.effective_buses);
    prepared.mapped_variables = std::move(mapped);
    if (!request.initial_inputs.empty())
    {
        InitialInputsHandoff handoff;
        handoff.target_name = prepared.effective_participant.name;
        handoff.writes = request.initial_inputs;
        prepared.initial_inputs = std::move(handoff);
    }
    prepared.sample_every_step = request.sample_every_step;
    prepared.is_initial_run = !has_run;
    prepared.run_fixed_config = std::move(run_fixed_config);
    prepared.run_participant_base = default_base;
    prepared.initial_timing = std::move(initial_timing);
    prepared.file_sha256 = std::move(file_sha256);
    prepared.peer_files = std::move(peer_files);
    prepared.inputs_sha256 = std::move(inputs_sha256);
    prepared.strict = request.strict;
    prepared.launcher_version = launcher_ver;
    prepared.required_features = cfg_target.required_features;

    config::sort_findings(findings);
    IndividualStartPreparation out;
    out.status = IndividualStartStatus::Ready;
    out.resolved_assignments = prepared.resolved_assignments;
    out.prepared = std::move(prepared);
    out.findings = std::move(findings);
    return out;
}

} // namespace

std::optional<config::ParticipantConfig> read_approved_peer(
    const std::string& resolved_path, const std::string& sha256, std::vector<config::Finding>& findings)
{
    if (!process::path_from_utf8(resolved_path).is_absolute() || resolved_path.find('\0') != std::string::npos ||
        sha256.size() != 64 || sha256.find_first_not_of("0123456789abcdef") != std::string::npos)
    {
        add_error(findings, "peer-version-mismatch", "select an approved absolute path and SHA-256");
        return std::nullopt;
    }
    std::string path;
    std::string digest;
    return read_peer_definition(resolved_path, resolved_path, sha256, path, digest, findings);
}

IndividualStartPreparation prepare_individual_start(const IndividualStartRequest& request,
                                                    const IndividualStartOptions& options)
{
    return prepare_start(request, options, /*mid_run=*/false);
}

IndividualRevalidationResult revalidate_prepared_individual_start(const PreparedIndividualPeer& prepared,
                                                                  const IndividualRevalidationContext& ctx)
{
    IndividualRevalidationResult out;
    const auto fail = [&out]() -> IndividualRevalidationResult {
        config::sort_findings(out.findings);
        out.ok = false;
        return out;
    };

    const std::string& target_name = prepared.effective_participant.name;

    // 1. Manager, Run identity, and stop state.
    if (!ctx.expected_manager_id.empty() && ctx.expected_manager_id != ctx.current_manager_id)
    {
        add_error(out.findings, "manager-changed",
                  "the launcher manager changed before spawning '" + target_name + "'", 0, target_name);
        return fail();
    }
    if (ctx.expected_run_id != ctx.current_run_id)
    {
        add_error(out.findings, "run-changed",
                  "the active Run changed before spawning '" + target_name + "'", 0, target_name);
        return fail();
    }
    if (ctx.run_stopping)
    {
        add_error(out.findings, "run-stopping",
                  "the active Run is stopping; cancelled spawning '" + target_name + "'", 0, target_name);
        return fail();
    }

    const bool has_run = ctx.current_run_id.has_value();

    // 2. Re-check target eligibility, pure-SIL Run invariants, and latest same-name occupancy.
    IndividualStartContext cfg_ctx;
    cfg_ctx.vehicle_config = ctx.vehicle_config;
    cfg_ctx.has_run = has_run;
    cfg_ctx.occupants = ctx.occupants;
    cfg_ctx.unregistered_history = ctx.unregistered_history;
    cfg_ctx.outside = ctx.outside;
    cfg_ctx.generated_bridges = ctx.generated_bridges;
    cfg_ctx.time_lock_realtime = ctx.time_lock_realtime;
    cfg_ctx.detailed_can = ctx.detailed_can;
    cfg_ctx.strict = prepared.strict;
    cfg_ctx.has_fixed_scenario = ctx.has_fixed_scenario;
    cfg_ctx.scenario_running = ctx.scenario_running;
    cfg_ctx.has_external_registry = ctx.has_external_registry;
    cfg_ctx.has_faults = ctx.has_faults;
    cfg_ctx.launcher_version = prepared.launcher_version;

    IndividualStartTarget cfg_target;
    cfg_target.name = target_name;
    if (!prepared.is_registered)
    {
        cfg_target.unregistered = &prepared.effective_participant;
        if (prepared.unregistered_origin)
        {
            const auto& origin = *prepared.unregistered_origin;
            cfg_target.unregistered_resolved_path = origin.resolved_path;
            if (prepared.verify_origin_file)
            {
                std::string problem;
                const auto read = peer_files_in_directory(std::filesystem::path{});
                const auto doc = read(origin.resolved_path, problem);
                if (!doc || canonical_inputs_path(doc->resolved_path) != origin.resolved_path ||
                    sha256_hex(doc->text) != origin.sha256)
                {
                    add_error(out.findings, "peer-version-mismatch", "the selected peer file changed before launch");
                    return fail();
                }
            }
            // Another Start may have fixed this path while we were describing the executable.
            // The name-based eligibility check alone cannot detect a rename or a new revision.
            for (const auto& fixed : ctx.unregistered_history)
            {
                if (fixed.resolved_path == origin.resolved_path &&
                    (fixed.name != target_name || fixed.sha256 != origin.sha256))
                {
                    add_error(out.findings, "peer-version-mismatch",
                              "another version of this peer definition was accepted in the active Run",
                              0, target_name, origin.resolved_path);
                    return fail();
                }
            }
        }
    }
    cfg_target.explicit_assignments = prepared.resolved_assignments;
    cfg_target.has_initial_inputs = prepared.initial_inputs.has_value();
    cfg_target.required_features = prepared.required_features;

    config::detail::TargetEligibility eligibility = config::detail::check_individual_target_eligibility(cfg_ctx, cfg_target);
    for (Finding& f : eligibility.findings)
    {
        out.findings.push_back(std::move(f));
    }
    if (!eligibility.ok())
    {
        return fail();
    }

    // 3. Re-verify bus conflicts against latest occupancy under the FIXED resolved_assignments
    // (never re-selecting another bus if a conflict or change occurred) BEFORE the final
    // executable/path/working-directory verification.
    if (ctx.on_bus_evaluation)
    {
        ctx.on_bus_evaluation();
    }
    const config::ParticipantConfig& base_candidate =
        prepared.is_registered ? *eligibility.candidate : prepared.effective_participant;
    IndividualStartEvaluation eval = config::detail::evaluate_individual_start(
        cfg_ctx, cfg_target, base_candidate, prepared.is_registered, prepared.result);
    for (Finding& f : eval.findings)
    {
        out.findings.push_back(std::move(f));
    }
    if (eval.status != IndividualStartStatus::Ready || eval.resolved_assignments != prepared.resolved_assignments)
    {
        if (!has_blocking_finding(out.findings, prepared.strict))
        {
            add_error(out.findings, "bus-assignment-changed",
                      "participant '" + target_name +
                          "': bus assignment is no longer valid against current Run occupancy; confirm and start again",
                      prepared.effective_participant.line, target_name);
        }
        return fail();
    }

    // 4. Final verification right before child spawn: re-resolve executable path, runnable status,
    // canonical working directory, and ExecutableIdentity (catches replacements during bus checks
    // and same-size/same-mtime swaps without extra --describe or relative/symlink base false positives).
    const std::filesystem::path raw_base =
        !ctx.default_base.empty() ? ctx.default_base : prepared.run_participant_base;
    const std::string default_working_dir = canonical_directory_utf8(raw_base);
    const std::filesystem::path base_dir =
        default_working_dir.empty() ? raw_base : process::path_from_utf8(default_working_dir);
    const PreparedSingleDescribe rechecked =
        prepare_participant_describe(prepared.effective_participant, base_dir, default_working_dir);
    if (!rechecked.should_describe)
    {
        if (rechecked.finding)
        {
            out.findings.push_back(*rechecked.finding);
        }
        else
        {
            add_error(out.findings, "executable-changed",
                      "participant '" + target_name + "': target executable is no longer runnable before launch",
                      prepared.effective_participant.command_line, target_name);
        }
        return fail();
    }
    if (rechecked.working_directory != prepared.executable_identity.working_directory)
    {
        add_error(out.findings, "executable-changed",
                  "participant '" + target_name +
                      "': working directory changed before launch: prepare again",
                  prepared.effective_participant.command_line, target_name);
        return fail();
    }
    if (!same_launch_executable_path(rechecked.result.executable, prepared.result.executable))
    {
        add_error(out.findings, "executable-changed",
                  "participant '" + target_name + "': executable '" +
                      process::shown_path(prepared.result.executable) +
                      "' changed to '" + process::shown_path(rechecked.result.executable) +
                      "' before launch: prepare and start again",
                  prepared.effective_participant.command_line, target_name);
        return fail();
    }
    std::string id_error;
    const std::optional<ExecutableIdentity> now_id =
        capture_executable_identity(rechecked.result.executable, rechecked.working_directory, &id_error);
    if (!now_id || *now_id != prepared.executable_identity)
    {
        add_error(out.findings, "executable-changed",
                  "participant '" + target_name + "': executable '" +
                      process::shown_path(rechecked.result.executable) +
                      "' changed before launch" +
                      (id_error.empty() ? std::string{} : " (" + id_error + ")") + ": prepare and start again",
                  prepared.effective_participant.command_line, target_name);
        return fail();
    }

    config::sort_findings(out.findings);
    out.ok = true;
    return out;
}

IndividualStartPreparation prepare_mid_run_individual_start(IndividualStartRequest request,
                                                            const IndividualStartOptions& options)
{
    if (!request.unregistered_peer_path.empty())
    {
        std::vector<Finding> findings;
        if (!request.current_run_id || request.current_run_id->empty() || !request.run_config)
        {
            add_error(findings, "run-changed", "adding a peer definition requires an active Run and its bus table");
        }
        else if (!request.request_choices)
        {
            const auto& buses = request.run_config->networks;
            const auto selects_can = [&](const config::detail::BusAssignment& assignment) {
                const auto bus = std::ranges::find(buses, assignment.simulation_bus, &config::NetworkConfig::name);
                return bus != buses.end() && bus->valid && bus->kind == NetworkKind::Can;
            };
            if (std::ranges::none_of(request.explicit_assignments, selects_can))
            {
                add_error(findings, "bus-selection-required", "select an existing CAN bus in the active Run");
            }
        }
        if (!findings.empty())
        {
            return finish_rejected(std::move(findings));
        }
    }
    if (std::find(request.required_features.begin(), request.required_features.end(),
                  ecu_executable::kFeatureAutonomousLateJoin) == request.required_features.end())
    {
        request.required_features.emplace_back(ecu_executable::kFeatureAutonomousLateJoin);
    }
    auto result = prepare_start(request, options, /*mid_run=*/true);
    if (result.ready() && !result.prepared->is_registered)
    {
        if (request.expected_selection &&
            !std::ranges::is_permutation(result.resolved_assignments, request.explicit_assignments))
        {
            std::vector<Finding> findings;
            add_error(findings, "selection-stale", "the live ports changed; choose a bus for every port again");
            return finish_rejected(std::move(findings));
        }
        // Runner commits this obligation only after the new process has joined. Keep the
        // standalone source definition and the vehicle's batch membership unchanged.
        result.prepared->effective_participant.required = true;
    }
    return result;
}

runner::PeerStartRequest make_mid_run_peer_start_request(
    PreparedIndividualPeer prepared,
    std::function<IndividualRevalidationContext()> context_provider,
    std::function<void(const runner::PeerStartDecision&)> on_decision,
    std::function<void(const runner::PeerStartOutcome&)> on_complete)
{
    runner::PeerStartRequest req;
    req.participant = prepared.effective_participant.name;
    req.unregistered_origin = prepared.unregistered_origin;
    req.effective_participant = prepared.effective_participant;
    req.result = prepared.result;
    req.working_directory = prepared.executable_identity.working_directory;
    req.mapped_variables = prepared.mapped_variables;
    if (prepared.initial_inputs)
    {
        if (auto writes = prepared.initial_inputs->take_once())
        {
            req.initial_inputs = std::move(*writes);
        }
    }
    req.sample_every_step = prepared.sample_every_step;
    if (context_provider)
    {
        auto shared_prepared = std::make_shared<PreparedIndividualPeer>(std::move(prepared));
        req.before_spawn = [shared_prepared = std::move(shared_prepared),
                            context_provider = std::move(context_provider)]() -> runner::PeerStartRevalidation {
            IndividualRevalidationResult reval =
                revalidate_prepared_individual_start(*shared_prepared, context_provider());
            runner::PeerStartRevalidation out;
            out.ok = reval.ok;
            if (!reval.ok && !reval.findings.empty())
            {
                out.detail = reval.findings.front().message;
            }
            out.findings = std::move(reval.findings);
            return out;
        };
    }
    req.on_decision = std::move(on_decision);
    req.on_complete = std::move(on_complete);
    return req;
}

MidRunPeerContext make_mid_run_peer_context(const runner::RunPlan& plan, std::string run_id)
{
    MidRunPeerContext ctx;
    ctx.run_fixed_config = plan.run_fixed_config();
    ctx.run_participant_base = plan.base;
    ctx.run_id = run_id.empty() ? std::string("run") : std::move(run_id);
    ctx.outside.reserve(plan.check.outside.size());
    for (const config::NetworkOutside& o : plan.check.outside)
    {
        ctx.outside.push_back(o.network);
    }
    ctx.time_lock_realtime = plan.check.time_lock.locked;
    ctx.detailed_can = plan.detailed_can;
    for (std::size_t slot = 0; slot < plan.members.size(); ++slot)
    {
        if (!plan.members[slot].outside.has_value())
        {
            continue;
        }
        const config::NetworkOutside& o = *plan.members[slot].outside;
        config::detail::GeneratedBridgeProvenance gb;
        gb.slot = slot;
        gb.network = o.network;
        const auto net_it = std::find_if(ctx.run_fixed_config.networks.begin(), ctx.run_fixed_config.networks.end(),
                                         [&o](const config::NetworkConfig& n) { return n.name == o.network; });
        if (net_it != ctx.run_fixed_config.networks.end())
        {
            gb.network_kind = net_it->kind;
        }
        gb.participant = o.participant;
        gb.tool = o.tool;
        gb.tool_path = o.tool_path;
        gb.target = o.target;
        if (o.arguments)
        {
            gb.arguments = *o.arguments;
        }
        gb.resolved_device = o.resolved_device;
        ctx.generated_bridges.push_back(std::move(gb));
    }
    ctx.has_fixed_scenario = plan.scenario() != nullptr;
    ctx.has_external_registry = !plan.external_registry_uri.empty();
    ctx.has_faults = !plan.faults.empty();
    ctx.allow_scenarios = plan.allow_scenarios;
    ctx.sample_every_step_all = plan.sample_every_step_all;
    const auto& participants = plan.config().participants;
    for (std::size_t i = 0; i < participants.size() && i < plan.members.size(); ++i)
    {
        ctx.member_sample_every_step[participants[i].name] = plan.members[i].sample_every_step;
    }
    ctx.recorded_variables = plan.recorded_variables;
    ctx.has_timeline = !plan.timeline.empty();
    ctx.strict = plan.strict;
    return ctx;
}

bool should_sample_every_step_for_peer(const MidRunPeerContext& ctx, std::string_view peer_name)
{
    if (ctx.allow_scenarios || ctx.sample_every_step_all)
    {
        return true;
    }
    if (const auto it = ctx.member_sample_every_step.find(std::string(peer_name));
        it != ctx.member_sample_every_step.end() && it->second)
    {
        return true;
    }
    if (ctx.has_timeline)
    {
        return std::any_of(ctx.recorded_variables.begin(), ctx.recorded_variables.end(),
                           [peer_name](const scenario::RecordedVariable& rv) { return rv.participant == peer_name; });
    }
    return false;
}

namespace {

constexpr auto kPeerOpWaitSlice = std::chrono::milliseconds(200);

struct WaitSignal
{
    std::mutex mutex;
    std::condition_variable cv;
    bool woken_by_detach = false;
};

template <typename Outcome>
struct PendingPeerOp
{
    std::shared_ptr<WaitSignal> signal = std::make_shared<WaitSignal>();
    bool done = false;
    Outcome outcome{};
};

/// Leaf-locked shared state gating short RunControls accesses behind active_controls_calls_ so
/// detach() completes without blocking on `--describe` or `on_complete` waits.
class PeerControlState
{
public:
    explicit PeerControlState(runner::RunControls& controls) : controls_(&controls) {}

    struct ControlsLease
    {
        PeerControlState* state = nullptr;
        runner::RunControls* controls = nullptr;

        ControlsLease() = default;
        ControlsLease(PeerControlState* s, runner::RunControls* c) : state(s), controls(c) {}
        ControlsLease(const ControlsLease&) = delete;
        ControlsLease& operator=(const ControlsLease&) = delete;
        ControlsLease(ControlsLease&& other) noexcept :
          state(std::exchange(other.state, nullptr)), controls(std::exchange(other.controls, nullptr))
        {
        }
        ControlsLease& operator=(ControlsLease&& other) noexcept
        {
            if (this != &other)
            {
                release();
                state = std::exchange(other.state, nullptr);
                controls = std::exchange(other.controls, nullptr);
            }
            return *this;
        }
        ~ControlsLease() { release(); }

        explicit operator bool() const noexcept { return controls != nullptr; }

        void release() noexcept
        {
            if (state != nullptr)
            {
                state->release_controls();
                state = nullptr;
                controls = nullptr;
            }
        }
    };

    [[nodiscard]] ControlsLease acquire_controls()
    {
        const std::lock_guard lock(mutex_);
        if (detached_ || controls_ == nullptr)
        {
            return {};
        }
        ++active_controls_calls_;
        return ControlsLease{this, controls_};
    }

    [[nodiscard]] bool register_waiter(const std::shared_ptr<WaitSignal>& sig)
    {
        const std::lock_guard lock(mutex_);
        waiters_.erase(std::remove_if(waiters_.begin(), waiters_.end(),
                                      [](const std::weak_ptr<WaitSignal>& w) { return w.expired(); }),
                       waiters_.end());
        if (detached_)
        {
            return false;
        }
        waiters_.push_back(sig);
        return true;
    }

    [[nodiscard]] bool is_detached() const noexcept
    {
        return detached_atomic_.load(std::memory_order_acquire);
    }

    void detach()
    {
        std::vector<std::weak_ptr<WaitSignal>> to_wake;
        {
            std::unique_lock lock(mutex_);
            detached_ = true;
            detached_atomic_.store(true, std::memory_order_release);
            controls_ = nullptr;
            detach_cv_.wait(lock, [this] { return active_controls_calls_ == 0; });
            to_wake = std::move(waiters_);
            waiters_.clear();
        }
        // Wake all waiting RPCs strictly outside PeerControlState::mutex_ to keep every lock leaf-only.
        for (const auto& weak : to_wake)
        {
            if (auto sig = weak.lock())
            {
                {
                    const std::lock_guard sig_lock(sig->mutex);
                    sig->woken_by_detach = true;
                }
                sig->cv.notify_all();
            }
        }
    }

private:
    void release_controls() noexcept
    {
        const std::lock_guard lock(mutex_);
        if (active_controls_calls_ > 0)
        {
            --active_controls_calls_;
        }
        if (active_controls_calls_ == 0 && detached_)
        {
            detach_cv_.notify_all();
        }
    }

    std::mutex mutex_;
    std::condition_variable detach_cv_;
    bool detached_ = false;
    std::atomic<bool> detached_atomic_{false};
    runner::RunControls* controls_ = nullptr;
    std::size_t active_controls_calls_ = 0;
    std::vector<std::weak_ptr<WaitSignal>> waiters_{};
};

std::string first_finding_code(const std::vector<config::Finding>& findings, bool strict, const char* fallback)
{
    for (const config::Finding& f : findings)
    {
        if (f.severity == config::Severity::Error || (strict && f.severity == config::Severity::Warning))
        {
            return f.code.empty() ? std::string(fallback) : f.code;
        }
    }
    return std::string(fallback);
}

std::string first_finding_message(const std::vector<config::Finding>& findings, bool strict, const std::string& fallback)
{
    for (const config::Finding& f : findings)
    {
        if (f.severity == config::Severity::Error || (strict && f.severity == config::Severity::Warning))
        {
            if (!f.message.empty())
            {
                return f.message;
            }
        }
    }
    return fallback;
}

bool is_invalid_argument_finding_code(std::string_view code) noexcept
{
    return code == "usage" || code.rfind("initial-input-", 0) == 0;
}

/// Normalizes preparation/revalidation finding codes for registered peer-control RPCs so active
/// duplicate-start rejections consistently report "already-active" across pre-describe,
/// revalidation, and runner intake paths.
std::string normalize_peer_control_reason(std::string code)
{
    if (code == "name-conflict")
    {
        return "already-active";
    }
    return code;
}

/// Converts a slot-preserving snapshot from ActiveOccupantsTable into a compact occupant list
/// while retaining each entry's authoritative table slot index (`occ.slot = idx`) so standby or
/// reaped empty slots never shift generated bridge slot indices.
std::vector<config::detail::ActiveOccupant> flatten_occupant_slots(
    const std::vector<std::optional<config::detail::ActiveOccupant>>& slots)
{
    std::vector<config::detail::ActiveOccupant> out;
    out.reserve(slots.size());
    for (std::size_t idx = 0; idx < slots.size(); ++idx)
    {
        if (slots[idx].has_value())
        {
            config::detail::ActiveOccupant occ = *slots[idx];
            occ.slot = idx;
            out.push_back(std::move(occ));
        }
    }
    return out;
}

PeerControlStartOutcome map_start_outcome(const runner::PeerStartOutcome& out, bool strict)
{
    PeerControlStartOutcome res;
    switch (out.completion)
    {
    case runner::PeerStartCompletion::Started:
        res.status = PeerControlStatus::Ok;
        res.peer = out.decision.participant;
        res.connection_id = out.connection_id;
        res.incarnation = out.incarnation;
        return res;
    case runner::PeerStartCompletion::HandedOver:
        res.status = PeerControlStatus::Refused;
        res.reason = "handed-over";
        res.message = out.detail.empty() ? std::string("global shutdown took over mid-run peer start") : out.detail;
        return res;
    case runner::PeerStartCompletion::Failed:
        res.status = PeerControlStatus::Refused;
        res.reason = out.reap_unconfirmed ? "peer-start-reap-unconfirmed" : "peer-start-failed";
        res.message = out.detail.empty() ? std::string("mid-run peer start failed") : out.detail;
        return res;
    case runner::PeerStartCompletion::Rejected:
        break;
    }

    const std::string detail = !out.detail.empty()
                                   ? out.detail
                                   : (!out.decision.detail.empty() ? out.decision.detail
                                                                   : std::string("mid-run peer start was rejected"));
    switch (out.decision.rejection)
    {
    case runner::PeerStartRejection::NotRunning:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "not-running", detail, {}, 0, {}};
    case runner::PeerStartRejection::UnsupportedRun:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "unsupported-run", detail, {}, 0, {}};
    case runner::PeerStartRejection::Busy:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "peer-op-busy", detail, {}, 0, {}};
    case runner::PeerStartRejection::ScenarioRunning:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "scenario-running", detail, {}, 0, {}};
    case runner::PeerStartRejection::InvalidRequest:
        return PeerControlStartOutcome{PeerControlStatus::InvalidArgument, {}, detail, {}, 0, {}};
    case runner::PeerStartRejection::UnknownParticipant:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "unknown-participant", detail, {}, 0, {}};
    case runner::PeerStartRejection::AlreadyActive:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "already-active", detail, {}, 0, {}};
    case runner::PeerStartRejection::UnsupportedTarget:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "unsupported-target", detail, {}, 0, {}};
    case runner::PeerStartRejection::RevalidationFailed:
        return PeerControlStartOutcome{
            PeerControlStatus::Refused,
            normalize_peer_control_reason(first_finding_code(out.decision.findings, strict, "revalidation-failed")),
            first_finding_message(out.decision.findings, strict, detail),
            {},
            0,
            {}};
    case runner::PeerStartRejection::PrecedingFault:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "preceding-fault", detail, {}, 0, {}};
    case runner::PeerStartRejection::None:
        return PeerControlStartOutcome{PeerControlStatus::Refused, "peer-start-rejected", detail, {}, 0, {}};
    }
    return PeerControlStartOutcome{PeerControlStatus::Refused, "peer-start-rejected", detail, {}, 0, {}};
}

PeerControlStopOutcome map_stop_outcome(const runner::PeerStopOutcome& out)
{
    PeerControlStopOutcome res;
    switch (out.completion)
    {
    case runner::PeerStopCompletion::Stopped:
    case runner::PeerStopCompletion::ForcedStop:
        res.status = PeerControlStatus::Ok;
        res.peer = out.decision.participant;
        res.connection_id = out.decision.connection_id;
        res.incarnation = out.decision.incarnation;
        res.forced = out.forced || out.completion == runner::PeerStopCompletion::ForcedStop;
        return res;
    case runner::PeerStopCompletion::HandedOver:
        res.status = PeerControlStatus::Refused;
        res.reason = "handed-over";
        res.message = out.detail.empty() ? std::string("global shutdown took over individual peer stop") : out.detail;
        return res;
    case runner::PeerStopCompletion::Failed:
        res.status = PeerControlStatus::Refused;
        res.reason = "peer-stop-failed";
        res.message = out.detail.empty() ? std::string("individual peer stop failed") : out.detail;
        return res;
    case runner::PeerStopCompletion::Rejected:
        break;
    }

    const std::string detail = !out.detail.empty()
                                   ? out.detail
                                   : (!out.decision.detail.empty() ? out.decision.detail
                                                                   : std::string("individual peer stop was rejected"));
    switch (out.decision.rejection)
    {
    case runner::PeerStopRejection::PermissionDenied:
        return PeerControlStopOutcome{PeerControlStatus::PermissionDenied, "admin-required", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::NotRunning:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "not-running", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::UnsupportedRun:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "unsupported-run", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::Busy:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "peer-op-busy", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::ScenarioRunning:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "scenario-running", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::InvalidRequest:
        return PeerControlStopOutcome{PeerControlStatus::InvalidArgument, {}, detail, {}, 0, {}, false};
    case runner::PeerStopRejection::UnknownParticipant:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "unknown-participant", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::ConnectionMismatch:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "connection-mismatch", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::PrecedingFault:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "preceding-fault", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::TargetNotRunning:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "target-not-running", detail, {}, 0, {}, false};
    case runner::PeerStopRejection::None:
        return PeerControlStopOutcome{PeerControlStatus::Refused, "peer-stop-rejected", detail, {}, 0, {}, false};
    }
    return PeerControlStopOutcome{PeerControlStatus::Refused, "peer-stop-rejected", detail, {}, 0, {}, false};
}

class LaunchPeerControlOps final : public PeerControlOps
{
public:
    LaunchPeerControlOps(std::shared_ptr<const MidRunPeerContext> context,
                         std::shared_ptr<PeerControlState> state,
                         std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants,
                         IndividualStartOptions prepare_options) :
      context_(std::move(context)), state_(std::move(state)), occupants_(std::move(occupants)),
      prepare_options_(std::move(prepare_options))
    {
    }

    ~LaunchPeerControlOps() override { detach(); }

    [[nodiscard]] bool local_peer_start_available() const
    {
        const auto& config = context_->run_fixed_config;
        if (!occupants_ || context_->has_fixed_scenario || context_->has_external_registry ||
            (config.registry_uri && !config.registry_uri->empty()) || context_->has_faults || !config.faults.empty() ||
            !context_->outside.empty() || !context_->generated_bridges.empty() || context_->time_lock_realtime ||
            std::none_of(config.networks.begin(), config.networks.end(), [](const auto& network) {
                return network.valid && network.kind == NetworkKind::Can;
            }))
        {
            return false;
        }
        // No occupant-table lock or copy under the controls lease.
        for (const auto& occupant : occupants_->snapshot())
        {
            if (occupant.generated_bridge || occupant.effective_participant.role == config::ParticipantRole::Bridge)
            {
                return false;
            }
        }
        auto lease = state_->acquire_controls();
        return lease && lease.controls->peer_start_available() && !state_->is_detached();
    }

    [[nodiscard]] std::vector<std::string> accepted_local_definitions() const
    {
        std::vector<std::string> receipts;
        if (occupants_)
        {
            for (const auto& origin : occupants_->origins())
            {
                if (origin.definition)
                {
                    receipts.push_back(sha256_hex(origin.resolved_path + "\n" + origin.sha256));
                }
            }
        }
        return receipts;
    }

    PeerControlStartOutcome prepare_peer(const std::string& path, const std::string& sha256, bool saved,
                                          const PeerControlCallContext& ctx, PeerPreparation& choices) override
    {
        choices = {};
        return evaluate({}, {}, PeerControlStartRequest::ApprovedDefinition{path, sha256, {}, true},
                        ctx, &choices, saved);
    }

    PeerControlStartOutcome start_peer(const PeerControlStartRequest& request,
                                       const PeerControlCallContext& ctx) override
    {
        return evaluate(request.peer, request.initial_inputs, request.approved_definition, ctx, nullptr, false);
    }

private:
    struct Selection
    {
        SelectionPrerequisite expected;
        PeerPreparation choices;
        bool saved;
    };
    // One outstanding selection per origin. No controls lease or lock across discovery.
    std::mutex selections_mutex_;
    std::map<std::string, Selection> selections_;
    std::uint64_t next_selection_ = 0;
    const std::string selection_scope_ = [] {
        std::random_device random;
        return std::to_string(random()) + "/" + std::to_string(random()) + "/";
    }();

    PeerControlStartOutcome evaluate(const std::string& peer, const std::vector<control::Write>& initial_inputs,
                                     const std::optional<PeerControlStartRequest::ApprovedDefinition>& definition,
                                     const PeerControlCallContext& ctx, PeerPreparation* choices, bool saved)
    {
        const auto cancelled = []() {
            return PeerControlStartOutcome{PeerControlStatus::Cancelled, {}, "peer start was cancelled", {}, 0, {}};
        };
        const auto timed_out = []() {
            return PeerControlStartOutcome{
                PeerControlStatus::TimedOut, {}, "peer start did not finish in time", {}, 0, {}};
        };
        const auto refused = [](std::string reason, std::string message) {
            return PeerControlStartOutcome{
                PeerControlStatus::Refused, std::move(reason), std::move(message), {}, 0, {}};
        };

        if (ctx.cancelled())
        {
            return cancelled();
        }
        if (std::chrono::steady_clock::now() >= ctx.deadline)
        {
            return timed_out();
        }

        // Fast pre-describe checks under a short ControlsLease (never held across --describe).
        bool scenario_running = false;
        {
            auto lease = state_->acquire_controls();
            if (!lease)
            {
                return refused("not-running", "the simulation is no longer active");
            }
            if (lease.controls->stops().requested() || lease.controls->phase() != runner::Phase::Running)
            {
                return refused("not-running", "the simulation is not running or a global stop has been requested");
            }
            if (const auto wr = lease.controls->write_refusal())
            {
                return refused(wr->reason.empty() ? std::string("scenario-running") : wr->reason, wr->message);
            }
            if (lease.controls->peer_op_busy())
            {
                return refused("peer-op-busy", "another individual peer operation is already in progress");
            }
            if (const auto ended = lease.controls->time().ended_refusal("start_peer"))
            {
                return refused("not-running", ended->message);
            }
            runner::ControlStage control_stage = runner::ControlStage::Detached;
            bool control_stop_requested = false;
            lease.controls->time().look([&](const runner::TimeFacts& facts) {
                control_stage = facts.situation.stage;
                control_stop_requested = facts.situation.stop_requested;
                scenario_running = (facts.situation.scenario && !facts.situation.handed_over) ||
                                   facts.situation.dynamic_scenario_running;
            });
            if (control_stop_requested || control_stage != runner::ControlStage::Attached)
            {
                return refused("not-running", "the simulation is not running or a global stop has been requested");
            }
        }

        // Snapshot occupants outside any RunControls access. Fail closed when occupant tracking
        // is unavailable so start_peer never proceeds with an empty snapshot.
        if (!occupants_)
        {
            return refused("occupancy-unknown", "active occupants tracking is unavailable for this run");
        }
        const std::vector<config::detail::ActiveOccupant> initial_occupants =
            flatten_occupant_slots(occupants_->snapshot_slots());

        const auto before_describe = std::chrono::steady_clock::now();
        if (ctx.cancelled())
        {
            return cancelled();
        }
        if (state_->is_detached())
        {
            return refused("not-running", "the simulation is no longer active");
        }
        if (before_describe >= ctx.deadline)
        {
            return timed_out();
        }
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(ctx.deadline - before_describe);

        IndividualStartRequest prep_req;
        prep_req.expected_run_id = context_->run_id;
        prep_req.current_run_id = context_->run_id;
        prep_req.run_config = &context_->run_fixed_config;
        prep_req.run_participant_base = context_->run_participant_base;
        prep_req.occupants = initial_occupants;
        prep_req.outside = context_->outside;
        prep_req.generated_bridges = context_->generated_bridges;
        prep_req.time_lock_realtime = context_->time_lock_realtime;
        prep_req.detailed_can = context_->detailed_can;
        prep_req.has_fixed_scenario = context_->has_fixed_scenario;
        prep_req.scenario_running = scenario_running;
        prep_req.has_external_registry = context_->has_external_registry;
        prep_req.has_faults = context_->has_faults;
        std::vector<config::detail::UnregisteredPeerOrigin> origins;
        if (definition)
        {
            const auto& approved = *definition;
            prep_req.authorized = approved.authorized;
            if ((!choices && peer.empty()) || approved.resolved_path.empty() || approved.sha256.empty())
            {
                return refused("peer-version-mismatch", "an approved peer name, path and version are required");
            }
            origins = occupants_->origins();
            prep_req.unregistered_history = origins;
            if (!choices)
            {
                prep_req.expected_peer_name = peer;
            }
            prep_req.request_choices = choices != nullptr;
            if (choices || !approved.selection_id.empty())
            {
                if (!approved.authorized || !local_peer_start_available())
                {
                    return refused("not-authorized", "this run cannot accept a local definition");
                }
                if (!choices)
                {
                    const std::lock_guard lock(selections_mutex_);
                    auto it = selections_.find(approved.resolved_path);
                    if (it == selections_.end() || it->second.choices.selection_id != approved.selection_id)
                    {
                        return refused("selection-stale", "prepare this definition again");
                    }
                    Selection selection = std::move(it->second);
                    selections_.erase(it);
                    saved = selection.saved;
                    prep_req.expected_selection = std::move(selection.expected);
                    const auto& ports = selection.choices.ports;
                    if (approved.assignments.size() != ports.size() ||
                        !std::ranges::all_of(ports, [&](const auto& port) {
                            return std::ranges::any_of(approved.assignments, [&](const auto& assignment) {
                                return port.executable_port == assignment.executable_port &&
                                       std::ranges::find(port.candidate_buses, assignment.simulation_bus) !=
                                           port.candidate_buses.end();
                            });
                        }))
                    {
                        return refused("bus-selection-required", "choose a listed bus for every port");
                    }
                }
                const bool fixed = std::ranges::any_of(origins, [&](const auto& origin) {
                    return origin.resolved_path == approved.resolved_path && origin.definition.has_value();
                });
                if (saved != fixed)
                {
                    return refused("peer-version-mismatch", "select the original definition for this run");
                }
                prep_req.may_describe = [&] {
                    return !ctx.cancelled() && std::chrono::steady_clock::now() < ctx.deadline &&
                           local_peer_start_available();
                };
            }
            prep_req.unregistered_peer_path = approved.resolved_path;
            prep_req.expected_peer_resolved_path = approved.resolved_path;
            prep_req.expected_peer_sha256 = approved.sha256;
            prep_req.explicit_assignments = approved.assignments;
        }
        else
        {
            prep_req.registered_name = peer;
        }
        prep_req.initial_inputs = initial_inputs;
        prep_req.sample_every_step = should_sample_every_step_for_peer(*context_, peer);
        prep_req.strict = context_->strict;
        prep_req.describe_timeout =
            std::min(context_->describe_timeout, std::max(remaining, std::chrono::milliseconds(1)));

        IndividualStartPreparation prep = prepare_mid_run_individual_start(std::move(prep_req), prepare_options_);

        // Re-check cancellation, detach, and deadline right after --describe before submitting
        // anything to RunControls (guarantees 0 spawns on timeout, cancel, or shutdown).
        if (ctx.cancelled())
        {
            return cancelled();
        }
        if (state_->is_detached())
        {
            return refused("not-running", "the simulation is no longer active");
        }
        if (std::chrono::steady_clock::now() >= ctx.deadline)
        {
            return timed_out();
        }

        if (choices && prep.selection_prerequisite)
        {
            {
                auto lease = state_->acquire_controls();
                if (!lease)
                {
                    return refused("not-running", "the simulation is no longer active");
                }
                if (lease.controls->stops().requested() || lease.controls->phase() != runner::Phase::Running)
                {
                    return refused("not-running", "the simulation is not running or a global stop has been requested");
                }
                if (const auto wr = lease.controls->write_refusal())
                {
                    return refused(wr->reason.empty() ? std::string("scenario-running") : wr->reason, wr->message);
                }
                if (const auto ended = lease.controls->time().ended_refusal("start_peer"))
                {
                    return refused("not-running", ended->message);
                }
                runner::ControlStage control_stage = runner::ControlStage::Detached;
                bool control_stop_requested = false;
                bool post_scenario_running = false;
                lease.controls->time().look([&](const runner::TimeFacts& facts) {
                    control_stage = facts.situation.stage;
                    control_stop_requested = facts.situation.stop_requested;
                    post_scenario_running = (facts.situation.scenario && !facts.situation.handed_over) ||
                                            facts.situation.dynamic_scenario_running;
                });
                if (control_stop_requested || control_stage != runner::ControlStage::Attached)
                {
                    return refused("not-running", "the simulation is not running or a global stop has been requested");
                }
                if (post_scenario_running)
                {
                    return refused("scenario-running",
                                   "cannot start an individual participant while a scenario is running");
                }
                if (lease.controls->peer_op_busy())
                {
                    return refused("peer-op-busy", "another individual peer operation is already in progress");
                }
            }
            if (!local_peer_start_available())
            {
                return refused("not-running", "the selected run cannot accept a peer");
            }
            const auto& buses = context_->run_fixed_config.networks;
            for (const auto& assignment : prep.resolved_assignments)
            {
                const auto bus = std::ranges::find(buses, assignment.simulation_bus, &config::NetworkConfig::name);
                if (bus == buses.end() || bus->kind != NetworkKind::Can || !bus->valid)
                {
                    return refused("no-compatible-bus", "only virtual CAN ports are supported");
                }
                choices->ports.push_back({assignment.executable_port, NetworkKind::Can, {assignment.simulation_bus}});
            }
            for (auto& port : prep.pending_choices)
            {
                if (port.kind != NetworkKind::Can)
                {
                    return refused("no-compatible-bus", "only virtual CAN ports are supported");
                }
                choices->ports.push_back(std::move(port));
            }
            if (choices->ports.empty())
            {
                return refused("no-compatible-bus", "a diagnostic requires a CAN port");
            }
            const auto& expected = *prep.selection_prerequisite;
            const std::lock_guard lock(selections_mutex_);
            if (selections_.size() >= 64 && !selections_.contains(expected.peer_resolved_path))
            {
                selections_.erase(selections_.begin());
            }
            choices->selection_id = sha256_hex(selection_scope_ + std::to_string(++next_selection_));
            selections_.insert_or_assign(expected.peer_resolved_path, Selection{expected, *choices, saved});
            return {PeerControlStatus::Ok, {}, {}, expected.target_name, 0, {}};
        }

        if (choices || !prep.ready())
        {
            const char* fallback_code =
                prep.status == config::detail::IndividualStartStatus::SelectionRequired ? "selection-required"
                                                                                        : "peer-start-rejected";
            const std::string code = first_finding_code(prep.findings, context_->strict, fallback_code);
            const std::string msg = first_finding_message(
                prep.findings, context_->strict,
                prep.status == config::detail::IndividualStartStatus::SelectionRequired
                    ? std::string("mid-run start requires explicit bus selection for peer '") + peer + "'"
                    : std::string("mid-run start rejected for peer '") + peer + "'");
            if (is_invalid_argument_finding_code(code))
            {
                return PeerControlStartOutcome{PeerControlStatus::InvalidArgument, {}, msg, {}, 0, {}};
            }
            return refused(normalize_peer_control_reason(code), msg);
        }

        auto op = std::make_shared<PendingPeerOp<runner::PeerStartOutcome>>();
        if (!state_->register_waiter(op->signal))
        {
            return refused("not-running", "the simulation is no longer active");
        }

        // The returned spans borrow both snapshots until revalidation completes,
        // even if the initiating call has already timed out.
        auto held_occupants = std::make_shared<std::vector<config::detail::ActiveOccupant>>();
        auto held_origins = definition
                                ? std::make_shared<std::vector<config::detail::UnregisteredPeerOrigin>>()
                                : nullptr;
        auto state_ptr = state_;
        auto ctx_ptr = context_;
        auto occ_table = occupants_;
        const auto abandoned = std::make_shared<std::atomic<bool>>(false);
        const bool selected = definition && !definition->selection_id.empty();
        auto context_provider = [state_ptr, ctx_ptr, occ_table, held_occupants, held_origins,
                                 abandoned, selected, deadline = ctx.deadline]() -> IndividualRevalidationContext {
            *held_occupants = flatten_occupant_slots(occ_table->snapshot_slots());
            IndividualRevalidationContext rctx;
            if (held_origins)
            {
                *held_origins = occ_table->origins();
                rctx.unregistered_history = *held_origins;
            }
            rctx.expected_run_id = ctx_ptr->run_id;
            rctx.current_run_id = ctx_ptr->run_id;
            if (auto lease = state_ptr->acquire_controls())
            {
                runner::ControlStage control_stage = runner::ControlStage::Detached;
                bool control_stop_requested = false;
                lease.controls->time().look([&](const runner::TimeFacts& facts) {
                    control_stage = facts.situation.stage;
                    control_stop_requested = facts.situation.stop_requested;
                });
                rctx.run_stopping = lease.controls->stops().requested() || control_stop_requested ||
                                    lease.controls->phase() != runner::Phase::Running ||
                                    control_stage != runner::ControlStage::Attached;
                rctx.scenario_running = lease.controls->write_refusal().has_value();
            }
            else
            {
                rctx.run_stopping = true;
            }
            if (selected && (abandoned->load() || std::chrono::steady_clock::now() >= deadline))
            {
                rctx.run_stopping = true;
            }
            rctx.has_fixed_scenario = ctx_ptr->has_fixed_scenario;
            rctx.has_external_registry = ctx_ptr->has_external_registry;
            rctx.has_faults = ctx_ptr->has_faults;
            rctx.vehicle_config = &ctx_ptr->run_fixed_config;
            rctx.default_base = ctx_ptr->run_participant_base;
            rctx.occupants = *held_occupants;
            rctx.outside = ctx_ptr->outside;
            rctx.generated_bridges = ctx_ptr->generated_bridges;
            rctx.time_lock_realtime = ctx_ptr->time_lock_realtime;
            rctx.detailed_can = ctx_ptr->detailed_can;
            return rctx;
        };

        auto on_complete = [op](const runner::PeerStartOutcome& outcome) {
            {
                const std::lock_guard lock(op->signal->mutex);
                op->outcome = outcome;
                op->done = true;
            }
            op->signal->cv.notify_all();
        };

        if (selected && !saved)
        {
            prep.prepared->verify_origin_file = true;
        }
        runner::PeerStartRequest runner_req = make_mid_run_peer_start_request(
            std::move(*prep.prepared), std::move(context_provider), {}, std::move(on_complete));

        {
            auto lease = state_->acquire_controls();
            if (!lease)
            {
                return refused("not-running", "the simulation is no longer active");
            }
            if (ctx.cancelled())
            {
                return cancelled();
            }
            if (std::chrono::steady_clock::now() >= ctx.deadline)
            {
                return timed_out();
            }
            if (lease.controls->stops().requested())
            {
                return refused("not-running", "the simulation is stopping");
            }
            static_cast<void>(lease.controls->request_peer_start(std::move(runner_req)));
        } // Release ControlsLease immediately before waiting on op->signal->cv.

        std::unique_lock lock(op->signal->mutex);
        while (!op->done)
        {
            if (ctx.cancelled())
            {
                abandoned->store(true);
                return cancelled();
            }
            if (op->signal->woken_by_detach || state_->is_detached())
            {
                return refused("not-running", "the simulation is no longer active");
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= ctx.deadline)
            {
                return timed_out();
            }
            const auto slice = std::min<std::chrono::steady_clock::duration>(kPeerOpWaitSlice, ctx.deadline - now);
            op->signal->cv.wait_for(lock, slice);
        }
        return map_start_outcome(op->outcome, context_->strict);
    }


public:
    PeerControlStopOutcome stop_peer(const PeerControlStopRequest& request,
                                     const PeerControlCallContext& ctx) override
    {
        const auto cancelled = []() {
            return PeerControlStopOutcome{
                PeerControlStatus::Cancelled, {}, "peer stop was cancelled", {}, 0, {}, false};
        };
        const auto timed_out = []() {
            return PeerControlStopOutcome{
                PeerControlStatus::TimedOut, {}, "peer stop did not finish in time", {}, 0, {}, false};
        };
        const auto refused = [](std::string reason, std::string message) {
            return PeerControlStopOutcome{
                PeerControlStatus::Refused, std::move(reason), std::move(message), {}, 0, {}, false};
        };

        if (ctx.cancelled())
        {
            return cancelled();
        }
        if (std::chrono::steady_clock::now() >= ctx.deadline)
        {
            return timed_out();
        }

        auto op = std::make_shared<PendingPeerOp<runner::PeerStopOutcome>>();
        if (!state_->register_waiter(op->signal))
        {
            return refused("not-running", "the simulation is no longer active");
        }

        runner::PeerStopRequest runner_req;
        runner_req.participant = request.peer;
        runner_req.connection_id = request.connection_id;
        runner_req.incarnation = request.incarnation;
        runner_req.allow_run_end = request.allow_run_end;
        runner_req.on_complete = [op](const runner::PeerStopOutcome& outcome) {
            {
                const std::lock_guard lock(op->signal->mutex);
                op->outcome = outcome;
                op->done = true;
            }
            op->signal->cv.notify_all();
        };

        {
            auto lease = state_->acquire_controls();
            if (!lease)
            {
                return refused("not-running", "the simulation is no longer active");
            }
            if (ctx.cancelled())
            {
                return cancelled();
            }
            if (std::chrono::steady_clock::now() >= ctx.deadline)
            {
                return timed_out();
            }
            static_cast<void>(lease.controls->request_peer_stop(std::move(runner_req)));
        } // Release ControlsLease immediately before waiting on op->signal->cv.

        std::unique_lock lock(op->signal->mutex);
        while (!op->done)
        {
            if (ctx.cancelled())
            {
                return cancelled();
            }
            if (op->signal->woken_by_detach || state_->is_detached())
            {
                return refused("not-running", "the simulation is no longer active");
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= ctx.deadline)
            {
                return timed_out();
            }
            const auto slice = std::min<std::chrono::steady_clock::duration>(kPeerOpWaitSlice, ctx.deadline - now);
            op->signal->cv.wait_for(lock, slice);
        }
        return map_stop_outcome(op->outcome);
    }

    void detach() override { state_->detach(); }

private:
    std::shared_ptr<const MidRunPeerContext> context_;
    std::shared_ptr<PeerControlState> state_;
    std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants_;
    IndividualStartOptions prepare_options_;
};

} // namespace

std::vector<std::string> accepted_local_definitions(const PeerControlOps& ops)
{
    const auto* launch = dynamic_cast<const LaunchPeerControlOps*>(&ops);
    return launch ? launch->accepted_local_definitions() : std::vector<std::string>{};
}

bool local_peer_start_available(const PeerControlOps& ops)
{
    const auto* launch = dynamic_cast<const LaunchPeerControlOps*>(&ops);
    return launch && launch->local_peer_start_available();
}

std::shared_ptr<PeerControlOps> make_launch_peer_control_ops(
    MidRunPeerContext context,
    runner::RunControls& controls,
    std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants,
    IndividualStartOptions prepare_options)
{
    return std::make_shared<LaunchPeerControlOps>(
        std::make_shared<const MidRunPeerContext>(std::move(context)),
        std::make_shared<PeerControlState>(controls),
        std::move(occupants),
        std::move(prepare_options));
}

} // namespace vehicle_sil::launch::detail
