// SPDX-License-Identifier: MIT
//
// Per-bus CAN / J1939 scenario observation bridge between RunCanRecorder and ScenarioEngine:
// instantiates J1939 TransferSniffer only for buses referenced by `Scenario::uses_can_j1939()`,
// tracks Trace-identical `(first_seq, last_seq)` per TP session, and dispatches Completed J1939
// messages and Raw CAN frames as deterministic `scenario::CanObservation`s. Internal.
#pragma once

#include "run_can_recorder.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <cstdint>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::runner::detail {

/// Bridges deterministically ordered `CapturedCanFrame` batches into `scenario::ScenarioEngine`
/// `CanObservation`s for a single static or dynamic scenario run.
///
/// Not thread safe: constructed in `begin()` / `run_dynamic_job()` and driven strictly on the
/// owning scenario thread (and main thread in `finish()` after join), matching `ScenarioEngine`.
class RunScenarioCanBridge
{
public:
    RunScenarioCanBridge(const scenario::Scenario& scenario, const std::vector<std::string>& can_networks,
                         bool has_ring_log);

    RunScenarioCanBridge(const RunScenarioCanBridge&) = delete;
    RunScenarioCanBridge& operator=(const RunScenarioCanBridge&) = delete;
    RunScenarioCanBridge(RunScenarioCanBridge&&) = delete;
    RunScenarioCanBridge& operator=(RunScenarioCanBridge&&) = delete;

    /// True if at least one CAN network is watched for Raw CAN or J1939 assertions.
    [[nodiscard]] bool active() const noexcept { return active_; }

    /// Introspection for tests: true if a J1939 TransferSniffer was instantiated for `network`.
    [[nodiscard]] bool has_j1939_sniffer(std::string_view network) const noexcept;

    /// Seeds per-bus J1939 `TransferSniffer`s with pre-`origin` active TP session snapshots from
    /// `RunCanRecorder::snapshot_tp_before(advance_to)` and advances sniffers to `advance_to`
    /// without emitting pre-`origin` observations to `ScenarioEngine` (transfers already completed
    /// or timed out before `origin` are retired quietly while in-progress transfers retain full
    /// reassembly and `(first_seq, last_seq)` state).
    void seed_tp_state(std::span<const TpBusSnapshot> snapshots, SimTime advance_to);

    /// Feeds frames from `RunCanRecorder::take_scenario_before(p)` into Raw CAN / J1939
    /// observation dispatch, synchronously calling `engine.can_observation(...)`.
    void feed(std::span<const CapturedCanFrame> frames, scenario::ScenarioEngine& engine);

    /// Advances all active per-bus J1939 `TransferSniffer`s to `cutoff` so timed-out or
    /// unacknowledged transfers are retired cleanly (never emits physical observations for
    /// non-Completed transfers).
    void advance(SimTime cutoff, scenario::ScenarioEngine& engine);

private:
    struct BusState
    {
        std::string network{};
        bool wants_raw = false;
        bool wants_j1939 = false;
        std::unique_ptr<can_log::J1939SessionTracker> tracker{};
    };

    void on_transfer_end(const BusState& bus, const j1939::SniffedTransfer& transfer, std::uint64_t first_seq,
                         std::uint64_t last_seq);

    bool has_ring_log_ = false;
    bool active_ = false;
    std::vector<BusState> buses_{};
    scenario::ScenarioEngine* current_engine_ = nullptr;
};

} // namespace vehicle_sil::runner::detail
