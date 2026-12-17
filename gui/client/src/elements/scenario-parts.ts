// The parts of the scenario: choose the one of the next run, choose its variant and case, show the result and timeline.
import { caseOptionsFor, onUiTextChange, uiText, watch } from '../index';
import type {
  CheckResult,
  Front,
  LaunchDraft,
  LaunchDraftSnapshot,
  ScenarioFile,
  ScenarioParamValue,
} from '../index';
import { Part, canonicalHandle, h, setData } from './part';

function formatParamValue(value: ScenarioParamValue): string {
  return typeof value === 'string' ? value : String(value);
}

/** `<vsil-scenario-select>`: binds to a `LaunchDraft` to choose the scenario of the next run. */
export class VsilScenarioSelectElement extends Part {
  static override observedAttributes = ['file'];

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

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('draft', 'file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const { draft, frontMismatch } = this.resolveDraft(client, this.#draft, {
      explicitFile: this.getAttribute('file') || null,
    });
    const select = h('select', {}, new Option(uiText('no-scenario'), ''));
    root.append(select);

    if (frontMismatch) {
      select.disabled = true;
      select.value = '';
      setData(this, 'reason', 'client-mismatch');
      this.own(() => {
        setData(this, 'scenarioStatus', null);
        setData(this, 'freeRun', null);
        setData(this, 'reason', null);
      });
      return;
    }

    select.addEventListener('change', () => {
      if (!alive()) return;
      draft.update({ scenario: select.value || null });
    });

    let renderedItems: readonly ScenarioFile[] = [];

    const sameItems = (a: readonly ScenarioFile[], b: readonly ScenarioFile[]): boolean =>
      a.length === b.length &&
      a.every((item, i) => item.path === b[i]!.path && item.name === b[i]!.name);

    const render = (snap: LaunchDraftSnapshot) => {
      if (!alive()) return;
      setData(this, 'scenarioStatus', snap.scenarioStatus);
      setData(this, 'freeRun', snap.selection.freeRun ? 'true' : null);

      if (snap.file === null) {
        if (renderedItems.length > 0 || select.options.length !== 1) {
          renderedItems = [];
          select.replaceChildren(new Option(uiText('no-scenario'), ''));
        }
        select.value = '';
        return;
      }

      if (!snap.disposed && snap.scenarios.status === 'idle') {
        void draft.reloadScenarios().catch(() => undefined);
        if (!alive() || draft.get() !== snap) return;
      }

      const items = snap.scenarios.status === 'loaded' ? snap.scenarios.items : [];
      if (!sameItems(renderedItems, items) || select.options.length !== items.length + 1) {
        renderedItems = items;
        select.replaceChildren(new Option(uiText('no-scenario'), ''));
        for (const scenario of items) {
          select.add(new Option(scenario.name, scenario.path));
        }
      }

      const wanted = snap.selection.scenario;
      if (wanted === null) {
        select.value = '';
      } else if (items.some((item) => item.path === wanted)) {
        select.value = wanted;
      } else {
        // Unconfirmed / loading / error / out-of-list: never auto-clear into free-run.
        select.selectedIndex = -1;
      }
    };

    this.own(draft.subscribe(render, { immediate: true }));

    let prevLink = client.status.get().link;
    this.own(
      watch(client.status, (status) => {
        const cameOnline = prevLink !== 'online' && status.link === 'online';
        prevLink = status.link;
        const snap = draft.get();
        if (cameOnline && snap.file !== null && snap.scenarios.status === 'error') {
          void draft.reloadScenarios().catch(() => undefined);
        }
      }),
    );

    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') first.textContent = uiText('no-scenario');
      }),
    );

    this.own(() => {
      setData(this, 'scenarioStatus', null);
      setData(this, 'freeRun', null);
    });
  }
}

