import { Connection } from './connection';
import {
  AuthMessage,
  LauncherEvent,
  PROTOCOL_VERSION,
  SAMPLE_PROVENANCE_FEATURE,
  ProtocolError,
  RetainedTimelineSummary,
  RuntimeStatus,
  ServerAllowed,
  ServerMessage,
  readServerMessage,
} from './protocol';
import {
  SessionView,
  addDropped,
  addProblem,
  applyEvents,
  applySummary,
  sessionFromSummary,
} from './session-state';
import { ErrorSink, Readable, Writable, callEach, rethrowLater } from './values';

/** How many kinds of notices not tied to a session are kept. */
export const MAX_NOTICES = 20;

/**
 * Notice for an event not applied because its seq was not after the previous event's (English, shown as is like the
 * other notices).
 */
export const STALE_EVENTS_NOTICE =
  'events came with a seq that is not after the last one, and were not shown ' +
  '(the launcher wrote them out of order, or the server sent them again)';

/**
 * Notice not tied to a session (an unreadable notification and so on; the English text is shown as is). Identical texts
 * are counted together.
 */
export interface Notice {
  id: number;
  message: string;
  /** How many times the same text arrived. */
  count: number;
}

/** Identity of one run across all starts of the server. */
import type { RunTarget } from './run-target';
export type { RunTarget };

/** A prior session snapshot flushed with all events received before it was superseded in the same WS batch. */
export interface SupersededSession {
  readonly instance: string;
  readonly session: SessionView;
}

/** Atomic session transition committed at the end of a single `SessionFeed.apply()` batch. */
export interface CommittedRunTransition {
  readonly superseded: readonly SupersededSession[];
  readonly instance: string | null;
  readonly session: SessionView | null;
  readonly switched: boolean;
}

export function sameRunTarget(left: RunTarget | null, right: RunTarget | null): boolean {
  return (
    left !== null &&
    right !== null &&
    left.run_id === right.run_id &&
    left.instance === right.instance
  );
}

export function sameOptionalRunTarget(left: RunTarget | null, right: RunTarget | null): boolean {
  if (left === null || right === null) return left === right;
  return sameRunTarget(left, right);
}

/** Read side of the session copy (GuiClient.session). */
export interface ClientSession {
  /** The current (or last) session. null while the server has none yet. */
  readonly session: Readable<SessionView | null>;
  /** Identity of the session suitable for a targeted action. */
  currentTarget(): RunTarget | null;
  /** Changes on run or server replacement, including switches hidden within a single batch. */
  runSwitchSeq(): number;
  /** The last authenticated server instance, even when there is no session. */
  currentInstance(): string | null;
  /**
   * The session copy matches the server: connected, and hello and the resent events have all arrived. Until then,
   * Start and Stop are disabled so that nobody acts on a stale display. Other features (values and so on) have their
   * own ready.
   */
  readonly ready: Readable<boolean>;
  /**
   * What the server accepts now (start, stop, force and why not). null until it says (hello), and from a server that
   * does not say. What the launcher accepts is `launcherState` of the session.
   */
  readonly allowed: Readable<ServerAllowed | null>;
  /** Persistent launcher status reported on hello and runtime notifications. */
  readonly runtime: Readable<RuntimeStatus | null>;
  /** Retained timelines currently held by the GUI server (oldest first; empty until received). */
  readonly timelines: Readable<readonly RetainedTimelineSummary[]>;
  /** When an event was last applied (Date.now()). The starting point for advancing elapsed time with the clock. */
  readonly lastEventAt: Readable<number>;
  /**
   * Notices not tied to a session. Notices about the session (a gap in seq and so on) are in the problems of session.
   */
  readonly notices: Readable<readonly Notice[]>;
  /**
   * The server refused the token (WebSocket unauthorized). The connection no longer reconnects. Once set, it stays
   * set (to use another token, create a new client).
   */
  readonly rejected: Readable<boolean>;
  /**
   * The text (English) saying why the server API's version differs from the version this library reads
   * (PROTOCOL_VERSION). The connection no longer reconnects (waiting will not fix it). Once set, it stays set. null if
   * the versions match.
   */
  readonly incompatible: Readable<string | null>;
  /**
   * Receives the readable notifications, one batch at a time, after they are applied to the state. Call the returned
   * function to unsubscribe.
   */
  onMessages(listener: (batch: readonly ServerMessage[]) => void): () => void;
  /**
   * Adds something the user noticed (an unreadable answer and so on) to the notices. Identical texts are counted
   * together.
   */
  report(message: string, count?: number): void;
  /** Removes a notice. */
  dismissNotice(id: number): void;
}

