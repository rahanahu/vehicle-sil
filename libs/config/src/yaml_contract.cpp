// SPDX-License-Identifier: MIT
//
// Document-level YAML 1.2 Core contract parsing, directive/document boundary validation, and
// rapidyaml tree walking.
#include "yaml_contract_internal.hpp"

#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include <rapidyaml.hpp>

#include <cstddef>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

namespace {

constexpr std::string_view kUtf8Bom = "\xEF\xBB\xBF";

struct RymlParseError : public std::runtime_error
{
    ryml::Location location{};

    RymlParseError(std::string msg, ryml::Location loc) : std::runtime_error(std::move(msg)), location(loc) {}
};

bool is_blank_or_comment_line(std::string_view line) noexcept
{
    std::size_t i = 0;
    while (i < line.size() && line[i] == ' ')
    {
        ++i;
    }
    return i == line.size() || line[i] == '#';
}

bool is_marker_line(std::string_view line, std::string_view marker) noexcept
{
    return line.size() >= marker.size() && line.substr(0, marker.size()) == marker &&
           (line.size() == marker.size() || line[marker.size()] == ' ');
}

void scan_yaml_prolog(const YamlSourceIndex& idx, bool& has_yaml_directive, std::vector<YamlContractError>& errors)
{
    bool saw_any_directive = false;
    YamlLocation last_directive_loc{};

    const std::size_t total_lines = idx.line_count();
    for (std::size_t line_no = 1; line_no <= total_lines; ++line_no)
    {
        const std::string_view line = idx.line_content(line_no);
        if (is_blank_or_comment_line(line))
        {
            continue;
        }
        if (!line.empty() && line[0] == '%')
        {
            saw_any_directive = true;
            last_directive_loc = YamlLocation{line_no, 1};

            std::string_view body = line;
            for (std::size_t i = 1; i < body.size(); ++i)
            {
                if (body[i] == '#' && body[i - 1] == ' ')
                {
                    body = body.substr(0, i);
                    break;
                }
            }
            while (!body.empty() && body.back() == ' ')
            {
                body.remove_suffix(1);
            }

            const std::string_view after_pct = body.substr(1);
            const std::size_t sp = after_pct.find(' ');
            const std::string_view name = sp == std::string_view::npos ? after_pct : after_pct.substr(0, sp);

            if (name == "YAML")
            {
                if (has_yaml_directive)
                {
                    errors.push_back(YamlContractError{"yaml-version",
                                                       "duplicate %YAML directive is not allowed",
                                                       {},
                                                       std::string(body),
                                                       YamlLocation{line_no, 1}});
                    continue;
                }
                std::string_view arg = sp == std::string_view::npos ? std::string_view{} : after_pct.substr(sp);
                while (!arg.empty() && arg.front() == ' ')
                {
                    arg.remove_prefix(1);
                }
                if (arg != "1.2")
                {
                    errors.push_back(YamlContractError{
                        "yaml-version",
                        "unsupported YAML directive '" + std::string(body) + "'; only %YAML 1.2 is supported",
                        {},
                        std::string(body),
                        YamlLocation{line_no, 1}});
                }
                has_yaml_directive = true;
            }
            else if (name == "TAG")
            {
                errors.push_back(YamlContractError{"yaml-syntax",
                                                   "%TAG directives are not allowed",
                                                   {},
                                                   std::string(body),
                                                   YamlLocation{line_no, 1}});
            }
            else
            {
                errors.push_back(YamlContractError{"yaml-syntax",
                                                   "unknown YAML directive '" + std::string(body) + "' is not allowed",
                                                   {},
                                                   std::string(body),
                                                   YamlLocation{line_no, 1}});
            }
            continue;
        }

        if (is_marker_line(line, "---"))
        {
            return;
        }
        if (saw_any_directive)
        {
            errors.push_back(YamlContractError{"yaml-version",
                                               "missing '---' document start marker after YAML directive",
                                               {},
                                               std::string(line),
                                               YamlLocation{line_no, 1}});
            return;
        }
        if (is_marker_line(line, "..."))
        {
            errors.push_back(YamlContractError{"yaml-syntax",
                                               "unexpected document end marker '...' before document content",
                                               {},
                                               std::string(line),
                                               YamlLocation{line_no, 1}});
        }
        return;
    }

    if (saw_any_directive)
    {
        errors.push_back(YamlContractError{"yaml-version",
                                           "missing '---' document start marker after YAML directive",
                                           {},
                                           {},
                                           last_directive_loc});
    }
}

bool has_explicit_question_indicator(std::string_view text, std::size_t key_token_offset) noexcept
{
    if (key_token_offset == 0 || key_token_offset > text.size())
    {
        return false;
    }
    std::size_t p = key_token_offset;
    while (p > 0 && text[p - 1] == ' ')
    {
        --p;
    }
    if (p == 0 || text[p - 1] != '?' || p == key_token_offset)
    {
        return false;
    }
    std::size_t before = p - 1;
    while (before > 0 && text[before - 1] == ' ')
    {
        --before;
    }
    if (before == 0)
    {
        return true;
    }
    const char prev = text[before - 1];
    return prev == '\n' || prev == '\r' || prev == '{' || prev == ',' || prev == '[' || prev == '-';
}

struct RymlSession
{
    std::unique_ptr<ryml::EventHandlerTree> handler;
    std::unique_ptr<ryml::Parser> parser;
    ryml::Tree tree;

