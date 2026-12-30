# サンプル

[English](README.md)

やりたいこと別のサンプルの一覧と、それぞれの内容と動かし方をまとめたドキュメントです。

## 一覧

上から順に読むと、使う層が少しずつ下がります。

| やりたいこと | サンプル | 実行ファイル、ファイル |
|---|---|---|
| 最初の ECU を動かす（送信する、受信する） | [getting_started](getting_started) | `vehicle_sil_getting_started` |
| ECU アプリのコンポーネントを使う（Request、監視、識別情報） | [j1939/ecu_pair](j1939/ecu_pair) | `vehicle_sil_j1939_ecu_pair` |
| メッセージを YAML で定義して使う | [typed_messages](typed_messages) | `vehicle_sil_typed_messages` |
| 独自のプロトコルを作る（問い合わせを受けて値を定期的に返す） | [pid_stream](pid_stream) | `vehicle_sil_pid_stream` |
| 独自のプロトコルを作る（セッション、書き込み、長いデータ） | [j1939/param_service](j1939/param_service) | `vehicle_sil_j1939_param_service` |
| 故障を入れて、通信を観測してテストする | [fault_injection](fault_injection) | `vehicle_sil_fault_injection` |
| 複数の ECU、複数のネットワーク、LIN を 1 つのシミュレーションにする | [vehicle](vehicle) | `vehicle_sil_vehicle` |
| ECU ごとに実行ファイルを作り、設定ファイルで 1 つのシミュレーションにする | [ecu_main](ecu_main) | `vehicle_sil_engine_ecu`、`vehicle_sil_dashboard_ecu` |
| 1 つの共通診断処理を SIL Kit（`ecu_main`）と Vector XL CAN 直結の両方で動かす | [diagnostic](diagnostic) | `vehicle_sil_diagnostic`、`vehicle_sil_diagnostic_xl`（Windows + Vector XL SDK） |
| 標準の Vector SIL Kit C++ participant を独立してつなぐ（vehicle-sil のヘッダー・ライブラリ不要） | [standard_silkit_participant](standard_silkit_participant) | `standard_silkit_participant`、`simulation.yaml` |
| 別々に作った ECU の不整合を見つけて直す | [integrate_ecus](integrate_ecus) | `vehicle_sil_dashboard_v1_ecu` |
| ECU のプロジェクトのテンプレートに ECU を 1 つ追加する | [first_ecu](first_ecu) | `cooler_ecu`、`read_cooler.py` |
| シナリオのテストを書く | [scenario_tests](scenario_tests) | `my_tests/*.yaml`、`simulation.variants.yaml` |
| CAN 復旧直後の最初の `active` サンプルを検証する（固定 `at_ms` と `--timeline` 検査） | [first_cycle_recovery](first_cycle_recovery) | `vehicle_sil_recovery_sender_ecu`、`vehicle_sil_recovery_receiver_ecu`、`check_first_active_sample.py` |
| 生のイーサネットのフレームを送受信する | [ethernet](ethernet) | `vehicle_sil_ethernet_example`、`vehicle_sil_eth_sensor_ecu`、`vehicle_sil_eth_display_ecu` |
| ランチャーの Control Server に Python から接続する | [launch_control](launch_control) | `write_before_start.py` |
| Python から値を書き込み、時間を進めて、読む（最短） | [launch_control](launch_control) | `write_and_read.py` |
| 動いているシミュレーションを止めて、時刻を指定して書き込む | [launch_control](launch_control) | `pause_and_step.py` |
| 1 つの常駐ランチャーで順に複数のシミュレーションを実行する（`Serve`、`RunHandle`） | [launch_control](launch_control) | `serve_runs.py` |
| 終了確認と必須観測チェック付きで名前付きケースを連続実行する（`Serve`、`python -S` 対応） | [launch_control](launch_control) | `continuous_cases.py` |
| `test --json` から失敗 1 件を再実行し、必須観測チェック付きで Timeline を比較する（`python -S` 対応） | [launch_control](launch_control) | `rerun_and_compare.py` |
| `parallel` シナリオ（静的・動的・失敗後の排他解除）と `Control` API（`sample`、`step_until`）を組み合わせる | [launch_control](launch_control) | `parallel_and_control.py` |
| `.canlog` / `.timeline.json` から指定バス・時刻範囲を独自 TSV 形式へ書き出す（`CanFrameWriter`、`python -S` 対応） | [can_export](can_export) | `export_tsv.py` |
| ブラウザの GUI のサーバーを、画面を使わずに呼び出す | [gui_client](gui_client) | `run.mjs`、`time-and-stop.mjs`、`front.mjs`、`run-with-library.mjs`、`variables.mjs`（素の JavaScript） |
| 標準の `<vsil-*>` Web Components で自分の画面を作る | [gui_starter](gui_starter) | `<vsil-*>` 部品を並べた HTML と短いスクリプト（ビルドなし） |
| `<vsil-*>` を使わず独自 HTML/CSS で画面を作る（`bindRange`・`ManualInputs`・`enqueue`・モーメンタリ・`createWaveforms`） | [gui_custom](gui_custom) | 素の HTML/CSS と `main.js` / `screen.js`（ビルドなし） |
| 層を自分で組み立てる（バス、ホスト、ドライバー、ネットワーク） | [low_level](low_level) | `vehicle_sil_low_level` |

