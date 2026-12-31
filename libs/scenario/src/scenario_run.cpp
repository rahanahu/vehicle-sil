// SPDX-License-Identifier: MIT
//
// ScenarioEngine orchestrator, public lifecycle, status helpers, and virtual-time grid queries.
// Internal responsibilities are split across:
// - scenario_run_steps.cpp: step progression state machine
// - scenario_run_writes.cpp: input lines, dithers, write batching, and write-result judgment
// - scenario_run_observe.cpp: sample observation and Watch condition evaluation
// - scenario_run_record.cpp: post-failure tail recording and timeline closure
// - scenario_failure.cpp: failure messages and TimelineFailure extraction
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <numeric>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

namespace detail {

std::string ms_text(SimTime t)
{
    const std::int64_t ns = to_ns(t);
    if (ns % kNanosPerMilli == 0)
    {
        return std::to_string(ns / kNanosPerMilli);
    }
    std::array<char, 32> buffer{};
    const auto result =
        std::to_chars(buffer.data(), buffer.data() + buffer.size(), static_cast<double>(ns) / static_cast<double>(kNanosPerMilli));
    return std::string(buffer.data(), result.ptr);
}

} // namespace detail

using detail::at_ms;

namespace {

template <class ExtraVar>
void bind_extra_variable(ExtraVar& ev, const EnginePeer& peer)
{
    if (!peer.connected)
    {
        return;
    }
    const auto& schema = peer.schema;
    const auto it = std::find_if(schema.begin(), schema.end(),
                                 [&ev](const control::VariableInfo& info) { return info.name == ev.name; });
    if (it != schema.end() && it->type == ev.type &&
        (ev.type != control::ValueType::Enum || enum_items_match(it->items, ev.items)))
    {
        ev.index = static_cast<std::size_t>(it - schema.begin());
    }
}

} // namespace

const char* step_status_name(StepStatus status)
{
    switch (status)
    {
    case StepStatus::NotRun: return "not_run";
    case StepStatus::Running: return "running";
    case StepStatus::Passed: return "passed";
    case StepStatus::Failed: return "failed";
    case StepStatus::Unfinished: return "unfinished";
    case StepStatus::Skipped: return "skipped";
    }
    return "not_run";
}

const char* step_result_text(StepStatus status)
{
    switch (status)
    {
    case StepStatus::NotRun: return "not run";
    case StepStatus::Running: return "running";
    case StepStatus::Passed: return "ok";
    case StepStatus::Failed: return "FAILED";
    case StepStatus::Unfinished: return "unfinished";
    case StepStatus::Skipped: return "skipped";
    }
    return "not run";
}

std::size_t ScenarioRun::skipped() const
{
    return static_cast<std::size_t>(std::count_if(steps.begin(), steps.end(), [](const ScenarioStepRun& step) {
        return step.status == StepStatus::Skipped;
    }));
}

std::size_t ScenarioRun::unchecked_expects() const
{
    return static_cast<std::size_t>(std::count_if(steps.begin(), steps.end(), [](const ScenarioStepRun& step) {
        return step.status != StepStatus::Skipped && !step.expect_skipped.empty();
    }));
}

const char* scenario_status_name(ScenarioStatus status)
{
    switch (status)
    {
    case ScenarioStatus::NotRun: return "not_run";
    case ScenarioStatus::Passed: return "passed";
    case ScenarioStatus::Failed: return "failed";
    case ScenarioStatus::Incomplete: return "incomplete";
    }
    return "not_run";
}

ScenarioRun scenario_not_run(const Scenario& scenario)
{
    ScenarioRun run;
    run.name = scenario.name;
    run.case_name = scenario.case_name;
    run.params = scenario.params;
    run.end_ms = scenario.end_ms;
    run.has_dither = scenario.has_dither;
    if (run.has_dither)
    {
        run.inputs = scenario_inputs_text(scenario);
        run.lines = scenario.lines;
    }
    if (!scenario.parallel_groups.empty())
    {
        run.parallel_groups.reserve(scenario.parallel_groups.size());
        for (std::size_t g = 0; g < scenario.parallel_groups.size(); ++g)
        {
            const ScenarioParallelGroup& grp = scenario.parallel_groups[g];
            ScenarioParallelGroupRun gr;
            gr.group = g + 1;
            gr.name = grp.name;
            gr.file = grp.file;
            gr.line = grp.line;
            gr.call_stack = grp.call_stack;
            gr.status = StepStatus::NotRun;
            run.parallel_groups.push_back(std::move(gr));
        }
    }
    run.steps.reserve(scenario.steps.size());
    for (std::size_t i = 0; i < scenario.steps.size(); ++i)
    {
        ScenarioStepRun step;
        step.index = i + 1;
        step.file = scenario.steps[i].file;
        step.line = scenario.steps[i].line;
        step.kind = scenario.steps[i].kind;
        step.parallel = scenario.parallel_leaf_ref(i);
        step.text = scenario.steps[i].text;
        step.expect_skipped = scenario.steps[i].expect_skipped;
        step.name = scenario.steps[i].name;
        step.call_stack = scenario.steps[i].call_stack;
        if (!scenario.steps[i].skipped.empty())
        {
            step.status = StepStatus::Skipped;
            step.code = "scenario-skipped";
            step.message = scenario.steps[i].skipped;
        }
        run.steps.push_back(std::move(step));
    }
    return run;
}

ScenarioEngine::~ScenarioEngine() = default;

std::int64_t scenario_max_nominal_ms(const Scenario& scenario) noexcept
{
    constexpr std::int64_t kCap = config::kMaxMillis + 1;
    const auto sat_add = [](std::int64_t a, std::int64_t b) noexcept -> std::int64_t {
        if (a >= kCap || b >= kCap)
        {
            return kCap;
        }
        return a > kCap - b ? kCap : a + b;
    };
    const auto step_length_ms = [](const ScenarioStep& step) noexcept -> std::int64_t {
        if (!step.skipped.empty())
        {
            return step.skipped_ms;
        }
        if (step.kind == StepKind::Ramp || step.kind == StepKind::Wave)
        {
            std::int64_t len_ms = 0;
            for (const ScenarioMotion& m : step.motions)
            {
                len_ms = std::max(len_ms, m.length_ms);
            }
            return len_ms;
        }
        if (step.within_ms)
        {
            return *step.within_ms;
        }
        if (step.hold_for_ms)
        {
            return *step.hold_for_ms;
        }
        return 0;
    };
    std::int64_t max_ms = scenario.end_ms ? std::min(*scenario.end_ms, kCap) : 0;
    std::int64_t cur_ms = 0;
    std::size_t g = 0;
    for (std::size_t i = 0; i < scenario.steps.size();)
    {
        while (g < scenario.parallel_groups.size() &&
               scenario.parallel_groups[g].first_step + scenario.parallel_groups[g].step_count <= i)
        {
            ++g;
        }
        if (g < scenario.parallel_groups.size() && i == scenario.parallel_groups[g].first_step)
        {
            const ScenarioParallelGroup& grp = scenario.parallel_groups[g];
            const std::int64_t group_start =
                grp.at_ms ? std::min(*grp.at_ms, kCap) : sat_add(cur_ms, grp.after_ms);
            const std::int64_t group_end = sat_add(group_start, grp.length_ms);
            max_ms = std::max({max_ms, group_start, group_end});
            for (const ParallelStartEntry& entry : grp.start_order)
            {
                if (entry.leaf_index < scenario.steps.size())
                {
                    const std::int64_t leaf_start = sat_add(group_start, entry.offset_ms);
                    const std::int64_t leaf_end = sat_add(leaf_start, step_length_ms(scenario.steps[entry.leaf_index]));
                    max_ms = std::max({max_ms, leaf_start, leaf_end});
                }
            }
            cur_ms = group_end;
            i = grp.first_step + grp.step_count;
            ++g;
            continue;
        }
        const ScenarioStep& step = scenario.steps[i];
        const std::int64_t start_ms = step.at_ms ? std::min(*step.at_ms, kCap) : sat_add(cur_ms, step.after_ms);
        const std::int64_t end_ms = sat_add(start_ms, step_length_ms(step));
        max_ms = std::max({max_ms, start_ms, end_ms});
        cur_ms = end_ms;
        ++i;
    }
    return max_ms;
}

namespace {

std::vector<bool> scenario_active_participants(const Scenario& scenario)
{
    std::vector<bool> used(scenario.participants.size(), false);
    const auto mark_var = [&](std::size_t var_index) {
        if (var_index < scenario.variables.size())
        {
            const std::size_t participant = scenario.variables[var_index].participant;
            if (participant < used.size())
            {
                used[participant] = true;
            }
        }
    };
    for (const ScenarioOverlay& in : scenario.inputs)
    {
        mark_var(in.variable);
    }
    for (const ScenarioStep& s : scenario.steps)
    {
        if (!s.skipped.empty())
        {
            continue;
        }
        for (const ScenarioWrite& w : s.writes)
        {
            mark_var(w.variable);
        }
        for (const ScenarioMotion& m : s.motions)
        {
            mark_var(m.variable);
        }
        for (const ScenarioOverlay& ov : s.overlays)
        {
            mark_var(ov.variable);
        }
        for (const ScenarioCondition& cond : s.conditions)
        {
            mark_var(cond.variable);
            for (const ScenarioComparison& comp : cond.all)
            {
                if (comp.rhs_variable)
                {
                    mark_var(*comp.rhs_variable);
                }
            }
        }
        for (const ScenarioCondition& cond : s.if_conditions)
        {
            mark_var(cond.variable);
            for (const ScenarioComparison& comp : cond.all)
            {
                if (comp.rhs_variable)
                {
                    mark_var(*comp.rhs_variable);
                }
            }
        }
    }
    return used;
}

// Overflow-safe `(a * b) % m` for `0 < m <= parallel_conflict::kMaxNanos` (`2 * m < UINT64_MAX`).
[[nodiscard]] std::uint64_t mul_mod_u64(std::uint64_t a, std::uint64_t b, std::uint64_t m) noexcept
{
    std::uint64_t res = 0;
    a %= m;
    while (b > 0)
    {
        if ((b & 1ULL) != 0ULL)
        {
            res += a;
            if (res >= m)
            {
                res -= m;
            }
        }
        a += a;
        if (a >= m)
        {
            a -= m;
        }
        b >>= 1U;
    }
    return res;
}

// Multiplicative inverse of `a` modulo `m` (`0 < a < m`, `gcd(a, m) == 1`, `m <= kMaxNanos`).
[[nodiscard]] std::int64_t mod_inverse(std::int64_t a, std::int64_t m) noexcept
{
    std::int64_t t = 0;
    std::int64_t new_t = 1;
    std::int64_t r = m;
    std::int64_t new_r = a % m;
    while (new_r != 0)
    {
        const std::int64_t q = r / new_r;
        const std::int64_t next_t = t - q * new_t;
        t = new_t;
        new_t = next_t;
        const std::int64_t next_r = r - q * new_r;
        r = new_r;
        new_r = next_r;
    }
    if (t < 0)
    {
        t += m;
    }
    return t;
}

} // namespace

