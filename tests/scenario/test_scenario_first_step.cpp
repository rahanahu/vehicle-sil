// SPDX-License-Identifier: MIT
//
// Tests for counting late-joining ECU test cycles from each participant's observed actual first
// step time: step-lattice arithmetic and overflow checks, variable_applied_step, applied_step and
// can_settle_at, applies_before_stop alignment, ramp/wave/CSV beside-expect end reflection, dither
// candidate generation and filtering, unobserved first_step handling, fixed parallel groups, and
// existing duration/wait guarantees.
#include "../../libs/scenario/src/scenario_parallel_conflict.hpp"
#include "../../libs/scenario/src/scenario_run_internal.hpp"
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::parallel_conflict;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

using TimePair = std::pair<std::int64_t, std::int64_t>;
constexpr std::int64_t kMsNs = 1'000'000LL;

/// Minimal model ECU whose step grid is `first_step + n * step` (`n >= 0`) and which emits a
/// sample at every step of its own grid (independent of 0-origin modulo).
struct OffsetEcu
{
    std::string name{};
    SimDuration step{10ms};
    SimTime first_step{};
    std::int64_t level = 0;
    std::int64_t gain = 0;
    std::int64_t mode = 0;
    bool lamp = false;
    double ratio = 0.0;
    std::int64_t changed_at_ms = -1;
    std::int64_t gain_at_0 = -1;
    bool pulse = false;
    double speed = 0.0;
    std::int64_t last_level = 0;
    std::optional<SimTime> last_step{};
    SimTime next_step{};
    std::uint64_t sequence = 0;

    struct QueuedCommand
    {
        std::uint64_t ticket = 0;
        SimTime at{};
        std::vector<std::pair<std::string, control::Value>> writes{};
    };
    std::vector<QueuedCommand> queue{};
};

/// Self-contained ScenarioPort + simulation driver for per-ECU first_step testing. Populates full
/// OperationResult metadata (seq, request.writes, request.at, applied_writes, applied_at) and
/// supports fault injection (non-final wait_done, lost result, forged applied_at, rejection).
class OffsetWorld final : public ScenarioPort
{
public:
    struct WriteLogEntry
    {
        std::string peer{};
        std::string name{};
        control::Value value{};
        SimTime requested_at{};
        SimTime applied_at{};
    };

    SimDuration tick{10ms};
    std::vector<OffsetEcu> ecus{};
    std::optional<SimTime> stop_at{};
    std::vector<WriteLogEntry> applied_log{};
    std::vector<std::pair<SimTime, std::vector<control::PeerWrite>>> issued_writes{};
    std::size_t wait_done_calls = 0;

    /// Optional hook to override or drop the OperationResult returned by result()/wait_done().
    std::function<void(std::uint64_t ticket, SimTime at, bool from_wait_done,
                       std::optional<control::OperationResult>& op)>
        on_query{};
    /// Optional hook returning a target refusal during step execution (e.g. setter rejection).
    std::function<std::optional<control::TargetResult>(const std::string& peer, SimTime at, SimTime step_time)>
        on_apply{};
    /// When true, wait_done() does not force-step due ECUs (simulates an unarrived final result).
    bool hold_wait_done_pending = false;

    void add_ecu(std::string name, SimDuration step, SimTime first_step)
    {
        OffsetEcu ecu;
        ecu.name = std::move(name);
        ecu.step = step;
        ecu.first_step = first_step;
        ecu.next_step = first_step;
        ecus.push_back(std::move(ecu));
    }

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
    {
        const std::uint64_t ticket = ++tickets_;
        issued_writes.emplace_back(time, writes);

        control::OperationResult op;
        op.seq = ticket;
        op.request.writes = writes;
        op.request.at = time;

        for (const control::PeerWrite& w : writes)
        {
            auto target = std::find_if(op.targets.begin(), op.targets.end(),
                                       [&w](const control::TargetResult& t) { return t.peer == w.peer; });
            if (target == op.targets.end())
            {
                op.targets.push_back(
                    control::TargetResult{w.peer, control::TargetStatus::Queued, std::nullopt, false, ""});
                target = op.targets.end() - 1;
            }
            const auto ecu = std::find_if(ecus.begin(), ecus.end(),
                                          [&w](const OffsetEcu& e) { return e.name == w.peer; });
            if (ecu == ecus.end())
            {
                target->status = control::TargetStatus::Invalid;
                target->reason = "unknown peer";
                target->applied_writes = 0;
                continue;
            }
            auto cmd = std::find_if(ecu->queue.begin(), ecu->queue.end(),
                                    [ticket](const OffsetEcu::QueuedCommand& c) { return c.ticket == ticket; });
            if (cmd == ecu->queue.end())
            {
                ecu->queue.push_back(OffsetEcu::QueuedCommand{ticket, time, {}});
                cmd = ecu->queue.end() - 1;
            }
            cmd->writes.emplace_back(w.name, w.value.value_or(control::Value{}));
        }

        control::OperationResult sent = op;
        for (control::TargetResult& target : sent.targets)
        {
            target = control::TargetResult{target.peer, control::TargetStatus::Sent, std::nullopt, false, ""};
        }
        visible_[ticket] = std::move(sent);
        times_[ticket] = time;
        unsettled_.emplace_back(ticket, std::move(op));
        return ticket;
    }

    void settle() override
    {
        for (auto& [ticket, op] : unsettled_)
        {
            visible_[ticket] = std::move(op);
        }
        unsettled_.clear();
    }

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        const auto it = visible_.find(ticket);
        std::optional<control::OperationResult> out =
            it == visible_.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
        if (on_query)
        {
            on_query(ticket, times_[ticket], false, out);
        }
        return out;
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override
    {
        ++wait_done_calls;
        if (!hold_wait_done_pending)
        {
            run_steps([this](const OffsetEcu& e) { return e.next_step <= current_p_; });
            deliver([this](SimTime t) { return t <= current_p_; });
        }
        const auto it = visible_.find(ticket);
        std::optional<control::OperationResult> out =
            it == visible_.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
        if (on_query)
        {
            on_query(ticket, times_[ticket], true, out);
        }
        return out;
    }

    std::vector<EnginePeer> make_peers(const Scenario& s) const
    {
        std::vector<EnginePeer> peers;
        peers.reserve(s.participants.size());
        for (const ScenarioParticipant& sp : s.participants)
        {
            const auto it = std::find_if(ecus.begin(), ecus.end(),
                                         [&sp](const OffsetEcu& e) { return e.name == sp.name; });
            EnginePeer peer;
            peer.connected = it != ecus.end();
            peer.schema = model_variables();
            if (it != ecus.end())
            {
                peer.first_step = it->first_step;
            }
            peers.push_back(std::move(peer));
        }
        return peers;
    }

    ScenarioRun run_at(const Scenario& s, SimTime guard_p, SimDuration limit = 3s,
                       std::optional<std::vector<EnginePeer>> explicit_peers = std::nullopt)
    {
        scenario_ = &s;
        run_steps([guard_p](const OffsetEcu& e) { return e.next_step < guard_p; });
        std::vector<std::shared_ptr<const control::Snapshot>> last_before(ecus.size());
        for (const Produced& prod : produced_)
        {
            if (prod.time < guard_p && prod.sample)
            {
                last_before[prod.ecu] = prod.sample;
            }
        }
        produced_.clear();

        const SimTime origin = guard_p + tick;
        ScenarioEngine eng(s, tick, *this, {}, nullptr, stop_at, std::nullopt, origin);
        engine_ = &eng;

        std::vector<EnginePeer> peers = explicit_peers ? *explicit_peers : make_peers(s);
        std::vector<std::shared_ptr<const control::Snapshot>> seeds;
        seeds.reserve(s.participants.size());
        for (const ScenarioParticipant& sp : s.participants)
        {
            const auto it = std::find_if(ecus.begin(), ecus.end(),
                                         [&sp](const OffsetEcu& e) { return e.name == sp.name; });
            seeds.push_back(it != ecus.end() ? last_before[static_cast<std::size_t>(it - ecus.begin())] : nullptr);
        }

        current_p_ = guard_p;
        eng.begin_at(guard_p, peers, seeds);
        if (!eng.over())
        {
            for (SimTime p = guard_p + tick; p <= at(limit); p += tick)
            {
                run_steps([p](const OffsetEcu& e) { return e.next_step < p; });
                deliver([p](SimTime t) { return t < p; });
                if (stop_at && p >= *stop_at)
                {
                    current_p_ = p;
                    eng.stopped_at(p);
                    break;
                }
                current_p_ = p;
                if (eng.tick(p))
                {
                    break;
                }
            }
        }
        if (!eng.over())
        {
            eng.cut_short();
        }
        engine_ = nullptr;
        return eng.run();
    }

    ScenarioRun run_static(const Scenario& s, SimDuration limit = 3s,
                           std::optional<std::vector<EnginePeer>> explicit_peers = std::nullopt)
    {
        scenario_ = &s;
        ScenarioEngine eng(s, tick, *this, {}, nullptr, stop_at);
        engine_ = &eng;

        std::vector<EnginePeer> peers = explicit_peers ? *explicit_peers : make_peers(s);
        current_p_ = SimTime{};
        eng.begin(peers);
        if (!eng.over())
        {
            for (SimTime p{}; p <= at(limit); p += tick)
            {
                run_steps([p](const OffsetEcu& e) { return e.next_step < p; });
                deliver([p](SimTime t) { return t < p; });
                if (stop_at && p >= *stop_at)
                {
                    current_p_ = p;
                    eng.stopped_at(p);
                    break;
                }
                current_p_ = p;
                if (eng.tick(p))
                {
                    break;
                }
            }
        }
        if (!eng.over())
        {
            eng.cut_short();
        }
        engine_ = nullptr;
        return eng.run();
    }

