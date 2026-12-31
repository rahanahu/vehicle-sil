// SPDX-License-Identifier: MIT
//
// The part of the pcap library (Npcap's wpcap.dll on Windows, libpcap on Linux) the pcap link
// uses, loaded at run time: vehicle-sil is built without the library's headers and without its
// import library, and ships neither.
//
// The declarations below are vehicle-sil's own, written against the library's documented binary
// interface (function names, argument types, the four structures the link reads, the numbers
// of the results). They are checked against a real libpcap by the test ethernet_bridge.netns.pcap
// on Linux, and against a fake library that is built from these same declarations everywhere
// (tests/eth_link/fake_pcap). Against a real Npcap they are not checked by a test.
#pragma once

#include "pcap_errors.hpp"

#include "vehicle_sil/eth_link/mac_address.hpp"

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::eth_link::detail {

/// An open capture (the library's pcap_t). Only ever a pointer.
struct PcapHandle;
/// One address of a device in the library's list (the library's pcap_addr). The addresses are
/// the OS's struct sockaddr, of the OS's families; the link reads only the one below.
struct PcapAddress
{
    PcapAddress* next;
    const void* address; ///< may be null
    const void* netmask;
    const void* broadcast;
    const void* destination;
};

/// Linux: libpcap lists the link layer address of an interface as a struct sockaddr_ll, of the
/// family AF_PACKET (17), with the length of the address in byte 11 and the address from byte 12
/// on. pcap_loader_posix.cpp checks these numbers against the OS's own on Linux. Npcap lists no
/// link layer addresses (the loader for Windows asks the OS for them: PcapConnectionName).
inline constexpr unsigned kPcapPacketFamily = 17;
inline constexpr std::size_t kPcapPacketAddressLengthAt = 11;
inline constexpr std::size_t kPcapPacketAddressAt = 12;

/// One entry of the library's device list (the library's pcap_if_t).
struct PcapInterface
{
    PcapInterface* next;
    char* name;
    char* description; ///< may be null
    PcapAddress* addresses;
    std::uint32_t flags; ///< kPcapIf*
};

inline constexpr std::uint32_t kPcapIfLoopback = 0x01;
inline constexpr std::uint32_t kPcapIfUp = 0x02;
inline constexpr std::uint32_t kPcapIfRunning = 0x04;
inline constexpr std::uint32_t kPcapIfWireless = 0x08;
inline constexpr std::uint32_t kPcapIfConnectionMask = 0x30;
inline constexpr std::uint32_t kPcapIfConnected = 0x10;
inline constexpr std::uint32_t kPcapIfDisconnected = 0x20;

/// What the library says about one received packet (the library's pcap_pkthdr). The time is a
/// struct timeval, which is two longs on 64 bit Linux and on Windows alike (of 8 and of 4 bytes).
/// The files that load the library (pcap_loader_*.cpp) check this against the OS's own timeval.
struct PcapPacketHeader
{
    long seconds;
    long microseconds;
    std::uint32_t captured_bytes; ///< how many bytes of the packet are there
    std::uint32_t wire_bytes;     ///< how long the packet was
};

/// The library's counters (its pcap_stat): three numbers everywhere; room for the further ones
/// some builds for Windows have behind them.
struct PcapStatistics
{
    unsigned received;
    unsigned dropped; ///< by the library or the OS, because the link did not read fast enough
    unsigned dropped_by_interface;
    unsigned more[5];
};

#if defined(_WIN64) || (defined(__linux__) && defined(__x86_64__))
static_assert(sizeof(PcapPacketHeader) == 2 * sizeof(long) + 8);
static_assert(sizeof(PcapInterface) == 40);
static_assert(sizeof(PcapAddress) == 40);
#endif

/// Room for the text a function writes on failure (the library asks for 256 bytes).
inline constexpr std::size_t kPcapErrorTextBytes = 1024;
/// The link type of Ethernet.
inline constexpr int kPcapLinkTypeEthernet = 1;

/// What pcap_open() takes as its flags (PcapApi::open).
inline constexpr int kPcapOpenPromiscuous = 1;
/// The capture does not get the frames it sent itself; it gets those other captures sent.
inline constexpr int kPcapOpenNoCaptureLocal = 8;
/// Frames are handed over as they arrive, not in batches (what pcap_set_immediate_mode() asks for).
inline constexpr int kPcapOpenMaxResponsiveness = 16;
/// Npcap's per-handle send modes (pcap_setmode).
inline constexpr int kPcapSendToRx = 0x100;
inline constexpr int kPcapSendToWire = 0x200;

/// How the receive thread waits for packets: the library offers a different way on each OS.
enum class PcapWaitKind
{
    Event,      ///< Windows: pcap_getevent(), an event handle
    Descriptor, ///< POSIX: pcap_get_selectable_fd(), a file descriptor
};

/// The functions, under vehicle-sil's names. The other PcapWaitKind's function is absent.
/// Only Npcap resolves open (required) and setmode (optional).
struct PcapApi
{
    const char* (*lib_version)() = nullptr;
    int (*findalldevs)(PcapInterface** list, char* error) = nullptr;
    void (*freealldevs)(PcapInterface* list) = nullptr;

    PcapHandle* (*create)(const char* source, char* error) = nullptr;
    int (*set_snaplen)(PcapHandle*, int bytes) = nullptr;
    int (*set_promisc)(PcapHandle*, int on) = nullptr;
    int (*set_timeout)(PcapHandle*, int milliseconds) = nullptr;
    int (*set_immediate_mode)(PcapHandle*, int on) = nullptr;
    int (*activate)(PcapHandle*) = nullptr;
    int (*datalink)(PcapHandle*) = nullptr;
    int (*setnonblock)(PcapHandle*, int on, char* error) = nullptr;
    void (*close)(PcapHandle*) = nullptr;
    /// PcapFlavor::Npcap only: creates, sets up and activates a capture in one call. `flags`:
    /// kPcapOpen*. `authentication` is for captures on other computers: null. Null on failure,
    /// with the reason in `error`; a warning of the activation is not told.
    PcapHandle* (*open)(const char* source, int snaplen, int flags, int read_timeout_ms, void* authentication,
                        char* error) = nullptr;
    /// Optional Npcap extension. Zero on success.
    int (*setmode)(PcapHandle*, int mode) = nullptr;

    /// 1: a packet; 0: none now; negative: an error (geterr() tells).
    int (*next_ex)(PcapHandle*, PcapPacketHeader** header, const unsigned char** bytes) = nullptr;
    /// 0: sent; else an error.
    int (*sendpacket)(PcapHandle*, const unsigned char* bytes, int size) = nullptr;
    char* (*geterr)(PcapHandle*) = nullptr;
    int (*stats)(PcapHandle*, PcapStatistics*) = nullptr;

    void* (*getevent)(PcapHandle*) = nullptr;       ///< PcapWaitKind::Event
    int (*get_selectable_fd)(PcapHandle*) = nullptr; ///< PcapWaitKind::Descriptor
};

/// Fills the table from `resolve` (the address of the function with that name, or null) and
/// returns the names `resolve` did not have. `flavor`: Npcap needs pcap_open() too.
[[nodiscard]] std::pair<PcapApi, std::vector<std::string>> bind_pcap_api(const std::function<void*(const char*)>& resolve,
                                                                        PcapWaitKind wait, PcapFlavor flavor);

/// Why PcapWaiter::wait() returned.
enum class PcapWake
{
    Stop,     ///< request_stop() was called
    Ready,    ///< a packet may be there
    TimedOut, ///< the limit passed
};

/// Waits for packets on one open capture, and can be told to stop waiting, from another thread.
class PcapWaiter
{
public:
    virtual ~PcapWaiter() = default;
    /// Waits until a packet may be there, `limit` has passed, or request_stop() was called.
    virtual PcapWake wait(std::chrono::milliseconds limit) = 0;
    /// Waits for `time` whether or not packets are there. Returns true once request_stop() was called.
    virtual bool pause(std::chrono::milliseconds time) = 0;
    virtual void request_stop() noexcept = 0;
};

/// What the OS says about a network interface.
enum class PcapInterfaceState
{
    Up,   ///< switched on, and its link is up
    Down, ///< switched off, or its link is down
    Gone, ///< removed or renamed
};

/// Asks the OS about the interface of one open capture while the link runs: the library does not
/// tell when the interface goes down or away.
class PcapInterfaceWatch
{
public:
    virtual ~PcapInterfaceWatch() = default;
    virtual PcapInterfaceState look() = 0;
};

/// The OS's name of a network connection, by the identifier its pcap device name contains
/// (Windows: "{4D36E972-...}" and "Ethernet 2").
struct PcapConnectionName
{
    std::string id;
    std::string name;
    /// The adapter's MAC address, where it has one of 6 bytes.
    std::optional<MacAddress> hardware_address{};
    /// The IPv4 unicast addresses assigned to this adapter, in network byte order.
    std::vector<std::array<std::uint8_t, 4>> ipv4_addresses{};
};

/// Invalidates the OS adapter snapshot when address or interface information changes.
class PcapAddressWatch
{
public:
    virtual ~PcapAddressWatch() = default;
    [[nodiscard]] virtual std::uint64_t generation() const noexcept = 0;
};

/// The loaded library. Unloaded with the last owner.
class PcapLibrary
{
public:
    virtual ~PcapLibrary() = default;
    PcapLibrary(const PcapLibrary&) = delete;
    PcapLibrary& operator=(const PcapLibrary&) = delete;

    [[nodiscard]] const PcapApi& api() const noexcept { return api_; }
    /// Which library it is taken for: how the link opens a capture (Npcap: pcap_open(), so that
    /// the capture does not get its own transmissions; libpcap: pcap_create()), and the names
    /// in the messages.
    [[nodiscard]] PcapFlavor flavor() const noexcept { return flavor_; }
    /// The file it was loaded from, as it was asked for.
    [[nodiscard]] const std::string& path() const noexcept { return path_; }
    /// What the library says it is (pcap_lib_version()).
    [[nodiscard]] std::string version() const;

    /// Throws LinkError.
    [[nodiscard]] virtual std::unique_ptr<PcapWaiter> make_waiter(PcapHandle* handle) const = 0;
    /// Null where the OS cannot be asked about the device `name` (a pcap name): on Windows (not
    /// done yet), and for a device that is not a network interface of the OS.
    [[nodiscard]] virtual std::unique_ptr<PcapInterfaceWatch> make_watch(const std::string& name) const = 0;
    /// Empty where pcap's device names are the OS's own names (Linux).
    [[nodiscard]] virtual std::vector<PcapConnectionName> connection_names() const = 0;
    /// Null if the OS cannot provide change notifications.
    [[nodiscard]] virtual std::unique_ptr<PcapAddressWatch> make_address_watch() const { return nullptr; }
    /// A system setting that makes per-handle receive injection unreliable on this adapter.
    [[nodiscard]] virtual std::string host_delivery_blocker(const std::string&) const { return {}; }
    /// Any function of the library by name, or null (the tests reach the fake library's controls with it).
    [[nodiscard]] virtual void* symbol(const char* name) const noexcept = 0;
    /// The path of this program for the message about capabilities, or empty.
    [[nodiscard]] virtual std::string executable_path() const = 0;

protected:
    PcapLibrary(PcapFlavor flavor, std::string path) : flavor_(flavor), path_(std::move(path)) {}
    /// Fills api(); throws LinkError naming the functions the library lacks.
    void bind(PcapWaitKind wait);

private:
    PcapApi api_{};
    const PcapFlavor flavor_;
    const std::string path_;
};

/// A text the library gave (the description of a device, the text of an error, its version) as
/// UTF-8, which the messages and the list of interfaces are in; empty for null. On Windows the
/// library writes its texts in the ANSI code page of the process (932 on a Japanese Windows: the
/// OS's own error texts are in them), and a byte that is no character there becomes U+FFFD.
/// Elsewhere the text is returned as it is. Not for a device's pcap name: that goes back to the
/// library as it came.
[[nodiscard]] std::string pcap_text(const char* text);

/// Loads the pcap library of this operating system. `library`: empty for the installed one
/// (Windows: wpcap.dll in the Npcap directory of the system directory, by its full path, and
/// nowhere else; elsewhere: libpcap.so.1, then libpcap.so.0.8, as the system's loader finds
/// them); else the file to load instead. Throws LinkError (LibraryMissing).
[[nodiscard]] std::shared_ptr<PcapLibrary> load_pcap_library(const std::string& library);

/// The same, with the library taken for `flavor` whatever the operating system is. For the
/// tests: they go both ways of opening a capture on every platform. Throws LinkError.
[[nodiscard]] std::shared_ptr<PcapLibrary> load_pcap_library_as(const std::string& library, PcapFlavor flavor);

} // namespace vehicle_sil::eth_link::detail
