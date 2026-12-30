// SPDX-License-Identifier: MIT
//
// Unified condition-YAML grammar and catalog binding for `expect`, `wait_until`, and `ramp`/`wave`
// beside-`expect` (scenario_reader.hpp). One unbound parser drives parameter resolution
// (resolve_step_params), metadata scanning (scan_steps_metadata), and catalog binding
// (read_conditions), so adding a new comparison RHS form requires no duplicate YAML traversal.
#include "scenario_reader.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"

#include <algorithm>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario::reader {

namespace {

bool is_ordered_compare(Compare op) noexcept { return op != Compare::Eq && op != Compare::Ne; }

bool is_numeric_type(control::ValueType type) noexcept
{
    return type == control::ValueType::Integer || type == control::ValueType::Real;
}

} // namespace

bool Reader::check_ordered_numeric_variable(Compare op, const ScenarioVariable& var, const YamlNode* node,
                                            std::size_t line)
{
    if (!is_ordered_compare(op) || is_numeric_type(var.type))
    {
        return true;
    }
    const std::string msg = std::string(compare_name(op)) + " compares numbers, and " + var.text + " is " +
                            (var.type == control::ValueType::Bool ? "a bool" : "an enum") + ": use eq or ne";
    if (node != nullptr)
    {
        error_at("scenario-value", *node, msg);
    }
    else
    {
        error("scenario-value", line, msg);
    }
    return false;
}

