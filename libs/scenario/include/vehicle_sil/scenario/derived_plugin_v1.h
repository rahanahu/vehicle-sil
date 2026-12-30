/* SPDX-License-Identifier: MIT
 *
 * Pure C99 ABI for trusted native shared-library derived variable plugins (v1).
 *
 * Plugins compute read-only Real derived variables from real ECU samples inside
 * ScenarioEngine. Each plugin library MUST export a single C symbol:
 *
 *   VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void);
 *
 * Contract:
 *   - Pure C99 ABI: plugins MUST NOT throw C++ exceptions across any callback.
 *   - abi_version MUST equal VSIL_DERIVED_ABI_VERSION (1).
 *   - name MUST be non-NULL, non-empty, and MUST exactly match the declared
 *     plugin name in the manifest and --allow-derived-plugin <name>=<abs-path>.
 *   - All four callbacks (create, destroy, reset, step) are REQUIRED (non-NULL).
 *   - Ownership: create() allocates an opaque handle owned by the plugin; the
 *     host calls destroy(handle) in reverse load order on shutdown or rollback.
 *   - reset(handle) MUST clear all temporal/history state and return 0.
 *   - step(...) is called ONLY when the plugin's declared trigger variable has
 *     a genuinely new real sample and all dependencies are healthy. Return 0 on
 *     success; non-zero fails the scenario closed with err_buf (UTF-8).
 *   - Any output marked VSIL_OUTPUT_NEW_SAMPLE MUST carry a finite IEEE-754
 *     double value (NaN/Inf fails closed).
 */
#ifndef VEHICLE_SIL_SCENARIO_DERIVED_PLUGIN_V1_H
#define VEHICLE_SIL_SCENARIO_DERIVED_PLUGIN_V1_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define VSIL_DERIVED_ABI_VERSION 1u

#if defined(_WIN32)
#define VSIL_DERIVED_EXPORT __declspec(dllexport)
#elif defined(__GNUC__) || defined(__clang__)
#define VSIL_DERIVED_EXPORT __attribute__((visibility("default")))
#else
#define VSIL_DERIVED_EXPORT
#endif

/* Per-input sample status flags (VsilDerivedInput::flags). */
enum VsilDerivedSampleFlags
{
    VSIL_SAMPLE_CONNECTED = 1u << 0,  /* source participant is connected */
    VSIL_SAMPLE_STOPPED = 1u << 1,    /* source participant is stopped */
    VSIL_SAMPLE_VALID = 1u << 2,      /* value and sample_ns hold an observed real sample */
    VSIL_SAMPLE_IS_TRIGGER = 1u << 3, /* this input is the plugin instance's trigger */
};

/* Per-output sample state (VsilDerivedOutput::state). */
enum VsilDerivedOutputState
{
    VSIL_OUTPUT_INVALID = 0u,    /* output is unavailable / cleared */
    VSIL_OUTPUT_NEW_SAMPLE = 1u, /* output has a new finite Real sample at trigger_sample_ns */
    VSIL_OUTPUT_HELD = 2u,       /* keep previous output without emitting a new sample */
};

typedef struct VsilDerivedInput
{
    const char* name;  /* "<participant>.<variable>", NUL-terminated UTF-8 */
    double value;      /* numeric value when VSIL_SAMPLE_VALID is set */
    int64_t sample_ns; /* source sample virtual timestamp in nanoseconds (-1 if unset) */
    uint64_t seq;      /* source sample sequence number (0 if unset) */
    uint64_t gen;      /* source participant generation (1-based) */
    uint8_t flags;     /* bitmask of VsilDerivedSampleFlags */
} VsilDerivedInput;

typedef struct VsilDerivedOutput
{
    double value;  /* finite Real value when state == VSIL_OUTPUT_NEW_SAMPLE */
    uint8_t state; /* VsilDerivedOutputState */
} VsilDerivedOutput;

typedef struct VsilDerivedPluginV1
{
    uint32_t abi_version;
    const char* name; /* REQUIRED: non-empty; must match declared & authorized plugin name */

    int (*create)(const char* config_json, size_t config_json_len, void** out_handle);
    void (*destroy)(void* handle);
    int (*reset)(void* handle);
    int (*step)(void* handle,
                int64_t trigger_sample_ns,
                uint64_t trigger_gen,
                const VsilDerivedInput* inputs,
                size_t num_inputs,
                VsilDerivedOutput* outputs,
                size_t num_outputs,
                char* err_buf,
                size_t err_buf_len);
} VsilDerivedPluginV1;

typedef const VsilDerivedPluginV1* (*VsilDerivedPluginEntryV1)(void);

#ifdef __cplusplus
}
#endif

#endif /* VEHICLE_SIL_SCENARIO_DERIVED_PLUGIN_V1_H */
