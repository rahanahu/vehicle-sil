/* SPDX-License-Identifier: MIT
 *
 * C99 ABI safety and behavior tests for examples/derived_plugin/efficiency_plugin.c.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <float.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern const VsilDerivedPluginV1* vsil_derived_plugin_v1(void);

static int g_failures = 0;

static void check_impl(int cond, const char* expr, int line)
{
    if (!cond)
    {
        fprintf(stderr, "FAIL line %d: %s\n", line, expr);
        ++g_failures;
    }
}

#define CHECK(expr) check_impl((expr) != 0, #expr, __LINE__)

static void test_non_nul_config_json_len(const VsilDerivedPluginV1* plugin)
{
    /* Deliberately allocate without trailing NUL and place extra digits right after config_json_len.
     * Pre-fix strstr/strtod reads past config_json_len and parses ratio_max as 2.099 instead of 2.0. */
    static const char kRaw[] = "{\"ratio_min\":1.0,\"ratio_max\":2.099}";
    const size_t exact_len = strlen("{\"ratio_min\":1.0,\"ratio_max\":2.0");
    char* buf = (char*)malloc(exact_len + 4);
    CHECK(buf != NULL);
    if (!buf)
    {
        return;
    }
    memcpy(buf, kRaw, exact_len + 4); /* trailing "99}\0" stays outside exact_len */
    /* Overwrite byte right after exact_len with digits and NO NUL before them. */
    buf[exact_len] = '9';
    buf[exact_len + 1] = '9';
    buf[exact_len + 2] = '}';
    buf[exact_len + 3] = '\0';

    /* Also test exact-size non-NUL heap buffer for ASan OOB detection. */
    char* tight = (char*)malloc(exact_len);
    CHECK(tight != NULL);
    if (tight)
    {
        memcpy(tight, "{\"ratio_min\":1.0,\"ratio_max\":2.0", exact_len);
        void* handle = NULL;
        const int rc = plugin->create(tight, exact_len, &handle);
        CHECK(rc == 0 && handle != NULL);
        if (rc == 0 && handle)
        {
            plugin->destroy(handle);
        }
        free(tight);
    }

    void* handle = NULL;
    const int rc = plugin->create(buf, exact_len, &handle);
    CHECK(rc == 0 && handle != NULL);
    if (rc == 0 && handle)
    {
        VsilDerivedInput inputs[2];
        VsilDerivedOutput outputs[2];
        char err[128];
        memset(inputs, 0, sizeof(inputs));
        memset(outputs, 0, sizeof(outputs));
        memset(err, 0, sizeof(err));

        inputs[0].name = "P.v";
        inputs[0].value = 2.05;
        inputs[0].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID | VSIL_SAMPLE_IS_TRIGGER;
        inputs[1].name = "I.v";
        inputs[1].value = 1.0;
        inputs[1].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;

        /* ratio = 2.05 MUST exceed ratio_max = 2.0 (would wrongly look in-range if 2.099 was read). */
        CHECK(plugin->step(handle, 1000000, 1, inputs, 2, outputs, 2, err, sizeof(err)) == 0);
        CHECK(outputs[0].state == VSIL_OUTPUT_NEW_SAMPLE && fabs(outputs[0].value - 2.05) < 1e-12);
        CHECK(outputs[1].state == VSIL_OUTPUT_NEW_SAMPLE && outputs[1].value == 1.0);

        /* ratio = 1.5 MUST be in-range [1.0, 2.0] and clear consec_fault. */
        inputs[0].value = 1.5;
        CHECK(plugin->step(handle, 2000000, 1, inputs, 2, outputs, 2, err, sizeof(err)) == 0);
        CHECK(outputs[1].value == 0.0);

        /* Build up consec_fault and verify reset() clears it. */
        inputs[0].value = 0.5;
        CHECK(plugin->step(handle, 3000000, 1, inputs, 2, outputs, 2, err, sizeof(err)) == 0);
        CHECK(outputs[1].value == 1.0);
        CHECK(plugin->reset(handle) == 0);
        inputs[0].value = 0.5;
        CHECK(plugin->step(handle, 4000000, 1, inputs, 2, outputs, 2, err, sizeof(err)) == 0);
        CHECK(outputs[1].value == 1.0); /* 1, not 2, because reset() cleared consec_fault */

        plugin->destroy(handle);
    }
    free(buf);
}

