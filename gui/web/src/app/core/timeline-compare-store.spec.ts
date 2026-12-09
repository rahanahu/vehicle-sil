import { TestBed } from '@angular/core/testing';
import { ActionError, Front, Readable, RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import type { TimelineDocument } from '@vehicle-sil/gui-client/timeline';
import { GUI_FRONT } from './session/gui-client';
import {
  InvalidTimelineSourceError,
  LocalTimelineMissingError,
  SERVER_TIMELINE_CACHE_LIMIT,
  TimelineCompareStore,
  isLocalTimelineSlot,
  normalizeTimelineSourceToken,
} from './timeline-compare-store';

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

function makeTimelineDoc(name: string, recordedToMs = 100): TimelineDocument {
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
          [recordedToMs, 1500],
        ],
      },
    ],
    can_frames: [
      {
        at_ms: 25,
        network: 'CAN1',
        id: 0x123,
        extended: false,
        dlc: 2,
        data: '0102',
      },
    ],
  };
}

describe('TimelineCompareStore', () => {
  const timelinesCell = new Cell<RetainedTimelineSummary[]>([]);
  let timelineFetchSpy: ReturnType<typeof vi.fn>;
  let store: TimelineCompareStore;

  beforeEach(() => {
    timelinesCell.set([]);
    timelineFetchSpy = vi.fn(async (opts?: { url?: string }) =>
      makeTimelineDoc(opts?.url ?? 'unknown'),
    );
    const fakeFront = {
      timelines: timelinesCell,
      timeline: timelineFetchSpy,
    };
    TestBed.configureTestingModule({
      providers: [{ provide: GUI_FRONT, useValue: fakeFront as unknown as Front }],
    });
    store = TestBed.inject(TimelineCompareStore);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('enforces strict white-box validation for timeline and compare source tokens', () => {
    expect(isLocalTimelineSlot('local:after')).toBe(true);
    expect(isLocalTimelineSlot('local:before')).toBe(true);
    expect(isLocalTimelineSlot('local:other')).toBe(false);

    expect(normalizeTimelineSourceToken('api/timeline/run-1')).toBe('api/timeline/run-1');
    expect(normalizeTimelineSourceToken('/api/timeline/run_2.json')).toBe(
      'api/timeline/run_2.json',
    );
    expect(normalizeTimelineSourceToken('local:after')).toBe('local:after');
    expect(normalizeTimelineSourceToken('local:before')).toBe('local:before');

    // Reject external URLs, protocol-relative URLs, path traversal, arbitrary paths, unknown local tokens
    for (const invalid of [
      null,
      undefined,
      '',
      ' ',
      'local:other',
      'local:after?x=1',
      'https://evil.example/api/timeline/1',
      'http://localhost/api/timeline/1',
      '//evil.example/api/timeline/1',
      'api/timeline/..',
      'api/timeline/a/b',
      'api/timeline/1?token=leak',
      'api/timeline/1#frag',
      'api/session',
      'javascript:alert(1)',
    ]) {
      expect(normalizeTimelineSourceToken(invalid)).toBeNull();
    }
  });

  it('never issues HTTP requests for invalid tokens or empty local slots', async () => {
    await expect(store.loadTimeline('https://evil.example/api/timeline/1')).rejects.toBeInstanceOf(
      InvalidTimelineSourceError,
    );
    await expect(store.loadTimeline('api/timeline/..')).rejects.toBeInstanceOf(
      InvalidTimelineSourceError,
    );
    await expect(store.loadTimeline('local:after')).rejects.toBeInstanceOf(
      LocalTimelineMissingError,
    );
    await expect(store.loadTimeline('local:before')).rejects.toBeInstanceOf(
      LocalTimelineMissingError,
    );
    expect(timelineFetchSpy).not.toHaveBeenCalled();
  });

  it('validates local timeline files with readTimeline() and stores CanReplayModel with sourceUrl set to the slot', async () => {
    const doc = makeTimelineDoc('local-pass', 120);
    const file = new File([JSON.stringify(doc)], 'baseline.timeline.json', {
      type: 'application/json',
    });

    const loaded = await store.loadLocalFile('local:before', file);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.entry.slot).toBe('local:before');
    expect(loaded.entry.fileName).toBe('baseline.timeline.json');
    expect(loaded.entry.document.recorded_to_ms).toBe(120);
    expect(loaded.entry.canReplay.sourceUrl).toBe('local:before');
    expect(loaded.entry.canReplay.frames.length).toBe(1);
    expect(store.localBefore()).toBe(loaded.entry);
    expect(store.getLocalCanReplay('local:before')?.sourceUrl).toBe('local:before');

    // Resolving local:before returns memory document without any HTTP fetch
    const resolved = await store.loadTimeline('local:before');
    expect(resolved).toBe(loaded.entry.document);
    expect(timelineFetchSpy).not.toHaveBeenCalled();

    // Invalid file fails cleanly without overwriting existing slot
    const badFile = new File(['{"not":"a timeline"}'], 'bad.json', { type: 'application/json' });
    const badResult = await store.loadLocalFile('local:before', badFile);
    expect(badResult.ok).toBe(false);
    expect(store.localBefore()).toBe(loaded.entry);

    // clearLocal clears slots cleanly
    store.clearLocal('local:before');
    expect(store.localBefore()).toBeNull();
  });

  it('fetches server timelines once via front.timeline({ url }), deduplicates in-flight, and enforces an 8-entry LRU cache', async () => {
    let resolveRun1!: (doc: TimelineDocument) => void;
    timelineFetchSpy.mockImplementationOnce(
      () =>
        new Promise<TimelineDocument>((resolve) => {
          resolveRun1 = resolve;
        }),
    );

    // Concurrent calls for the same run share a single HTTP request
    const p1 = store.loadTimeline('api/timeline/run-1');
    const p2 = store.loadTimeline('/api/timeline/run-1');
    expect(timelineFetchSpy).toHaveBeenCalledTimes(1);
    expect(timelineFetchSpy).toHaveBeenCalledWith({ url: 'api/timeline/run-1' });
    resolveRun1(makeTimelineDoc('run-1'));
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(d1).toBe(d2);

    // Cache hit emits zero HTTP requests
    const cached = await store.loadTimeline('api/timeline/run-1');
    expect(cached).toBe(d1);
    expect(timelineFetchSpy).toHaveBeenCalledTimes(1);

    // Fill cache to limit (run-1 .. run-8)
    for (let i = 2; i <= SERVER_TIMELINE_CACHE_LIMIT; i++) {
      await store.loadTimeline(`api/timeline/run-${i}`);
    }
    expect(store.cachedServerRunIds().length).toBe(SERVER_TIMELINE_CACHE_LIMIT);

    // Touch run-1 so run-2 becomes the least-recently-used entry
    expect(store.getCachedServer('api/timeline/run-1')).toBe(d1);

    // Insert run-9 -> evicts run-2, retains run-1
    await store.loadTimeline('api/timeline/run-9');
    expect(store.cachedServerRunIds().length).toBe(SERVER_TIMELINE_CACHE_LIMIT);
    expect(store.cachedServerRunIds()).toContain('run-1');
    expect(store.cachedServerRunIds()).not.toContain('run-2');
    expect(store.cachedServerRunIds()).toContain('run-9');
  });

  it('does not cache failed server fetches and stays resilient when retainedTimelines evicts an already-cached run', async () => {
    timelineFetchSpy.mockRejectedValueOnce(new ActionError('not-found', '404', 'refused'));
    await expect(store.loadTimeline('api/timeline/missing')).rejects.toBeInstanceOf(ActionError);
    expect(store.getCachedServer('api/timeline/missing')).toBeNull();

    // Load run-10 into cache, then evict it from server retainedTimelines
    const summary: RetainedTimelineSummary = {
      run_id: 'run-10',
      timeline_url: 'api/timeline/run-10',
      file: 'sim.yaml',
      variant: null,
      scenario: 'scenarios/a.yaml',
      scenario_name: 'a',
      case: null,
      params: null,
      status: 'passed',
      started_at: '2026-12-09T00:00:00Z',
      ended_at: '2026-12-09T00:00:01Z',
      ended_sim_ms: 100,
      has_can_log: false,
    };
    timelinesCell.set([summary]);
    expect(store.retainedTimelines()).toEqual([summary]);

    const doc = await store.loadTimeline('api/timeline/run-10');
    expect(timelineFetchSpy).toHaveBeenCalledTimes(2);

    // Server evicts run-10; cached copy remains accessible without refetching
    timelinesCell.set([]);
    expect(store.retainedTimelines()).toEqual([]);
    const stillThere = await store.loadTimeline('api/timeline/run-10');
    expect(stillThere).toBe(doc);
    expect(timelineFetchSpy).toHaveBeenCalledTimes(2);
  });
});
