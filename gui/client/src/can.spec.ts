import { getLowClient } from './front-low';
import {
  CAN_WATCH_PERIOD_MS,
  CanFeed,
  MAX_CLIENT_CAN_FRAMES,
  MAX_WINDOW_ROWS,
  decodeCanRawFrameJ1939,
  formatCanRawFrameData,
  formatCanRawFrameId,
} from './can';
import { clearJ1939DecodeCache, getJ1939DecodeCacheSize } from './can-j1939';
import { createClient } from './client';
import { createFront, createFrontWithTransport } from './front';
import type { CanSummary } from './protocol';
import { FakeWebSockets } from './testing/fake-web-socket';

function makeCanSummary(overrides: Partial<CanSummary> = {}): CanSummary {
  return {
    state: 'recording',
    reason: null,
    networks: ['J1939_CAN'],
    total_frames: 0,
    kept_frames: 0,
    oldest_seq: null,
    latest_seq: 0,
    dropped: {
      total: 0,
      queue: 0,
      stream: 0,
      untimed: 0,
      buffer: 0,
      by_network: {},
    },
    ...overrides,
  };
}

function makeAllowed() {
  const ok = { ok: true, reason: null, message: null };
  return {
    start: ok,
    stop: ok,
    force: ok,
    save: { ...ok, caution: null },
  };
}

function makeRuntime() {
  return {
    mode: 'cold',
    state: 'cold',
    config: null,
    reason: 'launcher-unsupported',
    message: 'cold mode',
  };
}

function makeSessionPayload(id: string, can: CanSummary, state: 'running' | 'ended' = 'running') {
  return {
    id,
    file: 'simulation.yaml',
    speed: null,
    state,
    launcher: {
      running: state === 'running',
      mode: 'cold',
      process_alive: state === 'running',
      exit_code: state === 'ended' ? 0 : null,
      signal: null,
      silent_s: null,
    },
    stop: 'none',
    phase: state === 'running' ? 'running' : 'ended',
    last_seq: 1,
    last_t_ms: 10,
    time: null,
    last_command: null,
    launcher_state: null,
    allowed: makeAllowed(),
    check: null,
    participants: [],
    findings: [],
    result: null,
    log: {},
    problems: [],
    problems_omitted: 0,
    scenario: null,
    timeline_url: null,
    intent: { record_can: true },
    can,
  };
}

function makeHelloPayload(instance: string, session: ReturnType<typeof makeSessionPayload> | null) {
  return {
    type: 'hello',
    vehicle_sil_gui: 5,
    version: '0.10.0',
    instance,
    stream_seq: 1,
    session,
    allowed: makeAllowed(),
    replay: null,
    runtime: makeRuntime(),
  };
}

