import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  ParamMap,
  Router,
  convertToParamMap,
  provideRouter,
} from '@angular/router';
import { Front, Readable, RetainedTimelineSummary, SessionView } from '@vehicle-sil/gui-client';
import type { TimelineDocument } from '@vehicle-sil/gui-client/timeline';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { GUI_FRONT } from '../core/session/gui-client';
import { TimelineCompareStore } from '../core/timeline-compare-store';
import { RunSession } from './run-session';
import { RunTimelineCompare } from './run-timeline-compare';

class Cell<T> implements Readable<T> {
  private readonly listeners = new Set<(v: T) => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (listener: (v: T) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(next: T): void {
    this.value = next;
    for (const listener of [...this.listeners]) listener(next);
  }
}

function makeDoc(name: string, speedAt50: number, recordedToMs = 100): TimelineDocument {
  return {
    vehicle_sil_timeline: 3,
    recorded_to_ms: recordedToMs,
    scenario: {
      name,
      file: `scenarios/${name}.yaml`,
      status: 'passed',
      over_at_ms: recordedToMs,
    },
    variables: [
      {
        name: 'Engine.engine.speed',
        participant: 'Engine',
        type: 'real',
        causality: 'output',
        unit: 'rpm',
        written: false,
        watched: true,
        recorded: true,
      },
    ],
    steps: [],
    series: [
      {
        variable: 'Engine.engine.speed',
        source: 'sampled',
        points: [
          [0, 1000],
          [50, speedAt50],
          [recordedToMs, speedAt50],
        ],
      },
    ],
  };
}

describe('RunTimelineCompare', () => {
  const timelinesCell = new Cell<RetainedTimelineSummary[]>([]);
  const sessionSig = signal<SessionView | null>(null);
  let queryParams$: BehaviorSubject<ParamMap>;
  let routeMock: {
    snapshot: { queryParamMap: ParamMap };
    queryParamMap: ReturnType<BehaviorSubject<ParamMap>['asObservable']>;
  };
  let timelineFetchSpy: ReturnType<typeof vi.fn>;
  let navSpy: ReturnType<typeof vi.fn>;
  let store: TimelineCompareStore;
  let compare: RunTimelineCompare;

  function setup(initial: Record<string, string> = {}): void {
    timelinesCell.set([]);
    sessionSig.set(null);
    const initialMap = convertToParamMap(initial);
    queryParams$ = new BehaviorSubject<ParamMap>(initialMap);
    routeMock = {
      snapshot: { queryParamMap: initialMap },
      queryParamMap: queryParams$.asObservable(),
    };
    timelineFetchSpy = vi.fn(async (opts?: { url?: string }) =>
      opts?.url === 'api/timeline/before-1' ? makeDoc('before-1', 1200) : makeDoc('after-2', 1500),
    );
    const fakeFront = {
      timelines: timelinesCell,
      timeline: timelineFetchSpy,
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: GUI_FRONT, useValue: fakeFront as unknown as Front },
        { provide: RunSession, useValue: { session: sessionSig } },
        { provide: ActivatedRoute, useValue: routeMock },
        RunTimelineCompare,
      ],
    });
    const router = TestBed.inject(Router);
    navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    store = TestBed.inject(TimelineCompareStore);
    compare = TestBed.inject(RunTimelineCompare);
    TestBed.tick();
  }

  function pushParams(params: Record<string, string>): void {
    const map = convertToParamMap(params);
    routeMock.snapshot.queryParamMap = map;
    queryParams$.next(map);
    TestBed.tick();
  }

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('rejects arbitrary URLs and invalid query tokens with zero HTTP fetches', () => {
    setup({
      timeline: 'https://evil.example/api/timeline/1',
      compare: '../../etc/passwd',
    });
    expect(compare.pinnedOrCompareActive()).toBe(false);
    expect(compare.afterToken()).toBeNull();
    expect(compare.beforeToken()).toBeNull();
    expect(timelineFetchSpy).not.toHaveBeenCalled();

    pushParams({ timeline: 'local:bogus', compare: '//evil.example/a' });
    expect(compare.pinnedOrCompareActive()).toBe(false);
    expect(timelineFetchSpy).not.toHaveBeenCalled();
  });

  it('pins both ?timeline and ?compare simultaneously when starting comparison from live view', async () => {
    setup();
    compare.startCompareWithServer('api/timeline/after-2', 'api/timeline/before-1');
    expect(navSpy).toHaveBeenCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: 'api/timeline/after-2', compare: 'api/timeline/before-1' },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });

    const localFile = new File([JSON.stringify(makeDoc('local-base', 1100))], 'base.timeline.json');
    const ok = await compare.startCompareWithLocalFile('api/timeline/after-2', localFile);
    expect(ok).toBe(true);
    expect(store.localBefore()?.fileName).toBe('base.timeline.json');
    expect(navSpy).toHaveBeenLastCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: 'api/timeline/after-2', compare: 'local:before' },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });

  it('loads both server timelines once, computes diff & divergenceAt, and appends &compare= to standalone URL', async () => {
    setup({ timeline: 'api/timeline/after-2', compare: 'api/timeline/before-1' });
    await vi.waitFor(() => {
      expect(compare.afterDoc()).not.toBeNull();
      expect(compare.beforeDoc()).not.toBeNull();
    });

    expect(timelineFetchSpy).toHaveBeenCalledTimes(2);
    expect(compare.diff()?.identical).toBe(false);
    expect(compare.divergenceAt()).toBe(50);
    expect(compare.standaloneTimelineHref()).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Fafter-2&compare=%2Fapi%2Ftimeline%2Fbefore-1&lang=ja',
    );

    // Swap sides flips URL params cleanly
    compare.swapSides();
    expect(navSpy).toHaveBeenLastCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: 'api/timeline/before-1', compare: 'api/timeline/after-2' },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });

  it('degrades empty local:* slots on hard reload via replaceUrl without issuing HTTP fetches for local:*', () => {
    // 1. local:after empty, server before valid -> degrade to server side
    setup({ timeline: 'local:after', compare: 'api/timeline/before-1' });
    expect(timelineFetchSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining('local:') }),
    );
    expect(compare.reloadNotice()).toBeTruthy();
    expect(navSpy).toHaveBeenCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: 'api/timeline/before-1', compare: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    // 2. Both local slots empty -> degrade to live screen with 0 HTTP fetches
    TestBed.resetTestingModule();
    setup({ timeline: 'local:after', compare: 'local:before' });
    expect(timelineFetchSpy).not.toHaveBeenCalled();
    expect(compare.reloadNotice()).toBeTruthy();
    expect(navSpy).toHaveBeenCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: null, compare: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('omits standalone link when After is local:* and omits &compare= when Before is local:*', () => {
    setup();
    store.setLocalText('local:before', makeDoc('local-before', 1100), 'before.timeline.json');
    store.setLocalText('local:after', makeDoc('local-after', 1400), 'after.timeline.json');

    pushParams({ timeline: 'api/timeline/after-2', compare: 'local:before' });
    expect(compare.standaloneTimelineHref()).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Fafter-2&lang=ja',
    );

    pushParams({ timeline: 'local:after', compare: 'api/timeline/before-1' });
    expect(compare.standaloneTimelineHref()).toBeNull();
  });

  it('surfaces liveRunBanner when a run is active or transitions externally while pinned', () => {
    setup({ timeline: 'api/timeline/after-2', compare: 'api/timeline/before-1' });
    expect(compare.liveRunBanner()).toBeNull();

    sessionSig.set({
      id: 'sweep-99',
      state: 'running',
      launcher: { running: true, exitCode: null, signal: null, silentS: null },
    } as unknown as SessionView);
    TestBed.tick();
    expect(compare.liveRunBanner()).toEqual({ id: 'sweep-99', running: true });

    // Once that external run finishes, banner still notes the new completed run
    sessionSig.set({
      id: 'sweep-99',
      state: 'ended',
      launcher: { running: false, exitCode: 0, signal: null, silentS: null },
    } as unknown as SessionView);
    TestBed.tick();
    expect(compare.liveRunBanner()).toEqual({ id: 'sweep-99', running: false });

    // Returning to live clears query params and banner
    compare.returnToLive();
    expect(navSpy).toHaveBeenLastCalledWith([], {
      relativeTo: routeMock,
      queryParams: { timeline: null, compare: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });
});
