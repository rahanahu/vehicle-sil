import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { CanFaultBanner } from './can-fault-banner';
import {
  CanReplayLoader,
  activeFaultsAt,
  buildStandaloneTimelineUrl,
  findNearestFrameMatch,
  hasTapAsymmetryFault,
  isValidTimelineApiPath,
  normalizeTimelineApiPath,
  parseCanModeParam,
  parseCanReplayTimeline,
  parseCanViewParam,
  parseFiniteNonNegativeMs,
} from './can-replay';

function baseTimeline(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    vehicle_sil_timeline: 2,
    file: 'simulation.yaml',
    recorded_to_ms: 100,
    scenario: {
      file: 'scenarios/fails.yaml',
      name: 'speed too high',
      status: 'failed',
      over_at_ms: 50,
    },
    variables: [],
    steps: [
      { index: 1, kind: 'set', status: 'passed', start_ms: 0, at_ms: 0 },
      {
        index: 2,
        kind: 'expect',
        status: 'failed',
        start_ms: 50,
        at_ms: 50,
        failed: { at_ms: 50 },
      },
    ],
    series: [],
    limits: { dropped: [], can_dropped: [] },
    ...extra,
  };
}

describe('can-replay', () => {
  describe('normalizeTimelineApiPath & query helpers', () => {
    it('accepts same-origin api/timeline/<id> paths with or without leading slash', () => {
      expect(normalizeTimelineApiPath('api/timeline/run-1')).toBe('api/timeline/run-1');
      expect(normalizeTimelineApiPath('/api/timeline/run_2.json')).toBe('api/timeline/run_2.json');
      expect(isValidTimelineApiPath('api/timeline/abc-123_4.5')).toBe(true);
    });

    it('rejects external URLs, protocol-relative //, path traversal .., queries, and empty ids', () => {
      for (const bad of [
        '',
        'https://evil.example/api/timeline/1',
        'http://127.0.0.1:8080/api/timeline/1',
        '//evil.example/api/timeline/1',
        '//api/timeline/1',
        'api/timeline/..',
        'api/timeline/.',
        'api/timeline/foo..bar',
        'api/timeline/../session',
        '/api/timeline/run-1/extra',
        'api/timeline/run-1?token=leak',
        'api/timeline/run-1#frag',
        'api/timeline/',
        'api/session',
        null,
        undefined,
      ]) {
        expect(normalizeTimelineApiPath(bad), String(bad)).toBeNull();
        expect(isValidTimelineApiPath(bad), String(bad)).toBe(false);
      }
    });

    it('parses finite non-negative timestamps, view/mode params, and standalone timeline URLs', () => {
      expect(parseFiniteNonNegativeMs('0')).toBe(0);
      expect(parseFiniteNonNegativeMs('50.5')).toBe(50.5);
      expect(parseFiniteNonNegativeMs('-1')).toBeNull();
      expect(parseFiniteNonNegativeMs('NaN')).toBeNull();
      expect(parseFiniteNonNegativeMs('Infinity')).toBeNull();
      expect(parseFiniteNonNegativeMs('')).toBeNull();

      expect(parseCanViewParam('trace')).toBe('trace');
      expect(parseCanViewParam('latest')).toBe('latest');
      expect(parseCanViewParam('other')).toBeNull();

      expect(parseCanModeParam('raw')).toBe('raw');
      expect(parseCanModeParam('j1939')).toBe('j1939');
      expect(parseCanModeParam('can')).toBeNull();

      expect(buildStandaloneTimelineUrl('api/timeline/run-1', 'ja', 50)).toBe(
        'timeline/?src=%2Fapi%2Ftimeline%2Frun-1&at=50&lang=ja',
      );
      expect(buildStandaloneTimelineUrl('/api/timeline/run-1', 'en', null)).toBe(
        'timeline/?src=%2Fapi%2Ftimeline%2Frun-1&lang=en',
      );
      expect(
        buildStandaloneTimelineUrl('https://evil.example/api/timeline/1', 'en', 10),
      ).toBeNull();
    });
  });

  describe('parseCanReplayTimeline', () => {
    it('parses recorded CAN frames, computes deltas, J1939 decode, Latest Values, failureAtMs, and networks', () => {
      const result = parseCanReplayTimeline(
        JSON.stringify(
          baseTimeline({
            can_frames: [
              {
                at_ms: 10,
                network: 'J1939_CAN',
                id: 0x18ef2100,
                extended: true,
                dlc: 4,
                data: 'aa112233',
              },
              {
                at_ms: 50,
                network: 'J1939_CAN',
                id: 0x18efff00,
                extended: true,
                dlc: 4,
                data: 'bb445566',
              },
              {
                at_ms: 70,
                network: 'AUX_CAN',
                id: 0x123,
                extended: false,
                dlc: 2,
                data: 'dead',
                fd: true,
              },
            ],
          }),
        ),
        { sourceUrl: 'api/timeline/run-1' },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const m = result.model;
      expect(m.recordingState).toBe('recorded');
      expect(m.title).toBe('speed too high');
      expect(m.failureAtMs).toBe(50);
      expect(m.durationMs).toBe(100);
      expect(m.maxAtMs).toBe(70);
      expect(m.sourceUrl).toBe('api/timeline/run-1');
      expect(m.networks).toEqual(['AUX_CAN', 'J1939_CAN']);
      expect(m.droppedCount).toBe(0);
      expect(m.frames).toHaveLength(3);
      expect(m.latest).toHaveLength(3);

      expect(m.frames[0].seq).toBe(1);
      expect(m.frames[0].deltaMs).toBeNull();
      expect(m.frames[0].j1939?.daKind).toBe('specific');
      expect(m.frames[0].j1939?.daHex).toBe('0x21');

      expect(m.frames[1].deltaMs).toBe(40);
      expect(m.frames[1].j1939?.daKind).toBe('global');
      expect(m.frames[1].j1939?.daHex).toBe('0xFF');

      expect(m.frames[2].deltaMs).toBe(20);
      expect(m.frames[2].idHex).toBe('0x123');
      expect(m.frames[2].fd).toBe(true);
      expect(m.frames[2].j1939).toBeNull();
    });

    it('distinguishes not-recorded (can_frames omitted), empty (can_frames: []), and dropped frames', () => {
      const notRecorded = parseCanReplayTimeline(baseTimeline());
      expect(notRecorded.ok).toBe(true);
      if (notRecorded.ok) {
        expect(notRecorded.model.recordingState).toBe('not-recorded');
        expect(notRecorded.model.frames).toHaveLength(0);
      }

      const empty = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [],
          limits: {
            dropped: [],
            can_dropped: [{ network: 'J1939_CAN', dropped: 4, untimed_dropped: 2 }],
          },
        }),
      );
      expect(empty.ok).toBe(true);
      if (empty.ok) {
        expect(empty.model.recordingState).toBe('empty');
        expect(empty.model.droppedCount).toBe(6);
        expect(empty.model.dropped).toEqual({ total: 6, limit: 4, untimed: 2 });
        expect(empty.model.networks).toEqual(['J1939_CAN']);
      }

      const undocumentedDropped = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [],
          can_frames_dropped: 7,
          limits: { dropped: [] },
        }),
      );
      expect(undocumentedDropped.ok).toBe(true);
      if (undocumentedDropped.ok) {
        expect(undocumentedDropped.model.droppedCount).toBe(0);
        expect(undocumentedDropped.model.dropped).toEqual({ total: 0, limit: 0, untimed: 0 });
      }
    });

    it('rejects malformed JSON, non-timeline payloads, unsupported formats, invalid frames, and prototype pollution safely', () => {
      expect(parseCanReplayTimeline('{bad json')).toMatchObject({
        ok: false,
        code: 'invalid-json',
      });
      expect(parseCanReplayTimeline('{"hello": "world"}')).toMatchObject({
        ok: false,
        code: 'not-timeline',
      });
      expect(parseCanReplayTimeline('[]')).toMatchObject({ ok: false, code: 'not-timeline' });
      expect(parseCanReplayTimeline(JSON.stringify({ vehicle_sil_timeline: 1 }))).toMatchObject({
        ok: false,
        code: 'unsupported-format',
      });
      expect(parseCanReplayTimeline(JSON.stringify({ vehicle_sil_timeline: 5 }))).toMatchObject({
        ok: false,
        code: 'unsupported-format',
      });
      expect(
        parseCanReplayTimeline(JSON.stringify(baseTimeline({ can_frames: 'not-array' }))),
      ).toMatchObject({ ok: false, code: 'invalid-structure' });
      expect(
        parseCanReplayTimeline(
          JSON.stringify(baseTimeline({ can_frames: [{ at_ms: -5, id: 0x100 }] })),
        ),
      ).toMatchObject({ ok: false, code: 'invalid-structure' });
      expect(
        parseCanReplayTimeline(
          JSON.stringify(baseTimeline({ can_frames: [{ at_ms: 10, id: 0x800, extended: false }] })),
        ),
      ).toMatchObject({ ok: false, code: 'invalid-structure' });

      // Prototype pollution payload must not pollute Object.prototype
      const pollutedJson =
        '{"__proto__":{"polluted":true},"vehicle_sil_timeline":2,"recorded_to_ms":10,"scenario":null,"variables":[],"steps":[],"series":[],"can_frames":[]}';
      const res = parseCanReplayTimeline(pollutedJson);
      expect(res.ok).toBe(true);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

      // Accepts format 4 timelines with peer_generations, series[].gaps, events[].generation, and can_frames
      // while keeping bus-observed timestamps untouched and never guessing a sender ECU.
      const resV4 = parseCanReplayTimeline(
        baseTimeline({
          vehicle_sil_timeline: 4,
          peer_generations: [
            {
              participant: 'Engine',
              generation: 1,
              first_step_ms: 0,
              first_step_origin: 'zero',
              reconnects: 0,
            },
            {
              participant: 'Engine',
              generation: 2,
              first_step_ms: 80,
              first_step_origin: 'unknown',
              reconnects: 0,
            },
          ],
          series: [
            {
              variable: 'Engine.speed',
              source: 'sampled',
              encoding: 'changes',
              points: [
                [0, 42],
                [80, 42],
              ],
              gaps: [
                {
                  after_ms: 30,
                  before_ms: 80,
                  kind: 'generation_changed',
                  from_generation: 1,
                  to_generation: 2,
                },
              ],
            },
          ],
          events: [
            { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'started' },
            { at_ms: 50, participant: 'Engine', level: 'info', text: 'unattributed' },
            { at_ms: 80, participant: 'Engine', generation: 2, level: 'info', text: 'restarted' },
          ],
          steps: [{ index: 1, status: 'failed', failure: { at_ms: 85, code: 'scenario-failed' } }],
          can_frames: [
            {
              at_ms: 10,
              network: 'J1939_CAN',
              id: 0x18ef2100,
              extended: true,
              dlc: 4,
              data: 'aa112233',
            },
            {
              at_ms: 80,
              network: 'J1939_CAN',
              id: 0x18efff00,
              extended: true,
              dlc: 4,
              data: 'bb445566',
            },
          ],
        }),
      );
      expect(resV4.ok).toBe(true);
      if (resV4.ok) {
        expect(resV4.model.recordingState).toBe('recorded');
        expect(resV4.model.failureAtMs).toBe(85);
        expect(resV4.model.frames).toHaveLength(2);
        expect(resV4.model.frames[0].atMs).toBe(10);
        expect(resV4.model.frames[1].atMs).toBe(80);
        expect(resV4.model.frames[1].deltaMs).toBe(70);
        expect('participant' in resV4.model.frames[0]).toBe(false);
        expect('generation' in resV4.model.frames[0]).toBe(false);
        expect(resV4.model.networks).toEqual(['J1939_CAN']);
      }

      // Validates events structure on all formats and events[].generation strictly on v4.
      expect(
        parseCanReplayTimeline(baseTimeline({ vehicle_sil_timeline: 4, events: null })),
      ).toMatchObject({ ok: true });
      for (const badEvents of ['not-array', 42, {}]) {
        expect(
          parseCanReplayTimeline(baseTimeline({ vehicle_sil_timeline: 4, events: badEvents })),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'events',
        });
      }
      for (const badItem of [null, 42, 'str', []]) {
        expect(
          parseCanReplayTimeline(baseTimeline({ vehicle_sil_timeline: 4, events: [badItem] })),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'events[0]',
        });
      }
      for (const badGen of [
        null,
        undefined,
        0,
        -1,
        1.5,
        '1',
        true,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: 4,
              events: [
                {
                  at_ms: 10,
                  participant: 'Engine',
                  generation: badGen,
                  level: 'info',
                  text: 'bad',
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'events[0].generation',
        });
      }

      // Accepts valid v4 events[].generation_reset (1, MAX_SAFE_INTEGER, JSON 1.0, explicit undefined).
      for (const validReset of [1, Number.MAX_SAFE_INTEGER, undefined]) {
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: 4,
              events: [
                {
                  at_ms: 10,
                  participant: 'Engine',
                  generation: 1,
                  generation_reset: validReset,
                  level: 'info',
                  text: 'reset',
                },
              ],
            }),
          ),
        ).toMatchObject({ ok: true });
      }
      expect(
        parseCanReplayTimeline(
          JSON.stringify(
            baseTimeline({
              vehicle_sil_timeline: 4,
              events: [
                {
                  at_ms: 10,
                  participant: 'Engine',
                  generation: 1,
                  generation_reset: 1,
                  level: 'info',
                  text: 'reset-float-one',
                },
              ],
            }),
          ).replace('"generation_reset":1', '"generation_reset":1.0'),
        ),
      ).toMatchObject({ ok: true });

      // Rejects invalid events[].generation_reset and generation_reset without generation on v4.
      for (const badReset of [
        null,
        0,
        -1,
        1.5,
        '1',
        true,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: 4,
              events: [
                {
                  at_ms: 10,
                  participant: 'Engine',
                  generation: 1,
                  generation_reset: badReset,
                  level: 'info',
                  text: 'bad-reset',
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'events[0].generation_reset',
        });
      }
      expect(
        parseCanReplayTimeline(
          baseTimeline({
            vehicle_sil_timeline: 4,
            events: [
              {
                at_ms: 10,
                participant: 'Engine',
                generation_reset: 1,
                level: 'info',
                text: 'missing-gen',
              },
            ],
          }),
        ),
      ).toMatchObject({
        ok: false,
        code: 'invalid-structure',
        detail: 'events[0].generation_reset',
      });

      // Rejects v4-only peer_generations, series[].gaps, and events[].generation on format 2 and 3, and non-array series.
      for (const oldFmt of [2, 3]) {
        for (const oldGen of [1, null, undefined]) {
          expect(
            parseCanReplayTimeline(
              baseTimeline({
                vehicle_sil_timeline: oldFmt,
                events: [
                  {
                    at_ms: 10,
                    participant: 'Engine',
                    generation: oldGen,
                    level: 'info',
                    text: 'boot',
                  },
                ],
              }),
            ),
          ).toMatchObject({
            ok: false,
            code: 'invalid-structure',
            detail: 'events[0].generation',
          });
        }
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              events: [
                {
                  at_ms: 10,
                  participant: 'Engine',
                  generation_reset: 1,
                  level: 'info',
                  text: 'boot',
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'events[0].generation_reset',
        });
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              peer_generations: [
                {
                  participant: 'Engine',
                  generation: 1,
                  first_step_ms: 0,
                  first_step_origin: 'zero',
                  reconnects: 0,
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'peer_generations',
        });
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              peer_generations: [],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'peer_generations',
        });
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              series: [
                {
                  variable: 'Engine.speed',
                  source: 'sampled',
                  points: [[0, 42]],
                  gaps: [
                    {
                      after_ms: 30,
                      before_ms: 80,
                      kind: 'generation_changed',
                      from_generation: 1,
                      to_generation: 2,
                    },
                  ],
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'series[0].gaps',
        });
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              series: [
                {
                  variable: 'Engine.speed',
                  source: 'sampled',
                  points: [[0, 42]],
                  gaps: [],
                },
              ],
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'series[0].gaps',
        });
        expect(
          parseCanReplayTimeline(
            baseTimeline({
              vehicle_sil_timeline: oldFmt,
              series: 'not-array',
            }),
          ),
        ).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'series',
        });
      }

      // Accepts both v2 (failed) and v3 (failure) timeline formats for failureAtMs extraction.
      const resV3 = parseCanReplayTimeline(
        baseTimeline({
          vehicle_sil_timeline: 3,
          steps: [{ index: 1, status: 'failed', failure: { at_ms: 42, code: 'scenario-failed' } }],
        }),
      );
      expect(resV3.ok).toBe(true);
      if (resV3.ok) {
        expect(resV3.model.failureAtMs).toBe(42);
      }

      // A-Note#2: v3 step with failure: null and stray failed key does NOT fall back to failed.
      const resV3Null = parseCanReplayTimeline(
        baseTimeline({
          vehicle_sil_timeline: 3,
          steps: [
            {
              index: 1,
              status: 'failed',
              at_ms: 55,
              failure: null,
              failed: { at_ms: 12, code: 'stray' },
            },
          ],
        }),
      );
      expect(resV3Null.ok).toBe(true);
      if (resV3Null.ok) {
        expect(resV3Null.model.failureAtMs).toBe(55);
      }
    });

    it('finds all nearest frames within tolerance when multiple frames share the closest timestamp', () => {
      const parsed = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [
            { at_ms: 10, network: 'J1939_CAN', id: 0x100, extended: false, dlc: 1, data: '01' },
            { at_ms: 50, network: 'J1939_CAN', id: 0x101, extended: false, dlc: 1, data: '02' },
            { at_ms: 50, network: 'J1939_CAN', id: 0x102, extended: false, dlc: 1, data: '03' },
            { at_ms: 90, network: 'J1939_CAN', id: 0x103, extended: false, dlc: 1, data: '04' },
          ],
        }),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const match = findNearestFrameMatch(parsed.model.frames, 48);
      expect(match?.primaryIndex).toBe(1);
      expect([...(match?.nearestSeqs ?? [])]).toEqual([2, 3]);
    });
  });

  describe('CanReplayLoader', () => {
    let loader: CanReplayLoader;
    let httpMock: HttpTestingController;

    beforeEach(() => {
      sessionStorage.setItem('vehicle-sil-gui-token', 'secret-token');
      TestBed.configureTestingModule({
        providers: [
          provideHttpClient(withInterceptors([authInterceptor])),
          provideHttpClientTesting(),
        ],
      });
      loader = TestBed.inject(CanReplayLoader);
      httpMock = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
      httpMock.verify();
      TestBed.resetTestingModule();
      sessionStorage.clear();
    });

    it('fetches normalized api/timeline/<id> via HttpClient with Authorization header', async () => {
      const promise = firstValueFrom(loader.loadFromUrl('/api/timeline/run-42'));
      const req = httpMock.expectOne('api/timeline/run-42');
      expect(req.request.headers.get('Authorization')).toBe('Bearer secret-token');
      req.flush(
        JSON.stringify(
          baseTimeline({
            can_frames: [
              { at_ms: 25, network: 'J1939_CAN', id: 0x123, extended: false, data: 'AA' },
            ],
          }),
        ),
      );
      const res = await promise;
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.model.sourceUrl).toBe('api/timeline/run-42');
        expect(res.model.frames).toHaveLength(1);
      }
    });

    it('rejects external URLs without making any HTTP request', async () => {
      const res = await firstValueFrom(loader.loadFromUrl('https://evil.example/api/timeline/1'));
      expect(res).toMatchObject({ ok: false, code: 'invalid-url' });
    });

    it('returns http-error on non-200 responses and reads local files via File.text()', async () => {
      const errPromise = firstValueFrom(loader.loadFromUrl('api/timeline/missing'));
      const req = httpMock.expectOne('api/timeline/missing');
      req.flush('not found', { status: 404, statusText: 'Not Found' });
      const errRes = await errPromise;
      expect(errRes).toMatchObject({ ok: false, code: 'http-error', status: 404 });

      const file = new File(
        [
          JSON.stringify(
            baseTimeline({
              scenario: null,
              file: null,
              can_frames: [
                { at_ms: 5, network: 'CAN_A', id: 0x200, extended: false, data: '1122' },
              ],
            }),
          ),
        ],
        'local.timeline.json',
        { type: 'application/json' },
      );
      const localRes = await loader.loadFromFile(file);
      expect(localRes.ok).toBe(true);
      if (localRes.ok) {
        expect(localRes.model.title).toBe('local.timeline.json');
        expect(localRes.model.sourceUrl).toBeNull();
        expect(localRes.model.frames).toHaveLength(1);
      }
    });
  });

  describe('faults[] parsing, activeFaultsAt, and hasTapAsymmetryFault', () => {
    it('keeps legacy format-2 timelines without faults[] working with faults: []', () => {
      const res = parseCanReplayTimeline(baseTimeline({ can_frames: [] }));
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.model.faults).toEqual([]);
      expect(activeFaultsAt(res.model.faults, 50)).toEqual([]);
      expect(hasTapAsymmetryFault([])).toBe(false);
    });

    it('parses faults[] safely and evaluates half-open [start, end), point faults, unapplied faults, and tap asymmetry', () => {
      const res = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [],
          faults: [
            {
              index: 0,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Brake',
              controller: 'CanCtrl0',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 0, rx_suppressed: 5 },
              matched_controllers: 1,
            },
            {
              index: 1,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Engine',
              controller: null,
              direction: 'tx',
              requested_start_ms: 200,
              requested_end_ms: 300,
              effective_start_ms: 200,
              effective_end_ms: 300,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 3, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 2,
              placement: 'ecu_gate',
              network: 'CAN2',
              participant: 'Gateway',
              direction: 'tx',
              requested_start_ms: 350,
              requested_end_ms: 350,
              effective_start_ms: 350,
              effective_end_ms: 350,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 1, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 3,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Missing',
              direction: 'both',
              requested_start_ms: 400,
              requested_end_ms: null,
              effective_start_ms: null,
              effective_end_ms: null,
              end_reason: 'unapplied',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 0,
            },
          ],
        }),
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const faults = res.model.faults;
      expect(faults).toHaveLength(4);
      expect(faults[0]).toMatchObject({
        index: 0,
        placement: 'can_bus_simulator',
        network: 'CAN1',
        participant: 'Brake',
        controller: 'CanCtrl0',
        direction: 'rx',
        applied: true,
        dropCounts: { txCanceled: 0, rxSuppressed: 5 },
      });
      expect(faults[3].applied).toBe(false);

      // Before start -> empty
      expect(activeFaultsAt(faults, 99.9)).toEqual([]);
      // At effectiveStartMs -> active (rx => tap asymmetry true)
      const at100 = activeFaultsAt(faults, 100);
      expect(at100.map((f) => f.index)).toEqual([0]);
      expect(hasTapAsymmetryFault(at100)).toBe(true);
      // At effectiveEndMs (200) -> half-open excludes fault 0, includes fault 1 (bus sim tx => asymmetry false)
      const at200 = activeFaultsAt(faults, 200);
      expect(at200.map((f) => f.index)).toEqual([1]);
      expect(hasTapAsymmetryFault(at200)).toBe(false);
      // Point fault (350 === 350) with placement ecu_gate -> active at 350, asymmetry true
      const at350 = activeFaultsAt(faults, 350);
      expect(at350.map((f) => f.index)).toEqual([2]);
      expect(hasTapAsymmetryFault(at350)).toBe(true);
      expect(activeFaultsAt(faults, 350.1)).toEqual([]);
      // Unapplied fault is never active
      expect(activeFaultsAt(faults, 400)).toEqual([]);
      expect(activeFaultsAt(faults, null)).toEqual([]);
    });
  });

  describe('4-bit DLC 0..15 enforcement, can_log metadata, and skipInlineFrames', () => {
    it('enforces 4-bit CAN/CAN-FD DLC 0..15 while preserving 64-byte CAN FD payloads and mapping omitted DLC', () => {
      const valid = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [
            { at_ms: 1, network: 'CAN0', id: 0x123, fd: true, dlc: 15, data: 'AA'.repeat(64) },
            { at_ms: 2, network: 'CAN0', id: 0x124, fd: true, data: 'BB'.repeat(12) },
            { at_ms: 3, network: 'CAN0', id: 0x125, fd: true, data: 'CC'.repeat(64) },
          ],
        }),
      );
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.model.frames[0].dlc).toBe(15);
        expect(valid.model.frames[0].dataHex).toHaveLength(128);
        expect(valid.model.frames[1].dlc).toBe(9);
        expect(valid.model.frames[2].dlc).toBe(15);
      }

      for (const badDlc of [-1, 16, 64]) {
        const res = parseCanReplayTimeline(
          baseTimeline({
            can_frames: [{ at_ms: 1, network: 'CAN0', id: 0x123, fd: true, dlc: badDlc, data: '' }],
          }),
        );
        expect(res).toMatchObject({
          ok: false,
          code: 'invalid-structure',
          detail: 'can_frames[0].dlc',
        });
      }
    });

    it('parses can_log metadata and supports skipInlineFrames without allocating inline frames', () => {
      const res = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 100,
          can_log: {
            format: 1,
            max_bytes: 67_108_864,
            total_frames: 25_000,
            retained_frames: 25_000,
            dropped_frames: 0,
            untimed_dropped: 0,
            oldest_seq: 1,
            latest_seq: 25_000,
            oldest_ms: 0.5,
            latest_ms: 2500.0,
          },
          can_frames: [{ at_ms: 1, network: 'CAN0', id: 0x100, dlc: 1, data: '01' }],
        }),
        { sourceUrl: 'api/timeline/run-big', skipInlineFrames: true },
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.model.runId).toBe('run-big');
      expect(res.model.frames).toHaveLength(0);
      expect(res.model.latest).toHaveLength(0);
      expect(res.model.recordingState).toBe('recorded');
      expect(res.model.durationMs).toBe(2500.0);
      expect(res.model.canLog).toMatchObject({
        format: 1,
        totalFrames: 25_000,
        retainedFrames: 25_000,
        latestMs: 2500.0,
      });

      // Sidecar with total_frames > 0 and retained_frames == 0 (all evicted) is 'recorded', never 'empty'.
      const evicted = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 100,
          can_log: {
            format: 1,
            max_bytes: 1024,
            total_frames: 50,
            retained_frames: 0,
            dropped_frames: 50,
            untimed_dropped: 0,
          },
          can_frames: [],
        }),
      );
      expect(evicted.ok).toBe(true);
      if (!evicted.ok) return;
      expect(evicted.model.recordingState).toBe('recorded');
      expect(evicted.model.canLog).toMatchObject({
        totalFrames: 50,
        retainedFrames: 0,
        droppedFrames: 50,
      });

      // Sidecar with total_frames == 0 and retained_frames == 0 and empty inline frames is 'empty'.
      const trulyEmpty = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 100,
          can_log: {
            format: 1,
            max_bytes: 1024,
            total_frames: 0,
            retained_frames: 0,
            dropped_frames: 0,
            untimed_dropped: 0,
          },
          can_frames: [],
        }),
      );
      expect(trulyEmpty.ok).toBe(true);
      if (!trulyEmpty.ok) return;
      expect(trulyEmpty.model.recordingState).toBe('empty');
    });

    it('extracts authoritative scenario.failed_at_ms for post-steps and 0 ms failures without recorded_to_ms fallback', () => {
      // 1. Post-steps failure: all steps passed, scenario.failed_at_ms (120) != over_at_ms (130) != recorded_to_ms (200).
      const post = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 200,
          scenario: {
            name: 'post-steps dither',
            status: 'failed',
            over_at_ms: 130,
            end_ms: 200,
            failed_at_ms: 120,
          },
          steps: [{ index: 1, status: 'passed', start_ms: 0, at_ms: 0, failed: null }],
        }),
      );
      expect(post.ok).toBe(true);
      if (post.ok) expect(post.model.failureAtMs).toBe(120);

      // 2. 0 ms failure is preserved (not falsy / not null).
      const zero = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 50,
          scenario: {
            name: 'zero failure',
            status: 'failed',
            over_at_ms: 10,
            end_ms: 50,
            failed_at_ms: 0,
          },
          steps: [{ index: 1, status: 'passed', start_ms: 0, at_ms: 0, failed: null }],
        }),
      );
      expect(zero.ok).toBe(true);
      if (zero.ok) expect(zero.model.failureAtMs).toBe(0);

      // 3. Legacy failed scenario without scenario.failed_at_ms and without failed steps -> null (never recorded_to_ms).
      const legacy = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 200,
          scenario: { name: 'legacy', status: 'failed', over_at_ms: 130, end_ms: 200 },
          steps: [{ index: 1, status: 'passed', start_ms: 0, at_ms: 0, failed: null }],
        }),
      );
      expect(legacy.ok).toBe(true);
      if (legacy.ok) expect(legacy.model.failureAtMs).toBeNull();

      // 4. Passed run -> null even if stray failed_at_ms were present.
      const passed = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 200,
          scenario: { name: 'ok', status: 'passed', over_at_ms: 200, failed_at_ms: 120 },
          steps: [{ index: 1, status: 'passed', start_ms: 0, at_ms: 0, failed: null }],
        }),
      );
      expect(passed.ok).toBe(true);
      if (passed.ok) expect(passed.model.failureAtMs).toBeNull();

      // 5. F5: Legacy failed step with only start_ms -> null (never substitutes start_ms).
      const startOnly = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 200,
          scenario: { name: 'f5', status: 'failed', over_at_ms: 200, end_ms: 200 },
          steps: [
            { index: 2, status: 'failed', start_ms: 30, at_ms: null, failed: { at_ms: null } },
          ],
        }),
      );
      expect(startOnly.ok).toBe(true);
      if (startOnly.ok) expect(startOnly.model.failureAtMs).toBeNull();

      // 6. F6: scenario.failed_at_ms takes precedence over step.failed.at_ms.
      const conflict = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 100,
          scenario: { name: 'f6', status: 'failed', over_at_ms: 45, end_ms: 100, failed_at_ms: 40 },
          steps: [{ index: 1, status: 'failed', start_ms: 10, at_ms: 25, failed: { at_ms: 25 } }],
        }),
      );
      expect(conflict.ok).toBe(true);
      if (conflict.ok) expect(conflict.model.failureAtMs).toBe(40);

      // 7. -0 normalizes to +0.
      const negZero = parseCanReplayTimeline(
        baseTimeline({
          recorded_to_ms: 50,
          scenario: { name: 'nz', status: 'failed', failed_at_ms: -0 },
          steps: [{ index: 1, status: 'passed', start_ms: 0, at_ms: 0, failed: null }],
        }),
      );
      expect(negZero.ok).toBe(true);
      if (negZero.ok) expect(Object.is(negZero.model.failureAtMs, 0)).toBe(true);
    });

    it('suppresses false off-window nearest highlight when server window has older/newer pages (F-3)', () => {
      const parsed = parseCanReplayTimeline(
        baseTimeline({
          can_frames: [
            { at_ms: 100, network: 'CAN0', id: 0x100, dlc: 1, data: '01' },
            { at_ms: 200, network: 'CAN0', id: 0x100, dlc: 1, data: '02' },
            { at_ms: 300, network: 'CAN0', id: 0x100, dlc: 1, data: '03' },
          ],
        }),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const frames = parsed.model.frames;

      // Focus before loaded window with hasOlder=true -> null (no false highlight on first row)
      expect(findNearestFrameMatch(frames, 50, { hasOlder: true, hasNewer: false })).toBeNull();
      // Focus after loaded window with hasNewer=true -> null (no false highlight on last row)
      expect(findNearestFrameMatch(frames, 500, { hasOlder: false, hasNewer: true })).toBeNull();
      // Control: no older page -> first row genuinely nearest; no newer page -> last row genuinely nearest
      expect(
        findNearestFrameMatch(frames, 50, { hasOlder: false, hasNewer: true })?.primaryIndex,
      ).toBe(0);
      expect(
        findNearestFrameMatch(frames, 500, { hasOlder: true, hasNewer: false })?.primaryIndex,
      ).toBe(2);
      // Control: inside loaded window -> matches even when both hasOlder & hasNewer are true
      expect(
        findNearestFrameMatch(frames, 190, { hasOlder: true, hasNewer: true })?.primaryIndex,
      ).toBe(1);
      // Proximity guard: distant focus time beyond maxDistanceMs returns null instead of matching a frame from another time
      expect(
        findNearestFrameMatch(frames, 800, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toBeNull();
      expect(
        findNearestFrameMatch(frames, 500, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        })?.primaryIndex,
      ).toBe(2);
    });

    it('preserves networkKind on CanReplayFault and restricts tapAsymmetry to CAN or legacy null faults', () => {
      const parsed = parseCanReplayTimeline(
        baseTimeline({
          vehicle_sil_timeline: 3,
          recorded_to_ms: 500,
          faults: [
            {
              index: 0,
              placement: 'ecu_gate',
              network: 'LIN_BODY',
              network_kind: 'lin',
              participant: 'Body',
              direction: 'both',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 1,
              placement: 'ecu_gate',
              network: 'ETH_BACKBONE',
              network_kind: 'ethernet',
              participant: 'Gateway',
              direction: 'rx',
              requested_start_ms: 200,
              requested_end_ms: 300,
              effective_start_ms: 200,
              effective_end_ms: 300,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 2,
              placement: 'ecu_gate',
              network: 'J1939_CAN',
              network_kind: 'can',
              participant: 'Engine',
              direction: 'rx',
              requested_start_ms: 300,
              requested_end_ms: 400,
              effective_start_ms: 300,
              effective_end_ms: 400,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 3,
              placement: 'ecu_gate',
              network: 'LEGACY_BUS',
              participant: 'Legacy',
              direction: 'rx',
              requested_start_ms: 400,
              requested_end_ms: 500,
              effective_start_ms: 400,
              effective_end_ms: 500,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
          ],
        }),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.model.faults.map((f) => f.networkKind)).toEqual([
        'lin',
        'ethernet',
        'can',
        null,
      ]);

      // LIN-only active fault -> tapAsymmetry MUST be false
      expect(hasTapAsymmetryFault(activeFaultsAt(parsed.model.faults, 150))).toBe(false);
      // Ethernet-only active fault -> tapAsymmetry MUST be false
      expect(hasTapAsymmetryFault(activeFaultsAt(parsed.model.faults, 250))).toBe(false);
      // CAN active fault -> tapAsymmetry MUST be true
      expect(hasTapAsymmetryFault(activeFaultsAt(parsed.model.faults, 350))).toBe(true);
      // Legacy unknown (null) active fault -> tapAsymmetry MUST be true
      expect(hasTapAsymmetryFault(activeFaultsAt(parsed.model.faults, 450))).toBe(true);

      // CanFaultBanner renders CAN/LIN/ETH badges and suppresses tapAsymmetry warning for LIN/ETH-only faults
      const fixture = TestBed.createComponent(CanFaultBanner);
      fixture.componentRef.setInput('faults', parsed.model.faults);
      fixture.componentRef.setInput('activeFaults', activeFaultsAt(parsed.model.faults, 150));
      fixture.componentRef.setInput('cursorAtMs', 150);
      fixture.componentRef.setInput('tapAsymmetry', true);
      fixture.detectChanges();
      const el: HTMLElement = fixture.nativeElement;
      const chipBadges = Array.from(
        el.querySelectorAll('.fault-chip [data-testid="can-fault-network-kind"]'),
      ).map((n) => n.textContent?.trim());
      expect(chipBadges).toEqual(['LIN', 'ETH', 'CAN']);
      expect(el.querySelector('[data-testid="can-tap-asymmetry-warning"]')).toBeNull();
      expect(
        el.querySelector('[data-testid="can-fault-banner"]')?.getAttribute('data-tap-asymmetry'),
      ).toBe('false');

      // Switching active faults to CAN enables the tapAsymmetry warning
      fixture.componentRef.setInput('activeFaults', activeFaultsAt(parsed.model.faults, 350));
      fixture.componentRef.setInput('cursorAtMs', 350);
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="can-tap-asymmetry-warning"]')).not.toBeNull();
      expect(
        el.querySelector('[data-testid="can-fault-banner"]')?.getAttribute('data-tap-asymmetry'),
      ).toBe('true');
    });
  });
});
