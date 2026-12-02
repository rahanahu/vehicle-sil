import {
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog, MatDialogRef } from '@angular/material/dialog';
import {
  FrontControls,
  FrontStatus,
  PHASES,
  RunTarget,
  SessionView,
  isRunActive,
  phaseIndex,
  severityRank,
} from '@vehicle-sil/gui-client';
import { MeasurePipe } from '../core/format/measure-pipe';
import { settledAfter } from '../core/streams/stream-signals';
import { reasonText } from '../widgets/control-labels';
import { ForceStopDialog } from './force-stop-dialog';
import { LATE_ANNOUNCEMENT, latenessText, phaseLabel } from './labels';
import { ACTION_GUARD, ACTION_GUARD_MS, outcomeToneOf, stopRequestsOf } from './run-outcome';
import { StopAction } from './run-session';

export { ACTION_GUARD, ACTION_GUARD_MS };

/**
 * Sticky Phase & Summary metadata strip on `/`.
 * Execution buttons, speed preset controls, virtual time, and the primary outcome pill
 * live in the Tier 2 `app-control-bar` header so there is only one authoritative control set.
 */
@Component({
  selector: 'app-run-status',
  imports: [MatButtonModule, MeasurePipe],
  templateUrl: './run-status.html',
  styleUrl: './run-status.css',
})
export class RunStatus {
  private readonly list = new Intl.ListFormat(inject(LOCALE_ID), { type: 'conjunction' });
  private readonly dialog = inject(MatDialog);
  private readonly document = inject(DOCUMENT);
  private readonly hostElement = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly guardMs = inject(ACTION_GUARD);
  private forceDialog: MatDialogRef<ForceStopDialog, boolean> | null = null;

  readonly session = input.required<SessionView | null>();
  readonly currentTarget = input<() => RunTarget | null>(() => null);
  /** 実行の状態と結果（正面の口の `status`）。色、結果の文、異常終了かは、ここから決める。 */
  readonly status = input.required<FrontStatus>();
  /** 開始、停止、待たずに止めるを押せるか、押せない理由（正面の口の `controls`）。 */
  readonly controls = input.required<FrontControls>();
  /** サーバーと揃っている（つながっていて、再送を受け終えた）。揃っていないときの、帯の一言に使う。 */
  readonly ready = input.required<boolean>();
  /** 開始を送って、応答を待っている。 */
  readonly starting = input(false);
  /** 停止を送って、応答を待っている。 */
  readonly stopping = input<StopAction | null>(null);
  /** 開始の応答を待っている間に、止めるよう頼んだ。 */
  readonly stopWhileStarting = input(false);
  readonly elapsedMs = input.required<number | null>();
  /** 始められない理由（なければ空）。 */
  readonly blockedBy = input.required<readonly string[]>();

  readonly forceStop = output<RunTarget>();
  /** 結果（または異常終了）の詳しい表示へ移りたい。 */
  readonly showDetails = output();

  /** 待たずに止めるボタンが、最後にフォーカスを持っていた（消えたら、帯の文へフォーカスを移す）。 */
  private forceHadFocus = false;

  private readonly running = computed(() => isRunActive(this.session()));
  private readonly stopRequests = computed(() =>
    stopRequestsOf(this.session(), this.controls(), this.starting()),
  );

  /** 開始を押せない理由（押せるなら null）: 正面の口の理由を先に、次にこの画面の入力の都合。 */
  private readonly startBlocked = computed<string | null>(() => {
    const control = this.controls().start;
    if (control.reason) return reasonText('start', control.reason);
    return this.blockedBy()[0] ?? null;
  });

  protected readonly stopInProgress = computed(
    () =>
      (this.running() || this.starting()) &&
      (this.stopRequests() >= 1 || this.stopping() !== null || this.stopWhileStarting()),
  );

  private readonly stopApplies = computed(() => this.running() || this.starting());

  /**
   * 「待たずに止める」を出すか: 順に止めるよう頼んだ後、まだ待たずに止めるよう頼んでいないとき（押せるかは
   * `controls.force_stop`）。
   */
  protected readonly canForce = computed(() => {
    const force = this.controls().force_stop;
    return this.stopRequests() >= 1 && (force.ok || force.reason?.code === 'busy');
  });
  /** 「待たずに止める」を押せるか。 */
  private readonly forceEnabled = computed(() => this.controls().force_stop.ok);
  protected readonly forceArmed = settledAfter(this.forceEnabled, this.guardMs);

  /** 帯に出す理由の 1 行: 開始が関係する間は開始できない理由、止められる間は停止の事情。 */
  protected readonly reason = computed<string | null>(() => {
    if (this.stopApplies()) {
      if (!this.ready() && !this.stopInProgress()) {
        return $localize`最新の状態は見えていませんが、止めるよう頼むことはできます。`;
      }
      return null;
    }
    return this.startBlocked();
  });

  protected readonly elapsedSeconds = computed(() => {
    const ms = this.elapsedMs();
    return ms === null ? null : ms / 1000;
  });

