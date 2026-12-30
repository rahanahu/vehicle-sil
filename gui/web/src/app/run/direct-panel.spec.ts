import { TestBed } from '@angular/core/testing';
import { ActionError } from '@vehicle-sil/gui-client';
import { DirectDiagnostics, failure } from '../core/session/direct-diagnostics';
import { GUI_CLIENT, GUI_FRONT } from '../core/session/gui-client';
import { RunInputLifetime } from '../core/session/run-input-lifetime';
import { DirectPanel } from './direct-panel';
import { RunSession } from './run-session';

describe('DirectDiagnostics service', () => {
  it('delegates direct operations to Front.direct and formats stop outcomes', async () => {
    const direct = {
      candidates: vi.fn(async () => ({
        instance: 'inst-1',
        candidates: [{ id: 'c1', label: 'Diag', version: 'v1' }],
      })),
      status: vi.fn(async () => ({ instance: 'inst-1', targets: [] })),
      prepare: vi.fn(async () => ({ version: 'p1', peer: 'Diag', channels: [] })),
      start: vi.fn(async () => ({ instance: 'inst-1', target: 'D1' })),
      stopAll: vi.fn(async () => ({
        instance: 'inst-1',
        results: [
          { target: 'D1', request: 'sent', release: 'released', reason: null },
          { target: 'D2', request: 'failed', release: 'remaining', reason: 'timeout' },
        ],
      })),
    };
    const runStop = vi.fn(async () => undefined);
    TestBed.configureTestingModule({
      providers: [
        DirectDiagnostics,
        { provide: GUI_FRONT, useValue: { direct, run: { stop: runStop } } },
        { provide: GUI_CLIENT, useValue: { session: { currentInstance: () => 'inst-1' } } },
      ],
    });
    const svc = TestBed.inject(DirectDiagnostics);
    expect(svc.instance()).toBe('inst-1');
    await expect(svc.candidates()).resolves.toMatchObject({ instance: 'inst-1' });
    await svc.prepare('inst-1', { id: 'c1', label: 'Diag', version: 'v1' });
    expect(direct.prepare).toHaveBeenCalledWith({ instance: 'inst-1', id: 'c1', version: 'v1' });
    await svc.start('inst-1', 'p1', 'ch-1');
    expect(direct.start).toHaveBeenCalledWith({ instance: 'inst-1', version: 'p1', id: 'ch-1' });
    await expect(svc.stopDirect('inst-1', ['D1', 'D2'])).resolves.toBe(
      'D1 · sent · 回収済み / D2 · 停止失敗 · 未回収 · timeout',
    );
    expect(failure(new ActionError('selection-stale', 'stale', 'refused'))).toBe(
      '拒否 · selection-stale',
    );
    expect(failure(new ActionError('unconfirmed-batch', 'mismatch', 'unknown'))).toContain(
      '送達不明',
    );
  });
});

describe('DirectPanel', () => {
  const api = {
    instance: () => 'server',
    candidates: async () => ({ instance: 'server', candidates: [] }),
    status: vi.fn(),
  };
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        { provide: RunSession, useValue: { ready: () => true, activeTarget: () => null } },
        { provide: RunInputLifetime, useValue: {} },
      ],
    }).overrideComponent(DirectPanel, {
      set: { providers: [{ provide: DirectDiagnostics, useValue: api }] },
    });
  });

  it('explains how to approve direct targets only after an empty response', async () => {
    api.status.mockResolvedValue({ instance: 'server', targets: [] });
    const fixture = TestBed.createComponent(DirectPanel);
    const root = fixture.nativeElement as HTMLElement;
    fixture.componentInstance.toggle();
    fixture.detectChanges();
    expect(root.textContent).not.toContain('--direct-xl');
    await Promise.resolve();
    await fixture.whenStable();
    expect(root.textContent).toContain(
      'vehicle-sil-gui --direct-xl <PEER> <SIL> <DIRECT> <BRIDGE>',
    );
  });

  it('labels the last known count when collapsed and hides stale counts on refresh failure', async () => {
    api.status
      .mockResolvedValueOnce({
        instance: 'server',
        targets: [
          { target: 'D1', state: 'running' },
          { target: 'D2', state: 'starting' },
        ],
      })
      .mockRejectedValueOnce(new Error('offline'));
    const fixture = TestBed.createComponent(DirectPanel);
    const root = fixture.nativeElement as HTMLElement;
    const panel = fixture.componentInstance;
    panel.toggle();
    await fixture.whenStable();
    expect(root.textContent).toContain('接続先 2 件');
    panel.toggle();
    fixture.detectChanges();
    expect(root.textContent).toContain('前回確認時');
    expect(root.textContent).toContain('接続先 2 件');
    panel.toggle();
    await fixture.whenStable();
    expect(root.textContent).not.toContain('接続先 2 件');
    expect(root.textContent).toContain('直結の状態を取得できません');
  });
});
