import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import {
  watch,
  type Front,
  type ManualInputs,
  type RunInputPin,
  type VariableInfo,
  type WriteValue,
} from '@vehicle-sil/gui-client';
import {
  createVariableEditor,
  type VariableEditor,
  type VariableEditorState,
} from '@vehicle-sil/gui-client/ui';

const onVisibility = new WeakMap<Element, (visible: boolean) => void>();
const OUTPUT_REFRESH_MS = 150;
const viewport = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) onVisibility.get(entry.target)?.(entry.isIntersecting);
  },
  { rootMargin: '150px' },
);

@Component({
  selector: 'app-io-row',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="signal" [attr.data-inactive]="view()?.stale || view()?.availability === 'inactive'">
      <span
        class="signal-name"
        tabindex="0"
        [title]="info().name + (info().description ? ' — ' + info().description : '')"
        >{{ info().name }}</span
      >
      <div class="value">
        @if (info().writable) {
          @for (pin of [operationPin()]; track pin) {
            @switch (info().type) {
              @case ('bool') {
                <input
                  class="switch"
                  type="checkbox"
                  switch
                  role="switch"
                  [attr.aria-label]="info().name"
                  [checked]="switchValue() === true"
                  [disabled]="blocked()"
                  [attr.aria-disabled]="switchWaiting() || null"
                  [attr.aria-busy]="switchWaiting() || null"
                  [title]="view()?.why?.message ?? ''"
                  (click)="toggle($event, pin)"
                />
                <span class="switch-state">{{ view()?.value == null ? '—' : lampText() }}</span>
              }
              @case ('enum') {
                <select
                  [attr.aria-label]="info().name"
                  [disabled]="blocked()"
                  [title]="view()?.why?.message ?? ''"
                  (change)="send(+$any($event.target).value, pin)"
                >
                  <option disabled [selected]="shown() == null">—</option>
                  @for (item of info().enum; track item.value) {
                    <option [value]="item.value" [selected]="shown() === item.value">
                      {{ item.name }}
                    </option>
                  }
                </select>
              }
              @default {
                @if (info().min != null && info().max != null && info().min! < info().max!) {
                  <input
                    type="range"
                    [attr.aria-label]="'Adjust ' + info().name"
                    [min]="info().min!"
                    [max]="info().max!"
                    [step]="info().step ?? (info().type === 'integer' ? 1 : 'any')"
                    [value]="shown() ?? info().min!"
                    [disabled]="blocked()"
                    [title]="view()?.why?.message ?? ''"
                    (input)="edit($any($event.target).value)"
                    (change)="send($any($event.target).valueAsNumber, pin)"
                  />
                }
                <input
                  type="number"
                  [attr.aria-label]="info().name"
                  [disabled]="blocked()"
                  [min]="info().min"
                  [max]="info().max"
                  [step]="info().type === 'integer' ? 1 : 'any'"
                  [value]="draft() ?? focusValue() ?? shownText()"
                  (focus)="beginFocus($any($event.target))"
                  (input)="edit($any($event.target).value)"
                  (blur)="endFocus($any($event.target))"
                  (keydown.enter)="commit($any($event.target), pin)"
                  (keydown.escape)="cancelEdit($any($event.target))"
                  [title]="view()?.why?.message ?? ''"
                />
                <span>{{ info().unit }}</span>
              }
            }
          }
        } @else if (info().type === 'bool') {
          <span
            class="lamp"
            [attr.data-on]="view()?.value === true"
            [attr.data-missing]="view()?.value == null"
            role="img"
            [attr.aria-label]="lampText()"
            [title]="lampText()"
          ></span>
        } @else {
          <span>{{ view()?.text || '—' }} {{ info().unit }}</span>
        }
      </div>
      @if (pending() !== null) {
        <span class="write-status" role="status"
          >Unsent edit · Received: {{ view()?.text || '—' }}</span
        >
      } @else if (view()?.writing) {
        <span class="write-status" role="status">Write pending</span>
      } @else if (error()) {
        <span
          class="write-error"
          [class.switch-error]="info().type === 'bool'"
          role="status"
          [title]="error()"
          >{{ uncertain() ? 'Write outcome unknown' : 'Write failed' }}</span
        >
      }
      <span class="signal-actions">
        <button
          type="button"
          [attr.aria-label]="(pinned() ? 'Unpin ' : 'Pin ') + info().name"
          (click)="pin.emit()"
        >
          {{ pinned() ? 'Unpin' : 'Pin' }}
        </button>
        <button
          type="button"
          [attr.aria-label]="'Add ' + info().name + ' to waveforms'"
          (click)="trace.emit()"
        >
          + Wave
        </button>
      </span>
    </div>
  `,
})
export class IoRow {
  readonly front = input.required<Front>();
  readonly manual = input.required<ManualInputs>();
  readonly operationPin = input.required<RunInputPin>();
  readonly peer = input.required<string>();
  readonly info = input.required<VariableInfo>();
  readonly pinned = input.required<boolean>();
  readonly running = input.required<boolean>();
  readonly pin = output();
  readonly trace = output();
  private readonly editor = signal<VariableEditor | null>(null);
  private readonly editing = signal<VariableEditorState | null>(null);
  readonly view = computed(() => this.editing()?.view ?? null);
  readonly error = computed(() => this.view()?.problem?.message ?? '');
  readonly uncertain = computed(() => {
    const view = this.view();
    return (
      view?.write_phase === 'unknown' ||
      ['no-answer', 'closed'].includes(view?.write_status.kind ?? '')
    );
  });
  private readonly manualRevision = signal(0);
  private readonly ref = computed(() => ({ peer: this.peer(), name: this.info().name }), {
    equal: (a, b) => a.peer === b.peer && a.name === b.name,
  });
  readonly pending = computed(() => {
    this.manualRevision();
    return this.manual().pending(this.ref());
  });
  readonly shown = computed(() => this.pending() ?? this.editing()?.shown ?? null);
  readonly shownText = computed(() => {
    const value = this.shown();
    return value == null ? '' : String(value);
  });
  readonly switchValue = computed(() => this.pending() ?? this.view()?.value ?? null);
  readonly switchWaiting = computed(() => this.editing()?.waiting ?? false);
  readonly blocked = computed(() => {
    this.manualRevision();
    return !this.editing()?.canWrite || this.manual().busy;
  });
  readonly focusValue = linkedSignal({
    source: () =>
      [this.operationPin(), this.peer(), this.info().name, this.blocked(), this.pending()] as const,
    computation: (): string | null => null,
  });
  readonly draft = linkedSignal({
    source: () => [this.operationPin(), this.peer(), this.info().name, this.blocked()] as const,
    computation: (): string | null => null,
  });
  readonly lampText = computed(() =>
    this.view()?.value == null ? 'No sample' : this.view()?.value ? 'ON' : 'OFF',
  );

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly visible = signal(false);

  constructor() {
    effect((cleanup) => {
      const stop = watch(this.manual().changes, (value) => this.manualRevision.set(value));
      cleanup(stop);
    });
    effect((cleanup) => {
      const editor = createVariableEditor(this.front(), this.ref());
      this.editor.set(editor);
      cleanup(() => {
        editor.close();
        this.editor.set(null);
        this.editing.set(null);
        this.clearEdit();
      });
    });
    effect((cleanup) => {
      onVisibility.set(this.host, (visible) => this.visible.set(visible));
      viewport.observe(this.host);
      cleanup(() => {
        viewport.unobserve(this.host);
        onVisibility.delete(this.host);
      });
    });
    effect(() => this.editor()?.setVisible(this.visible()));
    effect((cleanup) => {
      const editor = this.editor();
      if (!editor || !this.visible()) return;
      const throttle = !this.info().writable && this.running();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let latest: VariableEditorState | undefined;
      let previous: VariableEditorState | undefined;
      const stop = watch(editor.state, (value) => {
        if (
          !throttle ||
          !previous ||
          value.view.condition.kind !== previous.view.condition.kind ||
          value.view.availability !== previous.view.availability
        ) {
          clearTimeout(timer);
          timer = undefined;
          previous = value;
          this.editing.set(value);
          return;
        }
        latest = value;
        timer ??= setTimeout(() => {
          timer = undefined;
          if (!latest) return;
          previous = latest;
          this.editing.set(latest);
        }, OUTPUT_REFRESH_MS);
      });
      cleanup(() => {
        clearTimeout(timer);
        stop();
      });
    });
  }

  toggle(event: MouseEvent, pin = this.operationPin()) {
    event.preventDefault();
    if (!this.blocked()) void this.send(this.switchValue() !== true, pin);
  }

  beginFocus(element: HTMLInputElement) {
    if (this.focusValue() === null) {
      this.focusValue.set(element.value);
    }
  }

  commit(element: HTMLInputElement, pin = this.operationPin()) {
    if (element.validity.badInput) {
      element.reportValidity();
      return;
    }
    if (this.draft() === null) {
      const text = this.shownText();
      if (element.value !== text) {
        element.value = text;
      }
      if (element.ownerDocument.activeElement === element) {
        this.focusValue.set(text);
      }
      return;
    }
    if (!element.reportValidity()) return;
    const value = element.valueAsNumber;
    const result = this.send(value, pin);
    if (result === 'staged' && element.ownerDocument.activeElement === element) {
      this.focusValue();
      this.focusValue.set(String(value));
    } else if (result === 'refused') {
      const text = this.shownText();
      element.value = text;
      this.focusValue.set(element.ownerDocument.activeElement === element ? text : null);
    }
  }

  edit(value: string) {
    this.draft.set(value);
  }

  cancelEdit(element: HTMLInputElement) {
    const text = this.shownText();
    element.value = text;
    this.draft.set(null);
    this.focusValue.set(element.ownerDocument.activeElement === element ? text : null);
  }

  endFocus(element: HTMLInputElement) {
    this.draft.set(null);
    this.focusValue.set(null);
    const text = this.shownText();
    if (element.value !== text || element.validity.badInput) {
      element.value = text;
    }
  }

  clearEdit() {
    this.draft.set(null);
  }

  send(value: WriteValue, pin = this.operationPin()): 'running' | 'staged' | 'refused' {
    const result = this.manual().stage(this.ref(), value, pin);
    if (result === 'staged' || (result === 'running' && this.editor()?.write(value))) {
      this.clearEdit();
    } else if (result === 'refused') {
      this.clearEdit();
    }
    return result;
  }
}
