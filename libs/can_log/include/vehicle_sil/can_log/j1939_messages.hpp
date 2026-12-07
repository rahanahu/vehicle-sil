// SPDX-License-Identifier: MIT
//
// SAE J1939 1-message=1-row CAN trace reconstruction engine (vehicle_sil::can_log).
// Reuses vehicle_sil::j1939::TransferSniffer per (Run, Bus) for BAM and RTS/CTS (default ACK
// confirmation) with chunk-boundary checkpointing, bounded seek-lookback, and post-reconstruction
// filtering. Shared identically by live CanRingLog (gRPC) and offline CanLogFileReader (C ABI).
#pragma once

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/j1939/transfer_sniffer.hpp"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::can_log {

enum class CanJ1939Transport : std::uint8_t
{
    Single = 0,
    Bam = 1,
    RtsCts = 2,
};

enum class CanJ1939MessageStatus : std::uint8_t
{
    Complete = 0,
    InProgress = 1,
    Incomplete = 2,
    AbortedBySender = 3,
    AbortedByReceiver = 4,
    TimedOut = 5,
    Replaced = 6,
    Lost = 7,
    Refused = 8,
    Evicted = 9,
    Orphan = 10,
};

enum class CanJ1939FrameRole : std::uint8_t
{
    Single = 0,
    Bam = 1,
    Rts = 2,
    Cts = 3,
    Data = 4,
    EndOfMsgAck = 5,
    Abort = 6,
    OrphanData = 7,
    OrphanControl = 8,
    MalformedAnnouncement = 9,
    NoSession = 10,
};

struct CanJ1939Message
{
    std::uint64_t first_seq = 0;            ///< Globally unique immutable ID (= first constituent frame_seq).
    std::uint64_t last_seq = 0;             ///< Last constituent frame_seq observed for this message.
    std::int64_t at_ns = 0;                 ///< SniffedTransfer::time (or single-frame at_ns).
    std::int64_t started_at_ns = 0;         ///< Announcement time (or single-frame at_ns).
    std::optional<std::int64_t> ack_at_ns{}; ///< EndOfMsgAck timestamp when observed, distinct from at_ns.
    std::uint16_t net_idx = 0;
    CanJ1939Transport transport = CanJ1939Transport::Single;
    CanJ1939MessageStatus status = CanJ1939MessageStatus::Complete;
    std::uint8_t abort_reason = 0;          ///< Raw J1939 Abort reason byte when aborted, else 0.
    std::uint8_t priority = 6;              ///< 0..7.
    std::uint32_t pgn = 0;                  ///< Original 18-bit PGN (0 when !has_pgn).
    bool has_pgn = true;                    ///< False only for orphan TP.DT groups without a known original PGN.
    bool pdu1 = false;                      ///< True when original PGN is PDU1 (PF < 240).
    std::uint8_t sa = 0;                    ///< Source address (0..255).
    std::optional<std::uint8_t> da{};       ///< PS for PDU1 single, 0xFF for BAM, target DA for RTS/CTS, nullopt for PDU2 single.
    CanDaKind da_kind = CanDaKind::None;    ///< Specific / Global / None.
    std::uint32_t length = 0;               ///< Reconstructed payload byte length (0 for non-Complete messages).
    std::uint32_t expected_length = 0;      ///< Declared byte length (equals length for Single/Complete; 0 if unknown orphan).
    std::uint16_t packets_expected = 1;     ///< 1 for Single, announced packets for TP, 0 if unknown orphan.
    std::uint16_t packets_received = 1;     ///< 1 for Single, distinct valid DT packets seen for TP.
    std::uint32_t frame_count = 1;          ///< Total constituent raw frames (incl. CTS/EOMA/Abort/retransmits).
    std::uint32_t retransmit_count = 0;     ///< Repeated DT packets + retransmit CTS requests.
    std::uint32_t conflicting_packets = 0;  ///< Repeated DT packets whose bytes differed from the first copy.
    std::vector<std::uint8_t> data{};       ///< Full reconstructed bytes ONLY when status == Complete; empty otherwise.
};

struct CanJ1939ConstituentFrame
{
    CanFrameRecord frame{};
    CanJ1939FrameRole role = CanJ1939FrameRole::Single;
    std::optional<std::uint8_t> tp_seq{}; ///< 1..255 (or 0 if bad) for Data/OrphanData; nullopt otherwise.
    bool retransmit = false;
    bool conflicting = false;
    bool bad_packet = false;
    bool from_responder = false; ///< True for receiver -> sender reverse-direction control frames.
};

