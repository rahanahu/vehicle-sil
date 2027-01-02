import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';
import type { VariableInfo, VariableRef } from '@vehicle-sil/gui-client';
import { toWaveformSegments, type HistoryPoint } from '@vehicle-sil/gui-client/ui';
import { formatMeasure } from '../core/format/measure-pipe';
import { EcuVariables } from '../core/session/ecu-variables';
import { WaveformHistoryRetention } from '../core/session/waveform-history-retention';
import { bindVariable } from './variable-binding';
import { VariableFrame } from './variable-frame';
import { hasRange } from './dashboard-spec';
import { WAVEFORM_RETENTION_ALLOWED } from './visibility';

/** グラフが覚える点の数。 */
export const GRAPH_POINTS = 600;

/** 描く枠の大きさ（viewBox。CSS で幅に合わせて伸ばす）。 */
const WIDTH = 300;
const HEIGHT = 100;

/** グラフの 1 区間（2 点以上は折れ線、1 点孤立は非スケーリングの丸点パス）。 */
export type PlottedSegment =
  | { readonly kind: 'line'; readonly points: string; readonly count: number }
  | {
      readonly kind: 'point';
      readonly x: string;
      readonly y: string;
      readonly d: string;
      readonly count: 1;
    };

/** 描画用のセグメント列と軸範囲。 */
export interface PlottedGraph {
  readonly segments: readonly PlottedSegment[];
  readonly low: number;
  readonly high: number;
  readonly from: number;
  readonly to: number;
  readonly gapCount: number;
}

/**
 * 履歴を上流の連続性境界（`toWaveformSegments`）ごとに区間分割して描画用座標にする（数は数、
 * bool は 0 と 1。欠測値・非単調時刻・上流の `gapBefore` 境界では線を繋がない）。縦は範囲が
 * あれば範囲、なければ値の幅。
 */
export function plot(
  points: readonly HistoryPoint[],
  info: Pick<VariableInfo, 'min' | 'max'> | undefined,
): PlottedGraph | null {
  const rawSegments = toWaveformSegments(points);
  if (rawSegments.length === 0) return null;

  let low = Infinity;
  let high = -Infinity;
  let from = Infinity;
  let to = -Infinity;
  for (const seg of rawSegments) {
    for (const pt of seg.points) {
      if (pt.value < low) low = pt.value;
      if (pt.value > high) high = pt.value;
      if (pt.sampleMs < from) from = pt.sampleMs;
      if (pt.sampleMs > to) to = pt.sampleMs;
    }
  }
  if (info && hasRange(info)) {
    low = Math.min(low, info.min as number);
    high = Math.max(high, info.max as number);
  }
  if (low === high) {
    low -= 1;
    high += 1;
  }
  const span = to - from || 1;
  const toX = (ms: number) => (to === from ? WIDTH : ((ms - from) / span) * WIDTH);
  const toY = (val: number) => HEIGHT - ((val - low) / (high - low)) * HEIGHT;

  const segments: PlottedSegment[] = rawSegments.map((seg) => {
    if (seg.points.length === 1) {
      const pt = seg.points[0];
      const x = toX(pt.sampleMs).toFixed(1);
      const y = toY(pt.value).toFixed(1);
      return {
        kind: 'point',
        x,
        y,
        d: `M ${x} ${y} h 0`,
        count: 1,
      };
    }
    return {
      kind: 'line',
      points: seg.points
        .map((pt) => `${toX(pt.sampleMs).toFixed(1)},${toY(pt.value).toFixed(1)}`)
        .join(' '),
      count: seg.points.length,
    };
  });

  return {
    segments,
    low,
    high,
    from,
    to,
    gapCount: Math.max(0, segments.length - 1),
  };
}

/**
 * グラフ: 数の時間の変化（横は値を読んだステップの仮想時間、縦は値）。履歴はクライアントのライブラリが持つ
 * （見えている間の、最後の GRAPH_POINTS 点）。最後の値と単位を上に出す。
 * 設定（options）: `points`（覚えて描く点の数。2 以上の整数。既定 GRAPH_POINTS）。
 */
