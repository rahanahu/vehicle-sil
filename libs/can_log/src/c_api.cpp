// SPDX-License-Identifier: MIT
#include "vehicle_sil/can_log/c_api.h"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"

#include <algorithm>
#include <cstring>
#include <filesystem>
#include <functional>
#include <limits>
#include <memory>
#include <new>
#include <shared_mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

struct vsl_can_log_reader
{
    mutable std::shared_mutex mutex;
    vehicle_sil::can_log::CanLogFileReader impl;
    mutable vehicle_sil::can_log::J1939IndexCache j1939_cache;
};

namespace {

using namespace vehicle_sil::can_log;

constexpr size_t aligned_struct_size(size_t raw_size, size_t align) noexcept
{
    return ((raw_size + align - 1u) / align) * align;
}

static_assert(sizeof(vsl_can_file_identity) == 32, "unexpected vsl_can_file_identity layout");
static_assert(sizeof(vsl_can_chunk_meta) == 32, "unexpected vsl_can_chunk_meta layout");
static_assert(sizeof(vsl_can_retention) == 96, "unexpected vsl_can_retention layout");
static_assert(sizeof(vsl_can_frame_record) == 96, "unexpected vsl_can_frame_record layout");
static_assert(sizeof(vsl_can_latest_entry) == 192, "unexpected vsl_can_latest_entry layout");
static_assert(sizeof(vsl_can_query_request) == aligned_struct_size(12 * sizeof(void*), alignof(int64_t)) + 64,
              "unexpected vsl_can_query_request layout");
static_assert(sizeof(vsl_can_buckets_request) == aligned_struct_size(12 * sizeof(void*), alignof(int64_t)) + 48,
              "unexpected vsl_can_buckets_request layout");
static_assert(sizeof(vsl_can_bucket) == 40, "unexpected vsl_can_bucket layout");
static_assert(sizeof(vsl_can_id_stats) == aligned_struct_size(sizeof(void*) + 32, alignof(vsl_can_id_stats)),
              "unexpected vsl_can_id_stats layout");
static_assert(sizeof(vsl_can_pgn_stats) == 2 * sizeof(void*) + 32, "unexpected vsl_can_pgn_stats layout");
static_assert(sizeof(vsl_can_diff_request) == 32, "unexpected vsl_can_diff_request layout");
static_assert(sizeof(vsl_can_diff_frame) == aligned_struct_size(sizeof(void*) + 80, alignof(vsl_can_diff_frame)),
              "unexpected vsl_can_diff_frame layout");
static_assert(sizeof(vsl_can_j1939_messages_request) ==
                  aligned_struct_size(13 * sizeof(void*), alignof(int64_t)) + 72,
              "unexpected vsl_can_j1939_messages_request layout");
static_assert(sizeof(vsl_can_j1939_message) == aligned_struct_size(sizeof(void*) + 88, alignof(vsl_can_j1939_message)),
              "unexpected vsl_can_j1939_message layout");
static_assert(sizeof(vsl_can_j1939_constituent_frame) == 104,
              "unexpected vsl_can_j1939_constituent_frame layout");

thread_local std::string g_last_error;

void clear_error() noexcept
{
    g_last_error.clear();
}

int32_t fail_with(vsl_can_log_status code, std::string_view msg) noexcept
{
    try
    {
        g_last_error.assign(msg.data(), msg.size());
    }
    catch (...)
    {
        // Leave previous or empty buffer intact on extreme OOM.
    }
    return static_cast<int32_t>(code);
}

vsl_can_log_status classify_open_or_read_error(std::string_view msg) noexcept
{
    if (msg.starts_with("CAN log file not found"))
    {
        return VSL_CAN_LOG_ERR_NOT_FOUND;
    }
    if (msg.find("CRC-32") != std::string_view::npos || msg.find("corrupt") != std::string_view::npos ||
        msg.find("invalid CAN log") != std::string_view::npos ||
        msg.find("unsupported CAN log") != std::string_view::npos ||
        msg.find("truncated CAN log") != std::string_view::npos ||
        msg.find("smaller than the 64-byte header") != std::string_view::npos)
    {
        return VSL_CAN_LOG_ERR_CORRUPT;
    }
    return VSL_CAN_LOG_ERR_IO;
}

std::filesystem::path utf8_to_path(const char* utf8)
{
    if (utf8 == nullptr || *utf8 == '\0')
    {
        return {};
    }
    const std::string_view sv(utf8);
    const std::u8string_view u8sv(reinterpret_cast<const char8_t*>(sv.data()), sv.size());
    return std::filesystem::path(u8sv);
}

void fill_identity(const std::optional<CanFileIdentity>& src, uint8_t* out_present,
                   vsl_can_file_identity* out_id) noexcept
{
    if (src.has_value())
    {
        *out_present = 1;
        out_id->dev = src->dev;
        out_id->ino = src->ino;
        out_id->size = src->size;
        out_id->mtime_ns = src->mtime_ns;
    }
    else
    {
        *out_present = 0;
        std::memset(out_id, 0, sizeof(*out_id));
    }
}

void fill_retention(const CanRetention& src, vsl_can_retention& dst) noexcept
{
    std::memset(&dst, 0, sizeof(dst));
    dst.max_bytes = src.max_bytes;
    dst.retained_bytes = src.retained_bytes;
    dst.total_frames = src.total_frames;
    dst.retained_frames = src.retained_frames;
    dst.dropped_frames = src.dropped_frames;
    dst.untimed_dropped = src.untimed_dropped;
    dst.oldest_seq = src.oldest_seq;
    dst.latest_seq = src.latest_seq;
    if (src.oldest_at_ns.has_value())
    {
        dst.oldest_at_ns = *src.oldest_at_ns;
        dst.has_oldest_at_ns = 1u;
    }
    if (src.latest_at_ns.has_value())
    {
        dst.latest_at_ns = *src.latest_at_ns;
        dst.has_latest_at_ns = 1u;
    }
    dst.chunk_count = src.chunk_count;
    dst.chunk_target_bytes = src.chunk_target_bytes;
    dst.available = src.available ? 1u : 0u;
    dst.recording = src.recording ? 1u : 0u;
    dst.closed = src.closed ? 1u : 0u;
    dst.clean_close = src.clean_close ? 1u : 0u;
}

void fill_frame_record(const CanFrameRecord& src, vsl_can_frame_record& dst) noexcept
{
    std::memset(&dst, 0, sizeof(dst));
    dst.seq = src.seq;
    dst.at_ns = src.at_ns;
    dst.id = src.id;
    dst.net_idx = src.net_idx;
    dst.flags = src.flags;
    dst.dlc = src.dlc;
    dst.data_len = std::min<uint8_t>(src.data_len, 64u);
    if (dst.data_len > 0)
    {
        std::memcpy(dst.data, src.data.data(), dst.data_len);
    }
}

struct SummaryOwner
{
    std::vector<std::string> names;
    std::vector<vsl_can_network_summary> networks;
};

struct LatestOwner
{
    std::vector<std::string> network_names;
    std::vector<const char*> network_ptrs;
    std::vector<vsl_can_latest_entry> entries;
};

struct QueryOwner
{
    std::vector<std::string> network_names;
    std::vector<const char*> network_ptrs;
    std::vector<vsl_can_frame_record> items;
};

struct BucketsOwner
{
    std::vector<vsl_can_bucket> buckets;
};

struct StatsOwner
{
    std::vector<std::string> network_names;
    std::vector<vsl_can_network_summary> networks;
    std::vector<std::string> by_network_names;
    std::vector<const char*> by_network_name_ptrs;
    std::vector<uint64_t> by_network_counts;
    std::vector<std::string> id_network_names;
    std::vector<vsl_can_id_stats> by_id;
    std::vector<std::string> pgn_network_names;
    std::vector<std::vector<uint8_t>> pgn_sources;
    std::vector<vsl_can_pgn_stats> by_pgn;
};

struct DiffOwner
{
    std::vector<std::string> before_nets;
    std::vector<vsl_can_diff_frame> only_before;
    std::vector<std::string> after_nets;
    std::vector<vsl_can_diff_frame> only_after;
};

void fill_network_summaries(const std::vector<CanNetworkSummary>& src, std::vector<std::string>& out_names,
                            std::vector<vsl_can_network_summary>& out_networks)
{
    out_names.reserve(src.size());
    out_networks.resize(src.size());
    for (size_t i = 0; i < src.size(); ++i)
    {
        const CanNetworkSummary& ns = src[i];
        out_names.push_back(ns.name);
        vsl_can_network_summary& dst = out_networks[i];
        std::memset(&dst, 0, sizeof(dst));
        dst.name = out_names[i].c_str();
        dst.total_frames = ns.total_frames;
        dst.dropped_frames = ns.dropped_frames;
        dst.untimed_dropped = ns.untimed_dropped;
        if (ns.dropped_from_ns.has_value())
        {
            dst.dropped_from_ns = *ns.dropped_from_ns;
            dst.has_dropped_from_ns = 1u;
        }
        if (ns.dropped_before_ns.has_value())
        {
            dst.dropped_before_ns = *ns.dropped_before_ns;
            dst.has_dropped_before_ns = 1u;
        }
    }
}

void fill_diff_frames(const std::vector<CanDiffFrame>& src, std::vector<std::string>& out_nets,
                      std::vector<vsl_can_diff_frame>& out_frames)
{
    out_nets.reserve(src.size());
    out_frames.resize(src.size());
    for (size_t i = 0; i < src.size(); ++i)
    {
        const CanDiffFrame& fr = src[i];
        out_nets.push_back(fr.network);
        vsl_can_diff_frame& dst = out_frames[i];
        std::memset(&dst, 0, sizeof(dst));
        dst.at_ns = fr.at_ns;
        dst.network = out_nets[i].c_str();
        dst.id = fr.id;
        dst.flags = fr.flags;
        dst.dlc = fr.dlc;
        dst.data_len = std::min<uint8_t>(fr.data_len, 64u);
        if (dst.data_len > 0)
        {
            std::memcpy(dst.data, fr.data.data(), dst.data_len);
        }
    }
}

int32_t populate_filter_from_c(const char* const* networks, size_t network_count, const uint32_t* can_ids,
                               size_t can_id_count, const char* can_id_prefix, const uint32_t* pgns, size_t pgn_count,
                               const char* pgn_prefix, const uint8_t* sas, size_t sa_count, const uint8_t* das,
                               size_t da_count,
                               int32_t da_kind, int8_t extended, int8_t rtr, int8_t fd, uint8_t has_from_ns,
                               int64_t from_ns, uint8_t has_to_ns, int64_t to_ns, CanFilter& out_filter)
{
    if (da_kind != VSL_CAN_DA_KIND_ANY && da_kind != VSL_CAN_DA_KIND_SPECIFIC && da_kind != VSL_CAN_DA_KIND_GLOBAL &&
        da_kind != VSL_CAN_DA_KIND_NONE)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "invalid filter da_kind");
    }
    if ((extended < -1 || extended > 1) || (rtr < -1 || rtr > 1) || (fd < -1 || fd > 1))
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "tri-state filter flags must be -1, 0, or 1");
    }
    if ((network_count > 0 && networks == nullptr) || (can_id_count > 0 && can_ids == nullptr) ||
        (pgn_count > 0 && pgns == nullptr) || (sa_count > 0 && sas == nullptr) || (da_count > 0 && das == nullptr))
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "non-zero filter array count with null pointer");
    }

    out_filter.can_networks.reserve(network_count);
    for (size_t i = 0; i < network_count; ++i)
    {
        if (networks[i] == nullptr)
        {
            return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null network name pointer in request->networks");
        }
        out_filter.can_networks.emplace_back(networks[i]);
    }
    out_filter.can_ids.assign(can_ids, can_ids + can_id_count);
    if (can_id_prefix != nullptr)
    {
        out_filter.can_id_prefix.assign(can_id_prefix);
    }
    out_filter.pgns.assign(pgns, pgns + pgn_count);
    if (pgn_prefix != nullptr)
    {
        out_filter.pgn_prefix.assign(pgn_prefix);
    }
    out_filter.sas.assign(sas, sas + sa_count);
    out_filter.das.assign(das, das + da_count);

    if (extended >= 0)
    {
        out_filter.extended = (extended != 0);
    }
    if (rtr >= 0)
    {
        out_filter.rtr = (rtr != 0);
    }
    if (fd >= 0)
    {
        out_filter.fd = (fd != 0);
    }
    if (da_kind == VSL_CAN_DA_KIND_SPECIFIC)
    {
        out_filter.da_kind = CanDaKind::Specific;
    }
    else if (da_kind == VSL_CAN_DA_KIND_GLOBAL)
    {
        out_filter.da_kind = CanDaKind::Global;
    }
    else if (da_kind == VSL_CAN_DA_KIND_NONE)
    {
        out_filter.da_kind = CanDaKind::None;
    }

    if (has_from_ns != 0)
    {
        out_filter.from_ns = from_ns;
    }
    if (has_to_ns != 0)
    {
        out_filter.to_ns = to_ns;
    }
    return VSL_CAN_LOG_OK;
}

