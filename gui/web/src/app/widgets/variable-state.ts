import { WritableSignal, computed, inject, linkedSignal } from '@angular/core';
import type { VariableInfo, VariableValue } from '@vehicle-sil/gui-client';
import { parseVariableNumber, type NumberValidationResult } from '@vehicle-sil/gui-client/ui';
import { formatMeasure } from '../core/format/measure-pipe';
import { RunInputLifetime, type RunInputPin } from '../core/session/run-input-lifetime';
import type { VariableBinding } from './variable-binding';

// 値を文字にする、入力を数にする（画面の側の決まり）。値の状態（ValueCondition）、書けない理由（WriteBlock）、
// 書き込みの様子（WriteStatus）とそれを決める関数、数値の正規化と検証（parseVariableNumber）は、
// クライアントのライブラリ（`@vehicle-sil/gui-client`）にある。

/** 実数を出す小数の桁: 刻み（step）があれば、その桁。なければ 2。 */
export function decimalsOf(info: Pick<VariableInfo, 'step'> | undefined): number {
  const step = info?.step;
  if (step === null || step === undefined || !Number.isFinite(step) || step <= 0) return 2;
  if (step >= 1) return 0;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

/** 値を文字にする（単位は付けない）。bool は onText / offText、列挙は項目の名前（なければ数）。 */
export function formatValue(
  info: VariableInfo | undefined,
  value: VariableValue,
  words: { on: string; off: string; notFinite: string },
): string {
  if (value === null) return words.notFinite;
  if (typeof value === 'boolean') return value ? words.on : words.off;
  if (info?.type === 'enum') {
    return info.enum?.find((item) => item.value === value)?.name ?? String(value);
  }
  if (info?.type === 'integer' || (Number.isInteger(value) && info?.type !== 'real')) {
    return String(value);
  }
  return formatMeasure(value, decimalsOf(info));
}

/**
 * 入力された文字（全角の数字も）を、変数に書ける数にする。読めなければ理由（problem）を返す:
 * not-a-number（数でない）、not-integer（整数の変数に小数・安全でない整数）、
 * invalid-range（最小・最大の範囲が不正）、below（min より小さい）、above（max より大きい）。
 */
export function parseNumber(
  info: Pick<VariableInfo, 'type' | 'min' | 'max'>,
  text: string,
): NumberValidationResult {
  return parseVariableNumber(info, text);
}

type EditContext = ReturnType<VariableBinding['editContext']>;

export interface VariableInputPin {
  readonly run: RunInputPin;
  readonly context: EditContext;
  /** Stable control identity that resets only on run/link change or peer generation/connection change. */
  readonly controlKey: object;
}

export function variableInput(
  variable: Pick<VariableBinding, 'editContext'>,
  lifetimeScope: 'run' | 'point' = 'run',
) {
  const lifetime = inject(RunInputLifetime);
  const isCurrent = (pin: VariableInputPin) => {
    const context = variable.editContext();
    return (
      !context.blocked && pin.context === context && lifetime.isCurrent(pin.run, lifetimeScope)
    );
  };
  let lastRun: RunInputPin | null = null;
  let lastIncarnation: string | null = null;
  let lastConnectionId: number | null = null;
  let controlKey: object = {};
  const capture = (): VariableInputPin => {
    const run = lifetime.capture();
    const context = variable.editContext();
    const samePeerIdentity =
      lastIncarnation === context.incarnation && lastConnectionId === context.connectionId;
    if (!lastRun || !lifetime.isCurrent(lastRun, lifetimeScope) || !samePeerIdentity) {
      controlKey = {};
    }
    lastRun = run;
    lastIncarnation = context.incarnation;
    lastConnectionId = context.connectionId;
    return { run, context, controlKey };
  };
  // Key controls with native drag or popup state to this scope; callbacks recheck it before render.
  const scope = computed(capture, {
    equal: (old, next) =>
      old.context === next.context && lifetime.isCurrent(old.run, lifetimeScope),
  });
  // RunAction asks at press and release. A stale render must match neither
  // another stale check nor the next render of the same button.
  const actionContext = computed(() => {
    const rendered = scope();
    return () => (isCurrent(rendered) ? rendered : {});
  });
  // The browser has already changed the field by the time input fires. Restore it
  // explicitly if the previous render no longer owns the edit.
  const editDraft = (
    rendered: VariableInputPin,
    field: HTMLInputElement,
    draft: WritableSignal<string> | WritableSignal<string | null>,
    displayed: () => string = () => draft() ?? '',
  ) => {
    if (isCurrent(rendered)) draft.set(field.value);
    else field.value = displayed();
  };
  // Native key repeats can otherwise restart a cleared draft on the replacement Run.
  let held: { code: string; pin: VariableInputPin } | undefined;
  const guardRepeat = (pin: VariableInputPin, event: KeyboardEvent) => {
    if (!event.repeat) held = { code: event.code, pin };
    else if (held?.code !== event.code || !isCurrent(held.pin)) event.preventDefault();
  };
  return { isCurrent, scope, actionContext, editDraft, guardRepeat };
}

/** Reset a draft when its variable, configuration or Run lifetime changes. */
export function variableDraft(
  variable: Pick<VariableBinding, 'editContext'>,
  initial: string,
  lifetimeScope?: 'run' | 'point',
): WritableSignal<string>;
export function variableDraft(
  variable: Pick<VariableBinding, 'editContext'>,
  initial: null,
  lifetimeScope?: 'run' | 'point',
): WritableSignal<string | null>;
export function variableDraft(
  variable: Pick<VariableBinding, 'editContext'>,
  initial: string | null,
  lifetimeScope: 'run' | 'point' = 'run',
): WritableSignal<string | null> {
  const lifetime = inject(RunInputLifetime);
  return linkedSignal<VariableInputPin, string | null>({
    source: variableInput(variable, lifetimeScope).scope,
    computation: ({ run, context }, previous) => {
      // A failed retry changes transport epoch but not the local Step-0 editor.
      // Only its text survives. Button presses and live writes still require the original epoch.
      const old = previous?.source;
      if (
        previous &&
        old?.context === context &&
        context.staging &&
        !old.run.ready &&
        !run.ready &&
        lifetime.isSameRun(old.run)
      ) {
        return previous.value;
      }
      return initial;
    },
  });
}