std::optional<SimTime> scenario_aligned_origin(const Scenario& scenario, SimDuration step, SimTime min_origin,
                                               const std::vector<EnginePeer>& peers)
{
    const std::int64_t step_ns = step.count();
    const std::int64_t min_ns = to_ns(min_origin);
    if (step_ns <= 0 || min_ns < 0 || min_ns > parallel_conflict::kMaxNanos)
    {
        return std::nullopt;
    }
    if (step_ns > parallel_conflict::kMaxNanos)
    {
        return min_origin;
    }
    const std::vector<bool> used = scenario_active_participants(scenario);
    std::int64_t mod = step_ns;
    std::int64_t rem = min_ns % step_ns;
    std::int64_t lower = min_ns;
    for (std::size_t i = 0; i < scenario.participants.size(); ++i)
    {
        if (!used[i])
        {
            continue;
        }
        const std::int64_t b = scenario.participants[i].step.count();
        if (b <= 0)
        {
            continue;
        }
        if (i >= peers.size() || !peers[i].first_step.has_value())
        {
            return min_origin;
        }
        const std::int64_t f = to_ns(*peers[i].first_step);
        if (f < 0 || f > parallel_conflict::kMaxNanos || b > parallel_conflict::kMaxNanos)
        {
            return min_origin;
        }
        lower = std::max(lower, f);
        const std::int64_t r2 = f % b;
        const std::int64_t g = std::gcd(mod, b);
        if ((rem % g) != (r2 % g))
        {
            return min_origin;
        }
        const std::int64_t q = b / g;
        if (mod > parallel_conflict::kMaxNanos / q)
        {
            return min_origin;
        }
        if (q > 1)
        {
            const std::int64_t a = (mod / g) % q;
            const std::int64_t diff = (r2 - rem) / g;
            const std::int64_t rhs = ((diff % q) + q) % q;
            const std::int64_t inv = mod_inverse(a, q);
            const std::int64_t k = static_cast<std::int64_t>(
                mul_mod_u64(static_cast<std::uint64_t>(rhs), static_cast<std::uint64_t>(inv),
                            static_cast<std::uint64_t>(q)));
            rem += k * mod;
            mod *= q;
        }
    }
    const std::int64_t cur_rem = lower % mod;
    const std::int64_t add = (rem >= cur_rem) ? (rem - cur_rem) : (mod - (cur_rem - rem));
    if (lower > parallel_conflict::kMaxNanos - add)
    {
        return std::nullopt;
    }
    return SimTime{SimDuration{lower + add}};
}

namespace {

bool scenario_fits_within_max_time_impl(const Scenario& scenario, SimTime origin,
                                        detail::FirstStepLookup first_steps) noexcept
{
    const std::int64_t origin_ns = to_ns(origin);
    if (origin_ns < 0 || origin_ns > parallel_conflict::kMaxNanos)
    {
        return false;
    }
    if (scenario.end_ms)
    {
        const auto end_rel_ns = parallel_conflict::checked_mul(*scenario.end_ms, detail::kNanosPerMilli);
        if (!end_rel_ns || !parallel_conflict::checked_add(origin_ns, *end_rel_ns))
        {
            return false;
        }
    }
    const auto step_length_ms = [](const ScenarioStep& step) noexcept -> std::int64_t {
        if (!step.skipped.empty())
        {
            return step.skipped_ms;
        }
        if (step.kind == StepKind::Ramp || step.kind == StepKind::Wave)
        {
            std::int64_t len_ms = 0;
            for (const ScenarioMotion& m : step.motions)
            {
                len_ms = std::max(len_ms, m.length_ms);
            }
            return len_ms;
        }
        if (step.within_ms)
        {
            return *step.within_ms;
        }
        if (step.hold_for_ms)
        {
            return *step.hold_for_ms;
        }
        return 0;
    };
    std::int64_t cur_ns = origin_ns;
    std::size_t g = 0;
    for (std::size_t i = 0; i < scenario.steps.size();)
    {
        while (g < scenario.parallel_groups.size() &&
               scenario.parallel_groups[g].first_step + scenario.parallel_groups[g].step_count <= i)
        {
            ++g;
        }
        if (g < scenario.parallel_groups.size() && i == scenario.parallel_groups[g].first_step)
        {
            const ScenarioParallelGroup& grp = scenario.parallel_groups[g];
            std::optional<std::int64_t> group_start_ns;
            if (grp.at_ms)
            {
                const auto rel_ns = parallel_conflict::checked_mul(*grp.at_ms, detail::kNanosPerMilli);
                group_start_ns = rel_ns ? parallel_conflict::checked_add(origin_ns, *rel_ns) : std::nullopt;
            }
            else
            {
                const auto rel_ns = parallel_conflict::checked_mul(grp.after_ms, detail::kNanosPerMilli);
                group_start_ns = rel_ns ? parallel_conflict::checked_add(cur_ns, *rel_ns) : std::nullopt;
            }
            if (!group_start_ns ||
                !detail::parallel_group_fits_within_max_time(scenario, grp, *group_start_ns, std::nullopt, first_steps))
            {
                return false;
            }
            cur_ns = *group_start_ns + grp.length_ms * detail::kNanosPerMilli;
            i = grp.first_step + grp.step_count;
            ++g;
            continue;
        }
        const ScenarioStep& step = scenario.steps[i];
        std::optional<std::int64_t> step_start_ns;
        if (step.at_ms)
        {
            const auto rel_ns = parallel_conflict::checked_mul(*step.at_ms, detail::kNanosPerMilli);
            step_start_ns = rel_ns ? parallel_conflict::checked_add(origin_ns, *rel_ns) : std::nullopt;
        }
        else
        {
            const auto rel_ns = parallel_conflict::checked_mul(step.after_ms, detail::kNanosPerMilli);
            step_start_ns = rel_ns ? parallel_conflict::checked_add(cur_ns, *rel_ns) : std::nullopt;
        }
        if (!step_start_ns ||
            !detail::step_fits_within_max_time(scenario, step, *step_start_ns, std::nullopt, first_steps))
        {
            return false;
        }
        const auto len_ns = parallel_conflict::checked_mul(step_length_ms(step), detail::kNanosPerMilli);
        const auto step_end_ns = len_ns ? parallel_conflict::checked_add(*step_start_ns, *len_ns) : std::nullopt;
        if (!step_end_ns)
        {
            return false;
        }
        cur_ns = *step_end_ns;
        ++i;
    }
    return true;
}

} // namespace

bool scenario_fits_within_max_time(const Scenario& scenario, SimTime origin,
                                   const std::vector<EnginePeer>& peers) noexcept
{
    return scenario_fits_within_max_time_impl(scenario, origin, detail::FirstStepLookup{&peers, nullptr});
}

ScenarioEngine::ScenarioEngine(const Scenario& scenario, SimDuration tick, ScenarioPort& port, OnStep on_step,
                               TimelineRecord* record, std::optional<SimTime> stop_at,
                               std::optional<std::chrono::milliseconds> record_after_fail, SimTime origin) :
  scenario_(scenario), tick_(tick), origin_(origin), stop_at_(stop_at),
  end_ms_(scenario.end_ms ? std::optional<SimTime>(origin_ + std::chrono::milliseconds(*scenario.end_ms)) : std::nullopt),
  port_(port), on_step_(std::move(on_step)),
  record_after_fail_(record_after_fail && *record_after_fail > std::chrono::milliseconds::zero()
                         ? record_after_fail
                         : std::nullopt),
  base_(origin_), lines_(std::make_unique<Lines>()), record_(record)
{
    if (tick_ <= SimDuration::zero())
    {
        throw std::invalid_argument("ScenarioEngine: the tick must be > 0");
    }
    run_ = scenario_not_run(scenario);
    peer_connected_.assign(scenario.participants.size(), false);
    peer_schemas_.assign(scenario.participants.size(), {});
    peer_generation_.assign(scenario.participants.size(), 1);
    peer_stopped_.assign(scenario.participants.size(), false);
    peer_first_step_.assign(scenario.participants.size(), SimTime{});
    sampling_.resize(scenario.participants.size());
    variables_.resize(scenario.variables.size());
    participants_read_ = participants_read(scenario);
    any_read_ = std::any_of(participants_read_.begin(), participants_read_.end(), [](bool r) { return r; });
    uses_availability_ = scenario.uses_availability();
    if (scenario.uses_transitions())
    {
        transitions_ = std::make_unique<TransitionState>();
        for (const ScenarioStep& step : scenario.steps)
        {
            if (!step.skipped.empty())
            {
                continue;
            }
            for (const ScenarioCondition& cond : step.conditions)
            {
                if (cond.transition.has_value() && cond.variable < scenario.variables.size() &&
                    transitions_->find(cond.variable) == nullptr)
                {
                    TransitionState::Entry e;
                    e.variable = cond.variable;
                    e.participant = scenario.variables[cond.variable].participant;
                    transitions_->entries.push_back(std::move(e));
                }
            }
        }
    }
    samples_.resize(scenario.participants.size());
    availabilities_.resize(scenario.participants.size());
    disconnects_.resize(scenario.participants.size());
    open_writes_.resize(scenario.steps.size(), 0);
    step_applied_.resize(scenario.steps.size());
    for (const ScenarioVariable& v : scenario.variables)
    {
        lines_->lines.emplace_back(v.type, origin_);
    }
    // What "inputs" declares is on the lines from the start.
    lines_->dither.resize(scenario.variables.size(), nullptr);
    std::vector<bool> dithered(scenario.variables.size(), false);
    for (const ScenarioOverlay& input : scenario.inputs)
    {
        lines_->lines[input.variable].overlay(input.shape);
        lines_->dither[input.variable] = &input;
        dithered[input.variable] = true;
        if (record_ != nullptr)
        {
            TimelineRecord::Line line;
            line.step = TimelineRecord::kNoStep;
            line.part = static_cast<std::size_t>(&input - scenario.inputs.data());
            line.variable = input.variable;
            record_->dither(std::move(line));
        }
    }
    for (const ScenarioStep& step : scenario.steps)
    {
        for (const ScenarioOverlay& overlay : step.overlays)
        {
            dithered[overlay.variable] = dithered[overlay.variable] || overlay.shape != nullptr;
        }
    }
    for (std::size_t v = 0; v < dithered.size(); ++v)
    {
        if (dithered[v])
        {
            lines_->dithered.push_back(v);
        }
    }
    if (record_ != nullptr)
    {
        const auto& extras = record_->extra_variables();
        extra_variables_.reserve(extras.size());
        for (std::size_t k = 0; k < extras.size(); ++k)
        {
            const RecordedVariable& rv = extras[k];
            ExtraVariable ev;
            ev.timeline_index = scenario.variables.size() + k;
            ev.name = rv.name;
            ev.type = rv.type;
            ev.items = rv.items;
            const auto sp = std::find_if(scenario.participants.begin(), scenario.participants.end(),
                                         [&rv](const ScenarioParticipant& p) { return p.name == rv.participant; });
            if (sp != scenario.participants.end())
            {
                ev.scenario_participant = static_cast<std::size_t>(sp - scenario.participants.begin());
            }
            else
            {
                auto ep = std::find(extra_participants_.begin(), extra_participants_.end(), rv.participant);
                if (ep == extra_participants_.end())
                {
                    extra_participants_.push_back(rv.participant);
                    ep = extra_participants_.end() - 1;
                }
                ev.extra_participant = static_cast<std::size_t>(ep - extra_participants_.begin());
            }
            extra_variables_.push_back(std::move(ev));
        }
        extra_samples_.resize(extra_participants_.size());
    }
}

