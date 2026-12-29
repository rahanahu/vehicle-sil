// SPDX-License-Identifier: MIT
#pragma once

#include "vehicle_sil/control/wire.hpp"

#include <cstdint>
#include <utility>

namespace vehicle_sil::control_silkit::detail {

/// Guarded by the transport's command mutex. A Probe may make the round trip before
/// Hello's Publish returns. Keep just the fact that this session was probed.
class CommandAdmission
{
public:
    [[nodiscard]] bool is_open() const { return phase_ == Phase::Open; }
    [[nodiscard]] bool is_closed() const { return phase_ == Phase::Closed; }

    bool defer_probe(const control::wire::Addressed& to, std::uint64_t session)
    {
        if (is_open() || is_closed() || to.kind != control::wire::Kind::Probe || to.session != session)
        {
            return false;
        }
        phase_ = Phase::ProbePending;
        return true;
    }

    /// After Hello and the lease succeeded, does the setup thread owe a Ready?
    [[nodiscard]] bool open() { return std::exchange(phase_, Phase::Open) == Phase::ProbePending; }
    void close() { phase_ = Phase::Closed; }

private:
    enum class Phase
    {
        Starting,
        ProbePending,
        Open,
        Closed,
    };
    Phase phase_ = Phase::Starting;
};

} // namespace vehicle_sil::control_silkit::detail
