// The parts of connecting a network outside the simulation: choose where a network of the next run is connected, and
// show the networks that the run connected. They have no rules: the sentences are the launcher's, the bridges' and the
// GUI server's, and whether a target can be chosen is the launcher's `usable`.
import { onUiTextChange, uiText } from './ui-text';
import {
  hasConnectTarget,
  reconcileConnectChoice,
  selectConnectChoice,
  stepConnectLink,
} from '../front-low';
import { watch } from '../index';
import type {
  CheckResult,
  ConnectEntry,
  ConnectTarget,
  EthernetConnect,
  Finding,
  Front,
  Intent,
  Outside,
  XlExpectation,
} from '../index';
import { Part, DraftPart, h, setData } from './part';

let ids = 0;

/** The code of an ActionError (else `error`). */
const codeOf = (error: unknown): string => {
  const code: unknown = Reflect.get(Object(error), 'code');
  return typeof code === 'string' && code !== '' ? code : 'error';
};
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The words of the first choice: the network stays on SIL Kit only. */
const noneText = () => uiText('sil-kit-only');

const prefixed = (finding: Finding, prefixes: readonly string[]) =>
  prefixes.some((prefix) => finding.code.startsWith(prefix));

/** How long the part lets the draft settle before it checks it (ms): a run of changes is checked once. */
const CHECK_DELAY_MS = 200;

/** Keys that step through options on a focused closed `<select>` (or open it on macOS). */
const NAVIGATION_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageDown',
  'PageUp',
]);

/** Whether the native `<select>` picker is open, or `null` when CSS `:open` is unsupported. */
const pickerOpen = (select: HTMLSelectElement): boolean | null => {
  try {
    return select.matches(':open');
  } catch {
    return null;
  }
};

const keyOf = (intent: Intent, file: string | null) => JSON.stringify([file, intent]);

/**
 * The lines of a check that are about connecting `network`: its own `connect-*` and `outside-*` findings; the
 * `connect-*` findings of the other networks that `intent` connects, after their name (a finding about two networks
 * names one of them); and, when the check says that this network makes the run keep real time (`time_lock.because`),
 * the `outside-*` findings of the whole run.
 */
function findingsFor(
  result: CheckResult,
  intent: Intent,
  network: string,
): { text: string; finding: Finding }[] {
  const lock: unknown = result.raw?.['time_lock'];
  const because: unknown =
    typeof lock === 'object' && lock !== null ? Reflect.get(lock, 'because') : null;
  const locks = Array.isArray(because) && because.includes(network);
  const others = new Set(
    Object.entries(intent.connect ?? {})
      .filter(([name, target]) => name !== network && hasConnectTarget(target))
      .map(([name]) => name),
  );
  const lines: { text: string; finding: Finding }[] = [];
  for (const finding of result.findings) {
    if (finding.network === network && prefixed(finding, ['connect-', 'outside-'])) {
      lines.push({ text: finding.message, finding });
    } else if (
      finding.network !== null &&
      others.has(finding.network) &&
      prefixed(finding, ['connect-'])
    ) {
      lines.push({ text: `${finding.network}: ${finding.message}`, finding });
    } else if (locks && finding.network === null && prefixed(finding, ['outside-'])) {
      lines.push({ text: finding.message, finding });
    }
  }
  return lines;
}

/** The text of a target: its label, then its detail and, for one that cannot be used, the reason. */
function targetText(target: ConnectTarget): string {
  const about = [target.detail, target.usable ? '' : (target.reason ?? '')].filter((t) => t !== '');
  return about.length > 0 ? `${target.label} — ${about.join('; ')}` : target.label;
}

