import { Readable, Writable, subscribeReadable } from './values';
import { WriteBlock, WriteValue, hasRange, sameCondition } from './variable-state';
import type {
  HistoryPoint,
  VariableInfo,
  VariableReading,
  VariableRef,
  VariableWatch,
} from './variables';
import type {
  BindOptions,
  BindingSources,
  BoundVariable,
  VariableBinding,
} from './variable-binding-types';
import type { Reason } from './session-state';

export interface WidgetBinderHost {
  readonly sources: BindingSources;
  snapshotFor(ref: VariableRef, reading?: VariableReading): BoundVariable;
  launcherReason(): Reason | null;
  onChange(ref: VariableRef, listener: () => void): () => void;
  onCompoundChange(listener: () => void): () => void;
  write(ref: VariableRef, value: WriteValue): void;
  reject(ref: VariableRef, message: string): void;
  clearInvalid(ref: VariableRef): void;
}

export function sameBound(a: BoundVariable, b: BoundVariable): boolean {
  return (
    a.info === b.info &&
    a.availability === b.availability &&
    a.reading === b.reading &&
    a.block === b.block &&
    a.launcherReason?.code === b.launcherReason?.code &&
    a.launcherReason?.message === b.launcherReason?.message &&
    a.writeStatus === b.writeStatus &&
    a.pending === b.pending &&
    sameCondition(a.condition, b.condition)
  );
}

/** One bind. Rebuilds state whenever the client's state or the write status changes. */
export class Binding implements VariableBinding {
  readonly state: Readable<BoundVariable>;
  private readonly value: Writable<BoundVariable>;
  private readonly stops: (() => void)[] = [];
  private watch: VariableWatch | null = null;
  private stopWatch: (() => void) | null = null;
  private open = true;

  constructor(
    private readonly binder: WidgetBinderHost,
    readonly ref: VariableRef,
    private readonly options: BindOptions,
  ) {
    const { sources } = binder;
    if (options.visible ?? true) this.openWatch();
    this.value = new Writable(this.compute(), sameBound, sources.onError);
    const refresh = () => this.refresh();
    this.stops.push(
      sources.variables.state.subscribe(refresh),
      sources.ready.subscribe(refresh),
      sources.session.subscribe(refresh),
      binder.onChange(ref, refresh),
      binder.onCompoundChange(refresh),
    );
    const getState = (): BoundVariable => {
      this.refresh();
      return this.value.get();
    };
    this.state = {
      // Built from the current state on every read (never returns a stale status, even if another subscriber was called
      // first)
      get: getState,
      subscribe: (listener, subOptions) =>
        subscribeReadable(
          {
            get: getState,
            subscribeRaw: (fn) =>
              this.value.subscribe((v) => {
                if (!this.open) return;
                fn(v);
              }),
          },
          listener,
          subOptions,
        ),
    };
  }

  private refresh(): void {
    if (this.open) this.value.set(this.compute());
  }

  private compute(): BoundVariable {
    const { binder, ref } = this;
    const base = binder.snapshotFor(ref, this.watch?.value(ref));
    const block = this.blockOf(base.block, base.info, base.reading, base.pending);
    if (block === base.block) return base;
    return {
      ...base,
      block,
      launcherReason: block === 'launcher' ? binder.launcherReason() : null,
    };
  }

  private blockOf(
    base: WriteBlock | null,
    info: VariableInfo | undefined,
    reading: VariableReading | undefined,
    pending: WriteValue | null,
  ): WriteBlock | null {
    if (base !== null) return base;
    if (this.options.needsRange && info && !hasRange(info)) return 'no-range';
    if (this.options.needsValue && reading === undefined && pending === null) return 'no-value';
    return null;
  }

  private openWatch(): void {
    const { periodMs, history } = this.options;
    const watch = this.binder.sources.variables.watch([this.ref], { periodMs, history });
    this.watch = watch;
    this.stopWatch = watch.values.subscribe(() => this.refresh());
  }

  private closeWatch(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    this.watch?.close();
    this.watch = null;
  }

  history(): HistoryPoint[] {
    return this.options.history && this.watch ? this.watch.history(this.ref) : [];
  }

  write(value: WriteValue): void {
    if (!this.open) return;
    if (this.compute().block !== null) return;
    this.binder.write(this.ref, value);
  }

  reject(message: string): void {
    if (this.open) this.binder.reject(this.ref, message);
  }

  clearInvalid(): void {
    if (this.open) this.binder.clearInvalid(this.ref);
  }

  setVisible(visible: boolean): void {
    if (!this.open || visible === (this.watch !== null)) return;
    if (visible) this.openWatch();
    else this.closeWatch();
    this.refresh();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    for (const stop of this.stops) stop();
    this.closeWatch();
  }
}
