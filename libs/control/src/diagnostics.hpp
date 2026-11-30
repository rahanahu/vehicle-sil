// SPDX-License-Identifier: MIT
//
// Local diagnostic helpers for control write validation (edit distance, variable/peer suggestions).
#pragma once

#include "vehicle_sil/control/agent.hpp"

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::control::detail {

inline std::string ascii_lower(std::string_view text)
{
    std::string out;
    out.reserve(text.size());
    for (const char c : text)
    {
        out.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
    }
    return out;
}

inline std::string_view leaf_segment(std::string_view text) noexcept
{
    const std::size_t dot = text.rfind('.');
    return dot == std::string_view::npos ? text : text.substr(dot + 1);
}

inline std::size_t edit_distance(std::string_view a, std::string_view b)
{
    // Cap work on unusually long inputs; anything beyond 256 chars cannot be a close typo.
    constexpr std::size_t kMaxLen = 256;
    if (a.size() > kMaxLen || b.size() > kMaxLen)
    {
        return std::max(a.size(), b.size());
    }
    std::vector<std::size_t> row(b.size() + 1);
    for (std::size_t j = 0; j <= b.size(); ++j)
    {
        row[j] = j;
    }
    for (std::size_t i = 1; i <= a.size(); ++i)
    {
        std::size_t diagonal = row[0];
        row[0] = i;
        for (std::size_t j = 1; j <= b.size(); ++j)
        {
            const std::size_t above = row[j];
            row[j] = std::min({row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] == b[j - 1] ? 0 : 1)});
            diagonal = above;
        }
    }
    return row[b.size()];
}

inline std::string closest_name(std::string_view word, const std::vector<std::string>& candidates)
{
    if (word.empty() || candidates.empty())
    {
        return {};
    }
    const std::string low = ascii_lower(word);
    std::string best;
    std::size_t best_distance = 0;
    for (const auto& candidate : candidates)
    {
        const std::string other = ascii_lower(candidate);
        const bool prefix =
            std::min(low.size(), other.size()) >= 3 && (other.rfind(low, 0) == 0 || low.rfind(other, 0) == 0);
        const std::size_t distance = prefix ? 0 : edit_distance(low, other);
        const std::size_t limit = other.size() <= 3 ? 1 : 2;
        if (distance <= limit && (best.empty() || distance < best_distance))
        {
            best = candidate;
            best_distance = distance;
        }
    }
    return best;
}

inline std::vector<std::string> closest_variable_matches(std::string_view word, const std::vector<VariableInfo>& schema,
                                                         std::size_t max_results = 3)
{
    if (word.empty() || schema.empty() || max_results == 0)
    {
        return {};
    }
    const std::string low = ascii_lower(word);
    const std::string_view word_leaf = leaf_segment(low);

    struct Ranked
    {
        int tier;
        std::size_t score;
        std::string name;
    };
    std::vector<Ranked> ranked;
    for (const VariableInfo& info : schema)
    {
        const std::string other = ascii_lower(info.name);
        const std::string_view cand_leaf = leaf_segment(other);
        const std::size_t full_dist = edit_distance(low, other);

        int tier = -1;
        std::size_t score = full_dist;

        if (other == low || (word_leaf.size() >= 2 && cand_leaf == word_leaf))
        {
            tier = 0;
            score = other == low ? 0 : 1;
        }
        else
        {
            const bool full_prefix =
                std::min(low.size(), other.size()) >= 3 && (other.rfind(low, 0) == 0 || low.rfind(other, 0) == 0);
            const std::size_t full_limit = other.size() <= 3 ? 1 : 2;
            const bool leaf_prefix = std::min(word_leaf.size(), cand_leaf.size()) >= 3
                                     && (cand_leaf.rfind(word_leaf, 0) == 0 || word_leaf.rfind(cand_leaf, 0) == 0);
            const std::size_t leaf_dist = edit_distance(word_leaf, cand_leaf);
            const std::size_t leaf_limit = cand_leaf.size() <= 3 ? 1 : 2;
            if (full_prefix || full_dist <= full_limit || leaf_prefix || leaf_dist <= leaf_limit)
            {
                tier = 1;
                score = (full_prefix || leaf_prefix) ? 0 : std::min(full_dist, leaf_dist);
            }
            else
            {
                const bool substr_match =
                    (low.size() >= 3 && (other.find(low) != std::string::npos || low.find(other) != std::string::npos))
                    || (word_leaf.size() >= 3 && cand_leaf.find(word_leaf) != std::string_view::npos);
                const std::size_t min_full = std::min(low.size(), other.size());
                const std::size_t broad_full = std::max<std::size_t>(2, min_full / 3);
                const std::size_t min_leaf = std::min(word_leaf.size(), cand_leaf.size());
                const std::size_t broad_leaf = std::max<std::size_t>(2, min_leaf / 3);
                if (substr_match || (min_full >= 4 && full_dist <= broad_full)
                    || (min_leaf >= 4 && leaf_dist <= broad_leaf))
                {
                    tier = 2;
                    score = std::min(full_dist, leaf_dist);
                }
            }
        }
        if (tier >= 0)
        {
            ranked.push_back(Ranked{tier, score, info.name});
        }
    }

    if (ranked.empty())
    {
        return {};
    }

    std::sort(ranked.begin(), ranked.end(), [](const Ranked& a, const Ranked& b) {
        if (a.tier != b.tier)
        {
            return a.tier < b.tier;
        }
        if (a.score != b.score)
        {
            return a.score < b.score;
        }
        return a.name < b.name;
    });

    const int best_tier = ranked.front().tier;
    std::vector<std::string> out;
    for (const Ranked& r : ranked)
    {
        if (r.tier != best_tier)
        {
            break;
        }
        if (std::find(out.begin(), out.end(), r.name) == out.end())
        {
            out.push_back(r.name);
            if (out.size() >= max_results)
            {
                break;
            }
        }
    }
    return out;
}

