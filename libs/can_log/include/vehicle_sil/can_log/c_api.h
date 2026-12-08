// SPDX-License-Identifier: MIT
//
// Private in-process C ABI for `vehicle_sil::can_log::CanLogFileReader` (`vehicle_sil_can_log_c`).
// Exposes an opaque, thread-safe reader handle over pinned OS file descriptors/HANDLEs with fixed-
// width binary structs, explicit status codes, thread-local error strings, and explicit free calls
// so Python `ctypes` can execute `summary()`, `latest()`, cursor-paged `query()`, `buckets()`,
// `stats()`, and `diff()` in-process with zero C++ exceptions crossing the ABI and zero subprocess
// or path-reopen overhead.
#ifndef VEHICLE_SIL_CAN_LOG_C_API_H
#define VEHICLE_SIL_CAN_LOG_C_API_H

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#if defined(VEHICLE_SIL_CAN_LOG_C_BUILD)
#define VSL_CAN_LOG_API __declspec(dllexport)
#else
#define VSL_CAN_LOG_API __declspec(dllimport)
#endif
#elif defined(__GNUC__) || defined(__clang__)
#define VSL_CAN_LOG_API __attribute__((visibility("default")))
#else
#define VSL_CAN_LOG_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define VSL_CAN_LOG_C_ABI_VERSION 7u

typedef enum vsl_can_log_status {
    VSL_CAN_LOG_OK = 0,
    VSL_CAN_LOG_ERR_INVALID_ARG = 1,
    VSL_CAN_LOG_ERR_NOT_OPEN = 2,
    VSL_CAN_LOG_ERR_IO = 3,
    VSL_CAN_LOG_ERR_CORRUPT = 4,
    VSL_CAN_LOG_ERR_OOM = 5,
    VSL_CAN_LOG_ERR_INTERNAL = 6,
    VSL_CAN_LOG_ERR_NOT_FOUND = 7
} vsl_can_log_status;

enum {
    VSL_CAN_FRAME_FLAG_EXTENDED = 1u << 0,
    VSL_CAN_FRAME_FLAG_RTR = 1u << 1,
    VSL_CAN_FRAME_FLAG_FD = 1u << 2
};

enum {
    VSL_CAN_DIRECTION_FORWARD = 0,
    VSL_CAN_DIRECTION_BACKWARD = 1
};

enum {
    VSL_CAN_DA_KIND_ANY = -1,
    VSL_CAN_DA_KIND_SPECIFIC = 0,
    VSL_CAN_DA_KIND_GLOBAL = 1,
    VSL_CAN_DA_KIND_NONE = 2
};

enum {
    VSL_CAN_J1939_TRANSPORT_SINGLE = 0,
    VSL_CAN_J1939_TRANSPORT_BAM = 1,
    VSL_CAN_J1939_TRANSPORT_RTS_CTS = 2
};

enum {
    VSL_CAN_J1939_STATUS_COMPLETE = 0,
    VSL_CAN_J1939_STATUS_IN_PROGRESS = 1,
    VSL_CAN_J1939_STATUS_INCOMPLETE = 2,
    VSL_CAN_J1939_STATUS_ABORTED_BY_SENDER = 3,
    VSL_CAN_J1939_STATUS_ABORTED_BY_RECEIVER = 4,
    VSL_CAN_J1939_STATUS_TIMED_OUT = 5,
    VSL_CAN_J1939_STATUS_REPLACED = 6,
    VSL_CAN_J1939_STATUS_LOST = 7,
    VSL_CAN_J1939_STATUS_REFUSED = 8,
    VSL_CAN_J1939_STATUS_EVICTED = 9,
    VSL_CAN_J1939_STATUS_ORPHAN = 10
};

enum {
    VSL_CAN_J1939_ROLE_SINGLE = 0,
    VSL_CAN_J1939_ROLE_BAM = 1,
    VSL_CAN_J1939_ROLE_RTS = 2,
    VSL_CAN_J1939_ROLE_CTS = 3,
    VSL_CAN_J1939_ROLE_DATA = 4,
    VSL_CAN_J1939_ROLE_END_OF_MSG_ACK = 5,
    VSL_CAN_J1939_ROLE_ABORT = 6,
    VSL_CAN_J1939_ROLE_ORPHAN_DATA = 7,
    VSL_CAN_J1939_ROLE_ORPHAN_CONTROL = 8,
    VSL_CAN_J1939_ROLE_MALFORMED_ANNOUNCEMENT = 9,
    VSL_CAN_J1939_ROLE_NO_SESSION = 10
};

