/* SPDX-License-Identifier: MIT
 *
 * Sentinel plugin that writes a marker file from DllMain / __attribute__((constructor)) if loaded.
 * Used to prove `vehicle_sil_launch check --derived` performs ZERO dynamic library loading.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <stdio.h>
#include <stdlib.h>

static void mark_loaded(void)
{
    const char* path = getenv("VSIL_TEST_DERIVED_SENTINEL");
    if (path && path[0])
    {
        FILE* f = fopen(path, "wb");
        if (f)
        {
            fputs("LOADED\n", f);
            fclose(f);
        }
    }
}

#ifdef _WIN32
#include <windows.h>
BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID reserved)
{
    (void)hinst;
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH)
    {
        mark_loaded();
    }
    return TRUE;
}
#else
__attribute__((constructor)) static void on_load(void) { mark_loaded(); }
#endif

static int s_create(const char* c, size_t n, void** h)
{
    (void)c;
    (void)n;
    *h = malloc(1);
    return *h ? 0 : 1;
}
static void s_destroy(void* h) { free(h); }
static int s_reset(void* h)
{
    (void)h;
    return 0;
}
static int s_step(void* h, int64_t t, uint64_t g, const VsilDerivedInput* in, size_t ni,
                  VsilDerivedOutput* out, size_t no, char* e, size_t el)
{
    (void)h;
    (void)t;
    (void)g;
    (void)in;
    (void)ni;
    (void)e;
    (void)el;
    for (size_t i = 0; i < no; ++i)
    {
        out[i].value = 1.0;
        out[i].state = VSIL_OUTPUT_NEW_SAMPLE;
    }
    return 0;
}

static const VsilDerivedPluginV1 kSentinelVtbl = {
    VSIL_DERIVED_ABI_VERSION,
    "sentinel_plugin",
    s_create,
    s_destroy,
    s_reset,
    s_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kSentinelVtbl;
}
