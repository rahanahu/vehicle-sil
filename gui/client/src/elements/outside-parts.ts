// The parts of connecting a network outside the simulation: choose where a network of the next run is connected, and
// show the networks that the run connected. They have no rules: the sentences are the launcher's, the bridges' and the
// GUI server's, and whether a target can be chosen is the launcher's `usable`.
import { onUiTextChange, uiText, watch } from '../index';
import type {
  CheckResult,
  ConnectEntry,
  ConnectTarget,
  Finding,
  Front,
  Intent,
  LaunchDraft,
  Outside,
} from '../index';
import { applyPageIntentAction, pageIntent } from './page-intent';
import { Part, canonicalHandle, h, setData } from './part';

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
 * is SIL Kit only (`none`). The list of the GUI server's computer is asked for only when the user opens the select (a
 * press, or a key other than Tab, Escape and the modifiers). Writes through `LaunchDraft.setConnect(network, value)`
 * and NEVER clears `connect` on DOM disconnect (preserving draft state across DOM detach/reattach and moves; file
 * switches invalidate `connect` atomically inside `LaunchDraft`).
 */
export class VsilConnectElement extends Part {
  static override observedAttributes = ['network', 'file'];

  #draft: LaunchDraft | null = null;

  /** Explicit `LaunchDraft` overriding parent `<vsil-session>` lookup (never disposed by this element). */
  get draft(): LaunchDraft | null {
    return this.#draft;
  }
  set draft(value: LaunchDraft | null) {
    const next = canonicalHandle(value);
    if (next === this.#draft) return;
    this.#draft = next;
    this.requestRebind();
  }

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
    const resolved = this.resolveDraftOrNull(client, this.#draft, {
      explicitFile,
      loadScenarios: 'on-demand',
    });
    const draft = resolved?.draft ?? null;
    const frontMismatch = resolved?.frontMismatch ?? false;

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

    const activeFile = (): string | null => {
      if (draft !== null) return draft.get().file;
      return explicitFile ?? pageIntent.getFile() ?? client.status.get().file ?? null;
    };

    const chosen = (): string => {
      if (draft !== null) return draft.get().selection.connect[network] ?? 'none';
      return pageIntent.get().connect?.[network] ?? 'none';
    };

    const currentCheckTarget = (): { readonly file: string; readonly intent: Intent } | null => {
      if (draft !== null) {
        if (frontMismatch) return null;
        const req = draft.get().checkRequest;
        return req !== null ? { file: req.file, intent: req.intent } : null;
      }
      const f = activeFile();
      if (f === null) return null;
      return { file: f, intent: pageIntent.get() };
    };

    const say = (list: HTMLElement, lines: readonly string[]) =>
      list.replaceChildren(...lines.map((line) => h('li', {}, line)));

    /** The lines of the notes: what the last list could not give, and a choice that went back to SIL Kit only. */
    let listNotes: string[] = [];
    let reverted: string | null = null;
    const sayNotes = () => say(notes, reverted === null ? listNotes : [...listNotes, reverted]);

    /** Writes the choice through `LaunchDraft.setConnect` (or `pageIntent` reducer on minimal test stubs). */
    const write = (value: string) => {
      if (draft !== null) {
        draft.setConnect(network, value);
      } else {
        applyPageIntentAction({ type: 'set-connect', network, target: value });
      }
    };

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

    const isRealDraft = (): boolean => draft !== null;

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
      if (isRealDraft() && draft!.get().check.status === 'deferred') return;
      const target = currentCheckTarget();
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

    /** Resets local DOM options/notes/findings and aborts in-flight requests when the draft's file changes. */
    const resetUiForFileChange = (nextFile: string | null) => {
      observedFile = nextFile;
      listSeq++;
      listing = null;
      select.removeAttribute('aria-busy');
      opened = false;
      relisted = false;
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
      if (draft !== null && !frontMismatch) {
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
      }
      const nextFile = activeFile();
      if (nextFile !== observedFile) {
        resetUiForFileChange(nextFile);
        if (!alive() || activeFile() !== nextFile) return;
      }
      show();
      clearTimeout(timer);
      if (chosen() === 'none') {
        checks++;
        stopAsking();
        checked = null;
        findings.replaceChildren();
        return;
      }
      const target = currentCheckTarget();
      if (target === null) {
        checks++;
        stopAsking();
        checked = null;
        findings.replaceChildren();
        return;
      }
      const targetKey = keyOf(target.intent, target.file);
      if (isRealDraft()) {
        const snap = draft!.get();
        // Respect LaunchDraft's deferCheckWhileRunning: never leak POST /api/check while deferred.
        if (snap.check.status === 'deferred') {
          checks++;
          stopAsking();
          checked = null;
          findings.replaceChildren();
          return;
        }
        // Reuse the LaunchDraft check result directly when it already matches the current target.
        if (snap.check.matchesCurrent && snap.check.result !== null) {
          checks++;
          stopAsking();
          checked = targetKey;
          relisted = false;
          renderFindingsFromCheck(snap.check.result, target.intent);
          return;
        }
      }
      if (targetKey === checked) return;
      stopAsking();
      timer = setTimeout(check, CHECK_DELAY_MS);
    };

    const open = () => {
      opened = true;
      void list();
    };
    select.addEventListener('pointerdown', open);
    select.addEventListener('keydown', (event) => {
      if (!PASSING_KEYS.has(event.key)) open();
    });
    select.addEventListener('change', () => {
      if (!alive()) return;
      reverted = null;
      setData(this, 'reverted', null);
      relisted = false;
      sayNotes();
      write(select.value);
    });

    if (draft !== null) {
      this.own(draft.subscribe(sync));
    } else {
      this.own(pageIntent.subscribe(sync));
      this.own(
        watch(client.status, () => {
          if (activeFile() !== observedFile) sync();
        }),
      );
    }
    this.own(
      onUiTextChange(() => {
        const noneOption = [...select.options].find((o) => o.value === 'none');
        if (noneOption) noneOption.textContent = noneText();
      }),
    );
    // Disconnect cleans up only local DOM/timers/requests; NEVER clears `connect` from the draft.
    this.own(() => {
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
