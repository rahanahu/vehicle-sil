import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { LogLine, LogSource } from '@vehicle-sil/gui-client/low';
import { MAX_LOG_LINES_PER_SOURCE } from '@vehicle-sil/gui-client/internal';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LogView } from './log-view';

@Component({
  imports: [LogView],
  template: `
    <app-log-view
      [run]="run()"
      [lines]="lines()"
      [sources]="sources()"
      [(source)]="source"
      [active]="active()"
    />
  `,
})
class LogViewHost {
  readonly run = signal<string | null>('run-1');
  readonly lines = signal<readonly LogLine[]>([]);
  readonly sources = signal<Readonly<Record<string, LogSource>>>({});
  readonly source = signal('');
  readonly active = signal(true);
}

function makeLine(seq: number, source = 'Engine', text = `line ${seq}`): LogLine {
  return { seq, tMs: seq * 10, key: String(seq), source, line: text };
}

describe('LogView', () => {
  let fixture: ComponentFixture<LogViewHost>;
  const root = () => fixture.nativeElement as HTMLElement;
  const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = root().querySelector(`[data-testid="${id}"]`);
    if (!el) throw new Error(`missing [data-testid="${id}"]`);
    return el as T;
  };
  const followToggle = () =>
    byId('log-follow').querySelector<HTMLButtonElement>('button[role="switch"]')!;
  const isFollowChecked = () => followToggle().getAttribute('aria-checked') === 'true';

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [LogViewHost] }).compileComponents();
    fixture = TestBed.createComponent(LogViewHost);
    await fixture.whenStable();
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('freezes visible lines while follow is paused even across upstream eviction, then jumps to end on click', async () => {
    const initialCount = MAX_LOG_LINES_PER_SOURCE;
    const initial = Array.from({ length: initialCount }, (_, i) => makeLine(i + 1));
    fixture.componentInstance.lines.set(initial);
    fixture.componentInstance.sources.set({ Engine: { lines: initialCount, dropped: 0 } });
    await fixture.whenStable();

    expect(isFollowChecked()).toBe(true);
    expect(byId('log-count').textContent).toContain(`${initialCount} 行`);

    // Scroll to bottom so lastScrollTop tracks the bottom, then scroll back to pause follow
    const log = byId('log');
    log.scrollTop = log.scrollHeight;
    log.dispatchEvent(new Event('scroll'));
    log.scrollTop = log.scrollHeight / 2;
    log.dispatchEvent(new Event('scroll'));
    await fixture.whenStable();
    expect(isFollowChecked()).toBe(false);

    // Upstream evicts oldest 300 lines past MAX_LOG_LINES_PER_SOURCE and appends 300 new lines
    const appended = 300;
    const shifted = Array.from({ length: initialCount }, (_, i) => makeLine(i + 1 + appended));
    fixture.componentInstance.lines.set(shifted);
    fixture.componentInstance.sources.set({ Engine: { lines: initialCount, dropped: appended } });
    await fixture.whenStable();

    // Visible view remains frozen on the paused snapshot while newer count reports 300 arrived lines
    expect(byId('log-count').textContent).toContain(`${initialCount} 行`);
    expect(root().textContent).toContain(`読んでいる間に ${appended} 行が届きました`);
    const logView = fixture.debugElement.children[0].componentInstance as unknown as {
      visible: () => readonly LogLine[];
    };
    expect(logView.visible()[0]?.seq).toBe(1);
    expect(logView.visible().at(-1)?.seq).toBe(initialCount);

    // Clicking "to end" re-enables follow and exposes the latest lines
    byId('log-to-end').click();
    await fixture.whenStable();
    expect(isFollowChecked()).toBe(true);
    expect(root().querySelector('[data-testid="log-to-end"]')).toBeNull();
    expect(logView.visible()[0]?.seq).toBe(1 + appended);
    expect(logView.visible().at(-1)?.seq).toBe(initialCount + appended);
  });

  it('resets follow and clears prior run lines when switching to a new run while keeping filter active', async () => {
    fixture.componentInstance.lines.set([
      makeLine(1, 'Dashboard', 'error: something went wrong, exiting with code 3'),
      makeLine(2, 'Engine', 'normal tick'),
    ]);
    fixture.componentInstance.sources.set({
      Dashboard: { lines: 1, dropped: 0 },
      Engine: { lines: 1, dropped: 0 },
    });
    await fixture.whenStable();

    const filterInput = byId<HTMLInputElement>('log-filter');
    filterInput.value = 'went wrong';
    filterInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(byId('log-count').textContent).toMatch(/^\s*1 行/);

    followToggle().click();
    await fixture.whenStable();
    expect(isFollowChecked()).toBe(false);

    // Switch to next run whose lines do not match the active filter
    fixture.componentInstance.run.set('run-2');
    fixture.componentInstance.lines.set([makeLine(1, 'Engine', 'simulation completed')]);
    fixture.componentInstance.sources.set({ Engine: { lines: 1, dropped: 0 } });
    await fixture.whenStable();

    expect(isFollowChecked()).toBe(true);
    expect(byId('log-count').textContent).toMatch(/^\s*0 行/);
    expect(byId('log-count').textContent).toContain('全 1 行');
  });
});
