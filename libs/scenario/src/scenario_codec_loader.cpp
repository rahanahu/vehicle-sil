// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader dispatching JSON, DBC, and Codec YAML.
#include "vehicle_sil/scenario/codec_loader.hpp"

#include <cctype>
#include <string>
#include <string_view>

namespace vehicle_sil::scenario {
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

} // namespace vehicle_sil::scenario
