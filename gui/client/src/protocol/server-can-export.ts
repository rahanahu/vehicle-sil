/**
 * Shapes and strict wire parsers for the GUI server's saved `.canlog` Vector ASC export API
 * (`POST /api/runs/{run_id}/can/exports` and `GET /api/runs/{run_id}/can/exports/{export_id}`).
 */

import {
  ProtocolError,
  Reader,
  array,
  boolean,
  field,
  nullable,
  nullableBigIntField,
  object,
  record,
  string,
} from './read';
import { nonEmptyString, nonNegativeInteger, safeInteger } from './server-common';

/** Output file format supported by `POST api/runs/{run_id}/can/exports`. */
export type CanExportFormat = 'asc';

/** Policy for CAN frames that cannot be represented in the target export format. */
export type CanExportOnUnsupported = 'error' | 'skip';

/** Destination address kind filter for raw J1939 CAN IDs. */
export type CanExportDaKind = 'specific' | 'global' | 'none';

/** Optional request body for `POST api/runs/{run_id}/can/exports`. */
export interface CanExportCreateRequest {
  format?: CanExportFormat;
  networks?: string[];
  can_ids?: number[];
  extended?: boolean;
  rtr?: boolean;
  fd?: boolean;
  pgns?: number[];
  sas?: number[];
  das?: number[];
  da_kind?: CanExportDaKind;
  from_ns?: number;
  to_ns?: number;
  from_ms?: number;
  to_ms?: number;
  on_unsupported?: CanExportOnUnsupported;
}

/** Normalized export filter scope echoed by `POST api/runs/{run_id}/can/exports`. */
export interface CanExportScope {
  format: CanExportFormat;
  networks: string[] | null;
  can_ids: number[] | null;
  extended: boolean | null;
  rtr: boolean | null;
  fd: boolean | null;
  pgns: number[] | null;
  sas: number[] | null;
  das: number[] | null;
  da_kind: CanExportDaKind | null;
  from_ns: bigint | null;
  to_ns: bigint | null;
  on_unsupported: CanExportOnUnsupported;
}

/** Axis 1 of `CanExportReport`: completion and written/matched/skipped frame counts and bounds. */
export interface CanExportExecutionSummary {
  complete: boolean;
  matched_frames: number;
  written_frames: number;
  skipped_frames: number;
  first_seq: number | null;
  last_seq: number | null;
  first_at_ns: bigint | null;
  last_at_ns: bigint | null;
}

/** Per-network eviction and untimed-drop status within `CanExportSourceGapSummary`. */
export interface CanExportNetworkGapInfo {
  network: string;
  dropped_frames: number;
  dropped_from_ns: bigint | null;
  dropped_before_ns: bigint | null;
  untimed_dropped: number;
  evicted_in_scope: boolean;
}

/** Axis 2 of `CanExportReport`: authoritative source-recording gap and eviction assessment. */
export interface CanExportSourceGapSummary {
  may_have_gaps: boolean;
  clean_close: boolean;
  requested_evicted: boolean;
  matching_networks_have_untimed_drops: boolean;
  matching_networks_untimed_dropped: number;
  recording_dropped_frames: number;
  recording_untimed_dropped: number;
  affected_networks: CanExportNetworkGapInfo[];
}

/** Axis 3 of `CanExportReport`: conversion fidelity, structural omissions, and assumed target defaults. */
export interface CanExportConversionSummary {
  has_value_or_frame_loss: boolean;
  value_losses: Record<string, number>;
  skipped_frames: number;
  skipped_reasons: Record<string, number>;
  omitted_source_fields: string[];
  assumed_target_defaults: string[];
  format_metadata: Record<string, unknown>;
}

/** Sanitized three-axis export report (never includes host filesystem paths). */
export interface CanExportReport {
  format: string;
  execution: CanExportExecutionSummary;
  source_gaps: CanExportSourceGapSummary;
  conversion: CanExportConversionSummary;
}

/** Answer of `POST api/runs/{run_id}/can/exports`. */
export interface CanExportCreateResponse {
  instance: string;
  run_id: string;
  export_id: string;
  filename: string;
  size_bytes: number;
  api_download_path: string;
  download_url: string;
  scope: CanExportScope;
  report: CanExportReport;
}

// --- Path builders -------------------------------------------------------------------------------

/** Builds the relative path for `POST api/runs/{run_id}/can/exports`. */
export function buildCanExportsPath(runId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/can/exports`;
}

/** Builds the relative path for bearer-authenticated `GET api/runs/{run_id}/can/exports/{export_id}`. */
export function buildCanExportDownloadPath(runId: string, exportId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/can/exports/${encodeURIComponent(exportId)}`;
}

// --- Strict wire readers -------------------------------------------------------------------------

function positiveInteger(value: unknown, path: string): number {
  const n = safeInteger(value, path);
  if (n < 1) throw new ProtocolError(path, 'a positive integer');
  return n;
}

function boundedInteger(min: number, max: number): Reader<number> {
  return (value, path) => {
    const n = safeInteger(value, path);
    if (n < min || n > max) {
      throw new ProtocolError(path, `an integer in [${min}, ${max}]`);
    }
    return n;
  };
}

const readCanExportFormat: Reader<CanExportFormat> = (value, path) => {
  if (value === 'asc') return value;
  throw new ProtocolError(path, '"asc"');
};

const readCanExportOnUnsupported: Reader<CanExportOnUnsupported> = (value, path) => {
  if (value === 'error' || value === 'skip') return value;
  throw new ProtocolError(path, '"error" or "skip"');
};

const readCanExportDaKind: Reader<CanExportDaKind> = (value, path) => {
  if (value === 'specific' || value === 'global' || value === 'none') return value;
  throw new ProtocolError(path, '"specific", "global", or "none"');
};

