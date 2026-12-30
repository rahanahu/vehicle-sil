// SPDX-License-Identifier: MIT
//
// The scenario's reader (scenario_reader.hpp): "inputs", dithers, and what the steps put on the
// inputs as the text says it.
#include "scenario_reader.hpp"

namespace vehicle_sil::scenario::reader {

void Reader::note_base(StepReadState& state, std::size_t variable, double value, std::size_t line, bool stays,
                       std::optional<std::int64_t> exact)
{
    state.bases.push_back(InputBase{variable, value, current_file(), line, stays, exact});
}

void Reader::note_lines(const ScenarioStep& step, const StepReadState& state, const std::optional<std::int64_t>& time)
{
    const std::size_t index = scenario_.steps.size(); // (it is pushed after this)
    if (step.kind == StepKind::Stop)
    {
        input_flow_.flow.push_back(InputFlowEntry{index});
    }
    for (const InputBase& base : state.bases)
    {
        input_flow_.flow.push_back(InputFlowEntry{index, base, std::nullopt});
    }
    for (const DitherRecord& dither : state.dithers)
    {
        input_flow_.flow.push_back(InputFlowEntry{index, std::nullopt, input_flow_.dithers.size()});
        input_flow_.dithers.push_back(dither);
    }
    const auto put = [&](std::size_t variable, const std::optional<std::int64_t>& length, const std::string& text,
                         const ScenarioShapeText* shape) {
        ScenarioLineText line;
        line.variable = scenario_.variables[variable].text;
        line.kind = step_kind_name(step.kind);
        line.file = step.file;
        line.line = step.line;
        line.step = index + 1;
        line.from_ms = time;
        if (time && length)
        {
            line.to_ms = *time + *length;
        }
        line.time_source = time ? ScenarioLineText::TimeSource::Text : ScenarioLineText::TimeSource::AfterWait;
        line.after_wait_file = time ? std::string{} : timeline_.wait_file;
        line.after_wait = time ? 0 : timeline_.wait_line;
        line.text = text;
        if (shape != nullptr && !shape->type.empty())
        {
            line.shape = *shape;
        }
        input_flow_.line_variables.push_back(variable);
        input_flow_.lines.push_back(std::move(line));
    };
    for (const ScenarioWrite& w : step.writes)
    {
        input_flow_.placed.insert(w.variable);
        put(w.variable, 0, w.text, nullptr);
    }
    for (const ScenarioMotion& m : step.motions)
    {
        input_flow_.placed.insert(m.variable);
        put(m.variable, m.length_ms, m.text, &m.described);
    }
    for (const ScenarioOverlay& o : step.overlays)
    {
        put(o.variable, std::nullopt, o.text, &o.described);
    }
}

void Reader::check_wide_set_inheritance()
{
    // Structural incompatibility: only an unchanged set can carry an out-of-int32 int64
    // into a motion. A successful integer motion always leaves an int32 base or is checked
    // again when consumed. Never simulate time, phase, or motion end values here.
    if (is_standalone())
    {
        return;
    }
    const std::size_t before = findings_.size();
    std::vector<bool> wide_set(scenario_.variables.size(), false);
    const std::vector<std::size_t> order = scenario_.execution_step_order();
    for (const std::size_t idx : order)
    {
        const ScenarioStep& step = scenario_.steps[idx];
        if (!step.skipped.empty())
        {
            continue;
        }
        if (step.kind == StepKind::Stop && !step.ecu.empty())
        {
            for (std::size_t v = 0; v < wide_set.size(); ++v)
            {
                if (owner_of(v) == step.ecu)
                {
                    wide_set[v] = false;
                }
            }
            continue;
        }
        for (const ScenarioWrite& w : step.writes)
        {
            if (info_of(w.variable) == nullptr || scenario_.variables[w.variable].type != control::ValueType::Integer)
            {
                continue;
            }
            const auto* n = std::get_if<std::int64_t>(&w.value);
            const bool is_wide = (n != nullptr && !detail::in_waveform_int_range(*n));
            if (step.if_conditions.empty())
            {
                wide_set[w.variable] = is_wide;
            }
            else if (is_wide)
            {
                wide_set[w.variable] = true;
            }
        }
        for (const ScenarioMotion& m : step.motions)
        {
            if (wide_set[m.variable] && !m.base && m.shape && m.shape->uses_base())
            {
                add_at(config::Severity::Error, "scenario-value", step.file, m.line > 0 ? m.line : step.line,
                       scenario_.variables[m.variable].text +
                           " inherits a set outside the supported integer waveform range (" + kWaveformIntRangeText +
                           "): supply a valid base or reset the input first",
                       owner_of(m.variable), {}, format_call_stack_text(step.call_stack), step.call_stack);
            }
            wide_set[m.variable] = false;
        }
    }
    if (findings_.size() > before)
    {
        std::stable_sort(findings_.begin(), findings_.end(), [](const config::Finding& x, const config::Finding& y) {
            return x.file != y.file ? x.file < y.file : x.line < y.line;
        });
    }
}

double Reader::as_written(double value, std::size_t variable) const
{
    const control::ValueType type = scenario_.variables[variable].type;
    return type == control::ValueType::Integer ? detail::number_of(detail::value_of_type(value, type)) : value;
}

bool Reader::reaches_outside(const InputBase& base, double reach, std::size_t variable) const
{
    return !in_range(as_written(base.value - reach, variable), variable) ||
           !in_range(as_written(base.value + reach, variable), variable);
}

void Reader::check_dithers()
{
    const std::size_t before = findings_.size();
    std::vector<std::vector<InputBase>> under(input_flow_.dithers.size());
    std::map<std::size_t, std::size_t> on;
    std::map<std::size_t, InputBase> left;
    std::map<std::size_t, std::size_t> valued;
    for (std::size_t i = 0; i < input_flow_.declared; ++i)
    {
        on[input_flow_.dithers[i].variable] = i;
    }
    const auto base_outside_waveform_int = [&](const InputBase& base, double reach, std::size_t variable) {
        const bool base_out = base.exact ? !detail::in_waveform_int_range(*base.exact)
                                         : !detail::in_waveform_int_range(base.value);
        if (base_out)
        {
            return true;
        }
        return !detail::in_waveform_int_range(as_written(base.value - reach, variable)) ||
               !detail::in_waveform_int_range(as_written(base.value + reach, variable));
    };
    const auto base_text = [](const InputBase& b) {
        return b.exact ? std::to_string(*b.exact) : number_text(b.value);
    };
    const std::vector<std::size_t> stepOrder = scenario_.execution_step_order();
    std::vector<std::size_t> execRank(scenario_.steps.size(), 0);
    for (std::size_t pos = 0; pos < stepOrder.size(); ++pos)
    {
        execRank[stepOrder[pos]] = pos;
    }
    std::vector<std::size_t> flowOrder(input_flow_.flow.size());
    std::iota(flowOrder.begin(), flowOrder.end(), std::size_t{0});
    if (!scenario_.parallel_groups.empty())
    {
        std::stable_sort(flowOrder.begin(), flowOrder.end(), [&](std::size_t a, std::size_t b) {
            const std::size_t sa = input_flow_.flow[a].step;
            const std::size_t sb = input_flow_.flow[b].step;
            const std::size_t ra = sa < execRank.size() ? execRank[sa] : sa;
            const std::size_t rb = sb < execRank.size() ? execRank[sb] : sb;
            return ra < rb;
        });
    }
    for (const std::size_t fi : flowOrder)
    {
        const InputFlowEntry& flow = input_flow_.flow[fi];
        const ScenarioStep& step = scenario_.steps[flow.step];
        if (step.kind == StepKind::Stop)
        {
            if (!step.ecu.empty())
            {
                const auto belongs = [&](const auto& entry) { return owner_of(entry.first) == step.ecu; };
                std::erase_if(on, belongs);
                std::erase_if(left, belongs);
                std::erase_if(valued, belongs);
            }
        }
        else if (flow.value)
        {
            const InputBase& base = *flow.value;
            if (const auto at = valued.find(base.variable); at == valued.end() || at->second != flow.step)
            {
                valued[base.variable] = flow.step;
                left.erase(base.variable);
            }
            if (const auto dither = on.find(base.variable); dither != on.end())
            {
                under[dither->second].push_back(base);
            }
            if (base.stays)
            {
                left.insert_or_assign(base.variable, base);
            }
        }
        else if (flow.dither)
        {
            const DitherRecord& dither = input_flow_.dithers[*flow.dither];
            if (dither.off)
            {
                on.erase(dither.variable);
                continue;
            }
            on[dither.variable] = *flow.dither;
            if (const auto base = left.find(dither.variable); base != left.end())
            {
                under[*flow.dither].push_back(base->second);
            }
        }
    }
    for (std::size_t i = 0; i < input_flow_.dithers.size(); ++i)
    {
        const DitherRecord& dither = input_flow_.dithers[i];
        if (dither.off || is_standalone() || info_of(dither.variable) == nullptr)
        {
            continue;
        }
        const ScenarioVariable& var = scenario_.variables[dither.variable];
        const std::string range = range_text(*info_of(dither.variable));
        std::vector<const InputBase*> outside;
        const InputBase* waveform_risk = nullptr;
        for (const InputBase& base : under[i])
        {
            if (var.type == control::ValueType::Integer && base_outside_waveform_int(base, dither.reach, dither.variable))
            {
                if (waveform_risk == nullptr)
                {
                    waveform_risk = &base;
                }
                continue;
            }
            const bool said = std::any_of(outside.begin(), outside.end(), [&base](const InputBase* b) {
                return b->exact == base.exact && b->value == base.value && b->file == base.file && b->line == base.line;
            });
            if (!said && reaches_outside(base, dither.reach, dither.variable))
            {
                outside.push_back(&base);
            }
        }
        if (waveform_risk != nullptr)
        {
            const InputBase& first = *waveform_risk;
            add_at(config::Severity::Warning, "scenario-dither-range", dither.file, dither.line,
                   "the dither of " + var.text + " on the " + base_text(first) + " of " +
                       loc_text(first.file, first.line) + " may go outside the supported integer waveform range (" +
                       kWaveformIntRangeText +
                       "). This is an estimate from the text (the dither that is on when the step comes, not the "
                       "times): if it is right, the run fails before sending the write that is outside. Take the "
                       "dither off before writing larger 64-bit integers (dither: { " +
                       var.text + ": none }), or lower its amplitude",
                   owner_of(dither.variable), {}, format_call_stack_text(dither.call_stack), dither.call_stack);
        }
        else if (!outside.empty())
        {
            const InputBase& first = *outside.front();
            std::string others;
            if (outside.size() > 1)
            {
                std::vector<std::string> where;
                bool hasFile = false;
                for (std::size_t k = 1; k < outside.size(); ++k)
                {
                    if (!outside[k]->file.empty() && outside[k]->file == first.file && outside[k]->line == first.line)
                    {
                        continue;
                    }
                    hasFile = hasFile || !outside[k]->file.empty();
                }
                for (std::size_t k = 1; k < outside.size(); ++k)
                {
                    if (!outside[k]->file.empty() && outside[k]->file == first.file && outside[k]->line == first.line)
                    {
                        continue;
                    }
                    const std::string loc =
                        hasFile ? loc_text(outside[k]->file, outside[k]->line) : short_loc(outside[k]->file, outside[k]->line);
                    if (std::find(where.begin(), where.end(), loc) == where.end())
                    {
                        where.push_back(loc);
                    }
                }
                others = "; so on " + std::to_string(outside.size() - 1) + " other value" + (outside.size() > 2 ? "s" : "");
                if (!where.empty())
                {
                    others += hasFile ? " (" + config::detail::join(where) + ")"
                                      : std::string(" (line") + (where.size() > 1 ? "s " : " ") + config::detail::join(where) + ")";
                }
            }
            const auto boundText = [&](double delta) {
                return number_text(as_written(first.value + delta, dither.variable));
            };
            add_at(config::Severity::Warning, "scenario-dither-range", dither.file, dither.line,
                   "the dither of " + var.text + " may take it out of its range (" + range + "): on the " + base_text(first) +
                       " of " + loc_text(first.file, first.line) + ", the values written go " + (dither.about ? "about " : "") + "from " +
                       boundText(-dither.reach) + " to " + boundText(dither.reach) +
                       (dither.about ? " (three times the amplitude of a gaussian noise, which is its standard deviation)" : "") + others +
                       ". This is an estimate from the text (the dither that is on when the step comes, not the times): if it is "
                       "right, the run fails at the write that is outside. Lower the amplitude, keep the values of " + var.text +
                       " further from the ends of its range, or take the dither off before them (dither: { " + var.text + ": none })",
                   owner_of(dither.variable), {}, format_call_stack_text(dither.call_stack), dither.call_stack);
        }
        if (var.type == control::ValueType::Integer && dither.swing && *dither.swing < 0.5 && !dither.quiet)
        {
            const auto end = std::find_if(under[i].begin(), under[i].end(),
                                          [&](const InputBase& base) { return reaches_outside(base, 0.5, dither.variable); });
            add_at(config::Severity::Warning, "scenario-wave-undersampled", dither.file, dither.line,
                   "the " + dither.shape + " dither of " + var.text + " has an amplitude of " + number_text(*dither.swing) + ", but " +
                       var.text +
                       " is an integer: on a whole value every sum is rounded back to that value, so the ECU sees no dither there (only "
                       "where a ramp or a wave is between two whole values). " +
                       (end == under[i].end() ? std::string("Make the amplitude 0.5 or more")
                                              : "An amplitude of 0.5 or more would show, but on the " +
                                                    (end->exact ? std::to_string(*end->exact) : number_text(end->value)) + " of " +
                                                    loc_text(end->file, end->line) + " it would leave the range (" + range +
                                                    "): keep that value further from the end of the range first, or remove the dither") +
                       dither.as_it_is,
                   owner_of(dither.variable), {}, format_call_stack_text(dither.call_stack), dither.call_stack);
        }
    }
    std::set<std::string> stopped_before;
    std::set<std::size_t> placed_before_stop;
    for (const std::size_t idx : stepOrder)
    {
        const ScenarioStep& step = scenario_.steps[idx];
        if (!step.skipped.empty())
        {
            continue;
        }
        if (step.kind == StepKind::Stop)
        {
            if (!step.ecu.empty())
            {
                stopped_before.insert(step.ecu);
            }
            continue;
        }
        for (const ScenarioWrite& w : step.writes)
        {
            if (!stopped_before.contains(owner_of(w.variable)))
            {
                placed_before_stop.insert(w.variable);
            }
        }
        for (const ScenarioMotion& m : step.motions)
        {
            if (!stopped_before.contains(owner_of(m.variable)))
            {
                placed_before_stop.insert(m.variable);
            }
        }
    }
    for (const ScenarioOverlay& input : scenario_.inputs)
    {
        if (placed_before_stop.count(input.variable) == 0)
        {
            const std::string& name = scenario_.variables[input.variable].text;
            const bool placed_after_stop =
                stopped_before.contains(owner_of(input.variable)) && input_flow_.placed.count(input.variable) > 0;
            add_at(config::Severity::Warning, "scenario-dither-unused", input.file, input.line,
                   placed_after_stop
                       ? "the dither of " + name +
                             " is never written before its ECU is stopped: no step before stop puts a value on " +
                             name +
                             " (set, ramp or wave), and a dither declared in inputs ends when its ECU stops; add a "
                             "set of " +
                             name + " before stop, or set a dither after start"
                       : "the dither of " + name + " is never written: no step that runs puts a value on " + name +
                             " (set, ramp or wave), and a dither is added to what the steps put; add a set of " + name +
                             ", or remove the entry",
                   owner_of(input.variable));
        }
    }
    if (findings_.size() > before)
    {
        std::stable_sort(findings_.begin(), findings_.end(), [](const config::Finding& x, const config::Finding& y) {
            return x.file != y.file ? x.file < y.file : x.line < y.line;
        });
    }
    std::set<std::size_t> listed;
    for (const DitherRecord& dither : input_flow_.dithers)
    {
        listed.insert(dither.variable);
    }
    if (!scenario_.inputs.empty() || !listed.empty() || input_flow_.inputs_written)
    {
        scenario_.has_dither = true;
        std::vector<ScenarioLineText> all = scenario_inputs_text(scenario_);
        for (std::size_t i = 0; i < input_flow_.lines.size(); ++i)
        {
            if (listed.count(input_flow_.line_variables[i]) > 0)
            {
                all.push_back(std::move(input_flow_.lines[i]));
            }
        }
        scenario_.lines = std::move(all);
    }
}

void Reader::read_inputs(const YamlNode& node)
{
    if (!node.is_mapping())
    {
        error_at("value", node,
                 "inputs must be a mapping of inputs to what is on top of them ({ " + example_variable() + ": { dither: " +
                     kDitherExample + " } }), not " + shown_value(node));
        return;
    }
    std::set<std::string> seen;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& name = entry.key;
        if (!seen.insert(name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        std::vector<std::string> absent;
        const auto v = variable(entry, absent);
        const YamlNode& child = *entry.value;
        const auto parts = parts_of(child, "inputs: " + name, kInputKeys,
                                    std::string("a mapping with the input's dither ({ dither: ") + kDitherExample + " })");
        if (!parts)
        {
            continue;
        }
        bool quiet = false;
        if (parts->count("undersampled") > 0)
        {
            const YamlNode& said = *parts->at("undersampled");
            if (!has_contract_error_at(said))
            {
                std::string word;
                quiet = plain_string(said, word) && word == "ok";
                if (!quiet)
                {
                    error_at("value", said,
                             "undersampled must be ok (run the input's dither as it is, also where it changes faster "
                             "than its ECU steps), not " +
                                 shown_value(said) + ": write undersampled: ok, or remove it");
                }
            }
        }
        if (parts->count("dither") == 0)
        {
            error("missing-key", entry.key_location.line,
                  "inputs: " + name + " has no dither: say what is on top of the input (dither: " + kDitherExample +
                      "), or remove the entry");
            continue;
        }
        if (!v && absent.empty())
        {
            continue;
        }
        const char* prevAsItIs = input_flow_.as_it_is;
        input_flow_.as_it_is = kAsItIsInput;
        ScopeGuard restoreAsItIs([this, prevAsItIs]() { input_flow_.as_it_is = prevAsItIs; });
        auto overlay = read_overlay(*parts->at("dither"), v, name, quiet, false, entry.key_location.line, nullptr);
        if (!v)
        {
            add(config::Severity::Note, "scenario-input-skipped", entry.key_location.line,
                "the dither of " + name + " is not used: " + skip_reason(absent) +
                    "; the steps that write " + name + " are skipped too");
            continue;
        }
        if (overlay)
        {
            scenario_.inputs.push_back(std::move(*overlay));
        }
    }
}

void Reader::read_dither(const YamlNode& node, ScenarioStep& step, StepReadState& state, bool quiet)
{
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 "dither must be a mapping of inputs to a shape or none ({ " + example_variable() + ": " + kDitherExample +
                     " }, or { " + example_variable() + ": none } to take a dither off), not " + shown_value(node));
        return;
    }
    std::set<std::string> seen;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        if (!seen.insert(entry.key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const std::size_t absentBefore = state.absent.size();
        const auto v = variable(entry, state);
        if (!v)
        {
            if (state.absent.size() > absentBefore)
            {
                (void)read_overlay(*entry.value, std::nullopt, entry.key, quiet, true, step.line, nullptr);
            }
            continue;
        }
        if (auto overlay =
                read_overlay(*entry.value, *v, scenario_.variables[*v].text, quiet, true, step.line, &state.dithers))
        {
            overlay->name = step.name;
            overlay->call_stack = step.call_stack;
            step.overlays.push_back(std::move(*overlay));
        }
    }
}

std::optional<ScenarioOverlay> Reader::read_overlay(const YamlNode& node, std::optional<std::size_t> v,
                                                    const std::string& name, bool quiet, bool in_step,
                                                    std::size_t shown, std::vector<DitherRecord>* step_dithers)
{
    const std::size_t line = node.location.line;
    const std::string what = "the dither of " + name;
    bool good = true;
    if (v)
    {
        good = writable(*v, line, std::nullopt, "a dither");
        if (!good)
        {
            return std::nullopt;
        }
        const ScenarioVariable& var = scenario_.variables[*v];
        if (var.type == control::ValueType::Bool || var.type == control::ValueType::Enum)
        {
            error_at("scenario-value", node,
                     name + " is " + (var.type == control::ValueType::Bool ? "a bool" : "an enum") +
                         ": a dither needs a number (an integer or a real input); remove it");
            return std::nullopt;
        }
    }
    if (!node.is_mapping())
    {
        if (has_contract_error_at(node))
        {
            return std::nullopt;
        }
        std::string word;
        const bool none = param_at(node) == nullptr && plain_string(node, word) && word == "none";
        if (none && in_step)
        {
            if (!v)
            {
                return std::nullopt;
            }
            if (step_dithers != nullptr)
            {
                step_dithers->push_back(DitherRecord{*v, current_file(), shown, 0.0, false, std::nullopt, true, true,
                                                     input_flow_.as_it_is, {}, scopes_.active_templates});
            }
            ScenarioOverlay out;
            out.variable = *v;
            out.file = current_file();
            out.line = shown;
            out.text = name + " none";
            return std::optional<ScenarioOverlay>(std::move(out));
        }
        if (const config::ParamValue* param = param_at(node))
        {
            error_at("value", node,
                     what + " is the parameter " + param->name +
                         ": a parameter cannot stand for none or for a shape; write " + (in_step ? "none or " : "") +
                         "the shape here (its numbers can be parameters)");
            return std::nullopt;
        }
        error_at("value", node,
                 none ? what + " in inputs is none: an input without a dither needs no entry; remove it"
                      : what + " must be " + (in_step ? "none (which takes the dither off) or " : "") + "a shape (" +
                            kDitherExample + "), not " + shown_value(node) +
                            (in_step ? ": write none, or a shape" : ": write a shape"));
        return std::nullopt;
    }
    Parts parts;
    std::vector<std::string> shapes;
    std::set<std::string> seen;
    for (const YamlMapEntry& partEntry : node.mapping_entries)
    {
        const std::string& key = partEntry.key;
        if (!seen.insert(key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const YamlNode& part = *partEntry.value;
        if (std::find(kDitherShapes.begin(), kDitherShapes.end(), key) != kDitherShapes.end())
        {
            parts.emplace(key, &part);
            shapes.push_back(key);
            continue;
        }
        good = false;
        if (key == "for_ms")
        {
            error_at("value", part,
                     what + " has for_ms: a dither has no end, it stays until a dither step changes it; remove for_ms "
                            "(dither: { " +
                         name + ": none } takes it off)");
        }
        else if (key == "around")
        {
            error_at("value", part,
                     what + " has around: a dither swings around the value the scenario puts on the input (set, ramp, "
                            "wave); remove around");
        }
        else if (std::find(kWaveShapes.begin(), kWaveShapes.end(), key) != kWaveShapes.end())
        {
            error_at("value", part,
                     key + " cannot be a dither (it has a length): use sine, triangle, sawtooth, square with amplitude "
                           "or noise, or write it as a wave step");
        }
        else
        {
            unknown_key(partEntry, "dither of " + name + ": ", kDitherShapes);
        }
    }
    if (shapes.size() != 1)
    {
        if (good || shapes.size() > 1)
        {
            error_at("value", node,
                     shapes.empty() ? what + " names no shape: give it one of " + config::detail::join(kDitherShapes)
                                    : what + " has " + config::detail::join(shapes) +
                                          ": an input has one dither; keep one of them");
        }
        return std::nullopt;
    }
    const std::string& shape = shapes.front();
    const YamlNode& body = *parts.at(shape);
    if (shape == "square" && body.is_mapping())
    {
        for (const YamlMapEntry& partEntry : body.mapping_entries)
        {
            const std::string& key = partEntry.key;
            if (key == "low" || key == "high")
            {
                error_at("value", *partEntry.value,
                         what + " is a square with " + key +
                             ": a dither swings around the value of the input, it has no values of its own; give the "
                             "square amplitude instead (square: { amplitude: 1, period_ms: 100 })");
                return std::nullopt;
            }
        }
    }
    ScenarioMotion read;
    std::string text = name + " " + shape;
    std::optional<std::int64_t> length;
    bool wantsFor = true;
    std::string noAround;
    std::optional<double> swing;
    MakeShape make;
    if (!read_shape(shape, body, Parts{}, v, name, "the " + shape + " dither of " + name, line, std::nullopt, quiet,
                    good, read, text, length, wantsFor, noAround, swing, make) ||
        !good || !make || !v)
    {
        return std::nullopt;
    }
    ScenarioOverlay out;
    out.variable = *v;
    out.file = current_file();
    out.line = shown;
    out.shape = make(SimDuration{});
    out.text = std::move(text);
    out.described = std::move(read.described);
    out.described.type = shape;
    DitherRecord noted{*v, current_file(), shown, swing.value_or(0.0), !swing.has_value(), swing, quiet, false,
                       input_flow_.as_it_is, shape, scopes_.active_templates};
    if (!swing)
    {
        for (const auto& [key, value] : out.described.values)
        {
            if (key == "amplitude")
            {
                const double* real = std::get_if<double>(&value);
                const std::int64_t* whole = std::get_if<std::int64_t>(&value);
                noted.reach = 3.0 * (real != nullptr ? *real : whole != nullptr ? static_cast<double>(*whole) : 0.0);
            }
        }
    }
    if (in_step && step_dithers != nullptr)
    {
        step_dithers->push_back(noted);
    }
    else
    {
        input_flow_.dithers.push_back(noted);
    }
    return out;
}

} // namespace vehicle_sil::scenario::reader
