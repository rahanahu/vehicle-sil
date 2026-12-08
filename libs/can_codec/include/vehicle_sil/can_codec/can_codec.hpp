// SPDX-License-Identifier: MIT
//
// Runtime CAN & J1939 signal decoder, canonical JSON definition loader, and network-scoped
// definition registry with Q8 overlap/conflict detection (vehicle_sil::can_codec).
// Pure standalone C++20 library: reuses vehicle_sil::j1939::codec bit primitives and
// vehicle_sil::json only (zero SIL Kit, zero rapidyaml, zero gRPC, zero j1939::Network).
#pragma once

#include "vehicle_sil/j1939/codec.hpp"
#include "vehicle_sil/j1939/types.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <shared_mutex>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::can_codec {

/// Which row stream a message definition matches (Q1/Q8: Raw and J1939 coexist on one bus).
enum class MatchKind : std::uint8_t
{
    Raw = 0,
    J1939 = 1,
};

/// Whether a signal evaluates to a physical numeric value or a pure enumeration.
enum class SignalKind : std::uint8_t
{
    Numeric = 0,
    Enum = 1,
};

/// Reconstructed J1939 message transfer status (mirrors vehicle_sil::can_log::CanJ1939MessageStatus).
enum class TransferStatus : std::uint8_t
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

/// Outcome of decoding a raw CAN frame or reconstructed J1939 message row.
enum class DecodeStatus : std::uint8_t
{
    Decoded = 0,            ///< Unique definition matched and all signals were decoded.
    Unmatched = 1,          ///< No registered definition matched the bus/ID/PGN/SA/DA/selector.
    TransferIncomplete = 2, ///< J1939 TP transfer is not Complete (signals empty; zero physical values).
    PayloadTooShort = 3,    ///< Payload has fewer bytes than the matched definition (or selector) requires.
    RtrFrame = 4,           ///< Raw CAN RTR frame carries no payload bytes (signals empty).
};

/// Named raw special-value range [first, last] (two's complement sign-extended to 64 bits if signed).
struct SpecialValueDef
{
    std::string name{};
    std::uint64_t first = 0;
    std::uint64_t last = 0;
    std::uint64_t send = 0;
};

/// Named raw enumerator entry (sign-extended to 64 bits if signed).
struct EnumeratorDef
{
    std::string name{};
    std::uint64_t value = 0;
};

/// Constant bit-field selector disambiguating messages that share a PGN (or CAN ID).
struct SelectorDef
{
    j1939::codec::SignalLayout layout{};
    std::uint64_t value = 0;
};

/// Runtime signal definition inside a MessageDef.
struct SignalDef
{
    std::string name{};
    j1939::codec::SignalLayout layout{};
    SignalKind kind = SignalKind::Numeric;
    std::string unit{};
    std::optional<std::uint32_t> spn{};
    std::string comment{};
    std::vector<SpecialValueDef> special_values{};
    std::vector<EnumeratorDef> enumerators{};
};

/// Runtime message definition (either Raw CAN `can_id` or J1939 `pgn`).
struct MessageDef
{
    std::string name{};
    std::string comment{};
    MatchKind kind = MatchKind::J1939;

    // Raw CAN fields (used iff kind == MatchKind::Raw).
    std::uint32_t can_id = 0;
    bool extended = false;

    // J1939 fields (used iff kind == MatchKind::J1939).
    std::uint32_t pgn = 0;
    std::optional<std::uint8_t> sa{};
    std::optional<std::uint8_t> da{};

    std::uint32_t length = 0;
    std::optional<SelectorDef> selector{};
    std::vector<SignalDef> signals{};
};

/// Parsed and validated canonical JSON definition document (schema_version == 1).
struct DefinitionDocument
{
    std::string source_name{};
    std::vector<MessageDef> messages{};
};

struct ParseDiagnostic
{
    std::string message{};
    std::size_t line = 0; ///< 1-based line in the codec file (0 if unknown)
};

struct ParseDocumentResult
{
    std::optional<DefinitionDocument> document{};
    std::string error{};
    std::vector<ParseDiagnostic> diagnostics{};

