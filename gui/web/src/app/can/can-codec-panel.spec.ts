import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type {
  CanCodecConflictDetail,
  CanCodecInfo,
  CanCodecInvalidDetail,
  CanCodecRegisterRequest,
  CanCodecSyncWarning,
  CanCodecUnregisterRequest,
} from '@vehicle-sil/gui-client/can';
import { CanCodecPanel } from './can-codec-panel';

@Component({
  imports: [CanCodecPanel],
  template: `
    <app-can-codec-panel
      [available]="available()"
      [unavailableReason]="unavailableReason()"
      [items]="items()"
      [syncWarnings]="syncWarnings()"
      [configFile]="configFile()"
      [availableBuses]="availableBuses()"
      [loading]="loading()"
      [busy]="busy()"
      [error]="error()"
      [conflictDetail]="conflictDetail()"
      [invalidDetail]="invalidDetail()"
      (register)="registered.push($event)"
      (unregister)="unregistered.push($event)"
    />
  `,
})
class CanCodecPanelHost {
  readonly available = signal(true);
  readonly unavailableReason = signal<string | null>(null);
  readonly items = signal<readonly CanCodecInfo[]>([]);
  readonly syncWarnings = signal<readonly CanCodecSyncWarning[]>([]);
  readonly configFile = signal<string | null>(null);
  readonly availableBuses = signal<readonly string[]>([]);
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly conflictDetail = signal<CanCodecConflictDetail | null>(null);
  readonly invalidDetail = signal<CanCodecInvalidDetail | null>(null);

  readonly registered: CanCodecRegisterRequest[] = [];
  readonly unregistered: CanCodecUnregisterRequest[] = [];
}

