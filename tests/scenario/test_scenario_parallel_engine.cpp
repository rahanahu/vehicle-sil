// SPDX-License-Identifier: MIT
//
// Unit tests for B4 fixed-time parallel execution (Plan A), simplified parent result management
// (Plan C), strict parallel write verification, Owner Decision 2B (zero post-failure queries and
// immediate pending release), and legacy sequential preservation in ScenarioEngine.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

/// Simple linear ramp Waveform for constructing Scenario structs directly in C++ tests.
class LinearRamp final : public Waveform
{
public:
    LinearRamp(double to, std::int64_t length_ms) : to_(to), length_ns_(length_ms * 1'000'000LL) {}

    double value(SimDuration t, double base) const override
    {
        if (length_ns_ <= 0)
        {
            return to_;
        }
        const double frac = static_cast<double>(t.count()) / static_cast<double>(length_ns_);
        return base + (to_ - base) * frac;
    }

    double end(double) const override { return to_; }

private:
    double to_;
    std::int64_t length_ns_;
};

/// Constant offset overlay Waveform for dither + parallel tests.
class ConstDither final : public Waveform
{
public:
    explicit ConstDither(double offset) : offset_(offset) {}
    double value(SimDuration, double) const override { return offset_; }
    double end(double) const override { return offset_; }
    bool uses_base() const override { return false; }

private:
    double offset_;
};

/// Programmable ScenarioPort that populates `OperationResult::request` like Hub, tracks exact
/// write/result/wait_done call counts, and supports injecting arbitrary TargetResult anomalies.
class SpyPort final : public ScenarioPort
{
public:
    struct SentRecord
    {
        std::uint64_t ticket = 0;
        SimTime at{};
        std::vector<control::PeerWrite> writes{};
    };

    std::vector<SentRecord> sent;
    std::map<std::uint64_t, control::OperationResult> results;
    std::map<std::string, SimDuration> peer_steps;
    std::function<void(std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime, control::OperationResult&)>
        on_write;
    std::function<void(std::uint64_t ticket, std::optional<control::OperationResult>&)> on_result;
    std::function<void()> on_settle;
    std::size_t settle_calls = 0;
    std::size_t result_calls = 0;
    std::size_t wait_done_calls = 0;
    bool populate_request = true;

    SimTime expected_apply_at(const std::string& peer, SimTime at) const
    {
        const auto it = peer_steps.find(peer);
        if (it == peer_steps.end() || it->second <= SimDuration::zero())
        {
            return at;
        }
        const std::int64_t p = it->second.count();
        const std::int64_t rem = to_ns(at) % p;
        return at + SimDuration(rem == 0 ? 0 : p - rem);
    }

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
    {
        const std::uint64_t ticket = ++next_ticket_;
        control::OperationResult op;
        op.seq = ticket;
        if (populate_request)
        {
            op.request.writes = writes;
            op.request.at = at;
        }
        for (const auto& w : writes)
        {
            auto it = std::find_if(op.targets.begin(), op.targets.end(),
                                   [&w](const control::TargetResult& t) { return t.peer == w.peer; });
            if (it == op.targets.end())
            {
                control::TargetResult tr;
                tr.peer = w.peer;
                tr.status = control::TargetStatus::Queued;
                op.targets.push_back(std::move(tr));
            }
        }
        if (on_write)
        {
            on_write(ticket, writes, at, op);
        }
        results[ticket] = std::move(op);
        sent.push_back(SentRecord{ticket, at, std::move(writes)});
        return ticket;
    }

    void settle() override
    {
        ++settle_calls;
        if (on_settle)
        {
            on_settle();
        }
    }

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        ++result_calls;
        const auto it = results.find(ticket);
        std::optional<control::OperationResult> out =
            it == results.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
        if (on_result)
        {
            on_result(ticket, out);
        }
        return out;
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override
    {
        ++wait_done_calls;
        const auto it = results.find(ticket);
        std::optional<control::OperationResult> out =
            it == results.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
        if (on_result)
        {
            on_result(ticket, out);
        }
        return out;
    }

    /// Transitions all Queued targets whose expected ECU apply step is <= `p` to Applied.
    void apply_due(SimTime p)
    {
        for (const SentRecord& rec : sent)
        {
            auto it = results.find(rec.ticket);
            if (it == results.end())
            {
                continue;
            }
            for (control::TargetResult& tr : it->second.targets)
            {
                if (tr.status != control::TargetStatus::Queued)
                {
                    continue;
                }
                const SimTime due = expected_apply_at(tr.peer, rec.at);
                if (due <= p)
                {
                    std::uint32_t count = 0;
                    for (const auto& w : rec.writes)
                    {
                        if (w.peer == tr.peer)
                        {
                            ++count;
                        }
                    }
                    tr.status = control::TargetStatus::Applied;
                    tr.applied_at = due;
                    tr.applied_writes = count;
                }
            }
        }
    }

    std::size_t peer_write_count(std::uint64_t ticket, const std::string& peer) const
    {
        for (const SentRecord& rec : sent)
        {
            if (rec.ticket == ticket)
            {
                std::size_t n = 0;
                for (const auto& w : rec.writes)
                {
                    if (w.peer == peer)
                    {
                        ++n;
                    }
                }
                return n;
            }
        }
        return 0;
    }

private:
    std::uint64_t next_ticket_ = 0;
};

struct ScenarioBuilder
{
    Scenario s;

    std::size_t add_participant(std::string name, SimDuration step)
    {
        const std::size_t idx = s.participants.size();
        s.participants.push_back(ScenarioParticipant{std::move(name), step});
        return idx;
    }

    std::size_t add_var(std::size_t participant, std::string name, control::ValueType type)
    {
        const std::size_t idx = s.variables.size();
        ScenarioVariable v;
        v.participant = participant;
        v.name = name;
        v.source = name;
        v.type = type;
        v.text = s.participants[participant].name + "." + name;
        s.variables.push_back(std::move(v));
        return idx;
    }

    std::vector<EnginePeer> connected_peers() const
    {
        std::vector<EnginePeer> peers(s.participants.size());
        for (std::size_t i = 0; i < s.participants.size(); ++i)
        {
            peers[i].connected = true;
        }
        for (const ScenarioVariable& v : s.variables)
        {
            control::VariableInfo info;
            info.name = v.name;
            info.type = v.type;
            info.causality = control::Causality::Input;
            info.items = v.items;
            peers[v.participant].schema.push_back(std::move(info));
        }
        return peers;
    }

    static ScenarioStep make_set(std::size_t line, std::vector<ScenarioWrite> writes, std::int64_t after_ms = 0,
                                 std::optional<std::int64_t> at_ms = std::nullopt)
    {
        ScenarioStep st;
        st.kind = StepKind::Set;
        st.line = line;
        st.at_ms = at_ms;
        st.after_ms = after_ms;
        st.writes = std::move(writes);
        st.text = "set@" + std::to_string(line);
        return st;
    }

    static ScenarioStep make_ramp(std::size_t line, std::size_t var, std::optional<double> from, double to,
                                  std::int64_t length_ms, std::int64_t after_ms = 0)
    {
        ScenarioStep st;
        st.kind = StepKind::Ramp;
        st.line = line;
        st.after_ms = after_ms;
        ScenarioMotion m;
        m.variable = var;
        m.shape = std::make_shared<LinearRamp>(to, length_ms);
        m.length_ms = length_ms;
        m.base = from;
        m.hint = "give from";
        m.text = "ramp";
        m.line = line;
        st.motions.push_back(std::move(m));
        st.text = "ramp@" + std::to_string(line);
        return st;
    }

    static ScenarioStep make_skipped(std::size_t line, std::int64_t skipped_ms, std::int64_t after_ms = 0)
    {
        ScenarioStep st;
        st.kind = StepKind::Ramp;
        st.line = line;
        st.after_ms = after_ms;
        st.skipped = "absent in config";
        st.skipped_ms = skipped_ms;
        st.text = "skipped@" + std::to_string(line);
        return st;
    }

    struct BranchSpec
    {
        std::vector<std::pair<std::int64_t, ScenarioStep>> leaves; // (offset_ms, step)
    };

    std::size_t add_parallel_group(std::size_t line, std::int64_t length_ms, std::vector<BranchSpec> branches,
                                   std::int64_t after_ms = 0, std::optional<std::int64_t> at_ms = std::nullopt,
                                   std::string name = {})
    {
        ScenarioParallelGroup grp;
        grp.name = std::move(name);
        grp.line = line;
        grp.at_ms = at_ms;
        grp.after_ms = after_ms;
        grp.first_step = s.steps.size();
        grp.length_ms = length_ms;
        for (BranchSpec& b : branches)
        {
            grp.branch_first_steps.push_back(s.steps.size());
            for (auto& [offset_ms, leaf] : b.leaves)
            {
                const std::size_t leaf_idx = s.steps.size();
                s.steps.push_back(std::move(leaf));
                grp.start_order.push_back(ParallelStartEntry{offset_ms, leaf_idx});
            }
        }
        grp.step_count = s.steps.size() - grp.first_step;
        std::stable_sort(grp.start_order.begin(), grp.start_order.end(),
                         [](const ParallelStartEntry& a, const ParallelStartEntry& b) {
                             return a.offset_ms != b.offset_ms ? a.offset_ms < b.offset_ms
                                                               : a.leaf_index < b.leaf_index;
                         });
        const std::size_t gi = s.parallel_groups.size();
        s.parallel_groups.push_back(std::move(grp));
        return gi;
    }
};

ScenarioRun run_with_spy(const Scenario& s, SimDuration tick, SpyPort& port,
                         const std::vector<EnginePeer>& peers, SimDuration limit,
                         std::optional<SimTime> stop_at = std::nullopt,
                         TimelineRecord* record = nullptr,
                         std::optional<std::chrono::milliseconds> record_after_fail = std::nullopt)
{
    for (const auto& p : s.participants)
    {
        port.peer_steps[p.name] = p.step;
    }
    ScenarioEngine engine(s, tick, port, {}, record, stop_at, record_after_fail);
    engine.begin(peers);
    for (SimTime p{}; !engine.over() && p <= at(limit); p += tick)
    {
        port.apply_due(p);
        if (stop_at && p >= *stop_at)
        {
            engine.stopped_at(p);
            break;
        }
        if (engine.tick(p))
        {
            break;
        }
    }
    if (!engine.over())
    {
        engine.cut_short();
    }
    return engine.run();
}

} // namespace

TEST_CASE(scenario_parallel_helpers_not_run_max_nominal_align_and_fits)
{
    // Plan C size sanity check: ScenarioStepRun stays lean (no parent duplication or per-step counters).
    CHECK(sizeof(ScenarioStepRun) <= 616);
    CHECK(sizeof(ScenarioRun) <= 512);

    ScenarioBuilder b;
    const std::size_t p_joy = b.add_participant("Joystick", 10ms);
    const std::size_t p_body = b.add_participant("Body", 10ms);
    const std::size_t p_skip = b.add_participant("Unused", 7ms);
    (void)p_skip;
    const std::size_t v_x = b.add_var(p_joy, "X", control::ValueType::Real);
    const std::size_t v_y = b.add_var(p_joy, "Y", control::ValueType::Real);
    const std::size_t v_sw = b.add_var(p_body, "switch", control::ValueType::Bool);
    const std::size_t v_done = b.add_var(p_body, "complete", control::ValueType::Bool);

    b.add_parallel_group(
        10, 3000,
        {
            {{{0, ScenarioBuilder::make_ramp(11, v_x, 0.0, 100.0, 1000)},
              {1000, ScenarioBuilder::make_set(12, {ScenarioWrite{v_x, control::Value{0.0}}})}}},
            {{{0, ScenarioBuilder::make_ramp(13, v_y, 0.0, 80.0, 3000)}}},
            {{{500, ScenarioBuilder::make_set(14, {ScenarioWrite{v_sw, control::Value{true}}})}}},
        },
        0, std::nullopt, "compound");
    b.s.steps.push_back(ScenarioBuilder::make_set(20, {ScenarioWrite{v_done, control::Value{true}}}, 100));

    // scenario_not_run populates parallel_groups and 1-based ParallelLeafRef.
    const ScenarioRun init = scenario_not_run(b.s);
    CHECK_EQ(init.parallel_groups.size(), 1U);
    CHECK_EQ(init.parallel_groups[0].group, 1U);
    CHECK(init.parallel_groups[0].name == "compound");
    CHECK_EQ(init.parallel_groups[0].line, 10U);
    CHECK(init.parallel_groups[0].status == StepStatus::NotRun);
    CHECK(!init.parallel_groups[0].origin.has_value());
    CHECK(!init.parallel_groups[0].join.has_value());
    CHECK_EQ(init.steps.size(), 5U);
    CHECK(init.steps[0].parallel == (ParallelLeafRef{1, 1, 1}));
    CHECK(init.steps[1].parallel == (ParallelLeafRef{1, 1, 2}));
    CHECK(init.steps[2].parallel == (ParallelLeafRef{1, 2, 1}));
    CHECK(init.steps[3].parallel == (ParallelLeafRef{1, 3, 1}));
    CHECK(!init.steps[4].parallel.active());
    for (const auto& st : init.steps)
    {
        CHECK(!st.issued);
    }

    // scenario_max_nominal_ms advances ONCE by group length (3000 + 100 = 3100, NOT 1000+3000+100).
    CHECK_EQ(scenario_max_nominal_ms(b.s), 3100);

    // scenario_aligned_origin excludes unused/skipped-only ECU (7ms) -> LCM(10, 10, 10) = 10ms.
    std::vector<EnginePeer> zero_peers(b.s.participants.size());
    for (EnginePeer& peer : zero_peers)
    {
        peer.connected = true;
        peer.first_step = at(0ms);
    }
    const auto align = scenario_aligned_origin(b.s, 10ms, at(10ms), zero_peers);
    CHECK(align.has_value());
    CHECK_EQ(align->time_since_epoch().count(), 10'000'000LL);

    // scenario_fits_within_max_time checks reflected ECU apply time: P=3ms at M=10^12ms reflects to M+2ms -> false!
    ScenarioBuilder ref3;
    const std::size_t p3 = ref3.add_participant("Ecu3", 3ms);
    const std::size_t v3 = ref3.add_var(p3, "x", control::ValueType::Integer);
    ref3.add_parallel_group(
        5, 0, {{{{0, ScenarioBuilder::make_set(6, {ScenarioWrite{v3, control::Value{std::int64_t{1}}}})}}}},
        0, config::kMaxMillis);
    std::vector<EnginePeer> ref3_peers(ref3.s.participants.size());
    ref3_peers[0].connected = true;
    ref3_peers[0].first_step = at(0ms);
    CHECK(!scenario_fits_within_max_time(ref3.s, SimTime{}, ref3_peers));
    // At M - 1 ms (999'999'999'999 ms, divisible by 3!), reflection stays at M - 1 <= M -> true!
    ref3.s.parallel_groups[0].at_ms = config::kMaxMillis - 1;
    CHECK(scenario_fits_within_max_time(ref3.s, SimTime{}, ref3_peers));
    // With origin = 1ms, G = M -> reflects to M + 2 -> false!
    CHECK(!scenario_fits_within_max_time(ref3.s, at(1ms), ref3_peers));
}