SimDuration ScenarioEngine::step_of(std::size_t variable) const
{
    const SimDuration step = scenario_.participants[scenario_.variables[variable].participant].step;
    return step > SimDuration::zero() ? step : tick_;
}

std::optional<std::int64_t> ScenarioEngine::participant_first_step_ns(std::size_t participant) const noexcept
{
    if (participant >= peer_first_step_.size() || !peer_first_step_[participant].has_value())
    {
        return std::nullopt;
    }
    const std::int64_t ns = to_ns(*peer_first_step_[participant]);
    return ns >= 0 ? std::optional<std::int64_t>(ns) : std::nullopt;
}

std::optional<std::int64_t> ScenarioEngine::observed_first_step_ns(std::size_t participant) const noexcept
{
    if (participant >= sampling_.size() || !sampling_[participant].observed_first_step.has_value())
    {
        return std::nullopt;
    }
    const std::int64_t ns = to_ns(*sampling_[participant].observed_first_step);
    return ns >= 0 ? std::optional<std::int64_t>(ns) : std::nullopt;
}

std::optional<std::int64_t> ScenarioEngine::variable_first_step_ns(std::size_t variable) const noexcept
{
    return participant_first_step_ns(scenario_.variables[variable].participant);
}

bool ScenarioEngine::applies_before_stop(SimTime at, std::size_t variable) const noexcept
{
    if (!stop_at_)
    {
        return true;
    }
    const auto first_step_ns = variable_first_step_ns(variable);
    if (!first_step_ns)
    {
        return false;
    }
    return detail::applies_before_stop(at, step_of(variable), SimTime{SimDuration{*first_step_ns}}, stop_at_);
}

bool ScenarioEngine::is_on_variable_step(SimTime t, std::size_t variable) const noexcept
{
    const auto first_step_ns = variable_first_step_ns(variable);
    return first_step_ns.has_value() && detail::is_on_step_grid_ns(to_ns(t), *first_step_ns, step_of(variable).count());
}

SimTime ScenarioEngine::variable_applied_step(SimTime at, std::size_t variable) const
{
    const SimDuration step = scenario_.participants[scenario_.variables[variable].participant].step;
    if (step <= SimDuration::zero())
    {
        return at;
    }
    const auto first_step_ns = variable_first_step_ns(variable);
    if (!first_step_ns)
    {
        return at;
    }
    constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
    const auto applied = parallel_conflict::checked_step_at_or_after(to_ns(at), *first_step_ns, step.count(), kMax);
    return applied ? SimTime{SimDuration{*applied}} : SimTime{SimDuration{kMax}};
}

SimTime ScenarioEngine::next_tick_after(SimTime t) const
{
    const std::int64_t t_ns = to_ns(t);
    const std::int64_t tick_ns = tick_.count();
    const std::int64_t rem = t_ns % tick_ns;
    const std::int64_t add = rem < 0 ? -rem : (tick_ns - rem);
    constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
    if (t_ns > kMax - add)
    {
        return SimTime{SimDuration{kMax}};
    }
    return SimTime{SimDuration{t_ns + add}};
}

void ScenarioEngine::bind_variable(std::size_t index, const EnginePeer* peer)
{
    const ScenarioVariable& v = scenario_.variables[index];
    const std::string& participant = scenario_.participants[v.participant].name;
    if (peer == nullptr || !peer->connected)
    {
        variables_[index].peer_disconnected_at_bind = true;
        variables_[index].problem = "participant '" + participant +
                                    "' has no control link in this run: its agent did not connect before the simulation "
                                    "started (the run's control-link findings and its lines say why)";
        return;
    }
    const auto& schema = peer->schema;
    const auto it = std::find_if(schema.begin(), schema.end(),
                                 [&v](const control::VariableInfo& info) { return info.name == v.name; });
    if (it == schema.end() || it->type != v.type ||
        (v.type == control::ValueType::Enum && !enum_items_match(it->items, v.items)))
    {
        variables_[index].problem = "participant '" + participant + "' does not offer the variable '" + v.name +
                                    "' as --describe said it would (is the executable the one that was checked?)";
        return;
    }
    variables_[index].index = static_cast<std::size_t>(it - schema.begin());
    variables_[index].availability_supported = it->availability.has_value();
}

void ScenarioEngine::bind_peers(const std::vector<EnginePeer>& peers)
{
    peer_connected_.assign(scenario_.participants.size(), false);
    peer_generation_.assign(scenario_.participants.size(), 0);
    peer_stopped_.assign(scenario_.participants.size(), false);
    peer_first_step_.assign(scenario_.participants.size(), std::nullopt);
    sampling_.assign(scenario_.participants.size(), ParticipantSampling{});
    for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
    {
        if (p < peers.size())
        {
            peer_connected_[p] = peers[p].connected;
            if (peers[p].connected)
            {
                peer_generation_[p] = 1;
            }
            peer_schemas_[p] = peers[p].schema;
            if (derived_evaluator_ != nullptr)
            {
                resolve_internal_inputs_for_peer(p);
            }
            if (peers[p].connected || !scenario_.has_peer_actions)
            {
                peer_first_step_[p] = peers[p].first_step;
                sampling_[p].observed_first_step = peers[p].first_step;
            }
        }
    }
    for (std::size_t i = 0; i < scenario_.variables.size(); ++i)
    {
        const std::size_t p = scenario_.variables[i].participant;
        bind_variable(i, p < peers.size() ? &peers[p] : nullptr);
    }
    for (ExtraVariable& ev : extra_variables_)
    {
        if (ev.scenario_participant && *ev.scenario_participant < peers.size())
        {
            bind_extra_variable(ev, peers[*ev.scenario_participant]);
        }
    }
}

void ScenarioEngine::peer_started(std::string_view name, const EnginePeer& peer)
{
    for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
    {
        if (scenario_.participants[p].name != name)
        {
            continue;
        }
        samples_[p].clear();
        availabilities_[p].clear();
        disconnects_[p].clear();
        sampling_[p] = {};
        if (p < peer_connected_.size())
        {
            peer_connected_[p] = peer.connected;
            if (p < peer_schemas_.size())
            {
                peer_schemas_[p] = peer.schema;
            }
            if (p < peer_stopped_.size() && peer_stopped_[p])
            {
                peer_stopped_[p] = false;
            }
            if (derived_evaluator_ != nullptr)
            {
                for (InternalInputVar& ii : internal_inputs_)
                {
                    if (ii.participant == p)
                    {
                        ii.value.reset();
                        ii.value_time.reset();
                        ii.seq = 0;
                    }
                }
                resolve_internal_inputs_for_peer(p);
            }
        }
        if (p < peer_generation_.size() && peer.connected)
        {
            ++peer_generation_[p];
        }
        const std::optional<SimTime> first_step = peer.connected ? peer.first_step : std::nullopt;
        peer_first_step_[p] = first_step;
        sampling_[p].observed_first_step = first_step;
        if (p < settled_participants_at_p_.size())
        {
            settled_participants_at_p_[p] = false;
        }
        if (p < unsettleable_participants_at_p_.size())
        {
            unsettleable_participants_at_p_[p] = false;
        }
        for (std::size_t v = 0; v < variables_.size(); ++v)
        {
            if (scenario_.variables[v].participant != p)
            {
                continue;
            }
            variables_[v] = {};
            bind_variable(v, &peer);
        }
        if (transitions_)
        {
            transition_on_peer_lifecycle(p, /*restarted=*/true);
        }
    }
    for (std::size_t ep = 0; ep < extra_participants_.size(); ++ep)
    {
        if (extra_participants_[ep] == name)
        {
            extra_samples_[ep].clear();
        }
    }
    for (ExtraVariable& ev : extra_variables_)
    {
        const bool match_scenario =
            ev.scenario_participant && *ev.scenario_participant < scenario_.participants.size() &&
            scenario_.participants[*ev.scenario_participant].name == name;
        const bool match_extra =
            ev.extra_participant && *ev.extra_participant < extra_participants_.size() &&
            extra_participants_[*ev.extra_participant] == name;
        if (match_scenario || match_extra)
        {
            ev.index.reset();
            bind_extra_variable(ev, peer);
        }
    }
}

void ScenarioEngine::retire_peer(std::string_view name)
{
    // All prior steps have passed, and the stop barrier has judged every outstanding ticket
    // touching this peer (including mixed-peer tickets).
    const SimTime stop_requested_at =
        (next_ < run_.steps.size() && run_.steps[next_].start) ? *run_.steps[next_].start : now_;
    if (stopping_ == name)
    {
        stopping_ = {};
    }
    for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
    {
        if (scenario_.participants[p].name != name)
        {
            continue;
        }
        if (record_ != nullptr)
        {
            for (const auto& sample : samples_[p])
            {
                if (sample && sample->time <= now_)
                {
                    detail::record_scenario_participant_sample(scenario_, variables_, extra_variables_, *record_, p,
                                                               sample->time, *sample);
                }
            }
            if (uses_availability_)
            {
                for (const auto& snap : availabilities_[p])
                {
                    if (!snap || snap->time > now_)
                    {
                        continue;
                    }
                    for (std::size_t v = 0; v < variables_.size(); ++v)
                    {
                        const Variable& variable = variables_[v];
                        if (scenario_.variables[v].participant == p && variable.availability_supported &&
                            variable.index && *variable.index < snap->states.size() &&
                            (!variable.disconnected_at || snap->time > *variable.disconnected_at))
                        {
                            record_->availability(v, snap->time, snap->states[*variable.index]);
                        }
                    }
                }
            }
        }
        samples_[p].clear();
        availabilities_[p].clear();
        disconnects_[p].clear();
        sampling_[p] = {};
        peer_first_step_[p].reset();
        if (p < peer_connected_.size())
        {
            peer_connected_[p] = false;
        }
        if (p < peer_stopped_.size())
        {
            peer_stopped_[p] = true;
        }
        if (derived_evaluator_ != nullptr)
        {
            for (InternalInputVar& ii : internal_inputs_)
            {
                if (ii.participant == p)
                {
                    ii.value.reset();
                    ii.value_time.reset();
                    ii.seq = 0;
                }
            }
        }
        if (p < settled_participants_at_p_.size())
        {
            settled_participants_at_p_[p] = false;
        }
        if (p < unsettleable_participants_at_p_.size())
        {
            unsettleable_participants_at_p_[p] = false;
        }
        for (std::size_t v = 0; v < variables_.size(); ++v)
        {
            if (scenario_.variables[v].participant != p)
            {
                continue;
            }
            variables_[v] = {};
            variables_[v].peer_disconnected_at_bind = true;
            variables_[v].problem = "participant '" + scenario_.participants[p].name + "' is stopped";
            lines_->lines[v] = detail::Line(scenario_.variables[v].type, origin_);
            lines_->dither[v] = nullptr;
            if (record_ != nullptr)
            {
                record_->ecu_stopped(v, now_, stop_requested_at);
            }
        }
        if (transitions_)
        {
            transition_on_peer_lifecycle(p, /*restarted=*/false);
        }
        for (std::size_t m = 0; m < lines_->placed.size(); ++m)
        {
            if (m < motions_.size() && scenario_.variables[motions_[m].motion.variable].participant == p)
            {
                lines_->placed[m].reset();
            }
        }
    }
    for (std::size_t ep = 0; ep < extra_participants_.size(); ++ep)
    {
        if (extra_participants_[ep] != name)
        {
            continue;
        }
        if (record_ != nullptr)
        {
            for (const auto& sample : extra_samples_[ep])
            {
                if (sample && sample->time <= now_)
                {
                    detail::record_extra_participant_sample(extra_variables_, *record_, ep, sample->time, *sample);
                }
            }
        }
        extra_samples_[ep].clear();
    }
    for (ExtraVariable& ev : extra_variables_)
    {
        const bool match_scenario =
            ev.scenario_participant && *ev.scenario_participant < scenario_.participants.size() &&
            scenario_.participants[*ev.scenario_participant].name == name;
        const bool match_extra =
            ev.extra_participant && *ev.extra_participant < extra_participants_.size() &&
            extra_participants_[*ev.extra_participant] == name;
        if (match_scenario || match_extra)
        {
            ev.index.reset();
            if (record_ != nullptr)
            {
                record_->ecu_stopped(ev.timeline_index, now_, stop_requested_at);
            }
        }
    }
    if (derived_evaluator_ != nullptr && phase_ == Phase::Running)
    {
        evaluate_derived(now_, now_);
    }
}

