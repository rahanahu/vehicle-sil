// SPDX-License-Identifier: MIT
//
// Unified condition-YAML grammar and catalog binding for `expect`, `wait_until`, and `ramp`/`wave`
// beside-`expect` (scenario_reader.hpp). One unbound parser drives parameter resolution
// (resolve_step_params), metadata scanning (scan_steps_metadata), and catalog binding
// (read_conditions), so adding a new comparison RHS form requires no duplicate YAML traversal.
#include "scenario_reader.hpp"

#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario::reader {

bool Reader::parse_unbound_variable_ref_map(ryml::id_type map_node, Compare op, const std::string& lhs_name,
                                            const std::string& key, bool emit_errors, const ScenarioVariable* lhs_var,
                                            UnboundConditionEntry& entry, ryml::id_type& var_node_out)
{
    var_node_out = ryml::NONE;
    entry.key_nodes.push_back(map_node);
    if (!tree().has_children(map_node))
    {
        if (emit_errors)
        {
            const std::string lhsDesc =
                lhs_var != nullptr ? lhs_var->text + " (" + type_name(lhs_var->type) + ")" : lhs_name;
            error("value", doc().line(map_node),
                  key + " of " + lhsDesc +
                      " must be a value or { variable: <participant>.<variable> }, not an empty mapping");
        }
        return false;
    }
    ryml::id_type varNode = ryml::NONE;
    ryml::id_type nestedTolNode = ryml::NONE;
    bool ok = true;
    std::map<std::string, std::size_t> refKeys;
    const std::string prefix = lhs_name + ": " + key + ": ";
    for (auto refChild = tree().first_child(map_node); refChild != ryml::NONE; refChild = tree().next_sibling(refChild))
    {
        const std::string refKey = tree().has_key(refChild) ? config::detail::to_string(tree().key(refChild)) : std::string{};
        if (refKey == "variable")
        {
            entry.variable_ref_nodes.push_back(refChild);
        }
        else
        {
            entry.value_nodes.push_back(refChild);
        }
        if (emit_errors)
        {
            if (!first_occurrence(refKeys, refKey, refChild, prefix))
            {
                ok = false;
                continue;
            }
        }
        else if (!refKeys.emplace(refKey, doc().line(refChild)).second)
        {
            ok = false;
            continue;
        }
        if (refKey == "variable")
        {
            varNode = refChild;
        }
        else if (refKey == "tolerance" && op == Compare::Near)
        {
            nestedTolNode = refChild;
            ok = false;
        }
        else
        {
            if (emit_errors)
            {
                unknown_key(refChild, refKey, prefix, kVariableRefKeys);
            }
            ok = false;
        }
    }
    if (nestedTolNode != ryml::NONE && emit_errors)
    {
        const std::string shownVar = varNode != ryml::NONE && is_scalar(varNode) && !is_null(varNode)
                                         ? config::detail::to_string(tree().val(varNode))
                                         : "<participant>.<variable>";
        const std::string shownTol = is_scalar(nestedTolNode) && !is_null(nestedTolNode) ? text_of(nestedTolNode) : "<number>";
        error("unknown-key", doc().line(nestedTolNode),
              prefix + "tolerance goes beside near, not inside { variable: ... }: write { near: { variable: " + shownVar +
                  " }, tolerance: " + shownTol + " }");
    }
    if (varNode == ryml::NONE)
    {
        return false;
    }
    var_node_out = varNode;
    return ok;
}

