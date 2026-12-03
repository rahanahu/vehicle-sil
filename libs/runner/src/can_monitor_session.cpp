// SPDX-License-Identifier: MIT
#include "vehicle_sil/runner/detail/can_monitor_session.hpp"

#include "run_can_recorder.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"

#include <algorithm>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>

namespace vehicle_sil::runner::detail {

namespace {

CanMonitorBatch to_batch(RunCanRecorder::Taken taken)
{
    CanMonitorBatch out;
    out.frames = std::move(taken.frames);
    out.queue_dropped = std::move(taken.queue_dropped);
    out.untimed_dropped = std::move(taken.untimed_dropped);
    return out;
}

} // namespace

struct CanMonitorSession::Impl
{
    std::unique_ptr<ParticipantRuntime> runtime{};
    RunCanRecorder recorder{};
    bool connected = false;

    ~Impl() { stop("CAN monitor destroyed"); }

    void untap() noexcept { recorder.untap(); }

    void stop(std::string_view reason) noexcept
    {
        connected = false;
        // Strict TSan-clean teardown order: mark callback state closed BEFORE stopping runtime.
        recorder.untap();
        if (runtime)
        {
            runtime->stop(reason);
            runtime.reset();
        }
    }
};

CanMonitorSession::CanMonitorSession() : impl_(std::make_unique<Impl>()) {}

CanMonitorSession::~CanMonitorSession() = default;

bool CanMonitorSession::connected() const noexcept { return impl_->connected; }

void CanMonitorSession::start(const CanMonitorSessionOptions& options, const std::function<bool()>& stop_check)
{
    impl_->stop("restarting CAN monitor");

    ParticipantRuntimeOptions runtime_opts;
    runtime_opts.participant_name = options.participant_name;
    runtime_opts.registry_uri = options.registry_uri;
    runtime_opts.listen_on_network = false;
    runtime_opts.shutdown_timeout = options.shutdown_timeout;
    // Handle name_in_use retries below so stop_check cancels duplicate-name waiting within <= 50 ms.
    runtime_opts.name_in_use_wait = std::chrono::milliseconds{0};
    runtime_opts.lifecycle_mode = LifecycleMode::Autonomous;
    runtime_opts.virtual_time = std::nullopt;

    try
    {
        const auto wait_limit = std::max(options.name_in_use_wait, std::chrono::milliseconds::zero());
        const auto retry_deadline = std::chrono::steady_clock::now() + wait_limit;
        for (;;)
        {
            if (stop_check && stop_check())
            {
                throw std::runtime_error("CAN monitor stop requested");
            }
            try
            {
                impl_->runtime = std::make_unique<ParticipantRuntime>(ParticipantRuntimeOptions(runtime_opts));
                break;
            }
            catch (const NameInUseError& e)
            {
                if (std::chrono::steady_clock::now() >= retry_deadline)
                {
                    if (wait_limit > std::chrono::milliseconds::zero())
                    {
                        std::string msg = e.what();
                        constexpr std::string_view kZeroWait = " for 0 ms:";
                        if (const auto pos = msg.find(kZeroWait); pos != std::string::npos)
                        {
                            msg.replace(pos, kZeroWait.size(), " for " + std::to_string(wait_limit.count()) + " ms:");
                            throw NameInUseError(msg);
                        }
                    }
                    throw;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
        }
        RunCanRecorder::TapOptions tap_opts{};
        tap_opts.live = true;
        tap_opts.accept_untimed = true;
        impl_->recorder.tap(*impl_->runtime, options.can_networks, std::move(tap_opts));
        // Enable live capture BEFORE runtime->start() so frames arriving immediately upon
        // CommunicationReady / Starting on pre-start or late join are never dropped.
        impl_->recorder.live_begins();
        impl_->connected = true;
        impl_->runtime->start(options.start_timeout, [&stop_check]() -> std::string {
            if (stop_check && stop_check())
            {
                return "CAN monitor stop requested";
            }
            return {};
        });
    }
    catch (...)
    {
        const bool was_connected = impl_->connected;
        impl_->stop("CAN monitor failed to start");
        impl_->connected = was_connected;
        throw;
    }
}

CanMonitorBatch CanMonitorSession::take_live(std::size_t max_frames)
{
    return to_batch(impl_->recorder.take_live(max_frames));
}

CanMonitorBatch CanMonitorSession::take_live_and_end()
{
    return to_batch(impl_->recorder.take_live_and_end());
}

void CanMonitorSession::untap() noexcept
{
    impl_->untap();
}

void CanMonitorSession::stop(std::string_view reason) noexcept
{
    impl_->stop(reason);
}

} // namespace vehicle_sil::runner::detail