    std::vector<std::pair<std::int64_t, std::int64_t>> write_times_for(const std::string& peer,
                                                                       const std::string& var) const
    {
        std::vector<std::pair<std::int64_t, std::int64_t>> out;
        for (const WriteLogEntry& entry : applied_log)
        {
            if (entry.peer == peer && entry.name == var)
            {
                out.emplace_back(ms_of(entry.requested_at), ms_of(entry.applied_at));
            }
        }
        return out;
    }

private:
    struct Produced
    {
        SimTime time{};
        std::size_t ecu = 0;
        std::shared_ptr<const control::Snapshot> sample{};
        std::vector<std::pair<std::uint64_t, control::TargetResult>> results{};
    };

    void run_steps(const std::function<bool(const OffsetEcu&)>& due)
    {
        for (bool any = true; any;)
        {
            any = false;
            for (std::size_t i = 0; i < ecus.size(); ++i)
            {
                if (due(ecus[i]))
                {
                    step_ecu(i);
                    any = true;
                }
            }
        }
    }

    void step_ecu(std::size_t index)
    {
        OffsetEcu& m = ecus[index];
        const SimTime now = m.next_step;
        Produced out{now, index, nullptr, {}};
        std::stable_sort(m.queue.begin(), m.queue.end(), [](const auto& a, const auto& b) {
            return a.at != b.at ? a.at < b.at : a.ticket < b.ticket;
        });
        for (auto it = m.queue.begin(); it != m.queue.end();)
        {
            if (it->at > now)
            {
                ++it;
                continue;
            }
            const auto n = static_cast<std::uint32_t>(it->writes.size());
            control::TargetResult r{m.name, control::TargetStatus::Applied, now, false, "", n};
            if (m.last_step && *m.last_step >= it->at)
            {
                r = control::TargetResult{m.name, control::TargetStatus::Late, std::nullopt, true,
                                          "its time had passed", 0U};
            }
            else if (const auto injected = on_apply ? on_apply(m.name, it->at, now) : std::nullopt)
            {
                r = *injected;
            }
            else
            {
                for (const auto& [name, value] : it->writes)
                {
                    if (name == "level")
                    {
                        m.level = std::get<std::int64_t>(value);
                    }
                    else if (name == "gain")
                    {
                        m.gain = std::get<std::int64_t>(value);
                    }
                    else if (name == "mode")
                    {
                        m.mode = std::get<std::int64_t>(value);
                    }
                    else if (name == "lamp")
                    {
                        m.lamp = std::get<bool>(value);
                    }
                    else if (name == "ratio")
                    {
                        m.ratio = std::get<double>(value);
                    }
                    applied_log.push_back(WriteLogEntry{m.name, name, value, it->at, now});
                }
            }
            out.results.emplace_back(it->ticket, r);
            it = m.queue.erase(it);
        }
        if (!m.last_step)
        {
            m.gain_at_0 = m.gain;
        }
        if (m.level != m.last_level)
        {
            m.last_level = m.level;
            m.changed_at_ms = ms_of(now);
        }
        m.speed = 10.0 * static_cast<double>(m.level);

        control::Snapshot sample;
        sample.time = now;
        sample.sequence = ++m.sequence;
        sample.values = {control::Value{m.level},         control::Value{m.gain},      control::Value{m.mode},
                         control::Value{m.lamp},          control::Value{m.ratio},     control::Value{m.changed_at_ms},
                         control::Value{m.gain_at_0},     control::Value{m.pulse},     control::Value{m.speed}};
        out.sample = std::make_shared<const control::Snapshot>(std::move(sample));
        m.last_step = now;
        m.next_step = now + m.step;
        produced_.push_back(std::move(out));
    }

    void deliver(const std::function<bool(SimTime)>& which)
    {
        for (auto it = produced_.begin(); it != produced_.end();)
        {
            if (!which(it->time))
            {
                ++it;
                continue;
            }
            for (std::size_t i = 0; i < scenario_->participants.size(); ++i)
            {
                if (scenario_->participants[i].name == ecus[it->ecu].name && it->sample)
                {
                    engine_->sample(i, it->sample);
                }
            }
            for (const auto& [ticket, res] : it->results)
            {
                for (control::TargetResult& target : visible_[ticket].targets)
                {
                    if (target.peer == res.peer)
                    {
                        target = res;
                    }
                }
            }
            it = produced_.erase(it);
        }
    }

    ScenarioEngine* engine_ = nullptr;
    const Scenario* scenario_ = nullptr;
    std::uint64_t tickets_ = 0;
    std::map<std::uint64_t, control::OperationResult> visible_{};
    std::vector<std::pair<std::uint64_t, control::OperationResult>> unsettled_{};
    std::map<std::uint64_t, SimTime> times_{};
    std::vector<Produced> produced_{};
    SimTime current_p_{};
};

ScenarioCatalog two_ecu_catalog(SimDuration a_step, SimDuration b_step)
{
    ScenarioCatalog out;
    out.push_back(CatalogParticipant{"EcuA", "", a_step, model_variables()});
    out.push_back(CatalogParticipant{"EcuB", "", b_step, model_variables()});
    return out;
}

ScenarioCatalog three_ecu_catalog(SimDuration a_step, SimDuration b_step, SimDuration c_step)
{
    ScenarioCatalog out = two_ecu_catalog(a_step, b_step);
    out.push_back(CatalogParticipant{"EcuC", "", c_step, model_variables()});
    return out;
}

} // namespace

TEST_CASE(scenario_first_step_lattice_math_and_overflow_bounds)
{
    // Known 0-origin with 10 ms period.
    CHECK(checked_step_at_or_after(0, 0, 10 * kMsNs) == std::optional<std::int64_t>(0));
    CHECK(checked_step_at_or_after(100 * kMsNs, 0, 10 * kMsNs) == std::optional<std::int64_t>(100 * kMsNs));
    CHECK(checked_step_at_or_after(105 * kMsNs, 0, 10 * kMsNs) == std::optional<std::int64_t>(110 * kMsNs));
    CHECK(checked_step_at_or_after(110 * kMsNs, 0, 10 * kMsNs) == std::optional<std::int64_t>(110 * kMsNs));

    // Late-joining first step 805 ms with 100 ms period: t <= f -> f, 900 -> 905, 905 -> 905, 906 -> 1005.
    constexpr std::int64_t f805 = 805 * kMsNs;
    constexpr std::int64_t d100 = 100 * kMsNs;
    CHECK(checked_step_at_or_after(0, f805, d100) == std::optional<std::int64_t>(f805));
    CHECK(checked_step_at_or_after(800 * kMsNs, f805, d100) == std::optional<std::int64_t>(f805));
    CHECK(checked_step_at_or_after(805 * kMsNs, f805, d100) == std::optional<std::int64_t>(f805));
    CHECK(checked_step_at_or_after(900 * kMsNs, f805, d100) == std::optional<std::int64_t>(905 * kMsNs));
    CHECK(checked_step_at_or_after(905 * kMsNs, f805, d100) == std::optional<std::int64_t>(905 * kMsNs));
    CHECK(checked_step_at_or_after(906 * kMsNs, f805, d100) == std::optional<std::int64_t>(1005 * kMsNs));
    CHECK(checked_step_at_or_after(1000 * kMsNs, f805, d100) == std::optional<std::int64_t>(1005 * kMsNs));

    // 1 ms period and sub-millisecond nanosecond periods.
    CHECK(checked_step_at_or_after(804 * kMsNs, f805, 1 * kMsNs) == std::optional<std::int64_t>(f805));
    CHECK(checked_step_at_or_after(805 * kMsNs, f805, 1 * kMsNs) == std::optional<std::int64_t>(f805));
    CHECK(checked_step_at_or_after(805 * kMsNs + 1, f805, 1 * kMsNs) == std::optional<std::int64_t>(806 * kMsNs));
    CHECK(checked_step_at_or_after(900 * kMsNs, f805, 1 * kMsNs) == std::optional<std::int64_t>(900 * kMsNs));
    CHECK(checked_step_at_or_after(600'000, 500'000, 250'000) == std::optional<std::int64_t>(750'000));

    // Multi-period checks (3 ms and 7 ms).
    CHECK(checked_step_at_or_after(20 * kMsNs, 2 * kMsNs, 3 * kMsNs) == std::optional<std::int64_t>(20 * kMsNs));
    CHECK(checked_step_at_or_after(21 * kMsNs, 2 * kMsNs, 3 * kMsNs) == std::optional<std::int64_t>(23 * kMsNs));
    CHECK(checked_step_at_or_after(21 * kMsNs, 5 * kMsNs, 7 * kMsNs) == std::optional<std::int64_t>(26 * kMsNs));

    // Upper-bound checks near kMaxNanos and SimDuration::max() (int64_t max): no signed overflow UB.
    CHECK(checked_step_at_or_after(kMaxNanos - 5 * kMsNs, 0, d100, kMaxNanos) == std::optional<std::int64_t>(kMaxNanos));
    CHECK(!checked_step_at_or_after(kMaxNanos - 5 * kMsNs, f805, d100, kMaxNanos).has_value());
    CHECK(!checked_step_at_or_after(0, kMaxNanos + 1, d100, kMaxNanos).has_value());

    constexpr std::int64_t kI64Max = std::numeric_limits<std::int64_t>::max();
    CHECK(checked_step_at_or_after(kI64Max, kI64Max, d100, kI64Max) == std::optional<std::int64_t>(kI64Max));
    CHECK(!checked_step_at_or_after(kI64Max - 1, 0, d100, kI64Max).has_value());
    CHECK(!checked_step_at_or_after(kI64Max - 1, f805, d100, kI64Max).has_value());

    // Invalid / negative inputs return nullopt.
    CHECK(!checked_step_at_or_after(-1, 0, d100).has_value());
    CHECK(!checked_step_at_or_after(0, -1, d100).has_value());
    CHECK(!checked_step_at_or_after(0, 0, 0).has_value());
    CHECK(!checked_step_at_or_after(0, 0, -10).has_value());
    CHECK(!checked_step_at_or_after(0, 0, d100, -1).has_value());

    // checked_first_step_after_ns and is_on_step_grid_ns.
    CHECK(scenario::detail::checked_first_step_after_ns(-1, 0, 10 * kMsNs) == std::optional<std::int64_t>(0));
    CHECK(scenario::detail::checked_first_step_after_ns(800 * kMsNs, f805, d100) == std::optional<std::int64_t>(f805));
    CHECK(scenario::detail::checked_first_step_after_ns(805 * kMsNs, f805, d100) ==
          std::optional<std::int64_t>(905 * kMsNs));
    CHECK(scenario::detail::checked_first_step_after_ns(900 * kMsNs, f805, d100) ==
          std::optional<std::int64_t>(905 * kMsNs));
    CHECK(!scenario::detail::checked_first_step_after_ns(kI64Max, f805, d100, kI64Max).has_value());
    CHECK(!scenario::detail::is_on_step_grid_ns(800 * kMsNs, f805, d100));
    CHECK(scenario::detail::is_on_step_grid_ns(805 * kMsNs, f805, d100));
    CHECK(!scenario::detail::is_on_step_grid_ns(900 * kMsNs, f805, d100));
    CHECK(scenario::detail::is_on_step_grid_ns(905 * kMsNs, f805, d100));
    CHECK(!scenario::detail::is_on_step_grid_ns(1000 * kMsNs, f805, d100));
    CHECK(scenario::detail::is_on_step_grid_ns(1005 * kMsNs, f805, d100));

    // Direct applies_before_stop check: 900 ms -> applied at 905 ms -> false at stop=905, true at stop=906.
    CHECK(!scenario::detail::applies_before_stop(at(900ms), 100ms, at(805ms), at(905ms)));
    CHECK(scenario::detail::applies_before_stop(at(900ms), 100ms, at(805ms), at(906ms)));
    CHECK(!scenario::detail::applies_before_stop(SimTime{SimDuration{kI64Max - 1}}, 100ms, at(805ms),
                                                 SimTime{SimDuration{kI64Max}}));
}

