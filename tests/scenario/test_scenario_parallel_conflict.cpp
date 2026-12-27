// SPDX-License-Identifier: MIT
//
// Independent unit tests for the B4 pure fixed-time parallel conflict & phase checker
// (`libs/scenario/src/scenario_parallel_conflict.hpp`).
// Expected verdicts are computed by an independent brute-force lattice oracle, never by
// calling product math helpers.
#include "../../libs/scenario/src/scenario_parallel_conflict.hpp"
#include "test_harness.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <random>
#include <set>
#include <vector>

using namespace vehicle_sil::scenario::parallel_conflict;

namespace {

constexpr std::int64_t kMs = 1'000'000LL;
constexpr std::int64_t kInt64Max = std::numeric_limits<std::int64_t>::max();
constexpr std::int64_t kInt64Min = std::numeric_limits<std::int64_t>::min();

// Independent test-only reflection oracle: step forward until divisible by period.
std::int64_t oracle_tick(std::int64_t t, std::int64_t period, std::int64_t step = 1)
{
    while (t % period != 0)
    {
        t += step;
    }
    return t;
}

// Explicit reflected point set for small spans.
std::set<std::int64_t> oracle_reflected_set(const Span& s, std::int64_t origin)
{
    std::set<std::int64_t> pts;
    for (std::int64_t t = s.start_ns; t <= s.end_ns; ++t)
    {
        pts.insert(oracle_tick(origin + t, s.period_ns));
    }
    return pts;
}

// Independent lattice oracle over all reachable phases z = (o + k*q) mod p.
Verdict oracle_pair(const Span& a, const Span& b, std::int64_t o, std::int64_t q, std::int64_t step = 1)
{
    if (a.canonical_io != b.canonical_io || a.branch == b.branch)
    {
        return Verdict::Safe;
    }
    const std::int64_t p = a.period_ns;
    const std::int64_t start_z = o % p;
    std::int64_t z = start_z;
    std::int64_t hits = 0;
    std::int64_t count = 0;
    do
    {
        ++count;
        const std::int64_t a_lo = oracle_tick(z + a.start_ns, p, step);
        const std::int64_t a_hi = oracle_tick(z + a.end_ns, p, step);
        const std::int64_t b_lo = oracle_tick(z + b.start_ns, p, step);
        const std::int64_t b_hi = oracle_tick(z + b.end_ns, p, step);
        if (std::max(a_lo, b_lo) <= std::min(a_hi, b_hi))
        {
            ++hits;
        }
        z = (z + (q % p)) % p;
    } while (z != start_z);

    if (hits == 0)
    {
        return Verdict::Safe;
    }
    return hits == count ? Verdict::Certain : Verdict::Possible;
}

// Explicit point-by-point oracle for small intervals (validates closed-interval reflection assumption itself).
Verdict oracle_pair_explicit_points(std::int64_t p, std::int64_t o, std::int64_t q, std::int64_t b, std::int64_t next)
{
    const Span s0{0, 0, 0, b, p, 0};
    const Span s1{0, 1, next, next, p, 1};
    const std::int64_t start_z = o % p;
    std::int64_t z = start_z;
    std::int64_t hits = 0;
    std::int64_t count = 0;
    do
    {
        ++count;
        const std::set<std::int64_t> p0 = oracle_reflected_set(s0, z);
        const std::int64_t p1 = oracle_tick(z + s1.start_ns, p);
        if (p0.count(p1) != 0)
        {
            ++hits;
        }
        z = (z + (q % p)) % p;
    } while (z != start_z);

    if (hits == 0)
    {
        return Verdict::Safe;
    }
    return hits == count ? Verdict::Certain : Verdict::Possible;
}

// Independent uint64_t reference for (-o - b) mod g.
std::int64_t oracle_slack(std::int64_t g, std::int64_t o, std::int64_t b)
{
    const std::uint64_t ug = static_cast<std::uint64_t>(g);
    const std::int64_t ro = o % g;
    const std::int64_t rb = b % g;
    const std::uint64_t uo = static_cast<std::uint64_t>(ro < 0 ? ro + g : ro);
    const std::uint64_t ub = static_cast<std::uint64_t>(rb < 0 ? rb + g : rb);
    return static_cast<std::int64_t>(((ug - uo) + (ug - ub)) % ug);
}

} // namespace

