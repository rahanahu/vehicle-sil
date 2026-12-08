// SPDX-License-Identifier: MIT
#include "vehicle_sil/can_log/c_api.h"
#include "vehicle_sil/can_log/codec_c_api.h"

#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/json/json_writer.hpp"

#include <cstdint>
#include <cstring>
#include <exception>
#include <new>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

struct vsl_can_codec_registry
{
    vehicle_sil::can_codec::CodecRegistry impl;
};

namespace {

using namespace vehicle_sil::can_codec;

thread_local std::string g_codec_last_error;
thread_local std::string g_codec_last_error_json;

void clear_codec_error() noexcept
{
    g_codec_last_error.clear();
    g_codec_last_error_json.clear();
}

int32_t fail_codec(vsl_can_codec_status code, std::string_view msg, std::string_view detail_json = {}) noexcept
{
    try
    {
        g_codec_last_error.assign(msg.data(), msg.size());
        g_codec_last_error_json.assign(detail_json.data(), detail_json.size());
    }
    catch (...)
    {
        // Leave existing thread-local buffers untouched on extreme OOM.
    }
    return static_cast<int32_t>(code);
}

char* dup_utf8(std::string_view text)
{
    char* buf = new char[text.size() + 1u];
    if (!text.empty())
    {
        std::memcpy(buf, text.data(), text.size());
    }
    buf[text.size()] = '\0';
    return buf;
}

bool map_transfer_status(uint8_t raw, TransferStatus& out) noexcept
{
    switch (raw)
    {
    case VSL_CAN_J1939_STATUS_COMPLETE:
        out = TransferStatus::Complete;
        return true;
    case VSL_CAN_J1939_STATUS_IN_PROGRESS:
        out = TransferStatus::InProgress;
        return true;
    case VSL_CAN_J1939_STATUS_INCOMPLETE:
        out = TransferStatus::Incomplete;
        return true;
    case VSL_CAN_J1939_STATUS_ABORTED_BY_SENDER:
        out = TransferStatus::AbortedBySender;
        return true;
    case VSL_CAN_J1939_STATUS_ABORTED_BY_RECEIVER:
        out = TransferStatus::AbortedByReceiver;
        return true;
    case VSL_CAN_J1939_STATUS_TIMED_OUT:
        out = TransferStatus::TimedOut;
        return true;
    case VSL_CAN_J1939_STATUS_REPLACED:
        out = TransferStatus::Replaced;
        return true;
    case VSL_CAN_J1939_STATUS_LOST:
        out = TransferStatus::Lost;
        return true;
    case VSL_CAN_J1939_STATUS_REFUSED:
        out = TransferStatus::Refused;
        return true;
    case VSL_CAN_J1939_STATUS_EVICTED:
        out = TransferStatus::Evicted;
        return true;
    case VSL_CAN_J1939_STATUS_ORPHAN:
        out = TransferStatus::Orphan;
        return true;
    default:
        return false;
    }
}

std::string serialize_items_json(uint64_t codec_revision, const std::vector<SourceSummary>& sources)
{
    vehicle_sil::json::JsonWriter w(/*compact=*/true);
    w.begin_object();
    w.unsigned_integer("codec_revision", codec_revision);
    w.begin_array("items");
    for (const auto& s : sources)
    {
        w.begin_object();
        w.string("id", s.id);
        w.string("network", s.network);
        w.string("filename", s.filename);
        w.unsigned_integer("message_count", s.message_count);
        w.unsigned_integer("raw_count", s.raw_count);
        w.unsigned_integer("j1939_count", s.j1939_count);
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take();
}

std::string serialize_removed_ids_json(uint64_t codec_revision, const std::vector<std::string>& removed_ids)
{
    vehicle_sil::json::JsonWriter w(/*compact=*/true);
    w.begin_object();
    w.unsigned_integer("codec_revision", codec_revision);
    w.begin_array("removed_ids");
    for (const auto& id : removed_ids)
    {
        w.string({}, id);
    }
    w.end_array();
    w.end_object();
    return w.take();
}

std::string serialize_register_summary_json(uint64_t codec_revision, const SourceSummary& s)
{
    vehicle_sil::json::JsonWriter w(/*compact=*/true);
    w.begin_object();
    w.unsigned_integer("codec_revision", codec_revision);
    w.string("id", s.id);
    w.string("network", s.network);
    w.string("filename", s.filename);
    w.unsigned_integer("message_count", s.message_count);
    w.unsigned_integer("raw_count", s.raw_count);
    w.unsigned_integer("j1939_count", s.j1939_count);
    w.end_object();
    return w.take();
}

} // namespace

extern "C" {

const char* vsl_can_codec_last_error(void)
{
    return g_codec_last_error.c_str();
}

const char* vsl_can_codec_last_error_json(void)
{
    return g_codec_last_error_json.c_str();
}

int32_t vsl_can_codec_registry_create(vsl_can_codec_registry** out_registry)
{
    clear_codec_error();
    if (out_registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_registry must not be NULL");
    }
    *out_registry = nullptr;
    try
    {
        *out_registry = new vsl_can_codec_registry();
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory allocating vsl_can_codec_registry");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error creating codec registry");
    }
}

void vsl_can_codec_registry_destroy(vsl_can_codec_registry* registry)
{
    delete registry;
}

int32_t vsl_can_codec_registry_register_json(vsl_can_codec_registry* registry, const char* network,
                                             const char* source_id_or_null, const char* filename,
                                             const char* definition_json, size_t definition_json_len,
                                             char** out_summary_json)
{
    clear_codec_error();
    if (out_summary_json != nullptr)
    {
        *out_summary_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (network == nullptr || *network == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "network must be a non-empty UTF-8 string");
    }
    if (filename == nullptr || *filename == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "filename must be a non-empty UTF-8 string");
    }
    if (definition_json == nullptr && definition_json_len > 0)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "definition_json must not be NULL when length > 0");
    }
    try
    {
        const std::string_view net_sv(network);
        const std::string_view id_sv = (source_id_or_null != nullptr) ? std::string_view(source_id_or_null)
                                                                      : std::string_view{};
        const std::string_view file_sv(filename);
        const std::string_view json_sv = (definition_json != nullptr)
                                             ? std::string_view(definition_json, definition_json_len)
                                             : std::string_view{};

        const RegisterResult res = registry->impl.register_json(net_sv, id_sv, file_sv, json_sv);
        if (!res.ok)
        {
            if (res.is_conflict())
            {
                const std::string detail = conflicts_to_json(res.conflicts, /*compact=*/true);
                return fail_codec(VSL_CAN_CODEC_ERR_CONFLICT, res.error, detail);
            }
            if (res.error.find("is already registered") != std::string::npos)
            {
                return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, res.error);
            }
            return fail_codec(VSL_CAN_CODEC_ERR_INVALID_SCHEMA, res.error);
        }
        if (out_summary_json != nullptr && res.source.has_value())
        {
            const std::string summary = serialize_register_summary_json(res.codec_revision, *res.source);
            *out_summary_json = dup_utf8(summary);
        }
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory registering codec definition");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error registering codec definition");
    }
}

