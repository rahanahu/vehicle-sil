// SPDX-License-Identifier: MIT
//
// The Network Simulator API is experimental in SIL Kit; this file is the only place that uses
// it. Re-run the simulator tests after updating SIL Kit.
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"

#include "vehicle_sil/can/bus_model.hpp"
#include "vehicle_sil/can_silkit/send_time_tag.hpp"
#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/core/step_inbox.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/experimental/netsim/all.hpp>
#include <silkit/experimental/participant/ParticipantExtensions.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <deque>
#include <limits>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::can {

namespace {

namespace ns = SilKit::Experimental::NetworkSimulation;
namespace sk = SilKit::Services::Can;

struct Request
{
    ns::ControllerDescriptor sender{};
    Frame frame{};
    void* user_context = nullptr;
    std::uint64_t cancel_generation = 0; ///< the sender's, when the request arrived
};

std::string describe(const Frame& frame)
{
    char text[32];
    std::snprintf(text, sizeof(text), "0x%X", static_cast<unsigned>(frame.id));
    return text;
}

/// A mode other than Started, as the warning of a dropped frame says it.
const char* describe(sk::CanControllerState state)
{
    switch (state)
    {
    case sk::CanControllerState::Stopped:
        return "stopped (Stop())";
    case sk::CanControllerState::Sleep:
        return "asleep (Sleep())";
    case sk::CanControllerState::Uninit:
        return "reset (Reset()) and not started again";
    default:
        return "not started";
    }
}

const char* describe_direction(CanFaultDirection dir) noexcept
{
    switch (dir)
    {
    case CanFaultDirection::Tx:
        return "tx";
    case CanFaultDirection::Rx:
        return "rx";
    case CanFaultDirection::Both:
        return "both";
    }
    return "unknown";
}

std::string describe_rule(const CanFaultRule& rule)
{
    std::string target = rule.participant;
    if (!rule.controller.empty())
    {
        target += "/" + rule.controller;
    }
    return "'" + rule.network + ":" + target + ":" + describe_direction(rule.direction) + "' [" +
           std::to_string(to_ns(rule.from)) + " ns, " + std::to_string(to_ns(rule.until)) + " ns)";
}

bool rule_matches_controller(const CanFaultRule& rule, std::string_view participantName,
                             std::string_view controllerName) noexcept
{
    const bool isTap = controllerName.starts_with("vehicle_sil_can_tap_");
    if (isTap && rule.preserve_tap && rule.controller != controllerName)
    {
        return false;
    }
    if (rule.participant != participantName)
    {
        return false;
    }
    if (!rule.controller.empty() && rule.controller != controllerName)
    {
        return false;
    }
    return true;
}

} // namespace

/// The state of one simulated CAN network, shared by SIL Kit's callbacks (any thread) and
/// step() (the step handler's thread).
class CanBusSimulator::Network
{
public:
    Network(std::string name, const CanBusSimulatorOptions& options, Log log)
      : name_(std::move(name)), options_(options), log_(std::move(log)), inbox_(options.inbox_capacity),
        model_(CanBusModelOptions{options.default_bitrate, options.transmit_queue_capacity})
    {
        bitrate_.store(options.default_bitrate, std::memory_order_relaxed);
        for (std::size_t i = 0; i < options_.faults.size(); ++i)
        {
            const auto& rule = options_.faults[i];
            if (rule.network == name_)
            {
                fault_slots_.emplace_back(i, rule);
            }
        }
    }

    [[nodiscard]] const std::string& name() const noexcept { return name_; }

    // --- SIL Kit's threads -----------------------------------------------------------------

    void set_producer(std::unique_ptr<ns::IEventProducer> producer)
    {
        const std::lock_guard lock(mutex_);
        producer_ = std::move(producer);
    }

    void add_controller(ns::ControllerDescriptor descriptor, const ns::ControllerMetadata& meta, bool metadataFound)
    {
        const std::lock_guard lock(mutex_);
        Controller c{
            std::nullopt,
            std::nullopt,
            std::nullopt,
            0,
            false,
            false,
            false,
            meta.participantName,
            meta.controllerName,
            meta.networkName,
            metadataFound,
            !step_started_.load(std::memory_order_acquire),
        };
        const auto [it, inserted] = controllers_.try_emplace(descriptor, std::move(c));
        if (!inserted)
        {
            return;
        }
        const Controller& stored = it->second;
        discovered_.push_back(CanSimulatedControllerInfo{
            descriptor, stored.participant_name, stored.controller_name, stored.network_name,
            stored.metadata_resolved, stored.discovered_before_step0});
        for (auto& slot : fault_slots_)
        {
            if (rule_matches_controller(slot.rule, stored.participant_name, stored.controller_name))
            {
                ++slot.matched_controllers;
            }
        }
        if (!metadataFound && !fault_slots_.empty())
        {
            warnings_.push_back("network '" + name_ + "': controller " + std::to_string(descriptor) +
                                " metadata could not be resolved; participant/controller fault rules cannot match it");
        }
        infos_.push_back("network '" + name_ + "': discovered controller " + std::to_string(descriptor) +
                         " resolved=" + (metadataFound ? "true" : "false") +
                         " participant='" + stored.participant_name + "' controller='" + stored.controller_name +
                         "' network='" + stored.network_name + "' before_step0=" +
                         (stored.discovered_before_step0 ? "true" : "false"));
    }

    void remove_controller(ns::ControllerDescriptor descriptor)
    {
        const std::lock_guard lock(mutex_);
        const auto it = controllers_.find(descriptor);
        if (it != controllers_.end())
        {
            it->second.removed = true;
        }
    }