  /**
   * 実時間への遅れ（実行中で、許容を超えて遅れた刻みがあるとき。色だけでなく文で）。途中で最速に変えても、それまでの
   * 遅れは出したまま。結果が出たら、結果のカードが言う。
   */
  protected readonly lateText = computed(() => {
    const session = this.session();
    const time = session?.time;
    if (!isRunActive(session) || session!.result || !time || time.lateSteps === null) return null;
    return latenessText({
      lateSteps: time.lateSteps,
      maxLateMs: time.maxLateMs ?? 0,
      slippedMs: time.slippedMs ?? 0,
    });
  });

  protected readonly lateAnnouncement = computed(() =>
    this.lateText() === null ? '' : LATE_ANNOUNCEMENT,
  );

  /** 読めなかった部分の名前（あれば、並べた文）。 */
  protected readonly unreadable = computed(() => {
    const parts = this.session()?.unreadable ?? [];
    return parts.length === 0 ? null : this.list.format(parts);
  });

  /** 失敗したとき（結果の色が悪い）、最初の誤り（ランチャーの英語の文。所見はセッションの写しから）。 */
  protected readonly firstError = computed(() => {
    const session = this.session();
    const result = this.status().result;
    // 止めた実行と中断は誤りではない（所見は注記だけ）
    if (!result || !session?.result || outcomeToneOf(result, session) !== 'bad') return null;
    const findings = session.result.findings;
    const worst = [...findings].sort(
      (a, b) => severityRank(a.severity) - severityRank(b.severity),
    )[0];
    return worst ? `${worst.code}: ${worst.message}` : null;
  });

  /** 動いているランチャーから、心拍も含めて何も届かない秒数（なければ null）。 */
  protected readonly silentSeconds = computed(() => {
    const session = this.session();
    return isRunActive(session) ? session!.launcher.silentSeconds : null;
  });

  /** 結果（または異常終了）がある。 */
  protected readonly hasDetails = computed(() => {
    const run = this.status().run;
    return run === 'ended' || run === 'crashed';
  });

  /** 段階。結果を出さずに終わったら、止まった段階に印を付け、「終了」まで進める。 */
  protected readonly steps = computed(() => {
    const session = this.session();
    const crashed = this.status().run === 'crashed';
    const reached = session ? session.phaseRank : -1;
    const current = session && !isRunActive(session) ? phaseIndex('ended') : reached;
    return PHASES.map((phase, i) => {
      const cut = crashed && i === reached && phase !== 'ended';
      return {
        phase,
        label: cut ? $localize`${phaseLabel(phase)}:phase:（中断）` : phaseLabel(phase),
        state: cut
          ? 'cut'
          : crashed && i > reached && i < current
            ? 'todo'
            : i < current
              ? 'done'
              : i === current
                ? 'current'
                : 'todo',
      };
    });
  });
  protected readonly unknownPhase = computed(() => {
    const phase = this.session()?.phase ?? null;
    return phase !== null && phaseIndex(phase) < 0 ? phase : null;
  });

  constructor() {
    effect(() => {
      if (!this.canForce()) this.forceDialog?.close(false);
    });
    afterRenderEffect(() => {
      if (this.canForce() || !this.forceHadFocus) return;
      this.forceHadFocus = false;
      const active = this.document.activeElement;
      if (!active || active === this.document.body) this.focusOutcome();
    });
    let stickyTarget: HTMLElement | null = null;
    const syncStickyPadding = () => {
      const host = this.hostElement.nativeElement;
      const target =
        (host.closest('mat-sidenav-content') as HTMLElement | null) ??
        this.document.documentElement;
      if (stickyTarget && stickyTarget !== target) {
        stickyTarget.style.removeProperty('--app-sticky-top');
      }
      stickyTarget = target;
      const height = Math.ceil(host.getBoundingClientRect().height);
      if (height > 0) {
        target.style.setProperty('--app-sticky-top', `${height + 8}px`);
      }
    };
    afterRenderEffect(() => {
      syncStickyPadding();
    });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(syncStickyPadding);
      resizeObserver.observe(this.hostElement.nativeElement);
    }
    inject(DestroyRef).onDestroy(() => {
      this.forceDialog?.close(false);
      resizeObserver?.disconnect();
      stickyTarget?.style.removeProperty('--app-sticky-top');
    });
  }

  private focusOutcome(): void {
    const outcome = this.document.getElementById('run-outcome');
    if (outcome instanceof HTMLElement) outcome.focus();
  }

  protected forceFocus(focused: boolean, event?: FocusEvent): void {
    if (focused) this.forceHadFocus = true;
    else if (event?.relatedTarget) this.forceHadFocus = false;
  }

  protected askForceStop(): void {
    if (!this.forceEnabled() || !this.forceArmed() || this.forceDialog) return;
    const target = this.currentTarget()();
    if (!target) return;
    this.forceDialog = this.dialog.open<ForceStopDialog, void, boolean>(ForceStopDialog);
    this.forceDialog.afterClosed().subscribe((confirmed) => {
      this.forceDialog = null;
      const current = this.currentTarget()();
      if (
        confirmed &&
        this.forceEnabled() &&
        current?.run_id === target.run_id &&
        current.instance === target.instance
      )
        this.forceStop.emit(target);
      if (!this.canForce()) this.focusOutcome();
    });
  }
}
