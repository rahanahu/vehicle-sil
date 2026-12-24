// SPDX-License-Identifier: MIT
//
// Tests of examples/diagnostic/diagnostic_core.hpp:
//  - Same diagnostic client on virtual bus (LocalBench) and real SIL Kit (Simulation)
//  - Exact SimTime window [send_time, send_time + 30ms) under batched step processing (100/130/150)
//  - Immediate send rejection, flush() QueueFull/Failed, correlated TransmitFailed, unrelated token
//    isolation, no-response timeout, and zero automatic retries after queue recovery.
#include "diagnostic_core.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/can/frame.hpp"
#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/port.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <chrono>
#include <cstdint>
#include <deque>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::Ecu;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::Simulation;
using vehicle_sil::can::Frame;
using vehicle_sil::can::FrameSink;
using vehicle_sil::can::Host;
using vehicle_sil::can::IdFormat;
using vehicle_sil::can::Port;
using vehicle_sil::can::PortEvent;
using vehicle_sil::can::PortEventSink;
using vehicle_sil::can::RawChannel;
using vehicle_sil::can::RawChannelOptions;
using vehicle_sil::can::SendResult;
using vehicle_sil::can::TimedFrame;
using vehicle_sil::can::TimeDomain;
using vehicle_sil::can::TransmitCapabilities;
using vehicle_sil::diagnostic_example::DiagnosticClient;
using vehicle_sil::diagnostic_example::DiagnosticOptions;
using vehicle_sil::diagnostic_example::DiagnosticResult;
using vehicle_sil::diagnostic_example::kBusName;
using vehicle_sil::diagnostic_example::kDefaultStep;
using vehicle_sil::diagnostic_example::kInitialCorrelation;
using vehicle_sil::diagnostic_example::kRequestId;
using vehicle_sil::diagnostic_example::kResponseId;
using vehicle_sil::diagnostic_example::RequestOutcome;

namespace {

SimTime at(std::chrono::milliseconds ms)
{
    return SimTime{} + ms;
}

/// Scriptable virtual-time CAN port for deterministic boundary tests.
class ScriptedPort final : public Port
{
public:
    SendResult send_result = SendResult::Accepted;
    std::optional<std::uint32_t> fail_id;
    TransmitCapabilities caps = TransmitCapabilities::None;
    std::vector<TimedFrame> sent;
    std::vector<std::uint64_t> sent_tokens;

    void inject_frame(TimedFrame tf) { rx_.push_back(tf); }
    void inject_event(PortEvent ev) { events_.push_back(ev); }

    [[nodiscard]] TimeDomain time_domain() const noexcept override { return TimeDomain::Virtual; }
    [[nodiscard]] TransmitCapabilities transmit_capabilities() const noexcept override { return caps; }

    std::size_t release_before(SimTime now, FrameSink sink) override
    {
        std::size_t n = 0;
        std::deque<TimedFrame> kept;
        for (const auto& tf : rx_)
        {
            if (tf.time < now)
            {
                sink(tf);
                ++n;
            }
            else
            {
                kept.push_back(tf);
            }
        }
        rx_ = std::move(kept);
        return n;
    }

    std::size_t release_events_before(SimTime now, PortEventSink sink) override
    {
        std::size_t n = 0;
        std::deque<PortEvent> kept;
        for (const auto& ev : events_)
        {
            if (ev.time < now)
            {
                sink(ev);
                ++n;
            }
            else
            {
                kept.push_back(ev);
            }
        }
        events_ = std::move(kept);
        return n;
    }

    SendResult send(const TimedFrame& frame) override { return send(frame, 0); }

    SendResult send(const TimedFrame& frame, std::uint64_t token) override
    {
        if (fail_id && frame.frame.id == *fail_id)
        {
            return SendResult::Failed;
        }
        if (send_result != SendResult::Accepted)
        {
            return send_result;
        }
        sent.push_back(frame);
        sent_tokens.push_back(token);
        return SendResult::Accepted;
    }

private:
    std::deque<TimedFrame> rx_;
    std::deque<PortEvent> events_;
};

struct ResponderBehavior
{
    bool send_wrong_frames = false;
    bool send_valid_reply = true;
};

class DiagnosticAppForTest
{
public:
    explicit DiagnosticAppForTest(Ecu& ecu, std::vector<DiagnosticResult>* observed = nullptr)
      : channel_(ecu.can(std::string(kBusName))),
        client_(channel_, DiagnosticOptions{.on_result = [observed](const DiagnosticResult& r) {
            if (observed != nullptr)
            {
                observed->push_back(r);
            }
        }})
    {
        ecu.on_step([this](SimTime now) { client_.step(now); });
    }

