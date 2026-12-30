// SPDX-License-Identifier: MIT
#pragma once

namespace vehicle_sil::scenario {

/// Single-step consecutive-sample transition operator for a scenario condition (`{ transition: ... }`).
enum class Transition
{
    Changed, ///< curr != prev (any variable type; finite values only)
    Rising,  ///< prev == false && curr == true (bool variables only)
    Falling, ///< prev == true && curr == false (bool variables only)
};
/// "changed", "rising", "falling".
[[nodiscard]] const char* transition_name(Transition transition);

/// Why a previous-sample transition condition did not hold at an evaluation point.
enum class TransitionReason
{
    Mismatch,          ///< valid consecutive pair arrived, but transition predicate was false
    NoPriorSample,     ///< no prior sample exists yet in this generation (e.g. first sample)
    NoNewSampleAtTime, ///< no new real sample from this ECU arrived at the required watch time
    GenerationReset,   ///< prior history invalidated by ECU stop/restart/reconnect or sequence reset
    SequenceGap,       ///< consecutive sequence broken (seq gap, off-grid step jump, or seq == 0)
    Disconnected,      ///< target participant is disconnected / unavailable
    NonFinite,         ///< previous or current sample value is NaN or Inf
};
/// "mismatch", "no_prior_sample", "no_new_sample_at_time", "generation_reset",
/// "sequence_gap", "disconnected", "non_finite".
[[nodiscard]] const char* transition_reason_name(TransitionReason reason);

} // namespace vehicle_sil::scenario
