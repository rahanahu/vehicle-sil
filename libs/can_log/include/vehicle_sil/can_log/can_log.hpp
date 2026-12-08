// SPDX-License-Identifier: MIT
//
// Long-duration binary chunked CAN recording ring buffer, query engine, and `.canlog` v1 file
// codec (vehicle_sil::can_log). Pure standalone library (depends only on vehicle_sil::sim_base
// and C++20/OS standard libraries: no scenario, no config, no SIL Kit, no process, no gRPC, no
// Python): shared as the single source of truth by the runner (passive CAN capture), control
// server (live RPC queries), scenario timeline preview reflection, and offline tools.
#pragma once

#include "vehicle_sil/core/sim_time.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::can_log {

// ---- binary format constants (.canlog v1) ------------------------------------------------------

inline constexpr std::array<char, 8> kCanLogFileMagic{'V', 'S', 'L', 'C', 'A', 'N', '0', '1'};
inline constexpr std::array<char, 8> kCanLogFooterMagic{'V', 'S', 'L', 'E', 'N', 'D', '0', '1'};
inline constexpr std::array<char, 4> kCanLogChunkMagic{'C', 'H', 'N', 'K'};

inline constexpr std::uint16_t kCanLogFormatVersion = 1;
inline constexpr std::size_t kCanLogFileHeaderBytes = 64;
inline constexpr std::size_t kCanLogChunkHeaderBytes = 192;
inline constexpr std::size_t kCanLogDropEntryBytes = 40;
inline constexpr std::size_t kCanLogFileFooterBytes = 64;

inline constexpr std::uint32_t kCanLogFileFlagLittleEndian = 1u << 0;
inline constexpr std::uint32_t kCanLogFooterFlagCleanClose = 1u << 0;

inline constexpr std::uint8_t kCanLogCodecNone = 0;
inline constexpr std::uint8_t kCanLogCodecLz4Block = 1;    ///< reserved for future use
inline constexpr std::uint8_t kCanLogCodecZlibDeflate = 2; ///< reserved for future use

inline constexpr std::uint8_t kCanChunkFlagHasStd = 1u << 0;
inline constexpr std::uint8_t kCanChunkFlagHasExt = 1u << 1;
inline constexpr std::uint8_t kCanChunkFlagHasRtr = 1u << 2;
inline constexpr std::uint8_t kCanChunkFlagHasFd = 1u << 3;
inline constexpr std::uint8_t kCanChunkFlagHighNetIdx = 1u << 4;

inline constexpr std::uint8_t kCanFrameFlagExtended = 1u << 0;
inline constexpr std::uint8_t kCanFrameFlagRtr = 1u << 1;
inline constexpr std::uint8_t kCanFrameFlagFd = 1u << 2;

inline constexpr std::uint64_t kDefaultCanMaxBytes = std::uint64_t{64} * 1024 * 1024;
inline constexpr std::uint64_t kMinCanMaxBytes = std::uint64_t{64} * 1024;
inline constexpr std::uint64_t kMaxCanMaxBytes = std::uint64_t{4} * 1024 * 1024 * 1024;
inline constexpr std::uint32_t kDefaultCanChunkTargetBytes = 65536;
inline constexpr std::uint32_t kMinCanChunkTargetBytes = 256;

inline constexpr std::uint32_t kDefaultCanQueryLimit = 500;
inline constexpr std::uint32_t kMaxCanQueryLimit = 2000;
inline constexpr std::uint32_t kDefaultCanScanLimitChunks = 64;
inline constexpr std::uint32_t kMaxCanScanLimitChunks = 256;
inline constexpr std::uint32_t kDefaultCanBucketCount = 120;
inline constexpr std::uint32_t kMaxCanBucketCount = 500;
inline constexpr std::size_t kDefaultCanLatestMaxKeys = 4096;

