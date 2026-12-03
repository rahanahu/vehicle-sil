// The `<vsil-bus-gates>` custom element: thin DOM view adapter over `createBusGates()`.
// Watches `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}` and switches per-bus directional gates
// with one atomic multi-variable `POST /api/write` batch.
import { ActionError, BUS_GATE_MODES, WATCH_PERIODS_MS, createBusGates } from '../index';
import type { BusGateNetwork, BusGateTargetMode, BusGatesSnapshot, Front } from '../index';
import type { VsilWriteEventMap, WriteOutcome, WriteQueuedInfo } from './contracts';
import { Part, h, isQuietReason, setData } from './part';
import { reasonText } from './reasons';

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

const MODE_LABELS: Record<BusGateTargetMode, string> = {
  connected: 'Connected',
  'rx-cut': 'Cut RX (TX safe)',
  'tx-cut': 'Cut TX (RX-only)',
  disconnected: 'Disconnect',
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

    const rowMap = new Map<string, RowDom>();

    const controller = createBusGates(client, {
      peer: peerFilter,
      network: networkFilter,
      ...(periodMs !== undefined ? { periodMs } : {}),
      onWriteQueued: (info) => {
        const detail: WriteQueuedInfo = {
          session: info.session,
          seq: info.seq,
          peer: info.peer,
          name: info.name,
          value: info.mode,
        };
        this.#emitWriteEvent('vsil-write-queued', detail, alive);
      },
      onWriteResult: (outcome) => {
        const detail: WriteOutcome = outcome.ok
          ? {
              ok: true,
              session: outcome.session,
              seq: outcome.seq,
              peer: outcome.peer,
              name: outcome.name,
              value: outcome.mode,
              appliedAtMs: outcome.appliedAtMs,
              late: outcome.late,
            }
          : {
              ok: false,
              peer: outcome.peer,
              name: outcome.name,
              value: outcome.mode,
              error: outcome.error,
              ...(outcome.seq !== undefined ? { seq: outcome.seq } : {}),
            };
        this.#emitWriteEvent('vsil-write-result', detail, alive);
      },
    });

    const createRowDom = (key: string, gate: BusGateNetwork): RowDom => {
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
        'aria-label': `${gate.peer} ${gate.network} bus gate`,
      });
      const buttons = new Map<BusGateTargetMode, HTMLButtonElement>();
      const li = h(
        'li',
        { class: 'vsil-bus-row' },
        h(
          'span',
          { class: 'vsil-bus-label' },
          h('span', { class: 'vsil-peer' }, gate.peer),
          ' ',
          h('span', { class: 'vsil-network' }, gate.network),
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
      setData(li, 'peer', gate.peer);
      setData(li, 'network', gate.network);

      const rowDom: RowDom = {
        key,
        peer: gate.peer,
        network: gate.network,
        li,
        buttons,
        effective,
        overrideNote,
        note,
      };

      for (const mode of BUS_GATE_MODES) {
        const label = MODE_LABELS[mode];
        const btn = h(
          'button',
          {
            type: 'button',
            'data-mode': mode,
            'aria-label': `${label} — ${gate.peer} ${gate.network}`,
            'aria-pressed': 'false',
            'aria-disabled': 'true',
            'aria-describedby': note.id,
          },
          label,
        );
        btn.addEventListener('click', () => {
          if (btn.getAttribute('aria-disabled') === 'true') return;
          controller.selectMode(gate.peer, gate.network, mode);
        });
        buttons.set(mode, btn);
        group.append(btn);
      }

      return rowDom;
    };

    const render = (snapshot: BusGatesSnapshot): void => {
      if (!alive()) return;

      // Reconcile <li> nodes in place so updates to values/attributes never destroy a focused button.
      const keepKeys = new Set(snapshot.rows.map((r) => r.key));
      for (const [key, dom] of rowMap) {
        if (!keepKeys.has(key)) {
          dom.li.remove();
          rowMap.delete(key);
        }
      }

      snapshot.rows.forEach((row, index) => {
        let rowDom = rowMap.get(row.key);
        if (!rowDom) {
          rowDom = createRowDom(row.key, row.gate);
          rowMap.set(row.key, rowDom);
        }
        if (list.children[index] !== rowDom.li) {
          list.insertBefore(rowDom.li, list.children[index] ?? null);
        }

        const { state } = row;
        setData(rowDom.li, 'mode', state.mode);
        setData(rowDom.li, 'effectiveTx', effectiveData(state.effectiveTx));
        setData(rowDom.li, 'effectiveRx', effectiveData(state.effectiveRx));
        setData(rowDom.li, 'ecuDisconnected', String(state.overriddenByEcu));
        setData(rowDom.li, 'canWrite', String(row.canWrite));
        setData(rowDom.li, 'reason', row.blockReason ? row.blockReason.code : null);
        setData(rowDom.li, 'writeStatus', row.writeStatusKind);

        rowDom.effective.textContent = `TX ${effectiveText(state.effectiveTx)}, RX ${effectiveText(state.effectiveRx)}`;
        rowDom.overrideNote.hidden = !state.overriddenByEcu;

        const noteText = row.writeProblem
          ? reasonText(row.writeProblem)
          : row.blockReason
            ? reasonText(row.blockReason)
            : row.busy || row.queuedCount > 0
              ? 'writing…'
              : '';
        rowDom.note.textContent = noteText;
        rowDom.note.hidden =
          noteText === '' ||
          (row.writeProblem === null &&
            row.blockReason !== null &&
            isQuietReason(row.blockReason.code));

        const describedBy = state.overriddenByEcu
          ? `${rowDom.overrideNote.id} ${rowDom.note.id}`
          : rowDom.note.id;

        for (const [mode, btn] of rowDom.buttons) {
          btn.setAttribute('aria-pressed', String(row.pressedMode === mode));
          btn.setAttribute('aria-disabled', String(row.disabled));
          btn.setAttribute('aria-describedby', describedBy);
        }
      });

      list.hidden = snapshot.rows.length === 0;
      const showEmpty = snapshot.live && snapshot.rows.length === 0;
      emptyNote.textContent = showEmpty ? 'No matching bus gates' : '';
      emptyNote.hidden = !showEmpty;

      setData(this, 'empty', String(snapshot.rows.length === 0));
      setData(this, 'canWrite', String(snapshot.canWrite));
      setData(this, 'writeStatus', snapshot.writeStatus);
    };

    const stopState = controller.state.subscribe(render);
    const stopStatus = client.status.subscribe(() => render(controller.state.get()));
    this.own(() => {
      stopStatus();
      stopState();
      controller.close();
      rowMap.clear();
      setData(this, 'empty', null);
      setData(this, 'canWrite', null);
      setData(this, 'writeStatus', null);
    });

    render(controller.state.get());
  }
}
