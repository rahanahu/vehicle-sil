import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import {
  CanCodecDecodeResponse,
  CanCodecDecodedSignal,
  CanFrame,
  CanJ1939ConstituentFrame,
  CanJ1939MessageDetailResponse,
  CanJ1939MessageItem,
  formatCanDataHex,
} from '@vehicle-sil/gui-client';
import {
  formatAsciiPreview,
  formatDeltaMs,
  formatIntervalMs,
  formatJ1939FullDataSpaced,
  formatJ1939LengthText,
  formatTimeMs,
  j1939AbortReasonText,
  j1939FrameRoleLabel,
  j1939StatusLabel,
  j1939StatusSeverity,
  j1939TransportLabel,
  splitSpacedBytes,
} from './can-format';
import { CanTraceMode } from './can-search';

/** ID 別最新値ビューから開いたインスペクターに付随する集計メタデータ。 */
export interface SelectedLatestMeta {
  key: string;
  prevDataSpaced: string | null;
  changedBytes: readonly boolean[];
  changedByteCount: number;
  lengthChanged: boolean;
  count: number;
  lastIntervalMs: number | null;
}

/**
 * `/can` のフレーム／最新値／再構成済み J1939 メッセージ詳細インスペクター。
 * 構成フレームクリック時は `jumpToRawFrame` 経由で親の Raw CAN ジャンプへ委譲する。
 */
