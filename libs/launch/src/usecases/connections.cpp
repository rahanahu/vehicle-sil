// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch connections (connections.hpp): the bridges' lists of where a network can be
// connected, read and passed on, and the outputs for people and as JSON.
#include "vehicle_sil/launch/connections.hpp"

#include "format/exit_codes.hpp"

#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/config/connect.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/process/paths.hpp"

#include "format/check_format.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include <algorithm>
#include <charconv>
#include <cstdio>
#include <limits>
#include <map>
#include <sstream>
#include <system_error>
#include <utility>

namespace vehicle_sil::launch {

namespace {

using vehicle_sil::json::JsonWriter;

/// Reads a list of the form "vehicle_sil_targets": 1 from a parsed text.
class TargetReader
{
public:
    explicit TargetReader(const config::detail::YamlDocument& doc) : tree_(doc.tree()), root_(doc.root()) {}

    TargetList read() const
    {
        if (root_ == ryml::NONE || !tree_.is_map(root_))
        {
            fail("the output is not a JSON object");
        }
        const ryml::id_type version = find(root_, "vehicle_sil_targets");
        if (version == ryml::NONE)
        {
            fail("the key vehicle_sil_targets is missing");
        }
        if (const std::int64_t v = integer(version, "vehicle_sil_targets"); v != kTargetsFormat)
        {
            fail("it is a list of version " + std::to_string(v) + ", and this vehicle_sil_launch reads version " +
                 std::to_string(kTargetsFormat));
        }
        TargetList out;
        out.tool = optional_text(root_, "tool").value_or("");
        out.backend = optional_text(root_, "backend");
        out.source = optional_text(root_, "source");
        const ryml::id_type targets = find(root_, "targets");
        if (targets == ryml::NONE || !tree_.is_seq(targets))
        {
            fail("targets is missing or not an array");
        }
        std::size_t index = 0;
        for (auto item = tree_.first_child(targets); item != ryml::NONE; item = tree_.next_sibling(item), ++index)
        {
            const std::string at = "targets[" + std::to_string(index) + "]";
            if (!tree_.is_map(item))
            {
                fail(at + " is not an object");
            }
            ListedTarget target;
            const std::optional<std::string> value = optional_text(item, "value", at);
            if (!value)
            {
                fail(at + ".value is missing");
            }
            target.value = *value;
            target.label = optional_text(item, "label", at).value_or(target.value);
            target.detail = optional_text(item, "detail", at).value_or("");
            if (const ryml::id_type usable = find(item, "usable"); usable != ryml::NONE)
            {
                target.usable = boolean(usable, at + ".usable");
            }
            target.reason = optional_text(item, "reason", at).value_or("");
            if (const ryml::id_type ethernet = find(item, "ethernet"); ethernet != ryml::NONE && tree_.is_map(ethernet))
            {
                target.pcap_name = optional_text(ethernet, "pcap_name", at + ".ethernet").value_or("");
            }
            std::size_t can_count = 0;
            std::size_t value_count = 0;
            std::size_t usable_count = 0;
            bool any_virtual_value = false;
            bool any_can_virtual_target = false;
            ryml::id_type first_can = ryml::NONE;
            for (auto child = tree_.first_child(item); child != ryml::NONE; child = tree_.next_sibling(child))
            {
                const ryml::csubstr k = tree_.key(child);
                const std::string_view key(k.str == nullptr ? "" : k.str, k.len);
                if (key == "value")
                {
                    ++value_count;
                    if (!is_null(child) && is_scalar(child) && tree_.is_val_quoted(child) &&
                        config::xl_virtual_channel_number(NetworkKind::Can, config::detail::to_string(tree_.val(child)),
                                                          config::Os::Windows))
                    {
                        any_virtual_value = true;
                    }
                }
                else if (key == "usable")
                {
                    ++usable_count;
                }
                else if (key == "can")
                {
                    ++can_count;
                    if (first_can == ryml::NONE)
                    {
                        first_can = child;
                    }
                    if (tree_.is_map(child))
                    {
                        for (auto sub = tree_.first_child(child); sub != ryml::NONE; sub = tree_.next_sibling(sub))
                        {
                            const ryml::csubstr sk = tree_.key(sub);
                            if (std::string_view(sk.str == nullptr ? "" : sk.str, sk.len) == "target" &&
                                !is_null(sub) && is_scalar(sub) && tree_.is_val_quoted(sub) &&
                                config::detail::to_string(tree_.val(sub)) == "virtual")
                            {
                                any_can_virtual_target = true;
                            }
                        }
                    }
                }
            }
            if (can_count > 1)
            {
                ListedCanTarget malformed;
                malformed.malformed = true;
                malformed.malformed_reason = at + " has duplicate key 'can'";
                if (any_can_virtual_target || any_virtual_value)
                {
                    malformed.target = "virtual";
                }
                target.can = std::move(malformed);
            }
            else if (first_can != ryml::NONE && !is_null(first_can))
            {
                target.can = read_can_metadata(first_can, at + ".can");
            }
            if ((target.can.has_value() || any_virtual_value) && (value_count > 1 || usable_count > 1))
            {
                if (!target.can)
                {
                    target.can.emplace();
                }
                if (!target.can->malformed)
                {
                    target.can->malformed = true;
                    target.can->malformed_reason =
                        at + " has duplicate key '" + std::string(value_count > 1 ? "value" : "usable") + "'";
                }
                if (any_virtual_value)
                {
                    target.can->target = "virtual";
                }
            }
            out.targets.push_back(std::move(target));
        }
        if (const ryml::id_type notes = find(root_, "notes"); notes != ryml::NONE && !is_null(notes))
        {
            if (!tree_.is_seq(notes))
            {
                fail("notes is not an array");
            }
            for (auto item = tree_.first_child(notes); item != ryml::NONE; item = tree_.next_sibling(item))
            {
                out.notes.push_back(text(item, "a note"));
            }
        }
        if (const ryml::id_type error = find(root_, "error"); error != ryml::NONE && !is_null(error))
        {
            if (!tree_.is_map(error))
            {
                fail("error is not an object or null");
            }
            out.error_code = optional_text(error, "code", "error").value_or("");
            out.error_message = optional_text(error, "message", "error").value_or("");
            if (out.error_code.empty())
            {
                out.error_code = "failed";
            }
        }
        return out;
    }

private:
    [[noreturn]] static void fail(const std::string& what) { throw config::DescriptionError(what); }

    ryml::id_type find(ryml::id_type node, const char* key) const
    {
        return tree_.find_child(node, ryml::csubstr(key, std::char_traits<char>::length(key)));
    }

