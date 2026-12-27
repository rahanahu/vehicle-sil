// SPDX-License-Identifier: MIT
//
// Pure fixed-time parallel conflict & phase checker (B4 Design §3):
// checks cross-branch collisions on the same canonical real I/O using closed-interval
// reflection arithmetic, GCD phase slack, and O(V log V) top-2 distinct-branch tracking.
// Exception-free and SIL-Kit-free. Internal to libs/scenario.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <vector>

namespace vehicle_sil::scenario::parallel_conflict {

inline constexpr std::int64_t kMaxNanos = config::kMaxMillis * 1'000'000LL;

/// Overflow-safe non-negative integer addition (returns nullopt on negative args or sum > cap).
[[nodiscard]] std::optional<std::int64_t> checked_add(std::int64_t a, std::int64_t b,
                                                      std::int64_t cap = kMaxNanos) noexcept;

/// Overflow-safe non-negative integer multiplication (returns nullopt on negative args or product > cap).
[[nodiscard]] std::optional<std::int64_t> checked_mul(std::int64_t a, std::int64_t b,
                                                      std::int64_t cap = kMaxNanos) noexcept;

/// Smallest `first_step + n * period` (`n >= 0`) greater than or equal to `t`, checked against `cap`
/// (`t >= 0`, `first_step >= 0`, `period > 0`, `cap >= 0`). Returns `first_step` when `t <= first_step`.
[[nodiscard]] std::optional<std::int64_t> checked_step_at_or_after(std::int64_t t, std::int64_t first_step,
                                                                   std::int64_t period,
                                                                   std::int64_t cap = kMaxNanos) noexcept;

/// Smallest multiple of `period` >= `t` (no `t + period - 1` overflow), checked against `cap`.
[[nodiscard]] std::optional<std::int64_t> checked_reflect(std::int64_t t, std::int64_t period,
                                                          std::int64_t cap = kMaxNanos) noexcept;

enum class Verdict
{
    Safe,
    Possible, ///< Phase-dependent overlap (cannot prove disjoint for all phases o + k*q)
    Certain,  ///< Guaranteed overlap at every phase (or at fixed origin q == 0)
};

/// Non-negative residue `(-o - b) mod g` without signed negative modulo pitfalls (`g > 0, o >= 0, b >= 0`).
[[nodiscard]] std::int64_t phase_slack(std::int64_t g, std::int64_t o, std::int64_t b) noexcept;

/// Classifies two spans on the same canonical I/O with effective period `p` (> 0),
/// origin lattice `o + k*q` (`o >= 0, q >= 0`; `q == 0` means fixed origin `o`),
/// where the earlier span ends at relative offset `b >= 0` and the later starts at `next >= 0`.
[[nodiscard]] std::optional<Verdict> classify_pair(std::int64_t p, std::int64_t o, std::int64_t q,
                                                   std::int64_t b, std::int64_t next) noexcept;

/// One resolved write/motion span on a canonical real I/O inside a single `parallel` parent (all times in ns).
struct Span
{
    std::size_t canonical_io = 0;   ///< Canonical real I/O ID (unique per (participant, real source variable))
    std::size_t branch = 0;         ///< 0-based branch index within the parent
    std::int64_t start_ns = 0;      ///< Relative start offset from parent origin G (ns >= 0)
    std::int64_t end_ns = 0;        ///< Relative end offset from parent origin G (ns >= start_ns; == start_ns for set)
    std::int64_t period_ns = 0;     ///< Authoritative ECU step period P (ns > 0)
    std::size_t item_id = 0;        ///< Caller-owned index into span metadata (source location, call_stack, leaf)
    std::int64_t first_step_ns = 0; ///< Authoritative ECU first step time f (ns >= 0; 0 for static/parse-time scans)
};

struct ConflictHit
{
    Verdict verdict = Verdict::Safe;
    std::size_t first_item = 0;
    std::size_t second_item = 0;
    /// For fixed origin (`q == 0`) with `Certain`, common reflected apply time in ns (when representable).
    std::optional<std::int64_t> common_apply_ns{};
    /// For fixed origin (`q == 0`) with `Certain`, earliest safe relative start offset (ns) for `second_item`
    /// (first whole-millisecond boundary strictly after `A(origin + first.end_ns) - origin`, when representable).
    std::optional<std::int64_t> suggested_next_start_ns{};
};

struct ScanResult
{
    enum class Error
    {
        None,
        InvalidInput, ///< Negative time/origin/step/first_step, start > end, period <= 0, phase_step > 0 with first_step > 0, or inconsistent period/first_step for same I/O
        Overflow,     ///< origin + end or reflected apply time exceeds cap_ns
    };
    Error error = Error::None;
    std::size_t error_item = 0; ///< item_id that triggered InvalidInput or Overflow
    std::vector<ConflictHit> hits{};
};

/// Scans all spans of one `parallel` parent for cross-branch collisions on the same canonical I/O.
/// Uses O(V log V) sort + top-2 distinct-branch maximum-end tracking (Design §3.2).
/// Reports detected conflicting pairs without emitting all O(n^2) combinations.
[[nodiscard]] ScanResult scan_parent_conflicts(std::vector<Span> spans, std::int64_t origin_offset_ns,
                                               std::int64_t phase_step_ns,
                                               std::int64_t cap_ns = kMaxNanos);

} // namespace vehicle_sil::scenario::parallel_conflict
