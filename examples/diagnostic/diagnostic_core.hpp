// SPDX-License-Identifier: MIT
//
// Shared diagnostic example logic used by both the SIL executable (vehicle_sil_diagnostic) and
// the direct Vector XL executable (vehicle_sil_diagnostic_xl).
//
// NOTE: This is a test-only example protocol on a dedicated test bus ("DIAG_CAN"):
//   - 1 request, 100 ms after the first step
//   - 11-bit standard CAN ID 0x701 (request), 0x709 (response), 1-byte correlation payload
//   - 30 ms response timeout
// It is NOT a generic diagnostic standard (UDS/OBD-II) or a real-vehicle command.
//
// This header depends only on vehicle_sil::can and vehicle_sil::core (no SIL Kit, no Vector XL).
#pragma once

#include "vehicle_sil/can/frame.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <chrono>
#include <cstdint>
#include <functional>
#include <optional>
#include <string_view>
#include <utility>

namespace vehicle_sil::diagnostic_example {

inline constexpr std::string_view kBusName = "DIAG_CAN";
inline constexpr std::uint32_t kRequestId = 0x701u;
inline constexpr std::uint32_t kResponseId = 0x709u;
inline constexpr std::uint8_t kPayloadLength = 1u;
inline constexpr std::uint8_t kInitialCorrelation = 0x01u;
inline constexpr SimDuration kRequestDelay = std::chrono::milliseconds(100);
inline constexpr SimDuration kResponseTimeout = std::chrono::milliseconds(30);
inline constexpr SimDuration kDefaultStep = std::chrono::milliseconds(10);

enum class RequestOutcome : std::uint8_t
{
    None = 0,       ///< No request has reached a terminal outcome yet.
    Succeeded = 1,  ///< Matching response received with send_time <= ts < send_time + timeout.
    TimedOut = 2,   ///< No matching response arrived before the deadline.
    SendFailed = 3, ///< Request rejected synchronously by send() or failed in on_transmit().
};

[[nodiscard]] inline std::string_view to_string(RequestOutcome outcome) noexcept
{
    switch (outcome)
    {
    case RequestOutcome::None: return "none";
    case RequestOutcome::Succeeded: return "succeeded";
    case RequestOutcome::TimedOut: return "timed_out";
    case RequestOutcome::SendFailed: return "send_failed";
    }
    return "none";
}

struct DiagnosticResult
{
    RequestOutcome outcome = RequestOutcome::None;
    SimTime send_time{};
    SimTime finished_at{};
    std::uint8_t correlation = 0;

    [[nodiscard]] friend bool operator==(const DiagnosticResult&, const DiagnosticResult&) noexcept = default;
};

struct DiagnosticStatistics
{
    std::uint64_t requests_attempted = 0;
    std::uint64_t succeeded = 0;
    std::uint64_t timed_out = 0;
    std::uint64_t send_failed = 0;

    [[nodiscard]] std::uint64_t terminal_count() const noexcept
    {
        return succeeded + timed_out + send_failed;
    }
};

struct DiagnosticOptions
{
    SimDuration request_delay = kRequestDelay;
    SimDuration response_timeout = kResponseTimeout;
    std::uint8_t correlation = kInitialCorrelation;
    /// Optional callback invoked once per terminal request outcome on the step thread.
    std::function<void(const DiagnosticResult&)> on_result{};
};

/// Single-request diagnostic client running over any can::RawChannel (virtual bus, SIL Kit, or
/// ExternalPortAdapter).
///
/// Rules:
/// - Schedules one request at first_step + request_delay. Never automatically retries.
/// - Local transmit token (`tx_token`) is distinct from the 1-byte frame correlation value so an
///   unrelated transmit failure (e.g. a response frame) never terminates the pending request.
/// - A response is accepted iff format == Standard, id == 0x709, length == 1,
///   data[0] == correlation, and send_time <= ts < send_time + response_timeout (compared as
///   SimTime directly; exact deadline ts == send_time + response_timeout is expired).
/// - Each request reaches at most one terminal outcome: Succeeded, TimedOut, or SendFailed.
/// - Timeout or SendFailed alone never closes the port.
class DiagnosticClient
{
public:
    explicit DiagnosticClient(can::RawChannel& channel, DiagnosticOptions options = {})
      : channel_(channel), options_(std::move(options))
    {
        channel_.on_transmit([this](const can::TransmitEvent& event) { on_transmit(event); });
        channel_.on_frame([this](const can::TimedFrame& frame) { on_frame(frame); });
    }

