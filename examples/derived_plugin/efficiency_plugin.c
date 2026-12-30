/* SPDX-License-Identifier: MIT
 *
 * Minimal C99 derived variable plugin example: computes pressure/current ratio and
 * counts consecutive out-of-range samples without modifying or rebuilding vehicle-sil.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct EfficiencyState
{
    double ratio_min;
    double ratio_max;
    int consec_fault;
} EfficiencyState;

static int read_json_double(const char* json, const char* key, double* out)
{
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char* p = strstr(json, pat);
    if (!p)
    {
        return 0;
    }
    p = strchr(p + strlen(pat), ':');
    if (!p)
    {
        return 0;
    }
    char* end = NULL;
    double val = strtod(p + 1, &end);
    if (end == p + 1)
    {
        return 0;
    }
    *out = val;
    return 1;
}

static int eff_create(const char* config_json, size_t config_json_len, void** out_handle)
{
    EfficiencyState* st = (EfficiencyState*)calloc(1, sizeof(EfficiencyState));
    if (!st)
    {
        return 1;
    }
    st->ratio_min = 0.4;
    st->ratio_max = 0.6;
    if (config_json && config_json_len > 0)
    {
        double v = 0.0;
        if (read_json_double(config_json, "ratio_min", &v))
        {
            st->ratio_min = v;
        }
        if (read_json_double(config_json, "ratio_max", &v))
        {
            st->ratio_max = v;
        }
    }
    *out_handle = st;
    return 0;
}

static void eff_destroy(void* handle)
{
    free(handle);
}

static int eff_reset(void* handle)
{
    EfficiencyState* st = (EfficiencyState*)handle;
    if (!st)
    {
        return 1;
    }
    st->consec_fault = 0;
    return 0;
}

static int eff_step(void* handle,
                    int64_t trigger_sample_ns,
                    uint64_t trigger_gen,
                    const VsilDerivedInput* inputs,
                    size_t num_inputs,
                    VsilDerivedOutput* outputs,
                    size_t num_outputs,
                    char* err_buf,
                    size_t err_buf_len)
{
    (void)trigger_sample_ns;
    (void)trigger_gen;
    EfficiencyState* st = (EfficiencyState*)handle;
    if (!st || num_inputs < 2 || num_outputs < 2)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "expected at least 2 inputs and 2 outputs");
        }
        return 1;
    }
    const double pressure = inputs[0].value;
    const double current = inputs[1].value;
    if (current == 0.0)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "division by zero: current is 0");
        }
        return 2;
    }
    const double ratio = pressure / current;
    if (ratio < st->ratio_min || ratio > st->ratio_max)
    {
        st->consec_fault += 1;
    }
    else
    {
        st->consec_fault = 0;
    }
    outputs[0].value = ratio;
    outputs[0].state = VSIL_OUTPUT_NEW_SAMPLE;
    outputs[1].value = (double)st->consec_fault;
    outputs[1].state = VSIL_OUTPUT_NEW_SAMPLE;
    return 0;
}

static const VsilDerivedPluginV1 kEfficiencyPlugin = {
    VSIL_DERIVED_ABI_VERSION,
    "efficiency_monitor",
    eff_create,
    eff_destroy,
    eff_reset,
    eff_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kEfficiencyPlugin;
}
