// SPDX-License-Identifier: MIT
//
// Input line placement, dither grid, write batching, and write-result judgment of ScenarioEngine
// (scenario_run.hpp).
#include "scenario_run_internal.hpp"
#include "vehicle_sil/control/range.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

using detail::ms_text;
using detail::target_status_text;

namespace {

template <class Fn>
void for_each_overlay(const std::vector<ScenarioOverlay>& overlays, const std::vector<std::size_t>& parts, Fn&& fn)
{
    if (parts.empty())
    {
        for (std::size_t i = 0; i < overlays.size(); ++i)
        {
            fn(i, overlays[i]);
        }
        return;
    }
    for (const std::size_t idx : parts)
    {
        fn(idx, overlays[idx]);
    }
}

/// "0 to 100", "100 at most", "0 at least".
std::string range_text(const ScenarioVariable& v)
{
    const bool as_integer = v.type == control::ValueType::Integer || v.type == control::ValueType::Enum;
    const bool empty_integer = as_integer && control::integer_range_is_empty(v.min, v.max);
    const auto text = [&](double end, bool is_min) {
        if (as_integer && !empty_integer)
        {
            if (const auto exact = is_min ? control::integer_at_least(end) : control::integer_at_most(end))
            {
                return value_text(control::Value{*exact});
            }
        }
        return value_text(control::Value{end});
    };
    return v.min && v.max ? text(*v.min, true) + " to " + text(*v.max, false)
                          : v.max ? "(" + text(*v.max, false) + " at most)"
                                  : v.min ? "(" + text(*v.min, true) + " at least)" : std::string{};
}

enum class WriteViolation
{
    None,
    WaveformBaseRange,  ///< Direct integer `set` base is outside int32_t when a dither overlay is active
    WaveformValueRange, ///< Quantized integer waveform/dither value is outside int32_t (or not representable as int64)
    NonIntegerValue,    ///< Value for an Integer/Enum variable is not an int64_t
    UnknownEnumItem,    ///< Enum int64_t value is not one of the declared items
    DeclaredRange,      ///< Integer/Enum int64_t value is outside declared [min, max]
};

std::string overlay_location_text(const ScenarioOverlay* overlay)
{
    if (overlay == nullptr)
    {
        return {};
    }
    return " (" +
           (overlay->file.empty() ? "line " + std::to_string(overlay->line)
                                  : overlay->file + ":" + std::to_string(overlay->line)) +
           ")";
}

enum class VerifyPhase
{
    Receipt,     ///< right after write()/settle(): non-final targets are still pending
    EarlySettle, ///< wait_done() at end_ms before judge deadline: non-final targets defer
    Deadline,    ///< judge() at/after deadline (or wait_done() with all targets final)
};

struct WriteVerification
{
    bool ok = true;
    bool independent_failure = true;
    SimTime max_applied_at{};
    std::string message{};
    TimelineFailure failure{};
    /// Populated when a single expected target failed with a non-Applied status (used by grid
    /// dither writes to preserve dither-specific refusal diagnostics).
    std::optional<control::TargetResult> failed_target{};
};

struct GridFailureDetails
{
    std::string message{};
    const ScenarioOverlay* source_dither = nullptr;
};

template <class AppliedTextFn>
GridFailureDetails format_grid_target_failure(const Scenario& scenario,
                                              const std::vector<const ScenarioOverlay*>& dither_by_var,
                                              const std::vector<ScenarioWrite>& writes, SimTime write_at,
                                              const TimelineFailure& failure, const control::TargetResult& target,
                                              const std::string& did_not, const std::string& hint,
                                              AppliedTextFn&& applied_text_fn)
{
    GridFailureDetails out;
    std::vector<const ScenarioWrite*> command;
    for (const ScenarioWrite& w : writes)
    {
        const ScenarioVariable& v = scenario.variables[w.variable];
        if (scenario.participants[v.participant].name == target.peer)
        {
            command.push_back(&w);
        }
    }
    const ScenarioWrite* named = failure.write && *failure.write < writes.size() ? &writes[*failure.write] : nullptr;
    const std::string why =
        std::string(target_status_text(target.status)) + (target.reason.empty() ? "" : " (" + target.reason + ")") + hint;
    if (named != nullptr)
    {
        const ScenarioVariable& v = scenario.variables[named->variable];
        const ScenarioOverlay* dither = dither_by_var[named->variable];
        out.message = "the dither of " + v.text +
                      (dither != nullptr ? " (" +
                                               (dither->file.empty() ? "line " + std::to_string(dither->line)
                                                                     : dither->file + ":" + std::to_string(dither->line)) +
                                               ")"
                                         : "") +
                      " wrote " + value_text(named->value, &v) + " at " + ms_text(write_at) + " ms, ";
        // Beyond its range, if that is what the agent says (not for a value that happens to be
        // outside while the write failed of something else: no link, no room, a setter).
        // This find("out of range") is the one place left that reads a reason's text to learn
        // what kind of refusal it is: a result has no field for the kind yet (a later revision
        // of the control messages can add one; then compare that field here).
        bool above = false;
        bool below = false;
        if (const auto* iv = std::get_if<std::int64_t>(&named->value))
        {
            above = v.max && !control::integer_in_range(*iv, std::nullopt, v.max);
            below = v.min && !control::integer_in_range(*iv, v.min, std::nullopt);
        }
        else
        {
            const double number = detail::number_of(named->value);
            above = v.max && number > *v.max;
            below = v.min && number < *v.min;
        }
        if (target.status == control::TargetStatus::Invalid && target.reason.find("out of range") != std::string::npos &&
            (above || below))
        {
            out.message += std::string(above ? "above" : "below") + " its range " + range_text(v) + " (" + target.reason +
                           "): lower its amplitude, or keep the value further from the end of the range";
        }
        else
        {
            out.message += "and participant '" + target.peer + "' " + did_not + " the write: " + why;
        }
        if (command.size() > 1)
        {
            out.message += "; the dither" + std::string(command.size() > 2 ? "s" : "") + " of " +
                           std::to_string(command.size() - 1) + " other input" + (command.size() > 2 ? "s" : "") +
                           " of that participant " + (command.size() > 2 ? "were" : "was") + " in the same command";
        }
    }
    else
    {
        // Not known which: the participant's command as a whole, with everything in it.
        std::string all;
        for (std::size_t i = 0; i < command.size(); ++i)
        {
            const ScenarioVariable& v = scenario.variables[command[i]->variable];
            all += (i == 0 ? "" : i + 1 == command.size() ? " and " : ", ") + v.text + " " +
                   value_text(command[i]->value, &v);
        }
        out.message = "the dithers of participant '" + target.peer + "' wrote " + all + " at " + ms_text(write_at) +
                      " ms as one command, and the participant " + did_not + " it: " + why +
                      " (which of the inputs it was about is not known; the reason may say)";
    }
    out.message += applied_text_fn(failure, target.peer);
    if (named != nullptr)
    {
        out.source_dither = dither_by_var[named->variable];
    }
    else if (!command.empty())
    {
        const ScenarioOverlay* firstDither = dither_by_var[command.front()->variable];
        if (firstDither != nullptr &&
            std::all_of(command.begin() + 1, command.end(), [&](const ScenarioWrite* w) {
                const ScenarioOverlay* other = dither_by_var[w->variable];
                return other != nullptr && other->file == firstDither->file && other->line == firstDither->line &&
                       other->name == firstDither->name && other->call_stack == firstDither->call_stack;
            }))
        {
            out.source_dither = firstDither;
        }
    }
    return out;
}

const ScenarioOverlay* grid_source_overlay(const std::vector<const ScenarioOverlay*>& dither_by_var,
                                           const std::vector<ScenarioWrite>& writes,
                                           const TimelineFailure& failure)
{
    if (failure.write && *failure.write < writes.size())
    {
        return dither_by_var[writes[*failure.write].variable];
    }
    if (writes.empty())
    {
        return nullptr;
    }
    const ScenarioOverlay* first = dither_by_var[writes.front().variable];
    if (first == nullptr)
    {
        return nullptr;
    }
    const bool all_same = std::all_of(writes.begin() + 1, writes.end(), [&](const ScenarioWrite& w) {
        const ScenarioOverlay* other = dither_by_var[w.variable];
        return other != nullptr && other->file == first->file && other->line == first->line &&
               other->name == first->name && other->call_stack == first->call_stack;
    });
    return all_same ? first : nullptr;
}

template <class AppliedTextFn>
GridFailureDetails format_grid_check(const Scenario& scenario,
                                     const std::vector<const ScenarioOverlay*>& dither_by_var,
                                     const std::vector<ScenarioWrite>& writes, SimTime write_at,
                                     const WriteVerification& check, bool lost_result, const std::string& did_not,
                                     SimTime p, bool add_deadline_hint, AppliedTextFn&& applied_text_fn)
{
    if (lost_result)
    {
        control::TargetResult lost;
        lost.peer = scenario.participants[scenario.variables[writes.front().variable].participant].name;
        lost.status = control::TargetStatus::Unknown;
        lost.reason = "the result is not known any more: this is an error of vehicle_sil_launch";
        return format_grid_target_failure(scenario, dither_by_var, writes, write_at, check.failure, lost, did_not, "",
                                          std::forward<AppliedTextFn>(applied_text_fn));
    }
    if (check.failed_target)
    {
        const std::string hint =
            add_deadline_hint && !control::is_final(check.failed_target->status)
                ? "; at " + ms_text(p) + " ms the result of the ECU's step at " + ms_text(write_at) +
                      " ms should be there"
                : std::string{};
        return format_grid_target_failure(scenario, dither_by_var, writes, write_at, check.failure,
                                          *check.failed_target, did_not, hint,
                                          std::forward<AppliedTextFn>(applied_text_fn));
    }
    return GridFailureDetails{check.message, grid_source_overlay(dither_by_var, writes, check.failure)};
}

template <class ExpectedDueFn, class AppliedTextFn>
WriteVerification verify_write_result(const Scenario& scenario, const std::vector<ScenarioWrite>& writes,
                                      const std::vector<std::optional<std::uint64_t>>& sent_serials,
                                      SimTime write_at, std::uint64_t ticket, ExpectedDueFn&& expected_due_fn,
                                      const std::optional<control::OperationResult>& result, SimTime p,
                                      VerifyPhase phase, bool record_apply_times, AppliedTextFn&& applied_text_fn)
{
    WriteVerification out;
    out.max_applied_at = write_at;

    struct ExpectedPeer
    {
        std::string name;
        SimTime expected_due{};
        std::vector<std::size_t> write_indices{};
    };
    std::vector<ExpectedPeer> expected_peers;
    out.failure.writes.reserve(writes.size());
    for (std::size_t i = 0; i < writes.size(); ++i)
    {
        const ScenarioWrite& w = writes[i];
        const std::string& peer = scenario.participants[scenario.variables[w.variable].participant].name;
        const SimTime due = expected_due_fn(write_at, w.variable);
        TimelineFailedWrite fw;
        fw.variable = w.variable;
        fw.at = write_at;
        fw.value = w.value;
        fw.sent = i < sent_serials.size() ? sent_serials[i] : std::nullopt;
        fw.applied = std::nullopt;
        if (record_apply_times)
        {
            fw.expected_apply_at = due;
        }
        out.failure.writes.push_back(std::move(fw));

        auto it = std::find_if(expected_peers.begin(), expected_peers.end(),
                               [&peer](const ExpectedPeer& ep) { return ep.name == peer; });
        if (it == expected_peers.end())
        {
            expected_peers.push_back(ExpectedPeer{peer, due, {i}});
        }
        else
        {
            it->write_indices.push_back(i);
        }
    }

    if (!result)
    {
        out.ok = false;
        out.independent_failure = true;
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = "the result is not known any more";
        }
        out.message = "the result of the write for " + ms_text(write_at) +
                      " ms is not known any more: this is an error of vehicle_sil_launch";
        return out;
    }

