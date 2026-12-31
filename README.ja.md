# vehicle-sil

[English](README.md)

vehicle-sil は、車の ECU（電子制御ユニット）をソフトウェアでシミュレートし、複数の ECU をつないで PC 上で動かしてテストするためのツール一式です。ECU は C++20 で書きます。ECU の間の通信と時刻の同期には [Vector SIL Kit](https://github.com/vectorgrp/sil-kit) を使います。すべての ECU は、実際の時計ではなく、共通のシミュレーションの時刻（仮想時間）で動くので、何度実行しても同じ結果になります。Linux と Windows（MinGW）で動きます。

> [!NOTE]
> バージョンが 0.x の間は、公開 API が互換性を保たずに変わることがあります。

## できること

| やりたいこと | 使うもの | ドキュメント |
|---|---|---|
| 自分の ECU を作る | C++ のクラス 1 つと `ecu_main()` の 1 行で、ECU が実行ファイルになります。 | [最初の ECU を作る](docs/ja/howto/first-ecu.md) |
| ECU に通信させる | J1939（CAN）、LIN、生のイーサネットのフレームを送受信できます。 | [j1939-guide.md](docs/ja/j1939-guide.md)、[lin-guide.md](docs/ja/lin-guide.md)、[examples/ethernet](examples/ethernet) |
| 作り始める前に、ECU の分け方や名前を決める | 何をバスに送り何を変数にするか、ネットワークの名前、アドレスなどの選び方をまとめてあります。 | [作り始める前に決めること](docs/ja/howto/design-choices.md) |
| 複数の ECU をつないで 1 つのシミュレーションとして動かす | `vehicle_sil_launch` が、YAML の設定ファイルと各 ECU の不整合を検出し（`check`）、すべてを起動して実行します（`run`）。 | [複数の ECU をつないで動かす](docs/ja/howto/integrate-ecus.md) |
| テストを書いて自動で実行する | YAML のシナリオに、値の設定、待機、ECU 変数や CAN・J1939 バスメッセージ（`expect_can`）の確認手順を書きます。 | [シナリオでテストを書く](docs/ja/howto/scenario-tests.md)、[CAN・J1939 のアサーション](docs/ja/scenario.md#canj1939-のアサーションcodecsexpect_can) |
| 動いているシミュレーションの値を Python から読み書きする | Control API（gRPC）と、その Python のクライアントを使います。 | [信号を外から操作する](docs/ja/howto/operate-signals.md) |
| ブラウザで値を見て操作する | `vehicle-sil-gui` が、変数をスライダーやグラフで表示します。独自 HTML/CSS 画面の非補間ライブ波形には `@vehicle-sil/gui-client/ui` の `createWaveforms()` + `toWaveformSegments()` を使います。 | [gui.md](docs/ja/gui.md)、[gui-custom-screen.md](docs/ja/gui-custom-screen.md)、[examples/gui_custom](examples/gui_custom/README.ja.md) |
| 実行中に個別の ECU を停止・再起動する／未登録の診断器を追加する | シミュレーション全体を止めずに個別 ECU を操作（`StartPeer`/`StopPeer`、入力の `reset`/`keep`/`explicit`。`simulation.yaml` の固定 `registry_uri` はループバックでも個別 `stop`/`start` を無効化するため省略する）し、独立した Peer 定義（`vehicle_sil_peer: 1`）から診断器を途中追加できます。 | [gui.md](docs/ja/gui.md#ecu-の個別制御と未登録診断器の追加)、[control-api.md](docs/ja/control-api.md#呼び出しの一覧)、[simulation-config.md](docs/ja/simulation-config.md#独立した-peer-定義peervehicle_sil_peer-1) |
| SIL Kit を経由せず Vector XL に診断器を直結する | `vehicle_sil_diagnostic_xl` と `vehicle-sil-gui --direct-xl` で、診断クライアントを Vector XL の CAN チャネルへ直接接続します。 | [examples/diagnostic](examples/diagnostic/README.ja.md)、[bridges.md](docs/ja/bridges.md#vector-xl-直結診断) |
| CAN / J1939 通信を観測・デコード・書き出しする | ライブ／実行後の `/can` トレース（J1939 BAM・RTS/CTS の 1 メッセージ = 1 行再構成）、DBC/YAML ランタイム信号デコード、オフライン `timeline` CLI、Vector ASC エクスポート。 | [CAN モニター画面（`/can`）](docs/ja/gui-screens.md#can-モニター画面can)、[ランタイム信号デコード](docs/ja/j1939-codec.md#ランタイム信号デコードyamldbcpython-sdkgui-rest-api)、[4 データソース対応表](docs/ja/control-api.md#can--j1939信号デコードの-4-データソース対応表) |
| Vector SIL Kit Dashboard で構成やメトリクスを観測する | 既存の ECU と `vehicle_sil_sim_controller` を Vector 公式 `sil-kit-registry` と `--silkit-config` で動かします。 | [Vector SIL Kit Dashboard でシミュレーションを観測する](docs/ja/howto/vector-dashboard.md) |
| ほかの ECU に影響せずバスの通信を観測する | 受信だけの participant（`vehicle_sil::spy::Spy`）が、バスに何も送信せずに J1939 の通信をシナリオや GUI 向けの ECU 変数にします。 | [受信だけをする participant](docs/ja/j1939-guide.md#受信だけをする-participant) |
| 外部ツールから連携する・スキーマで検証する | GUI の HTTP/WS API、OpenAPI・JSON Schema、ランチャーのイベント、実行可能なクライアント例への入口（タグ固定）。 | [external-api.md](docs/ja/external-api.md) |
| AI コーディングエージェントと連携する | 利用者向け公式スキル（`vehicle-sil-*`）、構造化 `--json` 出力、オフラインタイムライン解析、Python SDK を使います。 | [ai-workflow.md](docs/ja/ai-workflow.md) |
| ビルドプリセットと公開 CMake ターゲット | Linux/Windows のビルド、単体 MinGW の補足、FetchContent でリンクする `vehicle_sil::*` ターゲット一覧。 | [docs/build.md](docs/ja/build.md)、[architecture.md](docs/ja/architecture.md#ターゲット) |
| 実機の CAN やネットワークにつなぐ | シミュレーションのバスと実機のバスの間でフレームを中継するブリッジが、Vector XL の CAN 用（Windows）、SocketCAN 用（Linux）、イーサネット用にあります。 | Vector XL（Windows）は [bridges.md](docs/ja/bridges.md)、SocketCAN（Linux）は [socketcan-bridge.md](docs/ja/socketcan-bridge.md)、イーサネットは [ethernet-bridge.md](docs/ja/ethernet-bridge.md)。自分でブリッジを作るときは [bridge-contract.md](docs/ja/bridge-contract.md) |
| ほかの PC の ECU を参加させる | 設定ファイルに、SIL Kit の registry（参加者どうしを引き合わせるサーバー）のアドレスと、相手が自分で起動する ECU を書きます。 | [複数の PC で動かす](docs/ja/howto/multi-pc.md) |

```mermaid
flowchart LR
    a["ECU A"] --- silkit(["SIL Kit"])
    b["ECU B"] --- silkit
    launch["vehicle_sil_launch<br>check / run / シナリオ"] --- silkit
    bridge["ブリッジ"] --- silkit
    bridge --- real["実機の CAN、<br>外のネットワーク"]
    client["Python、ブラウザ"] --- launch
```

図の線は、接続を表します。ECU、`vehicle_sil_launch`、ブリッジは SIL Kit でつながり、Python とブラウザは `vehicle_sil_launch` につないで値を読み書きします。

ECU は 1 つずつ別の実行ファイルです。何人かが別々に作った ECU を、内部を知らない人が設定ファイルに並べて動かせます。全体の構成は [docs/architecture.md](docs/ja/architecture.md) に、やりたいこと別のサンプルは [examples/README.md](examples/README.ja.md) にあります。

## 実行例

例は 2 つの ECU です。エンジンの ECU は、スロットルの値に合わせて回転数を変え、J1939 で送ります。表示の ECU は、それを受信して表示します。次の設定ファイルで、2 つを 1 つのシミュレーションにまとめます（[examples/ecu_main/simulation.yaml](examples/ecu_main/simulation.yaml)。コメントは省いています）。`participants` の 1 項目が、1 つの ECU の実行ファイルに対応します。

```yaml
vehicle_sil_simulation: 3
networks:
  - name: J1939_CAN
    kind: can
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu]
    step_ms: 10
  - name: Dashboard
    command: [dashboard/vehicle_sil_dashboard_ecu]
    step_ms: 5
```

次のコマンドにはビルドが要ります。先に「[クイックスタート](#クイックスタート)」のとおりにビルドしてから、`build/linux-gcc-control/examples/ecu_main`（ビルドが設定ファイルと ECU を置くディレクトリ）で実行します。`run` の出力は抜粋で、registry と ECU の起動の行や、ECU が表示する行（`[Dashboard] t=…`）は省いています。

| コマンド | 動作 | 起動するもの |
|---|---|---|
| `vehicle_sil_launch check simulation.yaml` | 各 ECU に自身の構成を出力させて、設定ファイルと照合します。 | 各 ECU を `--describe` で起動するだけで、シミュレーションは実行しません。 |
| `vehicle_sil_launch run simulation.yaml --stop-at-ms 1000` | シミュレーションを `stop_at_ms` まで実行します。 | SIL Kit の registry とすべての ECU を起動し、終わったら終了させます。 |
| `vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml` | シナリオの手順どおりに値を設定して確認します。 | 同じものを起動し、すべての手順が成功すれば終了コード 0 で終わります。 |
| `vehicle-sil-gui simulation.live.yaml` | 同じ 2 つの ECU を、時間の制限のない設定ファイル（`simulation.yaml` の隣にあります）で、停止するまで実行し、ブラウザで値を見て操作します。 | GUI サーバーを起動し、画面の「開始」でシミュレーションを起動します。「クイックスタート」の `scripts/run-gui.py` は、このコマンドを代わりに実行します（このリポジトリのクローンでだけです。ビルド済みのツールのアーカイブに、このスクリプトはありません）。 |

`check` の出力です。

```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

passed: 0 errors, 0 warnings, 0 notes
```

`run --scenario` の出力の最後です。スロットルを 50 % にして、回転数が上がり、表示の ECU に届くのを待つシナリオです。

```text
scenario scenarios/throttle_step.yaml (throttle step): passed, 6 of 6 steps passed

line  step                                                              result  at
8     set Engine.engine.throttle = 50                                   ok      0 ms
10    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
12    expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms)  ok      490 ms
15    expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)   ok      490 ms
17    ramp Engine.engine.throttle to 0 over 200 ms                      ok      700 ms
18    expect Engine.engine.speed le 1000 (within 100 ms)                ok      700 ms

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 705 ms)

network    participant  sent  received
J1939_CAN  Engine          8         0
J1939_CAN  Dashboard       0         8

passed: 0 errors, 0 warnings, 0 notes
```

不整合は、実行する前に `check` が、場所、修正方法、指摘のコードを付けて報告します。設定ファイルのネットワーク名を書き間違えたコピーで確認します。

```sh
sed 's/name: J1939_CAN/name: Vehicle_CAN/' simulation.yaml > mistake.yaml
vehicle_sil_launch check mistake.yaml
```

終了コードは 1 で、指摘は 3 件です。次は、そのうちの 1 件と最後の行です（ほかの 2 件は省いています。行番号は、コメントを含むファイルのもの）。

```text
error: mistake.yaml:11: participant 'Engine': the executable uses the network 'J1939_CAN' (j1939), which is not in networks: add it to networks with kind: can, or have the ECU's author correct the name in its code [unknown-network]
failed: 2 errors, 1 warning, 0 notes
```

ブラウザの GUI でスロットルのスライダーを動かすと、回転数が変わります。

![ブラウザの GUI の「変数」の画面。スロットルを 20 % から 60 % に動かした後で、回転数のグラフが 1200 rpm から 2000 rpm に上がっている](docs/ja/images/gui-variables.png)

## クイックスタート

| 始め方 | 向いている人 | 必要なもの | 得られるもの |
|---|---|---|---|
| [リポジトリからビルドする](#リポジトリからビルドする) | すぐ試す人と、vehicle-sil 自体を開発する人です。 | 下の表のものです。 | サンプル、テスト、すべてのツールを自分でビルドしたものです。 |
| [テンプレートとビルド済みのツールを使う](#テンプレートとビルド済みのツールを使う) | 自分の ECU を作る人と、ECU をつないで動かす人です。 | コンパイラ、CMake、Ninja、Git、Python です。 | 2 つの ECU のプロジェクトと、ビルド不要のツールです。 |

### リポジトリからビルドする

| 必要なもの | バージョン | 用途 |
|---|---|---|
| C++ のコンパイラ | C++20 に対応した GCC か Clang（Windows: MSYS2 UCRT64 の MinGW-w64 GCC。MSVC は非対応） | すべてのビルドに使います。 |
| CMake | 3.21 以上（gRPC をビルドするときは 3.28 以上） | configure とビルドに使います。 |
| Ninja、Git | 指定なし | ビルドと、SIL Kit の取得に使います。 |
| [uv](https://docs.astral.sh/uv/) | 指定なし | ビルドと GUI が使う Python（3.11 以上）とパッケージをインストールします。 |
| Node.js、npm | 24.15 以上の 24 か 26、11.12 以上 | GUI の画面のビルドに使います。 |

リポジトリをビルドして、上の例を実行し、GUI を起動します。最初の構成とビルドは、SIL Kit と（PC になければ）gRPC をダウンロードしてコンパイルするので、ネットワークへの接続と、数分から十数分の時間が必要です。コマンドは Linux のものです。Windows では、`cmake` と `ctest`（たとえば `windows-mingw-control` プリセット）を **MSYS2 UCRT64** シェルで実行し、`uv sync`、`npm --prefix gui/web ci`、`npm --prefix gui/web run build`、`vehicle_sil_launch`、`scripts/run-gui.py` は **通常の PowerShell** で実行します（ビルドした実行ファイルは必要なランタイム DLL を隣に持つため、MSYS2 の外から起動できます）。Windows の詳しい手順、ほかのプリセット、テストの実行方法は [docs/build.md](docs/ja/build.md#windowsmsys2-ucrt64) にあります。

```sh
git clone --recursive https://github.com/rahanahu/vehicle-sil.git
cd vehicle-sil
scripts/doctor.py                    # 必要なものを 1 行ずつ表示する。MISSING はビルドに必要（終了コード 1）、absent は GUI などにだけ必要
uv sync                              # ビルドと GUI が使う Python のパッケージをインストールする
cmake --preset linux-gcc-control     # Control API のサーバーつき（Python と GUI から値を読み書きするのに必要）
cmake --build --preset linux-gcc-control   # 最初は SIL Kit（PC に gRPC がなければ gRPC も）をコンパイルするので時間がかかる

# 「実行例」の出力を得る
export PATH="$PWD/build/linux-gcc-control/tools/launch:$PATH"
cd build/linux-gcc-control/examples/ecu_main
vehicle_sil_launch check simulation.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml

# ブラウザの GUI: リポジトリのルートに戻り、画面をビルドして起動する
# （足りないものがあれば、run-gui.py がそれをビルドするコマンドを表示する）
cd ../../../..
npm --prefix gui/web ci
npm --prefix gui/web run build
scripts/run-gui.py                   # ブラウザを開く（開かないときは --no-browser で URL だけ表示）。Ctrl+C で止まる
```

`scripts/run-gui.py` は、ビルドの `examples/ecu_main/simulation.live.yaml` で GUI サーバーを起動し、ブラウザを開きます（開かないときは `--no-browser`。URL は端末に表示されます）。止めるときは、その端末で Ctrl+C を押すか、別の端末から `kill <PID>`（SIGTERM）を送ります。実行中のシミュレーションも止まります。

> [!TIP]
> **デスクトップのない Linux VM / コンテナ・固定コミットの取得**: 特定のコミットをチェックアウトする場合や `--recursive` なしでクローンした場合は、`git submodule update --init --recursive`（または初回から `git clone --recursive`）を実行してください。デスクトップブラウザのない Linux VM やコンテナ環境では、`scripts/run-gui.py --no-browser --port <port>` で起動し、SSH ローカルポート転送（`ssh -L <port>:127.0.0.1:<port> <host>`）経由で手元のブラウザから表示された `http://127.0.0.1:<port>/#token=...` を開けます。

### テンプレートとビルド済みのツールを使う

この始め方では、リポジトリをビルドする必要がありません。[リリースのページ](https://github.com/rahanahu/vehicle-sil/releases)で次のものを配布します。

| 配布物 | 内容 |
|---|---|
| テンプレート | 上の例と同じ 2 つの ECU、設定ファイル、シナリオが入った、出発点になる ECU のプロジェクトです（[template/](template/) と同じもの）。 |
| ビルド済みのツール | `vehicle_sil_launch`（`--control` / Control Server 付き）、CAN バスシミュレーター `vehicle_sil_can_bus_simulator`（Linux と Windows）、Ethernet ブリッジ `vehicle_sil_ethernet_bridge`（Linux と Windows）、SocketCAN ブリッジ `vehicle_sil_socketcan_bridge`（Linux だけ）、ブラウザの GUI、Python のクライアント（生成済み gRPC スタブ付き）を、OS ごとに 1 つのアーカイブにまとめたものです。 |
| GUI のクライアント | 自分の画面を作るための npm のパッケージ `vehicle-sil-gui-client-<version>.tgz` です（[gui/client](gui/client/README.ja.md) を参照）。ビルド済みのツールにも同じファイルが入っていて、npm のレジストリにも `@vehicle-sil/gui-client` としてあります。 |
| `SHA256SUMS` | ほかの配布物の SHA-256 のチェックサムです。 |

同じリリースの配布物を組み合わせて使います。ランチャーが ECU の実行ファイルを断るのは、`--describe` の出力の形式（`vehicle_sil_ecu`）が違うときだけです。変数を読み書きするメッセージの形式が違えば、シミュレーションは動きますが、ランチャーは警告 `control-link-version` を出し、その ECU の変数を読み書きできません（その変数を使うシナリオは、照合の誤り `scenario-variable` になります）。vehicle-sil の版だけが違うときは、注記 `version-mismatch` を出します。GUI のクライアントは、別の版の GUI のプロトコルを話す GUI サーバーを断り、Python の Control API のクライアントは、別のリリースの vehicle-sil の launcher を断ります。

テンプレート（`vehicle-sil-template-<version>.zip`）を展開したディレクトリで、次の順に実行します（Linux の例）。

```sh
python3 get_tools.py             # ビルド済みのツールをダウンロードし、PATH に追加するコマンドを表示する
cmake --preset linux             # Windows（MSYS2 UCRT64 または単体 UCRT64 MinGW）: cmake --preset windows
cmake --build --preset linux     # Windows: cmake --build --preset windows
vehicle_sil_launch check simulation.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
vehicle-sil-gui simulation.yaml
```

Windows でビルド済み ZIP（`vehicle-sil-tools-<version>-windows-x86_64.zip`）を使う場合は、**通常の PowerShell** で `uv run --no-project python get_tools.py`（または `python get_tools.py`）を実行して `tools/current/bin` を `PATH` に追加し、**MSYS2 UCRT64**（または単体 UCRT64 MinGW）でテンプレート ECU をビルド（`cmake --preset windows` / `cmake --build --preset windows`）したうえで、**通常の PowerShell** から `vehicle_sil_launch`、`vehicle-sil-control`、`vehicle-sil-gui` を実行します。公式のビルド済み ZIP に Vector XL CAN Bridge（`vehicle_sil_vector_xl_bridge.exe` / `vxlapi64.dll`）は含まれないため、Vector XL が必要な場合はソースから別途ビルドしてください（[docs/bridges.md](docs/ja/bridges.md#ビルド)）。

必要なもののバージョンと各ステップの説明は、テンプレートの [README](template/README.ja.md) にあります。バージョンごとの変更は [CHANGELOG.md](CHANGELOG.md) にあります。

## ECU の書き方

ECU は、`vehicle_sil::Ecu&` を受け取る普通のクラスです。上の例のうち、エンジンの ECU のクラスと `main()` をそのまま載せます（[examples/ecu_main/engine/main.cpp](examples/ecu_main/engine/main.cpp)。`#include` と名前空間の宣言は省いています）。

```cpp
class Engine
{
public:
    explicit Engine(vehicle_sil::Ecu& ecu) :
      node_(ecu.j1939("J1939_CAN").add_node(
          {.address = 0x00, .name = j1939::Name{}.set_identity_number(1).set_manufacturer_code(0x7F0)}))
    {
        ecu.input("engine.throttle", &throttle_,
                  {.unit = "%", .min = 0.0, .max = 100.0, .description = "accelerator pedal position"});
        ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
        // The model: the speed moves towards 800 rpm plus 20 rpm per percent of throttle.
        ecu.every(10ms, [this](vehicle_sil::SimTime) {
            const int target = 800 + static_cast<int>(throttle_ * 20.0);
            rpm_ += rpm_ < target ? 50 : rpm_ > target ? -50 : 0;
        });
        ecu.every(100ms, [this](vehicle_sil::SimTime) {
            static_cast<void>(node_.send(ecu_main_example::kEngineSpeed, ecu_main_example::encode_speed(rpm_)));
        });
    }

private:
    j1939::Node& node_;
    double throttle_ = 20.0;
    int rpm_ = 0;
};
```

```cpp
int main(int argc, char** argv)
{
    return vehicle_sil::ecu_main<Engine>(argc, argv, {.name = "Engine", .step = 10ms});
}
```

| コード | 意味 | 詳細 |
|---|---|---|
| `ecu.j1939("J1939_CAN")` | 設定ファイルの `networks` と同じ名前のネットワークに接続し、名前が一致しなければ上の `check` のエラーになります。 | [j1939-guide.md](docs/ja/j1939-guide.md) |
| `ecu.input()`、`ecu.output()` | シナリオ、Python、GUI から読み書きする変数を宣言します。 | [control-api.md](docs/ja/control-api.md) の「ECU の変数」 |
| `ecu.every()` | 仮想時間の周期ごとに、モデルを更新し、メッセージを送信します。 | [最初の ECU を作る](docs/ja/howto/first-ecu.md) |
| `node_.send()` | 隣の [engine_speed.hpp](examples/ecu_main/engine_speed.hpp) で定義したメッセージを送信します。 | [j1939-codec.md](docs/ja/j1939-codec.md)（信号の定義を YAML に書いて型を生成する） |
| `ecu_main<Engine>()` | どの ECU も同じ引数（`--describe`、`--local --run-for-ms 1000` など）を持つ実行ファイルにします。 | [ecu-executable.md](docs/ja/ecu-executable.md) |

複数の ECU を 1 つのプロセスで動かす書き方もあります。SIL Kit なしで動くので、ECU のロジックを 1 人で試すのに向いています（[examples/getting_started](examples/getting_started)）。

## 既知の制限

| 分野 | 制限 | 補足、代わりの方法 |
|---|---|---|
| CAN | クラシック CAN（8 バイト以下）だけです。 | RTR、CAN FD、CAN XL のフレームは、受信時に破棄して件数を数えます。 |
| J1939 | ETP（1785 バイトを超えるメッセージ）はありません。 | ほかの制限と、規格との一致を確認していない点は [docs/internals/j1939.md](docs/internals/j1939.md#known-j1939-limitations) の「Known J1939 limitations」と各節にあります。 |
| LIN | 仮想時間だけで動きます。 | 実時間の `Peer` では `std::logic_error` になります。 |
| LIN | LIN の dynamic response など、SIL Kit の experimental API を使っています。 | — |
| LIN | SIL Kit で動かす Slave は、応答するフレームのスロット長より短いステップ幅で動かす必要があります。 | ステップ幅は、設定ファイルの `step_ms` で指定します。 |
| LIN | LIN のネットワークは実際のバスにつなげません。LIN のブリッジはなく、`--connect` が取るのは CAN と Ethernet のネットワークです。 | LIN のネットワークはシミュレーションの中で使います。 |
| LIN | Slave が受信できるのは、Master が送るフレームだけです。 | ほかの Slave の応答は、仮想 LIN バスでは受信できず、SIL Kit では購読した ID なら受信できますが、受信するステップと時刻は決定論的ではありません。 |
| イーサネット | 生のフレームだけで、TCP/IP のスタックはありません。 | 外部のネットワークとは [ethernet-bridge.md](docs/ja/ethernet-bridge.md) のブリッジで接続します。 |
| 時間と操作 | シミュレーションを最初からやり直す操作（リセット）はありません。 | 停止してから `run` を実行し直します。 |
| 時間と操作 | `vehicle_sil_sim_controller` からは、仮想時間の一時停止とステップ実行ができません。 | C++ の API（`SimulationController` の時間ゲート）、`vehicle_sil_launch run` の標準入力のコマンド、Control API（`--control`）からできます。 |
| 時間と操作 | 既存 ECU の DLL が内部で実時間（スリープ、時刻の取得）を使っている場合、vehicle-sil はそれを仮想時間に置き換えられません。 | — |
| ツールとビルド | テスト用のライブラリ（`vehicle_sil::testkit`）に、LIN の故障注入と記録の機能はありません。 | 記録は仮想 LIN バスの観測、ECU ごとの通信断は `ecu.connected` でできます。 |
| ツールとビルド | `LocalBench`（`vehicle_sil::local`）、`vehicle_sil::testkit`、`vehicle_sil::spy` の API は安定していません。 | ターゲットの区分と安定度の段階は [ターゲット](docs/ja/architecture.md#ターゲット) を参照してください（冒頭の 0.x の API 注記も参照）。 |
| ツールとビルド | `install()` とパッケージ化（`find_package`）には未対応です。 | FetchContent か `add_subdirectory` で組み込みます（[docs/build.md](docs/ja/build.md) の「外部プロジェクトから使う（FetchContent）」）。 |
| OS と機器 | vehicle-sil のライブラリと C++ の ECU のビルドは MSVC 公式非対応です。 | Windows では MSYS2 UCRT64 の MinGW-w64 GCC を使います。別プロセス（外部の SIL Kit participant、gRPC Control API クライアント、CLI/GUI ツール）はプロセス境界を越えて ABI 非依存で連携できます（[docs/build.md](docs/ja/build.md) の「コンパイラ方針（MSVC 非対応）とプロセス境界」）。 |
| OS と機器 | Windows 10 は未確認です。 | Windows 11 の MSYS2 UCRT64 で確認しています。 |
| OS と機器 | Vector XL CAN Bridge が扱うのは、クラシック CAN だけです。 | 使い方と仕様は [bridges.md](docs/ja/bridges.md) にあります。 |
| OS と機器 | Vector XL CAN Bridge は、ほかの物理 CAN の構成や機器では未確認です。 | Vector Virtual CAN と VN5620 の物理ループバックで確認しています。 |

## 開発に参加する

vehicle-sil 自体を開発するときは、先に [AGENTS.md](AGENTS.md) を読みます。ドキュメントの管理、コミットメッセージ、検証用スクリプトのルールがあります。ソースコードの構成は [docs/code-map.md](docs/code-map.md) にあります。

## ライセンス

vehicle-sil は MIT License で公開しています（[LICENSE](LICENSE)）。テンプレート `template/` のファイルだけは MIT-0（[template/LICENSE](template/LICENSE)）で、コピーして作ったプロジェクトにライセンス表示を残す必要はありません。依存ライブラリのライセンスは [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。

vehicle-sil は、Vector Informatik や SAE International とは関係のない、独立したプロジェクトです。文中の製品名と規格名は、それぞれの権利者に帰属します。