    void set_mode(ns::ControllerDescriptor descriptor, sk::CanControllerState state, bool cancelTransmitRequests)
    {
        const std::lock_guard lock(mutex_);
        const auto it = controllers_.find(descriptor);
        if (it != controllers_.end())
        {
            it->second.pending_state = state;
            // In force for the requests that arrive from now on: SIL Kit delivers a controller's
            // mode changes and requests in the order of its calls.
            it->second.state = state;
            if (cancelTransmitRequests)
            {
                ++it->second.cancel_generation;
                it->second.cancel_pending = true;
            }
        }
    }

    void set_baudrate(std::uint32_t rate)
    {
        if (rate == 0)
        {
            return;
        }
        const std::lock_guard lock(mutex_);
        if (!configured_bitrate_)
        {
            configured_bitrate_ = rate;
            pending_bitrate_ = rate;
        }
        else if (*configured_bitrate_ != rate)
        {
            bitrate_conflicts_.fetch_add(1, std::memory_order_relaxed);
            warnings_.push_back("network '" + name_ + "': a controller set " + std::to_string(rate) +
                                " bit/s, but the network runs at " + std::to_string(*configured_bitrate_) +
                                " bit/s (the first rate set); ignored");
        }
    }

    void on_request(ns::ControllerDescriptor sender, const ns::Can::CanFrameRequest& request)
    {
        requests_.fetch_add(1, std::memory_order_relaxed);
        const auto frame = from_silkit_frame(request.frame);
        if (!frame)
        {
            rejected_.fetch_add(1, std::memory_order_relaxed);
            const std::lock_guard lock(mutex_);
            if (!warned_rejected_)
            {
                warned_rejected_ = true;
                warnings_.push_back("network '" + name_ +
                                    "': dropped a request that is not a classic CAN data frame (CAN FD, remote, "
                                    "or malformed); only classic CAN data frames are simulated");
            }
            return;
        }
        std::uint64_t cancelGeneration = 0;
        {
            const std::lock_guard lock(mutex_);
            const auto it = controllers_.find(sender);
            if (it != controllers_.end())
            {
                // Only a mode the simulator was told: a controller it heard nothing of may have
                // started before it found the simulator (SIL Kit does not send that again).
                if (it->second.state && *it->second.state != sk::CanControllerState::Started)
                {
                    rejected_.fetch_add(1, std::memory_order_relaxed);
                    // Once per controller, also after a Start() and another Stop(): a tool that
                    // changes its mode again and again must not fill the log.
                    if (!it->second.warned_not_started)
                    {
                        it->second.warned_not_started = true;
                        const std::string number = std::to_string(sender);
                        warnings_.push_back("network '" + name_ + "': dropped frame " + describe(*frame) + " of controller " +
                                            number + ", which is " + describe(*it->second.state) +
                                            "; the frame gets no acknowledgement. Call Start() on that controller before "
                                            "it sends. Controller " + number +
                                            " is the number SIL Kit gave it: the simulator numbers the controllers it "
                                            "finds from 1, over all networks. This is said once per controller; the "
                                            "later frames are only counted (rejected)");
                    }
                    return;
                }
                cancelGeneration = it->second.cancel_generation;
            }
        }
        const SimTime last = SimTime{} + std::chrono::nanoseconds(last_step_ns_.load(std::memory_order_acquire));
        SimTime sent = last;
        const auto tagged = decode_send_time(request.userContext, last);
        // At least one step ahead: a sender may be a step ahead of the simulator's last step.
        const SimDuration limit = std::max(options_.future_limit, SimDuration{step_ns_.load(std::memory_order_relaxed)});
        // For 0xA6's 40-bit modular unwrap, enforce a symmetric [last - limit, last + limit] window
        // so a forged/wrapped residue > limit ahead cannot unwrap backward into [last - 2^39, last)
        // once last >= 2^39 ns (~550 s).
        const bool withinWindow =
            tagged && *tagged >= SimTime{} &&
            (*tagged >= last ? (*tagged - last <= limit) : (last - *tagged <= limit));
        if (withinWindow)
        {
            sent = *tagged;
        }
        else
        {
            untagged_.fetch_add(1, std::memory_order_relaxed);
            const std::lock_guard lock(mutex_);
            if (!warned_untagged_)
            {
                warned_untagged_ = true;
                warnings_.push_back("network '" + name_ + "': a request without a vehicle-sil send time (frame " +
                                    describe(*frame) +
                                    "); it is placed at the simulator's last step, which is not deterministic");
            }
        }
        if (!inbox_.push(sent, Request{sender, *frame, request.userContext, cancelGeneration}))
        {
            const std::lock_guard lock(mutex_);
            warnings_.push_back("network '" + name_ + "': the request inbox is full (" +
                                std::to_string(inbox_.capacity()) + "); frame " + describe(*frame) + " dropped");
        }
    }

    // --- the step handler's thread ---------------------------------------------------------