/// Derives the deterministic sibling `.canlog` path for a `--timeline` file path: replaces a
/// trailing `.json` suffix (case-insensitive) with `.canlog`, otherwise appends `.canlog`.
[[nodiscard]] std::filesystem::path can_log_path_for(const std::filesystem::path& timeline_path);

/// Deterministic SplitMix64 mixing function used identically by C++ and Python Bloom filters.
[[nodiscard]] constexpr std::uint64_t can_log_splitmix64(std::uint64_t x) noexcept
{
    x += 0x9E3779B97F4A7C15ULL;
    x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ULL;
    x = (x ^ (x >> 27)) * 0x94D049BB133111EBULL;
    return x ^ (x >> 31);
}

/// Canonical 29-bit J1939 PGN extraction (matching Python decode_j1939_id).
[[nodiscard]] constexpr std::uint32_t can_j1939_pgn(std::uint32_t extended_id) noexcept
{
    const std::uint32_t r_dp = (extended_id >> 24) & 0x3u;
    const std::uint32_t pf = (extended_id >> 16) & 0xFFu;
    const std::uint32_t ps = (extended_id >> 8) & 0xFFu;
    return (r_dp << 16) | (pf << 8) | (pf < 240u ? 0u : ps);
}

/// IEEE 802.3 CRC-32 (matches Python `zlib.crc32(data) & 0xFFFFFFFF`).
[[nodiscard]] std::uint32_t can_log_crc32(std::span<const std::uint8_t> data) noexcept;

/// Lowercase 64-character hexadecimal FIPS 180-4 SHA-256 over the exact bytes of `data`.
[[nodiscard]] std::string can_log_sha256_hex(std::span<const std::uint8_t> data);

/// Result of staging or atomically writing a `.canlog` file via a unique sibling staging file.
struct CanLogWriteResult
{
    std::string error{};
    std::uint64_t bytes = 0;
    std::string sha256{};                ///< 64 lowercase hex chars on success; empty on error
    std::filesystem::path staging_path{}; ///< non-empty only for `stage_file()` until committed/removed

    [[nodiscard]] bool ok() const noexcept { return error.empty(); }
};

/// Atomically replaces `target_path` with `staging_path` without truncating any existing target in
/// place (preserving open readers under POSIX unlink/rename and Windows `FileRenameInfoEx` /
/// `FILE_SHARE_DELETE`). Returns an empty string on success, or an error description on failure.
[[nodiscard]] std::string atomic_replace_file(const std::filesystem::path& staging_path,
                                              const std::filesystem::path& target_path);

// ---- file identity -----------------------------------------------------------------------------

/// OS-level regular-file identity `(dev, ino, size, mtime_ns)` used to detect atomic same-name
/// replacement, in-place overwrite, truncation, or timestamp updates across platforms.
struct CanFileIdentity
{
    std::uint64_t dev = 0;
    std::uint64_t ino = 0;
    std::uint64_t size = 0;
    std::int64_t mtime_ns = 0;

    [[nodiscard]] constexpr bool operator==(const CanFileIdentity&) const noexcept = default;
};

/// Returns the current regular-file identity at `path` (following symlinks), or `std::nullopt`
/// if `path` does not exist, is not a regular file, or cannot be stat'd.
[[nodiscard]] std::optional<CanFileIdentity> current_path_identity(const std::filesystem::path& path) noexcept;

// ---- data types --------------------------------------------------------------------------------

struct CanRingOptions
{
    std::uint64_t max_bytes = kDefaultCanMaxBytes;
    std::uint32_t chunk_target_bytes = kDefaultCanChunkTargetBytes;
};

/// Deterministic virtual-time cutoff applied on ring close, offline persistence, or snapshot.
/// Admits frames with `(!max_at_ns || at_ns <= *max_at_ns) && (!strict_before_ns || at_ns < *strict_before_ns)`.
struct CanCutoff
{
    std::optional<std::int64_t> max_at_ns{};
    std::optional<std::int64_t> strict_before_ns{};

