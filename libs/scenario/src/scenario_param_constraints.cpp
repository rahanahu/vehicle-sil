// SPDX-License-Identifier: MIT
//
// Parameter type system, YAML 1.2 scalar inference, value validation, and root parameter
// constraint lattice (scenario_param_constraints.hpp).
#include "scenario_param_constraints.hpp"

#include "vehicle_sil/config/detail/yaml_reader.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <limits>
#include <set>
#include <utility>

namespace vehicle_sil::scenario::reader {

namespace {

/// Exposes YamlReader's static scalar parsers for unresolved CLI --param text.
struct ScalarParsers : private config::detail::YamlReader
{
public:
    using YamlReader::Hex;
    using YamlReader::read_hex;
    using YamlReader::read_integer;
    using YamlReader::read_number;
};

std::optional<double> exact_real_value(const config::ParamValue& pv)
{
    switch (pv.kind)
    {
    case config::ParamValueKind::Real:
        return std::isfinite(pv.real_value) ? std::optional<double>{pv.real_value} : std::nullopt;
    case config::ParamValueKind::Int:
        return pv.int_is_unsigned ? static_cast<double>(pv.uint_value) : static_cast<double>(pv.int_value);
    case config::ParamValueKind::Bool:
    case config::ParamValueKind::String:
    case config::ParamValueKind::Null:
        return std::nullopt;
    case config::ParamValueKind::Unresolved:
        break;
    }
    if (pv.quoted)
    {
        return std::nullopt;
    }
    double d = 0.0;
    if (ScalarParsers::read_number(pv.text, d))
    {
        return d;
    }
    if (const auto parsed = config::detail::parse_int64(pv.text))
    {
        return static_cast<double>(*parsed);
    }
    return std::nullopt;
}

std::optional<bool> exact_bool_value(const config::ParamValue& pv)
{
    switch (pv.kind)
    {
    case config::ParamValueKind::Bool:
        return pv.bool_value;
    case config::ParamValueKind::Int:
    case config::ParamValueKind::Real:
    case config::ParamValueKind::String:
    case config::ParamValueKind::Null:
        return std::nullopt;
    case config::ParamValueKind::Unresolved:
        break;
    }
    if (pv.quoted)
    {
        return std::nullopt;
    }
    if (pv.text == "true")
    {
        return true;
    }
    if (pv.text == "false")
    {
        return false;
    }
    return std::nullopt;
}

} // namespace

const char* param_type_name(ParamType type) noexcept
{
    switch (type)
    {
    case ParamType::Integer: return "integer";
    case ParamType::Number: return "number";
    case ParamType::Boolean: return "boolean";
    case ParamType::String: return "string";
    }
    return "string";
}

bool is_whole_param_ref(std::string_view text, std::string& name)
{
    if (text.size() > 3 && text.rfind("${", 0) == 0 && text.back() == '}')
    {
        const std::string_view inner = text.substr(2, text.size() - 3);
        if (config::is_param_name(inner))
        {
            name = std::string(inner);
            return true;
        }
    }
    return false;
}

bool is_yaml12_non_string_literal(std::string_view text)
{
    // Matches YAML 1.2 Core Schema (CoreLoader in tests/schema/test_schemas.py):
    // null, bool, int (decimal, 0o..., 0x...), float (decimal/exponent, .inf, .nan).
    if (text.empty() || text == "~" || text == "null" || text == "Null" || text == "NULL" ||
        text == "true" || text == "True" || text == "TRUE" || text == "false" || text == "False" || text == "FALSE")
    {
        return true;
    }
    if (text == ".nan" || text == ".NaN" || text == ".NAN")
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
    // 0o[0-7]+ or 0x[0-9a-fA-F]+ (CoreLoader allows without sign)
    if (i == 0 && text.size() > 2 && text[0] == '0' && text[1] == 'o')
    {
        return std::all_of(text.begin() + 2, text.end(), [](char c) { return c >= '0' && c <= '7'; });
    }
    if (i == 0 && text.size() > 2 && text[0] == '0' && text[1] == 'x')
    {
        return std::all_of(text.begin() + 2, text.end(),
                           [](char c) { return std::isxdigit(static_cast<unsigned char>(c)) != 0; });
    }
    // int: [-+]?[0-9]+
    if (std::all_of(body.begin(), body.end(), [](char c) { return std::isdigit(static_cast<unsigned char>(c)) != 0; }))
    {
        return true;
    }
    // float: [-+]?(.[0-9]+|[0-9]+(.[0-9]*)?)([eE][-+]?[0-9]+)?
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

std::optional<ParamType> join_param_types(ParamType a, ParamType b) noexcept
{
    if (a == b)
    {
        return a;
    }
    if ((a == ParamType::Integer && b == ParamType::Number) || (a == ParamType::Number && b == ParamType::Integer))
    {
        return ParamType::Integer;
    }
    return std::nullopt;
}

std::optional<std::int64_t> exact_int64_value(const config::ParamValue& pv)
{
    switch (pv.kind)
    {
    case config::ParamValueKind::Int:
        return pv.int_is_unsigned ? std::nullopt : std::optional<std::int64_t>{pv.int_value};
    case config::ParamValueKind::Real:
    case config::ParamValueKind::Bool:
    case config::ParamValueKind::String:
    case config::ParamValueKind::Null:
        return std::nullopt;
    case config::ParamValueKind::Unresolved:
        break;
    }
    if (pv.quoted)
    {
        return std::nullopt;
    }
    if (const auto parsed = config::detail::parse_int64(pv.text))
    {
        return parsed;
    }
    return std::nullopt;
}

bool value_fits_type_quiet(const config::ParamValue& pv, ParamType type)
{
    switch (type)
    {
    case ParamType::Integer: return exact_int64_value(pv).has_value();
    case ParamType::Number: return exact_real_value(pv).has_value();
    case ParamType::Boolean: return exact_bool_value(pv).has_value();
    case ParamType::String:
        if (pv.kind == config::ParamValueKind::String)
        {
            return true;
        }
        if (pv.kind != config::ParamValueKind::Unresolved)
        {
            return false;
        }
        return pv.quoted || pv.from_cli || !is_yaml12_non_string_literal(pv.text);
    }
    return false;
}

std::optional<config::ParamValue> normalize_param_for_type(config::ParamValue pv, ParamType type, bool force_decimal)
{
    if (type == ParamType::Integer)
    {
        std::optional<std::int64_t> iv = exact_int64_value(pv);
        if (!iv)
        {
            // When narrowing an already-validated `type: number` values list against `type: integer`,
            // mathematically whole finite doubles (e.g. 16.0, 1e1) narrow to canonical decimal ints.
            if (const auto dv = exact_real_value(pv); dv && std::isfinite(*dv) && std::trunc(*dv) == *dv)
            {
                constexpr double kMinI64 = static_cast<double>(std::numeric_limits<std::int64_t>::min());
                constexpr double kUpperBound = -kMinI64; // +2^63, exact in IEEE-754 double
                if (*dv >= kMinI64 && *dv < kUpperBound)
                {
                    iv = static_cast<std::int64_t>(*dv);
                }
            }
        }
        if (!iv)
        {
            return std::nullopt;
        }
        pv.kind = config::ParamValueKind::Int;
        pv.int_value = *iv;
        pv.int_is_unsigned = false;
        std::int64_t plain = 0;
        const bool isPlainDecimal = ScalarParsers::read_integer(pv.text, plain);
        if (!isPlainDecimal && (force_decimal || ScalarParsers::read_hex(pv.text).kind != ScalarParsers::Hex::Kind::Read))
        {
            pv.text = std::to_string(*iv);
        }
        return pv;
    }
    if (!value_fits_type_quiet(pv, type))
    {
        return std::nullopt;
    }
    if (type == ParamType::Boolean)
    {
        const auto bv = exact_bool_value(pv);
        pv.kind = config::ParamValueKind::Bool;
        pv.bool_value = *bv;
        pv.text = *bv ? "true" : "false";
        pv.quoted = false;
    }
    return pv;
}

bool param_values_equal(ParamType type, const config::ParamValue& a, const config::ParamValue& b)
{
    switch (type)
    {
    case ParamType::Integer:
    {
        const auto ia = exact_int64_value(a);
        const auto ib = exact_int64_value(b);
        return ia && ib && *ia == *ib;
    }
    case ParamType::Number:
    {
        const auto da = exact_real_value(a);
        const auto db = exact_real_value(b);
        return da && db && *da == *db;
    }
    case ParamType::Boolean:
    {
        const auto ba = exact_bool_value(a);
        const auto bb = exact_bool_value(b);
        return ba && bb && *ba == *bb;
    }
    case ParamType::String: return a.text == b.text;
    }
    return false;
}

bool validate_param_value(config::ParamValue& val, ParamType type, std::string_view label, std::string& error_message)
{
    const std::string shown = val.quoted ? "the text \"" + val.text + "\"" : "'" + val.text + "'";
    const std::string labelText(label);
    switch (type)
    {
    case ParamType::Integer:
    {
        if (const auto iv = exact_int64_value(val))
        {
            val.kind = config::ParamValueKind::Int;
            val.int_value = *iv;
            val.int_is_unsigned = false;
            val.from_cli = false;
            return true;
        }
        std::string hint;
        if (val.quoted)
        {
            hint = ": write the integer without quotes";
        }
        else if (val.kind == config::ParamValueKind::Int && val.int_is_unsigned)
        {
            hint = ": it is more than an integer holds (at most 0x7FFFFFFFFFFFFFFF)";
        }
        else if (val.kind == config::ParamValueKind::Unresolved)
        {
            const ScalarParsers::Hex hex = ScalarParsers::read_hex(val.text);
            if (hex.kind == ScalarParsers::Hex::Kind::Negative)
            {
                hint = ": write a negative number in decimal (-" + std::to_string(hex.magnitude) + ")";
            }
            else if (hex.kind == ScalarParsers::Hex::Kind::TooLarge)
            {
                hint = ": it is more than an integer holds (at most 0x7FFFFFFFFFFFFFFF)";
            }
        }
        error_message = labelText + " must be a whole number (type: integer), not " + shown + hint;
        return false;
    }
    case ParamType::Number:
    {
        if (const auto dv = exact_real_value(val))
        {
            if (val.kind == config::ParamValueKind::Unresolved)
            {
                if (const auto iv = exact_int64_value(val))
                {
                    val.kind = config::ParamValueKind::Int;
                    val.int_value = *iv;
                    val.int_is_unsigned = false;
                }
                else
                {
                    val.kind = config::ParamValueKind::Real;
                    val.real_value = *dv;
                }
            }
            val.from_cli = false;
            return true;
        }
        std::string hint;
        if (val.quoted)
        {
            hint = ": write the number without quotes";
        }
        error_message = labelText + " must be a number (type: number), not " + shown + hint;
        return false;
    }
    case ParamType::Boolean:
        if (const auto bv = exact_bool_value(val))
        {
            val.kind = config::ParamValueKind::Bool;
            val.bool_value = *bv;
            val.text = *bv ? "true" : "false";
            val.quoted = false;
            val.from_cli = false;
            return true;
        }
        error_message = labelText + " must be true or false (type: boolean), not " + shown +
                        (val.quoted ? ": write true or false without quotes" : "");
        return false;
    case ParamType::String:
        if (val.kind == config::ParamValueKind::String)
        {
            val.from_cli = false;
            return true;
        }
        if (val.kind == config::ParamValueKind::Unresolved &&
            (val.quoted || val.from_cli || !is_yaml12_non_string_literal(val.text)))
        {
            val.kind = config::ParamValueKind::String;
            if (val.from_cli)
            {
                val.quoted = true;
                val.from_cli = false;
            }
            return true;
        }
        error_message = labelText + " must be a text (type: string), not " + shown +
                        ": put numbers, booleans, and null in quotes (\"" + val.text + "\")";
        return false;
    }
    return false;
}

void ParamConstraintTracker::record_template_constraint(const std::string& root_name, const ParameterDef& def,
                                                        const std::string& origin_loc, bool emit_errors,
                                                        const ErrorSink& on_error)
{
    auto [it, inserted] = constraints_.try_emplace(root_name);
    if (inserted)
    {
        order_.push_back(root_name);
    }
    ParamConstraint& c = it->second;
    if (c.description.empty() && !def.description.empty())
    {
        c.description = def.description;
    }
    if (!c.effective_type)
    {
        c.effective_type = def.type;
        c.first_origin = origin_loc;
    }
    else
    {
        const auto joined = join_param_types(*c.effective_type, def.type);
        if (!joined)
        {
            const bool firstConflict = !c.conflict_reported;
            c.conflict_reported = true;
            if (emit_errors && firstConflict && on_error)
            {
                on_error("parameter '" + root_name + "' has incompatible types: used as " +
                         param_type_name(*c.effective_type) + " (" + c.first_origin + ") and as " +
                         param_type_name(def.type) + ": use separate parameters or align the types");
            }
            return;
        }
        c.effective_type = *joined;
    }
    if (def.type == ParamType::Number)
    {
        c.saw_number = true;
    }
    if (!c.template_type)
    {
        c.template_type = def.type;
    }
    else if (const auto joined = join_param_types(*c.template_type, def.type))
    {
        c.template_type = *joined;
    }
    const ParamType t = *c.template_type;
    const auto push_unique = [t](std::vector<config::ParamValue>& dst, config::ParamValue v) {
        if (std::none_of(dst.begin(), dst.end(),
                         [&](const config::ParamValue& existing) { return param_values_equal(t, existing, v); }))
        {
            dst.push_back(std::move(v));
        }
    };
    if (c.has_values && def.allowed_values.empty())
    {
        std::vector<config::ParamValue> filtered;
        for (const config::ParamValue& v : c.allowed_values)
        {
            if (auto norm = normalize_param_for_type(v, t, c.saw_number))
            {
                push_unique(filtered, std::move(*norm));
            }
        }
        c.allowed_values = std::move(filtered);
        if (c.allowed_values.empty())
        {
            const bool firstConflict = !c.conflict_reported;
            c.conflict_reported = true;
            if (emit_errors && firstConflict && on_error)
            {
                on_error("parameter '" + root_name + "' has no allowed value compatible with type " + param_type_name(t) +
                         ": use separate parameters or align the template parameter constraints");
            }
        }
    }
    else if (!c.has_values && !def.allowed_values.empty())
    {
        c.has_values = true;
        for (const config::ParamValue& v : def.allowed_values)
        {
            if (auto norm = normalize_param_for_type(v, t, c.saw_number))
            {
                push_unique(c.allowed_values, std::move(*norm));
            }
        }
        if (c.allowed_values.empty())
        {
            const bool firstConflict = !c.conflict_reported;
            c.conflict_reported = true;
            if (emit_errors && firstConflict && on_error)
            {
                on_error("parameter '" + root_name + "' has no allowed value compatible with type " + param_type_name(t) +
                         ": use separate parameters or align the template parameter constraints");
            }
        }
    }
    else if (c.has_values && !def.allowed_values.empty())
    {
        std::vector<config::ParamValue> normB;
        normB.reserve(def.allowed_values.size());
        for (const config::ParamValue& b : def.allowed_values)
        {
            if (auto nb = normalize_param_for_type(b, t, c.saw_number))
            {
                normB.push_back(std::move(*nb));
            }
        }
        std::vector<config::ParamValue> inter;
        for (const config::ParamValue& a : c.allowed_values)
        {
            auto na = normalize_param_for_type(a, t, c.saw_number);
            if (!na)
            {
                continue;
            }
            const auto match = std::find_if(normB.begin(), normB.end(),
                                            [&](const config::ParamValue& nb) { return param_values_equal(t, *na, nb); });
            if (match != normB.end())
            {
                push_unique(inter, std::move(*na));
            }
        }
        c.allowed_values = std::move(inter);
        if (c.allowed_values.empty())
        {
            const bool firstConflict = !c.conflict_reported;
            c.conflict_reported = true;
            if (emit_errors && firstConflict && on_error)
            {
                on_error("parameter '" + root_name +
                         "' has conflicting allowed values across template calls (their intersection is empty): use separate "
                         "parameters or align the values lists");
            }
        }
    }
}

void ParamConstraintTracker::record_direct_usage(const std::string& root_name, ParamType usage_type,
                                                 const std::string& origin_loc, const ErrorSink& on_error)
{
    auto [cit, inserted] = constraints_.try_emplace(root_name);
    if (inserted)
    {
        order_.push_back(root_name);
    }
    ParamConstraint& c = cit->second;
    if (!c.effective_type)
    {
        c.effective_type = usage_type;
        c.first_origin = origin_loc;
        if (usage_type == ParamType::Number)
        {
            c.saw_number = true;
        }
        return;
    }
    const auto joined = join_param_types(*c.effective_type, usage_type);
    if (!joined)
    {
        if (!c.conflict_reported)
        {
            c.conflict_reported = true;
            if (on_error)
            {
                on_error("parameter '" + root_name + "' has incompatible types: used as " +
                         param_type_name(*c.effective_type) + " (" + c.first_origin + ") and as " +
                         param_type_name(usage_type) + ": use separate parameters for text and numeric/boolean values");
            }
        }
        return;
    }
    c.effective_type = *joined;
    if (usage_type == ParamType::Number)
    {
        c.saw_number = true;
        if (c.template_type && *c.template_type == ParamType::Integer && c.has_values)
        {
            std::vector<config::ParamValue> normalized;
            for (const config::ParamValue& v : c.allowed_values)
            {
                if (auto norm = normalize_param_for_type(v, ParamType::Integer, true))
                {
                    if (std::none_of(normalized.begin(), normalized.end(), [&](const config::ParamValue& existing) {
                            return param_values_equal(ParamType::Integer, existing, *norm);
                        }))
                    {
                        normalized.push_back(std::move(*norm));
                    }
                }
            }
            c.allowed_values = std::move(normalized);
        }
    }
}

bool ParamConstraintTracker::is_unconflicted_string_constraint(const std::string& name) const
{
    const auto cit = constraints_.find(name);
    return cit != constraints_.end() && cit->second.effective_type && *cit->second.effective_type == ParamType::String &&
           !cit->second.conflict_reported;
}

void ParamConstraintTracker::emit_metadata(const std::vector<std::string>& leading_names,
                                           std::vector<ScenarioParamMeta>& out) const
{
    std::set<std::string> emitted;
    const auto push_meta = [&](const std::string& name) {
        if (!emitted.insert(name).second)
        {
            return;
        }
        const auto it = constraints_.find(name);
        if (it == constraints_.end() || !it->second.template_type || it->second.conflict_reported)
        {
            return;
        }
        const ParamConstraint& c = it->second;
        ScenarioParamMeta meta;
        meta.name = name;
        meta.type = param_type_name(*c.template_type);
        if (c.has_values)
        {
            meta.values.reserve(c.allowed_values.size());
            for (const config::ParamValue& v : c.allowed_values)
            {
                meta.values.push_back(v.text);
            }
        }
        meta.description = c.description;
        out.push_back(std::move(meta));
    };
    for (const std::string& name : leading_names)
    {
        push_meta(name);
    }
    for (const std::string& name : order_)
    {
        push_meta(name);
    }
}

} // namespace vehicle_sil::scenario::reader
