import {
  ProtocolError,
  bigIntField,
  nullableBigIntField,
  optionalBigIntField,
  parseProtocolJson,
  readCanBuckets,
  readCanExportCreateResponse,
  readCanFramesQuery,
  readCanJ1939Messages,
  readCanRetention,
  readCanRunSummary,
  readLauncherEvent,
  readServerMessage,
  readServerProblem,
  readStateFields,
  readTimeResponse,
  safeNonNegInt,
  uint53,
} from './index';
import { getProtocolRawNumberToken, isStrictJsonIntegerToken } from './json-bigint';
import { buildCanBucketsQueryPath, buildCanJ1939MessagesPath } from './server-http';

const BIG_POS = 9007199254740993n; // 2^53 + 1 (cannot be represented exactly in IEEE-754)
const BIG_POS_2 = 9007199254740995n; // 2^53 + 3 (collides with 9007199254740993 in float64)
const BIG_POS_3 = 1844674407370955161n;
const BIG_NEG = -9007199254740993n;

describe('parseProtocolJson & WeakMap bigint sidecar', () => {
  it('leaves user-controlled params, options, and detail untouched as ordinary JSON values', () => {
    const raw = JSON.stringify({
      params: { large: 123, nested: [1, 2, 3], exactStr: '9007199254740993' },
      options: { count: 5, ratio: 0.5 },
      detail: { code: 'bad', flag: true, epoch: 7 },
    }).replace('123', '9007199254740993');

    const parsed = parseProtocolJson(raw) as Record<string, Record<string, unknown>>;
    // Plain parsed values stay normal JS primitives (never mutated to bigint).
    expect(typeof parsed['params']['large']).toBe('number');
    expect(parsed['params']['exactStr']).toBe('9007199254740993');
    expect(parsed['options']['count']).toBe(5);
    expect(parsed['options']['ratio']).toBe(0.5);
    expect(parsed['detail']).toEqual({ code: 'bad', flag: true, epoch: 7 });
    // Safe integer params should not even pollute the WeakMap.
    expect(getProtocolRawNumberToken(parsed['options'], 'count')).toBeUndefined();
    expect(getProtocolRawNumberToken(parsed['params'], 'large')).toBe('9007199254740993');
  });

  it('distinguishes strict integer tokens from floats and scientific notation', () => {
    expect(isStrictJsonIntegerToken('0')).toBe(true);
    expect(isStrictJsonIntegerToken('-0')).toBe(true);
    expect(isStrictJsonIntegerToken('9007199254740993')).toBe(true);
    expect(isStrictJsonIntegerToken('-9007199254740993')).toBe(true);
    expect(isStrictJsonIntegerToken('01')).toBe(false);
    expect(isStrictJsonIntegerToken('10.0')).toBe(false);
    expect(isStrictJsonIntegerToken('1e5')).toBe(false);
    expect(isStrictJsonIntegerToken('+5')).toBe(false);
  });

  it('bigIntField / nullableBigIntField / optionalBigIntField restore >53-bit tokens and reject invalid shapes', () => {
    const json = `{
      "exactPos": 9007199254740993,
      "exactPos2": 9007199254740995,
      "exactNeg": -9007199254740993,
      "zero": 0,
      "floatDotZero": 10.0,
      "sciInt": 1e5,
      "frac": 1.5,
      "str": "10",
      "nul": null
    }`;
    const obj = parseProtocolJson(json) as Record<string, unknown>;

    expect(bigIntField(obj, 'exactPos', 'x.exactPos')).toBe(BIG_POS);
    expect(bigIntField(obj, 'exactPos2', 'x.exactPos2')).toBe(BIG_POS_2);
    expect(bigIntField(obj, 'exactNeg', 'x.exactNeg')).toBe(BIG_NEG);
    expect(bigIntField(obj, 'zero', 'x.zero')).toBe(0n);

    expect(nullableBigIntField(obj, 'nul', 'x.nul')).toBeNull();
    expect(nullableBigIntField(obj, 'exactPos', 'x.exactPos')).toBe(BIG_POS);

    expect(optionalBigIntField(obj, 'missing', 'x.missing')).toBeUndefined();
    expect(optionalBigIntField(obj, 'missing', 'x.missing', null)).toBeNull();
    expect(optionalBigIntField(obj, 'exactPos', 'x.exactPos')).toBe(BIG_POS);

    // Reject non-integer tokens even when IEEE-754 equals a safe integer (`10.0`, `1e5`).
    expect(() => bigIntField(obj, 'floatDotZero', 'x.floatDotZero')).toThrow(ProtocolError);
    expect(() => bigIntField(obj, 'sciInt', 'x.sciInt')).toThrow(ProtocolError);
    expect(() => bigIntField(obj, 'frac', 'x.frac')).toThrow(ProtocolError);
    expect(() => bigIntField(obj, 'str', 'x.str')).toThrow(ProtocolError);

    // Programmatically constructed JS objects accept safe integers & bigints, reject unsafe numbers.
    const jsObj = {
      safe: 42,
      bi: BIG_POS,
      unsafeNum: 9007199254740992, // 2^53 without raw WeakMap token
      floatNum: 12.25,
    };
    expect(bigIntField(jsObj, 'safe', 'js.safe')).toBe(42n);
    expect(bigIntField(jsObj, 'bi', 'js.bi')).toBe(BIG_POS);
    expect(() => bigIntField(jsObj, 'unsafeNum', 'js.unsafeNum')).toThrow(ProtocolError);
    expect(() => bigIntField(jsObj, 'floatNum', 'js.floatNum')).toThrow(ProtocolError);
  });

  it('validates time_epoch with uint53 / safeNonNegInt bounds', () => {
    expect(uint53(0, 'time_epoch')).toBe(0);
    expect(safeNonNegInt(-0, 'time_epoch')).toBe(0);
    expect(uint53(42, 'time_epoch')).toBe(42);
    expect(uint53(Number.MAX_SAFE_INTEGER, 'time_epoch')).toBe(Number.MAX_SAFE_INTEGER);

    expect(() => uint53(-1, 'time_epoch')).toThrow(ProtocolError);
    expect(() => uint53(1.5, 'time_epoch')).toThrow(ProtocolError);
    expect(() => uint53(Number.MAX_SAFE_INTEGER + 1, 'time_epoch')).toThrow(ProtocolError);
    expect(() => uint53(Number.NaN, 'time_epoch')).toThrow(ProtocolError);
    expect(() => uint53('1', 'time_epoch')).toThrow(ProtocolError);
    expect(() => uint53(1n, 'time_epoch')).toThrow(ProtocolError);
  });

  it('restores all 20 protocol bigint field names above 2^53 and updates wire readers cleanly', () => {
    // Verify all 20 named bigint fields restore >2^53 exact values from parseProtocolJson.
    const all20Names = [
      'sim_ns',
      'step_ns',
      'sample_period_ns',
      'sample_ns',
      'sample_seq',
      'at_ns',
      'started_at_ns',
      'ack_at_ns',
      'cursor_at_ns',
      'from_ns',
      'to_ns',
      'oldest_at_ns',
      'latest_at_ns',
      'dropped_from_ns',
      'dropped_before_ns',
      'first_at_ns',
      'last_at_ns',
      'paused_at_ns',
      'last_sample_ns',
      'last_sample_seq',
    ] as const;
    const all20Raw = `{${all20Names.map((k, i) => `"${k}": ${9007199254740993n + BigInt(i * 2)}`).join(',')}}`;
    const all20Parsed = parseProtocolJson(all20Raw) as Record<string, unknown>;
    all20Names.forEach((k, i) => {
      expect(bigIntField(all20Parsed, k, k)).toBe(9007199254740993n + BigInt(i * 2));
    });

    // 1. StateReport: paused_at_ns & time_epoch
    const stateJson = `{
      "rev": 1,
      "phase": "running",
      "paused": true,
      "paused_at_ms": 1,
      "paused_at_ns": 1844674407370955161,
      "time_epoch": 7,
      "speed": 1,
      "allowed": {}
    }`;
    const state = readStateFields(parseProtocolJson(stateJson) as Record<string, unknown>, 'state');
    expect(state.paused_at_ns).toBe(BIG_POS_3);
    expect(state.time_epoch).toBe(7);

    // 2. CommandReport time_epoch via readLauncherEvent
    const cmdEvJson = `{
      "seq": 1,
      "event": "command",
      "command": "pause",
      "source": "stdin",
      "accepted": true,
      "message": null,
      "ms": null,
      "reason": null,
      "id": 2,
      "at_ms": 10,
      "time_epoch": 9007199254740991
    }`;
    const cmdEv = readLauncherEvent(parseProtocolJson(cmdEvJson), 'ev');
    expect(cmdEv?.event).toBe('command');
    if (cmdEv?.event === 'command') {
      expect(cmdEv.time_epoch).toBe(Number.MAX_SAFE_INTEGER);
    }

    // 3. ValuesMessage WS: sim_ns, time_epoch, holding, peer sample_ns / sample_seq
    const valuesJson = `{
      "type": "values",
      "watch_id": 3,
      "run_id": "run-1",
      "sim_ms": 12,
      "sim_ns": 9007199254740993,
      "time_epoch": 4,
      "paused": true,
      "holding": true,
      "peers": {
        "Engine": {
          "sample_ms": 12,
          "sample_ns": 9007199254740995,
          "sample_seq": 1844674407370955161,
          "values": { "rpm": 1200 }
        }
      }
    }`;
    const wsMsg = readServerMessage(parseProtocolJson(valuesJson));
    expect(wsMsg?.type).toBe('values');
    if (wsMsg?.type === 'values') {
      expect(wsMsg.sim_ns).toBe(BIG_POS);
      expect(wsMsg.time_epoch).toBe(4);
      expect(wsMsg.holding).toBe(true);
      expect(wsMsg.peers['Engine'].sample_ns).toBe(BIG_POS_2);
      expect(wsMsg.peers['Engine'].sample_seq).toBe(BIG_POS_3);
    }

    // 4. CAN retention & summary & frames & buckets & J1939
    const retentionJson = `{
      "available": true,
      "recording": false,
      "closed": true,
      "clean_close": true,
      "max_bytes": 1024,
      "retained_bytes": 512,
      "chunk_count": 1,
      "format": 1,
      "total_frames": 10,
      "retained_frames": 10,
      "dropped_frames": 1,
      "untimed_dropped": 0,
      "oldest_seq": 1,
      "latest_seq": 10,
      "oldest_at_ns": 9007199254740993,
      "latest_at_ns": 9007199254740995,
      "oldest_ms": 1,
      "latest_ms": 2
    }`;
    const ret = readCanRetention(parseProtocolJson(retentionJson), 'retention');
    expect(ret.oldest_at_ns).toBe(BIG_POS);
    expect(ret.latest_at_ns).toBe(BIG_POS_2);

    const summaryJson = `{
      "format": 1,
      "retention": ${retentionJson},
      "networks": [
        {
          "name": "CAN1",
          "total_frames": 10,
          "dropped_frames": 1,
          "untimed_dropped": 0,
          "dropped_from_ns": 9007199254740993,
          "dropped_before_ns": 9007199254740995,
          "dropped_from_ms": 1,
          "dropped_before_ms": 2
        }
      ]
    }`;
    const summary = readCanRunSummary(parseProtocolJson(summaryJson));
    expect(summary.networks[0].dropped_from_ns).toBe(BIG_POS);
    expect(summary.networks[0].dropped_before_ns).toBe(BIG_POS_2);

    const framesJson = `{
      "retention": ${retentionJson},
      "networks": ["CAN1"],
      "items": [
        {
          "seq": 1,
          "at_ns": 9007199254740993,
          "at_ms": 1,
          "network": "CAN1",
          "id": 256,
          "id_hex": "0x100",
          "extended": false,
          "dlc": 8,
          "data": "0102030405060708",
          "rtr": false,
          "fd": false,
          "j1939": null
        }
      ],
      "has_more": false,
      "scan_limited": false,
      "cursor_seq": null,
      "scanned_chunks": 1,
      "skipped_chunks": 0,
      "total_chunks_in_range": 1,
      "requested_evicted": false
    }`;
    const frames = readCanFramesQuery(parseProtocolJson(framesJson));
    expect(frames.items[0].at_ns).toBe(BIG_POS);

    const bucketsJson = `{
      "retention": ${retentionJson},
      "from_ns": 9007199254740993,
      "to_ns": 9007199254740995,
      "from_ms": 1,
      "to_ms": 2,
      "buckets": [
        {
          "from_ns": 9007199254740993,
          "to_ns": 9007199254740995,
          "from_ms": 1,
          "to_ms": 2,
          "count": 1,
          "first_seq": 1,
          "last_seq": 1
        }
      ],
      "approximate": false,
      "complete": true,
      "cursor_seq": null
    }`;
    const buckets = readCanBuckets(parseProtocolJson(bucketsJson));
    expect(buckets.from_ns).toBe(BIG_POS);
    expect(buckets.to_ns).toBe(BIG_POS_2);
    expect(buckets.buckets[0].from_ns).toBe(BIG_POS);
    expect(buckets.buckets[0].to_ns).toBe(BIG_POS_2);

    const j1939Json = `{
      "retention": ${retentionJson},
      "networks": ["CAN1"],
      "items": [
        {
          "seq": 1,
          "first_seq": 1,
          "last_seq": 2,
          "at_ns": 9007199254740993,
          "at_ms": 1,
          "started_at_ns": 9007199254740995,
          "started_at_ms": 1,
          "ack_at_ns": 1844674407370955161,
          "ack_at_ms": 2,
          "network": "CAN1",
          "transport": "rts_cts",
          "status": "complete",
          "abort_reason": 0,
          "priority": 6,
          "pgn": 65226,
          "pgn_hex": "0xFECA",
          "pdu1": false,
          "sa": 0,
          "sa_hex": "0x00",
          "da": 255,
          "da_hex": "0xFF",
          "da_kind": "global",
          "length": 8,
          "expected_length": 8,
          "packets_expected": 1,
          "packets_received": 1,
          "frame_count": 2,
          "retransmit_count": 0,
          "conflicting_packets": 0,
          "data": "0102030405060708"
        }
      ],
      "has_more": true,
      "scan_limited": false,
      "cursor_at_ns": 9007199254740993,
      "cursor_seq": 1,
      "skipped_non_j1939_frames": 0,
      "scanned_chunks": 1,
      "skipped_chunks": 0,
      "total_chunks_in_range": 1,
      "requested_evicted": false
    }`;
    const j1939 = readCanJ1939Messages(parseProtocolJson(j1939Json));
    expect(j1939.cursor_at_ns).toBe(BIG_POS);
    expect(j1939.items[0].at_ns).toBe(BIG_POS);
    expect(j1939.items[0].started_at_ns).toBe(BIG_POS_2);
    expect(j1939.items[0].ack_at_ns).toBe(BIG_POS_3);

    // 5. CanExportCreateResponse
    const exportJson = `{
      "instance": "inst-1",
      "run_id": "run-1",
      "export_id": "exp-1",
      "filename": "can.asc",
      "size_bytes": 128,
      "api_download_path": "/api/runs/run-1/can/exports/exp-1/download",
      "download_url": "/api/runs/run-1/can/exports/exp-1/download",
      "scope": {
        "format": "asc",
        "networks": null,
        "can_ids": null,
        "can_id_prefix": null,
        "extended": null,
        "rtr": null,
        "fd": null,
        "pgns": null,
        "sas": null,
        "das": null,
        "da_kind": null,
        "from_ns": 9007199254740993,
        "to_ns": 9007199254740995,
        "on_unsupported": "error"
      },
      "report": {
        "format": "asc",
        "execution": {
          "complete": true,
          "matched_frames": 4,
          "written_frames": 4,
          "skipped_frames": 0,
          "first_seq": 1,
          "last_seq": 4,
          "first_at_ns": 9007199254740993,
          "last_at_ns": 9007199254740995
        },
        "source_gaps": {
          "may_have_gaps": true,
          "clean_close": true,
          "requested_evicted": false,
          "matching_networks_have_untimed_drops": false,
          "matching_networks_untimed_dropped": 0,
          "recording_dropped_frames": 1,
          "recording_untimed_dropped": 0,
          "affected_networks": [
            {
              "network": "CAN1",
              "dropped_frames": 1,
              "dropped_from_ns": 9007199254740993,
              "dropped_before_ns": 9007199254740995,
              "untimed_dropped": 0,
              "evicted_in_scope": false
            }
          ]
        },
        "conversion": {
          "has_value_or_frame_loss": false,
          "value_losses": {},
          "skipped_frames": 0,
          "skipped_reasons": {},
          "omitted_source_fields": [],
          "assumed_target_defaults": [],
          "format_metadata": {}
        }
      }
    }`;
    const exp = readCanExportCreateResponse(parseProtocolJson(exportJson));
    expect(exp.scope.from_ns).toBe(BIG_POS);
    expect(exp.scope.to_ns).toBe(BIG_POS_2);
    expect(exp.report.execution.first_at_ns).toBe(BIG_POS);
    expect(exp.report.execution.last_at_ns).toBe(BIG_POS_2);
    expect(exp.report.source_gaps.affected_networks[0].dropped_from_ns).toBe(BIG_POS);
    expect(exp.report.source_gaps.affected_networks[0].dropped_before_ns).toBe(BIG_POS_2);
  });

  it('serializes bigint and number ns query params cleanly', () => {
    const bucketsUrl = buildCanBucketsQueryPath('run-1', {
      from_ns: BIG_POS,
      to_ns: BIG_POS_2,
    });
    expect(bucketsUrl).toContain('from_ns=9007199254740993');
    expect(bucketsUrl).toContain('to_ns=9007199254740995');

    const j1939Url = buildCanJ1939MessagesPath('run-1', {
      before_at_ns: BIG_POS,
      after_at_ns: 123.9,
    });
    expect(j1939Url).toContain('before_at_ns=9007199254740993');
    expect(j1939Url).toContain('after_at_ns=123');
  });

  it('parses TimeCommandDecision and ServerProblem mutated detail cleanly', () => {
    const timeAnswer = readTimeResponse(
      parseProtocolJson(
        JSON.stringify({
          run_id: 'run-1',
          command: { command: 'step', id: null },
          decision: {
            accepted: false,
            command: 'step',
            id: null,
            seq: 12,
            reason: 'epoch-mismatch',
            message: 'Time epoch changed',
            ms: 10,
            time_epoch: 5,
          },
        }),
      ),
    );
    expect(timeAnswer.decision).toEqual({
      accepted: false,
      command: 'step',
      id: null,
      seq: 12,
      reason: 'epoch-mismatch',
      message: 'Time epoch changed',
      ms: 10,
      time_epoch: 5,
    });

    const problem = readServerProblem(
      parseProtocolJson(
        JSON.stringify({
          code: 'epoch-mismatch',
          message: 'stale',
          detail: { mutated: false, expected_epoch: 4 },
        }),
      ),
      'problem',
    );
    expect(problem.mutated).toBe(false);
    expect((problem.detail as Record<string, unknown>)['mutated']).toBe(false);
  });
});
