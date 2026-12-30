# ブラウザの GUI（`vehicle-sil-gui`）

[English](../gui.md)

`vehicle-sil-gui` は、ブラウザからシミュレーションを開始し、ECU の変数をスライダーやグラフで読み書きするツールです。このドキュメントには、GUI の使い方の手順と、引数、セキュリティ、画面の機能のリファレンスがあります。

| したいこと | 読む所 |
|---|---|
| ブラウザで値を見て操作する | 「[GUI を使う](#gui-を使う)」 |
| 自分の画面を作って GUI サーバーに配信させる | ガイド [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) |
| 引数、終了コード、止まり方を調べる | 「[起動の引数と終了コード](#起動の引数と終了コード)」「[停止と終了](#停止と終了)」 |
| 個別 ECU の停止・再起動、未登録診断器の追加、Vector XL 直結診断を使う | 「[ECU の個別制御と未登録診断器の追加](#ecu-の個別制御と未登録診断器の追加)」 |
| プロジェクト単位の GUI 既定パスを設定する（`vehicle-sil.yaml`） | 「[プロジェクト設定ファイル（`vehicle-sil.yaml`）](#プロジェクト設定ファイルvehicle-silyaml)」 |
| 何を守り、何を守らないかを確認する | 「[セキュリティ](#セキュリティ)」 |
| 「変数」の画面の並べ方をファイルに書く | 「[ダッシュボードのファイル](gui-screens.md#ダッシュボードのファイル)」 |
| ライブ・最新値・リプレイ・外部 SIL Kit の CAN 通信を監視する | 「[CAN モニター画面（`/can`）](gui-screens.md#can-モニター画面can)」 |
| 実行の時間の軸を読む: 操作、色、`Δt` | 「[ロジックアナライザー](#ロジックアナライザー)」 |
| 自分の画面に適用されるルールを調べる | 「[自分の画面のリファレンス](gui-custom-screen.md#自分の画面のリファレンス)」 |
| 外部 API の仕様・OpenAPI / JSON Schema・サンプルをまとめて探す | [外部 API とスキーマ](external-api.md) |
| GUI 自体を開発する | 「[開発](#開発)」 |

## 構成

GUI サーバー（Python）が同じ PC で `vehicle_sil_launch` を起動し、その経過と ECU の変数を、HTTP と WebSocket で画面に中継します。シミュレーションを動かすのはランチャーで、GUI はそれを表示するだけです。テストや AI エージェントから使う正式なインターフェースは、`vehicle_sil_launch` と Control API のままです。

```mermaid
flowchart LR
  yours["自分の画面"] --> lib["クライアントのライブラリ"]
  sample["サンプルの画面"] --> lib
  lib --> server["GUI サーバー"]
  tool["画面のないツール"] --> server
  server --> launcher["vehicle_sil_launch"]
  launcher --> ecu["ECU"]
```

矢印は「呼び出す」向きです。GUI は、自分の画面を作るための SDK でもあり、次の 4 つからできています。

| 部分 | 場所 | 役目 |
|---|---|---|
| GUI サーバー | `gui/server`（コマンドは `vehicle-sil-gui`） | ランチャーを起動し、API を提供し、画面の静的なファイルを配信します。 |
| サーバーの API | [gui/protocol](../../gui/protocol/README.ja.md) | HTTP と WebSocket の形、バージョンと互換性のルール、認証を定めており、オフライン生成の OpenAPI 3.1（`build/gui-protocol/openapi.yaml`）および Draft 2020-12 の WebSocket / CLI JSON Schema（`build/gui-protocol/schemas/*.schema.json`、ビルド済みツールアーカイブの `protocol/` にも同梱）を備えています。どの言語からでも使えます。 |
| クライアントのライブラリ | [gui/client](../../gui/client/README.ja.md)（`@vehicle-sil/gui-client`） | 接続、実行と時間の操作、ECU の変数を扱う TypeScript のライブラリで、フレームワークに依存しません。`connect()` が返す正面の口は、画面が見せるもの（`status`、`clock`、`controls`）、Promise で返す操作、変数 1 つを持ちます。 |
| サンプルの画面 | `gui/web`（Angular） | 上の 3 つだけで作ったリファレンス実装で、`--web` を指定しなければ GUI サーバーはこれを配信します。 |

ライブラリと GUI サーバーの間は HTTP と WebSocket（[gui/protocol](../../gui/protocol/README.ja.md) が仕様）、GUI サーバーとランチャーの間は、ランチャーの標準入出力と Control Server（gRPC）です。

## GUI を使う

サンプルの画面で、シミュレーションを開始し、変数を読み書きし、時間を止めて進め、シナリオを実行する手順です。

### 前提

| 必要なもの | 条件 |
|---|---|
| テンプレートのプロジェクト | [最初の ECU を作る](howto/first-ecu.md) の手順 1 まで済ませて、ECU をビルドし、ツールの `bin` を `PATH` に追加しておきます。 |
| Python | 3.11 以上が必要で、[uv](https://docs.astral.sh/uv/) があれば、Python とパッケージは uv がインストールします。 |
| ブラウザ | GUI サーバーと同じ PC のブラウザを使います。 |

コマンドは、テンプレートのプロジェクトのディレクトリ（`simulation.yaml` のある所）で実行します。リポジトリをビルドして使う場合は、次のように読み替えます。

| | テンプレートのプロジェクト | リポジトリ（README の「[クイックスタート](../../README.ja.md#クイックスタート)」の後） |
|---|---|---|
| 実行するディレクトリ | `simulation.yaml` のある所 | リポジトリのルート |
| 起動するコマンド | `vehicle-sil-gui simulation.yaml` | `scripts/run-gui.py` |
| 使われる設定ファイル | `simulation.yaml` | `build/<preset>/examples/ecu_main/simulation.live.yaml` |

`examples/ecu_main/simulation.live.yaml` は、`simulation.yaml` と同じ 2 台の ECU を使います。停止時刻は実行時に指定します。

### 全体の流れ

| 手順 | すること | 見えるもの |
|---|---|---|
| 1 | GUI サーバーを起動する | ブラウザの「実行」の画面と、照合の結果 |
| 2 | シミュレーションを開始する | 状態「実行中」と、ECU のログ |
| 3 | 変数を見て、書き込む | 「変数」の画面のスライダーとグラフ |
| 4 | 時間を止めて、1 ステップずつ進める | 止まった仮想時間と、進めた量 |
| 5 | 停止して、終了する | 結果「操作で停止」 |
| 6 | シナリオを実行する | 手順ごとの合否の表 |

画面の表示には、このドキュメントと違う言葉がいくつかあります。「」の中は、画面の表示のままです。

| 画面の表示 | このドキュメントの言葉 |
|---|---|
| 構成ファイル | 設定ファイル |
| 所見、誤り | 指摘、エラー |
| 時刻、仮想時刻 | 時間、仮想時間 |
| ステップ送り | ステップ実行 |
| 刻み | ステップ（遅れを数える単位）、ステップ幅 |

### 手順 1: GUI サーバーを起動する

```sh
vehicle-sil-gui simulation.yaml
```

#### 確認

端末に URL が 1 行表示され、ブラウザが開きます。

```text
http://127.0.0.1:34457/#token=<token that changes on every start>
vehicle-sil-gui: open the URL above (it has the token); Ctrl+C stops the server
```

ブラウザには「実行」の画面が開き、「構成ファイル」に `simulation.yaml` が選ばれています。GUI は選んだ設定ファイルをすぐに照合するので、「照合」のカードに「✓照合: 通った（誤り 0、警告 0、注記 0）」と、participant の `Engine` と `Dashboard` が表示されます。

#### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `vehicle-sil-gui` が見つからない | ツールの `bin` が `PATH` にありません。 | `get_tools.py` が表示した `export PATH=...` の行を実行します。 |
| ブラウザが開かない | ブラウザを起動できない環境か、ブラウザが一時ファイルを開けません。 | 表示された URL を、`#token=` の後ろまで含めてブラウザに貼ります。 |
| 画面でトークンが拒否されたと表示される | GUI サーバーを再起動してトークンが変わったか、URL に `#token=` がありません。 | GUI サーバーが表示した新しい URL を新しいタブで開くか、アドレスバーに貼り付けて再読み込みします。 |
| 終了コード 2 で終わる | 引数のエラーか、ランチャー、Python のパッケージ、ポートを使えません。 | 表示されたメッセージに従います（「[起動の引数と終了コード](#起動の引数と終了コード)」）。 |
| ほかの PC のブラウザから開けない | GUI サーバーは 127.0.0.1 だけで待ち受けます。 | SSH のポート転送を使います（[複数の PC で動かす](howto/multi-pc.md)）。 |

### 手順 2: シミュレーションを開始する

「実行」の画面の上にある「開始」を押します。

#### 確認

| 見る所 | 表示 |
|---|---|
| 上の状態の帯 | 「●実行中」になり、段階が「照合」「起動」「参加を待つ」「実行」の順に進みます。 |
| 「participant の状態」 | `Engine` と `Dashboard` が「● 参加した」「変数: つながった（18 個）」になります。 |
| 「ログ」 | `Dashboard` の行（`t=500 ms engine speed 1200 rpm (5 messages)` など）が増えていきます。 |

#### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| 「開始」を押せない | 照合にエラーがあります。 | 「所見」の文を読んで設定ファイルか ECU を直し、「照合し直す」を押します（[simulation-check.md](simulation-check.md)）。 |
| 「変数: つながった」にならない | ランチャーか ECU が、変数の読み書きに対応していません。 | 「[必要なもの](#必要なもの)」の「ECU の変数の読み書き」を確認します。 |

### 手順 3: 変数を見て、書き込む

ナビゲーションの「変数」を開きます。テンプレートにはダッシュボードのファイル（`simulation.dashboard.yaml`。リポジトリのビルドで `scripts/run-gui.py` を使う場合は、`examples/ecu_main/simulation.live.yaml` と `rpm-bar` パネル付きの `simulation.live.dashboard.yaml` が使われます）があるので、`Engine` のスロットル（`Engine.engine.throttle`）がスライダー、回転数（`Engine.engine.speed`）がグラフで並びます。「Throttle」のスライダーを 20 % から 40 % に動かします（自分の ECU を使う場合は、`Engine.engine.throttle` を `<Participant>.<variable>` に読み替えてください）。

#### 確認

スライダーの下に「✓ 6.600 s のステップで反映しました」のように反映された仮想時間が表示され、「Engine speed」が 1200 rpm から 1600 rpm に上がります。値の下の「8.870 s の値」は、その値を読んだステップの仮想時間です。

![ブラウザの GUI の「変数」の画面。スロットルを 20 % から 60 % に動かした後で、回転数のグラフが 1200 rpm から 2000 rpm に上がっている](images/gui-variables.png)

#### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| 変数の代わりに理由が表示される | 実行がないか、変数を読み書きできない構成です。 | 手順 2 で実行を開始し、それでも表示されるなら「[必要なもの](#必要なもの)」を確認します。 |
| スライダーやスイッチを操作できない | 出力の変数、終わった実行、切断された ECU などには書き込めません。 | コンポーネントに表示された理由を読みます（「[コンポーネントに共通の動作](gui-screens.md#コンポーネントに共通の動作)」）。 |
| 探している変数が見当たらない | ダッシュボードのファイルに書いていない変数や、監視用の変数は、後ろや畳んだセクションに並びます。 | 上の「名前で絞り込む」に、変数の名前の一部を入力します。 |

### 手順 4: 時間を止めて、1 ステップずつ進める

1. 「実行」の画面に戻り、状態の帯の「‖一時停止」を押します。
2. 「時刻」のカードの「ステップ送りの量（ms）」に `100` を入力し、「ステップ送り」を押します。
3. 「▶再開」を押します。

#### 確認

| 操作の後 | 表示 |
|---|---|
| 一時停止 | 状態の帯と「時刻」のカードの状態が「一時停止中」になり、「仮想時刻」が止まります。 |
| ステップ実行 | 「仮想時刻」が 100 ms 進み（例: 10.175 s から 10.275 s）、「前のステップ送りで進む量: 100 ms（ランチャーが刻みの倍数に切り上げます）。」と表示されます。 |
| 再開 | 状態が「実行中」に戻り、「仮想時刻」が進みます。 |

止まっている間も「変数」の画面で編集できます。通常の編集値は、同じ画面で「ステップ送り」か「再開」を押すまでローカルに保留されます（`enqueue()` など明示的にキューへ送った書き込みのみ、次のステップまで ECU 側で「受け付けた」のまま待機します）。最初のステップの前に値を設定したいときは、開始の前に「止めた状態で始める」を選びます（「[時間の操作](#時間の操作)」）。

### 手順 5: 停止して、終了する

「停止」を押してシミュレーションを止め、端末で Ctrl+C を押して GUI サーバーを終了します。

#### 確認

「結果」のカードに「■ 操作で停止」「終わり方: 止めた」と表示されます。自分で止めた実行は、失敗ではなく「操作で停止」です。Ctrl+C の後、`vehicle-sil-gui` は終了コード 0 で終わります。実行中に Ctrl+C を押したときは、シミュレーションを先に止めてから終わります（「[停止と終了](#停止と終了)」）。

### 手順 6: シナリオを実行する

シナリオ（[scenario.md](scenario.md)）は、変数に決まった手順で値を設定し、結果を確認するファイルです。設定ファイルの隣の `scenarios/`（または `vehicle-sil.yaml` の `paths.scenarios` で指定したディレクトリ）に置いたものを、画面から選べます。

1. `vehicle-sil-gui simulation.yaml` で起動します（起動したままなら、「構成ファイル」で `simulation.yaml` を選びます）。
2. 「シナリオ」で `throttle_step.yaml` を選びます。
3. 「開始」を押します。

#### 確認

| 見る所 | 表示 |
|---|---|
| 「照合」のカード（開始の前） | 「シナリオ scenarios/throttle_step.yaml も照合しました（6 手順）。」 |
| 「結果」のカード | 「✓ 成功」「終わり方: シナリオが終わった」 |
| 「シナリオ」のカード | 「✓ シナリオは通りました」と、手順ごとの行、状態、仮想時間の表（`set Engine.engine.throttle = 50` が「✓ 通った」「0 ms」など） |
| 「シナリオ」のカードのリンク「時間の軸」 | 新しいタブで、手順と、シナリオが書いた値と見た値を、仮想時刻で並べた図を、GUI の言語で開きます（「[シナリオの実行の時間の軸](#シナリオの実行の時間の軸)」） |

シナリオの実行中は、変数に書き込めません。細かいルールは「[シナリオ](#シナリオ)」にあります。

### 次に読むもの

- 「変数」の画面の並べ方を決める → 「[ダッシュボードのファイル](gui-screens.md#ダッシュボードのファイル)」
- GUI での操作を、シナリオのファイルとして保存する → 「[操作をシナリオとして保存する](#操作をシナリオとして保存する)」
- サンプルの画面に部品を足す、自分の画面を作る、ツールから GUI を動かす → 3 つの道を「[自分の画面を作る](gui-custom-screen.md#自分の画面を作る)」で比べています

## 必要なもの

| 機能 | 必要なもの |
|---|---|
| GUI サーバーの起動 | Python 3.11 以上と [uv](https://docs.astral.sh/uv/) |
| シミュレーションの照合と実行 | `version --json` の `features` に `events`、`stdin-commands`、`request`、`time-commands`、`stdin-run-until`、`state`、`speed`、`start-paused`、`scenario`、`manual-participants`、`control-server`、`initial-control-v1` がある `vehicle_sil_launch`（Control Server 付きでビルドした同じ版の vehicle-sil のランチャーなら、すべてあります。[simulation-events.md](simulation-events.md) の「プログラムから使う」） |
| 時間の操作 | `features` の `time-commands`、`speed`、`start-paused`（すべて必須。上を参照） |
| ECU の変数の読み書き（GUI サーバーの起動に必須） | Control Server を持つランチャー（`features` に `control-server` と `initial-control-v1`。`-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON` でビルドしたもの。たとえばプリセット `linux-gcc-control`、`windows-mingw-control`。[control-api.md](control-api.md)）、GUI サーバーの Python の gRPC（`grpcio`、`protobuf`。`uv sync` がインストールします）、同じ `proto/` から作った gRPC のスタブ（ビルド済みのツールに同梱） |
| 実行するシミュレーション | 設定ファイルと、そこに書いた ECU の実行ファイル（ランチャーが照合と実行で起動します） |
| 画面 | サンプルの画面のビルド（`gui/web` の `npm run build` の出力）か、自分の画面のビルド（`--web`） |
| ブラウザー | デスクトップのブラウザー。新しい版の Chromium 系（Chrome、Edge。試験はこれで回します）。Firefox でも動くはずです。画面と時間の軸が使う機能には、Chrome か Edge の 123 以降（`light-dark()`）、Firefox の 121 以降（`:has()`）が要ります |

- ビルド済みのツール（README の「[クイックスタート](../../README.ja.md#クイックスタート)」）には、Python 以外の全部（Control Server を持つランチャー、GUI サーバー、ビルドした画面、gRPC のスタブ）が入っています。必要なのは Python 3.11 以上だけで、uv があれば、Python とパッケージも uv がインストールします。Windows では `uv`（`mingw-w64-ucrt-x86_64-uv` または Windows 版 `uv`）を使い、PyPI のビルド済み wheel（`aiohttp`、`pydantic-core`、`grpcio`）が動く標準 Windows 版 Python で実行してください。MSYS2 の `mingw-w64-ucrt-x86_64-python` には GUI のパッケージをインストールできません（[build.md](build.md) の「Windows の Python と `uv` の使い分け」）。
- GUI サーバー、ランチャー、クライアントライブラリは同じ配布版に揃えてください。`vehicle-sil-gui --version`、`vehicle_sil_launch version`、インストール済みの `@vehicle-sil/gui-client@<version>`（または `chunks/` を含む `client/` ディレクトリ一式）を一致させます。GUI サーバーは起動時に、配布版（プレリリースを含む完全一致）または必須の `features` が合わないランチャーを終了コード 2 で拒否します（次項を参照）。クライアントライブラリは `api/app` と WebSocket の `hello` の `vehicle_sil_gui` を検査し、不一致なら停止します（独自クライアントでも同様に検査してください）。
- どれかがないと、GUI サーバーは起動しません。待ち受け、ブラウザーを開く、実行を始めるより前に、起動できない理由、対象のモジュールまたは実行ファイル、見つかった版と必要な版、使った Python、次に実行する手順（[build.md](build.md)）を標準エラーに一度表示し、終了コード 2 で終わります。変数なしで動くモードはもうありません（`--no-variables` は削除しました）。
- 画面を使うだけなら Node.js は不要です。画面のビルドには、`gui/web/package.json` が定め `gui/web/.npmrc`（`engine-strict=true`）が強制する Node.js `^24.15.0 || ^26.0.0`（`gui/web/.nvmrc`: `24`）と npm `>= 11.12.1` が必要です（[gui/web/README.md](../../gui/web/README.ja.md)）。

## 起動の引数と終了コード

```sh
vehicle-sil-gui [options] [<configuration file>]
```

| 引数 | 意味 |
|---|---|
| `<configuration file>` | 最初に選んでおくファイル（`--root` の下） |
| `--root <dir>` | 画面で選べるファイルの範囲。既定は、渡した設定ファイルのディレクトリ、なければカレントディレクトリ |
| `--port <n>` | 待ち受けるポート（127.0.0.1）。既定の 0 は空いているポート。80 は使えない（ブラウザが `Host` からポートを省くため） |
| `--no-browser` | ブラウザを開かない |
| `--direct-xl PEER SIL DIRECT BRIDGE` | `--root` 相対の独立した peer YAML（`vehicle_sil_peer: 1`）と、対応する SIL 実行ファイル・Vector XL 直結実行ファイル・Vector XL ブリッジ実行ファイルの組を許可する（複数指定可。実行ファイル 3 件の相対パスは GUI サーバー起動時のディレクトリ基準。認証必須のため `--no-auth` とは併用不可） |
| `--launcher <path>` | `vehicle_sil_launch` のパス（`.py` で終わるパスは、この Python で実行する） |
| `--external-registry <uri>` | 各実行を起動済みのループバック SIL Kit registry（`silkit://<loopback-host>:<port>`。ポートは 1 から 65535、パスなし。`--dashboard-uri` を付けた公式 `sil-kit-registry` など）へ接続する（「[Vector SIL Kit Dashboard で GUI の実行を観測する](#vector-sil-kit-dashboard-で-gui-の実行を観測する)」） |
| `--web <dir>` | 自分の画面を配信する: そのビルドの出力のディレクトリ（`index.html` があること）。既定はサンプルの画面（「[`--web` で配信するファイル](gui-custom-screen.md#--web-で配信するファイル)」） |
| `--dev-origin <origin>` | 画面の開発サーバー（`ng serve`、Vite など。`http://127.0.0.1:<port>` の形だけ）からのリクエストも受け付ける（「[開発サーバーを使う](gui-custom-screen.md#開発サーバーを使う)」） |
| `--json` | URL の代わりに `{"vehicle_sil_gui": 7, "url": ..., "port": ..., "pid": ..., "instance": ...}` を 1 行で表示する（ツールから起動するとき。`--no-auth` のときは `"auth": false` も入り、`url`/`dev_url` に `#token=...` は付かない） |
| `--keep-runs <n>` | サーバーが保持する完了済みシナリオのタイムラインファイル数（既定 4、最小 1）。上限超過時は過去の成功 run より失敗 run を優先して残す |
| `--stop-timeout <seconds>` | 終了するとき、実行中のシミュレーションが止まるのを待ち、ランチャーにシグナルを送るまでの時間。既定ではランチャーの終了を待つ |
| `--participant-start-timeout-ms <ms>` | 起動時に必須 participant を待つ実時間（既定 30000 ms） |
| `--participant-stop-timeout-ms <ms>` | ランチャーが participant の停止を段階ごとに待つ実時間（既定 10000 ms） |
| `--check-timeout <seconds>` | 照合（各 ECU の `--describe` を含む）の時間の上限（既定 120）。過ぎたら照合を止める |
| `--silent-after <seconds>` | 実行中のランチャーがこの時間より長く何も出力しなければ（ハートビートも来なければ）、画面に通知する（既定 5。1 以上） |
| `--no-save` | 画面は構成ファイルを保存しない。見るだけに使うとき、またはトークンがほかの人に見えうるときに（「[セキュリティ](#セキュリティ)」） |
| `--allow-command-changes` | 実行されるコマンドを変える編集と新しいファイルも、画面が保存する。そのとき、トークンを持つ人は、あなたとして任意のコマンドを実行できる（「[セキュリティ](#セキュリティ)」）。`--no-save` と一緒には使えない |
| `--no-auth` | HTTP API と WebSocket のトークン認証を無効にする（標準エラーに警告を出し、URL から `#token=...` を省く）。同じ PC 上の任意のローカルプロセスがシミュレーションの操作や `--root` 下の構成の編集を行えるようになる。`127.0.0.1`、`Host`、`Origin`、CSP、`--root` の検査はそのまま残る（「[セキュリティ](#セキュリティ)」） |

| 終了コード | 意味 |
|---|---|
| 0 | 止めた（Ctrl+C、SIGTERM） |
| 1 | 動いている間の失敗 |
| 2 | 引数のエラー（削除した `--no-variables` など知らないオプションを含む）、必要なもの（gRPC、protobuf、一致する gRPC のスタブ、`control-server` と `initial-control-v1` を持つランチャー）がない、またはランチャーやポートを使えない |

### 起動したときの動作

- `http://127.0.0.1:<port>/#token=<...>` を 1 行表示して、ブラウザで開きます。
- ブラウザには URL を直接渡さず、自分だけが読める一時ファイル（URL へ移るだけのページ。30 秒後かサーバーの終了時に消します）を開かせます。
- `--no-auth` を付けたときは、`http://127.0.0.1:<port>/`（`#token=...` なし）を表示し、一時ファイルを使わずにブラウザで直接開きます。標準エラーに警告を出し、`--json` には `"auth": false` が入ります。
- ブラウザがそのファイルを開けない（一時ディレクトリを読めないブラウザなど）ときや、ブラウザが開かないときは、表示した URL をブラウザに貼ります。
- Ctrl+C でサーバーを止めます。実行中のシミュレーションは、先に止めます。
- 画面で設定ファイルを選ぶと、ランチャーが各 ECU の `--describe` で照合し、participant ごとの `--describe` の出力（ステップ幅、ネットワーク、変数の数）を表示します。
- 設定ファイルの中の実行ファイルの相対パスは、設定ファイルのあるディレクトリが基準です（ランチャーのルール）。
- `--web` を指定せずに起動して、サンプルの画面のビルド（`gui/web` の `npm run build`）がないときは、ビルドの手順を書いたページを表示します。

### プロジェクト設定ファイル（`vehicle-sil.yaml`）

`--root` 直下に任意で `vehicle-sil.yaml` を置くと、`vehicle-sil-gui` 向けのプロジェクト単位の既定値（既定のシミュレーション構成ファイルや、シナリオ・ダッシュボード・記録ディレクトリのルート相対パス）を設定できます。`vehicle-sil.yaml` がない場合は、従来の隣接パス解決（各設定ファイルの隣の `scenarios/` と `<configuration>.dashboard.yaml`）が使われます。

```yaml
# yaml-language-server: $schema=schema/project.schema.json
vehicle_sil_project: 2
simulation: configs/bench/simulation.yaml
paths:
  scenarios:
    - scenarios/common
    - configs/bench/scenarios
  dashboard: dashboards/bench.dashboard.yaml
  recordings: recordings
```

| キー | 必須 | 内容 |
|---|---|---|
| `vehicle_sil_project` | 必須 | 形式のバージョン。常に整数 `2`。 |
| `simulation` | 任意 | `--root` 下の既定のシミュレーション構成ファイル（ルート相対の `.yaml` または `.yml` パス。`vehicle_sil_simulation` を含む構成ファイルである必要があり、`vehicle-sil.yaml` 自身は指定できません）。コマンドラインで `<configuration file>` 引数を省略して `vehicle-sil-gui` を起動したときに使われます。コマンドラインで明示した `<configuration file>` が優先されます。 |
| `paths` | 任意 | ルート相対のプロジェクトパス（`scenarios`、`dashboard`、`recordings`）をまとめるマッピング。空（`{}`）も可。 |
| `paths.scenarios` | 任意 | `--root` 下のルート相対シナリオディレクトリ文字列、または最大 32 件までの非空リスト。各設定ファイルの隣の `scenarios/` の代わりに指定順に探索されます（重複は除去されます）。まだ存在しないディレクトリも指定できます。 |
| `paths.dashboard` | 任意 | `--root` 下のルート相対ダッシュボード YAML ファイル（`.yaml` または `.yml`、`vehicle-sil.yaml` 自身は不可）。指定すると、`--root` 下の構成ファイルに対する `<configuration>.dashboard.yaml` より優先されます。そのダッシュボードファイル内のカスタム `panels:` は、引き続きそのダッシュボードファイルがあるディレクトリ基準で解決されます。 |
| `paths.recordings` | 任意 | `--root` 下のルート相対ディレクトリ。`GET api/recording` の `recording.directory` として返されます。まだ存在しなくてもかまいません。 |

- **パスの規則**: `vehicle-sil.yaml` 内のパスはすべて `/` 区切りの `--root` 相対パスとして解決されます。先頭・末尾の `/`、空セグメント（`//`）、`.` や `..`、バックスラッシュ（`\`）、`:` やドライブ文字、`.` で始まる隠しファイル・ディレクトリ、`--root` の外へ出るパスは拒否されます。
- **シンボリックリンク**: ディレクトリパス（`paths.scenarios` と `paths.recordings`）は、`--root` 下に存在する途中のディレクトリ連鎖のどこにシンボリックリンクがあっても拒否されます。ファイルパス（`simulation`、`paths.dashboard`）および `vehicle-sil.yaml` 自身は、壊れたリンクや、`--root` の外・隠しパス・非 YAML / 非通常ファイル・`vehicle-sil.yaml` 自身を指すリンクが拒否されます。
- **保存からの保護**: `vehicle-sil.yaml`、指定した `paths.dashboard` ファイル、`paths.scenarios` ディレクトリ内のファイルは、`--allow-command-changes` を付けた場合でも `POST api/config` で上書き・新規作成できません（「[セキュリティ](#セキュリティ)」）。
- **読み込みの上限とエラー**: 共通の YAML 1.2 Core 入力契約に従います（[yaml-input-contract.md](yaml-input-contract.md)。旧版 `vehicle_sil_project: 1` は拒否されるため、更新前に `python3 -m vehicle_sil_control migrate-check vehicle-sil.yaml` で確認します）。NUL バイトを含まない UTF-8、最大 64 KiB、単一の YAML 文書（`---` による 2 つ目の文書は不可）、YAML のアンカー／別名／マージ（`&name`、`*name`、`<<`）や明示タグ不可、入れ子 8 段まで、値 1000 個まで、スカラー長 1024 文字まで、重複キー・未知のキー・非文字列パス（`null` 等）不可です（`on`/`off`/`yes`/`no` は文字列として有効）。`vehicle-sil.yaml` に誤りがある場合や、`simulation` に指定したファイルが存在しない・シミュレーション構成でない場合、`vehicle-sil-gui` は起動時に終了コード `2` で終了します。
- **エディターの補完**: JSON Schema は [schema/project.schema.json](../../schema/project.schema.json) です（プロジェクトテンプレートとビルド済みツールアーカイブの双方に `schema/project.schema.json` として同梱）。`vehicle-sil.yaml` の先頭行に `# yaml-language-server: $schema=schema/project.schema.json` と書くと、エディターで補完と検査が効きます。

### Hot 起動と Cold 起動

GUI サーバーは、対応する構成では `POST api/prepare` で常駐の `vehicle_sil_launch serve` プロセスを事前準備（Hot 起動）し、非対応の構成では実行ごとの Cold 起動（`serve --once`）へ自動で切り替えます。

- Hot 起動が省くのは `vehicle_sil_launch` プロセス自体の再起動だけです。`--describe`、Control Server、SIL Kit registry / controller、各 ECU の起動は毎ラン仮想時刻 0 から走り、起動内訳は Events v4 の `phase` イベントの `t_ms` で確認できます（[simulation-events.md](simulation-events.md#イベントserve---once) の「イベント（`serve [--once]`）」）。
- 設定が `registry_uri` を固定している場合、participant に `manual: true` がある場合、実行時に手動の participant を指定した場合（GUI/API の `manual`、CLI の `--manual` に相当）、`VEHICLE_SIL_TRACE` が設定されている場合、または常駐ランチャーが予期せず終了した場合は、自動で Cold 起動（`serve --once`）へ切り替わります（[simulation-run.md](simulation-run.md#1-つのランチャーで順に実行するvehicle_sil_launch-serve) の「1 つのランチャーで順に実行する（`vehicle_sil_launch serve`）」）。

### ランチャーの探し方

ランチャーは `--launcher <path>`、環境変数 `VEHICLE_SIL_LAUNCH`、`PATH` の順に探します。

| 場合 | 動作 |
|---|---|
| `PATH` で見つけたランチャーがカレントディレクトリにある | 使わずに、終了コード 2 で終わります。 |
| ランチャーの vehicle-sil の版が、この GUI サーバーの版と違う（プレリリースを含む文字列全体で比べます） | 両方の版を表示して（同じ版の `vehicle_sil_launch` を使ってください）、終了コード 2 で終わります。サーバーの実行中に差し替えられたランチャーも、同じように断ります（`launcher-unusable`）。 |
| ランチャーの `features` に、上の機能のどれかがない | 何が足りないかを表示して（同じ版の vehicle-sil の `vehicle_sil_launch` を使ってください）、終了コード 2 で終わります。サーバーの実行中に差し替えられたランチャーも、同じように断ります（`launcher-unusable`）。 |

カレントディレクトリのランチャーを使わないのは、Windows がカレントディレクトリを `PATH` より先に探すためです。人から受け取ったフォルダで起動すると、そこにあるプログラムが動いてしまいます。そのランチャーを使うときは `--launcher` で指定します。

### ビルド済みのツールの起動スクリプト

ビルド済みのツールでは、その `bin` を `PATH` に追加して、設定ファイルのあるディレクトリで `vehicle-sil-gui simulation.yaml` のように起動します。`bin/vehicle-sil-gui`（Windows のコマンドプロンプトでは `bin\vehicle-sil-gui.cmd`）は、次のことをします。

| すること | 内容 |
|---|---|
| ランチャーを渡す | ツールの `vehicle_sil_launch` を、環境変数 `VEHICLE_SIL_LAUNCH` で GUI サーバーに渡します。 |
| gRPC のスタブを渡す | ツールのスタブを、環境変数 `VEHICLE_SIL_CONTROL_STUBS` で渡します。 |
| パッケージをインストールして起動する | `uv run` で `python/requirements.txt` のパッケージ（バージョンとハッシュを固定）をインストールして起動します（2 回目からは uv のキャッシュを使います）。 |
| Python を選ぶ | 固定したパッケージの wheel があるバージョン（3.11 から、テストしている `.python-version` のバージョンまで）を uv が選び、なければダウンロードします。 |

- パッケージをソースからビルドはしません。
- uv がないときは、Python 3.11 以上の仮想環境に `python -m pip install --require-hashes -r <tools>/python/requirements.txt` でインストールし、その Python を環境変数 `VEHICLE_SIL_PYTHON` で指定します。足りなければ、そのことを表示して終了コード 2 で終わります。
- GUI サーバーの Python は、カレントディレクトリのモジュールを読み込みません（`python -P`）。
- `bin/vehicle-sil-gui` は `uv run` 経由でサーバーを起動するため、自動化から停止するときは `uv` の PID だけに `SIGKILL` を送る（子プロセスの Python が残ります）のではなく、`SIGTERM` を送るかプロセスグループにシグナルを送ってください（POSIX は `killpg`、Windows は `taskkill /T`）。
- ラッパースクリプトから `vehicle-sil-gui` を起動して標準出力から `--json` を読むときは、寿命の長い孫プロセスへ読み取りパイプのハンドルが引き継がれたまま EOF を待ち続けないようにしてください（無関係な子プロセスへ stdout/stderr パイプを開いたまま渡さず、プロセス終了ではなく最初の JSON 行だけを読み取ります）。`--port` 競合時は即座に終了コード `2` で終了します。

### リポジトリから起動する

リポジトリのルートで `uv sync` をしてから、ビルドしたランチャーを `--launcher` で渡して起動します。例は、ビルドした ECU の例（`build/<preset>/examples/ecu_main/`。CMake が設定ファイルを実行ファイルの隣にコピーします）です。

```sh
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  build/<preset>/examples/ecu_main/simulation.yaml
```

`scripts/run-gui.py` は、この起動を 1 つのコマンドにしたものです。`build/` の下から Control Server を持つランチャーを探し、その隣の例の `simulation.live.yaml` で GUI サーバーを起動します。ビルドはしません。

```sh
scripts/run-gui.py
```

| 場合 | `scripts/run-gui.py` の動作 |
|---|---|
| ランチャー、例、画面のビルド、uv のどれかがない | それを作るコマンドを表示して、終了コード 1 で終わります。 |
| `--launcher` や設定ファイルに渡したファイルがない | 引数のエラー（終了コード 2）です。 |
| `build/` の外のランチャー（展開したツールのものなど）を `--launcher` で渡す | 隣に例がないので、設定ファイルも渡します。 |
| `--dry-run` を付ける | 探した結果と、起動するコマンドだけを表示します。 |

- 表示するコマンドは、リポジトリのルートで実行する形です。ほかのディレクトリから呼んだときは、実行する場所を最初の行で示します。
- ビルドでは、ブリッジはそれぞれ自分のディレクトリ（`build/<preset>/bridges/<name>/`）にあり、ランチャーはブリッジを自分の隣か `PATH` から探します。このスクリプトは、ランチャーのビルドにあるブリッジのディレクトリを GUI サーバーの `PATH` の先頭に足すので、外部につなぐ実行（`--connect`）と接続先の一覧がブリッジを見つけられます。`build/` の外のランチャーでは、ブリッジは隣にあります。
- Windows では、Ctrl+C で全部が止まります。このスクリプトのプロセスだけを終了させると（ツールからの終了、タスクの終了）、GUI サーバーと実行中のシミュレーションが残ります。ツールから止めるときは、プロセスツリーごと止めます（`taskkill /T /PID <pid>`）。

### 別画面の Workbench サンプルアプリ（リポジトリ専用）

> [!NOTE]
> 標準の `vehicle-sil-gui`（ビルド済みツールアーカイブ同梱版を含む）の「変数」画面（`/variables`）には、高密度の **ワークベンチ** 表示（**標準** / **ワークベンチ** 切替、`S` / `M` / `L` 表示密度、種別フィルターチップ、バス方向ゲート）が標準で組み込まれています（「[標準表示とワークベンチ表示](gui-screens.md#標準表示とワークベンチ表示)」）。これを使うために `gui/web/workbench` をビルドする必要は**ありません**。

`gui/web/workbench` は、`@vehicle-sil/gui-client` を使って作った**別のリポジトリ専用英語サンプルアプリ**（ビルド済みツールアーカイブには含まれません）です。リポジトリのルートからビルドして起動するには次を実行します。

~~~sh
npm --prefix gui/web/workbench ci
npm --prefix gui/web/workbench run build
scripts/run-gui.py --workbench
~~~

上部の **Network** でシミュレーション構成を選ぶと、対応構成では `POST api/prepare` で Hot 起動を使います（[Hot 起動と Cold 起動](#hot-起動と-cold-起動)）。構成に `variants:` があるときは **Variant** メニューが現れ、選択時に `{ file, variant }` で `POST api/prepare` を呼び出します。開始時は単一のチェックで判定し、Workbench 画面では数値の Run ID ではなく構成ファイルと状態で実行を示します。**Network Designer** では、その構成のバスと ECU チャネルの接続先を編集できます。上部の **Scenario** には、構成ファイルと同じ階層にあるサーバー側の `scenarios/` から実行できる YAML が並びます。シナリオに `cases:` があるときは **Case** メニューが現れ（選択中バリアントを `only:` で除外するケースは無効化）、**Scenario** タブに由来バッジ・型別入力・個別/一括リセット付きの **Scenario parameters** 表が表示されます。**Free run** と **Record & start** は、**Stop at (ms)** を空欄にすると、仮想時間で自動停止しません。時刻を入力すると、Check と再生に同じ設定が適用されます。

**Record & start** で開始した実行では、**Scenario** タブの **Load recording** で記録されたシナリオ YAML を読み込めます。実行中に読み込むと `end_ms` は省かれて最後の `set` 手順で止まり、実行終了後に読み込むと記録元の終了仮想時刻から確定した `end_ms` が入ります。シナリオを選び、ランチャーが `scenario-handover` に対応しているときは、**After scenario** で **Stop run**（既定）または **Pause for manual control** を選べます。**Pause for manual control** を選ぶと **Stop at (ms)** は無効になり送信されません。引き継ぎが成立した後は、同じ実行のまま **ECU I/O** がアンロックされ、手動書き込みと **1 step** / **Resume** / **Speed** を続けられます。

**Settings → Scenario folder** では、**Scenario** タブで YAML を開いたり保存したりするローカルフォルダを選びます。ブラウザーが読み取り専用でフォルダを開く場合、**Save YAML** はファイルをダウンロードします。ローカルの YAML をサーバーで実行するには、選択中の Network のサーバー側 `scenarios/` に置き、実行リストを更新します。

### Vector SIL Kit Dashboard で GUI の実行を観測する

`vehicle-sil-gui`（または `scripts/run-gui.py`）に `--external-registry silkit://<loopback-host>:<port>` を渡すと、ブラウザ GUI や Workbench の通常の **Start** による実行を、Vector SIL Kit Dashboard につないだ起動済みの公式 `sil-kit-registry` へ接続できます（[simulation-run.md](simulation-run.md#vector-sil-kit-dashboard-で実行を観測する--external-registry) の「Vector SIL Kit Dashboard で実行を観測する（`--external-registry`）」）。

```sh
sil-kit-registry --listen-uri silkit://127.0.0.1:8500 --dashboard-uri http://localhost:8082
vehicle-sil-gui --external-registry silkit://127.0.0.1:8500 simulation.yaml
# or, from a repository build:
scripts/run-gui.py --external-registry silkit://127.0.0.1:8500
```

- 待機中（Hot 起動の `POST api/prepare` を含む）は外部 registry へ接続しません。**Start** を押すたびに新しい `silkit://<host>:<port>/vsil-<16hex>` の URI が採番され、**Stop** してから再び **Start** を押すと、前の実行とデータが混ざらずに Vector SIL Kit Dashboard 上で新しい Simulation として表示されます。
- 設定ファイル（または選んだ機種）の `command` に `Remote` メトリクスシンク付きの `--silkit-config` を指定した participant は、GUI での実行中に標準の SIL Kit メトリクスも Vector SIL Kit Dashboard へ送信します。

## 停止と終了

| 操作 | 起きること |
|---|---|
| 画面の「停止」 | ランチャーの標準入力に `stop` を送り、順に止めます。 |
| 画面の「強制停止」 | もう一度 `stop` を送り、ランチャーは participant の終了を待たずに止めます。停止処理中や手動 participant が残っている間は、各タブ共通の上部操作バーから直接押せます。 |
| サーバーの終了（Ctrl+C、SIGTERM、端末を閉じた） | 照合をすぐ止め、ランチャーの標準入力を閉じて順に止めさせます。 |
| 2 回目の Ctrl+C | 待ちを省きます。 |
| サーバーの強制終了 | ランチャーは標準入力の終わりを受け取って、自分で止まります。 |

- 標準入力を読まないランチャーは、「停止」でも「強制停止」でも止まりません。そのときはサーバーを止めます。
- サーバーの終了では、ランチャーの入力を閉じて終了を待ちます。`--stop-timeout` を指定してその時間内に止まらなければ、ランチャーのプロセスグループに SIGTERM（Windows は Ctrl+Break）を送り、5 秒後にグループを強制終了します（Windows は `taskkill /T /F`）。2 回目のシグナルは最初の待機と、その後の 5 秒の待機をどちらも打ち切ります。タイムアウトを指定せず、ランチャーが終了できない場合は、2 回目のシグナルで強制停止できます。
- サーバーが止められるのは、ランチャーと、ランチャーと同じプロセスグループにいるものまでです。participant の後始末はランチャーの役目です（ランチャーは participant を別のプロセスグループで起動します）。
- ランチャーが終わっても、ランチャーが起動したプロセスが出力を開いたままのときは、2 秒待ってから実行を終わりにし、画面に通知します。そのプロセスは残っているかもしれません。
- 自動化から `uv run` 経由で `bin/vehicle-sil-gui` を動かしているときは、`uv` の PID だけに `SIGKILL` を送るのではなく、`SIGTERM` を送るかプロセスグループ（POSIX は `killpg`、Windows は `taskkill /T`）を終了させてください。

## セキュリティ

GUI サーバーはプロセスを起動できます（設定ファイルに書いたコマンドを、ランチャーが起動します）。そのため、自分の PC の上で自分だけが使う前提で、次のように守っています。

- **待ち受けるアドレス**: 127.0.0.1 だけで待ち受けます。ほかの PC からは開けません（SSH のポート転送で見る手順は [howto/multi-pc.md](howto/multi-pc.md)。転送は同じポート番号で）。`Host` は `127.0.0.1:<port>` だけを受け付けます（`localhost` は、ブラウザが先に `::1` へ接続することがあり、そこで別のプログラムが待ち受けられるので受け付けません）。
- **トークン**: 既定では、起動のたびに新しいトークンを作ります。トークンは表示した URL の `#token=` の後ろにだけあり、画面はそれを読んだら URL から消します。API と WebSocket はトークンがないと応答しません。URL を人に渡さないでください。明示的に `--no-auth` を渡したときだけ HTTP API と WebSocket のトークン認証を無効にします。その場合も、それ以外の保護（`127.0.0.1`、`Host`、`Origin`、CORS 不許可、CSP、`--root`、`--no-save`、`--allow-command-changes`、外部接続先の検査、ランチャーの gRPC Control Server トークン）はすべて有効なままです。
- **ほかのウェブページ**: ほかのウェブページからのリクエストを拒否します（`Host` と `Origin` の検査。CORS は許可しません）。
- **設定ファイル**: 画面から使えるのは `--root` の下の設定ファイルだけです。外へ出るパスや、root の外へのシンボリックリンクは、検査の時点で拒否します（検査の後に root の中でリンクを差し替えることは防げませんが、root に書ける人は設定ファイルをそのまま置けます）。ランチャーに渡す引数はサーバーが決まった形で組み立て、任意のコマンドは受け取りません。ただし、`--allow-command-changes` で起動したときを除きます（下の「文の保存」）。
- **保存していない文の照合**: 画面が送った構成の文の照合（`POST api/check` の `text`）は、何も起動しません。ランチャーは、各実行ファイルの `--describe` の出力を、サーバーが保存したファイルの照合から取っておいた説明から取ります。サーバーにその説明がないとき、またはその後に保存したファイルが変わったときは、サーバーが先に保存したファイルを照合するので、その実行ファイルが `--describe` で起動します（実行の画面がファイルを開いたときと同じです）。サーバーは画面のために構成ファイルの文を読みます（`GET api/config`）。画面が読めるのは根の中の構成ファイルの文だけです（`.` で始まる部分のあるパスと、先頭の近くに `vehicle_sil_simulation` のないファイルは読みません）。説明はサーバーの一時ディレクトリにあり、サーバーが止まるときに消します（[gui/protocol/README.md](../../gui/protocol/README.ja.md#構成ファイルの文apiconfigapicheck-の-textapidescribe) の「構成ファイルの文」）。
- **文の保存**: 画面は構成ファイルの文を保存できます（`POST api/config`）。既定では、サーバーが保存するのは、実行されるコマンドを変えない編集だけです。ランチャーが文を照合して保存したファイルと比べ（`check --compare-commands`）、ランチャーが `"same"` と言ったときだけ保存します（ネットワーク、その写像、`external` の編集）。サーバー自身は YAML を比べず、比べられないものは保存しません。書くのは根の中の構成ファイルだけです。`GET api/configs` がシミュレーションの構成として出す、いまあるファイルを、画面が読んだ印で、同じディレクトリーの新しいファイルから置き換えます。ほかに書くファイルは、すべて一時ディレクトリーの中です。`--no-save` では何も保存しません。`--allow-command-changes` では、実行されるコマンドを変える編集も保存し、新しいファイルも作ります（ダッシュボードのファイルと、`scenarios` ディレクトリーの中は除く）。そのとき、トークンを持つ人は、あなたとして任意のコマンドを実行できます。構成ファイルに保存すれば、次の照合で `--describe` つきで起動するからです。`--web` で出した画面とそのパネルのコードも同じ origin で動くので、これに含まれます。既定のままでも、トークンを持つ人は、画面の一覧に出る構成ファイルのうちランチャーが比べない所（ネットワーク、`external`、`params`、コメント、照合が失敗する文）を書き換えられ、サーバーは前の中身の控えを残しません。見るだけに使うとき、またはトークンがほかの人に見えうるときは、`--no-save` で起動してください。`--allow-command-changes` のとき、サーバーは起動時に標準エラーにそう出し、API の `allowed.save` が同じ注意を画面に渡します（[gui/protocol/README.md](../../gui/protocol/README.ja.md#文を保存するpost-apiconfig) の「文を保存する」）。
- **ECU の変数**: ランチャーの Control Server（127.0.0.1 の空いているポート）から読み書きします。
  - ランチャーのプロセスごとに新しいトークンを作り、自分だけが読めるファイル（一時ディレクトリの `vehicle-sil-gui-control-*.txt`。POSIX では権限 0600）でランチャーに渡します。
  - 1 回の実行のために起動したランチャー（`vehicle_sil_launch serve --once`）: ファイルは、ランチャーが読んだ後（Control Server が待ち受けを始めたとき）に消し、実行の終了時にも消します。
  - 常駐するランチャー（`vehicle_sil_launch serve`。`POST api/prepare` で準備します）: ランチャーは実行を始めるたびにファイルを読み直すので、ファイルはそのランチャーが動いている間は残り、ランチャーが終わったとき（設定ファイルが変わったとき、失敗したとき、GUI サーバーが止まるとき）に消します。
  - このトークンは、ランチャーの引数、イベント、画面への通知、エラーの文のどこにも出しません。同じ PC のほかのプロセスは、このトークンなしでは Control Server を使えません。
  - GUI サーバーが接続するのは、ランチャーが通知した `127.0.0.1:<port>` だけです。
  - 画面からの書き込みは、ほかの API と同じ検査（トークン、`Host`、`Origin`）を通り、変数の一覧にある書き込める変数へ、型と範囲の合う値だけを渡します。
- **ネットワークを外につなぐ**: `connect` の先（ファイルのネットワークを実機のバスにつなぐ先）は、そのファイルのそのネットワークの直近の `POST api/connections` が、ちょうど同じ文字列で使えると一覧に載せ、その後にファイルが変わっていないときだけ、ランチャーに渡ります。実行は、ランチャーを起こす直前に照らします（そうでなければ 400 `target-not-listed`。`none` に一覧は要りません）。こうして画面が送る先は、ランチャーがこのコンピューターで見つけたデバイスだけで、一覧は画面が尋ねたネットワークの分だけ作ります。構成ファイルに書かれたブリッジ（`role: bridge`。`enable` や variant で取り込めます）は、ファイルのほかのコマンドと同じくファイルの中身で、照らしません（[gui/protocol/README.ja.md](../../gui/protocol/README.ja.md#ネットワークを外につなぐconnecttime_policyapiconnections) の「ネットワークを外につなぐ」）。
- **シナリオ**: シナリオ（設定ファイルの隣の `scenarios`、または `vehicle-sil.yaml` の `paths.scenarios` で指定したルート相対のディレクトリにある `.yaml` / `.yml`）は、その一覧にあるものだけをランチャーに渡します。`..`、絶対パス、NUL、長すぎる名前、`.` で始まる名前、シンボリックリンク（ファイルも、シナリオのディレクトリとその上のディレクトリも）は一覧に入らず、指定しても拒否します。保存するシナリオの YAML は、サーバーが文字列として返すだけで、ファイルを書きません。
- **プロジェクト設定ファイル（`vehicle-sil.yaml`）**: `--root` 直下の任意のプロジェクト設定ファイルは、サイズ・入れ子・ノード数の上限付きで YAML の安全な読み方（別名・タグ不可）で読み込み、すべての設定パスに厳格な `--root` 境界・シンボリックリンク検査を適用します。また `POST api/config` からの上書きもできません（「[プロジェクト設定ファイル（`vehicle-sil.yaml`）](#プロジェクト設定ファイルvehicle-silyaml)」）。
- **ダッシュボードのファイルとカスタムパネル**: ダッシュボードのファイル（設定ファイルの隣の `.dashboard.yaml`、または `vehicle-sil.yaml` の `paths.dashboard`）とカスタムパネル（`panels/` の `.js` / `.mjs`）は、設定ファイルと同じく root の中のものだけを読み、配信します。ダッシュボードのファイルは YAML の安全な読み方で、大きさと入れ子と値の数に上限を設け、別名（`*name`）を使わせません。パネルは同じ origin から配信するので、CSP（`script-src 'self'`）は緩めません。パネルのモジュールの URL には、トークンの代わりに起動ごとの別の乱数が入ります（「[カスタムパネル](gui-screens.md#カスタムパネル)」）。
- **時間の軸のファイル**: シナリオの実行のファイルは、サーバーの一時ディレクトリ（POSIX では自分だけが読める）に置き、トークンを付けたときだけ配り（`api/timeline/<run_id>`）、サーバーが止まるときに消します。`timeline/` の時間の軸のページは、画面のファイルと同じく、トークンなしで配ります。ページは、画面がトークンを持つ所からトークンを読むか、`sessionStorage` が引き継がれなかった場合は開いている同じ origin の GUI タブから `BroadcastChannel` で受け取ります（「[シナリオの実行の時間の軸](#シナリオの実行の時間の軸)」）。トークンをアドレスや閲覧履歴に入れることはありません。
- **画面のファイル**: 画面は、起動した人が指定したディレクトリ（`--web`。なければサンプルの画面）の中のファイルだけを配信します（「[`--web` で配信するファイル](gui-custom-screen.md#--web-で配信するファイル)」）。その画面は、同じ origin で、トークンを持って動き、GUI でできることを全部できます（`--allow-command-changes` では、あなたとして任意のコマンドを実行することも含みます）。`--web` には、自分が信頼する画面だけを渡します（root と同じく、人からもらったものは先に読みます）。
- **同時の実行**: 実行は、サーバー 1 つにつき一度に 1 つです。同時に開始を頼まれても、開始するのは 1 つだけです。サーバーを 2 つ起動すれば、実行も 2 つ動きます。

守れないもの:

- **同じ PC のほかの利用者**。トークンは、表示した URL（端末、`--json` の出力、それを読んだツールのログ）を見られる人には見えます。トークンを持つ人は、ブラウザを使わずに `Host` と `Origin` を自由に書けるので、API を全部使えます。ブラウザのコマンドラインにはトークンを載せません（ほかの利用者はプロセスの引数を読めることがあるため）が、端末の表示は守りません。トークンを持たない人でも、WebSocket の接続を開き続ければ、画面が接続するのを妨げられます（認証前の接続は 16 本までで、あふれると古いものから閉じるので、画面は何度か試せば接続できますが、妨げる側が開く速度には勝てません）。
- **root の中身**。root の中のものは、画面で開いただけで動きます。実行の画面は、選んだ設定ファイルをすぐに照合し、照合は各 ECU の実行ファイルを `--describe` で起動します。ネットワークの設計の画面も、開いたファイルについて同じことをします。変数の画面は、ダッシュボードのファイルの `panels:` のモジュールを読み込み、パネルは画面の中でトークンを持って動きます（実行を開始できるので、root の中の設定ファイルに書いたコマンドを動かせます）。root に書ける人は、GUI を使う人の権限でコマンドを動かせます。信頼できないリポジトリやディレクトリを root にしないでください（人からもらったものは、先に設定ファイル、`*.dashboard.yaml` の `panels:`、`panels/` の中身を読みます）。ほかの人が書ける場所（共有のディレクトリ、`/tmp` の下など）も root にしないでください。
- **ブラウザの拡張機能**。拡張機能は画面とその `sessionStorage`（トークンを持つ）を読めます。
- **`--allow-command-changes` のときのトークン**。これで起動すると、トークンを持つ人は、構成ファイルに任意のコマンドを書けます。トークンを見たほかの利用者、ブラウザの拡張機能、`--web` の画面やパネルのコードが、あなたとしてコマンドを実行できるようになります。1 人で使い、参加者やコマンドも画面で変えたいときだけ、これで起動してください。
- **`--no-auth` で起動したとき**。HTTP API と WebSocket のトークン認証が無効になるため、同じ PC 上の任意のローカルプロセス（`127.0.0.1:<port>` に接続して `Host` と `Origin` を付けられるほかのローカル利用者のプロセスを含む）が、シミュレーションの開始・停止、ECU 変数の読み書き、`--root` 下の構成ファイルの保存（`--no-save` がない限り）を行えます。さらに `--allow-command-changes` と組み合わせると、**同じ PC 上の任意のローカルプロセスが、あなたのユーザー権限で任意のコマンドを実行できます**（サーバーは標準エラーに追加の警告を出し、`allowed.save.caution` にも反映します）。`--no-auth` は信頼できるローカル環境だけで使い、保存が不要な場合は `--no-save` を併用し、`--allow-command-changes` との併用は避けてください。
- 同じ利用者の権限で動くプログラムは、もともと何でもできるので、対象にしていません。

## 時間の操作

時間を進めるのはランチャーで、GUI はコマンドを渡して、その結果を表示するだけです。コマンドの意味と遅れの数え方は、ランチャーのルールのとおりです（[simulation-run.md](simulation-run.md) の「速度を指定して動かす」と、[simulation-events.md](simulation-events.md) の「標準入力のコマンド」）。

| 場面 | 画面の場所 | できること |
|---|---|---|
| 開始の前 | 「構成ファイル」のカード | 速度（構成のとおり、最速、等速、倍率）と「止めた状態で始める」を選びます。 |
| 実行中 | 状態の帯 | 「一時停止」と「再開」を押します。 |
| 実行中 | 「時刻」のカード | 仮想時間、いまの速度、実際の速度、一時停止しているかを見て、ステップ実行（ミリ秒を入力）と速度の変更をします。 |
| 終了の後 | 「結果」のカード | 時間の進み方（速度、仮想時間、かかった実時間、実際の速度、一時停止していた時間、速度を合わせたときの遅れ）を見ます。 |

- ランチャーの `time-commands`、`stdin-run-until`、`state`、`speed`、`start-paused` は起動時に必須として確かめるので、サーバーはコマンドごとには確かめません。
- GUI が `speed` なしで始めた実行は実時間（`1`）で進みます。ランチャーの既定（`max`）はコマンドラインと Python のものです。サーバーは既定を `api/app` の `limits.speed_default` で伝えます。
- シミュレーションの外につながる実行（ファイルに `role: bridge` の participant がいる、または実行の要求に `connect` がある）では、ランチャーが、一時停止、ステップ、1 以外の速さを、理由 `outside-real-time` で断ります。コマンドラインのときと同じです（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」）。これはランチャーの規則です。GUI サーバーは自分の規則を持たず、答えを中継します。要求の `time_policy`（`"free"`）がこれを外し、実行が実時間を守るかは、照合の `time_lock` が言います。「時刻」のカードは、一時停止とステップの下にランチャーの理由を出し、「等速」のほかの速さは選べません（カードが、この実行で選べる速さは等速だけだと言います）。
- 時間の操作ごとの、使えるか、使えない理由、ステップと速さの範囲は、クライアントのライブラリの `controls` から来ます（[gui/client/README.ja.md](../../gui/client/README.ja.md) および「[操作の理由コード・注意コードと `--time-policy`](gui-custom-screen.md#操作の理由コード注意コードと---time-policy)」）。画面は自分の規則を持ちません。画面に言葉のある理由は画面の言語で、ほかの理由はランチャーの英語の文のままで出ます。注意（コマンドは受け付けるが、先に知っておくとよいこと。`outside-not-real-time` など）も同じ場所に出ます。
- 途中から開いた画面や、別のタブも、同じ時間の状態を表示します（サーバーの要約に、最後の `time` と `command` のイベントがあるため）。
- 指摘 `behind-real-time` と `coarse-time-step` は、ほかの指摘と同じく結果の指摘に表示されます。

### 止めた状態で始める

- 止めた状態で始めると、全員がそろったところで仮想時間 0 に止まり、再開かステップ実行を待ちます。
- 速度は前の実行のものが選ばれていますが、「止めた状態で始める」は前の実行から引き継ぎません（気づかずに止まったまま始まらないように）。
- GUI サーバーの実行はどれも変数を読み書きできるので、最初のステップの前（時刻 0 のステップが走る前）で止まります（ランチャーのルール。[control-api.md](control-api.md) の「始まる前に書く」）。この間に書き込んだ変数は、時刻 0 のステップで反映されます。
- ランチャーは、最初のステップの前で止まっている間は `time` のイベントを出力しませんが、再開とステップ実行を受け付けます（ランチャーの `state` のイベントの `holding`。ライブラリでは `isHolding(session)`）。

### 一時停止、再開、ステップ実行

- 「一時停止」と「再開」は別のボタンで、開始してから結果が出るまで、いつも「開始」と「停止」の後の同じ場所にあります。「開始」と「停止」の位置は動かず、停止を頼んだ後も、押せないまま残ります。
- 使えない方のボタンは押せません（押している最中に、同じ場所のボタンの意味が入れ替わりません）。フォーカスは受け、説明が理由を言います。押しても何も変わらないとき（すでに一時停止している、一時停止していない）のほかは、「時刻」のカードにも理由が出ます。
- とても狭いウィンドウでは、ボタンは記号（‖ と ▶）だけになります（名前はスクリーンリーダーに残ります）。
- ステップ実行は一時停止している間だけできます。ステップ実行の途中も、ランチャーと同じく一時停止の扱いで、再開とステップ実行ができます。
- ステップ実行では、ランチャーがステップ幅の倍数に切り上げた、実際に進む量を表示します。
- 送ったコマンドにランチャーが応答する（`command` のイベントが届く）までは、次のコマンドを送りません（ダブルクリックで 2 回進まないように）。
- 5 秒たっても応答がなければ（入力を読まないランチャー）、待つのをやめて操作を押せるように戻し、応答がないことを表示します（帯のボタンの説明も同じ理由を指します）。
- シミュレーションが終了に入ったら（段階が「停止中」）、時間の操作はできません。
- ランチャーが受け付けなかったコマンドは、その理由を表示します。

### 遅れの表示

速度を数値で指定して動かしている間（最速ではない間）、遅れたステップの数、最大の遅れ、ずれの合計、いまの遅れを表示します。

- 許容（`late_tolerance_ms`）を超えて遅れたステップがあるときだけ、色だけでなく文で通知します（状態の帯と「時刻」のカード。途中で最速に変えても残ります）。
- いまの遅れ（`late_ms`）は、数値として表示するだけで、文の条件にしません。ステップの同期のたびに、許容の範囲内の小さな値が出たり消えたりするためです（許容を超えて止まっているステップは、ランチャーが遅れたステップにその場で数えます）。
- スクリーンリーダーが読み上げるのは状態の帯の 1 か所だけで、遅れが「ある」になったときに 1 回です（数が変わるたびには読み上げません）。

### 時間の操作の API

| リクエスト | すること |
|---|---|
| `POST api/run` の `speed`、`start_paused` | ランチャーの `--speed`、`--start-paused`。`speed` なしで始めた実行は実時間（`1`）で進みます。GUI から始める実行は既定で実時間、コマンドラインと Python から始める実行は既定で `max` です（成功時は `{instance, run_id}` の Ack を返し、照合失敗時は前の実行画面を消さずに同期で `422 check-failed` を返します） |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "pause"}` または `"resume"` | 一時停止、再開（`{run_id, command}` の Ack を返す） |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "step", "ms": <ms>}` | ステップ実行（一時停止している間だけ。ランチャーがステップ幅の倍数に切り上げ、`{run_id, command}` の Ack を返す） |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "run_until", "at_ms": <ms>}` | `at_ms` まで進めて一時停止（一時停止中・実行中のどちらでも可。`{run_id, command}` の Ack を返す） |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "speed", "value": <number or "max">}` | 速度の変更（一時停止はそのまま。`{run_id, command}` の Ack を返す） |
| `POST api/stop-session` `{"force": <bool>, "run_id": "<run_id>", "instance": "<instance>"}` | 指定した実行の停止（`{instance, run_id}` の Ack を返す。非ターゲットの `POST api/stop` は廃止） |
| `POST api/prepare` `{"file": ...}` | 常駐ランチャーの準備（`{instance}` の Ack を返す） |
| `POST api/run` の `peer`、`initial_inputs` | 常駐 `serve` 上で初回 1 participant のみを起動（`peer` 必須の任意の真偽値・数値 `initial_inputs` を指定可）。単発 `serve --once` へのフォールバック時は `409 launcher-unsupported`（`detail.mutated: false`）で拒否 |
| `POST api/runs/<run_id>/peers/start` `{"instance": ..., "peer": ..., "keep_inputs"?: ..., "reset_inputs"?: ..., "initial_inputs"?: ..., "timeout_ms"?: ...}` | Control Server `StartPeer`（`peer-control-v1`）で個別 participant を起動・再起動する。保持済み `kept_inputs`・`reset_inputs`・明示 `initial_inputs` を 1 回だけ解決し自動再送しない（`{instance, run_id, peer, connection_id, incarnation}`） |
| `POST api/runs/<run_id>/peers/stop` `{"instance": ..., "target": {"peer": ..., "incarnation": ..., "connection_id": ...}, "timeout_ms"?: ...}` | 正確な `(peer, incarnation, connection_id)` で固定した個別 participant を Control Server `StopPeer` で停止する（`kept_inputs`・`Recording` は不変、`{instance, run_id, peer, connection_id, incarnation, forced}`）。引き継ぎ前のシナリオ実行中は `409 scenario-running` で拒否するが全体の `POST api/stop-session` は引き続き利用可能 |

`api/time` は、ほかの API と同じ検査（トークン、`Host`、`Origin`、JSON の本文）を通ります。サーバーはコマンドをランチャーの標準入力に 1 行で書いて `{run_id, command}` をすぐ返し、ランチャーの応答は待ちません（止まっているランチャーでリクエストが固まらないように。入力を読まないランチャーでも、長くて約 2 秒で返ります）。状態の更新は `(instance, run_id, stream_seq)`（`run_id` は `"<instance>-<n>"`）で番号付けされた単一の WebSocket ストリームで届きます（再接続の差分ログ再生は `auth` の `{token, instance, run_id, after_stream_seq}` と `hello.replay.after_stream_seq` を使い、`GET api/session` は静止読み取りエンドポイントとして残ります）。受け付けたかどうかは、ランチャーの `command` のイベントで届きます。コマンドには `id`（0 から 2^53 までの整数）を付けられ、ランチャーはその答えの `command` のイベントに同じ `id` を返すので、画面は、ほかのコマンドへの答えと見分けられます。`step` と `run_until` は任意の `if_time_epoch`（0 以上の `int64`、`0` から `2^63 - 1`。検査を省くときは省略。負値と `null` は GUI サーバーが HTTP 400 `invalid-field` で拒否し、`2^63 - 1` を超える整数はランチャーへ転送されて `invalid-argument` で拒否されます）も受け付けます。形とエラーの `code` は [gui/protocol/README.md](../../gui/protocol/README.ja.md) にあります。

## シナリオ

シナリオ（[scenario.md](scenario.md)。ECU の変数に決まった手順で値を設定し、結果を確認するファイル）を、画面から選んで実行します。「構成ファイル」のカードに「シナリオ」のフィールドがあります。

| 項目 | 内容 |
|---|---|
| 置き場所 | 既定では、設定ファイルの隣の `scenarios`（`simulation.yaml` なら同じディレクトリの `scenarios/`）直下の `.yaml` と `.yml` が一覧に出ます。`--root` の `vehicle-sil.yaml`（`vehicle_sil_project: 2`）に `paths.scenarios`（ルート相対のディレクトリ文字列またはリスト。例: `paths.scenarios: [scenarios, my_tests]`）を指定している場合は、代わりにそのディレクトリ群を順に探索します。`scenarios/templates/` などのサブディレクトリは除外されるため、再利用用のテンプレートファイルが選択欄に混ざりません。選択肢には、ファイル名に続けて、シナリオ自身の `name:`（あれば）も出るので、選ぶ前にシナリオを見分けられます。 |
| バリアントとケース | 設定ファイルに `variants:` があると「バリアント」欄が、シナリオに `cases:` があると「ケース」欄が表示されます。選択中バリアントが `only:` の対象外となるケースは理由付きで選択不可になります。必須のバリアントやケースが未選択のときは、赤い誤り件数ではなく「バリアントを選んでください。」「シナリオのケースを選んでください。」と案内します。GUI の 1 回の実行は選んだ 1 ケースを実行します（`1 POST /api/run = 1 Session = 1 Timeline`）。全ケース一括実行は CLI の `vehicle_sil_launch test` を使います。 |
| パラメータ | シナリオにパラメータやテンプレートの型定義（`params`・`param_meta`・`missing_params`）がある場合、「パラメータ」表に実効値・由来バッジ（`シナリオ`・`構成`・`バリアント`・`ケース`・`上書き`・`未指定（必須）`）・型に応じた入力欄（`values` は選択欄、`boolean` は選択、`integer`/`number` は数値、`string` は `"0123"` などを文字列のまま保持）と個別「戻す」・「すべてリセット」が表示されます。未指定の必須パラメータは強調表示されます。 |
| 照合 | シナリオを選ぶと、選んだ `variant`・`case`・型付き `params` を含めてシナリオつきで照合（`check --scenario`）し、シナリオのエラーは元のファイルと行（テンプレート内の `file:line` や呼び出し履歴を含む）の付いた指摘として表示されます。 |
| シナリオ終了後 | 「停止して終了する」（既定: シナリオ終了時にシミュレーションを止める）または、ランチャーが `scenario-handover` に対応している場合は「一時停止して手動操作へ引き継ぐ」（ECU を再起動せず、同じ実行のまま終了仮想時刻で一時停止する）を選びます。引き継ぎを選ぶと「停止時刻（仮想時間 ms、任意）」は無効になって消去されます。 |
| 実行 | 「停止して終了する」では、ランチャーがシナリオを時刻 0 から最後まで進め、終わったところでシミュレーションを止めます。「一時停止して手動操作へ引き継ぐ」では、シナリオが通ると終了仮想時刻で一時停止し（速度が「最速」でも）、ユーザーが「ステップ送り」か「再開」を行うまでその時刻に留まります。 |
| 結果とリセット | 実行が終わると、「シナリオ」および「結果」のカードに、全体の合否、ケース名、適用パラメータ、失敗手順の `file:line`、展開可能なテンプレート `call_stack`、失敗メッセージ（信号間比較の両辺値とサンプル時刻、および `expect_can` 手順の CAN・J1939 不一致要約を含む。[CAN・J1939 のアサーション](scenario.md#canj1939-のアサーションcodecsexpect_can) および [`steps[].can_evidence`](timeline.md#canj1939-アサーションの証拠stepscan_evidence) を参照）、および手順の表（`<file>:<line>`、任意の `name`、`skipped` を含む状態、仮想時刻、「タイムラインで表示」ボタン）が表示されます。「リセット」は対象の実行に登録された条件に、操作時の開始時一時停止と最新の目標速度を反映し、停止前に再照合します。 |
| 変数 | シナリオの実行中は、変数に書き込めません（シナリオの結果を変えないため。サーバーも `scenario-running` で拒否します）。引き継ぎが成立した後は、同じ実行のまま通常の書き込みと時間操作（「ステップ送り」「再開」「速度」）が使えるようになります。 |
| 時間の軸 | 実行が終わったら、「シナリオ」のカードのリンク「時間の軸」で新しいタブに図を開け、シナリオ失敗時はカード内の `<vehicle-sil-timeline>` が自動展開して失敗手順へフォーカスします（「[シナリオの実行の時間の軸](#シナリオの実行の時間の軸)」）。 |
| 追加で記録する信号 | ランチャーが `record-signals` に対応している場合（シナリオ実行、およびランチャーが `manual-timeline` にも対応しているときの手動実行）、「構成ファイル」カード内の「追加で記録する信号」折りたたみ欄から、申告済み participant の `<participant>.<variable>` 信号を選んでタイムラインに記録できます（既定は空で、全信号を自動記録しません）。追加信号はシナリオの合否判定に影響せず、実行前に照合され（`api/check`・`api/run` の `record`）、リセット用に `session.intent` へ保持されます。手動実行で信号を選んで終了・停止すると手動タイムライン（`scenario: null`）が書き出され、シナリオ手順や合否なしの全幅「時間の軸」カードで自動展開されます。 |
| 失敗後の追加記録 | シナリオを選んでいてランチャーが `record-after-fail` に対応している場合、「構成ファイル」カード内の「失敗後の追加記録 (ms)」欄で、通常のシナリオ条件失敗または待機タイムアウト後にサンプリング記録を継続する仮想時間（`1`〜`600000` ms、空欄で無効）を指定できます（`api/check`・`api/run`・`session.intent` の `record_after_fail_ms`）。 |
| 仮想時刻付き ECU イベント | ランチャーが `record-events` に対応している場合（シナリオ実行、およびランチャーが `manual-timeline` にも対応しているときの手動実行）、「構成ファイル」カード内の「仮想時刻付き ECU イベントを記録」チェックボックスで、`Ecu::log()` / `control::Agent::log()` による構造化 ECU イベント（組み込みのバス切断・再接続や J1939 アドレス取得イベントを含む）を上限付きでタイムラインに記録できます（既定はオフ。`api/check`・`api/run`・`session.intent` の `record_events`）。子プロセスの生の `stdout`/`stderr` パイプ出力は実時間の到着時刻しか持たないため仮想時刻軸には載らず、実時間の「ログ」カードに残ります。 |
| 仮想時刻付き CAN フレーム | ランチャーが `record-can` に対応している場合（シナリオ実行、およびランチャーが `manual-timeline` にも対応しているときの手動実行）、「構成ファイル」カード内の「仮想時刻付き CAN フレームを記録」チェックボックスで、構成された `can` ネットワーク上の仮想時刻付き CAN フレームを受動観測して記録できます（既定はオフ。`api/check`・`api/run`・`session.intent` の `record_can` と省略可能な `can_max_bytes`）。実測の仮想時刻は仮想時間同期 participant に適用され、`timestamp < 0` で届いたフレーム（ステップ 0 より前の非同期送信元など）は仮想時刻を補わずネットワークごとに `limits.can_dropped[].untimed_dropped` に計上します。なお仮想時間の進行開始後（`t >= 0`）に非同期・実時間送信元や外部ブリッジから届くフレームは、`AddFrameHandler` 呼び出し前に SIL Kit 自身がコントローラーの現在ステップ時刻を付与します。`timeline.json` 内のインラインプレビューはネットワークごとに 10,000 個、全体で 20,000 個までを保持し（捨てた件数と時刻は `limits.can_dropped[]` と「CAN フレーム」表の通知に出ます。[timeline.md](timeline.md#上限) の「上限」）、一方で C++ CAN リングバッファと併設 `.canlog` サイドカーは既定で 64 MiB（`can_max_bytes` は `65536..4294967296`）を保持して、仮想スクロール対応の CAN モニターから実行中・終了後とも `/api/runs/{run_id}/can/{summary,frames,buckets}` で照会できます（[バイナリ CAN リングログ（`.canlog`、形式 1）](timeline.md#バイナリ-can-リングログcanlog形式-1)）。リングの上書きなしにすべてのフレームを取るには、ECU の中で `spy::Scope::on_frame` で記録します（[control-api.md](control-api.md#制限) の「制限」）。 |

- ほかの場所のシナリオのファイルは選べません（「[セキュリティ](#セキュリティ)」）。
- **自由実行中の動的シナリオ実行（`run_scenario`）**: 自由実行の途中で任意のシナリオを動的に起動する機能（`--allow-scenarios` / `allow_scenarios: true` と標準入力の `run_scenario`）は、CLI（`vehicle_sil_launch run --stdin-commands --allow-scenarios` / `serve`）および Python API（`Launch` / `Serve` / `RunHandle.run_scenario()`）のみ対応しており、ブラウザの GUI からは実行できません。GUI では実行開始前にシナリオを選択してください（合格したシナリオの後に手動操作を続けたい場合は「一時停止して手動操作へ引き継ぐ」を使います）。詳しくは [simulation-run.md](simulation-run.md#動的シナリオを許可した実行--allow-scenarios) の「動的シナリオを許可した実行（`--allow-scenarios`）」および [control-api.md](control-api.md#python) の「Python」を参照してください。
- 手順の表は、ランチャーのイベント `scenario_step` で進み、結果が出たら、実行されなかった手順を含む全部の手順になります。途中から開いた画面も同じ表を表示します。
- シナリオは止めた状態では開始できず（「止めた状態で始める」は押せなくなります）、「一時停止して手動操作へ引き継ぐ」と「停止時刻（仮想時間 ms、任意）」は併用できません。
- 一時停止、ステップ実行、速度の変更、停止は、シナリオのない実行と同じです（シナリオの結果は変わりません）。GUI はこれらをランチャーの標準入力のコマンドで送ります。Control Server のクライアントの時間の呼び出しも、同じ答えになります。
- 引き継ぎが起きるのは、シナリオが `passed` で完了したときだけです。シナリオの失敗、途中での「停止」、`stop_at_ms` 到達、未完了や異常終了では決して引き継がれず、書き込み制限が維持され、引き継ぎ表示も出ません。
- 「変数」の画面で値を見られます（再生中は書き込むコンポーネントが押せず「シナリオの実行中は書けません（見るだけです）」と表示され、引き継ぎ成立後に書けるようになります）。
- サーバーの API は `GET api/scenarios?file=<configuration file>` と、`api/check`・`api/run` の `variant`・`scenario`・`case`・`params`・`after_scenario`・`record`・`record_after_fail_ms`・`record_events`・`record_can`・`can_max_bytes`、セッション要約の `session.intent`（[gui/protocol/README.md](../../gui/protocol/README.ja.md#シナリオ) の「シナリオ」）、および実行中・完了後の CAN リング照会・ASC 書き出しを行う `GET /api/runs/{run_id}/can/{summary,frames,buckets,latest,j1939/messages,j1939/messages/{seq}}` と `POST /api/runs/{run_id}/can/exports` です。ライブラリでは `front.scenarios({ file })`（その下の 1 回の呼び出しが `getLowClient(front).scenarios(file)`）、`Intent` の `variant`・`scenario`・`case`・`params`・`after_scenario`・`record`・`record_after_fail_ms`・`record_events`・`record_can`・`can_max_bytes`、正面の口の `scenario`（`case`・`params`・`handed_over`・`over_at_ms` を持つ `FrontScenario`）、`session.intent`、`isScenarioHandedOver` / `isScenarioRunning`（`@vehicle-sil/gui-client/low`）、さらに CAN・J1939 履歴照会用の `createCanQueryController()`（`@vehicle-sil/gui-client/can`）および `getLowClient(front).getCanSummary()`・`queryCanFrames()`・`getCanBuckets()`・`getCanLatest()`・`queryCanJ1939Messages()`・`getCanJ1939MessageDetail()` があります（[gui/client/README.ja.md のレシピ 7](../../gui/client/README.ja.md#7-ライブおよび保持済み-canj1939-履歴の照会createcanquerycontrollergetlowclient)）。

### シナリオの実行の時間の軸

ランチャーの `features` に `timeline` があると、GUI サーバーはシナリオつきの実行のすべてで時間の軸を記録します（ランチャーに `--timeline` を渡します。「[実行を時間の軸で記録する](timeline.md)」）。実行が終わったら、通っても失敗しても、「シナリオ」のカードにリンク「時間の軸」が出ます。新しいタブで時間の軸のページを開きます。手順と、シナリオが書いた値と見た値を仮想時刻で並べ、失敗したシナリオなら、失敗した手順、成り立たなかった条件と、そのとき見た値を出します（「[時間の軸のファイルを見る](timeline.md#時間の軸のファイルを見る)」）。ページは GUI と同じ言語です。

| 項目 | 内容 |
|---|---|
| ページ | GUI サーバーの `timeline/`（`gui/web` の `npm run bundle:timeline` または `npm run build` が `build/gui-timeline/` に出力する `timeline.html`、`page.js`、`vehicle-sil-timeline.js`。ビルド済みの道具の圧縮ファイルでは GUI の中にあります）。リンクは `timeline/?src=/api/timeline/<run_id>&lang=<ja か en>` です。ページは要素 `<vehicle-sil-timeline>` 1 つで、この要素は自分の画面にも置けます（「[自分の画面に時間の軸を置く](gui-custom-screen.md#自分の画面に時間の軸を置く)」）。 |
| ファイル | `GET api/timeline/<run_id>`（ほかの API と同じく、トークンが要ります）。既定では最後の 4 つ（`--keep-runs N` で変更可、過去の成功 run より失敗 run を優先保持）のシナリオ実行のファイルを自分の一時ディレクトリ（`vehicle-sil-gui-timelines-*`）に置き、止まるときに消します。ファイルがなくなった実行は、ページが 404 `no-timeline` と言います。 |
| `timeline` のないランチャー | サーバーは `--timeline` を渡さず、カードにリンクは出ません。 |
| トークン | リンクにトークンは入れません。新しいタブは、GUI のタブの `sessionStorage`（GUI がトークンを持つ所）の写しを持って始まり、ページはそこからトークンを読んで `Authorization: Bearer` で送ります。ブラウザが `sessionStorage` を複製せずに開いた場合（中クリック、Ctrl+クリック、opener を外す WebView など）も、開いている同じ origin の GUI タブから `BroadcastChannel` でトークンを受け取ります（URL や閲覧履歴にはトークンを残しません）。同じブラウザコンテキスト内に開いている GUI タブがない場合（別プロファイル・別コンテキスト、GUI タブを閉じた後など）はトークンがなく HTTP 401 になります。その場合は開いている GUI タブから開き直すか、同じタブ内の拡大表示を使うか、サーバーが表示したアドレスの `#token=<トークン>` をページのアドレスの末尾に付けてください（ページはそれを読んでアドレスから消し、ファイルを読み込みます）。 |

- **既存のローカルタイムラインファイルを開く**: `vehicle-sil-gui` が起動中であれば（`--web` で独自画面を配信しているときも含む）、ブラウザで `http://127.0.0.1:<port>/timeline/` を直接開き、**ファイルを開く**（またはドラッグ＆ドロップ）で保存済みの `.timeline.json` をトークンなしで閲覧できます。
- **完了済み・`--speed max` 実行の詳細調査**: ライブポーリング（`variables` / `watch`）は実時間間隔でサンプリングするため、完了後の実行や `--speed max` での実行は `timeline_url` / `GET api/timeline/<run_id>`（全ステップのサンプルを保持）で調査してください。
- ファイルは `--keep-runs`（既定 4、失敗 run を優先保持）の件数まで保持され、サーバー停止時に削除されます。残したいときは、押し出される前にトークンを付けて `api/timeline/<run_id>` を取得するか、`vehicle_sil_launch run --scenario <シナリオ> --timeline <ファイル>` で直接実行してください。
- サーバーの API は、要約のトップレベル `timeline_url` と `GET api/timeline/<run_id>`（[gui/protocol/README.md](../../gui/protocol/README.ja.md#シナリオの実行の時間の軸apitimeline) の「シナリオの実行の時間の軸（`api/timeline`）」）、ライブラリでは `front.timelineUrl` とセッションのコピーの `session.timelineUrl` です。
- 「シナリオ」のカードには「時間の軸をここに表示」もあり、時間の軸が利用可能になるとコンテンツ全幅で展開し、同じ認証済みタブ内の拡大表示（`Esc` で閉じられる全画面オーバーレイ。分離された WebView での別タブ認証の問題も回避）も備え、`<vehicle-sil-timeline>` 要素（`hide="header summary help tables toolbar"`。「[自分の画面に時間の軸を置く](gui-custom-screen.md#自分の画面に時間の軸を置く)」）を表示します。シナリオが失敗終了したときは自動で展開し、単一のコンパクトな操作バー、波形上の失敗要約ストリップ、ズーム維持の「失敗時刻へ移動」ボタン（CAN 記録がある場合は「失敗時刻の CAN を開く」および操作バーの「CAN 記録を開く」／「この時刻の CAN を開く」から `/can?timeline=api/timeline/<run_id>&at=<ms>` へ直接遷移）、明示的な失敗前プリセット（`-150 ms`、`-300 ms`、失敗後の追加記録があるときは「失敗前後」、「全体」）、および信号フィルタバー（検索、「すべて」・「失敗に関係」・「失敗直前に変化」・「入力」・「出力」プリセット、participant チップ、レーンの `×` 非表示とインライン復元チップ）を備えます。選択的通信フォールト（`faults[]`、`can_bus_simulator` のルールまたは `ecu_gate` のバス別ゲート `false` 区間）が含まれる場合は、変数レーンを横断する半透明のシェード帯（**フォールト帯**）、波形内の変数レーンの上に重なりを複数行へ積み上げて表示する **フォールト** ストリップ、**通信フォールト** の件数バナー（`#summary-faults`）、および適用済み・未適用の全フォールトを一覧し行クリックでカーソルを固定できる **通信フォールト** ドロワーが表示されます。**フォールト** ストリップのバーをクリック／起動するか、ドロワー内の **CAN を開く** を押すと、`opencan` イベント（`detail: { atMs, fault }`）が発火し、標準画面ではその時刻付近へ移動した `/can`（CAN モニター／リプレイ）が開きます（`/can?timeline=api/timeline/<run_id>&at=<ms>`）。仮想時刻付き ECU イベントが記録されているときは、埋め込み表示でも波形の下にコンパクトな重要度ティック帯（同時刻は `×N` で集約）と同期した「ECU イベント」表（participant・レベル・文字検索、「表示範囲のみ」切替、`Δt` 列、行クリックでカーソル固定。`limits.events_dropped` が空でないときは欠落通知も表示）が現れます。仮想時刻付き CAN フレームが記録されているときは、グラフへ SVG 要素を増やすことなく波形の下に同期した「CAN フレーム」表（ネットワーク選択、ID・PGN・16 進データ検索、「表示範囲のみ」切替、ステートレスな 29 ビット J1939 の `P`/`PGN`/`SA→DA` デコード、`Δt` 列、初回 500 件ページング、最寄りフレーム強調、行クリックでのカーソル固定、`limits.can_dropped` があるときの欠落・仮想時刻なし除外通知）も現れます。信号の検索・非表示・復元は表示のみを変え、ズーム・カーソル・選択イベントを維持します。別の実行へ切り替えると、選択・カーソル・表示範囲・フィルタ状態はすべて初期化されます。各手順行の「タイムラインで表示」を押すと展開して該当手順へジャンプします（拡大中はズーム幅を維持）。

### ロジックアナライザー

時間の軸は、ロジックアナライザーのように読めます。変数ごとに 1 本のレーンを仮想時刻で並べ、シナリオの手順、ECU のイベント、CAN フレームを同じ軸に置きます。次の操作は、時間の軸のページ、実行の画面の表示（「シナリオ」のカードの「時間の軸をここに表示」と、記録する手動の実行の「時間の軸」のカード）、自分の画面の `<vehicle-sil-timeline>` のどれでも使えます。主なものは、図の上の 1 行に書いてあります。

| 操作 | すること |
|---|---|
| 図の上にポインターを置く | カーソルが動きます。各レーンが、その時刻の値（`sent` と `seen`）を出します。 |
| 図をクリック | そこにカーソルを固定します。手順の印をクリックするとその手順を選び（ズームはそのまま）、ECU のイベントをクリックするとそのイベントの時刻にカーソルを固定します。 |
| Shift+クリック | その時刻に `Δt` の基準を置きます。基準の上でもう一度 Shift+クリックすると外します。 |
| ドラッグ | ドラッグした範囲に拡大します。 |
| Shift+ドラッグ | 左右に動かします。 |
| Ctrl+ホイール、Meta+ホイール | ポインターの所を中心に拡大、縮小します。 |
| ダブルクリック | 実行の全体を出します。 |
| `+` か `=`、`-`（図にフォーカス） | カーソルを中心に拡大、縮小します。 |
| `←`、`→`（図にフォーカス） | カーソルを、ファイルの刻み 1 つ分（ファイルに刻みがなければ表示幅の 1 %）動かします（Shift で 10 倍）。 |
| `Esc`（図にフォーカス） | カーソルの固定と `Δt` の基準を外します。 |
| レーンの頭の `×` | レーンを隠します。「非表示（n）:」の後のチップと「すべて戻す」で戻します。 |
| 「Y: 範囲」「Y: 値」 | 数のレーンの縦軸を、変数が宣言する範囲か、値に合わせます。 |
| 「失敗の所」「実行の全体」「縮小」◀ ▶「カーソル固定を解除」「Δt を解除」「participant」 | 時間の軸のページと要素のツールバーです（`hide="toolbar"` で消えます）。◀ と ▶ は表示を幅の 4 分の 1 動かします。「失敗の所」は失敗した実行で出て、ズームはそのままです。「カーソル固定を解除」と「Δt を解除」は、外すものがあるときに出ます。 |
| ◀ ▶「縮小」「全体」「ピン解除」「CAN 記録を開く」／「この時刻の CAN を開く」と、失敗のとき「失敗時刻へ移動」「失敗時刻の CAN を開く」`-150 ms` `-300 ms`「失敗前後」 | ツールバーを隠す、実行の画面の表示の操作バーです。信号の絞り込みのバーもあり、`/` で検索の欄にフォーカスが移り、`F` で失敗の時刻へ移ります。 |
| 「表示範囲のみ」「すべて表示（N）」 | 「ECU イベント」と「CAN フレーム」の表で、表示中の範囲の行だけにするのと、合う行をすべて出すのです（表は最初の 500 行を出し、絞り込みを変えると 500 行に戻ります）。行をクリックすると、その時刻にカーソルを固定します。 |
| フォールトバーのクリック／`Enter`／`Space`、または **CAN を開く** | **フォールト** ストリップのバー（または **通信フォールト** ドロワーの **CAN を開く**）から `opencan` イベントを発火し、対応時刻で `/can` を開きます。`Tab` でバー間を移動でき、ホバーやカーソル通過時には時刻の重複フォールト数も合わせて詳細を確認できます。 |

| 見えるもの | 意味 |
|---|---|
| 青い実線（`sent`） | 変数に（シナリオが）書いた値 |
| それより細い青緑の線（`seen`） | ECU から取った値。bool か enum のレーンに両方があると、凡例は「送った値（上）」「見た値（下）」になります。 |
| `sent` の線の赤い破線、橙の点線、太い灰色 | ECU に入らなかった書いた値（「入らなかった」）、入ったかわからない値（「不明」）、ECU に残った値（「ECU に残った値」） |
| レーンの色の帯 | 条件が許す値。成り立った所は緑、成り立たなかった所は赤、その条件で決まらなかった所は灰色 |
| 手順のレーンの棒 | 手順の始めから終わりまで。通ったら緑、失敗は赤、終わっていないものは橙の破線、実行しなかったものと飛ばしたものは灰色 |
| 赤い縦の破線 | 失敗 |
| 右の灰色 | 記録の終わりより後（「未記録」） |
| 破線で囲んだ橙 | ファイルの上限で捨てた点 |
| 上に三角のある線、紫の破線 | 固定したカーソルと、`Δt` の基準 |
| ECU のイベントの目盛り | 青は info、橙は warning、赤は error |
| 通信フォールトの帯とバー | 適用された選択的通信フォールト（`faults[]`）の半透明の縦帯と **フォールト** ストリップの積み上げバーで、配置（`placement`: `can_bus_simulator` と `ecu_gate`）および方向（`direction`: `tx`、`rx`、`both`）に応じて区別して表示します |

これはライトの色で、ダークでは同じ色の明るいものになります。色を変えるには、「[自分の画面に時間の軸を置く](gui-custom-screen.md#自分の画面に時間の軸を置く)」のカスタムプロパティを使います。

`Δt` は 2 か所に出ます。

- 軸のレーンの頭（要素の `#cursor-time`）: カーソルがないときは「仮想時刻」、ポインターを置いている間は「カーソル」と時刻、固定すると「固定」と時刻です。`Δt` の基準があると、その後に `（Δt ±d）` が付きます。d は、カーソルの時刻から基準を引いたものです。
- 「ECU イベント」と「CAN フレーム」の表の `Δt` の列: 行の時刻から、`Δt` の基準、なければ固定したカーソル、なければポインターの所のカーソルを引いたものです（どれもないときは `—`）。あるイベントから他までを測るには、その時刻で Shift+クリックして、この列を読みます。

ファイルが上限で ECU のイベントや CAN フレームを捨てたときは、表がその数と時刻を出します。

### 操作をシナリオとして保存する

シナリオのない、変数を読み書きできる実行では、「操作をシナリオに」のカードに、この実行で反映された書き込みの数が表示されます。「この実行の操作をシナリオとして保存」を押すと、シナリオの YAML をブラウザで保存します（ファイル名は `<configuration file name>-run<run number>.yaml`。置き場所はブラウザで決めます）。実行が終わった後も、次の実行を開始するまで保存できます。

```yaml
# Written by vehicle-sil-gui: the writes made through the GUI server in the run named below (from every
# screen and tool that used it) that were applied, each at the time of the step it was applied at.
# Not here: pauses and steps of the time, writes that were not applied (docs/gui.md).
# Add expect and wait_until steps to check what the ECUs do (docs/scenario.md), for example:
#  - expect: { Engine.engine.speed: { ge: 1500 } }
#    within_ms: 500
#  - wait_until: { Engine.engine.speed: { ge: 1500 } }
#    timeout_ms: 500
vehicle_sil_scenario: 2
name: "recorded from simulation.yaml (run 3)"
end_ms: 1000
steps:
  - at_ms: 0
    set:
      Engine.engine.throttle: 40.0
  - after_ms: 350
    set:
      Engine.engine.throttle: 12.5
```

| 項目 | 内容 |
|---|---|
| 入るもの | この実行で GUI サーバーを通したすべての書き込みのうち、反映されたものです。 |
| 入らないもの | 一時停止とステップ実行、反映されなかった書き込み、確認する手順（`expect`、`wait_until`）、GUI サーバーを通さずに Control Server に直接書き込んだものです。 |
| 手順の形 | 実適用時刻ごとの `set` だけです。最初の手順は `at_ms`、2 番目以降の手順は前の手順からの相対時間 `after_ms` で出力するため、手順の間に `expect`（`within_ms`）や `wait_until`（`timeout_ms`）を差し込んでも `scenario-time` になりません。`ramp` にまとめることもしません。同じ ECU・変数・実適用時刻への複数の適用済み書き込みは、Agent の適用優先順（要求時刻〔省略時は実適用時刻扱い〕、`seq`、リクエスト内順序）でマージします。 |
| 上限 | 1 回の実行で記録するのは 2000 個の値までです。 |

- 同じ GUI サーバーを開いているほかの画面（ほかの人）の書き込みも、`api/write` を使うツール（リポジトリの `examples/gui_client/variables.mjs` など）の書き込みも入ります。画面や人ごとには分けません。
- **実行中の保存と終了後の保存（`end_ms`）**: 実行中に保存した場合（または異常終了や `not_started` など確定した `timing.sim_ms` なしで終わった場合）、YAML から `end_ms` は省かれ、最後の `set` 手順で終了する旨のコメントが入ります。実行が終了してランチャーが `timing.sim_ms` を報告した後に保存すると、確定したトップレベルの `end_ms` が入り、最後の `set` の後にも時間がある実行でも、手編集なしで記録元の終了仮想時刻まで再生できます。ダミーの書き込みや常に成功する `expect` 手順は生成しません。
- 保存したファイルを `scenarios/`（または `vehicle-sil.yaml` の `paths.scenarios` で指定したディレクトリ）に置けば、そのまま照合を通り、「シナリオ」で実行できます（ECU ごとにステップの時刻が違うので、同じ書き込みでも ECU ごとに手順が分かれることがあります）。
- 確認する手順（`expect`、`wait_until`。ファイルの先頭のコメントに例があります）はエディターで追加できます。また、再生完了後に同じ実行のまま手動操作を続けたいときは「一時停止して手動操作へ引き継ぐ」を選んで実行します。
- 名前に `.` がある participant の変数は、シナリオで指定できない（最初の `.` までが participant の名前）ので入れません。入らなかった数はカードに、理由はファイルの先頭のコメントに表示されます。
- 保存される YAML は、手書きシナリオやテンプレート＋ケースのシナリオとまったく同じ `vehicle_sil_scenario: 2` の手順構文と `<participant>.<変数>` の信号表記を使います（[scenario.md](scenario.md#シナリオの-3-つの書き方を比べる) の「シナリオの 3 つの書き方を比べる」）。別の方言を覚えることなく、`expect`/`wait_until` の追記や `vehicle_sil_scenario_template: 2` と `cases:` への切り出しが行えます。
- **複数の起動世代（`segments`）と GUI 保持入力（`kept_inputs`）**: 起動世代のメタデータが追跡されている場合、`GET api/recording` は反映された書き込みを peer の起動世代ごとに分けます。全書き込みが単一世代ならトップレベルの `yaml` はそのセグメントと一致し、複数世代にまたがる場合はトップレベルの `yaml` が `null` になり、各世代が書き込み時の列挙定義を使った独立再生可能な `vehicle_sil_scenario: 2` YAML として `segments[]` に返されます（ECU の起動・停止は再生しません）。反映分のみの YAML とは別に、任意の `kept_inputs` が peer・変数ごとの GUI サーバーで最後に受け付けられた値（`queued`、`disconnected`、`applied`、`cancelled`）を記録上限や `available: false` と独立に保持します。peer の停止・切断後も保持され（再起動後のスキーマが非互換になった場合のみ除去）、未受付の書き込みや Control Server への直接書き込みは入りません。たとえば `40` が反映され、`50` が受付後に反映前にキャンセルされ、直接クライアントが `60` を書き込んだ場合、`kept_inputs` は `50`、記録 YAML は `40` をその反映時刻で再生します（`50` も反映された場合は YAML にも `50` が記録されます）。
- サーバーの API は `GET api/recording`（`run_id`、`end_ms`、記録したシナリオの YAML、および任意の `kept_inputs` / `segments` を返します。[gui/protocol/README.md](../../gui/protocol/README.ja.md#操作の記録apirecording) の「操作の記録」）、ライブラリでは `client.recording()` です。

## ECU の個別制御と未登録診断器の追加

シミュレーションを実行したまま、個別の ECU を停止・再起動したり、構成ファイルに未登録の診断器を途中追加したり、SIL Kit を介さない Vector XL 直結診断を実行したりできます。

### 個別 ECU の停止と再起動

「実行」画面の「participant の状態」カードでは、制御可能な ECU ごとに個別の停止・開始を操作できます（`POST api/runs/<run_id>/peers/stop` および `POST api/runs/<run_id>/peers/start`。[gui/protocol/README.md](../../gui/protocol/README.ja.md#個別-peer-の起動と停止apirunsrun_idpeersstartapirunsrun_idpeersstop)）。停止中の ECU を再起動する際は、書き込み可能な入力変数の初期値モードを選べます。

- **入力をリセット**（`reset`）: ECU 既定の初期値で起動します。
- **GUI の入力を保持**（`keep`）: GUI サーバーがその peer 向けに保持している最後の受付済み GUI 入力値（`kept_inputs`）を引き継ぎます。
- **初期値を明示指定**（`explicit`）: その再起動に適用する `var=value` の初期値を明示的に指定します。

### 実行中に未登録の診断器を追加する

診断ツールを `simulation.yaml` にあらかじめ登録しておく必要はありません。`--root` 配下に独立した Peer 定義ファイル（`vehicle_sil_peer: 1`。[simulation-config.md](simulation-config.md#独立した-peer-定義peervehicle_sil_peer-1) の「独立した Peer 定義（`peer`、`vehicle_sil_peer: 1`）」）を保存します。

```yaml
vehicle_sil_peer: 1
name: Diagnostic
command: [./vehicle_sil_diagnostic]
```

純 SIL の実行中（CAN ネットワークが 1 つ以上あり、固定シナリオ・外部レジストリ/`registry_uri`・CAN `faults`・外部接続 `--connect`/`role: bridge`・実時間ロックのいずれも使わない実行）に、「実行」画面の未登録診断器の操作から次のように追加します。

1. **診断器の追加可否を確認**（`POST api/runs/<run_id>/peers/definitions`、本文 `{"instance": "..."}`）を押し、`--root` 配下の対象定義一覧を取得します。
2. 対象の peer YAML を選んで **定義を確認（--describe を実行）**（`POST api/runs/<run_id>/peers/prepare`）を押します。ランチャーが `--describe` を実行し、診断器の CAN ポートと接続候補の仮想バスを返します。
3. すべてのポートに接続先の仮想 CAN バスを選び、**診断器を追加**（`POST api/runs/<run_id>/peers/attach`）を押すと 1 回だけ実行に参加します。
4. 使い終えたら **この診断器を停止** を押します。GUI サーバーは準備時の定義の保存コピーを保持しているため、元の定義ファイルが後から編集・削除されても同じ実行中に同じ診断器を再参加させられます。

### Vector XL 直結診断（`--direct-xl`）

SIL Kit の実行を起動せずに診断クライアントを Vector XL の CAN チャネルへ直接接続するには、認証を有効にした `vehicle-sil-gui` へ `--direct-xl PEER SIL DIRECT BRIDGE`（複数指定可、`--no-auth` とは併用不可）を渡して起動します。「実行」画面の **直結診断（Vector XL）** パネルで許可済み候補を選び、チャネル一覧を準備（`POST api/direct/prepare`）してチャネルを選択・開始（`POST api/direct/start`）します。通常の SIL Run の **停止** は稼働中の直結診断を維持します。パネルの **全停止** ボタンは表示中の SIL Run（稼働時）と表示中の全直結対象の**両方**を停止します（Run 停止と直結専用の `POST api/direct/stop-all` を独立に送信）。直結対象だけを止める場合は HTTP エンドポイント `POST api/direct/stop-all` を直接呼び出します。詳しくは [examples/diagnostic/README.md](../../examples/diagnostic/README.ja.md) および `gui/protocol/README.ja.md` の「[Vector XL 直結診断](../../gui/protocol/README.ja.md#vector-xl-直結診断)」を参照してください。

## ECU の変数

ECU が宣言した変数（[control-api.md](control-api.md) の「ECU の変数」）を、GUI サーバーを通して読み書きします。値を持っているのはランチャーの Control Server で、GUI サーバーは中継するだけです。画面と GUI サーバーの間は、値の購読（watch）と値の通知が WebSocket、書き込みが HTTP です。GUI サーバーとランチャーの間は、実行ごとのトークンを使う gRPC です。

| 項目 | 内容 |
|---|---|
| 開始 | GUI サーバーはランチャー（`serve --once`。常駐するランチャーなら `serve`）を `--control 0 --control-credentials <file>` 付きで起動し、ランチャーのイベント `control_server` が通知したアドレスへ接続します。 |
| 状態 | 変数の機能の状態（`connecting`、`ready`、`failed`、`ended`）と理由は、要約の `variables` と `variables` の通知で届きます。実行がないときは要約がなく、クライアントのライブラリは `unknown` とします。ECU が変数を宣言しない実行は、一覧が空の `ready` です。 |
| 一覧 | participant ごとの変数（名前、型、役割、単位、範囲、刻み幅、説明、列挙の項目、書き込めるか）です。 |
| 値 | 画面が変数を選んで watch すると、選んだ間隔（20 ms 以上）で最後の値が `stream_seq` の外の遅延 `values` フレーム（`{watch_id, run_id, sim_ms, paused, peers}`）として届きます。 |
| 書き込み | `POST api/write` に、書き込み先の必須の `instance` と `run_id` を付けて送り、`{run_id, operation}` を受け取ります。 |
| 終了の後 | 状態は `ended` になり、最後に読めた値が残ります（次の実行を開始するまで）。 |

- **接続できないとき**: 接続できなくても、切断されても、実行はそのまま続きます。変数だけが `connecting` か `failed` になり、切断されたときは自動で再接続します。
- **値の読み方**: GUI サーバーは、watch されている participant の値だけを、頼まれた頻度でランチャーから読みます（シミュレーションが速くても、読む量は増えません）。値は最後の 1 組だけを持ち、履歴は持ちません（履歴は画面の側。ライブラリがリングバッファーで持ちます）。受信の遅い画面には、読めるようになったときの最後の値を送ります（古い値をためません）。
- **止まっている時刻の値**: `values` の通知の `paused` が真のとき、その通知の値には、`sim_ms` より前に始まったステップの値が全部入っています。`sim_ms` より後のステップの値は入っていません。
  - GUI サーバーは、時刻と値をランチャーの Control Server から 1 回の呼び出し（`GetSnapshot`。[control-api.md](control-api.md) の「時刻と値をまとめて読む」）で読み、そのレスポンスの印（`consistent`）が真のときだけ、真にします（止まったという通知だけでは真にしません）。
  - ちょうど `sim_ms` に始まるステップの値は、止まっている間に後から届くことがあり、そのときは同じ時刻の通知がもう 1 回届きます。
  - 動いている間は偽です。前提と制限は、[gui/protocol/README.md](../../gui/protocol/README.ja.md) の「ECU の変数」に書いてあります。
  - `GetSnapshot` を持たない古いランチャーでは、変数の機能は `failed`（理由つき）になります。
- **書き込みの検査**: サーバーは、`run_id`（または `instance`）が実行中の実行のものでなければ拒否します（`session-changed`。実行が替わる間に送った書き込みを、次の実行に書き込まないため）。シナリオを実行している実行にも書き込めません（`scenario-running`）。サーバーが、変数の一覧と照合して型と範囲を確認してから、ランチャーに渡します（`integer` 入力では浮動小数点表記が `±2^53` 以内の厳密な整数値に限られるため整数表記を推奨し、`POST api/write` と `step-and-read` では `at_ms: null` を省略と同じ扱いとします）。
- **書き込みの結果**: 結果（操作）は、受け付けた（`queued`）、反映された（`applied` と、そのステップの時刻）、間に合わなかった（`late`）、ECU が拒否した（`rejected`、`invalid`）などとして、全部の画面に届きます。結果は捨てません。実行が終わるまでに結果が来なかった操作は、`unknown` で確定します。シナリオ自身の書き込みの結果は届きません。

| 調べたいこと | 読む所 |
|---|---|
| 通知とリクエストの形、上限 | [gui/protocol/README.md](../../gui/protocol/README.ja.md) の「ECU の変数」 |
| ライブラリの API（コンポーネントを作る `bind` も） | [docs/ja/gui-client-low-level.md](gui-client-low-level.md#ecu-の変数) の「ECU の変数」 |
| 動く例 | リポジトリの `examples/gui_client/variables.mjs` |
| Angular のラッパー | `EcuVariables`（`gui/web/src/app/core/session/ecu-variables.ts`） |

`EcuVariables` が持つのは、`session`、`status`、`reason`、`peers`、`operations`、`find(ref)`、`peerConnected(peer)`、コンポーネントが破棄されると自動で終了する `watch()`、呼び出し側が明示的に `close()` を呼んで終了する `open()`（自動では破棄されません）、`write()` です。

### ライブポーリングと決定論的記録の使い分け

目的に合わせて観測手段を選んでください。

| 手段 | 仕組み | 得られるもの | 保証**しない**こと |
|---|---|---|---|
| **ライブ GUI ポーリング**（`watchPeriodMs` / `FrontVariable.subscribe(fn, { periodMs })` / `front.variables()` + `batchMs`） | GUI サーバーが仮想時間を止めずに最新値スナップショット（`GetSnapshot`）を実時間ポーリングで取得する。既定は `100 ms` ポーリング・`100 ms` WebSocket バッチで、`20 ms` ポーリング・`0..16 ms` バッチまで短縮できる（`batchMs` 省略時は有効な watch の最短周期〔上限 `100 ms`〕へ自動追従し、アクティブ実行中は `front.clock.sim_ms` も受信 `values.sim_ms` に整合する）。複数変数を 1 フレーム 1 スナップショットで同期購読するには `front.variables(refs, { periodMs })` を使う。 | 低負荷かつシミュレーションの決定性に一切干渉しない高応答ライブ UI 表示。 | **ステップ精度の記録器ではない**: 20 ms ポーリングでも 20 ms 未満のパルスや全中間ステップの捕捉は保証**されない**（特に `speed > 1` や `max` の高速実行では実時間 1 周期の間に多数の仮想ステップが進む）。実際の更新頻度や帯域はホスト負荷・変数数・実行速度に依存する。 |
| **決定論的記録（`--timeline`、シナリオ、`Spy`）** | シミュレーション内部の仮想時間ステップ境界で記録する（`vehicle_sil_launch --timeline` を `<vehicle-sil-timeline>` で閲覧、シナリオの `expect`/`wait_until`、または `count`・`last_ms`・`period_ms`・`spy.missed` を出す `Spy::watch<M>()` participant）。 | ブラウザや実時間負荷に依存しない、ステップ精度の状態遷移・短パルス（例: 1 ms ECU パルス）の確実な検知・バスフレーム統計。 | ライブブラウザ向けポーリング経路での無制限な生フレーム連続ストリームではない。 |

短いパルスの確認やステップ単位の正確な波形検証には、20 ms の GUI ポーリングに頼らず、シナリオの `--timeline` 記録（または `Spy` participant・Control API テスト）を使ってください。

## 既知の制限

| 対象 | 制限 |
|---|---|
| コンポーネントの並べ替え | 変数の画面でコンポーネントを並べ替えて保存することはできません。並べ方はダッシュボードのファイルに書きます。 |
| 変数の値 | GUI サーバーが読んだ時点の最後の値で、全部の値の記録ではありません（速いシミュレーションでは、間の値は届きません）。 |
| 終了の後に残る値 | 最後に読めた値で、ランチャーが Control Server を閉じるのが早ければ、終了時の値より少し古いことがあります。 |
| リポジトリの外にインストールした GUI サーバー | `vehicle-sil-gui`（grpcio、protobuf に依存）を入れただけでは足りません。一致する gRPC のスタブ（下記）も必要で、なければ起動しません。 |
| ネットワークを外につなぐ | 見本の画面は、つなぐ先を選ぶだけで、いつも実時間を保ちます（`time_policy` を送りません）。自作の画面は送れます（gui/protocol/README.ja.md の「ネットワークを外につなぐ」）。 |
| Windows | 起動と照合だけを確認しています（`scripts/package.py verify`）。 |

- **gRPC のスタブ**: GUI サーバーには、ビルド済みのツールの `vehicle-sil-gui`（スタブを同梱）か、リポジトリの中で動かす GUI サーバー（`uv sync` の後の `uv run vehicle-sil-gui`）が必要です。リポジトリの中では、gRPC のスタブを `proto/` から `grpcio-tools` で作るためです。
  - リポジトリの外にインストールした GUI サーバーでは、スタブを自分で作って `VEHICLE_SIL_CONTROL_STUBS` で渡します（`PYTHONPATH` と同じく、そこに置いたコードを GUI サーバーが読み込みます。自分のディレクトリだけを指定します）。
  - スタブは、Python のパッケージ（`vehicle-sil-gui`）には入っていません（ビルド済みのツールには入っています）。
- **Windows**: 実行中のランチャーの止め方（Ctrl+Break、`taskkill`）と一時ファイルの権限は、動かして確認していません。Windows はコンソールを閉じると約 5 秒でプロセスを終了させるので、`--stop-timeout` を待たずに終わります（ランチャーには標準入力の終わりが届きます）。

## 開発

GUI 自体を開発するときの、ディレクトリとテストです。

| 部分 | 場所 |
|---|---|
| GUI サーバー | `gui/server`（Python パッケージ `vehicle_sil_gui`、uv の workspace のメンバー） |
| サンプルの画面 | `gui/web` |
| クライアントのライブラリ | `gui/client`（画面はこれを通してサーバーを使う） |
| サーバーの API のリファレンス | `gui/protocol`（README と実例） |

### テストの実行

`scripts/verify-gui.py` が全体を実行します。サーバーだけなら `--skip-web` を付けます。

| テスト | 実行するもの |
|---|---|
| サーバーのテスト | `scripts/verify-gui.py` |
| 画面のテスト | `scripts/verify-web.py`（`verify-gui.py` が呼びます） |
| 最小の例 `examples/gui_client/` を、スタブランチャーで動かすテスト | `scripts/verify-gui.py` |
| ライブラリのテスト | `verify-web.py` の `client` の手順 |
| ライブラリ（共通チャンクの ES モジュール）をビルドする | `verify-web.py` の `bundle` の手順 |
| パッケージ | `verify-web.py` の `package` の手順 |
| 時間の軸のページと要素 `gui/timeline`（`build/gui-timeline/`）のビルドと単体テスト | `verify-web.py` の `timeline` の手順（ページのブラウザのテストは `--e2e-grep 'timeline page'`、要素は `--e2e-grep 'timeline element'`、GUI からも開くものは `--e2e-grep 'timeline'`）。`npm run bundle:timeline`（`npm run build` や `npm run test:timeline` でも実行）が `build/gui-timeline/` と `gui/timeline/src/styles.ts` を出力します |
| 画面のテンプレート `examples/gui_starter` を `--web` で配信してブラウザで動かす | e2e の `starter.spec.ts` |

サーバーのテストは、起きるはずのことを `conftest.py` の `wait_until` と `Socket.until` で待ちます。ほかに待ちの上限を書くときは `scaled(seconds)` を通します。どれにも環境変数 `VEHICLE_SIL_TEST_TIMEOUT_SCALE` の倍率が掛かります（ルールは [code-map-testing.md](../code-map-testing.md#timeouts-and-the-scale-factor) の「Test names and how to run tests」の「Timeouts and the scale factor」）。

### スタブランチャーとプロセス内のランタイムハーネス

テストごとに C++ のランチャーを起動する代わりに、GUI のテストはプロセス内の Events v4 ランタイムハーネス（`gui/server/tests/fake_runtime.py`）と決定論的な Events v4 シナリオのスタブランチャー（`gui/server/tests/stub_launcher.py`）を使います。

| 項目 | 内容 |
|---|---|
| プロセス内のランタイムハーネス（`gui/server/tests/fake_runtime.py`） | `LauncherRuntime` と `RunHandle` の境界をプロセス内で実装し、サーバーの単体・統合テストが子プロセスを起動せずに Events v4（`vehicle_sil_events: 4`）のライフサイクル、`LauncherState` の遷移、`prepare` / `status` / `result` イベント、時刻と停止のコマンドを決定論的に動かせるようにします。 |
| 決定論的なシナリオのスタブランチャー（`gui/server/tests/stub_launcher.py`） | `gui/server/tests/configs/` の設定ファイルに対する `vehicle_sil_launch`（`version --json`、`check --json`、`connections --json`、`serve`、`serve --once`）の軽量な代役で、サブプロセスと Playwright の e2e テストが使います。 |
| 故障注入 | 設定ファイルの `# replay-fault:` の行（または `REPLAY_FAULT`）で、プロトコル、プロセス、タイミングの異常（壊れた行、異常終了、遅れ、標準入力を読まない、止まらないなど）を注入します。 |

- スタブランチャーは、GUI サーバーが必要とするとおり `control-server` を広告し、偽の Control Server（`gui/server/tests/fake_control.py`。gRPC）を起動します。`REPLAY_FEATURES` を指定するテストも `control-server` を残します。持たないスタブは、GUI サーバーが起動を断ることの確認にだけ使います。変数の `--describe` の出力は、偽の Control Server の値の作り方に合わせています。`REPLAY_VARIABLES=more` で、コンポーネントの種類がそろう変数を追加します。
- GUI サーバーの中の変数の取得元（`vehicle_sil_gui/source.py` の `Source`）は差し替えられ、順序のテスト（`test_variable_units.py`）は、決めたとおりに応答する取得元を使います。
- スタブランチャーでも GUI を動かせます。

  ```sh
  uv run vehicle-sil-gui --launcher gui/server/tests/stub_launcher.py gui/server/tests/configs/simulation.yaml
  ```

### 本物のランチャーで確認する

`scripts/verify-gui.py --launcher build/<preset>/tools/launch/vehicle_sil_launch`（または環境変数 `VEHICLE_SIL_GUI_LAUNCHER`）で、そのランチャーの隣にビルドした ecu_main の例の ECU を使って、次のテストを実行します。ランチャーを渡さなければ、これらは「skipped」と表示して省きます。

| テスト | 確認すること |
|---|---|
| `gui/server/tests/test_real_launcher.py` | 本物のランチャーの Events v4（`serve` と `serve --once`）および `check --json` の契約が GUI サーバーと一通り動くか |
| `test_real_text_check.py` | 保存していない構成ファイルの文の照合とコマンドの比較（`--text-from-stdin`、`--write-descriptions`、`--compare-commands`）が本物のランチャーで動くか |
| `test_real_variables.py` | 変数の読み書きと、保存したシナリオが本物の照合を通って実行できること、例 `examples/gui_client/variables.mjs` |
| 画面の e2e（`gui/web/e2e/real/`） | 変数の画面で Engine のスロットルに書き込んで回転数が変わること、例のダッシュボードのファイルのとおりに並び、カスタムパネルが回転数を表示すること |

画面の e2e は、シナリオの実行中に値が見え、書き込むコンポーネントが理由を表示して書き込まず、一時停止、再開、停止ができることも確認します。

## 関連するドキュメント

| ドキュメント | 内容 |
|---|---|
| [gui-screens.md](gui-screens.md) | サンプルの画面（「実行」「変数」「ネットワークの設計」「CAN」）、ダッシュボードのファイル、カスタムパネル |
| [gui-custom-screen.md](gui-custom-screen.md) | 自分の画面（`--web`）の作り方、配信ファイル、CSP、トークン、`--time-policy` の理由コード、画面のルール |
| [external-api.md](external-api.md) | 外部 API の仕様、OpenAPI・JSON Schema、マニュアル、実行可能なサンプルへのタグ固定の入口 |
| [ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) | 画面のテンプレートから、変数を 1 つ表示する画面を作る手順 |
| [gui/client/README.md](../../gui/client/README.ja.md) | クライアントのライブラリ（`connect()`、レシピ、`vsil-*` 部品、フレームワークごとの設定） |
| [gui-client-low-level.md](gui-client-low-level.md) | 低水準 `createClient()` API、公開エクスポート全一覧、`variables.bind()`、ライフサイクル |
| [gui/protocol/README.md](../../gui/protocol/README.ja.md) | サーバーの HTTP と WebSocket の API |
| [gui/web/README.md](../../gui/web/README.ja.md) | サンプルの画面の開発 |
| [examples/gui_starter/README.md](../../examples/gui_starter/README.ja.md) | 画面のテンプレートの使い方 |
| [simulation-run.md](simulation-run.md) | ランチャーの `run` と用語 |
| [simulation-connect.md](simulation-connect.md) | バスを外につなぐ（`--connect`、`connections`） |
| [timeline.md](timeline.md) | 時間の軸で実行を記録する（`--timeline`）とファイル形式 |
| [control-api.md](control-api.md) | ECU の変数と Control API |
| [scenario.md](scenario.md) | シナリオのファイルの書き方 |