TEST_CASE(scenario_parallel_conflict_checked_arithmetic_and_reflect)
{
    constexpr std::int64_t kMaxMillis = 1'000'000'000'000LL;
    CHECK_EQ(kMaxNanos, kMaxMillis * kMs);

    // Addition boundaries and rejection.
    CHECK(checked_add(0, 0, kMaxNanos) == 0);
    CHECK(checked_add(kMaxNanos - 1, 1, kMaxNanos) == kMaxNanos);
    CHECK(!checked_add(kMaxNanos, 1, kMaxNanos).has_value());
    CHECK(!checked_add(kMaxMillis, 1, kMaxMillis).has_value());
    CHECK(!checked_add(1, kInt64Max, kInt64Max).has_value());
    CHECK(!checked_add(-1, 0, kMaxNanos).has_value());
    CHECK(!checked_add(0, -1, kMaxNanos).has_value());
    CHECK(!checked_add(0, 0, -1).has_value());

    // Multiplication boundaries and rejection.
    CHECK(checked_mul(0, kInt64Max, kMaxNanos) == 0);
    CHECK(checked_mul(kInt64Max, 0, kMaxNanos) == 0);
    CHECK(checked_mul(kMaxMillis, kMs, kMaxNanos) == kMaxNanos);
    CHECK(!checked_mul(kMaxMillis / 2 + 1, 2, kMaxMillis).has_value());
    CHECK(!checked_mul(kInt64Max / kMs + 1, kMs, kInt64Max).has_value());
    CHECK(!checked_mul(-1, 2, kMaxNanos).has_value());
    CHECK(!checked_mul(2, -1, kMaxNanos).has_value());
    CHECK(!checked_mul(1, 1, -1).has_value());

    // Reflection without t + period - 1 overflow.
    CHECK(checked_reflect(0, 10, kMaxNanos) == 0);
    CHECK(checked_reflect(1, 10, kMaxNanos) == 10);
    CHECK(checked_reflect(2, 10, kMaxNanos) == 10);
    CHECK(checked_reflect(10, 10, kMaxNanos) == 10);
    CHECK(checked_reflect(11, 10, kMaxNanos) == 20);
    CHECK(checked_reflect(kMaxMillis, 10, kMaxMillis) == kMaxMillis);
    CHECK(!checked_reflect(kMaxMillis, 3, kMaxMillis).has_value()); // M + 2 > M
    CHECK(checked_reflect(kMaxNanos, 10 * kMs, kMaxNanos) == kMaxNanos);
    CHECK(!checked_reflect(kMaxNanos, 3 * kMs, kMaxNanos).has_value());
    CHECK(!checked_reflect(kMaxNanos, 3, kMaxNanos).has_value());
    CHECK(checked_reflect(kInt64Max, kInt64Max, kInt64Max) == kInt64Max);
    CHECK(checked_reflect(kInt64Max - 1, kInt64Max, kInt64Max) == kInt64Max);
    CHECK(!checked_reflect(kInt64Max, 2, kInt64Max).has_value());
    CHECK(!checked_reflect(-1, 10, kMaxNanos).has_value());
    CHECK(!checked_reflect(0, 0, kMaxNanos).has_value());
    CHECK(!checked_reflect(0, -5, kMaxNanos).has_value());
    CHECK(!checked_reflect(0, 10, -1).has_value());

    // Sub-ms ns periods.
    CHECK(checked_reflect(1, 100, kMaxNanos) == 100);
    CHECK(checked_reflect(100, 100, kMaxNanos) == 100);
    CHECK(checked_reflect(101, 250, kMaxNanos) == 250);
}

TEST_CASE(scenario_parallel_conflict_phase_slack_and_extremes)
{
    CHECK_EQ(phase_slack(0, 0, 0), std::int64_t{0});
    CHECK_EQ(phase_slack(-5, 1, 2), std::int64_t{0});
    CHECK_EQ(phase_slack(1, 123, 456), std::int64_t{0});

    // Exhaustive small grid including negative o/b edge values.
    for (std::int64_t g = 1; g <= 13; ++g)
    {
        for (std::int64_t o = -13; o <= 13; ++o)
        {
            for (std::int64_t b = -13; b <= 13; ++b)
            {
                CHECK_EQ(phase_slack(g, o, b), oracle_slack(g, o, b));
            }
        }
    }

    // Wide 64-bit pseudo-random check including values near INT64_MAX.
    std::mt19937_64 rng(712);
    for (int i = 0; i < 10000; ++i)
    {
        const std::int64_t g = 1 + static_cast<std::int64_t>(rng() % static_cast<std::uint64_t>(kInt64Max));
        const std::int64_t o = static_cast<std::int64_t>(rng() % static_cast<std::uint64_t>(kInt64Max));
        const std::int64_t b = static_cast<std::int64_t>(rng() % static_cast<std::uint64_t>(kInt64Max));
        CHECK_EQ(phase_slack(g, o, b), oracle_slack(g, o, b));
    }
    CHECK_EQ(phase_slack(kInt64Max, kInt64Max - 1, kInt64Max - 1), std::int64_t{2});
    CHECK_EQ(phase_slack(kInt64Max, kInt64Min, 0), std::int64_t{1});

    // classify_pair extremes at INT64_MAX.
    CHECK(classify_pair(kInt64Max, kInt64Max - 1, 0, kInt64Max - 1, kInt64Max) == Verdict::Certain);
    CHECK(classify_pair(kInt64Max, 0, 1, 0, kInt64Max) == Verdict::Safe);
    CHECK(classify_pair(kInt64Max, 0, 1, 0, kInt64Max - 1) == Verdict::Possible);

    // Invalid parameters return nullopt.
    CHECK(!classify_pair(0, 0, 0, 0, 0).has_value());
    CHECK(!classify_pair(-1, 0, 0, 0, 0).has_value());
    CHECK(!classify_pair(10, -1, 0, 0, 0).has_value());
    CHECK(!classify_pair(10, 0, -1, 0, 0).has_value());
    CHECK(!classify_pair(10, 0, 0, -1, 0).has_value());
    CHECK(!classify_pair(10, 0, 0, 0, -1).has_value());
}

