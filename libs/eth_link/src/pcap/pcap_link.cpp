// SPDX-License-Identifier: MIT
#include "pcap_link.hpp"

#include "npcap_host.hpp"

#include "vehicle_sil/text/display_width.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <climits>
#include <cstring>
#include <mutex>
#include <optional>
#include <thread>
#include <type_traits>
#include <utility>

namespace vehicle_sil::eth_link::detail {
namespace {

std::vector<PcapDevice> pcap_devices(const PcapLibrary& library, std::span<const PcapConnectionName> connections);

/// The longest the receive thread waits before it looks at the stop request and the counters.
constexpr auto kWaitLimit = std::chrono::milliseconds(100);
/// How often the receive thread reads the library's count of dropped frames and asks the OS
/// about the interface.
constexpr auto kWatchInterval = std::chrono::milliseconds(250);
/// Frames read in a row before the thread looks at the stop request again.
constexpr int kFramesPerWake = 64;
/// Wakes in a row without a frame after which the thread waits a moment before it reads again
/// (a library whose "packets are there" sign stays set must not make the thread spin).
constexpr int kEmptyWakesBeforePause = 8;
constexpr auto kEmptyWakePause = std::chrono::milliseconds(10);
/// Waits that ran out with frames there, while the library's sign has never brought a frame,
/// after which the link warns that the sign does not work (once).
constexpr int kUnsignalledReadsBeforeWarning = 3;
/// The library's read timeout. Not used for waiting (the link reads without blocking); it is set
/// because a capture without one waits forever on some systems.
constexpr int kReadTimeoutMs = 100;
/// The most bytes of a frame the link asks for: one more than the longest frame the bridge may
/// pass (65535), so a longer frame is cut and is still longer than every limit of the frame filter.
constexpr int kSnapshotBytes = 65536;

/// The library's texts may end in a line break or a full stop; the messages add their own.
std::string trimmed(std::string text)
{
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r' || text.back() == ' ' || text.back() == '.'))
    {
        text.pop_back();
    }
    return text;
}

/// Whether `a` and `b` are the same but for the case of ASCII letters (other letters must be the same).
bool same_ignoring_case(std::string_view a, std::string_view b) noexcept
{
    const auto lower = [](char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c - 'A' + 'a') : c; };
    return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), [&](char x, char y) { return lower(x) == lower(y); });
}

std::string_view without_braces(std::string_view text) noexcept
{
    if (text.size() >= 2 && text.front() == '{' && text.back() == '}')
    {
        text.remove_prefix(1);
        text.remove_suffix(1);
    }
    return text;
}

/// The identifier in a pcap device name of Windows ("\Device\NPF_{<this>}"), or empty.
std::string_view identifier_of(std::string_view name) noexcept
{
    const auto open = name.find('{');
    const auto close = name.rfind('}');
    if (open == std::string_view::npos || close == std::string_view::npos || close < open + 2)
    {
        return {};
    }
    return name.substr(open + 1, close - open - 1);
}

const PcapConnectionName* connection_for(std::span<const PcapConnectionName> connections, std::string_view device)
{
    const auto id = identifier_of(device);
    if (id.empty())
    {
        return nullptr;
    }
    const auto connection = std::find_if(connections.begin(), connections.end(), [id](const auto& candidate) {
        return same_ignoring_case(id, without_braces(candidate.id));
    });
    return connection != connections.end() ? &*connection : nullptr;
}

struct HostIdentity
{
    std::string device;
    std::unique_ptr<PcapAddressWatch> watch;
    std::optional<PcapConnectionName> connection{};
    std::optional<std::uint64_t> generation{};
};

void refresh_host_identity(const PcapLibrary& library, HostIdentity& identity) noexcept
{
    // Register the watch before the first read and accept a snapshot only if no notification
    // raced the enumeration. A changing table will be queried again on the next use.
    for (int attempt = 0; attempt < 2; ++attempt)
    {
        const auto generation = identity.watch->generation();
        if (identity.generation == generation)
        {
            return;
        }
        try
        {
            const auto connections = library.connection_names();
            if (identity.watch->generation() != generation)
            {
                continue;
            }
            const auto* connection = connection_for(connections, identity.device);
            if (connection != nullptr && connection->hardware_address && connection->hardware_address->value() != 0 &&
                !connection->hardware_address->is_group())
            {
                identity.connection = *connection;
            }
            else
            {
                identity.connection.reset();
            }
        }
        catch (...)
        {
            identity.connection.reset();
        }
        identity.generation = generation;
        return;
    }
    identity.connection.reset();
    identity.generation.reset();
}

/// A name as it is typed after --interface: in double quotes if it has a blank.
std::string as_typed(const std::string& name)
{
    return name.empty() || name.find(' ') != std::string::npos ? "\"" + name + "\"" : name;
}

std::string state_text(std::uint32_t flags)
{
    std::string text = (flags & kPcapIfUp) != 0 ? "up" : "down";
    if ((flags & kPcapIfConnectionMask) == kPcapIfConnected)
    {
        text += ", connected";
    }
    else if ((flags & kPcapIfConnectionMask) == kPcapIfDisconnected)
    {
        text += ", disconnected";
    }
    if ((flags & kPcapIfWireless) != 0)
    {
        text += ", wireless";
    }
    if ((flags & kPcapIfLoopback) != 0)
    {
        text += ", loopback";
    }
    return text;
}

/// What a line of the list shows after the state: the description, and the pcap name where the
/// line shows the connection name.
std::string more_text(const PcapDevice& device)
{
    std::string more = device.description;
    if (device.name != display_name(device))
    {
        more += (more.empty() ? "" : "; ") + device.name;
    }
    return more;
}

