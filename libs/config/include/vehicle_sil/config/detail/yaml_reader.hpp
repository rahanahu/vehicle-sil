// SPDX-License-Identifier: MIT
//
// What the readers of the configuration (config.cpp) and of a scenario (scenario.cpp) share: the
// findings they collect, the YAML they refuse (anchors and aliases), a key written twice, an
// unknown key with its "did you mean", and how a value is shown and read as an integer. A new
// reader derives from it too, so that these messages and their lines stay the same. Internal.
#pragma once

#include "vehicle_sil/config/config.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <map>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

class YamlReader
{
protected:
    /// Reads `doc`; the findings go to `findings`.
    YamlReader(const YamlDocument& doc, std::vector<Finding>& findings) : findings_(findings), doc_(doc), tree_(doc.tree()) {}
    virtual ~YamlReader() = default;

    virtual const YamlDocument& doc() const noexcept { return doc_; }
    virtual const ryml::Tree& tree() const noexcept { return tree_; }

    // --- findings ---

    virtual void add(Severity severity, std::string code, std::size_t line, std::string message, std::string participant = {},
                     std::string network = {})
    {
        findings_.push_back(Finding{severity, std::move(code), std::move(message), line, std::move(participant),
                                    std::move(network)});
    }
    void error(std::string code, std::size_t line, std::string message, std::string participant = {}, std::string network = {})
    {
        add(Severity::Error, std::move(code), line, std::move(message), std::move(participant), std::move(network));
    }

