// SPDX-License-Identifier: MIT
//
// Rapidyaml session wrapper, iterative pre-scan/budget enforcement, and contract tree builder.
#include "yaml_contract_internal.hpp"

#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include <rapidyaml.hpp>

#include <algorithm>
#include <cstddef>
#include <map>
#include <memory>
#include <optional>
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
    std::string detail{};

    RymlParseError(std::string msg, ryml::Location loc, std::string ctx = {}) :
      std::runtime_error(std::move(msg)), location(loc), detail(std::move(ctx))
    {
    }
};

std::string extract_uncorrupted_line(const YamlSourceIndex& idx, std::size_t line_no, std::size_t col_no)
{
    if (line_no == 0 || line_no > idx.line_count())
    {
        return {};
    }
    const std::string_view line = idx.line_content(line_no);
    const std::size_t safe_col = std::min(col_no, line.size());
    const std::size_t max_len = std::max<std::size_t>(256, safe_col + 80);
    if (line.size() > max_len)
    {
        std::size_t cut = max_len;
        while (cut > 0 && (static_cast<unsigned char>(line[cut]) & 0xC0U) == 0x80U)
        {
            --cut;
        }
        return std::string(line.substr(0, cut)) + "...";
    }
    return std::string(line);
}

/// Computes the byte offset of `ptr` within the source prefix of `arena` without ever invoking
/// rapidyaml's `val_location()` (which asserts on EOF pointers such as empty block scalars).
std::optional<std::size_t> arena_offset(ryml::csubstr arena, std::size_t source_size, const char* ptr) noexcept
{
    if (ptr == nullptr || arena.str == nullptr)
    {
        return std::nullopt;
    }
    const char* const begin = arena.str;
    const char* const end = begin + std::min(arena.len, source_size);
    if (ptr < begin || ptr > end)
    {
        return std::nullopt;
    }
    return static_cast<std::size_t>(ptr - begin);
}

struct RymlSession
{
    struct ErrorContext
    {
        const YamlSourceIndex* idx = nullptr;
        const ryml::EventHandlerTree* handler = nullptr;
    };

    ErrorContext err_ctx{};
    std::unique_ptr<ryml::EventHandlerTree> handler;
    std::unique_ptr<ryml::Parser> parser;
    ryml::Tree tree;

    RymlSession() = default;
    RymlSession(const RymlSession&) = delete;
    RymlSession& operator=(const RymlSession&) = delete;
    RymlSession(RymlSession&&) = delete;
    RymlSession& operator=(RymlSession&&) = delete;

    [[noreturn]] static void on_error(const char* msg, std::size_t len, ryml::Location loc, void* user_data)
    {
        const auto* ctx = static_cast<const ErrorContext*>(user_data);
        if (ctx != nullptr && ctx->handler != nullptr && ctx->handler->m_curr != nullptr)
        {
            // Some rapidyaml error paths (e.g. `_skip_comment` for unspaced '#' after a quoted
            // scalar) invoke `_RYML_CB_ERR` with C++ `__FILE__`/`__LINE__` instead of the current
            // YAML input cursor. Fall back to the handler's active YAML position.
            const bool is_internal_loc =
                !loc.name.empty() ||
                (loc.offset == 0 && loc.col == 0 && ctx->idx != nullptr && loc.line > ctx->idx->line_count());
            if (is_internal_loc)
            {
                const ryml::Location cur = ctx->handler->m_curr->pos;
                if (cur.line > 0 || cur.offset > 0)
                {
                    loc = cur;
                }
            }
        }
        std::string source_line;
        if (ctx != nullptr && ctx->idx != nullptr)
        {
            source_line = extract_uncorrupted_line(*ctx->idx, loc.line, loc.col);
        }
        const YamlSyntaxError formatted(std::string(msg, len), loc.line, std::move(source_line));
        throw RymlParseError(formatted.message(), loc, formatted.context());
    }

    bool parse(std::string_view text, bool json_mode, bool scalar_filtering, const YamlSourceIndex& idx,
               std::vector<YamlContractError>& errors)
    {
        err_ctx.idx = &idx;
        err_ctx.handler = nullptr;
        handler = std::make_unique<ryml::EventHandlerTree>(
            ryml::Callbacks(&err_ctx, nullptr, nullptr, &on_error));
        err_ctx.handler = handler.get();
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
                idx.location_from_line_col_offset(e.location.offset, e.location.line, e.location.col), std::nullopt,
                e.detail});
            return false;
        }
    }
};

