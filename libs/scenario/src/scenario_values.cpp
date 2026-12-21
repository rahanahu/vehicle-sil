// SPDX-License-Identifier: MIT
//
// The scenario's reader (scenario_reader.hpp): variables and their values, hexadecimal included.
#include "scenario_reader.hpp"
#include "scenario_variable_hint.hpp"
#include "vehicle_sil/control/range.hpp"
#include "vehicle_sil/ecu/describe.hpp"

namespace vehicle_sil::scenario::reader {

namespace {

bool looks_like_variable_name(std::string_view text) noexcept
{
    const auto dot = text.find('.');
    if (dot == std::string_view::npos || dot == 0 || dot + 1 >= text.size())
    {
        return false;
    }
    if (std::any_of(text.begin(), text.end(),
                    [](unsigned char c) { return std::isspace(c) != 0 || c < 0x20 || c == 0x7F; }))
    {
        return false;
    }
    const auto is_ident_start = [](unsigned char c) {
        return std::isalpha(c) != 0 || c == '_' || c >= 0x80;
    };
    return is_ident_start(static_cast<unsigned char>(text[0])) &&
           is_ident_start(static_cast<unsigned char>(text[dot + 1]));
}

} // namespace

ScenarioShapeText::Value Reader::shape_value(const YamlNode& node, std::size_t variable) const
{
    std::int64_t whole = 0;
    double number = 0;
    bool boolean = false;
    if (plain_integer(node, whole))
    {
        return whole;
    }
    if (number_of(node, variable, number))
    {
        return number;
    }
    if (plain_bool(node, boolean))
    {
        return boolean;
    }
    return text_of(node);
}

bool Reader::whole_number(const YamlNode& node, std::int64_t& value) const
{
    return plain_integer(node, value);
}

bool Reader::number_of(const YamlNode& node, std::size_t /*variable*/, double& value) const
{
    return plain_number(node, value);
}

std::string Reader::overflow_hint(const YamlNode& node) const
{
    if (is_uint64_overflow_i64(node))
    {
        return ": it is more than an integer holds (at most 0x7FFFFFFFFFFFFFFF)";
    }
    if (is_int64_overflow(node))
    {
        return ": it is outside what a 64-bit integer holds (-9223372036854775808 to 9223372036854775807)";
    }
    return {};
}

std::string Reader::written(const YamlNode& node, std::int64_t value) const
{
    if (is_hex_node(node))
    {
        const std::string raw = param_at(node) != nullptr ? param_at(node)->text : node.raw;
        return raw + " (" + std::to_string(value) + ")";
    }
    return std::to_string(value);
}

std::string Reader::written(const YamlNode& node, double value) const
{
    if (is_hex_node(node))
    {
        const std::string raw = param_at(node) != nullptr ? param_at(node)->text : node.raw;
        return raw + " (" + number_text(value) + ")";
    }
    return number_text(value);
}

std::optional<std::size_t> Reader::variable_by_name(std::string_view raw_name, std::size_t line,
                                                    std::vector<std::string>& absent)
{
    const std::string text(raw_name);
    if (const auto known = variables_.index.find(text); known != variables_.index.end())
    {
        return known->second;
    }
    if (variables_.absent.count(text) > 0)
    {
        absent.push_back(text);
        return std::nullopt;
    }
    if (variables_.bad.count(text) > 0)
    {
        return std::nullopt; // said once
    }
    variables_.bad.emplace(text, line);
    const auto dot = text.find('.');
    if (dot == std::string::npos || dot == 0 || dot + 1 == text.size())
    {
        const std::string hint =
            is_bound() && dot == std::string::npos ? detail::missing_dot_variable_hint(catalog_, text) : std::string{};
        error("scenario-variable", line,
              "'" + text + "' is not a variable: write <participant>.<variable>" +
                  (hint.empty() ? ", e.g. " + example_variable() : ": " + hint));
        return std::nullopt;
    }
    if (is_inspect())
    {
        return std::nullopt;
    }
    if (is_standalone())
    {
        variables_.bad.erase(text);
        const std::string participant = text.substr(0, dot);
        const std::string name = text.substr(dot + 1);
        auto sp = std::find_if(scenario_.participants.begin(), scenario_.participants.end(),
                               [&participant](const ScenarioParticipant& s) { return s.name == participant; });
        if (sp == scenario_.participants.end())
        {
            scenario_.participants.push_back(ScenarioParticipant{participant, SimDuration::zero()});
            sp = scenario_.participants.end() - 1;
        }
        ScenarioVariable out;
        out.participant = static_cast<std::size_t>(sp - scenario_.participants.begin());
        out.name = name;
        out.source = name;
        out.type = control::ValueType::Real;
        out.text = text;
        scenario_.variables.push_back(std::move(out));
        variables_.infos.push_back(nullptr);
        variables_.maps.push_back(nullptr);
        variables_.catalog_participants.push_back(nullptr);
        variables_.is_builtin.push_back(false);
        variables_.index.emplace(text, scenario_.variables.size() - 1);
        return scenario_.variables.size() - 1;
    }
    const std::string participant = text.substr(0, dot);
    const std::string name = text.substr(dot + 1);
    const auto p = std::find_if(catalog_.begin(), catalog_.end(),
                                [&participant](const CatalogParticipant& c) { return c.name == participant; });
    if (p == catalog_.end())
    {
        error("scenario-variable", line,
              "'" + text + "': the configuration has no participant '" + participant + "' (the name ends at the first '.'): " +
                  detail::unknown_participant_hint(catalog_, text, participant, name));
        return std::nullopt;
    }
    if (p->not_in_variant)
    {
        variables_.bad.erase(text);
        variables_.absent.emplace(text, participant);
        variables_.left_out.insert(participant);
        absent.push_back(text);
        return std::nullopt;
    }
    if (!p->unusable.empty())
    {
        error("scenario-variable", line, "'" + text + "': participant '" + participant + "' " + p->unusable, participant);
        return std::nullopt;
    }
    const auto v = std::find_if(p->variables.begin(), p->variables.end(),
                                [&name](const control::VariableInfo& i) { return i.name == name; });
    if (v == p->variables.end() && std::find(p->absent.begin(), p->absent.end(), name) != p->absent.end())
    {
        variables_.bad.erase(text);
        variables_.absent.emplace(text, participant);
        absent.push_back(text);
        return std::nullopt;
    }
    if (v == p->variables.end())
    {
        std::vector<std::string> names;
        names.reserve(p->variables.size());
        for (const auto& i : p->variables)
        {
            names.push_back(i.name);
        }
        const std::string guess = config::detail::closest(name, names);
        std::string hint;
        if (!guess.empty())
        {
            hint = "did you mean '" + participant + "." + guess + "'?";
        }
        else
        {
            const std::vector<std::string> matches = config::detail::closest_matches(name, names, 3);
            if (matches.size() == 1)
            {
                hint = "did you mean '" + participant + "." + matches.front() + "'?";
            }
            else if (!matches.empty())
            {
                std::string list;
                for (std::size_t i = 0; i < matches.size(); ++i)
                {
                    if (i > 0)
                    {
                        list += i + 1 == matches.size() ? " or " : ", ";
                    }
                    list += "'" + participant + "." + matches[i] + "'";
                }
                hint = "did you mean one of " + list + "?";
            }
            else if (names.empty())
            {
                hint = "it declares none";
            }
            else
            {
                std::sort(names.begin(), names.end());
                constexpr std::size_t kMaxShownVariables = 8;
                if (names.size() <= kMaxShownVariables)
                {
                    hint = "its variables are " + config::detail::join(names);
                }
                else
                {
                    const std::vector<std::string> head(names.begin(), names.begin() + kMaxShownVariables);
                    hint = "its variables include " + config::detail::join(head) + " (and " +
                           std::to_string(names.size() - kMaxShownVariables) + " more)";
                }
            }
        }
        error("scenario-variable", line,
              "'" + text + "': participant '" + participant + "' has no variable '" + name + "': " + hint +
                  " (vehicle_sil_launch check --json lists the variables)",
              participant);
        return std::nullopt;
    }
    auto sp = std::find_if(scenario_.participants.begin(), scenario_.participants.end(),
                           [&participant](const ScenarioParticipant& s) { return s.name == participant; });
    if (sp == scenario_.participants.end())
    {
        scenario_.participants.push_back(ScenarioParticipant{participant, p->step});
        sp = scenario_.participants.end() - 1;
    }
    const std::size_t vIdx = static_cast<std::size_t>(v - p->variables.begin());
    const std::string_view actualName =
        (p->map != nullptr && vIdx < p->map->sources().size() && !p->map->sources()[vIdx].empty())
            ? std::string_view(p->map->sources()[vIdx])
            : std::string_view(v->name);
    ScenarioVariable out;
    out.participant = static_cast<std::size_t>(sp - scenario_.participants.begin());
    out.name = name;
    out.source = std::string(actualName);
    out.type = v->type;
    out.items = v->items;
    out.text = text;
    out.min = v->min;
    out.max = v->max;
    scenario_.variables.push_back(std::move(out));
    variables_.infos.push_back(&*v);
    variables_.maps.push_back(p->map.get());
    variables_.catalog_participants.push_back(&*p);
    variables_.is_builtin.push_back(is_builtin_variable(actualName));
    variables_.index.emplace(text, scenario_.variables.size() - 1);
    return scenario_.variables.size() - 1;
}

std::optional<std::size_t> Reader::variable(const YamlMapEntry& entry, std::vector<std::string>& absent)
{
    return variable_by_name(entry.key, entry.key_location.line, absent);
}

std::optional<std::size_t> Reader::step_variable(std::string_view name, std::size_t line, StepReadState& state)
{
    const auto found = variable_by_name(name, line, state.absent);
    state.present_reference |= found.has_value();
    return found;
}

std::optional<std::size_t> Reader::variable(const YamlMapEntry& entry, StepReadState& state)
{
    return step_variable(entry.key, entry.key_location.line, state);
}

std::string Reader::example_variable() const
{
    for (const auto& c : catalog_)
    {
        if (c.unusable.empty() && !c.variables.empty())
        {
            return c.name + "." + c.variables.front().name;
        }
    }
    return "Engine.engine.speed";
}

std::optional<control::Value> Reader::untyped_value_of(const YamlNode& node, const std::string& lhs_text,
                                                       const std::string& what, std::optional<std::size_t> variable,
                                                       bool write, StepReadState* state)
{
    const std::size_t line = node.location.line;
    const std::string pre = what + " of " + lhs_text;
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!is_scalar_value(node))
    {
        error_at("scenario-value", node, pre + " must be a value, not " + shown_value(node));
        return std::nullopt;
    }
    bool b = false;
    if (plain_bool(node, b))
    {
        return control::Value{b};
    }
    std::int64_t i = 0;
    if (whole_number(node, i))
    {
        if (write && state != nullptr && variable.has_value())
        {
            note_base(*state, *variable, static_cast<double>(i), line, true);
        }
        return control::Value{i};
    }
    double d = 0.0;
    if (plain_number(node, d))
    {
        if (write && state != nullptr && variable.has_value())
        {
            note_base(*state, *variable, d, line, true);
        }
        return control::Value{d};
    }
    std::string s;
    if (plain_string(node, s))
    {
        if (s.empty())
        {
            error_at("scenario-value", node, pre + " must be a non-empty value, not " + shown_value(node));
            return std::nullopt;
        }
        return control::Value{std::int64_t{0}};
    }
    error_at("scenario-value", node,
             pre + " must be a valid scalar value, not " + shown_value(node) + overflow_hint(node));
    return std::nullopt;
}