static void test_create_validation(const VsilDerivedPluginV1* plugin)
{
    void* handle = NULL;

    /* NULL config with zero len uses defaults [0.4, 0.6]. */
    CHECK(plugin->create(NULL, 0, &handle) == 0 && handle != NULL);
    if (handle)
    {
        plugin->destroy(handle);
        handle = NULL;
    }

    /* NULL config with non-zero len fails. */
    CHECK(plugin->create(NULL, 4, &handle) != 0);

    /* Oversized config_json_len fails. */
    static const char kEmpty[] = "{}";
    CHECK(plugin->create(kEmpty, 70000u, &handle) != 0);

    /* Non-finite ratio_max fails. */
    static const char kInf[] = "{\"ratio_min\":0.4,\"ratio_max\":1e309}";
    CHECK(plugin->create(kInf, strlen(kInf), &handle) != 0);

    /* Inverted bounds ratio_min > ratio_max fail. */
    static const char kInverted[] = "{\"ratio_min\":0.9,\"ratio_max\":0.2}";
    CHECK(plugin->create(kInverted, strlen(kInverted), &handle) != 0);
}

static void test_step_fail_closed(const VsilDerivedPluginV1* plugin)
{
    void* handle = NULL;
    CHECK(plugin->create(NULL, 0, &handle) == 0 && handle != NULL);
    if (!handle)
    {
        return;
    }

    VsilDerivedInput inputs[2];
    VsilDerivedOutput outputs[2];
    char err[128];

    /* 1. Division by zero. */
    memset(inputs, 0, sizeof(inputs));
    memset(outputs, 0, sizeof(outputs));
    memset(err, 0, sizeof(err));
    inputs[0].value = 1.0;
    inputs[0].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID | VSIL_SAMPLE_IS_TRIGGER;
    inputs[1].value = 0.0;
    inputs[1].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;
    CHECK(plugin->step(handle, 1, 1, inputs, 2, outputs, 2, err, sizeof(err)) != 0);
    CHECK(err[0] != '\0');

    /* 2. Missing VSIL_SAMPLE_VALID on input[0]. */
    memset(err, 0, sizeof(err));
    inputs[0].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_IS_TRIGGER;
    inputs[1].value = 2.0;
    inputs[1].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;
    CHECK(plugin->step(handle, 2, 1, inputs, 2, outputs, 2, err, sizeof(err)) != 0);
    CHECK(err[0] != '\0');

    /* 3. Missing VSIL_SAMPLE_VALID on input[1]. */
    memset(err, 0, sizeof(err));
    inputs[0].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID | VSIL_SAMPLE_IS_TRIGGER;
    inputs[1].flags = VSIL_SAMPLE_CONNECTED;
    CHECK(plugin->step(handle, 3, 1, inputs, 2, outputs, 2, err, sizeof(err)) != 0);
    CHECK(err[0] != '\0');

    /* 4. Non-finite input value. */
    memset(err, 0, sizeof(err));
    inputs[0].value = (double)NAN;
    inputs[1].value = 2.0;
    inputs[1].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;
    CHECK(plugin->step(handle, 4, 1, inputs, 2, outputs, 2, err, sizeof(err)) != 0);
    CHECK(err[0] != '\0');

    /* 5. Non-finite ratio overflow (DBL_MAX / 0.5 -> +Inf). */
    memset(err, 0, sizeof(err));
    inputs[0].value = DBL_MAX;
    inputs[1].value = 0.5;
    inputs[1].flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;
    CHECK(plugin->step(handle, 5, 1, inputs, 2, outputs, 2, err, sizeof(err)) != 0);
    CHECK(err[0] != '\0');

    plugin->destroy(handle);
}

int main(void)
{
    const VsilDerivedPluginV1* plugin = vsil_derived_plugin_v1();
    CHECK(plugin != NULL);
    CHECK(plugin->abi_version == VSIL_DERIVED_ABI_VERSION);
    CHECK(strcmp(plugin->name, "efficiency_monitor") == 0);
    test_non_nul_config_json_len(plugin);
    test_create_validation(plugin);
    test_step_fail_closed(plugin);
    if (g_failures != 0)
    {
        fprintf(stderr, "FAILED: %d check(s)\n", g_failures);
        return 1;
    }
    printf("efficiency_plugin tests passed\n");
    return 0;
}