    // Response identity: sequence number and saved request payload must always match the issued
    // write; zero sequence numbers or omitted request metadata never pass.
    if (ticket == 0 || result->seq == 0 || result->seq != ticket)
    {
        out.ok = false;
        out.independent_failure = true;
        const std::string reason =
            result->seq == 0
                ? "response sequence 0 is invalid (expected ticket " + std::to_string(ticket) + ")"
                : "response sequence " + std::to_string(result->seq) + " does not match ticket " + std::to_string(ticket);
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = reason;
        }
        out.message = "the write result for " + ms_text(write_at) + " ms has " + reason;
        return out;
    }
    if (result->request.writes.empty())
    {
        out.ok = false;
        out.independent_failure = true;
        const std::string reason =
            "response request metadata is missing (expected " + std::to_string(writes.size()) + " writes)";
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = reason;
        }
        out.message = "the write result for " + ms_text(write_at) + " ms has " + reason;
        return out;
    }
    if (!result->request.at || *result->request.at != write_at)
    {
        out.ok = false;
        out.independent_failure = true;
        const std::string actual_at =
            result->request.at ? (ms_text(*result->request.at) + " ms") : std::string("missing");
        const std::string reason =
            "response request timestamp " + actual_at + " does not match sent " + ms_text(write_at) + " ms";
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = reason;
        }
        out.message = "the write result for " + ms_text(write_at) + " ms has " + reason;
        return out;
    }
    if (result->request.writes.size() != writes.size())
    {
        out.ok = false;
        out.independent_failure = true;
        const std::string reason = "response request write count " + std::to_string(result->request.writes.size()) +
                                   " does not match sent " + std::to_string(writes.size());
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = reason;
        }
        out.message = "the write result for " + ms_text(write_at) + " ms has " + reason;
        return out;
    }
    for (std::size_t k = 0; k < writes.size(); ++k)
    {
        const ScenarioVariable& v = scenario.variables[writes[k].variable];
        const std::string& exp_peer = scenario.participants[v.participant].name;
        const control::PeerWrite& req_w = result->request.writes[k];
        if (req_w.peer != exp_peer || req_w.name != v.name || !req_w.value.has_value() ||
            *req_w.value != writes[k].value)
        {
            out.ok = false;
            out.independent_failure = true;
            const std::string actual_val = req_w.value ? value_text(*req_w.value, &v) : std::string("<missing>");
            const std::string reason = "response request write #" + std::to_string(k) + " (" + req_w.peer + "." +
                                       req_w.name + " = " + actual_val + ") does not match sent " + v.text +
                                       " = " + value_text(writes[k].value, &v);
            out.failure.writes[k].reason = reason;
            out.failure.write = k;
            out.message = "the write result for " + ms_text(write_at) + " ms has " + reason;
            return out;
        }
    }

    if (result->targets.empty())
    {
        out.ok = false;
        out.independent_failure = true;
        for (TimelineFailedWrite& fw : out.failure.writes)
        {
            fw.reason = "write result has no target entries";
        }
        out.message = "the write for " + ms_text(write_at) + " ms returned no target results";
        return out;
    }

    std::vector<std::size_t> peer_counts(expected_peers.size(), 0);
    std::vector<const control::TargetResult*> unique_target(expected_peers.size(), nullptr);
    std::optional<std::string> first_unexpected_peer;
    std::optional<std::size_t> first_duplicate_peer;
    for (const control::TargetResult& t : result->targets)
    {
        const auto it = std::find_if(expected_peers.begin(), expected_peers.end(),
                                     [&t](const ExpectedPeer& ep) { return ep.name == t.peer; });
        if (it == expected_peers.end())
        {
            if (!first_unexpected_peer)
            {
                first_unexpected_peer = t.peer;
            }
            continue;
        }
        const std::size_t idx = static_cast<std::size_t>(it - expected_peers.begin());
        ++peer_counts[idx];
        if (peer_counts[idx] == 1)
        {
            unique_target[idx] = &t;
        }
        else
        {
            unique_target[idx] = nullptr;
            if (!first_duplicate_peer)
            {
                first_duplicate_peer = idx;
            }
        }
    }

    const auto populate_apply_times = [&]() {
        for (std::size_t ep_idx = 0; ep_idx < expected_peers.size(); ++ep_idx)
        {
            const ExpectedPeer& ep = expected_peers[ep_idx];
            const control::TargetResult* t = unique_target[ep_idx];
            for (const std::size_t wi : ep.write_indices)
            {
                out.failure.writes[wi].expected_apply_at = ep.expected_due;
                if (t != nullptr && t->status == control::TargetStatus::Applied)
                {
                    out.failure.writes[wi].actual_apply_at = t->applied_at;
                }
            }
        }
    };

    // Populate reliable per-peer facts for every expected peer that appeared uniquely.
    for (std::size_t ep_idx = 0; ep_idx < expected_peers.size(); ++ep_idx)
    {
        const ExpectedPeer& ep = expected_peers[ep_idx];
        const control::TargetResult* t = unique_target[ep_idx];
        if (t == nullptr)
        {
            const std::string why = peer_counts[ep_idx] == 0
                                        ? "missing target result for participant '" + ep.name + "'"
                                        : "duplicate target result for participant '" + ep.name + "'";
            for (const std::size_t wi : ep.write_indices)
            {
                out.failure.writes[wi].applied = std::nullopt;
                out.failure.writes[wi].reason = why;
            }
            continue;
        }
        const std::size_t n = ep.write_indices.size();
        switch (t->status)
        {
        case control::TargetStatus::Applied:
        {
            const bool count_ok = t->applied_writes.has_value() && *t->applied_writes == n;
            for (const std::size_t wi : ep.write_indices)
            {
                if (record_apply_times)
                {
                    out.failure.writes[wi].actual_apply_at = t->applied_at;
                }
                if (count_ok)
                {
                    out.failure.writes[wi].applied = true;
                }
                else
                {
                    out.failure.writes[wi].applied = std::nullopt;
                    const std::string rep =
                        t->applied_writes ? std::to_string(*t->applied_writes) : std::string("missing");
                    out.failure.writes[wi].reason =
                        "applied_writes count " + rep + " does not match expected " + std::to_string(n);
                }
            }
            if (count_ok)
            {
                if (!t->applied_at)
                {
                    const std::string why =
                        "missing applied_at timestamp (expected " + ms_text(ep.expected_due) + " ms)";
                    for (const std::size_t wi : ep.write_indices)
                    {
                        out.failure.writes[wi].reason = why;
                    }
                }
                else if (*t->applied_at != ep.expected_due)
                {
                    const std::string why =
                        "applied at " + ms_text(*t->applied_at) + " ms, expected " + ms_text(ep.expected_due) + " ms";
                    for (const std::size_t wi : ep.write_indices)
                    {
                        out.failure.writes[wi].reason = why;
                    }
                }
                else if (t->late)
                {
                    const std::string why = "contradictory late flag on Applied result";
                    for (const std::size_t wi : ep.write_indices)
                    {
                        out.failure.writes[wi].reason = why;
                    }
                }
            }
            break;
        }
        case control::TargetStatus::Late:
        case control::TargetStatus::Invalid:
        case control::TargetStatus::Busy:
            for (const std::size_t wi : ep.write_indices)
            {
                out.failure.writes[wi].applied = false;
            }
            break;
        case control::TargetStatus::Rejected:
        case control::TargetStatus::Cancelled:
            if (t->applied_writes && *t->applied_writes < n)
            {
                for (std::size_t k = 0; k < n; ++k)
                {
                    out.failure.writes[ep.write_indices[k]].applied = k < *t->applied_writes;
                }
            }
            break;
        case control::TargetStatus::Sent:
        case control::TargetStatus::Queued:
        case control::TargetStatus::Disconnected:
        case control::TargetStatus::Unknown:
            break;
        }
        if (t->status != control::TargetStatus::Applied && !ep.write_indices.empty())
        {
            const std::string why = !t->reason.empty() ? t->reason : std::string(target_status_text(t->status));
            if (t->failed_write && *t->failed_write < n)
            {
                out.failure.writes[ep.write_indices[*t->failed_write]].reason = why;
            }
            else if (n == 1)
            {
                out.failure.writes[ep.write_indices.front()].reason = why;
            }
            else
            {
                for (const std::size_t wi : ep.write_indices)
                {
                    if (out.failure.writes[wi].applied != std::optional<bool>(true))
                    {
                        out.failure.writes[wi].reason = why;
                    }
                }
            }
        }
    }

    const bool allow_pending = (phase == VerifyPhase::Receipt || phase == VerifyPhase::EarlySettle);

    const auto fail_target_status = [&](const ExpectedPeer& ep, const control::TargetResult& target) {
        const std::size_t n = ep.write_indices.size();
        out.ok = false;
        out.independent_failure = detail::is_independent_target_status(target.status);
        out.failed_target = target;
        out.failure.write = target.failed_write && *target.failed_write < n
                                ? std::optional<std::size_t>(ep.write_indices[*target.failed_write])
                                : (n == 1 ? std::optional<std::size_t>(ep.write_indices.front()) : std::nullopt);
        const std::string which = applied_text_fn(out.failure, target.peer);
        if (phase == VerifyPhase::Receipt)
        {
            out.message = "the write for " + ms_text(write_at) + " ms was not taken by participant '" + target.peer +
                          "': " + target_status_text(target.status) +
                          (target.reason.empty() ? "" : " (" + target.reason + ")") + which;
        }
        else
        {
            out.message = "the write for " + ms_text(write_at) + " ms was not applied by participant '" + target.peer +
                          "': " + target_status_text(target.status) +
                          (target.reason.empty() ? "" : " (" + target.reason + ")") +
                          (control::is_final(target.status)
                               ? ""
                               : "; at " + ms_text(p) + " ms the result of the ECU's step at or after " +
                                     ms_text(write_at) + " ms should be there (does the ECU step as --describe says?)") +
                          which;
        }
        return out;
    };

    // Single target scan: fail immediately on independent refusals (Rejected/Invalid/Late/Busy)
    // or strict Applied anomalies, while recording the first non-independent final failure
    // (Cancelled/Unknown) and first pending status (Sent/Queued/Disconnected) so independent
    // failures and structural anomalies always take priority regardless of target order.
    std::optional<std::pair<const ExpectedPeer*, const control::TargetResult*>> first_non_independent_final;
    std::optional<std::pair<const ExpectedPeer*, const control::TargetResult*>> first_pending;
    for (const control::TargetResult& target : result->targets)
    {
        const auto ep_it = std::find_if(expected_peers.begin(), expected_peers.end(),
                                        [&target](const ExpectedPeer& ep) { return ep.name == target.peer; });
        if (ep_it == expected_peers.end())
        {
            continue;
        }
        const std::size_t ep_idx = static_cast<std::size_t>(ep_it - expected_peers.begin());
        if (unique_target[ep_idx] == nullptr)
        {
            continue;
        }
        const ExpectedPeer& ep = *ep_it;
        const std::size_t n = ep.write_indices.size();

        if (target.status != control::TargetStatus::Applied)
        {
            if (control::is_final(target.status))
            {
                if (detail::is_independent_target_status(target.status))
                {
                    return fail_target_status(ep, target);
                }
                if (!first_non_independent_final)
                {
                    first_non_independent_final = {&ep, &target};
                }
            }
            else if (!first_pending)
            {
                first_pending = {&ep, &target};
            }
            continue;
        }

        // Strict verification of Applied target (in all phases).
        if (!target.applied_writes || *target.applied_writes != n)
        {
            out.ok = false;
            out.independent_failure = true;
            if (!ep.write_indices.empty())
            {
                out.failure.write = ep.write_indices.front();
            }
            const std::string rep =
                target.applied_writes ? std::to_string(*target.applied_writes) : std::string("missing");
            out.message = "the write for " + ms_text(write_at) + " ms reported Applied by participant '" +
                          target.peer + "' with applied_writes = " + rep + " (expected " + std::to_string(n) + ")";
            return out;
        }
        if (!target.applied_at)
        {
            out.ok = false;
            out.independent_failure = true;
            populate_apply_times();
            if (!ep.write_indices.empty())
            {
                out.failure.write = ep.write_indices.front();
            }
            out.message = "the write for " + ms_text(write_at) + " ms was applied by participant '" + target.peer +
                          "' without an applied_at timestamp (expected " + ms_text(ep.expected_due) + " ms)";
            return out;
        }
        if (*target.applied_at != ep.expected_due)
        {
            out.ok = false;
            out.independent_failure = true;
            populate_apply_times();
            if (!ep.write_indices.empty())
            {
                out.failure.write = ep.write_indices.front();
            }
            out.message = "the write for " + ms_text(write_at) + " ms was applied by participant '" + target.peer +
                          "' at " + ms_text(*target.applied_at) + " ms, expected " + ms_text(ep.expected_due) + " ms";
            return out;
        }
        if (target.late)
        {
            out.ok = false;
            out.independent_failure = true;
            if (!ep.write_indices.empty())
            {
                out.failure.write = ep.write_indices.front();
            }
            out.message = "the write for " + ms_text(write_at) + " ms was reported both Applied and late by participant '" +
                          target.peer + "'";
            return out;
        }
        out.max_applied_at = std::max(out.max_applied_at, *target.applied_at);
    }

    // Structural anomalies: always independent and evaluated before non-independent target statuses.
    if (first_duplicate_peer)
    {
        out.ok = false;
        out.independent_failure = true;
        const ExpectedPeer& ep = expected_peers[*first_duplicate_peer];
        if (!ep.write_indices.empty())
        {
            out.failure.write = ep.write_indices.front();
        }
        out.message = "the write for " + ms_text(write_at) + " ms returned duplicate target results for participant '" +
                      ep.name + "'";
        return out;
    }
    if (first_unexpected_peer)
    {
        out.ok = false;
        out.independent_failure = true;
        out.message = "the write for " + ms_text(write_at) + " ms returned unexpected target participant '" +
                      *first_unexpected_peer + "'";
        return out;
    }
    for (std::size_t ep_idx = 0; ep_idx < expected_peers.size(); ++ep_idx)
    {
        if (peer_counts[ep_idx] == 0)
        {
            out.ok = false;
            out.independent_failure = true;
            const ExpectedPeer& ep = expected_peers[ep_idx];
            if (!ep.write_indices.empty())
            {
                out.failure.write = ep.write_indices.front();
            }
            out.message = "the write for " + ms_text(write_at) + " ms is missing target result for participant '" +
                          ep.name + "'";
            return out;
        }
    }

    if (first_non_independent_final)
    {
        return fail_target_status(*first_non_independent_final->first, *first_non_independent_final->second);
    }
    if (!allow_pending && first_pending)
    {
        return fail_target_status(*first_pending->first, *first_pending->second);
    }

    return out;
}

} // namespace