/**
 * `<vsil-connect network="N">`: where network N of the next run is connected outside the simulation. The first choice
 * is SIL Kit only (`none`). The list of the GUI server's computer is asked for once per open interaction (opening the
 * picker by pointer or key, or starting closed-select keyboard navigation; closing never re-fetches, and reopening
 * fetches fresh candidates). Writes through `LaunchDraft.setConnect(network, value)` and NEVER clears `connect` on
 * DOM disconnect (preserving draft state across DOM detach/reattach and moves; file switches invalidate `connect`
 * atomically inside `LaunchDraft`).
 */
export class VsilConnectElement extends DraftPart {
  static override observedAttributes = ['network', 'file', 'network-kind'];

  get network(): string {
    return this.getAttribute('network') ?? '';
  }
  set network(value: string | null) {
    this.reflectNonEmpty('network', value);
  }

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  get networkKind(): 'can' | 'ethernet' | null {
    const kind = this.getAttribute('network-kind');
    return kind === 'can' || kind === 'ethernet' ? kind : null;
  }
  set networkKind(value: 'can' | 'ethernet' | null) {
    this.reflectNonEmpty('network-kind', value);
  }

  constructor() {
    super();
    this.upgrade('draft', 'network', 'file', 'networkKind');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const explicitFile = this.getAttribute('file') || null;
    const { draft, frontMismatch } = this.resolveDraft(client, this.draft, { explicitFile });
    const network = this.getAttribute('network');
    if (!network) {
      throw new Error(
        `<${this.localName}> needs the attribute network="<name>" (a can or ethernet network of the configuration file)`,
      );
    }
    const ethernet = this.networkKind === 'ethernet';
    const empty = () => new Option(ethernet ? uiText('nic-none') : noneText(), 'none');
    const warning = h('p', {
      id: `vsil-connect-warning-${++ids}`,
      class: 'vsil-nic-warning',
      role: 'status',
    });
    warning.hidden = true;
    const notes = h('ul', { id: `vsil-connect-notes-${ids}`, class: 'vsil-why' });
    const findings = h('ul', { id: `vsil-connect-findings-${ids}`, class: 'vsil-findings' });

    const makePicker = (side: keyof EthernetConnect | null) => {
      const select = h('select', {}, empty());
      const describedBy = [notes.id, findings.id];
      const label = side ? h('label', { for: `vsil-connect-${side}-${ids}` }) : null;
      if (side && label) {
        setData(select, 'nic', side);
        select.id = label.htmlFor;
        describedBy.push(warning.id);
        root.append(h('div', { class: 'vsil-nic-choice' }, label, select));
      } else {
        select.setAttribute('aria-label', network);
        root.append(select);
      }
      select.setAttribute('aria-describedby', describedBy.join(' '));
      return {
        side,
        select,
        label,
        offered: new Map<string, ConnectTarget>(),
        ambiguous: new Set<string>(),
        written: null as HTMLOptionElement | null,
      };
    };
    const pickers = ethernet ? [makePicker('physical'), makePicker('virtual')] : [makePicker(null)];
    root.append(warning, notes, findings);
    setData(this, 'network', network);

    if (frontMismatch) {
      for (const { select, side, label } of pickers) {
        select.disabled = true;
        if (label && side)
          label.textContent = uiText(side === 'physical' ? 'physical-nic' : 'virtual-nic');
      }
      setData(this, 'chosen', 'none');
      setData(this, 'reason', 'client-mismatch');
      this.own(() => {
        setData(this, 'network', null);
        setData(this, 'chosen', null);
        setData(this, 'reverted', null);
        setData(this, 'error', null);
        setData(this, 'reason', null);
      });
      return;
    }

    const activeFile = () => draft.get().file;
    const selection = () => {
      const connect = draft.get().selection.connect;
      return Object.hasOwn(connect, network) ? connect[network] : undefined;
    };
    const nics = (): EthernetConnect => {
      const value = selection();
      if (typeof value !== 'string') return value ?? {};
      if (value === 'none') return {};
      // tap: is the explicit legacy backend, not a convention for NIC names.
      return value.startsWith('tap:') ? { virtual: value } : { physical: value };
    };
    const chosen = (side: keyof EthernetConnect | null) => {
      if (side) return nics()[side] ?? 'none';
      const value = selection();
      return typeof value === 'string' ? value : 'none';
    };
    const pinnedExpectXl = (): XlExpectation | null => {
      const pins = draft.get().selection.expect_xl;
      return Object.hasOwn(pins, network) ? pins[network]! : null;
    };
    const say = (list: HTMLElement, lines: readonly string[]) =>
      list.replaceChildren(...lines.map((line) => h('li', {}, line)));

    let listNotes: string[] = [];
    let reverted: string[] = [];
    const sayNotes = () => say(notes, [...listNotes, ...reverted]);

    const write = (
      side: keyof EthernetConnect | null,
      value: string,
      expectXl?: XlExpectation | null,
    ) => {
      if (!side) {
        draft.setConnect(
          network,
          value,
          expectXl !== undefined ? { expect_xl: expectXl } : undefined,
        );
        return;
      }
      const next = { ...nics() };
      if (value === 'none') delete next[side];
      else next[side] = value;
      draft.setConnect(network, next);
    };

    const otherTarget = (side: keyof EthernetConnect | null) =>
      side ? chosen(side === 'physical' ? 'virtual' : 'physical') : 'none';

    const show = () => {
      const selected = nics();
      for (const picker of pickers) {
        const { select, side, offered, ambiguous } = picker;
        const value = chosen(side);
        if (picker.written && picker.written.value !== value) {
          picker.written.remove();
          picker.written = null;
        }
        if (![...select.options].some((option) => option.value === value)) {
          picker.written = new Option(value, value);
          select.add(picker.written);
        }
        for (const option of select.options) {
          if (option.value === 'none') continue;
          const entry = offered.get(option.value);
          option.disabled =
            !entry?.usable ||
            (entry.backend === 'xl' && !entry.xl) ||
            ambiguous.has(option.value) ||
            (option.value !== value && option.value === otherTarget(side));
        }
        select.value = value;
      }
      setData(
        this,
        'chosen',
        ethernet ? (selected.physical ?? selected.virtual ?? 'none') : chosen(null),
      );
      if (!ethernet) return;

      const backend = selected.physical
        ? pickers[0]?.offered.get(selected.physical)?.backend
        : null;
      const warningKey =
        selected.physical && selected.virtual
          ? 'dual-nic-routes'
          : selected.physical && backend !== 'packet' && !selected.physical.startsWith('packet:')
            ? 'windows-shared-nic'
            : null;
      warning.hidden = warningKey === null;
      const warningText = warningKey ? uiText(warningKey) : '';
      if (warning.textContent !== warningText) warning.textContent = warningText;
    };

    const resetPicker = (picker: (typeof pickers)[number]) => {
      picker.select.replaceChildren(empty());
      picker.written = null;
      picker.offered.clear();
      picker.ambiguous.clear();
    };

    /** The user has opened the choice: a refused check may list the network again (once). */
    let opened = false;
    let relisted = false;
    let listSeq = 0;
    let listing: Promise<boolean> | null = null;
    let listAbort: AbortController | null = null;

    const abortList = () => {
      const prev = listAbort;
      listAbort = null;
      prev?.abort();
    };

    const list = (): Promise<boolean> => {
      if (listing) return listing; // one list at a time: a press and the keys that follow ask once
      const requestedFile = activeFile();
      if (requestedFile === null) return Promise.resolve(false);
      const seq = ++listSeq;
      abortList();
      const ac = new AbortController();
      listAbort = ac;
      for (const { select } of pickers) select.setAttribute('aria-busy', 'true');
      const current = client
        .connections({ network }, { file: requestedFile, signal: ac.signal })
        .then(
          (entries) => {
            if (
              !alive() ||
              seq !== listSeq ||
              ac.signal.aborted ||
              activeFile() !== requestedFile
            ) {
              return false;
            }
            setData(this, 'error', null);
            fill(entries);
            return true;
          },
          (error: unknown) => {
            if (
              !alive() ||
              seq !== listSeq ||
              ac.signal.aborted ||
              activeFile() !== requestedFile
            ) {
              return false;
            }
            setData(this, 'error', codeOf(error));
            listNotes = [messageOf(error)];
            sayNotes();
            return false;
          },
        )
        .finally(() => {
          if (listing === current) listing = null;
          if (listAbort === ac) listAbort = null;
          if (seq === listSeq && listing === null) {
            for (const { select } of pickers) select.removeAttribute('aria-busy');
          }
        });
      if (alive() && seq === listSeq && !ac.signal.aborted && activeFile() === requestedFile) {
        listing = current;
      }
      return current;
    };

    const fill = (entries: readonly ConnectEntry[]) => {
      listNotes = entries.flatMap((entry) =>
        'error' in entry ? [entry.backend ? `${entry.backend}: ${entry.error}` : entry.error] : [],
      );
      const next = { ...nics() };
      let invalidLegacy = false;
      let firstReverted: string | null = null;
      const newReverts: string[] = [];
      for (const picker of pickers) {
        resetPicker(picker);
        const { select, side, offered, ambiguous } = picker;
        const targets = entries.filter((entry): entry is ConnectTarget => {
          if ('error' in entry) return false;
          if (!side || entry.backend === 'npcap') return true;
          return entry.backend === (side === 'physical' ? 'packet' : 'tap');
        });
        const groups = new Map<string, HTMLOptGroupElement>();
        for (const entry of targets) {
          if (offered.has(entry.value)) {
            ambiguous.add(entry.value);
            offered.delete(entry.value);
          } else if (!ambiguous.has(entry.value)) {
            offered.set(entry.value, entry);
          }
          const label = entry.backend ?? '';
          let group = groups.get(label);
          if (!group) {
            group = h('optgroup', { label });
            groups.set(label, group);
            select.append(group);
          }
          group.append(new Option(targetText(entry), entry.value));
        }
        const value = chosen(side);
        const fallback = side ? `cleared the ${side} NIC` : undefined;
        const decision = reconcileConnectChoice(
          value,
          side ? null : pinnedExpectXl(),
          targets,
          fallback,
        );
        if (decision.action === 'revert') {
          firstReverted ??= value;
          newReverts.push(decision.reason);
          if (side) delete next[side];
          else invalidLegacy = true;
        }
      }
      if (firstReverted !== null) {
        reverted = newReverts;
        setData(this, 'reverted', firstReverted);
        const previous = selection();
        // A stale legacy target is cleared as a legacy value. Only an edit creates a NIC selection.
        draft.setConnect(network, invalidLegacy || typeof previous === 'string' ? 'none' : next);
      }
      sayNotes();
      show();
    };

    let checks = 0;
    let checked: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The last check asked for: aborted when the draft changes, the choice goes back to none, or the part leaves. */
    let asking: AbortController | null = null;
    const stopAsking = () => {
      const prev = asking;
      asking = null;
      prev?.abort();
    };

    const renderFindingsFromCheck = (result: CheckResult, intent: Intent) => {
      findings.replaceChildren(
        ...findingsFor(result, intent, network).map(({ text, finding }) => {
          const item = h('li', {}, text);
          setData(item, 'severity', finding.severity);
          setData(item, 'code', finding.code);
          return item;
        }),
      );
    };

    const check = () => {
      if (draft.get().check.status === 'deferred') return;
      const target = draft.get().checkRequest;
      if (target === null) return;
      const asked = ++checks;
      checked = keyOf(target.intent, target.file);
      stopAsking();
      asking = new AbortController();
      const { signal } = asking;
      client.check(target.intent, { file: target.file, signal }).then(
        (result) => {
          if (!alive() || asked !== checks || signal.aborted) return;
          relisted = false;
          renderFindingsFromCheck(result, target.intent);
        },
        (error: unknown) => {
          // An abort is not a failure: the part has asked, or will ask, about the intent that replaced it.
          if (!alive() || asked !== checks || signal.aborted) return;
          checked = null; // the same intent is checked again at its next change
          say(findings, [messageOf(error)]);
          // The server's last list does not have the choice (the file changed, or no list was made). After the user
          // has opened the choice, list again once, and check again if the choice is still there.
          if (codeOf(error) !== 'target-not-listed' || !opened || relisted) return;
          relisted = true;
          const retry = list();
          const retrySeq = listSeq;
          void retry.then((listed) => {
            if (
              listed &&
              alive() &&
              asked === checks &&
              listSeq === retrySeq &&
              hasConnectTarget(selection())
            ) {
              check();
            }
          });
        },
      );
    };

    let observedFile: string | null = activeFile();

    /** Invalidates cached candidates, DOM options, and in-flight requests while preserving any draft choice. */
    const invalidateList = () => {
      listSeq++;
      listing = null;
      for (const { select } of pickers) select.removeAttribute('aria-busy');
      opened = false;
      relisted = false;
      for (const picker of pickers) resetPicker(picker);
      for (const reset of resetOpenSessions) reset();
      checks++;
      listNotes = [];
      setData(this, 'error', null);
      sayNotes();
      show();
      // Abort in-flight list and check after resetting local state.
      abortList();
      stopAsking();
    };

    /** Resets local DOM options/notes/findings and aborts in-flight requests when the draft's file changes. */
    const resetUiForFileChange = (nextFile: string | null) => {
      observedFile = nextFile;
      clearTimeout(timer);
      checked = null;
      reverted = [];
      setData(this, 'reverted', null);
      findings.replaceChildren();
      invalidateList();
    };

    const sync = () => {
      if (!alive()) return;
      const snap = draft.get();
      if (
        !snap.disposed &&
        snap.file !== null &&
        snap.scenarios.status === 'idle' &&
        !snap.selection.freeRun &&
        snap.selection.scenario !== null &&
        hasConnectTarget(selection())
      ) {
        void draft.reloadScenarios().catch(() => undefined);
        if (!alive() || draft.get() !== snap) return;
      }
      const nextFile = activeFile();
      if (nextFile !== observedFile) {
        resetUiForFileChange(nextFile);
        if (!alive() || activeFile() !== nextFile) return;
      }
      show();
      clearTimeout(timer);
      const target = snap.checkRequest;
      if (!hasConnectTarget(selection()) || target === null || snap.check.status === 'deferred') {
        checks++;
        stopAsking();
        checked = null;
        findings.replaceChildren();
        return;
      }
      const targetKey = keyOf(target.intent, target.file);
      if (snap.check.matchesCurrent && snap.check.result !== null) {
        checks++;
        stopAsking();
        checked = targetKey;
        relisted = false;
        renderFindingsFromCheck(snap.check.result, target.intent);
        return;
      }
      if (snap.checkMode === 'auto') {
        // The draft owns the check and reports stale listings without changing a NIC selection.
        checks++;
        stopAsking();
        if (snap.check.error !== null) say(findings, [snap.check.error.message]);
        return;
      }
      if (targetKey === checked) return;
      stopAsking();
      timer = setTimeout(check, CHECK_DELAY_MS);
    };

    const open = () => {
      if (!alive()) return;
      opened = true;
      void list();
    };
    const resetOpenSessions: (() => void)[] = [];
    for (const { side, select, offered, ambiguous } of pickers) {
      let openCheckTimer: ReturnType<typeof setTimeout> | undefined;
      /** Tracks an active closed-`<select>` keyboard session (arrow stepping / type-ahead). */
      let closedKeyListed = false;

      const clearOpenCheck = () => {
        clearTimeout(openCheckTimer);
        openCheckTimer = undefined;
      };
      const resetOpenSession = () => {
        clearOpenCheck();
        closedKeyListed = false;
      };

      resetOpenSessions.push(resetOpenSession);
      const scheduleOpenCheck = (fetchIfOpen: boolean) => {
        clearOpenCheck();
        openCheckTimer = setTimeout(() => {
          openCheckTimer = undefined;
          if (!alive() || pickerOpen(select) !== true) return;
          closedKeyListed = false;
          if (fetchIfOpen) open();
        }, 0);
      };

      select.addEventListener('pointerdown', (event) => {
        if (!alive() || (event instanceof PointerEvent && event.button !== 0)) return;
        if (pickerOpen(select) === null) {
          resetOpenSession();
          open();
          return;
        }
        scheduleOpenCheck(true);
      });
      select.addEventListener('blur', resetOpenSession);
      select.addEventListener('keydown', (event) => {
        if (!alive()) return;
        if (event.key === 'Escape') {
          resetOpenSession();
          return;
        }
        if (pickerOpen(select) === true || event.repeat || event.ctrlKey || event.metaKey) return;
        if (event.altKey) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            resetOpenSession();
            open();
          }
          return;
        }
        if (event.key === 'F4') {
          resetOpenSession();
          open();
          return;
        }
        if (event.key === ' ') {
          if (closedKeyListed) scheduleOpenCheck(true);
          else {
            resetOpenSession();
            open();
          }
          return;
        }
        if (event.key === 'Enter') {
          if (closedKeyListed) scheduleOpenCheck(false);
          else {
            resetOpenSession();
            open();
          }
          return;
        }
        if (NAVIGATION_KEYS.has(event.key) || event.key.length === 1) {
          if (closedKeyListed) return;
          closedKeyListed = true;
          open();
          scheduleOpenCheck(false);
        }
      });
      // Native <select> popups in Chromium swallow `keydown` for Escape, delivering only `keyup`.
      select.addEventListener('keyup', (event) => {
        if (event.key === 'Escape' || event.key === 'Enter') resetOpenSession();
      });
      select.addEventListener('change', () => {
        if (!alive()) return;
        const value = select.value;
        if (side && value !== 'none' && value === otherTarget(side)) {
          reverted = ['Choose a different NIC for each connection.'];
          setData(this, 'reverted', value);
          sayNotes();
          show();
          return;
        }
        const picked = selectConnectChoice(value, offered.get(value), {
          ambiguous: ambiguous.has(value),
          fallback: side ? `cleared the ${side} NIC` : undefined,
        });
        if ('revert' in picked) {
          reverted = [picked.revert];
          setData(this, 'reverted', value);
          relisted = false;
          sayNotes();
          write(side, 'none');
          if (alive()) show();
          return;
        }
        reverted = [];
        setData(this, 'reverted', null);
        relisted = false;
        sayNotes();
        write(side, picked.target, picked.expect_xl);
      });
    }

    // On disconnect/reconnect or server restart, invalidate cached candidates, DOM options, and
    // in-flight listing requests without clearing or auto-backfilling any pinned draft choice.
    const initialStatus = client.status.get();
    let linkCursor = {
      link: initialStatus.link,
      instance: initialStatus.target?.instance ?? null,
      initialConnecting: initialStatus.link === 'connecting',
    };
    this.own(
      client.status.subscribe((status) => {
        if (!alive()) return;
        const step = stepConnectLink(linkCursor, {
          link: status.link,
          instance: status.target?.instance ?? null,
        });
        linkCursor = step.cursor;
        if (step.invalidate) invalidateList();
      }),
    );

    this.own(draft.subscribe(sync));
    const updateLabels = () => {
      for (const { select, side, label } of pickers) {
        const noneOption = [...select.options].find((option) => option.value === 'none');
        if (noneOption) noneOption.textContent = empty().text;
        if (label && side)
          label.textContent = uiText(side === 'physical' ? 'physical-nic' : 'virtual-nic');
      }
      show();
    };
    this.own(onUiTextChange(updateLabels));
    updateLabels();
    // Keep the draft selections across DOM detach and reattach.
    this.own(() => {
      for (const reset of resetOpenSessions) reset();
      clearTimeout(timer);
      abortList();
      stopAsking();
      checks++;
      listSeq++;
      listing = null;
      for (const { select, offered, ambiguous } of pickers) {
        offered.clear();
        ambiguous.clear();
        select.removeAttribute('aria-busy');
      }
      setData(this, 'network', null);
      setData(this, 'chosen', null);
      setData(this, 'reverted', null);
      setData(this, 'error', null);
    });
    sync();
  }
}

