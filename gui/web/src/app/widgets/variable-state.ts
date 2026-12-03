import { WritableSignal, computed, inject, linkedSignal } from '@angular/core';
import {
  VariableInfo,
  VariableValue,
  normalizeNumberText,
  parseVariableNumber,
} from '@vehicle-sil/gui-client';
import { formatMeasure } from '../core/format/measure-pipe';
import { EcuVariables } from '../core/session/ecu-variables';
import { ServerConnection } from '../core/session/server-connection';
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
 * 入力された文字（全角の数字も）を、変数に書ける数にする。読めなければ理由（problem）を返す: not-a-number（数でない）、
 * not-integer（整数の変数に小数・安全でない整数）、below（min より小さい）、above（max より大きい）。
 */
export function parseNumber(
  info: Pick<VariableInfo, 'type' | 'min' | 'max'>,
  text: string,
): { value: number } | { problem: 'not-a-number' | 'not-integer' | 'below' | 'above' } {
  const result = parseVariableNumber(info, text);
  if ('value' in result) return { value: result.value };
  if (result.problem === 'invalid-range') {
    const value = Number(normalizeNumberText(text));
    return { problem: info.min !== null && value < info.min ? 'below' : 'above' };
  }
  return { problem: result.problem };
}

interface DraftResetKey {
  readonly blocked: boolean;
  readonly key: string;
  readonly info: VariableInfo | undefined;
  readonly session: string | null;
}

/**
 * Compares editing-relevant schema fields structurally so unrelated same-run `type: "variables"`
 * updates (which allocate fresh `VariableInfo` objects) do not wipe uncommitted drafts.
 */
function sameEditableSchema(a: VariableInfo | undefined, b: VariableInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.type === b.type &&
    a.min === b.min &&
    a.max === b.max &&
    a.step === b.step &&
    a.writable === b.writable &&
    a.role === b.role
  );
}

/**
 * 数値入力の未確定の下書き（draft）。書けなくなったとき（実行終了・シナリオ実行中・切断など）、
 * または対象の変数・定義・実行（instance + session）が替わったときに初期値へ戻す。
 */
export function variableDraft(
  variable: Pick<VariableBinding, 'ref' | 'info' | 'block'>,
  initial: string,
): WritableSignal<string>;
export function variableDraft(
  variable: Pick<VariableBinding, 'ref' | 'info' | 'block'>,
  initial: null,
): WritableSignal<string | null>;
export function variableDraft(
  variable: Pick<VariableBinding, 'ref' | 'info' | 'block'>,
  initial: string | null,
): WritableSignal<string | null> {
  const server = inject(ServerConnection);
  const variables = inject(EcuVariables);

  const source = computed<DraftResetKey>(
    () => {
      const ref = variable.ref();
      const sessionId = variables.session();
      server.session();
      const session =
        sessionId === null ? null : `${server.currentTarget()?.instance ?? ''}:${sessionId}`;
      return {
        blocked: variable.block() !== null,
        key: `${ref.peer}\u0000${ref.name}`,
        info: variable.info(),
        session,
      };
    },
    {
      equal: (a, b) =>
        a.blocked === b.blocked &&
        a.key === b.key &&
        sameEditableSchema(a.info, b.info) &&
        a.session === b.session,
    },
  );

  return linkedSignal<DraftResetKey, string | null>({
    source,
    computation: (next, previous) => {
      if (next.blocked || !previous) return initial;
      if (
        next.key !== previous.source.key ||
        !sameEditableSchema(next.info, previous.source.info) ||
        next.session !== previous.source.session
      ) {
        return initial;
      }
      return previous.value;
    },
  });
}
