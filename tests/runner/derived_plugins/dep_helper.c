/* SPDX-License-Identifier: MIT
 *
 * Helper shared library co-located beside dep_consumer_plugin to test
 * LOAD_WITH_ALTERED_SEARCH_PATH (Windows) and RPATH/$ORIGIN (POSIX) dependency loading & rollback.
 */
#if defined(_WIN32)
#define VSIL_HELPER_EXPORT __declspec(dllexport)
#elif defined(__GNUC__) || defined(__clang__)
#define VSIL_HELPER_EXPORT __attribute__((visibility("default")))
#else
#define VSIL_HELPER_EXPORT
#endif

VSIL_HELPER_EXPORT double vsil_test_dep_scale(double x)
{
    return x * 3.0;
}
