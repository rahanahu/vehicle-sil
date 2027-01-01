# シナリオでテストを書く

[English](../../howto/scenario-tests.md)

ECU の変数に値を設定し、結果を確認するテストを、YAML のファイル（シナリオ）に書いて実行する手順です。`vehicle_sil_launch` がシミュレーションを起動してシナリオを最後まで進め、終了コードで合否を返すので、そのまま CI で使えます。

判定に使うのは仮想時間だけです。同じ設定ファイルと同じシナリオなら、PC の速度によらず、どの手順がどの時刻にどの値で成功したかは毎回同じです。

シナリオの `steps` に書く 1 項目も「手順」と呼びます。この文書の見出しの手順は、「手順 1」のように番号を付けて書きます。「ステップ」は、ECU が仮想時間を 1 回進める単位のことです。

## 前提

| 必要なもの | 条件 |
|---|---|
| ビルド | README の「[リポジトリからビルドする](../../../README.ja.md#リポジトリからビルドする)」のとおりに、`linux-gcc-control` でビルドしてあること。 |
| 例の ECU | [examples/ecu_main](../../../examples/ecu_main) の Engine と Dashboard を使います。ビルドすると、設定ファイルと一緒に `build/linux-gcc-control/examples/ecu_main/` に置かれます。 |

リポジトリのルートで次の 2 行を実行します。これ以降のコマンドは、すべてこのディレクトリ（`simulation.yaml` のある所）で実行します。

```sh
export PATH="$PWD/build/linux-gcc-control/tools/launch:$PATH"   # vehicle_sil_launch のある所
cd build/linux-gcc-control/examples/ecu_main
```

ほかの環境では、次の所が変わります。

| 環境 | 変わる所 |
|---|---|
| ほかのプリセットでビルドした | 上の 2 行の `linux-gcc-control` を、そのプリセットの名前にします。シナリオは Control API のないビルドでも動きます。 |
| Windows | MSYS2 UCRT64 のシェルで、同じコマンドを実行します。ビルドの手順は [build.md](../build.md) にあります。 |
| テンプレートのプロジェクト | `simulation.yaml` のあるディレクトリで実行します。ツールの `bin` を、[最初の ECU を作る](first-ecu.md#手順-1-テンプレートをビルドして動かす) の手順 1 のとおりに `PATH` に追加します。`scenarios/` にあるのは `throttle_step.yaml` だけなので、`engine_disconnect.yaml`・`engine_restart.yaml`・`throttle_repeat.yaml`・`edge_transitions.yaml`・`speed_bounds_any.yaml` はこの文書のブロックから作ります。 |

## 全体の流れ

| 手順 | すること | できるもの |
|---|---|---|
| 1 | 付属のシナリオを実行する | 6 つの手順が成功したことを示す表 |
| 2 | 使える変数を調べる | シナリオに書く変数の名前 |
| 3 | 自分のシナリオを書いて、照合して実行する | `my_tests/throttle_up.yaml` |
| 4 | 失敗するシナリオを実行し、指摘を読んで直す | `my_tests/response_time.yaml` |
| 5 | 入力を動かしながら、その間ずっと確認する | `my_tests/throttle_motion.yaml` |
| 6 | パラメーターと機種を使う | `my_tests/dashboard_speed.yaml`、`simulation.variants.yaml` |
| 7 | ディレクトリのシナリオをまとめて実行する | 機種とシナリオの組ごとの結果の表 |
| 8 | CI で実行する | 終了コードと JSON |

手順 1〜8 は順に進めます。手順 3〜6 で作るファイルの完成形は、[examples/scenario_tests](../../../examples/scenario_tests) にあります。その後の「ECU をバスから切断する」「ECU を停止・再起動する」「手順を繰り返す」「条件付きで書き込む（`set` の `if:`）」「直前 1 標本からの変化を検出する（`transition:`）」「いずれかの条件に一致させる（単層 `any:`）」「派生変数プラグインを使う（`--derived`）」「待ち・保持・欠測とスキップ手順」「注意点」は、必要になったときに読みます。

## 手順 1: 付属のシナリオを実行する

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

### 確認

標準出力の最後が `passed:` で、終了コード（`echo $?`）が 0 なら成功です。最後の行は、設定ファイルの照合とシナリオの両方の指摘を数えます（シナリオが失敗すると `failed:` になります）。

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

| 出力の部分 | 読み方 |
|---|---|
| 最初の 2 つの表 | 設定ファイルと各 ECU を照合した結果です。 |
| `run:` の行 | シナリオが終わった 705 ms で、シミュレーションを止めています。 |
| `line` の列 | シナリオのファイルの行番号です。 |
| `at` の列 | その手順の結果が決まった仮想時間です。 |

標準エラーには、ECU の出力と、手順の結果が決まるたびの行（`[vehicle_sil_launch] scenario: line 10: ...: ok at 330 ms`）が表示されます。

### シナリオの内容

`scenarios/throttle_step.yaml` の、コメントを除いた内容です。スロットルを 50 % にして、回転数が上がるのを待ち、表示の ECU がそれを受信したことを確認してから、スロットルを戻します。`expect` の `within_ms: 200` は 200 ms 以内に条件が 1 度でも成り立つこと、`hold_for_ms: 100` は 100 ms の間ずっと成り立つことを求めます（詳しくは手順 3）。

<!-- examples/ecu_main/scenarios/throttle_step.yaml -->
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

手順は上から順に進みます。1 つの手順には、すること（`set`、`wait_until`、`expect`、`ramp`、`wave` のどれか）を 1 つと、時刻を書きます。

| 時刻の書き方 | 意味 |
|---|---|
| `at_ms: 0` | 仮想時間の 0 ms に実行します。 |
| `after_ms: 50` | 前の手順が終わってから 50 ms 後に実行します。 |
| どちらも書かない | 前の手順が終わった時刻に実行します。 |

### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `vehicle_sil_launch` が見つからない | 新しいシェルで、`PATH` への追加を実行していません。 | 「前提」の 2 行を、リポジトリのルートで実行します。 |
| 末尾に `[executable]` の付いたエラーが表示される | ECU の実行ファイルがありません。 | README の手順でビルドします。 |
| `simulation.yaml` を読めない（終了コード 3） | 実行するディレクトリが違います。 | 「前提」の `cd` を実行します。 |

## 手順 2: 使える変数を調べる

シナリオが読み書きするのは、ECU が宣言した変数です。名前と型は、`check --json` の出力の `participants[].variables` にあります。

```sh
vehicle_sil_launch check simulation.yaml --json
```

### 確認

Engine の `variables` に、次の項目があります。

<!-- scenario guide: check simulation.yaml --json, one variable -->
```json
        {
          "name": "engine.throttle",
          "type": "real",
          "causality": "input",
          "unit": "%",
          "min": 0,
          "max": 100,
          "step": null,
          "description": "accelerator pedal position",
          "initial": 20,
          "items": [],
          "builtin": false
        },
```

シナリオには `<participant の名前>.<変数の名前>` と書きます。この変数は `Engine.engine.throttle` です。例の 2 つの ECU の変数は、次のとおりです。

| シナリオに書く名前 | 型 | `causality` | 内容 |
|---|---|---|---|
| `Engine.engine.throttle` | real（0〜100 %） | input | スロットル。回転数は、800 + 20 × スロットル rpm に近づいていきます。 |
| `Engine.engine.speed` | integer（rpm） | output | エンジンの回転数です。 |
| `Dashboard.dashboard.engine_speed` | integer（rpm） | output | 表示の ECU が J1939 で受信した回転数です。 |
| `Dashboard.dashboard.engine_lost` | bool | output | 回転数を 300 ms 受信していなければ true です。 |
| `Engine.ecu.connected`、`Dashboard.ecu.connected` | bool | input | どの ECU にもある変数で、false を書くとバスから切断します。 |

| `causality` | シナリオでできること |
|---|---|
| input | `set`、`ramp`、`wave` で書き込めて、`expect` と `wait_until` で読めます。 |
| output | 読むだけです。 |
| parameter | 時刻 0 の `set` でだけ書き込めます。 |

## 手順 3: シナリオを書く

スロットルを 50 % にすると回転数が 1800 rpm になることを確認するシナリオを書きます。`my_tests` ディレクトリを作り、次の内容で `my_tests/throttle_up.yaml` を作ります。

```sh
mkdir my_tests
```

> [!NOTE]
> このガイドでは、CLI で試すシナリオを付属の `scenarios/` と分けるために `my_tests/` に置いています。ブラウザの GUI（`vehicle-sil-gui`）は既定で設定ファイルの隣の `scenarios/` を探索し、`vehicle-sil.yaml` に `paths.scenarios` を書いた場合はそのディレクトリ群（例: `paths.scenarios: [scenarios, my_tests]`）を探索します（[gui.md](../gui.md#シナリオ) の「シナリオ」）。

<!-- examples/scenario_tests/my_tests/throttle_up.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle up
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

| 書くもの | すること |
|---|---|
| `set` | 変数に値を設定します。 |
| `wait_until` と `timeout_ms` | 条件が成り立つまで待ちます。`timeout_ms` の間に成り立たなければ失敗です。 |
| `expect` だけ | その時刻に条件が成り立つことを確認します。 |
| `expect` と `within_ms` | その時間のうちに 1 度でも成り立つことを確認します。成り立った時点で次の手順へ進みます。 |
| `expect` と `hold_for_ms` | その時間ずっと成り立つことを確認します。 |

条件には、値そのもの（等しい）か、`ge`、`le`、`gt`、`lt`、`eq`、`ne`、`near` と `tolerance` を書きます。キーと条件の全部は、[scenario.md](../scenario.md) の「ファイルの形式」にあります。

`wait_until` と、`within_ms` を付けた `expect` は、どちらも条件が成り立つまで待ちます。テストの前提がそろうのを待つときは `wait_until` を、テストしたい応答には `expect` を使います。失敗したときの指摘のコードが `scenario-timeout` と `scenario-failed` に分かれるので、どちらで失敗したかが結果からわかります。実行要求に `stop_at_ms` を指定する場合は、その時刻までにシナリオが終わるようにします。先に停止時刻に達すると、シナリオは `incomplete` になります。ほかに問題がなければ実行の終了コードは 5 です。

実行する前に、`check --scenario` で照合します。変数の名前、型、値の範囲、時刻の順序のエラーが、シミュレーションを起動せずにわかります。

```sh
vehicle_sil_launch check simulation.yaml --scenario my_tests/throttle_up.yaml
vehicle_sil_launch run simulation.yaml --scenario my_tests/throttle_up.yaml
```

### 確認

`check` の出力は、2 つの表の後が次の 3 行です。

<!-- scenario guide: check simulation.yaml --scenario my_tests/throttle_up.yaml, the end -->
```text
scenario my_tests/throttle_up.yaml (throttle up): 3 steps

passed: 0 errors, 0 warnings, 0 notes
```

`run` の出力は、`run:` の行から後が次のとおりです。終了コードは 0 です。

<!-- scenario guide: run simulation.yaml --scenario my_tests/throttle_up.yaml, from the line run: -->
```text
run: the simulation ran until the scenario was over (445 ms) and ended

scenario my_tests/throttle_up.yaml (throttle up): passed, 3 of 3 steps passed

line  step                                                              result  at
4     set Engine.engine.throttle = 50                                   ok      0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
7     expect Engine.engine.speed near 1800 (tolerance 50) (for 100 ms)  ok      440 ms

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 445 ms)

network    participant  sent  received
J1939_CAN  Engine          6         0
J1939_CAN  Dashboard       0         6

passed: 0 errors, 0 warnings, 0 notes
```

### うまくいかないとき

変数の名前を間違えると、`check` が、行番号と直し方を付けて報告します。名前を書き間違えたコピーで確認します。

```sh
sed 's/engine.throttle/engine.throttel/' my_tests/throttle_up.yaml > mistake.yaml
vehicle_sil_launch check simulation.yaml --scenario mistake.yaml
```

終了コードは 1 で、出力の最後は次のとおりです。`run --scenario` も最初に同じ照合をして、エラーがあれば何も起動しません。

<!-- scenario guide: check simulation.yaml --scenario mistake.yaml, the end -->
```text
error: mistake.yaml:4: 'Engine.engine.throttel': participant 'Engine' has no variable 'engine.throttel': did you mean 'Engine.engine.throttle'? (vehicle_sil_launch check --json lists the variables) [scenario-variable]

failed: 1 error, 0 warnings, 0 notes
```

| 指摘のコード | 原因 | 直し方 |
|---|---|---|
| `scenario-variable` | その participant に、その名前の変数がありません。 | 手順 2 の出力にある名前にします。 |
| `scenario-not-writable` | output の変数に書き込んでいます。 | input の変数に書き込みます。 |
| `scenario-value` | 値が、変数の型か範囲（`min`、`max`）に合いません。 | 範囲の中の値にします。 |
| `scenario-time` | 待つ手順（`wait_until`、`within_ms` を付けた `expect`）より後ろに `at_ms` を書いています。 | 待つ手順がいつ終わるかは実行するまで決まらないので、`after_ms` で書きます。 |

指摘のコードの全部は、[scenario.md](../scenario.md) の「照合（`check --scenario`、`run --scenario` の最初）」にあります。

## 手順 4: 失敗を読んで直す

スロットルを設定してから 200 ms のうちに、回転数が 1700 rpm に達することを確認するシナリオを書きます。次の内容で `my_tests/response_time.yaml` を作ります。

<!-- scenario guide: my_tests/response_time.yaml with within_ms: 200 -->
```yaml
vehicle_sil_scenario: 2
name: response time
steps:
  - set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Engine.engine.speed: { le: 1800 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario my_tests/response_time.yaml
```

### 確認

このシナリオは失敗します。終了コードは 1 で、`run:` の行から後は次のとおりです。

<!-- scenario guide: run simulation.yaml --scenario my_tests/response_time.yaml with within_ms: 200, from the line run: -->
```text
run: the simulation ran until the scenario was over (205 ms) and ended

scenario my_tests/response_time.yaml (response time): FAILED, 1 of 3 steps passed

line  step                                                result   at
4     set Engine.engine.throttle = 50                     ok       0 ms
5     expect Engine.engine.speed ge 1700 (within 200 ms)  FAILED   200 ms
7     expect Engine.engine.speed le 1800 (for 100 ms)     not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 205 ms)

network    participant  sent  received
J1939_CAN  Engine          3         0
J1939_CAN  Dashboard       0         3

error: my_tests/response_time.yaml:5: expect Engine.engine.speed ge 1700 (within 200 ms): not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

`error:` の行に、失敗の内容が全部あります。

| `error:` の行の部分 | この例での意味 |
|---|---|
| `my_tests/response_time.yaml:5:` | 失敗した手順は、ファイルの 5 行目です。 |
| `not true at any time within 200 ms (from 0 ms to 200 ms)` | 0 ms から 200 ms までの間に、条件が 1 度も成り立ちませんでした。 |
| `at the end Engine.engine.speed ge 1700` | その時間の終わり（200 ms）にも成り立っていなかった条件です。 |
| `but it was 1050 (its sample of 200 ms)` | 200 ms の時点のサンプル（ECU が一定の間隔、既定では 10 ms ごとに送信する変数の値）では、回転数は 1050 rpm でした。 |
| `[scenario-failed]` | 指摘のコードです。`expect` の条件が成り立たなかったことを表します。 |

手順が 1 つ失敗すると、シナリオはそこで終わり、シミュレーションも止まります（`run:` の行の 205 ms）。後ろの手順は実行されず、表では `not run` になります。

この例の ECU は、回転数が 1700 rpm になるまでに 330 ms かかります（手順 3 の表の `at`）。ECU の動作が正しいなら、テストのほうを直します。6 行目の `within_ms: 200` を `within_ms: 400` に書き換えて、もう一度実行します。

```sh
sed -i 's/within_ms: 200/within_ms: 400/' my_tests/response_time.yaml
vehicle_sil_launch run simulation.yaml --scenario my_tests/response_time.yaml
```

今度は成功し、終了コードは 0 です。

<!-- scenario guide: run simulation.yaml --scenario my_tests/response_time.yaml, the result -->
```text
scenario my_tests/response_time.yaml (response time): passed, 3 of 3 steps passed

line  step                                                result  at
4     set Engine.engine.throttle = 50                     ok      0 ms
5     expect Engine.engine.speed ge 1700 (within 400 ms)  ok      330 ms
7     expect Engine.engine.speed le 1800 (for 100 ms)     ok      440 ms
```

### うまくいかないとき

実行中に出る指摘のコードは次のとおりです。

| 指摘のコード | 原因 | 直し方 |
|---|---|---|
| `scenario-failed` | `expect` の条件が成り立ちませんでした。 | `error:` の行の値と時刻を見て、ECU かシナリオを直します。 |
| `scenario-timeout` | `wait_until` の条件が、`timeout_ms` の間に成り立ちませんでした。 | 前提がそろわない原因を調べるか、`timeout_ms` を大きくします。 |
| `scenario-incomplete` | ECU の異常終了、要求した `stop_at_ms` への到達、Ctrl+C、`--timeout-ms`、停止（標準入力の `stop`、Control API の `Stop`）で、シナリオの途中で実行が終わりました。 | 一緒に表示されるエラーを直します。要求した `stop_at_ms` に達した場合は、その値を大きくするか指定を省きます。 |

結果のルールは、[scenario.md](../scenario.md) の「結果」にあります。

## 手順 5: 入力を動かしながら確認する

`ramp` は、決めた時間をかけて値を直線で動かします。`wave` は、正弦波やパルスなどの波形で値を動かします。どちらも、同じ手順に `expect` を並べて書くと、動かしている間のすべてのサンプルで条件が成り立つことを確認します。

次の内容で `my_tests/throttle_motion.yaml` を作ります。

<!-- examples/scenario_tests/my_tests/throttle_motion.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle motion
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: 1800 }
    timeout_ms: 500
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 200 } }
    expect: { Engine.engine.speed: { ge: 1800, le: 2400 } }
  - wave: { Engine.engine.throttle: { sine: { amplitude: 10, period_ms: 100 }, for_ms: 200 } }
    expect: { Engine.engine.speed: { le: 0xA28 } }
```

| 行 | すること |
|---|---|
| 7〜8 | スロットルを 200 ms かけて 80 % まで上げ、その間ずっと回転数が 1800〜2400 rpm にあることを確認します。 |
| 9〜10 | スロットルを 80 % の上下 10 % の正弦波で 200 ms 動かし、その間ずっと回転数が 2600 rpm 以下であることを確認します。 |
| 10 の `0xA28` | 2600 の 16 進の表記です。integer と enum の値は、16 進でも書けます。 |

```sh
vehicle_sil_launch run simulation.yaml --scenario my_tests/throttle_motion.yaml
```

### 確認

終了コードは 0 で、出力に次の表があります。`ramp` と `wave` の行の `expecting` の後が、動かしている間に確認した条件です。

<!-- scenario guide: run simulation.yaml --scenario my_tests/throttle_motion.yaml, the result -->
```text
scenario my_tests/throttle_motion.yaml (throttle motion): passed, 4 of 4 steps passed

line  step                                                                                                           result  at
4     set Engine.engine.throttle = 50                                                                                ok      0 ms
5     wait_until Engine.engine.speed eq 1800 (timeout 500 ms)                                                        ok      350 ms
7     ramp Engine.engine.throttle to 80 over 200 ms, expecting Engine.engine.speed ge 1800, le 2400                  ok      560 ms
9     wave Engine.engine.throttle sine amplitude 10 period 100 ms for 200 ms, expecting Engine.engine.speed le 2600  ok      760 ms
```

`ramp` と `wave` は、動かし終わるまで次の手順に進みません。動かした後の結果を確認するときは、次の手順に `expect` を書きます。その例が、手順 1 の `throttle_step.yaml` の最後の 2 つの手順と、リポジトリの `scenarios/throttle_wave.yaml`（テンプレートにはありません）です。

記録した値を入力に流すときは、CSV ファイルにして `points` から読みます。1 行目が列の名前、最初の列が時刻（ms）の CSV を、シナリオと同じディレクトリかその下に置き、ファイルと値の列（`value`）を書きます。

```yaml
  - wave: { Engine.engine.throttle: { points: { file: throttle_trace.csv, value: throttle } } }
```

その例が、リポジトリの [examples/ecu_main/scenarios/throttle_trace.yaml](../../../examples/ecu_main/scenarios/throttle_trace.yaml) です（テンプレートにはありません）。決まりは、[scenario.md](../scenario.md#点を-csv-ファイルから読む) の「点を CSV ファイルから読む」にあります。

### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `not true during the ramp (from ... to ...): at 430 ms ...` で失敗する | 動かしている間のサンプルの 1 つで、条件が成り立ちませんでした。 | 表示された時刻と値を見て、ECU か条件を直します。 |
| `ramp` の横の `expect` に `within_ms` か `hold_for_ms` を書いて、照合のエラーになる | 横の `expect` が確認する区間は、動かしている間に決まっています。 | ほかの区間で確認するときは、`expect` を次の手順にします。 |
| `wave` に、照合の警告 `scenario-wave-undersampled` が出る | 波形が、ECU のステップより細かく変化します。 | 周期を長くします。意図したものなら、その手順に `undersampled: ok` を書きます。 |
| `0x1F` を引用符で囲んで、照合のエラーになる | `"0x1F"` は文字列です。 | 引用符を外します。 |

リファレンスは次のとおりです。

| 知りたいこと | 読む所 |
|---|---|
| 波形の種類（`sine`、`square`、`pulse`、`noise` など）と書き方 | [scenario.md](../scenario.md) の「波形で動かす（`wave`）」 |
| 横の `expect` が見るサンプルの範囲 | [scenario.md](../scenario.md) の「動かしている間ずっと確認する」 |
| 16 進で書ける位置 | [scenario.md](../scenario.md) の「ファイルの形式」 |

## 手順 6: パラメーターと機種を使う

シナリオの中の値をパラメーターにすると、同じシナリオを、値を替えて実行できます。機種（`variants`）のある設定ファイルでは、シナリオを実行する機種を `only` で限定できます。

まず、機種のある設定ファイルを作ります。`simulation.yaml` をコピーして、末尾に機種を 2 つ追加します。`full` は 2 つの ECU をそのまま使い、`engine_only` は Dashboard を無効にします。

```sh
cp simulation.yaml simulation.variants.yaml
cat >> simulation.variants.yaml <<'EOF'
variants:
  full: {}
  engine_only:
    participants:
      Dashboard: { enabled: false }
EOF
```

追加した 5 行です。

<!-- examples/scenario_tests/simulation.variants.yaml: the lines added -->
```yaml
variants:
  full: {}
  engine_only:
    participants:
      Dashboard: { enabled: false }
```

次の内容で `my_tests/dashboard_speed.yaml` を作ります。

<!-- examples/scenario_tests/my_tests/dashboard_speed.yaml -->
```yaml
vehicle_sil_scenario: 2
name: dashboard speed
only: [full]
params: { throttle: 50, speed: 1800 }
steps:
  - set: { Engine.engine.throttle: "${throttle}" }
  - expect: { Dashboard.dashboard.engine_speed: { near: "${speed}", tolerance: 50 } }
    within_ms: 600
```

| 行 | 意味 |
|---|---|
| `only: [full]` | このシナリオは、機種 `full` でだけ実行します。Dashboard のない `engine_only` では実行できないためです。 |
| `params: { ... }` | パラメーターと、その既定の値です。 |
| `"${throttle}"` | その位置に、パラメーター `throttle` の値を書いたのと同じになります。`{ }` の中では引用符で囲みます。 |

機種のある設定ファイルでは、`--variant` で機種を選びます。1 つ目は既定の値で、2 つ目は `--param` で値を替えて実行します。

```sh
vehicle_sil_launch run simulation.variants.yaml --variant full --scenario my_tests/dashboard_speed.yaml
vehicle_sil_launch run simulation.variants.yaml --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400
```

### 確認

どちらも終了コードは 0 です。2 つ目の出力には、次の行と表があります。`parameters:` の行で、それぞれの値がどこから来たかがわかります。

<!-- scenario guide: run --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400, the parameters -->
```text
parameters: throttle = 30 (--param), speed = 1400 (--param)
```

<!-- scenario guide: run --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400, the result -->
```text
line  step                                                                              result  at
6     set Engine.engine.throttle = 30                                                   ok      0 ms
7     expect Dashboard.dashboard.engine_speed near 1400 (tolerance 50) (within 600 ms)  ok      305 ms
```

機種 `engine_only` を選ぶと、何も起動せずに終了コード 1 で終わり、次のエラーが表示されます。

```sh
vehicle_sil_launch run simulation.variants.yaml --variant engine_only --scenario my_tests/dashboard_speed.yaml
```

<!-- scenario guide: run --variant engine_only --scenario my_tests/dashboard_speed.yaml, the error -->
```text
error: my_tests/dashboard_speed.yaml:3: the scenario is only for the variant full (its only), not for engine_only: run it with --variant full, or add engine_only to only [scenario-variant]
```

### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `the file defines variants ...: give --variant <name>`（終了コード 4） | 機種のある設定ファイルに、`--variant` を付けていません。 | 表示された機種の名前の 1 つを `--variant` に書きます。 |
| `--param x=1: the scenario has no parameter x`（終了コード 4） | シナリオにない名前のパラメーターを渡しています。 | 名前を直します。 |
| `only` のあるシナリオを `simulation.yaml` で実行して、エラーになる | 機種のない設定ファイルには、`only` のあるシナリオを使えません。 | 機種のある設定ファイルで実行します。 |

パラメーターの値は、設定ファイルの `params` と、機種ごとの `params` にも書けます。機種によって実行ファイルや変数の名前が違うときの書き方も含めて、リファレンスは次のとおりです。

| 知りたいこと | 読む所 |
|---|---|
| `${name}` を書ける位置と、値が決まる順 | [scenario.md](../scenario.md) の「パラメーター（`params`、`${name}`）」 |
| その機種にない変数を使う手順の扱い | [scenario.md](../scenario.md) の「ない変数を使う手順のスキップ」 |
| 設定ファイルの `variants` の書き方 | [simulation-config.md](../simulation-config.md) の「機種（`variants`、`--variant`）」 |

## 手順 7: シナリオをまとめて実行する

`test` は、設定ファイルの機種ごとに、ディレクトリのシナリオを 1 つずつ実行して、全部の結果を 1 つの表にします。

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/
```

### 確認

標準出力は次のとおりで、終了コードは 0 です。

<!-- scenario guide: test simulation.variants.yaml my_tests/ -->
```text
variant      scenario                       result
full         my_tests/dashboard_speed.yaml  passed
full         my_tests/response_time.yaml    passed
full         my_tests/throttle_motion.yaml  passed
full         my_tests/throttle_up.yaml      passed
engine_only  my_tests/dashboard_speed.yaml  skipped  the scenario is only for full (its only)
engine_only  my_tests/response_time.yaml    passed   1 warning
engine_only  my_tests/throttle_motion.yaml  passed   1 warning
engine_only  my_tests/throttle_up.yaml      passed   1 warning

passed: 8 runs, 7 passed, 0 failed, 1 skipped
```

| 表の部分 | 読み方 |
|---|---|
| 行の順 | 機種は設定ファイルに書いた順で、シナリオはファイルの名前の順です。 |
| `skipped` | シナリオの `only` にその機種がないので、実行していません。失敗にはなりません。 |
| `1 warning` | 設定ファイルへの警告です。`engine_only` では、`J1939_CAN` に参加する ECU が Engine だけになるためです（`single-participant`）。 |

失敗する組があると、終了コードは 1 になります。パラメーターの `speed` を、達しない値に替えて確認します。

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/ --param speed=3000
```

<!-- scenario guide: test simulation.variants.yaml my_tests/ --param speed=3000 -->
```text
variant      scenario                       result
full         my_tests/dashboard_speed.yaml  FAILED   line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (wit...
full         my_tests/response_time.yaml    passed
full         my_tests/throttle_motion.yaml  passed
full         my_tests/throttle_up.yaml      passed
engine_only  my_tests/dashboard_speed.yaml  skipped  the scenario is only for full (its only)
engine_only  my_tests/response_time.yaml    passed   1 warning
engine_only  my_tests/throttle_motion.yaml  passed   1 warning
engine_only  my_tests/throttle_up.yaml      passed   1 warning

full my_tests/dashboard_speed.yaml: line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (within 600 ms): not true at any time within 600 ms (from 0 ms to 600 ms): at the end Dashboard.dashboard.engine_speed near 3000 (tolerance 50), but it was 1800 (its sample of 600 ms)
to see a failed run in full, run it alone: vehicle_sil_launch run simulation.variants.yaml --speed max --variant full --scenario my_tests/dashboard_speed.yaml --param speed=3000

FAILED: 8 runs, 6 passed, 1 failed, 1 skipped
```

失敗した組があっても、残りの組は実行されます。`to see a failed run in full` の行のコマンドで、失敗した 1 組だけを、`test` と同じ条件（`--speed max`: 最速）で実行し直せます。外部接続がある `realtime` の実行では、省略時の速さは 1 です。`--request` で `speed` を指定した場合、再実行のコマンドは同じ要求ファイルを使います（[外につながる実行の時間](../simulation-connect.md#外につながる実行の時間--time-policy)）。

| したいこと | 書き方 |
|---|---|
| 1 つの機種だけを実行する | `--variant full` を付けます。 |
| ファイルを選んで実行する | 設定ファイルの後ろに、ファイルを並べます。 |
| 最初の失敗で止める | `--fail-fast` を付けます。 |
| 機種のない設定ファイルで実行する | `test simulation.yaml scenarios/` のように、同じ書き方です（省略時は `<config_dir>/scenarios`）。 |

`test <config> <dir>` が拾うのは `<dir>` 直下の `.yaml`・`.yml`・`.json` ファイルだけです（サブディレクトリへ再帰しないため、`templates/` などは除外され、下位フォルダのファイルは直接指定します）。`test` の詳細なルールは、[simulation-run.md](../simulation-run.md) の「シナリオをまとめて実行する（`vehicle_sil_launch test`）」にあります。

## 手順 8: CI で実行する

合否は終了コードで判定します。`check`、`run`、`test` で共通です。

| 終了コード | 意味 |
|---|---|
| 0 | 成功しました。 |
| 1 | 手順が失敗したか、照合でエラーが見つかりました。`--strict` を付けたときは、警告でも 1 です。 |
| 3 | 設定ファイルを読めません。 |
| 4 | 引数が正しくありません。 |
| 5 | `run` だけ: `stop` コマンドで、シナリオが終わる前に止めました。シナリオの判定はありません（[simulation-run.md](../simulation-run.md#終了コード) の「終了コード」）。 |
| 130 | Ctrl+C などで中断されました。 |

失敗の内容をプログラムで読むときは、`--json` を付けます。結果が、1 つの JSON として標準出力に書かれます。

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/ --param speed=3000 --json > result.json
```

### 確認

終了コードは 1 です。`result.json` の先頭に全体の結果があり、`runs` に、機種とシナリオの組ごとの結果が並びます。次は、そのうち全体の結果と最初の 1 組を抜き出したものです。

<!-- scenario guide: test --json, an excerpt -->
```json
{
  "vehicle_sil_test": 2,
  "file": "simulation.variants.yaml",
  "result": "failed",
  "passed": 6,
  "failed": 1,
  "skipped": 1,
  "runs": [
    {
      "variant": "full",
      "scenario": "my_tests/dashboard_speed.yaml",
      "result": "failed",
      "reason": "line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (within 600 ms): not true at any time within 600 ms (from 0 ms to 600 ms): at the end Dashboard.dashboard.engine_speed near 3000 (tolerance 50), but it was 1800 (its sample of 600 ms)"
    }
  ]
}
```

各組の `run` には、その組を `run --json` で実行したときと同じ JSON が入っています。その中の `scenario.steps[]` に、手順ごとの `line`、`status`、`code`、`message` があります。その中の `check` には、参加者（変数を含む）と通信路は入りません。機種ごとに、どの組でも同じ内容だからです。これらは `vehicle_sil_launch check simulation.variants.yaml --variant full --json` で得られます。

CI では、次の引数も使います。

| 引数 | 使う場面 |
|---|---|
| `--timeout-ms <ms>` | 実時間の上限を付けます。ステップの中で止まった ECU がいると仮想時間が進まず、実行が終わらないためです。`test` では 1 組ごとの上限です。 |
| `--strict` | 警告も失敗にします。 |
| `--log-dir <dir>` | `run` で、ECU ごとの出力をファイルに残します。 |
| `serve [--once]` | 経過を 1 行に 1 つの NDJSON イベント（`vehicle_sil_events: 4`）で書きます。手順が始まったときと結果が決まったときに、イベント `scenario_step` が出力されます。 |

### タイムラインの記録（`--timeline`）

`--timeline <file>` を付けると、タイムラインビューアー（`timeline.html`）向けの仮想時刻 JSON を記録できます。シナリオが参照する変数以外のデータも記録したいときは、`--record*` オプションを追加します。

| オプション | 記録されるもの | 必要になる場面 |
|---|---|---|
| `--timeline <file>` のみ（`--scenario` 付き） | シナリオの手順、入力の線 `lines[]`、シナリオの指摘 `findings[]`、およびシナリオが読み書きする変数だけの `series[]`（`written` + `sampled`） | 標準のシナリオのグラフ表示や失敗調査 |
| `--record <participant>.<var>`（複数回指定可） | 指定した変数の `series[]`（`sampled`）を追加 | シナリオが参照しない ECU 変数を確認したいとき（または `--scenario` なしの手動実行） |
| `--record-events` | `events[]` を追加: 仮想時刻付きの `Ecu::log()` / `control::Agent::log()` イベント（J1939 アドレス獲得や `ecu.connected` イベントを含む） | 仮想時間軸で ECU のログを突き合わせたいとき |
| `--record-can` | `can_frames[]` を追加: すべての `can` ネットワークの仮想時刻付き CAN フレーム | J1939 や生の CAN バスのフレームを確認したいとき |

形式の詳細、上限、手動実行での使い方は、[timeline.md](../timeline.md)にあります。

| 知りたいこと | 読む所 |
|---|---|
| `run --json` の `scenario` のキー | [scenario.md](../scenario.md) の「出力」 |
| 引数と終了コードの全部 | [simulation-config.md](../simulation-config.md) の「引数と終了コード」 |
| `serve [--once]` のイベント | [simulation-events.md](../simulation-events.md) |

## ECU をバスから切断する

どの ECU にもある入力 `ecu.connected` に `false` を書くと、その ECU は動いたまま、すべてのバスから切断されます。`true` を書くと戻ります。通信の相手がいなくなったことを、ほかの ECU が検出するかをテストできます。

`scenarios/engine_disconnect.yaml` の、コメントを除いた内容です。300 ms に Engine を切断し、Dashboard の `dashboard.engine_lost` が 400 ms のうちに true になることを確認します。続けて Engine を戻し、200 ms のうちに false に戻ることを確認します。

<!-- examples/ecu_main/scenarios/engine_disconnect.yaml -->
```yaml
vehicle_sil_scenario: 2
name: engine disconnect
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Engine.ecu.connected: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/engine_disconnect.yaml
```

### 確認

終了コードは 0 で、出力に次の表があります。

<!-- scenario guide: run simulation.yaml --scenario scenarios/engine_disconnect.yaml, the result -->
```text
scenario scenarios/engine_disconnect.yaml (engine disconnect): passed, 4 of 4 steps passed

line  step                                                             result  at
9     set Engine.ecu.connected = false                                 ok      300 ms
11    expect Dashboard.dashboard.engine_lost eq true (within 400 ms)   ok      505 ms
13    set Engine.ecu.connected = true                                  ok      520 ms
14    expect Dashboard.dashboard.engine_lost eq false (within 200 ms)  ok      605 ms
```

`line` は、コメントを含むファイルの行番号です。

検出しているのは Dashboard の ECU のコードで、シナリオはその出力を読むだけです。この例の Dashboard は、回転数を 300 ms 受信しなければ `engine_lost` を true にします。`within_ms` は、検出に許容する遅れに合わせて決めます。

| 知りたいこと | 読む所 |
|---|---|
| 切断している間に ECU の中で動き続けるもの | [internals/execution.md](../../internals/execution.md#disconnecting-from-the-bus-ecuconnected) の「Disconnecting from the bus (`ecu.connected`)」 |
| 切断したときと戻したときの J1939 の動作 | [j1939-guide.md](../j1939-guide.md) の「ECU をバスから切断する（`ecu.connected`）」 |

### `ecu.connected` と `LocalBench` の故障注入の使い分け

`ecu.connected` はシナリオテスト、Control API、複数プロセスの SIL Kit 実行向けです。フレーム単位の CAN 故障注入や生フレーム／イベントの注入が必要な場合は、`Simulation()`（`LocalBench`）と `vehicle_sil::testkit::faults` を使った C++ テストを書きます。

| 故障注入の手段 | シナリオ / SIL Kit で使えるか | 制御できる内容 |
|---|---|---|
| `ecu.connected`（bool 変数） | はい（シナリオ、Control API、GUI、複数プロセス SIL Kit、`LocalBench`） | ECU のステップを動かしたまま、その ECU の全 CAN・LIN・Ethernet バスを一括で切断・再接続します。 |
| `LocalBench` + `vehicle_sil::testkit::faults` | いいえ（同一プロセス内の `Simulation()` / `LocalBench` C++ テスト専用） | エンドポイント単位の方向別通信断（`endpoint().add_outage()`）、フレーム単位の欠落・複製・遅延・送信失敗（`endpoint().set_fault_injector()` と `can::FaultAction`）、生フレーム注入（`inject()`）、ポート異常イベント注入（`endpoint().inject_event()`）。 |

[j1939-guide.md](../j1939-guide.md) の「ECU をテストする」と [examples/fault_injection/main.cpp](../../../examples/fault_injection/main.cpp) を参照してください。

### 負例セルフチェック: CAN 途絶で正しく FAIL する確認

送信側の変数しか確認していなかったり、受信側のタイムアウト窓より前に終わっていたりすると、通信が断たれていても合格してしまいます。クロス ECU シナリオ（例: `throttle_step.yaml`）の先頭 `at_ms: 0` に `Engine.ecu.connected: false` を注入し、`Dashboard.dashboard.engine_speed` が到達せず **exit `1` で失敗する**ことを確かめます。

```yaml
# 負例チェック: t = 0 で Engine.ecu.connected: false を注入（必ず exit 1 で FAIL すべき）
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50, Engine.ecu.connected: false }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

## ECU を停止・再起動する

ケーブル抜線ではなく、ECU の電源断・再起動（プロセス停止と新世代としての再起動）をテストするときは、`stop` と `start` を使います。実機で再現したい事象に合わせて、プロセス停止・再起動（`stop` / `start`）とバス遮断（`ecu.connected`、`ecu.bus.<net>.*`、`faults:`）を使い分けます。

| 手段 | プロセスと内部状態 | 停止・遮断中の変数アクセス | 主な用途 |
|---|---|---|---|
| `stop` / `start` | ECU プロセスを停止し、初期状態を持つ新しい世代として再起動します（例: `Engine.engine.throttle` は `20`、`Engine.engine.speed` は `1200` に戻る）。 | 停止中の ECU 変数への直接の読み書きはすべて拒否されます（`[scenario-peer]`）。 | 電源オフ／オン、リセット、再起動後の初期化・復旧テスト。 |
| `ecu.connected: false` / `ecu.bus.<net>.*: false` / `faults:` | ECU プロセスは内部状態と Control リンクを保ったまま動き続け、バス通信だけを止めます。 | その ECU 自身の変数は引き続き報告されます。受信側の途絶検出信号（`engine_lost: true`）を確認します。 | バス抜線、ハーネス断線、RX/TX 片方向遮断のテスト。 |

[examples/ecu_main/scenarios/engine_restart.yaml](../../../examples/ecu_main/scenarios/engine_restart.yaml) の、コメントを除いた内容です。スロットルを 60 % にして定常回転を確認した後、`Engine` を停止して `Dashboard` が途絶を検出することを確認し、`Engine` を新世代として再起動して初期状態（`throttle: 20`、`speed: 1200`）と再操作後の復旧を確かめます。

<!-- examples/ecu_main/scenarios/engine_restart.yaml -->
```yaml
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

照合して実行します。

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/engine_restart.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/engine_restart.yaml
```

### 停止・再起動の確認

`check` は 8 手順を静的に照合し、終了コード 0 で終わります。

<!-- scenario guide: check simulation.yaml --scenario scenarios/engine_restart.yaml, the end -->
```text
scenario scenarios/engine_restart.yaml (engine stop and restart): 8 steps

passed: 0 errors, 0 warnings, 0 notes
```

`run` の終了コードは 0 です。プロセスの終了と再起動は OS の実ライフサイクル遷移を伴うため、`stop` / `start` を含むシナリオは厳密な実行間仮想時間決定性の保証対象外です。`stop` 以降の `at` 時刻は実行ごとに前後しますが、手順順、再起動後の初期値確認（`throttle eq 20; speed eq 1200`）、`passed, 8 of 8 steps passed`、および通信量表の `not counted: restarted` は一貫して出力されます。

```text
scenario scenarios/engine_restart.yaml (engine stop and restart): passed, 8 of 8 steps passed

line  step                                                                                                                    result  at
9     set Engine.engine.throttle = 60                                                                                         ok      100 ms
11    expect Engine.engine.speed eq 2000; Dashboard.dashboard.engine_speed eq 2000; Dashboard.dashboard.engine_lost eq false  ok      1000 ms
16    stop Engine                                                                                                             ok      7625 ms
18    expect Dashboard.dashboard.engine_lost eq true (within 1200 ms)                                                         ok      7630 ms
20    start Engine                                                                                                            ok      13455 ms
22    expect Engine.engine.throttle eq 20; Engine.engine.speed eq 1200 (within 1400 ms)                                       ok      13460 ms
24    set Engine.engine.throttle = 80                                                                                         ok      13520 ms
26    expect Engine.engine.speed eq 2400; Dashboard.dashboard.engine_lost eq false; Dashboard.dashboard.engine_speed eq 2400  ok      14220 ms
```

`stop` と `start` の主な規則は次のとおりです。

- どちらもリテラルの ECU 名だけを受け取り（`${param}` 置換は不可）、待つ手順として振る舞います。後続の手順には `at_ms` ではなく `after_ms`（または時刻省略）を使います。
- `start` 後の条件は新しい世代のサンプルだけで判定されます。停止前のキャッシュ値や `dither` の重ね合わせは引き継がれません。初期状態の確認の後に**新しい刺激**（例: `throttle: 80`）を与え、送信側・受信側双方の変化で TX/RX の回復を確認します。
- `--speed max` では `stop: Engine` 完了時点で `Dashboard.dashboard.engine_lost` が既に `true` になっている場合があります。`{ transition: rising }` ではなく `expect: { Dashboard.dashboard.engine_lost: true } within_ms:` を使います。
- `start` 直後に特定状態への到達を待ってから条件付き `set`（`if:`）を行いたい場合は、ECU 周期依存の固定 `after_ms` ではなく `wait_until` または `expect ... within_ms:` で意図を記述します。
- `stop`/`start` は自動ポート割り当てを前提とし、既存稼働 ECU が `--autonomous-late-join` 下で仮想時間を進めます。
- 待機 ECU（`enabled: false`）や対象範囲の制限は、[scenario.md](../scenario.md#ecu-の個別起動と停止startstop) の「ECU の個別起動と停止（`start`、`stop`）」を参照してください。

### 失敗の例: 停止中の ECU にアクセスする

`stop: Engine` から `start: Engine` の間は、`Engine.*` の変数を読み書きできません。`stopped_access.yaml` を照合してみます。

<!-- scenario guide: stopped_access.yaml -->
```yaml
vehicle_sil_scenario: 2
name: stopped access
steps:
  - at_ms: 100
    stop: Engine
  - expect: { Engine.engine.speed: 0 }
    within_ms: 200
  - after_ms: 100
    start: Engine
```

```sh
vehicle_sil_launch check simulation.yaml --scenario stopped_access.yaml
```

`check` はシミュレーションを起動せず、終了コード 1 で直ちに拒否します。

<!-- scenario guide: check simulation.yaml --scenario stopped_access.yaml, the end -->
```text
error: stopped_access.yaml:6: cannot access Engine.engine.speed while its ECU is stopped [scenario-peer]

failed: 1 error, 0 warnings, 0 notes
```

直すには、`Engine` 停止中は稼働中の相手側（`Dashboard.dashboard.engine_lost: true` など）を監視し、`Engine.*` の読み書きは `start: Engine` の後ろに置きます。

## 手順を繰り返す

同じ相対時間の手順列を固定回数だけ繰り返すときは、YAML ブロックを複製する代わりに `repeat` を使います。`repeat` はシナリオ読込時に事前展開されるため、仮想時刻・合否・失敗時の挙動は手書きで並べた場合と完全に一致します。

> [!NOTE]
> `repeat` は `v0.16.0-rc.1` より後に追加されました。古いバイナリを使う場合は、先に「[補足](#補足)」の手順で対応を確認してください。

[examples/ecu_main/scenarios/throttle_repeat.yaml](../../../examples/ecu_main/scenarios/throttle_repeat.yaml) の、コメントを除いた内容です。`Engine.engine.throttle` の 50 % 入力と 0 % 戻しを 3 回繰り返し、各サイクルで回転数の上昇と低下を確認します。

<!-- examples/ecu_main/scenarios/throttle_repeat.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle repeat
steps:
  - name: throttle pulse cycle
    at_ms: 0
    repeat: 3
    steps:
      - set: { Engine.engine.throttle: 50 }
      - wait_until: { Engine.engine.speed: { ge: 1700 } }
        timeout_ms: 500
      - set: { Engine.engine.throttle: 0 }
      - expect: { Engine.engine.speed: { le: 1000 } }
        within_ms: 200
```

照合して実行します。

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_repeat.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_repeat.yaml
```

### 繰り返しの確認

`check` は展開後の `12 steps`（3 サイクル × 4 手順）を終了コード 0 で報告し、`run` も終了コード 0 で成功します。

<!-- scenario guide: run simulation.yaml --scenario scenarios/throttle_repeat.yaml, the result -->
```text
scenario scenarios/throttle_repeat.yaml (throttle repeat): passed, 12 of 12 steps passed

line  step                                                     result  at
11    set Engine.engine.throttle = 50                          ok      0 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      330 ms
14    set Engine.engine.throttle = 0                           ok      340 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      470 ms
11    set Engine.engine.throttle = 50                          ok      480 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      610 ms
14    set Engine.engine.throttle = 0                           ok      620 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      750 ms
11    set Engine.engine.throttle = 50                          ok      760 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      890 ms
14    set Engine.engine.throttle = 0                           ok      900 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      1030 ms
```

`repeat` の主な規則は次のとおりです。

- **`repeat` の中は相対時間だけ**: `repeat` 内部のどこにも絶対時刻 `at_ms` は書けません（`[scenario-time]`）。外側の `repeat` 手順には任意の `at_ms` / `after_ms` を書けます（1 周目の先頭だけに適用）。内側の `steps:` では `after_ms`、`after_steps`、または時刻省略（`after_ms: 0`）を使います。
- **固定の正整数と展開上限**: `repeat` は 1 以上の整数（または正整数に解決される `"${param}"`）です。`repeat` と `template` は最大入れ子深さ 16・合計展開手順数 10,000 の上限を共有します。詳細は [scenario.md](../scenario.md#手順の反復repeat) の「手順の反復（`repeat`）」を参照してください。

### 失敗の例: `repeat` の途中の手順が失敗する

`repeat` の展開手順が途中で失敗すると、その展開手順で実行を止め、残りのサイクルはすべて `not run` になります。`within_ms: 200` を `within_ms: 80` に厳しくしたコピーを実行します。

```sh
sed 's/within_ms: 200/within_ms: 80/' scenarios/throttle_repeat.yaml > repeat_fail.yaml
vehicle_sil_launch run simulation.yaml --scenario repeat_fail.yaml
```

終了コードは 1 で、`run:` の行から後は次のとおりです。

<!-- scenario guide: run simulation.yaml --scenario repeat_fail.yaml, from the line run: -->
```text
run: the simulation ran until the scenario was over (425 ms) and ended

scenario repeat_fail.yaml (throttle repeat): FAILED, 3 of 12 steps passed

line  step                                                     result   at
11    set Engine.engine.throttle = 50                          ok       0 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok       330 ms
14    set Engine.engine.throttle = 0                           ok       340 ms
15    expect Engine.engine.speed le 1000 (within 80 ms)        FAILED   420 ms
11    set Engine.engine.throttle = 50                          not run  -
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  not run  -
14    set Engine.engine.throttle = 0                           not run  -
15    expect Engine.engine.speed le 1000 (within 80 ms)        not run  -
11    set Engine.engine.throttle = 50                          not run  -
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  not run  -
14    set Engine.engine.throttle = 0                           not run  -
15    expect Engine.engine.speed le 1000 (within 80 ms)        not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 425 ms)

network    participant  sent  received
J1939_CAN  Engine          6         0
J1939_CAN  Dashboard       0         6

error: repeat_fail.yaml:15: expect Engine.engine.speed le 1000 (within 80 ms): not true at any time within 80 ms (from 340 ms to 420 ms): at the end Engine.engine.speed le 1000, but it was 1250 (its sample of 420 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

失敗の読み方: 1 周目の 4 行目（`line 15`）が `420 ms` で失敗しています。`Engine.engine.speed le 1000` に対し、観測値が `1250` rpm（`its sample of 420 ms`）だったためで、2 周目・3 周目（残り 8 手順）は `not run` のまま終了します。

## 条件付きで書き込む（`set` の `if:`）

実行中の ECU 変数がすでに条件を満たしているときだけ値を書き込みたい場合は、`set` 手順に任意の `if:` ガードを付けます。

> [!NOTE]
> `set` の `if:` は `v0.16.0-rc.1` より後に追加されました。先に「[補足](#補足)」の手順で対象バイナリの対応を確認してください。

次の内容で `conditional_set.yaml` を作ります。`100 ms` 時点では `Engine.engine.speed` がまだ `1700` rpm 未満のため条件は偽となり（書き込まれずスロットルは `50` % のまま）、`500 ms` 時点では `1800` rpm に達しているため条件が真となってスロットルを `10` % に下げます。

<!-- scenario guide: conditional_set.yaml -->
```yaml
vehicle_sil_scenario: 2
name: conditional throttle guard
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 100
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 10 }
  - at_ms: 500
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 10 }
  - after_ms: 500
    expect: { Engine.engine.speed: 1000 }
```

```sh
vehicle_sil_launch check simulation.yaml --scenario conditional_set.yaml
vehicle_sil_launch run simulation.yaml --scenario conditional_set.yaml
```

### 条件付き書き込みの確認

どちらも終了コードは 0 です。結果表は両方の条件付き `set` を `ok` と記録し、6 行目が偽だった理由（送信境界 `95 ms` より厳密に前の最新サンプル `90 ms` で `500` rpm だったこと）を表の直下に表示します。

<!-- scenario guide: run simulation.yaml --scenario conditional_set.yaml, the result -->
```text
scenario conditional_set.yaml (conditional throttle guard): passed, 4 of 4 steps passed

line  step                                                            result  at
4     set Engine.engine.throttle = 50                                 ok      0 ms
6     set Engine.engine.throttle = 10 if Engine.engine.speed ge 1700  ok      100 ms
9     set Engine.engine.throttle = 10 if Engine.engine.speed ge 1700  ok      500 ms
12    expect Engine.engine.speed eq 1000                              ok      1000 ms
line 6 condition false (boundary 95 ms): condition not met: Engine.engine.speed was 500 at 90 ms (expected Engine.engine.speed ge 1700)
```

`set` の `if:` の主な規則は次のとおりです。

- **`set` 専用（`else:` なし）**: `if:` は `set` 手順（`template`・`repeat`・`parallel` 枝内の `set` を含む）にだけ書けます。`template` 呼出しや `set` 以外の動作（`expect`、`wait_until`、`ramp`、`wave`、`repeat`、`parallel`、`start`、`stop`）への付与、および `if:` 内での `any:`・`transition:` は `check` で拒否されます。
- **厳密 `< P` 読取境界と `at_ms > 0`**: `if:` は送信境界 `P` より厳密に前の最新サンプルを 1 回だけ読むため、`at_ms: 0` は拒否されます。
- **欠測・未観測は fail-closed**: 未観測変数、`every_step` サンプル欠落、切断・停止中 ECU、再起動直後の未観測は偽扱いにならず失敗します。
- **偽のときの挙動**: 書き込みを送らず、予定長（0 ms）を維持し、入力の基準値も更新しません（後続の `from` / `around` なし `ramp`・`wave` は前の基準値を引き継ぎます）。詳細は [scenario.md](../scenario.md#条件付き-setif) の「条件付き `set`（`if`）」を参照してください。

### 失敗の例: 時刻 0 ms に `if:` を書く

`at_ms: 0` に `if:` を置いた `conditional_set_at0.yaml` を照合してみます。

<!-- scenario guide: conditional_set_at0.yaml -->
```yaml
vehicle_sil_scenario: 2
name: conditional at zero
steps:
  - at_ms: 0
    if: { Engine.engine.speed: { ge: 1000 } }
    set: { Engine.engine.throttle: 10 }
```

```sh
vehicle_sil_launch check simulation.yaml --scenario conditional_set_at0.yaml
```

`check` はシミュレーションを起動せず、終了コード 1 で拒否します。

<!-- scenario guide: check simulation.yaml --scenario conditional_set_at0.yaml, the end -->
```text
error: conditional_set_at0.yaml:5:9: if cannot be used at virtual time 0 ms: no earlier ECU sample exists before time 0; move the conditional set to a later time (at_ms or after_ms > 0) [scenario-time]

failed: 1 error, 0 warnings, 0 notes
```

## 直前 1 標本からの変化を検出する（`transition:`）

同じ実 ECU の連続する 2 標本（途中に欠落のない `prev` と `curr`）の変化を検出するときは、単独の `expect` または `wait_until` に `{ transition: changed | rising | falling }` を書きます。

> [!NOTE]
> `transition:` は `v0.16.0-rc.1` より後に追加されました。先に「[補足](#補足)」の手順で対象バイナリの対応を確認してください。

[examples/ecu_main/scenarios/edge_transitions.yaml](../../../examples/ecu_main/scenarios/edge_transitions.yaml) の、コメントを除いた内容です。`Engine` をバスから切断して `Dashboard.dashboard.engine_lost` の立ち上がり（`rising`）を待ち、再接続後に立ち下がり（`falling`）を確認し、スロットル変更後に `Dashboard.dashboard.engine_speed` の変化（`changed`）を待ちます。

<!-- examples/ecu_main/scenarios/edge_transitions.yaml -->
```yaml
vehicle_sil_scenario: 2
name: edge transitions
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - wait_until:
      Dashboard.dashboard.engine_lost: { transition: rising }
    timeout_ms: 450
  - set: { Engine.ecu.connected: true }
  - expect:
      Dashboard.dashboard.engine_lost: { transition: falling }
    within_ms: 250
  - set: { Engine.engine.throttle: 60 }
  - wait_until:
      Dashboard.dashboard.engine_speed: { transition: changed }
    timeout_ms: 300
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/edge_transitions.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/edge_transitions.yaml
```

### 変化検出の確認

どちらも終了コードは 0 で、`run` は 6 手順すべての成功を報告します。

<!-- scenario guide: run simulation.yaml --scenario scenarios/edge_transitions.yaml, the result -->
```text
scenario scenarios/edge_transitions.yaml (edge transitions): passed, 6 of 6 steps passed

line  step                                                                             result  at
7     set Engine.ecu.connected = false                                                 ok      300 ms
9     wait_until Dashboard.dashboard.engine_lost transition rising (timeout 450 ms)    ok      505 ms
12    set Engine.ecu.connected = true                                                  ok      520 ms
13    expect Dashboard.dashboard.engine_lost transition falling (within 250 ms)        ok      605 ms
16    set Engine.engine.throttle = 60                                                  ok      620 ms
17    wait_until Dashboard.dashboard.engine_speed transition changed (timeout 300 ms)  ok      705 ms
```

`transition:` の主な規則は次のとおりです。

- **型と演算子**: `rising`（`false -> true`）と `falling`（`true -> false`）は `bool` 変数限定、`changed` は実 ECU 変数の有限値どうしの厳密不一致（`curr != prev`）を検査します。`unchanged` は提供していません。一定期間の安定を確認するときは、値比較（`eq` / `near`）と `hold_for_ms` を使います。
- **厳密な適用範囲**: 既定の `samples: every_step`、かつ単独の `expect` / `wait_until` に実 ECU 変数を 1 つだけ書く必要があります（`ecu.connected` などの組み込み変数、`--derived` 変数、`hold_for_ms`、`ramp` / `wave` の横の `expect`、`any:`、`if:` は不可）。
- **点 `expect` 対 `within_ms` / `wait_until`**: 点 `expect` はその ECU ステップ時刻ちょうどに新標本が届き、かつ直前標本が存在する必要があります。特定の 1 ステップでの変化を厳密に検査する場合以外は `within_ms` または `wait_until` を使います。詳細は [scenario.md](../scenario.md#条件) の「条件」を参照してください。

### 失敗の例: 型不一致と直前標本なし

まず `transition_fail.yaml` は、整数変数 `Engine.engine.speed` に `rising` を指定しています。

<!-- scenario guide: transition_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: transition type mismatch
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until:
      Engine.engine.speed: { transition: rising }
    timeout_ms: 500
```

```sh
vehicle_sil_launch check simulation.yaml --scenario transition_fail.yaml
```

`check` は終了コード 1 で拒否します。

<!-- scenario guide: check simulation.yaml --scenario transition_fail.yaml, the end -->
```text
error: transition_fail.yaml:7:42: transition 'rising' requires a bool variable, and Engine.engine.speed is integer: use 'changed' or a value comparison [scenario-value]

failed: 1 error, 0 warnings, 0 notes
```

次に `transition_point_fail.yaml` は、直前標本がまだ存在しない `at_ms: 0` で点 `expect` の遷移を検査しています。

<!-- scenario guide: transition_point_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: transition point miss
steps:
  - at_ms: 0
    expect:
      Dashboard.dashboard.engine_lost: { transition: rising }
```

```sh
vehicle_sil_launch run simulation.yaml --scenario transition_point_fail.yaml
```

`run` は `0 ms` で直ちに失敗（終了コード 1）し、直前標本がないことを報告します。

<!-- scenario guide: run simulation.yaml --scenario transition_point_fail.yaml, the error -->
```text
error: transition_point_fail.yaml:4: expect Dashboard.dashboard.engine_lost transition rising: not true at 0 ms: Dashboard.dashboard.engine_lost transition rising, but there was no prior sample yet (first sample was false at 0 ms) [scenario-failed]
```

## いずれかの条件に一致させる（単層 `any:`）

単独の `expect` または `wait_until` で複数の単一比較のうち **少なくとも 1 つ** が成り立てば合格としたいとき（不感帯の外側にあることの確認や、2 台の ECU のどちらかが閾値に達する待ちなど）は、単層の `any:` を使います。

> [!NOTE]
> `any:` は `v0.16.0-rc.1` より後に追加されました。先に「[補足](#補足)」の手順で対象バイナリの対応を確認してください。

[examples/ecu_main/scenarios/speed_bounds_any.yaml](../../../examples/ecu_main/scenarios/speed_bounds_any.yaml) の、コメントを除いた内容です。`Engine` または `Dashboard` の回転数が `1700` rpm 以上になるのを待ち、`[1000, 1700]` の外側を `100 ms` 維持したあと、スロットルを下げて `le 1000`（または `ge 2500`）を確認します。

<!-- examples/ecu_main/scenarios/speed_bounds_any.yaml -->
```yaml
vehicle_sil_scenario: 2
name: speed bounds any
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until:
      any:
        - Engine.engine.speed: { ge: 1700 }
        - Dashboard.dashboard.engine_speed: { ge: 1700 }
    timeout_ms: 500
  - after_ms: 50
    expect:
      any:
        - Engine.engine.speed: { lt: 1000 }
        - Engine.engine.speed: { gt: 1700 }
    hold_for_ms: 100
  - ramp: { Engine.engine.throttle: { to: 0, over_ms: 200 } }
  - expect:
      any:
        - Engine.engine.speed: { le: 1000 }
        - Engine.engine.speed: { ge: 2500 }
    within_ms: 200
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/speed_bounds_any.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/speed_bounds_any.yaml
```

### 単層 `any:` の確認

どちらも終了コードは 0 で、`run` は次の表を出力します。

<!-- scenario guide: run simulation.yaml --scenario scenarios/speed_bounds_any.yaml, the result -->
```text
scenario scenarios/speed_bounds_any.yaml (speed bounds any): passed, 5 of 5 steps passed

line  step                                                                                                      result  at
9     set Engine.engine.throttle = 50                                                                           ok      0 ms
11    wait_until any(Engine.engine.speed ge 1700 or Dashboard.dashboard.engine_speed ge 1700) (timeout 500 ms)  ok      330 ms
16    expect any(Engine.engine.speed lt 1000 or Engine.engine.speed gt 1700) (for 100 ms)                       ok      490 ms
22    ramp Engine.engine.throttle to 0 over 200 ms                                                              ok      690 ms
23    expect any(Engine.engine.speed le 1000 or Engine.engine.speed ge 2500) (within 200 ms)                    ok      690 ms
```

`any:` の主な規則は次のとおりです。

- **単層・各枝 1 変数 1 比較**: `any:` は単独の `expect:` / `wait_until:` の唯一のキーとして書き、空でないリストの各要素に 1 変数・1 比較だけを書きます。入れ子の `any:` / `all:` / `not:`、兄弟キーとの混在、1 要素内の複数演算子（`{ ge: 10, le: 20 }`）、`transition:`、`availability:`、`{ variable: ... }`、`if:`、`ramp` / `wave` の横の `expect`、`samples: as_sent` は `check` で拒否されます。
- **全枝が健全に観測されていること**: 真の枝が 1 つあっても、別の枝の切断・停止中 ECU、`every_step` 欠測、`NaN`/`Inf`、無効な `--derived` 値を隠すことは**ありません**。詳細は [scenario.md](../scenario.md#条件) の「条件」を参照してください。

### 失敗の例: `any:` のすべての枝が偽になる

`500 ms` 時点で回転数が `1800` rpm（`< 1000` でも `> 2000` でもない）になる `any_fail.yaml` を作ります。

<!-- scenario guide: any_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: speed bounds any failure
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 500
    expect:
      any:
        - Engine.engine.speed: { lt: 1000 }
        - Engine.engine.speed: { gt: 2000 }
```

```sh
vehicle_sil_launch run simulation.yaml --scenario any_fail.yaml
```

終了コードは 1 で、`error:` の行にすべての枝の行番号と観測値が表示されます。

<!-- scenario guide: run simulation.yaml --scenario any_fail.yaml, the error -->
```text
error: any_fail.yaml:6: expect any(Engine.engine.speed lt 1000 or Engine.engine.speed gt 2000): not true at 500 ms: none of the any: conditions held: Engine.engine.speed lt 1000 (line 9), but it was 1800 (its sample of 500 ms); Engine.engine.speed gt 2000 (line 10), but it was 1800 (its sample of 500 ms) [scenario-failed]
```

**`any:` の誤合格を避ける:**
- ランプダウン中の短時間通過を拾う広い条件や、直前の `wait_until` で既に満たされている恒真な `any:`（例: `wait_until: { speed: { ge: 1700 } }` の直後に `any: [speed: { lt: 1000 }, speed: { gt: 1600 }]`）は避けてください。
- 負例ミューテーションで失敗を確認します。`speed_bounds_any.yaml` の `Engine.engine.throttle: 50` を `30`（定常 `1400` rpm、`[1000, 1700]` のデッドバンド内）へ変えると exit `1` で失敗します。

## 派生変数プラグインを使う（`--derived`）

`vehicle-sil` 本体を改造・再ビルドせずに、静的シナリオの中で状態付き計算・複数ステップ計算・ヒステリシス・複数 ECU 横断計算を行いたい場合は、`--derived <manifest.json>` で読取専用の `real` 仮想 participant を宣言し、`run` 実行時に `--allow-derived-plugin <name>=<abs-path>` で C99 共有ライブラリを明示許可します。

プラグインを書く前に、適切な手段を選びます。

| 目的 | 推奨手段 |
|---|---|
| 通常の変数比較、`any:`、`transition:`、`repeat`、`set` の `if:` | 素の YAML シナリオ |
| 静的 `run --scenario` と `--timeline` の中で再利用する状態付き・算術・ヒステリシス読取専用 `real` 信号 | 派生変数プラグイン（`--derived` + `--allow-derived-plugin`） |
| 適応制御ループ、任意の実行時分岐、複数 Run 横断スイープ | Python Control SDK（`vehicle_sil_control`、[信号を外から操作する](operate-signals.md)） |

### 最小の宣言チェックと実行時明示許可の境界

宣言とネイティブコード許可は厳密に分離されています。`check --derived` は**共有ライブラリを一切ロードせず**にマニフェストとシナリオを ECU スキーマと照合し、`run --derived` は宣言されたすべてのプラグイン名が `--allow-derived-plugin <name>=<abs-path>` で明示許可されていなければ起動を拒否します。

`derived_demo.json` と `derived_check.yaml` を作ります。

<!-- scenario guide: derived_demo.json -->
```json
{
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "plugin": "speed_gap",
      "participant": "Derived",
      "step_ms": 10,
      "trigger": "Engine.engine.speed",
      "inputs": ["Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
      "outputs": ["gap.rpm"]
    }
  ]
}
```

<!-- scenario guide: derived_check.yaml -->
```yaml
vehicle_sil_scenario: 2
name: derived check
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Derived.gap.rpm: { le: 50 } }
    within_ms: 200
```

共有ライブラリをロードせずに宣言だけを検証します（終了コード 0）。

```sh
vehicle_sil_launch check simulation.yaml --scenario derived_check.yaml --derived derived_demo.json
```

<!-- scenario guide: check simulation.yaml --scenario derived_check.yaml --derived derived_demo.json, the end -->
```text
scenario derived_check.yaml (derived check): 3 steps

passed: 0 errors, 0 warnings, 0 notes
```

### 失敗の例: `--allow-derived-plugin` なしの実行と `transition:` の併用

`--allow-derived-plugin` を付けずに `run --derived` を実行すると、ECU を起動する前に安全側で失敗します（終了コード 3）。

```sh
vehicle_sil_launch run simulation.yaml --scenario derived_check.yaml --derived derived_demo.json
```

<!-- scenario guide: run simulation.yaml --scenario derived_check.yaml --derived derived_demo.json, the error -->
```text
error: simulation.yaml: cannot set up the simulation: derived plugin 'speed_gap' (instance 'speed_gap') is not authorized: pass --allow-derived-plugin speed_gap=<abs-path> [derived-unpermitted]
```

派生出力は読取専用の `real` 変数です。`expect`・`wait_until`・`any:`・`if:`・`--record` では読めますが、書き込み（`[scenario-not-writable]`）や `transition:`（`[scenario-transition-unsupported]`）は使えません。`derived_transition.yaml` を照合してみます。

<!-- scenario guide: derived_transition.yaml -->
```yaml
vehicle_sil_scenario: 2
name: derived transition
steps:
  - wait_until: { Derived.gap.rpm: { transition: changed } }
    timeout_ms: 200
```

```sh
vehicle_sil_launch check simulation.yaml --scenario derived_transition.yaml --derived derived_demo.json
```

<!-- scenario guide: check simulation.yaml --scenario derived_transition.yaml --derived derived_demo.json, the end -->
```text
error: derived_transition.yaml:4:50: Derived.gap.rpm is a derived variable and cannot be used with transition (transition requires a real ECU variable) [scenario-transition-unsupported]

failed: 1 error, 0 warnings, 0 notes
```

C99 プラグイン本体のビルドと `--allow-derived-plugin <name>=<abs-path>` を付けた実行手順（配布ツールアーカイブの `include/vehicle_sil/scenario/derived_plugin_v1.h` を `-Itools/current/include` で参照、マニフェストは `schema/derived.schema.json`）は、[derived-plugins.md](../derived-plugins.md) と [examples/derived_plugin](../../../examples/derived_plugin) を参照してください。`--timeline` 記録時、依存先が停止・無効化された期間の観測済み派生系列には `series[].gaps` に `derived_invalid` が記録されます。

## 待ち・保持・欠測とスキップ手順

### `wait_until`・`within_ms`・`hold_for_ms` の使い分け

| 書き方 | 検査する内容 | 結果が決まるタイミング | 失敗コード |
|---|---|---|---|
| `wait_until` + `timeout_ms` | 前提条件が `[T, T + timeout_ms]` で 1 度でも成り立つまで待つ。 | 最初に成り立ったサンプルで次へ進み、期限まで成り立たなければ `T + timeout_ms` で失敗。 | `[scenario-timeout]` |
| `expect` + `within_ms` | 応答が `[T, T + within_ms]` で 1 度でも成り立つことを確認する。 | 最初に成り立ったサンプルで成功し、期限まで成り立たなければ `T + within_ms` で失敗。 | `[scenario-failed]` |
| `expect` + `hold_for_ms` | 閉区間 `[T, T + hold_for_ms]` の **すべての** サンプルで条件が成り立つことを確認する。 | 条件を破る最初のサンプルで即座に失敗し、最後まで成り立てば `T + hold_for_ms` で成功。 | `[scenario-failed]` |
| 単独の `expect`（区間なし） | 仮想時刻 `T` の 1 サンプルだけを検査する。 | 時刻 `T` で確定。 | `[scenario-failed]` |

`wait_until` のタイムアウトと `hold_for_ms` の失敗を比べます。まず `wait_timeout.yaml` は、`Engine` が 330 ms かかるところに `timeout_ms: 200` だけを与えています。

<!-- scenario guide: wait_timeout.yaml -->
```yaml
vehicle_sil_scenario: 2
name: wait timeout
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 200
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario wait_timeout.yaml
```

終了コードは 1 で、`200 ms` で `[scenario-timeout]` を報告します。

<!-- scenario guide: run simulation.yaml --scenario wait_timeout.yaml, the error -->
```text
error: wait_timeout.yaml:5: wait_until Engine.engine.speed ge 1700 (timeout 200 ms): timed out at 200 ms (200 ms after 0 ms): Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-timeout]
```

次に `hold_fail.yaml` は、`wait_until: ge 1700` の直後に安定待ちを挟まず `near: 1800, tolerance: 10` の `hold_for_ms: 100` を始めています。

<!-- scenario guide: hold_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: hold failure
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario hold_fail.yaml
```

期限まで待つ `within_ms` と違い、`hold_for_ms` は区間 `[340 ms, 440 ms]` の最初のサンプル `340 ms` で回転数が `1790..1810` ではなく `1750` だった時点で直ちに失敗します。

<!-- scenario guide: run simulation.yaml --scenario hold_fail.yaml, the result -->
```text
scenario hold_fail.yaml (hold failure): FAILED, 2 of 3 steps passed

line  step                                                              result  at
4     set Engine.engine.throttle = 50                                   ok      0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
7     expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms)  FAILED  340 ms
```

<!-- scenario guide: run simulation.yaml --scenario hold_fail.yaml, the error -->
```text
error: hold_fail.yaml:7: expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms): not true for 100 ms (from 340 ms to 440 ms): at 340 ms Engine.engine.speed near 1800 (tolerance 10), but it was 1750 (its sample of 340 ms) [scenario-failed]
```

### 欠測・未観測・切断・停止中の値

値がない・観測できていない状態が条件合格（pass）として扱われることは **ありません**。

| 状況 | 挙動 | 指摘のコード |
|---|---|---|
| その変数のサンプルがまだ届いていない | すべての条件（`ne` を含む）が偽になります（`it had no value yet`）。 | `[scenario-failed]` または `[scenario-timeout]` |
| 監視対象 ECU のステップごとのサンプルが欠落・未観測（`samples: every_step`） | 黙って合格せず、実行前に拒否されるか `incomplete` で終了します。 | `[scenario-not-observed]`、`[scenario-missing-sample]`、`[scenario-first-step-unobserved]` |
| Control Peer が切断された（`PeerDisconnected`） | 切断前のキャッシュ値は無効化され（`participant '<name>' disconnected at <t> ms`）、古い値で合格しません。 | `[scenario-failed]` または `[scenario-timeout]` |
| `stop: <ECU>` で停止中の ECU | `start: <ECU>` までその ECU への直接の読み書きを拒否します。 | `[scenario-peer]` |

詳細は [scenario.md](../scenario.md#値の見え方) の「値の見え方」と [scenario.md](../scenario.md#control-peer-切断時の-stale-値ガードpeerdisconnected) の「Control Peer 切断時の stale 値ガード（`PeerDisconnected`）」を参照してください。

### スキップされる手順（`absent: true` と機種で無効な ECU）

手順が `skipped` になるのは、設定ファイルの変数対応表で `absent: true` と明示した変数、または選択した機種で無効化した ECU（`variants` の `enabled: false`）の変数を使う場合 **だけ** です。実行時のサンプル欠測や停止中 ECU ではスキップされません。

手順 6 で作った `simulation.variants.yaml` を使い、`Dashboard` が無効な `--variant engine_only` で `optional_dashboard.yaml` を実行します。

<!-- scenario guide: optional_dashboard.yaml -->
```yaml
vehicle_sil_scenario: 2
name: optional dashboard
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.variants.yaml --variant engine_only --scenario optional_dashboard.yaml
```

終了コードは 0 です。`check` は注記 `[scenario-step-skipped]` を出し、結果表は `3 of 4 steps passed, 1 skipped` とスキップ理由を表の直下に表示します。

<!-- scenario guide: run simulation.variants.yaml --variant engine_only --scenario optional_dashboard.yaml, the result -->
```text
scenario optional_dashboard.yaml (optional dashboard): passed, 3 of 4 steps passed, 1 skipped

line  step                                                              result   at
4     set Engine.engine.throttle = 50                                   ok       0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok       330 ms
7     expect Dashboard.dashboard.engine_speed (within 200 ms)           skipped  -
9     expect Engine.engine.speed near 1800 (tolerance 50) (for 100 ms)  ok       450 ms
line 7 skipped: participant 'Dashboard' is not in the variant engine_only (enabled: false in that variant)
```

1 つの手順に存在する変数と存在しない変数を混ぜると、`check` は警告 `[scenario-mixed-absent]` を出します（`--strict` では失敗）。確認手順がすべてスキップされる場合は警告 `[scenario-nothing-checked]` が出ます。詳細は [scenario.md](../scenario.md#ない変数を使う手順のスキップ) の「ない変数を使う手順のスキップ」を参照してください。

## 終了時刻までの再現と手動操作への引き継ぎ

最後の `set` や確認の後もしばらくシミュレーションを進めたい場合（たとえば対話実行から記録したシナリオで、最後の `Engine.engine.throttle` 書き込みに対する `Dashboard` などの下流 ECU の応答まで再現したい場合）は、ダミーの `set` や常に真の `expect` を足す代わりに、最上位に `end_ms` を書きます。

```yaml
vehicle_sil_scenario: 2
name: throttle replay
end_ms: 1500
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 400
    set: { Engine.engine.throttle: 20 }
```

- `vehicle_sil_launch run simulation.yaml --scenario replay.yaml` を実行すると、`end_ms`（1500 ms）まで仮想時間を進めてから終了します。`end_ms` のないシナリオは、従来どおり手順が完了した時点で終了します（[scenario.md](../scenario.md) の「終了時刻（`end_ms`）」）。
- これらの初期操作を再現した後、**同じ Run** のまま（ECU の内部状態と仮想時刻を保って）手動テストを続けたいときは、`"after_scenario": "pause"` を書いた要求ファイルを `--control`（または `--stdin-commands`）と一緒に渡します。

```json
{
  "vehicle_sil_run_request": 1,
  "scenario": "replay.yaml",
  "after_scenario": "pause"
}
```

```sh
vehicle_sil_launch run simulation.yaml --request replay.request.json --control 0
```

シナリオの再生中は Control API クライアントからの書き込みは拒否されます（`scenario-running`）。すべての手順が成功して `end_ms` に達すると、ランチャーは `1500 ms` で一時停止し（`state` の `handed_over: true`）、同じ Run で書き込みを解放するため、[信号を外から操作する](operate-signals.md) と同様に値を書き込んで `step` や `resume` ができます。失敗、`incomplete`、または既定の `"after_scenario": "stop"` では書き込みは解放されず、そのまま終了します（[simulation-run.md](../simulation-run.md) の「シナリオを付けた実行（`--scenario`）」と [control-api.md](../control-api.md) の「シナリオの実行中」）。

## 注意点

シナリオが見る値は、ECU のサンプルです。シナリオつきの実行では、シナリオが値を読む ECU は、ECU のステップごとにサンプルを送信します。次の表の上の 2 つは、`samples: as_sent` を書いたシナリオだけで起きます。このシナリオは、それぞれの ECU が `sample_period`（既定は仮想時間の 10 ms）ごとに送信するサンプルを使います（[scenario.md](../scenario.md#ecu-が値を送る頻度samples) の「ECU が値を送る頻度」）。

| 症状 | 原因 | 直し方 |
|---|---|---|
| `set` と同じ時刻の `expect` が、別の（下流）ECU の出力で失敗する | `within_ms` のない `expect` は時刻 `T` のサンプルだけを見るため、CAN/LIN バス伝搬や下流 ECU の次ステップ実行を待ちません。 | 下流 ECU の反応を見るには、`within_ms` つきの `expect` か `wait_until` を使います。 |
| `hold_for_ms` の `expect` が、直後の `set` が書いた値で `T + hold_for_ms` に失敗する | `hold_for_ms` は閉区間 `[T, T + hold_for_ms]` を検査するのに対し、`after_ms` のない後続の `set`（`after_ms: 0`）は `T + hold_for_ms` に実行され、サンプル取得より前に反映されます。 | `hold_for_ms` の後の `set` には少なくとも 1 ECU ステップ以上の `after_ms`（例: `after_ms: 10`）を付けます（下の例）。 |
| `samples: as_sent` で、`set` と同じ時刻の `expect` が、設定する前の値を見て失敗する | その時刻に始まる ECU のステップが、サンプルを取らないことがあります。 | `samples: as_sent` を消します。または、値が反映されたことを、`within_ms` を付けた `expect` で確認します。 |
| `samples: as_sent` で、短いパルスが、`within_ms` でも `hold_for_ms` でも見えない | サンプルとサンプルの間に変化して戻った値は、条件に現れません。 | `samples: as_sent` を消して、ECU がステップごとにサンプルを送信するようにします。 |
| 最初のステップの前に、実行が `scenario-not-observed` で失敗する | シナリオが値を読む ECU が、ステップより粗い頻度で値を送信しています。その実行ファイルが `--sample-every-step` を受け取らないか、受け取ると言って従っていません（自分で control agent を作る実行ファイル）。どちらかは、指摘の文にあります。 | 実行ファイルをこの vehicle-sil で作り直すか、ステップごとに値を送信するようにします（`sample_period` を 0）。できなければ、シナリオの最上位に `samples: as_sent` を書きます。 |
| 待つ手順の次の `after_ms` が、表の `at` から数えた時刻とずれる | 待つ手順が終わる時刻は、条件が成り立ったサンプルの時刻（`at`）の少し後です。 | 時刻に余裕を持たせます。決め方は、[scenario.md](../scenario.md) の「時刻」にあります。 |
| 復旧直後の最初の `active` サンプルが古い値のままでも、`wait_until` 直後の `expect` や `within_ms` が合格する | 待つ手順は成立時刻 `t`（`at`）の後 `P + time_step_ms` で終わるため直後の `expect` は `t` より後を見ます。`within_ms` も後続サンプルでの成立を許します。 | 復旧時刻が既知なら `within_ms` なしの固定 `at_ms` で確認し、可変なら `--timeline` の `inactive -> active` を検査します（[examples/first_cycle_recovery](../../../examples/first_cycle_recovery)、[scenario.md](../scenario.md#待つ手順と復旧直後最初の-active-サンプルの検査) の「待つ手順と復旧直後（最初の active サンプル）の検査」）。 |
| `--scenario cannot be used with --start-paused`（終了コード 4） | シナリオは、時刻 0 の値を自分で書き込んで実行します。 | `--start-paused` を外します。 |
| `--control` で接続したクライアントが、シナリオの実行中に値を書き込めない | シナリオの実行中、クライアントは書き込めません。シナリオのファイルにない書き込みは、結果を変えるからです。読む、待つ、一時停止する、ステップで進める、止めることはできます（一時停止とステップ実行は、結果を変えません）。 | 再生成功後に書き込むには `--request` ファイルで `"after_scenario": "pause"` を使います。最初から対話的に書き込むときは、[信号を外から操作する](operate-signals.md) の方法を使います。 |
| ある participant の変数を、シナリオで使えない | 無効にした participant、`describe: false` の participant、実時間で動く participant の変数は使えません。 | [scenario.md](../scenario.md) の「一緒に使えない引数と制限」を確認します。 |

サンプルのルールは、[scenario.md](../scenario.md) の「値の見え方」にあります。

`hold_for_ms` の直後に監視対象の状態を変えるときは、保持の終わりと `set` の間に少なくとも 1 ECU ステップ以上の間隔を入れます。

```yaml
  - expect: { Engine.engine.throttle: 50 }
    hold_for_ms: 100
  - after_ms: 10   # at least one ECU step so T + 100 samples 50 before changing it
    set: { Engine.engine.throttle: 0 }
```

## 補足

バージョンの違う `vehicle_sil_launch` を使うときは、`vehicle_sil_launch version --json` の `features` で、使える機能を確認できます。

| `features` の値 | 使える機能 |
|---|---|
| `scenario` | `--scenario` |
| `scenario-wave` | 手順 `wave` |
| `scenario-motion-expect` | `ramp` と `wave` の横の `expect` |
| `scenario-points-file` | CSV ファイルの `points` |
| `scenario-end-ms` | 最上位の `end_ms` |
| `scenario-handover` | `"after_scenario": "pause"` による手動引き継ぎ |
| `check-scenario-only` | `simulation.yaml` なしで単体構文確認する `check --scenario-only` |

`v0.16.0-rc.1` より後に追加された `repeat`・`set` の `if:`・`transition:`・単層 `any:` などの一部の新しい YAML キーは、`version --json` の `features` に独立した名前を追加しません。新しい構文や CLI オプション（`--derived` など）を使う前に手元のバイナリの対応を確認するには、`vehicle_sil_launch check --help` を確認し、`check --scenario-only` でキーワードを直接試します。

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

終了コード `0` なら対象構文に対応しており、`unknown-key` や `scenario-variable` で終了コード `1` ならその機能導入前のバイナリです。詳細は [scenario.md](../scenario.md#ランチャーの機能の名前features) の「ランチャーの機能の名前（`features`）」を参照してください。

### 失敗の再実行・連続試験・比較結果の読み方

- **失敗した 1 件を安全に再実行する**: 元のシナリオ・設定、機種、実効引数、外部依存を保存し、元の結果や記録を上書きしないよう **新しい Run** と **新しい出力先** で再実行します。プログラムからの呼び出し（特に Windows）では元の作業ディレクトリを維持して `rerun_args` を直接渡し（`subprocess.run([launcher, *args], shell=False)`）、`rerun_command` は POSIX シェル表示専用として扱います。`rerun_args` は `-` で始まる相対パス設定ファイルだけに `./` を付けて `"run"` の直後に配置します（末尾の `["--", "<config>"]` なし）。追加オプションを `"run"` の直後に挿入すれば旧形式 `["--", "<config>"]` のレポートとも互換です。
- **連続バッチ試験**: 通常の `FAIL` 後に次件へ進むのは、終了処理の確認（`reap_unconfirmed` がないこと）とランチャーの準備完了（`launcher_ends is False`、`active_run_id is None`、`launcher_allowed["run"]["ok"] is True`、かつ `launcher_state in ("ready", "unprepared")` — ホット対象設定で `prepare()` 済みなら `"ready"`、未実行なら `"unprepared"`。`"cold_only"`・`"contaminated"`・`"running"`・`"ending"`・`"preparing"`・`"ended"` は不可）を確認できた場合だけです。結果不明や終了未確認を成功とみなしたり、未確認の資源を次件に持ち越したりせず、失敗・エラー・判定不能・未実行があれば非ゼロで終了してください。同じ生存 Run で継続する場合（シナリオ終了・排他制御解除後）は、独立した新 Run の開始とは区別します。すでに発行された書き込みが遅着する可能性があり、後続シナリオが合格しても先の `FAIL` は Run に残ります。
- **比較結果の読み方（`timeline diff` / `diff_timelines()`）**: CLI `timeline diff` の終了コード `0` は比較完了を意味し、どちらの実行が合格したかは示しません（不変）。`diff.identical == true` は比較対象の一致であり、両 Run の合格・全時刻の物理標本存在・同一根本原因の証明ではありません。両 Run の結果、事前宣言した必須変数（壁時計除外後に比較対象が 1 つ以上残ること）、要求した `[from_ms, to_ms]` 区間全体のカバー、欠落・破棄、期待総標本数（要求時）、必要な系列のみの `active` 可用性、独立期待観測を必ず確認し、必要な診断観測の欠測・壁時計除外後の比較対象ゼロ件・厳密な標本証拠の不足は `PASS` ではなく `INCONCLUSIVE` とします。`sampled` 系列は `samples="every_step"` でも変化点圧縮されるため、`points` / `window.total` や実行全体の `samples` から特定区間の実採取回数を推測せず、検証済み `Sample`、シナリオ判定証拠（`sample_ms`）、または独立した ECU ログを使ってください。
- **実行可能な例と依存関係**: `Serve`/`Launch` ラッパーと JSON のみのオフライン `Timeline` は `python -S`（標準ライブラリのみ）で動作し、gRPC は `control()` 呼び出し時のみ、ネイティブ CAN ライブラリは `.canlog` 照会時のみ遅延ロードされます。
  - [examples/launch_control/continuous_cases.py](../../../examples/launch_control/continuous_cases.py) — 終了確認・ready 判定付きの常駐 `Serve` 連続試験と CI 安全な終了コード（`python -S` 対応）。
  - [examples/launch_control/rerun_and_compare.py](../../../examples/launch_control/rerun_and_compare.py) — `test --json` からの失敗 1 件再実行と R05 比較・観測署名判定（`python -S` 対応）。
  - [examples/launch_control/parallel_and_control.py](../../../examples/launch_control/parallel_and_control.py) — 固定時刻 `parallel` シナリオ（静的・動的）と `Launch` + `Control`（`sample`、`step_until`）の併用。

## 次に読むもの

- シナリオの形式、時刻、結果、指摘のコードを調べる → [scenario.md](../scenario.md)
- Raw CAN・J1939 のバスメッセージやデコード済み信号を直接確認する（`codecs`、`expect_can`、`match: first` 対 `match: any`） → [CAN・J1939 のアサーション（`codecs`、`expect_can`）](../scenario.md#canj1939-のアサーションcodecsexpect_can)
- 値を変えながら対話的に確認する、時間を止めて進める → [信号を外から操作する](operate-signals.md)
- ほかの人が作った ECU と一緒に動かす → [複数の ECU をつないで動かす](integrate-ecus.md)