/// Closes a capture that start() could not finish opening.
class OpenGuard
{
public:
    OpenGuard(const PcapApi& api, PcapHandle* handle) noexcept : api_(api), handle_(handle) {}
    ~OpenGuard()
    {
        if (handle_ != nullptr)
        {
            api_.close(handle_);
        }
    }
    OpenGuard(const OpenGuard&) = delete;
    OpenGuard& operator=(const OpenGuard&) = delete;
    PcapHandle* release() noexcept { return std::exchange(handle_, nullptr); }

private:
    const PcapApi& api_;
    PcapHandle* handle_;
};

class PcapLink final : public ExternalLink
{
public:
    PcapLink(std::shared_ptr<PcapLibrary> library, PcapLinkOptions options) :
      library_(std::move(library)),
      api_(library_->api()),
      flavor_(library_->flavor()),
      options_(std::move(options)),
      described_(std::string(backend_name(flavor_)) + " '" + options_.name + "'"),
      identity_(options_.name)
    {
    }
    ~PcapLink() override { stop(); }

    void start(EventHandler handler) override;
    void stop() noexcept override;
    TransmitResult transmit(std::span<const std::uint8_t> frame) override;
    /// libpcap on Linux: the library's socket does not get the frames it sent (held by the test
    /// ethernet_bridge.netns.pcap). Npcap gives a capture its own transmissions unless the
    /// capture asks it not to, which open() does (kPcapOpenNoCaptureLocal).
    [[nodiscard]] bool echoes_own_transmissions() const noexcept override { return false; }
    [[nodiscard]] std::string describe() const override
    {
        const std::lock_guard lock(text_mutex_);
        return described_;
    }
    [[nodiscard]] std::string last_error() const override
    {
        const std::lock_guard lock(text_mutex_);
        return last_error_;
    }
    /// The pcap name of the device start() opened.
    [[nodiscard]] std::string device_identity() const override
    {
        const std::lock_guard lock(text_mutex_);
        return identity_;
    }
    [[nodiscard]] std::optional<bool> promiscuous() const noexcept override
    {
        const int now = promiscuous_.load();
        return now < 0 ? std::nullopt : std::optional<bool>(now != 0);
    }
    /// The addresses of this computer's adapters as start() found them: on Linux those in the
    /// library's list of devices, on Windows those the OS tells (all adapters, also those Npcap
    /// does not offer, such as the vEthernet adapter of a Hyper-V switch a physical one is bound to).
    [[nodiscard]] std::optional<std::vector<MacAddress>> this_computer_addresses() const override
    {
        const std::lock_guard lock(text_mutex_);
        return this_computer_;
    }

private:
    /// Opens `device` for sending and receiving without blocking, in promiscuous mode as
    /// options_.promiscuous says and the adapter allows (sets promiscuous_). Throws LinkError.
    PcapHandle* open(const PcapDevice& device, std::vector<std::string>& warnings);
    /// The two ways to an activated capture; open() goes on from there. Each returns whether the
    /// capture is in promiscuous mode in `promiscuous`.
    PcapHandle* open_created(const PcapDevice& device, std::vector<std::string>& warnings, bool& promiscuous);
    PcapHandle* open_without_own_transmissions(const PcapDevice& device, std::vector<std::string>& warnings,
                                               bool& promiscuous);
    /// pcap_create() to pcap_activate() with promiscuous mode or without. A failure of the
    /// activation is returned in `activated` (with the capture closed and nullptr), not thrown.
    PcapHandle* create_and_activate(const PcapDevice& device, bool promiscuous, int& activated, std::string& why);
    /// Npcap's pcap_open() with promiscuous mode or without: nullptr and the library's text in
    /// `why` if it fails.
    PcapHandle* try_open(const PcapDevice& device, bool promiscuous, std::string& why);
    std::optional<HostIdentity> configure_host_delivery(PcapHandle* handle, const PcapDevice& device,
                                                       std::vector<std::string>& warnings);
    [[nodiscard]] std::optional<int> send_mode_for(std::span<const std::uint8_t> frame) noexcept;
    [[nodiscard]] std::string missing_host_address() const;
    void look_at_host_identity();
    [[nodiscard]] std::string send_error(PcapHandle* handle, int result, int mode) const;
    void run();
    void fault(const std::string& detail);
    void warn(const std::string& detail);
    void report_overruns();
    /// Asks the OS about the interface: reports a change of the link state, and a Fault once the
    /// interface is gone.
    void look_at_interface();
    [[nodiscard]] std::string gone_text() const;
    /// The frames the library dropped since the last call.
    std::uint64_t take_overruns() noexcept;
    void set_last_error(std::string text)
    {
        const std::lock_guard lock(text_mutex_);
        last_error_ = std::move(text);
    }

    const std::shared_ptr<PcapLibrary> library_;
    const PcapApi& api_;
    const PcapFlavor flavor_;
    const PcapLinkOptions options_;

    std::mutex lifecycle_mutex_; // one start() or stop() at a time
    /// Held for every call on the capture (the library does not promise that one capture may be
    /// used from two threads at once) and while it is set or closed. Never held while the handler
    /// runs, and only around calls that do not block.
    std::mutex handle_mutex_;
    PcapHandle* handle_ = nullptr;
    std::optional<HostIdentity> host_identity_; // under handle_mutex_
    bool reported_missing_host_address_ = false; // receive thread only
    unsigned dropped_seen_ = 0; // under handle_mutex_
    std::unique_ptr<PcapWaiter> waiter_;
    std::unique_ptr<PcapInterfaceWatch> watch_;     // receive thread only; may be null
    LinkState reported_state_ = LinkState::Unknown; // receive thread only
    /// What open() set up: 1 promiscuous, 0 not, -1 not opened yet.
    std::atomic<int> promiscuous_{-1};
    std::atomic<bool> faulted_{false};
    EventHandler handler_;
    std::thread thread_;
    std::vector<std::string> start_warnings_; // receive thread only
    std::vector<std::uint8_t> buffer_;        // receive thread only