Reader::UnboundConditionEntry Reader::parse_unbound_condition_entry(ryml::id_type entry_node, const std::string& lhs_name,
                                                                    bool emit_errors, const ScenarioVariable* lhs_var)
{
    UnboundConditionEntry entry;
    entry.lhs_name = lhs_name;
    entry.entry_node = entry_node;
    entry.line = doc().line(entry_node);

    if (!tree().is_map(entry_node))
    {
        entry.value_nodes.push_back(entry_node);
        entry.comparisons.push_back(UnboundComparison{
            Compare::Eq, {}, entry_node, UnboundRhsKind::Value, entry_node, entry.line});
        return entry;
    }

    entry.key_nodes.push_back(entry_node);
    bool hasDirectVariable = false;
    for (auto part = tree().first_child(entry_node); part != ryml::NONE; part = tree().next_sibling(part))
    {
        if (tree().has_key(part) && config::detail::to_string(tree().key(part)) == "variable")
        {
            hasDirectVariable = true;
            break;
        }
    }

    if (hasDirectVariable)
    {
        ryml::id_type varPart = ryml::NONE;
        ryml::id_type tolPart = ryml::NONE;
        std::vector<std::string> opKeys;
        std::map<std::string, std::size_t> keys;
        for (auto part = tree().first_child(entry_node); part != ryml::NONE; part = tree().next_sibling(part))
        {
            const std::string key = tree().has_key(part) ? config::detail::to_string(tree().key(part)) : std::string{};
            if (key == "variable")
            {
                entry.variable_ref_nodes.push_back(part);
            }
            else if (compare_of(key).has_value() && tree().is_map(part))
            {
                entry.key_nodes.push_back(part);
                for (auto sub = tree().first_child(part); sub != ryml::NONE; sub = tree().next_sibling(sub))
                {
                    const std::string subKey = tree().has_key(sub) ? config::detail::to_string(tree().key(sub)) : std::string{};
                    if (subKey == "variable")
                    {
                        entry.variable_ref_nodes.push_back(sub);
                    }
                    else
                    {
                        entry.value_nodes.push_back(sub);
                    }
                }
            }
            else
            {
                entry.value_nodes.push_back(part);
            }

            if (emit_errors)
            {
                if (!first_occurrence(keys, key, part, lhs_name + ": "))
                {
                    entry.valid = false;
                    continue;
                }
            }
            else if (!keys.emplace(key, doc().line(part)).second)
            {
                entry.valid = false;
                continue;
            }
            if (key == "variable")
            {
                varPart = part;
            }
            else if (key == "tolerance")
            {
                tolPart = part;
            }
            else if (compare_of(key).has_value())
            {
                opKeys.push_back(key);
            }
            else
            {
                if (emit_errors)
                {
                    unknown_key(part, key, lhs_name + ": ", kVariableRefKeys);
                }
                entry.valid = false;
            }
        }
        const std::string shownVar = varPart != ryml::NONE && is_scalar(varPart) && !is_null(varPart)
                                         ? config::detail::to_string(tree().val(varPart))
                                         : "<participant>.<variable>";
        if (tolPart != ryml::NONE && opKeys.empty())
        {
            if (emit_errors)
            {
                const std::string shownTol = is_scalar(tolPart) && !is_null(tolPart) ? text_of(tolPart) : "<number>";
                error("value", doc().line(tolPart),
                      lhs_name + ": variable and tolerance cannot be combined directly: write { near: { variable: " +
                          shownVar + " }, tolerance: " + shownTol + " }");
            }
            entry.valid = false;
        }
        else if (!opKeys.empty())
        {
            if (emit_errors)
            {
                error("value", entry.line,
                      lhs_name + ": variable cannot be combined with " + config::detail::join(opKeys) +
                          " in the same mapping: write { eq: { variable: " + shownVar + " }, ... }");
            }
            entry.valid = false;
        }
        else if (entry.valid && varPart != ryml::NONE)
        {
            entry.comparisons.push_back(UnboundComparison{
                Compare::Eq, "variable", varPart, UnboundRhsKind::VariableRef, varPart, doc().line(varPart)});
        }
        return entry;
    }

    std::map<std::string, std::size_t> keys;
    for (auto part = tree().first_child(entry_node); part != ryml::NONE; part = tree().next_sibling(part))
    {
        const std::string key = tree().has_key(part) ? config::detail::to_string(tree().key(part)) : std::string{};
        const auto op = compare_of(key);
        const bool isDuplicate = emit_errors ? !first_occurrence(keys, key, part, lhs_name + ": ")
                                             : !keys.emplace(key, doc().line(part)).second;
        if (isDuplicate)
        {
            if (op && tree().is_map(part))
            {
                entry.key_nodes.push_back(part);
                for (auto sub = tree().first_child(part); sub != ryml::NONE; sub = tree().next_sibling(sub))
                {
                    const std::string subKey = tree().has_key(sub) ? config::detail::to_string(tree().key(sub)) : std::string{};
                    if (subKey == "variable")
                    {
                        entry.variable_ref_nodes.push_back(sub);
                    }
                    else
                    {
                        entry.value_nodes.push_back(sub);
                    }
                }
            }
            else
            {
                entry.value_nodes.push_back(part);
            }
            continue;
        }
        if (key == "tolerance")
        {
            entry.value_nodes.push_back(part);
            entry.tolerance_node = part;
            entry.tolerance_line = doc().line(part);
            continue;
        }
        if (!op)
        {
            entry.value_nodes.push_back(part);
            if (emit_errors)
            {
                if (config::detail::closest(key, kConditionKeys) == "variable")
                {
                    error("unknown-key", doc().line(part),
                          lhs_name + ": unknown key '" + key +
                              "': did you mean 'variable'? (write { variable: <participant>.<variable> }, or use one "
                              "of the keys here: " +
                              config::detail::join(kCompareKeys) + ")");
                }
                else
                {
                    unknown_key(part, key, lhs_name + ": ", kCompareKeys);
                }
            }
            entry.valid = false;
            continue;
        }
        entry.has_near = entry.has_near || *op == Compare::Near;
        if (tree().is_map(part))
        {
            // For ordered operators on bool/enum LHS, skip ref-map syntax errors here so catalog binding
            // emits the clearer "compares numbers, and ... is a bool/enum: use eq or ne" error.
            const bool orderedOnNonNumeric =
                lhs_var != nullptr && *op != Compare::Eq && *op != Compare::Ne &&
                (lhs_var->type == control::ValueType::Bool || lhs_var->type == control::ValueType::Enum);
            ryml::id_type varNode = ryml::NONE;
            const bool refOk =
                parse_unbound_variable_ref_map(part, *op, lhs_name, key, emit_errors && !orderedOnNonNumeric, lhs_var,
                                               entry, varNode);
            if (!refOk && !orderedOnNonNumeric)
            {
                entry.valid = false;
                continue;
            }
            entry.comparisons.push_back(UnboundComparison{
                *op, key, part, UnboundRhsKind::VariableRef, varNode, doc().line(part)});
        }
        else
        {
            entry.value_nodes.push_back(part);
            entry.comparisons.push_back(UnboundComparison{
                *op, key, part, UnboundRhsKind::Value, part, doc().line(part)});
        }
    }

    const bool hasTolerance = entry.tolerance_node != ryml::NONE;
    if (entry.has_near != hasTolerance)
    {
        if (emit_errors)
        {
            error("value", entry.has_near ? entry.line : entry.tolerance_line,
                  entry.has_near
                      ? lhs_name + ": near needs tolerance (how far from the value it may be): add tolerance: <number>"
                      : lhs_name + ": tolerance goes with near (near: <value>, tolerance: <number>): add near or remove it");
        }
        entry.valid = false;
    }
    if (entry.valid && entry.comparisons.empty())
    {
        if (emit_errors)
        {
            error("value", entry.line,
                  lhs_name + ": nothing to compare with: give one of " + config::detail::join(kCompareKeys) +
                      ", or the value itself");
        }
        entry.valid = false;
    }
    return entry;
}

