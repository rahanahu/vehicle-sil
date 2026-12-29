// The `<vsil-bus-gates>` custom element: watches `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}`
// and switches per-bus directional gates with one atomic multi-variable `POST /api/write` batch.
import { tryGetLowClient } from '../front-low';
import { ActionError } from '../index';
import {
  BUS_GATE_MODES,
  ECU_CONNECTED_VARIABLE,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
} from '../ui';
import { WATCH_PERIODS_MS, launcherAnswer } from '../low';
import { onUiTextChange, uiText } from './ui-text';
import {
  failedOutcome,
  formatFailedOperationMessage,
  failurePhaseOf,
  readFrontElementWriteBridge,
  readQueuedOnSettled,
  toActionError,
} from './write-errors';
import type { BusGateNetwork, BusGateTargetMode } from '../ui';
import type {
  Front,
  FrontQueuedOperation,
  FrontStatus,
  Link,
  OperationView,
  Reason,
  RunState,
  RunTarget,
  VariableRef,
  WriteOutcomePhase,
  WriteTargetRef,
} from '../index';
import type {
  QueuedOperation,
  SessionView,
  VariableWatch,
  VariablesState,
  VariablesStatus,
  WatchValues,
} from '../low';
import type { VsilWriteEventMap, WriteOutcome, WriteQueuedInfo } from './contracts';
import { Part, h, isQuietReason, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import {
  bindPinnedWriteButton,
  createStatusPinTracker,
  sameOptionalPeerTarget,
  snapshotPeerTarget,
} from './target-pin';

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

const RUN_STOP_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
const OFFLINE_LINKS = new Set<Link>(['offline', 'rejected', 'incompatible']);
const ACTIVE_VAR_STATUSES = new Set<VariablesStatus>(['connecting', 'ready']);
const SCHEMA_VAR_STATUSES = new Set<VariablesStatus>(['connecting', 'ready', 'ended']);

const modeLabel = (mode: BusGateTargetMode): string => {
  switch (mode) {
    case 'connected':
      return uiText('bus-connected');
    case 'rx-cut':
      return uiText('bus-rx-cut');
    case 'tx-cut':
      return uiText('bus-tx-cut');
    case 'disconnected':
      return uiText('bus-disconnected');
  }
};

const OVERRIDE_WARNING_TEXT =
  'ECU disconnected (ecu.connected = false): overrides bus gates (TX and RX blocked)';

let busIds = 0;

function readBoolValue(
  values: WatchValues | null,
  peer: string,
  name: string | null,
): boolean | null {
  if (!values || name === null) return null;
  const peerValues = Object.hasOwn(values, peer) ? values[peer] : undefined;
  const raw = peerValues && Object.hasOwn(peerValues, name) ? peerValues[name]?.value : undefined;
  return typeof raw === 'boolean' ? raw : null;
}

function rowKeyOf(peer: string, network: string): string {
  return `${peer}\u0000${network}`;
}

function watchRefsFor(rows: readonly BusGateNetwork[]): VariableRef[] {
  const refs: VariableRef[] = [];
  const seen = new Set<string>();
  const add = (peer: string, name: string | null) => {
    if (name === null) return;
    const key = `${peer}\u0000${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ peer, name });
  };
  for (const row of rows) {
    if (row.hasEcuConnected) add(row.peer, ECU_CONNECTED_VARIABLE);
    add(row.peer, row.connected);
    add(row.peer, row.tx);
    add(row.peer, row.rx);
  }
  return refs;
}

function watchKeyOf(refs: readonly VariableRef[]): string {
  return refs.map((r) => `${r.peer}\u0000${r.name}`).join('\u0001');
}

function effectiveText(value: boolean | null): string {
  return value === null ? '-' : value ? 'on' : 'off';
}

function effectiveData(value: boolean | null): string {
  return value === null ? 'unknown' : String(value);
}

interface PendingWrite {
  readonly token: number;
  readonly mode: BusGateTargetMode;
}

interface RowDom {
  readonly key: string;
  readonly peer: string;
  readonly network: string;
  readonly li: HTMLLIElement;
  readonly buttons: ReadonlyMap<BusGateTargetMode, HTMLButtonElement>;
  readonly unbindPins: (() => void)[];
  readonly effective: HTMLSpanElement;
  readonly overrideNote: HTMLElement;
  readonly note: HTMLElement;
  target: WriteTargetRef | null;
  generation: number;
  sending: PendingWrite | null;
  queued: PendingWrite[];
  shownToken: number;
  shownStatus: WriteOutcomePhase;
  problem: Reason | null;
}

function pendingModeOf(row: Pick<RowDom, 'sending' | 'queued'>): BusGateTargetMode | null {
  return row.sending?.mode ?? row.queued[row.queued.length - 1]?.mode ?? null;
}

function removeQueued(row: RowDom, token: number): void {
  const idx = row.queued.findIndex((item) => item.token === token);
  if (idx >= 0) row.queued.splice(idx, 1);
}

function isSessionStopped(sessionView: SessionView | null): boolean {
  return sessionView?.state === 'ended' || sessionView?.state === 'crashed';
}

/**
 * `<vsil-bus-gates [peer="ECU"] [network="CAN1"] [period-ms="50"]>`:
 * per-ECU/per-bus directional gate controls backed by `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}`.
 * Switching a mode sends one atomic multi-variable `POST /api/write` batch and emits `vsil-write-queued` / `vsil-write-result`.
 */
export class VsilBusGatesElement extends Part {
  static override observedAttributes = ['peer', 'network', 'period-ms'];

  get peer(): string {
    return this.getAttribute('peer') ?? '';
  }
  set peer(value: string | null) {
    this.reflectNonEmpty('peer', value);
  }

  get network(): string {
    return this.getAttribute('network') ?? '';
  }
  set network(value: string | null) {
    this.reflectNonEmpty('network', value);
  }

  get periodMs(): string {
    return this.getAttribute('period-ms') ?? '';
  }
  set periodMs(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('period-ms');
    else this.setAttribute('period-ms', String(value));
  }

  constructor() {
    super();
    this.upgrade('peer', 'network', 'periodMs');
  }

  override addEventListener<K extends keyof VsilWriteEventMap>(
    type: K,
    listener: (this: this, ev: VsilWriteEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, listener, options);
  }

  override removeEventListener<K extends keyof VsilWriteEventMap>(
    type: K,
    listener: (this: this, ev: VsilWriteEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(type, listener, options);
  }

  #emitWriteEvent<K extends keyof VsilWriteEventMap>(
    type: K,
    detail: VsilWriteEventMap[K]['detail'],
    alive: () => boolean,
  ): void {
    if (!alive() || !this.isConnected) return;
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const rawPeriod = this.getAttribute('period-ms');
    let periodMs: number | undefined;
    if (rawPeriod !== null && rawPeriod !== '') {
      const parsed = Number(rawPeriod);
      if (
        !Number.isFinite(parsed) ||
        parsed < WATCH_PERIOD_MS_MIN ||
        parsed > WATCH_PERIOD_MS_MAX
      ) {
        throw new ActionError(
          'invalid-argument',
          `period-ms must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
          'refused',
        );
      }
      periodMs = parsed;
    }

    const peerFilter = this.getAttribute('peer') || null;
    const networkFilter = this.getAttribute('network') || null;

    const list = h('ul', { class: 'vsil-bus-list' });
    const emptyNote = h('small', { class: 'vsil-empty' });
    emptyNote.hidden = true;
    root.append(list, emptyNote);

    const tracker = createStatusPinTracker(client);
    this.own(tracker.stop);
    const writeBridge = readFrontElementWriteBridge(client);
    const pendingSettledUnsubs = new Set<() => void>();

    const low = tryGetLowClient(client);
    const varsApi = low?.variables;
    const sessionApi = low?.session;
    const sessionReadable = sessionApi?.session;
    const currentInstance = (): string | null =>
      client.status.get().target?.instance ??
      (sessionApi && typeof sessionApi.currentTarget === 'function'
        ? (sessionApi.currentTarget()?.instance ?? null)
        : null);

    let activeWatch: VariableWatch | null = null;
    let stopWatchValues: (() => void) | null = null;
    let activeWatchKey = '';
    let watchNeedsSeed = false;
    let staleWatchValues: WatchValues | null = null;
    let latestValues: WatchValues | null = null;

    let nextToken = 0;
    let shownToken = 0;
    let shownStatus: WriteOutcomePhase = 'idle';
    const rowMap = new Map<string, RowDom>();
    let currentRows: BusGateNetwork[] = [];

    let lastInstance: string | null = currentInstance();
    let lastSession: string | null = varsApi?.state.get().run_id ?? null;
    let lastRun: RunState = client.status.get().run;
    let lastSessionStopped = isSessionStopped(sessionReadable?.get() ?? null);
    let lastLink: Link = client.status.get().link;
    let lastVarsStatus: VariablesStatus = varsApi?.state.get().status ?? 'unknown';

    const closeWatch = (): void => {
      stopWatchValues?.();
      stopWatchValues = null;
      activeWatch?.close();
      activeWatch = null;
      activeWatchKey = '';
      watchNeedsSeed = false;
      staleWatchValues = null;
      latestValues = null;
    };

    const isUnknownPhase = (phase: WriteOutcomePhase): boolean => phase === 'unknown';

    const syncHostWriteStatus = (): void => {
      if (!alive()) return;
      setData(this, 'writeStatus', shownToken > 0 ? shownStatus : 'idle');
    };

    const resetRow = (row: RowDom): void => {
      if (row.shownToken === shownToken) {
        shownToken = 0;
        shownStatus = 'idle';
      }
      row.generation++;
      row.sending = null;
      row.queued.length = 0;
      row.shownToken = 0;
      row.shownStatus = 'idle';
      row.problem = null;
    };

    const resetPendingAndDisplayed = (): void => {
      if (latestValues !== null) staleWatchValues = latestValues;
      shownToken = 0;
      shownStatus = 'idle';
      watchNeedsSeed = true;
      latestValues = null;
      for (const row of rowMap.values()) resetRow(row);
      syncHostWriteStatus();
    };

    const markDisconnectedUnknown = (): void => {
      if (latestValues !== null) staleWatchValues = latestValues;
      watchNeedsSeed = true;
      latestValues = null;
      let anyUnknown = false;
      for (const row of rowMap.values()) {
        const hadInFlight = row.sending !== null || row.queued.length > 0;
        row.sending = null;
        row.queued.length = 0;
        if (hadInFlight || row.shownStatus === 'sending' || row.shownStatus === 'queued') {
          row.shownStatus = 'unknown';
          anyUnknown = true;
        }
      }
      if (anyUnknown || shownStatus === 'sending' || shownStatus === 'queued') {
        shownStatus = 'unknown';
      }
      syncHostWriteStatus();
    };
    const blockReasonFor = (
      row: BusGateNetwork,
      s: FrontStatus,
      varsState: VariablesState,
      sessionView: SessionView | null,
    ): Reason | null => {
      if (s.link === 'rejected' || s.link === 'incompatible') {
        return { code: s.link, message: s.problem?.message ?? s.link };
      }
      if (s.link === 'offline') {
        return {
          code: 'disconnected',
          message: 'the connection to the GUI server is down: wait until it is back',
        };
      }
      if (s.link === 'connecting') {
        return { code: 'connecting', message: 'connecting to the GUI server' };
      }
      if (
        varsState.status === 'ended' ||
        s.run === 'ended' ||
        s.run === 'crashed' ||
        isSessionStopped(sessionView)
      ) {
        return { code: 'ended', message: 'the run has ended: start a new one to write again' };
      }
      if (varsState.status !== 'ready' || s.run === 'none' || s.run === 'starting') {
        return {
          code: 'not-ready',
          message:
            'the variables are not available now (no run, or the variables of the run are not ready)',
        };
      }
      if (!row.writable) {
        return { code: 'read-only', message: 'this bus gate cannot be written' };
      }
      if (!row.peerConnected) {
        return {
          code: 'peer-disconnected',
          message: 'the ECU is not connected to the Control Server now',
        };
      }
      if (writeBridge?.isCompoundStepActive()) {
        return {
          code: 'step-in-progress',
          message:
            'a step-and-read operation is in progress: wait until it finishes before writing',
        };
      }
      const controlWrite = client.controls.get().write;
      if (!controlWrite.ok && controlWrite.reason) {
        return controlWrite.reason;
      }
      if (sessionView !== null) {
        const answer = launcherAnswer(sessionView.launcherState ?? null, 'write');
        if (answer.reason) return answer.reason;
      }
      return null;
    };

    const isDisplayLive = (
      s: FrontStatus,
      varsState: VariablesState,
      sessionView: SessionView | null,
    ): boolean => {
      if (s.link !== 'online') return false;
      if (RUN_STOP_STATES.has(s.run)) return false;
      if (isSessionStopped(sessionView)) return false;
      return varsState.status === 'ready';
    };

    const switchMode = (
      rowDom: RowDom,
      targetMode: BusGateTargetMode,
      pinnedTarget: RunTarget | null,
    ): void => {
      if (!alive() || !varsApi) return;
      if (rowDom.sending !== null) return;
      const btn = rowDom.buttons.get(targetMode);
      if (!btn || btn.getAttribute('aria-disabled') === 'true') return;
      const net = currentRows.find((r) => rowKeyOf(r.peer, r.network) === rowDom.key);
      if (!net) return;
      const s = client.status.get();
      const varsState = varsApi.state.get();
      const sessionView = sessionReadable?.get() ?? null;
      if (blockReasonFor(net, s, varsState, sessionView) !== null) return;

      const writes = busGateWritesForMode(net.network, targetMode);
      const pendingMode = pendingModeOf(rowDom);
      if (pendingMode !== null) {
        if (pendingMode === targetMode) return;
      } else {
        const values = isDisplayLive(s, varsState, sessionView) ? latestValues : null;
        const curConnected = readBoolValue(values, net.peer, net.connected);
        const curTx = readBoolValue(values, net.peer, net.tx);
        const curRx = readBoolValue(values, net.peer, net.rx);
        if (
          net.connected !== null &&
          net.tx !== null &&
          net.rx !== null &&
          curConnected === writes[net.connected] &&
          curTx === writes[net.tx] &&
          curRx === writes[net.rx]
        ) {
          return;
        }
      }

      const token = ++nextToken;
      const gen = rowDom.generation;
      shownToken = token;
      shownStatus = 'sending';
      rowDom.sending = { token, mode: targetMode };
      rowDom.shownToken = token;
      rowDom.shownStatus = 'sending';
      rowDom.problem = null;
      render();
      if (!alive() || gen !== rowDom.generation) return;

      const eventName = `ecu.bus.${net.network}`;
      const handleApplied = (operation: OperationView): void => {
        if (!alive()) return;
        if (gen === rowDom.generation) {
          removeQueued(rowDom, token);
          if (rowDom.shownToken === token && !isUnknownPhase(rowDom.shownStatus)) {
            rowDom.shownStatus = 'applied';
            rowDom.problem = null;
          }
          if (shownToken === token && !isUnknownPhase(shownStatus)) {
            shownStatus = 'applied';
          }
          render();
        }
        const peerResult = Object.hasOwn(operation.peers, net.peer)
          ? operation.peers[net.peer]
          : undefined;
        const okDetail: WriteOutcome = {
          ok: true,
          run_id: operation.run_id,
          seq: operation.seq,
          peer: net.peer,
          name: eventName,
          value: targetMode,
          applied_at_ms: peerResult?.applied_at_ms ?? null,
          late: peerResult?.late ?? false,
        };
        this.#emitWriteEvent('vsil-write-result', okDetail, alive);
      };

      const handleFailed = (error: unknown, seq?: number): void => {
        if (!alive()) return;
        const actionErr = toActionError(error);
        const phase = failurePhaseOf(actionErr);
        if (gen === rowDom.generation) {
          removeQueued(rowDom, token);
          if (rowDom.shownToken === token) {
            rowDom.shownStatus = phase;
            rowDom.problem = { code: actionErr.code, message: actionErr.message };
          }
          if (shownToken === token) shownStatus = phase;
          render();
        }
        const resolvedSeq = seq ?? actionErr.operation?.seq;
        const errDetail: WriteOutcome = {
          ok: false,
          peer: net.peer,
          name: eventName,
          value: targetMode,
          error: actionErr,
          phase,
          ...(resolvedSeq !== undefined ? { seq: resolvedSeq } : {}),
        };
        this.#emitWriteEvent('vsil-write-result', errDetail, alive);
      };

      void (async () => {
        let queued: FrontQueuedOperation | QueuedOperation;
        try {
          if (writeBridge) {
            queued =
              pinnedTarget !== null
                ? await writeBridge.enqueueGrouped({ [net.peer]: writes }, { target: pinnedTarget })
                : await writeBridge.enqueueGrouped({ [net.peer]: writes });
          } else if (typeof client.enqueueVariables === 'function' && !net.peer.includes('.')) {
            const flat: Record<string, boolean> = {};
            for (const [varName, val] of Object.entries(writes)) {
              flat[`${net.peer}.${varName}`] = val;
            }
            queued =
              pinnedTarget !== null
                ? await client.enqueueVariables(flat, { target: pinnedTarget })
                : await client.enqueueVariables(flat);
          } else {
            queued =
              pinnedTarget !== null
                ? await varsApi.enqueue({ [net.peer]: writes }, { instance: pinnedTarget.instance })
                : await varsApi.enqueue({ [net.peer]: writes });
          }
        } catch (error: unknown) {
          if (rowDom.sending?.token === token) rowDom.sending = null;
          handleFailed(error);
          return;
        }
        if (rowDom.sending?.token === token) rowDom.sending = null;
        if (!alive()) return;
        if (gen === rowDom.generation) {
          rowDom.queued.push({ token, mode: targetMode });
          if (rowDom.shownToken === token && !isUnknownPhase(rowDom.shownStatus)) {
            rowDom.shownStatus = 'queued';
          }
          if (shownToken === token && !isUnknownPhase(shownStatus)) {
            shownStatus = 'queued';
          }
          render();
        }

        const queuedDetail: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: net.peer,
          name: eventName,
          value: targetMode,
        };
        this.#emitWriteEvent('vsil-write-queued', queuedDetail, alive);
        if (!alive()) return;

        // Subscribe passively to WS operations / disconnect / run-boundary settlement (no wall-clock
        // `applied()` timeout) so writes stay `queued` indefinitely while paused and settle on progress or drop.
        const onSettled = readQueuedOnSettled(queued);
        if (onSettled) {
          let unsub: (() => void) | null = null;
          let settled = false;
          const cleanupSub = () => {
            settled = true;
            if (unsub) {
              pendingSettledUnsubs.delete(unsub);
              unsub();
              unsub = null;
            }
          };
          unsub = onSettled((outcome) => {
            cleanupSub();
            if (outcome instanceof Error) {
              handleFailed(outcome, queued.seq);
            } else if (outcome.state === 'applied') {
              handleApplied(outcome);
            } else {
              handleFailed(
                new ActionError(
                  outcome.state,
                  formatFailedOperationMessage(outcome),
                  failedOutcome(outcome),
                  [],
                  undefined,
                  outcome,
                ),
                queued.seq,
              );
            }
          });
          if (settled) {
            unsub();
            unsub = null;
          } else {
            pendingSettledUnsubs.add(unsub);
          }
          return;
        }

        try {
          const operation = await queued.applied();
          handleApplied(operation);
        } catch (error: unknown) {
          handleFailed(error, queued.seq);
        }
      })();
    };

    const createRowDom = (row: BusGateNetwork): RowDom => {
      const id = ++busIds;
      const overrideNote = h(
        'small',
        { id: `vsil-bus-override-${id}`, class: 'vsil-bus-override' },
        OVERRIDE_WARNING_TEXT,
      );
      overrideNote.hidden = true;
      const note = h('small', { id: `vsil-bus-note-${id}`, class: 'vsil-note' });
      note.hidden = true;
      const effective = h('span', { class: 'vsil-bus-effective' });
      const group = h('span', {
        class: 'vsil-bus-modes',
        role: 'group',
        'aria-label': `${row.peer} ${row.network} bus gate`,
      });
      const buttons = new Map<BusGateTargetMode, HTMLButtonElement>();
      const li = h(
        'li',
        { class: 'vsil-bus-row' },
        h(
          'span',
          { class: 'vsil-bus-label' },
          h('span', { class: 'vsil-peer' }, row.peer),
          ' ',
          h('span', { class: 'vsil-network' }, row.network),
        ),
        ' ',
        group,
        ' ',
        effective,
        ' ',
        overrideNote,
        ' ',
        note,
      );
      setData(li, 'peer', row.peer);
      setData(li, 'network', row.network);

      const rowDom: RowDom = {
        key: rowKeyOf(row.peer, row.network),
        peer: row.peer,
        network: row.network,
        li,
        buttons,
        unbindPins: [],
        effective,
        overrideNote,
        note,
        target: snapshotPeerTarget(client, row.peer),
        generation: 0,
        sending: null,
        queued: [],
        shownToken: 0,
        shownStatus: 'idle',
        problem: null,
      };

      for (const mode of BUS_GATE_MODES) {
        const label = modeLabel(mode);
        const btn = h(
          'button',
          {
            type: 'button',
            'data-mode': mode,
            'aria-label': `${label} — ${row.peer} ${row.network}`,
            'aria-pressed': 'false',
            'aria-disabled': 'true',
            'aria-describedby': note.id,
          },
          label,
        );
        rowDom.unbindPins.push(
          bindPinnedWriteButton({
            button: btn,
            root,
            tracker,
            alive,
            peer: row.peer,
            onInvoke: (target) => switchMode(rowDom, mode, target),
          }),
        );
        buttons.set(mode, btn);
        group.append(btn);
      }

      return rowDom;
    };

    const syncWatch = (rows: readonly BusGateNetwork[], shouldWatch: boolean): void => {
      if (!varsApi || !shouldWatch || rows.length === 0) {
        closeWatch();
        return;
      }
      const refs = watchRefsFor(rows);
      const nextKey = watchKeyOf(refs);
      if (nextKey === activeWatchKey && activeWatch !== null) {
        if (watchNeedsSeed) {
          watchNeedsSeed = false;
          const current = activeWatch.values.get();
          if (current !== staleWatchValues) {
            staleWatchValues = null;
            latestValues = current;
          }
        }
        return;
      }
      closeWatch();
      activeWatchKey = nextKey;
      activeWatch = varsApi.watch(refs, periodMs !== undefined ? { periodMs } : undefined);
      latestValues = activeWatch.values.get();
      stopWatchValues = activeWatch.values.subscribe((vals) => {
        watchNeedsSeed = false;
        staleWatchValues = null;
        latestValues = vals;
        render();
      });
    };

    const render = (): void => {
      if (!alive()) return;
      const varsState: VariablesState = varsApi?.state.get() ?? {
        run_id: null,
        status: 'unknown',
        reason: null,
        initial: { state: 'pending' },
        peers: [],
        availability: new Map(),
        peers_omitted: 0,
        variables_omitted: 0,
      };
      const s = client.status.get();
      const sessionView = sessionReadable?.get() ?? null;

      const instance = currentInstance();
      const sessionStopped = isSessionStopped(sessionView);
      const instanceChanged = instance !== lastInstance;
      const sessionChanged = varsState.run_id !== lastSession;
      const runBoundary =
        s.run !== lastRun && (RUN_STOP_STATES.has(s.run) || RUN_STOP_STATES.has(lastRun));
      const sessionBoundary = sessionStopped !== lastSessionStopped;
      const disconnected = s.link !== lastLink && OFFLINE_LINKS.has(s.link);
      const varsInactive =
        varsState.status !== lastVarsStatus && !ACTIVE_VAR_STATUSES.has(varsState.status);

      if (instanceChanged || sessionChanged || runBoundary || sessionBoundary || varsInactive) {
        resetPendingAndDisplayed();
      } else if (disconnected) {
        markDisconnectedUnknown();
      }
      lastInstance = instance;
      lastSession = varsState.run_id;
      lastRun = s.run;
      lastSessionStopped = sessionStopped;
      lastLink = s.link;
      lastVarsStatus = varsState.status;

      const showSchema = s.run !== 'none' && SCHEMA_VAR_STATUSES.has(varsState.status);
      const rows = showSchema
        ? discoverBusGateNetworks(varsState.peers, { peer: peerFilter, network: networkFilter })
        : [];
      currentRows = rows;

      const live = isDisplayLive(s, varsState, sessionView);
      syncWatch(rows, live);

      // Reconcile <li> nodes in place so updates to values/attributes never destroy a focused button.
      const keepKeys = new Set(rows.map((r) => rowKeyOf(r.peer, r.network)));
      for (const [key, dom] of rowMap) {
        if (!keepKeys.has(key)) {
          resetRow(dom);
          for (const stopPin of dom.unbindPins) stopPin();
          dom.unbindPins.length = 0;
          dom.li.remove();
          rowMap.delete(key);
        }
      }

      let anyWritable = false;
      const values = live ? latestValues : null;

      rows.forEach((row, index) => {
        const key = rowKeyOf(row.peer, row.network);
        let rowDom = rowMap.get(key);
        if (!rowDom) {
          rowDom = createRowDom(row);
          rowMap.set(key, rowDom);
        } else {
          const target = snapshotPeerTarget(client, row.peer);
          if (!sameOptionalPeerTarget(rowDom.target, target)) {
            resetRow(rowDom);
            rowDom.target = target;
          }
        }
        if (list.children[index] !== rowDom.li) {
          list.insertBefore(rowDom.li, list.children[index] ?? null);
        }

        const ecuConnected = row.hasEcuConnected
          ? readBoolValue(values, row.peer, ECU_CONNECTED_VARIABLE)
          : true;
        const busConnected = readBoolValue(values, row.peer, row.connected);
        const busTx = readBoolValue(values, row.peer, row.tx);
        const busRx = readBoolValue(values, row.peer, row.rx);
        const state = computeBusGateState(ecuConnected, busConnected, busTx, busRx);

        const block = blockReasonFor(row, s, varsState, sessionView);
        const canWrite = block === null;
        if (canWrite) anyWritable = true;
        const busy = rowDom.sending !== null;
        const pressedMode = pendingModeOf(rowDom) ?? state.mode;

        setData(rowDom.li, 'mode', state.mode);
        setData(rowDom.li, 'effectiveTx', effectiveData(state.effectiveTx));
        setData(rowDom.li, 'effectiveRx', effectiveData(state.effectiveRx));
        setData(rowDom.li, 'ecuDisconnected', String(state.overriddenByEcu));
        setData(rowDom.li, 'canWrite', String(canWrite));
        setData(rowDom.li, 'reason', block ? block.code : null);
        setData(rowDom.li, 'writeStatus', rowDom.shownToken > 0 ? rowDom.shownStatus : 'idle');

        rowDom.effective.textContent = `TX ${effectiveText(state.effectiveTx)}, RX ${effectiveText(state.effectiveRx)}`;
        rowDom.overrideNote.hidden = !state.overriddenByEcu;

        const noteText = rowDom.problem
          ? reasonText(rowDom.problem)
          : block
            ? reasonText(block)
            : busy || rowDom.queued.length > 0
              ? uiText('writing')
              : '';
        rowDom.note.textContent = noteText;
        rowDom.note.hidden =
          noteText === '' ||
          (rowDom.problem === null && block !== null && isQuietReason(block.code));

        const describedBy = state.overriddenByEcu
          ? `${rowDom.overrideNote.id} ${rowDom.note.id}`
          : rowDom.note.id;

        for (const [mode, btn] of rowDom.buttons) {
          const label = modeLabel(mode);
          btn.textContent = label;
          btn.setAttribute('aria-label', `${label} — ${row.peer} ${row.network}`);
          btn.setAttribute('aria-pressed', String(pressedMode === mode));
          btn.setAttribute('aria-disabled', String(!canWrite || busy));
          btn.setAttribute('aria-describedby', describedBy);
        }
      });

      list.hidden = rows.length === 0;
      const showEmpty = live && rows.length === 0;
      emptyNote.textContent = showEmpty ? uiText('no-bus-gates') : '';
      emptyNote.hidden = !showEmpty;

      setData(this, 'empty', String(rows.length === 0));
      setData(this, 'canWrite', String(anyWritable));
      syncHostWriteStatus();
    };

    this.own(() => {
      closeWatch();
      for (const unsub of [...pendingSettledUnsubs]) unsub();
      pendingSettledUnsubs.clear();
      for (const dom of rowMap.values()) {
        for (const stopPin of dom.unbindPins) stopPin();
        dom.unbindPins.length = 0;
      }
      rowMap.clear();
      setData(this, 'empty', null);
      setData(this, 'canWrite', null);
      setData(this, 'writeStatus', null);
    });

    if (varsApi) {
      this.own(varsApi.state.subscribe(() => render()));
    }
    this.own(client.status.subscribe(() => render()));
    this.own(client.controls.subscribe(() => render()));
    if (writeBridge) {
      this.own(writeBridge.onCompoundChange(() => render()));
    }
    if (sessionReadable) {
      this.own(sessionReadable.subscribe(() => render()));
    }
    this.own(onReasonTextChange(() => render()));
    this.own(onUiTextChange(() => render()));
    render();
  }
}
