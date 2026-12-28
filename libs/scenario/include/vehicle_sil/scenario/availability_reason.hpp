// SPDX-License-Identifier: MIT
#pragma once

namespace vehicle_sil::scenario {

/// Why the availability clause (or simultaneous observation) of a failed condition did not hold.
enum class AvailabilityReason
{
    Mismatch,
    NotReported,
    NoSampleYet,
    NoSampleInWindow,
    NoValueSinceAvailability,
    Disconnected,
};
/// "mismatch", "not_reported", "no_sample_yet", "no_sample_in_window",
/// "no_value_since_availability", "disconnected".
[[nodiscard]] const char* availability_reason_name(AvailabilityReason reason);

} // namespace vehicle_sil::scenario
