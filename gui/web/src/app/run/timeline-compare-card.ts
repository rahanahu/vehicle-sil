import { Component, computed, inject, input, output, viewChild } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { Router } from '@angular/router';
import { RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import type {
  TimelineDiffResult,
  TimelineDocument,
  TimelineDocumentComparison,
  TimelineDocumentFailedCompared,
  TimelineScalarValue,
  TimelineStepCanEvidenceDiff,
  TimelineStepDiff,
  TimelineVariableDiff,
} from '@vehicle-sil/gui-client/timeline';
import { CanCompareRole } from '../can/can-replay';
import { TimelineSourceToken } from '../core/timeline-compare-store';
import {
  type LiveRunBanner,
  canEvidenceJumpMs,
  formatCanEvidenceTarget,
  formatComparedValues,
  formatDiffScalar,
  formatExpectedComparisons,
  nonTimedDiffReasons,
  stepDiffJumpMs,
} from './run-timeline-compare';
import { TimelineCompareBar } from './timeline-compare-bar';
import { TimelineView } from './timeline-view';

export {
  canEvidenceJumpMs,
  formatCanEvidenceTarget,
  formatComparedValues,
  formatDiffScalar,
  formatExpectedComparisons,
  nonTimedDiffReasons,
  stepDiffJumpMs,
};

function isFiniteNonNegative(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Dedicated pinned/comparison card rendered on `/` whenever `?timeline=` or `?compare=` is active,
 * independent of `session()?.scenario` or `session()?.timelineUrl`.
 *
 * Composes `<app-timeline-compare-bar>`, the `diffTimelines()` Step Evidence / variable / event
 * divergence summary strip, and `<app-timeline-view [data] [compareData] [divergenceAt] [autoExpand]="true">`.
 */
@Component({
  selector: 'app-timeline-compare-card',
  imports: [MatButtonModule, MatCardModule, TimelineCompareBar, TimelineView],
  template: `
    <mat-card
      appearance="outlined"
      class="wide-scenario-card compare-card"
      data-testid="timeline-compare-card"
    >
      <mat-card-header>
        <mat-card-title>
          <h2 id="run-timeline" tabindex="-1">
            @if (beforeToken() !== null) {
              <ng-container i18n>タイムライン比較</ng-container>
            } @else {
              <ng-container i18n>時間の軸（ピン留め表示）</ng-container>
            }
          </h2>
        </mat-card-title>
      </mat-card-header>
      <mat-card-content class="compare-content">
        @if (liveRunBanner(); as live) {
          <div class="live-banner" role="status" data-testid="compare-live-run-banner">
            <span>
              @if (live.running) {
                <ng-container i18n>ライブ実行が進行中です</ng-container>
              } @else {
                <ng-container i18n>別の実行が完了しました</ng-container>
              }
              （<code lang="en">{{ live.id }}</code
              >）
            </span>
            <button
              matButton="tonal"
              type="button"
              data-testid="compare-live-banner-return"
              (click)="returnToLive.emit()"
              i18n
            >
              ライブ表示に戻る
            </button>
          </div>
        }

        @if (reloadNotice(); as notice) {
          <div class="reload-banner" role="status" data-testid="compare-reload-notice">
            <span>{{ notice }}</span>
            <button
              type="button"
              class="inline-btn"
              data-testid="compare-dismiss-reload-notice"
              (click)="dismissReloadNotice.emit()"
              i18n
            >
              閉じる
            </button>
          </div>
        }

        <app-timeline-compare-bar
          [afterToken]="afterToken()"
          [beforeToken]="beforeToken()"
          [afterLabel]="afterLabel()"
          [beforeLabel]="beforeLabel()"
          [retainedTimelines]="retainedTimelines()"
          [localAfterName]="localAfterName()"
          [localBeforeName]="localBeforeName()"
          [standaloneHref]="standaloneHref()"
          [localFileError]="localFileError()"
          (selectAfter)="selectAfter.emit($event)"
          (selectBefore)="selectBefore.emit($event)"
          (selectAfterFile)="selectAfterFile.emit($event)"
          (selectBeforeFile)="selectBeforeFile.emit($event)"
          (swapSides)="swapSides.emit()"
          (returnToLive)="returnToLive.emit()"
          (dismissLocalFileError)="dismissLocalFileError.emit()"
        />

        @if (afterLoading() || beforeLoading()) {
          <p class="loading-hint" role="status" data-testid="compare-loading" i18n>
            タイムラインを読み込んでいます…
          </p>
        }

        @if (afterError(); as err) {
          <p class="load-error" role="alert" data-testid="compare-after-error">
            <ng-container i18n>After タイムラインを取得できませんでした:</ng-container>&ngsp;
            <span lang="en">{{ err }}</span>
          </p>
        }
        @if (beforeError(); as err) {
          <p class="load-error" role="alert" data-testid="compare-before-error">
            <ng-container i18n>Before タイムラインを取得できませんでした:</ng-container>&ngsp;
            <span lang="en">{{ err }}</span>
          </p>
        }

        @if (diff(); as d) {
          <section class="diff-summary" data-testid="compare-diff-summary">
            @if (d.identical) {
              <div
                class="diff-banner identical"
                role="status"
                data-testid="compare-identical-badge"
              >
                <span class="badge-mark" aria-hidden="true">✓</span>
                <span i18n>
                  判定・波形・イベント・CAN・Fault すべて一致（共通終端 {{ d.commonEndMs }} ms）
                </span>
              </div>
            } @else {
              @let atMs = divergenceAt();
              @if (atMs !== null) {
                <div class="diff-banner diverged" data-testid="compare-divergence-header">
                  <div class="diff-head-info">
                    <span class="divergence-pill" data-testid="compare-earliest-divergence" i18n>
                      最初の乖離: {{ atMs }} ms
                    </span>
                    <button
                      matButton="tonal"
                      type="button"
                      class="compact-btn"
                      data-testid="compare-zoom-divergence"
                      (click)="focusAt(atMs)"
                      i18n
                    >
                      乖離箇所へズーム
                    </button>
                  </div>
                  <div class="can-jump-actions">
                    <button
                      type="button"
                      class="inline-btn"
                      data-testid="compare-open-can-before"
                      [disabled]="beforeToken() === null"
                      (click)="openCan('before', atMs)"
                      i18n
                    >
                      Before の {{ atMs }} ms の CAN を開く
                    </button>
                    <button
                      type="button"
                      class="inline-btn"
                      data-testid="compare-open-can-after"
                      [disabled]="afterToken() === null"
                      (click)="openCan('after', atMs)"
                      i18n
                    >
                      After の {{ atMs }} ms の CAN を開く
                    </button>
                  </div>
                </div>
              } @else {
                <div class="diff-banner non-timed" data-testid="compare-non-timed-diff">
                  <div class="diff-head-info">
                    <strong class="non-timed-title" i18n>時刻付き乖離なし（非時刻差分）</strong>
                    <ul class="reason-list" data-testid="compare-non-timed-reasons">
                      @for (reason of nonTimedReasons(); track reason) {
                        <li>{{ reason }}</li>
                      }
                    </ul>
                  </div>
                  <div class="can-jump-actions">
                    <button
                      type="button"
                      class="inline-btn"
                      data-testid="compare-open-can-before"
                      [disabled]="beforeToken() === null"
                      (click)="openCan('before', null)"
                      i18n
                    >
                      Before の CAN を開く
                    </button>
                    <button
                      type="button"
                      class="inline-btn"
                      data-testid="compare-open-can-after"
                      [disabled]="afterToken() === null"
                      (click)="openCan('after', null)"
                      i18n
                    >
                      After の CAN を開く
                    </button>
                  </div>
                </div>
              }

              <div class="diff-categories">
                @if (hasStepOrScenarioDiffs()) {
                  <div class="diff-category" data-testid="compare-step-diffs">
                    <h3 class="category-title" i18n>
                      シナリオ・ステップ判定差分（{{ d.stepDiffs.length }} 件）
                    </h3>
                    @if (d.beforeStatus !== d.afterStatus) {
                      <p class="status-diff" data-testid="compare-status-diff">
                        <span i18n>シナリオ結果:</span>
                        <code lang="en"
                          >{{ d.beforeStatus ?? '—' }} → {{ d.afterStatus ?? '—' }}</code
                        >
                      </p>
                    }
                    @if (d.scenarioFailureDiff; as sfd) {
                      <div class="step-diff-item" data-testid="compare-scenario-failure-diff">
                        <div class="step-diff-head">
                          <strong i18n>ステップ外失敗</strong>
                          <code lang="en">
                            {{ sfd.beforeCode ?? '—' }} → {{ sfd.afterCode ?? '—' }}
                          </code>
                          <span class="mono">
                            {{ formatMs(sfd.beforeFailedAtMs) }} →
                            {{ formatMs(sfd.afterFailedAtMs) }}
                          </span>
                          @let t = scenarioFailureJumpMs();
                          @if (t !== null) {
                            <button
                              type="button"
                              class="jump-link"
                              data-testid="compare-scenario-failure-jump"
                              (click)="focusAt(t)"
                              i18n
                            >
                              {{ t }} ms へ移動
                            </button>
                          }
                        </div>
                      </div>
                    }
                    @for (sd of d.stepDiffs; track sd.index) {
                      <div
                        class="step-diff-item"
                        data-testid="compare-step-diff-item"
                        [attr.data-step-index]="sd.index"
                      >
                        <div class="step-diff-head">
                          <button
                            type="button"
                            class="jump-link"
                            data-testid="compare-step-jump"
                            (click)="jumpToStepDiff(sd)"
                          >
                            #{{ sd.index }}
                            @if (
                              sd.change === 'changed' &&
                              sd.beforeKind &&
                              sd.kind &&
                              sd.beforeKind !== sd.kind
                            ) {
                              <span lang="en">{{ sd.beforeKind }} → {{ sd.kind }}</span>
                            } @else if (sd.kind ?? sd.beforeKind; as k) {
                              <span lang="en">{{ k }}</span>
                            }
                          </button>
                          <span class="change-tag" lang="en">{{ sd.change }}</span>
                          @if (sd.change === 'added') {
                            @if (sd.afterStatus) {
                              <code lang="en">{{ sd.afterStatus }}</code>
                            }
                            @if (sd.afterAtMs !== null) {
                              <span class="mono">{{ formatMs(sd.afterAtMs) }}</span>
                            }
                            @if (sd.afterCode) {
                              <code class="err-code" lang="en">{{ sd.afterCode }}</code>
                            }
                            @if (sd.afterText ?? sd.text; as txt) {
                              <span class="step-text" lang="en">{{ txt }}</span>
                            }
                          } @else if (sd.change === 'removed') {
                            @if (sd.beforeStatus) {
                              <code lang="en">{{ sd.beforeStatus }}</code>
                            }
                            @if (sd.beforeAtMs !== null) {
                              <span class="mono">{{ formatMs(sd.beforeAtMs) }}</span>
                            }
                            @if (sd.beforeCode) {
                              <code class="err-code" lang="en">{{ sd.beforeCode }}</code>
                            }
                            @if (sd.beforeText ?? sd.text; as txt) {
                              <span class="step-text" lang="en">{{ txt }}</span>
                            }
                          } @else {
                            @if (sd.beforeStatus !== sd.afterStatus) {
                              <code lang="en">
                                {{ sd.beforeStatus ?? '—' }} → {{ sd.afterStatus ?? '—' }}
                              </code>
                            }
                            @if (sd.beforeText === sd.afterText && sd.beforeAtMs !== sd.afterAtMs) {
                              <span class="mono">
                                {{ formatMs(sd.beforeAtMs) }} → {{ formatMs(sd.afterAtMs) }}
                              </span>
                            }
                            @if (sd.beforeCode !== sd.afterCode) {
                              <code class="err-code" lang="en">
                                {{ sd.beforeCode ?? '—' }} → {{ sd.afterCode ?? '—' }}
                              </code>
                            }
                            @if (sd.beforeText === sd.afterText && (sd.afterText ?? sd.text)) {
                              <span class="step-text" lang="en">{{ sd.afterText ?? sd.text }}</span>
                            }
                          }
                        </div>

                        @if (sd.change === 'changed' && sd.beforeText !== sd.afterText) {
                          <div class="evidence-row" data-testid="compare-step-before" lang="en">
                            <span class="evidence-label">{{
                              'Before (' + formatMs(sd.beforeAtMs) + '):'
                            }}</span>
                            <span class="step-text">{{ sd.beforeText ?? '—' }}</span>
                          </div>
                          <div class="evidence-row" data-testid="compare-step-after" lang="en">
                            <span class="evidence-label">{{
                              'After (' + formatMs(sd.afterAtMs) + '):'
                            }}</span>
                            <span class="step-text">{{ sd.afterText ?? '—' }}</span>
                          </div>
                        }

                        @if (
                          sd.beforeFailureWrite !== sd.afterFailureWrite ||
                          sd.beforeFailureWriteVariable !== sd.afterFailureWriteVariable
                        ) {
                          <div class="evidence-row" data-testid="compare-step-failure-write">
                            <span class="evidence-label" i18n>原因書込み:</span>
                            <code lang="en">
                              {{ sd.beforeFailureWriteVariable ?? sd.beforeFailureWrite ?? '—' }} →
                              {{ sd.afterFailureWriteVariable ?? sd.afterFailureWrite ?? '—' }}
                            </code>
                          </div>
                        }

                        @for (cd of sd.conditionDiffs; track cd.condition) {
                          <div class="evidence-row" data-testid="compare-step-condition-diff">
                            <span class="evidence-label" i18n>条件 #{{ cd.condition }}:</span>
                            <code lang="en">{{
                              cd.afterVariable ?? cd.beforeVariable ?? '?'
                            }}</code>
                            @let exp = formatExpected(cd.afterExpected ?? cd.beforeExpected);
                            @let expAv =
                              cd.afterExpectedAvailability ?? cd.beforeExpectedAvailability;
                            @if (exp || expAv) {
                              <span class="mono" lang="en"
                                >({{
                                  exp && expAv
                                    ? exp + ', availability ' + expAv
                                    : exp
                                      ? exp
                                      : 'availability ' + expAv
                                }})</span
                              >
                            }
                            @if (
                              exp ||
                              cd.beforeActual !== null ||
                              cd.afterActual !== null ||
                              cd.beforeSampleMs !== null ||
                              cd.afterSampleMs !== null
                            ) {
                              <span class="mono">
                                {{ formatScalar(cd.beforeActual) }} →
                                {{ formatScalar(cd.afterActual) }}
                              </span>
                            }
                            @if (cd.beforeSampleMs !== null || cd.afterSampleMs !== null) {
                              <span class="mono">
                                [{{ formatMs(cd.beforeSampleMs) }} →
                                {{ formatMs(cd.afterSampleMs) }}]
                              </span>
                            }
                            @if (
                              cd.beforeExpectedAvailability !== null ||
                              cd.afterExpectedAvailability !== null ||
                              cd.beforeActualAvailability !== null ||
                              cd.afterActualAvailability !== null ||
                              cd.beforeAvailabilityMs !== null ||
                              cd.afterAvailabilityMs !== null ||
                              cd.beforeAvailabilitySinceMs !== null ||
                              cd.afterAvailabilitySinceMs !== null ||
                              cd.beforeAvailabilityReason !== null ||
                              cd.afterAvailabilityReason !== null
                            ) {
                              <span
                                class="mono"
                                data-testid="compare-condition-availability"
                                lang="en"
                              >
                                {{
                                  'availability: ' +
                                    (cd.beforeActualAvailability ?? '—') +
                                    ' → ' +
                                    (cd.afterActualAvailability ?? '—')
                                }}
                                @if (
                                  cd.beforeAvailabilityMs !== null ||
                                  cd.afterAvailabilityMs !== null
                                ) {
                                  {{
                                    '[' +
                                      formatMs(cd.beforeAvailabilityMs) +
                                      ' → ' +
                                      formatMs(cd.afterAvailabilityMs) +
                                      ']'
                                  }}
                                }
                                @if (
                                  cd.beforeAvailabilitySinceMs !== null ||
                                  cd.afterAvailabilitySinceMs !== null
                                ) {
                                  {{
                                    '(since ' +
                                      formatMs(cd.beforeAvailabilitySinceMs) +
                                      ' → ' +
                                      formatMs(cd.afterAvailabilitySinceMs) +
                                      ')'
                                  }}
                                }
                                @if (
                                  cd.beforeAvailabilityReason !== null ||
                                  cd.afterAvailabilityReason !== null
                                ) {
                                  {{
                                    '(' +
                                      (cd.beforeAvailabilityReason ?? '—') +
                                      ' → ' +
                                      (cd.afterAvailabilityReason ?? '—') +
                                      ')'
                                  }}
                                }
                              </span>
                            }
                            @if (formatCompared(cd.beforeCompared); as bc) {
                              <span class="mono muted" lang="en">{{ 'Before: ' + bc }}</span>
                            }
                            @if (formatCompared(cd.afterCompared); as ac) {
                              <span class="mono muted" lang="en">{{ 'After: ' + ac }}</span>
                            }
                            @let sampleAt =
                              cd.afterSampleMs ??
                              cd.beforeSampleMs ??
                              cd.afterAvailabilityMs ??
                              cd.beforeAvailabilityMs;
                            @if (sampleAt !== null) {
                              <button
                                type="button"
                                class="jump-link"
                                data-testid="compare-condition-jump"
                                (click)="focusAt(sampleAt)"
                                i18n
                              >
                                {{ sampleAt }} ms
                              </button>
                            }
                          </div>
                        }

                        @for (wd of sd.writeDiffs; track wd.index) {
                          <div class="evidence-row" data-testid="compare-step-write-diff">
                            <span class="evidence-label" i18n>書込み #{{ wd.index }}:</span>
                            <code lang="en">{{
                              wd.afterVariable ?? wd.beforeVariable ?? '?'
                            }}</code>
                            <span class="mono">
                              {{ formatScalar(wd.beforeValue) }} → {{ formatScalar(wd.afterValue) }}
                            </span>
                            @if (wd.beforeApplied !== wd.afterApplied) {
                              <span class="mono" lang="en">{{
                                'applied: ' +
                                  formatScalar(wd.beforeApplied) +
                                  ' → ' +
                                  formatScalar(wd.afterApplied)
                              }}</span>
                            }
                            @if (wd.beforeReason !== wd.afterReason) {
                              <span class="mono" lang="en">
                                {{ wd.beforeReason ?? '—' }} → {{ wd.afterReason ?? '—' }}
                              </span>
                            }
                            @let writeAt = wd.afterAtMs ?? wd.beforeAtMs;
                            @if (writeAt !== null) {
                              <button
                                type="button"
                                class="jump-link"
                                data-testid="compare-write-jump"
                                (click)="focusAt(writeAt)"
                                i18n
                              >
                                {{ writeAt }} ms
                              </button>
                            }
                          </div>
                        }

                        @if (sd.canEvidenceDiff; as ce) {
                          <div class="evidence-row" data-testid="compare-step-can-evidence-diff">
                            <span class="evidence-label" i18n>CAN 根拠:</span>
                            <span class="mono" lang="en">{{ formatCanTarget(ce) }}</span>
                            @if (ce.beforeMatchedCount !== ce.afterMatchedCount) {
                              <span class="mono" lang="en">{{
                                'matched: ' +
                                  (ce.beforeMatchedCount ?? '—') +
                                  ' → ' +
                                  (ce.afterMatchedCount ?? '—')
                              }}</span>
                            }
                            @if (
                              ce.beforeObservableAtMs !== ce.afterObservableAtMs ||
                              ce.beforeAtMs !== ce.afterAtMs
                            ) {
                              <span class="mono">
                                {{ formatMs(ce.beforeObservableAtMs ?? ce.beforeAtMs) }} →
                                {{ formatMs(ce.afterObservableAtMs ?? ce.afterAtMs) }}
                              </span>
                            }
                            @for (sig of ce.signalDiffs; track sig.name) {
                              <span class="signal-chip mono" lang="en">
                                {{ sig.name }}: {{ sig.beforeActual ?? '—' }} →
                                {{ sig.afterActual ?? '—' }}
                                @if (sig.afterExpected ?? sig.beforeExpected; as sexp) {
                                  {{ '(exp ' + sexp + ')' }}
                                }
                              </span>
                            }
                            @let ceMs = canJumpMs(ce);
                            @if (ceMs !== null) {
                              <button
                                type="button"
                                class="jump-link"
                                data-testid="compare-can-evidence-jump"
                                (click)="focusAt(ceMs)"
                                i18n
                              >
                                {{ ceMs }} ms
                              </button>
                            }
                          </div>
                        }
                      </div>
                    }
                  </div>
                }

                @if (hasVariableDiffs()) {
                  <div class="diff-category" data-testid="compare-variable-diffs">
                    <h3 class="category-title" i18n>乖離した信号（{{ d.variables.total }} 件）</h3>
                    <div class="var-list">
                      @for (vd of d.variables.items; track vd.variable + ':' + vd.source) {
                        <button
                          type="button"
                          class="var-jump-btn"
                          data-testid="compare-var-jump"
                          [attr.data-variable]="vd.variable"
                          (click)="revealVariable(vd.variable, vd.firstDivergenceMs)"
                        >
                          <code lang="en">{{ vd.variable }}</code>
                          <span class="var-source" lang="en">{{ vd.source }}</span>
                          <span class="mono">{{
                            vd.firstDivergenceMs +
                              ' ms: ' +
                              formatScalar(vd.beforeAtFirst) +
                              ' → ' +
                              formatScalar(vd.afterAtFirst)
                          }}</span>
                          @if (vd.maxAbsDiff !== null) {
                            <span class="mono muted" i18n>
                              最大差 {{ formatScalar(vd.maxAbsDiff) }}
                            </span>
                          }
                          @if (
                            (vd.finalBefore === null || vd.finalAfter === null) &&
                            (vd.lastBeforeMs !== null || vd.lastAfterMs !== null)
                          ) {
                            <span class="mono muted" data-testid="compare-var-last" lang="en">{{
                              formatVarLast(vd)
                            }}</span>
                          }
                        </button>
                      }
                    </div>
                    @if (d.variables.truncated) {
                      <p class="truncated-hint" i18n>
                        ほかに
                        {{ d.variables.total - d.variables.items.length }} 件の乖離信号があります。
                      </p>
                    }
                    @if (d.addedVariables.length > 0) {
                      <p class="var-membership" data-testid="compare-added-variables">
                        <span i18n>After のみ:</span>&ngsp;
                        <code lang="en">{{ d.addedVariables.join(', ') }}</code>
                      </p>
                    }
                    @if (d.removedVariables.length > 0) {
                      <p class="var-membership" data-testid="compare-removed-variables">
                        <span i18n>Before のみ:</span>&ngsp;
                        <code lang="en">{{ d.removedVariables.join(', ') }}</code>
                      </p>
                    }
                  </div>
                }

                @if (hasAvailabilityDiffs()) {
                  <div class="diff-category" data-testid="compare-availability-diffs">
                    <h3 class="category-title" i18n>
                      利用状態が乖離した信号（{{ d.availability.total }} 件）
                    </h3>
                    <div class="var-list">
                      @for (ad of d.availability.items; track ad.variable) {
                        <button
                          type="button"
                          class="var-jump-btn"
                          data-testid="compare-availability-jump"
                          [attr.data-variable]="ad.variable"
                          (click)="revealVariable(ad.variable, ad.firstDivergenceMs)"
                        >
                          <code lang="en">{{ ad.variable }}</code>
                          <span class="mono">{{
                            ad.firstDivergenceMs +
                              ' ms: ' +
                              (ad.beforeAtFirst ?? 'null') +
                              ' → ' +
                              (ad.afterAtFirst ?? 'null')
                          }}</span>
                          <span class="mono muted" i18n>
                            遷移 {{ ad.transitionsBefore }} → {{ ad.transitionsAfter }}
                          </span>
                        </button>
                      }
                    </div>
                    @if (d.availability.truncated) {
                      <p class="truncated-hint" i18n>
                        ほかに
                        {{ d.availability.total - d.availability.items.length }}
                        件の利用状態差分があります。
                      </p>
                    }
                  </div>
                }

                @if (hasOtherDiffs()) {
                  <div class="diff-category" data-testid="compare-other-diffs">
                    <h3 class="category-title" i18n>Fault・イベント・インライン CAN 差分</h3>
                    <div class="other-diff-rows">
                      @if (d.faults.total > 0) {
                        <div class="other-row" data-testid="compare-fault-diffs">
                          <span i18n>
                            Fault 差分: Before のみ {{ d.faults.totalBefore }} 件 / After のみ
                            {{ d.faults.totalAfter }} 件
                          </span>
                          @let fMs = earliestFaultMs();
                          @if (fMs !== null) {
                            <button
                              type="button"
                              class="jump-link"
                              data-testid="compare-fault-jump"
                              (click)="focusAt(fMs)"
                              i18n
                            >
                              先頭 {{ fMs }} ms へ移動
                            </button>
                          }
                        </div>
                      }
                      @if (d.events.total > 0) {
                        <div class="other-row" data-testid="compare-event-diffs">
                          <span i18n>
                            イベント差分: Before のみ {{ d.events.totalBefore }} 件 / After のみ
                            {{ d.events.totalAfter }} 件
                          </span>
                          @let eMs = earliestEventMs();
                          @if (eMs !== null) {
                            <button
                              type="button"
                              class="jump-link"
                              data-testid="compare-event-jump"
                              (click)="focusAt(eMs)"
                              i18n
                            >
                              先頭 {{ eMs }} ms へ移動
                            </button>
                          }
                        </div>
                      }
                      @if (
                        d.can.total > 0 ||
                        d.can.requestedEvictedBefore ||
                        d.can.requestedEvictedAfter
                      ) {
                        <div class="other-row" data-testid="compare-can-diffs">
                          <span i18n>
                            インライン CAN 差分: Before のみ {{ d.can.totalBefore }} 件 / After のみ
                            {{ d.can.totalAfter }} 件
                          </span>
                          @if (d.can.requestedEvictedBefore || d.can.requestedEvictedAfter) {
                            <span class="eviction-tag" i18n>（リング欠落あり）</span>
                          }
                          @let cMs = earliestCanMs();
                          @if (cMs !== null) {
                            <button
                              type="button"
                              class="jump-link"
                              data-testid="compare-can-jump"
                              (click)="focusAt(cMs)"
                              i18n
                            >
                              先頭 {{ cMs }} ms へ移動
                            </button>
                          }
                        </div>
                      }
                    </div>
                  </div>
                }
              </div>
            }
          </section>
        }

        @if (afterDoc(); as doc) {
          <app-timeline-view
            #timelineView
            [dataMode]="true"
            [timelineUrl]="afterToken()"
            [compareUrl]="beforeToken()"
            [data]="doc"
            [fileName]="afterLabel()"
            [compareData]="beforeDoc()"
            [compareFileName]="beforeLabel()"
            [divergenceAt]="divergenceAt()"
            [autoExpand]="true"
            [initialCursor]="initialCursor()"
          />
        }
      </mat-card-content>
    </mat-card>
  `,
  styles: `
    :host {
      display: block;
      margin-block-end: var(--app-space-3);
    }
    .compare-content,
    .diff-summary,
    .diff-categories {
      display: grid;
      gap: var(--app-space-2);
    }
    .live-banner,
    .reload-banner,
    .diff-banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--app-space-2);
      padding: var(--app-space-1) var(--app-space-2);
      border-radius: 6px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      font: var(--mat-sys-body-small);
    }
    .live-banner {
      border-color: var(--pw-accent, var(--mat-sys-primary));
      background: var(--pw-accent-soft, var(--mat-sys-secondary-container));
      color: var(--pw-accent-ink, var(--mat-sys-on-secondary-container));
    }
    .reload-banner {
      border-color: var(--pw-warn-border, var(--mat-sys-outline));
      background: var(--pw-warn-soft, var(--mat-sys-surface-container-high));
      color: var(--pw-warn-ink, var(--mat-sys-on-surface));
    }
    .loading-hint,
    .muted,
    .truncated-hint,
    .var-membership,
    .status-diff {
      margin: 0;
      color: var(--mat-sys-on-surface-variant);
      font: var(--mat-sys-body-small);
    }
    .load-error {
      margin: 0;
      padding: var(--app-space-1) var(--app-space-2);
      border: 1px solid var(--mat-sys-error);
      border-radius: 6px;
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      font: var(--mat-sys-body-small);
    }
    .diff-banner.identical {
      justify-content: flex-start;
      border-color: var(--pw-ok-border, var(--mat-sys-primary));
      background: var(--pw-ok-soft, var(--mat-sys-secondary-container));
      color: var(--pw-ok-ink, var(--mat-sys-on-secondary-container));
      font: var(--mat-sys-label-large);
    }
    .diff-banner.diverged {
      border-color: var(--pw-warn-border, var(--mat-sys-error));
      border-inline-start-width: 4px;
      background: var(--pw-warn-soft, var(--mat-sys-error-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-error-container));
    }
    .diff-banner.non-timed {
      border-inline-start-width: 4px;
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
    }
    .diff-head-info,
    .can-jump-actions,
    .step-diff-head,
    .evidence-row,
    .other-row,
    .var-list {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
    }
    .divergence-pill {
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--mat-sys-error);
      color: var(--mat-sys-on-error);
      font: var(--mat-sys-label-large);
      font-variant-numeric: tabular-nums;
    }
    .non-timed-title {
      font: var(--mat-sys-title-small);
    }
    .reason-list {
      margin: 0;
      padding-inline-start: 1.25em;
    }
    .diff-category {
      display: grid;
      gap: 6px;
      padding: var(--app-space-2);
      border: 1px solid var(--pw-border-subtle, var(--mat-sys-outline-variant));
      border-radius: 6px;
    }
    .category-title {
      margin: 0;
      font: var(--mat-sys-label-large);
      color: var(--mat-sys-on-surface-variant);
    }
    .step-diff-item {
      display: grid;
      gap: 4px;
      padding: 6px 8px;
      border-radius: 4px;
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
      font: var(--mat-sys-body-small);
    }
    .evidence-row {
      padding-inline-start: var(--app-space-2);
      border-inline-start: 2px solid var(--pw-border, var(--mat-sys-outline-variant));
    }
    .evidence-label {
      font: var(--mat-sys-label-medium);
      color: var(--mat-sys-on-surface-variant);
    }
    .var-jump-btn,
    .inline-btn,
    .jump-link {
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 5px;
      padding: 3px 8px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
      font: var(--mat-sys-label-medium);
      cursor: pointer;
    }
    .var-jump-btn {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
      font: var(--mat-sys-body-small);
    }
    .var-jump-btn:hover {
      border-color: var(--mat-sys-primary);
    }
    .jump-link,
    .inline-btn {
      white-space: nowrap;
    }
    .jump-link {
      color: var(--mat-sys-primary);
    }
    .inline-btn:disabled {
      opacity: 0.45;
      cursor: default;
    }
    .var-source,
    .change-tag,
    .signal-chip {
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--mat-sys-surface-container-high);
      font-size: 0.75rem;
    }
    .compact-btn {
      min-inline-size: 0;
      padding-inline: 10px;
      block-size: 30px;
    }
    .mono {
      font-family: ui-monospace, monospace;
      font-variant-numeric: tabular-nums;
    }
    .err-code,
    .eviction-tag {
      color: var(--mat-sys-error);
      font-weight: 600;
    }
    button:focus-visible {
      outline: 2px solid var(--mat-sys-primary);
      outline-offset: 2px;
    }
  `,
})
export class TimelineCompareCard {
  private readonly router = inject(Router, { optional: true });
  private readonly timelineView = viewChild<TimelineView>('timelineView');

  readonly afterToken = input<TimelineSourceToken | null>(null);
  readonly beforeToken = input<TimelineSourceToken | null>(null);
  readonly afterServerUrl = input<string | null>(null);
  readonly beforeServerUrl = input<string | null>(null);
  readonly afterLabel = input('');
  readonly beforeLabel = input('');
  readonly afterDoc = input<TimelineDocument | null>(null);
  readonly beforeDoc = input<TimelineDocument | null>(null);
  readonly afterLoading = input(false);
  readonly beforeLoading = input(false);
  readonly afterError = input<string | null>(null);
  readonly beforeError = input<string | null>(null);
  readonly diff = input<TimelineDiffResult | null>(null);
  readonly divergenceAt = input<number | null>(null);
  readonly retainedTimelines = input<readonly RetainedTimelineSummary[]>([]);
  readonly localAfterName = input<string | null>(null);
  readonly localBeforeName = input<string | null>(null);
  readonly standaloneHref = input<string | null>(null);
  readonly localFileError = input<string | null>(null);
  readonly reloadNotice = input<string | null>(null);
  readonly liveRunBanner = input<LiveRunBanner | null>(null);
  readonly initialCursor = input<number | null>(null);

  readonly selectAfter = output<string>();
  readonly selectBefore = output<string | null>();
  readonly selectAfterFile = output<File>();
  readonly selectBeforeFile = output<File>();
  readonly swapSides = output();
  readonly returnToLive = output();
  readonly dismissLocalFileError = output();
  readonly dismissReloadNotice = output();

  protected readonly nonTimedReasons = computed(() => {
    const d = this.diff();
    if (!d || d.identical || this.divergenceAt() !== null) return [];
    return nonTimedDiffReasons(d);
  });

  protected readonly hasStepOrScenarioDiffs = computed(() => {
    const d = this.diff();
    if (!d) return false;
    return (
      d.scenarioFailureDiff !== null || d.stepDiffs.length > 0 || d.beforeStatus !== d.afterStatus
    );
  });

  protected readonly hasVariableDiffs = computed(() => {
    const d = this.diff();
    if (!d) return false;
    return (
      d.variables.items.length > 0 || d.addedVariables.length > 0 || d.removedVariables.length > 0
    );
  });

  protected readonly hasAvailabilityDiffs = computed(() => {
    const d = this.diff();
    return Boolean(d && (d.availability?.total ?? 0) > 0);
  });

  protected readonly hasOtherDiffs = computed(() => {
    const d = this.diff();
    if (!d) return false;
    return (
      d.faults.total > 0 ||
      d.events.total > 0 ||
      d.can.total > 0 ||
      d.can.requestedEvictedBefore ||
      d.can.requestedEvictedAfter
    );
  });

  protected readonly scenarioFailureJumpMs = computed<number | null>(() => {
    const sfd = this.diff()?.scenarioFailureDiff;
    if (!sfd) return null;
    const candidates = [sfd.beforeFailedAtMs, sfd.afterFailedAtMs].filter(isFiniteNonNegative);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  });

  protected readonly earliestFaultMs = computed<number | null>(() => {
    const faults = this.diff()?.faults;
    if (!faults) return null;
    const candidates = [...faults.onlyBefore, ...faults.onlyAfter]
      .map((f) => f.effectiveStartMs ?? f.requestedStartMs)
      .filter(isFiniteNonNegative);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  });

  protected readonly earliestEventMs = computed<number | null>(() => {
    const events = this.diff()?.events;
    if (!events) return null;
    const candidates = [...events.onlyBefore, ...events.onlyAfter]
      .map((e) => e.atMs)
      .filter(isFiniteNonNegative);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  });

  protected readonly earliestCanMs = computed<number | null>(() => {
    const can = this.diff()?.can;
    if (!can) return null;
    const candidates = [...can.onlyBefore, ...can.onlyAfter]
      .map((c) => c.atMs)
      .filter(isFiniteNonNegative);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  });

  protected focusAt(atMs: number): void {
    this.timelineView()?.focusAt(atMs);
  }

  protected revealVariable(varName: string, atMs: number): void {
    this.timelineView()?.revealAndFocusVariable(varName, atMs);
  }

  protected jumpToStepDiff(sd: TimelineStepDiff): void {
    if (sd.change !== 'removed') {
      this.timelineView()?.showStep(sd.index);
      return;
    }
    const atMs = stepDiffJumpMs(sd);
    if (atMs !== null) {
      this.timelineView()?.focusAt(atMs);
    }
  }

  protected openCan(role: CanCompareRole, atMs: number | null): void {
    const target = role === 'before' ? this.beforeToken() : this.afterToken();
    if (!target) return;
    const peer = role === 'before' ? this.afterToken() : this.beforeToken();
    const queryParams: Record<string, string | number> = { timeline: target };
    if (peer !== null) {
      queryParams['compare'] = peer;
      queryParams['compareRole'] = role;
    }
    if (isFiniteNonNegative(atMs)) {
      queryParams['at'] = atMs;
    }
    void this.router?.navigate(['/can'], { queryParams });
  }

  protected formatMs(ms: number | null | undefined): string {
    return isFiniteNonNegative(ms) ? `${ms} ms` : '—';
  }

  protected formatScalar(v: TimelineScalarValue): string {
    return formatDiffScalar(v);
  }

  protected formatVarLast(vd: TimelineVariableDiff): string {
    const fmt = (val: TimelineScalarValue, atMs: number | null) =>
      atMs === null ? '—' : `${formatDiffScalar(val)}@${this.formatMs(atMs)}`;
    return `last: ${fmt(vd.lastBefore, vd.lastBeforeMs)} → ${fmt(vd.lastAfter, vd.lastAfterMs)}`;
  }

  protected formatExpected(
    comps: readonly TimelineDocumentComparison[] | null | undefined,
  ): string {
    return formatExpectedComparisons(comps);
  }

  protected formatCompared(
    compared: readonly TimelineDocumentFailedCompared[] | null | undefined,
  ): string {
    return formatComparedValues(compared);
  }

  protected formatCanTarget(ce: TimelineStepCanEvidenceDiff): string {
    return formatCanEvidenceTarget(ce);
  }

  protected canJumpMs(ce: TimelineStepCanEvidenceDiff): number | null {
    return canEvidenceJumpMs(ce);
  }
}