    [[noreturn]] static void on_error(const char* msg, std::size_t len, ryml::Location loc, void*)
    {
        std::string first(msg, len);
        if (const auto nl = first.find('\n'); nl != std::string::npos)
        {
            first.erase(nl);
        }
        if (first.rfind("ERROR: ", 0) == 0)
        {
            first.erase(0, 7);
        }
        throw RymlParseError(std::move(first), loc);
    }

    bool parse(std::string_view text, bool json_mode, bool scalar_filtering, const YamlSourceIndex& idx,
               std::vector<YamlContractError>& errors)
    {
        handler = std::make_unique<ryml::EventHandlerTree>(ryml::Callbacks(nullptr, nullptr, nullptr, &on_error));
        parser = std::make_unique<ryml::Parser>(
            handler.get(), ryml::ParserOptions().locations(true).scalar_filtering(scalar_filtering));
        try
        {
            const ryml::csubstr content(text.data(), text.size());
            tree = json_mode ? ryml::parse_json_in_arena(parser.get(), content)
                             : ryml::parse_in_arena(parser.get(), content);
            return true;
        }
        catch (const RymlParseError& e)
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", e.what(), {}, {},
                idx.location_from_line_col_offset(e.location.offset, e.location.line, e.location.col)});
            return false;
        }
    }
};

std::string join_field_path(const std::string& parent, std::string_view key)
{
    if (parent.empty())
    {
        return std::string(key);
    }
    std::string out;
    out.reserve(parent.size() + 1 + key.size());
    out.append(parent);
    out.push_back('.');
    out.append(key);
    return out;
}

std::string join_index_path(const std::string& parent, std::size_t index)
{
    return parent + "[" + std::to_string(index) + "]";
}

const char* kind_name(YamlNodeKind kind) noexcept
{
    switch (kind)
    {
    case YamlNodeKind::Null: return "null";
    case YamlNodeKind::Bool: return "boolean";
    case YamlNodeKind::Int: return "integer";
    case YamlNodeKind::Real: return "real";
    case YamlNodeKind::String: return "string";
    case YamlNodeKind::Sequence: return "sequence";
    case YamlNodeKind::Mapping: return "mapping";
    }
    return "unknown";
}

YamlScalarStyle key_style_of(const ryml::Tree& tree, ryml::id_type id) noexcept
{
    if (tree.is_key_dquo(id)) return YamlScalarStyle::DoubleQuoted;
    if (tree.is_key_squo(id)) return YamlScalarStyle::SingleQuoted;
    if (tree.is_key_literal(id)) return YamlScalarStyle::Literal;
    if (tree.is_key_folded(id)) return YamlScalarStyle::Folded;
    return YamlScalarStyle::Plain;
}