struct J1939MessagesOwner
{
    std::vector<std::string> network_names;
    std::vector<const char*> network_ptrs;
    std::vector<std::vector<uint8_t>> payloads;
    std::vector<vsl_can_j1939_message> items;
};

struct J1939DetailOwner
{
    std::vector<std::string> network_names;
    std::vector<const char*> network_ptrs;
    std::vector<uint8_t> payload;
    std::vector<vsl_can_j1939_constituent_frame> frames;
};

void fill_j1939_message(const CanJ1939Message& src, const uint8_t* data_ptr, vsl_can_j1939_message& dst) noexcept
{
    std::memset(&dst, 0, sizeof(dst));
    dst.first_seq = src.first_seq;
    dst.last_seq = src.last_seq;
    dst.at_ns = src.at_ns;
    dst.started_at_ns = src.started_at_ns;
    if (src.ack_at_ns.has_value())
    {
        dst.ack_at_ns = *src.ack_at_ns;
        dst.has_ack_at_ns = 1u;
    }
    dst.data = data_ptr;
    dst.pgn = src.pgn;
    dst.length = src.length;
    dst.expected_length = src.expected_length;
    dst.frame_count = src.frame_count;
    dst.retransmit_count = src.retransmit_count;
    dst.conflicting_packets = src.conflicting_packets;
    dst.net_idx = src.net_idx;
    dst.packets_expected = src.packets_expected;
    dst.packets_received = src.packets_received;
    dst.transport = static_cast<uint8_t>(src.transport);
    dst.status = static_cast<uint8_t>(src.status);
    dst.abort_reason = src.abort_reason;
    dst.priority = src.priority;
    dst.has_pgn = src.has_pgn ? 1u : 0u;
    dst.pdu1 = src.pdu1 ? 1u : 0u;
    dst.sa = src.sa;
    if (src.da.has_value())
    {
        dst.has_da = 1u;
        dst.da = *src.da;
    }
    dst.da_kind = static_cast<uint8_t>(src.da_kind);
}