    [[nodiscard]] constexpr bool admits(std::int64_t at_ns) const noexcept
    {
        if (max_at_ns && at_ns > *max_at_ns)
        {
            return false;
        }
        if (strict_before_ns && at_ns >= *strict_before_ns)
        {
            return false;
        }
        return true;
    }
};

struct CanChunkHeader
{
    std::uint8_t codec = kCanLogCodecNone;
    std::uint8_t chunk_flags = 0;
    std::uint64_t first_seq = 0;
    std::uint32_t frame_count = 0;
    std::uint32_t payload_size = 0;
    std::uint32_t uncompressed_size = 0;
    std::uint32_t payload_crc32 = 0;
    std::int64_t min_at_ns = 0;
    std::int64_t max_at_ns = 0;
    std::uint64_t net_mask = 0;
    std::uint64_t file_offset = 0;
    std::array<std::uint64_t, 8> id_bloom{};
    std::array<std::uint64_t, 4> pgn_bloom{};
    std::array<std::uint64_t, 4> sa_bitmap{};

    [[nodiscard]] constexpr std::uint64_t last_seq() const noexcept
    {
        return frame_count == 0 ? 0 : (first_seq + frame_count - 1);
    }
};

/// Immutable sealed chunk (held via shared_ptr<const CanChunk> so readers operate lock-free).
struct CanChunk
{
    CanChunkHeader header{};
    std::vector<std::uint8_t> payload{};
    /// In-memory per-network frame counts and min timestamps for O(networks) eviction accounting.
    std::vector<std::uint32_t> net_counts{};
    std::vector<std::int64_t> net_min_at_ns{};

    [[nodiscard]] std::size_t stored_bytes() const noexcept
    {
        return kCanLogChunkHeaderBytes + payload.size();
    }
};

struct CanFrameRecord
{
    std::uint64_t seq = 0;
    std::int64_t at_ns = 0;
    std::uint16_t net_idx = 0;
    std::uint32_t id = 0;
    std::uint8_t flags = 0; ///< kCanFrameFlag*
    std::uint8_t dlc = 0;
    std::uint8_t data_len = 0;
    std::array<std::uint8_t, 64> data{};

    [[nodiscard]] constexpr bool extended() const noexcept { return (flags & kCanFrameFlagExtended) != 0; }
    [[nodiscard]] constexpr bool rtr() const noexcept { return (flags & kCanFrameFlagRtr) != 0; }
    [[nodiscard]] constexpr bool fd() const noexcept { return (flags & kCanFrameFlagFd) != 0; }
};

/// Decodes one variable-length `.canlog` frame record at `offset` within `payload`.
/// Returns `false` if `offset` or the record length is out of bounds.
[[nodiscard]] bool decode_can_record_at(std::span<const std::uint8_t> payload, std::size_t offset, std::uint64_t seq,
                                        CanFrameRecord& out, std::size_t& next_offset) noexcept;

struct CanNetworkSummary
{
    std::string name{};
    std::uint64_t total_frames = 0;
    std::uint64_t dropped_frames = 0;
    std::uint64_t untimed_dropped = 0;
    std::optional<std::int64_t> dropped_from_ns{};
    std::optional<std::int64_t> dropped_before_ns{};
};

struct CanRetention
{
    bool available = true;
    bool recording = false;
    bool closed = false;
    bool clean_close = true;
    std::uint64_t max_bytes = kDefaultCanMaxBytes;
    std::uint64_t retained_bytes = 0;
    std::uint32_t chunk_count = 0;
    std::uint32_t chunk_target_bytes = kDefaultCanChunkTargetBytes;
    std::uint64_t total_frames = 0;
    std::uint64_t retained_frames = 0;
    std::uint64_t dropped_frames = 0;
    std::uint64_t untimed_dropped = 0;
    std::uint64_t oldest_seq = 0;
    std::uint64_t latest_seq = 0;
    std::optional<std::int64_t> oldest_at_ns{};
    std::optional<std::int64_t> latest_at_ns{};
};