TEST_CASE(scenario_parallel_compound_405_writes_and_reverse_branch_order)
{
    const auto build_compound = [](bool reverse_branches) {
        ScenarioBuilder b;
        const std::size_t p_joy = b.add_participant("Joystick", 10ms);
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_joy, "X", control::ValueType::Real);
        const std::size_t v_y = b.add_var(p_joy, "Y", control::ValueType::Real);
        const std::size_t v_sw = b.add_var(p_body, "switch", control::ValueType::Bool);
        const std::size_t v_done = b.add_var(p_body, "complete", control::ValueType::Bool);

        ScenarioBuilder::BranchSpec b1{
            {{0, ScenarioBuilder::make_ramp(11, v_x, 0.0, 100.0, 1000)},
             {1000, ScenarioBuilder::make_set(12, {ScenarioWrite{v_x, control::Value{0.0}}})}}};
        ScenarioBuilder::BranchSpec b2{{{0, ScenarioBuilder::make_ramp(13, v_y, 0.0, 80.0, 3000)}}};
        ScenarioBuilder::BranchSpec b3{
            {{500, ScenarioBuilder::make_set(14, {ScenarioWrite{v_sw, control::Value{true}}})}}};

        std::vector<ScenarioBuilder::BranchSpec> branches;
        if (reverse_branches)
        {
            branches = {std::move(b3), std::move(b2), std::move(b1)};
        }
        else
        {
            branches = {std::move(b1), std::move(b2), std::move(b3)};
        }
        b.add_parallel_group(10, 3000, std::move(branches), 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(20, {ScenarioWrite{v_done, control::Value{true}}}, 100));
        return b;
    };

    const auto collect_log = [](const SpyPort& port, SimTime origin) {
        std::map<std::string, std::vector<std::pair<std::int64_t, std::string>>> per_var;
        std::size_t total = 0;
        for (const auto& rec : port.sent)
        {
            const std::int64_t rel_ms = (rec.at - origin).count() / 1'000'000LL;
            for (const auto& w : rec.writes)
            {
                ++total;
                per_var[w.peer + "." + w.name].emplace_back(rel_ms, value_text(*w.value));
            }
        }
        return std::pair{total, std::move(per_var)};
    };

    auto fwd = build_compound(false);
    SpyPort fwd_port;
    const ScenarioRun fwd_run = run_with_spy(fwd.s, 10ms, fwd_port, fwd.connected_peers(), 4000ms);
    CHECK(fwd_run.status == ScenarioStatus::Passed);
    CHECK_EQ(fwd_run.parallel_groups.size(), 1U);
    CHECK(fwd_run.parallel_groups[0].status == StepStatus::Passed);
    CHECK(fwd_run.parallel_groups[0].origin == at(0ms));
    CHECK(fwd_run.parallel_groups[0].join == at(3000ms));
    CHECK(fwd_run.steps[4].status == StepStatus::Passed);
    CHECK(fwd_run.steps[4].start == at(3100ms));
    for (const auto& st : fwd_run.steps)
    {
        CHECK(st.issued);
    }

    auto rev = build_compound(true);
    SpyPort rev_port;
    const ScenarioRun rev_run = run_with_spy(rev.s, 10ms, rev_port, rev.connected_peers(), 4000ms);
    CHECK(rev_run.status == ScenarioStatus::Passed);
    CHECK(rev_run.parallel_groups[0].status == StepStatus::Passed);

    const auto [fwd_total, fwd_log] = collect_log(fwd_port, SimTime{});
    const auto [rev_total, rev_log] = collect_log(rev_port, SimTime{});
    CHECK_EQ(fwd_total, 405U);
    CHECK_EQ(rev_total, 405U);
    CHECK_EQ(fwd_log.at("Joystick.X").size(), 102U);
    CHECK_EQ(fwd_log.at("Joystick.Y").size(), 301U);
    CHECK_EQ(fwd_log.at("Body.switch").size(), 1U);
    CHECK_EQ(fwd_log.at("Body.complete").size(), 1U);
    CHECK(fwd_log == rev_log);

    // Dynamic execution via begin_at(guard_p = 100ms, origin = 110ms) produces identical relative writes.
    SpyPort dyn_port;
    for (const auto& p : fwd.s.participants)
    {
        dyn_port.peer_steps[p.name] = p.step;
    }
    const SimTime guard_p = at(100ms);
    const SimTime origin = at(110ms);
    ScenarioEngine dyn_engine(fwd.s, 10ms, dyn_port, {}, nullptr, std::nullopt, std::nullopt, origin);
    dyn_engine.begin_at(guard_p, fwd.connected_peers());
    for (SimTime p = origin; !dyn_engine.over() && p <= at(4000ms); p += 10ms)
    {
        dyn_port.apply_due(p);
        if (dyn_engine.tick(p))
        {
            break;
        }
    }
    const ScenarioRun dyn_run = dyn_engine.run();
    CHECK(dyn_run.status == ScenarioStatus::Passed);
    CHECK(dyn_run.parallel_groups[0].origin == origin);
    CHECK(dyn_run.parallel_groups[0].join == origin + 3000ms);
    const auto [dyn_total, dyn_log] = collect_log(dyn_port, origin);
    CHECK_EQ(dyn_total, 405U);
    CHECK(dyn_log == fwd_log);
}

TEST_CASE(scenario_parallel_mixed_period_c5_and_stop_boundary)
{
    ScenarioBuilder b;
    const std::size_t p_slow = b.add_participant("Slow", 20ms);
    const std::size_t p_fast = b.add_participant("Fast", 5ms);
    const std::size_t v_slow = b.add_var(p_slow, "a", control::ValueType::Integer);
    const std::size_t v_fast = b.add_var(p_fast, "b", control::ValueType::Integer);

    // C=5ms: req 1/P20 (due 20ms) registered before req 4/P5 (due 5ms).
    b.add_parallel_group(
        10, 4,
        {
            {{{1, ScenarioBuilder::make_set(11, {ScenarioWrite{v_slow, control::Value{std::int64_t{10}}}})}}},
            {{{4, ScenarioBuilder::make_set(12, {ScenarioWrite{v_fast, control::Value{std::int64_t{20}}}})}}},
        });

    // Without stop_at: Fast@4 (due 5) sent in tick(0), Slow@1 (due 20) sent in tick(15).
    SpyPort port;
    for (const auto& p : b.s.participants)
    {
        port.peer_steps[p.name] = p.step;
    }
    ScenarioEngine eng(b.s, 5ms, port);
    eng.begin(b.connected_peers());
    CHECK_EQ(port.sent.size(), 0U);
    port.apply_due(at(0ms));
    CHECK(!eng.tick(at(0ms)));
    // tick(0) window (0, 5] must send Fast@4 (due 5) without blocking on Slow@1 (due 20)!
    CHECK_EQ(port.sent.size(), 1U);
    CHECK(port.sent[0].writes[0].peer == "Fast");
    CHECK(port.sent[0].at == at(4ms));

    for (SimTime p = at(5ms); p <= at(10ms); p += 5ms)
    {
        port.apply_due(p);
        CHECK(!eng.tick(p));
    }
    CHECK_EQ(port.sent.size(), 1U);
    port.apply_due(at(15ms));
    CHECK(!eng.tick(at(15ms)));
    // tick(15) window (15, 20] sends Slow@1 (due 20)!
    CHECK_EQ(port.sent.size(), 2U);
    CHECK(port.sent[1].writes[0].peer == "Slow");
    CHECK(port.sent[1].at == at(1ms));

    port.apply_due(at(20ms));
    CHECK(!eng.tick(at(20ms)));
    port.apply_due(at(25ms));
    CHECK(eng.tick(at(25ms)));
    CHECK(eng.run().status == ScenarioStatus::Passed);
    CHECK(eng.run().parallel_groups[0].status == StepStatus::Passed);

    // With stop_at = 20ms: Fast@4 sent & applied at 5ms; Slow@1 (due 20ms) NOT sent; parent cannot pass!
    SpyPort stop_port;
    const ScenarioRun stop_run = run_with_spy(b.s, 5ms, stop_port, b.connected_peers(), 30ms, at(20ms));
    CHECK_EQ(stop_port.sent.size(), 1U);
    CHECK(stop_port.sent[0].writes[0].peer == "Fast");
    CHECK(stop_run.status == ScenarioStatus::Incomplete);
    CHECK(stop_run.steps[0].status == StepStatus::NotRun);
    CHECK(!stop_run.steps[0].issued);
    CHECK(stop_run.steps[1].status == StepStatus::Passed);
    CHECK(stop_run.steps[1].issued);
    CHECK(stop_run.parallel_groups[0].status == StepStatus::Unfinished);
}

TEST_CASE(scenario_parallel_consecutive_groups_and_all_skip_join_boundary)
{
    // 1. Consecutive parallel groups: Group 1 tickets still in flight when Group 2 opens.
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t p_b = b.add_participant("B", 10ms);
        const std::size_t v_a = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v_b = b.add_var(p_b, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 20,
            {
                {{{0, ScenarioBuilder::make_ramp(11, v_a, 0.0, 10.0, 20)}}},
                {{{10, ScenarioBuilder::make_set(12, {ScenarioWrite{v_b, control::Value{std::int64_t{1}}}})}}},
            });
        b.add_parallel_group(
            20, 20,
            {
                {{{0, ScenarioBuilder::make_set(21, {ScenarioWrite{v_a, control::Value{std::int64_t{20}}}})}}},
                {{{20, ScenarioBuilder::make_set(22, {ScenarioWrite{v_b, control::Value{std::int64_t{2}}}})}}},
            });

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 100ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(run.parallel_groups.size(), 2U);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].origin == at(0ms));
        CHECK(run.parallel_groups[0].join == at(20ms));
        CHECK(run.parallel_groups[1].status == StepStatus::Passed);
        CHECK(run.parallel_groups[1].origin == at(20ms));
        CHECK(run.parallel_groups[1].join == at(40ms));
    }

    // 2. All-skip parallel group retains G + L (passes at 100ms, incomplete if stopped at 50ms).
    {
        ScenarioBuilder b;
        b.add_parallel_group(
            10, 100,
            {
                {{{0, ScenarioBuilder::make_skipped(11, 100)}}},
                {{{20, ScenarioBuilder::make_skipped(12, 30)}}},
            });

        SpyPort port;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin({});
        CHECK(!eng.over());
        for (SimTime p{}; p < at(100ms); p += 10ms)
        {
            CHECK(!eng.tick(p));
        }
        CHECK(eng.tick(at(100ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().over_at == at(100ms));
        CHECK(eng.run().parallel_groups[0].status == StepStatus::Skipped);

        // Stopped before G + L -> Incomplete, parent Unfinished.
        SpyPort stop_port;
        const ScenarioRun stop_run = run_with_spy(b.s, 10ms, stop_port, {}, 100ms, at(50ms));
        CHECK(stop_run.status == ScenarioStatus::Incomplete);
        CHECK(stop_run.parallel_groups[0].status == StepStatus::Unfinished);
    }

    // 3. Mixed active + skipped group: active leaf finishes at 10ms, skipped branch extends G+L to 100ms.
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v_a = b.add_var(p_a, "x", control::ValueType::Integer);
        b.add_parallel_group(
            10, 100,
            {
                {{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_a, control::Value{std::int64_t{5}}}})}}},
                {{{0, ScenarioBuilder::make_skipped(12, 100)}}},
            });

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 150ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.over_at == at(100ms));
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);

        SpyPort stop_port;
        const ScenarioRun stop_run = run_with_spy(b.s, 10ms, stop_port, b.connected_peers(), 150ms, at(50ms));
        CHECK(stop_run.status == ScenarioStatus::Incomplete);
        CHECK(stop_run.steps[0].status == StepStatus::Passed);
        CHECK(stop_run.parallel_groups[0].status == StepStatus::Unfinished);
    }
}

TEST_CASE(scenario_parallel_post_wait_and_post_wait_reflection_overflow)
{
    // 1. Post-wait parallel group executes from base_ = now_ + tick_ once wait resolves.
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v_in = b.add_var(p_a, "in", control::ValueType::Integer);
        const std::size_t v_out = b.add_var(p_a, "out", control::ValueType::Integer);

        ScenarioStep wait_st;
        wait_st.kind = StepKind::WaitUntil;
        wait_st.line = 5;
        wait_st.within_ms = 200;
        wait_st.text = "wait A.out == 1";
        ScenarioCondition cond;
        cond.variable = v_out;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{1}}});
        cond.text = "A.out eq 1";
        wait_st.conditions.push_back(std::move(cond));
        b.s.steps.push_back(std::move(wait_st));

        b.add_parallel_group(
            10, 20,
            {
                {{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_in, control::Value{std::int64_t{7}}}})}}},
                {{{20, ScenarioBuilder::make_set(12, {ScenarioWrite{v_in, control::Value{std::int64_t{9}}}})}}},
            });

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        for (SimTime p{}; !eng.over() && p <= at(200ms); p += 10ms)
        {
            if (p >= at(10ms) && p <= at(40ms))
            {
                auto snap = std::make_shared<control::Snapshot>();
                snap->time = p - 10ms;
                snap->sequence = static_cast<std::uint64_t>(to_ns(p) / to_ns(at(10ms)));
                snap->values = {control::Value{std::int64_t{0}}, control::Value{std::int64_t{p == at(40ms) ? 1 : 0}}};
                eng.sample(0, snap);
            }
            port.apply_due(p);
            if (eng.tick(p))
            {
                break;
            }
        }
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].origin == at(50ms)); // wait resolved at tick(40ms) -> base_ = 50ms
        CHECK(run.parallel_groups[0].join == at(70ms));
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
    }

    // 2. Post-wait reflection overflow: P=3ms at G = 10^12 ms reflects to 10^12 + 2 ms -> scenario-time-overflow!
    {
        ScenarioBuilder b;
        const std::size_t p3 = b.add_participant("Ecu3", 3ms);
        const std::size_t v_in = b.add_var(p3, "in", control::ValueType::Integer);
        const std::size_t v_out = b.add_var(p3, "out", control::ValueType::Integer);

        b.s.steps.push_back(ScenarioBuilder::make_set(1, {ScenarioWrite{v_in, control::Value{std::int64_t{1}}}}));
        ScenarioStep wait_st;
        wait_st.kind = StepKind::WaitUntil;
        wait_st.line = 2;
        wait_st.within_ms = 100;
        wait_st.text = "wait Ecu3.out == 1";
        ScenarioCondition cond;
        cond.variable = v_out;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{1}}});
        cond.text = "Ecu3.out eq 1";
        wait_st.conditions.push_back(std::move(cond));
        b.s.steps.push_back(std::move(wait_st));

        b.add_parallel_group(
            30, 0,
            {{{{0, ScenarioBuilder::make_set(31, {ScenarioWrite{v_in, control::Value{std::int64_t{2}}}})}}}},
            0, std::nullopt, "overflow_grp");

        SpyPort port;
        port.peer_steps["Ecu3"] = 3ms;
        // Use tick=11ms, guard_p = kMaxMillis - 33ms -> origin = kMaxMillis - 22ms (divisible by 3ms!).
        // Step 0 applies cleanly at origin; wait resolves at tick(kMaxMillis - 11ms) -> base_ = kMaxMillis
        // -> G = kMaxMillis -> P=3ms reflection is kMaxMillis + 2ms -> scenario-time-overflow!
        const SimTime guard_p = at(std::chrono::milliseconds(config::kMaxMillis - 33));
        const SimTime origin = at(std::chrono::milliseconds(config::kMaxMillis - 22));
        ScenarioEngine eng(b.s, 11ms, port, {}, nullptr, std::nullopt, std::nullopt, origin);
        eng.begin_at(guard_p, b.connected_peers());
        // Prior step 0 write was sent at origin (which is divisible by 3ms)!
        CHECK_EQ(port.sent.size(), 1U);

        // Tick at origin: step 0 applies at origin.
        port.apply_due(origin);
        CHECK(!eng.tick(origin));
        // Deliver matching sample before tick(kMaxMillis - 11ms): wait resolves -> base_ = kMaxMillis!
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = origin;
        snap->values = {control::Value{std::int64_t{1}}, control::Value{std::int64_t{1}}};
        eng.sample(0, snap);
        const SimTime resolve_tick = at(std::chrono::milliseconds(config::kMaxMillis - 11));
        CHECK(eng.tick(resolve_tick));

        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-time-overflow");
        CHECK_EQ(run.failed_line, 30U);
        CHECK(run.failed_name == "overflow_grp");
        CHECK(run.failed_at == resolve_tick);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        // Zero writes issued for the overflowing parallel group; prior step 0 write preserved!
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(!run.steps[2].issued);
    }
}