YamlScalarStyle val_style_of(const ryml::Tree& tree, ryml::id_type id) noexcept
{
    if (tree.is_val_dquo(id)) return YamlScalarStyle::DoubleQuoted;
    if (tree.is_val_squo(id)) return YamlScalarStyle::SingleQuoted;
    if (tree.is_val_literal(id)) return YamlScalarStyle::Literal;
    if (tree.is_val_folded(id)) return YamlScalarStyle::Folded;
    return YamlScalarStyle::Plain;
}

class ContractTreeBuilder
{
public:
    ContractTreeBuilder(const YamlSourceIndex& idx, const RymlSession& raw_session, const YamlContractOptions& options,
                        std::vector<YamlContractError>& errors) :
      idx_(idx),
      raw_tree_(raw_session.tree),
      raw_parser_(*raw_session.parser),
      options_(options),
      json_mode_(options.mode == YamlContractMode::Json),
      errors_(errors)
    {
    }

    [[nodiscard]] bool needs_filtered_tree(ryml::id_type id) const
    {
        if (id == ryml::NONE)
        {
            return false;
        }
        if (raw_tree_.has_key(id) && raw_tree_.is_key_unfiltered(id) && !raw_tree_.is_key_dquo(id))
        {
            return true;
        }
        if (raw_tree_.has_val(id) && !raw_tree_.is_container(id) && raw_tree_.is_val_unfiltered(id) &&
            !raw_tree_.is_val_dquo(id))
        {
            return true;
        }
        for (ryml::id_type c = raw_tree_.first_child(id); c != ryml::NONE; c = raw_tree_.next_sibling(c))
        {
            if (needs_filtered_tree(c))
            {
                return true;
            }
        }
        return false;
    }

    void set_filtered_tree(const ryml::Tree* filtered) noexcept { filtered_tree_ = filtered; }

