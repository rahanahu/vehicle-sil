// SPDX-License-Identifier: MIT
//
// Thread-safe, network-scoped CodecRegistry with transactional registration, Q8 conflict
// detection, and raw CAN / J1939 message lookup & dispatch.
#include "internal.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <shared_mutex>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace vehicle_sil::can_codec {
namespace {

constexpr std::uint64_t make_raw_key(bool extended, std::uint32_t can_id) noexcept
{
    return (static_cast<std::uint64_t>(extended ? 1u : 0u) << 32) | can_id;
}

struct RegisteredEntry
{
    std::string source_id{};
    std::string network{};
    std::string filename{};
    MessageDef def{};
    detail::SelectorConstraints selector_bits{};
};

RegisteredMessageInfo to_message_info(const RegisteredEntry& entry)
{
    return RegisteredMessageInfo{
        .source_id = entry.source_id,
        .network = entry.network,
        .filename = entry.filename,
        .definition = entry.def,
    };
}

struct NetworkIndex
{
    std::unordered_map<std::uint64_t, std::vector<std::shared_ptr<const RegisteredEntry>>> raw_by_key{};
    std::unordered_map<std::uint32_t, std::vector<std::shared_ptr<const RegisteredEntry>>> j1939_by_pgn{};
    std::unordered_map<std::string, std::vector<std::shared_ptr<const RegisteredEntry>>> by_name{};
    std::vector<std::shared_ptr<const RegisteredEntry>> entries{};
};

void decode_from_candidates(const std::vector<std::shared_ptr<const RegisteredEntry>>& candidates,
                            std::span<const std::uint8_t> payload, DecodeResult& res)
{
    if (candidates.empty())
    {
        res.status = DecodeStatus::Unmatched;
        return;
    }

    const RegisteredEntry* matched = nullptr;
    bool too_short_for_selector = false;
    std::uint32_t min_selector_bytes = 0;

    for (const auto& entry : candidates)
    {
        if (!entry->def.selector)
        {
            matched = entry.get();
            break;
        }
        const std::size_t need = j1939::codec::end_byte(entry->def.selector->layout);
        if (payload.size() < need)
        {
            const auto need_u32 = static_cast<std::uint32_t>(need);
            if (!too_short_for_selector || need_u32 < min_selector_bytes)
            {
                min_selector_bytes = need_u32;
            }
            too_short_for_selector = true;
            continue;
        }
        if (j1939::codec::extract(payload, entry->def.selector->layout) == entry->def.selector->value)
        {
            matched = entry.get();
            break;
        }
    }

    if (!matched)
    {
        if (too_short_for_selector)
        {
            res.status = DecodeStatus::PayloadTooShort;
            res.expected_length = min_selector_bytes;
            res.reason = "payload length (" + std::to_string(payload.size()) +
                         ") is too short to evaluate message selector (need " + std::to_string(min_selector_bytes) +
                         " bytes)";
        }
        else
        {
            res.status = DecodeStatus::Unmatched;
        }
        return;
    }

    res.matched = true;
    res.source_id = matched->source_id;
    res.filename = matched->filename;
    res.definition = detail::make_definition_info(matched->def);
    res.expected_length = matched->def.length;

    if (payload.size() < matched->def.length)
    {
        res.status = DecodeStatus::PayloadTooShort;
        res.reason = "payload length (" + std::to_string(payload.size()) +
                     ") is shorter than definition length (" + std::to_string(matched->def.length) + ")";
        return;
    }

    res.status = DecodeStatus::Decoded;
    res.signals = detail::decode_signals_for_definition(matched->def, payload);
}

void decode_summary_from_candidates(const std::vector<std::shared_ptr<const RegisteredEntry>>& candidates,
                                    std::span<const std::uint8_t> payload, std::size_t max_signals,
                                    RowDecodeSummary& out)
{
    if (candidates.empty())
    {
        out.status = DecodeStatus::Unmatched;
        return;
    }

    const RegisteredEntry* matched = nullptr;
    bool too_short_for_selector = false;

    for (const auto& entry : candidates)
    {
        if (!entry->def.selector)
        {
            matched = entry.get();
            break;
        }
        const std::size_t need = j1939::codec::end_byte(entry->def.selector->layout);
        if (payload.size() < need)
        {
            too_short_for_selector = true;
            continue;
        }
        if (j1939::codec::extract(payload, entry->def.selector->layout) == entry->def.selector->value)
        {
            matched = entry.get();
            break;
        }
    }

    if (!matched)
    {
        out.status = too_short_for_selector ? DecodeStatus::PayloadTooShort : DecodeStatus::Unmatched;
        return;
    }

    out.source_id = matched->source_id;
    out.message_name = matched->def.name;
    out.total_signals = static_cast<std::uint32_t>(matched->def.signals.size());
    if (payload.size() < matched->def.length)
    {
        out.status = DecodeStatus::PayloadTooShort;
        return;
    }

    out.status = DecodeStatus::Decoded;
    detail::decode_row_signals_for_definition(matched->def, payload, max_signals, out);
}

void collect_bucket_conflicts(const std::vector<std::shared_ptr<const RegisteredEntry>>& bucket,
                              const std::string& network, std::string_view incoming_file, const MessageDef& incoming,
                              const detail::SelectorConstraints& incoming_sel, std::vector<ConflictInfo>& conflicts)
{
    for (const auto& existing : bucket)
    {
        std::string reason;
        if (detail::messages_conflict(existing->def, existing->selector_bits, incoming, incoming_sel, reason))
        {
            conflicts.push_back(ConflictInfo{
                .network = network,
                .existing_id = existing->source_id,
                .existing_file = existing->filename,
                .existing_definition = existing->def.name,
                .incoming_file = std::string(incoming_file),
                .incoming_definition = incoming.name,
                .reason = std::move(reason),
            });
        }
    }
}

} // namespace