bool ScenarioEngine::grid_enabled(std::size_t variable) const
{
    if (!scenario_.has_peer_actions)
    {
        return true;
    }
    const bool work_remaining =
        end_ms_.has_value() || done_ != run_.steps.size() || active_group_.has_value() ||
        (max_parallel_join_.has_value() && now_ < *max_parallel_join_);
    if (!work_remaining)
    {
        return false;
    }
    return scenario_.participants[scenario_.variables[variable].participant].name != stopping_;
}

void ScenarioEngine::begin(const std::vector<EnginePeer>& peers)
{
    if (begun_)
    {
        throw std::logic_error("ScenarioEngine::begin() must be called once");
    }
    begun_ = true;
    before_p_valid_ = false;
    before_p_derived_valid_ = false;
    before_p_derived_inputs_.clear();
    before_p_derived_var_healthy_.clear();
    bind_peers(peers);
    run_.status = ScenarioStatus::Incomplete;
    if (scenario_.has_peer_actions)
    {
        for (const ScenarioOverlay& input : scenario_.inputs)
        {
            if (variables_[input.variable].peer_disconnected_at_bind)
            {
                run_.code = "scenario-peer";
                run_.message = "cannot install an input for a stopped ECU: " + scenario_.variables[input.variable].text;
                run_.failed_file = input.file;
                run_.failed_line = input.line;
                run_.failed_name = input.name;
                run_.failed_call_stack = input.call_stack;
                run_.failed_at = origin_;
                independent_failure_established_ = true;
                finish(ScenarioStatus::Failed);
                close_record();
                return;
            }
        }
    }
    if (scenario_.steps.empty())
    {
        if (!end_ms_ || *end_ms_ <= SimTime{})
        {
            finish(ScenarioStatus::Passed);
            close_record();
        }
        return;
    }
    issue(origin_);
    if (phase_ == Phase::Running)
    {
        submit(SimTime{} - SimDuration(1), SimTime{}, true);
    }
    close_record();
}

void ScenarioEngine::begin_at(SimTime p, const std::vector<EnginePeer>& peers,
                              const std::vector<std::shared_ptr<const control::Snapshot>>& seed_samples,
                              const std::vector<std::shared_ptr<const control::AvailabilitySnapshot>>& seed_availability)
{
    if (begun_)
    {
        throw std::logic_error("ScenarioEngine::begin_at() must be called once");
    }
    if (origin_ != p + tick_)
    {
        throw std::invalid_argument("ScenarioEngine::begin_at(): origin must equal p + tick");
    }
    begun_ = true;
    now_ = p;
    run_.start_at = origin_;
    bind_peers(peers);
    for (std::size_t participant = 0; participant < scenario_.participants.size(); ++participant)
    {
        if (participant < peers.size() && peers[participant].connected && participant < seed_samples.size() &&
            seed_samples[participant])
        {
            const control::Snapshot& snap = *seed_samples[participant];
            if (snap.time < p)
            {
                if (!sampling_[participant].observed_first_step.has_value() && snap.sequence == 1 && snap.time >= SimTime{})
                {
                    sampling_[participant].observed_first_step = snap.time;
                }
                sampling_[participant].last_sample_time = snap.time;
                if (snap.sequence > 0)
                {
                    sampling_[participant].last_sequence = snap.sequence;
                }
                const auto first_ns = observed_first_step_ns(participant);
                const std::int64_t period_ns = scenario_.participants[participant].step.count();
                if (first_ns && period_ns > 0 && detail::is_on_step_grid_ns(to_ns(snap.time), *first_ns, period_ns))
                {
                    sampling_[participant].last_grid_sample_time = snap.time;
                }
            }
        }
    }
    for (std::size_t i = 0; i < scenario_.variables.size(); ++i)
    {
        const std::size_t participant = scenario_.variables[i].participant;
        if (participant < seed_samples.size() && seed_samples[participant])
        {
            const control::Snapshot& snap = *seed_samples[participant];
            if (snap.time < p && variables_[i].index && *variables_[i].index < snap.values.size())
            {
                variables_[i].value = snap.values[*variables_[i].index];
                variables_[i].value_time = snap.time;
                if (transitions_ && snap.sequence > 0)
                {
                    if (TransitionState::Entry* e = transitions_->find(i))
                    {
                        e->had_sample = true;
                        e->curr = TransitionState::SamplePoint{
                            snap.values[*variables_[i].index], snap.time, snap.sequence, e->generation};
                    }
                }
            }
        }
        if (uses_availability_ && participant < seed_availability.size() && seed_availability[participant])
        {
            const control::AvailabilitySnapshot& snap = *seed_availability[participant];
            if (snap.time < p && variables_[i].availability_supported && variables_[i].index &&
                *variables_[i].index < snap.states.size())
            {
                const std::size_t idx = *variables_[i].index;
                variables_[i].observed_availability = snap.states[idx];
                variables_[i].availability_time = snap.time;
                variables_[i].availability_since_time =
                    (idx < snap.since.size() && snap.since[idx].has_value()) ? snap.since[idx]
                                                                             : std::optional<SimTime>(snap.time);
            }
        }
    }
    if (derived_evaluator_ != nullptr)
    {
        snapshot_before_p_derived(p);
    }
    if (scenario_.has_conditional_steps)
    {
        snapshot_before_p(p);
    }
    run_.status = ScenarioStatus::Incomplete;
    if (scenario_.steps.empty())
    {
        if (!end_ms_ || *end_ms_ <= origin_)
        {
            finish(ScenarioStatus::Passed);
            if (!run_.over_at)
            {
                run_.over_at = origin_;
            }
            close_record();
        }
        return;
    }
    issue(p + tick_);
    if (phase_ == Phase::Running)
    {
        submit(p, p + tick_, false);
    }
    if (phase_ == Phase::Over && !run_.over_at)
    {
        run_.over_at = origin_;
    }
    close_record();
}

void ScenarioEngine::begin_extra(const std::vector<EnginePeer>& peers)
{
    for (ExtraVariable& ev : extra_variables_)
    {
        if (ev.extra_participant && *ev.extra_participant < peers.size())
        {
            bind_extra_variable(ev, peers[*ev.extra_participant]);
        }
    }
}

void ScenarioEngine::sample(std::size_t participant, std::shared_ptr<const control::Snapshot> sample)
{
    if (participant < samples_.size() && sample && phase_ != Phase::Over && (!stop_at_ || sample->time < *stop_at_))
    {
        samples_[participant].push_back(std::move(sample));
    }
}

void ScenarioEngine::availability(std::size_t participant, std::shared_ptr<const control::AvailabilitySnapshot> snapshot)
{
    if (uses_availability_ && participant < availabilities_.size() && snapshot && phase_ != Phase::Over &&
        (!stop_at_ || snapshot->time < *stop_at_))
    {
        availabilities_[participant].push_back(std::move(snapshot));
    }
}

void ScenarioEngine::peer_disconnected(std::size_t participant, SimTime at)
{
    if (participant < disconnects_.size() && phase_ != Phase::Over && (!stop_at_ || at < *stop_at_))
    {
        auto& q = disconnects_[participant];
        if (q.empty() || at >= q.back())
        {
            q.push_back(at);
        }
        else
        {
            q.insert(std::upper_bound(q.begin(), q.end(), at), at);
        }
    }
}

void ScenarioEngine::extra_sample(std::size_t extra_participant, std::shared_ptr<const control::Snapshot> sample)
{
    if (extra_participant < extra_samples_.size() && sample && phase_ != Phase::Over && (!stop_at_ || sample->time < *stop_at_))
    {
        extra_samples_[extra_participant].push_back(std::move(sample));
    }
}

bool ScenarioEngine::has_write_in_window(SimTime from_exclusive, SimTime to_inclusive) const
{
    const auto in_range = [&](SimTime t) {
        return t > from_exclusive && t <= to_inclusive && (!stop_at_ || t < *stop_at_);
    };
    for (const PendingCondition& pc : pending_conditions_)
    {
        if (in_range(pc.at))
        {
            return true;
        }
    }
    for (const Write& w : to_send_)
    {
        if (in_range(w.due_at))
        {
            return true;
        }
    }
    for (const std::size_t i : lines_->active_motions)
    {
        const Motion& motion = motions_[i];
        const SimTime end = motion.from_time + std::chrono::milliseconds(motion.motion.length_ms);
        constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
        const auto offset_ns = parallel_conflict::checked_mul(motion.next, motion.period.count(), kMax);
        const auto regular_ns =
            offset_ns ? parallel_conflict::checked_add(to_ns(motion.from_time), *offset_ns, kMax) : std::nullopt;
        const bool last = !regular_ns || *regular_ns >= to_ns(end);
        const SimTime at = last ? end : SimTime{SimDuration{*regular_ns}};
        const SimTime due_at = variable_applied_step(at, motion.motion.variable);
        if (in_range(due_at))
        {
            return true;
        }
    }
    const std::int64_t to_ns_limit = to_ns(to_inclusive);
    for (const std::size_t v : lines_->dithered)
    {
        const detail::Line& line = lines_->lines[v];
        if (!line.overlay() || !grid_enabled(v))
        {
            continue;
        }
        const auto first_step_ns = variable_first_step_ns(v);
        if (!first_step_ns)
        {
            continue;
        }
        const std::int64_t step = step_of(v).count();
        auto next_ns = detail::checked_first_step_after_ns(to_ns(from_exclusive), *first_step_ns, step, to_ns_limit);
        while (next_ns)
        {
            const SimTime at = SimTime{SimDuration{*next_ns}};
            if (at >= origin_)
            {
                if (!in_range(at) || (end_ms_ && at >= *end_ms_))
                {
                    break;
                }
                if (!(line.motion() && at <= line.motion()->from + line.motion()->length) &&
                    line.written_value(at).has_value())
                {
                    return true;
                }
            }
            if (*next_ns > to_ns_limit - step)
            {
                break;
            }
            *next_ns += step;
        }
    }
    return false;
}

