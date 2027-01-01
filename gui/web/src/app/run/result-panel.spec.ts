import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { FrontResult, ScenarioStep } from '@vehicle-sil/gui-client';
import type { RunResult } from '@vehicle-sil/gui-client/protocol';
import { ResultPanel } from './result-panel';

function makeResult(steps: ScenarioStep[]): RunResult {
  return {
    file: 'simulation.yaml',
    result: 'failed',
    end: 'completed',
    ok: false,
    message: 'scenario failed',
    errors: 1,
    warnings: 0,
    notes: 0,
    simulation: 'ran',
    interrupted_by: null,
    timing: null,
    participants: [],
    findings: [],
    check: null,
    scenario: {
      file: 'scenarios/check.yaml',
      name: 'check',
      status: 'failed',
      over_at_ms: 200,
      end_ms: null,
      steps,
    },
  };
}

@Component({
  imports: [ResultPanel],
  template: `<app-result-panel [result]="result()" [outcome]="outcome()" [variant]="variant()" />`,
})
class ResultPanelHost {
  readonly variant = signal<string | null>(null);
  readonly result = signal<RunResult>(makeResult([]));
  readonly outcome = signal<FrontResult>({
    end: 'ended',
    scenario: 'failed',
    ok: false,
    message: 'scenario failed',
  });
}

describe('ResultPanel structured failure and CAN evidence', () => {
  let fixture: ComponentFixture<ResultPanelHost>;
  const root = () => fixture.nativeElement as HTMLElement;
  const tid = (id: string) => root().querySelector<HTMLElement>(`[data-testid="${id}"]`);

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [ResultPanelHost] }).compileComponents();
    fixture = TestBed.createComponent(ResultPanelHost);
    await fixture.whenStable();
  });

  it('omits structured failure and CAN evidence sections when absent on failed step', async () => {
    fixture.componentInstance.result.set(
      makeResult([
        {
          index: 1,
          file: 'scenarios/check.yaml',
          line: 5,
          kind: 'expect',
          name: null,
          text: 'expect Engine.speed ge 1500',
          status: 'failed',
          start_ms: 0,
          at_ms: 150,
          end_ms: 150,
          code: 'scenario-failed',
          message: 'actual 1200',
          call_stack: null,
        },
      ]),
    );
    await fixture.whenStable();

    expect(tid('result-scenario-failure-message')?.textContent).toContain('actual 1200');
    expect(tid('result-scenario-failure-conditions')).toBeNull();
    expect(tid('result-scenario-failure-writes')).toBeNull();
    expect(tid('result-scenario-can-evidence')).toBeNull();
  });

  it('renders promoted failure conditions, writes, and CAN evidence (including matched_count 0 and signals)', async () => {
    fixture.componentInstance.result.set(
      makeResult([
        {
          index: 1,
          file: 'scenarios/check.yaml',
          line: 10,
          kind: 'expect_can',
          name: 'CAN speed check',
          text: 'expect_can CAN1 EEC1',
          status: 'failed',
          start_ms: 50,
          at_ms: 200,
          end_ms: 200,
          code: 'scenario-failed',
          message: 'CAN expectation failed',
          call_stack: null,
          failure: {
            at_ms: 200,
            code: 'scenario-failed',
            conditions: [
              {
                variable: 'Dashboard.speed',
                expected: [{ op: 'near', value: null, variable: 'Engine.speed', tolerance: 50 }],
                actual: 0,
                sample_ms: 200,
                compared: [{ variable: 'Engine.speed', value: 1800, sample_ms: 200 }],
                expected_availability: 'active',
                actual_availability: 'inactive',
                availability_reason: 'mismatch',
              },
            ],
            writes: [
              {
                variable: 'Engine.throttle',
                at_ms: 50,
                value: 50,
                applied: false,
                reason: 'late',
                expected_apply_ms: 50,
                actual_apply_ms: 60,
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'j1939',
            message: 'EEC1',
            pgn: 61444,
            sa: 0,
            da: 255,
            at_ms: 190,
            matched_count: 1,
            signals: [
              {
                name: 'EngineSpeed',
                expected: '>= 1500',
                actual: '1200',
                state: 'ok',
                matched: false,
              },
            ],
          },
        },
      ]),
    );
    await fixture.whenStable();

    const condText = tid('result-scenario-failure-conditions')?.textContent ?? '';
    expect(condText).toContain('Dashboard.speed');
    expect(condText).toContain('near Engine.speed ± 50');
    expect(condText).toContain('actual 0 @ 200 ms');
    expect(condText).toContain('Engine.speed=1800 @ 200 ms');
    expect(condText).toContain('availability expected active, actual inactive (mismatch)');

    const writeText = tid('result-scenario-failure-writes')?.textContent ?? '';
    expect(writeText).toContain('Engine.throttle = 50 @ 50 ms');
    expect(writeText).toContain('not applied (late)');
    expect(writeText).toContain('expected apply 50 ms, actual 60 ms');

    const canText = tid('result-scenario-can-evidence')?.textContent ?? '';
    expect(canText).toContain('1');
    expect(canText).toContain('CAN1');
    expect(canText).toContain('EEC1');
    expect(canText).toContain('PGN 0xF004');
    expect(canText).toContain('EngineSpeed: expected >= 1500, actual 1200 (ok)');

    // Also verify matched_count: 0 with empty signals[] and empty failure.conditions/writes[].
    fixture.componentInstance.result.set(
      makeResult([
        {
          index: 2,
          file: 'scenarios/check.yaml',
          line: 15,
          kind: 'expect_can',
          name: null,
          text: 'expect_can CAN1 0x123',
          status: 'failed',
          start_ms: 0,
          at_ms: 100,
          end_ms: 100,
          code: 'scenario-failed',
          message: 'no frame matched',
          call_stack: null,
          failure: { at_ms: 100, code: 'scenario-failed', conditions: [], writes: [] },
          can_evidence: {
            network: 'CAN1',
            kind: 'raw',
            can_id: 0x123,
            extended: false,
            matched_count: 0,
            signals: [],
          },
        },
      ]),
    );
    await fixture.whenStable();

    expect(tid('result-scenario-failure-conditions')).toBeNull();
    expect(tid('result-scenario-failure-writes')).toBeNull();
    const zeroCanText = tid('result-scenario-can-evidence')?.textContent ?? '';
    expect(zeroCanText).toContain('0');
    expect(zeroCanText).toContain('ID 0x123');
    expect(zeroCanText).toContain('デコード済み信号なし');
  });
});
