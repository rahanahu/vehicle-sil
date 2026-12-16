// The parts of the scenario: choose the one of the next run, choose its variant and case, show the result and timeline.
import { caseOptionsFor, onUiTextChange, uiText, watch } from '../index';
import type { Front, ScenarioParamValue } from '../index';
import { invalidateIntentForEffectiveFileChange, registerFileInvalidator } from './page-intent';
import type { IntentPatch } from './page-intent';
import { Part, h, setData } from './part';

function formatParamValue(value: ScenarioParamValue): string {
  return typeof value === 'string' ? value : String(value);
}

/** `<vsil-scenario-select>`: chooses the scenario of the next run, among the scenarios next to the run's configuration file. */
export class VsilScenarioSelectElement extends Part {
  static override observedAttributes = ['file'];

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
    const select = h('select', {}, new Option(uiText('no-scenario'), ''));
    root.append(select);
    select.addEventListener('change', () =>
      intentStore.update({ scenario: select.value, case: '' }),
    );
    let lastFile: string | null | undefined;
    let fetchedFile: string | null | undefined;
    let lastScenario = intentStore.get().scenario ?? '';
    let requestSeq = 0;
    const effectiveFile = () =>
      (this.getAttribute('file') || null) ?? intentStore.getFile() ?? client.status.get().file;
    const resetDom = () => {
      select.replaceChildren(new Option(uiText('no-scenario'), ''));
      select.value = '';
    };
    const invalidateForFileChange = (
      nextFile: string | null,
      prevFile: string | null | undefined,
      apply: (patch: IntentPatch) => void,
    ) => {
      const prevScenario = lastScenario;
      lastFile = nextFile;
      fetchedFile = undefined;
      requestSeq++;
      const switchedFromFile = prevFile !== undefined && prevFile !== null && nextFile !== prevFile;
      resetDom();
      const currentScenario = intentStore.get().scenario ?? '';
      if (switchedFromFile && currentScenario !== '' && currentScenario === prevScenario) {
        lastScenario = '';
        apply({ scenario: '', case: '' });
      } else if (nextFile === null && (intentStore.get().scenario || intentStore.get().case)) {
        lastScenario = '';
        apply({ scenario: '', case: '' });
      } else {
        lastScenario = currentScenario;
      }
    };
    this.own(
      registerFileInvalidator(intentStore, (silentUpdate) => {
        if (!alive()) return;
        const nextFile = effectiveFile();
        if (nextFile === lastFile) return;
        invalidateForFileChange(nextFile, lastFile, silentUpdate);
      }),
    );
    const refresh = () => {
      if (!alive()) return;
      const nextFile = effectiveFile();
      if (nextFile !== lastFile) {
        if (lastFile !== undefined) {
          invalidateIntentForEffectiveFileChange(intentStore);
        } else {
          invalidateForFileChange(nextFile, lastFile, (patch) => intentStore.update(patch));
        }
        if (!alive() || effectiveFile() !== nextFile) return;
      }
      if (nextFile === fetchedFile) {
        const wanted = intentStore.get().scenario ?? '';
        lastScenario = wanted;
        select.value = wanted;
        return;
      }
      fetchedFile = nextFile;
      const asked = nextFile;
      const seq = ++requestSeq;
      if (asked === null) {
        resetDom();
        if (intentStore.get().scenario || intentStore.get().case) {
          lastScenario = '';
          intentStore.update({ scenario: '', case: '' });
        }
        return;
      }
      lastScenario = intentStore.get().scenario ?? '';
      client.scenarios({ file: asked }).then(
        (scenarios) => {
          if (!alive() || lastFile !== asked || seq !== requestSeq) return;
          select.replaceChildren(new Option(uiText('no-scenario'), ''));
          for (const scenario of scenarios) select.add(new Option(scenario.name, scenario.path));
          const wanted = intentStore.get().scenario ?? '';
          select.value = wanted;
          if (select.value !== wanted) {
            lastScenario = '';
            intentStore.update({ scenario: '', case: '' });
          } else {
            lastScenario = wanted;
          }
        },
        () => {
          if (!alive() || lastFile !== asked || seq !== requestSeq) return;
          resetDom();
          if (intentStore.get().scenario || intentStore.get().case) {
            lastScenario = '';
            intentStore.update({ scenario: '', case: '' });
            if (!alive() || lastFile !== asked || seq !== requestSeq) return;
          }
          // Reset `fetchedFile` after clearing so a subsequent status transition can retry without looping immediately.
          fetchedFile = undefined;
        },
      );
    };
    this.own(intentStore.subscribe(refresh));
    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') first.textContent = uiText('no-scenario');
      }),
    );
    this.own(watch(client.status, refresh));
  }
}