bool parse_j1939_messages_request(const vsl_can_j1939_messages_request& req, CanJ1939MessagesRequest& out,
                                  std::string& error)
{
    if (req.network_count > 0 && req.networks == nullptr)
    {
        error = "networks pointer is null with non-zero network_count";
        return false;
    }
    if (req.pgn_count > 0 && req.pgns == nullptr)
    {
        error = "pgns pointer is null with non-zero pgn_count";
        return false;
    }
    if (req.sa_count > 0 && req.sas == nullptr)
    {
        error = "sas pointer is null with non-zero sa_count";
        return false;
    }
    if (req.da_count > 0 && req.das == nullptr)
    {
        error = "das pointer is null with non-zero da_count";
        return false;
    }
    if (req.transport_count > 0 && req.transports == nullptr)
    {
        error = "transports pointer is null with non-zero transport_count";
        return false;
    }
    if (req.status_count > 0 && req.statuses == nullptr)
    {
        error = "statuses pointer is null with non-zero status_count";
        return false;
    }

    out.filter.can_networks.reserve(req.network_count);
    for (size_t i = 0; i < req.network_count; ++i)
    {
        if (req.networks[i] == nullptr)
        {
            error = "networks array contains a null string";
            return false;
        }
        out.filter.can_networks.emplace_back(req.networks[i]);
    }
    out.filter.pgns.reserve(req.pgn_count);
    for (size_t i = 0; i < req.pgn_count; ++i)
    {
        if (req.pgns[i] > 0x3FFFFu)
        {
            error = "pgn filter out of 18-bit range";
            return false;
        }
        out.filter.pgns.push_back(req.pgns[i]);
    }
    if (req.pgn_prefix != nullptr)
    {
        out.filter.pgn_prefix.assign(req.pgn_prefix);
    }
    if (req.sa_count > 0)
    {
        out.filter.sas.assign(req.sas, req.sas + req.sa_count);
    }
    if (req.da_count > 0)
    {
        out.filter.das.assign(req.das, req.das + req.da_count);
    }
    out.filter.transports.reserve(req.transport_count);
    for (size_t i = 0; i < req.transport_count; ++i)
    {
        if (req.transports[i] > VSL_CAN_J1939_TRANSPORT_RTS_CTS)
        {
            error = "transport filter value out of range";
            return false;
        }
        out.filter.transports.push_back(static_cast<CanJ1939Transport>(req.transports[i]));
    }
    out.filter.statuses.reserve(req.status_count);
    for (size_t i = 0; i < req.status_count; ++i)
    {
        if (req.statuses[i] > VSL_CAN_J1939_STATUS_ORPHAN)
        {
            error = "status filter value out of range";
            return false;
        }
        out.filter.statuses.push_back(static_cast<CanJ1939MessageStatus>(req.statuses[i]));
    }
    switch (req.da_kind)
    {
    case VSL_CAN_DA_KIND_ANY: break;
    case VSL_CAN_DA_KIND_SPECIFIC: out.filter.da_kind = CanDaKind::Specific; break;
    case VSL_CAN_DA_KIND_GLOBAL: out.filter.da_kind = CanDaKind::Global; break;
    case VSL_CAN_DA_KIND_NONE: out.filter.da_kind = CanDaKind::None; break;
    default: error = "invalid da_kind enum value"; return false;
    }
    switch (req.direction)
    {
    case VSL_CAN_DIRECTION_FORWARD: out.direction = CanScanDirection::Forward; break;
    case VSL_CAN_DIRECTION_BACKWARD: out.direction = CanScanDirection::Backward; break;
    default: error = "invalid direction enum value"; return false;
    }
    if (req.has_from_ns != 0 && req.has_to_ns != 0 && req.from_ns > req.to_ns)
    {
        error = "from_ns must be <= to_ns";
        return false;
    }
    if (req.has_from_ns != 0)
    {
        out.filter.from_ns = req.from_ns;
    }
    if (req.has_to_ns != 0)
    {
        out.filter.to_ns = req.to_ns;
    }
    if (req.has_after_at_ns != 0)
    {
        out.after_at_ns = req.after_at_ns;
    }
    if (req.has_after_seq != 0)
    {
        out.after_seq = req.after_seq;
    }
    if (req.has_before_at_ns != 0)
    {
        out.before_at_ns = req.before_at_ns;
    }
    if (req.has_before_seq != 0)
    {
        out.before_seq = req.before_seq;
    }
    out.limit = req.limit;
    out.scan_limit_chunks = req.scan_limit_chunks;
    out.zero_limit_probe = (req.zero_limit_probe != 0);
    out.allow_unbounded = (req.allow_unbounded != 0);
    return true;
}

} // namespace

