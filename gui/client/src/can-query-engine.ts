/**
 * Internal unified scan-continuation, paging, window-trimming, and time/sequence-jump engine
 * shared by the Raw CAN frame and reconstructed J1939 message streams in `CanQueryController`.
 *
 * Parameterized by filter type (`TFilter`), wire item (`TRawItem`), materialized item (`TItem`),
 * cursor type (`TCursor`, e.g. raw `number` `seq` vs J1939 `{ atNs, seq }`), and response type.
 * Not part of the public `@vehicle-sil/gui-client` API.
 */

import type { CanRetention, CanScanDirection } from './protocol';

/** Common virtual-time bound fields shared by raw and J1939 query filters. */
export interface TimeBoundFilter {
  from_ns?: bigint | number;
  to_ns?: bigint | number;
  from_ms?: number;
  to_ms?: number;
}

/** Structural equivalent of `CanQueryProgress` (avoids circular imports with `can-query.ts`). */
export interface StreamProgress {
  readonly active: boolean;
  readonly direction: CanScanDirection;
  readonly scannedChunks: number;
  readonly skippedChunks: number;
  readonly totalChunksInRange: number;
  readonly cursorSeq: number | null;
}

/** Common pagination/scan metadata carried by both raw and J1939 query responses. */
export interface ScanPageResponse<TRawItem> {
  readonly retention: CanRetention;
  readonly items: readonly TRawItem[];
  readonly has_more: boolean;
  readonly scan_limited: boolean;
  readonly scanned_chunks: number;
  readonly skipped_chunks: number;
  readonly total_chunks_in_range: number;
  readonly requested_evicted: boolean;
}

/** Accumulated outcome of a single `runScanLoop` invocation. */
export interface ScanAccumulation<TRawItem, TCursor, TResponse> {
  readonly items: readonly TRawItem[];
  readonly lastResponse: TResponse | null;
  readonly nextCursor: TCursor | null;
  readonly anyRequestedEvicted: boolean;
  readonly skippedFrames: number;
  readonly cancelled: boolean;
}

/** Per-hop partial window update emitted while a multi-hop scan is still in flight. */
export interface StreamHopUpdate<TItem> {
  readonly items?: readonly TItem[];
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
}

/** Kind of stream operation completing a query. */
export type StreamOperationKind = 'latest' | 'older' | 'newer' | 'jump';

/** Bounded window and continuation limits shared across streams. */
export interface QueryStreamLimits {
  readonly maxWindowRows: number;
  readonly defaultPageSize: number;
  readonly defaultScanLimitChunks: number;
  readonly maxScanHops: number;
  readonly defaultMaxPredicatePages: number;
}

/** Common fetch options accepted by paging and jump operations. */
export interface QueryStreamFetchOptions<TItem> {
  readonly pageSize?: number;
  readonly scanLimitChunks?: number;
  readonly predicate?: (item: TItem) => boolean;
  readonly maxPredicatePages?: number;
  readonly silent?: boolean;
}

/** Request payload passed to `QueryStreamAdapter.fetchPage`. */
export interface StreamPageRequest<TFilter, TCursor> {
  readonly filter: Readonly<TFilter>;
  readonly direction: CanScanDirection;
  readonly limit: number;
  readonly scanLimitChunks: number;
  readonly afterCursor?: TCursor;
  readonly beforeCursor?: TCursor;
}

/** Snapshot projection of one stream's fields from the shared controller state. */
export interface StreamStateView<TFilter, TItem> {
  readonly filter: Readonly<TFilter>;
  readonly items: readonly TItem[];
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly requestedEvicted: boolean;
  readonly active: boolean;
  readonly loaded: boolean;
}

/** Parameters for `QueryStreamEngine.executeJump`. */
export interface StreamJumpPlan<TFilter, TItem, TCursor, TState> {
  readonly runId: string;
  readonly prevState: TState;
  readonly activeFilter: Readonly<TFilter>;
  readonly activePredicate: ((item: TItem) => boolean) | undefined;
  readonly forwardFilter: TFilter;
  readonly forwardAfterCursor?: TCursor;
  readonly forwardPageSize: number;
  readonly allowBackwardFallback: boolean;
  readonly backwardFilter: TFilter;
  readonly backwardBeforeCursor?: TCursor;
  readonly backwardPageSize: number;
  readonly contextBeforeBudget: number;
  readonly scanLimitChunks: number;
  readonly maxPredicatePages: number;
}

/** Minimal store access shared by every stream engine on a controller. */
export interface StreamStateAccess<TState> {
  get(): TState;
  patch(update: Partial<TState>): void;
}

