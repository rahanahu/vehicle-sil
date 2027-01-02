// SPDX-License-Identifier: MIT
//
// check_file(): the steps of the check. Reads the configuration (config.cpp), runs --describe of
// each enabled participant (or takes its saved output: --descriptions) and reads its output
// (describe_read.cpp), compares the descriptions with the file (check_rules.cpp), reads the
// scenario (scenario.cpp). What it needs from the computer (the files, the executables and their
// output, the environment) it gets from probe.cpp, in the order of the steps; the executables only
// through Executables. The outputs are in check_format.cpp; the counts of the report in
// check_report.cpp.
#include "format/exit_codes.hpp"
#include "usecases/check_describe.hpp"
#include "usecases/local_peer.hpp"
#include "usecases/peer_start.hpp"
#include "usecases/sha256.hpp"

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/codec_loader.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/config/time_plan.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/config/detail/xl_selection.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <exception>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {

namespace {

/// The names of the networks in `outside`.
std::vector<std::string> outside_names(const std::vector<config::NetworkOutside>& outside)
{
    std::vector<std::string> names;
    for (const config::NetworkOutside& network : outside)
    {
        names.push_back(network.network);
    }
    return names;
}

/// Collects all declared CAN fault rules from configuration, scenario (if present), and run intent.
std::vector<config::FaultEntry> collect_fault_entries(const config::SimulationConfig& config,
                                                      const std::optional<scenario::ScenarioCheck>& scenario_check,
                                                      const RunIntent& intent,
                                                      const config::RequestOrigin& origin)
{
    std::vector<config::FaultEntry> out;
    for (std::size_t i = 0; i < config.faults.size(); ++i)
    {
        out.push_back(config::FaultEntry{config.faults[i], {}, i});
    }
    if (scenario_check && scenario_check->scenario)
    {
        const auto& sf = scenario_check->scenario->faults;
        for (std::size_t i = 0; i < sf.size(); ++i)
        {
            out.push_back(config::FaultEntry{sf[i], scenario_check->file, i});
        }
    }
    for (std::size_t i = 0; i < intent.faults.size(); ++i)
    {
        const std::string file =
            origin.has("faults") && !origin.file.empty() && intent.faults[i].line > 0 ? origin.file : std::string{};
        out.push_back(config::FaultEntry{intent.faults[i], file, i});
    }
    return out;
}

/// Validates explicit `samples` participant list against the checked configuration (and, when
/// `!file_only`, against the participants' `--describe` outputs).
void check_samples_selection(Checked& report, const RunIntent& intent, const config::RequestOrigin& origin,
                             bool file_only)
{
    if (!report.config || intent.samples.mode != SamplesSelection::Mode::Participants)
    {
        return;
    }
    const std::string samples_ref = origin.named("samples", "samples", "samples");
    std::vector<std::string> all_names;
    all_names.reserve(report.config->participants.size());
    for (const config::ParticipantConfig& p : report.config->participants)
    {
        all_names.push_back(p.name);
    }
    std::vector<std::string> seen_names;
    seen_names.reserve(intent.samples.participants.size());
    for (const std::string& name : intent.samples.participants)
    {
        if (std::find(seen_names.begin(), seen_names.end(), name) != seen_names.end())
        {
            continue;
        }
        seen_names.push_back(name);
        const auto it = std::find_if(report.config->participants.begin(), report.config->participants.end(),
                                     [&name](const config::ParticipantConfig& p) { return p.name == name; });
        if (it == report.config->participants.end())
        {
            const std::string guess = config::detail::closest(name, all_names);
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unknown-participant",
                samples_ref + ": unknown participant '" + name + "'" +
                    (guess.empty() ? (all_names.empty() ? std::string(": the configuration has no participants")
                                                        : ": its participants are " + config::detail::join(all_names))
                                   : " (did you mean '" + guess + "'?)"),
                0, "", ""});
            continue;
        }
        const std::size_t idx = static_cast<std::size_t>(it - report.config->participants.begin());
        const config::ParticipantConfig& p = *it;
        if (!p.enabled)
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-disabled-participant",
                samples_ref + ": participant '" + name +
                    "' is disabled in this run and cannot be selected for every-step sampling",
                p.line, p.name, ""});
            continue;
        }
        if (!p.describe)
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name +
                    "' has describe: false, so the launcher cannot verify or pass --sample-every-step",
                p.line, p.name, ""});
            continue;
        }
        if (file_only)
        {
            continue;
        }
        if (idx >= report.participants.size() ||
            report.participants[idx].status != config::ParticipantStatus::Described || !report.participants[idx].ecu)
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name +
                    "' could not be described, so every-step sampling (--sample-every-step) cannot be verified",
                p.line, p.name, ""});
            continue;
        }
        const config::SeenEcu seen(p, *report.participants[idx].ecu);
        if (!seen.step().has_value())
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name +
                    "' runs in real time (no virtual-time step), so it does not support every-step sampling "
                    "(--sample-every-step)",
                p.line, p.name, ""});
            continue;
        }
        if (!seen.control())
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name +
                    "' does not offer a control link (--no-control, or an executable of an earlier vehicle-sil), "
                    "so it cannot send every-step samples",
                p.line, p.name, ""});
            continue;
        }
        if (seen.control()->transport != "silkit")
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name + "' offers its control link over transport '" +
                    seen.control()->transport +
                    "', and vehicle_sil_launch only reads samples over silkit",
                p.line, p.name, ""});
            continue;
        }
        if (seen.control()->wire_version != static_cast<int>(control::wire::kVersion))
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name + "' offers control messages of version " +
                    std::to_string(seen.control()->wire_version) + ", and this vehicle_sil_launch speaks version " +
                    std::to_string(control::wire::kVersion) + ": " +
                    config::detail::control_version_fix(seen.control()->wire_version),
                p.line, p.name, ""});
            continue;
        }
        if (!seen.takes(ecu_executable::kFeatureSampleEveryStep))
        {
            report.findings.push_back(config::Finding{
                config::Severity::Error, "samples-unsupported-participant",
                samples_ref + ": participant '" + name + "' does not support " +
                    std::string(ecu_executable::kSampleEveryStepArgument) + " (no \"" +
                    std::string(ecu_executable::kFeatureSampleEveryStep) + "\" in the features of its --describe)",
                p.line, p.name, ""});
            continue;
        }
    }
}

/// Empties NetworkOutside::arguments of a network that an error about connecting it is about: a
/// command that a run cannot use is not shown.
void drop_unusable_commands(config::CheckReport& report)
{
    for (config::NetworkOutside& outside : report.outside)
    {
        if (std::any_of(report.findings.begin(), report.findings.end(), [&](const config::Finding& f) {
                return f.severity == config::Severity::Error && f.network == outside.network && f.code.rfind("connect-", 0) == 0;
            }))
        {
            outside.arguments.reset();
        }
    }
}

/// What the check asks of executables: each participant's --describe, and the bridges of --connect
/// (looked for and asked --describe). Made once, from the request: with saved descriptions
/// (RunHost::descriptions) neither run_tool() nor bridge_tools() is called to make it, so such a
/// check has nothing that could start a process.
struct Executables
{
    DescribeSource describe;
    /// Empty: --connect is checked for its form and its names only (check_connections() without tools).
    std::optional<config::ConnectTools> bridges;
    /// RunHost::descriptions could not be used: why (the note descriptions-not-used).
    std::string unusable{};
};

Executables executables_for(const RunHost& host, const std::filesystem::path& directory,
                            std::string default_working_directory)
{
    if (host.descriptions.empty())
    {
        config::ConnectTools bridges = bridge_tools(host.tool_directory, host.describe_timeout);
        bridges.resolve_xl_virtual = [describe = bridges.describe](const std::filesystem::path& tool) {
            return resolve_xl_virtual_from_list(
                interpret_list(NetworkKind::Can, "vehicle_sil_vector_xl_bridge",
                               describe(tool, list_arguments(NetworkKind::Can, "xl"))));
        };
        bridges.resolve_ethernet_aliases = [describe = bridges.describe](const std::filesystem::path& tool) {
            return resolve_ethernet_aliases_from_list(
                interpret_list(NetworkKind::Ethernet, "vehicle_sil_ethernet_bridge",
                               describe(tool, list_arguments(NetworkKind::Ethernet, "npcap"))));
        };
        return Executables{describe_by_running(host.describe_timeout, directory), std::move(bridges), {}};
    }
    SavedDescriptions saved = read_saved_descriptions(process::path_from_utf8(host.descriptions));
    return Executables{describe_from_saved(std::move(saved.entries), std::move(default_working_directory)),
                       std::nullopt, std::move(saved.problem)};
}

} // namespace