    bool is_scalar(ryml::id_type node) const { return tree_.has_val(node) && !tree_.is_container(node); }
    bool is_null(ryml::id_type node) const
    {
        return is_scalar(node) && !tree_.is_val_quoted(node) && tree_.val_is_null(node);
    }

    std::int64_t integer(ryml::id_type node, const std::string& what) const
    {
        const std::string value = is_scalar(node) && !tree_.is_val_quoted(node) ? config::detail::to_string(tree_.val(node)) : "";
        std::int64_t out = 0;
        const char* end = value.data() + value.size();
        const auto [ptr, ec] = std::from_chars(value.data(), end, out);
        if (value.empty() || ec != std::errc{} || ptr != end)
        {
            fail(what + " is not an integer");
        }
        return out;
    }

    std::string text(ryml::id_type node, const std::string& what) const
    {
        if (!is_scalar(node) || !tree_.is_val_quoted(node))
        {
            fail(what + " is not a string");
        }
        return config::detail::to_string(tree_.val(node));
    }

    bool boolean(ryml::id_type node, const std::string& what) const
    {
        const std::string value = is_scalar(node) && !tree_.is_val_quoted(node) ? config::detail::to_string(tree_.val(node)) : "";
        if (value != "true" && value != "false")
        {
            fail(what + " is not true or false");
        }
        return value == "true";
    }

    /// The string `key` of `node`, or empty if it is missing or null.
    std::optional<std::string> optional_text(ryml::id_type node, const char* key, const std::string& at = {}) const
    {
        const ryml::id_type child = find(node, key);
        if (child == ryml::NONE || is_null(child))
        {
            return std::nullopt;
        }
        return text(child, (at.empty() ? "" : at + ".") + key);
    }

    ListedCanTarget read_can_metadata(ryml::id_type can, const std::string& at) const
    {
        ListedCanTarget out;
        if (!tree_.is_map(can))
        {
            out.malformed = true;
            out.malformed_reason = at + " is not an object";
            return out;
        }
        const auto mark_malformed = [&](std::string reason) {
            if (!out.malformed)
            {
                out.malformed = true;
                out.malformed_reason = std::move(reason);
            }
        };
        const auto parse_opt_str = [&](ryml::id_type child, const char* key, std::optional<std::string>& dst) {
            if (is_null(child))
            {
                return;
            }
            if (!is_scalar(child) || !tree_.is_val_quoted(child))
            {
                mark_malformed(at + "." + key + " is not a string");
                return;
            }
            dst = config::detail::to_string(tree_.val(child));
        };
        const auto parse_opt_u32 = [&](ryml::id_type child, const char* key, std::optional<std::uint32_t>& dst) {
            if (is_null(child))
            {
                return;
            }
            const std::string raw = is_scalar(child) && !tree_.is_val_quoted(child)
                                        ? config::detail::to_string(tree_.val(child))
                                        : std::string{};
            std::uint64_t parsed = 0;
            const char* end = raw.data() + raw.size();
            const auto [ptr, ec] = std::from_chars(raw.data(), end, parsed);
            if (raw.empty() || ec != std::errc{} || ptr != end ||
                parsed > std::numeric_limits<std::uint32_t>::max())
            {
                mark_malformed(at + "." + key + " is not a non-negative 32-bit integer");
                return;
            }
            dst = static_cast<std::uint32_t>(parsed);
        };
        bool seen_target = false;
        bool seen_number = false;
        bool seen_hw_type = false;
        bool seen_hw_index = false;
        bool seen_hw_channel = false;
        bool seen_serial = false;
        for (auto child = tree_.first_child(can); child != ryml::NONE; child = tree_.next_sibling(child))
        {
            const ryml::csubstr k = tree_.key(child);
            const std::string_view key(k.str == nullptr ? "" : k.str, k.len);
            if (key == "target")
            {
                if (seen_target)
                {
                    mark_malformed(at + " has duplicate key 'target'");
                    if (!is_null(child) && is_scalar(child) && tree_.is_val_quoted(child) &&
                        config::detail::to_string(tree_.val(child)) == "virtual")
                    {
                        out.target = "virtual";
                    }
                }
                else
                {
                    seen_target = true;
                    parse_opt_str(child, "target", out.target);
                }
            }
            else if (key == "number")
            {
                if (seen_number)
                {
                    mark_malformed(at + " has duplicate key 'number'");
                }
                else
                {
                    seen_number = true;
                    parse_opt_u32(child, "number", out.number);
                }
            }
            else if (key == "hw_type")
            {
                if (seen_hw_type)
                {
                    mark_malformed(at + " has duplicate key 'hw_type'");
                }
                else
                {
                    seen_hw_type = true;
                    parse_opt_u32(child, "hw_type", out.hw_type);
                }
            }
            else if (key == "hw_index")
            {
                if (seen_hw_index)
                {
                    mark_malformed(at + " has duplicate key 'hw_index'");
                }
                else
                {
                    seen_hw_index = true;
                    parse_opt_u32(child, "hw_index", out.hw_index);
                }
            }
            else if (key == "hw_channel")
            {
                if (seen_hw_channel)
                {
                    mark_malformed(at + " has duplicate key 'hw_channel'");
                }
                else
                {
                    seen_hw_channel = true;
                    parse_opt_u32(child, "hw_channel", out.hw_channel);
                }
            }
            else if (key == "serial")
            {
                if (seen_serial)
                {
                    mark_malformed(at + " has duplicate key 'serial'");
                }
                else
                {
                    seen_serial = true;
                    parse_opt_u32(child, "serial", out.serial);
                }
            }
        }
        return out;
    }

