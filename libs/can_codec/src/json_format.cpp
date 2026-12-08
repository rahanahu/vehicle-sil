// SPDX-License-Identifier: MIT
//
// Canonical JSON serialization for DecodeResult, ConflictInfo, and SourceSummary using
// vehicle_sil::json::JsonWriter. All 64-bit raw fields are emitted as strings to prevent
// IEEE-754 53-bit truncation in JavaScript clients.
#include "internal.hpp"

#include "vehicle_sil/json/json_writer.hpp"

#include <array>
#include <charconv>
#include <cmath>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::can_codec {

std::string_view to_string(MatchKind kind) noexcept
{
    switch (kind)
    {
    case MatchKind::Raw:
        return "raw";
    case MatchKind::J1939:
        return "j1939";
    }
    return "unknown";
}

std::string_view to_string(TransferStatus status) noexcept
{
    switch (status)
    {
    case TransferStatus::Complete:
        return "complete";
    case TransferStatus::InProgress:
        return "in_progress";
    case TransferStatus::Incomplete:
        return "incomplete";
    case TransferStatus::AbortedBySender:
        return "aborted_by_sender";
    case TransferStatus::AbortedByReceiver:
        return "aborted_by_receiver";
    case TransferStatus::TimedOut:
        return "timed_out";
    case TransferStatus::Replaced:
        return "replaced";
    case TransferStatus::Lost:
        return "lost";
    case TransferStatus::Refused:
        return "refused";
    case TransferStatus::Evicted:
        return "evicted";
    case TransferStatus::Orphan:
        return "orphan";
    }
    return "unknown";
}

std::string_view to_string(DecodeStatus status) noexcept
{
    switch (status)
    {
    case DecodeStatus::Decoded:
        return "decoded";
    case DecodeStatus::Unmatched:
        return "unmatched";
    case DecodeStatus::TransferIncomplete:
        return "transfer_incomplete";
    case DecodeStatus::PayloadTooShort:
        return "payload_too_short";
    case DecodeStatus::RtrFrame:
        return "rtr_frame";
    }
    return "unknown";
}

std::string_view to_string(j1939::codec::SignalState state) noexcept
{
    switch (state)
    {
    case j1939::codec::SignalState::Valid:
        return "valid";
    case j1939::codec::SignalState::OutOfRange:
        return "out_of_range";
    case j1939::codec::SignalState::Error:
        return "error";
    case j1939::codec::SignalState::NotAvailable:
        return "not_available";
    case j1939::codec::SignalState::Special:
        return "special";
    case j1939::codec::SignalState::Undefined:
        return "undefined";
    }
    return "unknown";
}

std::string_view to_string(j1939::codec::ByteOrder order) noexcept
{
    switch (order)
    {
    case j1939::codec::ByteOrder::LittleEndian:
        return "little";
    case j1939::codec::ByteOrder::BigEndian:
        return "big";
    }
    return "unknown";
}

namespace {

void write_opt_string(json::JsonWriter& w, std::string_view key, const std::optional<std::string>& value)
{
    if (value)
    {
        w.string(key, *value);
    }
    else
    {
        w.null(key);
    }
}

void write_opt_u32(json::JsonWriter& w, std::string_view key, std::optional<std::uint32_t> value)
{
    if (value)
    {
        w.unsigned_integer(key, *value);
    }
    else
    {
        w.null(key);
    }
}

void write_opt_u8(json::JsonWriter& w, std::string_view key, std::optional<std::uint8_t> value)
{
    if (value)
    {
        w.unsigned_integer(key, *value);
    }
    else
    {
        w.null(key);
    }
}

void write_source_object(json::JsonWriter& w, std::string_view key, const SourceSummary& source)
{
    w.begin_object(key);
    w.string("id", source.id);
    w.string("network", source.network);
    w.string("filename", source.filename);
    w.unsigned_integer("message_count", source.message_count);
    w.unsigned_integer("raw_count", source.raw_count);
    w.unsigned_integer("j1939_count", source.j1939_count);
    w.end_object();
}

} // namespace

