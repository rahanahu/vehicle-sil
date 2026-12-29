// SPDX-License-Identifier: MIT
#pragma once

#include "vehicle_sil/trace/trace.hpp"

#include <cstdio>
#include <cstdlib>
#include <exception>
#include <string>

namespace vehicle_sil::test {

/// One test owns the trace in this process. Children do not start a profile from this variable.
/// An explicit VEHICLE_SIL_TRACE session owns its own lifetime, including the exit handler.
class FailureTrace
{
public:
    FailureTrace(const char* family, const char* part,
                 const char* directory = std::getenv("VEHICLE_SIL_TEST_TRACE")) noexcept
    {
        if (!directory || !*directory || trace::enabled())
        {
            return;
        }
        try
        {
            const std::string name = std::string(family) + "-" + part;
            owns_ = trace::start_checkpoints(directory);
            if (owns_)
            {
                trace::set_process_name(name);
                trace::checkpoint("test.begin");
            }
        }
        catch (const std::exception& e)
        {
            std::fprintf(stderr, "Cannot start failure trace: %s\n", e.what());
        }
    }

    FailureTrace(const FailureTrace&) = delete;
    FailureTrace& operator=(const FailureTrace&) = delete;

    int finish(int code)
    {
        if (owns_)
        {
            owns_ = false;
            if (code == 0 || code == 77)
            {
                trace::discard();
            }
            else
            {
                trace::checkpoint("test.failed", static_cast<unsigned>(code));
                try
                {
                    if (const auto path = trace::flush())
                    {
                        std::fprintf(stderr, "Failure trace: %s\n", path->filename().string().c_str());
                    }
                }
                catch (const std::exception& e)
                {
                    std::fprintf(stderr, "Cannot report failure trace: %s\n", e.what());
                }
            }
        }
        return code;
    }

private:
    bool owns_ = false;
};

} // namespace vehicle_sil::test