    [[nodiscard]] bool ok() const noexcept { return document.has_value() && error.empty() && diagnostics.empty(); }
};

/// Parses and validates a canonical JSON codec definition document (schema_version == 1).
/// `fallback_filename` is used only when the JSON document omits `source_name`.
[[nodiscard]] ParseDocumentResult parse_definition_json(std::string_view json_text,
                                                        std::string_view fallback_filename = {});

/// Validates an in-memory `DefinitionDocument` against the exact same semantic rules enforced by
/// `parse_definition_json()` (bounds, CAN ID / PGN / DA rules, bit overlaps, signal ranges,
/// special values, enumerators, and name uniqueness). Returns true on success; on failure sets
/// `error` and returns false.
[[nodiscard]] bool validate_document(const DefinitionDocument& document, std::string& error);

/// Summary metadata for one registered definition source on a network (bus).
struct SourceSummary
{
    std::string id{};
    std::string network{};
    std::string filename{};
    std::size_t message_count = 0;
    std::size_t raw_count = 0;
    std::size_t j1939_count = 0;
};

/// Read-only snapshot of a registered message definition and its owning source metadata.
struct RegisteredMessageInfo
{
    std::string source_id{};
    std::string network{};
    std::string filename{};
    MessageDef definition{};
};

/// Detailed Q8 overlap conflict between two definitions that could match the same bus and row.
struct ConflictInfo
{
    std::string network{};
    std::string existing_id{};
    std::string existing_file{};
    std::string existing_definition{};
    std::string incoming_file{};
    std::string incoming_definition{};
    std::string reason{};
};

/// Result of CodecRegistry::register_json(). Transactional: on failure nothing is registered.
struct RegisterResult
{
    bool ok = false;
    std::optional<SourceSummary> source{};
    std::string error{};
    std::vector<ConflictInfo> conflicts{};
    std::uint64_t codec_revision = 0;

    [[nodiscard]] bool is_conflict() const noexcept { return !conflicts.empty(); }
};

/// Input view for decoding a Raw CAN frame row.
struct RawFrameInput
{
    std::string_view network{};
    std::uint32_t can_id = 0;
    bool extended = false;
    bool rtr = false;
    std::span<const std::uint8_t> data{};
};

/// Input view for decoding a reconstructed J1939 message row (single-frame or TP 9..1785 B).
struct J1939MessageInput
{
    std::string_view network{};
    std::uint32_t pgn = 0;
    bool has_pgn = true;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    TransferStatus transfer_status = TransferStatus::Complete;
    std::optional<std::uint32_t> expected_length{};
    std::span<const std::uint8_t> data{};
};

/// Matched definition header metadata included in DecodeResult.
struct MatchedDefinitionInfo
{
    std::string name{};
    std::string comment{};
    MatchKind match_kind = MatchKind::J1939;
    std::optional<std::uint32_t> pgn{};
    std::optional<std::uint32_t> can_id{};
    std::optional<bool> extended{};
    std::optional<std::uint8_t> sa{};
    std::optional<std::uint8_t> da{};
    std::uint32_t length = 0;
};

/// One decoded signal value and metadata (64-bit raw values preserved without precision loss).
struct DecodedSignal
{
    std::string name{};
    j1939::codec::SignalState state = j1939::codec::SignalState::Valid;
    bool is_signed = false;
    bool is_enum = false;
    std::uint64_t raw_bits = 0;
    std::int64_t raw_signed = 0;
    std::uint64_t raw_unsigned = 0;
    std::optional<double> physical{};
    std::string unit{};
    std::optional<std::string> enum_name{};
    std::optional<std::string> special_name{};
    std::optional<std::uint32_t> spn{};
    std::uint32_t start_bit = 0;
    std::uint8_t length = 1;
    j1939::codec::ByteOrder byte_order = j1939::codec::ByteOrder::LittleEndian;
    double scale = 1.0;
    double offset = 0.0;
    std::uint64_t raw_min = 0;
    std::uint64_t raw_max = 0;
    std::string comment{};
};