TEST_CASE(scenario_first_step_late_join_set_applies_at_offset_grid_and_preserves_zero_origin)
{
    // Late-joining 100 ms ECU starting at 805 ms; dynamic test origin 900 ms; set at rel 0 ms (900 ms),
    // rel 5 ms (905 ms), rel 6 ms (906 ms), and expect at rel 10 ms (910 ms) and rel 110 ms (1010 ms).
    const Scenario seq = read(kHead + "  - at_ms: 0\n"
                                      "    set: { EcuB.level: 22 }\n"
                                      "  - at_ms: 5\n"
                                      "    set: { EcuB.level: 23 }\n"
                                      "  - at_ms: 6\n"
                                      "    set: { EcuB.level: 24 }\n"
                                      "  - at_ms: 10\n"
                                      "    expect: { EcuB.level: 23 }\n"
                                      "  - at_ms: 110\n"
                                      "    expect: { EcuB.level: 24 }\n",
                              two_ecu_catalog(10ms, 100ms));

    for (const SimDuration tick : {1ms, 5ms, 10ms})
    {
        OffsetWorld world;
        world.tick = tick;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(seq, at(900ms) - tick);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{905});
        CHECK_EQ(ms_of(*run.steps[1].at), std::int64_t{905});
        CHECK_EQ(ms_of(*run.steps[2].at), std::int64_t{1005});
        CHECK_EQ(ms_of(*run.steps[3].at), std::int64_t{910});
        CHECK_EQ(ms_of(*run.steps[4].at), std::int64_t{1010});

        const auto writes = world.write_times_for("EcuB", "level");
        CHECK_EQ(writes.size(), std::size_t{3});
        CHECK(writes[0] == TimePair(900, 905));
        CHECK(writes[1] == TimePair(905, 905));
        CHECK(writes[2] == TimePair(906, 1005));
    }

    // Existing 0-origin 10 ms ECU: 105 ms request applies at 110 ms.
    const Scenario zero_origin = read(kHead + "  - at_ms: 105\n"
                                              "    set: { EcuA.level: 17 }\n"
                                              "  - at_ms: 110\n"
                                              "    expect: { EcuA.level: 17 }\n",
                                      two_ecu_catalog(10ms, 100ms));
    OffsetWorld zero_world;
    zero_world.tick = 1ms;
    zero_world.add_ecu("EcuA", 10ms, at(0ms));
    zero_world.add_ecu("EcuB", 100ms, at(805ms));
    const ScenarioRun zero_run = zero_world.run_static(zero_origin);
    CHECK(zero_run.status == ScenarioStatus::Passed);
    CHECK_EQ(ms_of(*zero_run.steps[0].at), std::int64_t{110});
    const auto a_writes = zero_world.write_times_for("EcuA", "level");
    CHECK_EQ(a_writes.size(), std::size_t{1});
    CHECK(a_writes[0] == TimePair(105, 110));
}

TEST_CASE(scenario_first_step_mixed_applied_step_can_settle_at_and_unarrived_results)
{
    // A(0 ms, 10 ms) and B(805 ms, 100 ms) written together at 900 ms with end_ms: 0 (abs 900 ms).
    // A applies at 900 ms, B applies at 905 ms; step passes only once both apply.
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "end_ms: 0\n"
                            "steps:\n"
                            "  - at_ms: 0\n"
                            "    set: { EcuA.level: 11, EcuB.level: 22 }\n",
                            two_ecu_catalog(10ms, 100ms));

    for (const SimDuration tick : {1ms, 5ms, 10ms})
    {
        OffsetWorld world;
        world.tick = tick;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(s, at(900ms) - tick);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{905});
        const auto a_writes = world.write_times_for("EcuA", "level");
        const auto b_writes = world.write_times_for("EcuB", "level");
        CHECK_EQ(a_writes.size(), std::size_t{1});
        CHECK_EQ(b_writes.size(), std::size_t{1});
        CHECK(a_writes[0] == TimePair(900, 900));
        CHECK(b_writes[0] == TimePair(900, 905));
    }

    // Non-final wait_done result at 905 ms must NOT mark B as passed; if B never finishes by judge
    // time (906 ms), the step must fail with scenario-write.
    {
        OffsetWorld world;
        world.tick = 1ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        world.hold_wait_done_pending = true;
        world.on_query = [](std::uint64_t, SimTime, bool, std::optional<control::OperationResult>& op) {
            if (!op)
            {
                return;
            }
            for (control::TargetResult& tr : op->targets)
            {
                if (tr.peer == "EcuB" && tr.status == control::TargetStatus::Applied)
                {
                    tr.status = control::TargetStatus::Queued;
                    tr.applied_at.reset();
                    tr.applied_writes.reset();
                }
            }
        };
        const ScenarioRun run = world.run_at(s, at(899ms));
        CHECK(world.wait_done_calls >= std::size_t{1});
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].message.find("EcuB") != std::string::npos);
        CHECK_EQ(ms_of(*run.over_at), std::int64_t{906});
    }

    // Forged applied_at (900 ms instead of expected 905 ms) fails normal set validation.
    {
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        world.on_query = [](std::uint64_t, SimTime, bool, std::optional<control::OperationResult>& op) {
            if (!op)
            {
                return;
            }
            for (control::TargetResult& tr : op->targets)
            {
                if (tr.peer == "EcuB" && tr.status == control::TargetStatus::Applied)
                {
                    tr.applied_at = at(900ms);
                }
            }
        };
        const ScenarioRun run = world.run_at(s, at(895ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].message.find("expected 905 ms") != std::string::npos);
    }

    // Target rejection on B fails with scenario-write while preserving A's applied write.
    {
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        world.on_apply = [](const std::string& peer, SimTime, SimTime) -> std::optional<control::TargetResult> {
            if (peer == "EcuB")
            {
                return control::TargetResult{peer, control::TargetStatus::Rejected, std::nullopt, false,
                                             "rejected by setter", 0U, 0U};
            }
            return std::nullopt;
        };
        const ScenarioRun run = world.run_at(s, at(895ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].message.find("EcuB") != std::string::npos);
        CHECK_EQ(world.write_times_for("EcuA", "level").size(), std::size_t{1});
    }
}