typedef struct vsl_can_log_reader vsl_can_log_reader;

typedef struct vsl_can_file_identity {
    uint64_t dev;
    uint64_t ino;
    uint64_t size;
    int64_t mtime_ns;
} vsl_can_file_identity;

typedef struct vsl_can_chunk_meta {
    uint64_t first_seq;
    uint64_t file_offset;
    uint32_t frame_count;
    uint32_t payload_size;
    uint32_t payload_crc32;
    uint32_t reserved;
} vsl_can_chunk_meta;

typedef struct vsl_can_retention {
    uint64_t max_bytes;
    uint64_t retained_bytes;
    uint64_t total_frames;
    uint64_t retained_frames;
    uint64_t dropped_frames;
    uint64_t untimed_dropped;
    uint64_t oldest_seq;
    uint64_t latest_seq;
    int64_t oldest_at_ns;
    int64_t latest_at_ns;
    uint32_t chunk_count;
    uint32_t chunk_target_bytes;
    uint8_t available;
    uint8_t recording;
    uint8_t closed;
    uint8_t clean_close;
    uint8_t has_oldest_at_ns;
    uint8_t has_latest_at_ns;
    uint8_t reserved[2];
} vsl_can_retention;

typedef struct vsl_can_network_summary {
    const char* name;
    uint64_t total_frames;
    uint64_t dropped_frames;
    uint64_t untimed_dropped;
    int64_t dropped_from_ns;
    int64_t dropped_before_ns;
    uint8_t has_dropped_from_ns;
    uint8_t has_dropped_before_ns;
    uint8_t reserved[6];
} vsl_can_network_summary;

typedef struct vsl_can_summary_result {
    vsl_can_retention retention;
    const vsl_can_network_summary* networks;
    size_t network_count;
    void* _owner;
} vsl_can_summary_result;

typedef struct vsl_can_frame_record {
    uint64_t seq;
    int64_t at_ns;
    uint32_t id;
    uint16_t net_idx;
    uint8_t flags;
    uint8_t dlc;
    uint8_t data_len;
    uint8_t data[64];
    uint8_t reserved[7];
} vsl_can_frame_record;

typedef struct vsl_can_latest_entry {
    vsl_can_frame_record latest;
    uint64_t count;
    int64_t last_interval_ns;
    int64_t last_at_ns;
    uint8_t has_prev_data;
    uint8_t prev_data_len;
    uint8_t prev_data[64];
    uint8_t has_prev_dlc;
    uint8_t prev_dlc;
    uint8_t has_last_interval_ns;
    uint8_t has_last_at_ns;
    uint8_t reserved[2];
} vsl_can_latest_entry;

typedef struct vsl_can_latest_result {
    vsl_can_retention retention;
    const char* const* networks;
    size_t network_count;
    const vsl_can_latest_entry* entries;
    size_t entry_count;
    uint64_t overflow;
    void* _owner;
} vsl_can_latest_result;

typedef struct vsl_can_query_request {
    const char* const* networks;
    size_t network_count;
    const uint32_t* can_ids;
    size_t can_id_count;
    const char* can_id_prefix;
    const uint32_t* pgns;
    size_t pgn_count;
    const char* pgn_prefix;
    const uint8_t* sas;
    size_t sa_count;
    const uint8_t* das;
    size_t da_count;
    int64_t from_ns;
    int64_t to_ns;
    uint64_t after_seq;
    uint64_t before_seq;
    uint32_t limit;
    uint32_t scan_limit_chunks;
    int32_t direction;
    int32_t da_kind;
    int8_t extended; /* -1 any, 0 false, 1 true */
    int8_t rtr;      /* -1 any, 0 false, 1 true */
    int8_t fd;       /* -1 any, 0 false, 1 true */
    uint8_t has_from_ns;
    uint8_t has_to_ns;
    uint8_t has_after_seq;
    uint8_t has_before_seq;
    uint8_t zero_limit_probe;
    uint8_t allow_unbounded;
    uint8_t reserved[7];
} vsl_can_query_request;