inline std::string unknown_variable_reason(std::string_view peer, std::string_view name,
                                           const std::vector<VariableInfo>& schema)
{
    std::string reason = "unknown variable '" + std::string(name) + "'";
    if (!peer.empty() && name.size() > peer.size() + 1 && name.rfind(peer, 0) == 0 && name[peer.size()] == '.')
    {
        const std::string_view stripped = name.substr(peer.size() + 1);
        const bool exact = std::any_of(schema.begin(), schema.end(),
                                       [&](const VariableInfo& info) { return info.name == stripped; });
        if (exact)
        {
            return reason + ": omit the peer prefix (use {" + std::string(peer) + ": {" + std::string(stripped)
                   + ": ...}})";
        }
    }
    const std::vector<std::string> matches = closest_variable_matches(name, schema);
    if (matches.size() == 1)
    {
        reason += ": did you mean '" + matches.front() + "'?";
    }
    else if (matches.size() > 1)
    {
        std::string list;
        for (std::size_t i = 0; i < matches.size(); ++i)
        {
            if (i > 0)
            {
                list += i + 1 == matches.size() ? " or " : ", ";
            }
            list += "'" + matches[i] + "'";
        }
        reason += ": did you mean one of " + list + "?";
    }
    return reason;
}

inline std::string value_type_name(ValueType type)
{
    switch (type)
    {
    case ValueType::Bool:
        return "bool";
    case ValueType::Integer:
        return "integer";
    case ValueType::Real:
        return "real";
    case ValueType::Enum:
        return "enum";
    }
    return "unknown";
}

inline std::string format_enum_items(const std::vector<EnumItem>& items)
{
    constexpr std::size_t kMaxShown = 16;
    const std::size_t shown = std::min(items.size(), kMaxShown);
    std::string out;
    for (std::size_t i = 0; i < shown; ++i)
    {
        if (i > 0)
        {
            out += ", ";
        }
        out += items[i].name + " (" + std::to_string(items[i].value) + ")";
    }
    if (items.size() > kMaxShown)
    {
        out += ", ... (" + std::to_string(items.size() - kMaxShown) + " more)";
    }
    return out;
}

inline std::string unknown_enum_item_reason(std::string_view name, std::string_view item,
                                            const std::vector<EnumItem>& items)
{
    std::vector<std::string> item_names;
    item_names.reserve(items.size());
    for (const EnumItem& e : items)
    {
        item_names.push_back(e.name);
    }
    std::string reason = std::string(name) + ": unknown enum item '" + std::string(item) + "'";
    const std::string guess = closest_name(item, item_names);
    if (!guess.empty())
    {
        reason += ": did you mean '" + guess + "'?";
    }
    if (!items.empty())
    {
        reason += " (allowed: " + format_enum_items(items) + ")";
    }
    return reason;
}

} // namespace vehicle_sil::control::detail
