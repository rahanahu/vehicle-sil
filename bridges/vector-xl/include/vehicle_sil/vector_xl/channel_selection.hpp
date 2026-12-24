// SPDX-License-Identifier: MIT
//
// Choosing a Vector XL channel from the driver configuration. Platform independent: the XL
// driver specific code fills XlChannelInfo from XLdriverConfig.
#pragma once

#include "vehicle_sil/bridge_runtime/device_mark.hpp"

#include <cstdint>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::vector_xl {

/// Which kind of Vector XL channel the bridge connects to.
enum class XlTarget
{
    Virtual,  ///< Vector Virtual CAN (XL_HWTYPE_VIRTUAL), runs without hardware.
    Physical, ///< A CAN channel of real hardware, e.g. CANcase XL or VN16xx.
};

[[nodiscard]] std::string_view to_string(XlTarget target) noexcept;
/// Parses "virtual" or "physical". @returns nullopt for anything else.
[[nodiscard]] std::optional<XlTarget> parse_xl_target(std::string_view text) noexcept;

/// One entry of the XL driver configuration (XLchannelConfig), reduced to what the bridge needs.
struct XlChannelInfo
{
    std::string name;             ///< e.g. "Virtual Channel 1", "Test CAN Device Channel 1"
    std::uint32_t hw_type = 0;    ///< XL_HWTYPE_*
    std::uint32_t hw_index = 0;   ///< index of the device among devices of the same type
    std::uint32_t hw_channel = 0; ///< channel on the device, 0-based
    std::uint32_t channel_index = 0;
    std::uint64_t channel_mask = 0;
    std::uint32_t serial_number = 0;
    std::string transceiver_name;
    bool is_virtual = false; ///< hw_type == XL_HWTYPE_VIRTUAL
    bool can_capable = false; ///< channelBusCapabilities has XL_BUS_ACTIVE_CAP_CAN
};

/// A channel the CLI can select: `number` is 1-based and counts only the CAN capable channels of
/// one target, in driver configuration order. "--xl-target virtual --xl-channel 1" is the first
/// virtual CAN channel.
struct SelectableChannel
{
    unsigned number = 0;
    XlChannelInfo info;
};

/// The CAN capable channels of `target`, numbered from 1.
[[nodiscard]] std::vector<SelectableChannel> selectable_channels(const std::vector<XlChannelInfo>& channels,
                                                                 XlTarget target);

class ChannelSelectionError : public std::runtime_error
{
public:
    using std::runtime_error::runtime_error;
};

/// Expected hardware identity of an XL channel (`--expect-xl <hw_type>,<hw_index>,<serial>,<hw_channel>`).
/// Used to verify before opening the port that the selected channel still matches the enumeration
/// used during check/selection and is unique among selectable channels of the target.
struct ExpectedXlChannel
{
    std::uint32_t hw_type = 0;
    std::uint32_t hw_index = 0;
    std::uint32_t serial_number = 0;
    std::uint32_t hw_channel = 0;

    friend bool operator==(const ExpectedXlChannel&, const ExpectedXlChannel&) = default;
};

/// Parses `<hw_type>,<hw_index>,<serial>,<hw_channel>` (4 unsigned 32-bit decimal integers;
/// `serial=0` is valid). Returns nullopt on any syntax or range error.
[[nodiscard]] std::optional<ExpectedXlChannel> parse_expected_xl_channel(std::string_view text) noexcept;

/// Formats `expected` as `<hw_type>,<hw_index>,<serial>,<hw_channel>`.
[[nodiscard]] std::string format_expected_xl_channel(const ExpectedXlChannel& expected);

/// True if `info` matches all 4 hardware identity fields of `expected`.
[[nodiscard]] bool matches_expected_channel(const XlChannelInfo& info, const ExpectedXlChannel& expected) noexcept;

/// Picks channel `number` (1-based) of `target`. When `expected` is provided, also verifies
/// within the same enumeration that the selected channel matches `expected` and that `expected`
/// is unique among all selectable CAN channels of `target`. Throws ChannelSelectionError if the
/// channel does not exist, does not match `expected`, or is ambiguous (before opening any port).
[[nodiscard]] XlChannelInfo select_channel(const std::vector<XlChannelInfo>& channels, XlTarget target, unsigned number,
                                           std::optional<ExpectedXlChannel> expected = std::nullopt);

/// The device behind a channel, for the mark the bridge puts on it (bridge_runtime::DeviceMark):
/// "xl-<hw_type>-<hw_index>-<serial>-<hw_channel>" for a channel of hardware, and
/// "xl-virtual-<hw_type>-<hw_index>" for Vector Virtual CAN (scoped per local virtual device).
[[nodiscard]] std::string device_identity(const XlChannelInfo& channel);

/// The marks of vehicle-sil bridges on the device behind a channel
/// (bridge_runtime::look_for_marks()). An empty function: none anywhere.
using ChannelInUse = std::function<bridge_runtime::DevicePeers(const XlChannelInfo&)>;

/// Human readable channel table, as printed by --list-targets; a channel in use ends its line
/// with bridge_runtime::in_use_text().
[[nodiscard]] std::string format_channel_list(const std::vector<XlChannelInfo>& channels, const ChannelInUse& in_use = {});

/// --list-targets --json, for programs (vehicle_sil_launch, the GUI): the channels of
/// selectable_channels(), virtual then physical, each with "value" "<target>:<number>"
/// ("virtual:1", the --xl-target and --xl-channel to give) and "label" its name. The form is the
/// one of the Ethernet bridge's --list-targets --json ("vehicle_sil_targets": 1), with
/// "in_use", "in_use_by" and "in_use_count". Ends with a newline.
[[nodiscard]] std::string channels_json(const std::vector<XlChannelInfo>& channels, const ChannelInUse& in_use = {});

/// --list-targets --json when the list could not be made: no targets, and "error" with `code`
/// ("driver-missing": the XL driver cannot be opened; "failed": anything else) and `message`.
/// Ends with a newline.
[[nodiscard]] std::string channels_error_json(std::string_view code, std::string_view message);

} // namespace vehicle_sil::vector_xl
