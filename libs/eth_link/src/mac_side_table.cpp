// SPDX-License-Identifier: MIT
#include "vehicle_sil/eth_link/mac_side_table.hpp"

#include <algorithm>
#include <stdexcept>
#include <string>
#include <utility>

namespace vehicle_sil::eth_link {
namespace {

std::size_t slot_count_for(std::size_t capacity)
{
    std::size_t count = 2;
    while (count < 2 * capacity)
    {
        count *= 2;
    }
    return count;
}

/// Spreads the 48 bits of an address over the index bits (the low bytes of MAC addresses of
/// one vendor differ, the high bytes do not).
std::uint64_t mix(std::uint64_t key) noexcept
{
    key ^= key >> 29;
    key *= 0xBF58'476D'1CE4'E5B9u;
    key ^= key >> 32;
    return key;
}

} // namespace

MacSideTable::MacSideTable(std::size_t capacity, Clock::duration max_age, std::function<Clock::time_point()> now) :
  capacity_(capacity), max_age_(max_age), now_(std::move(now))
{
    if (capacity == 0 || capacity > kMaxCapacity)
    {
        throw std::invalid_argument("MacSideTable: capacity must be between 1 and " + std::to_string(kMaxCapacity) +
                                    ", got " + std::to_string(capacity));
    }
    if (max_age <= Clock::duration::zero() || !now_)
    {
        throw std::invalid_argument("MacSideTable requires a positive maximum age and a clock");
    }
    slots_.resize(slot_count_for(capacity));
}

std::size_t MacSideTable::home_of(std::uint64_t key) const noexcept
{
    return static_cast<std::size_t>(mix(key)) & (slots_.size() - 1);
}

std::size_t MacSideTable::find_index(std::uint64_t key) const noexcept
{
    const std::size_t mask = slots_.size() - 1;
    std::size_t index = home_of(key);
    // Linear probing ends: at most capacity_ slots are used, fewer than half of them.
    while (slots_[index].used && slots_[index].key != key)
    {
        index = (index + 1) & mask;
    }
    return index;
}

std::size_t MacSideTable::find_unexpired(std::uint64_t key, Clock::time_point now) noexcept
{
    const auto index = find_index(key);
    if (slots_[index].used && slots_[index].expiry <= now)
    {
        erase(index);
        return find_index(key);
    }
    return index;
}

void MacSideTable::erase(std::size_t index) noexcept
{
    const std::size_t mask = slots_.size() - 1;
    std::size_t hole = index;
    for (std::size_t next = (hole + 1) & mask; slots_[next].used; next = (next + 1) & mask)
    {
        // The entry at `next` may move into the hole unless its home lies cyclically in (hole, next].
        const std::size_t home = home_of(slots_[next].key);
        const bool stays = hole <= next ? (hole < home && home <= next) : (hole < home || home <= next);
        if (!stays)
        {
            slots_[hole] = slots_[next];
            hole = next;
        }
    }
    slots_[hole] = Slot{};
    --size_;
}

void MacSideTable::prune_if_due(Clock::time_point now) noexcept
{
    if (now < next_expiry_)
    {
        return;
    }
    next_expiry_ = Clock::time_point::max();
    for (std::size_t i = 0; i < slots_.size(); ++i)
    {
        // erase() can move another expired member of the probe chain into this slot.
        while (slots_[i].used && slots_[i].expiry <= now)
        {
            erase(i);
        }
        if (slots_[i].used)
        {
            next_expiry_ = std::min(next_expiry_, slots_[i].expiry);
        }
    }
}

bool MacSideTable::insert(std::uint64_t key, Side side, Clock::time_point expiry, Clock::time_point now,
                          bool& table_full_now) noexcept
{
    if (size_ >= capacity_)
    {
        prune_if_due(now);
    }
    if (size_ >= capacity_ && (side == Side::SilKit || side == Side::Both))
    {
        // The SIL Kit side first: give it the place of the oldest address on the outside.
        std::size_t oldest = slots_.size();
        for (std::size_t i = 0; i < slots_.size(); ++i)
        {
            if (slots_[i].used && (slots_[i].side == Side::External || slots_[i].side == Side::Host) &&
                (oldest == slots_.size() || slots_[i].last_seen < slots_[oldest].last_seen))
            {
                oldest = i;
            }
        }
        if (oldest != slots_.size())
        {
            erase(oldest);
        }
    }
    if (size_ >= capacity_)
    {
        table_full_now = !reported_full_;
        reported_full_ = true;
        return false;
    }
    slots_[find_index(key)] = Slot{key, next_seen_++, expiry, true, side};
    next_expiry_ = std::min(next_expiry_, expiry);
    ++size_;
    return true;
}

MacSideTable::Result<MacSideTable::FromSilKit> MacSideTable::on_silkit_source(const MacAddress& source)
{
    if (source.is_group() || source.value() == 0)
    {
        return {FromSilKit::Forward};
    }
    const auto key = source.value();
    const std::lock_guard lock(mutex_);
    const auto now = now_();
    auto& slot = slots_[find_unexpired(key, now)];
    if (!slot.used)
    {
        Result<FromSilKit> result{FromSilKit::Forward};
        result.not_learned = !insert(key, Side::SilKit, now + max_age_, now, result.table_full);
        return result;
    }
    switch (slot.side)
    {
    case Side::SilKit:
        if (slot.expiry != Clock::time_point::max())
        {
            slot.last_seen = next_seen_++;
            slot.expiry = now + max_age_;
        }
        return {FromSilKit::Forward};
    case Side::External:
    case Side::Host:
    {
        const auto previous = slot.side;
        slot.side = Side::Both;
        slot.expiry = Clock::time_point::max();
        return {FromSilKit::NewConflict, false, false, previous};
    }
    case Side::Both: break;
    }
    return {FromSilKit::Blocked};
}

MacSideTable::Result<MacSideTable::FromExternal> MacSideTable::on_external_source(const MacAddress& source, bool learn,
                                                                                  Side side, std::optional<bool> echoes)
{
    if (source.is_group() || source.value() == 0)
    {
        return {FromExternal::Forward};
    }
    const auto key = source.value();
    const std::lock_guard lock(mutex_);
    const auto now = now_();
    auto& slot = slots_[find_unexpired(key, now)];
    if (!slot.used)
    {
        Result<FromExternal> result{FromExternal::Forward};
        if (learn)
        {
            result.not_learned = !insert(key, side, now + max_age_, now, result.table_full);
        }
        return result;
    }
    if (slot.side == side)
    {
        if (learn)
        {
            slot.last_seen = next_seen_++;
            slot.expiry = now + max_age_;
        }
        return {FromExternal::Forward};
    }
    if (slot.side == Side::Both)
    {
        return {FromExternal::Blocked};
    }
    if (slot.side == Side::SilKit && echoes.value_or(true))
    {
        return {FromExternal::SilKitSide};
    }
    const auto previous = slot.side;
    slot.side = Side::Both;
    slot.expiry = Clock::time_point::max();
    return {FromExternal::NewConflict, false, false, previous};
}

bool MacSideTable::add_silkit_address(const MacAddress& address)
{
    if (address.is_group() || address.value() == 0)
    {
        return false;
    }
    const auto key = address.value();
    const std::lock_guard lock(mutex_);
    const auto now = now_();
    auto& slot = slots_[find_unexpired(key, now)];
    if (slot.used)
    {
        if (slot.side == Side::External || slot.side == Side::Host)
        {
            slot.side = Side::Both;
        }
        slot.expiry = Clock::time_point::max();
        return true;
    }
    bool full = false;
    return insert(key, Side::SilKit, Clock::time_point::max(), now, full);
}

bool MacSideTable::mark_both_sides(const MacAddress& address)
{
    const auto key = address.value();
    const std::lock_guard lock(mutex_);
    const auto now = now_();
    auto& slot = slots_[find_unexpired(key, now)];
    if (slot.used)
    {
        const bool before = slot.side == Side::Both;
        slot.side = Side::Both;
        slot.expiry = Clock::time_point::max();
        return !before;
    }
    bool full = false;
    (void)insert(key, Side::Both, Clock::time_point::max(), now, full);
    return true;
}

std::optional<MacSideTable::Side> MacSideTable::side_of(const MacAddress& address) const
{
    const std::lock_guard lock(mutex_);
    const auto& slot = slots_[find_index(address.value())];
    if (!slot.used || slot.expiry <= now_())
    {
        return std::nullopt;
    }
    return slot.side;
}

std::size_t MacSideTable::size() const
{
    const std::lock_guard lock(mutex_);
    const auto now = now_();
    if (now < next_expiry_)
    {
        return size_;
    }
    return static_cast<std::size_t>(std::count_if(slots_.begin(), slots_.end(), [now](const Slot& slot) {
        return slot.used && slot.expiry > now;
    }));
}

void MacSideTable::clear()
{
    const std::lock_guard lock(mutex_);
    std::fill(slots_.begin(), slots_.end(), Slot{});
    size_ = 0;
    next_seen_ = 0;
    next_expiry_ = Clock::time_point::max();
    reported_full_ = false;
}

} // namespace vehicle_sil::eth_link