TEST_CASE(scenario_parallel_omitted_from_and_dither)
{
    // 1. Omitted `from` inherited from earlier branch (even when earlier branch is listed second in source order!).
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_lvl = b.add_var(p_body, "level", control::ValueType::Integer);

        // Branch 1 (listed first) ramps at offset 10 with omitted `from`; Branch 2 sets 40 at offset 0.
        b.add_parallel_group(
            10, 30,
            {
                {{{10, ScenarioBuilder::make_ramp(11, v_lvl, std::nullopt, 80.0, 20)}}},
                {{{0, ScenarioBuilder::make_set(12, {ScenarioWrite{v_lvl, control::Value{std::int64_t{40}}}})}}},
            });

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 100ms);
        CHECK(run.status == ScenarioStatus::Passed);
        // Writes: set 40@0, then ramp 40@10, 60@20, 80@30!
        CHECK_EQ(port.sent.size(), 4U);
        CHECK(std::get<std::int64_t>(*port.sent[0].writes[0].value) == 40);
        CHECK(std::get<std::int64_t>(*port.sent[1].writes[0].value) == 40);
        CHECK(std::get<std::int64_t>(*port.sent[2].writes[0].value) == 60);
        CHECK(std::get<std::int64_t>(*port.sent[3].writes[0].value) == 80);
    }

    // 2. Omitted `from` inherited from ECU sample when earlier-in-source branch writes later in execution order.
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_lvl = b.add_var(p_body, "level", control::ValueType::Integer);

        // Branch 1 (listed first) sets 90 at offset 50; Branch 2 ramps with omitted `from` at offset 20!
        b.add_parallel_group(
            10, 50,
            {
                {{{50, ScenarioBuilder::make_set(11, {ScenarioWrite{v_lvl, control::Value{std::int64_t{90}}}})}}},
                {{{20, ScenarioBuilder::make_ramp(12, v_lvl, std::nullopt, 40.0, 20)}}},
            });

        // Static begin() with live sample delivered before tick(10ms) (which submits for (10, 20]):
        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = at(0ms);
        snap->values = {control::Value{std::int64_t{20}}};
        eng.sample(0, snap);
        for (SimTime p = at(10ms); !eng.over() && p <= at(100ms); p += 10ms)
        {
            port.apply_due(p);
            if (eng.tick(p))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK_EQ(port.sent.size(), 4U);
        CHECK(std::get<std::int64_t>(*port.sent[0].writes[0].value) == 20);
        CHECK(std::get<std::int64_t>(*port.sent[1].writes[0].value) == 30);
        CHECK(std::get<std::int64_t>(*port.sent[2].writes[0].value) == 40);
        CHECK(std::get<std::int64_t>(*port.sent[3].writes[0].value) == 90);

        // Dynamic begin_at(p = 10ms, origin = 20ms) with seed snapshot at t = 0ms (< guard_p = 10ms):
        SpyPort port2;
        port2.peer_steps["Body"] = 10ms;
        ScenarioEngine eng2(b.s, 10ms, port2, {}, nullptr, std::nullopt, std::nullopt, at(20ms));
        auto seed = std::make_shared<control::Snapshot>();
        seed->time = at(0ms);
        seed->values = {control::Value{std::int64_t{20}}};
        eng2.begin_at(at(10ms), b.connected_peers(), {seed});
        for (SimTime p = at(20ms); !eng2.over() && p <= at(120ms); p += 10ms)
        {
            port2.apply_due(p);
            if (eng2.tick(p))
            {
                break;
            }
        }
        CHECK(eng2.run().status == ScenarioStatus::Passed);
        // Ramp at origin+20=40ms starts from seed 20 -> 20@40, 30@50, 40@60, then set 90@70!
        CHECK_EQ(port2.sent.size(), 4U);
        CHECK(std::get<std::int64_t>(*port2.sent[0].writes[0].value) == 20);
        CHECK(std::get<std::int64_t>(*port2.sent[1].writes[0].value) == 30);
        CHECK(std::get<std::int64_t>(*port2.sent[2].writes[0].value) == 40);
        CHECK(std::get<std::int64_t>(*port2.sent[3].writes[0].value) == 90);
    }

    // 3. Dither + parallel: overlay rides on ramp writes and continues on ECU grid until join without deadlocking.
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t p_door = b.add_participant("Door", 10ms);
        const std::size_t v_ratio = b.add_var(p_body, "ratio", control::ValueType::Real);
        const std::size_t v_lvl = b.add_var(p_door, "level", control::ValueType::Integer);

        ScenarioOverlay ov;
        ov.variable = v_ratio;
        ov.shape = std::make_shared<ConstDither>(0.25);
        ov.line = 2;
        ov.text = "Body.ratio +0.25";
        b.s.inputs.push_back(std::move(ov));
        b.s.has_dither = true;

        b.add_parallel_group(
            10, 40,
            {
                {{{0, ScenarioBuilder::make_ramp(11, v_ratio, 0.0, 0.5, 20)}}},
                {{{0, ScenarioBuilder::make_ramp(12, v_lvl, 0.0, 40.0, 40)}}},
            });

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 100ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        // Verify Body.ratio at t=0 got 0.0 + 0.25 = 0.25, at t=20 got 0.5 + 0.25 = 0.75, and grid at t=30 got 0.75.
        std::vector<std::pair<std::int64_t, double>> ratio_writes;
        for (const auto& rec : port.sent)
        {
            for (const auto& w : rec.writes)
            {
                if (w.peer == "Body" && w.name == "ratio")
                {
                    ratio_writes.emplace_back(ms_of(rec.at), std::get<double>(*w.value));
                }
            }
        }
        CHECK(ratio_writes.size() >= 4U);
        CHECK_EQ(ratio_writes[0].first, 0);
        CHECK_EQ(ratio_writes[0].second, 0.25);
        CHECK_EQ(ratio_writes[2].first, 20);
        CHECK_EQ(ratio_writes[2].second, 0.75);
        CHECK_EQ(ratio_writes[3].first, 30);
        CHECK_EQ(ratio_writes[3].second, 0.75);
    }
}

TEST_CASE(scenario_parallel_s08_and_zero_post_failure_queries)
{
    // 1. S08: 3000ms Y ramp end rejected -> 3010ms Unfinished + issued=true, 3020ms NotRun + issued=false,
    //    and ZERO port.result() / port.wait_done() queries after first failure!
    {
        ScenarioBuilder b;
        const std::size_t p_joy = b.add_participant("Joystick", 10ms);
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_joy, "X", control::ValueType::Real);
        const std::size_t v_y = b.add_var(p_joy, "Y", control::ValueType::Real);
        const std::size_t v_sw = b.add_var(p_body, "switch", control::ValueType::Bool);
        const std::size_t v_complete = b.add_var(p_body, "complete", control::ValueType::Bool);
        const std::size_t v_guard = b.add_var(p_body, "guard", control::ValueType::Bool);

        b.add_parallel_group(
            10, 3000,
            {
                {{{0, ScenarioBuilder::make_ramp(11, v_x, 0.0, 100.0, 1000)}}},
                {{{0, ScenarioBuilder::make_ramp(12, v_y, 0.0, 80.0, 3000)}}},
                {{{500, ScenarioBuilder::make_set(13, {ScenarioWrite{v_sw, control::Value{true}}})}}},
            });
        b.s.steps.push_back(ScenarioBuilder::make_set(20, {ScenarioWrite{v_complete, control::Value{true}}}, 10));
        b.s.steps.push_back(ScenarioBuilder::make_set(21, {ScenarioWrite{v_guard, control::Value{true}}}, 10));

        SpyPort port;
        std::optional<std::uint64_t> y_end_ticket;
        std::size_t queries_after_fail = 0;
        bool fail_delivered = false;
        port.on_write = [&](std::uint64_t ticket, const std::vector<control::PeerWrite>& ws, SimTime at_t,
                            control::OperationResult&) {
            if (at_t == at(3000ms) && ws.size() == 1 && ws[0].peer == "Joystick" && ws[0].name == "Y")
            {
                y_end_ticket = ticket;
            }
        };
        port.on_result = [&](std::uint64_t ticket, std::optional<control::OperationResult>& res) {
            if (fail_delivered)
            {
                ++queries_after_fail;
            }
            if (y_end_ticket && ticket == *y_end_ticket && res &&
                res->targets[0].status == control::TargetStatus::Rejected)
            {
                fail_delivered = true;
            }
        };

        for (const auto& p : b.s.participants)
        {
            port.peer_steps[p.name] = p.step;
        }
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        for (SimTime p{}; !eng.over() && p <= at(3100ms); p += 10ms)
        {
            port.apply_due(p);
            if (y_end_ticket && p == at(3000ms))
            {
                auto& tr = port.results[*y_end_ticket].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_at.reset();
                tr.applied_writes = 0U;
                tr.failed_write = 0U;
                tr.reason = "Y setter threw at 80";
            }
            if (eng.tick(p))
            {
                break;
            }
        }
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::Failed); // Joystick.Y ramp
        CHECK(run.steps[1].issued);
        CHECK(run.steps[3].status == StepStatus::Unfinished); // 3010 complete (already sent in tick 3000!)
        CHECK(run.steps[3].issued);
        CHECK(run.steps[4].status == StepStatus::NotRun); // 3020 guard (never sent!)
        CHECK(!run.steps[4].issued);
        CHECK(fail_delivered);
        CHECK_EQ(queries_after_fail, 0U);
        CHECK_EQ(port.wait_done_calls, 0U);
    }

    // 2. Zero post-failure queries with 16 and 256 simultaneous pending tickets (with AND without record_after_fail).
    for (const std::size_t n_pending : {std::size_t{16}, std::size_t{256}})
    {
        for (const bool with_tail : {false, true})
        {
            ScenarioBuilder b;
            const std::size_t p_a = b.add_participant("Ecu", 10ms);
            std::vector<ScenarioBuilder::BranchSpec> branches;
            branches.reserve(n_pending);
            for (std::size_t k = 0; k < n_pending; ++k)
            {
                const std::size_t v = b.add_var(p_a, "v" + std::to_string(k), control::ValueType::Integer);
                branches.push_back(ScenarioBuilder::BranchSpec{
                    {{0, ScenarioBuilder::make_set(10 + k, {ScenarioWrite{v, control::Value{std::int64_t{1}}}})}}});
            }
            b.add_parallel_group(5, 0, std::move(branches));

            SpyPort port;
            port.peer_steps["Ecu"] = 10ms;
            bool first_fail_seen = false;
            std::size_t queries_after_fail = 0;
            std::size_t writes_after_fail = 0;
            port.on_write = [&](std::uint64_t, const std::vector<control::PeerWrite>&, SimTime,
                                control::OperationResult&) {
                if (first_fail_seen)
                {
                    ++writes_after_fail;
                }
            };
            port.on_result = [&](std::uint64_t ticket, std::optional<control::OperationResult>& res) {
                if (first_fail_seen)
                {
                    ++queries_after_fail;
                }
                if (ticket == 1 && res && res->targets[0].status == control::TargetStatus::Rejected)
                {
                    first_fail_seen = true;
                }
            };

            std::optional<TimelineRecord> rec;
            if (with_tail)
            {
                rec.emplace(b.s);
            }
            ScenarioEngine eng(
                b.s, 10ms, port, {}, rec ? &*rec : nullptr, std::nullopt,
                with_tail ? std::optional<std::chrono::milliseconds>(50ms) : std::nullopt);
            eng.begin(b.connected_peers());
            CHECK_EQ(port.sent.size(), n_pending);

            // Ticket 1 fails at judge time; tickets 2..n_pending would report Applied if queried.
            port.apply_due(at(0ms));
            port.results[1].targets[0].status = control::TargetStatus::Rejected;
            port.results[1].targets[0].applied_at.reset();
            port.results[1].targets[0].applied_writes = 0U;
            port.results[1].targets[0].failed_write = 0U;
            port.results[1].targets[0].reason = "rejected #1";

            CHECK(!eng.tick(at(0ms)));
            CHECK(eng.tick(at(10ms))); // judge_time for at=0, P=10, tick=10 is 10ms!
            CHECK(first_fail_seen);
            CHECK_EQ(queries_after_fail, 0U);
            CHECK_EQ(writes_after_fail, 0U);
            CHECK_EQ(port.wait_done_calls, 0U);
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().parallel_groups[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[1].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[1].issued);
        }
    }
}

