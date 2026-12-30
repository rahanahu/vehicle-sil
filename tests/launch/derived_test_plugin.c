/* SPDX-License-Identifier: MIT
 *
 * Self-contained C99 derived plugin fixture for tests/launch end-to-end integration tests.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct LaunchEffState
{
    double ratio_min;
    double ratio_max;
    int consec;
    int resets;
} LaunchEffState;

static int read_double(const char* json, const char* key, double* out)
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
    double v = strtod(p + 1, &end);
    if (end == p + 1)
    {
        return 0;
    }
    *out = v;
    return 1;
}

static int le_create(const char* config_json, size_t config_json_len, void** out_handle)
{
    LaunchEffState* st = (LaunchEffState*)calloc(1, sizeof(LaunchEffState));
    if (!st)
    {
        return 1;
    }
    st->ratio_min = 0.4;
    st->ratio_max = 0.6;
    if (config_json && config_json_len > 0)
    {
        double v = 0.0;
        if (read_double(config_json, "ratio_min", &v))
        {
            st->ratio_min = v;
        }
        if (read_double(config_json, "ratio_max", &v))
        {
            st->ratio_max = v;
        }
    }
    *out_handle = st;
    return 0;
}

static void le_destroy(void* handle) { free(handle); }

static int le_reset(void* handle)
{
    LaunchEffState* st = (LaunchEffState*)handle;
    if (!st)
    {
        return 1;
    }
    st->consec = 0;
    st->resets += 1;
    return 0;
}

static int le_step(void* handle, int64_t t, uint64_t g, const VsilDerivedInput* in, size_t ni,
                   VsilDerivedOutput* out, size_t no, char* err, size_t err_len)
{
    (void)t;
    (void)g;
    LaunchEffState* st = (LaunchEffState*)handle;
    if (!st || ni < 2 || no < 2)
    {
        if (err && err_len > 0)
        {
            snprintf(err, err_len, "invalid-arity");
        }
        return 1;
    }
    if (in[1].value == 0.0)
    {
        if (err && err_len > 0)
        {
            snprintf(err, err_len, "derived-div-by-zero");
        }
        return 2;
    }
    const double ratio = in[0].value / in[1].value;
    if (ratio < st->ratio_min || ratio > st->ratio_max)
    {
        st->consec += 1;
    }
    else
    {
        st->consec = 0;
    }
    out[0].value = ratio;
    out[0].state = VSIL_OUTPUT_NEW_SAMPLE;
    out[1].value = (double)st->consec;
    out[1].state = VSIL_OUTPUT_NEW_SAMPLE;
    if (no >= 3)
    {
        out[2].value = (double)st->resets;
        out[2].state = VSIL_OUTPUT_NEW_SAMPLE;
    }
    return 0;
}

static const VsilDerivedPluginV1 kLaunchEffVtbl = {
    VSIL_DERIVED_ABI_VERSION,
    "eff_monitor",
    le_create,
    le_destroy,
    le_reset,
    le_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kLaunchEffVtbl;
}