struct CanJ1939MessageFilter
{
    std::vector<std::string> can_networks{};
    std::vector<std::uint32_t> pgns{};
    std::string pgn_prefix{}; ///< Optional hex prefix (3-rule matchesJ1939Pgn semantics).
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::vector<CanJ1939Transport> transports{};
    std::vector<CanJ1939MessageStatus> statuses{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
};

struct CanJ1939MessagesRequest
{
    CanJ1939MessageFilter filter{};
    CanScanDirection direction = CanScanDirection::Forward;
    std::optional<std::int64_t> after_at_ns{};
    std::optional<std::uint64_t> after_seq{};
    std::optional<std::int64_t> before_at_ns{};
    std::optional<std::uint64_t> before_seq{};
    std::uint32_t limit = kDefaultCanQueryLimit;
    std::uint32_t scan_limit_chunks = kDefaultCanScanLimitChunks;
    bool allow_unbounded = false;
    bool zero_limit_probe = false;
};

struct CanJ1939MessagesResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanJ1939Message> items{}; ///< Strictly ascending (at_ns, first_seq).
    bool has_more = false;
    bool scan_limited = false;
    std::optional<std::int64_t> cursor_at_ns{};
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
    std::uint32_t total_chunks_in_range = 0;
    bool requested_evicted = false;
    std::uint64_t skipped_non_j1939_frames = 0;
};

struct CanJ1939MessageDetailResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    bool found = false;
    bool evicted = false;
    bool partial_frames_evicted = false;
    CanJ1939Message message{};
    std::vector<CanJ1939ConstituentFrame> frames{}; ///< Chronological ascending raw frame_seq order.
};

/// Exact 3-rule J1939 PGN hex prefix matcher (matching GUI `matchesJ1939Pgn`).
/// Returns `true` when `pgn` (0..0x3FFFF) matches `prefix` (trimmed, optional `0x` prefix, 1..8 hex
/// digits; empty matches everything; invalid syntax matches nothing).
[[nodiscard]] bool match_j1939_pgn_prefix(std::uint32_t pgn, std::string_view prefix) noexcept;

// ---- Shared J1939 protocol rules & active TP session tracker -----------------------------------

inline constexpr std::uint32_t kJ1939PgnTpCm = 0xEC00u;
inline constexpr std::uint32_t kJ1939PgnTpDt = 0xEB00u;

/// Canonical `j1939::SnifferOptions` shared across offline/live trace reconstruction,
/// `RunCanRecorder` dynamic-scenario TP session tracking, and `RunScenarioCanBridge`.
[[nodiscard]] inline j1939::SnifferOptions trace_sniffer_options() noexcept
{
    j1939::SnifferOptions opts;
    opts.broadcasts = true;
    opts.delivery = j1939::SniffDelivery::WhenAcknowledged;
    opts.other_group = j1939::SniffSecondAnnouncement::KeepRunning;
    return opts;
}

/// True when raw CAN frame attributes represent a classic 29-bit data frame (`<= 8` bytes,
/// non-RTR, non-FD) eligible for J1939 single-frame or TP message reconstruction.
[[nodiscard]] constexpr bool is_classic_j1939_frame_fields(bool extended, bool rtr, bool fd, std::uint8_t dlc,
                                                           std::uint8_t data_len) noexcept
{
    return extended && !rtr && !fd && dlc <= 8u && data_len <= 8u;
}

/// True when `pgn` is J1939 Transport Protocol Connection Management (`0xEC00`) or Data Transfer (`0xEB00`).
[[nodiscard]] constexpr bool is_classic_j1939_tp_pgn(std::uint32_t pgn) noexcept
{
    return pgn == kJ1939PgnTpCm || pgn == kJ1939PgnTpDt;
}

/// Decodes a classic 29-bit J1939 CAN identifier and payload view into a `j1939::SniffFrame`.
/// `data` is borrowed only for the lifetime of the returned `SniffFrame`.
[[nodiscard]] constexpr j1939::SniffFrame make_j1939_sniff_frame(SimTime time, std::uint32_t extended_can_id,
                                                                 std::span<const std::uint8_t> data,
                                                                 std::uint64_t tag = 0) noexcept
{
    const std::uint32_t pf = (extended_can_id >> 16) & 0xFFu;
    const auto ps = static_cast<std::uint8_t>((extended_can_id >> 8) & 0xFFu);
    j1939::SniffFrame sf;
    sf.time = time;
    sf.pgn = j1939::Pgn{can_j1939_pgn(extended_can_id)};
    sf.priority = static_cast<std::uint8_t>((extended_can_id >> 26) & 0x7u);
    sf.source = static_cast<std::uint8_t>(extended_can_id & 0xFFu);
    sf.destination = (pf < 240u) ? ps : j1939::kGlobalAddress;
    sf.data = data;
    sf.tag = tag;
    return sf;
}

/// Fixed-slot `(session_id, first_seq, last_seq)` record for an active J1939 TP transfer session.
struct J1939SessionSeqSlot
{
    std::uint64_t session_id = 0; ///< 0 when slot is unoccupied.
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;

    [[nodiscard]] friend constexpr bool operator==(const J1939SessionSeqSlot&,
                                                   const J1939SessionSeqSlot&) noexcept = default;
};

/// Copyable snapshot of active J1939 TP transfer sessions and their `(first_seq, last_seq)` bounds
/// on a single CAN bus.
struct J1939SessionSnapshot
{
    j1939::TransferSniffer::Checkpoint sniffer{};
    std::vector<J1939SessionSeqSlot> session_seqs{};
};