/** `<vsil-variant-select>`: chooses the variant of the configuration file for the next run. */
export class VsilVariantSelectElement extends Part {
  static override observedAttributes = ['file'];

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
    const select = h('select', { disabled: '' }, new Option(uiText('no-variants'), ''));
    root.append(select);
    setData(this, 'variants', 'none');
    select.addEventListener('change', () => intentStore.update({ variant: select.value }));

    let lastFile: string | null | undefined;
    let fetchedFile: string | null | undefined;
    let lastVariant = intentStore.get().variant ?? '';
    let loaded = false;
    let controller: AbortController | null = null;
    const effectiveFile = () =>
      (this.getAttribute('file') || null) ?? intentStore.getFile() ?? client.status.get().file;
    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };
    const resetDom = () => {
      loaded = false;
      select.replaceChildren(new Option(uiText('no-variants'), ''));
      select.disabled = true;
      setData(this, 'variants', 'none');
    };
    const clear = () => {
      resetDom();
      lastVariant = '';
      if (intentStore.get().variant) intentStore.update({ variant: '' });
    };
    const invalidateForFileChange = (
      nextFile: string | null,
      prevFile: string | null | undefined,
      apply: (patch: IntentPatch) => void,
    ) => {
      const prevVariant = lastVariant;
      lastFile = nextFile;
      fetchedFile = undefined;
      resetDom();
      if (!nextFile) {
        lastVariant = '';
        if (intentStore.get().variant) apply({ variant: '' });
      } else {
        const switchedFromFile =
          prevFile !== undefined && prevFile !== null && nextFile !== prevFile;
        const currentVariant = intentStore.get().variant ?? '';
        if (switchedFromFile && currentVariant !== '' && currentVariant === prevVariant) {
          lastVariant = '';
          apply({ variant: '' });
        } else {
          lastVariant = currentVariant;
        }
      }
      // Abort last so synchronous abort listeners reentering `setFile()`/`reset()` are never clobbered.
      abort();
    };
    this.own(
      registerFileInvalidator(intentStore, (silentUpdate) => {
        if (!alive()) return;
        const nextFile = effectiveFile();
        if (nextFile === lastFile) return;
        invalidateForFileChange(nextFile, lastFile, silentUpdate);
      }),
    );
    const refresh = () => {
      if (!alive()) return;
      const file = effectiveFile();
      if (file !== lastFile) {
        if (lastFile !== undefined) {
          invalidateIntentForEffectiveFileChange(intentStore);
        } else {
          invalidateForFileChange(file, lastFile, (patch) => intentStore.update(patch));
        }
        if (!alive() || lastFile !== file) return;
      }
      if (file === fetchedFile) {
        const wanted = intentStore.get().variant ?? '';
        const valid = [...select.options].some((o) => o.value === wanted && !o.disabled);
        if (valid) {
          select.value = wanted;
          lastVariant = wanted;
        } else if (loaded) {
          select.value = '';
          lastVariant = '';
          if (wanted !== '') intentStore.update({ variant: '' });
        } else {
          lastVariant = wanted;
        }
        return;
      }
      fetchedFile = file;
      abort();
      if (!file) {
        clear();
        return;
      }
      resetDom();
      lastVariant = intentStore.get().variant ?? '';
      const nextController = new AbortController();
      controller = nextController;
      client.check({}, { file, signal: nextController.signal }).then(
        (checked) => {
          if (!alive() || lastFile !== file || nextController.signal.aborted) return;
          const variants = checked.variants ?? [];
          if (variants.length === 0) {
            clear();
            if (!alive() || lastFile !== file || nextController.signal.aborted) return;
            loaded = true;
            return;
          }
          select.replaceChildren(new Option(uiText('choose-variant'), ''));
          for (const variant of variants) select.add(new Option(variant, variant));
          select.disabled = false;
          loaded = true;
          setData(this, 'variants', 'available');
          const wanted = intentStore.get().variant ?? '';
          const valid = wanted === '' || variants.includes(wanted);
          select.value = valid ? wanted : '';
          lastVariant = valid ? wanted : '';
          if (!valid) intentStore.update({ variant: '' });
        },
        () => {
          if (!alive() || lastFile !== file || nextController.signal.aborted) return;
          clear();
          if (!alive() || lastFile !== file || nextController.signal.aborted) return;
          fetchedFile = undefined;
        },
      );
    };

    this.own(intentStore.subscribe(refresh));
    this.own(watch(client.status, refresh));
    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') {
          first.textContent = select.disabled ? uiText('no-variants') : uiText('choose-variant');
        }
      }),
    );
    this.own(() => {
      abort();
      setData(this, 'variants', null);
    });
  }
}

