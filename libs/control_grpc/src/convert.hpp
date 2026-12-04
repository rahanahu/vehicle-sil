// SPDX-License-Identifier: MIT
//
// Conversions between the control types and the Control API v1 messages (internal).
#pragma once

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_grpc/simulation_monitor.hpp"
#include "vehicle_sil/control/v1/control.pb.h"
#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/ecu/monitor_names.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string_view>

namespace vehicle_sil::control_grpc::detail {

namespace v1 = vehicle_sil::control::v1;
using namespace vehicle_sil::control;

inline std::int64_t ns_of(SimTime t)
{
    return std::chrono::duration_cast<std::chrono::nanoseconds>(t.time_since_epoch()).count();
}

inline SimTime time_of(std::int64_t ns)
{
    return SimTime{} + std::chrono::nanoseconds(ns);
}

inline void to_proto(const Value& in, v1::Value& out)
{
    if (const auto* b = std::get_if<bool>(&in))
    {
        out.set_b(*b);
    }
    else if (const auto* i = std::get_if<std::int64_t>(&in))
    {
        out.set_i(*i);
    }
    else
    {
        out.set_d(std::get<double>(in));
    }
}

/// @returns false for an empty value.
inline bool from_proto(const v1::Value& in, Value& out)
{
    switch (in.kind_case())
    {
    case v1::Value::kB:
        out = in.b();
        return true;
    case v1::Value::kI:
        out = static_cast<std::int64_t>(in.i());
        return true;
    case v1::Value::kD:
        out = in.d();
        return true;
    default:
        return false;
    }
}

// The wire enums follow the C++ enums (shifted by the UNSPECIFIED value 0 where noted).
static_assert(static_cast<int>(TargetStatus::Unknown) + 1 == v1::TARGET_STATUS_UNKNOWN);
static_assert(static_cast<int>(TargetStatus::Sent) + 1 == v1::TARGET_STATUS_SENT);
static_assert(static_cast<int>(ValueType::Enum) + 1 == v1::VALUE_TYPE_ENUM);
static_assert(static_cast<int>(Causality::Parameter) + 1 == v1::CAUSALITY_PARAMETER);
static_assert(static_cast<int>(EventLevel::Error) + 1 == v1::EVENT_LEVEL_ERROR);

/// A variable that vehicle-sil gives an ECU, not one its application declared: its name starts
/// with "ecu." (every ECU's, such as "ecu.connected"; is_builtin_variable()) or one of the
/// reserved monitoring prefixes in monitor_names::kReservedPrefixes ("peer.", "j1939.", "can.",
/// "lin.", "eth."). The one place that decides VariableInfo.builtin.
inline bool builtin_variable(std::string_view name) noexcept
{
    return is_builtin_variable(name) || monitor_names::reserved_prefix(name) != nullptr;
}

/// The one place that maps control::Availability to the wire enum (UNSPECIFIED is never sent
/// for a state).
inline v1::Availability to_proto(Availability in) noexcept
{
    switch (in)
    {
    case Availability::Unknown:
        return v1::AVAILABILITY_UNKNOWN;
    case Availability::Active:
        return v1::AVAILABILITY_ACTIVE;
    case Availability::Inactive:
        return v1::AVAILABILITY_INACTIVE;
    }
    return v1::AVAILABILITY_UNSPECIFIED;
}

inline void to_proto(const AvailabilityUpdate& in, v1::PeerAvailability& out)
{
    out.set_peer(in.peer);
    out.set_incarnation(in.incarnation);
    for (const auto state : in.states)
    {
        out.add_states(to_proto(state));
    }
}

inline void to_proto(const VariableInfo& in, v1::VariableInfo& out)
{
    out.set_name(in.name);
    out.set_builtin(builtin_variable(in.name));
    out.set_type(static_cast<v1::ValueType>(static_cast<int>(in.type) + 1));
    out.set_causality(static_cast<v1::Causality>(static_cast<int>(in.causality) + 1));
    out.set_unit(in.unit);
    if (in.min)
    {
        out.set_min(*in.min);
    }
    if (in.max)
    {
        out.set_max(*in.max);
    }
    if (in.step)
    {
        out.set_step(*in.step);
    }
    out.set_description(in.description);
    if (in.availability)
    {
        out.set_availability(to_proto(*in.availability));
    }
    for (const auto& item : in.items)
    {
        auto* e = out.add_items();
        e->set_name(item.name);
        e->set_value(item.value);
    }
}

inline void to_proto(const Snapshot& in, v1::Snapshot& out)
{
    out.set_time_ns(ns_of(in.time));
    out.set_sequence(in.sequence);
    for (const auto& v : in.values)
    {
        to_proto(v, *out.add_values());
    }
}

inline void to_proto(const Event& in, v1::Event& out)
{
    out.set_time_ns(ns_of(in.time));
    out.set_level(static_cast<v1::EventLevel>(static_cast<int>(in.level) + 1));
    out.set_text(in.text);
}

inline LatePolicy late_of(v1::LatePolicy p)
{
    return p == v1::LATE_POLICY_APPLY_NEXT ? LatePolicy::ApplyNext : LatePolicy::Reject;
}

/// A peer of the hub: it has (or had) an agent.
inline void to_proto(const PeerInfo& in, v1::PeerInfo& out)
{
    out.set_participant(in.participant);
    out.set_has_agent(true);
    out.set_incarnation(in.incarnation);
    out.set_connected(in.connected);
    for (std::size_t i = 0; i < in.schema.size(); ++i)
    {
        auto* v = out.add_schema();
        to_proto(in.schema[i], *v);
        if (i < in.sources.size())
        {
            v->set_source(in.sources[i]);
        }
    }
    out.set_virtual_time(in.virtual_time);
    out.set_step_ns(in.step.count());
    out.set_sample_period_ns(in.sample_period.count());
}

inline void to_proto(const OperationRequest& in, v1::WriteRequest& out)
{
    for (const auto& w : in.writes)
    {
        auto* pw = out.add_writes();
        pw->set_peer(w.peer);
        pw->set_name(w.name);
        if (w.value)
        {
            to_proto(*w.value, *pw->mutable_value());
        }
        if (w.item)
        {
            pw->set_item(*w.item);
        }
    }
    if (in.at)
    {
        out.set_at_ns(ns_of(*in.at));
    }
    out.set_late(in.late == LatePolicy::ApplyNext ? v1::LATE_POLICY_APPLY_NEXT : v1::LATE_POLICY_REJECT);
}

/// A client's Write (without the client's name). @returns false if a write sets both value and
/// item, sets neither, or has an empty value.
inline bool from_proto(const v1::WriteRequest& in, OperationRequest& out, std::string* error = nullptr)
{
    for (const auto& w : in.writes())
    {
        const bool has_value = w.has_value();
        const bool has_item = w.has_item();
        if (has_value && has_item)
        {
            if (error != nullptr)
            {
                *error = "a write cannot set both value and item";
            }
            return false;
        }
        if (!has_value && !has_item)
        {
            if (error != nullptr)
            {
                *error = "a write must set either value or item";
            }
            return false;
        }
        if (has_item)
        {
            out.writes.push_back(PeerWrite{w.peer(), w.name(), std::nullopt, w.item()});
            continue;
        }
        Value value;
        if (!from_proto(w.value(), value))
        {
            if (error != nullptr)
            {
                *error = "a write without a value";
            }
            return false;
        }
        out.writes.push_back(PeerWrite{w.peer(), w.name(), value, std::nullopt});
    }
    if (in.has_at_ns())
    {
        out.at = time_of(in.at_ns());
    }
    out.late = late_of(in.late());
    return true;
}

inline void to_proto(const OperationResult& in, v1::Operation& out)
{
    out.set_seq(in.seq);
    to_proto(in.request, *out.mutable_request());
    out.set_client(in.request.client);
    for (const auto& t : in.targets)
    {
        auto* pt = out.add_targets();
        pt->set_peer(t.peer);
        pt->set_status(static_cast<v1::TargetStatus>(static_cast<int>(t.status) + 1));
        if (t.applied_at)
        {
            pt->set_applied_at_ns(ns_of(*t.applied_at));
        }
        pt->set_late(t.late);
        pt->set_reason(t.reason);
        if (t.applied_writes)
        {
            pt->set_applied_writes(*t.applied_writes);
        }
        if (t.failed_write)
        {
            pt->set_failed_write(*t.failed_write);
        }
    }
    out.set_done(in.done());
}

inline void time_to_proto(const control_grpc::TimeView& in, v1::TimeState& out)
{
    out.set_available(in.available);
    out.set_now_ns(ns_of(in.now));
    out.set_paused(in.paused);
    if (in.pause_target)
    {
        out.set_pause_target_ns(ns_of(*in.pause_target));
    }
    if (in.speed)
    {
        out.set_speed(*in.speed);
    }
    out.set_running(in.running);
    out.set_ended(in.ended);
    out.set_time_step_ns(in.time_step.count());
}

/// A peer as ListPeers and Watch report it: the hub's peer (`agent`, if it has one) with its SIL
/// Kit state from the monitor's snapshot (`simulation`, nullptr without one).
inline void peer_to_proto(const std::string& participant, const PeerInfo* agent, const control_grpc::SimulationSnapshot* simulation,
                          v1::PeerInfo& out)
{
    if (agent != nullptr)
    {
        to_proto(*agent, out);
    }
    else
    {
        out.set_participant(participant);
        out.set_has_agent(false);
    }
    out.set_simulation_state(simulation != nullptr ? simulation->state_of(participant) : std::string());
}

/// The simulation part of a monitor's snapshot; `in` nullptr: the server does not coordinate a
/// simulation.
inline void to_proto(const control_grpc::SimulationSnapshot* in, v1::SimulationState& out)
{
    out.set_available(in != nullptr);
    if (in == nullptr)
    {
        return;
    }
    for (const auto& [name, state] : in->participants)
    {
        auto* p = out.add_participants();
        p->set_participant(name);
        p->set_state(state);
    }
    // Both when both fail: one must not hide the other.
    std::string error;
    if (!in->participants_error.empty())
    {
        error = "cannot read the participants' states: " + in->participants_error;
    }
    if (!in->time_error.empty())
    {
        error += (error.empty() ? "" : "; ") + std::string("cannot read the time: ") + in->time_error;
    }
    out.set_error(error);
    if (in->failure)
    {
        out.set_failed_participant(in->failure->participant);
        out.set_failed_state(in->failure->state);
        out.set_failure_reason(in->failure->reason);
    }
    out.set_ended(in->ended);
}

inline void to_proto(const control_grpc::CanRetention& in, v1::CanRetention& out)
{
    out.set_available(in.available);
    out.set_recording(in.recording);
    out.set_closed(in.closed);
    out.set_clean_close(in.clean_close);
    out.set_max_bytes(in.max_bytes);
    out.set_retained_bytes(in.retained_bytes);
    out.set_chunk_count(in.chunk_count);
    out.set_chunk_target_bytes(in.chunk_target_bytes);
    out.set_total_frames(in.total_frames);
    out.set_retained_frames(in.retained_frames);
    out.set_dropped_frames(in.dropped_frames);
    out.set_untimed_dropped(in.untimed_dropped);
    out.set_oldest_seq(in.oldest_seq);
    out.set_latest_seq(in.latest_seq);
    if (in.oldest_at_ns)
    {
        out.set_oldest_at_ns(*in.oldest_at_ns);
    }
    if (in.latest_at_ns)
    {
        out.set_latest_at_ns(*in.latest_at_ns);
    }
}

inline bool from_proto(const v1::CanFilter& in, control_grpc::CanFilter& out, std::string& error)
{
    out.can_networks.assign(in.networks().begin(), in.networks().end());
    out.can_ids.assign(in.can_ids().begin(), in.can_ids().end());
    if (in.has_extended())
    {
        out.extended = in.extended();
    }
    if (in.has_rtr())
    {
        out.rtr = in.rtr();
    }
    if (in.has_fd())
    {
        out.fd = in.fd();
    }
    out.pgns.assign(in.pgns().begin(), in.pgns().end());
    for (const std::uint32_t sa : in.sas())
    {
        if (sa > 0xFFu)
        {
            error = "CAN filter sa must be in 0..255";
            return false;
        }
        out.sas.push_back(static_cast<std::uint8_t>(sa));
    }
    for (const std::uint32_t da : in.das())
    {
        if (da > 0xFFu)
        {
            error = "CAN filter da must be in 0..255";
            return false;
        }
        out.das.push_back(static_cast<std::uint8_t>(da));
    }
    if (!in.da_kind().empty())
    {
        if (in.da_kind() == "specific")
        {
            out.da_kind = control_grpc::CanDaKind::Specific;
        }
        else if (in.da_kind() == "global")
        {
            out.da_kind = control_grpc::CanDaKind::Global;
        }
        else if (in.da_kind() == "none")
        {
            out.da_kind = control_grpc::CanDaKind::None;
        }
        else
        {
            error = "CAN filter da_kind must be 'specific', 'global', or 'none', not '" + in.da_kind() + "'";
            return false;
        }
    }
    if (in.has_from_ns())
    {
        out.from_ns = in.from_ns();
    }
    if (in.has_to_ns())
    {
        out.to_ns = in.to_ns();
    }
    return true;
}

inline void to_proto(const control_grpc::CanSummaryResult& in, v1::GetCanSummaryReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const auto& ns : in.can_networks)
    {
        auto* p = out.add_networks();
        p->set_name(ns.name);
        p->set_total_frames(ns.total_frames);
        p->set_dropped_frames(ns.dropped_frames);
        p->set_untimed_dropped(ns.untimed_dropped);
        if (ns.dropped_from_ns)
        {
            p->set_dropped_from_ns(*ns.dropped_from_ns);
        }
        if (ns.dropped_before_ns)
        {
            p->set_dropped_before_ns(*ns.dropped_before_ns);
        }
    }
}