    [[nodiscard]] const DiagnosticClient& client() const noexcept { return client_; }

private:
    RawChannel& channel_;
    DiagnosticClient client_;
};

class ResponderEcu
{
public:
    ResponderEcu(Ecu& ecu, ResponderBehavior behavior)
      : channel_(ecu.can(std::string(kBusName))), behavior_(behavior)
    {
        channel_.on_frame([this](const TimedFrame& tf) {
            if (tf.frame.format == IdFormat::Standard && tf.frame.id == kRequestId && tf.frame.length == 1)
            {
                requests_seen.push_back(tf);
                const std::uint8_t corr = tf.frame.data[0];
                if (behavior_.send_wrong_frames)
                {
                    // Wrong ID, extended ID, wrong lengths (0 and 2), wrong correlation byte.
                    static_cast<void>(channel_.send(Frame::standard(0x708, {corr})));
                    static_cast<void>(channel_.send(Frame::extended(kResponseId, {corr})));
                    static_cast<void>(channel_.send(Frame::standard(kResponseId, {})));
                    static_cast<void>(channel_.send(Frame::standard(kResponseId, {corr, 0xFF})));
                    static_cast<void>(channel_.send(Frame::standard(kResponseId, {static_cast<std::uint8_t>(corr ^ 0xFF)})));
                }
                if (behavior_.send_valid_reply)
                {
                    static_cast<void>(channel_.send(Frame::standard(kResponseId, {corr})));
                }
            }
        });
    }

    std::vector<TimedFrame> requests_seen;

private:
    RawChannel& channel_;
    ResponderBehavior behavior_;
};

} // namespace

TEST_CASE(sil_virtual_and_silkit_same_request)
{
    auto run_case = [](bool use_silkit, ResponderBehavior behavior) {
        std::vector<DiagnosticResult> results;
        Simulation sim = use_silkit ? Simulation(vehicle_sil::SilKitOptions{}) : Simulation();
        auto& diag = sim.add<DiagnosticAppForTest>("Diagnostic", kDefaultStep, &results);
        auto& resp = sim.add<ResponderEcu>("Responder", kDefaultStep, behavior);
        sim.run_for(250ms);
        return std::tuple{results, diag.client().statistics(), resp.requests_seen};
    };

    // 1. Valid reply (after wrong frames): succeeds identically on virtual bus and SIL Kit.
    for (const bool use_silkit : {false, true})
    {
        const auto [results, stats, seen] = run_case(use_silkit, ResponderBehavior{.send_wrong_frames = true, .send_valid_reply = true});
        CHECK_EQ(seen.size(), 1u);
        CHECK(seen[0].time == at(100ms));
        CHECK_EQ(seen[0].frame.data[0], kInitialCorrelation);
        CHECK_EQ(results.size(), 1u);
        CHECK(results[0].outcome == RequestOutcome::Succeeded);
        CHECK(results[0].send_time == at(100ms));
        CHECK(results[0].finished_at >= at(100ms));
        CHECK(results[0].finished_at < at(130ms));
        CHECK_EQ(stats.requests_attempted, 1u);
        CHECK_EQ(stats.succeeded, 1u);
        CHECK_EQ(stats.timed_out, 0u);
        CHECK_EQ(stats.send_failed, 0u);
        CHECK_EQ(stats.terminal_count(), 1u);
    }

    // 2. Wrong frames only (no valid reply): times out identically on virtual bus and SIL Kit.
    for (const bool use_silkit : {false, true})
    {
        const auto [results, stats, seen] = run_case(use_silkit, ResponderBehavior{.send_wrong_frames = true, .send_valid_reply = false});
        CHECK_EQ(seen.size(), 1u);
        CHECK_EQ(results.size(), 1u);
        CHECK(results[0].outcome == RequestOutcome::TimedOut);
        CHECK(results[0].send_time == at(100ms));
        CHECK(results[0].finished_at == at(130ms));
        CHECK_EQ(stats.requests_attempted, 1u);
        CHECK_EQ(stats.succeeded, 0u);
        CHECK_EQ(stats.timed_out, 1u);
        CHECK_EQ(stats.send_failed, 0u);
        CHECK_EQ(stats.terminal_count(), 1u);
    }
}

