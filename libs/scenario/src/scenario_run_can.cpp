// SPDX-License-Identifier: MIT
//
// Deterministic CAN/J1939 assertion (`expect_can`) evaluation and structured evidence
// for ScenarioEngine (scenario_run.hpp).
#include "scenario_compare.hpp"
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {
namespace {

using detail::ms_text;

std::string hex_u32(std::uint32_t value, int width)
{
    char buf[24];
    std::snprintf(buf, sizeof(buf), "0x%0*X", width, static_cast<unsigned>(value));
    return buf;
}

std::string describe_target(const ScenarioCanExpect& target)
{
    std::string out = target.network + " ";
    out += can_codec::to_string(target.kind);
    if (target.message)
    {
        out += " '" + *target.message + "'";
    }
    else if (target.kind == can_codec::MatchKind::J1939 && target.pgn)
    {
        out += " PGN " + hex_u32(*target.pgn, 4);
    }
    else if (target.kind == can_codec::MatchKind::Raw && target.can_id)
    {
        out += " ID " + hex_u32(*target.can_id, target.extended.value_or(false) ? 8 : 3);
    }
    if (target.sa)
    {
        out += " SA " + hex_u32(*target.sa, 2);
    }
    if (target.da)
    {
        out += " DA " + hex_u32(*target.da, 2);
    }
    return out;
}

std::string format_actual_signal(const can_codec::DecodedSignal& sig)
{
    if (sig.state == j1939::codec::SignalState::Valid)
    {
        if (sig.is_enum && sig.enum_name)
        {
            return *sig.enum_name;
        }
        if (sig.physical)
        {
            std::string s = reader::number_text(*sig.physical);
            if (!sig.unit.empty())
            {
                s += " " + sig.unit;
            }
            if (sig.enum_name)
            {
                s += " (" + *sig.enum_name + ")";
            }
            return s;
        }
    }
    if (sig.special_name)
    {
        return *sig.special_name;
    }
    return std::string(can_codec::to_string(sig.state));
}

std::string format_expected_only(const CanSignalExpectation& exp)
{
    // Strip leading "<signal> " from exp.text if present so expected column is concise.
    if (exp.text.size() > exp.signal.size() + 1 &&
        exp.text.compare(0, exp.signal.size(), exp.signal) == 0 &&
        exp.text[exp.signal.size()] == ' ')
    {
        return exp.text.substr(exp.signal.size() + 1);
    }
    return exp.text;
}

bool compare_signal_value(const CanSignalComparison& cmp, const can_codec::DecodedSignal& sig) noexcept
{
    if (sig.state != j1939::codec::SignalState::Valid)
    {
        return false;
    }
    if (cmp.is_enum)
    {
        if (!sig.enum_name)
        {
            return cmp.op == Compare::Ne;
        }
        if (cmp.op == Compare::Eq)
        {
            return *sig.enum_name == cmp.enum_name;
        }
        if (cmp.op == Compare::Ne)
        {
            return *sig.enum_name != cmp.enum_name;
        }
        return false;
    }
    if (!sig.physical || !std::isfinite(*sig.physical))
    {
        return false;
    }
    const double actual = *sig.physical;
    switch (cmp.op)
    {
    case Compare::Eq: return actual == cmp.number;
    case Compare::Ne: return actual != cmp.number;
    case Compare::Ge: return actual >= cmp.number;
    case Compare::Le: return actual <= cmp.number;
    case Compare::Gt: return actual > cmp.number;
    case Compare::Lt: return actual < cmp.number;
    case Compare::Near: return std::abs(actual - cmp.number) <= cmp.tolerance;
    }
    return false;
}

bool evaluate_signal_expectation(const CanSignalExpectation& exp, const can_codec::DecodedSignal& sig) noexcept
{
    switch (exp.kind)
    {
    case CanSignalExpectation::Kind::State:
        return sig.state == exp.state;
    case CanSignalExpectation::Kind::Special:
        return sig.special_name.has_value() && *sig.special_name == exp.special_name;
    case CanSignalExpectation::Kind::Compare:
        return std::all_of(exp.comparisons.begin(), exp.comparisons.end(),
                           [&sig](const CanSignalComparison& cmp) { return compare_signal_value(cmp, sig); });
    }
    return false;
}

CanEvidence make_evidence_header(const ScenarioCanExpect& target, const CanObservation& obs, std::uint64_t matched_count)
{
    CanEvidence ev;
    ev.network = obs.network;
    ev.kind = obs.kind;
    if (target.message)
    {
        ev.message = *target.message;
    }
    if (obs.kind == can_codec::MatchKind::Raw)
    {
        ev.can_id = obs.can_id;
        ev.extended = obs.extended;
    }
    else
    {
        ev.pgn = obs.pgn;
        ev.sa = obs.sa;
        ev.da = obs.da;
    }
    ev.at = obs.at;
    if (obs.started_at != obs.at)
    {
        ev.started_at = obs.started_at;
    }
    ev.observable_at = obs.observable_at;
    ev.ack_at = obs.ack_at;
    ev.seq = obs.seq;
    ev.last_seq = obs.last_seq;
    ev.matched_count = matched_count;
    return ev;
}

CanEvidence make_empty_evidence(const ScenarioCanExpect& target)
{
    CanEvidence ev;
    ev.network = target.network;
    ev.kind = target.kind;
    if (target.message)
    {
        ev.message = *target.message;
    }
    if (target.kind == can_codec::MatchKind::Raw)
    {
        ev.can_id = target.can_id;
        ev.extended = target.extended;
    }
    else
    {
        ev.pgn = target.pgn;
        ev.sa = target.sa;
        ev.da = target.da;
    }
    ev.matched_count = 0;
    return ev;
}

} // namespace

void ScenarioEngine::can_observation(CanObservation obs)
{
    if (phase_ == Phase::Over)
    {
        return;
    }
    if (stop_at_ && obs.observable_at > *stop_at_)
    {
        return;
    }
    can_observations_.push_back(QueuedCanObservation{next_can_arrival_++, std::move(obs)});
}

void ScenarioEngine::evaluate_can_observation(CanWatch& watch, const CanObservation& obs)
{
    const std::size_t index = watch.step;
    const ScenarioStep& step = scenario_.steps[index];
    if (!step.can_expect)
    {
        return;
    }
    const ScenarioCanExpect& target = *step.can_expect;

    // 1. Strict target selection (network, kind, header filters).
    if (obs.network != target.network || obs.kind != target.kind)
    {
        return;
    }
    if (target.kind == can_codec::MatchKind::J1939)
    {
        if (obs.transfer_status != can_codec::TransferStatus::Complete)
        {
            // Incomplete / aborted TP is NOT a target message; never decode physical values from it.
            return;
        }
        if (target.pgn && obs.pgn != *target.pgn)
        {
            return;
        }
        if (target.sa && obs.sa != *target.sa)
        {
            return;
        }
        if (target.da && (!obs.da || *obs.da != *target.da))
        {
            return;
        }
    }
    else
    {
        if (obs.rtr)
        {
            return;
        }
        if (target.can_id && obs.can_id != *target.can_id)
        {
            return;
        }
        if (target.extended && obs.extended != *target.extended)
        {
            return;
        }
    }

    // 2. Codec message matching & decoding (when `message:` is specified).
    if (!target.message)
    {
        // Header-only assertion (no codec message, no signal expectations): matched immediately!
        ++watch.matched_count;
        run_.steps[index].can_evidence = make_evidence_header(target, obs, watch.matched_count);
        watch.decided = true;
        const SimTime first_tick_after_t = (obs.observable_at < now_) ? now_ : (now_ + tick_);
        base_ = first_tick_after_t + tick_;
        pass(index, obs.observable_at, *base_);
        return;
    }

    if (!scenario_.codecs)
    {
        return;
    }

    can_codec::DecodeResult decoded;
    if (target.kind == can_codec::MatchKind::J1939)
    {
        can_codec::J1939MessageInput in;
        in.network = obs.network;
        in.pgn = obs.pgn;
        in.has_pgn = true;
        in.sa = obs.sa;
        in.da = obs.da;
        in.transfer_status = obs.transfer_status;
        in.data = obs.payload;
        decoded = scenario_.codecs->decode_j1939(in);
    }
    else
    {
        can_codec::RawFrameInput in;
        in.network = obs.network;
        in.can_id = obs.can_id;
        in.extended = obs.extended;
        in.rtr = obs.rtr;
        in.data = obs.payload;
        decoded = scenario_.codecs->decode_raw(in);
    }

    // Strict target selection vs expectation:
    // - TransferIncomplete, !matched (including PayloadTooShort with unreadable selector), or
    //   different codec definition name => NOT our target message: ignore completely!
    if (decoded.status == can_codec::DecodeStatus::TransferIncomplete || !decoded.matched || !decoded.definition ||
        decoded.definition->name != *target.message)
    {
        return;
    }

    // Target message matched!
    ++watch.matched_count;
    CanEvidence ev = make_evidence_header(target, obs, watch.matched_count);

    // If matched definition has PayloadTooShort, target matched but expectation fails.
    if (decoded.status == can_codec::DecodeStatus::PayloadTooShort)
    {
        const std::string reason =
            decoded.reason.value_or("payload too short for definition '" + *target.message + "'");
        if (target.match == CanMatchMode::First)
        {
            run_.steps[index].can_evidence = std::move(ev);
            watch.decided = true;
            fail(index, obs.observable_at, "scenario-failed",
                 "first matching " + describe_target(target) + " at " + ms_text(obs.observable_at) + " ms failed: " +
                     reason,
                 {}, /*allow_tail=*/true);
        }
        else
        {
            watch.last_mismatch = std::move(ev);
            watch.last_mismatch_reason = reason;
            watch.last_mismatch_at = obs.observable_at;
        }
        return;
    }

    if (decoded.status != can_codec::DecodeStatus::Decoded)
    {
        return;
    }

    // 3. Evaluate all signal expectations on the decoded message.
    bool allMatched = true;
    std::string mismatchSummary;
    ev.signals.reserve(target.signals.size());
    for (const CanSignalExpectation& sigExp : target.signals)
    {
        const auto sigIt = std::find_if(
            decoded.signals.begin(), decoded.signals.end(),
            [&sigExp](const can_codec::DecodedSignal& s) { return s.name == sigExp.signal; });
        CanSignalEvidence sev;
        sev.name = sigExp.signal;
        sev.expected = format_expected_only(sigExp);
        if (sigIt == decoded.signals.end())
        {
            sev.actual = "<missing>";
            sev.state = "missing";
            sev.matched = false;
        }
        else
        {
            sev.actual = format_actual_signal(*sigIt);
            sev.state = std::string(can_codec::to_string(sigIt->state));
            sev.matched = evaluate_signal_expectation(sigExp, *sigIt);
        }
        if (!sev.matched)
        {
            allMatched = false;
            mismatchSummary += (mismatchSummary.empty() ? "" : "; ") + sev.name + " = " + sev.actual + " [state=" +
                               sev.state + "] (expected " + sev.expected + ")";
        }
        ev.signals.push_back(std::move(sev));
    }

    if (allMatched)
    {
        run_.steps[index].can_evidence = std::move(ev);
        watch.decided = true;
        const SimTime first_tick_after_t = (obs.observable_at < now_) ? now_ : (now_ + tick_);
        base_ = first_tick_after_t + tick_;
        pass(index, obs.observable_at, *base_);
        return;
    }

    // Signal expectation did not hold.
    if (target.match == CanMatchMode::First)
    {
        run_.steps[index].can_evidence = std::move(ev);
        watch.decided = true;
        fail(index, obs.observable_at, "scenario-failed",
             "first matching " + describe_target(target) + " at " + ms_text(obs.observable_at) + " ms did not match: " +
                 mismatchSummary,
             {}, /*allow_tail=*/true);
    }
    else
    {
        // O(1) bounded memory: retain only the most recent mismatching target message.
        watch.last_mismatch = std::move(ev);
        watch.last_mismatch_reason = std::move(mismatchSummary);
        watch.last_mismatch_at = obs.observable_at;
    }
}

void ScenarioEngine::close_can_watch(CanWatch& watch, SimTime until)
{
    const std::size_t index = watch.step;
    const ScenarioStep& step = scenario_.steps[index];
    watch.decided = true;
    if (!step.can_expect)
    {
        fail(index, until, "scenario-failed", "expect_can timed out at " + ms_text(until) + " ms", {},
             /*allow_tail=*/true);
        return;
    }
    const ScenarioCanExpect& target = *step.can_expect;
    const std::string targetDesc = describe_target(target);
    const std::string window = std::to_string(step.within_ms.value_or(0)) + " ms (from " + ms_text(watch.from) +
                               " ms to " + ms_text(until) + " ms)";

    if (watch.matched_count > 0 && watch.last_mismatch)
    {
        watch.last_mismatch->matched_count = watch.matched_count;
        run_.steps[index].can_evidence = std::move(watch.last_mismatch);
        fail(index, until, "scenario-failed",
             "matched " + std::to_string(watch.matched_count) + " " + targetDesc + " message" +
                 (watch.matched_count == 1 ? "" : "s") + " within " + window +
                 ", none satisfied expectation; last at " + ms_text(watch.last_mismatch_at) + " ms: " +
                 watch.last_mismatch_reason,
             {}, /*allow_tail=*/true);
        return;
    }

    run_.steps[index].can_evidence = make_empty_evidence(target);
    fail(index, until, "scenario-failed", "no matching " + targetDesc + " arrived within " + window, {},
         /*allow_tail=*/true);
}

} // namespace vehicle_sil::scenario
