import { BATCH_MS, Connection, STEADY_MS, backoffMs, webSocketFactory } from './connection';
import { FakeWebSockets } from './testing/fake-web-socket';

describe('Connection', () => {
  let fake: FakeWebSockets;

  beforeEach(() => {
    vi.useFakeTimers();
    fake = new FakeWebSockets();
  });

  afterEach(() => vi.useRealTimers());

  function connection(greeting: () => readonly unknown[] = () => []): Connection {
    return new Connection({ url: 'ws://127.0.0.1:1/ws', socket: fake.factory, greeting });
  }

  /** Receives a batch. */
  function batches(c: Connection): unknown[][] {
    const got: unknown[][] = [];
    c.onBatch((batch) => got.push([...batch]));
    return got;
  }

  it('connects only when asked, and opens the URL it was given', () => {
    const c = connection();
    expect(fake.sockets).toHaveLength(0);
    expect(c.state.get()).toBe('closed');
    c.connect();
    expect(fake.sockets).toHaveLength(1);
    expect(fake.last().url).toBe('ws://127.0.0.1:1/ws');
    expect(c.state.get()).toBe('connecting');
    fake.last().open();
    expect(c.state.get()).toBe('open');
  });

  it('does not create a socket when connecting is synchronously cancelled', () => {
    const c = connection();
    c.state.subscribe((state) => {
      if (state === 'connecting') c.close();
    });
    c.connect();
    expect(fake.sockets).toHaveLength(0);
    expect(c.state.get()).toBe('closed');
  });

  it('emits 0 subsequent greeting or watch frames when socket.send synchronously closes the connection', () => {
    const sent: string[] = [];
    let afterGreetingCalls = 0;
    let openHandler: (() => void) | null = null;
    const c = new Connection({
      url: 'ws://127.0.0.1:1/ws',
      greeting: () => [
        { type: 'auth', token: 'secret' },
        { type: 'subscribe', channel: 'extra' },
      ],
      afterGreeting: () => {
        afterGreetingCalls += 1;
        return [{ type: 'watch', watch_id: 1, vars: [] }];
      },
      socket: (_url, handlers) => {
        openHandler = handlers.open;
        return {
          send(text: string) {
            sent.push(text);
            if (sent.length === 1) {
              c.close();
            }
          },
          close() {
            // closed synchronously
          },
        };
      },
    });
    c.connect();
    expect(openHandler).not.toBeNull();
    openHandler!();
    expect(sent).toEqual([JSON.stringify({ type: 'auth', token: 'secret' })]);
    expect(afterGreetingCalls).toBe(0);
    expect(c.state.get()).toBe('closed');
  });

  it('does not let a cancelled attempt replace the connection started by its subscriber', () => {
    const c = connection();
    let replaced = false;
    c.state.subscribe((state) => {
      if (state !== 'connecting' || replaced) return;
      replaced = true;
      c.close();
      c.connect();
    });
    c.connect();
    expect(fake.sockets).toHaveLength(1);
    fake.last().open();
    expect(c.state.get()).toBe('open');
  });

  it('closes a stale socket when its factory starts a replacement', () => {
    let replaced = false;
    const socket = (url: string, handlers: Parameters<typeof fake.factory>[1]) => {
      const result = fake.factory(url, handlers);
      if (!replaced) {
        replaced = true;
        c.close();
        c.connect();
      }
      return result;
    };
    const c = new Connection({ url: 'ws://127.0.0.1:1/ws', socket, greeting: () => [] });
    c.connect();
    expect(fake.sockets).toHaveLength(2);
    expect(fake.sockets[0].closedByClient).toBe(true);
    expect(fake.sockets[1].closedByClient).toBe(false);
    fake.sockets[1].open();
    expect(c.state.get()).toBe('open');
  });

  it('hands what arrives over in batches, at most every BATCH_MS', () => {
    const c = connection();
    const got = batches(c);
    c.connect();
    fake.last().open();
    for (const value of [1, 2, 3]) fake.last().send(value);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(BATCH_MS - 1);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(got).toEqual([[1, 2, 3]]);
    fake.last().send(4);
    vi.advanceTimersByTime(BATCH_MS);
    expect(got).toEqual([[1, 2, 3], [4]]);
  });

  it('says so when a message is not JSON, and starts over from hello', () => {
    const c = connection();
    const got = batches(c);
    const unreadable: string[] = [];
    c.onUnreadable((text) => unreadable.push(text));
    c.connect();
    fake.last().open();
    fake.last().send({ type: 'hello' });
    fake.last().sendText('{not json');
    expect(unreadable).toEqual(['{not json']);
    expect(fake.last().closedByClient).toBe(true);
    expect(c.state.get()).toBe('closed');
    // What was batched before the unreadable message is dropped too (received again from hello)
    vi.advanceTimersByTime(BATCH_MS);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(backoffMs(1) - BATCH_MS);
    expect(fake.sockets).toHaveLength(2);
    // With a peer that sends only unreadable messages, the delay keeps growing
    fake.last().open();
    fake.last().sendText('still not json');
    vi.advanceTimersByTime(backoffMs(2) - 1);
    expect(fake.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(3);
  });

  it('does not restart a replacement opened by an unreadable-message subscriber', () => {
    const c = connection();
    c.connect();
    const old = fake.last();
    old.open();
    c.onUnreadable(() => {
      c.close();
      c.connect();
      fake.last().open();
    });
    old.sendText('not JSON');
    const replacement = fake.last();
    expect(replacement).not.toBe(old);
    expect(replacement.closedByClient).toBe(false);
    expect(c.state.get()).toBe('open');
  });

  it('does not mark a replacement closed from the previous close notification', () => {
    const c = connection();
    c.connect();
    const old = fake.last();
    old.open();
    c.lastClose.subscribe((close) => {
      if (!close) return;
      c.close();
      c.connect();
      fake.last().open();
    });
    old.fail();
    expect(fake.last()).not.toBe(old);
    expect(fake.last().closedByClient).toBe(false);
    expect(c.state.get()).toBe('open');
  });

  it('reconnects with a growing delay and resets it after a message', () => {
    const c = connection();
    c.connect();

    fake.last().fail();
    expect(c.state.get()).toBe('closed');
    vi.advanceTimersByTime(backoffMs(1) - 1);
    expect(fake.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(2);
    expect(c.state.get()).toBe('connecting');

    fake.last().fail();
    vi.advanceTimersByTime(backoffMs(2) - 1);
    expect(fake.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(3);

    // Once a notification arrives, the next delay starts over
    fake.last().open();
    fake.last().send(7);
    fake.last().fail();
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(4);
  });

  it('counts the sockets closed before they opened, and remembers how the last one closed', () => {
    const c = connection();
    c.connect();
    fake.last().close(1006, '');
    expect(c.failures.get()).toBe(1);
    vi.advanceTimersByTime(backoffMs(1));
    fake.last().open();
    fake.last().close(1013, 'too-many-connections');
    expect(c.failures.get()).toBe(1);
    expect(c.lastClose.get()).toEqual({ code: 1013, reason: 'too-many-connections' });
    expect(c.tryAgainReason.get()).toBe('too-many-connections');
    // No notification has arrived yet, so the delay has grown
    vi.advanceTimersByTime(backoffMs(2));
    expect(fake.sockets).toHaveLength(3);
    fake.last().open();
    fake.last().send({ type: 'hello' });
    expect(c.lastClose.get()).toBeNull();
    expect(c.tryAgainReason.get()).toBeNull();
  });

  it('sends the greeting each time it connects, built when it connects', () => {
    let from = 0;
    const c = connection(() => [{ type: 'auth', from }]);
    c.connect();
    fake.last().open();
    expect(fake.last().greeting).toEqual([{ type: 'auth', from: 0 }]);

    from = 5;
    fake.last().close();
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(2);
    fake.last().open();
    expect(fake.last().greeting).toEqual([{ type: 'auth', from: 5 }]);
  });

  it('does not reconnect after close(), and drops what it was batching', () => {
    const c = connection();
    const got = batches(c);
    c.connect();
    fake.last().open();
    fake.last().send(1);
    c.close();
    expect(fake.last().closedByClient).toBe(true);
    expect(c.state.get()).toBe('closed');
    // Events of a closed connection are no longer counted
    fake.last().close(4401, 'unauthorized');
    vi.advanceTimersByTime(backoffMs(5) * 2);
    expect(fake.sockets).toHaveLength(1);
    expect(got).toEqual([]);
    expect(c.lastClose.get()).toBeNull();
  });

  it('starts over when a reader asks, waiting longer each time in a row', () => {
    const c = connection();
    c.onBatch(() => c.restart());
    c.connect();
    fake.last().open();
    fake.last().send(1);
    vi.advanceTimersByTime(BATCH_MS);
    expect(fake.last().closedByClient).toBe(true);
    expect(c.state.get()).toBe('closed');
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(2);

    fake.last().open();
    fake.last().send(2);
    vi.advanceTimersByTime(BATCH_MS + backoffMs(2) - 1);
    expect(fake.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(3);
  });

  it('connects again after close(), and hands the batches over again', () => {
    const c = connection();
    const got = batches(c);
    c.connect();
    fake.last().open();
    fake.last().send(1);
    c.close(); // Disconnect while batching
    c.connect();
    expect(fake.sockets).toHaveLength(2);
    fake.last().open();
    fake.last().send(2);
    vi.advanceTimersByTime(BATCH_MS);
    expect(got).toEqual([[2]]);
  });

  it('does nothing on a second connect() while connected or waiting to reconnect', () => {
    const c = connection();
    c.connect();
    c.connect();
    expect(fake.sockets).toHaveLength(1);
    fake.last().fail();
    c.connect();
    expect(fake.sockets).toHaveLength(1);
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(2);
  });

  it('goes on when a listener throws, and hands the error to onError', () => {
    const errors: unknown[] = [];
    const c = new Connection({
      url: 'ws://127.0.0.1:1/ws',
      socket: fake.factory,
      greeting: () => [],
      onError: (error) => errors.push(error),
    });
    const got: unknown[][] = [];
    c.onBatch(() => {
      throw new Error('a broken listener');
    });
    c.onBatch((batch) => got.push([...batch]));
    c.onUnreadable(() => {
      throw new Error('another broken listener');
    });
    c.connect();
    fake.last().open();
    fake.last().send(1);
    vi.advanceTimersByTime(BATCH_MS);
    expect(got).toEqual([[1]]);
    fake.last().sendText('not json');
    // Even if it throws, the restart still goes ahead
    expect(fake.last().closedByClient).toBe(true);
    expect(errors.map(String)).toEqual([
      'Error: a broken listener',
      'Error: another broken listener',
    ]);
  });

  it('does not stop reconnecting silently when the greeting or the socket factory throws', () => {
    const errors: unknown[] = [];
    let token = () => 'secret';
    let broken = true;
    const c = new Connection({
      url: 'ws://127.0.0.1:1/ws',
      socket: (url, handlers) => {
        if (broken) throw new Error('no socket today');
        return fake.factory(url, handlers);
      },
      greeting: () => [{ type: 'auth', token: token() }],
      onError: (error) => errors.push(error),
    });
    c.connect();
    expect(c.state.get()).toBe('closed');
    expect(c.lastClose.get()?.reason).toBe('cannot open the WebSocket: no socket today');
    broken = false;
    token = () => {
      throw new Error('no token today');
    };
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(0);
    token = () => 'secret';
    vi.advanceTimersByTime(backoffMs(2));
    expect(fake.sockets).toHaveLength(1);
    expect(errors.map(String)).toEqual(['Error: no socket today', 'Error: no token today']);
  });

  it('waits longer each time messages that are not JSON come, even between readable ones', () => {
    const c = connection();
    c.connect();
    for (const [attempt, socketsAfter] of [
      [1, 2],
      [2, 3],
      [3, 4],
    ]) {
      fake.last().open();
      fake.last().send({ type: 'hello' });
      vi.advanceTimersByTime(BATCH_MS);
      fake.last().sendText('garbage');
      vi.advanceTimersByTime(backoffMs(attempt) - 1);
      expect(fake.sockets).toHaveLength(socketsAfter - 1);
      vi.advanceTimersByTime(1);
      expect(fake.sockets).toHaveLength(socketsAfter);
    }
    // After staying connected for a while, it starts over
    fake.last().open();
    vi.advanceTimersByTime(STEADY_MS);
    fake.last().sendText('garbage');
    vi.advanceTimersByTime(backoffMs(1));
    expect(fake.sockets).toHaveLength(5);
  });

  // The earlier design (a shared RxJS stream) connected on the first subscription and disconnected when the last one
  // left. This design has no such behavior (connect() and close() decide), so there is no test for it.

  it('caps the delay', () => {
    expect([1, 2, 3, 4, 5].map((attempt) => backoffMs(attempt))).toEqual([
      500, 1000, 2000, 4000, 5000,
    ]);
  });

  describe('immediate control and sync flushing', () => {
    it('flushes synced, operation, error, and command frames on a microtask without waiting BATCH_MS', async () => {
      const c = connection();
      const got = batches(c);
      c.connect();
      fake.last().open();

      // hello + synced coalesce into one microtask batch without advancing timers
      fake.last().send({ type: 'hello' });
      fake.last().send({ type: 'synced', run_id: null, last_seq: null });
      expect(got).toEqual([]);
      await Promise.resolve();
      expect(got).toEqual([[{ type: 'hello' }, { type: 'synced', run_id: null, last_seq: null }]]);
      // The cancelled BATCH_MS timer does not fire an empty or duplicate batch
      vi.advanceTimersByTime(BATCH_MS * 2);
      expect(got).toHaveLength(1);

      // operation flushes immediately on microtask
      fake.last().send({ type: 'operation', run_id: '1', seq: 1, state: 'applied', done: true });
      await Promise.resolve();
      expect(got).toHaveLength(2);
      expect(got[1]).toEqual([
        { type: 'operation', run_id: '1', seq: 1, state: 'applied', done: true },
      ]);

      // error flushes immediately on microtask
      fake.last().send({ type: 'error', run_id: null, code: 'invalid-watch', message: 'bad' });
      await Promise.resolve();
      expect(got).toHaveLength(3);
      expect(got[2]).toEqual([
        { type: 'error', run_id: null, code: 'invalid-watch', message: 'bad' },
      ]);

      // command launcher event flushes immediately on microtask
      fake.last().send({
        type: 'event',
        run_id: '1',
        event: { event: 'command', seq: 2, command: 'pause', accepted: true, id: 7 },
      });
      await Promise.resolve();
      expect(got).toHaveLength(4);
      expect(got[3]).toEqual([
        {
          type: 'event',
          run_id: '1',
          event: { event: 'command', seq: 2, command: 'pause', accepted: true, id: 7 },
        },
      ]);

      // Non-immediate events (time, values, session) still batch for BATCH_MS
      fake.last().send({ type: 'event', run_id: '1', event: { event: 'time', sim_ms: 100 } });
      await Promise.resolve();
      expect(got).toHaveLength(4);
      vi.advanceTimersByTime(BATCH_MS);
      expect(got).toHaveLength(5);
    });

    it('guards queued microtask flushes with flushQueued and attemptRevision across close() and reconnects', async () => {
      const c = connection();
      const got = batches(c);
      c.connect();
      fake.last().open();

      // 1. Immediate frame followed synchronously by close(): microtask must not fire after close()
      fake.last().send({ type: 'synced', run_id: null, last_seq: null });
      c.close();
      await Promise.resolve();
      expect(got).toEqual([]);

      // 2. Immediate frame on attempt 1, synchronous close() + connect() + open() + non-immediate frame on attempt 2:
      // attempt 1's stale microtask must NOT prematurely flush attempt 2's non-immediate hello frame!
      c.connect();
      fake.last().open();
      fake.last().send({ type: 'error', run_id: null, code: 'invalid-watch', message: 'old' });
      c.close();
      c.connect();
      fake.last().open();
      fake.last().send({ type: 'hello', instance: 'new' });
      await Promise.resolve();
      expect(got).toEqual([]);
      vi.advanceTimersByTime(BATCH_MS);
      expect(got).toEqual([[{ type: 'hello', instance: 'new' }]]);

      // 3. Immediate frame on attempt 2, synchronous close() + connect() + open() + immediate frame on attempt 3:
      // attempt 3's microtask still flushes attempt 3's batch cleanly once
      fake.last().send({ type: 'synced', run_id: 'old', last_seq: 1 });
      c.close();
      c.connect();
      fake.last().open();
      fake.last().send({ type: 'hello', instance: '3' });
      fake.last().send({ type: 'synced', run_id: '3', last_seq: 5 });
      await Promise.resolve();
      expect(got).toHaveLength(2);
      expect(got[1]).toEqual([
        { type: 'hello', instance: '3' },
        { type: 'synced', run_id: '3', last_seq: 5 },
      ]);
    });
  });

  describe('custom batchMs and batchMs: 0 re-entrancy', () => {
    it('batches non-immediate notifications at custom batchMs while keeping immediate frames on microtasks', async () => {
      const c = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 16,
      });
      const got = batches(c);
      c.connect();
      fake.last().open();

      fake.last().send({ type: 'values', v: 1 });
      fake.last().send({ type: 'values', v: 2 });
      vi.advanceTimersByTime(15);
      expect(got).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(got).toEqual([
        [
          { type: 'values', v: 1 },
          { type: 'values', v: 2 },
        ],
      ]);

      // Even with batchMs: 1000, error frames flush immediately on a microtask (before 500 ms reconnect delay)
      const slow = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 1000,
      });
      const slowGot = batches(slow);
      slow.connect();
      fake.last().open();
      fake.last().send({ type: 'error', code: 'unauthorized', message: 'bad token' });
      await Promise.resolve();
      expect(slowGot).toEqual([[{ type: 'error', code: 'unauthorized', message: 'bad token' }]]);
      slow.close();
      c.close();
    });

    it('flushes batchMs: 0 on a microtask, coalescing same-turn messages without stack overflow or re-entrancy corruption', async () => {
      const c = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 0,
      });
      const got = batches(c);
      c.connect();
      fake.last().open();

      // Coalesces same-turn non-immediate messages into one microtask batch
      fake.last().send({ type: 'values', n: 1 });
      fake.last().send({ type: 'values', n: 2 });
      expect(got).toEqual([]);
      await Promise.resolve();
      expect(got).toEqual([
        [
          { type: 'values', n: 1 },
          { type: 'values', n: 2 },
        ],
      ]);

      // Chained synchronous message sends inside onBatch execute in subsequent microtasks (O(1) stack)
      let remaining = 300;
      const stopChain = c.onBatch(() => {
        if (remaining > 0) {
          remaining -= 1;
          fake.last().send({ type: 'values', seq: remaining });
        }
      });
      fake.last().send({ type: 'values', seq: 999 });
      for (let i = 0; i <= 305; i++) {
        await Promise.resolve();
      }
      expect(remaining).toBe(0);
      expect(got).toHaveLength(302);
      stopChain();

      // Re-entrant flush() inside listener 1 preserves listener 2 ordering for batch 1 before draining batch 2 iteratively
      const order: string[] = [];
      let reentrantCount = 0;
      const stopA = c.onBatch((batch) => {
        const tag = (batch[0] as { tag?: string }).tag;
        if (!tag) return;
        order.push(`A:${tag}`);
        if (reentrantCount < 500) {
          reentrantCount += 1;
          fake.last().send({ tag: `r${reentrantCount}` });
          c.flush();
        }
      });
      const stopB = c.onBatch((batch) => {
        const tag = (batch[0] as { tag?: string }).tag;
        if (tag) order.push(`B:${tag}`);
      });
      fake.last().send({ tag: 'r0' });
      await Promise.resolve();
      expect(order.slice(0, 6)).toEqual(['A:r0', 'B:r0', 'A:r1', 'B:r1', 'A:r2', 'B:r2']);
      expect(order.slice(-2)).toEqual(['A:r500', 'B:r500']);
      stopA();
      stopB();

      // Subscribe / unsubscribe and socket close during batchMs: 0 delivery
      const dynamic: string[] = [];
      let stopLate: () => void = () => undefined;
      const stopSelf = c.onBatch((batch) => {
        dynamic.push(`self:${(batch[0] as { id?: number }).id}`);
        stopSelf();
        stopLate = c.onBatch((next) => {
          dynamic.push(`late:${(next[0] as { id?: number }).id}`);
        });
      });
      fake.last().send({ id: 1 });
      await Promise.resolve();
      fake.last().send({ id: 2 });
      await Promise.resolve();
      expect(dynamic).toEqual(['self:1', 'late:2']);
      stopLate();

      // Pending message sent right before a re-entrant socket close does not leak into the next socket
      const leaked: unknown[][] = [];
      const stopClose = c.onBatch(() => {
        stopClose();
        fake.last().send({ leaked: true });
        fake.last().close(1006, 'drop');
      });
      c.onBatch((b) => leaked.push([...b]));
      fake.last().send({ trigger: true });
      await Promise.resolve();
      vi.advanceTimersByTime(backoffMs(1));
      fake.last().open();
      fake.last().send({ fresh: true });
      await Promise.resolve();
      expect(leaked).toEqual([[{ trigger: true }], [{ fresh: true }]]);
      c.close();
    });

    it('drains re-entrant immediate frames iteratively before queued microtasks in both default and batchMs: 0 modes without stranding reconnect frames', async () => {
      for (const mode of ['default', 'zero'] as const) {
        const c = new Connection({
          url: 'ws://127.0.0.1:1/ws',
          socket: fake.factory,
          greeting: () => [],
          ...(mode === 'zero' ? { batchMs: 0 } : {}),
        });
        const events: string[] = [];
        let reentered = false;

        // Listener 1 queues a Promise microtask (modeling a waiter resolving on batch 1).
        const off1 = c.onBatch((batch) => {
          const id = (batch[0] as { id?: number }).id;
          events.push(`L1:${id}`);
          if (id === 1) {
            void Promise.resolve().then(() => events.push('microtask-after-1'));
          }
        });
        // Listener 2 (registered AFTER Listener 1) injects an immediate frame synchronously during batch 1.
        const off2 = c.onBatch((batch) => {
          const id = (batch[0] as { id?: number }).id;
          events.push(`L2:${id}`);
          if (!reentered && id === 1) {
            reentered = true;
            fake.last().send({
              type: 'event',
              id: 2,
              event: { event: 'state', phase: 'running', paused: false },
            });
          }
        });

        c.connect();
        fake.last().open();
        fake.last().send({
          type: 'event',
          id: 1,
          event: { event: 'state', phase: 'waiting', paused: true },
        });
        await Promise.resolve();
        await Promise.resolve();

        // Batch 2 MUST drain inside the same flush() BEFORE the microtask scheduled by Listener 1!
        expect(events, mode).toEqual(['L1:1', 'L2:1', 'L1:2', 'L2:2', 'microtask-after-1']);

        // Advancing timers after iterative drain must not emit any spurious empty or duplicate batch.
        vi.advanceTimersByTime(BATCH_MS * 2);
        expect(events, mode).toEqual(['L1:1', 'L2:1', 'L1:2', 'L2:2', 'microtask-after-1']);
        off1();
        off2();

        // Re-entrant close() + connect() + open() + immediate send on a new attemptRevision must not be stranded.
        const nextBatches: unknown[][] = [];
        let switched = false;
        const offSwitch = c.onBatch((batch) => {
          nextBatches.push([...batch]);
          if (!switched) {
            switched = true;
            c.close();
            c.connect();
            fake.last().open();
            fake.last().send({ type: 'synced', run_id: 'new', last_seq: 1 });
          }
        });
        fake.last().send({ type: 'synced', run_id: 'old', last_seq: 0 });
        await Promise.resolve();
        await Promise.resolve();
        expect(nextBatches, mode).toEqual([
          [{ type: 'synced', run_id: 'old', last_seq: 0 }],
          [{ type: 'synced', run_id: 'new', last_seq: 1 }],
        ]);
        offSwitch();
        c.close();
      }
    });
  });

  describe('implicit autoBatchMs tracking', () => {
    it('shrinks implicit batching, reschedules an in-flight timer, steps up, caps at BATCH_MS, and restores on null', async () => {
      const c = connection();
      const got = batches(c);
      c.connect();
      fake.last().open();

      // Default BATCH_MS = 100
      fake.last().send({ n: 1 });
      vi.advanceTimersByTime(BATCH_MS - 1);
      expect(got).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(got).toEqual([[{ n: 1 }]]);

      // Mid-timer reschedule with remaining > 0: armed at t=100 for deadline t=200; at t=110 shrink to 20 -> deadline t=120
      fake.last().send({ n: 2 });
      vi.advanceTimersByTime(10);
      c.setAutoBatchMs(20);
      vi.advanceTimersByTime(9);
      expect(got).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(got).toHaveLength(2);
      expect(got[1]).toEqual([{ n: 2 }]);

      // Subsequent batch uses 20 ms
      fake.last().send({ n: 3 });
      vi.advanceTimersByTime(19);
      expect(got).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(got).toHaveLength(3);
      expect(got[2]).toEqual([{ n: 3 }]);

      // Step up from 20 ms to 50 ms does not lengthen an already-armed 20 ms timer, then applies to next batch
      fake.last().send({ n: 4 });
      vi.advanceTimersByTime(5);
      c.setAutoBatchMs(50);
      vi.advanceTimersByTime(15);
      expect(got).toHaveLength(4);
      expect(got[3]).toEqual([{ n: 4 }]);

      fake.last().send({ n: 5 });
      vi.advanceTimersByTime(49);
      expect(got).toHaveLength(4);
      vi.advanceTimersByTime(1);
      expect(got).toHaveLength(5);
      expect(got[4]).toEqual([{ n: 5 }]);

      // Mid-timer reschedule where desiredDeadline <= now flushes immediately on microtask
      c.setAutoBatchMs(null); // restores 100 ms
      fake.last().send({ n: 6 });
      vi.advanceTimersByTime(30);
      expect(got).toHaveLength(5);
      c.setAutoBatchMs(20); // desiredDeadline = start + 20 < now (start + 30)
      expect(got).toHaveLength(5);
      await Promise.resolve();
      expect(got).toHaveLength(6);
      expect(got[5]).toEqual([{ n: 6 }]);

      // Capped at BATCH_MS (100 ms) even when asked for 500 ms
      c.setAutoBatchMs(500);
      fake.last().send({ n: 7 });
      vi.advanceTimersByTime(BATCH_MS - 1);
      expect(got).toHaveLength(6);
      vi.advanceTimersByTime(1);
      expect(got).toHaveLength(7);
      expect(got[6]).toEqual([{ n: 7 }]);

      // Restores to BATCH_MS on null
      c.setAutoBatchMs(20);
      c.setAutoBatchMs(null);
      fake.last().send({ n: 8 });
      vi.advanceTimersByTime(20);
      expect(got).toHaveLength(7);
      vi.advanceTimersByTime(BATCH_MS - 20);
      expect(got).toHaveLength(8);
      expect(got[7]).toEqual([{ n: 8 }]);
      c.close();
    });

    it('never overrides an explicit batchMs option (0, 100, or 250)', async () => {
      // Explicit batchMs: 0 stays microtask-immediate
      const zero = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 0,
      });
      const zeroGot = batches(zero);
      zero.connect();
      fake.last().open();
      zero.setAutoBatchMs(50);
      zero.setAutoBatchMs(null);
      fake.last().send({ k: 'zero' });
      await Promise.resolve();
      expect(zeroGot).toEqual([[{ k: 'zero' }]]);
      zero.close();

      // Explicit batchMs: 100 is not shrunk to 20
      const hundred = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 100,
      });
      const hundredGot = batches(hundred);
      hundred.connect();
      fake.last().open();
      hundred.setAutoBatchMs(20);
      fake.last().send({ k: 'hundred' });
      vi.advanceTimersByTime(99);
      expect(hundredGot).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(hundredGot).toEqual([[{ k: 'hundred' }]]);
      hundred.close();

      // Explicit batchMs: 250 is not shrunk to 20
      const slow = new Connection({
        url: 'ws://127.0.0.1:1/ws',
        socket: fake.factory,
        greeting: () => [],
        batchMs: 250,
      });
      const slowGot = batches(slow);
      slow.connect();
      fake.last().open();
      slow.setAutoBatchMs(20);
      fake.last().send({ k: 'slow' });
      vi.advanceTimersByTime(249);
      expect(slowGot).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(slowGot).toEqual([[{ k: 'slow' }]]);
      slow.close();
    });
  });

  describe('webSocketFactory', () => {
    /** Fake globalThis.WebSocket. Remembers the arguments it was created with. */
    class Recorder {
      static made: unknown[][] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      constructor(...args: unknown[]) {
        Recorder.made.push(args);
      }
      send(): void {
        // Sends nothing
      }
      close(): void {
        // Nothing to close
      }
    }

    beforeEach(() => {
      Recorder.made = [];
      vi.stubGlobal('WebSocket', Recorder);
    });
    afterEach(() => vi.unstubAllGlobals());

    const handlers = (closes: [number, string][] = []) => ({
      open: () => undefined,
      message: () => undefined,
      close: (code: number, reason: string) => closes.push([code, reason]),
    });

    it('puts the Origin into the handshake only when it is given (Node)', () => {
      webSocketFactory({ origin: 'http://127.0.0.1:8765' })('ws://127.0.0.1:8765/ws', handlers());
      webSocketFactory()('ws://127.0.0.1:8765/ws', handlers());
      expect(Recorder.made).toEqual([
        ['ws://127.0.0.1:8765/ws', { headers: { Origin: 'http://127.0.0.1:8765' } }],
        ['ws://127.0.0.1:8765/ws'],
      ]);
    });

    it('says why when it cannot open the WebSocket', () => {
      vi.stubGlobal(
        'WebSocket',
        class {
          constructor() {
            throw new SyntaxError('the subprotocol is not valid');
          }
        },
      );
      const closes: [number, string][] = [];
      webSocketFactory({ origin: 'http://127.0.0.1:1' })('ws://127.0.0.1:1/ws', handlers(closes));
      vi.advanceTimersByTime(0);
      expect(closes).toEqual([[1006, 'cannot open the WebSocket: the subprotocol is not valid']]);
    });
  });
});
