// SPDX-License-Identifier: MIT
#include "can_log_cli.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <optional>
#include <span>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::launch_cli {

namespace {

using namespace vehicle_sil::can_log;

constexpr double kNsPerMs = 1'000'000.0;

std::string format_can_id_hex(std::uint32_t id, bool extended)
{
    char buf[16];
    if (extended)
    {
        std::snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned>(id));
    }
    else
    {
        std::snprintf(buf, sizeof(buf), "0x%03X", static_cast<unsigned>(id));
    }
    return std::string(buf);
}

std::string format_pgn_hex(std::uint32_t pgn)
{
    char buf[16];
    std::snprintf(buf, sizeof(buf), "0x%04X", static_cast<unsigned>(pgn));
    return std::string(buf);
}

std::string format_u8_hex(std::uint8_t value)
{
    char buf[8];
    std::snprintf(buf, sizeof(buf), "0x%02X", static_cast<unsigned>(value));
    return std::string(buf);
}

std::string format_data_hex(std::span<const std::uint8_t> data)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string out;
    out.reserve(data.size() * 2);
    for (const std::uint8_t b : data)
    {
        out.push_back(kHex[(b >> 4) & 0xFu]);
        out.push_back(kHex[b & 0xFu]);
    }
    return out;
}

std::uint64_t parse_hex_or_dec(std::string_view key, const std::string& text, std::uint64_t max)
{
    const bool hex = text.size() > 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X');
    const std::string digits = hex ? text.substr(2) : text;
    const bool ok_chars =
        !digits.empty() && std::all_of(digits.begin(), digits.end(), [hex](char c) {
            return hex ? std::isxdigit(static_cast<unsigned char>(c)) != 0 : std::isdigit(static_cast<unsigned char>(c)) != 0;
        });
    std::size_t used = 0;
    std::uint64_t val = 0;
    if (ok_chars)
    {
        try
        {
            val = std::stoull(digits, &used, hex ? 16 : 10);
        }
        catch (const std::exception&)
        {
            used = 0;
        }
    }
    if (!ok_chars || used != digits.size() || val > max)
    {
        throw cli::UsageError("invalid value for --" + std::string(key) + ": " + text);
    }
    return val;
}

std::optional<std::int64_t> parse_optional_i64(const cli::Args& args, const std::string& key)
{
    if (!args.has(key))
    {
        return std::nullopt;
    }
    const std::string text = args.str(key, "");
    const bool neg = !text.empty() && text[0] == '-';
    const std::string_view digits = neg ? std::string_view(text).substr(1) : std::string_view(text);
    const bool ok_chars = !digits.empty() && std::all_of(digits.begin(), digits.end(), [](char c) {
        return std::isdigit(static_cast<unsigned char>(c)) != 0;
    });
    std::size_t used = 0;
    long long val = 0;
    if (ok_chars)
    {
        try
        {
            val = std::stoll(text, &used, 10);
        }
        catch (const std::exception&)
        {
            used = 0;
        }
    }
    if (!ok_chars || used != text.size())
    {
        throw cli::UsageError("invalid integer for --" + key + ": " + text);
    }
    return static_cast<std::int64_t>(val);
}

void reject_options(const cli::Args& args, std::string_view action,
                    std::initializer_list<std::string_view> forbidden_values,
                    std::initializer_list<std::string_view> forbidden_flags,
                    std::initializer_list<std::string_view> forbidden_repeatables)
{
    for (const std::string_view key : forbidden_values)
    {
        if (args.has(std::string(key)))
        {
            throw cli::UsageError("can-log " + std::string(action) + " does not accept --" + std::string(key));
        }
    }
    for (const std::string_view key : forbidden_flags)
    {
        if (args.has_flag(std::string(key)))
        {
            throw cli::UsageError("can-log " + std::string(action) + " does not accept --" + std::string(key));
        }
    }
    for (const std::string_view key : forbidden_repeatables)
    {
        if (!args.all(std::string(key)).empty())
        {
            throw cli::UsageError("can-log " + std::string(action) + " does not accept --" + std::string(key));
        }
    }
}

