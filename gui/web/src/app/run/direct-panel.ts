import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import type { RunTarget } from '@vehicle-sil/gui-client';
import {
  DirectDiagnostics,
  failure,
  type Candidate,
  type DirectStatus,
  type Preparation,
} from '../core/session/direct-diagnostics';
import { RunAction } from '../core/session/run-action';
import { RunSession } from './run-session';

interface Displayed {
  key: string;
  run: RunTarget | null;
  instance: string;
  targets: string[];
}

@Component({
  selector: 'app-direct-panel',
  imports: [MatButtonModule, RunAction],
  providers: [DirectDiagnostics],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      display: block;
      margin-block: 8px;
    }
    section {
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: 10px;
      padding: 12px;
    }
    .row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      overflow-wrap: anywhere;
    }
    p {
      overflow-wrap: anywhere;
      margin-block: 6px;
    }
    strong {
      font-variant-numeric: tabular-nums;
    }
  `,
  template: `
    <button
      type="button"
      matButton
      [attr.aria-expanded]="open()"
      (click)="toggle()"
      data-testid="direct-panel"
      i18n
    >
      直結診断（Vector XL）
    </button>
    @if (current() && status()?.targets?.length; as count) {
      <span role="status">
        <strong i18n>接続先 {{ count }} 件</strong>
        @if (!open()) {
          <span i18n>（前回確認時）</span>
        }
      </span>
    }
    @if (open()) {
      <section>
        <div class="row">
          <strong i18n>車両なしで診断</strong>
          <button type="button" matButton (click)="load()" [disabled]="starting()" i18n>
            候補を更新
          </button>
          @for (row of rows(); track row.id + row.version) {
            <button
              type="button"
              matButton="outlined"
              appRunAction
              (click)="prepare(row)"
              [disabled]="starting() || !current()"
              data-testid="direct-prepare"
            >
              <span i18n>準備</span> {{ row.label }} · {{ row.version.slice(0, 8) }}
            </button>
          }
        </div>
        @if (prepared(); as choice) {
          <p i18n>接続先を選ぶと診断を開始し、CAN フレームを送信します。</p>
          <div class="row">
            <strong>{{ choice.peer }}</strong>
            @for (ch of choice.channels; track ch.id) {
              <button
                type="button"
                matButton="outlined"
                appRunAction
                data-testid="direct-channel"
                [disabled]="ch.busy || !current() || starting()"
                (click)="start(choice, ch.id)"
              >
                {{ ch.label }} · {{ ch.hw_type }} / {{ ch.hw_index }} / {{ ch.serial }} /
                {{ ch.hw_channel }}
                @if (ch.shared) {
                  <span i18n>別プロセスと共有</span>
                }
                @if (ch.busy) {
                  <span i18n>使用中</span>
                }
              </button>
            } @empty {
              <span i18n>選択できる機器がありません。</span>
            }
          </div>
        }
        @if (preparing() || prepared()) {
          <button type="button" matButton (click)="cancel()" i18n>取消</button>
        }
        <p role="status">{{ message() }}</p>
        @if (instance() && !rows().length) {
          <p i18n>
            GUI サーバーの起動時に
            <code
              >vehicle-sil-gui --direct-xl &lt;PEER&gt; &lt;SIL&gt; &lt;DIRECT&gt;
              &lt;BRIDGE&gt;</code
            >
            で診断器の YAML と 3 つの実行ファイルを指定してください（認証が必要です）。
          </p>
        }
        @if (stale()) {
          <p role="alert" i18n>直結の状態を取得できません。表示を更新してください。</p>
        }
        @for (t of status()?.targets; track t.target) {
          <p>
            <strong>{{ t.target }} · {{ t.peer }}</strong> · {{ t.channel }} · {{ t.state }}
            {{ t.result }}
            @if (t.state === 'unreleased') {
              <span i18n>未回収</span>
            }
            @if (t.shared_bus) {
              <span i18n>同じ仮想バス上で応答が重複する可能性があります。</span>
            }
          </p>
        }
        @for (shown of display(); track shown.key) {
          <div class="row">
            <span i18n>停止対象</span>
            @if (shown.run) {
              <strong><span i18n>Run</span> {{ shown.run.run_id }}</strong>
            }
            <strong>{{ shown.targets.join(', ') }}</strong>
            <button
              type="button"
              matButton="filled"
              appRunAction
              [appRunActionContext]="context"
              (click)="stop(shown)"
              [disabled]="!current()"
              data-testid="direct-stop-all"
              i18n
            >
              全停止
            </button>
          </div>
        }
        <div role="status">
          @if (runResult()) {
            <p><span i18n>Run</span> · {{ runResult() }}</p>
          }
          @if (directResult()) {
            <p><span i18n>直結</span> · {{ directResult() }}</p>
          }
        </div>
      </section>
    }
  `,
})
export class DirectPanel {
  private readonly api = inject(DirectDiagnostics);
  private readonly run = inject(RunSession);
  readonly open = signal(false);
  readonly rows = signal<Candidate[]>([]);
  readonly status = signal<DirectStatus | null>(null);
  readonly stale = signal(false);
  readonly prepared = signal<Preparation | null>(null);
  readonly preparing = signal(false);
  readonly starting = signal(false);
  readonly stopping = signal(false);
  readonly message = signal('');
  readonly runResult = signal('');
  readonly directResult = signal('');
  private readonly awaitingStatus = signal(true);
  private generation = 0;
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  protected readonly instance = signal('');
  readonly current = computed(
    () =>
      this.run.ready() &&
      !this.stale() &&
      !this.stopping() &&
      !this.awaitingStatus() &&
      !!this.instance() &&
      this.status()?.instance === this.instance() &&
      this.api.instance() === this.instance(),
  );
  readonly display = computed<Displayed[]>(() => {
    const status = this.status();
    const run = this.run.activeTarget();
    if (!status || (!run && !status.targets.length)) return [];
    const targets = status.targets.map((t) => t.target);
    const instance = status.instance;
    return [{ key: JSON.stringify([instance, run, targets]), instance, run, targets }];
  });
  readonly context = () => this.display()[0]?.key;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.open.set(false);
      clearTimeout(this.timer);
      this.sequence++;
      this.generation++;
    });
  }

  toggle() {
    this.open.update((value) => !value);
    if (this.open()) void this.load();
    else {
      this.cancel();
      clearTimeout(this.timer);
      this.sequence++;
    }
  }

  cancel() {
    this.generation++;
    this.preparing.set(false);
    this.prepared.set(null);
    this.message.set('');
  }

  async load() {
    this.cancel();
    const generation = this.generation;
    this.rows.set([]);
    this.instance.set('');
    this.awaitingStatus.set(true);
    void this.refresh();
    try {
      const result = await this.api.candidates();
      if (generation !== this.generation) return;
      this.instance.set(result.instance);
      this.rows.set(result.candidates);
      if (!result.candidates.length) this.message.set($localize`許可された候補がありません。`);
    } catch {
      if (generation === this.generation) this.message.set($localize`候補を取得できません。`);
    }
  }

  private async refresh() {
    clearTimeout(this.timer);
    if (!this.open()) return;
    const seq = ++this.sequence;
    try {
      const status = await this.api.status();
      if (seq !== this.sequence) return;
      this.status.set(status);
      this.stale.set(false);
      this.awaitingStatus.set(false);
    } catch {
      if (seq === this.sequence) this.stale.set(true);
    } finally {
      if (seq === this.sequence && this.open())
        this.timer = setTimeout(() => void this.refresh(), 1000);
    }
  }

  async prepare(row: Candidate) {
    if (this.starting() || !this.current()) return;
    this.cancel();
    const generation = this.generation;
    this.preparing.set(true);
    this.message.set($localize`準備中`);
    try {
      const choice = await this.api.prepare(this.instance(), row);
      if (generation !== this.generation) return;
      this.prepared.set(choice);
      this.message.set('');
    } catch (error) {
      if (generation === this.generation) this.message.set(failure(error));
    } finally {
      if (generation === this.generation) this.preparing.set(false);
    }
  }

  async start(choice: Preparation, id: string) {
    if (choice !== this.prepared() || !this.current() || this.starting()) return;
    this.cancel();
    this.starting.set(true);
    this.message.set($localize`起動中`);
    try {
      const accepted = await this.api.start(this.instance(), choice.version, id);
      this.message.set(accepted.target + ' · ' + $localize`起動を確認しました。`);
    } catch (error) {
      this.message.set(failure(error));
    } finally {
      this.awaitingStatus.set(true);
      await this.refresh();
      this.starting.set(false);
    }
  }

  async stop(shown: Displayed) {
    if (
      this.stopping() ||
      !this.current() ||
      shown.key !== this.context() ||
      shown.instance !== this.api.instance()
    )
      return;
    this.stopping.set(true);
    this.cancel();
    const waiting = $localize`停止中`;
    const run = shown.run;
    this.runResult.set(run ? waiting : $localize`対象なし`);
    this.directResult.set(waiting);
    const stopRun = run
      ? this.api.stopRun(run).then(
          () => this.runResult.set(run.run_id + ' · ' + $localize`停止要求を受理`),
          (error) => this.runResult.set(run.run_id + ' · ' + failure(error)),
        )
      : Promise.resolve();
    const stopDirect = this.api.stopDirect(shown.instance, shown.targets).then(
      (result) => this.directResult.set(result),
      (error) => this.directResult.set(shown.targets.join(', ') + ' · ' + failure(error)),
    );
    await Promise.all([stopRun, stopDirect]);
    this.awaitingStatus.set(true);
    await this.refresh();
    this.stopping.set(false);
  }
}