ScenarioEngine::SettleRequest ScenarioEngine::collect_settle_request(SimTime p) const
{
    SettleRequest req;
    const auto add_participant = [&](std::size_t participant) {
        if (participant >= scenario_.participants.size())
        {
            return;
        }
        if (participant < settled_participants_at_p_.size() && settled_participants_at_p_[participant])
        {
            return;
        }
        if (participant < unsettleable_participants_at_p_.size() && unsettleable_participants_at_p_[participant])
        {
            return;
        }
        if (derived_evaluator_ != nullptr && is_derived_participant(participant))
        {
            for (const std::size_t sp : derived_source_participants_)
            {
                if (sp < peer_stopped_.size() && !peer_stopped_[sp] &&
                    (sp >= settled_participants_at_p_.size() || !settled_participants_at_p_[sp]) &&
                    (sp >= unsettleable_participants_at_p_.size() || !unsettleable_participants_at_p_[sp]) &&
                    std::find(req.participants.begin(), req.participants.end(), sp) == req.participants.end())
                {
                    req.participants.push_back(sp);
                }
            }
            return;
        }
        if (std::find(req.participants.begin(), req.participants.end(), participant) == req.participants.end())
        {
            req.participants.push_back(participant);
        }
    };
    if (derived_evaluator_ != nullptr)
    {
        for (const std::size_t sp : derived_source_participants_)
        {
            if (sp < peer_stopped_.size() && !peer_stopped_[sp])
            {
                add_participant(sp);
            }
        }
    }
    for (const Watch& w : watches_)
    {
        if (w.step >= run_.steps.size())
        {
            continue;
        }
        const bool point_due = !w.until && w.from <= p;
        const bool hold_active = w.hold && w.from <= p && (!w.until || p <= *w.until);
        const bool wait_timeout_due = !w.hold && w.until && *w.until <= p;
        if (!point_due && !hold_active && !wait_timeout_due)
        {
            continue;
        }
        const ScenarioStep& step = scenario_.steps[w.step];
        for (const ScenarioCondition& cond : step.conditions)
        {
            add_participant(scenario_.variables[cond.variable].participant);
            for (const ScenarioComparison& comp : cond.all)
            {
                if (comp.rhs_variable)
                {
                    add_participant(scenario_.variables[*comp.rhs_variable].participant);
                }
            }
        }
    }
    // Symmetric closure with consumable_participants_at(p): if an active undecided watch at p
    // overlaps any participant already settled or being requested (and has no participant already
    // marked unsettleable), request its remaining peers too so connected settleable components
    // settle atomically (preserving stop-on-failure at p without dropping t == p samples).
    bool expanded = true;
    while (expanded)
    {
        expanded = false;
        for (const Watch& w : watches_)
        {
            if (w.step >= run_.steps.size() || w.step >= scenario_.steps.size())
            {
                continue;
            }
            if (w.from > p || (w.until && p > *w.until))
            {
                continue;
            }
            const ScenarioStep& step = scenario_.steps[w.step];
            bool overlaps = false;
            bool has_unsettleable = false;
            const auto inspect = [&](std::size_t participant) {
                if (participant >= scenario_.participants.size())
                {
                    return;
                }
                if (participant < unsettleable_participants_at_p_.size() &&
                    unsettleable_participants_at_p_[participant])
                {
                    has_unsettleable = true;
                    return;
                }
                const bool already_settled =
                    participant < settled_participants_at_p_.size() && settled_participants_at_p_[participant];
                const bool already_requested =
                    std::find(req.participants.begin(), req.participants.end(), participant) != req.participants.end();
                if (already_settled || already_requested)
                {
                    overlaps = true;
                }
            };
            for (const ScenarioCondition& cond : step.conditions)
            {
                inspect(scenario_.variables[cond.variable].participant);
                for (const ScenarioComparison& comp : cond.all)
                {
                    if (comp.rhs_variable)
                    {
                        inspect(scenario_.variables[*comp.rhs_variable].participant);
                    }
                }
            }
            if (!overlaps || has_unsettleable)
            {
                continue;
            }
            const std::size_t before_size = req.participants.size();
            for (const ScenarioCondition& cond : step.conditions)
            {
                add_participant(scenario_.variables[cond.variable].participant);
                for (const ScenarioComparison& comp : cond.all)
                {
                    if (comp.rhs_variable)
                    {
                        add_participant(scenario_.variables[*comp.rhs_variable].participant);
                    }
                }
            }
            if (req.participants.size() != before_size)
            {
                expanded = true;
            }
        }
    }
    for (const Write& w : sent_)
    {
        if (!w.writes.empty() && applied_step(w) <= p)
        {
            if (std::find(req.write_tickets.begin(), req.write_tickets.end(), w.ticket) == req.write_tickets.end())
            {
                req.write_tickets.push_back(w.ticket);
            }
        }
    }
    if (allow_can_settle_at_p_ && !settled_can_at_p_)
    {
        for (const CanWatch& cw : can_watches_)
        {
            if (cw.decided || cw.from > p)
            {
                continue;
            }
            const ScenarioStep& step = scenario_.steps[cw.step];
            if (cw.until <= p || (step.can_expect && step.can_expect->match == CanMatchMode::First))
            {
                req.can = true;
                break;
            }
        }
    }
    return req;
}

bool ScenarioEngine::watch_participants_in_mask(const Scenario& scenario, const Watch& watch,
                                                const std::vector<bool>& mask) noexcept
{
    if (watch.step >= scenario.steps.size())
    {
        return true;
    }
    const auto allowed = [&](std::size_t participant) noexcept {
        return participant < mask.size() && mask[participant];
    };
    const ScenarioStep& step = scenario.steps[watch.step];
    for (const ScenarioCondition& cond : step.conditions)
    {
        if (!allowed(scenario.variables[cond.variable].participant))
        {
            return false;
        }
        for (const ScenarioComparison& comp : cond.all)
        {
            if (comp.rhs_variable && !allowed(scenario.variables[*comp.rhs_variable].participant))
            {
                return false;
            }
        }
    }
    return true;
}

bool ScenarioEngine::watch_participants_settled(const Watch& watch) const noexcept
{
    if (watch.step >= scenario_.steps.size())
    {
        return true;
    }
    const auto is_settled = [&](std::size_t participant) noexcept {
        if (derived_evaluator_ != nullptr && is_derived_participant(participant))
        {
            for (const std::size_t sp : derived_source_participants_)
            {
                if (sp < peer_stopped_.size() && peer_stopped_[sp])
                {
                    continue;
                }
                if (sp < settled_participants_at_p_.size() && !settled_participants_at_p_[sp])
                {
                    return false;
                }
            }
            return true;
        }
        return participant >= settled_participants_at_p_.size() || settled_participants_at_p_[participant];
    };
    const ScenarioStep& step = scenario_.steps[watch.step];
    for (const ScenarioCondition& cond : step.conditions)
    {
        if (!is_settled(scenario_.variables[cond.variable].participant))
        {
            return false;
        }
        for (const ScenarioComparison& comp : cond.all)
        {
            if (comp.rhs_variable && !is_settled(scenario_.variables[*comp.rhs_variable].participant))
            {
                return false;
            }
        }
    }
    return true;
}

std::vector<bool> ScenarioEngine::consumable_participants_at(SimTime p) const
{
    std::vector<bool> can = settled_participants_at_p_;
    if (derived_evaluator_ != nullptr && !derived_participant_indices_.empty())
    {
        bool all_src = true;
        for (const std::size_t sp : derived_source_participants_)
        {
            if (sp < peer_stopped_.size() && peer_stopped_[sp])
            {
                continue;
            }
            if (sp < can.size() && !can[sp])
            {
                all_src = false;
                break;
            }
        }
        if (all_src)
        {
            for (const std::size_t dp : derived_participant_indices_)
            {
                if (dp < can.size())
                {
                    can[dp] = true;
                }
            }
        }
    }
    if (can.size() < scenario_.participants.size())
    {
        can.resize(scenario_.participants.size(), false);
    }
    // Fixed-point closure: if any active undecided watch at `p` references an unsettled (or
    // blocked) participant, do not consume ANY of that watch's participants' `t == p` events so
    // `observe(p + tick)` still sees the settled peer's `t == p` event and evaluates the watch.
    bool changed = true;
    while (changed)
    {
        changed = false;
        for (const Watch& w : watches_)
        {
            if (w.step >= run_.steps.size() || w.step >= scenario_.steps.size())
            {
                continue;
            }
            if (w.from > p || (w.until && p > *w.until))
            {
                continue;
            }
            if (watch_participants_in_mask(scenario_, w, can))
            {
                continue;
            }
            const auto block = [&](std::size_t participant) {
                if (participant < can.size() && can[participant])
                {
                    can[participant] = false;
                    changed = true;
                }
            };
            const ScenarioStep& step = scenario_.steps[w.step];
            for (const ScenarioCondition& cond : step.conditions)
            {
                block(scenario_.variables[cond.variable].participant);
                for (const ScenarioComparison& comp : cond.all)
                {
                    if (comp.rhs_variable)
                    {
                        block(scenario_.variables[*comp.rhs_variable].participant);
                    }
                }
            }
        }
    }
    return can;
}

bool ScenarioEngine::has_settled_ready_watch_at(SimTime p) const
{
    const std::vector<bool> can = consumable_participants_at(p);
    for (const Watch& w : watches_)
    {
        if (w.step >= run_.steps.size() || !watch_participants_in_mask(scenario_, w, can))
        {
            continue;
        }
        if ((!w.opened && w.from <= p) || (w.opened && w.until && *w.until <= p))
        {
            return true;
        }
    }
    if (settled_can_at_p_)
    {
        for (const CanWatch& cw : can_watches_)
        {
            if (cw.decided)
            {
                continue;
            }
            if ((!cw.opened && cw.from <= p) || (cw.opened && cw.until <= p))
            {
                return true;
            }
        }
    }
    return false;
}

void ScenarioEngine::settle_and_check_passed(SimTime p)
{
    if (phase_ == Phase::Running && can_settle_at(p))
    {
        settle_at(p);
    }
    if (phase_ == Phase::Running && (derived_evaluator_ == nullptr || settled_at_now_) &&
        (end_ms_ || max_parallel_join_ || scenario_.has_peer_actions) &&
        writes_drained() &&
        (!end_ms_ || (p >= *end_ms_ && sent_.empty())) &&
        (!max_parallel_join_ || p >= *max_parallel_join_) &&
        done_ == run_.steps.size() && to_send_.empty() &&
        watches_.empty() && can_watches_.empty() && base_.has_value() && !active_group_.has_value() &&
        next_ == scenario_.steps.size() && lines_->active_motions.empty())
    {
        finish(ScenarioStatus::Passed);
    }
}

bool ScenarioEngine::step_failing_tail(SimTime p)
{
    observe_tail(p, *tail_end_);
    if (p > *tail_end_)
    {
        finish_failing_tail(*tail_end_);
        return true;
    }
    return false;
}

