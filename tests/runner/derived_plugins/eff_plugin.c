/* SPDX-License-Identifier: MIT
 *
 * Test derived plugin (pure C99): stateful consecutive fault counter + optional lifecycle tracker
 * + div-by-zero / NaN error injection for DerivedPluginHost unit tests.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct EffState
{
    double ratio_min;
    double ratio_max;
    int emit_nan;
    int fail_reset;
    int consec;
    int reset_count;
    char tracker_file[512];
} EffState;

static void append_tracker(const char* path, const char* line)
{
    if (!path || !path[0])
    {
        return;
    }
    FILE* f = fopen(path, "ab");
    if (f)
    {
        fprintf(f, "%s\n", line);
        fclose(f);
    }
}

static int parse_json_double(const char* json, const char* key, double* out)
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

static void parse_json_string(const char* json, const char* key, char* dst, size_t dst_len)
{
    dst[0] = '\0';
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char* p = strstr(json, pat);
    if (!p)
    {
        return;
    }
    p = strchr(p + strlen(pat), ':');
    if (!p)
    {
        return;
    }
    p = strchr(p, '"');
    if (!p)
    {
        return;
    }
    ++p;
    size_t n = 0;
    while (*p && *p != '"' && n + 1 < dst_len)
    {
        if (*p == '\\' && p[1])
        {
            ++p;
        }
        dst[n++] = *p++;
    }
    dst[n] = '\0';
}

static int eff_create(const char* config_json, size_t config_json_len, void** out_handle)
{
    EffState* st = (EffState*)calloc(1, sizeof(EffState));
    if (!st)
    {
        return 1;
    }
    st->ratio_min = 0.4;
    st->ratio_max = 0.6;
    if (config_json && config_json_len > 0)
    {
        double v = 0.0;
        if (parse_json_double(config_json, "ratio_min", &v))
        {
            st->ratio_min = v;
        }
        if (parse_json_double(config_json, "ratio_max", &v))
        {
            st->ratio_max = v;
        }
        if (parse_json_double(config_json, "emit_nan", &v) && v != 0.0)
        {
            st->emit_nan = 1;
        }
        if (parse_json_double(config_json, "fail_reset", &v) && v != 0.0)
        {
            st->fail_reset = 1;
        }
        parse_json_string(config_json, "tracker_file", st->tracker_file, sizeof(st->tracker_file));
    }
    append_tracker(st->tracker_file, "CREATE");
    *out_handle = st;
    return 0;
}

static void eff_destroy(void* handle)
{
    EffState* st = (EffState*)handle;
    if (!st)
    {
        return;
    }
    append_tracker(st->tracker_file, "DESTROY");
    free(st);
}

static int eff_reset(void* handle)
{
    EffState* st = (EffState*)handle;
    if (!st)
    {
        return 1;
    }
    st->consec = 0;
    st->reset_count += 1;
    append_tracker(st->tracker_file, "RESET");
    return st->fail_reset ? 3 : 0;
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
    EffState* st = (EffState*)handle;
    if (!st || num_inputs < 2 || num_outputs < 2)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "invalid-arity");
        }
        return 1;
    }
    const double p = inputs[0].value;
    const double c = inputs[1].value;
    if (c == 0.0)
    {
        if (err_buf && err_buf_len > 0)
        {
            snprintf(err_buf, err_buf_len, "derived-div-by-zero");
        }
        return 2;
    }
    if (st->emit_nan)
    {
        outputs[0].value = NAN;
        outputs[0].state = VSIL_OUTPUT_NEW_SAMPLE;
        outputs[1].value = 0.0;
        outputs[1].state = VSIL_OUTPUT_NEW_SAMPLE;
        return 0;
    }
    const double ratio = p / c;
    if (ratio < st->ratio_min || ratio > st->ratio_max)
    {
        st->consec += 1;
    }
    else
    {
        st->consec = 0;
    }
    outputs[0].value = ratio;
    outputs[0].state = VSIL_OUTPUT_NEW_SAMPLE;
    outputs[1].value = (double)st->consec;
    outputs[1].state = VSIL_OUTPUT_NEW_SAMPLE;
    if (num_outputs >= 3)
    {
        outputs[2].value = (double)st->reset_count;
        outputs[2].state = VSIL_OUTPUT_NEW_SAMPLE;
    }
    return 0;
}

static const VsilDerivedPluginV1 kVtbl = {
    VSIL_DERIVED_ABI_VERSION,
    "eff_monitor",
    eff_create,
    eff_destroy,
    eff_reset,
    eff_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kVtbl;
}
