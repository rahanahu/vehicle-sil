// SPDX-License-Identifier: MIT
#include "run_scenario_can.hpp"

#include "vehicle_sil/can_log/can_log.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>
#include <utility>

namespace vehicle_sil::runner::detail {

namespace {

class ScopedEngineSink
{
public:
    ScopedEngineSink(scenario::ScenarioEngine*& slot, scenario::ScenarioEngine& engine) noexcept : slot_(slot)
    {
        slot_ = &engine;
    }
    ~ScopedEngineSink() { slot_ = nullptr; }
    ScopedEngineSink(const ScopedEngineSink&) = delete;
    ScopedEngineSink& operator=(const ScopedEngineSink&) = delete;

private:
    scenario::ScenarioEngine*& slot_;
};

} // namespace

RunScenarioCanBridge::RunScenarioCanBridge(const scenario::Scenario& scenario,
                                           const std::vector<std::string>& can_networks, bool has_ring_log) :
  has_ring_log_(has_ring_log)
{
    buses_.resize(can_networks.size());
    for (std::size_t i = 0; i < can_networks.size(); ++i)
    {
        BusState& bus = buses_[i];
        bus.network = can_networks[i];
        bus.wants_raw = scenario.uses_can_raw(bus.network);
        bus.wants_j1939 = scenario.uses_can_j1939(bus.network);
        if (bus.wants_raw || bus.wants_j1939)
        {
            active_ = true;
        }
        if (bus.wants_j1939)
        {
            bus.tracker = std::make_unique<can_log::J1939SessionTracker>(
                can_log::trace_sniffer_options(),
                [this, i](const j1939::SniffedTransfer& transfer, std::uint64_t first_seq, std::uint64_t last_seq) {
                    on_transfer_end(buses_[i], transfer, first_seq, last_seq);
                });
        }
    }
}

void RunScenarioCanBridge::on_transfer_end(const BusState& bus, const j1939::SniffedTransfer& transfer,
                                           std::uint64_t first_seq, std::uint64_t last_seq)
{
    // Emit a physical J1939 CanObservation ONLY for Completed transfers. Incomplete, AbortedBySender,
    // AbortedByReceiver, TimedOut, Replaced, Lost, and Refused must never yield decoded values.
    if (transfer.result != j1939::SniffResult::Completed || current_engine_ == nullptr)
    {
        return;
    }

    scenario::CanObservation obs;
    obs.network = bus.network;
    obs.kind = can_codec::MatchKind::J1939;
    obs.started_at = transfer.started;
    obs.at = transfer.time;
    obs.ack_at = transfer.acknowledged_at;
    obs.observable_at = transfer.acknowledged_at.value_or(transfer.time);
    if (has_ring_log_ && first_seq != 0)
    {
        obs.seq = first_seq;
        obs.last_seq = last_seq;
    }
    obs.extended = true;
    obs.pgn = transfer.pgn.value();
    obs.sa = transfer.source;
    if (transfer.pgn.is_pdu1())
    {
        obs.da = transfer.destination;
    }
    obs.payload.assign(transfer.data.begin(), transfer.data.end());
    obs.transfer_status = can_codec::TransferStatus::Complete;
    current_engine_->can_observation(std::move(obs));
}

void RunScenarioCanBridge::seed_tp_state(std::span<const TpBusSnapshot> snapshots, SimTime advance_to)
{
    if (!active_)
    {
        return;
    }
    // `current_engine_` stays nullptr while seeding so transfers that resolved at or before
    // `advance_to` are retired cleanly (and their `session_seqs` cleared) without emitting
    // pre-origin observations into `ScenarioEngine`.
    current_engine_ = nullptr;
    for (std::size_t i = 0; i < buses_.size(); ++i)
    {
        BusState& bus = buses_[i];
        if (!bus.wants_j1939 || !bus.tracker)
        {
            continue;
        }
        if (i < snapshots.size())
        {
            bus.tracker->restore(snapshots[i]);
        }
        else
        {
            bus.tracker->restore(can_log::J1939SessionSnapshot{});
        }
        bus.tracker->advance(advance_to);
    }
}

void RunScenarioCanBridge::feed(std::span<const CapturedCanFrame> frames, scenario::ScenarioEngine& engine)
{
    if (!active_ || frames.empty())
    {
        return;
    }
    const ScopedEngineSink sink(current_engine_, engine);
    for (const CapturedCanFrame& f : frames)
    {
        if (f.net_idx >= buses_.size())
        {
            continue;
        }
        BusState& bus = buses_[f.net_idx];
        if (!bus.wants_raw && !bus.wants_j1939)
        {
            continue;
        }

        if (bus.wants_raw)
        {
            scenario::CanObservation obs;
            obs.network = bus.network;
            obs.kind = can_codec::MatchKind::Raw;
            obs.started_at = f.at;
            obs.at = f.at;
            obs.observable_at = f.at;
            if (has_ring_log_ && f.seq != 0)
            {
                obs.seq = f.seq;
            }
            obs.can_id = f.id;
            obs.extended = f.extended();
            obs.rtr = f.rtr();
            obs.fd = f.fd();
            obs.payload.assign(f.data.begin(), f.data.begin() + f.data_len);
            obs.transfer_status = can_codec::TransferStatus::Complete;
            engine.can_observation(std::move(obs));
        }

        if (bus.wants_j1939)
        {
            if (!can_log::is_classic_j1939_frame_fields(f.extended(), f.rtr(), f.fd(), f.dlc, f.data_len))
            {
                if (bus.tracker)
                {
                    bus.tracker->advance(f.at);
                }
                continue;
            }

            const std::uint32_t pf = (f.id >> 16) & 0xFFu;
            const std::uint8_t ps = static_cast<std::uint8_t>((f.id >> 8) & 0xFFu);
            const std::uint8_t sa = static_cast<std::uint8_t>(f.id & 0xFFu);
            const std::uint32_t pgn = can_log::can_j1939_pgn(f.id);
            const auto payload = std::span<const std::uint8_t>(f.data.data(), f.data_len);

            if (can_log::is_classic_j1939_tp_pgn(pgn))
            {
                if (bus.tracker)
                {
                    bus.tracker->feed(can_log::make_j1939_sniff_frame(f.at, f.id, payload, f.seq));
                }
                continue;
            }

            if (bus.tracker)
            {
                bus.tracker->advance(f.at);
            }

            scenario::CanObservation obs;
            obs.network = bus.network;
            obs.kind = can_codec::MatchKind::J1939;
            obs.started_at = f.at;
            obs.at = f.at;
            obs.observable_at = f.at;
            if (has_ring_log_ && f.seq != 0)
            {
                obs.seq = f.seq;
                obs.last_seq = f.seq;
            }
            obs.can_id = f.id;
            obs.extended = true;
            obs.pgn = pgn;
            obs.sa = sa;
            if (pf < 240u)
            {
                obs.da = ps;
            }
            obs.payload.assign(payload.begin(), payload.end());
            obs.transfer_status = can_codec::TransferStatus::Complete;
            engine.can_observation(std::move(obs));
        }
    }
}

void RunScenarioCanBridge::advance(SimTime cutoff, scenario::ScenarioEngine& engine)
{
    if (!active_)
    {
        return;
    }
    const ScopedEngineSink sink(current_engine_, engine);
    for (BusState& bus : buses_)
    {
        if (bus.tracker)
        {
            bus.tracker->advance(cutoff);
        }
    }
}

bool RunScenarioCanBridge::has_j1939_sniffer(std::string_view network) const noexcept
{
    for (const BusState& bus : buses_)
    {
        if (bus.network == network)
        {
            return bus.tracker != nullptr;
        }
    }
    return false;
}

} // namespace vehicle_sil::runner::detail
