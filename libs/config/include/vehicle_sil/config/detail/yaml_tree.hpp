// SPDX-License-Identifier: MIT
//
// A parsed YAML or JSON text with the line of each node (rapidyaml, private to vehicle_sil_launch).
#pragma once

#include <rapidyaml.hpp>

#include <algorithm>
#include <cstddef>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>

namespace vehicle_sil::config::detail {

/// A syntax error, with its line (from 1; 0 if unknown).
class YamlSyntaxError : public std::runtime_error
{
public:
    YamlSyntaxError(const std::string& text, std::size_t line, std::string source_line = {})
        : std::runtime_error(text), line_(line), source_line_(std::move(source_line))
    {
    }
    [[nodiscard]] std::size_t line() const noexcept { return line_; }

    /// The first line of the parser's text, without its "ERROR: ".
    [[nodiscard]] std::string message() const
    {
        std::string first = std::string(what()).substr(0, std::string(what()).find('\n'));
        if (first.rfind("ERROR: ", 0) == 0)
        {
            first.erase(0, 7);
        }
        if (first == "parse error")
        {
            first += " (check preceding lines for an unclosed '{', '[', quote, or mismatched indentation)";
        }
        return first;
    }

    /// The parser's further lines (the source line and a mark under the place), without the sizes
    /// and columns it adds at their ends, and without empty lines at the end.
    [[nodiscard]] std::string context() const
    {
        const std::string text = what();
        const auto newline = text.find('\n');
        std::string out;
        bool first_line = true;
        for (std::size_t at = newline == std::string::npos ? text.size() : newline + 1; at < text.size();)
        {
            const auto end = std::min(text.find('\n', at), text.size());
            std::string line = text.substr(at, end - at);
            for (const char* tail : {"  (size=", "  (cols "})
            {
                if (const auto cut = line.rfind(tail); cut != std::string::npos)
                {
                    line.erase(cut);
                }
            }
            if (first_line && !source_line_.empty() && line_ > 0)
            {
                // rapidyaml parses in-place on a mutable arena copy and may mutate characters when
                // folding scalars across an unclosed flow construct. Replace the snippet after
                // "<line>:<col>: " with the original unmodified source line.
                const std::string line_prefix = std::to_string(line_) + ":";
                if (line.rfind(line_prefix, 0) == 0)
                {
                    std::size_t col_end = line_prefix.size();
                    while (col_end < line.size() && line[col_end] >= '0' && line[col_end] <= '9')
                    {
                        ++col_end;
                    }
                    if (col_end > line_prefix.size() && col_end + 1 < line.size() && line[col_end] == ':' &&
                        line[col_end + 1] == ' ')
                    {
                        line = line.substr(0, col_end + 2) + source_line_;
                    }
                }
            }
            first_line = false;
            while (!line.empty() && (line.back() == ' ' || line.back() == '\r'))
            {
                line.pop_back();
            }
            out += line + "\n";
            at = end + 1;
        }
        while (!out.empty() && out.back() == '\n')
        {
            out.pop_back();
        }
        return out;
    }

private:
    std::size_t line_;
    std::string source_line_;
};

[[nodiscard]] inline std::string to_string(ryml::csubstr s)
{
    return std::string(s.str == nullptr ? "" : s.str, s.len);
}

/// How YamlDocument selects the rapidyaml parser entry point.
enum class YamlInputMode
{
    Auto, ///< Legacy auto-detection: JSON if the first non-whitespace byte is '{', else YAML.
    Yaml, ///< Always parse as YAML (including root flow mappings starting with '{').
    Json, ///< Always parse as JSON.
};

/// One parsed text. In Auto mode (default), parses as JSON if the first character that is not
/// white space is '{', else YAML (a UTF-8 byte order mark first is skipped). Throws YamlSyntaxError.
class YamlDocument
{
public:
    explicit YamlDocument(std::string_view text, YamlInputMode mode = YamlInputMode::Auto) :
      handler_(ryml::Callbacks(&source_, nullptr, nullptr, &on_error)),
      parser_(std::make_unique<ryml::Parser>(&handler_, ryml::ParserOptions().locations(true))),
      mode_(mode)
    {
        if (text.substr(0, 3) == "\xEF\xBB\xBF")
        {
            text.remove_prefix(3);
        }
        const auto first = text.find_first_not_of(" \t\r\n");
        empty_ = first == std::string_view::npos;
        if (empty_)
        {
            return;
        }
        source_ = text;
        const ryml::csubstr content(text.data(), text.size());
        const bool parse_as_json =
            mode_ == YamlInputMode::Json || (mode_ == YamlInputMode::Auto && text[first] == '{');
        tree_ = parse_as_json ? ryml::parse_json_in_arena(parser_.get(), content)
                              : ryml::parse_in_arena(parser_.get(), content);
        source_ = {};
    }

