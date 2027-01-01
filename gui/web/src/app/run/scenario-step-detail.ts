import { Component, computed, input } from '@angular/core';
import type {
  ScenarioStep,
  ScenarioStepCanEvidence,
  ScenarioStepCanSignalEvidence,
  ScenarioStepExpectedComparison,
  ScenarioStepFailedCondition,
  ScenarioStepFailedWrite,
  ScenarioStepFailureScalar,
} from '@vehicle-sil/gui-client';

const OP_SYMBOLS: Readonly<Record<string, string>> = {
  eq: '==',
  ne: '!=',
  ge: '>=',
  le: '<=',
  gt: '>',
  lt: '<',
  near: 'near',
};

/** Formats a failure scalar value while preserving `0` and `false`. */
export function formatFailureScalar(value: ScenarioStepFailureScalar | undefined): string {
  if (value === null || value === undefined) return '—';
  return String(value);
}

/** Formats one expected comparison (`op`, literal value or target variable, and optional tolerance). */
export function formatExpectedComparison(exp: ScenarioStepExpectedComparison): string {
  const op = OP_SYMBOLS[exp.op] ?? exp.op;
  const rhs = exp.variable !== undefined ? exp.variable : formatFailureScalar(exp.value);
  const tol = exp.tolerance !== null ? ` ± ${exp.tolerance}` : '';
  return `${op} ${rhs}${tol}`;
}

/** Formats one structured failed condition without parsing `step.message`. */
export function formatFailureCondition(cond: ScenarioStepFailedCondition): string {
  const parts: string[] = [cond.variable];
  if (cond.expected.length > 0) {
    parts.push(`expected ${cond.expected.map(formatExpectedComparison).join(', ')}`);
  }
  const actualText =
    cond.sample_ms !== null
      ? `${formatFailureScalar(cond.actual)} @ ${cond.sample_ms} ms`
      : formatFailureScalar(cond.actual);
  parts.push(`actual ${actualText}`);
  if (cond.compared && cond.compared.length > 0) {
    const comparedText = cond.compared
      .map((rhs) =>
        rhs.sample_ms !== null
          ? `${rhs.variable}=${formatFailureScalar(rhs.value)} @ ${rhs.sample_ms} ms`
          : `${rhs.variable}=${formatFailureScalar(rhs.value)}`,
      )
      .join(', ');
    parts.push(`compared ${comparedText}`);
  }
  if (cond.expected_availability !== undefined) {
    const reason = cond.availability_reason ? ` (${cond.availability_reason})` : '';
    parts.push(
      `availability expected ${cond.expected_availability}, actual ${cond.actual_availability ?? '—'}${reason}`,
    );
  }
  if (cond.expected_transition !== undefined) {
    const prevTime = cond.previous_sample_ms != null ? ` @ ${cond.previous_sample_ms} ms` : '';
    const reason = cond.transition_reason ? ` (${cond.transition_reason})` : '';
    parts.push(
      `transition expected ${cond.expected_transition}, previous ${formatFailureScalar(cond.previous)}${prevTime}${reason}`,
    );
  }
  return parts.join(' · ');
}

/** Formats one structured failed write (`failure.writes[]`). */
export function formatFailureWrite(write: ScenarioStepFailedWrite): string {
  const atPart = write.at_ms !== null ? ` @ ${write.at_ms} ms` : '';
  const statusPart =
    write.applied === true ? 'applied' : write.applied === false ? 'not applied' : 'unknown';
  const reasonPart = write.reason ? ` (${write.reason})` : '';
  const parts = [
    `${write.variable} = ${formatFailureScalar(write.value)}${atPart}`,
    `${statusPart}${reasonPart}`,
  ];
  if (write.expected_apply_ms !== undefined && write.expected_apply_ms !== null) {
    const actualApply =
      write.actual_apply_ms !== undefined && write.actual_apply_ms !== null
        ? `, actual ${write.actual_apply_ms} ms`
        : '';
    parts.push(`expected apply ${write.expected_apply_ms} ms${actualApply}`);
  }
  return parts.join(' · ');
}