## 実行のしかた

実行ファイルはビルドツリーの `examples/` 以下にあります（例: `build/linux-gcc-release/examples/getting_started/vehicle_sil_getting_started`）。

getting_started、typed_messages、pid_stream、fault_injection、vehicle、ethernet（`vehicle_sil_ethernet_example`）、low_level は、引数なしで動きます。結果を数行で表示し、期待どおりなら 0、違えば 1 で終了します。CTest にも入っています（ラベル `examples`）。ecu_pair は結果を検査しません。

## サンプルごとの説明

### getting_started

最初に読みます。`Ecu&` を受け取るクラスで ECU を書き、`Simulation` で仮想バスか SIL Kit に載せます（`--silkit`）。

### j1939/ecu_pair

コンポーネント（`PeriodicSender`、`Requester`、`Monitor` など）で ECU の振る舞いを組み立てるときに読みます。既定は SIL Kit で、`--local` を付けると仮想バスで動きます。

### typed_messages

ビット位置を書かずに信号を扱いたいときに読みます。スケール、符号、列挙、特別な値、9 バイト以上のメッセージを使います。

### pid_stream

コンポーネントを自分で書く最初の手本です。要求を受けて要求元へ周期的に返すコンポーネントと、その使い方を示します。バイト列の形式は差し替えられます。

同じ相手の新しい要求には送信のコンポーネントを作り直さずに周期を変え（`set_period()`）、長さの変わる返信は vector に追記して作ります。新しい相手のコンポーネントは、上限（`max_streams`）とタイマーの残り（`timers_free()`）を確認してからハンドラの中で作り、Stop や期限切れではハンドラやタイマーの中で破棄します。ツールの操作は `Ecu::at()` で時刻に書きます。

### j1939/param_service

上の pid_stream より大きいプロトコル（セッション、再試行、ブロックの転送）を作るときに読みます。

### fault_injection

通信断、アドレスの競合、転送の途中の欠落、生フレームの注入を、仮想バスで再現して確認するときに読みます。

### vehicle

2 つの CAN と 1 つの LIN にまたがる構成を作るときに読みます。LIN の Master と Slave も `Ecu&` のクラスの中にあります。エンジンの ECU は外から読み書きする変数を宣言し、`main()` が時刻を指定して書き込みます。既定は SIL Kit で、`--local` を付けると仮想バス（CAN と LIN）で同じ結果になります。

### ecu_main

ECU ごとに実行ファイルを作り、それらを SIL Kit の 1 つのシミュレーションで動かすときに読みます。`main()` は `ecu_main()` の 1 行で、どの ECU も同じ引数（`--describe`、`--registry-uri`、`--local --run-for-ms`）を持ちます。動かし方と `--describe` の JSON は [docs/ecu-executable.md](../docs/ja/ecu-executable.md) にあります。CTest の `ecu_main.*` が、2 つを別々のプロセスで動かして確認します。