describe('CanCodecPanel', () => {
  let fixture: ComponentFixture<CanCodecPanelHost>;
  let host: CanCodecPanelHost;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CanCodecPanelHost],
    }).compileComponents();
    fixture = TestBed.createComponent(CanCodecPanelHost);
    host = fixture.componentInstance;
    fixture.detectChanges();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
    el().querySelector<T>(`[data-testid="${id}"]`);

  it('populates bus datalist, registers workspace path without mode for YAML, and includes mode for DBC', () => {
    host.availableBuses.set(['CAN1', 'CAN2']);
    fixture.detectChanges();

    const networkInput = byId<HTMLInputElement>('can-codec-network')!;
    expect(networkInput.value).toBe('CAN1');
    const options = [...el().querySelectorAll('datalist option')].map((o) =>
      o.getAttribute('value'),
    );
    expect(options).toEqual(['CAN1', 'CAN2']);

    // Non-DBC workspace path: DBC mode selector hidden and `mode` omitted
    const pathInput = byId<HTMLInputElement>('can-codec-path-input')!;
    pathInput.value = 'codecs/j1939.yaml';
    pathInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(byId('can-codec-dbc-mode')).toBeNull();
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    fixture.detectChanges();

    expect(host.registered).toEqual([{ network: 'CAN1', file: 'codecs/j1939.yaml' }]);
    expect('mode' in host.registered[0]).toBe(false);

    // DBC workspace path: DBC mode selector appears and emits selected mode
    networkInput.value = 'CAN_CUSTOM';
    networkInput.dispatchEvent(new Event('input'));
    pathInput.value = 'codecs/vehicle.dbc';
    pathInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const modeSel = byId<HTMLSelectElement>('can-codec-dbc-mode')!;
    expect(modeSel).not.toBeNull();
    modeSel.value = 'j1939';
    modeSel.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    fixture.detectChanges();

    expect(host.registered[1]).toEqual({
      network: 'CAN_CUSTOM',
      file: 'codecs/vehicle.dbc',
      mode: 'j1939',
    });
  });

  it('registers uploaded local files with text content and applies mode only for .dbc files', async () => {
    const networkInput = byId<HTMLInputElement>('can-codec-network')!;
    networkInput.value = 'CAN1';
    networkInput.dispatchEvent(new Event('input'));

    const fileInput = byId<HTMLInputElement>('can-codec-file-input')!;
    const dbcFile = new File(['BO_ 256 Msg: 8 ECU\n'], 'engine.dbc', { type: 'text/plain' });
    const dt1 = new DataTransfer();
    dt1.items.add(dbcFile);
    fileInput.files = dt1.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const modeSel = byId<HTMLSelectElement>('can-codec-dbc-mode')!;
    expect(modeSel).not.toBeNull();
    modeSel.value = 'raw';
    modeSel.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await vi.waitFor(() => expect(host.registered.length).toBe(1));
    fixture.detectChanges();

    expect(host.registered[0]).toEqual({
      network: 'CAN1',
      filename: 'engine.dbc',
      text: 'BO_ 256 Msg: 8 ECU\n',
      mode: 'raw',
    });

    // Switching to YAML file hides mode selector and omits mode
    const yamlFile = new File(['schema_version: 1\n'], 'signals.yaml', { type: 'text/yaml' });
    const dt2 = new DataTransfer();
    dt2.items.add(yamlFile);
    fileInput.files = dt2.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(byId('can-codec-dbc-mode')).toBeNull();
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await vi.waitFor(() => expect(host.registered.length).toBe(2));
    fixture.detectChanges();

    expect(host.registered[1]).toEqual({
      network: 'CAN1',
      filename: 'signals.yaml',
      text: 'schema_version: 1\n',
    });
    expect('mode' in host.registered[1]).toBe(false);
  });

  it('lists registered codecs grouped by network and emits individual and per-network unregister', () => {
    host.items.set([
      {
        id: 'codec-1',
        network: 'CAN1',
        filename: 'engine.dbc',
        format: 'dbc',
        source_kind: 'text',
        file: null,
        message_count: 3,
        raw_count: 1,
        j1939_count: 2,
      },
      {
        id: 'codec-2',
        network: 'CAN2',
        filename: 'body.yaml',
        format: 'yaml',
        source_kind: 'file',
        file: 'codecs/body.yaml',
        message_count: 1,
        raw_count: 1,
        j1939_count: 0,
      },
    ]);
    fixture.detectChanges();

    const items = el().querySelectorAll<HTMLElement>('[data-testid="can-codec-item"]');
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain('CAN1');
    expect(items[0].textContent).toContain('engine.dbc');
    expect(items[0].textContent).toContain('DBC');

    const unregBtns = el().querySelectorAll<HTMLButtonElement>(
      '[data-testid="can-codec-unregister"]',
    );
    unregBtns[0].click();
    expect(host.unregistered[0]).toEqual({ id: 'codec-1' });

    const clearNetBtns = el().querySelectorAll<HTMLButtonElement>(
      '[data-testid="can-codec-clear-network"]',
    );
    clearNetBtns[1].click();
    expect(host.unregistered[1]).toEqual({ network: 'CAN2' });
  });

  it('renders Q8 conflict details with both filenames and both definition names', () => {
    host.conflictDetail.set({
      conflicts: [
        {
          network: 'CAN1',
          existing_id: 'codec-1',
          existing_file: 'a.dbc',
          existing_definition: 'EEC1',
          incoming_file: 'b.yaml',
          incoming_definition: 'EngineCtrl1',
          reason: 'overlapping J1939 PGN 0xF004',
        },
      ],
    });
    host.error.set('conflict');
    fixture.detectChanges();

    const list = byId('can-codec-conflict-list');
    expect(list).not.toBeNull();
    expect(list?.getAttribute('role')).toBe('alert');
    expect(list?.textContent).toContain('CAN1');
    expect(list?.textContent).toContain('a.dbc');
    expect(list?.textContent).toContain('EEC1');
    expect(list?.textContent).toContain('b.yaml');
    expect(list?.textContent).toContain('EngineCtrl1');
    expect(list?.textContent).toContain('overlapping J1939 PGN 0xF004');
    expect(byId('can-codec-error')).toBeNull();
  });

  it('renders Q4 DBC multiplexing unsupported alert with message_name, filename, and line', () => {
    host.invalidDetail.set({
      reason: 'multiplexing-unsupported',
      filename: 'mux.dbc',
      message_name: 'MuxFrame',
      signal_name: 'MuxSelector',
      line: 14,
    });
    host.error.set('DBC multiplexing is unsupported');
    fixture.detectChanges();

    const alert = byId('can-codec-multiplex-error');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('mux.dbc');
    expect(alert?.textContent).toContain('14');
    expect(alert?.textContent).toContain('MuxFrame');
    expect(alert?.textContent).toContain('M / m0 / m1');
    expect(byId('can-codec-error')).toBeNull();
  });

  it('renders unavailable state and disables registration controls when available is false', () => {
    host.available.set(false);
    host.unavailableReason.set('native codec library requires ABI v5');
    fixture.detectChanges();

    const banner = byId('can-codec-unavailable');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain('native codec library requires ABI v5');
    expect(byId<HTMLInputElement>('can-codec-network')!.disabled).toBe(true);
    expect(byId<HTMLInputElement>('can-codec-path-input')!.disabled).toBe(true);
    expect(byId<HTMLInputElement>('can-codec-file-input')!.disabled).toBe(true);
    expect(byId<HTMLButtonElement>('can-codec-register-btn')!.disabled).toBe(true);
  });

  it('renders generic error alert for other errors', () => {
    host.error.set('file exceeds 4 MiB limit');
    fixture.detectChanges();

    const err = byId('can-codec-error');
    expect(err).not.toBeNull();
    expect(err?.getAttribute('role')).toBe('alert');
    expect(err?.textContent).toContain('file exceeds 4 MiB limit');
  });

  it('clears native file input value on click while preserving selectedFile so re-selecting same file works', async () => {
    const networkInput = byId<HTMLInputElement>('can-codec-network')!;
    networkInput.value = 'CAN1';
    networkInput.dispatchEvent(new Event('input'));

    const fileInput = byId<HTMLInputElement>('can-codec-file-input')!;
    const v1 = new File(['schema_version: 1\n# v1\n'], 'defs.yaml', { type: 'text/yaml' });
    const dt1 = new DataTransfer();
    dt1.items.add(v1);
    fileInput.files = dt1.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    // Clicking the file input clears native value so browser fires (change) for the same path,
    // while keeping selectedFile intact if the user cancels the dialog or submits immediately.
    fileInput.dispatchEvent(new MouseEvent('click'));
    fixture.detectChanges();
    expect(fileInput.value).toBe('');
    expect(byId<HTMLButtonElement>('can-codec-register-btn')!.disabled).toBe(false);

    // Re-selecting the updated file on disk with the same filename emits the fresh text.
    const v2 = new File(['schema_version: 1\n# v2\n'], 'defs.yaml', { type: 'text/yaml' });
    const dt2 = new DataTransfer();
    dt2.items.add(v2);
    fileInput.files = dt2.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await vi.waitFor(() => expect(host.registered.length).toBe(1));
    expect(host.registered[0]).toEqual({
      network: 'CAN1',
      filename: 'defs.yaml',
      text: 'schema_version: 1\n# v2\n',
    });
  });

  it('surfaces fileReadError even when stale conflict or multiplex details are present, and falls through empty conflicts', async () => {
    const networkInput = byId<HTMLInputElement>('can-codec-network')!;
    networkInput.value = 'CAN1';
    networkInput.dispatchEvent(new Event('input'));

    // Empty conflicts array must fall through to generic error banner
    host.conflictDetail.set({ conflicts: [] });
    host.error.set('fallback error');
    fixture.detectChanges();
    expect(byId('can-codec-conflict-list')).toBeNull();
    expect(byId('can-codec-error')?.textContent).toContain('fallback error');

    // Stale conflict banner must NOT swallow a subsequent local fileReadError
    host.conflictDetail.set({
      conflicts: [
        {
          network: 'CAN1',
          existing_id: 'codec-1',
          existing_file: 'a.yaml',
          existing_definition: 'MsgA',
          incoming_file: 'b.yaml',
          incoming_definition: 'MsgB',
          reason: 'duplicate ID',
        },
      ],
    });
    fixture.detectChanges();
    expect(byId('can-codec-conflict-list')).not.toBeNull();

    const unreadable = new File(['x'], 'broken.yaml', { type: 'text/yaml' });
    vi.spyOn(unreadable, 'text').mockRejectedValue(
      new DOMException('Not readable', 'NotReadableError'),
    );
    const fileInput = byId<HTMLInputElement>('can-codec-file-input')!;
    const dt = new DataTransfer();
    dt.items.add(unreadable);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(byId('can-codec-error')).not.toBeNull();
    });
    expect(byId('can-codec-conflict-list')).toBeNull();
    expect(host.registered.length).toBe(0);
  });

  it('decodes uploaded Windows-1252 .dbc files without UTF-8 replacement characters', async () => {
    const networkInput = byId<HTMLInputElement>('can-codec-network')!;
    networkInput.value = 'CAN1';
    networkInput.dispatchEvent(new Event('input'));

    // "BO_ 256 Temp: 8 ECU\n SG_ T : 0|8@1+ (1,0) [0|100] \"°C\" ECU\n" encoded as CP1252 (0xB0 = °, 0xB5 = µ)
    const prefix = new TextEncoder().encode('BO_ 256 Temp: 8 ECU\n SG_ T : 0|8@1+ (1,0) [0|100] "');
    const suffix = new TextEncoder().encode('C" ECU\n SG_ D : 8|8@1+ (1,0) [0|100] "');
    const tail = new TextEncoder().encode('s" ECU\n');
    const cp1252Bytes = new Uint8Array(prefix.length + 1 + suffix.length + 1 + tail.length);
    let offset = 0;
    cp1252Bytes.set(prefix, offset);
    offset += prefix.length;
    cp1252Bytes[offset++] = 0xb0; // ° in Windows-1252
    cp1252Bytes.set(suffix, offset);
    offset += suffix.length;
    cp1252Bytes[offset++] = 0xb5; // µ in Windows-1252
    cp1252Bytes.set(tail, offset);

    const dbcFile = new File([cp1252Bytes], 'cp1252.dbc', { type: 'application/octet-stream' });
    const fileInput = byId<HTMLInputElement>('can-codec-file-input')!;
    const dt = new DataTransfer();
    dt.items.add(dbcFile);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await vi.waitFor(() => expect(host.registered.length).toBe(1));

    const emitted = host.registered[0];
    expect('text' in emitted).toBe(true);
    if ('text' in emitted) {
      expect(emitted.text).toContain('"°C"');
      expect(emitted.text).toContain('"µs"');
      expect(emitted.text).not.toContain('\uFFFD');
    }
  });

  it('surfaces project codec sync_warnings as a non-fatal status banner and distinguishes config vs user origin', () => {
    host.syncWarnings.set([
      {
        network: 'CAN1',
        file: 'codecs/missing.yaml',
        code: 'file-not-found',
        message: 'codecs/missing.yaml does not exist',
      },
      {
        network: 'CAN2',
        file: 'codecs/conflict.dbc',
        code: 'codec-conflict',
        message: 'overlaps with user-registered codec',
      },
    ]);
    host.items.set([
      {
        id: 'cfg-1',
        network: 'CAN1',
        filename: 'codecs/powertrain.yaml',
        format: 'yaml',
        source_kind: 'file',
        origin: 'config',
        file: 'codecs/powertrain.yaml',
        message_count: 4,
        raw_count: 1,
        j1939_count: 3,
      },
      {
        id: 'usr-1',
        network: 'CAN1',
        filename: 'session.dbc',
        format: 'dbc',
        source_kind: 'text',
        origin: 'user',
        file: null,
        message_count: 2,
        raw_count: 2,
        j1939_count: 0,
      },
    ]);
    fixture.detectChanges();

    const warnBanner = byId('can-codec-sync-warnings');
    expect(warnBanner).not.toBeNull();
    expect(warnBanner?.getAttribute('role')).toBe('status');
    const warnItems = [...el().querySelectorAll('[data-testid="can-codec-sync-warning-item"]')];
    expect(warnItems.length).toBe(2);
    expect(warnItems[0].getAttribute('data-warning-code')).toBe('file-not-found');
    expect(warnItems[0].textContent).toContain('CAN1');
    expect(warnItems[0].textContent).toContain('codecs/missing.yaml');
    expect(warnItems[0].textContent).toContain('does not exist');
    expect(warnItems[1].getAttribute('data-warning-code')).toBe('codec-conflict');

    const codecItems = [...el().querySelectorAll<HTMLElement>('[data-testid="can-codec-item"]')];
    expect(codecItems.length).toBe(2);
    expect(codecItems[0].getAttribute('data-codec-origin')).toBe('config');
    expect(
      codecItems[0].querySelector('[data-testid="can-codec-origin"]')?.getAttribute('data-origin'),
    ).toBe('config');
    expect(codecItems[1].getAttribute('data-codec-origin')).toBe('user');
    expect(
      codecItems[1].querySelector('[data-testid="can-codec-origin"]')?.getAttribute('data-origin'),
    ).toBe('user');

    // Dynamic configFile: falls back to generic label when null and uses active config file when provided
    expect(warnBanner?.textContent).toContain('構成ファイル');
    expect(
      codecItems[0].querySelector('[data-testid="can-codec-origin"]')?.getAttribute('title'),
    ).toContain('構成ファイル');

    host.configFile.set('configs/j1939.yaml');
    fixture.detectChanges();
    expect(warnBanner?.textContent).toContain('configs/j1939.yaml');
    expect(warnBanner?.textContent).not.toContain('simulation.yaml');
    expect(
      codecItems[0].querySelector('[data-testid="can-codec-origin"]')?.getAttribute('title'),
    ).toContain('configs/j1939.yaml');
  });
});