    mutable std::mutex text_mutex_;
    std::string last_error_;
    std::string described_;
    std::string identity_; ///< device_identity()
    std::optional<std::vector<MacAddress>> this_computer_; // under text_mutex_
};

PcapHandle* PcapLink::try_open(const PcapDevice& device, bool promiscuous, std::string& why)
{
    // Npcap gives a capture the frames the capture itself sent, and only pcap_open() takes the
    // flag against it: a capture made by pcap_create() cannot be told. Without the flag the
    // bridge could not tell its own frames from those of a second bridge on the same adapter.
    // The other settings are the ones create_and_activate() makes, as arguments: the same
    // snapshot length and read timeout, frames at once, promiscuous mode if asked for.
    // pcap_open() tells a failure as a text only, and no warning of the activation.
    const int flags = kPcapOpenNoCaptureLocal | kPcapOpenMaxResponsiveness | (promiscuous ? kPcapOpenPromiscuous : 0);
    char error[kPcapErrorTextBytes] = {};
    PcapHandle* const handle = api_.open(device.name.c_str(), kSnapshotBytes, flags, kReadTimeoutMs, nullptr, error);
    if (handle == nullptr)
    {
        why = trimmed(pcap_text(error));
    }
    return handle;
}

PcapHandle* PcapLink::open_without_own_transmissions(const PcapDevice& device, std::vector<std::string>& warnings,
                                                     bool& promiscuous)
{
    promiscuous = options_.promiscuous != Promiscuous::Off;
    std::string why;
    if (PcapHandle* const handle = try_open(device, promiscuous, why))
    {
        return handle;
    }
    if (options_.promiscuous == Promiscuous::Auto)
    {
        // pcap_open() says no more than a text: a capture that opens without promiscuous mode
        // shows that the adapter refused that mode.
        std::string again;
        if (PcapHandle* const handle = try_open(device, false, again))
        {
            promiscuous = false;
            warnings.push_back(
                promiscuous_refused_warning(display_name(device), why.empty() ? "pcap_open gave no reason" : "pcap_open: " + why));
            return handle;
        }
        throw pcap_open_refused(display_name(device), again, false);
    }
    throw pcap_open_refused(display_name(device), why, promiscuous);
}

PcapHandle* PcapLink::create_and_activate(const PcapDevice& device, bool promiscuous, int& activated, std::string& why)
{
    const std::string& shown = display_name(device);
    const std::string executable = library_->executable_path();
    char error[kPcapErrorTextBytes] = {};
    PcapHandle* const handle = api_.create(device.name.c_str(), error);
    if (handle == nullptr)
    {
        throw pcap_open_failed(flavor_, shown, "pcap_create", -1, trimmed(pcap_text(error)), executable);
    }
    OpenGuard guard(api_, handle);
    auto must = [&](int result, const char* step) {
        if (result != 0)
        {
            throw pcap_open_failed(flavor_, shown, step, result, trimmed(pcap_text(api_.geterr(handle))), executable);
        }
    };
    must(api_.set_snaplen(handle, kSnapshotBytes), "pcap_set_snaplen");
    must(api_.set_promisc(handle, promiscuous ? 1 : 0), "pcap_set_promisc");
    must(api_.set_timeout(handle, kReadTimeoutMs), "pcap_set_timeout");
    // Without it the library hands frames over in batches, up to the read timeout late.
    must(api_.set_immediate_mode(handle, 1), "pcap_set_immediate_mode");
    activated = api_.activate(handle);
    why = activated != 0 ? trimmed(pcap_text(api_.geterr(handle))) : std::string{};
    return activated < 0 ? nullptr : guard.release();
}

PcapHandle* PcapLink::open_created(const PcapDevice& device, std::vector<std::string>& warnings, bool& promiscuous)
{
    const std::string& shown = display_name(device);
    promiscuous = options_.promiscuous != Promiscuous::Off;
    int activated = 0;
    std::string why;
    PcapHandle* handle = create_and_activate(device, promiscuous, activated, why);
    // The adapter refused promiscuous mode: libpcap opened it without (a warning), or this user
    // may capture but not in promiscuous mode (an error).
    const bool refused = promiscuous && (activated == kPcapWarningPromiscuousNotSupported ||
                                         activated == kPcapErrorPromiscuousPermissionDenied);
    if (refused && options_.promiscuous == Promiscuous::On)
    {
        if (handle != nullptr)
        {
            api_.close(handle);
        }
        throw pcap_promiscuous_refused(shown, activated, why, library_->executable_path());
    }
    if (refused)
    {
        promiscuous = false;
        warnings.push_back(promiscuous_refused_warning(shown, "result " + std::to_string(activated) +
                                                                  (why.empty() ? std::string{} : ", " + why)));
        if (handle == nullptr)
        {
            handle = create_and_activate(device, false, activated, why);
        }
        else
        {
            activated = 0; // opened without it: the warning is said
        }
    }
    if (handle == nullptr)
    {
        throw pcap_open_failed(flavor_, shown, "pcap_activate", activated, why, library_->executable_path());
    }
    if (activated > 0)
    {
        warnings.push_back(pcap_activate_warning(shown, activated, why));
    }
    return handle;
}