    void step(SimTime now, SimDuration step)
    {
        step_started_.store(true, std::memory_order_release);
        last_step_ns_.store(to_ns(now), std::memory_order_release);
        std::vector<std::string> warnings;
        std::vector<std::string> infos;
        std::vector<std::pair<ns::ControllerDescriptor, sk::CanControllerState>> states;
        std::vector<std::pair<ns::ControllerDescriptor, std::size_t>> cancelled; // controller, model index
        std::optional<std::uint32_t> bitrate;
        bool hasProducer = false;
        const auto stepNs = (step - SimDuration::zero()).count();
        const SimTime stepEnd = now + step;
        step_ns_.store(stepNs, std::memory_order_relaxed);
        {
            const std::lock_guard lock(mutex_);
            warnings.swap(warnings_);
            infos.swap(infos_);
            if (!fault_slots_.empty() && (!last_checked_step_ || *last_checked_step_ != step))
            {
                last_checked_step_ = step;
                for (const auto& slot : fault_slots_)
                {
                    const auto& rule = slot.rule;
                    const auto fromNs = to_ns(rule.from);
                    const auto untilNs = to_ns(rule.until);
                    if (untilNs - fromNs < stepNs || fromNs % stepNs != 0 || untilNs % stepNs != 0)
                    {
                        warnings.push_back("network '" + name_ + "': fault rule " + describe_rule(rule) +
                                           " is not aligned to simulator step " + std::to_string(stepNs) +
                                           " ns (requires from/until multiples of step_sim and until - from >= step_sim)");
                    }
                }
            }
            for (auto& slot : fault_slots_)
            {
                const SimTime endBound = effective_until(slot);
                if (slot.matched_controllers > 0 && stepEnd > slot.rule.from && now < endBound)
                {
                    record_rule_effective_start(slot, std::max(now, slot.rule.from));
                }
                if (!slot.warned_unmatched && slot.matched_controllers == 0 && now >= endBound)
                {
                    slot.warned_unmatched = true;
                    warnings.push_back("network '" + name_ + "': fault rule " + describe_rule(slot.rule) +
                                       " matched 0 controllers");
                }
            }
            bitrate = std::exchange(pending_bitrate_, std::nullopt);
            present_.clear();
            for (auto it = controllers_.begin(); it != controllers_.end();)
            {
                Controller& c = it->second;
                if (c.removed)
                {
                    if (c.model_index)
                    {
                        if (inflight_cut_ && inflight_cut_->sender_index == *c.model_index)
                        {
                            rejected_.fetch_add(1, std::memory_order_relaxed);
                            model_.truncate_bus_free(now);
                            inflight_cut_.reset();
                        }
                        senders_[*c.model_index].removed = true;
                        // A disconnected controller transmits nothing more.
                        rejected_.fetch_add(model_.clear(*c.model_index), std::memory_order_relaxed);
                    }
                    it = controllers_.erase(it);
                    continue;
                }
                if (c.pending_state)
                {
                    states.emplace_back(it->first, *c.pending_state);
                    c.pending_state.reset();
                }
                if (std::exchange(c.cancel_pending, false) && c.model_index)
                {
                    cancelled.emplace_back(it->first, *c.model_index);
                }
                present_.push_back(PresentController{it->first, c.participant_name, c.controller_name});
                ++it;
            }
            controller_count_.store(present_.size(), std::memory_order_relaxed);
            // SIL Kit hands the event producer over when the first controller of the network
            // appears. Until then there is nothing to receive and no request to handle.
            hasProducer = producer_ != nullptr;
        }
        for (const auto& info : infos)
        {
            if (log_)
            {
                log_(LogLevel::Info, info);
            }
        }
        for (const auto& warning : warnings)
        {
            if (log_)
            {
                log_(LogLevel::Warning, warning);
            }
        }
        if (bitrate)
        {
            model_.set_bitrate(*bitrate);
            bitrate_.store(*bitrate, std::memory_order_relaxed);
            if (log_)
            {
                log_(LogLevel::Info, "network '" + name_ + "': " + std::to_string(*bitrate) + " bit/s (set by a controller)");
            }
        }
        if (!announced_bitrate_ && hasProducer)
        {
            announced_bitrate_ = true;
            if (!bitrate && log_)
            {
                log_(LogLevel::Info, "network '" + name_ + "': " + std::to_string(model_.bitrate()) +
                     " bit/s (the default; no controller has set one yet)");
            }
        }
        if (!hasProducer)
        {
            record_last_step_end(stepEnd);
            return;
        }
        auto& producer = static_cast<ns::Can::ICanEventProducer&>(*producer_);
        for (const auto& [descriptor, state] : states)
        {
            const std::array<ns::ControllerDescriptor, 1> to{descriptor};
            producer.Produce(sk::CanStateChangeEvent{now - SimTime{}, state}, SilKit::Util::MakeSpan(to));
        }

        // A refusal: the acknowledgement that tells the sender what became of its request.
        const auto refuse = [&](ns::ControllerDescriptor sender, std::uint32_t id, void* userContext,
                                sk::CanTransmitStatus status, SimTime at) {
            sk::CanFrameTransmitEvent ack{};
            ack.canId = id;
            ack.timestamp = at - SimTime{};
            ack.status = status;
            ack.userContext = userContext;
            const std::array<ns::ControllerDescriptor, 1> to{sender};
            producer.Produce(ack, SilKit::Util::MakeSpan(to));
        };

        // Sever a straddling transmission once simulation time reaches its cutoff `cut_at`,
        // truncating `model_.bus_free()` to `cut_at` so healthy controllers can use the freed bus.
        // Running this at `now` BEFORE `cancelled` (Reset()) ensures a straddling frame whose
        // `cut_at <= now` is canceled ahead of queued frames cleared by a simultaneous Reset().
        const auto resolve_inflight_cut = [&](SimTime segStart) {
            if (inflight_cut_ && inflight_cut_->cut_at <= segStart)
            {
                const SimTime cancelAt = std::max(inflight_cut_->cut_at, last_tx_end_[inflight_cut_->sender_index]);
                fault_tx_canceled_.fetch_add(1, std::memory_order_relaxed);
                record_tx_cancel_for_sender(inflight_cut_->sender_index, inflight_cut_->cut_at, 1);
                refuse(inflight_cut_->sender, inflight_cut_->frame.id, inflight_cut_->user_context,
                       sk::CanTransmitStatus::Canceled, cancelAt);
                model_.truncate_bus_free(inflight_cut_->cut_at);
                inflight_cut_.reset();
            }
        };
        resolve_inflight_cut(now);

        // Cancelled transmit requests (Reset()): the frames that wait for the bus go, before this
        // step decides its transmissions. Any straddling frame still in flight before its future
        // fault cutoff (`now < cut_at`) is also canceled first at `now`, preserving per-sender FIFO ack order.
        for (const auto& [descriptor, index] : cancelled)
        {
            if (inflight_cut_ && inflight_cut_->sender_index == index)
            {
                refuse(descriptor, inflight_cut_->frame.id, inflight_cut_->user_context,
                       sk::CanTransmitStatus::Canceled, now);
                rejected_.fetch_add(1, std::memory_order_relaxed);
                model_.truncate_bus_free(now);
                inflight_cut_.reset();
            }
            const auto removed = model_.clear(index, [&, sender = descriptor](const CanBusModel::Removed& r) {
                refuse(sender, r.frame.id, reinterpret_cast<void*>(r.context), sk::CanTransmitStatus::Canceled, now);
            });
            rejected_.fetch_add(removed, std::memory_order_relaxed);
        }

        // Clear any queued frames in `model_` for controllers whose TX cut is active at `segStart`
        // (boolean union across all rules; idempotent when queue is already empty). Running this
        // at `now` BEFORE draining `inbox_` ensures queued frames are canceled before newer
        // requests drained at `now`.
        const auto cancel_active_tx = [&](SimTime segStart) {
            if (fault_slots_.empty())
            {
                return;
            }
            for (std::size_t idx = 0; idx < senders_.size(); ++idx)
            {
                if (is_cut_sender(idx, CanFaultDirection::Tx, segStart))
                {
                    const ns::ControllerDescriptor sender = senders_[idx].descriptor;
                    const SimTime cancelAt = std::max(segStart, last_tx_end_[idx]);
                    const auto removed = model_.clear(idx, [&](const CanBusModel::Removed& r) {
                        refuse(sender, r.frame.id, reinterpret_cast<void*>(r.context),
                               sk::CanTransmitStatus::Canceled, cancelAt);
                    });
                    if (removed > 0)
                    {
                        fault_tx_canceled_.fetch_add(removed, std::memory_order_relaxed);
                        record_tx_cancel_for_sender(idx, segStart, removed);
                    }
                }
            }
        };
        cancel_active_tx(now);

        inbox_.drain_before(now, [&](SimTime sent, Request& request) {
            const auto accepted = accept(request.sender, request.cancel_generation);
            if (!accepted.index)
            {
                rejected_.fetch_add(1, std::memory_order_relaxed);
                if (accepted.cancelled)
                {
                    // Sent before the controller cancelled its requests, taken only now.
                    refuse(request.sender, request.frame.id, request.user_context, sk::CanTransmitStatus::Canceled, now);
                }
                return;
            }
            if (is_cut_sender(*accepted.index, CanFaultDirection::Tx, now))
            {
                const SimTime cancelAt = std::max(now, last_tx_end_[*accepted.index]);
                fault_tx_canceled_.fetch_add(1, std::memory_order_relaxed);
                record_tx_cancel_for_sender(*accepted.index, now, 1);
                refuse(request.sender, request.frame.id, request.user_context, sk::CanTransmitStatus::Canceled, cancelAt);
                return;
            }
            if (!model_.submit(*accepted.index, request.frame, sent, reinterpret_cast<std::uint64_t>(request.user_context)))
            {
                queue_full_.fetch_add(1, std::memory_order_relaxed);
                refuse(request.sender, request.frame.id, request.user_context, sk::CanTransmitStatus::TransmitQueueFull, now);
            }
        });

        edges_.clear();
        edges_.push_back(now);
        for (const auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            if (rule.direction == CanFaultDirection::Rx)
            {
                continue;
            }
            const SimTime endBound = effective_until(slot);
            if (rule.from > now && rule.from < stepEnd)
            {
                edges_.push_back(rule.from);
            }
            if (endBound > now && endBound < stepEnd)
            {
                edges_.push_back(endBound);
            }
        }
        edges_.push_back(stepEnd);
        std::sort(edges_.begin(), edges_.end());
        edges_.erase(std::unique(edges_.begin(), edges_.end()), edges_.end());

        for (std::size_t seg = 0; seg + 1 < edges_.size(); ++seg)
        {
            const SimTime segStart = edges_[seg];
            const SimTime segEnd = edges_[seg + 1];
            if (seg > 0)
            {
                resolve_inflight_cut(segStart);
                cancel_active_tx(segStart);
            }
            model_.run(segStart, segEnd, [&](const CanBusModel::Transmission& tx) {
                const ns::ControllerDescriptor sender = senders_[tx.sender].descriptor;
                void* const userContext = reinterpret_cast<void*>(tx.context);
                if (const auto cutAt = first_tx_cut(tx.sender, tx.start, tx.end))
                {
                    // Physical wire cut: a frame straddling a TX/Both cutoff boundary
                    // (tx.start < T1 <= tx.end) keeps the wire busy only until T1, where it is
                    // destroyed before completion and acknowledged as Canceled.
                    inflight_cut_ = InflightCut{tx.sender, sender, tx.frame, userContext, *cutAt};
                    return;
                }
                last_tx_end_[tx.sender] = tx.end;
                transmissions_.fetch_add(1, std::memory_order_relaxed);
                sk::CanFrame frame{};
                static_cast<void>(to_silkit_frame(tx.frame, frame)); // valid: checked on arrival
                sk::CanFrameEvent event{};
                event.timestamp = tx.end - SimTime{};
                event.frame = frame;
                event.direction = SilKit::Services::TransmitDirection::RX;
                event.userContext = nullptr;
                others_.clear();
                bool senderPresent = false;
                for (const auto& pc : present_)
                {
                    if (pc.descriptor == sender)
                    {
                        senderPresent = true;
                    }
                    else if (suppress_rx_cut_meta(pc.participant_name, pc.controller_name, tx.start, tx.end))
                    {
                        fault_rx_suppressed_.fetch_add(1, std::memory_order_relaxed);
                    }
                    else
                    {
                        others_.push_back(pc.descriptor);
                    }
                }
                if (!others_.empty())
                {
                    producer.Produce(event, SilKit::Util::Span<const ns::ControllerDescriptor>(others_.data(), others_.size()));
                }
                if (senderPresent)
                {
                    const std::array<ns::ControllerDescriptor, 1> to{sender};
                    event.direction = SilKit::Services::TransmitDirection::TX;
                    event.userContext = userContext;
                    producer.Produce(event, SilKit::Util::MakeSpan(to));
                    sk::CanFrameTransmitEvent ack{};
                    ack.canId = tx.frame.id;
                    ack.timestamp = tx.end - SimTime{};
                    ack.status = sk::CanTransmitStatus::Transmitted;
                    ack.userContext = userContext;
                    producer.Produce(ack, SilKit::Util::MakeSpan(to));
                }
            });
        }
        record_last_step_end(stepEnd);
    }