    const ryml::Tree& tree_;
    ryml::id_type root_;
};

/// Writes the value `node` of `tree` as the member `key` (an element if "") with every key it has:
/// a quoted scalar as a string, the others as null, true, false or a number.
void write_node(JsonWriter& w, std::string_view key, const ryml::Tree& tree, ryml::id_type node)
{
    if (tree.is_map(node))
    {
        w.begin_object(key);
        for (auto child = tree.first_child(node); child != ryml::NONE; child = tree.next_sibling(child))
        {
            const std::string name = config::detail::to_string(tree.key(child));
            if (!name.empty()) // "" would start an element of an array
            {
                write_node(w, name, tree, child);
            }
        }
        w.end_object();
        return;
    }
    if (tree.is_seq(node))
    {
        w.begin_array(key);
        for (auto child = tree.first_child(node); child != ryml::NONE; child = tree.next_sibling(child))
        {
            write_node(w, {}, tree, child);
        }
        w.end_array();
        return;
    }
    const std::string value = tree.has_val(node) ? config::detail::to_string(tree.val(node)) : std::string{};
    if (tree.has_val(node) && tree.is_val_quoted(node))
    {
        w.string(key, value);
        return;
    }
    if (!tree.has_val(node) || tree.val_is_null(node))
    {
        w.null(key);
        return;
    }
    if (value == "true" || value == "false")
    {
        w.boolean(key, value == "true");
        return;
    }
    const char* end = value.data() + value.size();
    std::int64_t integer = 0;
    if (const auto [ptr, ec] = std::from_chars(value.data(), end, integer); ec == std::errc{} && ptr == end)
    {
        w.integer(key, integer);
        return;
    }
    double real = 0;
    if (const auto [ptr, ec] = std::from_chars(value.data(), end, real); ec == std::errc{} && ptr == end)
    {
        w.real(key, real);
        return;
    }
    w.string(key, value);
}

/// Writes the list `node` (its object) as the member `key`, every key as write_node() does, but for
/// the targets that the launcher made unusable (ListedTarget::refused): "usable": false and their
/// "reason" (added if the bridge wrote none).
void write_list(JsonWriter& w, std::string_view key, const ryml::Tree& tree, ryml::id_type node, const TargetList& list)
{
    w.begin_object(key);
    for (auto child = tree.first_child(node); child != ryml::NONE; child = tree.next_sibling(child))
    {
        const std::string name = config::detail::to_string(tree.key(child));
        if (name.empty())
        {
            continue;
        }
        if (name != "targets" || !tree.is_seq(child))
        {
            write_node(w, name, tree, child);
            continue;
        }
        w.begin_array(name);
        std::size_t index = 0;
        for (auto item = tree.first_child(child); item != ryml::NONE; item = tree.next_sibling(item), ++index)
        {
            const ListedTarget* listed = index < list.targets.size() ? &list.targets[index] : nullptr;
            if (listed == nullptr || !tree.is_map(item))
            {
                write_node(w, {}, tree, item);
                continue;
            }
            const ListedTarget* target = listed->refused ? listed : nullptr;
            w.begin_object();
            bool usable = false;
            bool reason = false;
            for (auto member = tree.first_child(item); member != ryml::NONE; member = tree.next_sibling(member))
            {
                const std::string m = config::detail::to_string(tree.key(member));
                if (m == "value")
                {
                    // What --connect takes: with the backend's prefix where the target needs one.
                    w.string(m, listed->value);
                }
                else if (m == "usable" && target != nullptr)
                {
                    w.boolean(m, false);
                    usable = true;
                }
                else if (m == "reason" && target != nullptr)
                {
                    w.string(m, target->reason);
                    reason = true;
                }
                else if (!m.empty())
                {
                    write_node(w, m, tree, member);
                }
            }
            if (target != nullptr && !usable)
            {
                w.boolean("usable", false);
            }
            if (target != nullptr && !reason)
            {
                w.string("reason", target->reason);
            }
            w.end_object();
        }
        w.end_array();
    }
    w.end_object();
}

/// `text` of a bridge for a line, harmless on a terminal: C0 controls, DEL, and every byte above
/// 0x7F of a text that is not UTF-8, as \xNN; the controls of detail::unicode_control_at() (C1,
/// the direction of text) as \u{NNNN}.
std::string shown(std::string_view text)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    const bool utf8 = vehicle_sil::detail::is_utf8(text);
    std::string out;
    for (std::size_t i = 0; i < text.size(); ++i)
    {
        const auto byte = static_cast<unsigned char>(text[i]);
        if (const std::size_t control = utf8 ? config::detail::unicode_control_at(text.substr(i)) : 0; control != 0)
        {
            // U+0080..U+009F: C2 xx; U+202A..U+202E, U+2066..U+2069: E2 80|81 xx.
            const unsigned code = control == 2 ? static_cast<unsigned char>(text[i + 1])
                                               : 0x2000u + ((static_cast<unsigned char>(text[i + 1]) & 0x3Fu) << 6) +
                                                     (static_cast<unsigned char>(text[i + 2]) & 0x3Fu);
            char u[16];
            std::snprintf(u, sizeof(u), "\\u{%04X}", code);
            out += u;
            i += control - 1;
        }
        else if (byte < 0x20 || byte == 0x7F || (!utf8 && byte >= 0x80))
        {
            out += std::string("\\x") + kHex[byte >> 4] + kHex[byte & 0xF];
        }
        else
        {
            out += text[i];
        }
    }
    return out;
}

/// The depth of the deepest object or array in `tree` under `node` (1 for one that holds scalars).
std::size_t depth_of(const ryml::Tree& tree, ryml::id_type node)
{
    std::size_t deepest = 0;
    std::vector<std::pair<ryml::id_type, std::size_t>> open{{node, 1}};
    while (!open.empty())
    {
        const auto [at, depth] = open.back();
        open.pop_back();
        if (!tree.is_container(at))
        {
            continue;
        }
        deepest = std::max(deepest, depth);
        for (auto child = tree.first_child(at); child != ryml::NONE; child = tree.next_sibling(child))
        {
            open.emplace_back(child, depth + 1);
        }
    }
    return deepest;
}

/// The line of a tool's standard error that says why (detail::LastLine), or "".
std::string last_line(const std::string& text)
{
    std::istringstream in(text);
    std::string line;
    config::detail::LastLine last;
    while (std::getline(in, line))
    {
        last.add(line);
    }
    return last.text();
}

/// Why --connect cannot name the network `name`, or empty: it takes the name up to the first '=',
/// and the command line takes an argument that starts with "--" for an option.
std::optional<std::string> network_problem(std::string_view name)
{
    if (name.find('=') != std::string_view::npos)
    {
        return std::string("the network's name has '=', and --connect takes the network's name up to the first '=': "
                           "rename the network (a name without '=')");
    }
    if (name.rfind("--", 0) == 0)
    {
        return std::string("the network's name starts with '--', which the command line takes for an option: rename the "
                           "network");
    }
    return std::nullopt;
}

/// The lines of one network's list, for people.
std::string list_text(const NetworkConnections& network)
{
    const TargetList& list = *network.list;
    std::string out;
    std::vector<std::vector<std::string>> rows;
    std::vector<std::string> refused;
    std::vector<std::string> notes;
    // A name that --connect cannot give: one line for the network, not one per target.
    const std::optional<std::string> unnamed = network_problem(network.name);
    if (unnamed && !list.targets.empty())
    {
        refused.push_back("  cannot be connected with --connect: " + *unnamed);
    }
    for (const ListedTarget& target : list.targets)
    {
        if (unnamed)
        {
            continue;
        }
        if (!target.usable)
        {
            refused.push_back("  cannot be used: " + shown(target.value) + "  (" +
                              shown(target.reason.empty() ? std::string("the bridge cannot use it") : target.reason) + ")");
            continue;
        }
        const std::string argument = network.name + "=" + target.value;
        std::string connect = "  --connect ";
        if (const std::optional<std::string> quoted = quoted_for_shells(argument))
        {
            connect += *quoted;
        }
        else
        {
            connect += quoted_for_sh(argument);
            notes.push_back("  note: the line of " + shown(target.value) +
                            " is quoted for sh: PowerShell and cmd read one of \" $ ` % ! \\ \xE2\x80\x9C \xE2\x80\x9D \xE2\x80\x9E in it "
                            "otherwise, so quote it as your shell needs");
        }
        std::string about = target.label != target.value && !target.label.empty() ? shown(target.label) : std::string{};
        if (!target.detail.empty())
        {
            about += (about.empty() ? "" : "; ") + shown(target.detail);
        }
        rows.push_back(about.empty() ? std::vector<std::string>{connect} : std::vector<std::string>{connect, about});
    }
    out += detail::table_text(rows);
    for (const std::string& line : refused)
    {
        out += line + "\n";
    }
    for (const std::string& line : notes)
    {
        out += line + "\n";
    }
    for (const std::string& note : list.notes)
    {
        out += "  note: " + shown(note) + "\n";
    }
    if (!list.error_code.empty())
    {
        out += "  cannot list: " + shown(list.error_message) + " [" + shown(list.error_code) + "]\n";
    }
    else if (list.targets.empty())
    {
        out += "  nothing listed: " + network.tool + " found nothing to connect to on this computer\n";
    }
    return out;
}

} // namespace