int32_t vsl_can_codec_registry_unregister(vsl_can_codec_registry* registry, const char* source_id)
{
    return vsl_can_codec_registry_unregister_ex(registry, source_id, nullptr);
}

int32_t vsl_can_codec_registry_unregister_ex(vsl_can_codec_registry* registry, const char* source_id,
                                             uint64_t* out_revision)
{
    clear_codec_error();
    if (out_revision != nullptr)
    {
        *out_revision = 0;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (source_id == nullptr || *source_id == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "source_id must be a non-empty UTF-8 string");
    }
    try
    {
        if (!registry->impl.unregister(source_id, out_revision))
        {
            return fail_codec(VSL_CAN_CODEC_ERR_NOT_FOUND,
                              std::string("codec source_id '") + source_id + "' not found");
        }
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory unregistering codec source");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error unregistering codec source");
    }
}

int32_t vsl_can_codec_registry_clear(vsl_can_codec_registry* registry, const char* network_or_null,
                                     char** out_removed_json)
{
    clear_codec_error();
    if (out_removed_json != nullptr)
    {
        *out_removed_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (network_or_null != nullptr && *network_or_null == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG,
                          "network_or_null must be NULL (clear all) or a non-empty network name");
    }
    try
    {
        uint64_t rev = 0;
        const std::vector<std::string> removed = (network_or_null == nullptr)
                                                     ? registry->impl.clear_all(&rev)
                                                     : registry->impl.clear_network(network_or_null, &rev);
        if (out_removed_json != nullptr)
        {
            const std::string json_str = serialize_removed_ids_json(rev, removed);
            *out_removed_json = dup_utf8(json_str);
        }
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory clearing codec registry");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error clearing codec registry");
    }
}

