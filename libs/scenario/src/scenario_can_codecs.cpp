// SPDX-License-Identifier: MIT
//
// Scenario CAN/J1939 helpers: `Scenario::uses_can_*`, CAN network validation, top-level
// `codecs:` loading/registration, and `expect_can:` AST traversal.
#include "scenario_reader.hpp"

#include "vehicle_sil/scenario/codec_loader.hpp"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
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

std::string format_conflicts(const std::vector<can_codec::ConflictInfo>& conflicts)
{
    std::string out;
    for (std::size_t i = 0; i < conflicts.size(); ++i)
    {
        if (i > 0)
        {
            out += "; ";
        }
        const auto& c = conflicts[i];
        out += "'" + c.incoming_definition + "' (" + c.incoming_file + ") conflicts with '" + c.existing_definition +
               "' (" + c.existing_file + "): " + c.reason;
    }
    return out;
}

bool starts_with_file_prefix(std::string_view message, std::string_view file) noexcept
{
    return !file.empty() && message.size() > file.size() && message.compare(0, file.size(), file) == 0 &&
           message[file.size()] == ':';
}

} // namespace

void register_preloaded_network_codecs(const std::vector<PreloadedNetworkCodec>& codecs,
                                       can_codec::CodecRegistry& registry,
                                       const std::function<void(config::Severity, std::string, std::string,
                                                                std::size_t, std::string, std::string,
                                                                std::string)>& emit)
{
    for (const PreloadedNetworkCodec& nc : codecs)
    {
        if (!nc.read_error.empty())
        {
            emit(config::Severity::Error, "scenario-codec-file", nc.config_file, nc.line,
                 "network '" + nc.network + "': codec '" + nc.file + "' " + nc.read_error, "", nc.network);
            continue;
        }
        can_codec::ParseDocumentResult parsed = load_codec_document(nc.file, nc.text, nc.dbc_mode);
        if (!parsed.ok())
        {
            const std::string detail = starts_with_file_prefix(parsed.error, nc.file)
                                           ? parsed.error
                                           : ("codec '" + nc.file + "': " + parsed.error);
            emit(config::Severity::Error, "scenario-codec", nc.config_file, nc.line,
                 "network '" + nc.network + "': " + detail, "", nc.network);
            continue;
        }
        can_codec::RegisterResult reg =
            registry.register_document(nc.network, "", nc.file, std::move(*parsed.document));
        if (!reg.ok)
        {
            if (reg.is_conflict())
            {
                emit(config::Severity::Error, "scenario-codec-conflict", nc.config_file, nc.line,
                     "network '" + nc.network + "': codec conflict: " + format_conflicts(reg.conflicts), "",
                     nc.network);
            }
            else
            {
                emit(config::Severity::Error, "scenario-codec", nc.config_file, nc.line,
                     "network '" + nc.network + "': codec '" + nc.file + "': " + reg.error, "", nc.network);
            }
        }
    }
}