/** `<vsil-variant-select>`: binds to a `LaunchDraft` to choose the variant of the confirmed configuration file. */
export class VsilVariantSelectElement extends Part {
  static override observedAttributes = ['file'];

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

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('draft', 'file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const { draft, frontMismatch } = this.resolveDraft(client, this.#draft, {
      explicitFile: this.getAttribute('file') || null,
    });
    const select = h('select', { disabled: '' }, new Option(uiText('no-variants'), ''));
    root.append(select);
    setData(this, 'variants', 'none');

    if (frontMismatch) {
      setData(this, 'reason', 'client-mismatch');
      this.own(() => {
        setData(this, 'variants', null);
        setData(this, 'reason', null);
      });
      return;
    }

    select.addEventListener('change', () => {
      if (!alive()) return;
      draft.update({ variant: select.value || null });
    });

    let fetchedFile: string | null = null;
    let loadedFile: string | null = null;
    let failedFile: string | null = null;
    let availableVariants: readonly string[] = [];
    let fetchSeq = 0;
    let controller: AbortController | null = null;

    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };

    const resetDom = () => {
      loadedFile = null;
      availableVariants = [];
      select.replaceChildren(new Option(uiText('no-variants'), ''));
      select.disabled = true;
      setData(this, 'variants', 'none');
    };

    const applyVariants = (file: string, variants: readonly string[]) => {
      if (!alive() || draft.get().file !== file) return;
      loadedFile = file;
      availableVariants = variants;
      if (variants.length === 0) {
        select.replaceChildren(new Option(uiText('no-variants'), ''));
        select.disabled = true;
        setData(this, 'variants', 'none');
        if (draft.get().selection.variant !== null) {
          draft.update({ variant: null });
        }
        return;
      }
      select.replaceChildren(new Option(uiText('choose-variant'), ''));
      for (const variant of variants) select.add(new Option(variant, variant));
      select.disabled = false;
      setData(this, 'variants', 'available');
      const wanted = draft.get().selection.variant ?? '';
      if (wanted === '' || variants.includes(wanted)) {
        select.value = wanted;
      } else {
        select.value = '';
        draft.update({ variant: null });
      }
    };

    const syncFromDraft = (snap: LaunchDraftSnapshot) => {
      if (!alive()) return;
      const file = snap.file;
      if (file === null) {
        fetchedFile = null;
        failedFile = null;
        fetchSeq++;
        abort();
        resetDom();
        return;
      }

      if (file === fetchedFile) {
        if (loadedFile === file) {
          const wanted = snap.selection.variant ?? '';
          if (wanted === '' || availableVariants.includes(wanted)) {
            select.value = wanted;
          } else {
            select.value = '';
            draft.update({ variant: null });
          }
        }
        return;
      }

      fetchedFile = file;
      failedFile = null;
      const seq = ++fetchSeq;
      abort();
      resetDom();

      // Reuse already-resolved draft check variants for this exact file when available.
      if (snap.check.result && snap.check.matchesCurrent && snap.checkRequest?.file === file) {
        applyVariants(file, snap.check.result.variants ?? []);
        return;
      }

      const nextController = new AbortController();
      controller = nextController;
      client.check({}, { file, signal: nextController.signal }).then(
        (checked) => {
          if (!alive() || seq !== fetchSeq || nextController.signal.aborted) return;
          if (draft.get().file !== file) return;
          applyVariants(file, checked.variants ?? []);
        },
        () => {
          if (!alive() || seq !== fetchSeq || nextController.signal.aborted) return;
          if (draft.get().file !== file) return;
          resetDom();
          failedFile = file;
        },
      );
    };

    this.own(draft.subscribe(syncFromDraft, { immediate: true }));

    let statusPrimed = false;
    this.own(
      watch(client.status, (status) => {
        if (!statusPrimed) {
          statusPrimed = true;
          return;
        }
        if (status.link === 'online' && failedFile !== null && draft.get().file === failedFile) {
          fetchedFile = null;
          failedFile = null;
          syncFromDraft(draft.get());
        }
      }),
    );

    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') {
          first.textContent = select.disabled ? uiText('no-variants') : uiText('choose-variant');
        }
      }),
    );

    this.own(() => {
      fetchSeq++;
      abort();
      setData(this, 'variants', null);
    });
  }
}