extern "C" {

uint32_t vsl_can_log_c_abi_version(void)
{
    return VSL_CAN_LOG_C_ABI_VERSION;
}

const char* vsl_can_log_last_error(void)
{
    return g_last_error.c_str();
}

int32_t vsl_can_log_reader_create(vsl_can_log_reader** out_reader)
{
    clear_error();
    if (out_reader == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "out_reader is null");
    }
    *out_reader = nullptr;
    try
    {
        *out_reader = new vsl_can_log_reader();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory allocating vsl_can_log_reader");
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error creating vsl_can_log_reader");
    }
}

void vsl_can_log_reader_destroy(vsl_can_log_reader* reader)
{
    delete reader;
}

int32_t vsl_can_log_reader_open(vsl_can_log_reader* reader, const char* utf8_path)
{
    clear_error();
    if (reader == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader is null");
    }
    if (utf8_path == nullptr || *utf8_path == '\0')
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "utf8_path is null or empty");
    }
    try
    {
        const std::unique_lock lock(reader->mutex);
        reader->j1939_cache.clear();
        const std::string err = reader->impl.open(utf8_to_path(utf8_path));
        if (!err.empty())
        {
            return fail_with(classify_open_or_read_error(err), err);
        }
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory opening CAN log file");
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error opening CAN log file");
    }
}

int32_t vsl_can_log_reader_open_handle(vsl_can_log_reader* reader, intptr_t os_handle, const char* utf8_path_or_null)
{
    clear_error();
    if (reader == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader is null");
    }
#ifdef _WIN32
    if (os_handle == -1 || os_handle == 0)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "os_handle is invalid");
    }
#else
    if (os_handle < 0)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "os_handle must be >= 0");
    }
#endif
    try
    {
        const std::unique_lock lock(reader->mutex);
        reader->j1939_cache.clear();
        const std::string err = reader->impl.open_handle(os_handle, utf8_to_path(utf8_path_or_null));
        if (!err.empty())
        {
            return fail_with(classify_open_or_read_error(err), err);
        }
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory opening CAN log handle");
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error opening CAN log handle");
    }
}

int32_t vsl_can_log_reader_close(vsl_can_log_reader* reader)
{
    clear_error();
    if (reader == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader is null");
    }
    try
    {
        const std::unique_lock lock(reader->mutex);
        reader->j1939_cache.clear();
        reader->impl.close();
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error closing CAN log reader");
    }
}

int32_t vsl_can_log_reader_is_open(const vsl_can_log_reader* reader, uint8_t* out_is_open)
{
    clear_error();
    if (reader == nullptr || out_is_open == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_is_open is null");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        *out_is_open = reader->impl.is_open() ? 1u : 0u;
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error checking reader open state");
    }
}

int32_t vsl_can_log_reader_open_file_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                              vsl_can_file_identity* out_identity)
{
    clear_error();
    if (reader == nullptr || out_present == nullptr || out_identity == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null argument to vsl_can_log_reader_open_file_identity");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        fill_identity(reader->impl.open_file_identity(), out_present, out_identity);
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying open_file_identity");
    }
}

int32_t vsl_can_log_reader_live_handle_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                                vsl_can_file_identity* out_identity)
{
    clear_error();
    if (reader == nullptr || out_present == nullptr || out_identity == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null argument to vsl_can_log_reader_live_handle_identity");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        fill_identity(reader->impl.live_handle_identity(), out_present, out_identity);
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying live_handle_identity");
    }
}

int32_t vsl_can_log_reader_current_path_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                                 vsl_can_file_identity* out_identity)
{
    clear_error();
    if (reader == nullptr || out_present == nullptr || out_identity == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null argument to vsl_can_log_reader_current_path_identity");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        fill_identity(reader->impl.current_path_identity(), out_present, out_identity);
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying current_path_identity");
    }
}

int32_t vsl_can_log_current_path_identity(const char* utf8_path, uint8_t* out_present,
                                          vsl_can_file_identity* out_identity)
{
    clear_error();
    if (utf8_path == nullptr || out_present == nullptr || out_identity == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null argument to vsl_can_log_current_path_identity");
    }
    try
    {
        fill_identity(current_path_identity(utf8_to_path(utf8_path)), out_present, out_identity);
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying path identity");
    }
}

int32_t vsl_can_log_reader_has_changed_on_disk(const vsl_can_log_reader* reader, uint8_t* out_changed)
{
    clear_error();
    if (reader == nullptr || out_changed == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_changed is null");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        *out_changed = reader->impl.has_changed_on_disk() ? 1u : 0u;
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying has_changed_on_disk");
    }
}