    std::size_t report_unmatched_faults()
    {
        std::size_t unmatchedCount = 0;
        std::vector<std::string> warnings;
        {
            const std::lock_guard lock(mutex_);
            for (auto& slot : fault_slots_)
            {
                if (slot.matched_controllers == 0)
                {
                    ++unmatchedCount;
                    if (!slot.warned_unmatched)
                    {
                        slot.warned_unmatched = true;
                        warnings.push_back("network '" + name_ + "': fault rule " + describe_rule(slot.rule) +
                                           " matched 0 controllers");
                    }
                }
            }
        }
        for (const auto& warning : warnings)
        {
            if (log_)
            {
                log_(LogLevel::Warning, warning);
            }
        }
        return unmatchedCount;
    }

    [[nodiscard]] CanBusSimulatorStatistics statistics() const
    {
        CanBusSimulatorStatistics s;
        s.bitrate = bitrate_.load(std::memory_order_relaxed);
        s.controllers = controller_count_.load(std::memory_order_relaxed);
        s.requests = requests_.load(std::memory_order_relaxed);
        s.transmissions = transmissions_.load(std::memory_order_relaxed);
        s.untagged_requests = untagged_.load(std::memory_order_relaxed);
        s.rejected_requests = rejected_.load(std::memory_order_relaxed);
        s.transmit_queue_full = queue_full_.load(std::memory_order_relaxed);
        s.inbox_overflows = inbox_.overflows();
        s.bitrate_conflicts = bitrate_conflicts_.load(std::memory_order_relaxed);
        s.fault_tx_canceled = fault_tx_canceled_.load(std::memory_order_relaxed);
        s.fault_rx_suppressed = fault_rx_suppressed_.load(std::memory_order_relaxed);
        return s;
    }