    YamlDocument(const YamlDocument&) = delete;
    YamlDocument& operator=(const YamlDocument&) = delete;

    /// true if the text has nothing but white space.
    [[nodiscard]] bool empty() const noexcept { return empty_; }
    [[nodiscard]] YamlInputMode mode() const noexcept { return mode_; }
    [[nodiscard]] const ryml::Tree& tree() const noexcept { return tree_; }

    /// The node of the (first) document, or ryml::NONE.
    [[nodiscard]] ryml::id_type root() const
    {
        if (empty_ || tree_.empty())
        {
            return ryml::NONE;
        }
        ryml::id_type root = tree_.root_id();
        if (tree_.is_stream(root))
        {
            root = tree_.first_child(root); // a file with "---": its first document
        }
        return root;
    }

    /// A node of the first document after the first one that has content ("---" and more), or
    /// ryml::NONE. An empty document (a "---" at the end) does not count.
    [[nodiscard]] ryml::id_type second_document() const
    {
        if (empty_ || tree_.empty() || !tree_.is_stream(tree_.root_id()))
        {
            return ryml::NONE;
        }
        const ryml::id_type first = tree_.first_child(tree_.root_id());
        for (ryml::id_type doc = first == ryml::NONE ? ryml::NONE : tree_.next_sibling(first); doc != ryml::NONE;
             doc = tree_.next_sibling(doc))
        {
            if (tree_.has_children(doc))
            {
                return tree_.first_child(doc); // its line is the document's first line of content
            }
            if (tree_.has_val(doc) && !tree_.val_is_null(doc))
            {
                return doc;
            }
        }
        return ryml::NONE;
    }

    /// The line of `node` (from 1).
    [[nodiscard]] std::size_t line(ryml::id_type node) const { return parser_->location(tree_, node).line + 1; }

private:
    static std::string extract_source_line(std::string_view source, std::size_t line_no, std::size_t col_no)
    {
        if (line_no == 0 || source.empty())
        {
            return {};
        }
        std::size_t current = 1;
        std::size_t pos = 0;
        while (current < line_no && pos < source.size())
        {
            const auto nl = source.find('\n', pos);
            if (nl == std::string_view::npos)
            {
                return {};
            }
            pos = nl + 1;
            ++current;
        }
        if (current != line_no || pos >= source.size())
        {
            return {};
        }
        const auto end = std::min(source.find('\n', pos), source.size());
        std::string_view line = source.substr(pos, end - pos);
        if (!line.empty() && line.back() == '\r')
        {
            line.remove_suffix(1);
        }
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

    [[noreturn]] static void on_error(const char* message, std::size_t length, ryml::Location location, void* user_data)
    {
        std::string source_line;
        if (const auto* source = static_cast<const std::string_view*>(user_data); source != nullptr)
        {
            source_line = extract_source_line(*source, location.line, location.col);
        }
        // The parser counts the lines of its errors from 1 (those of the nodes from 0).
        throw YamlSyntaxError(std::string(message, length), location.line, std::move(source_line));
    }

    std::string_view source_{};
    ryml::EventHandlerTree handler_;
    std::unique_ptr<ryml::Parser> parser_;
    ryml::Tree tree_;
    YamlInputMode mode_ = YamlInputMode::Auto;
    bool empty_ = false;
};

} // namespace vehicle_sil::config::detail
