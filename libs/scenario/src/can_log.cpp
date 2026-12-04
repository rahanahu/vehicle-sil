// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/can_log.hpp"

#include "vehicle_sil/scenario/timeline.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <vector>

namespace vehicle_sil::scenario {

namespace {

constexpr SimTime from_ns(std::int64_t ns) noexcept
{
    return SimTime{SimDuration{ns}};
}

} // namespace

void populate_timeline_preview(const can_log::CanRingLog& ring, TimelineRecord& record,
                               std::optional<can_log::CanCutoff> cutoff)
{
    if (!record.can_enabled())
    {
        return;
    }
    const can_log::CanRingSnapshot snap = ring.snapshot(cutoff);
    const std::size_t net_count = snap.network_summaries.size();

    // Record ring-eviction & untimed drops first.
    for (const can_log::CanNetworkSummary& ns : snap.network_summaries)
    {
        if (ns.dropped_frames > 0)
        {
            record.note_can_dropped(ns.name, ns.dropped_frames,
                                    ns.dropped_from_ns ? std::optional<SimTime>(from_ns(*ns.dropped_from_ns))
                                                       : std::nullopt);
        }
        if (ns.untimed_dropped > 0)
        {
            record.note_untimed_can_dropped(ns.name, ns.untimed_dropped);
        }
    }

    // Stream retained chunks in order; if there are many more frames than TimelineLimits allows,
    // skip whole older chunks that cannot survive the per-network/total JSON preview cap and account
    // for them honestly via note_can_dropped().
    const std::size_t max_keep_total = record.limits().can_frames_total;
    const std::size_t max_keep_per_net = record.limits().can_frames_per_network;
    std::size_t start_ci = 0;
    if (max_keep_total > 0 && max_keep_per_net > 0 && snap.chunks.size() > 1)
    {
        // Only skip a prefix chunk if every network present in it already has >= max_keep_per_net
        // newer frames in subsequent chunks.
        std::vector<std::uint64_t> newer_per_net(net_count, 0);
        start_ci = snap.chunks.size();
        for (std::size_t idx = snap.chunks.size(); idx > 0; --idx)
        {
            const std::size_t ci = idx - 1;
            const auto& c = snap.chunks[ci];
            bool needed = false;
            for (std::size_t n = 0; n < c->net_counts.size() && n < newer_per_net.size(); ++n)
            {
                if (c->net_counts[n] > 0 && newer_per_net[n] < max_keep_per_net)
                {
                    needed = true;
                }
            }
            if (needed)
            {
                start_ci = ci;
            }
            for (std::size_t n = 0; n < c->net_counts.size() && n < newer_per_net.size(); ++n)
            {
                newer_per_net[n] += c->net_counts[n];
            }
        }
        for (std::size_t ci = 0; ci < start_ci; ++ci)
        {
            const auto& c = snap.chunks[ci];
            for (std::size_t n = 0; n < c->net_counts.size() && n < net_count; ++n)
            {
                if (c->net_counts[n] > 0)
                {
                    record.note_can_dropped(snap.network_summaries[n].name, c->net_counts[n],
                                            from_ns(c->net_min_at_ns[n]));
                }
            }
        }
    }

    for (std::size_t ci = start_ci; ci < snap.chunks.size(); ++ci)
    {
        const auto& chunk = snap.chunks[ci];
        std::size_t off = 0;
        for (std::uint32_t r = 0; r < chunk->header.frame_count; ++r)
        {
            const std::uint64_t seq = chunk->header.first_seq + r;
            can_log::CanFrameRecord rec{};
            std::size_t next_off = 0;
            if (!can_log::decode_can_record_at(chunk->payload, off, seq, rec, next_off))
            {
                break;
            }
            off = next_off;
            if (rec.net_idx < net_count)
            {
                record.can_frame(snap.network_summaries[rec.net_idx].name, from_ns(rec.at_ns), rec.id, rec.extended(),
                                 rec.rtr(), rec.fd(), rec.dlc,
                                 std::span<const std::uint8_t>(rec.data.data(), rec.data_len));
            }
        }
    }
}

} // namespace vehicle_sil::scenario
