// SPDX-License-Identifier: MIT
//
// Scenario CAN/J1939 helpers: `Scenario::uses_can_*`, CAN network validation, top-level
// `codecs:` loading/registration, and `expect_can:` AST traversal.
#include "scenario_reader.hpp"

#include "vehicle_sil/config/codec_loader.hpp"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

const char* can_match_mode_name(CanMatchMode mode)
{
    switch (mode)
    {
    case CanMatchMode::First: return "first";
    case CanMatchMode::Any: return "any";
    }
    return "first";
}

bool Scenario::uses_can_assertions() const noexcept
{
    return std::any_of(steps.begin(), steps.end(), [](const ScenarioStep& s) {
        return s.skipped.empty() && s.kind == StepKind::ExpectCan && s.can_expect.has_value();
    });
}

bool Scenario::uses_can_raw(std::string_view network) const noexcept
{
    return std::any_of(steps.begin(), steps.end(), [network](const ScenarioStep& s) {
        return s.skipped.empty() && s.kind == StepKind::ExpectCan && s.can_expect.has_value() &&
               s.can_expect->network == network && s.can_expect->kind == can_codec::MatchKind::Raw;
    });
}

bool Scenario::uses_can_j1939(std::string_view network) const noexcept
{
    return std::any_of(steps.begin(), steps.end(), [network](const ScenarioStep& s) {
        return s.skipped.empty() && s.kind == StepKind::ExpectCan && s.can_expect.has_value() &&
               s.can_expect->network == network && s.can_expect->kind == can_codec::MatchKind::J1939;
    });
}

