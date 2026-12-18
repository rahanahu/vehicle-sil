import { clientErrorSink, type GuiClient } from './client';
import { tryGetLowClient } from './front-low';
import { ActionError, type Front } from './front-types';
import { refOf } from './front-variable';
import { Writable, subscribeReadable, type Readable } from './values';
import type { HistoryPoint, VariableRef, VariableWatch, WatchOptions } from './variables';

export interface WaveformSeries {
  readonly ref: Readonly<VariableRef>;
  readonly points: readonly Readonly<HistoryPoint>[];
}

export interface Waveforms {
  readonly series: Readable<readonly WaveformSeries[]>;
  setSignals(refs: readonly (string | VariableRef)[]): void;
  close(): void;
}

function resolveClient(clientOrFront: GuiClient | Front): GuiClient {
  if (typeof clientOrFront !== 'object' || clientOrFront === null) {
    throw new ActionError(
      'invalid-argument',
      'createWaveforms requires a GuiClient or Front instance',
      'refused',
    );
  }
  const low = tryGetLowClient(clientOrFront);
  if (low) return low;
  const candidate = clientOrFront as Partial<GuiClient>;
  if (
    typeof candidate.variables?.watch !== 'function' ||
    typeof candidate.session?.currentTarget !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'createWaveforms requires a GuiClient or Front instance',
      'refused',
    );
  }
  return clientOrFront as GuiClient;
}

/** Keeps histories for the selected signals of the current run in selection order. */
export function createWaveforms(
  clientOrFront: GuiClient | Front,
  options: WatchOptions = {},
): Waveforms {
  const client = resolveClient(clientOrFront);
  const settings = { ...options, history: options.history ?? 600 };
  const series = new Writable<readonly WaveformSeries[]>([], Object.is, clientErrorSink(client));
  let historyTarget = client.session.currentTarget();
  let selection: VariableRef[] = [];
  let active: VariableWatch | null = null;
  let unsubscribe: (() => void) | undefined;
  let closed = false;

  const setSignals = (refs: readonly (string | VariableRef)[]) => {
    if (closed) return;
    const seen = new Set<string>();
    const next = refs.flatMap((item) => {
      const { peer, name } = refOf(item);
      const key = JSON.stringify([peer, name]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ peer, name }];
    });
    if (
      next.length === selection.length &&
      next.every((ref, i) => ref.peer === selection[i].peer && ref.name === selection[i].name)
    )
      return;

    const previous = active;
    unsubscribe?.();
    // Register the replacement before closing the old watch, so their common signals retain history.
    const feed = next.length ? client.variables.watch(next, settings) : null;
    selection = next;
    active = feed;
    const refresh = () => {
      if (active !== feed || closed) return;
      historyTarget = client.session.currentTarget();
      const current = historyTarget && historyTarget.run_id === client.variables.state.get().run_id;
      series.set(
        next.map((ref) => ({ ref: { ...ref }, points: current && feed ? feed.history(ref) : [] })),
      );
    };
    unsubscribe = feed?.values.subscribe(refresh);
    previous?.close();
    refresh();
  };

  const getSeries = (): readonly WaveformSeries[] => {
    const target = client.session.currentTarget();
    // The session is notified before the raw variable messages clear their projection.
    if (target?.instance !== historyTarget?.instance || target?.run_id !== historyTarget?.run_id)
      return series.get().map(({ ref }) => ({ ref, points: [] }));
    return series.get();
  };

  return {
    series: {
      get: getSeries,
      subscribe: (listener, subOptions) =>
        subscribeReadable(
          { get: getSeries, subscribeRaw: (fn) => series.subscribe(fn) },
          listener,
          subOptions,
        ),
    },
    setSignals,
    close() {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      active?.close();
      active = null;
      series.set([]);
    },
  };
}