/**
 * Copy of a session (one run of the launcher). Reads the notifications of the connection (Connection) and builds the
 * state from the server's single WebSocket stream (summary and events).
 *
 * - Rebuilds the state from the summary in hello (the summary is authoritative), then applies the events that follow
 *   (the resent log and new events).
 * - On every connect, puts into the authentication message where in the stream it holds the server should resend
 *   from (`{instance, run_id, after_stream_seq}` via `resumeFields`).
 * - On a hello or session whose summary core is unreadable, marks itself not in sync and asks the connection to
 *   restart (receive again from hello).
 * - Passes unknown notifications and unknown events through without applying them (onMessages gets only the readable
 *   ones, the connection's onBatch gets all of them).
 * - Requests to the connection (disconnect after a refusal, restart) are made before subscribers are notified (so
 *   they happen even if a subscriber throws).
 */
function sameTimelineParams(
  left: Record<string, string | number | boolean> | null,
  right: Record<string, string | number | boolean> | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (k) => Object.prototype.hasOwnProperty.call(right, k) && Object.is(left[k], right[k]),
  );
}

function sameTimelines(
  left: readonly RetainedTimelineSummary[],
  right: readonly RetainedTimelineSummary[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (
      a.run_id !== b.run_id ||
      a.timeline_url !== b.timeline_url ||
      a.file !== b.file ||
      a.variant !== b.variant ||
      a.scenario !== b.scenario ||
      a.scenario_name !== b.scenario_name ||
      a.case !== b.case ||
      a.status !== b.status ||
      a.started_at !== b.started_at ||
      a.ended_at !== b.ended_at ||
      a.ended_sim_ms !== b.ended_sim_ms ||
      a.has_can_log !== b.has_can_log ||
      !sameTimelineParams(a.params, b.params)
    ) {
      return false;
    }
  }
  return true;
}

const sessionSyncedTargets = new WeakMap<
  ClientSession,
  {
    readonly read: () => RunTarget | null;
    readonly hasSynced?: () => boolean;
    readonly readInstance?: () => string | null;
    readonly readHelloSeq?: () => number;
  }
>();

/** Registers the internal synced-target reader for a `GuiClient.session` facade. */
export function registerSessionSyncedTarget(
  facade: ClientSession,
  read: () => RunTarget | null,
  hasSynced?: () => boolean,
  readInstance?: () => string | null,
  readHelloSeq?: () => number,
): void {
  sessionSyncedTargets.set(facade, { read, hasSynced, readInstance, readHelloSeq });
}

/** Internal helper: monotonic counter incremented before subscriber flush on every `hello` or resync batch. */
export function sessionHelloResyncSeq(facade: ClientSession): number {
  return sessionSyncedTargets.get(facade)?.readHelloSeq?.() ?? 0;
}

/**
 * Returns the target observed at the first `synced` message of the batch currently notifying
 * `ready`, or `session.currentTarget()` outside that notification window.
 */
export function readSessionSyncedTarget(session: ClientSession): RunTarget | null {
  const entry = sessionSyncedTargets.get(session);
  return entry ? entry.read() : session.currentTarget();
}

/** Returns both whether `synced` has completed on the current link and the observed synced target/instance. */
export function readSessionSyncedPin(session: ClientSession): {
  readonly synced: boolean;
  readonly target: RunTarget | null;
  readonly instance: string | null;
} {
  const entry = sessionSyncedTargets.get(session);
  return {
    synced: entry?.hasSynced ? entry.hasSynced() : session.ready.get(),
    target: entry ? entry.read() : session.currentTarget(),
    instance: entry?.readInstance ? entry.readInstance() : session.currentInstance(),
  };
}

