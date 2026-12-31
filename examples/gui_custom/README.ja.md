# Web Components を使わない独自 HTML/CSS 画面（`gui_custom`）

[English](README.md)

`<vsil-*>` カスタム要素を使わず、`@vehicle-sil/gui-client` と `@vehicle-sil/gui-client/ui` の上に直接組んだ、ビルド不要で実行できる小さな独自 HTML/CSS 画面の作例です。標準の `<vsil-*>` Web Components で要件を満たせる場合は、先に [examples/gui_starter](../gui_starter/README.ja.md)（ビルド済みツールでは `tools/current/gui_starter/` に同梱）を使ってください。

| ファイル | 内容 |
|---|---|
| `index.html` | インラインスクリプトを持たない素の HTML マークアップ（`script-src 'self'` CSP 準拠）。 |
| `main.js` | ゼロビルド `--web` 配信向けに `/vsil/vehicle-sil-gui-client.mjs` と `/vsil/vehicle-sil-gui-ui.mjs`（npm / Vite バンドラーでは `@vehicle-sil/gui-client` と `@vehicle-sil/gui-client/ui`）を読み込み、`createFront()` で所有する `Front` を作って画面をマウントし、`pagehide` で後始末します。 |
| `screen.js` | 純粋な状態・波形ヘルパー（`deriveReadingState`、`deriveInputState`、`copyPublicCanFrame`、`buildWaveformSegments`）と `mountCustomScreen()`。 |
| `style.css` | 独自画面向けの最小限のライト／ダークスタイル。 |

## この作例で確認できること

| 観点 | `screen.js` での実装 |
|---|---|
| 通常入力 | 1 つの `front.createManualInputs()` を `front.variable(ref).bindRange(slider, { manual })`、`bindNumberInput(front, ref, { input, form, submit, manual, syncDisabled: false, ... })`（単一送信、`Esc` 取消、範囲検証、Pause/Run/ECU 交代時の無効化を公開関数に委譲）、`bindActionButton(..., { scope: 'point', peer })` で結んだプリセット、**Step**・**Resume** で共有します。Step 0 以降の通常 Pause 中の編集は送信 0 件で保留し、同じ管理の Step または Resume 時に 1 回だけ送ります。`draft-status` に `manual.pendingTarget(ref)` と `manual.discarded` を表示します。 |
| Run 対象ボタン | `@vehicle-sil/gui-client/ui` の公開 `bindActionButton` で **Stop**（`scope: 'same-run'`）、**Pause**（`scope: 'run'`）、**Step 10 ms** / **Step 100 ms** / **Resume**（`scope: 'point'`）、ECU 宛てボタン（`peer` で `{ incarnation, connection_id }` を固定）を結びます。**Start** / **Start paused** は対象 Run がまだ存在しないため適用外として最小限の処理で残します。 |
| 明示送信 | `bindActionButton(..., { scope: 'point', peer })` から `variable.enqueue(50, { target, targets })` を直接呼び、`ManualInputs` のローカル保留を通さずに ECU へ即時登録します。**受付**（`queued #seq`）、**適用**（`applied at <ms> ms`）、**待機中断**（`unknown`）を分けて表示し、`unknown` を成功と断定せず自動再送もしません。 |
| モーメンタリ | `createMomentary()` と `bindMomentary()`（押下中 `80 %`、離したとき・blur・非表示・ページ離脱で `20 %`）を使い、解除未確認時は `release_unconfirmed` を表示します。 |
| 実測値と非補間波形 | `view.current_value` を直接読み（`?? '—'`、`0` と `false` を有効値として保持。`view.value` は履歴用 `lastValue` に分離）、正常 `ended`・異常終了 `ended-error`・`disconnected`・`holding`・`paused`・`resuming`・`inactive` の状態文を区別します。`createWaveforms()` のリングバッファ履歴では上流の連続性区切りが点側に `HistoryPoint.gapBefore?: true`・`gapKind?: WaveformGapKind`（`'peer-change' | 'peer-disconnected' | 'resync' | 'unavailable'`）として付与され、`@vehicle-sil/gui-client/ui` の `toWaveformSegments()` が区間側に `WaveformSegment.gapBefore?: WaveformGapKind` を持つ連続区間へ分割します（Pause・Step・Resume は連続のまま、再起動後に同値へ戻っても 2 区間に分離し、複数点は折れ線・孤立点は点として描画。実行後の永続記録 `run.start({ record: [...] })` + `front.timeline()` とは別）。 |
| 実行中リロード復帰 | `front.run.start()` が返す一時的な `RunHandle` に依存せず、`front.controls`・`front.status`・`front.variable()`・`front.time`・`front.run.stop()`・`ManualInputs` で **Pause** / **Step** / **Resume** / **Stop** / **Throttle** 操作を駆動します。実行中にページを再読み込みしても `createFront()` / `takeToken(window)` がタブの `sessionStorage` トークンを引き継いで同期後に操作を回復し、再読み込み時に意図しない `start`・`write`・自動再試行を行わず、`pagehide` で購読と所有 `Front` を確実に閉じます。 |
| 未接続・Stop・後始末 | 未接続時は通常ボタンを無効化し、許可された **Stop** だけは `controls.stop.ok` かつ `status.target !== null` のときに `bindActionButton(..., { scope: 'same-run' })` で操作可能に保ちます。`view.problem` は `Reason` としてのみ扱い（結果区分は `view.write_phase`、`ActionError.outcome`、`manual.queuedFailure.timeOutcome`）、破棄時にすべての購読を解除し、`ownsFront: true` の所有者だけが `front.close()` を呼びます。 |

## 実行方法

`examples/gui_custom/` は `vehicle-sil` リポジトリ（チェックアウトまたは一致するリリースタグ、例: `v0.16.0`）に収録されており、ビルド済みツールアーカイブの `tools/current/` には**同梱されていません**（`tools/current/` に同梱されるのは `<vsil-*>` スターターの `tools/current/gui_starter/` です）。

リポジトリのルートで（`/vsil/` 用のライブラリを 1 回ビルドした後）:

```sh
(cd gui/web && npm ci && npm run build:client)
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  --web examples/gui_custom build/<preset>/examples/ecu_main/simulation.live.yaml
```

ビルド済みツール（`tools/current/bin` を `PATH` に追加済み）とテンプレートのプロジェクト（`simulation.yaml`）で試す場合は、一致するリリースタグから `examples/gui_custom/` を取得して `--web` に渡します:

```sh
vehicle-sil-gui --web <gui_custom へのパス> simulation.yaml
```

npm / Vite プロジェクトで使う場合は `@vehicle-sil/gui-client@<version>`（または `tools/current/client/vehicle-sil-gui-client-<version>.tgz`）をインストールし、`/vsil/vehicle-sil-gui-{client,ui}.mjs` を `@vehicle-sil/gui-client` と `@vehicle-sil/gui-client/ui` に置き換え、`@vehicle-sil/gui-client/vite` の `vehicleSilViteProxy()` で API/WS を転送してください。

API の詳細・レシピ・TypeScript の例は [gui/client/README.ja.md](../../gui/client/README.ja.md) を参照してください。