    [[nodiscard]] std::vector<CanSimulatedControllerInfo> controllers() const
    {
        const std::lock_guard lock(mutex_);
        return discovered_;
    }

    void append_fault_reports(bool aborted, std::vector<CanFaultRuleReport>& out) const
    {
        if (fault_slots_.empty())
        {
            return;
        }
        std::vector<std::size_t> matched;
        matched.reserve(fault_slots_.size());
        {
            const std::lock_guard lock(mutex_);
            for (const auto& slot : fault_slots_)
            {
                matched.push_back(slot.matched_controllers);
            }
        }
        const std::int64_t lastStepEndNs = last_step_end_ns_.load(std::memory_order_acquire);
        const std::optional<SimTime> lastStepEnd =
            lastStepEndNs != kUnsetNs ? std::optional<SimTime>(SimTime{} + std::chrono::nanoseconds(lastStepEndNs))
                                      : std::nullopt;

        std::size_t idx = 0;
        for (const auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            CanFaultRuleReport report;
            report.index = slot.id;
            report.rule = rule;
            report.tx_canceled = slot.tx_canceled.load(std::memory_order_relaxed);
            report.rx_suppressed = slot.rx_suppressed.load(std::memory_order_relaxed);
            report.matched_controllers = static_cast<std::uint64_t>(matched[idx]);

            const std::int64_t clearedNs = slot.cleared_at_ns.load(std::memory_order_acquire);
            const std::optional<SimTime> clearedAt =
                clearedNs != kUnsetNs ? std::optional<SimTime>(SimTime{} + std::chrono::nanoseconds(clearedNs))
                                      : std::nullopt;
            const SimTime endBound = clearedAt ? std::min(*clearedAt, rule.until) : rule.until;

            const std::int64_t effStartNs = slot.effective_start_ns.load(std::memory_order_acquire);
            if (effStartNs != kUnsetNs)
            {
                const SimTime effStart = SimTime{} + std::chrono::nanoseconds(effStartNs);
                report.effective_start = effStart;
                if (clearedAt)
                {
                    report.effective_end = std::max(endBound, effStart);
                }
                else if (lastStepEnd)
                {
                    report.effective_end = std::min(std::max(*lastStepEnd, effStart), rule.until);
                }
                else
                {
                    report.effective_end = effStart;
                }
            }

            const bool reachedUntil = lastStepEnd && *lastStepEnd >= rule.until;
            if (clearedAt && *clearedAt < rule.until)
            {
                report.end_reason = CanFaultEndReason::Cleared;
            }
            else if (reachedUntil)
            {
                report.end_reason = CanFaultEndReason::ScheduledEnd;
            }
            else if (aborted)
            {
                report.end_reason = CanFaultEndReason::Aborted;
            }
            else
            {
                report.end_reason = CanFaultEndReason::RunEnded;
            }

            out[report.index] = std::move(report);
            ++idx;
        }
    }

private:
    static constexpr std::int64_t kUnsetNs = std::numeric_limits<std::int64_t>::min();