void Reader::walk_condition_param_nodes(ryml::id_type map_node, const std::function<void(ryml::id_type)>& on_key_node,
                                        const std::function<void(ryml::id_type)>& on_variable_ref_node,
                                        const std::function<void(ryml::id_type)>& on_value_node)
{
    if (on_key_node)
    {
        on_key_node(map_node);
    }
    for (auto cond = tree().first_child(map_node); cond != ryml::NONE; cond = tree().next_sibling(cond))
    {
        const std::string lhsName = tree().has_key(cond) ? config::detail::to_string(tree().key(cond)) : std::string{};
        const UnboundConditionEntry entry = parse_unbound_condition_entry(cond, lhsName, /*emit_errors=*/false);
        if (on_key_node)
        {
            for (const ryml::id_type keyNode : entry.key_nodes)
            {
                on_key_node(keyNode);
            }
        }
        if (on_variable_ref_node)
        {
            for (const ryml::id_type varNode : entry.variable_ref_nodes)
            {
                on_variable_ref_node(varNode);
            }
        }
        if (on_value_node)
        {
            for (const ryml::id_type valNode : entry.value_nodes)
            {
                on_value_node(valNode);
            }
        }
    }
}

bool Reader::read_rhs_variable(ryml::id_type var_node, std::size_t lhs_variable, const std::string& what,
                               const std::string& prefix, StepReadState& state, std::optional<std::size_t>& rhs_out,
                               std::string& rhs_text_out)
{
    rhs_out.reset();
    rhs_text_out.clear();
    const std::size_t varLine = doc().line(var_node);
    if (!is_scalar(var_node) || is_null(var_node))
    {
        error("value", varLine,
              prefix + "variable must be <participant>.<variable> (e.g. " + example_variable() + "), not " +
                  shown_value(var_node));
        return false;
    }
    const std::string rawText = config::detail::to_string(tree().val(var_node));
    const bool isQuoted = tree().is_val_quoted(var_node);
    if (param_at(var_node) != nullptr || rawText.find("${") != std::string::npos)
    {
        error("scenario-param", varLine,
              "'" + rawText + "': a parameter (${...}) stands for a value, not for a variable's name: write the name out");
        return false;
    }
    if (!isQuoted && is_yaml12_non_string_literal(rawText))
    {
        error("value", varLine,
              prefix + "variable must be <participant>.<variable> (e.g. " + example_variable() + "), not " +
                  shown_value(var_node));
        return false;
    }
    const std::size_t absentBefore = state.absent.size();
    const auto rhs = variable_by_name(rawText, varLine, state.absent);
    if (!rhs)
    {
        if (state.absent.size() > absentBefore)
        {
            rhs_text_out = rawText;
            return true;
        }
        return !check_catalog_;
    }
    const ScenarioVariable& lhsVar = scenario_.variables[lhs_variable];
    const ScenarioVariable& rhsVar = scenario_.variables[*rhs];
    const std::string pre = what + " of " + lhsVar.text + " (" + type_name(lhsVar.type) + ")";
    if (*rhs == lhs_variable)
    {
        error("scenario-value", varLine,
              pre + " compares " + lhsVar.text + " with itself: name another variable, or write a constant value");
        return false;
    }
    const bool lhsNumeric = lhsVar.type == control::ValueType::Integer || lhsVar.type == control::ValueType::Real;
    const bool rhsNumeric = rhsVar.type == control::ValueType::Integer || rhsVar.type == control::ValueType::Real;
    if (lhsNumeric != rhsNumeric || (!lhsNumeric && lhsVar.type != rhsVar.type))
    {
        error("scenario-value", varLine,
              pre + " cannot compare with " + rhsVar.text + " (" + type_name(rhsVar.type) + "): " +
                  (lhsNumeric ? "an integer or real variable can be compared only with another integer or real variable"
                              : lhsVar.type == control::ValueType::Bool
                                    ? "a bool variable can be compared only with another bool variable"
                                    : "an enum variable can be compared only with another enum variable with the same items"));
        return false;
    }
    if (lhsVar.type == control::ValueType::Enum && !enum_items_match(lhsVar.items, rhsVar.items))
    {
        error("scenario-value", varLine,
              pre + " cannot compare with " + rhsVar.text + ": their enum items do not match (" + lhsVar.text + " has " +
                  items_text(lhsVar.items) + "; " + rhsVar.text + " has " + items_text(rhsVar.items) +
                  "): if their item values match, align item names or shared subsets with variables.<name>.map in the configuration file (docs/simulation-config.md)");
        return false;
    }
    rhs_out = *rhs;
    rhs_text_out = rhsVar.text;
    return true;
}