/** Adapter binding a stream (Raw CAN frames or reconstructed J1939 messages) to `QueryStreamEngine`. */
export interface QueryStreamAdapter<
  TFilter extends TimeBoundFilter,
  TRawItem,
  TItem,
  TCursor,
  TResponse extends ScanPageResponse<TRawItem>,
  TState extends { readonly runId: string | null; readonly retention: CanRetention | null },
> {
  isSupported(): boolean;
  readView(state: TState): StreamStateView<TFilter, TItem>;
  cloneFilter(filter?: TFilter): Readonly<TFilter>;
  materialize(rawItems: readonly TRawItem[]): readonly TItem[];
  filterRawItems(
    rawItems: readonly TRawItem[],
    predicate: (item: TItem) => boolean,
  ): readonly TRawItem[];
  mergeAscending(older: readonly TItem[], newer: readonly TItem[]): readonly TItem[];
  boundBeforeItems(
    rawItems: readonly TRawItem[],
    beforeBudget: number,
  ): { readonly items: readonly TItem[]; readonly trimmedOlder: boolean };
  cursorOfItem(item: TItem): TCursor;
  cursorLess(a: TCursor, b: TCursor): boolean;
  cursorSeqOf(cursor: TCursor | null): number | null;
  extractNextCursor(resp: TResponse, direction: CanScanDirection): TCursor | null;
  responseHasMore(resp: TResponse | null): boolean;
  fetchPage(
    runId: string,
    request: StreamPageRequest<TFilter, TCursor>,
    signal: AbortSignal,
  ): Promise<TResponse>;
  skippedFramesOf?(resp: TResponse): number;
  hasOlderAfterBackward(
    last: TResponse | null,
    nextOlderCursor: TCursor | null,
    retention: CanRetention | null,
    contextBeforeMode: boolean,
  ): boolean;
  hasOlderBeforeForwardStart(firstItem: TItem | null, retention: CanRetention | null): boolean;
  shouldFetchContextBefore(firstForward: TItem, retention: CanRetention | null): boolean;
  resolveBackwardFallbackNewer(
    forwardHasNewer: boolean,
    forwardNextCursor: TCursor | null,
    windowItems: readonly TItem[],
    retention: CanRetention | null,
  ): { readonly hasNewer: boolean; readonly newerCursor: TCursor | null };
  makeStartPatch(
    kind: StreamOperationKind,
    filter: Readonly<TFilter>,
    silent: boolean,
    baseItems?: readonly TItem[],
  ): Partial<TState>;
  makeHopPatch(
    update: StreamHopUpdate<TItem> | undefined,
    retention: CanRetention,
    requestedEvicted: boolean,
    progress: StreamProgress,
  ): Partial<TState>;
  makeFinalPatch(params: {
    readonly kind: StreamOperationKind;
    readonly items: readonly TItem[];
    readonly hasOlder: boolean;
    readonly hasNewer: boolean;
    readonly retention: CanRetention | null;
    readonly requestedEvicted: boolean;
    readonly skippedFrames: number;
    readonly prevState: TState;
  }): Partial<TState>;
  makeCancelPatch(): Partial<TState>;
  makeErrorPatch(error: unknown, silent: boolean): Partial<TState>;
}

/** Normalizes an optional positive integer option, returning `fallback` when invalid or omitted. */
export function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/** Keeps the oldest `maxWindowRows` elements (trimming the newer/tail end). */
export function keepFirstWindow<T>(items: readonly T[], maxWindowRows: number): readonly T[] {
  return items.length <= maxWindowRows ? items : items.slice(0, maxWindowRows);
}

/** Keeps the newest `maxWindowRows` elements (trimming the older/head end). */
export function keepLastWindow<T>(items: readonly T[], maxWindowRows: number): readonly T[] {
  return items.length <= maxWindowRows ? items : items.slice(items.length - maxWindowRows);
}

/** Computes clamped `contextBefore` row budget so at least one focus row stays inside the window. */
export function computeBeforeBudget(
  contextBefore: number | undefined,
  pageSize: number,
  maxWindowRows: number,
): number {
  const raw =
    contextBefore !== undefined && Number.isFinite(contextBefore) && contextBefore > 0
      ? Math.floor(contextBefore)
      : 0;
  return raw > 0 ? Math.min(raw, Math.max(0, pageSize - 1), Math.max(0, maxWindowRows - 1)) : 0;
}

function msToNsBigInt(ms: number): bigint {
  const wholeMs = Math.trunc(ms);
  const fracNs = Math.round((ms - wholeMs) * 1_000_000);
  return BigInt(wholeMs) * 1_000_000n + BigInt(fracNs);
}