/// Complete result of decoding a Raw CAN frame or J1939 message row.
struct DecodeResult
{
    MatchKind kind = MatchKind::Raw;
    std::string network{};
    bool matched = false;
    DecodeStatus status = DecodeStatus::Unmatched;
    std::optional<TransferStatus> transfer_status{};
    std::optional<std::string> source_id{};
    std::optional<std::string> filename{};
    std::optional<MatchedDefinitionInfo> definition{};
    std::uint32_t payload_length = 0;
    std::optional<std::uint32_t> expected_length{};
    std::optional<std::string> reason{};
    std::vector<DecodedSignal> signals{};
    std::uint64_t codec_revision = 0;
};

/// Default maximum number of signals materialized per list row in `RowDecodeSummary`.
inline constexpr std::size_t kDefaultMaxSummarySignals = 6;

/// Compact list-row projection of one decoded signal (no raw layout metadata).
struct RowDecodedSignalSummary
{
    std::string name{};
    j1939::codec::SignalState state = j1939::codec::SignalState::Valid;
    std::optional<double> physical{};
    std::string unit{};
    std::optional<std::string> label{};
    std::optional<std::string> exact{};
};

/// Bounded list-row projection of a Raw CAN frame or reconstructed J1939 message decode.
struct RowDecodeSummary
{
    DecodeStatus status = DecodeStatus::Unmatched;
    std::optional<TransferStatus> transfer_status{};
    std::optional<std::string> source_id{};
    std::optional<std::string> message_name{};
    std::uint32_t total_signals = 0;
    std::uint32_t error_count = 0;
    std::vector<RowDecodedSignalSummary> signals{};
};

/// Heterogeneous batch input row for `CodecRegistry::decode_row_summaries()`.
struct RowBatchInput
{
    MatchKind kind = MatchKind::Raw;
    std::string_view network{};
    std::uint32_t can_id_or_pgn = 0;
    bool extended = false;
    bool rtr = false;
    bool has_pgn = false;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    TransferStatus transfer_status = TransferStatus::Complete;
    std::span<const std::uint8_t> data{};
};

/// Atomic snapshot of row summaries and the `CodecRegistry::revision()` under which they were decoded.
struct RowBatchResult
{
    std::uint64_t codec_revision = 0;
    std::vector<RowDecodeSummary> items{};
};

/// Thread-safe, network (bus) scoped registry of runtime CAN/J1939 signal definitions with
/// registration-time Q8 overlap/conflict detection and transactional registration.
class CodecRegistry
{
public:
    CodecRegistry();
    ~CodecRegistry();
    CodecRegistry(const CodecRegistry&) = delete;
    CodecRegistry& operator=(const CodecRegistry&) = delete;

    /// Validates `json_text` and registers all messages on `network` atomically.
    /// - `network` and `filename` must be non-empty.
    /// - If `source_id` is empty, a unique ID is auto-generated.
    /// - On schema error or Q8 conflict, leaves the registry completely unchanged.
    [[nodiscard]] RegisterResult register_json(std::string_view network, std::string_view source_id,
                                               std::string_view filename, std::string_view json_text);

    /// Validates an already-parsed `DefinitionDocument` and registers all messages on `network`
    /// atomically using the exact same validation and Q8 conflict detection path as `register_json()`.
    /// - `network` must be non-empty.
    /// - `filename` must be non-empty (falls back to `document.source_name` when empty).
    /// - If `source_id` is empty, a unique ID is auto-generated.
    /// - On validation error or Q8 conflict, leaves the registry completely unchanged.
    [[nodiscard]] RegisterResult register_document(std::string_view network, std::string_view source_id,
                                                   std::string_view filename, DefinitionDocument document);

    /// Removes the registered source `source_id`. Returns true if found and removed.
    bool unregister(std::string_view source_id, std::uint64_t* out_revision = nullptr);

    /// Removes all sources registered on `network`, returning their removed source IDs.
    std::vector<std::string> clear_network(std::string_view network, std::uint64_t* out_revision = nullptr);