int32_t vsl_can_log_reader_file_size(const vsl_can_log_reader* reader, uint64_t* out_bytes)
{
    clear_error();
    if (reader == nullptr || out_bytes == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_bytes is null");
    }
    *out_bytes = 0;
    try
    {
        const std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        const std::optional<std::uint64_t> sz = reader->impl.file_size();
        if (!sz.has_value())
        {
            return fail_with(VSL_CAN_LOG_ERR_IO, "failed to query pinned CAN log handle size");
        }
        *out_bytes = *sz;
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying file_size");
    }
}

int32_t vsl_can_log_reader_file_sha256(const vsl_can_log_reader* reader, char* out_hex, size_t out_capacity)
{
    clear_error();
    if (reader == nullptr || out_hex == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_hex is null");
    }
    if (out_capacity < 65u)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "out_capacity must be >= 65 bytes");
    }
    out_hex[0] = '\0';
    try
    {
        const std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        const std::string hex = reader->impl.file_sha256();
        if (hex.size() != 64u)
        {
            return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected SHA-256 hex digest length");
        }
        std::memcpy(out_hex, hex.data(), 64u);
        out_hex[64] = '\0';
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory computing CAN log SHA-256");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_IO, e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error computing CAN log SHA-256");
    }
}

int32_t vsl_can_log_reader_chunk_count(const vsl_can_log_reader* reader, size_t* out_count)
{
    clear_error();
    if (reader == nullptr || out_count == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_count is null");
    }
    try
    {
        const std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            *out_count = 0;
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        *out_count = reader->impl.chunks().size();
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error querying chunk_count");
    }
}

int32_t vsl_can_log_reader_copy_chunks(const vsl_can_log_reader* reader, vsl_can_chunk_meta* out_chunks,
                                       size_t capacity, size_t* out_written)
{
    clear_error();
    if (reader == nullptr || out_written == nullptr || (capacity > 0 && out_chunks == nullptr))
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "invalid argument to vsl_can_log_reader_copy_chunks");
    }
    *out_written = 0;
    try
    {
        const std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        const auto& chunks = reader->impl.chunks();
        const size_t n = std::min(capacity, chunks.size());
        for (size_t i = 0; i < n; ++i)
        {
            const CanChunkHeader& ch = chunks[i];
            vsl_can_chunk_meta& dst = out_chunks[i];
            dst.first_seq = ch.first_seq;
            dst.file_offset = ch.file_offset;
            dst.frame_count = ch.frame_count;
            dst.payload_size = ch.payload_size;
            dst.payload_crc32 = ch.payload_crc32;
            dst.reserved = 0;
        }
        *out_written = n;
        return VSL_CAN_LOG_OK;
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error copying chunk metadata");
    }
}

int32_t vsl_can_log_reader_summary(const vsl_can_log_reader* reader, vsl_can_summary_result* out_result)
{
    clear_error();
    if (reader == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));
    try
    {
        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanSummaryResult sum = reader->impl.summary();
        lock.unlock();
        auto owner = std::make_unique<SummaryOwner>();
        fill_network_summaries(sum.can_networks, owner->names, owner->networks);
        fill_retention(sum.retention, out_result->retention);
        out_result->networks = owner->networks.empty() ? nullptr : owner->networks.data();
        out_result->network_count = owner->networks.size();
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory building summary result");
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_summary");
    }
}

void vsl_can_log_summary_result_free(vsl_can_summary_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<SummaryOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_latest(const vsl_can_log_reader* reader, size_t max_keys, vsl_can_latest_result* out_result)
{
    clear_error();
    if (reader == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));
    if (max_keys < 1)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "max_keys must be >= 1");
    }
    try
    {
        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanLatestResult res = reader->impl.latest(max_keys);
        lock.unlock();
        auto owner = std::make_unique<LatestOwner>();
        owner->network_names = std::move(res.can_networks);
        owner->network_ptrs.reserve(owner->network_names.size());
        for (const std::string& net : owner->network_names)
        {
            owner->network_ptrs.push_back(net.c_str());
        }
        owner->entries.resize(res.entries.size());
        for (size_t i = 0; i < res.entries.size(); ++i)
        {
            const CanLatestEntry& src = res.entries[i];
            vsl_can_latest_entry& dst = owner->entries[i];
            std::memset(&dst, 0, sizeof(dst));
            fill_frame_record(src.latest, dst.latest);
            dst.count = src.count;
            if (src.last_interval_ns.has_value())
            {
                dst.last_interval_ns = *src.last_interval_ns;
                dst.has_last_interval_ns = 1u;
            }
            if (src.last_at_ns.has_value())
            {
                dst.last_at_ns = *src.last_at_ns;
                dst.has_last_at_ns = 1u;
            }
            if (src.prev_data.has_value())
            {
                dst.has_prev_data = 1u;
                dst.prev_data_len = static_cast<uint8_t>(std::min<size_t>(src.prev_data->size(), 64u));
                if (dst.prev_data_len > 0)
                {
                    std::memcpy(dst.prev_data, src.prev_data->data(), dst.prev_data_len);
                }
            }
            if (src.prev_dlc.has_value())
            {
                dst.has_prev_dlc = 1u;
                dst.prev_dlc = *src.prev_dlc;
            }
        }
        fill_retention(res.retention, out_result->retention);
        out_result->networks = owner->network_ptrs.empty() ? nullptr : owner->network_ptrs.data();
        out_result->network_count = owner->network_ptrs.size();
        out_result->entries = owner->entries.empty() ? nullptr : owner->entries.data();
        out_result->entry_count = owner->entries.size();
        out_result->overflow = res.overflow;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::invalid_argument& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, e.what());
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_latest");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_latest");
    }
}

