// SPDX-License-Identifier: MIT
//
// Bounded parallel --describe execution for check_file(): runs runnable participant descriptions
// either sequentially (when saved descriptions or a single task are used) or across a capped
// worker pool, writing each result into its own pre-allocated slot so results can be folded in
// original participant order. Internal to libs/launch/src/usecases/.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"

#include <cstddef>
#include <filesystem>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::launch::detail {

/// Normalizes a canonical resolved path for `compute_inputs_sha256` so C++ and Python match on POSIX and Windows.
[[nodiscard]] std::string canonical_inputs_path(const std::filesystem::path& path);

/// Compares two executable launch paths after normalizing relative paths and `.` segments (matching
/// RunParticipants::start_children_with) without dereferencing symbolic links.
[[nodiscard]] bool same_launch_executable_path(const std::filesystem::path& a, const std::filesystem::path& b);

/// Computes the combined SHA-256 over the main configuration digest and all referenced peer files.
[[nodiscard]] std::string compute_inputs_sha256(std::string_view file_sha256,
                                                const std::vector<PeerFileRecord>& peers);

/// Sorts peer file records into deterministic canonical order.
void sort_peer_records(std::vector<PeerFileRecord>& records);

/// Cached outcome of reading one `participants[].peer` path during configuration loading.
struct CachedPeerResult
{
    std::optional<config::PeerDocument> doc{};
    std::string problem{};
};

/// PeerFileReader wrapper that caches peer document reads by written peer path within one load.
[[nodiscard]] config::PeerFileReader make_cached_peer_reader(const std::filesystem::path& directory,
                                                             std::map<std::string, CachedPeerResult>& cache);

/// PeerFileReader wrapper that records each loaded peer file's canonical resolved path and SHA-256.
[[nodiscard]] config::PeerFileReader make_recording_peer_reader(config::PeerFileReader base,
                                                                std::vector<PeerFileRecord>& out);

/// Maximum number of concurrent --describe processes started by one check_file() call.
inline constexpr std::size_t kMaxDescribeConcurrency = 6;

struct DescribeTask
{
    std::size_t participant_index = 0;
    const config::ParticipantConfig* participant = nullptr;
    std::filesystem::path executable{};
    std::vector<std::string> arguments{};
};

struct DescribeSlot
{
    std::optional<ExecutableStamp> before{};
    std::optional<config::DescribeRun> run{};
    std::optional<ExecutableStamp> after{};
};

struct PreparedSingleDescribe
{
    config::ParticipantResult result{};
    std::optional<config::Finding> finding{};
    std::vector<std::string> arguments{};
    std::string working_directory{};
    bool should_describe = false;
};

/// Shared Phase A preparation for one participant: resolves executable, validates executable
/// status, emits found-on-path note when applicable, and prepares --describe arguments and
/// canonical working directory. Used by both batch check_file() and individual peer start.
[[nodiscard]] PreparedSingleDescribe prepare_participant_describe(const config::ParticipantConfig& participant,
                                                                  const std::filesystem::path& default_base,
                                                                  const std::string& default_working_directory);

/// Completes an ExecutableIdentity when OS-level file identity metadata is unavailable by
/// hashing that single target executable with SHA-256. Returns empty string on success, else a
/// diagnostic message (never hashes when `identity.has_os_identity` is already true).
[[nodiscard]] std::string finalize_executable_identity(ExecutableIdentity& identity);

/// Captures ExecutableIdentity for one target executable (using OS identity first, falling back
/// to single-target SHA-256 only when OS identity is unavailable).
[[nodiscard]] std::optional<ExecutableIdentity> capture_executable_identity(const std::filesystem::path& executable,
                                                                            const std::string& working_directory,
                                                                            std::string* error_out = nullptr);

struct SingleDescribeOutcome
{
    config::ParticipantResult result{};
    std::vector<config::Finding> findings{};
    std::string working_directory{};
    std::optional<ExecutableIdentity> identity_before{};
    std::optional<ExecutableIdentity> identity_after{};
};

/// Resolves, verifies pre/post ExecutableIdentity, runs live --describe (never saved
/// descriptions), and interprets the description for a single participant.
[[nodiscard]] SingleDescribeOutcome describe_single_participant(const config::ParticipantConfig& participant,
                                                                const std::filesystem::path& default_base,
                                                                const DescribeSource& describe);

/// Number of workers for `task_count` runnable tasks given `hardware_threads`
/// (typically std::thread::hardware_concurrency()). Returns `task_count` when `task_count <= 1`.
[[nodiscard]] std::size_t describe_worker_count(std::size_t task_count, unsigned int hardware_threads) noexcept;

/// Runs `tasks` through `describe`, writing each task's result into the corresponding slot.
///
/// When `allow_parallel` is true and `tasks.size() > 1`, executes across at most
/// `describe_worker_count()` worker threads (bounded by `kMaxDescribeConcurrency`; if
/// `max_workers_override > 0`, bounded by `min(max_workers_override, kMaxDescribeConcurrency)`).
/// Every spawned thread finishes `describe()` synchronously before moving to the next task or
/// exiting (keeping Linux PR_SET_PDEATHSIG valid for child processes) and is joined before return
/// even if an unexpected exception is thrown.
///
/// When `allow_parallel` is false or `tasks.size() <= 1`, executes strictly sequentially on the
/// calling thread without spawning threads.
[[nodiscard]] std::vector<DescribeSlot> run_describe_tasks(const std::vector<DescribeTask>& tasks,
                                                           const DescribeSource& describe, bool record_stamps,
                                                           bool allow_parallel,
                                                           std::size_t max_workers_override = 0);

} // namespace vehicle_sil::launch::detail