std::vector<std::string> list_arguments(NetworkKind kind, std::string_view backend)
{
    switch (kind)
    {
    case NetworkKind::Ethernet:
        return {"--list-targets", "--backend", std::string(backend), "--json"};
    case NetworkKind::Can:
        return {"--list-targets", "--json"};
    case NetworkKind::Lin:
        break;
    }
    return {};
}

TargetList read_target_list(std::string_view json)
{
    const auto first = json.find_first_not_of(" \t\r\n");
    if (first == std::string_view::npos)
    {
        throw config::DescriptionError("the output is empty");
    }
    if (json[first] != '{')
    {
        throw config::DescriptionError("the output is not a JSON object");
    }
    try
    {
        const config::detail::YamlDocument doc(json);
        if (doc.root() != ryml::NONE && depth_of(doc.tree(), doc.root()) > kMaxListDepth)
        {
            throw config::DescriptionError("it is nested deeper than " + std::to_string(kMaxListDepth) + " levels");
        }
        TargetList out = TargetReader(doc).read();
        out.json = std::string(json);
        return out;
    }
    catch (const config::detail::YamlSyntaxError& e)
    {
        throw config::DescriptionError("the output is not valid JSON (line " + std::to_string(e.line()) + ": " + e.message() + ")");
    }
}

TargetList failed_list(std::string_view tool, std::string_view code, std::string message)
{
    TargetList out;
    out.tool = std::string(tool);
    out.error_code = std::string(code);
    out.error_message = std::move(message);
    JsonWriter w(true);
    w.begin_object();
    w.integer("vehicle_sil_targets", kTargetsFormat);
    w.string("tool", out.tool);
    w.null("backend");
    w.null("source");
    w.begin_array("targets");
    w.end_array();
    w.begin_array("notes");
    w.end_array();
    w.begin_object("error");
    w.string("code", out.error_code);
    w.string("message", out.error_message);
    w.end_object();
    w.end_object();
    out.json = w.take();
    return out;
}

TargetList interpret_list(NetworkKind kind, std::string_view tool, const config::DescribeRun& run)
{
    if (run.start_error)
    {
        return failed_list(tool, "tool-cannot-start",
                           run.command_text + " could not be started (" + *run.start_error +
                               "): check that the bridge runs on this computer");
    }
    if (!run.exit_code)
    {
        return failed_list(tool, "tool-timeout",
                           run.command_text + " did not end within " + std::to_string(run.timeout.count()) +
                               " ms, so it was stopped: run that command yourself to see what it waits for");
    }
    if (const std::string dll = run.signal ? std::string{} : config::detail::dll_start_failure(*run.exit_code); !dll.empty())
    {
        // Windows did not start it; its standard error is empty.
        return failed_list(tool, "tool-cannot-start", run.command_text + " " + dll + ": " + config::detail::bridge_dll_fix(kind));
    }
    try
    {
        TargetList list = read_target_list(run.standard_output);
        if (list.error_code.empty() && (run.signal || *run.exit_code != 0))
        {
            const std::string line = last_line(run.standard_error);
            return failed_list(tool, "tool-bad-output",
                               run.command_text +
                                   (run.signal ? " was ended by signal " + std::to_string(*run.signal)
                                               : " ended with exit code " + std::to_string(*run.exit_code)) +
                                   " without reporting an error in its list" +
                                   (line.empty() ? std::string{} : "; it wrote: " + line) +
                                   ": check the bridge and driver, or use the bridge built with the vehicle-sil of this "
                                   "vehicle_sil_launch");
        }
        return list;
    }
    catch (const config::DescriptionError& e)
    {
        const std::string line = last_line(run.standard_error);
        return failed_list(tool, "tool-bad-output",
                           run.command_text + " wrote no list that vehicle_sil_launch reads (" + e.what() + ")" +
                               (run.signal         ? ", and was ended by signal " + std::to_string(*run.signal)
                                : *run.exit_code != 0 ? ", and ended with exit code " + std::to_string(*run.exit_code)
                                                      : std::string{}) +
                               (line.empty() ? std::string{} : "; it wrote: " + line) +
                               ": use the bridge built with the vehicle-sil of this vehicle_sil_launch");
    }
}

