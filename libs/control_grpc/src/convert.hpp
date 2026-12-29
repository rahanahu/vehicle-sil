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
#include <set>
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

inline v1::FirstStepOrigin to_proto(FirstStepOrigin in) noexcept
{
    switch (in)
    {
    case FirstStepOrigin::Zero:
        return v1::FIRST_STEP_ORIGIN_ZERO;
    case FirstStepOrigin::Unknown:
        return v1::FIRST_STEP_ORIGIN_UNKNOWN;
    }
    return v1::FIRST_STEP_ORIGIN_UNSPECIFIED;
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
    out.set_connection_id(in.connection_id);
    if (in.first_step.has_value())
    {
        out.set_first_step_ns(ns_of(*in.first_step));
    }
    else
    {
        out.clear_first_step_ns();
    }
    out.set_first_step_origin(to_proto(in.first_step_origin));
}

inline void to_proto(const StartCatalog& in, v1::StartCatalog& out)
{
    for (const auto& row : in.rows)
    {
        auto* r = out.add_rows();
        r->set_peer(row.peer);
        r->set_connection(row.connection);
        r->set_reason(row.reason);
    }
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
    for (const auto& t : in.targets)
    {
        auto* pt = out.add_targets();
        pt->set_peer(t.peer);
        pt->set_incarnation(t.incarnation);
        pt->set_connection_id(t.connection_id);
    }
}

/// A client's Write (without the client's name). @returns false if a write sets both value and
/// item, sets neither, has an empty value, or if targets has an empty or duplicate peer name.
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
    std::set<std::string_view> seen_targets;
    for (const auto& t : in.targets())
    {
        if (t.peer().empty())
        {
            if (error != nullptr)
            {
                *error = "write target peer must not be empty";
            }
            return false;
        }
        if (!seen_targets.insert(t.peer()).second)
        {
            if (error != nullptr)
            {
                *error = "duplicate write target for peer '" + t.peer() + "'";
            }
            return false;
        }
        out.targets.push_back(WriteTarget{t.peer(), t.incarnation(), t.connection_id()});
    }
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
    out.set_holding(in.holding);
    out.set_time_epoch(in.time_epoch);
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
        out.set_connection_id(0);
        out.clear_first_step_ns();
        out.set_first_step_origin(v1::FIRST_STEP_ORIGIN_UNSPECIFIED);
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
    out.can_id_prefix = in.can_id_prefix();
    out.pgn_prefix = in.pgn_prefix();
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

inline v1::CanJ1939Transport to_proto_j1939_transport(control_grpc::CanJ1939Transport t) noexcept
{
    switch (t)
    {
    case control_grpc::CanJ1939Transport::Single: return v1::CAN_J1939_TRANSPORT_SINGLE;
    case control_grpc::CanJ1939Transport::Bam: return v1::CAN_J1939_TRANSPORT_BAM;
    case control_grpc::CanJ1939Transport::RtsCts: return v1::CAN_J1939_TRANSPORT_RTS_CTS;
    }
    return v1::CAN_J1939_TRANSPORT_UNSPECIFIED;
}

inline v1::CanJ1939MessageStatus to_proto_j1939_status(control_grpc::CanJ1939MessageStatus st) noexcept
{
    switch (st)
    {
    case control_grpc::CanJ1939MessageStatus::Complete: return v1::CAN_J1939_MESSAGE_STATUS_COMPLETE;
    case control_grpc::CanJ1939MessageStatus::InProgress: return v1::CAN_J1939_MESSAGE_STATUS_IN_PROGRESS;
    case control_grpc::CanJ1939MessageStatus::Incomplete: return v1::CAN_J1939_MESSAGE_STATUS_INCOMPLETE;
    case control_grpc::CanJ1939MessageStatus::AbortedBySender: return v1::CAN_J1939_MESSAGE_STATUS_ABORTED_BY_SENDER;
    case control_grpc::CanJ1939MessageStatus::AbortedByReceiver: return v1::CAN_J1939_MESSAGE_STATUS_ABORTED_BY_RECEIVER;
    case control_grpc::CanJ1939MessageStatus::TimedOut: return v1::CAN_J1939_MESSAGE_STATUS_TIMED_OUT;
    case control_grpc::CanJ1939MessageStatus::Replaced: return v1::CAN_J1939_MESSAGE_STATUS_REPLACED;
    case control_grpc::CanJ1939MessageStatus::Lost: return v1::CAN_J1939_MESSAGE_STATUS_LOST;
    case control_grpc::CanJ1939MessageStatus::Refused: return v1::CAN_J1939_MESSAGE_STATUS_REFUSED;
    case control_grpc::CanJ1939MessageStatus::Evicted: return v1::CAN_J1939_MESSAGE_STATUS_EVICTED;
    case control_grpc::CanJ1939MessageStatus::Orphan: return v1::CAN_J1939_MESSAGE_STATUS_ORPHAN;
    }
    return v1::CAN_J1939_MESSAGE_STATUS_UNSPECIFIED;
}