inline void to_proto(const control_grpc::CanQueryResult& in, v1::QueryCanFramesReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const std::string& net : in.can_networks)
    {
        out.add_networks(net);
    }
    for (const auto& f : in.items)
    {
        auto* p = out.add_items();
        p->set_seq(f.seq);
        p->set_at_ns(f.at_ns);
        p->set_net_idx(f.net_idx);
        p->set_id(f.id);
        p->set_flags(f.flags);
        p->set_dlc(f.dlc);
        if (f.data_len > 0)
        {
            p->set_data(reinterpret_cast<const char*>(f.data.data()), f.data_len);
        }
    }
    out.set_has_more(in.has_more);
    out.set_scan_limited(in.scan_limited);
    if (in.cursor_seq)
    {
        out.set_cursor_seq(*in.cursor_seq);
    }
    out.set_scanned_chunks(in.scanned_chunks);
    out.set_skipped_chunks(in.skipped_chunks);
    out.set_total_chunks_in_range(in.total_chunks_in_range);
    out.set_requested_evicted(in.requested_evicted);
}

inline void to_proto(const control_grpc::CanBucketsResult& in, v1::GetCanBucketsReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const auto& b : in.buckets)
    {
        auto* p = out.add_buckets();
        p->set_from_ns(b.from_ns);
        p->set_to_ns(b.to_ns);
        p->set_count(b.count);
        p->set_first_seq(b.first_seq);
        p->set_last_seq(b.last_seq);
    }
    out.set_approximate(in.approximate);
    out.set_complete(in.complete);
    if (in.cursor_seq)
    {
        out.set_cursor_seq(*in.cursor_seq);
    }
    out.set_scanned_chunks(in.scanned_chunks);
    out.set_skipped_chunks(in.skipped_chunks);
}

