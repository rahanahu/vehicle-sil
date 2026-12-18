import { Injectable, computed, inject, resource } from '@angular/core';
import type { ConfigList, DashboardResponse, Recording } from '@vehicle-sil/gui-client';
import type { AppInfo, ScenarioList } from '@vehicle-sil/gui-client/protocol';
import { GUI_CLIENT, readableSignal } from './gui-client';

/**
 * サーバーとランチャーの情報（GET api/app）と、1 回で終わる要求（構成ファイルの一覧、シナリオ、ダッシュボード）の、Angular の包み。
 * アプリ全体で 1 つ。画面のどの部品からも同じ signal で読む。中身はクライアントのライブラリ（`@vehicle-sil/gui-client`）。
 */
@Injectable({ providedIn: 'root' })
export class ServerInfo {
  private readonly client = inject(GUI_CLIENT);
  private readonly info = readableSignal(this.client.app);

  /** GET api/app。読めたら、ライブラリの app にも入る。 */
  readonly app = resource<AppInfo, true>({
    params: () => true,
    loader: () => this.client.loadApp(),
  });

  /**
   * いま実行を始めたら ECU の変数を読み書きできるか（`available`）と、できない理由（`reason`。英語）。
   * まだわからなければ null。
   */
  readonly variables = computed(() => this.info()?.variables ?? null);

  /** 起動のときに渡した構成ファイル（root からの相対。なければ null）。 */
  readonly initialFile = computed(() => this.info()?.initial_file ?? null);

  /** 速さの範囲とステップ送りの上限（サーバーが言う。ランチャーと同じ）。 */
  readonly limits = readableSignal(this.client.limits);

  /** GET api/app をもう一度（WebSocket の握手で断られた理由を確かめるとき）。失敗は HttpError。 */
  fetchApp(): Promise<AppInfo> {
    return this.client.loadApp();
  }

  /** GET api/configs: root の下の構成ファイル。 */
  configs(): Promise<ConfigList> {
    return this.client.configs();
  }

  /** GET api/dashboard: 構成ファイルの隣のダッシュボードのファイル（サーバーが確かめた形）。 */
  dashboard(file: string): Promise<DashboardResponse> {
    return this.client.dashboard(file);
  }

  /** GET api/scenarios: 構成ファイルの隣の scenarios のシナリオのファイル。 */
  scenarios(file: string): Promise<ScenarioList> {
    return this.client.scenarios(file);
  }

  /** GET api/recording: いまの（最後の）実行で反映された書き込みを、シナリオの YAML にしたもの。 */
  recording(): Promise<Recording | null> {
    return this.client.recording();
  }
}
