# Web Components を使わない独自 HTML/CSS 画面（`gui_custom`）

[English](README.md)

`<vsil-*>` カスタム要素を使わず、`@vehicle-sil/gui-client` と `@vehicle-sil/gui-client/ui` の上に直接組んだ、ビルド不要で実行できる小さな独自 HTML/CSS 画面の作例です。標準の `<vsil-*>` Web Components で要件を満たせる場合は、先に [examples/gui_starter](../gui_starter/README.ja.md) を使ってください。

| ファイル | 内容 |
|---|---|
| `index.html` | インラインスクリプトを持たない素の HTML マークアップ（`script-src 'self'` CSP 準拠）。 |
| `main.js` | `/vsil/vehicle-sil-gui-client.mjs` と `/vsil/vehicle-sil-gui-ui.mjs` を読み込み、`createFront()` で所有する `Front` を作って画面をマウントし、`pagehide` で後始末します。 |
| `screen.js` | 純粋な状態派生関数（`deriveReadingState`、`deriveInputState`、`copyPublicCanFrame`）と `mountCustomScreen()`。 |
| `style.css` | 独自画面向けの最小限のライト／ダークスタイル。 |

## この作例で確認できること

| 観点 | `screen.js` での実装 |
|---|---|
| 通常入力 | `<input type="range">` は `front.variable(ref).bindRange(slider, { manual })` のみで結び（独自の `input`/`change` 書込みリスナーを重ねない）、数値入力フォームは `submit`（`preventDefault()`）だけで確定して Enter と `change` による二重送信を防ぎつつ同値の意図的な再操作を可能にします。プリセットと **Step**・**Resume** も同じ `front.createManualInputs()` に通し、Step 0 以降の通常 Pause 中の編集は送信 0 件で保留し、同じ管理の Step または Resume 時に 1 回だけ送ります。 |
| 明示送信 | `variable.enqueue(50, { target })` を直接呼び、`ManualInputs` のローカル保留を通さずに ECU へ即時登録します。**受付**（`queued #seq`）、**適用**（`applied at <ms> ms`）、**待機中断**（`unknown`）を分けて表示し、`unknown` を成功と断定せず自動再送もしません。 |
| モーメンタリ | `createMomentary()` と `bindMomentary()`（押下中 `80 %`、離したとき・blur・非表示・ページ離脱で `20 %`）を使い、解除未確認時は `release_unconfirmed` を表示します。 |
| 実測値と直近波形 | `display_value` ではなく `view.value` を読み、`0` と `false` を有効値として扱います。0 ms の初期保持（`holding`）と通常 Pause を区別し、`createWaveforms()` の点を仮想時刻（`sampleMs`）に対して補間なしで描きます（実行後の永続記録 `run.start({ record: [...] })` + `front.timeline()` とは別）。 |
| 未接続・Stop・後始末 | 未接続時は通常ボタンを無効化し、許可された **Stop** だけは `controls.stop.ok` かつ `status.target !== null` のときに `lifetime.isSameRun(pin)` で操作可能に保ちます。`view.problem` は `Reason` としてのみ扱い（結果区分は `view.write_phase` と `ActionError.outcome`）、破棄時にすべての購読を解除し、`ownsFront: true` の所有者だけが `front.close()` を呼びます。 |

## 実行方法

リポジトリのルートで（`/vsil/` 用のライブラリを 1 回ビルドした後）:

```sh
(cd gui/web && npm ci && npm run build:client)
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  --web examples/gui_custom build/<preset>/examples/ecu_main/simulation.live.yaml
```

ビルド済みのツールとテンプレートのプロジェクトでは:

```sh
vehicle-sil-gui --web <gui_custom へのパス> simulation.yaml
```

API の詳細・レシピ・TypeScript の例は [gui/client/README.ja.md](../../gui/client/README.ja.md) を参照してください。
