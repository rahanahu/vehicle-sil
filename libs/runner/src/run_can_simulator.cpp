// SPDX-License-Identifier: MIT
#include "run_can_simulator.hpp"

#include <algorithm>
#include <exception>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::runner::detail {

bool validate_in_process_can_simulator(const config::SimulationConfig& config,
                                       std::span<const config::FaultEntry> faults,
                                       std::span<const std::string> can_networks,
                                       bool autonomous_batch_start, std::string& error)
{
    if (!faults.empty())
    {
        error = "in-process detailed CAN simulator cannot be combined with selective CAN fault rules";
        return false;
    }
    if (autonomous_batch_start && !can::silkit_supports_netsim_departure())
    {
        error = "detailed CAN with dynamic participant lifecycle requires patched SIL Kit with NetSim "
                "controller departure support";
        return false;
    }
    const bool collides = std::any_of(config.participants.begin(), config.participants.end(),
                                      [](const config::ParticipantConfig& p) {
                                          return p.enabled && p.name == kFaultSimulatorName;
                                      });
    if (collides)
    {
        error = "participant name '" + std::string(kFaultSimulatorName) +
                "' is reserved when detailed CAN simulation is enabled";
        return false;
    }
    if (can_networks.empty())
    {
        error = "detailed CAN simulation requires at least one CAN network";
        return false;
    }
    error.clear();
    return true;
}

RunCanSimulator::RunCanSimulator(RunCanSimulatorOptions options, Log log) : log_(std::move(log))
{
    if (options.participant_name.empty())
    {
        throw std::invalid_argument("RunCanSimulator: participant_name must not be empty");
    }
    if (options.registry_uri.empty())
    {
        throw std::invalid_argument("RunCanSimulator: registry_uri must not be empty");
    }
    if (options.time_step_ms <= 0)
    {
        throw std::invalid_argument("RunCanSimulator: time_step_ms must be > 0");
    }
    if (options.can_networks.empty())
    {
        throw std::invalid_argument("RunCanSimulator: can_networks must not be empty");
    }
    if (options.default_bitrate == 0 || options.transmit_queue_capacity == 0)
    {
        throw std::invalid_argument("RunCanSimulator: default_bitrate and transmit_queue_capacity must be > 0");
    }
    if (options.autonomous_batch_start)
    {
        if (!can::silkit_supports_netsim_departure())
        {
            throw std::logic_error(
                "RunCanSimulator: dynamic participant lifecycle under detailed CAN requires patched SIL Kit");
        }
        if (options.controller_name.empty())
        {
            throw std::invalid_argument(
                "RunCanSimulator: controller_name must not be empty when autonomous_batch_start is true");
        }
    }

    ParticipantRuntimeOptions runtime_options;
    runtime_options.participant_name = std::move(options.participant_name);
    runtime_options.registry_uri = std::move(options.registry_uri);
    runtime_options.listen_on_network = options.listen_on_network;
    runtime_options.shutdown_timeout = options.shutdown_timeout;
    runtime_options.virtual_time =
        VirtualTimeOptions{std::chrono::milliseconds(options.time_step_ms), std::nullopt, std::nullopt};
    if (options.autonomous_batch_start)
    {
        runtime_options.lifecycle_mode = LifecycleMode::Autonomous;
        runtime_options.wait_for_controller_ready = std::move(options.controller_name);
    }
    else
    {
        runtime_options.lifecycle_mode = LifecycleMode::Coordinated;
    }

    runtime_ = std::make_unique<ParticipantRuntime>(std::move(runtime_options));

    can::CanBusSimulatorOptions sim_options;
    sim_options.default_bitrate = options.default_bitrate;
    sim_options.transmit_queue_capacity = options.transmit_queue_capacity;
    sim_options.allow_dynamic_departure = options.autonomous_batch_start;

    can::CanBusSimulator::Log bridged_log = [this](can::CanBusSimulator::LogLevel level, std::string_view message) {
        Log callback;
        {
            const std::lock_guard lock(log_mutex_);
            callback = log_;
        }
        if (callback)
        {
            try
            {
                callback(level, message);
            }
            catch (...)
            {
            }
        }
    };

    simulator_ = std::make_unique<can::CanBusSimulator>(
        runtime_->participant(), options.can_networks, std::move(sim_options), std::move(bridged_log));

    runtime_->set_step_handler([sim = simulator_.get()](SimTime now, SimDuration step) { sim->step(now, step); });
}

RunCanSimulator::~RunCanSimulator() noexcept
{
    stop();
}

void RunCanSimulator::start_async()
{
    if (stopped_)
    {
        throw std::logic_error("RunCanSimulator: cannot start after stop()");
    }
    if (started_)
    {
        throw std::logic_error("RunCanSimulator: start_async() may only be called once");
    }
    started_ = true;
    start_thread_ = std::thread([this] {
        try
        {
            runtime_->start(kNoStartLimit, [this]() -> std::string {
                return cancel_.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
            });
        }
        catch (const std::exception& e)
        {
            if (!cancel_.load(std::memory_order_acquire))
            {
                const std::lock_guard lock(error_mutex_);
                start_error_ = *e.what() != '\0' ? e.what() : "in-process CAN bus simulator failed to start";
            }
        }
        catch (...)
        {
            if (!cancel_.load(std::memory_order_acquire))
            {
                const std::lock_guard lock(error_mutex_);
                start_error_ = "in-process CAN bus simulator failed to start (unknown exception)";
            }
        }
    });
}

void RunCanSimulator::detach_log() noexcept
{
    const std::lock_guard lock(log_mutex_);
    log_ = {};
}

void RunCanSimulator::stop() noexcept
{
    if (stopped_)
    {
        return;
    }
    stopped_ = true;
    detach_log();
    cancel_.store(true, std::memory_order_release);
    if (runtime_)
    {
        runtime_->wake_waiters();
    }
    if (start_thread_.joinable())
    {
        start_thread_.join();
    }
    if (runtime_)
    {
        runtime_->stop("in-process CAN bus simulator stopped");
        try
        {
            std::string err = runtime_->step_error();
            if (!err.empty())
            {
                const std::lock_guard lock(error_mutex_);
                cached_step_error_ = std::move(err);
            }
        }
        catch (...)
        {
        }
    }
    // Destroy ParticipantRuntime before CanBusSimulator so SIL Kit callbacks cannot fire after
    // CanBusSimulator teardown.
    runtime_.reset();
    simulator_.reset();
}

std::string RunCanSimulator::start_error() const
{
    const std::lock_guard lock(error_mutex_);
    return start_error_;
}

std::string RunCanSimulator::step_error() const
{
    if (runtime_)
    {
        std::string live = runtime_->step_error();
        if (!live.empty())
        {
            return live;
        }
    }
    const std::lock_guard lock(error_mutex_);
    return cached_step_error_;
}

} // namespace vehicle_sil::runner::detail