PcapHandle* PcapLink::open(const PcapDevice& device, std::vector<std::string>& warnings)
{
    const std::string& shown = display_name(device);
    bool promiscuous = false;
    PcapHandle* const handle = flavor_ == PcapFlavor::Npcap ? open_without_own_transmissions(device, warnings, promiscuous)
                                                            : open_created(device, warnings, promiscuous);
    OpenGuard guard(api_, handle);
    char error[kPcapErrorTextBytes] = {};
    if (const int type = api_.datalink(handle); type != kPcapLinkTypeEthernet)
    {
        throw pcap_not_ethernet(flavor_, shown, type);
    }
    if (api_.setnonblock(handle, 1, error) != 0)
    {
        throw pcap_open_failed(flavor_, shown, "pcap_setnonblock", -1, trimmed(pcap_text(error)), library_->executable_path());
    }
    promiscuous_.store(promiscuous ? 1 : 0);
    return guard.release();
}

void PcapLink::start(EventHandler handler)
{
    const std::lock_guard lifecycle(lifecycle_mutex_);
    if (thread_.joinable())
    {
        return;
    }
    const auto connections = library_->connection_names();
    const auto devices = pcap_devices(*library_, connections);
    const PcapDevice& device = devices[choose_pcap_device(devices, options_.name, flavor_)];
    std::vector<std::string> warnings;
    if ((device.flags & kPcapIfWireless) != 0)
    {
        warnings.push_back(pcap_wireless_warning(display_name(device)));
    }
    PcapHandle* const handle = open(device, warnings);
    OpenGuard guard(api_, handle);
    auto host_identity = configure_host_delivery(handle, device, warnings);
    auto waiter = library_->make_waiter(handle);
    watch_ = library_->make_watch(device.name);
    reported_state_ = LinkState::Unknown;
    std::vector<MacAddress> thisComputer;
    const auto add = [&thisComputer](const std::optional<MacAddress>& address) {
        if (address && std::find(thisComputer.begin(), thisComputer.end(), *address) == thisComputer.end())
        {
            thisComputer.push_back(*address);
        }
    };
    for (const auto& listed : devices)
    {
        add(listed.hardware_address);
    }
    for (const auto& connection : connections)
    {
        add(connection.hardware_address);
    }

    {
        const std::lock_guard lock(text_mutex_);
        last_error_.clear();
        this_computer_ = thisComputer.empty() ? std::nullopt : std::optional<std::vector<MacAddress>>(std::move(thisComputer));
        identity_ = device.name;
        described_ = std::string(backend_name(flavor_)) + " '" + display_name(device) + "' (";
        if (device.name != display_name(device))
        {
            described_ += device.name + ", ";
        }
        described_ += flavor_ == PcapFlavor::Npcap ? "network adapter through Npcap)" : "network interface through libpcap)";
    }
    handler_ = std::move(handler);
    buffer_.assign(static_cast<std::size_t>(kSnapshotBytes), 0);
    start_warnings_ = std::move(warnings);
    faulted_.store(false);
    reported_missing_host_address_ = false;
    waiter_ = std::move(waiter);
    {
        const std::lock_guard lock(handle_mutex_);
        handle_ = handle;
        host_identity_ = std::move(host_identity);
        dropped_seen_ = 0;
    }
    try
    {
        thread_ = std::thread([this] { run(); });
        guard.release();
    }
    catch (...)
    {
        const std::lock_guard lock(handle_mutex_);
        handle_ = nullptr;
        host_identity_.reset();
        waiter_.reset();
        handler_ = nullptr;
        throw;
    }
}

void PcapLink::stop() noexcept
{
    const std::lock_guard lifecycle(lifecycle_mutex_);
    if (!thread_.joinable())
    {
        return;
    }
    waiter_->request_stop();
    thread_.join();
    // The drops since the thread's last look, from this thread: the handler is not running.
    if (!faulted_.load())
    {
        try
        {
            report_overruns();
        }
        catch (...)
        {
        }
    }
    waiter_.reset();
    {
        const std::lock_guard lock(handle_mutex_);
        api_.close(handle_);
        handle_ = nullptr;
        host_identity_.reset();
    }
    handler_ = nullptr;
}

std::optional<HostIdentity> PcapLink::configure_host_delivery(PcapHandle* handle, const PcapDevice& device,
                                                            std::vector<std::string>& warnings)
{
    if (flavor_ != PcapFlavor::Npcap || options_.host_mode == PcapHostMode::Disabled)
    {
        return std::nullopt;
    }
    const auto unavailable = [&](const std::string& reason) {
        const std::string message = "Npcap host delivery on '" + display_name(device) + "' is unavailable. " + reason;
        if (options_.host_mode == PcapHostMode::HostOnly)
        {
            throw LinkError(LinkErrorKind::Other, message);
        }
        warnings.push_back(message);
        return std::nullopt;
    };
    constexpr auto version_needed = " Host delivery requires Npcap 1.83 or newer.";
    if (api_.setmode == nullptr)
    {
        return unavailable(std::string("The library lacks pcap_setmode.") + version_needed);
    }
    if (const auto blocker = library_->host_delivery_blocker(device.name); !blocker.empty())
    {
        return unavailable("The per-handle send mode could not be verified (" + blocker + ").");
    }
    HostIdentity identity{device.name, library_->make_address_watch()};
    if (identity.watch == nullptr)
    {
        return unavailable("Windows adapter address change notifications are unavailable.");
    }
    refresh_host_identity(*library_, identity);
    if (!identity.connection)
    {
        return unavailable("Windows did not report the adapter's MAC address.");
    }
    const bool combined = options_.host_mode == PcapHostMode::Combined;
    if (combined && api_.setmode(handle, kPcapSendToWire) != 0)
    {
        return unavailable("MODE_SENDTORX_CLEAR failed (" + trimmed(pcap_text(api_.geterr(handle))) + ")." + version_needed);
    }
    const int rx_result = api_.setmode(handle, kPcapSendToRx);
    const std::string rx_error = rx_result != 0 ? trimmed(pcap_text(api_.geterr(handle))) : std::string{};
    if (combined)
    {
        // Restore a known wire mode, including when the receive mode probe gave an error.
        if (const int result = api_.setmode(handle, kPcapSendToWire); result != 0)
        {
            throw pcap_open_failed(flavor_, display_name(device), "pcap_setmode(MODE_SENDTORX_CLEAR)", result,
                                   trimmed(pcap_text(api_.geterr(handle))),
                                   library_->executable_path());
        }
    }
    if (rx_result != 0)
    {
        return unavailable("MODE_SENDTORX failed (" + rx_error + ")." + version_needed);
    }
    return identity;
}

