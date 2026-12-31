/* SPDX-License-Identifier: MIT
 *
 * Minimal C99 derived variable plugin example: computes pressure/current ratio and
 * counts consecutive out-of-range samples without modifying or rebuilding vehicle-sil.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define EFF_MAX_CONFIG_JSON_LEN 65536u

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
    if (!out_handle)
    {
        return 1;
    }
    *out_handle = NULL;
    if ((!config_json && config_json_len > 0) || config_json_len > EFF_MAX_CONFIG_JSON_LEN)
    {
        return 1;
    }
    EfficiencyState* st = (EfficiencyState*)calloc(1, sizeof(EfficiencyState));
    if (!st)
    {
        return 1;
    }
    st->ratio_min = 0.4;
    st->ratio_max = 0.6;
    if (config_json && config_json_len > 0)
    {
        /* config_json is not guaranteed to be NUL-terminated; copy config_json_len bytes first. */
        char* buf = (char*)malloc(config_json_len + 1u);
        if (!buf)
        {
            free(st);
            return 1;
        }
        memcpy(buf, config_json, config_json_len);
        buf[config_json_len] = '\0';
        double v = 0.0;
        if (read_json_double(buf, "ratio_min", &v))
        {
            if (!isfinite(v))
            {
                free(buf);
                free(st);
                return 1;
            }
            st->ratio_min = v;
        }
        if (read_json_double(buf, "ratio_max", &v))
        {
            if (!isfinite(v))
            {
                free(buf);
                free(st);
                return 1;
            }
            st->ratio_max = v;
        }
        free(buf);
    }
    if (!isfinite(st->ratio_min) || !isfinite(st->ratio_max) || st->ratio_min > st->ratio_max)
    {
        free(st);
        return 1;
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
    if (!st || !inputs || !outputs || num_inputs < 2 || num_outputs < 2)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "expected at least 2 inputs and 2 outputs");
        }
        return 1;
    }
    if ((inputs[0].flags & VSIL_SAMPLE_VALID) == 0 || (inputs[1].flags & VSIL_SAMPLE_VALID) == 0)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "input sample is missing VSIL_SAMPLE_VALID");
        }
        return 2;
    }
    const double pressure = inputs[0].value;
    const double current = inputs[1].value;
    if (!isfinite(pressure) || !isfinite(current))
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "input sample value is not finite");
        }
        return 2;
    }
    if (current == 0.0)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "division by zero: current is 0");
        }
        return 2;
    }
    const double ratio = pressure / current;
    if (!isfinite(ratio))
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "computed ratio is not finite");
        }
        return 2;
    }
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