TEST_CASE(scenario_parallel_strict_write_verification_evidence_table)
{
    enum class Anomaly
    {
        TimingMismatch,
        MissingAppliedAt,
        PartialReject,
        CancelledZero,
        CancelledUnknown,
        CancelledOne,
        EmptyTargets,
        DuplicatePeer,
        UnexpectedPeer,
        MissingPeer,
        Undercount,
        Overcount,
        MutatedRequestValue,
        ZeroSequence,
        WrongSequence,
        OmittedRequestMetadata,
        WrongRequestTimestamp,
        LostTicket,
        ContradictoryLateFlag,
    };

    const auto run_case = [](Anomaly anomaly) {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 20ms);
        const std::size_t p_aux = b.add_participant("Aux", 20ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);
        const std::size_t v_z = b.add_var(p_aux, "z", control::ValueType::Integer);

        b.add_parallel_group(
            10, 20,
            {{{{20, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}},
                                                   ScenarioWrite{v_y, control::Value{std::int64_t{2}}},
                                                   ScenarioWrite{v_z, control::Value{std::int64_t{3}}}})}}}});

        SpyPort port;
        port.peer_steps["Body"] = 20ms;
        port.peer_steps["Aux"] = 20ms;
        TimelineRecord rec(b.s);
        ScenarioEngine eng(b.s, 10ms, port, {}, &rec);
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms))); // window (10, 20] submits the write at=20, due=20!
        CHECK_EQ(port.sent.size(), 1U);

        port.apply_due(at(20ms));
        CHECK(!eng.tick(at(20ms)));

        // Inject anomaly before judge(30ms).
        auto& op = port.results[1];
        switch (anomaly)
        {
        case Anomaly::TimingMismatch:
            op.targets[0].applied_at = at(16ms); // Body applied at 16ms instead of 20ms; Aux at 20ms!
            break;
        case Anomaly::MissingAppliedAt:
            op.targets[0].applied_at.reset();
            break;
        case Anomaly::PartialReject:
            op.targets[0].status = control::TargetStatus::Rejected;
            op.targets[0].applied_at.reset();
            op.targets[0].applied_writes = 1U;
            op.targets[0].failed_write = 1U;
            op.targets[0].reason = "y setter threw";
            break;
        case Anomaly::CancelledZero:
            op.targets[0].status = control::TargetStatus::Cancelled;
            op.targets[0].applied_at.reset();
            op.targets[0].applied_writes = 0U;
            break;
        case Anomaly::CancelledUnknown:
            op.targets[0].status = control::TargetStatus::Cancelled;
            op.targets[0].applied_at.reset();
            op.targets[0].applied_writes.reset();
            break;
        case Anomaly::CancelledOne:
            op.targets[0].status = control::TargetStatus::Cancelled;
            op.targets[0].applied_at.reset();
            op.targets[0].applied_writes = 1U;
            break;
        case Anomaly::EmptyTargets:
            op.targets.clear();
            break;
        case Anomaly::DuplicatePeer:
            op.targets.push_back(op.targets[0]); // duplicate Body
            break;
        case Anomaly::UnexpectedPeer:
            op.targets.push_back(control::TargetResult{"Ghost", control::TargetStatus::Applied, at(20ms), false, "", 1U});
            break;
        case Anomaly::MissingPeer:
            op.targets.erase(op.targets.begin()); // remove Body, keep Aux
            break;
        case Anomaly::Undercount:
            op.targets[0].applied_writes = 1U; // expected 2
            break;
        case Anomaly::Overcount:
            op.targets[0].applied_writes = 3U; // expected 2
            break;
        case Anomaly::MutatedRequestValue:
            op.request.writes[1].value = control::Value{std::int64_t{999}}; // Plan C §5 negative control!
            break;
        case Anomaly::ZeroSequence:
            op.seq = 0U;
            break;
        case Anomaly::WrongSequence:
            op.seq = 13U;
            break;
        case Anomaly::OmittedRequestMetadata:
            op.request.writes.clear();
            op.request.at.reset();
            break;
        case Anomaly::WrongRequestTimestamp:
            op.request.at = at(10ms);
            break;
        case Anomaly::LostTicket:
            port.results.erase(1);
            break;
        case Anomaly::ContradictoryLateFlag:
            op.targets[0].late = true;
            break;
        }

        CHECK(eng.tick(at(30ms)));
        return std::pair{eng.run(), std::move(rec)};
    };

    const auto check_applied = [](const ScenarioRun& run, const TimelineRecord& rec,
                                  std::optional<bool> w0, std::optional<bool> w1, std::optional<bool> w2) {
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->writes.size(), 3U);
        CHECK(run.steps[0].failure->writes[0].applied == w0);
        CHECK(run.steps[0].failure->writes[1].applied == w1);
        CHECK(run.steps[0].failure->writes[2].applied == w2);
        CHECK(rec.failures()[0].has_value());
        CHECK_EQ(rec.failures()[0]->writes.size(), 3U);
        CHECK(rec.failures()[0]->writes[0].applied == w0);
        CHECK(rec.failures()[0]->writes[1].applied == w1);
        CHECK(rec.failures()[0]->writes[2].applied == w2);
    };

    // Timing mismatch: expected 20 vs actual 16 preserves applied=true on all 3 writes & records both timestamps!
    {
        const auto [run, rec] = run_case(Anomaly::TimingMismatch);
        check_applied(run, rec, true, true, true);
        CHECK(run.steps[0].failure->writes[0].expected_apply_at == at(20ms));
        CHECK(run.steps[0].failure->writes[0].actual_apply_at == at(16ms));
        CHECK(run.steps[0].failure->writes[2].expected_apply_at == at(20ms));
        CHECK(run.steps[0].failure->writes[2].actual_apply_at == at(20ms));
        CHECK(run.steps[0].message.find("16") != std::string::npos);
        CHECK(run.steps[0].message.find("20") != std::string::npos);
    }
    // Missing applied_at: preserves applied=true, expected=20, actual=nullopt.
    {
        const auto [run, rec] = run_case(Anomaly::MissingAppliedAt);
        check_applied(run, rec, true, true, true);
        CHECK(run.steps[0].failure->writes[0].expected_apply_at == at(20ms));
        CHECK(!run.steps[0].failure->writes[0].actual_apply_at.has_value());
    }
    // Partial reject: true, false, true.
    {
        const auto [run, rec] = run_case(Anomaly::PartialReject);
        check_applied(run, rec, true, false, true);
    }
    // X3 Cancelled(0), Cancelled(unknown), Cancelled(1) with Aux Applied!
    {
        const auto [run, rec] = run_case(Anomaly::CancelledZero);
        check_applied(run, rec, false, false, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::CancelledUnknown);
        check_applied(run, rec, std::nullopt, std::nullopt, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::CancelledOne);
        check_applied(run, rec, true, false, true);
    }
    // Structural & count anomalies: keep reliable peers, mark unreliable nullopt, never double-credit.
    {
        const auto [run, rec] = run_case(Anomaly::EmptyTargets);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
    }
    {
        const auto [run, rec] = run_case(Anomaly::DuplicatePeer);
        check_applied(run, rec, std::nullopt, std::nullopt, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::UnexpectedPeer);
        check_applied(run, rec, true, true, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::MissingPeer);
        check_applied(run, rec, std::nullopt, std::nullopt, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::Undercount);
        check_applied(run, rec, std::nullopt, std::nullopt, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::Overcount);
        check_applied(run, rec, std::nullopt, std::nullopt, true);
    }
    {
        const auto [run, rec] = run_case(Anomaly::MutatedRequestValue);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
    }
    {
        const auto [run, rec] = run_case(Anomaly::ZeroSequence);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
        CHECK(run.steps[0].message.find("sequence 0") != std::string::npos);
    }
    {
        const auto [run, rec] = run_case(Anomaly::WrongSequence);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
        CHECK(run.steps[0].message.find("sequence 13") != std::string::npos);
    }
    {
        const auto [run, rec] = run_case(Anomaly::OmittedRequestMetadata);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
        CHECK(run.steps[0].message.find("request metadata is missing") != std::string::npos);
    }
    {
        const auto [run, rec] = run_case(Anomaly::WrongRequestTimestamp);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
        CHECK(run.steps[0].message.find("request timestamp") != std::string::npos);
    }
    {
        const auto [run, rec] = run_case(Anomaly::LostTicket);
        check_applied(run, rec, std::nullopt, std::nullopt, std::nullopt);
    }
    {
        const auto [run, rec] = run_case(Anomaly::ContradictoryLateFlag);
        check_applied(run, rec, true, true, true);
    }

    // Reversed target arrival order ([Aux, Body]) still matches by destination and passes.
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 20ms);
        const std::size_t p_aux = b.add_participant("Aux", 20ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);
        const std::size_t v_z = b.add_var(p_aux, "z", control::ValueType::Integer);

        b.add_parallel_group(
            10, 20,
            {{{{20, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}},
                                                   ScenarioWrite{v_y, control::Value{std::int64_t{2}}},
                                                   ScenarioWrite{v_z, control::Value{std::int64_t{3}}}})}}}});

        SpyPort port;
        port.peer_steps["Body"] = 20ms;
        port.peer_steps["Aux"] = 20ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        port.apply_due(at(20ms));
        std::reverse(port.results[1].targets.begin(), port.results[1].targets.end());
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // Immediate bad Applied (wrong applied_at visible at write()/settle()) stops sending remaining writes in same window!
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v1 = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v2 = b.add_var(p_a, "y", control::ValueType::Integer);
        b.add_parallel_group(
            10, 0,
            {
                {{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v1, control::Value{std::int64_t{1}}}})}}},
                {{{0, ScenarioBuilder::make_set(12, {ScenarioWrite{v2, control::Value{std::int64_t{2}}}})}}},
            });
        SpyPort port;
        port.peer_steps["A"] = 10ms;
        port.on_write = [](std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            if (ticket == 1)
            {
                op.targets[0].status = control::TargetStatus::Applied;
                op.targets[0].applied_at = at(5ms); // wrong! expected 0ms
                op.targets[0].applied_writes = 1U;
            }
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(eng.over());
        CHECK_EQ(port.sent.size(), 1U); // second leaf was NEVER sent!
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Failed);
        CHECK(eng.run().steps[0].issued);
        CHECK(eng.run().steps[1].status == StepStatus::NotRun);
        CHECK(!eng.run().steps[1].issued);
    }
}

TEST_CASE(scenario_parallel_immediate_busy_group2_not_run_and_superseded)
{
    // 1. Immediate Busy on Group 1 leaves Group 2 NotRun (with origin/join empty and issued=false).
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v1 = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v2 = b.add_var(p_a, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v1, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(
            20, 10, {{{{0, ScenarioBuilder::make_set(21, {ScenarioWrite{v2, control::Value{std::int64_t{2}}}})}}}});

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        port.on_write = [](std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            if (ticket == 1)
            {
                op.targets[0].status = control::TargetStatus::Busy;
                op.targets[0].applied_writes = 0U;
                op.targets[0].reason = "queue full";
            }
        };

        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(eng.over());
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].issued); // Busy still counts as issued!
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.parallel_groups[1].join.has_value());
    }

    // 2. superseded() preserves independent Rejected FAIL (with AND without record_after_fail),
    //    while reclassifying disconnect-only failure to Incomplete with no parent left Failed!
    for (const bool with_tail : {false, true})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v1 = b.add_var(p_a, "x", control::ValueType::Integer);
        b.add_parallel_group(
            10, 10, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v1, control::Value{std::int64_t{1}}}})}}}});

        // Independent Rejected failure -> superseded() MUST preserve Failed!
        {
            SpyPort port;
            port.peer_steps["A"] = 10ms;
            std::optional<TimelineRecord> rec;
            if (with_tail)
            {
                rec.emplace(b.s);
            }
            ScenarioEngine eng(
                b.s, 10ms, port, {}, rec ? &*rec : nullptr, std::nullopt,
                with_tail ? std::optional<std::chrono::milliseconds>(30ms) : std::nullopt);
            eng.begin(b.connected_peers());
            port.results[1].targets[0].status = control::TargetStatus::Rejected;
            port.results[1].targets[0].applied_writes = 0U;
            port.results[1].targets[0].failed_write = 0U;
            port.results[1].targets[0].reason = "setter rejected";
            CHECK(!eng.tick(at(0ms)));
            CHECK(eng.tick(at(10ms)));
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().parallel_groups[0].status == StepStatus::Failed);
        }

        // Disconnect-only failure -> superseded() reclassifies to Incomplete and clears Failed on parent!
        if (!with_tail)
        {
            SpyPort port;
            port.peer_steps["A"] = 10ms;
            ScenarioEngine eng(b.s, 10ms, port);
            eng.begin(b.connected_peers());
            port.results[1].targets[0].status = control::TargetStatus::Disconnected;
            CHECK(!eng.tick(at(0ms)));
            CHECK(eng.tick(at(10ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().parallel_groups[0].status == StepStatus::Unfinished);
        }
    }
}