std::optional<int> PcapLink::send_mode_for(std::span<const std::uint8_t> frame) noexcept
{
    if (!host_identity_)
    {
        return 0;
    }
    refresh_host_identity(*library_, *host_identity_);
    const auto& connection = host_identity_->connection;
    if (options_.host_mode == PcapHostMode::HostOnly)
    {
        return connection ? std::optional(kPcapSendToRx) : std::nullopt;
    }
    if (connection && addressed_to_host(frame, *connection))
    {
        return kPcapSendToRx;
    }
    return kPcapSendToWire;
}

std::string PcapLink::missing_host_address() const
{
    return "Npcap host delivery on '" + options_.name + "' is unavailable. Windows did not report the adapter's MAC address.";
}

void PcapLink::look_at_host_identity()
{
    bool missing = false;
    {
        const std::lock_guard lock(handle_mutex_);
        if (!host_identity_)
        {
            return;
        }
        // Enumeration can fail transiently without another address notification.
        // Retry only at the existing interface check, never once per frame.
        if (!host_identity_->connection)
        {
            host_identity_->generation.reset();
        }
        refresh_host_identity(*library_, *host_identity_);
        missing = !host_identity_->connection;
    }
    if (missing && !reported_missing_host_address_)
    {
        if (options_.host_mode == PcapHostMode::HostOnly)
        {
            fault(missing_host_address());
        }
        else
        {
            warn(missing_host_address());
        }
    }
    reported_missing_host_address_ = missing;
}

std::string PcapLink::send_error(PcapHandle* handle, int result, int mode) const
{
    const std::string why = trimmed(pcap_text(api_.geterr(handle)));
    const std::string where = mode == kPcapSendToRx ? "delivering to Windows on '" + options_.name + "'"
                                                   : "sending on '" + options_.name + "'";
    return why.empty()                                ? where + " failed: result " + std::to_string(result)
           : why.find("failed") != std::string::npos ? where + ": " + why
                                                      : where + " failed: " + why;
}

TransmitResult PcapLink::transmit(std::span<const std::uint8_t> frame)
{
    std::string error;
    {
        const std::lock_guard lock(handle_mutex_);
        if (handle_ == nullptr)
        {
            error = "the link on '" + options_.name + "' is not started";
        }
        else if (faulted_.load())
        {
            return TransmitResult::Failed; // last_error() tells the fault
        }
        else if (frame.size() > static_cast<std::size_t>(INT_MAX))
        {
            error = "sending on '" + options_.name + "' failed: the frame is too long";
        }
        else
        {
            // One handle both captures and injects, so NOCAPTURE_LOCAL excludes both send paths.
            // Set the path again for each send because Npcap can reset it after adapter reattachment.
            // The mode change and injection are serialized with any other sender.
            const auto mode = send_mode_for(frame);
            if (!mode)
            {
                error = missing_host_address();
            }
            else if (const int mode_result = *mode == 0 ? 0 : api_.setmode(handle_, *mode); mode_result != 0)
            {
                error = send_error(handle_, mode_result, *mode) + " (pcap_setmode)";
            }
            else
            {
                errno = 0;
                const int result = api_.sendpacket(handle_, frame.data(), static_cast<int>(frame.size()));
                if (result == 0)
                {
                    return TransmitResult::Ok;
                }
                // libpcap leaves the OS's error number in place when its send queue is full.
                const int number = errno;
                if (number == ENOBUFS || number == EAGAIN || number == EWOULDBLOCK)
                {
                    return TransmitResult::QueueFull;
                }
                error = send_error(handle_, result, *mode);
            }
        }
    }
    set_last_error(std::move(error));
    return TransmitResult::Failed;
}

std::uint64_t PcapLink::take_overruns() noexcept
{
    const std::lock_guard lock(handle_mutex_);
    PcapStatistics statistics{};
    if (handle_ == nullptr || api_.stats(handle_, &statistics) != 0)
    {
        return 0;
    }
    // The library's count runs on from when the capture was opened, and wraps around.
    const unsigned grown = statistics.dropped - dropped_seen_;
    dropped_seen_ = statistics.dropped;
    return grown;
}

void PcapLink::report_overruns()
{
    if (const auto dropped = take_overruns(); dropped > 0)
    {
        LinkEvent event;
        event.kind = LinkEventKind::Overrun;
        event.count = dropped;
        handler_(event);
    }
}

std::string PcapLink::gone_text() const
{
    return "interface '" + options_.name + "' is gone (removed or renamed while the bridge ran)";
}

void PcapLink::look_at_interface()
{
    look_at_host_identity();
    if (faulted_.load() || watch_ == nullptr)
    {
        return;
    }
    const PcapInterfaceState state = watch_->look();
    if (state == PcapInterfaceState::Gone)
    {
        fault(gone_text());
        return;
    }
    if (const LinkState now = state == PcapInterfaceState::Up ? LinkState::Up : LinkState::Down; now != reported_state_)
    {
        reported_state_ = now;
        LinkEvent event;
        event.kind = LinkEventKind::LinkState;
        event.state = now;
        handler_(event);
    }
}