/** Builds a forward-jump filter starting at `targetMs`, clearing conflicting time bounds. */
export function buildJumpForwardFilter<T extends TimeBoundFilter>(
  activeFilter: Readonly<T>,
  targetMs: number,
): T {
  const next: T = { ...activeFilter, from_ms: targetMs };
  delete next.from_ns;
  if (next.to_ms !== undefined && next.to_ms < targetMs) delete next.to_ms;
  if (next.to_ns !== undefined) {
    const tooEarly =
      typeof next.to_ns === 'bigint'
        ? next.to_ns < msToNsBigInt(targetMs)
        : next.to_ns < targetMs * 1e6;
    if (tooEarly) delete next.to_ns;
  }
  return next;
}

/** Builds a backward-jump fallback filter ending at `targetMs`, clearing conflicting time bounds. */
export function buildJumpBackwardFilter<T extends TimeBoundFilter>(
  activeFilter: Readonly<T>,
  targetMs: number,
): T {
  const next: T = { ...activeFilter, to_ms: targetMs };
  delete next.to_ns;
  if (next.from_ms !== undefined && next.from_ms > targetMs) delete next.from_ms;
  if (next.from_ns !== undefined) {
    const tooLate =
      typeof next.from_ns === 'bigint'
        ? next.from_ns > msToNsBigInt(targetMs)
        : next.from_ns > targetMs * 1e6;
    if (tooLate) delete next.from_ns;
  }
  return next;
}

/** Returns a shallow copy of `activeFilter` with all virtual-time bounds removed. */
export function stripTimeBounds<T extends TimeBoundFilter>(activeFilter: Readonly<T>): T {
  const next: T = { ...activeFilter };
  delete next.from_ns;
  delete next.from_ms;
  delete next.to_ns;
  delete next.to_ms;
  return next;
}

/**
 * Monotonic generation + `AbortController` slot for cancelling and superseding async requests.
 */
export class RequestSlot {
  private gen = 0;
  private ac: AbortController | null = null;

  abort(): void {
    this.gen += 1;
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
  }

  start(): { readonly gen: number; readonly ac: AbortController } {
    this.abort();
    const gen = ++this.gen;
    const ac = new AbortController();
    this.ac = ac;
    return { gen, ac };
  }

  isCurrent(gen: number): boolean {
    return gen === this.gen;
  }

  clear(ac: AbortController): void {
    if (this.ac === ac) this.ac = null;
  }
}

/**
 * Stateful, generation-guarded query engine driving scan continuation, directional paging,
 * sliding-window trimming, and time/sequence jumps for one CAN query stream.
 */
export class QueryStreamEngine<
  TFilter extends TimeBoundFilter,
  TRawItem,
  TItem,
  TCursor,
  TResponse extends ScanPageResponse<TRawItem>,
  TState extends { readonly runId: string | null; readonly retention: CanRetention | null },