struct CanSummaryResult
{
    CanRetention retention{};
    std::vector<CanNetworkSummary> can_networks{};
};

/// Lock-free immutable snapshot of retained `CanRingLog` chunks and retention accounting.
struct CanRingSnapshot
{
    CanRetention retention{};
    std::vector<CanNetworkSummary> network_summaries{};
    std::vector<std::shared_ptr<const CanChunk>> chunks{};
};

enum class CanDaKind
{
    Specific, ///< PDU1 (PF < 240) with DA != 0xFF
    Global,   ///< PDU1 (PF < 240) with DA == 0xFF
    None,     ///< PDU2 (PF >= 240)
};

enum class CanScanDirection
{
    Forward,  ///< oldest -> newest starting after after_seq
    Backward, ///< newest -> oldest starting before before_seq (items returned ascending)
};

struct CanFilter
{
    std::vector<std::string> can_networks{};
    std::vector<std::uint32_t> can_ids{};
    std::string can_id_prefix{}; ///< Optional hex prefix (3-rule matchesRawCanId semantics).
    std::optional<bool> extended{};
    std::optional<bool> rtr{};
    std::optional<bool> fd{};
    std::vector<std::uint32_t> pgns{};
    std::string pgn_prefix{}; ///< Optional hex prefix on raw 29-bit frame header PGN (3-rule matchesJ1939Pgn semantics).
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};

    [[nodiscard]] bool has_frame_filter() const noexcept
    {
        auto has_non_ws = [](const std::string& s) noexcept {
            for (const unsigned char ch : s)
            {
                if (ch != ' ' && ch != '\t' && ch != '\n' && ch != '\r' && ch != '\f' && ch != '\v')
                {
                    return true;
                }
            }
            return false;
        };
        return !can_networks.empty() || !can_ids.empty() || has_non_ws(can_id_prefix) || extended.has_value() ||
               rtr.has_value() || fd.has_value() || !pgns.empty() || has_non_ws(pgn_prefix) || !sas.empty() ||
               !das.empty() || da_kind.has_value();
    }
};

/// Evaluates the 3-rule Raw CAN ID hex prefix matcher (exact numeric, zero-padded display prefix,
/// or unpadded minimal hex prefix) used by `CanFilter::can_id_prefix` and GUI `/can`.
[[nodiscard]] bool match_can_id_prefix(std::uint32_t id, bool extended, std::string_view prefix) noexcept;

struct CanQueryRequest
{
    CanFilter filter{};
    CanScanDirection direction = CanScanDirection::Forward;
    std::optional<std::uint64_t> after_seq{};
    std::optional<std::uint64_t> before_seq{};
    std::uint32_t limit = kDefaultCanQueryLimit;
    std::uint32_t scan_limit_chunks = kDefaultCanScanLimitChunks;
    bool allow_unbounded = false;
    bool zero_limit_probe = false;
};

struct CanQueryResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanFrameRecord> items{}; ///< Always in ascending frame_seq order.
    bool has_more = false;
    bool scan_limited = false;
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
    std::uint32_t total_chunks_in_range = 0;
    bool requested_evicted = false;
};

struct CanBucketsRequest
{
    CanFilter filter{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
    std::uint32_t bucket_count = kDefaultCanBucketCount;
    std::uint32_t scan_limit_chunks = kMaxCanScanLimitChunks;
    std::optional<std::uint64_t> after_seq{};
    bool exact = false;
    bool force_empty = false;
    bool allow_unbounded = false;
};

struct CanBucket
{
    std::int64_t from_ns = 0;
    std::int64_t to_ns = 0;
    std::uint64_t count = 0;
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;
};

struct CanBucketsResult
{
    CanRetention retention{};
    std::vector<CanBucket> buckets{};
    bool approximate = false;
    bool complete = true;
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
};

struct CanLatestEntry
{
    CanFrameRecord latest{};
    std::optional<std::vector<std::uint8_t>> prev_data{};
    std::optional<std::uint8_t> prev_dlc{};
    std::uint64_t count = 0;
    std::optional<std::int64_t> last_interval_ns{};
    std::optional<std::int64_t> last_at_ns{};
};

struct CanLatestResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanLatestEntry> entries{}; ///< In first-seen (network, extended, id) insertion order.
    std::uint64_t overflow = 0;
};