TEST_CASE(scenario_first_step_applies_before_stop_aligns_all_callers)
{
    // B(805 ms, 100 ms), request at 900 ms (applies at 905 ms).
    // stop_at == 905 ms -> excluded; stop_at == 906 ms -> included and applied at 905 ms.
    const Scenario single = read(kHead + "  - at_ms: 0\n"
                                         "    set: { EcuB.level: 22 }\n",
                                 two_ecu_catalog(10ms, 100ms));

    {
        OffsetWorld world;
        world.tick = 1ms;
        world.stop_at = at(905ms);
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(single, at(899ms));
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.steps[0].status == StepStatus::NotRun);
        CHECK(world.issued_writes.empty());
    }
    {
        OffsetWorld world;
        world.tick = 1ms;
        world.stop_at = at(906ms);
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(single, at(899ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{905});
        CHECK_EQ(world.write_times_for("EcuB", "level").size(), std::size_t{1});
    }

    // Disconnected B with known first_step 805 ms: unusable() honors applies_before_stop consistently
    // (excluded at stop_at == 905 ms -> Incomplete; included at stop_at == 906 ms -> Failed).
    {
        OffsetWorld world;
        world.tick = 1ms;
        world.stop_at = at(905ms);
        world.add_ecu("EcuA", 10ms, at(0ms));
        std::vector<EnginePeer> peers(single.participants.size());
        peers[0].connected = false;
        peers[0].first_step = at(805ms);
        const ScenarioRun run = world.run_at(single, at(899ms), 3s, peers);
        CHECK(run.status == ScenarioStatus::Incomplete);
    }
    {
        OffsetWorld world;
        world.tick = 1ms;
        world.stop_at = at(906ms);
        world.add_ecu("EcuA", 10ms, at(0ms));
        std::vector<EnginePeer> peers(single.participants.size());
        peers[0].connected = false;
        peers[0].first_step = at(805ms);
        const ScenarioRun run = world.run_at(single, at(899ms), 3s, peers);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
    }

    // Mixed A(0 ms, 10 ms) + B(805 ms, 100 ms) at 900 ms with stop_at == 905 ms:
    // A applies at 900 ms, B is excluded, step stays Unfinished (never falsely Passed).
    const Scenario mixed = read(kHead + "  - at_ms: 0\n"
                                        "    set: { EcuA.level: 10, EcuB.level: 22 }\n",
                                two_ecu_catalog(10ms, 100ms));
    {
        OffsetWorld world;
        world.tick = 1ms;
        world.stop_at = at(905ms);
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(mixed, at(899ms));
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK_EQ(world.write_times_for("EcuA", "level").size(), std::size_t{1});
        CHECK(world.write_times_for("EcuB", "level").empty());
    }
}

TEST_CASE(scenario_first_step_ramp_wave_and_csv_keep_nominal_end_and_watch_actual_end_apply)
{
    // B(805 ms, 100 ms), origin = 900 ms, motion from 900 ms over 100 ms -> nominal end 1000 ms,
    // actual end-value apply at 1005 ms. Beside expect must watch through 1005 ms without shifting
    // step.end away from 1000 ms.
    const auto check_beside_motion = [](const std::string& motion_yaml, const ScenarioContext& ctx = {}) {
        const ScenarioRead r_pass = read_scenario(kHead + motion_yaml + "    expect: { EcuB.level: { le: 50 } }\n",
                                                  two_ecu_catalog(10ms, 100ms), ctx);
        CHECK(r_pass.scenario.has_value());
        {
            OffsetWorld world;
            world.tick = 10ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const ScenarioRun run = world.run_at(*r_pass.scenario, at(890ms));
            CHECK(run.status == ScenarioStatus::Passed);
            // Nominal end stays 1000 ms (waveform axis and duration are not shifted).
            CHECK_EQ(ms_of(*run.steps[0].end), std::int64_t{1000});
            CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{1000});
        }
        // End value 50 is applied at 1005 ms: expecting le 49 MUST fail on the 1005 ms sample.
        const ScenarioRead r_fail = read_scenario(kHead + motion_yaml + "    expect: { EcuB.level: { le: 49 } }\n",
                                                  two_ecu_catalog(10ms, 100ms), ctx);
        CHECK(r_fail.scenario.has_value());
        {
            OffsetWorld world;
            world.tick = 10ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const ScenarioRun run = world.run_at(*r_fail.scenario, at(890ms));
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[0].code == "scenario-failed");
            CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{1005});
            CHECK_EQ(ms_of(*run.steps[0].end), std::int64_t{1000});
            CHECK(run.steps[0].message.find("1005 ms") != std::string::npos);
        }
    };

    // 1. Ramp: 10 -> 50 over 100 ms.
    check_beside_motion("  - at_ms: 0\n"
                        "    ramp: { EcuB.level: { from: 10, to: 50, over_ms: 100 } }\n");

    // 2. Wave (points inline): 10 at 0 ms, 50 at 100 ms.
    check_beside_motion("  - at_ms: 0\n"
                        "    wave: { EcuB.level: { points: [[0, 10], [100, 50]] } }\n");

    // 3. CSV points file: 10 at 0 ms, 50 at 100 ms.
    const ScenarioContext csv_ctx = with_files({{"curve.csv", "ms,value\n0,10\n100,50\n"}});
    const ScenarioRead r_csv_pass = read_scenario(
        kHead + "  - at_ms: 0\n"
                "    wave: { EcuB.level: { points: { file: curve.csv, value: value, time: ms } } }\n"
                "    expect: { EcuB.level: { le: 50 } }\n",
        two_ecu_catalog(10ms, 100ms), csv_ctx);
    CHECK(r_csv_pass.scenario.has_value());
    {
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(*r_csv_pass.scenario, at(890ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(ms_of(*run.steps[0].end), std::int64_t{1000});
    }
    const ScenarioRead r_csv_fail = read_scenario(
        kHead + "  - at_ms: 0\n"
                "    wave: { EcuB.level: { points: { file: curve.csv, value: value, time: ms } } }\n"
                "    expect: { EcuB.level: { le: 49 } }\n",
        two_ecu_catalog(10ms, 100ms), csv_ctx);
    CHECK(r_csv_fail.scenario.has_value());
    {
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(*r_csv_fail.scenario, at(890ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{1005});
        CHECK_EQ(ms_of(*run.steps[0].end), std::int64_t{1000});
    }
}

TEST_CASE(scenario_first_step_dither_grid_and_target_filtering)
{
    // B(805 ms, 100 ms) dither-only interval: must write at 905 ms and 1005 ms, never at 900 ms
    // or 1000 ms; mixed with A(0 ms, 10 ms) and C(0 ms, 5 ms) must produce zero duplicate writes
    // and never fire before first_step.
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "inputs:\n"
                            "  EcuA.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                            "  EcuB.level: { dither: { square: { amplitude: 2, period_ms: 40 } } }\n"
                            "  EcuC.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                            "steps:\n"
                            "  - at_ms: 0\n"
                            "    set: { EcuA.level: 50, EcuB.level: 50, EcuC.level: 50 }\n"
                            "  - at_ms: 120\n"
                            "    expect: { EcuB.level: { ge: 40 } }\n",
                            three_ecu_catalog(10ms, 100ms, 5ms));

    for (const SimDuration tick : {5ms, 10ms, 30ms})
    {
        OffsetWorld world;
        world.tick = tick;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        world.add_ecu("EcuC", 5ms, at(0ms));
        const ScenarioRun run = world.run_at(s, at(900ms) - tick);
        CHECK(run.status == ScenarioStatus::Passed);

        // Extract requested times for B in [900, 1020]: initial set at 900 (applied 905), then
        // dither grid at 905 and 1005 — never 1000 ms as a grid write, and no duplicate 905/1005.
        std::vector<std::int64_t> b_grid_req;
        std::map<std::int64_t, int> a_counts;
        std::map<std::int64_t, int> c_counts;
        for (const auto& entry : world.applied_log)
        {
            const std::int64_t req = ms_of(entry.requested_at);
            if (req < 900 || req > 1015)
            {
                continue;
            }
            if (entry.peer == "EcuB" && req > 900)
            {
                b_grid_req.push_back(req);
            }
            else if (entry.peer == "EcuA")
            {
                ++a_counts[req];
            }
            else if (entry.peer == "EcuC")
            {
                ++c_counts[req];
            }
        }
        CHECK(b_grid_req == std::vector<std::int64_t>({905, 1005}));
        // A writes on 10 ms grid (900, 910, ..., 1010) with count == 1 each, never at 905/1005.
        for (std::int64_t t = 900; t <= 1010; t += 10)
        {
            CHECK_EQ(a_counts[t], 1);
        }
        CHECK_EQ(a_counts[905], 0);
        CHECK_EQ(a_counts[1005], 0);
        // C writes on 5 ms grid (including 905 and 1005 shared with B) with count == 1 each (no duplicates).
        for (std::int64_t t = 900; t <= 1015; t += 5)
        {
            CHECK_EQ(c_counts[t], 1);
        }
    }

    // Dither must never fire at t < first_step even if scenario starts at 0 ms while B starts at 805 ms.
    const Scenario early = read("vehicle_sil_scenario: 2\n"
                                "inputs:\n"
                                "  EcuA.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                                "  EcuB.level: { dither: { square: { amplitude: 2, period_ms: 40 } } }\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    set: { EcuA.level: 50, EcuB.level: 50 }\n"
                                "  - at_ms: 920\n"
                                "    expect: { EcuB.level: { ge: 40 } }\n",
                                two_ecu_catalog(10ms, 100ms));
    {
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_static(early);
        CHECK(run.status == ScenarioStatus::Passed);
        std::vector<std::int64_t> b_grid_req;
        for (const auto& entry : world.applied_log)
        {
            const std::int64_t req = ms_of(entry.requested_at);
            if (entry.peer == "EcuB" && req > 0 && req <= 920)
            {
                b_grid_req.push_back(req);
            }
        }
        // First step is 805 ms (set at 0 ms applies at 805 ms, dither grid fires at 805 and 905, never < 805).
        CHECK(b_grid_req == std::vector<std::int64_t>({805, 905}));
    }
}

TEST_CASE(scenario_first_step_unobserved_and_negative_never_fallback_to_zero)
{
    const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);

    // 1. Writing to an unobserved peer fails with scenario-write across set/ramp/wave/dither,
    //    both without stop_at and with stop_at (never silently falls back to 0).
    const std::vector<std::string> write_scenarios = {
        kHead + "  - at_ms: 0\n    set: { EcuB.level: 22 }\n",
        kHead + "  - at_ms: 0\n    ramp: { EcuB.level: { from: 0, to: 10, over_ms: 100 } }\n",
        kHead + "  - at_ms: 0\n    wave: { EcuB.level: { points: [[0, 0], [100, 10]] } }\n",
        kHead + "  - at_ms: 0\n    dither: { EcuB.level: none }\n",
    };
    for (const std::string& yaml : write_scenarios)
    {
        const Scenario s = read(yaml, cat);
        for (const std::optional<SimTime>& stop : {std::optional<SimTime>{}, std::optional<SimTime>{at(905ms)}})
        {
            OffsetWorld world;
            world.tick = 10ms;
            world.stop_at = stop;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            std::vector<EnginePeer> peers = world.make_peers(s);
            peers[0].first_step = std::nullopt;
            const ScenarioRun run = world.run_at(s, at(890ms), 3s, peers);
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[0].code == "scenario-write");
            CHECK(run.steps[0].message.find("no observed first step time") != std::string::npos);
            CHECK(world.issued_writes.empty());
        }
    }

    // 2. Negative first_step is rejected with scenario-write.
    {
        const Scenario s = read(kHead + "  - at_ms: 0\n    set: { EcuB.level: 22 }\n", cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuB", 100ms, at(805ms));
        std::vector<EnginePeer> peers = world.make_peers(s);
        peers[0].first_step = at(-5ms);
        const ScenarioRun run = world.run_at(s, at(890ms), 3s, peers);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].message.find("negative first step") != std::string::npos);
        CHECK(world.issued_writes.empty());
    }

    // 3. Read-only expect / wait_until on a peer with unobserved first_step is allowed and uses
    //    actual sample timestamps.
    {
        const Scenario ro = read(kHead + "  - wait_until: { EcuB.level: 0 }\n"
                                         "    timeout_ms: 200\n"
                                         "  - expect: { EcuB.level: 0 }\n",
                                 cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuB", 100ms, at(805ms));
        std::vector<EnginePeer> peers = world.make_peers(ro);
        peers[0].first_step = std::nullopt;
        const ScenarioRun run = world.run_at(ro, at(890ms), 3s, peers);
        CHECK(run.status == ScenarioStatus::Passed);
    }

    // 4. Unused / skipped-only participant with unobserved first_step does not fail.
    {
        ScenarioCatalog opt_cat = cat;
        opt_cat[1].not_in_variant = true;
        ScenarioContext ctx;
        ctx.variant = "small";
        const ScenarioRead r = read_scenario(kHead + "  - at_ms: 0\n"
                                                     "    set: { EcuA.level: 5 }\n"
                                                     "  - at_ms: 10\n"
                                                     "    set: { EcuB.level: 22 }\n",
                                             opt_cat, ctx);
        CHECK(r.scenario.has_value());
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        std::vector<EnginePeer> peers = world.make_peers(*r.scenario);
        const ScenarioRun run = world.run_at(*r.scenario, at(890ms), 3s, peers);
        CHECK(run.status == ScenarioStatus::Passed);
    }

    // 5. 3-arg scenario_fits_within_max_time(scenario, origin, peers).
    {
        const Scenario s = read(kHead + "  - at_ms: 0\n"
                                        "    set: { EcuB.level: 22 }\n",
                                cat);
        std::vector<EnginePeer> peers(1);
        peers[0].connected = true;
        peers[0].schema = model_variables();
        peers[0].first_step = std::nullopt;
        CHECK(!scenario_fits_within_max_time(s, at(900ms), peers));

        peers[0].first_step = at(-1ms);
        CHECK(!scenario_fits_within_max_time(s, at(900ms), peers));

        // Near kMaxMillis: at origin = kMaxMillis - 5 ms, f = 0 reflects to kMaxMillis (fits),
        // while f = 805 ms reflects to kMaxMillis + 5 ms (overflows -> false).
        const SimTime near_max = at(std::chrono::milliseconds(config::kMaxMillis - 5));
        peers[0].first_step = at(0ms);
        CHECK(scenario_fits_within_max_time(s, near_max, peers));
        peers[0].first_step = at(805ms);
        CHECK(!scenario_fits_within_max_time(s, near_max, peers));

        // Read-only scenario does not require first_step for read targets.
        const Scenario ro = read(kHead + "  - at_ms: 0\n"
                                         "    expect: { EcuB.level: 0 }\n",
                                 cat);
        peers[0].first_step = std::nullopt;
        CHECK(scenario_fits_within_max_time(ro, at(900ms), peers));
    }
}