SimTime ScenarioEngine::judge_time(const std::vector<ScenarioWrite>& writes, SimTime at) const
{
    SimTime latest = next_tick_after(at);
    for (const ScenarioWrite& w : writes)
    {
        const SimDuration step = scenario_.participants[scenario_.variables[w.variable].participant].step;
        if (step > SimDuration::zero())
        {
            // The ECU's first step at or after `at` applies it; its result is there at the
            // controller's first step after that one (overflow-safe).
            const SimTime applied = variable_applied_step(at, w.variable);
            latest = std::max(latest, next_tick_after(applied));
        }
    }
    return latest;
}

bool ScenarioEngine::submit_one(Write write, std::size_t unchecked)
{
    const auto at_or_after_stop = [&](std::size_t variable) {
        return !applies_before_stop(write.at, variable);
    };
    if (write.motion && at_or_after_stop(motions_[*write.motion].motion.variable))
    {
        return true;
    }
    // Its step begins when the engine looks at what became of it (taken_at_once()), in the order
    // sent: a write after one that was refused at once leaves its step NotRun.
    bool omitted_overlay = false;
    bool usable_overlay = false;
    // Exact int64_t direct-set base per candidate write (empty for motion-derived writes),
    // preserved before overlay application so range checks and diagnostics never round via double.
    std::vector<std::optional<std::int64_t>> exact_set_bases;
    const auto line_set_int_base = [](const detail::Line& line) -> std::optional<std::int64_t> {
        if (!line.motion() && line.base())
        {
            if (const auto* iv = std::get_if<std::int64_t>(&*line.base()))
            {
                return *iv;
            }
        }
        return std::nullopt;
    };
    if (write.grid)
    {
        // Its values were worked out when it was made (submit()).
        exact_set_bases.reserve(write.writes.size());
        for (const ScenarioWrite& w : write.writes)
        {
            exact_set_bases.push_back(line_set_int_base(lines_->lines[w.variable]));
        }
    }
    else if (write.dither)
    {
        // The step's inputs that have something to swing around: the line as it stands now, with
        // the dither the step put (none: the line's value alone). An input the scenario has put
        // nothing on yet is not written: its dither waits for the first set, ramp or wave.
        const std::vector<ScenarioOverlay>& overlays = scenario_.steps[write.step].overlays;
        const auto check_overlay = [&](const ScenarioOverlay& overlay) {
            if (at_or_after_stop(overlay.variable))
            {
                omitted_overlay = true;
                return;
            }
            usable_overlay = true;
            const detail::Line& line = lines_->lines[overlay.variable];
            if (const auto value = line.written_value(write.at))
            {
                write.writes.push_back(ScenarioWrite{overlay.variable, *value});
                write.bases.push_back(*line.number(write.at));
                exact_set_bases.push_back(line_set_int_base(line));
            }
        };
        for_each_overlay(overlays, write.parts, [&](std::size_t, const ScenarioOverlay& overlay) {
            check_overlay(overlay);
        });
        if (write.writes.empty())
        {
            if (!usable_overlay)
            {
                return true;
            }
            if (omitted_overlay)
            {
                ++open_writes_[write.step];
            }
            // Nothing to send. Decided like a write all the same, at the controller's first step
            // after its time (judge()): not now, when its time may still be ahead.
            write.judge = next_tick_after(write.at);
            sent_.push_back(std::move(write));
            return true;
        }
    }
    else if (write.motion)
    {
        // The motion's value at this time. It was put on its line before the writes of its
        // first time went out (place()); without a valid base it fails here, at its first write.
        const Motion& motion = motions_[*write.motion];
        const ScenarioVariable& v = scenario_.variables[motion.motion.variable];
        const std::optional<detail::LineMotion>& placed = lines_->placed[*write.motion];
        if (!placed || !placed->has_value())
        {
            const std::string kind = step_kind_name(scenario_.steps[write.step].kind);
            if (placed && placed->exact_base)
            {
                const std::string base_str = std::to_string(*placed->exact_base);
                const std::string reason =
                    "base " + base_str + " is outside the supported integer waveform range (-2147483648 to 2147483647)";
                if (!taken_at_once(unchecked))
                {
                    return false;
                }
                independent_failure_established_ = true;
                return fail_step_write(
                    sent_.size(), write.step, write.at, motion.motion.variable, reason,
                    "the " + kind + " of " + v.text + " at " + ms_text(write.at) + " ms cannot start from base " +
                        base_str +
                        ": outside the supported integer waveform range (-2147483648 to 2147483647); command not sent "
                        "(use set for larger 64-bit integers, or " +
                        motion.motion.hint + ")",
                    control::Value{*placed->exact_base});
            }
            if (placed && (placed->source == detail::BaseSource::Line || placed->source == detail::BaseSource::Sample))
            {
                const std::string from_where = placed->source == detail::BaseSource::Sample ? "ECU sample" : "line";
                const std::string expected_type = v.type == control::ValueType::Enum ? "enum" : "integer";
                const std::string reason = "inherited base from " + from_where + " has the wrong type for " + expected_type;
                if (!taken_at_once(unchecked))
                {
                    return false;
                }
                independent_failure_established_ = true;
                return fail_step_write(
                    sent_.size(), write.step, write.at, motion.motion.variable, reason,
                    "the " + kind + " of " + v.text + " at " + ms_text(write.at) + " ms cannot start: " + reason +
                        "; command not sent (" + motion.motion.hint + ")");
            }
            const Variable& var = variables_[motion.motion.variable];
            const std::string& peer = scenario_.participants[v.participant].name;
            if (!taken_at_once(unchecked))
            {
                return false;
            }
            if (!var.disconnected_at)
            {
                independent_failure_established_ = true;
            }
            return fail_step_write(
                sent_.size(), write.step, write.at, motion.motion.variable,
                var.disconnected_at
                    ? "participant '" + peer + "' disconnected at " + ms_text(*var.disconnected_at) + " ms"
                    : std::string("no value to start from"),
                var.disconnected_at
                    ? "the " + kind + " of " + v.text + " has no value to start from: participant '" + peer +
                          "' disconnected at " + ms_text(*var.disconnected_at) + " ms; " + motion.motion.hint
                    : "the " + kind + " of " + v.text + " has no value to start from: no sample of its ECU has arrived before " +
                          ms_text(write.at) + " ms and the scenario has not written it; " + motion.motion.hint);
        }
        const double number = detail::motion_number(*placed, write.at);
        const detail::Line& line = lines_->lines[motion.motion.variable];
        const control::Value written =
            line.overlay() ? line.written(number, write.at) : detail::motion_value(*placed, write.at);
        write.writes.push_back(ScenarioWrite{motion.motion.variable, written});
        write.bases.push_back(number);
        exact_set_bases.push_back(std::nullopt);
    }
    else
    {
        // A set: its value, with what is on top of the line at this time (written()).
        exact_set_bases.reserve(write.writes.size());
        for (ScenarioWrite& w : write.writes)
        {
            const auto* iv = std::get_if<std::int64_t>(&w.value);
            exact_set_bases.push_back(iv != nullptr ? std::optional<std::int64_t>{*iv} : std::nullopt);
            write.bases.push_back(detail::number_of(w.value));
            w.value = lines_->lines[w.variable].written(w.value, write.at);
        }
    }
    // A command can address ECUs with different periods. Keep the targets that can apply it
    // before the stop, preserving their order and the positions of writes within each ECU.
    if (stop_at_)
    {
        std::vector<ScenarioWrite> before_stop;
        std::vector<double> before_stop_bases;
        std::vector<std::optional<std::int64_t>> before_stop_exact_bases;
        for (std::size_t i = 0; i < write.writes.size(); ++i)
        {
            if (!at_or_after_stop(write.writes[i].variable))
            {
                before_stop.push_back(std::move(write.writes[i]));
                before_stop_bases.push_back(write.bases[i]);
                before_stop_exact_bases.push_back(exact_set_bases[i]);
            }
        }
        if (before_stop.empty())
        {
            return true;
        }
        if ((before_stop.size() != write.writes.size() || omitted_overlay) && !write.grid)
        {
            // The submitted targets still need their results checked, but their success cannot
            // complete a step whose other targets will not run before the boundary.
            ++open_writes_[write.step];
        }
        write.writes = std::move(before_stop);
        write.bases = std::move(before_stop_bases);
        exact_set_bases = std::move(before_stop_exact_bases);
    }
    // Single pre-send validation gate: check every candidate item in this command after stop_at_
    // filtering and before recording or sending any item.
    for (std::size_t i = 0; i < write.writes.size(); ++i)
    {
        const ScenarioWrite& w = write.writes[i];
        const ScenarioVariable& v = scenario_.variables[w.variable];
        if (v.type != control::ValueType::Integer && v.type != control::ValueType::Enum)
        {
            continue;
        }
        const detail::Line& line = lines_->lines[w.variable];
        const auto* iv = std::get_if<std::int64_t>(&w.value);
        const bool is_integer = (v.type == control::ValueType::Integer);
        const bool is_enum = (v.type == control::ValueType::Enum);
        const bool has_overlay = static_cast<bool>(line.overlay());
        // Pure int64 set re-sent by `dither: none` when `!line.motion()` is NOT restricted to int32_t.
        const bool is_waveform_write =
            is_integer && (write.motion.has_value() || has_overlay || (write.dither && line.motion().has_value()));
        const bool is_set_with_overlay =
            is_integer && has_overlay && !write.motion.has_value() && (!(write.grid || write.dither) || !line.motion().has_value());

        WriteViolation violation = WriteViolation::None;
        if (is_set_with_overlay)
        {
            const bool bad_set_base = exact_set_bases[i] ? !detail::in_waveform_int_range(*exact_set_bases[i])
                                                         : !detail::in_waveform_int_range(write.bases[i]);
            if (bad_set_base)
            {
                violation = WriteViolation::WaveformBaseRange;
            }
        }
        if (violation == WriteViolation::None && is_waveform_write && (!iv || !detail::in_waveform_int_range(*iv)))
        {
            violation = WriteViolation::WaveformValueRange;
        }
        if (violation == WriteViolation::None && !iv)
        {
            violation = WriteViolation::NonIntegerValue;
        }
        if (violation == WriteViolation::None && is_enum &&
            std::none_of(v.items.begin(), v.items.end(), [iv](const control::EnumItem& e) { return e.value == *iv; }))
        {
            violation = WriteViolation::UnknownEnumItem;
        }
        if (violation == WriteViolation::None && !control::integer_in_range(*iv, v.min, v.max))
        {
            violation = WriteViolation::DeclaredRange;
        }
        if (violation == WriteViolation::None)
        {
            continue;
        }

        const ScenarioOverlay* dither_source = (write.grid || has_overlay) ? lines_->dither[w.variable] : nullptr;
        const std::string dither_loc = overlay_location_text(dither_source);
        const std::string not_sent =
            write.writes.size() > 1
                ? "; command not sent (none of the " + std::to_string(write.writes.size()) +
                      " writes in this command was sent)"
                : "; command not sent";
        std::string reason;
        std::string message;
        std::optional<control::Value> failed_value;
        switch (violation)
        {
        case WriteViolation::WaveformBaseRange:
        {
            const std::string base_str =
                exact_set_bases[i] ? std::to_string(*exact_set_bases[i]) : value_text(control::Value{write.bases[i]});
            if (exact_set_bases[i])
            {
                failed_value = control::Value{*exact_set_bases[i]};
            }
            reason = "dither base " + base_str +
                     " is outside the supported integer waveform range (-2147483648 to 2147483647)";
            message = "the dither of " + v.text + dither_loc + " at " + ms_text(write.at) +
                      " ms cannot be applied to base " + base_str +
                      ": outside the supported integer waveform range (-2147483648 to 2147483647)" + not_sent +
                      " (take the dither off before writing larger 64-bit integers)";
            break;
        }
        case WriteViolation::WaveformValueRange:
        {
            const std::string val_str = iv != nullptr ? std::to_string(*iv) : value_text(w.value);
            if (iv != nullptr)
            {
                failed_value = control::Value{*iv};
            }
            const std::string subject = has_overlay ? "combined value " + val_str : "waveform value " + val_str;
            reason = subject + " is outside the supported integer waveform range (-2147483648 to 2147483647)";
            message = (has_overlay ? "the dither of " : "") + v.text + dither_loc + " at " + ms_text(write.at) +
                      " ms: " + subject +
                      " is outside the supported integer waveform range (-2147483648 to 2147483647)" + not_sent;
            break;
        }
        case WriteViolation::NonIntegerValue:
        {
            reason = "value " + value_text(w.value) + " cannot be represented as a 64-bit integer";
            message = v.text + dither_loc + " at " + ms_text(write.at) + " ms: " + reason + not_sent;
            break;
        }
        case WriteViolation::UnknownEnumItem:
        {
            failed_value = control::Value{*iv};
            reason = "value " + std::to_string(*iv) + " is not a declared enum item";
            message = v.text + " at " + ms_text(write.at) + " ms: " + reason + not_sent;
            break;
        }
        case WriteViolation::DeclaredRange:
        {
            failed_value = control::Value{*iv};
            const std::string range = range_text(v);
            const bool above = v.max && !control::integer_in_range(*iv, std::nullopt, v.max);
            const bool below = v.min && !control::integer_in_range(*iv, v.min, std::nullopt);
            const std::string dir = above ? "above" : below ? "below" : "outside";
            const std::string val_kind = has_overlay ? "combined value " : (write.motion ? "waveform value " : "value ");
            reason = val_kind + value_text(w.value, &v) + " is " + dir + " its range " + range;
            message = (has_overlay ? "the dither of " : "") + v.text + dither_loc + " at " + ms_text(write.at) +
                      " ms: " + reason + not_sent;
            break;
        }
        case WriteViolation::None:
            break;
        }
        if (!write.grid)
        {
            if (!taken_at_once(unchecked))
            {
                return false;
            }
            independent_failure_established_ = true;
            return fail_step_write(sent_.size(), write.step, write.at, w.variable, std::move(reason),
                                   std::move(message), std::move(failed_value));
        }
        if (taken_at_once(unchecked))
        {
            independent_failure_established_ = true;
            TimelineFailure failure;
            failure.writes.push_back(TimelineFailedWrite{w.variable, write.at, std::move(failed_value), std::nullopt,
                                                         false, std::move(reason)});
            failure.write = 0;
            fail_grid_write(write.at, std::move(message), std::move(failure), lines_->dither[w.variable]);
        }
        return false;
    }
    std::vector<control::PeerWrite> out;
    for (std::size_t i = 0; i < write.writes.size(); ++i)
    {
        const ScenarioWrite& w = write.writes[i];
        const ScenarioVariable& v = scenario_.variables[w.variable];
        out.push_back(control::PeerWrite{scenario_.participants[v.participant].name, v.name, w.value});
    }
    // A port interrupted before dispatch has no ticket and must leave no timeline point.
    write.ticket = port_.write(std::move(out), write.at);
    for (std::size_t i = 0; i < write.writes.size(); ++i)
    {
        const ScenarioWrite& w = write.writes[i];
        write.sent.push_back(record_ != nullptr
                                 ? record_->written(write.grid ? TimelineRecord::kNoStep : write.step, w.variable, write.at, w.value,
                                                    write.motion.has_value() || write.grid, write.bases[i],
                                                    scenario_.has_peer_actions
                                                        ? std::optional<SimTime>(variable_applied_step(write.at, w.variable))
                                                        : std::nullopt)
                                 : std::nullopt);
    }
    if (!write.grid && write.step < run_.steps.size())
    {
        run_.steps[write.step].issued = true;
    }
    write.judge = judge_time(write.writes, write.at);
    // Refused by the hub (no link, an unknown variable, no room) or immediately lost ticket:
    // known now, without waiting. Nothing more goes out; the writes before it come first (taken_at_once()).
    const auto result = port_.result(write.ticket);
    const bool is_parallel = !write.grid && write.step < run_.steps.size() && run_.steps[write.step].parallel.active();
    const WriteVerification check = verify_write_result(
        scenario_, write.writes, write.sent, write.at, write.ticket,
        [this](SimTime at, std::size_t var) { return variable_applied_step(at, var); }, result, now_,
        VerifyPhase::Receipt, /*record_apply_times=*/is_parallel,
        [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
    const bool refused = !check.ok;
    const bool is_grid = write.grid;
    sent_.push_back(std::move(write));
    if (!is_grid && lines_->pending_due_cursor < lines_->pending_due_steps.size())
    {
        ++lines_->pending_due_cursor;
    }
    return !refused || taken_at_once(unchecked);
}

bool ScenarioEngine::taken_at_once(std::size_t from)
{
    const auto flush_deferred_skipped = [&](std::optional<std::size_t> before_step) {
        if (phase_ != Phase::Running || lines_->deferred_skipped_steps.empty())
        {
            return;
        }
        std::vector<std::size_t> remaining;
        for (const std::size_t idx : lines_->deferred_skipped_steps)
        {
            if (before_step && idx >= *before_step)
            {
                remaining.push_back(idx);
                continue;
            }
            const auto gi = scenario_.parallel_group_index(idx);
            const std::size_t limit = gi ? scenario_.parallel_groups[*gi].first_step : idx;
            const bool pending_earlier =
                std::any_of(to_send_.begin(), to_send_.end(),
                            [limit](const Write& w) { return w.step < limit; }) ||
                std::any_of(lines_->active_motions.begin(), lines_->active_motions.end(),
                            [this, limit](std::size_t mi) { return motions_[mi].step < limit; }) ||
                std::any_of(lines_->pending_due_steps.begin() +
                                static_cast<std::ptrdiff_t>(lines_->pending_due_cursor),
                            lines_->pending_due_steps.end(),
                            [limit](std::size_t s) { return s < limit; });
            if (pending_earlier)
            {
                remaining.push_back(idx);
                continue;
            }
            if (on_step_)
            {
                on_step_(run_.steps[idx]);
            }
        }
        lines_->deferred_skipped_steps = std::move(remaining);
    };
    if (from >= sent_.size())
    {
        flush_deferred_skipped(std::nullopt);
        return true;
    }
    port_.settle();
    for (std::size_t i = from; i < sent_.size(); ++i)
    {
        const Write& write = sent_[i];
        const std::size_t step_idx = write.step;
        const SimTime write_at = write.at;
        if (!write.grid)
        {
            flush_deferred_skipped(step_idx);
            started(step_idx);
        }
        if (write.writes.empty())
        {
            continue; // a dither step with nothing to write: nothing went out
        }
        // Refused at once (the agent's check, no room, no link): no need to wait for the step.
        const auto result = port_.result(write.ticket);
        const bool is_parallel = !write.grid && step_idx < run_.steps.size() && run_.steps[step_idx].parallel.active();
        WriteVerification check = verify_write_result(
            scenario_, write.writes, write.sent, write_at, write.ticket,
            [this](SimTime at, std::size_t var) { return variable_applied_step(at, var); }, result, now_,
            VerifyPhase::Receipt, /*record_apply_times=*/is_parallel,
            [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
        if (!check.ok)
        {
            if (check.independent_failure)
            {
                independent_failure_established_ = true;
            }
            if (write.grid)
            {
                GridFailureDetails details = format_grid_check(
                    scenario_, lines_->dither, write.writes, write_at, check, !result.has_value(), "did not take", now_,
                    /*add_deadline_hint=*/false,
                    [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
                fail_grid_write(write_at, std::move(details.message), std::move(check.failure), details.source_dither);
            }
            else
            {
                fail(step_idx, write_at, "scenario-write", std::move(check.message), std::move(check.failure));
            }
            return false;
        }
    }
    flush_deferred_skipped(std::nullopt);
    return true;
}

ScenarioEngine::ConditionEvalOutcome ScenarioEngine::evaluate_step_condition(std::size_t step_index,
                                                                               SimTime at) const
{
    const ScenarioStep& step = scenario_.steps[step_index];
    const bool every_step = (scenario_.samples == ScenarioSamples::EveryStep);
    const auto make_fail = [&](std::string code, std::string message, std::vector<StepConditionSample> samples) {
        const SimTime eval_at = before_p_valid_ ? before_p_boundary_ : SimTime{};
        ConditionEvalOutcome out;
        out.kind = ConditionEvalOutcome::Kind::FailClosed;
        out.fail_code = std::move(code);
        out.fail_message = message;
        out.result =
            std::make_shared<StepConditionResult>(StepConditionResult{false, eval_at, std::move(message), std::move(samples)});
        return out;
    };

    if (!before_p_valid_ || before_p_boundary_ <= SimTime{})
    {
        return make_fail("scenario-failed",
                         "if condition at " + ms_text(at) +
                             " ms cannot be evaluated: no sample exists strictly before " +
                             ms_text(before_p_valid_ ? before_p_boundary_ : SimTime{}) + " ms",
                         {});
    }

    const SimTime boundary = before_p_boundary_;
    std::vector<std::size_t> ordered_vars;
    std::vector<bool> needs_value(scenario_.variables.size(), false);
    std::vector<bool> needs_avail(scenario_.variables.size(), false);
    const auto add_var = [&](std::size_t v, bool val, bool avail) {
        if (std::find(ordered_vars.begin(), ordered_vars.end(), v) == ordered_vars.end())
        {
            ordered_vars.push_back(v);
        }
        if (val)
        {
            needs_value[v] = true;
        }
        if (avail)
        {
            needs_avail[v] = true;
        }
    };
    for (const ScenarioCondition& cond : step.if_conditions)
    {
        add_var(cond.variable, !cond.all.empty(), cond.availability.has_value());
        for (const ScenarioComparison& comp : cond.all)
        {
            if (comp.rhs_variable)
            {
                add_var(*comp.rhs_variable, true, false);
            }
        }
    }

    std::vector<StepConditionSample> samples;
    samples.reserve(ordered_vars.size());
    for (const std::size_t v : ordered_vars)
    {
        const ScenarioVariable& var = scenario_.variables[v];
        const BeforePVariable& bv = before_p_vars_[v];
        const BeforePParticipant& bp = before_p_peers_[var.participant];
        samples.push_back(StepConditionSample{var.text, bv.value, bv.value_time, bp.generation, bv.availability,
                                              bv.availability_time});
    }

    // Fail-closed evidence validation strictly before P (checked across ALL clauses before any evaluation
    // so missing/stale evidence is never masked by an earlier clause evaluating false).
    for (const std::size_t v : ordered_vars)
    {
        const ScenarioVariable& var = scenario_.variables[v];
        const std::size_t p = var.participant;
        const std::string& peerName = scenario_.participants[p].name;
        const BeforePVariable& bv = before_p_vars_[v];
        const BeforePParticipant& bp = before_p_peers_[p];
        if (bv.peer_disconnected_at_bind)
        {
            return make_fail(scenario_.has_peer_actions ? "scenario-peer" : "scenario-failed",
                             "if condition cannot read " + var.text + " before " + ms_text(boundary) + " ms: ECU '" +
                                 peerName + "' is stopped or disconnected (generation " +
                                 std::to_string(bp.generation) + ")",
                             std::move(samples));
        }
        if (!bv.problem.empty())
        {
            return make_fail("scenario-failed",
                             "if condition cannot read " + var.text + " before " + ms_text(boundary) + " ms: " +
                                 bv.problem,
                             std::move(samples));
        }
        if (bv.derived_invalid_at.has_value())
        {
            return make_fail("scenario-failed",
                             "if condition cannot read " + var.text + " before " + ms_text(boundary) +
                                 " ms: derived variable invalid at " + ms_text(*bv.derived_invalid_at) + " ms",
                             std::move(samples));
        }
        if (bp.disconnected_at.has_value() || bv.disconnected_at.has_value())
        {
            return make_fail("scenario-failed",
                             "if condition cannot read " + var.text + " before " + ms_text(boundary) +
                                 " ms: participant '" + peerName + "' disconnected (generation " +
                                 std::to_string(bp.generation) + ")",
                             std::move(samples));
        }
        if (needs_value[v])
        {
            if (every_step)
            {
                if (!bp.observed_first_step.has_value())
                {
                    return make_fail("scenario-first-step-unobserved",
                                     "if condition cannot verify every_step coverage for participant '" + peerName +
                                         "' before " + ms_text(boundary) + " ms: first step time has not been observed",
                                     std::move(samples));
                }
                const std::int64_t period_ns = scenario_.participants[p].step.count();
                const auto expected_ns =
                    detail::step_at_or_before_ns(to_ns(boundary) - 1, to_ns(*bp.observed_first_step), period_ns);
                if (!expected_ns)
                {
                    return make_fail("scenario-failed",
                                     "if condition cannot evaluate " + var.text + " before " + ms_text(boundary) +
                                         " ms: no ECU step scheduled strictly before " + ms_text(boundary) +
                                         " ms (generation " + std::to_string(bp.generation) + ", first step " +
                                         ms_text(*bp.observed_first_step) + " ms)",
                                     std::move(samples));
                }
                if (bp.seq_gap)
                {
                    return make_fail("scenario-missing-sample",
                                     "if condition missing every_step sample(s) for participant '" + peerName +
                                         "' before " + ms_text(boundary) + " ms: sequence jumped from " +
                                         std::to_string(bp.seq_gap_from) + " to " + std::to_string(bp.seq_gap_to),
                                     std::move(samples));
                }
                if (!bp.last_grid_sample_time.has_value() || to_ns(*bp.last_grid_sample_time) < *expected_ns)
                {
                    return make_fail("scenario-missing-sample",
                                     "if condition missing every_step sample for participant '" + peerName + "' at " +
                                         ms_text(SimTime{SimDuration{*expected_ns}}) +
                                         " ms (required strictly before " + ms_text(boundary) + " ms, generation " +
                                         std::to_string(bp.generation) + ")",
                                     std::move(samples));
                }
            }
            if (!bv.value.has_value() || !bv.value_time.has_value())
            {
                return make_fail("scenario-failed",
                                 "if condition has no observed sample for " + var.text + " strictly before " +
                                     ms_text(boundary) + " ms (generation " + std::to_string(bp.generation) + ")",
                                 std::move(samples));
            }
            if (const auto* d = std::get_if<double>(&*bv.value); d != nullptr && !std::isfinite(*d))
            {
                return make_fail("scenario-failed",
                                 "if condition observed non-finite value for " + var.text + " strictly before " +
                                     ms_text(boundary) + " ms (generation " + std::to_string(bp.generation) + ")",
                                 std::move(samples));
            }
        }
        if (needs_avail[v])
        {
            if (!bv.availability_supported)
            {
                return make_fail("scenario-failed",
                                 "if condition cannot check availability of " + var.text +
                                     ": variable does not report availability",
                                 std::move(samples));
            }
            if (!bv.availability.has_value() || !bv.availability_time.has_value())
            {
                return make_fail("scenario-failed",
                                 "if condition has no availability sample for " + var.text + " strictly before " +
                                     ms_text(boundary) + " ms (generation " + std::to_string(bp.generation) + ")",
                                 std::move(samples));
            }
        }
    }

    // Compound availability recency guard across ALL clauses (fail-closed regardless of YAML key order).
    for (const ScenarioCondition& cond : step.if_conditions)
    {
        if (cond.availability.has_value() && !cond.all.empty())
        {
            const ScenarioVariable& lhsVar = scenario_.variables[cond.variable];
            const BeforePVariable& lhs = before_p_vars_[cond.variable];
            if (*lhs.availability == *cond.availability &&
                (!lhs.value_time.has_value() || !lhs.availability_since_time.has_value() ||
                 *lhs.value_time < *lhs.availability_since_time))
            {
                return make_fail("scenario-failed",
                                 "if condition has no value sample for " + lhsVar.text + " since availability became " +
                                     availability_name(*cond.availability) + " before " + ms_text(boundary) + " ms",
                                 std::move(samples));
            }
        }
    }

    // Evaluate all conditions (AND semantics) against strict-< P snapshot.
    bool matched = true;
    std::string mismatchReason;
    for (const ScenarioCondition& cond : step.if_conditions)
    {
        const ScenarioVariable& lhsVar = scenario_.variables[cond.variable];
        const BeforePVariable& lhs = before_p_vars_[cond.variable];
        if (cond.availability.has_value() && *lhs.availability != *cond.availability)
        {
            matched = false;
            mismatchReason = lhsVar.text + " availability was " + availability_name(*lhs.availability) + " at " +
                             ms_text(*lhs.availability_time) + " ms (expected " +
                             availability_name(*cond.availability) + ")";
            break;
        }
        for (const ScenarioComparison& comp : cond.all)
        {
            const control::Value& rhsVal = comp.rhs_variable ? *before_p_vars_[*comp.rhs_variable].value : comp.value;
            if (!holds(comp.op, *lhs.value, rhsVal, comp.tolerance))
            {
                matched = false;
                mismatchReason = lhsVar.text + " was " + value_text(*lhs.value, &lhsVar) + " at " +
                                 ms_text(*lhs.value_time) + " ms (expected " + cond.text + ")";
                break;
            }
        }
        if (!matched)
        {
            break;
        }
    }

    ConditionEvalOutcome out;
    if (matched)
    {
        out.kind = ConditionEvalOutcome::Kind::Matched;
        out.result =
            std::make_shared<StepConditionResult>(StepConditionResult{true, boundary, "condition met", std::move(samples)});
    }
    else
    {
        out.kind = ConditionEvalOutcome::Kind::NotMatched;
        out.result = std::make_shared<StepConditionResult>(
            StepConditionResult{false, boundary, "condition not met: " + mismatchReason, std::move(samples)});
    }
    return out;
}

void ScenarioEngine::submit(SimTime from_exclusive, SimTime to_inclusive, bool at_start)
{
    const auto in_range = [&](SimTime t) { return t > from_exclusive && t <= to_inclusive && (!stop_at_ || t < *stop_at_); };
    std::vector<PendingCondition> ready_conds;
    if (scenario_.has_conditional_steps && !pending_conditions_.empty())
    {
        const auto cond_in_window = [&](SimTime t) {
            if (stop_at_ && t >= *stop_at_)
            {
                return false;
            }
            return at_start ? t == SimTime{} : (t > from_exclusive && t <= to_inclusive);
        };
        for (auto it = pending_conditions_.begin(); it != pending_conditions_.end();)
        {
            if (cond_in_window(it->at))
            {
                ready_conds.push_back(*it);
                it = pending_conditions_.erase(it);
            }
            else
            {
                ++it;
            }
        }
        std::stable_sort(ready_conds.begin(), ready_conds.end(), [](const PendingCondition& a, const PendingCondition& b) {
            return a.at != b.at ? a.at < b.at : a.step < b.step;
        });
    }
    // Cannot happen: a write's time is always after the step of the controller that issues it,
    // and tick() is called at every step.
    const auto missed = [&](std::size_t step, SimTime at) {
        independent_failure_established_ = true;
        fail(step, at, "scenario-write",
             "the write for " + ms_text(at) + " ms was not sent in time (the launcher stood at " + ms_text(now_) +
                 " ms already): this is an error of vehicle_sil_launch");
    };
    std::vector<Write> due;
    for (auto it = to_send_.begin(); it != to_send_.end();)
    {
        if (it->due_at <= from_exclusive && !at_start)
        {
            missed(it->step, it->at);
            return;
        }
        if (in_range(it->due_at))
        {
            due.push_back(std::move(*it));
            it = to_send_.erase(it);
        }
        else
        {
            ++it;
        }
    }
    std::size_t keep = 0;
    for (std::size_t pos = 0; pos < lines_->active_motions.size(); ++pos)
    {
        const std::size_t i = lines_->active_motions[pos];
        Motion& motion = motions_[i];
        const SimTime end = motion.from_time + std::chrono::milliseconds(motion.motion.length_ms);
        bool finished = false;
        while (!finished)
        {
            constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
            const auto offset_ns = parallel_conflict::checked_mul(motion.next, motion.period.count(), kMax);
            const auto regular_ns =
                offset_ns ? parallel_conflict::checked_add(to_ns(motion.from_time), *offset_ns, kMax) : std::nullopt;
            const bool last = !regular_ns || *regular_ns >= to_ns(end);
            const SimTime at = last ? end : SimTime{SimDuration{*regular_ns}};
            const SimTime due_at = variable_applied_step(at, motion.motion.variable);
            if (due_at <= from_exclusive && !at_start)
            {
                if (keep != pos)
                {
                    const std::size_t remaining = lines_->active_motions.size() - pos;
                    std::copy(lines_->active_motions.begin() + static_cast<std::ptrdiff_t>(pos),
                              lines_->active_motions.end(),
                              lines_->active_motions.begin() + static_cast<std::ptrdiff_t>(keep));
                    lines_->active_motions.resize(keep + remaining);
                }
                missed(motion.step, at);
                return;
            }
            if (!in_range(due_at))
            {
                break;
            }
            Write write;
            write.step = motion.step;
            write.at = at;
            write.due_at = due_at;
            write.motion = i;
            due.push_back(std::move(write));
            ++motion.next;
            finished = last;
        }
        if (!finished)
        {
            lines_->active_motions[keep++] = i;
        }
    }
    lines_->active_motions.resize(keep);
    // Writes for one time take effect in the order of the steps.
    std::stable_sort(due.begin(), due.end(), [](const Write& a, const Write& b) {
        return a.at != b.at ? a.at < b.at : a.step < b.step;
    });
    lines_->pending_due_steps.clear();
    lines_->pending_due_steps.reserve(due.size());
    for (const Write& w : due)
    {
        lines_->pending_due_steps.push_back(w.step);
    }
    lines_->pending_due_cursor = 0;
    struct PendingDueGuard
    {
        Lines* lines;
        ~PendingDueGuard()
        {
            lines->pending_due_steps.clear();
            lines->pending_due_cursor = 0;
        }
    } pending_due_guard{lines_.get()};
    // The times at which a dither alone may write: the steps of the ECUs of the inputs that ever
    // have one, first_step + n * step (n >= 0). (None without a dither in the scenario: the loop
    // below is then the writes of the steps alone.)
    std::vector<SimTime> grid;
    const std::int64_t to_ns_limit = to_ns(to_inclusive);
    for (const std::size_t v : lines_->dithered)
    {
        if (!grid_enabled(v))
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
                grid.push_back(at);
            }
            if (*next_ns > to_ns_limit - step)
            {
                break;
            }
            *next_ns += step;
        }
    }
    std::sort(grid.begin(), grid.end());
    grid.erase(std::unique(grid.begin(), grid.end()), grid.end());

    std::vector<bool> stepWrites(scenario_.variables.size(), false); // per variable: a step writes it at the time at hand
    std::vector<bool> suppressed_step(scenario_.steps.size(), false);
    const auto drop_step_writes = [&](std::size_t step_index) {
        suppressed_step[step_index] = true;
        to_send_.erase(std::remove_if(to_send_.begin(), to_send_.end(),
                                      [step_index](const Write& w) { return w.step == step_index; }),
                       to_send_.end());
        open_writes_[step_index] = 0;
    };
    // The writes go out one after the other without waiting; the engine waits once, after the
    // last, and then looks at what the agents said (taken_at_once()).
    std::size_t unchecked = sent_.size();
    for (std::size_t first = 0, next = 0, cpos = 0;
         first < due.size() || next < grid.size() || cpos < ready_conds.size();)
    {
        std::optional<SimTime> t_opt;
        if (first < due.size())
        {
            t_opt = due[first].at;
        }
        if (next < grid.size() && (!t_opt || grid[next] < *t_opt))
        {
            t_opt = grid[next];
        }
        if (cpos < ready_conds.size() && (!t_opt || ready_conds[cpos].at < *t_opt))
        {
            t_opt = ready_conds[cpos].at;
        }
        const SimTime t = *t_opt;
        std::size_t end = first;
        while (end < due.size() && due[end].at == t)
        {
            ++end;
        }
        std::size_t cend = cpos;
        while (cend < ready_conds.size() && ready_conds[cend].at == t)
        {
            ++cend;
        }

        // Evaluate conditional steps chronologically at their scheduled time `t` after settling
        // any strictly earlier writes in this window so earlier refusals prevent later condition
        // records and later fail-closed conditions never drop earlier valid writes.
        std::optional<std::size_t> fail_step_limit{};
        std::optional<ConditionEvalOutcome> fail_outcome{};
        std::vector<std::pair<PendingCondition, ConditionEvalOutcome>> deferred_conds;
        if (cpos < cend)
        {
            if (unchecked < sent_.size())
            {
                if (!taken_at_once(unchecked))
                {
                    return;
                }
                unchecked = sent_.size();
            }
            for (std::size_t ci = cpos; ci < cend; ++ci)
            {
                const PendingCondition& pc = ready_conds[ci];
                if (fail_step_limit)
                {
                    drop_step_writes(pc.step);
                    continue;
                }
                ConditionEvalOutcome outcome = evaluate_step_condition(pc.step, pc.at);
                if (outcome.kind == ConditionEvalOutcome::Kind::FailClosed)
                {
                    fail_step_limit = pc.step;
                    fail_outcome = std::move(outcome);
                    drop_step_writes(pc.step);
                }
                else
                {
                    if (outcome.kind == ConditionEvalOutcome::Kind::NotMatched)
                    {
                        drop_step_writes(pc.step);
                    }
                    deferred_conds.emplace_back(pc, std::move(outcome));
                }
            }
            cpos = cend;
        }

        // Time by time. Before any write of a time goes out, the steps that begin at it put what
        // they do on the lines, in the order of the steps: a motion's base is where the line
        // stands then, whether or not the write of a step before it is taken; and every write of
        // the time carries the dither that was put last at it.
        for (std::size_t i = first; i < end; ++i)
        {
            if (suppressed_step[due[i].step] || (fail_step_limit && due[i].step >= *fail_step_limit))
            {
                continue;
            }
            place(due[i]);
        }
        const bool onGrid = next < grid.size() && grid[next] == t;
        if (onGrid)
        {
            ++next;
            std::fill(stepWrites.begin(), stepWrites.end(), false);
            for (std::size_t i = first; i < end; ++i)
            {
                if (suppressed_step[due[i].step] || (fail_step_limit && due[i].step >= *fail_step_limit))
                {
                    continue;
                }
                for (const ScenarioWrite& w : due[i].writes)
                {
                    stepWrites[w.variable] = true;
                }
                if (due[i].motion)
                {
                    stepWrites[motions_[*due[i].motion].motion.variable] = true;
                }
                if (due[i].dither)
                {
                    for_each_overlay(scenario_.steps[due[i].step].overlays, due[i].parts,
                                     [&](std::size_t, const ScenarioOverlay& overlay) { stepWrites[overlay.variable] = true; });
                }
            }
        }
        std::vector<PendingCondition> not_matched_at_t;
        for (const auto& [pc, outcome] : deferred_conds)
        {
            run_.steps[pc.step].condition = outcome.result;
            if (outcome.kind == ConditionEvalOutcome::Kind::NotMatched)
            {
                not_matched_at_t.push_back(pc);
            }
        }
        std::size_t nm = 0;
        while (first < end || nm < not_matched_at_t.size())
        {
            const bool take_nm = nm < not_matched_at_t.size() &&
                                 (first >= end || not_matched_at_t[nm].step < due[first].step);
            if (take_nm)
            {
                const PendingCondition& pc = not_matched_at_t[nm++];
                Write sentinel;
                sentinel.step = pc.step;
                sentinel.at = pc.at;
                sentinel.due_at = pc.at;
                sentinel.judge = next_tick_after(pc.at);
                open_writes_[pc.step] = 1;
                sent_.push_back(std::move(sentinel));
                continue;
            }
            lines_->pending_due_cursor = first;
            if (suppressed_step[due[first].step])
            {
                ++first;
                lines_->pending_due_cursor = first;
                continue;
            }
            if (fail_step_limit && due[first].step >= *fail_step_limit)
            {
                ++first;
                lines_->pending_due_cursor = first;
                continue;
            }
            if (!submit_one(std::move(due[first]), unchecked))
            {
                return;
            }
            ++first;
            lines_->pending_due_cursor = first;
        }
        if (fail_step_limit)
        {
            if (unchecked < sent_.size())
            {
                if (!taken_at_once(unchecked))
                {
                    return;
                }
                unchecked = sent_.size();
            }
            run_.steps[*fail_step_limit].condition = fail_outcome->result;
            independent_failure_established_ = true;
            fail(*fail_step_limit, t, std::move(fail_outcome->fail_code), std::move(fail_outcome->fail_message), {},
                 /*allow_tail=*/true, /*independent_failure=*/true);
            return;
        }
        if (onGrid)
        {
            // After the steps' writes of this time: the inputs whose dither is all that moves
            // them now, in the order of the variables, as one command per participant.
            Write write;
            write.at = t;
            write.grid = true;
            for (const std::size_t v : lines_->dithered)
            {
                const detail::Line& line = lines_->lines[v];
                if (!grid_enabled(v) || !line.overlay() || stepWrites[v] || !is_on_variable_step(t, v))
                {
                    continue;
                }
                // While a motion runs (from its time to its end, both included) its own writes
                // carry the dither.
                if (line.motion() && t <= line.motion()->from + line.motion()->length)
                {
                    continue;
                }
                if (const auto value = line.written_value(t))
                {
                    write.writes.push_back(ScenarioWrite{v, *value});
                    write.bases.push_back(*line.number(t));
                }
            }
            if (!write.writes.empty() && !submit_one(std::move(write), unchecked))
            {
                return;
            }
        }
    }
    taken_at_once(unchecked);
}

void ScenarioEngine::fail_grid(const Write& write, const control::OperationResult* result, const control::TargetResult& target,
                               const std::string& did_not, const std::string& hint)
{
    TimelineFailure failure = failed_write(write, result, target);
    GridFailureDetails details = format_grid_target_failure(
        scenario_, lines_->dither, write.writes, write.at, failure, target, did_not, hint,
        [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
    fail_grid_write(write.at, std::move(details.message), std::move(failure), details.source_dither);
}

bool ScenarioEngine::fail_step_write(std::size_t unchecked, std::size_t step, SimTime at, std::size_t variable,
                                     std::string reason, std::string message,
                                     std::optional<control::Value> failed_value)
{
    if (!taken_at_once(unchecked))
    {
        return false;
    }
    TimelineFailure failure;
    failure.writes.push_back(
        TimelineFailedWrite{variable, at, std::move(failed_value), std::nullopt, false, std::move(reason)});
    failure.write = 0;
    fail(step, at, "scenario-write", std::move(message), std::move(failure));
    return false;
}

void ScenarioEngine::fail_grid_write(SimTime at, std::string message, TimelineFailure failure,
                                     const ScenarioOverlay* dither)
{
    // It is no step's write: the first step that is not decided yet fails (as when the
    // simulation stops by itself, stopped_at()).
    const auto undecided = std::find_if(run_.steps.begin(), run_.steps.end(), [](const ScenarioStepRun& step) {
        return step.status != StepStatus::Passed && step.status != StepStatus::Skipped;
    });
    if (undecided != run_.steps.end())
    {
        fail(static_cast<std::size_t>(undecided - run_.steps.begin()), at, "scenario-write", std::move(message),
             std::move(failure));
        return;
    }
    // All steps are already Passed or Skipped (e.g. a dither grid write failed in (last_step_at, end_ms]):
    // fail at the scenario level without overwriting a decided step or emitting a contradictory step event.
    if (record_ != nullptr)
    {
        record_->failed(TimelineRecord::kNoStep, std::move(failure));
    }
    run_.code = "scenario-write";
    run_.message = std::move(message);
    run_.failed_at = at;
    if (dither != nullptr)
    {
        run_.failed_file = dither->file;
        run_.failed_line = dither->line;
        run_.failed_name = dither->name;
        run_.failed_call_stack = dither->call_stack;
    }
    finish(ScenarioStatus::Failed);
}

void ScenarioEngine::place(const Write& write)
{
    if (write.dither)
    {
        const std::vector<ScenarioOverlay>& overlays = scenario_.steps[write.step].overlays;
        const auto place_overlay = [&](std::size_t i) {
            const ScenarioOverlay& overlay = overlays[i];
            if (!applies_before_stop(write.at, overlay.variable))
            {
                return;
            }
            lines_->lines[overlay.variable].overlay(overlay.shape);
            lines_->dither[overlay.variable] = overlay.shape ? &overlay : nullptr;
            if (record_ != nullptr)
            {
                TimelineRecord::Line line;
                line.step = write.step;
                line.part = i;
                line.variable = overlay.variable;
                record_->dither(std::move(line));
            }
        };
        for_each_overlay(overlays, write.parts, [&](std::size_t i, const ScenarioOverlay&) { place_overlay(i); });
        return;
    }
    if (!write.motion)
    {
        for (std::size_t i = 0; i < write.writes.size(); ++i)
        {
            const ScenarioWrite& w = write.writes[i];
            if (!applies_before_stop(write.at, w.variable))
            {
                continue;
            }
            lines_->lines[w.variable].set(write.at, w.value);
            if (record_ != nullptr)
            {
                const std::size_t part = i < write.parts.size() ? write.parts[i] : i;
                record_->line(TimelineRecord::Line{write.step, part, w.variable, write.at, w.value,
                                                   detail::base_source_name(detail::BaseSource::Written)});
            }
        }
        return;
    }
    const Motion& motion = motions_[*write.motion];
    if (write.at != motion.from_time)
    {
        return; // not its first write
    }
    const std::size_t v = motion.motion.variable;
    if (!applies_before_stop(write.at, v))
    {
        return;
    }
    // A sample only if the scenario has put nothing on the line yet: the latest looked at.
    const detail::LineMotion& placed =
        lines_->lines[v].move(write.at, motion.motion.shape, std::chrono::milliseconds(motion.motion.length_ms),
                              motion.motion.base, variables_[v].value);
    lines_->placed[*write.motion] = placed;
    if (record_ != nullptr)
    {
        // The base as the file shows it: the number the step names as it is (a bool as a bool),
        // what the line or the sample had as the variable's type has it.
        const control::ValueType type = scenario_.variables[v].type;
        std::optional<control::Value> base;
        if (placed.exact_base)
        {
            base = control::Value{*placed.exact_base};
        }
        else if (placed.base)
        {
            base = placed.source == detail::BaseSource::Written && type != control::ValueType::Bool
                       ? control::Value{*placed.base}
                       : detail::value_of_type(*placed.base, type);
        }
        record_->line(TimelineRecord::Line{write.step, motion.part, v, write.at, std::move(base), detail::base_source_name(placed.source)});
    }
}

SimTime ScenarioEngine::applied_step(const Write& write) const
{
    SimTime latest = write.at;
    constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
    for (const ScenarioWrite& w : write.writes)
    {
        const auto first_step_ns = variable_first_step_ns(w.variable);
        if (!first_step_ns)
        {
            continue;
        }
        const auto applied =
            parallel_conflict::checked_step_at_or_after(to_ns(write.at), *first_step_ns, step_of(w.variable).count(), kMax);
        latest = std::max(latest, applied ? SimTime{SimDuration{*applied}} : SimTime{SimDuration{kMax}});
    }
    return latest;
}

bool ScenarioEngine::can_settle_at(SimTime p) const
{
    if (!end_ms_ || p < *end_ms_ || phase_ != Phase::Running)
    {
        return false;
    }
    if (max_parallel_join_ && p < *max_parallel_join_)
    {
        return false;
    }
    if (!to_send_.empty() || !watches_.empty() || !can_watches_.empty() || !base_.has_value() ||
        active_group_.has_value() || next_ != scenario_.steps.size() || sent_.empty())
    {
        return false;
    }
    if (!lines_->active_motions.empty())
    {
        return false;
    }
    return std::all_of(sent_.begin(), sent_.end(), [this, p](const Write& w) { return applied_step(w) <= p; });
}

void ScenarioEngine::settle_at(SimTime p)
{
    while (phase_ == Phase::Running && !sent_.empty())
    {
        Write write = std::move(sent_.front());
        sent_.pop_front();
        if (write.writes.empty())
        {
            judge_write(write, std::nullopt, p);
            continue;
        }
        const auto result = port_.wait_done(write.ticket);
        if (result && std::any_of(result->targets.begin(), result->targets.end(),
                                  [](const control::TargetResult& t) { return !control::is_final(t.status); }))
        {
            const bool is_parallel =
                !write.grid && write.step < run_.steps.size() && run_.steps[write.step].parallel.active();
            WriteVerification check = verify_write_result(
                scenario_, write.writes, write.sent, write.at, write.ticket,
                [this](SimTime at, std::size_t var) { return variable_applied_step(at, var); }, result, p,
                VerifyPhase::EarlySettle, /*record_apply_times=*/is_parallel,
                [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
            if (check.ok)
            {
                sent_.push_front(std::move(write));
                return;
            }
            if (check.independent_failure)
            {
                independent_failure_established_ = true;
            }
            if (write.grid)
            {
                GridFailureDetails details = format_grid_check(
                    scenario_, lines_->dither, write.writes, write.at, check, /*lost_result=*/false, "did not apply", p,
                    /*add_deadline_hint=*/false,
                    [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
                fail_grid_write(write.at, std::move(details.message), std::move(check.failure), details.source_dither);
            }
            else
            {
                fail(write.step, write.at, "scenario-write", std::move(check.message), std::move(check.failure));
            }
            return;
        }
        judge_write(write, result, p);
    }
}

void ScenarioEngine::judge(SimTime p, bool inclusive)
{
    while (phase_ == Phase::Running && !sent_.empty())
    {
        // In the order sent; the judge times of one participant's writes follow that order.
        const auto it = std::find_if(sent_.begin(), sent_.end(), [this, p, inclusive](const Write& w) {
            return w.judge <= p || (inclusive && applied_step(w) <= p);
        });
        if (it == sent_.end())
        {
            return;
        }
        const Write write = std::move(*it);
        sent_.erase(it);
        judge_write(write, write.writes.empty() ? std::nullopt : port_.result(write.ticket), p);
    }
}

void ScenarioEngine::judge_write(const Write& write, const std::optional<control::OperationResult>& result, SimTime p)
{
    if (write.writes.empty())
    {
        // A dither step that had nothing to write (no input of it had a value yet).
        if (--open_writes_[write.step] == 0)
        {
            pass(write.step, step_applied_[write.step].value_or(write.at), *run_.steps[write.step].end);
        }
        return;
    }
    const bool is_parallel = !write.grid && write.step < run_.steps.size() && run_.steps[write.step].parallel.active();
    WriteVerification check = verify_write_result(
        scenario_, write.writes, write.sent, write.at, write.ticket,
        [this](SimTime at, std::size_t var) { return variable_applied_step(at, var); }, result, p,
        VerifyPhase::Deadline, /*record_apply_times=*/is_parallel,
        [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
    if (!check.ok)
    {
        if (check.independent_failure)
        {
            independent_failure_established_ = true;
        }
        if (write.grid)
        {
            GridFailureDetails details = format_grid_check(
                scenario_, lines_->dither, write.writes, write.at, check, !result.has_value(), "did not apply", p,
                /*add_deadline_hint=*/true,
                [this](const TimelineFailure& f, const std::string& peer) { return applied_text(f, peer); });
            fail_grid_write(write.at, std::move(details.message), std::move(check.failure), details.source_dither);
            return;
        }
        fail(write.step, write.at, "scenario-write", std::move(check.message), std::move(check.failure));
        return;
    }
    // (A dither's write of no step decides nothing: it is no step's.)
    if (!write.grid)
    {
        step_applied_[write.step] =
            step_applied_[write.step] ? std::max(*step_applied_[write.step], check.max_applied_at) : check.max_applied_at;
        if (--open_writes_[write.step] == 0)
        {
            const ScenarioStepRun& step = run_.steps[write.step];
            pass(write.step, step.kind == StepKind::Ramp || step.kind == StepKind::Wave ? *step.end : *step_applied_[write.step],
                 *step.end);
        }
    }
}

} // namespace vehicle_sil::scenario
