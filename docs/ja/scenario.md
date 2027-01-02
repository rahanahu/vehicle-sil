# シナリオ（`vehicle_sil_launch run --scenario`）

[English](../scenario.md)

シナリオのファイルの形式と、実行したときのルール（時刻、条件が見る値、結果、指摘のコード、出力）のリファレンスです。手順を追って試すときは、ガイド「[シナリオでテストを書く](howto/scenario-tests.md)」から始めます。

| 調べたいこと | 節 |
|---|---|
| キー、値と条件の書き方 | [ファイルの形式](#ファイルの形式) |
| 手順が始まる時刻と終わる時刻 | [時刻](#時刻) |
| 条件が見る値 | [値の見え方](#値の見え方) |
| 書き込みが反映されるステップ | [書き込み](#書き込み) |
| 波形の種類とキー | [波形で動かす（`wave`）](#波形で動かすwave) |
| 細かい揺れを重ねる（`dither`） | [細かい揺れを重ねる（`dither`）](#細かい揺れを重ねるdither) |
| `ramp` と `wave` の横の `expect` | [動かしている間ずっと確認する](#動かしている間ずっと確認する) |
| CAN・J1939 メッセージとデコード済み信号のアサーション（`codecs`、`expect_can`） | [CAN・J1939 のアサーション（`codecs`、`expect_can`）](#canj1939-のアサーションcodecsexpect_can) |
| 1 つのシナリオを複数の機種、要求、設定ファイルで使う | [シナリオを使い回す](#シナリオを使い回す) |
| パラメーター、機種、手順のスキップ | [機種とパラメーター](#機種とパラメーター) |
| 手書き・テンプレート＋ケース・GUI 記録の 3 つの書き方の比較 | [シナリオの 3 つの書き方を比べる](#シナリオの-3-つの書き方を比べる) |
| 合否の決まり方、実行したときの指摘のコード | [結果](#結果) |
| 照合の指摘のコード | [照合（`check --scenario`、`run --scenario` の最初）](#照合check---scenariorun---scenario-の最初) |
| 人向けの出力、JSON のキー | [出力](#出力) |
| 合否を決める値と、知らない値の読み方 | [結果を決める値](#結果を決める値) |
| `--control` と一緒に使う | [実行中に変数を見る（`--control`）](#実行中に変数を見る--control) |
| 使えない引数、できないこと | [一緒に使えない引数と制限](#一緒に使えない引数と制限) |
| ランチャーがどの機能を持つかと、手元のバイナリの確認方法 | [ランチャーの機能の名前（`features`）](#ランチャーの機能の名前features) |

### どの機能を使えばよいか

初めてシナリオを書く場合は、実行できる例・`check` / `run` の出力・失敗の読み方を順にたどれる [シナリオでテストを書く](howto/scenario-tests.md) から始めてください。目的に合う機能へ直接移動するには、次の表を使います。

| 目的 | 使う機能 | 参照先 |
|---|---|---|
| 実行できる例で基礎から順に学ぶ | ステップバイステップガイド | [シナリオでテストを書く](howto/scenario-tests.md) |
| 信号の設定、ランプ・波形入力、条件待ち、出力の確認 | `set`、`ramp`、`wave`、`dither`、`wait_until`、`expect`（`within_ms`、`hold_for_ms`） | [ファイルの形式](#ファイルの形式)、[値の見え方](#値の見え方) |
| 実行時の条件を満たすときだけ `set` で書き込む（`< P` 境界、`set` 専用） | `set` の `if:` | [条件付き `set`（`if`）](#条件付き-setif) |
| 直前 1 標本からの変化を検出する（`changed`、`rising`、`falling`） | `expect` / `wait_until` の `{ transition: ... }` | [条件](#条件) |
| 複数の単一比較のうち少なくとも 1 つに一致させる | `expect` / `wait_until` の単層 `any:` | [条件](#条件) |
| 再利用可能な状態付き・複数 ECU 横断の読取専用 `real` 信号を計算する | 派生変数プラグイン（`--derived`、`--allow-derived-plugin`） | [派生変数プラグイン](derived-plugins.md) |
| 相対時間の入力・確認サイクルを固定回数繰り返す | `repeat` | [手順の反復（`repeat`）](#手順の反復repeat) |
| ECU の電源断・プロセス再起動（初期状態・新世代）をテストする | `stop`、`start` | [ECU の個別起動と停止（`start`、`stop`）](#ecu-の個別起動と停止startstop) |
| ECU プロセスと状態を保ったままバス通信だけを遮断する | `ecu.connected`、`ecu.bus.<net>.*`、または `faults` | [ECU をバスから切断する](#ecu-をバスから切断する) |
| Raw CAN・J1939 フレームやデコード済み信号を直接確認する | `codecs`、`expect_can` | [CAN・J1939 のアサーション（`codecs`、`expect_can`）](#canj1939-のアサーションcodecsexpect_can) |
| 機種・パラメーター・ケース・テンプレートでシナリオを使い回す | `params`、`cases`、`template`、`only`、`absent: true` | [機種とパラメーター](#機種とパラメーター) |
| 適応ループ、任意の分岐（`else` や `set` 以外の分岐）、複数 Run 横断スイープを行う | Python Control SDK（`vehicle_sil_control`） | [信号を外から操作する](howto/operate-signals.md) |
| インストール済み `vehicle_sil_launch` が対応する構文とフラグを確認する | `version --json`、`check --help`、`check --scenario-only` | [対象バイナリの対応機能を確認する](#対象バイナリの対応機能を確認する) |

シナリオは、決まった手順で ECU の変数に値を設定し、結果を確認するファイルです。`vehicle_sil_launch run <設定ファイル> --scenario <シナリオ>` は、シミュレーションを起動し、シナリオを最後まで進めて止め、終了コードで合否を返します。そのまま自動テストになります。

同じビルド、同じ設定ファイル、同じシナリオなら、結果（どの手順が、どの仮想時間に、どの値で成功したか、失敗したか）は同じです。判定に使うのは、仮想時間と、ECU が送る値だけです。実時間の待ちやタイムアウトは使いません。そのため、PC の速度、`speed`、ECU の処理の重さでは変わりません。実行中に時間を動かしても（一時停止、ステップ実行、速さの変更、`run_until`。[実行中に変数を見る（`--control`）](#実行中に変数を見る--control)）変わりません。

これが成り立つのは、次のときです。

- 参加するものがすべて仮想時間で動き（`--describe` が、どの ECU にもタイムステップを報告する）、シミュレーションの外につながるものがありません（`--connect` も、有効な `role: bridge` の participant もない）。外につなぐものは、`check --json`（と `run --json` の `check`）の `time_lock.because` に出ます。外につながった実行は実時間で動き、入力が毎回違うので、結果が同じになることは約束しません。
- ECU 自身が、実時間や乱数に頼らず、値を自分のステップの中で送ります（そうでなければ、実行は警告 `control-link-late-values` を出します）。時刻の同期の外にあるものの動き（タイムステップのない ECU、`describe: false` の participant、設定ファイルにない participant）は、結果を変えることがあります。このうちランチャーが知っているのは、タイムステップのない ECU だけです（注記 `unsynchronized-time-changed`）。
- ビルドが同じです。`sine`、`chirp`、`lag` の整数への丸めは、OS やコンパイラーによって 1 ずれることがあります（[値の決まり方](#値の決まり方)）。

controller のタイムステップ（`time_step_ms`）、`incomplete` の実行、`stop_at_ms` で終わった実行には、それぞれ例外があります。[timeline.md](timeline.md) の「実行を時間の軸で記録する（`--timeline`）」を見てください。

シナリオが使う変数は、`ecu_main` で作った ECU が宣言したものと、組み込みのバス接続変数 `ecu.connected` および `ecu.bus.<net>.{connected,tx,rx}` です（[ecu-executable.md](ecu-executable.md#組み込みのバス接続変数) の「組み込みのバス接続変数」）。名前は `vehicle_sil_launch check --json` の `participants[].variables` でわかります。実行時に追加される `peer.*` および `j1939.<net>.*` 監視変数は Control API とブラウザの GUI 専用であり、`--describe` には含まれず、シナリオからは読むことも書くこともできません（[control-api.md](control-api.md#peer-と変数の情報peerswatch) の「Peer と変数の情報（`peers()`、`watch()`）」）。gRPC は使いません（Control Server のないビルドでも動きます）。

このドキュメントでは、シナリオの `steps` に書く 1 項目を「手順」と呼びます。「ステップ」は、ECU や controller が仮想時間を 1 回進める単位のことです。

## 例

[examples/ecu_main/scenarios/throttle_step.yaml](../../examples/ecu_main/scenarios/throttle_step.yaml) は、[examples/ecu_main](../../examples/ecu_main) の Engine と Dashboard のシナリオです。

```yaml
vehicle_sil_scenario: 2
name: throttle step
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - after_ms: 50
    expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }
    hold_for_ms: 100
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
  - ramp: { Engine.engine.throttle: { to: 0, over_ms: 200 } }
  - expect: { Engine.engine.speed: { le: 1000 } }
    within_ms: 100
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml   # 照合だけ
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

実行したときの標準出力です。participant の行と、手順ごとの行（`[vehicle_sil_launch] scenario: line 10: ...: ok at 330 ms`）は、標準エラーに出力されます。

<!-- vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario scenarios/throttle_step.yaml (throttle step): 6 steps

run: the simulation ran until the scenario was over (705 ms) and ended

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

`at` は、その手順の結果が決まった仮想時間です（下の「結果」）。シナリオが終わった 705 ms で実行は止まります。

### ECU をバスから切断する

`<participant>.ecu.connected` に `false` を書くと、その ECU は、動いたまま、すべてのバスから切断されます。送信したフレームはバスに出ず、バスのフレームも受信しません。`true` を書くと戻ります（[internals/execution.md](../internals/execution.md#disconnecting-from-the-bus-ecuconnected) の「The `Ecu` class」の「Disconnecting from the bus (`ecu.connected`)」）。通信の相手がいなくなったことを、ほかの ECU が正しく検出するかをテストできます。

[examples/ecu_main/scenarios/engine_disconnect.yaml](../../examples/ecu_main/scenarios/engine_disconnect.yaml) は、300 ms に Engine を切断し、Dashboard が回転数の途絶を検出することを確認します（`dashboard.engine_lost`。回転数を 300 ms 受信しなければ true）。続けて Engine を戻し、回復することを確認します。

```yaml
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Engine.ecu.connected: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

実行中に特定 1 本のバス `<net>`（CAN、LIN、Ethernet）だけを方向別（送受信 `connected`、送信のみ `tx`、受信のみ `rx`）に抜線・再接続したいときは、`wait_until` 後の条件連動抜線を含め、シナリオ `steps:` の `set:` や Python Control SDK、ブラウザ GUI の通常変数操作から `<participant>.ecu.bus.<net>.{connected,tx,rx}` に `false` / `true` を書き込みます。

```yaml
steps:
  - wait_until: { Dashboard.dashboard.engine_speed: { ge: 1000 } }
    timeout_ms: 500
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

`simulation.yaml` を書き換えずに、模擬バス側で固定の仮想時刻区間 `[from_ms, until_ms)` にわたって CAN 通信を選択遮断したいときは、シナリオファイルの最上位キー `faults` に直接記述します（`check`・`run`・`test` のいずれでも使えます）。バス側 `faults` と ECU 側ゲート（`ecu.bus.<net>.*` / `ecu.connected`）の使い分け、`announce_again()` の挙動、`CanBusSimulator` 併用時の注意点は [simulation-run.md](simulation-run.md#バス側-faults-と-ecu-側ゲートの使い分け) の「バス側 `faults` と ECU 側ゲートの使い分け」を参照してください。

## ファイルの形式

共通の YAML 1.2 Core 入力契約（[yaml-input-contract.md](yaml-input-contract.md)）に従う YAML（または `.json` ファイルでは JSON）です。設定ファイルとは別のファイルにします。旧版シナリオの形式バージョンを上げる前に、`python3 -m vehicle_sil_control migrate-check <file>` で差分を確認してください。

形式の広げ方は次のとおりです。

- 新しい言葉（キー、手順、条件）は、バージョン（`vehicle_sil_scenario: 2`）を上げずに足します。足した言葉は、`vehicle_sil_launch version --json` の `features` に出ます（[ランチャーの機能の名前（`features`）](#ランチャーの機能の名前features)）。
- ファイルは閉じています。ランチャーが知らないキーはエラー（`unknown-key`）です。古いランチャーは、新しい言葉を黙って読み飛ばさずに断ります。
- 言葉の意味が変わるとき、言葉がなくなるとき、既定値が変わるときは、バージョンを上げます。古いバージョンのファイルは `format-version` で断ります。

### 最上位のキー

| キー | 必須 | 意味 |
|---|---|---|
| `vehicle_sil_scenario` | はい | 形式のバージョンで、`2` です（`.json` ファイルでは旧 JSON 形式 `1` も引き続き受理）。 |
| `name` | いいえ | シナリオの名前です（出力に表示されます）。 |
| `samples` | いいえ | シナリオが値を読む ECU が、値を送る頻度です。`every_step`（既定）か `as_sent`。[ECU が値を送る頻度](#ecu-が値を送る頻度samples)にあります。 |
| `only` | いいえ | このシナリオを実行する機種の名前の並びです（`only: [small, medium]`。書かなければ、どの機種でも実行します。[機種を限定する](#機種を限定するonly)）。 |
| `params` | いいえ | パラメーターの既定の値（名前 → 値）です（手順の値の位置に `${name}` と書いて使います。[パラメーター](#パラメーターparamsname)）。 |
| `cases` | いいえ | 名前付きの実行ケース（`<名前>: { params?, only? }`）です。ケースごとにパラメーターを上書きし、必要に応じて `only` を絞り込みます（[名前付きケース](#名前付きケースcases--case)）。 |
| `inputs` | いいえ | 入力ごとの宣言（変数 → `{ dither: <波形> }`）です。シナリオの始めから、その入力に細かい揺れを重ねます（[細かい揺れを重ねる](#細かい揺れを重ねるdither)）。 |
| `end_ms` | いいえ | シナリオが終わる仮想時刻（ミリ秒、`0` ～ `10^12`、省略可）。すべての手順が成功したとき、`end_ms` まで進んでから終了します。手順の静的な終了時刻より前にはできません。 |
| `faults` | いいえ | CAN の選択的な通信障害ルール（`network`、`participant`、任意の `controller`、`direction`: `tx`/`rx`/`both`、`from_ms`、`until_ms`）。`simulation.yaml` を書き換えずにシナリオファイル単体で `check`・`run`・`test` に使えます。[CAN 選択通信障害注入](simulation-config.md#can-選択通信障害注入faults)を参照。 |
| `codecs` | いいえ | `expect_can` 手順のために CAN ネットワークへ紐付ける CAN・J1939 信号コーデック定義ファイル（`{ network, file, dbc_mode? }`）の配列です。`simulation.yaml` の `networks[].codecs` と統合されます。[CAN・J1939 のアサーション（`codecs`、`expect_can`）](#canj1939-のアサーションcodecsexpect_can)を参照。 |
| `steps` | はい | 手順の並び（1 つ以上）で、上から順に進みます。 |

### 手順のキー

1 つの手順には、動作を 1 つと、時刻を書きます。`ramp` と `wave` にだけは、`expect` を並べて書けます（[動かしている間ずっと確認する](#動かしている間ずっと確認する)）。

| 動作 | 書き方 | すること |
|---|---|---|
| `set` | `set: { <変数>: <値>, ... }` | 値を設定します。 |
| `ramp` | `ramp: { <変数>: { to: <値>, over_ms: <ms>, from: <値> }, ... }` | `over_ms` の間、値を直線で動かします（`from` は省けます）。 |
| `wave` | `wave: { <変数>: { <波形>: { ... }, around: <値>, for_ms: <ms> }, ... }` | 決まった波形（`sine`、`square` など）で値を動かします（[波形で動かす](#波形で動かすwave)）。 |
| `dither` | `dither: { <変数>: { <波形>: { ... } }, ... }`、`dither: { <変数>: none }` | その時刻から、入力に重ねる揺れを替えます。`none` は外します（[細かい揺れを重ねる](#細かい揺れを重ねるdither)）。 |
| `wait_until` | `wait_until: { <変数>: <条件>, ... }` | 条件が成り立つまで待ちます。 |
| `expect` | `expect: { <変数>: <条件>, ... }` | 手順の時刻に、条件が成り立つことを確認します。 |
| `expect_can` | `expect_can: { network: <net>, j1939\|raw: { ... }, match: first\|any, expect?: { ... } }` | CAN ネットワークを監視し、`within_ms` の間に一致する J1939 または Raw CAN メッセージ（および任意のデコード済み信号の期待値）を確認します。[CAN・J1939 のアサーション（`codecs`、`expect_can`）](#canj1939-のアサーションcodecsexpect_can)を参照。 |
| `start` | `start: <participant>` | 停止中または待機中（`enabled: false`）の管理下仮想時間 ECU を新しい世代として起動します。登録済み participant のリテラル名のみ指定できます（[ECU の個別起動と停止（`start`、`stop`）](#ecu-の個別起動と停止startstop)）。 |
| `stop` | `stop: <participant>` | 稼働中の管理下仮想時間 ECU を正常停止し、その ECU に対するシナリオの操作状態を終了します。登録済み participant のリテラル名のみ指定できます（[ECU の個別起動と停止（`start`、`stop`）](#ecu-の個別起動と停止startstop)）。 |
| `parallel` | `parallel: { branches: [ { steps: [ ... ] }, ... ] }` | 固定長の枝を同じ開始時刻から同時に実行します（[固定時間の並列枝（`parallel`）](#固定時間の並列枝parallel)を参照）。 |
| `repeat` | `repeat: <回数>` と `steps: [ ... ]` | 相対時間の手順リストを、固定の正整数回数だけ読込時に事前展開します（[手順の反復（`repeat`）](#手順の反復repeat)を参照）。 |
| `template` | `template: <パス>` | シナリオテンプレートファイル（`vehicle_sil_scenario_template: 2`）の手順を展開します。[手順テンプレート](#手順テンプレートtemplatevehicle_sil_scenario_template)にあります。 |

| 動作と一緒に書くキー | 書ける動作 | 意味 |
|---|---|---|
| `name` | どれでも | 手順につける任意の名前です。実行結果や失敗メッセージに表示します。空文字や空白のみ、および制御文字は書けません。文字列内で `${name}` のパラメーター展開が使えます。 |
| `at_ms` | どれでも | 手順の時刻です（仮想時間、ミリ秒、0 以上）。 |
| `after_ms` | どれでも | 手順の時刻を、前の手順が終わった時刻からのミリ秒（0 以上）で書きます。 |
| `after_steps` | `set`、`ramp`、`wave` | 手順の時刻を、前の手順の予定終了時刻からの対象 ECU ステップ数（0 以上の整数、`n × P` の固定ミリ秒遅延へ変換）で書きます。`at_ms`・`after_ms` と同時指定できません（[時刻](#時刻)）。 |
| `if: { <変数>: <条件>, ... }` | `set` | 手順開始時に送信窓 `(P, P + tick]` の境界 `P` 未満の最新必要標本で 1 回だけ判定するガード条件です。`template` 呼び出しを含む他の全動作および静的時刻 `0` では拒否されます（[条件付き `set`（`if`）](#条件付き-setif)）。 |
| `params` | `template` | テンプレートが宣言した `parameters` へ渡す引数（`名前: 値`）です。 |
| `steps` | `repeat`（必須） | `repeat` で繰り返す空でない相対時間の手順リストです（内部に `at_ms` は書けません）。 |
| `timeout_ms: <ms>` | `wait_until`（必須） | この間に条件が成り立たなければ、失敗です。 |
| `within_ms: <ms>` | `expect`、`expect_can`（必須） | `expect` では `[T, T + within_ms]` の間に 1 度でも成り立てば成功です。`expect_can` では一致する CAN・J1939 メッセージを待つ両端含む仮想時刻区間 `[T, T + within_ms]` を指定します。どちらも成功した時点で次の手順へ進みます。 |
| `hold_for_ms: <ms>` | `expect` | `[T, T + hold_for_ms]`（両端を含む）のすべてのサンプルで成り立つことを確認します。直後に監視対象の変数を `set` で変える場合は 1 ECU ステップ以上の `after_ms` を付けてください（[値の見え方](#値の見え方)）。 |
| `expect: { <変数>: <条件>, ... }` | `ramp`、`wave` | 動かしている間ずっと（手順の時刻から終わりまで）、条件が成り立つことを確認します。 |
| `undersampled: ok` | `wave`、`dither` | その手順の波形が ECU のステップより細かくても、照合で指摘しません。 |

`at_ms`、`after_ms`、`after_steps` のいずれもない手順は、`after_ms: 0` と同じです。`at_ms`、`after_ms`、`after_steps` は同時指定できません。待つ手順（`wait_until`、`within_ms` つきの `expect`、`expect_can`、`start`、`stop`）より後ろには `at_ms` を書けません（`check` が `[scenario-time]` で拒否するため、`after_ms` または `after_steps` を使ってください。[時刻](#時刻) を参照）。

`within_ms` の区間は、その手順の時刻 `T` を起点とする `[T, T + within_ms]` です。`at_ms` のない連続した手順は前の手順の終了時刻（`after_ms: 0`）から始まるため、待ち区間は同じ `T` を起点にせず直列に積み上がります。

```yaml
steps:
  - at_ms: 100
    set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

この例では、2 つ目の手順は `T = 100 ms` から `[100, 600]` を待ちます。330 ms で成り立って 340 ms に終わると（[時刻](#時刻)）、3 つ目の手順は `T = 340 ms` から `[340, 540]` を待ちます。

### 変数と値

変数は `<participant>.<変数名>` と書きます。最初の `.` までが participant の名前で、残りが ECU の中の変数名です。変数名に `.` があってもかまいません（participant `Engine` の `engine.speed` は `Engine.engine.speed`）。

値は、変数の型に合わせて書きます。

| 変数の型 | 値の書き方 |
|---|---|
| bool | `true` か `false` |
| integer | 整数（16 進でも書けます） |
| real | 数（10 進だけ） |
| enum | 項目の名前か値（値は 16 進でも書けます） |

16 進（`0x1F`）のルールは次のとおりです。

| 項目 | ルール |
|---|---|
| 書ける位置 | integer と enum の、`set` の値、`ramp` の `from`・`to`、`wave` の値、条件の値と、その位置に入るパラメーター（`params`、`--param`）です。 |
| 書けない位置 | real の値、時間、`amplitude`、`tolerance` は 10 進だけです。 |
| 接頭辞と大文字小文字 | 小文字の `0x` のみを使います（`0x1F`）。大文字の `0X1F` は `yaml-number-spelling` で拒否されます（同名の enum 項目名を指定する場合は `"0X1F"` と引用します）。 |
| 引用符 | 囲みません（`"0x1F"` は文字列で、数を引用符で囲んだときと同じエラーです。同名の enum 項目を除く）。 |
| 符号 | 付けません（`-0x10`・`+0x10` は拒否されます。負の値は 10 進で書きます）。 |
| 出力 | 手順の文と結果は 10 進で表示します（`0x1F` を `set` した手順は `= 31`）。 |
| 範囲の外のエラー | 16 進と 10 進の両方を表示します（`is 0x65 (101), outside its range`）。 |

書き込める変数は、宣言の種類で決まります。

| 変数の種類 | 書き込み | 読み出し（条件） |
|---|---|---|
| 入力 | `set`、`ramp`、`wave` で書き込めます。 | できます。 |
| Parameter | 時刻 0 の `set` でだけ書き込めます（最初のステップの前に反映されます）。動的シナリオ（`run_scenario`）ではステップ 0 がすでに過ぎているため照合時に拒否されます。 | できます。 |
| 出力 | 書き込めません。 | できます。 |

`set`、`ramp`、`wave` の値は、変数の範囲（`min`、`max`）の中にします（`integer` と `enum` は項目名・数値のどちらも `2^53` 超で丸めずに厳密な整数境界で判定します）。`set` と `enum`（`points`、CSV、名前、数値、継承値）は 64 ビット符号付き整数（`int64_t`）の全範囲に対応しますが、`integer` 変数の `ramp`、`wave`、`dither` は 32 ビット符号付き整数の範囲 `-2147483648` から `2147483647`（`int32_t`）を扱います（これより大きい 64 ビット整数には `set` を使います）。重ね合わせのない整数端点の `integer` `ramp`・`points` の線形補間は有理数の最近接丸めと一致します。小数端点の整数波形は方向を正規化して積和演算（`std::fma`）で評価するため正逆の対称時刻で一致しますが、任意の小数端点や重ね合わせ全般に対する十進有理数の厳密計算は保証しません。`ramp` を使えるのは integer と real だけです（integer は四捨五入します）。`wave` は、波形ごとに使える型が決まっています。

### 条件

条件は比較だけです。値をそのまま書けば「等しい」で、マッピング（`{ ge: 1700 }` の形）で次の演算子を書けます。

| 演算子 | 成り立つとき | 使える型 |
|---|---|---|
| `eq` | 等しい | どの型でも |
| `ne` | 等しくない | どの型でも |
| `ge` | 以上 | integer、real |
| `le` | 以下 | integer、real |
| `gt` | より大きい | integer、real |
| `lt` | より小さい | integer、real |
| `near` と `tolerance` | 差が `tolerance` 以下 | integer、real |

- 1 つの変数に複数の演算子を書くと、全部が成り立つことが条件です（`{ ge: 1700, le: 1900 }`）。
- 1 つの手順に複数の変数を書くと、全部の変数の条件が成り立つことが条件です。
- 定数の代わりに `{ variable: <participant>.<変数> }` を書くと、上の全 7 演算子および等値の省略形で、別の変数の実行時サンプル値と比較できます。

```yaml
  - expect:
      Dashboard.dashboard.engine_speed:
        near: { variable: Engine.engine.speed }
        tolerance: "${max_lag_rpm}"
      Dashboard.dashboard.engine_lost: { ne: { variable: Engine.ecu.connected } }
```

- 変数間比較の型ルール: `integer` と `real` は互いに全 7 演算子で比較できます（64 ビット整数同士および整数と倍精度実数の比較で `2^53` 超の精度落ちを起こしません）。`bool` 同士は `eq`・`ne`、`enum` 同士は `(name, value)` の集合が順序を除いて厳密一致するときに `eq`・`ne` で比較できます（基底の整数値が一致している場合は `simulation.yaml` の `variables.<名前>.map` で項目名や共通の部分集合を揃えられます）。同じ変数同士の自己比較はエラー（`scenario-value`）で、`variable:` の中では `${name}` のパラメーター展開は使えません（`scenario-param`。`tolerance` には `"${name}"` を使えます）。四則演算やインラインの `scale`・`offset`、一般の `not`、入れ子の `any`・`all`、過去時刻の参照はありません。
- **単層 OR（`any:`）**: 単独の `expect` と `wait_until` では、1 変数・1 比較の要素を並べた非空配列 `any:` を書くことで、**すべての枝に健全で新鮮な有限値の観測がある評価点**においていずれか 1 つ以上の枝が成り立てば合格にできます。

```yaml
  - at_ms: 100
    expect:
      any:
        - Engine.engine.speed: { lt: 10 }
        - Engine.engine.speed: { gt: 20 }
  - wait_until:
      any:
        - Engine.engine.speed: { ge: 1700 }
        - Dashboard.dashboard.engine_speed: { ge: 1700 }
    timeout_ms: 500
```

  - **構文規則と静的拒否（`check`）**: `any:` は `expect:` / `wait_until:` マップの唯一のキーでなければならず（他キーとの混在は拒否）、値は非空配列とし、各要素は単一の `<participant>.<変数>` に定数スカラーまたは 1 つの比較演算子（`{ near: ..., tolerance: ... }` や `${param}` を含む）だけを対応付けます。入れ子の `any:`・`all:`・`not:`、1 要素内の複数キー、1 要素内の複数比較演算子（`{ ge: 10, le: 20 }`）、`availability:`、`transition:`、`{ variable: ... }`、条件付き `set` の `if:` 句内の `any:`、`ramp`・`wave` 横付けの `expect:`、および `samples: as_sent` はすべて照合時に拒否されます。一般の `not:` は追加しません（否定には `ne` を使います）。`any:` 内のいずれかの変数が `absent: true` または選択した variant で除外された participant に属する場合、片枝だけを削除せず手順全体をスキップします。
  - **健全観測の規則（`samples: every_step`）**: ある枝が真であっても、別枝の不健全（切断・停止中の ECU、`every_step` 下の欠測や古いサンプル、初回ステップ未観測、起動・再起動直後の値未到着、`NaN`/`Inf`、`--derived` 変数の `Invalid`・未観測状態）を隠蔽しません。点 `expect` と `hold_for_ms` では 1 枝でも不健全なら不合格（欠測時は `incomplete`）となり、`hold_for_ms` 中は全枝が健全なまま成立する枝が切り替わるハンドオフを許可します。全枝が健全で全枝が偽の場合はすべての枝を失敗詳細へ記録します。`wait_until` と `within_ms` 付き `expect` では、いずれかの枝が不健全な間は待機を続け、全枝が健全かつ `every_step` 網羅性を満たし少なくとも 1 枝が真になった最初の評価点で合格します。
  - **タイムライン互換性**: `run --timeline` は `any:` 手順の `steps[].watch` にのみ `"combinator": "any"` を出力します（従来の暗黙 AND 手順では省略し、既存の出力を変えません）。未知のキーを無視する旧タイムラインリーダーでは `"combinator": "any"` が正しく解釈されない場合があります。
- **I/O 利用状態（`availability`）**: 条件マップに `availability: active | inactive | unknown`（またはこの 3 文字列のいずれかに展開される `"${param}"`。`on`・`off`・`yes`・`no`・`true`・`false` などの YAML 1.1 真偽語は `scenario-value` で拒否）を書くと、左辺変数について ECU が `VariableOptions::availability` / `set_availability()` で報告する I/O 利用状態を判定できます。

```yaml
  - wait_until:
      AuxEcu.aux.lever_pos: { availability: "${expected_avail}" }
    timeout_ms: 500
  - expect:
      AuxEcu.aux.lever_pos: { availability: active, near: 0.8, tolerance: 0.05 }
    within_ms: 100
```

  - **状態単独条件と複合条件の同時観測規則**: 値比較を持たない状態単独条件（`{ availability: active }`）は、`samples: as_sent` でも完全な状態報告がその状態で届いたステップで即座に合格します。同じ変数で値比較と組み合わせた複合条件（`{ availability: active, ge: 0.5 }` や `{ availability: active, eq: { variable: Other.y } }`）は、状態が期待値と一致し、**かつ**その状態へ遷移した時刻以降に採取された値サンプル（`value_time >= availability_since_time`）ですべての値比較が成り立つときに合格します。既定の `samples: every_step` では同一ステップで値と状態が同時に変わればそのステップで合格し、`samples: as_sent` では次の周期値サンプルが到着するまで確認を保留します（それより前に期限や評価時刻に達した場合は古い値で偽合格せず `no_value_since_availability` で失敗します）。短縮形の `{ variable: Other.y, availability: active }` は混在不可で、`{ eq: { variable: Other.y }, availability: active }` と書きます。
  - **4 状態の厳密な区別**: シナリオは (1) ECU が明示報告した `unknown`（`{ availability: unknown }` が合格）、(2) 報告機能なし（`VariableOptions::availability` 未設定、`ecu.connected` や `ecu.bus.<net>.*` などの組み込み変数、Wire v2 revision 0。`--describe` に `describe-availability` があれば照合時に `scenario-availability-unsupported` で拒否、なければ実行時に `not_reported` で即時失敗）、(3) 報告対応だが初回ステップ報告前（`Hello` の宣言初期値のみ到着。合格せず `no_sample_yet` で失敗）、(4) Control Peer 切断（`disconnected`。右辺の比較先変数だけが切断した場合は左辺の観測済み利用状態は保持）を厳密に区別します。
  - **書き込みと enum との非干渉**: `inactive` の変数にも `set`・`ramp`・`wave`・`dither`・`inputs` で通常どおり書き込めるため、利用状態の報告と入力への実挙動を独立した手順で検証できます。`active`（や `inactive`・`unknown`）という項目名を持つ `enum` 変数では、スカラー値や値演算子の右辺は enum 項目として解決され、`availability` キーだけが ECU の I/O 利用状態を判定します。
  - **`ramp`・`wave` の横の `expect`**: 窓 `[from_ms, to_ms]` 内で最初のステップ（値サンプルまたは状態報告）を観測した瞬間から直ちに `availability` を検査し、`no_sample_yet` や `mismatch` があれば即座に失敗させます。窓内にどちらも届かなかった場合は窓終端で `no_sample_in_window` により失敗します。
  - **復旧直後の最初の `active` サンプルの確認**: `wait_until` 直後の `expect` や `within_ms` 付きの `expect` では、最初の `active` サイクルそのものに新しい値が出ていることは保証できません（[待つ手順と復旧直後（最初の active サンプル）の検査](#待つ手順と復旧直後最初の-active-サンプルの検査) および [examples/first_cycle_recovery](../../examples/first_cycle_recovery) を参照）。
- **前サンプルとの遷移比較（`transition`）**: 単独の `expect` または `wait_until` 手順で、同一 ECU の同一世代・連続連番の隣接実サンプル `(prev, curr)`（欠落ステップなし）を対象に `transition: changed | rising | falling`（またはその 3 語へ展開される `"${param}"`）を検査できます。

```yaml
  - wait_until:
      Dashboard.dashboard.engine_lost: { transition: rising }
    timeout_ms: 450
  - expect:
      Dashboard.dashboard.engine_lost: { transition: falling }
    within_ms: 250
  - wait_until:
      Dashboard.dashboard.engine_speed: { transition: changed }
    timeout_ms: 300
```

  - **演算子と型**: `changed` は任意の実 ECU 変数で `curr != prev`（有限値同士の厳密比較。誤差許容なし、`-0.0` と `+0.0` は等値）を判定します。`rising`（`false -> true`）と `falling`（`true -> false`）は `bool` 変数限定で、`integer`・`real`・`enum` では照合時に `scenario-value` で拒否されます。
  - **評価時刻と監視境界**: 遷移は新しい実サンプルが監視時刻内（点 `expect` では `curr.time == at_ms`、`within_ms` / `wait_until` では `curr.time` が `[from_ms, to_ms]` 内）に届いたときに限り、直前サンプル（`prev` は `from_ms` より前でも可）と比較して評価します。したがって点 `expect` は ECU の正確なステップ時刻に一致させる必要があり（一致しない場合は `within_ms` または `wait_until` を使用）、過去ステップの保持値から遷移を捏造せず `no_new_sample_at_time` で失敗します。
  - **初回サンプル・欠番・切断・再起動・`NaN`**: 初回サンプル（`no_prior_sample`）、切断中（`disconnected`）、停止・再起動・再接続直後の初回サンプル（`generation_reset`）、連番/ステップ欠落（`sequence_gap`）、非有限値（`non_finite`）では遷移は成立しません。点 `expect` はその `transition_reason` で即失敗し、`within_ms` / `wait_until` は後続の有効な連続ペアまで待機します（`every_step` 欠測自体は従来どおり `Incomplete` / `scenario-missing-sample`）。
  - **適用範囲の制約**: `samples: every_step` 必須（`samples: as_sent` および `ecu.connected` 等の組み込み変数は `scenario-transition-unsupported` で拒否）。1 手順 1 変数・単一条件限定で、値比較・`availability`・`hold_for_ms`・`ramp`/`wave` 横付け `expect`・`set` の `if`・`any` とは併用できません。一定期間の値の維持を検証するには値比較（`eq` / `near`）と `hold_for_ms` を別手順で使います。作例は [examples/ecu_main/scenarios/edge_transitions.yaml](../../examples/ecu_main/scenarios/edge_transitions.yaml) を参照してください。

### スキーマ

JSON Schema は [schema/scenario.schema.json](../../schema/scenario.schema.json) です。YAML の言語サーバーを使うエディターでは、ファイルの先頭に `# yaml-language-server: $schema=<このファイルへのパス>` と書くと、キーの補完と説明、形の検査が使えます。[例のファイル](../../examples/ecu_main/scenarios/throttle_step.yaml)の 1 行目がその例で、パスは、書いているファイルのディレクトリからの相対パスです。

| 項目 | 内容 |
|---|---|
| スキーマが検査するもの | キーと値の形だけです。 |
| スキーマが検査しないもの | 変数があるか、値が型と範囲に合うか、時刻の順序は、`check --scenario` が確認します（下の「照合」）。 |
| JSON で書いたシナリオ | スキーマに結び付ける方法は、設定ファイルと同じです（[simulation-config.md](simulation-config.md) の「エディターの補完」）。 |
| テンプレート | `schema/` にコピーが入っていて、`get_tools.py` が、ダウンロードしたツールのバージョンのスキーマで上書きします。 |
| ツールのアーカイブ | `schema/` にあります。 |

### ほかのファイルのパス

`template: <パス>`、`points` の `file`、および最上位 `codecs` の `file` は、ほかのファイルを相対パスで指します。規則は 3 つとも同じです。ルートは、`--scenario` に渡したシナリオのファイルがあるディレクトリです。

| 項目 | 規則 |
|---|---|
| 起点 | その手順を書いたファイルのディレクトリです。シナリオのファイル、テンプレートの中の手順ならそのテンプレートのファイルです（最上位 `codecs` は常にシナリオファイルのディレクトリが起点です）。 |
| 区切り | どの OS でも、ディレクトリの区切りは `/` です。`\` を含むパスはエラーです。 |
| `..` | パスがルートの中に留まる限り使えます。`templates/check.yaml` の手順は `../traces/drive.csv` を指せます。ルートそのものにあるファイル（シナリオのファイルや、その隣のテンプレート）では、`..` は必ずルートの外に出るので、エラーです。 |
| ほかのエラー | 絶対パス（`/...`、`C:...`）、空のパス、`//`、最後の `/`、ディレクトリを指すパス、制御文字です。 |
| パラメーター | `points` の `file` には `${name}` を書けます。`template` と `codecs[].file` のパスには書けません。 |
| 指摘のコード | `template` は `scenario-template-file`、`points` は `scenario-points-file`、`codecs` は `scenario-codec-file` です。 |

## 時刻

手順の時刻 T は、`at_ms` か、前の手順の予定終了時刻 + `after_ms`（または書き込み先の一意な周期 `P` による `after_steps` × `P`）です。最初の手順の前の「終わった時刻」は 0 です。`--allow-scenarios` の実行中に `run_scenario` で開始する動的シナリオでは、シナリオ内の相対入力時刻（`at_ms`、`end_ms`、`dither` の位相）は動的開始時刻 `start_ms` を基準とし、出力の時刻（`start_ms`、`over_at_ms`、`steps[].start_ms` / `steps[].at_ms` / `steps[].end_ms`）は絶対仮想時刻になります（`over_at_ms` は開始前失敗時は `null`、開始後は `>= start_ms` です）。

**動的開始の整合（`start_ms`）**: ガードされた controller ステップ `P` の直後の最小起点 `P + time_step_ms` から始め、ランチャーはまず実初回ステップが未観測（または不正）の書き込み対象があれば `scenario-write` で拒否します（書き込み 0 件、`start_ms: null`）。次に、`time_step_ms` と有効な participant（非スキップ手順または `inputs` が使う正の周期を持つ participant）について、すべての有効な相手の実初回ステップが観測済みであり、それぞれのステップ格子（`first_step + k × step`）が合成周期 `1000000000000 ms` 以内の共通境界を持つときは、`max(P + time_step_ms, 各実初回ステップの最大値)` 以降で最小の共通境界へ `start_ms` を整合させます（全員が 0 起点のときは従来の最小公倍数整合と一致します）。位相が交わらない場合（例: `0 + 10k` ms と `805 + 100k` ms）、読み取り専用の有効な相手の実初回ステップが未観測の場合、または合成周期が `1000000000000 ms` を超える場合は待機せず即座に `P + time_step_ms` を起点とし、各 ECU への書き込みはそれぞれ固有の実ステップ格子 `first_step + k × step` 上で反映されます（例: `900 ms` 開始では `805 + 100k` ms の ECU へ `905 ms` に反映）。シナリオ開始および書き込み発行の前に、実開始時刻 `start_ms`、全名目時刻、および有効な書き込み・動作の反映時刻がすべて `1000000000000 ms` 以内に収まることを厳密に検証し、超える場合は `scenario-time-overflow` で失敗します（`start_ms: null`、書き込み 0 件）。

**`after_steps` の固定遅延への変換**: `set`、`ramp`、`wave` の手順（テンプレート内を含む）では、`after_steps: n`（0 以上の整数、`${param}` 対応）は変数解決後に書き込み先 ECU の実効周期 `P` を取得し、`n × P` の固定ミリ秒遅延として直前の手順の予定終了時刻に加算します（`after_ms` と同じ基準を用い、ECU 別の時計・前回書き込みの実適用時刻・ACK 待ちは持ちません）。たとえば 10 ms 周期 ECU へ `at_ms: 3` で ON を書き込んだ場合（要求 3 ms・反映 10 ms）、続く `after_steps: 1` の OFF は要求 13 ms・反映 20 ms になり、20 ms 周期 ECU なら要求 23 ms・反映 40 ms になります。別周期の ECU へ切り替えるときは新しい手順の書き込み先の周期 `P` を使い、前の ECU の実行完了は保証しません。`ramp`/`wave` の横に `expect` を並べた場合、周期 `P` は書き込み先（`ramp`/`wave`）だけで決まります。1 手順に異なる周期の書き込み先が混在する場合、対象周期が不明な場合（機種で除外された participant など）、`n × P` が整数ミリ秒に正確に収まらない場合、または乗算が上限（1000000000000 ms）を超える場合は、`time_step_ms` や仮の 1 ms へフォールバックせず `scenario-time` で拒否します（記述済み participant 上の明示的な `absent: true` 変数で周期が一意に既知の場合は、既知長スキップの時刻計算を維持します）。設定ファイルなしの `check --scenario-only` では構文・型・範囲・手順種別・同時指定を検証し、未解決の `after_steps` を注記（`scenario-after-steps-unverified`）として報告します。

| 手順 | 終わる時刻 | 実行の前にわかるか |
|---|---|---|
| `set`、`dither`、`expect`（その時点） | T | わかります。 |
| `ramp` | T + 最も長い `over_ms` | わかります。 |
| `wave` | T + 最も長い波形の長さ | わかります。 |
| `expect` と `hold_for_ms` | T + `hold_for_ms` | わかります。 |
| `wait_until`、`expect` と `within_ms`、`expect_can`（待つ手順） | 成り立ったサンプルまたは CAN・J1939 メッセージ（`observable_at`）の時刻 t の、次の controller のステップ P の、さらに 1 タイムステップ後（P + タイムステップ） | 実行するまで決まりません。 |

波形の長さは、`for_ms` です。`pulse` は `width_ms`、`points` は最後の点の時刻、`bounces` を書いた `chatter` は 2 × `bounces` × `interval_ms` です。

終わる時刻が実行の前にわかる手順は、前の手順の結果によらず、書いた時刻どおりに進みます。

たとえば `hold_for_ms` を付けた `expect` は閉区間 `[T, T + hold_for_ms]` を検査して `T + hold_for_ms` で終わるため、`after_ms` のない後続の `set`（`after_ms: 0`）は `T + hold_for_ms` に実行され、その時刻のサンプル取得より前に反映されます（[値の見え方](#値の見え方)）。

待つ手順が P + タイムステップで終わるのは、次の理由です。ランチャーは、時刻 t のサンプルを、その次の controller のステップ P で確実に持っています。次の手順の書き込みが間に合う最初の時刻が P + タイムステップなので、そこを終わりとします。例では、回転数が 1700 になったサンプルが 330 ms、P が 335 ms、終わりが 340 ms です。

そのため、待つ手順より後ろには `at_ms` を書けません（`after_ms`、または `set`/`ramp`/`wave` では `after_steps` で書きます）。時刻が戻る `at_ms` もエラーです。

締切の境界など正確な仮想時間の間隔をテストするときは、`wait_until` ではなく固定の `at_ms` と（`within_ms` なしの）`expect` を組み合わせます。

```yaml
steps:
  - at_ms: 100
    set: { Table.table.test_hit_seq: 1 }
  - at_ms: 110
    expect: { Score.score.hits_processed: 1 }
  - at_ms: 2100
    set: { Table.table.test_hit_seq: 2 }
  - at_ms: 2110
    expect: { Score.score.combo: 2, Score.score.points: 300 }
```

controller のタイムステップは、設定ファイルに `time_step_ms` を書いたときはその値です。省略したときは、有効な ECU の周期と、指定されていれば停止時刻からランチャーが決めます。結果の `timing.time_step_ms` に表示し、速度やシナリオの有無では変わりません。計算方法とその制限は [simulation-run.md](simulation-run.md#タイムステップと-ecu-のステップ) の「タイムステップと ECU のステップ」を見てください。

### 待つ手順と復旧直後（最初の active サンプル）の検査

待つ手順（`wait_until`、`within_ms` つきの `expect`、`expect_can`）では、**条件成立時刻（`at_ms`）** と **次の手順の開始時刻（`end_ms`）** は別の時刻です。

- `at_ms` は、条件が最初に成り立ったサンプル（または `observable_at` の CAN メッセージ）の仮想時刻 `t` です。
- `end_ms` は `P + time_step_ms`（`P` は `t` より後の最初の controller ステップ）です。次の手順は `end_ms` から始まるため、待つ手順の直後に `expect` を書くと、`t` ではなく `P + time_step_ms` の時点を検査します。
- `t` と `end_ms` の差（観測上の `+20 ms` など）を一般仕様として固定値扱いしないでください。`P + time_step_ms - t` は `time_step_ms` と controller ステップとの整合によって変わります（たとえば `time_step_ms: 10` で `t` がステップ境界上のときは `+20 ms`、上の `throttle_step.yaml` の `time_step_ms: 5` では `+10 ms` です）。

通信途絶からの復旧（`inactive -> active`）で、**最初の** `active` サイクル `t` の時点から値が更新されていることを確かめたい場合、この差が重要になります。

- **`wait_until` + 直後の `expect` は初回サイクルの古い値を見逃す**: `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` は `t`（例: `810 ms`）で成立しますが、次の `expect` は `P + time_step_ms`（例: `830 ms`）で評価されるため、`810 ms` に古い値のまま `active` になり `820 ms` に遅れて更新された ECU でも合格します。
- **`within_ms` の複合条件も見逃す**: `within_ms` つきの `expect: { Receiver.receiver.oil_temp: { availability: active, eq: 40 } }` は区間内の「どこかの 1 サンプル」で両方が成り立てば合格するため、`810 ms`（`active` だが古い `90`）を飛ばして `820 ms`（`active` かつ `40`）で合格します。

目的に応じて、[examples/first_cycle_recovery](../../examples/first_cycle_recovery) に示す 2 つのパターンのどちらかを使います。

1. **復旧時刻が既知の場合（固定の `at_ms`）**: 復旧フレームの到着時刻と ECU 周期から初回 `active` サイクルが決まる場合は、`wait_until` を使わず `within_ms` なしの固定時刻 `expect` で `availability` と値を同時に確認します。

```yaml
steps:
  - at_ms: 800
    set: { Sender.ecu.connected: true }
  - at_ms: 810
    expect: { Receiver.receiver.oil_temp: { availability: active, eq: 40 } }
```

2. **復旧時刻が可変の場合（保存した `--timeline`）**: `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` を含むシナリオを `--timeline <file>` 付きで実行し、保存されたタイムラインの `series[].availability` から `inactive -> active` 遷移時刻 `t_active` を特定して、その同じ時刻の `Timeline.value_at()` を検査します（復旧未発生や値証明不能の場合は失敗させます）。

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/variable_recovery_wait.yaml --timeline run.timeline.json
PYTHONPATH=python python3 -S examples/first_cycle_recovery/check_first_active_sample.py \
  run.timeline.json --var Receiver.receiver.oil_temp --expected 40
```

### ECU の個別起動と停止（`start`、`stop`）

静的 YAML シナリオでは、`stop` と `start` を使って管理下の仮想時間 ECU を 1 台ずつ直列に停止・再起動できます（実行できる例は [examples/ecu_main/scenarios/engine_restart.yaml](../../examples/ecu_main/scenarios/engine_restart.yaml)）。ECU を停止すると、その ECU に対するシナリオ上の操作状態（有効な入力線、`dither` などの overlay、標本キャッシュ、availability、初回ステップ追跡）がすべて終了します。再起動すると新しい世代の ECU として扱われ、試験履歴、確定済みの成否、別 ECU への操作は保持され、ECU 自身が保存した永続データには影響しません。YAML に個体番号や世代番号を書く必要はありません。

```yaml
# yaml-language-server: $schema=../../../schema/scenario.schema.json
vehicle_sil_scenario: 2
name: engine stop and restart
steps:
  - at_ms: 100
    set: { Engine.engine.throttle: 60 }
  - at_ms: 1000
    expect:
      Engine.engine.speed: 2000
      Dashboard.dashboard.engine_speed: 2000
      Dashboard.dashboard.engine_lost: false
  - at_ms: 5000
    stop: Engine
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 1200
  - after_ms: 3000
    start: Engine
  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }
    within_ms: 1400
  - after_ms: 50
    set: { Engine.engine.throttle: 80 }
  - after_ms: 700
    expect:
      Engine.engine.speed: 2400
      Dashboard.dashboard.engine_lost: false
      Dashboard.dashboard.engine_speed: 2400
```

#### 規則と時刻

- **リテラル participant 名のみ:** `start` と `stop` の値は登録済み ECU のリテラル名に限ります。`${name}` パラメーター置換、空白のみ、制御文字、DEL は拒否します。
- **単独の直列操作:** `start` と `stop` は他の操作と併記できず（横の `expect` も不可）、`parallel` 内および動的 `run_scenario` では使えません。`restart` 糖衣構文や未来予約キューはありません。
- **待つ手順としての扱い:** `start` と `stop` は待つ手順です。後続の手順に絶対時刻 `at_ms` は使えません（`[scenario-time]` で拒否します）。`after_ms`（または `after_ms: 0` と同じ省略）を使ってください。`start` と `stop` には `after_steps` は使えません。
- **停止に関する時刻の区別:** 正常停止の確認には、プロセスの正常終了、SIL Kit Shutdown、子孫プロセスの回収、出力ストリームの終端、旧 Control Hub / watch 切断のすべてが必要です。別 ECU が検知した通信断（例: `Dashboard.dashboard.engine_lost: true`）、停止確認、シナリオが完了を観測した時刻は互いに別です。通信断期待が先に成立しても未完了の `stop` 手順を追い越すことはありません。上の例では `after_ms: 3000` は `Dashboard` の通信断期待手順が完了した後（待つ手順を挟まない場合は `stop` 手順の完了後）から数えます。
- **正常停止と異常終了:** 確認済みの意図的な正常停止だけが対象 ECU の操作状態を終了し、`--timeline` に `ecu_stopped` ギャップを出力します。強制終了や異常終了は手順失敗となり、`ecu_stopped` は出力しません。
- **新世代の観測:** `start` 後の判定は新世代の標本のみを使います。起動確認だけでは点 `expect` を通過しません。再起動後の ECU に停止前の値キャッシュ・overlay・availability は引き継がれません。初期値確認の後に新しい刺激を与えて TX/RX 回復を確認し、`stop` 直後は `--speed max` で途絶フラグが既に `true` になり得るため `{ transition: rising }` ではなく `expect: { <loss_flag>: true } within_ms:` を使います。再起動後に特定状態へ到達してから条件付き `set` を評価したい場合は、固定の周期依存 `after_ms` ではなく `wait_until` / `expect ... within_ms:` を使います。

#### 稼働中アクセス・停止中アクセス・待機 ECU

- **稼働中（`stop` 前および `start` 後）:** 変数の権限に従って `set`、`ramp`、`wave`、`dither`、`expect`、`wait_until`、`hold_for_ms`、`within_ms`、右辺 `{ variable: ... }`、`availability` を通常どおり使えます。再起動後の `parameter` 書込と任意初期値の注入には対応していません。
- **停止中（および待機 ECU の `start` 前）:** 当該 ECU を対象とする直接操作や参照（`dither: none`、motion 付随の `expect`、右辺 `{ variable: ... }`、`availability` を含む）は、`check` の事前検査と実行時検査の双方で `scenario-peer` として拒否され、次の `start` へ繰り越されません。
- **受動記録（`--record`）:** `--record` / `"record"` による受動的な記録選択は、待機区間・停止区間を含めて許可されます。
- **待機 ECU（`enabled: false`）:** 設定ファイルで `enabled: false` の ECU は初期起動では無効のまま保たれ、シナリオにその ECU への `start` 手順がある場合だけ事前準備されます。
- **明示的に無効化された ECU（`--disable` / request `disable`）:** 明示的に無効化された ECU への `start` / `stop`（ネストしたテンプレート内を含む）は、describe や起動を行わずに `scenario-peer` で拒否されます。
- **実行時の競合:** 最後の有効な仮想時間 ECU の停止、二重 `stop`、稼働中 ECU への `start`、待機 ECU の J1939 NAME 衝突は、受理前に `scenario-peer` で拒否されます。

#### 対象範囲と制限

- 対象は自動ポート割り当てを使うローカルの単純仮想 CAN（`start` 中は既存稼働 ECU が `--autonomous-late-join` 下で仮想時間を進めます）、管理下の登録済み必須 SIL ECU（`ecu_main` 作成）、静的 YAML の直列シナリオに限ります。
- 外部 Registry、外部接続、実時間ロック、詳細 CAN、`faults`、手動・任意 peer、非互換の管理下 peer、`--after-scenario pause` 引き継ぎは拒否され、先頭の該当 `start` / `stop` 手順に由来（テンプレート展開時の `file`、`line`、`call_stack` を保持）が帰属されます。
- **単体 JSON Schema と `check`:** `schema/scenario.schema.json`（Draft-07）が検証するのは表現可能な構文（単一アクション、時間キー排他、リテラル名形式、`parallel` 直下除外）だけです。手順順、テンプレート展開、ECU の存在、待機適格性、実行モード規則は `vehicle_sil_launch check` が検証します。
- **サンプリング（`samples: every_step`）と `--record` のみ:** `samples: every_step` では、`--record` のみ・未購読・待機 ECU を含むすべての再起動対象を検査済みスキーマおよび正の仮想周期と照合し、周期ドリフトや不正な wire period はフェイルクローズします。`--record` のみ対象 ECU の再起動初回ステップが未観測でも、`peer_generations[].first_step_ms` は `null` を維持し、それだけで通常成功の合否を変えません。
- **仮想時刻の決定性:** `start` / `stop` 手順を含むシナリオは実行間の厳密な仮想時刻決定性の保証対象外です。`start` / `stop` を含まない通常シナリオの決定性保証は維持されます。
- **失敗後の余韻記録（`--record-after-fail-ms`）:** `scenario-peer` 失敗は `--record-after-fail-ms` の対象外です。
- **未観測初回グリッドへの書き込み:** 再起動後の書き込みで、実際の送信期限までに初回ステップグリッドが確定できない場合は `scenario-write` で明示失敗します（0 グリッド仮定や自動繰越はしません）。

### 終了時刻（`end_ms`）

最上位の `end_ms`（`0` ～ `1000000000000`（`10^12`）の整数。最上位のキーでは `${name}` のパラメーター展開は使えません）を省略したときは、スキップされない手順がすべて決まった時点でシナリオが終了します。`end_ms` を持たない既存のシナリオは、この動作のまま変わりません。

`end_ms` を書いたときは、次のルールで動きます。

- **静的な下限の確認**: `end_ms` は、手順が終わりうる最も早い時刻より前にはできません（待つ手順 `wait_until`、`within_ms` つきの `expect`、`expect_can` は最小の長さ 0 として数え、その後ろの `after_ms` や時間を持つ手順はそれに足し上げます）。それより早い `end_ms` は照合で `scenario-time` のエラーになります。
- **全手順の成功後に進める時間**: すべての手順が成功（またはスキップ）しても `end_ms` に達していなければ、controller のステップ `P >= end_ms` までシミュレーションを進めます。`wait_until`、`within_ms` つきの `expect`、`expect_can` が `end_ms` より後に終わったときは、その手順（および続く手順）が完了した時点でシナリオが終わります。
- **`end_ms == last.at_ms` での確定**: 最後の手順が `end_ms` の時刻への書き込みであるときは、対象の ECU ステップが `end_ms` 以前である未確定の書き込みを `P = end_ms` で確定させ、余分な 1 タイムステップを進めずに終了します。ECU のステップ幅が合わず `end_ms` より後のステップで反映される場合は、その書き込みが確定するまで待つためデッドロックしません。
- **`dither` との関係**: `end_ms` まで進める間も各 ECU ステップで `dither` の書き込みを続け、`end_ms` より前で止めます（`t >= end_ms` には未判定の `dither` 書き込みを出しません）。全手順の成功後、`end_ms` までの間に手順に属さない `dither` の書き込みが失敗した場合は、決定済みの手順の `passed` / `skipped` を書き換えずにシナリオ全体の失敗（`scenario-write`、`over_at_ms` を記録）になります。
- **`stop_at_ms` との関係**: `stop_at_ms < end_ms` のときは、手順がすべて成功していても `end_ms` に達する前に `stop_at_ms` で止まるため、シナリオは `incomplete`（終了コード 5）になります。`stop_at_ms >= end_ms`（`stop_at_ms == end_ms` で全手順完了時を含む）のときは成功します。

### 固定時間の並列枝（`parallel`）

`parallel` 手順は、1 本以上の `branches` を同じ仮想時刻 `G` から開始します。各枝の手順は、その枝の直前の予定終了時刻からの相対遅延（`after_ms` または `after_steps`）で順に進みます。親の予定長 `L` は最長枝の終了オフセットであり、後続手順の相対遅延は予定合流時刻 `G + L` を基準にします。

```yaml
vehicle_sil_scenario: 2
name: ブームとアームを動かしながらスイッチを入れる
steps:
  - name: move both axes while toggling switch
    parallel:
      branches:
        - steps:
            - ramp:
                Joystick.X: { from: 0, to: 100, over_ms: 1000 }
                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }
        - steps:
            - after_ms: 500
              set: { Body.switch: true }
            - after_ms: 1000
              set: { Joystick.X: 0 }
  - after_ms: 100
    set: { Body.complete: true }
```

全対象が 10 ms 周期・開始時刻 `0 ms` のとき、`Joystick.X` はランプ 101 回（`0..1000 ms`）＋ `1500 ms` の `0`、`Joystick.Y` はランプ 301 回（`0..3000 ms`）、`Body.switch` は `500 ms` に `true`、予定合流は `3000 ms`、`Body.complete` は `3100 ms` に `true`（計 405 回）になります。`branches` の記載順を入れ替えても、対象別の書き込み列と予定合流時刻 `G + L` は変わりません。

- **構文と枝の制限**: `parallel` の直下は `branches` のみ（1 枝以上）、各枝は `steps` のみ（1 手順以上）を許可します。親には任意の `name`、`at_ms`、`after_ms` を指定できます（`after_steps` は不可）。枝内では固定長の `set`、`ramp`、`wave`、およびこれらだけに展開される `template` 呼び出しのみ許可し、`at_ms`、`wait_until`、`expect`、併記 `expect`、`expect_can`、`dither`、空枝、入れ子の `parallel` はテンプレート展開後も拒否します。`Parameter` への書き込みは静的な Run 絶対時刻 `0` と証明できる場合のみ許可します（動的 `run_scenario` では拒否）。スキップされた手順も既知長を `L` に残し競合判定から除外されます。全手順スキップのグループも予定長 `G + L` を保持し、`skipped` で終了します。
- **`after_steps` との関係**: 枝内の手順にも `after_steps` を指定でき、その枝の直前の予定終了時刻からの固定遅延（`n × P`）に変換されます。1 手順内での混在周期は拒否されるため、周期ごとに異なる遅れにする場合は別枝へ分けてください。`parallel` の直後に `after_steps: 1` を置く場合（上記 10 ms 周期 ECU の `Body.complete` など）は、先行確認を待たず `3010 ms` を要求します。
- **枝間の競合検出**: 異なる枝から同じ実 ECU 入力への書き込みが、実効周期での反映時刻 `A(t)` 上で重なり得る場合は、同じ値であっても `scenario-parallel-conflict` で拒否します。読み込み・`check` 時には 0 起点の ECU ステップ格子を前提に、固定／0 起点整合グループ（`Q = 0`）と待つ手順の後のグループ（`Q = C`、controller ステップ）を GCD 格子で検査します。たとえば 10 ms 周期の `501 ms` と `509 ms` は起点 `0` ではどちらも `510 ms` へ反映されるため拒否され、親に `after_ms: 5` を付けると `510 ms` と `520 ms` に分かれて許可されます。実行時に実初回ステップが 0 以外の ECU（途中参加・再起動した participant など、0 起点では分離している名目時刻が同じ `first_step + k × step` サイクルへ反映され得る場合）があるときは、エンジンが `parallel` グループを開く直前に具体起点 `G` と各相手の実初回ステップで全枝の有効書き込みを再検査します。競合時はグループを開かずに `scenario-parallel-conflict` で失敗し、その `parallel` グループのどの枝にも後続手順にも書き込みを発行しません（`G` より厳密に前の手順はすでに実行済みですが、シナリオ起点のグループであれば全体の書き込みは 0 件です。実初回ステップが未観測の書き込み先は 0 とみなさず `scenario-write` で失敗します）。設定ファイルなしの `check --scenario-only` では構文と既知長のみを検証し、未照合の競合・周期・実 I/O を注記 `scenario-parallel-unverified` として報告します（実行許可には使えません）。
- **予定合流・適用確認・失敗後の続行**: 予定合流 `G + L` と適用確認は別です。たとえば `3000 ms` のランプ終端で合流し、その時点で最後の書き込みの結果を確認する場合、ランチャーは結果を確認してから `3010 ms` の `Body.complete` を送ります。拒否されていれば、後続の `3010 ms` と `3020 ms` はどちらも `not_run`（`issued: false`）のままです。最初の確定失敗で当該試験の新規発行を止め、診断のためだけの追加照会・自動取消・再送・状態復元は行わず、親・シナリオ・Run を `failed` にします。`--allow-scenarios` の `serve` 実行では、失敗した試験の終了と排他解除を確認できれば、手動書き込みや次の動的試験を続行できます（各試験を個別の `scenario_id` で判定し、先の失敗と Run 全体の `FAILED` は残ります）。既発行入力が後から反映され得るため、状態独立な再試験には新しい Run を使用してください。

### 手順の反復（`repeat`）

`repeat` 手順は、空でない相対時間の `steps` を固定の正整数回数（`repeat: <回数>`、または正整数に解決される `"${param}"`）だけシナリオ読込時に事前展開します。実行エンジンは展開済みの手順列をそのまま実行し、実行時のループ状態を持たないため、時刻・判定・失敗した展開位置・失敗後の未実行（`not_run`）・書き込み順は手書きで並べる場合と同一になります（[examples/ecu_main/scenarios/throttle_repeat.yaml](../../examples/ecu_main/scenarios/throttle_repeat.yaml)）。

```yaml
vehicle_sil_scenario: 2
name: repeated throttle
steps:
  - at_ms: 0
    repeat: 2
    steps:
      - set: { Engine.engine.throttle: 50 }
      - after_ms: 100
        expect: { Engine.engine.speed: { ge: 0 } }
      - set: { Engine.engine.throttle: 0 }
      - after_ms: 100
        expect: { Engine.engine.speed: { ge: 0 } }
```

- **回数と本文の検証**: `repeat` は固定の正整数（`1` 以上。0・負数・小数・真偽値・引用符つき文字列・桁あふれは拒否）とし、`steps` は空でないリストにします。無効な回数、空の本文、展開上限を超える回数は反復せず即時に拒否します。
- **時刻の規則**: 外側の `repeat` 手順自身に付けた `at_ms` または `after_ms` は、1 回目の先頭展開手順にだけ 1 度適用されます（その手順自身の相対遅延と合算）。2 回目以降は前回の終わり（待機手順の後は実際の完了境界）から続きます。`repeat` 本文内（`repeat` から呼んだ `template` の中を含む）の絶対 `at_ms` は拒否されます。
- **展開予算と入れ子**: `repeat` と `template` は、入れ子深さ上限 `16`（`scenario-template-depth`）と展開総手順数上限 `10,000`（`scenario-template-steps`）の予算を共有します。`repeat` も `template` も使わない既存シナリオには新しい上限を課しません。`parallel` の枝内では固定時間枝の既存制約をそのまま適用します。
- **発生元の保持**: 展開後の各手順は元のファイル名・行番号・テンプレート呼び出し元（`call_stack`）を保持します。

### 条件付き `set`（`if`）

`set` 手順には、`expect` と同じ条件構文で任意のガード条件 `if: { <変数>: <条件>, ... }` を付けられます。

```yaml
vehicle_sil_scenario: 2
name: conditional throttle guard
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - after_ms: 100
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 20 }
  - after_ms: 50
    ramp: { Engine.engine.throttle: { to: 0, over_ms: 100 } }
```

- **適用範囲（`set` 限定）**: `if` は `set` 手順（`template`・`repeat`・`parallel` 枝内の個別 `set` 手順を含む）にのみ書けます。`template` 呼び出し手順自体をはじめ、`repeat`・`parallel`・`ramp`・`wave`・`expect`・`wait_until`・`dither`・`expect_can`・`start`・`stop` への `if` 付与は `check` で明示拒否されます。
- **1 回判定と `P` 未満の読取境界**: 予定時刻 `T` を含む送信窓 `(P, P + tick]` の手順開始時に、通常観測で確定した **`P` 未満（`t < P`）の最新必要標本**で **1 回だけ** 判定します。送信先 ECU の適用周期で再判定せず、標本到着順や無関係な他手順による `P` での整定有無にも左右されません（例: `tick = 5 ms`、`T = 20 ms`、`P = 15 ms`、0 起点 5 ms 周期 ECU なら `10 ms` の実標本）。
- **根拠不足は fail-closed**: 静的時刻 `0 ms`（`check` でも拒否）、`P = 0 ms`、未観測、ECU 停止／切断、再起動後の新世代で `< P` 初回実標本未到達、非有限値、`every_step` の欠測やシーケンス飛躍はいずれも偽へ変換せず、即座に手順失敗とします。
- **真・偽の動作と証跡記録**: 真なら既存の書き込み・入力ライン更新経路をそのまま実行します。偽なら書き込みを発行せず、入力ラインの基準値も変えないため、直後の `from` なし `ramp` 等は直前の基準値を引き継ぎ、予定長（0 ms）を維持します。`run --json` と `--timeline` に `condition`（`matched`・`evaluated_at_ms`・`reason`・各変数の `sample_ms` / `value` / `generation`）を記録します。

- **誤合格の回避（`any:` と通信断）:** 過渡通過を拾う `any:` や直前の `wait_until` に包含される恒真 `any:` を避け、負例ミューテーション（例: `at_ms: 0` に `Engine.ecu.connected: false` を注入して受信タイムアウト窓経過後に FAIL すること、デッドバンド内目標で `speed_bounds_any.yaml` が FAIL すること）で確認します。定常確認では `hold_for_ms` と後続 `set` の間に 1 ECU ステップ以上の `after_ms` を置きます。派生変数プラグイン（配布ヘッダー `include/vehicle_sil/scenario/derived_plugin_v1.h`・スキーマ `schema/derived.schema.json`）は [derived-plugins.md](derived-plugins.md) を参照してください。

## 値の見え方

ECU は、ステップの終わりの全変数の値を 1 組（サンプル）送信します。サンプルの時刻は、そのステップが始まった時刻です。条件が見るのは、このサンプルです。

シナリオつきの実行では、シナリオが値を読む ECU は、ECU のステップごとにサンプルを送信します（[ECU が値を送る頻度](#ecu-が値を送る頻度samples)）。そのため、値は、その ECU の次のステップまで、最後のサンプルのとおりです。条件は、ECU のステップの終わりの値を全部見ます。

| 条件 | 見るサンプル |
|---|---|
| その時点の `expect`（時刻 T） | 変数ごとに、その ECU の、T 以前に始まったステップの最後のサンプルです（「時刻 T の値」）。 |
| `wait_until`、`within_ms` | 時刻 T の値と、その後に受信するサンプルの全部です（1 サンプルだけ成り立つ変化も見逃しません）。 |
| `hold_for_ms` | 同じサンプルの全部です。T + `hold_for_ms` のサンプルも含みます（閉区間 `[T, T + hold_for_ms]`）。1 つでも成り立たなければ、そのサンプルの時刻で失敗です。 |
| `ramp`、`wave` の横の `expect` | [動かしている間ずっと確認する](#動かしている間ずっと確認する)にあります。 |

- ECU の 1 つのステップの中で変わって戻った値は見えません。値はステップの終わりに読むからです。シナリオが判定できる細かさは、ECU のステップまでです。
- `hold_for_ms` の手順は閉区間 `[T, T + hold_for_ms]` を検査し、`T + hold_for_ms` で終わります。`after_ms` のない後続の `set`（`after_ms: 0`）は `T + hold_for_ms` に実行され、サンプル取得より前に反映されるため（[`set` と同じ時刻の `expect`](#set-と同じ時刻の-expect)）、保持の最後のサンプルにはその `set` の値がもう表れます。`hold_for_ms` の直後に監視対象の状態を変えるときは、少なくとも 1 ECU ステップ以上の `after_ms`（10 ms ステップの ECU なら `after_ms: 10` など）を付けてください。

  ```yaml
    - expect: { Engine.engine.throttle: 50 }
      hold_for_ms: 100
    - after_ms: 10   # at least one ECU step so T + 100 samples 50 before changing it
      set: { Engine.engine.throttle: 0 }
  ```
- **`--stop-at-ms` との関係**: 停止時刻を指定した実行では、`stop_at_ms` より厳密に前の時刻（`< stop_at_ms`）のサンプルと書き込み適用時刻だけを使い、すでに開始している判定は期限が `stop_at_ms` と一致する場合にそこで結果を確定します（[simulation-run.md](simulation-run.md#実行中) の「実行中」）。
- ECU は、`ecu_main` の実行ファイルのように、サンプルをステップの中で送信する必要があります。Control API の通信を自作した実行ファイルが別のスレッドから送信すると、ランチャーがその時刻を判定した後にサンプルが届くことがあります。そのサンプルは判定に入らず、実行に警告 `control-link-late-values` が出ます。
- サンプルが 1 つもない変数は、どの条件も成り立ちません（指摘の文は `it had no value yet (no sample of its ECU had arrived)`）。変数間比較でも、左辺または右辺のサンプルが未着であるか非有限値（`NaN`・`Inf`）のときは、`ne` を含む全演算子が `false` になります。
- 条件が 2 つの変数を比較するとき（`{ variable: ... }`）は、左辺と右辺の両方の ECU をシナリオが読むものとして扱います（`samples: every_step` での `--sample-every-step` 付与、および `--timeline` での `watched: true` と `sampled` 系列の記録）。同じ仮想時刻のサンプルは全 participant 分を一括反映してから条件を評価するため、`simulation.yaml` の定義順で合否は変わりません。右辺がシナリオで駆動する入力（`dither` を含む）のときも、予約した `written` 値ではなく ECU が適用して返した `sampled` 値で比較します。
- 時刻 0 の `expect` は、サンプルがないことでは失敗しません。0 ms に始まるステップのサンプルを見ます（`its sample of 0 ms`）。このサンプルには、時刻 0 の書き込みがもう反映されています。
- サンプルがなくて失敗するのは、時刻 0 に、シナリオがまだ書いていない変数を、`from` のない `ramp` か `around` のない `wave` で動かすときです（`scenario-write`）。時刻 0 の書き込みは最初のステップの前に渡すので、始まりの値にするサンプルがまだありません（[書き込み](#書き込み)）。
- 変数の条件（`expect`、`wait_until`）は participant の変数を判定します。CAN・J1939 のバス通信やデコード済み信号を直接検査したいときは `expect_can` を使います（[CAN・J1939 のアサーション（`codecs`、`expect_can`）](#canj1939-のアサーションcodecsexpect_can)）。独自の C++ 状態機械によるバス検査が必要な場合は、受信専用の `Spy` participant（`vehicle_sil::spy::Spy`、[受信だけをする participant](j1939-guide.md#受信だけをする-participant)）も引き続き利用できます。

### ECU が値を送る頻度（`samples`）

ECU がサンプルを送信する頻度は、Agent の `sample_period` です（既定は仮想時間の 10 ms。ECU のコードで変えられます）。値を表示する画面にはこれで足りますが、判定には足りません。サンプルの間隔が ECU のステップより長いと、サンプルとサンプルの間の変数の動きが、条件から見えないからです。シナリオが何で判定するかは、最上位のキー `samples` で決めます。

| `samples` | 実行がすること |
|---|---|
| `every_step`（既定） | ランチャーが、シナリオが変数（値または利用状態）を読む ECU を `--sample-every-step` を付けて起動します。その ECU は、コードの指定にかかわらず、ECU のステップごとにサンプルを送信します（[ecu-executable.md](ecu-executable.md#変数を公開する--registry-uri) の「変数を公開する（`--registry-uri`）」）。それでもステップより粗い頻度で送信する ECU があれば、シナリオを始めずに、実行は `scenario-not-observed` で失敗します。 |
| `as_sent` | 何も頼まず、何も断りません。シナリオは、それぞれの ECU が送信するままのサンプルで判定します。照合に注記 `scenario-samples-as-sent` が出ます。 |

- シナリオが ECU の変数（値または利用状態）を読むのは、条件（`expect`、`wait_until`、`ramp` と `wave` の横の `expect`、状態単独の `availability` 条件を含む）にその ECU の変数があるときと、`from` のない `ramp` か `around` のない `wave` が、その ECU の変数のうち、先の手順がまだ書いていないものの値から始まるときです。スキップする手順は数えません。
- シナリオが書くだけの ECU と、シナリオのない実行の ECU は、`sample_period` のままです。ほかの ECU から画面や Control API のクライアントが受信するものは変わりません。
- 頼めるのは、`--describe` の `features` に `sample-every-step` がある実行ファイルだけです（この vehicle-sil の `ecu_main` の実行ファイルには、すべてあります）。ない実行ファイルには、照合が警告 `scenario-samples-unsupported` を出し、ランチャーはこの引数を付けずに起動します。その ECU が、自分で ECU のステップごとに 1 回以上サンプルを送信していれば（ステップが 10 ms 以上で `sample_period` が既定の ECU、コードで `sample_period` を 0 にした ECU）、実行はそのまま始まります。
- `as_sent` は、ステップごとのサンプルを送信できない participant（`ecu_main` で作っていない実行ファイル、作り直せない以前の vehicle-sil の実行ファイル）のときと、サンプルの負荷が大きすぎるときに使います。`as_sent` のシナリオから見えないもの: その時点の `expect` は、最大で `sample_period` だけ古い値を読みます。サンプルとサンプルの間に変わって戻った値は、条件に現れません。サンプルを 1 つも含まない `hold_for_ms` は、始まりの値だけで成功します。
- 負荷: ECU のステップが `sample_period` より短いと、ステップごとのサンプルの分だけランチャーの仕事が増えます（ステップが 1 ms なら、既定の 10 倍のサンプル）。増えるのは、シナリオが変数（値または利用状態）を読む ECU の分だけです。条件が全部の ECU の変数を読むシナリオでは、全部の ECU がステップごとに送信するのと同じ負荷になります。
- タイムラインのファイル（`--timeline`）には、サンプルごとに 1 点が入ります。長いシナリオ（ステップ 1 ms で仮想時間の数分）では、系列がファイルの上限に達し、古い側の点が捨てられます（注記 `timeline-limit`）。判定は変わりません。

### `set` と同じ時刻の `expect`

ステップごとのサンプルがあれば、時刻 T に始まるステップがサンプルを取るので、`set` の直後の、同じ時刻 T の `expect` は、`set` の後の値を見ます。

`samples: as_sent` では、T に始まるステップがサンプルを取るかで決まります。サンプルを取るのは、`sample_period` の倍数の時刻以後の、最初のステップです。既定では、10 ms の倍数の時刻に始まるステップです。

| T に始まるステップ（`samples: as_sent`） | `set` の直後の、同じ時刻の `expect` |
|---|---|
| サンプルを取る（例: `at_ms: 100`） | `set` の後の値を見ます。 |
| サンプルを取らない（例: ステップが 5 ms の ECU の 105 ms のステップ） | 前のサンプル（`set` の前の値）を見て、失敗します。 |

このようなシナリオで、値が反映されたことを確認するには、`within_ms` を付けた `expect` を使います（次のサンプルで成り立ちます）。

- **同じ時刻の評価順（`scenario-same-time-order`）**: 同じ仮想時刻 `T` では、ファイル上の手順の順序にかかわらず、`T` の書き込みをすべて反映してから `T` の条件を判定します。そのため、同じ `T` の `set`・`ramp`・`wave`・`dither` より前に書いた `expect` や `wait_until` も、書き込み前の値ではなく、書き込んだ値を見ます。ファイルの順序からはそう読めないので、`check` は警告 `scenario-same-time-order` を出します。ただし、条件と書き込みが同じ変数を指すとき（左辺、または比較の `variable`）だけです。同じ時刻でも、別の変数の条件と書き込みには警告は出ません。`T` での値が現在の値のままの `ramp` や `wave`（`from` のない `ramp`、`around` と `phase_deg` のない `sine` など）は `T` で値を変えないので、これにも警告は出ません。書き込みを先に書くか、書き込み前の値を確認したいときは、書き込みを後の時刻（`after_ms` か `at_ms`）にしてください。
- **他 ECU への伝搬や周期応答**: 時刻 `T` の `expect` が見るのは `T` 時点のサンプルだけであり、`set` 直後の他 ECU の次ステップ実行や CAN/LIN バス伝搬は待ちません。下流 ECU の反応を確認するときは `within_ms` つきの `expect` か `wait_until` を使います。

### 対応表（`variables`）のある participant

設定ファイルの participant に `variables`（対応表）があれば、シナリオに書く変数の名前と値は、対応の後のものです（[simulation-config.md](simulation-config.md#変数の名前と値を合わせるvariables)）。実行ファイルごとの名前や単位の違いは設定ファイルが吸収するので、シナリオは 1 つで済みます。一次式で変換した変数は実数になり、書いた値と読んだ値が丸めの分だけ違うことがあるので、`near` と `tolerance` で比べます。

### Control Peer 切断時の stale 値ガード（`PeerDisconnected`）

Control Peer が切断されたとき（`PeerInfo::connected == false`）、その participant の保持していた最後のサンプル値は、仮想時刻ステップ境界で同期配送される切断時刻 `t_disc` で無効化されます。同じ participant が再接続してより新しいサンプル（`t > t_disc`）を送るまで、その変数は未取得（`PeerDisconnected`）として扱われます。

- `expect`、`wait_until`、`within_ms`、`hold_for_ms`、`ramp`/`wave` 併設の `expect`（左右どちらかの変数間比較を含む）は、`t_disc` より前の古い値で偽合格しません。失敗詳細には `participant '<name>' disconnected at <t> ms` を記録します。
- 同様に、Control Server の `GetSnapshot` と `GetValues` も切断済み Peer（`PeerInfo::connected == false`）の古いキャッシュ値をライブ値として返しません。
- **適用範囲**: このガードは **Control Peer の切断**（`PeerInfo::connected == false`）に適用されます。`ecu.connected: false`、`ecu.bus.<net>.{connected,tx,rx}: false`、または CAN `faults` でバスからだけ切断されたライブ ECU は Control リンクを維持し続けて自身の変数を送信するため、ライブ ECU のバス断を検証するシナリオは、受信側 ECU の明示的なタイムアウト・途絶検出状態変数（例: `Dashboard.dashboard.engine_lost: true`）で検証してください。

## 書き込み

`set` は、時刻 T を付けた書き込みです。各 ECU の、T 以降に始まる最初のステップの先頭で反映され、そのステップのアプリケーションが新しい値を見ます。T が ECU のステップの間なら、次のステップで反映されます。

| 項目 | ルール |
|---|---|
| 1 つの `set` に、同じ participant の変数が複数ある | 同じステップでまとめて反映されます。 |
| `ramp` が書く時刻 | 変数ごとに、T、T + ステップ、T + 2 ステップ、…（その ECU のステップ）に、`from` から `to` への直線の上の値を書き、T + `over_ms` に `to` を書きます。 |
| `ramp` の始まりの値（`from` を省いたとき） | シナリオがその変数に最後に書いた値です。 |
| シナリオがまだ書いていない変数の始まりの値 | 最新のサンプルの値です。どのサンプルになるか（1 つもないか）は、controller のタイムステップによります（時刻 T の書き込みは、T より前のタイムステップで送るため。[timeline.md](timeline.md#記録の終わりrecorded_to_ms) の「記録の終わり（`recorded_to_ms`）」）。タイムステップによらない結果にするには、`from` を書きます。 |
| 書いた値もサンプルもない | 失敗です（`from` を書きます）。 |
| シナリオが書いた後に、ほかの書き手（ECU 自身など）が値を変えた | 始まりの値は変わりません。 |
| 書き込みの結果を確認する時点 | 反映する ECU のステップの、次の controller のステップです。 |
| 反映されなかった書き込み（ECU の setter が拒否した、相手が接続していない、など） | その手順の失敗です。 |
| いくつもの変数を書く 1 つの `set` で、ECU の setter がそのうちの 1 つを拒否した | その手順の失敗です。**その `set` の中で、拒否された変数より前の変数は、もう書き込まれていて、そのまま残ります。** 拒否された変数とその後ろは書き込まれていません。メッセージがその変数を挙げ、時間の軸のファイルは書き込みごとに印を付けます（[timeline.md](timeline.md#ファイルの形) の「ファイルの形」）。 |
| 動きのない間の `dither` の書き込み | 手順のものでない書き込みが、ECU のステップごとに 1 回出ます（[細かい揺れを重ねる](#細かい揺れを重ねるdither)）。同じ時刻・同じ participant の分は、1 つの書き込みにまとめます。断られると、その時点でまだ決まっていない最初の手順の失敗（`scenario-write`）です。1 つの `set` と同じで、その participant の入力のうち、断られたものより前の入力は、もう書き込まれています。 |

書き込みが、書いた時刻のステップに間に合わないことはありません。ランチャーは、時間ゲートで controller の各ステップを止め、次のタイムステップまでの書き込みを ECU に渡し終えてから進めます。時刻 0 の分は、全員が最初のステップの前で待っている間に渡します。

手順のものでない `dither` の書き込みが断られたときの文は、どの入力の揺れが、いつ、どの値を書いたかを言います。範囲の外だと言うのは、エージェントがそう言って断ったときだけで、ほかの拒否（つながっていない、コマンドが多すぎる、setter の例外など）は、状態と理由を言います。まとめた書き込みの入力の 1 つを ECU の setter が断ったときは、その入力を名指しし、それより前の入力（ECU がもう書き込んだもの）を並べます。まとめた書き込みのどの入力のせいかがわからないとき（コマンドが多すぎる、理由に変数の名前を言わない ECU など）は、participant を主語にして、その書き込みの入力と値を全部並べます。

## 波形で動かす（`wave`）

`wave` は、変数を決まった波形で動かします。次の例は、スロットルを、いまの値を中心に ±5 %、1 秒に 10 回の正弦波で 200 ms 動かします（[examples/ecu_main/scenarios/throttle_wave.yaml](../../examples/ecu_main/scenarios/throttle_wave.yaml) にある手順です）。

```yaml
  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, for_ms: 200 } }
```

変数ごとに、波形を 1 つと、その横に長さ（`for_ms`）と任意の中心（`around`）を書きます。1 つの手順に複数の変数を書けます（同じ変数は 1 回）。手順は、いちばん長い波形が終わると終わります。

### 波形の種類

| 波形 | 値の動き | 使える型 |
|---|---|---|
| `sine` | 中心 ± `amplitude` の正弦波で、中心から始まり、1/4 周期で最大になります。 | integer、real |
| `triangle` | 三角波で、山と谷の位置は `sine` と同じです。 | integer、real |
| `sawtooth` | のこぎり波で、周期の始めが最小で、直線で最大まで上がって戻ります。 | integer、real |
| `square` | 矩形波で、周期の始めから `duty` % の間が高い側です。 | integer、real、bool |
| `pulse` | `width_ms` の間だけ `value` になります。終わると、数は始まる時点の値に戻り、bool は `value` の反対になります（始まる時点の値によりません）。 | integer、real、bool |
| `noise` | 乱数で、1 つの値を `hold_ms` の間保ちます。 | integer、real |
| `chirp` | 周波数が `for_ms` の間に `from_hz` から `to_hz` へ変わる正弦波です。 | integer、real |
| `lag` | 一次遅れの形で `to` に近づきます（`tau_ms` で 63 %、その 5 倍で 99 %）。 | integer、real |
| `chatter` | スイッチのチャタリングで、`to`、元の値、`to`、元の値、… と `interval_ms` ごとに変わり、最後は `to` です。 | integer、real、bool |
| `points` | 時刻と値の表のとおりに動きます。 | どの型でも |

### 波形のキー

| 波形 | キー | 必須 | 意味 |
|---|---|---|---|
| `sine`、`triangle`、`sawtooth` | `amplitude` | はい | 中心からの振れ幅です。 |
| | `period_ms` か `frequency_hz` | どちらか | 周期です（下の「周期」）。 |
| | `phase_deg` | いいえ | 波形を始める位置で、90 なら 1/4 周期の所から始めます。 |
| `sawtooth` | `falling: true` | いいえ | 向きを逆にします。 |
| `square` | `low` と `high` | `amplitude` とどちらか | 低い側と高い側の値です。 |
| | `amplitude` | `low`・`high` とどちらか | 中心 ± `amplitude` の 2 つの値にします。 |
| | `period_ms` か `frequency_hz` | どちらか | 周期です。 |
| | `duty` | いいえ | 高い側の割合（%）で、既定は 50 です。 |
| | `phase_deg` | いいえ | 波形を始める位置です。 |
| `pulse` | `value` | はい（bool は省けます） | パルスの間の値です（bool で省くと `true`）。 |
| | `width_ms` | はい | パルスの長さです。 |
| `noise` | `amplitude` | はい | 乱数の幅です（`distribution` の行）。 |
| | `hold_ms` | はい | 1 つの値を保つ時間です。 |
| | `seed` | はい | 乱数の種です（下の「値の決まり方」）。 |
| | `distribution` | いいえ | `uniform`（既定）は中心 ± `amplitude` の一様分布で、`gaussian` は標準偏差が `amplitude` の正規分布です（標準偏差の 6 倍を超えません）。 |
| `chirp` | `amplitude` | はい | 中心からの振れ幅です。 |
| | `from_hz`、`to_hz` | はい | 始まりと終わりの周波数です（0 以上）。 |
| | `sweep` | いいえ | `linear`（既定）は毎秒同じ Hz ずつ、`log` は毎秒同じ倍率ずつ変わります。 |
| `lag` | `to` | はい | 近づく先の値です。 |
| | `tau_ms` | はい | 時定数です。 |
| | `from` | いいえ | 始まりの値です（省くと、いまの値から）。 |
| | `settle: true` | いいえ | 終わった後の値を `to` にします。 |
| `chatter` | `to` | はい | 最後に落ち着く値です。 |
| | `interval_ms` | はい | 値が変わる間隔です。 |
| | `bounces` | 横の `for_ms` とどちらか | 元の値に戻る回数です。 |
| | `seed` | いいえ | 書くと、変わる時刻が `interval_ms` の 1/4 まで前後にずれます。 |
| | `from` | いいえ | 元の値です（bool には書きません。`to` の反対です）。 |
| `points` | `[[<ms>, <値>], ...]` か CSV ファイル（`{ file: <パス>, value: <列> }`。[点を CSV ファイルから読む](#点を-csv-ファイルから読む)） | はい | 時刻（手順の始めからの ms、昇順）と値の表です。 |

bool の `square` には、`low`・`high` も `amplitude` も書きません（`false` と `true` です）。

`chirp` の周波数のルールは、`sweep` で違います。

| `sweep` | `from_hz` と `to_hz` |
|---|---|
| `linear` | 0 Hz から始めることも、0 Hz で終わることもできます（両方 0 はエラー）。 |
| `log` | どちらも 0 より大きい数です。 |

波形の横（波形と同じ階層）に書くキーは、次の 3 つです。

| キー | 意味 | 書ける波形 |
|---|---|---|
| `for_ms` | 長さです（周期の倍数でなくてもかまいません）。 | `pulse` と `points` には書きません（自分で長さを持ちます）。`chatter` は `bounces` か `for_ms` のどちらかです。 |
| `around` | 中心です。 | 中心のある波形（`sine`、`triangle`、`sawtooth`、`amplitude` の `square`、`noise`、`chirp`）だけです。 |
| `interpolate` | `points` の点の間のつなぎ方です。 | `points` だけです。 |

- **周期**は `period_ms`（1 以上の整数）か `frequency_hz`（0 より大きい数）のどちらかです。1 ms より短い周期は `frequency_hz` で書きます。
- **中心**（`around`）を省くと、前の手順が書いた値（シナリオがまだ書いていない変数の場合は現在の ECU サンプル値）を基準値として使います（決め方は `ramp` の `from` と同じです。[書き込み](#書き込み)）。ただし `t = 0` では最初のシミュレーションステップより前に書き込みを渡すため、まだサンプルが到着していません。未書き込みの変数に対して `t = 0` で `around` を省略すると `scenario-write` で失敗するため、`around` を明示するか先の手順で `set` してください。
- **`pulse`** には `around` を書けません。終わると、数は始まる時点の値に戻り、bool は `value` の反対になります（別の値にするには、次の手順で `set` します）。数の `pulse` は、始まる時点の値がなければ失敗するので、前の手順で `set` しておきます。
- **始まりの値**は、`lag` と `chatter` は `from`、`points` は最初の点で書きます。
- `${name}` は、波形の中の数の位置にも書けます（`amplitude: "${amp}"`）。

`points` の `interpolate` は、次のとおりです。

| `interpolate` | 点の間 | 使える型 |
|---|---|---|
| `linear`（数の既定） | 直線でつなぎます。 | integer、real |
| `hold` | 次の点まで値を保ちます。 | どの型でも（bool と enum は `hold` だけ） |

- `interpolate` は、`points` の中ではなく横に書きます（`{ points: [...], interpolate: hold }`）。点の与え方が増えても、書く場所はここです。
- 値を不連続に変える（段差）ときは `hold` で書きます（`linear` では、同じ時刻の 2 点はエラーです）。
- 最初の点が 0 より後なら、そこまでは、いまの値から最初の点への直線です（`hold` なら、いまの値のまま）。

### 終わった後の値

| 波形 | 終わった後の値 |
|---|---|
| 中心のある波形 | 中心（`around`、省いたときは始まる時点の値）に戻します。 |
| `low`・`high` を書いた `square`、bool の `square` | 低い側で終わります。 |
| `pulse` | 数は始まる時点の値に戻ります。bool は `value` の反対です。 |
| `points` | 最後の点の値のままです。 |
| `chatter` | `to` のままです。 |
| `lag` | `for_ms` の時点で達していた値のままです（`settle: true` なら `to`）。 |

続けて `around` のない `wave` や `from` のない `ramp` を書くと、この値から始まります。

### 値の決まり方

値は、手順が始まった仮想時間からの経過と、書いた数だけで決まります。ECU のステップ幅、controller のタイムステップ、実行の速度によりません。

`noise` と `chatter` の乱数も、`seed`、変数の名前（`<participant>.<変数>`）、時刻だけから作ります。同じシナリオは、どの OS でも毎回同じ値になり、失敗した実行をそのまま再現できます。変数の名前が入るので、2 つの変数に同じ `seed` を書いても、同じ列にはなりません（別々の入力に、そろった乱れは入りません）。

書く時刻は `ramp` と同じです。変数ごとに、T、T + ステップ、T + 2 ステップ、…（その ECU のステップ）にその時刻の値を書き、終わりの時刻に、終わった後の値を書きます。

integer は四捨五入します（ちょうど .5 は 0 から遠い側。計算の最後の桁だけ .5 からずれた値も、.5 として丸めます）。`dither` が有効な場合は、揺れを加算してから最後に 1 回だけ量子化します。`int32_t` 内の整数端点かつ重ね合わせのない `integer` `ramp`・`points` の線形補間は、有理数の最近接丸めと一致します。整数波形の小数端点は方向を正規化して積和演算（`std::fma`）で評価し、正逆の対称時刻で同じ結果にします（任意の小数端点や重ね合わせ全般に対する十進有理数の厳密計算は保証しません）。それでも、丸めの境界のごく近くの値は、OS やコンパイラーによって 1 違うことがあります（`sine`、`chirp`、`lag` は C ライブラリの関数を使い、最後の桁が同じとは限りません）。integer の入力に掛けた波形の結果を確認するときは、`ge` と `le` で幅を持たせて書きます。

明示した値と計算から導く値は、次の時点で分けて確認します。

| 値 | 確認する時点 |
|---|---|
| `set` の値、`enum` の `points`/CSV/名前/数値（`int64_t` 全域）、明示した `low`、`high`、`value`、`to`、`from`、`around`、振幅、`points` の値、`real` 変数に `around` を書いたときの `around` ± `amplitude` | 照合（`scenario-value`）です。 |
| その `integer` 変数に対する直近の非スキップ手順が `int32_t` 外の `set` である状態で続く、基準を要する `ramp`・`wave`（`from`/`around` 省略、または `0 ms` より後から始まる `points`） | 照合（`scenario-value`）です。照合は時刻・位相・動作終了値・ECU サンプルを模擬しません。 |
| `integer` 変数の `around` ± `amplitude`、`around` を省いた波形、`gaussian` の `noise`、`dither` の重ね合わせ、前の動作や ECU サンプルからの継承値 | 実行中の送信直前に、重ね合わせと最終量子化の後で判定します。違反時はそのコマンドを送信せずにシナリオを失敗させます（`scenario-write`。値を黙って丸めません）。`dither` の乗った `integer` 変数では、照合が警告の見積もり（`scenario-dither-range`）を出すことがあります。 |

`square` は、値そのものを高い側と低い側に切り替えます（ECU がピンのエッジを見る入力）。ECU がデューティーや周波数を数の変数として受ける PWM の入力には、その変数に `set` や `ramp`、`sine` を使います。

`vehicle_sil::signal`（[`signal/waveform.hpp`](../../libs/signal/include/vehicle_sil/signal/waveform.hpp)）に同じ計算の関数があり、自分の C++ のコードからも使えます。

### 点を CSV ファイルから読む

`points` には、点の表の代わりに CSV ファイルとその列を書けます。記録した値の列を、そのまま入力に流すときに使います。
次の例は、[examples/ecu_main/scenarios/throttle_trace.yaml](../../examples/ecu_main/scenarios/throttle_trace.yaml) の 15 行で、同じディレクトリの `throttle_trace.csv` の列 `throttle` を、最初の列の時刻（ms）で流します。

```yaml
  - wave: { Engine.engine.throttle: { points: { file: throttle_trace.csv, value: throttle } } }
```

| キー | 必須 | 意味 |
|---|---|---|
| `file` | はい | CSV ファイルです。その手順を書いたファイル（シナリオのファイルかテンプレート）があるディレクトリからの相対パスで、ディレクトリの区切りは `/` です。[ほかのファイルのパス](#ほかのファイルのパス)を見てください。 |
| `value` | はい | 値の列の名前です。 |
| `time` | いいえ | 時刻の列の名前です。省くと最初の列です。 |
| `time_unit` | いいえ | 時刻の単位で、`ms`（既定）か `s` です。どちらも手順の始めからの時刻で、整数の ms になる値を書きます（`s` の `0.25` は 250 ms）。 |

- CSV の 1 行目は列の名前で、その下の 1 行が 1 点です。区切りは `,` で、セルを `"` で囲めます（中の `"` は `""`）。UTF-8 で、先頭の BOM、CRLF の改行、空行はかまいません。どの行も、1 行目と同じ数のセルを持ちます。
- 読んだ点は、`[[<ms>, <値>], ...]` に書いたときと同じ決まりで照合し、同じ値を書きます（時刻は昇順、値は型と範囲、`interpolate` は横に書く、ECU のステップより細かい点の警告）。値のセルは数です。bool は `true`、`false`、`1`、`0`、enum は項目の名前か値です。integer の値には 16 進（`0x3C`）も書けます。
- 1 つのファイルの別の列を、別の変数に使えます。ファイルは照合のときに 1 回だけ読みます。値の行は 100000 行まで、ファイルは 16 MiB までです。
- `file`、`value`、`time`、`time_unit` には `${名前}` を書けます（同じシナリオに、別の記録を流す）。
- ファイル、パス、列のエラーは `scenario-points-file` です。セルのエラーは、`[[<ms>, <値>], ...]` と同じ `value`（時刻）と `scenario-value`（値）です。指摘の行はシナリオの `file` の行で、メッセージが CSV の何行目のどの列かを言います（セルは 20 文字で切ります）。セルのエラーは、1 つの `points` につき最初の 1 つだけを言います。

### ECU のステップより細かい波形

ECU は、ステップごとに 1 回だけ入力を受け取ります。それより細かい波形は、書いたとおりには ECU に見えません。照合（`check --scenario`、`run --scenario` の最初）は、相手の ECU のステップ幅と比べて、ECU に実際に見える形を警告で示します。警告なので、実行はできます。`--strict` では照合で失敗します。

| 指摘のコード | 表示されるとき |
|---|---|
| `scenario-wave-undersampled`（警告） | 周期がステップ幅の 2 倍より短い（`sine`、`triangle`、`sawtooth`、`square`。`chirp` は高い側の周波数）。 |
| | `sine`、`triangle` が、ECU が値を受け取るどの時刻にも同じ値になる（周期がステップ幅の 2 倍で、中心から始まるとき。ECU には一定の値に見える）。 |
| | `pulse` の `width_ms`、`noise` の `hold_ms`、`linear` の `points` の点の間隔、`chatter` の `interval_ms`（`seed` があればその半分）がステップ幅より短い。 |
| | `hold` の `points` に、ECU に反映されない点がある（点の間隔は見ない）。 |
| `scenario-wave-duty`（警告） | `square` の高い側の長さ（周期 × `duty`）がステップ幅の倍数でない（ECU に見えるデューティーを示す）。 |
| | 周期がステップ幅の倍数でない。 |
| `scenario-wave-coarse`（注記） | `sine`、`triangle`、`sawtooth`、`chirp` の 1 周期が 8 ステップより少ない（山と谷を取りこぼすことがある）。 |
| `scenario-wave-not-checked`（注記） | 相手の participant のステップ幅がわからないので、比べていない。 |

ステップ幅 10 ms の ECU に、周期 30 ms、デューティー 25 % の矩形波を書いたときの例です。

```text
warning: pwm.yaml:5: the square of Door.lamp is high for 7.5 ms of each period of 30 ms (duty 25 %), but participant 'Door' takes its inputs once per step of 10 ms: the ECU sees it high for 10 ms of each period (33.3 %). Make the high time (period x duty / 100) a multiple of 10 ms; to run it as it is without this message, add undersampled: ok to the step [scenario-wave-duty]
```

意図したとおりで、そのまま実行するときは、その手順に `undersampled: ok` を書きます。その手順には、上の 4 つの指摘が表示されなくなります。

```yaml
  - wave: { Door.lamp: { pulse: { width_ms: 3 } } }
    undersampled: ok
```

波形ごとの補足です。

| 波形 | 補足 |
|---|---|
| なめらかな波形（`sine`、`triangle`、`sawtooth`） | 警告は、形が見える周期（ステップ幅の 8 倍以上）を勧めます。 |
| ステップ幅より短い `pulse` | パルスの間（始まりの時刻を含み、終わりの時刻を含まない）に ECU のステップの時刻が 1 つあれば 1 ステップの間だけ見え、なければ見えません。 |
| `hold` の `points` | 段差を書くためのものなので、点の間隔が短くても警告しません。 |

ECU に見える値の並びは、手順がいつ始まるかによりません（書き込みは T、T + ステップ、… で、ECU は 1 つずつ別のステップで受け取ります）。

短い `pulse` が見えないのは、始まりと終わりの書き込みが同じステップで反映され、後の方が残るためです。ステップ幅 10 ms の ECU なら、107 ms に始まる 5 ms のパルスは 110 ms のステップで見え、101 ms に始まるものは見えません。手順の時刻が実行の前にわかるとき（`at_ms`、長さの決まった手順の後）は、どちらになるかを警告が示します。わからないとき（`wait_until` の後など）は、わからないことを示します。

`hold` の `points` で警告するのは、値が ECU に 1 度も反映されない点があるときで、次の 2 つです。

- 手順の始めからステップ幅ごとの書き込みが、その点の区間に 1 つもない（点をステップ幅の倍数の時刻に置けば起きません）。
- 最後の点の直前の点の書き込みが、終わりの書き込みと同じステップで反映される（短い `pulse` と同じルールです）。

動かしようのないものは、警告ではなくエラーです。周期や幅が 0 以下、`noise` に `seed` がない、`points` の時刻が昇順でない、型に合わない波形（bool に `sine` など）、範囲の外が、これに当たります。

## 細かい揺れを重ねる（`dither`）

`dither` は、入力に、中心が 0 で終わりのない波形を重ねます。
ECU に書く値は、**手順が入力に置いた値（基準）に、その時刻の揺れを足して、変数の型に丸めたもの**です。
基準は、`set` の値か、`ramp` や `wave` のその時刻の値です。揺れは、基準を動かしても乗ったままです。

```yaml
vehicle_sil_scenario: 2
inputs:
  Engine.engine.throttle:
    dither: { triangle: { amplitude: 2, period_ms: 40 } }   # シナリオの終わりまで乗る
steps:
  - set: { Engine.engine.throttle: 50 }                     # 48〜52 で揺れる
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 1000 } }   # 基準が動く。揺れは続く
  - after_ms: 500
    dither: { Engine.engine.throttle: none }                # 外す。基準（80）を 1 回書く
  - after_ms: 500
    dither: { Engine.engine.throttle: { noise: { amplitude: 1, hold_ms: 10, seed: 7 } } }
```

書く場所は 2 つです（動かせる例は [examples/ecu_main/scenarios/throttle_dither.yaml](../../examples/ecu_main/scenarios/throttle_dither.yaml)）。

- **最上位の `inputs`**: `inputs: { <変数>: { dither: <波形> } }`。シナリオの始めから乗っています。
- **手順 `dither`**: `dither: { <変数>: <波形> }` はその時刻から揺れを替え、`dither: { <変数>: none }` は外します。手順は時間を取りません（終わりは T）。外す語は `none` です（`off` は、YAML の道具によっては `false` に読まれるので使いません）。

波形は、`wave` と同じ書き方の `sine`、`triangle`、`sawtooth`、`amplitude` の `square`、`noise` です。キーも `wave` の同じ波形と同じで、数の位置に `${name}` を書けます。`for_ms`（終わりがない）と `around`（中心は基準）は書けません。長さのある波形（`pulse`、`lag`、`chatter`、`points`、`chirp`）と、`low`・`high` の `square` はエラーです。使える変数は integer と real の入力だけです。

- **基準**: 揺れが乗るのは、手順がその入力に値を置いてからです。宣言しただけの入力には、最初の `set`、`ramp`、`wave` まで何も書きません。基準のない入力への手順 `dither` も、書かずに通ります（結果の時刻は T）。
- **揺れは仮想時刻そのものの関数**です。手順 `dither` を置いた時刻からではなく、仮想時刻 0 から数えます（周期 40 ms の `triangle` は、いつ置いても 10、50、90 ms、… が山）。ずらすには `phase_deg` を書きます。`noise` は、`wave` と同じく `seed`、変数の名前、時刻から作ります。
- **足してから丸める**: integer の入力では、丸める前の基準に足します。10 から 11 への `ramp` の途中（10.4）に +0.2 の揺れが乗ると、10.6 で 11 を書きます。`from` や `around` を省いた次の動きが始まる値は、揺れを含まない基準（型に丸めた値）です。`dither` が有効な間に `int32_t` 外へ直接 `set` した場合は、送信前に基準値の違反として拒否します（`scenario-write`）。動作中でない純粋な `int64_t` `set` を `dither: none` で再送する場合は `int32_t` に制限しませんが、動作中の波形を再送する場合は波形として `int32_t` を検査します。
- **書く時刻**:
  - `set`、`ramp`、`wave` の書き込みは、今までどおりの時刻に、揺れを足した値を書きます。動きの間（T から終わりまで）に書くのは、動きの書き込みだけです。
  - 動きのない間は、その ECU のステップの時刻（0、ステップ、2 × ステップ、…）ごとに 1 回、基準 + 揺れを書きます。その時刻に手順の書き込みがあれば、それが揺れを運ぶので、足しません。
  - 手順 `dither` は、基準のある入力に、T に 1 回書きます（外すときは基準、替えるときは基準 + 新しい揺れ）。同じ時刻のほかの手順の書き込みも、その時刻に最後に置いた揺れで書きます。
  - ステップの間の時刻の `set` と、ステップの間で終わる動きの終わりの値は、次のステップで、そのステップの時刻の揺れの書き込みより先に入ります（そのステップでは、揺れの書き込みが残ります）。
- **揺れのない入力は変わりません**。書く回数も値も、ほかの入力に揺れがあるかどうかによりません。書くたびに 1 回働く入力（要求の入力など）に `dither` を重ねると、ステップごとに書くことになります。
- **範囲**: 重ね合わせと最終量子化の後に基準 + 揺れが変数の宣言範囲や `int32_t` を出る場合、または `dither` が有効な間に直接 `set` した基準が `int32_t` 外にある場合は、そのコマンドを送信する前に停止し、シナリオは失敗します（`scenario-write`。値を黙って丸めません。物理型の上下限・実行時の宣言差・setter の拒否は引き続き ECU の Agent が最終検証します）。照合は、文面の基準 ± 振幅が範囲を出うるときに警告の見積もりを出します（`scenario-dither-range`。下の「照合」）。
- **機種**: 手順 `dither` の変数がその機種にないときは、ほかの手順と同じく、手順の全体をスキップします。`inputs` に宣言した入力がないときは、その宣言だけを使わず、注記（`scenario-input-skipped`）で言います。ただし、`dither` および `inputs` の `dither` における型非依存の構文エラー（未知のキー、不正な波形指定、不正な波形パラメーターなど）は、不在の変数でも実行前に拒否します。
- 揺れが ECU のステップより細かいときの警告（`scenario-wave-*`）は、`wave` と同じです。黙らせるには、`inputs` のその入力か、手順 `dither` に `undersampled: ok` を書きます。

## 動かしている間ずっと確認する

`ramp` と `wave` の横に `expect` を書くと、動かしている間ずっと、条件が成り立つことを確認します。

```yaml
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 1000 } }
    expect: { Engine.engine.speed: { le: 3000 } }
```

見るのは、条件の変数ごとに、時刻が T から U までのサンプルの全部です。

| 記号 | 意味 |
|---|---|
| T | 手順の時刻です。 |
| E | 手順の終わりの時刻です。 |
| U | 終わりの値（`to`、波形の終わった後の値）を書いた変数の ECU が、それを反映するステップの時刻です。 |

U は、E が ECU のステップの上なら E、間なら次のステップです（変数が複数の ECU にあれば、いちばん遅いもの）。T より前のサンプル（動かす前の値）と U より後のサンプルは見ません。こうすることで、T と E が ECU のステップの上か間かで、合否が変わりません。ほかの ECU の変数も、同じ T から U までのサンプルを見ます。

| 項目 | ルール |
|---|---|
| 成功する条件 | 書き込みが全部反映され、かつ条件が U まで成り立ったときです。 |
| 結果の `at` と、次の手順が数える終わり | E のままです（`expect` を書いても、手順の時刻と終わりは変わりません）。 |
| 結果が決まる順 | 書き込みか条件のどちらかが残っている間は、後ろの手順の結果が先に決まっても、この手順の結果は決まりません。 |
| 区間に 1 つもサンプルのない変数 | 確認しなかったことになり、U で失敗です（`no sample of <変数> in that time`）。 |
| `within_ms`、`hold_for_ms` | 書けません（エラー）。 |
| 条件が成り立たなかった | そのサンプルの時刻で失敗です（`scenario-failed`）。 |
| 書き込みが反映されなかった | `scenario-write` です。 |
| 両方が起きた | `code` は、ランチャーが先に知ったほうです（[結果](#結果)）。 |

- サンプルのない変数の扱いは、`hold_for_ms` の `expect` と違います。T より前のサンプルでは判定しません（[値の見え方](#値の見え方)）。変数間比較では右辺にも同じルールを対称に適用し、両辺とも T より前のサンプルは使わず、区間 `[T, U]` にサンプルが 1 つも届かなかった変数（左辺・右辺）があれば U で失敗します。1 つの変数に定数比較と変数比較を併記したとき（`{ ge: { variable: B.x }, le: 100 }`）は比較単位で評価するため、定数条件に反した時点で右辺の到着を待たずに失敗します。
- ほかの区間で確認するときは、`expect` を別の手順にして、`ramp` や `wave` の後に置きます。
- 失敗の文は `hold_for_ms` と同じ形で、区間と、見たサンプルを示します: `not true during the ramp (from 1000 ms to 2000 ms): at 1340 ms Engine.engine.speed le 3000, but it was 3050 (its sample of 1340 ms)`。U が E と違うときは、区間に `, where its end (2000 ms) takes effect` が付きます。

### `expect` の変数がないとき

設定ファイルで `expect` の変数がない（`absent: true`、機種が無効にした participant）ときは、`expect` だけをスキップし、`ramp` や `wave` は書いたとおりに動かします。ある変数の条件も一緒に見ません（手順ごとスキップするときと同じ考え方です）。動かす変数がないときは、手順の全体をスキップします（[ない変数を使う手順のスキップ](#ない変数を使う手順のスキップ)）。

| 表示される所 | 内容 |
|---|---|
| 手順の文 | `ramp ... over 100 ms, expect not checked: <条件>` |
| 照合の警告 `scenario-mixed-absent` | `the ramp runs; its expect is not checked (...)` の形です。`--strict` では実行前に失敗します。 |
| 数 | 照合と実行の合否の行（`1 expect not checked`）、JSON の `unchecked_expects`、`vehicle_sil_launch test` の表（`1 expect was not checked`）です。 |
| 理由 | 人向けの出力は表の下の `line <行> expect not checked: <理由>`、JSON は手順の `expect_skipped` です。 |

## CAN・J1939 のアサーション（`codecs`、`expect_can`）

`expect_can` は、設定済みの CAN ネットワーク（`kind: can`）を監視し、`within_ms` の間に届く J1939 または Raw CAN メッセージを確認します。オフライン CLI や GUI `/can` と共通の C++ ランタイムデコーダ（`vehicle_sil::can_codec`、[j1939-codec.md](j1939-codec.md)）を使い、デコード済み信号の値・状態・名前付き特殊値までシナリオ内で直接アサートできます。

### コーデックの紐付け（`codecs`）

コーデックの `message:` 名でメッセージを選択したり、`expect:` でデコード済み信号を検査したりするには、`.yaml`・`.yml`・`.json`・`.dbc` のコーデックファイルを次のどちらかで紐付けます。

- `simulation.yaml` の `networks[].codecs`（その設定ファイルで動かす全シナリオで共有。[CAN・J1939 コーデック定義](simulation-config.md#canj1939-コーデック定義networkscodecs)）
- シナリオ最上位の `codecs:`（そのシナリオ専用。シナリオファイルのディレクトリを基準にルート内で解決）

最上位 `codecs:` の各要素は次のキーを持つマッピングです。

| キー | 必須 | 値 |
|---|---|---|
| `network` | はい | `simulation.yaml` に宣言された CAN ネットワーク名（`kind: can`） |
| `file` | はい | シナリオディレクトリ内の `.yaml`・`.yml`・`.json`・`.dbc` コーデックファイルへの相対パス（`${name}` は不可） |
| `dbc_mode` | いいえ | `.dbc` ファイルの分類モード: `auto`（既定）、`raw`、`j1939` |

`simulation.yaml` の `networks[].codecs` とシナリオの `codecs:` はネットワークごとに統合されます。同じネットワークでメッセージ定義が衝突すると `check --scenario` が `scenario-codec-conflict` で失敗します。`message:` も `expect:` も使わないヘッダーのみの確認（`j1939` の `pgn` や `raw` の `id`）ではコーデックファイルは不要です。

### `expect_can` のキーとセレクター

`expect_can` 手順には `expect_can` と `within_ms`（仮想時間の正の整数ミリ秒）の両方が必須です（`hold_for_ms` と `timeout_ms` は併用できません）。

| `expect_can` のキー | 必須 | 値 |
|---|---|---|
| `network` | はい | `simulation.yaml` に宣言された CAN ネットワーク名 |
| `j1939` | `j1939` と `raw` のどちらか 1 つ | J1939 対象セレクター: `message`（コーデックメッセージ名）または `pgn`（`0..0x3FFFF`。`PF < 0xF0` の PDU1 PGN は下位バイトが `0`）の少なくとも一方と、任意の `sa`（`0..0xFF`）、`da`（`0..0xFF`、PDU1 のみ有効） |
| `raw` | `j1939` と `raw` のどちらか 1 つ | Raw CAN 対象セレクター: `message`（コーデックメッセージ名）または `id`（`0..0x1FFFFFFF`。`id > 0x7FF` と `extended: false` の組み合わせは不可）の少なくとも一方と、任意の `extended`（`true` または `false`）。RTR フレームは常に対象外 |
| `match` | はい | `within_ms` 内に届いた対象メッセージの評価方式: `first` または `any` |
| `expect` | いいえ | `<信号名>: <期待値>` の空でないマッピング（`j1939.message` または `raw.message` の指定が必須） |

`message` と明示ヘッダー項目（`pgn`、`sa`、`da`、`id`、`extended`）を併記したとき、コーデック定義と矛盾すると `check` が `scenario-can-target` を報告します。`expect_can` 内のスカラー値（`network`、`match`、`message`、`pgn`、`sa`、`da`、`id`、`extended`、比較オペランド、`tolerance`、`state`、`special`、および `within_ms`）では `"${name}"` パラメーター展開を使えます。

`expect:` の各信号には、互いに排他的な次の 4 形式のいずれかを書きます。

| 形式 | 書き方 | 確認する内容 |
|---|---|---|
| スカラー省略形 | `<数値>` または `<列挙名>` | `{ eq: <値> }` と同じ。デコード状態 `valid` を要求 |
| 比較演算子 | `{ eq, ne, ge, le, gt, lt, near, tolerance }` | 並べた演算子がすべて成り立つこと（`near` には `tolerance >= 0` が必須、`near` なしの `tolerance` は不可）。デコード状態 `valid` を要求。純粋な列挙信号は `eq`/`ne` と列挙名のみ可。`VAL_` 付き数値信号は `eq`/`ne` で数値・列挙名のどちらも可、大小比較と `near` は数値のみ |
| 信号状態 | `{ state: valid \| not_available \| error \| out_of_range \| undefined \| special }` | デコードされた `SignalState` そのものが一致すること |
| 名前付き特殊値 | `{ special: "<名前>" }` | コーデック上でその信号に定義された特殊値名に一致すること |

`expect:` に複数の信号を書いたときは、同じ 1 件の対象メッセージですべての信号が同時に成り立つ必要があります。

### 対象選択と期待値評価の違い：`match: first`（A）対 `match: any`（B）

評価は**対象選択**と**期待値評価**の 2 段階に分かれます。

1. **対象選択**は、観測したバスメッセージがこの手順の候補かどうかを決めます（`network`、`j1939`/`raw` の種別、ヘッダー条件 `pgn`/`sa`/`da` または `id`/`extended`、転送完了状態、さらに `message:` 指定時は多重化セレクターを含めてそのコーデック定義に一致すること）。無関係なフレーム、未完了・中断された J1939 トランスポート転送、セレクターを読めない断片は対象メッセージにならず、無視されます（`match: first` を確定させず、`matched_count` も増やしません）。
2. **期待値評価**は、対象として選ばれたメッセージにだけ適用されます（定義に対するペイロード長と `expect:` 内の全信号を検証）。

最初の対象メッセージで即座に成否を決めたいかに応じて `match` を選びます。

- **A — `match: first`**: 区間 `[from, until]` 内で観測された**最初の対象メッセージ**だけで直ちに成否を決めます。ペイロードのデコードと `expect:` の全信号が一致すれば（または `expect:` を省略していれば）即成功、一致しなければ後続を待たずに即失敗（`scenario-failed`）します。コマンド応答や単発イベントで、初回の応答自体が期待値どおりであることを求める場面に向きます。
- **B — `match: any`**: 区間 `[from, until]` 内の対象メッセージを順に評価し、`expect:` を満たすものが 1 件でも届いた時点で成功します。途中の不一致では即失敗せず、直近 1 件の不一致証拠だけを保持し（メモリ `O(1)`）、期限 `until` まで一致がなければその証拠とともに失敗します。J1939 `EEC1` のような周期送信メッセージが目標値へ到達するのを待つ場面に向きます。
- 区間 `[from, until]` に対象メッセージが 1 件も届かなかったときは、`first`・`any` ともに `until` で失敗（`scenario-failed`、`matched_count: 0`）します。

#### 具体例: 同じバス・PGN・SA で内容が順に変わるとき

[examples/ecu_main](../../examples/ecu_main) で `0 ms` に `Engine.engine.throttle: 50` を設定すると、`Engine`（`SA 0x00`）は同じバス（`J1939_CAN`）・同じ PGN（`0xFF10`）・同じ送信元アドレス（`SA 0x00`）で `EngineSpeed` を `100 ms` ごとに送信します（`0 ms: 50 rpm`、`100 ms: 550 rpm`、`200 ms: 1050 rpm`、`300 ms: 1550 rpm`、`400 ms: 1800 rpm`）。`scenarios/codecs/j1939.yaml` にメッセージを定義します。

```yaml
vehicle_sil_codec: 1
messages:
  - name: EngineSpeed
    proprietary_b: 0x10
    length: 2
    signals:
      - name: speed
        start_bit: 0
        length: 16
        unit: rpm
```

この同じ送信列に対して `scenarios/speed_check.yaml` で `speed >= 1700` を確認します。

```yaml
vehicle_sil_scenario: 2
name: j1939 speed check
codecs:
  - network: J1939_CAN
    file: codecs/j1939.yaml
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect_can:
      network: J1939_CAN
      j1939: { message: EngineSpeed, pgn: 0xFF10, sa: 0x00 }
      match: any           # "first" に替えると 0 ms（50 rpm）で即失敗する
      expect:
        speed: { ge: 1700 }
    within_ms: 500
```

同じバス上の送信列に対して `vehicle_sil_launch run simulation.yaml --scenario scenarios/speed_check.yaml` を実行すると、`match`・`within_ms`・対象セレクターの違いで次の 4 通りの結果に分かれます。

| 条件 | 合否（終了コード） | `at_ms` | `matched_count` | 決定した `can_evidence`／失敗理由 |
|---|---|---|---|---|
| `match: first`、`within_ms: 500` | `FAILED`（`1`） | `0 ms` | `1` | 最初の対象メッセージ（`0 ms: speed=50 rpm (expected ge 1700)`）で即失敗します。後から届く `400 ms` の `1800 rpm` では救済されません。 |
| `match: any`、`within_ms: 500` | `passed`（`0`） | `400 ms` | `5` | `50`・`550`・`1050`・`1550 rpm` を読み飛ばし、5 件目（`400 ms: speed=1800 rpm (ok)`）で成功します。 |
| `match: any`、`within_ms: 250` | `FAILED`（`1`） | `250 ms` | `3` | `400 ms` より前に期限切れになり、`matched 3 ... messages ... last at 200 ms: speed = 1050 rpm [state=valid] (expected ge 1700)` を報告します。 |
| `match: any`、`sa: 0x01`、`within_ms: 250` | `FAILED`（`1`） | `250 ms` | `0` | `SA 0x01` に一致するメッセージが 1 件も届かず、`no matching J1939_CAN j1939 'EngineSpeed' SA 0x01 arrived within 250 ms` を報告します（未到着と値不一致を区別）。 |

`match: first`（`--record-can` 付き）と `match: any` を実測した CLI 出力の抜粋です。

```text
# match: first (exit code 1)
line 9 can evidence: J1939_CAN j1939 EngineSpeed (PGN 0xFF10, SA 0x00) at 0 ms first_seq=2 [matched=1]: speed=50 rpm (expected ge 1700)
error: scenarios/speed_first.yaml:9: expect_can J1939_CAN j1939 EngineSpeed SA 0x00 [first]: speed ge 1700 (within 500 ms): first matching J1939_CAN j1939 'EngineSpeed' SA 0x00 at 0 ms did not match: speed = 50 rpm [state=valid] (expected ge 1700) [scenario-failed]

# match: any (exit code 0)
line 9 can evidence: J1939_CAN j1939 EngineSpeed (PGN 0xFF10, SA 0x00) at 400 ms first_seq=6 [matched=5]: speed=1800 rpm (ok)
```

#### `match: any`・`match: first`・信号状態・Raw CAN の組み合わせ

```yaml
vehicle_sil_scenario: 2
name: j1939 engine speed and response
codecs:
  - network: J1939_CAN
    file: codecs/j1939.yaml
  - network: J1939_CAN
    file: codecs/vehicle.dbc
    dbc_mode: auto
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect_can:
      network: J1939_CAN
      j1939: { message: EEC1, pgn: 0xF004, sa: 0x00 }
      match: any
      expect:
        EngineSpeed: { near: 1800, tolerance: 50 }
        DriverDemandTorque: { state: not_available }
    within_ms: 500
  - expect_can:
      network: J1939_CAN
      j1939: { message: CmdReply, pgn: 0xEF00, sa: 0x00, da: 0x28 }
      match: first
      expect:
        AckCode: Accepted
        FaultStatus: { special: FaultActive }
    within_ms: 200
```

Raw CAN のアサーションも同じ規則で書けます（`message:` と `expect:` を省いた到達確認も可能です）。

```yaml
steps:
  - expect_can:
      network: BodyCAN
      raw: { message: DoorStatus, id: 0x210, extended: false }
      match: first
      expect:
        DoorOpen: 1
        BatteryVolt: { ge: 11.5, le: 14.5 }
    within_ms: 100
  - expect_can:
      network: BodyCAN
      raw: { id: 0x18FF5001, extended: true }
      match: any
    within_ms: 200
```

### 仮想時刻区間、J1939 TP 完了規則、`--record-can` 有無の同等性

- **両端含む `[from, until]` 区間と同一時刻の到着順評価**: 仮想時刻 `T` に始まる `expect_can` は閉区間 `[from, until]`（`from = T`、`until = T + within_ms`）を監視します。任意の時刻 `t` では、`from == t` の監視開始が時刻 `t` の CAN 観測評価より先に実行され、`until == t` の期限終了は時刻 `t` の全 CAN 観測を評価した後に実行されます。同じ仮想時刻を持つ複数のメッセージはまとめずに到着順どおり 1 件ずつ評価するため、`match: first` は先着の 1 件で判定し、`match: any` は順に全件を評価します。`--stop-at-ms` を指定した実行では `>= stop_at_ms` の観測は使われず、すでに開始している `expect_can` は期限 `until == stop_at_ms` で確定します（[simulation-run.md](simulation-run.md#実行中) の「実行中」）。
- **J1939 TP の `started_at` と `observable_at`**: シングルフレーム J1939 メッセージと Raw CAN フレームはフレーム時刻で観測可能になります（`started_at == at == observable_at`）。マルチフレームの J1939 トランスポート（BAM、RTS/CTS）は、転送開始時刻 `started_at`（`TP.CM` 通知時刻）と観測可能時刻 `observable_at`（BAM は最終 `TP.DT`、RTS/CTS は `TP.CM_EndOfMsgACK` の `ack_at`）を分けて扱います。区間判定は `observable_at` で行うため、`from` より前に開始して `[from, until]` 内で完了した TP メッセージは完了時点で観測されます。未完了・タイムアウト・中断の TP 転送や、セレクターを読めない断片から物理値をデコードすることはありません。
- **`--record-can` の有無による同等性と Trace 行への紐付け**: `expect_can` を含むシナリオでは受動的な受信専用 CAN オブザーバーが自動で有効になるため、`--record-can` は不要です。合否、時刻、`matched_count`、デコード済み信号値は `--record-can` の有無で変わりません。`--timeline` と一緒に `--record-can` を有効にすると、`steps[].can_evidence` に `.canlog` のフレーム連番（`raw` は `seq`、`j1939` は `first_seq` と `last_seq`）が記録され、`vehicle_sil_control timeline j1939`・`timeline can` や GUI `/can` の時系列 Trace 行と直接対応付けられます（[CAN・J1939 アサーションの証拠（`steps[].can_evidence`）](timeline.md#canj1939-アサーションの証拠stepscan_evidence)）。

## シナリオを使い回す

| したいこと | 書くもの | 見る所 |
|---|---|---|
| 同じシナリオを、すべての機種で実行する | 設定ファイルの `variants` と、`vehicle_sil_launch test` | [機種とパラメーター](#機種とパラメーター)、[simulation-run.md](simulation-run.md#シナリオをまとめて実行するvehicle_sil_launch-test) の「シナリオをまとめて実行する（`vehicle_sil_launch test`）」 |
| 機種ごとに値を変える | `params` と `${name}` | [パラメーター（`params`、`${name}`）](#パラメーターparamsname) |
| 機種にない変数を使う手順をスキップする | 変数の項目の `absent: true`、または機種の participant の `enabled: false` | [ない変数を使う手順のスキップ](#ない変数を使う手順のスキップ) |
| 一部の機種だけでシナリオを実行する | `only` | [機種を限定する（`only`）](#機種を限定するonly) |
| 実装ごとに変数の名前や単位を変える | 設定ファイルの `variables` | [simulation-config.md](simulation-config.md#変数の名前と値を合わせるvariables) の「変数の名前と値を合わせる（`variables`）」 |
| 実装ごとにネットワークの名前を変える | 設定ファイルの `network_names`（シナリオの `expect_can`・`faults` はシミュレーション側のネットワーク名を書く） | [simulation-config.md](simulation-config.md#ネットワークの名前を合わせるnetwork_names) の「ネットワークの名前を合わせる（`network_names`）」 |
| シナリオと選択（機種、パラメーター、participant、速さ）を 1 つのファイルで共有する | 要求ファイル: `check`・`run`・`test` の `--request`（`test` は共有できる実行設定を受け、`scenario`/`case` などの単発実行向けキーは拒否します）。ファイルに設定ファイルの名前は書きません。シナリオの相対パスは、設定ファイルのあるディレクトリから読みます | [simulation-run.md](simulation-run.md#要求ファイル--request) の「要求ファイル（`--request`）」、[examples/ecu_main/requests/throttle_step.json](../../examples/ecu_main/requests/throttle_step.json) |
| 複数のシナリオで共通の手順を使い回す | `template: <パス>` とテンプレートファイル（`vehicle_sil_scenario_template: 2`） | [手順テンプレート](#手順テンプレートtemplatevehicle_sil_scenario_template)、[examples/ecu_main/scenarios/templates/throttle_check.yaml](../../examples/ecu_main/scenarios/templates/throttle_check.yaml) |
| 直接手書き・テンプレート＋名前付きケース・GUI 記録を比べる | 同じ `vehicle_sil_scenario: 2` 手順構文と `<participant>.<変数>` 対 `${name}` | [シナリオの 3 つの書き方を比べる](#シナリオの-3-つの書き方を比べる)、[gui.md](gui.md#操作をシナリオとして保存する) |
| 同じシナリオを、別の設定ファイルで実行する | その設定ファイルを引数に渡します。ない participant があれば、エラー `scenario-variable` です | [照合（`check --scenario`、`run --scenario` の最初）](#照合check---scenariorun---scenario-の最初) |

今のシナリオにできないこと:

- participant の名前をパラメーターにすること。

## 機種とパラメーター

設定ファイルに機種（`variants`）があるとき、同じシナリオをどの機種にも使えるように、次の 3 つがあります。

| 仕組み | すること |
|---|---|
| [パラメーター](#パラメーターparamsname) | 手順の値を、機種や引数で替えます。 |
| [手順のスキップ](#ない変数を使う手順のスキップ) | その機種にない変数を使う手順を、実行しません。 |
| [`only`](#機種を限定するonly) | シナリオを実行する機種を限定します。 |

機種の違いは設定ファイルの側に書き、シナリオには、機種の名前で分かれる手順を書きません（設定ファイルの側の書き方は [simulation-config.md](simulation-config.md) の「機種」と「シナリオのパラメーター」）。

```yaml
vehicle_sil_scenario: 2
name: idle
params: { idle_rpm: 800, settle_ms: 500 }      # 既定の値
steps:
  - set: { Engine.engine.throttle: 0 }
  - after_ms: ${settle_ms}
    expect: { Engine.engine.speed: { near: "${idle_rpm}", tolerance: 50 } }
  - expect: { Engine.engine.turbo: { le: 0.1 } }    # turbo のない機種では飛ばす
```

### パラメーター（`params`、`${name}`）

`${name}` は、手順の中の値の位置に、値の全体として書きます。その位置に、パラメーターの値を書いたのと同じに読みます。型と範囲の照合も同じで、エラーの文には、どのパラメーターのどこから来た値かが表示されます。

| 項目 | ルール |
|---|---|
| 書ける位置 | `set` の値、条件の値と `tolerance`、`ramp` の `to`・`from`・`over_ms`、`wave` の数と長さ、`at_ms`、`after_ms`、`timeout_ms`、`within_ms`、`hold_for_ms`、手順 `name` や `points` のファイル名・列名（`file`、`value`、`time`）に埋め込む `${name}`、および `- template:` 呼び出しの `params`（`type: string` 引数では埋め込み `${name}` も可）です。実行前の `${name}` には `.` が入らず、実行中の ECU 信号（`<participant>.<変数>`）と見た目から区別できます。 |
| 書けない位置 | キー、変数名、`template` パス、および手順 `name`・`points`（`file`、`value`、`time`）・`type: string` テンプレート引数以外の値の一部（`"${a} rpm"`）です（エラー `scenario-param`）。補間文字列内の `${` はすべて有効な `${name}` でなければなりません（エスケープはありません）。 |
| 式 | ありません（`${a+1}` はエラー `scenario-param`）。計算した値が必要なときは、その値を別のパラメーターにします。 |
| `{ ... }` や `[ ... ]` の中 | 引用符で囲みます（`{ near: "${idle_rpm}" }`）。YAML が、引用符のない `${` をそこでは読めないためです。 |
| JSON | 文字列で書きます。 |
| 引用符で囲んだときの型 | 値はパラメーターに書いたとおりに読みます（数は数です）。 |
| `params` の値 | 1 つの値（数、`true`・`false`、文字列）で、ほかのパラメーターは使えません。 |
| 名前 | 英数字と `_`（数字で始めない）です。 |

値は、次の順で、後のものが前のものを置き換えます。シナリオの `params` に書いていない名前も、ほかから値が来れば使えます。

| 順 | 値を書く所 |
|---|---|
| 1 | シナリオの `params` |
| 2 | 設定ファイルの `params` |
| 3 | 選んだ機種の `params` |
| 4 | 選んだケースの `params`（`cases.<名前>.params`） |
| 5 | 要求ファイル（`--request`）の `params` |
| 6 | 引数の `--param <名前>=<値>` |

| エラーになるもの | 結果 |
|---|---|
| どこからも値が来ない `${name}` | 照合のエラーです（実行の前。`scenario-param`）。 |
| シナリオが使っても宣言してもいない名前の `--param` | 引数のエラーです（終了コード 4。シナリオのパラメーターの名前を表示します）。 |

パラメーターにエラーがある間は、手順の中身を照合しません（まずパラメーターを直します）。

### 名前付きケース（`cases`、`--case`）

シナリオ最上位に `cases` を書くと、シナリオファイルを複製せずに、1 つの手順やテンプレート呼び出しを `無負荷`・`定格`・`上限直前`・`-10C` のような名前付き条件で繰り返し実行できます。

```yaml
vehicle_sil_scenario: 2
name: throttle load cases
params: { target_throttle: 50, timeout_ms: 500 }
cases:
  無負荷: { params: { target_throttle: 0, timeout_ms: 300 } }
  定格: { only: [medium], params: { target_throttle: 50, timeout_ms: 500 } }
  上限直前: { params: { target_throttle: 95, timeout_ms: 650 } }
steps:
  - set: { Engine.engine.throttle: "${target_throttle}" }
  - wait_until: { Engine.engine.speed: { ge: 750 } }
    timeout_ms: "${timeout_ms}"
```

`cases` のルール:

- `cases` は空でないマッピングで、各要素は `{ params?, only? }` です。値は `null` にできません（上書きがない場合は `{}` と書きます）。
- `cases` は同じ手順のままパラメーター値や対象機種（`only`）だけを変えるための機能です。手順の構成自体を変えたいときは別ファイルに分けます（共通部分は `template:` で共有できます）。
- ケース名には UTF-8 文字列（`無負荷`、`定格`、`上限直前` など）や先頭 1 本のハイフン（`-10C`、`a--b`）を使えます。空文字列、`--` で始まる名前、制御文字（`U+0020` 未満・`U+007F`、改行を含む）、不正な UTF-8 は禁止です。
- `cases.<名前>.params` に書いたすべてのパラメーターは、最上位 `params` で宣言されているか、`steps` で使われている必要があります（そうでなければ `scenario-param`）。
- 最上位 `only` と `cases.<名前>.only` の両方があるときは、まず両方の生の variant 名を検証し、その積集合を実行対象とします。積集合が空になるときはスキップせず `scenario-variant` エラーで失敗します。
- `check --scenario` と `run --scenario` では、`cases` を持つシナリオには `--case <名前>` が必須です（省略すると使用できるケース一覧を出して終了コード `4`）。`cases` のないシナリオに `--case` を渡した場合も終了コード `4` です。`test` では、`--case` を省略するとファイル順で `(variant, scenario, case)` に展開し、`--case <名前>`（複数指定可）を付けると一致するケースだけを実行してケースなしシナリオをスキップします。

### 手順テンプレート（`template`、`vehicle_sil_scenario_template`）

共有したい手順の並びは、テンプレートファイルに書きます（`scenarios/templates/` に置くと、`vehicle_sil_launch test simulation.yaml` や `vehicle_sil_launch test simulation.yaml scenarios/` が通常のシナリオとして拾いません）。

```yaml
vehicle_sil_scenario_template: 2
name: throttle and speed check
parameters:
  throttle:
    type: number
    description: Target throttle value
  timeout_ms:
    type: integer
    default: 500
    values: [200, 500, 1000]
  label:
    type: string
    default: throttle check
steps:
  - name: "${label}: apply"
    set: { Engine.engine.throttle: "${throttle}" }
  - name: "${label}: wait"
    wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: "${timeout_ms}"
```

テンプレートファイルの最上位のキー（`schema/scenario-template.schema.json`）:

| キー | 必須 | 意味 |
|---|---|---|
| `vehicle_sil_scenario_template` | はい | テンプレート形式のバージョン（`1`）です。テンプレートを直接 `--scenario` に渡すと `not-a-scenario` でエラーになります。 |
| `name` | いいえ | テンプレートの静的な名前です（省略可）。 |
| `parameters` | いいえ | 仮パラメーターの宣言（`名前 -> { type, default?, values?, description? }`）です。 |
| `steps` | はい | 1 つ以上の手順の並びです（入れ子の `- template:` 呼び出しを含め、シナリオと同じ手順構文が使えます）。 |

`parameters` の各項目のキー:

| キー | 必須 | 意味 |
|---|---|---|
| `type` | はい | `integer`（10 進数または `0x...`）、`number`、`boolean`、`string`（YAML の数値・真偽値・`null` は引用符で囲みます。`--param` の CLI 値は文字列として受け入れます）のいずれかです。 |
| `default` | いいえ | 呼び出し側で省略されたときの既定値です。`default` がないパラメーターは呼び出しごとに必須です。 |
| `values` | いいえ | `type` に合う許可値のリスト（空でない配列、省略可）です。 |
| `description` | いいえ | 人が読む説明文（省略可）です。 |

テンプレートは**レキシカルに隔離**されます。テンプレート内の手順が参照できるのは、そのテンプレート自身の `parameters` に宣言されたパラメーターだけです（`TemplateDefault < TemplateCall`）。シナリオ、設定ファイル、variant、`--param` の値は暗黙には入らず、`- template:` の `params:` で明示的に渡します（`"${outer}"` と書くと外側の引用符を剥がして値・型情報を引き継ぎます）。同じシナリオパラメーター `${p}` を複数のテンプレートパラメーターや型付きの直接手順へ渡す場合、`integer` と `number` の併用は `integer` に絞り込まれ、`values` は積集合をとります（空集合は `scenario-param` エラー）。`string` と数値・真偽値の併用、および `boolean` と数値の併用は静的な `scenario-param` エラーになります（`name: "Run ${p}"` のような文字列補間は型制約を課しません）。CLI の `--param p=123` が `type: string` のみに束縛される場合、`check --json` と `run --json` は `call_stack[].params` と同じく `"123"` を出力します。

`template:` と `points: { file: ... }` の相対パスは、それを書いたテンプレートのディレクトリを起点にします（[ほかのファイルのパス](#ほかのファイルのパス)）。入れ子呼び出しでは循環検出（`scenario-template-cycle`）、最大深さ 16（`scenario-template-depth`）、最大展開手順数 10,000（`scenario-template-steps`）を強制します。テンプレート内の照合指摘や失敗手順には、テンプレートの `file:line` と `called from:` の `call_stack` が付きます。

### シナリオの 3 つの書き方を比べる

直接手書きするシナリオ、テンプレート＋名前付きケースを使うシナリオ、GUI で操作を記録したシナリオは、すべてまったく同じ `vehicle_sil_scenario: 2` の形式、時刻ルール、手順構文（`set`、`ramp`、`wave`、`dither`、`wait_until`、`expect`、`at_ms`、`after_ms`）を使います。テンプレート専用や GUI 専用の別方言はありません。

| 書き方 | 例 | 手順の構文 | 実行前条件と ECU 信号 | 主な用途 |
|---|---|---|---|---|
| 直接手書き | [examples/ecu_main/scenarios/throttle_step.yaml](../../examples/ecu_main/scenarios/throttle_step.yaml) | 標準の `vehicle_sil_scenario: 2` 手順 | 即値または `${name}`、`<participant>.<変数>` の信号 | 単体の試験をそのまま書く |
| テンプレート＋名前付きケース | [examples/ecu_main/scenarios/throttle_cases.yaml](../../examples/ecu_main/scenarios/throttle_cases.yaml)、[templates/throttle_check.yaml](../../examples/ecu_main/scenarios/templates/throttle_check.yaml)、[throttle_template.yaml](../../examples/ecu_main/scenarios/throttle_template.yaml) | `vehicle_sil_scenario_template: 2` 内も同じ手順＋ `- template:` 呼び出し | `cases.<名前>.params` と `${name}` 引数、`<participant>.<変数>` の信号 | 共通手順を名前付き条件（`--case`）で回す |
| GUI 記録 | `GET api/recording` で保存（[gui.md](gui.md#操作をシナリオとして保存する)） | 同じ `vehicle_sil_scenario: 2` の `at_ms` / `after_ms` ＋ `set:` | `<participant>.<変数>` のキー、列挙値名の引用符付け | 手動操作を保存し、`expect`/`wait_until` 追加やテンプレート化へ繋ぐ |

3 つの書き方を並べた具体例です。

1. **直接手書き**（即値をそのまま書く単一シナリオ）:

```yaml
vehicle_sil_scenario: 2
name: throttle step
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

2. **テンプレート＋名前付きケース**（共有の `templates/throttle_check.yaml` もまったく同じ `set`・`wait_until`・`expect` 構文で書き、UTF-8 の `cases:` から呼び出す）:

```yaml
vehicle_sil_scenario: 2
name: throttle load cases
cases:
  無負荷: { params: { target_throttle: 0, min_speed: 750, wait_timeout_ms: 300 } }
  定格: { params: { target_throttle: 50, min_speed: 1700, wait_timeout_ms: 500 } }
  上限直前: { params: { target_throttle: 95, min_speed: 2600, wait_timeout_ms: 650 } }
steps:
  - name: "run load check"
    template: templates/throttle_check.yaml
    params:
      throttle: "${target_throttle}"
      min_speed: "${min_speed}"
      timeout_ms: "${wait_timeout_ms}"
```

3. **GUI 記録**（GUI サーバーが同じ `vehicle_sil_scenario: 2` ヘッダーと `<participant>.<変数>` の `set` 手順として出力する。最初の手順は `at_ms`、2 番目以降は相対時間の `after_ms`）:

```yaml
vehicle_sil_scenario: 2
name: "recorded from simulation.yaml (run 3)"
end_ms: 1000
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 40.0 }
  - after_ms: 350
    set: { Engine.engine.throttle: 12.5 }
```

- **見た目と意味の区別**: 実行前のパラメーターは常に `${name}` と書きます（`.` は含まず、実行前に `params`、`cases.<名前>.params`、`--param`、またはテンプレートの `parameters` から解決します）。一方、実行中に変わる ECU 信号は常に `<participant>.<変数>` と書きます（`.` で participant と変数名を区切り、`${...}` では囲みません）。
- **互換性と移行**: 形式 `1` の YAML シナリオとテンプレートは拒否されるため、`python3 -m vehicle_sil_control migrate-check <file>` で確認してから `vehicle_sil_scenario: 2` / `vehicle_sil_scenario_template: 2` へ更新してください。GUI で保存したファイルは 2 番目以降の手順が相対時間の `after_ms` で出力される（先頭コメントに `expect`/`wait_until` の例もある）ため、どの手順の間にも `scenario-time` を起こさずに `expect`/`wait_until` を差し込め、繰り返す手順を `vehicle_sil_scenario_template: 2` と `cases:` へ切り出すときも手順の構文を変える必要はありません。
- **黙って別解釈しないための保護**:
  - `vehicle_sil_scenario_template: 2` のファイルを直接 `--scenario` に渡すと、空または部分的なシナリオとして実行せず `not-a-scenario` でエラーになります。
  - `cases:` を持つシナリオで `--case <名前>` を付けずに `check` や `run` を呼ぶと、既定ケースを黙って選ばず利用可能なケース一覧を出して終了コード `4`（`usage`）で止まります（`test` は全 `(variant, scenario, case)` の組合せを展開し、`--case` で絞り込めます）。
  - 未知のキー（`unknown-key`）、`type: string` テンプレート引数での無引用の数値・真偽値（`scenario-param`）、レキシカル隔離されたテンプレート内での未宣言パラメーター参照（`scenario-param`）、未使用の `--param` 名（終了コード `4`）はすべて実行前に拒否します。
- **追跡情報（provenance）**: 手順の `name:`、テンプレートの `file:line`、`called from:` の `call_stack` フレームは、`check`、`run`、`run --json`、`test`（`failure_reason()` の `file:line` と `run_alone()` の `--case`）、`--timeline`、および GUI の「シナリオ」カードまで一貫して保持・表示されます。

### ない変数を使う手順のスキップ

次の変数を使う手順は、実行でスキップします。手順が参照する変数がすべて不在のときは注記 `scenario-step-skipped` を出します。実在する変数と不在の変数が同じ手順に混在するとき（実在の `ramp`/`wave` に併記した `expect` だけが不在のとき、および条件の左右辺の一方だけが不在のときを含む）は、警告 `scenario-mixed-absent` を出します（`--strict` では実行前に拒否します）。不在の変数に対しても、条件の構文エラー（未知のキーや不正な `tolerance` / `availability` 値など）、`set` の値エラー（非スカラー、`null`、空文字列、整数オーバーフロー）、`dither` 手順および `inputs` の `dither` 宣言の構文エラー（未知のキー、不正な波形指定、不正な波形パラメーターなど）、右辺の `{ variable: ... }` の未知・不正参照、および同じ手順内の実在変数のエラーは隠さずエラーとして報告します（不在変数の `ramp` / `wave` は引き続き長さに関する項目だけを読みます）。

| 変数 | 扱い |
|---|---|
| 設定ファイルの対応表で `absent: true` とした変数（その実行ファイルにはない、と書いた変数） | その変数を使う手順をスキップします。 |
| 選んだ機種が無効にした participant（機種の `enabled: false`）の変数 | 同じくスキップします（その participant は照合していないので、変数の名前は確認しません）。 |
| ほかの理由で無効にした participant（共通の部分の `enabled: false`、`--disable`）の変数 | 照合のエラー（`scenario-variable`）です。 |
| 機種が無効にして、`--enable` で戻した participant の変数 | ほかの participant と同じに照合します。 |
| 対応も `absent` も書いていない変数が、実行ファイルにない | 照合のエラー（`scenario-variable`）です（黙ってスキップしません）。 |

機種が無効にした participant のときの理由は、`participant 'Door' is not in the variant medium (enabled: false in that variant)` の形です。

スキップするのは、その変数を使う手順だけです。

| 場合 | スキップするもの |
|---|---|
| 1 つの手順に、ある変数とない変数の両方がある | 手順の全体です（右辺の `{ variable: ... }` がない変数のときも含みます。ある変数にも書きません）。 |
| `ramp` と `wave` の横の `expect` だけが、ない変数を使う | その `expect` だけです（[`expect` の変数がないとき](#expect-の変数がないとき)）。ある変数の実行時の未接続やスキーマ・enum 項目の不一致はスキップせず、直ちに失敗します。 |
| スキップした `set` に頼る後ろの手順 | スキップせずに実行します。 |

機種によって成り立たない手順は、ない変数を使う形にするか、シナリオを分けて `only` を書きます。

スキップした手順も、書いてある内容からわかる長さは、使ったことにします。次の手順の `after_ms` は、その終わりから数えます。こうして、スキップする機種としない機種で、後ろの手順の時刻が同じになります。

| スキップした手順 | 使ったことにする長さ |
|---|---|
| `set`、長さのない `expect` | 0 |
| `ramp` | いちばん長い `over_ms`（ない変数の `ramp` も `over_ms` だけは読み、`to` と `from` は読みません） |
| `wave` | いちばん長い波形の長さ（ない変数の `wave` も、`for_ms`、`width_ms`、最後の点の時刻、`bounces` と `interval_ms` だけは読みます） |
| `hold_for_ms` のある `expect` | その長さ |
| 待つ手順（`wait_until`、`within_ms` のある `expect`） | 0（手順の時刻で終わったことにします） |

待つ手順だけは例外で、いつ終わるかは実行しないとわからないので、0 にします。その後ろの `after_ms` の手順は、スキップしない機種より早く始まります。待った後の時刻が必要な手順は、待つ手順と同じ変数を使う形にする（一緒にスキップする）か、シナリオを分けて `only` を書きます。

| 項目 | ルール |
|---|---|
| ファイルの読み方 | 機種で変わりません。`at_ms` が前の手順の終わりより前、というエラーは、手順をスキップする機種でも同じに表示されます。 |
| スキップした待つ手順の後ろの `at_ms` | 書けません（スキップしないときと同じです）。 |
| スキップした手順のうち最後のものの長さ | 実行を延ばしません（シナリオは、スキップしない手順の結果が全部決まった所で終わります）。 |
| 手順の結果 | `status` が `skipped`（人向けの出力も `skipped`）で、理由が付きます。 |
| シナリオの結果 | ほかの手順が全部成功すれば `passed` のままで、スキップした数が表示されます（人向けは `passed, 3 of 4 steps passed, 1 skipped`、JSON は `skipped_steps`）。 |

確認する手順（`expect`、`wait_until`、`ramp` と `wave` の横の `expect`）を全部スキップすると、シナリオは何も確認せずに `passed` になります。このとき、照合で警告 `scenario-nothing-checked` を 1 つ表示します。警告は、確認する手順の行と、次にすることを示します（その機種のシナリオでなければ `only` を書く、その機種のものなら対応表を追加する）。既定では実行は成功し、`--strict` では照合で失敗して何も起動しません。もとから確認する手順のないシナリオ（`set`、`ramp`、`wave` だけ）には表示しません。

### 機種を限定する（`only`）

`only: [small, medium]` と書いたシナリオは、その機種のためのものです。

| 場合 | 結果 |
|---|---|
| ほかの機種（`--variant large`）で `check --scenario` か `run --scenario` に渡す | エラー `scenario-variant` で、何も起動しません。 |
| 全部の機種を実行する `vehicle_sil_launch test` | その組を実行せずに `skipped` にします（[simulation-run.md](simulation-run.md#シナリオをまとめて実行するvehicle_sil_launch-test)「シナリオをまとめて実行する」）。 |
| `only` に、設定ファイルの `variants` にない名前がある | エラーです。 |
| 機種のない設定ファイルに、`only` のあるシナリオを渡す | エラーです。 |

機種が合わないときは、手順の中身を照合しません（その機種には合わないかもしれないため）。

## 結果

シナリオの結果（JSON の `status`）は、次のように決まります。

| 起きたこと | シナリオ | 実行 |
|---|---|---|
| 全部の手順が成功した（`end_ms` の指定時はそこにも達した） | `passed` | 既定（`after_scenario: "stop"`）では、ランチャーがその controller のステップでシミュレーションを止め、成功します（ほかにエラーがなければ終了コード 0）。実行要求で `after_scenario: "pause"` を指定したときは、止めずにその controller のステップで一時停止して手動操作へ引き継ぎます（[simulation-run.md](simulation-run.md#シナリオを付けた実行--scenario) の「シナリオを付けた実行（`--scenario`）」）。 |
| 手順が 1 つ失敗した | `failed` | ランチャーがシミュレーションを止め、失敗します（終了コード 1）。 |
| シナリオが値を読む ECU が、ステップより粗い頻度で値を送信している（`samples: every_step`） | `failed` | シナリオを始めません。手順は全部 `not_run` のままで、ランチャーは最初のステップの前にシミュレーションを止め、実行は指摘 `scenario-not-observed` で失敗します（終了コード 1）。 |
| 指定した `stop_at_ms` に先に達した | `incomplete` | 実行は `incomplete`（終了コード 5）です。シナリオの判定はありません。 |
| シナリオの判定前に `stop` コマンドまたは Control API の `Stop` で止めた | `incomplete` | ほかに問題がなければ、実行は `incomplete`（終了コード 5）です。シナリオの判定はありません。 |
| Ctrl+C などの中断、participant の失敗、`--timeout-ms` | `incomplete` | シナリオより優先で、[simulation-run.md](simulation-run.md) のルールのままです（中断は 130、失敗は 1）。 |

- 全部の手順が成功すればランチャーが止めるので、停止時刻を指定しなくても実行できます。
- 実行中に手動で止めても、シナリオエンジンがすでに確定した失敗とその位置は、失敗後の記録中も残ります。終了済みのシナリオの結果も変わりません。書き込みの結果を待つ間に停止を認識した場合は、Hub に拒否が届いていても、未判定のシナリオは `incomplete` です。操作自体の結果は Hub に残ります。停止を認識した後は新たな書き込みを送らず、すでに Hub に渡したものは取り消しません。
- `stop_at_ms` に先に達したときは、決められる所まで結果を決めます。指定する停止時刻を大きくするか、省略してください。
- `incomplete` のときは、指摘 `scenario-incomplete` が、どこまで進んだかを示します。停止や中断でシナリオが途中になったときは注記、それ以外はエラーです。
- 異常終了した ECU への書き込みが先に失敗しても、実行の結果は participant の失敗で、シナリオは `incomplete` です。

### 手順が失敗したとき

手順が 1 つ失敗すると、シナリオはそこで終わりです。始まっていた手順は `unfinished`、その後ろは `not_run` になります。ランチャーは、次の controller ステップまでの書き込みを送る前に、現在のステップで判定に必要な制御 Agent の書き込み結果とサンプルを待ちます。たとえば controller の刻みが 1 ms なら、10 ms の変数の判定が失敗すると 11 ms の書き込みは送りません。

CAN や J1939 の不一致が判明するのは、記録されたメッセージ時刻より後になることがあります。すでに送った背景入力は、その後も ECU に適用されることがあります。不一致の確定後は、背景入力も明示的な `set` も新たに送りません。

失敗として報告するのは、ランチャーが最初に知った失敗で、仮想時間の順とは限りません。コマンドを送信する前に、ランチャーはそのコマンド内の全項目（`stop_at_ms` 除外後）を宣言範囲・enum 項目・整数波形/`dither` の `int32_t` 上下限に対して検査します。1 項目でも違反があればそのコマンドを**送信せず**（送信記録にも入れず）、`scenario-write` で失敗させます。すでに別コマンドとして送信・適用済みの操作は残り得ます（シナリオ全体の原子性やロールバックはありません）。送信前検査を通過したうえで、すぐに拒否される書き込み（物理型の上下限や setter のエラーなど）は、1 タイムステップ先の時刻のものを送信するときにわかります。そのため、それより前の時刻のサンプルで成り立たない条件より先に報告されることがあり、タイムステップを変えると入れ替わります。ランチャーは、タイムステップの書き込みを 1 つずつ待たずに送り、それから ECU の答えを送った順に見ます。最初に拒否されたものがその手順を失敗させ、最初の書き込みをその後に送った手順は `not_run` のままです。ランチャー自身が送れない書き込み（制御リンクがない、知らない変数、空きがない）はすぐにわかり、その後ろの書き込みは送りません。

`dither` が動きのない間に出す書き込み（手順のものでない書き込み）が送信前検査で止まったとき、または断られたときは、その時点で**まだ決まっていない最初の手順**が失敗します（`scenario-write`）。`end_ms` まで進めている間にすべての手順がすでに成功していた場合は、決まった手順の `passed`（または `skipped`）は変えず、シナリオ全体が `scenario-write` で失敗します。シナリオが終了すると、それ以降の書き込みは送りません。範囲外の値を避けるには、警告 `scenario-dither-range` を確認し、振幅を調整してください。

### 手順の `at`

手順ごとの `at`（JSON の `at_ms`）は、その手順の結果が決まった仮想時間です。

| 手順 | `at` |
|---|---|
| `set`、書き込みのあった `dither` | 値を反映した ECU のステップ |
| 書き込みのない `dither` | T |
| `ramp`、`wave` | 終わり |
| その時点の `expect` | T |
| `wait_until`、`within_ms` | 成り立ったサンプルの時刻 |
| `expect_can` | 合否を決めた CAN・J1939 メッセージの `observable_at`（成功時、または `match: first` の即時失敗時）。`within_ms` の期限切れ時は `T + within_ms` |
| `hold_for_ms` | 終わり（失敗なら、成り立たなかったサンプルの時刻） |
| 横に `expect` のある `ramp` と `wave` で、条件が成り立たなかった | 成り立たなかったサンプルの時刻 |
| タイムアウト | タイムアウトした時刻 |

### 失敗する例

失敗の指摘は、シナリオのファイルと行、手順、時刻、そのときの値を示します（変数間比較が失敗したときは、`... but it was 1650 (its sample of 340 ms) while Engine.engine.speed was 1800 (its sample of 340 ms)` のように両辺の値とサンプル時刻を並べて示します）。次の例は、スロットルを設定してから 200 ms のうちに回転数が 1700 rpm に達することを確認しますが、達するのは 330 ms です（上の例の `wait_until`）。

<!-- throttle_response.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle response
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario throttle_response.yaml (throttle response): 3 steps

run: the simulation ran until the scenario was over (205 ms) and ended

scenario throttle_response.yaml (throttle response): FAILED, 1 of 3 steps passed

line  step                                                             result   at
4     set Engine.engine.throttle = 50                                  ok       0 ms
6     expect Engine.engine.speed ge 1700 (within 200 ms)               FAILED   200 ms
8     expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)  not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 205 ms)

network    participant  sent  received
J1939_CAN  Engine          3         0
J1939_CAN  Dashboard       0         3

error: throttle_response.yaml:6: expect Engine.engine.speed ge 1700 (within 200 ms): not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

終了コードは 1 です。失敗した手順の後ろは実行されません（`not run`）。`wait_until` のタイムアウトは、次の形です。

```text
error: s.yaml:4: wait_until Body.ticks ge 10; Body.level eq 6 (timeout 100 ms): timed out at 100 ms (100 ms after 0 ms): Body.level eq 6, but it was 5 (its sample of 100 ms) [scenario-timeout]
```

### 実行の指摘のコード

どれもエラーです。

| `code` | 意味 |
|---|---|
| `scenario-failed` | `expect`（`ramp` と `wave` の横の `expect` も）または `expect_can` が成り立たなかった。または、読む変数の participant がこの実行で接続していない。 |
| `scenario-timeout` | `wait_until` が `timeout_ms` の間に成り立たなかった。 |
| `scenario-write` | `set`、`ramp`、`wave`、`dither` の書き込みを送信前に停止した（導出した波形値や `dither` 合成値が範囲または `int32_t` の外、`dither` 有効時の直接 `set` が `int32_t` 外、継承した基準が `int32_t` 外または型不一致、enum の値が宣言項目にない、全手順の成功後 `end_ms` までの単独 `dither` 書き込みが失敗した、など）、`ramp` の始まりの値や `wave` の中心の値がない、または送信した書き込みを ECU/Agent が反映しなかった。 |
| `scenario-peer` | `start` / `stop` ライフサイクル手順の事前検査または実行が失敗した（不正または非対応の対象、明示無効化 ECU、`--after-scenario pause` 等の非互換モード、停止中 ECU へのアクセス、二重 stop、既稼働 start、J1939 NAME 衝突、最後の有効な仮想時間 ECU の停止、異常終了・起動失敗など）。`--record-after-fail-ms` の対象外。 |
| `scenario-incomplete` | シナリオが終わる前に、ほかの理由でシミュレーションが終わった。 |
| `scenario-missing-sample` | `samples: every_step` で、監視対象の participant に期待されるステップごとのサンプルが欠落または飛び（ステップ格子の不足、判定時刻での古いサンプル、またはサンプル連番の飛び）していた。シナリオは `passed` でも `failed` でもなく `incomplete`（手順は `unfinished`）で終わる。 |
| `scenario-first-step-unobserved` | `samples: every_step` で、監視対象の participant の最初のステップ時刻（`sequence == 1`）が未観測のままだったため、`0 ms` 起点へフォールバックせず全周期の網羅を確認できなかった。シナリオは `incomplete`（手順は `unfinished`）で終わる。 |
| `scenario-not-observed` | シナリオを始めなかった。シナリオが値を読む ECU が、ステップより粗い頻度で値を送信していて、サンプルとサンプルの間の変数の動きが条件から見えない。条件は 1 つも判定していない（条件が成り立たなかった `scenario-failed` とは違う）。指摘の文に、participant、その `sample_period` とステップがある。実行ファイルをこの vehicle-sil で作り直すか、`samples: as_sent` を書く（[ECU が値を送る頻度](#ecu-が値を送る頻度samples)）。 |

## 照合（`check --scenario`、`run --scenario` の最初）

シナリオは、実行の前に全部照合します。`vehicle_sil_launch check <設定ファイル> --scenario <シナリオ>` は照合だけをします。エラーがあれば、`run` は何も起動しません。指摘は、シナリオのファイル名と行を付けて、設定ファイルの指摘と一緒に表示されます（JSON では指摘の `file`）。

エラーのある例です。変数の名前を打ち間違え、出力に書き込み、範囲の外の値を設定し、待つ手順の後ろに `at_ms` を書き、`near` に `tolerance` を付けていません。

<!-- throttle_mistakes.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle mistakes
steps:
  - at_ms: 0
    set: { Engine.engine.throttel: 50 }
  - set: { Engine.engine.speed: 1000 }
  - set: { Engine.engine.throttle: 150 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - at_ms: 600
    expect: { Engine.engine.speed: { near: 1800 } }
```

<!-- vehicle_sil_launch check simulation.yaml --scenario throttle_mistakes.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario throttle_mistakes.yaml (throttle mistakes): 5 steps

error: throttle_mistakes.yaml:5: 'Engine.engine.throttel': participant 'Engine' has no variable 'engine.throttel': did you mean 'Engine.engine.throttle'? (vehicle_sil_launch check --json lists the variables) [scenario-variable]
error: throttle_mistakes.yaml:6: Engine.engine.speed is an output of its ECU: it can be read (expect, wait_until), not written; write one of the ECU's inputs instead [scenario-not-writable]
error: throttle_mistakes.yaml:7:36: the value of Engine.engine.throttle (real) is 150, outside its range (from 0 to 100 %) [scenario-value]
error: throttle_mistakes.yaml:10:12: at_ms after a step that waits (line 8): when that step ends is not known before the run; give this step after_ms (from the end of the step before it) instead [scenario-time]
error: throttle_mistakes.yaml:11: Engine.engine.speed: near needs tolerance (how far from the value it may be): add tolerance: <number> [value]

failed: 5 errors, 0 warnings, 0 notes
```

照合はエラーを全部挙げます（最初の 1 つで止まりません）。終了コードは 1 です。シナリオのファイルがないとき（`file`）も、終了コードは 1 です（設定ファイルがないときの 3 とは違います）。

| `code` | 種類 | 意味 |
|---|---|---|
| `file`、`encoding`、`syntax`、`not-a-scenario`、`not-a-template`、`format-version`、`unsupported-yaml` | エラー | ファイルが読めない、シナリオまたはテンプレートでない、バージョンが違う、アンカーや 2 つ目のドキュメントがある。 |
| `unknown-key`、`duplicate-key`、`missing-key`、`value` | エラー | キーと値の形のエラー（1 つの手順に 2 つの動作、`wait_until` に `timeout_ms` がない、`near` に `tolerance` がない、など）。 |
| `scenario-variable` | エラー | 変数が `<participant>.<変数名>` でない、participant か変数がない、participant を使えない（無効にしている、`describe: false`、実時間で動く、変数を出していない、変数を出すメッセージの版か運び方がこの `vehicle_sil_launch` と違う。古い vehicle-sil でビルドした ECU など）。 |
| `scenario-not-writable` | エラー | 出力に書いている。Parameter を時刻 0 の `set` 以外で書いている。 |
| `scenario-value` | エラー | 値が型、範囲、enum の項目に合わない。`ramp` や大小の比較を、数でない変数に使っている。`wave` の波形が変数の型に合わない、明示した `integer` 波形のレベルや振幅が `int32_t` 外、基準を要する `ramp`/`wave` の直前の変更元が `int32_t` 外の `integer` `set`（間にリセットなし）、または `real` 変数で `around` ± `amplitude` が範囲の外。`dither` を bool か enum の変数に書いている。 |
| `scenario-param` | エラー | `${name}` に値がない、テンプレート呼び出し引数が `type`・`values`・必須指定に違反している、または `${...}` がキー・変数名・`template` パス・許可されない部分文字列にある（シナリオにない名前の `--param` は、引数のエラー `usage`）。 |
| `scenario-template-file`、`scenario-template-cycle`、`scenario-template-depth`、`scenario-template-steps` | エラー | テンプレートファイルが読めないかシナリオディレクトリ外へ出る（`scenario-template-file`）、循環呼び出しになる（`scenario-template-cycle`）、`template`/`repeat` の入れ子深さ 16 を超える（`scenario-template-depth`）、または `template`/`repeat` の展開手順数が 10,000 を超える（`scenario-template-steps`）。 |
| `scenario-variant` | エラー | シナリオの `only`（または `cases.<名前>.only` との積集合）に選んだ機種がない、`cases.<名前>.only` との積集合が空、または `only` の名前が設定ファイルの機種にない。 |
| `scenario-time` | エラー | `at_ms` が前の手順の終わりより前、待つ手順より後ろに `at_ms` がある、`repeat` または `parallel` の中で `at_ms` を使っている、`end_ms` が手順の終わりうる最も早い時刻より前、手順の時間を合計すると時刻の上限（1000000000000 ms）を超える、または `after_steps` で対象周期の混在・周期不明・整数ミリ秒へ変換できない `n × P`・乗算オーバーフロー（`n × P > 1000000000000 ms`）がある。 |
| `scenario-parallel-conflict` | エラー | `parallel` の異なる枝から同じ実 ECU 入力への書き込みが同一の ECU ステップに反映される（照合時の 0 起点検査、または実行時の実初回ステップに基づく検査での確定競合）、または待つ手順の後の開始位相によって重なりを否定できない。 |
| `scenario-parallel-unverified` | 注記 | 設定ファイルなしの `check --scenario-only` で、`parallel` の枝間競合・ECU 周期・実 I/O 対応を検証できない。`--strict` では失敗せず実行許可にもならないため、`check <config> --scenario <file>` を実行する。 |
| `scenario-after-steps-unverified` | 注記 | 設定ファイルなしの単独照合（`check --scenario-only`）では対象 ECU の周期が不明なため、`after_steps` をミリ秒遅延へ変換せず未照合として報告する。`--strict` では失敗しない。周期と時刻の検証には `check <config> --scenario <file>` を実行する。 |
| `scenario-wave-undersampled`、`scenario-wave-duty` | 警告 | `wave` か `dither` が相手の ECU のステップより細かい（[ECU のステップより細かい波形](#ecu-のステップより細かい波形)）。integer の入力に、振幅が 0.5 より小さい `dither` も `scenario-wave-undersampled` です（下）。 |
| `scenario-wave-coarse`、`scenario-wave-not-checked` | 注記 | 同じ節にあります。 |
| `scenario-dither-range` | 警告 | `dither` が入力を範囲の外へ出すかもしれない（文面からの見積もり。下）。 |
| `scenario-dither-unused` | 警告 | `inputs` に `dither` を宣言した入力に、実行する手順が 1 つも値を置かない（`set`、`ramp`、`wave` がない。スキップする手順は数えない）。揺れは 1 度も書かれない。 |
| `scenario-input-skipped` | 注記 | `inputs` に宣言した入力が、`absent: true` の変数か、機種が外した participant の変数なので、その宣言を使わない。 |
| `scenario-points-file` | エラー | `points` の CSV ファイル（[点を CSV ファイルから読む](#点を-csv-ファイルから読む)）のパスが、シナリオのディレクトリの下を指していない。ファイルがない、読めない、空、UTF-8 でない、行のセルの数が列の数と違う、行が多すぎる。`value` や `time` の列がない、名前が 2 つある。 |
| `scenario-availability-unsupported` | エラー | 組み込み変数（`ecu.connected`、`ecu.bus.<net>.*`）、Wire v2 revision 0 の participant、または `--describe`（`describe-availability` 対応）に `reports_availability: true` がない変数に対して `availability` 条件を書いている。 |
| `scenario-availability-unverified` | 注記 | `--describe` に `describe-availability` を含まない旧 ECU 実行ファイル（Wire v2 revision 1 以上）の非組み込み変数に対して `availability` 条件を書いている。対応有無は実行時の `Hello` で判定する（非対応なら `not_reported` で即時失敗）。`--strict` では失敗しない。 |
| `scenario-samples-unsupported` | 警告 | シナリオが変数（値または利用状態）を読む participant の実行ファイルが、`--sample-every-step` を受け取ると言っていない（`--describe` の `features` に `sample-every-step` がない）。実行は、ステップごとのサンプルを頼めない。説明（`--describe` の結果）のない participant には出さない。[ECU が値を送る頻度](#ecu-が値を送る頻度samples)にあります。 |
| `scenario-samples-as-sent` | 注記 | シナリオに `samples: as_sent` があり、変数（値または利用状態）を読む。それぞれの ECU が送信するままのサンプルで判定する。 |
| `scenario-nothing-checked` | 警告 | 確認する手順（`expect`、`expect_can`、`wait_until`、`ramp` と `wave` の横の `expect`）を全部スキップするので、シナリオが何も確認しない。 |
| `scenario-same-time-order` | 警告 | 同じ仮想時刻・同じ変数に対し、値を変える書き込み（`set`・`ramp`・`wave`・`dither`）よりファイル上で前に `expect` や `wait_until` が書かれている。書き込みが先に反映されるので、条件は書き込み前の値ではなく、書き込んだ値を見る（[`set` と同じ時刻の `expect`](#set-と同じ時刻の-expect)）。 |
| `scenario-mixed-absent` | 警告 | 実在する変数と不在の変数（`absent: true` または機種が無効にした participant）が同じ手順に混在するため、手順全体をスキップする（実在する `ramp`/`wave` の横の `expect` だけが不在のときは操作を実行し、その `expect` は検査しない）。`--strict` では実行前に失敗する。 |
| `scenario-step-skipped` | 注記 | 手順が参照する変数がすべて不在（`absent: true` または機種が無効にした participant）のため、実行ではスキップする。 |
| `scenario-can-network` | エラー | `codecs[].network` または `expect_can.network` が CAN 以外のネットワーク（`lin`、`ethernet`）か、`simulation.yaml` にないネットワークを指している。 |
| `scenario-codec-file` | エラー | `networks[].codecs` またはシナリオの `codecs:` が指すコーデックファイルを読めない、パスが不正、または（シナリオ `codecs:` で）シナリオのルートディレクトリ外へ出ている。 |
| `scenario-codec` | エラー | コーデックファイルの拡張子が非対応（`.json`・`.yaml`・`.yml`・`.dbc` 以外）、構文解析に失敗、またはコーデック定義の検証に失敗した。 |
| `scenario-codec-conflict` | エラー | 同じ CAN ネットワークに登録された複数のコーデックファイルでメッセージ定義が衝突している。 |
| `scenario-can-message` | エラー | `expect_can.j1939.message` または `expect_can.raw.message` がそのネットワークに未登録、または複数ファイルにまたがり一意に決まらない。 |
| `scenario-can-target` | エラー | `expect_can` の対象セレクターが不正または矛盾している（下位バイトが 0 でない PDU1 PGN、PDU2 PGN への `da`、`extended: false` で `raw.id > 0x7FF`、コーデック定義の種別不一致 `j1939` 対 `raw`、または `pgn`/`sa`/`da`/`id`/`extended` が指定メッセージ定義と矛盾）。 |
| `scenario-can-expect` | エラー | コーデックのメッセージ名（`j1939.message` または `raw.message`）を指定せずに `expect_can.expect` を書いている。 |
| `scenario-can-signal` | エラー | `expect_can.expect` に書いた信号名が、指定したコーデックメッセージに存在しない。 |
| `scenario-can-value` | エラー | `expect_can.expect` の期待値が不正（純粋な列挙信号への大小比較・`near`、未知の列挙名・`special` 名、非数値オペランドや負の `tolerance`、不正な `state`、または互いに排他的な `state`・`special`・比較演算子の併用）。 |

照合が `dither` をどう見るか:

- `scenario-dither-range` は**文面からの警告見積もり**で、揺れごとに最大 1 つ出ます（`--strict` では失敗に昇格します）。見るのは、その揺れが乗っている間に手順がその入力に置く値（`set` の値、`ramp` の `from` と `to`、`wave` の `around` ± `amplitude` など、文面に書いた値）と、手順 `dither` が置かれた時に入力が留まっている値です。どの揺れが乗っているかは、手順の並び順でたどります（外した後の値、替える前の値とは組み合わせません。スキップする手順は数えません）。`integer` 変数でいずれかの基準（または基準 ± 振幅）が `int32_t` を出うる場合は、宣言範囲の警告を別に重ねず、その 1 件で整数波形範囲を警告します。それ以外は値に振幅を足し引きし、integer は実行と同じ丸めをかけて、宣言範囲を出れば警告します。`gaussian` の `noise` は振幅（標準偏差）の 3 倍で見積もります（文に "about"）。
- 時刻・位相・動作終了値は模擬しないので、**当たらない警告が残ります**: 揺れの山と、下の `wave` の山が同じ時刻に来ないとき、`gaussian` の値が 3 倍まで出ないとき。その実行は通りますが、`--strict` では照合で落ちます。黙らせるキーはありません。振幅を下げるか、値を端から離すか、その値の前に `dither: { <変数>: none }` で外します。
- 逆に、`around` を省いた `wave` のように実行しないと決まらない値は見ないので、警告なしで実行が送信前に失敗（`scenario-write`）することもあります。
- integer の入力に、振幅が 0.5 より小さい `dither` は `scenario-wave-undersampled` です（整数の値の上では、丸めると元の値に戻る）。その揺れの下の値が範囲の端にあって、0.5 にすると範囲を出るときは、「0.5 以上に」とは勧めず、値を端から離すよう言います。

## 出力

`run --scenario` に `--timeline <file>` を付けると、シナリオが書いた値と見た値を、仮想時刻の順に JSON のファイルにも書きます（手順の見張りの区間、失敗の値、値の列。[timeline.md](timeline.md) の「実行を時間の軸で記録する（`--timeline`）」）。

### 結果を決める値

JSON や timeline ファイルを読む側は、次の値で合否を決めます。値は増えることがあるので、知らない値は安全な側に読みます。

| 所 | 値 |
|---|---|
| `run --json` の `result` と `end` | 実行の全体です。`ok` が真なら成功です（`ok` が真になるのは終了コードが 0 のときだけです。[実行の終わり方（`end`、`ok`、`message`）](simulation-run.md#実行の終わり方endokmessage)）。`result` と `end` には、成功でもエラーでもない値（`stopped`、`incomplete`、`interrupted`）がすでにあります |
| `run --json` の `scenario.status` | `passed`、`failed`、`incomplete`、`not_run` |
| 手順の `status`（`run --json`、`serve [--once]` の `scenario_step`、timeline ファイル） | `passed`、`failed`、`unfinished`、`not_run`、`skipped` |
| `test --json` の `result` と `runs[].result` | `test` の全体と、それぞれの実行 |
| `check --json` の `result`、`participants[].status`、指摘の `severity` | [simulation-check.md](simulation-check.md#json--json) |

読み方は次のとおりです。

- 実行の全体（`run --json` の `result` と `end`）は、`ok` で決めます。`ok` がなければ終了コードで決めます。こうすれば、知らない `result` や `end` が出ても困りません。`ok` は正しいままです。
- `ok` のない値では、知らない値を成功と数えません。知らない `severity` は、照合と同じくエラーとして扱います。
- 成功と数える値と、成功でも失敗でもない値（`test` の `skipped` のようなもの）は、`result` と `end`（`ok` が正しいままです）を除き、形式のバージョンを上げるときだけ足します。
- 説明するだけの値（手順の `kind`、条件の `op`、`watch` の `mode`、系列の `source`、線の `kind`）は、知らなければ名前と `text` を出し、描きません。

### 人向けの出力

| 部分 | 内容 |
|---|---|
| 照合 | `scenario <ファイル> (<name>): <n> steps` の行（ケースを選んだときは `, case <case>` が付きます）。 |
| 照合（パラメーターがあるとき） | `parameters: <名前> = <値> (<どこから>), ...` の行。 |
| 実行 | 合否の 1 行と、手順の表（行（別ファイルの手順があるときは `<file>:<line>` の `where` 列）、いずれかの手順に名前があれば `name` 列、手順、結果、結果が決まった仮想時間）。 |
| 実行（スキップした手順ごと） | `line <行> skipped: <理由>`。 |
| 実行（横の `expect` をスキップした手順ごと） | `line <行> expect not checked: <理由>`。 |
| 実行（結果が決まった `expect_can` 手順ごと） | `line <行> can evidence: <network> <kind> ...`（ヘッダー・時刻・`--record-can` 有効時の `seq`/`first_seq`・`matched` 件数・信号ごとの判定結果を要約）。 |
| 実行中（標準エラー） | 手順の結果が決まるたびに 1 行。 |

- 照合の行には、スキップする手順があれば ` (<n> skipped)`、確認しない横の `expect` があれば ` (<n> expect not checked)` が付きます（両方なら `, ` でつなぎます）。
- 合否の行には、確認しない横の `expect` があれば、末尾に `, <n> expect not checked` が付きます。
- スキップした手順は、表の時刻が `-` で、実行中の行に ` at <時刻> ms` が付きません。

`dither` のあるシナリオ（`inputs` があるか、実行する手順 `dither` がある）では、照合の部分に、入力に置くものの一覧が続きます（ほかのシナリオの人向けの出力は変わりません。`run` の出力でも、最初の照合の部分に出ます）。載るのは、`dither` を置くか外す入力だけです（揺れの下に何が来るかを見るための一覧で、ほかの入力の書き込みは載りません）。`inputs` の宣言、手順の順で、入力ごとに 1 行です。`from` と `to` は文面の時刻で、待つ手順の後ろは `?`、終わりのない `dither` の `to` は `-` です。宣言した揺れの `from` は `first write`（その入力への最初の書き込みから乗る。時刻は文面で決まらない）です。例は [examples/ecu_main/scenarios/throttle_dither.yaml](../../examples/ecu_main/scenarios/throttle_dither.yaml) の一覧です。

<!-- vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_dither.yaml: the lines -->
```text
input                   from         to    what                                                line
Engine.engine.throttle  first write  -     dither triangle amplitude 2 period 80 ms            10
Engine.engine.throttle  0 ms         0 ms  set = 50                                            14
Engine.engine.throttle  ?            ?     ramp to 80 over 300 ms (after the wait of line 16)  21
Engine.engine.throttle  ?            -     dither none (after the wait of line 16)             26
```

### `check --json` と `run --json` の `check`

`scenario` があるのは、`--scenario` を付けたときだけです。

| `scenario` のキー | あるとき | 意味 |
|---|---|---|
| `file`、`name` | いつも | シナリオのファイルと名前 |
| `case` | `cases` が定義されたときだけ | 選択されたケース名（`--case` または要求ファイルの `case`）。未選択・不明時は `null`（`cases` のないシナリオでは省略） |
| `cases` | 定義されたときだけ | ファイル順のケース要約オブジェクト配列（`{ name, only }`、`only` は有効な機種配列または `null`） |
| `steps` | いつも | 手順の数 |
| `only` | あるときだけ | 機種の名前の配列 |
| `params` | あるときだけ | 値が確定したパラメーターごとの `{ name, value, from }`（型メタデータは `param_meta` にあります） |
| `param_meta` | あるときだけ | 呼び出し先テンプレートから確定したパラメーターメタデータ（`{ name, type, values?, description? }`。値が確定したパラメーターと未指定の必須パラメーターの双方を含む） |
| `missing_params` | あるときだけ | 値が未指定の必須パラメーター名（ルートスコープで未定義の `${name}`、または呼び出し側で省略された必須テンプレート引数） |
| `skipped_steps` | あるときだけ | スキップする手順の数 |
| `unchecked_expects` | あるときだけ | 確認しない横の `expect` の数 |
| `inputs`、`lines` | いつも（`dither` のないシナリオでは空の配列。シナリオを読めなかったときは `null`） | 次の表 |
| `end_ms` | いつも | シナリオの `end_ms`（省略時は `null`） |

`params` の `value` は有効な値（`true`・`false`、数、文字列）で、`from` は `scenario`、`configuration`、`variant`、`case`、`command_line`、`request_file`（`--request` のファイルの `params`）のどれかです。

`dither` についてのキー:

| キー | 意味 |
|---|---|
| `inputs[]` | `inputs` に宣言した入力ごとに `variable`、`line`（その入力の行）、`dither`（`shape` と `text`。下の `lines[]` の同じキーと同じ書き方）です。その機種で使わない宣言は入りません。 |
| `lines[]` | 文面が入力に置くものの一覧です（上の人向けの表と同じ並び。`dither` を置くか外す入力だけ）。`--timeline` のファイルの `lines[]`（[timeline.md](timeline.md#入力の線lines) の「入力の線（`lines[]`）」。実行で起きたこと）と同じ名前のキーは、同じ意味、同じ書き方です: `variable`、`kind`（`dither`、`set`、`ramp`、`wave`）、`line`、`step`（手順の `index`。`inputs` の宣言は null）、`from_ms`、`to_ms`、`shape`（`set` と `none` は null）、`text`（変数を含む文）。`base` と `base_source` は、実行しないと決まらないのでありません。照合だけのキーは `time_source` と `after_line` です。 |
| `lines[].time_source` | `from_ms` と `to_ms` がどこから決まるか、文面でわかるかです。`text`: 文面の時刻（`to_ms` が null なのは、終わりのない `dither` だけ。タイムラインと同じ）。`after_wait`: 待つ手順の後ろなので、実行の前にはわからない（両方 null で、`after_line` がその待つ手順の行）。`first_write`: `inputs` に宣言した揺れで、その入力への最初の書き込みから乗る（`from_ms` は null）。 |

### `run --json` の `scenario`

最上位に `scenario` があります（`--scenario` を付けたときだけ）。`--allow-scenarios` の実行では、代わりに最上位の `scenarios[]`（`{ "scenario_id", "scenario" }` の配列。各 `scenario` は下と同じ形で `"status"` の直後に `"start_ms"` が入り、インライン `yaml` では `"file"` が `"<inline>"`）に入ります。

| キー | 意味 |
|---|---|
| `file`、`name` | シナリオのファイル（引数のとおり）と名前（なければ null）です。 |
| `status` | `passed`、`failed`、`incomplete`（ほかの理由で途中で終わった）、`not_run`（シミュレーションが始まらなかった）のどれかです。 |
| `over_at_ms` | シナリオが終わった controller のステップです（`passed` と `failed`。ほかは null）。 |
| `skipped_steps` | スキップした手順の数です（1 つ以上あるときだけ、このキーがあります）。 |
| `unchecked_expects` | 確認しなかった、`ramp` と `wave` の横の `expect` の数です（1 つ以上あるときだけ、このキーがあります）。 |
| `end_ms` | シナリオ最上位の `end_ms`（仮想ミリ秒、省略時は `null`）。 |
| `parallel_groups[]` | シナリオに `parallel` 手順があるときだけ出力。親ごとの要約オブジェクトの配列（`group`、任意の `name` / `file` / `call_stack`、`line`、`origin_ms`、`join_ms`、`status`）。 |
| `steps[]` | 手順ごとの結果です（次の表）。 |
| `case` | 名前付きケースを実行したときだけ `steps` の後ろに入ります。 |
| `params[]` | シナリオがパラメーターを宣言または使用したときだけ `steps` の後ろに入ります（`name`、`value`、`from`）。 |

静的な `inputs[]` と `lines[]` は `check.scenario` にあり（ここには重複させません）、`--timeline` のパスは最上位の `timeline`（`--timeline` がなければ `null`）にあります。`unchecked_expects` に数えた手順は、動いたので `skipped_steps` には入りません。

| `steps[]` のキー | 意味 |
|---|---|
| `index` | 手順の番号です（1 から）。 |
| `file` | 別ファイル（テンプレートなど）で定義された手順にある、そのファイルのパスです。 |
| `line` | シナリオ（または元の）ファイルの行です。 |
| `kind` | `set`、`ramp`、`wave`、`dither`、`expect`、`expect_can`、`wait_until` のどれかです。 |
| `name` | 手順に `name:` があるときだけ入ります。 |
| `text` | 手順の文です。 |
| `status` | 手順の結果です（次の表）。 |
| `start_ms` | 手順の時刻です。 |
| `at_ms` | 結果が決まった時刻です。 |
| `end_ms` | 終わる時刻です。 |
| `code`、`message` | 失敗したときと、スキップしたときにあります（ほかは null）。 |
| `expect_skipped` | 横の `expect` をスキップして動かした `ramp` と `wave` にだけあり、スキップした理由です。 |
| `can_evidence` | 結果が決まった `expect_can` 手順（`passed` または `failed`）にだけあり、CAN・J1939 の観測情報と信号ごとのデコード証拠を持ちます（[timeline.md](timeline.md#canj1939-アサーションの証拠stepscan_evidence) の `steps[].can_evidence` と同じ構造）。 |
| `call_stack` | テンプレートから展開された手順にだけあり、呼び出し元から直近の呼び出しまでのフレーム（`file`、`line`、`name`、`params`）の配列です。 |
| `parallel` | `parallel` 手順内の葉にだけ出力（逐次シナリオでは省略）。原文順の 1 始まり座標 `{ "group", "branch", "leaf" }` です。 |
| `issued` | `parallel` 手順を含むシナリオでだけ出力（逐次シナリオでは省略）。Hub に 1 件以上の書き込み要求を発行したかを表します（即時 Busy/拒否を含み、配送・分割書き込みの全件発行・適用は保証しません）。旧結果で欄が欠落していても未発行とはみなしません。 |
| `failure` | `run --json` で `failed` になった手順にだけ入ります（他の状態では省略され、`scenario_step` イベントにも出ません。`--timeline` ファイルの `steps[].failed` とは別です）。`--timeline` 未指定時でも自己完結な構造化失敗詳細 `{ "at_ms", "code", "conditions", "writes" }` を持ちます。`conditions[]` の各要素は `variable`、`expected[]`（`{ "op", "value", "tolerance" }`、変数間比較では `"value": null` と `"variable"`、状態単独条件では空配列 `[]`）、`actual`、`sample_ms`、任意の `compared[]`（`{ "variable", "value", "sample_ms" }`）、および条件が `availability` を指定しているときの 5 つの追加フィールド（`expected_availability`、`actual_availability`、`availability_ms`、`availability_since_ms`、`availability_reason`。`availability` 指定のない条件では省略）を持ちます。`writes[]` の各要素は `variable`、`at_ms`、`value`、`applied`（`true`、`false`、または `null`）、`reason`（文字列または `null`）を持ち、`parallel` を含むシナリオでは `expected_apply_ms` と `actual_apply_ms` も含みます（時刻不一致でも適用済みの事実を保持）。失敗した `expect_can` 手順では `conditions` と `writes` が空配列になり、CAN・J1939 の詳細は `can_evidence` と `message` に入ります。 |

| 手順の `status` | 意味 |
|---|---|
| `passed` | 成功しました。 |
| `failed` | 失敗しました。 |
| `unfinished` | 始まっていましたが、結果が決まる前にシナリオが終わりました。 |
| `not_run` | 始まりませんでした。 |
| `skipped` | スキップしました（[ない変数を使う手順のスキップ](#ない変数を使う手順のスキップ)）。 |

スキップした手順のキーは、次のとおりです。

| キー | スキップした手順での値 |
|---|---|
| `code` | `scenario-skipped` |
| `message` | 理由 |
| `at_ms` | null（実行の前に決まっていて、仮想時間のどこかで決まったのではないため） |
| `start_ms`、`end_ms` | スキップしなかったときの手順の時刻と終わり（`start_ms` に、書いてある内容からわかる長さを加えたもの） |

スキップした手順の `start_ms` と `end_ms` は、シミュレーションがそこまで進んだことを意味しません。

- 時刻はミリ秒の数です（ECU のステップが 1 ms より細かいと、小数になることがあります）。わからない時刻は null です。
- シナリオが終わってランチャーが止めた実行の `simulation` は `ended` です。

上の「結果」の失敗する例（`throttle_response.yaml`）を `run --json` で実行したときの `scenario` です（ほかのキーは [simulation-run.md](simulation-run.md) の「JSON（`run --json`）」）。

<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml --json: the scenario -->
```json
  "scenario": {
    "file": "throttle_response.yaml",
    "name": "throttle response",
    "status": "failed",
    "over_at_ms": 205,
    "end_ms": null,
    "steps": [
      {
        "index": 1,
        "line": 4,
        "kind": "set",
        "text": "set Engine.engine.throttle = 50",
        "status": "passed",
        "start_ms": 0,
        "at_ms": 0,
        "end_ms": 0,
        "code": null,
        "message": null
      },
      {
        "index": 2,
        "line": 6,
        "kind": "expect",
        "text": "expect Engine.engine.speed ge 1700 (within 200 ms)",
        "status": "failed",
        "start_ms": 0,
        "at_ms": 200,
        "end_ms": null,
        "code": "scenario-failed",
        "message": "not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms)",
        "failure": {
          "at_ms": 200,
          "code": "scenario-failed",
          "conditions": [
            {
              "variable": "Engine.engine.speed",
              "expected": [
                {
                  "op": "ge",
                  "value": 1700,
                  "tolerance": null
                }
              ],
              "actual": 1050,
              "sample_ms": 200
            }
          ],
          "writes": []
        }
      },
      {
        "index": 3,
        "line": 8,
        "kind": "expect",
        "text": "expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)",
        "status": "not_run",
        "start_ms": null,
        "at_ms": null,
        "end_ms": null,
        "code": null,
        "message": null
      }
    ]
  }
```

### `serve [--once]`

手順が始まったとき（`status` は `running`）と、結果が決まったときに、イベント `scenario_step`（`failure` を除く `steps[]` と同じキー）が出力されます。結果のイベントにも `scenario` があります。

スキップする手順の `scenario_step`（`status` は `skipped`、`at_ms` は null）は 1 回で、その手順の時刻が決まったときに出力されます。実行の前からわかっているので、仮想時間がそこへ進むより前に出力されることがあります。

## 実行中に変数を見る（`--control`）

`--scenario` と `--control` を一緒に付けると、シナリオの実行中も Control Server が起動します（[control-api.md](control-api.md) の「ランチャーに接続する」。Control Server を持つビルドだけ）。クライアントは、読む、待つ、時刻を動かす、止めることができます。シナリオの実行中は変数を書けません（`Write` と `ForgetPeer` は `FAILED_PRECONDITION`、理由 `scenario-running` で拒否します）。実行要求で `after_scenario: "pause"` を指定しシナリオが成功すると、同じ Run のまま終了時刻の controller ステップで一時停止し（`state` イベントの `handed_over: true`）、手動制御のために `Write` と `ForgetPeer` が使えるようになります（[control-api.md](control-api.md#シナリオの実行中) の「シナリオの実行中」）。失敗、`incomplete`、または既定の `after_scenario: "stop"` では書き込みは解放されません。

| クライアントの呼び出し | シナリオの実行中 |
|---|---|
| 読む、待つ: `Ping`、`ListPeers`、`GetValues`、`GetSnapshot`、`Watch`、`GetTime`、`WaitPaused`、`GetOperation`、`WaitOperation` | いつもどおりです。 |
| 変数を書く、Peer を消す: `Write`、`ForgetPeer` | 拒否します。 |
| 時刻を動かす: `Pause`、`Resume`、`Step`、`RunUntil`、`SetSpeed` | 受け付けます。標準入力の同じコマンドと同じ扱いです（feature `scenario-time`）。シナリオの結果は変わりません（下で説明します）。 |
| 止める: `Stop` | 受け付けます。判定前に止めた場合、シナリオは `incomplete` になります。ほかに問題がなければ、`interrupted_by` は `"control server stop"`、実行結果は `"incomplete"`、終了コードは 5 です。 |

拒否した書き込みは、次のとおりです。

| 項目 | 内容 |
|---|---|
| 状態コード | `FAILED_PRECONDITION` |
| 理由 | trailing metadata の `vehicle-sil-reason` が `scenario-running`（Python では `ControlError.reason`） |
| メッセージ | 何を拒否したか、なぜか、何ができるかを示します。 |
| ロール（[control-api.md](control-api.md) の「認証」） | ロールによらず拒否します。 |
| 記録 | Hub に渡らず、イベント `command` にもなりません（監査ログの行は残ります）。 |

一時停止、ステップ実行、速度の変更は、だれが（クライアントでも標準入力でも）いつ行っても、シナリオの結果を変えません。

- シナリオは、仮想時間だけで書き込み、判定します。一時停止、ステップ実行、`run_until`、速度の変更が変えるのは、仮想時間がどこで止まり、どの速さで進むかで、ある仮想時刻に何が起きるかではありません。結果のステップ（状態、時刻、メッセージ）とタイムラインのファイル（`--timeline`）は、だれも触らなかった実行と 1 バイトも違いません。CTest の `launch_run.scenario_time_commands_same` がこれを確かめます。
- これは、すべての参加者が時刻同期に入っている実行での話です。シミュレーションの外につながる実行は、代わりに `--time-policy` に従います（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」）。既定では、一時停止、ステップ送り、指定時刻までの実行を理由 `outside-real-time` で拒否します。速さは変更でき、実時間で動く外部機器はシナリオの結果に影響することがあります。実時間で動く参加者（ステップのないもの）がいる実行では、これらの呼び出しを受け付け、実行は注記 `unsynchronized-time-changed` を付けて終わります。ほかの参加者が止まっている間もその参加者は動き続けるので、結果が同じになるとは約束しません。
- `--timeout-ms` は実時間を数えるので、シミュレーションが止まっている時間も数えます。一時停止のまま `--timeout-ms` が切れたシナリオは、`failed` でなく `incomplete` です。実行そのものは、所見 `timeout` で失敗します（終了コード 1）。`--timeout-ms` がなければ、クライアントが一時停止したままにした実行は、だれかが再開するか止めるまで止まったままです。だれも見ていない実行（CI）には `--timeout-ms` を付けます。
- 時刻の呼び出しを拒否する理由は、どの実行でも同じものです（たとえば、進んでいるときの `Step` は `not-paused`。[simulation-events.md](simulation-events.md) の「理由のコード」）。

読むだけのクライアントがいても、いなくても、シナリオの結果は同じです。読む呼び出しと購読は、シミュレーションの進行を待たせません。ただし、同じロックを短く取り合うので、読むクライアントが多いと、実時間では少し遅くなることがあります。等速の実行の `timing` はその分だけ変わることがありますが、シナリオの結果は変わりません。購読は、読まないクライアントの分を上限つきで保持し、あふれた分を捨てて数えます（値は Peer ごとに最新の 1 つ）。

クライアントからは、次のように見えます。

| 場面 | クライアントに見えるもの |
|---|---|
| シナリオの書き込み | 操作として見えます（`Watch` の操作、`client` は `scenario`）。 |
| シナリオが controller のステップを保留している間 | 一時停止ではありません（`GetTime` の `paused` は偽、`GetSnapshot` の `consistent` も偽）。 |
| 一時停止の間（クライアントの `Pause` でも、標準入力の `pause` でも） | `paused` が真で、`consistent` もシナリオのない実行と同じです。 |

標準入力のコマンド（`--stdin-commands`）は、Control Server があっても変わりません（`stop`、一時停止、再開、ステップ実行、`run_until`、速度）。クライアントと標準入力は同じ時刻を動かすので、片方の一時停止をもう片方が解けます。

## 一緒に使えない引数と制限

- `--scenario` は `--start-paused` と一緒に使えません（引数のエラー。`--control` があっても同じです）。シナリオは、時刻 0 の書き込みを最初のステップの前に済ませて、自分で進みます。
- `--stdin-commands` は使えます（`stop`、一時停止、再開、ステップ実行、`run_until`、速度）。止めて進めても、シナリオの結果は変わりません（上の「実行中に変数を見る」）。
- シナリオが使えるのは、設定ファイルにあって無効にしていない、`ecu_main` で作った、仮想時間で動く ECU の変数だけです。
- 式、機種ごとの切り替え、変数の対応表はシナリオにはありません（CAN・J1939 メッセージには `expect_can` を使います。LIN・Ethernet フレームの直接アサーションには対応していません）。

## ランチャーの機能の名前（`features`）

バージョンの違う `vehicle_sil_launch` を使うときは、`vehicle_sil_launch version --json` の `features` に次の名前があるかで、シナリオの機能を使えるかがわかります。

| `features` の名前 | 使える機能 | ないランチャーでは |
|---|---|---|
| `scenario` | `check --scenario` と `run --scenario` | シナリオを使えません。 |
| `scenario-samples` | 最上位のキー `samples` と、シナリオが値を読む ECU のステップごとのサンプル | `samples` は、知らないキーのエラーです。シナリオは、それぞれの ECU が送信するままのサンプルで判定します。 |
| `scenario-wave` | 手順 `wave` | `wave` は、知らないキーのエラーです。 |
| `scenario-motion-expect` | `ramp` と `wave` の横の `expect` | 手順が 2 つの動作をする、というエラーです。 |
| `scenario-points-file` | CSV ファイルの `points` | `points` の形のエラーです。 |
| `timeline` | `run --scenario --timeline <file>` | `--timeline` は引数のエラーです。 |
| `scenario-control` | `--scenario` と `--control` を一緒に使う | 一緒に使えません（Control Server を持つビルドだけにあります）。 |
| `scenario-time` | シナリオの実行中に、Control Server のクライアントが時間を動かす（`Pause`、`Resume`、`Step`、`RunUntil`、`SetSpeed`） | これらの呼び出しを理由 `scenario-running` で拒否します（標準入力のコマンドは使えます。Control Server を持つビルドだけにあります）。 |
| `scenario-end-ms` | シナリオ最上位の `end_ms` キー | `end_ms` は知らないキーのエラーです。 |
| `scenario-handover` | 実行要求の `after_scenario: "pause"`（シナリオ成功時に一時停止して手動制御へ引き継ぐ） | `after_scenario` は知らないキーのエラーです。 |
| `scenario-cases` | 名前付きケース（`cases:`）、`--case`・要求ファイルの `"case"`、`cases`（`[{ name, only }]`）、`serve` インライン `intent.cli_params` | `cases` と要求ファイルの `"case"` は知らないキーのエラーです。 |
| `scenario-templates` | 再利用可能なシナリオテンプレート（`- template:`）、`call_stack` 出典情報、`param_meta`・`missing_params` | `template` は知らないキーのエラーです。 |
| `scenario-variable-compare` | `expect` と `wait_until` での実行時の変数間比較（`{ variable: <participant>.<変数> }`） | 条件の中の `variable` は知らないキーまたは型のエラーです。 |
| `scenario-availability` | `expect` と `wait_until` での I/O 利用状態判定（`{ availability: active \| inactive \| unknown }`）、照合の指摘（`scenario-availability-*`）、失敗証拠フィールド、およびタイムラインの `series[].availability`・`limits.availability_*` | 条件の中の `availability` は知らないキーのエラーです。 |
| `record-after-fail` | `--record-after-fail-ms <ms>` / `"record_after_fail_ms"` による `--timeline` への失敗後受動テール記録 | `--record-after-fail-ms` は引数のエラー、`"record_after_fail_ms"` は知らないキーのエラーです。 |
| `dynamic-scenarios` | `--allow-scenarios` / `"allow_scenarios"`、自由実行中の標準入力 `run_scenario`、`scenario_start` / `scenario_result` イベント、および `result.scenarios[]` | `--allow-scenarios` は引数のエラー、`"allow_scenarios"` は知らないキーのエラー、`run_scenario` は知らないコマンドになります。 |
| `faults` | `simulation.yaml`・シナリオ・要求ファイルの最上位 `faults`、`vehicle_sil_can_bus_simulator` の Run 単位自動管理、`timeline.json` の `faults[]`、および Events v4 の `"fault"` イベント | `faults` は知らないキーのエラーです。 |
| `check-scenario-only` | `simulation.yaml` なしでシナリオ単体の構文を確認する `check --scenario-only`（`--text-from-stdin` 併用可） | `--scenario-only` は引数のエラーです。 |

### 対象バイナリの対応機能を確認する

すべての構文追加が `version --json` の `features` 配列に新しい名前を足すわけではありません。たとえば `repeat`・`set` の `if:`・`transition:`・単層 `any:` は `v0.16.0-rc.1` より後に追加されましたが、`features` の一覧自体は変わっていません。インストール済みの `vehicle_sil_launch` に対して `v0.16.0-rc.1` 以降の構文や任意オプション（`--derived` など）を使う前に、次の事前確認を行ってください。

1. `vehicle_sil_launch version --json` で `vehicle_sil` と `features[]` を確認する（`check-scenario-only`、`faults`、`scenario-availability`、`scenario-templates`、`scenario-cases` などの有無）。
2. `vehicle_sil_launch check --help` で、そのバイナリが受け付ける CLI オプション（`--derived` や `--scenario-only` など）を確認する。
3. `simulation.yaml` なしで新しい YAML キーワードを直接プローブする。

```sh
printf 'vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n    steps:\n      - set: { A.x: 1 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    if: { A.x: 1 }\n    set: { A.y: 2 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_if.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { transition: rising } }\n    within_ms: 100\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_tr.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect:\n      any:\n        - A.x: { lt: 10 }\n        - A.x: { gt: 20 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_any.yaml
```

終了コード `0` なら対象バイナリはその構文に対応しています。`unknown-key` や `scenario-variable` で終了コード `1` になる場合は `v0.16.0-rc.1` など導入前のバイナリなので、`repeat:` を明示展開する（または `template:` を使う）か、未対応機能には Python Control SDK を使ってください。

`features` の名前の全部は、[simulation-events.md](simulation-events.md) にあります。

## 関連するドキュメント

| 知りたいこと | ドキュメント |
|---|---|
| 手順を追ってシナリオを書く | [シナリオでテストを書く](howto/scenario-tests.md) |
| 設定ファイル、機種、引数と終了コード | [simulation-config.md](simulation-config.md) |
| 照合（`check`） | [simulation-check.md](simulation-check.md) |
| 実行（`run`）、シナリオをまとめて実行する `test` | [simulation-run.md](simulation-run.md) |
| 時間の軸で実行を記録する（`--timeline`）とファイル形式 | [timeline.md](timeline.md) |
| イベント（`serve [--once]`）と標準入力のコマンド | [simulation-events.md](simulation-events.md) |
| 実行中に外から値を読む | [control-api.md](control-api.md) |
