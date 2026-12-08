// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader dispatching JSON, DBC, and Codec YAML, plus
// `simulation.yaml` `networks[].codecs` preloading and validation.
#include "vehicle_sil/config/codec_loader.hpp"

#include <cctype>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config {
namespace {

std::string lowercase_extension(std::string_view filename)
{
    const auto slash = filename.find_last_of("/\\");
    const std::string_view base = slash == std::string_view::npos ? filename : filename.substr(slash + 1);
    const auto dot = base.rfind('.');
    if (dot == std::string_view::npos)
    {
        return {};
    }
    std::string ext(base.substr(dot));
    for (char& c : ext)
    {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return ext;
}

bool starts_with_file_prefix(std::string_view message, std::string_view file) noexcept
{
    return !file.empty() && message.size() > file.size() && message.compare(0, file.size(), file) == 0 &&
           (message[file.size()] == ':' || message[file.size()] == '.');
}

Finding make_codec_finding(std::string code, const PreloadedNetworkCodec& nc, std::string message,
                           std::optional<std::string> source_file = std::nullopt,
                           std::optional<std::size_t> source_line = std::nullopt)
{
    Finding f;
    f.severity = Severity::Error;
    f.code = std::move(code);
    f.message = std::move(message);
    f.line = source_line.value_or(nc.line);
    f.network = nc.network;
    f.file = source_file.value_or(nc.config_file);
    return f;
}

} // namespace

std::optional<can_codec::DbcMode> parse_dbc_mode(std::string_view text) noexcept
{
    if (text == "auto")
    {
        return can_codec::DbcMode::Auto;
    }
    if (text == "raw")
    {
        return can_codec::DbcMode::Raw;
    }
    if (text == "j1939")
    {
        return can_codec::DbcMode::J1939;
    }
    return std::nullopt;
}

can_codec::ParseDocumentResult load_codec_document(std::string_view filename, std::string_view text,
                                                   can_codec::DbcMode dbc_mode)
{
    const std::string ext = lowercase_extension(filename);
    can_codec::ParseDocumentResult res;
    if (ext == ".json")
    {
        res = can_codec::parse_definition_json(text, filename);
    }
    else if (ext == ".dbc")
    {
        res = can_codec::parse_dbc_to_document(text, filename, dbc_mode);
    }
    else if (ext == ".yaml" || ext == ".yml")
    {
        res = parse_codec_yaml_to_document(text, filename);
    }
    else
    {
        return can_codec::ParseDocumentResult{
            std::nullopt,
            std::string(filename) + ": unsupported codec file extension '" + ext +
                "' (expected .json, .yaml, .yml, or .dbc)"};
    }
    if (!res.ok())
    {
        return res;
    }
    std::string validation_error;
    if (!can_codec::validate_document(*res.document, validation_error))
    {
        return can_codec::ParseDocumentResult{std::nullopt, std::move(validation_error)};
    }
    return res;
}

std::string format_codec_conflicts(std::span<const can_codec::ConflictInfo> conflicts)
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

std::vector<PreloadedNetworkCodec> preload_network_codecs(const SimulationConfig& config, std::string_view config_file,
                                                          const CodecFileReader& read_config_file)
{
    std::vector<PreloadedNetworkCodec> out;
    for (const NetworkConfig& net : config.networks)
    {
        if (!net.valid || net.kind != NetworkKind::Can)
        {
            continue;
        }
        for (const NetworkCodecConfig& codec : net.codecs)
        {
            PreloadedNetworkCodec entry;
            entry.network = net.name;
            entry.file = codec.file;
            entry.config_file = std::string(config_file);
            entry.dbc_mode = codec.dbc_mode;
            entry.line = codec.line;
            if (!read_config_file)
            {
                entry.read_error = "cannot be read (no file reader available)";
            }
            else
            {
                std::string problem;
                if (auto text = read_config_file(codec.file, problem))
                {
                    entry.text = std::move(*text);
                }
                else
                {
                    entry.read_error = problem.empty() ? std::string("could not be read") : problem;
                }
            }
            out.push_back(std::move(entry));
        }
    }
    return out;
}

void register_preloaded_network_codecs(std::span<const PreloadedNetworkCodec> codecs,
                                       can_codec::CodecRegistry& registry,
                                       std::vector<Finding>& findings)
{
    for (const PreloadedNetworkCodec& nc : codecs)
    {
        if (!nc.read_error.empty())
        {
            findings.push_back(make_codec_finding(
                "scenario-codec-file", nc,
                "network '" + nc.network + "': codec '" + nc.file + "' " + nc.read_error));
            continue;
        }
        can_codec::ParseDocumentResult parsed = load_codec_document(nc.file, nc.text, nc.dbc_mode);
        if (!parsed.ok())
        {
            if (!parsed.diagnostics.empty())
            {
                for (const auto& diag : parsed.diagnostics)
                {
                    const std::string detail = starts_with_file_prefix(diag.message, nc.file)
                                                   ? diag.message
                                                   : ("codec '" + nc.file + "': " + diag.message);
                    findings.push_back(make_codec_finding(
                        "scenario-codec", nc, "network '" + nc.network + "': " + detail, nc.file, diag.line));
                }
            }
            else
            {
                const std::string detail = starts_with_file_prefix(parsed.error, nc.file)
                                               ? parsed.error
                                               : ("codec '" + nc.file + "': " + parsed.error);
                findings.push_back(make_codec_finding(
                    "scenario-codec", nc, "network '" + nc.network + "': " + detail, nc.file, std::size_t{0}));
            }
            continue;
        }
        can_codec::RegisterResult reg =
            registry.register_document(nc.network, "", nc.file, std::move(*parsed.document));
        if (!reg.ok)
        {
            if (reg.is_conflict())
            {
                findings.push_back(make_codec_finding(
                    "scenario-codec-conflict", nc,
                    "network '" + nc.network + "': codec conflict: " + format_codec_conflicts(reg.conflicts)));
            }
            else
            {
                findings.push_back(make_codec_finding(
                    "scenario-codec", nc, "network '" + nc.network + "': codec '" + nc.file + "': " + reg.error,
                    nc.file, std::size_t{0}));
            }
        }
    }
}

std::vector<Finding> check_network_codecs(const SimulationConfig& config, std::string_view config_file,
                                          const CodecFileReader& read_config_file)
{
    const std::vector<PreloadedNetworkCodec> preloaded =
        preload_network_codecs(config, config_file, read_config_file);
    if (preloaded.empty())
    {
        return {};
    }
    can_codec::CodecRegistry registry;
    std::vector<Finding> findings;
    register_preloaded_network_codecs(preloaded, registry, findings);
    return findings;
}

} // namespace vehicle_sil::config