CanFilter parse_filter(const cli::Args& args)
{
    CanFilter flt{};
    flt.can_networks = args.all("network");
    for (const std::string& raw : args.all("can-id"))
    {
        flt.can_ids.push_back(static_cast<std::uint32_t>(parse_hex_or_dec("can-id", raw, 0x1FFFFFFFu)));
    }
    for (const std::string& raw : args.all("pgn"))
    {
        flt.pgns.push_back(static_cast<std::uint32_t>(parse_hex_or_dec("pgn", raw, 0x3FFFFu)));
    }
    for (const std::string& raw : args.all("sa"))
    {
        flt.sas.push_back(static_cast<std::uint8_t>(parse_hex_or_dec("sa", raw, 0xFFu)));
    }
    for (const std::string& raw : args.all("da"))
    {
        flt.das.push_back(static_cast<std::uint8_t>(parse_hex_or_dec("da", raw, 0xFFu)));
    }
    flt.extended = args.optional_flag("extended");
    flt.rtr = args.optional_flag("rtr");
    flt.fd = args.optional_flag("fd");
    if (args.has("da-kind"))
    {
        const std::string kind = args.str("da-kind", "");
        if (kind == "specific")
        {
            flt.da_kind = CanDaKind::Specific;
        }
        else if (kind == "global")
        {
            flt.da_kind = CanDaKind::Global;
        }
        else if (kind == "none")
        {
            flt.da_kind = CanDaKind::None;
        }
        else
        {
            throw cli::UsageError("invalid value for --da-kind: " + kind + " (expected specific, global, or none)");
        }
    }
    flt.from_ns = parse_optional_i64(args, "from-ns");
    flt.to_ns = parse_optional_i64(args, "to-ns");
    if (flt.from_ns && flt.to_ns && *flt.from_ns > *flt.to_ns)
    {
        throw cli::UsageError("--from-ns (" + std::to_string(*flt.from_ns) + ") must be <= --to-ns (" +
                              std::to_string(*flt.to_ns) + ")");
    }
    return flt;
}

void write_j1939(json::JsonWriter& w, std::string_view key, std::uint32_t can_id)
{
    const std::uint32_t priority = (can_id >> 26) & 0x7u;
    const std::uint32_t pf = (can_id >> 16) & 0xFFu;
    const std::uint8_t ps = static_cast<std::uint8_t>((can_id >> 8) & 0xFFu);
    const std::uint8_t sa = static_cast<std::uint8_t>(can_id & 0xFFu);
    const bool pdu1 = pf < 240u;
    const std::uint32_t pgn = can_j1939_pgn(can_id);

    w.begin_object(key);
    w.unsigned_integer("priority", priority);
    w.unsigned_integer("pgn", pgn);
    w.string("pgn_hex", format_pgn_hex(pgn));
    w.unsigned_integer("sa", sa);
    w.string("sa_hex", format_u8_hex(sa));
    if (pdu1)
    {
        w.unsigned_integer("da", ps);
        w.string("da_hex", format_u8_hex(ps));
        w.string("da_kind", ps == 0xFFu ? "global" : "specific");
    }
    else
    {
        w.null("da");
        w.null("da_hex");
        w.string("da_kind", "none");
    }
    w.boolean("pdu1", pdu1);
    w.end_object();
}

void write_opt_ns(json::JsonWriter& w, std::string_view ns_key, const std::optional<std::int64_t>& value)
{
    if (value)
    {
        w.integer(ns_key, *value);
    }
    else
    {
        w.null(ns_key);
    }
}

void write_paged_tail(json::JsonWriter& w, std::size_t total, std::size_t take,
                      const std::optional<std::uint64_t>& limit)
{
    w.unsigned_integer("total", total);
    if (limit)
    {
        w.unsigned_integer("limit", *limit);
    }
    else
    {
        w.null("limit");
    }
    w.boolean("truncated", total > take);
}

