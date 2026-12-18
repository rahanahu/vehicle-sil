import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { CanExportCreateRequest, CanExportCreateResponse } from '@vehicle-sil/gui-client/can';
import { CanExportPanel } from './can-export-panel';
import { CanTraceMode } from './can-search';

function makeExportResp(overrides: Partial<CanExportCreateResponse> = {}): CanExportCreateResponse {
  return {
    instance: 'inst-1',
    run_id: 'run-42',
    export_id: 'exp-1',
    filename: 'brake_test-run-42.asc',
    size_bytes: 2048,
    api_download_path: 'api/runs/run-42/can/exports/exp-1',
    download_url: 'can-exports/ticket-abc/brake_test-run-42.asc',
    scope: {
      format: 'asc',
      networks: null,
      can_ids: null,
      extended: null,
      rtr: null,
      fd: null,
      pgns: null,
      sas: null,
      das: null,
      da_kind: null,
      from_ns: null,
      to_ns: null,
      on_unsupported: 'error',
    },
    report: {
      format: 'asc',
      execution: {
        complete: true,
        matched_frames: 12,
        written_frames: 12,
        skipped_frames: 0,
        first_seq: 1,
        last_seq: 12,
        first_at_ns: 1_000_000n,
        last_at_ns: 12_500_000n,
      },
      source_gaps: {
        may_have_gaps: false,
        clean_close: true,
        requested_evicted: false,
        matching_networks_have_untimed_drops: false,
        matching_networks_untimed_dropped: 0,
        recording_dropped_frames: 0,
        recording_untimed_dropped: 0,
        affected_networks: [],
      },
      conversion: {
        has_value_or_frame_loss: false,
        value_losses: {},
        skipped_frames: 0,
        skipped_reasons: {},
        omitted_source_fields: ['seq', 'network_name_per_frame'],
        assumed_target_defaults: ['header_epoch_date', 'direction_rx'],
        format_metadata: { channel_map: { '1': 'CAN1', '2': 'CAN2' } },
      },
    },
    ...overrides,
  };
}

@Component({
  imports: [CanExportPanel],
  template: `
    <app-can-export-panel
      [runId]="runId()"
      [recordingTitle]="recordingTitle()"
      [availableBuses]="availableBuses()"
      [currentBusFilter]="currentBusFilter()"
      [mode]="mode()"
      [hasActiveJ1939Filters]="hasActiveJ1939Filters()"
      [hasActiveRawNonBusFilters]="hasActiveRawNonBusFilters()"
      [visibleTimeSpanMs]="visibleTimeSpanMs()"
      [busy]="busy()"
      [result]="result()"
      [error]="error()"
      (exportRequest)="requests.push($event)"
      (closePanel)="closedCount = closedCount + 1"
    />
  `,
})
class CanExportPanelHost {
  readonly runId = signal('run-42');
  readonly recordingTitle = signal<string | null>('scenarios/brake.yaml');
  readonly availableBuses = signal<readonly string[]>(['CAN1', 'CAN2']);
  readonly currentBusFilter = signal('');
  readonly mode = signal<CanTraceMode>('raw');
  readonly hasActiveJ1939Filters = signal(false);
  readonly hasActiveRawNonBusFilters = signal(false);
  readonly visibleTimeSpanMs = signal<{
    readonly fromMs: number | null;
    readonly toMs: number | null;
  }>({ fromMs: 10, toMs: 25.5 });
  readonly busy = signal(false);
  readonly result = signal<CanExportCreateResponse | null>(null);
  readonly error = signal<string | null>(null);

  readonly requests: CanExportCreateRequest[] = [];
  closedCount = 0;
}