describe('ClientCan / CanFeed', () => {
  it('ingests frames, decodes flags & J1939, computes sequential deltaMs, and handles null at_ms', () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      client.connect();
      const sock = sockets.last();
      sock.open();

      expect(client.can.state().visibility).toBe('unattached');
      const stopWatch = client.can.watch({ periodMs: 75 });
      expect(client.can.state().watching).toBe(true);

      sock.send(makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())));
      sock.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['J1939_CAN', 'BODY_CAN'],
        frames: [
          [1, 10.0, 0, 0x123, 0, 4, '01020304'],
          [2, 25.5, 0, 0x0cf00400, 1, 8, '0011223344556677'],
          [3, null, 1, 0x18eaff17, 7, 3, '00ee00'],
          [4, 40.0, 0, 0x18ea1700, 1, 3, '04f000'],
        ],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 4,
        has_more: false,
      });
      vi.advanceTimersByTime(100);

      const snap = client.can.state();
      expect(snap.runId).toBe('run-1');
      expect(snap.visibility).toBe('recording');
      expect(snap.latestSeq).toBe(4);
      expect(snap.frames).toHaveLength(4);

      expect(snap.frames[0]).toMatchObject({
        seq: 1,
        atMs: 10.0,
        deltaMs: null,
        network: 'J1939_CAN',
        id: 0x123,
        idHex: '0x123',
        extended: false,
        rtr: false,
        fd: false,
        dlc: 4,
        dataHex: '01020304',
        dataSpaced: '01 02 03 04',
        j1939: null,
      });
      expect(snap.frames[1]).toMatchObject({
        seq: 2,
        atMs: 25.5,
        deltaMs: 15.5,
        network: 'J1939_CAN',
        idHex: '0x0CF00400',
        extended: true,
        rtr: false,
        fd: false,
        j1939: {
          priority: 3,
          pgn: 0xf004,
          pgnHex: '0xF004',
          sa: 0x00,
          da: null,
          daHex: null,
          daKind: 'none',
          pdu1: false,
        },
      });
      // Untimed frame has null atMs and null deltaMs; does not break next timed deltaMs
      expect(snap.frames[2]).toMatchObject({
        seq: 3,
        atMs: null,
        deltaMs: null,
        network: 'BODY_CAN',
        extended: true,
        rtr: true,
        fd: true,
        j1939: {
          pgn: 0xea00,
          da: 0xff,
          daHex: '0xFF',
          daKind: 'global',
          pdu1: true,
        },
      });
      expect(snap.frames[3]).toMatchObject({
        seq: 4,
        atMs: 40.0,
        deltaMs: 14.5,
        j1939: {
          pgn: 0xea00,
          da: 0x17,
          daHex: '0x17',
          daKind: 'specific',
          pdu1: true,
        },
      });

      stopWatch();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers multi-batch has_more streams without prematurely advancing latestSeq', () => {
    const sent: unknown[] = [];
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed({
      send: (m) => {
        sent.push(m);
        return true;
      },
      onBatch: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    const stop = feed.watch();
    emit([
      makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())),
      {
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['CAN0'],
        frames: [
          [1, 1.0, 0, 0x100, 0, 1, '01'],
          [2, 2.0, 0, 0x100, 0, 1, '02'],
        ],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 4,
        has_more: true,
      },
    ]);
    expect(feed.state().frames.map((f) => f.seq)).toEqual([1, 2]);
    expect(feed.state().latestSeq).toBe(2);

    emit([
      {
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['CAN0'],
        frames: [
          [3, 3.0, 0, 0x100, 0, 1, '03'],
          [4, 4.0, 0, 0x100, 0, 1, '04'],
        ],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 4,
        has_more: false,
      },
    ]);
    expect(feed.state().frames.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
    expect(feed.state().latestSeq).toBe(4);
    stop();
  });

  it('bounds the client sliding window to MAX_WINDOW_ROWS (4_000) and evicts oldest frames', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed({
      send: () => true,
      onBatch: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    expect(MAX_WINDOW_ROWS).toBe(4_000);
    expect(MAX_CLIENT_CAN_FRAMES).toBe(MAX_WINDOW_ROWS);
    emit([makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary()))]);

    const total = MAX_WINDOW_ROWS + 250;
    for (let start = 1; start <= total; start += 500) {
      const end = Math.min(total, start + 499);
      const frames = [];
      for (let seq = start; seq <= end; seq++) {
        frames.push([seq, seq * 0.1, 0, 0x100, 0, 1, 'aa']);
      }
      emit([
        {
          type: 'can_frames',
          run_id: 'run-1',
          networks: ['CAN0'],
          frames,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
          client_dropped: 0,
          latest_seq: total,
          has_more: end < total,
        },
      ]);
    }

    const snap = feed.state();
    expect(snap.frames).toHaveLength(MAX_WINDOW_ROWS);
    expect(snap.frames[0].seq).toBe(251);
    expect(snap.frames[snap.frames.length - 1].seq).toBe(total);
    expect(snap.clientEvicted).toBe(250);
    expect(snap.latestSeq).toBe(total);
  });

  it('ref-counts watch(), picks shortest clamped periodMs, sends unwatch_can on last stop, and auto-re-watches on reconnect & run switch', () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      client.connect();
      const sock1 = sockets.last();
      sock1.open();
      sock1.send(makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())));
      vi.advanceTimersByTime(100);

      // First watcher uses default 100 ms
      const stop1 = client.can.watch();
      expect(sock1.sent.at(-1)).toEqual({
        type: 'watch_can',
        run_id: 'run-1',
        after_seq: 0,
        period_ms: CAN_WATCH_PERIOD_MS,
      });

      // Second watcher asks for 10 ms -> clamped to 50 ms
      const stop2 = client.can.watch({ periodMs: 10 });
      expect(sock1.sent.at(-1)).toEqual({
        type: 'watch_can',
        run_id: 'run-1',
        after_seq: 0,
        period_ms: 50,
      });

      // Receive 2 frames and slow-client drop count
      sock1.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['J1939_CAN'],
        frames: [
          [5, 50, 0, 0x100, 0, 1, '01'],
          [6, 60, 0, 0x100, 0, 1, '02'],
        ],
        dropped: { total: 1, queue: 1, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 4,
        latest_seq: 6,
        has_more: false,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().latestSeq).toBe(6);
      expect(client.can.state().clientDropped).toBe(4);

      // Stopping faster watcher restores 100 ms with after_seq=6
      stop2();
      stop2(); // idempotent
      expect(sock1.sent.at(-1)).toEqual({
        type: 'watch_can',
        run_id: 'run-1',
        after_seq: 6,
        period_ms: 100,
      });

      // Disconnect -> visibility becomes unattached; reconnect does NOT send watch_can before hello
      sock1.close(1006, 'dropped');
      expect(client.can.state().visibility).toBe('unattached');
      vi.advanceTimersByTime(2000);
      const sock2 = sockets.last();
      expect(sock2).not.toBe(sock1);
      sock2.open();
      expect(sock2.sent.some((m) => (m as { type?: string }).type === 'watch_can')).toBe(false);

      // Same instance + same run hello keeps frames and sends watch_can from latestSeq=6
      sock2.send(makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())));
      vi.advanceTimersByTime(100);
      expect(client.can.state().frames).toHaveLength(2);
      expect(sock2.sent.at(-1)).toEqual({
        type: 'watch_can',
        run_id: 'run-1',
        after_seq: 6,
        period_ms: 100,
      });

      // Connected run switch to run-2 resets client buffer without sending a redundant watch_can
      const sentBeforeSwitch = sock2.sent.length;
      sock2.send({
        type: 'session',
        stream_seq: 2,
        session: makeSessionPayload('run-2', makeCanSummary({ state: 'waiting' })),
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().runId).toBe('run-2');
      expect(client.can.state().frames).toHaveLength(0);
      expect(client.can.state().clientDropped).toBe(0);
      expect(client.can.state().latestSeq).toBe(0);
      expect(client.can.state().visibility).toBe('waiting');
      expect(sock2.sent).toHaveLength(sentBeforeSwitch);

      // Stopping last watcher sends unwatch_can
      stop1();
      expect(client.can.state().watching).toBe(false);
      expect(sock2.sent.at(-1)).toEqual({ type: 'unwatch_can' });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks all visibility states, clear(), and exposes front.can', () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      getLowClient(front).connect();
      const sock = sockets.last();
      sock.open();

      const seen: string[] = [];
      const unsub = front.can.subscribe((snap) => seen.push(snap.visibility));

      sock.send(
        makeHelloPayload(
          'inst-1',
          makeSessionPayload('run-1', makeCanSummary({ state: 'off', reason: 'not-requested' })),
        ),
      );
      vi.advanceTimersByTime(100);
      expect(front.can.state().visibility).toBe('not-recording');
      expect(front.can.state().summary?.reason).toBe('not-requested');

      sock.send({
        type: 'can_status',
        stream_seq: 2,
        run_id: 'run-1',
        can: makeCanSummary({ state: 'waiting' }),
      });
      vi.advanceTimersByTime(100);
      expect(front.can.state().visibility).toBe('waiting');

      sock.send({
        type: 'can_status',
        stream_seq: 3,
        run_id: 'run-1',
        can: makeCanSummary({ state: 'recording' }),
      });
      sock.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['J1939_CAN'],
        frames: [[1, 10, 0, 0x123, 0, 1, 'aa']],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 1,
        has_more: false,
      });
      vi.advanceTimersByTime(100);
      expect(front.can.state().visibility).toBe('recording');
      expect(front.can.state().frames).toHaveLength(1);

      // clear() empties frames and resets deltaMs continuity while keeping latestSeq=1
      front.can.clear();
      expect(front.can.state().frames).toHaveLength(0);
      expect(front.can.state().latestSeq).toBe(1);

      sock.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['J1939_CAN'],
        frames: [[2, 30, 0, 0x123, 0, 1, 'bb']],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 2,
        has_more: false,
      });
      sock.send({
        type: 'can_status',
        stream_seq: 4,
        run_id: 'run-1',
        can: makeCanSummary({ state: 'ended', total_frames: 2, kept_frames: 2, latest_seq: 2 }),
      });
      vi.advanceTimersByTime(100);
      expect(front.can.state().frames[0].deltaMs).toBeNull();
      expect(front.can.state().visibility).toBe('ended');
      expect(seen).toContain('not-recording');
      expect(seen).toContain('waiting');
      expect(seen).toContain('recording');
      expect(seen).toContain('ended');

      unsub();
      front.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends watch_can with after_seq=0 upon hello after reconnect across run switch or server restart (B1)', () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      client.connect();
      const sock1 = sockets.last();
      sock1.open();
      const stop = client.can.watch({ periodMs: 50 });
      sock1.send(makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())));
      sock1.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['J1939_CAN'],
        frames: Array.from({ length: 60 }, (_, i) => [i + 1, i * 1.0, 0, 0x100, 0, 1, 'aa']),
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 60,
        has_more: false,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().latestSeq).toBe(60);

      // Disconnect while run-1 ends and run-2 starts -> reconnect
      sock1.close(1006, 'dropped');
      vi.advanceTimersByTime(2000);
      const sock2 = sockets.last();
      sock2.open();
      // Must NOT send watch_can before hello arrives
      expect(sock2.sent.some((m) => (m as { type?: string }).type === 'watch_can')).toBe(false);

      // Server sends hello for run-2 -> client sends watch_can(run_id: 'run-2', after_seq: 0)
      sock2.send(makeHelloPayload('inst-1', makeSessionPayload('run-2', makeCanSummary())));
      sock2.send({ type: 'synced', stream_seq: 2, run_id: 'run-2', last_seq: 1 });
      vi.advanceTimersByTime(100);
      expect(sock2.sent.filter((m) => (m as { type?: string }).type === 'watch_can')).toEqual([
        { type: 'watch_can', run_id: 'run-2', after_seq: 0, period_ms: 50 },
      ]);

      // Server delivers frames 1..80 of run-2 -> all 80 retained with clientDropped=0
      sock2.send({
        type: 'can_frames',
        run_id: 'run-2',
        networks: ['J1939_CAN'],
        frames: Array.from({ length: 80 }, (_, i) => [i + 1, i * 1.0, 0, 0x200, 0, 1, 'bb']),
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 80,
        has_more: false,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().frames).toHaveLength(80);
      expect(client.can.state().frames[0].seq).toBe(1);
      expect(client.can.state().latestSeq).toBe(80);
      expect(client.can.state().clientDropped).toBe(0);

      // Reconnect to new server instance (inst-2) even with same run_id ('run-2') resets after_seq=0
      sock2.close(1006, 'restarted');
      vi.advanceTimersByTime(2000);
      const sock3 = sockets.last();
      sock3.open();
      sock3.send(makeHelloPayload('inst-2', makeSessionPayload('run-2', makeCanSummary())));
      vi.advanceTimersByTime(100);
      expect(sock3.sent.filter((m) => (m as { type?: string }).type === 'watch_can')).toEqual([
        { type: 'watch_can', run_id: 'run-2', after_seq: 0, period_ms: 50 },
      ]);

      stop();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not double-count clientDropped on connected run switch under default batchMs (B2)', () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      client.connect();
      const sock = sockets.last();
      sock.open();
      const stop = client.can.watch({ periodMs: 50 });
      sock.send(makeHelloPayload('inst-1', makeSessionPayload('run-1', makeCanSummary())));
      vi.advanceTimersByTime(100);

      const watchCountBefore = sock.sent.filter(
        (m) => (m as { type?: string }).type === 'watch_can',
      ).length;

      // Connected run switch: session(run-2) and first burst can_frames arrive within one 100ms batch
      sock.send({
        type: 'session',
        stream_seq: 2,
        session: makeSessionPayload('run-2', makeCanSummary({ state: 'recording' })),
      });
      sock.send({
        type: 'can_frames',
        run_id: 'run-2',
        networks: ['J1939_CAN'],
        frames: Array.from({ length: 100 }, (_, i) => [201 + i, i * 1.0, 0, 0x300, 0, 1, 'cc']),
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 200,
        latest_seq: 1000,
        has_more: true,
      });
      vi.advanceTimersByTime(100);

      // No redundant watch_can sent on connected session switch -> clientDropped stays exact (200)
      const watchCountAfter = sock.sent.filter(
        (m) => (m as { type?: string }).type === 'watch_can',
      ).length;
      expect(watchCountAfter).toBe(watchCountBefore);
      expect(client.can.state().runId).toBe('run-2');
      expect(client.can.state().clientDropped).toBe(200);
      expect(client.can.state().frames[0].seq).toBe(201);

      stop();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps per-ID latest entries, counts, intervals, and insertion order intact across >10,000-frame ring eviction', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed({
      send: () => true,
      onBatch: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    emit([makeHelloPayload('inst-1', makeSessionPayload('run-rollover', makeCanSummary()))]);
    const nets = ['CAN_A', 'CAN_B'];
    const drops = { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} };

    // 1. Stopped ID (CAN_B 0x201, 3 frames at 0..100ms) + slow periodic ID (CAN_B 0x202 at t=100ms)
    const batch1: [number, number | null, number, number, number, number, string][] = [
      [1, 0, 1, 0x201, 0, 4, 'aabbcc00'],
      [2, 50, 1, 0x201, 0, 4, 'aabbcc01'],
      [3, 100, 1, 0x201, 0, 4, 'aabbcc02'],
      [4, 100, 1, 0x202, 0, 2, '0100'],
    ];
    // Fill up to seq 9999 with alternating CAN_A 0x200 / CAN_B 0x200, plus second slow frame at seq 9000
    for (let seq = 5; seq <= 10_500; seq++) {
      if (seq === 9000) {
        batch1.push([seq, 9000, 1, 0x202, 0, 2, '01ff']);
      } else {
        const netIdx = seq % 2 === 0 ? 0 : 1;
        batch1.push([seq, seq, netIdx, 0x200, 0, 4, '10203040']);
      }
    }

    for (let i = 0; i < batch1.length; i += 1000) {
      const slice = batch1.slice(i, i + 1000);
      emit([
        {
          type: 'can_frames',
          run_id: 'run-rollover',
          networks: nets,
          frames: slice,
          dropped: drops,
          client_dropped: 0,
          latest_seq: slice[slice.length - 1][0],
          has_more: i + 1000 < batch1.length,
        },
      ]);
    }

    const snap = feed.state();
    expect(snap.frames).toHaveLength(MAX_WINDOW_ROWS);
    expect(snap.clientEvicted).toBe(10_500 - MAX_WINDOW_ROWS);
    expect(snap.maxAtMs).toBe(10_500);
    expect(snap.latestOverflow).toBe(0);
    expect(snap.latest.map((e) => `${e.latestFrame.network}:${e.latestFrame.idHex}`)).toEqual([
      'CAN_B:0x201',
      'CAN_B:0x202',
      'CAN_B:0x200',
      'CAN_A:0x200',
    ]);
    // Stopped early ID survived trace eviction with full count & timestamp
    expect(snap.latest[0]).toMatchObject({ count: 3, lastAtMs: 100, lastIntervalMs: 50 });
    // Slow periodic ID kept its first frame history despite seq 4 eviction
    expect(snap.latest[1]).toMatchObject({
      count: 2,
      lastIntervalMs: 8900,
      hasChanges: true,
      changedBytes: [false, true],
      lastAtMs: 9000,
    });
    // Cumulative counts exceed per-ID share of the 4k sliding window
    expect(snap.latest[2].count + snap.latest[3].count).toBe(10_495);

    feed.clear();
    expect(feed.state().latest).toEqual([]);
    expect(feed.state().maxAtMs).toBeNull();
  });

  it('ingests 12,000 frames into a bounded 4,000-row sliding window with monotonic seq and lazy J1939/hex formatting', () => {
    clearJ1939DecodeCache();
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed({
      send: () => true,
      onBatch: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    emit([makeHelloPayload('inst-1', makeSessionPayload('run-stress', makeCanSummary()))]);

    const total = 12_000;
    const batchSize = 500;
    const drops = { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} };
    const extIds = [0x0cf00400, 0x18ef2100, 0x18eaff17, 0x18fef100];

    for (let start = 1; start <= total; start += batchSize) {
      const end = Math.min(total, start + batchSize - 1);
      const frames: [number, number, number, number, number, number, string][] = [];
      for (let seq = start; seq <= end; seq++) {
        const isExt = seq % 2 === 0;
        const id = isExt ? extIds[(seq >>> 1) % extIds.length] : 0x100 + (seq & 0x0f);
        frames.push([seq, seq * 0.5, seq & 1, id, isExt ? 1 : 0, 8, '0102030405060708']);
      }
      emit([
        {
          type: 'can_frames',
          run_id: 'run-stress',
          networks: ['J1939_CAN', 'AUX_CAN'],
          frames,
          dropped: drops,
          client_dropped: 0,
          latest_seq: end,
          has_more: end < total,
        },
      ]);
    }

    // Ingestion must NOT have eagerly decoded J1939 IDs for any of the 120,000 frames
    expect(getJ1939DecodeCacheSize()).toBe(0);

    const snap = feed.state();
    expect(snap.latestSeq).toBe(total);
    expect(snap.clientEvicted).toBe(total - MAX_WINDOW_ROWS);
    expect(snap.frames).toHaveLength(MAX_WINDOW_ROWS);

    // Monotonic seq preserved across the entire 4,000-row sliding window
    const expectedFirstSeq = total - MAX_WINDOW_ROWS + 1;
    for (let i = 0; i < snap.frames.length; i++) {
      expect(snap.frames[i].seq).toBe(expectedFirstSeq + i);
    }

    // Still zero J1939 decodes until a rendered row actually reads .j1939
    expect(getJ1939DecodeCacheSize()).toBe(0);

    // Access lazy formatted fields on two rows sharing the same extended ID -> memoized reference
    const extRowA = snap.frames.find((f) => f.extended && f.id === 0x0cf00400)!;
    const extRowB = snap.frames.find((f) => f !== extRowA && f.extended && f.id === 0x0cf00400)!;
    expect(extRowA.idHex).toBe('0x0CF00400');
    expect(extRowA.dataSpaced).toBe('01 02 03 04 05 06 07 08');
    expect(extRowA.j1939).toBe(extRowB.j1939);
    expect(extRowA.j1939?.pgnHex).toBe('0xF004');
    expect(getJ1939DecodeCacheSize()).toBe(1);

    // Lazy helper functions agree with lazy CanFrame getters
    expect(formatCanRawFrameId({ id: 0x0cf00400, flags: 1 })).toBe('0x0CF00400');
    expect(formatCanRawFrameData({ dataHex: '01020304' })).toBe('01 02 03 04');
    expect(decodeCanRawFrameJ1939({ id: 0x0cf00400, flags: 1 })).toBe(extRowA.j1939);
    expect(decodeCanRawFrameJ1939({ id: 0x123, flags: 0 })).toBeNull();

    // Snapshot immutability: earlier snapshot remains frozen even when newer batches arrive
    const frozenBefore = feed.state();
    emit([
      {
        type: 'can_frames',
        run_id: 'run-stress',
        networks: ['J1939_CAN', 'AUX_CAN'],
        frames: [[total + 1, (total + 1) * 0.5, 0, 0x18ef2100, 1, 2, 'aabb']],
        dropped: drops,
        client_dropped: 0,
        latest_seq: total + 1,
        has_more: false,
      },
    ]);
    expect(frozenBefore.frames[0].seq).toBe(expectedFirstSeq);
    expect(frozenBefore.frames[frozenBefore.frames.length - 1].seq).toBe(total);
    expect(feed.state().frames[0].seq).toBe(expectedFirstSeq + 1);
    expect(feed.state().frames[feed.state().frames.length - 1].seq).toBe(total + 1);
  });

  it('supports configurable maxFrames window capacity', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed(
      {
        send: () => true,
        onBatch: (listener) => {
          listeners.push(listener);
          return () => undefined;
        },
      },
      undefined,
      () => ({}),
      undefined,
      64,
    );
    emit([
      makeHelloPayload('inst-1', makeSessionPayload('run-custom', makeCanSummary())),
      {
        type: 'can_frames',
        run_id: 'run-custom',
        networks: ['CAN0'],
        frames: Array.from({ length: 100 }, (_, i) => [i + 1, i, 0, 0x100, 0, 1, 'aa']),
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 100,
        has_more: false,
      },
    ]);
    const snap = feed.state();
    expect(snap.frames).toHaveLength(64);
    expect(snap.frames[0].seq).toBe(37);
    expect(snap.frames[63].seq).toBe(100);
    expect(snap.clientEvicted).toBe(36);
  });

  it('handles external monitor attach via hello.can_monitor & can_status.monitor, untimed frames, Run <-> Monitor switching, and HTTP helpers', async () => {
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const requests: { method: string; path: string; body?: unknown }[] = [];
      const monitorSummary = {
        id: 'can-monitor-1',
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
        participant_name: 'ExtMon',
        state: 'recording' as const,
        error: null,
        can: makeCanSummary({ state: 'recording', networks: ['CAN1'] }),
      };
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        http: (req, done) => {
          requests.push({ method: req.method, path: req.path, body: req.body });
          if (req.path === 'api/can-monitor' && req.method === 'GET') {
            done({ ok: true, body: { instance: 'inst-1', monitor: null } });
          } else if (req.path === 'api/can-monitor' && req.method === 'POST') {
            done({ ok: true, body: { instance: 'inst-1', monitor: monitorSummary } });
          } else if (req.path === 'api/can-monitor/stop' && req.method === 'POST') {
            done({
              ok: true,
              body: {
                instance: 'inst-1',
                monitor: {
                  ...monitorSummary,
                  state: 'ended',
                  can: makeCanSummary({ state: 'ended', networks: ['CAN1'] }),
                },
              },
            });
          } else {
            done({ ok: true, body: {} });
          }
        },
        socket: sockets.factory,
      });

      // HTTP helpers
      const initial = await client.canMonitor();
      expect(initial.monitor).toBeNull();
      const started = await client.startCanMonitor({
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
        participant_name: 'ExtMon',
      });
      expect(started.monitor?.id).toBe('can-monitor-1');
      expect(started.monitor?.registry_uri).toBe('silkit://127.0.0.1:8500');
      const stopped = await client.stopCanMonitor();
      expect(stopped.monitor?.state).toBe('ended');
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'GET api/can-monitor',
        'POST api/can-monitor',
        'POST api/can-monitor/stop',
      ]);

      // WS lifecycle: hello -> Run -> Monitor -> untimed frames -> Run switch -> hello.can_monitor reconnect
      client.connect();
      const sock = sockets.last();
      sock.open();
      const stop = client.can.watch({ periodMs: 50 });

      sock.send(
        makeHelloPayload(
          'inst-1',
          makeSessionPayload(
            'run-1',
            makeCanSummary({ state: 'recording', networks: ['RUN_BUS'] }),
          ),
        ),
      );
      sock.send({
        type: 'can_frames',
        run_id: 'run-1',
        networks: ['RUN_BUS'],
        frames: [[1, 10.0, 0, 0x100, 0, 2, '1122']],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 1,
        has_more: false,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().runId).toBe('run-1');
      expect(client.can.state().monitor).toBeNull();
      expect(client.can.state().frames).toHaveLength(1);
      expect(client.can.state().latest).toHaveLength(1);

      // Switch Run -> External Monitor via can_status.monitor
      const watchBeforeMonitor = sock.sent.filter(
        (m) => (m as { type?: string }).type === 'watch_can',
      ).length;
      sock.send({
        type: 'can_status',
        stream_seq: 5,
        run_id: 'can-monitor-1',
        can: makeCanSummary({ state: 'recording', networks: ['CAN1'] }),
        monitor: {
          id: 'can-monitor-1',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: 'ExtMon',
          state: 'recording',
          error: null,
        },
      });
      sock.send({
        type: 'can_frames',
        run_id: 'can-monitor-1',
        networks: ['CAN1'],
        frames: [[1, null, 0, 0x123, 4, 4, 'DEADBEEF']],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 1,
        has_more: false,
      });
      vi.advanceTimersByTime(100);

      const monSnap = client.can.state();
      expect(monSnap.runId).toBe('can-monitor-1');
      expect(monSnap.monitor).toMatchObject({
        id: 'can-monitor-1',
        registry_uri: 'silkit://127.0.0.1:8500',
        state: 'recording',
      });
      expect(monSnap.frames).toHaveLength(1);
      expect(monSnap.frames[0]).toMatchObject({
        seq: 1,
        atMs: null,
        deltaMs: null,
        network: 'CAN1',
        id: 0x123,
        fd: true,
        dataHex: 'DEADBEEF',
      });
      expect(monSnap.maxAtMs).toBeNull();
      expect(monSnap.latest).toHaveLength(1);
      expect(monSnap.latest[0].lastAtMs).toBeNull();
      const watchAfterMonitor = sock.sent.filter(
        (m) => (m as { type?: string }).type === 'watch_can',
      );
      expect(watchAfterMonitor.length).toBe(watchBeforeMonitor + 1);
      expect(watchAfterMonitor.at(-1)).toEqual({
        type: 'watch_can',
        run_id: 'can-monitor-1',
        after_seq: 0,
        period_ms: 50,
      });

      // Switch Monitor -> Run via session frame resets frames/latest/monitor and re-sends watch_can
      sock.send({
        type: 'session',
        stream_seq: 6,
        session: makeSessionPayload(
          'run-2',
          makeCanSummary({ state: 'recording', networks: ['RUN_BUS'] }),
        ),
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().runId).toBe('run-2');
      expect(client.can.state().monitor).toBeNull();
      expect(client.can.state().frames).toEqual([]);
      expect(client.can.state().latest).toEqual([]);
      expect(sock.sent.filter((m) => (m as { type?: string }).type === 'watch_can').at(-1)).toEqual(
        {
          type: 'watch_can',
          run_id: 'run-2',
          after_seq: 0,
          period_ms: 50,
        },
      );

      // Reconnect hello with can_monitor restores external monitor metadata and watches it
      sock.close(1006, 'drop');
      vi.advanceTimersByTime(2000);
      const sock2 = sockets.last();
      sock2.open();
      sock2.send({
        ...makeHelloPayload('inst-1', null),
        can_monitor: monitorSummary,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().runId).toBe('can-monitor-1');
      expect(client.can.state().monitor?.registry_uri).toBe('silkit://127.0.0.1:8500');
      expect(sock2.sent.filter((m) => (m as { type?: string }).type === 'watch_can')).toEqual([
        { type: 'watch_can', run_id: 'can-monitor-1', after_seq: 0, period_ms: 50 },
      ]);

      stop();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears switchedFromMonitor on hello switch to Run so later session updates do not resend watch_can', () => {
    vi.useFakeTimers();
    const sockets = new FakeWebSockets();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'tok',
      http: (_req, done) => {
        done({ ok: true, body: {} });
      },
      socket: sockets.factory,
    });
    const monitorSummary = {
      id: 'can-monitor-1',
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['CAN1'],
      participant_name: null,
      state: 'recording' as const,
      error: null,
      can: makeCanSummary({ state: 'recording', networks: ['CAN1'] }),
    };

    try {
      client.connect();
      const sock1 = sockets.last();
      sock1.open();
      const stop = client.can.watch({ periodMs: 50 });
      sock1.send({
        ...makeHelloPayload('inst-1', null),
        can_monitor: monitorSummary,
      });
      vi.advanceTimersByTime(100);
      expect(client.can.state().runId).toBe('can-monitor-1');

      // Reconnect hello while an active Run has replaced Monitor
      sock1.close(1006, 'drop');
      vi.advanceTimersByTime(2000);
      const sock2 = sockets.last();
      sock2.open();
      sock2.send(
        makeHelloPayload(
          'inst-1',
          makeSessionPayload(
            'run-2',
            makeCanSummary({ state: 'recording', networks: ['RUN_BUS'] }),
          ),
        ),
      );
      vi.advanceTimersByTime(100);

      expect(client.can.state().runId).toBe('run-2');
      expect(client.can.state().monitor).toBeNull();
      const watchCountAfterHello = sock2.sent.filter(
        (m: unknown) => (m as { type?: string }).type === 'watch_can',
      ).length;
      expect(watchCountAfterHello).toBe(1);

      // Subsequent session update for the same run-2 must NOT re-send watch_can
      sock2.send({
        type: 'session',
        stream_seq: 3,
        session: makeSessionPayload(
          'run-2',
          makeCanSummary({ state: 'recording', networks: ['RUN_BUS'], total_frames: 5 }),
        ),
      });
      vi.advanceTimersByTime(100);

      expect(
        sock2.sent.filter((m: unknown) => (m as { type?: string }).type === 'watch_can').length,
      ).toBe(watchCountAfterHello);

      stop();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('consumes authoritative kept_frames, oldest_seq, and ring_log_backed from WS without delta estimation', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    let connState: 'open' | 'closed' = 'open';
    const connListeners = new Set<(s: 'open' | 'closed') => void>();
    const connReadable = {
      get: () => connState,
      subscribe: (fn: (s: 'open' | 'closed') => void) => {
        connListeners.add(fn);
        return () => connListeners.delete(fn);
      },
    };
    const setConn = (next: 'open' | 'closed') => {
      connState = next;
      connListeners.forEach((fn) => fn(next));
    };

    const feed = new CanFeed(
      {
        send: () => true,
        onBatch: (listener) => {
          listeners.push(listener);
          return () => undefined;
        },
      },
      undefined,
      () => ({}),
      connReadable,
    );

    // 1. ring_log_backed=true: per-network eviction + seq gap keeps SLOW seq 1 while FAST evicts 500 frames
    emit([
      makeHelloPayload(
        'inst-1',
        makeSessionPayload('run-ring', makeCanSummary({ ring_log_backed: true })),
      ),
      {
        type: 'can_frames',
        run_id: 'run-ring',
        networks: ['SLOW', 'FAST'],
        frames: [
          [1, 1.0, 0, 0x100, 0, 1, '01'],
          [510, 510.0, 1, 0x200, 0, 1, 'AA'],
        ],
        dropped: { total: 508, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
        client_dropped: 0,
        kept_frames: 2,
        oldest_seq: 1,
        latest_seq: 510,
        has_more: false,
      },
    ]);

    const s1 = feed.state();
    expect(s1.ringLogBacked).toBe(true);
    expect(s1.serverTailEvicted).toBe(500);
    expect(s1.droppedTotal).toBe(8); // only the 8 canonical seq-gap drops; excludes 500 WS-tail buffer evictions
    expect(s1.summary?.kept_frames).toBe(2);
    expect(s1.summary?.oldest_seq).toBe(1);
    expect(s1.summary?.total_frames).toBe(510);

    // Pure WS-tail buffer eviction with 0 upstream drops -> droppedTotal === 0
    emit([
      {
        type: 'can_frames',
        run_id: 'run-ring',
        networks: ['SLOW', 'FAST'],
        frames: [[511, 511.0, 1, 0x200, 0, 1, 'BB']],
        dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
        client_dropped: 0,
        kept_frames: 11,
        oldest_seq: 501,
        latest_seq: 511,
        has_more: false,
      },
    ]);
    const s2 = feed.state();
    expect(s2.ringLogBacked).toBe(true);
    expect(s2.serverTailEvicted).toBe(500);
    expect(s2.droppedTotal).toBe(0);
    expect(s2.summary?.kept_frames).toBe(11);
    expect(s2.summary?.oldest_seq).toBe(501);
    expect(s2.summary?.total_frames).toBe(511);

    // Transient WS disconnect preserves ringLogBacked and droppedTotal === 0
    setConn('closed');
    const sClosed = feed.state();
    expect(sClosed.visibility).toBe('unattached');
    expect(sClosed.ringLogBacked).toBe(true);
    expect(sClosed.droppedTotal).toBe(0);
    setConn('open');

    // All-evicted batch (kept_frames=0, oldest_seq=null) updates summary cleanly
    emit([
      {
        type: 'can_frames',
        run_id: 'run-ring',
        networks: ['SLOW'],
        frames: [],
        dropped: { total: 512, queue: 2, stream: 1, untimed: 3, buffer: 509, by_network: {} },
        client_dropped: 4,
        kept_frames: 0,
        oldest_seq: null,
        latest_seq: 512,
        has_more: false,
      },
    ]);
    const s3 = feed.state();
    expect(s3.summary?.kept_frames).toBe(0);
    expect(s3.summary?.oldest_seq).toBeNull();
    expect(s3.serverTailEvicted).toBe(509);
    expect(s3.droppedTotal).toBe(10); // queue(2) + stream(1) + untimed(3) + clientDropped(4)

    // 2. Run switch to non-ring-log legacy/standalone session (ring_log_backed=false): buffer drops ARE lost history
    emit([
      makeHelloPayload(
        'inst-1',
        makeSessionPayload('run-legacy', makeCanSummary({ ring_log_backed: false })),
      ),
      {
        type: 'can_frames',
        run_id: 'run-legacy',
        networks: ['CAN0'],
        frames: [[4500, 4500.0, 0, 0x100, 0, 1, 'CC']],
        dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
        client_dropped: 0,
        kept_frames: 4000,
        oldest_seq: 501,
        latest_seq: 4500,
        has_more: false,
      },
    ]);
    const sLegacy = feed.state();
    expect(sLegacy.ringLogBacked).toBe(false);
    expect(sLegacy.serverTailEvicted).toBe(0);
    expect(sLegacy.droppedTotal).toBe(500);
    expect(sLegacy.summary?.kept_frames).toBe(4000);
    expect(sLegacy.summary?.oldest_seq).toBe(501);
    expect(sLegacy.summary?.total_frames).toBe(4500);
  });

  it('counts coexisting canonical sequence gaps and untimed drops accurately without undercounting (B3)', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const connReadable = {
      get: () => 'open' as const,
      subscribe: () => () => undefined,
    };

    const feed = new CanFeed(
      {
        send: () => true,
        onBatch: (listener) => {
          listeners.push(listener);
          return () => undefined;
        },
      },
      undefined,
      () => ({}),
      connReadable,
    );

    // Case A: ringLogBacked=true, queue=2, stream=1, gap=8, buffer=509 (total=520), untimed=3, clientDropped=4
    // Expected: (520 - 509) + 3 + 4 = 18 (NOT max(11, 6) + 4 = 15)
    emit([
      {
        type: 'hello',
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'i',
        stream_seq: 1,
        runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
        allowed: {
          start: { ok: true, reason: null, message: null, caution: null },
          stop: { ok: true, reason: null, message: null, caution: null },
          force: { ok: true, reason: null, message: null, caution: null },
          save: { ok: true, reason: null, message: null, caution: null },
        },
        replay: null,
        session: makeSessionPayload(
          'run-gap-ring',
          makeCanSummary({
            state: 'recording',
            networks: ['CAN0'],
            ring_log_backed: true,
            dropped: { total: 520, queue: 2, stream: 1, untimed: 3, buffer: 509, by_network: {} },
          }),
        ),
      },
    ]);
    emit([
      {
        type: 'can_frames',
        run_id: 'run-gap-ring',
        networks: ['CAN0'],
        frames: [[600, 60.0, 0, 0x100, 0, 1, 'AA']],
        dropped: { total: 520, queue: 2, stream: 1, untimed: 3, buffer: 509, by_network: {} },
        client_dropped: 4,
        kept_frames: 80,
        oldest_seq: 521,
        latest_seq: 600,
        has_more: false,
      },
    ]);
    expect(feed.state().ringLogBacked).toBe(true);
    expect(feed.state().serverTailEvicted).toBe(509);
    expect(feed.state().droppedTotal).toBe(18);

    // Case B: ringLogBacked=false, queue=0, stream=0, buffer=0, gap=3 (total=3), untimed=5, clientDropped=0
    // Expected: 3 + 5 = 8 (NOT max(3, 5) = 5)
    emit([
      {
        type: 'session',
        stream_seq: 2,
        session: makeSessionPayload(
          'run-gap-legacy',
          makeCanSummary({
            state: 'recording',
            networks: ['CAN0'],
            ring_log_backed: false,
            dropped: { total: 3, queue: 0, stream: 0, untimed: 5, buffer: 0, by_network: {} },
          }),
        ),
      },
    ]);
    expect(feed.state().ringLogBacked).toBe(false);
    expect(feed.state().serverTailEvicted).toBe(0);
    expect(feed.state().droppedTotal).toBe(8);
  });

  it('resets live ring without fake deltaMs on sequence gap and preserves contiguous batches (F-1)', () => {
    const listeners: ((batch: readonly unknown[], current: () => boolean) => void)[] = [];
    const emit = (batch: readonly unknown[]) => listeners.forEach((fn) => fn(batch, () => true));
    const feed = new CanFeed({
      send: () => true,
      onBatch: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    emit([
      makeHelloPayload(
        'inst-1',
        makeSessionPayload('run-gap', makeCanSummary({ ring_log_backed: true })),
      ),
      {
        type: 'can_frames',
        run_id: 'run-gap',
        networks: ['J1939_CAN'],
        frames: [
          [1, 100.0, 0, 0x18ff1000, 1, 2, '0102'],
          [2, 200.0, 0, 0x18ff1000, 1, 2, '0304'],
          [3, 300.0, 0, 0x18ff1000, 1, 2, '0506'],
        ],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        kept_frames: 3,
        oldest_seq: 1,
        latest_seq: 3,
        has_more: false,
      },
    ]);

    // Control: contiguous batch appends cleanly with real deltaMs
    emit([
      {
        type: 'can_frames',
        run_id: 'run-gap',
        networks: ['J1939_CAN'],
        frames: [[4, 400.0, 0, 0x18ff1000, 1, 2, '0708']],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        kept_frames: 4,
        oldest_seq: 1,
        latest_seq: 4,
        has_more: false,
      },
    ]);
    const beforeGap = feed.state();
    expect(beforeGap.frames.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
    expect(beforeGap.frames[3].deltaMs).toBe(100);
    expect(beforeGap.clientDropped).toBe(0);
    expect(beforeGap.droppedTotal).toBe(0);

    // Repro: reconnect/replay->live jump across evicted gap (seq 5..602 skipped, client_dropped=598)
    emit([
      {
        type: 'can_frames',
        run_id: 'run-gap',
        networks: ['J1939_CAN'],
        frames: [
          [603, 60100.0, 0, 0x18ff1000, 1, 2, '1111'],
          [604, 60200.0, 0, 0x18ff1000, 1, 2, '2222'],
        ],
        dropped: { total: 602, queue: 0, stream: 0, untimed: 0, buffer: 602, by_network: {} },
        client_dropped: 598,
        kept_frames: 4000,
        oldest_seq: 603,
        latest_seq: 4602,
        has_more: true,
      },
    ]);
    const afterGap = feed.state();
    // Must NOT stitch seq 4 -> seq 603 with fake +59700ms deltaMs, and firstBufferedSeq must be 603
    expect(afterGap.frames.map((f) => f.seq)).toEqual([603, 604]);
    expect(afterGap.frames[0].deltaMs).toBeNull();
    expect(afterGap.frames[1].deltaMs).toBe(100);
    expect(afterGap.clientDropped).toBe(598);
    expect(afterGap.droppedTotal).toBe(598);
    expect(afterGap.clientEvicted).toBe(4);
  });
});
