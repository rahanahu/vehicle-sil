// The `<vsil-peer-controls>` custom element: individual mid-run participant Start/Stop toggle with
// press-time target pinning, single-slot in-flight spam suppression, restart input mode selection
// (`reset` / `keep` / `explicit`), and scenario-running restriction (keeping global Stop independent).
import { tryGetLowClient } from '../front-low';
import {
  ActionError,
  watch,
  type CheckParticipant,
  type Front,
  type PeerStartOptions,
  type Reason,
  type RunTarget,
  type VariablePeer,
} from '../index';
import { runOutcome, type ParticipantView, type SessionView } from '../low';
import {
  createPeerOpTracker,
  parseExplicitInitialInputs,
  type PeerOpPhase,
  type PeerOpTracker,
} from '../ui';
import type { PeerControlOutcome, VsilPeerEventMap } from './contracts';
import { Part, h, isQuietReason, parseQuietAttr, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import {
  bindPinnedPeerToggleButton,
  createStatusPinTracker,
  sameRunTarget,
  type PeerTogglePin,
} from './target-pin';
import { onUiTextChange, uiText } from './ui-text';

type RestartInputMode = 'reset' | 'keep' | 'explicit';

let peerNoteIds = 0;

function isRunActive(run: string): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

function rawRecordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isIneligibleCheckParticipant(cp: CheckParticipant): boolean {
  if (cp.name === 'SimulationController') return true;
  if (cp.manual) return true;
  if (cp.role === 'bridge' || cp.role === 'test') return true;
  if (cp.status === 'failed' || cp.status === 'skipped') return true;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] === false) return true;
  if (Array.isArray(raw?.['command']) && raw['command'].length === 0) return true;
  return false;
}

function isPositiveStandbyCheckParticipant(cp: CheckParticipant): boolean {
  if (!cp.name || cp.name === 'SimulationController') return false;
  if (cp.enabled !== false || cp.status !== 'disabled') return false;
  if (cp.manual || cp.role !== 'ecu') return false;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] !== true) return false;
  const cmd = raw['command'];
  return (
    Array.isArray(cmd) &&
    cmd.length > 0 &&
    cmd.every((word) => typeof word === 'string' && word.length > 0)
  );
}

const UNCONTROLLABLE_LINK_STATES: ReadonlySet<string> = new Set([
  'not_offered',
  'none',
  'version_mismatch',
]);

function sessionMaps(session: SessionView | null | undefined): {
  readonly hasCheck: boolean;
  readonly checkByName: ReadonlyMap<string, CheckParticipant>;
  readonly participantByName: ReadonlyMap<string, ParticipantView>;
} {
  const hasCheck = session?.check != null;
  const checkByName = new Map<string, CheckParticipant>();
  for (const cp of session?.check?.participants ?? []) {
    if (cp.name) checkByName.set(cp.name, cp);
  }
  const participantByName = new Map<string, ParticipantView>();
  for (const p of session?.participants ?? []) {
    participantByName.set(p.name, p);
  }
  return { hasCheck, checkByName, participantByName };
}

function isPeerControllable(
  name: string,
  peers: ReadonlyMap<string, VariablePeer>,
  checkByName: ReadonlyMap<string, CheckParticipant>,
  participantByName: ReadonlyMap<string, ParticipantView>,
  hasCheck: boolean,
): boolean {
  if (name === 'SimulationController') return false;
  const part = participantByName.get(name);
  if (part?.manual || part?.state === 'manual') return false;
  const cp = checkByName.get(name);
  if (cp && isIneligibleCheckParticipant(cp)) return false;
  if (part?.state === 'disabled' || (cp && (cp.enabled === false || cp.status === 'disabled'))) {
    if (!cp || !isPositiveStandbyCheckParticipant(cp)) return false;
  }
  if (peers.get(name)?.connected === true) return true;
  if (hasCheck && !cp) return false;
  if (part?.controlLink && UNCONTROLLABLE_LINK_STATES.has(part.controlLink.state)) {
    return false;
  }
  return true;
}