namespace reader {
namespace {

const std::vector<std::string> kCodecEntryKeys = {"network", "file", "dbc_mode"};

} // namespace

bool Reader::check_can_network_name(const std::string& net, std::size_t line, const std::string& prefix)
{
    if (is_inspect())
    {
        return false;
    }
    if (is_standalone())
    {
        return !net.empty();
    }
    if (std::find(context_.can_networks.begin(), context_.can_networks.end(), net) != context_.can_networks.end())
    {
        return true;
    }
    for (const auto& [name, kind] : context_.non_can_networks)
    {
        if (name == net)
        {
            error("scenario-can-network", line,
                  prefix + "network '" + net + "' is a " + vehicle_sil::to_string(kind) +
                      " network, not a CAN network (kind: can)" +
                      (context_.can_networks.empty()
                           ? ""
                           : "; configured CAN networks: " + config::detail::join(context_.can_networks)),
                  "", net);
            return false;
        }
    }
    const std::string guess = config::detail::closest(net, context_.can_networks);
    error("scenario-can-network", line,
          prefix + "unknown CAN network '" + net + "'" +
              (guess.empty()
                   ? (context_.can_networks.empty()
                          ? std::string(": the configuration declares no CAN networks (kind: can)")
                          : ": configured CAN networks are " + config::detail::join(context_.can_networks))
                   : ": did you mean '" + guess + "'?"),
          "", net);
    return false;
}

void Reader::load_codecs(const YamlNode* codecs_node)
{
    if ((!is_bound() || context_.network_codecs.empty()) && codecs_node == nullptr)
    {
        if (is_bound())
        {
            out_.network_codecs_checked = true;
        }
        return;
    }
    if (is_bound())
    {
        codec_registry_ = std::make_shared<can_codec::CodecRegistry>();

        config::register_preloaded_network_codecs(context_.network_codecs, *codec_registry_, findings_);
        out_.network_codecs_checked = true;
    }
    else if (is_standalone() && codecs_node != nullptr)
    {
        codec_registry_ = std::make_shared<can_codec::CodecRegistry>();
    }

    if (codecs_node == nullptr)
    {
        return;
    }
    if (!codecs_node->is_sequence())
    {
        error_at("value", *codecs_node,
                 "codecs must be a list of { network: <can-network>, file: <path>, dbc_mode?: auto|raw|j1939 }, not " +
                     shown_value(*codecs_node));
        return;
    }

    for (std::size_t index = 0; index < codecs_node->sequence_items.size(); ++index)
    {
        const YamlNode& item = *codecs_node->sequence_items[index];
        const std::string at = "codecs[" + std::to_string(index) + "]";
        const std::size_t itemLine = item.location.line;
        if (!item.is_mapping())
        {
            error_at("value", item,
                     at + " must be a mapping with network and file ({ network: CAN1, file: codecs/bus.yaml }), not " +
                         shown_value(item));
            continue;
        }
        std::string network;
        std::string rawFile;
        can_codec::DbcMode dbcMode = can_codec::DbcMode::Auto;
        std::size_t netLine = itemLine;
        std::size_t fileLine = itemLine;
        bool hasNet = false;
        bool hasFile = false;
        bool ok = true;

        std::set<std::string> seen;
        for (const YamlMapEntry& entry : item.mapping_entries)
        {
            const std::string& key = entry.key;
            if (!seen.insert(key).second)
            {
                ok = false;
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& child = *entry.value;
            if (key == "network")
            {
                hasNet = true;
                netLine = child.location.line;
                if (has_contract_error_at(child))
                {
                    ok = false;
                }
                else if (!child.is_string() || child.string_value.empty())
                {
                    error_at("value", child,
                             at + ": network must be a non-empty CAN network name, not " + shown_value(child));
                    ok = false;
                }
                else
                {
                    network = child.string_value;
                }
            }
            else if (key == "file")
            {
                hasFile = true;
                fileLine = child.location.line;
                if (has_contract_error_at(child))
                {
                    ok = false;
                }
                else if (!child.is_string() || child.string_value.empty())
                {
                    error_at("value", child,
                             at + ": file must be a relative codec file path, not " + shown_value(child));
                    ok = false;
                }
                else
                {
                    rawFile = child.string_value;
                }
            }
            else if (key == "dbc_mode")
            {
                if (has_contract_error_at(child))
                {
                    ok = false;
                }
                else if (child.is_string())
                {
                    if (const auto parsedMode = config::parse_dbc_mode(child.string_value))
                    {
                        dbcMode = *parsedMode;
                    }
                    else
                    {
                        error_at("value", child,
                                 at + ": dbc_mode must be auto, raw, or j1939, not " + shown_value(child));
                        ok = false;
                    }
                }
                else
                {
                    error_at("value", child,
                             at + ": dbc_mode must be auto, raw, or j1939, not " + shown_value(child));
                    ok = false;
                }
            }
            else
            {
                unknown_key(entry, at + ": ", kCodecEntryKeys);
                ok = false;
            }
        }
        if (!hasNet)
        {
            error("missing-key", itemLine, at + " has no network: add network: <CAN network name>");
            ok = false;
        }
        if (!hasFile)
        {
            error("missing-key", itemLine, at + " has no file: add file: <codec file path>");
            ok = false;
        }
        if (!ok || !check_can_network_name(network, netLine, at + ": "))
        {
            continue;
        }
        std::string normalizedRel;
        if (const auto pathErr = resolve_scoped_path(scope().dir_rel, rawFile, normalizedRel, false))
        {
            error("scenario-codec-file", fileLine, at + ": codec file '" + rawFile + "' " + *pathErr, "", network);
            continue;
        }
        std::optional<std::string> content;
        std::string problem;
        if (const auto cached = cache_.codecs.find(normalizedRel); cached != cache_.codecs.end())
        {
            content = cached->second.bytes;
            problem = cached->second.problem;
        }
        else
        {
            const auto& readerFn = context_.read_codec ? context_.read_codec : context_.read_file;
            if (!readerFn)
            {
                error("scenario-codec-file", fileLine,
                      at + ": codec file '" + rawFile + "' cannot be read because no file reader is configured", "",
                      network);
                continue;
            }
            content = readerFn(normalizedRel, problem);
            cache_.codecs.emplace(normalizedRel, CachedCodecBytes{content, problem});
        }
        if (!content)
        {
            error("scenario-codec-file", fileLine,
                  at + ": codec file '" + rawFile + "' " + (problem.empty() ? std::string("could not be read") : problem),
                  "", network);
            continue;
        }
        const std::string shown = shown_path_for(normalizedRel);
        can_codec::ParseDocumentResult parsed = config::load_codec_document(shown, *content, dbcMode);
        if (!parsed.ok())
        {
            const std::string ref_prefix = at + " (network '" + network + "'): ";
            if (!parsed.diagnostics.empty())
            {
                for (const auto& diag : parsed.diagnostics)
                {
                    add_at(config::Severity::Error, "scenario-codec", shown, diag.line,
                           ref_prefix + diag.message, "", network);
                }
            }
            else
            {
                add_at(config::Severity::Error, "scenario-codec", shown, 0,
                       ref_prefix + parsed.error, "", network);
            }
            continue;
        }
        can_codec::RegisterResult reg =
            codec_registry_->register_document(network, "", shown, std::move(*parsed.document));
        if (!reg.ok)
        {
            if (reg.is_conflict())
            {
                error("scenario-codec-conflict", itemLine,
                      at + " (network '" + network + "'): codec conflict: " +
                          config::format_codec_conflicts(reg.conflicts),
                      "", network);
            }
            else
            {
                add_at(config::Severity::Error, "scenario-codec", shown, 0,
                       at + " (network '" + network + "'): " + reg.error, "", network);
            }
        }
    }
}

void Reader::walk_expect_can_ast(const YamlNode& node, const StepAstVisitor& visitor)
{
    if (!visitor.on_key_entry && !visitor.on_value_node)
    {
        return;
    }
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        const YamlNode& child = *entry.value;
        if (visitor.on_key_entry)
        {
            visitor.on_key_entry(entry);
        }
        if ((key == "j1939" || key == "raw") && child.is_mapping())
        {
            for (const YamlMapEntry& sub : child.mapping_entries)
            {
                if (visitor.on_key_entry) visitor.on_key_entry(sub);
                if (visitor.on_value_node) visitor.on_value_node(*sub.value, /*allow_interpolation=*/false);
            }
        }
        else if (key == "expect" && child.is_mapping())
        {
            for (const YamlMapEntry& sig : child.mapping_entries)
            {
                if (visitor.on_key_entry) visitor.on_key_entry(sig);
                if (sig.value->is_mapping())
                {
                    for (const YamlMapEntry& op : sig.value->mapping_entries)
                    {
                        if (visitor.on_key_entry) visitor.on_key_entry(op);
                        if (visitor.on_value_node) visitor.on_value_node(*op.value, /*allow_interpolation=*/false);
                    }
                }
                else if (visitor.on_value_node)
                {
                    visitor.on_value_node(*sig.value, /*allow_interpolation=*/false);
                }
            }
        }
        else if (visitor.on_value_node)
        {
            visitor.on_value_node(child, /*allow_interpolation=*/false);
        }
    }
}

} // namespace reader
} // namespace vehicle_sil::scenario