bool is_simple_path_key(std::string_view key) noexcept
{
    if (key.empty())
    {
        return false;
    }
    const auto is_start = [](char c) noexcept {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
    };
    // Allow '.' in continuation characters so dotted Participant.variable keys (e.g.
    // `steps[0].set.Door.level`, `inputs.Door.level`) keep their established dot-joined paths,
    // while non-identifier keys such as merge key `<<` or keys with spaces/punctuation are
    // bracket-quoted (`["<<"]`) to match Python `yaml_contract.format_path()`.
    const auto is_cont = [](char c) noexcept {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' ||
               c == '.';
    };
    if (!is_start(key[0]))
    {
        return false;
    }
    for (std::size_t i = 1; i < key.size(); ++i)
    {
        if (!is_cont(key[i]))
        {
            return false;
        }
    }
    return true;
}

std::string json_quote_path_key(std::string_view key)
{
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(key.size() + 2);
    out.push_back('"');
    for (const char ch : key)
    {
        const auto u = static_cast<unsigned char>(ch);
        switch (ch)
        {
        case '"': out.append("\\\""); break;
        case '\\': out.append("\\\\"); break;
        case '\b': out.append("\\b"); break;
        case '\f': out.append("\\f"); break;
        case '\n': out.append("\\n"); break;
        case '\r': out.append("\\r"); break;
        case '\t': out.append("\\t"); break;
        default:
            if (u < 0x20U)
            {
                out.append("\\u00");
                out.push_back(kHex[(u >> 4U) & 0xFU]);
                out.push_back(kHex[u & 0xFU]);
            }
            else
            {
                out.push_back(ch);
            }
            break;
        }
    }
    out.push_back('"');
    return out;
}

