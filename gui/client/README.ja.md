# gui/client（`@vehicle-sil/gui-client`）

[English](README.md)

`vehicle-sil-gui` サーバー向けの依存ゼロ TypeScript クライアントライブラリおよびカスタム要素集です。ブラウザと Node.js 22 以上で動作します。

このページでは、導入手順、`connect()` と `createFront()` の使い分け、高水準レシピ、および各フレームワーク（Vanilla JS/TS・Angular・React・Vue・Svelte）での `vsil-*` 部品の使い方を扱います。低水準の `createClient()` API、`variables.bind()`、公開エクスポート全一覧、プロトコルに近い詳細、開発者向けテストは [docs/ja/gui-client-low-level.md](../../docs/ja/gui-client-low-level.md) を参照してください。

**対応する入力**　マウス、キーボード、両者の併用に対応します。タッチ、マルチタッチ、ペン、およびこれらを含む複合操作は保証対象外です。入力自体は遮断しないため、交代後の実行に書込みや停止要求が届くことがあります。

組込みボタンは、ボタン本体、関連付け済みのラベル、または操作キーを押した時点で対象を記録します。対象が替わったら、いったん離してから押し直してください。単独の `.click()` は新しい操作です。API を直接呼ぶ場合は、対象を明示しない限り呼出時に対象が決まります。押下から解放までを扱う画面には組込み部品を推奨します。

閉じた Shadow DOM では、キーイベントが部品に届くようにしてください。外側で押下と解放の両方を遮り、ブラウザーのクリックだけを通すと、単独操作と区別できず、交代後の実行に要求が届くことがあります。

## 目次