@Component({
  selector: 'app-can-inspector',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatCardModule, NgTemplateOutlet],
  template: `
    @if (frame(); as frame) {
      <mat-card
        appearance="outlined"
        class="min0 can-inspector"
        data-testid="can-inspector"
        aria-label="フレーム詳細"
        i18n-aria-label
      >
        <mat-card-header class="row between insp-header">
          <mat-card-title>
            <h2 i18n>フレーム詳細 #{{ frame.seq }}</h2>
          </mat-card-title>
          <button
            matButton
            type="button"
            data-testid="inspector-close"
            (click)="closeInspector.emit()"
            i18n
          >
            閉じる
          </button>
        </mat-card-header>
        @if (frame.atMs !== null && timelineUrl()) {
          <div class="row insp-actions" data-testid="inspector-timeline-actions">
            @if (canOpenInRunTimeline()) {
              <button
                type="button"
                class="tool-btn"
                data-testid="can-open-timeline-at"
                (click)="openTimelineAt.emit(frame.atMs)"
                i18n
              >
                この時刻の Timeline を開く
              </button>
            }
            @if (standaloneTimelineHref(); as href) {
              <a
                class="tool-btn"
                [href]="href"
                target="_blank"
                rel="opener"
                data-testid="can-open-timeline-tab"
              >
                @if (canOpenInRunTimeline()) {
                  <ng-container i18n>別タブで Timeline を開く</ng-container>
                } @else {
                  <ng-container i18n>この時刻の Timeline を開く</ng-container>
                }
              </a>
            }
          </div>
        }
        <mat-card-content class="insp-body">
          <dl class="m0 dl">
            <div>
              <dt i18n>時刻 (ms)</dt>
              <dd class="pw-mono" data-testid="inspector-time">{{ formatTime(frame.atMs) }}</dd>
            </div>
            <div>
              <dt i18n>Δt (ms)</dt>
              <dd class="pw-mono">{{ formatDelta(frame.deltaMs) }}</dd>
            </div>
            <div>
              <dt i18n>バス</dt>
              <dd lang="en" data-testid="inspector-bus">{{ frame.network }}</dd>
            </div>
            <div>
              <dt i18n>Raw CAN ID</dt>
              <dd class="pw-mono" lang="en" data-testid="inspector-raw-id">
                {{ frame.idHex }} ({{ frame.id }})
              </dd>
            </div>
            <div>
              <dt i18n>形式</dt>
              <dd data-testid="inspector-format">
                @if (frame.extended) {
                  <ng-container i18n>EXT (29-bit)</ng-container>
                } @else {
                  <ng-container i18n>STD (11-bit)</ng-container>
                }
                @if (frame.fd) {
                  <span class="pill" [attr.data-kind]="'fd'">{{ 'FD' }}</span>
                }
                @if (frame.rtr) {
                  <span class="pill" [attr.data-kind]="'rtr'">{{ 'RTR' }}</span>
                }
              </dd>
            </div>
            <div>
              <dt i18n>DLC</dt>
              <dd class="pw-mono">{{ frame.dlc }}</dd>
            </div>
            <div class="full">
              <dt i18n>データ (Hex)</dt>
              <dd class="pw-mono payload-box" lang="en" data-testid="inspector-data">
                @if (latestMeta(); as meta) {
                  @if (selectedPayloadBytes().length > 0) {
                    <span class="byte-list">
                      @for (byte of selectedPayloadBytes(); track $index) {
                        <span class="byte" [class.byte-changed]="meta.changedBytes[$index]">{{
                          byte
                        }}</span>
                      }
                    </span>
                  } @else {
                    —
                  }
                } @else {
                  {{ frame.dataSpaced || '—' }}
                }
              </dd>
            </div>
            @if (selectedAscii()) {
              <div class="full">
                <dt i18n>データ (ASCII)</dt>
                <dd class="pw-mono payload-box" lang="en">{{ selectedAscii() }}</dd>
              </div>
            }
          </dl>

          @if (latestMeta(); as meta) {
            <div class="insp-sec" data-testid="inspector-latest-meta">
              <h3 i18n>最新値サマリー</h3>
              <dl class="m0 dl">
                <div class="full">
                  <dt i18n>前回データ (Hex)</dt>
                  <dd class="pw-mono payload-box" lang="en" data-testid="inspector-prev-data">
                    {{ meta.prevDataSpaced || '—' }}
                  </dd>
                </div>
                <div>
                  <dt i18n>変化バイト数</dt>
                  <dd class="pw-mono" data-testid="inspector-changed-bytes">
                    {{ meta.changedByteCount }}
                    @if (meta.lengthChanged) {
                      <span class="pill status-pill" [attr.data-status]="'changed'" i18n
                        >DLC 変化</span
                      >
                    }
                  </dd>
                </div>
                <div>
                  <dt i18n>受信回数</dt>
                  <dd class="pw-mono" data-testid="inspector-count">{{ meta.count }}</dd>
                </div>
                <div>
                  <dt i18n>直近間隔 (ms)</dt>
                  <dd class="pw-mono" data-testid="inspector-interval">
                    {{ formatInterval(meta.lastIntervalMs) }}
                  </dd>
                </div>
              </dl>
            </div>
          }

          @if (frame.j1939; as j) {
            <div class="insp-sec" data-testid="inspector-j1939">
              <h3 i18n>SAE J1939 解釈（29-bit ID）</h3>
              @if (mode() === 'raw') {
                <p class="sub mb2" i18n>
                  Raw CAN モードでは 29-bit 拡張 ID を参考値として表示しています。
                </p>
              }
              <dl class="m0 dl">
                <div>
                  <dt i18n>PGN</dt>
                  <dd class="pw-mono" lang="en" data-testid="inspector-pgn">
                    {{ j.pgnHex }} ({{ j.pgn }})
                  </dd>
                </div>
                <div>
                  <dt i18n>PDU</dt>
                  <dd class="pw-mono" lang="en">{{ j.pdu1 ? 'PDU1' : 'PDU2' }}</dd>
                </div>
                <div>
                  <dt i18n>優先度 (Pri)</dt>
                  <dd class="pw-mono">{{ j.priority }}</dd>
                </div>
                <div>
                  <dt i18n>送信元 (Src)</dt>
                  <dd class="pw-mono" lang="en" data-testid="inspector-sa">{{ j.saHex }}</dd>
                </div>
                <div class="full">
                  <dt i18n>宛先 (Dest)</dt>
                  <dd class="pw-mono" data-testid="inspector-da">
                    @switch (j.daKind) {
                      @case ('specific') {
                        <span lang="en">{{ j.daHex }}</span>
                        <ng-container i18n>（個別 / PDU1）</ng-container>
                      }
                      @case ('global') {
                        <ng-container i18n>0xFF（PDU1）</ng-container>
                      }
                      @case ('none') {
                        <ng-container i18n>—（PDU2 グループ拡張）</ng-container>
                      }
                    }
                  </dd>
                </div>
              </dl>
            </div>
          }

          <ng-container [ngTemplateOutlet]="signalsSection" />
        </mat-card-content>
      </mat-card>
    } @else if (j1939Message(); as msg) {
      <mat-card
        appearance="outlined"
        class="min0 can-inspector"
        data-testid="can-inspector"
        [attr.data-inspector-kind]="'j1939-message'"
        aria-label="J1939 メッセージ詳細"
        i18n-aria-label="@@canJ1939InspectorAria"
      >
        <mat-card-header class="row between insp-header">
          <mat-card-title>
            <h2 i18n="@@canJ1939InspectorTitle">J1939 メッセージ詳細 #{{ msg.seq }}</h2>
          </mat-card-title>
          <button
            matButton
            type="button"
            data-testid="inspector-close"
            (click)="closeInspector.emit()"
            i18n
          >
            閉じる
          </button>
        </mat-card-header>
        @if (timelineUrl()) {
          <div class="row insp-actions" data-testid="inspector-timeline-actions">
            @if (canOpenInRunTimeline()) {
              <button
                type="button"
                class="tool-btn"
                data-testid="can-open-timeline-at"
                (click)="openTimelineAt.emit(msg.at_ms)"
                i18n
              >
                この時刻の Timeline を開く
              </button>
            }
            @if (standaloneTimelineHref(); as href) {
              <a
                class="tool-btn"
                [href]="href"
                target="_blank"
                rel="opener"
                data-testid="can-open-timeline-tab"
              >
                @if (canOpenInRunTimeline()) {
                  <ng-container i18n>別タブで Timeline を開く</ng-container>
                } @else {
                  <ng-container i18n>この時刻の Timeline を開く</ng-container>
                }
              </a>
            }
          </div>
        }
        <mat-card-content class="insp-body">
          <dl class="m0 dl">
            <div>
              <dt i18n="@@canJ1939MsgTimeLabel">メッセージ時刻 (ms)</dt>
              <dd class="pw-mono" data-testid="inspector-j1939-time">
                {{ formatTime(msg.at_ms) }}
              </dd>
            </div>
            @if (msg.transport !== 'single') {
              <div>
                <dt i18n="@@canJ1939StartedTimeLabel">開始時刻 (ms)</dt>
                <dd class="pw-mono" data-testid="inspector-j1939-started-time">
                  {{ formatTime(msg.started_at_ms) }}
                </dd>
              </div>
            }
            @if (msg.ack_at_ms !== null) {
              <div>
                <dt i18n="@@canJ1939AckTimeLabel">ACK 確認時刻 (ms)</dt>
                <dd class="pw-mono" data-testid="inspector-j1939-ack-time">
                  {{ formatTime(msg.ack_at_ms) }}
                </dd>
              </div>
            }
            <div>
              <dt i18n>バス</dt>
              <dd lang="en" data-testid="inspector-bus">{{ msg.network }}</dd>
            </div>
            <div>
              <dt i18n="@@canJ1939TransportLabel">転送方式</dt>
              <dd data-testid="inspector-j1939-transport">
                <span
                  class="pill"
                  [class.t-pri]="msg.transport === 'bam'"
                  [class.t-ter]="msg.transport === 'rts_cts'"
                  [attr.data-transport]="msg.transport"
                  >{{ j1939TransportLabel(msg.transport) }}</span
                >
              </dd>
            </div>
            <div>
              <dt i18n>状態</dt>
              <dd data-testid="inspector-j1939-status">
                <span
                  class="pill"
                  [class.t-pri]="j1939StatusSeverity(msg.status) === 'ok'"
                  [class.t-ter]="j1939StatusSeverity(msg.status) === 'warn'"
                  [class.t-err]="j1939StatusSeverity(msg.status) === 'err'"
                  [attr.data-status]="msg.status"
                  [attr.data-severity]="j1939StatusSeverity(msg.status)"
                  >{{ j1939StatusLabel(msg.status) }}</span
                >
              </dd>
            </div>
            @if (msg.abort_reason > 0) {
              <div class="full">
                <dt i18n="@@canJ1939AbortReasonLabel">中断理由 (Abort)</dt>
                <dd class="pw-mono" data-testid="inspector-j1939-abort-reason">
                  {{ j1939AbortReasonText(msg.abort_reason) }}
                </dd>
              </div>
            }
            <div>
              <dt i18n>PGN</dt>
              <dd class="pw-mono" lang="en" data-testid="inspector-pgn">
                @if (msg.pgn !== null && msg.pgn_hex !== null) {
                  {{ msg.pgn_hex }} ({{ msg.pgn }})
                } @else {
                  —
                }
              </dd>
            </div>
            <div>
              <dt i18n>PDU</dt>
              <dd class="pw-mono" lang="en">{{ msg.pdu1 ? 'PDU1' : 'PDU2' }}</dd>
            </div>
            <div>
              <dt i18n>優先度 (Pri)</dt>
              <dd class="pw-mono">{{ msg.priority }}</dd>
            </div>
            <div>
              <dt i18n>送信元 (Src)</dt>
              <dd class="pw-mono" lang="en" data-testid="inspector-sa">{{ msg.sa_hex }}</dd>
            </div>
            <div class="full">
              <dt i18n>宛先 (Dest)</dt>
              <dd class="pw-mono" data-testid="inspector-da">
                @switch (msg.da_kind) {
                  @case ('specific') {
                    <span lang="en">{{ msg.da_hex }}</span>
                    @if (msg.transport === 'rts_cts') {
                      <ng-container i18n="@@canJ1939DaSpecificRtsCts"
                        >（個別 / RTS/CTS）</ng-container
                      >
                    } @else {
                      <ng-container i18n>（個別 / PDU1）</ng-container>
                    }
                  }
                  @case ('global') {
                    @if (msg.transport === 'bam') {
                      <ng-container i18n="@@canJ1939DaGlobalBam"
                        >0xFF（BAM ブロードキャスト）</ng-container
                      >
                    } @else {
                      <ng-container i18n>0xFF（PDU1）</ng-container>
                    }
                  }
                  @case ('none') {
                    <ng-container i18n="@@canJ1939DaNonePdu2"
                      >—（PDU2 宛先フィールドなし）</ng-container
                    >
                  }
                }
              </dd>
            </div>
            <div>
              <dt i18n="@@canJ1939LengthLabel">バイト長</dt>
              <dd class="pw-mono" data-testid="inspector-j1939-length">
                {{ j1939LengthText(msg) }}
              </dd>
            </div>
            <div>
              <dt i18n="@@canJ1939FramesCountLabel">構成フレーム</dt>
              <dd class="pw-mono" data-testid="inspector-j1939-frame-count">
                {{ msg.frame_count }}
                @if (msg.packets_expected > 0) {
                  <span class="muted" lang="en">{{
                    '(' + msg.packets_received + '/' + msg.packets_expected + ' pkt)'
                  }}</span>
                }
              </dd>
            </div>
            @if (msg.retransmit_count > 0 || msg.conflicting_packets > 0) {
              <div class="full">
                <dt i18n="@@canJ1939AnomalyLabel">再送 / 競合パケット</dt>
                <dd
                  class="pw-mono"
                  data-testid="inspector-j1939-anomalies"
                  i18n="@@canJ1939AnomalyValues"
                >
                  再送: {{ msg.retransmit_count }} / 競合: {{ msg.conflicting_packets }}
                </dd>
              </div>
            }

            <div class="full">
              <dt i18n="@@canJ1939PayloadLabel">再構成ペイロード (Hex)</dt>
              @if (msg.status === 'complete') {
                <dd class="pw-mono payload-box" lang="en" data-testid="inspector-j1939-payload">
                  {{ j1939PayloadSpaced() || '—' }}
                </dd>
              } @else {
                <dd
                  class="banner pad t-err j1939-incomplete-box"
                  data-testid="inspector-j1939-incomplete-note"
                  i18n="@@canJ1939IncompletePayloadNote"
                >
                  この転送は完了していません（{{
                    j1939StatusLabel(msg.status)
                  }}）。部分ペイロードは完了データとして表示せず、下の構成フレームから生データを確認できます。
                </dd>
              }
            </div>
            @if (j1939Ascii()) {
              <div class="full">
                <dt i18n>データ (ASCII)</dt>
                <dd class="pw-mono payload-box" lang="en">
                  {{ j1939Ascii() }}
                </dd>
              </div>
            }
          </dl>

          <ng-container [ngTemplateOutlet]="signalsSection" />

          <div class="insp-sec" data-testid="inspector-j1939-frames">
            <h3 i18n="@@canJ1939ConstituentFramesTitle">
              構成フレーム（時系列・クリックで Raw CAN へ移動）
            </h3>
            @if (j1939DetailLoading()) {
              <p
                class="sub"
                data-testid="inspector-j1939-frames-loading"
                i18n="@@canJ1939FramesLoading"
              >
                構成フレームを読み込んでいます…
              </p>
            } @else if (j1939DetailError(); as dErr) {
              <p class="pad banner t-err" data-testid="inspector-j1939-frames-error">
                {{ dErr }}
              </p>
            } @else if (j1939Detail(); as detail) {
              @if (detail.evicted || detail.partial_frames_evicted) {
                <p class="pad mb2 banner t-ter" data-testid="inspector-j1939-evicted">
                  @if (detail.evicted) {
                    <ng-container i18n="@@canJ1939DetailEvicted"
                      >このメッセージの構成フレームはリングバッファから押し出されました。</ng-container
                    >
                  } @else {
                    <ng-container i18n="@@canJ1939DetailPartialEvicted"
                      >一部の構成フレームはリングバッファから押し出されており、保持分のみ表示しています。</ng-container
                    >
                  }
                </p>
              }
              @if (detail.frames.length > 0) {
                <ul class="m0 drop-list">
                  @for (cf of detail.frames; track cf.frame.seq) {
                    <li>
                      <button
                        type="button"
                        class="box pad j-btn"
                        data-testid="inspector-j1939-frame-row"
                        [attr.data-seq]="cf.frame.seq"
                        [attr.data-role]="cf.role"
                        [attr.data-direction]="cf.direction"
                        [attr.data-retransmit]="cf.retransmit ? 'true' : null"
                        [attr.data-conflicting]="cf.conflicting ? 'true' : null"
                        (click)="jumpToRawFrame.emit(cf)"
                      >
                        <span class="row">
                          <span class="pw-mono muted">#{{ cf.frame.seq }}</span>
                          <span class="pw-mono">{{ formatTime(cf.frame.at_ms) + ' ms' }}</span>
                          <span
                            class="pill"
                            [class.t-pri]="
                              cf.role === 'bam' || cf.role === 'rts' || cf.role === 'eom_ack'
                            "
                            [class.t-ter]="cf.role === 'cts'"
                            [class.t-err]="
                              cf.role === 'abort' ||
                              cf.role === 'orphan_data' ||
                              cf.role === 'orphan_control' ||
                              cf.role === 'malformed_announcement'
                            "
                            [attr.data-role]="cf.role"
                            [attr.data-direction]="cf.direction"
                            >{{ j1939FrameRoleLabel(cf) }}</span
                          >
                          @if (cf.direction === 'responder') {
                            <span
                              class="pill t-ter"
                              [attr.data-direction]="'responder'"
                              i18n="@@canJ1939DirResponder"
                              >応答側</span
                            >
                          }
                          @if (cf.retransmit) {
                            <span class="pill flag-pill t-ter" i18n="@@canJ1939FlagRetransmit"
                              >再送</span
                            >
                          }
                          @if (cf.conflicting) {
                            <span class="pill flag-pill t-err" i18n="@@canJ1939FlagConflicting"
                              >競合</span
                            >
                          }
                          @if (cf.bad_packet) {
                            <span class="pill flag-pill t-err" i18n="@@canJ1939FlagBadPacket"
                              >不正</span
                            >
                          }
                        </span>
                        <span class="sub pw-mono" lang="en">
                          {{ cf.frame.id_hex }} [{{ cf.frame.dlc }}]
                          {{ j1939FullDataSpaced(cf.frame.data) }}
                        </span>
                      </button>
                    </li>
                  }
                </ul>
              } @else if (!detail.evicted) {
                <p class="sub" i18n="@@canJ1939NoConstituentFrames">構成フレームがありません。</p>
              }
            }
          </div>
        </mat-card-content>
      </mat-card>
    }

    <ng-template #signalsSection>
      <div class="insp-sec" data-testid="inspector-signals">
        <h3 i18n="@@canInspectorSignalsTitle">デコード済みシグナル</h3>
        @if (isTransferIncomplete()) {
          <p
            class="pad banner t-err"
            data-testid="inspector-signals-transfer-incomplete"
            i18n="@@canInspectorSignalsTransferIncomplete"
          >
            J1939 転送が未完了（{{
              incompleteTransferStatusLabel()
            }}）のため、物理値シグナルはデコード・表示しません。
          </p>
        } @else if (decodeLoading()) {
          <p
            class="sub"
            data-testid="inspector-signals-loading"
            i18n="@@canInspectorSignalsLoading"
          >
            シグナルをデコードしています…
          </p>
        } @else if (decodeError(); as dErr) {
          <p class="pad banner t-err" role="alert" data-testid="inspector-signals-error">
            {{ dErr }}
          </p>
        } @else if (decodedResult(); as res) {
          @if (res.definition; as def) {
            <p class="sub sig-def" data-testid="inspector-signals-definition">
              <strong lang="en">{{ def.name }}</strong>
              @if (res.filename) {
                <span class="muted" lang="en"> ({{ res.filename }})</span>
              }
            </p>
          } @else if (res.filename) {
            <p class="sub sig-def" data-testid="inspector-signals-definition">
              <span lang="en">{{ res.filename }}</span>
            </p>
          }
          @if (res.signals.length > 0) {
            <div class="sig-table-wrap">
              <table class="sig-table" data-testid="inspector-signals-table">
                <thead>
                  <tr>
                    <th scope="col" i18n="@@canInspectorSignalColName">シグナル</th>
                    <th scope="col" i18n="@@canInspectorSignalColValue">値</th>
                    <th scope="col" i18n="@@canInspectorSignalColRaw">生値</th>
                  </tr>
                </thead>
                <tbody>
                  @for (sig of res.signals; track sig.name + ':' + sig.start_bit) {
                    <tr
                      data-testid="inspector-signal-row"
                      [attr.data-signal-name]="sig.name"
                      [attr.data-signal-state]="sig.state"
                    >
                      <td class="sig-name-cell">
                        <span class="sig-name" lang="en">{{ sig.name }}</span>
                        @if (sig.spn !== null) {
                          <span class="muted pw-mono sig-spn" lang="en">{{
                            'SPN ' + sig.spn
                          }}</span>
                        }
                      </td>
                      <td class="sig-val-cell" data-testid="inspector-signal-physical">
                        <span class="sig-val-wrap">
                          @if (sig.enum_name !== null && sig.enum_name.length > 0) {
                            <span class="sig-enum" lang="en">{{ sig.enum_name }}</span>
                          }
                          @if (sig.physical !== null) {
                            <span class="pw-mono sig-phys" lang="en">{{
                              sig.unit ? sig.physical + ' ' + sig.unit : sig.physical
                            }}</span>
                          }
                          @if (sig.state !== 'valid') {
                            <span
                              class="pill sig-state"
                              [class.t-err]="sig.state === 'error' || sig.state === 'out_of_range'"
                              [class.t-ter]="
                                sig.state === 'not_available' ||
                                sig.state === 'special' ||
                                sig.state === 'undefined'
                              "
                              data-testid="inspector-signal-state"
                              [attr.data-state]="sig.state"
                              >{{ signalStateLabel(sig) }}</span
                            >
                          }
                          @if (
                            (sig.enum_name === null || sig.enum_name.length === 0) &&
                            sig.physical === null &&
                            sig.state === 'valid'
                          ) {
                            <span class="muted">—</span>
                          }
                        </span>
                      </td>
                      <td class="pw-mono sig-raw-cell" lang="en" data-testid="inspector-signal-raw">
                        <span>{{ sig.raw }}</span>
                        <span class="muted sig-raw-hex">({{ sig.raw_hex }})</span>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          } @else {
            <p
              class="sub"
              data-testid="inspector-signals-empty"
              i18n="@@canInspectorSignalsNoFields"
            >
              一致した定義にシグナル項目がありません。
            </p>
          }
        } @else {
          <p class="sub" data-testid="inspector-signals-empty">
            @switch (decodeResult()?.status) {
              @case ('rtr_frame') {
                <ng-container i18n="@@canInspectorSignalsRtr"
                  >RTR フレームのためペイロードがなく、デコード対象外です。</ng-container
                >
              }
              @case ('payload_too_short') {
                @if (
                  decodeResult()?.expected_length !== null &&
                  decodeResult()?.expected_length !== undefined
                ) {
                  <ng-container i18n="@@canInspectorSignalsPayloadTooShortExpected"
                    >ペイロード長が不足しています（受信 {{ decodeResult()!.payload_length }} B /
                    必要 {{ decodeResult()!.expected_length }} B）。</ng-container
                  >
                } @else {
                  <ng-container i18n="@@canInspectorSignalsPayloadTooShort"
                    >ペイロード長が不足しているためデコードできませんでした（受信
                    {{ decodeResult()!.payload_length }} B）。</ng-container
                  >
                }
              }
              @case ('unmatched') {
                <ng-container i18n="@@canInspectorSignalsUnmatched"
                  >登録済み定義に一致するメッセージがありません。</ng-container
                >
              }
              @default {
                @if (codecCountForBus() === 0) {
                  <ng-container i18n="@@canInspectorSignalsNoCodecForBus"
                    >このバス（{{
                      selectedBusName()
                    }}）にはシグナル定義が登録されていません。</ng-container
                  >
                } @else {
                  <ng-container i18n="@@canInspectorSignalsUnavailable"
                    >シグナルのデコード結果がありません。</ng-container
                  >
                }
              }
            }
          </p>
        }
      </div>
    </ng-template>
  `,
  styles: `
    :host,
    .min0 {
      min-inline-size: 0;
    }

    :host {
      display: block;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --r: var(--mat-sys-corner-small);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }

    h2,
    ul,
    dl {
      margin: 0;
    }

    h2 {
      font: var(--mat-sys-title-medium);
      font-size: 0.8125rem;
      font-weight: 700;
    }

    p,
    .banner {
      margin: 0 0 var(--s);
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s);
    }

    .between {
      justify-content: space-between;
    }

    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }

    .pad {
      padding: var(--s) var(--app-space-3);
    }

    .payload-box,
    .insp-actions {
      background: var(--mat-sys-surface-container-low);
    }

    .t-pri,
    [data-kind='ext'] {
      background: var(--mat-sys-primary-container);
      color: var(--mat-sys-on-primary-container);
    }

    .t-err,
    [data-kind='rtr'] {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }

    .t-ter,
    [data-kind='fd'] {
      background: var(--mat-sys-tertiary-container);
      color: var(--mat-sys-on-tertiary-container);
    }

    .byte-changed,
    .pill[data-status='changed'] {
      background: var(--pw-warn-soft, var(--mat-sys-primary-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-primary-container));
      font-weight: 700;
    }

    .sub,
    .banner {
      overflow-wrap: anywhere;
      font-variant-numeric: tabular-nums;
    }

    .sub {
      font: var(--mat-sys-body-small);
      color: var(--m);
    }

    .banner {
      border-radius: var(--r);
    }

    .drop-list {
      padding: 0;
      list-style: none;
    }

    .tool-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      block-size: 30px;
      padding: 3px 10px;
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--mat-sys-on-surface);
      font: inherit;
      font-size: 0.8125rem;
      font-weight: 500;
      line-height: 1.25;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
    }

    .tool-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
      color: var(--mat-sys-on-surface);
    }

    .tool-btn:focus-visible {
      outline: 2px solid var(--p);
      outline-offset: -2px;
    }

    @container (inline-size >= 960px) {
      .can-inspector {
        max-block-size: min(62dvh, 640px);
      }
    }

    .insp-header,
    .insp-actions {
      flex: none;
    }

    .insp-actions {
      padding: var(--s) var(--app-space-3);
      border-block: 1px solid var(--b);
    }

    .insp-body {
      flex: 1 1 auto;
      min-block-size: 0;
      overflow-y: auto;
      padding-block-start: var(--s);
    }

    .muted {
      color: var(--m);
    }

    .byte-list {
      display: inline-flex;
      align-items: center;
      gap: 2px;
    }

    .byte,
    .pill,
    .payload-box {
      border-radius: var(--mat-sys-corner-extra-small);
    }

    .byte {
      padding: 0 2px;
    }

    .pill {
      font-family: var(--app-font-mono);
      padding: 1px 6px;
      font-size: 11px;
      font-weight: 600;
      background: var(--mat-sys-surface-container-high);
    }

    .dl {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
      gap: 6px var(--s);
    }

    .full {
      grid-column: 1 / -1;
    }

    dt {
      font: var(--mat-sys-label-small);
      color: var(--m);
    }

    dd {
      margin: 1px 0 0;
      font: var(--mat-sys-body-small);
      overflow-wrap: anywhere;
    }

    .payload-box {
      padding: 4px var(--s);
      font-size: 12px;
    }

    .insp-sec {
      margin-block-start: var(--s);
      padding-block-start: var(--s);
      border-block-start: 1px solid var(--b);
    }

    .insp-sec h3 {
      font: var(--mat-sys-title-small);
      margin: 0 0 var(--app-space-1);
    }

    .j-btn {
      display: grid;
      gap: 2px;
      width: 100%;
      margin-top: 4px;
      color: inherit;
      font: inherit;
      text-align: start;
      cursor: pointer;
    }

    .sig-def {
      margin-block-end: var(--app-space-1);
    }

    .sig-table-wrap {
      overflow-x: auto;
    }

    .sig-table {
      width: 100%;
      border-collapse: collapse;
      font: var(--mat-sys-body-small);
      font-variant-numeric: tabular-nums;
    }

    .sig-table th,
    .sig-table td {
      padding: 4px 6px;
      border-block-end: 1px solid var(--b);
      text-align: start;
      vertical-align: top;
    }

    .sig-table th {
      font: var(--mat-sys-label-small);
      color: var(--m);
      font-weight: 600;
      white-space: nowrap;
    }

    .sig-name-cell {
      overflow-wrap: anywhere;
    }

    .sig-name {
      display: block;
      font-weight: 600;
    }

    .sig-spn {
      display: block;
      font-size: 11px;
    }

    .sig-val-wrap {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }

    .sig-enum {
      font-weight: 600;
    }

    .sig-raw-cell {
      font-size: 11px;
      overflow-wrap: anywhere;
    }

    .sig-raw-hex {
      display: block;
    }
  `,
})
export class CanInspector {
  readonly frame = input<CanFrame | null>(null);
  readonly latestMeta = input<SelectedLatestMeta | null>(null);
  readonly mode = input<CanTraceMode>('raw');
  readonly j1939Message = input<CanJ1939MessageItem | null>(null);
  readonly j1939Detail = input<CanJ1939MessageDetailResponse | null>(null);
  readonly j1939DetailLoading = input(false);
  readonly j1939DetailError = input<string | null>(null);
  readonly decodeResult = input<CanCodecDecodeResponse | null>(null);
  readonly decodeLoading = input(false);
  readonly decodeError = input<string | null>(null);
  readonly codecCountForBus = input(0);
  readonly timelineUrl = input<string | null>(null);
  readonly canOpenInRunTimeline = input(false);
  readonly standaloneTimelineHref = input<string | null>(null);

