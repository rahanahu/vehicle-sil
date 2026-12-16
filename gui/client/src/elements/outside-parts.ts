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
  Outside,
} from '../index';
import { invalidateIntentForEffectiveFileChange, registerFileInvalidator } from './page-intent';
import type { IntentPatch } from './page-intent';
import { Part, h, setData } from './part';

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

/** How long the part lets the page intent settle before it checks it (ms): a run of changes is checked once. */
const CHECK_DELAY_MS = 200;

/** Keys that pass the select by, or close it: they do not open the choice. */
const PASSING_KEYS = new Set(['Tab', 'Shift', 'Escape', 'Control', 'Alt', 'Meta']);

const keyOf = (intent: Intent, file: string | undefined) => JSON.stringify([file ?? null, intent]);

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
 * press, or a key other than Tab, Escape and the modifiers). When the part leaves the page, or `network` or `file`
 * changes, N leaves `pageIntent.connect`: no run is connected by a choice that is not on the page. `file` names the
 * configuration file that the page starts (default: the start-up file, as `run.start`).
 */
export class VsilConnectElement extends Part {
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
    this.upgrade('network', 'file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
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

    const file = () =>
      (this.getAttribute('file') || null) ??
      intentStore.getFile() ??
      client.status.get().file ??
      undefined;
    const chosen = () => intentStore.get().connect?.[network] ?? 'none';
    const say = (list: HTMLElement, lines: readonly string[]) =>
      list.replaceChildren(...lines.map((line) => h('li', {}, line)));

    /** The lines of the notes: what the last list could not give, and a choice that went back to SIL Kit only. */
    let listNotes: string[] = [];
    let reverted: string | null = null;
    const sayNotes = () => say(notes, reverted === null ? listNotes : [...listNotes, reverted]);

    /** Writes the choice into the active intent store (`none`: the network is left out of `connect`). */
    const writeWith = (value: string, apply: (patch: IntentPatch) => void) => {
      const connect = { ...intentStore.get().connect };
      if (value === 'none') delete connect[network];
      else connect[network] = value;
      apply({ connect: Object.keys(connect).length > 0 ? connect : undefined });
    };
    const write = (value: string) => writeWith(value, (patch) => intentStore.update(patch));

    /** The option of a choice that the list does not have, shown as written (the page put it into the intent). */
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
    const list = (): Promise<void> => {
      if (listing) return listing; // one list at a time: a press and the keys that follow ask once
      const seq = ++listSeq;
      const requestedFile = file();
      select.setAttribute('aria-busy', 'true');
      const current = client
        .connections({ network }, { file: requestedFile })
        .then(
          (entries) => {
            if (!alive() || seq !== listSeq || file() !== requestedFile) return;
            setData(this, 'error', null);
            fill(entries);
          },
          (error: unknown) => {
            if (!alive() || seq !== listSeq || file() !== requestedFile) return;
            setData(this, 'error', codeOf(error));
            listNotes = [messageOf(error)];
            sayNotes();
          },
        )
        .finally(() => {
          if (seq === listSeq && listing === current) {
            listing = null;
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
      // not listed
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
    /** The last check asked for: aborted when the intent changes, the choice goes back to none or the part leaves. */
    let asking: AbortController | null = null;
    const stopAsking = () => {
      const prev = asking;
      asking = null;
      prev?.abort();
    };
    const check = () => {
      const intent = intentStore.get();
      const asked = ++checks;
      checked = keyOf(intent, file());
      stopAsking();
      asking = new AbortController();
      const { signal } = asking;
      // The parts and the screen of a page that check the same intent share one check (`check()` does). A check that
      // still waits when this one is aborted is not sent (unless the screen still wants it)
      client.check(intent, { file: file(), signal }).then(
        (result) => {
          if (!alive() || asked !== checks || signal.aborted) return;
          relisted = false;
          findings.replaceChildren(
            ...findingsFor(result, intent, network).map(({ text, finding }) => {
              const item = h('li', {}, text);
              setData(item, 'severity', finding.severity);
              setData(item, 'code', finding.code);
              return item;
            }),
          );
        },
        (error: unknown) => {
          // An abort is not a failure: the part has asked, or will ask, about the intent that replaced it
          if (!alive() || asked !== checks || signal.aborted) return;
          checked = null; // the same intent is checked again at its next change
          say(findings, [messageOf(error)]);
          // The server's last list does not have the choice (the file changed, or no list was made). After the user
          // has opened the choice, list again once, and check again if the choice is still there
          if (codeOf(error) !== 'target-not-listed' || !opened || relisted) return;
          relisted = true;
          void list().then(() => {
            if (alive() && asked === checks && chosen() !== 'none') check();
          });
        },
      );
    };

    let lastFile: string | undefined = file();
    let lastChosen: string = chosen();

    /** Invalidates file-scoped connection options, notes, checks, and (when switching from a known file) stale choice. */
    const resetForFileChange = (
      nextFile: string | undefined,
      prevFile: string | undefined,
      applyWrite: (value: string) => void = write,
    ) => {
      const prevChosen = lastChosen;
      lastFile = nextFile;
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
      const currentChosen = chosen();
      if (prevFile !== undefined && currentChosen !== 'none' && currentChosen === prevChosen) {
        lastChosen = 'none';
        applyWrite('none');
      } else {
        lastChosen = currentChosen;
      }
      show();
      // Abort last so synchronous abort listeners that reenter `setFile()`/`reset()` never have
      // their new file state overwritten by trailing cleanup lines here.
      stopAsking();
    };

    this.own(
      registerFileInvalidator(intentStore, (silentUpdate) => {
        if (!alive()) return;
        const nextFile = file();
        if (nextFile === lastFile) return;
        const prevFile = lastFile;
        resetForFileChange(nextFile, prevFile, (value) => writeWith(value, silentUpdate));
      }),
    );

    /** The page intent or effective file changed: reset atomically across file-scoped parts, else check after settling. */
    const changed = () => {
      if (!alive()) return;
      const nextFile = file();
      if (nextFile !== lastFile) {
        invalidateIntentForEffectiveFileChange(intentStore);
        if (!alive() || file() !== nextFile) return;
      }
      lastChosen = chosen();
      show();
      clearTimeout(timer);
      if (chosen() === 'none') {
        checks++; // an answer on its way is no longer about this choice
        stopAsking();
        checked = null;
        findings.replaceChildren();
        return;
      }
      if (keyOf(intentStore.get(), nextFile) === checked) return;
      stopAsking(); // the check of the intent before is not wanted any more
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
    this.own(intentStore.subscribe(changed));
    this.own(
      watch(client.status, () => {
        if (file() !== lastFile) changed();
      }),
    );
    this.own(
      onUiTextChange(() => {
        const noneOption = [...select.options].find((o) => o.value === 'none');
        if (noneOption) noneOption.textContent = noneText();
      }),
    );
    this.own(() => {
      clearTimeout(timer);
      stopAsking();
      checks++;
      listSeq++;
      listing = null;
      select.removeAttribute('aria-busy');
      setData(this, 'network', null);
      setData(this, 'chosen', null);
      setData(this, 'reverted', null);
      setData(this, 'error', null);
      if (chosen() !== 'none') write('none'); // a choice that is not on the page connects nothing
    });
    changed();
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
