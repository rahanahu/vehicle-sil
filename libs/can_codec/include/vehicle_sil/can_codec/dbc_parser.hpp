// SPDX-License-Identifier: MIT
//
// Pure C++20 Vector DBC -> canonical CAN Codec DefinitionDocument parser.
// Matches python/vehicle_sil_control/dbc_convert.py semantics verbatim with zero external
// dependencies (zero SIL Kit, zero rapidyaml, zero gRPC).
#pragma once

#include "vehicle_sil/can_codec/can_codec.hpp"

#include <cstdint>
#include <string_view>

namespace vehicle_sil::can_codec {

/// How 29-bit extended DBC messages are mapped to Raw CAN vs J1939 PGN definitions.
enum class DbcMode : std::uint8_t
{
    Auto = 0,  ///< Emit J1939 for 29-bit messages marked by ProtocolType "J1939" or VFrameFormat 3/"J1939PG", else Raw.
    Raw = 1,   ///< Always emit MatchKind::Raw (can_id + extended).
    J1939 = 2, ///< Emit MatchKind::J1939 for all 29-bit messages; rejects 11-bit standard messages.
};

[[nodiscard]] std::string_view to_string(DbcMode mode) noexcept;

/// Parses Vector DBC text (UTF-8 with optional BOM, or Windows-1252 fallback) into a validated
/// `DefinitionDocument`.
///
/// Supported DBC constructs (matching `python/vehicle_sil_control/dbc_convert.py`):
/// - `BO_` messages (11-bit standard and 29-bit extended via bit 31 `0x80000000`;
///   `VECTOR__INDEPENDENT_SIG_MSG` `0xC0000000` is skipped).
/// - `SG_` signals (Intel `@1` / Motorola `@0`, signed `-` / unsigned `+`, finite non-zero scale
///   including `< 0`, offset, `[min|max]` with `[0|0]` treated as unconstrained, `"unit"`).
/// - `VAL_` value tables (pure enum vs numeric with enumerator labels).
/// - `CM_` message and signal comments (including multi-line quoted strings).
/// - `BA_` / `BA_DEF_DEF_` attributes (`ProtocolType`, `VFrameFormat`, `SPN`).
/// - Explicit rejection of `SIG_VALTYPE_` float/double signals and DBC multiplexing
///   (`M`, `m0`, `m0M`, `SG_MUL_VAL_`) with file:line error messages.
/// - Validated through `validate_document()` before returning.
[[nodiscard]] ParseDocumentResult parse_dbc_to_document(std::string_view dbc_text,
                                                        std::string_view filename = "<dbc>",
                                                        DbcMode mode = DbcMode::Auto);

} // namespace vehicle_sil::can_codec