  readonly closeInspector = output<void>();
  readonly openTimelineAt = output<number | null>();
  readonly jumpToRawFrame = output<CanJ1939ConstituentFrame>();

  protected readonly formatTime = formatTimeMs;
  protected readonly formatDelta = formatDeltaMs;
  protected readonly formatInterval = formatIntervalMs;
  protected readonly j1939LengthText = formatJ1939LengthText;
  protected readonly j1939FullDataSpaced = formatJ1939FullDataSpaced;
  protected readonly j1939TransportLabel = j1939TransportLabel;
  protected readonly j1939StatusLabel = j1939StatusLabel;
  protected readonly j1939StatusSeverity = j1939StatusSeverity;
  protected readonly j1939FrameRoleLabel = j1939FrameRoleLabel;
  protected readonly j1939AbortReasonText = j1939AbortReasonText;

  /** 選択中フレームの ASCII プレビュー。 */
  protected readonly selectedAscii = computed(() => {
    const f = this.frame();
    return f ? formatAsciiPreview(f.dataHex) : '';
  });

  /** 選択中フレームのバイト配列（最新値ビュー経由の差分強調に使用）。 */
  protected readonly selectedPayloadBytes = computed<readonly string[]>(() => {
    const f = this.frame();
    return f ? splitSpacedBytes(f.dataSpaced) : [];
  });

