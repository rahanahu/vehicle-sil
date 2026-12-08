// SPDX-License-Identifier: MIT
//
// Private in-process C ABI for `vehicle_sil::can_codec::CodecRegistry` (exported by
// `vehicle_sil_can_log_c` starting at `VSL_CAN_LOG_C_ABI_VERSION == 5`).
// Exposes an opaque, thread-safe, network-scoped registry handle with flat C inputs, canonical
// UTF-8 JSON outputs (64-bit integer fields encoded as strings), explicit status codes,
// thread-local error strings/JSON diagnostics, and explicit free calls so Python `ctypes` can
// register, unregister, list, and decode CAN/J1939 rows in-process with zero C++ exceptions
// crossing the ABI.
#ifndef VEHICLE_SIL_CAN_LOG_CODEC_C_API_H
#define VEHICLE_SIL_CAN_LOG_CODEC_C_API_H

#include <stddef.h>
#include <stdint.h>

#ifndef VSL_CAN_LOG_API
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
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef enum vsl_can_codec_status {
    VSL_CAN_CODEC_OK = 0,
    VSL_CAN_CODEC_ERR_INVALID_ARG = 1,
    VSL_CAN_CODEC_ERR_INVALID_SCHEMA = 2,
    VSL_CAN_CODEC_ERR_CONFLICT = 3,
    VSL_CAN_CODEC_ERR_NOT_FOUND = 4,
    VSL_CAN_CODEC_ERR_OOM = 5,
    VSL_CAN_CODEC_ERR_INTERNAL = 6
} vsl_can_codec_status;

typedef struct vsl_can_codec_registry vsl_can_codec_registry;

/// Returns the thread-local UTF-8 error message set by the most recent failing `vsl_can_codec_*`
/// call on the calling thread (or `""` after a successful call). Valid until the next
/// `vsl_can_codec_*` call on the same thread.
VSL_CAN_LOG_API const char* vsl_can_codec_last_error(void);

/// Returns the thread-local structured UTF-8 JSON error detail set by the most recent failing
/// `vsl_can_codec_*` call on the calling thread (e.g. `{"conflicts":[...]}` on
/// `VSL_CAN_CODEC_ERR_CONFLICT`), or `""` when no structured detail is available.
VSL_CAN_LOG_API const char* vsl_can_codec_last_error_json(void);

/// Allocates an empty, thread-safe codec registry. Must be released with
/// `vsl_can_codec_registry_destroy()`.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_create(vsl_can_codec_registry** out_registry);

/// Destroys `registry`. Safe to call with `NULL`.
VSL_CAN_LOG_API void vsl_can_codec_registry_destroy(vsl_can_codec_registry* registry);

/// Validates `definition_json` (canonical schema_version == 1) and atomically registers all
/// definitions on `network` with Q8 overlap/conflict detection.
/// - `source_id_or_null`: optional opaque registration ID (`NULL` or `""` auto-generates one).
/// - `filename`: non-empty diagnostic filename reported in summaries and Q8 conflicts.
/// - `out_summary_json`: optional output receiving UTF-8 summary JSON
///   `{"id","network","filename","message_count","raw_count","j1939_count"}` (freed via
///   `vsl_can_codec_string_free`).
/// On Q8 conflict, returns `VSL_CAN_CODEC_ERR_CONFLICT`, leaves the registry unchanged, and
/// populates both `vsl_can_codec_last_error()` and `vsl_can_codec_last_error_json()`.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_register_json(
    vsl_can_codec_registry* registry, const char* network, const char* source_id_or_null, const char* filename,
    const char* definition_json, size_t definition_json_len, char** out_summary_json);

/// Removes the registered source `source_id`. Returns `VSL_CAN_CODEC_ERR_NOT_FOUND` if absent.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_unregister(vsl_can_codec_registry* registry, const char* source_id);

/// Same as `vsl_can_codec_registry_unregister`, also writing the post-operation `codec_revision`
/// to `*out_revision` (when non-NULL) under the registry mutex.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_unregister_ex(vsl_can_codec_registry* registry, const char* source_id,
                                                             uint64_t* out_revision);