bool ScenarioEngine::tick(SimTime p)
{
    settled_at_now_ = false;
    pending_settle_ = false;
    allow_can_settle_at_p_ = true;
    settled_can_at_p_ = false;
    settled_participants_at_p_.clear();
    unsettleable_participants_at_p_.clear();
    last_settle_req_ = {};
    if (!begun_ || (stop_at_ && p >= *stop_at_))
    {
        return false;
    }
    now_ = p;
    if (phase_ == Phase::FailingTail)
    {
        return step_failing_tail(p);
    }
    if (phase_ == Phase::Over)
    {
        if (!run_.over_at)
        {
            run_.over_at = p;
        }
        close_record();
        return true;
    }
    judge(p);
    if (phase_ == Phase::Running)
    {
        observe(p);
    }
    if (phase_ == Phase::Running && derived_evaluator_ != nullptr)
    {
        snapshot_before_p_derived(p);
    }
    if (phase_ == Phase::Running && scenario_.has_conditional_steps)
    {
        snapshot_before_p(p);
    }
    if (phase_ == Phase::Running)
    {
        observe_extra(p);
    }
    if (phase_ == Phase::Running)
    {
        issue(p + tick_);
    }
    settle_and_check_passed(p);
    if (phase_ == Phase::Running)
    {
        submit(p, p + tick_, false);
    }
    if (phase_ == Phase::FailingTail)
    {
        // Entered FailingTail during this tick: drain remaining samples < p up to tail_end_.
        return step_failing_tail(p);
    }
    if (phase_ == Phase::Over && !run_.over_at)
    {
        run_.over_at = p;
    }
    close_record();
    return phase_ == Phase::Over;
}

void ScenarioEngine::snapshot_before_p(SimTime p)
{
    before_p_boundary_ = p;
    before_p_valid_ = true;
    before_p_vars_.resize(variables_.size());
    before_p_peers_.resize(scenario_.participants.size());
    for (std::size_t i = 0; i < scenario_.participants.size(); ++i)
    {
        snapshot_before_p_participant(i);
    }
}

void ScenarioEngine::snapshot_before_p_participant(std::size_t participant)
{
    if (!before_p_valid_ || participant >= scenario_.participants.size())
    {
        return;
    }
    if (before_p_peers_.size() != scenario_.participants.size())
    {
        before_p_peers_.resize(scenario_.participants.size());
    }
    if (before_p_vars_.size() != variables_.size())
    {
        before_p_vars_.resize(variables_.size());
    }
    BeforePParticipant& dst = before_p_peers_[participant];
    dst = BeforePParticipant{};
    dst.generation = participant < peer_generation_.size() ? peer_generation_[participant] : 0;
    if (participant < sampling_.size())
    {
        const ParticipantSampling& ps = sampling_[participant];
        dst.observed_first_step = ps.observed_first_step;
        dst.last_sample_time = ps.last_sample_time;
        dst.last_grid_sample_time = ps.last_grid_sample_time;
        dst.disconnected_at = ps.disconnected_at;
        dst.seq_gap = ps.seq_gap;
        dst.seq_gap_from = ps.seq_gap_from;
        dst.seq_gap_to = ps.seq_gap_to;
        dst.seq_gap_at = ps.seq_gap_at;
    }
    for (std::size_t i = 0; i < variables_.size(); ++i)
    {
        if (scenario_.variables[i].participant != participant)
        {
            continue;
        }
        snapshot_before_p_variable(i);
    }
}

void ScenarioEngine::snapshot_before_p_variable(std::size_t variable)
{
    if (!before_p_valid_ || variable >= variables_.size())
    {
        return;
    }
    if (before_p_vars_.size() != variables_.size())
    {
        before_p_vars_.resize(variables_.size());
    }
    const Variable& src = variables_[variable];
    BeforePVariable& vdst = before_p_vars_[variable];
    vdst.value = src.value;
    vdst.value_time = src.value_time;
    vdst.availability = src.observed_availability;
    vdst.availability_time = src.availability_time;
    vdst.availability_since_time = src.availability_since_time;
    vdst.availability_supported = src.availability_supported;
    vdst.peer_disconnected_at_bind = src.peer_disconnected_at_bind;
    vdst.disconnected_at = src.disconnected_at;
    vdst.derived_invalid_at = src.derived_invalid_at;
    vdst.problem = src.problem;
}

void ScenarioEngine::snapshot_before_p_derived(SimTime p)
{
    if (derived_evaluator_ == nullptr)
    {
        before_p_derived_valid_ = false;
        before_p_derived_inputs_.clear();
        before_p_derived_var_healthy_.clear();
        return;
    }
    before_p_derived_boundary_ = p;
    before_p_derived_valid_ = true;
    const auto& wvars = derived_evaluator_->watched_variables();
    before_p_derived_inputs_.clear();
    before_p_derived_inputs_.reserve(wvars.size());
    for (const std::string& full : wvars)
    {
        before_p_derived_inputs_.push_back(build_derived_input_sample(full));
    }
    before_p_derived_var_healthy_.assign(variables_.size(), false);
    for (std::size_t v = 0; v < variables_.size(); ++v)
    {
        if (is_derived_participant(scenario_.variables[v].participant) && variables_[v].value.has_value() &&
            !variables_[v].disconnected_at.has_value() && !variables_[v].derived_invalid_at.has_value())
        {
            before_p_derived_var_healthy_[v] = true;
        }
    }
}

std::optional<ScenarioEngine::SettleRequest> ScenarioEngine::tick_begin(SimTime p, bool allow_can_settle)
{
    settled_at_now_ = false;
    pending_settle_ = false;
    allow_can_settle_at_p_ = allow_can_settle;
    settled_can_at_p_ = false;
    settled_participants_at_p_.assign(scenario_.participants.size(), false);
    unsettleable_participants_at_p_.assign(scenario_.participants.size(), false);
    last_settle_req_ = {};
    if (!begun_ || (stop_at_ && p >= *stop_at_))
    {
        return std::nullopt;
    }
    now_ = p;
    if (phase_ == Phase::FailingTail)
    {
        (void)step_failing_tail(p);
        return std::nullopt;
    }
    if (phase_ == Phase::Over)
    {
        if (!run_.over_at)
        {
            run_.over_at = p;
        }
        close_record();
        return std::nullopt;
    }
    judge(p, /*inclusive=*/false);
    if (phase_ == Phase::Running)
    {
        observe(p, /*final_boundary=*/false, /*inclusive_p=*/false);
    }
    if (phase_ == Phase::Running && derived_evaluator_ != nullptr)
    {
        snapshot_before_p_derived(p);
    }
    if (phase_ == Phase::Running && scenario_.has_conditional_steps)
    {
        snapshot_before_p(p);
    }
    if (phase_ == Phase::Running)
    {
        observe_extra(p, /*inclusive_p=*/false);
    }
    if (phase_ == Phase::Running)
    {
        issue(p + tick_);
    }
    settle_and_check_passed(p);
    if (phase_ == Phase::Running &&
        (has_write_in_window(p, p + tick_) || (derived_evaluator_ != nullptr && !settled_at_now_)))
    {
        SettleRequest req = collect_settle_request(p);
        if (req.needed())
        {
            last_settle_req_ = req;
            pending_settle_ = true;
            return req;
        }
    }
    if (phase_ == Phase::Running)
    {
        submit(p, p + tick_, false);
    }
    if (phase_ == Phase::FailingTail)
    {
        (void)step_failing_tail(p);
        return std::nullopt;
    }
    if (phase_ == Phase::Over && !run_.over_at)
    {
        run_.over_at = p;
    }
    close_record();
    return std::nullopt;
}

bool ScenarioEngine::tick_after_settle(SimTime p, SettleRequest* next_settle,
                                       const std::vector<std::size_t>* settled_participants)
{
    if (next_settle != nullptr)
    {
        *next_settle = {};
    }
    if (!begun_ || (stop_at_ && p >= *stop_at_))
    {
        return false;
    }
    if (phase_ == Phase::Over)
    {
        if (!run_.over_at)
        {
            run_.over_at = p;
        }
        close_record();
        return true;
    }
    if (!pending_settle_ || now_ != p)
    {
        return phase_ == Phase::Over;
    }
    pending_settle_ = false;
    if (settled_participants_at_p_.size() != scenario_.participants.size())
    {
        settled_participants_at_p_.assign(scenario_.participants.size(), false);
    }
    if (unsettleable_participants_at_p_.size() != scenario_.participants.size())
    {
        unsettleable_participants_at_p_.assign(scenario_.participants.size(), false);
    }
    bool any_settled = last_settle_req_.can || !last_settle_req_.write_tickets.empty();
    for (const std::size_t idx : last_settle_req_.participants)
    {
        if (idx >= settled_participants_at_p_.size())
        {
            continue;
        }
        const bool was_settled =
            settled_participants == nullptr ||
            std::find(settled_participants->begin(), settled_participants->end(), idx) != settled_participants->end();
        if (was_settled)
        {
            settled_participants_at_p_[idx] = true;
            any_settled = true;
        }
        else
        {
            unsettleable_participants_at_p_[idx] = true;
        }
    }
    settled_can_at_p_ = settled_can_at_p_ || last_settle_req_.can;
    settled_at_now_ = settled_at_now_ || any_settled;
    last_settle_req_ = {};

    if (phase_ == Phase::Running)
    {
        judge(p, /*inclusive=*/true);
    }
    while (phase_ == Phase::Running)
    {
        observe(p, /*final_boundary=*/false, /*inclusive_p=*/true);
        if (phase_ != Phase::Running)
        {
            break;
        }
        observe_extra(p, /*inclusive_p=*/true);
        issue(p + tick_);
        if (phase_ != Phase::Running)
        {
            break;
        }
        if (has_write_in_window(p, p + tick_))
        {
            SettleRequest more = collect_settle_request(p);
            if (more.needed())
            {
                if (next_settle != nullptr)
                {
                    last_settle_req_ = more;
                    pending_settle_ = true;
                    *next_settle = std::move(more);
                    return false;
                }
                for (const std::size_t idx : more.participants)
                {
                    if (idx < settled_participants_at_p_.size())
                    {
                        settled_participants_at_p_[idx] = true;
                        settled_at_now_ = true;
                    }
                }
                if (more.can)
                {
                    settled_can_at_p_ = true;
                    settled_at_now_ = true;
                }
                continue;
            }
        }
        if (has_settled_ready_watch_at(p))
        {
            continue;
        }
        break;
    }
    settle_and_check_passed(p);
    if (phase_ == Phase::Running)
    {
        submit(p, p + tick_, false);
    }
    if (phase_ == Phase::FailingTail)
    {
        // Keep FailingTail draining strictly `< p` so unsettled peers' and extra participants'
        // `t == p` samples are deferred until the next tick (`p + tick`) and recorded together.
        return step_failing_tail(p);
    }
    if (phase_ == Phase::Over && !run_.over_at)
    {
        run_.over_at = p;
    }
    close_record();
    return phase_ == Phase::Over;
}

void ScenarioEngine::settle_peer_failure()
{
    if (phase_ == Phase::Running && next_ < scenario_.steps.size() &&
        detail::is_peer_action(scenario_.steps[next_].kind) && run_.steps[next_].status == StepStatus::Running)
    {
        const PeerActionResult result = port_.peer_action(scenario_.steps[next_], /*submit=*/false);
        if (result.status == PeerActionStatus::Failure)
        {
            fail(next_, now_, "scenario-peer",
                 result.reason.empty() ? std::string("peer action failed") : result.reason, {},
                 /*allow_tail=*/false, /*independent_failure=*/true);
        }
    }
}

