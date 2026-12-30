/* SPDX-License-Identifier: MIT
 *
 * Test derived plugin with unsupported ABI version (99) for rejection testing.
 */
#include "vehicle_sil/scenario/derived_plugin_v1.h"

static const VsilDerivedPluginV1 kBadAbiVtbl = {
    99u,
    "bad_abi",
    NULL,
    NULL,
    NULL,
    NULL,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kBadAbiVtbl;
}