typedef struct vsl_can_query_result {
    vsl_can_retention retention;
    const char* const* networks;
    size_t network_count;
    const vsl_can_frame_record* items;
    size_t item_count;
    uint64_t cursor_seq;
    uint32_t scanned_chunks;
    uint32_t skipped_chunks;
    uint32_t total_chunks_in_range;
    uint8_t has_more;
    uint8_t scan_limited;
    uint8_t has_cursor_seq;
    uint8_t requested_evicted;
    void* _owner;
} vsl_can_query_result;

typedef struct vsl_can_buckets_request {
    const char* const* networks;
    size_t network_count;
    const uint32_t* can_ids;
    size_t can_id_count;
    const char* can_id_prefix;
    const uint32_t* pgns;
    size_t pgn_count;
    const char* pgn_prefix;
    const uint8_t* sas;
    size_t sa_count;
    const uint8_t* das;
    size_t da_count;
    int64_t from_ns;
    int64_t to_ns;
    uint64_t after_seq;
    uint32_t bucket_count;
    uint32_t scan_limit_chunks;
    int32_t da_kind;
    int8_t extended; /* -1 any, 0 false, 1 true */
    int8_t rtr;      /* -1 any, 0 false, 1 true */
    int8_t fd;       /* -1 any, 0 false, 1 true */
    uint8_t has_from_ns;
    uint8_t has_to_ns;
    uint8_t has_after_seq;
    uint8_t exact;
    uint8_t force_empty;
    uint8_t allow_unbounded;
    uint8_t reserved[3];
} vsl_can_buckets_request;

typedef struct vsl_can_bucket {
    int64_t from_ns;
    int64_t to_ns;
    uint64_t count;
    uint64_t first_seq;
    uint64_t last_seq;
} vsl_can_bucket;

typedef struct vsl_can_buckets_result {
    vsl_can_retention retention;
    int64_t range_from_ns;
    int64_t range_to_ns;
    const vsl_can_bucket* buckets;
    size_t bucket_count;
    uint64_t cursor_seq;
    uint32_t scanned_chunks;
    uint32_t skipped_chunks;
    uint8_t approximate;
    uint8_t complete;
    uint8_t has_cursor_seq;
    uint8_t reserved[5];
    void* _owner;
} vsl_can_buckets_result;

typedef struct vsl_can_id_stats {
    uint64_t count;
    int64_t first_at_ns;
    int64_t last_at_ns;
    const char* network;
    uint32_t id;
    uint8_t extended;
    uint8_t reserved[3];
} vsl_can_id_stats;

typedef struct vsl_can_pgn_stats {
    const char* network;
    const uint8_t* sources;
    uint64_t count;
    int64_t first_at_ns;
    int64_t last_at_ns;
    uint32_t pgn;
    uint32_t source_count;
} vsl_can_pgn_stats;

typedef struct vsl_can_stats_result {
    vsl_can_retention retention;
    const vsl_can_network_summary* networks;
    size_t network_count;
    const char* const* by_network_names;
    const uint64_t* by_network_counts;
    size_t by_network_count;
    const vsl_can_id_stats* by_id;
    size_t by_id_count;
    const vsl_can_pgn_stats* by_pgn;
    size_t by_pgn_count;
    uint64_t scanned_frames;
    uint32_t scanned_chunks;
    uint8_t complete;
    uint8_t reserved[3];
    void* _owner;
} vsl_can_stats_result;

typedef struct vsl_can_diff_request {
    int64_t from_ns;
    int64_t to_ns;
    uint64_t max_diffs;
    uint8_t has_from_ns;
    uint8_t has_to_ns;
    uint8_t reserved[6];
} vsl_can_diff_request;

typedef struct vsl_can_diff_frame {
    int64_t at_ns;
    const char* network;
    uint32_t id;
    uint8_t flags;
    uint8_t dlc;
    uint8_t data_len;
    uint8_t data[64];
    uint8_t reserved;
} vsl_can_diff_frame;

typedef struct vsl_can_diff_result {
    const vsl_can_diff_frame* only_before;
    size_t only_before_count;
    const vsl_can_diff_frame* only_after;
    size_t only_after_count;
    uint64_t total_before;
    uint64_t total_after;
    uint32_t fast_skipped_chunks;
    uint32_t scanned_chunks_before;
    uint32_t scanned_chunks_after;
    uint8_t identical;
    uint8_t requested_evicted_before;
    uint8_t requested_evicted_after;
    uint8_t reserved;
    void* _owner;
} vsl_can_diff_result;