int32_t vsl_can_codec_registry_list_json(const vsl_can_codec_registry* registry, const char* network_or_null,
                                         char** out_json)
{
    clear_codec_error();
    if (out_json != nullptr)
    {
        *out_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (out_json == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_json must not be NULL");
    }
    if (network_or_null != nullptr && *network_or_null == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG,
                          "network_or_null must be NULL (all networks) or a non-empty network name");
    }
    try
    {
        const std::optional<std::string_view> filter =
            (network_or_null != nullptr) ? std::optional<std::string_view>(network_or_null) : std::nullopt;
        uint64_t rev = 0;
        const std::vector<SourceSummary> sources = registry->impl.list_sources(filter, &rev);
        const std::string json_str = serialize_items_json(rev, sources);
        *out_json = dup_utf8(json_str);
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory listing codec sources");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error listing codec sources");
    }
}

int32_t vsl_can_codec_registry_decode_raw_json(const vsl_can_codec_registry* registry, const char* network,
                                               uint32_t can_id, uint8_t extended, uint8_t rtr, const uint8_t* data,
                                               size_t data_len, char** out_json)
{
    clear_codec_error();
    if (out_json != nullptr)
    {
        *out_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (network == nullptr || *network == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "network must be a non-empty UTF-8 string");
    }
    if (out_json == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_json must not be NULL");
    }
    if (extended > 1u)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "extended must be 0 or 1");
    }
    if (rtr > 1u)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "rtr must be 0 or 1");
    }
    const uint32_t max_id = (extended != 0u) ? 0x1FFFFFFFu : 0x7FFu;
    if (can_id > max_id)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG,
                          extended != 0u ? "extended can_id must be <= 0x1FFFFFFF"
                                         : "standard can_id must be <= 0x7FF");
    }
    if (data == nullptr && data_len > 0)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "data must not be NULL when data_len > 0");
    }
    if (data_len > 64u)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "raw CAN frame data_len must be <= 64");
    }
    try
    {
        RawFrameInput input{};
        input.network = network;
        input.can_id = can_id;
        input.extended = (extended != 0u);
        input.rtr = (rtr != 0u);
        input.data = (data_len > 0) ? std::span<const std::uint8_t>(data, data_len)
                                    : std::span<const std::uint8_t>{};

        const DecodeResult decoded = registry->impl.decode_raw(input);
        const std::string json_str = to_json(decoded, /*compact=*/true);
        *out_json = dup_utf8(json_str);
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory decoding raw CAN frame");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error decoding raw CAN frame");
    }
}

int32_t vsl_can_codec_registry_decode_j1939_json(const vsl_can_codec_registry* registry, const char* network,
                                                 uint8_t has_pgn, uint32_t pgn, uint8_t sa, uint8_t has_da, uint8_t da,
                                                 uint8_t transport, uint8_t status, uint8_t has_expected_length,
                                                 uint32_t expected_length, const uint8_t* data, size_t data_len,
                                                 char** out_json)
{
    clear_codec_error();
    if (out_json != nullptr)
    {
        *out_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (network == nullptr || *network == '\0')
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "network must be a non-empty UTF-8 string");
    }
    if (out_json == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_json must not be NULL");
    }
    if (has_pgn > 1u || has_da > 1u || has_expected_length > 1u)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "has_pgn, has_da, and has_expected_length must be 0 or 1");
    }
    if (has_pgn != 0u && pgn > 0x3FFFFu)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "pgn must be <= 0x3FFFF");
    }
    if (transport > VSL_CAN_J1939_TRANSPORT_RTS_CTS)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "invalid J1939 transport value");
    }
    TransferStatus transfer_status{};
    if (!map_transfer_status(status, transfer_status))
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "invalid J1939 status value");
    }
    if (data == nullptr && data_len > 0)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "data must not be NULL when data_len > 0");
    }
    if (data_len > vehicle_sil::j1939::kMaxTransportLength)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "J1939 message data_len must be <= 1785");
    }
    try
    {
        J1939MessageInput input{};
        input.network = network;
        input.has_pgn = (has_pgn != 0u);
        input.pgn = (has_pgn != 0u) ? pgn : 0u;
        input.sa = sa;
        if (has_da != 0u)
        {
            input.da = da;
        }
        input.transfer_status = transfer_status;
        if (has_expected_length != 0u)
        {
            input.expected_length = expected_length;
        }
        input.data = (data_len > 0) ? std::span<const std::uint8_t>(data, data_len)
                                    : std::span<const std::uint8_t>{};

        const DecodeResult decoded = registry->impl.decode_j1939(input);
        const std::string json_str = to_json(decoded, /*compact=*/true);
        *out_json = dup_utf8(json_str);
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory decoding J1939 message");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error decoding J1939 message");
    }
}