TEST_CASE(scenario_parallel_conflict_acceptance_examples)
{
    // 1. P=10 ms, 501 ms vs 509 ms: G=0 -> Certain (apply=510 ms, suggest=511 ms).
    {
        const std::vector<Span> spans{
            {0, 0, 501 * kMs, 501 * kMs, 10 * kMs, 10},
            {0, 1, 509 * kMs, 509 * kMs, 10 * kMs, 20},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK_EQ(r.hits[0].first_item, std::size_t{10});
        CHECK_EQ(r.hits[0].second_item, std::size_t{20});
        CHECK(r.hits[0].common_apply_ns == 510 * kMs);
        CHECK(r.hits[0].suggested_next_start_ns == 511 * kMs);
    }

    // 2. Same 501 ms vs 509 ms with G=5 ms -> 506->510 and 514->520 -> Safe.
    {
        const std::vector<Span> spans{
            {0, 0, 501 * kMs, 501 * kMs, 10 * kMs, 10},
            {0, 1, 509 * kMs, 509 * kMs, 10 * kMs, 20},
        };
        const ScanResult r = scan_parent_conflicts(spans, 5 * kMs, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
        CHECK(checked_reflect(506 * kMs, 10 * kMs) == 510 * kMs);
        CHECK(checked_reflect(514 * kMs, 10 * kMs) == 520 * kMs);
    }

    // 3. Ramp [0, 1000 ms] vs other-branch 1000 ms (Certain) vs 1010 ms (Safe).
    {
        const std::vector<Span> conflict{
            {0, 0, 0, 1000 * kMs, 10 * kMs, 1},
            {0, 1, 1000 * kMs, 1000 * kMs, 10 * kMs, 2},
        };
        const ScanResult r = scan_parent_conflicts(conflict, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK(r.hits[0].common_apply_ns == 1000 * kMs);
        CHECK(r.hits[0].suggested_next_start_ns == 1001 * kMs);

        const std::vector<Span> safe{
            {0, 0, 0, 1000 * kMs, 10 * kMs, 1},
            {0, 1, 1010 * kMs, 1010 * kMs, 10 * kMs, 2},
        };
        const ScanResult rSafe = scan_parent_conflicts(safe, 0, 0);
        CHECK(rSafe.error == ScanResult::Error::None);
        CHECK(rSafe.hits.empty());
    }

    // 4. Ramp [0, 1000 ms] vs other-branch interior point 500 ms -> suggested offset is strictly past ramp end (1001 ms).
    {
        const std::vector<Span> spans{
            {0, 0, 0, 1000 * kMs, 10 * kMs, 1},
            {0, 1, 500 * kMs, 500 * kMs, 10 * kMs, 2},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK(r.hits[0].common_apply_ns == 500 * kMs);
        CHECK(r.hits[0].suggested_next_start_ns == 1001 * kMs);
    }

    // 5. Phase-dependent case: P=20, Q=5, 0 vs 11 -> Possible (no fixed common_apply/suggestion).
    {
        const std::vector<Span> spans{
            {0, 0, 0, 0, 20 * kMs, 1},
            {0, 1, 11 * kMs, 11 * kMs, 20 * kMs, 2},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 5 * kMs);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Possible);
        CHECK(!r.hits[0].common_apply_ns.has_value());
        CHECK(!r.hits[0].suggested_next_start_ns.has_value());

        const ScanResult r10 = scan_parent_conflicts(spans, 10 * kMs, 5 * kMs);
        CHECK(r10.error == ScanResult::Error::None);
        CHECK_EQ(r10.hits.size(), std::size_t{1});
        CHECK(r10.hits[0].verdict == Verdict::Possible);

        CHECK(classify_pair(20, 0, 5, 0, 16) == Verdict::Safe);
    }

    // 6. Same-branch consecutive and overlapping spans are Safe.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 100 * kMs, 10 * kMs, 1},
            {0, 0, 50 * kMs, 150 * kMs, 10 * kMs, 2},
            {0, 0, 150 * kMs, 200 * kMs, 10 * kMs, 3},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
    }

    // 7. Different canonical I/Os with identical period and overlapping times are Safe.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 1000, 10, 0},
            {1, 0, 0, 3000, 10, 1},
            {2, 1, 500, 500, 10, 2},
            {0, 1, 1500, 1500, 10, 3},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
    }

    // 8. Sub-ms ns: 1 ns and 2 ns with P=10 ns both reflect to 10 ns.
    {
        const std::vector<Span> spans{
            {0, 0, 1, 1, 10, 1},
            {0, 1, 2, 2, 10, 2},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK(r.hits[0].common_apply_ns == std::int64_t{10});
        CHECK(r.hits[0].suggested_next_start_ns == kMs);
    }

    // 9. suggested_next_start_ns stays empty when suggestion or its reflection would exceed cap_ns.
    {
        const std::vector<Span> overCap{
            {0, 0, 995 * kMs, 995 * kMs, 10 * kMs, 1},
            {0, 1, 996 * kMs, 996 * kMs, 10 * kMs, 2},
        };
        const ScanResult r1 = scan_parent_conflicts(overCap, 0, 0, 1000 * kMs);
        CHECK(r1.error == ScanResult::Error::None);
        CHECK_EQ(r1.hits.size(), std::size_t{1});
        CHECK(r1.hits[0].common_apply_ns == 1000 * kMs);
        CHECK(!r1.hits[0].suggested_next_start_ns.has_value());

        const std::vector<Span> reflectOverCap{
            {0, 0, 998 * kMs, 998 * kMs, 3 * kMs, 1},
            {0, 1, 998 * kMs, 998 * kMs, 3 * kMs, 2},
        };
        const ScanResult r2 = scan_parent_conflicts(reflectOverCap, 0, 0, 1000 * kMs);
        CHECK(r2.error == ScanResult::Error::None);
        CHECK_EQ(r2.hits.size(), std::size_t{1});
        CHECK(r2.hits[0].common_apply_ns == 999 * kMs);
        CHECK(!r2.hits[0].suggested_next_start_ns.has_value());
    }
}

TEST_CASE(scenario_parallel_conflict_top2_branch_eviction)
{
    // Two consecutive long spans on branch 0 must NOT evict branch 1's max-end span,
    // and shorter later spans on branch 0 must NOT overwrite branch 0's longer max-end.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 100, 10, 1},
            {0, 1, 5, 90, 10, 2},
            {0, 0, 10, 50, 10, 3},
            {0, 0, 15, 20, 10, 4},
            {0, 2, 95, 95, 10, 5}, // Must compare against branch 0's 100 (item 1), not branch 1's 90.
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.size() < spans.size());
        CHECK(!r.hits.empty());
        // Last hit is (item 1, item 5): branch 0 [0,100] vs branch 2 [95,95].
        const ConflictHit& last = r.hits.back();
        CHECK(last.verdict == Verdict::Certain);
        CHECK_EQ(last.first_item, std::size_t{1});
        CHECK_EQ(last.second_item, std::size_t{5});
        CHECK(last.common_apply_ns == std::int64_t{100});
    }

    // In-place update of the second-best branch (branch 1 moves from end=10 to end=15 while branch 0 stays at 20).
    {
        const std::vector<Span> spans{
            {0, 0, 0, 20, 5, 1},
            {0, 1, 0, 10, 5, 2},
            {0, 1, 5, 15, 5, 3},
            {0, 0, 14, 14, 5, 4}, // Against branch 1 -> must hit item 3 (end=15), Certain.
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        const ConflictHit& last = r.hits.back();
        CHECK(last.verdict == Verdict::Certain);
        CHECK_EQ(last.first_item, std::size_t{3});
        CHECK_EQ(last.second_item, std::size_t{4});
    }

    // Input order must not change result: shuffled version produces identical sorted hits.
    {
        const std::vector<Span> sorted_in{
            {0, 0, 0, 30, 10, 1},
            {0, 2, 25, 80, 10, 3}, // Certain vs branch 0 (item 1)
            {0, 1, 40, 40, 10, 2}, // Certain vs branch 2 (item 3, end=80)
            {0, 1, 75, 75, 10, 4}, // Certain vs branch 2 (item 3, end=80)
        };
        std::vector<Span> reversed_in(sorted_in.rbegin(), sorted_in.rend());
        const ScanResult a = scan_parent_conflicts(sorted_in, 0, 0);
        const ScanResult b = scan_parent_conflicts(reversed_in, 0, 0);
        CHECK(a.error == ScanResult::Error::None);
        CHECK(b.error == ScanResult::Error::None);
        CHECK_EQ(a.hits.size(), b.hits.size());
        CHECK_EQ(a.hits.size(), std::size_t{3});
        CHECK_EQ(a.hits[0].first_item, std::size_t{1});
        CHECK_EQ(a.hits[0].second_item, std::size_t{3});
        CHECK_EQ(a.hits[1].first_item, std::size_t{3});
        CHECK_EQ(a.hits[1].second_item, std::size_t{2});
        CHECK_EQ(a.hits[2].first_item, std::size_t{3});
        CHECK_EQ(a.hits[2].second_item, std::size_t{4});
        for (std::size_t i = 0; i < a.hits.size(); ++i)
        {
            CHECK(a.hits[i].verdict == b.hits[i].verdict);
            CHECK_EQ(a.hits[i].first_item, b.hits[i].first_item);
            CHECK_EQ(a.hits[i].second_item, b.hits[i].second_item);
            CHECK(a.hits[i].common_apply_ns == b.hits[i].common_apply_ns);
            CHECK(a.hits[i].suggested_next_start_ns == b.hits[i].suggested_next_start_ns);
        }
    }
}

TEST_CASE(scenario_parallel_conflict_bruteforce_classify_oracle)
{
    // Exhaustive explicit point-set check for small periods.
    for (std::int64_t p = 1; p <= 8; ++p)
    {
        for (std::int64_t q = 0; q <= 8; ++q)
        {
            for (std::int64_t o = 0; o < p; ++o)
            {
                for (std::int64_t b = 0; b <= 8; ++b)
                {
                    for (std::int64_t next = 0; next <= 16; ++next)
                    {
                        const std::optional<Verdict> got = classify_pair(p, o, q, b, next);
                        CHECK(got.has_value());
                        CHECK(*got == oracle_pair_explicit_points(p, o, q, b, next));
                    }
                }
            }
        }
    }

    // Full requested parameter domain: P in 1..25, Q in 0..25, o in 0..25, b in 0..40, next in 0..40.
    // Exhaustively test every (P, Q) across representative origins and offsets, plus 100k random points.
    for (std::int64_t p = 1; p <= 25; ++p)
    {
        for (std::int64_t q = 0; q <= 25; ++q)
        {
            for (std::int64_t o : {std::int64_t{0}, std::int64_t{1}, p - 1, std::int64_t{25}})
            {
                for (std::int64_t next = 0; next <= 40; ++next)
                {
                    const Span a{0, 0, 0, 0, p, 0};
                    const Span bSpan{0, 1, next, next, p, 1};
                    const std::optional<Verdict> got = classify_pair(p, o, q, 0, next);
                    CHECK(got.has_value());
                    CHECK(*got == oracle_pair(a, bSpan, o, q));
                }
            }
        }
    }

    std::mt19937_64 rng(4242);
    for (int i = 0; i < 100000; ++i)
    {
        const std::int64_t p = 1 + static_cast<std::int64_t>(rng() % 25);
        const std::int64_t q = static_cast<std::int64_t>(rng() % 26);
        const std::int64_t o = static_cast<std::int64_t>(rng() % 26);
        const std::int64_t b = static_cast<std::int64_t>(rng() % 41);
        const std::int64_t next = static_cast<std::int64_t>(rng() % 41);
        const Span a{0, 0, 0, b, p, 0};
        const Span bSpan{0, 1, next, next, p, 1};
        const std::optional<Verdict> got = classify_pair(p, o, q, b, next);
        CHECK(got.has_value());
        CHECK(*got == oracle_pair(a, bSpan, o, q));
    }
}

TEST_CASE(scenario_parallel_conflict_bruteforce_scan_oracle)
{
    // Exhaustive 3-span groups across 3 branches, start in 0..2, end in start..2, P in 1..3, Q in 0..3.
    std::vector<Span> choices;
    for (std::size_t branch = 0; branch < 3; ++branch)
    {
        for (std::int64_t s = 0; s <= 2; ++s)
        {
            for (std::int64_t e = s; e <= 2; ++e)
            {
                choices.push_back({0, branch, s, e, 1, 0});
            }
        }
    }

    for (const Span& a : choices)
    {
        for (const Span& b : choices)
        {
            for (const Span& c : choices)
            {
                std::vector<Span> v{a, b, c};
                for (std::size_t i = 0; i < v.size(); ++i)
                {
                    v[i].item_id = i;
                }
                for (std::int64_t p = 1; p <= 3; ++p)
                {
                    for (Span& s : v)
                    {
                        s.period_ns = p;
                    }
                    for (std::int64_t q = 0; q <= 3; ++q)
                    {
                        for (std::int64_t o = 0; o < p; ++o)
                        {
                            bool any_conflict = false;
                            for (std::size_t i = 0; i < v.size(); ++i)
                            {
                                for (std::size_t j = 0; j < i; ++j)
                                {
                                    if (oracle_pair(v[i], v[j], o, q) != Verdict::Safe)
                                    {
                                        any_conflict = true;
                                    }
                                }
                            }
                            const ScanResult res = scan_parent_conflicts(v, o, q);
                            CHECK(res.error == ScanResult::Error::None);
                            CHECK((!res.hits.empty()) == any_conflict);
                            CHECK(res.hits.size() < v.size());
                            for (const ConflictHit& h : res.hits)
                            {
                                const Span& s1 = v.at(h.first_item);
                                const Span& s2 = v.at(h.second_item);
                                CHECK(oracle_pair(s1, s2, o, q) == h.verdict);
                                if (q == 0 && h.verdict == Verdict::Certain)
                                {
                                    CHECK(h.common_apply_ns.has_value());
                                    const std::int64_t lo1 = oracle_tick(o + s1.start_ns, p);
                                    const std::int64_t hi1 = oracle_tick(o + s1.end_ns, p);
                                    const std::int64_t lo2 = oracle_tick(o + s2.start_ns, p);
                                    const std::int64_t hi2 = oracle_tick(o + s2.end_ns, p);
                                    // Earliest common reflected apply time is max(lo1, lo2).
                                    CHECK(*h.common_apply_ns == std::max(lo1, lo2));
                                    CHECK(*h.common_apply_ns <= std::min(hi1, hi2));
                                    if (h.suggested_next_start_ns.has_value())
                                    {
                                        CHECK(*h.suggested_next_start_ns % kMs == 0);
                                        CHECK(oracle_tick(o + *h.suggested_next_start_ns, p) > hi1);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Randomized larger multi-I/O, multi-branch groups (whole-ms and ns).
    std::mt19937_64 rng(9001);
    for (int trial = 0; trial < 5000; ++trial)
    {
        const bool use_ms = (trial % 2 == 0);
        const std::int64_t scale = use_ms ? kMs : 1;
        const std::size_t n = 2 + static_cast<std::size_t>(rng() % 6);
        const std::size_t n_branches = 1 + static_cast<std::size_t>(rng() % 4);
        const std::int64_t p0 = (1 + static_cast<std::int64_t>(rng() % 12)) * scale;
        const std::int64_t p1 = (1 + static_cast<std::int64_t>(rng() % 12)) * scale;
        const std::int64_t q = static_cast<std::int64_t>(rng() % 13) * scale;
        const std::int64_t o = static_cast<std::int64_t>(rng() % 20) * scale;

        std::vector<Span> v;
        v.reserve(n);
        for (std::size_t i = 0; i < n; ++i)
        {
            const std::size_t io = static_cast<std::size_t>(rng() % 2);
            const std::size_t branch = static_cast<std::size_t>(rng() % n_branches);
            const std::int64_t s = static_cast<std::int64_t>(rng() % 25) * scale;
            const std::int64_t e = s + static_cast<std::int64_t>(rng() % 15) * scale;
            v.push_back({io, branch, s, e, io == 0 ? p0 : p1, i});
        }

        bool any_conflict = false;
        for (std::size_t i = 0; i < n; ++i)
        {
            for (std::size_t j = 0; j < i; ++j)
            {
                if (oracle_pair(v[i], v[j], o, q, scale) != Verdict::Safe)
                {
                    any_conflict = true;
                }
            }
        }
        const ScanResult res = scan_parent_conflicts(v, o, q);
        CHECK(res.error == ScanResult::Error::None);
        CHECK((!res.hits.empty()) == any_conflict);
        CHECK(res.hits.size() < n);
        for (const ConflictHit& h : res.hits)
        {
            const Span& s1 = v.at(h.first_item);
            const Span& s2 = v.at(h.second_item);
            CHECK(oracle_pair(s1, s2, o, q, scale) == h.verdict);
            if (q == 0 && h.verdict == Verdict::Certain)
            {
                const std::int64_t end_apply = oracle_tick(o + s1.end_ns, s1.period_ns, scale);
                CHECK(h.suggested_next_start_ns.has_value());
                CHECK(*h.suggested_next_start_ns % kMs == 0);
                CHECK(o + *h.suggested_next_start_ns > end_apply);
                CHECK(o + (*h.suggested_next_start_ns - kMs) <= end_apply);
            }
        }
    }
}

TEST_CASE(scenario_parallel_conflict_invalid_and_overflow)
{
    // Empty input is valid and safe.
    {
        const ScanResult r = scan_parent_conflicts({}, 0, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
    }

    // Negative origin, phase step, or cap.
    CHECK(scan_parent_conflicts({}, -1, 0).error == ScanResult::Error::InvalidInput);
    CHECK(scan_parent_conflicts({}, 0, -1).error == ScanResult::Error::InvalidInput);
    CHECK(scan_parent_conflicts({}, 0, 0, -1).error == ScanResult::Error::InvalidInput);

    // Negative start, start > end, period <= 0 report exact error_item.
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, -1, 0, 10, 42}}, 0, 0);
        CHECK(r.error == ScanResult::Error::InvalidInput);
        CHECK_EQ(r.error_item, std::size_t{42});
    }
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, 10, 9, 10, 43}}, 0, 0);
        CHECK(r.error == ScanResult::Error::InvalidInput);
        CHECK_EQ(r.error_item, std::size_t{43});
    }
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, 0, 0, 0, 44}}, 0, 0);
        CHECK(r.error == ScanResult::Error::InvalidInput);
        CHECK_EQ(r.error_item, std::size_t{44});
    }
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, 0, 0, -10, 45}}, 0, 0);
        CHECK(r.error == ScanResult::Error::InvalidInput);
        CHECK_EQ(r.error_item, std::size_t{45});
    }

    // Inconsistent period on same canonical I/O (even across branches and unsorted).
    {
        const std::vector<Span> spans{
            {1, 0, 10, 10, 5, 1},
            {1, 1, 0, 0, 6, 2},
        };
        const ScanResult r = scan_parent_conflicts(spans, 0, 0);
        CHECK(r.error == ScanResult::Error::InvalidInput);
        CHECK_EQ(r.error_item, std::size_t{1});
    }

    // Overflow on origin + end.
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, 0, 1, 1, 77}}, kInt64Max, 0, kInt64Max);
        CHECK(r.error == ScanResult::Error::Overflow);
        CHECK_EQ(r.error_item, std::size_t{77});
    }

    // Reflection overflow at M = 10^12 ms with P = 3 (reflects to M + 2).
    {
        const ScanResult r = scan_parent_conflicts({{0, 0, 0, 0, 3, 88}}, kMaxNanos, 0, kMaxNanos);
        CHECK(r.error == ScanResult::Error::Overflow);
        CHECK_EQ(r.error_item, std::size_t{88});

        const ScanResult r2 = scan_parent_conflicts({{0, 0, 0, 0, 2, 89}}, kInt64Max, 0, kInt64Max);
        CHECK(r2.error == ScanResult::Error::Overflow);
        CHECK_EQ(r2.error_item, std::size_t{89});
    }
}

