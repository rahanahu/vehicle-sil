import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CanFrame,
  CanJ1939ConstituentFrame,
  CanJ1939MessageDetailResponse,
  CanJ1939MessageItem,
  createLazyCanFrame,
} from '@vehicle-sil/gui-client';
import { CanInspector, SelectedLatestMeta } from './can-inspector';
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
      [timelineUrl]="timelineUrl()"
      [canOpenInRunTimeline]="canOpenInRunTimeline()"
      [standaloneTimelineHref]="standaloneTimelineHref()"
      (closeInspector)="closedCount.update((n) => n + 1)"
      (openTimelineAt)="openedTimelineAt.set($event)"
      (jumpToRawFrame)="jumpedFrame.set($event)"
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
  readonly timelineUrl = signal<string | null>(null);
  readonly canOpenInRunTimeline = signal(false);
  readonly standaloneTimelineHref = signal<string | null>(null);

  readonly closedCount = signal(0);
  readonly openedTimelineAt = signal<number | null>(null);
  readonly jumpedFrame = signal<CanJ1939ConstituentFrame | null>(null);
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
    const msg: CanJ1939MessageItem = {
      seq: 9,
      first_seq: 20,
      last_seq: 22,
      at_ns: 22_000_000,
      at_ms: 22,
      started_at_ns: 20_000_000,
      started_at_ms: 20,
      ack_at_ns: 30_000_000,
      ack_at_ms: 30,
      network: 'CAN1',
      transport: 'rts_cts',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      pdu1: false,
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
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '01020304',
    };
    const constituent: CanJ1939ConstituentFrame = {
      frame: {
        seq: 21,
        at_ns: 21_000_000,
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
        oldest_at_ns: 1_000_000,
        latest_at_ns: 30_000_000,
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
});