TEST_CASE(batch_timestamp_window_100_130_150)
{
    auto run_batch = [](std::vector<SimTime> reply_stamps) {
        ScriptedPort port;
        RawChannel channel;
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) { client.step(now); });

        // First step at 0 ms, request issued at 100 ms (deadline = 130 ms).
        host.step(at(0ms));
        CHECK(port.sent.empty());
        host.step(at(100ms));
        CHECK_EQ(port.sent.size(), 1u);
        CHECK(port.sent[0].time == at(100ms));
        CHECK(client.has_pending());

        // Inject all responses before stepping straight to 150 ms.
        for (const SimTime ts : reply_stamps)
        {
            port.inject_frame(TimedFrame{ts, Frame::standard(kResponseId, {kInitialCorrelation})});
        }
        host.step(at(150ms));
        CHECK(!client.has_pending());
        return std::tuple{outcomes, client.statistics()};
    };

    // 99, 130, 131 are all outside [100, 130): rejected -> TimedOut once.
    {
        const auto [outcomes, stats] = run_batch({at(99ms), at(130ms), at(131ms)});
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::TimedOut);
        CHECK_EQ(stats.succeeded, 0u);
        CHECK_EQ(stats.timed_out, 1u);
        CHECK_EQ(stats.terminal_count(), 1u);
    }

    // 100 is at send_time (inclusive): succeeds once even with 99 and 130 in the same batch.
    {
        const auto [outcomes, stats] = run_batch({at(99ms), at(100ms), at(130ms)});
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::Succeeded);
        CHECK(outcomes[0].finished_at == at(100ms));
        CHECK_EQ(stats.succeeded, 1u);
        CHECK_EQ(stats.timed_out, 0u);
        CHECK_EQ(stats.terminal_count(), 1u);
    }

    // 129 is strictly before deadline 130: succeeds once even with 99, 130, 131 in the same batch.
    {
        const auto [outcomes, stats] = run_batch({at(99ms), at(129ms), at(130ms), at(131ms)});
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::Succeeded);
        CHECK(outcomes[0].finished_at == at(129ms));
        CHECK_EQ(stats.succeeded, 1u);
        CHECK_EQ(stats.timed_out, 0u);
        CHECK_EQ(stats.terminal_count(), 1u);
    }

    // Two valid stamps (100 and 129) in the same batch: terminal transition still happens strictly once.
    {
        const auto [outcomes, stats] = run_batch({at(100ms), at(129ms)});
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::Succeeded);
        CHECK(outcomes[0].finished_at == at(100ms));
        CHECK_EQ(stats.terminal_count(), 1u);
    }
}