void write_retention(json::JsonWriter& w, const CanRetention& r)
{
    w.begin_object("retention");
    w.boolean("available", r.available);
    w.boolean("recording", r.recording);
    w.boolean("closed", r.closed);
    w.boolean("clean_close", r.clean_close);
    w.unsigned_integer("max_bytes", r.max_bytes);
    w.unsigned_integer("retained_bytes", r.retained_bytes);
    w.unsigned_integer("chunk_count", r.chunk_count);
    w.unsigned_integer("total_frames", r.total_frames);
    w.unsigned_integer("retained_frames", r.retained_frames);
    w.unsigned_integer("dropped_frames", r.dropped_frames);
    w.unsigned_integer("untimed_dropped", r.untimed_dropped);
    w.unsigned_integer("oldest_seq", r.oldest_seq);
    w.unsigned_integer("latest_seq", r.latest_seq);
    write_opt_ns(w, "oldest_at_ns", r.oldest_at_ns);
    write_opt_ns(w, "latest_at_ns", r.latest_at_ns);
    if (r.oldest_at_ns)
    {
        w.real("oldest_ms", static_cast<double>(*r.oldest_at_ns) / kNsPerMs);
    }
    else
    {
        w.null("oldest_ms");
    }
    if (r.latest_at_ns)
    {
        w.real("latest_ms", static_cast<double>(*r.latest_at_ns) / kNsPerMs);
    }
    else
    {
        w.null("latest_ms");
    }
    w.end_object();
}

void write_network_summaries(json::JsonWriter& w, const std::vector<CanNetworkSummary>& nets)
{
    w.begin_array("networks");
    for (const CanNetworkSummary& n : nets)
    {
        w.begin_object();
        w.string("name", n.name);
        w.unsigned_integer("total_frames", n.total_frames);
        w.unsigned_integer("dropped_frames", n.dropped_frames);
        w.unsigned_integer("untimed_dropped", n.untimed_dropped);
        write_opt_ns(w, "dropped_from_ns", n.dropped_from_ns);
        write_opt_ns(w, "dropped_before_ns", n.dropped_before_ns);
        if (n.dropped_from_ns)
        {
            w.real("dropped_from_ms", static_cast<double>(*n.dropped_from_ns) / kNsPerMs);
        }
        else
        {
            w.null("dropped_from_ms");
        }
        if (n.dropped_before_ns)
        {
            w.real("dropped_before_ms", static_cast<double>(*n.dropped_before_ns) / kNsPerMs);
        }
        else
        {
            w.null("dropped_before_ms");
        }
        w.end_object();
    }
    w.end_array();
}

void write_diff_frame(json::JsonWriter& w, const CanDiffFrame& fr)
{
    w.begin_object();
    w.integer("at_ns", fr.at_ns);
    w.real("at_ms", static_cast<double>(fr.at_ns) / kNsPerMs);
    w.string("network", fr.network);
    w.unsigned_integer("id", fr.id);
    w.string("id_hex", format_can_id_hex(fr.id, fr.extended()));
    w.boolean("extended", fr.extended());
    w.unsigned_integer("dlc", fr.dlc);
    w.string("data", format_data_hex(std::span<const std::uint8_t>(fr.data.data(), fr.data_len)));
    w.boolean("rtr", fr.rtr());
    w.boolean("fd", fr.fd());
    if (fr.extended())
    {
        write_j1939(w, "j1939", fr.id);
    }
    else
    {
        w.null("j1939");
    }
    w.end_object();
}

void write_id_stat_item(json::JsonWriter& w, const CanIdStats& g)
{
    w.begin_object();
    w.string("network", g.network);
    w.unsigned_integer("id", g.id);
    w.string("id_hex", format_can_id_hex(g.id, g.extended));
    w.boolean("extended", g.extended);
    w.unsigned_integer("count", g.count);
    w.integer("first_at_ns", g.first_at_ns);
    w.integer("last_at_ns", g.last_at_ns);
    w.real("first_ms", static_cast<double>(g.first_at_ns) / kNsPerMs);
    w.real("last_ms", static_cast<double>(g.last_at_ns) / kNsPerMs);
    if (g.extended)
    {
        write_j1939(w, "j1939", g.id);
    }
    else
    {
        w.null("j1939");
    }
    w.end_object();
}

CanLogCliOutput open_or_fail(CanLogFileReader& reader, const std::string& utf8_path)
{
    const std::string err = reader.open(process::path_from_utf8(utf8_path));
    if (!err.empty())
    {
        return {cli::kExitSetupFailed, {}, "error: " + utf8_path + ": " + err + "\n"};
    }
    return {};
}

} // namespace