struct CodecRegistry::Impl
{
    std::vector<SourceSummary> sources{};
    std::unordered_set<std::string> source_ids{};
    std::unordered_map<std::string, NetworkIndex> by_network{};
    std::vector<std::shared_ptr<const RegisteredEntry>> all_entries{};
    std::uint64_t next_auto_id = 1;
    std::uint64_t revision = 0;

    std::string allocate_source_id()
    {
        while (true)
        {
            std::string candidate = "src-" + std::to_string(next_auto_id++);
            if (!source_ids.contains(candidate))
            {
                return candidate;
            }
        }
    }

    void remove_entries_for_source(const std::string& network, std::string_view source_id)
    {
        all_entries.erase(std::remove_if(all_entries.begin(), all_entries.end(),
                                         [source_id](const auto& e) { return e->source_id == source_id; }),
                          all_entries.end());
        const auto net_it = by_network.find(network);
        if (net_it == by_network.end())
        {
            return;
        }
        auto prune_vec = [source_id](auto& vec) {
            vec.erase(std::remove_if(vec.begin(), vec.end(),
                                     [source_id](const auto& e) { return e->source_id == source_id; }),
                      vec.end());
        };
        auto prune_map = [&prune_vec](auto& map) {
            for (auto it = map.begin(); it != map.end();)
            {
                prune_vec(it->second);
                it = it->second.empty() ? map.erase(it) : std::next(it);
            }
        };
        prune_map(net_it->second.raw_by_key);
        prune_map(net_it->second.j1939_by_pgn);
        prune_map(net_it->second.by_name);
        prune_vec(net_it->second.entries);
        if (net_it->second.entries.empty() && net_it->second.raw_by_key.empty() &&
            net_it->second.j1939_by_pgn.empty())
        {
            by_network.erase(net_it);
        }
    }
};

CodecRegistry::CodecRegistry() : impl_(std::make_unique<Impl>()) {}
CodecRegistry::~CodecRegistry() = default;

