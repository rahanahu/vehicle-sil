// SPDX-License-Identifier: MIT
//
// Scenario YAML `expect_can:` step parsing, target/signal validation, and step text formatting.
#include "scenario_reader.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario::reader {
namespace {

const std::vector<std::string> kExpectCanKeys = {"network", "j1939", "raw", "match", "expect"};
const std::vector<std::string> kExpectCanJ1939Keys = {"message", "pgn", "sa", "da"};
const std::vector<std::string> kExpectCanRawKeys = {"message", "id", "extended"};
const std::vector<std::string> kCanSignalOpKeys = {
    "eq", "ne", "ge", "le", "gt", "lt", "near", "tolerance", "state", "special"};

std::string hex_u32(std::uint32_t value, int width)
{
    char buf[24];
    std::snprintf(buf, sizeof(buf), "0x%0*X", width, static_cast<unsigned>(value));
    return buf;
}

std::optional<j1939::codec::SignalState> parse_signal_state(std::string_view text) noexcept
{
    if (text == "valid") return j1939::codec::SignalState::Valid;
    if (text == "not_available") return j1939::codec::SignalState::NotAvailable;
    if (text == "error") return j1939::codec::SignalState::Error;
    if (text == "out_of_range") return j1939::codec::SignalState::OutOfRange;
    if (text == "undefined") return j1939::codec::SignalState::Undefined;
    if (text == "special") return j1939::codec::SignalState::Special;
    return std::nullopt;
}

std::string format_signal_expectation(const CanSignalExpectation& exp)
{
    std::string out = exp.signal;
    switch (exp.kind)
    {
    case CanSignalExpectation::Kind::State:
        out += " state " + std::string(can_codec::to_string(exp.state));
        return out;
    case CanSignalExpectation::Kind::Special:
        out += " special " + exp.special_name;
        return out;
    case CanSignalExpectation::Kind::Compare:
        for (std::size_t i = 0; i < exp.comparisons.size(); ++i)
        {
            const auto& c = exp.comparisons[i];
            out += (i == 0 ? " " : ", ");
            if (c.is_enum)
            {
                out += std::string(compare_name(c.op)) + " " + c.enum_name;
            }
            else if (c.op == Compare::Near)
            {
                out += "near " + number_text(c.number) + " ± " + number_text(c.tolerance);
            }
            else
            {
                out += std::string(compare_name(c.op)) + " " + number_text(c.number);
            }
        }
        return out;
    }
    return out;
}

} // namespace