function hasValidStopTarget(entry: VariablePeer | undefined): boolean {
  return (
    entry?.connected === true &&
    typeof entry.incarnation === 'string' &&
    entry.incarnation.length > 0 &&
    typeof entry.connection_id === 'number' &&
    Number.isSafeInteger(entry.connection_id) &&
    entry.connection_id >= 1
  );
}

function collectPeerNames(
  filterPeer: string | null,
  opTracker: PeerOpTracker,
  peers: ReadonlyMap<string, VariablePeer>,
  session: SessionView | null | undefined,
  checkByName: ReadonlyMap<string, CheckParticipant>,
  participantByName: ReadonlyMap<string, ParticipantView>,
  hasCheck: boolean,
): string[] {
  if (filterPeer) return [filterPeer];
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string | null | undefined) => {
    if (!name || seen.has(name)) return;
    const opState = opTracker.get(name);
    const controllable = isPeerControllable(name, peers, checkByName, participantByName, hasCheck);
    if (!controllable && !opState.busy && opState.problem === null) return;
    seen.add(name);
    out.push(name);
  };
  for (const p of peers.values()) {
    add(p.name);
  }
  if (session) {
    for (const p of session.participants) {
      add(p.name);
    }
    for (const cp of session.check?.participants ?? []) {
      add(cp.name);
    }
  }
  return out;
}

function phaseStatusText(connected: boolean, phase: PeerOpPhase): string {
  switch (phase) {
    case 'starting':
      return uiText('peer-starting');
    case 'stopping':
      return uiText('peer-stopping');
    case 'idle':
      return connected ? uiText('peer-connected') : uiText('peer-stopped');
  }
}

/**
 * `<vsil-peer-controls [peer="ECU"] [label-start="Start"] [label-stop="Stop"] [quiet="..."]>`:
 * starts, restarts, and stops individual ECUs inside an active run with press-time peer identity pinning,
 * single-slot in-flight suppression, and reset/keep/explicit restart input modes.
 */
export class VsilPeerControlsElement extends Part {
  static override observedAttributes = ['peer', 'label-start', 'label-stop', 'quiet'];

  #render: (() => void) | undefined;

  override attributeChangedCallback(
    name: string,
    before: string | null,
    after: string | null,
  ): void {
    // A label or quiet-mode change must not dispose an in-flight operation.
    if (name === 'peer') super.attributeChangedCallback(name, before, after);
    else if (before !== after) this.#render?.();
  }

  get peer(): string {
    return this.getAttribute('peer') ?? '';
  }
  set peer(value: string | null) {
    this.reflectNonEmpty('peer', value);
  }

  get labelStart(): string {
    return this.getAttribute('label-start') ?? '';
  }
  set labelStart(value: string | null) {
    this.reflectString('label-start', value);
  }

  get labelStop(): string {
    return this.getAttribute('label-stop') ?? '';
  }
  set labelStop(value: string | null) {
    this.reflectString('label-stop', value);
  }

  get quiet(): string {
    return this.getAttribute('quiet') ?? '';
  }
  set quiet(value: string | null) {
    this.reflectNonEmpty('quiet', value);
  }

  constructor() {
    super();
    this.upgrade('peer', 'labelStart', 'labelStop', 'quiet');
  }