RegisterResult CodecRegistry::register_json(std::string_view network, std::string_view source_id,
                                            std::string_view filename, std::string_view json_text)
{
    if (network.empty())
    {
        return RegisterResult{.ok = false, .error = "network name must not be empty", .codec_revision = revision()};
    }
    if (filename.empty())
    {
        return RegisterResult{.ok = false, .error = "filename must not be empty", .codec_revision = revision()};
    }

    auto parsed = parse_definition_json(json_text, filename);
    if (!parsed.ok())
    {
        return RegisterResult{.ok = false, .error = std::move(parsed.error), .codec_revision = revision()};
    }
    return register_document(network, source_id, filename, std::move(*parsed.document));
}

RegisterResult CodecRegistry::register_document(std::string_view network, std::string_view source_id,
                                                std::string_view filename, DefinitionDocument document)
{
    if (network.empty())
    {
        return RegisterResult{.ok = false, .error = "network name must not be empty", .codec_revision = revision()};
    }
    const std::string effective_filename = !filename.empty() ? std::string(filename) : document.source_name;
    if (effective_filename.empty())
    {
        return RegisterResult{.ok = false, .error = "filename must not be empty", .codec_revision = revision()};
    }

    std::string validation_error;
    if (!validate_document(document, validation_error))
    {
        return RegisterResult{.ok = false, .error = std::move(validation_error), .codec_revision = revision()};
    }

    auto& messages = document.messages;
    std::vector<detail::SelectorConstraints> incoming_sels;
    incoming_sels.reserve(messages.size());
    for (const auto& msg : messages)
    {
        incoming_sels.push_back(detail::build_selector_constraints(msg.selector));
    }

    std::unique_lock lock(mutex_);

    if (!source_id.empty() && impl_->source_ids.contains(std::string(source_id)))
    {
        return RegisterResult{.ok = false,
                              .error = "source_id '" + std::string(source_id) + "' is already registered",
                              .codec_revision = impl_->revision};
    }

    std::vector<ConflictInfo> conflicts;
    const std::string net_str(network);

    // 1. Intra-file conflict check.
    const std::string intra_existing_id(source_id);
    for (std::size_t i = 0; i < messages.size(); ++i)
    {
        for (std::size_t j = i + 1; j < messages.size(); ++j)
        {
            std::string reason;
            if (detail::messages_conflict(messages[i], incoming_sels[i], messages[j], incoming_sels[j], reason))
            {
                conflicts.push_back(ConflictInfo{
                    .network = net_str,
                    .existing_id = intra_existing_id,
                    .existing_file = effective_filename,
                    .existing_definition = messages[i].name,
                    .incoming_file = effective_filename,
                    .incoming_definition = messages[j].name,
                    .reason = std::move(reason),
                });
            }
        }
    }

    // 2. Cross-file conflict check against existing definitions on the same network.
    if (const auto net_it = impl_->by_network.find(net_str); net_it != impl_->by_network.end())
    {
        const NetworkIndex& idx = net_it->second;
        for (std::size_t i = 0; i < messages.size(); ++i)
        {
            const auto& msg = messages[i];
            if (msg.kind == MatchKind::Raw)
            {
                if (const auto b = idx.raw_by_key.find(make_raw_key(msg.extended, msg.can_id));
                    b != idx.raw_by_key.end())
                {
                    collect_bucket_conflicts(b->second, net_str, effective_filename, msg, incoming_sels[i], conflicts);
                }
            }
            else
            {
                if (const auto b = idx.j1939_by_pgn.find(msg.pgn); b != idx.j1939_by_pgn.end())
                {
                    collect_bucket_conflicts(b->second, net_str, effective_filename, msg, incoming_sels[i], conflicts);
                }
            }
        }
    }

    if (!conflicts.empty())
    {
        std::string err = detail::format_conflicts_error(network, conflicts);
        return RegisterResult{.ok = false,
                              .source = std::nullopt,
                              .error = std::move(err),
                              .conflicts = std::move(conflicts),
                              .codec_revision = impl_->revision};
    }

    // 3. Transactional commit: allocate auto source_id only after validation & conflict checks pass.
    const std::string resolved_id = source_id.empty() ? impl_->allocate_source_id() : std::string(source_id);
    SourceSummary summary{
        .id = resolved_id,
        .network = net_str,
        .filename = effective_filename,
        .message_count = messages.size(),
        .raw_count = 0,
        .j1939_count = 0,
    };
    NetworkIndex& net_idx = impl_->by_network[net_str];
    for (std::size_t i = 0; i < messages.size(); ++i)
    {
        auto entry = std::make_shared<RegisteredEntry>(RegisteredEntry{
            .source_id = resolved_id,
            .network = net_str,
            .filename = effective_filename,
            .def = std::move(messages[i]),
            .selector_bits = incoming_sels[i],
        });
        net_idx.entries.push_back(entry);
        net_idx.by_name[entry->def.name].push_back(entry);
        impl_->all_entries.push_back(entry);
        if (entry->def.kind == MatchKind::Raw)
        {
            ++summary.raw_count;
            net_idx.raw_by_key[make_raw_key(entry->def.extended, entry->def.can_id)].push_back(std::move(entry));
        }
        else
        {
            ++summary.j1939_count;
            net_idx.j1939_by_pgn[entry->def.pgn].push_back(std::move(entry));
        }
    }

    impl_->source_ids.insert(resolved_id);
    impl_->sources.push_back(summary);
    const std::uint64_t rev = ++impl_->revision;
    return RegisterResult{
        .ok = true, .source = std::move(summary), .error = {}, .conflicts = {}, .codec_revision = rev};
}