    /// Removes all sources across all networks, returning their removed source IDs.
    std::vector<std::string> clear_all(std::uint64_t* out_revision = nullptr);

    /// Returns the monotonically increasing mutation revision of this registry (0 on creation,
    /// incremented once per effective register, unregister, or non-empty clear).
    [[nodiscard]] std::uint64_t revision() const noexcept;

    /// Lists registered sources (all networks if `network` is nullopt, else only `network`).
    [[nodiscard]] std::vector<SourceSummary> list_sources(
        std::optional<std::string_view> network = std::nullopt,
        std::uint64_t* out_revision = nullptr) const;

    /// Lists registered message definitions (all networks if `network` is nullopt, else only `network`),
    /// in deterministic registration order.
    [[nodiscard]] std::vector<RegisteredMessageInfo> list_messages(
        std::optional<std::string_view> network = std::nullopt) const;

    /// Finds all registered message definitions named `message_name` on `network`, in registration order.
    /// Returns multiple entries when multiple sources define the same message name on `network`.
    [[nodiscard]] std::vector<RegisteredMessageInfo> find_messages_by_name(
        std::string_view network, std::string_view message_name) const;

    /// Decodes a Raw CAN frame row using `MatchKind::Raw` definitions registered on `input.network`.
    [[nodiscard]] DecodeResult decode_raw(const RawFrameInput& input) const;

    /// Decodes a reconstructed J1939 message row using `MatchKind::J1939` definitions on `input.network`.
    /// Non-Complete transfers return `DecodeStatus::TransferIncomplete` with empty `signals`.
    [[nodiscard]] DecodeResult decode_j1939(const J1939MessageInput& input) const;

    /// Decodes a heterogeneous batch of Raw CAN frames and/or J1939 messages into bounded list-row
    /// summaries under a single `std::shared_lock`, returning `(codec_revision, items)` atomically.
    [[nodiscard]] RowBatchResult decode_row_summaries(
        std::span<const RowBatchInput> inputs,
        std::size_t max_signals = kDefaultMaxSummarySignals) const;

private:
    struct Impl;
    mutable std::shared_mutex mutex_{};
    std::unique_ptr<Impl> impl_;
};

// ---- Canonical string & JSON serialization helpers ---------------------------------------------

[[nodiscard]] std::string_view to_string(MatchKind kind) noexcept;
[[nodiscard]] std::string_view to_string(TransferStatus status) noexcept;
[[nodiscard]] std::string_view to_string(DecodeStatus status) noexcept;
[[nodiscard]] std::string_view to_string(j1939::codec::SignalState state) noexcept;
[[nodiscard]] std::string_view to_string(j1939::codec::ByteOrder order) noexcept;

/// Serializes `DecodeResult` to the canonical JSON contract (64-bit integers as decimal strings).
[[nodiscard]] std::string to_json(const DecodeResult& result, bool compact = true);

/// Serializes Q8 conflict details as `{"conflicts": [...]}`.
[[nodiscard]] std::string conflicts_to_json(const std::vector<ConflictInfo>& conflicts, bool compact = true);

/// Serializes one `SourceSummary` object.
[[nodiscard]] std::string source_to_json(const SourceSummary& source, bool compact = true);

/// Serializes a list of `SourceSummary` objects as `{"sources": [...]}`.
[[nodiscard]] std::string sources_to_json(const std::vector<SourceSummary>& sources, bool compact = true);

/// Serializes a `RowBatchResult` to structured `{"codec_revision":...,"items":[...]}` JSON.
/// `DecodeStatus::Unmatched` items are serialized as `null`.
[[nodiscard]] std::string row_summaries_to_json(const RowBatchResult& batch, bool compact = true);

/// Serializes a `RowBatchResult` with pre-formatted `"summary_text"` strings (used for
/// comparative 500-row benchmarking against structured `row_summaries_to_json()`).
[[nodiscard]] std::string row_summaries_stringified_to_json(const RowBatchResult& batch, bool compact = true);

} // namespace vehicle_sil::can_codec
