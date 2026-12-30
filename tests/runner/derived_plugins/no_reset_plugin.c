/* SPDX-License-Identifier: MIT
 *
 * Test derived plugin with NULL reset() callback for mandatory-callback rejection testing.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <stdlib.h>

static int ok_create(const char* c, size_t n, void** h)
{
    (void)c;
    (void)n;
    *h = malloc(1);
    return *h ? 0 : 1;
}
static void ok_destroy(void* h) { free(h); }
static int ok_step(void* h, int64_t t, uint64_t g, const VsilDerivedInput* in, size_t ni,
                   VsilDerivedOutput* out, size_t no, char* e, size_t el)
{
    (void)h;
    (void)t;
    (void)g;
    (void)in;
    (void)ni;
    (void)out;
    (void)no;
    (void)e;
    (void)el;
    return 0;
}

static const VsilDerivedPluginV1 kNoResetVtbl = {
    VSIL_DERIVED_ABI_VERSION,
    "no_reset",
    ok_create,
    ok_destroy,
    NULL,
    ok_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kNoResetVtbl;
}