    std::unique_ptr<YamlNode> build(ryml::id_type id, const std::string& path, bool in_flow, std::size_t depth)
    {
        auto node = std::make_unique<YamlNode>();
        node->path = path;

        if (!check_budget(id, path, depth))
        {
            return node;
        }
        if (!json_mode_)
        {
            check_node_annotations(id, path);
        }

        if (raw_tree_.is_map(id))
        {
            build_mapping(id, path, in_flow, depth, *node);
            return node;
        }
        if (raw_tree_.is_seq(id))
        {
            build_sequence(id, path, in_flow, depth, *node);
            return node;
        }
        build_scalar(id, path, in_flow, *node);
        return node;
    }

private:
    void build_mapping(ryml::id_type id, const std::string& path, bool in_flow, std::size_t depth, YamlNode& node)
    {
        node.kind = YamlNodeKind::Mapping;
        node.style = YamlScalarStyle::None;
        node.location = container_location(id);
        const bool child_in_flow = in_flow || raw_tree_.type(id).is_flow();

        std::map<std::string, YamlLocation> seen_keys;
        for (ryml::id_type child = raw_tree_.first_child(id); child != ryml::NONE;
             child = raw_tree_.next_sibling(child))
        {
            const YamlScalarStyle kstyle = key_style_of(raw_tree_, child);
            const std::size_t k_inner_offset = key_inner_offset(child);
            const std::size_t k_token_offset = token_offset_for_style(k_inner_offset, kstyle);
            const YamlLocation kloc = idx_.location_at(k_token_offset);
            const std::string raw_key = to_string(raw_tree_.key(child));

            if (!json_mode_)
            {
                if (has_explicit_question_indicator(idx_.text(), k_token_offset))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax", "explicit '?' mapping key syntax is not supported", path, raw_key, kloc});
                }
                if (child_in_flow && kstyle == YamlScalarStyle::Plain && !raw_key.empty() &&
                    (raw_key[0] == '?' || raw_key[0] == ':' || raw_key == "-"))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax",
                        "unquoted plain scalar '" + raw_key +
                            "' starting with '?', ':' or standalone '-' is not allowed in flow context; quote it",
                        path, raw_key, kloc});
                }
            }

            std::string decoded_key;
            bool key_decode_ok = true;
            if (kstyle == YamlScalarStyle::DoubleQuoted)
            {
                key_decode_ok =
                    decode_double_quoted_scalar(raw_key, k_inner_offset, json_mode_, idx_, path, decoded_key, errors_);
            }
            else if (filtered_tree_ != nullptr && raw_tree_.is_key_unfiltered(child))
            {
                decoded_key = to_string(filtered_tree_->key(child));
            }
            else
            {
                decoded_key = raw_key;
            }

            if (options_.max_scalar_length > 0 && decoded_key.size() > options_.max_scalar_length)
            {
                errors_.push_back(YamlContractError{"yaml-limit",
                                                    "mapping key exceeds maximum scalar length (" +
                                                        std::to_string(options_.max_scalar_length) + " bytes)",
                                                    path, raw_key, kloc});
            }

            const std::string child_path = join_field_path(path, decoded_key);

            if (key_decode_ok && !json_mode_)
            {
                if (kstyle == YamlScalarStyle::Plain)
                {
                    YamlNode probe;
                    const PlainResolutionStatus st =
                        resolve_yaml_plain_scalar(decoded_key, kloc, child_path, probe, errors_);
                    if (st == PlainResolutionStatus::Ok && probe.kind != YamlNodeKind::String)
                    {
                        errors_.push_back(YamlContractError{
                            "yaml-type",
                            std::string("mapping key must be a string, not ") + kind_name(probe.kind) +
                                (raw_key.empty() ? "" : " '" + raw_key + "'; quote it if intended as a key"),
                            child_path, raw_key, kloc});
                    }
                }
                if (decoded_key == "<<")
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax", "merge key '<<' is reserved and not allowed", child_path, raw_key, kloc});
                }
            }

            if (key_decode_ok)
            {
                const auto [it, inserted] = seen_keys.emplace(decoded_key, kloc);
                if (!inserted)
                {
                    errors_.push_back(YamlContractError{
                        "yaml-duplicate-key",
                        "duplicate key '" + decoded_key + "' (first at line " + std::to_string(it->second.line) +
                            ", column " + std::to_string(it->second.column) + ")",
                        child_path, raw_key, kloc, it->second});
                }
            }

            auto val_node = build(child, child_path, child_in_flow, depth + 1);
            node.mapping_entries.push_back(YamlMapEntry{
                std::move(decoded_key), raw_key, kstyle, kloc, std::move(val_node)});
        }
    }

    void build_sequence(ryml::id_type id, const std::string& path, bool in_flow, std::size_t depth, YamlNode& node)
    {
        node.kind = YamlNodeKind::Sequence;
        node.style = YamlScalarStyle::None;
        node.location = container_location(id);
        const bool child_in_flow = in_flow || raw_tree_.type(id).is_flow();

        std::size_t index = 0;
        for (ryml::id_type child = raw_tree_.first_child(id); child != ryml::NONE;
             child = raw_tree_.next_sibling(child), ++index)
        {
            node.sequence_items.push_back(build(child, join_index_path(path, index), child_in_flow, depth + 1));
        }
    }

    void build_scalar(ryml::id_type id, const std::string& path, bool in_flow, YamlNode& node)
    {
        if (!raw_tree_.has_val(id))
        {
            node.kind = YamlNodeKind::Null;
            node.style = YamlScalarStyle::Plain;
            node.location = idx_.location_at(raw_parser_.location(raw_tree_, id).offset);
            return;
        }

        const YamlScalarStyle vstyle = val_style_of(raw_tree_, id);
        node.style = vstyle;
        const std::size_t v_inner_offset = val_inner_offset(id);
        node.location = idx_.location_at(token_offset_for_style(v_inner_offset, vstyle));
        node.raw = to_string(raw_tree_.val(id));

        if (!json_mode_ && in_flow && vstyle == YamlScalarStyle::Plain && !node.raw.empty() &&
            (node.raw[0] == '?' || node.raw[0] == ':' || node.raw == "-"))
        {
            errors_.push_back(YamlContractError{
                "yaml-syntax",
                "unquoted plain scalar '" + node.raw +
                    "' starting with '?', ':' or standalone '-' is not allowed in flow context; quote it",
                path, node.raw, node.location});
        }

        std::string decoded;
        bool decode_ok = true;
        if (vstyle == YamlScalarStyle::DoubleQuoted)
        {
            decode_ok =
                decode_double_quoted_scalar(node.raw, v_inner_offset, json_mode_, idx_, path, decoded, errors_);
        }
        else if (filtered_tree_ != nullptr && raw_tree_.is_val_unfiltered(id))
        {
            decoded = to_string(filtered_tree_->val(id));
        }
        else
        {
            decoded = node.raw;
        }

        if (options_.max_scalar_length > 0 && decoded.size() > options_.max_scalar_length)
        {
            errors_.push_back(YamlContractError{"yaml-limit",
                                                "scalar exceeds maximum length (" +
                                                    std::to_string(options_.max_scalar_length) + " bytes)",
                                                path, node.raw, node.location});
        }

        if (!decode_ok || vstyle != YamlScalarStyle::Plain)
        {
            node.kind = YamlNodeKind::String;
            node.string_value = std::move(decoded);
            return;
        }

        if (json_mode_)
        {
            (void)resolve_json_plain_scalar(decoded, node.location, path, node, errors_);
        }
        else
        {
            (void)resolve_yaml_plain_scalar(decoded, node.location, path, node, errors_);
        }
    }

    bool check_budget(ryml::id_type id, const std::string& path, std::size_t depth)
    {
        ++node_count_;
        if (options_.max_depth > 0 && depth > options_.max_depth)
        {
            errors_.push_back(YamlContractError{
                "yaml-limit", "YAML nesting depth exceeds limit (" + std::to_string(options_.max_depth) + ")", path,
                {}, idx_.location_at(raw_parser_.location(raw_tree_, id).offset)});
            return false;
        }
        if (options_.max_nodes > 0 && node_count_ > options_.max_nodes)
        {
            errors_.push_back(YamlContractError{
                "yaml-limit", "YAML node count exceeds limit (" + std::to_string(options_.max_nodes) + ")", path, {},
                idx_.location_at(raw_parser_.location(raw_tree_, id).offset)});
            return false;
        }
        return true;
    }

    void check_node_annotations(ryml::id_type id, const std::string& path)
    {
        const auto ptr_loc = [&](ryml::csubstr s) -> YamlLocation {
            if (s.str != nullptr)
            {
                return idx_.location_at(raw_parser_.val_location(s.str).offset);
            }
            return idx_.location_at(raw_parser_.location(raw_tree_, id).offset);
        };

        if (raw_tree_.has_key_tag(id))
        {
            const std::string tag = to_string(raw_tree_.key_tag(id));
            errors_.push_back(YamlContractError{"yaml-syntax",
                                                "explicit tag '" + tag + "' on mapping key is not allowed", path, tag,
                                                ptr_loc(raw_tree_.key_tag(id))});
        }
        if (raw_tree_.has_val_tag(id))
        {
            const std::string tag = to_string(raw_tree_.val_tag(id));
            errors_.push_back(YamlContractError{"yaml-syntax", "explicit tag '" + tag + "' is not allowed", path, tag,
                                                ptr_loc(raw_tree_.val_tag(id))});
        }
        if (raw_tree_.has_key_anchor(id))
        {
            const std::string anc = to_string(raw_tree_.key_anchor(id));
            errors_.push_back(YamlContractError{"yaml-syntax", "YAML anchor '&" + anc + "' is not allowed", path,
                                                "&" + anc, ptr_loc(raw_tree_.key_anchor(id))});
        }
        if (raw_tree_.has_val_anchor(id))
        {
            const std::string anc = to_string(raw_tree_.val_anchor(id));
            errors_.push_back(YamlContractError{"yaml-syntax", "YAML anchor '&" + anc + "' is not allowed", path,
                                                "&" + anc, ptr_loc(raw_tree_.val_anchor(id))});
        }
        if (raw_tree_.is_key_ref(id))
        {
            const std::string ref = to_string(raw_tree_.key_ref(id));
            errors_.push_back(YamlContractError{"yaml-syntax", "YAML alias '*" + ref + "' is not allowed", path,
                                                "*" + ref, ptr_loc(raw_tree_.key_ref(id))});
        }
        if (raw_tree_.is_val_ref(id))
        {
            const std::string ref = to_string(raw_tree_.val_ref(id));
            errors_.push_back(YamlContractError{"yaml-syntax", "YAML alias '*" + ref + "' is not allowed", path,
                                                "*" + ref, ptr_loc(raw_tree_.val_ref(id))});
        }
    }

    [[nodiscard]] std::size_t key_inner_offset(ryml::id_type id) const noexcept
    {
        if (raw_tree_.has_key(id))
        {
            const ryml::csubstr k = raw_tree_.key(id);
            if (k.str != nullptr)
            {
                return raw_parser_.val_location(k.str).offset;
            }
        }
        return raw_parser_.location(raw_tree_, id).offset;
    }

    [[nodiscard]] std::size_t val_inner_offset(ryml::id_type id) const noexcept
    {
        if (raw_tree_.has_val(id))
        {
            const ryml::csubstr v = raw_tree_.val(id);
            if (v.str != nullptr)
            {
                return raw_parser_.val_location(v.str).offset;
            }
        }
        return raw_parser_.location(raw_tree_, id).offset;
    }

    [[nodiscard]] std::size_t token_offset_for_style(std::size_t inner_offset, YamlScalarStyle style) const noexcept
    {
        if (inner_offset == 0 || inner_offset > idx_.text().size())
        {
            return inner_offset;
        }
        if (style == YamlScalarStyle::DoubleQuoted && idx_.text()[inner_offset - 1] == '"')
        {
            return inner_offset - 1;
        }
        if (style == YamlScalarStyle::SingleQuoted && idx_.text()[inner_offset - 1] == '\'')
        {
            return inner_offset - 1;
        }
        return inner_offset;
    }

    [[nodiscard]] YamlLocation container_location(ryml::id_type id) const noexcept
    {
        if (raw_tree_.has_key(id))
        {
            const ryml::csubstr k = raw_tree_.key(id);
            if (k.str != nullptr)
            {
                std::size_t after_key = raw_parser_.val_location(k.str).offset + k.len;
                const std::string_view src = idx_.text();
                const YamlScalarStyle kstyle = key_style_of(raw_tree_, id);
                if ((kstyle == YamlScalarStyle::DoubleQuoted || kstyle == YamlScalarStyle::SingleQuoted) &&
                    after_key < src.size())
                {
                    ++after_key;
                }
                while (after_key < src.size() && src[after_key] == ' ')
                {
                    ++after_key;
                }
                if (after_key < src.size() && src[after_key] == ':')
                {
                    ++after_key;
                    while (after_key < src.size() && src[after_key] == ' ')
                    {
                        ++after_key;
                    }
                    if (after_key < src.size() && (src[after_key] == '{' || src[after_key] == '['))
                    {
                        return idx_.location_at(after_key);
                    }
                }
            }
            if (raw_tree_.has_children(id))
            {
                return idx_.location_at(raw_parser_.location(raw_tree_, raw_tree_.first_child(id)).offset);
            }
        }
        return idx_.location_at(raw_parser_.location(raw_tree_, id).offset);
    }

    const YamlSourceIndex& idx_;
    const ryml::Tree& raw_tree_;
    const ryml::Parser& raw_parser_;
    const ryml::Tree* filtered_tree_ = nullptr;
    const YamlContractOptions& options_;
    bool json_mode_ = false;
    std::vector<YamlContractError>& errors_;
    std::size_t node_count_ = 0;
};

} // namespace