inline void to_proto(const control_grpc::CanLatestResult& in, v1::GetCanLatestReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const std::string& net : in.can_networks)
    {
        out.add_networks(net);
    }
    for (const auto& e : in.entries)
    {
        auto* p = out.add_entries();
        auto* f = p->mutable_latest();
        f->set_seq(e.latest.seq);
        f->set_at_ns(e.latest.at_ns);
        f->set_net_idx(e.latest.net_idx);
        f->set_id(e.latest.id);
        f->set_flags(e.latest.flags);
        f->set_dlc(e.latest.dlc);
        if (e.latest.data_len > 0)
        {
            f->set_data(reinterpret_cast<const char*>(e.latest.data.data()), e.latest.data_len);
        }
        if (e.prev_data.has_value())
        {
            if (e.prev_data->empty())
            {
                p->set_prev_data("", 0);
            }
            else
            {
                p->set_prev_data(reinterpret_cast<const char*>(e.prev_data->data()), e.prev_data->size());
            }
        }
        if (e.prev_dlc.has_value())
        {
            p->set_prev_dlc(static_cast<std::uint32_t>(*e.prev_dlc));
        }
        p->set_count(e.count);
        if (e.last_interval_ns.has_value())
        {
            p->set_last_interval_ns(*e.last_interval_ns);
        }
        if (e.last_at_ns.has_value())
        {
            p->set_last_at_ns(*e.last_at_ns);
        }
    }
    out.set_overflow(in.overflow);
}

} // namespace vehicle_sil::control_grpc::detail