void PcapLink::warn(const std::string& detail)
{
    LinkEvent event;
    event.kind = LinkEventKind::Warning;
    event.detail = detail;
    handler_(event);
}

void PcapLink::fault(const std::string& detail)
{
    set_last_error(detail);
    faulted_.store(true);
    LinkEvent event;
    event.kind = LinkEventKind::Fault;
    event.detail = detail;
    handler_(event);
}

void PcapLink::run()
{
    for (const auto& warning : start_warnings_)
    {
        warn(warning);
    }
    look_at_interface();
    auto watched = std::chrono::steady_clock::now();
    bool more = false; // the last round stopped at kFramesPerWake: read on without waiting
    int emptyWakes = 0;
    bool signalled = false;       // this round's wait ended by the library's sign, not by its limit
    bool signalledFrames = false; // a wake by the library's sign has brought a frame
    int unsignalledReads = 0;     // waits that ran out after which frames were there
    for (;;)
    {
        if (faulted_.load())
        {
            // Nothing more to read; wait for stop().
            if (waiter_->pause(std::chrono::hours(1)))
            {
                return;
            }
            continue;
        }
        const bool continued = more;
        if (continued)
        {
            if (waiter_->pause(std::chrono::milliseconds(0)))
            {
                return;
            }
        }
        else
        {
            const PcapWake wake = waiter_->wait(kWaitLimit);
            if (wake == PcapWake::Stop)
            {
                return;
            }
            signalled = wake == PcapWake::Ready;
        }
        // Read after a wait that ran out too, not only when the library says packets are there:
        // a library whose sign never comes up (an event of Npcap that is not set, a descriptor
        // that never gets readable) would otherwise receive nothing at all, and say nothing. One
        // read without blocking for every kWaitLimit costs nothing; with such a library the
        // frames are late by up to kWaitLimit, and the link says so once.
        int frames = 0;
        while (frames < kFramesPerWake)
        {
            int result = 0;
            std::size_t size = 0;
            bool lost_host_identity = false;
            std::string error;
            {
                const std::lock_guard lock(handle_mutex_);
                PcapPacketHeader* header = nullptr;
                const unsigned char* bytes = nullptr;
                result = api_.next_ex(handle_, &header, &bytes);
                if (result == 1 && header != nullptr && bytes != nullptr)
                {
                    // The library's bytes are good until the next call on the capture, and
                    // the handler runs without the lock: take a copy.
                    size = std::min<std::size_t>(header->captured_bytes, buffer_.size());
                    std::memcpy(buffer_.data(), bytes, size);
                    if (host_identity_)
                    {
                        refresh_host_identity(*library_, *host_identity_);
                        const auto& connection = host_identity_->connection;
                        lost_host_identity = !connection && options_.host_mode == PcapHostMode::HostOnly;
                        if (connection && size == header->wire_bytes)
                        {
                            complete_host_checksums(std::span(buffer_).first(size), *connection);
                        }
                    }
                }
                else if (result < 0)
                {
                    error = trimmed(pcap_text(api_.geterr(handle_)));
                }
            }
            if (result == 0)
            {
                break;
            }
            if (result < 0)
            {
                // A read fails too when the interface was removed; the OS knows whether that is it.
                if (watch_ != nullptr && watch_->look() == PcapInterfaceState::Gone)
                {
                    fault(gone_text());
                }
                else
                {
                    fault("reading from '" + options_.name + "' failed: " + (error.empty() ? "result " + std::to_string(result) : error));
                }
                break;
            }
            ++frames;
            if (lost_host_identity)
            {
                fault(missing_host_address());
                break;
            }
            LinkEvent event;
            event.kind = LinkEventKind::Frame;
            event.frame = std::span<const std::uint8_t>(buffer_.data(), size);
            handler_(event);
        }
        more = frames == kFramesPerWake;
        if (signalled)
        {
            signalledFrames = signalledFrames || frames > 0;
            emptyWakes = frames == 0 ? emptyWakes + 1 : 0;
            if (emptyWakes > kEmptyWakesBeforePause && !faulted_.load() && waiter_->pause(kEmptyWakePause))
            {
                return;
            }
        }
        else
        {
            emptyWakes = 0;
            if (frames > 0 && !continued && !signalledFrames && !faulted_.load() &&
                ++unsignalledReads == kUnsignalledReadsBeforeWarning)
            {
                warn(pcap_no_wake_warning(flavor_, options_.name, kWaitLimit));
            }
        }
        if (!faulted_.load() && std::chrono::steady_clock::now() - watched >= kWatchInterval)
        {
            look_at_interface();
            if (!faulted_.load())
            {
                report_overruns();
            }
            watched = std::chrono::steady_clock::now();
        }
    }
}

} // namespace