void vsl_can_log_latest_result_free(vsl_can_latest_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<LatestOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_query(const vsl_can_log_reader* reader, const vsl_can_query_request* request,
                                 vsl_can_query_result* out_result)
{
    clear_error();
    if (reader == nullptr || request == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader, request, or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    if (request->direction != VSL_CAN_DIRECTION_FORWARD && request->direction != VSL_CAN_DIRECTION_BACKWARD)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "invalid query direction");
    }
    if (request->has_before_seq != 0 && request->before_seq == 0)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "before_seq must be >= 1");
    }
    if (request->has_from_ns != 0 && request->has_to_ns != 0 && request->from_ns > request->to_ns)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "from_ns must be <= to_ns");
    }

    try
    {
        CanQueryRequest cpp_req{};
        cpp_req.direction =
            request->direction == VSL_CAN_DIRECTION_BACKWARD ? CanScanDirection::Backward : CanScanDirection::Forward;
        const int32_t flt_status = populate_filter_from_c(
            request->networks, request->network_count, request->can_ids, request->can_id_count, request->can_id_prefix,
            request->pgns, request->pgn_count, request->pgn_prefix, request->sas, request->sa_count, request->das,
            request->da_count,
            request->da_kind, request->extended, request->rtr, request->fd, request->has_from_ns, request->from_ns,
            request->has_to_ns, request->to_ns, cpp_req.filter);
        if (flt_status != VSL_CAN_LOG_OK)
        {
            return flt_status;
        }
        if (request->has_after_seq != 0)
        {
            cpp_req.after_seq = request->after_seq;
        }
        if (request->has_before_seq != 0)
        {
            cpp_req.before_seq = request->before_seq;
        }

        cpp_req.limit = request->limit;
        cpp_req.scan_limit_chunks = request->scan_limit_chunks;
        cpp_req.allow_unbounded = (request->allow_unbounded != 0);
        cpp_req.zero_limit_probe = (request->zero_limit_probe != 0);

        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanQueryResult res = reader->impl.query(cpp_req);
        lock.unlock();

        auto owner = std::make_unique<QueryOwner>();
        owner->network_names = std::move(res.can_networks);
        owner->network_ptrs.reserve(owner->network_names.size());
        for (const std::string& net : owner->network_names)
        {
            owner->network_ptrs.push_back(net.c_str());
        }
        owner->items.resize(res.items.size());
        for (size_t i = 0; i < res.items.size(); ++i)
        {
            fill_frame_record(res.items[i], owner->items[i]);
        }

        fill_retention(res.retention, out_result->retention);
        out_result->networks = owner->network_ptrs.empty() ? nullptr : owner->network_ptrs.data();
        out_result->network_count = owner->network_ptrs.size();
        out_result->items = owner->items.empty() ? nullptr : owner->items.data();
        out_result->item_count = owner->items.size();
        if (res.cursor_seq.has_value())
        {
            out_result->cursor_seq = *res.cursor_seq;
            out_result->has_cursor_seq = 1u;
        }
        out_result->scanned_chunks = res.scanned_chunks;
        out_result->skipped_chunks = res.skipped_chunks;
        out_result->total_chunks_in_range = res.total_chunks_in_range;
        out_result->has_more = res.has_more ? 1u : 0u;
        out_result->scan_limited = res.scan_limited ? 1u : 0u;
        out_result->requested_evicted = res.requested_evicted ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_query");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_query");
    }
}

void vsl_can_log_query_result_free(vsl_can_query_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<QueryOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_buckets(const vsl_can_log_reader* reader, const vsl_can_buckets_request* request,
                                   vsl_can_buckets_result* out_result)
{
    clear_error();
    if (reader == nullptr || request == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader, request, or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    if (request->bucket_count < 1u || request->bucket_count > kMaxCanBucketCount)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "bucket_count must be in 1..500");
    }

    try
    {
        CanBucketsRequest cpp_req{};
        const int32_t flt_status = populate_filter_from_c(
            request->networks, request->network_count, request->can_ids, request->can_id_count, request->can_id_prefix,
            request->pgns, request->pgn_count, request->pgn_prefix, request->sas, request->sa_count, request->das,
            request->da_count,
            request->da_kind, request->extended, request->rtr, request->fd, request->has_from_ns, request->from_ns,
            request->has_to_ns, request->to_ns, cpp_req.filter);
        if (flt_status != VSL_CAN_LOG_OK)
        {
            return flt_status;
        }
        cpp_req.from_ns = cpp_req.filter.from_ns;
        cpp_req.to_ns = cpp_req.filter.to_ns;
        if (request->has_after_seq != 0)
        {
            cpp_req.after_seq = request->after_seq;
        }
        cpp_req.bucket_count = request->bucket_count;
        cpp_req.scan_limit_chunks = request->scan_limit_chunks;
        cpp_req.exact = (request->exact != 0);
        cpp_req.force_empty = (request->force_empty != 0);
        cpp_req.allow_unbounded = (request->allow_unbounded != 0);

        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanBucketsResult res = reader->impl.buckets(cpp_req);
        lock.unlock();

        int64_t range_from_ns = 0;
        int64_t range_to_ns = 0;
        if (!res.buckets.empty())
        {
            range_from_ns = res.buckets.front().from_ns;
            range_to_ns = res.buckets.back().to_ns;
        }
        else
        {
            range_from_ns = cpp_req.from_ns.value_or(res.retention.oldest_at_ns.value_or(0));
            range_to_ns = cpp_req.to_ns.value_or(res.retention.latest_at_ns.value_or(range_from_ns));
        }

        auto owner = std::make_unique<BucketsOwner>();
        owner->buckets.resize(res.buckets.size());
        for (size_t i = 0; i < res.buckets.size(); ++i)
        {
            const CanBucket& src = res.buckets[i];
            vsl_can_bucket& dst = owner->buckets[i];
            dst.from_ns = src.from_ns;
            dst.to_ns = src.to_ns;
            dst.count = src.count;
            dst.first_seq = src.first_seq;
            dst.last_seq = src.last_seq;
        }

        fill_retention(res.retention, out_result->retention);
        out_result->range_from_ns = range_from_ns;
        out_result->range_to_ns = range_to_ns;
        out_result->buckets = owner->buckets.empty() ? nullptr : owner->buckets.data();
        out_result->bucket_count = owner->buckets.size();
        if (res.cursor_seq.has_value())
        {
            out_result->cursor_seq = *res.cursor_seq;
            out_result->has_cursor_seq = 1u;
        }
        out_result->scanned_chunks = res.scanned_chunks;
        out_result->skipped_chunks = res.skipped_chunks;
        out_result->approximate = res.approximate ? 1u : 0u;
        out_result->complete = res.complete ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_buckets");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_buckets");
    }
}