  override addEventListener<K extends keyof VsilPeerEventMap>(
    type: K,
    listener: (this: this, ev: VsilPeerEventMap[K]) => unknown,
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

  override removeEventListener<K extends keyof VsilPeerEventMap>(
    type: K,
    listener: (this: this, ev: VsilPeerEventMap[K]) => unknown,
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

  #isSuppressed(code: string, includeDefault: boolean): boolean {
    if (includeDefault && isQuietReason(code)) return true;
    const matcher = parseQuietAttr(this.getAttribute('quiet'));
    return matcher !== null && matcher(code);
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const filterPeer = this.getAttribute('peer')?.trim() || null;
    const low = tryGetLowClient(client);
    const pinTracker = createStatusPinTracker(client);
    const opTracker = createPeerOpTracker(client);
    this.own(pinTracker.stop);
    this.own(() => opTracker.close());

    const list = h('ul', { class: 'vsil-peer-list' });
    const emptyNote = h('small', { class: 'vsil-note vsil-peer-empty' }, uiText('no-peers'));
    root.append(list, emptyNote);

    interface PeerRowDom {
      readonly peer: string;
      readonly li: HTMLLIElement;
      readonly stateEl: HTMLSpanElement;
      readonly button: HTMLButtonElement;
      readonly modeSelect: HTMLSelectElement;
      readonly explicitInput: HTMLInputElement;
      readonly note: HTMLElement;
      readonly unbindPin: () => void;
      localError: string | null;
    }

    const rows = new Map<string, PeerRowDom>();
    const peerModes = new Map<string, RestartInputMode>();
    const peerExplicitTexts = new Map<string, string>();
    const peerLocalErrors = new Map<string, string>();
    const transientLaunching = new Map<string, 'started' | 'joined'>();

    const currentRunTarget = (): RunTarget | null =>
      low?.session.currentTarget() ?? client.status.get().target;
    const currentRunId = (): string | null =>
      currentRunTarget()?.run_id ?? low?.session.session.get()?.id ?? client.status.get().run_id;
    const currentSwitchSeq = (): number | null => (low ? low.session.runSwitchSeq() : null);
    const isCurrentRunActive = (): boolean => {
      const session = low?.session.session.get() ?? null;
      if (session !== null && runOutcome(session) !== 'running') {
        return false;
      }
      return isRunActive(client.status.get().run);
    };

    let lastObservedTarget: RunTarget | null = isCurrentRunActive()
      ? (() => {
          const t = currentRunTarget();
          return t ? { instance: t.instance, run_id: t.run_id } : null;
        })()
      : null;
    let lastObservedRunId: string | null = isCurrentRunActive() ? currentRunId() : null;
    let lastObservedSwitchSeq: number | null = currentSwitchSeq();

    const resetPeerInputs = (): void => {
      peerModes.clear();
      peerExplicitTexts.clear();
      peerLocalErrors.clear();
      for (const row of rows.values()) {
        row.modeSelect.value = 'reset';
        row.explicitInput.value = '';
        row.explicitInput.hidden = true;
        row.localError = null;
      }
    };

    const checkRunBoundary = (): void => {
      const target = currentRunTarget();
      const runId = currentRunId();
      const switchSeq = currentSwitchSeq();
      const active = isCurrentRunActive();

      const switchSeqChanged =
        switchSeq !== null && lastObservedSwitchSeq !== null && switchSeq !== lastObservedSwitchSeq;
      const targetSwitched =
        target !== null &&
        lastObservedTarget !== null &&
        !sameRunTarget(lastObservedTarget, target);
      const runIdSwitched =
        runId !== null && lastObservedRunId !== null && runId !== lastObservedRunId;
      const runChanged = !active || switchSeqChanged || targetSwitched || runIdSwitched;

      if (active) {
        if (target !== null) {
          lastObservedTarget = { instance: target.instance, run_id: target.run_id };
        } else if (switchSeqChanged || runIdSwitched) {
          lastObservedTarget = null;
        }
        if (runId !== null) {
          lastObservedRunId = runId;
        } else if (switchSeqChanged || targetSwitched) {
          lastObservedRunId = null;
        }
      } else {
        lastObservedTarget = null;
        lastObservedRunId = null;
      }
      if (switchSeq !== null) {
        lastObservedSwitchSeq = switchSeq;
      }

      if (runChanged) {
        resetPeerInputs();
      }
    };

    const emitOutcome = (detail: PeerControlOutcome): void => {
      if (!alive() || !this.isConnected) return;
      this.dispatchEvent(
        new CustomEvent('vsil-peer-result', { detail, bubbles: true, composed: true }),
      );
    };

    const peerMap = (): ReadonlyMap<string, VariablePeer> => {
      const peers = low?.variables.state.get().peers ?? client.peers?.get() ?? [];
      return new Map(peers.map((p) => [p.name, p]));
    };

    const globalBlockReason = (): Reason | null => {
      const status = client.status.get();
      if (status.link !== 'online') {
        return status.problem ?? { code: status.link, message: 'not connected to the GUI server' };
      }
      if (!isCurrentRunActive() || !currentRunTarget()) {
        return { code: 'not-running', message: 'no active run' };
      }
      const lowVars = low?.variables.state.get();
      if (lowVars && lowVars.status !== 'ready') {
        return {
          code: 'not-ready',
          message: lowVars.reason ?? 'variables are not ready yet',
        };
      }
      const controls = client.controls.get();
      const scenario = client.scenario.get();
      const scenarioActive =
        scenario !== null &&
        !scenario.handed_over &&
        (scenario.status === null || scenario.status === 'running');
      if (scenarioActive || controls.write.reason?.code === 'scenario-running') {
        return (
          controls.write.reason ?? {
            code: 'scenario-running',
            message: 'individual peer controls are disabled while a scenario is running',
          }
        );
      }
      return null;
    };

    const isLaunchingBeforeLive = (peerName: string): boolean => {
      if (peerMap().get(peerName)?.connected === true) return false;
      const part = low?.session.session
        .get()
        ?.participants.find((entry) => entry.name === peerName);
      return part !== undefined && (part.state === 'started' || part.state === 'joined');
    };

    const currentOpFor = (peerName: string): 'start' | 'stop' | null => {
      if (globalBlockReason() !== null) return null;
      if (opTracker.isBusy(peerName)) return null;
      const peers = peerMap();
      const session = low?.session.session.get();
      const { hasCheck, checkByName, participantByName } = sessionMaps(session);
      if (!isPeerControllable(peerName, peers, checkByName, participantByName, hasCheck)) {
        return null;
      }
      const entry = peers.get(peerName);
      const launchingEvent = transientLaunching.get(peerName);
      if (entry?.connected) {
        if (launchingEvent === 'started') return null;
        return hasValidStopTarget(entry) ? 'stop' : null;
      }
      if (launchingEvent !== undefined || isLaunchingBeforeLive(peerName)) return null;
      return 'start';
    };

    const invokePin = (row: PeerRowDom, pin: PeerTogglePin): void => {
      if (!alive()) return;
      row.localError = null;
      peerLocalErrors.delete(row.peer);
      if (pin.op === 'stop') {
        if (!pin.peerTarget) return;
        void opTracker
          .stop(row.peer, pin.target, pin.peerTarget)
          .then((result) => {
            if (result !== null) {
              emitOutcome({ ok: true, op: 'stop', peer: row.peer, result });
            }
          })
          .catch((error: unknown) => {
            const actionErr =
              error instanceof ActionError
                ? error
                : new ActionError(
                    'failed',
                    error instanceof Error ? error.message : String(error),
                    'unknown',
                  );
            emitOutcome({ ok: false, op: 'stop', peer: row.peer, error: actionErr });
          });
        return;
      }

      const mode = row.modeSelect.value as RestartInputMode;
      let startOpts: PeerStartOptions | undefined;
      if (mode === 'keep') {
        startOpts = { keepInputs: 'all' };
      } else if (mode === 'explicit') {
        const parsed = parseExplicitInitialInputs(row.explicitInput.value);
        if (!parsed.ok) {
          row.localError = parsed.message;
          peerLocalErrors.set(row.peer, parsed.message);
          render();
          emitOutcome({
            ok: false,
            op: 'start',
            peer: row.peer,
            error: new ActionError('invalid-argument', parsed.message, 'refused'),
          });
          return;
        }
        startOpts = Object.keys(parsed.inputs).length > 0 ? { initialInputs: parsed.inputs } : {};
      }
      void opTracker
        .start(row.peer, pin.target, startOpts)
        .then((result) => {
          if (result !== null) {
            emitOutcome({ ok: true, op: 'start', peer: row.peer, result });
          }
        })
        .catch((error: unknown) => {
          const actionErr =
            error instanceof ActionError
              ? error
              : new ActionError(
                  'failed',
                  error instanceof Error ? error.message : String(error),
                  'unknown',
                );
          emitOutcome({ ok: false, op: 'start', peer: row.peer, error: actionErr });
        });
    };

    const createRow = (peerName: string): PeerRowDom => {
      const note = h('small', { id: `vsil-peer-note-${++peerNoteIds}`, class: 'vsil-note' });
      const nameEl = h('span', { class: 'vsil-peer-name' }, peerName);
      const stateEl = h('span', { class: 'vsil-peer-state' });
      const button = h(
        'button',
        {
          type: 'button',
          class: 'vsil-peer-toggle',
          'aria-describedby': note.id,
        },
        this.text('label-start', uiText('start')),
      );
      const modeSelect = h(
        'select',
        {
          class: 'vsil-peer-mode',
          'aria-label': `Restart input mode for ${peerName}`,
        },
        new Option(uiText('peer-mode-reset'), 'reset'),
        new Option(uiText('peer-mode-keep'), 'keep'),
        new Option(uiText('peer-mode-explicit'), 'explicit'),
      );
      const explicitInput = h('input', {
        type: 'text',
        class: 'vsil-peer-inputs',
        placeholder: 'var=value',
        'aria-label': `Initial inputs for ${peerName}`,
      });
      const savedMode = peerModes.get(peerName) ?? 'reset';
      modeSelect.value = savedMode;
      explicitInput.value = peerExplicitTexts.get(peerName) ?? '';
      explicitInput.hidden = savedMode !== 'explicit';

      const li = h(
        'li',
        { class: 'vsil-peer-row', 'data-peer': peerName },
        nameEl,
        ' ',
        stateEl,
        ' ',
        button,
        ' ',
        modeSelect,
        ' ',
        explicitInput,
        ' ',
        note,
      );

      const row: PeerRowDom = {
        peer: peerName,
        li,
        stateEl,
        button,
        modeSelect,
        explicitInput,
        note,
        unbindPin: () => undefined,
        localError: peerLocalErrors.get(peerName) ?? null,
      };
      modeSelect.addEventListener('change', () => {
        peerModes.set(peerName, modeSelect.value as RestartInputMode);
        peerLocalErrors.delete(peerName);
        row.localError = null;
        explicitInput.hidden = modeSelect.value !== 'explicit';
        render();
      });
      explicitInput.addEventListener('input', () => {
        peerExplicitTexts.set(peerName, explicitInput.value);
        if (row.localError !== null || peerLocalErrors.has(peerName)) {
          peerLocalErrors.delete(peerName);
          row.localError = null;
          render();
        }
      });
      const unbindPin = bindPinnedPeerToggleButton({
        button,
        root,
        tracker: pinTracker,
        alive,
        peer: peerName,
        currentOp: () => currentOpFor(peerName),
        onCommit: (pin) => invokePin(row, pin),
      });
      (row as { unbindPin: () => void }).unbindPin = unbindPin;
      return row;
    };

    const render = (): void => {
      if (!alive()) return;
      checkRunBoundary();
      const peers = peerMap();
      const session = low?.session.session.get();
      const { hasCheck, checkByName, participantByName } = sessionMaps(session);
      const names = collectPeerNames(
        filterPeer,
        opTracker,
        peers,
        session,
        checkByName,
        participantByName,
        hasCheck,
      );
      const blocked = globalBlockReason();

      // Prune rows no longer in the list.
      const keep = new Set(names);
      for (const [name, row] of [...rows]) {
        if (!keep.has(name)) {
          row.unbindPin();
          row.li.remove();
          rows.delete(name);
        }
      }

      // Add/order rows cleanly.
      for (const name of names) {
        let row = rows.get(name);
        if (!row) {
          row = createRow(name);
          rows.set(name, row);
          list.append(row.li);
        }
        const entry = peers.get(name);
        const connected = entry?.connected === true;
        const launchingBeforeLive = isLaunchingBeforeLive(name);
        const controllable = isPeerControllable(
          name,
          peers,
          checkByName,
          participantByName,
          hasCheck,
        );
        const opState = opTracker.get(name);
        const op = currentOpFor(name);
        const canAct = op !== null;

        row.li.dataset['state'] = connected
          ? 'connected'
          : launchingBeforeLive
            ? 'starting'
            : 'stopped';
        row.li.dataset['op'] = opState.phase;
        row.stateEl.textContent =
          launchingBeforeLive && opState.phase === 'idle'
            ? uiText('peer-starting')
            : phaseStatusText(connected, opState.phase);
        row.button.textContent = connected
          ? this.text('label-stop', uiText('stop'))
          : this.text('label-start', uiText('start'));
        row.button.dataset['action'] = !controllable
          ? 'none'
          : connected
            ? hasValidStopTarget(entry)
              ? 'stop'
              : 'none'
            : launchingBeforeLive
              ? 'none'
              : 'start';
        row.button.disabled = !canAct;
        row.button.setAttribute('aria-disabled', String(!canAct));

        // Update mode option labels on uiText change.
        if (row.modeSelect.options.length === 3) {
          row.modeSelect.options[0]!.textContent = uiText('peer-mode-reset');
          row.modeSelect.options[1]!.textContent = uiText('peer-mode-keep');
          row.modeSelect.options[2]!.textContent = uiText('peer-mode-explicit');
        }
        const disableInputs =
          !controllable || connected || launchingBeforeLive || blocked !== null || opState.busy;
        row.modeSelect.disabled = disableInputs;
        row.explicitInput.disabled = disableInputs;
        row.explicitInput.hidden = row.modeSelect.value !== 'explicit';

        let noteText = '';
        let suppressed = false;
        if (row.localError !== null) {
          noteText = row.localError;
        } else if (opState.problem !== null) {
          const text = reasonText({
            code: opState.problem.code,
            message: opState.problem.message,
          });
          noteText = opState.problem.outcome === 'unknown' ? `Outcome unknown: ${text}` : text;
          suppressed = this.#isSuppressed(opState.problem.code, false);
        } else if (blocked !== null) {
          noteText = reasonText(blocked);
          suppressed = this.#isSuppressed(blocked.code, true);
        }
        row.note.textContent = noteText;
        row.note.hidden = noteText === '' || suppressed;
      }

      emptyNote.textContent = uiText('no-peers');
      emptyNote.hidden = names.length > 0;
      setData(this, 'count', String(names.length));
      setData(this, 'reason', blocked ? blocked.code : null);
      pinTracker.notify();
    };

    this.#render = render;
    this.own(() => {
      this.#render = undefined;
    });
    this.own(watch(client.status, render));
    this.own(watch(client.controls, render));
    this.own(watch(client.scenario, render));
    if (client.peers) this.own(watch(client.peers, render));
    if (low?.variables.state) this.own(low.variables.state.subscribe(render));
    if (low?.session.session) this.own(low.session.session.subscribe(render));
    if (typeof low?.session.onMessages === 'function') {
      this.own(
        low.session.onMessages((batch) => {
          if (!alive()) return;
          const activeRunId = low.session.session.get()?.id ?? null;
          let sawLaunching = false;
          for (const msg of batch) {
            if (
              msg.type === 'event' &&
              (activeRunId === null || msg.run_id === activeRunId) &&
              msg.event.event === 'participant'
            ) {
              const state =
                msg.event.state === 'started'
                  ? 'started'
                  : msg.event.state === 'joined'
                    ? 'joined'
                    : null;
              if (state !== null) {
                if (state === 'started' || transientLaunching.get(msg.event.name) !== 'started') {
                  transientLaunching.set(msg.event.name, state);
                }
                sawLaunching = true;
              }
            }
          }
          if (!sawLaunching) return;
          try {
            pinTracker.notify();
          } finally {
            transientLaunching.clear();
          }
        }),
      );
    }
    this.own(opTracker.subscribe(render));
    this.own(onReasonTextChange(render));
    this.own(onUiTextChange(render));
    this.own(() => {
      for (const row of rows.values()) row.unbindPin();
      rows.clear();
      peerModes.clear();
      peerExplicitTexts.clear();
      peerLocalErrors.clear();
      setData(this, 'count', null);
      setData(this, 'reason', null);
    });
    render();
  }
}
