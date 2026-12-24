// SPDX-License-Identifier: MIT
#include "vehicle_sil/vector_xl/channel_selection.hpp"

#include "vehicle_sil/json/json_writer.hpp"

#include <charconv>
#include <cstdio>

namespace vehicle_sil::vector_xl {

namespace {

std::optional<std::uint32_t> parse_u32_decimal(std::string_view text) noexcept
{
    if (text.empty())
    {
        return std::nullopt;
    }
    for (const char c : text)
    {
        if (c < '0' || c > '9')
        {
            return std::nullopt;
        }
    }
    std::uint32_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, value, 10);
    if (ec != std::errc{} || ptr != end)
    {
        return std::nullopt;
    }
    return value;
}

std::string tuple_text(std::uint32_t hw_type, std::uint32_t hw_index, std::uint32_t serial, std::uint32_t hw_channel)
{
    return "hwType=" + std::to_string(hw_type) + " hwIndex=" + std::to_string(hw_index) +
           " serial=" + std::to_string(serial) + " hwChannel=" + std::to_string(hw_channel);
}

} // namespace

std::string_view to_string(XlTarget target) noexcept
{
    return target == XlTarget::Virtual ? "virtual" : "physical";
}

std::optional<XlTarget> parse_xl_target(std::string_view text) noexcept
{
    if (text == "virtual")
    {
        return XlTarget::Virtual;
    }
    if (text == "physical")
    {
        return XlTarget::Physical;
    }
    return std::nullopt;
}

std::optional<ExpectedXlChannel> parse_expected_xl_channel(std::string_view text) noexcept
{
    std::uint32_t parts[4]{};
    std::size_t pos = 0;
    for (std::size_t i = 0; i < 4; ++i)
    {
        const std::size_t comma = text.find(',', pos);
        if (i < 3 && comma == std::string_view::npos)
        {
            return std::nullopt;
        }
        if (i == 3 && comma != std::string_view::npos)
        {
            return std::nullopt;
        }
        const std::string_view field = i < 3 ? text.substr(pos, comma - pos) : text.substr(pos);
        const auto parsed = parse_u32_decimal(field);
        if (!parsed)
        {
            return std::nullopt;
        }
        parts[i] = *parsed;
        if (i < 3)
        {
            pos = comma + 1;
        }
    }
    return ExpectedXlChannel{parts[0], parts[1], parts[2], parts[3]};
}

std::string format_expected_xl_channel(const ExpectedXlChannel& expected)
{
    return std::to_string(expected.hw_type) + "," + std::to_string(expected.hw_index) + "," +
           std::to_string(expected.serial_number) + "," + std::to_string(expected.hw_channel);
}

bool matches_expected_channel(const XlChannelInfo& info, const ExpectedXlChannel& expected) noexcept
{
    return info.hw_type == expected.hw_type && info.hw_index == expected.hw_index &&
           info.serial_number == expected.serial_number && info.hw_channel == expected.hw_channel;
}

std::vector<SelectableChannel> selectable_channels(const std::vector<XlChannelInfo>& channels, XlTarget target)
{
    std::vector<SelectableChannel> result;
    for (const auto& channel : channels)
    {
        if (!channel.can_capable || channel.is_virtual != (target == XlTarget::Virtual))
        {
            continue;
        }
        result.push_back({static_cast<unsigned>(result.size() + 1), channel});
    }
    return result;
}

XlChannelInfo select_channel(const std::vector<XlChannelInfo>& channels, XlTarget target, unsigned number,
                             std::optional<ExpectedXlChannel> expected)
{
    const auto candidates = selectable_channels(channels, target);
    if (number < 1 || number > candidates.size())
    {
        std::string message = "no " + std::string(to_string(target)) + " CAN channel " + std::to_string(number) + "; ";
        if (candidates.empty())
        {
            message += "the XL driver reports no " + std::string(to_string(target)) + " CAN channels";
        }
        else
        {
            message += "available:";
            for (const auto& candidate : candidates)
            {
                message += " " + std::to_string(candidate.number) + "=\"" + candidate.info.name + "\"";
            }
        }
        if (expected)
        {
            message += "; expected " +
                       tuple_text(expected->hw_type, expected->hw_index, expected->serial_number, expected->hw_channel) +
                       ": list the targets again (--list-targets or vehicle_sil_launch connections) and re-select the channel";
        }
        throw ChannelSelectionError(message);
    }

    const XlChannelInfo& chosen = candidates[number - 1].info;
    if (expected)
    {
        if (!matches_expected_channel(chosen, *expected))
        {
            throw ChannelSelectionError(
                std::string(to_string(target)) + " CAN channel " + std::to_string(number) + " is now \"" + chosen.name +
                "\" (" + tuple_text(chosen.hw_type, chosen.hw_index, chosen.serial_number, chosen.hw_channel) +
                "), not expected (" +
                tuple_text(expected->hw_type, expected->hw_index, expected->serial_number, expected->hw_channel) +
                "): refusing to open the port; list the targets again (--list-targets or vehicle_sil_launch connections) "
                "and re-select the channel");
        }
        std::size_t matches = 0;
        for (const auto& candidate : candidates)
        {
            if (matches_expected_channel(candidate.info, *expected))
            {
                ++matches;
            }
        }
        if (matches != 1)
        {
            throw ChannelSelectionError(
                std::string(to_string(target)) + " CAN channel " + std::to_string(number) + " (" +
                tuple_text(expected->hw_type, expected->hw_index, expected->serial_number, expected->hw_channel) +
                ") is ambiguous (" + std::to_string(matches) + " selectable " + std::string(to_string(target)) +
                " CAN channels share the same identity): refusing to open the port; check the Vector XL configuration "
                "and re-select the channel");
        }
    }
    return chosen;
}