TEST_CASE(scenario_parallel_legacy_sequential_regression)
{
    // Sequential set uses the same strict write verification (applied_at required) while keeping
    // parallel_groups empty and non-parallel step metadata clean.
    ScenarioBuilder b;
    const std::size_t p_a = b.add_participant("A", 10ms);
    const std::size_t v1 = b.add_var(p_a, "x", control::ValueType::Integer);
    b.s.steps.push_back(ScenarioBuilder::make_set(1, {ScenarioWrite{v1, control::Value{std::int64_t{42}}}}));

    {
        SpyPort port;
        port.peer_steps["A"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        port.results[1].targets[0].status = control::TargetStatus::Applied;
        port.results[1].targets[0].applied_at = at(0ms);
        port.results[1].targets[0].applied_writes = 1U;
        CHECK(!eng.tick(at(0ms)));
        CHECK(eng.tick(at(10ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.parallel_groups.empty());
        CHECK(!run.steps[0].parallel.active());
        CHECK(run.steps[0].issued);
    }

    // Missing applied_at on a sequential set is now rejected by the shared strict verification.
    {
        SpyPort port;
        port.peer_steps["A"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        port.results[1].targets[0].status = control::TargetStatus::Applied;
        port.results[1].targets[0].applied_at.reset();
        port.results[1].targets[0].applied_writes = 1U;
        CHECK(!eng.tick(at(0ms)));
        CHECK(eng.tick(at(10ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("without an applied_at timestamp") != std::string::npos);
        CHECK(run.parallel_groups.empty());
    }

    // Legacy sequential superseded() after Rejected (without record_after_fail) keeps existing Incomplete behavior.
    SpyPort port2;
    port2.peer_steps["A"] = 10ms;
    ScenarioEngine eng2(b.s, 10ms, port2);
    eng2.begin(b.connected_peers());
    port2.results[1].targets[0].status = control::TargetStatus::Rejected;
    port2.results[1].targets[0].applied_writes = 0U;
    CHECK(!eng2.tick(at(0ms)));
    CHECK(eng2.tick(at(10ms)));
    CHECK(eng2.run().status == ScenarioStatus::Failed);
    eng2.superseded();
    CHECK(eng2.run().status == ScenarioStatus::Incomplete);
}

TEST_CASE(scenario_parallel_settle_at_end_ms_and_failing_tail_zero_queries)
{
    // 1. end_ms settle_at() path enforces strict parallel verification and stops wait_done on first failure.
    {
        ScenarioBuilder b;
        b.s.end_ms = 20;
        const std::size_t p_a = b.add_participant("A", 20ms);
        const std::size_t v1 = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v2 = b.add_var(p_a, "y", control::ValueType::Integer);
        b.add_parallel_group(
            10, 20,
            {
                {{{20, ScenarioBuilder::make_set(11, {ScenarioWrite{v1, control::Value{std::int64_t{1}}}})}}},
                {{{20, ScenarioBuilder::make_set(12, {ScenarioWrite{v2, control::Value{std::int64_t{2}}}})}}},
            });

        // Happy path at end_ms = 20: settle_at(20) confirms both tickets and passes.
        SpyPort ok_port;
        ok_port.peer_steps["A"] = 20ms;
        ScenarioEngine ok_eng(b.s, 10ms, ok_port);
        ok_eng.begin(b.connected_peers());
        CHECK(!ok_eng.tick(at(0ms)));
        CHECK(!ok_eng.tick(at(10ms)));
        CHECK_EQ(ok_port.sent.size(), 2U);
        ok_port.apply_due(at(20ms));
        CHECK(ok_eng.tick(at(20ms)));
        CHECK(ok_eng.run().status == ScenarioStatus::Passed);
        CHECK(ok_eng.run().parallel_groups[0].status == StepStatus::Passed);
        CHECK_EQ(ok_port.wait_done_calls, 2U);

        // Failure on ticket 1 in settle_at(20) (wrong applied_at = 16ms): ZERO wait_done calls for ticket 2!
        SpyPort bad_port;
        bad_port.peer_steps["A"] = 20ms;
        ScenarioEngine bad_eng(b.s, 10ms, bad_port);
        bad_eng.begin(b.connected_peers());
        CHECK(!bad_eng.tick(at(0ms)));
        CHECK(!bad_eng.tick(at(10ms)));
        CHECK_EQ(bad_port.sent.size(), 2U);
        bad_port.apply_due(at(20ms));
        bad_port.results[1].targets[0].applied_at = at(16ms); // mismatch!
        CHECK(bad_eng.tick(at(20ms)));
        CHECK(bad_eng.run().status == ScenarioStatus::Failed);
        CHECK(bad_eng.run().parallel_groups[0].status == StepStatus::Failed);
        CHECK(bad_eng.run().steps[0].status == StepStatus::Failed);
        CHECK(bad_eng.run().steps[1].status == StepStatus::Unfinished);
        CHECK(bad_eng.run().steps[1].issued);
        CHECK_EQ(bad_port.wait_done_calls, 1U);
    }

    // 2. Assertion failure entering FailingTail with record_after_fail releases all pending writes/tickets:
    //    ZERO port.write(), port.result(), or port.wait_done() calls during tail ticks!
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v_in = b.add_var(p_a, "in", control::ValueType::Integer);
        const std::size_t v_out = b.add_var(p_a, "out", control::ValueType::Integer);

        b.add_parallel_group(
            10, 10,
            {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_in, control::Value{std::int64_t{1}}}})}}}});

        ScenarioStep exp_st;
        exp_st.kind = StepKind::Expect;
        exp_st.line = 20;
        exp_st.after_ms = 0; // at 10ms
        exp_st.text = "expect A.out == 99";
        ScenarioCondition cond;
        cond.variable = v_out;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{99}}});
        cond.text = "A.out eq 99";
        exp_st.conditions.push_back(std::move(cond));
        b.s.steps.push_back(std::move(exp_st));

        // Follow-up parallel group at 20ms (already submitted at tick(10ms) with judge=30ms, plus a 30ms leaf not yet sent).
        b.add_parallel_group(
            30, 20,
            {
                {{{0, ScenarioBuilder::make_set(31, {ScenarioWrite{v_in, control::Value{std::int64_t{2}}}})}}},
                {{{20, ScenarioBuilder::make_set(32, {ScenarioWrite{v_in, control::Value{std::int64_t{3}}}})}}},
            },
            10); // G = 10 + 10 = 20ms

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        TimelineRecord rec(b.s);
        ScenarioEngine eng(b.s, 10ms, port, {}, &rec, std::nullopt, 30ms);
        eng.begin(b.connected_peers());
        port.apply_due(at(0ms));
        CHECK(!eng.tick(at(0ms)));
        // Deliver mismatching sample at 10ms before tick(20ms).
        auto s1 = std::make_shared<control::Snapshot>();
        s1->time = at(10ms);
        s1->values = {control::Value{std::int64_t{1}}, control::Value{std::int64_t{5}}};
        eng.sample(0, s1);
        port.apply_due(at(10ms));
        CHECK(!eng.tick(at(10ms))); // step 0 passes at 10ms; Group 2's 20ms leaf is submitted (judge=30ms)!
        CHECK_EQ(port.sent.size(), 2U);

        CHECK(!eng.tick(at(20ms))); // expect fails at 10ms -> enters FailingTail (10..40ms), releasing Group 2's 20ms ticket!
        CHECK(eng.in_failing_tail());
        CHECK(eng.had_failing_tail());
        const std::size_t writes_at_tail_entry = port.sent.size();
        const std::size_t results_at_tail_entry = port.result_calls;

        // Advance through tail ticks with samples (past judge=30ms and 40ms leaf): ZERO writes or result queries!
        for (SimTime p = at(30ms); !eng.over() && p <= at(60ms); p += 10ms)
        {
            auto s = std::make_shared<control::Snapshot>();
            s->time = p - 10ms;
            s->values = {control::Value{std::int64_t{1}}, control::Value{std::int64_t{6}}};
            eng.sample(0, s);
            eng.tick(p);
        }
        CHECK(eng.over());
        CHECK_EQ(port.sent.size(), writes_at_tail_entry);
        CHECK_EQ(port.result_calls, results_at_tail_entry);
        CHECK_EQ(port.wait_done_calls, 0U);
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().parallel_groups[0].status == StepStatus::Passed);
        CHECK(eng.run().parallel_groups[1].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[2].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[2].issued);
        CHECK(eng.run().steps[3].status == StepStatus::NotRun);
        CHECK(!eng.run().steps[3].issued);
    }
}

TEST_CASE(scenario_parallel_unopened_and_same_window_group_finalization)
{
    // Bug 1 (E4.4b): Never-opened Group 2 (after_ms: 100) with mixed Skipped + NotRun leaves
    // must finalize as NotRun (not Unfinished) when Group 1 hits immediate Busy.
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(
            20, 0,
            {
                {{{0, ScenarioBuilder::make_skipped(21, 0)}}},
                {{{0, ScenarioBuilder::make_set(22, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}},
            },
            100);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_write = [](std::uint64_t, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            op.targets[0].status = control::TargetStatus::Busy;
            op.targets[0].applied_writes = 0U;
            op.targets[0].reason = "busy";
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.parallel_groups[1].join.has_value());
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(!run.steps[1].start.has_value());
        CHECK(!run.steps[1].end.has_value());
        CHECK(run.steps[2].status == StepStatus::NotRun);
        CHECK(!run.steps[2].issued);
    }

    // Bug 2 (E4.4c): Same-window consecutive Group 1 (L=0, Busy) + Group 2 (after_ms: 0, mixed Skipped + NotRun).
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(
            20, 0,
            {
                {{{0, ScenarioBuilder::make_skipped(21, 0)}}},
                {{{0, ScenarioBuilder::make_set(22, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}},
            },
            0);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_write = [](std::uint64_t, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            op.targets[0].status = control::TargetStatus::Busy;
            op.targets[0].applied_writes = 0U;
            op.targets[0].reason = "busy";
        };
        std::vector<std::pair<std::size_t, StepStatus>> events;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) { events.emplace_back(st.index, st.status); });
        eng.begin(b.connected_peers());
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.parallel_groups[1].join.has_value());
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(!run.steps[1].start.has_value());
        CHECK(!run.steps[1].end.has_value());
        CHECK(run.steps[2].status == StepStatus::NotRun);
        CHECK(!run.steps[2].issued);
        // Group 2's skipped leaf must NOT be announced via on_step_ when Group 1 fails before Group 2 runs.
        CHECK(std::none_of(events.begin(), events.end(), [](const auto& ev) { return ev.first == 2U; }));
    }

    // Bug 2 (E4.4d): Same-window consecutive Group 1 (L=0, Busy) + Group 2 (after_ms: 0, all-skip L=0).
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_write = [](std::uint64_t, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            op.targets[0].status = control::TargetStatus::Busy;
            op.targets[0].applied_writes = 0U;
            op.targets[0].reason = "busy";
        };
        std::vector<std::pair<std::size_t, StepStatus>> events;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) { events.emplace_back(st.index, st.status); });
        eng.begin(b.connected_peers());
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.parallel_groups[1].join.has_value());
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(!run.steps[1].start.has_value());
        CHECK(!run.steps[1].end.has_value());
        CHECK(std::none_of(events.begin(), events.end(), [](const auto& ev) { return ev.first == 2U; }));
    }

    // Adjacent path 2a: Group 1 (L=0 at 0ms) PASSES -> all-skip Group 2 (L=0 at 0ms) -> Step 3 (at 10ms) FAILS.
    // Group 2 MUST finalize as Skipped (not NotRun) and on_step_ MUST fire for Group 2's skipped leaf!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(30, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}}, 10));

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_write = [](std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            if (ticket == 2)
            {
                op.targets[0].status = control::TargetStatus::Busy;
                op.targets[0].applied_writes = 0U;
                op.targets[0].reason = "step 3 busy";
            }
        };
        std::vector<std::pair<std::size_t, StepStatus>> events;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) { events.emplace_back(st.index, st.status); });
        eng.begin(b.connected_peers());
        CHECK(!eng.over());
        // Group 1 queued at 0ms -> deferred skipped leaf of Group 2 flushed via on_step_!
        CHECK(std::any_of(events.begin(), events.end(),
                          [](const auto& ev) { return ev.first == 2U && ev.second == StepStatus::Skipped; }));
        port.apply_due(at(0ms));
        // tick(0ms) sends Step 3 at 10ms -> Busy -> Failed; Group 1 is still Unfinished (not Failed), Group 2 is Skipped!
        // Also test when Step 3 fails at judge(20ms) after Group 1 has already Passed at tick(10ms):
        CHECK(eng.tick(at(0ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().parallel_groups[1].status == StepStatus::Skipped);
        CHECK(eng.run().parallel_groups[1].origin == at(0ms));
        CHECK(eng.run().parallel_groups[1].join == at(0ms));
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        // Same scenario where Step 3 fails at judge(20ms) after Group 1 Passed at tick(10ms):
        SpyPort port2;
        port2.peer_steps["Body"] = 10ms;
        ScenarioEngine eng2(b.s, 10ms, port2);
        eng2.begin(b.connected_peers());
        port2.apply_due(at(0ms));
        CHECK(!eng2.tick(at(0ms)));
        port2.apply_due(at(10ms));
        port2.results[2].targets[0].status = control::TargetStatus::Rejected;
        port2.results[2].targets[0].applied_at.reset();
        port2.results[2].targets[0].applied_writes = 0U;
        port2.results[2].targets[0].failed_write = 0U;
        CHECK(!eng2.tick(at(10ms)));
        CHECK(eng2.tick(at(20ms)));
        const ScenarioRun run2 = eng2.run();
        CHECK(run2.status == ScenarioStatus::Failed);
        CHECK(run2.parallel_groups[0].status == StepStatus::Passed);
        CHECK(run2.parallel_groups[1].status == StepStatus::Skipped);
        CHECK(run2.parallel_groups[1].origin == at(0ms));
        CHECK(run2.parallel_groups[1].join == at(0ms));
        CHECK(run2.steps[2].status == StepStatus::Failed);
    }

    // Adjacent path 2b: Group 1 (L=0 at 0ms) -> all-skip Group 2 (L=0 at 0ms) -> Step 3 (after_ms: 0, valid at 0ms).
    // All three execute cleanly at 0ms and pass!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(30, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}}, 0));

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(port.sent.size(), 2U);
        CHECK(port.sent[0].at == at(0ms));
        CHECK(port.sent[1].at == at(0ms));
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK(run.parallel_groups[1].status == StepStatus::Skipped);
        CHECK(run.parallel_groups[1].origin == at(0ms));
        CHECK(run.parallel_groups[1].join == at(0ms));
        CHECK(run.steps[2].status == StepStatus::Passed);
    }

    // Adjacent path 2c: Group 1 (L=0 at 0ms) -> Group 2 (L=0 at 0ms, valid set Body.y=2) both pass when Group 1 succeeds!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(
            20, 0, {{{{0, ScenarioBuilder::make_set(21, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}}}, 0);

        SpyPort port;
        const ScenarioRun run = run_with_spy(b.s, 10ms, port, b.connected_peers(), 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(port.sent.size(), 2U);
        CHECK(port.sent[0].at == at(0ms));
        CHECK(port.sent[1].at == at(0ms));
        CHECK(run.parallel_groups[0].status == StepStatus::Passed);
        CHECK(run.parallel_groups[0].origin == at(0ms));
        CHECK(run.parallel_groups[0].join == at(0ms));
        CHECK(run.parallel_groups[1].status == StepStatus::Passed);
        CHECK(run.parallel_groups[1].origin == at(0ms));
        CHECK(run.parallel_groups[1].join == at(0ms));
    }
}

