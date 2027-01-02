// SPDX-License-Identifier: MIT
#include "vehicle_sil/ethernet_bridge/ethernet_bridge.hpp"

#include <silkit/services/ethernet/IEthernetController.hpp>

#include <algorithm>
#include <array>
#include <exception>
#include <utility>

namespace vehicle_sil::ethernet_bridge {
namespace {

namespace ethernet = SilKit::Services::Ethernet;
using eth_link::FrameVerdict;
using eth_link::LinkEventKind;
using eth_link::LinkState;
using eth_link::MacSideTable;
using eth_link::TransmitResult;

/// Every status but Transmitted: the acknowledgements the bridge counts as failures.
/// Said once at the start when nothing can tell the bridge's own frames that the link gives back.
constexpr std::string_view kEchoWithoutMacGuardWarning =
    "the MAC guard is off (--no-mac-guard) and this external link gives the bridge's own transmissions back to it: "
    "every frame the bridge sends out comes back and is passed into SIL Kit again (counted in ext_to_silkit), so its "
    "sender receives its own frame and every other participant receives it twice. A network stack that looks for "
    "its own address in use by others then finds it. Run without --no-mac-guard unless this is what you want.";

/// Said once when, without the MAC guard, a frame like the one just sent out comes from a link
/// that says it does not give the bridge's own transmissions back.
constexpr std::string_view kSentFrameCameBackWarning =
    "a frame like the one the bridge had just sent out (the same length and first bytes) came from the external "
    "link, and with the MAC guard off (--no-mac-guard) it was passed into SIL Kit again (counted in ext_to_silkit). "
    "A second bridge or a device outside sends the frames back, or the external link gives the bridge's own "
    "transmissions back although it says it does not: with --backend npcap, install the current Npcap or try "
    "another adapter, and report it to vehicle-sil if it stays. Run without --no-mac-guard to have such frames "
    "dropped and their addresses named. This is said once.";

/// Said after the conflict of an address of the SIL Kit side seen outside: the one case a link
/// that returns the bridge's own transmissions against its word looks like.
constexpr std::string_view kConflictMayBeOwnFrames =
    " If there is no second bridge and no other device with this address, the external link gives the bridge's own "
    "transmissions back although it says it does not: with --backend npcap, install the current Npcap or try "
    "another adapter, and report it to vehicle-sil if it stays.";

std::string_view port_name(MacSideTable::Side side) noexcept
{
    switch (side)
    {
    case MacSideTable::Side::SilKit: return "SIL Kit";
    case MacSideTable::Side::External: return "the external link";
    case MacSideTable::Side::Host: return "the host link";
    case MacSideTable::Side::Both: return "multiple links";
    }
    return "unknown link";
}

/// What the bridge keeps of the last frame it sent out: its length and its first bytes, as one
/// number that is never 0.
std::uint64_t mark_of(std::span<const std::uint8_t> frame) noexcept
{
    constexpr std::size_t kMarkedBytes = 64;
    std::uint64_t hash = 14695981039346656037ULL ^ frame.size(); // FNV-1a
    for (const std::uint8_t byte : frame.first(std::min(frame.size(), kMarkedBytes)))
    {
        hash = (hash ^ byte) * 1099511628211ULL;
    }
    return hash | 1U;
}

constexpr ethernet::EthernetTransmitStatusMask kFailedTransmissions =
    SilKit_EthernetTransmitStatus_ControllerInactive | SilKit_EthernetTransmitStatus_LinkDown |
    SilKit_EthernetTransmitStatus_Dropped | SilKit_EthernetTransmitStatus_InvalidFrameFormat;

std::string_view describe_status(ethernet::EthernetTransmitStatus status) noexcept
{
    switch (status)
    {
    case ethernet::EthernetTransmitStatus::Transmitted: return "transmitted";
    case ethernet::EthernetTransmitStatus::ControllerInactive: return "the controller is not active";
    case ethernet::EthernetTransmitStatus::LinkDown: return "the link is down";
    case ethernet::EthernetTransmitStatus::Dropped: return "the transmit queue is full";
    case ethernet::EthernetTransmitStatus::InvalidFrameFormat: return "the frame format is invalid";
    }
    return "unknown status";
}

using ProblemDeltas = std::array<std::pair<const char*, std::uint64_t>, 9>;

ProblemDeltas problem_deltas(const EthernetBridgeStatistics& b, const EthernetBridgeStatistics& n) noexcept
{
    return {{
        {"loop_suspected", n.loop_suspected - b.loop_suspected},
        {"mac_unguarded", n.mac_unguarded - b.mac_unguarded},
        {"oversize", n.oversize - b.oversize},
        {"malformed", n.malformed - b.malformed},
        {"ext_overruns", n.ext_overruns - b.ext_overruns},
        {"ext_queue_full", n.ext_queue_full - b.ext_queue_full},
        {"ext_tx_failures", n.ext_tx_failures - b.ext_tx_failures},
        {"silkit_tx_failures", n.silkit_tx_failures - b.silkit_tx_failures},
        {"ext_checksum_incomplete", n.ext_checksum_incomplete - b.ext_checksum_incomplete},
    }};
}

} // namespace

std::string format_statistics(const EthernetBridgeStatistics& s)
{
    const std::pair<const char*, std::uint64_t> fields[] = {
        {"silkit_to_ext", s.silkit_to_ext},
        {"ext_to_silkit", s.ext_to_silkit},
        {"ext_from_devices", s.ext_from_devices},
        {"own_tx_dropped", s.own_tx_dropped},
        {"loop_suspected", s.loop_suspected},
        {"mac_unguarded", s.mac_unguarded},
        {"filtered_to_ext", s.filtered_to_ext},
        {"filtered_from_ext", s.filtered_from_ext},
        {"oversize", s.oversize},
        {"malformed", s.malformed},
        {"ext_overruns", s.ext_overruns},
        {"ext_queue_full", s.ext_queue_full},
        {"ext_tx_failures", s.ext_tx_failures},
        {"silkit_tx_failures", s.silkit_tx_failures},
        {"ext_checksum_incomplete", s.ext_checksum_incomplete},
    };
    std::string line = "stats";
    for (const auto& [key, value] : fields)
    {
        line.append(" ").append(key).append("=").append(std::to_string(value));
    }
    return line;
}

bool problems_grew(const EthernetBridgeStatistics& before, const EthernetBridgeStatistics& now) noexcept
{
    for (const auto& [key, delta] : problem_deltas(before, now))
    {
        if (delta != 0)
        {
            return true;
        }
    }
    return false;
}

std::string_view link_line_value(eth_link::LinkState state) noexcept
{
    switch (state)
    {
    case LinkState::Up: return "up";
    case LinkState::Down: return "down";
    case LinkState::Unknown: break;
    }
    return "unknown";
}

std::optional<std::string> format_health_change(const EthernetBridgeHealth& before, const EthernetBridgeHealth& now,
                                                std::string_view interface_name, bool problems_before)
{
    std::string changes;
    for (const auto& [key, delta] : problem_deltas(before.statistics, now.statistics))
    {
        if (delta != 0)
        {
            changes.append(changes.empty() ? "; since the last report: " : ", ")
                .append(key)
                .append(" +")
                .append(std::to_string(delta));
        }
    }
    const auto from = before.link_state;
    const auto to = now.link_state;
    const bool firstHealthyReport = from == LinkState::Unknown && to == LinkState::Up;
    const std::string line = "interface " + std::string(interface_name) + ": " + std::string(eth_link::to_string(to));
    if (!changes.empty() || (from != to && !firstHealthyReport))
    {
        return line + changes;
    }
    if (problems_before)
    {
        return line + "; no new problems since the last report";
    }
    return std::nullopt;
}

EthernetBridge::EthernetBridge(ethernet::IEthernetController& silkit, eth_link::ExternalLink& external,
                               EthernetBridgeOptions options) :
  EthernetBridge(silkit, EthernetBridgeLinks{&external}, std::move(options))
{
}

EthernetBridge::EthernetBridge(ethernet::IEthernetController& silkit, EthernetBridgeLinks links,
                               EthernetBridgeOptions options) :
  silkit_(silkit),
  ports_{ExternalPort{links.physical, MacSideTable::Side::External}, ExternalPort{links.host, MacSideTable::Side::Host}},
  filter_(std::move(options.filter)),
  table_(options.mac_guard ? std::make_unique<MacSideTable>(options.mac_table_size) : nullptr)
{
    if (links.physical == links.host)
    {
        throw std::invalid_argument("give at least one external Ethernet link and distinct links for physical and host");
    }
}

EthernetBridge::~EthernetBridge()
{
    stop();
}

void EthernetBridge::start()
{
    const std::lock_guard lock(lifecycle_mutex_);
    if (running_.load())
    {
        return;
    }
    {
        const std::lock_guard errors(error_mutex_);
        for (auto& port : ports_)
        {
            port.state = LinkState::Unknown;
        }
        fault_.reset();
        warnings_.clear();
        named_conflicts_ = 0;
    }
    if (table_)
    {
        table_->clear();
        for (const auto& address : filter_.options().silkit_macs)
        {
            (void)table_->add_silkit_address(address);
        }
    }
    bool activated = false;
    try
    {
        bool anyEchoes = false;
        // Open both links before registering the SIL Kit handlers so they can forward right away.
        for (auto& port : ports_)
        {
            if (!port.link)
            {
                continue;
            }
            port.echoes = port.link->echoes_own_transmissions();
            anyEchoes |= port.echoes;
            port.last_sent_mark.store(0);
            port.sent_frame_came_back.store(false);
            port.started = true;
            port.link->start([this, &port](const eth_link::LinkEvent& event) { on_external_event(port, event); });
            // The receive handlers can use this only after running_ is published.
            port.this_computer = port.link->this_computer_addresses();
        }
        if (ports_[0].link && ports_[1].link && ports_[0].link->device_identity() == ports_[1].link->device_identity())
        {
            throw std::invalid_argument("--interface and --host-interface resolve to the same Ethernet interface");
        }
        if (anyEchoes && !table_)
        {
            warn(std::string(kEchoWithoutMacGuardWarning));
        }
        frame_handler_ = silkit_.AddFrameHandler(
            [this](ethernet::IEthernetController*, const ethernet::EthernetFrameEvent& event) { on_silkit_frame(event); },
            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        transmit_handler_ = silkit_.AddFrameTransmitHandler(
            [this](ethernet::IEthernetController*, const ethernet::EthernetFrameTransmitEvent& event) {
                on_silkit_transmit(event);
            },
            kFailedTransmissions);
        if (communication_ready_)
        {
            // A start after the participant's CommunicationReady (a restart): nothing else will.
            silkit_.Activate();
            activated = true;
            controller_started_.store(true);
        }
        running_.store(true);
    }
    catch (...)
    {
        teardown(activated);
        throw;
    }
}

void EthernetBridge::start_controller() noexcept
{
    const std::lock_guard lock(lifecycle_mutex_);
    communication_ready_ = true;
    if (!running_.load() || controller_started_.load())
    {
        return; // not running: start() activates the controller
    }
    try
    {
        silkit_.Activate();
        controller_started_.store(true);
    }
    catch (const std::exception& e)
    {
        // Nothing can go to SIL Kit: a fault, so that the caller stops.
        std::string why = std::string("activating the SIL Kit Ethernet controller failed: ") + e.what();
        const std::lock_guard errors(error_mutex_);
        last_error_ = why;
        fault_ = std::move(why);
    }
}

void EthernetBridge::stop() noexcept
{
    const std::lock_guard lock(lifecycle_mutex_);
    if (running_.exchange(false))
    {
        teardown(controller_started_.exchange(false));
    }
}

void EthernetBridge::teardown(bool silkit_activated) noexcept
{
    // 1. No more SIL Kit -> link traffic: RemoveFrameHandler waits for a running handler.
    try
    {
        if (frame_handler_)
        {
            silkit_.RemoveFrameHandler(*frame_handler_);
            frame_handler_.reset();
        }
    }
    catch (const std::exception& e)
    {
        set_last_error("stopping the SIL Kit side failed: ", e.what());
    }
    // 2. No more link -> SIL Kit traffic: stop() waits for the link's receive handler (and may
    //    report the last overruns).
    for (auto port = ports_.rbegin(); port != ports_.rend(); ++port)
    {
        if (port->started)
        {
            port->link->stop();
            port->started = false;
        }
    }
    // 3. The transmit acknowledgements and the controller last: nothing sends any more.
    try
    {
        if (transmit_handler_)
        {
            silkit_.RemoveFrameTransmitHandler(*transmit_handler_);
            transmit_handler_.reset();
        }
        if (silkit_activated)
        {
            silkit_.Deactivate();
        }
    }
    catch (const std::exception& e)
    {
        set_last_error("stopping the SIL Kit side failed: ", e.what());
    }
}

void EthernetBridge::on_silkit_frame(const ethernet::EthernetFrameEvent& event)
{
    if (!running_.load())
    {
        return;
    }
    const std::span<const std::uint8_t> frame(event.frame.raw.data(), event.frame.raw.size());
    switch (filter_.to_external(frame))
    {
    case FrameVerdict::Pass: break;
    case FrameVerdict::Filtered: filtered_to_ext_.fetch_add(1); return;
    case FrameVerdict::Oversize:
        oversize_.fetch_add(1);
        set_last_error("dropped a frame from SIL Kit longer than the maximum frame length");
        return;
    case FrameVerdict::Malformed:
        malformed_.fetch_add(1);
        set_last_error("dropped a frame from SIL Kit shorter than an Ethernet header");
        return;
    }
    if (table_)
    {
        const auto source = *eth_link::source_of(frame);
        const auto check = table_->on_silkit_source(source);
        if (check.table_full)
        {
            warn_table_full();
        }
        switch (check.outcome)
        {
        case MacSideTable::FromSilKit::Forward: break;
        case MacSideTable::FromSilKit::NewConflict:
            loop_suspected_.fetch_add(1);
            warn_conflict(source, port_name(check.previous_side), "SIL Kit");
            return;
        case MacSideTable::FromSilKit::Blocked: loop_suspected_.fetch_add(1); return;
        }
        if (check.not_learned)
        {
            mac_unguarded_.fetch_add(1);
        }
    }
    const auto destination = destination_side(frame);
    for (auto& port : ports_)
    {
        if (port.link && (!destination || destination == port.side))
        {
            transmit(port, frame);
        }
    }
}

void EthernetBridge::transmit(ExternalPort& port, std::span<const std::uint8_t> frame)
{
    if (!table_ && !port.echoes && !port.sent_frame_came_back.load(std::memory_order_relaxed))
    {
        // Before the frame goes out: it may come back before transmit() returns.
        port.last_sent_mark.store(mark_of(frame), std::memory_order_relaxed);
    }
    TransmitResult result = TransmitResult::Failed;
    try
    {
        result = port.link->transmit(frame);
    }
    catch (const std::exception& e)
    {
        // Breaks the link's contract; not let through into SIL Kit's receive thread.
        ext_tx_failures_.fetch_add(1);
        set_last_error("sending on the external link threw: ", e.what());
        return;
    }
    catch (...)
    {
        ext_tx_failures_.fetch_add(1);
        set_last_error("sending on the external link threw an unknown exception");
        return;
    }
    switch (result)
    {
    case TransmitResult::Ok: port.sent.fetch_add(1); break;
    case TransmitResult::QueueFull:
        ext_queue_full_.fetch_add(1);
        set_last_error("the external link's transmit queue is full, frame dropped");
        break;
    case TransmitResult::Failed:
    {
        ext_tx_failures_.fetch_add(1);
        // A link's own reason for a failed send says where it sent and that it failed ("sending on
        // 'Ethernet 2' failed: ..."): kept as it is. Any other reason (a fault before) gets the context.
        const std::string why = port.link->last_error();
        if (why.starts_with("sending on '"))
        {
            set_last_error(why);
        }
        else
        {
            set_last_error("sending on the external link failed: ", why);
        }
        break;
    }
    }
}

void EthernetBridge::on_silkit_transmit(const ethernet::EthernetFrameTransmitEvent& event)
{
    if (event.status == ethernet::EthernetTransmitStatus::Transmitted)
    {
        return;
    }
    silkit_tx_failures_.fetch_add(1);
    set_last_error("SIL Kit did not transmit a frame from the external link: ", describe_status(event.status));
}

void EthernetBridge::on_external_event(ExternalPort& port, const eth_link::LinkEvent& event)
{
    switch (event.kind)
    {
    case LinkEventKind::Frame: on_external_frame(port, event); return;
    case LinkEventKind::Overrun:
        ext_overruns_.fetch_add(event.count);
        set_last_error("the OS lost frames received on the external link");
        return;
    case LinkEventKind::LinkState:
    {
        const std::lock_guard lock(error_mutex_);
        port.state = event.state;
        return;
    }
    case LinkEventKind::Fault:
    {
        std::string why(event.detail);
        if (why.empty())
        {
            why = "the external link stopped working";
        }
        const std::lock_guard lock(error_mutex_);
        last_error_ = why;
        if (!fault_)
        {
            fault_ = std::move(why);
        }
        return;
    }
    case LinkEventKind::Warning: warn(std::string(event.detail)); return;
    }
}

void EthernetBridge::on_external_frame(ExternalPort& port, const eth_link::LinkEvent& event)
{
    if (!running_.load())
    {
        return;
    }
    const auto frame = event.frame;
    const auto verdict = filter_.from_external(frame);
    switch (verdict)
    {
    case FrameVerdict::Pass:
    case FrameVerdict::Filtered: break; // the bridge's own frames are told apart first
    case FrameVerdict::Oversize:
        oversize_.fetch_add(1);
        set_last_error("dropped a frame from the external link longer than the maximum frame length");
        return;
    case FrameVerdict::Malformed:
        malformed_.fetch_add(1);
        set_last_error("dropped a frame from the external link shorter than an Ethernet header");
        return;
    }
    const auto source = *eth_link::source_of(frame);
    if (table_)
    {
        const auto check = table_->on_external_source(source, verdict == FrameVerdict::Pass, port.side, port.echoes);
        if (check.table_full)
        {
            warn_table_full();
        }
        switch (check.outcome)
        {
        case MacSideTable::FromExternal::Forward: break;
        case MacSideTable::FromExternal::SilKitSide:
            own_tx_dropped_.fetch_add(1);
            return;
        case MacSideTable::FromExternal::NewConflict:
            loop_suspected_.fetch_add(1);
            warn_conflict(source, port_name(check.previous_side), port_name(port.side),
                          check.previous_side == MacSideTable::Side::SilKit ? kConflictMayBeOwnFrames : std::string_view{});
            return;
        case MacSideTable::FromExternal::Blocked: loop_suspected_.fetch_add(1); return;
        }
        if (check.not_learned)
        {
            mac_unguarded_.fetch_add(1);
        }
    }
    // The table above learns from the start(): a bridge that is not ready yet must not send back
    // what another bridge passed in. Before the controller is activated SIL Kit refuses what it is
    // given (ControllerInactive), so the frame goes no further and is not counted below.
    if (!controller_started_.load())
    {
        return;
    }
    // From a device outside: not sent by this computer (as the link tells, or from an address of
    // its adapters), not from the SIL Kit side (the table let it through; without the table, not
    // a --src-mac address). Before the filter: an answer counts even where the filter keeps it
    // out of SIL Kit.
    const bool isThisComputer = port.this_computer &&
                                std::find(port.this_computer->begin(), port.this_computer->end(), source) != port.this_computer->end();
    if (!event.sent_here && !isThisComputer && (table_ || !is_listed_silkit_address(source)))
    {
        port.received_from_devices.fetch_add(1);
    }
    if (verdict == FrameVerdict::Filtered)
    {
        filtered_from_ext_.fetch_add(1);
        return;
    }
    const auto destination = destination_side(frame);
    if (destination && destination != MacSideTable::Side::SilKit)
    {
        return;
    }
    if (!table_ && !port.echoes && !port.sent_frame_came_back.load(std::memory_order_relaxed) &&
        mark_of(frame) == port.last_sent_mark.load(std::memory_order_relaxed) && !port.sent_frame_came_back.exchange(true))
    {
        // Forwarded all the same: without the MAC guard the bridge drops nothing by its origin.
        warn(std::string(kSentFrameCameBackWarning));
    }
    try
    {
        const std::lock_guard lock(silkit_send_mutex_);
        if (!controller_started_.load())
        {
            return;
        }
        // SendFrame copies the bytes: the link's buffer is only valid during this call.
        silkit_.SendFrame(ethernet::EthernetFrame{SilKit::Util::Span<const std::uint8_t>(frame.data(), frame.size())});
        ext_to_silkit_.fetch_add(1);
        if (event.checksum_incomplete)
        {
            // Passed on as it is: whether the receiver minds is the receiver's business. The link
            // has warned (once) and told what to do.
            ext_checksum_incomplete_.fetch_add(1);
        }
    }
    catch (const std::exception& e)
    {
        silkit_tx_failures_.fetch_add(1);
        set_last_error("SIL Kit SendFrame failed: ", e.what());
    }
    catch (...)
    {
        silkit_tx_failures_.fetch_add(1);
        set_last_error("SIL Kit SendFrame failed with an unknown exception");
    }
}

std::optional<MacSideTable::Side> EthernetBridge::destination_side(std::span<const std::uint8_t> frame) const
{
    const auto destination = *eth_link::destination_of(frame);
    // Keep the source guard even for a zero placeholder, but it identifies no destination.
    if (!table_ || destination.is_group() || destination.value() == 0)
    {
        return std::nullopt;
    }
    const auto side = table_->side_of(destination);
    // A conflicted MAC has no learned destination port. Source conflicts are still blocked.
    return side == MacSideTable::Side::Both ? std::nullopt : side;
}

bool EthernetBridge::is_listed_silkit_address(const eth_link::MacAddress& source) const noexcept
{
    const auto& listed = filter_.options().silkit_macs;
    return std::find(listed.begin(), listed.end(), source) != listed.end();
}

const std::optional<std::vector<eth_link::MacAddress>>& EthernetBridge::this_computer_addresses() const noexcept
{
    return (ports_[0].link ? ports_[0] : ports_[1]).this_computer;
}

ExternalDeviceTraffic EthernetBridge::physical_traffic() const noexcept
{
    return {ports_[0].sent.load(), ports_[0].received_from_devices.load()};
}

EthernetBridgeStatistics EthernetBridge::statistics() const noexcept
{
    EthernetBridgeStatistics s;
    for (const auto& port : ports_)
    {
        s.silkit_to_ext += port.sent.load();
        s.ext_from_devices += port.received_from_devices.load();
    }
    s.ext_to_silkit = ext_to_silkit_.load();
    s.own_tx_dropped = own_tx_dropped_.load();
    s.loop_suspected = loop_suspected_.load();
    s.mac_unguarded = mac_unguarded_.load();
    s.filtered_to_ext = filtered_to_ext_.load();
    s.filtered_from_ext = filtered_from_ext_.load();
    s.oversize = oversize_.load();
    s.malformed = malformed_.load();
    s.ext_overruns = ext_overruns_.load();
    s.ext_queue_full = ext_queue_full_.load();
    s.ext_tx_failures = ext_tx_failures_.load();
    s.silkit_tx_failures = silkit_tx_failures_.load();
    s.ext_checksum_incomplete = ext_checksum_incomplete_.load();
    return s;
}

EthernetBridgeHealth EthernetBridge::health() const
{
    EthernetBridgeHealth result;
    result.statistics = statistics();
    const std::lock_guard lock(error_mutex_);
    result.link_state = LinkState::Up;
    for (const auto& port : ports_)
    {
        if (port.link && port.state == LinkState::Down)
        {
            result.link_state = LinkState::Down;
            break;
        }
        if (port.link && port.state == LinkState::Unknown)
        {
            result.link_state = LinkState::Unknown;
        }
    }
    return result;
}

std::optional<std::string> EthernetBridge::fault() const
{
    const std::lock_guard lock(error_mutex_);
    return fault_;
}

std::vector<std::string> EthernetBridge::take_warnings()
{
    const std::lock_guard lock(error_mutex_);
    return std::exchange(warnings_, {});
}

std::string EthernetBridge::last_error() const
{
    const std::lock_guard lock(error_mutex_);
    return last_error_;
}

void EthernetBridge::set_last_error(std::string_view message, std::string_view detail)
{
    // Reuses the buffer: this runs on the receive threads when frames are dropped.
    const std::lock_guard lock(error_mutex_);
    last_error_.assign(message).append(detail);
}

void EthernetBridge::warn(std::string text)
{
    const std::lock_guard lock(error_mutex_);
    warnings_.push_back(std::move(text));
}

void EthernetBridge::warn_conflict(const eth_link::MacAddress& address, std::string_view seen_first,
                                   std::string_view seen_now, std::string_view more)
{
    const std::lock_guard lock(error_mutex_);
    if (named_conflicts_ < kMaxNamedConflicts)
    {
        warnings_.push_back("MAC " + eth_link::to_string(address) + " is on both sides: frames from it came from " +
                            std::string(seen_first) + " and now come from " + std::string(seen_now) +
                            ", so frames from it are dropped both ways (loop_suspected). Run one bridge between "
                            "these networks and give each device its own MAC address, then restart the bridge: "
                            "it keeps dropping them until it restarts." +
                            std::string(more));
    }
    else if (named_conflicts_ == kMaxNamedConflicts)
    {
        warnings_.push_back("more MAC addresses are on both sides than the first " + std::to_string(kMaxNamedConflicts) +
                            " named: frames from them are dropped both ways too (loop_suspected).");
    }
    ++named_conflicts_;
}

void EthernetBridge::warn_table_full()
{
    warn("the MAC table is full (" + std::to_string(table_->capacity()) +
         " addresses): frames from addresses that do not fit are forwarded without the check against loops "
         "(mac_unguarded); addresses of the SIL Kit side take the places of the oldest addresses outside. Raise "
         "--mac-table-size if this many devices are expected.");
}

} // namespace vehicle_sil::ethernet_bridge