const countText = (count: number | null) => (count === null ? '-' : String(count));

/** One row of `<vsil-outside>`: each field in a span of its own, in words (not only in colour). */
function row(outside: Outside): HTMLElement {
  if (outside.role === 'bridge') {
    const participant = outside.participant ?? outside.network;
    const hasDistinctNetwork = outside.network !== '' && outside.network !== participant;
    const locked = outside.time_locked !== false;
    const item = h(
      'li',
      {},
      h('span', { class: 'vsil-participant' }, participant),
      ' (',
      h('span', { class: 'vsil-role' }, uiText('bridge-role')),
      ')',
      hasDistinctNetwork ? ' → ' : '',
      hasDistinctNetwork ? h('span', { class: 'vsil-network' }, outside.network) : '',
      ': ',
      h(
        'span',
        { class: 'vsil-time-lock' },
        locked ? uiText('real-time-locked') : uiText('free-time-policy'),
      ),
    );
    setData(item, 'role', 'bridge');
    setData(item, 'participant', participant);
    setData(item, 'network', outside.network);
    setData(item, 'timeLocked', String(locked));
    return item;
  }
  const item = h(
    'li',
    {},
    h('span', { class: 'vsil-network' }, outside.network),
    ' → ',
    h(
      'span',
      { class: 'vsil-target' },
      outside.virtual_target
        ? [outside.target, outside.virtual_target]
            .filter((target) => target && target !== 'none')
            .join(', ')
        : (outside.target ?? '-'),
    ),
    ': ',
    h(
      'span',
      { class: 'vsil-link' },
      outside.link !== null
        ? `link ${outside.link}`
        : outside.bus !== null
          ? `bus ${outside.bus}`
          : '-',
    ),
    ', ',
    h('span', { class: 'vsil-condition' }, outside.condition),
    outside.reasons.length > 0
      ? h('span', { class: 'vsil-reasons' }, ` (${outside.reasons.join(', ')})`)
      : '',
    ', ',
    h(
      'span',
      { class: 'vsil-counts' },
      `to outside ${countText(outside.to_outside)}, from outside ${countText(outside.from_outside)}`,
    ),
    outside.nothing_received ? h('span', { class: 'vsil-nothing' }, ', nothing received') : '',
  );
  setData(item, 'network', outside.network);
  setData(item, 'condition', outside.condition);
  setData(item, 'nothingReceived', String(outside.nothing_received));
  return item;
}

/**
 * `<vsil-outside>`: the networks that the run connected outside (`client.outside`), plus any `role: bridge`
 * participants surfaced from `check.raw.time_lock.because`. Nothing is shown when there are none.
 */
export class VsilOutsideElement extends Part {
  protected draw(client: Front, root: HTMLElement): void {
    const rows = h('ul');
    root.append(rows);
    const render = (outside: readonly Outside[]) => {
      root.hidden = outside.length === 0;
      rows.replaceChildren(...outside.map(row));
    };
    this.own(watch(client.outside, render));
    this.own(onUiTextChange(() => render(client.outside.get())));
  }
}
