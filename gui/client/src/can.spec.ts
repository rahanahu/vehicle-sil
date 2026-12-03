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
import { createFront } from './front';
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
      const front = createFront({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        socket: sockets.factory,
      });
      front.low.connect();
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

  it('ingests 120,000 frames into a bounded 4,000-row sliding window with monotonic seq and lazy J1939/hex formatting', () => {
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

    const total = 120_000;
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

  it('keeps summary.kept_frames and summary.oldest_seq consistent across can_frames batches without conflating client clear()', () => {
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
      () => ({ max_frames: 4_000 }),
    );
    emit([makeHelloPayload('inst-1', makeSessionPayload('run-sum', makeCanSummary()))]);
    expect(feed.state().summary?.kept_frames).toBe(0);
    expect(feed.state().summary?.oldest_seq).toBeNull();

    // 1. No drops: kept_frames === latest_seq, oldest_seq === 1
    emit([
      {
        type: 'can_frames',
        run_id: 'run-sum',
        networks: ['J1939_CAN'],
        frames: [
          [1, 1.0, 0, 0x100, 0, 1, '01'],
          [2, 2.0, 0, 0x100, 0, 1, '02'],
          [3, 3.0, 0, 0x100, 0, 1, '03'],
        ],
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        client_dropped: 0,
        latest_seq: 3,
        has_more: false,
      },
    ]);
    expect(feed.state().summary?.kept_frames).toBe(3);
    expect(feed.state().summary?.oldest_seq).toBe(1);

    // 2. Server buffer eviction past 4,000 frames updates kept_frames and oldest_seq
    emit([
      {
        type: 'can_frames',
        run_id: 'run-sum',
        networks: ['J1939_CAN'],
        frames: [[4_500, 4_500.0, 0, 0x100, 0, 1, 'aa']],
        dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
        client_dropped: 0,
        latest_seq: 4_500,
        has_more: false,
      },
    ]);
    expect(feed.state().summary?.kept_frames).toBe(4_000);
    expect(feed.state().summary?.oldest_seq).toBe(501);

    // 3. client.can.clear() empties the client ring but preserves server summary.kept_frames / oldest_seq
    feed.clear();
    expect(feed.state().frames).toHaveLength(0);
    expect(feed.state().summary?.kept_frames).toBe(4_000);
    expect(feed.state().summary?.oldest_seq).toBe(501);

    // 4. Subsequent batch after clear() still tracks server buffer eviction independently of client ring length
    emit([
      {
        type: 'can_frames',
        run_id: 'run-sum',
        networks: ['J1939_CAN'],
        frames: [[4_600, 4_600.0, 0, 0x100, 0, 1, 'bb']],
        dropped: { total: 600, queue: 0, stream: 0, untimed: 0, buffer: 600, by_network: {} },
        client_dropped: 0,
        latest_seq: 4_600,
        has_more: false,
      },
    ]);
    expect(feed.state().frames).toHaveLength(1);
    expect(feed.state().summary?.kept_frames).toBe(4_000);
    expect(feed.state().summary?.oldest_seq).toBe(601);

    // 5. Authoritative can_status overrides derived values cleanly
    emit([
      {
        type: 'can_status',
        stream_seq: 10,
        run_id: 'run-sum',
        can: makeCanSummary({
          state: 'ended',
          total_frames: 4_600,
          kept_frames: 3_500,
          oldest_seq: 1_101,
          latest_seq: 4_600,
        }),
      },
    ]);
    expect(feed.state().summary?.kept_frames).toBe(3_500);
    expect(feed.state().summary?.oldest_seq).toBe(1_101);
  });

  it('handles queue/stream drops, has_more bursts, late-join catchup, canonical seq gaps, and default maxCap without corrupting summary (C-4 B-1)', () => {
    const makeFeed = (limits?: () => { max_frames?: number }) => {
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
        limits ?? (() => ({})),
      );
      return { feed, emit };
    };

    // 1A: queue drop + large buffer burst with has_more=true must NOT collapse to 0 / null
    {
      const { feed, emit } = makeFeed(() => ({ max_frames: 4_000 }));
      emit([
        makeHelloPayload(
          'inst-1',
          makeSessionPayload(
            'run-burst',
            makeCanSummary({
              total_frames: 4_005,
              kept_frames: 4_000,
              oldest_seq: 6,
              latest_seq: 4_005,
              dropped: { total: 5, queue: 5, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            }),
          ),
        ),
      ]);
      const burstFrames = Array.from(
        { length: 512 },
        (_, i) => [10_006 + i, i * 1.0, 0, 0x100, 0, 1, 'aa'] as const,
      );
      emit([
        {
          type: 'can_frames',
          run_id: 'run-burst',
          networks: ['J1939_CAN'],
          frames: burstFrames,
          dropped: {
            total: 10_005,
            queue: 5,
            stream: 0,
            untimed: 0,
            buffer: 10_000,
            by_network: {},
          },
          client_dropped: 0,
          latest_seq: 14_005,
          has_more: true,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(4_000);
      expect(feed.state().summary?.oldest_seq).toBe(10_006);
    }

    // 1B: late-join catchup when hello already reported kept_frames must NOT double-count
    {
      const { feed, emit } = makeFeed(() => ({ max_frames: 4_000 }));
      emit([
        makeHelloPayload(
          'inst-1',
          makeSessionPayload(
            'run-catchup',
            makeCanSummary({
              total_frames: 1_500,
              kept_frames: 1_000,
              oldest_seq: 1,
              latest_seq: 1_500,
              dropped: { total: 500, queue: 500, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            }),
          ),
        ),
      ]);
      const catchupFrames = Array.from(
        { length: 512 },
        (_, i) => [1 + i, i * 1.0, 0, 0x100, 0, 1, 'bb'] as const,
      );
      emit([
        {
          type: 'can_frames',
          run_id: 'run-catchup',
          networks: ['J1939_CAN'],
          frames: catchupFrames,
          dropped: { total: 500, queue: 500, stream: 0, untimed: 0, buffer: 0, by_network: {} },
          client_dropped: 0,
          latest_seq: 1_500,
          has_more: true,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(1_000);
      expect(feed.state().summary?.oldest_seq).toBe(1);
    }

    // 1C: steady stream after a queue drop advances oldest_seq cleanly on buffer eviction
    {
      const { feed, emit } = makeFeed(() => ({ max_frames: 4_000 }));
      emit([
        makeHelloPayload(
          'inst-1',
          makeSessionPayload(
            'run-steady',
            makeCanSummary({
              total_frames: 4_001,
              kept_frames: 4_000,
              oldest_seq: 2,
              latest_seq: 4_001,
              dropped: { total: 1, queue: 1, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            }),
          ),
        ),
      ]);
      emit([
        {
          type: 'can_frames',
          run_id: 'run-steady',
          networks: ['J1939_CAN'],
          frames: [[4_501, 4_501, 0, 0x100, 0, 1, 'cc']],
          dropped: { total: 501, queue: 1, stream: 0, untimed: 0, buffer: 500, by_network: {} },
          client_dropped: 0,
          latest_seq: 4_501,
          has_more: false,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(4_000);
      expect(feed.state().summary?.oldest_seq).toBe(502);

      emit([
        {
          type: 'can_frames',
          run_id: 'run-steady',
          networks: ['J1939_CAN'],
          frames: [[5_001, 5_001, 0, 0x100, 0, 1, 'dd']],
          dropped: { total: 1_001, queue: 1, stream: 0, untimed: 0, buffer: 1_000, by_network: {} },
          client_dropped: 0,
          latest_seq: 5_001,
          has_more: false,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(4_000);
      expect(feed.state().summary?.oldest_seq).toBe(1_002);
    }

    // 1D & 1F: canonical seqs gaps & default limits (omitted max_frames -> MAX_WINDOW_ROWS cap)
    {
      const { feed, emit } = makeFeed();
      emit([makeHelloPayload('inst-1', makeSessionPayload('run-gap', makeCanSummary()))]);
      emit([
        {
          type: 'can_frames',
          run_id: 'run-gap',
          networks: ['J1939_CAN'],
          frames: [
            [100, 100.0, 0, 0x100, 0, 1, '01'],
            [101, 101.0, 0, 0x100, 0, 1, '02'],
          ],
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
          client_dropped: 0,
          latest_seq: 101,
          has_more: false,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(2);
      expect(feed.state().summary?.oldest_seq).toBe(100);

      emit([
        {
          type: 'can_frames',
          run_id: 'run-gap',
          networks: ['J1939_CAN'],
          frames: [[5_000, 5_000.0, 0, 0x100, 0, 1, '03']],
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
          client_dropped: 0,
          latest_seq: 5_000,
          has_more: false,
        },
      ]);
      expect(feed.state().summary?.kept_frames).toBe(3);
      expect(feed.state().summary?.oldest_seq).toBe(100);
    }
  });
});
