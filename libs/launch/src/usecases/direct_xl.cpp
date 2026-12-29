// SPDX-License-Identifier: MIT
#include "usecases/local_peer.hpp"
#include "usecases/sha256.hpp"

#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>

namespace vehicle_sil::launch {

bool matches_direct_xl(const std::string& path, const std::string& sha256, const std::string& sil,
                       const std::string& directory)
{
    std::vector<config::Finding> findings;
    auto peer = detail::read_approved_peer(path, sha256, findings);
    if (!peer || peer->command.size() != 1)
    {
        return false;
    }
    peer->enabled = true;
    const auto probe = detail::prepare_participant_describe(*peer, peer->base_dir,
                                                            canonical_directory_utf8(peer->base_dir));
    return probe.should_describe && probe.working_directory == canonical_directory_utf8(process::path_from_utf8(directory)) &&
           detail::same_launch_executable_path(probe.result.executable, process::path_from_utf8(sil));
}

std::optional<std::string> describe_direct_xl(const std::string& path, const std::string& sha256,
                                              const std::string& sil, const std::string& sil_sha256,
                                              const std::string& directory)
{
    std::vector<config::Finding> findings;
    auto peer = detail::read_approved_peer(path, sha256, findings);
    const auto executable = process::path_from_utf8(sil);
    const auto cwd = process::path_from_utf8(directory);
    if (!peer || !executable.is_absolute() || !cwd.is_absolute() || peer->command.size() != 1)
    {
        return std::nullopt;
    }
    peer->enabled = true;
    // The GUI has already selected exactly one administrator-supplied pair. Check the
    // actual command resolved from the definition before running any code from it.
    const auto approve = [&](const std::filesystem::path& resolved, const detail::ExecutableIdentity& identity) {
        std::string bytes;
        return detail::same_launch_executable_path(resolved, executable) &&
               identity.working_directory == canonical_directory_utf8(cwd) &&
               detail::read_executable_bytes(resolved, bytes).empty() && detail::sha256_hex(bytes) == sil_sha256;
    };
    const auto described = detail::describe_approved_peer(
        *peer, peer->base_dir, describe_by_running(std::chrono::seconds(5), peer->base_dir), approve);
    if (described.result.status != config::ParticipantStatus::Described || !described.result.ecu ||
        !described.identity_after || described.identity_after != described.identity_before)
    {
        return std::nullopt;
    }
    const auto& features = described.result.ecu->description.features;
    if (std::find(features.begin(), features.end(), ecu_executable::kFeatureVectorXlDirect) == features.end())
    {
        return std::nullopt;
    }
    json::JsonWriter out;
    out.begin_object();
    out.integer("direct_xl", 1);
    out.string("peer", peer->name);
    out.string("feature", ecu_executable::kFeatureVectorXlDirect);
    out.end_object();
    return out.take();
}

} // namespace vehicle_sil::launch