    struct FaultSlot
    {
        std::size_t id = 0; ///< Stable 0-based rule ID/index from CanBusSimulatorOptions::faults.
        CanFaultRule rule;
        std::size_t matched_controllers = 0; ///< Guarded by mutex_.
        bool warned_unmatched = false;       ///< Guarded by mutex_.
        std::atomic<std::uint64_t> tx_canceled{0};
        std::atomic<std::uint64_t> rx_suppressed{0};
        std::atomic<std::int64_t> effective_start_ns{kUnsetNs};
        std::atomic<std::int64_t> cleared_at_ns{kUnsetNs}; ///< Reserved for future dynamic clear.

        FaultSlot(std::size_t ruleId, CanFaultRule ruleValue) : id(ruleId), rule(std::move(ruleValue)) {}
    };

    [[nodiscard]] static SimTime effective_until(const FaultSlot& slot) noexcept
    {
        const std::int64_t clearedNs = slot.cleared_at_ns.load(std::memory_order_acquire);
        if (clearedNs != kUnsetNs)
        {
            return std::min(slot.rule.until, SimTime{} + std::chrono::nanoseconds(clearedNs));
        }
        return slot.rule.until;
    }
    struct Controller
    {
        std::optional<std::size_t> model_index;
        std::optional<sk::CanControllerState> pending_state; ///< to acknowledge at the next step
        std::optional<sk::CanControllerState> state;         ///< the last mode the controller told; none: not heard
        std::uint64_t cancel_generation = 0;                 ///< counts the controller's cancellations of its requests
        bool cancel_pending = false;                         ///< a cancellation the next step applies to the model
        bool warned_not_started = false;                     ///< said once that its frames are dropped
        bool removed = false;
        const std::string participant_name;
        const std::string controller_name;
        const std::string network_name;
        const bool metadata_resolved = false;
        const bool discovered_before_step0 = false;
    };

    struct PresentController
    {
        ns::ControllerDescriptor descriptor{};
        std::string_view participant_name;
        std::string_view controller_name;
    };

    struct SenderInfo
    {
        ns::ControllerDescriptor descriptor{};
        std::string participant_name;
        std::string controller_name;
        bool removed = false;
    };

    struct InflightCut
    {
        std::size_t sender_index = 0;
        ns::ControllerDescriptor sender{};
        Frame frame{};
        void* user_context = nullptr;
        SimTime cut_at{};
    };

    [[nodiscard]] bool is_cut_meta(std::string_view participantName, std::string_view controllerName,
                                   CanFaultDirection dir, SimTime evalTime) const noexcept
    {
        for (const auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            if (rule.direction != CanFaultDirection::Both && rule.direction != dir)
            {
                continue;
            }
            if (!(rule.from <= evalTime && evalTime < effective_until(slot)))
            {
                continue;
            }
            if (rule_matches_controller(rule, participantName, controllerName))
            {
                return true;
            }
        }
        return false;
    }

    static void record_rule_effective_start(FaultSlot& slot, SimTime t) noexcept
    {
        if (slot.effective_start_ns.load(std::memory_order_relaxed) == kUnsetNs)
        {
            slot.effective_start_ns.store(to_ns(t), std::memory_order_release);
        }
    }

    void record_last_step_end(SimTime stepEnd) noexcept
    {
        const std::int64_t ns = to_ns(stepEnd);
        const std::int64_t prev = last_step_end_ns_.load(std::memory_order_relaxed);
        if (prev == kUnsetNs || ns > prev)
        {
            last_step_end_ns_.store(ns, std::memory_order_release);
        }
    }

    void record_tx_cancel_for_sender(std::size_t senderIndex, SimTime evalTime, std::uint64_t count) noexcept
    {
        if (count == 0 || fault_slots_.empty())
        {
            return;
        }
        const SenderInfo& s = senders_[senderIndex];
        for (auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            if (rule.direction == CanFaultDirection::Rx)
            {
                continue;
            }
            if (!(rule.from <= evalTime && evalTime < effective_until(slot)))
            {
                continue;
            }
            if (rule_matches_controller(rule, s.participant_name, s.controller_name))
            {
                slot.tx_canceled.fetch_add(count, std::memory_order_relaxed);
                record_rule_effective_start(slot, evalTime);
            }
        }
    }

    [[nodiscard]] bool suppress_rx_cut_meta(std::string_view participantName, std::string_view controllerName,
                                            SimTime txStart, SimTime txEnd) noexcept
    {
        bool suppressed = false;
        for (auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            if (rule.direction == CanFaultDirection::Tx)
            {
                continue;
            }
            if (!rule_matches_controller(rule, participantName, controllerName))
            {
                continue;
            }
            if (txStart < effective_until(slot) && rule.from <= txEnd)
            {
                suppressed = true;
                slot.rx_suppressed.fetch_add(1, std::memory_order_relaxed);
                record_rule_effective_start(slot, std::max(txStart, rule.from));
            }
        }
        return suppressed;
    }

    [[nodiscard]] bool is_cut_sender(std::size_t senderIndex, CanFaultDirection dir, SimTime evalTime) const noexcept
    {
        if (fault_slots_.empty())
        {
            return false;
        }
        const SenderInfo& s = senders_[senderIndex];
        if (s.removed)
        {
            return false;
        }
        return is_cut_meta(s.participant_name, s.controller_name, dir, evalTime);
    }

