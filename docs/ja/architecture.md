# アーキテクチャ

[English](../architecture.md)

vehicle-sil の全体像（プロセスとそのつながり）、ディレクトリとターゲットの一覧、主なクラス、設計のルールをまとめたドキュメントです。スレッド、順序、不変条件などの詳細は、「[内部の仕組み](#内部の仕組み)」の表に挙げたドキュメントにあります。

| 知りたいこと | 読む節 |
|---|---|
| どのプロセスが、何でつながるか | [全体像](#全体像) |
| どのディレクトリとターゲットに、何があるか | [ディレクトリとターゲット](#ディレクトリとターゲット) |
| 主なクラスの責務 | [主なクラス](#主なクラス) |
| コードを置く場所、時間と実行モードの扱い | [設計のルール](#設計のルール) |
| 仕様、スレッド、順序の詳細 | [内部の仕組み](#内部の仕組み) |

## 全体像

vehicle-sil は、Vector SIL Kit の上で車載通信のシミュレーションピアを作るためのライブラリ群とツールです。対象は CAN（J1939 と生の CAN）、LIN、イーサネット（生のフレーム）です。ピアは Windows（MinGW）または Linux の上で、独立したプロセスとして動きます。同じ ECU のコードを、SIL Kit を使わないプロセス内の仮想バスでも動かせます。

ECU ごとに実行ファイルを作り（`ecu_main()`）、設定ファイルで 1 つのシミュレーションにします（`vehicle_sil_launch run`）。ランチャーは SIL Kit の registry と controller を自分のプロセスに持ち、ECU の実行ファイルを子プロセスで起動します（`manual` の participant は利用者が起動します）。

```mermaid
flowchart LR
    ecu["ECU の実行ファイル"] --- silkit(["SIL Kit"])
    launch["vehicle_sil_launch"] --- silkit
    bridge["Vector XL CAN Bridge"] --- silkit
    bridge --- bus["実機の CAN、<br>Vector Virtual CAN"]
    client["Python、CLI、<br>GUI サーバー"] --- launch
```

図の線は、接続を表します。それぞれの接続でやり取りするものは、次のとおりです。

| 接続 | やり取りするもの | 詳しいドキュメント |
|---|---|---|
| ECU と SIL Kit | バス（CAN、LIN、イーサネット）と仮想時間の同期を、SIL Kit が運びます。 | — |
| ECU の変数とランチャー | ECU の変数（Control Agent）を、SIL Kit の publish/subscribe でランチャーの Hub に送信します。 | [internals/control.md](../internals/control.md) |
| Python、CLI とランチャー | 外からの操作を、ランチャーの Control Server（`run --control` または `serve --control`）が Control API（gRPC）で受信します。 | [control-api.md](control-api.md) |
| GUI サーバーとランチャー | 別のプロセスの GUI サーバー（`gui/server`）が、ランチャーを起動し、Control API のクライアントとしてブラウザの画面に中継します。 | [gui.md](gui.md) |
| Vector XL CAN Bridge と実機の CAN | ブリッジが、実時間で接続します。 | [bridges.md](bridges.md) |
| イーサネットのブリッジと外のイーサネット | `vehicle_sil_ethernet_bridge` が、SIL Kit の Ethernet と外のイーサネットの間でフレームを転送します（外部のインターフェースは、Linux の TAP デバイス、packet ソケット、libpcap と、Windows の Npcap です）。 | [ethernet-bridge.md](ethernet-bridge.md) |

上のどの境界も **プロセス境界**（SIL Kit ソケット、gRPC、CLI の JSON/NDJSON、HTTP/WebSocket）であるため、participant とツールは C++ の ABI を共有しません。vehicle-sil 自身の C++ ライブラリと ECU 実行ファイルのビルドには Linux の GCC/Clang または Windows の MinGW-w64 GCC が必要です（MSVC は公式に非対応）が、MSVC や別のツールチェーン・言語で作った外部の実行ファイルも、独立した SIL Kit participant（`manual: true`、`describe: false`）や Control API / GUI クライアントとして参加できます。

## ディレクトリとターゲット

### ディレクトリ

領域ごとのコードとテストは [コードマップ](../code-map.md)、実行できるサンプルは [examples](../../examples/README.ja.md)、最新のビルド対象は [CMakeLists.txt](../../CMakeLists.txt) を参照してください。

### ターゲット

区分は、どこから使い始めるかの目安です。

| 区分 | 意味 |
|---|---|
| 利用者向け | ECU を書くときと、ECU を 1 つのシミュレーションにするときに直接使うライブラリです（使い始めるクラスは `vehicle_sil::Ecu` と `vehicle_sil::Simulation`）。 |
| 基盤 | 利用者向けのライブラリを通して使うもので、直接も使えますが、API は上の層の必要に合わせて変わります。 |
| テスト用 | テストとサンプルのためのツールです。 |
| — | 実行ファイル、生成コード、CAN ブリッジは、区分に入れていません。 |

0.x の間、API の安定度は次の 3 段階に分かれます。

- **利用者向け**: ECU とシミュレーションの公開 API（`vehicle_sil::Ecu`、`vehicle_sil::Simulation`、`vehicle_sil::j1939`、`vehicle_sil::spy`、`vehicle_sil::control` など）です。0.x のマイナーバージョン間では非互換の変更が入ることがあります（特に `vehicle_sil::spy` は新しく、まだ固まっていません）。
- **基盤**: 利用者向けの層の下にある部品（`vehicle_sil::local`、`vehicle_sil::peer`、`vehicle_sil::core`、`vehicle_sil::can`、`vehicle_sil::lin`、`vehicle_sil::eth`、`vehicle_sil::step` など）です。直接使うこともできます（`LocalBench` など）が、上の層の必要に合わせて変わります。
- **テスト用と内部用**: `vehicle_sil::testkit` はテスト・サンプル向けであり、内部用のライブラリ（`vehicle_sil::launch`、`vehicle_sil::runner`、`vehicle_sil::config`、`vehicle_sil::scenario`、`vehicle_sil::process` など）は公開 API ではなく予告なく変わります。

各ターゲットがリンクするもの（依存の向き）は、[code-map.md](../code-map.md#find-by-kind-of-information) から、領域ごとの依存の向きの図へたどれます。

| ターゲット | 区分 | 内容 | 詳しいドキュメント |
|---|---|---|---|
| `vehicle_sil::sim_base`（ヘッダーのみ） | 基盤 | 仮想時間の基本の型と関数、シミュレーションのスナップショット型、registry の URI がループバックのアドレスかの判定で、SIL Kit なしで使います。 | — |
| `vehicle_sil::trace`（内部用） | — | プロファイリングのトレースです。ステップと書き込みの記録をスレッドごとのリングに持ち、`VEHICLE_SIL_TRACE` にディレクトリーがあれば、プロセスごとに Chrome Trace Event の JSON で書きます。無効のとき、記録 1 つの費用は atomic の読みと分岐です。標準ライブラリーだけを使います。 | [internals/trace.md](../internals/trace.md) |
| `vehicle_sil::core` | 基盤 | SIL Kit の participant、lifecycle、他参加者の状態、仮想時間のステップを RAII で管理し、プロトコルに依存しません。 | [internals/core.md](../internals/core.md) |
| `vehicle_sil::step` | 基盤 | 1 つの参加者のプロトコル処理をステップで実行する仕組みで、バスの種類にも SIL Kit にも依存しません。 | [internals/can.md](../internals/can.md) のホストと駆動の節 |
| `vehicle_sil::lin` | 基盤 | LIN の Master と Slave、バスへのインターフェース、プロセス内の仮想 LIN バスで、仮想時間で使い、SIL Kit にも J1939 にも依存しません（ふつうは `Ecu::lin_master()` と `Ecu::lin_slave()` から使います）。 | [internals/lin.md](../internals/lin.md) |
| `vehicle_sil::lin_silkit` | 基盤 | `vehicle_sil::lin` のポートの SIL Kit 実装で、`Peer` が使います。 | — |
| `vehicle_sil::can` | 基盤 | バックエンドに依存しない CAN の基盤（J1939 スタックの下の層）で、SIL Kit に依存しません。 | [internals/can.md](../internals/can.md) |
| `vehicle_sil::can_silkit` | 基盤 | `vehicle_sil::can` のポートの SIL Kit 実装（仮想時間と、時刻同期なしの実時間）です。 | — |
| `vehicle_sil::can_netsim` | 基盤 | 簡易 CAN Network Simulator で、SIL Kit の Network Simulator API を使い、CAN の調停、送信時間、バスの占有を仮想時間で模擬します。 | [internals/can.md](../internals/can.md) |
| `vehicle_sil::eth` | 基盤 | 生のイーサネットのフレーム（宛先から payload の終わりまで。FCS なし）の基盤で、EtherType と payload は解釈せず、SIL Kit に依存しません。 | [internals/ethernet.md](../internals/ethernet.md) |
| `vehicle_sil::eth_silkit` | 基盤 | `vehicle_sil::eth` のポートの SIL Kit 実装（仮想時間）です。 | — |
| `vehicle_sil::j1939` | 利用者向け | J1939 スタック（名前空間 `vehicle_sil::j1939`、ヘッダー `vehicle_sil/j1939/`）で、SIL Kit に依存しません。 | [internals/j1939.md](../internals/j1939.md) |
| `vehicle_sil::j1939_broadcast_suppression`、`vehicle_sil::j1939_diagnostics` | 利用者向け | `vehicle_sil::j1939` の公開 API とツールキットだけで作ったプロトコルのコンポーネントです。 | [internals/j1939.md](../internals/j1939.md) |
| `vehicle_sil::j1939_periodic_sender`、`vehicle_sil::j1939_requester`、`vehicle_sil::j1939_monitor`、`vehicle_sil::j1939_address_commander`、`vehicle_sil::j1939_exchange` | 利用者向け | ECU アプリ向けのコンポーネントで、同じく公開 API とツールキットだけで作ります。 | 使い方は [j1939-guide.md](j1939-guide.md)、内部は [internals/j1939.md](../internals/j1939.md); [examples/j1939/param_service](../../examples/j1939/param_service) |
| `vehicle_sil::j1939_codec`（ヘッダーのみ） | 利用者向け | J1939 の型付きメッセージで、YAML で定義した PG と信号から `vehicle_sil_add_j1939_codec()` がビルドのときに C++ の型を生成し、ビット操作を書かずに信号を値として送受信できます。 | 使い方は [j1939-codec.md](j1939-codec.md)、内部は [internals/j1939.md](../internals/j1939.md) |
| `vehicle_sil::ecu` | 利用者向け | ECU のアプリケーションを組み立てるクラス `vehicle_sil::Ecu` で、`Peer` と `LocalBench` の ECU が実装するので、`Ecu&` を受け取るクラスは仮想バスでも SIL Kit でも同じコードで動きます（SIL Kit に依存しません）。 | [internals/execution.md](../internals/execution.md)、[ecu-executable.md](ecu-executable.md) |
| `vehicle_sil::local` | 基盤 | SIL Kit なしでプロセス内の仮想バス（CAN、LIN、イーサネット）に ECU を載せ、呼んだスレッドで仮想時間で進める `vehicle_sil::LocalBench` で、`Simulation` のローカルの実行もこれを使います。 | [internals/execution.md](../internals/execution.md) |
| `vehicle_sil::testkit` | テスト用 | `LocalBench` の上の J1939 のテストのツールです。 | [internals/execution.md](../internals/execution.md) |
| `vehicle_sil::peer` | 基盤 | 1 つの SIL Kit participant とそのノードをまとめて作り、仮想時間か実時間で動かす `vehicle_sil::Peer` で、`Ecu` を実装します。 | [internals/execution.md](../internals/execution.md) |
| `vehicle_sil::simulation` | 利用者向け | ECU をプロセス内の仮想バスか SIL Kit の participant として仮想時間で動かして失敗を例外で報告する `vehicle_sil::Simulation` と、ECU のクラスを 1 つの実行ファイルにする `ecu_main()` です。 | 入門は [examples/getting_started](../../examples/getting_started)、[ecu-executable.md](ecu-executable.md)、[internals/execution.md](../internals/execution.md) |
| `vehicle_sil::spy` | 利用者向け | 受信だけをする participant が、J1939 で聞いたことを ECU の変数に書く `vehicle_sil::spy::Spy` です。`vehicle_sil::j1939` と `vehicle_sil::ecu` の公開 API だけで作り、SIL Kit に依存しません。 | [j1939-guide.md](j1939-guide.md) の「受信だけをする participant」 |
| `vehicle_sil_sim_controller`（実行ファイル） | — | system controller の CLI です。 | — |
| `vehicle_sil::process`（内部用） | — | 子プロセスを起動して管理します（下の段落）。 | — |
| `vehicle_sil::launch`（内部用。SIL Kit をサブモジュールからビルドしたとき） | — | 設定ファイルの読み込み、照合、シミュレーション全体の実行をするランチャーの本体です。 | [simulation-config.md](simulation-config.md) |
| `vehicle_sil_launch`（実行ファイル） | — | `vehicle_sil_launch check`、`vehicle_sil_launch run`、`vehicle_sil_launch serve`（`serve --once`）で、`-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON` のビルドでは `run --control` と `serve --control` の Control Server も持ちます。 | [simulation-config.md](simulation-config.md)、[simulation-check.md](simulation-check.md)、[simulation-run.md](simulation-run.md) |
| `vehicle_sil::control` | 利用者向け | ECU の Control Agent と、Control Server の中核の `Hub` です。 | [internals/control.md](../internals/control.md) |
| `vehicle_sil::control_silkit` | 利用者向け | Control Agent と `Hub` の間を SIL Kit の publish/subscribe で運ぶ層で、`ecu_main()` で作った ECU と `vehicle_sil_launch run` が使い、gRPC は不要です。 | [internals/control.md](../internals/control.md) |
| `vehicle_sil::control_proto`（`VEHICLE_SIL_BUILD_CONTROL_SERVER` のとき） | — | `control.proto` から生成したコード（`control_grpc` の内部）です。 | — |
| `vehicle_sil::control_grpc`（同上） | 利用者向け | Control API（gRPC）の Server（クライアント向け。ECU の Agent は SIL Kit の `vehicle_sil::control_silkit` で接続します）で、`vehicle_sil_launch run --control` と `serve --control` が使います。 | [control-api.md](control-api.md) |
| `vehicle_sil::bridge_runtime`（内部用） | — | ブリッジの実行ファイルが準備の後に呼ぶ `vehicle_sil::bridge_runtime::run_bridge()` で、プラットフォームに依存しません。 | [bridges.md](bridges.md) |
| `vehicle_sil::can_bridge_core` | — | CAN ブリッジのうち、外部の側に依存しない部分で、プラットフォームに依存しません。 | — |
| `vehicle_sil::can_external` | `vehicle_sil::can_bridge_core`、`vehicle_sil::can`、`vehicle_sil::can_silkit` | 外部 CAN ポートの上にプロトコルスタックを直接載せるための `ExternalPortAdapter`。CAN ブリッジはリンクしません。プラットフォームに依存しません。 | — |
| `vehicle_sil::vector_xl`（Windows のみ） | — | Vector XL Driver のバックエンドで、Windows 専用で、XL Driver Library が必要です。 | — |
| `vehicle_sil_vector_xl_bridge`（Windows のみ、実行ファイル） | — | ブリッジの CLI です。 | — |
| `vehicle_sil::eth_link` | — | イーサネットのブリッジの外の側で、SIL Kit に依存しません。 | [ethernet-bridge.md](ethernet-bridge.md) |
| `vehicle_sil::ethernet_bridge_core` | — | SIL Kit の `IEthernetController` と `ExternalLink` の間でフレームを運ぶ `vehicle_sil::ethernet_bridge::EthernetBridge` で、プラットフォームに依存しません。 | — |
| `vehicle_sil_ethernet_bridge`（実行ファイル） | — | イーサネットのブリッジの CLI で、どのプラットフォームでもビルドします（外部のインターフェースは、Linux の `tap`、`packet`、`pcap` と、Windows の `npcap`）。 | — |

`vehicle_sil::process` の `run_captured()` と `Process` の子は、自分のプロセスグループ（Windows ではプロセスグループとジョブオブジェクト）で動き、標準の 3 つのほかにハンドルを受け継がず、Linux では呼んだスレッドが終わると SIGKILL を受けます。プロセスの起動は、POSIX では `fork` と `exec`（`ChildProcess` は `posix_spawn`）、Windows では `CreateProcessW`（パスと引数は UTF-8 から変換する）です。

利用側は必要なターゲットだけをリンクします。依存ライブラリは `EXCLUDE_FROM_ALL` で追加しているので、リンクしないものはビルドされません（外部プロジェクトから取り込んだときは vehicle-sil のライブラリも同じです）。

## 主なクラス

共通のライフサイクルとスレッドの境界は [core](../internals/core.md)、`Ecu` を仮想バス・SIL Kit で実行する構造は [execution](../internals/execution.md)、LIN のポートとノードは [LIN](../internals/lin.md) を参照してください。クラスと型の宣言は上のターゲットごとの公開ヘッダーにあります。

## 設計のルール

### 共通化のルール

プロトコルの境界は [`step.protocol_independence`](../../tests/step/CMakeLists.txt) が、共通コードにバスのヘッダーが直接・間接に入らないことを検査します。

LIN はホストに載せません。いまの 1 ステップの順序は「アプリケーション → LIN の `step(now)` → 変数の読み出し → CAN の送信」で、LIN をホストの送信の段に移すと、LIN のハンドラが書いた値を読み出す時点が 1 ステップずれるためです。LIN のポートは受信のバッファを持たず、仮想時間だけで動きます。

将来のためだけの抽象クラスや空の実装は作りません。

### 時間の扱い

- 実時間（壁時計）とシミュレーション時間（SIL Kit の仮想時刻）を、型と名前で区別します（`SimTime`）。
- 時間管理は `core` に置き、J1939 や LIN の内部には埋め込みません。
- 一時停止とステップ実行は `SimulationController` の時間ゲートで行い、Control API はこれを操作します（[internals/virtual-time.md](../internals/virtual-time.md#pause-step-and-speed-time-gate) の「Pause, step and speed (time gate)」）。

受信ハンドラから反応的に送信したメッセージは、SIL Kit の到着保証の対象外です。新しいプロトコルを仮想時間に載せるときは、送信をステップの中で行うか、LIN と同じように到着の上限を示してから使います。

### 実行モードと通信バックエンド

- 実行モード（仮想時間か実時間か。`PeerOptions::virtual_time`）と、バスとの接続（SIL Kit のポートか、利用者が渡すポート。Vector XL の `ExternalPortAdapter` など）は、別々に選びます。
- 実時間でも、SIL Kit の中だけで動かせます（J1939 の最小ピア `examples/j1939/sender`）。
- 仮想時間を壁時計に合わせるのは、ピアの `VirtualTimeOptions::real_time_factor` か、時間ゲートの速度です（[internals/virtual-time.md](../internals/virtual-time.md#coupling-to-real-time) の「Coupling to real time」）。
- 物理 CAN と Vector Virtual CAN は実時間で動かし、仮想時間のシミュレーションには参加させません（[bridges.md](bridges.md) の「物理 CAN と仮想時間」）。

### `libs/launch` の層

`libs/launch` は、組み立てと翻訳をします。下の層を順に呼び、見つけたものを出力として書きます。判断（構成が妥当か、いまできるか、実行が合格か）は持ちません。判断は `config`、`scenario`、`runner` にあります。ライブラリと `launch` の部分を、1 枚ずつの図に分けて描きます。

4 つのライブラリ（`process`、`control_grpc` ほかは省きます）:

```mermaid
flowchart LR
    launch["launch（libs/launch）<br>組み立てと翻訳"]
    runner["runner（libs/runner）<br>実行"]
    scenario["scenario（libs/scenario）<br>scenario、timeline の記録"]
    config["config（libs/config）<br>config、照合の規則、<br>connect の規則、time plan"]
    launch --> runner
    launch --> scenario
    launch --> config
    runner --> scenario
    runner --> config
    scenario --> config
```

公開ヘッダーと各部分の対応は、下の境界テストにあります。

```mermaid
flowchart TB
    usecases["usecases/<br>check、run、test、connections:<br>ほかの部分を順に呼ぶ"]
    request["request/<br>RunRequest、argv と JSON の読み取り"]
    probe["probe/<br>計算機を調べる"]
    format["format/<br>出力、終了コード"]
    endpoints["endpoints/<br>stdin の命令、Control Server"]
    usecases --> request
    usecases --> probe
    usecases --> format
    usecases --> endpoints
```

| 部分 | 持つもの |
|---|--- |
| `usecases/` | `check_file()`、`list_connections()`、`run_file()`、`ExecutionRuntime`、`Serve`、`run_tests()`: 調べ役、規則、計画、runner、出力の順 |
| `request/` | `RunRequest`、要求ファイルの読み取り、一緒に使えない欄の規則 |
| `probe/` | 計算機を調べること（ファイル、環境、起動する道具）。結果は値で返す。`check --write-descriptions` が書く、保存した説明のファイルも |
| `format/` | check、run、test、events、timeline、connections の出力（JSON とテキスト）、終了コードの表 |
| `endpoints/` | stdin の命令と Control Server を、実行の操作盤への呼び出しにすること |

- `endpoints/` は、構成の値型と YAML の読み手（`config/detail/`）を読んでかまいません。stdin の命令は YAML か JSON で、`command_input.cpp` の `parse_command()` がそこで読みます（書く側の `format/` には置きません）。Control Server のファイル（`control_server.cpp`、`VEHICLE_SIL_BUILD_CONTROL_SERVER` のときだけビルド）は、`--control` が指すファイル（TLS の PEM、認証情報。パスは `child_process.hpp` 経由）の読み込みと、そのオプションの検査を自分で行い、gRPC の時刻・状態の呼び出しを `core` や SIL Kit に届かずに `TimeCommands` の純粋なスナップショット API（`vehicle_sil::sim_base` の `ControllerSnapshot`、`TimeView`、`LeftParticipant`）と runner の停止要求へ変換します。`libs/launch` のどのファイルも `vehicle_sil::core` をリンクせず、SIL Kit のヘッダーを含みません。`launch.endpoints_boundary`、`launch.usecases_boundary`、`launch.no_silkit_boundary` が守ります。
- ランチャーが計算機について調べること（ファイルシステム、環境、起動したプロセスの出力）は `probe/` に置きます。利用場面が `probe` を呼び、調べた結果を値か関数として規則に渡します。runner は `probe` を使いません（照合の結果を受け取ります）。
- [ランチャーのテスト](../../tests/launch/CMakeLists.txt) は、公開・内部ヘッダーの直接・間接 include を検査します。
- [構成](../../tests/config/CMakeLists.txt) と [シナリオ](../../tests/scenario/CMakeLists.txt) は、実行環境なしに判断します。構成はパスの値を扱いますが、子プロセスは起動しません。[ランナーのテスト](../../tests/runner/CMakeLists.txt) は、公開インターフェースが SIL Kit に依存しないことを検査します。実行の SIL Kit オブジェクトは実装側の `RunnerImpl` が所有します。
- ライブラリの名前空間は、ライブラリと同じ名前です。`vehicle_sil::config`、`vehicle_sil::scenario`、`vehicle_sil::runner`、`vehicle_sil::launch` です（シナリオのファイルの読み手が自分用に持つ部分は `vehicle_sil::scenario::reader`）。型の名前で、どの層のものかが分かります。上の層は、下の層が宣言したものを名前空間つきで書きます（`config::SimulationConfig`）。ヘッダーに `using namespace` は書きません。試験の .cpp は、試す単位の行を 1 行足してよいです。引数の型で見つかる関数（`operator==`、`to_string()`）は、名前空間なしで呼びます。
- 構成の照合（`config/check.hpp` の `CheckReport`）はシナリオを知りません。シナリオが構成に依存し、逆はありません。`check --scenario` が読んだものは `ScenarioCheck`（`scenario/scenario_check.hpp`）で、`check_file()` は `CheckReport` にシナリオを足した `Checked`（`launch/checked.hpp`）で返します。CheckReport に写すとシナリオが落ちるので、受けるときは `Checked` で受けます。試験 `launch.config_files_do_not_reach_the_scenario` が `connections.hpp` を、`launch.request_boundary` が要求を、シナリオから守ります。
- 例外が 1 つ残っています。`connect.cpp` の `bridge_working_directory()` が、相対のディレクトリを絶対にします。
- `probe/` の外に、計算機を調べる処理を足さないでください。そこに置き、結果を渡します。各部分のファイルは [code-map-launcher.md](../code-map-launcher.md) にあります。

### 実行を計画し、観察し、閉じる形

各部分の詳細は [code-map-launcher.md](../code-map-launcher.md) にあります。この節は形と守る約束だけを書きます。

- 実行は 2 段です。`Runner::prepare()` は中断を確かめ、ログとタイムラインを開き、実行の Hub を返します（続けられないときは何も返しません）。2 段の間に `run_file()` が、その Hub の上で Control Server を始めます（`ControlEndpoint::start()`。実行が持つときだけ）。registry より先に待ち受けるためです。`Runner::run()` は registry から終わりまでを行います。
- Hub と SIL Kit の部品（registry、controller、transport）は実行が作り、1 つの接続として、作った順の逆（transport、controller、registry）に閉じます。Control Server は Hub を借りるだけです（`std::shared_ptr` を持ち、SIL Kit の部品は持ちません）。そのため、期限で放置された閉じるスレッドが触るのは接続だけで、`Runner` はほかの実行と同じように破棄できます。
- `run_file()` は `Runner` を `runner/detail/runner.hpp` から見ます。このヘッダーは、SIL Kit のヘッダーにも、コントローラーのヘッダー（`core/simulation_controller.hpp`）にも、実行の私的なヘッダーにも届きません。実行の部品はポインターの先（`RunnerImpl`、`src/runner_impl.hpp`）にあります。
- `run_file()` が実行に渡すものは 3 種類です。
  - `RunPlan`: 値です。通った照合、そのシナリオ、実行に選んだもの（`RunChoices`。`run_choices()` が要求から写します）、`RunLimits` から、純粋な `plan_run()` が作ります。`plan_run()` は要求（`RunRequest`）も、`check_file()` の結果の型（`Checked`）も知りません。実行は計画に書きません。
  - `RunObservers`: 実行が呼び返す、呼び出し側の関数です（行、中断の名前、`before_start`）。
  - `RunControls`: 実行が借りるもの（停止の要求、時刻の命令）と、実行が自分で作るものです。

  イベントの受け口（`RunLent::events`、`RunEventSink`）は `run_file()` のものです。照合は `run_file()` が自分で書きます。段階と状態は、自前の操作盤のときは `run_file()` が書き、貸した操作盤では呼び手の観察者が書きます。実行には、実行の知っているインターフェース（`RunEvents`）だけを渡します。
- `ExecutionRuntime`（`launch/execution_runtime.hpp`）は、常駐の複数回実行 `vehicle_sil_launch serve` と 1 回実行 `vehicle_sil_launch serve --once` の両方を、共通の Events v4（`vehicle_sil_events: 4`）ストリームで動かします。明示的な `LauncherState`（`unprepared`、`cold_only`、`preparing`、`ready`、`running`、`ending`、`contaminated`）を持ち、遷移で自発的な `status` イベントを出し、確定した遷移後の `status` を `prepare` と `result` に内包します。人やスクリプト向けの `vehicle_sil_launch run` は `run_file()` を直接呼びます。
- 照合・実行・テストが何を頼まれるかは、1 つの値 `RunRequest`（`launch/request.hpp`）です。2 つの部分から成ります。利用者の選択（`RunIntent`）と、呼び出し側の指定（`RunHost`。ツールとログの場所、上限、Control Server や標準入力のコマンドを求めるか）です。`check_file()`、`run_file()`、`test_file()` がこれを受け取ります。コマンドラインと要求ファイルは、これを埋める 2 つの方法です。`check_file()` と `check --json` は常に `file_sha256` と `hot_eligibility`（`VEHICLE_SIL_TRACE` のときは `"trace-enabled"`）を出します。`validate_request()`（純粋）が、一緒には成り立たない欄のルールを置く唯一の場所です。`tools/launch` は引数を欄に写すだけなので、そこでの `cli::UsageError` は引数の形の誤りを意味し、意味のルールには使いません。
- `--request <file>` は、意図を JSON のファイルから読みます（`schema/run-request.schema.json`）。形式の読み手は 1 つ（`read_request_file()`）で、引数は欄ごとにファイルに勝ちます。値がファイルから来たときは、メッセージがファイルの名前を挙げます。
- `--connect` が足すブリッジの印は計画にあります（`RunMember::outside`。参加者ごとに `RunMember` が 1 つ）。`ParticipantConfig` はファイルが書いたことだけを持ちます。刻みの計画は、ブリッジを足す前の、ファイルの構成で作ります。
- 実行が見たものは、部分に分かれた `RunOutcome` です（`setup`、`start`、`end`、`control`、`scenario`、`close`、続いて `timing`、`participants` ほか）。JSON の出力の形とは別です。JSON は `format_run_json()` が書き、結果の判定は `assess_run()` が行います。実行が終わった理由は、結果の `end_reason()` です（`EndReason`。stopped と interrupted のどちらかは、最初に止めるよう頼んだものが決めます。参加者の終わりを待つ間に来た操作者の停止は、必須の参加者の終わりを打ち切ったときのほかは、シミュレーションの終わり方を変えません）。終了コードと、結果が成功かどうかは、1 つの表（`libs/launch/src/format/exit_codes.hpp`。`RunReport::exit_code()`、`RunReport::ok()`、`check_exit_code()`、`ConnectionsReport::exit_code()` が使う）から決まります。人に見せる 1 文は `RunReport::message()` で、`libs/launch/src/format/run_report.cpp` の `RunReport::result()` の隣にあります。
- 終了コード: 合格とオペレーターの停止は 0、失敗は 1、読めないファイルと失敗した準備は 3、使い方の誤り（読めない要求ファイルも）は 4。途中で切れたシナリオと中断には、それぞれ専用の値があります。
- Control Server の受け口は `libs/launch`（`src/endpoints/control_server.cpp`。`VEHICLE_SIL_BUILD_CONTROL_SERVER=ON` のときだけビルド。ライブラリの公開ヘッダーは gRPC のヘッダーを include しません）にあります。`run_file()` が、要求が `--control` のために指すもの（`RunHost::control`）から作り、起動し、終えます。破棄は、呼ぶ側が結果の後に行います。`tools/launch` は引数を要求に写すだけです。

### GUI サーバーが実行をランチャーに渡す形

```mermaid
flowchart LR
    screen["画面"] -->|"選択"| server["GUI サーバー<br>形、大きさ、パス、connect の対象"]
    server -->|"書く"| file["一時の要求ファイル"]
    file -->|"--request / serve run"| launcher["vehicle_sil_launch<br>照合と実行のルール"]
```

- GUI サーバーは、画面の選択を要求ファイルに書き（利用者だけが読める。照合や実行が終わったら削除）、`check --json` には `--request` を付け、実行は常駐の `vehicle_sil_launch serve`（または `VEHICLE_SIL_TRACE`、固定の `registry_uri`、`manual` の participant を使うときの 1 回実行 `vehicle_sil_launch serve --once`）に Events v4（`vehicle_sil_events: 4`）ストリーム上で `{"command":"run","request":"<file>"}` として渡します。利用者の選択のために、ほかのランチャーのオプションは組み立てません。
- サーバーが確かめるのは、欄の形と大きさ、パスがルートの下にあること、`connect` の対象が `POST api/connections` で使えると挙げられたものであること（`target-not-listed`）だけです。意味のルール（機種がある、participant がある、欄が一緒に成り立つ）はすべてランチャーの照合のもので、サーバーはその指摘を見せます。
- `POST api/connections` は、ファイルの 1 つのネットワークについて `connections --json` を走らせ、使える対象を覚えます。この一覧が、あとの照合や実行が名指しできるものなので、画面は、ランチャーがこの計算機で見つけていない機器を渡せません。

## 内部の仕組み

vehicle-sil を変更するときや、仕様と制限を確認するときに、該当するドキュメントだけを読みます。

| ドキュメント | 内容 |
|---|---|
| [internals/core.md](../internals/core.md) | `ParticipantRuntime` の保証、所有と終了の順序、スレッドとキュー、実時間モードの時刻 |
| [internals/can.md](../internals/can.md) | CAN の共通基盤: ポート、イベント、`Steppable`、ホスト、ドライバー、仮想バス、`TapPort`、SIL Kit のポート、バスのタイミング、簡易 CAN Network Simulator |
| [internals/j1939.md](../internals/j1939.md) | J1939 スタック: エンジン、Address Claim、トランスポートプロトコル、ツールキット、プロトコルのコンポーネント、型付きメッセージ、`Observer`、資源の上限、既知の制限 |
| [internals/lin.md](../internals/lin.md) | LIN の Master と Slave、スケジュール、診断フレーム、休止と起床、ポートと仮想 LIN バス |
| [internals/ethernet.md](../internals/ethernet.md) | イーサネットの基盤: フレーム、ポート、チャネル（受信の順、時間、上限、フィルター）、仮想ネットワーク、SIL Kit のポート（時刻同期していない送信元）、未確認の値 |
| [internals/execution.md](../internals/execution.md) | `Ecu`、`Simulation`、`Peer`、`LocalBench` とテストキット（1 ステップの順序、所有と破棄、バスからの切断） |
| [internals/virtual-time.md](../internals/virtual-time.md) | 共通仮想時間: 進み方、実時間との結合、時間ゲート（一時停止、ステップ実行、速度、遅れ）、受信の順序、固定周期 `tick()` の統合 |
| [internals/control.md](../internals/control.md) | Control API の内部: Control Agent、Hub、SIL Kit の上のトランスポート、Control Server、ランチャーの Control Server、シナリオ |
| [internals/trace.md](../internals/trace.md) | プロファイリングのトレース: 取り方、`scripts/trace-report.py` の要約の読み方、記録、時計とほかの道具、費用 |
| [bridge-contract.md](bridge-contract.md) | ランチャーとすべてのブリッジの取り決め: 引数、`--describe`、デバイスの一覧、終了コード、ブリッジが出す行、デバイスの印、自作のブリッジ |
| [bridges.md](bridges.md) | Vector XL CAN Bridge: 最初の接続、転送の仕様、バスの監視、スレッド、検証の範囲 |
| [ethernet-bridge.md](ethernet-bridge.md) | イーサネットのブリッジ: 最初の接続、バックエンド（`tap`、`packet`、`pcap`、`npcap`）と権限、外部のインターフェース、転送、フィルター、ループの防止、統計と監視の行、引数、確認した範囲 |

## 関連するドキュメント

- どこに何があるか → [code-map.md](../code-map.md)
- SIL Kit の固定、パッチ、上流の挙動、gRPC → [dependencies.md](dependencies.md)
- ビルドと、自分の CMake プロジェクトからの取り込み → [build.md](build.md)