void Reader::read_expect_can(const YamlNode& node, ScenarioStep& step)
{
    const std::size_t line = node.location.line;
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 "expect_can must be a mapping with network, match (first or any), and either j1939 or raw, not " +
                     shown_value(node));
        return;
    }

    const auto read_u32_field = [&](const YamlNode& n, const std::string& label, std::uint32_t max_val)
        -> std::optional<std::uint32_t> {
        record_direct_param_usage(n, ParamType::Integer);
        if (has_contract_error_at(n))
        {
            return std::nullopt;
        }
        std::int64_t val = 0;
        if (whole_number(n, val))
        {
            if (val < 0 || static_cast<std::uint64_t>(val) > max_val)
            {
                error_at("value", n,
                         label + " is " + std::to_string(val) + ", outside 0 .. " + hex_u32(max_val, 0));
                return std::nullopt;
            }
            return static_cast<std::uint32_t>(val);
        }
        error_at("value", n,
                 label + " must be a non-negative integer (decimal or 0x hex), not " + shown_value(n));
        return std::nullopt;
    };

    const auto read_bool_field = [&](const YamlNode& n, const std::string& label) -> std::optional<bool> {
        record_direct_param_usage(n, ParamType::Boolean);
        if (has_contract_error_at(n))
        {
            return std::nullopt;
        }
        bool b = false;
        if (plain_bool(n, b))
        {
            return b;
        }
        error_at("value", n, label + " must be true or false, not " + shown_value(n));
        return std::nullopt;
    };

    const auto read_double_field = [&](const YamlNode& n, double& out_val) -> bool {
        return plain_number(n, out_val);
    };

    const auto is_non_empty_string_val = [&](const YamlNode& n, std::string& out_str) -> bool {
        std::string s;
        if (!plain_string(n, s) || s.empty())
        {
            return false;
        }
        out_str = std::move(s);
        return true;
    };

    ScenarioCanExpect target;
    bool hasNetwork = false;
    bool networkOk = false;
    bool hasMatch = false;
    const YamlNode* j1939Node = nullptr;
    const YamlNode* rawNode = nullptr;
    const YamlNode* expectNode = nullptr;

    std::set<std::string> seen;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const YamlNode& child = *entry.value;
        if (key == "network")
        {
            hasNetwork = true;
            record_direct_param_usage(child, ParamType::String);
            if (!has_contract_error_at(child))
            {
                std::string net;
                if (!is_non_empty_string_val(child, net))
                {
                    error_at("value", child,
                             "expect_can.network must be a non-empty CAN network name, not " + shown_value(child));
                }
                else
                {
                    target.network = net;
                    networkOk = check_can_network_name(net, child.location.line, "expect_can: ");
                }
            }
        }
        else if (key == "match")
        {
            hasMatch = true;
            record_direct_param_usage(child, ParamType::String);
            if (!has_contract_error_at(child))
            {
                std::string m;
                if (plain_string(child, m) && m == "first")
                {
                    target.match = CanMatchMode::First;
                }
                else if (plain_string(child, m) && m == "any")
                {
                    target.match = CanMatchMode::Any;
                }
                else
                {
                    error_at("value", child,
                             "expect_can.match must be 'first' or 'any', not " + shown_value(child));
                }
            }
        }
        else if (key == "j1939")
        {
            j1939Node = &child;
        }
        else if (key == "raw")
        {
            rawNode = &child;
        }
        else if (key == "expect")
        {
            expectNode = &child;
        }
        else
        {
            unknown_key(entry, "expect_can: ", kExpectCanKeys);
        }
    }

    if (!hasNetwork)
    {
        error("missing-key", line, "expect_can needs network: the CAN network name to watch");
    }
    if (!hasMatch)
    {
        error("missing-key", line, "expect_can needs match: 'first' or 'any'");
    }
    if (j1939Node != nullptr && rawNode != nullptr)
    {
        error_at("value", *rawNode,
                 "expect_can cannot have both 'j1939' and 'raw': give exactly one target selector");
        return;
    }
    if (j1939Node == nullptr && rawNode == nullptr)
    {
        error("missing-key", line,
              "expect_can needs either 'j1939' or 'raw' to select the target CAN/J1939 message");
        return;
    }

    std::size_t msgLine = line;
    std::size_t pgnLine = line;
    std::size_t saLine = line;
    std::size_t daLine = line;
    std::size_t idLine = line;
    std::size_t extLine = line;

    if (j1939Node != nullptr)
    {
        target.kind = can_codec::MatchKind::J1939;
        const std::size_t jLine = j1939Node->location.line;
        if (!j1939Node->is_mapping() || j1939Node->mapping_entries.empty())
        {
            error_at("value", *j1939Node,
                     "expect_can.j1939 must be a mapping with message and/or pgn (and optional sa, da), not " +
                         shown_value(*j1939Node));
            return;
        }
        std::set<std::string> jSeen;
        for (const YamlMapEntry& subEntry : j1939Node->mapping_entries)
        {
            const std::string& key = subEntry.key;
            if (!jSeen.insert(key).second)
            {
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& sub = *subEntry.value;
            if (key == "message")
            {
                msgLine = sub.location.line;
                record_direct_param_usage(sub, ParamType::String);
                if (!has_contract_error_at(sub))
                {
                    std::string mname;
                    if (!is_non_empty_string_val(sub, mname))
                    {
                        error_at("value", sub,
                                 "expect_can.j1939.message must be a non-empty codec message name, not " +
                                     shown_value(sub));
                    }
                    else
                    {
                        target.message = std::move(mname);
                    }
                }
            }
            else if (key == "pgn")
            {
                pgnLine = sub.location.line;
                if (const auto v = read_u32_field(sub, "expect_can.j1939.pgn", 0x3FFFFu))
                {
                    const j1939::Pgn pgn{*v};
                    if (!pgn.is_valid())
                    {
                        error_at("scenario-can-target", sub,
                                 "expect_can.j1939.pgn " + hex_u32(*v, 4) +
                                     " is a PDU1 PGN (PF < 0xF0), so its low byte must be 0");
                    }
                    else
                    {
                        target.pgn = *v;
                    }
                }
            }
            else if (key == "sa")
            {
                saLine = sub.location.line;
                if (const auto v = read_u32_field(sub, "expect_can.j1939.sa", 0xFFu))
                {
                    target.sa = static_cast<std::uint8_t>(*v);
                }
            }
            else if (key == "da")
            {
                daLine = sub.location.line;
                if (const auto v = read_u32_field(sub, "expect_can.j1939.da", 0xFFu))
                {
                    target.da = static_cast<std::uint8_t>(*v);
                }
            }
            else
            {
                unknown_key(subEntry, "expect_can.j1939: ", kExpectCanJ1939Keys);
            }
        }
        if (!target.message && !target.pgn && jSeen.count("message") == 0 && jSeen.count("pgn") == 0)
        {
            error("missing-key", jLine, "expect_can.j1939 needs at least one of 'message' or 'pgn'");
        }
    }
    else
    {
        target.kind = can_codec::MatchKind::Raw;
        const std::size_t rLine = rawNode->location.line;
        if (!rawNode->is_mapping() || rawNode->mapping_entries.empty())
        {
            error_at("value", *rawNode,
                     "expect_can.raw must be a mapping with message and/or id (and optional extended), not " +
                         shown_value(*rawNode));
            return;
        }
        std::set<std::string> rSeen;
        for (const YamlMapEntry& subEntry : rawNode->mapping_entries)
        {
            const std::string& key = subEntry.key;
            if (!rSeen.insert(key).second)
            {
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& sub = *subEntry.value;
            if (key == "message")
            {
                msgLine = sub.location.line;
                record_direct_param_usage(sub, ParamType::String);
                if (!has_contract_error_at(sub))
                {
                    std::string mname;
                    if (!is_non_empty_string_val(sub, mname))
                    {
                        error_at("value", sub,
                                 "expect_can.raw.message must be a non-empty codec message name, not " +
                                     shown_value(sub));
                    }
                    else
                    {
                        target.message = std::move(mname);
                    }
                }
            }
            else if (key == "id")
            {
                idLine = sub.location.line;
                target.can_id = read_u32_field(sub, "expect_can.raw.id", 0x1FFFFFFFu);
            }
            else if (key == "extended")
            {
                extLine = sub.location.line;
                target.extended = read_bool_field(sub, "expect_can.raw.extended");
            }
            else
            {
                unknown_key(subEntry, "expect_can.raw: ", kExpectCanRawKeys);
            }
        }
        if (!target.message && !target.can_id && rSeen.count("message") == 0 && rSeen.count("id") == 0)
        {
            error("missing-key", rLine, "expect_can.raw needs at least one of 'message' or 'id'");
        }
        if (target.can_id && *target.can_id > 0x7FFu && target.extended.has_value() && !*target.extended)
        {
            error("scenario-can-target", idLine,
                  "expect_can.raw.id " + hex_u32(*target.can_id, 3) +
                      " exceeds 11-bit standard CAN range (0x7FF) but extended is false");
        }
    }

    // Resolve codec message definition if `message:` was specified.
    std::optional<can_codec::MessageDef> resolvedDef;
    if (target.message && networkOk)
    {
        const std::vector<can_codec::RegisteredMessageInfo> matches =
            codec_registry_ ? codec_registry_->find_messages_by_name(target.network, *target.message)
                            : std::vector<can_codec::RegisteredMessageInfo>{};
        if (matches.empty())
        {
            if (!is_standalone())
            {
                std::vector<std::string> knownNames;
                if (codec_registry_)
                {
                    for (const auto& info : codec_registry_->list_messages(target.network))
                    {
                        knownNames.push_back(info.definition.name);
                    }
                }
                const std::string guess = config::detail::closest(*target.message, knownNames);
                error("scenario-can-message", msgLine,
                      "unknown codec message '" + *target.message + "' on network '" + target.network + "'" +
                          (guess.empty()
                               ? (knownNames.empty()
                                      ? std::string(": no codec messages are registered on this network (attach codecs in "
                                                    "simulation.yaml or scenario codecs:)")
                                      : ": registered messages are " + config::detail::join(knownNames))
                               : ": did you mean '" + guess + "'?"),
                      "", target.network);
            }
        }
        else if (matches.size() > 1)
        {
            std::vector<std::string> files;
            for (const auto& m : matches)
            {
                files.push_back(m.filename);
            }
            error("scenario-can-message", msgLine,
                  "ambiguous codec message '" + *target.message + "' on network '" + target.network +
                      "': defined in multiple codec files (" + config::detail::join(files) + ")",
                  "", target.network);
        }
        else
        {
            const can_codec::MessageDef& def = matches.front().definition;
            if (def.kind != target.kind)
            {
                error("scenario-can-target", msgLine,
                      "codec message '" + def.name + "' is a " + std::string(can_codec::to_string(def.kind)) +
                          " definition, not " + std::string(can_codec::to_string(target.kind)),
                      "", target.network);
            }
            else
            {
                resolvedDef = def;
                if (target.kind == can_codec::MatchKind::J1939)
                {
                    if (target.pgn && *target.pgn != def.pgn)
                    {
                        error("scenario-can-target", pgnLine,
                              "expect_can.j1939.pgn " + hex_u32(*target.pgn, 4) +
                                  " contradicts codec message '" + def.name + "' (PGN " + hex_u32(def.pgn, 4) + ")",
                              "", target.network);
                    }
                    else
                    {
                        target.pgn = def.pgn;
                    }
                    if (target.sa && def.sa && *target.sa != *def.sa)
                    {
                        error("scenario-can-target", saLine,
                              "expect_can.j1939.sa " + hex_u32(*target.sa, 2) +
                                  " contradicts codec message '" + def.name + "' (SA " + hex_u32(*def.sa, 2) + ")",
                              "", target.network);
                    }
                    if (target.da && def.da && *target.da != *def.da)
                    {
                        error("scenario-can-target", daLine,
                              "expect_can.j1939.da " + hex_u32(*target.da, 2) +
                                  " contradicts codec message '" + def.name + "' (DA " + hex_u32(*def.da, 2) + ")",
                              "", target.network);
                    }
                }
                else
                {
                    if (target.can_id && *target.can_id != def.can_id)
                    {
                        error("scenario-can-target", idLine,
                              "expect_can.raw.id " + hex_u32(*target.can_id, def.extended ? 8 : 3) +
                                  " contradicts codec message '" + def.name + "' (ID " +
                                  hex_u32(def.can_id, def.extended ? 8 : 3) + ")",
                              "", target.network);
                    }
                    else
                    {
                        target.can_id = def.can_id;
                    }
                    if (target.extended && *target.extended != def.extended)
                    {
                        error("scenario-can-target", extLine,
                              "expect_can.raw.extended (" + std::string(*target.extended ? "true" : "false") +
                                  ") contradicts codec message '" + def.name + "' (extended: " +
                                  std::string(def.extended ? "true" : "false") + ")",
                              "", target.network);
                    }
                    else
                    {
                        target.extended = def.extended;
                    }
                }
            }
        }
    }

    if (target.kind == can_codec::MatchKind::J1939 && target.da && target.pgn)
    {
        if (j1939::Pgn{*target.pgn}.is_pdu2())
        {
            error("scenario-can-target", daLine,
                  "expect_can.j1939.da is only valid for PDU1 PGNs (PF < 0xF0), not PDU2 PGN " +
                      hex_u32(*target.pgn, 4),
                  "", target.network);
        }
    }

    if (expectNode != nullptr)
    {
        if (!target.message)
        {
            error_at("scenario-can-expect", *expectNode,
                     "expect_can.expect requires a codec message name (set j1939.message or raw.message)");
        }
        else if (!expectNode->is_mapping() || expectNode->mapping_entries.empty())
        {
            error_at("value", *expectNode,
                     "expect_can.expect must be a non-empty mapping of signal names to expectations, not " +
                         shown_value(*expectNode));
        }
        else if (resolvedDef || is_standalone())
        {
            std::vector<std::string> allSignalNames;
            if (resolvedDef)
            {
                allSignalNames.reserve(resolvedDef->signals.size());
                for (const auto& s : resolvedDef->signals)
                {
                    allSignalNames.push_back(s.name);
                }
            }

            std::set<std::string> sigSeen;
            for (const YamlMapEntry& sigEntry : expectNode->mapping_entries)
            {
                const std::string& sigName = sigEntry.key;
                const std::size_t sLine = sigEntry.key_location.line;
                if (!sigSeen.insert(sigName).second)
                {
                    continue; // yaml-duplicate-key already emitted
                }
                const can_codec::SignalDef* sigDefPtr = nullptr;
                if (resolvedDef)
                {
                    const auto sigIt = std::find_if(
                        resolvedDef->signals.begin(), resolvedDef->signals.end(),
                        [&sigName](const can_codec::SignalDef& s) { return s.name == sigName; });
                    if (sigIt == resolvedDef->signals.end())
                    {
                        const std::string guess = config::detail::closest(sigName, allSignalNames);
                        error_at("scenario-can-signal", sigEntry,
                                 "message '" + resolvedDef->name + "' has no signal '" + sigName + "'" +
                                     (guess.empty()
                                          ? (allSignalNames.empty()
                                                 ? std::string(": it defines no signals")
                                                 : ": its signals are " + config::detail::join(allSignalNames))
                                          : ": did you mean '" + guess + "'?"),
                                 "", target.network);
                        continue;
                    }
                    sigDefPtr = &*sigIt;
                }
                else if (sigName.empty())
                {
                    error_at("value", sigEntry, "expect_can.expect signal name must not be empty");
                    continue;
                }

                const std::string& labelSig = sigDefPtr != nullptr ? sigDefPtr->name : sigName;
                const bool isPureEnum = sigDefPtr != nullptr && sigDefPtr->kind == can_codec::SignalKind::Enum;
                const bool hasEnums = sigDefPtr != nullptr && !sigDefPtr->enumerators.empty();
                std::vector<std::string> enumNames;
                std::vector<std::string> specialNames;
                if (sigDefPtr != nullptr)
                {
                    enumNames.reserve(sigDefPtr->enumerators.size());
                    for (const auto& ev : sigDefPtr->enumerators)
                    {
                        enumNames.push_back(ev.name);
                    }
                    specialNames.reserve(sigDefPtr->special_values.size());
                    for (const auto& sv : sigDefPtr->special_values)
                    {
                        specialNames.push_back(sv.name);
                    }
                }

                const auto parse_compare_rhs = [&](const YamlNode& valNode, Compare op, const std::string& label,
                                                   CanSignalComparison& outCmp) -> bool {
                    if (has_contract_error_at(valNode))
                    {
                        return false;
                    }
                    const bool orderingOrNear =
                        op == Compare::Ge || op == Compare::Le || op == Compare::Gt || op == Compare::Lt || op == Compare::Near;
                    if (sigDefPtr == nullptr)
                    {
                        if (orderingOrNear)
                        {
                            record_direct_param_usage(valNode, ParamType::Number);
                            double num = 0.0;
                            if (read_double_field(valNode, num))
                            {
                                outCmp.op = op;
                                outCmp.is_enum = false;
                                outCmp.number = num;
                                return true;
                            }
                            error_at("scenario-can-value", valNode,
                                     label + ": signal '" + labelSig + "' expects a number for '" +
                                         std::string(compare_name(op)) + "', not " + shown_value(valNode));
                            return false;
                        }
                        double num = 0.0;
                        if (read_double_field(valNode, num))
                        {
                            outCmp.op = op;
                            outCmp.is_enum = false;
                            outCmp.number = num;
                            return true;
                        }
                        std::string ename;
                        if (is_non_empty_string_val(valNode, ename))
                        {
                            outCmp.op = op;
                            outCmp.is_enum = true;
                            outCmp.enum_name = std::move(ename);
                            return true;
                        }
                        error_at("scenario-can-value", valNode,
                                 label + ": signal '" + labelSig + "' expects a number or enumerator name, not " +
                                     shown_value(valNode));
                        return false;
                    }
                    if (isPureEnum)
                    {
                        if (orderingOrNear)
                        {
                            error_at("scenario-can-value", valNode,
                                     label + ": '" + std::string(compare_name(op)) +
                                         "' cannot be used on enum signal '" + labelSig + "': use eq or ne");
                            return false;
                        }
                        record_direct_param_usage(valNode, ParamType::String);
                        std::string ename;
                        if (!is_non_empty_string_val(valNode, ename))
                        {
                            error_at("scenario-can-value", valNode,
                                     label + ": enum signal '" + labelSig + "' expects an enumerator name (" +
                                         config::detail::join(enumNames) + "), not " + shown_value(valNode));
                            return false;
                        }
                        if (std::find(enumNames.begin(), enumNames.end(), ename) == enumNames.end())
                        {
                            const std::string guess = config::detail::closest(ename, enumNames);
                            error_at("scenario-can-value", valNode,
                                     label + ": unknown enumerator '" + ename + "' for signal '" + labelSig + "'" +
                                         (guess.empty() ? " (valid: " + config::detail::join(enumNames) + ")"
                                                        : ": did you mean '" + guess + "'?"));
                            return false;
                        }
                        outCmp.op = op;
                        outCmp.is_enum = true;
                        outCmp.enum_name = std::move(ename);
                        return true;
                    }

                    double num = 0.0;
                    if (read_double_field(valNode, num))
                    {
                        record_direct_param_usage(valNode, ParamType::Number);
                        outCmp.op = op;
                        outCmp.is_enum = false;
                        outCmp.number = num;
                        return true;
                    }
                    if (!orderingOrNear && hasEnums)
                    {
                        std::string ename;
                        if (is_non_empty_string_val(valNode, ename))
                        {
                            record_direct_param_usage(valNode, ParamType::String);
                            if (std::find(enumNames.begin(), enumNames.end(), ename) == enumNames.end())
                            {
                                const std::string guess = config::detail::closest(ename, enumNames);
                                error_at("scenario-can-value", valNode,
                                         label + ": unknown enumerator '" + ename + "' for signal '" + labelSig + "'" +
                                             (guess.empty() ? " (valid: " + config::detail::join(enumNames) + ")"
                                                            : ": did you mean '" + guess + "'?"));
                                return false;
                            }
                            outCmp.op = op;
                            outCmp.is_enum = true;
                            outCmp.enum_name = std::move(ename);
                            return true;
                        }
                    }
                    error_at("scenario-can-value", valNode,
                             label + ": signal '" + labelSig + "' expects a number" +
                                 (!orderingOrNear && hasEnums
                                      ? " or enumerator name (" + config::detail::join(enumNames) + ")"
                                      : "") +
                                 ", not " + shown_value(valNode));
                    return false;
                };

                CanSignalExpectation sigExp;
                sigExp.signal = labelSig;
                sigExp.line = sLine;
                const YamlNode& sigNode = *sigEntry.value;

                if (!sigNode.is_mapping())
                {
                    CanSignalComparison cmp;
                    if (parse_compare_rhs(sigNode, Compare::Eq, "expect_can.expect." + labelSig, cmp))
                    {
                        sigExp.kind = CanSignalExpectation::Kind::Compare;
                        sigExp.comparisons.push_back(std::move(cmp));
                        sigExp.text = format_signal_expectation(sigExp);
                        target.signals.push_back(std::move(sigExp));
                    }
                    continue;
                }

                if (sigNode.mapping_entries.empty())
                {
                    error_at("value", sigNode,
                             "expect_can.expect." + labelSig +
                                 " must not be an empty mapping: give comparison operators, state, or special");
                    continue;
                }

                std::set<std::string> opSeen;
                const YamlNode* stateNode = nullptr;
                const YamlNode* specialNode = nullptr;
                const YamlNode* tolNode = nullptr;
                std::size_t nearIndex = static_cast<std::size_t>(-1);
                bool hasNear = false;
                bool hasCompare = false;
                bool sigOk = true;

                for (const YamlMapEntry& opEntry : sigNode.mapping_entries)
                {
                    const std::string& opKey = opEntry.key;
                    if (!opSeen.insert(opKey).second)
                    {
                        sigOk = false;
                        continue; // yaml-duplicate-key already emitted
                    }
                    const YamlNode& opNode = *opEntry.value;
                    if (opKey == "state")
                    {
                        stateNode = &opNode;
                    }
                    else if (opKey == "special")
                    {
                        specialNode = &opNode;
                    }
                    else if (opKey == "tolerance")
                    {
                        tolNode = &opNode;
                    }
                    else if (const auto op = compare_of(opKey))
                    {
                        hasCompare = true;
                        if (*op == Compare::Near)
                        {
                            hasNear = true;
                        }
                        CanSignalComparison cmp;
                        if (parse_compare_rhs(opNode, *op, "expect_can.expect." + labelSig + "." + opKey, cmp))
                        {
                            if (*op == Compare::Near)
                            {
                                nearIndex = sigExp.comparisons.size();
                            }
                            sigExp.comparisons.push_back(std::move(cmp));
                        }
                        else
                        {
                            sigOk = false;
                        }
                    }
                    else
                    {
                        unknown_key(opEntry, "expect_can.expect." + labelSig + ": ", kCanSignalOpKeys);
                        sigOk = false;
                    }
                }

                const int modes = (stateNode != nullptr ? 1 : 0) + (specialNode != nullptr ? 1 : 0) +
                                  ((hasCompare || tolNode != nullptr) ? 1 : 0);
                if (modes > 1)
                {
                    error("scenario-can-value", sLine,
                          "expect_can.expect." + labelSig +
                              ": 'state', 'special', and value comparisons are mutually exclusive");
                    continue;
                }

                if (stateNode != nullptr)
                {
                    record_direct_param_usage(*stateNode, ParamType::String);
                    if (has_contract_error_at(*stateNode))
                    {
                        sigOk = false;
                    }
                    else
                    {
                        std::string stStr;
                        if (plain_string(*stateNode, stStr))
                        {
                            if (const auto st = parse_signal_state(stStr))
                            {
                                sigExp.kind = CanSignalExpectation::Kind::State;
                                sigExp.state = *st;
                            }
                            else
                            {
                                error_at("scenario-can-value", *stateNode,
                                         "expect_can.expect." + labelSig +
                                             ".state must be one of valid, not_available, error, out_of_range, "
                                             "undefined, or special, not " +
                                             shown_value(*stateNode));
                                sigOk = false;
                            }
                        }
                        else
                        {
                            error_at("scenario-can-value", *stateNode,
                                     "expect_can.expect." + labelSig +
                                         ".state must be one of valid, not_available, error, out_of_range, undefined, "
                                         "or special, not " +
                                         shown_value(*stateNode));
                            sigOk = false;
                        }
                    }
                }
                else if (specialNode != nullptr)
                {
                    record_direct_param_usage(*specialNode, ParamType::String);
                    if (has_contract_error_at(*specialNode))
                    {
                        sigOk = false;
                    }
                    else
                    {
                        std::string spName;
                        if (!is_non_empty_string_val(*specialNode, spName))
                        {
                            error_at("scenario-can-value", *specialNode,
                                     "expect_can.expect." + labelSig + ".special must be a special value name, not " +
                                         shown_value(*specialNode));
                            sigOk = false;
                        }
                        else if (sigDefPtr != nullptr &&
                                 std::find(specialNames.begin(), specialNames.end(), spName) == specialNames.end())
                        {
                            const std::string guess = config::detail::closest(spName, specialNames);
                            error_at("scenario-can-value", *specialNode,
                                     "expect_can.expect." + labelSig + ": unknown special value '" + spName + "'" +
                                         (guess.empty()
                                              ? (specialNames.empty()
                                                     ? std::string(" (signal has no special values)")
                                                     : " (valid: " + config::detail::join(specialNames) + ")")
                                              : ": did you mean '" + guess + "'?"));
                            sigOk = false;
                        }
                        else
                        {
                            sigExp.kind = CanSignalExpectation::Kind::Special;
                            sigExp.special_name = std::move(spName);
                        }
                    }
                }
                else
                {
                    if (hasNear && tolNode == nullptr)
                    {
                        error("missing-key", sLine,
                              "expect_can.expect." + labelSig + ": 'near' requires 'tolerance' (>= 0)");
                        sigOk = false;
                    }
                    else if (tolNode != nullptr && !hasNear)
                    {
                        error_at("value", *tolNode,
                                 "expect_can.expect." + labelSig + ": 'tolerance' requires 'near'");
                        sigOk = false;
                    }
                    else if (tolNode != nullptr)
                    {
                        record_direct_param_usage(*tolNode, ParamType::Number);
                        double tol = 0.0;
                        if (has_contract_error_at(*tolNode))
                        {
                            sigOk = false;
                        }
                        else if (!read_double_field(*tolNode, tol) || tol < 0.0)
                        {
                            error_at("scenario-can-value", *tolNode,
                                     "expect_can.expect." + labelSig +
                                         ".tolerance must be a non-negative number, not " + shown_value(*tolNode));
                            sigOk = false;
                        }
                        else if (nearIndex < sigExp.comparisons.size())
                        {
                            sigExp.comparisons[nearIndex].tolerance = tol;
                        }
                    }
                    sigExp.kind = CanSignalExpectation::Kind::Compare;
                }

                if (sigOk)
                {
                    sigExp.text = format_signal_expectation(sigExp);
                    target.signals.push_back(std::move(sigExp));
                }
            }
        }
    }

    step.can_expect = std::move(target);
}

std::string Reader::expect_can_step_text(const ScenarioStep& step) const
{
    std::string out = "expect_can";
    if (step.can_expect)
    {
        const ScenarioCanExpect& c = *step.can_expect;
        if (!c.network.empty())
        {
            out += " " + c.network;
        }
        out += " ";
        out += can_codec::to_string(c.kind);
        if (c.message)
        {
            out += " " + *c.message;
        }
        else if (c.kind == can_codec::MatchKind::J1939 && c.pgn)
        {
            out += " PGN " + hex_u32(*c.pgn, 4);
        }
        else if (c.kind == can_codec::MatchKind::Raw && c.can_id)
        {
            out += " ID " + hex_u32(*c.can_id, c.extended.value_or(false) ? 8 : 3);
        }
        if (c.sa)
        {
            out += " SA " + hex_u32(*c.sa, 2);
        }
        if (c.da)
        {
            out += " DA " + hex_u32(*c.da, 2);
        }
        out += " [" + std::string(can_match_mode_name(c.match)) + "]";
        if (!c.signals.empty())
        {
            out += ": ";
            for (std::size_t i = 0; i < c.signals.size(); ++i)
            {
                if (i > 0)
                {
                    out += "; ";
                }
                out += c.signals[i].text;
            }
        }
    }
    if (step.within_ms)
    {
        out += " (within " + std::to_string(*step.within_ms) + " ms)";
    }
    return out;
}

} // namespace vehicle_sil::scenario::reader