namespace detail {

std::string canonical_inputs_path(const std::filesystem::path& path)
{
    std::string out = process::shown_path(path);
    if (out.rfind("//?/UNC/", 0) == 0)
    {
        out = "//" + out.substr(8);
    }
    else if (out.rfind("//?/", 0) == 0)
    {
        out.erase(0, 4);
    }
    if (out.size() >= 2 && out[1] == ':' && out[0] >= 'a' && out[0] <= 'z')
    {
        out[0] = static_cast<char>(out[0] - 'a' + 'A');
    }
    return out;
}

namespace {

std::filesystem::path normalize_launch_executable_path(const std::filesystem::path& path)
{
    if (path.empty())
    {
        return {};
    }
#ifdef _WIN32
    return process::normalize_executable_path(path);
#else
    std::error_code ec;
    std::filesystem::path resolved = std::filesystem::absolute(path, ec);
    if (ec)
    {
        resolved = path;
    }
    std::filesystem::path out;
    for (const auto& part : resolved)
    {
        if (part != "." && !part.empty())
        {
            out /= part;
        }
    }
    return out;
#endif
}

} // namespace

bool same_launch_executable_path(const std::filesystem::path& a, const std::filesystem::path& b)
{
    if (a.empty() || b.empty())
    {
        return a.empty() && b.empty();
    }
    return canonical_inputs_path(normalize_launch_executable_path(a)) ==
           canonical_inputs_path(normalize_launch_executable_path(b));
}

std::string compute_inputs_sha256(std::string_view file_sha256, const std::vector<PeerFileRecord>& peers)
{
    if (file_sha256.empty() || peers.empty())
    {
        return {};
    }
    std::string payload = "vehicle_sil_inputs_v1";
    payload.push_back('\0');
    payload.append(file_sha256);
    payload.push_back('\0');
    for (const PeerFileRecord& pf : peers)
    {
        payload.append(pf.peer);
        payload.push_back('\0');
        payload.append(pf.resolved_path);
        payload.push_back('\0');
        payload.append(!pf.sha256.empty() ? pf.sha256 : "unreadable");
        payload.push_back('\0');
    }
    return detail::sha256_hex(payload);
}

void sort_peer_records(std::vector<PeerFileRecord>& records)
{
    std::sort(records.begin(), records.end(), [](const PeerFileRecord& a, const PeerFileRecord& b) {
        if (a.peer != b.peer)
        {
            return a.peer < b.peer;
        }
        if (a.resolved_path != b.resolved_path)
        {
            return a.resolved_path < b.resolved_path;
        }
        return a.file < b.file;
    });
}

config::PeerFileReader make_cached_peer_reader(const std::filesystem::path& directory,
                                               std::map<std::string, CachedPeerResult>& cache)
{
    config::PeerFileReader raw = peer_files_in_directory(directory);
    return [raw = std::move(raw), &cache](const std::string& peer_path,
                                          std::string& problem) -> std::optional<config::PeerDocument> {
        if (const auto it = cache.find(peer_path); it != cache.end())
        {
            problem = it->second.problem;
            return it->second.doc;
        }
        std::optional<config::PeerDocument> doc = raw(peer_path, problem);
        cache.emplace(peer_path, CachedPeerResult{doc, problem});
        return doc;
    };
}

config::PeerFileReader make_recording_peer_reader(config::PeerFileReader base, std::vector<PeerFileRecord>& out)
{
    return [base = std::move(base), &out](const std::string& peer_path,
                                          std::string& problem) -> std::optional<config::PeerDocument> {
        std::optional<config::PeerDocument> doc = base(peer_path, problem);
        PeerFileRecord rec;
        rec.peer = peer_path;
        if (doc)
        {
            rec.file = doc->file;
            rec.resolved_path = canonical_inputs_path(doc->resolved_path);
            rec.sha256 = sha256_hex(doc->text);
        }
        const auto exists = std::find_if(out.begin(), out.end(), [&](const PeerFileRecord& r) {
            return r.peer == rec.peer && r.file == rec.file && r.resolved_path == rec.resolved_path;
        });
        if (exists == out.end())
        {
            out.push_back(std::move(rec));
        }
        return doc;
    };
}

PreparedSingleDescribe prepare_participant_describe(const config::ParticipantConfig& p,
                                                    const std::filesystem::path& default_base,
                                                    const std::string& default_working_directory)
{
    PreparedSingleDescribe entry;
    // Disabled whatever its entry's errors (they are findings).
    if (!p.enabled)
    {
        entry.result.status = config::ParticipantStatus::Disabled;
        return entry;
    }
    if (!p.valid)
    {
        return entry;
    }
    const std::filesystem::path& participantBase = p.base_dir.empty() ? default_base : p.base_dir;
    const std::string baseDesc =
        p.peer.empty() ? "the directory of the configuration file"
                       : "the directory of the peer definition file '" + p.peer + "'";
    if (p.manual && !p.describe)
    {
        if (!p.command.empty())
        {
            // "{{word}}" in the path is the literal "{word}" (a valid entry has no other "{word}").
            const std::string written = config::expand_placeholders({p.command.front()}, "", "").front();
            const FoundExecutable found = find_executable(written, participantBase);
            if (!config::executable_finding(p, found.path, executable_status(found.path)))
            {
                entry.result.executable = found.path;
                if (found.on_path)
                {
                    entry.finding = config::Finding{config::Severity::Note, "found-on-path",
                                                    "participant '" + p.name + "': " + written +
                                                        " is not in " + baseDesc + "; it runs " +
                                                        process::shown_path(found.path) + " (found on PATH)",
                                                    p.command_line, p.name, ""};
                }
            }
        }
        entry.result.status = config::ParticipantStatus::NotChecked;
        return entry;
    }
    // "{{word}}" in the path is the literal "{word}" (a valid entry has no other "{word}").
    const std::string written = config::expand_placeholders({p.command.front()}, "", "").front();
    const FoundExecutable found = find_executable(written, participantBase);
    const std::filesystem::path& executable = found.path;
    if (auto bad = config::executable_finding(p, executable, executable_status(executable)))
    {
        entry.finding = std::move(*bad);
        entry.result.status = config::ParticipantStatus::Failed;
        return entry;
    }
    entry.result.executable = executable;
    if (found.on_path)
    {
        entry.finding = config::Finding{config::Severity::Note, "found-on-path",
                                        "participant '" + p.name + "': " + written +
                                            " is not in " + baseDesc + "; it runs " +
                                            process::shown_path(executable) + " (found on PATH)",
                                        p.command_line, p.name, ""};
    }
    if (!p.describe)
    {
        entry.result.status = config::ParticipantStatus::NotChecked;
        return entry;
    }
    // "{{word}}" stands for "{word}" here too (an ecu_main command has no placeholders).
    entry.arguments =
        config::expand_placeholders(std::vector<std::string>(p.command.begin() + 1, p.command.end()), "", "");
    entry.arguments.insert(entry.arguments.end(), {"--describe", "--name", p.name});
    entry.working_directory =
        p.base_dir.empty() ? default_working_directory : canonical_directory_utf8(p.base_dir);
    entry.should_describe = true;
    return entry;
}

std::string finalize_executable_identity(ExecutableIdentity& identity)
{
    if (identity.has_os_identity)
    {
        return {};
    }
    std::string bytes;
    const std::filesystem::path resolved = process::path_from_utf8(identity.stamp.path);
    if (std::string err = read_executable_bytes(resolved, bytes); !err.empty())
    {
        return err;
    }
    identity.content_sha256 = sha256_hex(bytes);
    return {};
}

std::optional<ExecutableIdentity> capture_executable_identity(const std::filesystem::path& executable,
                                                              const std::string& working_directory,
                                                              std::string* error_out)
{
    std::optional<ExecutableIdentity> id = executable_identity(executable, working_directory);
    if (!id)
    {
        if (error_out != nullptr)
        {
            *error_out = "cannot inspect executable identity (" + process::shown_path(executable) + ")";
        }
        return std::nullopt;
    }
    if (std::string err = finalize_executable_identity(*id); !err.empty())
    {
        if (error_out != nullptr)
        {
            *error_out = std::move(err);
        }
        return std::nullopt;
    }
    return id;
}

SingleDescribeOutcome describe_single_participant(const config::ParticipantConfig& participant,
                                                  const std::filesystem::path& default_base,
                                                  const DescribeSource& describe)
{
    return describe_approved_peer(participant, default_base, describe, [](const auto&, const auto&) { return true; });
}

SingleDescribeOutcome describe_approved_peer(const config::ParticipantConfig& participant,
                                            const std::filesystem::path& default_base,
                                            const DescribeSource& describe, const PeerApproval& approve)
{
    SingleDescribeOutcome out;
    const std::string default_working_directory = canonical_directory_utf8(default_base);
    PreparedSingleDescribe prepared =
        prepare_participant_describe(participant, default_base, default_working_directory);
    out.result = std::move(prepared.result);
    out.working_directory = std::move(prepared.working_directory);
    if (prepared.finding)
    {
        out.findings.push_back(std::move(*prepared.finding));
    }
    if (!prepared.should_describe)
    {
        return out;
    }
    std::string id_error;
    out.identity_before = capture_executable_identity(out.result.executable, out.working_directory, &id_error);
    if (!out.identity_before)
    {
        out.findings.push_back(config::Finding{
            config::Severity::Error, "executable-changed",
            "participant '" + participant.name + "': cannot confirm executable identity before --describe: " +
                (id_error.empty() ? std::string("file unavailable") : id_error) + "; retry the operation",
            participant.command_line, participant.name, ""});
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    if (!approve || !approve(out.result.executable, *out.identity_before))
    {
        out.findings.push_back(config::Finding{config::Severity::Error, "not-authorized",
            "the selected executable or working directory is not approved for discovery",
            participant.command_line, participant.name, ""});
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    std::vector<DescribeTask> tasks;
    tasks.push_back(DescribeTask{0, &participant, out.result.executable, std::move(prepared.arguments)});
    const std::vector<DescribeSlot> slots =
        run_describe_tasks(tasks, describe, /*record_stamps=*/false, /*allow_parallel=*/false);
    // Re-resolve executable and working directory via the same prepare_participant_describe() path
    // used before --describe and during pre-spawn revalidation (catches PATH shadowing by a newly
    // built local executable, missing/unrunnable replacements, or directory retargets).
    const std::string after_default_working_directory = canonical_directory_utf8(default_base);
    const PreparedSingleDescribe rechecked =
        prepare_participant_describe(participant, default_base, after_default_working_directory);
    if (!rechecked.should_describe)
    {
        if (rechecked.finding)
        {
            out.findings.push_back(*rechecked.finding);
        }
        else
        {
            out.findings.push_back(config::Finding{
                config::Severity::Error, "executable-changed",
                "participant '" + participant.name + "': the executable '" +
                    process::shown_path(out.result.executable) +
                    "' is no longer runnable after --describe: wait for the build to finish and start again",
                participant.command_line, participant.name, ""});
        }
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    if (rechecked.working_directory != out.working_directory ||
        !same_launch_executable_path(rechecked.result.executable, out.result.executable))
    {
        out.findings.push_back(config::Finding{
            config::Severity::Error, "executable-changed",
            "participant '" + participant.name + "': the executable '" +
                process::shown_path(out.result.executable) +
                "' changed while running --describe: wait for the build to finish and start again",
            participant.command_line, participant.name, ""});
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    id_error.clear();
    out.identity_after =
        capture_executable_identity(rechecked.result.executable, rechecked.working_directory, &id_error);
    if (!out.identity_after || *out.identity_before != *out.identity_after)
    {
        out.findings.push_back(config::Finding{
            config::Severity::Error, "executable-changed",
            "participant '" + participant.name + "': the executable '" +
                process::shown_path(rechecked.result.executable) +
                "' changed while running --describe" +
                (id_error.empty() ? std::string{} : " (" + id_error + ")") +
                ": wait for the build to finish and start again",
            participant.command_line, participant.name, ""});
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    if (slots.empty() || !slots.front().run)
    {
        out.findings.push_back(config::Finding{
            config::Severity::Error, "describe-failed",
            "participant '" + participant.name +
                "': live --describe did not produce a result (saved descriptions cannot be substituted for individual start)",
            participant.command_line, participant.name, ""});
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    config::DescribeOutcome outcome = config::interpret_describe(participant, *slots.front().run);
    if (outcome.error)
    {
        out.findings.push_back(std::move(*outcome.error));
        out.result.status = config::ParticipantStatus::Failed;
        return out;
    }
    out.result.status = config::ParticipantStatus::Described;
    out.result.ecu = std::move(outcome.ecu);
    return out;
}

std::size_t describe_worker_count(std::size_t task_count, unsigned int hardware_threads) noexcept
{
    if (task_count <= 1)
    {
        return task_count;
    }
    const std::size_t cap = std::clamp<std::size_t>(hardware_threads, 1, kMaxDescribeConcurrency);
    return std::min(task_count, cap);
}

std::vector<DescribeSlot> run_describe_tasks(const std::vector<DescribeTask>& tasks, const DescribeSource& describe,
                                             bool record_stamps, bool allow_parallel,
                                             std::size_t max_workers_override)
{
    std::vector<DescribeSlot> slots(tasks.size());
    const auto run_one = [&](std::size_t index) {
        const DescribeTask& task = tasks[index];
        DescribeSlot& slot = slots[index];
        if (record_stamps)
        {
            slot.before = executable_stamp(task.executable);
        }
        slot.run = describe(*task.participant, task.executable, task.arguments);
        if (record_stamps && slot.before && slot.run)
        {
            slot.after = executable_stamp(task.executable);
        }
    };

    const std::size_t worker_count = [&]() -> std::size_t {
        if (!allow_parallel || tasks.size() <= 1)
        {
            return 1;
        }
        if (max_workers_override > 0)
        {
            return std::min(tasks.size(), std::clamp<std::size_t>(max_workers_override, 1, kMaxDescribeConcurrency));
        }
        return describe_worker_count(tasks.size(), std::thread::hardware_concurrency());
    }();

    if (worker_count <= 1)
    {
        for (std::size_t i = 0; i < tasks.size(); ++i)
        {
            run_one(i);
        }
        return slots;
    }

    std::atomic<std::size_t> next{0};
    std::atomic<bool> failed{false};
    std::mutex error_mutex;
    std::exception_ptr first_error;

    const auto worker = [&] {
        try
        {
            for (;;)
            {
                if (failed.load(std::memory_order_relaxed))
                {
                    return;
                }
                const std::size_t index = next.fetch_add(1, std::memory_order_relaxed);
                if (index >= tasks.size())
                {
                    return;
                }
                // run_one() runs run_captured() synchronously to completion on this thread before
                // claiming the next task or returning, preserving Linux PR_SET_PDEATHSIG.
                run_one(index);
            }
        }
        catch (...)
        {
            failed.store(true, std::memory_order_relaxed);
            std::lock_guard<std::mutex> lock(error_mutex);
            if (!first_error)
            {
                first_error = std::current_exception();
            }
        }
    };

    struct JoinAll
    {
        std::vector<std::thread> threads;
        ~JoinAll()
        {
            for (std::thread& t : threads)
            {
                if (t.joinable())
                {
                    t.join();
                }
            }
        }
    };

    {
        JoinAll pool;
        // Spawn (worker_count - 1) background threads and run the calling thread as worker #0 so
        // total concurrency never exceeds worker_count and all tasks still finish if thread
        // creation fails partway through.
        pool.threads.reserve(worker_count - 1);
        for (std::size_t w = 1; w < worker_count; ++w)
        {
            try
            {
                pool.threads.emplace_back(worker);
            }
            catch (...)
            {
                break;
            }
        }
        worker();
    }

    if (first_error)
    {
        std::rethrow_exception(first_error);
    }
    return slots;
}

} // namespace detail

int check_exit_code(const config::CheckReport& report) { return exit_code_of(report); }
int check_exit_code(const Checked& report) { return exit_code_of(report); }

namespace {

/// The note for the params of a request file that nothing uses: one file serves several
/// scenarios, so they are left alone.
[[nodiscard]] config::Finding unused_request_params(const std::string& file, const std::vector<std::string>& names, const std::string& why)
{
    std::string list;
    for (const std::string& name : names)
    {
        list += (list.empty() ? "" : ", ") + name;
    }
    return config::Finding{config::Severity::Note, "request-params-unused",
                   std::string("params ") + list + " in " + file + " " + (names.size() == 1 ? "is" : "are") +
                       " not used: " + why + "; they are ignored",
                   0, "", ""};
}

using PeerActionSource = scenario::ScenarioRead::PeerActionSource;

config::Finding peer_action_error(std::string message, const PeerActionSource& source, const std::string& root,
                                  std::string participant = {})
{
    return config::Finding{config::Severity::Error, "scenario-peer", std::move(message), source.line,
                           std::move(participant), "", config::format_call_stack_text(source.call_stack),
                           source.file.empty() ? root : source.file, source.call_stack};
}

std::string scenario_peer_incompatibility_message(const Checked& report, const config::SimulationConfig& cfg,
                                                  const scenario::Scenario& sc, const RunIntent& intent,
                                                  const RunHost& host)
{
    std::vector<std::string> reasons;
    const auto connect_option_label = [&]() -> std::string_view {
        const bool has_virtual =
            std::ranges::any_of(report.outside,
                                [](const config::NetworkOutside& o) { return o.virtual_target.has_value(); }) ||
            std::ranges::any_of(intent.connect, [](const config::ConnectRequest& r) {
                return r.virtual_target.has_value() || r.virtual_option;
            });
        if (!has_virtual)
        {
            return "--connect";
        }
        const bool has_physical =
            std::ranges::any_of(
                report.outside,
                [](const config::NetworkOutside& o) { return !o.target.empty() && o.target != config::kNoTarget; }) ||
            std::ranges::any_of(intent.connect, [](const config::ConnectRequest& r) {
                return (!r.target.empty() && r.target != config::kNoTarget) || r.physical_option ||
                       (!r.virtual_target.has_value() && !r.virtual_option);
            });
        return has_physical ? "--connect / --connect-virtual" : "--connect-virtual";
    };
    if (!report.outside.empty())
    {
        reasons.emplace_back("connected external buses (" + std::string(connect_option_label()) + ")");
    }
    else if (!intent.connect.empty())
    {
        reasons.emplace_back(std::string(connect_option_label()));
    }
    if (report.time_lock.locked)
    {
        reasons.emplace_back("real-time lock");
    }
    if (intent.detailed_can)
    {
        reasons.emplace_back("detailed CAN simulation (--detailed-can)");
    }
    if (config::registry_on_network(cfg))
    {
        reasons.emplace_back("fixed network registry_uri in simulation.yaml");
    }
    else if (cfg.registry_uri && !cfg.registry_uri->empty())
    {
        reasons.emplace_back("fixed registry_uri in simulation.yaml");
    }
    if (!host.external_registry_uri.empty())
    {
        reasons.emplace_back("--external-registry");
    }
    if (!cfg.faults.empty())
    {
        reasons.emplace_back("CAN faults in simulation.yaml");
    }
    if (!sc.faults.empty())
    {
        reasons.emplace_back("CAN faults in the scenario");
    }
    if (!intent.faults.empty())
    {
        reasons.emplace_back("CAN faults in the run request");
    }
    if (intent.after_scenario == config::AfterScenario::Pause)
    {
        reasons.emplace_back("--after-scenario pause");
    }
    if (reasons.empty())
    {
        return {};
    }
    std::string out = "scenario peer actions are not supported with ";
    for (std::size_t i = 0; i < reasons.size(); ++i)
    {
        if (i > 0)
        {
            out += "; ";
        }
        out += reasons[i];
    }
    return out;
}

/// --scenario: reads the scenario file and checks it against the participants of `report`.
/// @returns the usage errors that only the scenario can tell (ScenarioRead::usage_errors); then
/// `report` has no scenario.
[[nodiscard]] std::vector<config::Finding> check_scenario_file(
    Checked& report, const RunIntent& intent, const std::string& named, bool params_for_many,
    const config::RequestOrigin& origin, const std::filesystem::path& config_dir, bool& network_codecs_checked,
    const std::function<bool(std::size_t, const PeerActionSource&, const std::string&)>& prepare_start,
    std::set<std::size_t>& rejected_slots, bool& prepared_any_standby,
    const scenario::DerivedManifest* derived = nullptr)
{
    network_codecs_checked = false;
    scenario::ScenarioCheck check;
    check.file = named;
    const auto add = [&](config::Finding finding) {
        if (finding.file.empty())
        {
            finding.file = check.file;
        }
        report.findings.push_back(std::move(finding));
    };
    const std::filesystem::path path = process::path_from_utf8(check.file);
    std::string text;
    const std::string problem = read_scenario_file(path, text);
    if (!problem.empty())
    {
        add(config::Finding{config::Severity::Error, "file", problem, 0, "", ""});
    }
    else
    {
        scenario::ScenarioContext context;
        context.variant = report.config->variant;
        context.variants = report.variants;
        context.params = report.config->params;
        context.params.insert(context.params.end(), intent.params.begin(), intent.params.end());
        context.params_for_many = params_for_many;
        if (origin.has("scenario"))
        {
            context.request_file = origin.file; // the file's own scenario: its params must fit it
        }
        context.scenario_file = check.file;
        context.input_format = config::config_input_format_for_path(path);
        context.read_file = files_beside(path);
        context.read_template = files_beside(path, "the template file");
        context.read_codec = files_beside(path, "the codec file");
        scenario::populate_scenario_can_context(
            report, context, files_in_directory(config_dir, "the codec file", "the configuration file's directory"));
        context.case_name = intent.scenario_case;
        if (origin.has("case"))
        {
            context.case_request_file = origin.file;
        }
        if (report.run_timing && report.run_timing->time_step_ms > 0)
        {
            context.controller_step = std::chrono::milliseconds(report.run_timing->time_step_ms);
        }
        context.derived_manifest = derived;
        scenario::ScenarioRead read = scenario::read_scenario(text, scenario::scenario_catalog(report, false, derived), context);
        if (read.usage_errors.empty() && !read.peer_actions.empty())
        {
            bool prepared = false;
            for (std::size_t i = 0; i < report.config->participants.size(); ++i)
            {
                const config::ParticipantConfig& p = report.config->participants[i];
                const auto first_action = std::ranges::find(read.peer_actions, p.name, &PeerActionSource::ecu);
                if (first_action == read.peer_actions.end())
                {
                    continue;
                }
                if (std::ranges::find(intent.disable, p.name) != intent.disable.end())
                {
                    if (rejected_slots.insert(i).second)
                    {
                        report.findings.push_back(peer_action_error(
                            "cannot operate an explicitly disabled ECU: " + p.name, *first_action, named, p.name));
                    }
                    continue;
                }
                if (p.enabled)
                {
                    continue;
                }
                if (p.manual || !p.required || !p.describe || p.role != config::ParticipantRole::Ecu)
                {
                    if (rejected_slots.insert(i).second)
                    {
                        report.findings.push_back(peer_action_error(
                            "scenario peer actions require managed, required autonomous virtual ECUs: " + p.name,
                            *first_action, named, p.name));
                    }
                    continue;
                }
                const auto first_start = std::ranges::find_if(read.peer_actions, [&](const PeerActionSource& act) {
                    return act.kind == scenario::StepKind::Start && act.ecu == p.name;
                });
                if (first_start == read.peer_actions.end())
                {
                    continue;
                }
                if (prepare_start(i, *first_start, named))
                {
                    prepared = true;
                }
                else
                {
                    rejected_slots.insert(i);
                }
            }
            if (prepared)
            {
                prepared_any_standby = true;
                read = scenario::read_scenario(text, scenario::scenario_catalog(report, /*lifecycle=*/true, derived), context);
            }
        }
        network_codecs_checked = read.network_codecs_checked;
        check.name = std::move(read.name);
        check.case_name = std::move(read.case_name);
        check.cases = std::move(read.cases);
        check.case_details = std::move(read.case_details);
        check.steps = read.steps;
        check.end_ms = read.end_ms;
        check.scenario = std::move(read.scenario);
        check.params = std::move(read.params);
        check.param_meta = std::move(read.param_meta);
        check.missing_params = std::move(read.missing_params);
        check.only = std::move(read.only);
        check.skipped = read.skipped;
        check.unchecked_expects = read.unchecked_expects;
        check.not_for_variant = read.not_for_variant;
        if (!read.usage_errors.empty())
        {
            if (!check.cases.empty() && check.case_name.empty())
            {
                for (config::Finding& finding : read.findings)
                {
                    add(std::move(finding));
                }
                report.scenario = std::move(check);
            }
            return std::move(read.usage_errors);
        }
        if (!read.unused_request_params.empty())
        {
            report.findings.push_back(unused_request_params(origin.file, read.unused_request_params,
                                                            "the scenario has no parameter of that name"));
        }
        for (config::Finding& finding : read.findings)
        {
            add(std::move(finding));
        }
        if (check.scenario)
        {
            // What the run will judge with: how often the ECUs it reads send their values.
            for (config::Finding& finding : scenario::scenario_samples_findings(report, *check.scenario, version()))
            {
                add(std::move(finding));
            }
        }
    }
    report.scenario = std::move(check);
    return {};
}

/// check --compare-commands: compares what runs of `text` with what runs of the configuration file
/// `other` (read as the configuration file is, from the working directory): CheckReport::commands
/// and its note.
void compare_commands_with(Checked& report, std::string_view text, config::ConfigInputFormat format,
                           const config::PeerFileReader& text_peer_reader, const std::string& other)
{
    const std::filesystem::path otherPath = process::path_from_utf8(other);
    std::string other_text;
    if (const std::string problem = read_config_file(otherPath, other_text); !problem.empty())
    {
        report.commands = config::CommandsCompared::NotCompared;
        report.findings.push_back(config::commands_not_compared(other, problem));
        return;
    }
    const config::ConfigInputFormat otherFormat = config::config_input_format_for_path(otherPath);
    std::vector<PeerFileRecord> other_peers;
    std::map<std::string, detail::CachedPeerResult> other_cache;
    const config::PeerFileReader other_reader =
        detail::make_recording_peer_reader(detail::make_cached_peer_reader(otherPath.parent_path(), other_cache), other_peers);
    config::CommandsComparison compared =
        config::compare_commands(text, other_text, other, format, otherFormat, text_peer_reader, other_reader);
    if (compared.result == config::CommandsCompared::NotCompared && other_peers.empty())
    {
        static_cast<void>(config::read_config(other_text, {}, otherFormat, other_reader));
    }
    detail::sort_peer_records(other_peers);
    report.compared_peer_files = std::move(other_peers);
    report.compared_inputs_sha256 =
        detail::compute_inputs_sha256(detail::sha256_hex(other_text), report.compared_peer_files);
    report.commands = compared.result;
    if (compared.note)
    {
        report.findings.push_back(std::move(*compared.note));
    }
}

} // namespace

HotEligibility evaluate_hot_eligibility(const Checked& checked, bool trace_enabled, bool refuse_fixed_registry)
{
    const auto first_error_message = [](const std::vector<config::Finding>& findings, std::string_view fallback) {
        for (const config::Finding& f : findings)
        {
            if (f.severity == config::Severity::Error && !f.message.empty())
            {
                return f.message;
            }
        }
        return std::string(fallback);
    };
    HotEligibility out;
    if (checked.usage)
    {
        out.reason = "usage";
        out.message = first_error_message(checked.findings, "invalid prepare arguments");
        return out;
    }
    if (checked.scenario_only)
    {
        out.reason = "scenario-only";
        out.message = "standalone scenario check has no simulation configuration";
        return out;
    }
    if (!checked.config)
    {
        out.reason = "config-unreadable";
        out.message = first_error_message(checked.findings, "configuration could not be read");
        return out;
    }
    if (refuse_fixed_registry && checked.config->registry_uri.has_value())
    {
        out.reason = "fixed-registry";
        out.message = "configuration uses a fixed registry_uri (" + *checked.config->registry_uri +
                      "): use run instead of serve";
        return out;
    }
    if (refuse_fixed_registry && config::waits_for_manual(*checked.config))
    {
        out.reason = "manual-participants";
        out.message = "configuration waits for manual participants: use run instead of serve";
        return out;
    }
    if (trace_enabled)
    {
        out.reason = "trace-enabled";
        out.message = "serve does not run with VEHICLE_SIL_TRACE set";
        return out;
    }
    out.eligible = true;
    return out;
}

Checked check_file(const RunRequest& request, const CheckOptions& options,
                   const std::function<void(const config::TimeLock& lock)>& on_time_lock)
{
    return detail::check_file_with_starts(request, options, on_time_lock, nullptr);
}

Checked detail::check_file_with_starts(const RunRequest& request, const CheckOptions& options,
                                       const std::function<void(const config::TimeLock&)>& on_time_lock,
                                       std::vector<PreparedIndividualPeer>* starts)
{
    const RunIntent& intent = request.intent;
    const RunHost& host = request.host;
    const std::filesystem::path path = process::path_from_utf8(host.config);
    config::EnabledOverrides overrides;
    overrides.disable = intent.disable;
    overrides.enable = intent.enable;
    overrides.manual = intent.manual;
    overrides.variant = intent.variant;
    overrides.origin = request.origin;
    // A test's default speed does not count as a request that the time lock may refuse.
    const std::optional<std::optional<double>> requested_speed =
        options.fastest_by_default ? std::optional<std::optional<double>>{} : intent.speed;
    const std::optional<double> default_speed = options.fastest_by_default ? intent.speed.value_or(std::nullopt)
                                                                          : std::nullopt;
    // What of the request's connect counts for this file: known once it is read.
    std::vector<config::ConnectRequest> connect;
    Checked report;
    report.file = host.config;
    report.strict = intent.strict;
    const auto finalize = [&options](Checked& out) {
        config::sort_findings(out.findings);
        if (!out.hot_eligibility.eligible && out.hot_eligibility.reason.empty())
        {
            out.hot_eligibility =
                evaluate_hot_eligibility(out, options.trace_enabled, /*refuse_fixed_registry=*/true);
        }
    };
    if (options.scenario_only)
    {
        report.scenario_only = true;
        std::string text;
        if (const std::string problem =
                host.config_from_stdin ? read_config_stdin(text) : read_scenario_file(path, text);
            !problem.empty())
        {
            report.scenario_readable = false;
            report.findings.push_back(config::Finding{config::Severity::Error, "file", problem, 0, "", ""});
            finalize(report);
            return report;
        }
        report.scenario_readable = true;
        report.file_sha256 = detail::sha256_hex(text);

        scenario::ScenarioContext context;
        context.params = intent.params;
        context.params_for_many = options.params_for_many;
        context.scenario_file = host.config;
        context.input_format = config::config_input_format_for_path(path);
        context.read_file = files_beside(path);
        context.read_template = files_beside(path, "the template file");
        context.read_codec = files_beside(path, "the codec file");
        context.case_name = intent.scenario_case;

        scenario::ScenarioRead read = scenario::check_scenario_standalone(text, context);
        scenario::ScenarioCheck check;
        check.file = host.config;
        check.name = std::move(read.name);
        check.case_name = std::move(read.case_name);
        check.cases = std::move(read.cases);
        check.case_details = std::move(read.case_details);
        check.steps = read.steps;
        check.end_ms = read.end_ms;
        check.scenario = std::move(read.scenario);
        check.params = std::move(read.params);
        check.param_meta = std::move(read.param_meta);
        check.missing_params = std::move(read.missing_params);
        check.only = std::move(read.only);
        check.skipped = read.skipped;
        check.unchecked_expects = read.unchecked_expects;
        check.not_for_variant = read.not_for_variant;

        if (!read.usage_errors.empty())
        {
            report.usage = true;
            report.findings = std::move(read.usage_errors);
            report.scenario = std::move(check);
            finalize(report);
            return report;
        }
        for (config::Finding& finding : read.findings)
        {
            if (finding.file.empty())
            {
                finding.file = check.file;
            }
            report.findings.push_back(std::move(finding));
        }
        report.scenario = std::move(check);
        finalize(report);
        return report;
    }
    // Known without the file.
    if (auto invalid = validate_timing(request); !invalid.empty())
    {
        report.usage = true;
        report.findings = std::move(invalid);
        finalize(report);
        return report;
    }
    if (intent.samples.is_explicit())
    {
        const std::string samples_opt = request.origin.named("samples", "samples", "samples");
        if (intent.samples.mode == SamplesSelection::Mode::Participants &&
            (intent.samples.participants.empty() ||
             std::any_of(intent.samples.participants.begin(), intent.samples.participants.end(),
                         [](const std::string& name) { return name.empty(); })))
        {
            report.usage = true;
            report.findings.push_back(config::Finding{
                config::Severity::Error, "usage",
                samples_opt + " must be \"every_step\" or a non-empty list of non-empty participant names", 0, "", ""});
            finalize(report);
            return report;
        }
        if (intent.scenario && !intent.scenario->empty())
        {
            const std::string scenario_opt = request.origin.named("scenario", "--scenario", "scenario");
            report.usage = true;
            report.findings.push_back(config::Finding{
                config::Severity::Error, "usage",
                samples_opt + " cannot be used with " + scenario_opt +
                    ": explicit samples selection is for free-runs only; in a static scenario, set samples inside "
                    "the scenario file",
                0, "", ""});
            finalize(report);
            return report;
        }
    }
    if (!host.external_registry_uri.empty())
    {
        if (const std::string err = external_registry_uri_error(host.external_registry_uri); !err.empty())
        {
            report.usage = true;
            report.findings.push_back(config::Finding{config::Severity::Error, "usage", err, 0, "", ""});
            finalize(report);
            return report;
        }
    }
    if (auto conflicts = config::override_conflicts(overrides); !conflicts.empty())
    {
        report.usage = true;
        report.findings = std::move(conflicts);
        finalize(report);
        return report;
    }
    std::string text;
    if (const std::string problem = host.config_from_stdin ? read_config_stdin(text) : read_config_file(path, text);
        !problem.empty())
    {
        report.findings.push_back(config::Finding{config::Severity::Error, "file", problem, 0, "", ""});
        if (!host.compare_commands.empty())
        {
            report.commands = config::CommandsCompared::NotCompared;
            report.findings.push_back(config::commands_not_compared(host.compare_commands, config::kCheckedTextUnreadable));
        }
        finalize(report);
        return report;
    }
    report.file_sha256 = detail::sha256_hex(text);
    const config::ConfigInputFormat inputFormat = config::config_input_format_for_path(path);
    std::vector<PeerFileRecord> peer_records;
    std::map<std::string, detail::CachedPeerResult> peer_cache;
    const config::PeerFileReader cached_peer_reader = detail::make_cached_peer_reader(path.parent_path(), peer_cache);
    const config::PeerFileReader recording_peer_reader = detail::make_recording_peer_reader(cached_peer_reader, peer_records);
    config::ConfigRead read = config::read_config(text, overrides, inputFormat, recording_peer_reader);
    detail::sort_peer_records(peer_records);
    report.peer_files = std::move(peer_records);
    report.inputs_sha256 = detail::compute_inputs_sha256(report.file_sha256, report.peer_files);
    if (read.config)
    {
        for (const config::VariantConfig& variant : read.config->variants)
        {
            report.variants.push_back(variant.name);
        }
    }
    if (!read.override_errors.empty())
    {
        report.usage = true;
        report.findings = std::move(read.override_errors);
        finalize(report);
        return report;
    }
    report.findings = std::move(read.findings);
    report.config = std::move(read.config);
    // It only reads: also for file_only, and whatever the rest of the check finds.
    if (!host.compare_commands.empty())
    {
        compare_commands_with(report, text, inputFormat, cached_peer_reader, host.compare_commands);
    }
    if (report.config)
    {
        if (!host.external_registry_uri.empty() && report.config->registry_uri.has_value())
        {
            config::Finding finding{config::Severity::Error,
                                    "usage",
                                    "--external-registry (" + host.external_registry_uri +
                                        ") cannot be used when the configuration file sets registry_uri (" +
                                        *report.config->registry_uri +
                                        "): take registry_uri out of the file, or leave --external-registry out",
                                    0,
                                    "",
                                    ""};
            Checked usage;
            usage.file = std::move(report.file);
            usage.strict = report.strict;
            usage.variants = std::move(report.variants);
            usage.file_sha256 = std::move(report.file_sha256);
            usage.peer_files = std::move(report.peer_files);
            usage.inputs_sha256 = std::move(report.inputs_sha256);
            usage.usage = true;
            usage.findings = {std::move(finding)};
            finalize(usage);
            return usage;
        }
        config::ConfigConnect counted = config::connect_for_config(*report.config, intent.connect, request.origin);
        connect = std::move(counted.connect);
        report.findings.insert(report.findings.end(), counted.notes.begin(), counted.notes.end());
        // The file and the request decide it: before any executable is asked.
        report.time_lock = config::time_lock(*report.config, connect, intent.time_policy);
        const std::vector<config::Finding> time = config::time_lock_findings(
            report.time_lock, requested_speed, default_speed, intent.start_paused, request.origin,
            intent.after_scenario);
        report.findings.insert(report.findings.end(), time.begin(), time.end());
        if (on_time_lock)
        {
            on_time_lock(report.time_lock);
        }
        if (auto problem = config::detail::xl_selection_problem(*report.config, connect))
        {
            report.findings.push_back(std::move(*problem));
            finalize(report);
            return report;
        }
        const HotEligibility hot =
            evaluate_hot_eligibility(report, options.trace_enabled, /*refuse_fixed_registry=*/true);
        if (options.refuse_fixed_registry &&
            (hot.reason == "fixed-registry" || hot.reason == "manual-participants"))
        {
            // serve: before any executable is looked for or described, so nothing is started.
            const bool written = hot.reason == "fixed-registry";
            config::Finding finding{config::Severity::Error, "usage",
                                    std::string("serve does not run a configuration whose registry listens at a fixed address (") +
                                      (written ? "registry_uri: " + *report.config->registry_uri
                                               : "a participant you start yourself (manual) waits at " +
                                                   std::string(runner::kManualRegistryUri)) +
                                      "): a participant of an earlier run that starts late could join the next run there, and the "
                                      "run ID does not reach SIL Kit. Run it with vehicle_sil_launch run (a new launcher for each run)" +
                                      (written ? ", or take registry_uri out of the file (a free port is chosen for each run)" : ""),
                                    0, "", ""};
            Checked usage;
            usage.file = std::move(report.file);
            usage.strict = report.strict;
            usage.variants = std::move(report.variants);
            usage.file_sha256 = std::move(report.file_sha256);
            usage.peer_files = std::move(report.peer_files);
            usage.inputs_sha256 = std::move(report.inputs_sha256);
            usage.hot_eligibility = hot;
            usage.usage = true;
            usage.findings = {std::move(finding)};
            finalize(usage);
            return usage;
        }
    }
    if (report.config && options.file_only)
    {
        if (!connect.empty())
        {
            // Only the form and the names: no tool is looked for.
            config::ConnectCheck checked = config::check_connections(*report.config, {}, connect, nullptr);
            report.findings.insert(report.findings.end(), checked.findings.begin(), checked.findings.end());
            report.outside = std::move(checked.outside);
            drop_unusable_commands(report);
        }
        const std::vector<config::FaultEntry> fault_entries =
            collect_fault_entries(*report.config, std::nullopt, intent, request.origin);
        if (!fault_entries.empty())
        {
            std::vector<config::Finding> fault_findings =
                config::check_faults(*report.config, {}, std::nullopt, fault_entries, nullptr);
            report.findings.insert(report.findings.end(), fault_findings.begin(), fault_findings.end());
        }
        for (config::Finding& f : config::check_network_codecs(
                 *report.config, report.file,
                 files_in_directory(path.parent_path(), "the codec file", "the configuration file's directory")))
        {
            report.findings.push_back(std::move(f));
        }
        check_samples_selection(report, intent, request.origin, /*file_only=*/true);
    }
    if (!report.config || options.file_only)
    {
        finalize(report);
        return report;
    }
    const std::optional<std::string> listen = environment_value(kListenOnNetworkVariable);
    if (auto ignored = config::inherited_listen_variable(*report.config, listen ? listen->c_str() : nullptr))
    {
        report.findings.push_back(std::move(*ignored));
    }
    const std::filesystem::path base = path.parent_path().empty() ? std::filesystem::path(".") : path.parent_path();
    const std::string defaultWorkingDirectory = canonical_directory_utf8(base);
    report.participant_base =
        defaultWorkingDirectory.empty() ? std::filesystem::absolute(base)
                                        : process::path_from_utf8(defaultWorkingDirectory);
    // As vehicle_sil_launch run starts them: in the directory of the configuration file (or the
    // peer definition file's directory for peer-referenced participants).
    const Executables executables = executables_for(host, report.participant_base, defaultWorkingDirectory);
    if (!executables.unusable.empty())
    {
        report.findings.push_back(config::Finding{config::Severity::Note, "descriptions-not-used",
                                          "the saved descriptions (--descriptions) are not used: " + executables.unusable +
                                              "; no participant is described: check without --descriptions to describe "
                                              "them, with --write-descriptions to save them again",
                                          0, "", ""});
    }
    // Phase A (sequential): resolve executables and collect runnable --describe tasks in
    // participant order, deferring findings emission to Phase C so findings and participants stay
    // byte-identical to sequential execution.
    struct PreparedParticipant
    {
        config::ParticipantResult result{};
        std::optional<config::Finding> finding{};
        std::optional<std::size_t> task_index{};
        std::string working_directory{};
    };
    std::vector<PreparedParticipant> prepared;
    prepared.reserve(report.config->participants.size());
    std::vector<detail::DescribeTask> tasks;
    for (std::size_t i = 0; i < report.config->participants.size(); ++i)
    {
        const config::ParticipantConfig& p = report.config->participants[i];
        detail::PreparedSingleDescribe single =
            detail::prepare_participant_describe(p, report.participant_base, defaultWorkingDirectory);
        PreparedParticipant& entry = prepared.emplace_back();
        entry.result = std::move(single.result);
        entry.finding = std::move(single.finding);
        entry.working_directory = std::move(single.working_directory);
        if (single.should_describe)
        {
            entry.task_index = tasks.size();
            tasks.push_back(detail::DescribeTask{i, &p, entry.result.executable, std::move(single.arguments)});
        }
    }
    // Phase B: run live --describe processes with bounded concurrency when more than one
    // participant is described; saved descriptions (--descriptions) stay sequential.
    const bool allow_parallel = host.descriptions.empty();
    const std::vector<detail::DescribeSlot> slots =
        detail::run_describe_tasks(tasks, executables.describe, !host.write_descriptions.empty(), allow_parallel);
    // Phase C (sequential): fold results in exact participant order 0..N-1.
    // What --write-descriptions saves: each output that was read.
    std::vector<SavedDescription> described;
    report.participants.reserve(prepared.size());
    for (std::size_t i = 0; i < prepared.size(); ++i)
    {
        const config::ParticipantConfig& p = report.config->participants[i];
        PreparedParticipant& entry = prepared[i];
        if (entry.finding)
        {
            report.findings.push_back(std::move(*entry.finding));
        }
        if (entry.task_index)
        {
            const detail::DescribeSlot& slot = slots[*entry.task_index];
            if (!slot.run)
            {
                entry.result.status = config::ParticipantStatus::NotDescribed;
            }
            else
            {
                config::DescribeOutcome outcome = config::interpret_describe(p, *slot.run);
                if (outcome.error)
                {
                    report.findings.push_back(std::move(*outcome.error));
                    entry.result.status = config::ParticipantStatus::Failed;
                }
                else
                {
                    entry.result.status = config::ParticipantStatus::Described;
                    entry.result.ecu = std::move(outcome.ecu);
                    if (slot.before && slot.before == slot.after && !entry.working_directory.empty())
                    {
                        SavedDescription& saved = described.emplace_back();
                        saved.name = p.name;
                        saved.command = p.command;
                        saved.executable = *slot.before;
                        saved.working_directory = entry.working_directory;
                        saved.output = slot.run->standard_output;
                    }
                }
            }
        }
        report.participants.push_back(std::move(entry.result));
    }
    const auto save_descriptions = [&]() {
        if (!host.write_descriptions.empty())
        {
            if (const std::string problem =
                    write_saved_descriptions(process::path_from_utf8(host.write_descriptions), described);
                !problem.empty())
            {
                report.findings.push_back(config::Finding{config::Severity::Error, "descriptions-write",
                                                  "cannot write the descriptions to " + host.write_descriptions +
                                                      " (--write-descriptions): " + problem +
                                                      "; the rest of this check is not affected: name a file in a directory "
                                                      "that exists and may be written",
                                                  0, "", ""});
            }
        }
    };
    if (!connect.empty())
    {
        config::ConnectCheck checked = config::check_connections(*report.config, report.participants, connect,
                                                 executables.bridges ? &*executables.bridges : nullptr);
        report.findings.insert(report.findings.end(), checked.findings.begin(), checked.findings.end());
        report.outside = std::move(checked.outside);
    }
    const std::vector<std::string> outside = outside_names(report.outside);
    auto compared = config::check_participants(*report.config, report.participants, version(), outside, connect);
    report.findings.insert(report.findings.end(), compared.begin(), compared.end());
    drop_unusable_commands(report);
    report.run_timing = config::detail::plan_time_step(*report.config, report, intent.stop_at_ms);
    report.run_timing->speed = config::planned_speed(report.time_lock, requested_speed, default_speed);
    report.run_timing->late_tolerance_ms = intent.late_tolerance_ms.value_or(config::kDefaultLateToleranceMs);
    report.stop_at_ms = intent.stop_at_ms;
    report.start_timeout_ms = host.start_timeout_ms;
    report.stop_timeout_ms = host.stop_timeout_ms;
    report.checked_speed = intent.speed;
    report.checked_start_paused = intent.start_paused;
    report.checked_after_scenario = intent.after_scenario;
    if (auto f = config::detail::stop_not_on_step(intent.stop_at_ms, report.run_timing->time_step_ms))
    {
        report.findings.push_back(std::move(*f));
    }
    if (auto f = config::detail::coarse_time_step(*report.run_timing))
    {
        report.findings.push_back(std::move(*f));
    }
    const auto append_network_codec_findings = [&]() {
        for (config::Finding& f : config::check_network_codecs(
                 *report.config, report.file,
                 files_in_directory(path.parent_path(), "the codec file", "the configuration file's directory")))
        {
            report.findings.push_back(std::move(f));
        }
    };
    bool network_codecs_checked = false;
    std::set<std::size_t> prepared_slots;
    std::set<std::size_t> rejected_slots;
    bool prepared_any_standby = false;
    const auto prepare_start = [&](std::size_t i, const PeerActionSource& action, const std::string& file) {
        if (!prepared_slots.insert(i).second)
        {
            return false;
        }
        const config::SimulationConfig& cfg = *report.config;
        const config::ParticipantConfig& p = cfg.participants[i];
        const auto reject = [&](std::string message) {
            report.findings.push_back(peer_action_error(std::move(message), action, file, p.name));
        };
        if (starts != nullptr && !host.descriptions.empty())
        {
            reject("scenario start requires live descriptions for execution");
            return false;
        }
        IndividualStartRequest req;
        req.current_run_id = req.expected_run_id = "static";
        req.run_config = &cfg;
        req.run_participant_base = report.participant_base;
        req.registered_name = p.name;
        req.strict = report.strict;
        req.required_features.emplace_back(ecu_executable::kFeatureAutonomousBatchStart);
        bool missing = false;
        std::optional<SavedDescription> pending_saved;
        IndividualStartOptions source;
        source.describe = [&](const config::ParticipantConfig& participant, const std::filesystem::path& exe,
                              const std::vector<std::string>& args) {
            const bool save = !p.enabled && !host.write_descriptions.empty();
            const auto before = save ? executable_stamp(exe) : std::nullopt;
            auto run = executables.describe(participant, exe, args);
            missing = !run;
            if (before && run && !run->start_error && run->exit_code == 0 && !run->signal &&
                before == executable_stamp(exe))
            {
                const std::string cwd =
                    p.base_dir.empty() ? defaultWorkingDirectory : canonical_directory_utf8(p.base_dir);
                if (!cwd.empty())
                {
                    pending_saved = SavedDescription{p.name, p.command, *before, run->standard_output, cwd};
                }
            }
            return run;
        };
        IndividualStartPreparation prep = prepare_mid_run_individual_start(std::move(req), source);
        if (!prep.ready())
        {
            const auto error = std::ranges::find(prep.findings, config::Severity::Error, &config::Finding::severity);
            std::string reason;
            if (missing)
            {
                reason = "no matching saved description, check again without --descriptions";
            }
            else if (error != prep.findings.end())
            {
                reason = error->message;
            }
            else if (prep.status == config::detail::IndividualStartStatus::SelectionRequired)
            {
                reason = "no unambiguous bus assignment";
            }
            else
            {
                const auto warning =
                    report.strict
                        ? std::ranges::find(prep.findings, config::Severity::Warning, &config::Finding::severity)
                        : prep.findings.end();
                reason = warning != prep.findings.end() ? warning->message : std::string("preparation rejected");
            }
            reject("cannot prepare scenario start " + p.name + ": " + std::move(reason));
            return false;
        }
        if (pending_saved)
        {
            described.push_back(std::move(*pending_saved));
        }
        if (!p.enabled)
        {
            // Keep Disabled status and batch membership. Only schema, recording and sampling need this description.
            report.participants[i].ecu = prep.prepared->result.ecu;
            for (config::Finding& note : report.findings)
            {
                if (note.code == "participant-disabled" && note.participant == p.name)
                {
                    note.message = "participant '" + p.name + "': initially disabled, checked for scenario start";
                }
            }
        }
        if (starts != nullptr)
        {
            starts->push_back(std::move(*prep.prepared));
        }
        return true;
    };
    std::optional<scenario::DerivedManifest> parsed_derived;
    if (!host.derived_manifest.empty())
    {
        std::string derived_text;
        const std::string problem =
            read_request_file_text(process::path_from_utf8(host.derived_manifest), derived_text);
        if (!problem.empty())
        {
            config::Finding f{config::Severity::Error, "file", problem, 0, "", ""};
            f.file = host.derived_manifest;
            report.findings.push_back(std::move(f));
        }
        else
        {
            scenario::DerivedManifestRead derived_read =
                scenario::read_derived_manifest(derived_text, host.derived_manifest);
            for (config::Finding& f : derived_read.findings)
            {
                report.findings.push_back(std::move(f));
            }
            if (derived_read.manifest.has_value())
            {
                parsed_derived = std::move(derived_read.manifest);
            }
        }
    }
    const scenario::DerivedManifest* const derived_ptr = parsed_derived ? &*parsed_derived : nullptr;
    if (intent.scenario && !intent.scenario->empty())
    {
        // A request file's scenario is beside the configuration, as the file's own paths are.
        std::string named = *intent.scenario;
        if (request.origin.has("scenario") && process::path_from_utf8(named).is_relative() && !path.parent_path().empty())
        {
            named = process::shown_path(path.parent_path() / process::path_from_utf8(named));
        }
        if (auto wrong = check_scenario_file(report, intent, named, options.params_for_many, request.origin,
                                             path.parent_path(), network_codecs_checked, prepare_start, rejected_slots,
                                             prepared_any_standby, derived_ptr);
            !wrong.empty())
        {
            save_descriptions();
            if (report.scenario)
            {
                if (!network_codecs_checked)
                {
                    append_network_codec_findings();
                }
                // Multi-case scenario with unselected or unknown case: evaluate hot_eligibility
                // before marking usage=true and preserve the checked configuration, participants,
                // networks, prior findings, and scenario metadata (cases, case_details, params,
                // param_meta, missing_params).
                report.hot_eligibility =
                    evaluate_hot_eligibility(report, options.trace_enabled, /*refuse_fixed_registry=*/true);
                report.usage = true;
                report.findings.insert(report.findings.begin(),
                                       std::make_move_iterator(wrong.begin()),
                                       std::make_move_iterator(wrong.end()));
                finalize(report);
                return report;
            }
            // As for the other usage errors: the findings alone, and no configuration.
            Checked usage;
            usage.file = std::move(report.file);
            usage.strict = report.strict;
            usage.variants = std::move(report.variants);
            usage.file_sha256 = std::move(report.file_sha256);
            usage.peer_files = std::move(report.peer_files);
            usage.inputs_sha256 = std::move(report.inputs_sha256);
            usage.usage = true;
            usage.findings = std::move(wrong);
            finalize(usage);
            return usage;
        }
        if (!network_codecs_checked)
        {
            append_network_codec_findings();
        }
    }
    else
    {
        append_network_codec_findings();
        if (!intent.allow_scenarios)
        {
            std::vector<std::string> unused;
            for (const config::ParamValue& param : intent.params)
            {
                if (param.source == config::ParamSource::RequestFile)
                {
                    unused.push_back(param.name);
                }
            }
            if (!unused.empty())
            {
                report.findings.push_back(unused_request_params(request.origin.file, unused, "this run has no scenario"));
            }
        }
    }
    const bool lifecycle_catalog =
        prepared_any_standby ||
        (report.scenario && report.scenario->scenario && report.scenario->scenario->has_peer_actions);
    if (parsed_derived.has_value())
    {
        const scenario::ScenarioCatalog base_catalog = scenario::scenario_catalog(report, lifecycle_catalog);
        std::vector<config::Finding> derived_findings =
            scenario::validate_derived_manifest(*parsed_derived, base_catalog);
        const bool derived_ok = derived_findings.empty();
        for (config::Finding& f : derived_findings)
        {
            report.findings.push_back(std::move(f));
        }
        if (derived_ok)
        {
            report.derived_manifest = std::move(parsed_derived);
        }
    }
    if (!intent.record.empty())
    {
        const scenario::DerivedManifest* const valid_derived =
            report.derived_manifest ? &*report.derived_manifest : derived_ptr;
        scenario::RecordedVariablesCheck recorded = scenario::check_recorded_variables(
            intent.record, scenario::scenario_catalog(report, lifecycle_catalog, valid_derived));
        report.recorded_variables = std::move(recorded.variables);
        for (config::Finding& finding : recorded.findings)
        {
            report.findings.push_back(std::move(finding));
        }
    }
    if (report.scenario && report.scenario->scenario && report.scenario->scenario->has_peer_actions)
    {
        const scenario::Scenario& sc = *report.scenario->scenario;
        const config::SimulationConfig& cfg = *report.config;
        const auto lifecycle = [](const scenario::ScenarioStep& step) {
            return step.kind == scenario::StepKind::Start || step.kind == scenario::StepKind::Stop;
        };
        const auto first = std::ranges::find_if(sc.steps, lifecycle);
        const auto reject = [&](std::string message, auto action, std::string participant = {}) {
            // An incompatible peer or run mode can apply to the whole batch even when not named directly.
            if (action == sc.steps.end())
            {
                action = first;
            }
            if (action != sc.steps.end())
            {
                report.findings.push_back(peer_action_error(std::move(message), PeerActionSource(*action),
                                                            report.scenario->file, std::move(participant)));
                return;
            }
            report.findings.push_back(config::Finding{config::Severity::Error, "scenario-peer", std::move(message), 0,
                                                      std::move(participant), "", "", report.scenario->file});
        };
        if (std::string reason = scenario_peer_incompatibility_message(report, cfg, sc, intent, host);
            !reason.empty())
        {
            reject(std::move(reason), first);
        }
        for (std::size_t i = 0; i < cfg.participants.size(); ++i)
        {
            const config::ParticipantConfig& p = cfg.participants[i];
            const auto action = std::ranges::find_if(sc.steps, [&](const scenario::ScenarioStep& step) {
                return lifecycle(step) && step.ecu == p.name;
            });
            if (!p.enabled && action == sc.steps.end())
            {
                continue;
            }
            if (rejected_slots.contains(i))
            {
                continue;
            }
            if (std::ranges::find(intent.disable, p.name) != intent.disable.end())
            {
                reject("cannot operate an explicitly disabled ECU: " + p.name, action, p.name);
                continue;
            }
            if (p.manual || !p.required || !p.describe || p.role != config::ParticipantRole::Ecu ||
                (p.enabled && (i >= report.participants.size() || !report.participants[i].ecu ||
                               !config::SeenEcu(p, *report.participants[i].ecu).step() ||
                               !config::SeenEcu(p, *report.participants[i].ecu)
                                    .takes(ecu_executable::kFeatureAutonomousBatchStart))))
            {
                reject("scenario peer actions require managed, required autonomous virtual ECUs: " + p.name, action,
                       p.name);
                continue;
            }
            const auto start = std::ranges::find_if(sc.steps, [&](const scenario::ScenarioStep& step) {
                return step.kind == scenario::StepKind::Start && step.ecu == p.name;
            });
            if (start == sc.steps.end() || !p.enabled)
            {
                continue;
            }
            if (starts == nullptr)
            {
                if (!config::SeenEcu(p, *report.participants[i].ecu).takes(ecu_executable::kFeatureAutonomousLateJoin))
                {
                    reject("scenario start requires autonomous-late-join: " + p.name, start, p.name);
                }
                continue;
            }
            prepare_start(i, PeerActionSource(*start), report.scenario->file);
        }
        // Static check: a scenario may never stop the last live virtual ECU.
        std::set<std::string> live_ecus;
        for (const config::ParticipantConfig& p : cfg.participants)
        {
            if (p.enabled)
            {
                live_ecus.insert(p.name);
            }
        }
        for (const std::size_t idx : sc.execution_step_order())
        {
            const scenario::ScenarioStep& step = sc.steps[idx];
            if (!step.skipped.empty() || step.ecu.empty())
            {
                continue;
            }
            if (step.kind == scenario::StepKind::Stop)
            {
                if (live_ecus.contains(step.ecu))
                {
                    if (live_ecus.size() <= 1)
                    {
                        report.findings.push_back(peer_action_error(
                            "cannot stop the last running virtual ECU: " + step.ecu, PeerActionSource(step),
                            report.scenario->file, step.ecu));
                    }
                    live_ecus.erase(step.ecu);
                }
            }
            else if (step.kind == scenario::StepKind::Start)
            {
                live_ecus.insert(step.ecu);
            }
        }
    }
    save_descriptions();
    check_samples_selection(report, intent, request.origin, /*file_only=*/false);
    if (options.note_unused_record && host.timeline.empty() && !request.origin.file.empty())
    {
        std::vector<std::string> unused_record;
        if (!intent.record.empty() && request.origin.has("record"))
        {
            unused_record.emplace_back("record");
        }
        if (intent.record_after_fail_ms && request.origin.has("record_after_fail_ms"))
        {
            unused_record.emplace_back("record_after_fail_ms");
        }
        if (intent.record_events && request.origin.has("record_events"))
        {
            unused_record.emplace_back("record_events");
        }
        if (intent.record_can && !options.live_can && !host.control && request.origin.has("record_can"))
        {
            unused_record.emplace_back("record_can");
        }
        if (intent.can_max_bytes && !options.live_can && !host.control && request.origin.has("can_max_bytes"))
        {
            unused_record.emplace_back("can_max_bytes");
        }
        if (!unused_record.empty())
        {
            std::string list;
            for (const std::string& key : unused_record)
            {
                list += (list.empty() ? "" : ", ") + key;
            }
            report.findings.push_back(config::Finding{
                config::Severity::Note, "request-record-unused",
                list + " in " + request.origin.file + (unused_record.size() == 1 ? " is" : " are") +
                    " not used because no --timeline file was given; pass --timeline <file> to write a timeline",
                0, "", ""});
        }
    }
    {
        const std::vector<config::FaultEntry> fault_entries =
            collect_fault_entries(*report.config, report.scenario, intent, request.origin);
        if (!fault_entries.empty())
        {
            std::optional<config::FaultTools> fault_tools;
            if (host.descriptions.empty() && !host.tool_directory.empty())
            {
                config::FaultTools ft;
                ft.launcher_dir = host.tool_directory;
                ft.find = [dir = host.tool_directory](std::string_view name) { return find_tool(name, dir); };
                fault_tools = std::move(ft);
            }
            std::vector<config::Finding> fault_findings =
                config::check_faults(*report.config, report.participants, report.run_timing, fault_entries,
                                     fault_tools ? &*fault_tools : nullptr);
            report.findings.insert(report.findings.end(), fault_findings.begin(), fault_findings.end());
        }
    }
    finalize(report);
    return report;
}

} // namespace vehicle_sil::launch