struct CanIdStats
{
    std::string network{};
    std::uint32_t id = 0;
    bool extended = false;
    std::uint64_t count = 0;
    std::int64_t first_at_ns = 0;
    std::int64_t last_at_ns = 0;
};

struct CanPgnStats
{
    std::string network{};
    std::uint32_t pgn = 0;
    std::uint64_t count = 0;
    std::vector<std::uint8_t> sources{};
    std::int64_t first_at_ns = 0;
    std::int64_t last_at_ns = 0;
};

struct CanStatsResult
{
    CanRetention retention{};
    std::vector<CanNetworkSummary> can_networks{};
    std::vector<std::pair<std::string, std::uint64_t>> by_network{};
    std::vector<CanIdStats> by_id{};
    std::vector<CanPgnStats> by_pgn{};
    std::uint64_t scanned_frames = 0;
    std::uint32_t scanned_chunks = 0;
    bool complete = true;
};

struct CanDiffOptions
{
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
    std::size_t max_diffs = 20;
};

struct CanDiffFrame
{
    std::int64_t at_ns = 0;
    std::string network{};
    std::uint32_t id = 0;
    std::uint8_t flags = 0; ///< kCanFrameFlag*
    std::uint8_t dlc = 0;
    std::uint8_t data_len = 0;
    std::array<std::uint8_t, 64> data{};

    [[nodiscard]] constexpr bool extended() const noexcept { return (flags & kCanFrameFlagExtended) != 0; }
    [[nodiscard]] constexpr bool rtr() const noexcept { return (flags & kCanFrameFlagRtr) != 0; }
    [[nodiscard]] constexpr bool fd() const noexcept { return (flags & kCanFrameFlagFd) != 0; }
};

struct CanDiffResult
{
    bool identical = true;
    bool requested_evicted_before = false;
    bool requested_evicted_after = false;
    std::vector<CanDiffFrame> only_before{};
    std::vector<CanDiffFrame> only_after{};
    std::uint64_t total_before = 0;
    std::uint64_t total_after = 0;
    std::uint32_t fast_skipped_chunks = 0;
    std::uint32_t scanned_chunks_before = 0;
    std::uint32_t scanned_chunks_after = 0;
};

// ---- in-memory chunked ring buffer -------------------------------------------------------------

/// Thread-safe, byte-budgeted binary chunked ring buffer for CAN frames.
///
/// Concurrency contract:
/// - `mutex_` is strictly a leaf lock (never invokes callbacks, never acquires another lock, never
///   performs disk I/O).
/// - `append()` and `note_untimed_dropped()` hold `mutex_` only for O(1) buffer appends (plus
///   chunk seal/eviction once per ~2,730 frames).
/// - `query()`, `buckets()`, and `snapshot()` hold `mutex_` ONLY to copy metadata and bump
///   `shared_ptr<const CanChunk>` refcounts (plus copying the small active chunk if non-empty),
///   then release `mutex_` before any Bloom check, frame decoding, filtering, or bucket aggregation.
class CanRingLog
{
public:
    using Snapshot = CanRingSnapshot;

    explicit CanRingLog(std::vector<std::string> networks, CanRingOptions options = {});

    /// Appends one timed CAN frame and returns its canonical 1-based monotonic `frame_seq` (0 if closed
    /// or `net_idx` is out of range).
    std::uint64_t append(SimTime at, std::uint16_t net_idx, std::uint32_t id, bool extended, bool rtr, bool fd,
                         std::uint8_t dlc, std::span<const std::uint8_t> data) noexcept;