@Component({
  selector: 'app-graph-widget',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VariableFrame],
  template: `
    <app-variable-frame [variable]="variable" [label]="label()">
      <p class="value" data-testid="widget-value">
        <span class="number">{{ text() }}</span>&ngsp;
        @if (unit()) {
          <span class="unit">{{ unit() }}</span>
        }
      </p>
      <figure class="graph">
        <svg
          [attr.viewBox]="'0 0 ' + width + ' ' + height"
          preserveAspectRatio="none"
          role="img"
          [attr.aria-label]="summary()"
          data-testid="widget-graph"
          [attr.data-points]="variable.history().length"
          [attr.data-segments]="plotted()?.segments.length ?? 0"
          [attr.data-gaps]="plotted()?.gapCount ?? 0"
        >
          @if (plotted(); as p) {
            @for (seg of p.segments; track $index) {
              @if (seg.kind === 'line') {
                <polyline class="line" [attr.points]="seg.points" />
              } @else {
                <path class="dot" [attr.d]="seg.d" [attr.vector-effect]="'non-scaling-stroke'" />
              }
            }
          }
        </svg>
        @if (plotted(); as p) {
          <figcaption class="axes" aria-hidden="true">
            <span>{{ range() }}</span>
            <span i18n>{{ seconds(p.from) }}–{{ seconds(p.to) }} s</span>
          </figcaption>
        }
      </figure>
    </app-variable-frame>
  `,
  styles: `
    .value {
      margin: 0;
      display: flex;
      gap: var(--app-space-1);
      align-items: baseline;
    }

    .number {
      font: var(--mat-sys-title-large);
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }

    .unit,
    .axes {
      color: var(--mat-sys-on-surface-variant);
    }

    .graph {
      margin: 0;
      display: grid;
      gap: var(--app-space-1);
    }

    svg {
      display: block;
      box-sizing: border-box;
      inline-size: 100%;
      block-size: 96px;
      padding: 4px;
      overflow: visible;
      border-block-end: 1px solid var(--mat-sys-outline-variant);
      border-inline-start: 1px solid var(--mat-sys-outline-variant);
    }

    .line {
      fill: none;
      stroke: var(--mat-sys-primary);
      stroke-width: 2px;
      vector-effect: non-scaling-stroke;
    }

    .dot {
      fill: none;
      stroke: var(--mat-sys-primary);
      stroke-width: 5px;
      stroke-linecap: round;
      vector-effect: non-scaling-stroke;
    }

    .axes {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: var(--app-space-2);
      font: var(--mat-sys-body-small);
    }
  `,
})
export class GraphWidget {
  private readonly ecuVariables = inject(EcuVariables);
  private readonly retention = inject(WaveformHistoryRetention);
  private readonly retentionAllowed = inject(WAVEFORM_RETENTION_ALLOWED);
  readonly ref = input.required<VariableRef>();
  readonly label = input<string | null | undefined>(null);
  readonly options = input<Readonly<Record<string, unknown>> | null | undefined>(null);
  private readonly historyPoints = computed(() => {
    const asked = this.options()?.['points'];
    return typeof asked === 'number' && Number.isInteger(asked) && asked >= 2
      ? asked
      : GRAPH_POINTS;
  });
  protected readonly variable = bindVariable(this.ref, {
    history: () => this.historyPoints(),
  });
  private readonly hasInfo = computed(() => this.variable.info() !== undefined);

  constructor() {
    effect((onCleanup) => {
      this.retention.runRevision();
      const target = this.variable.ref();
      const shown = this.variable.inView();
      const hasInfo = this.hasInfo();
      const points = this.historyPoints();
      if (
        shown &&
        hasInfo &&
        this.retentionAllowed() &&
        this.retention.hasRun() &&
        !this.ecuVariables.isShowingOtherConfig()
      ) {
        const release = untracked(() => this.retention.registerDemand(target, points));
        if (release) onCleanup(() => untracked(release));
      }
    });
  }

  protected readonly width = WIDTH;
  protected readonly height = HEIGHT;
  protected readonly unit = computed(() => this.variable.info()?.unit ?? '');
  protected readonly text = computed(() => this.variable.text(this.variable.reading()?.value));
  protected readonly plotted = computed(() => plot(this.variable.history(), this.variable.info()));
  protected readonly range = computed(() => {
    const p = this.plotted();
    return p ? `${this.variable.text(p.low)} – ${this.variable.text(p.high)}` : '';
  });
  /** 読み上げる中身: 最後の値と単位、点の数、欠測区間数（あれば）、時間の範囲。 */
  protected readonly summary = computed(() => {
    const p = this.plotted();
    const value = this.unit() ? `${this.text()} ${this.unit()}` : this.text();
    if (!p) return $localize`グラフ: 点はまだありません`;
    const count = this.variable.history().length;
    const from = this.seconds(p.from);
    const to = this.seconds(p.to);
    if (p.gapCount > 0) {
      return $localize`:@@graphSummaryWithGaps:グラフ: 最後の値 ${value}:value:、${count}:count: 点、欠測 ${p.gapCount}:gaps: 区間、${from}:from: から ${to}:to: 秒`;
    }
    return $localize`グラフ: 最後の値 ${value}:value:、${count}:count: 点、${from}:from: から ${to}:to: 秒`;
  });

  protected seconds(ms: number): string {
    return formatMeasure(ms / 1000, 1);
  }
}