typedef struct vsl_can_j1939_messages_request {
    const char* const* networks;
    size_t network_count;
    const uint32_t* pgns;
    size_t pgn_count;
    const char* pgn_prefix;
    const uint8_t* sas;
    size_t sa_count;
    const uint8_t* das;
    size_t da_count;
    const uint8_t* transports;
    size_t transport_count;
    const uint8_t* statuses;
    size_t status_count;
    int64_t from_ns;
    int64_t to_ns;
    int64_t after_at_ns;
    uint64_t after_seq;
    int64_t before_at_ns;
    uint64_t before_seq;
    uint32_t limit;
    uint32_t scan_limit_chunks;
    int32_t direction;
    int32_t da_kind;
    uint8_t has_from_ns;
    uint8_t has_to_ns;
    uint8_t has_after_at_ns;
    uint8_t has_after_seq;
    uint8_t has_before_at_ns;
    uint8_t has_before_seq;
    uint8_t zero_limit_probe;
    uint8_t allow_unbounded;
} vsl_can_j1939_messages_request;

typedef struct vsl_can_j1939_message {
    uint64_t first_seq;
    uint64_t last_seq;
    int64_t at_ns;
    int64_t started_at_ns;
    int64_t ack_at_ns;
    const uint8_t* data;
    uint32_t pgn;
    uint32_t length;
    uint32_t expected_length;
    uint32_t frame_count;
    uint32_t retransmit_count;
    uint32_t conflicting_packets;
    uint16_t net_idx;
    uint16_t packets_expected;
    uint16_t packets_received;
    uint8_t transport;
    uint8_t status;
    uint8_t abort_reason;
    uint8_t priority;
    uint8_t has_pgn;
    uint8_t pdu1;
    uint8_t sa;
    uint8_t has_da;
    uint8_t da;
    uint8_t da_kind;
    uint8_t has_ack_at_ns;
    uint8_t reserved[7];
} vsl_can_j1939_message;

typedef struct vsl_can_j1939_messages_result {
    vsl_can_retention retention;
    const char* const* networks;
    size_t network_count;
    const vsl_can_j1939_message* items;
    size_t item_count;
    int64_t cursor_at_ns;
    uint64_t cursor_seq;
    uint64_t skipped_non_j1939_frames;
    uint32_t scanned_chunks;
    uint32_t skipped_chunks;
    uint32_t total_chunks_in_range;
    uint8_t has_more;
    uint8_t scan_limited;
    uint8_t has_cursor_at_ns;
    uint8_t has_cursor_seq;
    uint8_t requested_evicted;
    uint8_t reserved[7];
    void* _owner;
} vsl_can_j1939_messages_result;

typedef struct vsl_can_j1939_constituent_frame {
    vsl_can_frame_record frame;
    uint8_t role;
    uint8_t has_tp_seq;
    uint8_t tp_seq;
    uint8_t retransmit;
    uint8_t conflicting;
    uint8_t bad_packet;
    uint8_t from_responder;
    uint8_t reserved;
} vsl_can_j1939_constituent_frame;

typedef struct vsl_can_j1939_message_detail_result {
    vsl_can_retention retention;
    const char* const* networks;
    size_t network_count;
    vsl_can_j1939_message message;
    const vsl_can_j1939_constituent_frame* frames;
    size_t frame_count;
    uint8_t found;
    uint8_t evicted;
    uint8_t partial_frames_evicted;
    uint8_t reserved[5];
    void* _owner;
} vsl_can_j1939_message_detail_result;

/// Returns `VSL_CAN_LOG_C_ABI_VERSION`.
VSL_CAN_LOG_API uint32_t vsl_can_log_c_abi_version(void);

/// Returns the thread-local UTF-8 error message set by the most recent failing C ABI call on the
/// calling thread (or `""` after a successful call). Valid until the next C ABI call on the same thread.
VSL_CAN_LOG_API const char* vsl_can_log_last_error(void);

/// Allocates an unopened reader handle. Must be released with `vsl_can_log_reader_destroy()`.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_create(vsl_can_log_reader** out_reader);

/// Closes any open OS handle and destroys `reader`. Safe to call with `NULL`.
VSL_CAN_LOG_API void vsl_can_log_reader_destroy(vsl_can_log_reader* reader);