    [[nodiscard]] std::optional<SimTime> first_tx_cut(std::size_t senderIndex,
                                                      SimTime txStart, SimTime txEnd) const noexcept
    {
        if (fault_slots_.empty())
        {
            return std::nullopt;
        }
        const SenderInfo& s = senders_[senderIndex];
        if (s.removed)
        {
            return std::nullopt;
        }
        std::optional<SimTime> earliest;
        for (const auto& slot : fault_slots_)
        {
            const auto& rule = slot.rule;
            if (rule.direction == CanFaultDirection::Rx)
            {
                continue;
            }
            if (!rule_matches_controller(rule, s.participant_name, s.controller_name))
            {
                continue;
            }
            if (txStart < effective_until(slot) && rule.from <= txEnd)
            {
                const SimTime hit = std::max(txStart, rule.from);
                if (!earliest || hit < *earliest)
                {
                    earliest = hit;
                }
            }
        }
        return earliest;
    }

    struct Accepted
    {
        std::optional<std::size_t> index; ///< the bus model's sender index; none: the request is dropped
        bool cancelled = false;           ///< dropped because the controller cancelled its requests after it
    };

    /// Whether a request that arrived at the sender's `cancelGeneration` goes to the bus model,
    /// with the model's sender index of the controller (added on its first request). Not for a
    /// controller that is gone.
    Accepted accept(ns::ControllerDescriptor descriptor, std::uint64_t cancelGeneration)
    {
        const std::lock_guard lock(mutex_);
        const auto it = controllers_.find(descriptor);
        if (it == controllers_.end() || it->second.removed)
        {
            return {};
        }
        if (it->second.cancel_generation != cancelGeneration)
        {
            return {std::nullopt, true};
        }
        if (!it->second.model_index)
        {
            it->second.model_index = model_.add_sender();
            senders_.push_back(SenderInfo{descriptor, it->second.participant_name, it->second.controller_name, false});
            last_tx_end_.push_back(SimTime{});
        }
        return {it->second.model_index, false};
    }

    const std::string name_;
    const CanBusSimulatorOptions options_;
    std::deque<FaultSlot> fault_slots_; ///< Per-rule slots (stable addresses for future dynamic add/clear).
    const Log log_;

    mutable std::mutex mutex_; // guards the members up to last_checked_step_ and FaultSlot::{matched_controllers,warned_unmatched}
    std::map<ns::ControllerDescriptor, Controller> controllers_;
    std::unique_ptr<ns::IEventProducer> producer_;
    std::optional<std::uint32_t> configured_bitrate_;
    std::optional<std::uint32_t> pending_bitrate_;
    bool warned_untagged_ = false;
    bool warned_rejected_ = false;
    std::vector<std::string> warnings_;
    std::vector<std::string> infos_;
    std::vector<CanSimulatedControllerInfo> discovered_;
    std::optional<SimDuration> last_checked_step_;

    StepInbox<Request> inbox_; // thread safe

    // The step handler's thread only.
    CanBusModel model_;
    std::vector<SenderInfo> senders_;               ///< model index -> controller & cached metadata
    std::vector<SimTime> last_tx_end_;              ///< model index -> latest completed tx.end
    std::optional<InflightCut> inflight_cut_;       ///< straddling frame waiting to be severed at cut_at
    std::vector<PresentController> present_;        ///< connected controllers of this step
    std::vector<ns::ControllerDescriptor> others_;  ///< receivers of one transmission
    std::vector<SimTime> edges_;                    ///< split boundaries of one step

    bool announced_bitrate_ = false; // the step handler's thread
    std::atomic<bool> step_started_{false};
    std::atomic<std::int64_t> last_step_ns_{0};
    std::atomic<std::int64_t> last_step_end_ns_{kUnsetNs};
    std::atomic<std::int64_t> step_ns_{0};
    std::atomic<std::uint32_t> bitrate_{0};
    std::atomic<std::size_t> controller_count_{0};
    std::atomic<std::uint64_t> requests_{0};
    std::atomic<std::uint64_t> transmissions_{0};
    std::atomic<std::uint64_t> untagged_{0};
    std::atomic<std::uint64_t> rejected_{0};
    std::atomic<std::uint64_t> queue_full_{0};
    std::atomic<std::uint64_t> bitrate_conflicts_{0};
    std::atomic<std::uint64_t> fault_tx_canceled_{0};
    std::atomic<std::uint64_t> fault_rx_suppressed_{0};
};

namespace {

class SimulatedController final : public ns::Can::ISimulatedCanController
{
public:
    SimulatedController(std::shared_ptr<CanBusSimulator::Network> network, ns::ControllerDescriptor descriptor)
      : network_(std::move(network)), descriptor_(descriptor)
    {
    }

    void OnSetBaudrate(const ns::Can::CanConfigureBaudrate& baudrate) override { network_->set_baudrate(baudrate.baudRate); }
    void OnFrameRequest(const ns::Can::CanFrameRequest& request) override { network_->on_request(descriptor_, request); }
    void OnSetControllerMode(const ns::Can::CanControllerMode& mode) override
    {
        // The other flag asks to reset the error handling: error states are not modelled.
        const bool cancel =
            (mode.canControllerModeFlags & SilKit_Experimental_NetSim_CanControllerModeFlags_CancelTransmitRequests) != 0;
        network_->set_mode(descriptor_, mode.state, cancel);
    }

private:
    std::shared_ptr<CanBusSimulator::Network> network_;
    ns::ControllerDescriptor descriptor_;
};

/// The object SIL Kit owns for one network; it forwards to the shared state.
class SimulatedNetwork final : public ns::ISimulatedNetwork
{
public:
    SimulatedNetwork(std::shared_ptr<CanBusSimulator::Network> network, ns::INetworkSimulator* simulator)
      : network_(std::move(network)), simulator_(simulator)
    {
    }