std::string join_field_path(const std::string& parent, std::string_view key)
{
    if (is_simple_path_key(key))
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
    const std::string quoted = json_quote_path_key(key);
    std::string out;
    out.reserve(parent.size() + quoted.size() + 2);
    out.append(parent);
    out.push_back('[');
    out.append(quoted);
    out.push_back(']');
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

struct PrescanResult
{
    bool budget_ok = true;
    bool needs_filtered = false;
    std::size_t max_end_offset = 0;
};

PrescanResult prescan_tree(const ryml::Tree& raw_tree, ryml::id_type root_id, const YamlSourceIndex& idx,
                           const YamlContractOptions& options, std::vector<YamlContractError>& errors)
{
    PrescanResult out;
    const ryml::csubstr arena = raw_tree.arena();
    const std::size_t src_size = idx.text().size();
    std::size_t node_count = 0;

    std::vector<std::pair<ryml::id_type, std::size_t>> stack;
    stack.emplace_back(root_id, 0);

    const auto record_span = [&](ryml::csubstr s, bool delim_quoted) {
        if (const auto off = arena_offset(arena, src_size, s.str); off.has_value())
        {
            const std::size_t end = std::min(src_size, *off + s.len + (delim_quoted ? 1U : 0U));
            out.max_end_offset = std::max(out.max_end_offset, end);
        }
    };

    while (!stack.empty())
    {
        const auto [id, depth] = stack.back();
        stack.pop_back();
        ++node_count;

        const auto fail_offset = [&]() -> std::size_t {
            if (raw_tree.has_key(id))
            {
                if (const auto off = arena_offset(arena, src_size, raw_tree.key(id).str)) return *off;
            }
            if (raw_tree.has_val(id) && !raw_tree.is_container(id))
            {
                if (const auto off = arena_offset(arena, src_size, raw_tree.val(id).str)) return *off;
            }
            return out.max_end_offset;
        };

        if (options.max_depth > 0 && depth > options.max_depth)
        {
            errors.push_back(YamlContractError{
                "yaml-limit", "YAML nesting depth exceeds limit (" + std::to_string(options.max_depth) + ")", {}, {},
                idx.location_at(fail_offset())});
            out.budget_ok = false;
            return out;
        }
        if (options.max_nodes > 0 && node_count > options.max_nodes)
        {
            errors.push_back(YamlContractError{
                "yaml-limit", "YAML node count exceeds limit (" + std::to_string(options.max_nodes) + ")", {}, {},
                idx.location_at(fail_offset())});
            out.budget_ok = false;
            return out;
        }

        if (raw_tree.has_key(id))
        {
            record_span(raw_tree.key(id), raw_tree.is_key_squo(id) || raw_tree.is_key_dquo(id));
            if (raw_tree.is_key_unfiltered(id) && !raw_tree.is_key_dquo(id))
            {
                out.needs_filtered = true;
            }
        }
        if (raw_tree.has_val(id) && !raw_tree.is_container(id))
        {
            record_span(raw_tree.val(id), raw_tree.is_val_squo(id) || raw_tree.is_val_dquo(id));
            if (raw_tree.is_val_unfiltered(id) && !raw_tree.is_val_dquo(id))
            {
                out.needs_filtered = true;
            }
        }
        if (raw_tree.has_key_tag(id)) record_span(raw_tree.key_tag(id), false);
        if (raw_tree.has_val_tag(id)) record_span(raw_tree.val_tag(id), false);
        if (raw_tree.has_key_anchor(id)) record_span(raw_tree.key_anchor(id), false);
        if (raw_tree.has_val_anchor(id)) record_span(raw_tree.val_anchor(id), false);

        for (ryml::id_type c = raw_tree.last_child(id); c != ryml::NONE; c = raw_tree.prev_sibling(c))
        {
            stack.emplace_back(c, depth + 1);
        }
    }
    return out;
}

class ContractTreeBuilder
{
public:
    ContractTreeBuilder(const YamlSourceIndex& idx, const RymlSession& raw_session, const YamlContractOptions& options,
                        std::vector<YamlContractError>& errors) :
      idx_(idx),
      raw_tree_(raw_session.tree),
      raw_parser_(*raw_session.parser),
      arena_(raw_session.tree.arena()),
      src_size_(idx.text().size()),
      options_(options),
      json_mode_(options.mode == YamlContractMode::Json),
      errors_(errors)
    {
    }

    void set_filtered_tree(const ryml::Tree* filtered) noexcept { filtered_tree_ = filtered; }

    std::unique_ptr<YamlNode> build(ryml::id_type id, const std::string& path, bool in_flow)
    {
        auto node = std::make_unique<YamlNode>();
        node->path = path;

        if (!json_mode_)
        {
            check_node_annotations(id, path);
        }
        if (raw_tree_.is_map(id))
        {
            build_mapping(id, path, in_flow, *node);
            return node;
        }
        if (raw_tree_.is_seq(id))
        {
            build_sequence(id, path, in_flow, *node);
            return node;
        }
        build_scalar(id, path, in_flow, *node);
        return node;
    }

private:
    static bool is_forbidden_plain_first(std::string_view raw) noexcept
    {
        if (raw.empty())
        {
            return false;
        }
        const char c = raw[0];
        return c == '%' || c == '@' || c == '`' || c == ',' || c == ']' || c == '}';
    }

    static bool is_forbidden_flow_plain(std::string_view raw) noexcept
    {
        return !raw.empty() && (raw[0] == '?' || raw[0] == ':' || raw == "-" ||
                                (raw.size() >= 2 && raw[0] == '-' && raw[1] == ' '));
    }

    void build_mapping(ryml::id_type id, const std::string& path, bool in_flow, YamlNode& node)
    {
        node.kind = YamlNodeKind::Mapping;
        node.style = YamlScalarStyle::None;
        node.location = container_location(id);
        const bool child_in_flow = in_flow || raw_tree_.type(id).is_flow();

        if (!json_mode_ && !raw_tree_.type(id).is_flow() && raw_tree_.has_key(id) &&
            !raw_tree_.has_val_anchor(id) && !raw_tree_.has_val_tag(id))
        {
            if (const auto after_colon = offset_after_key_colon(id); after_colon.has_value())
            {
                const std::string_view src = idx_.text();
                std::size_t p = *after_colon;
                while (p < src.size() && src[p] == ' ')
                {
                    ++p;
                }
                if (p < src.size() && src[p] != '\n' && src[p] != '\r' && src[p] != '#')
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax",
                        "block mapping entry is not allowed on the same line as mapping key; place it on the next line",
                        path, std::string(1, src[p]), idx_.location_at(p)});
                    return;
                }
            }
        }

        std::map<std::string, YamlLocation> seen_keys;
        std::size_t prev_sibling_end = 0;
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
                if (has_explicit_question_indicator(idx_, k_token_offset, prev_sibling_end))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax", "explicit '?' mapping key syntax is not supported", path, raw_key, kloc});
                }
                if (kstyle == YamlScalarStyle::Plain && is_forbidden_plain_first(raw_key))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax",
                        std::string("unquoted plain scalar '") + raw_key + "' cannot start with reserved indicator '" +
                            raw_key[0] + "'; quote it",
                        path, raw_key, kloc});
                }
                else if (child_in_flow && kstyle == YamlScalarStyle::Plain && is_forbidden_flow_plain(raw_key))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax",
                        "unquoted plain scalar '" + raw_key +
                            "' starting with '?', ':' or '-' indicator is not allowed in flow context; quote it",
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

            auto val_node = build(child, child_path, child_in_flow);
            node.mapping_entries.push_back(YamlMapEntry{
                std::move(decoded_key), raw_key, kstyle, kloc, std::move(val_node)});
            prev_sibling_end = std::max(prev_sibling_end, subtree_end_offset(child));
        }
    }

    void build_sequence(ryml::id_type id, const std::string& path, bool in_flow, YamlNode& node)
    {
        node.kind = YamlNodeKind::Sequence;
        node.style = YamlScalarStyle::None;
        node.location = container_location(id);
        const bool child_in_flow = in_flow || raw_tree_.type(id).is_flow();

        if (!json_mode_ && !raw_tree_.type(id).is_flow() && raw_tree_.has_key(id))
        {
            if (const auto after_colon = offset_after_key_colon(id); after_colon.has_value())
            {
                const std::string_view src = idx_.text();
                std::size_t p = *after_colon;
                while (p < src.size() && src[p] == ' ')
                {
                    ++p;
                }
                if (p < src.size() && src[p] == '-' &&
                    (p + 1 == src.size() || src[p + 1] == ' ' || src[p + 1] == '\n' || src[p + 1] == '\r'))
                {
                    errors_.push_back(YamlContractError{
                        "yaml-syntax",
                        "block sequence entry '-' is not allowed on the same line as mapping key; place '-' on the next line",
                        path, "-", idx_.location_at(p)});
                }
            }
        }

        std::size_t index = 0;
        for (ryml::id_type child = raw_tree_.first_child(id); child != ryml::NONE;
             child = raw_tree_.next_sibling(child), ++index)
        {
            node.sequence_items.push_back(build(child, join_index_path(path, index), child_in_flow));
        }
    }

    void build_scalar(ryml::id_type id, const std::string& path, bool in_flow, YamlNode& node)
    {
        if (!raw_tree_.has_val(id))
        {
            node.kind = YamlNodeKind::Null;
            node.style = YamlScalarStyle::Plain;
            node.location = idx_.location_at(safe_node_offset(id));
            return;
        }

        const YamlScalarStyle vstyle = val_style_of(raw_tree_, id);
        node.style = vstyle;
        const std::size_t v_inner_offset = val_inner_offset(id, vstyle);
        node.location = scalar_value_location(id, vstyle, v_inner_offset);
        node.raw = to_string(raw_tree_.val(id));

        if (!json_mode_ && vstyle == YamlScalarStyle::Plain)
        {
            if (is_forbidden_plain_first(node.raw))
            {
                errors_.push_back(YamlContractError{
                    "yaml-syntax",
                    std::string("unquoted plain scalar '") + node.raw + "' cannot start with reserved indicator '" +
                        node.raw[0] + "'; quote it",
                    path, node.raw, node.location});
            }
            else if (in_flow && is_forbidden_flow_plain(node.raw))
            {
                errors_.push_back(YamlContractError{
                    "yaml-syntax",
                    "unquoted plain scalar '" + node.raw +
                        "' starting with '?', ':' or '-' indicator is not allowed in flow context; quote it",
                    path, node.raw, node.location});
            }
            else if (!in_flow && (node.raw == "-" || (node.raw.size() >= 2 && node.raw[0] == '-' && node.raw[1] == ' ')))
            {
                errors_.push_back(YamlContractError{
                    "yaml-syntax",
                    "unquoted '-' indicator '" + node.raw + "' is not a valid plain scalar; quote it", path, node.raw,
                    node.location});
            }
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

    void check_node_annotations(ryml::id_type id, const std::string& path)
    {
        const auto emit = [&](ryml::csubstr tok, char prefix_char, std::string msg, std::string raw) {
            std::size_t off = arena_offset(arena_, src_size_, tok.str).value_or(safe_node_offset(id));
            if (prefix_char != '\0' && off > 0 && off <= src_size_ && idx_.text()[off - 1] == prefix_char)
            {
                --off;
            }
            errors_.push_back(YamlContractError{"yaml-syntax", std::move(msg), path, std::move(raw), idx_.location_at(off)});
        };

        if (raw_tree_.has_key_tag(id))
        {
            const std::string tag = to_string(raw_tree_.key_tag(id));
            emit(raw_tree_.key_tag(id), '\0', "explicit tag '" + tag + "' on mapping key is not allowed", tag);
        }
        if (raw_tree_.has_val_tag(id))
        {
            const std::string tag = to_string(raw_tree_.val_tag(id));
            emit(raw_tree_.val_tag(id), '\0', "explicit tag '" + tag + "' is not allowed", tag);
        }
        if (raw_tree_.has_key_anchor(id))
        {
            const std::string anc = to_string(raw_tree_.key_anchor(id));
            emit(raw_tree_.key_anchor(id), '&', "YAML anchor '&" + anc + "' is not allowed", "&" + anc);
        }
        if (raw_tree_.has_val_anchor(id))
        {
            const std::string anc = to_string(raw_tree_.val_anchor(id));
            emit(raw_tree_.val_anchor(id), '&', "YAML anchor '&" + anc + "' is not allowed", "&" + anc);
        }
        if (raw_tree_.is_key_ref(id))
        {
            const std::string ref = to_string(raw_tree_.key_ref(id));
            emit(raw_tree_.key_ref(id), '*', "YAML alias '*" + ref + "' is not allowed", "*" + ref);
        }
        if (raw_tree_.is_val_ref(id))
        {
            const std::string ref = to_string(raw_tree_.val_ref(id));
            emit(raw_tree_.val_ref(id), '*', "YAML alias '*" + ref + "' is not allowed", "*" + ref);
        }
    }

    [[nodiscard]] std::size_t safe_node_offset(ryml::id_type id) const
    {
        if (raw_tree_.has_key(id))
        {
            if (const auto off = arena_offset(arena_, src_size_, raw_tree_.key(id).str)) return *off;
        }
        if (raw_tree_.has_val(id) && !raw_tree_.is_container(id))
        {
            if (const auto off = arena_offset(arena_, src_size_, raw_tree_.val(id).str)) return *off;
        }
        try
        {
            return std::min(src_size_, raw_parser_.location(raw_tree_, id).offset);
        }
        catch (const RymlParseError&)
        {
            return 0;
        }
    }

    [[nodiscard]] std::size_t key_inner_offset(ryml::id_type id) const
    {
        if (raw_tree_.has_key(id))
        {
            if (const auto off = arena_offset(arena_, src_size_, raw_tree_.key(id).str)) return *off;
        }
        return safe_node_offset(id);
    }

    [[nodiscard]] std::optional<std::size_t> offset_after_key_colon(ryml::id_type id) const noexcept
    {
        if (!raw_tree_.has_key(id))
        {
            return std::nullopt;
        }
        const ryml::csubstr k = raw_tree_.key(id);
        const auto koff = arena_offset(arena_, src_size_, k.str);
        if (!koff.has_value())
        {
            return std::nullopt;
        }
        const std::string_view src = idx_.text();
        std::size_t p = std::min(src.size(), *koff + k.len);
        const YamlScalarStyle kstyle = key_style_of(raw_tree_, id);
        if ((kstyle == YamlScalarStyle::DoubleQuoted || kstyle == YamlScalarStyle::SingleQuoted) && p < src.size())
        {
            ++p;
        }
        while (p < src.size() && src[p] == ' ')
        {
            ++p;
        }
        if (p < src.size() && src[p] == ':')
        {
            return p + 1;
        }
        return std::nullopt;
    }

    [[nodiscard]] std::size_t val_inner_offset(ryml::id_type id, YamlScalarStyle vstyle) const
    {
        if (raw_tree_.has_val(id))
        {
            if (const auto off = arena_offset(arena_, src_size_, raw_tree_.val(id).str)) return *off;
        }
        if (vstyle == YamlScalarStyle::Plain && raw_tree_.has_key(id))
        {
            if (const auto after_colon = offset_after_key_colon(id))
            {
                return *after_colon;
            }
        }
        return safe_node_offset(id);
    }

    [[nodiscard]] std::size_t token_offset_for_style(std::size_t inner_offset, YamlScalarStyle style) const noexcept
    {
        if (inner_offset == 0 || inner_offset > src_size_)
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

    [[nodiscard]] std::size_t subtree_end_offset(ryml::id_type root) const noexcept
    {
        std::size_t max_end = 0;
        std::vector<ryml::id_type> stack{root};
        while (!stack.empty())
        {
            const ryml::id_type cur = stack.back();
            stack.pop_back();
            if (raw_tree_.has_key(cur))
            {
                const ryml::csubstr k = raw_tree_.key(cur);
                if (const auto off = arena_offset(arena_, src_size_, k.str))
                {
                    const bool dq = raw_tree_.is_key_squo(cur) || raw_tree_.is_key_dquo(cur);
                    max_end = std::max(max_end, std::min(src_size_, *off + k.len + (dq ? 1U : 0U)));
                }
            }
            if (raw_tree_.has_val(cur) && !raw_tree_.is_container(cur))
            {
                const ryml::csubstr v = raw_tree_.val(cur);
                if (const auto off = arena_offset(arena_, src_size_, v.str))
                {
                    const bool dq = raw_tree_.is_val_squo(cur) || raw_tree_.is_val_dquo(cur);
                    max_end = std::max(max_end, std::min(src_size_, *off + v.len + (dq ? 1U : 0U)));
                }
            }
            for (ryml::id_type c = raw_tree_.first_child(cur); c != ryml::NONE; c = raw_tree_.next_sibling(c))
            {
                stack.push_back(c);
            }
        }
        return max_end;
    }

    [[nodiscard]] YamlLocation scalar_value_location(ryml::id_type id, YamlScalarStyle vstyle,
                                                     std::size_t inner_offset) const noexcept
    {
        const std::string_view src = idx_.text();
        if (vstyle == YamlScalarStyle::Literal || vstyle == YamlScalarStyle::Folded)
        {
            const char indicator = (vstyle == YamlScalarStyle::Literal) ? '|' : '>';
            if (const auto after_colon = offset_after_key_colon(id))
            {
                std::size_t p = *after_colon;
                while (p < src.size() && src[p] == ' ')
                {
                    ++p;
                }
                if (p < src.size() && src[p] == indicator)
                {
                    return idx_.location_at(p);
                }
            }
            // Sequence item or root block scalar: locate indicator on the header line before any '# comment'.
            const std::size_t clamped = std::min(inner_offset, src.size());
            const std::size_t start_line =
                clamped > 0 ? idx_.location_at(clamped - 1).line : idx_.location_at(0).line;
            for (std::size_t line_no = start_line; line_no >= 1; --line_no)
            {
                const std::string_view trimmed = strip_yaml_inline_comment(idx_.line_content(line_no));
                if (const std::size_t pos = trimmed.find(indicator); pos != std::string_view::npos)
                {
                    return idx_.location_at(idx_.line_start_offset(line_no) + pos);
                }
            }
        }
        return idx_.location_at(token_offset_for_style(inner_offset, vstyle));
    }

    [[nodiscard]] YamlLocation container_location(ryml::id_type id) const
    {
        if (const auto after_colon = offset_after_key_colon(id))
        {
            const std::string_view src = idx_.text();
            std::size_t p = *after_colon;
            while (p < src.size() && src[p] == ' ')
            {
                ++p;
            }
            if (p < src.size() && (src[p] == '{' || src[p] == '['))
            {
                return idx_.location_at(p);
            }
            if (raw_tree_.has_children(id))
            {
                return idx_.location_at(safe_node_offset(raw_tree_.first_child(id)));
            }
        }
        return idx_.location_at(safe_node_offset(id));
    }

    const YamlSourceIndex& idx_;
    const ryml::Tree& raw_tree_;
    const ryml::Parser& raw_parser_;
    ryml::csubstr arena_{};
    std::size_t src_size_ = 0;
    const ryml::Tree* filtered_tree_ = nullptr;
    const YamlContractOptions& options_;
    bool json_mode_ = false;
    std::vector<YamlContractError>& errors_;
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
        if (text.substr(0, kUtf8Bom.size()) == kUtf8Bom)
        {
            result.errors.push_back(
                YamlContractError{"yaml-syntax", "duplicate UTF-8 BOM is not allowed", {}, {}, YamlLocation{1, 1}});
            return result;
        }
    }

    YamlSourceIndex idx;
    if (!idx.build_and_validate(text, !json_mode, result.errors) || !result.errors.empty())
    {
        return result;
    }

    std::size_t doc_start_line = 0;
    if (!json_mode)
    {
        scan_yaml_prolog(idx, result.has_yaml_directive, doc_start_line, result.errors);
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
            const ryml::id_type first = raw_session.tree.first_child(root_id);
            if (doc_count > 1)
            {
                const PrescanResult first_scan = prescan_tree(raw_session.tree, first, idx, {}, result.errors);
                const std::size_t first_end_line = first_scan.max_end_offset > 0
                                                       ? idx.location_at(first_scan.max_end_offset - 1).line
                                                       : doc_start_line;
                const ryml::id_type second = raw_session.tree.next_sibling(first);
                std::size_t fallback = 0;
                try
                {
                    fallback = std::min(text.size(), raw_session.parser->location(raw_session.tree, second).offset);
                }
                catch (const RymlParseError&)
                {
                    fallback = first_scan.max_end_offset;
                }
                result.errors.push_back(YamlContractError{
                    "yaml-syntax", "multiple YAML documents are not allowed; keep exactly one document", {}, "---",
                    find_second_document_location(idx, first_end_line, fallback)});
                return result;
            }
            root_id = first;
        }
    }

    const PrescanResult pre = prescan_tree(raw_session.tree, root_id, idx, options, result.errors);
    if (!pre.budget_ok)
    {
        return result;
    }

    if (!json_mode)
    {
        const bool root_is_block_container =
            raw_session.tree.is_container(root_id) && !raw_session.tree.type(root_id).is_flow();
        validate_doc_start_line(idx, doc_start_line, root_is_block_container, result.errors);
        if (!result.errors.empty())
        {
            return result;
        }
        const std::size_t after_line =
            pre.max_end_offset > 0 ? idx.location_at(pre.max_end_offset - 1).line : doc_start_line;
        validate_post_document_lines(idx, after_line, result.errors);
        if (!result.errors.empty())
        {
            return result;
        }
    }

    ContractTreeBuilder builder(idx, raw_session, options, result.errors);

    RymlSession filtered_session;
    std::vector<YamlContractError> pass2_errors;
    bool pass2_failed = false;
    if (pre.needs_filtered)
    {
        if (filtered_session.parse(text, json_mode, /*scalar_filtering=*/true, idx, pass2_errors) &&
            filtered_session.tree.size() == raw_session.tree.size())
        {
            builder.set_filtered_tree(&filtered_session.tree);
        }
        else
        {
            pass2_failed = true;
            if (pass2_errors.empty())
            {
                pass2_errors.push_back(YamlContractError{
                    "yaml-syntax", "filtered YAML parse tree structure mismatch", {}, {}, YamlLocation{1, 1}});
            }
        }
    }

    try
    {
        result.root = builder.build(root_id, {}, /*in_flow=*/false);
    }
    catch (const RymlParseError& e)
    {
        result.errors.push_back(YamlContractError{
            "yaml-syntax", e.what(), {}, {},
            idx.location_from_line_col_offset(e.location.offset, e.location.line, e.location.col)});
        return result;
    }

    if (pass2_failed && result.errors.empty())
    {
        result.errors = std::move(pass2_errors);
    }
    return result;
}

} // namespace vehicle_sil::config::detail