    DiagnosticClient(const DiagnosticClient&) = delete;
    DiagnosticClient& operator=(const DiagnosticClient&) = delete;

    /// Called once per host/ECU step in the application stage (after RawChannel::process()).
    void step(SimTime now)
    {
        if (!first_step_)
        {
            first_step_ = now;
        }
        // RawChannel::process() already delivered all transmit events and all frames with
        // timestamp < now. If now >= deadline and the request is still pending, no valid response
        // arrived strictly before the deadline.
        if (pending_ && now >= pending_->deadline)
        {
            finish(RequestOutcome::TimedOut, now);
        }
        if (!request_issued_ && now >= *first_step_ + options_.request_delay)
        {
            issue_request(now, options_.correlation);
        }
    }

    [[nodiscard]] bool has_pending() const noexcept { return pending_.has_value(); }
    [[nodiscard]] const std::optional<DiagnosticResult>& last_result() const noexcept { return last_result_; }
    [[nodiscard]] RequestOutcome last_outcome() const noexcept
    {
        return last_result_ ? last_result_->outcome : RequestOutcome::None;
    }
    [[nodiscard]] const DiagnosticStatistics& statistics() const noexcept { return stats_; }

private:
    struct PendingRequest
    {
        std::uint64_t tx_token = 0;   ///< Local RawChannel::send() token (distinct from payload byte).
        std::uint8_t correlation = 0; ///< 1-byte correlation value carried in payload[0].
        SimTime send_time{};          ///< Step time when the request was issued.
        SimTime deadline{};           ///< Exclusive upper bound: send_time + response_timeout.
    };

    void issue_request(SimTime now, std::uint8_t correlation)
    {
        request_issued_ = true;
        ++stats_.requests_attempted;
        const std::uint64_t tx_token = next_tx_token_++;
        const can::Frame frame = can::Frame::standard(kRequestId, {correlation});
        const can::RawSendStatus status = channel_.send(frame, tx_token);
        if (status != can::RawSendStatus::Ok)
        {
            // Immediate rejection (QueueFull / InvalidFrame): RawChannel emits no TransmitEvent.
            record_outcome(RequestOutcome::SendFailed, now, correlation, now);
            return;
        }
        pending_ = PendingRequest{
            .tx_token = tx_token,
            .correlation = correlation,
            .send_time = now,
            .deadline = now + options_.response_timeout,
        };
    }

    void on_transmit(const can::TransmitEvent& event)
    {
        if (!pending_ || event.kind != can::TransmitEvent::Kind::Failed)
        {
            return;
        }
        if (event.token != pending_->tx_token)
        {
            return;
        }
        finish(RequestOutcome::SendFailed, event.time);
    }

    void on_frame(const can::TimedFrame& timed)
    {
        if (!pending_)
        {
            return;
        }
        const can::Frame& f = timed.frame;
        if (f.format != can::IdFormat::Standard || f.id != kResponseId || f.length != kPayloadLength ||
            f.data[0] != pending_->correlation)
        {
            return;
        }
        if (timed.time < pending_->send_time || timed.time >= pending_->deadline)
        {
            return;
        }
        finish(RequestOutcome::Succeeded, timed.time);
    }

    void finish(RequestOutcome outcome, SimTime finished_at)
    {
        const PendingRequest req = *pending_;
        pending_.reset();
        record_outcome(outcome, req.send_time, req.correlation, finished_at);
    }

    void record_outcome(RequestOutcome outcome, SimTime send_time, std::uint8_t correlation, SimTime finished_at)
    {
        switch (outcome)
        {
        case RequestOutcome::Succeeded: ++stats_.succeeded; break;
        case RequestOutcome::TimedOut: ++stats_.timed_out; break;
        case RequestOutcome::SendFailed: ++stats_.send_failed; break;
        case RequestOutcome::None: break;
        }
        last_result_ = DiagnosticResult{
            .outcome = outcome,
            .send_time = send_time,
            .finished_at = finished_at,
            .correlation = correlation,
        };
        if (options_.on_result)
        {
            options_.on_result(*last_result_);
        }
    }

    can::RawChannel& channel_;
    DiagnosticOptions options_;
    std::optional<SimTime> first_step_;
    bool request_issued_ = false;
    // Start local transmit tokens well outside 0 and 1-byte correlation values.
    std::uint64_t next_tx_token_ = 0x1000u;
    std::optional<PendingRequest> pending_;
    std::optional<DiagnosticResult> last_result_;
    DiagnosticStatistics stats_{};
};

} // namespace vehicle_sil::diagnostic_example