config::XlVirtualResolution resolve_xl_virtual_from_list(const TargetList& list)
{
    config::XlVirtualResolution out;
    if (!list.error_code.empty())
    {
        out.error = (list.tool.empty() ? std::string("vehicle_sil_vector_xl_bridge") : list.tool) +
                    " could not list targets (" + list.error_code + "): " + list.error_message;
        return out;
    }
    for (std::size_t i = 0; i < list.targets.size(); ++i)
    {
        const ListedTarget& row = list.targets[i];
        const std::optional<std::uint32_t> value_virtual_number =
            config::xl_virtual_channel_number(NetworkKind::Can, row.value, config::Os::Windows);
        const bool can_says_virtual = row.can && row.can->target && *row.can->target == "virtual";
        if (!value_virtual_number && !can_says_virtual)
        {
            continue;
        }
        const std::string at = "targets[" + std::to_string(i) + "] ('" + row.value + "')";
        if (!row.usable)
        {
            out.error = at + " is not usable in the XL target list" +
                        (row.reason.empty() ? std::string{} : " (" + row.reason + ")");
            return out;
        }
        if (!row.can)
        {
            out.error = at + " is missing the 'can' metadata object in the XL target list";
            return out;
        }
        if (row.can->malformed)
        {
            out.error = at + " has malformed 'can' metadata in the XL target list (" + row.can->malformed_reason + ")";
            return out;
        }
        if (!row.can->target || *row.can->target != "virtual")
        {
            out.error = at + " has inconsistent can.target in the XL target list (expected \"virtual\")";
            return out;
        }
        if (!row.can->number || *row.can->number == 0)
        {
            out.error = at + " is missing a valid positive can.number in the XL target list";
            return out;
        }
        if (!value_virtual_number || *value_virtual_number != *row.can->number)
        {
            out.error = at + " has inconsistent value and can.number (" + std::to_string(*row.can->number) +
                        ") in the XL target list";
            return out;
        }
        if (!row.can->hw_type || !row.can->hw_index || !row.can->serial || !row.can->hw_channel)
        {
            out.error = at + " is missing one or more required XL fields (hw_type, hw_index, serial, hw_channel) in "
                             "targets[].can";
            return out;
        }
        out.channels.push_back(config::XlVirtualChannelIdentity{
            *row.can->number, *row.can->hw_type, *row.can->hw_index, *row.can->serial, *row.can->hw_channel});
    }
    return out;
}

std::optional<std::string> refused_target(std::string_view network, NetworkKind kind, const ListedTarget& target, config::Os os)
{
    if (std::optional<std::string> problem = network_problem(network))
    {
        return problem;
    }
    if (std::optional<std::string> problem = config::target_problem(kind, target.value, os))
    {
        return "--connect does not take it: " + *problem;
    }
    return std::nullopt;
}

void refuse_targets(std::string_view network, NetworkKind kind, TargetList& list, config::Os os)
{
    for (ListedTarget& target : list.targets)
    {
        if (!target.usable)
        {
            continue;
        }
        if (std::optional<std::string> why = refused_target(network, kind, target, os))
        {
            target.usable = false;
            target.reason = std::move(*why);
            target.refused = true;
        }
    }
}

void prefix_targets(NetworkKind kind, std::string_view backend, TargetList& list, config::Os os)
{
    for (ListedTarget& target : list.targets)
    {
        const config::ConnectTarget read = config::read_connect_target(kind, target.value, os);
        if (read.none || read.prefixed || read.backend != backend)
        {
            target.value = std::string(backend) + ":" + target.value;
        }
    }
}

std::optional<config::Finding> unknown_network(const config::SimulationConfig& config, std::string_view network)
{
    std::vector<std::string> names;
    for (const config::NetworkConfig& n : config.networks)
    {
        if (n.name == network)
        {
            return std::nullopt;
        }
        names.push_back(n.name);
    }
    std::string message = "--network names the network '" + std::string(network) + "', which the file does not have";
    if (const std::string close = config::detail::closest(network, names); !close.empty())
    {
        message += ": did you mean '" + close + "'? (the networks: " + config::detail::join(names) + ")";
    }
    else
    {
        message += names.empty() ? std::string(": the file has no networks") : ": the networks are " + config::detail::join(names);
    }
    return config::Finding{config::Severity::Error, "usage", std::move(message), 0, "", ""};
}

std::vector<NetworkConnections> connections_of(const config::SimulationConfig& config, const std::optional<std::string>& network,
                                               const config::ConnectTools& tools, const std::vector<std::string>* only)
{
    // Each bridge once for each backend: where it is, and its list.
    std::map<std::string, std::pair<std::filesystem::path, TargetList>, std::less<>> asked;
    std::vector<NetworkConnections> out;
    for (const config::NetworkConfig& n : config.networks)
    {
        if ((network && n.name != *network) ||
            (only && std::find(only->begin(), only->end(), n.name) == only->end()))
        {
            continue;
        }
        NetworkConnections entry;
        entry.name = n.name;
        if (!n.valid)
        {
            out.push_back(std::move(entry));
            continue;
        }
        entry.kind = n.kind;
        const std::vector<const config::ConnectBackend*> backends = config::listed_backends(n.kind, tools.os);
        if (backends.empty())
        {
            // No bridge for the kind (LIN): SIL Kit only.
            entry.no_bridge = config::no_bridge_here(n.kind, {}, tools.os).value_or("");
            out.push_back(std::move(entry));
            continue;
        }
        for (const config::ConnectBackend* backend : backends)
        {
            const std::string tool(backend->tool);
            const std::string key = tool + " " + std::string(backend->name);
            auto it = asked.find(key);
            if (it == asked.end())
            {
                std::optional<std::filesystem::path> path = tools.find ? tools.find(tool) : std::nullopt;
                TargetList list =
                    path ? interpret_list(n.kind, tool, tools.describe(*path, list_arguments(n.kind, backend->name)))
                         : failed_list(tool, "tool-missing",
                                       tool + " is " + config::tool_not_found(tools.launcher_dir) + ": " + config::tool_missing_fix(tool));
                it = asked.emplace(key, std::make_pair(path.value_or(std::filesystem::path{}), std::move(list))).first;
            }
            NetworkConnections one = entry;
            one.backend = std::string(backend->name);
            one.tool = tool;
            one.tool_path = it->second.first;
            one.list = it->second.second;
            prefix_targets(n.kind, backend->name, *one.list, tools.os);
            refuse_targets(n.name, n.kind, *one.list, tools.os);
            out.push_back(std::move(one));
        }
    }
    return out;
}