inline v1::CanJ1939FrameRole to_proto_j1939_role(control_grpc::CanJ1939FrameRole r) noexcept
{
    switch (r)
    {
    case control_grpc::CanJ1939FrameRole::Single: return v1::CAN_J1939_FRAME_ROLE_SINGLE;
    case control_grpc::CanJ1939FrameRole::Bam: return v1::CAN_J1939_FRAME_ROLE_BAM;
    case control_grpc::CanJ1939FrameRole::Rts: return v1::CAN_J1939_FRAME_ROLE_RTS;
    case control_grpc::CanJ1939FrameRole::Cts: return v1::CAN_J1939_FRAME_ROLE_CTS;
    case control_grpc::CanJ1939FrameRole::Data: return v1::CAN_J1939_FRAME_ROLE_DATA;
    case control_grpc::CanJ1939FrameRole::EndOfMsgAck: return v1::CAN_J1939_FRAME_ROLE_END_OF_MSG_ACK;
    case control_grpc::CanJ1939FrameRole::Abort: return v1::CAN_J1939_FRAME_ROLE_ABORT;
    case control_grpc::CanJ1939FrameRole::OrphanData: return v1::CAN_J1939_FRAME_ROLE_ORPHAN_DATA;
    case control_grpc::CanJ1939FrameRole::OrphanControl: return v1::CAN_J1939_FRAME_ROLE_ORPHAN_CONTROL;
    case control_grpc::CanJ1939FrameRole::MalformedAnnouncement: return v1::CAN_J1939_FRAME_ROLE_MALFORMED_ANNOUNCEMENT;
    case control_grpc::CanJ1939FrameRole::NoSession: return v1::CAN_J1939_FRAME_ROLE_NO_SESSION;
    }
    return v1::CAN_J1939_FRAME_ROLE_UNSPECIFIED;
}

inline const char* da_kind_to_str(control_grpc::CanDaKind k) noexcept
{
    switch (k)
    {
    case control_grpc::CanDaKind::Specific: return "specific";
    case control_grpc::CanDaKind::Global: return "global";
    case control_grpc::CanDaKind::None: return "none";
    }
    return "none";
}

inline bool from_proto(const v1::CanJ1939MessageFilter& in, control_grpc::CanJ1939MessageFilter& out,
                       std::string& error)
{
    out.can_networks.assign(in.networks().begin(), in.networks().end());
    for (const std::uint32_t pgn : in.pgns())
    {
        if (pgn > 0x3FFFFu)
        {
            error = "J1939 filter PGN out of 18-bit range: " + std::to_string(pgn);
            return false;
        }
        out.pgns.push_back(pgn);
    }
    out.pgn_prefix = in.pgn_prefix();
    for (const std::uint32_t sa : in.sas())
    {
        if (sa > 0xFFu)
        {
            error = "J1939 filter SA out of 8-bit range: " + std::to_string(sa);
            return false;
        }
        out.sas.push_back(static_cast<std::uint8_t>(sa));
    }
    for (const std::uint32_t da : in.das())
    {
        if (da > 0xFFu)
        {
            error = "J1939 filter DA out of 8-bit range: " + std::to_string(da);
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
            error = "J1939 filter da_kind must be 'specific', 'global', or 'none', not '" + in.da_kind() + "'";
            return false;
        }
    }
    for (const int t : in.transports())
    {
        switch (static_cast<v1::CanJ1939Transport>(t))
        {
        case v1::CAN_J1939_TRANSPORT_SINGLE: out.transports.push_back(control_grpc::CanJ1939Transport::Single); break;
        case v1::CAN_J1939_TRANSPORT_BAM: out.transports.push_back(control_grpc::CanJ1939Transport::Bam); break;
        case v1::CAN_J1939_TRANSPORT_RTS_CTS: out.transports.push_back(control_grpc::CanJ1939Transport::RtsCts); break;
        default: error = "J1939 filter contains invalid transport enum value"; return false;
        }
    }
    for (const int st : in.statuses())
    {
        switch (static_cast<v1::CanJ1939MessageStatus>(st))
        {
        case v1::CAN_J1939_MESSAGE_STATUS_COMPLETE:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Complete);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_IN_PROGRESS:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::InProgress);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_INCOMPLETE:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Incomplete);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_ABORTED_BY_SENDER:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::AbortedBySender);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_ABORTED_BY_RECEIVER:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::AbortedByReceiver);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_TIMED_OUT:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::TimedOut);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_REPLACED:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Replaced);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_LOST:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Lost);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_REFUSED:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Refused);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_EVICTED:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Evicted);
            break;
        case v1::CAN_J1939_MESSAGE_STATUS_ORPHAN:
            out.statuses.push_back(control_grpc::CanJ1939MessageStatus::Orphan);
            break;
        default: error = "J1939 filter contains invalid status enum value"; return false;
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