/** `<vsil-case-select>`: binds to a `LaunchDraft` to choose the named case of the selected scenario. */
export class VsilCaseSelectElement extends Part {
  static override observedAttributes = ['file'];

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

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('draft', 'file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const { draft, frontMismatch } = this.resolveDraft(client, this.#draft, {
      explicitFile: this.getAttribute('file') || null,
    });
    const select = h('select', { disabled: '' }, new Option(uiText('no-cases'), ''));
    root.append(select);
    setData(this, 'cases', 'none');

    if (frontMismatch) {
      setData(this, 'reason', 'client-mismatch');
      this.own(() => {
        setData(this, 'cases', null);
        setData(this, 'reason', null);
      });
      return;
    }

    select.addEventListener('change', () => {
      if (!alive()) return;
      draft.update({ case: select.value || null });
    });

    let activeKey: string | null = null;
    let loadedKey: string | null = null;
    let failedKey: string | null = null;
    let fetchSeq = 0;
    let controller: AbortController | null = null;

    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };

    const resetDom = () => {
      loadedKey = null;
      select.replaceChildren(new Option(uiText('no-cases'), ''));
      select.disabled = true;
      setData(this, 'cases', 'none');
    };

    const keyFor = (snap: LaunchDraftSnapshot): string | null => {
      const file = snap.file;
      const scenario = snap.scenario;
      if (file === null || scenario === null) return null;
      const variant = snap.selection.variant ?? '';
      return `${file}\u0000${scenario}\u0000${variant}`;
    };

    const applyCheck = (expectedKey: string, variant: string, checked: CheckResult) => {
      if (!alive() || keyFor(draft.get()) !== expectedKey) return;
      const activeVariant = variant || (checked.variant ?? '');
      const options = caseOptionsFor(checked.scenario, activeVariant);
      loadedKey = expectedKey;
      failedKey = null;
      if (options.length === 0) {
        select.replaceChildren(new Option(uiText('no-cases'), ''));
        select.disabled = true;
        setData(this, 'cases', 'none');
        if (draft.get().selection.case !== null) {
          draft.update({ case: null });
        }
        return;
      }
      select.replaceChildren(new Option(uiText('choose-case'), ''));
      for (const item of options) {
        const option = new Option(item.name, item.name);
        if (item.disabled && item.only) {
          option.disabled = true;
          option.title = `Only for variants: ${item.only.join(', ')}`;
        }
        select.add(option);
      }
      select.disabled = false;
      setData(this, 'cases', 'available');
      const wanted = draft.get().selection.case ?? '';
      const valid = [...select.options].some((o) => o.value === wanted && !o.disabled);
      select.value = valid ? wanted : '';
      if (!valid && wanted !== '') {
        draft.update({ case: null });
      }
    };

    const syncFromDraft = (snap: LaunchDraftSnapshot) => {
      if (!alive()) return;
      if (
        !snap.disposed &&
        snap.file !== null &&
        snap.scenarios.status === 'idle' &&
        !snap.selection.freeRun &&
        snap.selection.scenario !== null
      ) {
        void draft.reloadScenarios().catch(() => undefined);
        if (!alive() || draft.get() !== snap) return;
      }

      const nextKey = keyFor(snap);
      if (nextKey === null) {
        activeKey = null;
        failedKey = null;
        fetchSeq++;
        abort();
        resetDom();
        return;
      }

      if (nextKey === activeKey) {
        if (loadedKey === nextKey) {
          const wanted = snap.selection.case ?? '';
          const valid = [...select.options].some((o) => o.value === wanted && !o.disabled);
          if (valid) {
            select.value = wanted;
          } else {
            select.value = '';
            if (wanted !== '') draft.update({ case: null });
          }
        }
        return;
      }

      activeKey = nextKey;
      failedKey = null;
      const seq = ++fetchSeq;
      abort();
      resetDom();

      const file = snap.file!;
      const scenario = snap.scenario!;
      const variant = snap.selection.variant ?? '';

      if (snap.check.result && snap.check.matchesCurrent && snap.checkRequest?.file === file) {
        applyCheck(nextKey, variant, snap.check.result);
        return;
      }

      const nextController = new AbortController();
      controller = nextController;
      const checkIntent = variant ? { scenario, variant } : { scenario };
      client.check(checkIntent, { file, signal: nextController.signal }).then(
        (checked) => {
          if (!alive() || seq !== fetchSeq || nextController.signal.aborted) return;
          applyCheck(nextKey, variant, checked);
        },
        () => {
          if (!alive() || seq !== fetchSeq || nextController.signal.aborted) return;
          if (keyFor(draft.get()) !== nextKey) return;
          resetDom();
          if (draft.get().selection.case !== null) {
            draft.update({ case: null });
          }
          if (!alive() || seq !== fetchSeq || keyFor(draft.get()) !== nextKey) return;
          failedKey = nextKey;
        },
      );
    };

    this.own(draft.subscribe(syncFromDraft, { immediate: true }));

    let statusPrimed = false;
    this.own(
      watch(client.status, (status) => {
        if (!statusPrimed) {
          statusPrimed = true;
          return;
        }
        const snap = draft.get();
        if (status.link === 'online' && failedKey !== null && keyFor(snap) === failedKey) {
          activeKey = null;
          failedKey = null;
          syncFromDraft(snap);
        }
      }),
    );

    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') {
          first.textContent = select.disabled ? uiText('no-cases') : uiText('choose-case');
        }
      }),
    );

    this.own(() => {
      fetchSeq++;
      abort();
      setData(this, 'cases', null);
    });
  }
}