describe('CanExportPanel', () => {
  let fixture: ComponentFixture<CanExportPanelHost>;
  let host: CanExportPanelHost;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CanExportPanelHost],
    }).compileComponents();
    fixture = TestBed.createComponent(CanExportPanelHost);
    host = fixture.componentInstance;
    fixture.detectChanges();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
    el().querySelector<T>(`[data-testid="${id}"]`);

  it('displays explicit scope, supports visible-window / reset / bus / on_unsupported, and validates range', () => {
    expect(byId('can-export-scope-run')?.textContent).toContain('run-42');
    expect(byId('can-export-scope-run')?.textContent).toContain('scenarios/brake.yaml');
    expect(byId('can-export-scope-format')?.textContent).toContain('Vector ASC');

    // Use visible window
    byId<HTMLButtonElement>('can-export-use-visible')!.click();
    fixture.detectChanges();
    expect(byId<HTMLInputElement>('can-export-from-ms')!.value).toBe('10');
    expect(byId<HTMLInputElement>('can-export-to-ms')!.value).toBe('25.5');

    // Choose bus & skip unsupported
    const busSel = byId<HTMLSelectElement>('can-export-bus')!;
    busSel.value = 'CAN2';
    busSel.dispatchEvent(new Event('change'));
    const unsupSel = byId<HTMLSelectElement>('can-export-on-unsupported')!;
    unsupSel.value = 'skip';
    unsupSel.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-export-submit')!.click();
    fixture.detectChanges();

    expect(host.requests).toEqual([
      {
        format: 'asc',
        on_unsupported: 'skip',
        networks: ['CAN2'],
        from_ms: 10,
        to_ms: 25.5,
      },
    ]);

    // Inverted range shows validation error without emitting
    const fromIn = byId<HTMLInputElement>('can-export-from-ms')!;
    fromIn.value = '50';
    fromIn.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-export-submit')!.click();
    fixture.detectChanges();
    expect(byId('can-export-error')).not.toBeNull();
    expect(host.requests).toHaveLength(1);

    // Reset to full range clears inputs and validation error
    byId<HTMLButtonElement>('can-export-reset-range')!.click();
    fixture.detectChanges();
    expect(byId<HTMLInputElement>('can-export-from-ms')!.value).toBe('');
    expect(byId<HTMLInputElement>('can-export-to-ms')!.value).toBe('');
    expect(byId('can-export-error')).toBeNull();
  });

  it('shows prominent J1939 note when in J1939 mode and carries over only bus filter', () => {
    host.mode.set('j1939');
    host.currentBusFilter.set('CAN1');
    host.hasActiveJ1939Filters.set(true);
    fixture.detectChanges();

    const note = byId('can-export-j1939-note');
    expect(note).not.toBeNull();
    expect(note?.getAttribute('data-j1939-filters-active')).toBe('true');
    expect(note?.classList.contains('t-warn')).toBe(true);
    expect(byId<HTMLSelectElement>('can-export-bus')!.value).toBe('CAN1');

    byId<HTMLButtonElement>('can-export-submit')!.click();
    fixture.detectChanges();

    expect(host.requests).toEqual([
      {
        format: 'asc',
        on_unsupported: 'error',
        networks: ['CAN1'],
      },
    ]);
    // Verify zero J1939 filter fields leak into export request
    expect(host.requests[0].pgns).toBeUndefined();
    expect(host.requests[0].sas).toBeUndefined();
    expect(host.requests[0].das).toBeUndefined();
    expect(host.requests[0].da_kind).toBeUndefined();
  });

  it('renders clean, source-gap warning, conversion-loss warning, and error states without downloading on error', () => {
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      // 1. Server error -> displays error banner, no report, zero download click
      host.error.set('negative timestamp cannot be written to ASC');
      fixture.detectChanges();
      expect(byId('can-export-error')?.textContent).toContain('negative timestamp');
      expect(byId('can-export-report')).toBeNull();
      expect(clickSpy).not.toHaveBeenCalled();

      // 2. Clean report -> triggers auto-download once and shows ok badges
      host.error.set(null);
      const cleanResp = makeExportResp();
      host.result.set(cleanResp);
      fixture.detectChanges();

      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(byId('can-export-written')?.textContent?.trim()).toBe('12');
      expect(byId('can-export-source-gaps-ok')).not.toBeNull();
      expect(byId('can-export-conversion-ok')).not.toBeNull();
      expect(byId('can-export-channel-map')?.textContent).toContain('1=CAN1');
      expect(byId<HTMLAnchorElement>('can-export-download-link')?.getAttribute('href')).toBe(
        '/can-exports/ticket-abc/brake_test-run-42.asc',
      );

      // 3. Gap + conversion loss report -> shows warning badges & details
      host.result.set(
        makeExportResp({
          export_id: 'exp-2',
          report: {
            ...cleanResp.report,
            execution: {
              ...cleanResp.report.execution,
              matched_frames: 10,
              written_frames: 9,
              skipped_frames: 1,
            },
            source_gaps: {
              may_have_gaps: true,
              clean_close: false,
              requested_evicted: true,
              matching_networks_have_untimed_drops: true,
              matching_networks_untimed_dropped: 3,
              recording_dropped_frames: 50,
              recording_untimed_dropped: 3,
              affected_networks: [
                {
                  network: 'CAN1',
                  dropped_frames: 50,
                  dropped_from_ns: 0n,
                  dropped_before_ns: 500_000n,
                  untimed_dropped: 3,
                  evicted_in_scope: true,
                },
              ],
            },
            conversion: {
              has_value_or_frame_loss: true,
              value_losses: { timestamp_sub_us_rounded: 4 },
              skipped_frames: 1,
              skipped_reasons: { negative_timestamp: 1 },
              omitted_source_fields: ['seq'],
              assumed_target_defaults: ['header_epoch_date'],
              format_metadata: { channel_map: { '1': 'CAN1' } },
            },
          },
        }),
      );
      fixture.detectChanges();

      expect(clickSpy).toHaveBeenCalledTimes(2);
      expect(byId('can-export-source-gaps-warn')).not.toBeNull();
      expect(byId('can-export-source-gaps-details')?.textContent).toContain('CAN1');
      expect(byId('can-export-conversion-warn')).not.toBeNull();
      expect(byId('can-export-conversion-losses')?.textContent).toContain(
        'timestamp_sub_us_rounded',
      );
      expect(byId('can-export-conversion-losses')?.textContent).toContain('negative_timestamp');
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('resets form state cleanly when runId transitions directly from runA to runB', () => {
    host.runId.set('run-A');
    host.currentBusFilter.set('CAN1');
    fixture.detectChanges();

    // Dirty bus, time range, on_unsupported, and trigger a validation error on run-A
    const busSel = byId<HTMLSelectElement>('can-export-bus')!;
    busSel.value = 'CAN2';
    busSel.dispatchEvent(new Event('change'));
    const fromInput = byId<HTMLInputElement>('can-export-from-ms')!;
    fromInput.value = '50';
    fromInput.dispatchEvent(new Event('input'));
    const toInput = byId<HTMLInputElement>('can-export-to-ms')!;
    toInput.value = '10';
    toInput.dispatchEvent(new Event('input'));
    const onUnsup = byId<HTMLSelectElement>('can-export-on-unsupported')!;
    onUnsup.value = 'skip';
    onUnsup.dispatchEvent(new Event('change'));
    byId<HTMLButtonElement>('can-export-submit')!.click();
    fixture.detectChanges();
    expect(byId('can-export-error')).not.toBeNull();

    // Direct transition run-A -> run-B without unmounting resets all form inputs and error
    host.currentBusFilter.set('CAN1');
    host.runId.set('run-B');
    fixture.detectChanges();

    expect(byId<HTMLSelectElement>('can-export-bus')!.value).toBe('CAN1');
    expect(byId<HTMLInputElement>('can-export-from-ms')!.value).toBe('');
    expect(byId<HTMLInputElement>('can-export-to-ms')!.value).toBe('');
    expect(byId<HTMLSelectElement>('can-export-on-unsupported')!.value).toBe('error');
    expect(byId('can-export-error')).toBeNull();
  });
});