TEST_CASE(send_failures_token_correlation_and_no_retry)
{
    // 1. Immediate RawChannel::send() rejection (send_capacity full) -> SendFailed once, 0 retries after recovery.
    {
        ScriptedPort port;
        RawChannel channel(RawChannelOptions{.send_capacity = 1});
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) {
            if (now == at(100ms))
            {
                // Fill send_capacity before the diagnostic client attempts to send.
                CHECK(channel.send(Frame::standard(0x123, {0xAA}), 7) == vehicle_sil::can::RawSendStatus::Ok);
            }
            client.step(now);
        });

        host.step(at(0ms));
        host.step(at(100ms));
        CHECK(!client.has_pending());
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::SendFailed);
        CHECK_EQ(port.sent.size(), 1u);
        CHECK_EQ(port.sent[0].frame.id, 0x123u);

        // Queue is empty on subsequent steps: zero automatic retries.
        host.step(at(110ms));
        host.step(at(150ms));
        host.step(at(250ms));
        CHECK_EQ(port.sent.size(), 1u);
        CHECK_EQ(outcomes.size(), 1u);
        CHECK_EQ(client.statistics().send_failed, 1u);
        CHECK_EQ(client.statistics().timed_out, 0u);
        CHECK_EQ(client.statistics().terminal_count(), 1u);
    }

    // 2. Port QueueFull / Failed during flush() -> on_transmit(Failed) terminates once as SendFailed
    //    even if next step is past deadline (150ms); 0 retries after port recovers.
    for (const SendResult failureResult : {SendResult::QueueFull, SendResult::Failed})
    {
        ScriptedPort port;
        port.send_result = failureResult;
        RawChannel channel;
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) { client.step(now); });

        host.step(at(0ms));
        host.step(at(100ms)); // accepted into RawChannel, dropped in flush()
        CHECK(port.sent.empty());

        // Recover port BEFORE stepping past deadline: on_transmit runs before application(), so
        // the request terminates as SendFailed (not TimedOut) and never retries.
        port.send_result = SendResult::Accepted;
        host.step(at(150ms));
        host.step(at(250ms));
        CHECK(port.sent.empty());
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::SendFailed);
        CHECK_EQ(client.statistics().send_failed, 1u);
        CHECK_EQ(client.statistics().timed_out, 0u);
        CHECK_EQ(client.statistics().terminal_count(), 1u);
    }

    // 3. Correlated port accepts in flush() then reports TransmitFailed later -> SendFailed once.
    {
        ScriptedPort port;
        port.caps = TransmitCapabilities::Correlated;
        RawChannel channel;
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) { client.step(now); });

        host.step(at(0ms));
        host.step(at(100ms));
        CHECK_EQ(port.sent.size(), 1u);
        CHECK_EQ(port.sent_tokens.size(), 1u);

        PortEvent txFail;
        txFail.kind = PortEvent::Kind::TransmitFailed;
        txFail.time = at(105ms);
        txFail.id = kRequestId;
        txFail.send_time = at(100ms);
        txFail.token = port.sent_tokens[0];
        txFail.correlated = true;
        port.inject_event(txFail);

        host.step(at(110ms));
        host.step(at(200ms));
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::SendFailed);
        CHECK_EQ(port.sent.size(), 1u); // zero retries
        CHECK_EQ(client.statistics().terminal_count(), 1u);
    }

    // 4. Same-step transmit failure of a separate response frame (0x709) on the same RawChannel
    //    never terminates the pending 0x701 diagnostic request — even when the unrelated frame
    //    reuses token 0, 1, 4096 (same token as the diagnostic request), or 4097.
    for (const std::uint64_t otherToken :
         {std::uint64_t{0}, std::uint64_t{1}, std::uint64_t{4096}, std::uint64_t{4097}})
    {
        ScriptedPort port;
        port.caps = TransmitCapabilities::Correlated;
        port.fail_id = kResponseId;
        RawChannel channel;
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) {
            client.step(now);
            if (now == at(100ms))
            {
                // Same step on the same RawChannel: 0x701 is accepted by the port, 0x709 fails in flush().
                CHECK(channel.send(Frame::standard(kResponseId, {kInitialCorrelation}), otherToken) ==
                      vehicle_sil::can::RawSendStatus::Ok);
            }
        });

        host.step(at(0ms));
        host.step(at(100ms));
        CHECK_EQ(port.sent.size(), 1u);
        CHECK_EQ(port.sent[0].frame.id, kRequestId);
        CHECK_EQ(port.sent_tokens.size(), 1u);
        CHECK_EQ(port.sent_tokens[0], 4096u);
        CHECK(client.has_pending());

        // Also inject a correlated PortEvent::TransmitFailed for 0x709 and a stale send_time 0x701
        // failure with the same token to verify (token, id, send_time) matching on both paths.
        PortEvent unrelatedPortFail;
        unrelatedPortFail.kind = PortEvent::Kind::TransmitFailed;
        unrelatedPortFail.time = at(105ms);
        unrelatedPortFail.id = kResponseId;
        unrelatedPortFail.send_time = at(100ms);
        unrelatedPortFail.token = otherToken;
        unrelatedPortFail.correlated = true;
        port.inject_event(unrelatedPortFail);

        PortEvent staleReqFail;
        staleReqFail.kind = PortEvent::Kind::TransmitFailed;
        staleReqFail.time = at(106ms);
        staleReqFail.id = kRequestId;
        staleReqFail.send_time = at(90ms);
        staleReqFail.token = port.sent_tokens[0];
        staleReqFail.correlated = true;
        port.inject_event(staleReqFail);

        // Next step delivers the flush() Failed event for 0x709 and both injected TransmitFailed events.
        host.step(at(110ms));
        CHECK_EQ(channel.statistics().transmit_failed, 3u);
        CHECK(client.has_pending());
        CHECK(outcomes.empty());

        // Valid response at 115 ms succeeds once.
        port.inject_frame(TimedFrame{at(115ms), Frame::standard(kResponseId, {kInitialCorrelation})});
        host.step(at(120ms));
        CHECK(!client.has_pending());
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::Succeeded);
        CHECK(outcomes[0].finished_at == at(115ms));
        CHECK_EQ(client.statistics().succeeded, 1u);
        CHECK_EQ(client.statistics().send_failed, 0u);
        CHECK_EQ(client.statistics().timed_out, 0u);
        CHECK_EQ(client.statistics().terminal_count(), 1u);
    }

    // 5. No response -> TimedOut only, zero retries.
    {
        ScriptedPort port;
        RawChannel channel;
        std::vector<DiagnosticResult> outcomes;
        DiagnosticClient client(channel, DiagnosticOptions{.on_result = [&](const DiagnosticResult& r) { outcomes.push_back(r); }});
        Host host;
        host.add(channel, port);
        host.set_application([&](SimTime now) { client.step(now); });

        host.step(at(0ms));
        host.step(at(100ms));
        host.step(at(130ms));
        host.step(at(300ms));
        CHECK_EQ(port.sent.size(), 1u);
        CHECK_EQ(outcomes.size(), 1u);
        CHECK(outcomes[0].outcome == RequestOutcome::TimedOut);
        CHECK_EQ(client.statistics().timed_out, 1u);
        CHECK_EQ(client.statistics().send_failed, 0u);
        CHECK_EQ(client.statistics().terminal_count(), 1u);
    }
}