/** `<vsil-scenario-result>`: the result, metadata, and steps (with failure source and call stack) of the run's scenario. */
export class VsilScenarioResultElement extends Part {
  protected draw(client: Front, root: HTMLElement): void {
    const result = h('output');
    const meta = h('div', { class: 'vsil-scenario-meta' });
    meta.hidden = true;
    const steps = h('ol');
    root.append(result, meta, steps);
    this.own(
      watch(client.scenario, (scenario) => {
        result.textContent = scenario?.status ?? '-';
        setData(this, 'status', scenario?.status ?? null);
        setData(this, 'case', scenario?.case ?? null);
        const metaNodes: (HTMLElement | string)[] = [];
        if (scenario?.case) {
          metaNodes.push(h('span', { 'data-part': 'case' }, `case: ${scenario.case}`));
        }
        if (scenario?.params && scenario.params.length > 0) {
          if (metaNodes.length > 0) metaNodes.push(' ');
          const text = scenario.params
            .map((param) => `${param.name}=${formatParamValue(param.value)}`)
            .join(', ');
          metaNodes.push(h('span', { 'data-part': 'params' }, `params: ${text}`));
        }
        meta.replaceChildren(...metaNodes);
        meta.hidden = metaNodes.length === 0;
        steps.replaceChildren(
          ...(scenario?.steps ?? []).map((step) => {
            const label = `${step.name ? `${step.name}: ` : ''}${step.text} — ${step.status}${step.at_ms !== null ? ` at ${step.at_ms} ms` : ''}${step.message ? `: ${step.message}` : ''}`;
            const item = h('li', {}, label);
            if (step.status === 'failed') {
              const line =
                typeof step.failed_line === 'number' && step.failed_line > 0
                  ? step.failed_line
                  : step.line;
              const hasLine = typeof line === 'number' && line > 0;
              if (step.file || hasLine) {
                const src = step.file ?? scenario?.file ?? '';
                const loc = hasLine ? (src ? `${src}:${line}` : `line ${line}`) : src;
                item.append(h('small', { 'data-part': 'source' }, ` (${loc})`));
              }
              if (step.call_stack && step.call_stack.length > 0) {
                item.append(
                  h(
                    'ul',
                    { 'data-part': 'call-stack' },
                    ...step.call_stack.map((frame) => {
                      const where =
                        frame.file && frame.line !== null
                          ? `${frame.file}:${frame.line}`
                          : (frame.file ?? (frame.line !== null ? `line ${frame.line}` : ''));
                      const namePart = frame.name ? (where ? ` (${frame.name})` : frame.name) : '';
                      const entries = Object.entries(frame.params);
                      const paramPart =
                        entries.length > 0
                          ? ` [${entries.map(([k, v]) => `${k}=${formatParamValue(v)}`).join(', ')}]`
                          : '';
                      return h('li', {}, `${where}${namePart}${paramPart}`);
                    }),
                  ),
                );
              }
            }
            setData(item, 'status', step.status);
            return item;
          }),
        );
      }),
    );
    this.own(() => setData(this, 'case', null));
  }
}

