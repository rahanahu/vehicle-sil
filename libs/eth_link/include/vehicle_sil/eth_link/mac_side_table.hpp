// SPDX-License-Identifier: MIT
//
// Which side of an Ethernet bridge each source MAC address was seen on: lets the bridge drop its
// own frames when they come back and notice an address that is on both sides (a second bridge
// between the same networks, or one address used on both), without relying on OS settings
// (no SIL Kit).
#pragma once

#include "vehicle_sil/eth_link/mac_address.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <vector>

namespace vehicle_sil::eth_link {

/// What the table records, applied to the source MAC of every frame the bridge forwards:
///  - a frame from SIL Kit teaches that its source is on the SIL Kit side;
///  - a frame from the outside teaches that its source is on the outside;
///  - a frame from SIL Kit whose source was seen on the outside means the address is on both
///    sides: it is marked so (NewConflict, once), and from then on frames from it are dropped in
///    both directions (Blocked);
///  - a frame from the outside whose source is on the SIL Kit side is reported as SilKitSide. The
///    table cannot tell whether that is the bridge's own frame coming back (some interfaces
///    deliver what was sent on them) or the address on both sides; the caller decides, and marks
///    the address with mark_both_sides() in the second case.
/// Group (broadcast, multicast) source addresses are never learned.
///
/// Fixed capacity, allocated in the constructor. When it is full, an address on the SIL Kit side
/// (or on both) takes the place of the oldest address on the outside; an address on the outside
/// is not learned. A frame whose address could not be learned reports not_learned, and the first
/// time that happens also table_full. Dynamic entries expire after five minutes without source
/// traffic by default. Configured addresses and conflicts stay until clear(). Thread safe.
class MacSideTable
{
public:
    static constexpr std::size_t kDefaultCapacity = 1024;
    static constexpr std::size_t kMaxCapacity = 65536;
    static constexpr std::chrono::minutes kDefaultMaxAge{5};
    using Clock = std::chrono::steady_clock;

    enum class Side : std::uint8_t
    {
        SilKit,
        External,
        Host,
        Both,
    };

    enum class FromSilKit
    {
        Forward,
        NewConflict, ///< the address was on the outside and is now on both sides: drop, warn
        Blocked,     ///< the address is on both sides: drop
    };

    enum class FromExternal
    {
        Forward,
        SilKitSide, ///< the address is on the SIL Kit side: the bridge's own frame, or a conflict
        NewConflict, ///< the address was on another port and is now blocked
        Blocked,    ///< the address is on both sides: drop
    };

    template <typename Outcome>
    struct Result
    {
        Outcome outcome;
        /// The address had to be learned but did not fit.
        bool not_learned = false;
        /// true the first time an address did not fit.
        bool table_full = false;
        /// The port where the address was learned, when a conflict was detected.
        Side previous_side = Side::SilKit;
    };

    /// Throws std::invalid_argument for an invalid capacity or nonpositive age.
    explicit MacSideTable(std::size_t capacity = kDefaultCapacity, Clock::duration max_age = kDefaultMaxAge,
                          std::function<Clock::time_point()> now = Clock::now);

    /// A frame from SIL Kit with this source passed the filter and is about to go out.
    [[nodiscard]] Result<FromSilKit> on_silkit_source(const MacAddress& source);
    /// A frame from the outside with this source. `learn`: the frame passed the filter, so its
    /// source is learned as on the outside (a filtered frame only checks the side).
    /// A source from another external port conflicts. For a SIL Kit source, `echoes` tells whether
    /// the port may have returned the bridge's frame. Without it, the caller decides (SilKitSide).
    [[nodiscard]] Result<FromExternal> on_external_source(const MacAddress& source, bool learn, Side side = Side::External,
                                                         std::optional<bool> echoes = std::nullopt);
    /// Learns `address` as on the SIL Kit side before any frame (an address the user named).
    /// false if it does not fit. Group addresses are not learned.
    bool add_silkit_address(const MacAddress& address);
    /// Marks `address` as on both sides. true if it was not on both sides before.
    bool mark_both_sides(const MacAddress& address);

    [[nodiscard]] std::optional<Side> side_of(const MacAddress& address) const;
    /// How many addresses are learned.
    [[nodiscard]] std::size_t size() const;
    [[nodiscard]] std::size_t capacity() const noexcept { return capacity_; }
    void clear();

private:
    struct Slot
    {
        std::uint64_t key = 0;
        std::uint64_t last_seen = 0; ///< breaks ties when the clock tick covers multiple frames
        Clock::time_point expiry{};
        bool used = false;
        Side side = Side::SilKit;
    };

    [[nodiscard]] std::size_t home_of(std::uint64_t key) const noexcept;
    /// The index of the slot holding `key`, or of the empty slot where it would go.
    [[nodiscard]] std::size_t find_index(std::uint64_t key) const noexcept;
    [[nodiscard]] std::size_t find_unexpired(std::uint64_t key, Clock::time_point now) noexcept;
    /// Learns `key` on `side`; when full, an address on the SIL Kit side or on both takes the
    /// place of the oldest one on the outside. false (and table_full_now, once) if it does not fit.
    bool insert(std::uint64_t key, Side side, Clock::time_point expiry, Clock::time_point now, bool& table_full_now) noexcept;
    void prune_if_due(Clock::time_point now) noexcept;
    /// Removes the entry in slot `index` (linear probing: moves the entries after it back).
    void erase(std::size_t index) noexcept;

    std::size_t capacity_;
    Clock::duration max_age_;
    std::function<Clock::time_point()> now_;
    mutable std::mutex mutex_;
    std::vector<Slot> slots_; // a power of two, at least twice the capacity, so never all used
    std::size_t size_ = 0;
    std::uint64_t next_seen_ = 0;
    Clock::time_point next_expiry_ = Clock::time_point::max();
    bool reported_full_ = false;
};

} // namespace vehicle_sil::eth_link