    auto ProvideSimulatedController(ns::ControllerDescriptor descriptor) -> ns::ISimulatedController* override
    {
        ns::ControllerMetadata meta{};
        const bool found = simulator_ != nullptr && simulator_->GetControllerMetadata(descriptor, meta);
        network_->add_controller(descriptor, meta, found);
        const std::lock_guard lock(mutex_);
        auto& slot = controllers_[descriptor];
        slot = std::make_unique<SimulatedController>(network_, descriptor);
        return slot.get();
    }

    void SimulatedControllerRemoved(ns::ControllerDescriptor descriptor) override { network_->remove_controller(descriptor); }

    void SetEventProducer(std::unique_ptr<ns::IEventProducer> producer) override { network_->set_producer(std::move(producer)); }

private:
    std::shared_ptr<CanBusSimulator::Network> network_;
    ns::INetworkSimulator* simulator_ = nullptr;
    std::mutex mutex_;
    // Kept until SIL Kit destroys the network: SIL Kit may still hold the pointers.
    std::map<ns::ControllerDescriptor, std::unique_ptr<SimulatedController>> controllers_;
};

} // namespace

bool silkit_supports_netsim_departure() noexcept
{
#if defined(VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX) && VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX
    return true;
#else
    return false;
#endif
}

void CanBusSimulator::validate_fault_rules(const std::vector<std::string>& networks,
                                           const std::vector<CanFaultRule>& faults)
{
    std::set<std::string> names(networks.begin(), networks.end());
    for (const auto& rule : faults)
    {
        if (rule.network.empty())
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: fault rule network must not be empty");
        }
        if (rule.participant.empty())
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: fault rule participant must not be empty");
        }
        if (names.find(rule.network) == names.end())
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: fault rule references unknown network '" +
                                        rule.network + "'");
        }
        if (rule.direction != CanFaultDirection::Tx && rule.direction != CanFaultDirection::Rx &&
            rule.direction != CanFaultDirection::Both)
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: invalid fault rule direction");
        }
        if (rule.from < SimTime{} || rule.until <= rule.from)
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: fault rule requires 0 <= from < until");
        }
    }
}

CanBusSimulator::CanBusSimulator(SilKit::IParticipant& participant, const std::vector<std::string>& networks,
                                 CanBusSimulatorOptions options, Log log)
{
    if (options.default_bitrate == 0 || options.transmit_queue_capacity == 0 || options.inbox_capacity == 0 ||
        options.future_limit <= SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: the bitrate, capacities and future limit must be > 0");
    }
    if (networks.empty())
    {
        throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: no network to simulate");
    }
    std::set<std::string> names;
    for (const auto& name : networks)
    {
        if (name.empty() || !names.insert(name).second)
        {
            throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: network names must be non-empty and unique");
        }
    }
    if (options.allow_dynamic_departure)
    {
        if (!silkit_supports_netsim_departure())
        {
            throw std::logic_error(
                "vehicle_sil::can::CanBusSimulator: allow_dynamic_departure requires patched SIL Kit with "
                "NetSim controller departure support");
        }
        if (!options.faults.empty())
        {
            throw std::invalid_argument(
                "vehicle_sil::can::CanBusSimulator: selective CAN fault rules cannot be combined with "
                "allow_dynamic_departure (fault rules match physical participant names without generation awareness)");
        }
    }
    validate_fault_rules(networks, options.faults);
    fault_count_ = options.faults.size();
    for (const auto& name : networks)
    {
        networks_.push_back(std::make_shared<Network>(name, options, log));
    }
    auto* simulator = SilKit::Experimental::Participant::CreateNetworkSimulator(&participant);
    for (const auto& network : networks_)
    {
        simulator->SimulateNetwork(network->name(), ns::SimulatedNetworkType::CAN,
                                   std::make_unique<SimulatedNetwork>(network, simulator));
    }
    simulator->Start();
}

CanBusSimulator::~CanBusSimulator() = default;

void CanBusSimulator::step(SimTime now, SimDuration step)
{
    if (step <= SimDuration::zero())
    {
        aborted_.store(true, std::memory_order_release);
        throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: the step size must be > 0");
    }
    try
    {
        for (const auto& network : networks_)
        {
            network->step(now, step);
        }
    }
    catch (...)
    {
        aborted_.store(true, std::memory_order_release);
        throw;
    }
}

std::size_t CanBusSimulator::report_unmatched_faults()
{
    std::size_t total = 0;
    for (const auto& network : networks_)
    {
        total += network->report_unmatched_faults();
    }
    return total;
}

void CanBusSimulator::mark_aborted() noexcept
{
    aborted_.store(true, std::memory_order_release);
}

std::vector<CanFaultRuleReport> CanBusSimulator::fault_reports() const
{
    std::vector<CanFaultRuleReport> out(fault_count_);
    const bool aborted = aborted_.load(std::memory_order_acquire);
    for (const auto& network : networks_)
    {
        network->append_fault_reports(aborted, out);
    }
    return out;
}

std::vector<std::string> CanBusSimulator::networks() const
{
    std::vector<std::string> out;
    for (const auto& network : networks_)
    {
        out.push_back(network->name());
    }
    return out;
}

namespace {

const CanBusSimulator::Network& find_simulated_network(
    const std::vector<std::shared_ptr<CanBusSimulator::Network>>& networks, std::string_view name)
{
    for (const auto& n : networks)
    {
        if (n->name() == name)
        {
            return *n;
        }
    }
    throw std::invalid_argument("vehicle_sil::can::CanBusSimulator: '" + std::string(name) + "' is not simulated");
}

} // namespace

CanBusSimulatorStatistics CanBusSimulator::statistics(std::string_view network) const
{
    return find_simulated_network(networks_, network).statistics();
}

std::vector<CanSimulatedControllerInfo> CanBusSimulator::controllers(std::string_view network) const
{
    return find_simulated_network(networks_, network).controllers();
}

} // namespace vehicle_sil::can
