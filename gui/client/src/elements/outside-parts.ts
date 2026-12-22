// The parts of connecting a network outside the simulation: choose where a network of the next run is connected, and
// show the networks that the run connected. They have no rules: the sentences are the launcher's, the bridges' and the
// GUI server's, and whether a target can be chosen is the launcher's `usable`.
import { onUiTextChange, uiText } from './ui-text';
import { watch } from '../index';
import type {
  CheckResult,
  ConnectEntry,
  ConnectTarget,
  Finding,
  Front,
  Intent,
  Outside,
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

/** Keys that pass the select by, or close it: they do not open the choice. */
const PASSING_KEYS = new Set(['Tab', 'Shift', 'Escape', 'Control', 'Alt', 'Meta']);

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

const isExplicitOpenKey = (event: KeyboardEvent): boolean =>
  !event.ctrlKey &&
  !event.metaKey &&
  ((event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) ||
    (!event.altKey && (event.key === ' ' || event.key === 'F4')));

const isNavigationKey = (event: KeyboardEvent): boolean =>
  !event.ctrlKey &&
  !event.metaKey &&
  !event.altKey &&
  (NAVIGATION_KEYS.has(event.key) || (event.key.length === 1 && event.key !== ' '));

const supportsOpenPseudo = (select: HTMLSelectElement): boolean => {
  try {
    select.matches(':open');
    return true;
  } catch {
    return false;
  }
};

const isPickerOpen = (select: HTMLSelectElement): boolean => {
  try {
    return select.matches(':open');
  } catch {
    return false;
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
      .filter(([name, target]) => name !== network && target !== 'none')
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
  static override observedAttributes = ['network', 'file'];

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

  constructor() {
    super();
    this.upgrade('draft', 'network', 'file');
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
    const select = h('select', {}, new Option(noneText(), 'none'));
    const notes = h('ul', { id: `vsil-connect-notes-${++ids}`, class: 'vsil-why' });
    const findings = h('ul', { id: `vsil-connect-findings-${ids}`, class: 'vsil-findings' });
    select.setAttribute('aria-describedby', `${notes.id} ${findings.id}`);
    root.append(select, notes, findings);
    setData(this, 'network', network);

    if (frontMismatch) {
      select.disabled = true;
      select.value = 'none';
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
    const chosen = () => draft.get().selection.connect[network] ?? 'none';
    const say = (list: HTMLElement, lines: readonly string[]) =>
      list.replaceChildren(...lines.map((line) => h('li', {}, line)));

    /** The lines of the notes: what the last list could not give, and a choice that went back to SIL Kit only. */
    let listNotes: string[] = [];
    let reverted: string | null = null;
    const sayNotes = () => say(notes, reverted === null ? listNotes : [...listNotes, reverted]);

    const write = (value: string) => draft.setConnect(network, value);

    /** The option of a choice that the list does not have, shown as written (the page put it into the draft). */
    let written: HTMLOptionElement | null = null;
    const show = () => {
      const value = chosen();
      if (written && written.value !== value) {
        written.remove();
        written = null;
      }
      if (![...select.options].some((o) => o.value === value)) {
        written = new Option(value, value);
        select.add(written);
      }
      select.value = value;
      setData(this, 'chosen', value);
    };

    /** The user has opened the choice: a refused check may list the network again (once). */
    let opened = false;
    let relisted = false;
    let listSeq = 0;
    let listing: Promise<void> | null = null;
    let listAbort: AbortController | null = null;

    const abortList = () => {
      const prev = listAbort;
      listAbort = null;
      prev?.abort();
    };

    const list = (): Promise<void> => {
      if (listing) return listing; // one list at a time: a press and the keys that follow ask once
      const requestedFile = activeFile();
      if (requestedFile === null) return Promise.resolve();
      const seq = ++listSeq;
      abortList();
      const ac = new AbortController();
      listAbort = ac;
      select.setAttribute('aria-busy', 'true');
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
              return;
            }
            setData(this, 'error', null);
            fill(entries);
          },
          (error: unknown) => {
            if (
              !alive() ||
              seq !== listSeq ||
              ac.signal.aborted ||
              activeFile() !== requestedFile
            ) {
              return;
            }
            setData(this, 'error', codeOf(error));
            listNotes = [messageOf(error)];
            sayNotes();
          },
        )
        .finally(() => {
          if (seq === listSeq && listing === current) {
            listing = null;
            if (listAbort === ac) listAbort = null;
            select.removeAttribute('aria-busy');
          }
        });
      listing = current;
      return current;
    };

    /** The targets in the answer's order, under the name of their backend; a backend that has no list is a note. */
    const fill = (entries: readonly ConnectEntry[]) => {
      select.replaceChildren(new Option(noneText(), 'none'));
      written = null;
      listNotes = [];
      let group = null as HTMLOptGroupElement | null;
      for (const entry of entries) {
        if ('error' in entry) {
          listNotes.push(entry.backend ? `${entry.backend}: ${entry.error}` : entry.error);
          continue;
        }
        const label = entry.backend ?? '';
        if (group?.label !== label) {
          group = h('optgroup', { label });
          select.append(group);
        }
        const option = new Option(targetText(entry), entry.value);
        option.disabled = !entry.usable;
        group.append(option);
      }
      // A choice that the new list cannot take goes back to none, and says so: the run is not connected to what was
      // not listed.
      const value = chosen();
      const offered = entries.find((e): e is ConnectTarget => !('error' in e) && e.value === value);
      if (value !== 'none' && !offered?.usable) {
        reverted = offered
          ? `'${value}' cannot be used${offered.reason ? ` (${offered.reason})` : ''}: back to SIL Kit only`
          : `'${value}' is not in the list of this computer: back to SIL Kit only`;
        setData(this, 'reverted', value);
        sayNotes();
        write('none');
      } else {
        sayNotes();
        show();
      }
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
          void list().then(() => {
            if (alive() && asked === checks && chosen() !== 'none') check();
          });
        },
      );
    };

    let observedFile: string | null = activeFile();

    const hasOpenPseudo = supportsOpenPseudo(select);
    let pointerPending = false;
    let pointerTimer: ReturnType<typeof setTimeout> | undefined;
    let keyOpenTimer: ReturnType<typeof setTimeout> | undefined;
    /** Tracks an active closed-`<select>` keyboard navigation session (Windows/Linux in-place stepping). */
    let closedKeyListed = false;
    /** Fallback open-picker tracker for browsers that do not support CSS `:open` on `<select>`. */
    let fallbackPopupOpen = false;

    const onWindowPointerUp = (event: PointerEvent) => {
      window.removeEventListener('pointerup', onWindowPointerUp);
      if (!event.composedPath().includes(select)) clearPointerOpen();
    };
    const clearPointerOpen = () => {
      pointerPending = false;
      clearTimeout(pointerTimer);
      pointerTimer = undefined;
      window.removeEventListener('pointerup', onWindowPointerUp);
    };
    const clearKeyOpenCheck = () => {
      clearTimeout(keyOpenTimer);
      keyOpenTimer = undefined;
    };
    const resetOpenSession = () => {
      clearPointerOpen();
      clearKeyOpenCheck();
      closedKeyListed = false;
      fallbackPopupOpen = false;
    };

    /** Resets local DOM options/notes/findings and aborts in-flight requests when the draft's file changes. */
    const resetUiForFileChange = (nextFile: string | null) => {
      observedFile = nextFile;
      listSeq++;
      listing = null;
      select.removeAttribute('aria-busy');
      opened = false;
      relisted = false;
      resetOpenSession();
      clearTimeout(timer);
      checks++;
      checked = null;
      select.replaceChildren(new Option(noneText(), 'none'));
      written = null;
      listNotes = [];
      reverted = null;
      setData(this, 'reverted', null);
      setData(this, 'error', null);
      sayNotes();
      findings.replaceChildren();
      show();
      // Abort in-flight list and check after resetting local state.
      abortList();
      stopAsking();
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
        chosen() !== 'none'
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
      if (chosen() === 'none' || target === null || snap.check.status === 'deferred') {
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
      if (targetKey === checked) return;
      stopAsking();
      timer = setTimeout(check, CHECK_DELAY_MS);
    };

    const open = () => {
      if (!alive()) return;
      opened = true;
      void list();
    };
    const finishPointerOpen = () => {
      if (!pointerPending) return;
      if (!alive()) {
        clearPointerOpen();
        return;
      }
      if (isPickerOpen(select)) {
        clearPointerOpen();
        closedKeyListed = false;
        open();
      }
    };
    const scheduleKeyOpenCheck = () => {
      if (!hasOpenPseudo) return;
      clearKeyOpenCheck();
      keyOpenTimer = setTimeout(() => {
        keyOpenTimer = undefined;
        if (alive() && isPickerOpen(select)) closedKeyListed = false;
      }, 0);
    };

    select.addEventListener('pointerdown', (event) => {
      if (!alive()) return;
      if (event instanceof PointerEvent && event.button !== 0) return;
      clearKeyOpenCheck();
      if (!event.isTrusted) {
        closedKeyListed = false;
        open();
        return;
      }
      if (hasOpenPseudo) {
        clearPointerOpen();
        // On touch input, `pointerdown` fires while `:open` is still true; that tap is closing, not opening.
        if (isPickerOpen(select)) {
          closedKeyListed = false;
          return;
        }
        pointerPending = true;
        window.addEventListener('pointerup', onWindowPointerUp);
        // Wait one macrotask so the browser's native mousedown default action updates `:open`;
        // clicking an already-open `<select>` closes it (`:open` stays false) and must not re-fetch.
        pointerTimer = setTimeout(() => {
          pointerTimer = undefined;
          finishPointerOpen();
        }, 0);
        return;
      }
      if (fallbackPopupOpen) {
        closedKeyListed = false;
        fallbackPopupOpen = false;
        return;
      }
      closedKeyListed = false;
      fallbackPopupOpen = true;
      open();
    });
    select.addEventListener('click', () => {
      if (!pointerPending) return;
      finishPointerOpen();
      clearPointerOpen();
    });
    select.addEventListener('pointercancel', clearPointerOpen);
    select.addEventListener('blur', resetOpenSession);
    select.addEventListener('keydown', (event) => {
      if (!alive()) return;
      clearPointerOpen();
      if (event.key === 'Escape') {
        clearKeyOpenCheck();
        closedKeyListed = false;
        fallbackPopupOpen = false;
        return;
      }
      if (hasOpenPseudo && isPickerOpen(select)) return;
      if (PASSING_KEYS.has(event.key) || event.repeat) return;
      if (isExplicitOpenKey(event)) {
        clearKeyOpenCheck();
        closedKeyListed = false;
        if (!hasOpenPseudo) fallbackPopupOpen = true;
        open();
        return;
      }
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (closedKeyListed) {
          if (hasOpenPseudo) {
            scheduleKeyOpenCheck();
          } else {
            closedKeyListed = false;
            fallbackPopupOpen = true;
          }
          return;
        }
        if (!hasOpenPseudo) fallbackPopupOpen = true;
        open();
        return;
      }
      if (isNavigationKey(event)) {
        if (closedKeyListed) return;
        closedKeyListed = true;
        open();
        scheduleKeyOpenCheck();
      }
    });
    select.addEventListener('keyup', (event) => {
      if (
        event.key === 'Escape' ||
        event.key === 'Enter' ||
        (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))
      ) {
        closedKeyListed = false;
        fallbackPopupOpen = false;
      } else if (event.key === 'Alt') {
        fallbackPopupOpen = false;
      }
    });
    select.addEventListener('change', () => {
      if (!alive()) return;
      fallbackPopupOpen = false;
      reverted = null;
      setData(this, 'reverted', null);
      relisted = false;
      sayNotes();
      write(select.value);
    });

    this.own(draft.subscribe(sync));
    this.own(
      onUiTextChange(() => {
        const noneOption = [...select.options].find((o) => o.value === 'none');
        if (noneOption) noneOption.textContent = noneText();
      }),
    );
    // Disconnect cleans up only local DOM/timers/requests; NEVER clears `connect` from the draft.
    this.own(() => {
      resetOpenSession();
      clearTimeout(timer);
      abortList();
      stopAsking();
      checks++;
      listSeq++;
      listing = null;
      select.removeAttribute('aria-busy');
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
    h('span', { class: 'vsil-target' }, outside.target ?? '-'),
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