std::string to_json(const DecodeResult& result, bool compact)
{
    json::JsonWriter w(compact);
    w.begin_object();
    w.unsigned_integer("codec_revision", result.codec_revision);
    w.string("kind", to_string(result.kind));
    w.string("network", result.network);
    w.boolean("matched", result.matched);
    w.string("status", to_string(result.status));
    if (result.transfer_status)
    {
        w.string("transfer_status", to_string(*result.transfer_status));
    }
    else
    {
        w.null("transfer_status");
    }
    write_opt_string(w, "source_id", result.source_id);
    write_opt_string(w, "filename", result.filename);

    if (result.definition)
    {
        const auto& d = *result.definition;
        w.begin_object("definition");
        w.string("name", d.name);
        w.string("comment", d.comment);
        w.string("match_kind", to_string(d.match_kind));
        if (d.pgn)
        {
            w.unsigned_integer("pgn", *d.pgn);
            w.string("pgn_hex", detail::format_hex(*d.pgn, 4));
        }
        else
        {
            w.null("pgn");
            w.null("pgn_hex");
        }
        if (d.can_id)
        {
            w.unsigned_integer("can_id", *d.can_id);
            const bool ext = d.extended.value_or(false);
            w.string("can_id_hex", detail::format_hex(*d.can_id, ext ? 8 : 3));
        }
        else
        {
            w.null("can_id");
            w.null("can_id_hex");
        }
        if (d.extended)
        {
            w.boolean("extended", *d.extended);
        }
        else
        {
            w.null("extended");
        }
        write_opt_u8(w, "sa", d.sa);
        write_opt_u8(w, "da", d.da);
        w.unsigned_integer("length", d.length);
        w.end_object();
    }
    else
    {
        w.null("definition");
    }

    w.unsigned_integer("payload_length", result.payload_length);
    write_opt_u32(w, "expected_length", result.expected_length);
    write_opt_string(w, "reason", result.reason);

    w.begin_array("signals");
    for (const auto& s : result.signals)
    {
        w.begin_object();
        w.string("name", s.name);
        w.string("state", to_string(s.state));
        const std::string raw_dec =
            s.is_signed ? std::to_string(s.raw_signed) : std::to_string(s.raw_unsigned);
        w.string("raw", raw_dec);
        w.string("raw_hex", detail::format_hex(s.raw_bits, 1));
        w.real("physical", s.physical);
        w.string("unit", s.unit);
        write_opt_string(w, "enum_name", s.enum_name);
        write_opt_string(w, "special_name", s.special_name);
        write_opt_u32(w, "spn", s.spn);
        w.unsigned_integer("start_bit", s.start_bit);
        w.unsigned_integer("length", s.length);
        w.string("byte_order", to_string(s.byte_order));
        w.boolean("signed", s.is_signed);
        w.real("scale", s.scale);
        w.real("offset", s.offset);
        w.string("raw_min", detail::format_raw_decimal(s.raw_min, s.is_signed));
        w.string("raw_max", detail::format_raw_decimal(s.raw_max, s.is_signed));
        w.string("comment", s.comment);
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take();
}

std::string conflicts_to_json(const std::vector<ConflictInfo>& conflicts, bool compact)
{
    json::JsonWriter w(compact);
    w.begin_object();
    w.begin_array("conflicts");
    for (const auto& c : conflicts)
    {
        w.begin_object();
        w.string("network", c.network);
        w.string("existing_id", c.existing_id);
        w.string("existing_file", c.existing_file);
        w.string("existing_definition", c.existing_definition);
        w.string("incoming_file", c.incoming_file);
        w.string("incoming_definition", c.incoming_definition);
        w.string("reason", c.reason);
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take();
}

std::string source_to_json(const SourceSummary& source, bool compact)
{
    json::JsonWriter w(compact);
    write_source_object(w, {}, source);
    return w.take();
}

std::string sources_to_json(const std::vector<SourceSummary>& sources, bool compact)
{
    json::JsonWriter w(compact);
    w.begin_object();
    w.begin_array("sources");
    for (const auto& s : sources)
    {
        write_source_object(w, {}, s);
    }
    w.end_array();
    w.end_object();
    return w.take();
}

namespace {

std::string format_row_signal_text(const RowDecodedSignalSummary& sig)
{
    std::string out = sig.name + "=";
    if (sig.state != j1939::codec::SignalState::Valid)
    {
        out += std::string(to_string(sig.state));
        if (sig.label && !sig.label->empty())
        {
            out += "(" + *sig.label + ")";
        }
        return out;
    }
    if (sig.exact)
    {
        out += *sig.exact;
    }
    else if (sig.label && !sig.label->empty() && !sig.physical)
    {
        out += *sig.label;
    }
    else if (sig.physical && std::isfinite(*sig.physical))
    {
        std::array<char, 32> buf{};
        const auto res = std::to_chars(buf.data(), buf.data() + buf.size(), *sig.physical);
        if (res.ec == std::errc{})
        {
            out.append(buf.data(), res.ptr);
        }
        else
        {
            out += "null";
        }
        if (sig.label && !sig.label->empty())
        {
            out += "(" + *sig.label + ")";
        }
    }
    else
    {
        out += "null";
    }
    if (!sig.unit.empty())
    {
        out += " " + sig.unit;
    }
    return out;
}

void write_row_summary_common(json::JsonWriter& w, const RowDecodeSummary& item)
{
    w.string("status", to_string(item.status));
    if (item.transfer_status)
    {
        w.string("transfer_status", to_string(*item.transfer_status));
    }
    else
    {
        w.null("transfer_status");
    }
    write_opt_string(w, "source_id", item.source_id);
    write_opt_string(w, "message_name", item.message_name);
    w.unsigned_integer("total_signals", item.total_signals);
    w.unsigned_integer("error_count", item.error_count);
}

} // namespace

std::string row_summaries_to_json(const RowBatchResult& batch, bool compact)
{
    json::JsonWriter w(compact);
    w.begin_object();
    w.unsigned_integer("codec_revision", batch.codec_revision);
    w.begin_array("items");
    for (const auto& item : batch.items)
    {
        if (item.status == DecodeStatus::Unmatched)
        {
            w.null({});
            continue;
        }
        w.begin_object();
        write_row_summary_common(w, item);
        w.begin_array("signals");
        for (const auto& sig : item.signals)
        {
            w.begin_object();
            w.string("name", sig.name);
            w.string("state", to_string(sig.state));
            w.real("physical", sig.physical);
            w.string("unit", sig.unit);
            write_opt_string(w, "label", sig.label);
            if (sig.exact)
            {
                w.string("exact", *sig.exact);
            }
            w.end_object();
        }
        w.end_array();
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take();
}

std::string row_summaries_stringified_to_json(const RowBatchResult& batch, bool compact)
{
    json::JsonWriter w(compact);
    w.begin_object();
    w.unsigned_integer("codec_revision", batch.codec_revision);
    w.begin_array("items");
    for (const auto& item : batch.items)
    {
        if (item.status == DecodeStatus::Unmatched)
        {
            w.null({});
            continue;
        }
        w.begin_object();
        write_row_summary_common(w, item);
        std::string summary;
        if (item.message_name && !item.message_name->empty())
        {
            summary = *item.message_name;
        }
        if (item.status != DecodeStatus::Decoded)
        {
            if (!summary.empty())
            {
                summary += " ";
            }
            summary += "[" + std::string(to_string(item.status)) + "]";
        }
        else if (!item.signals.empty())
        {
            if (!summary.empty())
            {
                summary += ": ";
            }
            for (std::size_t i = 0; i < item.signals.size(); ++i)
            {
                if (i > 0)
                {
                    summary += " | ";
                }
                summary += format_row_signal_text(item.signals[i]);
            }
            if (item.total_signals > item.signals.size())
            {
                summary += " (+" + std::to_string(item.total_signals - item.signals.size()) + ")";
            }
        }
        if (item.error_count > 0)
        {
            summary += " [!" + std::to_string(item.error_count) + "]";
        }
        w.string("summary_text", summary);
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take();
}

} // namespace vehicle_sil::can_codec