TEST_CASE(scenario_parallel_lost_ticket_and_batched_refusal_issued_steps)
{
    // Bug 3 (E2.D): Immediately lost ticket (port_.result(ticket) == nullopt right after port_.write())
    // must stop submit_one() before issuing Write 2 in the same window!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 10,
            {
                {{{10, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}},
                {{{10, ScenarioBuilder::make_set(12, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}},
            });

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_result = [](std::uint64_t ticket, std::optional<control::OperationResult>& res) {
            if (ticket == 1)
            {
                res.reset();
            }
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(eng.tick(at(0ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].issued);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK(!run.steps[1].start.has_value());
        CHECK(!run.steps[1].end.has_value());
    }

    // Bug 4 (E2.C): Same-window batched refusal in taken_at_once() — both Write 1 and Write 2 are
    // handed to port_.write() (Queued, issued=true), then settle() turns ticket 1 Rejected.
    // Write 2 MUST finalize as Unfinished (preserving start, clearing end), NEVER NotRun, with 0 post-fail queries!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 10,
            {
                {{{10, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}},
                {{{10, ScenarioBuilder::make_set(12, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}},
            });

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        bool fail_seen = false;
        std::size_t queries_after_fail = 0;
        port.on_settle = [&]() {
            if (port.results.count(1))
            {
                auto& tr = port.results[1].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_writes = 0U;
                tr.failed_write = 0U;
                tr.reason = "rejected in settle";
            }
        };
        port.on_result = [&](std::uint64_t ticket, std::optional<control::OperationResult>& res) {
            if (fail_seen)
            {
                ++queries_after_fail;
            }
            if (ticket == 1 && res && res->targets[0].status == control::TargetStatus::Rejected)
            {
                fail_seen = true;
            }
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(eng.tick(at(0ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 2U);
        CHECK(fail_seen);
        CHECK_EQ(queries_after_fail, 0U);
        CHECK_EQ(port.wait_done_calls, 0U);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].issued);
        CHECK(run.steps[1].status == StepStatus::Unfinished);
        CHECK(run.steps[1].issued);
        CHECK(run.steps[1].start == at(10ms));
        CHECK(!run.steps[1].end.has_value());
    }

    // Adjacent path 4a: Batched refusal across two same-window parallel groups -> BOTH Group 2 and its issued leaf
    // consistently finalize as Unfinished (never Group Unfinished with leaf NotRun)!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(
            20, 0, {{{{0, ScenarioBuilder::make_set(21, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}}}, 0);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        bool fail_seen = false;
        std::size_t queries_after_fail = 0;
        port.on_settle = [&]() {
            if (port.results.count(1))
            {
                auto& tr = port.results[1].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_writes = 0U;
                tr.failed_write = 0U;
                tr.reason = "rejected in settle";
            }
        };
        port.on_result = [&](std::uint64_t ticket, std::optional<control::OperationResult>& res) {
            if (fail_seen)
            {
                ++queries_after_fail;
            }
            if (ticket == 1 && res && res->targets[0].status == control::TargetStatus::Rejected)
            {
                fail_seen = true;
            }
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 2U);
        CHECK(fail_seen);
        CHECK_EQ(queries_after_fail, 0U);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::Unfinished);
        CHECK(run.parallel_groups[1].origin == at(0ms));
        CHECK(run.parallel_groups[1].join == at(0ms));
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].issued);
        CHECK(run.steps[1].status == StepStatus::Unfinished);
        CHECK(run.steps[1].issued);
        CHECK(run.steps[1].start == at(0ms));
        CHECK(!run.steps[1].end.has_value());
    }

    // Adjacent path 4b: Legacy sequential scenario (parallel_groups empty) preserves NotRun on unstarted step 2
    // after same-window batched refusal in taken_at_once().
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_body, "y", control::ValueType::Integer);

        b.s.steps.push_back(ScenarioBuilder::make_set(1, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}}, 0, 10));
        b.s.steps.push_back(ScenarioBuilder::make_set(2, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}}, 0, 10));

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_settle = [&]() {
            if (port.results.count(1))
            {
                auto& tr = port.results[1].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_writes = 0U;
                tr.failed_write = 0U;
                tr.reason = "rejected in settle";
            }
        };
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(eng.tick(at(0ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.parallel_groups.empty());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 2U);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].start.has_value());
        CHECK(!run.steps[1].end.has_value());
    }
}

TEST_CASE(scenario_parallel_deferred_skipped_order_judge_failure_and_stop_boundary)
{
    // R2.A1: Same-window G1(set X=1) -> G2(all-skip L=0) -> Step 3(set Z=3) at 0ms.
    // on_step_ must fire G2's skipped leaf (#2) exactly once and BEFORE Step 3 (#3) starts!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_z = b.add_var(p_body, "z", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(30, {ScenarioWrite{v_z, control::Value{std::int64_t{3}}}}, 0));

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        std::vector<std::pair<std::size_t, StepStatus>> evs;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) { evs.emplace_back(st.index, st.status); });
        eng.begin(b.connected_peers());
        port.apply_due(at(0ms));
        CHECK(!eng.tick(at(0ms)));
        CHECK(eng.tick(at(10ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        const auto skip_count = static_cast<std::size_t>(std::count_if(
            evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 2U && ev.second == StepStatus::Skipped; }));
        CHECK_EQ(skip_count, 1U);
        const auto it1 = std::find_if(evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 1U; });
        const auto it2 = std::find_if(evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 2U; });
        const auto it3 = std::find_if(evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 3U; });
        CHECK(it1 != evs.end() && it2 != evs.end() && it3 != evs.end());
        CHECK(it1 < it2 && it2 < it3);
    }

    // R2.A9: Same-window G1(set X=1, Queued) -> G2(all-skip L=0) -> G3(set Z=3, immediate Busy).
    // G2 must fire on_step_(#2: skipped) before G3 fails and finalize as Skipped!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);
        const std::size_t v_z = b.add_var(p_body, "z", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);
        b.add_parallel_group(
            30, 0, {{{{0, ScenarioBuilder::make_set(31, {ScenarioWrite{v_z, control::Value{std::int64_t{3}}}})}}}}, 0);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        port.on_write = [](std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime,
                           control::OperationResult& op) {
            if (ticket == 2)
            {
                op.targets[0].status = control::TargetStatus::Busy;
                op.targets[0].applied_writes = 0U;
            }
        };
        std::vector<std::pair<std::size_t, StepStatus>> evs;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) { evs.emplace_back(st.index, st.status); });
        eng.begin(b.connected_peers());
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.parallel_groups[0].status == StepStatus::Unfinished);
        CHECK(run.parallel_groups[1].status == StepStatus::Skipped);
        CHECK(run.parallel_groups[1].origin == at(0ms));
        CHECK(run.parallel_groups[1].join == at(0ms));
        CHECK(run.parallel_groups[2].status == StepStatus::Failed);
        const auto it2 = std::find_if(evs.begin(), evs.end(),
                                      [](const auto& ev) { return ev.first == 2U && ev.second == StepStatus::Skipped; });
        const auto it3 = std::find_if(evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 3U; });
        CHECK(it2 != evs.end() && it3 != evs.end() && it2 < it3);
    }

    // R2.A4: G1(set X=1 @0ms) accepted in begin() -> G2(all-skip L=0 @0ms) announced -> G1 Rejected in judge(10ms).
    // G2 already executed and announced; judge() failure of G1 must NOT wipe G2 back to NotRun!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_x = b.add_var(p_body, "x", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        bool g2_announced = false;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) {
            if (st.index == 2U && st.status == StepStatus::Skipped && st.start == at(0ms))
            {
                g2_announced = true;
            }
        });
        eng.begin(b.connected_peers());
        CHECK(g2_announced);
        port.results[1].targets[0].status = control::TargetStatus::Rejected;
        port.results[1].targets[0].applied_writes = 0U;
        port.results[1].targets[0].failed_write = 0U;
        CHECK(!eng.tick(at(0ms)));
        CHECK(eng.tick(at(10ms)));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::Skipped);
        CHECK(run.parallel_groups[1].origin == at(0ms));
        CHECK(run.parallel_groups[1].join == at(0ms));
        CHECK(run.steps[1].start == at(0ms));
    }

    // R2.A5: S08 + all-skip G2(G=3000ms, L=0) -> Step 3(3010ms, issued). G1 Y@3000 Rejected at judge(3010ms).
    // G2 must stay Skipped (origin=3000ms) while Step 3 is Unfinished (issued=true)!
    {
        ScenarioBuilder b;
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_y = b.add_var(p_body, "Y", control::ValueType::Real);
        const std::size_t v_c = b.add_var(p_body, "complete", control::ValueType::Bool);

        b.add_parallel_group(10, 3000, {{{{0, ScenarioBuilder::make_ramp(11, v_y, 0.0, 80.0, 3000)}}}});
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(30, {ScenarioWrite{v_c, control::Value{true}}}, 10));

        SpyPort port;
        port.peer_steps["Body"] = 10ms;
        std::optional<std::uint64_t> y_end_ticket;
        port.on_write = [&](std::uint64_t ticket, const std::vector<control::PeerWrite>& ws, SimTime at_t,
                            control::OperationResult&) {
            if (at_t == at(3000ms) && ws.size() == 1 && ws[0].name == "Y")
            {
                y_end_ticket = ticket;
            }
        };
        bool g2_announced_3000 = false;
        ScenarioEngine eng(b.s, 10ms, port, [&](const ScenarioStepRun& st) {
            if (st.index == 2U && st.status == StepStatus::Skipped && st.start == at(3000ms))
            {
                g2_announced_3000 = true;
            }
        });
        eng.begin(b.connected_peers());
        for (SimTime t{}; !eng.over() && t <= at(3050ms); t += 10ms)
        {
            port.apply_due(t);
            if (y_end_ticket && t == at(3000ms))
            {
                auto& tr = port.results[*y_end_ticket].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_at.reset();
                tr.applied_writes = 0U;
                tr.failed_write = 0U;
            }
            if (eng.tick(t))
            {
                break;
            }
        }
        const ScenarioRun run = eng.run();
        CHECK(g2_announced_3000);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.parallel_groups[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[1].status == StepStatus::Skipped);
        CHECK(run.parallel_groups[1].origin == at(3000ms));
        CHECK(run.steps[1].start == at(3000ms));
        CHECK(run.steps[2].status == StepStatus::Unfinished);
        CHECK(run.steps[2].issued);
    }

    // R2.A6: Step 0(Slow.x @1ms, P=20ms, due=20ms) -> G1(all-skip @1ms) -> Step 2(Fast.y @1ms, P=5ms, Passed at 10ms).
    // Step 0 fails at judge(25ms): G1 (preceding Passed Step 2) MUST stay Skipped!
    {
        ScenarioBuilder b;
        const std::size_t p_slow = b.add_participant("Slow", 20ms);
        const std::size_t p_fast = b.add_participant("Fast", 5ms);
        const std::size_t v_x = b.add_var(p_slow, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_fast, "y", control::ValueType::Integer);

        b.s.steps.push_back(ScenarioBuilder::make_set(1, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}}, 0, 1));
        b.add_parallel_group(10, 0, {{{{0, ScenarioBuilder::make_skipped(11, 0)}}}}, 0);
        b.s.steps.push_back(ScenarioBuilder::make_set(20, {ScenarioWrite{v_y, control::Value{std::int64_t{2}}}}, 0));

        SpyPort port;
        port.peer_steps["Slow"] = 20ms;
        port.peer_steps["Fast"] = 5ms;
        ScenarioEngine eng(b.s, 5ms, port);
        eng.begin(b.connected_peers());
        for (SimTime t{}; !eng.over() && t <= at(40ms); t += 5ms)
        {
            port.apply_due(t);
            if (t == at(20ms) && port.results.count(2))
            {
                auto& tr = port.results[2].targets[0];
                tr.status = control::TargetStatus::Rejected;
                tr.applied_at.reset();
                tr.applied_writes = 0U;
            }
            if (eng.tick(t))
            {
                break;
            }
        }
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.parallel_groups[0].status == StepStatus::Skipped);
        CHECK(run.parallel_groups[0].origin == at(1ms));
        CHECK(run.steps[2].status == StepStatus::Passed);
    }

    // R2.A7: Cross-window deferral + stop_at_=15ms before Slow.x(due=20ms) ever sends ->
    // G1 NotRun, G2 still deferred so G2 also finalizes as NotRun (never Skipped without on_step_)!
    {
        ScenarioBuilder b;
        const std::size_t p_slow = b.add_participant("Slow", 20ms);
        const std::size_t v_x = b.add_var(p_slow, "x", control::ValueType::Integer);

        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}}})}}}}, 0,
            1);
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);

        SpyPort port;
        port.peer_steps["Slow"] = 20ms;
        std::vector<std::pair<std::size_t, StepStatus>> evs;
        ScenarioEngine eng(
            b.s, 10ms, port, [&](const ScenarioStepRun& st) { evs.emplace_back(st.index, st.status); }, nullptr,
            at(15ms));
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(15ms));
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.parallel_groups[0].status == StepStatus::NotRun);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.steps[1].start.has_value());
        CHECK(evs.empty());
    }

    // Adjacent path: begin_failing_tail() with a still-deferred all-skip G2 clears deferred_skipped_steps
    // and finalizes G2 as NotRun (0 post-fail queries/writes/on_step_ notifications).
    {
        ScenarioBuilder b;
        const std::size_t p_slow = b.add_participant("Slow", 30ms);
        const std::size_t p_body = b.add_participant("Body", 10ms);
        const std::size_t v_a = b.add_var(p_slow, "a", control::ValueType::Integer);
        const std::size_t v_out = b.add_var(p_body, "out", control::ValueType::Integer);

        ScenarioStep exp_st;
        exp_st.kind = StepKind::Expect;
        exp_st.line = 5;
        exp_st.at_ms = 0;
        exp_st.text = "expect Body.out == 99";
        ScenarioCondition cond;
        cond.variable = v_out;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{99}}});
        exp_st.conditions.push_back(std::move(cond));
        b.s.steps.push_back(std::move(exp_st));

        // G1 at 1ms (Slow.a due=30ms, still unsubmitted at tick(10ms)) + G2 all-skip at 1ms (deferred!).
        b.add_parallel_group(
            10, 0, {{{{0, ScenarioBuilder::make_set(11, {ScenarioWrite{v_a, control::Value{std::int64_t{1}}}})}}}}, 1);
        b.add_parallel_group(20, 0, {{{{0, ScenarioBuilder::make_skipped(21, 0)}}}}, 0);

        SpyPort port;
        port.peer_steps["Slow"] = 30ms;
        port.peer_steps["Body"] = 10ms;
        TimelineRecord rec(b.s);
        std::vector<std::pair<std::size_t, StepStatus>> evs;
        ScenarioEngine eng(
            b.s, 10ms, port, [&](const ScenarioStepRun& st) { evs.emplace_back(st.index, st.status); }, &rec,
            std::nullopt, 30ms);
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        auto s0 = std::make_shared<control::Snapshot>();
        s0->time = at(0ms);
        s0->values = {control::Value{std::int64_t{0}}};
        eng.sample(1, s0);
        CHECK(!eng.tick(at(10ms))); // expect fails at 0ms -> enters FailingTail while G2 is still deferred!
        CHECK(eng.in_failing_tail());
        const std::size_t q_at_tail = port.result_calls;
        const std::size_t w_at_tail = port.sent.size();
        for (SimTime t = at(20ms); !eng.over() && t <= at(50ms); t += 10ms)
        {
            eng.tick(t);
        }
        const ScenarioRun run = eng.run();
        CHECK(eng.over());
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.result_calls, q_at_tail);
        CHECK_EQ(port.sent.size(), w_at_tail);
        CHECK_EQ(port.wait_done_calls, 0U);
        CHECK(run.parallel_groups[0].status == StepStatus::NotRun);
        CHECK(run.parallel_groups[1].status == StepStatus::NotRun);
        CHECK(!run.parallel_groups[1].origin.has_value());
        CHECK(!run.steps[2].start.has_value());
        CHECK(std::none_of(evs.begin(), evs.end(), [](const auto& ev) { return ev.first == 3U; }));
    }
}

