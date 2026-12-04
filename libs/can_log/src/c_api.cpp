// SPDX-License-Identifier: MIT
#include "vehicle_sil/can_log/c_api.h"

#include "vehicle_sil/can_log/can_log.hpp"

#include <algorithm>
#include <cstring>
#include <filesystem>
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
};

namespace {

using namespace vehicle_sil::can_log;

static_assert(sizeof(vsl_can_file_identity) == 32, "unexpected vsl_can_file_identity layout");
static_assert(sizeof(vsl_can_chunk_meta) == 32, "unexpected vsl_can_chunk_meta layout");
static_assert(sizeof(vsl_can_retention) == 96, "unexpected vsl_can_retention layout");
static_assert(sizeof(vsl_can_frame_record) == 96, "unexpected vsl_can_frame_record layout");
static_assert(sizeof(vsl_can_latest_entry) == 192, "unexpected vsl_can_latest_entry layout");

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
        owner->names.reserve(sum.can_networks.size());
        owner->networks.resize(sum.can_networks.size());
        for (size_t i = 0; i < sum.can_networks.size(); ++i)
        {
            const CanNetworkSummary& ns = sum.can_networks[i];
            owner->names.push_back(ns.name);
            vsl_can_network_summary& dst = owner->networks[i];
            std::memset(&dst, 0, sizeof(dst));
            dst.name = owner->names[i].c_str();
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
    if (request->da_kind != VSL_CAN_DA_KIND_ANY && request->da_kind != VSL_CAN_DA_KIND_SPECIFIC &&
        request->da_kind != VSL_CAN_DA_KIND_GLOBAL && request->da_kind != VSL_CAN_DA_KIND_NONE)
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "invalid query da_kind");
    }
    if ((request->extended < -1 || request->extended > 1) || (request->rtr < -1 || request->rtr > 1) ||
        (request->fd < -1 || request->fd > 1))
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "tri-state filter flags must be -1, 0, or 1");
    }
    if ((request->network_count > 0 && request->networks == nullptr) ||
        (request->can_id_count > 0 && request->can_ids == nullptr) ||
        (request->pgn_count > 0 && request->pgns == nullptr) ||
        (request->sa_count > 0 && request->sas == nullptr) ||
        (request->da_count > 0 && request->das == nullptr))
    {
        return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "non-zero filter array count with null pointer");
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
        cpp_req.filter.can_networks.reserve(request->network_count);
        for (size_t i = 0; i < request->network_count; ++i)
        {
            if (request->networks[i] == nullptr)
            {
                return fail_with(VSL_CAN_LOG_ERR_INVALID_ARG, "null network name pointer in request->networks");
            }
            cpp_req.filter.can_networks.emplace_back(request->networks[i]);
        }
        cpp_req.filter.can_ids.assign(request->can_ids, request->can_ids + request->can_id_count);
        cpp_req.filter.pgns.assign(request->pgns, request->pgns + request->pgn_count);
        cpp_req.filter.sas.assign(request->sas, request->sas + request->sa_count);
        cpp_req.filter.das.assign(request->das, request->das + request->da_count);

        if (request->extended >= 0)
        {
            cpp_req.filter.extended = (request->extended != 0);
        }
        if (request->rtr >= 0)
        {
            cpp_req.filter.rtr = (request->rtr != 0);
        }
        if (request->fd >= 0)
        {
            cpp_req.filter.fd = (request->fd != 0);
        }
        if (request->da_kind == VSL_CAN_DA_KIND_SPECIFIC)
        {
            cpp_req.filter.da_kind = CanDaKind::Specific;
        }
        else if (request->da_kind == VSL_CAN_DA_KIND_GLOBAL)
        {
            cpp_req.filter.da_kind = CanDaKind::Global;
        }
        else if (request->da_kind == VSL_CAN_DA_KIND_NONE)
        {
            cpp_req.filter.da_kind = CanDaKind::None;
        }

        if (request->has_from_ns != 0)
        {
            cpp_req.filter.from_ns = request->from_ns;
        }
        if (request->has_to_ns != 0)
        {
            cpp_req.filter.to_ns = request->to_ns;
        }
        if (request->has_after_seq != 0)
        {
            cpp_req.after_seq = request->after_seq;
        }
        if (request->has_before_seq != 0)
        {
            cpp_req.before_seq = request->before_seq;
        }

        const bool probe_zero = (request->limit == 0 && request->zero_limit_probe != 0);
        cpp_req.limit = probe_zero ? 1u : request->limit;
        cpp_req.scan_limit_chunks = request->scan_limit_chunks;

        std::shared_lock lock(reader->mutex);
        if (!reader->impl.is_open())
        {
            return fail_with(VSL_CAN_LOG_ERR_NOT_OPEN, "CAN log reader is closed");
        }
        CanQueryResult res = reader->impl.query(cpp_req);
        lock.unlock();
        if (probe_zero)
        {
            res.has_more = res.has_more || !res.items.empty();
            res.items.clear();
            res.cursor_seq.reset();
        }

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

} // extern "C"