std::pair<PcapApi, std::vector<std::string>> bind_pcap_api(const std::function<void*(const char*)>& resolve, PcapWaitKind wait,
                                                           PcapFlavor flavor)
{
    PcapApi api;
    std::vector<std::string> missing;
    auto bind = [&](auto& slot, const char* name) {
        void* const address = resolve(name);
        if (address == nullptr)
        {
            missing.emplace_back(name);
        }
        // An object pointer from the loader to a function pointer: what dlsym() and
        // GetProcAddress() are made for.
        slot = reinterpret_cast<std::remove_reference_t<decltype(slot)>>(address);
    };
    bind(api.lib_version, "pcap_lib_version");
    bind(api.findalldevs, "pcap_findalldevs");
    bind(api.freealldevs, "pcap_freealldevs");
    bind(api.create, "pcap_create");
    bind(api.set_snaplen, "pcap_set_snaplen");
    bind(api.set_promisc, "pcap_set_promisc");
    bind(api.set_timeout, "pcap_set_timeout");
    bind(api.set_immediate_mode, "pcap_set_immediate_mode");
    bind(api.activate, "pcap_activate");
    bind(api.datalink, "pcap_datalink");
    bind(api.setnonblock, "pcap_setnonblock");
    bind(api.close, "pcap_close");
    if (flavor == PcapFlavor::Npcap)
    {
        bind(api.open, "pcap_open");
        api.setmode = reinterpret_cast<decltype(api.setmode)>(resolve("pcap_setmode"));
    }
    bind(api.next_ex, "pcap_next_ex");
    bind(api.sendpacket, "pcap_sendpacket");
    bind(api.geterr, "pcap_geterr");
    bind(api.stats, "pcap_stats");
    if (wait == PcapWaitKind::Event)
    {
        bind(api.getevent, "pcap_getevent");
    }
    else
    {
        bind(api.get_selectable_fd, "pcap_get_selectable_fd");
    }
    return {api, std::move(missing)};
}

void PcapLibrary::bind(PcapWaitKind wait)
{
    auto [api, missing] = bind_pcap_api([this](const char* name) { return symbol(name); }, wait, flavor_);
    if (!missing.empty())
    {
        const std::string version = api.lib_version != nullptr ? pcap_text(api.lib_version()) : std::string();
        throw pcap_functions_missing(flavor_, path_, version, missing);
    }
    api_ = api;
}

std::string PcapLibrary::version() const
{
    return trimmed(pcap_text(api_.lib_version()));
}

namespace {

/// The link layer address among a device's addresses in the library's list (Linux: a
/// struct sockaddr_ll of 6 bytes), or nullopt. Elsewhere the list is not read for it: the families
/// and their layout are the OS's own, and Npcap lists none.
std::optional<MacAddress> hardware_address_in([[maybe_unused]] const PcapAddress* addresses) noexcept
{
#ifdef __linux__
    for (const PcapAddress* entry = addresses; entry != nullptr; entry = entry->next)
    {
        const auto* const bytes = static_cast<const std::uint8_t*>(entry->address);
        if (bytes == nullptr)
        {
            continue;
        }
        unsigned short family = 0;
        std::memcpy(&family, bytes, sizeof(family));
        if (family == kPcapPacketFamily && bytes[kPcapPacketAddressLengthAt] == 6)
        {
            MacAddress address;
            std::memcpy(address.bytes.data(), bytes + kPcapPacketAddressAt, address.bytes.size());
            return address;
        }
    }
#endif
    return std::nullopt;
}

std::vector<PcapDevice> pcap_devices(const PcapLibrary& library, std::span<const PcapConnectionName> connections)
{
    const PcapApi& api = library.api();
    char error[kPcapErrorTextBytes] = {};
    PcapInterface* list = nullptr;
    if (api.findalldevs(&list, error) != 0)
    {
        throw pcap_list_failed(library.flavor(), trimmed(pcap_text(error)));
    }
    std::vector<PcapDevice> devices;
    for (const PcapInterface* entry = list; entry != nullptr; entry = entry->next)
    {
        if (entry->name == nullptr)
        {
            continue;
        }
        PcapDevice device;
        device.name = entry->name;
        device.description = pcap_text(entry->description);
        device.flags = entry->flags;
        device.hardware_address = hardware_address_in(entry->addresses);
        devices.push_back(std::move(device));
    }
    if (list != nullptr)
    {
        api.freealldevs(list);
    }
    for (auto& device : devices)
    {
        if (const auto* connection = connection_for(connections, device.name))
        {
            device.connection = connection->name;
            if (connection->hardware_address)
            {
                device.hardware_address = connection->hardware_address;
            }
        }
    }
    return devices;
}

} // namespace

std::vector<PcapDevice> pcap_devices(const PcapLibrary& library)
{
    return pcap_devices(library, library.connection_names());
}

const std::string& display_name(const PcapDevice& device) noexcept
{
    return device.connection.empty() ? device.name : device.connection;
}

std::size_t choose_pcap_device(std::span<const PcapDevice> devices, std::string_view wanted, PcapFlavor flavor)
{
    std::vector<std::size_t> found;
    for (std::size_t i = 0; i < devices.size(); ++i)
    {
        if (devices[i].name == wanted)
        {
            return i; // pcap names are one per device
        }
        const auto id = identifier_of(devices[i].name);
        if ((!devices[i].connection.empty() && devices[i].connection == wanted) ||
            (!id.empty() && same_ignoring_case(id, without_braces(wanted))))
        {
            found.push_back(i);
        }
    }
    if (found.size() == 1)
    {
        return found.front();
    }
    std::vector<std::string> names;
    if (found.empty())
    {
        // Windows takes a connection name whatever the case of its ASCII letters ("ethernet 2" for
        // "Ethernet 2"), so the bridge does too where that names one connection. Names that differ
        // only in case are refused with those names: each of them, exactly, still chooses its own.
        for (std::size_t i = 0; i < devices.size(); ++i)
        {
            if (!devices[i].connection.empty() && same_ignoring_case(devices[i].connection, wanted))
            {
                found.push_back(i);
            }
        }
        if (found.size() == 1)
        {
            return found.front();
        }
        for (const auto index : found)
        {
            names.push_back(as_typed(devices[index].connection));
        }
        if (!names.empty())
        {
            throw pcap_ambiguous_interface(flavor, wanted, names);
        }
        for (const auto& device : devices)
        {
            names.push_back(as_typed(display_name(device)));
        }
        throw pcap_no_interface(flavor, wanted, names);
    }
    for (const auto index : found)
    {
        names.push_back(devices[index].name);
    }
    throw pcap_ambiguous_interface(flavor, wanted, names);
}