    /// Records `count` untimed frames rejected because SIL Kit delivered `timestamp < 0`.
    void note_untimed_dropped(std::uint16_t net_idx, std::uint64_t count = 1) noexcept;

    /// Seals any trailing uncommitted active chunk, optionally applies a deterministic virtual-time
    /// cutoff, and transitions the ring to read-only closed state. Idempotent.
    void close(std::optional<CanCutoff> cutoff = std::nullopt);

    [[nodiscard]] const std::vector<std::string>& networks() const noexcept { return networks_; }
    [[nodiscard]] std::uint64_t max_bytes() const noexcept { return max_bytes_; }
    [[nodiscard]] std::uint32_t chunk_target_bytes() const noexcept { return chunk_target_bytes_; }

    [[nodiscard]] CanSummaryResult summary() const;
    [[nodiscard]] CanQueryResult query(const CanQueryRequest& request) const;
    [[nodiscard]] CanBucketsResult buckets(const CanBucketsRequest& request) const;
    /// Aggregates the latest frame, previous payload/DLC, frame count, and exact nanosecond
    /// inter-frame interval per unique `(network, extended, id)` key in first-seen order across
    /// retained chunks outside `mutex_`. Throws `std::invalid_argument` if `max_keys == 0`.
    [[nodiscard]] CanLatestResult latest(std::size_t max_keys = kDefaultCanLatestMaxKeys) const;

    /// Takes a lock-free immutable chunk snapshot (applying optional `cutoff` outside `mutex_`
    /// when needed after copying chunk handles).
    [[nodiscard]] CanRingSnapshot snapshot(std::optional<CanCutoff> cutoff = std::nullopt) const;

    /// Writes the retained chunks (with optional cutoff) to a unique sibling staging file in
    /// `path.parent_path()`, computes exact byte size and SHA-256 while writing, flushes and closes
    /// it, and returns `{error, bytes, sha256, staging_path}` WITHOUT replacing `path` yet. The
    /// caller is responsible for committing via `atomic_replace_file(res.staging_path, path)` or
    /// removing `res.staging_path` on abort.
    [[nodiscard]] CanLogWriteResult stage_file(const std::filesystem::path& path,
                                               std::optional<CanCutoff> cutoff = std::nullopt) const;

    /// Atomically writes the retained chunks (with optional cutoff) to a unique sibling staging
    /// file in `path.parent_path()`, computes exact byte size and SHA-256 while writing, flushes
    /// and closes, then atomically replaces `path` without mutating any existing file in place.
    [[nodiscard]] CanLogWriteResult write_file_atomic(const std::filesystem::path& path,
                                                      std::optional<CanCutoff> cutoff = std::nullopt) const;

    /// Convenience wrapper over `write_file_atomic()` returning an empty string on success, or an
    /// error description on failure.
    [[nodiscard]] std::string write_file(const std::filesystem::path& path,
                                         std::optional<CanCutoff> cutoff = std::nullopt) const;

private:
    struct NetStats
    {
        std::uint64_t total_frames = 0;
        std::uint64_t dropped_frames = 0;
        std::uint64_t untimed_dropped = 0;
        std::optional<std::int64_t> dropped_from_ns{};
    };

    void reset_active_locked();
    void seal_active_locked();
    void evict_locked() noexcept;
    [[nodiscard]] CanRingSnapshot take_snapshot_locked(std::optional<CanCutoff> cutoff) const;
    [[nodiscard]] std::optional<std::int64_t> oldest_kept_for_net_locked(std::size_t net_idx,
                                                                         const CanChunk* active_opt) const noexcept;

    std::vector<std::string> networks_{};
    std::uint64_t max_bytes_ = kDefaultCanMaxBytes;
    std::uint32_t chunk_target_bytes_ = kDefaultCanChunkTargetBytes;

