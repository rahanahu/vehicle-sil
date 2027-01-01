# Control API の使い方

[English](../control-api.md)

Control API は、実行中のシミュレーションを外から操作・監視する gRPC の API です（`proto/vehicle_sil/control/v1/control.proto`）。このドキュメントは、起動のしかた、認証、ECU の変数の宣言、呼び出しの一覧、Python のクライアントと CLI、時間の操作のルールのリファレンスです。手順を追って試すときは、ガイド「[信号を外から操作する](howto/operate-signals.md)」から始めます。

| 調べたいこと | 節 |
|---|---|
| クライアント、ランチャー、ECU のつながり | [全体の構成](#全体の構成) |
| Control Server を持つランチャーのビルド | [ビルド](#ビルド) |
| `--control` のアドレス、サーバーが起動する時点と終わる時点 | [ランチャーに接続する](#ランチャーに接続する) |
| クライアントを 1 つの実行に結びつける（`vehicle-sil-run`、`PingReply.run`） | [宛先の実行](#宛先の実行) |
| 最初のステップの前に値を書く | [始まる前に書く（`--start-paused`）](#始まる前に書く--start-paused) |
| 時間のコマンドの順序とルール | [標準入力とクライアントのコマンド](#標準入力とクライアントのコマンド) |
| TLS、トークン、ロール | [認証](#認証) |
| ECU のコードでの変数の宣言 | [ECU の変数](#ecu-の変数) |
| ECU のコードから仮想時刻付きのイベントを送る | [ECU からのイベント（`log()`）](#ecu-からのイベントlog) |
| gRPC の呼び出しと、Python、CLI、ロールの対応 | [呼び出しの一覧](#呼び出しの一覧) |
| Python のクライアント | [Python](#python) |
| 1 つのランチャーで順に実行する（`Serve`、`RunHandle`） | [1 つのランチャーで順に実行する（`Serve`、`RunHandle`）](#1-つのランチャーで順に実行するserverunhandle) |
| 時刻と値を同じ瞬間のものとして読む | [時刻と値をまとめて読む（`snapshot()`）](#時刻と値をまとめて読むsnapshot) |
| 現在の実停止での採取、仮想時間での条件待ち、外部進行での最新標本待ち | [指定時刻の採取と条件待ち（`sample()`、`step_until()`、`wait_until()`）](#指定時刻の採取と条件待ちsamplestep_untilwait_until) |
| 記録したタイムラインをオフラインで解析する（`Timeline`、`diff_timelines`） | [タイムラインをオフラインで解析する（`Timeline`）](#タイムラインをオフラインで解析するtimeline) |
| `.canlog` を Vector ASC や独自形式へ書き出す（`can_export`） | [CAN ログを書き出す（`can_export`）](#can-ログを書き出すcan_export) |
| コマンドラインから使う | [CLI](#cli) |
| 状態コードと例外 | [エラー](#エラー) |
| できないこと、上限 | [制限](#制限) |

## 全体の構成

ECU が、外から読み書きする変数を宣言します。クライアント（Python、CLI、GUI）は、Control Server の API で、その変数と仮想時間を操作します。Control Server は、シミュレーションを実行する `vehicle_sil_launch run` に `--control` を付けると、ランチャーの中で起動します。

| 区間 | 通信 |
|---|---|
| クライアントとランチャー（Control Server） | gRPC |
| ランチャーと ECU | SIL Kit |

- `ecu_main` で作った ECU は、変数を宣言していれば、何も書かなくてもランチャーから読み書きできます。ECU の実行ファイルは gRPC を持ちません。
- ECU の実行ファイルの変数の名前と型は、`--describe` の `variables` で調べられます（[ecu-executable.md](ecu-executable.md) の「JSON の形式」）。
- ECU をランチャーに起動させずに、自分で起動する（デバッガーから動かす、別の端末で起動する）ときも、同じランチャーに接続します。設定ファイルの participant に `manual: true` を付けるか、`run --manual <name>` を使います（[simulation-config.md](simulation-config.md) の「participant を自分で起動する」）。
- 保証の詳細（反映の時刻、順序、上限、スレッド）は [internals/control.md](../internals/control.md) にあります。

## ビルド

ビルド済みのツールアーカイブ（`vehicle-sil-tools-*`）には、`--control`（Control Server）付きの `vehicle_sil_launch` と生成済み gRPC スタブ付きの Python クライアントが同梱されているため、ソースからビルドする場合だけビルドが必要です。

```sh
cmake --preset linux-gcc-release -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON
cmake --build --preset linux-gcc-release
```

このビルドの `vehicle_sil_launch` は `--control` を持ち、`vehicle_sil_launch version --json` の `features` に `control-server` があります。持たないビルドで `--control` を付けると、引数のエラー（終了コード 4）で、ビルドし直す方法を標準エラーに表示します。

| 項目 | 内容 |
|---|---|
| gRPC が見つからないとき | FetchContent で取り込みます（初回はダウンロードとビルドに数分かかります）。 |
| Windows（MSYS2 UCRT64）の gRPC | `pacman -S mingw-w64-ucrt-x86_64-grpc` でインストールしておきます。 |
| Control Server のテストまでまとめて実行する | Linux では `linux-gcc-control`、Windows では `windows-mingw-control`（GCC の Debug でこの設定）を `scripts/verify.py <preset>` で使えます（[build.md](build.md) の「vehicle-sil 自体をビルドする」）。 |
| 依存ライブラリの詳細 | [dependencies.md](dependencies.md) にあります。 |

## ランチャーに接続する

```sh
vehicle_sil_launch run --stdin-commands --start-paused --control 0 simulation.yaml
```

`--control <address>` を付けると、ランチャーが Control Server を起動します。`<address>` は次のどれかです。

| `<address>` | 待ち受ける所 |
|---|---|
| ポート番号だけ | 127.0.0.1 のそのポートです（0 なら空いているポート）。 |
| `<host>:<port>` | そのアドレスです。 |
| `unix:<path>` | そのパスのソケットです。 |

`unix:` のパスには OS の上限があります（Linux では 107 バイト。`%20` のような `%XX` は、表す 1 バイトとして数えます）。長すぎると、ランチャーは待ち受ける前に、長さと上限を表示して引数のエラー（終了コード 4）で終わります（`the path of the socket is ... bytes long and this system takes ... at most: give a shorter path, for example unix:/tmp/vehicle-sil-control.sock`）。`/tmp` の下などの短いパスにします。

| 項目 | 内容 |
|---|---|
| 実際のアドレス（ポート 0 なら選ばれたポート） | イベント `control_server` の `address` と、人向けの出力の `[vehicle_sil_launch] control server at <address>` の行で通知します。 |
| 起動する時点 | 照合が成功した後、registry より前です（照合で失敗した実行では起動しません）。 |
| 起動できなかった（ポートが使われているなど） | 何も起動せずに、設定のエラー（`setup`、終了コード 3）です。 |
| サーバーが扱う範囲 | そのランチャーの実行だけです。 |
| 扱うもの（ECU の変数） | Peer の一覧、値、書き込み、操作の結果、購読です。 |
| 扱うもの（仮想時間） | 一時停止、再開、ステップ実行、指定時刻まで、速度、停止です。 |
| Peer の一覧 | 設定ファイルの必須の participant は、Agent がなくても一覧にあります。 |

例は [examples/launch_control](../../examples/launch_control) にあります。

| 例 | 内容 |
|---|---|
| `write_and_read.py` | 最短の `Launch` の例です。時刻 0 の前で一時停止してスロットルを書き込み、500 ms 進めて回転数を表示します。 |
| `write_before_start.py` | Python から起動して接続し、始まる前に書いて、読み返して確認します。 |
| `pause_and_step.py` | 動いている途中で止め、時刻を指定して書き、`snapshot()` で時刻と値をまとめて読んで確認し、速度を変えて最後まで動かします。 |
| `serve_runs.py` | 常駐ランチャー（`Serve`）を 1 つ起動して `prepare()` し、独立した 2 回の実行を `RunHandle` と `run.control()` で順に動かします。 |

### 実行が終わるとき

実行が終わると（通常の終了、停止の要求、`--timeout-ms`、participant の失敗、どれでも）、ランチャーは participant を終わらせてから、結果を出力する前にサーバーを閉じます。

| 項目 | 内容 |
|---|---|
| 待っている呼び出し（`Watch`、`WaitOperation`、`WaitPaused`） | `WaitPaused` は、シミュレーションが終わるとすぐに、下の時間の呼び出しと同じく断られて終わります（`FAILED_PRECONDITION`、理由 `not-running`、シミュレーションの終わり方）。先にサーバーが閉じたときは `CANCELLED` です。`Watch` と `WaitOperation` は、サーバーを閉じる時点で終わります（`Watch` はストリームの終わり）。 |
| クライアントが接続したままのとき | ランチャーはクライアントを待たないので、終了は遅れません。 |
| シミュレーションが終わってからサーバーを閉じるまでの間 | 終わった時点の値を読めます。時間の呼び出し（`Pause`、`Resume`、`RunUntil`、`Step`、`SetSpeed`、`Stop`、それに `WaitPaused`）は、`FAILED_PRECONDITION` と理由 `not-running` で断られ、そのメッセージがシミュレーションの終わり方を言います。例: `the simulation is not running: it was aborted because participant 'Bms' failed: its process exited with code 1; step works from the start of the run until the simulation ends`。 |
| サーバーを閉じた後 | 呼び出しは `UNAVAILABLE` で失敗します。実行の終わり方は、その結果（`Launch.wait()`、`RunHandle.wait()`）で読みます。 |

### 宛先の実行

各 `ControlServer` インスタンスは、必ず空でない実行 ID（空白を含まない印字可能 ASCII、最大 128 バイト）を持ちます。中身に意味のない文字列で、等しいかどうかだけを比べます（分解しません）。`ServerOptions::run` が明示されている場合（`vehicle_sil_launch run` や `serve`）は検証のうえそのまま保持し、省略された場合は `ControlServer` 生成時に一意な非空 ID を 1 回だけ自動発行します。この ID はそのサーバーインスタンスの生存期間中は不変であり、同じアドレスでもサーバーを作り直すと別の ID になります。なお、`ControlServer` を作り直さずにプロセス内でシミュレーションだけをリセットしても自動 ID は切り替わらないため、独自 C++ アプリで実行を区別する場合は実行ごとに `ControlServer` を作り直す必要があります。

gRPC のチャネルは、そのアドレスで待ち受けているサーバーに自分でつなぎ直すので、固定のアドレスでは、前の実行のクライアントが次の実行のサーバーに届いてしまいます。そこで、クライアントは宛先の実行を名乗り、サーバーは別の実行宛ての呼び出しを断ります。

| 項目 | 内容 |
|---|---|
| クライアントが ID を知る方法 | `PingReply` の `run`（`Ping`）。現行の `ControlServer` では常に非空です。`serve` では、ランチャーのイベントにもあります（[simulation-events.md](simulation-events.md)）。 |
| 呼び出しで実行を名乗る方法 | メタデータ `vehicle-sil-run: <ID>`。Python では `Control(address, run=<ID>)`、`Control(address)`（初回 1 回の `Ping` で `PingReply.run` を固定）、`Control.for_current_run(address)`、または `run.control()` / `launch.control()` です（[Python](#python)）。CLI も `--run <ID>` または初回 1 回の `Ping` で得た `PingReply.run` を固定します。 |
| 別の実行を名乗る呼び出し | `FAILED_PRECONDITION` で断ります。trailing metadata の `vehicle-sil-reason` は `run-changed` です。呼び出しの中身は ECU にも時刻にも届きません。クライアントはサーバー交代後に別の実行を自動で選び直ししません。 |
| 旧サーバー等からの空の `PingReply.run` | Python SDK と CLI は未束縛のまま変更を送らず、エラーとして拒否します。 |
| `ServerOptions::run_required` | 明示 ID・自動発行 ID の両方に適用されます。真のとき、`Ping` 以外のすべての呼び出しに `vehicle-sil-run` が必須となり、未指定は `FAILED_PRECONDITION`（`vehicle-sil-reason`: `run-required`）で拒否されます。 |
| ランチャーの `run` / `serve --once` と常駐 `serve` | `vehicle_sil_launch run` と `serve --once` は明示 ID を付け `run_required=false`（生の gRPC 呼び出しで `vehicle-sil-run` を省いても受理）、常駐 `vehicle_sil_launch serve` は明示 ID を付け `run_required=true` です（[simulation-run.md](simulation-run.md)）。 |
| `Ping` | 実行を理由に断ることはありません。クライアントがいつでも今の実行を知れるようにするためです。 |
| 確かめる順序 | トークン（`UNAUTHENTICATED`）、ロール（`PERMISSION_DENIED`）、実行（`run-required` / `run-changed`）の順です。正しいトークンのないクライアントは実行について何も知れず、トークンのあるクライアントも `Ping` で分かること以上は知れません。 |
| 監査ログ | 各行の先頭には（明示 ID・自動発行 ID を問わず）常に `[run <ID>] ` が付きます。1 つのファイル（`--control-audit-log`）に複数の実行の行が入っても区別できます。断った呼び出しの行には、名乗った実行も書きます。 |

実行の ID は資格情報ではありません。`Ping` を呼べる人なら誰でも読めます。クライアントを自分の実行にとどめるだけです。クライアントに何ができるかは、トークンとロールが決めます（[認証](#認証)）。ある実行のクライアントを次の実行から完全に締め出すには、実行ごとに別の資格情報ファイルを使います。

### シナリオの実行中

シナリオの実行（`--scenario`）中、または動的シナリオ（`--allow-scenarios` の実行における `run_scenario`）が動作している間、クライアントは、読む、待つ、時刻を動かす、止めることができますが、変数を書けません。静的シナリオで `--after-scenario pause`（または `--request` ファイル・`serve` `intent` の `"after_scenario": "pause"`、ランチャーの feature `scenario-handover`）を指定した場合は、シナリオが成功すると同じ Run のまま一時停止して手動制御へ引き継ぎ、書き込みが解放されます。動的シナリオでは、シナリオが終わって `scenario_result` が出るまで `scenario-running`（`"variables cannot be written while a scenario is running: wait for scenario_result before writing"`）で書き込みが拒否され、完了すると自動的に解放されて自由実行へ戻ります（`handed_over` は `false` のままです）。動的シナリオの終了処理では `time_epoch` を進めず、受理済みの時間操作も置き換えないため、動的終了をまたぐ `c.sim.run_until()` や `c.sim.step()` も自分の停止を検証でき、終了前に取得した `if_time_epoch` も動的終了しか挟んでいなければ引き続き有効です（別の時間操作、次の `run_scenario` 開始、静的 `after_scenario: "pause"` の引き継ぎは従来どおり `time_epoch` を進めて失効させます）。`time_epoch` はシナリオの存続を保証しないため、シナリオの結果は `scenario_id` で対応する `scenario_result`（`wait_scenario(scenario_id)` 等）を別途確認してください。

| 呼び出し | シナリオの再生中 | `after_scenario: "pause"` の引き継ぎ後または動的 `scenario_result` 後 |
|---|---|---|
| 読む・待つ呼び出し、`Stop` | いつもどおりです。 | いつもどおりです。 |
| 書く呼び出し（`Write`、`WriteBound`、`ForgetPeer`、`StartPeer`、`StopPeer`） | `FAILED_PRECONDITION`（`vehicle-sil-reason` は `scenario-running`）で拒否します。 | 同じ Run のまま解放され（引き継ぎ時は `handed_over: true`、動的完了時は `scenario: false`）、シナリオのない実行と同じく使えます。 |
| 時刻を動かす呼び出し（`Pause`、`Resume`、`Step`、`RunUntil`、`SetSpeed`） | シナリオのない実行と同じように使えます（ランチャーの feature `scenario-time`）。シナリオの結果は変わりません。 | 引き継いだ一時停止位置から進むか、動的シナリオ完了後の自由実行のままいつもどおり使えます。 |

引き継ぎ前の書き込みの拒否は、trailing metadata の `vehicle-sil-reason`（値は `scenario-running`）で見分けます。呼び出しごとの表と保証は [scenario.md](scenario.md) の「実行中に変数を見る」にあります。

引き継ぎの規則:

- `"after_scenario": "pause"` を指定して、停止要求や中断と競合せずにシナリオが成功すると、ランチャーはシナリオ終了の controller ステップ（`over_at_ms`）でアトミックに一時停止し、同じ Run（`PingReply.run` / `RunHandle`）と ECU の状態を保ったまま、`state` イベントで `handed_over: true` と `scenario_over_at_ms` を通知し、Run が開いている間 `Write`・`WriteBound`・`ForgetPeer`・`StartPeer`・`StopPeer` を解放します。`speed: "max"` でも `Step`、`RunUntil`、`Resume` までその位置で一時停止し続けます。
- `"after_scenario": "stop"`（既定）のときや、シナリオが失敗（`scenario-failed`、`scenario-timeout`、`scenario-write`、`scenario-not-observed`）、`incomplete`（`stop_at_ms`、`Stop`、`stop`、中断、`--timeout-ms`、participant の失敗）、または停止要求との競合で終わったときは、引き継ぎは起きません（`handed_over` は `false` のまま、`Write`・`WriteBound`・`ForgetPeer`・`StartPeer`・`StopPeer` は `scenario-running` で拒否され続け、Run は終了します）。
- `start` または `stop` 手順を含む静的シナリオでは、起動・待機・停止ギャップ・失敗テイル・終了の全区間で、`Write`、`WriteBound`、`ForgetPeer`、`StartPeer`、`StopPeer` が `FAILED_PRECONDITION`（`vehicle-sil-reason: scenario-running`）で拒否され続けます。全体の `Stop` は引き続き使えます。`"after_scenario": "pause"` 引き継ぎは、`start` または `stop` 手順を含む静的シナリオとは併用できません。

シナリオは、クライアント `scenario` として書き込みます。その操作の `client` は `scenario` です（`Watch`、`GetOperation`、`WaitOperation` の `Operation.client`）。この名前は変わりません。シナリオ自身の操作（ステップごとに 1 件になりうる）が要らない watch は、`WatchRequest.operation_clients_excluded` にこの名前を入れます。この一覧のクライアントの操作は送られず、`Update.dropped` にも数えられません。空の一覧なら、操作は全部送られます。watch の初めの更新には、操作は入りません。名前は `Operation.client` と完全に一致したものだけが当たります。gRPC のクライアントの `client` は `<名前>@<接続のアドレス>` で、接続ごとに変わるので、一覧に入れて役に立つのは固定の名前だけです。いまの固定の名前は `scenario` だけです。GUI サーバーの watch は `scenario` を除きます。Python のクライアントの `Control.watch()` には一覧の引数がないので、Python の watch にはシナリオの操作も届きます。

### 外につながる実行

シミュレーションの外につながる実行（`--connect`、または有効な `role: bridge` の participant）は、`--time-policy free` で始めなければ、実時間を保ちます（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」）。

| 呼び出し | 実時間を保つ実行 |
|---|---|
| `Pause`、`Step`、`RunUntil`、1 以外の速度の `SetSpeed` | `FAILED_PRECONDITION` で拒否します。trailing metadata の `vehicle-sil-reason` は `outside-real-time` です。引数の誤り（0 のステップ、範囲外の速度）も、`INVALID_ARGUMENT` でなく、この答えになります。 |
| `Resume`、速度 1 の `SetSpeed`、`Stop` | いつもどおりです。 |
| 読む・待つ・書く呼び出し | いつもどおりです（この規則は時刻だけのものです）。 |

`--time-policy free` では、どの呼び出しもいつもどおりです。止める、ステップで進める、速度を変える最初の呼び出しの後、実行は注記 `outside-time-changed` を付けて終わります。

### 始まる前に書く（`--start-paused`）

`--control` と `--start-paused` を一緒に付けると、全員がそろった後、どの participant も時刻 0 のステップを始める前で止まり、`resume`、`step`、`run_until` のどれかを待ちます（標準入力からでも、クライアントからでもかまいません）。この間に書いた値は、各 ECU の時刻 0 のステップで反映されます（Parameter も書けます）。

```python
from vehicle_sil_control import Launch, ms

with Launch("vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
    with launch.control() as c:   # bound to launch.id and already holding at 0 ms
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(500))
        print(op.target("Engine").applied_at)    # 0 ms
```

この開始前の初期保持中、`c.write(updates=..., step=...)`（またはステップ 0 のみ実行する `until=ms(0)`）は `at` 省略・`late="apply_next"` で送信し、全宛先の受付（`queued`）確認、進行と実停止の検証、`0 ms` での全件適用（`applied`）確認までを一貫して行います。低水準 API（`c.low.submit_write(...)`、`c.low.wait(seq, until="queued")`、`c.sim.step(...)`、`c.low.wait(seq, until="done")`）を自分で組み合わせる場合も、進める前に全参加者の受付を確認してください。確認前に進めると、時刻 0 に間に合わないことがあります。`allow_scenarios=True` と `start_paused=True` を併用する場合は、動的シナリオを進行させるために `run_scenario()` の前に `c.sim.resume()` と `wait_for_event("state", phase="running")` を呼んでください（`step()` はステップ 0 の初期保持を解除するだけで、シミュレーションは一時停止のまま残ります）。

止まっている間の状態は、次のとおりです。

| 見る所 | 値 |
|---|---|
| `GetTime` | `now` は 0、`paused` は真、`running` は偽（まだ始まっていない）、`ended` は偽です。 |
| `WaitPaused` | すぐに 0 を返します。 |
| イベントの `phase` | `waiting` のままです。 |
| ランチャーの出力 | `standing still before the first step until a resume, step or run_until command ...` の行を表示します。 |

止まっている間に受け付けたコマンドの動作は、次のとおりです。

| コマンド | 動作 |
|---|---|
| `resume` | 始まります。 |
| `step`、`run_until` | 0 から進んで、その時刻で止まります。 |
| `run_until` 0 | 時刻 0 のステップを実行して、0 で止まります（`--control` なしの `--start-paused` と同じ止まり方）。 |
| 時刻を指定した `pause`（0 より後） | `run_until` と同じく進みます。 |
| `pause`（時刻なし）、`speed` | 進みません（`speed` は、進んだ後の速度になります）。 |
| 停止の要求（Ctrl+C、`stop` のコマンド、標準入力の終わり、クライアントの `Stop`） | 待つのをやめ、時刻 0 のステップを 1 つ実行してから止まります。 |

時刻を指定した `Pause` が進むのは、このステップ 0 より前の待機からだけです。シミュレーションが始まって一時停止した後は、`c.low.pause(at=T)` は再開せずに `pause_target` を設定します（どちらの状態からでも `T` まで進めて止めるには `c.sim.run_until(T)` を使います）。

止まるより前（照合や、participant がそろうのを待つ間）に受け付けたコマンドも有効です。止まるのは、止まる時点で、0 で止まることになっているときだけです。

| 止まるより前に受け付けたコマンド | 動作 |
|---|---|
| `resume` | 止まらずに始まります。 |
| `step`、`run_until` | 止まらずに 0 から進んで、その時刻で止まります（止まってから受け付けたのと同じ結果）。 |
| その後の `pause` | また止まります。 |

標準入力から来たコマンドも同じです。

止まっている時間と、タイムアウトの関係は次のとおりです。

| 設定 | 止まっている時間の扱い |
|---|---|
| なし | 止まっている時間そのものに上限はなく、停止の要求が来るまで待ちます。 |
| `start_timeout_ms` | 止まっている間は数えません。 |
| `--timeout-ms` | 止まっている時間も数えます（一時停止している時間を数えるのと同じです）。 |

- `start_timeout_ms` は、止まるまで（全員がそろい、変数を出す ECU と接続するまで）と、進んだ後（全員が最初のステップに達するまで）に、それぞれ適用されます。
- 止まるまでか進んだ後に participant が応答しなくなると、エラー `simulation-start` になります（達していない participant と状態を、メッセージに挙げます）。
- クライアントが来ないまま `--timeout-ms` が過ぎると、時刻 0 のステップを実行してから中断し、エラー `timeout` になります（メッセージに、最初のステップの前で止まっていたことを書きます）。
- 進めた後に `--timeout-ms` が過ぎたときも、メッセージに、最初のステップの前で止まっていた時間を書きます。
- 待っている間に必須の participant がいなくなると（プロセスが終わったなど）、すぐに待つのをやめて、始まらなかった実行として終わります（`ended-before-start`）。

`--control` なしの `--start-paused`（`--stdin-commands` だけ）は、時刻 0 のステップを実行してから 0 で止まります。この場合と、一時停止してから書く場合は、`at` を止まっている時刻より後にします（下の「[書き込みのルール](#書き込みのルール)」）。

### 標準入力とクライアントのコマンド

時間のコマンドは、標準入力（`--stdin-commands`）とクライアントの両方から受け付けます。どちらも同じ経路を通り、ルールも同じです（`step` は一時停止している間だけ、など）。

| クライアントの呼び出し | コマンドの名前 | 引数 |
|---|---|---|
| `Pause` | `pause` | 時刻つきなら `at_ms`（`pause_target` を更新。開始後の一時停止中に呼んでも再開しません） |
| `Resume` | `resume` | なし（予定されていた `pause_target` を消します） |
| `Step` | `step` | `ms` と `at_ms`（その step の後に止まる時刻。実際に一時停止中または開始前の初期保持中かつ未来の `pause_target > now` がないときだけ有効） |
| `RunUntil` | `run_until` | `at_ms`（一時停止中でも実行中でも `at_ms` まで進めて止めます） |
| `SetSpeed` | `speed` | 速度 |
| `Stop` | `stop` | なし |

| 項目 | ルール |
|---|---|
| 処理の順 | 1 つずつ順に処理します。 |
| 1 つのコマンドの処理 | 受け付けるかを決め、イベント `command` を出力し、時間ゲートに渡すまでを、ほかのコマンドをはさまずに行います。 |
| 有効になった順 | イベントの順です。 |
| どちらから来たか | イベントの `source` でわかります（`stdin`、`eof`、`control_server`）。 |
| 標準入力とクライアントが同時にコマンドを送った | どちらが先かは、受け取った順です。 |
| 時刻の丸め | ミリ秒に切り上げ、さらに controller のタイムステップに切り上げます（イベントの値が、実際に止まる時刻です）。 |

たとえば、クライアントの `step` と標準入力の `resume` が重なると、イベントの順で、止まるか進み続けるかが決まります。時刻コマンドは「後の呼び出しが勝つ」規則に従います。`resume` は予定されていた `pause_target` を消し、開始後の一時停止中に `at_ms` 付きの `pause` を呼ぶと再開せずに `pause_target` だけを更新し、`run_until` は現在が一時停止中か実行中かにかかわらず `at_ms` まで進めて一時停止します。

クライアントへのレスポンスは、受け付けなければ gRPC のエラーで、メッセージはイベントの `message` と同じです。

| 受け付けない理由 | 状態コード | trailing metadata の `vehicle-sil-reason` |
|---|---|---|
| 引数のエラー（範囲の外の速度、0 以下のステップ） | `INVALID_ARGUMENT` | ありません。 |
| 今はできないコマンド | `FAILED_PRECONDITION` | イベントの `reason` です（`not-paused`、`not-running`、`outside-real-time` など。[simulation-events.md](simulation-events.md) の「理由のコード」）。 |

`Stop` は、標準入力の `{"command":"stop"}` と同じです。

| 項目 | `Stop` の動作 |
|---|---|
| 1 回目と 2 回目 | 1 回目は順に止め、2 回目は待たずに participant を終わらせます。 |
| 結果 | `interrupted_by` は `"control server stop"`、`end` は `"stopped"` です。終了コードは 0、シナリオが終わる前に止めたときは 5 です（エラーがあれば 1）。 |
| 理由の文 | 監査ログの行にだけ残ります。 |
| シミュレーションが終わった後（始まらなかったときも） | ランチャーが終わりを受け取った後は、時間のコマンドと同じく拒否し（`accepted: false`、`FAILED_PRECONDITION`）、結果は変わりません。その直前のわずかな時間に来た `Stop` は受け付けますが、何も変えません。 |
| イベントの順 | 時間のコマンドと同じ順に並びます。 |

### 認証

認証が必要かは、待ち受けるアドレスで決まります。

| アドレス | 認証 |
|---|---|
| ループバック（ポート番号だけ、`localhost:<port>`、`[::1]:<port>`、数字の `127.x.y.z:<port>`、`unix:<path>`） | `--control-credentials` を付けなければ、認証はありません。 |
| ほかの PC から接続できるアドレス（`0.0.0.0:<port>` など） | TLS と認証情報が必要です（`--control-tls-cert`、`--control-tls-key`、`--control-credentials`）。 |

- 認証のないループバックには、同じ PC の誰でも接続できます。`unix:` のソケットは、ファイルの権限しだいで、同じ PC のほかの利用者も接続できます。
- ほかの PC から接続できるアドレスで、TLS か認証情報が足りなければ、引数のエラー（終了コード 4）です。

認証情報のファイルには、1 行に 1 つ、`<role> <name> <token>` を書きます。

```text
# role     name     token
viewer     guest    5e07d2...（長い乱数）
operator   tester   0f3c9a...
admin      lead     7b21e4...
```

| 項目 | ルール |
|---|---|
| `role` | `viewer`、`operator`、`admin` のどれかです。 |
| `token` | 16 文字以上の、秘密の文字列です。 |
| コメント | `#` で始まる語から行末までです。 |
| ECU | トークンを使いません。 |
| 前のバージョンの `agent` の行 | 読み込みのエラーです（メッセージのとおり、その行を消します）。 |
| 1 件もないファイル（空、コメントだけ） | 引数のエラーです（「付けたのに誰でも接続できる」を避けるため）。 |
| エラーのメッセージ | 行番号と、何が違うかだけです（行の語は、トークンかもしれないので表示しません）。 |
| トークンを引数に書く | できません（ランチャーの引数は、イベント `hello` の `arguments` や、プロセスの一覧に表示されるため）。 |

呼び出しに必要なロールは、次のとおりです（呼び出しごとの対応は[呼び出しの一覧](#呼び出しの一覧)）。

| ロール | できること |
|---|---|
| `viewer` | 読むだけです。 |
| `operator` | 時間の操作、書き込み、および個別 Peer の起動・停止（`StartPeer`、`StopPeer`）です。 |
| `admin` | 全体の `Stop`、および実時間ロック中の実行で最後の仮想 ECU を停止して Run 終了となる `StopPeer` です（`operator` は `PERMISSION_DENIED` と末尾メタデータ `vehicle-sil-reason: admin-required` で拒否されます）。 |

`--control-audit-log <file>` を付けると、誰が何を変えたかを、呼び出しごとに 1 行、先頭に `[run <ID>] ` を付けてファイルに追記します（[宛先の実行](#宛先の実行)）。書き込めなくなっても実行は続き、その行は失われます。

ECU とランチャーの間（SIL Kit）には、認証がありません。registry に参加できる者は、ECU に書き込めます。閉じたネットワークで使います。

## ECU の変数

ECU のクラス（`Ecu&` を受け取るクラス）が、コンストラクターで変数を宣言します。宣言は ECU の Control Agent（`Ecu::agent()`。ECU に 1 つ）が保持します。SIL Kit の `Peer` でも、ローカルの `Simulation()` と `LocalBench` でも、同じコードが同じように動きます。

```cpp
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        ecu.input("engine.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0});
        ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
        ecu.every(10ms, [this](vehicle_sil::SimTime) { rpm_ = 800.0 + 50.0 * throttle_; });
    }
private:
    double throttle_ = 0.0;
    double rpm_ = 800.0;
};
```

### 宣言の関数

| 関数 | 宣言するもの |
|---|---|
| `input(name, &value, options)` | 外から書き込める変数です。 |
| `input(name, get, set, options)` | 外から書き込める変数で、setter が値の保存以外もするときに使います。 |
| `input_enum(name, &value, items, options)` | 外から書き込める、列挙の変数です。 |
| `output(name, &value, options)` | 外から読むだけの変数です。 |
| `output(name, get, options)` | 外から読むだけの変数で、値を getter で返します。 |
| `output_enum(name, get, items, options)` | 外から読むだけの、列挙の変数です。 |

型は、bool、整数、実数、列挙です（`vehicle_sil::control::Value` は `std::variant<bool, std::int64_t, double>`）。値は ECU のステップのスレッドで読み書きするので、モデルにロックは不要です。

列挙の変数は、項目（`std::vector<vehicle_sil::control::EnumItem>`）の値だけを取ります。`EnumItem` は、`name`（`std::string`）と `value`（`std::int64_t`）を持ちます。C++ の型は、`enum` か、`bool` 以外の整数型です。

```cpp
enum class Gear : std::int8_t { Park, Reverse, Neutral, Drive };

class Body {
public:
    explicit Body(vehicle_sil::Ecu& ecu) {
        ecu.input_enum("body.gear", &gear_, {{"park", 0}, {"reverse", 1}, {"neutral", 2}, {"drive", 3}});
        ecu.output_enum("body.lamp", [this] { return lamp_; }, {{"off", 0}, {"on", 1}, {"blink", 2}});
    }
private:
    Gear gear_ = Gear::Park;
    std::uint8_t lamp_ = 0;
};
```

| 列挙のルール | 内容 |
|---|---|
| 項目 | 1 つ以上です。名前と値はそれぞれ重複せず、値は C++ の型に収まります。そうでなければ、宣言が `std::invalid_argument` を投げます。 |
| 書き込み | クライアントは整数の値（`PeerWrite.value`）か項目名（`PeerWrite.item`。Python の `write(updates=...)` や `low.submit_write()` では `str`、CLI の `set` では項目名をそのまま渡す）を書きます。サーバーが宛先の incarnation のスキーマで項目名を解決します。知らない項目名、項目にない値、列挙でない変数への `item` は `invalid` です。`value` と `item` を両方指定、またはどちらも未指定にすると `INVALID_ARGUMENT` になります。 |
| 読み取り | クライアントは整数の値を読みます。Python では、`Variable.items`（`peers()` から）が名前から値への対応を持ち、`Values.text(name)` が読んだ値の名前を返します。 |

| C++ の型 | 変数の型（`ValueType`） | `input()` / `output()` | `input_enum()` / `output_enum()` | 補足 |
|---|---|---|---|---|
| `bool` | `bool`（`Bool`） | 対応 | コンパイルエラー（`static_assert`） | — |
| 符号付き整数（`std::int8_t` .. `std::int64_t`、`int` など） | `integer`（`Integer`） / `enum`（`Enum`） | 対応（`Integer`） | 対応（`Enum`） | `std::int64_t` として保持し、書き込みは C++ の型の範囲と `min` / `max` で確認します。 |
| 32 ビットまでの符号なし整数（`std::uint8_t`、`std::uint16_t`、`std::uint32_t`） | `integer`（`Integer`） / `enum`（`Enum`） | 対応（`Integer`） | 対応（`Enum`） | 範囲は `0`..その型の最大値で、`std::int64_t` として保持します。 |
| 64 ビットの符号なし整数（`std::uint64_t`） | `integer`（`Integer`） | `input()`: **コンパイルエラー（`static_assert`）**<br>`output()`（`min`/`max` なし）: 対応（飽和） | `input_enum()`: **コンパイルエラー（`static_assert`）**<br>`output_enum()`: **実行時に `std::invalid_argument`** | 制御の値は `std::int64_t` で運ぶため `uint64_t` の全範囲を表せず、書き込める入力や列挙の値には `std::int64_t` を使います。`min`/`max` なしの `output()` だけは登録でき、読み出し時に `INT64_MAX` を超える値を `INT64_MAX` に飽和させます（`min`/`max` 指定の `output()` や `output_enum()` は範囲検査で `std::invalid_argument` になります）。 |
| 浮動小数点数（`float`、`double`、`long double`） | `real`（`Real`） | 対応 | コンパイルエラー（`static_assert`） | 読み出し時は `static_cast<double>(v)` で `double` に変換し（丸め・飽和はしません）、書き込みは有限な `float` または `double` の範囲（`real_max`）と `min`/`max` で拒否判定します（クランプしません）。 |
| `enum` 型 | `enum`（`Enum`） | コンパイルエラー（`static_assert`） | `input_enum()`: 対応（64 ビット符号なしの基底型を除く）<br>`output_enum()`: 対応（64 ビット符号なしの基底型は実行時に例外） | 値は `std::int64_t` で運びます。通常の `input()` / `output()` が受け付けるのは `bool`、整数、浮動小数点数だけです。 |
| そのほかの型（`std::string`、構造体、ポインター） | — | コンパイルエラー（`static_assert`） | コンパイルエラー（`static_assert`） | `bool`、整数、浮動小数点数、`enum` だけに対応しています。 |

| `VariableOptions` のメンバー | 意味 |
|---|---|
| `unit` | 単位です。 |
| `min`、`max` | 範囲です。 |
| `step` | 値の刻み幅です。 |
| `description` | 説明です。 |
| `parameter` | 真にすると、最初のステップの前だけ書ける変数（Parameter）になります。 |
| `availability` | 設定すると、変数が使われているかを報告する変数になり、この値が最初の状態です（ふつうは `Availability::Unknown`）。下の「変数の利用状態」を参照してください。 |

| 宣言のルール | 内容 |
|---|---|
| 宣言できる時点 | 実行の前（ECU の組み立ての中）だけです。 |
| 開始後の宣言 | `std::logic_error` です（メッセージに ECU の名前があります）。 |
| 同じ ECU での同じ名前 | `std::invalid_argument` です（メッセージに ECU の名前があります）。 |
| ポインターと関数が指すもの | ECU が持つもの（`Simulation::add()` が作るクラス、`emplace()` したオブジェクト）にします。 |
| 破棄の順 | ECU は Agent を、ネットワークの後、`emplace()` したオブジェクトの前に破棄します。 |

### Agent の設定（`set_agent_options()`）

`set_agent_options(vehicle_sil::control::AgentOptions)` で、ECU の Control Agent の読み出し周期と有界キューの大きさを設定します。呼べるのは、最初の `input()`、`output()`、`agent()` より前だけです。その後に呼ぶと `std::logic_error`、不正な値を渡すとその場で `std::invalid_argument` になります（メッセージに ECU の名前があります）。

| `AgentOptions` のメンバー | 既定値 | 制約 | 意味 |
|---|---|---|---|
| `max_pending` | `256` | `> 0` | 処理中のコマンドの最大数（送信済みで `drain_results()` で回収前のもの）と、コマンド・結果キューの容量。 |
| `max_events` | `1024` | `> 0` | `Agent::log()` のイベントキューの容量。これを超えたイベントは捨てられ、`AgentStats::events_dropped` に数えられます。 |
| `sample_period` | `10ms` | `>= 0` | `0`、`sample_period`、`2 * sample_period`、… 以後の最初のステップで変数を読み出します。`0ms`（`SimDuration::zero()`）で毎ステップ読み出します。 |

```cpp
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        ecu.set_agent_options({
            .max_pending = 512,
            .max_events = 2048,
            .sample_period = 20ms,   // or 0ms to sample every step
        });
        ecu.input("engine.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0});
        ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
    }
private:
    double throttle_ = 0.0;
    double rpm_ = 800.0;
};
```

`vehicle_sil_launch` がシナリオを実行するときは（`samples: as_sent` でない限り）シナリオが変数を読み取る `ecu_main()` の ECU に `--sample-every-step` を渡し、内部で `ecu.sample_every_step()` が呼ばれて、ほかの `AgentOptions` の設定を保ったまま `sample_period` だけが `0` に上書きされます。

どの ECU にも Agent があります。変数を宣言しなくても、どの ECU にもある入力 `ecu.connected` を持つためです。そのため、変数を宣言しない ECU でも、ステップごとに Agent の処理（書き込みの反映と、`sample_period` ごとの値の読み出し）が動きます。`ecu_main` の ECU は、`sample_period` ごと（既定 10 ms）に値のメッセージを 1 通送信します。`Peer` では、監視の出力（`PeerOptions::monitor`）も付きます。

### 書き込みが反映される時点

外からの書き込みは、指定した仮想時間以後の最初のステップで、アプリケーションの処理の前に反映されます。そのステップの J1939 の受信処理やコンポーネントのタイマーは反映より前に動くので、それらが新しい値を使うのは次のステップからです。値は、アプリケーションと LIN の処理の後に読み出します。SIL Kit とローカルで同じ時点です。

書き込みは、いまの値と比べません。同じ値の書き込みも 1 つずつ反映し、そのたびに setter を呼びます（同じステップに 2 つあれば、(時刻、`seq`) の順に 2 回）。そのため、「押すたびに 1 回」のような入力は、いつも false と読める getter と、呼ばれた回数を数える setter で書けます。

1 つの ECU へのいくつもの書き込みをまとめたコマンド（シナリオの、同じ participant の変数をいくつも書く 1 つの `set`。または 1 回の `Write`）は、「全部か無か」ではありません。

| 書き込みが失敗する時点 | 反映されるもの |
|---|---|
| Agent がコマンドを受け取ったときの確認（名前、型、範囲、書き込めるか）で失敗: `invalid` | そのコマンドの書き込みは、どれも反映されません。 |
| ECU のステップで setter が例外を投げた: `rejected` | コマンドの中でそれより前の書き込みは、もう反映されていて、そのまま残ります。その書き込みと後ろの書き込みは反映されません。 |
| コマンドの完了前にシミュレーションが終わった: `cancelled` | 中断前に何も実行されていなければ `applied_writes` は `0`、先頭から反映済みの数がわかっていればその数、不明なとき（たとえば事前ステップ書き込みがすでに実行された混在コマンドの中断）は空です。 |

ECU ごとの結果は、どの書き込みが反映されたかを返します。ECU の書き込みは、リクエストのうちその ECU への書き込みを、書いた順に 0 から数えたものです。

| 項目（gRPC の `TargetResult`、Python の `Target`） | 意味 |
|---|---|
| `applied_writes` | 先頭から数えて、反映された書き込みの数。`applied` は全部、`rejected` は setter が例外を投げた書き込みの位置、`cancelled` は ECU の報告値（未実行なら `0`、既知なら `n` 未満の先頭数、不明なら空）、`invalid`、`late`、`busy` は 0。 |
| `failed_write` | `reason` が言っている書き込みの位置。確認で失敗した書き込み（`invalid`）か、setter が例外を投げた書き込み（`rejected`）。`cancelled` を含むその他の状態では空。 |

わからないときは空です（gRPC では設定なし、Python では `None`）。書き込みが確定する前、`unknown` のとき、`control.proto` の `TargetResult` のコメントに挙げた場合です。どの書き込みが反映されたかは、`reason` ではなく、この 2 つで判断します（`reason` は人が読むための文です）。setter は取り消せないので、Agent は前の書き込みを元に戻しません。いくつかの値を「全部か無か」で反映したいときは、1 つの setter でまとめて確かめるか、ECU の側で使う前に確かめます。

| 書き込む方法 | ECU が受け取る数 |
|---|---|
| シナリオの `set`、Control API の `Write`、`agent().submit()` | 書いた数だけです。 |
| GUI のコンポーネント（`client.variables.bind`） | 速く続けた書き込みは、数が減ります（[gui.md](gui.md)）。 |

GUI のコンポーネントは、サーバーが前の書き込みを受け取るまでの間に来た値を、最後の 1 つにまとめます。

### 変数の利用状態

どの入出力を使うかを実行中に決める ECU（たとえば最初の数ステップで読む設定で決めるもの）は、変数ごとにそれを知らせられます。画面は使わない変数を灰色にできます。利用状態は情報だけです。書き込み、読み取り、標本、シナリオは見ません。`Inactive` の変数への書き込みも、ほかと同じく検査して反映します。

| 状態（`vehicle_sil::control::Availability`） | 意味 |
|---|---|
| `Unknown` | アプリケーションがまだ決めていない。 |
| `Active` | 使っている。利用状態を報告しない変数は、すべて `Active` とみなします。 |
| `Inactive` | ECU の今の構成では使っていない。 |

| 決まり | 内容 |
|---|---|
| 報告する変数 | `VariableOptions::availability` を付けて宣言した変数です。この値が最初の状態です。どの変数が報告するかは宣言で決まり、実行中は変わりません。`features` に `"describe-availability"` を持つ `ecu_main` 実行ファイルの `--describe`（および `check --json` / `check_config()`）は、これらの変数に初期状態を書かずに `"reports_availability": true` を付けます。 |
| 状態を変える | ECU のステップ（`on_step()`、`every()`、`at()`、ハンドラー）から `ecu.set_availability(name, state)` を呼びます。同じ状態をもう一度渡しても何も起きません。 |
| エラー | ECU が宣言していない名前、`availability` なしで宣言した変数、vehicle-sil がどの ECU にも足す変数（`ecu.connected`、監視の出力）は `std::invalid_argument` です。組み立ての間（実行の前）は `std::logic_error` です。最初の状態は宣言で渡してください。 |
| 状態の行き先 | 変わったときと、シミュレーション時間の 1 秒ごとに、Control Server へ送ります（後からつながったサーバーにも届きます）。Hub の購読は、頼んだとき（`SubscriptionOptions::availability`）だけ受け取ります。gRPC のサービスは下のように渡し、GUI サーバーは画面へ渡します（[gui/protocol](../../gui/protocol/README.ja.md#ecu-の変数) の「ECU の変数」）。標準のブラウザー GUI は、使っていない変数を薄く表示し、その旨を示します（[gui-screens.md](gui-screens.md#コンポーネントに共通の動作) の「コンポーネントに共通の動作」）。 |
| 古い vehicle-sil で作った ECU | 何も報告しません。変数はすべて `Active` とみなします。check が注記します（`control-link-revision`）。 |

```cpp
ecu.input("io.relay", &relay_, {.availability = vehicle_sil::control::Availability::Unknown});
ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime) {
    if (config_read_) {
        ecu.set_availability("io.relay", relay_fitted_ ? vehicle_sil::control::Availability::Active
                                                       : vehicle_sil::control::Availability::Inactive);
    }
});
```

gRPC では、`ListPeers` と `Watch` の `PeerInfo` の `VariableInfo.availability` が宣言です。報告しない変数は `AVAILABILITY_UNSPECIFIED`、報告する変数は最初の状態です。`Watch` に `availability = true` を付けると、報告する変数のある参加者ごとに `PeerAvailability`（`Update` の `availability`）を送ります。`schema` の順で全変数の状態を持ち、報告しない変数は `AVAILABILITY_ACTIVE` です。`PeerInfo` の後に、最初の更新（`initial_done` の前）として、その後は状態が変わったときに届きます。新しい incarnation は宣言の状態から始まります。同じ incarnation の `PeerInfo` がまた届いても（つなぎ直し、SIL Kit の状態の変化）状態は戻らないので、別の incarnation が来るまで状態を持ち続け、今の incarnation と違う `PeerAvailability` は捨てます。購読は参加者ごとに最新だけを持つので、途中の変化を落とすことがあります。`peers` で絞れ、頼まない購読には届きません。利用状態は情報だけで、`Write`、`GetValues`、`GetSnapshot`、`Watch` の値は変わりません。Python の client は頼みません。

### 起動確認カタログ（`StartCatalog`、`connection_id`）

`initial-control-v1` feature を広告するビルドでは、`ListPeers` と `Watch` の `PeerInfo.connection_id` に、エージェント接続時に Hub が採番する非零の接続 ID が入ります（`has_agent` が `false` の SIL Kit 仮行は `0`）。同じ incarnation の再接続でも、再接続ごとに新しい非零の `connection_id` が付与されます。

`PeerInfo` は `ListPeers` と `Watch` の双方で（Python SDK では `Peer.first_step` / `Peer.first_step_origin` として）、incarnation の初回ステップ起点情報も公開します。

- `optional sint64 first_step_ns`（`Peer.first_step: Optional[SimTime]`）: `sequence == 1` の初回サンプル到着時に Hub が 1 回だけ確定する実初回ステップの仮想時刻です（実観測 `0 ns` も明示的に存在付きで送られます）。切断・同世代再接続で維持され、新しい incarnation ではクリアされます。未観測時および `has_agent == false` の仮行では省略されます。初回確定だけを理由に追加の `Watch` `PeerInfo` 通知は発火せず、確定値は `ListPeers` および既存の `Watch` `PeerInfo` 配信（初期スナップショット・切断・再接続など）に載って届きます。
- `FirstStepOrigin first_step_origin`（`Peer.first_step_origin: Literal["unspecified", "zero", "unknown"]`）: `first_step_ns` 未観測時の起点ポリシーです。開始時 Peer 向けの `FIRST_STEP_ORIGIN_ZERO`（`"zero"`、未観測時は仮想時刻 `0` 起点）、途中参加・実行中再起動世代向けの `FIRST_STEP_ORIGIN_UNKNOWN`（`"unknown"`、未観測時に `0` と仮定しない。タイムラインでは `peer_generations[].first_step_ms` は観測された `sequence == 1` のみを記録し、未観測時は `null` のままとなります）、および `has_agent == false` 仮行や旧サーバー向けの `FIRST_STEP_ORIGIN_UNSPECIFIED`（`"unspecified"`）があります。実観測 `first_step_ns` は常に `first_step_origin` より優先されます。

`WatchRequest.start_catalog = true` を指定した `Watch` は、Runner の起動ウィンドウが期待制御エージェントを確定した時点（初期保持または Step 0 の前）で、凍結済みの `StartCatalog`（`Update.initial`）を最大 1 回受け取ります。`start_catalog = false` の呼び出し元には `Update.initial` は届きません。各 `StartCatalog.Row` は、確認済みの非零 `connection`（`reason = ""`）または `connection = 0` と正規の失敗理由（`missing`、`not-confirmed`、`incompatible`、`ended`、`cancelled`、`catalog-invalid`）を持ちます。期待対象が空のときは、空の `rows` を持つ `StartCatalog` メッセージ自体が存在する形で届きます。確定後に購読を開始したオプトイン `Watch` も、初回配信の一部として同じ凍結済み `StartCatalog` を 1 回受け取ります。

### ECU からのイベント（`log()`）

`ecu.log(level, text)`（`Ecu::log(control::EventLevel, std::string_view)`）は、ECU の今のステップの時刻を付けてイベントを記録します。ECU のステップの中（`on_step()`、`every()`、`at()`、ハンドラー）から呼びます。

```cpp
ecu.every(100ms, [this, &ecu](vehicle_sil::SimTime) {
    if (rpm_ > 6000.0) {
        ecu.log(vehicle_sil::control::EventLevel::Warning, "engine speed above 6000 rpm");
    }
});
```

| `vehicle_sil::control::EventLevel` | gRPC の `EventLevel` | Python の `EventInfo.level` |
|---|---|---|
| `Info` | `EVENT_LEVEL_INFO` | `"info"` |
| `Warning` | `EVENT_LEVEL_WARNING` | `"warning"` |
| `Error` | `EVENT_LEVEL_ERROR` | `"error"` |

| 項目 | 内容 |
|---|---|
| イベントの行き先 | Control のつながりでランチャーに届きます。`Watch` が送り（Python では `watch()` が `peer`、`time`、`level`、`text` を持つ `EventInfo` を返します）、`--record-events` でタイムラインに記録されます（[timeline.md](timeline.md#仮想時刻付き-ecu-イベントevents) の「仮想時刻付き ECU イベント（`events[]`）」）。 |
| キュー | ECU の中で待てるのは `AgentOptions::max_events` 個までです。それを超えた分は捨てて数えます（[Agent の設定](#agent-の設定set_agent_options)）。 |
| 標準出力と標準エラー | 実時間の時刻しか持たず、イベントではありません。 |

### 接続のしかた

| ECU の作り方 | Control Server との接続 |
|---|---|
| `ecu_main` の ECU | 自動で接続します。 |
| 自分で書いた `Peer` | `AgentTransport` を作って接続します（下の文）。 |
| ローカル（`Simulation()`、`LocalBench`）の ECU | 接続しません（同じプロセスから `agent()` で読み書きします）。 |

ランチャーの Control Server に接続するのは、SIL Kit の participant の ECU だけです。自分で書いた `Peer` は、ECU が変数を宣言した後、`start()` の前に `vehicle_sil::control_silkit::AgentTransport transport(peer.agent(), peer.runtime());` を作って接続します（`peer.stop()` の後、`Peer` より先に破棄します）。

同じプロセスからは、`ecu.agent().submit()` で書き込み、`latest()` で読めます。`Simulation::add<App>()` で追加した ECU の Agent は、`sim.ecu(name).agent()` で取得できます（例: `examples/vehicle`）。

## 呼び出しの一覧

gRPC の呼び出しと、Python のクライアント（`Control` のメソッド。`sim.` は実停止まで待つ `Control.sim`、`low.` は単発受付・照会・受動待機の `Control.low`）、CLI のコマンド、必要なロールの対応です。

| gRPC | すること | Python | CLI | ロール |
|---|---|---|---|---|
| `Ping` | サーバーのバージョン（`server_version`）、サーバーを作った vehicle-sil のリリース（`vehicle_sil`）、サーバーの非空の実行 ID（`run`）、および機能トークン（`features`: `"bound-write-v1"`、個別 Peer 制御有効時は `"peer-control-v1"`）を返します。 | `ping()`（`server_version` を返す）、`current_run()`（`run` を返す） | なし | `viewer` |
| `ListPeers` | Peer と変数の一覧を読みます。 | `peers()`、`peer()` | `peers`、`show` | `viewer` |
| `GetValues` | 1 つの Peer の最後の値を読みます。 | `values()` | `show` | `viewer` |
| `GetSnapshot` | 時刻と値をまとめて読みます。 | `snapshot()` | `snapshot` | `viewer` |
| `Watch` | 値、イベント、操作などを購読します。 | `watch()` | `watch` | `viewer` |
| `GetTime` | 時間の状態を読みます。 | `sim.time()` | `time` | `viewer` |
| `WaitPaused` | 止まっている状態を待ちます（受動待機。`sim.step()`・`sim.run_until()`・`sim.pause()` は内部で使用）。 | `low.wait_paused()` | `pause --wait`、`step`、`run-until` | `viewer` |
| `GetOperation` | 書き込みの現在の状態を読みます。 | `low.operation()` | `operation` | `viewer` |
| `WaitOperation` | 書き込みの受付／確定結果を待ちます。 | `low.wait()`（および `write()`） | `set`（`--wait`） | `viewer` |
| `GetCanSummary` | ライブ CAN リングバッファの保持状況とネットワーク別の破棄統計を読みます（`--record-can` がオフのときは `retention.available=false`）。 | `can_summary()` | `can --summary`（オフラインは `timeline can --summary`） | `viewer` |
| `QueryCanFrames` | ライブ CAN リングバッファから条件付き・`frame_seq` カーソルページングで生 CAN ワイヤーフレームを照会します（返却 `items` は常に `seq` 昇順。`limit` 最大 2000、`scan_limit_chunks` 最大 256）。 | `query_can_frames()` | `can`（オフラインは `timeline can`） | `viewer` |
| `GetCanBuckets` | 条件に一致するライブ CAN フレーム件数を等幅の時間バケットに集計します（`bucket_count` 最大 500、`scan_limit_chunks` 最大 256）。 | `can_buckets()` | `can --buckets`（オフラインは `timeline can --buckets`） | `viewer` |
| `GetCanLatest` | ライブ CAN リングバッファ全体で `(network, extended, id)` ごとの最新 CAN フレームを初出順に集計します（`max_keys` `1..65536`、既定 `4096`）。 | `can_latest()` | `can --latest`（オフラインは `vehicle_sil_launch can-log latest`） | `viewer` |
| `QueryCanJ1939Messages` | ライブ CAN リングバッファから再構成済み J1939 メッセージ（シングルフレーム・BAM・RTS/CTS を 1 メッセージ = 1 行）をオリジナルペイロード PGN と複合 `(at_ns, first_seq)` カーソルで照会します（`limit` 最大 2000、`scan_limit_chunks` 最大 256）。 | `query_can_j1939_messages()` | `j1939`（オフラインは `timeline j1939`） | `viewer` |
| `GetCanJ1939MessageDetail` | 正準の 1 始まり `first_seq` に対する完全な再構成ペイロード（`complete` 時 1〜1785 バイト）と時系列の構成生フレームを取得します（`evicted` / `partial_frames_evicted` 報告付き）。 | `get_can_j1939_message_detail()` | `j1939 --detail`（オフラインは `timeline j1939 --detail`） | `viewer` |
| `Write` | 変数に書き込みます。 | `write()`（通常の全件適用検証）、`low.submit_write()`（受付送信のみ）、`low.submit_write_receipt()`（宛先別の即時受付結果付き送信） | `set` | `operator` |
| `WriteBound` | `Write` と同じ `WriteRequest`/`WriteReply` メッセージを使い、`WriteRequest.targets`（`peer`、`connection_id`、`incarnation`）で対象を束縛して書き込みます（`PingReply.features` の `"bound-write-v1"` で通知され、非対応の古いサーバーでは `UNIMPLEMENTED` で失敗します）。 | `write()`、`low.submit_write()`、`low.submit_write_receipt()` | `set` | `operator` |
| `ForgetPeer` | 切断された Peer を消します。 | `forget_peer()` | `forget` | `operator` |
| `PreparePeer` | 選択した定義を --describe で確認し、各ポートの候補と一度だけ使える selection_id を返します。StartPeer.local_definition にはこの ID と全ポートの割当が必要です。 | — | — | GUI の operator（local-peer-prepare-v1） |
| `StartPeer` | 定義済みの待機中または停止済み Peer を実行中に起動します（1 回限りの `initial_inputs` 指定可。`PingReply.features` に `"peer-control-v1"` があるときに有効）。 | `start_peer()` | なし | `operator` |
| `StopPeer` | `WriteTarget`（`peer`、`connection_id`、任意の `incarnation`）で束縛した稼働中 Peer 1 台を停止し、完了後に返します（強制終了時は `forced` が真）。 | `stop_peer()`、`PeerHandle.stop()` | なし | `operator`（実時間ロック中に最後の仮想 ECU を停止して Run 終了となる場合は `admin`） |
| `Pause` | 即時一時停止、または `at` での停止予約を行います（開始後の一時停止中は再開しません）。 | `sim.pause()`（即時停止＋実停止確認）、`low.pause(at=...)`（受付／予約のみ） | `pause`（`--at-ms`、`--wait`） | `operator` |
| `Resume` | 再開します（予定されていた `pause_target` も消します）。 | `sim.resume()` | `resume` | `operator` |
| `Step` | 指定した時間だけ進めて止めます（実際に一時停止中または初期保持中かつ未来の `pause_target > now` がないときのみ）。 | `sim.step()`（進行＋実停止確認） | `step` | `operator` |
| `RunUntil` | 指定した時刻まで進めて止めます（一時停止中・実行中のどちらでも可）。 | `sim.run_until()`（進行＋実停止確認） | `run-until` | `operator` |
| `SetSpeed` | 速度を変えます。 | `sim.set_speed()` | `speed` | `operator` |
| `Stop` | シミュレーションを止めます。 | `sim.stop()` | `stop` | `admin` |

### 仮想 CAN への診断器の追加

指定された GUI Operator として実行中の Run を指定して Ping し、local-peer-prepare-v1 と
local-peer-start-v1 の両方を確認します。許可された定義ファイルを選び、正規化したパスと
SHA-256 を確認してから PreparePeer を呼び出します。準備では実行体の説明を取得しますが、
バスや参加枠を確保しません。候補が一つでも、全ポートについて接続先を明示します。
StartPeer の local_definition に選択 ID、割当、診断器名、パスと SHA-256 を渡し、
登録済み参加者の指定欄は空にします。同じ元定義を再度準備すると、前の選択は無効になります。

参加が成立した後は、同じ Run で再追加するたびに元の保存版を選び直します。ファイルが
変更・削除されても、実行体、作業ディレクトリ、ポートの選択と占有は再確認します。
起動の応答を失ったときは自動再送しません。指定された Operator は Ping の
accepted_local_definitions（control.proto 参照）と照合して、送信した定義が保存されたかを
確認できます。現在の接続状態は別に確認し、停止するときは現在の世代と接続 ID を指定します。

`StartPeer` と `StopPeer` の注意（外部 CAN 接続時の対象範囲の全体は [実行中の SIL ECU の途中起動・交換](simulation-connect.md#実行中の-sil-ecu-の途中起動交換)）:

- **外部送信と自動再送禁止**: `StartPeer` の前に外部へ送信できる状態を整えてください。操作を開始すると、完了が返る前に ECU から外部へ送信されることがあります。起動失敗やタイムアウト時にも、既に送信された信号は取り消せません。`StartPeer` は自動再送せず、対象の Run、ECU の名前・世代・状態、回収結果（`peer-start-reap-unconfirmed` 中は再使用拒否）、接続先での受信や動作を確認してください。
- **待機スロットと参加後の動作**: 待機は起動時期の指定です。待機から起動した診断器（SIL Kit 上の診断 ECU）を含むすべての SIL ECU は、参加成立後に異常終了すると Run 全体が停止します。同期に参加した後の長い初期化は既存 ECU とほかのバスの通信も遅らせるため、重い準備は接続前に終え、必要に応じて初期起動を選んでください。
- **実時間固定の実行と配線設計の責任**: 実時間固定の実行で最後の仮想 ECU を `StopPeer` で停止すると、個別操作と動的シナリオの新規受付を閉じて Run を終了します（`admin` ロールが必要で、`operator` は `admin-required` で拒否されます）。純 SIL 実行では 0 台の一時停止と再参加を維持します。特殊な配線、物理バスの共有、機器間の転送設計の妥当性は利用者の責任です。異なるチャンネル番号や警告が出ていないことだけでは、配線や転送経路にループがないことは保証されません。

## Python

ビルド済みのツールのアーカイブ（`vehicle-sil-tools-*`。たとえばテンプレートから作ったプロジェクト）では、クライアントのパッケージと生成済みの gRPC のスタブが `<tools>/python` にあります。インストールも生成も要りません。`PYTHONPATH` を設定し、uv でスクリプトを実行します（各引数の意味は [howto/first-ecu.md](howto/first-ecu.md#手順-7-python-から変数を読み書きする) の「手順 7: Python から変数を読み書きする」）。

```sh
T=tools/vehicle-sil-tools-<version>-linux-x86_64     # ツールのディレクトリ
PYTHONPATH=$T/python uv run --no-project --no-build --python '>=3.11,<3.15' \
    --with-requirements $T/python/requirements-control.txt python script.py
PYTHONPATH=$T/python python -S script.py              # Launch と Serve だけなら、パッケージは要らない
```

リポジトリをチェックアウトして使うときは、代わりにパッケージを入れ、スタブを生成します。

```sh
uv sync                                         # .venv に vehicle-sil-control（編集可能）、grpcio、grpcio-tools、protobuf を入れる
source .venv/bin/activate                       # または、各コマンドの前に uv run を付ける
python -m vehicle_sil_control.generate          # スタブを python/vehicle_sil_control/_generated に作る
```

リポジトリのチェックアウトが読み取り専用の場合は、書き込み可能なディレクトリへ `uv run python -m vehicle_sil_control.generate --out <dir>` でスタブを生成し（`.venv` 未作成時は `UV_PROJECT_ENVIRONMENT=<venv-dir>` も指定）、`VEHICLE_SIL_CONTROL_STUBS` でその場所を指定します（`export VEHICLE_SIL_CONTROL_STUBS=<dir>`）。

| 項目 | 内容 |
|---|---|
| Python のバージョン | 3.11 以上です。 |
| バージョンと依存の指定 | `python/pyproject.toml`（`dependencies = []`、`python -S` でも動作し、`gui/server` と純粋な Events v4 プロトコル定数・NDJSON コマンド構築の `protocol.py` と遅延 gRPC ヘルパー `grpc_helpers.py` を共有します）、リポジトリのルートの `pyproject.toml`（`uv sync`、または Control API のみなら `uv sync --only-group control`）と `uv.lock` です（[build.md](build.md) の「Python（uv）」）。ビルド済みのツールでは、`Control` に要るパッケージの版を `<tools>/python/requirements-control.txt` が固定しています。 |
| 標準ライブラリのみ vs ネイティブ `.canlog` vs gRPC | `SimTime`、`ms`、`ns`、`s`、`check_config`、`CheckResult`、`Launch`、`Serve`、`RunHandle`、`LaunchError`、`ServeError`、`control_address`、`decode_j1939_id`、`vehicle_sil_control.can_log.can_log_path_for`（`from vehicle_sil_control.can_log import can_log_path_for`。パッケージルートからは再エクスポートされません）、`vehicle_sil_control.can_log.assess_can_log_scope_loss`、`dbc_to_codec_json`、JSON のみ／旧インラインの `Timeline` と `diff_timelines`、`vehicle_sil_control.can_export` の import、および `--help` は Python 標準ライブラリだけを使い（`python -S` 対応）、gRPC もネイティブ共有ライブラリも不要です。バイナリ `.canlog` およびランタイムコーデック操作（`CanLogReader`、`diff_can_logs()`、`export_can_log()`、`iter_can_frames()`、`CanCodecRegistry`、`can_log` を宣言するタイムラインへの `Timeline` 照会、`.canlog` への `timeline can` / `timeline j1939` / `timeline export`、および `.dbc`/`.json` の `--codec`）も gRPC 不要（`python -S` 対応）で、実行時に `vehicle_sil_can_log_c` を `ctypes` で遅延読込します（探索順: `VEHICLE_SIL_CAN_LOG_LIB`、同梱 `_native/`、`build/can-log-c/`、`build/*/libs/can_log/`。ソースチェックアウトでは `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` で単体ビルドできます）。`.yaml`/`.yml` コーデック（`yaml_to_codec_json` / `--codec *.yaml`）は実行時に PyYAML を遅延読込します（`python/pyproject.toml` では `[yaml]` optional extra、配布ツールの `requirements-control.txt` にはピン留めして含まれます。素のオフライン `python -S` 経路は標準ライブラリのみのままです）。`Control`、`Control.for_current_run()`、`launch.control()`、`run.control()`、`PeerHandle`、`StopPeerResult`、`WriteReceipt`、`WriteError`、`Sample`、`StepUntilResult` とライブ gRPC CLI コマンド（`can`、`j1939`、`peers`、`snapshot` 等）は実行時に `grpcio`、`protobuf`、生成されたスタブを遅延読込します（別の場所に出すときは `generate --out DIR` と `VEHICLE_SIL_CONTROL_STUBS=DIR` を使います）。 |
| `.venv` の外・`uv sync` なしの場合 | `python -m vehicle_sil_control.generate` やスクリプトを実行する前に `export PYTHONPATH=$PWD/python` を設定し、`pip install grpcio grpcio-tools protobuf` でインストールします。 |
| uv を使わない場合（MSYS2 UCRT64） | `export PYTHONPATH=$PWD/python` を設定し、`pacman -S mingw-w64-ucrt-x86_64-python-grpcio mingw-w64-ucrt-x86_64-python-grpcio-tools` でインストールします。 |

`Launch` と `Serve` の使い分け:

| ヘルパー | ランチャーのモード | 選ぶとき |
|---|---|---|
| `Launch` | `vehicle_sil_launch serve --once` | 1 回だけ実行するとき、または `VEHICLE_SIL_TRACE`、固定の `registry_uri`、`manual` の participant を使うとき（`--once` でのみ許可されます）。 |
| `Serve` / `RunHandle` | `vehicle_sil_launch serve`（または `once=True`） | 1 つの設定ファイルでランチャーを起動し直さずに複数のシミュレーションを順に実行するとき、実行前に `prepare()` / `status()` を使いたいとき、実行ごとの `RunHandle`（`run.id`、`run.control()`、確定済み `status`、`launcher_ends`）が必要なとき。 |

### ランチャーを起動する（`Launch`）

ランチャーは、`Launch` で 1 回実行の子プロセスとして起動できます。内部では `Serve(..., once=True, control=True)` と `RunHandle` に委譲し、`vehicle_sil_launch serve --once --control <address>` を起動して（既定で Control Server が有効になり `address="0"` を使います。`Serve` と異なり `control=` 引数はありません）最初の `{"command":"run", ...}` を標準入力に送り、Events v4（`vehicle_sil_events: 4`）ストリームを別のスレッドで読みます（標準ライブラリだけで、gRPC は不要です）。

```python
from vehicle_sil_control import Launch, ms

with Launch("build/linux-gcc-release/tools/launch/vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
    with launch.control() as c:          # 起動準備済み・launch.id に固定済み・0 ms で初期停止済み
        ...
    launch.stop()                        # 実行を止めて終了回収まで検証（with を抜けるときも実行中なら停止）
    print(launch.wait()["result"])       # run --json と同じ結果
```

`Launch(launcher, config, *, address="0", credentials=None, tls_cert=None, tls_key=None, audit_log=None, log_dir=None, timeout_ms=None, describe_timeout_ms=None, participant_start_timeout_ms=None, participant_stop_timeout_ms=None, events_stall_ms=None, request=None, intent=None, variant=None, params=None, scenario=None, case=None, disable=(), enable=(), manual=(), connect=None, time_policy=None, speed=None, start_paused=None, strict=None, stop_at=None, stop_at_ms=None, late_tolerance_ms=None, after_scenario=None, allow_scenarios=None, samples=None, record=(), record_after_fail_ms=None, record_events=None, record_can=None, can_max_bytes=None, timeline=None, peer=None, initial_inputs=None, arguments=(), cwd=None, stderr=None, keep_logs=True)` の `config` より後の引数はすべてキーワード専用です。ホスト設定のキーワード引数は `Serve(...)` と同じで、実行ごとのキーワード引数は `Serve.start(...)` と同じです。`request`、`intent`、実行ごとのキーワード引数（`variant`、`params`、`scenario`、`case`、`disable`、`enable`、`manual`、`connect`、`time_policy`、`speed`、`start_paused`、`strict`、`stop_at`、`stop_at_ms`、`late_tolerance_ms`、`after_scenario`、`allow_scenarios`、`samples`、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`）は最大 1 つだけ渡せ、`timeline`・`peer`・`initial_inputs` は併用できます。`peer` を指定すると `serve` の `run` コマンドにより Run ID の手入力なしで初回単体 Peer（純 SIL）実行を開始します（`launch.control()` が `launch.id` へ自動固定し、`launch.control()` を呼ぶまで標準ライブラリのみ・`python -S` 対応のままです）。任意の `initial_inputs` は `peer` 指定が必須で、1 行 UTF-8 変数名（256 バイト以下、最大 4096 件）から `bool`・符号付き 64 ビット `int`・有限 `float` への写像をステップ 0 前に適用します。既存の `request`/`intent`/インライン引数排他や、静的シナリオ・`disable`/`enable`/`manual`・外部接続・故障との併用拒否などサーバー側の組み合わせ制限はそのまま適用されます。`samples` は `"every_step"` または空でない participant 名列（初出順を保って重複除去。[自由実行での毎ステップ採取（`samples`）](simulation-run.md#自由実行での毎ステップ採取samples)）を受け付けます。実行ごとの時間引数 `stop_at`（`stop_at_ms` のキーワード別名。両方同時指定すると `ValueError`）、`stop_at_ms`、`late_tolerance_ms`、`record_after_fail_ms` は整数ミリ秒（`int`）または整数ミリ秒の `SimTime`（`ms(500)` や `s(1)` など）を受け付けます（`ns(500)` のような 1 ms 未満の端数を含む `SimTime` や範囲外の値は `ValueError`、`bool`/`float` は `TypeError`）。ホスト側の壁時計タイムアウト引数（`timeout_ms`、`describe_timeout_ms`、`participant_start_timeout_ms`、`participant_stop_timeout_ms`、`events_stall_ms`）は整数ミリ秒（`int`）を取り、`SimTime` を渡すと `TypeError` になります。`arguments` は `serve --once` のホスト側 CLI 引数専用で、`--speed`、`--stop-at-ms`、`--scenario`、`--param`、`--request` などの実行ごとの CLI 引数を渡すと `ValueError` になります。

| メンバー | 内容 |
|---|---|
| `id` | ランチャーが付けた不透明な実行 ID です（`RunHandle.id` と対称です）。 |
| `address` | Control Server のアドレスです（イベント `control_server` を待って返します）。 |
| `control(*, timeout=None, **options)` | `launch.id` に結びつけた起動準備済み `Control` を返します（`RunHandle.control(timeout=timeout, **options)` に委譲します）。`run=...` を渡すと `TypeError` になります。 |
| `timeline()` | この実行に帰属する `Timeline` を検証して読み込みます（`RunHandle.timeline()` に委譲し、確定済み実行結果での書き出し成功と起動時固定の子作業ディレクトリ基準での単一オープン `result["timeline_content"]`（`bytes`/`sha256`）一致を確認。失敗時は `LaunchError` のサブクラスである `ServeError` または `TimelineError`）。Run ごとに新しい保存先パス／ディレクトリの使用を推奨します。 |
| `pid`、`participant_pids` | ランチャーの子プロセスの PID（`int`）と、これまで読んだ Events v4 の `participant`/`started` イベントから起動済み participant 名を PID に写す `dict[str, int]` です。 |
| `events` | 読んだイベントの dict の一覧です（`bad_lines` は不正な標準出力行、`stderr_text` は `stderr=subprocess.PIPE` 時の標準エラー出力）。 |
| `result` | 結果です。 |
| `wait_for_event(event, timeout=60.0, after=None, **keys)` | キーの値が合う最初のイベントを待ちます。 |
| `send(command, *, timeout=30.0)` | 単一の壁時計 `timeout` 予算内で標準入力にコマンドを 1 行送信します。 |
| `run_scenario(*, scenario=None, yaml=None, case=None, params=None, cli_params=None, files_beside=None, wait=False, id=None, timeout=30.0)` | `Launch(..., allow_scenarios=True, ...)` セッション上で動的シナリオを実行します（`RunHandle.run_scenario(...)` に委譲します）。実行開始後、`run_scenario()` を呼ぶ前に `launch.wait_for_event("state", phase="running")` を呼んでください。`start_paused=True` の場合はステップ 0 前の `phase="waiting"` で保持されるため、待機がタイムアウトしないよう、`launch.wait_for_event("state", phase="running")` の**前**に `c.sim.resume()`（`launch.control()` 経由）または `launch.send({"command": "resume"})` で再開してください（`step()` はステップ 0 の初期保持を解除しますが、シミュレーションは一時停止のまま残ります）。 |
| `wait_scenario(scenario_id=None, timeout=60.0)` | この実行の動的 `scenario_result` イベントを待ちます（`RunHandle.wait_scenario(...)` に委譲します）。 |
| `request_stop(force=None, *, id=None, timeout=30.0)` | 最終 `result` や子プロセス終了を待たずに停止を要求します（`RunHandle.request_stop(...)` に委譲します）。 |
| `stop(force=None, *, id=None, timeout=120.0)` | 単一の共通 `timeout` 予算内で停止要求、`result` 待機、所有 participant 回収と単発ランチャー終了（`returncode`）の確認を行い、`result` dict を返します（`with` を出るときも動いていれば停止して回収を確認します）。 |
| `wait(timeout=120.0)` | 実行の `result`、所有 participant の回収、単発ランチャーの終了（`returncode`）を確認して `result` dict を返します。時間切れ時は標準入力を閉じて有限のクリーンアップ予算内で協調停止・回収の機会を与えてから必要時のみ強制終了へ進み、結果が届いても成功には変換せず `LaunchError` を上げ、回収未確認時は `add_note()` で診断を付与します。 |
| `close(timeout=60.0)` | 動いていれば実行を停止し、所有 participant 回収・単発ランチャー終了（`returncode`）・I/O スレッド終了を確認してパイプを閉じます（`__exit__` が呼びます。例外送出中に回収未確認になった場合は `add_note()` で診断を付けます）。 |
| `returncode` | ランチャーの終了コードです。 |

ランチャーが結果を出力せずに終わったときと、待つイベントが来ないまま実行が終わったときは、`LaunchError` です（メッセージに、結果、エラーの指摘とその `detail`（`--describe` の標準エラーなど、上限 500 文字）、結果なしの異常終了時にはコマンド・終了コード・標準エラー末尾を含みます）。

自分でランチャーを起動するときは、`control_address(lines)` が、イベントの行（文字列か dict）から最初の `control_server` の `address` を返します。実行前に設定・シナリオを検証して `--describe` 由来の変数一覧を調べるには、`check_config(launcher, config, *, variant=None, scenario=None, case=None, params=None, disable=None, enable=None, manual=None, strict=None, file_only=False, timeout=30.0, cwd=None)`（標準ライブラリのみ、`vehicle_sil_launch check --json` に厳密委譲）を使います。`CheckResult(ok, result, findings, participants, networks, scenario, raw)` と `.variables(participant=None, writable=None, include_builtin=False)` を返します。

### 1 つのランチャーで順に実行する（`Serve`、`RunHandle`）

`Serve` は、`vehicle_sil_launch serve <file>`（`once=True` のときは `serve --once <file>`）を Events v4（`vehicle_sil_events: 4`）の子プロセスとして起動し、1 つの設定ファイルで実行を順に行います（[simulation-run.md](simulation-run.md#1-つのランチャーで順に実行するvehicle_sil_launch-serve) の「1 つのランチャーで順に実行する（`vehicle_sil_launch serve`）」と [simulation-events.md](simulation-events.md#常駐ランチャーserve) の「常駐ランチャー（`serve`）」）。`Launch` と同じく、`Serve` と `RunHandle` は標準ライブラリだけを使い、gRPC は `run.control()` を呼んだときにだけ読み込みます。実行できる全体の例は [examples/launch_control/serve_runs.py](../../examples/launch_control/serve_runs.py) にあります。

`Launch` と違い、`runner.start(...)` は実行ごとの実行 ID（`run.id`）を持つ `RunHandle` を返し、前の実行の状態を持ち越さず仮想時刻 0 から新しい実行を始めます。`run.control()` は、あらかじめ `run.id` に結びつけた `Control` を返します。複数回実行の `serve` の制限がそのまま当てはまります（`once=True` でない限り、`VEHICLE_SIL_TRACE`、固定の `registry_uri`、`manual` の participant は拒否されます。[simulation-run.md](simulation-run.md#serve-の制限) の「`serve` の制限」）。

```python
from vehicle_sil_control import Serve

with Serve("build/linux-gcc-release/tools/launch/vehicle_sil_launch", "simulation.yaml", control=True) as runner:
    prep = runner.prepare()
    with runner.start(start_paused=True, stop_at_ms=500) as run:
        with run.control() as c:   # bound to run.id and already holding at 0 ms
            c.sim.resume()
        print(run.wait()["result"])
    with runner.start(scenario="scenarios/smoke.yaml") as run2:
        print(run2.wait()["result"])
```

実行ごとに、それぞれの Control Server があります。既定の `address="0"` では、実行ごとのサーバーがその実行のために選んだ空きポート（`run.address`）で待ち受けるので、前の実行の `Control` はどのサーバーにも届かず、呼び出しは `code` が `UNAVAILABLE` の `ControlError` になります。`Serve` に固定の `address` を渡したときだけ、その `Control` は次の実行のサーバーに届き、`reason` `run-changed` で断られます（[宛先の実行](#宛先の実行)）。どちらの場合も、`Control` は実行ごとに `run.control()` で作り直します。

`Serve(launcher, config, *, once=False, control=False, address="0", credentials=None, tls_cert=None, tls_key=None, audit_log=None, log_dir=None, timeout_ms=None, describe_timeout_ms=None, participant_start_timeout_ms=None, participant_stop_timeout_ms=None, events_stall_ms=None, arguments=(), cwd=None, env=None, stdout=subprocess.PIPE, stderr=None, keep_logs=True, on_event=None, start_new_session=False, wait_ready=True, startup_timeout=30.0)` では、`address`、`credentials`、`tls_cert`、`tls_key`、`audit_log` を指定するには `control=True` が必要です。

| `Serve` のメンバー | 内容 |
|---|---|
| `hello`、`instance`、`latest_status` | 初めの `hello` イベント、その `launcher` インスタンス ID、最新の `ExecutionStatus` の dict（`status`、`prepare`、`result` イベントから更新、最初のステータス前は `None`）です。 |
| `pid`、`returncode`、`stderr_text` | 子プロセスの PID、終了コード（実行中は `None`）、`stderr=subprocess.PIPE` 時の標準エラー出力末尾（上限 64 KiB）です。 |
| `prepare(*, variant=None, disable=(), enable=(), manual=(), id=None, timeout=30.0)` | `prepare` を送り、`prepare` の応答（`accepted`、`status`、`metadata`、`findings`）と平準化ステータスプロパティ（`.execution_status`、`.launcher_state`、`.prepared`、`.active_run_id`）を備えた `ServeReply`（`dict` サブクラス）を返します。 |
| `status(timeout=30.0, *, id=None)` | `status` を送り、`status` イベントと同じ平準化ステータスプロパティ（`.execution_status`、`.launcher_state`、`.prepared`、`.active_run_id`）を備えた `ServeReply`（`dict` サブクラス）を返します。モジュール関数 `execution_status(reply_or_event)` は、任意の `prepare` / `status` / `result` イベントから同じ平準化 `ExecutionStatus` dict を取り出します。 |
| `start(*, request=None, intent=None, ..., timeline=None, peer=None, initial_inputs=None, id=None, timeout=60.0)` | 実行を 1 つ始めて `RunHandle` を返します。`request`、`intent`、実行ごとのキーワード引数（`variant`、`params`、`scenario`、`case`、`disable`、`enable`、`manual`、`connect`、`time_policy`、`speed`、`start_paused`、`strict`、`stop_at`、`stop_at_ms`、`late_tolerance_ms`、`after_scenario`、`allow_scenarios`、`samples`、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`）は最大 1 つだけ渡せます。任意の `peer` は `serve` の `run` コマンドにより初回単体 Peer（純 SIL）実行を開始し（`run.id` へ自動固定、`run.control()` 呼び出しまで標準ライブラリのみ・`python -S` 対応）、任意の `initial_inputs`（`peer` 必須。1 行 UTF-8 キー 256 バイト以下・最大 4096 件、`bool`・符号付き 64 ビット `int`・有限 `float`）をステップ 0 前に適用します。静的シナリオ・`disable`/`enable`/`manual`・外部接続・故障との併用拒否などサーバー側の組み合わせ制限はそのまま適用されます。`stop_at`（`stop_at_ms` の別名）、`stop_at_ms`、`late_tolerance_ms`、`record_after_fail_ms` は整数ミリ秒または整数ミリ秒の `SimTime` を受け付けます。大きすぎるインラインのインテントは自動で一時要求ファイルに切り替え、後で削除します。 |
| `wait(timeout=60.0)` | ランチャーの子プロセスの終了、I/O スレッド回収、および未報告の所有 participant 回収失敗を確認し、終了コードを返します（1 実行の `result` を待つ `RunHandle.wait()` とは異なります）。実行中の Run がある状態で時間切れになった場合は、強制終了前に有限のクリーンアップ予算で標準入力 EOF による協調終了を待ちます。 |
| `close_input()`、`close(timeout=60.0)` | `close_input()` は新規送信を閉じて、書込み中のライターをブロックせず標準入力を閉じます（EOF 終了）。`close()` は新規受付を閉じて待機者を起こし、`BufferedWriter` でデッドロックせず標準入力を閉じ、有限予算内で段階終了から強制終了へ進めて子プロセス終了・読み書きスレッド回収・未報告の所有 participant 回収失敗（完了済み `RunHandle` を保持せず検証）を確認し、残った一時要求ファイルを削除します。 |

| `RunHandle` のメンバー | 内容 |
|---|---|
| `id` | ランチャーが付けた不透明な実行 ID です。 |
| `address` | この実行の Control Server のアドレスです（この実行の `control_server` イベントを待って返します）。 |
| `start_event`、`result_event`、`events`、`participant_pids`、`result`、`status`、`launcher_ends` | `run_start` イベント、終了後の `result` イベント、この実行のイベント一覧、この実行の `participant`/`started` イベントから participant 名を PID に写す `dict[str, int]`、`result` の dict と内包された確定済み `status`（`ExecutionStatus`）、この実行でランチャーが終わるかどうかです。 |
| `wait_for_event(event, timeout=60.0, after=None, **keys)` | この実行のイベントから、キーの値が合う最初のイベントを待ちます。 |
| `control(*, timeout=None, **options)` | 単一の単調 `timeout` 予算（既定 `60.0` 秒）内で `run.id` に結びつけた起動準備済み `Control` を返します（下の「[接続して読み書きする（`Control`）](#接続して読み書きするcontrol)」を参照）。`run=...` を渡すと `TypeError` になります。 |
| `timeline()` | この実行に帰属する `Timeline` を検証して読み込みます。当該 Run の確定 `result` イベント（子プロセス EOF や要求パスだけでは開かない。帰属情報は `on_event` 実行前に不変スナップショットとして捕捉されるため、公開 result／event 辞書への事後改変は検証に影響しない）、記録成功（`timeline-write` やタイムラインのセットアップ失敗がないこと。シナリオ自体は失敗でも記録成功なら読み込み可能）、`Serve(...)` 起動時に絶対パスで固定した子の実効作業ディレクトリ基準で要求 `timeline=` と一致する非空 `result["timeline"]`（親プロセスの後続 `os.chdir()` に影響されない）、および有効な `result["timeline_content"]`（`bytes` と 64 文字小文字 16 進 `sha256`）を要求します。単一 OS ファイル記述子から通常ファイルを 1 回だけ開いてバイト長と SHA-256 を検証し、パスを再オープンせず検証済みバイト列をそのまま厳密に解析します。`can_log` 宣言がある場合の遅延 `.canlog` 読み込みでも `can_log.bytes` と `can_log.sha256` を必須とします（非 CAN の JSON 照会はネイティブライブラリ不要）。失敗時は `reason`（`"run-not-finished"`、`"no-result"`、`"timeline-write"`、`"no-timeline"`、`"timeline-path-mismatch"`、`"unverified-timeline"`、`"timeline-missing"`、`"timeline-read"`、`"record-replaced"`）付きの `ServeError` または `TimelineError` を送出します。バイト単位で完全に同一な再出力では物理的な作成者を区別できないため、Run ごとに新しい保存先パス／ディレクトリの使用を推奨します。 |
| `send(command, *, timeout=30.0)` | 単一の壁時計 `timeout` 予算内でこの実行宛ての標準入力コマンド（`"run": run.id`）を送ります。 |
| `run_scenario(*, scenario=None, yaml=None, case=None, params=None, cli_params=None, files_beside=None, wait=False, id=None, timeout=30.0)` | `allow_scenarios=True` で始めた実行上で動的シナリオを走らせます。実行開始後、`run_scenario()` を呼ぶ前に `run.wait_for_event("state", phase="running")` を呼んでください（`start_paused=True` の場合はステップ 0 前の `phase="waiting"` で保持されるため、待機がタイムアウトしないよう、`run.wait_for_event("state", phase="running")` の**前**に `c.sim.resume()`（`run.control()` 経由）または `run.send({"command": "resume"})` で再開してください。`step()` はステップ 0 の初期保持を解除しますが、シミュレーションは一時停止のまま残ります）。`scenario`（パス）または `yaml`（インライン YAML 文字列。64 KiB の行上限を超える場合は `files_beside` を既定で設定ファイルディレクトリにしつつ一時ファイルへ書き出し、完了後に削除します）のどちらか一方を指定します。拒否時は `ServeError`（`reason` に `"scenarios-not-allowed"`、`"scenario-busy"`、`"scenario-check-failed"`、`"not-set-up"` など、および `--strict` 拒否等で指摘がある場合は構造化 C++ 指摘リストを `ServeError.findings` に格納）を上げます。`wait=False` なら `findings` を含む `scenario_start` イベントを返し、`wait=True` なら残り `timeout` 内で `scenario_result` イベントを待ち、対応する `scenario_start` の `findings` を添えた浅いコピー（`run.events` は変更しません）を返します。 |
| `wait_scenario(scenario_id=None, timeout=60.0)` | すでに受信済みの `scenario_result` イベントの浅いコピーを返すか、一致するもの（`scenario_id` 指定時、または未消費の先頭）が届くまで待ち、対応する `scenario_start` の `findings`（なければ `[]`、`run.events` は変更しません）を添えて返します。結果の前に実行が終わるか時間切れになると `ServeError` を上げます。 |
| `request_stop(force=None, *, id=None, timeout=30.0)` | この実行の `stop` を送り（`False` で順序どおり、`True` で強制、`None` で既定の順序どおり）、受付 `command` イベント（すでに確定済みなら `None`）を返します。結果確定済みなら送らず、送信済み／結果不明の停止要求に重ねて送らず（受付済み `force=False` から `force=True` への明示的引き上げのみ可）、拒否や結果不明時は `ServeError`（`reason` に `"send-timeout-unknown"`、`"reply-timeout-unknown"`、`"stop-unknown"` など）を上げます。 |
| `stop(force=None, *, id=None, timeout=120.0)` | `request_stop()` と `wait()` を同一の `timeout` 予算内で実行し、回収確認済みの `result` dict を返します。並行する `stop()`／`wait()` は既存の停止要求または確定結果を共有し、重複送出しません。 |
| `wait(timeout=120.0)` | この実行の Events v4 `result` イベントを待ち、`result` 受信時に不変取得した所有 participant 回収根拠を検証して内側の `result` dict を返します（意図的な 0 件・`manual` ECU と欠落／破損報告・`reap_unconfirmed: true` を区別し、回収が確認できた `result == "failed"` は正常に返します）。時間切れだけでプロセスを強制終了せず、常駐 `Serve` も終了させません。 |

`Serve` は終わった実行の履歴を持たず、ストリーム全体の `events` リストも溜めません。実行の `result` イベントが届くと、`Serve` はその `RunHandle` への参照を外すため、呼び出し側がハンドルを手放した時点でその実行のイベントと結果が解放されます（`keep_logs=False` にすると `RunHandle.events` に `"log"` イベントを含めません）。ストリーム全体のイベントを監視したいとき（`keep_logs=False` でも `"log"` イベントを受け取れます）は `on_event=callback` を渡します。`on_event` は読み取りスレッド上で `Serve` のロックの外から順に呼ばれ、`Serve` が状態を更新して待機中の呼び出しを起こす前に完了します（そのため `Serve()`、`prepare()`、`start()`、`run.wait()`、`close()` が返った時点で対応するイベントは配信済みです）。各呼び出しにはイベントの浅いコピー（`dict`）を渡します。入れ子の値は読み取り専用として扱い、コールバック内では `close()`、`wait()`、およびイベントを待つブロッキング呼び出し・プロパティ（`prepare()`、`status()`、`start()`、`run.wait()`、`run.wait_for_event()`、および該当イベントの処理前に `hello`、`instance`、`run.address`、`run.control()` を読む操作）を行わないでください（呼び出すと `ServeError` になります）。`on_event` が例外を上げても読み取りスレッドは止めず、`sys.excepthook` へ渡します。

`with runner.start(...)` を抜けると、その実行だけを止めて（`force=False`）`result` と所有 participant 回収を確認し、`once=True` や `launcher_ends` が真でない限り `Serve` は次の実行のために生かしたままにします（`Control` を閉じるだけでは実行は止まりません）。`with runner.start(...)`、`with Launch(...)`、`with Serve(...)` を抜ける際に元の例外が送出中かつ終了・回収を確認できない場合は、元の例外を潰さずに `add_note()` で診断を付与します（送出中の例外がなければ `ServeError(reason="reap-unconfirmed")` を上げます）。`launcher_ends: true`（たとえば汚染時の終了コード 6 や、`once=True` の 1 回実行）で終わった後は、次の実行を始められません。`with Serve(...)` を抜けると常駐ランチャーを閉じます。`Serve` のコマンド ID は単調増加・非再利用であり、コマンドが拒否されたとき、時間切れのとき（`reason` に `"timeout"`、`"send-timeout-unsent"`、`"send-timeout-unknown"`、`"reply-timeout-unknown"`、`"stream-poisoned"`、`"stop-unknown"` と `.command_id`・`.unsent`）、または起動失敗・予期せぬ終了のとき（`once=True` なしの `VEHICLE_SIL_TRACE` を含み、`reason="trace-enabled"` で報告されます）は、`ServeError`（`LaunchError` のサブクラス）を上げ、理由があれば `reason` に設定します。メッセージには指摘の `detail`（`--describe` の標準エラーなど）を含み、プロセスの異常終了経路ではコマンド・終了コード・標準エラー末尾を含みます。

生存中の同一 Run で動的シナリオ終了・排他制御解除の後に後続シナリオを実行する場合、すでに発行された書き込みが遅着する可能性があり、後続シナリオが合格しても先の `FAIL` は Run に残ります。独立したケースは、終了確認（`reap_unconfirmed` がないこと）に加えて、`launcher_ends is False`、`active_run_id is None`、`launcher_allowed["run"]["ok"] is True`、および再実行可能な待機状態 `launcher_state in ("ready", "unprepared")`（ホット対象設定で `prepare()` 済みなら `"ready"`、`prepare()` 未実行なら `"unprepared"`。`"cold_only"`・`"contaminated"`・`"running"`・`"ending"`・`"preparing"`・`"ended"` は不可）を確認したうえで新しい Run で実行してください。連続実行ループでは、`ServeError`（`reason="reap-unconfirmed"` を含む）や終了未確認を通常のケース失敗に丸めて次件を起動してはいけません（即座に打ち切り、さらに `with Serve(...)` を抜けた後の `runner.returncode == 0`、`with Launch(...)` を抜けた後の `launch.returncode == 0` を確認してから総合合格にします）。実行可能な例として [examples/launch_control/continuous_cases.py](../../examples/launch_control/continuous_cases.py)（`python -S` 対応・gRPC 不要）、[examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py)（`python -S` 対応・gRPC 不要）、[examples/launch_control/parallel_and_control.py](../../examples/launch_control/parallel_and_control.py)（`--control` と gRPC スタブが必要）があります。

### 接続して読み書きする（`Control`）

別の PC から、TLS とトークンを付けたランチャー（上の「認証」）に接続するときは、`token` と `root_certificates` を渡します（`root_certificates` なしでシステムのルート証明書を使うときは `tls=True`。証明書の作り方と、接続できないときのメッセージは [howto/multi-pc.md](howto/multi-pc.md)）。

```python
from vehicle_sil_control import Control, ms

with Control("ctrl-pc:8510", token=token, root_certificates=open("server.crt", "rb").read()) as c:
    print([p.participant for p in c.peers()])
    c.low.wait_paused()                               # 別の所有者が一時停止している場合は受動待機
    op = c.write(updates={"Engine": {"engine.throttle": 50.0}, "Body": {"cabin.lamp": 2}}, until=ms(500))
    print(op.target("Engine").applied_at)             # 一時停止時刻の後で最初に反映可能なステップ
    print(c.values("Engine").values["engine.speed"])
    for update in c.watch(peers=["Body"]):            # Peer, Values, EventInfo, Operation
        print(update)
        break
```

仮想シミュレーション時刻と時間は不変な型 `SimTime`（`int` のサブクラスではない、内部整数ナノ秒 `.ns` と `.ms` / `.s` プロパティ）で表します。`ms()`、`s()`、`ns()` または `SimTime.from_ms()` / `from_s()` / `from_ns()` で作ります。`Control`、`Control.sim`、`Control.low` の全仮想時刻引数（`c.write(updates=..., step=..., until=...)`、`c.sim.step`、`c.sim.run_until`、`c.low.submit_write(..., at=...)`、`c.low.pause(at=...)`、`c.sample(..., at=...)`、`c.step_until`）は `SimTime` のみを受け付け、裸の `int`/`float` を渡すと `TypeError` になります（`SimTime` と裸の数値の加減算・比較も `TypeError`）。`Launch` と `Serve.start` の実行ごと時間引数（`stop_at`、`stop_at_ms`、`late_tolerance_ms`、`record_after_fail_ms`）は整数ミリ秒（`int`）または整数ミリ秒の `SimTime` を受け付け（1 ms 未満の端数は `ValueError`、`stop_at` と `stop_at_ms` の同時指定は `ValueError`）、ホスト側の壁時計タイムアウト引数（`timeout_ms`、`describe_timeout_ms`、`participant_start_timeout_ms`、`participant_stop_timeout_ms`、`events_stall_ms`）は整数ミリ秒（`int`）を取り、`SimTime`（および `bool`/`float`）を渡すと `TypeError` になります。返却される時刻フィールド（`TimeState.now`、`TimeState.pause_target`、`Values.time`、`Target.applied_at`、`EventInfo.time`）も `SimTime`（未設定時は `None`）です。`bool(ms(0))` は `False` となるため、任意時刻の有無は真偽判定ではなく `is not None`（例: `target.applied_at is not None`）で判定してください。`TimeState` は `self.now` へ委譲する読み取り専用プロパティ `.ns`・`.ms`・`.s` も備えるため、`snap.time.ms` と `snap.time.now.ms` は同じ値を返します。指定時刻がすでに過ぎていた場合に次のステップで反映するには `c.low.submit_write(data, at=..., late="apply_next")` を渡します（既定は `"reject"`）。`c.watch(..., timeout=5.0)` のように `timeout`（実時間の秒数）を渡すとストリームに期限を付けられます（`None` は無期限、期限切れは `ControlError` の `DEADLINE_EXCEEDED`）。

`record_can=True`（`--record-can`）で開始した実行では、`Control` はライブの C++ `CanRingLog` に対してオフラインの `CanLogReader` / `Timeline` と同じ dict 形式を返す 6 つの Viewer ロール読み取り専用メソッドを提供します。
- `c.can_summary(*, timeout=None)`: `retention`（`available`、`recording`、`closed`、`clean_close`、`max_bytes`、`retained_bytes`、`chunk_count`、`total_frames`、`retained_frames`、`dropped_frames`、`untimed_dropped`、`oldest_seq`、`latest_seq`、`oldest_at_ns`、`latest_at_ns`、`oldest_ms`、`latest_ms`）とネットワーク別の `networks` 破棄統計を返します（`record_can` がオフのときは `retention.available` が `False`）。
- `c.query_can_frames(*, network=None, networks=None, can_id=None, can_ids=None, can_id_prefix=None, extended=None, rtr=None, fd=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, from_ns=None, to_ns=None, from_ms=None, to_ms=None, direction="forward", after_seq=None, before_seq=None, limit=500, scan_limit_chunks=None, timeout=None)`: 条件に一致する生ワイヤーフレームを `seq` 昇順で返し、あわせて `retention`、`networks`、`has_more`、`scan_limited`、`cursor_seq`、`scanned_chunks`、`skipped_chunks`、`total_chunks_in_range`、`requested_evicted` を返します。`can_id_prefix` と `pgn_prefix`（CLI では `--id-prefix` / `--pgn-prefix`）は共通の 3 ルール 16 進前方一致（数値完全一致・ゼロ埋め表示前方一致・ゼロ省略前方一致）で照合します。サーバー上限は `limit` `<= 2000`、`scan_limit_chunks` `<= 256` です。
- `c.can_buckets(*, ..., bucket_count=120, scan_limit_chunks=None, after_seq=None, exact=False, timeout=None)`: 一致する CAN フレーム件数を等幅の時間バケットに集計します（`bucket_count` `1..500`、`scan_limit_chunks` `<= 256`）。
- `c.can_latest(*, max_keys=4096, timeout=None)`: 保持中のリング全体で `(network, extended, id)` ごとの最新 CAN フレームを初出順に集計し（`max_keys` `1..65536`）、`retention`、`entries`（`{latest, prev_data, prev_dlc, count, last_interval_ms, last_at_ms}`）、`overflow`（`max_keys` 到達後に登録済み ID の更新を継続しつつ除外した未登録 ID のフレーム件数）を返します。
- `c.query_can_j1939_messages(*, network=None, networks=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, transport=None, transports=None, status=None, statuses=None, from_ns=None, to_ns=None, from_ms=None, to_ms=None, direction="forward", after_at_ns=None, after_seq=None, before_at_ns=None, before_seq=None, limit=500, scan_limit_chunks=None, timeout=None)`: 再構成済み J1939 メッセージ（シングルフレーム・BAM・RTS/CTS を 1 メッセージ = 1 行）をオリジナルペイロード PGN で絞り込み、`(at_ns, first_seq)` 昇順で返します（`from_ns`/`to_ns`・`from_ms`/`to_ms` は `at_ns` または RTS/CTS の `ack_at_ns` のいずれかが窓内に入るメッセージに一致します）。サーバー上限は `limit` `<= 2000`、`scan_limit_chunks` `<= 256` です。
- `c.get_can_j1939_message_detail(first_seq, *, timeout=None)`: 正準の 1 始まり `first_seq` に対する完全な再構成ペイロード（`status == "complete"` 時のみ 1〜1785 バイト、それ以外は `""`）、転送状態／`abort_reason`、時系列の構成生フレーム `frames[]`、リング追い出しフラグ（`found`、`evicted`、`partial_frames_evicted`）を返します。

通常の書き込み、実停止まで待つ時刻制御（`c.sim`）、および低水準操作（`c.low`）で、検証済みの完了保証と単発受付・予約・受動待機を明確に分けています。

| メソッド | 戻り値 | 保証・契約 |
|---|---|---|
| `c.write(*, updates, step=None, until=None, targets=None, timeout=None)` | `Operation` | 通常の検証済み書き込み。全宛先の `applied` を検証し、一時停止／初期保持からの進行時は要求した実停止まで検証します。開始後の一時停止中に行う複合書き込み（`step`/`until`）では、既知周期（`step > 0`）の仮想時間宛先について、`first_step` が観測済み（実観測 `0 ms` 含む）なら `first_step + k * step`、未観測かつ `first_step_origin == "zero"` なら `k * step` で到達性と適用時刻を計画・検証します。未観測かつ `first_step_origin` が `"unknown"` または `"unspecified"` の宛先が 1 台でも含まれる場合は `WriteError`（`stage="preflight"`・`outcome="not-sent"`・`reason="first-step-unknown"`）、到達不能な場合は `reason="unreachable-step"` で送出前拒否します（バッチ全体で書き込み 0・時間進行 0）。初期保持（`holding=True`、`0 ms` 適用）、自由運転中の `write()`、`low.submit_write*()`、明示的な `low.wait()` は従来契約を維持します。失敗時は `WriteError` を送出します。 |
| `c.sample(peer, *, at, timeout=None)` | `Sample` | 現在の確定した実停止 `at` における 1 台の厳密採取です（`GetSnapshot` に `settle=True`・`stable_stop=True`。進行や丸めなし、`time_epoch: int`）。 |
| `c.step_until(predicate, *, peers, step, max_duration, collect=False, timeout=None)` | `StepUntilResult` | 単独進行を前提に一時停止状態から進め、`predicate(snapshot)` が組み込みの `True` を返すか `max_duration` 内に収まる格子歩が残らなくなるまで繰り返します（`settle=True`・`stable_stop=True`、明示的な非空 `peers` が必須）。 |
| `c.wait_until(peer, predicate, *, after=None, timeout=None)` | `Sample` | 時間命令を送らず `peer` の最新標本をポーリングし（`settle=False`・`stable_stop=False`）、`predicate(values)` が組み込みの `True` を返した `Sample` を返します（`time_epoch=None`）。直前の `Sample` を `after` に渡すと、より新しい標本のみを評価します。 |
| `c.sim.step(duration, *, timeout=None)` | `TimeState` | 一時停止／初期保持から正の `duration` だけ進め（未来の `pause_target > now` 予約がある場合は拒否）、自分の実停止（`time_epoch == start_epoch + 1`、目標一致、残存予約なし）を検証します。 |
| `c.sim.run_until(at, *, timeout=None)` | `TimeState` | 絶対時刻 `at` まで進めて（または `at` に留まって）自分の実停止を検証します。 |
| `c.sim.pause(*, timeout=None)` | `TimeState` | 即時停止を依頼し、実際に一時停止するまで待ちます（停止時刻は推測せず、未開始の初期保持中なら `0 ms` 保持のまま返ります）。 |
| `c.low.submit_write(data, *, at=None, late="reject", timeout=None)` | `int` | `Write` を 1 回送信して `seq` を返します（ECU 受付待ちや時間進行はしません。`late` の既定は `"reject"`）。送信失敗時は `WriteError` を送出します。 |
| `c.low.submit_write_receipt(data, *, at=None, late="reject", targets=None, timeout=None)` | `WriteReceipt` | `Write` を 1 回送信し、`WriteReceipt(seq, accepted_at, operation)` を返します。宛先別の受付後状態を後続の `low.wait(seq, until="done")` と区別して確認できます（`sent`/`queued` は進行中、`invalid`/`busy` は即時受付拒否［受付前に既切断の peer も `invalid`］、`disconnected` は `queued` 後切断の未確定状態［`done=False`、同一 `seq` で後続結果を待ち再送しない］、応答時点で既に `applied` の場合もあります。`accepted_at` は `0` が付与されたとき `SimTime(0)`、欠落時は `None`）。応答不明時に自動再送しません。 |
| `c.peer_handle(peer, *, timeout=None)` | `PeerHandle` | Run と世代に束縛された `PeerHandle(run, peer, connection_id, incarnation)` を Run ID の手入力なしで取得します（束縛済みなら `ListPeers` 0 回）。 |
| `c.start_peer(peer, *, initial_inputs=None, timeout=None)` | `PeerHandle` | `StartPeer` を 1 回送信（自動再送なし）して待機中または停止済み Peer を実行中に起動し、返された世代を原子的に束縛します（追加 `ListPeers` 0 回）。 |
| `c.stop_peer(target, *, timeout=None)` / `handle.stop(*, timeout=None)` | `StopPeerResult` | `PeerHandle` が指す厳密な `(run, peer, connection_id, incarnation)` 世代だけを停止します（`target` は `PeerHandle` 必須で裸の文字列は不可）。自動再送しません。 |
| `handle.write(values, *, step=None, until=None, timeout=None)` | `Operation` | `Control.write(updates={handle.peer: values}, ..., targets={handle.peer: handle})` に委譲し、`handle` の世代へ固定して書き込みます。 |
| `handle.submit_write(values, *, at=None, late="reject", timeout=None)` | `int` | `Control.low.submit_write({handle.peer: values}, ..., targets={handle.peer: handle})` に委譲し、`handle` の世代へ固定して送信します。 |
| `c.low.wait(seq, *, until="done", timeout=None)` | `Operation` | `WaitOperation` を待ちます。`until="queued"` は全宛先が `sent` を抜けた時点（拒否も含む）で返り、`until="done"` は全宛先が終端状態になるまで待ちます（全件 `applied` とは限りません）。 |
| `c.low.operation(seq, *, timeout=None)` | `Operation` | 固定された Run 上で `seq` の現在状態を照会します（未完了も正常に返ります）。 |
| `c.low.pause(*, at=None, timeout=None)` | `TimeState` | `Pause`（必要に応じて `pause_target = at` の予約）を送信し、到着を待たずに受付時の `TimeState` を返します（開始後の一時停止中は再開しません）。 |
| `c.low.wait_paused(*, timeout=None)` | `TimeState` | GUI や標準入力など外部操作による停止を観測するための受動待機（`WaitPaused` を 1 回呼び、変更 RPC は 0 回）。すでに停止中または初期保持中でもすぐ返り、特定コマンドとの相関は保証しません。 |

`c.write(*, updates, step=None, until=None, timeout=None)` の開始状態ごとの動作（全体を通じて単一の単調 `timeout` 予算、既定 `30.0` 秒）:

- **開始前の初期保持（`--start-paused`、`holding=True`、`now=0`）で `step=` または `until=` を指定**: `at` を省略し `late="apply_next"` で送信し、`0 ms` での適用を検証します（`until=ms(0)` はステップ 0 のみを実行して `0 ms` で停止します）。
- **実行開始後の一時停止 `P`（ステップ 0 実行済みの `0 ms` を含む）で `step=` または `until=` を指定**: `at = P + ns(1)`・`late="reject"` で送信し、各対象が `P` より後の最初の適用可能周期で反映されたこと（`P < applied_at <= target`）を検証します（開始後の `until=ms(0)` は送信前に拒否）。準備済み `Control` の定常経路は 6 RPC（`GetTime` → `Write` → `WaitOperation(queued)` → `Step`/`RunUntil` → `WaitPaused` → `WaitOperation(done)`）で `ListPeers` は 0 回です。1 台でも受付（`queued`）で失敗すれば進行は送りません。
- **自由実行中に `step`・`until` を両方省略**: 先に `GetTime` で走行中であることを確認し（一時停止・初期保持・終了・時刻確認不能なら `WriteError(stage="preflight", outcome="not-sent")` で `Write` 0 回・時間変更なし）、その後 `Write(at=None, late="apply_next")` と `WaitOperation(done)` を実行します（定常 3 RPC）。
- **状態と引数の不一致**: 一時停止／初期保持中に進行を省略した場合、または自由実行中に `step`/`until` を指定した場合は、`preflight`（`outcome="not-sent"`）で失敗し `Write` も時刻変更も行いません。
- **即時受付結果（`c.low.submit_write_receipt(...)`）**: `low.submit_write(...)` と同じ `targets=` 対象指定を受け付け、`WriteReceipt(seq, accepted_at, operation)` を返します（`accepted_at_ns` が `0` で付与された場合は `SimTime(0)`、欠落時は `None`。負の `accepted_at_ns` や不整合な `operation` は自動再送せず `WriteError(stage="submit", outcome="unknown", reason="inconsistent-operation")` を送出します）。受付前に既切断の peer は即座に `invalid` で終端し、`queued` 後の切断は未確定の `disconnected`（`done=False`、同一 `seq` で後続結果を待ち再送しない）となります。また応答生成時点で既に `applied` に到達している場合もあります。`WriteReceipt` は `vehicle_sil_control` から遅延エクスポートされるため、`python -S` のオフライン読込は gRPC 不要のまま維持されます。

個別 Peer ハンドルのルール:

- `c.start_peer(peer, *, initial_inputs=None, timeout=None)` は `PingReply.features` に `"peer-control-v1"` を要求し、`initial_inputs` を `Launch` / `Serve.start` と同一の規則（`bool`・符号付き 64 ビット `int`・有限 `float`、`<= 4096` 件、1 行 UTF-8 キー `<= 256` バイト）で検証します。タイムアウトや結果不明時に自動再送しません。失敗して `ControlError` が送出された場合は、対象の Run、ECU の名前・世代・状態、回収結果、接続先での受信や動作を確認してください（既に外部へ送信されたフレームは取り消せません）。
- `start_peer()` は追加 RPC なし・RPC 中ロック非保持で世代束縛を更新します。`start_peer()` 実行中に同一 `Control` 上の並行読取が新しく起動された `(connection_id, incarnation)` を先に初回束縛していた場合は、スキーマを降格せず並行切断も巻き戻さずにその束縛を `start_peer()` 取得済みとして確定します。一方で、RPC 送信前の既知世代より進まない応答、既に別の `start_peer()` が確定済みの世代への重複応答、より新しい束縛・保留世代に遅れて届いた旧世代応答、および `incarnation` 不一致は `invalid-peer` で拒否し、新しい世代状態を巻き戻しません（なおワイヤーに要求相関トークンがないため、未束縛 Peer が外部で起動されてローカル読取が先に初回束縛し、さらに異常サーバーが同一 `(connection_id, incarnation)` を `start_peer()` へ不正応答した場合までは、並行初回観測と区別できません）。
- `c.peer_handle(peer, *, timeout=None)` は稼働中の Peer に対する `PeerHandle` を Run ID の手入力なしで取得します（未存在時は `NOT_FOUND`、切断中・Agent なしは `FAILED_PRECONDITION` / `reason="peer-disconnected"`）。
- `c.stop_peer(target, *, timeout=None)` と `handle.stop(*, timeout=None)` は厳密な `(run, peer, connection_id, incarnation)` 世代だけを対象にします。裸の Peer 名文字列は `TypeError` で拒否し、別 Run のハンドルは送信前に `run-changed` で拒否し、同名再起動後の旧世代ハンドルは再起動済み Peer に影響させずにサーバー側で拒否します。いずれも自動再送しません。
- `handle.write(...)` と `handle.submit_write(...)` は `Control.write(..., targets=...)` および `Control.low.submit_write(..., targets=...)` を `handle` の `(run, peer, connection_id, incarnation)` に固定して再利用するため、同名再起動後の古いハンドルや別 Run のハンドルは新しい世代へ影響させずに拒否されます。
- `PeerHandle` と `StopPeerResult` は `vehicle_sil_control` から遅延エクスポート（属性参照時に読み込み）されるため、`vehicle_sil_control`・`Launch`・`Serve` のオフライン `python -S` インポートは gRPC 不要のまま維持されます。

明示的な適用時刻の指定や、受付確認と進行を分けて検査したい場合は `c.low.*` と `c.sim.*` を組み合わせます。

```python
# Low-level: submit with an explicit timestamp, verify every target queued before advancing, then wait done.
seq = c.low.submit_write({"Engine": {"engine.throttle": 50.0}, "Body": {"cabin.lamp": 2}}, at=ms(100))
receipt = c.low.wait(seq, until="queued")
receipt.raise_for_status(allow_queued=True)
c.sim.run_until(ms(500))
result = c.low.wait(seq, until="done")
result.raise_for_status()
```

- `Operation.target(peer)` は未存在時に `KeyError(peer)` を送出します。`Operation.ok`、`Operation.failed_targets(allow_queued=False)`、`Operation.raise_for_status(allow_queued=False)` は結果を検査・強制し、空の `targets`（および `allow_queued=False` での `done=False`）を成功扱いにしません。
- `c.sim.step()`、`c.sim.run_until()`、`c.sim.pause()` はすでに自分の実停止を検証して返すため、直後に `c.low.wait_paused()` を重ねないでください。`c.low.wait_paused()` は外部操作の受動待機専用、`c.low.pause(at=T)` は到着待ちを伴わない予約専用です。

`c.low.wait(seq, until="done", timeout=30.0)` は、操作 `seq` を最大 `timeout` 秒（実時間）待ち（gRPC の `WaitOperation`）、その操作を返します。

| `until` | 返るとき | 一時停止中 |
|---|---|---|
| `"done"`（既定） | すべての宛先の状態が確定したとき（`applied`、`late`、`rejected`、`cancelled`、`invalid`、`busy`、`unknown`）。 | 宛先がキューに入れた書き込みでは返りません。宛先はステップの中で結果を決めるので、時間を進めないと待ちは終わりません。 |
| `"queued"` | `sent` のままの宛先がなくなったとき（どの宛先も書き込みを受け取った（`queued`）か、ほかの状態になった）。 | 返ります。受け取るのにステップは要りません。 |

先に `timeout` が過ぎると、`c.low.wait()` は `code` が `DEADLINE_EXCEEDED` の `ControlError` を出します。そのため低水準コードで一時停止中に書くときは、`until="queued"` で待って全宛先の受付を確かめてから時間を進め、そのあとで `"done"` を待ちます。

値の読み取り（`c.values()`、`c.snapshot()`、`c.watch()`）は `Values` を返し、`.values` dict に変数名と Python の値（`bool`、`int`、`float`）が入ります。列挙変数の整数値から宣言済みの項目名を得るには `vals.text(name)` を使います（変数が存在しない・列挙でない・一致する項目がないときは `None`）。`c.values(peer, builtin=False)` や `c.snapshot(peers=(), builtin=False)` は、アプリケーションが宣言した変数だけ（`not v.builtin`）に絞るフィルタです。`builtin=False` はアプリ宣言変数フィルタであり（`ecu.connected`、`peer.steps`、`j1939.*` などの決定的な組み込み変数も除かれます）、実行間の決定性を比較するときは `builtin=True` のまま、壁時計に依存する 2 変数（`peer.speed` と `peer.app_time_max_us`）だけを除外してください。

| 起きたこと | Python での現れ方 |
|---|---|
| 通常の `c.write(...)` が失敗（事前検査、拒否、ECU 拒否、部分適用、停止不一致、期限切れ） | 構造化された `stage`・`outcome`・`seq`・`operation`・`failed`・`code`・`reason` を持つ `WriteError`（`ControlError` のサブクラス。[エラー](#エラー)）が上がります。 |
| そのほかの RPC が失敗 | 例外 `ControlError` です（[エラー](#エラー)）。 |
| 低水準の `c.low.wait()` / `c.low.operation()` で ECU 拒否を観測 | 各宛先に失敗ステータス（`invalid`、`late`、`rejected` 等）を含む `Operation` を返します。例外化するには `op.raise_for_status()` を呼びます。 |

すべての `Control` は、同じチャネル上の初回 1 回の `Ping` で 1 つの実行に固定されます（[宛先の実行](#宛先の実行)）。`run=<ID>` を渡した場合は `PingReply.run == <ID>` を検証し（不一致は `reason="run-changed"`）、`run=None` の場合はサーバーが返す非空の `PingReply.run` を固定します（旧サーバー等からの空の `PingReply.run` は変更送信前に拒否します）。固定後は `low` の変更操作を含むすべての RPC に `vehicle-sil-run: <ID>` を付与し、アドレスのサーバーが別の実行に交代しても `ping()` と `current_run()` 以外の呼び出しは別の実行を選び直さず `ControlError`（`reason="run-changed"`）で失敗します。新しい実行には新しい `Control` を作ります。

```python
from vehicle_sil_control import Control

with Control.for_current_run("127.0.0.1:8510", token=token) as c:   # pins the current run via one Ping on the same channel
    print(c.run)                                                     # its non-empty ID
    c.sim.stop()                                                     # stops that run, never a later one
```

| メンバー | 内容 |
|---|---|
| `Control(address, ..., run=<ID>)` | 最初の呼び出し時に同じチャネルで 1 回 `Ping` します。`run=<ID>` 指定時は一致を確認し、`run=None`（既定）時はサーバーの非空 `PingReply.run` を固定します。以後のすべての呼び出しに `vehicle-sil-run` を付けます。 |
| `Control.for_current_run(address, ...)` | 生成時に同じチャネルで 1 回 `Ping` して `PingReply.run` を即座に固定します（直後から `c.run` を参照可能）。引数は `run` を除いて `Control()` と同じで、空の `PingReply.run` は `ControlError`（`FAILED_PRECONDITION`）で拒否します。 |
| `run` | 固定された実行 ID（`str`）。遅延接続の `Control(address)` で最初の RPC 前のみ `None` です。 |
| `prepared_peers` | `run.control()` の起動準備で捕捉した不変な `Mapping[str, Peer]` です（直接 `Control(...)` を作った場合は空のマッピング）。 |
| `current_run()` | サーバーの今の実行の ID です（`PingReply.run`。現行の `ControlServer` では常に非空）。実行を理由に断られることはありません。`run` と比べると、`Control` がまだ自分の実行に届くかが分かります。 |

`run.control(*, timeout=None, **options)`（および `launch.control(...)`）は、`control_server` イベント待ち、`Ping`、1 回の短命 `Watch`、定義の凍結、最終的な準備完了確定までを通じて単一の単調 `timeout` 予算（既定 `60.0` 秒）を使い、`run.id` に結びつけた起動準備済み `Control` を返します。

- `Ping` では、プロトコル版 `"vehicle-sil control v1"`、リリース版の一致、および `run` の明示一致を確認します（不一致時は `reason="run-changed"`）。
- 短命 `Watch` は `start_catalog=True`、`simulation=True`、`time=True`（`values=False`、`events=False`、`operations=False`）で開始し、到着順に依存せず `initial_done` と有効な `StartCatalog` 一致（`connection_id` と完全な Peer 定義）を待ちます。初期値や一覧外の任意 ECU は待ちません。
- 初回保持の要否は、ランチャーが `run_start` イベントで通知する単一の実効 `start_paused` 真偽値に従います（欠落や非真偽値は `False` 扱いせず `ServeError(..., reason="unknown-start-paused")` で拒否します）。実効 `start_paused` が `True` のとき、その Run の初回 `run.control()` のみ `t=0` での実 `holding`（`holding=True`、`paused=True`、`running=False`、`ended=False`、`now == SimTime(0)`）も検証し、すでに解放済みなら失敗します（`reason="initial-hold-released"`）。同じ Run での 2 回目以降の `run.control()` は、初回 `holding` を再待機せず同じ `StartCatalog` を再利用します。
- 共通の単調期限は定義の凍結後および初回準備完了を確定する直前にも再確認されるため、`Watch` 完了後に期限を超えた場合も `ControlError`（`DEADLINE_EXCEEDED`）となり、初回準備完了扱いにはしません（過去に正常な初回準備完了がある場合はその事実を維持します）。短命 `Watch` は成功・失敗・期限切れの全経路でキャンセルされ、失敗や期限切れ時は新規チャネルも閉じてから例外を上げます。
- 起動準備で検証・捕捉した期待 Peer は、不変な `Control.prepared_peers` から参照できます。

`vehicle_sil_control` は、ランチャーと同じ vehicle-sil のリリースのものを使います。直接 `Control(address, ...)` を呼んだ場合は作っただけでは接続せず、最初の呼び出しか watch のときに同じチャネルで `Ping` を 1 回送り、プロトコル版 `"vehicle-sil control v1"`・リリース版・非空の実行 ID（`run=` 指定時は一致検証、未指定時は `PingReply.run` を固定）を確かめます。別のリリースのサーバーは、`ControlError`（`code` は `FAILED_PRECONDITION`）で断ります。メッセージは `the control server is vehicle-sil <X>; this vehicle_sil_control is <Y>; use the vehicle_sil_control of the same release as the launcher` です。`Ping` が失敗したとき（サーバーがまだない）は、次の呼び出しでもう一度確かめます。

### 書き込みのルール

| 項目 | ルール |
|---|---|
| 止めてから書くとき（通常 API） | `c.write(updates=..., step=...)` または `until=...` を使います。実行開始後は自動で `at = P + ns(1)`・`late="reject"` を送り、`P` より後の最初の適用可能ステップに反映させます。 |
| 止めてから書くとき（低水準 API） | `c.low.submit_write(data, at=...)` では、`at` を止まっている時刻（`c.sim.time().now`）より後（たとえば `paused + ns(1)`）にします。 |
| 送り直し | `c.write()` も `c.low.submit_write()` も、自動では送り直しません。 |
| 同じ ECU ステップに複数の書き込みが入ったとき | `(at, seq)` の順で適用されます。`at` が等しいときは、サーバーが受け取った順（`seq`）で残る値が決まります。 |

- 止まっている時刻のステップは、すでに実行した Peer があります。そのため低水準 API でその時刻か `at` なしで書くと、`late` になるか、反映のステップが実行ごとに変わることがあります。
- 書き込みが遅いかどうかは、Peer がその書き込みを取り出す次のステップで決まります。`at` 以降のステップをすでに実行していれば、既定の `late="reject"` では `late`、`late="apply_next"` ではその次のステップで反映です。止まっている時刻以前の `at` を持つ書き込みはこれに当たることがあり、その結果は時間を進めるまで出ません。
- 例外は、ランチャーの `--start-paused` で最初のステップの前に止まっているときです（上の「始まる前に書く」）。このとき `c.write(...)` は `at` 省略・`late="apply_next"` で送り、`0 ms` での適用を検証します。
- 同一ステップ内の書き込みは `(at, seq)` 順で適用されるため、同じステップ内の遅い時刻に先行予約があると、通常の `c.write()`（`P + ns(1)`）の**後**に先行予約が実行されます（例: 100 ms 停止・10 ms 周期 ECU に対して先に `c.low.submit_write(..., at=ms(109))` で `20` を予約し、続けて `c.write(..., step=ms(10))` で `80` を `100_000_001 ns` に送ると、110 ms で setter は `80 -> 20` の順に呼ばれ最終値は `20` になります）。`c.write()` の正常復帰はその入力の適用完了を保証しますが、同じステップに別の遅い予約がないこと（最後に残る値であること）までは保証しません。
- レスポンスを受け取る前に接続が切れた書き込みは、受け付けられているかもしれません。同じ書き込みを送り直すと別の操作になるため、自動再送はせず既知の `seq` を `c.low.operation(seq)` で照会してください。

### 時間の状態を読む

| したいこと | 使うもの |
|---|---|
| 自分で進める・止めて実停止まで待つ | `c.sim.step(duration)`、`c.sim.run_until(at)`、`c.sim.pause()`。いずれも実停止を確認した `TimeState` を返します（直後に `c.low.wait_paused()` を重ねないでください）。 |
| GUI や標準入力など外部操作の停止を受動的に観測する | `c.low.wait_paused()`。`WaitPaused` を 1 回だけ発行し（変更 RPC 0 回）、既停止や初期保持でも即座に返ります。 |
| 到着を待たずに停止時刻だけを予約する | `c.low.pause(at=T)`。受付時の `TimeState` を返し、開始後の一時停止中なら再開しません。 |
| 時刻と、複数の Peer の値を、同じ瞬間のものとして読む | `c.snapshot(peers=())`（下の「時刻と値をまとめて読む」） |
| 時間の状態を購読する | `watch(time=True)`（約 100 ms ごとの最新で、短い一時停止は現れないことがあります） |

- `c.sim.time()` と `c.values()` を別々に呼ぶと、その間にシミュレーションが進むことがあり、2 つの間に保証はありません。
- `c.sim.step()`、`c.sim.run_until()`、`c.sim.pause()` は、実停止（進行時は `time_epoch` の増加と残存 `pause_target` なしを含む）を検証した後の停止済み `TimeState` を返します。動的シナリオの完了では `time_epoch` が進まないため、動的終了をまたぐ進行でも別の時間操作・次の動的シナリオ開始・静的引き継ぎが挟まらない限り `time_epoch == start_epoch + 1` で停止を検証できます（シナリオの結果は `scenario_id` で別途確認してください。`time_epoch` はシナリオの存続を保証しません）。これに対し `c.low.pause(at=T)` はコマンド受付直後の `TimeState` を返し、走行中なら `paused` は偽のまま、または予約時刻が `pause_target` に入ります。
- 開始後の一時停止中に `c.low.pause(at=T)` を呼ぶと、再開せずに `pause_target` だけを更新します。未来の `pause_target > now` がある間、相対 `c.sim.step()`（および一時停止中の `c.write(..., step=...)`）は副作用なしで `future-pause` で拒否されます（`c.sim.pause()` で予約を解除するか、`c.sim.run_until(T)` で明示的に進めてください）。`c.sim.resume()` は予定されていた `pause_target` を消します（「後の呼び出しが勝つ」規則）。一時停止中・実行中のどちらからでも `T` まで進めて止めるには `c.sim.run_until(T)` を使います。
- **時刻丸めと過去指定の規則:** 相対（`Step`）・絶対（`RunUntil`、`Pause(at)`）とも、まず整数ミリ秒に切り上げ（`ceil_ms`）、その後にコントローラーの `time_step` 格子へ切り上げます。`RunUntil(T)` の過去判定は、整数ミリ秒切り上げの**後**、コントローラー格子丸めの**前**に行われます。
  - 一時停止中（時刻 `P`）: 整数ミリ秒切り上げ後に `P` より前の `T` は `INVALID_ARGUMENT`（`out-of-range`、メッセージに現在時刻を含む）で拒否されます（例: `P = 100 ms` で `99 ms` は過去として拒否されますが、`99 ms + 1 ns` は `100 ms` に切り上げられ現在時刻として受理されます）。`T == P` はエラーにならず、シミュレーションは `P` で止まったままその `TimeState` を返します。未来の `T > P` はコントローラー格子に切り上げてその時刻で止まります。
  - ステップ 0 より前の初期保持中: `RunUntil(0)`（`c.sim.run_until(ms(0))` や `c.write(..., until=ms(0))`）は初期保持を解放してステップ 0 を実行し `0 ms` で止まります（一方、実行開始後の `c.write(..., until=ms(0))` は拒否されます）。
  - 実行中: `T <= now` でもエラーになりません（要求が届くまでに時刻が `T` を越えることがあるためです）。次のコントローラーのステップ（`>= max(P, T, accepted_now)`、受付時に未停止なら受付時刻から最大 1 コントローラーステップ先の格子点）で止まります。
- `TimeState.running` が偽のとき、`ended` が真なら終わっていて、偽ならまだ始まっていません。

### Peer と変数の情報（`peers()`、`watch()`）

`peers()` と `watch()` は、同じ Peer を同じ内容で返します。

| Peer のフィールド | 意味 |
|---|---|
| `has_agent` | Agent が接続したことがあるかです（既定は偽）。 |
| `simulation_state` | SIL Kit の状態です。 |
| `virtual_time` | Agent がシミュレーションの時刻で動くかです（Agent の hello のとおり。偽は実時間の Peer か、Agent がない）。 |
| `step` | 固定の仮想時間ステップ幅です（`PeerInfo.step_ns`。実時間・Agent なし・未指定時は `None`）。 |
| `sample_period` | 変数のサンプリング周期です（`PeerInfo.sample_period_ns`。毎ステップは `SimTime(0)`、Agent なしは `None`）。 |
| `connection_id` | Agent 接続時に Hub が割り当てる非ゼロの接続 ID です（`has_agent` が `false` の SIL Kit 専用の仮行では `0`）。 |

| 変数（`schema` の各要素）のフィールド | 意味 |
|---|---|
| `builtin` | vehicle-sil が付けた変数か（真）、アプリケーションが宣言した変数か（偽）です。 |
| `source` | 設定ファイルの対応表（`participants[].variables`）が適用されている変数の、実行ファイルでの名前です（適用されていなければ空）。 |
| `availability` | 変数が利用状態を申告する場合の初期宣言状態（`"unknown"`・`"active"`・`"inactive"`）。未申告（接続中は常に `"active"`）のときは `None` です。 |

- `builtin` は、Server が名前で決めます（名前が `ecu.`、`peer.`、`j1939.`、`can.`、`lin.`、`eth.` で始まれば真）。アプリケーションが `j1939.` で始まる名前の変数を宣言すると、それも真になります。

`PeerOptions::monitor`（既定で有効）がオンのとき、SIL Kit の各 `Peer` は実行時に以下の読み取り専用の監視変数（`builtin: true`）を追加します。Control API とブラウザの GUI から参照でき、`--describe` やシナリオでは使えません。

| 変数 | 型 / 単位 | 意味 |
|---|---|---|
| `peer.steps` | int | その Peer が実行したステップ数です。 |
| `peer.speed` | float（`s/s`） | 前回の読み取りからの、実時間 1 秒あたりのシミュレーション秒数です（初回は `0`。一時停止中も含みます）。 |
| `peer.app_time_max_us` | float（`us`） | 前回の読み取りからの、1 ステップ内のアプリケーションと LIN の処理の最長所要時間です（J1939 処理とコマンド適用を除きます）。 |
| `j1939.<net>.bus_state` | enum | CAN コントローラーのエラー状態（`unknown`、`error_active`、`error_passive`、`bus_off`）です。 |
| `j1939.<net>.<counter>` | int | ネットワーク統計カウンター（`frames_received`、`frames_sent`、`send_failures`、`send_queue_full`、`receive_overflows`、`held_dropped`、`address_violations`、`transport_aborts_sent`、`transport_aborts_received`、`transport_timeouts`、`transport_rejected`、`transport_bam_dropped`、`transport_bam_replaced`）です。 |
| `j1939.<net>.node<i>.address` | int | J1939 ノード `i` の現在のアドレスです。 |
| `j1939.<net>.node<i>.address_state` | enum | Address Claim の状態（`fixed`、`not_started`、`claiming`、`claimed`、`cannot_claim`）です。 |

`--map-network` を指定した場合、`<net>` には対応付け後のシミュレーションネットワーク名が入ります（詳しくは [internals/control.md](../internals/control.md#peer-monitoring) の「Peer monitoring」）。

対応表のある Peer では、次のものが対応の後のものになります。

| 項目 | 対応表のある Peer |
|---|---|
| `schema` の名前、型、範囲、単位、読む値、書く値 | どれも、対応の後のものです。 |
| `builtin` | 対応の後の名前で決まります。 |
| 書き込みを拒否する理由の文 | 対応の後の名前で書きます。 |
| ECU の側が拒否したときの文 | `engine.speed (the executable's rpm_x10): ...` の形で、値は実行ファイルの値です。 |
| 実行ファイルの変数に合わなかった対応 | その対応の名前（共通の名前と実行ファイルでの名前）への書き込みは `invalid` で拒否され、理由に、合わなかった訳が入ります（値は実行ファイルの名前のまま読めます）。 |

### シミュレーションの状態（`watch(simulation=True)`）

シミュレーションの状態の購読は、`SimulationState` を返します。

| `SimulationState` のフィールド | 意味 |
|---|---|
| `participants` | 必須の participant ごとの SIL Kit の状態です。 |
| `failed_participant`、`failure_reason` | 失敗した participant と理由です。 |
| `ended` | 終わったかです。 |
| `error` | Server が状態を読めなかったときの理由です（状態は前の値のままです）。 |

- クライアントが遅くて Server が途中の状態を保持しきれなかったときは、捨てた数が gRPC の `Update.dropped` に入ります。Python の `watch()` はこの数を返しません。失敗と終わりは後の状態に残るので、捨てられて失われることはありません（ただし、下の「実行が中断したとき」）。
- `peers()` も、Server が状態を読めなかったときは、呼ぶたびに `ControlWarning` で通知します（同じ箇所からの 2 回目以降も通知します）。表示するか、例外にするか、無視するかは利用者の警告フィルターのとおりで、ライブラリはフィルターを変えません。

| 項目 | 内容 |
|---|---|
| 購読を始める時点 | 見たい出来事より前です。たとえば、接続した直後、再開する前に始めます。購読は、まず今の状態を送り、その後は変化ごとに送ります。それより前の状態はさかのぼって送りません。 |
| 遅れ | Server は実時間で約 50 ms ごとに状態を読み、購読はその変化を次の回（最大で約 100 ms 後）に送ります。そのため状態は遅れて届くことがあり、それより短く終わる状態は届かないことがあります。 |
| 実行が中断したとき | ランチャーは participant を終わらせ、そのすぐ後に Server を閉じます（[実行が終わるとき](#実行が終わるとき)）。そのため、失敗を含む状態が届く前にストリームが終わることがあります。 |
| 実行が終わった理由 | 結果から読みます: `Launch.wait()` か `RunHandle.wait()`（`findings`。たとえば `participant-failed`。[simulation-run.md](simulation-run.md#実行の指摘code) の「実行の指摘（`code`）」）。 |

### 時刻と値をまとめて読む（`snapshot()`）

参加者の値の時刻（`Snapshot.time_ns`、Python の client の `Values.time`）は、その値を終わりに読んだ ECU のステップが始まった時刻です。[シナリオの「値の見え方」](scenario.md#値の見え方)と同じです。

```python
c.sim.step(ms(100))
snap = c.snapshot()                       # 全 Peer。絞るときは c.snapshot(["Engine", "Body"])
if snap.consistent:                       # 値は一時停止時刻 snap.time.now のもの
    print(snap.time.now, snap.values["Engine"].values["engine.speed"])
```

`snapshot(peers=(), builtin=True, *, settle=False, timeout=None)`（gRPC の `GetSnapshot`）は `Snapshot(time, values, consistent, settled, peers, run)` を返します。固定された Run ID（`Snapshot.run`）、時間の状態（`sim.time()` と同じ `TimeState`、`time_step`・`holding`・`time_epoch` を含む）、採取済み Peer ごとの最新のライブ値（`Snapshot.values`、`values()` と同じ `Values`。列挙名逆引きの `Values.text()` も利用可能）、Peer ごとの生存・利用状態メタデータ（`Snapshot.peers`、各 Peer の `PeerSnapshot(peer, incarnation, connected, virtual_time, values, settled, availability, connection_id)`）、および `consistent` / `settled` を、Server が 1 回で読んで返します。`builtin=False` を渡すと `Values.values` と `PeerSnapshot.availability` をアプリケーション宣言変数のみ（`not v.builtin`）に絞れます。実行間の決定性を比較する場合は `builtin=True` のまま、壁時計の 2 変数（`peer.speed` と `peer.app_time_max_us`）だけ除外してください。Server は、時間の状態を先に読み、その後で全 Peer の値を同じ瞬間に読みます。

定義束縛・検証・期限の契約:

- **定義束縛（定常読取りでは `ListPeers` 0 回）:** `Control` は Run 内で各 Peer の不変定義 `(peer, incarnation, connection_id, schema)` を一度だけ束縛し、`run.control()` で準備済みの `prepared_peers` を引き継いで初回・定常とも `ListPeers` 0 回で読み取ります。未解決の任意（optional）ECU の初回観測時は `GetSnapshot` より先に `ListPeers` で完全な `PeerInfo` を検証・束縛し、2 回目以降は `ListPeers` 0 回です。`GetSnapshot` の各試行は送信前に束縛済みの定義を基準に検証し、後から参加した未束縛の Agent 付き Peer を検出した場合は先読み結果を破棄して、他スレッドが解決済みの定義を再利用（未解決分のみ `ListPeers` で束縛）した後に同一期限内で `GetSnapshot` を取り直します。明示的な `start_peer()` を経由しない前進方向の世代変化（`incarnation` 不一致、`connection_id` 増加、`schema` 不一致）を検出した Peer はその `Control` 上で持続的に無効化され、以降の読取りや並行読取りも古いメタデータを返さず `ControlError` でフェイルクローズします（無効化済み Peer への再読取りは追加 RPC 0 回、無関係な束縛済み正常 Peer は継続利用可能。暗黙の再束縛は非対応のため、明示的な実行中再起動は `start_peer()` を使うか、新しい `Control` 接続または新規 Run を使ってください）。`GetSnapshot` では `PeerValues.connection_id` に Hub の非ゼロ `ConnectionId` が入ります（`Watch` の `Update.values` と未知 Peer は `0`、切断中も `connected == false` のまま保持、終了後は `time.ended == true` で終了開始時点の接続 ID を保持し、終了前切断や未知は `0`）。古い `connection_id` の応答は今回だけ `stale-connection` で失敗させ、健全な束縛を汚しません。`sample()`・`step_until()`・`wait_until()` では、生存中または接続中の行で欠落・`0` の `connection_id` も `missing-id` で拒否します（終了済み Run は `not-running` で失敗します）。
- **停止不変確認（`GetSnapshotRequest.stable_stop`）:** `stable_stop=true`（`sample()` と `step_until()` のみ指定し、`snapshot()` や `wait_until()` は `false`）のとき、サーバーは `Hub::latest_of()` の前後で `TimeControl::state()` を読み直します（ロックはネストしません）。`available`・`paused`・`holding`・`running`・`ended`・`now_ns`・`time_epoch`・`time_step_ns`・`pause_target_ns` のいずれかが変化していれば、`ABORTED` と trailing metadata `vehicle-sil-reason: stop-changed` を返します（速度のみの変更は許可）。`settle_timeout_ms > 0` で待機ループをまたぐ場合も、最終的に採用する観測を含め毎回この検証を行います。時間制御がないサーバーでは両端とも `available == false` となり、`time.available == false` で正常応答します。
- **絞り込み前の全件検証:** 値を返す前、かつ `builtin=False` や CLI `--var` で絞り込む前に、対象 Peer 集合、`incarnation`、時刻整合性不変条件（`settled=True` には `consistent=True` と全 Peer 行の `settled=True` が必須、`consistent=True` には `time.available`・`time.paused`・`not time.ended` および接続中の仮想時間 Peer の全サンプル時刻 `<= time.now` が必須）、配列長（`len(values) == len(schema)`）、Protobuf `Value` の oneof 種別（`bool`/`integer`/`enum`/`real`、有限な `real`）、および `availability` をスキーマ全体と照合します。ワイヤー不整合や `builtin=False`・`--var` で隠れる変数の破損も必ず `ControlError` でフェイルクローズします。
- **利用状態と未採取・切断 Peer:** 接続中 Peer で全変数が利用状態未申告かつ配列が空のとき、`PeerSnapshot.availability` は全変数を `"active"` とします。明示の `"inactive"` / `"unknown"` は観測情報としてそのまま保持し、書き込みを禁止しません。利用状態未申告の Peer に対する非空配列、未申告変数への `"active"` 以外の状態、申告あり Peer での空・長さ違い・不正値などのワイヤー異常はすべて `ControlError` でフェイルクローズします。切断中 Peer は `values=None`・`availability={}`（`Snapshot.values` から除外）、接続中の未採取 Peer は架空の `0` を作らず `values=None`（`Snapshot.values` から除外、接続中 `availability` 辞書は保持）とし、変数宣言ゼロ（`schema == ()`）と定義未束縛を区別します。
- **単一期限とスレッド安全な `close()`:** 公開入口で単調時計の期限を 1 回だけ計算し、初回リリース確認・`ListPeers`・`GetSnapshot` / `GetValues`（サーバー `settle_timeout_ms` と gRPC 期限の双方）・デコード後の成功確定直前まで引き継ぎます（期限ちょうどまたは超過時は `DEADLINE_EXCEEDED`）。RPC・待機・デコード中に定義ロックは保持せず、並行 `close()` は進行中の読取りおよび結果確定を `ControlError`（`reason="closed"`）で中断します。

保証は、シミュレーションの時刻で動く Peer について、Server が時間を操作できる（`time.available`）ときのものです。

| `consistent` | 保証 |
|---|---|
| 真でも偽でも（動いている間も） | 値は時刻より古くありません。`time.now` より前に始まった各 Peer のステップの値は、すべて入っています。 |
| 真 | 時刻は `time.now` で止まっていて（`time.paused`）、どの値も `time.now` より後のステップのものではありません。 |
| 偽 | 動いている、終わっている、呼び出しの間に進んで後のステップの値が入った、のどれかです（値と時刻は、偽でも入っています）。 |

- 値のほうが時刻より新しいことはあります（読む間にシミュレーションが進んだ分）。
- `consistent` が真のとき、値は、止まっている時刻のものです（`time.now` より前のステップは全部、後のステップは 1 つもない）。
- `c.sim.step()`・`c.sim.run_until()`・`c.sim.pause()`（または `c.low.wait_paused()`）の後で呼び、その間にだれもシミュレーションを進めなければ、`consistent` は真です。
- 既定の `settle=False`（`settle_timeout_ms = 0`）では、ちょうど `time.now` に始まるステップの値が入っているかどうか決まりません（止まっている間に受信します）。どちらかは `Values.time` と `Snapshot.settled` でわかります。
- `settle=True`（`settle_timeout_ms > 0`、`timeout` で上限指定、既定 30 秒）を渡すと、Server は要求された接続済みの仮想時間 Peer のうち `step` と `sample_period` から `time.now` でサンプルを発行する予定の Peer すべてが届くまでイベント駆動で待機し、`settled == True` で返します。非整列な停止時刻、サンプルを打たないステップ（`sample_period > step`）、`--start-paused` の開始前停止（`running == False`）、切断済み Peer、Agent のない Peer、実時間の Peer では待機せず即座に返します。`Values.time` は常に各 ECU 自身の標本時刻を保持します（たとえば 30 ms で停止し 20 ms 周期の ECU が 20 ms の標本を持つ場合、`settled == True` でも `time.now == ms(30)`・`values[peer].time == ms(20)` となります）。待機中に予定 Peer が未着のまま期限が切れた場合は `DEADLINE_EXCEEDED` を返します。

前提と限界は、次のとおりです。

| 項目 | 内容 |
|---|---|
| 保証の前提 | ECU が値をステップの中から送信していることです（`ecu_main` で作った ECU は、そうします）。 |
| 前提が破れたとき | ランチャーが警告 `control-link-late-values` を表示し、`consistent` が真でも、値が欠けていることがあります。 |
| 「ステップの値」 | その時刻より前に読んだ最後のサンプルです（Agent が読むのは `sample_period` ごとで、ステップより長いことがあります）。 |
| 実時間の Peer（`peers()` の `virtual_time` が偽）の値 | 保証がありません（`consistent` と `settled` は、その値を見ずに決めます）。 |
| 切断された Peer | 古い最後の値は `GetSnapshot` や `GetValues` でライブ値として返しません（再接続後に新しいサンプルが届く前も同じ）。`GetSnapshotReply.values` では `snapshot` が省かれて `connected = false` となり、`GetValues` は `has_values = false`、Python の `snapshot().values` にも入りません（接続しているかは `snapshot().peers[name].connected` または `c.peers()` で確認します）。シミュレーション終了後（`time.ended == true`）の `GetSnapshot` では、終了開始時点で接続しており障害切断していない Peer のみ `connected = true` として最終確定 `snapshot`（および利用状態）を保持し、途中切断・障害切断した Peer は `connected = false` かつ `snapshot`・利用状態なしのままとなります。 |

`values` に入る Peer は、次のとおりです。

| 項目 | 内容 |
|---|---|
| Python の `values` | 値を持つ Peer だけが入ります（まだ値のない Peer、Agent のない participant、知らない名前は入りません）。 |
| gRPC のレスポンス（`GetSnapshotReply.values`）で、名前を挙げたとき | 挙げた順に 1 つずつです（同じ名前は 1 回）。 |
| gRPC のレスポンスで、名前を挙げなかったとき | Agent を持つ Peer を、名前の順に並べます。 |
| ライブ値のない Peer | `snapshot` がありません（まだサンプルがない、切断された、または再接続後に新しいサンプルが未着）。 |
| Agent のない名前 | `incarnation` も空です。 |
| 値の並び | その `incarnation` のスキーマ（`ListPeers`）の順です。 |

| 項目 | 内容 |
|---|---|
| ロール | `viewer` で呼べます。 |
| 1 回に挙げられる名前 | 1024 個までです（超えると `INVALID_ARGUMENT`）。 |
| レスポンスが 1 つのメッセージの上限（4 MiB）を超える | `RESOURCE_EXHAUSTED` です。メッセージのとおり、Peer を分けて呼びます（分けた呼び出しどうしの間に保証はありません）。 |

### 指定時刻の採取と条件待ち（`sample()`、`step_until()`、`wait_until()`）

時間を誰が進めるかで API を選びます。

| メソッド | 時間を進める主体 | `GetSnapshot` の指定 | 戻り値 |
|---|---|---|---|
| `c.sample(peer, *, at, timeout=None)` | 停止済みの一点（進行・丸めなし） | `settle=True`、`stable_stop=True` | 不変・`slots` 付きの `Sample`（`time_epoch: int`） |
| `c.step_until(predicate, *, peers, step, max_duration, collect=False, timeout=None)` | この試験だけ（単独進行） | `settle=True`、`stable_stop=True` | `StepUntilResult(matched, time, steps, snapshot, samples)` |
| `c.wait_until(peer, predicate, *, after=None, timeout=None)` | 外部システム・実時間実行（時間命令なし） | `settle=False`、`stable_stop=False` | 不変・`slots` 付きの `Sample`（`time_epoch=None`） |

指定時刻に ECU が実標本を発行したことの断定には、Timeline の保持値や ECU 周期の転記（`t % period == 0`、周期変更時に欠測を誤合格し得る）ではなく `sample()` を第一候補に使います。`snapshot()` の `settled` は採取予定の充足を表すため、より古い標本が返りえます（たとえば 30 ms 停止・20 ms 周期 ECU の標本は `settled == True` でも時刻が `20 ms` なので、`sample()` は `at=ms(30)` を `wrong-sample-time`、`at=ms(20)` を `wrong-stop` で拒否します）。`step_until()` は明示した非空の `peers` 全台で判定し（`peers=()` や `builtin` 絞込みは受け付けません）、初回成立なら進めません。`r.matched` を確認した後、成立時刻は `r.time`、根拠は `r.snapshot` を使います（述語内で時刻を保存しません）。上限の端では最後の 1 歩が短くなりえます。指定した全台が各判定点で採取できる設定を選んでください。実時間の外部連携には `wait_until()` を使い、前の `Sample` を `after` に渡します。仮想時間は一切進めず、より新しい観測を得たこと自体は原因を証明しません。

```python
from vehicle_sil_control import ms, s

# 1. sample(): assert an output at the current real settled pause (no stepping or rounding)
c.sim.run_until(ms(30))
eng = c.sample("Engine", at=ms(30), timeout=5.0)
assert eng.values["engine.speed"] >= 100, (eng.run, eng.peer, eng.time, eng.sequence)

# 2. step_until(): sole time progression, explicit non-empty peers, built-in bool predicate
# (from initial hold at 0 ms with Engine default throttle 20%, reaches 1000 rpm at 190 ms)
r = c.step_until(
    lambda snap: snap.values["Engine"].values["engine.speed"] >= 1000,
    peers=["Engine"],
    step=ms(10),
    max_duration=s(2),
    collect=True,
    timeout=5.0,
)
assert r.matched, (r.steps, r.time, r.snapshot.time.time_epoch)
reached_at = r.time
speed = r.snapshot.values["Engine"].values["engine.speed"]

# 3. wait_until(): poll latest sample in a running / external-time simulation
c.sim.resume()
before = c.wait_until("Engine", lambda v: v["engine.speed"] >= 0, timeout=5.0)
after = c.wait_until("Engine", lambda v: v["engine.speed"] >= 1100, after=before, timeout=5.0)
assert after.sequence > before.sequence
```

`Sample` は frozen・`slots` 付きの dataclass で、`run: str`、`peer: str`、`incarnation: str`、`connection_id: int`（正整数）、`sequence: int`（正整数）、`time: SimTime`、`values: Mapping[str, Number]`（読取り専用 `MappingProxyType`）、`time_epoch: int | None`（`sample()` は `int`、`wait_until()` は `None`）を持ちます。`StepUntilResult` はフィールド順 `(matched, time, steps, snapshot, samples)` を維持し、`__bool__` は `self.matched` を返します。`snapshot` と `samples` 内の辞書は読取り専用ビューなので、述語が書き換えて証拠を壊せません。

次の 2 点は確定済みの契約です。

- **進行競合は事後検出（`step_until()`）:** `step_until()` は通常の `Step(duration_ns)` → `WaitPaused` → `verify_stop` → 厳密な `GetSnapshot(settle=True, stable_stop=True)` を使用します（準備済み `Control` の定常経路は `S + n * (Step, WaitPaused, S)` で、毎歩の `GetTime`・`ListPeers` は 0 回）。`step_until()` 中は他から時間を動かさないでください。競合するとエラー（`stop-unverified`、`stop-changed`、`foreign-stop`）になるまでに余分に進むことがありますが、競合を `matched=True` や通常の `matched=False` に変換することはなく、自動再送・再計画・巻戻しもしません。
- **判定関数は組み込みの `bool` のみ（`step_until()` と `wait_until()`）:** 両 API の判定関数は同期・引数 1 つ・読取り専用で、各評価点で 1 回だけ呼ばれます。返すのは組み込みの `True` または `False`（`type(answer) is bool`）に限ります。`0`、`1`、`None`、文字列、`[]`、`[False]`、`(False,)`、ジェネレータ、awaitable、`numpy.bool_` などは暗黙の真偽変換・await をせず即座に `TypeError` とし、次の `Step`・再読取り・sleep・再評価を行いません。複数条件は `all(...)` / `any(...)` で集約します。述語内で投げられた例外は同じインスタンスのまま伝播します（呼出し側の `bool(result) == result.matched` は別の契約です）。

| ルール | 内容 |
|---|---|
| 明示的な `peers`（`step_until`） | 非空の `str` 列が必須です（`str`・`bytes`・空名・空列は送信前に拒否）。順序を維持して重複を除き、イテラブルは 1 度だけ消費します。`builtin` 引数はなく全信号を対象とします。対象外 Peer B の欠測・切断・再接続は明示対象 A の正常動作を妨げません。 |
| 初期保持と実行済み `0 ms` | `--start-paused` の初期保持（`holding=True`、全台未採取）では初回評価を省略します（`max_duration` が 1 格子未満なら 0 歩・`matched=False`・`samples=[]`）。初期保持中の部分採取や実停止中（実行済み `0 ms` を含む）の欠測は `wrong-stop` / `missing-sample` で失敗します。`sample()` は初期保持を常に `wrong-stop` で拒否します。 |
| 格子整列・`max_duration`・`future-pause` | `remaining = end_ns - now_ns`、`cap = (remaining // grid_ns) * grid_ns` と計算し、未丸めの `duration = min(step.ns, cap)` を `plan_step` へ渡します（非 ms 格子の食い違いは `unsupported-grid`、符号付き `int64` 溢れは `out-of-range`）。`pause_target > now`（`future-pause`）は**進行が必要なときだけ**検査するため、初回成立や `cap == 0` では予約を保ったまま 0 歩で終了します。 |
| `wait_until()` の単調性と `after` | `after` と同じ `run`・`peer`・`incarnation`・`connection_id` を要求します（時間制御や仮想時間は不要）。不正な `after`（型違い、`peer` 不一致、空 ID、非正の `connection_id`/`sequence`、非 `SimTime` や負時刻）は RPC 送信前に `TypeError`/`ValueError` になります。`after=None` では未採取の間は述語を呼ばず待機し、採取済みまたは `after` 指定後の欠測は `missing-sample`、`(sequence, time)` 同一は再評価を省略、`sequence`・`time` 後退や同 `sequence` での `time` 変化は `regression` になります。 |
| 単一の実時間期限 | 既定 `30.0` 秒の単調期限を初回 `Ping`・定義解決・ロック待ち・RPC・復号・述語実行・`wait_until()` の sleep（`min(0.010, remaining)`）で共有し、期限切れは `ControlError`（`DEADLINE_EXCEEDED`）になります。`collect=True` では評価したスナップショットだけを 1 度ずつ格納し（`samples[-1] is snapshot`）、`collect=False` では `samples == []` です。 |
| 実行の終わり | 終了済みの実行は `not-running` で拒否されます。`step_until()` では `max_duration` が達しうる時刻より後の `stop_at_ms` を設定してください。 |

| 結果・`ControlError.reason` | 意味と対応 |
|---|---|
| `matched=False` | `max_duration` 内で未到達（正常結果）。`r.steps`・`r.time`・`r.snapshot` を確認します。 |
| `wrong-stop` / `wrong-sample-time` / `missing-sample` | 停止点・採取周期・`samples` の整合不一致。値の補間や代用はしません。 |
| `not-paused` / `not-available` / `not-running` / `no-time-step` / `not-virtual` | 進行主体・ライフサイクル状態・対象の時計種別を確認します。 |
| `future-pause` | 未来の `pause_target > now` 予約が残っています。進行前に明示的に解除します。 |
| `unsupported-grid` | 非 ms 格子が整数 ms の `Step` 丸めと食い違っています。 |
| `stop-unverified` / `stop-changed` / `foreign-stop` | 競合操作または停止状態の変化（進行済みの可能性あり）。再送せず実状態を確認するか新 Run でやり直します。 |
| `TypeError`（判定の戻り値） | 述語が組み込みの `bool`（`True`/`False`）以外を返しました。複数条件は `all(...)` を使います。述語内の例外はそのまま伝播します。 |
| `connection-changed` / `incarnation-changed` / `run-changed` / `stale-connection` | 前 3 者は旧束縛を再利用しません。`stale-connection` は今回だけ失敗させ健全な束縛を汚しません。 |
| `regression` / `invalid-sequence` / `missing-id` / `run-missing` | 連番・標本時刻の後退、欠落／`0` の `connection_id`（旧サーバー）、または Run ID 欠落です。 |
| `CANCELLED` / `DEADLINE_EXCEEDED` / `UNAVAILABLE` | 通信・期限の失敗（`matched=False` と区別）。送信済みの時間命令を自動再送しません。 |

### タイムラインをオフラインで解析する（`Timeline`）

`Timeline` は、`vehicle_sil_launch run --timeline` が出力した `*.timeline.json`（形式 2・3・4。現行ライターは形式 4 を出力）を **gRPC なし**（`python -S` 対応）で解析します。ここで「gRPC 不要」と「ネイティブライブラリ不要」を区別してください。JSON のみ／旧形式のインライン `Timeline` 操作は Python 標準ライブラリだけで動作し、ネイティブライブラリを一切読み込みません（`can_log` がない場合は兄弟 `.canlog` を探索・オープンしません）。同様に `Serve` / `Launch` ラッパーも `python -S`（標準ライブラリのみ）で起動でき、`grpc` は `control()` 呼び出し時のみ、ネイティブ CAN ライブラリ（`vehicle_sil_can_log_c`）は `.canlog` 照会時のみ遅延読込します。

**壁時計変数の除外と比較結果の読み方（`is_wall_clock_variable()`、`diff_timelines()`）:**
- Python の `is_wall_clock_variable()` と TypeScript の `isWallClockVariable()` は同一の participant 接頭辞規約を共有します。名前内部の空白（例: `"Engine ECU"`）を許容し、非空名の前後空白は trim せず、空・空白のみ（Unicode `White_Space` + BOM `U+FEFF`）・ASCII C0/DEL・孤立サロゲート・先頭 `-`・予約名 `SimulationController` を拒否します。一致対象は `peer.speed` と `peer.app_time_max_us` のみで、決定的な組み込み変数（`ecu.connected`、`peer.steps`、`j1939.*`）は維持します。
- CLI `timeline diff` の終了コード `0` は比較完了を意味し、どちらの実行が合格したかは示しません（終了コードは不変）。`diff.identical == true` は比較対象の一致であり、両 Run の合格・全時刻の物理標本存在・同一根本原因の証明ではありません。両 Run の結果、必須変数、記録区間、欠落・破棄、期待総標本数（要求時）、必要な系列のみの `active` 可用性、独立期待観測を必ず確認し、必要な診断観測の欠測は `PASS` ではなく `INCONCLUSIVE` とします。
- `sampled` 系列は `samples="every_step"` 指定時でも変化点圧縮されます。`points` / `window.total` や実行全体の `samples` から特定区間の実採取回数を推測せず、厳密な時刻・回数には検証済み `Sample`、シナリオ判定証拠（`sample_ms`）、または独立した ECU ログを使ってください（[examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py)）。

`*.timeline.json` が最上位の `can_log` オブジェクトを宣言している場合は、移動・コピー・共有時に必ず `*.timeline.json` と `*.canlog` をペアで扱ってください。`Timeline.load(path)` は兄弟 `.canlog` ファイル（`can_log_path_for(path)`）へ `vehicle_sil_can_log_c` 経由で単一ハンドルにピン留めした `CanLogReader` を遅延接続し、その同一 OS ハンドル上で `clean_close`・保持メタデータ・`bytes`/`sha256`（存在時）を検証してから照会します。サイドカーが欠損・不完全/破損・不一致であれば `TimelineError` を送出するため、`summary()`、`window(include_can=True)`、`diff()`、`can_summary()`、`can_latest()`、`can_frames()`、`can_buckets()`、`can_j1939_messages()`、`can_j1939_message_detail()` はその実行が所有するバイナリリングログ全体だけを読み取ります。明示的なオフラインの `Timeline.load(path)` は `timeline_content` や `can_log` の `bytes`/`sha256` がない旧記録との互換性を維持し、特定 Run への帰属は保証しません（一方、`RunHandle.timeline()` / `Launch.timeline()` は `result["timeline_content"]` の一致と `.canlog` サイドカーの `can_log.bytes`/`can_log.sha256` を必須とします）。（`with Timeline.load(path) as tl:` または `tl.close()` で OS ファイルハンドルを即座に閉じます。`vehicle_sil_control.can_log.CanLogReader` と `diff_can_logs()` で `*.canlog` を直接解析することもでき、`vehicle_sil_can_log_c` C ABI を介して単一の C++ OS ファイルハンドル上で検証と `summary()`、`query()`、`buckets()`、`latest()`、`j1939_messages()`、`j1939_message_detail()`、`stats()`、`query_native()`、`diff_can_logs()` をサブプロセス起動やパス再オープンなしで実行します。`reader.native_library_path` で読み込み先を確認でき、`VEHICLE_SIL_CAN_LOG_LIB` で上書き可能です。ソースチェックアウトでは `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` で `vehicle_sil_can_log_c` を単体ビルドでき、ビルド済みツールアーカイブには `_native/` 配下に同梱されます。コマンドライン解析向けの独立した `vehicle_sil_launch can-log` CLI も引き続き利用できます。）ドリルダウンクエリ（`summary`、`window`、`stats`、`events`、`can_frames`、`can_summary`、`can_latest`、`can_buckets`、`diff`）は件数上限・総数・切り詰めフラグ付きの JSON シリアライズ可能な dict を返すため、全系列を一度に展開せずに段階的に調べられます（`value_at` と `availability_at` は単一のスカラー値・利用状態または `None` を返します）。

```python
from vehicle_sil_control import Timeline, diff_timelines

with Timeline.load("run.timeline.json") as tl:
    s = tl.summary()
    if s["failures"]:
        slice_data = tl.window(
            variables=["Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
            around_failure=True,
            before_ms=200.0,
            after_ms=100.0,
            limit=50,
        )
        print(slice_data["from_ms"], slice_data["to_ms"])
    print(tl.value_at("Engine.engine.speed", 300.0))

    # Page across empty scan-limited chunks and filter multiple PGNs via pgns=[...]
    after_seq = None
    frames = []
    while True:
        page = tl.can_frames(
            network="J1939_CAN",
            pgns=[0xF004, 0xFF10],
            from_ms=150.0,
            to_ms=350.0,
            after_seq=after_seq,
            scan_limit_chunks=16,
            limit=50,
        )
        frames.extend(page["items"])
        if not page["has_more"] or page["cursor_seq"] is None or len(frames) >= 50:
            break
        after_seq = page["cursor_seq"]
    print(len(frames), page["requested_evicted"], page["scan_limited"], page["retention"]["dropped_frames"])

delta = diff_timelines("before.timeline.json", "after.timeline.json", atol=1e-6)
print(delta["identical"], delta["variables"]["total"])
```

| シンボル / メソッド | 内容 |
|---|---|
| `Timeline.load(path)`、`Timeline.from_dict(data)`、`to_dict()`、`close()`、`faults`、`can_log`、`can_log_path` | 形式 2・3・4（`vehicle_sil_timeline` が `2`・`3`・`4`）を検証して読み込み、未対応の版（1 や 5 など）や v4 専用の `peer_generations` / `series[].gaps` を含む形式 2/3 入力は拒否します。形式 2/3 を正規版 4 へ正規化（形式 2 のステップ失敗 `steps[].failed` / `conditions[].value` の変換、`peer_generations[]`・`series[].gaps[]`・ステップ失敗・`can_evidence`・`series[].availability`・`limits.availability_*` の検証、`-0.0` の `0.0` 正規化、`started_at_ms == at_ms` と `can_evidence` 任意時刻項目の互換 `null` の省略統一）し、`to_dict()` は `peer_generations` や `series[].gaps` を保持したまま正規版 4 を出力します（下位版へ暗黙ダウングレードせず、`series[].availability` も往復保持）。未知の最上位キーは前方互換のため保持し、不正な入力や非標準 JSON 定数（`NaN`/`Infinity`）では `TimelineError` を上げます。`Timeline.load()` は JSON が `can_log` を宣言している場合のみ `can_log_path` を設定し（必須フィールドと存在時の `bytes`/`sha256` を検証し、初回 CAN 照会時にピン留めハンドルでサイドカーを照合、終了時に `close()` / `with` で閉じる）、`faults` は省略可能な `faults[]` 要素を `schema/timeline.schema.json` に従って検証・正規化したコピー（算出済みの `applied` を含む）を返し、`can_log` は省略可能な最上位 `can_log` メタデータ dict を返します。 |
| `summary(*, max_variables=50, max_events=10, max_can_ids=20, max_faults=50)` | メタデータ（`file`、`variant`、`params`、`time_step_ms`、`recorded_to_ms`、シナリオ成否・ステップ数）、失敗ステップの自己完結な条件（`watch.conditions` の添字を解決済みで、整形済み `expected_text` / `actual_text` と存在時の I/O 利用状態 5 項目 `expected_availability`・`actual_availability`・`availability_ms`・`availability_since_ms`・`availability_reason` を含む）と書込失敗、変数サマリ（`initial`、`final`、`min`、`max`、`changes`、`first_change_ms`、`last_change_ms`、`points`、`not_applied_count`）、ECU イベント集計と warning/error 抜粋、CAN フレーム集計（ネットワーク / ID / 標準 11-bit ID / 29-bit PGN 別。`can_log` が宣言されていれば検証済み `.canlog` の全保持チャンクを対象とするゼロ dict の `stats()` に委譲し、`source: "can_log" \| "inline_preview"` と `complete` を返す）、選択的通信障害サマリ（`faults`）、`limits` / 欠落警告を返します。 |
| `window(*, from_ms=None, to_ms=None, around_failure=False, before_ms=200.0, after_ms=100.0, variables=None, participants=None, include_events=True, include_can=False, include_not_applied=False, limit=200)` | 指定区間または最初の失敗時刻周辺の系列・イベント・重なる選択的通信障害 `faults`（半開区間 `[effective_start_ms, effective_end_ms)`、未適用時は要求区間）・任意で CAN フレーム（`can_log` が宣言されていれば検証済み `.canlog` に委譲）を切り出します。`bisect` による O(log N) の zero-order hold で `sampled.last_ms` の有効範囲を守り、`limits.dropped` 欠損区間をまたがずに区間開始時の保持値を算出し、重なる欠損区間を系列ごとの `dropped_gaps` に添え（利用状態を持つ `sampled` 系列には `initial_availability`・`limit` 上限付きの窓内 `availability` 遷移・`availability_total`・`availability_truncated`・重なる `availability_dropped_gaps` も付与）、dither の 3 列 `[at_ms, value, base]` を保持します。`not_applied_from` 以降の未反映点は `include_not_applied=True` を渡さない限り除外されます（有効時は `steps[].failed.writes[]` の 3 値 `applied`: `true` / `false` / `null` を保持します）。`limit` は **信号（系列）ごとの最大点数**（`limit_per_series`。およびイベント/CAN/障害の最大件数）で、トップレベルには `limit_per_series`・`total_points`・`truncated` を返します。 |
| `value_at(variable, at_ms, *, kind="sampled", include_not_applied=False)` | `"sampled"` または `"written"` 系列に対して O(log N) の zero-order hold スカラー値を返します。`at_ms` 以前に点がない場合、`kind == "sampled"` で `at_ms` が系列の `last_ms` を超えている場合、`series[].gaps` 観測不能区間の厳密な内側（または末尾開区間の `after_ms` より後）の場合、または `limits.dropped` 欠損区間内でその時刻ちょうどに記録点がない場合は `None` を返します。 |
| `peer_generations(participant=None)` | 省略可能な最上位 `peer_generations[]` の防御的コピー（`participant`、`generation`、`first_step_ms`、`first_step_origin`、`reconnects`）を返します。`participant` 指定時は該当 participant のみ（なければ `[]`）。 |
| `series_gaps(variable, source="sampled")` | `(variable, source)` に対する省略可能な `series[].gaps[]` の防御的コピー（`after_ms`、`before_ms`、`kind`、`from_generation`、`to_generation`）を返します（なければ `[]`）。確認済みの意図的停止を伴う形式 4 タイムラインでは `source="written"` にも `kind: "ecu_stopped"` ギャップが含まれます。 |
| `availability_at(variable, at_ms)` | `"sampled"` 系列に対する `at_ms` 時点の区分的定数の有効 I/O 利用状態（`"active"`、`"inactive"`、`"unknown"`、または `None`）を O(log N) で返します。`series.last_ms` には一切依存せず、`at_ms < 0`、`recorded_to_ms` 設定時に `at_ms > recorded_to_ms`、初回記録前または遷移記録なし、あるいは `limits.availability_dropped` の破棄区間内（`dropped_before_ms` が `None` の開区間を含む）の場合は `None` を返します。 |
| `stats(*, variables=None, participants=None, from_ms=None, to_ms=None, limit=None)` | 変数別統計を返します（数値型は `min`/`max` 付き、`bool`/列挙/文字列も安全に処理、`dropped_gaps`、および頭打ちか変化中かを判別できる `last_change_ms` 付き）。 |
| `events(*, participant=None, level=None, contains=None, from_ms=None, to_ms=None, limit=100)` | 構造化 ECU イベントを participant・レベル・部分文字列・時刻範囲で絞り込みます。 |
| `can_frames(*, network=None, networks=None, can_id=None, can_ids=None, can_id_prefix=None, extended=None, rtr=None, fd=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, from_ms=None, to_ms=None, from_ns=None, to_ns=None, after_seq=None, before_seq=None, direction="forward", scan_limit_chunks=None, limit=100)`、`can_summary()`、`can_buckets(..., exact=False)`、`can_latest(*, max_keys=4096)`、`decode_j1939_id(can_id)` | 記録された CAN フレームを絞り込み（`can_log` が宣言されていれば検証済みの兄弟 `.canlog` `CanLogReader` に委譲して欠損・不完全/破損・不一致なら `TimelineError` を上げ、`can_log` がない場合やメモリ上の `Timeline.from_dict()` ではインライン `can_frames[]` を使用）、保持サマリ（`can_summary()`）、等幅時間バケット集計（`can_buckets()`、`bucket_count` `1..500`。`exact=False` は無フィルターの内部チャンクを O(chunks) のヘッダ近似で集計しつつ `[from_ms, to_ms]` をまたぐ境界チャンクだけ復号し、`exact=True` は全チャンクを復号して厳密集計します）、および `(network, extended, id)` ごとの最新値集計（`can_latest()`、`.canlog` では C++ C ABI、`can_log` なしの `python -S` 下ではインライン `can_frames[]` により `prev_data` と `prev_dlc` を含む `{retention, entries, overflow}` を返し、`overflow` に `max_keys` 超過後の未登録 ID フレーム除外数を計上）を返します。数値完全一致（`can_id`/`can_ids`・`pgn`/`pgns`・`sa`/`sas`・`da`/`das`）に加え、GUI `/can` や `j1939` CLI と同じ 3 ルール 16 進前方一致の `can_id_prefix` / `pgn_prefix`（CLI では `--id-prefix` / `--pgn-prefix`）も利用できます。空ページ（`items == []`）を受け取ったときは、`scan_limited=True`（`has_more=True`、`cursor_seq != None` — 未走査のため継続走査が必要）、`requested_evicted=True`（**要求範囲**の欠落。録画全体の統計である `retention["dropped_frames"]` とは別）、および走査完了の該当なし（`scan_limited=False`、`has_more=False`、`requested_evicted=False`）を必ず区別してください。単数/複数値フィルター、ミリ秒または整数ナノ秒の時刻境界、単調増加 `frame_seq` カーソルページング（`after_seq`、`before_seq`、`direction="forward"\|"backward"`、返却 `items` は常に `seq` 昇順）、チャンク走査上限（`scan_limit_chunks`、`scan_limited` と `cursor_seq` を返却）、および `requested_evicted` 報告に対応します。`decode_j1939_id()` は 29-bit 拡張 ID のビットフィールド（`priority`、`pgn`、`pgn_hex`、`sa`、`sa_hex`、`da`、`da_hex`、`da_kind`、`pdu1`）を抽出します。PDU1（`PF < 240`）では `da` / `da_hex` に `PS`、`da_kind` に `"specific"`（`DA != 0xFF`）または `"global"`（`DA == 0xFF`）が入り、PDU2（`PF >= 240`）では `da` と `da_hex` が `None`（JSON では `null`）、`da_kind == "none"` になるため、`da=0xFF` は PDU1 Global フレームのみに一致して PDU2 には一致しません。 |
| `can_j1939_messages(*, network=None, networks=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, transport=None, transports=None, status=None, statuses=None, from_ms=None, to_ms=None, from_ns=None, to_ns=None, direction="forward", after_at_ns=None, after_seq=None, before_at_ns=None, before_seq=None, limit=500, scan_limit_chunks=None)`、`can_j1939_message_detail(first_seq)` | 検証済みの兄弟 `.canlog` サイドカーから `CanLogReader.j1939_messages()` / `j1939_message_detail()` を介して C++ 再構成済み 1 メッセージ = 1 行の J1939 メッセージ（シングルフレーム・BAM・RTS/CTS）を照会します（`can_log` を持たないインライン専用タイムラインでは `TimelineError` を送出）。再構成後オリジナルペイロード `pgn`/`pgns` と `pgn_prefix`、`transport`、`status`、複合 `(at_ns, first_seq)` カーソルに対応し、`can_j1939_message_detail(first_seq)` は完全な再構成ペイロード（`complete` 時 1〜1785 バイト、それ以外は `""`）と時系列の構成生フレーム `frames[]` を返します。信号デコードには `CanCodecRegistry.decode_j1939_message()`（生 CAN フレーム辞書には `decode_frame()` / `decode_summary_batch()`。手動構成時は `id` と `can_id` のどちらか一方のみを指定し、`extended` と `rtr` に `bool` を使用）を組み合わせます（[ランタイム信号デコード](j1939-codec.md#ランタイム信号デコードyamldbcpython-sdkgui-rest-api)）。 |
| `diff(other, *, atol=1e-9, rtol=0.0, variables=None, participants=None, exclude_wall_clock=True, max_variables=50, max_events=20, max_can=20, max_faults=20)`、`diff_timelines(before, after, ...)` | 共通区間 `[0, min(end_a, end_b)]` で `(variable, source)` 単位（`sampled` と `written` を独立比較し異種ソース同士は突き合わせない）にタイムスタンプ、`sampled.last_ms` の有効範囲、および欠損区間境界の和集合上で欠損区間を考慮した zero-order hold と `atol`/`rtol` による比較を行い、同じ変数・participant・壁時計フィルタの下で `availability` を持つ `source == "sampled"` 系列の状態履歴も `[0, common_end_ms]` 上（遷移時刻・`0.0`・`common_end_ms`・`limits.availability_dropped` 境界の和集合）で比較してトップレベル `availability` 差分ブロック（`items`、`total`、`limit`、`truncated`。各要素は `variable`、`first_divergence_ms`、`before_at_first`、`after_at_first`、`final_before`、`final_after`、`transitions_before`、`transitions_after` を持ち、遷移件数は `[0, common_end_ms]` 内の `series[].availability` 要素数を `state: null` 切断含め計上）を返します。さらに `variables`・`participants`・`exclude_wall_clock` フィルタにかかわらず、ステップ外のシナリオ失敗（`scenario_failure_diff`: `failed_at_ms`、`code`）および各ステップの判定根拠（`step_diffs[]` の `before_kind`、`before_text` / `after_text`（CLI では added/removed を片側表示、変更ステップで操作文が変わった場合は比較前後の時刻と操作文を対で表示）、`condition_diffs`—利用状態 5 項目 `before_expected_availability`/`after_expected_availability`、`before_actual_availability`/`after_actual_availability`、`before_availability_ms`/`after_availability_ms`、`before_availability_since_ms`/`after_availability_since_ms`、`before_availability_reason`/`after_availability_reason` を含む—、`write_diffs`、`before_failure_write` / `after_failure_write` と変数名、`can_evidence_diff` と `signal_diffs`）を比較します。`atol`/`rtol` は観測値・仮想時刻（`availability_ms` と `availability_since_ms` を含む）・書込み値のみに適用し、期待条件（`expected[]`）・識別子・件数・利用状態/理由文字列・デコード済み CAN 信号文字列は厳密比較します（`bool` と `int` を区別し、`-0.0` と `0.0` は同値扱い、`writes[].point` と `can_evidence.{seq, first_seq, last_seq}` は比較対象外）。`identical`（`max_variables == 0` でも `availability["total"] > 0` の場合、対象区間内に CAN フレームの追い出し・走査上限がある場合、またはシナリオ失敗・ステップ根拠に差がある場合は `False`）、終了時刻差、系列別の最初の乖離（`first_divergence_ms`、`max_abs_diff`、比較終端 `common_end_ms` 時点の `final_before` / `final_after`、および `[0, common_end_ms]` 内の最終観測値・時刻 `last_before` / `last_before_ms`・`last_after` / `last_after_ms`）、追加・削除変数、イベント・CAN 差分（併設 `.canlog` 同士はチャンク単位 CRC-32＋バイト一致高速スキップを備えたゼロ dict の `diff_can_logs()` に全チャンク委譲。`diff_can_logs()` を直接呼ぶ場合、`from_ns` と `to_ns` の両方を指定して `from_ns > to_ns` となる逆転時間範囲は `CanLogError` で拒否されます）、選択的通信障害 `faults` の差分を返します。人間向け `timeline diff` CLI は実際に不一致となった項目のみを表示（許容差内の数値差は非表示）し、`--json` は比較前後の文脈値をそのまま返します。なお、タイムライン比較の保証対象は標準・正規の記録生成経路（`vehicle_sil_launch run --timeline` 等）で出力された妥当な記録ファイルに限られ、手動改変や構造破損した記録は保証対象外です。 |

> **旧リーダーとの互換性:** 新規出力の `vehicle_sil_timeline: 4` ファイルは、観測不能区間をまたいで古い値を暗黙に引き継がないよう旧形式 2/3 リーダーに明示的に拒否されます。既存の `vehicle_sil_timeline: 3` ファイルは引き続き `v0.11.0` 以前のリーダーでも読み込めます（`series[].availability` と `failure.conditions[].*availability*` は無視されます）。

### CAN ログを書き出す（`can_export`）

`vehicle_sil_control.can_export` は、`.canlog` ファイル（または併設 `.canlog` が検証済みの `.timeline.json`）から絞り込んだ生 CAN フレームを Vector ASC（`.asc`）や薄い `CanFrameWriter` 契約を実装した独自形式へストリーミング書き出しします。Python 標準ライブラリだけで動作し（`python -S` 対応、gRPC 依存なし）、公開 `CanLogReader.query()` の順次ページングのみを使って `O(page_size)` の一定メモリで走査します（走査上限による空ページも自動で継続します）。

```python
from vehicle_sil_control.can_export import AscWriter, export_can_log

report = export_can_log(
    "run.timeline.json",  # または "run.timeline.canlog"、開いている CanLogReader / Timeline
    AscWriter(),
    "out.asc",
    network="J1939_CAN",
    from_ms=100.0,
    to_ms=500.0,
)
print(report.execution.written_frames, report.source_gaps.may_have_gaps, report.conversion.has_value_or_frame_loss)
```

| シンボル | 内容 |
|---|---|
| `CanFrame` | リーダーからライターへ渡す不変（`slots=True`）の生 CAN フレームです。`seq`、`at_ns`、`network`、`net_index`、`can_id`、`extended`、`rtr`、`fd`、`dlc`、`data: bytes` の 10 項目のみを持ちます（J1939 デコード結果・16 進 ID・浮動小数 ms は含めません。必要なら `decode_j1939_id(frame.can_id)` を呼びます）。 |
| `CanFrameWriter` | 最小の書き出しプロトコルです。`mode: Literal["text", "binary"]`、`begin(ctx: ExportContext, stream)`、`write_frame(frame: CanFrame)`、`finish() -> WriterSummary` を実装します。独自 TSV の実行可能例は [examples/can_export/export_tsv.py](../../examples/can_export/export_tsv.py)（`python -S` 対応）にあります。 |
| `iter_can_frames(reader, *, ...)` | 公開 `CanLogReader.query()` を通じて一致フレームを `seq` 昇順でストリーミングします。`network`/`networks`、`can_id`/`can_ids`、`extended`、`rtr`、`fd`、`pgn`/`pgns`、`sa`/`sas`、`da`/`das`、`da_kind`、`from_ms`/`to_ms`、`from_ns`/`to_ns`、`after_seq`、`before_seq`、`page_size=4096`、`scan_limit_chunks=None` に対応します。 |
| `export_can_log(source, writer, output, *, ...)` | `.canlog` パス、`.timeline.json` パス（`Timeline.can_log` / `can_log_path` と `open_and_verify_can_log()` でサイドカー所有権を検証し、欠損・破損・非正常終了・別 Run 不一致は明示的に失敗）、または開いている `CanLogReader` / `Timeline` を受け付けます。出力先が入力ファイル（シンボリックリンク・ハードリンク・相対パス・大文字小文字差異、`.timeline.json` の参照する `.canlog` サイドカーを含む）と同一実体を指す場合は開始前に拒否します。ファイル出力は出力先と同一ディレクトリの一時ファイルへ書き出し、フラッシュ・POSIX `umask` 準拠パーミッション設定・クローズ後に `os.replace()` で原子的に置換します。途中エラー時は一時ファイルを削除し既存の出力先ファイルを一切変更しません。 |
| `AscWriter(*, on_unsupported="error")` | 組み込みの Vector ASC（`.asc`）ライターです。`.canlog` の Network Table 添字 `0..N-1` を 1 始まりの ASC チャネル `1..N` へ決定的に対応づけ（`format_metadata["channel_map"]`）、決定的なエポックヘッダー日時 `Thu Jan 01 12:00:00.000 am 1970` を出力します。表現不能フレーム（負のタイムスタンプや `fd and rtr`）は既定（`"error"`）で `CanExportFormatError` を送出し、`"skip"` 指定時はスキップして `skipped_reasons` に計上します。 |
| `ExportReport`（`execution`、`source_gaps`、`conversion`） | 3 軸の JSON シリアライズ可能レポート（`to_dict()`）を返します。(1) `execution`（`complete`、`matched_frames`、`written_frames`、`skipped_frames`、`first_seq`、`last_seq`、`first_at_ns`、`last_at_ns`）、(2) `source_gaps`（共有関数 `vehicle_sil_control.can_log.assess_can_log_scope_loss()` による `SourceGapSummary`: `may_have_gaps`、`clean_close`、`requested_evicted`、`matching_networks_have_untimed_drops`、`matching_networks_untimed_dropped`、`recording_dropped_frames`、`recording_untimed_dropped`、`affected_networks`）、(3) `conversion`（`has_value_or_frame_loss`、`value_losses`、`skipped_frames`、`skipped_reasons`、`omitted_source_fields`、`assumed_target_defaults`、`format_metadata`）。 |

- **時刻不明ドロップ（`untimed_dropped`）と範囲欠落の扱い:** `untimed_dropped` は記録時に `event.timestamp < 0` で破棄されたフレームでありタイムスタンプを持たないため、`source_gaps` では要求時間範囲 `[from_ns, to_ns]` 内の確定欠落としてではなく、該当ネットワークにおける存在・件数（`matching_networks_have_untimed_drops` / `matching_networks_untimed_dropped`）および録画全体の件数（`recording_untimed_dropped`）として区別して報告します。ネットワーク固有の追い出し境界（例: `from_ns == retention.oldest_at_ns < network.dropped_before_ns`）や `from_ns` 省略時の先頭追い出しは共有 `assess_can_log_scope_loss()` で検出し、既存の `CanLogReader.query()["requested_evicted"]` の意味は変えません。
- **変換劣化と既定値補完の分離:** `AscWriter` では、`.canlog` に存在する情報の劣化（`timestamp_sub_us_rounded`、`classic_dlc_len_mismatch`）を `conversion.value_losses`、スキップ件数を `conversion.skipped_reasons`、ASC のフレーム行に格納先がない項目を `conversion.omitted_source_fields`（`["seq", "network_name_per_frame"]`）、`.canlog` v1 に元来存在しないため ASC 構文上固定規約で補った項目を `conversion.assumed_target_defaults`（`"header_epoch_date"`、`"direction_rx"`、および CAN FD 出力時のみ `"can_fd_brs_esi_zero"`）に分離し、既定値補完だけでは `has_value_or_frame_loss` を `true` にしません。
- **ASC 互換性の確認範囲:** 書き出した `.asc` ファイルは `python-can` の `ASCReader` による独立再読込で確認済みです（標準／拡張 ID、マルチバス、同時刻順序、RTR、CAN FD ペイロード、200,000 フレーム規模）。**Vector CANalyzer / CANoe**（およびその他商用・GUI ツール）の実機では**未確認**であり、特に CAN FD 行の表記はツール版によって差異が出る可能性があります。

## CLI

`--server`（既定は `VEHICLE_SIL_CONTROL_SERVER`、未設定時は `127.0.0.1:8510`）に、ランチャーのイベント `control_server` の `address`（人向けの出力では `control server at` の行）を渡します。`--token`（既定は `VEHICLE_SIL_CONTROL_TOKEN`）、`--root-cert`（既定は `VEHICLE_SIL_CONTROL_ROOT_CERT`）、`--run <ID>`（既定は `VEHICLE_SIL_CONTROL_RUN`）で、認証、TLS、コマンドの宛先の実行を指定します（[宛先の実行](#宛先の実行)）。`--run` 指定時は `PingReply.run == <ID>` を検証し、未指定時は同じチャネル上の初回 1 回の `Ping` で得た非空の `PingReply.run` を固定して送るため、未束縛のまま変更したり途中で別の実行へ切り替わったりしません（別起動の CLI は前回の実行を引き継がないため、復旧時の `operation <seq>` には `--run <ID>` を明示してください）。実行中シミュレーション向けのコマンドと gRPC の呼び出しの対応は、[呼び出しの一覧](#呼び出しの一覧)にあります。

- `--version`（`vehicle-sil-control --version` / `python -S -m vehicle_sil_control --version`）は `vehicle-sil-control <version>` を出力して終了コード 0 で終わります（標準ライブラリのみ、`python -S` 安全、gRPC 読み込みなし）。
- ビルド済みツールの `vehicle-sil-control` ラッパーは、オフラインの標準ライブラリコマンド（`timeline`、`--help`、`--version`）を `python -S -P`（`uv` へのフォールバックあり）で実行します。gRPC・YAML コマンドで依存関係が不足している場合は、`get_tools.py --setup-venv`（`tools/current/` や `tools/` に直接展開済みの同一バージョンもオフライン再利用可）、`VEHICLE_SIL_PYTHON` の指定、`python -m pip install --require-hashes -r "<tools>/python/requirements-control.txt"` の 3 通りの手順を表示します（[ビルド済みのツール](build.md#ビルド済みのツール)）。
- `--json` はサブコマンドの前後どちらでも指定でき、厳密な JSON（`watch` は 1 行 1 オブジェクトの NDJSON）を出力します。トップレベルの構造に注意してください: `peers --json` は各要素が `"participant"` キーを持つ JSON 配列を返し、`time --json` と `show --json` には `"run"` キーは含まれません（`set --json` と `operation --json` には含まれます）。
- `stop` は `--control-credentials` が有効なとき `admin` ロールのトークンが必要です（`operator` は一時停止・ステップ・書き込み・個別 peer の起動／停止を行えますが、全体の `stop` は `PERMISSION_DENIED` `"the role operator may not stop"` で拒否されます。なお、`vehicle-sil-reason: admin-required` は時間ロック実行で最後の仮想 ECU を個別 `StopPeer` で止めようとしたときの拒否理由です。[認証](#認証)）。
- `show <peer>` は `--no-builtin` と繰り返し指定可能な `--var <name>` を取り、サンプル時刻も表示します。
- `snapshot [peers...]` は `Control.snapshot()` でシミュレーション時刻と複数 Peer の値をまとめて読み（`--settle` 指定時のみ一時停止時刻の採取完了をサーバーで待機、既定は即時。`--no-builtin` は全件検証後に組み込み変数を除外、繰り返し指定可能な `--var <name>` または `--var <peer>.<name>` は同一観測から追加の `ListPeers` なしで検証・絞り込みし未知の変数名は終了コード 2。`--json` は `run`・`time`・`consistent`・`settled`・`values` と、`connection_id`・`settled`・`sample_ns`・`sequence`・`availability` を含む `peers` を出力）、`operation <seq>` は `c.low.operation(seq)` で書き込み操作の現在の状態を読みます（復旧時は `--run <ID> operation <seq>` で元の実行を指定します）。
- `set` は SDK と共通の低水準送信・照会経路を単一期限で使い、`late` の既定は `reject`（`--apply-late` で `apply_next`）、`--wait` の既定は `queued`（`none|queued|done`）で、シミュレーション時刻を自動で進めません。十進整数字句（`010` → `10` のように先頭ゼロを含むものも十進）は 10 進数として解釈し、明示基数（`0x`/`0o`/`0b`）は既存規則に従います。64 ビット整数範囲外や非有限浮動小数は接続前に終了コード 2 で拒否します。失敗時もテキスト・`--json` 双方に `run`・`seq`・対象別結果（`applied_writes: null`・`0`・`N` を区別）を出力し、終了コード 1 で終わります。
- `step` と `run-until` は `c.sim.step()` / `c.sim.run_until()` と同じ規則で実停止を検証します。`pause` の `--wait` なしは `Pause` の受付結果のみを表示し（`c.low.pause(at=...)`）、`--at-ms` なしの `pause --wait` は `c.sim.pause()` 相当（実停止まで待機）、すでに一時停止中での `pause --at-ms T --wait` は自動再開せず現在時刻で予約 `pause_target` が成立したことを確認して表示します。`watch` は `--no-values` と `--count`、`stop` は `--reason` を取ります。
- `can` は `--record-can` 付きで起動した実行のライブ CAN リングバッファを照会します（Viewer ロール。gRPC は遅延インポートされ、`--help` と純粋な引数検証は `python -S`・gRPC なしで動作します）。既定モードは生ワイヤーフレームを絞り込み（`--network`、`--id`、`--extended`/`--standard`、`--rtr`/`--no-rtr`、`--fd`/`--no-fd`、`--pgn`、`--sa`、`--da`、`--da-kind`、`--from-ms`、`--to-ms`、`--after-seq`、`--before-seq`、`--direction forward|backward`、`--scan-limit-chunks`、`--limit` 最大 `2000`）、排他モードとして `--summary`（リング保持・ネットワーク別破棄統計）、`--buckets <N>`（`1..500`、`--exact` 併用可）、`--latest`（`(network, extended, id)` ごとの最新フレーム、`--max-keys <N>` `1..65536` とクライアント側 `--network` 絞り込み可）を備えます。生クエリと `--latest` では繰り返し可能な `--codec <NETWORK>=<FILE>`（`.dbc`/`.yaml`/`.yml`/`.json`。`--network` が 1 つだけのときはファイル名単独も可）と `--dbc-mode {auto,raw,j1939}` が使えます。なお `can --pgn` は **生 29 ビットフレームのヘッダー PGN**（TP.CM `0xEC00` / TP.DT `0xEB00` など）に一致し、再構成後ペイロード PGN の絞り込みには `j1939 --pgn` を使います。
- `j1939` はライブ CAN リングバッファから再構成済み J1939 メッセージ（シングルフレーム・BAM・RTS/CTS を 1 メッセージ = 1 行）を照会します（Viewer ロール、gRPC 遅延インポート、オフライン `timeline j1939` と JSON・デコード仕様が完全一致）。一覧モードでは繰り返し可能な `--network`、再構成後オリジナル PGN の `--pgn`、`--pgn-prefix`、`--sa`、`--da`、`--da-kind`、`--transport {single,bam,rts_cts}`、`--status <11 種>`、`--from-ms`/`--to-ms`（`at_ms` または RTS/CTS の `ack_at_ms` のいずれかが窓内に入るメッセージに一致）、複合 `(at_ns, first_seq)` カーソル（`--after-at-ns`/`--after-seq`、`--before-at-ns`/`--before-seq`、`--direction`、`--scan-limit-chunks`、`--limit` 最大 `2000`）で絞り込め、16 バイト超ペイロードは `data_preview` + `data_truncated: true` でコンパクト化します（`--full-data` なしでは `frames[]` と 16 バイト超 `data` を省略、`--codec` はコンパクト化前の完全ペイロードに対してデコード）。`--detail <FIRST_SEQ>`（一覧用の絞り込み・ページング引数とは排他）は完全な再構成ペイロード、時系列の構成生フレーム `frames[]`、`--codec` デコード（未完了／中断転送では `status: "transfer_incomplete"`・`signals: []`）、および `evicted` / `partial_frames_evicted` を返します（未検出かつ未追い出しは終了コード `1`、追い出し済みは追い出し詳細を出して終了コード `0`）。
- `timeline <summary|window|stats|events|can|j1939|export|diff>` は **gRPC パッケージ不要**（`python -S` 対応）で `*.timeline.json`（`timeline can` / `timeline j1939` / `timeline export` では `*.canlog` も）をオフライン解析します。JSON のみ／旧インラインのタイムラインは Python 標準ライブラリだけで読め、バイナリ `.canlog`（および `can_log` を宣言したタイムライン）では `vehicle_sil_can_log_c`（`tools` に同梱。ソースからは `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` で単体ビルド）を遅延読込します。移動・共有時は `*.timeline.json` と `*.canlog` を必ずペアで扱ってください。`timeline can <file>` は `*.timeline.json`（JSON が `can_log` を宣言している場合のみ兄弟 `.canlog` を検証して接続し、欠損・破損・不一致ならエラー終了）と `*.canlog` の両方を直接受け付け、ライブ `can` と同じ生フレームフィルター（`--rtr`/`--no-rtr`、`--fd`/`--no-fd`、`--codec`、`--dbc-mode` を含む）、`--summary`、`--buckets <N>`（`--exact` 併用可）を提供します（複数の生 PGN 指定には Python SDK の `pgns=[...]` または生 `.canlog` に対する `vehicle_sil_launch can-log query` を使用。`--da 0xFF` は PDU1 Global フレームのみに一致して PDU2 を除外し、矛盾する `--da` と `--da-kind` の組み合わせは終了コード 2）。`timeline j1939 <file>` は `.canlog` または検証済み `.timeline.json` サイドカーに対しライブ `j1939` と同一の一覧／詳細・`--codec` 契約を提供します（`can_log` なしのインライン専用 `.timeline.json` は終了コード 1 で拒否）。`timeline window --limit` は**信号ごとの上限**（`limit_per_series`、および系列ごとの利用状態遷移件数）であり、`timeline summary` は利用状態失敗の詳細、`timeline window` は窓内の利用状態遷移、`timeline diff` は `availability_diffs` と `condition_diffs` の利用状態変化も出力します。`timeline can` やライブ `can` で空ページが返っても `scan_limited: true` と `cursor_seq` があれば未走査のため `--after-seq <cursor_seq>`（逆順は `--before-seq`）で継続走査してください。
- `timeline export <file> --format asc -o <out|->` は `*.canlog` またはサイドカー検証済み `*.timeline.json` から、絞り込んだフレームを Vector ASC（`.asc`）へ書き出します。`timeline can` と同じフィルター（`--network`、`--id`、`--extended`/`--standard`、`--pgn`、`--sa`、`--da`、`--da-kind`、`--from-ms`、`--to-ms`、`--after-seq`、`--before-seq`）に加え、`--on-unsupported error|skip` と `--json`（ファイル出力時に 3 軸 `ExportReport` JSON を標準出力へ出力）を受け付けます。`-o -`（標準出力）と `--json` の併用は開始前に終了コード 2・標準出力 0 バイトで拒否され、入力ファイルや併設 `.canlog` サイドカーを指す出力先も書き出し前に拒否されます。

```sh
export VEHICLE_SIL_CONTROL_SERVER=ctrl-pc:8510 VEHICLE_SIL_CONTROL_TOKEN=... VEHICLE_SIL_CONTROL_ROOT_CERT=server.crt
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100   # 既定は全員が積むまで待つ（--wait done で反映まで。書き込み失敗時は終了コード 1）
python -m vehicle_sil_control set Body body.gear=drive                    # 列挙変数は項目名（数値・真偽値でない値）でも整数でも書ける
python -m vehicle_sil_control --run <ID> operation 1 --json                  # query the exact run for recovery
python -m vehicle_sil_control run-until 500
python -m vehicle_sil_control step 10
python -m vehicle_sil_control speed 1        # 実時間。max でできるだけ速く
python -m vehicle_sil_control watch --peer Body --count 10 --json
python -m vehicle_sil_control can --summary --json
python -m vehicle_sil_control can --network CAN1 --pgn 0xEC00 --json
python -m vehicle_sil_control can --latest --network CAN1 --codec raw.dbc --json
python -m vehicle_sil_control j1939 --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json
python -m vehicle_sil_control j1939 --detail 3 --codec CAN1=wide20.dbc --json
python -m vehicle_sil_control stop

# Offline timeline analysis (zero gRPC, python -S safe; binary .canlog loads vehicle_sil_can_log_c):
python -S -m vehicle_sil_control --version
python -S -m vehicle_sil_control timeline summary run.timeline.json
python -S -m vehicle_sil_control timeline window run.timeline.json --var Engine.engine.speed --around-failure --limit 50 --json
python -S -m vehicle_sil_control timeline stats run.timeline.json --participant Engine
python -S -m vehicle_sil_control timeline events run.timeline.json --level error
python -S -m vehicle_sil_control timeline can run.timeline.json --pgn 0xF004 --da-kind none --json
python -S -m vehicle_sil_control timeline can run.timeline.json --network CAN1 --id 0x100 --codec raw.dbc --json
python -S -m vehicle_sil_control timeline can run.timeline.canlog --summary --json
python -S -m vehicle_sil_control timeline can run.timeline.canlog --after-seq 500 --scan-limit-chunks 16 --json
python -S -m vehicle_sil_control timeline j1939 run.timeline.json --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json
python -S -m vehicle_sil_control timeline j1939 run.timeline.json --detail 3 --codec CAN1=wide20.dbc --json
python -S -m vehicle_sil_control timeline export run.timeline.json --format asc -o run.asc --network J1939_CAN --from-ms 100 --to-ms 500 --json
python -S -m vehicle_sil_control timeline diff before.timeline.json after.timeline.json --json
```

### CAN / J1939・信号デコードの 4 データソース対応表

4 つの CAN 観測・記録ソースは、C++ `CanRingLog` / `.canlog` に裏付けられている箇所では同一のワイヤーフレーム・J1939 コーデック仕様を共有し、バイナリリングログが存在しない経路では機能境界を明示します（ブラウザ `/can` の操作手順は [gui.md](gui.md)、GUI と CLI の並列ウォークスルーは [CLI（ライブ `can` / `j1939`・オフライン `timeline can` / `timeline j1939`）](j1939-codec.md#cliライブ-can--j1939オフライン-timeline-can--timeline-j1939) を参照してください）。

| 機能 | 管理下のライブ Run（`--record-can --control`） | サーバー保持の保存済み録画（`.canlog` / 検証済み `.timeline.json`） | 外部モニター（`vehicle_sil_launch monitor`） | ローカルのインラインタイムライン（`can_log` なし `.timeline.json`） |
|---|---|---|---|---|
| **生 CAN 照会・絞り込み・`--latest`** | **対応**: CLI `can`（query / `--summary` / `--buckets` / `--latest`）、Python `Control`、GUI `/can` | **対応**: CLI `timeline can`（`python -S`）、`vehicle_sil_launch can-log`、Python `CanLogReader` / `Timeline`、GUI `/can` | **生テールのみ**: GUI `/can` の 4,000 フレームメモリバッファ（`.canlog` / gRPC リングなし） | **プレビューのみ**: インライン `can_frames[]`（最大 10k/バス・合計 20k）を `timeline can`（`python -S`）/ GUI `/can` で参照 |
| **再構成済み J1939 検索（single + BAM + RTS/CTS）** | **対応**: CLI `j1939`、Python `Control.query_can_j1939_messages()`、GUI `/can` J1939 モード | **対応**: CLI `timeline j1939`（`python -S`）、Python `CanLogReader.j1939_messages()` / `Timeline.can_j1939_messages()`、GUI `/can` J1939 モード | **非対応**（単一フレームの 29 ビット ID デコードのみ。TP 再構成なし） | **非対応**（`timeline j1939` は終了コード 1。単一フレーム 29 ビット ID デコードのみ） |
| **単一 J1939 メッセージ詳細（1〜1785 B 全ペイロード＋構成生フレーム）** | **対応**: CLI `j1939 --detail <FIRST_SEQ>`、Python `Control.get_can_j1939_message_detail()`、GUI `/can` インスペクタ（リング周回時は `evicted` / `partial_frames_evicted` を報告） | **対応**: CLI `timeline j1939 --detail <FIRST_SEQ>`、Python `CanLogReader.j1939_message_detail()` / `Timeline.can_j1939_message_detail()`、GUI `/can` インスペクタ | **非対応** | **非対応** |
| **信号デコード（`--codec` DBC/YAML/JSON、8 B 超 TP、64 ビット文字列 raw、中断抑制）** | **対応**（Raw・J1939 とも `CanCodecRegistry` / `/api/can-codecs/*`） | **対応**（Raw・J1939 とも `CanCodecRegistry` / `/api/can-codecs/*`） | **Raw CAN のみ**（`can_id` 定義のみ。TP 再構成行なし） | **Raw CAN のみ**（`timeline can --codec` / `CanCodecRegistry.decode_raw`。TP 再構成行なし） |
| **ASC 書き出し＋件数・欠落レポート** | **実行中は非対応**（未確定リング。Run 終了後に保存済み `.canlog` から書き出し） | **対応**: GUI `/can`（**ASC エクスポート**、`POST /api/runs/{run_id}/can/exports`）、CLI `timeline export --format asc`（`python -S`）、Python `export_can_log()` + `AscWriter` | **非対応**（`.canlog` なし） | **非対応**（`export_can_log`・GUI 書き出しともバイナリ `can_log` が必須） |

既知の制約:
- **生 `can --pgn` と再構成 `j1939 --pgn` の違い:** `can --pgn` と `timeline can --pgn` は生 29 ビットワイヤーフレームのヘッダー PGN に一致するため BAM / RTS-CTS フレームは TP.CM `0xEC00`・TP.DT `0xEB00` として現れます。再構成後のオリジナルペイロード PGN（`0x1FF20` や `0xEF00` など）で絞り込むには `j1939 --pgn` / `timeline j1939 --pgn` を使います。
- **ライブリング保持とオフラインファイルの違い:** ライブ `can` / `j1939` は実行中の `CanRingLog` を参照します（`--record-can` が必要。サーバー上限は `limit <= 2000`・`scan_limit_chunks <= 256`）。リングが周回すると `requested_evicted`・`retention.dropped_frames` が欠落を報告し、`j1939 --detail` は `evicted: true` または `partial_frames_evicted: true` を返します。
- **オフラインの gRPC ゼロ境界:** `python -S -m vehicle_sil_control --help`、`can --help`、`j1939 --help`、および全 `timeline` サブコマンドは `grpc` を一切インポートしません。ライブ `can` / `j1939` も CLI 引数検証が通った後にのみ gRPC を遅延インポートします。

## エラー

呼び出しの失敗は、gRPC の状態コードで返ります。Python では例外 `ControlError` になります。

| `ControlError` のメンバー | 内容 |
|---|---|
| `code` | gRPC の状態コードです。 |
| `reason` | Server が理由を付けて拒否したときの語（trailing metadata の `vehicle-sil-reason`: `run-changed`、`run-required`、`scenario-running`、`outside-real-time`、`stop-changed` と、今はできない時刻のコマンドのほかの理由）、またはクライアント側の検証失敗理由（`stop-unverified`、`foreign-stop`、`stale-connection`、`missing-id`、`wrong-stop`、`wrong-sample-time`、`missing-sample`、`regression`、`invalid-sequence`、`future-pause`、`unsupported-grid` 等。[指定時刻の採取と条件待ち](#指定時刻の採取と条件待ちsamplestep_untilwait_until) を参照）です（なければ空）。 |

| 状態コード | 返るとき |
|---|---|
| `INVALID_ARGUMENT` | 引数のエラーです（範囲の外の速度、0 以下のステップ、`snapshot()` の名前が 1024 個を超える、または `QueryCanFrames` / `GetCanBuckets` / `GetCanLatest` / `QueryCanJ1939Messages` / `GetCanJ1939MessageDetail` の不正なフィルター・カーソル・`max_keys`・`first_seq` 引数）。 |
| `FAILED_PRECONDITION` | 今はできない呼び出しです（一時停止していないときの `step`、終わった後の `Stop`、引き継ぎ前のシナリオの実行中の書き込み、外につながっていて実時間を保つ実行での一時停止や速度の変更）か、サーバーと別の実行宛ての呼び出し（`run-changed`）や、実行が必須のサーバーへの実行を名乗らない呼び出し（`run-required`）です。Python のクライアントは、別の vehicle-sil のリリースのサーバーにも出します。 |
| `UNAUTHENTICATED` / `PERMISSION_DENIED` | `--control-credentials` が有効なときに、Bearer トークンが欠落・不正（`UNAUTHENTICATED`）またはロールが不足（`PERMISSION_DENIED`）しています。 |
| `CANCELLED` | 待っている間に、サーバーが閉じました（`WaitPaused`。シミュレーションが終わったときは、ふつう `FAILED_PRECONDITION` と `not-running` で断られます）。 |
| `DEADLINE_EXCEEDED` | 呼び出しの実時間期限が切れました（`Control.watch(..., timeout=...)` や応答遅延など）。 |
| `RESOURCE_EXHAUSTED` | `snapshot()` のレスポンスが、1 つのメッセージの上限（4 MiB）を超えました。 |
| `UNIMPLEMENTED` | そのアドレスは gRPC に答えますが、vehicle-sil の Control Server ではありません（その呼び出しがない）。 |
| `UNAVAILABLE` / `NOT_FOUND` | サーバーへ接続できないか、`values()` / `snapshot()` 中に Peer が再起動し続けているとき（`UNAVAILABLE`）、または `peer(name)` で指定した名前の Peer がないとき（`NOT_FOUND`）。 |

シナリオの実行中（`after_scenario: "pause"` で引き継ぐ前）の書き込みは、`reason` が `scenario-running` です。

| Python の例外と警告 | 出るとき |
|---|---|
| `ControlError` | 呼び出しが失敗しました（`code` と `reason` に失敗の内容が入ります）。 |
| `WriteError` | `ControlError` のサブクラスです。`c.write()`、`c.low.submit_write()`、`Operation.raise_for_status()` で書き込みが失敗したか適用を検証できなかったときに上がります（下の `WriteError` を参照）。 |
| `LaunchError` | ランチャーが結果を出力せずに終わったか、待つイベントが来ないまま実行が終わりました。 |
| `ServeError` | `LaunchError` のサブクラスです。常駐 `serve` のコマンド（`prepare`、`start`、`status`、`run_scenario`、`wait_scenario`）が拒否・時間切れになったか、常駐ランチャーが起動失敗または予期せず終了しました（`reason` に `"trace-enabled"`、`"busy"`、`"scenarios-not-allowed"`、`"scenario-busy"`、`"scenario-check-failed"` などの拒否・失敗コードが入ることがあります）。 |
| `TimelineError` | `ValueError` のサブクラスです。タイムラインファイルが読めない、形式 2・3・4 でない、構造が不正、またはクエリ引数が不正なときに上がります。 |
| `CanLogError`、`CanExportError`、`CanExportFormatError` | `CanLogError`（`ValueError` のサブクラス）は不正／破損 `.canlog`、サイドカー検証の不一致、または不正な CAN クエリ引数で上がります。`CanExportError`（`CanLogError` のサブクラス）は書き出し時の検証失敗、入力と同一実体の出力先拒否、ライター件数不整合で上がり、`CanExportFormatError`（`CanExportError` のサブクラス）は `on_unsupported="error"` 下で出力形式が表現できないフレームに遭遇したときに上がります。 |
| `ControlWarning` | `peers()` を呼んだとき、Server がシミュレーションの状態を読めていません。 |

### 構造化された `WriteError` と復旧

`WriteError`（`ControlError` のサブクラス）は、部分適用や既に起きた作用を隠さず、盲目的な自動再送も起こさずに既知の事実を保持します。

| `WriteError` の属性 | 型／値 | 意味 |
|---|---|---|
| `stage` | `"preflight"` \| `"submit"` \| `"queued"` \| `"advance"` \| `"stop"` \| `"done"` | 失敗が発生した段階です。 |
| `outcome` | `"not-sent"` \| `"refused"` \| `"reported"` \| `"unknown"` | 当該段階での判定です（`Write` 送出前のみ `"not-sent"`、受理前の明示拒否は `"refused"`、確定した対象失敗は `"reported"`、送達・停止・完了を立証できない場合は `"unknown"`）。 |
| `seq` | `int \| None` | サーバーが発行した操作番号が判明していればその値、未判明なら `None` です。 |
| `operation` | `Operation \| None` | `seq` に対応付けられた最後の検証済み `Operation`（別 `seq`・別要求の応答では上書きされません）、未取得なら `None` です。 |
| `failed` | `list[Target]` | 当該段階で不成立だった宛先の一覧です（`"not-sent"`・`"refused"`・`"unknown"` では空になりえます。`failed` が空でも成功ではありません）。 |
| `code`、`reason` | `grpc.StatusCode`、`str` | `ControlError` から継承します。元の通信／gRPC 例外は `__cause__` に連鎖されます。 |

```python
from vehicle_sil_control import WriteError, ms

try:
    op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(10), timeout=2.0)
except WriteError as err:
    print(c.run, err.stage, err.outcome, err.seq, err.operation)
    if err.seq is not None:
        # Inspect the same run explicitly rather than blindly retrying:
        latest = c.low.operation(err.seq)
        print(latest)
    raise
```

- 失敗した書き込みを盲目的に自動再送しないでください。`stage` が `"preflight"` を越えた後（または `outcome == "unknown"`）は、一部または全宛先にすでにキュー済み・適用済みの作用が残っている可能性があります（キュー済みの入力は後の `Step` や `Resume` で発効しえます）。
- 対象 Run がまだ開いており `err.seq is not None` であれば、**同じ Run** に対して `c.low.operation(err.seq)`（CLI では `python -m vehicle_sil_control --run <ID> operation <SEQ>`）で状態を照会してください。不明な `seq` を推測したり別の Run へ切り替えたりしないでください。不成立の試験をやり直すときは新しい Run を起動します。

## 制限

| 項目 | 制限 |
|---|---|
| 時間の操作（一時停止、ステップ実行、速度）で止まる Peer | 仮想時間で同期している Peer だけで、実時間の Peer は動き続けます。 |
| 速度を指定したときの遅れ | シミュレーションが実時間に遅れても、後から追いつこうとはしません。 |
| ない操作 | リセット、participant の起動と再起動、CAN/LIN のチャネルの選択はありません。 |
| サーバーが扱う実行 | 1 回の実行だけで、実行が終わると閉じます。`serve` では、実行ごとに別のサーバーがあります。 |
| 値の購読 | 最新値です（読む前に来た新しい値で置き換えます）。 |

- 速度を指定して遅れたときは、遅れた分だけ後ろにずれたまま、指定の速度で進みます（[internals/virtual-time.md](../internals/virtual-time.md#how-lateness-is-measured) の「How lateness is measured」）。
- participant の失敗は、実行の結果（`Launch.wait()`、`RunHandle.wait()`）で読みます。実行が開いている間は、シミュレーションの状態（`watch(simulation=True)` の `failed_participant` と `failure_reason`）にも出ます（[シミュレーションの状態](#シミュレーションの状態watchsimulationtrue)）。シミュレーションが終わった後、`not-running` で断られた時間の呼び出しも、どの participant がなぜ失敗したかを言います。ただし、それは実行の終わりのすぐ後にサーバーを閉じるまでです（[実行が終わるとき](#実行が終わるとき)）。
- CAN / J1939 の生フレームを取りこぼしなく記録するには、`ecu_main` の ECU では `spy::Scope::on_frame` または `ecu.can().on_frame()` を使います（同一プロセス内で `Peer` や `LocalBench` を直接使う場合は `Peer::tap()` / `TapPort` も利用できますが、`Ecu` からは呼べません）。SIL Kit の `TraceSinks` は CAN ではそのまま使えません。同梱の `PcapFile` / `PcapPipe` は Ethernet 専用で CAN フレームに対して例外を投げ、`Mdf4File` には vehicle-sil に同梱されていない Vector 外部拡張 `SilKitExtension_Mdf` が必要です。

| 上限（Server の既定） | 値 |
|---|---|
| 1 回の `write()` の書き込み | 4096 個まで |
| 1 回の `snapshot()` の Peer の名前 | 1024 個まで |
| 同時に待つ呼び出しと購読 | 合わせて 256 本まで |

## 関連するドキュメント

| 知りたいこと | ドキュメント |
|---|---|
| 手順を追って、値を読み書きし、時間を止めて進める | [信号を外から操作する](howto/operate-signals.md) |
| ほかの PC から接続する手順（証明書の作り方） | [複数の PC で動かす](howto/multi-pc.md) |
| 保証の詳細（反映の時刻、順序、上限、スレッド） | [internals/control.md](../internals/control.md) |
| イベントと標準入力のコマンド | [simulation-events.md](simulation-events.md) |
| 時間の軸の記録（`--timeline`）と JSON 形式 | [timeline.md](timeline.md) |
| シナリオの実行中にクライアントができること | [scenario.md](scenario.md) の「実行中に変数を見る」 |
| ブラウザで値を見て操作する | [gui.md](gui.md) |
