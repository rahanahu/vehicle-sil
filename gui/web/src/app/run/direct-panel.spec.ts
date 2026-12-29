import { TestBed } from '@angular/core/testing';
import { DirectDiagnostics } from '../core/session/direct-diagnostics';
import { RunInputLifetime } from '../core/session/run-input-lifetime';
import { DirectPanel } from './direct-panel';
import { RunSession } from './run-session';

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