YamlContractResult parse_yaml_contract(std::string_view text, YamlContractOptions options)
{
    YamlContractResult result;
    const bool json_mode = options.mode == YamlContractMode::Json;

    if (options.max_bytes > 0 && text.size() > options.max_bytes)
    {
        result.errors.push_back(YamlContractError{
            "yaml-limit", "input size exceeds maximum (" + std::to_string(options.max_bytes) + " bytes)", {}, {},
            YamlLocation{1, 1}});
        return result;
    }

    if (text.substr(0, kUtf8Bom.size()) == kUtf8Bom)
    {
        text.remove_prefix(kUtf8Bom.size());
    }

    YamlSourceIndex idx;
    if (!idx.build_and_validate(text, !json_mode, result.errors) || !result.errors.empty())
    {
        return result;
    }

    if (!json_mode)
    {
        scan_yaml_prolog(idx, result.has_yaml_directive, result.errors);
        if (!result.errors.empty())
        {
            return result;
        }
    }

    bool has_content = false;
    for (std::size_t line_no = 1; line_no <= idx.line_count(); ++line_no)
    {
        const std::string_view line = idx.line_content(line_no);
        if (json_mode ? (line.find_first_not_of(" \t") != std::string_view::npos) : !is_blank_or_comment_line(line))
        {
            has_content = true;
            break;
        }
    }
    if (!has_content)
    {
        result.empty = true;
        result.root = std::make_unique<YamlNode>();
        result.root->kind = YamlNodeKind::Null;
        result.root->style = YamlScalarStyle::None;
        result.root->location = YamlLocation{1, 1};
        return result;
    }

    RymlSession raw_session;
    if (!raw_session.parse(text, json_mode, /*scalar_filtering=*/false, idx, result.errors))
    {
        return result;
    }
    if (raw_session.tree.empty())
    {
        result.empty = true;
        result.root = std::make_unique<YamlNode>();
        result.root->kind = YamlNodeKind::Null;
        result.root->location = YamlLocation{1, 1};
        return result;
    }

    ryml::id_type root_id = raw_session.tree.root_id();
    if (!json_mode)
    {
        if (raw_session.tree.num_tag_directives() > 0)
        {
            result.errors.push_back(
                YamlContractError{"yaml-syntax", "%TAG directives are not allowed", {}, {}, YamlLocation{1, 1}});
            return result;
        }
        if (raw_session.tree.is_stream(root_id))
        {
            const std::size_t doc_count = raw_session.tree.num_children(root_id);
            if (doc_count == 0)
            {
                result.empty = true;
                result.root = std::make_unique<YamlNode>();
                result.root->kind = YamlNodeKind::Null;
                result.root->location = YamlLocation{1, 1};
                return result;
            }
            if (doc_count > 1)
            {
                const ryml::id_type second = raw_session.tree.next_sibling(raw_session.tree.first_child(root_id));
                result.errors.push_back(YamlContractError{
                    "yaml-syntax", "multiple YAML documents are not allowed; keep exactly one document", {}, {},
                    idx.location_at(raw_session.parser->location(raw_session.tree, second).offset)});
                return result;
            }
            root_id = raw_session.tree.first_child(root_id);
        }
    }

    ContractTreeBuilder builder(idx, raw_session, options, result.errors);

    RymlSession filtered_session;
    if (builder.needs_filtered_tree(root_id))
    {
        if (filtered_session.parse(text, json_mode, /*scalar_filtering=*/true, idx, result.errors))
        {
            builder.set_filtered_tree(&filtered_session.tree);
        }
        else
        {
            result.errors.clear();
        }
    }

    result.root = builder.build(root_id, {}, /*in_flow=*/false, /*depth=*/0);
    return result;
}

} // namespace vehicle_sil::config::detail