const readCanExportScope: Reader<CanExportScope> = (value, path) => {
  const f = object(value, path);
  return {
    format: field(f, path, 'format', readCanExportFormat),
    networks: field(f, path, 'networks', nullable(array(nonEmptyString))),
    can_ids: field(f, path, 'can_ids', nullable(array(boundedInteger(0, 0x1fffffff)))),
    extended: field(f, path, 'extended', nullable(boolean)),
    rtr: field(f, path, 'rtr', nullable(boolean)),
    fd: field(f, path, 'fd', nullable(boolean)),
    pgns: field(f, path, 'pgns', nullable(array(boundedInteger(0, 0x3ffff)))),
    sas: field(f, path, 'sas', nullable(array(boundedInteger(0, 0xff)))),
    das: field(f, path, 'das', nullable(array(boundedInteger(0, 0xff)))),
    da_kind: field(f, path, 'da_kind', nullable(readCanExportDaKind)),
    from_ns: nullableBigIntField(f, 'from_ns', `${path}.from_ns`),
    to_ns: nullableBigIntField(f, 'to_ns', `${path}.to_ns`),
    on_unsupported: field(f, path, 'on_unsupported', readCanExportOnUnsupported),
  };
};

const readCanExportExecutionSummary: Reader<CanExportExecutionSummary> = (value, path) => {
  const f = object(value, path);
  return {
    complete: field(f, path, 'complete', boolean),
    matched_frames: field(f, path, 'matched_frames', nonNegativeInteger),
    written_frames: field(f, path, 'written_frames', nonNegativeInteger),
    skipped_frames: field(f, path, 'skipped_frames', nonNegativeInteger),
    first_seq: field(f, path, 'first_seq', nullable(positiveInteger)),
    last_seq: field(f, path, 'last_seq', nullable(positiveInteger)),
    first_at_ns: nullableBigIntField(f, 'first_at_ns', `${path}.first_at_ns`),
    last_at_ns: nullableBigIntField(f, 'last_at_ns', `${path}.last_at_ns`),
  };
};

const readCanExportNetworkGapInfo: Reader<CanExportNetworkGapInfo> = (value, path) => {
  const f = object(value, path);
  return {
    network: field(f, path, 'network', string),
    dropped_frames: field(f, path, 'dropped_frames', nonNegativeInteger),
    dropped_from_ns: nullableBigIntField(f, 'dropped_from_ns', `${path}.dropped_from_ns`),
    dropped_before_ns: nullableBigIntField(f, 'dropped_before_ns', `${path}.dropped_before_ns`),
    untimed_dropped: field(f, path, 'untimed_dropped', nonNegativeInteger),
    evicted_in_scope: field(f, path, 'evicted_in_scope', boolean),
  };
};

const readCanExportSourceGapSummary: Reader<CanExportSourceGapSummary> = (value, path) => {
  const f = object(value, path);
  return {
    may_have_gaps: field(f, path, 'may_have_gaps', boolean),
    clean_close: field(f, path, 'clean_close', boolean),
    requested_evicted: field(f, path, 'requested_evicted', boolean),
    matching_networks_have_untimed_drops: field(
      f,
      path,
      'matching_networks_have_untimed_drops',
      boolean,
    ),
    matching_networks_untimed_dropped: field(
      f,
      path,
      'matching_networks_untimed_dropped',
      nonNegativeInteger,
    ),
    recording_dropped_frames: field(f, path, 'recording_dropped_frames', nonNegativeInteger),
    recording_untimed_dropped: field(f, path, 'recording_untimed_dropped', nonNegativeInteger),
    affected_networks: field(f, path, 'affected_networks', array(readCanExportNetworkGapInfo)),
  };
};

const readCanExportConversionSummary: Reader<CanExportConversionSummary> = (value, path) => {
  const f = object(value, path);
  return {
    has_value_or_frame_loss: field(f, path, 'has_value_or_frame_loss', boolean),
    value_losses: field(f, path, 'value_losses', record(nonNegativeInteger)),
    skipped_frames: field(f, path, 'skipped_frames', nonNegativeInteger),
    skipped_reasons: field(f, path, 'skipped_reasons', record(nonNegativeInteger)),
    omitted_source_fields: field(f, path, 'omitted_source_fields', array(nonEmptyString)),
    assumed_target_defaults: field(f, path, 'assumed_target_defaults', array(nonEmptyString)),
    format_metadata: field(f, path, 'format_metadata', object),
  };
};

const readCanExportReport: Reader<CanExportReport> = (value, path) => {
  const f = object(value, path);
  return {
    format: field(f, path, 'format', nonEmptyString),
    execution: field(f, path, 'execution', readCanExportExecutionSummary),
    source_gaps: field(f, path, 'source_gaps', readCanExportSourceGapSummary),
    conversion: field(f, path, 'conversion', readCanExportConversionSummary),
  };
};

/** Strictly reads the answer of `POST api/runs/{run_id}/can/exports`. */
export const readCanExportCreateResponse = (value: unknown): CanExportCreateResponse => {
  const path = 'can_export_create';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    run_id: field(f, path, 'run_id', nonEmptyString),
    export_id: field(f, path, 'export_id', nonEmptyString),
    filename: field(f, path, 'filename', nonEmptyString),
    size_bytes: field(f, path, 'size_bytes', nonNegativeInteger),
    api_download_path: field(f, path, 'api_download_path', nonEmptyString),
    download_url: field(f, path, 'download_url', nonEmptyString),
    scope: field(f, path, 'scope', readCanExportScope),
    report: field(f, path, 'report', readCanExportReport),
  };
};
