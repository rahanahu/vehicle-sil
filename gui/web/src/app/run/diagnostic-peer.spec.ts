import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { Front } from '@vehicle-sil/gui-client';
import {
  BATCH_MS,
  createFrontWithTransport,
  getLowClient,
  type DiagnosticDefinition,
} from '@vehicle-sil/gui-client/low';
import { FakeHttp, FakeWebSockets, buildProtocolExample } from '@vehicle-sil/gui-client/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUI_CLIENT, GUI_FRONT } from '../core/session/gui-client';
import { RunInputLifetime } from '../core/session/run-input-lifetime';
import { DiagnosticPeer } from './diagnostic-peer';

const TARGET = { instance: 'x', run_id: '1' } as const;

const SERVER_ALLOWED = {
  start: { ok: false, reason: 'already-running', message: 'a simulation is running' },
  stop: { ok: true, reason: null, message: null },
  force: { ok: true, reason: null, message: null },
  save: { ok: true, reason: null, message: null, caution: null },
};

function runSummary(id = '1') {
  return {
    id,
    file: 'sim.yaml',
    state: 'running',
    launcher: {
      pid: 1,
      running: true,
      mode: 'cold',
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    stop: 'none',
    phase: 'running',
    launcher_state: null,
    allowed: SERVER_ALLOWED,
    timeline_url: null,
    intent: {},
  };
}

function definitionRow(
  peer: string | null,
  overrides: Partial<DiagnosticDefinition> = {},
): DiagnosticDefinition {
  const saved = overrides.saved ?? peer !== null;
  return {
    definition_id: `id-${peer ?? 'unsaved'}`,
    file: 'current.yaml',
    sha256: (peer === 'B' ? 'b' : 'a').repeat(64),
    saved,
    peer: saved ? peer : null,
    ...overrides,
  };
}

describe('DiagnosticPeer', () => {
  let fixture: ComponentFixture<DiagnosticPeer>;
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let streamSeq: number;

  const element = () => fixture.nativeElement as HTMLElement;

  const send = async (message: Record<string, unknown>) => {
    sockets.last().send({ ...message, stream_seq: ++streamSeq });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
  };

  const setConnectedPeers = async (peers: readonly (readonly [string, number])[]) => {
    await send({
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers: peers.map(([name, id]) => ({
          name,
          connection_id: id,
          incarnation: `boot${id}`,
          connected: true,
          step0_eligible: false,
          variables: [],
        })),
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
        operations_open_omitted: 0,
      },
    });
  };

  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    fixture.detectChanges();
  };

  const buttonByText = (text: string): HTMLButtonElement => {
    const match = [...element().querySelectorAll('button')].find((b) =>
      b.textContent?.includes(text),
    );
    expect(match).toBeDefined();
    return match as HTMLButtonElement;
  };

  const definitionSelect = (): HTMLSelectElement => {
    const select = element().querySelector('select');
    expect(select).not.toBeNull();
    return select as HTMLSelectElement;
  };

  const peerRequest = (op: string, runId = '1') => http.expectOne(`api/runs/${runId}/peers/${op}`);

  beforeEach(async () => {
    vi.useFakeTimers();
    streamSeq = 0;
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      autoConnect: true,
      http: http.transport,
      socket: sockets.factory,
      onError: (err) => {
        throw err;
      },
    });
    const appResponse = (buildProtocolExample('app') as { response: unknown }).response;
    http.expectOne('api/app').flush(appResponse);
    const client = getLowClient(front);
    TestBed.configureTestingModule({
      providers: [
        { provide: GUI_FRONT, useValue: front },
        { provide: GUI_CLIENT, useValue: client },
        RunInputLifetime,
      ],
    });
    fixture = TestBed.createComponent(DiagnosticPeer);
    sockets.last().open();
    sockets.last().send({
      type: 'hello',
      vehicle_sil_gui: 7,
      version: '0.1.0',
      instance: 'x',
      session: runSummary(),
      allowed: SERVER_ALLOWED,
      replay: null,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      stream_seq: ++streamSeq,
    });
    await send({ type: 'synced', run_id: '1', last_seq: 0 });
  });

  afterEach(() => {
    fixture.destroy();
    front.close();
    vi.useRealTimers();
  });

  it('distinguishes same-name saved definitions and allows stop and rejoin', async () => {
    await setConnectedPeers([
      ['Vehicle', 1],
      ['B', 2],
      ['A', 3],
    ]);

    const savedB = definitionRow('B', { definition_id: 'saved-b' });
    const savedA = definitionRow('A', { definition_id: 'saved-a' });
    buttonByText('診断器の追加可否を確認').click();
    peerRequest('definitions').flush({ ...TARGET, definitions: [savedB, savedA] });
    await settle();

    // Both saved options share `current.yaml` yet are distinguishable before selection.
    const optionLabels = [...definitionSelect().querySelectorAll('option')]
      .slice(1)
      .map((o) => o.textContent?.replace(/\s+/g, ' ').trim());
    expect(optionLabels).toHaveLength(2);
    expect(optionLabels[0]).toContain('current.yaml');
    expect(optionLabels[0]).toContain('B');
    expect(optionLabels[0]).toContain('保存版');
    expect(optionLabels[1]).toContain('current.yaml');
    expect(optionLabels[1]).toContain('A');
    expect(optionLabels[1]).toContain('保存版');
    expect(optionLabels[0]).not.toBe(optionLabels[1]);

    // Both connected diagnostics expose individual stop buttons; the vehicle ECU does not.
    const stopRows = [...element().querySelectorAll('button')]
      .filter((b) => b.textContent?.includes('この診断器を停止'))
      .map((b) => ({
        label: b.closest('.choices')?.querySelector('code')?.textContent?.trim(),
        button: b,
      }));
    expect(stopRows.map((r) => r.label)).toEqual(['B #2', 'A #3']);

    // Stop B individually without stopping A.
    stopRows[0]!.button.click();
    const stopReq = peerRequest('stop');
    expect(stopReq.request.body).toEqual({
      instance: 'x',
      target: { peer: 'B', connection_id: 2, incarnation: 'boot2' },
    });
    stopReq.flush({ ...TARGET, peer: 'B', connection_id: 2, incarnation: 'boot2', forced: false });
    await settle();
    expect(element().textContent).toContain('診断器を停止しました。');

    // Re-list after B disconnected: A stays stoppable and saved B can be re-selected and rejoined.
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 3],
    ]);
    buttonByText('診断器の追加可否を確認').click();
    peerRequest('definitions').flush({ ...TARGET, definitions: [savedB, savedA] });
    await settle();

    const remainingStops = [...element().querySelectorAll('button')]
      .filter((b) => b.textContent?.includes('この診断器を停止'))
      .map((b) => b.closest('.choices')?.querySelector('code')?.textContent?.trim());
    expect(remainingStops).toEqual(['A #3']);

    const select = definitionSelect();
    select.value = 'saved-b';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    buttonByText('定義を確認').click();
    const prepReq = peerRequest('prepare');
    expect(prepReq.request.body).toEqual({
      instance: 'x',
      definition_id: 'saved-b',
      sha256: savedB.sha256,
    });
    prepReq.flush({
      ...TARGET,
      peer: 'B',
      selection_id: 'rejoin-b',
      ports: { Port: ['CAN0'] },
    });
    await settle();

    const busSelect = element().querySelectorAll('select')[1] as HTMLSelectElement;
    busSelect.value = 'CAN0';
    busSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    buttonByText('診断器を追加').click();
    const attachReq = peerRequest('attach');
    expect(attachReq.request.body).toEqual({
      instance: 'x',
      selection_id: 'rejoin-b',
      assignments: { Port: 'CAN0' },
    });
    attachReq.flush({ ...TARGET, peer: 'B', connection_id: 4, incarnation: 'boot4' });
    await settle();
    peerRequest('definitions').flush({ ...TARGET, definitions: [savedB, savedA] });
    await settle();

    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 3],
      ['B', 4],
    ]);
    expect(element().textContent).toContain('診断器を追加しました。');
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 3],
    ]);
    expect(element().textContent).not.toContain('診断器を追加しました。');
    http.verify();
  });

  it('refreshes saved ids after attach and keeps lost attach replies single-shot', async () => {
    await setConnectedPeers([['Vehicle', 1]]);

    const unsavedA = definitionRow(null, { definition_id: 'unsaved-a', saved: false });
    const savedA = definitionRow('A', { definition_id: 'saved-a', saved: true });
    const savedB = definitionRow('B', { definition_id: 'saved-b', saved: true });

    // Unknown attach reply must clear preparation and never resend.
    buttonByText('診断器の追加可否を確認').click();
    peerRequest('definitions').flush({ ...TARGET, definitions: [unsavedA] });
    await settle();

    const select = definitionSelect();
    select.value = 'unsaved-a';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    buttonByText('定義を確認').click();
    peerRequest('prepare').flush({
      ...TARGET,
      peer: 'A',
      selection_id: 'pick-1',
      ports: { Port: ['CAN0'] },
    });
    await settle();

    const busSelect = element().querySelectorAll('select')[1] as HTMLSelectElement;
    busSelect.value = 'CAN0';
    busSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    buttonByText('診断器を追加').click();
    peerRequest('attach').flush(null, { status: 0, statusText: 'no response' });
    await settle();
    expect(element().querySelectorAll('select')).toHaveLength(1);
    expect(element().querySelector('[role="status"]')?.textContent?.trim()).toBeTruthy();
    http.verify();

    // Successful attach refreshes authoritative definitions (including B and new id for A).
    buttonByText('定義を確認').click();
    peerRequest('prepare').flush({
      ...TARGET,
      peer: 'A',
      selection_id: 'pick-2',
      ports: { Port: ['CAN0'] },
    });
    await settle();
    const busSelect2 = element().querySelectorAll('select')[1] as HTMLSelectElement;
    busSelect2.value = 'CAN0';
    busSelect2.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    buttonByText('診断器を追加').click();
    peerRequest('attach').flush({ ...TARGET, peer: 'A', connection_id: 2, incarnation: 'boot2' });
    await settle();
    peerRequest('definitions').flush({ ...TARGET, definitions: [savedB, savedA] });
    await settle();

    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 2],
      ['B', 3],
    ]);
    const stopCodes = [...element().querySelectorAll('button')]
      .filter((b) => b.textContent?.includes('この診断器を停止'))
      .map((b) => b.closest('.choices')?.querySelector('code')?.textContent?.trim());
    expect(stopCodes).toEqual(['A #2', 'B #3']);
    expect(element().textContent).toContain('診断器を追加しました。');
    // Another tab replaced A while our view stayed open.
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 4],
      ['B', 3],
    ]);
    expect(element().textContent).toContain('A #4');
    expect(element().textContent).not.toContain('診断器を追加しました。');

    // Selecting A now uses the fresh server-issued saved id rather than the stale unsaved id.
    const refreshedSelect = definitionSelect();
    refreshedSelect.value = 'saved-a';
    refreshedSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    buttonByText('定義を確認').click();
    const freshPrep = peerRequest('prepare');
    expect(freshPrep.request.body).toEqual({
      instance: 'x',
      definition_id: 'saved-a',
      sha256: savedA.sha256,
    });
    freshPrep.flush({ ...TARGET, peer: 'A', selection_id: 'pick-3', ports: { Port: ['CAN0'] } });
    await settle();

    // Post-attach definitions refresh failure still keeps the newly attached diagnostic stoppable.
    const busSelect3 = element().querySelectorAll('select')[1] as HTMLSelectElement;
    busSelect3.value = 'CAN0';
    busSelect3.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    buttonByText('診断器を追加').click();
    peerRequest('attach').flush({ ...TARGET, peer: 'A', connection_id: 4, incarnation: 'boot4' });
    await settle();
    peerRequest('definitions').flush(null, { status: 503, statusText: 'unavailable' });
    await settle();
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 4],
      ['B', 3],
    ]);
    const refreshedStops = [...element().querySelectorAll('button')]
      .filter((b) => b.textContent?.includes('この診断器を停止'))
      .map((b) => b.closest('.choices')?.querySelector('code')?.textContent?.trim());
    expect(refreshedStops).toEqual(['A #4', 'B #3']);
    http.verify();
  });

  it('rejects stale diagnostic stop presses across replacement and lets the next valid stop succeed', async () => {
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 2],
      ['B', 3],
    ]);

    const savedA = definitionRow('A', { definition_id: 'saved-a' });
    const savedB = definitionRow('B', { definition_id: 'saved-b' });
    buttonByText('診断器の追加可否を確認').click();
    peerRequest('definitions').flush({ ...TARGET, definitions: [savedA, savedB] });
    await settle();

    const stopButtonFor = (labelPrefix: string): HTMLButtonElement => {
      const btn = [...element().querySelectorAll('button')].find(
        (b) =>
          b.textContent?.includes('この診断器を停止') &&
          b.closest('.choices')?.querySelector('code')?.textContent?.trim().startsWith(labelPrefix),
      );
      expect(btn).toBeDefined();
      return btn as HTMLButtonElement;
    };

    // 1. Held pointer press across replacement (with render) tears down the old button and sends 0 HTTP.
    const oldBtn = stopButtonFor('A #2');
    oldBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 4],
      ['B', 3],
    ]);
    const replacementBtn = stopButtonFor('A #4');
    expect(replacementBtn).not.toBe(oldBtn);
    expect(oldBtn.isConnected).toBe(false);
    replacementBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    await settle();
    http.verify();

    // 2. Pre-render replacement while the old click fires sends 0 HTTP because active() checks live peers.
    const comp = fixture.componentInstance as unknown as {
      stop(target: { peer: string; incarnation: string; connection_id: number }): void;
    };
    comp.stop({ peer: 'A', incarnation: 'boot2', connection_id: 2 });
    await settle();
    http.verify();

    // 3. A server 409 connection-mismatch keeps definitions open so the next valid stop on A #4 succeeds.
    replacementBtn.click();
    const firstStop = peerRequest('stop');
    expect(firstStop.request.body).toEqual({
      instance: 'x',
      target: { peer: 'A', connection_id: 4, incarnation: 'boot4' },
    });
    firstStop.flush(
      {
        error: {
          code: 'connection-mismatch',
          message: 'stale target',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();
    expect(element().querySelector('[role="status"]')?.textContent).toContain('stale target');
    expect(element().textContent).toContain('接続先が変わりました');

    // Replacement updated to A #5; fresh click stops A #5 cleanly without touching B #3.
    await setConnectedPeers([
      ['Vehicle', 1],
      ['A', 5],
      ['B', 3],
    ]);
    expect(element().textContent).not.toContain('stale target');
    stopButtonFor('A #5').click();
    const validStop = peerRequest('stop');
    expect(validStop.request.body).toEqual({
      instance: 'x',
      target: { peer: 'A', connection_id: 5, incarnation: 'boot5' },
    });
    validStop.flush({
      ...TARGET,
      peer: 'A',
      connection_id: 5,
      incarnation: 'boot5',
      forced: false,
    });
    await settle();
    expect(element().textContent).toContain('診断器を停止しました。');
    http.verify();
  });
});