int32_t vsl_can_codec_registry_revision(const vsl_can_codec_registry* registry, uint64_t* out_revision)
{
    clear_codec_error();
    if (out_revision != nullptr)
    {
        *out_revision = 0;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (out_revision == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_revision must not be NULL");
    }
    try
    {
        *out_revision = registry->impl.revision();
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error reading codec revision");
    }
}

int32_t vsl_can_codec_registry_decode_summary_batch_json(const vsl_can_codec_registry* registry,
                                                         const vsl_can_codec_batch_item* items, size_t item_count,
                                                         size_t max_signals, uint8_t stringified, char** out_json)
{
    clear_codec_error();
    if (out_json != nullptr)
    {
        *out_json = nullptr;
    }
    if (registry == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "registry must not be NULL");
    }
    if (out_json == nullptr)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "out_json must not be NULL");
    }
    if (items == nullptr && item_count > 0)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "items must not be NULL when item_count > 0");
    }
    if (max_signals < 1u || max_signals > 64u)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "max_signals must be in 1..64");
    }
    try
    {
        std::vector<RowBatchInput> batch;
        batch.reserve(item_count);
        for (size_t i = 0; i < item_count; ++i)
        {
            const auto& raw = items[i];
            if (raw.network == nullptr || *raw.network == '\0')
            {
                return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch item network must be non-empty UTF-8");
            }
            if (raw.data == nullptr && raw.data_len > 0)
            {
                return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch item data must not be NULL when data_len > 0");
            }
            RowBatchInput item{};
            item.network = raw.network;
            item.can_id_or_pgn = raw.can_id_or_pgn;
            item.data = (raw.data_len > 0) ? std::span<const std::uint8_t>(raw.data, raw.data_len)
                                           : std::span<const std::uint8_t>{};

            if (raw.kind == 0u)
            {
                if (raw.extended > 1u || raw.rtr > 1u)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch raw extended and rtr must be 0 or 1");
                }
                const uint32_t max_id = (raw.extended != 0u) ? 0x1FFFFFFFu : 0x7FFu;
                if (raw.can_id_or_pgn > max_id)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch raw can_id exceeds 11-bit/29-bit bound");
                }
                if (raw.data_len > 64u)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch raw CAN data_len must be <= 64");
                }
                item.kind = MatchKind::Raw;
                item.extended = (raw.extended != 0u);
                item.rtr = (raw.rtr != 0u);
            }
            else if (raw.kind == 1u)
            {
                if (raw.has_pgn > 1u || raw.has_da > 1u)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch j1939 has_pgn and has_da must be 0 or 1");
                }
                if (raw.has_pgn != 0u && raw.can_id_or_pgn > 0x3FFFFu)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch j1939 pgn must be <= 0x3FFFF");
                }
                TransferStatus ts{};
                if (!map_transfer_status(raw.transfer_status, ts))
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch invalid J1939 transfer_status");
                }
                if (raw.data_len > vehicle_sil::j1939::kMaxTransportLength)
                {
                    return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch j1939 data_len must be <= 1785");
                }
                item.kind = MatchKind::J1939;
                item.has_pgn = (raw.has_pgn != 0u);
                item.can_id_or_pgn = (raw.has_pgn != 0u) ? raw.can_id_or_pgn : 0u;
                item.sa = raw.sa;
                if (raw.has_da != 0u)
                {
                    item.da = raw.da;
                }
                item.transfer_status = ts;
            }
            else
            {
                return fail_codec(VSL_CAN_CODEC_ERR_INVALID_ARG, "batch item kind must be 0 (Raw) or 1 (J1939)");
            }
            batch.push_back(item);
        }

        const RowBatchResult decoded = registry->impl.decode_row_summaries(batch, max_signals);
        const std::string json_str = (stringified != 0u)
                                         ? row_summaries_stringified_to_json(decoded, /*compact=*/true)
                                         : row_summaries_to_json(decoded, /*compact=*/true);
        *out_json = dup_utf8(json_str);
        return VSL_CAN_CODEC_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_OOM, "out of memory decoding batch CAN summaries");
    }
    catch (const std::exception& e)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_codec(VSL_CAN_CODEC_ERR_INTERNAL, "unknown internal error decoding batch CAN summaries");
    }
}

void vsl_can_codec_string_free(char* ptr)
{
    delete[] ptr;
}

} // extern "C"
