// The `<vsil-peer-controls>` custom element: individual mid-run participant Start/Stop toggle with
// press-time target pinning, single-slot in-flight spam suppression, restart input mode selection
// (`reset` / `keep` / `explicit`), and scenario-running restriction (keeping global Stop independent).
import { tryGetLowClient } from '../front-low';
import { ActionError, watch, type Front, type PeerStartOptions, type RunTarget } from '../index';
import { runOutcome } from '../low';
import {
  createPeerControlView,
  createPeerOpTracker,
  parseExplicitInitialInputs,
  type PeerControlStatusKind,
  type PeerOpPhase,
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

function rowStatusText(state: PeerControlStatusKind, phase: PeerOpPhase): string {
  if (phase === 'starting') return uiText('peer-starting');
  if (phase === 'stopping') return uiText('peer-stopping');
  switch (state) {
    case 'offline':
      return uiText('peer-offline');
    case 'connected':
      return uiText('peer-connected');
    case 'launching':
      return uiText('peer-starting');
    case 'stopped':
    case 'uncontrollable':
      return uiText('peer-stopped');
  }
}

function rowDatasetState(state: PeerControlStatusKind): string {
  switch (state) {
    case 'connected':
      return 'connected';
    case 'launching':
      return 'starting';
    case 'offline':
      return 'offline';
    case 'stopped':
    case 'uncontrollable':
      return 'stopped';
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
    const view = createPeerControlView(client, { tracker: opTracker, filterPeer });
    this.own(pinTracker.stop);
    this.own(() => view.close());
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
    const lastLaunchEpochs = new Map<string, number>();
    const transientInvalidated = new Set<string>();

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

    const checkRunBoundary = (): boolean => {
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
      return runChanged;
    };

    const emitOutcome = (detail: PeerControlOutcome): void => {
      if (!alive() || !this.isConnected) return;
      this.dispatchEvent(
        new CustomEvent('vsil-peer-result', { detail, bubbles: true, composed: true }),
      );
    };

    const currentOpFor = (peerName: string): 'start' | 'stop' | null => {
      if (transientInvalidated.has(peerName)) return null;
      return view.state.get().peer(peerName).action;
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
      const snap = view.state.get();
      const blocked = snap.blocked;

      // Prune rows no longer in the list.
      const keep = new Set(snap.peers.map((r) => r.name));
      for (const [name, row] of [...rows]) {
        if (!keep.has(name)) {
          row.unbindPin();
          row.li.remove();
          rows.delete(name);
        }
      }

      // Add/order rows cleanly.
      for (const rowView of snap.peers) {
        const { name, controllable, connected, launching, state, action, canAct, op } = rowView;
        const prevLaunchEpoch = lastLaunchEpochs.get(name);
        if (prevLaunchEpoch !== undefined && prevLaunchEpoch !== rowView.launchEpoch) {
          transientInvalidated.add(name);
        }
        lastLaunchEpochs.set(name, rowView.launchEpoch);
        let row = rows.get(name);
        if (!row) {
          row = createRow(name);
          rows.set(name, row);
          list.append(row.li);
        }

        row.li.dataset['state'] = rowDatasetState(state);
        row.li.dataset['op'] = op.phase;
        row.stateEl.textContent = rowStatusText(state, op.phase);
        row.button.textContent = connected
          ? this.text('label-stop', uiText('stop'))
          : this.text('label-start', uiText('start'));
        row.button.dataset['action'] = action ?? 'none';
        row.button.disabled = !canAct;
        row.button.setAttribute('aria-disabled', String(!canAct));

        // Update mode option labels on uiText change.
        if (row.modeSelect.options.length === 3) {
          row.modeSelect.options[0]!.textContent = uiText('peer-mode-reset');
          row.modeSelect.options[1]!.textContent = uiText('peer-mode-keep');
          row.modeSelect.options[2]!.textContent = uiText('peer-mode-explicit');
        }
        const disableInputs =
          !controllable || connected || launching || blocked !== null || op.busy;
        row.modeSelect.disabled = disableInputs;
        row.explicitInput.disabled = disableInputs;
        row.explicitInput.hidden = row.modeSelect.value !== 'explicit';

        let noteText = '';
        let suppressed = false;
        if (row.localError !== null) {
          noteText = row.localError;
        } else if (op.problem !== null) {
          const text = reasonText({
            code: op.problem.code,
            message: op.problem.message,
          });
          noteText = op.problem.outcome === 'unknown' ? `Outcome unknown: ${text}` : text;
          suppressed = this.#isSuppressed(op.problem.code, false);
        } else if (blocked !== null) {
          noteText = reasonText(blocked);
          suppressed = this.#isSuppressed(blocked.code, true);
        }
        row.note.textContent = noteText;
        row.note.hidden = noteText === '' || suppressed;
      }

      emptyNote.textContent = uiText('no-peers');
      emptyNote.hidden = snap.peers.length > 0;
      setData(this, 'count', String(snap.peers.length));
      setData(this, 'reason', blocked ? blocked.code : null);
      try {
        pinTracker.notify();
      } finally {
        transientInvalidated.clear();
      }
    };

    const onRunBoundarySource = (): void => {
      if (!alive()) return;
      if (checkRunBoundary()) render();
    };

    this.#render = render;
    this.own(() => {
      this.#render = undefined;
    });
    this.own(view.state.subscribe(render));
    this.own(watch(client.status, onRunBoundarySource));
    if (low?.session.session) this.own(low.session.session.subscribe(onRunBoundarySource));
    this.own(onReasonTextChange(render));
    this.own(onUiTextChange(render));
    this.own(() => {
      for (const row of rows.values()) row.unbindPin();
      rows.clear();
      peerModes.clear();
      peerExplicitTexts.clear();
      peerLocalErrors.clear();
      lastLaunchEpochs.clear();
      transientInvalidated.clear();
      setData(this, 'count', null);
      setData(this, 'reason', null);
    });
    render();
  }
}