export class SessionFeed implements ClientSession {
  private readonly rawListeners = new Set<
    (batch: readonly unknown[], current: () => boolean) => void
  >();
  private instanceId: string | null = null;
  private lastStreamSeq = -1;
  private resyncing = false;
  private syncedFlag = false;
  private stopTarget: RunTarget | null = null;
  private syncingTarget: RunTarget | null | undefined = undefined;
  private syncingInstance: string | null | undefined = undefined;
  private runSwitchCounter = 0;
  private helloResyncCounter = 0;
  private readonly current: Writable<SessionView | null>;
  private readonly readyValue: Writable<boolean>;
  private readonly allowedValue: Writable<ServerAllowed | null>;
  private readonly runtimeValue: Writable<RuntimeStatus | null>;
  private readonly timelinesValue: Writable<readonly RetainedTimelineSummary[]>;
  private readonly receivedAt: Writable<number>;
  private readonly noticeList: Writable<readonly Notice[]>;
  private readonly rejectedValue: Writable<boolean>;
  private readonly incompatibleValue: Writable<string | null>;
  private readonly messageListeners = new Set<(batch: readonly ServerMessage[]) => void>();
  private readonly transitionStagers = new Set<
    (transition: CommittedRunTransition) => (() => void) | void
  >();
  private noticeId = 0;
  private stoppedFlag = false;
  private missingProvenanceFeature = false;

  readonly session: Readable<SessionView | null>;
  readonly ready: Readable<boolean>;
  readonly allowed: Readable<ServerAllowed | null>;
  readonly runtime: Readable<RuntimeStatus | null>;
  readonly timelines: Readable<readonly RetainedTimelineSummary[]>;
  readonly lastEventAt: Readable<number>;
  readonly notices: Readable<readonly Notice[]>;
  readonly rejected: Readable<boolean>;
  readonly incompatible: Readable<string | null>;

  constructor(
    private readonly connection: Connection,
    private readonly onError: ErrorSink = rethrowLater,
    private readonly onInstance?: (instance: string) => void,
    private readonly hooks?: {
      beforeRunSwitch?: (
        beforeBatch: readonly unknown[],
        skippedBatch: readonly unknown[],
        current: () => boolean,
      ) => void;
      stageRunSwitch?: (
        instance: string | null,
        sessionId: string | null,
        instanceChanged: boolean,
      ) => () => void;
      stageBatch?: (rawToDeliver: readonly unknown[], sessionId: string | null) => () => void;
      runInBatch?: <T>(fn: () => T) => T;
      runWithImmediateStatus?: <T>(fn: () => T) => T;
    },
  ) {
    this.current = new Writable<SessionView | null>(null, Object.is, onError);
    this.readyValue = new Writable<boolean>(false, Object.is, onError);
    this.allowedValue = new Writable<ServerAllowed | null>(null, Object.is, onError);
    this.allowed = this.allowedValue.readonly();
    this.runtimeValue = new Writable<RuntimeStatus | null>(null, Object.is, onError);
    this.runtime = this.runtimeValue.readonly();
    this.timelinesValue = new Writable<readonly RetainedTimelineSummary[]>(
      [],
      sameTimelines,
      onError,
    );
    this.timelines = this.timelinesValue.readonly();
    this.receivedAt = new Writable<number>(0, Object.is, onError);
    this.noticeList = new Writable<readonly Notice[]>([], Object.is, onError);
    this.rejectedValue = new Writable<boolean>(false, Object.is, onError);
    this.incompatibleValue = new Writable<string | null>(null, Object.is, onError);
    this.session = this.current.readonly();
    this.lastEventAt = this.receivedAt.readonly();
    this.notices = this.noticeList.readonly();
    this.rejected = this.rejectedValue.readonly();
    this.incompatible = this.incompatibleValue.readonly();
    this.ready = this.readyValue.readonly();
    connection.state.subscribe((state) => {
      if (state !== 'open') this.missingProvenanceFeature = false;
      this.readyValue.set(state === 'open' && this.syncedFlag);
    });
    connection.onBatch((batch) => this.receive(batch));
    connection.onUnreadable((text) =>
      this.notify(`unreadable message: not JSON (connecting again): ${text.slice(0, 80)}`),
    );
  }