PcapInterfaceList pcap_interface_list_of(std::vector<PcapDevice> devices, PcapFlavor flavor, std::string version)
{
    PcapInterfaceList list{std::string(library_name(flavor)), std::string(backend_name(flavor)), std::move(version),
                           std::move(devices), {}};
    if (flavor != PcapFlavor::Npcap)
    {
        return list; // libpcap has no setting that hides the adapters
    }
    if (list.devices.empty())
    {
        list.notes.emplace_back("If Npcap was installed for administrators only, allow it in the elevation prompt (UAC) that Windows "
                                "shows, or run this from a console started as administrator.");
    }
    else if (std::ranges::all_of(list.devices, [](const PcapDevice& device) { return device.loopback(); }))
    {
        // Seen with the real Npcap installed for administrators only: another user, or an administrator who
        // declined the elevation prompt, gets the loopback device alone.
        list.notes.emplace_back("Npcap offers no network adapter here: if it was installed for administrators only, allow it in the "
                                "elevation prompt (UAC) that Windows shows, run this from a console started as administrator, or "
                                "install Npcap again without that limit. A disabled adapter is not offered either: enable it in "
                                "Windows.");
    }
    return list;
}

std::string format_pcap_devices(std::span<const PcapDevice> devices, PcapFlavor flavor, std::string_view version)
{
    return format_pcap_interface_list(
        pcap_interface_list_of(std::vector<PcapDevice>(devices.begin(), devices.end()), flavor, std::string(version)));
}

std::unique_ptr<ExternalLink> make_pcap_link(std::shared_ptr<PcapLibrary> library, PcapLinkOptions options)
{
    return std::make_unique<PcapLink>(std::move(library), std::move(options));
}

} // namespace vehicle_sil::eth_link::detail

namespace vehicle_sil::eth_link {

std::unique_ptr<ExternalLink> make_pcap_link(PcapLinkOptions options)
{
    auto library = detail::load_pcap_library(options.library);
    return detail::make_pcap_link(std::move(library), std::move(options));
}

bool PcapDevice::up() const noexcept
{
    return (flags & detail::kPcapIfUp) != 0;
}

bool PcapDevice::loopback() const noexcept
{
    return (flags & detail::kPcapIfLoopback) != 0;
}

bool PcapDevice::wireless() const noexcept
{
    return (flags & detail::kPcapIfWireless) != 0;
}

std::optional<bool> PcapDevice::connected() const noexcept
{
    switch (flags & detail::kPcapIfConnectionMask)
    {
    case detail::kPcapIfConnected: return true;
    case detail::kPcapIfDisconnected: return false;
    default: return std::nullopt;
    }
}

PcapInterfaceList pcap_interfaces(const std::string& library)
{
    const auto loaded = detail::load_pcap_library(library);
    return detail::pcap_interface_list_of(detail::pcap_devices(*loaded), loaded->flavor(), loaded->version());
}

std::string format_pcap_interface_list(const PcapInterfaceList& list, std::span<const std::string> device_notes)
{
    std::string text = "interfaces " + list.library + " offers";
    if (!list.version.empty())
    {
        text += " (" + list.version + ")";
    }
    text += "; --backend " + list.backend + " takes the Ethernet ones:\n";
    std::size_t width = 0;
    for (const auto& device : list.devices)
    {
        width = std::max(width, vehicle_sil::text::display_width(detail::as_typed(detail::display_name(device))));
    }
    for (std::size_t i = 0; i < list.devices.size(); ++i)
    {
        const auto& device = list.devices[i];
        const std::string name = detail::as_typed(detail::display_name(device));
        text += "  --interface " + name + std::string(width - vehicle_sil::text::display_width(name) + 2, ' ') + detail::state_text(device.flags);
        const std::string more = detail::more_text(device);
        if (!more.empty())
        {
            text += "  (" + more + ")";
        }
        if (i < device_notes.size() && !device_notes[i].empty())
        {
            text += "; " + device_notes[i];
        }
        text += "\n";
    }
    if (list.devices.empty())
    {
        text += "  none";
        for (const auto& note : list.notes)
        {
            text += ". " + note;
        }
        return text + "\n";
    }
    for (const auto& note : list.notes)
    {
        text += "  " + note + "\n";
    }
    return text;
}

std::string pcap_interface_list(const std::string& library)
{
    return format_pcap_interface_list(pcap_interfaces(library));
}

std::string pcap_device_detail(const PcapDevice& device)
{
    const std::string more = detail::more_text(device);
    return detail::state_text(device.flags) + (more.empty() ? "" : "; " + more);
}

std::string pcap_interface_argument(std::span<const PcapDevice> devices, std::size_t index)
{
    const PcapDevice& device = devices[index];
    if (device.connection.empty())
    {
        return device.name;
    }
    for (std::size_t i = 0; i < devices.size(); ++i)
    {
        if (i != index && detail::same_ignoring_case(devices[i].connection, device.connection))
        {
            return device.name; // only the exact case would tell them apart
        }
    }
    try
    {
        // What --interface does with the name: another device's pcap name or identifier wins.
        if (detail::choose_pcap_device(devices, device.connection, detail::PcapFlavor::Libpcap) == index)
        {
            return device.connection;
        }
    }
    catch (const LinkError&)
    {
    }
    return device.name;
}

} // namespace vehicle_sil::eth_link