/// Opens a `.canlog` file at `utf8_path` and keeps its OS file handle pinned until `close()` or `destroy()`.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_open(vsl_can_log_reader* reader, const char* utf8_path);

/// Duplicates `os_handle` (`fd` on POSIX, `HANDLE` cast to `intptr_t` on Windows) and opens the
/// reader on that duplicated OS handle without reopening `utf8_path_or_null` on disk.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_open_handle(vsl_can_log_reader* reader, intptr_t os_handle,
                                                       const char* utf8_path_or_null);

/// Closes the underlying OS file handle on `reader`. Idempotent.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_close(vsl_can_log_reader* reader);

/// Sets `*out_is_open` to `1` if `reader` currently holds an open `.canlog`, else `0`.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_is_open(const vsl_can_log_reader* reader, uint8_t* out_is_open);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_open_file_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                                              vsl_can_file_identity* out_identity);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_live_handle_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                                                vsl_can_file_identity* out_identity);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_current_path_identity(const vsl_can_log_reader* reader, uint8_t* out_present,
                                                                 vsl_can_file_identity* out_identity);

VSL_CAN_LOG_API int32_t vsl_can_log_current_path_identity(const char* utf8_path, uint8_t* out_present,
                                                          vsl_can_file_identity* out_identity);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_has_changed_on_disk(const vsl_can_log_reader* reader, uint8_t* out_changed);

/// Sets `*out_bytes` to the byte size of the pinned open `.canlog` OS handle (never reopens by path).
VSL_CAN_LOG_API int32_t vsl_can_log_reader_file_size(const vsl_can_log_reader* reader, uint64_t* out_bytes);

/// Computes the 64-character lowercase hex SHA-256 digest of the pinned open `.canlog` OS handle
/// into `out_hex` (NUL-terminated; `out_capacity` must be >= 65). Never reopens by path.
VSL_CAN_LOG_API int32_t vsl_can_log_reader_file_sha256(const vsl_can_log_reader* reader, char* out_hex,
                                                       size_t out_capacity);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_chunk_count(const vsl_can_log_reader* reader, size_t* out_count);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_copy_chunks(const vsl_can_log_reader* reader, vsl_can_chunk_meta* out_chunks,
                                                       size_t capacity, size_t* out_written);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_summary(const vsl_can_log_reader* reader,
                                                   vsl_can_summary_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_summary_result_free(vsl_can_summary_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_latest(const vsl_can_log_reader* reader, size_t max_keys,
                                                  vsl_can_latest_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_latest_result_free(vsl_can_latest_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_query(const vsl_can_log_reader* reader,
                                                 const vsl_can_query_request* request,
                                                 vsl_can_query_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_query_result_free(vsl_can_query_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_buckets(const vsl_can_log_reader* reader,
                                                   const vsl_can_buckets_request* request,
                                                   vsl_can_buckets_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_buckets_result_free(vsl_can_buckets_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_stats(const vsl_can_log_reader* reader,
                                                 vsl_can_stats_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_stats_result_free(vsl_can_stats_result* result);

/// Compares two opened `.canlog` reader handles over `[request->from_ns, request->to_ns]`.
/// Safe when `before == after` (acquires a single shared lock) and deadlock-free under concurrent
/// `diff(a, b)`, `diff(b, a)`, and `close()` via canonical address lock ordering.
VSL_CAN_LOG_API int32_t vsl_can_log_diff(const vsl_can_log_reader* before, const vsl_can_log_reader* after,
                                         const vsl_can_diff_request* request, vsl_can_diff_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_diff_result_free(vsl_can_diff_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_j1939_messages(const vsl_can_log_reader* reader,
                                                          const vsl_can_j1939_messages_request* request,
                                                          vsl_can_j1939_messages_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_j1939_messages_result_free(vsl_can_j1939_messages_result* result);

VSL_CAN_LOG_API int32_t vsl_can_log_reader_j1939_message_detail(const vsl_can_log_reader* reader, uint64_t first_seq,
                                                                vsl_can_j1939_message_detail_result* out_result);
VSL_CAN_LOG_API void vsl_can_log_j1939_message_detail_result_free(vsl_can_j1939_message_detail_result* result);

#ifdef __cplusplus
} // extern "C"
#endif

#include "vehicle_sil/can_log/codec_c_api.h"

#endif // VEHICLE_SIL_CAN_LOG_C_API_H
