import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { CanRowDecodeSummary } from '@vehicle-sil/gui-client';
import { CanDecodeCell } from './can-decode-cell';

describe('CanDecodeCell', () => {
  const renderSummary = (summary: CanRowDecodeSummary | null) => {
    const fixture = TestBed.createComponent(CanDecodeCell);
    fixture.componentRef.setInput('summary', summary);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('renders muted dash when summary is null', () => {
    const elNull = renderSummary(null);
    expect(elNull.querySelector('[data-testid="can-row-decode-empty"]')?.textContent?.trim()).toBe(
      '—',
    );
    expect(elNull.querySelector('[data-testid="can-row-decode-status"]')).toBeNull();
  });

  it('renders transfer_incomplete, payload_too_short, and rtr_frame pills with strictly zero physical signal values', () => {
    const elIncomplete = renderSummary({
      status: 'transfer_incomplete',
      transfer_status: 'aborted_by_sender',
      source_id: 's1',
      message_name: 'DM1',
      total_signals: 0,
      error_count: 0,
      signals: [],
    });
    expect(
      elIncomplete.querySelector('[data-testid="can-row-decode-msg"]')?.textContent?.trim(),
    ).toBe('DM1');
    const stIncomplete = elIncomplete.querySelector('[data-testid="can-row-decode-status"]');
    expect(stIncomplete?.getAttribute('data-decode-status')).toBe('transfer_incomplete');
    expect(stIncomplete?.textContent?.trim()).toBe('TP未完了');
    expect(elIncomplete.querySelectorAll('[data-testid="can-row-decode-sig"]').length).toBe(0);

    const elShort = renderSummary({
      status: 'payload_too_short',
      transfer_status: null,
      source_id: 's1',
      message_name: 'ShortMsg',
      total_signals: 3,
      error_count: 0,
      signals: [],
    });
    const stShort = elShort.querySelector('[data-testid="can-row-decode-status"]');
    expect(stShort?.getAttribute('data-decode-status')).toBe('payload_too_short');
    expect(stShort?.textContent?.trim()).toBe('DLC不足');

    const elRtr = renderSummary({
      status: 'rtr_frame',
      transfer_status: null,
      source_id: 's1',
      message_name: 'ReqMsg',
      total_signals: 2,
      error_count: 0,
      signals: [],
    });
    const stRtr = elRtr.querySelector('[data-testid="can-row-decode-status"]');
    expect(stRtr?.getAttribute('data-decode-status')).toBe('rtr_frame');
    expect(stRtr?.textContent?.trim()).toBe('RTR');
  });

  it('renders tabular-nums exact 64-bit integer, abnormal/muted signal states, !error_count, and +overflow badges', () => {
    const el = renderSummary({
      status: 'decoded',
      transfer_status: null,
      source_id: 's1',
      message_name: 'HugeMsg',
      total_signals: 64,
      error_count: 3,
      signals: [
        {
          name: 'u64_sig',
          state: 'valid',
          physical: 1.8014398509481984e16,
          unit: '',
          label: null,
          exact: '18014398509481983',
        },
        {
          name: 'Temp',
          state: 'out_of_range',
          physical: null,
          unit: 'C',
          label: null,
        },
        {
          name: 'Fault',
          state: 'error',
          physical: null,
          unit: '',
          label: null,
        },
        {
          name: 'UndefSig',
          state: 'undefined',
          physical: null,
          unit: '',
          label: null,
        },
        {
          name: 'Unused',
          state: 'not_available',
          physical: null,
          unit: '',
          label: null,
        },
        {
          name: 'Mode',
          state: 'special',
          physical: null,
          unit: '',
          label: 'Calibrating',
        },
      ],
    });
    expect(el.querySelector('[data-testid="can-row-decode-errors"]')?.textContent?.trim()).toBe(
      '!3',
    );
    const sigs = [...el.querySelectorAll<HTMLElement>('[data-testid="can-row-decode-sig"]')];
    expect(sigs.length).toBe(6);

    expect(sigs[0].querySelector('.tabnum')?.textContent?.trim()).toBe('18014398509481983');

    expect(sigs[1].getAttribute('data-signal-state')).toBe('out_of_range');
    expect(sigs[1].classList.contains('is-abnormal')).toBe(true);
    expect(sigs[1].textContent).toContain('OOR');

    expect(sigs[2].getAttribute('data-signal-state')).toBe('error');
    expect(sigs[2].classList.contains('is-abnormal')).toBe(true);
    expect(sigs[2].textContent).toContain('ERR');

    expect(sigs[3].getAttribute('data-signal-state')).toBe('undefined');
    expect(sigs[3].classList.contains('is-abnormal')).toBe(true);
    expect(sigs[3].textContent).toContain('UNDEF');

    expect(sigs[4].getAttribute('data-signal-state')).toBe('not_available');
    expect(sigs[4].classList.contains('is-muted')).toBe(true);
    expect(sigs[4].classList.contains('is-abnormal')).toBe(false);
    expect(sigs[4].textContent).toContain('N/A');

    expect(sigs[5].getAttribute('data-signal-state')).toBe('special');
    expect(sigs[5].textContent).toContain('Calibrating');

    expect(el.querySelector('[data-testid="can-row-decode-more"]')?.textContent?.trim()).toBe(
      '+58',
    );
    expect(el.querySelector('.decode-inline > .sig-strip')).not.toBeNull();
    expect(el.querySelector('.decode-inline > [data-testid="can-row-decode-more"]')).not.toBeNull();

    // Empty special label falls back to 'SPEC' instead of rendering a blank chip
    const elEmptySpecial = renderSummary({
      status: 'decoded',
      transfer_status: null,
      source_id: 's1',
      message_name: 'SpecMsg',
      total_signals: 1,
      error_count: 0,
      signals: [{ name: 'Mode', state: 'special', physical: null, unit: '', label: '' }],
    });
    expect(
      elEmptySpecial.querySelector('[data-testid="can-row-decode-sig"] .sig-val')?.textContent,
    ).toBe('SPEC');
  });

  it('truncates long signal names with ellipsis while protecting msg/!N/+N pills from shrinking and keeping full names in tooltip', () => {
    const el = renderSummary({
      status: 'decoded',
      transfer_status: null,
      source_id: 's1',
      message_name: 'EEC1_LongMessage',
      total_signals: 12,
      error_count: 2,
      signals: [
        {
          name: 'DriverDemandEnginePercentTorque',
          state: 'valid',
          physical: 75,
          unit: '%',
          label: null,
        },
        {
          name: 'ActualEnginePercentTorqueHighResolution',
          state: 'valid',
          physical: 74.5,
          unit: '%',
          label: null,
        },
        {
          name: 'EngineCoolantTemperature',
          state: 'valid',
          physical: 90,
          unit: 'C',
          label: null,
        },
      ],
    });

    const sigName = el.querySelector<HTMLElement>('.sig-name')!;
    const sigStrip = el.querySelector<HTMLElement>('.sig-strip')!;
    const msgPill = el.querySelector<HTMLElement>('[data-testid="can-row-decode-msg"]')!;
    const errBadge = el.querySelector<HTMLElement>('[data-testid="can-row-decode-errors"]')!;
    const moreBadge = el.querySelector<HTMLElement>('[data-testid="can-row-decode-more"]')!;

    const nameStyle = getComputedStyle(sigName);
    expect(Number.parseFloat(nameStyle.maxInlineSize)).toBeGreaterThan(0);
    expect(Number.parseFloat(nameStyle.maxInlineSize)).toBeLessThan(100);
    expect(nameStyle.textOverflow).toBe('ellipsis');
    expect(nameStyle.overflow).toBe('hidden');
    expect(nameStyle.whiteSpace).toBe('nowrap');

    const stripStyle = getComputedStyle(sigStrip);
    expect(stripStyle.minInlineSize).toBe('0px');
    expect(stripStyle.overflow).toBe('hidden');

    expect(getComputedStyle(msgPill).flexShrink).toBe('0');
    expect(getComputedStyle(errBadge).flexShrink).toBe('0');
    expect(getComputedStyle(moreBadge).flexShrink).toBe('0');
    expect(moreBadge.textContent?.trim()).toBe('+9');

    const title = el.querySelector('.decode-inline')?.getAttribute('title') ?? '';
    expect(title).toContain('DriverDemandEnginePercentTorque=75 %');
    expect(title).toContain('ActualEnginePercentTorqueHighResolution=74.50 %');
    expect(title).toContain('EngineCoolantTemperature=90 C');
    expect(title).toContain('(+9)');
    expect(title).toContain('[!2]');
  });
});