/** `<vsil-case-select>`: chooses the named case of the selected scenario for the next run. */
export class VsilCaseSelectElement extends Part {
  static override observedAttributes = ['file'];

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  constructor() {
    super();
    this.upgrade('file');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
    const select = h('select', { disabled: '' }, new Option(uiText('no-cases'), ''));
    root.append(select);
    setData(this, 'cases', 'none');
    select.addEventListener('change', () => intentStore.update({ case: select.value }));

    let key: string | null = null;
    let lastFile: string | null | undefined;
    let lastCase = intentStore.get().case ?? '';
    let loaded = false;
    let controller: AbortController | null = null;
    const effectiveFile = () =>
      (this.getAttribute('file') || null) ?? intentStore.getFile() ?? client.status.get().file;
    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };
    const resetDom = () => {
      loaded = false;
      select.replaceChildren(new Option(uiText('no-cases'), ''));
      select.disabled = true;
      setData(this, 'cases', 'none');
    };
    const clear = () => {
      resetDom();
      lastCase = '';
      if (intentStore.get().case) intentStore.update({ case: '' });
    };
    const invalidateForFileChange = (
      nextFile: string | null,
      prevFile: string | null | undefined,
      apply: (patch: IntentPatch) => void,
    ) => {
      const prevCase = lastCase;
      lastFile = nextFile;
      key = null;
      resetDom();
      if (!nextFile) {
        lastCase = '';
        if (intentStore.get().case) apply({ case: '' });
      } else {
        const switchedFromFile =
          prevFile !== undefined && prevFile !== null && nextFile !== prevFile;
        const currentCase = intentStore.get().case ?? '';
        if (switchedFromFile && currentCase !== '' && currentCase === prevCase) {
          lastCase = '';
          apply({ case: '' });
        } else {
          lastCase = currentCase;
        }
      }
      // Abort last so synchronous abort listeners reentering `setFile()`/`reset()` are never clobbered.
      abort();
    };
    this.own(
      registerFileInvalidator(intentStore, (silentUpdate) => {
        if (!alive()) return;
        const nextFile = effectiveFile();
        if (nextFile === lastFile) return;
        invalidateForFileChange(nextFile, lastFile, silentUpdate);
      }),
    );
    const refresh = () => {
      if (!alive()) return;
      const file = effectiveFile();
      if (file !== lastFile) {
        if (lastFile !== undefined) {
          invalidateIntentForEffectiveFileChange(intentStore);
        } else {
          invalidateForFileChange(file, lastFile, (patch) => intentStore.update(patch));
        }
        if (!alive() || lastFile !== file) return;
      }
      const intent = intentStore.get();
      const scenario = intent.scenario ?? '';
      const variant = intent.variant ?? '';
      const nextKey = `${file ?? ''}\u0000${scenario}\u0000${variant}`;
      if (nextKey === key) {
        const wanted = intent.case ?? '';
        const valid = [...select.options].some((o) => o.value === wanted && !o.disabled);
        if (valid) {
          select.value = wanted;
          lastCase = wanted;
        } else if (loaded) {
          select.value = '';
          lastCase = '';
          if (wanted !== '') intentStore.update({ case: '' });
        } else {
          lastCase = wanted;
        }
        return;
      }
      key = nextKey;
      abort();
      if (!file || !scenario) {
        clear();
        return;
      }
      resetDom();
      lastCase = intent.case ?? '';
      const nextController = new AbortController();
      controller = nextController;
      const checkIntent = variant ? { scenario, variant } : { scenario };
      client.check(checkIntent, { file, signal: nextController.signal }).then(
        (checked) => {
          if (!alive() || key !== nextKey || nextController.signal.aborted) return;
          const activeVariant = variant || (checked.variant ?? '');
          const options = caseOptionsFor(checked.scenario, activeVariant);
          if (options.length === 0) {
            clear();
            if (!alive() || key !== nextKey || nextController.signal.aborted) return;
            loaded = true;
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
          loaded = true;
          setData(this, 'cases', 'available');
          const wanted = intentStore.get().case ?? '';
          const valid = [...select.options].some((o) => o.value === wanted && !o.disabled);
          select.value = valid ? wanted : '';
          lastCase = valid ? wanted : '';
          if (!valid && wanted !== '') intentStore.update({ case: '' });
        },
        () => {
          if (!alive() || key !== nextKey || nextController.signal.aborted) return;
          clear();
          if (!alive() || key !== nextKey || nextController.signal.aborted) return;
          // Clear key after clear() so clearing intentStore.case does not immediately re-trigger a retry loop,
          // while allowing a subsequent status or intent transition to recover cleanly.
          key = null;
        },
      );
    };

    this.own(intentStore.subscribe(refresh));
    this.own(watch(client.status, refresh));
    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (first && first.value === '') {
          first.textContent = select.disabled ? uiText('no-cases') : uiText('choose-case');
        }
      }),
    );
    this.own(() => {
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