namespace {

RequestedTarget requested_bad(const config::ConnectRequest& request, bool from_request_file, std::string code,
                              std::string reason)
{
    return RequestedTarget{request.network, request.target, false, std::move(code), std::move(reason), from_request_file};
}

/// The part of a target that names the device, for comparing two targets of one backend.
std::string device_name(NetworkKind kind, std::string_view selector, config::Os os)
{
    std::string out(selector);
    if (kind == NetworkKind::Ethernet && os == config::Os::Windows)
    {
        for (char& c : out)
        {
            c = (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
        }
    }
    return out;
}

RequestedTarget check_one(const std::vector<NetworkConnections>& entries, const config::ConnectRequest& request,
                          config::Os os, bool from_request_file, bool virtual_side = false)
{
    const std::string option = virtual_side ? "--connect-virtual" : "--connect";
    const std::string fix_source =
        from_request_file ? std::string("fix the request file") : "fix " + option + " " + request.network;
    const NetworkConnections& first = entries.front();
    if (!first.kind)
    {
        return requested_bad(request, from_request_file, "list-failed",
                             "the kind of " + request.network +
                                 " in the configuration file has an error, so nothing was listed for it: fix the file "
                                 "(vehicle_sil_launch check says what is wrong)");
    }
    const NetworkKind kind = *first.kind;
    if (virtual_side && kind != NetworkKind::Ethernet)
    {
        return requested_bad(request, from_request_file, "target-bad",
                             "virtual interfaces can only be selected for Ethernet networks: " + fix_source);
    }
    if (const std::optional<std::string> none = config::no_bridge_here(kind, {}, os); none && config::listed_backends(kind, os).empty())
    {
        return requested_bad(request, from_request_file, "target-bad",
                             "no target can be connected for " + request.network + " (" + *none + "): " +
                                 (from_request_file
                                      ? std::string("take it out of the request file, or give none")
                                      : "leave " + option + " " + request.network + " out, or give " +
                                            request.network + "=none"));
    }
    if (const std::optional<std::string> problem = config::target_problem(kind, request.target, os))
    {
        return requested_bad(request, from_request_file, "target-bad",
                             *problem + ": " +
                                 (from_request_file ? "fix the target of " + request.network + " in the request file"
                                                    : fix_source));
    }
    const config::ConnectTarget wanted = virtual_side ? config::read_virtual_target(request.target, os)
                                                       : config::read_connect_target(kind, request.target, os);
    const NetworkConnections* entry = nullptr;
    std::string listed;
    for (const NetworkConnections& one : entries)
    {
        if (one.backend == wanted.backend && one.list)
        {
            entry = &one;
        }
        if (!one.backend.empty())
        {
            listed += (listed.empty() ? "" : ", ") + one.backend;
        }
    }
    if (entry == nullptr)
    {
        return requested_bad(request, from_request_file, "target-not-listed",
                             std::string(wanted.backend) + " is not a backend that is listed for " + request.network +
                                 " on this computer (listed: " + listed + "): choose a target of one of them from the list, or " +
                                 fix_source);
    }
    const TargetList& list = *entry->list;
    if (!list.error_code.empty())
    {
        return requested_bad(request, from_request_file, "list-failed",
                             entry->tool + " could not list its targets (" + list.error_code + "): " + list.error_message +
                                 ": fix that first, then ask again");
    }
    const std::string name = device_name(kind, wanted.selector, os);
    for (const ListedTarget& target : list.targets)
    {
        const config::ConnectTarget read = config::read_connect_target(kind, target.value, os);
        const bool npcap_alias = wanted.backend == "npcap" && !target.pcap_name.empty() &&
            config::connect_device_key(kind, target.pcap_name, os) ==
                config::connect_device_key(kind, request.target, os);
        if (read.backend != wanted.backend || (device_name(kind, read.selector, os) != name && !npcap_alias))
        {
            continue;
        }
        if (target.usable)
        {
            return RequestedTarget{request.network, request.target, true, {}, {}, from_request_file};
        }
        return requested_bad(request, from_request_file, "target-unusable",
                             request.target + " is listed for " + request.network + " but cannot be used (" +
                                 (target.reason.empty() ? std::string("the bridge cannot use it") : target.reason) +
                                 "): choose a usable target from the list, or " + fix_source);
    }
    std::string reason = request.target + " is not in the list of " + entry->tool + " (" + entry->backend + ") for " +
                         request.network + ": choose a target from the list, or " + fix_source;
    // A prefix of another kind belongs to the selector. Explain it only after the literal lookup failed.
    const auto colon = wanted.selector.find(':');
    if (wanted.backend == "socketcan" && colon != std::string_view::npos &&
        config::find_backend(NetworkKind::Ethernet, wanted.selector.substr(0, colon)))
    {
        reason += ". '" + std::string(wanted.selector.substr(0, colon + 1)) +
                  "' is an Ethernet backend prefix. On CAN it is part of the interface name. "
                  "For SocketCAN, give the interface name alone or socketcan:<interface>";
    }
    return requested_bad(request, from_request_file, "target-not-listed", std::move(reason));
}

} // namespace

std::map<std::string, std::string> resolve_ethernet_aliases_from_list(const TargetList& list)
{
    std::map<std::string, std::string> out;
    if (!list.error_code.empty())
    {
        return out;
    }
    for (const ListedTarget& target : list.targets)
    {
        if (!target.usable || target.pcap_name.empty())
        {
            continue;
        }
        const auto key = config::connect_device_key(NetworkKind::Ethernet, "npcap:" + target.value, config::Os::Windows);
        const auto device = config::connect_device_key(NetworkKind::Ethernet, "npcap:" + target.pcap_name, config::Os::Windows);
        if (!key.empty() && !device.empty() && key != device)
        {
            out.emplace(key, device);
        }
    }
    return out;
}

std::vector<RequestedTarget> check_requested(const std::vector<NetworkConnections>& listed,
                                             std::span<const config::ConnectRequest> requests, config::Os os,
                                             const config::RequestOrigin& origin)
{
    std::vector<RequestedTarget> out;
    for (const config::ConnectRequest& request : requests)
    {
        if (!request.connects())
        {
            continue;
        }
        std::vector<NetworkConnections> entries;
        std::copy_if(listed.begin(), listed.end(), std::back_inserter(entries),
                     [&](const NetworkConnections& n) { return n.name == request.network; });
        if (!entries.empty())
        {
            const bool from_file =
                std::find(origin.connected.begin(), origin.connected.end(), request.network) != origin.connected.end();
            const auto fields_problem = [&](const config::ConnectRequest& side) {
                return entries.front().kind
                    ? config::ethernet_fields_problem(*entries.front().kind, side, os) : std::nullopt;
            };
            if (request.target != config::kNoTarget)
            {
                config::ConnectRequest physical = request;
                physical.virtual_target.reset();
                const auto problem = fields_problem(physical);
                out.push_back(problem ? requested_bad(physical, from_file, "target-bad", *problem)
                                      : check_one(entries, physical, os, from_file));
            }
            if (request.virtual_target)
            {
                const config::ConnectRequest side{request.network, *request.virtual_target};
                const auto problem = fields_problem(config::ConnectRequest{
                    request.network, std::string(config::kNoTarget), {}, request.virtual_target, true});
                RequestedTarget result = problem ? requested_bad(side, from_file, "target-bad", *problem)
                                                  : check_one(entries, side, os, from_file, true);
                result.virtual_side = true;
                out.push_back(std::move(result));
            }
        }
    }
    return out;
}

ConnectionsReport list_connections_for(const config::SimulationConfig& config, const std::string& shown_as,
                                       const ConnectionsOptions& options, const config::ConnectTools& tools,
                                       std::vector<config::Finding> read_errors)
{
    ConnectionsReport report;
    report.file = shown_as;
    report.readable = true;
    if (options.network)
    {
        if (std::optional<config::Finding> unknown = unknown_network(config, *options.network))
        {
            report.usage = true;
            report.findings.push_back(std::move(*unknown));
            return report;
        }
    }
    const bool has_request = options.request.has_value() || !options.connect.empty();
    std::vector<config::ConnectRequest> requested;
    std::vector<std::string> only;
    config::RequestOrigin origin;
    if (has_request)
    {
        std::vector<std::string> from_file;
        std::vector<config::ConnectRequest> merged = merge_connect(
            options.connect,
            options.request ? std::span<const config::ConnectRequest>(options.request->intent.connect)
                            : std::span<const config::ConnectRequest>{},
            &from_file);
        // Listing uses only connect. A pin must not turn an unused file network into an error.
        for (auto& link : merged)
        {
            link.expect_xl.reset();
        }
        if (options.request)
        {
            origin.file = options.request->shown;
            origin.connected = std::move(from_file);
        }
        config::ConfigConnect counted = config::connect_for_config(config, merged, origin);
        for (config::Finding& note : counted.notes)
        {
            report.findings.push_back(std::move(note));
        }
        // Validate explicit CLI --connect networks before stripping kNoTarget ("none") and before
        // --network filtering so unknown networks always fail with connect-network (exit 1).
        for (config::ConnectRequest& r : counted.connect)
        {
            if (std::optional<config::Finding> unknown = config::unknown_connect_network(config, r))
            {
                report.findings.push_back(std::move(*unknown));
                continue;
            }
            if (!r.connects())
            {
                continue;
            }
            only.push_back(r.network);
            requested.push_back(std::move(r));
        }
        if (options.network)
        {
            const bool asked = std::find(only.begin(), only.end(), *options.network) != only.end();
            only = {*options.network};
            if (!asked)
            {
                requested.clear(); // a network the request does not connect: its list, nothing to check
            }
        }
    }
    report.per_network = connections_of(config, options.network, tools, has_request ? &only : nullptr);
    if (has_request)
    {
        std::erase_if(requested, [&](const config::ConnectRequest& r) { return options.network && r.network != *options.network; });
        std::string cli_option = "--connect";
        if (!options.connect.empty())
        {
            const bool has_virtual = std::any_of(options.connect.begin(), options.connect.end(),
                                                 [](const config::ConnectRequest& r) {
                                                     return r.virtual_target.has_value() || r.virtual_option;
                                                 });
            if (has_virtual)
            {
                const bool has_physical = std::any_of(options.connect.begin(), options.connect.end(),
                                                      [](const config::ConnectRequest& r) {
                                                          return (!r.target.empty() && r.target != config::kNoTarget) ||
                                                                 r.physical_option ||
                                                                 (!r.virtual_target.has_value() && !r.virtual_option);
                                                      });
                cli_option = has_physical ? "--connect / --connect-virtual" : "--connect-virtual";
            }
        }
        report.request = ConnectionsRequest{options.request ? options.request->shown : std::string{},
                                            check_requested(report.per_network, requested, tools.os, origin),
                                            std::move(cli_option)};
    }
    // The file's errors, as check reports them: a network with an error may be missing above.
    for (config::Finding& finding : read_errors)
    {
        if (finding.severity == config::Severity::Error)
        {
            report.findings.push_back(std::move(finding));
        }
    }
    config::sort_findings(report.findings);
    return report;
}

ConnectionsReport list_connections(const std::filesystem::path& path, const std::string& shown_as,
                                   const ConnectionsOptions& options)
{
    ConnectionsReport report;
    report.file = shown_as;
    std::string text;
    if (const std::string problem = read_config_file(path, text); !problem.empty())
    {
        report.findings.push_back(config::Finding{config::Severity::Error, "file", problem, 0, "", ""});
        return report;
    }
    // No variant: every variant has the networks of the common part.
    config::ConfigRead read = config::read_config(text, {}, config::config_input_format_for_path(path),
                                                  peer_files_in_directory(path.parent_path()));
    if (!read.config)
    {
        report.findings = std::move(read.findings);
        return report;
    }
    const config::ConnectTools tools = bridge_tools(options.tool_directory, options.list_timeout);
    return list_connections_for(*read.config, shown_as, options, tools, std::move(read.findings));
}

bool ConnectionsReport::incomplete() const
{
    // No bridge on this computer (tool-missing) is part of the answer, not a failure.
    return std::any_of(per_network.begin(), per_network.end(),
                       [](const NetworkConnections& n) {
                           return !n.kind ||
                                  (n.list && !n.list->error_code.empty() && n.list->error_code != "tool-missing");
                       }) ||
           std::any_of(findings.begin(), findings.end(), [](const config::Finding& f) { return f.severity == config::Severity::Error; });
}

bool ConnectionsReport::request_unusable() const
{
    return request && std::any_of(request->connect.begin(), request->connect.end(),
                                  [](const RequestedTarget& t) { return !t.usable; });
}

int ConnectionsReport::exit_code() const { return exit_code_of(*this); }

std::optional<std::string> quoted_for_shells(std::string_view word)
{
    const auto plain = [](char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' ||
               c == '.' || c == ':' || c == '/' || c == '=' || c == '+';
    };
    if (!word.empty() && std::all_of(word.begin(), word.end(), plain))
    {
        return std::string(word);
    }
    for (std::size_t i = 0; i < word.size(); ++i)
    {
        const auto byte = static_cast<unsigned char>(word[i]);
        const char c = word[i];
        if (byte < 0x20 || byte == 0x7F || c == '"' || c == '$' || c == '`' || c == '%' || c == '!')
        {
            return std::nullopt;
        }
        // PowerShell takes the quotation marks U+201C, U+201D and U+201E for '"' (E2 80 9C..9E).
        if (byte == 0xE2 && i + 2 < word.size() && static_cast<unsigned char>(word[i + 1]) == 0x80 &&
            static_cast<unsigned char>(word[i + 2]) >= 0x9C && static_cast<unsigned char>(word[i + 2]) <= 0x9E)
        {
            return std::nullopt;
        }
        // sh: in double quotes, a backslash before these takes it away (and one at the end the closing quote).
        if (c == '\\' && (i + 1 == word.size() || word[i + 1] == '"' || word[i + 1] == '$' || word[i + 1] == '`' ||
                          word[i + 1] == '\\'))
        {
            return std::nullopt;
        }
    }
    return "\"" + std::string(word) + "\"";
}

std::string quoted_for_sh(std::string_view word)
{
    std::string out = "'";
    for (const char c : word)
    {
        out += c == '\'' ? std::string("'\\''") : std::string(1, c);
    }
    return out + "'";
}

namespace {

/// The line under a network's heading that says whether the requested target can be used.
std::string requested_line(const ConnectionsRequest& request, const RequestedTarget& target)
{
    const std::string argument = target.network + "=" + target.target;
    const std::string connect = (target.virtual_side ? "--connect-virtual " : "--connect ") +
        quoted_for_shells(argument).value_or(quoted_for_sh(argument));
    std::string out = (target.from_request_file && !request.file.empty())
                          ? "  requested in " + shown(request.file) + ": " + connect + "  "
                          : "  requested: " + connect + "  ";
    out += target.usable ? "usable\n" : "not usable: " + shown(target.reason) + " [" + target.code + "]\n";
    return out;
}

} // namespace

std::string format_connections_text(const ConnectionsReport& report)
{
    if (!report.readable || report.usage)
    {
        return detail::findings_text(report.file, report.findings) + (report.usage ? "" : "cannot read " + report.file + "\n");
    }
    std::string out =
        report.file +
        (report.per_network.empty()
             ? std::string(report.request
                               ? (report.request->file.empty()
                                      ? ": " +
                                            (report.request->option.empty() ? std::string("--connect")
                                                                            : report.request->option) +
                                            " connects no network of the file, so there is nothing to list\n"
                                      : ": the request connects no network of the file, so there is nothing to list\n")
                               : ": the file has no networks, so there is nothing to connect\n")
             : std::string(": where each network can be connected on this computer\n"));
    std::vector<std::string> told;
    // The request's selections go under the first heading of their network.
    const auto request_line = [&](const std::string& name) {
        std::string line;
        if (report.request && std::find(told.begin(), told.end(), name) == told.end())
        {
            told.push_back(name);
            for (const RequestedTarget& target : report.request->connect)
            {
                if (target.network == name)
                {
                    line += requested_line(*report.request, target);
                }
            }
        }
        return line;
    };
    for (const NetworkConnections& network : report.per_network)
    {
        if (!network.kind)
        {
            out += network.name + ": its kind in the file has an error, so nothing is listed: vehicle_sil_launch check " +
                   report.file + " says what is wrong\n" + request_line(network.name);
            continue;
        }
        if (!network.list)
        {
            out += network.name + " (" + to_string(*network.kind) + "): SIL Kit only (" + network.no_bridge + ")\n" +
                   request_line(network.name);
            continue;
        }
        const TargetList& list = *network.list;
        std::string about = network.tool;
        if (list.backend)
        {
            about += ", " + *list.backend + (list.source ? ": " + *list.source : std::string{});
        }
        out += network.name + " (" + to_string(*network.kind) + "; " + shown(about) + "):\n";
        out += request_line(network.name);
        out += list_text(network);
    }
    if (!report.findings.empty())
    {
        // The file's errors, explicit --connect unknown-network errors, and request-file notes.
        out += "\n" + detail::findings_text(report.file, report.findings);
        if (std::any_of(report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
                return f.severity == config::Severity::Error && f.code != "connect-network";
            }))
        {
            out += "the file has errors: the list above has the networks that could be read\n";
        }
    }
    return out;
}

