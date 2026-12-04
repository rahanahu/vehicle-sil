// SPDX-License-Identifier: MIT
//
// Scenario-layer forwarding header and `TimelineRecord` preview reflection for the standalone
// `vehicle_sil::can_log` library. Preserves `vehicle_sil::scenario` compatibility aliases while
// keeping `libs/can_log` completely independent of `libs/scenario`, `TimelineRecord`, and YAML.
#pragma once

#include "vehicle_sil/can_log/can_log.hpp"

#include <optional>

namespace vehicle_sil::scenario {

class TimelineRecord;

using can_log::kCanChunkFlagHasExt;
using can_log::kCanChunkFlagHasFd;
using can_log::kCanChunkFlagHasRtr;
using can_log::kCanChunkFlagHasStd;
using can_log::kCanChunkFlagHighNetIdx;
using can_log::kCanFrameFlagExtended;
using can_log::kCanFrameFlagFd;
using can_log::kCanFrameFlagRtr;
using can_log::kCanLogChunkHeaderBytes;
using can_log::kCanLogChunkMagic;
using can_log::kCanLogCodecLz4Block;
using can_log::kCanLogCodecNone;
using can_log::kCanLogCodecZlibDeflate;
using can_log::kCanLogDropEntryBytes;
using can_log::kCanLogFileFlagLittleEndian;
using can_log::kCanLogFileFooterBytes;
using can_log::kCanLogFileHeaderBytes;
using can_log::kCanLogFileMagic;
using can_log::kCanLogFooterFlagCleanClose;
using can_log::kCanLogFooterMagic;
using can_log::kCanLogFormatVersion;
using can_log::kDefaultCanBucketCount;
using can_log::kDefaultCanChunkTargetBytes;
using can_log::kDefaultCanLatestMaxKeys;
using can_log::kDefaultCanMaxBytes;
using can_log::kDefaultCanQueryLimit;
using can_log::kDefaultCanScanLimitChunks;
using can_log::kMaxCanBucketCount;
using can_log::kMaxCanMaxBytes;
using can_log::kMaxCanQueryLimit;
using can_log::kMaxCanScanLimitChunks;
using can_log::kMinCanChunkTargetBytes;
using can_log::kMinCanMaxBytes;

using can_log::can_j1939_pgn;
using can_log::can_log_crc32;
using can_log::can_log_path_for;
using can_log::can_log_splitmix64;
using can_log::current_path_identity;
using can_log::decode_can_record_at;
using can_log::diff_can_logs;

using can_log::CanBucket;
using can_log::CanBucketsRequest;
using can_log::CanBucketsResult;
using can_log::CanChunk;
using can_log::CanChunkHeader;
using can_log::CanCutoff;
using can_log::CanDaKind;
using can_log::CanDiffFrame;
using can_log::CanDiffOptions;
using can_log::CanDiffResult;
using can_log::CanFileIdentity;
using can_log::CanFilter;
using can_log::CanFrameRecord;
using can_log::CanIdStats;
using can_log::CanLatestEntry;
using can_log::CanLatestResult;
using can_log::CanLogFileReader;
using can_log::CanNetworkSummary;
using can_log::CanPgnStats;
using can_log::CanQueryRequest;
using can_log::CanQueryResult;
using can_log::CanRetention;
using can_log::CanRingLog;
using can_log::CanRingOptions;
using can_log::CanRingSnapshot;
using can_log::CanScanDirection;
using can_log::CanStatsResult;
using can_log::CanSummaryResult;

/// Populates `record`'s bounded JSON preview (`can_frames[]` + untimed/dropped accounting)
/// from the newest retained frames of `ring` satisfying `cutoff`.
void populate_timeline_preview(const can_log::CanRingLog& ring, TimelineRecord& record,
                               std::optional<can_log::CanCutoff> cutoff = std::nullopt);

} // namespace vehicle_sil::scenario