std::string device_identity(const XlChannelInfo& channel)
{
    if (channel.is_virtual)
    {
        return "xl-virtual-" + std::to_string(channel.hw_type) + "-" + std::to_string(channel.hw_index);
    }
    return "xl-" + std::to_string(channel.hw_type) + "-" + std::to_string(channel.hw_index) + "-" +
           std::to_string(channel.serial_number) + "-" + std::to_string(channel.hw_channel);
}

namespace {

bridge_runtime::DevicePeers peers_of(const ChannelInUse& in_use, const XlChannelInfo& channel)
{
    return in_use ? in_use(channel) : bridge_runtime::DevicePeers{};
}

} // namespace

std::string format_channel_list(const std::vector<XlChannelInfo>& channels, const ChannelInUse& in_use)
{
    std::string text;
    char line[256];
    for (const XlTarget target : {XlTarget::Virtual, XlTarget::Physical})
    {
        const auto candidates = selectable_channels(channels, target);
        text += std::string(to_string(target)) + " CAN channels (--xl-target " + std::string(to_string(target)) + "):\n";
        if (candidates.empty())
        {
            text += "  (none)\n";
        }
        for (const auto& candidate : candidates)
        {
            const auto& info = candidate.info;
            std::snprintf(line, sizeof(line), "  --xl-channel %u  %-32s hwType=%u hwIndex=%u hwChannel=%u serial=%u %s",
                          candidate.number, info.name.c_str(), info.hw_type, info.hw_index, info.hw_channel,
                          info.serial_number, info.transceiver_name.c_str());
            text += line;
            if (const std::string inUse = bridge_runtime::in_use_text(peers_of(in_use, info)); !inUse.empty())
            {
                // Without the space that the format leaves where the channel has no transceiver name.
                while (!text.empty() && text.back() == ' ')
                {
                    text.pop_back();
                }
                text += "; " + inUse;
            }
            text += "\n";
        }
    }
    return text;
}

namespace {

/// The members before "targets" (the JSON form of interface_list.hpp of the Ethernet bridge).
void begin_targets(json::JsonWriter& w)
{
    w.begin_object();
    w.integer("vehicle_sil_targets", 1);
    w.string("tool", "vehicle_sil_vector_xl_bridge");
    w.null("backend");
    w.null("source");
    w.begin_array("targets");
}

std::string end_targets(json::JsonWriter& w)
{
    std::string out = w.take();
    out += '\n';
    return out;
}

} // namespace

std::string channels_json(const std::vector<XlChannelInfo>& channels, const ChannelInUse& in_use)
{
    json::JsonWriter w;
    begin_targets(w);
    for (const XlTarget target : {XlTarget::Virtual, XlTarget::Physical})
    {
        const std::string name(to_string(target));
        for (const auto& candidate : selectable_channels(channels, target))
        {
            const auto& info = candidate.info;
            const std::string number = std::to_string(candidate.number);
            const bridge_runtime::DevicePeers peers = peers_of(in_use, info);
            const std::string inUse = bridge_runtime::in_use_text(peers);
            w.begin_object();
            w.string("value", name + ":" + number);
            w.string("label", info.name);
            w.string("detail", name + " " + number + "; hwType=" + std::to_string(info.hw_type) +
                                   " hwIndex=" + std::to_string(info.hw_index) + " hwChannel=" + std::to_string(info.hw_channel) +
                                   " serial=" + std::to_string(info.serial_number) +
                                   (info.transceiver_name.empty() ? "" : " " + info.transceiver_name) +
                                   (inUse.empty() ? "" : "; " + inUse));
            w.boolean("usable", true);
            w.null("reason");
            w.boolean("in_use", peers.count > 0);
            w.begin_array("in_use_by");
            for (const auto pid : peers.pids)
            {
                w.integer("", pid);
            }
            w.end_array();
            w.integer("in_use_count", static_cast<std::int64_t>(peers.count));
            w.begin_object("can");
            w.string("target", name);
            w.integer("number", candidate.number);
            w.string("name", info.name);
            w.integer("hw_type", info.hw_type);
            w.integer("hw_index", info.hw_index);
            w.integer("hw_channel", info.hw_channel);
            w.integer("serial", info.serial_number);
            if (info.transceiver_name.empty())
            {
                w.null("transceiver");
            }
            else
            {
                w.string("transceiver", info.transceiver_name);
            }
            w.end_object();
            w.end_object();
        }
    }
    w.end_array();
    w.begin_array("notes");
    w.end_array();
    w.null("error");
    w.end_object();
    return end_targets(w);
}

std::string channels_error_json(std::string_view code, std::string_view message)
{
    json::JsonWriter w;
    begin_targets(w);
    w.end_array();
    w.begin_array("notes");
    w.end_array();
    w.begin_object("error");
    w.string("code", code);
    w.string("message", message);
    w.end_object();
    w.end_object();
    return end_targets(w);
}

} // namespace vehicle_sil::vector_xl