  /** Refused, or the versions differ: never connect again (set before the readable values and before disconnecting). */
  get stopped(): boolean {
    return this.stoppedFlag;
  }

  /** Permanently marks the session incompatible (e.g. when `/api/app` lacks a required feature). */
  markIncompatible(message: string): void {
    if (this.stoppedFlag || this.incompatibleValue.get() !== null) return;
    const run = () => {
      if (this.stoppedFlag || this.incompatibleValue.get() !== null) return;
      this.stoppedFlag = true;
      const notifyIncompatible = this.incompatibleValue.setDeferred(message);
      const notifyReady = this.setSyncedDeferred(false);
      this.connection.close();
      notifyReady();
      notifyIncompatible();
    };
    if (this.hooks?.runInBatch) this.hooks.runInBatch(run);
    else run();
  }

  private setSyncedDeferred(value: boolean): () => void {
    this.syncedFlag = value;
    return this.readyValue.setDeferred(this.connection.state.get() === 'open' && value);
  }

  /**
   * Fields to add to the authentication message: where in the stream it holds the server should resend from. Called
   * on every connect (after the call, the copy is not in sync until hello and the resent events have arrived). Used
   * only inside the library.
   */
  resumeFields(): Pick<AuthMessage, 'instance' | 'run_id' | 'after_stream_seq'> {
    this.missingProvenanceFeature = false;
    this.setSyncedDeferred(false)();
    const session = this.current.get();
    if (this.instanceId === null || session === null || this.lastStreamSeq < 0) return {};
    return {
      instance: this.instanceId,
      run_id: session.id,
      after_stream_seq: this.lastStreamSeq,
    };
  }

