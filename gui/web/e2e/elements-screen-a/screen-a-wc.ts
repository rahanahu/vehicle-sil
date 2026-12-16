// ============================================================================
// 画面 A — ECU 操作パネル（① Web Components 版）
// ============================================================================
// 特徴:
//   - 必須ランタイムコードは `@vehicle-sil/gui-client/elements` の side-effect import 1 行のみ。
//   - 接続、構成選択・Run 切替、Start/Stop/ForceStop、Pause/Resume/Step、
//     スライダー連続合流書込み（`commit-on="input"`）、複数 ECU リアルタイム `<vsil-meter>` 表示、
//     6 区分書込み状態表示、ECU 切断・再接続表示、画面破棄時の接続解放をすべて要素契約内で完結。
// ============================================================================
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/elements.css';
import type { VsilSessionElement } from '@vehicle-sil/gui-client/elements';

const SCREEN_A_WC_MARKUP = `
  <main class="operator-panel">
    <header class="panel-header">
      <h1>Engine / Dashboard 操作パネル</h1>
      <vsil-status></vsil-status>
      <div class="toolbar">
        <label>構成ファイル <vsil-config-select></vsil-config-select></label>
        <vsil-run-controls start-paused record-can></vsil-run-controls>
        <vsil-time-controls speeds="0.5 1 5 max" step-ms="10"></vsil-time-controls>
      </div>
    </header>
    <section class="control-section">
      <label>
        Engine Throttle
        <vsil-slider variable="Engine.engine.throttle" min="0" max="100" step="5" commit-on="input"></vsil-slider>
      </label>
    </section>
    <section class="telemetry-section">
      <label>
        Engine Speed (10 ms)
        <vsil-meter variable="Engine.engine.speed" min="0" max="4000"></vsil-meter>
      </label>
      <label>
        Dashboard Speed (5 ms)
        <vsil-meter variable="Dashboard.dashboard.engine_speed" min="0" max="4000"></vsil-meter>
      </label>
    </section>
  </main>
`;

/**
 * 動的マウント/アンマウントが必要な SPA ルーター環境向けのヘルパー。
 * 静的 HTML（`screen-a-wc.html`）で使う場合は import 1 行のみでこの関数すら不要。
 */
export function mountScreenAWebComponents(
  container: HTMLElement,
  serverUrl?: string,
): () => void {
  const sessionEl: VsilSessionElement = document.createElement('vsil-session');
  if (serverUrl !== undefined) {
    sessionEl.url = serverUrl;
  }
  sessionEl.innerHTML = SCREEN_A_WC_MARKUP;
  container.replaceChildren(sessionEl);

  return () => {
    // DOM から除去すると `<vsil-session>` が所有する `Front` と全購読を自動クローズする
    sessionEl.remove();
  };
}