inline void to_proto(const control_grpc::CanJ1939Message& in, v1::CanJ1939Message& out)
{
    out.set_first_seq(in.first_seq);
    out.set_last_seq(in.last_seq);
    out.set_at_ns(in.at_ns);
    out.set_started_at_ns(in.started_at_ns);
    if (in.ack_at_ns)
    {
        out.set_ack_at_ns(*in.ack_at_ns);
    }
    out.set_net_idx(in.net_idx);
    out.set_transport(to_proto_j1939_transport(in.transport));
    out.set_status(to_proto_j1939_status(in.status));
    out.set_abort_reason(in.abort_reason);
    out.set_priority(in.priority);
    if (in.has_pgn)
    {
        out.set_pgn(in.pgn);
    }
    out.set_pdu1(in.pdu1);
    out.set_sa(in.sa);
    if (in.da)
    {
        out.set_da(*in.da);
    }
    out.set_da_kind(da_kind_to_str(in.da_kind));
    out.set_length(in.length);
    out.set_expected_length(in.expected_length);
    out.set_packets_expected(in.packets_expected);
    out.set_packets_received(in.packets_received);
    out.set_frame_count(in.frame_count);
    out.set_retransmit_count(in.retransmit_count);
    out.set_conflicting_packets(in.conflicting_packets);
    if (!in.data.empty())
    {
        out.set_data(reinterpret_cast<const char*>(in.data.data()), in.data.size());
    }
}

inline void to_proto(const control_grpc::CanJ1939MessagesResult& in, v1::QueryCanJ1939MessagesReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const std::string& net : in.can_networks)
    {
        out.add_networks(net);
    }
    for (const auto& m : in.items)
    {
        to_proto(m, *out.add_items());
    }
    out.set_has_more(in.has_more);
    out.set_scan_limited(in.scan_limited);
    if (in.cursor_at_ns)
    {
        out.set_cursor_at_ns(*in.cursor_at_ns);
    }
    if (in.cursor_seq)
    {
        out.set_cursor_seq(*in.cursor_seq);
    }
    out.set_scanned_chunks(in.scanned_chunks);
    out.set_skipped_chunks(in.skipped_chunks);
    out.set_total_chunks_in_range(in.total_chunks_in_range);
    out.set_requested_evicted(in.requested_evicted);
    out.set_skipped_non_j1939_frames(in.skipped_non_j1939_frames);
}

inline void to_proto(const control_grpc::CanJ1939MessageDetailResult& in, v1::GetCanJ1939MessageDetailReply& out)
{
    to_proto(in.retention, *out.mutable_retention());
    for (const std::string& net : in.can_networks)
    {
        out.add_networks(net);
    }
    out.set_found(in.found);
    out.set_evicted(in.evicted);
    out.set_partial_frames_evicted(in.partial_frames_evicted);
    if (in.found)
    {
        to_proto(in.message, *out.mutable_message());
    }
    for (const auto& cf : in.frames)
    {
        auto* p = out.add_frames();
        auto* f = p->mutable_frame();
        f->set_seq(cf.frame.seq);
        f->set_at_ns(cf.frame.at_ns);
        f->set_net_idx(cf.frame.net_idx);
        f->set_id(cf.frame.id);
        f->set_flags(cf.frame.flags);
        f->set_dlc(cf.frame.dlc);
        if (cf.frame.data_len > 0)
        {
            f->set_data(reinterpret_cast<const char*>(cf.frame.data.data()), cf.frame.data_len);
        }
        p->set_role(to_proto_j1939_role(cf.role));
        if (cf.tp_seq)
        {
            p->set_tp_seq(*cf.tp_seq);
        }
        p->set_retransmit(cf.retransmit);
        p->set_conflicting(cf.conflicting);
        p->set_bad_packet(cf.bad_packet);
        p->set_from_responder(cf.from_responder);
    }
}

inline bool valid_peer_version(const std::string& path, const std::string& sha)
{
    return !path.empty() && path.find('\0') == std::string::npos && sha.size() == 64 &&
           sha.find_first_not_of("0123456789abcdef") == std::string::npos;
}