void Reader::read_conditions(ryml::id_type node, ScenarioStep& step, StepReadState& state, const std::string& action)
{
    if (!tree().is_map(node) || !tree().has_children(node))
    {
        error("value", doc().line(node),
              action + " must be a mapping of variables to what they must be ({ " + example_variable() +
                  ": { ge: 1 } }), not " + shown_value(node));
        return;
    }
    std::map<std::string, std::size_t> seen;
    for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
    {
        const std::string name = config::detail::to_string(tree().key(child));
        if (!first_occurrence(seen, name, child, action + ": "))
        {
            continue;
        }
        const std::size_t absentBeforeLhs = state.absent.size();
        const auto v = variable(child, state.absent);
        if (!v)
        {
            for (std::size_t i = absentBeforeLhs; i < state.absent.size(); ++i)
            {
                state.condition_bare_absent.insert(state.absent[i]);
            }
            continue;
        }
        const control::ValueType lhsType = scenario_.variables[*v].type;
        const std::string lhsText = scenario_.variables[*v].text;

        const UnboundConditionEntry parsed =
            parse_unbound_condition_entry(child, name, /*emit_errors=*/true, &scenario_.variables[*v]);

        ScenarioCondition condition;
        condition.variable = *v;
        condition.line = parsed.line;
        std::vector<std::string> rhsTexts;
        std::vector<std::string> condAbsent;
        bool good = parsed.valid;

        double tolerance = 0.0;
        if (parsed.tolerance_node != ryml::NONE)
        {
            record_direct_param_usage(parsed.tolerance_node, ParamType::Number);
            if (!plain_number(parsed.tolerance_node, tolerance) || tolerance < 0)
            {
                error("value", parsed.tolerance_line,
                      "tolerance must be a number that is not negative, not " + shown_value(parsed.tolerance_node));
                good = false;
            }
        }

        for (const UnboundComparison& cmp : parsed.comparisons)
        {
            const bool ordered = cmp.op != Compare::Eq && cmp.op != Compare::Ne;
            if (ordered && (lhsType == control::ValueType::Bool || lhsType == control::ValueType::Enum))
            {
                error("scenario-value", cmp.line,
                      cmp.key + " compares numbers, and " + lhsText + " is " +
                          (lhsType == control::ValueType::Bool ? "a bool" : "an enum") + ": use eq or ne");
                good = false;
                continue;
            }
            if (cmp.rhs_kind == UnboundRhsKind::VariableRef)
            {
                const bool shorthandRef = cmp.key == "variable";
                const std::string what = shorthandRef ? std::string("the value") : cmp.key;
                const std::string prefix = shorthandRef ? (name + ": ") : (name + ": " + cmp.key + ": ");
                std::optional<std::size_t> rhsIdx;
                std::string rhsText;
                const std::size_t absentBefore = state.absent.size();
                if (!read_rhs_variable(cmp.rhs_node, *v, what, prefix, state, rhsIdx, rhsText))
                {
                    good = false;
                    continue;
                }
                condition.all.push_back(
                    ScenarioComparison{cmp.op, control::Value{}, cmp.op == Compare::Near ? tolerance : 0.0, rhsIdx});
                rhsTexts.push_back(std::move(rhsText));
                for (std::size_t i = absentBefore; i < state.absent.size(); ++i)
                {
                    condAbsent.push_back(state.absent[i]);
                }
            }
            else
            {
                const std::string what = cmp.key.empty() ? std::string("the value") : cmp.key;
                const auto value = value_of(cmp.rhs_node, *v, what, false);
                if (!value)
                {
                    good = false;
                    continue;
                }
                condition.all.push_back(
                    ScenarioComparison{cmp.op, *value, cmp.op == Compare::Near ? tolerance : 0.0});
                rhsTexts.emplace_back();
            }
        }

        if (good)
        {
            for (const std::string& absName : condAbsent)
            {
                state.condition_formatted_absent.insert(absName);
            }
            condition.text = condition_text(scenario_.variables[*v], condition, rhsTexts);
            step.conditions.push_back(std::move(condition));
        }
        else
        {
            for (const std::string& absName : condAbsent)
            {
                state.condition_bare_absent.insert(absName);
            }
        }
    }
}

std::optional<Compare> Reader::compare_of(const std::string& key)
{
    for (const Compare op : {Compare::Eq, Compare::Ne, Compare::Ge, Compare::Le, Compare::Gt, Compare::Lt, Compare::Near})
    {
        if (key == compare_name(op))
        {
            return op;
        }
    }
    return std::nullopt;
}

std::string Reader::condition_text(const ScenarioVariable& var, const ScenarioCondition& condition,
                                   const std::vector<std::string>& rhs_texts)
{
    std::string out = var.text;
    bool first = true;
    for (std::size_t i = 0; i < condition.all.size(); ++i)
    {
        const auto& c = condition.all[i];
        const std::string rhs = i < rhs_texts.size() && !rhs_texts[i].empty() ? rhs_texts[i] : value_text(c.value, &var);
        out += std::string(first ? " " : ", ") + compare_name(c.op) + " " + rhs +
               (c.op == Compare::Near ? " (tolerance " + number_text(c.tolerance) + ")" : "");
        first = false;
    }
    return out;
}

} // namespace vehicle_sil::scenario::reader
