import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CheckScenario, ScenarioParamValue } from '@vehicle-sil/gui-client';
import { ScenarioParamsPanel } from './scenario-params';

@Component({
  imports: [ScenarioParamsPanel],
  template: `<app-scenario-params
    [scenario]="scenario()"
    [configFile]="configFile()"
    [scenarioFile]="scenarioFile()"
    [selectedCase]="selectedCase()"
    [(overrides)]="overrides"
    [locked]="locked()"
    (invalidChange)="invalid.set($event)"
  />`,
})
class Host {
  readonly scenario = signal<CheckScenario | null>(null);
  readonly configFile = signal<string | null | undefined>(undefined);
  readonly scenarioFile = signal<string | null | undefined>(undefined);
  readonly selectedCase = signal<string | null | undefined>(undefined);
  readonly overrides = signal<Readonly<Record<string, ScenarioParamValue>>>({});
  readonly locked = signal(false);
  readonly invalid = signal(false);
}

describe('ScenarioParamsPanel', () => {
  let fixture: ComponentFixture<Host>;

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  it('renders typed controls, provenance badges, missing emphasis, and preserves string types', async () => {
    fixture.componentInstance.scenario.set({
      file: 'scenarios/cases.yaml',
      name: 'cases',
      steps: 2,
      params: [
        { name: 'throttle', value: 50, from: 'case' },
        { name: 'label', value: '定格', from: 'scenario' },
        { name: 'enabled', value: true, from: 'variant' },
      ],
      param_meta: [
        { name: 'code', type: 'string', description: 'leading-zero code' },
        { name: 'throttle', type: 'integer' },
        { name: 'label', type: 'string' },
        { name: 'enabled', type: 'boolean' },
      ],
      missing_params: ['code'],
    });
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="params-missing-banner"]')?.textContent).toContain('1');
    expect(root.querySelector('[data-testid="param-row-code"]')?.getAttribute('data-missing')).toBe(
      'true',
    );
    expect(root.querySelector('[data-testid="param-badge-throttle"]')?.textContent?.trim()).toBe(
      'ケース',
    );

    // String parameter keeps "0123" as a string
    const codeInput = root.querySelector<HTMLInputElement>('[data-testid="param-input-code"]')!;
    codeInput.value = '0123';
    codeInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(fixture.componentInstance.overrides()['code']).toBe('0123');
    expect(typeof fixture.componentInstance.overrides()['code']).toBe('string');
    expect(root.querySelector('[data-testid="params-missing-banner"]')).toBeNull();

    // Integer parameter rejects non-integer input and emits invalidChange=true
    const thrInput = root.querySelector<HTMLInputElement>('[data-testid="param-input-throttle"]')!;
    thrInput.value = '12.5';
    thrInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(fixture.componentInstance.invalid()).toBe(true);
    expect(root.querySelector('[data-testid="param-error-throttle"]')).not.toBeNull();

    // Valid integer updates override as a JSON number and clears invalidChange
    thrInput.value = '75';
    thrInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(fixture.componentInstance.invalid()).toBe(false);
    expect(fixture.componentInstance.overrides()['throttle']).toBe(75);
    expect(typeof fixture.componentInstance.overrides()['throttle']).toBe('number');
    expect(root.querySelector('[data-testid="param-badge-throttle"]')?.textContent?.trim()).toBe(
      '上書き',
    );

    // Individual reset removes one override; Reset all clears the rest
    root.querySelector<HTMLButtonElement>('[data-testid="param-reset-throttle"]')?.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.overrides()).toEqual({ code: '0123' });

    root.querySelector<HTMLButtonElement>('[data-testid="params-reset-all"]')?.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.overrides()).toEqual({});
  });

  it('clears stale drafts on case switch and on external overrides replacement', async () => {
    const baseScenario: CheckScenario = {
      file: 'scenarios/cases.yaml',
      name: 'cases',
      case: 'case_a',
      steps: 2,
      params: [{ name: 'throttle', value: 40, from: 'case' }],
      param_meta: [{ name: 'throttle', type: 'integer' }],
    };
    fixture.componentInstance.scenario.set(baseScenario);
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const thrInput = () =>
      root.querySelector<HTMLInputElement>('[data-testid="param-input-throttle"]')!;

    // Type an invalid draft in case_a, then switch to case_b on the same file
    thrInput().value = '12.5';
    thrInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(fixture.componentInstance.invalid()).toBe(true);

    fixture.componentInstance.scenario.set({
      ...baseScenario,
      case: 'case_b',
      params: [{ name: 'throttle', value: 80, from: 'case' }],
    });
    await fixture.whenStable();
    expect(fixture.componentInstance.invalid()).toBe(false);
    expect(thrInput().value).toBe('80');

    // Local valid edit followed by external overrides replacement (e.g. session sync) updates display
    thrInput().value = '55';
    thrInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(fixture.componentInstance.overrides()).toEqual({ throttle: 55 });
    expect(thrInput().value).toBe('55');

    fixture.componentInstance.overrides.set({ throttle: 77 });
    await fixture.whenStable();
    expect(thrInput().value).toBe('77');
  });

  it('binds draft lifetime to user-selected config/scenario/case when provided so lagging check arrival keeps 0x', async () => {
    const host = fixture.componentInstance;
    const baseScenario: CheckScenario = {
      file: 'scenarios/cases.yaml',
      name: 'cases',
      case: null,
      steps: 1,
      params: [{ name: 'throttle', value: 40, from: 'scenario' }],
      param_meta: [{ name: 'throttle', type: 'integer' }],
    };
    host.configFile.set('simulation.yaml');
    host.scenarioFile.set('scenarios/cases.yaml');
    host.selectedCase.set('normal');
    host.scenario.set(baseScenario);
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const thrInput = () =>
      root.querySelector<HTMLInputElement>('[data-testid="param-input-throttle"]')!;

    // User types '0' then 'x' while check response still has case: null
    thrInput().value = '0';
    thrInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    thrInput().value = '0x';
    thrInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(true);

    // Check response arrives with case: 'normal' and throttle: 0 -> MUST NOT wipe '0x'
    host.scenario.set({
      ...baseScenario,
      case: 'normal',
      params: [{ name: 'throttle', value: 0, from: 'request' }],
    });
    await fixture.whenStable();
    expect(thrInput().value).toBe('0x');
    expect(host.invalid()).toBe(true);

    // Genuine switch of configFile (same scenario path & case) clears draft cleanly
    host.configFile.set('other.yaml');
    host.overrides.set({});
    host.scenario.set({
      ...baseScenario,
      case: 'normal',
      params: [{ name: 'throttle', value: 55, from: 'case' }],
    });
    await fixture.whenStable();
    expect(thrInput().value).toBe('55');
    expect(host.invalid()).toBe(false);
  });

  it('rejects unsafe integers on number, untyped, and select controls and recovers cleanly (U07)', async () => {
    const host = fixture.componentInstance;
    host.scenario.set({
      file: 'scenarios/u07.yaml',
      name: 'u07',
      steps: 1,
      params: [
        { name: 'untyped_num', value: 10, from: 'default' },
        { name: 'sel_num', value: 1, from: 'default' },
      ],
      param_meta: [
        { name: 'sel_num', type: 'integer', values: ['1', '9007199254740993'] },
        { name: 'tag', type: 'string' },
      ],
      missing_params: ['untyped_missing', 'tag'],
    });
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const numInput = root.querySelector<HTMLInputElement>(
      '[data-testid="param-input-untyped_num"]',
    )!;
    const missingInput = root.querySelector<HTMLInputElement>(
      '[data-testid="param-input-untyped_missing"]',
    )!;
    const tagInput = root.querySelector<HTMLInputElement>('[data-testid="param-input-tag"]')!;

    // Untyped numeric default rejects 9007199254740993 and preserves exact safe bound 9007199254740991
    numInput.value = '9007199254740993';
    numInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(true);
    expect(host.overrides()['untyped_num']).toBeUndefined();
    expect(root.querySelector('[data-testid="param-error-untyped_num"]')?.textContent).toContain(
      '9007199254740991',
    );

    numInput.value = '9007199254740991';
    numInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(false);
    expect(host.overrides()['untyped_num']).toBe(9007199254740991);

    // Untyped missing rejects unsafe integer, keeps leading-zero string as string
    missingInput.value = '9007199254740992';
    missingInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(true);
    expect(host.overrides()['untyped_missing']).toBeUndefined();

    missingInput.value = '0123';
    missingInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(false);
    expect(host.overrides()['untyped_missing']).toBe('0123');

    // Explicit string preserves 9007199254740993 as string
    tagInput.value = '9007199254740993';
    tagInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(host.invalid()).toBe(false);
    expect(host.overrides()['tag']).toBe('9007199254740993');

    // Select option with unsafe integer marks row invalid without mutating override
    const panel = fixture.debugElement.children[0]!.componentInstance as unknown as {
      onSelect(row: { name: string; type: 'integer'; resolvedValue: number }, value: string): void;
    };
    panel.onSelect({ name: 'sel_num', type: 'integer', resolvedValue: 1 }, '9007199254740993');
    await fixture.whenStable();
    expect(host.invalid()).toBe(true);
    expect(host.overrides()['sel_num']).toBeUndefined();
    expect(root.querySelector('[data-testid="param-error-sel_num"]')?.textContent).toContain(
      '9007199254740991',
    );

    panel.onSelect({ name: 'sel_num', type: 'integer', resolvedValue: 1 }, '1');
    await fixture.whenStable();
    expect(host.invalid()).toBe(false);
    expect(host.overrides()['sel_num']).toBe(1);
  });
});