std::optional<control::Value> Reader::value_of(const YamlNode& node, std::size_t variable, const std::string& what,
                                               bool write, StepReadState* state)
{
    const ScenarioVariable& v = scenario_.variables[variable];
    const std::size_t line = node.location.line;
    if (is_standalone() || info_of(variable) == nullptr)
    {
        return untyped_value_of(node, v.text, what, variable, write, state);
    }
    const control::VariableInfo& info = *info_of(variable);
    const std::string pre = what + " of " + v.text + " (" + type_name(v.type) + ")";
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!is_scalar_value(node))
    {
        error_at("scenario-value", node, pre + " must be a value, not " + shown_value(node));
        return std::nullopt;
    }
    const std::string text = text_of(node);
    const bool isQuoted = this->quoted(node);
    const std::string varRefHint = !write && !isQuoted && param_at(node) == nullptr && looks_like_variable_name(text)
                                       ? "; to compare with another variable, write { variable: " + text + " }"
                                       : std::string{};
    std::optional<control::Value> out;
    switch (v.type)
    {
    case control::ValueType::Bool:
    {
        record_direct_param_usage(node, ParamType::Boolean);
        bool b = false;
        if (plain_bool(node, b))
        {
            out = control::Value{b};
        }
        else
        {
            error_at("scenario-value", node, pre + " must be true or false, not " + shown_value(node) + varRefHint);
        }
        break;
    }
    case control::ValueType::Integer:
    {
        record_direct_param_usage(node, write ? ParamType::Integer : ParamType::Number);
        std::int64_t i = 0;
        double d = 0;
        if (whole_number(node, i))
        {
            out = control::Value{i};
        }
        else if (!write && plain_number(node, d))
        {
            out = control::Value{d};
        }
        else
        {
            error_at("scenario-value", node,
                     pre + " must be a whole number, not " + shown_value(node) +
                         (isQuoted ? ": write the number without quotes" : overflow_hint(node)) + varRefHint);
        }
        break;
    }
    case control::ValueType::Real:
    {
        record_direct_param_usage(node, ParamType::Number);
        double d = 0;
        if (plain_number(node, d))
        {
            out = control::Value{d};
        }
        else
        {
            error_at("scenario-value", node,
                     pre + " must be a number, not " + shown_value(node) +
                         (isQuoted ? ": write the number without quotes" : overflow_hint(node)) + varRefHint);
        }
        break;
    }
    case control::ValueType::Enum:
    {
        const bool cliString = is_cli_string_param(node);
        std::int64_t i = 0;
        std::string nameStr;
        const bool isInt = !cliString && whole_number(node, i);
        const bool isStr = !isInt && plain_string(node, nameStr);
        if (isInt)
        {
            record_direct_param_usage(node, ParamType::Integer);
        }
        auto item = info.items.end();
        if (isInt)
        {
            item = std::find_if(info.items.begin(), info.items.end(),
                                [i](const control::EnumItem& e) { return e.value == i; });
        }
        else if (isStr)
        {
            item = std::find_if(info.items.begin(), info.items.end(),
                                [&nameStr](const control::EnumItem& e) { return e.name == nameStr; });
        }
        if (item != info.items.end())
        {
            out = control::Value{item->value};
        }
        else
        {
            std::vector<std::string> names;
            for (const auto& e : info.items)
            {
                names.push_back(e.name);
            }
            const std::string hint = overflow_hint(node);
            const std::string guess = isStr && hint.empty() ? config::detail::closest(nameStr, names) : std::string{};
            error_at("scenario-value", node,
                     pre + " must be one of its items, by name or by value, not " + shown_value(node) +
                         (hint.empty() ? std::string(": ") : hint + "; ") +
                         (guess.empty() ? std::string{} : "did you mean '" + guess + "'? ") + "the items are " +
                         items_text(info.items) + varRefHint);
        }
        break;
    }
    }
    if (out && write)
    {
        if (v.type == control::ValueType::Integer || v.type == control::ValueType::Enum)
        {
            const auto i = std::get<std::int64_t>(*out);
            if (!in_range(i, variable))
            {
                const std::string shown =
                    is_hex_node(node) ? written(node, i)
                                      : (v.type == control::ValueType::Enum ? value_text(*out, &v) : std::to_string(i));
                error_at("scenario-value", node,
                         pre + " is " + shown + ", outside its range (" + range_text(info) + ")");
                return std::nullopt;
            }
        }
        else if (v.type == control::ValueType::Real && !in_range(std::get<double>(*out), variable))
        {
            error_at("scenario-value", node,
                     pre + " is " + (is_hex_node(node) ? written(node, as_number(*out)) : text) +
                         ", outside its range (" + range_text(info) + ")");
            return std::nullopt;
        }
    }
    if (out && write && state != nullptr && (v.type == control::ValueType::Integer || v.type == control::ValueType::Real))
    {
        const auto* iv = std::get_if<std::int64_t>(&*out);
        note_base(*state, variable, as_number(*out), line, true,
                  iv != nullptr ? std::optional<std::int64_t>{*iv} : std::nullopt);
    }
    return out;
}

