// SPDX-License-Identifier: MIT
#include "run_scenario_can.hpp"

#include "vehicle_sil/can_log/can_log.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <span>
#include <utility>

namespace vehicle_sil::runner::detail {

namespace {

inline constexpr std::uint32_t kPgnTpCm = 0xEC00u;
inline constexpr std::uint32_t kPgnTpDt = 0xEB00u;

[[nodiscard]] j1939::SnifferOptions trace_matching_sniffer_options() noexcept
{
    j1939::SnifferOptions opts;
    opts.broadcasts = true;
    opts.delivery = j1939::SniffDelivery::WhenAcknowledged;
    opts.other_group = j1939::SniffSecondAnnouncement::KeepRunning;
    return opts;
}

[[nodiscard]] constexpr bool is_classic_j1939_frame(const CapturedCanFrame& f) noexcept
{
    return f.extended() && !f.rtr() && !f.fd() && f.dlc <= 8u && f.data_len <= 8u;
}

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
            bus.sniffer = std::make_unique<j1939::TransferSniffer>(trace_matching_sniffer_options());
            bus.sniffer->on_frame_event([this, i](const j1939::SniffFrameEvent& ev) {
                on_frame_event(buses_[i], ev);
            });
            bus.sniffer->on_transfer_end([this, i](const j1939::SniffedTransfer& transfer) {
                on_transfer_end(buses_[i], transfer);
            });
        }
    }
}

void RunScenarioCanBridge::on_frame_event(BusState& bus, const j1939::SniffFrameEvent& ev)
{
    if (ev.role == j1939::SniffFrameRole::IgnoredAnnouncement || ev.session_id == 0)
    {
        return;
    }
    auto [it, inserted] = bus.session_seqs.try_emplace(ev.session_id, ev.tag, ev.tag);
    if (!inserted)
    {
        if (it->second.first == 0 || (ev.tag != 0 && ev.tag < it->second.first))
        {
            it->second.first = ev.tag;
        }
        it->second.second = std::max(it->second.second, ev.tag);
    }
}

void RunScenarioCanBridge::on_transfer_end(BusState& bus, const j1939::SniffedTransfer& transfer)
{
    std::optional<std::pair<std::uint64_t, std::uint64_t>> seqs;
    if (const auto it = bus.session_seqs.find(transfer.session_id); it != bus.session_seqs.end())
    {
        seqs = it->second;
        bus.session_seqs.erase(it);
    }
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
    if (has_ring_log_ && seqs && seqs->first != 0)
    {
        obs.seq = seqs->first;
        obs.last_seq = seqs->second;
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

void RunScenarioCanBridge::seed_tp(std::span<const CapturedCanFrame> frames, SimTime advance_to)
{
    if (!active_)
    {
        return;
    }
    // `current_engine_` stays nullptr while seeding so transfers that completed before `origin`
    // are cleanly closed (and their `session_seqs` cleared) without emitting pre-origin
    // observations into `ScenarioEngine`.
    current_engine_ = nullptr;
    for (const CapturedCanFrame& f : frames)
    {
        if (f.net_idx >= buses_.size())
        {
            continue;
        }
        BusState& bus = buses_[f.net_idx];
        if (!bus.wants_j1939 || !bus.sniffer || !is_classic_j1939_frame(f))
        {
            continue;
        }
        const std::uint32_t pgn = can_log::can_j1939_pgn(f.id);
        if (pgn != kPgnTpCm && pgn != kPgnTpDt)
        {
            continue;
        }
        const std::uint8_t ps = static_cast<std::uint8_t>((f.id >> 8) & 0xFFu);
        const std::uint8_t sa = static_cast<std::uint8_t>(f.id & 0xFFu);
        const std::uint8_t priority = static_cast<std::uint8_t>((f.id >> 26) & 0x7u);
        j1939::SniffFrame sf;
        sf.time = f.at;
        sf.pgn = j1939::Pgn{pgn};
        sf.priority = priority;
        sf.source = sa;
        sf.destination = ps;
        sf.data = std::span<const std::uint8_t>(f.data.data(), f.data_len);
        sf.tag = f.seq;
        bus.sniffer->feed(sf);
    }
    for (BusState& bus : buses_)
    {
        if (bus.sniffer)
        {
            bus.sniffer->advance(advance_to);
        }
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
            if (!is_classic_j1939_frame(f))
            {
                if (bus.sniffer)
                {
                    bus.sniffer->advance(f.at);
                }
                continue;
            }

            const std::uint32_t pf = (f.id >> 16) & 0xFFu;
            const std::uint8_t ps = static_cast<std::uint8_t>((f.id >> 8) & 0xFFu);
            const std::uint8_t sa = static_cast<std::uint8_t>(f.id & 0xFFu);
            const std::uint8_t priority = static_cast<std::uint8_t>((f.id >> 26) & 0x7u);
            const std::uint32_t pgn = can_log::can_j1939_pgn(f.id);

            if (pgn == kPgnTpCm || pgn == kPgnTpDt)
            {
                if (bus.sniffer)
                {
                    j1939::SniffFrame sf;
                    sf.time = f.at;
                    sf.pgn = j1939::Pgn{pgn};
                    sf.priority = priority;
                    sf.source = sa;
                    sf.destination = ps;
                    sf.data = std::span<const std::uint8_t>(f.data.data(), f.data_len);
                    sf.tag = f.seq;
                    bus.sniffer->feed(sf);
                }
                continue;
            }

            if (bus.sniffer)
            {
                bus.sniffer->advance(f.at);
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
            obs.payload.assign(f.data.begin(), f.data.begin() + f.data_len);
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
        if (bus.sniffer)
        {
            bus.sniffer->advance(cutoff);
        }
    }
}

bool RunScenarioCanBridge::has_j1939_sniffer(std::string_view network) const noexcept
{
    for (const BusState& bus : buses_)
    {
        if (bus.network == network)
        {
            return bus.sniffer != nullptr;
        }
    }
    return false;
}

} // namespace vehicle_sil::runner::detail