bool CodecRegistry::unregister(std::string_view source_id, std::uint64_t* out_revision)
{
    std::unique_lock lock(mutex_);
    const auto it = std::find_if(impl_->sources.begin(), impl_->sources.end(),
                                 [source_id](const SourceSummary& s) { return s.id == source_id; });
    if (it == impl_->sources.end())
    {
        if (out_revision != nullptr)
        {
            *out_revision = impl_->revision;
        }
        return false;
    }
    const std::string network = it->network;
    const std::string id = it->id;
    impl_->sources.erase(it);
    impl_->source_ids.erase(id);
    impl_->remove_entries_for_source(network, id);
    const std::uint64_t rev = ++impl_->revision;
    if (out_revision != nullptr)
    {
        *out_revision = rev;
    }
    return true;
}

std::vector<std::string> CodecRegistry::clear_network(std::string_view network, std::uint64_t* out_revision)
{
    std::unique_lock lock(mutex_);
    std::vector<std::string> removed;
    for (auto it = impl_->sources.begin(); it != impl_->sources.end();)
    {
        if (it->network == network)
        {
            removed.push_back(it->id);
            impl_->source_ids.erase(it->id);
            it = impl_->sources.erase(it);
        }
        else
        {
            ++it;
        }
    }
    impl_->by_network.erase(std::string(network));
    impl_->all_entries.erase(
        std::remove_if(impl_->all_entries.begin(), impl_->all_entries.end(),
                       [network](const auto& e) { return e->network == network; }),
        impl_->all_entries.end());
    if (!removed.empty())
    {
        ++impl_->revision;
    }
    if (out_revision != nullptr)
    {
        *out_revision = impl_->revision;
    }
    return removed;
}

std::vector<std::string> CodecRegistry::clear_all(std::uint64_t* out_revision)
{
    std::unique_lock lock(mutex_);
    std::vector<std::string> removed;
    removed.reserve(impl_->sources.size());
    for (const auto& s : impl_->sources)
    {
        removed.push_back(s.id);
    }
    impl_->sources.clear();
    impl_->source_ids.clear();
    impl_->by_network.clear();
    impl_->all_entries.clear();
    if (!removed.empty())
    {
        ++impl_->revision;
    }
    if (out_revision != nullptr)
    {
        *out_revision = impl_->revision;
    }
    return removed;
}

std::uint64_t CodecRegistry::revision() const noexcept
{
    std::shared_lock lock(mutex_);
    return impl_->revision;
}

std::vector<SourceSummary> CodecRegistry::list_sources(std::optional<std::string_view> network,
                                                       std::uint64_t* out_revision) const
{
    std::shared_lock lock(mutex_);
    if (out_revision != nullptr)
    {
        *out_revision = impl_->revision;
    }
    if (!network)
    {
        return impl_->sources;
    }
    std::vector<SourceSummary> out;
    for (const auto& s : impl_->sources)
    {
        if (s.network == *network)
        {
            out.push_back(s);
        }
    }
    return out;
}