bool Reader::parse_unbound_variable_ref_map(const YamlNode& map_node, Compare op, const std::string& lhs_name,
                                            const std::string& key, bool emit_errors, const ScenarioVariable* lhs_var,
                                            UnboundConditionEntry& entry, const YamlNode*& var_node_out)
{
    var_node_out = nullptr;
    if (map_node.mapping_entries.empty())
    {
        if (emit_errors)
        {
            const std::string lhsDesc =
                lhs_var != nullptr ? lhs_var->text + " (" + type_name(lhs_var->type) + ")" : lhs_name;
            error_at("value", map_node,
                     key + " of " + lhsDesc +
                         " must be a value or { variable: <participant>.<variable> }, not an empty mapping");
        }
        return false;
    }
    const YamlNode* varNode = nullptr;
    const YamlNode* nestedTolNode = nullptr;
    bool ok = true;
    std::set<std::string> refKeys;
    const std::string prefix = lhs_name + ": " + key + ": ";
    for (const YamlMapEntry& refEntry : map_node.mapping_entries)
    {
        const std::string& refKey = refEntry.key;
        entry.key_entries.push_back(&refEntry);
        if (refKey == "variable")
        {
            entry.variable_ref_entries.push_back(&refEntry);
        }
        else
        {
            entry.value_nodes.push_back(refEntry.value.get());
        }
        if (!refKeys.insert(refKey).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        if (refKey == "variable")
        {
            varNode = refEntry.value.get();
        }
        else if (refKey == "tolerance" && op == Compare::Near)
        {
            nestedTolNode = refEntry.value.get();
            ok = false;
        }
        else
        {
            if (emit_errors)
            {
                unknown_key(refEntry, prefix, kVariableRefKeys);
            }
            ok = false;
        }
    }
    if (nestedTolNode != nullptr && emit_errors)
    {
        const std::string shownVar =
            varNode != nullptr && varNode->is_string() ? varNode->string_value : "<participant>.<variable>";
        const std::string shownTol = is_scalar_value(*nestedTolNode) ? text_of(*nestedTolNode) : "<number>";
        error_at("unknown-key", *nestedTolNode,
                 prefix + "tolerance goes beside near, not inside { variable: ... }: write { near: { variable: " +
                     shownVar + " }, tolerance: " + shownTol + " }");
    }
    if (varNode == nullptr)
    {
        return false;
    }
    var_node_out = varNode;
    return ok;
}

Reader::UnboundConditionEntry Reader::parse_unbound_condition_entry(const YamlNode& entry_node,
                                                                    const std::string& lhs_name, bool emit_errors,
                                                                    const ScenarioVariable* lhs_var)
{
    UnboundConditionEntry entry;
    entry.lhs_name = lhs_name;
    entry.entry_node = &entry_node;
    entry.line = entry_node.location.line;

    if (!entry_node.is_mapping())
    {
        entry.value_nodes.push_back(&entry_node);
        entry.comparisons.push_back(
            UnboundComparison{Compare::Eq, {}, &entry_node, UnboundRhsKind::Value, &entry_node, entry.line});
        return entry;
    }

    bool hasDirectVariable = false;
    for (const YamlMapEntry& partEntry : entry_node.mapping_entries)
    {
        if (partEntry.key == "variable")
        {
            hasDirectVariable = true;
            break;
        }
    }

    if (hasDirectVariable)
    {
        const YamlNode* varPart = nullptr;
        const YamlNode* tolPart = nullptr;
        std::vector<std::string> opKeys;
        std::set<std::string> keys;
        for (const YamlMapEntry& partEntry : entry_node.mapping_entries)
        {
            const std::string& key = partEntry.key;
            const YamlNode& part = *partEntry.value;
            entry.key_entries.push_back(&partEntry);
            if (key == "variable")
            {
                entry.variable_ref_entries.push_back(&partEntry);
            }
            else if (compare_of(key).has_value() && part.is_mapping())
            {
                for (const YamlMapEntry& subEntry : part.mapping_entries)
                {
                    entry.key_entries.push_back(&subEntry);
                    if (subEntry.key == "variable")
                    {
                        entry.variable_ref_entries.push_back(&subEntry);
                    }
                    else
                    {
                        entry.value_nodes.push_back(subEntry.value.get());
                    }
                }
            }
            else
            {
                entry.value_nodes.push_back(&part);
            }

            if (!keys.insert(key).second)
            {
                entry.valid = false;
                continue; // yaml-duplicate-key already emitted
            }
            if (key == "variable")
            {
                varPart = &part;
            }
            else if (key == "tolerance")
            {
                tolPart = &part;
            }
            else if (compare_of(key).has_value() || key == "availability" || key == "transition")
            {
                opKeys.push_back(key);
            }
            else
            {
                if (emit_errors)
                {
                    unknown_key(partEntry, lhs_name + ": ", kVariableRefKeys);
                }
                entry.valid = false;
            }
        }
        const std::string shownVar =
            varPart != nullptr && varPart->is_string() ? varPart->string_value : "<participant>.<variable>";
        if (tolPart != nullptr && opKeys.empty())
        {
            if (emit_errors)
            {
                const std::string shownTol = is_scalar_value(*tolPart) ? text_of(*tolPart) : "<number>";
                error_at("value", *tolPart,
                         lhs_name + ": variable and tolerance cannot be combined directly: write { near: { variable: " +
                             shownVar + " }, tolerance: " + shownTol + " }");
            }
            entry.valid = false;
        }
        else if (!opKeys.empty())
        {
            if (emit_errors)
            {
                const bool hasTransition =
                    std::find(opKeys.begin(), opKeys.end(), "transition") != opKeys.end();
                if (hasTransition)
                {
                    error_at("value", entry_node,
                             lhs_name + ": variable cannot be combined with " + config::detail::join(opKeys) +
                                 " in the same mapping");
                }
                else
                {
                    const std::string exampleTail =
                        opKeys.size() == 1 && opKeys[0] == "availability" ? "availability: active" : "...";
                    error_at("value", entry_node,
                             lhs_name + ": variable cannot be combined with " + config::detail::join(opKeys) +
                                 " in the same mapping: write { eq: { variable: " + shownVar + " }, " + exampleTail +
                                 " }");
                }
            }
            entry.valid = false;
        }
        else if (entry.valid && varPart != nullptr)
        {
            entry.comparisons.push_back(UnboundComparison{Compare::Eq, "variable", varPart, UnboundRhsKind::VariableRef,
                                                          varPart, varPart->location.line});
        }
        return entry;
    }

    std::set<std::string> keys;
    for (const YamlMapEntry& partEntry : entry_node.mapping_entries)
    {
        const std::string& key = partEntry.key;
        const YamlNode& part = *partEntry.value;
        entry.key_entries.push_back(&partEntry);
        const auto op = compare_of(key);
        if (!keys.insert(key).second)
        {
            if (op && part.is_mapping())
            {
                for (const YamlMapEntry& subEntry : part.mapping_entries)
                {
                    entry.key_entries.push_back(&subEntry);
                    if (subEntry.key == "variable")
                    {
                        entry.variable_ref_entries.push_back(&subEntry);
                    }
                    else
                    {
                        entry.value_nodes.push_back(subEntry.value.get());
                    }
                }
            }
            else
            {
                entry.value_nodes.push_back(&part);
            }
            continue; // yaml-duplicate-key already emitted
        }
        if (key == "tolerance")
        {
            entry.value_nodes.push_back(&part);
            entry.tolerance_node = &part;
            entry.tolerance_line = part.location.line;
            continue;
        }
        if (key == "availability")
        {
            entry.value_nodes.push_back(&part);
            entry.availability_node = &part;
            entry.availability_line = part.location.line;
            continue;
        }
        if (key == "transition")
        {
            entry.value_nodes.push_back(&part);
            entry.transition_node = &part;
            entry.transition_line = part.location.line;
            continue;
        }
        if (!op)
        {
            entry.value_nodes.push_back(&part);
            if (emit_errors)
            {
                if (config::detail::closest(key, kConditionKeys) == "variable")
                {
                    error_at("unknown-key", partEntry,
                             lhs_name + ": unknown key '" + key +
                                 "': did you mean 'variable'? (write { variable: <participant>.<variable> }, or use "
                                 "one of the keys here: " +
                                 config::detail::join(kConditionMapKeys) + ")");
                }
                else
                {
                    unknown_key(partEntry, lhs_name + ": ", kConditionMapKeys);
                }
            }
            entry.valid = false;
            continue;
        }
        entry.has_near = entry.has_near || *op == Compare::Near;
        if (part.is_mapping())
        {
            const bool orderedOnNonNumeric =
                lhs_var != nullptr && is_ordered_compare(*op) && !is_numeric_type(lhs_var->type);
            const YamlNode* varNode = nullptr;
            const bool refOk = parse_unbound_variable_ref_map(part, *op, lhs_name, key,
                                                              emit_errors && !orderedOnNonNumeric, lhs_var, entry,
                                                              varNode);
            if (!refOk && !orderedOnNonNumeric)
            {
                entry.valid = false;
                continue;
            }
            entry.comparisons.push_back(
                UnboundComparison{*op, key, &part, UnboundRhsKind::VariableRef, varNode, part.location.line});
        }
        else
        {
            entry.value_nodes.push_back(&part);
            entry.comparisons.push_back(
                UnboundComparison{*op, key, &part, UnboundRhsKind::Value, &part, part.location.line});
        }
    }

    const bool hasTolerance = entry.tolerance_node != nullptr;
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
    if (entry.transition_node != nullptr &&
        (!entry.comparisons.empty() || entry.availability_node != nullptr || entry.tolerance_node != nullptr))
    {
        if (emit_errors)
        {
            error_at("value", *entry.transition_node,
                     lhs_name +
                         ": transition cannot be combined with value comparisons or availability in the same "
                         "condition (v1 supports a single transition operator alone)");
        }
        entry.valid = false;
    }
    if (entry.valid && entry.comparisons.empty() && entry.availability_node == nullptr &&
        entry.transition_node == nullptr)
    {
        if (emit_errors)
        {
            error_at("value", entry_node,
                     lhs_name + ": nothing to compare with: give one of " + config::detail::join(kConditionMapKeys) +
                         ", or the value itself");
        }
        entry.valid = false;
    }
    return entry;
}

void Reader::walk_condition_param_nodes(const YamlNode& map_node,
                                        const std::function<void(const YamlMapEntry&)>& on_key_entry,
                                        const std::function<void(const YamlMapEntry&)>& on_variable_ref_entry,
                                        const std::function<void(const YamlNode&)>& on_value_node)
{
    const auto walk_entry = [&](const YamlMapEntry& condEntry) {
        if (on_key_entry)
        {
            on_key_entry(condEntry);
        }
        const UnboundConditionEntry entry =
            parse_unbound_condition_entry(*condEntry.value, condEntry.key, /*emit_errors=*/false);
        if (on_key_entry)
        {
            for (const YamlMapEntry* keyEntry : entry.key_entries)
            {
                on_key_entry(*keyEntry);
            }
        }
        if (on_variable_ref_entry)
        {
            for (const YamlMapEntry* varEntry : entry.variable_ref_entries)
            {
                on_variable_ref_entry(*varEntry);
            }
        }
        if (on_value_node)
        {
            for (const YamlNode* valNode : entry.value_nodes)
            {
                on_value_node(*valNode);
            }
        }
    };
    for (const YamlMapEntry& condEntry : map_node.mapping_entries)
    {
        if (condEntry.key == "any")
        {
            if (on_key_entry)
            {
                on_key_entry(condEntry);
            }
            const YamlNode& anyVal = *condEntry.value;
            if (anyVal.is_sequence())
            {
                for (const auto& itemPtr : anyVal.sequence_items)
                {
                    const YamlNode& item = *itemPtr;
                    if (item.is_mapping())
                    {
                        for (const YamlMapEntry& branchEntry : item.mapping_entries)
                        {
                            walk_entry(branchEntry);
                        }
                    }
                    else if (on_value_node)
                    {
                        on_value_node(item);
                    }
                }
            }
            else if (on_value_node)
            {
                on_value_node(anyVal);
            }
            continue;
        }
        walk_entry(condEntry);
    }
}

const std::string* Reader::reference_name(const YamlNode& var_node, const std::string& prefix)
{
    if (has_contract_error_at(var_node))
    {
        return nullptr;
    }
    if (!var_node.is_string())
    {
        error_at("value", var_node,
                 prefix + "variable must be <participant>.<variable> (e.g. " + example_variable() + "), not " +
                     shown_value(var_node));
        return nullptr;
    }
    const std::string& rawText = var_node.string_value;
    if (param_at(var_node) != nullptr || rawText.find("${") != std::string::npos)
    {
        error_at("scenario-param", var_node,
                 "'" + rawText +
                     "': a parameter (${...}) stands for a value, not for a variable's name: write the name out");
        return nullptr;
    }
    return &rawText;
}

bool Reader::read_rhs_variable(const YamlNode& var_node, Compare op, std::optional<std::size_t> lhs_variable,
                               const std::string& lhs_text, const std::string& what, const std::string& prefix,
                               StepReadState& state, std::optional<std::size_t>& rhs_out, std::string& rhs_text_out)
{
    rhs_out.reset();
    rhs_text_out.clear();
    const std::string* name = reference_name(var_node, prefix);
    if (name == nullptr)
    {
        return false;
    }
    const std::string& rawText = *name;
    const bool untyped = !lhs_variable || is_standalone();
    const std::string pre =
        untyped ? (what + " of " + lhs_text)
                : (what + " of " + lhs_text + " (" + type_name(scenario_.variables[*lhs_variable].type) + ")");
    if (rawText == lhs_text)
    {
        error_at("scenario-value", var_node,
                 pre + " compares " + lhs_text + " with itself: name another variable, or write a constant value");
        return false;
    }
    const std::size_t absentBefore = state.absent.size();
    const auto rhs = step_variable(rawText, var_node.location.line, state);
    if (!rhs)
    {
        if (state.absent.size() > absentBefore)
        {
            rhs_text_out = rawText;
            return true;
        }
        return is_inspect();
    }
    const ScenarioVariable& rhsVar = scenario_.variables[*rhs];
    if (untyped)
    {
        if (!is_standalone() && !check_ordered_numeric_variable(op, rhsVar, &var_node, var_node.location.line))
        {
            return false;
        }
        rhs_out = *rhs;
        rhs_text_out = rhsVar.text;
        return true;
    }
    const ScenarioVariable& lhsVar = scenario_.variables[*lhs_variable];
    const bool lhsNumeric = is_numeric_type(lhsVar.type);
    const bool rhsNumeric = is_numeric_type(rhsVar.type);
    if (lhsNumeric != rhsNumeric || (!lhsNumeric && lhsVar.type != rhsVar.type))
    {
        error_at("scenario-value", var_node,
                 pre + " cannot compare with " + rhsVar.text + " (" + type_name(rhsVar.type) + "): " +
                     (lhsNumeric ? "an integer or real variable can be compared only with another integer or real variable"
                                 : lhsVar.type == control::ValueType::Bool
                                       ? "a bool variable can be compared only with another bool variable"
                                       : "an enum variable can be compared only with another enum variable with the same items"));
        return false;
    }
    if (lhsVar.type == control::ValueType::Enum && !enum_items_match(lhsVar.items, rhsVar.items))
    {
        error_at("scenario-value", var_node,
                 pre + " cannot compare with " + rhsVar.text + ": their enum items do not match (" + lhsVar.text +
                     " has " + items_text(lhsVar.items) + "; " + rhsVar.text + " has " + items_text(rhsVar.items) +
                     "): if their item values match, align item names or shared subsets with variables.<name>.map in "
                     "the configuration file (docs/simulation-config.md)");
        return false;
    }
    rhs_out = *rhs;
    rhs_text_out = rhsVar.text;
    return true;
}

bool Reader::read_condition_tolerance(const YamlNode& node, double& tolerance_out)
{
    record_direct_param_usage(node, ParamType::Number);
    if (has_contract_error_at(node))
    {
        return false;
    }
    if (!plain_number(node, tolerance_out) || tolerance_out < 0)
    {
        error_at("value", node, "tolerance must be a number that is not negative, not " + shown_value(node));
        return false;
    }
    return true;
}

std::optional<control::Availability> Reader::read_condition_availability(const YamlNode& node,
                                                                         const std::string& lhs_text)
{
    record_direct_param_usage(node, ParamType::String);
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    std::string availText;
    const bool isStr = plain_string(node, availText);
    if (isStr && availText == "active")
    {
        return control::Availability::Active;
    }
    if (isStr && availText == "inactive")
    {
        return control::Availability::Inactive;
    }
    if (isStr && availText == "unknown")
    {
        return control::Availability::Unknown;
    }
    static const std::vector<std::string> kAvailabilityValues = {"active", "inactive", "unknown"};
    const std::string guess = isStr ? config::detail::closest(availText, kAvailabilityValues) : std::string{};
    error_at("scenario-value", node,
             "availability of " + lhs_text + " must be active, inactive, or unknown, not " + shown_value(node) +
                 (guess.empty() ? std::string{} : ": did you mean '" + guess + "'?"));
    return std::nullopt;
}

std::optional<Transition> Reader::read_condition_transition(const YamlNode& node, const std::string& lhs_text)
{
    record_direct_param_usage(node, ParamType::String);
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    std::string transText;
    const bool isStr = plain_string(node, transText);
    if (isStr && transText == "changed")
    {
        return Transition::Changed;
    }
    if (isStr && transText == "rising")
    {
        return Transition::Rising;
    }
    if (isStr && transText == "falling")
    {
        return Transition::Falling;
    }
    if (isStr && transText == "unchanged")
    {
        error_at("scenario-value", node,
                 "transition of " + lhs_text +
                     " does not support 'unchanged' (a single-step unchanged check is easily confused with duration "
                     "stability); to verify a value stays constant over a window, use a value comparison with "
                     "hold_for_ms instead");
        return std::nullopt;
    }
    static const std::vector<std::string> kTransitionValues = {"changed", "rising", "falling"};
    const std::string guess = isStr ? config::detail::closest(transText, kTransitionValues) : std::string{};
    error_at("scenario-value", node,
             "transition of " + lhs_text + " must be changed, rising, or falling, not " + shown_value(node) +
                 (guess.empty() ? std::string{} : ": did you mean '" + guess + "'?"));
    return std::nullopt;
}

void Reader::read_any_conditions(const YamlMapEntry& any_entry, const YamlNode& parent_node, ScenarioStep& step,
                                 StepReadState& state, const std::string& action)
{
    step.condition_combinator = ConditionCombinator::Any;
    if (state.beside)
    {
        error_at("scenario-any", any_entry,
                 action + ": any: is not supported in expect beside " + std::string(step_kind_name(step.kind)) +
                     ": use a standalone expect or wait_until step");
        return;
    }
    if (scenario_.samples == ScenarioSamples::AsSent)
    {
        error_at("scenario-any", any_entry,
                 action + ": any: requires samples: every_step (cannot be used with samples: as_sent)");
        return;
    }
    for (const YamlMapEntry& sibling : parent_node.mapping_entries)
    {
        if (sibling.key != "any")
        {
            error_at("scenario-any", sibling,
                     action + ": any: cannot be combined with sibling key '" + sibling.key +
                         "' in the same mapping: put every branch inside any: [...]");
        }
    }
    const YamlNode& anyNode = *any_entry.value;
    if (!anyNode.is_sequence() || anyNode.sequence_items.empty())
    {
        error_at("value", anyNode,
                 action + ": any: must be a non-empty list of single-variable conditions ([{ " + example_variable() +
                     ": { lt: 10 } }, ...]), not " + shown_value(anyNode));
        return;
    }
    for (const auto& itemPtr : anyNode.sequence_items)
    {
        const YamlNode& item = *itemPtr;
        if (!item.is_mapping() || item.mapping_entries.empty())
        {
            error_at("value", item,
                     action + ": each item in any: must be a single-variable mapping ({ " + example_variable() +
                         ": <condition> }), not " + shown_value(item));
            continue;
        }
        std::set<std::string> itemKeys;
        for (const YamlMapEntry& e : item.mapping_entries)
        {
            itemKeys.insert(e.key);
        }
        if (itemKeys.size() > 1)
        {
            error_at("scenario-any", item,
                     action + ": each item in any: must contain exactly one variable, not " +
                         std::to_string(itemKeys.size()) + " keys: put each branch in its own list item");
            continue;
        }
        const YamlMapEntry& branchEntry = item.mapping_entries.front();
        const std::string& name = branchEntry.key;
        if (name == "any" || name == "all" || name == "not")
        {
            error_at("scenario-any", branchEntry,
                     action + ": nested '" + name +
                         ":' is not allowed inside any: (only single-layer any: is supported)");
            continue;
        }
        if (branchEntry.value->is_mapping())
        {
            bool hasNestedCombinator = false;
            for (const YamlMapEntry& partEntry : branchEntry.value->mapping_entries)
            {
                if (partEntry.key == "any" || partEntry.key == "all" || partEntry.key == "not")
                {
                    error_at("scenario-any", partEntry,
                             name + ": nested '" + partEntry.key +
                                 ":' is not allowed inside any: (only single-layer any: is supported)");
                    hasNestedCombinator = true;
                }
            }
            if (hasNestedCombinator)
            {
                continue;
            }
        }
        const std::size_t absentBeforeLhs = state.absent.size();
        const auto v = variable(branchEntry, state);
        if (!v)
        {
            const std::size_t absentAfterLhs = state.absent.size();
            for (std::size_t i = absentBeforeLhs; i < absentAfterLhs; ++i)
            {
                state.condition_bare_absent.insert(state.absent[i]);
            }
            if (absentAfterLhs == absentBeforeLhs)
            {
                continue;
            }
        }
        const bool untyped = !v || is_standalone();
        const std::string lhsText = v ? scenario_.variables[*v].text : name;
        const UnboundConditionEntry parsed =
            parse_unbound_condition_entry(*branchEntry.value, name, /*emit_errors=*/true,
                                          untyped ? nullptr : &scenario_.variables[*v]);

        ScenarioCondition condition;
        if (v)
        {
            condition.variable = *v;
            condition.line = branchEntry.key_location.line;
        }
        bool good = parsed.valid;

        if (parsed.availability_node != nullptr)
        {
            error_at("scenario-any", *parsed.availability_node,
                     name + ": availability is not supported inside any:");
            good = false;
        }
        if (parsed.transition_node != nullptr)
        {
            error_at("scenario-any", *parsed.transition_node,
                     name + ": transition is not supported inside any:");
            good = false;
        }
        bool hasVarRef = !parsed.variable_ref_entries.empty();
        for (const UnboundComparison& cmp : parsed.comparisons)
        {
            if (cmp.rhs_kind == UnboundRhsKind::VariableRef)
            {
                hasVarRef = true;
            }
        }
        if (hasVarRef)
        {
            const YamlNode* refErrNode =
                !parsed.variable_ref_entries.empty() && parsed.variable_ref_entries.front()->value
                    ? parsed.variable_ref_entries.front()->value.get()
                    : branchEntry.value.get();
            error_at("scenario-any", *refErrNode,
                     name + ": variable comparison ({ variable: ... }) is not supported inside any:");
            good = false;
        }
        if (parsed.comparisons.size() > 1)
        {
            error_at("scenario-any", *branchEntry.value,
                     name + ": each item in any: may have only one comparison operator (got " +
                         std::to_string(parsed.comparisons.size()) + ")");
            good = false;
        }

        double tolerance = 0.0;
        if (parsed.tolerance_node != nullptr && !read_condition_tolerance(*parsed.tolerance_node, tolerance))
        {
            good = false;
        }

        if (!hasVarRef && parsed.comparisons.size() == 1)
        {
            const UnboundComparison& cmp = parsed.comparisons.front();
            const bool ordered = is_ordered_compare(cmp.op);
            if (!untyped && !check_ordered_numeric_variable(cmp.op, scenario_.variables[*v], nullptr, cmp.line))
            {
                good = false;
            }
            else if (untyped && ordered)
            {
                const std::string what = cmp.key;
                record_direct_param_usage(*cmp.rhs_node, ParamType::Number);
                if (has_contract_error_at(*cmp.rhs_node))
                {
                    good = false;
                }
                else
                {
                    double num = 0.0;
                    if (!plain_number(*cmp.rhs_node, num))
                    {
                        error_at("scenario-value", *cmp.rhs_node,
                                 what + " of " + lhsText + " must be a number, not " + shown_value(*cmp.rhs_node) +
                                     (quoted(*cmp.rhs_node) ? ": write the number without quotes"
                                                            : overflow_hint(*cmp.rhs_node)));
                        good = false;
                    }
                    else if (v)
                    {
                        condition.all.push_back(ScenarioComparison{cmp.op, control::Value{num},
                                                                   cmp.op == Compare::Near ? tolerance : 0.0});
                    }
                }
            }
            else if (!v)
            {
                const std::string what = cmp.key.empty() ? std::string("the value") : cmp.key;
                if (!untyped_value_of(*cmp.rhs_node, lhsText, what))
                {
                    good = false;
                }
            }
            else
            {
                const std::string what = cmp.key.empty() ? std::string("the value") : cmp.key;
                const auto value = value_of(*cmp.rhs_node, *v, what, false);
                if (!value)
                {
                    good = false;
                }
                else
                {
                    condition.all.push_back(
                        ScenarioComparison{cmp.op, *value, cmp.op == Compare::Near ? tolerance : 0.0});
                }
            }
        }

        if (v && good)
        {
            condition.text = condition_text(scenario_.variables[*v], condition, {});
            step.conditions.push_back(std::move(condition));
        }
    }
}

void Reader::read_conditions(const YamlNode& node, ScenarioStep& step, StepReadState& state, const std::string& action,
                             std::vector<ScenarioCondition>* target)
{
    std::vector<ScenarioCondition>& dest = target != nullptr ? *target : step.conditions;
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 action + " must be a mapping of variables to what they must be ({ " + example_variable() +
                     ": { ge: 1 } }), not " + shown_value(node));
        return;
    }
    for (const YamlMapEntry& condEntry : node.mapping_entries)
    {
        if (condEntry.key == "any")
        {
            if (target != nullptr || action == "if")
            {
                error_at("scenario-any", condEntry,
                         action + ": any: is only supported in standalone expect and wait_until steps");
                return;
            }
            read_any_conditions(condEntry, node, step, state, action);
            return;
        }
    }
    std::set<std::string> seen;
    for (const YamlMapEntry& condEntry : node.mapping_entries)
    {
        const std::string& name = condEntry.key;
        if (!seen.insert(name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const std::size_t absentBeforeLhs = state.absent.size();
        const auto v = variable(condEntry, state);
        if (!v)
        {
            const std::size_t absentAfterLhs = state.absent.size();
            for (std::size_t i = absentBeforeLhs; i < absentAfterLhs; ++i)
            {
                state.condition_bare_absent.insert(state.absent[i]);
            }
            if (absentAfterLhs == absentBeforeLhs)
            {
                continue;
            }
        }
        const bool untyped = !v || is_standalone();
        const std::string lhsText = v ? scenario_.variables[*v].text : name;

        const UnboundConditionEntry parsed =
            parse_unbound_condition_entry(*condEntry.value, name, /*emit_errors=*/true,
                                          untyped ? nullptr : &scenario_.variables[*v]);

        ScenarioCondition condition;
        if (v)
        {
            condition.variable = *v;
            condition.line = condEntry.key_location.line;
        }
        std::vector<std::string> rhsTexts;
        std::vector<std::string> condAbsent;
        bool good = parsed.valid;

        double tolerance = 0.0;
        if (parsed.tolerance_node != nullptr && !read_condition_tolerance(*parsed.tolerance_node, tolerance))
        {
            good = false;
        }

        if (parsed.availability_node != nullptr)
        {
            const YamlNode& availNode = *parsed.availability_node;
            if (const auto avail = read_condition_availability(availNode, lhsText))
            {
                condition.availability = *avail;
            }
            else
            {
                good = false;
            }
            if (v && condition.availability.has_value() && is_bound())
            {
                const CatalogParticipant* cp =
                    *v < variables_.catalog_participants.size() ? variables_.catalog_participants[*v] : nullptr;
                const control::VariableInfo* info = info_of(*v);
                if (cp != nullptr && info != nullptr)
                {
                    const bool isBuiltin = *v < variables_.is_builtin.size() && variables_.is_builtin[*v];
                    if (isBuiltin)
                    {
                        error_at("scenario-availability-unsupported", availNode,
                                 lhsText + " is a built-in variable and does not report availability", cp->name);
                        good = false;
                    }
                    else if (cp->wire_revision == 0)
                    {
                        error_at("scenario-availability-unsupported", availNode,
                                 lhsText + ": participant '" + cp->name +
                                     "' speaks control wire revision 0, which does not carry availability reports "
                                     "(rebuild the executable with a newer vehicle-sil)",
                                 cp->name);
                        good = false;
                    }
                    else if (cp->describe_availability && !(info->reports_availability || info->availability.has_value()))
                    {
                        error_at("scenario-availability-unsupported", availNode,
                                 lhsText + " does not report availability (VariableOptions::availability is not set)",
                                 cp->name);
                        good = false;
                    }
                    else if (!cp->describe_availability && !(info->reports_availability || info->availability.has_value()))
                    {
                        add(config::Severity::Note, "scenario-availability-unverified", availNode.location.line,
                            lhsText + ": participant '" + cp->name +
                                "' does not advertise \"describe-availability\" in --describe, so whether this "
                                "variable reports availability will be checked at run time",
                            cp->name, {}, availNode.location.column, availNode.path);
                    }
                }
            }
        }

        if (parsed.transition_node != nullptr)
        {
            const YamlNode& transNode = *parsed.transition_node;
            if (const auto trans = read_condition_transition(transNode, lhsText))
            {
                condition.transition = *trans;
            }
            else
            {
                good = false;
            }
            if (scenario_.samples == ScenarioSamples::AsSent)
            {
                error_at("scenario-transition-unsupported", transNode,
                         lhsText +
                             ": transition conditions require samples: every_step (samples: as_sent cannot verify "
                             "consecutive ECU samples); remove samples: as_sent or use value comparisons");
                good = false;
            }
            if (action == "if")
            {
                error_at("value", transNode,
                         lhsText +
                             ": transition conditions cannot be used in 'if' on set; use a standalone expect or "
                             "wait_until step");
                good = false;
            }
            if (state.beside)
            {
                error_at("value", transNode,
                         lhsText +
                             ": transition conditions cannot be used in expect beside ramp or wave; use a standalone "
                             "expect or wait_until step");
                good = false;
            }
            if (state.has_hold_for_ms)
            {
                error_at("value", transNode,
                         lhsText +
                             ": transition conditions cannot be used with hold_for_ms (a transition checks a single "
                             "consecutive sample pair); for duration stability over a window, use a value comparison "
                             "with hold_for_ms instead");
                good = false;
            }
            if (node.mapping_entries.size() > 1)
            {
                error_at("value", transNode,
                         lhsText +
                             ": a transition condition must be the only variable in its step (v1 supports a single "
                             "variable with a single transition operator)");
                good = false;
            }
            if (v && is_bound())
            {
                const bool isBuiltin = *v < variables_.is_builtin.size() && variables_.is_builtin[*v];
                if (isBuiltin)
                {
                    const CatalogParticipant* cp =
                        *v < variables_.catalog_participants.size() ? variables_.catalog_participants[*v] : nullptr;
                    error_at("scenario-transition-unsupported", transNode,
                             lhsText +
                                 " is a built-in variable and cannot be used with transition (transition requires a "
                                 "real ECU variable)",
                             cp != nullptr ? cp->name : std::string{});
                    good = false;
                }
                else if (context_.derived_manifest != nullptr)
                {
                    const std::string& participantName = scenario_.participants[scenario_.variables[*v].participant].name;
                    const bool isDerived = std::any_of(
                        context_.derived_manifest->participants.begin(), context_.derived_manifest->participants.end(),
                        [&participantName](const DerivedParticipantDecl& dp) { return dp.name == participantName; });
                    if (isDerived)
                    {
                        error_at("scenario-transition-unsupported", transNode,
                                 lhsText +
                                     " is a derived variable and cannot be used with transition (transition requires a "
                                     "real ECU variable)",
                                 participantName);
                        good = false;
                    }
                }
            }
            if (!untyped && condition.transition &&
                (*condition.transition == Transition::Rising || *condition.transition == Transition::Falling) &&
                scenario_.variables[*v].type != control::ValueType::Bool)
            {
                error_at("scenario-value", transNode,
                         std::string("transition '") + transition_name(*condition.transition) +
                             "' requires a bool variable, and " + lhsText + " is " +
                             type_name(scenario_.variables[*v].type) + ": use 'changed' or a value comparison");
                good = false;
            }
        }

        std::set<const YamlNode*> visitedRefNodes;
        for (const UnboundComparison& cmp : parsed.comparisons)
        {
            const bool ordered = is_ordered_compare(cmp.op);
            if (!untyped && !check_ordered_numeric_variable(cmp.op, scenario_.variables[*v], nullptr, cmp.line))
            {
                good = false;
                continue;
            }
            if (cmp.rhs_kind == UnboundRhsKind::VariableRef)
            {
                if (cmp.rhs_node != nullptr)
                {
                    visitedRefNodes.insert(cmp.rhs_node);
                }
                const bool shorthandRef = cmp.key == "variable";
                const std::string what = shorthandRef ? std::string("the value") : cmp.key;
                const std::string prefix = shorthandRef ? (name + ": ") : (name + ": " + cmp.key + ": ");
                std::optional<std::size_t> rhsIdx;
                std::string rhsText;
                const std::size_t absentBefore = state.absent.size();
                if (cmp.rhs_node == nullptr ||
                    !read_rhs_variable(*cmp.rhs_node, cmp.op, v, lhsText, what, prefix, state, rhsIdx, rhsText))
                {
                    good = false;
                    continue;
                }
                if (v)
                {
                    condition.all.push_back(
                        ScenarioComparison{cmp.op, control::Value{}, cmp.op == Compare::Near ? tolerance : 0.0, rhsIdx});
                    rhsTexts.push_back(std::move(rhsText));
                    for (std::size_t i = absentBefore; i < state.absent.size(); ++i)
                    {
                        condAbsent.push_back(state.absent[i]);
                    }
                }
            }
            else if (untyped && ordered)
            {
                const std::string what = cmp.key;
                record_direct_param_usage(*cmp.rhs_node, ParamType::Number);
                if (has_contract_error_at(*cmp.rhs_node))
                {
                    good = false;
                    continue;
                }
                double num = 0.0;
                if (!plain_number(*cmp.rhs_node, num))
                {
                    error_at("scenario-value", *cmp.rhs_node,
                             what + " of " + lhsText + " must be a number, not " + shown_value(*cmp.rhs_node) +
                                 (quoted(*cmp.rhs_node) ? ": write the number without quotes" : overflow_hint(*cmp.rhs_node)));
                    good = false;
                    continue;
                }
                if (v)
                {
                    condition.all.push_back(
                        ScenarioComparison{cmp.op, control::Value{num}, cmp.op == Compare::Near ? tolerance : 0.0});
                    rhsTexts.emplace_back();
                }
            }
            else if (!v)
            {
                const std::string what = cmp.key.empty() ? std::string("the value") : cmp.key;
                if (!untyped_value_of(*cmp.rhs_node, lhsText, what))
                {
                    good = false;
                }
            }
            else
            {
                const std::string what = cmp.key.empty() ? std::string("the value") : cmp.key;
                const auto value = value_of(*cmp.rhs_node, *v, what, false);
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

        if (!v)
        {
            for (const YamlMapEntry* ref : parsed.variable_ref_entries)
            {
                if (ref->value == nullptr || visitedRefNodes.count(ref->value.get()) > 0)
                {
                    continue;
                }
                std::optional<std::size_t> rhsIdx;
                std::string rhsText;
                (void)read_rhs_variable(*ref->value, Compare::Eq, v, lhsText, "the value", name + ": ", state, rhsIdx,
                                        rhsText);
            }
            continue;
        }

        if (good)
        {
            for (const std::string& absName : condAbsent)
            {
                state.condition_formatted_absent.insert(absName);
            }
            condition.text = condition_text(scenario_.variables[*v], condition, rhsTexts);
            dest.push_back(std::move(condition));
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

std::string condition_text(const ScenarioVariable& var, const ScenarioCondition& condition,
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
    if (condition.availability)
    {
        out += std::string(first ? " availability " : " with availability ") + availability_name(*condition.availability);
        first = false;
    }
    if (condition.transition)
    {
        out += std::string(first ? " transition " : " with transition ") + transition_name(*condition.transition);
    }
    return out;
}

} // namespace vehicle_sil::scenario::reader