  onMessages(listener: (batch: readonly ServerMessage[]) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onRawMessages(listener: (batch: readonly unknown[], current: () => boolean) => void): () => void {
    this.rawListeners.add(listener);
    return () => this.rawListeners.delete(listener);
  }

  /**
   * Registers an internal stager invoked atomically during `apply()` before subscriber notifications,
   * receiving every superseded session (flushed with its events) and the final session of the batch.
   * Any returned callback is invoked during the notification phase.
   */
  onRunTransition(stager: (transition: CommittedRunTransition) => (() => void) | void): () => void {
    this.transitionStagers.add(stager);
    return () => {
      this.transitionStagers.delete(stager);
    };
  }

  /** Instance associated with the current session, or null if its origin is not known. */
  currentInstance(): string | null {
    return this.instanceId;
  }

  currentTarget(): RunTarget | null {
    return this.stopTarget ? { ...this.stopTarget } : null;
  }

  /**
   * Target observed at the first `synced` message of the batch currently notifying `ready`,
   * or `currentTarget()` outside that notification window.
   */
  syncedTarget(): RunTarget | null {
    if (this.syncingTarget !== undefined) {
      return this.syncingTarget ? { ...this.syncingTarget } : null;
    }
    return this.currentTarget();
  }

  /**
   * Server instance observed at the first `synced` message of the batch currently notifying
   * `ready`, or `currentInstance()` outside that notification window.
   */
  syncedInstance(): string | null {
    if (this.syncingInstance !== undefined) {
      return this.syncingInstance;
    }
    return this.currentInstance();
  }

  hasSynced(): boolean {
    return this.syncingTarget !== undefined || this.syncedFlag;
  }

  /** Monotonic counter incremented whenever a WS `hello` or `session` introduces a target `(instance, run_id)` change. */
  runSwitchSeq(): number {
    return this.runSwitchCounter;
  }

  helloResyncSeq(): number {
    return this.helloResyncCounter;
  }

  report(message: string, count = 1): void {
    this.notify(message, count);
  }

  dismissNotice(id: number): void {
    this.noticeList.update((list) => list.filter((notice) => notice.id !== id));
  }

  /** Reads and applies a batch from the connection. */
  private receive(raw: readonly unknown[]): void {
    const epoch = this.connection.batchEpoch();
    let originInstance = this.instanceId;
    const currentOrigin = () =>
      this.connection.batchEpoch() === epoch && this.instanceId === originInstance;
    const batch: ServerMessage[] = [];
    const accepted: unknown[] = [];
    let stop: 'unauthorized' | 'incompatible' | 'lost' | null = null;
    let incompatible: string | null = null;
    for (const value of raw) {
      let message: ServerMessage | null;
      try {
        message = readServerMessage(value);
      } catch (error) {
        this.notify(
          error instanceof ProtocolError ? `unreadable message: ${error.message}` : String(error),
        );
        if (!currentOrigin()) return;
        const type = (value as { type?: unknown } | null)?.type;
        if (
          type === 'hello' &&
          error instanceof ProtocolError &&
          error.path === 'message.vehicle_sil_gui'
        ) {
          // Version mismatch: waiting will not fix it, so do not reconnect
          const version = JSON.stringify((value as { vehicle_sil_gui?: unknown }).vehicle_sil_gui);
          incompatible =
            `the server speaks version ${version} of the GUI protocol (vehicle_sil_gui) and this client ` +
            `reads version ${PROTOCOL_VERSION}: use a client made for the server's version`;
          stop = 'incompatible';
          break;
        }
        if (type === 'hello' || type === 'session' || type === 'variables') {
          // The state cannot be rebuilt: mark not in sync and receive again from hello (drop the rest)
          stop = 'lost';
          break;
        }
        continue;
      }
      if (message === null) continue;
      if (message.type === 'hello') {
        const hasFeatures =
          typeof value === 'object' &&
          value !== null &&
          (value as Record<string, unknown>)['features'] !== undefined;
        if (hasFeatures && !message.features.includes(SAMPLE_PROVENANCE_FEATURE)) {
          incompatible =
            `the server does not advertise required feature '${SAMPLE_PROVENANCE_FEATURE}' ` +
            `(GUI protocol ${PROTOCOL_VERSION}): update the GUI server to match this client`;
          stop = 'incompatible';
          batch.length = 0;
          accepted.length = 0;
          break;
        }
        this.missingProvenanceFeature = !hasFeatures;
      } else if (message.type === 'values' && this.missingProvenanceFeature) {
        if (Object.values(message.peers).some((peer) => peer.sample_connection_id === undefined)) {
          incompatible =
            `the server does not advertise required feature '${SAMPLE_PROVENANCE_FEATURE}' ` +
            `and omitted sample_connection_id on values (GUI protocol ${PROTOCOL_VERSION}): ` +
            `update the GUI server to match this client`;
          stop = 'incompatible';
          batch.length = 0;
          accepted.length = 0;
          break;
        }
      }
      batch.push(message);
      accepted.push(value);
      if (message.type === 'error' && message.code === 'unauthorized') {
        // Refused: take nothing more and do not reconnect (the screen tells the user to open it again)
        stop = 'unauthorized';
        break;
      }
    }
    // Make the requests to the connection before notifying subscribers. Set the stop flag and stage
    // rejected/incompatible values (without notifying yet) before disconnecting so:
    // - a connect() called from within the disconnect notification does not connect,
    // - connection.close() still happens before rejected/incompatible subscribers run, and
    // - subscribers notified synchronously by connection.close() (such as waitForSync and
    //   front.status) already observe rejected/incompatible instead of a transient 'offline' link.
    const prevStopped = this.stoppedFlag;
    const prevRejected = this.rejectedValue.get();
    const prevIncompatible = this.incompatibleValue.get();
    let notifyRejected: (() => void) | undefined;
    let notifyIncompatible: (() => void) | undefined;
    if (stop === 'unauthorized' || stop === 'incompatible') {
      this.stoppedFlag = true;
      if (stop === 'unauthorized') notifyRejected = this.rejectedValue.setDeferred(true);
      if (incompatible !== null)
        notifyIncompatible = this.incompatibleValue.setDeferred(incompatible);
      this.connection.close();
    }
    if (!currentOrigin()) {
      if (stop === 'unauthorized' || stop === 'incompatible') {
        this.stoppedFlag = prevStopped;
        if (notifyRejected) this.rejectedValue.setDeferred(prevRejected);
        if (notifyIncompatible) this.incompatibleValue.setDeferred(prevIncompatible);
      }
      return;
    }
    if (stop === 'lost') this.connection.restart();
    if (!currentOrigin()) return;
    this.apply(batch, accepted, currentOrigin, (instance) => {
      originInstance = instance;
    });
    if (!currentOrigin()) return;
    if (stop === 'lost' || stop === 'incompatible') this.setSyncedDeferred(false)();
    notifyRejected?.();
    notifyIncompatible?.();
  }

  private apply(
    batch: readonly ServerMessage[],
    raw: readonly unknown[],
    currentOrigin: () => boolean,
    commitOrigin: (instance: string | null) => void,
  ): void {
    if (batch.length === 0) return;
    const before = this.current.get();
    let instance = this.instanceId;
    let session = before;
    let streamSeq = this.lastStreamSeq;
    let resyncing = this.resyncing;
    let events: LauncherEvent[] = [];
    const notices: string[] = [];
    const superseded: SupersededSession[] = [];
    const selectedBatch: ServerMessage[] = [];
    const selectedRaw: unknown[] = [];
    let firstSwitchRawIndex = -1;
    let lastSwitchRawIndex = -1;
    let batchRunSwitches = 0;
    let applied = false;
    let synced = this.syncedFlag;
    let syncReset = false;
    let allowedNow = this.allowedValue.get();
    let runtimeNow = this.runtimeValue.get();
    let timelinesNow = this.timelinesValue.get();
    const takeAllowed = (incoming: ServerAllowed | null | undefined) => {
      if (incoming) {
        allowedNow = incoming;
      }
    };
    // The resent events between hello and synced may overlap what arrived before the reconnect (not counted)
    let replaying = !synced;
    const flush = () => {
      if (session && events.length > 0) {
        session = applyEvents(session, events, !replaying);
        applied = true;
      }
      events = [];
    };
    let firstSyncedTarget: RunTarget | null | undefined = undefined;
    let firstSyncedInstance: string | null | undefined = undefined;
    for (let i = 0; i < batch.length; i++) {
      const message = batch[i];
      const rawMessage = raw[i];
      if (
        message.type !== 'hello' &&
        message.type !== 'resync' &&
        message.type !== 'values' &&
        message.type !== 'can_frames' &&
        message.type !== 'dropped' &&
        message.stream_seq !== undefined
      ) {
        if (!replaying && message.stream_seq <= streamSeq) {
          continue;
        }
        streamSeq = Math.max(streamSeq, message.stream_seq);
      }
      if (message.type !== 'event') flush();
      switch (message.type) {
        case 'hello': {
          synced = false;
          syncReset = true;
          replaying = true;
          const { session: summary, replay } = message;
          const sameInstance = instance !== null && instance === message.instance;
          const sameRun = !!summary && sameInstance && session?.id === summary.id;
          const deltaResume = sameRun && !resyncing && replay?.after_stream_seq != null;
          resyncing = false;
          streamSeq = message.stream_seq;
          takeAllowed(message.allowed);
          runtimeNow = message.runtime;
          timelinesNow = message.timelines ?? [];
          const prevId = session?.id ?? null;
          const prevInstance = instance;
          const prevSession = session;
          const switchedInstance = instance !== null && instance !== message.instance;
          instance = message.instance;
          if (!summary) {
            session = null;
          } else if (deltaResume && session) {
            session = applySummary(session, summary);
          } else {
            session = sessionFromSummary(summary);
          }
          if (switchedInstance || (session?.id ?? null) !== prevId) {
            if (prevSession !== null && prevInstance !== null) {
              superseded.push({ instance: prevInstance, session: prevSession });
            }
            batchRunSwitches += 1;
            if (firstSwitchRawIndex < 0) firstSwitchRawIndex = selectedRaw.length;
            lastSwitchRawIndex = selectedRaw.length;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        }
        case 'dropped': {
          if (session && message.run_id === session.id) {
            session = addDropped(session, message);
          } else if (session && message.run_id !== null) {
            continue;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        }
        case 'synced': {
          if (message.run_id === null ? session === null : session?.id === message.run_id) {
            synced = true;
            replaying = false;
            if (firstSyncedTarget === undefined) {
              firstSyncedTarget = session && instance ? { instance, run_id: session.id } : null;
              firstSyncedInstance = instance;
            }
          } else {
            continue;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        }
        case 'allowed':
          if (message.run_id !== null && (!session || message.run_id !== session.id)) {
            continue;
          }
          takeAllowed(message.allowed);
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        case 'runtime':
          runtimeNow = message.runtime;
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        case 'session': {
          const prevId = session?.id ?? null;
          const prevSession = session;
          takeAllowed(message.session.allowed);
          if (message.timelines !== undefined) {
            timelinesNow = message.timelines;
          }
          session =
            session?.id === message.session.id
              ? applySummary(session, message.session)
              : sessionFromSummary(message.session);
          if (session.id !== prevId) {
            if (prevSession !== null && instance !== null) {
              superseded.push({ instance, session: prevSession });
            }
            batchRunSwitches += 1;
            if (firstSwitchRawIndex < 0) firstSwitchRawIndex = selectedRaw.length;
            lastSwitchRawIndex = selectedRaw.length;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        }
        case 'event':
          if (session?.id === message.run_id) {
            events.push(message.event);
            selectedBatch.push(message);
            selectedRaw.push(rawMessage);
          }
          break;
        case 'error':
          if (message.code === 'unauthorized') {
            // Reported through rejected (receive disconnects)
          } else if (session && message.run_id === session.id) {
            const { code, message: text, skipped } = message;
            session = addProblem(session, {
              code,
              message: text,
              ...(skipped === undefined ? {} : { skipped }),
            });
          } else if (message.run_id === null) {
            notices.push(message.message);
          } else {
            continue;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        case 'resync':
          // Sent again shortly, starting with hello. Not in sync until then
          synced = false;
          syncReset = true;
          replaying = true;
          resyncing = true;
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        case 'can_status':
          if (message.monitor != null) {
            selectedBatch.push(message);
            selectedRaw.push(rawMessage);
            break;
          }
          if (!session || message.run_id !== session.id) {
            continue;
          }
          session = { ...session, can: message.can };
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        case 'can_frames':
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
        default:
          if ('run_id' in message && message.run_id !== (session?.id ?? null)) {
            continue;
          }
          selectedBatch.push(message);
          selectedRaw.push(rawMessage);
          break;
      }
    }
    flush();
    const stale =
      (session?.staleEvents ?? 0) - (before?.id === session?.id ? (before?.staleEvents ?? 0) : 0);
    if (!currentOrigin()) return;
    const beforeInstance = this.instanceId;
    const beforeId = before?.id ?? null;
    const runInBatch = <T>(fn: () => T): T =>
      this.hooks?.runInBatch ? this.hooks.runInBatch(fn) : fn();
    if (lastSwitchRawIndex > 0 && this.hooks?.beforeRunSwitch) {
      const sameBefore = () =>
        currentOrigin() &&
        this.instanceId === beforeInstance &&
        (this.current.get()?.id ?? null) === beforeId;
      runInBatch(() =>
        this.hooks?.beforeRunSwitch?.(
          selectedRaw.slice(0, firstSwitchRawIndex),
          selectedRaw.slice(firstSwitchRawIndex, lastSwitchRawIndex),
          sameBefore,
        ),
      );
      if (!sameBefore()) return;
    }
    this.instanceId = instance;
    this.lastStreamSeq = streamSeq;
    this.resyncing = resyncing;
    if (batchRunSwitches > 0) this.runSwitchCounter += batchRunSwitches;
    if (syncReset || selectedBatch.some((m) => m.type === 'hello')) this.helloResyncCounter += 1;
    commitOrigin(instance);
    this.stopTarget = session && instance ? { run_id: session.id, instance } : null;
    const sessionId = session?.id ?? null;
    const sameStream = () =>
      currentOrigin() &&
      this.instanceId === instance &&
      (this.current.get()?.id ?? null) === sessionId;
    const instanceChanged =
      instance !== null && beforeInstance !== null && instance !== beforeInstance;
    const droppedReady = this.syncedFlag && (!synced || syncReset);
    const liveRunSwitch = !droppedReady && before !== null && batchRunSwitches > 0;
    const rawToDeliver =
      this.hooks?.beforeRunSwitch && lastSwitchRawIndex >= 0
        ? selectedRaw.slice(lastSwitchRawIndex)
        : selectedRaw;
    const runHeader = (): boolean => {
      const notifyTimelines = this.timelinesValue.setDeferred(timelinesNow);
      const notifySession = this.current.setDeferred(session);
      const notifyAllowed = this.allowedValue.setDeferred(allowedNow);
      const notifyRuntime = this.runtimeValue.setDeferred(runtimeNow);
      const notifyUnsynced = !synced || syncReset ? this.setSyncedDeferred(false) : undefined;
      let notifyVarSwitch: (() => void) | undefined;
      if (this.hooks?.stageRunSwitch) {
        if (lastSwitchRawIndex >= 0 || (instance !== null && instance !== beforeInstance)) {
          notifyVarSwitch = this.hooks.stageRunSwitch(
            instance,
            sessionId,
            instanceChanged || lastSwitchRawIndex >= 0,
          );
        }
      } else if (instance !== null && instance !== beforeInstance) {
        this.onInstance?.(instance);
        if (!sameStream()) return false;
      }
      const notifyBatchStage = this.hooks?.stageBatch?.(rawToDeliver, sessionId);
      const transitionNotifiers: (() => void)[] = [];
      if (this.transitionStagers.size > 0) {
        const transition: CommittedRunTransition = {
          superseded,
          instance,
          session,
          switched: batchRunSwitches > 0,
        };
        for (const stager of [...this.transitionStagers]) {
          if (!this.transitionStagers.has(stager)) continue;
          try {
            const notifier = stager(transition);
            if (typeof notifier === 'function') transitionNotifiers.push(notifier);
          } catch (error) {
            try {
              this.onError(error);
            } catch (sinkError) {
              rethrowLater(sinkError);
            }
          }
        }
      }
      notifyTimelines();
      notifySession();
      notifyAllowed();
      notifyRuntime();
      notifyUnsynced?.();
      notifyVarSwitch?.();
      for (const notifyTransition of transitionNotifiers) {
        notifyTransition();
      }
      if (!sameStream()) return false;
      notifyBatchStage?.();
      if (!sameStream()) return false;
      for (const notice of notices) {
        this.notify(notice);
        if (!sameStream()) return false;
      }
      if (applied) this.receivedAt.set(Date.now());
      if (!sameStream()) return false;
      if (stale > 0) this.notify(STALE_EVENTS_NOTICE, stale);
      if (!sameStream()) return false;
      return true;
    };
    const runTail = (): boolean => {
      if (rawToDeliver.length > 0) {
        callEach(this.rawListeners, [rawToDeliver, sameStream], this.onError, sameStream);
      }
      if (!sameStream()) return false;
      // Mark synced and notify ready subscribers only after both session state and raw listeners
      // (VariablesFeed) have applied the batch, so ready=true never observes stale variable state.
      const prevSyncingTarget = this.syncingTarget;
      const prevSyncingInstance = this.syncingInstance;
      this.syncingTarget = firstSyncedTarget;
      this.syncingInstance = firstSyncedInstance;
      try {
        const notifySynced = this.setSyncedDeferred(synced);
        notifySynced();
      } finally {
        this.syncingTarget = prevSyncingTarget;
        this.syncingInstance = prevSyncingInstance;
      }
      return true;
    };
    const runHeaderNow = (): boolean =>
      liveRunSwitch && this.hooks?.runWithImmediateStatus
        ? this.hooks.runWithImmediateStatus(runHeader)
        : runHeader();
    const committed = droppedReady
      ? runInBatch(runHeader) && sameStream() && runInBatch(runTail)
      : runInBatch(() => runHeaderNow() && runTail());
    if (!committed || !sameStream()) return;
    if (selectedBatch.length > 0) {
      callEach(this.messageListeners, [selectedBatch], this.onError, sameStream);
    }
  }

  private notify(message: string, count = 1): void {
    this.noticeList.update((list) => {
      const same = list.find((notice) => notice.message === message);
      if (same) {
        return [...list.filter((n) => n !== same), { ...same, count: same.count + count }];
      }
      return [...list, { id: ++this.noticeId, message, count }].slice(-MAX_NOTICES);
    });
  }
}