CanLogCliOutput run_can_log_cli(const cli::Args& args)
{
    const auto& pos = args.positionals();
    if (pos.empty())
    {
        throw cli::UsageError("can-log needs an action: summary, query, buckets, latest, stats, or diff");
    }
    const std::string& action = pos[0];
    const bool as_json = args.flag("json");

    if (action == "summary")
    {
        reject_options(args, action,
                       {"da-kind", "from-ns", "to-ns", "direction", "after-seq", "before-seq", "limit",
                        "scan-limit-chunks", "bucket-count", "max-keys", "max-ids", "max-diffs"},
                       {"extended", "rtr", "fd", "exact"}, {"network", "can-id", "pgn", "sa", "da"});
        if (pos.size() != 2)
        {
            throw cli::UsageError("can-log summary takes exactly one <file>");
        }
        CanLogFileReader reader;
        if (auto fail = open_or_fail(reader, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        const CanSummaryResult res = reader.summary();
        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            w.integer("format", kCanLogFormatVersion);
            write_retention(w, res.retention);
            write_network_summaries(w, res.can_networks);
            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }
        std::ostringstream out;
        out << "retained=" << res.retention.retained_frames << " total=" << res.retention.total_frames
            << " dropped=" << res.retention.dropped_frames << " chunks=" << res.retention.chunk_count
            << " bytes=" << res.retention.retained_bytes << "\n";
        for (const CanNetworkSummary& n : res.can_networks)
        {
            out << "  " << n.name << ": total=" << n.total_frames << " dropped=" << n.dropped_frames
                << " untimed_dropped=" << n.untimed_dropped << "\n";
        }
        return {cli::kExitOk, out.str(), {}};
    }

    if (action == "query")
    {
        reject_options(args, action, {"bucket-count", "max-keys", "max-ids", "max-diffs"}, {"exact"}, {});
        if (pos.size() != 2)
        {
            throw cli::UsageError("can-log query takes exactly one <file>");
        }
        CanQueryRequest req{};
        req.filter = parse_filter(args);
        const std::string dir = args.str("direction", "forward");
        if (dir == "forward")
        {
            req.direction = CanScanDirection::Forward;
        }
        else if (dir == "backward")
        {
            req.direction = CanScanDirection::Backward;
        }
        else
        {
            throw cli::UsageError("invalid value for --direction: " + dir + " (expected forward or backward)");
        }
        req.after_seq = args.optional_u64("after-seq", std::numeric_limits<std::uint64_t>::max());
        if (args.has("before-seq"))
        {
            const std::uint64_t bseq = args.u64("before-seq", 0, std::numeric_limits<std::uint64_t>::max());
            if (bseq < 1)
            {
                throw cli::UsageError("--before-seq must be >= 1");
            }
            req.before_seq = bseq;
        }
        const std::uint32_t requested_limit = static_cast<std::uint32_t>(
            args.u64("limit", kDefaultCanQueryLimit, kMaxCanQueryLimit));
        req.limit = requested_limit == 0 ? 1u : requested_limit;
        req.scan_limit_chunks = static_cast<std::uint32_t>(
            args.u64("scan-limit-chunks", 0, kMaxCanScanLimitChunks));

        CanLogFileReader reader;
        if (auto fail = open_or_fail(reader, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanQueryResult res;
        try
        {
            res = reader.query(req);
        }
        catch (const std::runtime_error& e)
        {
            return {cli::kExitSetupFailed, {}, "error: " + std::string(e.what()) + "\n"};
        }
        if (requested_limit == 0)
        {
            res.has_more = res.has_more || !res.items.empty();
            res.items.clear();
            res.cursor_seq = std::nullopt;
        }
        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            write_retention(w, res.retention);
            w.begin_array("networks");
            for (const std::string& net : res.can_networks)
            {
                w.string("", net);
            }
            w.end_array();
            w.begin_array("items");
            for (const CanFrameRecord& rec : res.items)
            {
                const std::string_view net_name =
                    rec.net_idx < res.can_networks.size() ? std::string_view(res.can_networks[rec.net_idx]) : std::string_view{};
                w.begin_object();
                w.unsigned_integer("seq", rec.seq);
                w.integer("at_ns", rec.at_ns);
                w.real("at_ms", static_cast<double>(rec.at_ns) / kNsPerMs);
                w.string("network", net_name);
                w.unsigned_integer("id", rec.id);
                w.string("id_hex", format_can_id_hex(rec.id, rec.extended()));
                w.boolean("extended", rec.extended());
                w.unsigned_integer("dlc", rec.dlc);
                w.string("data", format_data_hex(std::span<const std::uint8_t>(rec.data.data(), rec.data_len)));
                w.boolean("rtr", rec.rtr());
                w.boolean("fd", rec.fd());
                if (rec.extended())
                {
                    write_j1939(w, "j1939", rec.id);
                }
                else
                {
                    w.null("j1939");
                }
                w.end_object();
            }
            w.end_array();
            w.boolean("has_more", res.has_more);
            w.boolean("scan_limited", res.scan_limited);
            if (res.cursor_seq)
            {
                w.unsigned_integer("cursor_seq", *res.cursor_seq);
            }
            else
            {
                w.null("cursor_seq");
            }
            w.unsigned_integer("scanned_chunks", res.scanned_chunks);
            w.unsigned_integer("skipped_chunks", res.skipped_chunks);
            w.unsigned_integer("total_chunks_in_range", res.total_chunks_in_range);
            w.boolean("requested_evicted", res.requested_evicted);
            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }
        std::ostringstream out;
        for (const CanFrameRecord& rec : res.items)
        {
            const std::string_view net_name =
                rec.net_idx < res.can_networks.size() ? std::string_view(res.can_networks[rec.net_idx]) : std::string_view{};
            out << rec.seq << "\t" << (static_cast<double>(rec.at_ns) / kNsPerMs) << "\t" << net_name << "\t"
                << format_can_id_hex(rec.id, rec.extended()) << "\tdlc=" << static_cast<unsigned>(rec.dlc) << "\t"
                << format_data_hex(std::span<const std::uint8_t>(rec.data.data(), rec.data_len)) << "\n";
        }
        return {cli::kExitOk, out.str(), {}};
    }

    if (action == "buckets")
    {
        reject_options(args, action, {"direction", "before-seq", "limit", "max-keys", "max-ids", "max-diffs"}, {}, {});
        if (pos.size() != 2)
        {
            throw cli::UsageError("can-log buckets takes exactly one <file>");
        }
        CanBucketsRequest req{};
        req.filter = parse_filter(args);
        req.from_ns = req.filter.from_ns;
        req.to_ns = req.filter.to_ns;
        const std::uint64_t bc = args.u64("bucket-count", kDefaultCanBucketCount, kMaxCanBucketCount);
        if (bc < 1)
        {
            throw cli::UsageError("--bucket-count must be in 1..500");
        }
        req.bucket_count = static_cast<std::uint32_t>(bc);
        req.scan_limit_chunks = static_cast<std::uint32_t>(
            args.u64("scan-limit-chunks", 0, kMaxCanScanLimitChunks));
        req.after_seq = args.optional_u64("after-seq", std::numeric_limits<std::uint64_t>::max());
        req.exact = args.flag("exact");

        CanLogFileReader reader;
        if (auto fail = open_or_fail(reader, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanBucketsResult res;
        try
        {
            res = reader.buckets(req);
        }
        catch (const std::runtime_error& e)
        {
            return {cli::kExitSetupFailed, {}, "error: " + std::string(e.what()) + "\n"};
        }
        std::int64_t range_from_ns = 0;
        std::int64_t range_to_ns = 0;
        if (!res.buckets.empty())
        {
            range_from_ns = res.buckets.front().from_ns;
            range_to_ns = res.buckets.back().to_ns;
        }
        else
        {
            range_from_ns = req.from_ns.value_or(res.retention.oldest_at_ns.value_or(0));
            range_to_ns = req.to_ns.value_or(res.retention.latest_at_ns.value_or(range_from_ns));
        }
        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            write_retention(w, res.retention);
            w.integer("from_ns", range_from_ns);
            w.integer("to_ns", range_to_ns);
            w.real("from_ms", static_cast<double>(range_from_ns) / kNsPerMs);
            w.real("to_ms", static_cast<double>(range_to_ns) / kNsPerMs);
            w.begin_array("buckets");
            for (const CanBucket& b : res.buckets)
            {
                w.begin_object();
                w.integer("from_ns", b.from_ns);
                w.integer("to_ns", b.to_ns);
                w.real("from_ms", static_cast<double>(b.from_ns) / kNsPerMs);
                w.real("to_ms", static_cast<double>(b.to_ns) / kNsPerMs);
                w.unsigned_integer("count", b.count);
                w.unsigned_integer("first_seq", b.first_seq);
                w.unsigned_integer("last_seq", b.last_seq);
                w.end_object();
            }
            w.end_array();
            w.boolean("approximate", res.approximate);
            w.boolean("complete", res.complete);
            if (res.cursor_seq)
            {
                w.unsigned_integer("cursor_seq", *res.cursor_seq);
            }
            else
            {
                w.null("cursor_seq");
            }
            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }
        std::ostringstream out;
        out << "buckets=" << res.buckets.size() << " approximate=" << (res.approximate ? "true" : "false")
            << " complete=" << (res.complete ? "true" : "false") << "\n";
        return {cli::kExitOk, out.str(), {}};
    }

    if (action == "latest")
    {
        reject_options(args, action,
                       {"da-kind", "from-ns", "to-ns", "direction", "after-seq", "before-seq", "limit",
                        "scan-limit-chunks", "bucket-count", "max-ids", "max-diffs"},
                       {"extended", "rtr", "fd", "exact"}, {"network", "can-id", "pgn", "sa", "da"});
        if (pos.size() != 2)
        {
            throw cli::UsageError("can-log latest takes exactly one <file>");
        }
        const std::uint64_t max_keys_u64 =
            args.u64("max-keys", kDefaultCanLatestMaxKeys, std::numeric_limits<std::uint32_t>::max());
        if (max_keys_u64 < 1)
        {
            throw cli::UsageError("--max-keys must be >= 1");
        }

        CanLogFileReader reader;
        if (auto fail = open_or_fail(reader, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanLatestResult res;
        try
        {
            res = reader.latest(static_cast<std::size_t>(max_keys_u64));
        }
        catch (const std::runtime_error& e)
        {
            return {cli::kExitSetupFailed, {}, "error: " + std::string(e.what()) + "\n"};
        }

        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            write_retention(w, res.retention);
            w.begin_array("entries");
            for (const CanLatestEntry& entry : res.entries)
            {
                const CanFrameRecord& rec = entry.latest;
                const std::string_view net_name =
                    rec.net_idx < res.can_networks.size() ? std::string_view(res.can_networks[rec.net_idx]) : std::string_view{};
                w.begin_object();
                w.begin_object("latest");
                w.unsigned_integer("seq", rec.seq);
                w.integer("at_ns", rec.at_ns);
                w.real("at_ms", static_cast<double>(rec.at_ns) / kNsPerMs);
                w.string("network", net_name);
                w.unsigned_integer("id", rec.id);
                w.string("id_hex", format_can_id_hex(rec.id, rec.extended()));
                w.boolean("extended", rec.extended());
                w.unsigned_integer("dlc", rec.dlc);
                w.string("data", format_data_hex(std::span<const std::uint8_t>(rec.data.data(), rec.data_len)));
                w.boolean("rtr", rec.rtr());
                w.boolean("fd", rec.fd());
                if (rec.extended())
                {
                    write_j1939(w, "j1939", rec.id);
                }
                else
                {
                    w.null("j1939");
                }
                w.end_object();

                if (entry.prev_data)
                {
                    w.string("prev_data", format_data_hex(*entry.prev_data));
                }
                else
                {
                    w.null("prev_data");
                }
                if (entry.prev_dlc)
                {
                    w.unsigned_integer("prev_dlc", *entry.prev_dlc);
                }
                else
                {
                    w.null("prev_dlc");
                }
                w.unsigned_integer("count", entry.count);
                write_opt_ns(w, "last_interval_ns", entry.last_interval_ns);
                if (entry.last_interval_ns)
                {
                    w.real("last_interval_ms", static_cast<double>(*entry.last_interval_ns) / kNsPerMs);
                }
                else
                {
                    w.null("last_interval_ms");
                }
                write_opt_ns(w, "last_at_ns", entry.last_at_ns);
                if (entry.last_at_ns)
                {
                    w.real("last_at_ms", static_cast<double>(*entry.last_at_ns) / kNsPerMs);
                }
                else
                {
                    w.null("last_at_ms");
                }
                w.end_object();
            }
            w.end_array();
            w.unsigned_integer("overflow", res.overflow);
            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }

        std::ostringstream out;
        for (const CanLatestEntry& entry : res.entries)
        {
            const CanFrameRecord& rec = entry.latest;
            const std::string_view net_name =
                rec.net_idx < res.can_networks.size() ? std::string_view(res.can_networks[rec.net_idx]) : std::string_view{};
            out << net_name << "\t" << format_can_id_hex(rec.id, rec.extended()) << "\tcount=" << entry.count
                << "\tdlc=" << static_cast<unsigned>(rec.dlc) << "\t"
                << format_data_hex(std::span<const std::uint8_t>(rec.data.data(), rec.data_len)) << "\n";
        }
        return {cli::kExitOk, out.str(), {}};
    }

    if (action == "stats")
    {
        reject_options(args, action,
                       {"da-kind", "from-ns", "to-ns", "direction", "after-seq", "before-seq", "limit",
                        "scan-limit-chunks", "bucket-count", "max-keys", "max-diffs"},
                       {"extended", "rtr", "fd", "exact"}, {"network", "can-id", "pgn", "sa", "da"});
        if (pos.size() != 2)
        {
            throw cli::UsageError("can-log stats takes exactly one <file>");
        }
        const std::optional<std::uint64_t> max_ids =
            args.optional_u64("max-ids", std::numeric_limits<std::uint32_t>::max());

        CanLogFileReader reader;
        if (auto fail = open_or_fail(reader, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanStatsResult res;
        try
        {
            res = reader.stats();
        }
        catch (const std::runtime_error& e)
        {
            return {cli::kExitSetupFailed, {}, "error: " + std::string(e.what()) + "\n"};
        }
        std::vector<const CanIdStats*> std_ids;
        for (const CanIdStats& g : res.by_id)
        {
            if (!g.extended)
            {
                std_ids.push_back(&g);
            }
        }
        const auto cap = [&](std::size_t n) -> std::size_t {
            return max_ids ? std::min<std::size_t>(n, static_cast<std::size_t>(*max_ids)) : n;
        };
        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            w.integer("format", kCanLogFormatVersion);
            w.string("source", "can_log");
            w.boolean("complete", res.complete);
            write_retention(w, res.retention);
            write_network_summaries(w, res.can_networks);
            w.unsigned_integer("total", res.retention.retained_frames);
            w.unsigned_integer("scanned_frames", res.scanned_frames);
            w.unsigned_integer("scanned_chunks", res.scanned_chunks);
            w.begin_object("by_network");
            for (const auto& [name, cnt] : res.by_network)
            {
                w.unsigned_integer(name, cnt);
            }
            w.end_object();

            const std::size_t id_take = cap(res.by_id.size());
            w.begin_object("by_id");
            w.begin_array("items");
            for (std::size_t i = 0; i < id_take; ++i)
            {
                write_id_stat_item(w, res.by_id[i]);
            }
            w.end_array();
            write_paged_tail(w, res.by_id.size(), id_take, max_ids);
            w.end_object();

            const std::size_t std_take = cap(std_ids.size());
            w.begin_object("by_standard_id");
            w.begin_array("items");
            for (std::size_t i = 0; i < std_take; ++i)
            {
                write_id_stat_item(w, *std_ids[i]);
            }
            w.end_array();
            write_paged_tail(w, std_ids.size(), std_take, max_ids);
            w.end_object();

            const std::size_t pgn_take = cap(res.by_pgn.size());
            w.begin_object("by_pgn");
            w.begin_array("items");
            for (std::size_t i = 0; i < pgn_take; ++i)
            {
                const CanPgnStats& g = res.by_pgn[i];
                w.begin_object();
                w.string("network", g.network);
                w.unsigned_integer("pgn", g.pgn);
                w.string("pgn_hex", format_pgn_hex(g.pgn));
                w.unsigned_integer("count", g.count);
                w.begin_array("sources");
                for (const std::uint8_t sa : g.sources)
                {
                    w.string("", format_u8_hex(sa));
                }
                w.end_array();
                w.integer("first_at_ns", g.first_at_ns);
                w.integer("last_at_ns", g.last_at_ns);
                w.real("first_ms", static_cast<double>(g.first_at_ns) / kNsPerMs);
                w.real("last_ms", static_cast<double>(g.last_at_ns) / kNsPerMs);
                w.end_object();
            }
            w.end_array();
            write_paged_tail(w, res.by_pgn.size(), pgn_take, max_ids);
            w.end_object();

            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }
        std::ostringstream out;
        out << "frames=" << res.scanned_frames << " chunks=" << res.scanned_chunks
            << " unique_ids=" << res.by_id.size() << " unique_pgns=" << res.by_pgn.size()
            << " complete=" << (res.complete ? "true" : "false") << "\n";
        return {cli::kExitOk, out.str(), {}};
    }

    if (action == "diff")
    {
        reject_options(args, action,
                       {"da-kind", "direction", "after-seq", "before-seq", "limit", "scan-limit-chunks", "bucket-count",
                        "max-keys", "max-ids"},
                       {"extended", "rtr", "fd", "exact"}, {"network", "can-id", "pgn", "sa", "da"});
        if (pos.size() != 3)
        {
            throw cli::UsageError("can-log diff takes exactly two files: <file1> <file2>");
        }
        CanDiffOptions opts{};
        opts.from_ns = parse_optional_i64(args, "from-ns");
        opts.to_ns = parse_optional_i64(args, "to-ns");
        if (opts.from_ns && opts.to_ns && *opts.from_ns > *opts.to_ns)
        {
            throw cli::UsageError("--from-ns (" + std::to_string(*opts.from_ns) + ") must be <= --to-ns (" +
                                  std::to_string(*opts.to_ns) + ")");
        }
        opts.max_diffs = static_cast<std::size_t>(args.u64("max-diffs", 20, std::numeric_limits<std::uint32_t>::max()));

        CanLogFileReader reader_a;
        if (auto fail = open_or_fail(reader_a, pos[1]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanLogFileReader reader_b;
        if (auto fail = open_or_fail(reader_b, pos[2]); fail.exit_code != cli::kExitOk)
        {
            return fail;
        }
        CanDiffResult res;
        try
        {
            res = diff_can_logs(reader_a, reader_b, opts);
        }
        catch (const std::runtime_error& e)
        {
            return {cli::kExitSetupFailed, {}, "error: " + std::string(e.what()) + "\n"};
        }
        const std::uint64_t diff_total = res.total_before + res.total_after;
        const bool truncated = res.total_before > opts.max_diffs || res.total_after > opts.max_diffs;
        if (as_json)
        {
            json::JsonWriter w(true);
            w.begin_object();
            w.boolean("identical", res.identical);
            w.string("source_before", "can_log");
            w.string("source_after", "can_log");
            w.boolean("scan_limited", false);
            w.boolean("requested_evicted_before", res.requested_evicted_before);
            w.boolean("requested_evicted_after", res.requested_evicted_after);
            w.begin_array("only_before");
            for (const CanDiffFrame& fr : res.only_before)
            {
                write_diff_frame(w, fr);
            }
            w.end_array();
            w.begin_array("only_after");
            for (const CanDiffFrame& fr : res.only_after)
            {
                write_diff_frame(w, fr);
            }
            w.end_array();
            w.unsigned_integer("total_before", res.total_before);
            w.unsigned_integer("total_after", res.total_after);
            w.unsigned_integer("total", diff_total);
            w.unsigned_integer("limit", opts.max_diffs);
            w.boolean("truncated", truncated);
            w.unsigned_integer("fast_skipped_chunks", res.fast_skipped_chunks);
            w.unsigned_integer("scanned_chunks_before", res.scanned_chunks_before);
            w.unsigned_integer("scanned_chunks_after", res.scanned_chunks_after);
            w.end_object();
            return {cli::kExitOk, w.take() + "\n", {}};
        }
        std::ostringstream out;
        out << (res.identical ? "identical" : "different") << " (-" << res.total_before << " / +" << res.total_after
            << ")";
        if (res.requested_evicted_before || res.requested_evicted_after)
        {
            out << " [evicted]";
        }
        out << "\n";
        return {cli::kExitOk, out.str(), {}};
    }

    throw cli::UsageError("unknown can-log action '" + action +
                          "': expected summary, query, buckets, latest, stats, or diff");
}

} // namespace vehicle_sil::launch_cli