TEST_CASE(scenario_set_strict_write_verification_evidence_table)
{
    const auto make_two_peer_scenario = []() {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 1ms);
        const std::size_t p_b = b.add_participant("B", 1ms);
        const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Integer);
        const std::size_t v_b = b.add_var(p_b, "level", control::ValueType::Integer);
        b.s.steps.push_back(ScenarioBuilder::make_set(
            10, {ScenarioWrite{v_a, control::Value{std::int64_t{2}}},
                 ScenarioWrite{v_b, control::Value{std::int64_t{3}}}},
            10));
        return std::tuple{std::move(b), v_a, v_b};
    };

    const auto run_to_judge = [&](const Scenario& s, const std::vector<EnginePeer>& peers, SpyPort& port,
                                  const std::function<void(control::OperationResult&)>& mutate_before_judge,
                                  TimelineRecord* rec = nullptr) {
        ScenarioEngine eng(s, 1ms, port, {}, rec);
        eng.begin(peers);
        for (int ms = 0; ms <= 10; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
            if (ms == 10)
            {
                port.apply_due(at(10ms));
                if (mutate_before_judge)
                {
                    mutate_before_judge(port.results.at(1));
                }
            }
        }
        CHECK(eng.tick(at(11ms)));
        return eng.run();
    };

    // 1. Happy paths: A & B both valid, arrival order inverted ([B, A]), and same-value re-set + next step.
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, {});
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(10ms)));
        CHECK_EQ(port.sent.size(), 1U);
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            std::reverse(op.targets.begin(), op.targets.end());
            CHECK(op.targets[0].peer == "B");
            CHECK(op.targets[1].peer == "A");
        });
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK_EQ(port.sent.size(), 1U);
    }
    // Same-value re-set: passes when second op also has full valid targets, fails if B is dropped on re-set.
    for (const bool drop_b_on_reset : {false, true})
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        b.s.steps.push_back(ScenarioBuilder::make_set(
            20, {ScenarioWrite{v_a, control::Value{std::int64_t{2}}},
                 ScenarioWrite{v_b, control::Value{std::int64_t{3}}}},
            10));
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 21 && !eng.over(); ++ms)
        {
            port.apply_due(at(std::chrono::milliseconds(ms)));
            if (drop_b_on_reset && ms == 21 && port.results.count(2))
            {
                port.results[2].targets.pop_back();
            }
            eng.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(eng.over());
        CHECK_EQ(port.sent.size(), 2U);
        if (!drop_b_on_reset)
        {
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].status == StepStatus::Passed);
            CHECK(eng.run().steps[1].status == StepStatus::Passed);
        }
        else
        {
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Passed);
            CHECK(eng.run().steps[1].status == StepStatus::Failed);
            CHECK(eng.run().steps[1].message.find("'B'") != std::string::npos);
            CHECK(eng.run().steps[1].message.find("missing target result") != std::string::npos);
        }
    }

    // 2. Structural anomalies: B missing, A duplicated, 0 target results, unexpected peer.
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        TimelineRecord rec(b.s);
        const ScenarioRun run = run_to_judge(
            b.s, b.connected_peers(), port, [](control::OperationResult& op) { op.targets.pop_back(); }, &rec);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("missing target result") != std::string::npos);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->writes.size(), 2U);
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets.back() = op.targets.front(); // [A, A]
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("duplicate target results") != std::string::npos);
        CHECK(run.steps[0].message.find("'A'") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(!run.steps[0].failure->writes[0].applied.has_value());
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run =
            run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) { op.targets.clear(); });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("no target results") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(!run.steps[0].failure->writes[0].applied.has_value());
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets.push_back(control::TargetResult{"Ghost", control::TargetStatus::Applied, at(10ms), false, "", 1U});
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'Ghost'") != std::string::npos);
    }

    // 3. Mismatch anomalies: applied count shortfall (and missing count), wrong timestamp (and missing),
    //    wrong sequence number, sequence 0 sentinel, and omitted request metadata.
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets[1].applied_writes = 0U; // shortfall: 0 vs expected 1
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].message.find("applied_writes = 0 (expected 1)") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
    }
    // Multi-write peer count shortfall (1 vs expected 2) and missing applied_writes.
    for (const bool omit_count : {false, true})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 1ms);
        const std::size_t p_b = b.add_participant("B", 1ms);
        const std::size_t v_a1 = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v_a2 = b.add_var(p_a, "y", control::ValueType::Integer);
        const std::size_t v_b1 = b.add_var(p_b, "z", control::ValueType::Integer);
        b.s.steps.push_back(ScenarioBuilder::make_set(
            10, {ScenarioWrite{v_a1, control::Value{std::int64_t{1}}},
                 ScenarioWrite{v_a2, control::Value{std::int64_t{2}}},
                 ScenarioWrite{v_b1, control::Value{std::int64_t{3}}}},
            10));
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [&](control::OperationResult& op) {
            if (omit_count)
            {
                op.targets[0].applied_writes.reset();
            }
            else
            {
                op.targets[0].applied_writes = 1U; // expected 2
            }
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'A'") != std::string::npos);
        CHECK(run.steps[0].message.find(omit_count ? "applied_writes = missing (expected 2)"
                                                   : "applied_writes = 1 (expected 2)") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(!run.steps[0].failure->writes[0].applied.has_value());
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
        CHECK(run.steps[0].failure->writes[2].applied == std::optional<bool>(true));
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets[1].applied_at = at(9ms); // expected 10ms
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].message.find("at 9 ms, expected 10 ms") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));
        CHECK(run.steps[0].failure->writes[1].applied == std::optional<bool>(true));
        CHECK(run.steps[0].failure->writes[1].expected_apply_at == std::optional<SimTime>(at(10ms)));
        CHECK(run.steps[0].failure->writes[1].actual_apply_at == std::optional<SimTime>(at(9ms)));
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.seq += 12U;
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("sequence 13") != std::string::npos);
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.seq = 0U; // sentinel 0 must never pass
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("sequence 0") != std::string::npos);
    }
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.request.writes.clear();
            op.request.at.reset();
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("request metadata is missing") != std::string::npos);
    }

    // 4. Explicit rejection (B Rejected while A Applied) vs unarrived (B Queued) vs receipt Busy/Invalid.
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets[1].status = control::TargetStatus::Rejected;
            op.targets[1].applied_at.reset();
            op.targets[1].applied_writes = 0U;
            op.targets[1].failed_write = 0U;
            op.targets[1].reason = "refused";
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].message.find("the ECU rejected it (refused)") != std::string::npos);
        CHECK(run.steps[0].message.find("no result came") == std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));  // A preserved!
        CHECK(run.steps[0].failure->writes[1].applied == std::optional<bool>(false)); // B rejected!
        CHECK(run.steps[0].failure->writes[1].reason == "refused");
        CHECK_EQ(port.sent.size(), 1U); // no auto-retry
    }
    // Unarrived at deadline: distinct message from rejection, A preserved, B unknown (nullopt).
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        const ScenarioRun run = run_to_judge(b.s, b.connected_peers(), port, [](control::OperationResult& op) {
            op.targets[1].status = control::TargetStatus::Queued;
            op.targets[1].applied_at.reset();
            op.targets[1].applied_writes.reset();
        });
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].message.find("it was queued, but no result came") != std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));
        CHECK(!run.steps[0].failure->writes[1].applied.has_value());
        CHECK_EQ(port.sent.size(), 1U);
    }
    // Receipt-time Busy and Invalid on B: fail immediately on receipt without auto-retry, stopping later steps.
    for (const control::TargetStatus receipt_status : {control::TargetStatus::Busy, control::TargetStatus::Invalid})
    {
        auto [b, v_a, v_b] = make_two_peer_scenario();
        b.s.steps.push_back(ScenarioBuilder::make_set(20, {ScenarioWrite{v_a, control::Value{std::int64_t{9}}}}, 0));
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        port.on_write = [&](std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime,
                            control::OperationResult& op) {
            if (ticket == 1)
            {
                op.targets[0].status = control::TargetStatus::Applied;
                op.targets[0].applied_at = at(10ms);
                op.targets[0].applied_writes = 1U;
                op.targets[1].status = receipt_status;
                op.targets[1].applied_writes = 0U;
                op.targets[1].reason = receipt_status == control::TargetStatus::Busy ? "queue full" : "bad value";
            }
        };
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            const bool done = eng.tick(at(std::chrono::milliseconds(ms)));
            if (ms < 9)
            {
                CHECK(!done);
            }
            else
            {
                CHECK(done); // fails immediately at tick(9ms) receipt, before judge(11ms)!
            }
        }
        const ScenarioRun run = eng.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(port.sent.size(), 1U); // no auto-retry and step 2 was never sent!
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(run.steps[0].message.find("was not taken by participant 'B'") != std::string::npos);
        CHECK(run.steps[0].message.find(receipt_status == control::TargetStatus::Busy ? "queue full" : "bad value") !=
              std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        CHECK(run.steps[0].failure->writes[0].applied == std::optional<bool>(true));  // A preserved!
        CHECK(run.steps[0].failure->writes[1].applied == std::optional<bool>(false)); // B refused!
    }
}