> {
  private readonly slot = new RequestSlot();
  private activePredicate: ((item: TItem) => boolean) | undefined = undefined;
  private olderCursor: TCursor | null = null;
  private newerCursor: TCursor | null = null;

  constructor(
    private readonly limits: QueryStreamLimits,
    private readonly stateAccess: StreamStateAccess<TState>,
    private readonly adapter: QueryStreamAdapter<
      TFilter,
      TRawItem,
      TItem,
      TCursor,
      TResponse,
      TState
    >,
  ) {}

  getActivePredicate(): ((item: TItem) => boolean) | undefined {
    return this.activePredicate;
  }

  getOlderCursor(): TCursor | null {
    return this.olderCursor;
  }

  setOlderCursor(cursor: TCursor | null): void {
    this.olderCursor = cursor;
  }

  setNewerCursor(cursor: TCursor | null): void {
    this.newerCursor = cursor;
  }

  abort(): void {
    this.slot.abort();
  }

  resetCursors(): void {
    this.activePredicate = undefined;
    this.olderCursor = null;
    this.newerCursor = null;
  }

  cancel(): void {
    this.abort();
    if (!this.adapter.readView(this.stateAccess.get()).active) return;
    this.stateAccess.patch(this.adapter.makeCancelPatch());
  }

  async queryLatest(filter?: TFilter, options: QueryStreamFetchOptions<TItem> = {}): Promise<void> {
    const prev = this.stateAccess.get();
    const runId = prev.runId;
    if (runId === null || !this.adapter.isSupported()) return;
    const cleanFilter = this.adapter.cloneFilter(filter);
    const activePredicate = options.predicate;
    const silent = options.silent === true && this.adapter.readView(prev).loaded;
    this.activePredicate = activePredicate;
    this.olderCursor = null;
    this.newerCursor = null;
    const { gen, ac } = this.startQuery(this.adapter.makeStartPatch('latest', cleanFilter, silent));
    const { pageSize, scanLimitChunks, maxPredicatePages } = this.resolveFetchParams(options);

    try {
      const scan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: cleanFilter,
        predicate: activePredicate,
        direction: 'backward',
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent,
        onHop: silent
          ? undefined
          : (partial) => {
              this.olderCursor = partial.nextCursor;
              return {
                items: keepLastWindow(
                  this.adapter.materialize(partial.items),
                  this.limits.maxWindowRows,
                ),
                hasOlder: partial.nextCursor !== null,
                hasNewer: false,
              };
            },
      });
      if (!this.isCurrent(gen, runId)) return;

      const { items, hasOlder, nextOlderCursor, retention } = this.finalizeBackwardWindow(scan);
      this.olderCursor = hasOlder ? nextOlderCursor : null;
      this.newerCursor = null;
      this.stateAccess.patch(
        this.adapter.makeFinalPatch({
          kind: 'latest',
          items,
          hasOlder,
          hasNewer: false,
          retention,
          requestedEvicted: scan.anyRequestedEvicted,
          skippedFrames: scan.skippedFrames,
          prevState: prev,
        }),
      );
    } catch (error) {
      this.handleError(gen, error, silent);
    } finally {
      this.slot.clear(ac);
    }
  }

  async loadOlder(params: {
    readonly prev: TState;
    readonly baseItems: readonly TItem[];
    readonly activeFilter: Readonly<TFilter>;
    readonly activePredicate: ((item: TItem) => boolean) | undefined;
    readonly beforeCursor: TCursor | undefined;
    readonly options?: QueryStreamFetchOptions<TItem>;
  }): Promise<number> {
    return this.loadAdjacent({
      direction: 'backward',
      prev: params.prev,
      baseItems: params.baseItems,
      activeFilter: params.activeFilter,
      activePredicate: params.activePredicate,
      cursor: params.beforeCursor,
      options: params.options ?? {},
    });
  }

  async loadNewer(
    options: QueryStreamFetchOptions<TItem> = {},
    defaultAfterCursorWhenEmpty?: TCursor,
  ): Promise<number> {
    const prev = this.stateAccess.get();
    const view = this.adapter.readView(prev);
    const activePredicate = 'predicate' in options ? options.predicate : this.activePredicate;
    const afterCursor =
      this.newerCursor ??
      (view.items.length > 0
        ? this.adapter.cursorOfItem(view.items[view.items.length - 1])
        : defaultAfterCursorWhenEmpty);
    return this.loadAdjacent({
      direction: 'forward',
      prev,
      baseItems: view.items,
      activeFilter: view.filter,
      activePredicate,
      cursor: afterCursor,
      options,
    });
  }

  async jumpToTime(
    targetMs: number,
    options: QueryStreamFetchOptions<TItem> & {
      filter?: TFilter;
      contextBefore?: number;
    } = {},
  ): Promise<void> {
    const prev = this.stateAccess.get();
    const runId = prev.runId;
    if (runId === null || !Number.isFinite(targetMs) || !this.adapter.isSupported()) return;
    const activeFilter =
      options.filter !== undefined
        ? this.adapter.cloneFilter(options.filter)
        : this.adapter.readView(prev).filter;
    const activePredicate =
      'predicate' in options
        ? options.predicate
        : options.filter !== undefined
          ? undefined
          : this.activePredicate;
    const cleanTargetMs = Math.max(0, targetMs);
    const { pageSize, scanLimitChunks, maxPredicatePages } = this.resolveFetchParams(options);
    const beforeBudget = computeBeforeBudget(
      options.contextBefore,
      pageSize,
      this.limits.maxWindowRows,
    );
    const forwardPageSize = beforeBudget > 0 ? Math.max(1, pageSize - beforeBudget) : pageSize;

    await this.executeJump({
      runId,
      prevState: prev,
      activeFilter,
      activePredicate,
      forwardFilter: buildJumpForwardFilter(activeFilter, cleanTargetMs),
      forwardPageSize,
      allowBackwardFallback: true,
      backwardFilter: buildJumpBackwardFilter(activeFilter, cleanTargetMs),
      backwardPageSize: pageSize,
      contextBeforeBudget: beforeBudget,
      scanLimitChunks,
      maxPredicatePages,
    });
  }

  async executeJump(plan: StreamJumpPlan<TFilter, TItem, TCursor, TState>): Promise<void> {
    const {
      runId,
      prevState,
      activeFilter,
      activePredicate,
      forwardFilter,
      forwardAfterCursor,
      forwardPageSize,
      allowBackwardFallback,
      backwardFilter,
      backwardBeforeCursor,
      backwardPageSize,
      contextBeforeBudget,
      scanLimitChunks,
      maxPredicatePages,
    } = plan;

    this.activePredicate = activePredicate;
    this.olderCursor = null;
    this.newerCursor = null;
    const { gen, ac } = this.startQuery(this.adapter.makeStartPatch('jump', activeFilter, false));

    try {
      const forwardScan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: forwardFilter,
        predicate: activePredicate,
        direction: 'forward',
        afterCursor: forwardAfterCursor,
        pageSize: forwardPageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent: false,
        onHop: (partial) => {
          this.newerCursor = partial.nextCursor;
          return {
            items: keepFirstWindow(
              this.adapter.materialize(partial.items),
              this.limits.maxWindowRows,
            ),
            hasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (!this.isCurrent(gen, runId)) return;

      const forwardLast = forwardScan.lastResponse;
      const forwardHasNewer =
        this.adapter.responseHasMore(forwardLast) &&
        (forwardScan.nextCursor !== null || forwardScan.items.length > 0);

      if (forwardScan.items.length === 0 && !forwardScan.cancelled && allowBackwardFallback) {
        const backwardScan = await this.runScanLoop(runId, gen, ac.signal, {
          filter: backwardFilter,
          predicate: activePredicate,
          direction: 'backward',
          beforeCursor: backwardBeforeCursor,
          pageSize: backwardPageSize,
          scanLimitChunks,
          maxPredicatePages,
          silent: false,
          onHop: (partial) => {
            this.olderCursor = partial.nextCursor;
            return {
              items: keepLastWindow(
                this.adapter.materialize(partial.items),
                this.limits.maxWindowRows,
              ),
              hasOlder: partial.nextCursor !== null,
            };
          },
        });
        if (!this.isCurrent(gen, runId)) return;

        const { items, hasOlder, nextOlderCursor, retention } =
          this.finalizeBackwardWindow(backwardScan);
        const fallbackNewer = this.adapter.resolveBackwardFallbackNewer(
          forwardHasNewer,
          forwardScan.nextCursor,
          items,
          retention,
        );
        this.olderCursor = hasOlder ? nextOlderCursor : null;
        this.newerCursor = fallbackNewer.newerCursor;

        this.stateAccess.patch(
          this.adapter.makeFinalPatch({
            kind: 'jump',
            items,
            hasOlder,
            hasNewer: fallbackNewer.hasNewer,
            retention,
            requestedEvicted: forwardScan.anyRequestedEvicted || backwardScan.anyRequestedEvicted,
            skippedFrames: forwardScan.skippedFrames + backwardScan.skippedFrames,
            prevState,
          }),
        );
        return;
      }

      const forwardItems = this.adapter.materialize(forwardScan.items);
      const forwardRetention = forwardLast
        ? forwardLast.retention
        : this.stateAccess.get().retention;
      const firstForward = forwardItems.length > 0 ? forwardItems[0] : null;

      if (
        contextBeforeBudget > 0 &&
        !forwardScan.cancelled &&
        firstForward !== null &&
        this.adapter.shouldFetchContextBefore(firstForward, forwardRetention)
      ) {
        const beforeScan = await this.runScanLoop(runId, gen, ac.signal, {
          filter: stripTimeBounds(activeFilter),
          predicate: activePredicate,
          direction: 'backward',
          beforeCursor: this.adapter.cursorOfItem(firstForward),
          pageSize: contextBeforeBudget,
          scanLimitChunks,
          maxPredicatePages,
          silent: false,
          onHop: (partial) => {
            this.olderCursor = partial.nextCursor;
            if (partial.items.length === 0) return undefined;
            const { items: boundedBefore } = this.adapter.boundBeforeItems(
              partial.items,
              contextBeforeBudget,
            );
            const mergedPartial = this.adapter.mergeAscending(boundedBefore, forwardItems);
            return {
              items: keepFirstWindow(mergedPartial, this.limits.maxWindowRows),
              hasOlder: true,
              hasNewer: mergedPartial.length > this.limits.maxWindowRows || forwardHasNewer,
            };
          },
        });
        if (!this.isCurrent(gen, runId)) return;

        const { items: boundedBefore, trimmedOlder } = this.adapter.boundBeforeItems(
          beforeScan.items,
          contextBeforeBudget,
        );
        const merged = this.adapter.mergeAscending(boundedBefore, forwardItems);
        const trimmedNewer = merged.length > this.limits.maxWindowRows;
        const items = keepFirstWindow(merged, this.limits.maxWindowRows);
        const beforeLast = beforeScan.lastResponse;
        const retention = beforeLast ? beforeLast.retention : forwardRetention;
        const nextOlderCursor = trimmedOlder
          ? this.edgeCursor(items, 'first')
          : (beforeScan.nextCursor ?? this.edgeCursor(items, 'first'));
        const hasOlder =
          trimmedOlder ||
          this.adapter.hasOlderAfterBackward(beforeLast, nextOlderCursor, retention, true);
        const hasNewer = trimmedNewer || forwardHasNewer;
        this.olderCursor = hasOlder ? nextOlderCursor : null;
        this.newerCursor = this.resolveJumpNewerCursor(
          hasNewer,
          trimmedNewer,
          items,
          forwardScan.nextCursor,
        );

        this.stateAccess.patch(
          this.adapter.makeFinalPatch({
            kind: 'jump',
            items,
            hasOlder,
            hasNewer,
            retention,
            requestedEvicted: forwardScan.anyRequestedEvicted || beforeScan.anyRequestedEvicted,
            skippedFrames: forwardScan.skippedFrames + beforeScan.skippedFrames,
            prevState,
          }),
        );
        return;
      }

      const trimmed = forwardItems.length > this.limits.maxWindowRows;
      const items = keepFirstWindow(forwardItems, this.limits.maxWindowRows);
      const firstItem = items.length > 0 ? items[0] : null;
      const hasOlder = this.adapter.hasOlderBeforeForwardStart(firstItem, forwardRetention);
      const hasNewer = trimmed || forwardHasNewer;
      this.olderCursor =
        hasOlder && firstItem !== null ? this.adapter.cursorOfItem(firstItem) : null;
      this.newerCursor = this.resolveJumpNewerCursor(
        hasNewer,
        trimmed,
        items,
        forwardScan.nextCursor,
      );

      this.stateAccess.patch(
        this.adapter.makeFinalPatch({
          kind: 'jump',
          items,
          hasOlder,
          hasNewer,
          retention: forwardRetention,
          requestedEvicted: forwardScan.anyRequestedEvicted,
          skippedFrames: forwardScan.skippedFrames,
          prevState,
        }),
      );
    } catch (error) {
      this.handleError(gen, error);
    } finally {
      this.slot.clear(ac);
    }
  }

  private async loadAdjacent(params: {
    readonly direction: CanScanDirection;
    readonly prev: TState;
    readonly baseItems: readonly TItem[];
    readonly activeFilter: Readonly<TFilter>;
    readonly activePredicate: ((item: TItem) => boolean) | undefined;
    readonly cursor: TCursor | undefined;
    readonly options: QueryStreamFetchOptions<TItem>;
  }): Promise<number> {
    const { direction, prev, baseItems, activeFilter, activePredicate, cursor, options } = params;
    const runId = prev.runId;
    if (runId === null || !this.adapter.isSupported()) return 0;

    const isBackward = direction === 'backward';
    const kind: StreamOperationKind = isBackward ? 'older' : 'newer';
    this.activePredicate = activePredicate;
    const { gen, ac } = this.startQuery(
      this.adapter.makeStartPatch(kind, activeFilter, false, baseItems),
    );
    const { pageSize, scanLimitChunks, maxPredicatePages } = this.resolveFetchParams(options);
    const prevView = this.adapter.readView(prev);

    const mergePage = (rawItems: readonly TRawItem[]) => {
      const fetched = this.adapter.materialize(rawItems);
      const merged = isBackward
        ? this.adapter.mergeAscending(fetched, baseItems)
        : this.adapter.mergeAscending(baseItems, fetched);
      const trimmedFar = merged.length > this.limits.maxWindowRows;
      const nextItems = trimmedFar
        ? isBackward
          ? merged.slice(0, this.limits.maxWindowRows)
          : merged.slice(merged.length - this.limits.maxWindowRows)
        : merged;
      return { fetchedCount: fetched.length, nextItems, trimmedFar };
    };

    try {
      const scan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: activeFilter,
        predicate: activePredicate,
        direction,
        ...(isBackward ? { beforeCursor: cursor } : { afterCursor: cursor }),
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent: false,
        onHop: (partial) => {
          const { nextItems, trimmedFar } = mergePage(partial.items);
          if (isBackward) {
            this.olderCursor = partial.nextCursor;
            if (trimmedFar && nextItems.length > 0) {
              this.newerCursor = this.edgeCursor(nextItems, 'last');
            }
            return {
              items: nextItems,
              hasOlder: partial.nextCursor !== null,
              hasNewer: prevView.hasNewer || trimmedFar,
            };
          }
          this.newerCursor = partial.nextCursor;
          if (trimmedFar && nextItems.length > 0) {
            this.olderCursor = this.edgeCursor(nextItems, 'first');
          }
          return {
            items: nextItems,
            hasOlder: prevView.hasOlder || trimmedFar,
            hasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (!this.isCurrent(gen, runId)) return 0;

      const { fetchedCount, nextItems, trimmedFar } = mergePage(scan.items);
      const last = scan.lastResponse;
      const retention = last
        ? last.retention
        : isBackward
          ? this.stateAccess.get().retention
          : prev.retention;

      let hasOlder: boolean;
      let hasNewer: boolean;
      if (isBackward) {
        const nextOlderCursor = scan.nextCursor ?? this.edgeCursor(nextItems, 'first');
        hasOlder = this.adapter.hasOlderAfterBackward(last, nextOlderCursor, retention, false);
        hasNewer = prevView.hasNewer || trimmedFar;
        this.olderCursor = hasOlder ? nextOlderCursor : null;
        if (trimmedFar && nextItems.length > 0) {
          this.newerCursor = this.edgeCursor(nextItems, 'last');
        }
      } else {
        const nextNewerCursor = scan.nextCursor ?? this.edgeCursor(nextItems, 'last');
        hasOlder = prevView.hasOlder || trimmedFar;
        hasNewer = this.adapter.responseHasMore(last) && nextNewerCursor !== null;
        if (trimmedFar && nextItems.length > 0) {
          this.olderCursor = this.edgeCursor(nextItems, 'first');
        }
        this.newerCursor = hasNewer ? nextNewerCursor : null;
      }

      this.stateAccess.patch(
        this.adapter.makeFinalPatch({
          kind,
          items: nextItems,
          hasOlder,
          hasNewer,
          retention,
          requestedEvicted: prevView.requestedEvicted || scan.anyRequestedEvicted,
          skippedFrames: scan.skippedFrames,
          prevState: prev,
        }),
      );
      return fetchedCount;
    } catch (error) {
      this.handleError(gen, error);
      return 0;
    } finally {
      this.slot.clear(ac);
    }
  }

  private async runScanLoop(
    runId: string,
    gen: number,
    signal: AbortSignal,
    spec: {
      readonly filter: Readonly<TFilter>;
      readonly predicate?: (item: TItem) => boolean;
      readonly direction: CanScanDirection;
      readonly afterCursor?: TCursor;
      readonly beforeCursor?: TCursor;
      readonly pageSize: number;
      readonly scanLimitChunks: number;
      readonly maxPredicatePages: number;
      readonly silent: boolean;
      readonly onHop?: (
        partial: ScanAccumulation<TRawItem, TCursor, TResponse>,
      ) => StreamHopUpdate<TItem> | undefined;
    },
  ): Promise<ScanAccumulation<TRawItem, TCursor, TResponse>> {
    const collected: TRawItem[] = [];
    let afterCursor = spec.afterCursor;
    let beforeCursor = spec.beforeCursor;
    let lastResponse: TResponse | null = null;
    let nextCursor: TCursor | null = null;
    let anyRequestedEvicted = false;
    let skippedFrames = 0;
    let scannedChunks = 0;
    let skippedChunks = 0;
    let totalChunksInRange = 0;
    let hops = 0;
    let predicatePages = 0;

    while (!signal.aborted && this.slot.isCurrent(gen) && hops < this.limits.maxScanHops) {
      hops += 1;
      const remaining =
        spec.predicate !== undefined
          ? spec.pageSize
          : Math.max(1, spec.pageSize - collected.length);

      const resp = await this.adapter.fetchPage(
        runId,
        {
          filter: spec.filter,
          direction: spec.direction,
          limit: remaining,
          scanLimitChunks: spec.scanLimitChunks,
          afterCursor,
          beforeCursor,
        },
        signal,
      );
      if (!this.slot.isCurrent(gen) || signal.aborted) {
        return {
          items: collected,
          lastResponse,
          nextCursor,
          anyRequestedEvicted,
          skippedFrames,
          cancelled: true,
        };
      }

      lastResponse = resp;
      if (resp.requested_evicted) anyRequestedEvicted = true;
      if (this.adapter.skippedFramesOf) {
        skippedFrames += this.adapter.skippedFramesOf(resp);
      }
      scannedChunks += resp.scanned_chunks;
      skippedChunks += resp.skipped_chunks;
      totalChunksInRange =
        totalChunksInRange === 0
          ? resp.total_chunks_in_range
          : Math.max(totalChunksInRange, scannedChunks + skippedChunks);

      if (resp.items.length > 0) {
        const accepted =
          spec.predicate !== undefined
            ? this.adapter.filterRawItems(resp.items, spec.predicate)
            : resp.items;
        if (accepted.length > 0) {
          if (spec.direction === 'backward') {
            // Each backward hop returns older items (already ascending); prepend before newer hops.
            collected.unshift(...accepted);
          } else {
            collected.push(...accepted);
          }
        }
      }

      if (!resp.scan_limited) predicatePages += 1;

      nextCursor = this.adapter.extractNextCursor(resp, spec.direction);
      const cursorAdvances =
        nextCursor !== null &&
        (spec.direction === 'backward'
          ? beforeCursor === undefined || this.adapter.cursorLess(nextCursor, beforeCursor)
          : afterCursor === undefined || this.adapter.cursorLess(afterCursor, nextCursor));

      const shouldContinue =
        (resp.scan_limited || (spec.predicate !== undefined && resp.has_more)) &&
        cursorAdvances &&
        collected.length < spec.pageSize &&
        hops < this.limits.maxScanHops &&
        (spec.predicate === undefined ||
          resp.scan_limited ||
          predicatePages < spec.maxPredicatePages);

      if (!shouldContinue) break;

      if (spec.direction === 'backward') {
        beforeCursor = nextCursor!;
      } else {
        afterCursor = nextCursor!;
      }

      const partialUpdate = spec.onHop?.({
        items: collected,
        lastResponse,
        nextCursor,
        anyRequestedEvicted,
        skippedFrames,
        cancelled: false,
      });

      if (!spec.silent) {
        const currentRequestedEvicted =
          this.adapter.readView(this.stateAccess.get()).requestedEvicted || anyRequestedEvicted;
        this.stateAccess.patch(
          this.adapter.makeHopPatch(partialUpdate, resp.retention, currentRequestedEvicted, {
            active: true,
            direction: spec.direction,
            scannedChunks,
            skippedChunks,
            totalChunksInRange,
            cursorSeq: this.adapter.cursorSeqOf(nextCursor),
          }),
        );
      }
    }

    return {
      items: collected,
      lastResponse,
      nextCursor,
      anyRequestedEvicted,
      skippedFrames,
      cancelled: signal.aborted,
    };
  }

  private finalizeBackwardWindow(scan: ScanAccumulation<TRawItem, TCursor, TResponse>): {
    readonly items: readonly TItem[];
    readonly hasOlder: boolean;
    readonly nextOlderCursor: TCursor | null;
    readonly retention: CanRetention | null;
  } {
    const rawItems = this.adapter.materialize(scan.items);
    const trimmed = rawItems.length > this.limits.maxWindowRows;
    const items = keepLastWindow(rawItems, this.limits.maxWindowRows);
    const last = scan.lastResponse;
    const retention = last ? last.retention : this.stateAccess.get().retention;
    const nextOlderCursor = trimmed
      ? this.edgeCursor(items, 'first')
      : (scan.nextCursor ?? this.edgeCursor(items, 'first'));
    const hasOlder =
      trimmed || this.adapter.hasOlderAfterBackward(last, nextOlderCursor, retention, false);
    return { items, hasOlder, nextOlderCursor, retention };
  }

  private resolveJumpNewerCursor(
    hasNewer: boolean,
    trimmed: boolean,
    items: readonly TItem[],
    forwardNextCursor: TCursor | null,
  ): TCursor | null {
    if (!hasNewer) return null;
    const lastCursor = this.edgeCursor(items, 'last');
    return trimmed && lastCursor !== null ? lastCursor : (forwardNextCursor ?? lastCursor);
  }

  private edgeCursor(items: readonly TItem[], edge: 'first' | 'last'): TCursor | null {
    if (items.length === 0) return null;
    return this.adapter.cursorOfItem(edge === 'first' ? items[0] : items[items.length - 1]);
  }

  private resolveFetchParams(options: QueryStreamFetchOptions<TItem>): {
    readonly pageSize: number;
    readonly scanLimitChunks: number;
    readonly maxPredicatePages: number;
  } {
    return {
      pageSize: options.pageSize ?? this.limits.defaultPageSize,
      scanLimitChunks: options.scanLimitChunks ?? this.limits.defaultScanLimitChunks,
      maxPredicatePages: normalizePositiveInt(
        options.maxPredicatePages,
        this.limits.defaultMaxPredicatePages,
      ),
    };
  }

  private startQuery(partial: Partial<TState>): { gen: number; ac: AbortController } {
    const started = this.slot.start();
    this.stateAccess.patch(partial);
    return started;
  }

  private handleError(gen: number, error: unknown, silent = false): void {
    if (!this.slot.isCurrent(gen)) return;
    this.stateAccess.patch(this.adapter.makeErrorPatch(error, silent));
  }

  private isCurrent(gen: number, runId: string): boolean {
    return this.slot.isCurrent(gen) && this.stateAccess.get().runId === runId;
  }
}