bool ScenarioEngine::is_derived_participant(std::size_t p) const noexcept
{
    return std::find(derived_participant_indices_.begin(), derived_participant_indices_.end(), p) !=
           derived_participant_indices_.end();
}

void ScenarioEngine::resolve_internal_inputs_for_peer(std::size_t p)
{
    if (p >= peer_schemas_.size())
    {
        return;
    }
    const auto& schema = peer_schemas_[p];
    for (InternalInputVar& ii : internal_inputs_)
    {
        if (ii.participant != p)
        {
            continue;
        }
        ii.schema_index.reset();
        for (std::size_t si = 0; si < schema.size(); ++si)
        {
            if (schema[si].name == ii.var_name)
            {
                ii.schema_index = si;
                break;
            }
        }
    }
}

void ScenarioEngine::set_derived_evaluator(DerivedEvaluator* evaluator)
{
    derived_evaluator_ = evaluator;
    derived_participant_indices_.clear();
    derived_source_participants_.clear();
    internal_inputs_.clear();
    derived_last_var_keys_.clear();
    before_p_derived_valid_ = false;
    before_p_derived_inputs_.clear();
    before_p_derived_var_healthy_.clear();
    if (evaluator == nullptr)
    {
        return;
    }
    for (const std::string& dname : evaluator->derived_participant_names())
    {
        for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
        {
            if (scenario_.participants[p].name == dname)
            {
                if (!is_derived_participant(p))
                {
                    derived_participant_indices_.push_back(p);
                }
                break;
            }
        }
    }
    for (const std::string& pname : evaluator->watched_participants())
    {
        for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
        {
            if (scenario_.participants[p].name == pname)
            {
                if (std::find(derived_source_participants_.begin(), derived_source_participants_.end(), p) ==
                    derived_source_participants_.end())
                {
                    derived_source_participants_.push_back(p);
                }
                if (p < participants_read_.size())
                {
                    participants_read_[p] = true;
                }
                any_read_ = true;
            }
        }
    }
    for (const std::string& full : evaluator->watched_variables())
    {
        const auto dot = full.find('.');
        if (dot == std::string::npos)
        {
            continue;
        }
        const std::string pfx = full.substr(0, dot);
        const std::string vname = full.substr(dot + 1);
        for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
        {
            if (scenario_.participants[p].name == pfx)
            {
                InternalInputVar ii;
                ii.participant = p;
                ii.var_name = vname;
                ii.full_name = full;
                internal_inputs_.push_back(std::move(ii));
                break;
            }
        }
    }
    for (std::size_t p = 0; p < scenario_.participants.size(); ++p)
    {
        resolve_internal_inputs_for_peer(p);
    }
    derived_last_var_keys_.assign(evaluator->watched_variables().size(), {0, 0, -1, 0});
}

void ScenarioEngine::fail_derived(SimTime at, std::string code, std::string message)
{
    if (phase_ != Phase::Running)
    {
        return;
    }
    run_.code = std::move(code);
    run_.message = std::move(message);
    run_.failed_at = at;
    run_.over_at = at;
    finish(ScenarioStatus::Failed);
    close_record();
}

DerivedInputSample ScenarioEngine::build_derived_input_sample(std::string_view full) const
{
    const auto to_finite_double = [](const control::Value& cv) -> std::optional<double> {
        if (const auto* d = std::get_if<double>(&cv))
        {
            return std::isfinite(*d) ? std::optional<double>(*d) : std::nullopt;
        }
        if (const auto* i = std::get_if<std::int64_t>(&cv))
        {
            return static_cast<double>(*i);
        }
        if (const auto* b = std::get_if<bool>(&cv))
        {
            return *b ? 1.0 : 0.0;
        }
        return std::nullopt;
    };

    DerivedInputSample rs;
    rs.name = std::string(full);
    for (const InternalInputVar& ii : internal_inputs_)
    {
        if (ii.full_name == full)
        {
            const std::size_t pidx = ii.participant;
            rs.gen = pidx < peer_generation_.size() ? peer_generation_[pidx] : 1;
            const bool conn = pidx < peer_connected_.size() ? peer_connected_[pidx] : false;
            const bool stp = pidx < peer_stopped_.size() ? peer_stopped_[pidx] : false;
            rs.seq = ii.seq;
            rs.value = ii.value;
            if (ii.value_time.has_value())
            {
                rs.sample_ns = to_ns(*ii.value_time);
            }
            rs.flags = static_cast<std::uint8_t>((conn ? 1u : 0u) | (stp ? 2u : 0u) | (rs.value.has_value() ? 4u : 0u));
            return rs;
        }
    }
    for (std::size_t v = 0; v < scenario_.variables.size(); ++v)
    {
        if (scenario_.variables[v].text == full)
        {
            const std::size_t pidx = scenario_.variables[v].participant;
            rs.gen = pidx < peer_generation_.size() ? peer_generation_[pidx] : 1;
            const bool conn = pidx < peer_connected_.size() ? peer_connected_[pidx] : false;
            const bool stp = pidx < peer_stopped_.size() ? peer_stopped_[pidx] : false;
            rs.seq = pidx < sampling_.size() ? sampling_[pidx].last_sequence : 0;
            if (variables_[v].value.has_value() && variables_[v].value_time.has_value())
            {
                rs.value = to_finite_double(*variables_[v].value);
                if (rs.value.has_value())
                {
                    rs.sample_ns = to_ns(*variables_[v].value_time);
                }
            }
            rs.flags = static_cast<std::uint8_t>((conn ? 1u : 0u) | (stp ? 2u : 0u) | (rs.value.has_value() ? 4u : 0u));
            return rs;
        }
    }
    return rs;
}

void ScenarioEngine::apply_derived_outputs(SimTime t, const std::vector<DerivedOutputValue>& outs,
                                           const std::vector<bool>* allowed_dp,
                                           const std::vector<bool>* protect_healthy_vars,
                                           std::vector<std::size_t>* affected_vars,
                                           std::vector<DerivedBeforePUpdate>* affected_peers)
{
    std::vector<std::size_t> stepped_dps;
    std::vector<std::size_t> invalid_dps;
    const auto add_unique = [](std::vector<std::size_t>& vec, std::size_t idx) {
        if (std::find(vec.begin(), vec.end(), idx) == vec.end())
        {
            vec.push_back(idx);
        }
    };
    for (const DerivedOutputValue& dv : outs)
    {
        std::optional<std::size_t> dp_opt;
        for (const std::size_t cand : derived_participant_indices_)
        {
            if (scenario_.participants[cand].name == dv.participant)
            {
                dp_opt = cand;
                break;
            }
        }
        if (!dp_opt.has_value())
        {
            continue;
        }
        const std::size_t dp = *dp_opt;
        if (allowed_dp != nullptr && (dp >= allowed_dp->size() || !(*allowed_dp)[dp]))
        {
            continue;
        }
        if (dv.state == DerivedOutputState::Held)
        {
            continue;
        }
        if (protect_healthy_vars != nullptr)
        {
            bool protected_var = false;
            for (std::size_t v = 0; v < scenario_.variables.size(); ++v)
            {
                if (scenario_.variables[v].participant == dp && scenario_.variables[v].name == dv.name &&
                    v < protect_healthy_vars->size() && (*protect_healthy_vars)[v])
                {
                    protected_var = true;
                    break;
                }
            }
            if (protected_var)
            {
                continue;
            }
        }
        if (dv.state == DerivedOutputState::NewSample && dv.value.has_value())
        {
            add_unique(stepped_dps, dp);
            for (std::size_t v = 0; v < scenario_.variables.size(); ++v)
            {
                if (scenario_.variables[v].participant == dp && scenario_.variables[v].name == dv.name)
                {
                    variables_[v].disconnected_at.reset();
                    variables_[v].derived_invalid_at.reset();
                    variables_[v].problem.clear();
                    variables_[v].value = control::Value{*dv.value};
                    variables_[v].value_time = t;
                    if (record_ != nullptr)
                    {
                        record_->sampled(v, t, control::Value{*dv.value});
                    }
                    if (affected_vars != nullptr)
                    {
                        add_unique(*affected_vars, v);
                    }
                }
            }
            for (const ExtraVariable& ev : extra_variables_)
            {
                if (ev.scenario_participant == dp && ev.name == dv.name && record_ != nullptr)
                {
                    record_->sampled(ev.timeline_index, t, control::Value{*dv.value});
                }
            }
        }
        else // DerivedOutputState::Invalid
        {
            add_unique(invalid_dps, dp);
            for (std::size_t v = 0; v < scenario_.variables.size(); ++v)
            {
                if (scenario_.variables[v].participant == dp && scenario_.variables[v].name == dv.name)
                {
                    variables_[v].value.reset();
                    variables_[v].value_time.reset();
                    variables_[v].derived_invalid_at = t;
                    if (record_ != nullptr)
                    {
                        record_->derived_invalidated(v);
                    }
                    if (affected_vars != nullptr)
                    {
                        add_unique(*affected_vars, v);
                    }
                }
            }
            for (const ExtraVariable& ev : extra_variables_)
            {
                if (ev.scenario_participant == dp && ev.name == dv.name && record_ != nullptr)
                {
                    record_->derived_invalidated(ev.timeline_index);
                }
            }
        }
    }

    // Reset phase tracking only for derived participants that emitted no NewSample at `t`
    // and have no remaining valid sibling variable on the same participant.
    for (const std::size_t dp : invalid_dps)
    {
        if (std::find(stepped_dps.begin(), stepped_dps.end(), dp) != stepped_dps.end() || dp >= sampling_.size())
        {
            continue;
        }
        bool any_valid_var = false;
        for (std::size_t v = 0; v < variables_.size(); ++v)
        {
            if (scenario_.variables[v].participant == dp && variables_[v].value.has_value())
            {
                any_valid_var = true;
                break;
            }
        }
        if (!any_valid_var)
        {
            if (affected_peers == nullptr && scenario_.samples == ScenarioSamples::EveryStep &&
                !sampling_[dp].disconnected_at.has_value())
            {
                latch_watch_coverage_before_unavailable(dp, t, "invalidation");
                for (Watch& w : watches_)
                {
                    if (w.step >= run_.steps.size() || w.from > t)
                    {
                        continue;
                    }
                    for (WatchParticipantState& wp : w.participants)
                    {
                        if (wp.participant != dp)
                        {
                            continue;
                        }
                        // Never clear wp.prior_missing_message: pre-invalidation drops stay latched.
                        wp.grid_samples_in_window = 0;
                        wp.last_counted_time.reset();
                        wp.seq_gap_in_window = false;
                        wp.seq_gap_at.reset();
                        wp.seq_gap_from = 0;
                        wp.seq_gap_to = 0;
                        wp.segment_from.reset();
                    }
                }
            }
            sampling_[dp].observed_first_step.reset();
            sampling_[dp].last_sample_time.reset();
            sampling_[dp].last_grid_sample_time.reset();
        }
    }
    if (affected_peers != nullptr)
    {
        for (const std::size_t dp : stepped_dps)
        {
            affected_peers->push_back(DerivedBeforePUpdate{dp, t, true});
        }
        for (const std::size_t dp : invalid_dps)
        {
            if (std::find(stepped_dps.begin(), stepped_dps.end(), dp) == stepped_dps.end())
            {
                affected_peers->push_back(DerivedBeforePUpdate{dp, t, false});
            }
        }
    }

    const std::int64_t t_ns = to_ns(t);
    for (const std::size_t dp : stepped_dps)
    {
        bool reactivated = false;
        if (dp < sampling_.size())
        {
            reactivated = !sampling_[dp].observed_first_step.has_value();
            if (!sampling_[dp].observed_first_step || t < *sampling_[dp].observed_first_step)
            {
                sampling_[dp].observed_first_step = t;
            }
            if (!sampling_[dp].last_sample_time || t > *sampling_[dp].last_sample_time)
            {
                sampling_[dp].last_sample_time = t;
            }
            const std::int64_t p_ns = scenario_.participants[dp].step.count();
            const auto f_ns = observed_first_step_ns(dp);
            if (f_ns && p_ns > 0 && ((t_ns - *f_ns) % p_ns == 0) &&
                (!sampling_[dp].last_grid_sample_time || t > *sampling_[dp].last_grid_sample_time))
            {
                sampling_[dp].last_grid_sample_time = t;
            }
            ++sampling_[dp].last_sequence;
        }
        const std::int64_t period_ns = scenario_.participants[dp].step.count();
        const auto first_ns = observed_first_step_ns(dp);
        for (Watch& w : watches_)
        {
            if (w.step >= run_.steps.size())
            {
                continue;
            }
            for (WatchParticipantState& wp : w.participants)
            {
                if (wp.participant != dp)
                {
                    continue;
                }
                if (affected_peers == nullptr && reactivated && scenario_.samples == ScenarioSamples::EveryStep &&
                    w.from <= t)
                {
                    // Start a fresh coverage segment on re-activation, preserving any prior_missing_message.
                    wp.grid_samples_in_window = 0;
                    wp.last_counted_time.reset();
                    wp.seq_gap_in_window = false;
                    wp.seq_gap_at.reset();
                    wp.seq_gap_from = 0;
                    wp.seq_gap_to = 0;
                    wp.segment_from = t;
                    if (t > w.from)
                    {
                        wp.has_sample_at_from = true;
                    }
                }
                if (t == w.from)
                {
                    wp.has_sample_at_from = true;
                }
                const bool in_window =
                    wp.segment_from
                        ? (t >= *wp.segment_from && (!w.until || t <= *w.until))
                        : (w.beside ? (t >= w.from && (!w.until || t <= *w.until))
                                    : (t > w.from && (!w.until || t <= *w.until)));
                if (first_ns && period_ns > 0 && in_window &&
                    ((t_ns - *first_ns) % period_ns == 0) && wp.last_counted_time != t)
                {
                    ++wp.grid_samples_in_window;
                    wp.last_counted_time = t;
                }
            }
        }
    }
}

