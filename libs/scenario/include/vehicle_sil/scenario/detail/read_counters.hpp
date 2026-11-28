// SPDX-License-Identifier: MIT
//
// Thread-local counters for observing scenario declaration reads vs full Reader / template / CSV
// loads in tests without adding callbacks to production call sites. Internal.
#pragma once

#include <cstddef>

namespace vehicle_sil::scenario::detail {

struct ReadCounters
{
    std::size_t declaration_reads = 0;
    std::size_t reader_runs = 0;
    std::size_t template_reads = 0;
    std::size_t csv_reads = 0;
};

[[nodiscard]] ReadCounters* active_read_counters() noexcept;

class ScopedReadCounters
{
public:
    explicit ScopedReadCounters(ReadCounters& counters) noexcept;
    ~ScopedReadCounters();
    ScopedReadCounters(const ScopedReadCounters&) = delete;
    ScopedReadCounters& operator=(const ScopedReadCounters&) = delete;

private:
    ReadCounters* previous_ = nullptr;
};

} // namespace vehicle_sil::scenario::detail