void vsl_can_log_buckets_result_free(vsl_can_buckets_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<BucketsOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_stats(const vsl_can_log_reader* reader, vsl_can_stats_result* out_result)
{
    clear_error();
    if (reader == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    try
    {
        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanStatsResult res = reader->impl.stats();
        lock.unlock();

        auto owner = std::make_unique<StatsOwner>();
        fill_network_summaries(res.can_networks, owner->network_names, owner->networks);

        owner->by_network_names.reserve(res.by_network.size());
        owner->by_network_name_ptrs.reserve(res.by_network.size());
        owner->by_network_counts.reserve(res.by_network.size());
        for (const auto& [name, count] : res.by_network)
        {
            owner->by_network_names.push_back(name);
            owner->by_network_name_ptrs.push_back(owner->by_network_names.back().c_str());
            owner->by_network_counts.push_back(count);
        }

        owner->id_network_names.reserve(res.by_id.size());
        owner->by_id.resize(res.by_id.size());
        for (size_t i = 0; i < res.by_id.size(); ++i)
        {
            const CanIdStats& src = res.by_id[i];
            owner->id_network_names.push_back(src.network);
            vsl_can_id_stats& dst = owner->by_id[i];
            std::memset(&dst, 0, sizeof(dst));
            dst.network = owner->id_network_names[i].c_str();
            dst.count = src.count;
            dst.first_at_ns = src.first_at_ns;
            dst.last_at_ns = src.last_at_ns;
            dst.id = src.id;
            dst.extended = src.extended ? 1u : 0u;
        }

        owner->pgn_network_names.reserve(res.by_pgn.size());
        owner->pgn_sources.reserve(res.by_pgn.size());
        owner->by_pgn.resize(res.by_pgn.size());
        for (size_t i = 0; i < res.by_pgn.size(); ++i)
        {
            const CanPgnStats& src = res.by_pgn[i];
            owner->pgn_network_names.push_back(src.network);
            owner->pgn_sources.push_back(src.sources);
            vsl_can_pgn_stats& dst = owner->by_pgn[i];
            std::memset(&dst, 0, sizeof(dst));
            dst.network = owner->pgn_network_names[i].c_str();
            dst.sources = owner->pgn_sources[i].empty() ? nullptr : owner->pgn_sources[i].data();
            dst.source_count = static_cast<uint32_t>(owner->pgn_sources[i].size());
            dst.count = src.count;
            dst.first_at_ns = src.first_at_ns;
            dst.last_at_ns = src.last_at_ns;
            dst.pgn = src.pgn;
        }

        fill_retention(res.retention, out_result->retention);
        out_result->networks = owner->networks.empty() ? nullptr : owner->networks.data();
        out_result->network_count = owner->networks.size();
        out_result->by_network_names =
            owner->by_network_name_ptrs.empty() ? nullptr : owner->by_network_name_ptrs.data();
        out_result->by_network_counts = owner->by_network_counts.empty() ? nullptr : owner->by_network_counts.data();
        out_result->by_network_count = owner->by_network_counts.size();
        out_result->by_id = owner->by_id.empty() ? nullptr : owner->by_id.data();
        out_result->by_id_count = owner->by_id.size();
        out_result->by_pgn = owner->by_pgn.empty() ? nullptr : owner->by_pgn.data();
        out_result->by_pgn_count = owner->by_pgn.size();
        out_result->scanned_frames = res.scanned_frames;
        out_result->scanned_chunks = res.scanned_chunks;
        out_result->complete = res.complete ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_stats");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_stats");
    }
}

void vsl_can_log_stats_result_free(vsl_can_stats_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<StatsOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_diff(const vsl_can_log_reader* before, const vsl_can_log_reader* after,
                         const vsl_can_diff_request* request, vsl_can_diff_result* out_result)
{
    clear_error();
    if (before == nullptr || after == nullptr || request == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "before, after, request, or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    try
    {
        CanDiffOptions opts{};
        if (request->has_from_ns != 0)
        {
            opts.from_ns = request->from_ns;
        }
        if (request->has_to_ns != 0)
        {
            opts.to_ns = request->to_ns;
        }
        opts.max_diffs =
            static_cast<size_t>(std::min<uint64_t>(request->max_diffs, std::numeric_limits<size_t>::max()));

        std::shared_lock<std::shared_mutex> lock_first;
        std::shared_lock<std::shared_mutex> lock_second;
        if (before == after)
        {
            lock_first = std::shared_lock(before->mutex);
        }
        else if (std::less<const vsl_can_log_reader*>{}(before, after))
        {
            lock_first = std::shared_lock(before->mutex);
            lock_second = std::shared_lock(after->mutex);
        }
        else
        {
            lock_first = std::shared_lock(after->mutex);
            lock_second = std::shared_lock(before->mutex);
        }

        if (!before->impl.is_open() || !after->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanDiffResult res = diff_can_logs(before->impl, after->impl, opts);
        if (lock_second.owns_lock())
        {
            lock_second.unlock();
        }
        lock_first.unlock();

        auto owner = std::make_unique<DiffOwner>();
        fill_diff_frames(res.only_before, owner->before_nets, owner->only_before);
        fill_diff_frames(res.only_after, owner->after_nets, owner->only_after);

        out_result->only_before = owner->only_before.empty() ? nullptr : owner->only_before.data();
        out_result->only_before_count = owner->only_before.size();
        out_result->only_after = owner->only_after.empty() ? nullptr : owner->only_after.data();
        out_result->only_after_count = owner->only_after.size();
        out_result->total_before = res.total_before;
        out_result->total_after = res.total_after;
        out_result->fast_skipped_chunks = res.fast_skipped_chunks;
        out_result->scanned_chunks_before = res.scanned_chunks_before;
        out_result->scanned_chunks_after = res.scanned_chunks_after;
        out_result->identical = res.identical ? 1u : 0u;
        out_result->requested_evicted_before = res.requested_evicted_before ? 1u : 0u;
        out_result->requested_evicted_after = res.requested_evicted_after ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_diff");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_diff");
    }
}

void vsl_can_log_diff_result_free(vsl_can_diff_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<DiffOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_j1939_messages(const vsl_can_log_reader* reader,
                                          const vsl_can_j1939_messages_request* request,
                                          vsl_can_j1939_messages_result* out_result)
{
    clear_error();
    if (reader == nullptr || request == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader, request, or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    try
    {
        CanJ1939MessagesRequest cpp_req{};
        std::string parse_err;
        if (!parse_j1939_messages_request(*request, cpp_req, parse_err))
        {
            return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, parse_err);
        }

        CanJ1939MessagesResult res;
        {
            const std::shared_lock lock(reader->mutex);
            if (!reader->impl.is_open())
            {
                return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
            }
            res = query_j1939_messages(reader->impl, cpp_req, &reader->j1939_cache);
        }

        auto owner = std::make_unique<J1939MessagesOwner>();
        owner->network_names = std::move(res.can_networks);
        owner->network_ptrs.reserve(owner->network_names.size());
        for (const auto& name : owner->network_names)
        {
            owner->network_ptrs.push_back(name.c_str());
        }
        owner->payloads.reserve(res.items.size());
        owner->items.resize(res.items.size());
        for (size_t i = 0; i < res.items.size(); ++i)
        {
            owner->payloads.push_back(std::move(res.items[i].data));
            const uint8_t* ptr = owner->payloads.back().empty() ? nullptr : owner->payloads.back().data();
            fill_j1939_message(res.items[i], ptr, owner->items[i]);
        }

        fill_retention(res.retention, out_result->retention);
        out_result->networks = owner->network_ptrs.empty() ? nullptr : owner->network_ptrs.data();
        out_result->network_count = owner->network_ptrs.size();
        out_result->items = owner->items.empty() ? nullptr : owner->items.data();
        out_result->item_count = owner->items.size();
        if (res.cursor_at_ns.has_value())
        {
            out_result->cursor_at_ns = *res.cursor_at_ns;
            out_result->has_cursor_at_ns = 1u;
        }
        if (res.cursor_seq.has_value())
        {
            out_result->cursor_seq = *res.cursor_seq;
            out_result->has_cursor_seq = 1u;
        }
        out_result->skipped_non_j1939_frames = res.skipped_non_j1939_frames;
        out_result->scanned_chunks = res.scanned_chunks;
        out_result->skipped_chunks = res.skipped_chunks;
        out_result->total_chunks_in_range = res.total_chunks_in_range;
        out_result->has_more = res.has_more ? 1u : 0u;
        out_result->scan_limited = res.scan_limited ? 1u : 0u;
        out_result->requested_evicted = res.requested_evicted ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_j1939_messages");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_j1939_messages");
    }
}

void vsl_can_log_j1939_messages_result_free(vsl_can_j1939_messages_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<J1939MessagesOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

int32_t vsl_can_log_reader_j1939_message_detail(const vsl_can_log_reader* reader, uint64_t first_seq,
                                                vsl_can_j1939_message_detail_result* out_result)
{
    clear_error();
    if (reader == nullptr || out_result == nullptr)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "reader or out_result is null");
    }
    std::memset(out_result, 0, sizeof(*out_result));

    try
    {
        CanJ1939MessageDetailResult res;
        {
            const std::shared_lock lock(reader->mutex);
            if (!reader->impl.is_open())
            {
                return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
            }
            res = get_j1939_message_detail(reader->impl, first_seq, &reader->j1939_cache);
        }

        auto owner = std::make_unique<J1939DetailOwner>();
        owner->network_names = std::move(res.can_networks);
        owner->network_ptrs.reserve(owner->network_names.size());
        for (const auto& name : owner->network_names)
        {
            owner->network_ptrs.push_back(name.c_str());
        }
        owner->payload = std::move(res.message.data);
        const uint8_t* data_ptr = owner->payload.empty() ? nullptr : owner->payload.data();
        if (res.found)
        {
            fill_j1939_message(res.message, data_ptr, out_result->message);
        }
        owner->frames.resize(res.frames.size());
        for (size_t i = 0; i < res.frames.size(); ++i)
        {
            const CanJ1939ConstituentFrame& src = res.frames[i];
            vsl_can_j1939_constituent_frame& dst = owner->frames[i];
            std::memset(&dst, 0, sizeof(dst));
            fill_frame_record(src.frame, dst.frame);
            dst.role = static_cast<uint8_t>(src.role);
            if (src.tp_seq.has_value())
            {
                dst.has_tp_seq = 1u;
                dst.tp_seq = *src.tp_seq;
            }
            dst.retransmit = src.retransmit ? 1u : 0u;
            dst.conflicting = src.conflicting ? 1u : 0u;
            dst.bad_packet = src.bad_packet ? 1u : 0u;
            dst.from_responder = src.from_responder ? 1u : 0u;
        }

        fill_retention(res.retention, out_result->retention);
        out_result->networks = owner->network_ptrs.empty() ? nullptr : owner->network_ptrs.data();
        out_result->network_count = owner->network_ptrs.size();
        out_result->frames = owner->frames.empty() ? nullptr : owner->frames.data();
        out_result->frame_count = owner->frames.size();
        out_result->found = res.found ? 1u : 0u;
        out_result->evicted = res.evicted ? 1u : 0u;
        out_result->partial_frames_evicted = res.partial_frames_evicted ? 1u : 0u;
        out_result->_owner = owner.release();
        return VSL_CAN_LOG_OK;
    }
    catch (const std::bad_alloc&)
    {
        return fail_with(VSL_CAN_LOG_ERR_OOM, "out of memory in vsl_can_log_reader_j1939_message_detail");
    }
    catch (const std::runtime_error& e)
    {
        return fail_with(classify_open_or_read_error(e.what()), e.what());
    }
    catch (const std::exception& e)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, e.what());
    }
    catch (...)
    {
        return fail_with(VSL_CAN_LOG_ERR_INTERNAL, "unexpected error in vsl_can_log_reader_j1939_message_detail");
    }
}

void vsl_can_log_j1939_message_detail_result_free(vsl_can_j1939_message_detail_result* result)
{
    if (result == nullptr)
    {
        return;
    }
    delete static_cast<J1939DetailOwner*>(result->_owner);
    std::memset(result, 0, sizeof(*result));
}

} // extern "C"