| ファイル | 内容 |
|---|---|
| `simulation.yaml` | 2 つの ECU を 1 つのシミュレーションにする設定ファイルで、`vehicle_sil_launch check` で照合し、`vehicle_sil_launch run` で動かせます（[docs/simulation-config.md](../docs/ja/simulation-config.md)）。 |
| `simulation.live.yaml` | 同じ 2 つを等速で、止めるまで動かす設定ファイルで、GUI で値を見ながら操作するときに使います（リポジトリからは `scripts/run-gui.py` がこれで GUI を起動します）。 |
| `simulation.two-pcs.yaml` | 同じ 2 つを 2 台の PC に分けて動かす設定ファイルです（[docs/howto/multi-pc.md](../docs/ja/howto/multi-pc.md)）。 |
| `simulation.dashboard.yaml` | ブラウザの GUI で変数をどう並べるかです（[docs/ja/gui-screens.md](../docs/ja/gui-screens.md#ダッシュボードのファイル) の「ダッシュボードのファイル」）。 |
| `panels/rpm-bar.js` | ダッシュボードに置く自作のパネル（素の JavaScript）です（[docs/ja/gui-screens.md](../docs/ja/gui-screens.md#カスタムパネル) の「カスタムパネル」）。 |

### integrate_ecus

ガイド [複数の ECU をつないで動かす](../docs/ja/howto/integrate-ecus.md) の例を動かすときに読みます。ビルドツリーの `examples/integrate_ecus/` で実行します。

| ファイル | 内容 |
|---|---|
| `simulation.yaml` | ecu_main のエンジンの ECU と、同じバスを別のネットワーク名（`VehicleCAN`）で呼ぶ表示の ECU（`vehicle_sil_dashboard_v1_ecu`）を並べた設定ファイルで、`check` が不整合を報告します。 |
| `simulation.two-buses.yaml` | `networks` に名前を追加しただけの設定ファイルで、`check` も `run` も成功しますが、表示の ECU は回転数を受信しません。 |
| `simulation.fixed.yaml` | 作り直した表示の ECU に差し替えた設定ファイルです。 |
| `simulation.network-names.yaml` | 表示の ECU をそのまま使い、`network_names` でその名前を `J1939_CAN` に対応させた設定ファイルです（ビルドし直せないとき）。 |
| `simulation.second-engine.yaml` | `simulation.fixed.yaml` に、エンジンの ECU の 2 つ目を足し、`j1939_nodes` で別の J1939 のアドレスと NAME にした設定ファイルです。 |
| `scenarios/engine_speed.yaml` | 受信を確認するシナリオです。 |

### first_ecu

ガイド [最初の ECU を作る](../docs/ja/howto/first-ecu.md) の完成形を見るときに読みます。[template/](../template) の 2 つの ECU に、変数だけの ECU（`Cooler`）、CMake に追加する 4 行、3 つの ECU の `simulation.yaml`、Python から変数を読み書きするスクリプトを追加したものです。

単独ではビルドしません。テストのビルドが、テンプレートの 2 つの ECU の隣（`build/<preset>/tests/template/project/bin/`）に `cooler_ecu` を作ります。CTest の `template.first_ecu` が、ファイルと出力をガイドと照合します（Python のスクリプトは `control_server.example_first_ecu`）。

### scenario_tests

ガイド [シナリオでテストを書く](../docs/ja/howto/scenario-tests.md) で書くファイルの完成形を見るときに読みます。[ecu_main](ecu_main) の 2 つの ECU に対する 4 つのシナリオ（値の設定と確認、応答の時間、`ramp` と `wave` の間の確認、パラメーターと `only`）と、機種を 2 つ追加した設定ファイルです。

ビルドするものはありません。`build/<preset>/examples/ecu_main/` にコピーして、`vehicle_sil_launch test simulation.variants.yaml my_tests/` で実行できます（シナリオの先頭のコメントの分、出力の行番号はガイドとずれます）。CTest の `launch_run.scenario_guide` が、ファイル、出力、終了コードをガイドと照合します。

### first_cycle_recovery

通信復旧後の**最初の** `active` サイクルから新しい値が出力されているか（1 サイクルだけ古いキャッシュ値が残らないか）を検証するときに読みます。10 ms 周期の最小 CAN ECU 2 つ（`vehicle_sil_recovery_sender_ecu`、`vehicle_sil_recovery_receiver_ecu`）を使い、`wait_until` / `within_ms` のアンチパターン、固定 `at_ms` による検証（復旧時刻が既知の場合）、および標準ライブラリのみの `--timeline` `inactive -> active` 遷移検査（`check_first_active_sample.py`、`python3 -S` 対応、復旧時刻が可変の場合）を示します。[docs/ja/scenario.md](../docs/ja/scenario.md#待つ手順と復旧直後最初の-active-サンプルの検査) の「待つ手順と復旧直後（最初の active サンプル）の検査」も参照してください。

### ethernet

ECU が自分でイーサネットのフレームを組み立てて送受信するときに読みます（`Ecu::ethernet()`。vehicle-sil は TCP/IP のスタックを持ちません）。センサーが 100 ms ごとに値を送信し、表示器が受信して確認を返します。

| 実行ファイル | 内容 |
|---|---|
| `vehicle_sil_ethernet_example` | 2 つの ECU を 1 つのプロセスで動かし（引数なしは仮想ネットワーク、`--silkit` は SIL Kit。結果は同じで、自分で検査します）、`--ethertype <数>` でフレームの EtherType を変えられます。 |
| `vehicle_sil_eth_sensor_ecu`、`vehicle_sil_eth_display_ecu` | 同じ ECU を `ecu_main()` で実行ファイルにしたもので、`vehicle_sil_launch run simulation.yaml --scenario scenarios/exchange.yaml` で動かします（ネットワークの `kind: ethernet`、`ecu.connected` でバスから切断する）。 |

EtherType の既定（0x88B5）と MAC アドレス（ローカル管理のアドレス）はこの例が決めた値で、規格では確認していません。

### launch_control

`vehicle_sil_launch`（`Launch` による `serve --once`、または `Serve` / `RunHandle` による常駐 `serve`）と Control Server（`--control`）を使い、シミュレーションを Python から操作する例です。

| スクリプト | 内容 | CTest |
|---|---|---|
| `write_before_start.py` | `ecu_main` の 2 つの ECU を `--start-paused` で起動し、最初のステップの前にエンジンのスロットルを書き込み、500 ms 進めて回転数を読み返して確認します（違えば 1 で終了）。 | `control_server.example_write_before_start` |
| `write_and_read.py` | ガイド [信号を外から操作する](../docs/ja/howto/operate-signals.md) の最初のスクリプトで、`ecu_main` の 2 つの ECU を `--start-paused` で起動し、スロットルに 50 % を書き込み、500 ms 進めて、回転数を表示します（引数は `vehicle_sil_launch` のパスと `simulation.yaml`）。 | `control_server.guide_operate_signals`（ガイドに載せた全文と出力を照合） |
| `pause_and_step.py` | `ecu_main` の 2 つの ECU を実時間の 4 分の 1 の速度で動かし、`watch()` で回転数を見て 1000 rpm を超えたら一時停止し、止まっている時刻の 1 ms 後を `at` にしてスロットルを書き込み、100 ms 進め、書き込みが反映されたステップと、`snapshot()` で読んだ時刻と値を確認し、最速に変えて最後まで動かします（違えば 1 で終了）。 | `control_server.example_pause_and_step` |
| `serve_runs.py` | `Serve` で常駐 `vehicle_sil_launch serve --control` を 1 つ起動して `prepare()` を呼び、独立した 2 回のシミュレーションを `RunHandle` と `run.control()` で順に動かして、実行ごとの結びつけと時刻 0 からの初期化を確認します（違えば 1 で終了）。 | `control_server.example_serve_runs` |
| `continuous_cases.py` | 計画した名前付きケース一覧（または新しい `--out` への単一 `--case` 再実行）を 1 つの常駐 `Serve` で順に実行し、終了・回収確認、必須観測チェック、逐次 `results.json` 保存、`--fail-fast`、CI 向け非ゼロ終了コードを備えます（`python3 -S` 対応、gRPC 不要）。 | `control_server.c2_examples_unit`、`control_server.c2_integration` |
| `rerun_and_compare.py` | `vehicle_sil_launch test --json` レポートから失敗した 1 件を選んで新しい `--out` に再実行し（`run` 直後に追加オプションを挿入）、`Timeline.load`・`diff_timelines`・必須観測検証・厳密標本検証・観測署名比較を行います（`python3 -S` 対応、gRPC 不要）。 | `control_server.c2_examples_unit`、`control_server.c2_integration` |
| `parallel_and_control.py` | B4 の固定時刻 `parallel` シナリオ（静的、明示的な `scenario_id` 相関付きの動的ファイル／インライン、失敗後の排他解除確認→手動 `write`→後続シナリオ実行と Run の `failed` 維持）と、A5/A6 の `Launch` + `Control`（`until=ms(0)`、`run_until`、`sample`、`step_until`、安全な `stop()`）を組み合わせます。 | `control_server.c2_examples_unit`、`control_server.c2_integration` |

`continuous_cases.py` と `rerun_and_compare.py` は Python 3.11+ 標準ライブラリとオフラインの `vehicle_sil_control` のみで動作します（`python3 -S` 対応、gRPC 不要）。`Control` に接続するスクリプト（`write_before_start.py`、`write_and_read.py`、`pause_and_step.py`、`serve_runs.py`、`parallel_and_control.py`）は、`VEHICLE_SIL_BUILD_CONTROL_SERVER=ON` のビルドと、gRPC のある Python が必要です（[docs/control-api.md](../docs/ja/control-api.md) の「Python」）。

ECU を自分で起動する（デバッガーから動かすなど）ときも、その participant を `manual` にして同じランチャーに接続します（[docs/simulation-config.md](../docs/ja/simulation-config.md) の「participant を自分で起動する」）。

### can_export

`vehicle_sil_control.can_export`（`CanFrameWriter` と `export_can_log()`）の上で独自のオフライン CAN ログ書き出しツールを書くときの例です。`export_tsv.py` は Python 標準ライブラリだけで動作し（`python -S` 対応、gRPC 依存なし。`.canlog` 読み込み時に `vehicle_sil_can_log_c` を遅延読込）、指定したバス（`--network`）と時刻範囲（`--from-ms`、`--to-ms`）を独自 TSV 形式へ書き出して 3 軸の `ExportReport`（`--json`）を出力します。詳細は [CAN ログを書き出す（`can_export`）](../docs/ja/control-api.md#can-ログを書き出すcan_export) にあります。

### gui_client

GUI と同じ API（[gui/protocol](../gui/protocol/README.ja.md)）で、自分のツールを作るときに読みます。照合して実行を始め、イベントを読み、終わりを待ちます。実行は `VEHICLE_SIL_GUI_URL='<URL>' node run.mjs <設定ファイル>` です。

| ファイル | 内容 |
|---|---|
| `run.mjs` | Node 22 以上の標準の `fetch` と `WebSocket` だけを使います。 |
| `time-and-stop.mjs` | Node 22 以上の標準の `fetch` と `WebSocket` だけを使い、`POST api/time` と `POST api/stop-session` に `{instance, run_id}` を送り、数値の `id` で HTTP 200 と WebSocket の `command` イベント（`accepted: true`/`false`）を対応づけ、`after_stream_seq` で再接続します。 |
| `front.mjs` | クライアントのライブラリ（[gui/client](../gui/client/README.ja.md)）の正面の口（`vehicle-sil-gui-client.mjs`。`connect()`、`status`、`controls`、`run.start()` / `run.done()`。隣の `chunks/` ディレクトリも使います）を使います。 |
| `run-with-library.mjs` | クライアントのライブラリ（[gui/client](../gui/client/README.ja.md)）の低水準入口（`vehicle-sil-gui-low.mjs`。隣の `chunks/` ディレクトリも使います）を使います。 |
| `variables.mjs` | 同じライブラリで ECU の変数を読み書きします（止めて始め、最初のステップの前に 1 つ書き込み、進めて止めて、値を確認する。Control Server を持つランチャーが必要です）。 |

CMake には入っていません（`scripts/verify-gui.py` が、流し直すランチャーを相手に動かして確認します）。使い方は [docs/ja/gui-custom-screen.md](../docs/ja/gui-custom-screen.md#画面のないツールから使う) の「画面のないツールから使う」にあります。

### gui_starter

GUI サーバーに配信させる自分の画面（`vehicle-sil-gui --web <dir>`）を、フレームワークの有無を問わず作るときに読みます。部品（`<vsil-run-controls>`、`<vsil-slider>`、`<vsil-value>` など）を並べた画面で、変数の名前を自分の ECU のものに変えて使い、部品にないことは短い自分のスクリプトで足します。部品とライブラリは GUI サーバーから読み込むので、コピーするものはありません。TypeScript と好きなフレームワークで作るときの、ライブラリのパッケージ（`.tgz`）の使い方も [README](gui_starter/README.ja.md) にあります。

CMake には入っていません（`scripts/verify-gui.py` が、流し直すランチャーを相手に `--web` で配信してブラウザで確認します）。使い方は [docs/ja/gui-custom-screen.md](../docs/ja/gui-custom-screen.md#自分の画面を作る) の「自分の画面を作る」にあります。

### gui_custom

`<vsil-*>` Web Components を使わず独自 HTML/CSS の画面を `vehicle-sil-gui --web examples/gui_custom <config>` で作るときに読みます。通常入力（`bindRange(input, { manual })` と同じ `ManualInputs` の `step` / `resume`）、明示送信（`enqueue` / `applied`）、モーメンタリ（`createMomentary` / `bindMomentary`）、直近波形（`createWaveforms`）、公開 CAN フレーム項目の明示変換を 1 つの小さな画面にまとめています。詳しくは [examples/gui_custom/README.ja.md](gui_custom/README.ja.md) を参照してください。

### low_level

新しいバックエンドやテストの土台を作るときに読みます。通常は `Simulation` を使います。

### standard_silkit_participant

vehicle-sil のヘッダーやライブラリを一切使わず、標準の Vector SIL Kit C++ API だけで書いた独立した participant を `vehicle_sil_launch` のシミュレーションにつなぐときに読みます。`CMakeLists.txt` は公式 Vector SIL Kit SDK に対する独立した `find_package(SilKit REQUIRED)` ビルドと、リポジトリ内ビルドの両方に対応しています。設定方法、`time_step_ms` の明示、同時刻タイムスタンプの決定論的処理、Run ごとの再起動については [標準の SIL Kit participant をつなぐ](../docs/ja/howto/standard-silkit-participant.md) にあります。

### diagnostic

1 つの試験用 CAN 診断処理（`diagnostic_core.hpp`）を、SIL シミュレーション（`vehicle_sil_diagnostic`、Vector XL 非依存で全プラットフォームでビルド）と Vector XL CAN 直結（`vehicle_sil_diagnostic_xl`、Windows で Vector XL SDK 検出時のみビルド）の両方で動かすサンプルです。試験パラメータと使い方は [examples/diagnostic/README.ja.md](diagnostic/README.ja.md) にあります。

## 結合テストが起動する実行ファイル

次の実行ファイルは、結合テストが別プロセスとして起動する相手で、入門用ではありません。

| サンプル | 内容 |
|---|---|
| [j1939/sender](j1939/sender)、[j1939/receiver](j1939/receiver) | J1939 スタックを実時間の `Peer` で動かす送信側と、SIL Kit の CAN で直接受信して照合する受信側です。 |
| [lin](lin) | LIN の Master と Slave のピアです（`Peer` を使わず、`ParticipantRuntime` と `SilKitLinPort` で組み立てる）。 |
| [virtual_time](virtual_time) | 仮想時間のピア（物理モデル、J1939 ECU、LIN センサー、ボディコントローラー）です。 |

## 外部の CMake プロジェクトから使う

[fetchcontent_consumer](fetchcontent_consumer) は、FetchContent で取り込む外部プロジェクトの例で、別のビルドとして configure してテストします（ラベル `fetchcontent`）。手順は [docs/build.md](../docs/ja/build.md) の「外部プロジェクトから使う（FetchContent）」にあります。