void ScenarioEngine::evaluate_derived(SimTime t, SimTime p)
{
    if (derived_evaluator_ == nullptr || phase_ != Phase::Running)
    {
        return;
    }
    const auto& wvars = derived_evaluator_->watched_variables();
    std::vector<DerivedInputSample> payload;
    payload.reserve(wvars.size());
    bool any_change = false;
    for (std::size_t wi = 0; wi < wvars.size(); ++wi)
    {
        DerivedInputSample rs = build_derived_input_sample(wvars[wi]);
        const auto cur_key = std::tuple<std::uint64_t, std::uint64_t, std::int64_t, std::uint8_t>{
            rs.gen, rs.seq, rs.sample_ns.value_or(-1), rs.flags};
        if (wi < derived_last_var_keys_.size() && cur_key != derived_last_var_keys_[wi])
        {
            any_change = true;
            derived_last_var_keys_[wi] = cur_key;
        }
        payload.push_back(std::move(rs));
    }
    if (!any_change)
    {
        return;
    }

    std::vector<DerivedOutputValue> outs;
    const DerivedEvalResult res = derived_evaluator_->evaluate(to_ns(t), to_ns(p), payload, outs);
    if (res.status != DerivedEvalStatus::Ok)
    {
        fail_derived(t, res.code.empty() ? std::string("derived-error") : res.code,
                     res.plugin_id + ": " + res.reason + (res.detail.empty() ? "" : " (" + res.detail + ")"));
        return;
    }
    apply_derived_outputs(t, outs, /*allowed_dp=*/nullptr, /*protect_healthy_vars=*/nullptr,
                          /*affected_vars=*/nullptr, /*affected_peers=*/nullptr);
}

void ScenarioEngine::evaluate_derived_for_started_peer(
    std::size_t started_participant, SimTime t, SimTime p, bool use_before_p_for_others,
    const std::vector<bool>* protect_healthy_vars, std::vector<std::size_t>* affected_vars,
    std::vector<DerivedBeforePUpdate>* affected_peers)
{
    if (derived_evaluator_ == nullptr || phase_ != Phase::Running ||
        started_participant >= scenario_.participants.size())
    {
        return;
    }
    const std::string& started_name = scenario_.participants[started_participant].name;
    const std::vector<std::string> dep_names = derived_evaluator_->derived_participants_for_source(started_name);
    std::vector<bool> allowed_dp(scenario_.participants.size(), false);
    bool any_allowed_dp = false;
    for (const std::size_t dp : derived_participant_indices_)
    {
        if (std::find(dep_names.begin(), dep_names.end(), scenario_.participants[dp].name) == dep_names.end())
        {
            continue;
        }
        allowed_dp[dp] = true;
        any_allowed_dp = true;
    }
    if (!any_allowed_dp)
    {
        return;
    }

    const auto& wvars = derived_evaluator_->watched_variables();
    const bool can_use_before_p =
        use_before_p_for_others && before_p_derived_valid_ && before_p_derived_boundary_ == p &&
        before_p_derived_inputs_.size() == wvars.size();

    std::vector<DerivedInputSample> payload;
    payload.reserve(wvars.size());
    bool any_change = false;
    for (std::size_t wi = 0; wi < wvars.size(); ++wi)
    {
        const std::string& full = wvars[wi];
        const auto dot = full.find('.');
        const bool is_started_var =
            (dot != std::string::npos && std::string_view(full).substr(0, dot) == started_name);

        DerivedInputSample rs =
            (!is_started_var && can_use_before_p) ? before_p_derived_inputs_[wi] : build_derived_input_sample(full);
        const auto cur_key = std::tuple<std::uint64_t, std::uint64_t, std::int64_t, std::uint8_t>{
            rs.gen, rs.seq, rs.sample_ns.value_or(-1), rs.flags};
        if (is_started_var)
        {
            if (wi < derived_last_var_keys_.size() && cur_key != derived_last_var_keys_[wi])
            {
                any_change = true;
                derived_last_var_keys_[wi] = cur_key;
            }
        }
        else if (!use_before_p_for_others)
        {
            any_change = true;
        }
        payload.push_back(std::move(rs));
    }
    if (!any_change)
    {
        return;
    }

    std::vector<DerivedOutputValue> outs;
    const DerivedEvalResult res =
        derived_evaluator_->evaluate_for_source(started_name, to_ns(t), to_ns(p), payload, outs);
    if (res.status != DerivedEvalStatus::Ok)
    {
        fail_derived(t, res.code.empty() ? std::string("derived-error") : res.code,
                     res.plugin_id + ": " + res.reason + (res.detail.empty() ? "" : " (" + res.detail + ")"));
        return;
    }
    apply_derived_outputs(t, outs, &allowed_dp, protect_healthy_vars, affected_vars, affected_peers);
}

void ScenarioEngine::stopped_at(SimTime p)
{
    settled_at_now_ = false;
    pending_settle_ = false;
    allow_can_settle_at_p_ = true;
    settled_can_at_p_ = false;
    settled_participants_at_p_.assign(scenario_.participants.size(), false);
    unsettleable_participants_at_p_.assign(scenario_.participants.size(), false);
    last_settle_req_ = {};
    if (phase_ == Phase::Over || !begun_)
    {
        return;
    }
    now_ = p;
    const auto drain_tail_at_stop = [&]() {
        const SimTime limit = std::min(p, *tail_end_);
        observe_tail(std::nullopt, limit);
        const SimTime to = std::min(std::max(*tail_fail_at_, p), *tail_end_);
        finish_failing_tail(to);
    };
    if (phase_ == Phase::FailingTail)
    {
        drain_tail_at_stop();
        return;
    }
    settle_peer_failure();
    if (phase_ == Phase::Running)
    {
        judge(p);
    }
    if (phase_ == Phase::Running)
    {
        observe(p, true);
    }
    if (phase_ == Phase::FailingTail)
    {
        drain_tail_at_stop();
        return;
    }
    if (phase_ == Phase::Running)
    {
        observe_extra(p);
    }
    if (phase_ == Phase::Running)
    {
        if (done_ == run_.steps.size() && (!end_ms_ || p >= *end_ms_) &&
            (!max_parallel_join_ || p >= *max_parallel_join_) && sent_.empty() && to_send_.empty() &&
            watches_.empty() && can_watches_.empty() && base_.has_value() && !active_group_.has_value() &&
            next_ == scenario_.steps.size() && lines_->active_motions.empty())
        {
            finish(ScenarioStatus::Passed);
        }
        else
        {
            finish(ScenarioStatus::Incomplete);
        }
    }
    run_.over_at = p;
    close_record();
}

void ScenarioEngine::cut_short()
{
    pending_settle_ = false;
    last_settle_req_ = {};
    if (!begun_ || phase_ == Phase::Over)
    {
        return;
    }
    if (phase_ == Phase::FailingTail)
    {
        observe_tail(std::nullopt, *tail_end_);
        const SimTime to = std::min(std::max(*tail_fail_at_, tail_last_seen_.value_or(*tail_fail_at_)), *tail_end_);
        finish_failing_tail(to);
        return;
    }
    settle_peer_failure();
    if (phase_ == Phase::Running)
    {
        finish(ScenarioStatus::Incomplete);
    }
    close_record();
}

void ScenarioEngine::superseded()
{
    if (!begun_ || run_.status == ScenarioStatus::Passed || tail_entered_)
    {
        return;
    }
    if (phase_ == Phase::Running)
    {
        settle_peer_failure();
    }
    if ((scenario_.has_peer_actions || !scenario_.parallel_groups.empty()) && independent_failure_established_)
    {
        close_record();
        return;
    }
    for (ScenarioStepRun& step : run_.steps)
    {
        if (step.status == StepStatus::Failed)
        {
            step.status = StepStatus::Running;
            step.at.reset();
            step.failed_line = 0;
            step.code.clear();
            step.message.clear();
            step.failure.reset();
            step.can_evidence.reset();
            step.condition.reset();
        }
        else if (step.status == StepStatus::Unfinished)
        {
            step.at.reset();
            step.code.clear();
            step.message.clear();
        }
    }
    for (ScenarioParallelGroupRun& gr : run_.parallel_groups)
    {
        if (gr.status == StepStatus::Failed)
        {
            gr.status = StepStatus::NotRun;
        }
    }
    run_.over_at.reset();
    run_.code.clear();
    run_.message.clear();
    run_.failed_at.reset();
    run_.failed_file.clear();
    run_.failed_line = 0;
    run_.failed_name.clear();
    run_.failed_call_stack.clear();
    finish(ScenarioStatus::Incomplete);
    close_record();
}

} // namespace vehicle_sil::scenario