    /// The lines of the anchors and aliases under `node` (and of `node` itself), in order.
    void find_references(ryml::id_type node, std::vector<std::size_t>& lines) const
    {
        if (tree().is_ref(node) || tree().has_anchor(node) || (tree().has_key(node) && tree().key(node) == "<<"))
        {
            lines.push_back(doc().line(node));
        }
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            find_references(child, lines);
        }
    }

    /// false (and an error) if `key` was seen before in this mapping.
    bool first_occurrence(std::map<std::string, std::size_t>& seen, const std::string& key, ryml::id_type node,
                          const std::string& prefix = {})
    {
        const auto [it, inserted] = seen.emplace(key, doc().line(node));
        if (!inserted)
        {
            error("duplicate-key", doc().line(node),
                  prefix + "'" + key + "' appears twice (first at line " + std::to_string(it->second) +
                      "); keep one of them");
        }
        return inserted;
    }

    /// The error of a key that is not one of `known` (the keys of this mapping).
    void unknown_key(ryml::id_type node, const std::string& key, const std::string& prefix,
                     const std::vector<std::string>& known)
    {
        const std::string guess = detail::closest(key, known);
        error("unknown-key", doc().line(node),
              prefix + "unknown key '" + key + "': " +
                  (guess.empty() ? "remove it, or use one of the keys here (" + join(known) + ")"
                                 : "did you mean '" + guess + "'? (the keys here: " + join(known) + ")"));
    }

    // --- values ---

    bool is_scalar(ryml::id_type node) const { return tree().has_val(node) && !tree().is_container(node); }
    bool is_null(ryml::id_type node) const { return is_scalar(node) && tree().val_is_null(node); }

    /// How a value is shown in a message: 'text', the text "text" (quoted), or what it is.
    std::string shown_value(ryml::id_type node) const
    {
        if (tree().is_map(node))
        {
            return "a mapping";
        }
        if (tree().is_seq(node))
        {
            return "a list";
        }
        if (is_null(node))
        {
            return "empty";
        }
        const std::string text = detail::to_string(tree().val(node));
        return tree().is_val_quoted(node) ? "the text \"" + text + "\"" : "'" + text + "'";
    }

    /// `text` as a decimal integer (with an optional '-').
    static bool read_integer(const std::string& text, std::int64_t& value)
    {
        const char* end = text.data() + text.size();
        const auto [ptr, ec] = std::from_chars(text.data(), end, value);
        return !text.empty() && ec == std::errc{} && ptr == end;
    }

    /// How a text reads as a hexadecimal integer.
    struct Hex
    {
        enum class Kind
        {
            None,     ///< not hexadecimal
            Read,     ///< "0x1F" or "0X1f": `magnitude` is its value, at most INT64_MAX
            Negative, ///< "-0x10": `magnitude` is the value without the '-'
            TooLarge, ///< more than INT64_MAX (with or without a '-')
        };
        Kind kind = Kind::None;
        std::uint64_t magnitude = 0;
    };

    /// `text` as "0x" or "0X" and hexadecimal digits only (no '+', no '_', not empty). Other
    /// prefixes (0o, 0b) read as None.
    static Hex read_hex(const std::string& text)
    {
        const bool negative = !text.empty() && text.front() == '-';
        const std::size_t at = negative ? 1 : 0;
        if (text.size() < at + 3 || text[at] != '0' || (text[at + 1] != 'x' && text[at + 1] != 'X') ||
            !std::all_of(text.begin() + static_cast<std::ptrdiff_t>(at + 2), text.end(),
                         [](char c) { return std::isxdigit(static_cast<unsigned char>(c)) != 0; }))
        {
            return {};
        }
        Hex out;
        const char* end = text.data() + text.size();
        const auto [ptr, ec] = std::from_chars(text.data() + at + 2, end, out.magnitude, 16);
        if (ec != std::errc{} || ptr != end || out.magnitude > static_cast<std::uint64_t>(INT64_MAX))
        {
            out.kind = Hex::Kind::TooLarge;
            return out;
        }
        out.kind = negative ? Hex::Kind::Negative : Hex::Kind::Read;
        return out;
    }

    /// `text` as a finite decimal number ("1", "-2.5", "1e3").
    static bool read_number(const std::string& text, double& value)
    {
        const bool plain = !text.empty() && std::all_of(text.begin(), text.end(), [](char c) {
            return std::isdigit(static_cast<unsigned char>(c)) != 0 || c == '.' || c == 'e' || c == 'E' || c == '-' || c == '+';
        }) && (std::isdigit(static_cast<unsigned char>(text.front())) != 0 || text.front() == '-');
        const char* end = text.data() + text.size();
        const auto [ptr, ec] = std::from_chars(text.data(), end, value);
        return plain && ec == std::errc{} && ptr == end && std::isfinite(value);
    }

    /// An unquoted decimal integer (with an optional '-').
    bool plain_integer(ryml::id_type node, std::int64_t& value) const
    {
        return is_scalar(node) && !tree().is_val_quoted(node) && !is_null(node) &&
               read_integer(detail::to_string(tree().val(node)), value);
    }

    /// An unquoted finite decimal number ("1", "-2.5", "1e3").
    bool plain_number(ryml::id_type node, double& value) const
    {
        return is_scalar(node) && !tree().is_val_quoted(node) && !is_null(node) &&
               read_number(detail::to_string(tree().val(node)), value);
    }

    /// True if an unquoted YAML 1.2 Core Schema scalar would be parsed as null, bool, int, or float
    /// rather than a string (matches CoreLoader in tests/schema/test_schemas.py).
    static bool is_yaml12_non_string(std::string_view text)
    {
        if (text.empty() || text == "~" || text == "null" || text == "Null" || text == "NULL" ||
            text == "true" || text == "True" || text == "TRUE" || text == "false" || text == "False" ||
            text == "FALSE" || text == ".nan" || text == ".NaN" || text == ".NAN")
        {
            return true;
        }
        std::size_t i = 0;
        if (text[i] == '+' || text[i] == '-')
        {
            ++i;
        }
        if (i == text.size())
        {
            return false;
        }
        const std::string_view body = text.substr(i);
        if (body == ".inf" || body == ".Inf" || body == ".INF")
        {
            return true;
        }
        if (i == 0 && text.size() > 2 && text[0] == '0' && text[1] == 'o')
        {
            return std::all_of(text.begin() + 2, text.end(), [](char c) { return c >= '0' && c <= '7'; });
        }
        if (i == 0 && text.size() > 2 && text[0] == '0' && text[1] == 'x')
        {
            return std::all_of(text.begin() + 2, text.end(),
                               [](char c) { return std::isxdigit(static_cast<unsigned char>(c)) != 0; });
        }
        if (std::all_of(body.begin(), body.end(), [](char c) { return std::isdigit(static_cast<unsigned char>(c)) != 0; }))
        {
            return true;
        }
        std::size_t p = 0;
        if (body[p] == '.')
        {
            ++p;
            if (p == body.size() || std::isdigit(static_cast<unsigned char>(body[p])) == 0)
            {
                return false;
            }
            while (p < body.size() && std::isdigit(static_cast<unsigned char>(body[p])) != 0)
            {
                ++p;
            }
        }
        else if (std::isdigit(static_cast<unsigned char>(body[p])) != 0)
        {
            while (p < body.size() && std::isdigit(static_cast<unsigned char>(body[p])) != 0)
            {
                ++p;
            }
            if (p < body.size() && body[p] == '.')
            {
                ++p;
                while (p < body.size() && std::isdigit(static_cast<unsigned char>(body[p])) != 0)
                {
                    ++p;
                }
            }
        }
        else
        {
            return false;
        }
        if (p < body.size())
        {
            if (body[p] != 'e' && body[p] != 'E')
            {
                return false;
            }
            ++p;
            if (p < body.size() && (body[p] == '+' || body[p] == '-'))
            {
                ++p;
            }
            if (p == body.size() || std::isdigit(static_cast<unsigned char>(body[p])) == 0)
            {
                return false;
            }
            while (p < body.size() && std::isdigit(static_cast<unsigned char>(body[p])) != 0)
            {
                ++p;
            }
        }
        return p == body.size();
    }

    // --- CAN selective fault rules ---

    /// Reads a "faults" list (of simulation.yaml, a scenario, or a run request). Rejects unknown
    /// keys, duplicate keys, missing required keys, and invalid types/ranges. Entries with valid
    /// field syntax are returned (cross-field / topology rules are checked by check_faults()).
    std::vector<CanFaultConfig> read_faults(ryml::id_type node, const std::string& prefix = {},
                                            bool require_quoted_strings = false)
    {
        static const std::vector<std::string> kFaultKeys = {
            "network", "participant", "controller", "direction", "from_ms", "until_ms"};
        std::vector<CanFaultConfig> out;
        if (!tree().is_seq(node))
        {
            error("value", doc().line(node),
                  prefix + "faults must be a list of CAN fault rules ([{ network: CAN1, participant: Engine, direction: "
                           "both, from_ms: 100, until_ms: 500 }]), not " +
                      shown_value(node));
            return out;
        }
        const auto read_non_empty_string = [&](ryml::id_type child, const std::string& at, const std::string& key,
                                               std::string& value) -> bool {
            if (!is_scalar(child) || is_null(child))
            {
                error("value", doc().line(child), at + ": " + key + " must be a non-empty string, not " + shown_value(child));
                return false;
            }
            const bool isQuoted = tree().is_val_quoted(child);
            if (require_quoted_strings && !isQuoted)
            {
                error("value", doc().line(child), at + ": " + key + " must be a non-empty string, not " + shown_value(child));
                return false;
            }
            const std::string text = detail::to_string(tree().val(child));
            if (text.empty() || (!require_quoted_strings && !isQuoted && is_yaml12_non_string(text)))
            {
                error("value", doc().line(child), at + ": " + key + " must be a non-empty string, not " + shown_value(child));
                return false;
            }
            const auto control = std::find_if(text.begin(), text.end(), [](char c) {
                return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
            });
            if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
            {
                error("value", doc().line(child),
                      at + ": " + key + " must be UTF-8 text on one line without control characters");
                return false;
            }
            value = text;
            return true;
        };
        std::size_t index = 0;
        for (auto item = tree().first_child(node); item != ryml::NONE; item = tree().next_sibling(item), ++index)
        {
            const std::string at = prefix + "faults[" + std::to_string(index) + "]";
            const std::size_t itemLine = doc().line(item);
            if (!tree().is_map(item))
            {
                error("value", itemLine,
                      at + " must be a mapping with network, participant, direction, from_ms and until_ms, not " +
                          shown_value(item));
                continue;
            }
            CanFaultConfig entry;
            entry.line = itemLine;
            bool ok = true;
            bool hasNetwork = false;
            bool hasParticipant = false;
            bool hasDirection = false;
            bool hasFrom = false;
            bool hasUntil = false;
            std::map<std::string, std::size_t> seen;
            for (auto child = tree().first_child(item); child != ryml::NONE; child = tree().next_sibling(child))
            {
                const std::string key = detail::to_string(tree().key(child));
                if (!first_occurrence(seen, key, child, at + ": "))
                {
                    ok = false;
                    continue;
                }
                if (key == "network")
                {
                    hasNetwork = true;
                    ok = read_non_empty_string(child, at, key, entry.network) && ok;
                }
                else if (key == "participant")
                {
                    hasParticipant = true;
                    ok = read_non_empty_string(child, at, key, entry.participant) && ok;
                }
                else if (key == "controller")
                {
                    std::string controller;
                    if (read_non_empty_string(child, at, key, controller))
                    {
                        entry.controller = std::move(controller);
                    }
                    else
                    {
                        ok = false;
                    }
                }
                else if (key == "direction")
                {
                    hasDirection = true;
                    const bool validScalar = is_scalar(child) && !is_null(child) &&
                                             (!require_quoted_strings || tree().is_val_quoted(child));
                    const std::optional<CanFaultDirection> dir =
                        validScalar ? can_fault_direction_named(detail::to_string(tree().val(child))) : std::nullopt;
                    if (dir)
                    {
                        entry.direction = *dir;
                    }
                    else
                    {
                        error("value", doc().line(child),
                              at + ": direction must be tx, rx or both, not " + shown_value(child));
                        ok = false;
                    }
                }
                else if (key == "from_ms" || key == "until_ms")
                {
                    const bool isFrom = key == "from_ms";
                    if (isFrom)
                    {
                        hasFrom = true;
                    }
                    else
                    {
                        hasUntil = true;
                    }
                    const std::int64_t min = isFrom ? 0 : 1;
                    std::int64_t value = 0;
                    if (!plain_integer(child, value) || value < min || value > kMaxMillis)
                    {
                        error("value", doc().line(child),
                              at + ": " + key + " must be an integer from " + std::to_string(min) + " to " +
                                  std::to_string(kMaxMillis) + ", not " + shown_value(child));
                        ok = false;
                    }
                    else if (isFrom)
                    {
                        entry.from_ms = value;
                    }
                    else
                    {
                        entry.until_ms = value;
                    }
                }
                else
                {
                    unknown_key(child, key, at + ": ", kFaultKeys);
                    ok = false;
                }
            }
            if (!hasNetwork)
            {
                error("missing-key", itemLine, at + " has no network: add network: <CAN network name>");
                ok = false;
            }
            if (!hasParticipant)
            {
                error("missing-key", itemLine, at + " has no participant: add participant: <participant name>");
                ok = false;
            }
            if (!hasDirection)
            {
                error("missing-key", itemLine, at + " has no direction: add direction: tx, rx or both");
                ok = false;
            }
            if (!hasFrom)
            {
                error("missing-key", itemLine, at + " has no from_ms: add from_ms: <start time in ms>");
                ok = false;
            }
            if (!hasUntil)
            {
                error("missing-key", itemLine, at + " has no until_ms: add until_ms: <end time in ms>");
                ok = false;
            }
            if (ok)
            {
                out.push_back(std::move(entry));
            }
        }
        return out;
    }

    // --- parameters ---

    /// A "params" mapping (of the configuration, of a variant, of a scenario): each name with its
    /// value as written. An entry with an error is left out (and reported).
    std::vector<ParamValue> read_params(ryml::id_type node, const std::string& prefix, ParamSource source)
    {
        std::vector<ParamValue> out;
        if (!tree().is_map(node))
        {
            error("value", doc().line(node),
                  prefix + "params must be a mapping of parameter names to values (params: { idle_rpm: 800 }), not " +
                      shown_value(node));
            return out;
        }
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            ParamValue param;
            param.name = detail::to_string(tree().key(child));
            param.source = source;
            param.line = doc().line(child);
            if (!first_occurrence(seen, param.name, child, prefix + "params: "))
            {
                continue;
            }
            if (!is_param_name(param.name))
            {
                error("value", param.line,
                      prefix + "params: '" + param.name +
                          "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a scenario "
                          "writes it in ${...}");
                continue;
            }
            if (!is_scalar(child) || is_null(child))
            {
                error("value", param.line,
                      prefix + "params: " + param.name + " must be one value (a number, true or false, or a text), not " +
                          shown_value(child));
                continue;
            }
            param.text = detail::to_string(tree().val(child));
            param.quoted = tree().is_val_quoted(child);
            if (param.text.find("${") != std::string::npos)
            {
                error("value", param.line,
                      prefix + "params: " + param.name + " is " + shown_value(child) +
                          ", but a parameter's value cannot use another parameter (${...}): write the value out");
                continue;
            }
            out.push_back(std::move(param));
        }
        return out;
    }

    std::vector<Finding>& findings_;

private:
    const YamlDocument& doc_;
    const ryml::Tree& tree_;
};

} // namespace vehicle_sil::config::detail