std::vector<RegisteredMessageInfo> CodecRegistry::list_messages(std::optional<std::string_view> network) const
{
    std::shared_lock lock(mutex_);
    std::vector<RegisteredMessageInfo> out;
    if (!network)
    {
        out.reserve(impl_->all_entries.size());
        for (const auto& entry : impl_->all_entries)
        {
            out.push_back(to_message_info(*entry));
        }
        return out;
    }
    const auto net_it = impl_->by_network.find(std::string(*network));
    if (net_it == impl_->by_network.end())
    {
        return out;
    }
    out.reserve(net_it->second.entries.size());
    for (const auto& entry : net_it->second.entries)
    {
        out.push_back(to_message_info(*entry));
    }
    return out;
}

std::vector<RegisteredMessageInfo> CodecRegistry::find_messages_by_name(std::string_view network,
                                                                        std::string_view message_name) const
{
    std::shared_lock lock(mutex_);
    std::vector<RegisteredMessageInfo> out;
    const auto net_it = impl_->by_network.find(std::string(network));
    if (net_it == impl_->by_network.end())
    {
        return out;
    }
    const auto name_it = net_it->second.by_name.find(std::string(message_name));
    if (name_it == net_it->second.by_name.end())
    {
        return out;
    }
    out.reserve(name_it->second.size());
    for (const auto& entry : name_it->second)
    {
        out.push_back(to_message_info(*entry));
    }
    return out;
}

DecodeResult CodecRegistry::decode_raw(const RawFrameInput& input) const
{
    DecodeResult res{};
    res.kind = MatchKind::Raw;
    res.network = std::string(input.network);
    res.payload_length = static_cast<std::uint32_t>(input.data.size());

    std::shared_lock lock(mutex_);
    res.codec_revision = impl_->revision;
    const auto net_it = impl_->by_network.find(res.network);
    const std::vector<std::shared_ptr<const RegisteredEntry>>* bucket = nullptr;
    if (net_it != impl_->by_network.end())
    {
        if (const auto id_it = net_it->second.raw_by_key.find(make_raw_key(input.extended, input.can_id));
            id_it != net_it->second.raw_by_key.end())
        {
            bucket = &id_it->second;
        }
    }

    if (input.rtr)
    {
        res.status = DecodeStatus::RtrFrame;
        res.reason = "RTR frame carries no payload";
        if (bucket && bucket->size() == 1 && !(*bucket)[0]->def.selector)
        {
            const auto& entry = *(*bucket)[0];
            res.matched = true;
            res.source_id = entry.source_id;
            res.filename = entry.filename;
            res.definition = detail::make_definition_info(entry.def);
            res.expected_length = entry.def.length;
        }
        return res;
    }

    if (!bucket)
    {
        res.status = DecodeStatus::Unmatched;
        return res;
    }
    decode_from_candidates(*bucket, input.data, res);
    return res;
}

DecodeResult CodecRegistry::decode_j1939(const J1939MessageInput& input) const
{
    DecodeResult res{};
    res.kind = MatchKind::J1939;
    res.network = std::string(input.network);
    res.transfer_status = input.transfer_status;
    res.payload_length = static_cast<std::uint32_t>(input.data.size());
    res.expected_length = input.expected_length;

    std::shared_lock lock(mutex_);
    res.codec_revision = impl_->revision;
    if (!input.has_pgn)
    {
        res.status = DecodeStatus::TransferIncomplete;
        res.reason = "J1939 transfer has no known original PGN (" + std::string(to_string(input.transfer_status)) + ")";
        return res;
    }
    std::vector<std::shared_ptr<const RegisteredEntry>> matching;
    if (const auto net_it = impl_->by_network.find(res.network); net_it != impl_->by_network.end())
    {
        if (const auto pgn_it = net_it->second.j1939_by_pgn.find(input.pgn);
            pgn_it != net_it->second.j1939_by_pgn.end())
        {
            for (const auto& entry : pgn_it->second)
            {
                if (entry->def.sa && *entry->def.sa != input.sa)
                {
                    continue;
                }
                if (entry->def.da && (!input.da || *entry->def.da != *input.da))
                {
                    continue;
                }
                matching.push_back(entry);
            }
        }
    }

    if (input.transfer_status != TransferStatus::Complete)
    {
        res.status = DecodeStatus::TransferIncomplete;
        res.reason = "J1939 transfer is not complete (" + std::string(to_string(input.transfer_status)) + ")";
        if (matching.size() == 1 && !matching[0]->def.selector)
        {
            const auto& entry = *matching[0];
            res.matched = true;
            res.source_id = entry.source_id;
            res.filename = entry.filename;
            res.definition = detail::make_definition_info(entry.def);
            if (!res.expected_length)
            {
                res.expected_length = entry.def.length;
            }
        }
        return res;
    }

    decode_from_candidates(matching, input.data, res);
    return res;
}