TEST_CASE(scenario_first_step_parallel_wait_until_after_steps_and_runtime_overflow)
{
    const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);

    // 1. wait_until and hold_for_ms on B's 805 + 100k samples + after_steps duration invariance.
    {
        const Scenario s = read(kHead + "  - at_ms: 0\n"
                                        "    set: { EcuB.level: 30 }\n"
                                        "  - wait_until: { EcuB.level: 30 }\n"
                                        "    timeout_ms: 50\n"
                                        "  - after_steps: 1\n"
                                        "    set: { EcuB.level: 40 }\n"
                                        "  - expect: { EcuB.level: 30 }\n"
                                        "    hold_for_ms: 50\n",
                                cat);
        // after_steps: 1 on 100 ms ECU is a relative duration of 100 ms regardless of first_step.
        CHECK_EQ(s.steps[2].after_ms, std::int64_t{100});
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(s, at(890ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{905});
        // wait_until becomes true on B's 905 ms sample -> known at tick 910 ms -> end 920 ms.
        CHECK_EQ(ms_of(*run.steps[1].at), std::int64_t{905});
        CHECK_EQ(ms_of(*run.steps[1].end), std::int64_t{920});
        // after_steps: 1 schedules at 920 + 100 = 1020 ms -> B applies at 1105 ms.
        CHECK_EQ(ms_of(*run.steps[2].start), std::int64_t{1020});
        CHECK_EQ(ms_of(*run.steps[2].at), std::int64_t{1105});
    }

    // 2. Fixed parallel group with A(0 ms, 10 ms) and B(805 ms, 100 ms): passes with actual 905 ms
    //    applied_at and rejects forged 900 ms applied_at.
    {
        const Scenario par = read(kHead + "  - at_ms: 0\n"
                                          "    parallel:\n"
                                          "      branches:\n"
                                          "        - steps:\n"
                                          "            - set: { EcuA.level: 11 }\n"
                                          "        - steps:\n"
                                          "            - set: { EcuB.level: 22 }\n",
                                  cat);
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const ScenarioRun run = world.run_at(par, at(895ms));
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK_EQ(ms_of(*run.steps[0].at), std::int64_t{900});
            CHECK_EQ(ms_of(*run.steps[1].at), std::int64_t{905});
        }
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            world.on_query = [](std::uint64_t, SimTime, bool, std::optional<control::OperationResult>& op) {
                if (!op)
                {
                    return;
                }
                for (control::TargetResult& tr : op->targets)
                {
                    if (tr.peer == "EcuB" && tr.status == control::TargetStatus::Applied)
                    {
                        tr.applied_at = at(900ms);
                    }
                }
            };
            const ScenarioRun run = world.run_at(par, at(895ms));
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[1].code == "scenario-write");
            CHECK(run.steps[1].message.find("expected 905 ms") != std::string::npos);
        }
    }

    // 3. Runtime scenario-time-overflow near kMaxMillis for BOTH non-parallel and parallel steps
    //    when B(805 ms, 100 ms) reflects past kMaxMillis (kMaxMillis - 5 ms -> kMaxMillis + 5 ms).
    {
        const Scenario non_par = read(kHead + "  - at_ms: 0\n"
                                              "    set: { EcuB.level: 22 }\n",
                                      cat);
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuB", 100ms, at(805ms));
        const SimTime origin = at(std::chrono::milliseconds(config::kMaxMillis - 5));
        ScenarioEngine eng(non_par, 5ms, world, {}, nullptr, std::nullopt, std::nullopt, origin);
        eng.begin_at(origin - 5ms, world.make_peers(non_par));
        const ScenarioRun& run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-time-overflow");
        CHECK(world.issued_writes.empty());
    }
    {
        const Scenario par = read(kHead + "  - at_ms: 0\n"
                                          "    parallel:\n"
                                          "      branches:\n"
                                          "        - steps:\n"
                                          "            - set: { EcuB.level: 22 }\n"
                                          "        - steps:\n"
                                          "            - set: { EcuA.level: 11 }\n",
                                  cat);
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const SimTime origin = at(std::chrono::milliseconds(config::kMaxMillis - 5));
        ScenarioEngine eng(par, 5ms, world, {}, nullptr, std::nullopt, std::nullopt, origin);
        eng.begin_at(origin - 5ms, world.make_peers(par));
        const ScenarioRun& run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-time-overflow");
        CHECK(world.issued_writes.empty());
    }
}

