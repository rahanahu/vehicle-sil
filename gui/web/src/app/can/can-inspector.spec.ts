import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { CanFrame, CanJ1939MessageItem } from '@vehicle-sil/gui-client';
import {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  createLazyCanFrame,
  type CanCodecDecodedSignal,
  type CanCodecDecodeResponse,
  type CanJ1939ConstituentFrame,
  type CanJ1939MessageDetailResponse,
} from '@vehicle-sil/gui-client/can';
import { CanInspector, SelectedLatestMeta } from './can-inspector';
import { formatInspectorPhysical } from './can-format';
import { CanTraceMode } from './can-search';

@Component({
  imports: [CanInspector],
  template: `
    <app-can-inspector
      [frame]="frame()"
      [latestMeta]="latestMeta()"
      [mode]="mode()"
      [j1939Message]="j1939Message()"
      [j1939Detail]="j1939Detail()"
      [j1939DetailLoading]="j1939DetailLoading()"
      [j1939DetailError]="j1939DetailError()"
      [decodeResult]="decodeResult()"
      [decodeLoading]="decodeLoading()"
      [decodeError]="decodeError()"
      [codecCountForBus]="codecCountForBus()"
      [j1939CodecCountForBus]="j1939CodecCountForBus()"
      [timelineUrl]="timelineUrl()"
      [canOpenInRunTimeline]="canOpenInRunTimeline()"
      [standaloneTimelineHref]="standaloneTimelineHref()"
      (closeInspector)="closedCount.update((n) => n + 1)"
      (openTimelineAt)="openedTimelineAt.set($event)"
      (jumpToRawFrame)="jumpedFrame.set($event)"
      (switchMode)="switchedMode.set($event)"
    />
  `,
})
class CanInspectorHost {
  readonly frame = signal<CanFrame | null>(null);
  readonly latestMeta = signal<SelectedLatestMeta | null>(null);
  readonly mode = signal<CanTraceMode>('raw');
  readonly j1939Message = signal<CanJ1939MessageItem | null>(null);
  readonly j1939Detail = signal<CanJ1939MessageDetailResponse | null>(null);
  readonly j1939DetailLoading = signal(false);
  readonly j1939DetailError = signal<string | null>(null);
  readonly decodeResult = signal<CanCodecDecodeResponse | null>(null);
  readonly decodeLoading = signal(false);
  readonly decodeError = signal<string | null>(null);
  readonly codecCountForBus = signal(0);
  readonly j1939CodecCountForBus = signal(0);
  readonly timelineUrl = signal<string | null>(null);
  readonly canOpenInRunTimeline = signal(false);
  readonly standaloneTimelineHref = signal<string | null>(null);

  readonly closedCount = signal(0);
  readonly openedTimelineAt = signal<number | null>(null);
  readonly jumpedFrame = signal<CanJ1939ConstituentFrame | null>(null);
  readonly switchedMode = signal<CanTraceMode | null>(null);
}