TEST_CASE(scenario_set_terminal_and_late_within_deadline)
{
    const auto make_end_scenario = [](std::optional<std::int64_t> end_ms) {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 1ms);
        const std::size_t p_b = b.add_participant("B", 1ms);
        const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Integer);
        const std::size_t v_b = b.add_var(p_b, "level", control::ValueType::Integer);
        b.s.end_ms = end_ms;
        b.s.steps.push_back(ScenarioBuilder::make_set(
            10, {ScenarioWrite{v_a, control::Value{std::int64_t{2}}},
                 ScenarioWrite{v_b, control::Value{std::int64_t{3}}}},
            10));
        return b;
    };

    // 1. Non-terminal late-within-deadline: A & B stay Sent/Queued at receipt (tick 9) and at tick 10;
    //    B arrives after A before deadline tick 11 (reversed targets [B, A]) -> passes at tick 11.
    {
        ScenarioBuilder b = make_end_scenario(std::nullopt);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        // Only A has applied at tick(10ms); B is still Queued — must NOT fail prematurely.
        port.results[1].targets[0].status = control::TargetStatus::Applied;
        port.results[1].targets[0].applied_at = at(10ms);
        port.results[1].targets[0].applied_writes = 1U;
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.over());
        // B arrives within valid deadline before judge(11ms), with inverted target order.
        port.apply_due(at(10ms));
        std::reverse(port.results[1].targets.begin(), port.results[1].targets.end());
        CHECK(eng.tick(at(11ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }

    // 2. Terminal end_ms=10 ready: both A & B Applied at wait_done(10ms) -> passes at tick 10.
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        port.apply_due(at(10ms));
        CHECK(eng.tick(at(10ms)));
        CHECK_EQ(port.wait_done_calls, 1U);
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // 3. Terminal end_ms=10 deferred (late within valid deadline): A Applied, B still Queued at wait_done(10ms)
    //    -> neither passes nor fails at tick 10; B completes before tick 11 -> passes at tick 11.
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        port.results[1].targets[0].status = control::TargetStatus::Applied;
        port.results[1].targets[0].applied_at = at(10ms);
        port.results[1].targets[0].applied_writes = 1U;
        CHECK(!eng.tick(at(10ms)));
        CHECK_EQ(port.wait_done_calls, 1U);
        CHECK(!eng.over());
        port.apply_due(at(10ms));
        CHECK(eng.tick(at(11ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // 4. Terminal end_ms=10 unarrived at deadline: B remains Queued at wait_done(10ms) and judge(11ms) -> Failed.
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        port.results[1].targets[0].status = control::TargetStatus::Applied;
        port.results[1].targets[0].applied_at = at(10ms);
        port.results[1].targets[0].applied_writes = 1U;
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(11ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].message.find("'B'") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("no result came") != std::string::npos);
    }

    // 5. Terminal end_ms=10 cut short while B is still unarrived -> Incomplete (never Passed).
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.over());
        eng.cut_short();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
    }

    // 6. Terminal end_ms=10 missing target (B dropped at wait_done) -> Failed immediately at tick 10.
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        port.apply_due(at(10ms));
        port.results[1].targets.pop_back(); // drop B
        CHECK(eng.tick(at(10ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].message.find("missing target result") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("'B'") != std::string::npos);
    }

    // 7. Terminal end_ms=10 with A still Queued and B already Rejected -> fails at tick 10 blaming B (not A).
    {
        ScenarioBuilder b = make_end_scenario(10);
        SpyPort port;
        port.peer_steps["A"] = 1ms;
        port.peer_steps["B"] = 1ms;
        ScenarioEngine eng(b.s, 1ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 9; ++ms)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        port.results[1].targets[1].status = control::TargetStatus::Rejected;
        port.results[1].targets[1].applied_writes = 0U;
        port.results[1].targets[1].failed_write = 0U;
        port.results[1].targets[1].reason = "refused";
        CHECK(eng.tick(at(10ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].message.find("was not applied by participant 'B'") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("refused") != std::string::npos);
    }
}

TEST_CASE(scenario_wave_and_dither_strict_write_verification)
{
    enum class Fault
    {
        None,
        DropTarget,
        ShortCount,
        WrongTime,
        ZeroSeq,
        OmitRequest,
    };

    // 1. Wave / ramp motion path uses the same strict write verification.
    for (const Fault fault :
         {Fault::None, Fault::DropTarget, Fault::ShortCount, Fault::WrongTime, Fault::ZeroSeq, Fault::OmitRequest})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Real);
        ScenarioStep step;
        step.line = 10;
        step.kind = StepKind::Ramp;
        step.at_ms = 0;
        ScenarioMotion m;
        m.variable = v_a;
        m.shape = std::make_shared<LinearRamp>(10.0, 20);
        m.length_ms = 20;
        m.base = 0.0;
        step.motions.push_back(std::move(m));
        b.s.steps.push_back(std::move(step));

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            port.apply_due(at(std::chrono::milliseconds(ms)));
            if (ms == 10 && port.results.count(1))
            {
                auto& op = port.results[1];
                if (fault == Fault::DropTarget)
                {
                    op.targets.clear();
                }
                else if (fault == Fault::ShortCount)
                {
                    op.targets[0].applied_writes = 0U;
                }
                else if (fault == Fault::WrongTime)
                {
                    op.targets[0].applied_at = at(5ms);
                }
                else if (fault == Fault::ZeroSeq)
                {
                    op.seq = 0U;
                }
                else if (fault == Fault::OmitRequest)
                {
                    op.request.writes.clear();
                    op.request.at.reset();
                }
            }
            eng.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(eng.over());
        if (fault == Fault::None)
        {
            CHECK(eng.run().status == ScenarioStatus::Passed);
        }
        else
        {
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].code == "scenario-write");
        }
    }

    // 2. Multi-target dither step (write.dither) uses the same strict verification.
    for (const Fault fault :
         {Fault::None, Fault::DropTarget, Fault::ShortCount, Fault::WrongTime, Fault::ZeroSeq, Fault::OmitRequest})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t p_b = b.add_participant("B", 10ms);
        const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Real);
        const std::size_t v_b = b.add_var(p_b, "level", control::ValueType::Real);
        b.s.steps.push_back(ScenarioBuilder::make_set(
            10, {ScenarioWrite{v_a, control::Value{10.0}}, ScenarioWrite{v_b, control::Value{20.0}}}, 0));
        ScenarioStep dither;
        dither.line = 20;
        dither.kind = StepKind::Dither;
        dither.at_ms = 10;
        dither.overlays.push_back(ScenarioOverlay{v_a, std::make_shared<ConstDither>(1.0), "", 20, ""});
        dither.overlays.push_back(ScenarioOverlay{v_b, std::make_shared<ConstDither>(2.0), "", 20, ""});
        b.s.steps.push_back(std::move(dither));

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        port.peer_steps["B"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 30 && !eng.over(); ms += 10)
        {
            port.apply_due(at(std::chrono::milliseconds(ms)));
            if (ms == 20 && port.results.count(2))
            {
                auto& op = port.results[2]; // ticket 2 is the dither step at 10ms
                if (fault == Fault::None)
                {
                    std::reverse(op.targets.begin(), op.targets.end());
                }
                else if (fault == Fault::DropTarget)
                {
                    op.targets.pop_back();
                }
                else if (fault == Fault::ShortCount)
                {
                    op.targets[1].applied_writes = 0U;
                }
                else if (fault == Fault::WrongTime)
                {
                    op.targets[1].applied_at = at(15ms);
                }
                else if (fault == Fault::ZeroSeq)
                {
                    op.seq = 0U;
                }
                else if (fault == Fault::OmitRequest)
                {
                    op.request.writes.clear();
                    op.request.at.reset();
                }
            }
            eng.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(eng.over());
        if (fault == Fault::None)
        {
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[1].status == StepStatus::Passed);
        }
        else
        {
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[1].status == StepStatus::Failed);
            CHECK(eng.run().steps[1].code == "scenario-write");
        }
    }

    // 3. Background dither grid writes (write.grid) before end_ms also enforce strict verification.
    for (const Fault fault :
         {Fault::None, Fault::DropTarget, Fault::ShortCount, Fault::WrongTime, Fault::ZeroSeq, Fault::OmitRequest})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t p_b = b.add_participant("B", 10ms);
        const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Real);
        const std::size_t v_b = b.add_var(p_b, "level", control::ValueType::Real);
        b.s.end_ms = 30;
        b.s.inputs.push_back(ScenarioOverlay{v_a, std::make_shared<ConstDither>(1.0), "", 5, ""});
        b.s.inputs.push_back(ScenarioOverlay{v_b, std::make_shared<ConstDither>(2.0), "", 5, ""});
        b.s.steps.push_back(ScenarioBuilder::make_set(
            10, {ScenarioWrite{v_a, control::Value{10.0}}, ScenarioWrite{v_b, control::Value{20.0}}}, 0));

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        port.peer_steps["B"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        for (int ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            port.apply_due(at(std::chrono::milliseconds(ms)));
            if (ms == 20 && port.results.count(2))
            {
                auto& op = port.results[2]; // ticket 2 is the background dither grid write at 10ms
                if (fault == Fault::DropTarget)
                {
                    op.targets.pop_back();
                }
                else if (fault == Fault::ShortCount)
                {
                    op.targets[1].applied_writes = 0U;
                }
                else if (fault == Fault::WrongTime)
                {
                    op.targets[1].applied_at = at(15ms);
                }
                else if (fault == Fault::ZeroSeq)
                {
                    op.seq = 0U;
                }
                else if (fault == Fault::OmitRequest)
                {
                    op.request.writes.clear();
                    op.request.at.reset();
                }
            }
            eng.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(eng.over());
        if (fault == Fault::None)
        {
            CHECK(eng.run().status == ScenarioStatus::Passed);
        }
        else
        {
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().code == "scenario-write");
        }
    }

    // 4. Grid dither double-faults: verified failure evidence must never be overwritten by legacy
    //    failed_write() (neither on undecided-step nor on post-steps kNoStep grid failures).
    {
        enum class GridDoubleFault
        {
            CorruptAppliedB,
            DuplicateB,
            MissingB,
        };
        for (const bool post_steps : {false, true})
        {
            for (const GridDoubleFault kind :
                 {GridDoubleFault::CorruptAppliedB, GridDoubleFault::DuplicateB, GridDoubleFault::MissingB})
            {
                ScenarioBuilder b;
                const std::size_t p_a = b.add_participant("A", 10ms);
                const std::size_t p_b = b.add_participant("B", 10ms);
                const std::size_t v_a = b.add_var(p_a, "level", control::ValueType::Real);
                const std::size_t v_b = b.add_var(p_b, "level", control::ValueType::Real);
                b.s.end_ms = 30;
                b.s.inputs.push_back(ScenarioOverlay{v_a, std::make_shared<ConstDither>(1.0), "", 5, ""});
                b.s.inputs.push_back(ScenarioOverlay{v_b, std::make_shared<ConstDither>(2.0), "", 5, ""});
                b.s.steps.push_back(ScenarioBuilder::make_set(
                    10, {ScenarioWrite{v_a, control::Value{10.0}}, ScenarioWrite{v_b, control::Value{20.0}}}, 0));
                if (!post_steps)
                {
                    b.s.steps.push_back(ScenarioBuilder::make_set(
                        20, {ScenarioWrite{v_a, control::Value{15.0}}}, 20)); // undecided at 20ms
                }

                SpyPort port;
                port.peer_steps["A"] = 10ms;
                port.peer_steps["B"] = 10ms;
                TimelineRecord rec(b.s);
                ScenarioEngine eng(b.s, 10ms, port, {}, &rec);
                eng.begin(b.connected_peers());
                for (int ms = 0; ms <= 40 && !eng.over(); ms += 10)
                {
                    port.apply_due(at(std::chrono::milliseconds(ms)));
                    if (ms == 20 && port.results.count(2))
                    {
                        auto& op = port.results[2]; // grid write at 10ms targeting [A, B]
                        op.targets[0].status = control::TargetStatus::Rejected;
                        op.targets[0].applied_at.reset();
                        op.targets[0].applied_writes = 0U;
                        op.targets[0].failed_write = 0U;
                        op.targets[0].reason = "A rejected";
                        if (kind == GridDoubleFault::CorruptAppliedB)
                        {
                            op.targets[1].status = control::TargetStatus::Applied;
                            op.targets[1].applied_at.reset();
                            op.targets[1].applied_writes = 0U;
                        }
                        else if (kind == GridDoubleFault::DuplicateB)
                        {
                            control::TargetResult b_rej{"B", control::TargetStatus::Rejected, std::nullopt, false,
                                                        "B rejected", 0U, 0U};
                            control::TargetResult b_app{"B", control::TargetStatus::Applied, at(10ms), false, "", 1U};
                            op.targets.pop_back();
                            op.targets.push_back(b_rej);
                            op.targets.push_back(b_app);
                        }
                        else
                        {
                            op.targets.pop_back(); // missing B
                        }
                    }
                    eng.tick(at(std::chrono::milliseconds(ms)));
                }
                CHECK(eng.over());
                const ScenarioRun& run = eng.run();
                CHECK(run.status == ScenarioStatus::Failed);
                // B's written point in TimelineRecord must be marked refused (not falsely applied).
                const auto& series_b = rec.series()[v_b];
                CHECK(!series_b.written.empty());
                CHECK(series_b.written.back().refused);
                if (!post_steps)
                {
                    CHECK(run.steps[1].status == StepStatus::Failed);
                    CHECK(run.steps[1].failure.has_value());
                    CHECK_EQ(run.steps[1].failure->writes.size(), 2U);
                    CHECK(run.steps[1].failure->writes[0].applied == std::optional<bool>(false));
                    CHECK(!run.steps[1].failure->writes[1].applied.has_value());
                    CHECK(!run.steps[1].failure->writes[1].reason.empty());
                    CHECK(rec.failures()[1].has_value());
                    CHECK(!rec.failures()[1]->writes[1].applied.has_value());
                    CHECK(!rec.failures()[1]->writes[1].reason.empty());
                }
            }
        }
    }
}

TEST_CASE(scenario_mixed_target_failure_order_invariance_and_superseded)
{
    // 1. Real control::Hub + control::Agent order-invariance:
    //    Parallel set targeting A and B where A disconnects after queuing while B's setter throws
    //    must preserve independent Rejected failure across superseded() regardless of {A, B} vs {B, A}.
    struct InProcessLink final : control::AgentLink
    {
        control::Hub& hub;
        control::Agent& agent;
        control::ConnectionId conn = 0;

        InProcessLink(control::Hub& h, control::Agent& a) : hub(h), agent(a) {}

        bool send(const control::Command& cmd) override
        {
            const control::SubmitResult ack = agent.submit(cmd);
            hub.agent_submitted(conn, cmd.seq, ack);
            return true;
        }
    };

    struct DirectHubPort final : ScenarioPort
    {
        control::Hub& hub;
        explicit DirectHubPort(control::Hub& h) : hub(h) {}
        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at_t) override
        {
            control::OperationRequest req;
            req.writes = std::move(writes);
            req.at = at_t;
            req.late = control::LatePolicy::Reject;
            return hub.write(std::move(req));
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override { return hub.operation(ticket); }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override
        {
            return hub.operation(ticket);
        }
    };

    const auto run_real_hub = [](bool a_first, bool b_rejects) {
        control::Hub hub;
        control::Agent agent_a({.sample_period = 10ms});
        control::Agent agent_b({.sample_period = 10ms});
        std::int64_t ax = 0;
        std::int64_t by = 0;
        agent_a.input("x", &ax);
        agent_b.input(
            "y", [&]() { return by; },
            [&](std::int64_t v) {
                if (b_rejects)
                {
                    throw std::runtime_error("B setter rejected");
                }
                by = v;
            });
        agent_a.complete_schema();
        agent_b.complete_schema();

        auto link_a = std::make_shared<InProcessLink>(hub, agent_a);
        auto link_b = std::make_shared<InProcessLink>(hub, agent_b);
        link_a->conn = hub.agent_connected(control::PeerHello{"A", "inc-a", agent_a.schema(), 16, std::nullopt, true,
                                                              10ms, 10ms},
                                           link_a);
        link_b->conn = hub.agent_connected(control::PeerHello{"B", "inc-b", agent_b.schema(), 16, std::nullopt, true,
                                                              10ms, 10ms},
                                           link_b);

        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t p_b = b.add_participant("B", 10ms);
        const std::size_t v_x = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_b, "y", control::ValueType::Integer);
        std::vector<ScenarioWrite> writes;
        if (a_first)
        {
            writes.push_back(ScenarioWrite{v_x, control::Value{std::int64_t{1}}});
            writes.push_back(ScenarioWrite{v_y, control::Value{std::int64_t{2}}});
        }
        else
        {
            writes.push_back(ScenarioWrite{v_y, control::Value{std::int64_t{2}}});
            writes.push_back(ScenarioWrite{v_x, control::Value{std::int64_t{1}}});
        }
        b.add_parallel_group(10, 10, {{{{10, ScenarioBuilder::make_set(11, std::move(writes))}}}});

        DirectHubPort port(hub);
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin({EnginePeer{true, agent_a.schema()}, EnginePeer{true, agent_b.schema()}});
        CHECK(!eng.tick(at(0ms))); // submits write for 10ms and queues it on both agents

        // ECU A disconnects after queuing; ECU B steps at 10ms and reports its result to Hub.
        hub.agent_disconnected(link_a->conn);
        agent_b.on_pre_step(at(10ms));
        agent_b.on_step_begin(at(10ms));
        agent_b.on_step_end(at(10ms));
        std::vector<control::CommandResult> drained;
        agent_b.drain_results(drained);
        for (const control::CommandResult& cr : drained)
        {
            hub.agent_result(link_b->conn, cr);
        }

        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        eng.superseded();
        agent_a.finish();
        agent_b.finish();
        return eng.run();
    };

    // Both target orders keep Failed after superseded() and report B's independent rejection.
    for (const bool a_first : {true, false})
    {
        const ScenarioRun run = run_real_hub(a_first, /*b_rejects=*/true);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].message.find("'B'") != std::string::npos);
        CHECK(run.steps[0].message.find("B setter rejected") != std::string::npos);
    }
    // Control: A disconnects while B applies cleanly -> no independent failure -> superseded() yields Incomplete.
    {
        const ScenarioRun run = run_real_hub(/*a_first=*/true, /*b_rejects=*/false);
        CHECK(run.status == ScenarioStatus::Incomplete);
    }

    // 2. Synthetic mixed failures: non-independent A (Disconnected/Queued/Cancelled) before
    //    independent B (Rejected, missing, or corrupt Applied) must never lose independent_failure.
    enum class MixedCase
    {
        DisconnectedAndRejected,
        DisconnectedAndMissingB,
        DisconnectedAndShortB,
        QueuedAndRejected,
        CancelledAndRejected,
    };
    for (const MixedCase mc :
         {MixedCase::DisconnectedAndRejected, MixedCase::DisconnectedAndMissingB, MixedCase::DisconnectedAndShortB,
          MixedCase::QueuedAndRejected, MixedCase::CancelledAndRejected})
    {
        ScenarioBuilder b;
        const std::size_t p_a = b.add_participant("A", 10ms);
        const std::size_t p_b = b.add_participant("B", 10ms);
        const std::size_t v_x = b.add_var(p_a, "x", control::ValueType::Integer);
        const std::size_t v_y = b.add_var(p_b, "y", control::ValueType::Integer);
        b.add_parallel_group(
            10, 10,
            {{{{10, ScenarioBuilder::make_set(11, {ScenarioWrite{v_x, control::Value{std::int64_t{1}}},
                                                   ScenarioWrite{v_y, control::Value{std::int64_t{2}}}})}}}});

        SpyPort port;
        port.peer_steps["A"] = 10ms;
        port.peer_steps["B"] = 10ms;
        ScenarioEngine eng(b.s, 10ms, port);
        eng.begin(b.connected_peers());
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));

        auto& op = port.results.at(1);
        op.targets[0].applied_at.reset();
        op.targets[0].applied_writes.reset();
        if (mc == MixedCase::QueuedAndRejected)
        {
            op.targets[0].status = control::TargetStatus::Queued;
        }
        else if (mc == MixedCase::CancelledAndRejected)
        {
            op.targets[0].status = control::TargetStatus::Cancelled;
            op.targets[0].applied_writes = 0U;
        }
        else
        {
            op.targets[0].status = control::TargetStatus::Disconnected;
        }

        if (mc == MixedCase::DisconnectedAndMissingB)
        {
            op.targets.pop_back();
        }
        else if (mc == MixedCase::DisconnectedAndShortB)
        {
            op.targets[1].status = control::TargetStatus::Applied;
            op.targets[1].applied_at = at(10ms);
            op.targets[1].applied_writes = 0U;
        }
        else
        {
            op.targets[1].status = control::TargetStatus::Rejected;
            op.targets[1].applied_at.reset();
            op.targets[1].applied_writes = 0U;
            op.targets[1].failed_write = 0U;
            op.targets[1].reason = "B refused";
        }

        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].message.find("'B'") != std::string::npos);
        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Failed);
    }
}