std::string format_connections_json(const ConnectionsReport& report)
{
    JsonWriter w;
    const auto optional_text = [&w](std::string_view key, const std::string& value) {
        if (value.empty())
        {
            w.null(key);
        }
        else
        {
            w.string(key, value);
        }
    };
    w.begin_object();
    w.integer("vehicle_sil_connections", kConnectionsFormat);
    w.string("vehicle_sil", version());
    optional_text("file", report.file);
    w.string("result", report.usage         ? "usage"
                       : !report.readable   ? "unreadable"
                       : report.incomplete() || report.request_unusable() ? "failed"
                                             : "listed");
    if (report.request)
    {
        w.begin_object("request");
        optional_text("file", report.request->file);
        w.begin_array("connect");
        for (const RequestedTarget& target : report.request->connect)
        {
            w.begin_object();
            w.string("network", target.network);
            w.string("target", target.target);
            if (target.virtual_side)
            {
                w.string("side", "virtual");
            }
            w.boolean("usable", target.usable);
            optional_text("code", target.code);
            optional_text("reason", target.reason);
            w.end_object();
        }
        w.end_array();
        w.end_object();
    }
    w.begin_array("networks");
    for (const NetworkConnections& network : report.per_network)
    {
        w.begin_object();
        w.string("name", network.name);
        optional_text("kind", network.kind ? std::string(to_string(*network.kind)) : std::string{});
        optional_text("tool", network.tool);
        optional_text("backend", network.backend);
        optional_text("tool_path", network.tool_path.empty() ? std::string{} : process::shown_path(network.tool_path));
        bool written = false;
        if (network.list)
        {
            try
            {
                const config::detail::YamlDocument doc(network.list->json);
                if (const ryml::id_type root = doc.root(); root != ryml::NONE && doc.tree().is_map(root))
                {
                    write_list(w, "list", doc.tree(), root, *network.list);
                    written = true;
                }
            }
            catch (const config::detail::YamlSyntaxError&)
            {
                // read_target_list() and failed_list() give JSON only.
            }
        }
        if (!written)
        {
            w.null("list");
        }
        w.end_object();
    }
    w.end_array();
    detail::write_findings_json(w, report.file, report.findings);
    w.end_object();
    std::string out = w.take();
    out += '\n';
    return out;
}

} // namespace vehicle_sil::launch