describe('CanInspector', () => {
  let fixture: ComponentFixture<CanInspectorHost>;
  let host: CanInspectorHost;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CanInspectorHost],
    }).compileComponents();
    fixture = TestBed.createComponent(CanInspectorHost);
    host = fixture.componentInstance;
    fixture.detectChanges();
  });

  const byId = (id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${id}"]`);

  const makeJ1939Message = (overrides: Partial<CanJ1939MessageItem> = {}): CanJ1939MessageItem => ({
    seq: 12,
    first_seq: 12,
    last_seq: 12,
    at_ns: 12_000_000n,
    at_ms: 12,
    started_at_ns: 12_000_000n,
    started_at_ms: 12,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    priority: 3,
    pgn: 0xf004,
    pgn_hex: '0xF004',
    pdu1: false,
    sa: 0,
    sa_hex: '0x00',
    da: null,
    da_hex: null,
    da_kind: 'none',
    length: 8,
    expected_length: 8,
    packets_expected: 0,
    packets_received: 0,
    frame_count: 1,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '000000E02E000000',
    ...overrides,
  });

  it('renders nothing when neither frame nor j1939Message is selected', () => {
    expect(byId('can-inspector')).toBeNull();
  });

  it('renders Raw + Latest metadata, highlights changed bytes, and emits close & timeline actions', () => {
    const frame = createLazyCanFrame(
      {
        seq: 42,
        atMs: 125.5,
        deltaMs: 10.25,
        netIdx: 0,
        id: 0x0cf00400,
        flags: CAN_FLAG_EXTENDED | CAN_FLAG_FD,
        dlc: 4,
        dataHex: '41424344',
      },
      ['CAN1'],
    );
    host.frame.set(frame);
    host.latestMeta.set({
      key: 'CAN1|1|0x0CF00400',
      prevDataSpaced: '41 42 00 44',
      changedBytes: [false, false, true, false],
      changedByteCount: 1,
      lengthChanged: true,
      count: 7,
      lastIntervalMs: 10,
    });
    host.timelineUrl.set('api/timeline/run-1');
    host.canOpenInRunTimeline.set(true);
    host.standaloneTimelineHref.set('timeline/?src=%2Fapi%2Ftimeline%2Frun-1&at=125.5&lang=ja');
    fixture.detectChanges();

    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('125.500');
    expect(byId('inspector-bus')?.textContent?.trim()).toBe('CAN1');
    expect(byId('inspector-raw-id')?.textContent).toContain('0x0CF00400');
    expect(byId('inspector-latest-meta')).not.toBeNull();
    expect(byId('inspector-prev-data')?.textContent?.trim()).toBe('41 42 00 44');
    expect(byId('inspector-count')?.textContent?.trim()).toBe('7');
    expect(byId('inspector-j1939')).not.toBeNull();
    expect(byId('inspector-pgn')?.textContent).toContain('0xF004');
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('.byte-changed').length).toBe(1);

    byId('can-open-timeline-at')!.click();
    expect(host.openedTimelineAt()).toBe(125.5);

    byId('inspector-close')!.click();
    expect(host.closedCount()).toBe(1);
  });

  it('renders reconstructed J1939 detail and emits jumpToRawFrame when clicking a constituent frame', () => {
    const msg = makeJ1939Message({
      seq: 9,
      first_seq: 20,
      last_seq: 22,
      at_ns: 22_000_000n,
      at_ms: 22,
      started_at_ns: 20_000_000n,
      started_at_ms: 20,
      ack_at_ns: 30_000_000n,
      ack_at_ms: 30,
      transport: 'rts_cts',
      priority: 6,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 4,
      expected_length: 4,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 2,
      data: '01020304',
    });
    const constituent: CanJ1939ConstituentFrame = {
      frame: {
        seq: 21,
        at_ns: 21_000_000n,
        at_ms: 21,
        network: 'CAN1',
        id: 0x1cec1021,
        id_hex: '0x1CEC1021',
        extended: true,
        dlc: 8,
        data: '110101FFFFCEFE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
      role: 'cts',
      tp_seq: null,
      retransmit: false,
      conflicting: false,
      bad_packet: false,
      from_responder: true,
      direction: 'responder',
    };
    const detail: CanJ1939MessageDetailResponse = {
      retention: {
        available: true,
        recording: false,
        closed: true,
        clean_close: true,
        max_bytes: 1024,
        retained_bytes: 256,
        chunk_count: 1,
        total_frames: 22,
        retained_frames: 22,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 22,
        oldest_at_ns: 1_000_000n,
        latest_at_ns: 30_000_000n,
        oldest_ms: 1,
        latest_ms: 30,
      },
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: msg,
      frames: [constituent],
    };

    host.j1939Message.set(msg);
    host.j1939Detail.set(detail);
    fixture.detectChanges();

    expect(byId('can-inspector')?.getAttribute('data-inspector-kind')).toBe('j1939-message');
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('22.000');
    expect(byId('inspector-j1939-ack-time')?.textContent?.trim()).toBe('30.000');
    expect(byId('inspector-j1939-payload')?.textContent?.trim()).toBe('01 02 03 04');

    const rowBtn = byId('inspector-j1939-frame-row')!;
    expect(rowBtn.getAttribute('data-seq')).toBe('21');
    expect(rowBtn.getAttribute('data-role')).toBe('cts');
    rowBtn.click();
    expect(host.jumpedFrame()).toEqual(constituent);
  });

  function sampleSignal(overrides: Partial<CanCodecDecodedSignal> = {}): CanCodecDecodedSignal {
    return {
      name: 'EngineSpeed',
      state: 'valid',
      raw: '12000',
      raw_hex: '0x2EE0',
      physical: 1500,
      unit: 'rpm',
      enum_name: null,
      special_name: null,
      spn: 190,
      start_bit: 24,
      length: 16,
      byte_order: 'little',
      signed: false,
      scale: 0.125,
      offset: 0,
      raw_min: '0',
      raw_max: '65535',
      comment: '',
      ...overrides,
    };
  }

  function sampleFrame(network = 'CAN1'): CanFrame {
    return createLazyCanFrame(
      {
        seq: 100,
        atMs: 50,
        deltaMs: 10,
        netIdx: 0,
        id: 0x0cf00400,
        flags: CAN_FLAG_EXTENDED,
        dlc: 8,
        dataHex: '000000E02E000000',
      },
      [network],
    );
  }

  it('renders decoded signals preserving 64-bit raw strings verbatim along with enums and signal states', () => {
    host.frame.set(sampleFrame('CAN1'));
    host.codecCountForBus.set(1);
    host.decodeResult.set({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-1',
      filename: 'powertrain.dbc',
      definition: {
        name: 'EEC1',
        comment: '',
        match_kind: 'raw',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        can_id: 0x0cf00400,
        can_id_hex: '0x0CF00400',
        extended: true,
        sa: 0,
        da: null,
        length: 8,
      },
      payload_length: 8,
      expected_length: 8,
      reason: null,
      signals: [
        sampleSignal(),
        sampleSignal({
          name: 'MaxU64Counter',
          raw: '18446744073709551615',
          raw_hex: '0xFFFFFFFFFFFFFFFF',
          physical: null,
          unit: '',
          spn: null,
          start_bit: 0,
          length: 64,
        }),
        sampleSignal({
          name: 'MinI64Counter',
          raw: '-9223372036854775808',
          raw_hex: '0x8000000000000000',
          physical: null,
          unit: '',
          signed: true,
          spn: null,
          start_bit: 0,
          length: 64,
        }),
        sampleSignal({
          name: 'GearState',
          raw: '2',
          raw_hex: '0x02',
          physical: 2,
          unit: '',
          enum_name: 'Drive',
          spn: null,
          start_bit: 8,
          length: 4,
        }),
        sampleSignal({
          name: 'SensorNA',
          state: 'not_available',
          raw: '255',
          raw_hex: '0xFF',
          physical: null,
          unit: '',
          spn: 512,
          start_bit: 16,
          length: 8,
        }),
        sampleSignal({
          name: 'SensorErr',
          state: 'error',
          raw: '254',
          raw_hex: '0xFE',
          physical: null,
          unit: '',
          spn: 513,
          start_bit: 16,
          length: 8,
        }),
        sampleSignal({
          name: 'SensorSpecial',
          state: 'special',
          special_name: 'OverrideActive',
          raw: '251',
          raw_hex: '0xFB',
          physical: null,
          unit: '',
          spn: null,
          start_bit: 16,
          length: 8,
        }),
        sampleSignal({
          name: 'SensorOor',
          state: 'out_of_range',
          raw: '250',
          raw_hex: '0xFA',
          physical: 250,
          unit: '%',
          spn: null,
          start_bit: 16,
          length: 8,
        }),
      ],
    });
    fixture.detectChanges();

    expect(byId('inspector-signals')).not.toBeNull();
    expect(byId('inspector-signals-definition')?.textContent).toContain('EEC1');
    expect(byId('inspector-signals-definition')?.textContent).toContain('powertrain.dbc');

    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
        '[data-testid="inspector-signal-row"]',
      ),
    ];
    expect(rows.length).toBe(8);

    // Physical + unit + SPN
    expect(rows[0].textContent).toContain('EngineSpeed');
    expect(rows[0].textContent).toContain('SPN 190');
    expect(
      rows[0].querySelector('[data-testid="inspector-signal-physical"]')?.textContent,
    ).toContain('1500 rpm');
    expect(rows[0].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '12000',
    );
    expect(rows[0].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '0x2EE0',
    );

    // 64-bit unsigned & signed exact decimal strings (never coerced through Number())
    expect(rows[1].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '18446744073709551615',
    );
    expect(rows[1].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '0xFFFFFFFFFFFFFFFF',
    );
    expect(rows[2].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '-9223372036854775808',
    );
    expect(rows[2].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '0x8000000000000000',
    );

    // Enum name
    expect(
      rows[3].querySelector('[data-testid="inspector-signal-physical"]')?.textContent,
    ).toContain('Drive');

    // Signal states
    expect(
      rows[4].querySelector('[data-testid="inspector-signal-state"]')?.textContent?.trim(),
    ).toBe('NotAvailable');
    expect(
      rows[5].querySelector('[data-testid="inspector-signal-state"]')?.textContent?.trim(),
    ).toBe('Error');
    expect(
      rows[6].querySelector('[data-testid="inspector-signal-state"]')?.textContent?.trim(),
    ).toBe('OverrideActive');
    expect(
      rows[7].querySelector('[data-testid="inspector-signal-state"]')?.getAttribute('data-state'),
    ).toBe('out_of_range');
  });

  it('guards Q3 J1939 incomplete/in_progress/aborted TP transfers and never renders physical signals', () => {
    const baseMsg = makeJ1939Message({
      seq: 5,
      first_seq: 10,
      last_seq: 11,
      at_ns: 11_000_000n,
      at_ms: 11,
      started_at_ns: 10_000_000n,
      started_at_ms: 10,
      transport: 'bam',
      status: 'in_progress',
      priority: 6,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global',
      length: 0,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 1,
      frame_count: 2,
      data: '',
    });

    // Even if a stale/decoded response were passed, incomplete J1939 status MUST suppress signal table
    host.j1939Message.set(baseMsg);
    host.codecCountForBus.set(1);
    host.decodeResult.set({
      kind: 'j1939',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: 'in_progress',
      source_id: 'codec-1',
      filename: 'dm1.yaml',
      definition: null,
      payload_length: 7,
      expected_length: 14,
      reason: null,
      signals: [sampleSignal({ name: 'ShouldNeverShow', physical: 999 })],
    });
    fixture.detectChanges();

    expect(byId('inspector-signals-transfer-incomplete')).not.toBeNull();
    expect(byId('inspector-signals-table')).toBeNull();
    expect(byId('inspector-signal-row')).toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('ShouldNeverShow');

    // Also verify aborted_by_sender status
    host.j1939Message.set({ ...baseMsg, status: 'aborted_by_sender', abort_reason: 3 });
    host.decodeResult.set({
      kind: 'j1939',
      network: 'CAN1',
      matched: false,
      status: 'transfer_incomplete',
      transfer_status: 'aborted_by_sender',
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 0,
      expected_length: 14,
      reason: 'transfer aborted',
      signals: [],
    });
    fixture.detectChanges();

    expect(byId('inspector-signals-transfer-incomplete')).not.toBeNull();
    expect(byId('inspector-signals-table')).toBeNull();
  });

  it('renders loading, error, unmatched, payload_too_short, rtr_frame, and no-codec states cleanly', () => {
    host.frame.set(sampleFrame('CAN2'));
    host.codecCountForBus.set(0);
    fixture.detectChanges();
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN2');

    host.codecCountForBus.set(1);
    host.decodeLoading.set(true);
    fixture.detectChanges();
    expect(byId('inspector-signals-loading')).not.toBeNull();

    host.decodeLoading.set(false);
    host.decodeError.set('HTTP 503 codec-unavailable');
    fixture.detectChanges();
    expect(byId('inspector-signals-error')?.textContent).toContain('HTTP 503 codec-unavailable');

    host.decodeError.set(null);
    for (const status of ['unmatched', 'payload_too_short', 'rtr_frame'] as const) {
      host.decodeResult.set({
        kind: 'raw',
        network: 'CAN2',
        matched: status === 'payload_too_short',
        status,
        transfer_status: null,
        source_id: null,
        filename: null,
        definition: null,
        payload_length: 2,
        expected_length: status === 'payload_too_short' ? 8 : null,
        reason: null,
        signals: [],
      });
      fixture.detectChanges();
      expect(byId('inspector-signals-empty')).not.toBeNull();
      expect(byId('inspector-signals-table')).toBeNull();
    }
  });

  it('collapses raw Hex/ASCII disclosure by default when decoded signals are present and expands when absent', () => {
    const disclosure = () => byId('inspector-payload-disclosure') as HTMLDetailsElement | null;

    // Without decoded signals: disclosure is open by default so raw bytes are immediately visible
    host.frame.set(sampleFrame('CAN1'));
    host.codecCountForBus.set(1);
    host.decodeResult.set(null);
    fixture.detectChanges();
    expect(disclosure()?.open).toBe(true);
    expect(byId('inspector-meta')).not.toBeNull();

    // With decoded signals: disclosure collapses by default so Decoded Signals stay above the fold
    host.decodeResult.set({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-1',
      filename: 'powertrain.dbc',
      definition: null,
      payload_length: 8,
      expected_length: 8,
      reason: null,
      signals: [sampleSignal()],
    });
    fixture.detectChanges();
    expect(disclosure()?.open).toBe(false);
    expect(byId('inspector-signals-table')).not.toBeNull();

    // Reconstructed complete J1939 message also collapses payload disclosure when signals exist
    const completeMsg = makeJ1939Message();
    host.frame.set(null);
    host.j1939Message.set(completeMsg);
    fixture.detectChanges();
    expect(disclosure()?.open).toBe(false);

    // Clearing decode result re-expands disclosure
    host.decodeResult.set(null);
    fixture.detectChanges();
    expect(disclosure()?.open).toBe(true);
  });

  it('formats inspector physical values without IEEE 754 noise while keeping 64-bit raw and enum strings untouched', () => {
    expect(formatInspectorPhysical(24.200000000000003)).toBe('24.2');
    expect(formatInspectorPhysical(0.30000000000000004)).toBe('0.3');
    expect(formatInspectorPhysical(0.000125)).toBe('0.000125');
    expect(formatInspectorPhysical(1500)).toBe('1500');
    expect(formatInspectorPhysical(-0)).toBe('0');
    expect(formatInspectorPhysical(Number.NaN)).toBe('—');
    expect(formatInspectorPhysical(Number.POSITIVE_INFINITY)).toBe('—');

    host.frame.set(sampleFrame('CAN1'));
    host.codecCountForBus.set(1);
    host.decodeResult.set({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-1',
      filename: 'powertrain.dbc',
      definition: null,
      payload_length: 8,
      expected_length: 8,
      reason: null,
      signals: [
        sampleSignal({
          name: 'BatteryVoltage',
          raw: '242',
          raw_hex: '0xF2',
          physical: 24.200000000000003,
          unit: 'V',
        }),
        sampleSignal({
          name: 'DutyRatio',
          raw: '3',
          raw_hex: '0x03',
          physical: 0.30000000000000004,
          unit: '',
          enum_name: 'LowDuty',
        }),
        sampleSignal({
          name: 'ExactU64',
          raw: '18446744073709551615',
          raw_hex: '0xFFFFFFFFFFFFFFFF',
          physical: 18446744073709552000,
          unit: '',
          length: 64,
        }),
      ],
    });
    fixture.detectChanges();

    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
        '[data-testid="inspector-signal-row"]',
      ),
    ];
    expect(
      rows[0].querySelector('[data-testid="inspector-signal-physical"]')?.textContent?.trim(),
    ).toBe('24.2 V');
    expect(
      rows[1].querySelector('[data-testid="inspector-signal-physical"]')?.textContent,
    ).toContain('LowDuty');
    expect(rows[1].querySelector('.sig-phys')?.textContent?.trim()).toBe('0.3');
    expect(rows[2].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '18446744073709551615',
    );
    expect(rows[2].querySelector('[data-testid="inspector-signal-raw"]')?.textContent).toContain(
      '0xFFFFFFFFFFFFFFFF',
    );
  });

  it('orders Decoded signals first in insp-body (after incomplete J1939 banner when present) before insp-meta and payload collapse', () => {
    const orderInBody = (testids: string[]) => {
      const body = (fixture.nativeElement as HTMLElement).querySelector('.insp-body')!;
      const els = testids.map((id) => body.querySelector(`[data-testid="${id}"]`)!);
      for (const el of els) expect(el).not.toBeNull();
      for (let i = 0; i + 1 < els.length; i++) {
        const pos = els[i].compareDocumentPosition(els[i + 1]);
        expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    };

    // Raw CAN frame: signals -> meta -> payload disclosure
    host.frame.set(sampleFrame('CAN1'));
    host.decodeResult.set(null);
    fixture.detectChanges();
    orderInBody(['inspector-signals', 'inspector-meta', 'inspector-payload-disclosure']);

    // Complete J1939 message: signals -> meta -> payload disclosure -> constituent frames
    const completeMsg = makeJ1939Message({
      seq: 14,
      first_seq: 14,
      last_seq: 14,
      at_ns: 14_000_000n,
      at_ms: 14,
      started_at_ns: 14_000_000n,
      started_at_ms: 14,
    });
    host.frame.set(null);
    host.j1939Message.set(completeMsg);
    fixture.detectChanges();
    orderInBody([
      'inspector-signals',
      'inspector-meta',
      'inspector-payload-disclosure',
      'inspector-j1939-frames',
    ]);

    // Incomplete J1939 message: incomplete banner -> signals -> meta -> constituent frames
    host.j1939Message.set({ ...completeMsg, status: 'aborted_by_sender', abort_reason: 2 });
    fixture.detectChanges();
    orderInBody([
      'inspector-j1939-incomplete-note',
      'inspector-signals',
      'inspector-meta',
      'inspector-j1939-frames',
    ]);
  });

  it('guides users to the J1939 tab on unmatched 29-bit Raw frames when J1939 codecs exist on the bus without claiming a match', () => {
    const extFrame = createLazyCanFrame(
      {
        seq: 50,
        atMs: 800,
        deltaMs: 10,
        netIdx: 0,
        id: 0x18feee00,
        flags: CAN_FLAG_EXTENDED,
        dlc: 8,
        dataHex: '5000000000000000',
      },
      ['J1939_CAN'],
    );
    const stdFrame = createLazyCanFrame(
      {
        seq: 51,
        atMs: 800,
        deltaMs: 10,
        netIdx: 0,
        id: 0x123,
        flags: 0,
        dlc: 8,
        dataHex: '5000000000000000',
      },
      ['J1939_CAN'],
    );
    const fdExtFrame = createLazyCanFrame(
      {
        seq: 52,
        atMs: 800,
        deltaMs: 10,
        netIdx: 0,
        id: 0x18feee00,
        flags: CAN_FLAG_EXTENDED | CAN_FLAG_FD,
        dlc: 8,
        dataHex: '5000000000000000',
      },
      ['J1939_CAN'],
    );
    const unmatched: CanCodecDecodeResponse = {
      kind: 'raw',
      network: 'J1939_CAN',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 8,
      expected_length: null,
      reason: null,
      signals: [],
    };

    // Raw mode + 29-bit extended frame + unmatched + J1939 codecs on bus -> shows non-overclaiming guidance + switch button
    host.mode.set('raw');
    host.frame.set(extFrame);
    host.codecCountForBus.set(1);
    host.j1939CodecCountForBus.set(2);
    host.decodeResult.set(unmatched);
    fixture.detectChanges();

    const guidance = byId('inspector-j1939-decode-guidance');
    expect(guidance).not.toBeNull();
    expect(guidance!.textContent).toContain('J1939_CAN');
    expect(guidance!.textContent).toContain('2');
    expect(guidance!.textContent).toContain('J1939');
    expect(guidance!.textContent).toContain('PGN');
    expect(guidance!.textContent).toContain('TP');
    expect(guidance!.textContent).not.toContain('一致しました');
    byId('inspector-switch-j1939')!.click();
    expect(host.switchedMode()).toBe('j1939');

    // No J1939 codecs on bus -> hidden
    host.j1939CodecCountForBus.set(0);
    fixture.detectChanges();
    expect(byId('inspector-j1939-decode-guidance')).toBeNull();

    // Standard 11-bit frame -> hidden
    host.j1939CodecCountForBus.set(2);
    host.frame.set(stdFrame);
    fixture.detectChanges();
    expect(byId('inspector-j1939-decode-guidance')).toBeNull();

    // CAN FD extended frame -> hidden
    host.frame.set(fdExtFrame);
    fixture.detectChanges();
    expect(byId('inspector-j1939-decode-guidance')).toBeNull();

    // Already in J1939 mode -> hidden
    host.frame.set(extFrame);
    host.mode.set('j1939');
    fixture.detectChanges();
    expect(byId('inspector-j1939-decode-guidance')).toBeNull();
  });
});
