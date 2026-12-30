import { statusWord, t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import { compareTarget, isNum, isObject, nonEmptyString } from './types.ts';
import type { RawLine, RawStep, RawVariable } from './types.ts';

export function fmtNum(v: unknown, exact?: boolean): string {
  if (!isNum(v)) return String(v);
  if (exact || Number.isInteger(v)) return String(v);
  const s = String(v);
  return s.length <= 9 ? s : String(Number(v.toPrecision(6)));
}

export function fmtMs(tVal: unknown): string {
  return tVal === null || tVal === undefined ? '-' : `${fmtNum(tVal)} ms`;
}

/** A value as the launcher writes it: an enum with its item's name, a bool as true or false. */
export function fmtValue(v: unknown, info?: RawVariable | null, exact?: boolean): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return String(v);
  if (info && info.type === 'enum' && Array.isArray(info.items)) {
    const item = info.items.find((i) => i && i.value === v);
    if (item) return `${item.name} (${v})`;
  }
  return fmtNum(v, exact);
}

/** One condition's comparisons, the way the scenario writes them ("le 200", "near 200 ± 0.5", "near Engine.speed ± 10"). */
export function compareText(
  compare: unknown,
  info?: RawVariable | null,
  tr: Translator = t,
): string {
  if (!Array.isArray(compare)) return '';
  return compare
    .map((c) => {
      if (!isObject(c)) return '?';
      const tol =
        c['op'] === 'near' && isNum(c['tolerance']) ? ` ± ${fmtNum(c['tolerance'], true)}` : '';
      const rhs = compareTarget(c) ?? fmtValue(c['value'], info, true);
      return `${c['op']} ${rhs}${tol}`;
    })
    .join(tr('compare.and'));
}

/** Formats a condition's value comparisons and optional availability or transition expectation together. */
export function conditionText(
  compare: unknown,
  availability: string | null | undefined,
  info?: RawVariable | null,
  tr: Translator = t,
  transition?: string | null,
): string {
  const parts: string[] = [];
  const valText = compareText(compare, info, tr);
  if (valText) parts.push(valText);
  if (typeof availability === 'string' && availability !== '') {
    parts.push(tr('compare.availability', { state: availability }));
  }
  if (typeof transition === 'string' && transition !== '') {
    parts.push(tr('compare.transition', { op: transition }));
  }
  return parts.join(tr('compare.and'));
}

export function stepFile(step: unknown, scenarioFile?: string | null): string | null {
  return (isObject(step) && nonEmptyString(step['file'])) || nonEmptyString(scenarioFile) || null;
}

export function stepDisplayLine(step: unknown): number | null {
  if (
    isObject(step) &&
    step['status'] === 'failed' &&
    isNum(step['failed_line']) &&
    step['failed_line'] > 0
  ) {
    return step['failed_line'];
  }
  return isObject(step) && isNum(step['line']) ? step['line'] : null;
}

export function lineFile(line: unknown, scenarioFile?: string | null): string | null {
  return (isObject(line) && nonEmptyString(line['file'])) || nonEmptyString(scenarioFile) || null;
}

export function stepTitle(step: RawStep, scenarioFile?: string | null, tr: Translator = t): string {
  const file = stepFile(step, scenarioFile);
  const args = {
    index: step.index,
    kind: step.kind,
    line: stepDisplayLine(step),
    status: statusWord(step.status, tr),
  };
  if (file && file !== scenarioFile) return tr('step.titleInFile', { ...args, file });
  return tr('step.title', args);
}

export function lineTitle(line: RawLine, scenarioFile?: string | null, tr: Translator = t): string {
  const file = lineFile(line, scenarioFile);
  const where =
    line.step === null || line.step === undefined
      ? tr('line.inputs')
      : tr('line.step', { step: line.step });
  const args = {
    text: line.text ?? line.kind,
    where,
    line: isNum(line.line) ? line.line : null,
  };
  if (file && file !== scenarioFile) return tr('line.titleInFile', { ...args, file });
  return tr('line.title', args);
}

export function callStackFrames(
  callStack: unknown,
  scenarioFile?: string | null,
  tr: Translator = t,
): string[] {
  if (!Array.isArray(callStack)) return [];
  const fallback = nonEmptyString(scenarioFile) || '';
  return callStack.filter(isObject).map((fr) => {
    const file = nonEmptyString(fr['file']) || fallback;
    const line = isNum(fr['line']) ? fr['line'] : null;
    const where = file || line !== null ? tr('failure.where', { line, file }) : '';
    const name = nonEmptyString(fr['name']);
    const params = isObject(fr['params'])
      ? Object.entries(fr['params'])
          .map(([k, v]) => `${k} = ${fmtValue(v)}`)
          .join(', ')
      : '';
    return [where, name, params].filter(Boolean).join(' · ');
  });
}

export function isRoundedInteger(val: unknown, info?: RawVariable | null): boolean {
  return Boolean(
    info &&
    info.type === 'integer' &&
    isNum(val) &&
    Number.isInteger(val) &&
    !Number.isSafeInteger(val),
  );
}

/** Splits `<prefix>.<signal>` at the last dot so the rail can show the prefix and trailing signal name separately. */
export function splitVariableName(name: string): { prefix: string; tail: string } | null {
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return null;
  return {
    prefix: name.slice(0, idx + 1),
    tail: name.slice(idx + 1),
  };
}
