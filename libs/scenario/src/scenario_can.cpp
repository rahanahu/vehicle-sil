// SPDX-License-Identifier: MIT
//
// Scenario YAML `expect_can:` step parsing, target/signal validation, and step text formatting.
#include "scenario_reader.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <map>
#include <optional>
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

void Reader::read_expect_can(ryml::id_type node, ScenarioStep& step)
{
    const std::size_t line = doc().line(node);
    if (!tree().is_map(node) || !tree().has_children(node))
    {
        error("value", line,
              "expect_can must be a mapping with network, match (first or any), and either j1939 or raw, not " +
                  shown_value(node));
        return;
    }

    const auto read_u32_field = [&](ryml::id_type n, const std::string& label, std::uint32_t max_val)
        -> std::optional<std::uint32_t> {
        record_direct_param_usage(n, ParamType::Integer);
        std::int64_t val = 0;
        if (whole_number(n, val))
        {
            if (val < 0 || static_cast<std::uint64_t>(val) > max_val)
            {
                error("value", doc().line(n),
                      label + " is " + std::to_string(val) + ", outside 0 .. " + hex_u32(max_val, 0));
                return std::nullopt;
            }
            return static_cast<std::uint32_t>(val);
        }
        error("value", doc().line(n),
              label + " must be a non-negative integer (decimal or 0x hex), not " + shown_value(n));
        return std::nullopt;
    };

    const auto read_bool_field = [&](ryml::id_type n, const std::string& label) -> std::optional<bool> {
        record_direct_param_usage(n, ParamType::Boolean);
        if (!is_scalar(n) || is_null(n) || quoted(n))
        {
            error("value", doc().line(n), label + " must be true or false, not " + shown_value(n));
            return std::nullopt;
        }
        const std::string t = text_of(n);
        if (t == "true") return true;
        if (t == "false") return false;
        error("value", doc().line(n), label + " must be true or false, not " + shown_value(n));
        return std::nullopt;
    };

    const auto read_double_field = [&](ryml::id_type n, double& out_val) -> bool {
        if (plain_number(n, out_val))
        {
            return true;
        }
        std::int64_t iv = 0;
        if (whole_number(n, iv))
        {
            out_val = static_cast<double>(iv);
            return std::isfinite(out_val);
        }
        return false;
    };

    const auto is_non_empty_string_val = [&](ryml::id_type n, std::string& out_str) -> bool {
        if (!is_scalar(n) || is_null(n))
        {
            return false;
        }
        const std::string t = text_of(n);
        if (t.empty())
        {
            return false;
        }
        const config::ParamValue* param = param_at(n);
        const bool fromCli = param != nullptr && param->from_cli;
        if (!quoted(n) && !fromCli && !is_cli_string_param(n))
        {
            double d = 0.0;
            std::int64_t iv = 0;
            if (plain_number(n, d) || whole_number(n, iv) || is_yaml12_non_string_literal(t))
            {
                return false;
            }
        }
        out_str = t;
        return true;
    };

    ScenarioCanExpect target;
    bool hasNetwork = false;
    bool networkOk = false;
    bool hasMatch = false;
    ryml::id_type j1939Node = ryml::NONE;
    ryml::id_type rawNode = ryml::NONE;
    ryml::id_type expectNode = ryml::NONE;

    std::map<std::string, std::size_t> seen;
    for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
    {
        const std::string key = config::detail::to_string(tree().key(child));
        if (!first_occurrence(seen, key, child, "expect_can: "))
        {
            continue;
        }
        if (key == "network")
        {
            hasNetwork = true;
            record_direct_param_usage(child, ParamType::String);
            std::string net;
            if (!is_non_empty_string_val(child, net))
            {
                error("value", doc().line(child),
                      "expect_can.network must be a non-empty CAN network name, not " + shown_value(child));
            }
            else
            {
                target.network = net;
                networkOk = check_can_network_name(net, doc().line(child), "expect_can: ");
            }
        }
        else if (key == "match")
        {
            hasMatch = true;
            record_direct_param_usage(child, ParamType::String);
            const std::string m = is_scalar(child) && !is_null(child) ? text_of(child) : std::string{};
            if (m == "first")
            {
                target.match = CanMatchMode::First;
            }
            else if (m == "any")
            {
                target.match = CanMatchMode::Any;
            }
            else
            {
                error("value", doc().line(child),
                      "expect_can.match must be 'first' or 'any', not " + shown_value(child));
            }
        }
        else if (key == "j1939")
        {
            j1939Node = child;
        }
        else if (key == "raw")
        {
            rawNode = child;
        }
        else if (key == "expect")
        {
            expectNode = child;
        }
        else
        {
            unknown_key(child, key, "expect_can: ", kExpectCanKeys);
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
    if (j1939Node != ryml::NONE && rawNode != ryml::NONE)
    {
        error("value", doc().line(rawNode),
              "expect_can cannot have both 'j1939' and 'raw': give exactly one target selector");
        return;
    }
    if (j1939Node == ryml::NONE && rawNode == ryml::NONE)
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

    if (j1939Node != ryml::NONE)
    {
        target.kind = can_codec::MatchKind::J1939;
        const std::size_t jLine = doc().line(j1939Node);
        if (!tree().is_map(j1939Node) || !tree().has_children(j1939Node))
        {
            error("value", jLine,
                  "expect_can.j1939 must be a mapping with message and/or pgn (and optional sa, da), not " +
                      shown_value(j1939Node));
            return;
        }
        std::map<std::string, std::size_t> jSeen;
        for (auto sub = tree().first_child(j1939Node); sub != ryml::NONE; sub = tree().next_sibling(sub))
        {
            const std::string key = config::detail::to_string(tree().key(sub));
            if (!first_occurrence(jSeen, key, sub, "expect_can.j1939: "))
            {
                continue;
            }
            if (key == "message")
            {
                msgLine = doc().line(sub);
                record_direct_param_usage(sub, ParamType::String);
                std::string mname;
                if (!is_non_empty_string_val(sub, mname))
                {
                    error("value", msgLine,
                          "expect_can.j1939.message must be a non-empty codec message name, not " + shown_value(sub));
                }
                else
                {
                    target.message = std::move(mname);
                }
            }
            else if (key == "pgn")
            {
                pgnLine = doc().line(sub);
                if (const auto v = read_u32_field(sub, "expect_can.j1939.pgn", 0x3FFFFu))
                {
                    const j1939::Pgn pgn{*v};
                    if (!pgn.is_valid())
                    {
                        error("scenario-can-target", pgnLine,
                              "expect_can.j1939.pgn " + hex_u32(*v, 5) +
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
                saLine = doc().line(sub);
                if (const auto v = read_u32_field(sub, "expect_can.j1939.sa", 0xFFu))
                {
                    target.sa = static_cast<std::uint8_t>(*v);
                }
            }
            else if (key == "da")
            {
                daLine = doc().line(sub);
                if (const auto v = read_u32_field(sub, "expect_can.j1939.da", 0xFFu))
                {
                    target.da = static_cast<std::uint8_t>(*v);
                }
            }
            else
            {
                unknown_key(sub, key, "expect_can.j1939: ", kExpectCanJ1939Keys);
            }
        }
        if (!target.message && !target.pgn && jSeen.count("message") == 0 && jSeen.count("pgn") == 0)
        {
            error("missing-key", jLine,
                  "expect_can.j1939 needs at least one of 'message' or 'pgn'");
        }
    }
    else
    {
        target.kind = can_codec::MatchKind::Raw;
        const std::size_t rLine = doc().line(rawNode);
        if (!tree().is_map(rawNode) || !tree().has_children(rawNode))
        {
            error("value", rLine,
                  "expect_can.raw must be a mapping with message and/or id (and optional extended), not " +
                      shown_value(rawNode));
            return;
        }
        std::map<std::string, std::size_t> rSeen;
        for (auto sub = tree().first_child(rawNode); sub != ryml::NONE; sub = tree().next_sibling(sub))
        {
            const std::string key = config::detail::to_string(tree().key(sub));
            if (!first_occurrence(rSeen, key, sub, "expect_can.raw: "))
            {
                continue;
            }
            if (key == "message")
            {
                msgLine = doc().line(sub);
                record_direct_param_usage(sub, ParamType::String);
                std::string mname;
                if (!is_non_empty_string_val(sub, mname))
                {
                    error("value", msgLine,
                          "expect_can.raw.message must be a non-empty codec message name, not " + shown_value(sub));
                }
                else
                {
                    target.message = std::move(mname);
                }
            }
            else if (key == "id")
            {
                idLine = doc().line(sub);
                target.can_id = read_u32_field(sub, "expect_can.raw.id", 0x1FFFFFFFu);
            }
            else if (key == "extended")
            {
                extLine = doc().line(sub);
                target.extended = read_bool_field(sub, "expect_can.raw.extended");
            }
            else
            {
                unknown_key(sub, key, "expect_can.raw: ", kExpectCanRawKeys);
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
                              "expect_can.j1939.pgn " + hex_u32(*target.pgn, 5) +
                                  " contradicts codec message '" + def.name + "' (PGN " + hex_u32(def.pgn, 5) + ")",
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

    // Check `da` on PDU2 PGN (whether PGN came from step or codec definition).
    if (target.kind == can_codec::MatchKind::J1939 && target.da && target.pgn)
    {
        if (j1939::Pgn{*target.pgn}.is_pdu2())
        {
            error("scenario-can-target", daLine,
                  "expect_can.j1939.da is only valid for PDU1 PGNs (PF < 0xF0), not PDU2 PGN " +
                      hex_u32(*target.pgn, 5),
                  "", target.network);
        }
    }

    // Parse signal expectations (`expect:`).
    if (expectNode != ryml::NONE)
    {
        const std::size_t expLine = doc().line(expectNode);
        if (!target.message)
        {
            error("scenario-can-expect", expLine,
                  "expect_can.expect requires a codec message name (set j1939.message or raw.message)");
        }
        else if (!tree().is_map(expectNode) || !tree().has_children(expectNode))
        {
            error("value", expLine,
                  "expect_can.expect must be a non-empty mapping of signal names to expectations, not " +
                      shown_value(expectNode));
        }
        else if (resolvedDef)
        {
            std::vector<std::string> allSignalNames;
            allSignalNames.reserve(resolvedDef->signals.size());
            for (const auto& s : resolvedDef->signals)
            {
                allSignalNames.push_back(s.name);
            }

            std::map<std::string, std::size_t> sigSeen;
            for (auto sigNode = tree().first_child(expectNode); sigNode != ryml::NONE;
                 sigNode = tree().next_sibling(sigNode))
            {
                const std::string sigName = config::detail::to_string(tree().key(sigNode));
                const std::size_t sLine = doc().line(sigNode);
                if (!first_occurrence(sigSeen, sigName, sigNode, "expect_can.expect: "))
                {
                    continue;
                }
                const auto sigIt = std::find_if(
                    resolvedDef->signals.begin(), resolvedDef->signals.end(),
                    [&sigName](const can_codec::SignalDef& s) { return s.name == sigName; });
                if (sigIt == resolvedDef->signals.end())
                {
                    const std::string guess = config::detail::closest(sigName, allSignalNames);
                    error("scenario-can-signal", sLine,
                          "message '" + resolvedDef->name + "' has no signal '" + sigName + "'" +
                              (guess.empty()
                                   ? (allSignalNames.empty()
                                          ? std::string(": it defines no signals")
                                          : ": its signals are " + config::detail::join(allSignalNames))
                                   : ": did you mean '" + guess + "'?"),
                          "", target.network);
                    continue;
                }

                const can_codec::SignalDef& sigDef = *sigIt;
                const bool isPureEnum = sigDef.kind == can_codec::SignalKind::Enum;
                const bool hasEnums = !sigDef.enumerators.empty();
                std::vector<std::string> enumNames;
                enumNames.reserve(sigDef.enumerators.size());
                for (const auto& ev : sigDef.enumerators)
                {
                    enumNames.push_back(ev.name);
                }
                std::vector<std::string> specialNames;
                specialNames.reserve(sigDef.special_values.size());
                for (const auto& sv : sigDef.special_values)
                {
                    specialNames.push_back(sv.name);
                }

                const auto parse_compare_rhs = [&](ryml::id_type valNode, Compare op, const std::string& label,
                                                   CanSignalComparison& outCmp) -> bool {
                    const std::size_t vLine = doc().line(valNode);
                    const bool orderingOrNear =
                        op == Compare::Ge || op == Compare::Le || op == Compare::Gt || op == Compare::Lt || op == Compare::Near;
                    if (isPureEnum)
                    {
                        if (orderingOrNear)
                        {
                            error("scenario-can-value", vLine,
                                  label + ": '" + std::string(compare_name(op)) +
                                      "' cannot be used on enum signal '" + sigDef.name + "': use eq or ne");
                            return false;
                        }
                        record_direct_param_usage(valNode, ParamType::String);
                        std::string ename;
                        if (!is_non_empty_string_val(valNode, ename))
                        {
                            error("scenario-can-value", vLine,
                                  label + ": enum signal '" + sigDef.name + "' expects an enumerator name (" +
                                      config::detail::join(enumNames) + "), not " + shown_value(valNode));
                            return false;
                        }
                        if (std::find(enumNames.begin(), enumNames.end(), ename) == enumNames.end())
                        {
                            const std::string guess = config::detail::closest(ename, enumNames);
                            error("scenario-can-value", vLine,
                                  label + ": unknown enumerator '" + ename + "' for signal '" + sigDef.name + "'" +
                                      (guess.empty() ? " (valid: " + config::detail::join(enumNames) + ")"
                                                     : ": did you mean '" + guess + "'?"));
                            return false;
                        }
                        outCmp.op = op;
                        outCmp.is_enum = true;
                        outCmp.enum_name = std::move(ename);
                        return true;
                    }

                    // Numeric signal (possibly with VAL_ enumerators).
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
                                error("scenario-can-value", vLine,
                                      label + ": unknown enumerator '" + ename + "' for signal '" + sigDef.name + "'" +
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
                    error("scenario-can-value", vLine,
                          label + ": signal '" + sigDef.name + "' expects a number" +
                              (!orderingOrNear && hasEnums
                                   ? " or enumerator name (" + config::detail::join(enumNames) + ")"
                                   : "") +
                              ", not " + shown_value(valNode));
                    return false;
                };

                CanSignalExpectation sigExp;
                sigExp.signal = sigDef.name;
                sigExp.line = sLine;

                if (!tree().is_map(sigNode))
                {
                    CanSignalComparison cmp;
                    if (parse_compare_rhs(sigNode, Compare::Eq, "expect_can.expect." + sigDef.name, cmp))
                    {
                        sigExp.kind = CanSignalExpectation::Kind::Compare;
                        sigExp.comparisons.push_back(std::move(cmp));
                        sigExp.text = format_signal_expectation(sigExp);
                        target.signals.push_back(std::move(sigExp));
                    }
                    continue;
                }

                if (!tree().has_children(sigNode))
                {
                    error("value", sLine,
                          "expect_can.expect." + sigDef.name +
                              " must not be an empty mapping: give comparison operators, state, or special");
                    continue;
                }

                std::map<std::string, std::size_t> opSeen;
                ryml::id_type stateNode = ryml::NONE;
                ryml::id_type specialNode = ryml::NONE;
                ryml::id_type tolNode = ryml::NONE;
                std::size_t nearIndex = static_cast<std::size_t>(-1);
                bool hasCompare = false;
                bool sigOk = true;

                for (auto opNode = tree().first_child(sigNode); opNode != ryml::NONE;
                     opNode = tree().next_sibling(opNode))
                {
                    const std::string opKey = config::detail::to_string(tree().key(opNode));
                    if (!first_occurrence(opSeen, opKey, opNode, "expect_can.expect." + sigDef.name + ": "))
                    {
                        sigOk = false;
                        continue;
                    }
                    if (opKey == "state")
                    {
                        stateNode = opNode;
                    }
                    else if (opKey == "special")
                    {
                        specialNode = opNode;
                    }
                    else if (opKey == "tolerance")
                    {
                        tolNode = opNode;
                    }
                    else if (const auto op = compare_of(opKey))
                    {
                        hasCompare = true;
                        CanSignalComparison cmp;
                        if (parse_compare_rhs(opNode, *op, "expect_can.expect." + sigDef.name + "." + opKey, cmp))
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
                        unknown_key(opNode, opKey, "expect_can.expect." + sigDef.name + ": ", kCanSignalOpKeys);
                        sigOk = false;
                    }
                }

                const int modes =
                    (stateNode != ryml::NONE ? 1 : 0) + (specialNode != ryml::NONE ? 1 : 0) +
                    ((hasCompare || tolNode != ryml::NONE) ? 1 : 0);
                if (modes > 1)
                {
                    error("scenario-can-value", sLine,
                          "expect_can.expect." + sigDef.name +
                              ": 'state', 'special', and value comparisons are mutually exclusive");
                    continue;
                }

                if (stateNode != ryml::NONE)
                {
                    record_direct_param_usage(stateNode, ParamType::String);
                    const std::string stStr =
                        is_scalar(stateNode) && !is_null(stateNode) ? text_of(stateNode) : std::string{};
                    if (const auto st = parse_signal_state(stStr))
                    {
                        sigExp.kind = CanSignalExpectation::Kind::State;
                        sigExp.state = *st;
                    }
                    else
                    {
                        error("scenario-can-value", doc().line(stateNode),
                              "expect_can.expect." + sigDef.name +
                                  ".state must be one of valid, not_available, error, out_of_range, undefined, or "
                                  "special, not " +
                                  shown_value(stateNode));
                        sigOk = false;
                    }
                }
                else if (specialNode != ryml::NONE)
                {
                    record_direct_param_usage(specialNode, ParamType::String);
                    std::string spName;
                    if (!is_non_empty_string_val(specialNode, spName))
                    {
                        error("scenario-can-value", doc().line(specialNode),
                              "expect_can.expect." + sigDef.name + ".special must be a special value name, not " +
                                  shown_value(specialNode));
                        sigOk = false;
                    }
                    else if (std::find(specialNames.begin(), specialNames.end(), spName) == specialNames.end())
                    {
                        const std::string guess = config::detail::closest(spName, specialNames);
                        error("scenario-can-value", doc().line(specialNode),
                              "expect_can.expect." + sigDef.name + ": unknown special value '" + spName + "'" +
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
                else
                {
                    if (nearIndex != static_cast<std::size_t>(-1) && tolNode == ryml::NONE)
                    {
                        error("missing-key", sLine,
                              "expect_can.expect." + sigDef.name +
                                  ": 'near' requires 'tolerance' (>= 0)");
                        sigOk = false;
                    }
                    else if (tolNode != ryml::NONE && nearIndex == static_cast<std::size_t>(-1))
                    {
                        error("value", doc().line(tolNode),
                              "expect_can.expect." + sigDef.name + ": 'tolerance' requires 'near'");
                        sigOk = false;
                    }
                    else if (tolNode != ryml::NONE)
                    {
                        record_direct_param_usage(tolNode, ParamType::Number);
                        double tol = 0.0;
                        if (!read_double_field(tolNode, tol) || tol < 0.0)
                        {
                            error("scenario-can-value", doc().line(tolNode),
                                  "expect_can.expect." + sigDef.name +
                                      ".tolerance must be a non-negative number, not " + shown_value(tolNode));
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
            out += " PGN " + hex_u32(*c.pgn, 5);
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
