# ブラウザの GUI に自分の画面を作る

[English](../gui-custom-screen.md)

`--web` で配信する自分の画面、カスタムパネル、画面なしで GUI サーバーを使うツールを作るためのリファレンスです。GUI サーバーの起動と設定、時間の操作、シナリオ、ECU の変数は [gui.md](gui.md)、標準のサンプルの画面は [gui-screens.md](gui-screens.md) を参照してください。

## 自分の画面を作る

GUI に自分のコードを足す道は 3 つあります。サンプルの画面の何が残るかと、自分のコードが何を受け取るかが違います。

| 道 | 使うとき | 書くもの | 自分のコードが受け取るもの | サンプルの画面 | 出発点 |
|---|---|---|---|---|---|
| カスタムパネル | サンプルの画面に、自分の ECU の部品を足すとき。複数のチームが、それぞれの ECU の部品を持ち寄るときにも合います。 | カスタム要素を定義する ES モジュール。構成ファイルの横の `panels/` に置き、ダッシュボードのファイルに書きます。 | プロパティの `front`（つながった `Front`）、ダッシュボードの項目の `options` と `variables`（`DashboardPanelProps`）。 | 残ります。パネルは「変数」の画面に出ます。 | 「[カスタムパネル](gui-screens.md#カスタムパネル)」 |
| 自分の画面（`--web`） | 画面の全体を、自分の画面に置き換えるとき。 | 静的なファイル。クライアントのライブラリの部品を並べた HTML と、要るならスクリプト（フレームワークは自由）。 | ページの全体。GUI サーバーの origin から、URL にトークンを付けて開かれます。 | 置き換わります。実行の画面、時間の操作、「変数」の画面は、自分の画面に作らなければなくなります。 | ガイド [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) |
| 画面のないツール | テストの駆動や記録を、プログラムからするとき。 | クライアントのライブラリか、サーバーの API を使うプログラム。 | サーバーが表示した、トークン付きの URL（環境変数で渡します）。 | 残ります。ツールは、画面と同じ GUI サーバーを並んで使います。 | 「[画面のないツールから使う](#画面のないツールから使う)」 |

- `--web` に渡すのは 1 つのディレクトリで、GUI サーバーはサンプルの画面の代わりにそれを配信します。2 つ目の GUI サーバーは自分のランチャーを起動するので、1 つ目の実行を見せることはできません。サンプルの画面と自分の画面を同じ実行で並べるには、GUI サーバーを `--web` なしで 1 つ起動し、自分の画面は `--dev-origin` をつけて開発サーバーから配信します（「[開発サーバーを使う](#開発サーバーを使う)」）。
- パネルはサンプルの画面の機能です。`--web` で配信する自分の画面には、自動では付きません。
- 自分の画面は GUI サーバーと同じ origin から開くので、サーバーのセキュリティの検査（トークン、`Host`、`Origin`、CSP）がそのまま適用されます。

自分の画面は、次の 3 つの層のうち、必要なところまで使えば足ります。前の層で書いたものは、次の層でもそのまま使えます。

| 層 | 書くもの | 手に入るもの | 出発点 |
|---|---|---|---|
| 部品だけ（`<vsil-*>`） | HTML と CSS。`<vsil-session>` 内の `<vsil-run-controls>`、`<vsil-slider variable="Engine.engine.throttle">`、`<vsil-value>` のような要素 | 開始と停止、時間の操作、状態、値、スライダー、書き込むボタン、次の実行のシナリオとその結果、実行の時間の軸。スクリプトもビルドも要りません | ガイド [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) と [examples/gui_starter](../../examples/gui_starter/README.ja.md)（ビルド済みツールでは `tools/current/gui_starter/`） |
| 独自 HTML/CSS とスクリプト | `<vsil-*>` を使わない独自 HTML/CSS、または部品と併用するスクリプト（`connect()` / `createFront()`、`view.current_value`、`bindActionButton`、`bindNumberInput`、`bindRange(input, { manual })`、`ManualInputs`、`enqueue`、モーメンタリ、`createWaveforms`） | SDK の順序制御・Pause 一括送信・対象固定を再利用しながら、見た目と部品を自由に設計できます | [examples/gui_custom](../../examples/gui_custom/README.ja.md)（リポジトリ／一致するリリースタグにあり `tools/current/` には未同梱）、`examples/gui_starter/main.js`、[gui/client/README.ja.md](../../gui/client/README.ja.md#標準-web-components-と独自-htmlcss-の選び分け) の「標準 Web Components と独自 HTML/CSS の選び分け」 |
| フレームワークのプロジェクト | ビルドのあるプロジェクトと、ライブラリのパッケージ（`.tgz`） | React、Vue、Svelte、Angular などのテンプレートの中の、同じ部品とライブラリ（部品は custom element です） | [examples/gui_starter/README.ja.md](../../examples/gui_starter/README.ja.md#フレームワークのプロジェクト) の「フレームワークのプロジェクト」（パッケージ、正面の口だけでの実行の一巡、Angular の signal） |

最初の 2 つの層では、部品とライブラリを GUI サーバー（`/vsil/`）から読むので、コピーするものはありません。フレームワークのプロジェクトはパッケージを使います。サンプルの画面（`gui/web` の Angular のアプリ）のコンポーネントを再利用することは、想定していません。部品を使ってください。

配信されるファイル、CSP、トークン、開発サーバー、ライブラリが代行しないルールは、「[自分の画面のリファレンス](#自分の画面のリファレンス)」にあります。


## 自分の画面のリファレンス

`--web` で配信する自分の画面に適用されるルールです。作る手順は、ガイド [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) にあります。

| 調べたいこと | 節 |
|---|---|
| ライブラリのファイルやパッケージの入手 | 「[ライブラリを入手する](#ライブラリを入手する)」 |
| 配信されるファイルと、されないファイル | 「[`--web` で配信するファイル](#--web-で配信するファイル)」 |
| サーバーからライブラリと部品を読む | 「[`vsil/` で配るファイル](#vsil-で配るファイル)」 |
| 画面で使えないもの（インラインのスクリプト、CDN など） | 「[CSP による制限](#csp-による制限)」 |
| トークンの扱い | 「[トークンの受け取り](#トークンの受け取り)」 |
| Vite などの開発サーバーとの併用 | 「[開発サーバーを使う](#開発サーバーを使う)」 |
| 部品（HTML に並べる要素）と、部品が守ること | [gui/client/README.ja.md](../../gui/client/README.ja.md#部品custom-element) の「部品（custom element）」 |
| 部品にないコンポーネントの作り方 | 「[変数のコンポーネントを作る](#変数のコンポーネントを作る)」 |
| ライブラリの型にない、ランチャーの結果のキーを読む | 「[ランチャーの結果を読む](#ランチャーの結果を読む)」 |
| ライブラリが代行しないルール | 「[画面を作るときのルール](#画面を作るときのルール)」 |
| 画面なしで API を使う方法 | 「[画面のないツールから使う](#画面のないツールから使う)」 |
| 既存のローカルタイムラインファイルをブラウザで開く | 起動中の GUI サーバーの `/timeline/`（`--web` 時も利用可）を開き、**ファイルを開く** で読み込む（「[自分の画面に時間の軸を置く](#自分の画面に時間の軸を置く)」） |
| SDK からライブまたは保持済み CAN・J1939 履歴を照会する | `createCanQueryController()`（`@vehicle-sil/gui-client/can`）および `getLowClient(front).queryCanFrames()`・`queryCanJ1939Messages()`（`@vehicle-sil/gui-client/low`）（[gui/client/README.ja.md のレシピ 7](../../gui/client/README.ja.md#7-ライブおよび保持済み-canj1939-履歴の照会createcanquerycontrollergetlowclient)） |
| 操作の `reason.code`・`caution.code` と `--time-policy` | 「[操作の理由コード・注意コードと `--time-policy`](#操作の理由コード注意コードと---time-policy)」 |
| 入力・Step・再開で `ManualInputs` を共有（Angular サービス例含む） | `gui/client/README.ja.md` の「[操作画面ごとに入力をまとめる](../../gui/client/README.ja.md#操作画面ごとに入力をまとめる)」と「[Angular](../../gui/client/README.ja.md#angular)」 |
| `0.16.0` への移行、`sample-provenance-v1`、`view.current_value`、主要独自画面 API | 「[`0.16.0` への移行と主要な独自画面 API](#0160-への移行と主要な独自画面-api)」 |
| v0.12.0 コードから v0.13.0 への移行 | `gui/client/README.ja.md` の「[v0.12.0 からの移行](../../gui/client/README.ja.md#v0120-からの移行)」 |

### ライブラリを入手する

| 形 | ビルド済みのツールでの場所 | リポジトリで作るコマンド（`gui/web` で実行） |
|---|---|---|
| 共通チャンクの ES モジュール（`vehicle-sil-gui-client.mjs`、ほかの公開入口、`chunks/`） | `client/` | `npm run build:client`（`build/gui-client/` にできます） |
| 部品（`vehicle-sil-gui-elements.mjs`。上の入口と共通チャンクを共有します） | `client/` | `npm run build:client`（`build/gui-client/vehicle-sil-gui-elements.mjs` ができます） |
| npm のパッケージ（`vehicle-sil-gui-client-<version>.tgz`） | `client/`（リリースのページと npm のレジストリにも同じファイルがあります） | `npm run pack:client`（`build/gui-client/vehicle-sil-gui-client-<version>.tgz` ができます） |

- **GUI サーバーから**: サーバーは、公開入口（`/vsil/vehicle-sil-gui-client.mjs` や `/vsil/vehicle-sil-gui-elements.mjs` など）と、それらが共有する `/vsil/chunks/` の共通チャンクを配ります。ビルドなしの画面は `/vsil/` から直接 import でき、ファイルを手作業でコピーする必要はありません（`<script type="module" src="/vsil/vehicle-sil-gui-elements.mjs">`、`import { connect } from '/vsil/vehicle-sil-gui-client.mjs'`）。すべてを `/vsil/` から読むか、すべてを 1 組の `client/` の写しから読むかのどちらかにして、混ぜません。場所ごとにモジュールの集まりが別になるので、ライブラリの写しが 2 つあると接続が 2 本になります。「[`vsil/` で配るファイル](#vsil-で配るファイル)」を見てください。
- **`client/` ディレクトリ一式**: 画面の外で動かすツール（Node 22 以上）や、GUI サーバーが配信しない画面のためのものです。共通 ESM チャンク（`chunks/` サブディレクトリ）を含め、相対的な配置を保ったまま `client/` フォルダ一式をスクリプトや HTML の隣にコピーし、`./client/vehicle-sil-gui-client.mjs` のように相対パスで import します。入口の `.mjs` を 1 つだけコピーしても、共通チャンクを相対パスで import するため動きません。
- **パッケージ**: 自分のプロジェクトで、GUI サーバーと同じ版を `npm install @vehicle-sil/gui-client@<version>` でインストールすると、`@vehicle-sil/gui-client` として import できます。`npm install <that .tgz>` や `npm install <its URL>` でもインストールできます。npm のレジストリでは、dist-tag の `latest` が最新のリリース、`next` が最新のプレリリースで（正式版の後は `next` が `latest` より古いので、版は番号で指定します）、どちらもリリースに添付したファイルと同じです。
  - 中身は、共通チャンク ESM 入口（`dist/vehicle-sil-gui-{client,ui,can,low,protocol,elements,panel}.mjs`、`dist/vite.mjs`、`dist/chunks/chunk-*.mjs`、`dist/empty.mjs`、`dist/vehicle-sil-elements.css`、`dist/panel.d.ts`）、型（`types/`。型専用の `./react`・`./vue`・`./svelte` フレームワークアダプタを含む）、`<vehicle-sil-timeline>`（`timeline/`）、`exports` を書いた `package.json`、README、LICENSE で、依存はありません。バージョンは GUI サーバーと同じです。
  - 型は、ブラウザの型（`lib` の `DOM`。`WebSocket` など）を使います。
  - `npm run pack:client` は、作ったパッケージをインストールした形で Node から import し、TypeScript の例を型の解決 `nodenext` と `bundler` で検査してから終わります（さらに `npm run verify:consumers` が実 `.tgz` を Vanilla TS・Angular・React 18/19・Vue 3・Svelte 5 で検証します）。
  - `--out <dir>` で置き場所を、`--version <version>` でバージョンを変えられます（`node gui/client/pack.mjs --help`）。
- 低水準の公開 API 全一覧は [docs/ja/gui-client-low-level.md](gui-client-low-level.md#公開-api) の「公開 API」にあります。

### `0.16.0` への移行と主要な独自画面 API

- **バージョンを揃える（`0.16.0`）**: `0.16.0` へ上げるとき（`0.15.0` または `0.16.0` プレリリースからの移行を含む）は、GUI サーバー（`vehicle-sil-gui`）、ランチャー（`vehicle_sil_launch`）、クライアント（`@vehicle-sil/gui-client@0.16.0`、または `chunks/` を含む `client/` フォルダ一式）を必ず同じ配布バージョンに揃えて更新してください。
- **`sample-provenance-v1` 機能要件（プロトコル版は `7` のまま）**: GUI プロトコル版は `7` のままですが、`view.current_value` を使うには `0.15.0` 以降のサーバー／ランチャーが通知する `sample-provenance-v1` 機能が必要です（未対応時は古い値から推測せず `view.current_value` が `null` のままになります）。
- **現在値・履歴値・入力同期の役割分担**: ライブメーターやゲージは `view.current_value` で直接駆動し（`0`・`false`・確認済み一時停止中の値を保持し、`null` では数値・単位・ゲージバー/針・`aria-valuenow` をクリア）、`view.value` は直近履歴表示専用、`view.display_value` は入力欄同期専用に保ってください。詳しくは `gui/client/README.ja.md` の「[変数 1 つを扱う（`client.variable(ref)`）](../../gui/client/README.ja.md#変数-1-つを扱うclientvariableref)」を参照してください。
- **主要な独自画面 API への入口**:
  - 一時停止中の保留入力診断と破棄: `manual.pendingTarget(ref)`、`manual.discardPending()`、`manual.queuedFailure.timeOutcome`（`gui/client/README.ja.md` の「[操作画面ごとに入力をまとめる](../../gui/client/README.ja.md#操作画面ごとに入力をまとめる)」）。
  - 個別 ECU の起動・停止: `@vehicle-sil/gui-client/ui` の `createPeerControlView(front)`（共有 `tracker` 省略時は内部所有の `PeerOpTracker` を自動管理し、`executeAction()`・`clearProblem()`・ジェスチャ固定 `bindButton(button, { peer, startOptions?, isValid?, onResult?, onError?, signal?, root? })` を提供）と `front.run.startPeer` / `stopPeer`（`gui/client/README.ja.md` の「[再利用可能なビュー補助関数・カスタムパネル・タイムライン解析](../../gui/client/README.ja.md#再利用可能なビュー補助関数カスタムパネルタイムライン解析)」および「[React 18・19](../../gui/client/README.ja.md#react-1819)」）。React ではボタン専用コンポーネント＋`useEffect`（または安定したキャッシュ済みコールバック ref）で結線し、押下中に解除・再結線してクリックを消失させるインラインコールバック ref（`ref={bindPeerRef(peer)}`）は避けてください。
  - 非補間ライブ波形（`createWaveforms` + `toWaveformSegments`）: `@vehicle-sil/gui-client/ui` の `createWaveforms()` が返す `HistoryPoint[]` では、連続性の区切りが点側に付きます（`gapBefore?: true`、`gapKind?: WaveformGapKind`。`WaveformGapKind` は `'peer-change' | 'peer-disconnected' | 'resync' | 'unavailable'`）。この配列を `toWaveformSegments(points, { fromMs?, toMs?, booleanAsNumber? }?)`（`@vehicle-sil/gui-client/ui`）へ渡すと、**区間**側に `WaveformSegment.gapBefore?: WaveformGapKind` を持つ `WaveformSegment[]` が返ります（スキップされる `null`/非有限値/除外 bool をまたいで区切り原因を引き継ぎ、単独の `null` 分割では `segment.gapBefore` は省略）。停止前と再起動後が同値（例: 停止前 `20`・再起動後 `20` で `gapBefore: true, gapKind: 'peer-change'`）でも、線を結ばず 2 区間に分離します（[docs/ja/gui-client-low-level.md](gui-client-low-level.md#自作画面の波形変数編集シナリオ補助カスタムパネル)）。
  - バス別ゲートの 3 区分とボタン結線（`createBusGates`）: SDK の `BusGateMode`（`'connected' | 'rx-cut' | 'tx-cut' | 'disconnected' | 'unknown'`）と標準 Angular GUI の表示ラベルを混同しないでください。親 `ecu.connected === false` の全体遮断時は `row.state.overriddenByEcu` が `true`（実効 TX/RX はともに `false`）となり、標準 Angular GUI の表示名は `'ecu-disconnected'`（「ECU全体断中」）になりますが、`row.state.mode` には個別バスの設定がそのまま残ります。ECU の Control 切断時は `row.block === 'peer-disconnected'`（`state.overriddenByEcu` とは別）です。独自画面のモードボタンにはジェスチャ固定の `busGates.bindButton(button, { peer, network, mode, isValid?, onError?, signal?, root? })` を使えます（同一ボタンへの再バインドは自動置換され、`busGates.close()` で全ボタンが解除されます）。
  - 独自 HTML/CSS バインダー・波形・CAN 複製・リロード復帰: `bindActionButton`、`bindNumberInput`、`copyPublicCanFrame`、非補間 `createWaveforms` セグメント（`toWaveformSegments`）、および `front.controls` / `front.status` / `front.variable()` / `ManualInputs` による実行中リロード復帰（[examples/gui_custom/README.ja.md](../../examples/gui_custom/README.ja.md) および `gui/client/README.ja.md` の「[再利用可能なビュー補助関数・カスタムパネル・タイムライン解析](../../gui/client/README.ja.md#再利用可能なビュー補助関数カスタムパネルタイムライン解析)」）。

### `--web` で配信するファイル

`--web` に渡すのは、画面のビルドの出力のディレクトリ（Angular のビルドなら `dist/<project>/browser`。ほかのツールは名前が違います）です。`--web` を指定しなければ、サンプルの画面を配信します。

| 渡したディレクトリ | 動作 |
|---|---|
| `index.html`（シンボリックリンクでないファイル）がない | 何を渡すかを表示して、終了コード 2 で終わります。 |
| `package.json` か `node_modules` がある（ビルドの出力でなく、プロジェクトそのもの） | 同じく、終了コード 2 で終わります。 |

**信頼**: 画面のファイルは、トークンなしで読めます（ブラウザはページとスクリプトの読み込みにトークンを付けられないため）。同じ PC のほかのプロセスも読めるので、秘密をビルドの出力に入れないでください。ほかの人が書ける場所（共有のディレクトリ、`/tmp` の下など）を `--web` にしないでください（そこに置かれたスクリプトは、画面としてトークンを持って動きます）。`--allow-command-changes` では、画面のコード（とそこに紛れ込んだもの）が、コマンドの変わる構成ファイルを保存できるので、あなたとして任意のコマンドを実行できます（「[セキュリティ](gui.md#セキュリティ)」）。

**配信するファイル**: 配信するのは、そのディレクトリの中のファイルだけで、種類は拡張子で決めます。

| 対象 | 動作 |
|---|---|
| 拡張子が `.html`、`.js`、`.mjs`、`.css`、`.json`、`.map`、`.webmanifest`、`.txt`、`.svg`、`.ico`、`.png`、`.jpg`、`.jpeg`、`.gif`、`.webp`、`.avif`、`.woff`、`.woff2`、`.ttf`、`.otf` のファイル | 配信します。 |
| ほかの拡張子、`..` と絶対パス、`.` で始まる名前（隠しファイルと隠しディレクトリの中） | 配信せずに 404 を返します。 |
| シンボリックリンク（ディレクトリの中を指すものも）とジャンクション、同じファイルの別の名前（Windows の短い名前など） | 配信せずに 404 を返します。 |
| 64 MiB を超えるファイル | そのことを書いた 404 を返し、標準エラーにも 1 行出力します（ビルドで分割するか、ソースマップを外します）。 |
| 隣の圧縮したファイル（`.gz`、`.br`） | 使いません。 |

ファイルは開いてから、確認したものと同じかを確認し直します（確認した後にリンクへ差し替えられても読みません）。

**拡張子のないパス**: `/settings/foo` のようなパスは、画面のルーティング用です（1 つのページで動く画面のため）。

| リクエスト | レスポンス |
|---|---|
| ブラウザがページを読み込むとき（アドレスの入力、リンク、再読み込み） | `index.html` を返します。 |
| ページの読み込みでないリクエスト（`fetch` など） | 404 です（API の URL を画面のパスの下に作ってしまったとき、JSON の代わりにページが返らないように）。 |
| 拡張子のあるパスで、ファイルがない | 404 です。 |

- ページの読み込みかどうかは、`Sec-Fetch-Mode: navigate`、それを送らないブラウザでは `Accept` に `text/html` があるかで判定します。
- 拡張子のないファイルは、あっても配信しません。
- ルートの直下の `api/`、`ws`、`panels/`、`timeline/`、`vsil/`、`can-exports/` はサーバー自身の組み込みルートなので、画面のパスに使えません（これらの組み込みルートは `--web` で独自画面を配信するときも利用でき、`/timeline/` から既存のローカル `.timeline.json` を開くこともできます）。

**キャッシュと Service Worker**: 画面のファイルには `Cache-Control: no-cache` を付けます（ブラウザは毎回確認するので、ビルドし直したらページを読み込み直せば新しいものが表示されます）。Service Worker は登録できません（`Service-Worker: script` の付いたリクエストは 404）。登録した Service Worker は、後で同じポートで起動したサーバーでも古い画面を表示し、その画面が新しいトークンを受け取ってしまうためです。

**`baseUrl`**: クライアントの `baseUrl` は、サーバーのルートにします（`createClient({ baseUrl: new URL('/', location.href).href, ... })`）。`document.baseURI` は、`<base href="/">` のないページでは、そのときの画面のパス（`/settings/foo` など）になり、API の URL が `/settings/api/app` になってしまいます（サンプルの画面は `<base href="/">` を持つので、`document.baseURI` を使っています）。

### `vsil/` で配るファイル

サーバーは、自分の画面に client ライブラリと部品を配ります。ヘッダーはサンプルの画面と同じで、トークンは要りません（公開のライブラリのコードなので、時間の軸のページと同じ扱いです）。`--web` のディレクトリに `vsil/` があっても、`vsil/` はサーバーのもので、そのディレクトリのファイルは配りません。

| リクエスト | 応答 |
|---|---|
| `GET /vsil/vehicle-sil-gui-client.mjs` | 高水準ルート client ライブラリ（`text/javascript`）。 |
| `GET /vsil/vehicle-sil-gui-{ui,can,low,protocol,panel}.mjs` | 追加の公開入口（`ui`・`can`・`low`・`protocol`・`panel`）。`/vsil/chunks/` 配下の共通 ESM チャンクを共有します。 |
| `GET /vsil/vehicle-sil-gui-elements.mjs` | `<vsil-*>` カスタム要素。上の各入口と共通 ESM チャンクを共有します。 |
| `GET /vsil/vehicle-sil-elements.css` | ゼロビルド画面向けの任意ベースライン CSS（`text/css`、`[hidden]`・`.tabnum`・注意／エラー状態・`forced-colors` 対応）。 |
| `GET /vsil/panel.d.ts` | `definePanel` / `PanelVariableHandle` を使うゼロビルドのカスタムパネル向け TypeScript 型定義ファイル（`text/plain`）。 |
| `vsil/` の下のほかの名前（ディレクトリの別のファイル、大文字小文字の違い、`..` や符号化したパス） | 404。配るのは上の静的ファイルとマニフェスト登録済みの `chunks/chunk-*.mjs` だけで、リクエストからパスを組み立てません。 |
| ファイルがビルドされていない（リポジトリでは `build/gui-client/`） | 中核の 2 ファイル（`vehicle-sil-gui-client.mjs` と `vehicle-sil-gui-elements.mjs`）の名前と、すること（リポジトリでは `gui/web` で `npm ci && npm run build:client`、ビルド済みのツールの圧縮ファイルでは展開し直す）を書いた 404。サーバーはリクエストのたびに探し直すので、起動した後に作ったビルドも見つかります。最初にそのリクエストを受けたときに、標準エラーにも同じことを、探した 2 つの場所とともに 1 回だけ書きます。ビルド済みのツールの圧縮ファイルでは、GUI の中にあります。 |

### CSP による制限

自分の画面にも、サンプルの画面と同じセキュリティの検査が適用されます（「[セキュリティ](gui.md#セキュリティ)」）。API と WebSocket はトークンがないと応答せず、`Host` と `Origin` を検査し、ほかの origin からのリクエスト（CORS）には応答しません。画面のファイルには、次の CSP が付きます。

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'
```

| 対象 | 使えるもの | 使えないもの |
|---|---|---|
| スクリプト | ファイルから読み込むもの | インラインの `<script>`、`onclick="..."` などの属性、`eval` と `new Function` |
| ほかの場所（CDN など） | なし | スクリプト、スタイル、フォント、画像の読み込みと、接続 |
| スタイル | ファイル、`<style>`、`style` の属性 | なし |
| 画像 | 同じ origin と `data:` の URL | `blob:` の URL |
| フォント | 同じ origin | `data:` のフォント |
| そのほか | なし | WebAssembly、`blob:` の URL の Worker、フォームの送信、frame、Service Worker |

- テンプレートを実行時に組み立てる作り方（Vue のテンプレートを実行時にコンパイルするビルドなど）は使えないので、ビルドの時点でコンパイルします。
- `<form>` は、`submit` の処理で `preventDefault()` を呼べば使えます（どこにも送りません）。欄を Enter で送るときは、これがいちばん簡単です。日本語入力の変換を確定する Enter では、ブラウザーは送信しません（Enter の `keydown` で送る作りは、`isComposing` を見ないと、確定の Enter でも送ります）。
- **外部 CDN**: CDN から読み込んでいたパッケージは npm でインストールし、`--web` のビルド出力に含めます（外部オリジンは `default-src 'self'` でブロックされます）。
- **ローカルフォント（`font-src 'self'`）**: `data:` URL のフォントと外部フォントホスト（Google Fonts 等）はブロックされます。`.woff2`・`.woff`・`.ttf`・`.otf` は `--web` ディレクトリ内の静的ファイルとして出力してください（Vite では `build: { assetsInlineLimit: 0 }` を設定するなど、フォントが CSS へ `data:` URL としてインライン展開されないようにします）。
- **ローカル画像（`img-src 'self' data:`）**: 同一オリジンの画像ファイル（`.svg`・`.png`・`.jpg`・`.jpeg`・`.gif`・`.webp`・`.avif`・`.ico`）と `data:` URL は許可されますが、`<img>` 向けの `blob:` URL と外部画像ホストはブロックされます。描画画像には `URL.createObjectURL` ではなく静的ファイルまたは `data:` URL を使ってください（JSON/YAML 保存用の `<a download>` にだけ `URL.createObjectURL` を使うのは動作します）。
- **インラインスタイル（`style-src 'self' 'unsafe-inline'`）**: `<style>` タグと `style="..."` 属性は許可されます（Angular・Vue・Svelte のコンポーネントスタイルや CSS-in-JS の実行時スタイル注入に対応）。一方 `script-src 'self'` によりインラインの `<script>` や `onclick="..."` 等の HTML イベント属性は引き続きブロックされます。
- 画面を frame に入れることはできません（ほかのページの中にも、自分の画面の `<iframe>` の中にも。どのレスポンスにも `X-Frame-Options: DENY` と `frame-ancestors 'none'` が付きます）。
- CSP を変える方法はありません。この範囲で動かない画面は、何が必要かを issue に書いてください。

### トークンの受け取り

| 段階 | 起きること |
|---|---|
| サーバーの起動 | 起動のたびに作るトークンを、表示する URL（`http://127.0.0.1:<port>/#token=<token>`）の `#` の後ろに付けます。 |
| 画面の最初の処理 | `takeToken(window)` を呼ぶと、URL の `#token=` を読み、すぐに URL から消し、タブの sessionStorage（キーは `TOKEN_STORAGE_KEY`）に置いて返します。 |
| 再読み込み | `takeToken(window)` は、sessionStorage のトークンを返します。 |
| クライアントの作成 | トークンを `createClient({ token })` に渡せば、ライブラリが API には `Authorization: Bearer`、WebSocket には最初のメッセージで送ります。 |
| トークンの拒否（サーバーを起動し直した、など） | `client.session.rejected` が真になり（WebSocket）、HTTP のリクエストは状態 401 の `HttpError` で拒否されます。 |

- URL の `#` の後ろはサーバーに送られず、アクセスのログにも残りません。
- URL から消すのは `history.replaceState` で、タブの「戻る」「進む」の履歴からも消えます。ブラウザの閲覧履歴には、開いた URL が残ることがあります。
- URL にも sessionStorage にもなければ `takeToken` は `null` を返すので、「サーバーが表示した URL から開く」と表示します。
- 画面のルーティング（router）が URL を書き換えると `#token=` が消えるので、ルーティングを開始する前に呼びます。
- トークンを URL の query、ログ、画面の表示に出さないでください。
- トークンを拒否されたら、サーバーが新しく表示した URL から開き直します。同じポートで既に開いているタブへ新しい `#token=...` URL を貼り付けてもハッシュ変更だけで再読込されないため、新しいタブで開くか、貼り付け後にページを再読み込みしてください。

### 開発サーバーを使う

画面を作っている間は、自分の開発サーバー（Vite など。保存すると画面が更新される）で画面を配信し、API（`api/` と `ws`）だけを GUI サーバーへ転送します。GUI サーバーは `--dev-origin` で、開発サーバーからのリクエスト（開発サーバーの `Host` と `Origin`）も受け付けます。開発サーバーは `127.0.0.1` で待ち受けさせます（`--dev-origin` は `http://127.0.0.1:<port>` の形だけです）。

```js
// vite.config.js — /api、/ws（ws: true）、/vsil、/timeline、/panels、/can-exports を転送
import { vehicleSilViteProxy } from '@vehicle-sil/gui-client/vite';

export default {
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: vehicleSilViteProxy('http://127.0.0.1:8765'), // GUI サーバーの --port
  },
};
```

```sh
uv run vehicle-sil-gui --port 8765 --dev-origin http://127.0.0.1:5173 simulation.yaml
```

上のコマンドは、リポジトリで実行する形です。ビルド済みのツールでは、`uv run` を付けずに `vehicle-sil-gui --port 8765 ...` とします。

> [!IMPORTANT]
> **`url` ではなく `dev_url`（`#token=...` 付き）を開いてください:** `--dev-origin` を指定すると、GUI サーバーは 2 つの URL を出力します（標準エラーの `dev_url`: `http://127.0.0.1:5173/#token=...`、`--json` では `"dev_url"`、および標準出力の `url`: `http://127.0.0.1:8765/#token=...`、`--json` では `"url"`）。開発サーバーのページを GUI サーバーへ接続して認証させるには、**`url` ではなく `#token=...` 付きの `dev_url` をブラウザで開く必要があります**（`--no-auth` 指定時を除く）。`url` を開くと GUI サーバー自身の画面が開き、`#token=...` なしで `http://127.0.0.1:5173/` を開くと origin ごとのトークンがなく接続できません。

- GUI サーバーは、開発サーバーを通す URL（`http://127.0.0.1:5173/#token=...`）を標準エラーに出力し（`--json` では `dev_url`）、ブラウザでそれを開きます。
- GUI サーバーは、自分の画面（サンプルの画面か、`--web` の画面）も、標準出力の URL（`--json` では `url`）でそのまま配信します。そのため、作っている自分の画面の横に、同じ実行のサンプルの画面を開いておけます。その URL を `#token=...` ごと別のタブに貼ります（タブはトークンを origin ごとに持つので、ページごとに自分の URL が要ります）。
- GUI サーバーを頻繁に再起動するローカル開発では、`--no-auth` を付けると再起動のたびに新しい `#token=...` の URL を開き直さずに済みます（`127.0.0.1`、`Host`、`Origin`、非 CORS、`--root` の検査は残りますが、同じ PC 上の任意のローカルプロセスが API を呼べます。[セキュリティ](gui.md#セキュリティ)）。
- 開発サーバーのポートで、開発サーバーより先に別のプログラム（同じ PC のほかの利用者のものも）が待ち受けていると、そのページがトークンを受け取ります。開発サーバーが `strictPort` で待ち受けを始めてから GUI サーバーを起動し、開いたページが自分の開発サーバーのものかを確認します。
- 開発サーバーが配信するページには GUI サーバーの CSP が付きません。Vite の HMR を壊さずに開発中に CSP 違反を早く見つけるには、`vite.config.js` の `server.headers` に report-only ヘッダーを足し、仕上げは引き続きビルドして `--web` で確認します。

```js
headers: {
  'Content-Security-Policy-Report-Only':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'",
},
```

- Vite で独自画面をビルドするときは、トップレベル `await` を使わない `createFront()` を使うか、トップレベル `await connect()` を使う場合に `vite.config.js` で `build: { target: 'es2022' }`（ES2022 以上）を設定してください。
- サンプルの画面の開発（`ng serve`）も同じ形です（`gui/web/proxy.conf.mjs`）。

### 変数のコンポーネントを作る

スライダー、スイッチ、ランプのように、変数 1 つを表示して書き込むコンポーネントのロジックは、ライブラリの `client.variables.bind(ref, options)` が持っています。フレームワークに依存しないので、自分の画面のコンポーネントは、返る `state`（`Readable`）を描き、`write(value)` を呼ぶだけで作れます。

| `state` のフィールド | 内容 | コードで比較する値 |
|---|---|---|
| `info`、`reading` | 変数の定義と、最後の値（いつの値かつき） | なし |
| `condition` | 値の状態 | `condition.kind`: `unavailable`、`missing`、`waiting`、`live`、`paused`、`stale`、`ended` |
| `block` | いま書き込めない理由（書き込めるなら `null`） | `read-only`、`disconnected`、`ended`、`not-ready`、`missing`、`peer-disconnected`、`launcher`（ランチャーが書き込みを受けない、または受けるとまだ言っていない。理由は `launcherReason`）、`parameter`、`no-range`、`no-value` |
| `writeStatus`、`pending` | 最後の書き込みの状態と、送って結果を待っている値 | `writeStatus.kind`: `idle`、`sending`、`queued`、`applied` など |

`condition.kind` の意味は次のとおりです。`block` と `writeStatus` の値の意味と細かいルールは、[docs/ja/gui-client-low-level.md](gui-client-low-level.md#コンポーネントを作るbind) の「コンポーネントを作る（`bind`）」にあります。

| `condition.kind` | 意味 |
|---|---|
| `unavailable` | 変数の機能が使えない（実行していない、など） |
| `missing` | この実行にない変数 |
| `waiting` | まだ値がない |
| `live` | 動いている途中の値 |
| `paused` | 止まっている時刻の値 |
| `stale` | 古い値（理由つき） |
| `ended` | 終わった実行の最後の値 |

- 書き込みは、変数ごと・実行ごとに 1 つにまとめます。同じ変数を何か所で `bind` しても重ねて送らず、どこからも同じ状態が見えます。
- サーバーが前の書き込みを受け取るまでの次の値は、最後の 1 つだけを覚えて後から送ります。
- 応答がなかった書き込みを、自動で送り直すことはしません。
- 変数の時系列のグラフには、`{ history: 600 }` で作ります。`history()` が点（`sampleMs`、`value`）を古い順に返すので、好きな描画のコードで描きます。点はライブラリが持ちます。上限は [docs/ja/gui-client-low-level.md](gui-client-low-level.md#履歴) の「履歴」にあります。走っている間の値をグラフにする部品はありません。`<vsil-timeline>` が見せるのは、実行の後の、シナリオの値です。
- コンポーネントが多い画面では、`{ visible: false }` で作って `setVisible()` を呼ぶと、見えているコンポーネントだけが値を受信します。
- 部品 `<vsil-value>`、`<vsil-slider>`、`<vsil-number>`、`<vsil-select>`、`<vsil-switch>`、`<vsil-write>` が、よく使うコンポーネントをまかない、この API の上に作ってあります（動く見本は `gui/client/src/elements/variable-parts.ts`）。部品にない独自コンポーネント（ライブグラフや複数変数を扱う部品など）には `bind` を使います。サンプルの画面のコンポーネント（Angular）も、この API を signal に変換して使っています（「[コンポーネントを追加する](gui-screens.md#コンポーネントを追加する)」）。
- 高水準 `Front` の画面で連続スライダー（`<input type="range">`）を扱うときは、1 操作画面につき 1 つの `front.createManualInputs()` と組み合わせた `front.variable(ref).bindRange(input, { manual })` を推奨します。ドラッグ中の `min`/`max`/`step`/`value` 上書きを防ぎ、操作中の Run/peer 世代を固定し、末尾 `change` での二重送信を避けられます。

### 部品のスタイリングと書き込みイベントの購読

`<vsil-slider>`、`<vsil-number>`、`<vsil-select>`、`<vsil-switch>`、`<vsil-write>`、`<vsil-bus-gates>` は、バブリング・composed のカスタムイベント（`vsil-write-queued` と `vsil-write-result`）を発火し、`data-write-status`（`idle`、`sending`、`queued`、`applied`、`not-applied`、`unknown`）を更新します。部品を書き換えずに書き込み結果のログ記録・トースト表示・保留中や失敗時の装飾を行えます。

```js
// 部品に直接、または親コンテナで購読できる（両イベントともバブリング・composed）。
const panel = document.querySelector('#controls-panel');
panel.addEventListener('vsil-write-queued', (event) => {
  const { seq, peer, name, value } = event.detail; // WriteQueuedInfo
  console.log(`Queued #${seq}: ${peer}.${name} = ${value}`);
});
panel.addEventListener('vsil-write-result', (event) => {
  const outcome = event.detail; // WriteOutcome (WriteSuccess | WriteFailure)
  if (outcome.ok) {
    console.log(`Applied #${outcome.seq} at ${outcome.applied_at_ms} ms (late=${outcome.late})`);
  } else {
    console.error(`Write failed (${outcome.error.code}): ${outcome.error.message}`);
  }
});
```

操作部品と変数部品は、理由テキストを `aria-describedby` で紐づけた `<small class="vsil-why">` と `<small class="vsil-note">` に出します。空の説明や自明な `QUIET` コード（`not-running`、`offline`、`connecting`、`already-running`、`paused`、`not-paused`、`not-stopping`、`already-stopping`、`starting`、および `<vsil-write>` の `already`）には HTML の `hidden` 属性が付くため、スクリーンリーダーには読まれつつ見た目のレイアウトを崩しません。CSS で `.vsil-why` / `.vsil-note` に `display` 等を当てるときは、非表示の `QUIET` 説明を誤って表示しないよう必ず `:not([hidden])` と組み合わせてください（[examples/gui_starter/style.css](../../examples/gui_starter/style.css) も参照）。

```css
/* [hidden] の説明は非表示のまま保ち、表示中の理由だけ装飾する */
.vsil-why:not([hidden]),
.vsil-note:not([hidden]) {
  margin-left: 0.4rem;
  font-size: 0.85em;
  color: light-dark(#555, #bbb);
}
[aria-disabled='true'] {
  opacity: 0.5;
}
[data-write-status='sending'],
[data-write-status='queued'] {
  opacity: 0.75;
}
[data-write-status='applied'] {
  outline: 1px solid light-dark(#1b7a3d, #6ee7a0);
  outline-offset: 2px;
}
[data-write-status='not-applied'],
[data-write-status='unknown'] {
  outline: 1px solid light-dark(#b00020, #ff8a80);
  outline-offset: 2px;
}
```

ベースライン CSS（`vehicle-sil-elements.css`。npm では `@vehicle-sil/gui-client/elements.css`）は、I/O はあるが ECU が今は使っていない変数の部品（`data-availability="inactive"`）も薄く表示します。薄くするのは `<vsil-value>`・`<vsil-meter>`・`<vsil-slider>`・`<vsil-number>`・`<vsil-select>`・`<vsil-switch>`・`<vsil-write>` の値と操作部分だけで（`opacity: 0.65`）、詳細度 0 の `:where(...)` で書かれ `!important` は使いません。ON の `<vsil-switch>` は白い文字を読みやすくするため、不透明のままグレースケールで表示します。操作はそのままできます。注記・警告・フォーカスの輪郭は薄くならず、`data-stale`・書き込みの保留中（`sending` / `queued`）・無効な操作部分・`forced-colors` とは重ねて薄くなりません。部品が `active` か `unknown` に戻れば元に戻ります。レイヤーなしのふつうのセレクターなら、スタイルシートの順序に関係なく上書きできます（例: `vsil-value output { opacity: 0.4; }`）。薄表示をやめるには:

```css
/* 基準スタイルによる inactive の変数の薄表示をやめる */
:is(vsil-value, vsil-meter, vsil-slider, vsil-number, vsil-select, vsil-switch, vsil-write)
  :is(output, meter, input, select, button, .vsil-unit) {
  opacity: 1;
}
vsil-switch button {
  filter: none;
}
```

### 自分の画面に時間の軸を置く

要素 `<vehicle-sil-timeline>` は、時間の軸のファイルを自分の画面に描きます。手順と値の図、失敗、表を、時間の軸のページと同じに出します。標準のカスタム要素なので、素の HTML でもフレームワークでも使えます（試験で確かめている手本は下の Angular。React は「[React で使う](#react-で使う)」）。スクリプトを 1 つ読み、タグを 1 つ置きます。

```html
<script src="/timeline/vehicle-sil-timeline.js"></script>
<vehicle-sil-timeline src="/api/timeline/3"></vehicle-sil-timeline>
```

| 要素を手に入れる所 | ファイル |
|---|---|
| GUI サーバーが配る画面（`--web`、カスタムパネル） | サーバーの `timeline/vehicle-sil-timeline.js`（画面のファイルと同じく、トークンなしで配ります） |
| ビルド済みのツール | `client/vehicle-sil-timeline.js`。型は `client/vehicle-sil-timeline.d.ts` |
| クライアントのライブラリの npm パッケージ | `import '@vehicle-sil/gui-client/timeline'`（型つきの ES モジュール。DOM がある環境で `<vehicle-sil-timeline>` を定義し、ヘッドレス解析関数 `readTimeline`、`buildModel`、`modelMetadata`、`valueAt`、`availabilityAt`、`decodeJ1939Id`、`filterCanFrames`、`filterEcuEvents`、`diffTimelines`、`earliestDivergenceMs`、`isWallClockVariable`、`WALL_CLOCK_VARIABLES`、`TIMELINE_MESSAGES` と要素・イベント・モデル型を export します） |
| リポジトリ | `build/gui-timeline/vehicle-sil-timeline.js` と `.d.ts`（`npm --prefix gui/web run bundle:timeline` で生成）。最小のページは `build/gui-timeline/example.html` |

- **既存のローカルタイムラインファイルを開く**: `vehicle-sil-gui` が起動中であれば（`--web` 配信時も含む）、ブラウザで `http://127.0.0.1:<port>/timeline/` を直接開き、**ファイルを開く**（またはドラッグ＆ドロップ、**基準と比較…**）で保存済みの `.timeline.json` をトークンなしで閲覧できます。
- GUI サーバーの実行: `src` は、`/` とセッションの要約のトップレベル `timeline_url`（ライブラリでは `front.timeline_url` / `session.timelineUrl`）で、`await front.timeline()` で JSON を直接取得することもできます。手動実行で変数の `series[]` を残すには `record: [...]` の指定が必須です（`record_can: true` 単独では CAN フレームのみ記録され `series: []` になります）。スクリプトなしなら、要素を `<vsil-timeline>`（クライアントライブラリの部品。`examples/gui_starter/index.html` のとおり）の中に置きます。部品が認証付きクライアント（`client.timeline()`）でタイムライン JSON を取得して内部の `<vehicle-sil-timeline>` の `data`（と `hidden`）に設定し、`client.timeline_url` が `null` になると進行中の取得を中断して `data = null` で解放します。`<vehicle-sil-timeline>` が未定義のときは `data-timeline="missing-element"` を付けて 1 回だけコンソール警告を出します（定義されると `shown` へ自動更新）。ほかの属性は自分で決められます。
- トークン: 要素は、プロパティの `token`、なければ GUI の画面がタブに持つトークン（ライブラリの `takeToken` がそこに置きます）を、`Authorization: Bearer` で送ります。トークンがないとサーバーは 401 を返し、要素がそう言います。
- `src` は、ページと同じサーバー（同じ出どころ）を指す必要があります。要素は転送をたどりません（トークンとヘッダーを別のアドレスへ送らないため）。転送されたときは、そう言います。ほかの所のファイルは、自分で取得して `data` に渡します。
- 要素は、インラインのスタイルを許さない CSP（`style-src 'self'`。GUI サーバーのものはこれより緩い）の下でも動きます。CSS は `<style>` の要素ではなく、組み立てたスタイルシート（constructable stylesheet）で入れます。
- `src` を読んでいる間、要素は `aria-busy="true"` を持ち、前に出していたファイルを薄く出します。

グラフにマウスを重ねると、同じ仮想時刻での各信号の値が波形の横に出ます。プロットをクリックするとカーソルを固定できます。マウスとキーボードの操作、色、`Δt` は「[ロジックアナライザー](gui.md#ロジックアナライザー)」にあります。書き込みとサンプルの両方が記録されていれば、「送った値」と「見た値」を表示します。その時刻の値がなければ「—」を表示します。

手順（イベント）レーンは同じ仮想時刻軸のまま波形レーンの下に配置されます（手順がない記録では省略されます）。同一仮想時刻に開始する複数イベントは縦のタイ線と `×N` バッジで示され、グラフ下の手順の詳細トレイに同時刻のすべてのイベントを並べ、表示順は因果関係を示さないことを明記します。各変数レーンの見出しにある `×` ボタンは、キャンセル可能な `variablehide` 事象を出します（`variables` を外部制御していない場合は要素内でレーンを隠し、インライン復元チップを出します）。いずれもズーム・カーソル・手順の選択を維持します。

変数同士の比較（`compare[].variable`）では、数値レーンでも `bool` / `enum` レーンでも、右辺変数の記録された `sampled` 値をゼロ次ホールドのスライスとして追従する動的許容帯を描きます。1 つの条件に複数の比較がある場合はスライスごとに積集合を描き、空集合となる区間は塗りません。右辺変数のサンプルが未着の区間、ファイルの上限でサンプルが欠落した区間（`dropped`）、および `during` モードで `from_ms` より前のサンプルしかない区間も帯として塗りません。変数間比較が失敗すると、失敗バナーに両辺の値とサンプル時刻が表示され、左辺レーンと未達右辺レーンの双方に失敗マーカーが付きます。JavaScript の数値は `±9007199254740991` を超える 64 ビット整数を丸めるため、丸めが生じた場合は注記を出し、失敗メッセージ上で正確な 64 ビット整数を確認できます。

下の設定は、どれも要素を置いた後に変えられます。同時に変えたものは、まとめて 1 回で描き直します。単純な設定は、属性（ケバブケース）とプロパティ（キャメルケース）の両方です。オブジェクトはプロパティだけです。使えない値（数でない数、知らない `hide` の語や `theme`、`to` より前でない `from`）は使わず、ブラウザーのコンソールに警告を出します。`variables` の名前のうち、どの変数にも当たらないものは、図の上に出します。

| 属性 | プロパティ | 型 | 既定 | 働き |
|---|---|---|---|---|
| `src` | `src` | 文字列 | なし | ページと同じサーバーの、時間の軸のファイルのアドレス。変えると読み込みます |
| `file-name` | `fileName` | 文字列 | サーバーが付けた名前、なければ `src` の最後の部分 | ファイルの名前として出すもの |
| `compare-src` | `compareSrc` | 文字列（セッターは `string \| null \| undefined` 許容） | なし | 同一オリジンの基準タイムラインファイルのアドレス。基準波形をゴースト重畳します |
| `compare-file-name` | `compareFileName` | 文字列（セッターは `string \| null \| undefined` 許容） | サーバーが付けた名前、なければ `compare-src` の最後の部分 | 基準ファイルの名前として通知するもの |
| | `data` | オブジェクトか文字列 | `null` | ファイルそのもの（読み取った JSON か、その文字列）。`null` でない間は、`src` の代わりにこれを出します |
| | `compareData` | オブジェクトか文字列 | `null` | 基準タイムラインファイルそのもの（読み取った JSON か、その文字列）。`null` でない間は、`compareSrc` の代わりにこれを重畳します |
| | `token` | 文字列 | タブにある GUI のトークン | `src` と `compareSrc` と一緒に送るトークン。ページのマークアップに出ないように、プロパティだけです |
| | `headers` | オブジェクト | `null` | `src` と `compareSrc` と一緒に送る、ほかのリクエストヘッダー（値は文字列）。自分のサーバーの後ろにあるファイル用 |
| `lang` | `lang` | `'en'`、`'ja'`、または `messages` の言語 | ブラウザーの言語、なければ `'en'` | 文の言語（属性と JS プロパティの両方に対応） |
| | `messages` | オブジェクト | `null` | 足す・変える文: `{ <言語>: { <キー>: <文か関数> } }`。キーは `VehicleSilTimeline.MESSAGES.en` のもの（スクリプトを読むと `globalThis` にあります。元は `gui/timeline/src/messages.ts`）。ここの言語は `lang` に書けます。ない文は英語で出します |
| `cursor` | `cursor` | 数（ms） | なし | カーソルの時刻 |
| `step` | `step` | 数 | なし | 選んだ手順（その `index`）。図と表で印を付け、そこを出します |
| `from`、`to` | `from`、`to` | 数（ms） | 失敗の前後、なければ実行の全体 | 出す範囲 |
| `divergence-at` | `divergenceAt` | 数（ms） | `null` | 指定した仮想時刻（`>= 0`）に一点鎖線の乖離マーカーを描き、ツールバーの **乖離を見る** ボタンを有効にします |
| `variables` | `variables` | コンマか空白で区切った名前。文字列の配列 | 全部 | 描くレーンとその順: 変数の名前か、`*` で終わる頭の部分。ないときは、シナリオの入力が先、その後にほかのもの |
| | `labels` | オブジェクト | `null` | 変数の名前ごとのラベル。レーンの名前の上に出します |
| `hide` | `hide` | 空白（かコンマ）で区切った語 | なし | 出さない部分: `header`、`summary`、`toolbar`、`help`、`steps`（手順のレーン）、`faults`（フォールト帯、**フォールト** ストリップ、`#summary-faults` 要約バナー、`#faults-drawer` ドロワー）、`events`（ECU イベント帯と表）、`can`（CAN フレーム表）、`readout`、`legend`、`tables` |
| `compact` | `compact` | 真偽（属性があれば真。`compact="false"` は無効化して属性を除去） | 偽 | 狭い所向け: レーンの見出しを狭く、数のレーンを低く、文字を小さく |
| `theme` | `theme` | `light`、`dark`、`auto` | `auto` | 色。`auto` は、要素を置いたページの `color-scheme` に従います。`light dark`（サンプルの画面と時間の軸のページの宣言）ならブラウザーの明るい・暗いの設定に、ページが宣言していなければ明るい色になります |

`cursor`、`step`、`from`、`to` のゲッターは、いま出しているもの（利用者が動かした後も）を返します。読み取り専用ゲッター `loadedTimeline`・`loadedCompareTimeline` は現在読み込み済みの主・基準 `TimelineDocument`（または `null`）を返すため、呼び出し側で二重取得せずに `diffTimelines()` や `earliestDivergenceMs()` を実行できます。メソッドは `reload()`（`src` と設定済みの `compareSrc` を読み直す）、`jumpToFailure(options?)`（失敗時刻へ移動してカーソルを固定・失敗手順を選択。拡大中は既定でズーム幅を維持、`leadMs` / `trailMs` 指定時は `from`/`to` を固定せず失敗前後のウィンドウを表示）、`focusStep(index, options?)`（1 始まりの手順番号にフォーカスしてカーソルを固定。`{ preserveZoom: true }` で表示範囲を維持）、`resetView()`（実行の全体を表示）、`pan(fraction)`（現在の表示幅の割合で横移動）、`zoomOut()`（中央基準で縮小）、`pinCursor(atMs)`（`atMs` にカーソルをクランプ固定し、表示範囲外なら移動して `cursorchange` を発火）、`unpinCursor()`（カーソル固定と `Δt` 基準を解除）です。`variables` を設定している間、要素内の participant チェックボックスは自動で隠れ、呼び出し側のフィルタと競合しません。

| 事象 | いつ | `detail` |
|---|---|---|
| `load` | ファイルを出した | `{ file, manual, scenario, status, start, end, recordedTo, stepCount, eventCount, canFrameCount, failure, variables, faults }`（`status` はファイルのとおり。`start` と `end` は実行の全体、ms。`variables` は `relatedToFailure`・`changedNearFailure` を含む変数メタデータ。`faults` は解析済み `faults[]` エントリの配列で、無いときは空配列） |
| `error` | ファイルを出せない。理由は要素の中にも出します | `{ message, status }`（`status` は HTTP の状態、または `null`） |
| `compareload` | 基準タイムラインを読み込んで重畳した | `{ file }` |
| `compareerror` | 基準タイムラインを出せない（主タイムラインは残したまま専用の比較エラー欄に理由を出します） | `{ message, status }`（`status` は HTTP の状態、または `null`） |
| `cursorchange` | 利用者がカーソルを動かした・固定した（ポインター、矢印のキー、ジャンプメソッド） | `{ cursor }` |
| `stepselect` | 利用者が手順を選んだ（図の上、表の番号、または `jumpToFailure()` / `focusStep()`） | `{ step }` |
| `opencan` | 利用者が **フォールト** ストリップのフォールトバーを起動する（クリック／`Enter`／`Space`）、または **通信フォールト** ドロワーの **CAN を開く** を押した（カーソルをフォールト開始時刻に固定。スタンドアロンの `page.js` では同一オリジンの `/api/timeline/<id>` ソースに対し `../can?timeline=api/timeline/<run_id>&at=<ms>` へ遷移） | `{ atMs, fault }`（`atMs` はジャンプ先時刻〔ms〕、`fault` は選択された `VehicleSilTimelineFault`） |
| `viewchange` | 利用者が拡大・縮小した、出す範囲を動かした（`jumpToFailure()`・`focusStep()`・`resetView()`・`pan()`・`zoomOut()` を含む） | `{ from, to }` |
| `variablehide` | 利用者が変数レーンの非表示（`×`）ボタンを押した（バブルしキャンセル可能。呼び出し側が `variables` を管理する場合は `preventDefault()` を呼ぶ） | `{ variable }` |

- 事象は `CustomEvent` です。`load`・`error`・`compareload`・`compareerror` は親へ伝わりません（bubbles が偽）。ほかは伝わります。
- プロパティや属性で変えたことでは、事象は出ません。なので、2 つの時間の軸、または時間の軸と自分の図を、繰り返しにならずに揃えられます: `a.addEventListener('viewchange', (e) => Object.assign(b, e.detail));`。
- 大きさ: 要素はブロックで、幅は入れ物いっぱい、高さは中身のとおりです。高さ（`max-height` など）を与えると、中でスクロールします。
- スロットの `actions` に置いたボタンは、見出しの右に出ます（時間の軸のページは、そこに「ファイルを開く」を置きます）。
- 要素の見出しは `h2` です（中の部分は `h3` と `h4`）。自分のページの `h1` の下に入ります。

見た目は要素の shadow root の中にあります。自分のページの CSS は中に届かず、要素の CSS は外に出ません。色を変えるときは、その色のカスタムプロパティ（`--vst-` と下の表の名前）を、要素か、要素を囲むどの要素（`:root` など）にでも設定します。明るい色と暗い色を `light-dark()` で書くと、要素は `theme` に合う方を使います。例: `:root { --vst-bad: light-dark(#b00020, #ff8080); }`。色を 1 つだけ書くと、両方で使います。

| カスタムプロパティ | 使う所 |
|---|---|
| `--vst-bg`、`--vst-panel`、`--vst-fg`、`--vst-muted`、`--vst-border`、`--vst-grid` | 背景、枠の中、文字、線 |
| `--vst-sent`、`--vst-seen`、`--vst-base`、`--vst-true` | シナリオが送った値、見た値、線の基準、真の bool |
| `--vst-ok`、`--vst-ok-fill`、`--vst-ok-bg`、`--vst-bad`、`--vst-bad-fill`、`--vst-bad-bg`、`--vst-warn`、`--vst-warn-fill`、`--vst-warn-bg`、`--vst-neutral`、`--vst-neutral-fill` | 通った、失敗した、注意、結果のない手順 |
| `--vst-unrecorded`、`--vst-e0`、`--vst-e1`、`--vst-e2`、`--vst-cursor`、`--vst-divergence`、`--vst-selection` | 記録の後の時間、列挙の状態、カーソル、初回乖離マーカー、範囲の選択 |

Angular では、`CUSTOM_ELEMENTS_SCHEMA` で要素を許し、スクリプトを 1 回 import し、プロパティは signal に、事象はメソッドにつなぎます。動く見本は `gui/web/src/app/run/timeline-view.ts` です（サンプルの画面の「時間の軸をここに表示」。初めて出すときにスクリプトを import します）。

```ts
import { CUSTOM_ELEMENTS_SCHEMA, Component, input, signal } from '@angular/core';
import '@vehicle-sil/gui-client/timeline';
import type { VehicleSilTimelineEventMap } from '@vehicle-sil/gui-client/timeline';

@Component({
  selector: 'app-run-timeline',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `<vehicle-sil-timeline
    [src]="src()" [cursor]="cursor()" [variables]="['Engine.*']" [compact]="true"
    (cursorchange)="onCursor($event)" />`,
})
export class RunTimeline {
  readonly src = input.required<string>();
  readonly cursor = signal<number | null>(null);
  onCursor(event: Event): void {
    this.cursor.set((event as VehicleSilTimelineEventMap['cursorchange']).detail.cursor);
  }
}
```

- npm パッケージは、要素を ES モジュールで渡します。代わりに素のスクリプト（`client/vehicle-sil-timeline.js`）を import すると、Angular のビルドが「ES モジュールでない」と警告します。import するモジュールを `allowedCommonJsDependencies` に足します。

#### React で使う

`@vehicle-sil/gui-client/react` を 1 回 import すると、全 `vsil-*` 部品と `<vehicle-sil-timeline>` の検証済み JSX 要素型が登録されます（CI の `npm run verify:consumers` で React 18・19 に対して検証済み）。

- **React 19**: プロパティ（`variables`、`labels`、`compact`）と小文字カスタムイベント prop（`onload`、`onerror`、`oncursorchange`）を JSX にそのまま書けます。小文字の `onload` / `onerror` を使ってください（PascalCase の `onLoad` / `onError` は React が合成イベントとして横取りするため、カスタム要素の `CustomEvent` では発火しません）。
- **React 18（および 19）**: `ref` と `useEffect` でオブジェクトのプロパティ（`data`、`labels`、`messages`、`headers`、`token`）、真偽の `compact`、および `addEventListener` リスナーを設定します。

```tsx
import { useEffect, useRef } from 'react';
import '@vehicle-sil/gui-client/react';
import '@vehicle-sil/gui-client/timeline';
import type { VehicleSilTimelineElement } from '@vehicle-sil/gui-client/timeline';

export function RunTimeline(props: { src: string; onCursor: (ms: number | null) => void }) {
  const ref = useRef<VehicleSilTimelineElement>(null);
  const { onCursor } = props;
  useEffect(() => {
    const timeline = ref.current;
    if (!timeline) return;
    timeline.labels = { 'Engine.engine.speed': 'Speed' };
    timeline.compact = true;
    const listener = (e: Event) =>
      onCursor((e as CustomEvent<{ cursor: number | null }>).detail.cursor);
    timeline.addEventListener('cursorchange', listener);
    return () => timeline.removeEventListener('cursorchange', listener);
  }, [onCursor]);
  return <vehicle-sil-timeline ref={ref} src={props.src} hide="help" />;
}
```

`<vehicle-sil-timeline>` 内の CAN フレーム表示についての補足: 同期 CAN ドロワーのモード切替は **Raw CAN** と **J1939 フレーム**（`mode: 'j1939'`）の 2 つで、どちらも 1 フレーム＝1 行のステートレス表示です。**J1939 フレーム** モードで J1939 トランスポートプロトコル（PGN `0xEC00` / `0xEB00`）のフレームが含まれる場合は、生の `0xEC00` / `0xEB00` フレーム単位表示であること（再構成済みメッセージは `/can` または `.canlog` クエリで確認できること）を 1 行バナーで案内します。

React 19 での `createFront()` + `front.variables()` エイリアスマップ + `<vehicle-sil-timeline>` 連携レシピを含む各フレームワーク（Vanilla TS・Angular・React 18/19・Vue 3・Svelte 5）の完全な設定例は [gui/client/README.ja.md](../../gui/client/README.ja.md#フレームワークごとのセットアップ) の「フレームワークごとのセットアップ」にあります。

### 画面のテンプレート（`gui_starter`）

[examples/gui_starter](../../examples/gui_starter/) は、コピーして変えて使う、部品でできた画面です。HTML に並べた部品（状態、実行と時間の操作、スライダー、値、ランプ、書き込むボタン、次の実行のシナリオとその結果、時間の軸の要素）と、短い自分のスクリプトと、スタイルシートが入っています。ビルドは要らず、ライブラリのコピーも持ちません（部品とライブラリを `vsil/` から読みます）。ビルド済みツールアーカイブには `tools/current/gui_starter/` として同梱されています。一方、`<vsil-*>` を使わない独自 HTML/CSS の作例 [examples/gui_custom](../../examples/gui_custom/README.ja.md) はビルド済みツールアーカイブには**同梱されていません**。リポジトリのチェックアウトまたは GitHub 上の一致するリリースタグ（例: `v0.16.0`）から取得し、`vehicle-sil-gui --web` に渡して使います。

- `examples/ecu_main` の例の ECU に合わせて書いてあります。自分の ECU に使うには、`variable` 属性を書き換えます（やり方はガイドにあります）。
- `main.js` は、「[自分の画面を作る](#自分の画面を作る)」の「自分のスクリプト」の層です。`view.current_value` で直接駆動するアクセシブルな独自 `role="meter"` ゲージと、`run.target` を固定し `ActionError` を扱う実行中専用の直接書き込みボタンがあります。
- 使い方は、その README にあります。
- `scripts/verify-web.py` が、スタブランチャー（`gui/server/tests/stub_launcher.py`）と偽の Control Server を相手に、`--web` で配信したこのテンプレートをブラウザで動かして確認します（e2e の `starter.spec.ts`）。

### 画面のないツールから使う

リポジトリの [examples/gui_client](../../examples/gui_client/) に、画面を使わずに API を呼ぶ、素の JavaScript の 1 ファイルの例があります（Node 22 以上）。ビルド済みのツールのアーカイブには入っていません。

| ファイル | 内容 |
|---|---|
| `run.mjs` | ライブラリを使わず、標準の `fetch` と `WebSocket` だけで書いたものです。 |
| `run-with-library.mjs` | ライブラリの低水準入口（`vehicle-sil-gui-low.mjs`。隣の `chunks/` ディレクトリも使います）を使うものです。 |
| `front.mjs` | ライブラリの正面の口（`connect()`、`status`）で実行を開始し、結果を待ちます。 |
| `variables.mjs` | ライブラリで ECU の変数を読み書きします。 |

- `run.mjs` と `run-with-library.mjs` は、照合して実行を開始し、イベントを読み、終了を待って、結果で終了コードを返します。
- `front.mjs` は、`client.run.start()` で実行を開始し、`client.status` の変化を 1 行ずつ表示し、`result.ok` で終了コードを返します（開始が断られたら、`ActionError` のコードと所見を表示します）。見せるものと各操作の終わり方は、[gui/client/README.ja.md](../../gui/client/README.ja.md#正面の口connect) の「正面の口（`connect()`）」にあります。
- `variables.mjs` は、止めた状態で始め、最初のステップの前に 1 つ書き込み、進めて止め、止まっている時刻の値を確認します（期待どおりなら終了コード 0）。
- URL は環境変数で渡します（引数に書くと、トークンがほかの利用者のプロセスの一覧に見えるため）。

  ```sh
  VEHICLE_SIL_GUI_URL='<URL the server printed>' node examples/gui_client/run.mjs simulation.yaml --stop-at-ms 1000
  ```

- 有限時間で実行するには、`--stop-at-ms` に停止する仮想時刻をミリ秒（1 から 1000000000000 までの整数）で指定します。省略すると、停止するまで実行が続きます。

- ブラウザの外から使うので、`Origin` をサーバー自身の origin にして送ります。
- 自分のツールは、URL の `#token=` の後の部分をトークンとして、`api/` へのすべての要求で `Authorization: Bearer <token>` として送り、WebSocket では最初のメッセージ（`auth`）で送ります。サーバーが `--no-auth` で動いているときは要りません。`GET` には `Origin` は要らず、`POST` と WebSocket には要ります。CI で `curl` を使ってダッシュボードのファイルを確かめる例は、「[ダッシュボードのファイル](gui-screens.md#ダッシュボードのファイル)」にあります。

### ランチャーの結果を読む

チェックの結果、実行の結果、指摘、ランチャーのイベントはランチャーが書いたものです。GUI サーバーはそのまま中継し、クライアントのライブラリはそのキーをすべて渡します。型のあるフィールド（例: 実行の結果の `traffic`）は、ランチャーの形式の版（`vehicle_sil_check`、`vehicle_sil_run`、`vehicle_sil_events`）に従います。ランチャーから読んだオブジェクトには、どれにも `raw`（届いたままのランチャーのオブジェクト）があるので、画面やパネルは、型にないキーもライブラリの更新を待たずに読めます。`raw` の値は確かめていません。型を確かめ、文字列として出してください。ライブラリの知らないイベントは、`client.connection.onBatch` にだけ届きます。詳しくは [docs/ja/gui-client-low-level.md](gui-client-low-level.md#ランチャーのキーraw) の「ランチャーのキー（`raw`）」にあります。

```ts
const result = client.session.session.get()?.result; // RunResult | null
for (const network of result?.traffic?.networks ?? []) console.log(network.name, network.delivered);
const strict = result?.raw?.['strict']; // 型のないキー: unknown
```

シナリオ手順の失敗詳細と `expect_can` 証拠は、`step.message` を文字列パースしたり `raw` へ降りたりせず、`front.scenario.get()?.steps` の型付き `step.failure`（`conditions`、`writes`）と `step.can_evidence`（`matched_count`、`signals`）から直接読んでください。未提供時はキー省略（`undefined`）、提供済みの空配列（`conditions: []`、`writes: []`、`signals: []`）と `matched_count: 0` はそのまま保持されます。

```ts
for (const step of front.scenario.get()?.steps ?? []) {
  if (step.failure) {
    console.log(step.index, step.failure.conditions.length, step.failure.writes.length);
  }
  if (step.can_evidence) {
    console.log(step.index, step.can_evidence.network, step.can_evidence.matched_count);
  }
}
```

Run 成功と必要な観測の取得を別々に確認する。スイープの各行（`SweepCaseResult`）では、`row.ok` は実行そのものの成否であり、必要な観測値がすべて取得できたことではありません。`0` と `false` は有効な観測値であり、`null`・`undefined`・キー欠落は欠測です。観測値が合否基準を満たすかどうかの確認も別に行ってください。

```ts
// Run 成功と必要な観測の取得を別々に確認する。
function readObserved(row: SweepCaseResult, required: readonly string[]) {
  if (!row.ok) throw row.error ?? new Error('Run 失敗');
  for (const key of required) {
    if (!Object.hasOwn(row.values, key) || row.values[key] == null) {
      throw new Error(`観測なし: ${key}`);
    }
  }
  return row.values;
}
```

### 画面を作るときのルール

次のルールは、ライブラリが代行しません。サンプルの画面はこれを守っているので、自分の画面でも同じにします。

| ルール | 守らないとき |
|---|---|
| 照合と開始のリクエストで、選ばないものは書かない（`null` を送らない） | サーバーが 400 `invalid-field` で拒否します。 |
| 書き込む前に、変数に書き込めるかを確認する | サーバーが拒否しますが（`WriteError` の `refused`）、押せないことを先に見せられません。 |
| 値が古いかを確認して表示する | 古い値が、いまの値に見えます。 |
| 監視用の変数を、ECU が宣言した変数と区別する | 監視用の変数が、アプリの変数に混ざって並びます。 |
| ハンドシェイクが拒否された理由を HTTP で調べる | ブラウザには理由が見えません。 |

**照合と開始のリクエスト**:

- 選ばないものは、フィールドを書きません（サーバーは `null` を断ります）。 照合では実行の刻みを決め、指定された停止時刻、速度、一時停止開始を検証します。
- `manual` に `disable` の名前を入れません（ランチャーが拒否します）。
- シナリオを選んだら `start_paused` は偽にします（シナリオは止めた状態では開始できません）。
- `start_paused`（および `<vsil-run-controls>` の JS プロパティ `startPaused`）には boolean または `undefined` のみを渡してください。`"false"`・`"true"`・`null`・数値・配列・オブジェクトなどの非 boolean 値は暗黙の真偽値変換をせず `invalid-argument` / `refused` で拒否されます（テキスト `check()` の `unknown-field` 制限と、HTML 属性 `start-paused` の有無・`"false"` 規則は変わりません）。
- 照合は、前の照合のレスポンスを待ってから送ります（サーバーは 1 つずつ実行します）。正面の口の `check()` はこれを代わりに行い、待っているか送っている途中の、同じ意図と同じファイルの照合を分け合います。下の口の `client.check()` では自分で行います。

**変数に書き込めるか**: コンポーネントを `client.variables.bind` で作れば、`state` の `block` がこのルールを確認します。`write` を直接呼ぶ画面は、自分で確認します。

- `writable` が偽の変数（`output`）には書き込めません。
- `parameter` は最初のステップの前（ランチャーの `state` の `holding`。ライブラリでは `isHolding(session)`）だけです。直接の `front.run.start(..., { parameters })` はキャッシュされた `check()` 結果に依存せず実 Run の Step-0 カタログで検証します。対象は必須の制御対象 ECU（`peers[].step0_eligible === true`）に限られ（optional・無効・制御非対応の participant は書き込み前に `not-step0-target` で拒否）、続いて存在・`role === 'parameter'`・`writable === true`・型・enum 項目・範囲を確認します。enum パラメーターは名前指定・数値指定のどちらも宣言済み項目と範囲に対して検証し（宣言済みで範囲外は `out-of-range`、未定義の名前・値や非安全整数は `invalid-argument`）、有効な名前は文字列のまま送ります。`LaunchDraft.stageParameters(...)` では既知の非 parameter に対する編集時の拒否（失敗時の状態不変）を維持しています。外部で ECU 定義が変わり古い照合結果で編集が拒否された場合は、`await draft.check({ fresh: true })` を待ってから再編集してください（`front.check()` だけでは Draft 自身の照合結果は更新されません）。受付（`all_queued === true` と有効な `seq`）と適用（最初のステップ）は別です。起動後の Step-0 検証失敗ではクライアントは書込みゼロ・自動再開ゼロとし、明示的な確認と停止のために一時停止状態で保持します（この保証は本クライアントの初期書込みゼロ・自動再開ゼロであり、手動停止に伴う ECU サイクル実行回数ゼロは保証しません）。部分受付（`write-not-queued`）や応答消失時もクライアントは自動再開・自動再送・自動停止をしません。エラーを表示し、状態を確認して実行を停止し新しい実行でやり直すよう案内してください。初期設定中に別タブや外部クライアントから時間を並行操作する使い方は保証外です。

  `error.detail?.target` を確認してから保持中の実行を明示的に停止する例（`catch` 内で自動停止せず、別実行には触れない）:

  ```js
  const target = error.detail?.target;
  const held = front.run.current();
  if (
    held &&
    target &&
    held.instance === target.instance &&
    held.run_id === target.run_id &&
    held.status.get().state === 'paused'
  ) {
    await held.stop();
    await held.done({ timeoutMs: 10000 });
  }
  ```
- ランチャーがいま受けない書き込みはできません: ランチャーの `state`（セッションのコピーの `launcherState`）の `allowed.write` が `ok` でないとき（たとえば、シナリオの実行中の `scenario-running`）。`allowed.write` のある `state` が届くまでは、ランチャーは受けるとまだ言っていません（`unsupported`）。`launcherAnswer(launcherState, 'write')` で読みます（`block` は `launcher`、code と文は `launcherReason`）。ランチャーの規則が変わっても画面が従うように、セッションのコピーの `scenario` から決めません。これは `parameter` の予測より先です。
- Control Server と接続していない participant（`client.variables.state` の `peers[].connected` が偽）にも書き込めません。

**値が古いか**: `bind` の `state` の `condition` が `stale` と理由で通知します。`watch` を直接使う画面は、自分で確認します。

- `client.variables.state` が `ready` で `reason` があるときは、値の読み取りが失敗し続けています（値は最後に読めたもの）。
- participant が接続していない間の値も古いものです。

**監視用の変数**: ECU が宣言したのではない変数（`ecu.connected`、`peer.*`、`j1939.*`、`can.*`、`lin.*`、`eth.*`）は、`builtin` で判定します（実行前は `check` の `participants[].variables[].builtin`、実行中は `client.variables.state.peers[].variables[].builtin`〔`VariableInfo.builtin`〕に入ります）。名前の接頭辞（`ecu.`、`peer.`、`j1939.`、`can.`、`lin.`、`eth.`）にフォールバックするのは、`builtin` を送らない古いランチャーやサーバーのときだけです。

**ハンドシェイクで拒否された理由**: WebSocket のハンドシェイクが拒否されると、ブラウザには理由が見えません。`client.connection.failures` が増えたら、`client.loadApp()` を呼び直すと、HTTP のレスポンス（エラーの文）で理由がわかります。

**自分で起動した participant が残っている**: 実行の後も participant が残っていることは、いまはランチャーのログ（`vehicle_sil_launch` の行）の英語の文でだけ通知します。機械が読むフィールドはありません。

#### 保持入力・切断復帰・バス観測

- **保持入力・モーメンタリ操作**: GUI サーバーは、ブラウザのタブが閉じたり WebSocket が切れたりしたときに変数の値を自動で戻しません（`POST api/write` は `/ws` とは独立したステートレス HTTP であり、サーバー側の自動リセットは別タブやスクリプトの設定値を上書きしたり、無通知切断の後に遅れて発火したりするためです）。用途に合わせて次の 2 つを使い分けます。
  1. **押している間だけ効く GUI 操作（ホールドボタン・ペダル）**: `@vehicle-sil/gui-client/ui` の `createMomentary()` と `bindMomentary()` を使ってください（[gui/client/README.ja.md](../../gui/client/README.ja.md#6-モーメンタリ-ui-ボタンtrue---falseと-paused--running-状態の扱い) のレシピ 6）。`enqueue()` による書き込み直列化、ポインターキャプチャ付きマルチソース管理、`blur` / `visibilitychange` / `running -> paused` / `pagehide`（`{ keepalive: true }`）での解放、およびオフライン解放や不明な `on` 後に自動補償解放を行わず `state.release_unconfirmed: true` で明示する処理を自動で行います。ハンドラを自前で書く場合は `pagehide` に `{ keepalive: true }` を渡します（`front.variable(ref).enqueue/write` と `getLowClient(front).variables.enqueue/write` の両方で指定可能）。これによりページ離脱時も `Authorization` と `Origin` を付けたまま `fetch()` が完了できます（認証有効時の `navigator.sendBeacon` は 401 で失敗し、開発プロキシを迂回したクロスオリジン `fetch` は 403 になります）。限界として、再接続しないままの回線断やブラウザのクラッシュでは最後に書いた値が残ります。クラッシュまで防ぐには ECU 側のウォッチドッグ（ハートビート変数）が必要ですが、対象 ECU の変更が要る点、仮想時間ウォッチドッグに対するブラウザの実時間送信は `x1` 付近に限られる点（`x4`/`max` では誤検知、`x0.1` では遅延）、定期書き込みが操作履歴上限（サーバー 256 件・クライアント 64 件）と記録上限（`MAX_WRITES = 2000`）を圧迫する点、複数タブ時は操作中のタブだけ送る配慮が要る点に注意してください。
  2. **仮想時間で長さを決める決定的なパルス（一時停止中）**: 高レベルの `front.variable(ref).enqueue(value, { atMs, late })`（複数変数の同時書き込みには `@vehicle-sil/gui-client/low` の `getLowClient(front).variables.enqueue(...)`）を使います。一時停止中に `atMs: T` と `atMs: T + holdMs` の両エッジを `await enqueue(...)` してから `front.time.runUntil(...)` または `front.time.step(...)` で時間を進め（2 つ目のエッジを入れる ECU のステップの始まりまでは進めます。[gui/client/README.ja.md](../../gui/client/README.ja.md#3-一時停止中の決定論的書き込みenqueue---step--rununtil---applied) のレシピ 3）、最後にそれぞれの `queued.applied()` を `await` します。高レベルの `applied()`（および `write()`）は、静止した一時停止中に `{ allowPausedWait: true }` が無いと即座に `'run-paused'` で拒否し、`{ allowPausedWait: true }` を付けても実時間の `timeoutMs`（既定 10 秒）と WebSocket 切断（`'disconnected'`、outcome `'unknown'`）で打ち切られます。時間を進めてから `applied()` を待つか、別主体が時間を進める場合だけ `{ allowPausedWait: true }` を渡してください。`enqueue()` が ECU キュー到達（`WAIT_FOR_QUEUED`）まで待つため、`sleep()` なしで決定論的に完了し、キュー投入後にブラウザが切断してもパルスが完走します。健全かつ一時停止・保持中にタイマーを停止する仮想時間連動ウォッチドッグ（有限の `timeoutMs` で `Infinity` は不可。一時停止中の実時間上限が必要なら `signal: AbortSignal.timeout(ms)` を渡す）は、低レベルの `getLowClient(front).variables` のみです。走行中（`x1`/`x4`/`max`）のボタンには使わないでください。`front.clock.sim_ms` は WebSocket のバッチ間隔（`batchMs`、既定 100 ms）と RTT 分だけ遅れるため、`late: 'reject'` では落ち、`late: 'apply'` では 2 回の書き込みが同じステップの先頭に潰れて幅 0 ms になります。
- **切断復帰**: GUI サーバーは 30 秒ごとに WebSocket の `heartbeat` を送ります（クライアント側から ping を送る必要はなく、無通知切断の検知には実時間で最大約 30 秒かかります）。再接続中（ソケットが開いてから `hello` と `synced` が届くまでの間を含む）は `session.ready` が `false`、`status.link` が `online` 以外、`bind` の `block` が `'disconnected'` のままになります。`hello` と `synced` が届くと、`session.ready` を `true` にする（`status.link` が `'online'` になる）前に変数状態が更新されるため、再接続に反応するコードは直ちに現在の実行の変数を参照できます。同じ実行中のシミュレーションへ再接続したときは、セッション同期（`session.ready` / `can_write`）で書き込みが直ちに可能になる一方、キャッシュされた変数の値は再接続後最初の `values` サンプルが届くまで `stale`（`why: 'connection'`）のままになります（すでに終了した実行は `ended` になります）。
- **バス観測（`ecu.connected` と `Spy`）**: ECU の `ecu.connected` を `false` にすると、その participant だけがステップを続けたままバスから切り離されますが、ほかの ECU が実際にバスへ流している内容は分かりません。GUI で実際のバストラフィックを監視するには、`Spy` participant（`Spy::watch<M>()`。[j1939-guide.md](j1939-guide.md)）を追加します。出力変数（`count`、`last_ms`、`period_ms`、`size`、`invalid`、`spy.missed`、`stale`、`.state`）が自動でダッシュボードに載ります。なお GUI はすべての生フレームをストリーム配信するのではなく最新値をポーリングする仕組みです（「[ライブポーリングと決定論的記録の使い分け](gui.md#ライブポーリングと決定論的記録の使い分け)」）。


## 操作の理由コード・注意コードと `--time-policy`

`front.controls` の各項目（`start`、`stop`、`force_stop`、`pause`、`resume`、`step`、`run_until`、`speed`、`save`）は `{ ok, reason, caution }` です。英語の `message` ではなく、必ず `reason.code` と `caution.code` で分岐してください。

**`controls.*.reason.code`（`ok` が `false` のとき）:**

| コード | 発行元 | 対象の操作 | 意味 |
|---|---|---|---|
| `connecting` | クライアント | `stop`/`force_stop` 以外すべて | WebSocket が接続中または初回同期（`hello` + `synced`）待ち。 |
| `offline` | クライアント | `stop`/`force_stop` 以外すべて | GUI サーバーとの接続が切断中（クライアントが自動再接続する）。 |
| `rejected` | クライアント | `stop`/`force_stop` 以外すべて | GUI サーバーがトークンを拒否した（サーバーが表示した新しい URL を新しいタブで開くか、アドレスバーに貼り付けて再読み込みする）。 |
| `incompatible` | クライアント | `stop`/`force_stop` 以外すべて | クライアントと GUI サーバーの GUI プロトコル版が一致しない。 |
| `busy` | クライアント | `save` 以外すべて | このページから送った同じ操作の応答がまだ返っていない。 |
| `starting` | GUI サーバー / クライアント | `start`、`stop`、`force_stop` | 開始処理が進行中で、実行を識別または重複開始できない。 |
| `already-running` | GUI サーバー / クライアント | `start` | すでに実行が動いている。停止して終了を待ってから次を開始する。 |
| `can-monitor-active` | GUI サーバー | `start` | スタンドアロン外部 CAN モニターが稼働中。シミュレーションを開始する前に切断する。 |
| `launcher-unusable` | GUI サーバー | `start` | 指定された `vehicle_sil_launch` がプローブまたは版・機能検査に失敗した。 |
| `shutting-down` | GUI サーバー | `start`、`stop`、`force_stop`、`save` | GUI サーバーが終了処理中のため新しい操作を受け付けない。 |
| `not-running` | GUI サーバー / クライアント / ランチャー | `stop`、`force_stop`、`pause`、`resume`、`step`、`run_until`、`speed` | 実行中のシミュレーションがない（またはすでに終了した）。 |
| `already-stopping` | GUI サーバー / クライアント | `stop` | すでに停止要求を送った。終了を待つか、`force_stop` を使う。 |
| `not-stopping` | クライアント | `force_stop` | 先に通常の `stop` を送る必要がある（`force_stop` は 2 段階目）。 |
| `already-forced` | GUI サーバー | `force_stop` | すでに強制停止を要求済み。ランチャーの終了を待つ。 |
| `save-disabled` | GUI サーバー | `save` | GUI サーバーが `--no-save` で起動されている。 |
| `paused` | クライアント | `pause` | すでに一時停止中（Pause を押しても何も変わらない）。 |
| `not-paused` | クライアント / ランチャー | `resume`、`step`、`run_until` | `resume`（クライアント）: 一時停止していない。`step`（ランチャー）: ステップ実行には一時停止が必要。`run_until`（クライアント / ランチャー）: 走行中、または停止点（`paused_at_ns`）が未確定（高水準の `controls.run_until`。低水準 API は従来の契約を維持）。 |
| `not-set-up` | ランチャー | `step`、`run_until` | 参加者の立ち上げがまだ終わっていない（セットアップ完了後に解放される）。 |
| `outside-real-time` | ランチャー | `pause`、`step`、`run_until` | シミュレーションの外につながる実行（`--connect` または有効な `role: bridge`）が既定の `--time-policy realtime` で動いている。`controls.speed` は `ok: true` のまま `min: 1, max: 1, fastest: false` になる（`1` 以外の速度を送るとランチャーから `outside-real-time` で拒否される）。受け付けるのは `resume`、`speed: 1`、`stop` のみ。 |
| `unsupported` | クライアント | `pause`、`resume`、`step`、`run_until`、`speed`（および変数の `write`） | この実行の `state` イベントがランチャーからまだ届いていない、`state.allowed` にその操作の項目がない、または（高水準の `run_until` で）`time_epoch` が欠落・不正（低水準 API は従来の契約を維持）。 |
| `refused` | クライアント（フォールバック） | 任意 | サーバーまたはランチャーの `allowed` が `reason` コードなしで `ok: false` を返した場合のフォールバック。 |

変数の書き込み（`front.variable(ref).get().why.code` / `state.allowed.write`）では、ランチャーが `scenario-running`（`after_scenario: 'pause'` で合格引き継ぎされるまでのシナリオ実行中）と `no-control-server`（ランチャーの実行に Control Server がない。GUI サーバーが始める実行は必ず持つので、画面には通常届きません）も返します。不正な引数でコマンドを送った場合はランチャーから `out-of-range`、`missing-argument`、`not-a-time-command` で拒否されることもあります（[simulation-events.md](simulation-events.md#理由のコード) の「理由のコード」）。

**`controls.*.caution.code`（`ok` が `true` だが事前に知らせるべき注意があるとき）:**

| コード | 発行元 | 対象の操作 | 意味 |
|---|---|---|---|
| `outside-not-real-time` | ランチャー | `pause`、`step`、`run_until`、`speed` | 外部接続された実行が `time_policy: 'free'` で動いている。操作は受け付けられるが、外部機器は仮想時間を待たずブリッジは双方向転送を続ける（最初の操作後、実行終了時に注記 `outside-time-changed` が付く）。 |
| `command-changes-allowed` | GUI サーバー | `save` | GUI サーバーが `--allow-command-changes` で起動されている。保存で実行コマンドの変更や新規ファイル作成が可能になり、トークンを持つ者（`--no-auth` 下では任意のローカルプロセス）がこのユーザー権限でコマンドを実行できる。 |

**`--time-policy` の優先順位と `free` 時の既定速度（`max`）:**

- **優先順位**: CLI で明示した `--time-policy`（`--time-policy realtime` を明示した場合を含む）は、`--request` ファイル内の `time_policy` より優先されます。どちらにも指定がない場合（または GUI の `Intent.time_policy` を省略した場合）の既定は `realtime` です。
- **`realtime`（既定）のとき**: 外部接続がある場合（`connect` または有効な `role: bridge`）、速度は `1`（実時間）に固定されます。速度を省略すると注記 `outside-speed-set` 付きで `1` で実行され、`1` 以外の速度・`start_paused: true`・`after_scenario: 'pause'` は照合エラー `outside-real-time` になります。
- **`free` のとき**: 時間ロックが外れるため、速度は通常の非ロック時と同じ既定に従います — 明示した `speed` / `--speed`、なければ起動元の既定（GUI サーバーからは `1` の実時間、CLI と Python からは `max` の最速）。CLI・Python で一時停止やステップを許可しつつ実時間で動かしたい場合は `time_policy: 'free'` と `speed: 1` の両方を明示し、GUI から最速にしたい場合は `speed: 'max'` を渡してください。


## 関連するドキュメント

| ドキュメント | 内容 |
|---|---|
| [gui.md](gui.md) | GUI サーバーの起動と設定、起動引数、セキュリティ、時間の操作、シナリオ、ECU の変数 |
| [gui-screens.md](gui-screens.md) | サンプルの画面（「実行」「変数」「ネットワークの設計」「CAN」）、ダッシュボードのファイル、カスタムパネル |
| [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) | 画面のテンプレートから、変数を 1 つ表示する画面を作る手順 |
| [gui/client/README.ja.md](../../gui/client/README.ja.md) | クライアントのライブラリ（`connect()`、レシピ、`vsil-*` 部品、フレームワークごとの設定） |
| [gui-client-low-level.md](gui-client-low-level.md) | 低水準 `createClient()` API、公開エクスポート全一覧、`variables.bind()`、ライフサイクル |
| [gui/protocol/README.md](../../gui/protocol/README.ja.md) | サーバーの HTTP と WebSocket の API |
| [examples/gui_starter/README.ja.md](../../examples/gui_starter/README.ja.md) | 画面のテンプレートの使い方 |
| [external-api.md](external-api.md) | 外部 API の仕様、OpenAPI・JSON Schema、マニュアル、実行可能なサンプルへのタグ固定の入口 |