/// Removes all sources on `network_or_null` (or across all networks when `network_or_null` is
/// `NULL`). If `out_removed_json` is non-NULL, writes `{"removed_ids":[...]}` (freed via
/// `vsl_can_codec_string_free`). Passing `""` returns `VSL_CAN_CODEC_ERR_INVALID_ARG`.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_clear(vsl_can_codec_registry* registry, const char* network_or_null,
                                                     char** out_removed_json);

/// Lists registered sources on `network_or_null` (or all networks when `NULL`) as UTF-8 JSON
/// `{"items":[...]}` (freed via `vsl_can_codec_string_free`).
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_list_json(const vsl_can_codec_registry* registry,
                                                         const char* network_or_null, char** out_json);

/// Decodes one Raw CAN frame row using Raw (`can_id`) definitions registered on `network`.
/// Writes canonical UTF-8 `DecodeResult` JSON to `*out_json` (freed via
/// `vsl_can_codec_string_free`).
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_decode_raw_json(
    const vsl_can_codec_registry* registry, const char* network, uint32_t can_id, uint8_t extended, uint8_t rtr,
    const uint8_t* data, size_t data_len, char** out_json);

/// Decodes one reconstructed J1939 message row (single-frame or TP 9..1785 B) using J1939 (`pgn`)
/// definitions registered on `network`. When `status != VSL_CAN_J1939_STATUS_COMPLETE`, returns
/// `status: "transfer_incomplete"` with `signals: []` (zero physical values).
/// Writes canonical UTF-8 `DecodeResult` JSON to `*out_json` (freed via
/// `vsl_can_codec_string_free`).
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_decode_j1939_json(
    const vsl_can_codec_registry* registry, const char* network, uint8_t has_pgn, uint32_t pgn, uint8_t sa,
    uint8_t has_da, uint8_t da, uint8_t transport, uint8_t status, uint8_t has_expected_length,
    uint32_t expected_length, const uint8_t* data, size_t data_len, char** out_json);

/// Fixed-width binary batch item passed to `vsl_can_codec_registry_decode_summary_batch_json`.
typedef struct vsl_can_codec_batch_item {
    const char* network;     ///< non-empty UTF-8 bus name
    const uint8_t* data;     ///< payload bytes (may be NULL when data_len == 0)
    size_t data_len;         ///< <= 64 for Raw CAN, <= 1785 for J1939
    uint32_t can_id_or_pgn;  ///< CAN arbitration ID when kind == 0, or J1939 PGN when kind == 1
    uint8_t kind;            ///< 0 = Raw CAN frame, 1 = J1939 reconstructed message
    uint8_t extended;        ///< Raw only: 0 = 11-bit STD, 1 = 29-bit EXT
    uint8_t rtr;             ///< Raw only: 0 = data frame, 1 = RTR frame
    uint8_t has_pgn;         ///< J1939 only: 0/1
    uint8_t sa;              ///< J1939 only: source address (0..255)
    uint8_t has_da;          ///< J1939 only: 0/1
    uint8_t da;              ///< J1939 only: destination address (0..255)
    uint8_t transfer_status; ///< J1939 only: VSL_CAN_J1939_STATUS_*
} vsl_can_codec_batch_item;

/// Reads the monotonically increasing mutation revision of `registry`.
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_revision(const vsl_can_codec_registry* registry,
                                                        uint64_t* out_revision);

/// Decodes a batch of Raw CAN and/or J1939 rows into bounded list-row summaries under one shared
/// lock, writing `{"codec_revision":...,"items":[...]}` to `*out_json` (freed via
/// `vsl_can_codec_string_free`). Rejects `max_signals` outside `1..64` with
/// `VSL_CAN_CODEC_ERR_INVALID_ARG`. Set `stringified != 0` to emit flat formatted summary strings
/// instead of structured signal summaries (for benchmark comparisons).
VSL_CAN_LOG_API int32_t vsl_can_codec_registry_decode_summary_batch_json(
    const vsl_can_codec_registry* registry, const vsl_can_codec_batch_item* items, size_t item_count,
    size_t max_signals, uint8_t stringified, char** out_json);

/// Frees a UTF-8 JSON string returned by any `vsl_can_codec_*` function. Safe to call with `NULL`.
VSL_CAN_LOG_API void vsl_can_codec_string_free(char* ptr);

#ifdef __cplusplus
} // extern "C"
#endif

#endif // VEHICLE_SIL_CAN_LOG_CODEC_C_API_H