TEST_CASE(scenario_first_step_parallel_runtime_conflict_and_adjacent_paths)
{
    const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);

    // 1. Offset cross-branch collision: origin 900 ms, tick 5 ms, EcuB period 100 ms.
    //    Branch 1 sets EcuB.level at rel 0 ms (abs 900 ms); Branch 2 sets EcuB.level at rel 5 ms (abs 905 ms).
    //    Under 0-origin (900 -> 900, 905 -> 1000) -> PASS.
    //    Under first_step = 805 ms (both reflect to 905 ms) -> scenario-parallel-conflict, 0 writes.
    {
        const Scenario s = read(kHead + "  - at_ms: 0\n"
                                        "    parallel:\n"
                                        "      branches:\n"
                                        "        - steps:\n"
                                        "            - set: { EcuB.level: 11 }\n"
                                        "        - steps:\n"
                                        "            - after_ms: 5\n"
                                        "              set: { EcuB.level: 22 }\n",
                                cat);
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(0ms));
            const ScenarioRun run = world.run_at(s, at(895ms));
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK(run.parallel_groups[0].status == StepStatus::Passed);
            const auto writes = world.write_times_for("EcuB", "level");
            CHECK_EQ(writes.size(), std::size_t{2});
            CHECK(writes[0] == TimePair(900, 900));
            CHECK(writes[1] == TimePair(905, 1000));
        }
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            ScenarioEngine eng(s, 5ms, world, {}, nullptr, std::nullopt, std::nullopt, at(900ms));
            eng.begin_at(at(895ms), world.make_peers(s));
            CHECK(eng.over());
            CHECK(world.issued_writes.empty());
            const ScenarioRun& run = eng.run();
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.code == "scenario-parallel-conflict");
            CHECK(run.message.find("905 ms") != std::string::npos);
            CHECK(run.message.find("805 ms") != std::string::npos);
            CHECK(run.parallel_groups[0].status == StepStatus::Failed);
            CHECK(!run.parallel_groups[0].origin.has_value());
            CHECK(run.steps[0].status == StepStatus::NotRun);
            CHECK(run.steps[1].status == StepStatus::NotRun);
            CHECK(!run.steps[0].issued);
            CHECK(!run.steps[1].issued);
            // Independent failure: superseded() and subsequent operations preserve Failed.
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().code == "scenario-parallel-conflict");
            CHECK(eng.tick(at(900ms)));
            CHECK(world.issued_writes.empty());
        }
    }

    // 2. Same written value across different branches (11 and 11 both reflecting to 905 ms) MUST reject.
    {
        const Scenario same_val = read(kHead + "  - at_ms: 0\n"
                                               "    parallel:\n"
                                               "      branches:\n"
                                               "        - steps:\n"
                                               "            - set: { EcuB.level: 11 }\n"
                                               "        - steps:\n"
                                               "            - after_ms: 5\n"
                                               "              set: { EcuB.level: 11 }\n",
                                       cat);
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(same_val, at(895ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-parallel-conflict");
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(world.issued_writes.empty());
    }

    // 3. Different variables on the same ECU (EcuB.level vs EcuB.ratio at 905 ms) MUST pass.
    {
        const Scenario diff_var = read(kHead + "  - at_ms: 0\n"
                                               "    parallel:\n"
                                               "      branches:\n"
                                               "        - steps:\n"
                                               "            - set: { EcuB.level: 11 }\n"
                                               "        - steps:\n"
                                               "            - after_ms: 5\n"
                                               "              set: { EcuB.ratio: 0.5 }\n",
                                       cat);
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(diff_var, at(895ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK_EQ(world.write_times_for("EcuB", "level").size(), std::size_t{1});
        CHECK_EQ(world.write_times_for("EcuB", "ratio").size(), std::size_t{1});
        CHECK(world.write_times_for("EcuB", "level")[0] == TimePair(900, 905));
        CHECK(world.write_times_for("EcuB", "ratio")[0] == TimePair(905, 905));
    }

    // 4. Serial writes within the SAME branch (0 ms and after_ms: 5) MUST pass.
    {
        const Scenario same_branch = read(kHead + "  - at_ms: 0\n"
                                                  "    parallel:\n"
                                                  "      branches:\n"
                                                  "        - steps:\n"
                                                  "            - set: { EcuB.level: 11 }\n"
                                                  "            - after_ms: 5\n"
                                                  "              set: { EcuB.level: 22 }\n",
                                          cat);
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(same_branch, at(895ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK_EQ(world.write_times_for("EcuB", "level").size(), std::size_t{2});
    }

    // 5. Non-conflicting separate branches with first_step = 805 ms (0 ms -> 905 ms, 6 ms -> 1005 ms) MUST pass.
    {
        const Scenario disjoint = read(kHead + "  - at_ms: 0\n"
                                               "    parallel:\n"
                                               "      branches:\n"
                                               "        - steps:\n"
                                               "            - set: { EcuB.level: 11 }\n"
                                               "        - steps:\n"
                                               "            - after_ms: 6\n"
                                               "              set: { EcuB.level: 22 }\n",
                                       cat);
        OffsetWorld world;
        world.tick = 1ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(disjoint, at(899ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        const auto writes = world.write_times_for("EcuB", "level");
        CHECK_EQ(writes.size(), std::size_t{2});
        CHECK(writes[0] == TimePair(900, 905));
        CHECK(writes[1] == TimePair(906, 1005));
    }

    // 6. t < f cross-branch collision (both reflect to f = 805 ms) rejects with 0 writes;
    //    t < f vs f + 1 (805 ms vs 905 ms) passes.
    {
        const Scenario pre_f_collide = read(kHead + "  - at_ms: 0\n"
                                                    "    parallel:\n"
                                                    "      branches:\n"
                                                    "        - steps:\n"
                                                    "            - set: { EcuB.level: 11 }\n"
                                                    "        - steps:\n"
                                                    "            - after_ms: 500\n"
                                                    "              set: { EcuB.level: 22 }\n",
                                            cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_static(pre_f_collide);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-parallel-conflict");
        CHECK(run.message.find("805 ms") != std::string::npos);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(world.issued_writes.empty());
    }
    {
        const Scenario pre_f_safe = read(kHead + "  - at_ms: 0\n"
                                                 "    parallel:\n"
                                                 "      branches:\n"
                                                 "        - steps:\n"
                                                 "            - set: { EcuB.level: 11 }\n"
                                                 "        - steps:\n"
                                                 "            - after_ms: 806\n"
                                                 "              set: { EcuB.level: 22 }\n",
                                         cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_static(pre_f_safe);
        CHECK(run.status == ScenarioStatus::Passed);
        const auto writes = world.write_times_for("EcuB", "level");
        CHECK_EQ(writes.size(), std::size_t{2});
        CHECK(writes[0] == TimePair(0, 805));
        CHECK(writes[1] == TimePair(806, 905));
    }

    // 7. Adjacent path 1: parallel AFTER wait_until (dynamic runtime G).
    //    7a. Colliding when G < f (both branches reflect to f = 805 ms) with prior passed and later not_run steps.
    {
        const Scenario post_wait_pre_f = read(kHead + "  - at_ms: 0\n"
                                                      "    set: { EcuA.level: 1 }\n"
                                                      "  - wait_until: { EcuA.level: 1 }\n"
                                                      "    timeout_ms: 100\n"
                                                      "  - parallel:\n"
                                                      "      branches:\n"
                                                      "        - steps:\n"
                                                      "            - set: { EcuB.level: 11 }\n"
                                                      "        - steps:\n"
                                                      "            - after_ms: 100\n"
                                                      "              set: { EcuB.level: 22 }\n"
                                                      "  - after_ms: 10\n"
                                                      "    set: { EcuA.level: 2 }\n",
                                              cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_static(post_wait_pre_f);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-parallel-conflict");
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.steps[2].status == StepStatus::NotRun);
        CHECK(run.steps[3].status == StepStatus::NotRun);
        CHECK(run.steps[4].status == StepStatus::NotRun);
        CHECK(world.write_times_for("EcuB", "level").empty());
        CHECK_EQ(world.write_times_for("EcuA", "level").size(), std::size_t{1});
    }
    //    7b. Colliding after wait_until when G > f (controller_step == 100 ms passes 0-origin parse check,
    //        but first_step = 805 ms makes G + 0 and G + 5 both reflect to 1005 ms).
    {
        ScenarioContext ctx;
        ctx.controller_step = 100ms;
        const ScenarioRead r = read_scenario(kHead + "  - at_ms: 0\n"
                                                     "    set: { EcuA.level: 1 }\n"
                                                     "  - wait_until: { EcuA.level: 1 }\n"
                                                     "    timeout_ms: 200\n"
                                                     "  - parallel:\n"
                                                     "      branches:\n"
                                                     "        - steps:\n"
                                                     "            - set: { EcuB.level: 11 }\n"
                                                     "        - steps:\n"
                                                     "            - after_ms: 5\n"
                                                     "              set: { EcuB.level: 22 }\n",
                                             cat, ctx);
        CHECK(r.scenario.has_value());
        OffsetWorld world;
        world.tick = 100ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        // origin = 900 ms; EcuA sets 1 at 900 ms -> wait_until observes at tick(1000 ms) -> G = 1100 ms -> both 1100 & 1105 reflect to 1105 ms.
        const ScenarioRun run = world.run_at(*r.scenario, at(800ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-parallel-conflict");
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(world.write_times_for("EcuB", "level").empty());
    }
    //    7c. Non-colliding parallel after wait_until passes.
    {
        const Scenario post_wait_ok = read(kHead + "  - at_ms: 0\n"
                                                   "    set: { EcuA.level: 1 }\n"
                                                   "  - wait_until: { EcuA.level: 1 }\n"
                                                   "    timeout_ms: 100\n"
                                                   "  - parallel:\n"
                                                   "      branches:\n"
                                                   "        - steps:\n"
                                                   "            - set: { EcuB.level: 11 }\n"
                                                   "        - steps:\n"
                                                   "            - after_ms: 100\n"
                                                   "              set: { EcuB.level: 22 }\n",
                                           cat);
        OffsetWorld world;
        world.tick = 10ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(post_wait_ok, at(890ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        const auto writes = world.write_times_for("EcuB", "level");
        CHECK_EQ(writes.size(), std::size_t{2});
        CHECK(writes[0].second != writes[1].second);
    }

    // 8. Adjacent path 2: motion (ramp / wave / CSV points) inside parallel branches.
    //    At origin = 900 ms, first_step = 805 ms, P = 100 ms:
    //    motion [0, 100 ms] -> abs [900, 1000 ms] reflects to {905, 1005};
    //    Branch 2 set at 105 ms -> abs 1005 ms reflects to 1005 ms (collides!) while 0-origin had 100 vs 200 (safe!).
    //    Branch 2 set at 106 ms -> abs 1006 ms reflects to 1105 ms -> PASS.
    {
        const ScenarioContext csv_ctx = with_files({{"curve.csv", "ms,value\n0,10\n100,50\n"}});
        const std::vector<std::pair<std::string, ScenarioContext>> motions = {
            {"            - ramp: { EcuB.level: { from: 10, to: 50, over_ms: 100 } }\n", {}},
            {"            - wave: { EcuB.level: { points: [[0, 10], [100, 50]] } }\n", {}},
            {"            - wave: { EcuB.level: { points: { file: curve.csv, value: value, time: ms } } }\n", csv_ctx},
        };
        for (const auto& [branch1_yaml, ctx] : motions)
        {
            const ScenarioRead r_collide = read_scenario(
                kHead + "  - at_ms: 0\n"
                        "    parallel:\n"
                        "      branches:\n"
                        "        - steps:\n" +
                    branch1_yaml +
                    "        - steps:\n"
                    "            - after_ms: 105\n"
                    "              set: { EcuB.level: 99 }\n",
                cat, ctx);
            CHECK(r_collide.scenario.has_value());
            {
                OffsetWorld world;
                world.tick = 5ms;
                world.add_ecu("EcuA", 10ms, at(0ms));
                world.add_ecu("EcuB", 100ms, at(805ms));
                const ScenarioRun run = world.run_at(*r_collide.scenario, at(895ms));
                CHECK(run.status == ScenarioStatus::Failed);
                CHECK(run.code == "scenario-parallel-conflict");
                CHECK(run.parallel_groups[0].status == StepStatus::Failed);
                CHECK(world.issued_writes.empty());
            }

            const ScenarioRead r_safe = read_scenario(
                kHead + "  - at_ms: 0\n"
                        "    parallel:\n"
                        "      branches:\n"
                        "        - steps:\n" +
                    branch1_yaml +
                    "        - steps:\n"
                    "            - after_ms: 106\n"
                    "              set: { EcuB.level: 99 }\n",
                cat, ctx);
            CHECK(r_safe.scenario.has_value());
            {
                OffsetWorld world;
                world.tick = 1ms;
                world.add_ecu("EcuA", 10ms, at(0ms));
                world.add_ecu("EcuB", 100ms, at(805ms));
                const ScenarioRun run = world.run_at(*r_safe.scenario, at(899ms));
                CHECK(run.status == ScenarioStatus::Passed);
                CHECK(run.parallel_groups[0].status == StepStatus::Passed);
            }
        }
    }

    // 9. Adjacent path 3: skipped branch leaves are excluded from conflict detection, and steps
    //    before a failing parallel group preserve Passed while steps after remain NotRun.
    {
        ScenarioCatalog skip_cat = cat;
        skip_cat[1].absent = {"boost"};
        ScenarioContext ctx;
        ctx.variant = "small";
        const ScenarioRead r = read_scenario(
            kHead + "  - at_ms: 0\n"
                    "    parallel:\n"
                    "      branches:\n"
                    "        - steps:\n"
                    "            - set: { EcuB.level: 11, EcuB.boost: 1 }\n" // mixed absent -> skipped leaf
                    "        - steps:\n"
                    "            - after_ms: 5\n"
                    "              set: { EcuB.level: 22 }\n",
            skip_cat, ctx);
        CHECK(r.scenario.has_value());
        CHECK(!r.scenario->steps[0].skipped.empty());
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(*r.scenario, at(895ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Skipped);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK_EQ(world.write_times_for("EcuB", "level").size(), std::size_t{1});
    }
    {
        const Scenario sandwich = read(kHead + "  - at_ms: 0\n"
                                               "    set: { EcuA.level: 7 }\n"
                                               "  - after_ms: 100\n"
                                               "    parallel:\n"
                                               "      branches:\n"
                                               "        - steps:\n"
                                               "            - set: { EcuB.level: 11 }\n"
                                               "        - steps:\n"
                                               "            - after_ms: 5\n"
                                               "              set: { EcuB.level: 22 }\n"
                                               "  - after_ms: 10\n"
                                               "    set: { EcuA.level: 9 }\n",
                                       cat);
        // At origin = 800 ms: step 0 sets EcuA at 800 ms (passes at 800 ms); parallel opens at G = 900 ms
        // where EcuB(805 ms, 100 ms) collides on 905 ms -> step 0 Passed, parallel Failed (0 EcuB writes),
        // step 3 (after parallel) NotRun!
        OffsetWorld world;
        world.tick = 5ms;
        world.add_ecu("EcuA", 10ms, at(0ms));
        world.add_ecu("EcuB", 100ms, at(805ms));
        const ScenarioRun run = world.run_at(sandwich, at(795ms));
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-parallel-conflict");
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(run.steps[2].status == StepStatus::NotRun);
        CHECK(run.steps[3].status == StepStatus::NotRun);
        CHECK_EQ(world.write_times_for("EcuA", "level").size(), std::size_t{1});
        CHECK(world.write_times_for("EcuB", "level").empty());
    }

    // 10. Ordering checks: unobserved first_step / disconnected peer -> scenario-write (never silent 0);
    //     stop_at_ aligns with applies_before_stop; scenario-time-overflow takes precedence over conflict.
    {
        const Scenario colliding = read(kHead + "  - at_ms: 0\n"
                                                "    parallel:\n"
                                                "      branches:\n"
                                                "        - steps:\n"
                                                "            - set: { EcuB.level: 11 }\n"
                                                "        - steps:\n"
                                                "            - after_ms: 5\n"
                                                "              set: { EcuB.level: 22 }\n",
                                        cat);
        // 10a. Unobserved first_step -> scenario-write, 0 writes.
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            std::vector<EnginePeer> peers = world.make_peers(colliding);
            peers[0].first_step = std::nullopt;
            const ScenarioRun run = world.run_at(colliding, at(895ms), 3s, peers);
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.code.empty());
            CHECK(run.steps[0].code == "scenario-write");
            CHECK(run.steps[0].message.find("no observed first step time") != std::string::npos);
            CHECK(world.issued_writes.empty());
        }
        // 10b. Disconnected peer with known first_step = 805 ms -> scenario-write, 0 writes.
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            std::vector<EnginePeer> peers(colliding.participants.size());
            peers[0].connected = false;
            peers[0].first_step = at(805ms);
            const ScenarioRun run = world.run_at(colliding, at(895ms), 3s, peers);
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.code.empty());
            CHECK(run.steps[0].code == "scenario-write");
            CHECK(world.issued_writes.empty());
        }
        // 10c. stop_at_ == 905 ms (neither write applies before stop) -> Incomplete, 0 writes;
        //      stop_at_ == 906 ms (both apply at 905 ms < 906 ms) -> scenario-parallel-conflict, 0 writes.
        {
            OffsetWorld world;
            world.tick = 1ms;
            world.stop_at = at(905ms);
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const ScenarioRun run = world.run_at(colliding, at(899ms));
            CHECK(run.status == ScenarioStatus::Incomplete);
            CHECK(world.issued_writes.empty());
        }
        {
            OffsetWorld world;
            world.tick = 1ms;
            world.stop_at = at(906ms);
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const ScenarioRun run = world.run_at(colliding, at(899ms));
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.code == "scenario-parallel-conflict");
            CHECK(world.issued_writes.empty());
        }
        // 10d. Overflow near kMaxMillis precedes conflict detection -> scenario-time-overflow, 0 writes.
        {
            OffsetWorld world;
            world.tick = 5ms;
            world.add_ecu("EcuA", 10ms, at(0ms));
            world.add_ecu("EcuB", 100ms, at(805ms));
            const SimTime near_max = at(std::chrono::milliseconds(config::kMaxMillis - 5));
            ScenarioEngine eng(colliding, 5ms, world, {}, nullptr, std::nullopt, std::nullopt, near_max);
            eng.begin_at(near_max - 5ms, world.make_peers(colliding));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().code == "scenario-time-overflow");
            CHECK(world.issued_writes.empty());
        }
    }
}

TEST_CASE(scenario_aligned_origin_crt_non_coincident_unobserved_and_bounds)
{
    const auto make_peers = [](std::initializer_list<std::optional<SimTime>> first_steps) {
        std::vector<EnginePeer> peers;
        for (const std::optional<SimTime>& fs : first_steps)
        {
            EnginePeer p;
            p.connected = true;
            p.schema = model_variables();
            p.first_step = fs;
            peers.push_back(std::move(p));
        }
        return peers;
    };

    // 1. 0-origin LCM preservation across multi-rate ECUs (10 ms and 20 ms with 5 ms controller step).
    {
        const ScenarioCatalog cat = two_ecu_catalog(10ms, 20ms);
        const Scenario s = read(kHead + "  - at_ms: 0\n"
                                        "    set: { EcuA.level: 1, EcuB.level: 2 }\n",
                                cat);
        const auto peers = make_peers({at(0ms), at(0ms)});
        CHECK(scenario_aligned_origin(s, 5ms, at(10ms), peers) == std::optional<SimTime>(at(20ms)));
        CHECK(scenario_aligned_origin(s, 5ms, at(20ms), peers) == std::optional<SimTime>(at(20ms)));
        CHECK(scenario_aligned_origin(s, 5ms, at(25ms), peers) == std::optional<SimTime>(at(40ms)));
    }

    // 2. Single offset peer EcuB (first_step = 805 ms, step = 100 ms):
    //    - controller step = 5 ms admits common step 905 ms for min_origin = 895 ms (and 905 ms for 905 ms);
    //    - controller step = 10 ms has no common step (0 mod 10 != 5 mod 10) -> returns min_origin immediately.
    {
        const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);
        const Scenario only_b = read(kHead + "  - at_ms: 0\n"
                                             "    set: { EcuB.level: 22 }\n",
                                     cat);
        const auto peers_b = make_peers({at(805ms)});
        CHECK(scenario_aligned_origin(only_b, 5ms, at(895ms), peers_b) == std::optional<SimTime>(at(905ms)));
        CHECK(scenario_aligned_origin(only_b, 5ms, at(905ms), peers_b) == std::optional<SimTime>(at(905ms)));
        CHECK(scenario_aligned_origin(only_b, 10ms, at(900ms), peers_b) == std::optional<SimTime>(at(900ms)));
        // When min_origin < first_step, aligned common step is >= first_step (805 ms).
        CHECK(scenario_aligned_origin(only_b, 5ms, at(100ms), peers_b) == std::optional<SimTime>(at(805ms)));
    }

    // 3. Coincident multi-rate offset peers: EcuA (5 + 15k) and EcuB (10 + 20k) under step = 5 ms
    //    first coincide at 50 ms (5 + 3*15 == 10 + 2*20 == 50).
    {
        const ScenarioCatalog cat = two_ecu_catalog(15ms, 20ms);
        const Scenario both = read(kHead + "  - at_ms: 0\n"
                                           "    set: { EcuA.level: 1, EcuB.level: 2 }\n",
                                   cat);
        const auto peers = make_peers({at(5ms), at(10ms)});
        CHECK(scenario_aligned_origin(both, 5ms, at(10ms), peers) == std::optional<SimTime>(at(50ms)));
        CHECK(scenario_aligned_origin(both, 5ms, at(55ms), peers) == std::optional<SimTime>(at(110ms)));
    }

    // 4. Non-coincident peers EcuA (0 + 10k) and EcuB (805 + 100k): gcd(10, 100) = 10 does not divide 805.
    //    MUST return min_origin immediately (both for step = 5 ms and step = 10 ms), never hanging or waiting for 100k.
    {
        const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);
        const Scenario both = read(kHead + "  - at_ms: 0\n"
                                           "    set: { EcuA.level: 1, EcuB.level: 2 }\n",
                                   cat);
        const auto peers = make_peers({at(0ms), at(805ms)});
        CHECK(scenario_aligned_origin(both, 5ms, at(900ms), peers) == std::optional<SimTime>(at(900ms)));
        CHECK(scenario_aligned_origin(both, 5ms, at(895ms), peers) == std::optional<SimTime>(at(895ms)));
        CHECK(scenario_aligned_origin(both, 10ms, at(900ms), peers) == std::optional<SimTime>(at(900ms)));
    }

    // 5. Unobserved active peer (first_step == std::nullopt) returns min_origin immediately;
    //    inactive (skipped-only) unobserved peer does NOT block alignment of active peers.
    {
        const ScenarioCatalog cat = two_ecu_catalog(10ms, 100ms);
        const Scenario both = read(kHead + "  - at_ms: 0\n"
                                           "    expect: { EcuA.level: 0, EcuB.level: 0 }\n",
                                   cat);
        CHECK(scenario_aligned_origin(both, 5ms, at(895ms), make_peers({at(0ms), std::nullopt})) ==
              std::optional<SimTime>(at(895ms)));
        CHECK(scenario_aligned_origin(both, 5ms, at(895ms), make_peers({at(0ms), at(-5ms)})) ==
              std::optional<SimTime>(at(895ms)));

        ScenarioCatalog opt_cat = cat;
        opt_cat[1].not_in_variant = true;
        ScenarioContext ctx;
        ctx.variant = "small";
        const ScenarioRead r = read_scenario(kHead + "  - at_ms: 0\n"
                                                     "    set: { EcuA.level: 5 }\n"
                                                     "  - at_ms: 10\n"
                                                     "    set: { EcuB.level: 22 }\n",
                                             opt_cat, ctx);
        CHECK(r.scenario.has_value());
        // EcuB is skipped-only -> only EcuA (0 + 10k) is active -> aligns 895 ms -> 900 ms.
        CHECK(scenario_aligned_origin(*r.scenario, 5ms, at(895ms), make_peers({at(0ms), std::nullopt})) ==
              std::optional<SimTime>(at(900ms)));
    }

    // 6. LCM exceeding config::kMaxMillis returns min_origin immediately without 64-bit overflow.
    {
        const ScenarioCatalog big_cat = two_ecu_catalog(std::chrono::milliseconds(1'000'003),
                                                        std::chrono::milliseconds(1'000'033));
        const Scenario big = read(kHead + "  - at_ms: 0\n"
                                          "    set: { EcuA.level: 1, EcuB.level: 2 }\n",
                                  big_cat);
        const auto peers = make_peers({at(0ms), at(0ms)});
        CHECK(scenario_aligned_origin(big, 1ms, at(10ms), peers) == std::optional<SimTime>(at(10ms)));
    }

    // 7. Exact boundary vs overflow near config::kMaxMillis, and invalid inputs.
    {
        const ScenarioCatalog cat = two_ecu_catalog(30ms, 100ms);
        const Scenario only_a = read(kHead + "  - at_ms: 0\n"
                                             "    set: { EcuA.level: 1 }\n",
                                     cat);
        const Scenario only_b = read(kHead + "  - at_ms: 0\n"
                                             "    set: { EcuB.level: 2 }\n",
                                     cat);
        const SimTime kMax = at(std::chrono::milliseconds(config::kMaxMillis));

        // 0-origin exact boundary (kMaxMillis - 10 is divisible by 30: (10^12 - 10) % 30 == 0).
        CHECK(scenario_aligned_origin(only_a, 5ms, kMax - 10ms, make_peers({at(0ms)})) ==
              std::optional<SimTime>(kMax - 10ms));
        // 0-origin aligned step exceeds kMaxMillis -> nullopt (overflow).
        CHECK(!scenario_aligned_origin(only_a, 5ms, kMax - 5ms, make_peers({at(0ms)})).has_value());

        // Offset peer B (805 + 100k): exact boundary at kMaxMillis - 95 ms is allowed;
        // min_origin = kMaxMillis - 90 ms would align to kMaxMillis + 5 ms -> nullopt (overflow).
        CHECK(scenario_aligned_origin(only_b, 5ms, kMax - 100ms, make_peers({at(805ms)})) ==
              std::optional<SimTime>(kMax - 95ms));
        CHECK(scenario_aligned_origin(only_b, 5ms, kMax - 95ms, make_peers({at(805ms)})) ==
              std::optional<SimTime>(kMax - 95ms));
        CHECK(!scenario_aligned_origin(only_b, 5ms, kMax - 90ms, make_peers({at(805ms)})).has_value());

        // Exact kMaxMillis on 0-origin 100 ms peer is allowed; kMaxMillis + 1 ms -> nullopt.
        CHECK(scenario_aligned_origin(only_b, 5ms, kMax, make_peers({at(0ms)})) == std::optional<SimTime>(kMax));
        CHECK(!scenario_aligned_origin(only_b, 5ms, kMax + 1ms, make_peers({at(0ms)})).has_value());
        CHECK(!scenario_aligned_origin(only_b, 0ms, at(10ms), make_peers({at(0ms)})).has_value());
        CHECK(!scenario_aligned_origin(only_b, 5ms, at(-1ms), make_peers({at(0ms)})).has_value());
    }
}