bool Reader::in_range(std::int64_t value, std::size_t variable) const
{
    if (is_standalone() || info_of(variable) == nullptr)
    {
        return true;
    }
    return control::integer_in_range(value, *info_of(variable));
}

bool Reader::in_range(double value, std::size_t variable) const
{
    if (is_standalone() || info_of(variable) == nullptr)
    {
        return true;
    }
    const control::VariableInfo& info = *info_of(variable);
    if (variables_.maps[variable] != nullptr)
    {
        if (const auto decided = variables_.maps[variable]->in_range(info.name, value))
        {
            return *decided;
        }
    }
    if (!std::isfinite(value) || (info.min && value < *info.min) || (info.max && value > *info.max))
    {
        return false;
    }
    if (info.type == control::ValueType::Integer)
    {
        double cleaned = value;
        if (std::fabs(cleaned) < 0x1p22)
        {
            cleaned = std::round(cleaned * 0x1p30) * 0x1p-30;
        }
        const double rounded = std::round(cleaned);
        if (!std::isfinite(rounded) || rounded < -control::kTwoPow63 || rounded >= control::kTwoPow63)
        {
            return false;
        }
        return control::integer_in_range(static_cast<std::int64_t>(rounded), info);
    }
    return true;
}

bool Reader::writable(std::size_t variable, std::size_t line, const std::optional<std::int64_t>& time,
                      const char* over_time)
{
    if (is_standalone() || info_of(variable) == nullptr)
    {
        return true;
    }
    const ScenarioVariable& v = scenario_.variables[variable];
    const control::VariableInfo& info = *info_of(variable);
    if (info.causality == control::Causality::Output)
    {
        error("scenario-not-writable", line,
              v.text + " is an output of its ECU: it can be read (expect, wait_until), not written; write one of the "
                       "ECU's inputs instead");
        return false;
    }
    if (info.causality == control::Causality::Parameter)
    {
        if (context_.dynamic)
        {
            error("scenario-not-writable", line,
                  v.text + " is a parameter: parameter variables cannot be written in a dynamic scenario because step "
                           "0 has already passed");
            return false;
        }
        if (over_time != nullptr || !time || *time != 0)
        {
            error("scenario-not-writable", line,
                  v.text + " is a parameter: it can be written only before the first step, that is with set in a step at "
                           "0 (at_ms: 0, or the first steps without a time)" +
                      (over_time != nullptr ? std::string(", not with ") + over_time
                                            : time ? ", not at " + std::to_string(*time) + " ms"
                                                   : std::string(", not after a step that waits")));
            return false;
        }
    }
    return true;
}

} // namespace vehicle_sil::scenario::reader
