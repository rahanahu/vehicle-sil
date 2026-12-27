// SPDX-License-Identifier: MIT
//
// Pure fixed-time parallel conflict & phase checker (B4 Design §3):
// checks cross-branch collisions on the same canonical real I/O using closed-interval
// reflection arithmetic, GCD phase slack, and O(V log V) top-2 distinct-branch tracking.
// Exception-free and SIL-Kit-free. Internal to libs/scenario.
#include "scenario_parallel_conflict.hpp"

#include <algorithm>
#include <numeric>
#include <tuple>

namespace vehicle_sil::scenario::parallel_conflict {
namespace {

constexpr std::int64_t kNanosPerMs = 1'000'000LL;

struct TopTwo
{
    const Span* first = nullptr;
    const Span* second = nullptr;

    [[nodiscard]] const Span* other(std::size_t branch) const noexcept
    {
        return (first != nullptr && first->branch == branch) ? second : first;
    }

    void insert(const Span& span) noexcept
    {
        if (first != nullptr && first->branch == span.branch)
        {
            if (first->end_ns < span.end_ns)
            {
                first = &span;
            }
        }
        else if (first == nullptr || first->end_ns < span.end_ns)
        {
            second = first;
            first = &span;
        }
        else if (second == nullptr || second->end_ns < span.end_ns)
        {
            second = &span;
        }
    }
};

} // namespace

std::optional<std::int64_t> checked_add(std::int64_t a, std::int64_t b, std::int64_t cap) noexcept
{
    if (a < 0 || b < 0 || cap < 0 || a > cap - b)
    {
        return std::nullopt;
    }
    return a + b;
}

std::optional<std::int64_t> checked_mul(std::int64_t a, std::int64_t b, std::int64_t cap) noexcept
{
    if (a < 0 || b < 0 || cap < 0)
    {
        return std::nullopt;
    }
    if (b != 0 && a > cap / b)
    {
        return std::nullopt;
    }
    return a * b;
}

std::optional<std::int64_t> checked_step_at_or_after(std::int64_t t, std::int64_t first_step, std::int64_t period,
                                                     std::int64_t cap) noexcept
{
    if (t < 0 || first_step < 0 || period <= 0 || cap < 0)
    {
        return std::nullopt;
    }
    if (t <= first_step)
    {
        return first_step <= cap ? std::optional<std::int64_t>(first_step) : std::nullopt;
    }
    const std::int64_t rem = (t - first_step) % period;
    return checked_add(t, rem == 0 ? 0 : period - rem, cap);
}

std::optional<std::int64_t> checked_reflect(std::int64_t t, std::int64_t period, std::int64_t cap) noexcept
{
    return checked_step_at_or_after(t, 0, period, cap);
}

std::int64_t phase_slack(std::int64_t g, std::int64_t o, std::int64_t b) noexcept
{
    if (g <= 0)
    {
        return 0;
    }
    const std::int64_t ro = o % g;
    const std::int64_t rb = b % g;
    const std::int64_t norm_o = ro < 0 ? ro + g : ro;
    const std::int64_t norm_b = rb < 0 ? rb + g : rb;
    // (g - norm_o) is in [1, g], norm_b is in [0, g - 1], so diff is in [2 - g, g] (never overflows int64_t).
    const std::int64_t diff = (g - norm_o) - norm_b;
    return diff < 0 ? diff + g : (diff == g ? 0 : diff);
}

std::optional<Verdict> classify_pair(std::int64_t p, std::int64_t o, std::int64_t q, std::int64_t b,
                                     std::int64_t next) noexcept
{
    if (p <= 0 || o < 0 || q < 0 || b < 0 || next < 0)
    {
        return std::nullopt;
    }
    if (next <= b)
    {
        return Verdict::Certain;
    }
    const std::int64_t d = next - b; // > 0, no overflow since 0 <= b < next
    const std::int64_t g = std::gcd(p, q); // std::gcd(p, 0) == p
    const std::int64_t r = phase_slack(g, o, b); // in [0, g - 1]
    // (p - g) + r <= p - 1 < p <= INT64_MAX: never overflows.
    if (d > (p - g) + r)
    {
        return Verdict::Safe;
    }
    return d <= r ? Verdict::Certain : Verdict::Possible;
}

ScanResult scan_parent_conflicts(std::vector<Span> spans, std::int64_t origin_offset_ns, std::int64_t phase_step_ns,
                                 std::int64_t cap_ns)
{
    ScanResult result;
    if (origin_offset_ns < 0 || phase_step_ns < 0 || cap_ns < 0)
    {
        result.error = ScanResult::Error::InvalidInput;
        return result;
    }

    std::sort(spans.begin(), spans.end(), [](const Span& lhs, const Span& rhs) noexcept {
        return std::tie(lhs.canonical_io, lhs.start_ns, lhs.branch, lhs.item_id) <
               std::tie(rhs.canonical_io, rhs.start_ns, rhs.branch, rhs.item_id);
    });

    const Span* last = nullptr;
    for (const Span& span : spans)
    {
        if (span.start_ns < 0 || span.start_ns > span.end_ns || span.period_ns <= 0 || span.first_step_ns < 0 ||
            (phase_step_ns > 0 && span.first_step_ns > 0))
        {
            result.error = ScanResult::Error::InvalidInput;
            result.error_item = span.item_id;
            return result;
        }
        if (last != nullptr && last->canonical_io == span.canonical_io &&
            (last->period_ns != span.period_ns || last->first_step_ns != span.first_step_ns))
        {
            result.error = ScanResult::Error::InvalidInput;
            result.error_item = span.item_id;
            return result;
        }
        const std::optional<std::int64_t> abs_end = checked_add(origin_offset_ns, span.end_ns, cap_ns);
        if (!abs_end.has_value() ||
            !checked_step_at_or_after(*abs_end, span.first_step_ns, span.period_ns, cap_ns).has_value())
        {
            result.error = ScanResult::Error::Overflow;
            result.error_item = span.item_id;
            return result;
        }
        last = &span;
    }

    TopTwo top;
    for (const Span& span : spans)
    {
        if (top.first != nullptr && top.first->canonical_io != span.canonical_io)
        {
            top = {};
        }
        if (const Span* prev = top.other(span.branch))
        {
            std::optional<Verdict> verdict;
            if (span.first_step_ns == 0)
            {
                verdict = classify_pair(span.period_ns, origin_offset_ns, phase_step_ns, prev->end_ns, span.start_ns);
            }
            else
            {
                // Fixed origin (phase_step_ns == 0): A_{f,P}(t) == f + A_{0,P}(max(t - f, 0)) for all t >= 0,
                // so clamping shifted request times at 0 handles both t <= f and t > f uniformly.
                const std::int64_t prev_abs_end = origin_offset_ns + prev->end_ns;
                const std::int64_t span_abs_start = origin_offset_ns + span.start_ns;
                const std::int64_t prev_shifted_end =
                    prev_abs_end > span.first_step_ns ? prev_abs_end - span.first_step_ns : 0;
                const std::int64_t span_shifted_start =
                    span_abs_start > span.first_step_ns ? span_abs_start - span.first_step_ns : 0;
                verdict = classify_pair(span.period_ns, 0, 0, prev_shifted_end, span_shifted_start);
            }
            if (!verdict.has_value())
            {
                result.error = ScanResult::Error::InvalidInput;
                result.error_item = span.item_id;
                result.hits.clear();
                return result;
            }
            if (*verdict != Verdict::Safe)
            {
                ConflictHit hit;
                hit.verdict = *verdict;
                hit.first_item = prev->item_id;
                hit.second_item = span.item_id;

                if (phase_step_ns == 0 && *verdict == Verdict::Certain)
                {
                    // Because spans are sorted by start_ns, prev->start_ns <= span.start_ns.
                    // If span.start_ns <= prev->end_ns, A(o + span.start_ns) lies in both reflected
                    // intervals; if span.start_ns > prev->end_ns with overlap, A(o + prev->end_ns) ==
                    // A(o + span.start_ns). In both cases it is the earliest common apply time.
                    if (const std::optional<std::int64_t> abs_start =
                            checked_add(origin_offset_ns, span.start_ns, cap_ns))
                    {
                        hit.common_apply_ns =
                            checked_step_at_or_after(*abs_start, span.first_step_ns, span.period_ns, cap_ns);
                    }

                    // Suggest the first whole-ms relative offset strictly after A(o + prev->end_ns) - o,
                    // ensuring A(o + suggested_next_start_ns) > A(o + prev->end_ns) and remains within cap_ns.
                    if (const std::optional<std::int64_t> prev_abs_end =
                            checked_add(origin_offset_ns, prev->end_ns, cap_ns))
                    {
                        if (const std::optional<std::int64_t> end_apply =
                                checked_step_at_or_after(*prev_abs_end, span.first_step_ns, span.period_ns, cap_ns))
                        {
                            const std::int64_t rel_end_apply = *end_apply - origin_offset_ns; // >= 0
                            const std::int64_t next_ms_index = rel_end_apply / kNanosPerMs;
                            if (const std::optional<std::int64_t> next_ms = checked_add(next_ms_index, 1, cap_ns))
                            {
                                if (const std::optional<std::int64_t> sug_rel =
                                        checked_mul(*next_ms, kNanosPerMs, cap_ns))
                                {
                                    if (const std::optional<std::int64_t> sug_abs =
                                            checked_add(origin_offset_ns, *sug_rel, cap_ns))
                                    {
                                        if (checked_step_at_or_after(*sug_abs, span.first_step_ns, span.period_ns,
                                                                     cap_ns)
                                                .has_value())
                                        {
                                            hit.suggested_next_start_ns = *sug_rel;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                result.hits.push_back(hit);
            }
        }
        top.insert(span);
    }

    return result;
}

} // namespace vehicle_sil::scenario::parallel_conflict
