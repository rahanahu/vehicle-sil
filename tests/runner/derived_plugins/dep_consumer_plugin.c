/* SPDX-License-Identifier: MIT
 *
 * Derived plugin depending on co-located vsil_test_derived_dep_helper shared library.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <stdlib.h>

#if defined(_WIN32)
__declspec(dllimport) double vsil_test_dep_scale(double x);
#else
extern double vsil_test_dep_scale(double x);
#endif

static int dc_create(const char* c, size_t n, void** h)
{
    (void)c;
    (void)n;
    *h = malloc(1);
    return *h ? 0 : 1;
}
static void dc_destroy(void* h) { free(h); }
static int dc_reset(void* h)
{
    (void)h;
    return 0;
}
static int dc_step(void* h, int64_t t, uint64_t g, const VsilDerivedInput* in, size_t ni,
                   VsilDerivedOutput* out, size_t no, char* e, size_t el)
{
    (void)h;
    (void)t;
    (void)g;
    (void)e;
    (void)el;
    if (ni < 1 || no < 1)
    {
        return 1;
    }
    out[0].value = vsil_test_dep_scale(in[0].value);
    out[0].state = VSIL_OUTPUT_NEW_SAMPLE;
    return 0;
}

static const VsilDerivedPluginV1 kDepConsumerVtbl = {
    VSIL_DERIVED_ABI_VERSION,
    "dep_consumer",
    dc_create,
    dc_destroy,
    dc_reset,
    dc_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kDepConsumerVtbl;
}