  protected readonly j1939PayloadSpaced = computed(() => {
    const msg = this.j1939Message();
    if (!msg || msg.status !== 'complete' || !msg.data) return '';
    return formatCanDataHex(msg.data);
  });

  protected readonly j1939Ascii = computed(() => {
    const msg = this.j1939Message();
    if (!msg || msg.status !== 'complete' || !msg.data) return '';
    return formatAsciiPreview(msg.data);
  });

  protected readonly selectedBusName = computed(
    () => this.frame()?.network ?? this.j1939Message()?.network ?? '',
  );

  /**
   * Q3 ガード: J1939 TP 転送が完了（`complete`）していない場合は、物理値シグナル表を一切表示せず
   * 転送未完了ステータスのみを表示する。
   */
  protected readonly isTransferIncomplete = computed(() => {
    const msg = this.j1939Message();
    if (msg !== null && msg.status !== 'complete') return true;
    return this.decodeResult()?.status === 'transfer_incomplete';
  });

  protected readonly incompleteTransferStatusLabel = computed(() => {
    const status =
      this.j1939Message()?.status ?? this.decodeResult()?.transfer_status ?? 'incomplete';
    return j1939StatusLabel(status);
  });

  protected readonly decodedResult = computed<CanCodecDecodeResponse | null>(() => {
    if (this.isTransferIncomplete()) return null;
    const res = this.decodeResult();
    return res && res.status === 'decoded' ? res : null;
  });

  protected signalStateLabel(sig: CanCodecDecodedSignal): string {
    switch (sig.state) {
      case 'not_available':
        return 'NotAvailable';
      case 'error':
        return 'Error';
      case 'out_of_range':
        return $localize`:@@canCodecSignalStateOutOfRange:範囲外`;
      case 'special':
        return sig.special_name || $localize`:@@canCodecSignalStateSpecial:特殊値`;
      case 'undefined':
        return $localize`:@@canCodecSignalStateUndefined:未定義`;
      case 'valid':
        return '';
    }
  }
}