/**
 * `<vsil-timeline>`: ties the `<vehicle-sil-timeline>` inside it to the run's recorded timeline (both scenario runs
 * and manual runs with recorded signals). The page's own `<vehicle-sil-timeline>` (with its attributes) is used; when
 * there is none, the part adds a default one. Fetches timeline JSON over the authenticated client (`client.timeline()`)
 * and assigns `data` on the child element (falling back to `src` when `client.timeline` is unavailable).
 */
export class VsilTimelineElement extends Part {
  protected draw(client: Front, _root: HTMLElement, alive: () => boolean): void {
    let timeline = this.querySelector<HTMLElement>('vehicle-sil-timeline');
    if (!timeline) {
      const own = (timeline = document.createElement('vehicle-sil-timeline'));
      this.append(own);
      this.own(() => own.remove()); // only what the part made
    }
    const shown = timeline as HTMLElement & { data?: unknown };
    let currentUrl: string | null = null;
    let loadedUrl: string | null = null;
    let controller: AbortController | null = null;
    let warnedMissing = false;
    let waitingForDefine = false;

    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };

    const markTimelineState = () => {
      if (currentUrl === null) {
        setData(this, 'timeline', 'none');
        return;
      }
      if (customElements.get('vehicle-sil-timeline')) {
        setData(this, 'timeline', 'shown');
        return;
      }
      setData(this, 'timeline', 'missing-element');
      if (!warnedMissing) {
        warnedMissing = true;
        console.warn(
          '<vsil-timeline>: <vehicle-sil-timeline> is not defined. Import "@vehicle-sil/gui-client/timeline" or load "/timeline/vehicle-sil-timeline.js" to render the timeline.',
        );
      }
      if (!waitingForDefine) {
        waitingForDefine = true;
        void customElements.whenDefined('vehicle-sil-timeline').then(() => {
          if (alive() && currentUrl !== null) setData(this, 'timeline', 'shown');
        });
      }
    };

    const apply = (url: string | null) => {
      if (url === null) {
        abort();
        currentUrl = null;
        loadedUrl = null;
        shown.hidden = true;
        shown.removeAttribute('src');
        shown.data = null;
        setData(this, 'error', null);
        setData(this, 'timeline', 'none');
        return;
      }
      currentUrl = url;
      shown.hidden = false;
      markTimelineState();
      if (loadedUrl === url) return;
      abort();
      loadedUrl = url;
      shown.removeAttribute('src');
      shown.data = null;
      setData(this, 'error', null);
      if (typeof client.timeline === 'function') {
        const nextController = new AbortController();
        controller = nextController;
        const { signal } = nextController;
        client.timeline({ url, signal }).then(
          (doc) => {
            if (!alive() || currentUrl !== url || signal.aborted) return;
            shown.removeAttribute('src');
            shown.data = doc;
            setData(this, 'error', null);
          },
          (error: unknown) => {
            if (!alive() || currentUrl !== url || signal.aborted) return;
            shown.removeAttribute('src');
            shown.data = null;
            const code: unknown = Reflect.get(Object(error), 'code');
            setData(this, 'error', typeof code === 'string' && code !== '' ? code : 'error');
            loadedUrl = null;
          },
        );
      } else {
        // Fallback for custom/older Front implementations without `timeline()`.
        const srcAttr = url.startsWith('/') ? url : `/${url}`;
        if (shown.getAttribute('src') !== srcAttr) shown.setAttribute('src', srcAttr);
      }
    };

    this.own(watch(client.timeline_url, apply));
    this.own(() => {
      abort();
      currentUrl = null;
      loadedUrl = null;
      setData(this, 'timeline', null);
      setData(this, 'error', null);
      shown.data = null;
      shown.removeAttribute('src');
    });
  }
}
