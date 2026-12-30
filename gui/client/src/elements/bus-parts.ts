// The `<vsil-bus-gates>` custom element: thin DOM projection over `createBusGates()` from `../ui`.
// Preserves keyboard focus across live updates, press-time target pinning, and `vsil-write-queued` /
// `vsil-write-result` custom events while delegating watch, boundary, and batch-write state to the SDK.
import { ActionError } from '../index';
import { WATCH_PERIODS_MS } from '../low';
import {
  BUS_GATE_MODES,
  createBusGates,
  type BusGateRowState,
  type BusGateTargetMode,
  type BusGatesSnapshot,
} from '../ui';
import type { Front } from '../index';
import type { VsilWriteEventMap, WriteOutcome, WriteQueuedInfo } from './contracts';
import { Part, h, isQuietReason, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import { bindPinnedWriteButton, createStatusPinTracker } from './target-pin';
import { onUiTextChange, uiText } from './ui-text';

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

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

function effectiveText(value: boolean | null): string {
  return value === null ? '-' : value ? 'on' : 'off';
}

function effectiveData(value: boolean | null): string {
  return value === null ? 'unknown' : String(value);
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

    const controller = createBusGates(client, {
      peer: peerFilter,
      network: networkFilter,
      periodMs,
      onWriteQueued: (detail) => {
        const queuedDetail: WriteQueuedInfo = {
          run_id: detail.run_id,
          seq: detail.seq,
          peer: detail.peer,
          name: detail.name,
          value: detail.mode,
        };
        this.#emitWriteEvent('vsil-write-queued', queuedDetail, alive);
      },
      onWriteResult: (detail) => {
        const outcome: WriteOutcome = detail.ok
          ? {
              ok: true,
              run_id: detail.run_id,
              seq: detail.seq,
              peer: detail.peer,
              name: detail.name,
              value: detail.mode,
              applied_at_ms: detail.applied_at_ms,
              late: detail.late,
            }
          : {
              ok: false,
              peer: detail.peer,
              name: detail.name,
              value: detail.mode,
              error: detail.error,
              phase: detail.phase,
              ...(detail.seq !== undefined ? { seq: detail.seq } : {}),
            };
        this.#emitWriteEvent('vsil-write-result', outcome, alive);
      },
    });

    const rowMap = new Map<string, RowDom>();

    const createRowDom = (row: BusGateRowState): RowDom => {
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
        'aria-label': `${row.gate.peer} ${row.gate.network} bus gate`,
      });
      const buttons = new Map<BusGateTargetMode, HTMLButtonElement>();
      const li = h(
        'li',
        { class: 'vsil-bus-row' },
        h(
          'span',
          { class: 'vsil-bus-label' },
          h('span', { class: 'vsil-peer' }, row.gate.peer),
          ' ',
          h('span', { class: 'vsil-network' }, row.gate.network),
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
      setData(li, 'peer', row.gate.peer);
      setData(li, 'network', row.gate.network);

      const rowDom: RowDom = {
        key: row.key,
        peer: row.gate.peer,
        network: row.gate.network,
        li,
        buttons,
        unbindPins: [],
        effective,
        overrideNote,
        note,
      };

      for (const mode of BUS_GATE_MODES) {
        const label = modeLabel(mode);
        const btn = h(
          'button',
          {
            type: 'button',
            'data-mode': mode,
            'aria-label': `${label} — ${row.gate.peer} ${row.gate.network}`,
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
            peer: row.gate.peer,
            captureExtra: () => controller.captureTarget(row.gate.peer),
            isExtraValid: (busPin) => controller.isTargetCurrent(busPin),
            onInvoke: (_target, _runPin, _peerTarget, busPin) => {
              if (!alive() || btn.getAttribute('aria-disabled') === 'true') return;
              controller.selectMode(row.gate.peer, row.gate.network, mode, { pin: busPin });
            },
          }),
        );
        buttons.set(mode, btn);
        group.append(btn);
      }

      return rowDom;
    };

    const render = (snap: BusGatesSnapshot = controller.state.get()): void => {
      if (!alive()) return;
      const keepKeys = new Set(snap.rows.map((r) => r.key));
      for (const [key, dom] of rowMap) {
        if (!keepKeys.has(key)) {
          for (const stopPin of dom.unbindPins) stopPin();
          dom.unbindPins.length = 0;
          dom.li.remove();
          rowMap.delete(key);
        }
      }

      snap.rows.forEach((row, index) => {
        let rowDom = rowMap.get(row.key);
        if (!rowDom) {
          rowDom = createRowDom(row);
          rowMap.set(row.key, rowDom);
        }
        if (list.children[index] !== rowDom.li) {
          list.insertBefore(rowDom.li, list.children[index] ?? null);
        }

        setData(rowDom.li, 'mode', row.state.mode);
        setData(rowDom.li, 'effectiveTx', effectiveData(row.state.effectiveTx));
        setData(rowDom.li, 'effectiveRx', effectiveData(row.state.effectiveRx));
        setData(rowDom.li, 'ecuDisconnected', String(row.state.overriddenByEcu));
        setData(rowDom.li, 'canWrite', String(row.canWrite));
        setData(rowDom.li, 'reason', row.blockReason ? row.blockReason.code : null);
        setData(rowDom.li, 'writeStatus', row.writePhase);

        rowDom.effective.textContent = `TX ${effectiveText(row.state.effectiveTx)}, RX ${effectiveText(row.state.effectiveRx)}`;
        rowDom.overrideNote.hidden = !row.state.overriddenByEcu;

        const noteText = row.problem
          ? reasonText(row.problem)
          : row.blockReason
            ? reasonText(row.blockReason)
            : row.busy || row.queuedCount > 0
              ? uiText('writing')
              : '';
        rowDom.note.textContent = noteText;
        rowDom.note.hidden =
          noteText === '' ||
          (row.problem === null && row.blockReason !== null && isQuietReason(row.blockReason.code));

        const describedBy = row.state.overriddenByEcu
          ? `${rowDom.overrideNote.id} ${rowDom.note.id}`
          : rowDom.note.id;

        for (const [mode, btn] of rowDom.buttons) {
          const label = modeLabel(mode);
          btn.textContent = label;
          btn.setAttribute('aria-label', `${label} — ${row.gate.peer} ${row.gate.network}`);
          btn.setAttribute('aria-pressed', String(row.pressedMode === mode));
          btn.setAttribute('aria-disabled', String(row.disabled));
          btn.setAttribute('aria-describedby', describedBy);
        }
      });

      list.hidden = snap.rows.length === 0;
      const showEmpty = snap.live && snap.rows.length === 0;
      emptyNote.textContent = showEmpty ? uiText('no-bus-gates') : '';
      emptyNote.hidden = !showEmpty;

      setData(this, 'empty', String(snap.rows.length === 0));
      setData(this, 'canWrite', String(snap.canWrite));
      setData(this, 'writeStatus', snap.writePhase);
    };

    this.own(() => {
      controller.close();
      for (const dom of rowMap.values()) {
        for (const stopPin of dom.unbindPins) stopPin();
        dom.unbindPins.length = 0;
      }
      rowMap.clear();
      setData(this, 'empty', null);
      setData(this, 'canWrite', null);
      setData(this, 'writeStatus', null);
    });

    this.own(
      controller.state.subscribe((snap) => {
        tracker.notify();
        render(snap);
      }),
    );
    this.own(onReasonTextChange(() => render()));
    this.own(onUiTextChange(() => render()));
    render();
  }
}
