// SPDX-License-Identifier: MIT
//
// Q8 registration-time overlap/conflict detection rules for Raw CAN and J1939 message definitions.
#include "internal.hpp"

#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::can_codec::detail {
namespace {

std::string format_opt_addr(std::optional<std::uint8_t> addr)
{
    return addr ? format_hex(*addr, 2) : "wildcard";
}

std::string describe_selector_overlap(const std::optional<SelectorDef>& a, const std::optional<SelectorDef>& b)
{
    if (!a && !b)
    {
        return "neither defines a selector";
    }
    if (!a || !b)
    {
        return "one defines a selector while the other is a wildcard";
    }
    if (a->layout.start_bit == b->layout.start_bit && a->layout.length == b->layout.length &&
        a->layout.byte_order == b->layout.byte_order)
    {
        return "both define the same selector value " + format_hex(a->value);
    }
    return "selector bit layouts can match the same payload simultaneously";
}

} // namespace

bool messages_conflict(const MessageDef& existing, const SelectorConstraints& existing_sel, const MessageDef& incoming,
                       const SelectorConstraints& incoming_sel, std::string& reason_out)
{
    if (existing.kind != incoming.kind)
    {
        return false;
    }
    if (existing.kind == MatchKind::Raw)
    {
        if (existing.extended != incoming.extended || existing.can_id != incoming.can_id)
        {
            return false;
        }
        if (!selectors_can_cooccur(existing_sel, incoming_sel))
        {
            return false;
        }
        reason_out = "CAN ID " + format_hex(existing.can_id, existing.extended ? 8 : 3) + " (" +
                     (existing.extended ? "extended" : "standard") + "): " +
                     describe_selector_overlap(existing.selector, incoming.selector);
        return true;
    }

    if (existing.pgn != incoming.pgn)
    {
        return false;
    }
    const bool sa_overlaps = (!existing.sa || !incoming.sa || *existing.sa == *incoming.sa);
    const bool da_overlaps = (!existing.da || !incoming.da || *existing.da == *incoming.da);
    if (!sa_overlaps || !da_overlaps)
    {
        return false;
    }
    if (!selectors_can_cooccur(existing_sel, incoming_sel))
    {
        return false;
    }

    reason_out = "PGN " + format_hex(existing.pgn, 4) + ", sa (" + format_opt_addr(existing.sa) + " vs " +
                 format_opt_addr(incoming.sa) + ")";
    if (j1939::Pgn{existing.pgn}.is_pdu1())
    {
        reason_out += ", da (" + format_opt_addr(existing.da) + " vs " + format_opt_addr(incoming.da) + ")";
    }
    reason_out += ": " + describe_selector_overlap(existing.selector, incoming.selector);
    return true;
}

std::string format_conflicts_error(std::string_view network, const std::vector<ConflictInfo>& conflicts)
{
    if (conflicts.empty())
    {
        return {};
    }
    const auto& first = conflicts[0];
    std::string msg = "codec conflict on network '" + std::string(network) + "': '" + first.incoming_file + "'::" +
                      first.incoming_definition + " conflicts with '" + first.existing_file + "'::" +
                      first.existing_definition + " (" + first.reason + ")";
    if (conflicts.size() > 1)
    {
        msg += " (+" + std::to_string(conflicts.size() - 1) + " more conflict" +
               (conflicts.size() == 2 ? "" : "s") + ")";
    }
    return msg;
}

} // namespace vehicle_sil::can_codec::detail