    mutable std::mutex mutex_;
    bool closed_ = false;
    std::uint64_t next_seq_ = 1;
    std::uint64_t total_frames_ = 0;
    std::uint64_t retained_frames_ = 0;
    std::uint64_t dropped_frames_ = 0;
    std::uint64_t untimed_dropped_ = 0;
    std::uint64_t retained_sealed_bytes_ = 0;
    std::vector<NetStats> net_stats_{};
    std::deque<std::shared_ptr<const CanChunk>> sealed_chunks_{};
    std::unique_ptr<CanChunk> active_chunk_{};
};

// ---- offline .canlog v1 file reader ------------------------------------------------------------

/// Offline reader for `.canlog` v1 binary files implementing exact query/summary/buckets parity
/// with `CanRingLog`. Keeps an OS file handle open from `open()` until `close()` or destruction
/// (POSIX `O_RDONLY | O_CLOEXEC` + `pread` + `fstat`; Windows `CreateFileW` with
/// `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` + positional `OVERLAPPED` `ReadFile` +
/// `GetFileInformationByHandle`), guaranteeing that chunk index metadata and chunk payload reads
/// always read from the exact same opened file handle without reopening by path.
///
/// Concurrency contract:
/// - All `const` methods (`summary()`, `query()`, `buckets()`, `stats()`, `diff_can_logs()`,
///   `is_open()`, `path()`, `networks()`, `open_file_identity()`, `live_handle_identity()`,
///   `current_path_identity()`, `has_changed_on_disk()`) are safe to call concurrently from
///   multiple threads on an already-opened instance without external locking.
/// - Mutating lifecycle operations (`open()`, `close()`, move assignment, destruction) require
///   external synchronization with any concurrent callers on the same instance.
class CanLogFileReader
{
public:
    CanLogFileReader() = default;
    ~CanLogFileReader();

    CanLogFileReader(const CanLogFileReader&) = delete;
    CanLogFileReader& operator=(const CanLogFileReader&) = delete;
    CanLogFileReader(CanLogFileReader&& other) noexcept;
    CanLogFileReader& operator=(CanLogFileReader&& other) noexcept;

    /// Opens `path`, validating header/footer/index (falling back to forward chunk recovery if the
    /// footer is missing/truncated, reporting `retention.clean_close = false`) and keeping the OS
    /// file handle open until `close()` or destruction.
    /// Returns empty string on success, or an error description on failure.
    [[nodiscard]] std::string open(const std::filesystem::path& path);

    /// Duplicates an already-open OS regular-file handle (`fd` on POSIX, `HANDLE` cast to
    /// `std::intptr_t` on Windows) and opens the reader on that duplicated handle without reopening
    /// `path` on disk (`path` is recorded for diagnostics and `current_path_identity()` /
    /// `has_changed_on_disk()`). Returns empty string on success, or an error description on failure.
    [[nodiscard]] std::string open_handle(std::intptr_t os_handle, const std::filesystem::path& path = {});

    /// Closes the underlying OS file handle and resets reader state. Idempotent.
    void close() noexcept;

    [[nodiscard]] bool is_open() const noexcept { return open_; }
    [[nodiscard]] const std::filesystem::path& path() const noexcept { return path_; }

    /// Identity of the opened OS file handle captured at `open()` (`std::nullopt` when closed).
    [[nodiscard]] std::optional<CanFileIdentity> open_file_identity() const noexcept { return open_identity_; }

    /// Live `fstat` / `GetFileInformationByHandle` identity of the currently open OS handle
    /// (`std::nullopt` when closed or if the handle can no longer be queried).
    [[nodiscard]] std::optional<CanFileIdentity> live_handle_identity() const noexcept;

    /// Current regular-file identity at the opened path on disk (`std::nullopt` when closed or missing).
    [[nodiscard]] std::optional<CanFileIdentity> current_path_identity() const noexcept;

    /// True when closed, when the opened path on disk no longer matches `open_file_identity()`,
    /// or when the open handle's own size/mtime changed in place since `open()`.
    [[nodiscard]] bool has_changed_on_disk() const noexcept;