/// Fixed-slot J1939 TP session tracker pairing `j1939::TransferSniffer` with zero-steady-state-allocation
/// `(session_id, first_seq, last_seq)` tracking and optional transfer-end notification.
///
/// Not thread safe: synchronize externally when shared across threads (e.g. `RunCanRecorder::State::mutex`).
class J1939SessionTracker
{
public:
    using TransferEndCallback =
        std::function<void(const j1939::SniffedTransfer& transfer, std::uint64_t first_seq, std::uint64_t last_seq)>;

    explicit J1939SessionTracker(j1939::SnifferOptions options = trace_sniffer_options(),
                                 TransferEndCallback on_end = {});
    ~J1939SessionTracker();

    J1939SessionTracker(const J1939SessionTracker&) = delete;
    J1939SessionTracker& operator=(const J1939SessionTracker&) = delete;
    J1939SessionTracker(J1939SessionTracker&&) = delete;
    J1939SessionTracker& operator=(J1939SessionTracker&&) = delete;

    /// Feeds an already-decoded J1939 `SniffFrame`. Never throws when `on_end` is empty.
    void feed(const j1939::SniffFrame& frame);

    /// Packs a classic 29-bit J1939 CAN frame via `make_j1939_sniff_frame()` and feeds it.
    /// Never throws when `on_end` is empty.
    void feed_frame(SimTime time, std::uint32_t extended_can_id, std::span<const std::uint8_t> data,
                    std::uint64_t seq = 0);

    /// Advances virtual time on the underlying `TransferSniffer` without a frame.
    /// Never throws when `on_end` is empty.
    void advance(SimTime now);

    /// Captures active `TransferSniffer` sessions and occupied `(session_id, first_seq, last_seq)`
    /// slots (`session_id != 0`), sorted ascending by `session_id`.
    [[nodiscard]] J1939SessionSnapshot snapshot() const;

    /// Restores `TransferSniffer` and `(session_id, first_seq, last_seq)` slots from `snap`
    /// without reallocating the pre-sized slot table.
    void restore(const J1939SessionSnapshot& snap);

    [[nodiscard]] std::size_t active_sessions() const noexcept { return sniffer_.active(); }
    [[nodiscard]] std::size_t capacity() const noexcept { return session_seqs_.size(); }
    [[nodiscard]] const j1939::SnifferOptions& options() const noexcept { return sniffer_.options(); }
    [[nodiscard]] const j1939::SnifferStatistics& statistics() const noexcept { return sniffer_.statistics(); }

private:
    void handle_frame_event(const j1939::SniffFrameEvent& ev) noexcept;
    void handle_transfer_end(const j1939::SniffedTransfer& transfer);

    j1939::TransferSniffer sniffer_;
    std::vector<J1939SessionSeqSlot> session_seqs_;
    TransferEndCallback on_end_;
};

/// Thread-safe, per-chunk lazy checkpoint & TP transfer cache shared across repeated queries on a
/// `CanLogFileReader` or live `CanRingLog`. Keyed by immutable chunk `(first_seq, frame_count,
/// payload_crc32)` with automatic eviction pruning when `oldest_seq` advances.
class J1939IndexCache
{
public:
    J1939IndexCache();
    ~J1939IndexCache();
    J1939IndexCache(const J1939IndexCache&) = delete;
    J1939IndexCache& operator=(const J1939IndexCache&) = delete;

    /// Clears all cached checkpoints, chunk summaries, and payload LRU entries.
    void clear() noexcept;

    struct Impl;
    [[nodiscard]] Impl& impl() noexcept { return *impl_; }

private:
    std::unique_ptr<Impl> impl_;
};

/// Reconstructs and queries 1-message=1-row J1939 messages from an open `.canlog` file reader.
/// Throws `std::runtime_error` on chunk read or CRC-32 failure.
[[nodiscard]] CanJ1939MessagesResult query_j1939_messages(const CanLogFileReader& reader,
                                                          const CanJ1939MessagesRequest& request,
                                                          J1939IndexCache* cache = nullptr);

/// Fetches full reconstructed message metadata + chronological constituent raw frames for the
/// message anchored at `first_seq` from an open `.canlog` file reader.
[[nodiscard]] CanJ1939MessageDetailResult get_j1939_message_detail(const CanLogFileReader& reader,
                                                                   std::uint64_t first_seq,
                                                                   J1939IndexCache* cache = nullptr);

/// Reconstructs and queries 1-message=1-row J1939 messages from a live `CanRingLog` snapshot.
[[nodiscard]] CanJ1939MessagesResult query_j1939_messages(const CanRingLog& ring,
                                                          const CanJ1939MessagesRequest& request,
                                                          J1939IndexCache* cache = nullptr);

/// Fetches full reconstructed message metadata + chronological constituent raw frames for the
/// message anchored at `first_seq` from a live `CanRingLog` snapshot.
[[nodiscard]] CanJ1939MessageDetailResult get_j1939_message_detail(const CanRingLog& ring,
                                                                   std::uint64_t first_seq,
                                                                   J1939IndexCache* cache = nullptr);

} // namespace vehicle_sil::can_log