- [入手とインポート](#入手とインポート)
- [標準 Web Components と独自 HTML/CSS の選び分け](#標準-web-components-と独自-htmlcss-の選び分け)
- [`connect()`・`createFront()`・`createClient()` の使い分け](#connectcreatefrontcreateclient-の使い分け)
- [正面の口（`connect()`）](#正面の口connect)
- [レシピ](#レシピ)
- [部品（custom element）](#部品custom-element)
- [フレームワークごとのセットアップ](#フレームワークごとのセットアップ)
- [v0.12.0 からの移行](#v0120-からの移行)
- [低水準 API と関連ドキュメント](#低水準-api-と関連ドキュメント)

## 入手とインポート

リリースのたびに npm レジストリへ `@vehicle-sil/gui-client` を公開し（`latest` がリリース版、`next` がプレリリース版）、同じ `vehicle-sil-gui-client-<version>.tgz` をリリースページとビルド済みツールアーカイブにも同梱しています。GUI サーバーと同じ版をインストールしてください（プロトコル版が違うサーバーは拒否されます）。

| 使い方                                            | 入手と配置                                                                                                       | import の書き方                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Angular・Vite など npm / TypeScript 利用          | `npm install @vehicle-sil/gui-client@<version>`（または `npm install <path>.tgz`）。追加のコピーは不要           | `import { connect } from '@vehicle-sil/gui-client'`             |
| `vehicle-sil-gui --web` で配信する画面            | コピー不要（GUI サーバーが `/vsil/` から配信）                                                                   | `import { connect } from '/vsil/vehicle-sil-gui-client.mjs'`    |
| 外部の HTML・Node.js 22+ で直接利用（ビルド不要） | tools の `client/` をそのまま参照するか、`chunks/` を含む `client/` フォルダ一式を HTML / スクリプトの隣にコピー | `import { connect } from './client/vehicle-sil-gui-client.mjs'` |

外部 HTML では以下を `<script type="module">` 内に書き、HTML とコピーした `client/`（`chunks/` を含む）を同じ HTTP サーバーから配信します。Node.js でも隣の `.mjs` スクリプトから同じ相対パスで読み込めます:

```js
import { connect } from './client/vehicle-sil-gui-client.mjs';
```

共通チャンクは各入口から相対パスで自動読み込みされます（利用者がチャンク名を指定する必要はありません）。更新時は同じビルドの `client/` フォルダ一式を入れ替えてください。

ビルド成果物の場所:

| ファイル                               | ビルド済みのツール                                    | リポジトリでのビルド（`gui/web`）                                                |
| -------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `vehicle-sil-gui-client.mjs`           | `<tools>/client/vehicle-sil-gui-client.mjs`           | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-client.mjs`          |
| `vehicle-sil-gui-ui.mjs`               | `<tools>/client/vehicle-sil-gui-ui.mjs`               | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-ui.mjs`              |
| `vehicle-sil-gui-can.mjs`              | `<tools>/client/vehicle-sil-gui-can.mjs`              | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-can.mjs`             |
| `vehicle-sil-gui-low.mjs`              | `<tools>/client/vehicle-sil-gui-low.mjs`              | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-low.mjs`             |
| `vehicle-sil-gui-protocol.mjs`         | `<tools>/client/vehicle-sil-gui-protocol.mjs`         | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-protocol.mjs`        |
| `vehicle-sil-gui-elements.mjs`         | `<tools>/client/vehicle-sil-gui-elements.mjs`         | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-elements.mjs`        |
| `vehicle-sil-gui-panel.mjs`            | `<tools>/client/vehicle-sil-gui-panel.mjs`            | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-panel.mjs`           |
| `chunks/chunk-*.mjs`                   | `<tools>/client/chunks/chunk-*.mjs`                   | `npm run build:client` -> `build/gui-client/chunks/chunk-*.mjs`                  |
| `vehicle-sil-elements.css`             | `<tools>/client/vehicle-sil-elements.css`             | `npm run build:client` -> `build/gui-client/vehicle-sil-elements.css`            |
| `panel.d.ts`                           | `<tools>/client/panel.d.ts`                           | `npm run build:client` -> `build/gui-client/panel.d.ts`                          |
| `vehicle-sil-gui-client-<version>.tgz` | `<tools>/client/vehicle-sil-gui-client-<version>.tgz` | `npm run pack:client` -> `build/gui-client/vehicle-sil-gui-client-<version>.tgz` |

パッケージのサブパス（`package.json` の `exports`）:

| import パス                            | 用途                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@vehicle-sil/gui-client`              | DOM 非依存の高水準ルート: 実行時エクスポートは厳密に 5 個（`connect`、`createFront`、`watch`、`until`、`ActionError`）と `Front`、`RunHandle`、`ManualInputs`、`LaunchDraft`、`SpeedPreference`、`RunInputLifetime`、`RunTarget`、`WriteValue`、ライブ CAN（`front.can`、`front.canMonitor`）、`run.queryCanWindow` などの公開型（カスタム要素登録の副作用なし）     |
| `@vehicle-sil/gui-client/ui`           | 自作部品・画面向け補助（`createWaveforms`、`toWaveformSegments`、`createVariableEditor`、`createMomentary`、`bindMomentary`、`bindActionButton`、`bindNumberInput`、`createPeerOpTracker`、`createPeerControlView`、`parseExplicitInitialInputs`、数値検証、シナリオ引数・ケース補助、起動ドラフト・時間ロック規則、バス別ゲート補助）。カスタム要素登録の副作用なし |
| `@vehicle-sil/gui-client/can`          | 実行履歴 CAN ログ解析・デコード・エクスポート（`createCanQueryController`、`createCanRowDecodeCache`、`decodeCanBatch`、`exportCan`、`CanLatestAccumulator`、スクロールバック/バケット/最新値補助、J1939 補助、`matchesRawCanId`、`matchesJ1939Pgn`、コーデックエラー補助）。`Front` を借りて `ActionError` 変換を保持                                               |
| `@vehicle-sil/gui-client/low`          | DOM 非依存の低水準入口（`createClient`、`createFrontWithTransport`、`getLowClient`、`diagnosticPeers`、同一 `ActionError`、生の `HttpError`/`WriteError`、`parseServerUrl`、`takeToken`、`fetchTransport`、`webSocketFactory`、セッション状態補助、タイムアウト/バッチ定数、`GuiClient` 直接呼び出し型）                                                             |
| `@vehicle-sil/gui-client/protocol`     | DOM 非依存の公開プロトコル面（`PROTOCOL_VERSION`、`PHASES`、`ProtocolError`、公開ワイヤ型、`read*`/`build*` 補助、`normalizeCanMonitorRegistryUri`、`severityRank`）                                                                                                                                                                                                 |
| `@vehicle-sil/gui-client/elements`     | `vsil-*` カスタム要素を登録し、`setReasonText`、`setUiText`、`DEFAULT_UI_TEXT`、要素クラス、`VsilElementContracts`、書き込みイベント詳細型（`WriteQueuedInfo`、`WriteOutcome`、`WriteSuccess`、`WriteFailure`）を公開                                                                                                                                                |
| `@vehicle-sil/gui-client/elements.css` | 任意のゼロビルド・ベースライン CSS（`[hidden]`、`:host([hidden])`、`.tabnum`、`<vsil-*>` 既定レイアウト、`.vsil-caution` とエラー表示の区別、`@media (forced-colors: active)`）。`/vsil/vehicle-sil-elements.css` としても配信                                                                                                                                       |
| `@vehicle-sil/gui-client/vite`         | 依存ゼロの `vehicleSilViteProxy(targetOrOptions?)`。`/api`、`/ws`（`ws: true`）、`/vsil`、`/timeline`、`/panels`、`/can-exports` を `vehicle-sil-gui` へ転送する Vite の `server.proxy` マップを返す                                                                                                                                                                 |
| `@vehicle-sil/gui-client/panel`        | ホットリロード対応のカスタムパネル登録ヘルパー（`definePanel`、`mountPanel`、`createPanelVariableHandle`）と `PanelVariableHandle`（`display_value`・`display_enum_label`・`enum_label`・`items`・`write_phase`・`problem` を持つ `get()` スナップショット、`writeLatest()`、`enqueue()`、`write()`、`bindRange()`）の型（単体 `/vsil/panel.d.ts` も同梱）           |
| `@vehicle-sil/gui-client/timeline`     | DOM がある環境で `<vehicle-sil-timeline>` を登録し、ヘッドレスのタイムライン解析関数（`readTimeline`、`buildModel`、`modelMetadata`、`valueAt`、`diffTimelines`、`earliestDivergenceMs`、`isWallClockVariable`、`decodeJ1939Id`、`filterCanFrames`、`filterEcuEvents`、`TIMELINE_MESSAGES`）と要素・イベント・モデル型を公開（Node でも実行可能）                    |
| `@vehicle-sil/gui-client/react`        | React 18・19 向けの型専用 JSX 要素宣言（`react` への実行時依存なし）                                                                                                                                                                                                                                                                                                 |
| `@vehicle-sil/gui-client/vue`          | Vue 3 向けの型専用 `GlobalComponents` 宣言（`vue` への実行時依存なし）                                                                                                                                                                                                                                                                                               |
| `@vehicle-sil/gui-client/svelte`       | Svelte 5 向けの型専用 `SvelteHTMLElements` 宣言（`svelte` への実行時依存なし）                                                                                                                                                                                                                                                                                       |

- **開発サーバー（Vite、`ng serve` など）**: `vite.config.ts` で `@vehicle-sil/gui-client/vite` の `vehicleSilViteProxy()` を使うと `/api`・`/ws`・`/vsil`・`/timeline`・`/panels`・`/can-exports` を既定 `http://127.0.0.1:8765` へまとめてプロキシできます。`vehicle-sil-gui` 側は `--dev-origin http://127.0.0.1:<port>` 付きで起動します（ローカル開発では `--no-auth` も併用できます。[docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#開発サーバーを使う) の「開発サーバーを使う」）。

## 標準 Web Components と独自 HTML/CSS の選び分け

どこまで自分で UI を作るかに応じて入口を選びます。

| 作り方                                    | 向いているとき                                                                                                                                                                      | 出発点                                                                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 標準 Web Components（`<vsil-*>`）         | `<vsil-session>`・`<vsil-slider>`・`<vsil-value>`・`<vsil-time-controls>`・`<vsil-write>`・`<vsil-momentary>` の組込み部品で画面が収まるとき。                                      | [examples/gui_starter](../../examples/gui_starter/README.ja.md) と [部品（custom element）](#部品custom-element)               |
| 独自 HTML/CSS（`Front` + `ManualInputs`） | `<vsil-*>` を使わず独自の HTML/CSS でスライダー・数値入力・メーター・波形・ボタンを作るとき。`bindRange(input, { manual })` と同じ `ManualInputs` の `step` / `resume` を使います。 | [examples/gui_custom](../../examples/gui_custom/README.ja.md) と [操作画面ごとに入力をまとめる](#操作画面ごとに入力をまとめる) |

[examples/gui_custom](../../examples/gui_custom/README.ja.md) は、`view.current_value`・`bindActionButton`・`bindNumberInput`・通常入力（`bindRange` + `ManualInputs`）・明示送信（`enqueue` / `applied`）・モーメンタリ（`createMomentary` / `bindMomentary`）・直近波形（`createWaveforms`）の違いを並べて確認できる、ビルド不要で実行可能な小さな作例です。

## `connect()`・`createFront()`・`createClient()` の使い分け

| 入口                                                                | すぐ接続するか                                                                                                                                                                     | ページ共有接続か                       | 向いている用途                                                                                                                                         |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `await connect()`（引数なし、ブラウザ）                             | WS を開始して `loadApp()` と初回 WS 同期を待機（既定 `waitForSync: true`）                                                                                                         | はい（単独の表示・書込み部品と共有）   | `--web` で配信する独自画面、`<vsil-*>` 部品と併用するスクリプト                                                                                        |
| `await connect(serverUrl, options?)` / `await connect(options)`     | WS を開始して `loadApp()` と初回 WS 同期を待機（既定 `waitForSync: true`。`{ waitForSync: false }` で `loadApp()` 完了直後に解決）                                                 | いいえ（専用接続。終了時に `close()`） | Node.js スクリプト・自動化（サーバー表示の `http://.../#token=...` URL をそのまま渡せる）、2 本目の接続、`batchMs` / `watchPeriodMs` を明示したいとき  |
| `createFront(urlOrOptions?)`                                        | 既定で WS を開始し `/api/app` を読み込む（`autoConnect: true`。`{ autoConnect: false }` で `getLowClient(front).connect()` / `loadApp()` を手動制御、`{ signal }` で自動クローズ） | いいえ（専用接続。終了時に `close()`） | サーバー応答前やオフライン中も画面を描画し続けたいアプリ（ブラウザでは `baseUrl` と `takeToken(window)` を自動補完）                                   |
| `createFrontWithTransport(options)` (`@vehicle-sil/gui-client/low`) | `createFront` と同じ `autoConnect` 規則に加え、`http` / `socket` の通信差し替えに対応                                                                                              | いいえ（専用接続。終了時に `close()`） | 標準 Angular GUI（`gui/web` で `{ autoConnect: false }`）、通信差し替え、トランスポート試験                                                            |
| `createClient(options)` (`@vehicle-sil/gui-client/low`)             | いいえ（`client.connect()` と `client.loadApp()` を自分で呼ぶ）                                                                                                                    | いいえ                                 | 生のセッション・イベント・ログ、複数変数の同時書き込み、`variables.bind()`（[docs/ja/gui-client-low-level.md](../../docs/ja/gui-client-low-level.md)） |

オプションはすべて camelCase に統一されています（`ConnectOptions`・`CreateFrontOptions` は `http`/`socket` を含まない `PublicConnectionOptions` を拡張し、低水準の `ClientOptions`・`CreateFrontWithTransportOptions` が `http`/`socket` を追加します）:

| オプション        | 型・範囲                                                         | 既定値                                                            | 用途                                                                                                                                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`         | `string`（Node では必須、ブラウザの `createFront()` では省略可） | `connect()` とブラウザの `createFront()` ではサーバーのルート     | GUI サーバーのルート URL（`http://127.0.0.1:<port>/`）。`#token=...` を含む場合は `parseServerUrl()` で自動分離（矛盾する `token` 指定はエラー）                                                                                                                                        |
| `token`           | `string \| null \| (() => string \| null)`                       | ブラウザの `connect()` / `createFront()` では `takeToken(window)` | `#token=...` のトークン。`--no-auth` サーバーでは省略または `null`                                                                                                                                                                                                                      |
| `waitForSync`     | `boolean`（`ConnectOptions` のみ）                               | `true`                                                            | `true`（既定）のとき、`connect()` は `loadApp()` の後に初回 WS 同期（`status.link === 'online'`、期限内の一時切断は再接続許容）の完了まで待ってから解決する。`false` を渡すと `loadApp()` 完了直後に解決する                                                                            |
| `timeoutMs`       | 有限 `number > 0`（`ConnectOptions` のみ）                       | `answerTimeoutMs`（`ANSWER_TIMEOUT_MS`）                          | `connect()` の `/api/app` 取得と初回 WS 同期を合わせた全体タイムアウト                                                                                                                                                                                                                  |
| `autoConnect`     | `boolean`（`CreateFrontOptions` のみ）                           | `true`                                                            | `true`（既定）のとき、`createFront()` はバックグラウンドで WS 接続と `/api/app` 取得を開始する（未取得のまま再接続時は再試行）。`false` で `getLowClient(front).connect()` / `loadApp()` を手動制御できる                                                                               |
| `signal`          | `AbortSignalLike`（`ConnectOptions` / `CreateFrontOptions`）     | 未指定                                                            | `connect()` では中断時に接続を中止して一時 `Front` をクローズし `aborted` で reject する。`createFront()` では中断時に `front.close()` を自動呼び出しする（すでに中断済みなら即クローズ）                                                                                               |
| `origin`          | `string`                                                         | Node では `baseUrl` の origin、ブラウザ / Worker では未指定       | `Origin` ヘッダーの上書き（ブラウザや Web Worker では渡さない）                                                                                                                                                                                                                         |
| `answerTimeoutMs` | 有限 `number > 0`                                                | `5000`（`ANSWER_TIMEOUT_MS`）                                     | 時間コマンド応答、`front.synced()` の既定タイムアウト、および `run`/`time`/`write` の初回 WS 同期の待機上限                                                                                                                                                                             |
| `batchMs`         | 有限 `number` `0..1000`                                          | `100`（`BATCH_MS`）。より短い watch の `periodMs` へ自動追従      | 受信 WebSocket 通知のバッチ間隔（`0` はマイクロタスクでフラッシュ。制御フレーム `synced`、`operation`、`error`、`command` は常に即時フラッシュ）。省略時は有効な変数 watch の最短周期（上限 `BATCH_MS`）へ自動短縮し、解除で `100` ms に復帰する。明示指定した `batchMs` は上書きしない |
| `watchPeriodMs`   | 有限 `number` `20..60_000`                                       | `100`（`WATCH_PERIOD_MS`）                                        | 変数 watch の既定ポーリング間隔（`WATCH_PERIODS_MS` へ切り下げてサーバー上限内に丸める）                                                                                                                                                                                                |
| `onError`         | エラー受け                                                       | `console.error`                                                   | 購読者例外の受け口（`http` / `socket` の通信差し替えはルートの `connect`/`createFront` では拒否され、`@vehicle-sil/gui-client/low` の `createFrontWithTransport` / `createClient` で利用可能）                                                                                          |

未知のキー、旧 snake_case キー（`base_url`、`timeout_ms` など）、およびルート `connect`/`createFront` への `http`/`socket` 指定は通信前に `ActionError(..., 'refused')` で即拒否されます。

- **サーバー表示 URL の分解（`@vehicle-sil/gui-client/low` の `parseServerUrl(url)`）と CAN モニター用ループバック短縮表記（`:8500`）**: `parseServerUrl(url)` は GUI サーバーが表示した完全な `http://` または `https://` の URL **文字列**（`http://127.0.0.1:<port>/#token=<...>`。`URL` オブジェクトを使う場合は `url.href` を渡します）だけを受け取り、`{ baseUrl, token }` に分解します（`#token=` が無い・空のときは `token: null`）。文字列以外の値（`URL` インスタンスや `{ href }` オブジェクトを含む）、空文字列、HTTP(S) 以外のスキーム、不正な URL、不正な `#token=` のパーセントエンコードが渡された場合は、認証情報・フラグメント・トークンをエラー文に含めず `ActionError('invalid-argument', ..., 'refused')` を投げます。`connect(serverUrl, options?)`（`options` に `baseUrl` は不可）や `baseUrl` にそのまま URL を渡した場合も自動で `parseServerUrl()` が適用されます。なお、`parseServerUrl()` / `connect()` は完全な URL（`http://...`）を要求し、`':8500'` などのポート短縮表記は受け付けません。`':8500'`（および `127.0.0.1:8500`・`localhost:8500`・`[::1]:8500`）のループバック短縮表記は **CAN モニター用のレジストリ URI**（`@vehicle-sil/gui-client/protocol` の `normalizeCanMonitorRegistryUri(':8500')` / `front.canMonitor.start({ registry_uri: ':8500', ... })`）向けであり、`':8500'` を `'silkit://127.0.0.1:8500'` へ展開します。ブラウザのタブでトークンが拒否されたとき（GUI サーバーを再起動したときなど）は、サーバーが表示した新しい URL を新しいタブで開くか、アドレスバーに貼り付けて再読み込みしてください。
- **起動時の同期と fail-fast**: `connect()` は WebSocket 接続を開始しつつ `loadApp()` を待ち、既定で初回 WebSocket 同期（`status.link === 'online'`）の完了まで待ってから解決します（`waitForSync: true`、期限内の一時的な WS 切断は再接続を許容し、`loadApp()` 失敗や `rejected` / `incompatible` では**即座に reject**）。`loadApp()` 完了直後に解決させたいときは `{ waitForSync: false }` を渡す（必要時に `await front.synced()` を呼ぶ）か、`{ signal }` / `{ timeoutMs }` で起動待ちを制限できます。これに対し `createFront()` は同期的に `Front` を返し、既定（`autoConnect: true`）でバックグラウンドの WS 接続と `/api/app` 取得（再接続時の再試行を含む）を開始するため、オフライン描画を続けられます（手動接続したいときは `{ autoConnect: false }` で `getLowClient(front).connect()` を呼び、中断で自動クローズしたいときは `{ signal }` を渡します）。

## 正面の口（`connect()`）

`connect()` は `Front` を返します。リアクティブな `Readable` 状態（`status`、`clock`、`controls`、`scenario`、`timeline_url`、`timelines`、`peers`、`outside`、ライブ `can`）、画面補助ファクトリ（`createManualInputs`、`createLaunchDraft`、`createSpeedPreference`、`createRunInputLifetime`）、Promise ベースの操作（`synced`、`run`、`time`、`sweep`、`enqueueVariables`、`writeVariables`、`canMonitor.{status,start,ready,stop}`、`direct.{candidates,status,prepare,start,stopAll}`、`check`、`scenarios`、`saveScenario`、`connections`、`configs`、`recording`、`timeline`、`dashboard`、`prepare`、`readConfig`、`describeAgain`、`saveConfig`）、および変数ハンドル（`variable(ref)`、`variables(refs)`）を提供します。各 `Front` は 1 個の `GuiClient` を所有し、同一モジュール群から低水準クライアントを参照する場合は `@vehicle-sil/gui-client/low` の `getLowClient(front)` を使います。

```ts
import { ActionError, connect, watch } from '@vehicle-sil/gui-client';

// --web で配信するページでは<vsil-session> 配下の部品とは session.front を共有する。
// Node.js ではサーバー表示 URL をそのまま渡す（例: connect(serverUrl)）か { baseUrl, token } を渡す。
const client = await connect();
const startButton = document.querySelector<HTMLButtonElement>('#start')!;
const banner = document.querySelector<HTMLElement>('#banner')!;

const stop = watch([client.status, client.controls], (status, controls) => {
  startButton.disabled = !controls.start.ok;
  startButton.title = controls.start.reason?.message ?? '';
  banner.textContent = status.problem?.message ?? '';
});

try {
  await client.time.pause();
  const win = await client.time.step(100); // 正確な停止点が確定したときに StepWindow で解決する
  console.log(win.from_ms, win.to_ms, win.delta_ms);
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
}
```

データのフィールド名はプロトコルと同じ snake_case（`force_stop`、`sim_ms`、`can_write`）、メソッドと JS オプションは camelCase（`forceStop`、`runUntil`、`timeoutMs`）です。すべての `Readable` は変化がなければ同一参照を返し、`get` / `subscribe` は `this` に依存しません（React の `useSyncExternalStore` にそのまま渡せます）。

### `status`、`clock`、`controls`

- **`status`**: `{ link, run, run_id, target, file, result, problem }`。
  - `link`: `'connecting' | 'online' | 'offline' | 'rejected' | 'incompatible'`。
  - `run`: `'none' | 'starting' | 'waiting' | 'running' | 'paused' | 'stopping' | 'ended' | 'crashed'`。
  - `run_id`: `string | null` — 実行中、開始応答受信済み（`starting`）、または直近に終了・異常終了した実行のサーバー側 `run_id`（一度も実行がない場合や、次の開始要求がまだ新しい `run_id` を受け取っていない間は `null`）。
  - `target`: `RunTarget | null` — 現在または直近セッションの `{ instance, run_id }`（`'stopping'` 中も保持）。未確定時は `null`。
  - `result`: `run` が `'ended'` または `'crashed'` のとき `{ end, scenario, ok, message }`。
  - `problem`: `{ code, message } | null` — 接続エラーを最優先し、それ以外はランチャー異常終了・実行失敗・直近の操作失敗のうち最新のもの（変数書き込み失敗は `variable.get().problem` に出ます）。
- **`clock`**: `{ sim_ms, speed, actual_speed, pacing }`（`pacing`: `'not-paced' | 'on-time' | 'late'`）。`sim_ms` は頻繁に更新されるため `status` から分離しています。実行がアクティブな間は、受信した `values` フレームに含まれるより新しい `sim_ms` も取り込むため、高頻度な変数 watch に対して時計表示が遅れません。実行切り替え時にリセットされ、終了・異常終了・後処理中（`finishing`）のセッション時刻を超えることはありません。
- **`controls`**: `{ start, stop, force_stop, pause, resume, step, run_until, speed, save, write }`。各項目は `{ ok, reason, caution }` で、`reason` と `caution` は `{ code, message } | null` です。英語の `message` ではなく `code` で分岐してください。全 `controls.*.reason.code` と `caution.code` の網羅表（および `--time-policy` 優先順位・`free` 既定速度）は [docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#操作の理由コード注意コードと---time-policy) の「操作の理由コード・注意コードと `--time-policy`」を参照してください。
- **`scenario`**: `Readable<FrontScenario | null>`（`{ file, name, case?, params?, step_count, steps, steps_omitted, status, handed_over, over_at_ms }`）。`steps` の各 `ScenarioStep` は、任意の構造化 `failure`（`ScenarioStepFailure`: `at_ms`、`code`、`conditions[]`、`writes[]`）および `can_evidence`（`ScenarioStepCanEvidence`: `network`、`kind`、`matched_count`、`signals[]`、対象 ID/PGN・時刻メタデータ）をステップ本体に昇格して公開します。失敗条件・書き込み失敗・CAN 証拠を得るために `step.message` を文字列パースしないでください。未提供時はキー自体を省略（`undefined`）して空オブジェクトを捏造せず、提供済みの空配列（`conditions: []`、`writes: []`、`signals: []`）と `matched_count: 0` はそのまま保持されます。実行中は決定済み `expect_can` の `scenario_step` イベントで `can_evidence` が届き、実行結果（`result`）で `failure` が揃います（いずれも `GET api/session` 再接続後も保持されます）。

```ts
import type { ScenarioStep } from '@vehicle-sil/gui-client';

function describeStepFailure(step: ScenarioStep): string[] {
  const lines: string[] = [];
  if (step.failure) {
    for (const c of step.failure.conditions) {
      lines.push(`${c.variable}: actual=${c.actual ?? 'none'} @ ${c.sample_ms ?? '-'} ms`);
    }
    for (const w of step.failure.writes) {
      lines.push(`${w.variable}: applied=${w.applied ?? 'unknown'} (${w.reason ?? 'none'})`);
    }
  }
  if (step.can_evidence) {
    lines.push(`${step.can_evidence.network}: matched=${step.can_evidence.matched_count}`);
    for (const s of step.can_evidence.signals) {
      lines.push(`${s.name}: expected=${s.expected}, actual=${s.actual}, matched=${s.matched}`);
    }
  }
  return lines;
}
```

### `run`、`time`、`until()`

- **`synced(options?)`**: `status.link === 'online'` になるまで待ちます。`rejected`、`incompatible`、`offline`、または `close()` で即座に reject します。`timeoutMs` の既定値は `answerTimeoutMs`（または `ANSWER_TIMEOUT_MS`）です。失敗しても `status.problem` は書き換えません。
- **`run.start(intent?, { file?, parameters?, waitUntil?, signal?, timeoutMs? }?)`**: 実行を開始し、`POST api/run` と WebSocket `session` の登録が揃った時点で対象 Run に固定された `RunHandle` で解決します。実行中・一時停止中に新規起動を呼ぶと `already-running` で拒否されます。通常起動で `waitUntil: 'ready'` を指定すると、対象 Run が `'running'` / `'paused'` に達し、変数カタログと初期カタログの両方が準備完了（`status === 'ready'` かつ `initial.state === 'ready'`）になるまで待ちます。`front.run.start({ start_paused: true }, { waitUntil: 'ready' })` は同じ接続・Run の実停止点も待ちます。`intent` は `schema/run-request.schema.json` のキー（`variant`、`params`、`scenario`、`case`、`after_scenario`、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`、`disable`、`enable`、`manual`、`strict`、`speed`、`start_paused`、`stop_at_ms`、`late_tolerance_ms`、`connect`、`time_policy`）を取り、未指定キーは `null` ではなく省略します（`record_after_fail_ms` は `scenario` 指定時のみ有効です）。`start_paused` は boolean または `undefined` のみを受け付けます（省略・`undefined`・`false` は通常のリクエスト本文から省略し、明示的な `true` だけを一時停止開始として送ります）。`"false"`・`"true"`・`null`・数値・配列・オブジェクトなど非 boolean の値は、暗黙の真偽値変換を行わず、起動や照合の前に `ActionError('invalid-argument', ..., 'refused')` で拒否されます（テキスト `check()` では従来どおり `unknown-field` になります）。終了済みのセッションと同じ条件で起動するときは、`session.intent` をそのまま渡せます: `const run = await front.run.start(session.intent, { file: session.file })`（`session.intent.scenario` はルート相対パスのまま保持されています）。
- **`run.current()` / `run.attach(target)`**: `current()` は現在の `RunHandle | null` を返し、`attach(target)` は指定した `RunTarget` に固定した `RunHandle` を返します。それぞれのハンドルから明示的な時間操作・停止・変数操作を実行できます。対象に固定した `run.variable(ref).get()` の `can_write` と `block` で現在の書込み可否を確認できます。クライアントは送信前に書込み可否を再検証します。
- **`RunHandle.ready(options?)` / `RunHandle.done(options?)`**: `run.ready()` は固定対象 Run が `'running'` または `'paused'` に到達するまで待ち（`waitForVariables` 既定 `true`）、`FrontStatus` で解決します。`run.done()` は `'ended'` または `'crashed'` になり非 null の `result` がそろうまで待ち、`FrontResult` で解決します。置換（`session-changed`）、失敗、または `close()` で即座に reject します。
- **`RunHandle.readSnapshot(read, options?)`**: 1 HTTP（`GET api/runs/{run_id}/snapshot`）で一時停止点（または別 Run 交代前の終了直後記録）の権威変数スナップショットを取得します（ライブ WebSocket 状態へ逆マージしません）。`"Peer.variable"` 文字列と `{ peer, name }`（`VariableRef`）の両方を受け付け、`ReadSnapshotResult`（`target`、`run_state`、`sim_ms`、`sim_ns: bigint`、`holding`、各エイリアスの 5 状態 `SnapshotReading`: `'observed' | 'waiting' | 'ecu-disconnected' | 'not-settled' | 'missing'`）で解決します。
- **`RunHandle.stepAndRead(options)`**: 任意のフラット `writes`、条件付き時間進行（`stepMs` または `runUntilMs`）、厳密停止確定、`read`（文字列または `{ peer, name }`）、書込みおよび初回 `holding` 解除時の Step-0 `staged_writes` 決済を 1 HTTP（`POST api/runs/{run_id}/step-and-read`、クライアント `fetch` タイムアウト `timeoutMs + 5_000`）で実行します。通常書込みとは非キューの双方向排他（適用待ち `queued` のみ許可、複合実行中は全キーの新規通常書込みを保存・後送せず即拒否、`pause` / `stop` / `forceStop` / `setSpeed` / `GET` は非阻害）を行います。
- **`RunHandle.queryCanWindow(window, filter?, options?)`**: 進行から分離した CAN フレーム（`mode?: 'frames'`）および J1939 メッセージ（`mode: 'j1939'`、確定時刻 `ack_at_ns ?? at_ns` 境界フィルタ付き）の窓照会で、クライアント単位の並列上限 2 本ゲートを再利用します。`StepWindow`（`initial_hold: true` は閉区間 `[from_ns, to_ns]`、通常は半開区間 `(from_ns, to_ns]`）または `{ from_ms, to_ms }` を受け取り、別 Run 交代後の保持済み `.canlog` に対しても照会でき、引数不正・呼び出し元 `AbortSignal` 以外は例外を投げず `CanWindowResult`（`'complete' | 'incomplete' | 'not-recorded' | 'unavailable'`）で解決します。
- **`run.stop(options?)` / `run.forceStop(options?)`**: 実行を停止します（`TimeActionOptions` `{ target?, signal?, timeoutMs? }` を受け取るか、`runHandle.stop()` / `runHandle.forceStop()` を直接呼びます）。`link === 'connecting'` 中（たとえば `await connect(url, { waitForSync: false })` や `createFront()` 直後）に `run.stop()`、`run.forceStop()`、`time.*()`、`variable().enqueue()` / `write()` を呼んだ場合、初回 WebSocket 同期の完了（上限 `answerTimeoutMs`）を自動で待ってから送出します。
- **`run.startPeer(peer, options?)` / `run.stopPeer(peer, options?)` と `RunHandle.startPeer` / `stopPeer`**: 実行中または固定対象の Run 内で登録済み participant を個別に起動・再起動・停止します（`POST api/runs/{run_id}/peers/start`・`.../stop`）。`startPeer()` は `PeerStartOptions`（`{ keepInputs?: 'all' | readonly string[], resetInputs?: readonly string[], initialInputs?: Readonly<Record<string, WriteValue>>, timeoutMs?, signal? }`。`front.run.startPeer` は `target?: RunTarget | null` も受付）を受け取り、`PeerStartResult`（`{ instance, run_id, peer, connection_id, incarnation }`）で解決します。`stopPeer()` は `PeerStopOptions`（`{ peerTarget?: WriteTargetRef, timeoutMs?, signal? }`。`front.run.stopPeer` は `target?: RunTarget | null` も受付。`RunHandle.stopPeer` は Run に固定済みのため `target`/`instance`/`run_id` ではなく `peerTarget` を渡します）を受け取り、`PeerStopResult`（`{ instance, run_id, peer, connection_id, incarnation, forced }`）で解決します。いずれも自動再試行や新しい世代への暗黙の再バインドを行いません。
- **`time.pause(options?)` / `resume(options?)` / `step(ms, options?)` / `runUntil(atMs, options?)` / `setSpeed(value, options?)`**: `TimeActionOptions`（`{ target?, signal?, timeoutMs? }`）を受け取ります（裸の `{ instance, run_id }` は実行時に `ActionError('invalid-argument', ..., 'refused')` で拒否されます）。`runUntil(atMs)` は `0..limits.step_ms_max`（既定 `10^12 ms`）の整数を要求し、負数・小数・非有限値・上限超過は送信前に `invalid-argument` で拒否します。`pause` は常に `POST /api/time` を送出し WS `state` の停止遷移完了で解決、`resume` は既に走行中なら無通信解決し停止中なら WS `state.paused === false` で解決、`step` / `runUntil` は `if_time_epoch` CAS 付きで送出し受理と厳密停止点（`paused_at_ns === BigInt(at_ms) * 1_000_000n`・`time_epoch === E + 1`・`holding === false`）の確定のみ（ライブ Watch UI の更新待ちなし）で 6 キーの `StepWindow`（`{ from_ms, to_ms, delta_ms, from_ns, to_ns, initial_hold }`）を返します。到達前に別クライアントや標準入力から別のコマンドや世代更新が入ると `ActionError('interrupted', ..., 'unknown')` で reject します。
- **`until(source, test, { timeoutMs?, signal?, failIf? })`**: `test` を満たす最初の値で解決します（現在値も即検査）。`failIf(value)` が `ActionError`、`Reason`、`string`、または `true` を返すと `timeoutMs` を待たず即座に `ActionError` で reject します。それ以外のタイムアウトや中断では `ActionError('timeout' | 'aborted', ..., 'unknown')` で reject します（タイムアウト時は `(last observed: ...)` で最後に観測した値を含みます）。オプションは camelCase（`timeoutMs`、`signal`、`failIf`）のみで、未知キーは `unknown-field` で拒否されます。
- **`timeline(options?)`、`timeline_url`、`timelines` — 完了済み・`--speed max` 実行の調査**: `client.timeline({ runId?, url?, signal? })` は認証付きトランスポート経由でタイムライン JSON を取得します（`GET api/timeline/<run_id>` または相対パスの `options.url`。省略時は現在の `client.timeline_url.get()` を使い、未生成なら `no-timeline` で reject。失敗しても `status.problem` は書き換えません）。`client.timeline_url.get()`（および生 `SessionView` の `session.timelineUrl`）はシナリオ実行と `record`・`record_events`・`record_can` 指定の手動実行の両方で `api/timeline/<run_id>` を指します。手動実行で変数の `series[]` を残すには `record: [...]` の指定が必須です（`record_can: true` 単独では CAN フレームのみ記録され `series: []` になります）。`client.timelines`（`Readable<readonly RetainedTimelineSummary[]>`）はサーバーが保持中のタイムライン一覧を古い順で保持し、`status` や `session` の購読者が `ended` を観測する前に原子的に更新されます。ライブ変数ポーリングでは取りこぼす完了後の実行や `--speed max` の高速実行を全ステップ精度で調べるには、このタイムライン JSON を取得してください（サーバーは `--keep-runs N` 件、既定 4 件を保持し、過去の成功 run より失敗 run を優先して残します）。
- **`dashboard(options?)`**: `options.file`（省略時は起動時のファイル）の隣のダッシュボードファイルを `GET api/dashboard` で読み込み、`Promise<DashboardResponse>` を返します。失敗しても `status.problem` は書き換えません。
- **`canMonitor.{status,start,ready,stop}` と `saveScenario(request)`**: `front.canMonitor.status(options?)`、`start(req, options?)`、`ready(options?)`、`stop(options?)` で外部 CAN モニターの検出と監視を制御します。`front.saveScenario(request)` は `POST /api/scenario` でシナリオを検証・原子的保存します（エラーは `ActionError` へ変換）。
- **`direct.{candidates,status,prepare,start,stopAll}`（Vector XL 直結診断）**: SIL の Run とは独立したサーバー単位（`DirectXlOwner` + `DirectCatalog`）の HTTP API（`GET api/direct/candidates`、`GET api/direct`、`POST api/direct/prepare`、`POST api/direct/start`、`POST api/direct/stop-all`）を呼び出します。失敗しても `status.problem` を汚さず `ActionError` へ変換し、変更操作を自動再試行せず、`stopAll()` は同一サーバー `instance` 上で全指定対象が確認されない応答を `ActionError('unconfirmed-batch', ..., 'unknown')` で拒否します。
- **`problem` と `HttpError.detail`**: `ActionError`（ルート・`/low`）と `HttpError`（`/low`）はともに `code`（`HttpError` では `string | undefined`）および `detail`（`HttpError` では `unknown`、すなわち `this.problem?.detail` を返し、省略時または `problem === null` 時は `undefined`）を持ち、サーバーの構造化エラー詳細を参照できます。
- **生 `SessionView` へのアクセス（`getLowClient(front).session.session.get()`）**: `@vehicle-sil/gui-client/low` から `getLowClient` を読み込み、`getLowClient(front).session.session.get()`（または `session.subscribe(...)`）で生 `SessionView | null`（ログ、participant 状態/PID/終了コード、シナリオ手順詳細、`timelineUrl`、`intent`、`launcherState?.allowed`）を参照できます（サーバー単位の `allowed` は `session.allowed.get()`）。
- **ステップ 0 パラメーター・ステージング（`options.parameters`）**: `front.run.start(intent?, { parameters })` の呼び出しごとに `role: "parameter"` 変数の値を指定します。不正なキー・重複・シナリオとの併用は同期・HTTP の前にローカルで拒否します（`ActionError('staged-parameters-with-scenario', ..., 'refused')`。シナリオの上書きには `intent.params` を使うか、`sweep()` でシナリオなしの `runUntilMs` + `measure` を使ってください）。空の `parameters` は通常起動の経路を通ります。直接の `front.run.start(..., { parameters })` はキャッシュされた `check()` 結果を参照せず、`parameters` が非空のときは（元の `start_paused` を検査してから）内部で `start_paused: true` で起動し、`(instance, run_id, connectionEpoch)` に固定して C++ が証明した初期カタログ（`initial.ready`）と実際の初期保持（`paused && holding && paused_at_ns === 0n`）が同時に成立するまで待機したうえで、書き込み前に実 Run の Step-0 カタログで全件を検証します。対象は必須の制御対象 ECU（`step0_eligible: true`）に限られ（optional・無効・制御非対応の participant は変数名誤り `unknown-variable` とは区別して `not-step0-target` で拒否）、続いて存在・`role === 'parameter'`・`writable === true`・型・enum 項目・宣言範囲を確認します。enum パラメーターでは名前指定・数値指定の両方を宣言済み項目と宣言範囲に対して検証し（未定義の名前・値や非安全整数は `invalid-argument`、宣言済みで範囲外の項目は `out-of-range`）、有効な名前指定は元の文字列のまま送ります。バッチ内に 1 件でも不正があれば書き込み POST はゼロ・自動再開もゼロで、実行は一時停止で保持されます（`detail.target` と `detail.stage: 'stage'` を保持。対象確認付きの手動停止例は [docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#画面を作るときのルール) を参照）。続いて一括書き込みを 1 回だけ送り、`all_queued: true` と有効な `seq` の両方で**受付**（キュー投入。**適用**は最初のステップ）を確認した後、`start_paused: true` が明示されていなければ 1 回だけ自動再開して適用完了まで待ちます。部分受付（`write-not-queued`）・応答消失・`initial.failed`（`not-ready`）では自動再開・自動再送・自動停止を一切行わないため、実行状態と `error.operation` を確認し、実行を停止して新しい実行でやり直してください。クライアントが保証するのは検証失敗時の初期書込みゼロ・自動再開ゼロであり、手動停止に伴う ECU サイクル実行回数ゼロまでは保証しません。登録前の起動待ちを取り消すには、`stop()` ではなく `start()` に渡した `AbortSignal` を使ってください。初期設定中に別タブや外部クライアントから同じ実行の時間を並行操作する使い方は保証外です。
- **逐次パラメータースイープ（`front.sweep(cases, options?)`）**: ケースごとのステップ 0 `parameters`、任意の `runUntilMs` / `collect` / `measure` フック、および `AbortSignal` 中断に対応した連続実行を行い、中断・エラー時も購読リークなく `SweepCaseResult[]`（`run_id`、`timeline_url`、`values`、`output`、`error`）を収集します。ケース側の `intent.start_paused` が優先され、`runUntilMs` 指定時に合成後の `start_paused` が `undefined` のときだけ `true` を補います（明示的な `false` は上書きしません）。各ケースで成否（成功または継続可能な操作失敗）を確定し `finally` で購読を解放してから、1 か所で 1 件記録・`onCaseDone(caseResult)` を 1 回通知します。`onCaseDone` 内の同期 `throw` は元の例外をそのまま呼び出し元へ伝播し、`continueOnError` が `false` / `true` のどちらであっても二重登録・再通知・次ケース起動を行わずスイープを即座に中断します。通常の操作失敗は `continueOnError: true` のときだけ継続します（`staged-parameters-with-scenario` の事前拒否はそのケースの `SweepCaseResult` に `ok: false`、`result: null`、`error: ActionError` として記録）。`onCaseDone` の戻り値は `void` であり、返された Promise は待機しないため、非同期拒否はコールバック内で処理してください。

Run 成功と必要な観測の取得を別々に確認する。`row.ok` が示すのは実行そのものの成否であり、期待した各変数の観測が揃ったことではありません。`0` と `false` は有効な観測値である一方、`null`・`undefined`・キー欠落は欠測です。観測値が合否基準を満たすかどうかの確認も別に行ってください。

```ts
import type { SweepCaseResult } from '@vehicle-sil/gui-client';

// Run 成功と必要な観測の取得を別々に確認する。
export function readObserved(row: SweepCaseResult, required: readonly string[]) {
  if (!row.ok) throw row.error ?? new Error('Run 失敗');
  for (const key of required) {
    if (!Object.hasOwn(row.values, key) || row.values[key] == null) {
      throw new Error(`観測なし: ${key}`);
    }
  }
  return row.values;
}
```

### 変数 1 つを扱う（`client.variable(ref)`）

`"ECU.variable"`（最初のドットで分割）または `{ peer, name }`（ECU 名にドットを含むとき）で指定します。

```ts
import { connect } from '@vehicle-sil/gui-client';

const client = await connect();
const slider = document.querySelector<HTMLInputElement>('#throttle')!;
const throttle = client.variable('Engine.engine.throttle');

// 購読単位でポーリング周期を任意指定できる（20..60_000 ms）
const stop = throttle.subscribe(
  (view) => {
    slider.value = String(view.value ?? 0);
    slider.disabled = !view.can_write;
    slider.title = view.why?.message ?? view.note ?? '';
  },
  { periodMs: 20 },
);

// 1 回の呼び出しで段階 1〜4 を完了させる書き込み
const result = await throttle.write(40);
console.log(result.applied_at_ms, result.late);
stop();
```

`subscribe()` に渡る `view` は `VariableView` です。変数の定義 `info`（`VariableInfo | null` — `type`、`role`、`writable`、`builtin`、`description`、`enum` 等。未検出時は `null`）、`current_value`（現行 Run・現行 ECU 世代・現行 ECU 接続から確定した最新のライブ実測値。`0` や `false` を保持し未送信・送信中書込みを含めず、未接続・再起動/再接続後の再標本待ち・`0 ms` 初期保持・再開直後・`sample-provenance-v1` 未対応時は `null`）、`value`（直近に観測した履歴値。終了後や一時停止・未接続時の確認に利用）と統合済みの `display_value`（`pending -> sending -> queued -> 確定値`。書き込み中にカスタム入力欄が一瞬古い `value` に戻るのを防げます）、`text`、単位と範囲、読んだ時刻、`condition` / `stale` / `note` / `peer_connected` / `availability`、書き込めるか（書き込めないならその理由）を持ちます。一時停止点では `view.condition.kind === 'paused'` となり `view.stale` が `false` のまま非 null の `view.note`（`'the value at the paused time'`）が入るため、`view.note !== null` だけで古い値と判定せず `condition.kind`（`'live' || 'paused'`）を確認してください。書き込み状態は、表示やバッジには 6 段階の文字列 `view.write_phase`（`'idle' | 'sending' | 'queued' | 'applied' | 'not-applied' | 'unknown'`）を使い、詳細が必要な場合は構造化オブジェクト `view.write_status`（`WriteStatus`: `{ kind, seq?, value?, at_ms?, code?, message? }`）を参照してください。実行の全 participant と変数一覧を列挙するときは `front.peers`（または `@vehicle-sil/gui-client/low` の `getLowClient(front).variables.state`）を読みます。

**4 段階書き込み API（`enqueue()` + `applied()` / `write()`）**:

- **`enqueue(value, options?): Promise<QueuedWrite>`**: 段階 1 + 2 を完了します。GUI サーバーが検証・FIFO `seq` 発番し、ランチャー Control Server の `WAIT_FOR_QUEUED` で ECU キュー到達（または即時確定）を確認してから解決します。拒否または即時終端失敗（`invalid`、`busy`、`late`、`rejected`、`cancelled` 等）はその場で `ActionError` で reject します。`rejected` と `cancelled` では `applied_writes === 0` が明示されたときのみ `ActionError.outcome` が `'refused'`（`phase: 'not-applied'`）になり、`applied_writes` が `null`（不明）または正の整数（部分反映）のときは `'unknown'` になります（`'not-applied'` に丸めません）。
- **`queued.applied(waitOptions?): Promise<WriteResult>`**: 段階 3 + 4 を完了します。ECU がステップで反映すると `{ run_id, seq, peer, name, value, applied_at_ms, late }` で解決し、失敗時は `ActionError` で reject します。仮想時間が進まず静止した一時停止中（stationary paused）は、`{ allowPausedWait: true }` を渡さない限り即座に `ActionError('run-paused', ..., 'refused')` で reject します。
- **`write(value, options?): Promise<WriteResult>`**: 1 つの実時間 `timeoutMs` 予算のもとで `enqueue()` と `applied()` を連続実行します。静止した一時停止中は `{ allowPausedWait: true }` を渡さない限り HTTP を送らず即座に `ActionError('run-paused', ..., 'refused')` で reject します。一時停止中にステップ実行して反映させるときは `enqueue()` → `step()` / `runUntil()` → `applied()` の順で使い（下のレシピ 3）、別主体が時間を進めるのを待つときだけ `{ allowPausedWait: true }` を渡してください。
- **`VariableView.write_status`（`WriteStatus`）のキュー待ち値**: 一時停止中など次のステップ前に ECU キューへ入った書き込みは `view.write_status` が `{ kind: 'queued', seq, value }`（`value: WriteValue | null`）になるため、一時停止中のテスト UI でクライアント側の自前キューを持たずに `VariableView` や `front.variables()` から予約値をそのまま表示できます。
- **`Front` の原子的な複数変数書き込み（`enqueueVariables` / `writeVariables`）**: `front.enqueueVariables(writes, options?): Promise<FrontQueuedOperation>` と `front.writeVariables(writes, options?): Promise<OperationView>` はフラットな `'Peer.variable'` マップ（`FlatVariableWrites`、例: `{ 'Engine.e.throttle': 50, 'Brake.b.pedal': 0 }`）のみを受け付け、ネストしたオブジェクト・配列・プロトタイプ汚染キー（`__proto__`、`constructor`、`prototype`）は `status.problem` を汚さず即座に `ActionError('invalid-argument', ..., 'refused')` で拒否します。
- **`FrontWriteOptions` と `FrontWriteAppliedOptions`**: `FrontWriteOptions` は `{ target?, atMs?, late?: 'reject' | 'apply', timeoutMs?, keepalive?, signal? }` を受け付け、`FrontWriteAppliedOptions`（`write()` / `writeVariables()` 用）はさらに `allowPausedWait?: boolean` を受け付けます（`queued.applied(options?)` は `WriteAppliedWaitOptions`: `{ timeoutMs?, allowPausedWait?, signal? }`）。未知のキーは即座に `ActionError('unknown-field', ..., 'refused')` で拒否されます。
- **単一実時間予算と静止一時停止の即時拒否（`timeoutMs`、`allowPausedWait`）**: 既定 `WRITE_TIMEOUT_MS`（10,000 ms）。`0` より大きい有限の数値である必要があります（`Infinity` は `invalid-argument` で拒否されます）。高水準 `Front` の書き込み（`write()`、`writeVariables()`、`queued.applied()`）では、`timeoutMs` は enqueue と apply を通した単一の実時間締切として機能し、WS 切断時は進行中の操作を即座に `ActionError('disconnected', ..., 'unknown')`（判明済み `operation` を保持）で終端させ、静止した一時停止中は `{ allowPausedWait: true }` が無い限り即座に `'run-paused'` で拒否します（`allowPausedWait: true` 指定時も実時間 `timeoutMs` と WS 切断で必ず終了します）。低水準 `client.variables` は引き続き仮想時間連動の一時停止待機を維持します（[docs/ja/gui-client-low-level.md](../../docs/ja/gui-client-low-level.md)）。
- **ポーリング周期と責務境界**: 最初の `subscribe()` で watch が始まり、最後の解除で止まります（`close()` はありません）。`{ periodMs }` を渡すと購読中のみ最短周期へ昇格し、解除で元の周期へ戻ります。`batchMs` を省略した接続では、WebSocket バッチ間隔も有効な watch の最短周期（最小 `20` ms）へ自動追従し、watch 終了で `100` ms に戻ります。`watchPeriodMs` / `periodMs` を `20` ms にするとライブ UI の応答性が上がりますが、最新値ポーリングは 20 ms 未満のパルスの捕捉を保証**しません**。ステップ精度の決定論的記録には `--timeline` または `Spy` を使ってください（[docs/ja/gui.md](../../docs/ja/gui.md#ライブポーリングと決定論的記録の使い分け) の「ライブポーリングと決定論的記録の使い分け」）。
- **`writeLatest(value, options?): void` と `bindRange(input, options?): () => void`**: `writeLatest()` は連続操作 UI 向けの単一スロット最新値書き込みです（`{ target?, atMs?, late?, signal? }`）。戻り値は `void` で、`signal?.aborted`、書き込み不可状態（オフライン・切断・クローズ・拒否・非互換）、対象 Run 不在時に `options.target` を省略した場合（`front.status.get().target === null`）、`options.target` が現在の Run と一致しない場合、変数がブロック中（`view.block !== null`）または peer 識別子が無い場合は送信せず無音で無視されます（明示的に `{ target: null }` を渡すと同期的に `ActionError('invalid-argument', ..., 'refused')` をスローします）。呼び出し直後に送信済み・反映済みと表示せず、`view.write_phase`（および `view.write_status`・`view.problem`）を購読して状態を表示してください。連続スライダー（`<input type="range">`）では `input`/`change` を手書きせず、`front.createManualInputs()` と組み合わせた `variable.bindRange(input, { signal?, periodMs?, commitOn?, onInput?, manual? })` を推奨します（ドラッグ中の `min`/`max`/`step`/`value` 上書き防止、操作中の Run/peer 世代固定、末尾 `change` での二重送信防止を行います）。
- **保持入力と再入注意**: `pagehide` からの解除書き込みには `{ keepalive: true }` を渡し、`subscribe()` コールバック内で無防備な再入書き込みを行わないでください（[docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#保持入力切断復帰バス観測) の「保持入力・切断復帰・バス観測」）。

### 外部接続と構成ファイルのテキスト編集

- **外部バス接続**: 選択 UI を開くときに `await client.connections({ network })` を呼び（サーバー側ホストでブリッジを起動して一覧取得）、`await client.check({ connect: { ETH_EXT: target }, time_policy: 'free' })` で事前照合し、`client.run.start(intent)` で開始、`client.outside` でブリッジ状態を監視します。
- **構成テキスト編集**: `await client.readConfig({ file })` で保存済みテキストと SHA-256 `stamp` を取得し、`await client.check({ variant }, { file, text })` で ECU を起動せずに未保存編集を検証、`await client.describeAgain({ file, variant })` で再ビルド後の `--describe` を更新し、`await client.saveConfig({ file, text, stamp })` で原子的に保存します。

### 再利用可能なビュー補助関数・カスタムパネル・タイムライン解析

- **起動条件と目標速度**。`const speed = front.createSpeedPreference()` で目標速度を保持し、`const draft = front.createLaunchDraft({ preferredSpeed: speed.preferred })` に渡します。操作盤の設定欄は `draft.get().canEdit` に従います。起動には `draft.start()`、リセットには `draft.resetRun(target)` を使います。リセットは対象の条件を照合してから停止し、同じ登録を条件に新しく起動します。開始時一時停止と目標速度は操作時の設定を使います。静的シナリオと開始時一時停止の併用は拒否されます。
- **複数変数の同期グループ（`front.variables(refs, { periodMs? })`）**: 名前付きマップで指定した `"ECU.variable"` 文字列や `{ peer, name }` 参照群を**1 本**の内部 watch 購読にまとめる遅延・参照カウント型 `Readable<VariableGroupSnapshot<M>>` を返します（購読されるまでサーバー watch を開きません）。`{ immediate?, signal? }` 付きで購読すると、1 回の `values` フレームごとに `{ run, run_id, sim_ms, paused, values, views }`（ライブ書き込み状態と一致する一時停止点を含む）で `listener(snapshot)` を 1 回だけ呼び出し、変数間の描画ティアリングやコールバック順依存を防ぎます。
- **ライブ波形（`@vehicle-sil/gui-client/ui` の `createWaveforms`、`toWaveformSegments`）**: `createWaveforms(frontOrClient, options?)` は `Front` と `GuiClient` のどちらでも受け取り、選択順でリングバッファー履歴（`HistoryPoint[]`、既定 600 点/信号）を保持します。`waves.setSignals(refs)` には `"ECU.variable"` 文字列または `{ peer, name }` の `VariableRef` を渡せます。クライアントは ECU 停止/再起動・世代交代・非アクティブ区間・WebSocket 再同期に伴う連続性の区切りを上流の `HistoryPoint`（`gapBefore?: true`、`gapKind?: WaveformGapKind`。`WaveformGapKind` は `'peer-change' | 'peer-disconnected' | 'resync' | 'unavailable'`）へ自動記録し、Pause・Step・Resume は連続のまま保ちます。自前のギャップ追跡を持たずに `toWaveformSegments(points, { fromMs?, toMs?, booleanAsNumber? }?)` へ渡すことで、`gapBefore`・`null`・非有限値・非単調時刻をまたがずに仮想時刻（`sampleMs`）の連続区間へ分割できます（壁時計 `Date.now()` / `performance.now()` は使わず、1 点のみの区間は点として描画してください）。`createWaveforms` は実行切替で初期化される画面表示用の直近バッファ（ポーリング周期依存）であり永続記録とは別です。実行後の全ステップ記録が必要な場合は `run.start({ record: [...] })` を指定して `front.timeline()` を取得してください。
- **型付き変数エディター（`@vehicle-sil/gui-client/ui` の `createVariableEditor`）**: `createVariableEditor(front, ref, { periodMs?, visible? }?)` は `"ECU.variable"` または `{ peer, name }` に型付きエディターを接続し、数値・真偽値・列挙値の書き込みを `VariableInfo` に照らして検証します（`visible` の既定値は `false`。`editor.setVisible(true)` または `{ visible: true }` で購読を開始し、終了時に `editor.close()` を呼びます）。
- **モーメンタリ操作（`@vehicle-sil/gui-client/ui` の `createMomentary`、`bindMomentary`）**: `createMomentary(front, ref, { on?, off?, allowWhilePaused?, periodMs?, onError? }?)` は DOM 非依存の `MomentaryControl`（`state`、`press(source?)`、`release(source?, { keepalive? }?)`、`releaseAll({ keepalive? }?)`、`close()`）を提供し、複数入力ソースの参照カウント、対象 Run 固定の `VariableBinder` 統合直列化書き込み（最終解除を一度記録し `off` 受付完了まで再押下を拒否、切断や不明な `on` 後の自動補償 `off` を廃止して `state.release_unconfirmed: true` で明示）、一時停止・終了時の安全解放、および対象・複合排他を検証する `pagehide` の `keepalive: true` 解放を行います。ブラウザでは `bindMomentary(control, element, { activeClass?, syncDisabled?, releaseOnPageExit?, pointerCapture?, keys?, keyTarget?, shouldHandleKey? }?)` がポインターキャプチャ、キーボード操作、`blur` / `visibilitychange` / `pagehide`、`active` / `disabled` 同期を配線し、冪等な `unbind()` 関数を返します（下のレシピ 6）。
- **Run 対象アクションボタン（`@vehicle-sil/gui-client/ui` の `bindActionButton`）**: `bindActionButton(front, button, { scope?, peer?, isValid?, signal?, onCommit, onError? })` は `<vsil-run-controls>` / `<vsil-time-controls>` と同一のジェスチャ固定コアを共用し、押下開始（`pointerdown` / `keydown` / 関連 `<label>`）から確定まで `(instance, run_id)`（`scope: 'run'` では接続エポック、`scope: 'point'` では一時停止点、`peer` 指定時は `{ incarnation, connection_id }` も含む）を固定し、キー長押し連打を抑止し、`unbind()` や `signal` 中断時に全リスナーを解放します。同一 Run への停止を切断・再接続越しに維持するには `scope: 'same-run'`、一時停止中の Step / Resume には `scope: 'point'` を使います（`onCommit` には `manual.step(ms, pin)` / `manual.resume(pin)` へそのまま渡せる `ActionButtonPin` が渡されます）。`bindActionButton` は Run 存在時（`pin.target !== null`）の操作専用であり、待機状態の Start Run ボタンには使用できません。また `<form>` 内のボタンではネイティブ送信を抑止するため `type="button"` の指定が必須です。
- **数値入力バインダー（`@vehicle-sil/gui-client/ui` の `bindNumberInput`）**: `bindNumberInput(front, ref, { input, form?, submit?, manual?, min?, max?, step?, periodMs?, syncDisabled?, syncBounds?, signal?, onInvalid?, onError?, onCommit? })` は `<vsil-number>` と同一の内部コアを共用し、編集中ドラフト保持、全角数値正規化と範囲・整数検証、`<form>` 確定（Enter / blur / change による二重送信を防ぎつつ意図的な同値再操作を許容）、Enter 長押し抑止、IME 変換中ガード、Run 境界・一時停止エポック変更時のドラフト破棄（復元値への後続打鍵連結を防止）、および `ManualInputs` 連携（`manual.stage()` + `variable.enqueue()` により `pendingTarget` / `discardPending` を維持し、実行中書き込み失敗を `onError` へ通知）を行います。全角正規化と安全整数検証を安定させるため `<input type="text" inputmode="decimal">` の使用を推奨します。
- **シナリオケース・パラメーター補助関数（`@vehicle-sil/gui-client/ui`）**: `checkSelectionGuidance(check)`、`caseOptionsFor(scenario, variant)`、`buildScenarioParamRows(scenario, overrides, drafts)`、`parseScenarioParamText(raw, control, type, resolvedValue)`、`controlKindFor(...)`、`coerceSelectParamValue(...)`、`normalizeProvenance(...)`、`formatParamValue(...)`、`isParamRecord(...)`（および型 `SelectionGuidance`、`CaseOption`、`ParamControlKind`、`ParamInvalidReason`、`ParamProvenance`、`ParamRow`、`ScenarioParamParseResult`）により、`CheckResult` から型付きパラメーター上書き UI やケース選択 UI を直接構築できます。JavaScript の安全整数範囲（`[-9007199254740991, 9007199254740991]`）外の整数リテラルは暗黙に丸めたり文字列へフォールバックせず無効として拒否します。
- **バス別ゲート補助関数（`@vehicle-sil/gui-client/ui`）**: `ECU_CONNECTED_VARIABLE`、`ECU_BUS_PREFIX`、`BUS_GATE_MODES`、`busGateVariableName(network, axis)`、`parseBusGateVariable(name)`（`ecu.bus.` より後ろで `lastIndexOf('.')` を使うためドットを含む `<net>` 名も正しく解析）、`isBusGateVariableName(name)`、`discoverPeerBusGates(peers)`、`discoverBusGateNetworks(peers, filter?)`、`computeBusGateState(ecuConnected, busConnected, busTx, busRx)`、`busGateWritesForMode(network, targetMode)`、`createBusGates(front, options?)`（および型 `BusGateAxis`、`BusGateTargetMode`、`BusGateMode`、`ParsedBusGateVariable`、`BusGateNetwork`、`PeerBusGates`、`BusGateState`、`BusGateFilter`、`BusGatesController`、`BusGatesOptions`、`BusGatesSnapshot`、`BusGateRowState`、`BusGateTargetPin`、`BusGateSelectOptions`、`BusGateBindButtonOptions`、`BusGateWriteQueued`、`BusGateWriteOutcome`）により、ECU ごと・バスごとの方向別ゲート（`ecu.bus.<net>.{connected,tx,rx}`）を発見し、1 回の原子的な複数変数 `POST /api/write` バッチで切り替えられます:
  - `'rx-cut'`（`{ connected: true, tx: true, rx: false }`、ラベル `Cut RX (TX safe)`）は、`TX` を有効に保ったまま受信フレームだけを遮断するため、受信タイムアウト試験で送信側の `TxConfirmation` メールボックス詰まりを防げます。ほかのモードは `'connected'`（`connected=true, tx=true, rx=true`）、`'tx-cut'`（`connected=true, tx=false, rx=true`）、`'disconnected'`（`connected=false, tx=true, rx=true`）です。
  - `computeBusGateState()` は 3 値の `effectiveTx` / `effectiveRx` を計算し、親ゲート `ecu.connected === false` で全バスが遮断されている間は `overriddenByEcu: true` を設定する一方、`mode` には配下の `ecu.bus.<net>.*` の設定をそのまま残すため、UI 側でバス設定を隠さずに親による上書き警告を出せます。
  - `createBusGates(front, { peer?, network?, gates?, periodMs?, visible?, onWriteQueued?, onWriteResult? })` は `<vsil-bus-gates>` や独自画面が共用するコントローラであり、表示切替・終了・再接続に連動する購読管理（`setVisible()`、`setGates()`、`close()`）、Run・接続・ECU 世代（同一バッチ往復を含む）の対象固定（`captureTarget()` / `isTargetCurrent()`）、`WriteBlock` 評価、重複送信抑止、3 項目一括送信（`selectMode()`）、Pause 中にタイムアウトせず待機し `applied` / `not-applied` / `unknown` を区別する受動完了追跡、およびジェスチャ固定 `<button>` 結線（`bindButton(button, { peer, network, mode, isValid?, onCommit?, onError?, signal?, root? })`）を提供します。同一 `<button>` への再バインド時は既存バインドを自動解除してから差し替え、`close()` で全ボタンを自動解除し、`close()` / `front.close()` 済みまたは中断済み `signal` では例外を投げず no-op の解除関数を返します。
- **個別 peer 起動・停止 UI 補助（`@vehicle-sil/gui-client/ui` の `createPeerOpTracker`、`createPeerControlView`、`parseExplicitInitialInputs`）**: `createPeerOpTracker(front)` は peer ごとに一時的な 1 スロット操作状態（`get(peer)`、`isBusy(peer)`、`subscribe(listener)`、`start(peer, target, options?)`、`stop(peer, target, peerTarget, options?)`、`clearProblem(peer?)`、`close()`）を管理し、HTTP 通信中の重複操作抑止、`refused` / `unknown` を区別した `PeerOpProblem`、Run 切替・終了・`close()` での自動クリア、世代交代時の古い停止エラー撤回を行います。`createPeerControlView(front, { tracker?, filterPeer? })` はリンク・Run・シナリオ・変数準備状態・ランチャー起動途中・`session.check`/制御リンクによる対象判定・待機 ECU・トラッカー状態を統合した構造重複排除済みの操作可否ビュー（`state: Readable<PeerControlSnapshot>`・行ごとの単調 `launchEpoch`）に加え、押下開始時の対象固定と実行時照合を表示から分離する `captureAction(peer)` / `isActionCurrent(pin)`（世代交代・Run 切替・同一 WS `hello` 再同期・同一バッチの一過性 `started`/`joined` 遷移の誤操作防止）、実行直前に `isActionCurrent(pin)` を再検証して Start/Stop を送る `executeAction(pin, startOptions?)`、`clearProblem(peer?)`、およびジェスチャ固定 `<button>` 結線 `bindButton(button, { peer, startOptions?, isValid?, onCommit?, onResult?, onError?, signal?, root? })`（`PeerControlBindButtonOptions`、結果通知 `PeerActionOutcome`）を提供します。`options.tracker` を省略すると内部所有の `PeerOpTracker` を自動生成して `view.close()` 時に破棄し、共有 `tracker` を渡した場合は所有権を呼び出し側に残します（`view.close()` は共有 `tracker` を閉じません）。`startOptions` には静的な `PeerStartOptions` または確定時評価のコールバック（`null` を返すと 0 HTTP で中止。コールバック後に生存・無効状態・`isValid` を再検証）を渡せます。同一 `<button>` への再バインドは既存バインドを自動置換し、`view.close()` は紐づく全ボタンを自動解除し、`onResult`/`onError` の例外はクライアントのエラー受け口へ隔離されます。サーバー専有の動的拒否（固定シナリオ引継ぎ後の `run-not-eligible`/`unsupported-run`、`t=0` 保持中や初期 ECU 未合流時の `not-running`、`address-conflict`、`ineligible-peer`、`unknown-participant`、`target-not-running`、`step-in-progress`、`launcher-unsupported`、イベント到着前・待機上限の `peer-op-busy`、`admin-required`、`unknown` 結果）は事前予測対象外であり引き続き `op.problem` や `onResult` で扱います。`parseExplicitInitialInputs(rawText)` は改行またはカンマ区切りの `"var=value"` 文字列を `{ ok: true, inputs }`（真偽値・有限数値は型変換、その他はサーバー側 enum 検証用に文字列のまま保持）または `{ ok: false, message }` へ変換します。

```ts
import { connect } from '@vehicle-sil/gui-client';
import { createBusGates, createPeerControlView } from '@vehicle-sil/gui-client/ui';

const front = await connect();
const peerBtn = document.querySelector<HTMLButtonElement>('#peer-engine')!;
const rxCutBtn = document.querySelector<HTMLButtonElement>('#can1-rx-cut')!;

// `tracker` を省略すると `PeerControlView` が内部の `PeerOpTracker` を所有・自動破棄する。
const peerView = createPeerControlView(front);
const busGates = createBusGates(front);

const unbindPeer = peerView.bindButton(peerBtn, {
  peer: 'Engine',
  startOptions: () => ({ keepInputs: 'all' }),
  onResult: (outcome) => {
    if (!outcome.ok) console.error(outcome.peer, outcome.error.code, outcome.error.outcome);
  },
});
const unbindBus = busGates.bindButton(rxCutBtn, {
  peer: 'Engine',
  network: 'CAN1',
  mode: 'rx-cut',
});

// 個別解除のほか、`close()` だけで各コントローラに結線した全ボタンも自動解除される。
unbindPeer();
unbindBus();
peerView.close();
busGates.close();
```

- **Vector XL 直結診断コントローラ（`@vehicle-sil/gui-client/ui` の `createDirectDiagnostics`）**: `createDirectDiagnostics(front, { open?, signal? })` は定期ポーリングや WebSocket 拡張を追加せず、`front.direct` 上でオンデマンド状態管理（`setOpen()`、`load()`、`refresh()`、`prepare()`、`cancel()`、`start()`、`stopAll({ includeRun?, plan? })`、`close()`）を提供します。状態取得はパネル表示時・操作完了時（`start()` / `stopAll()`）・手動更新時（`load()` / `refresh()`）・表示中の再接続時のみ行われるため、別画面操作や外部終了は次の更新または操作時に反映されます（古い対象を `stopAll()` に渡した場合は自動再試行せずサーバー `409 selection-stale` で拒否されます）。一回限りの準備は `start()` 時に同期消費され、順序逆転・古い応答は破棄され、`stopAll()` は停止要求受理（`request`）とプロセス/チャネル回収完了（`release`・`allDirectReleased`）を厳密に区別し、通常 Run 終了後も直結対象は継続します。
- **未登録診断 peer（`@vehicle-sil/gui-client/low` の `diagnosticPeers`）**: `diagnosticPeers(getLowClient(front), pin)`（`Front` ではなく低水準 `GuiClient` が必要）は `POST api/runs/{run_id}/peers/{definitions,prepare,attach,stop}` を呼び出す `{ definitions(), prepare(def), attach(selection_id, assignments), stop(target) }` を返します。`pin`（`RunInputPin`）は同一クライアントの `front.createRunInputLifetime().capture()`（または `manual.capture()`）で取得してください（素の `{ target, ready }` オブジェクトには内部の origin シンボルが無く `Error('Run changed')` で拒否されます）。`stop(target)` には `RunTarget` ではなく `attach()` が返す `DiagnosticTarget`（`{ peer, connection_id, incarnation }`）を渡します。呼び出しは元の Run・`ready` 状態・接続エポックに固定され、変更や再接続時は再照準・再試行せずに `Error('Run changed')` で拒否します。
- **カスタムダッシュボードパネル（`@vehicle-sil/gui-client/panel`、`definePanel`、`mountPanel`、`PanelVariableHandle`、`/vsil/panel.d.ts`）**: `gui/web` が `panels/*.js` から読み込むカスタムパネル要素には `{ front: Front, options: Options, variables: readonly VariableRef[] }`（`DashboardPanelProps`）が渡されます。`definePanel(tag, impl)`（または `mountPanel(host, impl)`）で登録するとモジュール再読込時に `customElements.get(tag)` が定義済みでも `NotSupportedError` にならず安全に差し替えられ、`PanelVariableHandle`（`get()` スナップショットの `enum_label`・`display_enum_label`・`items`・`write_phase`・`can_write`・`problem`、`subscribe(fn, { periodMs?, immediate?, signal? })`、`writeLatest()`、`enqueue()`、`write()`、`bindRange()`）で変数を扱えます。ゼロビルドのパネルは `/vsil/vehicle-sil-gui-panel.mjs` から `definePanel` を import し、`/vsil/panel.d.ts` をエディター型補完に利用できます。
- **ヘッドレス・タイムライン解析とオフライン比較（`@vehicle-sil/gui-client/timeline`）**: `@vehicle-sil/gui-client/timeline` を import すると DOM がある環境では `<vehicle-sil-timeline>` を定義しつつ、DOM のない Node.js でも動く純粋関数 `readTimeline`、`buildModel`、`modelMetadata`、`valueAt`、`diffTimelines`、`earliestDivergenceMs`、`isWallClockVariable`、`decodeJ1939Id`、`filterCanFrames`、`filterEcuEvents`、`TIMELINE_MESSAGES`（および `TimelineDocument`、`TimelineModel`、`TimelineVariable`、`TimelineCanFrame`、`TimelineEcuEvent`、`TimelineDiffOptions`、`TimelineDiffResult`、`TimelineScenarioFailureDiff`、`TimelineStepDiff`、`TimelineStepConditionDiff`、`TimelineStepWriteDiff`、`TimelineStepCanEvidenceDiff`、`TimelineStepCanSignalDiff`、`WALL_CLOCK_VARIABLES`、`VehicleSilTimelineElement` 等の型）を名前付きで公開します。`diffTimelines(before, after, options?)` は Python の `diff_timelines()` と同等の規則で 2 本のタイムライン（JSON 文字列またはパース済みオブジェクト、形式 2・3 対応）を比較し（`{ atol?, rtol?, variables?, participants?, excludeWallClock?, maxVariables?, maxEvents?, maxCan?, maxFaults? }`）、系列比較では既定（`excludeWallClock: true`）で `<Participant>.peer.speed` と `<Participant>.peer.app_time_max_us`（`isWallClockVariable(fullName)` で判定）を除外します。さらに `variables.items[]` には比較終端 `commonEndMs` 時点の `finalBefore` / `finalAfter` と区別して `[0, commonEndMs]` 内の最終観測値・時刻（`lastBefore` / `lastBeforeMs`、`lastAfter` / `lastAfterMs`）を返し、`variables`・`participants`・`excludeWallClock` フィルタにかかわらず、ステップ外のシナリオ失敗（`scenarioFailureDiff`）および各ステップの記録済み判定根拠（`stepDiffs[]` の `beforeKind`、`beforeText` / `afterText`、`conditionDiffs`、`writeDiffs`、`beforeFailureWrite` / `afterFailureWrite` と変数名、`canEvidenceDiff` と `signalDiffs`）を比較します。`atol`/`rtol` は観測値・仮想時刻・書き込み値のみに適用し、期待条件・識別子・件数・状態・デコード済み CAN 信号文字列は厳密比較します（`boolean` と `number` を区別し、`-0` を `0` に正規化し、`writes[].point` と `can_evidence.{seq, first_seq, last_seq}` は比較対象外。安全整数範囲 `-(2^53 - 1) .. (2^53 - 1)` で Python・TypeScript 完全一致）。`earliestDivergenceMs(diff, options?)` は変数系列・変更されたステップ判定根拠・ステップ外失敗・Fault・イベント・インライン CAN 差分を横断して最初期の有限非負仮想時刻（ms）を返します（`diff.identical === true` のとき、または記録終端差や追加/削除変数など時刻付き乖離がないときは `null`）。`<vehicle-sil-timeline>` では `compareSrc` / `compare-src`、`compareData`、`compareFileName` / `compare-file-name`、`divergenceAt` / `divergence-at`（読み取り専用ゲッター `loadedTimeline` / `loadedCompareTimeline`、および `compareload` / `compareerror` イベント）による基準比較表示に対応し、`compact="false"` を指定するとコンパクト表示を無効化して属性を除去し（`compact = false` と同等）、`lang`（`'en' | 'ja'` または `messages` の言語キー）は HTML 属性と JS プロパティの両方で指定できます。`<vehicle-sil-timeline>` 内の CAN フレームドロワーは **Raw CAN** と **J1939 フレーム**（`mode: 'j1939'`、1 フレーム＝1 行）を切り替えられ、J1939 TP フレーム（`0xEC00` / `0xEB00`）が含まれる場合は生のフレーム単位表示であることを示す 1 行バナーを表示します。
- **CAN 照会・スクロールバック・J1939 再構成・行デコードキャッシュ（`@vehicle-sil/gui-client/can`）**: `getLowClient(front)`（`getCanSummary`、`queryCanFrames`、`getCanBuckets`、`getCanLatest`、`queryCanJ1939Messages`、`getCanJ1939MessageDetail`）でライブ `CanRingLog` または保持されている `.canlog` 履歴（C++ で再構成された J1939 単一フレーム / BAM / RTS/CTS メッセージおよび構成フレーム詳細を含む）を HTTP 照会でき、`createCanQueryController(front, options?)`（`MAX_WINDOW_ROWS` = `4_000`、`DEFAULT_CAN_QUERY_PAGE_SIZE`、`DEFAULT_CAN_SCAN_LIMIT_CHUNKS`、`DEFAULT_CAN_BUCKET_COUNT`）でウィンドウ表示・ページング・ID 別最新値・J1939 再構成ページングを管理できます。`CanQueryState` は対称な J1939 スクロールバック状態 `j1939Mode`（`'live' | 'scrollback'`）と、`silent: true` ライブ更新中も `true` になる `j1939Refreshing`（完了・エラー・`cancelJ1939()`・`returnToLive()` で解除）を公開します。またライブ実行の開始直後に `refreshSummary()` が 0 フレームのライブ要約を受け取った場合は、`summaryFormat` と `networkSummaries` を更新しつつ `state().retention` を `null` のまま保つため、ライブ WS フレーム数が `0` で隠されることがありません（記録終了済みの 0 フレーム要約は `retention` に反映され、順序逆転した古い応答は無視されます）。ライブテール側も `MAX_CLIENT_CAN_FRAMES`（`4_000`）件で上限管理され、`createLazyCanFrame`、`decodeJ1939Cached`、`formatCanIdHexCached`（`J1939_DECODE_CACHE_CAPACITY` = `2_048`）に加え、正規の 3 規則 16 進前方一致マッチャー `matchesRawCanId(id, extended, query)` と `matchesJ1939Pgn(pgn, pgnHex, query)` を利用できます。REST のインライン行デコード要約（`?decode=summary`）と WebSocket ライブテールの一括デコード（`POST api/can-codecs/decode-batch`）を `/can` と同じリビジョン管理付き有界 LRU キャッシュへ統合するには、`createCanRowDecodeCache(options?: { maxEntries?: number; onError?: (error: unknown) => void }): CanRowDecodeCache`（`DEFAULT_DECODE_CACHE_MAX_ENTRIES = 8_192`、`MAX_DECODE_BATCH_ITEMS = 500`）を使います。`cache.syncCodecs(list)` でコーデック世代を同期し、`cache.ingestFramesResponse(resp)` / `cache.ingestLatestResponse(resp)` / `cache.ingestJ1939Response(resp)` で REST 応答を取り込み、未キャッシュ行を `await cache.ensureBatch(candidates, front, { maxSignals? })` で解決して `cache.getFrame(frame)` / `cache.getJ1939Message(item)`（キー関数は `canFrameRowDecodeKey` / `j1939ItemRowDecodeKey`）で参照し、不要時に `cache.clear()` / `cache.dispose()` を呼びます。
- **CAN/J1939 ランタイム信号コーデック（`@vehicle-sil/gui-client/can` の `decodeCanBatch` と `@vehicle-sil/gui-client/low` の `GuiClient`）**: ネットワークごとの YAML/DBC/JSON シグナル定義は `getLowClient(front)` で管理し、一括デコードは `decodeCanBatch(front, ...)` を呼びます（全メソッドとも `CanRequestOptions` `{ signal?, timeoutMs? }` に対応）:
  - `listCanCodecs(network?, options?)`（`buildCanCodecsListPath(network?)` による `GET api/can-codecs`）は `CanCodecsListResponse`（`{ instance, available, reason, codec_revision?, networks, items, sync_warnings? }`）を返します。
  - `registerCanCodec(request, options?)`（`POST api/can-codecs/register`）は `--root` 相対の `{ network, file, format?, mode? }`（`CanCodecRegisterFileRequest`）またはアップロードした `{ network, filename, text, format?, mode? }`（`CanCodecRegisterTextRequest`）を受け付けます（`format` は `'yaml' | 'dbc' | 'json'`、`.dbc` の `mode` は `'auto' | 'raw' | 'j1939'`）。
  - `unregisterCanCodec(request, options?)`（`POST api/can-codecs/unregister`）は `{ id }`・`{ network }`・`{ all: true }` のいずれか 1 つを指定して `{ instance, codec_revision?, removed_ids }` を返します。
  - `decodeCanRow(request, options?)`（`POST api/can-codecs/decode`）は `{ kind: 'raw', network, can_id, extended, rtr?, data? }`（`CanCodecDecodeRawRequest`）または `{ kind: 'j1939', network, pgn, sa, da?, transport?, status?, expected_length?, data? }`（`CanCodecDecodeJ1939Request`）をデコードし、`CanCodecDecodeResponse`（`status`: `'decoded' | 'unmatched' | 'transfer_incomplete' | 'payload_too_short' | 'rtr_frame'`、`definition`、`signals[]`）を返します。
  - `decodeCanBatch(front, { items, max_signals? }, options?)`（`@vehicle-sil/gui-client/can`） / `getLowClient(front).decodeCanBatch({ items, max_signals? }, options?)`（`POST api/can-codecs/decode-batch`）は最大 `MAX_CAN_CODEC_DECODE_BATCH_ITEMS`（`2_000`）件の Raw CAN／再構成 J1939 行を入力順のまま 1 回のサーバーワーカー実行で一括デコードし、`CanCodecDecodeBatchResponse`（`{ codec_revision, items: (CanRowDecodeSummary | null)[] }`）を返します（`decodeCanBatch` は失敗時に `status.problem` を書き換えず `ActionError` で reject します）。
  - **64-bit 整数値の文字列精度保持**: `CanCodecDecodedSignal` の `raw`・`raw_min`・`raw_max` は常に厳密な 10 進 `string` として検証・返却され（JS `number` へ変換されません）、`2^53 - 1` を超える 64-bit 符号付き/符号なし信号でも精度を損ないません（16 進表記は `raw_hex`、物理値は `physical: number | null`）。
  - **構造化エラー補助関数**: `ServerProblem` と `ActionError` はサーバー応答の非 null `detail` を保持します。捕捉したエラー（`HttpError`、`ActionError`、`ServerProblem`、ワイヤー `{ error }` エンベロープ）を `extractCanCodecConflictDetail(error)`（`409 codec-conflict` → `conflicts[]` を含む `CanCodecConflictDetail`）、`extractCanCodecInvalidDetail(error)`（`422 invalid-codec` → DBC `multiplexing-unsupported` を含む `{ reason, filename, message_name, signal_name, line }`）、`isCanCodecUnavailableError(error)`（`503 codec-unavailable`）へ渡せます。
- **保存済み CAN ログの Vector ASC エクスポート（`@vehicle-sil/gui-client/can` の `exportCan`）**: 所有権検証済みの `.canlog` サイドカーを持つ完了済み実行に対して `exportCan(front, runId, request?, options?)`（`POST api/runs/{run_id}/can/exports`、エラーは `ActionError` へ変換。生の `HttpError` が必要な場合は `getLowClient(front).createCanExport(...)`）を呼ぶと、`.asc` ファイルを一時生成して `CanExportCreateResponse`（`{ instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report }`、3 軸 `CanExportReport`: `execution`・`source_gaps`・`conversion`）を返します。ブラウザの `<a download>` ストリーミングには `download_url` を、スクリプトからの Bearer 認証ダウンロードには `api_download_path`（`@vehicle-sil/gui-client/protocol` の `buildCanExportDownloadPath(runId, exportId)`）を使います。

## レシピ

### 操作画面ごとに入力をまとめる

`<vsil-*>` を使わない独自 HTML/CSS 画面では、操作盤ごとに 1 つの `front.createManualInputs()` を作り、`bindRange(slider, { manual })`・数値入力／プリセット・同じ `ManualInputs` の `step` と `resume` で共有します。通常入力・明示送信（`enqueue` / `applied`）・モーメンタリ（`createMomentary` / `bindMomentary`）の違いを並べて動かせる作例は [examples/gui_custom](../../examples/gui_custom/README.ja.md) にあります。

- 編集開始やボタン押下時に `begin…()` を呼び、返された関数を確定時に 1 回だけ呼びます。キャンセル時は捨て、画面を破棄するときは `close()` で解除します。
- 数値入力欄は `Enter` と `change` に二重の書込みを付けず、`<form>` の `submit`（`preventDefault()`）だけで確定すると二重送信を防ぎつつ `inputs.write(...)` で同値の意図的な再操作もできます。
- 接続を `front.close()` で閉じるのは専用の `Front` を作った所有者だけです。共有の `connect()` や借りた `session.front` は閉じないでください。
- 未接続時（`status.link !== 'online'`）は通常ボタンを無効化し、許可された **Stop** だけは `controls.stop.ok` かつ `status.target !== null` のときに `lifetime.isSameRun(pin)` で操作可能に保ちます。
- `view.problem` の型は `Reason | null`（`{ code, message }`。`.outcome` はありません）です。結果区分は `view.write_phase`（`'unknown'` / `'not-applied'`）と `ActionError.outcome`（`'refused'` | `'unknown'`）で確認します。**受付**（`enqueue()` / `queued`）、**適用**（`applied()` / `write()`）、**待機中断**（`unknown`）を分け、`inputs.write() === true` や HTTP 200 や実測値の一致だけで成功と断定しないでください。

```ts
import type { Front, RangeInputLike } from '@vehicle-sil/gui-client';

export function controls(front: Front, slider: RangeInputLike) {
  const inputs = front.createManualInputs();
  const lifetime = front.createRunInputLifetime();
  const throttle = 'Engine.engine.throttle';
  const unbindSlider = front.variable(throttle).bindRange(slider, { manual: inputs });
  return {
    beginEdit() {
      const pin = inputs.capture();
      return (value: number) => inputs.write(throttle, value, pin);
    },
    values: () => {
      const view = front.variable(throttle).get();
      return {
        measured: view.current_value,
        unsent: inputs.pending(throttle),
        writePhase: view.write_phase,
        problem: view.problem, // Reason | null ({ code, message }; no .outcome)
      };
    },
    beginStep() {
      const pin = inputs.capture();
      return () => inputs.step(10, pin);
    },
    beginResume() {
      const pin = inputs.capture();
      return () => inputs.resume(pin);
    },
    beginStop() {
      const pin = lifetime.capture();
      return async () => {
        // Stop remains permitted across WS disconnect when a known target exists.
        if (pin.target && lifetime.isSameRun(pin)) await front.run.stop({ target: pin.target });
      };
    },
    close() {
      unbindSlider();
      inputs.close();
      // Never call front.close() here when Front is shared or borrowed.
    },
  };
}
```

実行中の通常入力はそのまま送信します。一時停止中は `inputs.changes` を購読して未送信値を再描画します。実測値（現行接続の確定値は `view.current_value`、履歴値は `view.value` を使い、`display_value` は使わない）、未送信値（宛先は編集時に固定）、サーバー受付済みの適用待ち、および 0 ms の Step-0 初期パラメーター入力は別の状態として扱います。同じ画面の `inputs.step(ms)` と `inputs.resume()` は変更分を一括送信し、全対象の受付を確認してから進めます。適用は時間操作のあとに起こります（たとえば 10 ms の Step ではスロットル反映が先に見え、回転数の収束には後続の仮想時間が必要です）。

`inputs.pendingTarget(ref)`（`'none' | 'match' | 'mismatch' | 'unknown'`。`inputs.changes`・`front.status`・`front.peers` 更新時に再評価）は保留編集時に固定した ECU 世代・接続と現在観測中の peer 一覧を比較します（`'match'` は直近観測カタログ上の一致であり、後続の書込み受理や ECU 適用を保証しません）。`inputs.discardPending()` は同一 `ManualInputs` スコープ内の他 ECU の未送信編集も含めて、HTTP 送信や仮想時間進行を行わず（進行中・キュー済み・適用済みや別画面の操作にも影響せず）一括破棄します。

| 入力経路                                                                     | 一時停止中（Step 0 以降の通常 Pause）                                                                                                                                 | 実行中                                                                                                            | 送信タイミング                                                                                                                  |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 通常入力（`bindRange(input, { manual })`、`inputs.write(ref, value, pin?)`） | この `ManualInputs` スコープ内に保留する（編集時の書込み送信は 0 件。Step-0 の `parameter` 変数は即送信）                                                             | 最新値として即時送信する（`writeLatest`）                                                                         | **同じ** `ManualInputs` スコープの `inputs.step(ms, pin?)` または `inputs.resume(pin?)`（別画面の Step は保留を送らず破棄する） |
| 低水準ステージ（`inputs.stage(ref, value, pin?)`）                           | 保留して `'staged'`（または `'refused'`）を返す                                                                                                                       | 送信せず `'running'` を返す（即時入力経路を続ける呼び出し元向け）                                                 | 同じスコープの `inputs.step(ms, pin?)` または `inputs.resume(pin?)`                                                             |
| 明示送信（`variable.enqueue(value)` / `variable.write(value)`）              | `enqueue()` は ECU キューへ即時登録（次の仮想時間進行で適用）。`write()` は `{ allowPausedWait: true }` がなければ `ActionError('run-paused', ..., 'refused')` で拒否 | `enqueue()` は受付を確認、`write()` は ECU 適用まで待つ                                                           | 直接 API 呼び出し（`ManualInputs` のローカル保留をバイパス）                                                                    |
| モーメンタリ（`createMomentary` + `bindMomentary`）                          | 既定では `running -> paused` で解放（`{ allowWhilePaused: true }` で一時停止中の保持を許可）                                                                          | 押下中に `on`、離したとき・blur・非表示・ページ離脱時に `off` を書き込み、未確認時は `release_unconfirmed` を示す | 直列化 `enqueue()` 直接送信（`ManualInputs` をバイパス）                                                                        |

全体のライフサイクルは、`front.run.start({ start_paused: true }, { waitUntil: 'ready' })` から 1 画面につき 1 つの `ManualInputs`（[Angular の画面スコープサービス例](#angular) を参照）へつなぎ、`run.stepAndRead(...)` または `front.variables(...)` で観測し、`run.stop()` で停止、`front.run.start(...)` で再実行します。他の画面で時間が進む、切断する、Run が替わる、画面を破棄する、のいずれかで古い編集を破棄します。同じ停止位置で送信前（書込み送信 0 件）に拒否された場合は元の宛先を保ったまま保留を維持・復元します（永続的な拒否を解消したいときは `inputs.discardPending()` を呼びます）。一方、一度サーバーへ送信されて拒否された書込みは保留を復元せず、次の Step や Resume で自動反復しません。一部拒否や受付不明の場合は進行を中止し、自動再送しません。受付済みの変数は追跡を続け、次の進行で適用されることがあります。書込み受付後に Step / Resume が失敗したときは、`inputs.queuedFailure` が `{ op, error, timeOutcome }` を返し、`timeOutcome` でこの画面の時間コマンド自体が `'refused'`（他画面を含む時刻不変は保証しない）か `'unknown'` かを判別できます。再入力の前に操作結果と時刻を確認してください。瞬時押下、Step-0 パラメータ、明示的な `enqueue`・`write`・`front.time.step`・`stepAndRead` はこの保留処理を使いません。

### 1. 実行開始前に変数を発見する（`client.check()`）

`client.check()` は実行開始前に `vehicle_sil_launch check --json` を実行し、各 participant の `--describe` 変数メタデータ（`builtin` を含む: `ecu.connected`・`peer.*`・`j1939.*`・`can.*`・`lin.*`・`eth.*` 等の自動追加変数は `true`、ECU 宣言変数は `false`）を返します。

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // --no-auth のときは null
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const checked = await client.check();
  for (const participant of checked.participants) {
    const vars = participant.variables ?? [];
    const appVars = vars.filter((v) => !v.builtin);
    const builtinVars = vars.filter((v) => v.builtin);
    console.log(participant.name, {
      app: appVars.map((v) => `${v.name} (${v.type}, ${v.causality}, ${v.unit})`),
      builtin: builtinVars.map((v) => v.name),
    });
  }
} finally {
  client.close();
}
```

### 2. 新規 Run の実停止点を待つ

新規 Run の実際の初期停止点（`paused`・`holding`・`paused_at_ns === 0n`）と C++ 証明済みの初期変数カタログ（`initial.ready`）を確認してから操作するときは、`start_paused: true` と `waitUntil: 'ready'` を指定します。独自の `sleep()`・ポーリング・再試行は不要です（Step 0 前の値は `waiting` のままが正常な場合があります）。

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // --no-auth のときは null
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const run = await client.run.start(
    { start_paused: true },
    {
      waitUntil: 'ready',
      timeoutMs: 30_000,
    },
  );
  console.log(run.run_id, run.status.get().state);
  await run.stop();
} finally {
  client.close();
}
```

### 3. 一時停止中の決定論的書き込み（`enqueue()` -> `step()` / `runUntil()` -> `applied()`）

`enqueue()` は ECU キューへの到達（`WAIT_FOR_QUEUED`）まで待つため、`step()` や `runUntil()` の前に固定の `sleep()` や無限タイムアウトを書く必要はありません。

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // --no-auth のときは null
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const run = await client.run.start(
    { start_paused: true },
    {
      waitUntil: 'ready',
      timeoutMs: 30_000,
    },
  );
  try {
    const throttle = run.variable('Engine.engine.throttle');

    // 一時停止中に立ち上がり・立ち下がりをキューへ積む（sleep 不要）
    const rise = await throttle.enqueue(80, { atMs: 100 });
    const fall = await throttle.enqueue(20, { atMs: 250 });

    // 仮想時間を決定論的に進めて両方反映させる
    await run.time.runUntil(300);

    const [r1, r2] = await Promise.all([rise.applied(), fall.applied()]);
    console.log('applied at:', r1.applied_at_ms, r2.applied_at_ms);
  } finally {
    await run.stop().catch(() => undefined);
  }
} finally {
  client.close();
}
```

どこまで進めるか: `atMs` を付けた書き込みは、ECU のステップのうち `atMs` 以降に始まる最初のものの中で入り、`applied_at_ms` はそのステップの始まりの時刻です。`runUntil(T)` は、`T` に始まるステップが動いた後に `T`（時間の刻みの倍数に切り上げ）で止まります。そのため、最後の書き込みを入れるステップの始まりまでは進めます。ECU にその時刻のステップがあれば `atMs` そのもの、なければその次のステップです（ステップが 20 ms なら、`atMs: 250` は 260 で入ります）。ここでは `runUntil(300)` が両方の書き込みを含みます。目標が早すぎると書き込みの反映前に静止一時停止となるため、`{ allowPausedWait: true }` を渡さない限り `applied()` は即座に `'run-paused'` で reject します。

### 4. 手動操作の記録を再生して手動へ引き継ぐ（`recording()` + `end_ms` + `after_scenario: 'pause'`）

書き込みが反映された実行を終了した後に `client.recording()` を呼ぶと、終了仮想時刻のトップレベル `end_ms` が確定したシナリオ YAML（`vehicle_sil_scenario: 2`）が得られます（実行中に呼ぶと `end_ms` は省かれ、最後の `set` 手順で終了します）。その YAML を `client.saveScenario(...)` で設定ファイルの隣の `scenarios/` に保存し、`after_scenario: 'pause'` で再生すると、ECU を再起動せず同じ実行のまま手動操作へ引き継げます。

```ts
import { connect, until } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // --no-auth のときは null
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  // 1. 記録元の実行終了後、確定 end_ms 付きシナリオ YAML を取得する
  const rec = await client.recording();
  if (!rec?.yaml || rec.writes === 0) throw new Error('No applied writes recorded');
  console.log(`recorded ${rec.writes} writes, end_ms=${rec.end_ms}`);
  await client.saveScenario({ file: 'scenarios/recorded.yaml', text: rec.yaml, overwrite: true });

  // 2. サーバーの一覧から保存済みシナリオを取得し、一時停止引き継ぎ付きで再生する
  const list = await client.scenarios();
  const saved = list.find((s) => s.path.endsWith('recorded.yaml'));
  if (!saved) throw new Error('recorded.yaml not listed under scenarios/');

  await client.run.start({ scenario: saved.path, after_scenario: 'pause' });
  await until(client.scenario, (sc) => sc?.handed_over === true, { timeoutMs: 30_000 });
  console.log('handed over at ms:', client.scenario.get()?.over_at_ms);

  // 3. 同じ実行のまま書き込みと時間操作が解放される
  const q = await client.variable('Engine.engine.throttle').enqueue(0);
  await client.time.step(100);
  await q.applied();
} finally {
  await client.run.stop().catch(() => undefined);
  client.close();
}
```

### 5. ライブポーリング周期の調整と複数変数の同期購読（`front.variables()`、`periodMs`、`batchMs`）

既定の 100 ms ポーリング・100 ms バッチはバックグラウンド負荷を抑えます。`batchMs` を省略した接続（`--web` 画面での `await connect()` を含む）では、より短い周期（`{ periodMs: 20 }`）の watch を開くと WebSocket バッチ間隔も自動で短縮し、watch を閉じると 100 ms に戻ります。複数変数を 1 フレーム 1 スナップショットでティアリングなく受け取りつつ、変数スナップショットが変わる前の Run 状態遷移（`ended` -> 次の Run の `starting` 等）でも即座に表示を切り替えるには、**`client.variables(...)` と `client.status.subscribe()` の両方**を購読して、**初回サンプル待ち**・**実行中（live）**・**一時停止中（paused）**・**古い値（stale: ECU 切断時などのキャッシュ値）**・**終了済み Run の最終値**・**サンプルなし終了**・**次の Run** を区別します（`status.run_id` は内部形式を仮定しない不透明な文字列として扱い、連続する Run で先頭部分が一致し得るため先頭だけを切り詰めずフル ID で比較・表示してください）:

```ts
import '@vehicle-sil/gui-client/elements';
import type { VariableGroupSnapshot } from '@vehicle-sil/gui-client';

// batchMs を省略すると、下の watch が有効な間だけ自動で 20 ms バッチへ短縮される
const client = document.querySelector('vsil-session')!.front;

const SIGNALS = {
  speed: 'Engine.engine.speed',
  throttle: 'Engine.engine.throttle',
} as const;

let latestSnap: VariableGroupSnapshot<typeof SIGNALS> | null = null;
const seenRuns: string[] = [];
let lastLine = '';

function render(): void {
  if (!latestSnap) return;
  const status = client.status.get();
  const runId = status.run_id;
  if (runId !== null && seenRuns.at(-1) !== runId) {
    seenRuns.push(runId);
  }
  const isNextRun =
    seenRuns.length > 1 || (seenRuns.length >= 1 && status.run === 'starting' && runId === null);

  const { sim_ms, paused, values, views } = latestSnap;
  const speedView = views.speed;
  const condition = speedView.condition;
  const runLabel = runId ?? 'no-run'; // 不透明な run_id をそのまま表示する（先頭切り詰め不可）
  const speedText = speedView.text
    ? speedView.unit
      ? `${speedView.text} ${speedView.unit}`
      : speedView.text
    : '—';

  let line: string;
  if (status.run === 'starting' || status.run === 'waiting') {
    const label = isNextRun ? '次の Run: 初回サンプル待ち' : '初回サンプル待ち';
    line = `[${runLabel}] ${label}: —`;
  } else if (status.run === 'ended' || status.run === 'crashed' || condition.kind === 'ended') {
    if (speedView.text) {
      const label = status.run === 'crashed' ? 'クラッシュ直前の値' : '終了済み Run の最終値';
      line = `[${runLabel}] ${label}: ${speedText}`;
    } else {
      const label =
        status.run === 'crashed' ? 'クラッシュ（サンプルなし）' : '終了（サンプルなし）';
      line = `[${runLabel}] ${label}: —`;
    }
  } else if (condition.kind === 'waiting') {
    const label = isNextRun ? '次の Run: 初回サンプル待ち' : '初回サンプル待ち';
    line = `[${runLabel}] ${label}: —`;
  } else if (condition.kind === 'stale') {
    line = `[${runLabel}] 古い値 (${condition.why}) (${sim_ms ?? '—'} ms): ${speedText}`;
  } else if (condition.kind === 'paused' || (paused && Boolean(speedView.text))) {
    line = `[${runLabel}] 一時停止中 (${sim_ms ?? '—'} ms): ${speedText}`;
  } else if (condition.kind === 'live') {
    const label = isNextRun ? '実行中（次の Run）' : '実行中';
    line = `[${runLabel}] ${label} (${sim_ms ?? '—'} ms): ${speedText} (throttle=${String(values.throttle)})`;
  } else if (status.run === 'none') {
    line = `[${runLabel}] 未実行: —`;
  } else {
    line = `[${runLabel}] ${status.run} (${condition.kind}): —`;
  }

  if (line === lastLine) return;
  lastLine = line;
  console.log(line);
}

// client.variables() と client.status の両方を購読する（ended -> 次の Run の starting では
// 変数スナップショットが変わる前に client.status が先行して変化するため）
const group = client.variables(SIGNALS, { periodMs: 20 });
const stopWatch = group.subscribe(
  (snap) => {
    latestSnap = snap;
    render();
  },
  { immediate: true },
);
const stopStatus = client.status.subscribe(render);
const stop = (): void => {
  stopStatus();
  stopWatch();
};
// stop() を呼ぶと両方の購読が解除され、既定の 100 ms バッチへ自動的に戻る
```

### 6. モーメンタリ UI ボタン（`true -> false`）と `paused` / `running` 状態の扱い

モーメンタリ UI ボタンは、押下中に `on`（既定 `true`）、離したときに `off`（既定 `false`）を書き込みます。これを手書きで安全に実装すると落とし穴が多く、素早い連打で並行 `POST api/write` の順序が逆転して `true` が張り付く問題、ポインターキャプチャ無しでボタン外ドラッグしたときの `pointerup` 取りこぼし、タブ切替（`visibilitychange`）や `pagehide` での解放漏れ、`paused` 中に `await write(...)` を待って `applied()` が解決せずハングする問題などが起きます。次のどちらかの安全なパターンを選んでください。

- **`createMomentary()` + `bindMomentary()` を使う（ライブボタン・ペダル向け推奨）**: `enqueue()` を単一スロットで直列化して `on` による `off` 追い越しを防ぎ、複数入力ソース（ポインター＋キーボード）の参照カウント、ポインターキャプチャ、`blur` / `visibilitychange` / `pagehide`（`{ keepalive: true }`）および `running -> paused` 時のハングしない安全解放（一時停止中も操作したい場合は `{ allowWhilePaused: true }`）、オフライン解放や不明な `on` 後に自動補償 `off` を送らず `state.release_unconfirmed: true` として明示する処理を一括で扱います。
- **一時停止中に明示的にステップ送りする**: `enqueue(true)` -> `client.time.step(stepMs)` -> `applied()` の後に `enqueue(false)` -> `client.time.step(stepMs)` -> `applied()` を実行します（またはレシピ 3 のように `atMs` + `runUntil()` で両エッジを予約します）。

```ts
import { connect } from '@vehicle-sil/gui-client';
import { bindMomentary, createMomentary } from '@vehicle-sil/gui-client/ui';

const client = await connect();
const button = document.querySelector<HTMLButtonElement>('#horn')!;

// Option A: press-and-hold momentary control (pointer capture, keyboard, page-exit, serialization, paused release)
const hornControl = createMomentary(client, 'Cab.cab.horn', {
  // Custom values work for pedals/enums too, e.g. { on: 100, off: 0 }
  on: true,
  off: false,
  onError: (error) => console.error(error.code, error.message),
});
const unbind = bindMomentary(hornControl, button, {
  keys: ['Space'],
  activeClass: 'active',
});
// When unmounting: unbind(); hornControl.close();

// Option B: drive a momentary pulse explicitly while paused
const horn = client.variable('Cab.cab.horn');
async function pulseWhilePaused(stepMs: number): Promise<void> {
  const on = await horn.enqueue(true);
  await client.time.step(stepMs);
  await on.applied();

  const off = await horn.enqueue(false);
  await client.time.step(stepMs);
  await off.applied();
}
```

### 7. ライブおよび保持済み CAN・J1939 履歴の照会（`createCanQueryController`、`getLowClient`）

CAN 記録を有効にした実行（`record_can: true`。実行中は C++ `CanRingLog`、終了後は併設 `.canlog` サイドカーに保持）では、`@vehicle-sil/gui-client/can` の `createCanQueryController(front)` でライブ表示とスクロールバックを管理し、`exportCan(front, runId)` で Vector ASC を出力できます。単発の REST 履歴照会は `@vehicle-sil/gui-client/low` の `getLowClient(front)` から直接実行できます:

```ts
import { connect } from '@vehicle-sil/gui-client';
import { createCanQueryController, exportCan } from '@vehicle-sil/gui-client/can';
import { getLowClient } from '@vehicle-sil/gui-client/low';

const front = await connect();
const runId = front.status.get().run_id;
if (runId) {
  // ライブ CanRingLog または保持済み .canlog に対する単発 REST 履歴照会
  const low = getLowClient(front);
  const summary = await low.getCanSummary(runId);
  const page = await low.queryCanFrames(runId, { limit: 100 });
  const j1939 = await low.queryCanJ1939Messages(runId, { limit: 50 });
  const latest = await low.getCanLatest(runId);
  console.log(
    summary.retention.retained_frames,
    page.items.length,
    j1939.items.length,
    latest.entries.length,
  );

  // ライブ＋スクロールバック状態管理コントローラー（Front を直接渡す）
  const canQuery = createCanQueryController(front);
  canQuery.setRun(runId);
  await canQuery.refreshSummary();
  await canQuery.queryLatest({}, { pageSize: 200 });
  const stop = canQuery.subscribe((state) => {
    console.log(state.mode, state.frames.length, state.j1939Mode);
  });
  // アンマウント時に解放: stop(); canQuery.dispose();
  stop();
  canQuery.dispose();
  void exportCan;
}
```

インライン行デコードとライブ一括デコードをリビジョン管理付き LRU キャッシュで統一する場合は `@vehicle-sil/gui-client/can` の `createCanRowDecodeCache()` を併用します（`getLowClient(front).getCanBuckets(runId, params?)` および `getLowClient(front).getCanJ1939MessageDetail(runId, seq)` も参照してください）。

`front.can.get().frames` のライブフレームを外部コード（`JSON.stringify`、`structuredClone`、`postMessage`、スプレッド `{ ...frame }` など）へ渡すときは、計算済み表示項目（`network`、`idHex`、`extended`、`rtr`、`fd`、`dataSpaced`、`j1939`）がプロトタイプの遅延ゲッターであるため、公開 13 項目を明示的に変換・コピーしてから渡します:

```ts
import type { CanFrame } from '@vehicle-sil/gui-client';

export function copyPublicCanFrame(frame: CanFrame): CanFrame {
  return {
    seq: frame.seq,
    atMs: frame.atMs,
    deltaMs: frame.deltaMs,
    network: frame.network,
    id: frame.id,
    idHex: frame.idHex,
    extended: frame.extended,
    rtr: frame.rtr,
    fd: frame.fd,
    dlc: frame.dlc,
    dataHex: frame.dataHex,
    dataSpaced: frame.dataSpaced,
    j1939: frame.j1939 ? { ...frame.j1939 } : null,
  };
}
```

## 部品（custom element）

`@vehicle-sil/gui-client/elements` は、`connect()` の上に作られたライト DOM カスタム要素を定義します。任意のベースライン CSS（`/vsil/vehicle-sil-elements.css` または `@vehicle-sil/gui-client/elements.css`）を併用すると `[hidden]`・`.tabnum`・間隔・`.vsil-caution` とエラー表示の区別・6 区分 `[data-write-status]` / `[data-release-unconfirmed="true"]`・`forced-colors` に対応します。`data-availability="inactive"` の変数の部品は、値と操作部分も薄く表示します（操作はそのままでき、stale・書き込みの保留中・無効・`forced-colors` の状態とは重ねて薄くなりません）。ON の `<vsil-switch>` は白文字が読めるよう不透明のままグレースケールになります。やめるには `vsil-switch button` に `filter: none` を、`:is(vsil-value, vsil-meter, vsil-slider, vsil-number, vsil-select, vsil-switch, vsil-write) :is(output, meter, input, select, button, .vsil-unit)` に `opacity: 1` を指定します。詳しくは「[部品のスタイリングと書き込みイベントの購読](../../docs/ja/gui-custom-screen.md#部品のスタイリングと書き込みイベントの購読)」を見てください。すべての HTML 属性に対応する camelCase JS プロパティ（真偽値 `noUnit`、`startPaused`、`recordCan`、`recordEvents`、`freeRun`、`allowWhilePaused`、falsy 値 `value={false}` / `value={0}`、数値 `stepMs` / `periodMs` / `watchPeriodMs` を含む）を備えているため、素の HTML でも Angular・React・Vue・Svelte のテンプレートでもそのままバインドできます。

| 要素                     | 表示・動作                                                                                                                                                                                                                                                                                                                                                                                        | 属性 / JS プロパティ                                                                                                                                                                                                                                                                      | カスタムイベント                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `<vsil-session>`         | 子孫部品へ単一の `Front` 接続、`LaunchDraft`、および `SpeedPreference` を供給するスコープコンテナ（DOM 除去時に自動クローズ／破棄）                                                                                                                                                                                                                                                               | `url`、`token`、`watch-period-ms`（`watchPeriodMs`）、`file`、`file-mode`（`fileMode`）、`client`（prop）、`draft`（prop）、`speedPreference`（prop）、`front`（読み取り専用 prop）                                                                                                       | `vsil-status`                            |
| `<vsil-config-select>`   | 親 `<vsil-session>` の `LaunchDraft`（または明示 `draft` prop）と同期する構成ファイル選択                                                                                                                                                                                                                                                                                                         | `value`、`draft`（prop）、`client`（prop）                                                                                                                                                                                                                                                | `vsil-config-change`                     |
| `<vsil-status>`          | 接続、実行状態、仮想時間（遅れ表示付き）、現在の問題 1 件                                                                                                                                                                                                                                                                                                                                         | `client`（prop）                                                                                                                                                                                                                                                                          | —                                        |
| `<vsil-run-controls>`    | 開始（`LaunchDraft.start()` 経由。未確定ドラフトは `POST /api/run` 0 回で拒否）、Free-Run 切替、停止、強制停止、`LaunchDraft` と同期する任意の実行フラグチェックボックス                                                                                                                                                                                                                          | `start-paused`（`startPaused`）、`record-can`（`recordCan`）、`record-events`（`recordEvents`）、`free-run`（`freeRun`）、`label-start`（`labelStart`）、`label-stop`（`labelStop`）、`label-force-stop`（`labelForceStop`）、`file`、`draft`（prop）、`intent`（prop）、`client`（prop） | —                                        |
| `<vsil-time-controls>`   | 一時停止、再開、ステップ、時刻まで実行、`SpeedPreference` に接続された速度選択、重複排除した `.vsil-why`、および区別された `.vsil-caution` / `data-caution` 注意表示                                                                                                                                                                                                                              | `speeds`、`step-ms`（`stepMs`）、`label-pause`（`labelPause`）、`label-resume`（`labelResume`）、`label-step`（`labelStep`）、`label-run-until`（`labelRunUntil`）、`speedPreference`（prop）、`client`（prop）                                                                           | —                                        |
| `<vsil-value>`           | 単位付きの値と非ライブ時の説明。bool は `on`/`off` 文字                                                                                                                                                                                                                                                                                                                                           | `variable`、`period-ms`（`periodMs`）、`on`、`off`、`no-unit`（`noUnit`）、`quiet`、`client`（prop）                                                                                                                                                                                      | —                                        |
| `<vsil-meter>`           | 明示またはカタログ範囲に基づくアクセシブルな `<meter>` + `<output>` ゲージ（陳腐化・ECU 切断時に `data-stale="true"` と理由を表示）                                                                                                                                                                                                                                                               | `variable`、`period-ms`（`periodMs`）、`min`、`max`、`low`、`high`、`optimum`、`no-unit`（`noUnit`）、`quiet`、`client`（prop）                                                                                                                                                           | —                                        |
| `<vsil-slider>`          | `FrontVariable.bindRange()` へ委譲する対象固定・単一スロット合流スライダー（既定 `commit-on="change"`、`commit-on="input"` でドラッグ中連続合流）                                                                                                                                                                                                                                                 | `variable`、`period-ms`（`periodMs`）、`step`、`min`、`max`、`commit-on`（`commitOn`）、`quiet`、`client`（prop）                                                                                                                                                                         | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-number>`          | 入力途中値を保持（`Escape` で復帰、IME 対応 `Enter`）、Run 境界で旧ドラフトを破棄し、範囲・整数検証のうえ明示ボタンで送信する数値入力（内部は `<input type="text" inputmode="decimal" autocomplete="off">`）                                                                                                                                                                                      | `variable`、`period-ms`（`periodMs`）、`step`、`min`、`max`、`label`、`quiet`、`client`（prop）                                                                                                                                                                                           | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-select>`          | enum 変数の宣言済み選択肢から選ぶドロップダウン（選択肢が無いときは `data-reason="no-enum"`）。ネイティブ選択中の対象固定に対応                                                                                                                                                                                                                                                                   | `variable`、`period-ms`（`periodMs`）、`quiet`、`client`（prop）                                                                                                                                                                                                                          | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-switch>`          | boolean 変数用のアクセシブルなトグルボタン（`role="switch"`、値確定時はホスト要素へ `data-on="true"` / `"false"` を設定）。押下〜`click` の対象固定に対応                                                                                                                                                                                                                                         | `variable`、`period-ms`（`periodMs`）、`on`、`off`、`quiet`、`client`（prop）                                                                                                                                                                                                             | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-momentary>`       | `createMomentary` / `bindMomentary` を直接使う押しボタン。主ボタン押下や非リピート `Space`/`Enter` で `on` を書き込み、解放・フォーカス喪失・非表示・アンマウント・`pagehide`（ベストエフォート `keepalive: true`）で `off` を書き込み、解除を保証できない場合は `data-release-unconfirmed="true"` を表示（`vsil-write-queued` / `vsil-write-result` は発火しない）                               | `variable`、`on`、`off`、`allow-while-paused`（`allowWhilePaused`）、`label`、`quiet`、`period-ms`（`periodMs`）、`client`（prop）                                                                                                                                                        | —                                        |
| `<vsil-write>`           | `enqueue()` で 1 つの値を即時キュー登録するボタン（すでに同値なら無効）。押下〜`click` の対象固定に対応し、`ManualInputs` の一時停止ローカル保留は経由しない                                                                                                                                                                                                                                      | `variable`、`period-ms`（`periodMs`）、`value`（`string \| number \| boolean \| null`）、`label`、`quiet`、`client`（prop）                                                                                                                                                               | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-scenario-select>` | 次の実行のシナリオ選択（`LaunchDraft` と同期）                                                                                                                                                                                                                                                                                                                                                    | `file`、`draft`（prop）、`client`（prop）                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-variant-select>`  | 構成ファイルのバリアント選択（`data-variants`: `none` または `available`、`LaunchDraft` と同期）                                                                                                                                                                                                                                                                                                  | `file`、`draft`（prop）、`client`（prop）                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-case-select>`     | 選んだシナリオに複数ケースがあるときのケース選択（現在の `variant` に合わない `only` 付きケースを無効化、`LaunchDraft` と同期）                                                                                                                                                                                                                                                                   | `file`、`draft`（prop）、`client`（prop）                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-scenario-result>` | シナリオの状態、ケース、解決済みパラメーター、ステップ一覧（失敗手順の `file:line` とテンプレートの `call_stack` を含む）                                                                                                                                                                                                                                                                         | `client`（prop）                                                                                                                                                                                                                                                                          | —                                        |
| `<vsil-timeline>`        | 実行の記録タイムライン JSON を `client.timeline()` で取得し内部の `<vehicle-sil-timeline>` の `data` に渡す（シナリオ実行と `record`/`record_*` 手動実行）                                                                                                                                                                                                                                        | `client`（prop）                                                                                                                                                                                                                                                                          | —                                        |
| `<vsil-connect>`         | 外部バス接続先。Ethernet で `network-kind="ethernet"` を指定すると、物理 NIC と仮想 NIC を個別に選べます。                                                                                                                                                                                                                                                                                        | `network`, `network-kind`, `file`, `draft`, `client`                                                                                                                                                                                                                                      | —                                        |
| `<vsil-outside>`         | 外部接続中ネットワークの状態・フレーム数一覧                                                                                                                                                                                                                                                                                                                                                      | `client`（prop）                                                                                                                                                                                                                                                                          | —                                        |
| `<vsil-bus-gates>`       | `ecu.connected` と `ecu.bus.<net>.{connected,tx,rx}` に基づく ECU 別・バス別の方向別ゲート操作（`Connected`、`Cut RX (TX safe)`、`Cut TX (RX-only)`、`Disconnect`）。1 回の原子的な `POST /api/write` バッチでモードを切り替え、`rx-cut` で `TX` を維持して送信側 `TxConfirmation` メールボックス詰まりを防ぎ、`ecu.connected = false` の親上書き時は警告を表示（`data-ecu-disconnected="true"`） | `peer`、`network`、`period-ms`（`periodMs`）、`client`（prop）                                                                                                                                                                                                                            | `vsil-write-queued`、`vsil-write-result` |
| `<vsil-peer-controls>`   | 押下時の peer 世代固定、1 スロットの送信中抑止、再起動時入力モード選択（`reset` / `keep` / `explicit`）を備えた ECU 個別の起動・停止トグル                                                                                                                                                                                                                                                        | `peer`、`label-start`（`labelStart`）、`label-stop`（`labelStop`）、`quiet`、`client`（prop）                                                                                                                                                                                             | `vsil-peer-result`                       |

```html
<script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>
<vsil-session>
  <vsil-status></vsil-status> <vsil-run-controls></vsil-run-controls>
  <label>Throttle <vsil-slider variable="Engine.engine.throttle"></vsil-slider></label>
  <vsil-write
    variable="Engine.ecu.connected"
    value="false"
    label="Cut engine from the bus"
  ></vsil-write>
  <p>
    Engine lost:
    <vsil-value variable="Dashboard.dashboard.engine_lost" on="LOST" off="ok"></vsil-value>
  </p>
  <vsil-time-controls speeds="0.5 1 5 max"></vsil-time-controls>
  <label>Variant <vsil-variant-select></vsil-variant-select></label>
  <label>Scenario of the next run <vsil-scenario-select></vsil-scenario-select></label>
  <label>Case <vsil-case-select></vsil-case-select></label>
  <vsil-scenario-result></vsil-scenario-result>
  <script src="/timeline/vehicle-sil-timeline.js"></script>
  <vsil-timeline>
    <vehicle-sil-timeline compact hide="help tables"></vehicle-sil-timeline>
  </vsil-timeline>
</vsil-session>
```

`<vsil-timeline>` は認証付きクライアントの `client.timeline()` でタイムライン JSON を取得し（`timeline()` を持たない独自 `Front` 実装時のみ `src` へフォールバック）、内部の `<vehicle-sil-timeline>` の `data` と `hidden` を管理します（中身が空なら既定要素を追加）。`timeline_url` が `null` になったとき（または要素が切断されたとき）は進行中の取得を中断して `data = null`・`src` 除去でメモリを解放し、要素を隠して `data-timeline="none"` を設定します。タイムライン表示時に `<vehicle-sil-timeline>` が定義済みなら `data-timeline="shown"`、未定義なら `data-timeline="missing-element"` を付けて 1 回だけ `console.warn` を出し、後から定義された時点で自動的に `shown` へ切り替えます。タイムラインのスクリプト自体はページ側で読み込みます（`<script src="/timeline/vehicle-sil-timeline.js">` または `import '@vehicle-sil/gui-client/timeline'`）。

```ts
import '@vehicle-sil/gui-client/elements'; // 部品を定義する
import { setReasonText, setUiText } from '@vehicle-sil/gui-client/elements';

setReasonText((reason) => (reason.code === 'busy' ? 'Wait a moment.' : null));
setUiText({ start: '実行', stop: '停止' }); // マウント済み部品も即時再描画（null で英語既定へ戻す）
const owner = document.querySelector('vsil-session')!;
owner.draft.setFile('simulation.yaml');
owner.draft.update({ variant: 'winter', scenario: 'scenarios/nominal.yaml' });
const controls = document.querySelector('vsil-run-controls'); // HTMLElementTagNameMap で型が付く
if (controls) {
  controls.intent = { speed: 'max' };
  controls.labelStart = 'Run';
}
```

### 部品が約束すること

`draft` / `speedPreference` には、使用中の `Front` で生成した実体を渡します。未変更の浅いコピーは代入時に元の実体へ解決します。実体のメソッドは固定され、状態はメソッド経由で編集します。所属が異なる場合や確認できない場合は `client-mismatch` で拒否します。正しい実体を再代入すると操作を再開できます。注入した実体は呼び出し側で破棄します。

- 起動・時間部品には同じ `<vsil-session>` を使います。独自処理はその `front` を参照します。親の外の表示・書込み部品は `connect()` の共有接続を使えます。
- **要素単位のポーリング周期（`period-ms` / `periodMs`）と `file` 指定**: 変数部品 7 種（`<vsil-value>`、`<vsil-meter>`、`<vsil-slider>`、`<vsil-number>`、`<vsil-select>`、`<vsil-switch>`、`<vsil-write>`）、`<vsil-momentary>`、および `<vsil-bus-gates>` は `period-ms` / `periodMs`（`20..60_000` ms）を受け取り、マウント中だけポーリング周期を短縮できます。`<vsil-bus-gates>` は表示対象を絞り込む任意の `peer` / `network` 属性・プロパティも受け付けます。`<vsil-run-controls>`、`<vsil-scenario-select>`、`<vsil-variant-select>`、`<vsil-case-select>`、`<vsil-connect>` は属性・プロパティの `file` で起動時・現在ファイル以外の構成ファイルを指定できます。`<vsil-slider>` と `<vsil-number>` は `step`・`min`・`max` の属性とプロパティで変数のメタデータを上書きできます（`<vsil-number>` は内部に `<input type="text" inputmode="decimal" autocomplete="off">` を描画します）。`<vsil-switch>` は boolean 値が確定している間ホスト要素に `data-on="true"` または `data-on="false"` を設定します（`null` の間は除去されます）。
- **ライト DOM と `data-*` スタイル属性**: shadow DOM は使わず `<span class="vsil">` 内に描画します。`[aria-disabled="true"]`、`[data-link]`、`[data-run]`、`[data-pacing]`、`[data-stale="true"]`、`[data-can-write]`、`[data-availability="inactive"]`、`[data-on]`（`<vsil-switch>` の `'true'`/`'false'`）、`[data-pressed]`（`<vsil-momentary>` の `'true'`/`'false'`）、`[data-error]`、`[data-variants]`（`<vsil-variant-select>`: `none` または `available`）、`[data-cases]`（`<vsil-case-select>`: `none` または `available`）、`[data-timeline]`（`<vsil-timeline>`: `none`、`shown`、または `missing-element`）、`[data-status]` と `[data-case]`（`<vsil-scenario-result>`、手順は `data-status`）、`[data-reason]`、`[data-caution]`、`[data-write-status]` で見た目を付けられます。`<vsil-bus-gates>` ではホスト要素に `data-empty`、`data-can-write`、`data-write-status` が付き、各行 `li.vsil-bus-row` には `data-peer`、`data-network`、`data-mode`、`data-effective-tx`、`data-effective-rx`、`data-ecu-disconnected`、`data-can-write`、`data-reason`、`data-write-status` が付きます。
- **書き込みライフサイクルイベント（`vsil-write-queued` と `vsil-write-result`）と 6 区分 `data-write-status`**: `<vsil-slider>`、`<vsil-number>`、`<vsil-select>`、`<vsil-switch>`、`<vsil-write>`、`<vsil-bus-gates>` は 6 区分の `data-write-status`（`idle | sending | queued | applied | not-applied | unknown`、同一変数キーの全要素で共有同期し実行の切り替わりで自動リセット）を持ち、バブリング・composed（`bubbles: true, composed: true`）の小文字カスタムイベントを 2 つ、起動元要素のみから発火します（切断・再バインド後は発火しません）。
  - 一時停止中、`ManualInputs` を共有する 4 種の通常入力部品（`<vsil-slider>`・`<vsil-number>`・`<vsil-select>`・`<vsil-switch>`）は編集を `data-unsent` としてローカル保留して実測値を併記し、`<vsil-time-controls>` の Step・再開が画面単位で一括送信します（単一要素を起点としないため下記の要素別イベントは発火しません）。一方 `<vsil-write>` と `<vsil-bus-gates>` は一時停止中も即座に `enqueue` / `enqueueVariables` を送出します（`data-write-status="queued"`、キュー到達時に `vsil-write-queued`、仮想時間進行後に `vsil-write-result` を発火）。
  - `vsil-write-queued`: `CustomEvent<WriteQueuedInfo>`（`{ run_id, seq, peer, name, value }`）— 書き込みが ECU キューへ到達したとき（`<vsil-bus-gates>` では `name: "ecu.bus.<network>"`、`value` に目標 `BusGateTargetMode` が入ります）。
  - `vsil-write-result`: `CustomEvent<WriteOutcome>` — 成功時は `WriteSuccess`（`{ ok: true, run_id, seq, peer, name, value, applied_at_ms, late }`）、失敗時は `WriteFailure`（`{ ok: false, phase: 'not-applied' | 'unknown', peer, name, value, error: ActionError, seq? }`）。
  - 注意: `<vsil-momentary>` は `createMomentary` / `bindMomentary` を直接ラップするため、`vsil-write-queued` および `vsil-write-result` を**発火しません**。状態は `data-pressed`、`data-can-write`、`data-reason`、`data-release-unconfirmed`、`data-write-status`（`idle | sending | queued | applied | not-applied | unknown`）で参照してください。
- **アクセシブルで簡潔な理由表示（`.vsil-why`、`.vsil-note`、`QUIET`）**: 使えないボタンも `aria-disabled="true"` のままフォーカス可能で、`data-reason` と `aria-describedby` で `<small class="vsil-why">`（変数部品は `<small class="vsil-note">`）を指します。空の説明や自明な既定 `QUIET` 理由（`not-running`、`offline`、`connecting`、`already-running`、`paused`、`not-paused`、`not-stopping`、`already-stopping`、`starting`、および `<vsil-write>` の `already`）は `hidden` が付き、スクリーンリーダーには読まれつつ画面のレイアウトを乱しません。CSS で `.vsil-why` や `.vsil-note` に `display` を当てるときは `:not([hidden])` を付けてください（[docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#部品のスタイリングと書き込みイベントの購読) の「部品のスタイリングと書き込みイベントの購読」）。
- **接続失敗の重複抑止**: 共有接続が失敗したとき（トークン未指定など）、その共有接続を使う部品に `data-error` が付き、エラー文はページ内で 1 か所だけ（`<vsil-status>`、なければ文書順で最初の部品）に表示されます。

### 文言と次の実行

`@vehicle-sil/gui-client/elements` から公開される `setReasonText(fn)` と `setUiText(dictOrFn | null)`（および `DEFAULT_UI_TEXT`）で組込み要素の文言を差し替えられます。`setReasonText(fn)` は英語の理由文を置き換え（`fn(reason)` が文字列を返すと置き換わり、`null`/`undefined` で英語のまま。`setReasonText(null)` で解除）、`setUiText(dictOrFn | null)` は静的 UI ラベル（`start`、`stop`、`pause`、`resume`、`step`、`run-until`、`ready`、`apply`、`writing`、`bridge-role` 等）を上書きして、ESM の import・マウント順によらずマウント済みの `<vsil-*>` 要素を即時再描画します（`setUiText(null)` で英語既定へ復帰）。`<vsil-value>`・`<vsil-meter>`・`<vsil-number>`・`<vsil-slider>`・`<vsil-switch>`・`<vsil-select>`・`<vsil-write>`・`<vsil-momentary>` では `quiet="<code1>,<code2>"`（カンマまたは空白区切り）または `quiet="all"` / `quiet="*"` を指定すると、スクリーンリーダー向けに `aria-describedby` の文言を DOM へ残したまま追加の非バリデーション注記を視覚的に隠せます。未指定時の既定 `QUIET` 集合（書き込み不可理由・操作ボタンの `not-running`、`offline`、`connecting`、`already-running`、`paused`、`not-paused`、`not-stopping`、`already-stopping`、`starting`、および `<vsil-write>` の `already`）は変わりません:

| 分類                                 | `quiet` に指定できるコード                                                                                                                                                                             | 既定 `QUIET`（`quiet` 未指定時の自動非表示）                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 既定の制御／書き込み不可状態         | `not-running`、`offline`、`connecting`、`already-running`、`paused`、`not-paused`、`not-stopping`、`already-stopping`、`starting`                                                                      | あり（書き込み部品・操作ボタンの `data-reason`、`<vsil-write>` は `already` も非表示） |
| 追加の書き込み不可理由（`why.code`） | `read-only`、`disconnected`、`not-ready`、`ended`、`missing`、`peer-disconnected`、`parameter`、`no-range`、`no-value`（およびランチャーの `allowed.write` 理由 `scenario-running`、`unsupported` 等） | なし（`quiet` または `all` / `*` 指定時のみ非表示）                                    |
| `<vsil-value>` の状態注記            | `paused`、`waiting`、`missing`、`ended`、`unavailable`、`stale-connection`、`stale-reconnecting`、`stale-peer`、`stale-reading`                                                                        | なし（`quiet` または `all` / `*` 指定時のみ非表示）                                    |
| 要素スキーマ理由                     | `no-range`（`<vsil-slider>`）、`no-enum`（`<vsil-select>`）                                                                                                                                            | なし                                                                                   |
| 書き込み失敗コード（`problem.code`） | 任意の `v.problem.code`（`<vsil-number>` のクライアント側入力バリデーションエラーは抑制されません）                                                                                                    | なし                                                                                   |
| ワイルドカード                       | `all`（大文字小文字不問）または `*`                                                                                                                                                                    | 非バリデーション注記をすべて視覚的非表示                                               |

`<vsil-session>` 配下（または明示的な `.draft` / `.speedPreference` 指定時）では、起動条件の状態は `LaunchDraft`（`session.draft`）が所有し、希望再生速度は分離された `SpeedPreference`（`session.speedPreference`）が所有します。`<vsil-config-select>` や `session.draft.setFile(...)` で構成ファイルを切り替えると、DOM マウント順やセレクターの脱着・未マウントに関係なく、購読者通知の前にすべての `FILE_SCOPED_FIELDS`（`variant`、`scenario`、`case`、`params`、`after_scenario`、`disable`、`enable`、`manual`、`record`、`connect`、`parameters`）が原子的に無効化され、ファイルまたはシナリオの確認が未完了の間は `<vsil-run-controls>` が `POST /api/run` 0 回で開始を拒否します。`free-run` を切り替えると `LaunchDraft` 内のシナリオ選択を保持したまま正規化リクエストから `SCENARIO_SCOPED_FIELDS` を除外します。起動条件や速度を共有する部品を同じ親に入れます。子に client を直接渡すときは対応する draft または speedPreference も渡してください。

SPA で編集を維持するには、画面切替で破棄されない位置に親を置きます。同じ `Front` や同名ファイルを使う別の親とは編集を共有しません。固定ファイルの部品は選択中のファイルと名前が一致しても自動で合流しません。別の DOM へは `run.client = owner.front` と `run.draft = owner.draft` を指定します。時間部品には `time.client = owner.front` と `time.speedPreference = owner.speedPreference` を指定します。ファイル変更後も `record_after_fail_ms` の値は残ります。シナリオが無効な間は送信されません。

`draft.previewStart(intent)` でボタンの上書きを適用した起動条件と拒否理由を確認できます。`draft.start({ override: intent })` は送信直前に同じ規則で再評価します。どちらも下書きや希望速度を上書きしません。同じ下書きの起動処理が進行中なら、別のボタンからの起動も `busy` で拒否します。省略した項目は下書きの値を使います。JavaScript で明示的に `undefined` を渡すと、その項目を解除します（`start_paused` は明示 `undefined` で既定 `false` に戻ります。一方、`draft.update` と `draft.resetRun` では `undefined` で現在値を引き継ぎます）。`"false"`・`"true"`・`null`・数値・配列・オブジェクトなど非 boolean の `start_paused` は、照合・停止・起動の前に `invalid-argument` / `refused` で拒否します（`resetRun` も同様）。`LaunchDraft` の `stageParameters(...)` は、既知の非 parameter に対する編集時の一括拒否（失敗時の状態不変）を維持します。外部で ECU 定義が変更されて古い照合結果により編集が拒否された場合は、`await draft.check({ fresh: true })` の完了を待ってから再編集してください（`front.check()` だけでは Draft 自身の照合結果は更新されません）。

`controls.intent` は代入時に配列・辞書を含めて値をコピーします。読み出した値もコピーです。変更するときは `controls.intent = { ...controls.intent, start_paused: false }` のように再代入してください。`controls.intent = null` で上書きを解除し、ドラフトの値に戻せます。`<vsil-run-controls>` の JS プロパティ `startPaused` は boolean または `undefined` のみを受け付けます（非 boolean は暗黙変換せず `invalid-argument` / `refused` で拒否され、Reset 時も先に `false` へ変換しません）。HTML 属性の有無および `"false"` 文字列の規則は変わりません。`<vsil-time-controls>` の Run until は `controls.run_until` を参照し、`step` と理由コードが同じでも文面が異なる場合は別の `aria-describedby` 説明文を保ちます（`outside-real-time` のようにコードと文面が同じもののみ共用）。

停止中は `owner.speedPreference.setPreferred(2)` で次回の目標を設定できます。実行中は `await owner.speedPreference.set(2)` で変更を要求します。サーバーから受信した目標だけを次回へ引き継ぎます。外部接続の時間ロックは一時停止とステップ送りを制限します。ロック中も、次回の実行には選択した目標速度が送られます。実速度は引き継ぎません。

### 部品でネットワークを外につなぐ

`<vsil-connect network="ETH_EXT">` は選択を開いたときにだけ `connections()` を呼び（ページ読込や Tab 移動では呼ばない）、選択を `LaunchDraft`（`setConnect()`）へ反映して正規化 `check()` を実行し、一覧から消えた接続先は `none` へ戻して `data-reverted` を付けます。`time_policy` はスクリプトから `session.draft.update({ time_policy: 'free' })`で設定します。`<vsil-outside>` は `client.outside` の各行（外部 `--connect` ブリッジおよび `check.raw.time_lock.because` 由来の `role: bridge` 参加者）を `data-network`、`data-condition`、`data-role`、`data-nothing-received` 付きで描画します。

## フレームワークごとのセットアップ

以下の各環境はすべて、CI で実 `.tgz` パッケージに対してコンパイルおよび実行スモーク検証されています（`npm --prefix gui/web run verify:consumers`）。

### Vanilla JS / TypeScript

```ts
import '@vehicle-sil/gui-client/elements';
import type {
  VsilSliderElement,
  VsilWriteElement,
  WriteOutcome,
  WriteQueuedInfo,
} from '@vehicle-sil/gui-client/elements';

const slider: VsilSliderElement | null = document.querySelector('vsil-slider');
slider?.addEventListener('vsil-write-queued', (e) => {
  const info: WriteQueuedInfo = e.detail;
  console.log(`queued seq=${info.seq} value=${info.value}`);
});
slider?.addEventListener('vsil-write-result', (e) => {
  const outcome: WriteOutcome = e.detail;
  if (outcome.ok) console.log(`applied at ${outcome.applied_at_ms} ms`);
  else console.error(`failed (${outcome.error.code}): ${outcome.error.message}`);
});

const cut: VsilWriteElement = document.createElement('vsil-write');
cut.variable = 'Engine.ecu.connected';
cut.value = false;
cut.label = 'Cut engine';
document.body.append(cut);
```

### Angular

コンポーネントに `CUSTOM_ELEMENTS_SCHEMA` を追加し、`@vehicle-sil/gui-client/elements`（`<vehicle-sil-timeline>` を使うなら `@vehicle-sil/gui-client/timeline` も）を import します:

```ts
import { CUSTOM_ELEMENTS_SCHEMA, Component } from '@angular/core';
import type { Front, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';

@Component({
  selector: 'app-bench',
  standalone: true,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <vsil-session [client]="front">
      <vsil-status></vsil-status>
      <vsil-run-controls [intent]="intent" label-start="Run"></vsil-run-controls>
      <vsil-slider
        variable="Engine.engine.throttle"
        (vsil-write-queued)="onQueued($event)"
        (vsil-write-result)="onResult($event)"
      ></vsil-slider>
      <vsil-write variable="Engine.ecu.connected" [value]="false" label="Cut"></vsil-write>
    </vsil-session>
  `,
})
export class BenchComponent {
  front: Front | null = null;
  intent: Intent = { speed: 'max' };
  onQueued(event: Event): void {
    const detail = (event as CustomEvent<WriteQueuedInfo>).detail;
    console.log(detail.seq, detail.value);
  }
  onResult(event: Event): void {
    const detail = (event as CustomEvent<WriteOutcome>).detail;
    console.log(detail.ok ? detail.applied_at_ms : detail.error.code);
  }
}
```

**画面スコープの `ManualInputs` サービス（公開 API のみ）**

1 つのカスタム Angular 画面に複数の入力コントロール（スロットル入力欄や 100% プリセットボタンなど）と Step・再開ボタンがある場合、画面コンポーネントの `providers` に `@Injectable()` サービスを 1 つ登録して全員で同じ `ManualInputs` を共有します。`DestroyRef.onDestroy()` では自分の `ManualInputs` だけを `close()` し、**借りている `Front` の `close()` は絶対に呼びません**。

```ts
import { Component, DestroyRef, Injectable, InjectionToken, inject, signal } from '@angular/core';
import { watch } from '@vehicle-sil/gui-client';
import type {
  Front,
  ManualInputs,
  RunInputPin,
  StepWindow,
  VariableValue,
  WriteValue,
} from '@vehicle-sil/gui-client';

export const VSIL_FRONT = new InjectionToken<Front>('VSIL_FRONT');

@Injectable()
export class ManualInputScreen {
  private readonly front = inject(VSIL_FRONT);
  private readonly inputs: ManualInputs = this.front.createManualInputs();
  private readonly throttle = 'Engine.engine.throttle';

  readonly measured = signal<VariableValue | null>(null);
  readonly unsent = signal<WriteValue | null>(null);
  readonly busy = signal(false);

  constructor() {
    const stop = watch(
      [this.front.variable(this.throttle), this.inputs.changes],
      (view, _change) => {
        this.measured.set(view.value);
        this.unsent.set(this.inputs.pending(this.throttle));
        this.busy.set(this.inputs.busy);
      },
    );
    inject(DestroyRef).onDestroy(() => {
      stop();
      // この画面の ManualInputs のみ閉じる。借りた Front は絶対に閉じない。
      this.inputs.close();
    });
  }

  beginEdit(): (value: number) => boolean {
    const pin: RunInputPin = this.inputs.capture();
    return (value) => this.inputs.write(this.throttle, value, pin);
  }

  applyPreset(value: number): boolean {
    return this.inputs.write(this.throttle, value);
  }

  beginStep(ms: number): () => Promise<StepWindow> {
    const pin: RunInputPin = this.inputs.capture();
    return () => this.inputs.step(ms, pin);
  }

  beginResume(): () => Promise<void> {
    const pin: RunInputPin = this.inputs.capture();
    return () => this.inputs.resume(pin);
  }
}

@Component({
  selector: 'app-throttle-screen',
  standalone: true,
  providers: [ManualInputScreen],
  template: `
    <p>Measured: {{ screen.measured() ?? '—' }} / Unsent: {{ screen.unsent() ?? '—' }}</p>
    <button type="button" [disabled]="screen.busy()" (click)="screen.applyPreset(100)">100%</button>
    <button type="button" [disabled]="screen.busy()" (click)="step()">Step 10 ms</button>
    <button type="button" [disabled]="screen.busy()" (click)="resume()">Resume</button>
  `,
})
export class ThrottleScreenComponent {
  protected readonly screen = inject(ManualInputScreen);

  protected step(): void {
    const run = this.screen.beginStep(10);
    void run().catch(() => undefined);
  }

  protected resume(): void {
    const run = this.screen.beginResume();
    void run().catch(() => undefined);
  }
}
```

### React 18・19

`@vehicle-sil/gui-client/react` を 1 回 import（`src/main.tsx` や `src/env.d.ts` など）すると、`vsil-*` 部品と `<vehicle-sil-timeline>` の JSX 型が登録されます。

```tsx
import { useEffect, useRef } from 'react';
import type { Front } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/react';
import '@vehicle-sil/gui-client/timeline';
import type { VsilSliderElement, WriteOutcome } from '@vehicle-sil/gui-client/elements';

// React 19: 小文字の `on<event>` JSX props が addEventListener へ直接委譲される。
export function BenchReact19({ front }: { front: Front }) {
  return (
    <div>
      <vsil-session client={front}>
        <vsil-status />
        <vsil-run-controls intent={{ speed: 'max' }} labelStart="Run" />
        <vsil-value variable="Engine.engine.speed" noUnit={false} />
        <vsil-slider
          variable="Engine.engine.throttle"
          onvsil-write-queued={(e) => console.log(e.detail.seq)}
          onvsil-write-result={(e) =>
            console.log(e.detail.ok ? e.detail.applied_at_ms : e.detail.error.code)
          }
        />
        <vsil-write variable="Engine.ecu.connected" value={false} label="Cut" />
      </vsil-session>
      <vehicle-sil-timeline
        compact={true}
        variables={['Engine.*']}
        onload={(e) => console.log(e.detail.status)}
        onerror={(e) => console.error(e.detail.message)}
      />
    </div>
  );
}

// React 18（React 19 でも動作）: ref + useEffect でカスタムイベントとオブジェクト prop を設定する。
export function BenchSliderReact18({ front }: { front: Front }) {
  const ref = useRef<VsilSliderElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.client = front;
    const onResult = (e: CustomEvent<WriteOutcome>) => console.log(e.detail);
    el.addEventListener('vsil-write-result', onResult);
    return () => el.removeEventListener('vsil-write-result', onResult);
  }, [front]);
  return <vsil-slider ref={ref} variable="Engine.engine.throttle" />;
}
```

> **React 19 の `onload` / `onerror` に関する注意**: React は PascalCase の `onLoad` / `onError` を合成イベントとして横取りするため、カスタム要素の `CustomEvent` に対して発火しません（`./react` 型はコンパイル時に検知できるよう `<vehicle-sil-timeline>` から `onLoad` / `onError` を除外しています）。React 19 では小文字の `onload` / `onerror` を使い、React 18・19 共通で動かす場合は `ref` + `addEventListener` を使ってください。

**React 19 レシピ: `createFront()` + `front.variables()` エイリアスマップ + `<vehicle-sil-timeline>` 連携**

```tsx
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  createFront,
  type Front,
  type FrontStatus,
  type VariableGroupSnapshot,
} from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/react';
import { readTimeline, type TimelineDocument } from '@vehicle-sil/gui-client/timeline';

const SIGNALS = {
  speed: 'Engine.engine.speed',
  throttle: 'Engine.engine.throttle',
} as const;

const LABELS: Record<string, string> = {
  [SIGNALS.speed]: 'エンジン回転数',
  [SIGNALS.throttle]: 'スロットル',
};

function describeSampleState(
  status: FrontStatus,
  snap: VariableGroupSnapshot<typeof SIGNALS> | null,
  isNextRun: boolean,
): string {
  const speedView = snap?.views.speed;
  const condition = speedView?.condition;
  const kind = condition?.kind;
  if (status.run === 'starting' || status.run === 'waiting') {
    return isNextRun ? '次の Run を開始中（初回サンプル待ち）' : '初回サンプル待ち';
  }
  if (status.run === 'ended' || status.run === 'crashed' || kind === 'ended') {
    if (!speedView?.text) {
      return status.run === 'crashed' ? 'クラッシュ（サンプルなし）' : '終了（サンプルなし）';
    }
    return status.run === 'crashed' ? 'クラッシュ直前の値' : '終了済み Run の最終値';
  }
  if (kind === 'waiting') {
    return isNextRun ? '次の Run: 初回サンプル待ち' : '初回サンプル待ち';
  }
  if (condition?.kind === 'stale') return `古い値 (${condition.why})`;
  if (kind === 'paused' || (Boolean(snap?.paused) && Boolean(speedView?.text))) return '一時停止中';
  if (kind === 'live') return isNextRun ? '実行中（次の Run）' : '実行中';
  return status.run === 'none' ? '未実行' : status.run;
}

// vehicle-sil-gui が配信するブラウザ画面では createFront() が baseUrl と takeToken(window) を自動補完する。
export function LiveAndTimelineBench() {
  const [front] = useState<Front>(() => createFront({ watchPeriodMs: 20 }));
  const status = useSyncExternalStore(front.status.subscribe, front.status.get);
  const timelineUrl = useSyncExternalStore(front.timeline_url.subscribe, front.timeline_url.get);
  const [snap, setSnap] = useState<VariableGroupSnapshot<typeof SIGNALS> | null>(null);
  const [timelineDoc, setTimelineDoc] = useState<TimelineDocument | null>(null);
  const [runHistory, setRunHistory] = useState<string[]>([]);

  useEffect(() => {
    const stopWatch = front
      .variables(SIGNALS, { periodMs: 20 })
      .subscribe(setSnap, { immediate: true });
    return () => {
      stopWatch();
      front.close();
    };
  }, [front]);

  useEffect(() => {
    const id = status.run_id;
    if (!id) return;
    setRunHistory((prev) => (prev.at(-1) === id ? prev : [...prev, id]));
  }, [status.run_id]);

  useEffect(() => {
    if (!timelineUrl) {
      setTimelineDoc(null);
      return;
    }
    const ac = new AbortController();
    void front
      .timeline({ url: timelineUrl, signal: ac.signal })
      .then((raw) => {
        const parsed = readTimeline(raw);
        setTimelineDoc(parsed.timeline ?? null);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [front, timelineUrl]);

  const isNextRun =
    runHistory.length > 1 ||
    (runHistory.length >= 1 &&
      (status.run_id === null ? status.run === 'starting' : status.run_id !== runHistory[0]));
  const speedView = snap?.views.speed;
  const waitingForSample =
    status.run === 'starting' ||
    status.run === 'waiting' ||
    speedView?.condition.kind === 'waiting';
  const speedText =
    !waitingForSample && speedView?.text
      ? `${speedView.text}${speedView.unit ? ` ${speedView.unit}` : ''}`
      : '—';
  const sampleState = describeSampleState(status, snap, isNextRun);
  const throttleStatus = snap?.views.throttle.write_status;
  const queuedThrottle = throttleStatus?.kind === 'queued' ? throttleStatus.value : null;

  return (
    <section>
      <p>
        {/* 不透明な status.run_id は先頭切り詰めせずそのまま表示する。 */}
        Run <code>{status.run_id ?? '—'}</code>（{sampleState}） · 回転数: {speedText}
        {queuedThrottle !== null ? ` · キュー待ちスロットル: ${String(queuedThrottle)}` : ''}
      </p>
      {!waitingForSample && speedView?.note && <p>{speedView.note}</p>}
      <button
        type="button"
        disabled={!snap?.views.throttle.can_write}
        onClick={() => void front.enqueueVariables({ [SIGNALS.throttle]: 50 })}
      >
        スロットル 50% をキュー予約
      </button>
      {timelineDoc !== null && (
        <vehicle-sil-timeline
          data={timelineDoc}
          compact={true}
          variables={Object.values(SIGNALS)}
          labels={LABELS}
          onload={(e) => console.log('loaded status:', e.detail.status)}
        />
      )}
    </section>
  );
}
```

**React 18・19 レシピ: `PeerControlView.bindButton()` と `BusGatesController.bindButton()` の安全な結線**

> **レンダーごとに新規関数を作るインラインコールバック ref（`ref={bindPeerRef(peer)}` や `ref={(el) => ...}`）は使わないでください。** 再レンダー（50 ms 周期のバス更新や無関係な状態更新など）のたびに ref 関数参照が変わると、React が `oldRef(null)` → `unbind()` と `newRef(btn)` → `bindButton()` を実行するため、`pointerdown` から `click` の間の押下状態が消えてクリックが消失します。ボタン専用コンポーネント＋`useEffect`（依存配列は `[view, peer]` または `[controller, peer, network, mode]` のみ）を使うか、キーごとに安定したコールバック ref をキャッシュしてください。

```tsx
import { useEffect, useRef, useState } from 'react';
import type { Front } from '@vehicle-sil/gui-client';
import {
  BUS_GATE_MODES,
  createBusGates,
  createPeerControlView,
  type BusGateTargetMode,
  type BusGatesController,
  type BusGatesSnapshot,
  type PeerControlSnapshot,
  type PeerControlView,
} from '@vehicle-sil/gui-client/ui';

function PeerToggleButton({
  view,
  peer,
  disabled,
  label,
}: {
  view: PeerControlView | null;
  peer: string;
  disabled: boolean;
  label: string;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const btn = buttonRef.current;
    if (!btn || !view) return;
    return view.bindButton(btn, { peer });
  }, [view, peer]);
  return (
    <button ref={buttonRef} type="button" disabled={disabled}>
      {label}
    </button>
  );
}

function BusGateModeButton({
  controller,
  peer,
  network,
  mode,
  pressed,
  disabled,
}: {
  controller: BusGatesController | null;
  peer: string;
  network: string;
  mode: BusGateTargetMode;
  pressed: boolean;
  disabled: boolean;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const btn = buttonRef.current;
    if (!btn || !controller) return;
    return controller.bindButton(btn, { peer, network, mode });
  }, [controller, peer, network, mode]);
  return (
    <button ref={buttonRef} type="button" aria-pressed={pressed} aria-disabled={disabled}>
      {mode}
    </button>
  );
}

export function PeerAndBusControlPanel({ front }: { front: Front }) {
  const [peerView, setPeerView] = useState<PeerControlView | null>(null);
  const [busGates, setBusGates] = useState<BusGatesController | null>(null);
  const [peerSnap, setPeerSnap] = useState<PeerControlSnapshot | null>(null);
  const [busSnap, setBusSnap] = useState<BusGatesSnapshot | null>(null);

  useEffect(() => {
    const view = createPeerControlView(front);
    const gates = createBusGates(front);
    setPeerView(view);
    setBusGates(gates);
    setPeerSnap(view.state.get());
    setBusSnap(gates.state.get());
    const stopPeers = view.state.subscribe(setPeerSnap);
    const stopBuses = gates.state.subscribe(setBusSnap);
    return () => {
      stopPeers();
      stopBuses();
      gates.close();
      view.close();
      setPeerView(null);
      setBusGates(null);
    };
  }, [front]);

  return (
    <section>
      <ul>
        {(peerSnap?.peers ?? []).map((row) => (
          <li key={row.name}>
            <PeerToggleButton
              view={peerView}
              peer={row.name}
              disabled={!row.canAct}
              label={row.connected ? `${row.name} を停止` : `${row.name} を開始`}
            />
            <span>{row.state}</span>
            {row.op.problem && (
              <span>
                {row.op.problem.outcome}: {row.op.problem.code}
              </span>
            )}
          </li>
        ))}
      </ul>
      <ul>
        {(busSnap?.rows ?? []).map((row) => (
          <li key={row.key}>
            <span>
              {row.gate.peer} {row.gate.network}: {row.state.mode}
            </span>
            {BUS_GATE_MODES.map((mode) => (
              <BusGateModeButton
                key={mode}
                controller={busGates}
                peer={row.gate.peer}
                network={row.gate.network}
                mode={mode}
                pressed={row.pressedMode === mode}
                disabled={row.disabled}
              />
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
```

### Vue 3

Vue のテンプレートコンパイラで `vsil-*` と `vehicle-sil-timeline` をカスタム要素として扱う設定を追加し（例 `vite.config.ts`: `vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith('vsil-') || tag === 'vehicle-sil-timeline' } } })`）、`vue-tsc` 向けに `@vehicle-sil/gui-client/vue` を import します:

```vue
<script setup lang="ts">
import type { Front, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/vue';

const props = defineProps<{ front: Front | null }>();
const intent: Intent = { speed: 'max' };

function onWriteQueued(event: CustomEvent<WriteQueuedInfo>) {
  console.log(event.detail.seq, event.detail.value);
}
function onWriteResult(event: CustomEvent<WriteOutcome>) {
  console.log(event.detail.ok ? event.detail.applied_at_ms : event.detail.error.code);
}
</script>

<template>
  <vsil-session :client="props.front">
    <vsil-status />
    <vsil-run-controls :intent="intent" label-start="Run" />
    <vsil-value variable="Engine.engine.speed" :noUnit="true" />
    <vsil-slider
      variable="Engine.engine.throttle"
      @vsil-write-queued="onWriteQueued"
      @vsil-write-result="onWriteResult"
    />
    <vsil-write
      variable="Engine.ecu.connected"
      :value="false"
      label="Cut"
      @vsil-write-queued="onWriteQueued"
      @vsil-write-result="onWriteResult"
    />
  </vsil-session>
</template>
```

### Svelte 5

`svelte-check` 向けに `@vehicle-sil/gui-client/svelte` を import します:

```svelte
<script lang="ts">
  import type { Front, Intent } from '@vehicle-sil/gui-client';
  import '@vehicle-sil/gui-client/elements';
  import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
  import '@vehicle-sil/gui-client/svelte';

  let { front }: { front: Front | null } = $props();
  const intent: Intent = { speed: 'max' };

  function onWriteQueued(event: CustomEvent<WriteQueuedInfo>) {
    console.log(event.detail.seq, event.detail.value);
  }
  function onWriteResult(event: CustomEvent<WriteOutcome>) {
    console.log(event.detail.ok ? event.detail.applied_at_ms : event.detail.error.code);
  }
</script>

<vsil-session client={front}>
  <vsil-status></vsil-status>
  <vsil-run-controls {intent} label-start="Run"></vsil-run-controls>
  <vsil-time-controls speeds="0.5 1 max" stepMs={25}></vsil-time-controls>
  <vsil-value variable="Engine.engine.speed" noUnit={true}></vsil-value>
  <vsil-slider
    variable="Engine.engine.throttle"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-slider>
  <vsil-write
    variable="Engine.ecu.connected"
    value={false}
    label="Cut"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-write>
</vsil-session>
```

## v0.12.0 からの移行

v0.13.0 ではルート入口を絞り、補助 API を目的別サブパスへ分割し、画面状態の所有権を `Front` に統一しました。後方互換シム（`front.low`、`pageIntent`、v0.13 途中版で一時的に存在した `ensurePaused` / `intentFor` など）は削除されています。以下の Before / After で既存コードを置き換えてください。

**`0.13.0` への直接移行（プロトコル v7、gRPC 必須、Step-0 `initial-control-v1`）**: `v0.12.0` の利用者は途中版のプロトコルを経由する必要はありません。GUI サーバー（`vehicle-sil-gui --version`）、ランチャー（`vehicle_sil_launch version`、`control-server` と `initial-control-v1` が必須）、クライアント（`npm install @vehicle-sil/gui-client@0.13.0` または `chunks/` を含む同じ配布版の `client/` ディレクトリ一式）を `0.13.0` に揃えてください。`--no-variables` と `vehicle-sil-gui[variables]` は削除されました（`grpcio` と `protobuf` が必須依存です）。Step-0 初期パラメーター（`options.parameters` / `LaunchDraft.stageParameters`）の対象は必須の制御対象 ECU（`step0_eligible === true`）のみで、対象外は書込み送信前に `not-step0-target` で拒否されます。受付（`all_queued === true` と有効な `seq`）と最初のステップでの適用は区別されます。

### 1. ルートの 5 ランタイム export、`Front` の 4 つの画面ヘルパー、一時停止開始の統一

ルート `@vehicle-sil/gui-client` のランタイム export は厳密に 5 個（`ActionError`、`connect`、`createFront`、`until`、`watch`）です。画面用ファクトリ 4 つは `Front` 上のメソッド（`front.createManualInputs()`、`front.createLaunchDraft()`、`front.createSpeedPreference()`、`front.createRunInputLifetime()`）へ移りました。`pageIntent` / `intentFor` は `LaunchDraft` へ、`ensurePaused` は `front.run.start({ start_paused: true }, { waitUntil: 'ready' })` へ置き換えてください。

Before (v0.12.0):

```text
import { pageIntent } from '@vehicle-sil/gui-client/elements';
pageIntent.update({ variant: 'winter', start_paused: true });
const run = await front.run.ensurePaused({ timeoutMs: 30_000 });
```

After (v0.13.0):

```ts
import { connect } from '@vehicle-sil/gui-client';

const front = await connect();
const speed = front.createSpeedPreference();
const draft = front.createLaunchDraft({ preferredSpeed: speed.preferred });
const inputs = front.createManualInputs();
const lifetime = front.createRunInputLifetime();
draft.update({ variant: 'winter', start_paused: true });

const run = await front.run.start(
  { start_paused: true },
  { waitUntil: 'ready', timeoutMs: 30_000 },
);
console.log(run.run_id, run.status.get().state);
inputs.close();
draft.dispose();
speed.dispose();
void lifetime;
```

### 2. 目的別サブパス

ルート 5 値以外の import は、`package.json` の `exports` に定義された入口（`.`、`./ui`、`./can`、`./low`、`./protocol`、`./elements`、`./elements.css`、`./panel`、`./timeline`、`./vite`、`./react`、`./vue`、`./svelte`）へ分割されました。

Before (v0.12.0):

```text
import {
  createMomentary,
  createCanQueryController,
  createClient,
  PROTOCOL_VERSION,
  setUiText,
} from '@vehicle-sil/gui-client';
```

After (v0.13.0):

```ts
import { ActionError, connect, createFront, until, watch } from '@vehicle-sil/gui-client';
import { createMomentary } from '@vehicle-sil/gui-client/ui';
import { createCanQueryController } from '@vehicle-sil/gui-client/can';
import { createClient } from '@vehicle-sil/gui-client/low';
import { PROTOCOL_VERSION } from '@vehicle-sil/gui-client/protocol';
import { setUiText } from '@vehicle-sil/gui-client/elements';

void [
  ActionError,
  connect,
  createFront,
  until,
  watch,
  createMomentary,
  createCanQueryController,
  createClient,
  PROTOCOL_VERSION,
  setUiText,
];
```

### 3. `front.low` の削除とトランスポート注入の `./low` への移動

`Front` から `front.low` が削除され、ルート `connect()` / `createFront()` は `http` / `socket` オプションを拒否します。`getLowClient(front)` と `createFrontWithTransport(...)` を `@vehicle-sil/gui-client/low` から import してください。

Before (v0.12.0):

```text
import { createFront } from '@vehicle-sil/gui-client';

const front = createFront({ baseUrl: 'http://127.0.0.1:8765/', http, socket });
front.low.connect();
void front.low.loadApp();
```

After (v0.13.0):

```ts
import { createFrontWithTransport, getLowClient } from '@vehicle-sil/gui-client/low';
import type { HttpTransport, SocketFactory } from '@vehicle-sil/gui-client/low';

export function createInjected(http: HttpTransport, socket: SocketFactory) {
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    autoConnect: false,
    http,
    socket,
  });
  const low = getLowClient(front);
  low.connect();
  void low.loadApp().catch(() => undefined);
  return front;
}
```

### 4. 接続の所有権（1 `Front` = 1 `GuiClient`）

ブラウザで引数なしの `connect()` を呼ぶとページ共有の単一 `Front` が返ります。URL やオプション付き（`connect(url, opts)` / `createFront(...)`）は独立した `Front` を作るため、生成した所有者が `close()` します。`Front` を**借りる**だけのコンポーネント・サービス・カスタムパネルは自分のハンドル（`inputs.close()`、`stop()`）だけを閉じ、`front.close()` は絶対に呼ばないでください。

Before (v0.12.0):

```text
// 共有 Front を借りたコンポーネントが破棄時にページ全体の接続を閉じてしまう。
export function cleanup(front: Front) {
  front.close();
}
```

After (v0.13.0):

```ts
import type { Front } from '@vehicle-sil/gui-client';

export function mountBorrowed(front: Front): () => void {
  const inputs = front.createManualInputs();
  const stop = front.status.subscribe(() => undefined);
  return () => {
    stop();
    inputs.close();
    // Front を借りている場合は front.close() を呼ばない。
  };
}
```

### 5. ゼロビルドコピー（`chunks/` を含む `client/` 一式）とカスタムパネル

ブラウザ向けバンドルは `chunks/` 配下の共通 ESM モジュールを共有します。単一の `.mjs` ファイルだけをコピーせず、`chunks/` を含む `client/` フォルダ一式を HTML / スクリプトの隣へコピーしてください（`vehicle-sil-gui --web` 配信時は `/vsil/` から直接読めます）。カスタムダッシュボードパネルの `definePanel` は `/vsil/vehicle-sil-gui-client.mjs` ではなく `/vsil/vehicle-sil-gui-panel.mjs` から import します。

Before (v0.12.0):

```text
// vehicle-sil-gui-client.mjs だけのコピーは共通チャンクの import に失敗する。
cp tools/current/client/vehicle-sil-gui-client.mjs ./public/
// ルートのバンドルから definePanel を import している:
import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';
```

After (v0.13.0):

```text
# chunks/ を含む client/ フォルダ一式をコピーする
cp -r tools/current/client ./public/client
```

```js
// vehicle-sil-gui が配信するカスタムパネル
import { definePanel } from '/vsil/vehicle-sil-gui-panel.mjs';
```

### 6. 一時停止中の手動入力の `ManualInputs` 保留と `stepAndRead()` での確認

一時停止中に `inputs.write(ref, value, pin?)`（または `inputs.stage(ref, value, pin?)`）で行った通常入力は、同じ画面の `inputs.step(ms, pin?)` / `inputs.resume(pin?)` が呼ばれるまで `ManualInputs` に保留されます。ステップ後の値確認では、`step()` 完了直後にライブ watch が同期描画されていると仮定せず、`run.stepAndRead(...)` を使ってください。

Before (v0.12.0):

```text
await front.variable('Engine.engine.throttle').write(50);
await front.time.step(20);
console.log(front.variable('Engine.engine.speed').get().value); // まだステップ前の値の可能性がある
```

After (v0.13.0):

```ts
import type { RunHandle } from '@vehicle-sil/gui-client';

export async function stepThrottleAndRead(run: RunHandle) {
  const result = await run.stepAndRead({
    writes: { 'Engine.engine.throttle': 50 },
    stepMs: 20,
    read: { speed: 'Engine.engine.speed' },
  });
  if (result.readings.speed.status === 'observed') {
    console.log(result.time.to_ms, result.readings.speed.value);
  }
  return result;
}
```

### 7. 部分受付と `outcome === 'unknown'`

`ActionError` で `error.outcome === 'unknown'` になった場合や、`stepAndRead()` が `result.status === 'partial'`（または `all_writes_applied === false`）を返した場合、一部の対象 ECU がすでに書き込みを受け付け・適用している可能性があります。無条件の再送や自動進行はせず、先に `error.operation`、`result.writes`、`front.status.get()`、`run.readSnapshot(...)` で現在状態を確認してください。

Before (v0.12.0):

```text
try {
  await front.variable('Engine.engine.throttle').write(50);
} catch {
  await front.variable('Engine.engine.throttle').write(50); // 危険な盲目的リトライ
}
```

After (v0.13.0):

```ts
import { ActionError } from '@vehicle-sil/gui-client';
import type { RunHandle } from '@vehicle-sil/gui-client';

export async function writeSafely(run: RunHandle): Promise<void> {
  try {
    const result = await run.stepAndRead({
      writes: { 'Engine.engine.throttle': 50 },
      stepMs: 20,
      read: { throttle: 'Engine.engine.throttle' },
    });
    if (result.status === 'partial' || !result.all_writes_applied) {
      console.warn(
        'Partial result; inspect per-variable state before retrying:',
        result.writes,
        result.error,
      );
    }
  } catch (error) {
    if (error instanceof ActionError && error.outcome === 'unknown') {
      console.warn(
        'Outcome unknown; inspect current snapshot/operation:',
        error.code,
        error.operation,
      );
      return;
    }
    throw error;
  }
}
```

## 低水準 API と関連ドキュメント

| 知りたいこと                                                                                                                                                                                | ドキュメント                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 低水準 `createClient()`、公開 API 全一覧、`variables.bind()`、`createWaveforms()`、`createVariableEditor()`、`raw` キー、ライフサイクル、開発テスト                                         | [docs/ja/gui-client-low-level.md](../../docs/ja/gui-client-low-level.md)                                   |
| 操作の `reason.code` / `caution.code` 一覧、CSP 制限、ライブポーリングと `--timeline`/`Spy` の境界、自作画面のルール                                                                        | [docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md)、[docs/ja/gui.md](../../docs/ja/gui.md) |
| 独自画面を作成して配信する手順ガイド                                                                                                                                                        | [ブラウザの GUI に自分の画面を作る](../../docs/ja/howto/gui-screen.md)                                     |
| サーバーの HTTP・WebSocket プロトコル仕様                                                                                                                                                   | [gui/protocol/README.ja.md](../protocol/README.ja.md)                                                      |
| ビルド不要の HTML/CSS/JS 独自画面スターター（`<vsil-*>` Web Components）                                                                                                                    | [examples/gui_starter](../../examples/gui_starter/)                                                        |
| `<vsil-*>` を使わない独自 HTML/CSS の実行可能な作例（`view.current_value`・`bindActionButton`・`bindNumberInput`・`bindRange`・`ManualInputs`・`enqueue`・モーメンタリ・`createWaveforms`） | [examples/gui_custom](../../examples/gui_custom/)                                                          |
| Node.js ヘッドレスクライアント例（`run.mjs`、`front.mjs`、`variables.mjs`）                                                                                                                 | [examples/gui_client](../../examples/gui_client/)                                                          |