    /// Byte size of the currently pinned open OS file handle (`std::nullopt` when closed or if
    /// the handle can no longer be queried). Never reopens by path.
    [[nodiscard]] std::optional<std::uint64_t> file_size() const noexcept;

    /// Computes lowercase 64-hex-character FIPS 180-4 SHA-256 over the currently pinned open OS
    /// file handle without reopening by path. Throws `std::runtime_error` when closed or if reads
    /// fail or the handle changes concurrently.
    [[nodiscard]] std::string file_sha256() const;

    [[nodiscard]] const std::vector<std::string>& networks() const noexcept { return networks_; }
    [[nodiscard]] const std::vector<CanChunkHeader>& chunks() const noexcept { return chunk_index_; }
    [[nodiscard]] const CanRetention& retention() const noexcept { return retention_; }
    [[nodiscard]] const std::vector<CanNetworkSummary>& network_summaries() const noexcept { return network_summaries_; }
    /// Reads and CRC-32-verifies the payload of chunk `chunk_index` from the pinned OS handle into
    /// `scratch`. Throws `std::out_of_range` if `chunk_index >= chunks().size()` or `std::runtime_error`
    /// if closed or on I/O / CRC-32 failure.
    [[nodiscard]] std::span<const std::uint8_t> read_chunk_payload(std::size_t chunk_index,
                                                                   std::vector<std::uint8_t>& scratch) const;
    [[nodiscard]] CanSummaryResult summary() const;
    /// Queries retained frames from the open OS handle. Throws `std::runtime_error` if an on-disk
    /// chunk fails read or CRC-32 verification.
    [[nodiscard]] CanQueryResult query(const CanQueryRequest& request) const;
    /// Computes time-bucket density from the open OS handle. Throws `std::runtime_error` if an
    /// on-disk chunk fails read or CRC-32 verification.
    [[nodiscard]] CanBucketsResult buckets(const CanBucketsRequest& request) const;
    /// Aggregates per-`(network, extended, id)` latest frame, previous payload/DLC, count, and
    /// exact nanosecond inter-frame interval in first-seen order across 100% of retained chunks.
    /// Throws `std::invalid_argument` if `max_keys == 0`, or `std::runtime_error` on chunk read or
    /// CRC-32 failure.
    [[nodiscard]] CanLatestResult latest(std::size_t max_keys = kDefaultCanLatestMaxKeys) const;
    /// Aggregates per-network, per-ID, and per-PGN statistics across 100% of retained chunks with
    /// zero per-frame allocations. Throws `std::runtime_error` on chunk read or CRC-32 failure.
    [[nodiscard]] CanStatsResult stats() const;

    /// Compares two opened `.canlog` files over `[options.from_ns, options.to_ns]` across 100% of
    /// overlapping chunks using CRC-32 + byte-exact chunk fast-skip and timestamp-watermark flushing.
    /// Sets `identical = false` whenever any frame differs or either side evicted frames in range.
    /// Throws `std::runtime_error` on chunk read or CRC-32 failure.
    friend CanDiffResult diff_can_logs(const CanLogFileReader& before, const CanLogFileReader& after,
                                       const CanDiffOptions& options);

private:
    [[nodiscard]] std::string open_from_native_handle(std::intptr_t owned_handle,
                                                      const std::filesystem::path& target_path);
    std::intptr_t native_handle_ = -1;
    bool open_ = false;
    std::filesystem::path path_{};
    std::filesystem::path abs_path_{};
    std::optional<CanFileIdentity> open_identity_{};
    std::vector<std::string> networks_{};
    CanRetention retention_{.available = false};
    std::vector<CanNetworkSummary> network_summaries_{};
    std::vector<CanChunkHeader> chunk_index_{};
};

[[nodiscard]] CanDiffResult diff_can_logs(const CanLogFileReader& before, const CanLogFileReader& after,
                                          const CanDiffOptions& options = {});

} // namespace vehicle_sil::can_log