/** Formats the target metadata of `step.can_evidence` (network, kind, message/ID/PGN/SA/DA, timestamp). */
export function formatCanEvidenceTarget(ev: ScenarioStepCanEvidence): string {
  const parts: string[] = [ev.network, ev.kind];
  if (ev.message) parts.push(ev.message);
  if (ev.can_id !== undefined) {
    parts.push(`ID 0x${ev.can_id.toString(16).toUpperCase()}${ev.extended ? ' (ext)' : ''}`);
  }
  if (ev.pgn !== undefined) {
    parts.push(`PGN 0x${ev.pgn.toString(16).toUpperCase()}`);
  }
  if (ev.sa !== undefined) {
    parts.push(`SA 0x${ev.sa.toString(16).toUpperCase().padStart(2, '0')}`);
  }
  if (ev.da !== undefined) {
    parts.push(`DA 0x${ev.da.toString(16).toUpperCase().padStart(2, '0')}`);
  }
  const timeMs = ev.at_ms ?? ev.observable_at_ms ?? ev.ack_at_ms;
  if (timeMs !== undefined) {
    parts.push(`@ ${timeMs} ms`);
  }
  return parts.join(' · ');
}

/** Formats one decoded CAN signal entry (`step.can_evidence.signals[]`). */
export function formatCanSignalEvidence(sig: ScenarioStepCanSignalEvidence): string {
  const mark = sig.matched ? '✓' : '✕';
  return `${mark} ${sig.name}: expected ${sig.expected}, actual ${sig.actual} (${sig.state})`;
}

/**
 * Shared read-only display for promoted `ScenarioStep.failure` (`conditions`, `writes`) and
 * `ScenarioStep.can_evidence` (`matched_count`, `signals`), reused by both `ResultPanel` and `ScenarioPanel`.
 */
@Component({
  selector: 'app-scenario-step-detail',
  template: `
    @if (conditions().length > 0) {
      <details
        class="step-detail"
        [attr.data-testid]="testIdPrefix() + '-failure-conditions'"
        [open]="step().status === 'failed'"
      >
        <summary i18n>失敗した条件（{{ conditions().length }} 件）</summary>
        <ul class="detail-list" lang="en">
          @for (cond of conditions(); track $index) {
            <li>{{ formatCondition(cond) }}</li>
          }
        </ul>
      </details>
    }
    @if (writes().length > 0) {
      <details
        class="step-detail"
        [attr.data-testid]="testIdPrefix() + '-failure-writes'"
        [open]="step().status === 'failed'"
      >
        <summary i18n>失敗した書き込み（{{ writes().length }} 件）</summary>
        <ul class="detail-list" lang="en">
          @for (write of writes(); track $index) {
            <li>{{ formatWrite(write) }}</li>
          }
        </ul>
      </details>
    }
    @if (canEvidence(); as ev) {
      <details
        class="step-detail"
        [attr.data-testid]="testIdPrefix() + '-can-evidence'"
        [open]="step().status === 'failed'"
      >
        <summary>
          <span i18n>CAN 証拠（一致 {{ ev.matched_count }} 件）</span>:
          <span lang="en">{{ formatCanTarget(ev) }}</span>
        </summary>
        @if (ev.signals.length > 0) {
          <ul class="detail-list" lang="en">
            @for (sig of ev.signals; track $index) {
              <li>{{ formatCanSignal(sig) }}</li>
            }
          </ul>
        } @else {
          <p class="detail-empty" i18n>デコード済み信号なし</p>
        }
      </details>
    }
  `,
  styles: `
    :host {
      display: contents;
    }
    .step-detail {
      margin-block-start: var(--app-space-1);
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
    }
    .step-detail summary {
      cursor: pointer;
    }
    .detail-list {
      margin: var(--app-space-1) 0 0;
      padding-inline-start: 1.25em;
      overflow-wrap: anywhere;
    }
    .detail-empty {
      margin: var(--app-space-1) 0 0;
      color: var(--mat-sys-on-surface-variant);
    }
  `,
})
export class ScenarioStepDetail {
  readonly step = input.required<ScenarioStep>();
  readonly testIdPrefix = input<string>('step');

  protected readonly conditions = computed(() => this.step().failure?.conditions ?? []);
  protected readonly writes = computed(() => this.step().failure?.writes ?? []);
  protected readonly canEvidence = computed(() => this.step().can_evidence ?? null);

  protected formatCondition(cond: ScenarioStepFailedCondition): string {
    return formatFailureCondition(cond);
  }

  protected formatWrite(write: ScenarioStepFailedWrite): string {
    return formatFailureWrite(write);
  }

  protected formatCanTarget(ev: ScenarioStepCanEvidence): string {
    return formatCanEvidenceTarget(ev);
  }

  protected formatCanSignal(sig: ScenarioStepCanSignalEvidence): string {
    return formatCanSignalEvidence(sig);
  }
}