TEST_CASE(scenario_parallel_conflict_first_step_reflection)
{
    // Independent brute-force oracle for f + n * P (n >= 0).
    const auto oracle_step = [](std::int64_t t, std::int64_t f, std::int64_t p) {
        if (t <= f)
        {
            return f;
        }
        std::int64_t cur = f;
        while (cur < t)
        {
            cur += p;
        }
        return cur;
    };

    // 1. Offset first_step=805ms, P=100ms, G=900ms: 0ms (900->905) vs 5ms (905->905) -> Certain!
    {
        const std::vector<Span> spans{
            {0, 0, 0, 0, 100 * kMs, 1, 805 * kMs},
            {0, 1, 5 * kMs, 5 * kMs, 100 * kMs, 2, 805 * kMs},
        };
        const ScanResult r = scan_parent_conflicts(spans, 900 * kMs, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK_EQ(r.hits[0].first_item, std::size_t{1});
        CHECK_EQ(r.hits[0].second_item, std::size_t{2});
        CHECK(r.hits[0].common_apply_ns == 905 * kMs);
        CHECK(r.hits[0].suggested_next_start_ns == 6 * kMs);
    }

    // 2. Non-conflicting with first_step=805ms: 0ms (900->905) vs 6ms (906->1005) -> Safe.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 0, 100 * kMs, 1, 805 * kMs},
            {0, 1, 6 * kMs, 6 * kMs, 100 * kMs, 2, 805 * kMs},
        };
        const ScanResult r = scan_parent_conflicts(spans, 900 * kMs, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
    }

    // 3. t < f collision: G=100ms, f=805ms, P=100ms, 0ms (100->805) vs 500ms (600->805) -> Certain.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 0, 100 * kMs, 1, 805 * kMs},
            {0, 1, 500 * kMs, 500 * kMs, 100 * kMs, 2, 805 * kMs},
        };
        const ScanResult r = scan_parent_conflicts(spans, 100 * kMs, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK_EQ(r.hits.size(), std::size_t{1});
        CHECK(r.hits[0].verdict == Verdict::Certain);
        CHECK(r.hits[0].common_apply_ns == 805 * kMs);
        CHECK(r.hits[0].suggested_next_start_ns == 706 * kMs);
    }

    // 4. t < f vs t = f + 1: G=100ms, f=805ms, P=100ms, 0ms (100->805) vs 706ms (806->905) -> Safe.
    {
        const std::vector<Span> spans{
            {0, 0, 0, 0, 100 * kMs, 1, 805 * kMs},
            {0, 1, 706 * kMs, 706 * kMs, 100 * kMs, 2, 805 * kMs},
        };
        const ScanResult r = scan_parent_conflicts(spans, 100 * kMs, 0);
        CHECK(r.error == ScanResult::Error::None);
        CHECK(r.hits.empty());
    }

    // 5. Validation errors and overflow with first_step_ns.
    {
        CHECK(scan_parent_conflicts({{0, 0, 0, 0, 10, 1, -1}}, 0, 0).error == ScanResult::Error::InvalidInput);
        CHECK(scan_parent_conflicts({{0, 0, 0, 0, 10, 2, 5}}, 0, 1).error == ScanResult::Error::InvalidInput);
        const std::vector<Span> mismatch{
            {0, 0, 0, 0, 10, 1, 5},
            {0, 1, 20, 20, 10, 2, 6},
        };
        CHECK(scan_parent_conflicts(mismatch, 0, 0).error == ScanResult::Error::InvalidInput);
        CHECK(scan_parent_conflicts({{0, 0, 0, 0, 100 * kMs, 3, 805 * kMs}}, kMaxNanos - 5 * kMs, 0, kMaxNanos).error ==
              ScanResult::Error::Overflow);
        CHECK(scan_parent_conflicts({{0, 0, 0, 0, 10, 4, 101}}, 0, 0, 100).error == ScanResult::Error::Overflow);
    }

    // 6. Randomized brute-force oracle across multiple I/Os with distinct first_step_ns values.
    std::mt19937_64 rng(20261227);
    for (int trial = 0; trial < 5000; ++trial)
    {
        const std::size_t n = 2 + static_cast<std::size_t>(rng() % 6);
        const std::size_t n_branches = 1 + static_cast<std::size_t>(rng() % 4);
        const std::int64_t p0 = 1 + static_cast<std::int64_t>(rng() % 12);
        const std::int64_t p1 = 1 + static_cast<std::int64_t>(rng() % 12);
        const std::int64_t f0 = static_cast<std::int64_t>(rng() % 25);
        const std::int64_t f1 = static_cast<std::int64_t>(rng() % 25);
        const std::int64_t o = static_cast<std::int64_t>(rng() % 25);

        std::vector<Span> v;
        v.reserve(n);
        for (std::size_t i = 0; i < n; ++i)
        {
            const std::size_t io = static_cast<std::size_t>(rng() % 2);
            const std::size_t branch = static_cast<std::size_t>(rng() % n_branches);
            const std::int64_t s = static_cast<std::int64_t>(rng() % 25);
            const std::int64_t e = s + static_cast<std::int64_t>(rng() % 15);
            v.push_back({io, branch, s, e, io == 0 ? p0 : p1, i, io == 0 ? f0 : f1});
        }

        const auto pair_collides = [&](const Span& a, const Span& b) {
            if (a.canonical_io != b.canonical_io || a.branch == b.branch)
            {
                return false;
            }
            const std::int64_t a_lo = oracle_step(o + a.start_ns, a.first_step_ns, a.period_ns);
            const std::int64_t a_hi = oracle_step(o + a.end_ns, a.first_step_ns, a.period_ns);
            const std::int64_t b_lo = oracle_step(o + b.start_ns, b.first_step_ns, b.period_ns);
            const std::int64_t b_hi = oracle_step(o + b.end_ns, b.first_step_ns, b.period_ns);
            return std::max(a_lo, b_lo) <= std::min(a_hi, b_hi);
        };

        bool any_conflict = false;
        for (std::size_t i = 0; i < n; ++i)
        {
            for (std::size_t j = 0; j < i; ++j)
            {
                if (pair_collides(v[i], v[j]))
                {
                    any_conflict = true;
                }
            }
        }
        const ScanResult res = scan_parent_conflicts(v, o, 0);
        CHECK(res.error == ScanResult::Error::None);
        CHECK((!res.hits.empty()) == any_conflict);
        for (const ConflictHit& h : res.hits)
        {
            const Span& s1 = v.at(h.first_item);
            const Span& s2 = v.at(h.second_item);
            CHECK(h.verdict == Verdict::Certain);
            CHECK(pair_collides(s1, s2));
            CHECK(h.common_apply_ns.has_value());
            const std::int64_t lo1 = oracle_step(o + s1.start_ns, s1.first_step_ns, s1.period_ns);
            const std::int64_t hi1 = oracle_step(o + s1.end_ns, s1.first_step_ns, s1.period_ns);
            const std::int64_t lo2 = oracle_step(o + s2.start_ns, s2.first_step_ns, s2.period_ns);
            const std::int64_t hi2 = oracle_step(o + s2.end_ns, s2.first_step_ns, s2.period_ns);
            CHECK(*h.common_apply_ns == std::max(lo1, lo2));
            CHECK(*h.common_apply_ns <= std::min(hi1, hi2));
            if (h.suggested_next_start_ns.has_value())
            {
                CHECK(*h.suggested_next_start_ns % kMs == 0);
                CHECK(oracle_step(o + *h.suggested_next_start_ns, s1.first_step_ns, s1.period_ns) > hi1);
            }
        }
    }
}
