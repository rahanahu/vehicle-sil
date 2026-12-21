import { clientErrorSink, clientVariableBinder } from './client';
import { sameData } from './front-compose';
import { getLowClient } from './front-low';
import { ActionError, type Front, type VariableView } from './front-types';
import { refOf, viewOf } from './front-variable';
import { Writable, subscribeReadable, type Readable } from './values';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  type VariableInfo,
  type VariableRef,
} from './variables';
import { validateVariableNumber, type WriteValue } from './variable-state';

const READBACK_MS = 500;
const EDITOR_OPTION_FIELDS = new Set(['periodMs', 'visible']);

export interface VariableEditorOptions {
  periodMs?: number;
  visible?: boolean;
}

function validateEditorOptions(options: unknown): VariableEditorOptions {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of createVariableEditor must be an object',
      'refused',
    );
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new ActionError(
      'invalid-argument',
      'the options of createVariableEditor must be a plain object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !EDITOR_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of createVariableEditor have ${unknown.join(', ')}, which createVariableEditor does not know: the fields are ${[...EDITOR_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const visible = candidate['visible'];
  if (visible !== undefined && typeof visible !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.visible must be a boolean', 'refused');
  }
  const periodMs = candidate['periodMs'];
  if (
    periodMs !== undefined &&
    (typeof periodMs !== 'number' ||
      !Number.isFinite(periodMs) ||
      periodMs < WATCH_PERIOD_MS_MIN ||
      periodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }
  return {
    ...(visible !== undefined ? { visible } : {}),
    ...(periodMs !== undefined ? { periodMs } : {}),
  };
}

export interface VariableEditorState {
  readonly info:
    | (Omit<Readonly<VariableInfo>, 'enum'> & {
        readonly enum: readonly Readonly<{ name: string; value: number }>[] | null;
      })
    | undefined;
  readonly view: VariableView;
  readonly shown: WriteValue | null;
  readonly waiting: boolean;
  readonly canWrite: boolean;
}

export interface VariableEditor {
  readonly state: Readable<VariableEditorState>;
  /** Returns false when no edit can be attempted. Read the write result in state. */
  write(value: WriteValue): boolean;
  setVisible(visible: boolean): void;
  close(): void;
}

/** Binds a typed editor to a variable, including the acknowledgement and readback of a Boolean edit. */
export function createVariableEditor(
  front: Front,
  ref: string | VariableRef,
  options?: VariableEditorOptions,
): VariableEditor {
  const client = getLowClient(front);
  const named = refOf(ref);
  const opts = validateEditorOptions(options);
  const variable = front.variable(named);
  const binder = clientVariableBinder(client);
  const binding = client.variables.bind(named, {
    visible: opts.visible ?? false,
    ...(opts.periodMs !== undefined ? { periodMs: opts.periodMs } : {}),
  });
  let requested: boolean | null = null;
  let awaiting: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let target = client.session.currentTarget();
  let closed = false;
  let isVisible = opts.visible ?? false;
  let infoSource: VariableInfo | undefined;
  let info: VariableEditorState['info'];
  const read = (bound = binding.state.get()): VariableEditorState => {
    const frontView = variable.get();
    const boundView = viewOf(
      bound,
      binder?.hasActiveWrite(named) ?? frontView.writing,
      binder?.problem(named) ?? frontView.problem,
      { ok: true, reason: null, caution: null },
      binder ? { writePhase: binder.phase(named) } : undefined,
    );
    const view: VariableView = {
      ...boundView,
      can_write: bound.block === null && frontView.can_write,
      why: bound.block === null ? frontView.why : boundView.why,
    };
    if (bound.info !== infoSource) {
      infoSource = bound.info;
      info = infoSource && {
        ...infoSource,
        enum: infoSource.enum?.map((item) => ({ ...item })) ?? null,
      };
    }
    const waiting = bound.pending !== null || view.writing || awaiting !== null;
    const current = client.session.currentTarget();
    return {
      info,
      view,
      shown: bound.pending ?? view.value,
      waiting,
      canWrite:
        !closed &&
        client.session.ready.get() &&
        current !== null &&
        current.run_id === client.variables.state.get().run_id &&
        view.can_write &&
        bound.block === null &&
        !waiting,
    };
  };
  const state = new Writable(read(), sameData, clientErrorSink(client));

  const reset = () => {
    clearTimeout(timer);
    timer = undefined;
    requested = null;
    awaiting = null;
  };
  const refresh = () => {
    if (closed) return;
    const bound = binding.state.get();
    if (closed) return;
    const shown = read(bound);
    if (closed) return;
    const current = client.session.currentTarget();
    if (
      current?.instance !== target?.instance ||
      current?.run_id !== target?.run_id ||
      !shown.view.can_write
    ) {
      reset();
    } else if (awaiting !== null && shown.view.value === awaiting) {
      reset();
    } else if (requested !== null && bound.writeStatus.kind === 'applied') {
      if (shown.view.value !== requested) {
        awaiting = requested;
        timer = setTimeout(() => {
          reset();
          if (!closed) state.set(read());
        }, READBACK_MS);
      }
      requested = null;
    } else if ('message' in bound.writeStatus) {
      reset();
    }
    target = current;
    if (!closed) state.set(read());
  };
  const unsubscribe = binding.state.subscribe(refresh);
  const unsubscribeSession = client.session.session.subscribe(refresh);
  const unsubscribeReady = client.session.ready.subscribe(refresh);
  const unsubscribeControls = front.controls.subscribe(refresh);
  const unsubscribeStatus = front.status.subscribe(refresh);

  const getState = (): VariableEditorState => {
    refresh();
    return state.get();
  };

  return {
    state: {
      get: getState,
      subscribe: (listener, subOptions) =>
        subscribeReadable(
          { get: getState, subscribeRaw: (fn) => state.subscribe(fn) },
          listener,
          subOptions,
        ),
    },
    write(value) {
      const { canWrite, info } = read();
      if (!canWrite || !info) return false;
      let writeValue: WriteValue = value;
      let valid = false;
      if (typeof value === 'boolean') {
        valid = info.type === 'bool';
      } else if (typeof value === 'string') {
        valid = info.type === 'enum' && Boolean(info.enum?.some((item) => item.name === value));
      } else if (
        info.type === 'real' ||
        info.type === 'integer' ||
        (info.type === 'enum' && Boolean(info.enum?.some((item) => item.value === value)))
      ) {
        const checked = validateVariableNumber(info, value);
        if ('value' in checked) {
          valid = true;
          writeValue = checked.value;
        }
      }
      if (!valid) {
        binding.reject('the edit does not match the variable type or range');
        return false;
      }
      requested = typeof writeValue === 'boolean' ? writeValue : null;
      binding.write(writeValue);
      return true;
    },
    setVisible(visible) {
      if (closed || visible === isVisible) return;
      isVisible = visible;
      binding.setVisible(visible);
      refresh();
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      unsubscribeSession();
      unsubscribeReady();
      unsubscribeControls();
      unsubscribeStatus();
      reset();
      if (isVisible) {
        isVisible = false;
        binding.setVisible(false);
      }
      binding.close();
      state.set(read());
    },
  };
}
