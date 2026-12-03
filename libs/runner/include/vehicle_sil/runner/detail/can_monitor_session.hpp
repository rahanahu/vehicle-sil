// SPDX-License-Identifier: MIT
//
// Standalone passive SIL Kit CAN monitor session behind the runner's SIL-Kit-free boundary.
// Joins an external loopback SIL Kit registry in Autonomous mode without virtual time
// synchronisation, attaches passive RX-only CAN taps (accepting both timed and untimed frames),
// and enforces strict untap-before-stop teardown order. Internal.
#pragma once

#include "vehicle_sil/runner/run_events.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::runner::detail {

struct CanMonitorBatch
{
    std::vector<CapturedCanFrame> frames{};
    std::vector<std::uint64_t> queue_dropped{};
    std::vector<std::uint64_t> untimed_dropped{};

    [[nodiscard]] bool has_drops() const noexcept
    {
        for (const std::uint64_t n : queue_dropped)
        {
            if (n > 0)
            {
                return true;
            }
        }
        for (const std::uint64_t n : untimed_dropped)
        {
            if (n > 0)
            {
                return true;
            }
        }
        return false;
    }

    [[nodiscard]] bool empty() const noexcept { return frames.empty() && !has_drops(); }
};

struct CanMonitorSessionOptions
{
    std::string participant_name{};
    std::string registry_uri{};
    std::vector<std::string> can_networks{};
    std::chrono::milliseconds start_timeout{8000};
    std::chrono::milliseconds name_in_use_wait{2000};
    std::chrono::milliseconds shutdown_timeout{5000};
};

class CanMonitorSession
{
public:
    static constexpr std::size_t kDefaultBatchFrames = 512;

    CanMonitorSession();
    ~CanMonitorSession();
    CanMonitorSession(const CanMonitorSession&) = delete;
    CanMonitorSession& operator=(const CanMonitorSession&) = delete;

    /// Connects to the external SIL Kit registry in Autonomous mode (virtual_time = nullopt,
    /// listen_on_network = false), attaches passive RX-only CAN taps with accept_untimed = true,
    /// calls live_begins() BEFORE starting the participant lifecycle so initial frames are never
    /// missed, and waits up to start_timeout (interruptible by stop_check).
    void start(const CanMonitorSessionOptions& options, const std::function<bool()>& stop_check = {});
    /// True once participant creation and CAN tap attachment succeeded (distinguishes connect
    /// failure from stop after connecting).
    [[nodiscard]] bool connected() const noexcept;

    [[nodiscard]] CanMonitorBatch take_live(std::size_t max_frames = kDefaultBatchFrames);
    [[nodiscard]] CanMonitorBatch take_live_and_end();

    /// Marks shared callback state closed and clears rings BEFORE stopping ParticipantRuntime.
    void untap() noexcept;
    /// Untaps (if still tapped) and stops/destroys ParticipantRuntime cleanly.
    void stop(std::string_view reason = "CAN monitor stopped") noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace vehicle_sil::runner::detail