bool Reader::check_can_network_name(const std::string& net, std::size_t line, const std::string& prefix)
{
    if (!check_catalog_)
    {
        return false;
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

void Reader::load_codecs(ryml::id_type codecs_node)
{
    if ((!check_catalog_ || context_.network_codecs.empty()) && codecs_node == ryml::NONE)
    {
        if (check_catalog_)
        {
            out_.network_codecs_checked = true;
        }
        return;
    }
    if (check_catalog_)
    {
        codec_registry_ = std::make_shared<can_codec::CodecRegistry>();

        // 1. Register codecs declared on CAN networks in simulation.yaml (`networks[].codecs`).
        register_preloaded_network_codecs(
            context_.network_codecs, *codec_registry_,
            [this](config::Severity sev, std::string code, std::string file, std::size_t line, std::string msg,
                   std::string participant, std::string network) {
                add_at(sev, std::move(code), std::move(file), line, std::move(msg), std::move(participant),
                       std::move(network));
            });
        out_.network_codecs_checked = true;
    }

    if (codecs_node == ryml::NONE)
    {
        return;
    }
    if (!tree().is_seq(codecs_node))
    {
        error("value", doc().line(codecs_node),
              "codecs must be a list of { network: <can-network>, file: <path>, dbc_mode?: auto|raw|j1939 }, not " +
                  shown_value(codecs_node));
        return;
    }

    std::size_t index = 0;
    for (auto item = tree().first_child(codecs_node); item != ryml::NONE; item = tree().next_sibling(item), ++index)
    {
        const std::string at = "codecs[" + std::to_string(index) + "]";
        const std::size_t itemLine = doc().line(item);
        if (!tree().is_map(item))
        {
            error("value", itemLine,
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

        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(item); child != ryml::NONE; child = tree().next_sibling(child))
        {
            const std::string key = config::detail::to_string(tree().key(child));
            if (!first_occurrence(seen, key, child, at + ": "))
            {
                ok = false;
                continue;
            }
            if (key == "network")
            {
                hasNet = true;
                netLine = doc().line(child);
                const std::string val =
                    is_scalar(child) && !is_null(child) ? config::detail::to_string(tree().val(child)) : std::string{};
                if (val.empty() || (!tree().is_val_quoted(child) && is_yaml12_non_string_literal(val)))
                {
                    error("value", netLine,
                          at + ": network must be a non-empty CAN network name, not " + shown_value(child));
                    ok = false;
                }
                else
                {
                    network = val;
                }
            }
            else if (key == "file")
            {
                hasFile = true;
                fileLine = doc().line(child);
                const std::string val =
                    is_scalar(child) && !is_null(child) ? config::detail::to_string(tree().val(child)) : std::string{};
                if (val.empty() || (!tree().is_val_quoted(child) && is_yaml12_non_string_literal(val)))
                {
                    error("value", fileLine, at + ": file must be a relative codec file path, not " + shown_value(child));
                    ok = false;
                }
                else
                {
                    rawFile = val;
                }
            }
            else if (key == "dbc_mode")
            {
                const std::string modeStr =
                    is_scalar(child) && !is_null(child) ? config::detail::to_string(tree().val(child)) : std::string{};
                if (const auto parsedMode = parse_dbc_mode(modeStr))
                {
                    dbcMode = *parsedMode;
                }
                else
                {
                    error("value", doc().line(child),
                          at + ": dbc_mode must be auto, raw, or j1939, not " + shown_value(child));
                    ok = false;
                }
            }
            else
            {
                unknown_key(child, key, at + ": ", kCodecEntryKeys);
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
        const auto& readerFn = context_.read_codec ? context_.read_codec : context_.read_file;
        if (!readerFn)
        {
            error("scenario-codec-file", fileLine,
                  at + ": codec file '" + rawFile + "' cannot be read because no file reader is configured", "",
                  network);
            continue;
        }
        std::string problem;
        const std::optional<std::string> content = readerFn(normalizedRel, problem);
        if (!content)
        {
            error("scenario-codec-file", fileLine,
                  at + ": codec file '" + rawFile + "' " + (problem.empty() ? std::string("could not be read") : problem),
                  "", network);
            continue;
        }
        const std::string shown = shown_path_for(normalizedRel);
        can_codec::ParseDocumentResult parsed = load_codec_document(shown, *content, dbcMode);
        if (!parsed.ok())
        {
            error("scenario-codec", fileLine, at + ": " + parsed.error, "", network);
            continue;
        }
        can_codec::RegisterResult reg =
            codec_registry_->register_document(network, "", shown, std::move(*parsed.document));
        if (!reg.ok)
        {
            if (reg.is_conflict())
            {
                error("scenario-codec-conflict", itemLine,
                      at + " (network '" + network + "'): codec conflict: " + format_conflicts(reg.conflicts), "",
                      network);
            }
            else
            {
                error("scenario-codec", fileLine, at + ": " + reg.error, "", network);
            }
        }
    }
}

void Reader::walk_expect_can_ast(ryml::id_type node, const StepAstVisitor& visitor)
{
    if (!visitor.on_key_node && !visitor.on_value_node)
    {
        return;
    }
    if (visitor.on_key_node)
    {
        visitor.on_key_node(node);
    }
    for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
    {
        const std::string key = tree().has_key(child) ? config::detail::to_string(tree().key(child)) : std::string{};
        if (visitor.on_key_node)
        {
            visitor.on_key_node(child);
        }
        if ((key == "j1939" || key == "raw") && tree().is_map(child))
        {
            for (auto sub = tree().first_child(child); sub != ryml::NONE; sub = tree().next_sibling(sub))
            {
                if (visitor.on_key_node) visitor.on_key_node(sub);
                if (visitor.on_value_node) visitor.on_value_node(sub, /*allow_interpolation=*/false);
            }
        }
        else if (key == "expect" && tree().is_map(child))
        {
            for (auto sig = tree().first_child(child); sig != ryml::NONE; sig = tree().next_sibling(sig))
            {
                if (visitor.on_key_node) visitor.on_key_node(sig);
                if (tree().is_map(sig))
                {
                    for (auto op = tree().first_child(sig); op != ryml::NONE; op = tree().next_sibling(op))
                    {
                        if (visitor.on_key_node) visitor.on_key_node(op);
                        if (visitor.on_value_node) visitor.on_value_node(op, /*allow_interpolation=*/false);
                    }
                }
                else if (visitor.on_value_node)
                {
                    visitor.on_value_node(sig, /*allow_interpolation=*/false);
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
