import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { CanFrame, CanRowDecodeSummary } from '@vehicle-sil/gui-client';
import {
  aggregateCanLatest,
  CAN_FLAG_EXTENDED,
  createLazyCanFrame,
} from '@vehicle-sil/gui-client/can';
import { CanLatestRow, CanLatestTable } from './can-latest-table';
import { CanTraceMode } from './can-search';

@Component({
  imports: [CanLatestTable],
  template: `
    <app-can-latest-table
      [rows]="rows()"
      [mode]="mode()"
      [selectedKey]="selectedKey()"
      [selectedFrameSeq]="selectedFrameSeq()"
      [regionLabel]="'Latest table'"
      [decodeLookup]="decodeLookup()"
      [decodeVersion]="decodeVersion()"
      (selectRow)="selected.set($event)"
    />
  `,
})
class CanLatestTableHost {
  readonly rows = signal<readonly CanLatestRow[]>([]);
  readonly mode = signal<CanTraceMode>('raw');
  readonly selectedKey = signal<string | null>(null);
  readonly selectedFrameSeq = signal<number | null>(null);
  readonly decodeLookup = signal<((frame: CanFrame) => CanRowDecodeSummary | null) | null>(null);
  readonly decodeVersion = signal(0);
  readonly selected = signal<CanLatestRow | null>(null);
}

describe('CanLatestTable', () => {
  let fixture: ComponentFixture<CanLatestTableHost>;
  let host: CanLatestTableHost;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CanLatestTableHost],
    }).compileComponents();
    fixture = TestBed.createComponent(CanLatestTableHost);
    host = fixture.componentInstance;
    fixture.detectChanges();
  });

  const el = () => fixture.nativeElement as HTMLElement;

  function makeRows(): readonly CanLatestRow[] {
    const f1 = createLazyCanFrame(
      {
        seq: 1,
        atMs: 10,
        deltaMs: null,
        netIdx: 0,
        id: 0x0cf00400,
        flags: CAN_FLAG_EXTENDED,
        dlc: 2,
        dataHex: '1122',
      },
      ['CAN1'],
    );
    const f2 = createLazyCanFrame(
      {
        seq: 2,
        atMs: 25,
        deltaMs: 15,
        netIdx: 0,
        id: 0x0cf00400,
        flags: CAN_FLAG_EXTENDED,
        dlc: 2,
        dataHex: '1133',
      },
      ['CAN1'],
    );
    const [entry] = aggregateCanLatest([f1, f2]);
    return [{ entry, bytes: ['11', '33'], status: 'changed' }];
  }

  it('renders Raw and J1939 columns, highlights changed bytes, and emits selectRow on click/keyboard', async () => {
    const rows = makeRows();
    host.rows.set(rows);
    host.selectedKey.set(rows[0].entry.key);
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();

    const table = el().querySelector<HTMLElement>('[data-testid="can-latest-table"]');
    expect(table?.getAttribute('data-view')).toBe('latest');
    expect(table?.getAttribute('data-mode')).toBe('raw');

    const rowEl = el().querySelector<HTMLTableRowElement>('[data-testid="can-latest-row"]')!;
    expect(rowEl).not.toBeNull();
    expect(rowEl.classList.contains('selected')).toBe(true);
    expect(rowEl.getAttribute('aria-selected')).toBe('true');
    expect(rowEl.querySelectorAll('[data-changed="true"]').length).toBe(1);

    rowEl.click();
    expect(host.selected()).toBe(rows[0]);

    host.selected.set(null);
    rowEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(host.selected()).toBe(rows[0]);

    // Switch to J1939 mode
    host.mode.set('j1939');
    fixture.detectChanges();
    expect(table?.getAttribute('data-mode')).toBe('j1939');
    expect(rowEl.textContent).toContain('0xF004');
    expect(rowEl.textContent).toContain('0x00');
  });

  it('renders inline Decode summaries in Raw and J1939 Latest modes and refreshes when decodeVersion advances', async () => {
    const rows = makeRows();
    let currentSummary: CanRowDecodeSummary | null = null;
    host.rows.set(rows);
    host.decodeLookup.set(() => currentSummary);
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();

    const decodeCell = () => el().querySelector<HTMLElement>('[data-testid="latest-decode"]');
    expect(decodeCell()?.textContent?.trim()).toBe('—');

    currentSummary = {
      status: 'decoded',
      transfer_status: null,
      source_id: 'c1',
      message_name: 'EEC1',
      total_signals: 2,
      error_count: 0,
      signals: [{ name: 'Speed', state: 'valid', physical: 1200, unit: 'rpm', label: null }],
    };
    host.decodeVersion.set(1);
    fixture.detectChanges();
    expect(decodeCell()?.textContent).toContain('EEC1');
    expect(decodeCell()?.textContent).toContain('1200 rpm');
    expect(decodeCell()?.textContent).toContain('+1');

    host.mode.set('j1939');
    fixture.detectChanges();
    expect(decodeCell()?.textContent).toContain('EEC1');
    expect(decodeCell()?.textContent).toContain('1200 rpm');
    const colStyle = getComputedStyle(decodeCell()!);
    expect(colStyle.maxInlineSize).toBe('460px');
    expect(colStyle.overflow).toBe('hidden');
  });
});