RowBatchResult CodecRegistry::decode_row_summaries(std::span<const RowBatchInput> inputs,
                                                   std::size_t max_signals) const
{
    const std::size_t capped_max_signals = std::clamp<std::size_t>(max_signals, 1, 64);
    std::shared_lock lock(mutex_);
    RowBatchResult out{};
    out.codec_revision = impl_->revision;
    out.items.reserve(inputs.size());

    std::vector<std::shared_ptr<const RegisteredEntry>> j1939_matching;
    for (const auto& in : inputs)
    {
        RowDecodeSummary row{};
        const auto net_it = impl_->by_network.find(std::string(in.network));
        if (in.kind == MatchKind::Raw)
        {
            const std::vector<std::shared_ptr<const RegisteredEntry>>* bucket = nullptr;
            if (net_it != impl_->by_network.end())
            {
                if (const auto id_it = net_it->second.raw_by_key.find(make_raw_key(in.extended, in.can_id_or_pgn));
                    id_it != net_it->second.raw_by_key.end())
                {
                    bucket = &id_it->second;
                }
            }
            if (in.rtr)
            {
                row.status = DecodeStatus::RtrFrame;
                if (bucket && bucket->size() == 1 && !(*bucket)[0]->def.selector)
                {
                    row.source_id = (*bucket)[0]->source_id;
                    row.message_name = (*bucket)[0]->def.name;
                    row.total_signals = static_cast<std::uint32_t>((*bucket)[0]->def.signals.size());
                }
            }
            else if (bucket)
            {
                decode_summary_from_candidates(*bucket, in.data, capped_max_signals, row);
            }
        }
        else
        {
            row.transfer_status = in.transfer_status;
            if (!in.has_pgn)
            {
                row.status = DecodeStatus::TransferIncomplete;
            }
            else
            {
                j1939_matching.clear();
                if (net_it != impl_->by_network.end())
                {
                    if (const auto pgn_it = net_it->second.j1939_by_pgn.find(in.can_id_or_pgn);
                        pgn_it != net_it->second.j1939_by_pgn.end())
                    {
                        for (const auto& entry : pgn_it->second)
                        {
                            if (entry->def.sa && *entry->def.sa != in.sa)
                            {
                                continue;
                            }
                            if (entry->def.da && (!in.da || *entry->def.da != *in.da))
                            {
                                continue;
                            }
                            j1939_matching.push_back(entry);
                        }
                    }
                }
                if (in.transfer_status != TransferStatus::Complete)
                {
                    // Security/correctness invariant: non-Complete J1939 transfers NEVER decode physical values.
                    row.status = DecodeStatus::TransferIncomplete;
                    if (j1939_matching.size() == 1 && !j1939_matching[0]->def.selector)
                    {
                        row.source_id = j1939_matching[0]->source_id;
                        row.message_name = j1939_matching[0]->def.name;
                    }
                }
                else
                {
                    decode_summary_from_candidates(j1939_matching, in.data, capped_max_signals, row);
                }
            }
        }
        out.items.push_back(std::move(row));
    }
    return out;
}

} // namespace vehicle_sil::can_codec