inline bool from_proto(const v1::StartPeerRequest& in, control_grpc::StartPeerRequest& out,
                       std::size_t max_initial_inputs, std::size_t max_string_bytes, std::string* error = nullptr)
{
    out.local_definition.reset();
    if (in.has_local_definition())
    {
        const auto& local = in.local_definition();
        const auto valid_name = [max_string_bytes](const std::string& name) {
            return !name.empty() && name.size() <= max_string_bytes && name.find_first_of("\r\n\0", 0, 3) == std::string::npos;
        };
        if (!in.peer().empty() || !valid_name(local.peer()) || !valid_name(local.selection_id()) ||
            !valid_peer_version(local.resolved_path(), local.sha256()) || local.assignments().empty())
        {
            if (error != nullptr)
            {
                *error = "a local peer requires an empty registered name, a target, path, SHA-256 and bus assignments";
            }
            return false;
        }
        auto& target = out.local_definition.emplace();
        target.peer = local.peer();
        target.selection_id = local.selection_id();
        target.resolved_path = local.resolved_path();
        target.sha256 = local.sha256();
        std::set<std::string_view> ports;
        for (const auto& assignment : local.assignments())
        {
            if (!valid_name(assignment.executable_port()) || !valid_name(assignment.simulation_bus()) ||
                !ports.insert(assignment.executable_port()).second)
            {
                if (error != nullptr)
                {
                    *error = "a local peer requires distinct ports and named buses";
                }
                return false;
            }
            target.assignments.push_back({assignment.executable_port(), assignment.simulation_bus()});
        }
    }
    else if (in.peer().empty())
    {
        if (error != nullptr)
        {
            *error = "peer must not be empty";
        }
        return false;
    }
    if (in.peer().size() > max_string_bytes)
    {
        if (error != nullptr)
        {
            *error = "peer exceeds " + std::to_string(max_string_bytes) + " bytes";
        }
        return false;
    }
    if (static_cast<std::size_t>(in.initial_inputs_size()) > max_initial_inputs)
    {
        if (error != nullptr)
        {
            *error = "at most " + std::to_string(max_initial_inputs) + " initial inputs in one request";
        }
        return false;
    }
    out.peer = in.peer();
    out.initial_inputs.clear();
    out.initial_inputs.reserve(static_cast<std::size_t>(in.initial_inputs_size()));
    std::set<std::string_view> seen_names;
    for (const auto& input : in.initial_inputs())
    {
        if (input.name().empty())
        {
            if (error != nullptr)
            {
                *error = "initial input name must not be empty";
            }
            return false;
        }
        if (input.name().size() > max_string_bytes)
        {
            if (error != nullptr)
            {
                *error = "initial input name exceeds " + std::to_string(max_string_bytes) + " bytes";
            }
            return false;
        }
        if (!seen_names.insert(input.name()).second)
        {
            if (error != nullptr)
            {
                *error = "duplicate initial input '" + input.name() + "'";
            }
            return false;
        }
        Value val;
        if (!input.has_value() || !from_proto(input.value(), val))
        {
            if (error != nullptr)
            {
                *error = "initial input '" + input.name() + "' must have a value";
            }
            return false;
        }
        out.initial_inputs.push_back(control_grpc::PeerInputValue{input.name(), val});
    }
    return true;
}

inline void to_proto(const control_grpc::StartPeerResult& in, v1::StartPeerReply& out)
{
    out.set_peer(in.peer);
    out.set_connection_id(in.connection_id);
    out.set_incarnation(in.incarnation);
}

inline bool from_proto(const v1::StopPeerRequest& in, control_grpc::StopPeerRequest& out,
                       std::size_t max_string_bytes, std::string* error = nullptr)
{
    if (!in.has_target())
    {
        if (error != nullptr)
        {
            *error = "stop target is required";
        }
        return false;
    }
    const auto& t = in.target();
    if (t.peer().empty())
    {
        if (error != nullptr)
        {
            *error = "stop target peer must not be empty";
        }
        return false;
    }
    if (t.peer().size() > max_string_bytes)
    {
        if (error != nullptr)
        {
            *error = "stop target peer exceeds " + std::to_string(max_string_bytes) + " bytes";
        }
        return false;
    }
    if (t.incarnation().size() > max_string_bytes)
    {
        if (error != nullptr)
        {
            *error = "stop target incarnation exceeds " + std::to_string(max_string_bytes) + " bytes";
        }
        return false;
    }
    if (t.connection_id() == 0)
    {
        if (error != nullptr)
        {
            *error = "stop target connection_id must be non-zero";
        }
        return false;
    }
    out.peer = t.peer();
    out.connection_id = t.connection_id();
    out.incarnation = t.incarnation();
    return true;
}

inline void to_proto(const control_grpc::StopPeerResult& in, v1::StopPeerReply& out)
{
    out.set_peer(in.peer);
    out.set_connection_id(in.connection_id);
    out.set_incarnation(in.incarnation);
    out.set_forced(in.forced);
}

} // namespace vehicle_sil::control_grpc::detail
