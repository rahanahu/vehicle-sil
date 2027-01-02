# シミュレーションの実行（`vehicle_sil_launch run`）

[English](../simulation-run.md)

`vehicle_sil_launch run <file>` が何をどの順にするか、いつ中断するか、何を出力するかのリファレンスです。複数のシナリオをまとめて実行する `vehicle_sil_launch test` も、このドキュメントにあります。引数の一覧は [simulation-config.md](simulation-config.md) の「引数と終了コード」にあります。

| 調べること | 節 |
|---|---|
| `run` が何をどの順にするか | [実行の流れ](#実行の流れ) |
| 実行の選択（機種、シナリオ、participant、接続、速さ）をファイルにまとめる | [要求ファイル](#要求ファイル--request) |
| どんなときに中断するか、タイムアウトの数え方 | [中断する条件とタイムアウト](#中断する条件とタイムアウト) |
| ECU の変数を読み書きできるか（`control_link`） | [ECU の変数との接続](#ecu-の変数との接続control_link) |
| `speed` と、実時間からの遅れの数え方 | [速度を指定して動かす](#速度を指定して動かすspeed) |
| ネットワークを実機のバスにつなぐ、そのブリッジが終わったとき | [simulation-connect.md](simulation-connect.md) |
| この PC で各ネットワークをどこにつなげるか | [`connections`](simulation-connect.md#つなげる先の一覧vehicle_sil_launch-connections) |
| participant を終了させる順序、Ctrl+C | [止め方](#止め方)、[中断（Ctrl+C）](#中断ctrlc) |
| どのアドレスで待ち受けるか、Windows のファイアウォール | [待ち受けるアドレス](#待ち受けるアドレス) |
| 標準エラー、ログのファイル、結果の表、指摘の `code` | [出力](#出力) |
| 終了コード | [終了コード](#終了コード) |
| `run --json` のキー | [JSON](#jsonrun---json) |
| 値、ECU イベント、CAN フレームをタイムライン JSON に記録する | [`--timeline`](timeline.md) |
| そのファイルを図で見る、シナリオが失敗した理由を見る | [時間の軸のファイルを見る](timeline.md#時間の軸のファイルを見る) |
| Control Hub トランスポートの累計カウンターを JSON のファイルに記録する | [`--control-metrics`](#control-hub-トランスポートのメトリクスを記録する--control-metrics) |
| 全部の機種で、シナリオをまとめて実行する | [`test`](#シナリオをまとめて実行するvehicle_sil_launch-test) |
| 1 つのランチャープロセスで順に実行を繰り返す | [`serve`](#1-つのランチャーで順に実行するvehicle_sil_launch-serve) |
| Vector SIL Kit Dashboard で participant・CAN トポロジー・Metrics を観測する | [`--external-registry`](#vector-sil-kit-dashboard-で実行を観測する--external-registry) |
| 外部のループバック SIL Kit registry に受動接続して CAN フレームを監視する | [`monitor`](#外部レジストリの受動-can-監視vehicle_sil_launch-monitor) |
| v0.6.0 の CLI からの破壊的変更と移行方法 | [v0.6.0 の CLI からの移行](#v060-の-cli-からの移行) |

## 実行の流れ

| 手順 | すること |
|---|---|
| 1 | `check` と同じ照合をします。 |
| 2 | registry を、このプロセスの中で起動します。 |
| 3 | controller（participant 名 `SimulationController`）を、このプロセスの中で動かします。 |
| 4 | 無効にしていない participant を、設定ファイルの順に、それぞれ別のプロセスで起動します。 |
| 5 | 必須の participant がそろったら、シミュレーションを始めます。 |
| 6 | シミュレーションが終わったら、すべての participant を終了させ、結果を書きます。 |

手順 1: 照合でエラーがあれば（`--strict` では警告も）、何も起動せずに照合の結果を書き、終了コード 1 です。機種（`variants`）を書いた設定ファイルでは、`--variant <名前>` で選んだ機種を照合し、その機種の実行ファイル、変数の対応、participant で動かします（[simulation-config.md](simulation-config.md) の「機種」）。`--variant` がなければ引数のエラーで、何も起動しません。

手順 2: registry のアドレスは `registry_uri` で、なければ 127.0.0.1 の空いているポートです（`--external-registry <uri>` を付けたときは、プロセス内の registry を起動せず `<uri>/vsil-<id>` に接続します。[Vector SIL Kit Dashboard で実行を観測する（`--external-registry`）](#vector-sil-kit-dashboard-で実行を観測する--external-registry)を参照）。標準エラーの最初の行が、その URI です（`[vehicle_sil_launch] registry at silkit://127.0.0.1:<port>`）。`--control` を付けたときは、registry より前に Control Server を起動し、`[vehicle_sil_launch] control server at <address>` の行を書きます。

手順 3: シミュレーションが待つ participant（このドキュメントでは「必須の participant」）は、無効にしていない `required: true` のものです。controller はタイムステップ（設定または実行時に決定した `time_step_ms`）で時刻同期に参加し、タイムステップの終わりを止めて、速度、一時停止、ステップ実行を決めます。最速のときも同じで、タイムステップごとに同期が 1 回増えます。

手順 4: `--connect` があると、先につなぐネットワークごとのブリッジを起動し、動き出すのを待ちます（[バスを外につなぐ](simulation-connect.md)）。`manual` の participant は起動せず、起動するコマンドを書きます。起動する participant の作業ディレクトリは設定ファイルのあるディレクトリで、標準入力は空です。

手順 5: 始める前に、変数を公開する ECU との接続を待ちます（[ECU の変数との接続](#ecu-の変数との接続control_link)の「始まる前の待ち」。ふつうは待ちません）。`--control` と `--start-paused` を付けたときは、どの participant も時刻 0 のステップを始める前で止まり、`resume`、`step` か `run_until` のコマンドを待ちます（[control-api.md](control-api.md) の「始まる前に書く」）。`stop_at_ms` があれば、仮想時間がそこに達したところで止めます（静的シナリオなしの純 SIL 自律一括起動では、`stop_at_ms` に始まるステップまで含めて完了を待ってから止めます）。なければ、participant が止めるか、Ctrl+C まで動きます。

手順 6: participant を終了させる順序は[止め方](#止め方)にあります。

### シナリオを付けた実行（`--scenario`）

`--scenario <file>` を付けると、照合でシナリオも確認し、始まった後はシナリオの手順を進めます。既定（`after_scenario: "stop"`）では、シナリオが終わった所でシミュレーションを止めます（[scenario.md](scenario.md)）。

| 項目 | `--scenario` を付けたとき |
|---|---|
| controller のタイムステップ | 速度を指定したときの既定と同じです（`time_step_ms` か、ECU のステップがすべて controller のステップから始まるタイムステップ）。 |
| パラメーター（`${name}`）の値 | 設定ファイルの `params`、機種の `params`、`--case <名前>` で選んだ `cases.<名前>.params`、`--param <名前>=<値>` で替えられます。 |
| その機種にない変数（`absent: true`）を使う手順 | 飛ばして、結果に表示します。 |
| 機種が無効にした participant の変数を使う手順 | 同じく飛ばして、結果に表示します。 |
| シナリオ成功後の動作（`--after-scenario` / `after_scenario`） | 既定は `"stop"` です。`run` や `check` に `--after-scenario pause` を指定する（または `--request` ファイルや `serve` のインライン `intent` で `"after_scenario": "pause"` を指定する）と、止めずに終了時刻の controller ステップでアトミックに一時停止します。 |

飛ばした手順の `at_ms` は null です。確認する手順が全部飛ぶと、照合の警告 `scenario-nothing-checked` です（[scenario.md](scenario.md) の「機種とパラメーター」）。

`--after-scenario pause` / `"after_scenario": "pause"`（feature `scenario-handover`）を指定したときの動作と規則:

- シナリオが成功し（`end_ms` の指定時はそこにも達し）、停止要求や中断と競合しなかった場合、ランチャーはその controller のステップ（`over_at_ms`）でシミュレーションをアトミックに一時停止し、同じ Run と全 ECU の状態を保ったまま、`state` イベントで `handed_over: true` と `scenario_over_at_ms` を通知します。`--speed max` でも `step`、`run_until`、`resume` が来るまで一時停止を保ちます。`--control` がある場合は、`handed_over` が `true` になったときだけ `Write` と `ForgetPeer` が使えるようになります（[control-api.md](control-api.md#シナリオの実行中) の「シナリオの実行中」）。
- シナリオが失敗した、`incomplete` で終わった、`stop_at_ms` に達した、または同時に停止要求が来た場合は、引き継ぎは起きません（`handed_over` は `false` のまま、書き込みは拒否され、実行は通常どおり終わります）。
- 検証ルール: `--after-scenario pause`（`"after_scenario": "pause"`）にはシナリオが必須であり、`stop_at_ms`（`--stop-at-ms`）および `start` / `stop` 手順を含む静的シナリオとは併用できず（起動前の照合で拒否）、`test` では拒否され、`run` では `--stdin-commands` か `--control` が必須です。また、外につながる実行では `--time-policy realtime` で `outside-real-time` により拒否され、`--time-policy free` では注記 `outside-not-real-time` を出します。`--request` ファイルの `"after_scenario": "pause"` を上書きして無効にするには `--after-scenario stop` を渡します。
- ECU 個別起動・停止時の補足: `scenario-peer` 失敗は `--record-after-fail-ms` の受動記録テイルの対象外です。`scenario-first-step-unobserved` と `scenario-missing-sample` は、CLI・`run --json`・Timeline JSON のすべてで通常の `scenario-incomplete` と区別された `incomplete`（手順は `unfinished`）として保持されます。待機（`enabled: false`）ECU は起動時は無効のまま保たれ、シナリオの `start` 手順が対象とする場合だけ事前準備されますが、明示的に無効化された（`--disable` / request `disable`）ECU への `start` / `stop` は、describe や起動を行わずに `scenario-peer` で拒否されます。ECU の個別起動・停止（シナリオ手順および自由実行中の個別操作）には実行ごとの自動ループバック registry が必要です（`simulation.yaml` の `registry_uri` と `--external-registry` を省略します）。非互換な実行モードにより無効化されている場合、`check`（`scenario-peer`）と実行時の個別 `StopPeer` / `StartPeer` 拒否（`unsupported-run`）は該当する具体的な原因を明示します。

### 動的シナリオを許可した実行（`--allow-scenarios`）

`--allow-scenarios`（または `--request` ファイル・`serve` `intent` の `"allow_scenarios": true`）を指定すると、自由実行の `phase: "running"` 中に標準入力の `{"command":"run_scenario",...}` コマンドでシナリオを動的に実行できます（feature `dynamic-scenarios`）。

- **排他・必須条件**: `--scenario` / `"scenario"`（および `--case`、`--after-scenario pause`、`--record-after-fail-ms`）と併用できません。`run` では `--stdin-commands` が必須です（`serve [--once]` は常に標準入力を読みます）。`test` では拒否されます（CLI の `--allow-scenarios` および `--request` の `"allow_scenarios": true`）。`--scenario` なしで `--param` を指定でき、動的シナリオの実行単位の既定パラメーターとして使われます。`--start-paused` で開始した場合、ステップ 0 の前で保留されている間の `run_scenario` は `not-set-up` で拒否されます。動的シナリオを進めるには先に `resume` してください（`step` はステップ 0 の保留を解除して `run_scenario` を受理可能にしますが、シミュレーション自体は一時停止のまま留まります）。
- **実行時の効果**: `describe: true` で有効かつ ECU ステップを持ち `sample-every-step` に対応する全 participant に `--sample-every-step` を渡します（明示された `time_step_ms` は上書きしません）。動的シナリオは `--timeline` には記録されません。
- **ライフサイクルと集約**: 動的シナリオの実行中は Control Server の `Write` / `ForgetPeer` が `scenario-running` で拒否され、`scenario_result` 出力時に自動解放されて（成功・失敗・`not-observed` を問わず）自由実行を続けます。失敗または未完了の動的シナリオの指摘は `[scenario #<id>] ` を先頭に付けて `findings[]` に入り、各結果は `result.scenarios[]` に記録されます。動的シナリオに失敗・エラーが 1 つでもあれば実行結果は `"failed"`（終了コード 1）、エラーがなく通常の停止または `stop_at_ms` 到達で実行中の動的シナリオが未完了に終わった場合は `"incomplete"`（終了コード 5）になります。

### 自由実行での毎ステップ採取（`samples`）

静的 `scenario` のない自由実行では、`--request` ファイルまたは `serve` `intent` の `samples` で `--sample-every-step` を渡す participant を選べます（要求 JSON / `serve` `intent` 専用、CLI 引数なし）。

- **省略時（既定）**: 既存の選択（`--timeline` 付きの `--record`、`--allow-scenarios`）をそのまま保ちます。
- **`"every_step"`**: 有効で `--describe` 済み、かつ `sample-every-step` に対応する全仮想時刻 participant に `--sample-every-step` を渡します。任意 participant（`required: false`）は必須に昇格させず、controller の `time_step_ms` も変更しません。
- **空でない participant 名の一覧**: 指定した participant に `--sample-every-step` を追加します（`--timeline` 付きの `record` や `allow_scenarios` との和集合を取り、初出順を保って重複除去します）。
- **実行前の拒否条件**: 空リスト `[]`、空文字列、`"every_step"` 以外の文字列、不正な型や `null`、静的 `scenario` との併用、`test` での指定を拒否します。完全な照合では、未知（`samples-unknown-participant`）、無効（`samples-disabled-participant`）、非対応（`samples-unsupported-participant`: `describe: false`、`--describe` 失敗、仮想時刻ステップなしの実時間 participant、制御リンクなしまたは非互換、`--describe` の `features` に `sample-every-step` なし）も拒否します。
- **`manual` の participant**: ランチャーは表示する手動起動コマンド例（および `participant_manual` イベントの引数）に `--sample-every-step` を含めます。接続した agent の実効 `PeerInfo` が `sample_period > 0` かつ（`step <= 0` または `sample_period > step`）を返した場合、ランチャーは診断メッセージを出して警告 `sample-every-step-mismatch` を報告します（静的シナリオがすでに `scenario-not-observed` を報告している場合を除きます）。

## 中断する条件とタイムアウト

### 始まる前

| 起きたこと | `run` がすること | 指摘 |
|---|---|---|
| 必須の participant のプロセスが終わった | `start_timeout_ms` を待たずに、開始をやめます。 | `ended-before-start` |
| 必須の participant が、`start_timeout_ms` の間に参加しなかった | 参加しなかったものを全部挙げて、開始をやめます。 | `not-joined` |
| そろった後、開始を待っている間に、必須の participant のプロセスが終わった | すぐに開始をやめます。 | `ended-before-start` |
| そろった後、開始を待っている間に、プロセスは動いたまま接続が切れた | すぐに開始をやめます。 | `simulation-start` |
| そろった後、最初のステップまでの上限を過ぎた | 開始をやめ、最初のステップに着いていない participant と状態をメッセージに挙げます。 | `simulation-start` |
| `--connect` のブリッジを起動できない、`start_timeout_ms` の間に動き出さない、終わった、シミュレーションから抜けた | それ以上は起動しないか、すぐに開始をやめます。 | `connect-failed` |

「開始を待っている間」は、変数を公開する ECU を待つ間と、`--control` と `--start-paused` で時刻 0 のステップの前に止まっている間です。

### 実行中

| 起きたこと | `run` がすること | 指摘 |
|---|---|---|
| 必須の participant のプロセスが、0 でない終了コードかシグナルで終わった | すぐにシミュレーションを中断します。 | `participant-failed` |
| 必須の participant が Error の状態でシミュレーションから抜けた | すぐに中断します。 | `participant-failed` |
| 必須の participant が、ほかの状態でシミュレーションから抜けた | 協調経路では、5 秒たってもシミュレーションが終わらなければ中断します。静的シナリオなしの管理下標準仮想 ECU だけの純 SIL（`stop_at_ms` の有無を問わない）では、すぐに中断します（終了時刻到達や Stop と競合し回収時に SIL Kit の `Shutdown` を確認できない終了 0 も、観測した `end` / `simulation` を保ったまま失敗にします）。 | `participant-failed` |
| `required: false` の participant が終わった | シミュレーションを止めません。 | 0 でない終了コードは警告 |
| `--connect` のブリッジが終わった（終了コードによらない） | すぐに中断します。 | `connect-lost` |
| `--timeout-ms` の実時間で終わらなかった | 中断します。 | `timeout`（エラー） |
| 一時停止していないのに、仮想時間が 10 秒進まない | 標準エラーに 1 行書いて、待ち続けます。 | なし |
| 協調参加の participant が `stop_at_ms` より前にシミュレーションを止めた | そのまま終わります（静的 `--scenario`、外部・ネットワーク Registry、`manual`、ブリッジ / `--connect`、故障注入、実時間または標準外 participant を含む協調経路）。 | `ended-before-stop-at`（注記。`--strict` でも失敗にしません） |

participant がシミュレーションから抜けたかどうかは、controller から見て判断します。静的シナリオがなく有効な participant がすべてランチャー管理下の標準仮想 ECU（`"autonomous-batch-start"` 対応の `ecu_main`）である純 SIL 実行では、`stop_at_ms` の有無にかかわらず自律一括起動方式で起動します。全 ECU の初回ステップを `0 ms` で揃え、controller の通常終了に合わせて自然終了します。一方、必須 ECU が予定外に離脱した場合（外部からの直接 `SIGTERM` や予定外の終了 0 など）は `ended-before-stop-at` ではなく `participant-failed` でシミュレーションを中断します（`stop_at_ms` や `Stop` と競合して回収時に判明した場合は、観測した `end` / `simulation` を保ったまま `result: "failed"` と `participant-failed` または `exit-code` を出します）。この方式で `stop_at_ms`（`T`）を指定した場合は、公開時刻や出力を `T` のまま保ちつつ、`T` に始まる ECU のステップも含めて完了を待ちます（たとえば 10 ms 周期の ECU は `stop_at_ms: 100` で 0〜100 ms の 11 回、`stop_at_ms: 95` で 0〜90 ms の 10 回）。内部では `T + 1 ns` を同期確認に使うため、ちょうど `T + 1 ns` に始まるステップを持つ participant では、その追加処理と副作用が停止前に実行され得ます。仮想時刻が `T` に入った後は、新しい時間操作（`pause`、`resume`、`step`、`run_until`、`speed`）と新規の動的 `run_scenario` は `not-running` で拒否され（`time_epoch` は進みません）、`stop` と割込は引き続き受け付けます。終了時刻付近の予定外離脱は通知順によって `simulation` が `aborted` にも `reached_stop_at` にもなり得るため、終了理由の文字列だけで合否を決めず、`result` と `findings[]`（対象と `code`）を確認し、`stop_at_ms` 未達の抽出には `ended-before-stop-at` だけに頼らず `stop_at_ms` と到達仮想時刻（`timing.sim_ms`）も確認してください。中断されても、ほかの ECU は自分で終わります（終了コード 0）。`required: false` の participant は、始まるときも待ちません。

一時停止している間も、participant の失敗、止める要求、`--timeout-ms` は同じように扱います。

シナリオを実行していない自律実行では、実行中の個別起動・再起動は現在の実行に定義された実行スロットの ECU を対象とします（`enabled: false` の待機スロット、単一 ECU の初回起動時に車両設定ファイルへ定義されていて未起動のまま保持される他スロット、または終了・回収済みの同名スロット。単一 ECU 起動で始めた初期スロットを含む）。これは、ローカル Registry・簡易 CAN・`--time-policy realtime`・管理下で `--describe` された仮想時刻 ECU による 1 本以上の外部 CAN 接続付き手動実行でも利用できます（生成ブリッジは同期外で維持され、実行中には交換されません。対象範囲、配線・転送設計の責任、外部送信の注意は [実行中の SIL ECU の途中起動・交換](simulation-connect.md#実行中の-sil-ecu-の途中起動交換) を参照してください）。未起動の他スロットは初回起動時にはプローブや起動を行わず、途中追加時に初めて検証して起動します。実行中のほかの ECU は一時停止せずに動作を続け、途中起動に失敗した participant はそのスロット内で回収されるため同じスロットを再試行できます。ただし、起動失敗やタイムアウト時にも既に外部へ送信された信号は取り消せず、Start は自動再送しません。待機スロットは起動時期だけを指定し、参加成立後にいずれかの SIL ECU（SIL Kit 経由の診断器を含む）が異常終了すると Run 全体が停止します。同期参加後の長い初期化は既存 ECU や他バスの通信も遅らせます。実時間固定の実行で最後の仮想 ECU を停止すると、個別操作と動的シナリオの新規受付を閉じて Run を終了します（外部時間固定のない純 SIL 実行では 0 台の一時停止と再参加を維持します）。現在の実行の構成に定義されていない別名の participant の要求は、プロセスを起動せず実行中の ECU に影響を与えずに拒否されます。静的・動的シナリオの実行中は個別の起動・停止要求を拒否し（全体の停止要求は引き続き受け付けます）、個別の起動・停止が進行中の間に動的シナリオを投入した場合も完了まで拒否されます。

停止時刻を指定したシナリオでは、停止時刻より前のサンプルと適用時刻だけを使います。開始済みの判定は、停止時刻が期限ならそこで結果を確定できます。途中で止まったシナリオは `incomplete`（`run` の終了コード 5）になります。`test` では失敗として集計します。

`--participant-start-timeout-ms`（既定 30000）と `--participant-stop-timeout-ms`（既定 10000）はホスト上の実時間の待機上限です。

### `start_timeout_ms` の数え方

`start_timeout_ms` は、必須の participant がそろうまでの時間の上限です。

| 場合 | 数え方 |
|---|---|
| そろった後、最初のステップまで | `start_timeout_ms` の残りが上限です（少なくとも、変数を公開する ECU を待つ時間 + 1 秒）。 |
| `--control` と `--start-paused` で、時刻 0 のステップの前に止まっている間 | 数えません。 |
| その停止から進んだ後 | 改めて `start_timeout_ms` が上限です。 |
| manual の必須の participant が参加するまで | 上限がありません。 |
| 全員が参加した後、manual の participant が最初のステップの準備を終えるまで | 上限がありません。 |
| `run` が起動した participant が参加するまで（manual の participant がいる実行） | `start_timeout_ms` が上限です。 |
| manual の participant の準備が終わった後 | `start_timeout_ms` が上限です。 |

manual は、利用者が自分で起動する participant です（[participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)）。

### `--timeout-ms` の数え方

`--timeout-ms <ms>` を付けると、シミュレーションが始まってから `<ms>` の実時間で終わらなければ中断し、エラー（`timeout`）にします。既定は上限なしです。仮想時刻の `stop_at_ms` には実時間の上限がないため、ステップ（`stop_at_ms` の最終ステップを含む）の中で固まった ECU がいると仮想時間が進まず終了に届かないので、CI などでは `--timeout-ms` を使います。

| 場合 | 数え方 |
|---|---|
| ふつうの実行 | シミュレーションが始まってから数えます。 |
| 一時停止している時間 | 数えます。 |
| `--control` と `--start-paused` | 時刻 0 のステップの前に止まった時点から数えます（止まっている時間も数えます）。 |
| manual の必須の participant がいる実行 | participant を待ち始めた時点から数えます（[participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)）。 |

`--control` と `--start-paused` で止まったまま上限を過ぎると、時刻 0 のステップを実行してから中断し、`timeout` のメッセージに、最初のステップの前に止まっていたことを書きます。進めた後に過ぎたときは、そのうち何 ms 止まっていたかを書きます。

### 仮想時間が進まないときの表示

実行中に、一時停止していないのに仮想時間が 10 秒進まないと、次の形の行を書きます。

```text
[vehicle_sil_launch] virtual time has not advanced for 10 s (at t=<ms> ms, not paused): ...
```

行には、考えられる原因（ほかの PC の participant のネットワークが切れた、デバッガーで止めている、ステップの中で固まった）と、`--timeout-ms` を挙げます。同じ状態が続けば、60 秒と 10 分にも 1 回ずつ書きます。また進んだら `virtual time advances again: it stood still for <s> s at t=<ms> ms` を書きます。

`run` は中断せず、待ち続けます。この行は指摘にはしません（`serve [--once]` では `log` のイベントです）。速度を指定したときは、タイムステップの期限を過ぎた時間で数えます。遅い速度で期限を待つ間は数えません。

ネットワークが切れても、SIL Kit は接続が切れたことに長い間気づきません（Linux では十数分）。

## ECU の変数との接続（`control_link`）

`vehicle_sil_launch run` は、controller の participant の上に、ECU の変数を読み書きする側（`vehicle_sil::control::Hub` と `vehicle_sil::control_silkit::HubTransport`）を持ちます。`ecu_main` で作った ECU は、自分から SIL Kit の publish/subscribe で接続します（[ecu-executable.md](ecu-executable.md) の「変数を公開する」）。どの ECU にも `ecu.connected` があるので、変数を宣言していない ECU も接続します。設定ファイルに書くことはありません。gRPC は使いません。しくみと保証は [internals/control.md](../internals/control.md#transport-over-sil-kit-vehicle_silcontrol_silkit) の「Transport over SIL Kit (`vehicle_sil::control_silkit`)」にあります。

この接続を使うのは、`vehicle_sil_launch` の中の Hub です。`run --control <address>`（Control Server を持つビルドだけ）を付けると、Hub を gRPC の Control API としてクライアント（Python、CLI、GUI）に公開します。使い方は [control-api.md](control-api.md) の「ランチャーに接続する」です。

ECU が変数を公開するかどうかは、実行ファイルの `--describe` の出力でわかります（`control`: 通信の方式と、メッセージの形式のバージョン。[ecu-executable.md](ecu-executable.md) の「JSON の形式」）。そのため、公開しない ECU とバージョンの違う ECU は、照合の段階でわかります。

設定ファイルの `participants[].variables`（対応表）があれば、その participant の変数は、対応の後の名前と値で読み書きします（[変数の名前と値を合わせる](simulation-config.md#変数の名前と値を合わせるvariables)）。シナリオと Control API のクライアントが見るのは、対応の後だけです。

### 接続の状態（`state`）

接続の状態は participant ごとに 5 つで、結果の `participants[].control_link` と、イベント `control_link` に表示します。シミュレーションが始まった時点の状態で、後から変わっても書き直しません。`run` が hello を待たない participant（[始まる前の待ち](#始まる前の待ち)）では、始まった直後（全員が最初のステップに着いた時点）の状態です。

| `state` | 意味 | 変数の読み書き | 指摘 |
|---|---|---|---|
| `connected` | hello を受信し、コマンドを受け取れるという返事があった | できる | なし |
| `no_hello` | `--describe` の出力では公開するのに、待っても hello（か返事）が来なかった | この実行ではできない | 警告 `control-link-no-hello`（実行の指摘） |
| `version_mismatch` | メッセージの形式のバージョンが `vehicle_sil_launch` と違う | この実行ではできない | 警告 `control-link-version` |
| `not_offered` | 変数はあるが、`--describe` の出力では公開しない（`--no-control`、`control` のない古い vehicle-sil の実行ファイル） | できない | 注記 `control-link-not-offered`（照合の指摘） |
| `none` | 接続するものがない（変数がない古い vehicle-sil の実行ファイル、`describe: false`） | できない | なし |

- `version_mismatch` のバージョンは、`--describe` の出力のものか、受信した hello のものです。前者でわかれば照合の指摘、hello で初めてわかれば実行の指摘です。
- `not_offered` の ECU は待ちません。
- `--describe` の出力では公開しないのに hello を受信した participant は、`connected` です。
- どの状態でも、シミュレーションは動きます（`--strict` では警告が失敗です）。
- `vehicle_sil_launch` が変数を読み書きできるのは、メッセージの形式のバージョンが自分と同じ ECU の実行ファイルだけです。vehicle-sil 0.1.0 でビルドした ECU と新しいランチャー、新しい ECU と 0.1.0 のランチャーの組み合わせでは、ECU はシミュレーションに加わりますが、変数を読み書きできません。照合が `control-link-version` を出します。

### 始まる前の待ち

必須の participant がそろうと、全員が最初のステップの前で待ちます。その間に `run` は、次の条件を全部満たす ECU の hello と、「コマンドを受け取れる」という返事を待ちます。

- `--describe` の出力で、`vehicle_sil_launch` と同じバージョンの変数の接続を持つと言っている。変数がない ECU も含みます（`run` は、同じ接続でネットワークの送受信の数を読みます）。
- 必須で、無効にしていない。

`describe: false` の participant は待ちません。その participant が変数の接続を持つかどうかを、`run` は知る手段がないからです。hello が始まった後に届いた場合、`control_link` は `none` のままですが、`variables` の対応のうち合わないものは同じように指摘します（`variable-map-not-applied`）。

SIL Kit が participant を接続する順序から、hello はこの待ちが始まる前に受信しているので、ふつうは待ちません。接続を持つと言っているのに hello が来ない ECU がいるときだけ、最長 5000 ms 待ちます。待っている間に Ctrl+C か止めるコマンドが来れば、待つのをやめます。そろうのが `start_timeout_ms` の期限の間際だったときは、この待ちが `start_timeout_ms` の後に加わることがあります。

### 実行中の保証

時間を止めたとき（`--start-paused`、`pause`、`step` の後）、止まった仮想時刻 P より前に始まった各 ECU のステップの値と、書き込みの結果は、すべて受信しています。ちょうど P に始まるステップの分は、止まっている間に受信します。これに反して遅れて受信したメッセージがあれば、警告 `control-link-late-values` を出します。`ecu_main` で作った ECU では起きません。数は結果の `control_link.late_messages` にあります。

始まった後に参加した participant（`required: false`、自分で起動した実時間の Peer、同じ名前での起動し直し）は、hello の後、「コマンドを受け取れる」という返事を受信してから書けるようになります（ふつうは一瞬です）。それまでの書き込みは、送らずにすぐ Invalid で確定します。シミュレーションから抜け始めた participant（ライフサイクルが止まり始めた、失敗した）への書き込みも同じです。

### 通信量と認証

値は間引きません。ECU は Agent の `sample_period`（既定 10 ms の仮想時間）ごとに全変数を送信します。ECU が多く、変数が多く、速く動かすほど、量が増えます。重いときは、ECU の `sample_period` を大きくします。シナリオつきの実行では、シナリオが値を読む ECU は、`sample_period` にかかわらず、ECU のステップごとに送信します（[scenario.md](scenario.md#ecu-が値を送る頻度samples) の「ECU が値を送る頻度」）。

ECU と `vehicle_sil_launch` の間に認証はありません。registry に参加できる者は、ECU の変数に書けます（バスにフレームを送信できるのと同じです）。registry は既定で 127.0.0.1 だけで待ち受けます。

## 速度を指定して動かす（`speed`）

要求ファイルの `speed` か `run --speed` を指定すると、controller はタイムステップ（`time_step_ms`）ごとに、仮想時間を実時間に合わせます。`speed: 1` では、仮想時間 1000 ms に実時間で 1000 ms 以上かかります。実時間で動く機器と一緒に動かすとき、人が画面を見ながら操作するときに使います。

合わせるために待つだけなので、いちばん遅い participant より速くはなりません。最速（`max`）では合わせず、遅れも数えません。

シミュレーションの外につながる実行（`--connect`、または有効な `role: bridge` の participant）は、ここで指定した速さが何であっても、速さ 1 で動きます。`--time-policy free` を付ければ別です（[外につながる実行の時間](simulation-connect.md#外につながる実行の時間--time-policy)）。

実時間で動く機器は、シミュレーションを待ちません。シミュレーションが実時間に遅れると、機器から見た結果が変わります。そのため、遅れを次の定義で数えて報告します。

### 遅れの定義

| 言葉 | 意味 |
|---|---|
| 期限 | タイムステップ（仮想時刻 T に始まる controller のステップ）を始めてよい実時間 |
| 遅れ | タイムステップが実際に始まった実時間から、期限を引いたもの（負なら 0） |
| 遅れたタイムステップ | 遅れが `late_tolerance_ms`（既定は実時間の 10 ms）を超えたタイムステップ |
| ずれ | 遅れたタイムステップの遅れ（合計が `slipped_ms`） |

期限は、「基準の実時間 +（T − 基準の仮想時刻）÷ 速度」で決まります。基準は最初のタイムステップでとり、再開のたびにとり直します。途中で速度を数から数へ変えても、次のタイムステップの期限は動きません。どのタイムステップも、期限より前には始まりません。

タイムステップが始まるのは、controller が前のタイムステップを放し、そのタイムステップより前に始まる participant のステップが全部終わったと controller が知ったときです。遅れには、controller 自身が起きるのが遅れた分も入ります。機器からは区別がつかないためです。

遅れたタイムステップの後、シミュレーションは追いつこうとしません。そのタイムステップを新しい基準にして、そこから指定の速度で進みます。それ以後の仮想時間は、遅れた分だけ後ろにずれたままです。許容の内の遅れでは基準を変えないので、次のタイムステップで自然に取り戻します。

数える範囲は、基準をとった次のタイムステップから、最後のタイムステップ（`stop_at_ms` のタイムステップを含みます）までです。

| 場合 | 数え方 |
|---|---|
| 期限を過ぎても、まだ始まっていないタイムステップ | そのときまでの遅れで数えます。 |
| participant が止まったまま、時間切れ、失敗、停止で実行が終わった | その遅れは結果に残ります。 |
| 一時停止していた時間 | 数えません。 |
| 最速（`max`）の間 | どのタイムステップも遅れません。 |
| 最速にした時点で期限を過ぎていたタイムステップ | そのときの遅れを保ち、始まったときに 1 回だけ数えます（最速にしていた間の実時間は遅れに入りません）。 |
| そのタイムステップが始まる前に、数の速度に戻した | そのタイムステップの期限は「戻した時刻 − 保っていた遅れ」です。 |

### 遅れたときに、実時間で動く機器から見て起きること

あるタイムステップが 490 ms 遅れると、それ以後のメッセージは、すべて 490 ms 遅れて出ます。周期は変わりません（10 ms 周期のメッセージは、その後も 10 ms おきに出ます）。追いつこうとしないのは、追いつくと、たまった分（この例では約 49 周期分）のメッセージが数 ms の間にまとめて出て、受信する側の周期やタイムアウトの判定を乱すためです。

遅れたタイムステップの数は、遅れが起きた回数です。1 回の遅いステップは、どれだけ長くても遅れたタイムステップ 1 つです。ECU のステップがいつも実時間に間に合わないシミュレーションは、ずれ続けます。全体でどれだけ遅れたかは、`slipped_ms` と `actual_speed` でわかります（かかった実時間は、仮想時間 ÷ 速度 に `slipped_ms` を足したものより短くなりません）。

1 つのタイムステップの遅れ（`max_late_ms`）は、大きめに出ることがあります。participant があるステップを終えてすぐ次のステップに入ると、終わったことは次のステップの後で controller に伝わります。controller はその分（最大で、その participant の 1 ステップにかかる実時間）だけ遅く知ります。小さく出ることはありません。

そのため、ステップの計算が続けてステップの枠（ステップ幅 ÷ 速度 の実時間）をはみ出す ECU では、許容が、次の 1 ステップの計算時間の分だけ小さくなります。大きめに測った遅れが許容を超えると、そのタイムステップは遅れたタイムステップになり、基準をとり直すので、以後は実際にその分だけずれます。こういう ECU があるときは、`late_tolerance_ms` を「機器が待てる時間 + ECU の 1 ステップの計算時間」を目安に決めます。

### タイムステップと ECU のステップ

合わせるのはタイムステップの境目だけです。仮想時刻 T に始まる ECU のステップは、T 以後の最初のタイムステップの期限に動きます。タイムステップの間に始まるステップは、次のタイムステップの期限に、まとめて動きます。T にあたる実時間より遅くなり、早くはなりません。

遅くなる量は、最大で「タイムステップ −（タイムステップと ECU のステップ幅の最大公約数）」です。この量は遅れの数には入りません。結果の `timing` の `step_delay_ms` にあります。

| タイムステップ | ECU のステップ幅 | 遅くなる量の最大 |
|---|---|---|
| 10 ms | 1 ms | 9 ms |
| 10 ms | 15 ms | 5 ms |
| 10 ms | タイムステップの倍数 | 0 |

自動刻みは、10 ms、動作する ECU の実行周期、Run の停止時刻（指定時）の最大公約数です。周期は `--describe` から取得します。速度とシナリオの有無を変えても、同じネットワークと停止時刻であれば刻みは同じです。

| ECU のステップ幅 | タイムステップ |
|---|---|
| 10 ms と 5 ms | 5 ms |
| 4 ms と 6 ms | 2 ms |
| 20 ms だけ | 10 ms |
| ステップ幅がわからない participant（`describe: false`）がある | 1 ms |
| 最大公約数が 1 ms の倍数でない | 1 ms |

`time_step_ms` を書いたときは、その値を使います。速度の指定があり、ECU のステップがタイムステップの境目で始まらないときは、警告 `coarse-time-step` を出します。警告には、最大で何 ms 遅れてまとまるかと、何と書けばよいかを書きます。

`check` と `run` の両方が指定速度で刻みの警告を出します。最大速度で始めた Run も、速度変更でペーシングを始めたときに警告を出します。

ECU が 5 ms と 10 ms で動き、停止時刻を 1003 ms とした場合、自動刻みは 1 ms で、1003 ms で止まります。`time_step_ms: 5` なら、起動前に `stop-not-on-step` になります。


### どの速さまで出せるか

ECU を作る前に速さを見積もり、作った後に確かめます。仮想時間の 1 秒にかかる実時間は、次の 3 つの和が目安です。

| 部分 | 何で決まるか |
|---|---|
| 基盤の費用 | 時刻の同期。participant の数が多いほど、ECU のステップとタイムステップが細かいほど増えます。 |
| いちばん遅い ECU の計算 | ECU の各ステップで、そのステップの計算がいちばん長い ECU の時間を、1 秒分のステップについて足したもの。ECU の計算は並んで動くので、ステップごとに足すのはいちばん遅い 1 つだけです。 |
| シナリオの書き込み | その 1 秒のシナリオの書き込み（下を参照）。 |

出せる速さの目安は、1 秒 ÷ その実時間です。速さ 1 には、それが 1 秒より短いことが要ります。

基盤の費用は、同じ数の participant、同じステップの長さで、計算の軽い ECU（たとえばテンプレートの ECU）を使い、`--speed max`、シナリオなしで動かして測ります。JSON の結果（`run --json`）の `timing` から、仮想時間の 1 秒にかかる実時間は `wall_ms` ÷ `sim_ms` × 1000 ms です。実際の ECU ができたら、同じ構成を `--speed max` で動かします。その `actual_speed` が、この PC でその構成に設定できる速さの上限です。見積もりより、測った値を信じます。

participant が多いと、ほかの ECU を待つ間に CPU が省電力の状態に入ります。そこから戻る時間や、CPU のコアの種類（性能コアと効率コア）の違いで、実時間が見積もりより 1〜5 割ほど長くなることがあります。PC と OS の電源の設定（高性能のプロファイル）で変わります。これは計算機の性質で、実際に使う環境でも同じです。速さは、実際に使う PC で確かめます。

シナリオの同じ時刻の書き込みはまとめて送り、ECU が受け取るのを 1 回だけ待ちます。書き込みが多い時刻、書き込みを受ける ECU が多い時刻は、長くなります。条件（`expect` など）が読む ECU は、自分の毎ステップに値を送ります。速さが足りないときは、書き込みの間隔を粗くするか、条件が読む ECU を減らします。

### 遅れたときの警告と対処

遅れたタイムステップが 1 つでもあれば、警告 `behind-real-time` を出します（`--strict` では失敗）。数は、結果の `timing`、人向けの出力の `time:` の行、`serve [--once]` の `time` イベントにあります。

遅れたときは、速度を下げるか、遅い原因を探します。

| 原因 | 対処 |
|---|---|
| 1 ステップの計算が重い ECU がある | そのステップを軽くします（ステップ幅を大きくしても、1 ステップが重ければ遅れは減りません）。 |
| 小さいステップの ECU が多くて、同期の回数が多い | ECU のステップ幅と `time_step_ms` を大きくします。 |
| どの participant が遅いかわからない | ECU を 1 つずつ無効にして（`--disable`）比べます。その速さが出せるかどうかは、[どの速さまで出せるか](#どの速さまで出せるか)で確かめます。 |

`vehicle_sil_launch` は、どの participant が遅いかを知りません。SIL Kit は、各 participant のステップにかかった時間を controller に伝えないためです。

`late_tolerance_ms` の既定の 10 ms は、実時間で動く機器のタイムアウトに比べて十分小さく、OS のタイマーの揺れより十分大きい値として選んでいます。実時間の長さで、タイムステップと速度によりません。機器が待てる時間に合わせて変えます。

### 一時停止、ステップ実行、速度の変更

一時停止、ステップ実行、途中での速度の変更は、標準入力のコマンドと、Control Server（`--control`）のクライアントの呼び出しでします（[標準入力のコマンド](simulation-events.md#標準入力のコマンドrun---stdin-commands)）。

`run --start-paused` は、全員がそろったら仮想時間 0 で止まり、`resume` か `step` を待ちます。`--stdin-commands` か `--control` と一緒に使います。

| 一緒に付けた引数 | 止まる所 |
|---|---|
| `--stdin-commands` だけ | 時刻 0 のステップを実行してから止まります。 |
| `--control` がある | 時刻 0 のステップの前で止まります。 |

シナリオつきの実行（`--scenario`）でも、これらのコマンドと呼び出しを受け付けます。シナリオは仮想時間だけで書き込み、判定するので、シナリオの結果は変わりません（[scenario.md](scenario.md) の「実行中に変数を見る」）。`--start-paused` は `--scenario` と一緒に使えません。

`--connect` があると、実機のバスの機器はシミュレーションと一緒に止まらず、速さも変わりません。`--time-policy free` を付けなければ、`--start-paused` と 1 以外の `--speed` は断られます。実行中に止める、ステップで進める、速さを変えるコマンドも同じです（[外につながる実行の時間](simulation-connect.md#外につながる実行の時間--time-policy)）。

## バスを外につなぐ（`--connect`）

`--connect`、`--time-policy`、ブリッジの起動と停止、フレーム数（`outside[]`）、リンクとバスの状態、共有デバイス、`vehicle_sil_launch connections`（`connections --json`）の詳細は [simulation-connect.md](simulation-connect.md) に移動しました。

- ECU より先に `bridge.<network>` として起動し、`connect-failed` / `connect-lost` で中断する仕組み → [simulation-connect.md](simulation-connect.md)
- 実時間の維持（`realtime`）と仮想時間の解放（`--time-policy free`） → [外につながる実行の時間（`--time-policy`）](simulation-connect.md#外につながる実行の時間--time-policy)
- この PC でつなげる先を調べる（`vehicle_sil_launch connections`） → [つなげる先の一覧（`vehicle_sil_launch connections`）](simulation-connect.md#つなげる先の一覧vehicle_sil_launch-connections)
- フレーム数、リンク・バス状態の指摘、共有デバイスの扱い → [外のバスとやりとりしたフレームの数](simulation-connect.md#外のバスとやりとりしたフレームの数)、[リンクとバスの状態](simulation-connect.md#リンクとバスの状態)、[別の実行も使っているデバイス](simulation-connect.md#別の実行も使っているデバイス)

## 要求ファイル（`--request`）

要求ファイルには、何を走らせるかを書きます。機種、シナリオとそのパラメーター、外す participant と手で起動する participant、ネットワークを外のどこにつなぐか、速さです。`check` と `run` が `--request <file>` で読みます。`connections --request <file>` は、走らせる前に、その先がこの PC にあり使えるかを答えます（[つなげる先の一覧](simulation-connect.md#つなげる先の一覧vehicle_sil_launch-connections)）。1 台の PC や 1 種類の実行でいつも同じものを書き（例: 試験台のアダプター）、設定ファイルは全員で同じものを使います。

例として、ネットワーク `ETH_EXT` と `CAN1` を持つ試験台の設定ファイルの場合です（例の設定ファイルのように、どちらも持たない設定ファイルでは、`check` が 2 つとも使われないと注意し、何もつなぎません）。

```json
{
  "vehicle_sil_run_request": 1,
  "connect": { "ETH_EXT": "enp3s0", "CAN1": "physical:1" }
}
```

```sh
vehicle_sil_launch run simulation.yaml                                           # SIL Kit only
vehicle_sil_launch check --request bench.json simulation.yaml                    # what the next line would run
vehicle_sil_launch run --request bench.json simulation.yaml                      # connected as bench.json says
vehicle_sil_launch run --request bench.json --connect CAN1=none simulation.yaml  # this run: CAN1 on SIL Kit only
```

- 欄ごとに、引数がファイルより優先されます（[引数と要求ファイルを一緒に使う](#引数と要求ファイルを一緒に使う)）。
- ランチャーが読むのは、`--request` で指定したファイルだけです。設定ファイルの隣、作業ディレクトリ、ホームディレクトリ、環境変数から探すことはありません。
- `check --request` は、`run --request` と同じ要求を照合します（[時間のロック](simulation-connect.md#外につながる実行の時間--time-policy)に関わる速さ、`start_paused`、`after_scenario` と、`after_scenario: "pause"` に `scenario` があり `stop_at_ms` がないことも含みます）。先に照合してから実行します。`run` だけが見る規則が 1 つあります。`start_paused` と `after_scenario: "pause"` には `--stdin-commands` か `--control` が要る、という規則です（どちらも `run` だけの引数のため）。
- `test` は、ケース間で共有できる実行設定（`variant`、`params`、`disable`、`enable`、`connect`、`time_policy`、`speed`、`strict`、`stop_at_ms`、`late_tolerance_ms`）と無害な既定値（`start_paused: false`、`after_scenario: "stop"`、`record: []`、`record_events: false`、`record_can: false`、`manual: []`）を含む要求ファイルを受け付けます。一括実行と相容れない設定（`scenario`、`case`、空でない `manual`、`start_paused: true`、`after_scenario: "pause"`、`samples`、空でない `record`、`record_after_fail_ms`、`record_events: true`、`record_can: true`）は使い方の誤り（終了コード 4）で拒否します。CLI 引数が要求ファイルの欄を上書きします（`--strict=false`、`--time-policy realtime`、`--variant`、`--param`、`--disable`/`--enable`、`--stop-at-ms` を含む）。`--request` 由来の未使用パラメーターは注記 `request-params-unused` を出力します（CLI `--param` の未使用は引き続き使い方の誤りです）。
- ファイルは JSON で書きます。ランチャーはそれより緩い書き方を読めることがありますが、約束しません。スキーマと、このファイルを読むほかのツールは、JSON だけを受けます。
- ファイルの間違い（知らないキー、2 回書いたキー、型の違う値、`null`、別の版）は、ファイル名と行を示す使い方の誤り（終了コード 4）で、照合も起動もしません。指定しないキーは書きません。
- JSON Schema は [schema/run-request.schema.json](../../schema/run-request.schema.json) です。`"$schema"` にそのパスを書いたファイルは、エディターが補完と検査をします。
- ランチャーを呼ぶ側が決めるものは、ファイルに書けません。設定ファイル、`--log-dir`、`--timeline`、`--timeout-ms`、`--control`、`--stdin-commands`、`--json` は引数だけです。
- `examples/ecu_main/requests/throttle_step.json` は、例の要求ファイルです（`vehicle_sil_launch run --request requests/throttle_step.json simulation.yaml`）。

### 要求ファイルのキー

| キー | 値 | 同じ意味の引数 |
|---|---|---|
| `vehicle_sil_run_request` | `1`（必須） | |
| `$schema` | エディターのための、スキーマのパスか URL です。ランチャーは読み飛ばします。 | |
| `variant` | 文字列 | `--variant` |
| `params` | パラメーターの名前から値（数、`true`・`false`、文字列）への対応。静的または動的シナリオを実行するときに使います。 | `--param` |
| `scenario` | シナリオのファイルのパス。相対パスは、設定ファイルのディレクトリから読みます。 | `--scenario` |
| `case` | 照合・実行するシナリオの名前付きケース（`cases:` の名前）。`scenario` が必須です。 | `--case` |
| `allow_scenarios` | `true` または `false`（既定 `false`）。自由実行中に標準入力の `run_scenario` コマンドを受け付けます。`scenario` とは併用できず、`run` では `--stdin-commands` が必須です。 | `--allow-scenarios[=true\|false]` |
| `samples` | 自由実行での毎ステップ採取の選択: `"every_step"`（任意 participant の必須昇格や `time_step_ms` 変更を行わず、有効・記述済み・対応済みの全仮想時刻 participant に適用）または空でない participant 名の一覧（`--timeline` 付きの `record` や `allow_scenarios` との和集合）。`scenario` や `test` とは併用できません。省略時は既定の選択を維持します。 | 要求 JSON / `serve` `intent` 専用（CLI 引数なし） |
| `disable` | participant の名前の一覧 | `--disable` |
| `enable` | participant の名前の一覧 | `--enable` |
| `manual` | participant の名前の一覧 | `--manual` |
| `connect` | ネットワーク名ごとに接続先を指定します。接続先は文字列です。Ethernet では、文字列の `physical` と `virtual` を個別に省略できるオブジェクトも使えます。SIL Kit 内だけで通信する場合は `"none"` を指定できます。 | `--connect`、`--connect-virtual` |
| `expect_xl` | 省略できます。指定するときは `connect` の全 Vector XL ネットワーク名に、一覧で選んだチャンネルの `[hw_type, hw_index, serial, hw_channel]`（符号なし32ビット整数4個、serial は0も可）を対応させます。設定にあるネットワークごとに異なるチャンネルを指定します。ブリッジはポートを開く前に4値を照合します。指定時は `--connect` で固定した接続先を上書きしたり、XL の接続先を追加したりできません。 | — |
| `time_policy` | `"realtime"` か `"free"` | `--time-policy` |
| `speed` | 0.000001 から 1000000 の数か `"max"` | `--speed` |
| `start_paused` | `true` か `false`。`run` では、続ける手段として `--stdin-commands` か `--control` も要ります。 | `--start-paused[=true\|false]` |
| `stop_at_ms` | 自動停止する仮想時刻（1～10^12 ms の整数）。省略時は自動停止なし。 | `--stop-at-ms` |
| `late_tolerance_ms` | 実時間の遅延許容値（0～10^12 ms の整数）。既定は 10 ms。 | 要求 JSON / `serve` `intent` 専用（CLI 引数なし） |
| `strict` | `true` か `false` | `--strict[=true\|false]` |
| `after_scenario` | `"stop"`（既定: シナリオ終了で停止）または `"pause"`（シナリオ成功時に一時停止して手動制御へ引き継ぐ。`scenario` が必須で、`stop_at_ms` とは併用できず、`run` では `--stdin-commands` か `--control` が必要） | `--after-scenario` |
| `record` | シナリオの判定に影響せず `--timeline` にサンプリング記録する `"<participant>.<variable>"` の一覧 | `--record` |
| `record_after_fail_ms` | 通常の判定失敗または待ち時間切れの後に、受動的なサンプル記録を `--timeline` へ続ける仮想時間（1 から 600000 ms の整数）。`scenario` が必須です。 | `--record-after-fail-ms` |
| `record_events` | `true` か `false`。仮想時刻付きの構造化 ECU イベント（`Ecu::log()` / `control::Agent::log()`）を上限付きで `--timeline`（`events[]`）へ記録します。生の `stdout`/`stderr` パイプは実時間のみで含みません。 | `--record-events[=true\|false]` |
| `record_can` | `true` か `false`。受動的な受信専用の SIL Kit CAN オブザーバーで、仮想時刻付き CAN フレームを上限付きで `--timeline`（`can_frames[]` と併設の `.canlog` バイナリリングログ）およびライブ Control Server / イベントストリームへ記録します。根拠のある仮想時刻は時刻同期 participant に適用され、`timestamp < 0` で届くフレーム（例: コントローラーの初回ステップ前）は仮想時刻を捏造せず破棄して件数を記録します。仮想時刻が動き始めた後（`t >= 0`）に非同期送信元や外部ブリッジが送るフレームには、SIL Kit がコントローラーの現在ステップ時刻を付与します。 | `--record-can[=true\|false]` |
| `can_max_bytes` | C++ バイナリ CAN リングバッファおよび併設 `.canlog` ファイルのバイト予算（`65536..4294967296`、既定 `67108864` = 64 MiB）。`record_can: true` が必須です（`test` では拒否されます）。 | `--can-max-bytes` |
| `faults` | CAN の選択的な通信障害ルールの配列（`network`、`participant`、任意の `controller`、`direction`: `"tx"`/`"rx"`/`"both"`、`from_ms`、`until_ms`）。Run 実行時に `simulation.yaml` およびシナリオファイルの `faults` と統合されます。 | 要求 JSON / `serve` `intent` 専用（CLI 引数なし） |

### 引数と要求ファイルを一緒に使う

欄ごとに、引数がファイルに勝ちます（`--flag=false`、`--after-scenario stop`、`--time-policy realtime` による双方向の上書きを含みます）。

| キー | 同じものを引数でも指定したとき |
|---|---|
| `variant`、`scenario`、`case`、`speed`、`time_policy`、`stop_at_ms`、`after_scenario`、`record_after_fail_ms`、`can_max_bytes` | 引数が、ファイルの値を置き換えます（例: `--after-scenario stop` は `"after_scenario": "pause"` を上書きし、`--time-policy realtime` は `"time_policy": "free"` を上書きします）。 |
| `start_paused`、`strict`、`record_events`、`record_can`、`allow_scenarios` | 双方向に上書きします。`--<flag>` または `--<flag>=true` で有効に、`--<flag>=false` で要求ファイルが `true` でも無効にできます（例: `--strict=false`、`--start-paused=false`、`--record-events=false`、`--record-can=false`、`--allow-scenarios=false`）。 |
| `connect` | `--connect` と `--connect-virtual` は、指定したネットワークのファイル内の接続先をまとめて置き換えます。`--connect <network>=none` だけを指定すると、この実行では両方の接続先を外します。 |
| `params` | 名前ごとです。`--param <name>=<value>` は、そのパラメーターのファイルの値を置き換えます。ほかは残り、照合の JSON の `from` は `request_file` です。 |
| `disable`、`enable`、`manual` | ファイルの名前と引数の名前を合わせます。同じ名前で食い違うとき（ファイルの `disable` と `--enable`、ファイルの `enable` や `manual` と `--disable`、ファイルの `disable` と `--manual`）は、引数が勝ちます。 |
| `record` | ファイルの変数名の後ろに `--record` 引数を結合し、最初に現れた順を保って重複を除きます。 |

ファイルの `scenario` と、`params` のパラメーターを外す引数はありません（`--scenario` と `--param` は置き換えるだけです）。それらのない実行には、それらを書いていない要求ファイルを使います。`late_tolerance_ms`、`samples`、`faults` には CLI オプションがなく、要求ファイルまたは `serve` `intent` で指定します（`faults` は `simulation.yaml` やシナリオファイルにも書けます）。

要求ファイルが引数と違うところ:

| 場合 | 引数 | 要求ファイル |
|---|---|---|
| シナリオの相対パス | 作業ディレクトリから | 設定ファイルのディレクトリから |
| つなぐネットワークが設定ファイルにない | 誤り `connect-network` | 注記 `connect-network-unused` を出して、そのネットワークを外します（1 つのファイルを複数の設定ファイルで使うため） |
| シナリオにないパラメーター | 使い方の誤り | ファイルが自分でシナリオを書いているときは使い方の誤り（`params idle_rmp in bench.json: …`）。そうでないとき（シナリオは `--scenario` からで、ファイルのシナリオを置き換えます）は無視して、注意 `request-params-unused` を出します（1 つのファイルを複数のシナリオで使うため） |
| シナリオなしのパラメーター | 使い方の誤り | 無視して、注意 `request-params-unused` を出します（1 つのファイルを、シナリオのある実行とない実行で使うため） |
| `--timeline` なしの `run` での記録オプション（`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`） | 使い方の誤り（終了コード 4。`--record-can` / `--can-max-bytes` は `--control` 指定時は `--timeline` なしでも許可され、`--record-events=false` / `--record-can=false` は該当しません） | 許可され、注記 `request-record-unused` を出します（`--control` 指定時の `record_can` / `can_max_bytes` では省略。`--strict` で失敗にせず、`check` では出力されません） |

`disable`、`enable`、`manual` の participant が設定ファイルにないときは、引数のときと同じく、ファイルから来ても使い方の誤りです。文はキーとファイル名を書きます（`manual Engine in bench.json: …`）。

ファイルから来た値についての文は、引数の名前ではなく、キーとファイル名を書きます（`speed 5 in bench.json is refused`）。ファイルがつなぐネットワークを外して走らせる方法は、ファイルの `connect` から外すか `--connect <network>=none` を渡す、と書きます。ファイルに `"time_policy": "free"` があるときは、注記 `outside-not-real-time` にもファイル名が出ます。そのファイルを使う全員の時間のロックを外すためです（[外につながる実行の時間](simulation-connect.md#外につながる実行の時間--time-policy)）。

## CAN 選択通信障害注入

Run に 1 件以上の CAN 障害ルールが宣言されている場合（`simulation.yaml`、シナリオファイル、要求ファイル／`serve` `intent` の `faults` を統合）、ランチャーは `vehicle_sil_can_bus_simulator` を Run 単位の協調 participant として自動的に起動・管理し、ルール別の適用実績を `--timeline`（`faults[]`、[timeline.md](timeline.md)）および Events v4（`"fault"` イベント、[simulation-events.md](simulation-events.md)）へ記録します。障害ルールが 0 件の Run では `vehicle_sil_can_bus_simulator` を起動しません。

また、実行中に特定 1 本のバス `<net>`（CAN、LIN、Ethernet）だけを方向別に抜線・再接続したい場合は、シナリオ `steps:` の `set:`（`wait_until` 後の条件連動抜線を含む）、Python Control SDK、またはブラウザ GUI の通常変数操作から、ECU の組み込み Control 変数 `ecu.bus.<net>.connected`（`both`）、`ecu.bus.<net>.tx`、`ecu.bus.<net>.rx` に `false` / `true` を書き込みます（[ecu-executable.md](ecu-executable.md#組み込みのバス接続変数) の「組み込みのバス接続変数」）。

### バス側 `faults` と ECU 側ゲートの使い分け

| 観点 | バス側 `faults`（`vehicle_sil_can_bus_simulator`） | バス別 ECU ゲート（`ecu.bus.<net>.{connected,tx,rx}`） | 全バス一括切断（`ecu.connected`） |
|---|---|---|---|
| 対象バス | CAN のみ（ネットワーク・participant・任意コントローラー） | 特定 1 バス `<net>`（CAN、LIN、Ethernet） | ECU の全バス一括 |
| 発火方法 | 実行前に宣言する固定仮想時刻区間 `[from_ms, until_ms)` | 実行中に動的操作: シナリオ `steps:` の `set:`（`wait_until` 後を含む）、Python SDK、GUI の通常変数操作 | 実行中に動的操作: シナリオ `steps:` の `set:`、Python SDK、GUI の通常変数操作 |
| `vehicle_sil_can_bus_simulator` 起動 | あり（Run 単位） | なし | なし |
| `T1` → `T2` の遮断区間 | 模擬ワイヤ時刻上の `[T1, T2)`（`step_sim` 境界） | TX・RX とも対称な `[T1, T2)`（ステップ `T` のポート受信前に適用） | TX: `[T1, T2)`、RX: `(T1, T2]`（ステップ `T` のポート受信後に適用） |
| 再接続時の J1939 `announce_again()` | なし | なし | あり（`NetworkOptions::on_reconnect` に従う） |
| 非 `ecu_main` / `--no-control` participant | 対象可 | Control リンクが必要 | Control リンクが必要 |

### 送信完了通知（`TxConfirmation`）と送信バッファ詰まりの使い分け

`ecu.connected = false`、バス別の送信ゲート遮断（`ecu.bus.<net>.connected = false` または `ecu.bus.<net>.tx = false`）、または `vehicle_sil_can_bus_simulator` での送信側遮断（`direction: tx` または `both`）のあいだ、`RawChannel` や `eth::Channel` などのチャネル層はステップ末に `TransmitEvent::Failed` のみを返し、`TransmitCompleted`（`TxConfirmation`）を返しません。

- そのため、`TxConfirmation` 待ちで送信メールボックス／スロットを解放する組込み ECU・統合 DLL や、無限リトライを行う送信実装では、TX 遮断中に送信側バッファが詰まり得ます。
- 送信側バッファを詰まらせずに受信側の通信タイムアウトや途絶検出を検証したい場合は、送信側の `tx` 遮断ではなく、受信側 participant への `rx`-only 遮断（`faults` の `direction: rx` または `ecu.bus.<net>.rx = false`）を使ってください。`ecu.bus.<net>.rx = false` は受信フレームだけを破棄し、自 ECU の送信・`TransmitCompleted`（`TxConfirmation`）・`outstanding` 管理には一切影響しません。

### CAN 選択通信障害の制約事項

- **Tap 配置の非対称性**: 受動的なバス記録（`--record-can` / `can_frames[]`）は模擬バス上の観測であり `can_frames[]` を改変しません。`tx` 遮断でキャンセルされたフレームはバスへ出ない一方、特定の受信側のみを `rx` 遮断したフレームはバス上に現れ、対象外の受信側へ届きます。反対に、ECU 内の `TapPort` は `vehicle_sil_can_bus_simulator` ではなく ECU と SIL Kit ポートの境界に配置されます。
- **`1 × step_sim` の因果遅延**: `vehicle_sil_can_bus_simulator` は協調 `time_step_ms`（`step_sim`）境界で CAN フレームを解決するため、送信フレームの配送には `1 × step_sim` の因果遅延が生じ、障害区間の境界も `step_sim` に量子化されます。
- **`CanBusSimulator` と ECU 側ゲートの併用時の注意**: 同じ Run で `vehicle_sil_can_bus_simulator` が動いているときに `T1` で ECU 側の TX ゲート（`ecu.bus.<net>.{connected,tx} = false` または `ecu.connected = false`）を閉じると、`T1` 以降の新たな送信は止まりますが、`T1` より前に送信されて既に `CanBusSimulator` 内の FIFO へ入っているフレームはシミュレーター側に残存し `T1` 以降に配送され得ます。`T1` 時点でシミュレーター内キューや境界またぎフレームも確実にキャンセルしたい場合は、バス側 `faults` ルールを使ってください。
- **J1939 `announce_again()` の差異**: `ecu.connected` を `false` → `true` に戻す再接続では J1939 の `announce_again()`（アドレスクレーム再送）が自動で走ります。これに対し、バス別ゲート（`ecu.bus.<net>.{connected,tx,rx}` の `false` → `true`）の再接続や `vehicle_sil_can_bus_simulator` 上の選択障害（`faults`）区間終了時には `announce_again()` は自動で発火しません。
- **J1939 TP RTS/CTS（`T2`/`T3`）の継続**: 選択的な CAN 遮断中も、進行中の J1939 Transport Protocol RTS/CTS セッションはシミュレーターによってリセットされず、`T2`/`T3` タイマーは仮想時間に従って進み通常のタイムアウト・中断処理を行います。

## 止め方

シミュレーションが終わったら（中断と Ctrl+C のときも）、次の順に participant を終了させます。

1. 必須の participant が自分で終わるのを、`stop_timeout_ms` まで待ちます（ecu_main の実行ファイルは、シミュレーションが終われば自分で終わります）。
2. まだ動いている participant に、止まるよう求めます（Linux: その participant のプロセスグループに SIGTERM。Windows: そのプロセスグループに Ctrl+Break）。`required: false` の participant は、ここで止めます（警告にしません）。必須の participant はエラーです（`did-not-end`）。
3. さらに `stop_timeout_ms` まで、止まるよう求めた participant と、それが起動したプロセス（プロセスグループ、Windows ではジョブオブジェクト）が終わるのを待ちます。残ったものを、それが起動したプロセスごと強制終了します（Linux: プロセスグループに SIGKILL。Windows: ジョブオブジェクトの終了）。
4. 自分で終わった participant でも、それが起動したプロセスが残っていれば終了させ、警告にします（`left-processes`）。

| 場合 | 違い |
|---|---|
| 利用者が起動する（manual の）participant | どの手順も適用しません（[participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)の「止め方」）。 |
| シミュレーションが始まらなかった | 1 を飛ばして 2 からです（その participant のエラーにはしません）。 |
| Windows で `vehicle_sil_launch` にコンソールがない | Ctrl+Break を送信できないので、2 の代わりにすぐ強制終了します（メッセージにそう書きます）。 |
| 止める要求の 2 回目（Ctrl+C か `stop` コマンドをもう 1 回）、または 1 の間に来た要求 | 待ちを飛ばします。participant にすぐ止めるよう頼み、終わらないものを強制終了します。こうして強制終了した participant は `did-not-end` になりません（頼んだ側が待たないことを選んだため）。何が頼んだかによらず、注記 `ended-by-force` と結果の `message` が名前を書きます。結果と終了コードは変わりません。 |

ecu_main の実行ファイルは、始まる前に止まるよう求められると、すぐに終わります（[ecu-executable.md](ecu-executable.md)）。

各 participant は、自分のプロセスグループ（Windows ではプロセスグループとジョブオブジェクト）で動きます。端末の Ctrl+C は `vehicle_sil_launch` だけが受け取り、participant は受け取りません。Windows で `vehicle_sil_launch` にコンソールがないとき（participant と共有するコンソールがないとき）、participant は、コンソールの窓を開かないように起動します。

### `run` 自身の接続を閉じる

participant を終了させた後、`run` は自分の SIL Kit の接続（ECU の変数との接続、controller、registry）を閉じてから、結果を書きます。期限は、5 秒に、`stop_timeout_ms` と 5 秒の長い方を足した時間です。期限のうちに閉じなければ、待つのをやめ、警告 `connection-not-closed` を追加して結果を書き、接続を閉じないままプロセスを終えます。結果と終了コードのルールは変わりません。

この待ちも、Ctrl+C か `stop` のコマンドをもう 1 回送ると打ち切ります。打ち切ったときは、そう 1 行書いて、同じように終えます。求められたとおりなので、指摘にはしません。

## 中断（Ctrl+C）

Ctrl+C（SIGINT）、SIGTERM、SIGHUP（Windows: Ctrl+C、Ctrl+Break）を受けると、`vehicle_sil_launch` はシミュレーションを順に止め（controller の stop）、上の止め方で participant を終了させ、結果に中断を書いて、終了コード 130 で終わります（participant が自分で終わるのを待つ間、つまり[止め方](#止め方)の 1 の間に来た中断でも同じです）。それより後に来た中断は、結果も終了コードも変えません（[実行の終わり方](#実行の終わり方endokmessage)を参照）。`--stdin-commands`（または `serve`）の標準入力の終わりと、`serve [--once]` の閉じた標準出力も同じ扱いです（ランチャーを起動したプログラムがいなくなった）。コマンド（`{"command":"stop"}`、Control API の `Stop`）で止めた実行は、中断ではありません。[実行の終わり方](#実行の終わり方endokmessage)を見てください。

| 受けた時点 | すること |
|---|---|
| 照合の間 | 照合が終わってから中断します（何も起動しません）。 |
| 始まる前 | participant を止めます。 |
| シミュレーションが終わった後、participant が自分で終わるのを待っている間 | その待ちをやめて、止まるよう求めます（止め方の 2）。 |
| 2 回目 | 待つのをやめて、残っている participant をすぐに強制終了します。 |

| シグナルなど | 扱い |
|---|---|
| `vehicle_sil_launch` を起動した側が無視するように設定したシグナル（`nohup` の SIGHUP など） | 無視したままです。 |
| 端末の Ctrl+Z（SIGTSTP） | `vehicle_sil_launch` だけを止めます。 |
| Windows でコンソールを閉じる | participant にも届き、Windows が数秒でプロセスを終了させます。 |

Ctrl+Z では、participant は別のプロセスグループなので動き続け、registry と controller だけが止まります。Windows でコンソールを閉じたときは、Ctrl+C と違ってプロセスグループに関係なくコンソールにつながるすべてのプロセスに同時に届くため、`vehicle_sil_launch` が知る前に participant がシミュレーションを止めたり `0xC000013A` で終わったりして、実行が `failed` で終わるか結果を書けないことがあります（participant はジョブオブジェクトが終了させます）。順に中断するときは Ctrl+C を使います。

プログラムから `vehicle_sil_launch` を動かすときは、`--stdin-commands` を付けて、標準入力に `{"command":"stop"}` を書くか、標準入力を閉じると、Ctrl+C と同じように順に止まります（[プログラムから使う](simulation-events.md)）。シグナルも Ctrl+Break も送信できない、コンソールのない Windows の `vehicle_sil_launch` も、これで順に止められます。シミュレーションを止めると、ecu_main の実行ファイルは自分で終わります。自分で終わらない participant は、Ctrl+Break を送信できないので、止め方の 2 の代わりにすぐ強制終了します。

## participant を残さないこと

`vehicle_sil_launch` は、終わる前に、起動したすべての participant を終了させます。participant は、標準入力（空）、標準出力、標準エラー（`vehicle_sil_launch` が読むパイプ）のほかに、`vehicle_sil_launch` のファイルやハンドルを継承しません。

| OS | `vehicle_sil_launch` が強制終了されたとき（SIGKILL、クラッシュを含む） |
|---|---|
| Windows | participant とそれが起動したプロセスは終わります。 |
| Linux | participant は SIGKILL を受けますが、participant が起動したプロセスは残ることがあります。 |
| Linux 以外の POSIX | 対象にしていません（participant が残ります）。 |

- Windows: participant はそれぞれジョブオブジェクト（最後のハンドルが閉じたら、中のプロセスを終了させる）に入ります。`vehicle_sil_launch` がどう終わっても同じです。
- Linux: participant は、`vehicle_sil_launch` が終わると SIGKILL を受けます（親が終わったときのシグナル）。強制終了されたときに participant が起動したプロセスが残るのは、止め方の 3 と 4 が動かないためです。
- Linux: participant のプロセスグループを抜けたプロセス（`setsid()` などを呼んだもの）は、どの場合も終了させられません。
- Linux 以外の POSIX には、親が終わったときのシグナルがありません。

## 待ち受けるアドレス

SIL Kit の participant は、ほかの participant からの接続を待ち受けます。どのアドレスで待ち受けるかは、registry の URI のホストがループバックのアドレスかどうかで決まります。

| registry の URI のホスト | participant が待ち受けるアドレス | ほかの PC からの接続 | Windows のファイアウォール |
|---|---|---|---|
| ループバックのアドレス（`registry_uri` を書かない実行は、いつもこれ） | ループバックのアドレスだけ | できません。 | 待ち受けてよいかを尋ねません。 |
| ループバックでないアドレス（`silkit://0.0.0.0:8500` など） | SIL Kit の既定のとおり、全部のアドレス | できます。 | 下の「Windows のファイアウォール」 |

この表が当てはまるのは、vehicle-sil が SIL Kit の設定を作る participant です。ecu_main の実行ファイル、`ParticipantRuntime` や `Simulation` を使うプログラム、`vehicle_sil_can_bus_simulator`、Vector XL のブリッジ、`run` の controller がそうです。

ループバックのアドレスだけで待ち受けるとき、TCP は `127.0.0.1` です（URI が `::1` なら `::1`）。Windows 以外では、ほかに一時ディレクトリの local-domain ソケットでも待ち受けます。

ループバックの実行では、`run` と `serve` は管理下の子プロセスの local-domain ソケットを実行ごとの一時ディレクトリに置き、実行の終了時に残ったソケットとディレクトリを削除します（子が `SIGKILL`、クラッシュ、または停止タイムアウト後の強制終了などで異常終了した場合も含みます）。一方で、`vehicle_sil_launch` 自身が `SIGKILL` で終了した場合、`manual`・単独起動・外部の SIL Kit バイナリの場合、およびループバックでない実行では、POSIX の `AF_UNIX` ソケットの仕様により一時ディレクトリにソケットが残ることがあります。

ループバックでないアドレスでは、SIL Kit には認証がないので、この PC に接続できる誰でもシミュレーションに参加できます（注記 `registry-on-network`）。

registry は、自分の URI のアドレスで、TCP だけで待ち受けます（local-domain ソケットを使いません）。そのポートを別のプログラムや別の `run` が使っているとき、または `registry_uri` のホストがこの PC のアドレスでないときは、何も起動せずに `setup` のエラー（終了コード 3、`the registry cannot listen at <URI>: ...`）です。エラーの括弧の中に、どちらの見込みが高いかと、`registry_uri` に代わりに書くものが出ます。

### ループバックのアドレスとみなすもの

| 書き方 | 例 |
|---|---|
| `127.0.0.0/8` の IPv4 アドレス（`getaddrinfo()` が読む数の書き方） | `127.0.0.1`、`127.1` |
| `::1` | `[::1]`、`[0:0:0:0:0:0:0:1]` |
| IPv6 にマップした `127.x.x.x` | `[::ffff:127.0.0.1]` |
| `localhost`（大文字小文字を問わず） | `localhost`、`localhost.` |

ほかの名前は、名前解決をせずに、ループバックでないとみなします。

### Windows のファイアウォール

`registry_uri` がループバックのアドレスでないとき、Windows のファイアウォールは、registry（`vehicle_sil_launch`）と participant のプログラムに、待ち受けてよいかを尋ねます。どちらも全部のアドレスで待ち受けるためです。

許可が必要なのは、registry を持つ `vehicle_sil_launch` だけです。participant の実行ファイルは、許可しなくても参加できます。participant のほうから、ランチャーを動かす PC に接続するためです。直接接続できない participant どうしは、registry の中継で接続します（[dependencies.md](dependencies.md) の「混ぜてよい SIL Kit のバージョン」）。

| 許可の状態 | 起きること |
|---|---|
| `vehicle_sil_launch` の許可がない | ほかの PC から参加する ECU が、約 5 秒で失敗します。 |
| ランチャーを動かす PC の participant の許可がない | ほかの PC からの参加のたびに、5 秒ほどかかります。 |
| 参加する PC の participant の許可がない | 確認している構成では、そのまま参加できます。 |

確認している構成と、許可するコマンドは、[複数の PC で動かす](howto/multi-pc.md) の「ファイアウォールの許可」と「確認している構成」にあります。

### ほかの PC から参加する URI の表示

`registry_uri` がループバックのアドレスでないとき、`run` は `registry at` の行の次に、ほかの PC から参加する URI の行を書きます。

```text
[vehicle_sil_launch] from other computers, join at silkit://192.0.2.10:8500 (this computer's address): give it as --registry-uri to a participant started by hand on another computer ...
```

| `registry_uri` のホスト | 表示するアドレス |
|---|---|
| `0.0.0.0` | この PC の、動いているネットワークの IPv4 アドレス（ループバックとリンクローカル `169.254.x.x` を除く） |
| `[::]` | IPv6 のアドレス（ループバックとリンクローカルを除く）と、Linux では IPv4 のアドレス |
| アドレスを書いたもの | その URI |

- 既定の経路のあるネットワークのアドレスを先に並べ、ほかにもあれば、先頭がそれだと書き添えます。WSL、Docker、仮想マシンの仮想のネットワークのアドレスは、ほかの PC から接続できないことが多いためです。
- Linux の `[::]` で IPv4 のアドレスも並べるのは、`net.ipv6.bindv6only` が `1` でなければ、`[::]` が IPv4 も受けるためです。
- Windows の `[::]` は IPv6 だけを受けるので、IPv4 には `silkit://0.0.0.0:<port>` と書くよう添えます。
- アドレスが見つからなければ、`ipconfig`（Windows）か `ip addr` で調べるよう書きます。

### 環境変数 `VEHICLE_SIL_LISTEN_ON_NETWORK`

| 値 | 意味 |
|---|---|
| `1` | registry の URI がループバックのアドレスでも、全部のアドレスで待ち受けます。 |
| `0`、空、設定なし | 上のルールのとおりです。 |
| ほかの値 | エラーです（participant を作れず、変数の名前と値を挙げたメッセージで失敗します）。 |

`run` は、起動する participant に、いつもこの変数を渡します。`registry_uri` がループバックのアドレスでなければ `1`、そうでなければ `0` です。`vehicle_sil_launch` 自身の環境の値は渡さず、controller も使いません。その値が `run` の渡す値と違えば、注記 `listen-variable-ignored` を出します。

`1` を渡す理由は次のとおりです。`registry_uri` が `0.0.0.0`（または `[::]`）のとき、`run` はこの PC の participant に `127.0.0.1`（`[::1]`）の URI を渡します。そのままではループバックのアドレスだけで待ち受け、SIL Kit はそのアドレスを、ほかの PC の participant にもそのまま渡します。受け取った側は、それを自分のループバックのアドレスで試します。そこで別のプログラムが同じポートで待ち受けていると、そこに接続して返事を待ち続け、参加に失敗します。そうならないように、全部のアドレスで待ち受けさせます。

自分で起動する participant（manual）には、`run` が書くコマンドの行とイベント `participant`（`manual`）の `environment` に、設定する値を示します（`1` のときだけ）。ほかの participant も、registry と同じ PC の上からループバックのアドレス（`127.0.0.1` など）で接続し、その registry にほかの PC からも participant が参加するときは、自分で `1` を設定します。

### 自分の SIL Kit の設定を渡した participant

| participant | 待ち受けるアドレス |
|---|---|
| SIL Kit の設定を渡し、そこに `Middleware.AcceptorUris` がある | そのとおりに待ち受けます。 |
| SIL Kit の設定を渡し、そこに `Middleware.AcceptorUris` がない | 上のルールのとおりです（vehicle-sil が、設定に追加します）。 |
| vehicle-sil を使わない SIL Kit のプログラム（`describe: false` の participant など） | それぞれの設定のとおりです（`Middleware.AcceptorUris` がなければ全部のアドレス）。 |

SIL Kit の設定は、ecu_main の `--silkit-config`、`vehicle_sil_can_bus_simulator --participant-configuration` などで渡します（[ecu-executable.md](ecu-executable.md) の「SIL Kit の設定ファイルを渡す」）。

## 出力

| 出力先 | 内容 |
|---|---|
| 標準エラー | participant の出力と、`vehicle_sil_launch` 自身の経過 |
| `--log-dir` のファイル | participant ごとの出力 |
| 標準出力 | 結果だけ（人向けか `--json`。`serve [--once]` では NDJSON イベント） |

`serve [--once]` のときは、標準エラーに書く行（participant の行と `vehicle_sil_launch` の経過）を標準エラーに書かず、イベントとして標準出力に書きます（[プログラムから使う](simulation-events.md)）。

### 標準エラー

participant の標準出力と標準エラーは、行ごとに `[<participant 名>] ` を付けて、`vehicle_sil_launch` の標準エラーに書きます。`vehicle_sil_launch` 自身の経過は `[vehicle_sil_launch] ` で始まります。経過として書くのは、registry の URI、ほかの PC から参加する URI、起動したコマンド、始まった、仮想時間が進まない、終わった、止めた、です。

| 行の内容 | 扱い |
|---|---|
| 4096 バイトを超える行 | UTF-8 の文字の間で分けて書きます。 |
| 制御文字（タブを除く C0、DEL、U+0080 から U+009F の C1） | `?` にします。 |
| UTF-8 でないバイト | `?` にします。 |

participant は UTF-8 で書いてください。Windows のコンソールにも UTF-8 として表示するので、ほかのコードページの文字は文字化けします。

標準エラーを読む側が止まる（読まれないパイプ）と、`vehicle_sil_launch` も書くところで止まります。

### ログのファイル（`--log-dir`）

`--log-dir <dir>` を付けると、participant ごとに `<dir>/<participant 名>.log` にも書きます（`[名前]` なし）。ディレクトリがなければ作ります。JSON の `participants[].log` が、どのファイルかを示します。

前の実行のログは、同じ名前のものだけを書き直します。今の設定にない participant のログは残ります。

| participant の名前 | ファイルの名前 |
|---|---|
| ASCII の英数字、`.`、`-`、`_` 以外のバイト | `_` にします。 |
| Windows のデバイスの名前（`NUL`、`CON`、`PRN`、`AUX`、`COM1`〜`COM9`、`LPT1`〜`LPT9`。`.` の前も） | どの OS でも、後ろに `_` を付けます。 |
| 大文字と小文字だけが違う名前 | 重なりとみなし、`-2` などを付けます。 |

### 標準出力

標準出力には結果だけを書きます。同じ PC の上の同じ結果からは同じ出力です（時刻、所要時間、プロセス ID、registry の URI を含みません）。ただし、時間の進み方を示す次の値は、実行ごとに違います。

- 人向けの `time:` の行
- JSON の `timing` の `wall_ms`、`actual_speed`、`paused_ms`
- JSON の `timing` の遅れの数（`late_steps`、`max_late_ms`、`slipped_ms`、`late_ms`）

ネットワークの送受信の数（人向けの `traffic:` の行と表、JSON の `traffic`）は、参加するのが仮想時間で動く ECU だけで、全員が始まる前からいて、`stop_at_ms` かシナリオの終わりで終わった実行では、実行ごとに同じです。次の場合は、実行ごとに違うことがあります。

- 止める要求、`--timeout-ms`、participant の失敗、participant が止めたことで終わった実行（終わった仮想時刻 `sim_ms` が違うので、数も違います）。
- 仮想時間で動かない participant（実時間の `Peer`、ブリッジ）がフレームを出すネットワーク（受けた側の数が違います）。
- 後から参加した participant（`manual`、`required: false`）と、起動し直した participant（数えるかどうかと理由が違います）。
- `describe: false` の participant がいる短い実行（その participant の変数の接続がつながるのを `run` は待たないので、つながるのが遅れると `no_sample` か `no_control_link` になります）。

改行はどの OS でも LF です。Windows のコンソールに書くときは、`check` も `run` も、コンソールのコードページによらず UTF-8 の文字として表示します。

### 人向けの結果

人向けの結果は、次の順に並びます。

| 順 | 内容 |
|---|---|
| 1 | 照合の表と、照合の指摘 |
| 2 | `run:` で始まるシミュレーションの 1 行 |
| 3 | `time:` の 1 行（速度を指定したか、速度を合わせたタイムステップがあったとき） |
| 4 | `--connect` があると、つないだネットワークごとに `outside:` の 1 行（`outside: ETH_EXT -> vEthernet (A) (bridge.ETH_EXT): 152 frames out, 3 from devices`。数が分からなければ数なし） |
| 5 | participant の表（必須か、どう終わったか。`--connect` のブリッジは最後） |
| 6 | ネットワークごとの送受信（`traffic:` の 1 行と表。下の「[ネットワークの送受信](#ネットワークの送受信traffic)」） |
| 7 | 実行の指摘 |
| 8 | 結果の 1 行（`passed:`、`stopped:`、`incomplete:`、`failed:`、`interrupted:` と、照合と実行を合わせたエラー、警告、注記の数） |

照合にエラーがあるときは、照合の表と指摘の後に `nothing was started:` の行を書きます。

<!-- vehicle_sil_launch run simulation.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

run: the simulation ran to stop_at_ms (1000 ms) and ended

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 1000 ms)

network    participant  sent  received
J1939_CAN  Engine         11         0
J1939_CAN  Dashboard       0        11

passed: 0 errors, 0 warnings, 0 notes
```

`time:` の行は、速度、全体の実際の速度（一時停止を除く）、速度を合わせたタイムステップの数と、そのうち許容を超えて遅れた数、最大の遅れ、ずれの合計、一時停止していた時間（あれば）です。次は `--speed 4` で動かしたときの行です。`<` と `>` で囲んだ所は、実行ごとに違う値です。タイムステップは、Dashboard のステップ幅に合わせて 5 ms になるので、200 個です。

<!-- vehicle_sil_launch run simulation.yaml --speed 4: the line of the time -->
```text
time: speed 4, ran at <actual_speed> times real time; <late_steps> of 200 paced steps more than 10 ms late (the latest by <max_late_ms> ms), <slipped_ms> ms behind in all
```

participant の表の `ended` の列:

| 表示 | 意味 |
|---|---|
| `exit code <n>` | 自分で終わった（Windows の NTSTATUS の値は 16 進で、例: `0xC0000005`。`0xC000013A` には意味が続く: プロセスが自分で処理しなかった Ctrl+C、Ctrl+Break、コンソールを閉じる操作で、Windows がプロセスを終わらせた） |
| `signal <名前>` | シグナルで終わった（Linux。例: `signal SIGSEGV`） |
| `stopped (SIGTERM), exit code <n>` | 止まるよう求めた後に終わった（Windows では `Ctrl+Break`） |
| `killed` | 強制終了した |
| `not started` | 起動できなかった（またはその前に実行をやめた） |
| `not started (disabled)` | 無効にした participant（`required` の列は `-`） |
| `started by you (manual)` | 利用者が起動する participant で、シミュレーションに参加した（どう終わったかは、`run` にはわからない） |
| `not joined (manual)` | 利用者が起動する participant で、参加しなかった |

無効にした participant がいるときの例です。照合の部分は `check` と同じです（[participant を無効にする](simulation-config.md#participant-を無効にするenabled--disable--enable)）。

<!-- vehicle_sil_launch run simulation.yaml --disable Dashboard -->
```text
simulation.yaml: 2 participants (1 disabled), 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    -      disabled

network    kind  participants
J1939_CAN  can   Engine

warning: simulation.yaml:8: network 'J1939_CAN': only Engine is on it, so what it sends there reaches no one: add the other participants of this network, or remove it; if it talks only to equipment outside, connect it outside to run it (external says what passes) [single-participant]
note: simulation.yaml:14: participant 'Dashboard': disabled (enabled: false, or --disable): it is neither checked nor started, and the other findings are about the simulation without it [participant-disabled]

run: the simulation ran to stop_at_ms (1000 ms) and ended

participant  required  ended
Engine       yes       exit code 0
Dashboard    -         not started (disabled)

traffic: J1939_CAN: 1 participant sent, 0 received (1 counted) (steps before 1000 ms)

network    participant  sent  received
J1939_CAN  Engine         11         0

passed: 0 errors, 1 warning, 1 note
```

### ネットワークの送受信（`traffic:`）

シミュレーションが始まった実行は、participant の表の後に、ネットワークごとに J1939 のフレームが届いたかを書きます。数は、各 ECU が変数の接続で送ってくる監視用の出力 `j1939.<ネットワーク名>.frames_sent` と `frames_received` です（[ECU の変数との接続](#ecu-の変数との接続control_link)）。接頭辞 `j1939.` は予約してあるので、ECU 自身の変数がこの名前になることはありません（[ecu-executable.md](ecu-executable.md) の「使えない変数名の接頭辞」）。

- `traffic:` の行は、設定ファイルのネットワークごとに、数えた participant のうち、フレームを 1 つ以上送ったものの数と、1 つ以上受けたものの数です（`J1939_CAN: 1 participant sent, 1 received (2 counted)`）。上の最初の例は、Engine が送り、Dashboard が受けています。Dashboard は受けるだけで何も送らないので、送ったのは 1、受けたのも 1 で、これで正常です。割合ではないので、2 つの数が `counted` と同じである必要はありません。届いていないのは、送った participant がいるのに `0 received` で、括弧の中が `counted` だけのネットワークです。
- 数えなかった participant がいれば、括弧の中に `1 not counted` と続けます。誰も送らず誰も受けておらず、全員を数えたネットワークは `nothing sent (2 counted)` です。そうでなければ、誰も送っていないネットワークも数で言います（`0 participants sent, 1 received (1 counted, 1 not counted)`）。数えた participant が 1 つもないネットワーク（LIN、イーサネット、生の CAN として使うネットワークなど）は `not counted (3 participants)`、誰がいるかをランチャーが知らないネットワークは `not counted (no participant known to be on it)` です（そのネットワークに居場所がわからない participant がいれば、括弧の中に `, 1 unplaced` と続けます。下）。設定ファイルにネットワークが 1 つもないときは、`traffic: no network in use` の 1 行だけです。
- `describe: false` の participant は、変数の接続がそのネットワークの数を持たないとき、そのネットワークで居場所がわからない（unplaced）participant です。この participant について、ランチャーがいる場所を知る手がかりは数だけで、いない場所を知る手がかりはありません。数のない使い方（生の CAN、LIN、イーサネット）で、ほかのネットワークにいるかもしれません。そのネットワークのフレームを受けたかもしれないので、そのネットワークの括弧に `1 unplaced` と続け、ランチャーは、そこで「届いていない」とは言いません。理由は、その participant の行の右にあります（理由の表は下）。ランチャーがどのネットワークにいるかを 1 つも知らない participant（ロガー、ブリッジ、ほかのツール）は、ネットワークの後に、ネットワークが `-` の 1 行になります。数で 1 つのネットワークにいるとわかった participant は、ほかのネットワークそれぞれの下に 1 行ずつ載ります。
- このため、`describe: false` の participant が実行にいると、それが居場所のわからないネットワークでは、「届いていない」は出ません（JSON の `delivered` は `true` か `null` で、`false` になりません）。ロガーやブリッジのいる構成では、どのネットワークもそうなります。
- 表は、ネットワークと participant ごとの 1 行です。ネットワークの名前は、シミュレーションでの名前です（`network_names` で替えた後の名前）。載る participant は、ランチャーがそのネットワークにいると知っているものだけです（`--describe` がそのネットワークを言うもの。`describe: false` では、変数がそのネットワークの数を持つもの）。変数の接続のない `describe: false` の participant（ブリッジ、ほかのツール）は、フレームを出していても、ネットワークの下に数とともには載りません（上の、居場所がわからない participant です）。誰も載らないネットワークは、participant が `-` の 1 行になります。
- 数え方: 各 participant の「実行が終わった仮想時刻（行の `steps before <ms> ms`、JSON の `before_ms`）より前に始まった最後のステップ」の値です。その時刻以後のステップの値は、実行が終わるまでに届くことも届かないこともあるので、使いません。
- `sent` は、そのステップより前に、ポートが送信として受け付けたフレームの数です（バスに出た数ではありません。Address Claimed も入ります）。`received` は、ポートから受け取った、ほかの participant の J1939 のフレームの数です（同じ participant の別のノードのものと、J1939 でないフレームは入りません）。
- 数えなかった participant は、数が `-` で、行の右に理由があります。

| 行の右の表示 | JSON の `not_counted` | 意味 |
|---|---|---|
| `not counted: no control link` | `"no_control_link"` | 変数の接続がつながらなかった（`--no-control`、変数の接続のない実行ファイル） |
| `not counted: restarted` | `"restarted"` | 同じ名前のプロセスが起動し直された（数が 0 からやり直しになるため） |
| `not counted: real time` | `"real_time"` | 仮想時間で動いていない（値の時刻がシミュレーションの時刻と別のため。仮想時間で動くと申告していても、値の時刻が controller のタイムステップで 64 個より先に進んだものを含みます） |
| `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)` | `"no_counters"` | そのネットワークの数を持たない（生の CAN、LIN、イーサネットとして使っている） |
| `not counted: counters mapped by variables` | `"mapped"` | 設定の `variables` が、その数の出力に対応を当てている（値が実行ファイルのものと違うため） |
| `not counted: no sample before the end` | `"no_sample"` | 終わりより前のステップの値が 1 つも届かなかった |

- 居場所がわからない participant は、数が `-` で、行の右に 2 つの理由のどちらかがあります。

| 行の右の表示 | JSON の `reason` | 意味 |
|---|---|---|
| `unplaced: no control link` | `"no_control_link"` | 実行が終わるまでに、変数の接続がつながらなかった。変数の接続を持たない（ロガー、ブリッジ、ほかのツール、`--no-control`。どの実行でも同じ）か、今回の実行では接続が間に合わなかった（`run` は、`describe: false` の participant の接続を待ちません）かのどちらかです。ランチャーには、この 2 つを区別できません。変数の接続を持つ participant なら、実行を長くすれば居場所がわかります |
| `unplaced: J1939 only (raw CAN/non-J1939 traffic not counted)` | `"no_counters"` | 変数の接続が、そのネットワークの数を持たない（ネットワークが `-` の行では、設定ファイルのどのネットワークの数も持たない）。その構成では、どの実行でも同じです |

`traffic:` の表は J1939 のカウンターだけを数えるため、生の CAN で使うネットワークは `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)` になります。生の CAN フレームを確認するには、`--timeline <file> --record-can` を付けて実行します（[仮想時刻付き CAN フレーム（`can_frames[]`）](timeline.md#仮想時刻付き-can-フレームcan_frames)）。

### 実行の指摘（`code`）

| `code` | 重大度 | 内容 |
|---|---|---|
| `setup` | エラー（終了コード 3） | registry を起動できない（`registry_uri` のポートが使われているなど）、controller を作れない、`--log-dir` に書けない、`--timeline` のファイルを開けない |
| `start` | エラー（`required: false` は警告） | participant を起動できない |
| `ended-before-start` | エラー | 必須の participant が、シミュレーションが始まる前に終わった |
| `not-joined` | エラー | 必須の participant が、プロセスは動いているのに `start_timeout_ms` の間に参加しなかった |
| `simulation-start` | エラー | 必須の participant がそろったのに、シミュレーションを始められなかった |
| `participant-failed` | エラー | 実行中に必須の participant が失敗してシミュレーションを中断した、または純 SIL の自律一括起動経路で終了コード `0` の回収後に SIL Kit の `Shutdown` を確認できなかった |
| `connect-failed` | エラー | シミュレーションが始まる前に、`--connect` のブリッジが動き出せなかったので、シミュレーションを始めなかった。ファイルの participant を起動する前の失敗なら、それらも起動しなかった（[バスを外につなぐ](simulation-connect.md)） |
| `connect-lost` | エラー | 実行中に `--connect` のブリッジが終わったので、シミュレーションを中断した。または、シミュレーションが終わったときに、もう終わっていた。または、リンクやバスが 30 秒落ちていた（[リンクとバスの状態](simulation-connect.md#リンクとバスの状態)） |
| `outside-time-changed` | 注記 | 外につながる実行を `--time-policy free` で動かし、コマンドがシミュレーションを止めたかステップで進めたか、1 以外の速さにした。その間も、つながっている相手は動いていた（実行に 1 つ。最初のそういうコマンドについて。[外につながる実行の時間](simulation-connect.md#外につながる実行の時間--time-policy)） |
| `unsynchronized-time-changed` | 注記 | 実時間で動く participant（ステップがない）のいる実行で、コマンドがシミュレーションを止めたかステップで進めたか、1 以外の速さにした。その間も、その participant は動いていた（実行に 1 つ。最初のそういうコマンドについて） |
| `connect-nothing-received` | 注意 | ブリッジが実機のバスへフレームを送ったのに、そこの機器から応答がなかったことを示します。仮想 NIC を明示した場合は、物理インターフェースに関する案内をブリッジが直接出します。[外のバスとやりとりしたフレームの数](simulation-connect.md#外のバスとやりとりしたフレームの数) |
| `outside-link-down`、`outside-bus-off` | 警告 | シミュレーションの実行中に、つないだネットワークのリンクやバスが落ち、ブリッジは動き続けた。回数と合計の時間（[リンクとバスの状態](simulation-connect.md#リンクとバスの状態)） |
| `outside-bus-errors`、`outside-frames-dropped`、`outside-loop-suspected` | 警告 | つないだネットワークのブリッジが error passive になった、フレームを失った（1 つでも）、MAC アドレスのループを止めた（同じ節） |
| `outside-device-shared` | 警告（`--strict` が止めた、または始めなかったときは誤り） | つないだネットワークのデバイスを、この実行の外の vehicle-sil のブリッジも使っていた。プロセス ID と、最初に見つけた時刻（[別の実行も使っているデバイス](simulation-connect.md#別の実行も使っているデバイス)） |
| `connect-target-shared` | 警告 | 実行の 2 つのネットワークの `--connect` の値は違うが、ブリッジが同じデバイスを報告した（チェックが見つけられない場合の、チェックと同じ所見。同じ節） |
| `exit-code` | エラー（`required: false` は警告） | participant の終了コードが 0 でない、またはシグナルで終わった（上のどれでもないとき） |
| `did-not-end` | エラー | 必須の participant が、シミュレーションの終わりから `stop_timeout_ms` たっても動いていた |
| `left-processes` | 警告 | participant が起動したプロセスが、その participant が終わった後も動いていた |
| `connection-not-closed` | 警告 | `run` 自身の SIL Kit の接続が、participant を終了させた後、期限（[止め方](#止め方)）のうちに閉じなかった |
| `timeout` | エラー | シミュレーションが `--timeout-ms` の実時間で終わらなかったので、中断した |
| `simulation` | エラー | シミュレーションが正常に終わらなかった（理由の participant がわからない） |
| `ended-before-stop-at` | 注記 | 協調経路で、`stop_at_ms` より前に participant がシミュレーションを止めた（純 SIL の自律一括起動経路で必須 ECU の離脱により `participant-failed` で中断した場合は出ない） |
| `control-link-no-hello` | 警告 | 変数を公開するはずの ECU の hello か、コマンドを受け取れるという返事が、始まる前に来なかった |
| `control-link-dropped` | 警告 | `vehicle_sil_launch` が、ECU の変数との接続のメッセージを捨てた |
| `control-link-version` | 警告 | 受信した hello の、メッセージの形式のバージョンが `vehicle_sil_launch` と違う |
| `control-link-late-values` | 警告 | ECU の値か結果を、仮想時刻の保証より遅れて受信した |
| `variable-map-not-applied` | エラー | 設定ファイルの `variables` の対応のうち、ECU が接続のときに通知した変数に合わないものがあった |
| `before-start` | エラー | 開始を待っている間にする処理が失敗した |
| `behind-real-time` | 警告 | 速度を合わせたタイムステップのうち、遅れが `late_tolerance_ms` を超えたものがあった |
| `coarse-time-step` | 警告 | 速度の指定があり、controller のタイムステップが ECU のステップより粗い |
| `scenario-not-observed` | エラー | シナリオを始めなかった。シナリオが値を読む ECU が、ステップより粗い頻度で値を送信している |
| `sample-every-step-mismatch` | 警告 | 対象 participant（例: `manual` ECU への `samples` 指定）に `--sample-every-step` を要求したが、接続した agent の `PeerInfo` が `sample_period > 0` かつ（`step <= 0` または `sample_period > step`）を報告した |
| `timeline-write` | エラー | `--timeline` のファイルを、実行の後に書けなかった（開けたが、書き込みが失敗した） |
| `timeline-limit` | 注記 | `--timeline` のファイルが、上限で古い側の点を捨てた |
| `request-record-unused` | 注記 | `--timeline` なしの `run` で、要求ファイル（`--request`）由来の有効な記録設定（`record`、`record_after_fail_ms`、`record_events`、`record_can`）が `--timeline` 未指定のため使われなかった |
| `interrupted` | 注記 | 中断された（シグナル、標準入力の終わり、閉じた標準出力） |
| `stopped` | 注記 | コマンドで止めた（`{"command":"stop"}`、Control API の `Stop`）。または、シミュレーションが終わった後の participant の終わりの待ちを、コマンドが打ち切った |
| `ended-by-force` | 注記 | 停止か中断の要求がもう 1 回来た（または participant の終わりを待つ間に来た）ため、頼んでも終わらなかった participant を、待ち切らずに強制終了した |

`code` ごとの補足:

| `code` | 補足 |
|---|---|
| `connection-not-closed` | 待った時間を書きます。結果はそろっています。 |
| `connect-failed`、`connect-lost` | ネットワーク、先、ブリッジがどう終わったかと、ブリッジが理由を書いた行を書きます（[バスを外につなぐ](simulation-connect.md)）。ブリッジについては、`start`、`ended-before-start`、`not-joined`、`participant-failed`、`exit-code` の代わりに出ます。`connect-failed` は、各ネットワークのつなげる先を出す `vehicle_sil_launch connections` を挙げます。 |
| `timeout` | manual の必須の participant がいる実行では、始まらなかったときにも出ます（待っていたものを書きます）。 |
| `control-link-no-hello` | hello が来なかったのか、返事が来なかったのかは、メッセージに書きます（[接続の状態](#接続の状態state)）。 |
| `control-link-dropped` | 受け付けなかった hello、読めなかったメッセージ、知っている ECU やその変数に合わなかったメッセージの数を書きます。 |
| `control-link-version` | `--describe` の出力のバージョンが違うときは、照合の同じ `code` の指摘で、実行では繰り返しません。 |
| `control-link-late-values` | ステップの外から送信しています（自作の通信の側のエラー）。 |
| `scenario-not-observed` | シナリオの手順は 1 つも動かず、`scenario.status` は `failed` です。指摘の文に、participant、その `sample_period` とステップ、直し方があります（[scenario.md](scenario.md#ecu-が値を送る頻度samples) の「ECU が値を送る頻度」）。 |
| `variable-map-not-applied` | どれが、なぜ合わないかを書きます。 |
| `before-start` | 処理は、`run` を関数として呼ぶ側が渡すものです（内部用）。 |
| `behind-real-time` | 遅れたタイムステップの数、最大の遅れ、ずれの合計、全体の実際の速度、止まったまま終わったならそのときの遅れを書きます。外につながっていて実時間を保つ実行では、つながっている相手は待たないので、遅れた分だけ相手とずれたことも書きます。 |
| `coarse-time-step` | ECU のステップが最大で何 ms 遅れてまとまって動くかと、`time_step_ms` に書く値を書きます。 |
| `timeline-write` | ファイルの中身は途中までなので使いません。シナリオの結果は変わりませんが、この指摘で実行は失敗です（終了コード 1）。空きを作るか、別のファイルを指定して、もう一度実行します（[シナリオの実行を時間の軸で記録する](timeline.md)）。 |
| `timeline-limit` | 捨てた点の数を書きます。終わりの側の点は全部あります。どの系列のどの時刻かは、ファイルの `limits.dropped` にあります。全部の点が要るなら、シナリオを短くします。 |

`connection-not-closed` は、どの設定でも起きないはずなので、`vehicle_sil_launch` か SIL Kit の不具合です。結果と `run` の出力を添えて報告してください。

`control-link-dropped` で考えられる原因は、次の 4 つです。該当する participant の変数は、欠けているか古いことがあります。

- 変数を公開する participant が上限（256）を超えた。
- バージョンの違う vehicle-sil の ECU がいる。
- 別のプログラムが同じトピック（`vehicle_sil.control.*`）に書いている。
- 実行中に参加した participant の hello を、まだ受信していなかった。

`control-link-version` が出たら、どちらが古いかが文に出ます。ECU のほうが古ければ `vehicle_sil_launch` の vehicle-sil でビルドし直し、新しければ ECU の vehicle-sil と同じかそれより新しいバージョンの `vehicle_sil_launch` を使います。

`variable-map-not-applied` では、合わなかった対応は適用しません。変数は実行ファイルの名前と値のまま見えていて、その対応の名前への書き込みは拒否しています。同じ内容を、実行の行（`log`）にも 1 回書きます。始まった時点で接続している ECU は始まったときに、その後に接続した ECU は実行の終わりに書きます。照合が実行の前に見つけるので、出るのは `describe: false` の participant か、`--describe` の出力と違う変数を通知した実行ファイルのときだけです（[変数の名前と値を合わせる](simulation-config.md#変数の名前と値を合わせるvariables)）。

`before-start` が出たとき、シミュレーションは始まっていて、すぐに中断しています。

`behind-real-time` と `coarse-time-step` は、どの participant の指摘でもありません（[速度を指定して動かす](#速度を指定して動かすspeed)）。

## 終了コード

`run` の終了コードです。`check` と `test` を含む全体の表と、引数のエラーの一覧は、[simulation-config.md](simulation-config.md) の「引数と終了コード」にあります。`test` の終了コードは[シナリオをまとめて実行する](#シナリオをまとめて実行するvehicle_sil_launch-test)にもあります。

| 終了コード | 意味 | `--json` の `result` |
|---|---|---|
| 0 | シミュレーションが正常に終わり、必須の participant がどれも 0 で終わった（`--strict` では警告もない） | `"passed"` |
| 0 | コマンド（`{"command":"stop"}`、Control Server のクライアントの `Stop`）でシミュレーションの終わりより前に止めたか、終わりの後に `{"command":"stop"}` がまだ動いていた必須の participant の終わりを打ち切り、ほかに問題がなかった。止める要求を 2 回出したために強制終了された participant は、ここではエラーにしません（注記 `ended-by-force` が名前を書きます） | `"stopped"` |
| 1 | 照合のエラーで、何も起動しなかった | `"check_failed"` |
| 1 | 実行のエラー（participant が失敗した、そろわなかった、止めても終わらなかったなど） | `"failed"` |
| 3 | 設定ファイルを読めない（ファイルがない、文法のエラー、知らない形式のバージョンなど） | `"unreadable"` |
| 3 | registry や controller を用意できない（指摘 `setup`） | `"setup_failed"` |
| 3 | 結果を標準出力に書けない、成功または停止で終わった実行で `--control-metrics` のファイルを書けない、または `vehicle_sil_launch` 自身の想定外の失敗 | |
| 4 | 引数のエラー | `"usage"` |
| 5 | コマンドで、シナリオが終わる前（または始まる前）に止め、ほかに問題がなかった。シナリオの判定はない | `"incomplete"` |
| 130 | 中断された。シグナル（Ctrl+C、Ctrl+Break、SIGTERM）か、ランチャーを起動したプログラムがいなくなった（標準入力の終わり、閉じた標準出力） | `"interrupted"` |

いくつかに当てはまるときは、強いものが決めます。順は 4、3、130、1、5、0 です。シグナルで中断された実行は、エラーがあっても 130 です。コマンドで止めた実行は、エラー（失敗したシナリオのステップ、失敗した participant や終わらなかった participant、`--strict` での警告）があれば 1 です。シミュレーションが終わった後（participant の終わりを待つ間）に来た `{"command":"stop"}` が結果を決めるのは、必須の participant の終わりを打ち切ったときだけです。そうでなければ、実行はシミュレーションの終わり方のとおりに、0 か 1 で終わります。自分の `stop` コマンドの後に 130 を待っていたスクリプトは、0（シナリオつきなら 5 も）を受けるように直してください。

### 実行の終わり方（`end`、`ok`、`message`）

結果は、終わり方について 3 つのことを書きます。`run --json` の JSON と、`result` イベントの両方にあります。

| キー | 値 |
|---|---|
| `end` | 実行が終わった理由（下の表）。何も起動しなかったときは `null` |
| `ok` | シミュレーション実行の結果自体が成功（`"passed"` または `"stopped"`、終了コード 0）のときに `true`。成功・停止した実行で `--control-metrics` の書き込みに失敗した場合、`run --json` の出力は変えず（`ok` は `true` のまま）、終了コードだけ 3 になります |
| `message` | 結果を人に伝える英語の 1 行。実行を止めたものは種類で書きます（`by a stop request`、`by a signal`、`because its input closed`、`because its output closed`。正確な名前は `interrupted_by`）。失敗のときは失敗を先に書き（`The run failed (it was stopped by a stop request): …`）、最初のエラーの文の全体が続くので、長くなることがあります。強制終了した participant は、エラーのない行の終わりに名前を書きます |

| `end` | 終わった理由 | `result` |
|---|---|---|
| `"completed"` | 決めた終わりに達した。`stop_at_ms`、participant がシミュレーションを終えた、シナリオが終わった | `"passed"`。要求した停止時刻で静的シナリオまたは実行中の動的シナリオが途中終了した場合は `"incomplete"`、エラー（失敗した動的シナリオを含む）があれば `"failed"` |
| `"stopped"` | コマンド（`{"command":"stop"}`、Control API の `Stop`）でシミュレーションの終わりより前に止めた。または、終わりの後の `{"command":"stop"}` が必須の participant の終わりを打ち切った | `"stopped"`。静的シナリオまたは実行中の動的シナリオが最後まで進まなかったときは `"incomplete"`。エラーがあれば `"failed"` |
| `"interrupted"` | シグナルやコンソールのイベント、標準入力の終わり、閉じた標準出力。シミュレーションの終わりより前か、participant が自分で終わるのを待つ間に来たもの | `"interrupted"` |
| `"failed"` | 始められなかった、または続けられなかった。participant やブリッジの失敗、`--timeout-ms`、participant がそろわなかった | `"failed"` |
| `"setup_failed"` | registry や controller を用意できない | `"setup_failed"` |
| `null` | 何も起動しなかった | `"check_failed"`、`"unreadable"`、`"usage"` |

- `"stopped"` と `"interrupted"` のどちらになるかは、最初に止めるよう頼んだものが決めます。`stop` コマンドの後の Ctrl+C は、コマンドによる停止のままです。`interrupted_by` が、最初に頼んだものの名前です。
- シミュレーションが終わった後（`stop_at_ms` に達した、participant が終えたか失敗させた、シナリオが終わった）、participant が自分で終わるのを待つ間に来た `{"command":"stop"}` は、その待ちを打ち切ります。必須の participant がまだ動いていたなら、その終わり方は停止が決めたので、`end` は `"stopped"` です（結果は `"stopped"`、エラーがあれば `"failed"`）。必須の participant がすべて自分で終わっていて、打ち切ったのがほかの participant の待ちだけなら、`end` はシミュレーションの終わり方のまま（`"completed"` か `"failed"`）で、結果もそれに従います（`"passed"` か `"failed"`）。どちらでも `interrupted_by` はそのコマンドの名前で、注記 `stopped` が待ちを打ち切ったことを書きます。Control API の `Stop` は、`run` がシミュレーションの終わりを受け取るまでは受け付け、その後は断ります。その間のわずかな時間に受け付けたものは、何も変えません。
- それより後に来た止める要求は、`end` も結果も変えず、`interrupted_by` は `null` のままです。シミュレーションの終わりからその待ちまでのわずかな時間、participant に止まるよう求めた後（[止め方](#止め方)の 2 と 3。ここでは最初の要求は待ちも打ち切らず、2 回目が打ち切ります）、自分で起動した participant を待つ間、自分の接続を閉じる間です。シグナルでも同じで、130 ではなく結果の終了コードで終わります。
- 止める要求、participant が終わる間に起きた問題、結果を分けます。終わる間に起きた問題は、何が頼んだかによらず、それぞれの所見です。待ち切った participant には `did-not-end`（エラー）、自分で失敗して終わったものには `exit-code`（エラー）、待ちを打ち切ったために強制終了したものには `ended-by-force`（注記。エラーではない）。結果は、`end` とエラーから、[終了コード](#終了コード)の順で決まります。
- 停止や中断で途中になったシナリオは `incomplete` で、指摘 `scenario-incomplete` は注記になります（シナリオがどこまで進んだかを書きます）。ほかの理由（participant の失敗、`--timeout-ms`）で終わった実行では、この指摘はエラーで、終了コードは 1 です。
- `message` は表示のための文です。判断には `ok`、`result`、`end`、`scenario.status` を使ってください。

ファイルがないときの終了コードは、ファイルの種類で違います。

| ないファイル | 終了コード | 理由 |
|---|---|---|
| 設定ファイル（`run nofile.yaml`） | 3 | 設定ファイルを読めないので、照合を始められません。 |
| `--scenario` のファイル | 1 | 照合のエラー（`code` は `file`）として数えます。 |
| `test` に渡したシナリオのパス（または既定の `<config_dir>/scenarios` がないとき） | 4 | 引数のエラーです。 |

## JSON（`run --json`）

1 つの JSON のオブジェクトです。ルール（キーの順、`null`、字下げ、改行、バージョンの上げ方と読む側の扱い）は照合の JSON と同じです。

| キー | 値 |
|---|---|
| `vehicle_sil_run` | 形式のバージョン（今は 3） |
| `vehicle_sil` | `vehicle_sil_launch` の vehicle-sil のバージョン |
| `file` | 設定ファイル（引数に書いたとおり） |
| `result` | `"passed"`、`"stopped"`、`"incomplete"`、`"failed"`、`"interrupted"`、`"check_failed"`（照合のエラーで何も起動しなかった）、`"unreadable"`、`"setup_failed"`、`"usage"`（[終了コード](#終了コード)を参照） |
| `end`、`ok`、`message` | 実行が終わった理由、結果が成功かどうか、人に伝える 1 文（[実行の終わり方](#実行の終わり方endokmessage)を参照） |
| `strict` | `--strict` を付けたか |
| `errors`、`warnings`、`notes` | 照合と実行を合わせた数 |
| `simulation` | シミュレーションの終わり方（下の表）。何も起動しなかったときは `null` |
| `interrupted_by` | 最初に止めるよう頼んだもの。シグナルかキー（`"SIGINT"`、`"Ctrl+C"` など）、または `"stop command"`、`"control server stop"`、`"end of input"`、`"output closed"`。`end` が `"stopped"` のときも入る。participant が自分で終わるのを待つ間にだけ `stop` コマンドが来たときも入る（`end` はシミュレーションの終わり方のこともある）。何も頼まなければ、または最初の要求がその待ちより後に来たときは `null` |
| `registry_uri` | 実行の registry が待ち受けた URI で、participant に渡したもの。ファイルのポートが 0 なら、取ったポートです（`check` の `registry_uri` は書いたとおり）。registry を起動しなかったときは `null` |
| `timing` | 時間の進み方（下の表）。何も起動しなかったときは `null` |
| `participants[]` | participant ごとの結果（下の表）。設定ファイルの順で、無効にした participant も含む。その後に `--connect` のブリッジ |
| `outside[]` | 外部につないだネットワーク（下の表）。設定ファイルのネットワーク順。 |
| `traffic` | ネットワークごとの送受信（[ネットワークの送受信](#ネットワークの送受信traffic)。下の表）。シミュレーションが始まらなかったときは `null` |
| `findings[]` | 実行の指摘（照合の `findings[]` と同じ形） |
| `check` | 照合の結果。`check --json` のオブジェクトから `participants` と `networks` を除いたもの（下を参照） |
| `scenario` | `--scenario` を付けたときだけ。シナリオの結果（[scenario.md](scenario.md) の「出力」）。失敗手順の `steps[].failure.conditions[]` で `availability` を指定した条件には、5 つの追加フィールドが出力されます：`expected_availability`（`"active" \| "inactive" \| "unknown"`）、`actual_availability`（`"active" \| "inactive" \| "unknown" \| null`）、`availability_ms`（`number \| null`、最後に完全な状態報告を受信した時刻）、`availability_since_ms`（`number \| null`、`actual_availability` への遷移を観測した時刻）、`availability_reason`（`"mismatch" \| "not_reported" \| "no_sample_yet" \| "no_sample_in_window" \| "no_value_since_availability" \| "disconnected" \| null`。`null` は利用状態と同時観測の両方が成立し値比較のみが不成立だった場合）。`availability` 指定のない条件では省略されます。`transition` を指定した条件の失敗では 4 つの追加フィールド（`expected_transition`・`previous`・`previous_sample_ms`・`transition_reason`）が一括出力され、未指定時は省略されます |
| `scenarios[]` | `--allow-scenarios`（`allow_scenarios: true`）のときだけ。動的シナリオ結果の配列（`{ "scenario_id", "scenario" }`。`scenario` は `"status"` の直後に `"start_ms"` を含み、インライン `yaml` の `"file"` は `"<inline>"`。未実行なら空配列 `[]`） |
| `timeline` | `--timeline` で書いたタイムラインファイルの名前（引数のとおり）。`--timeline` がないとき、または何も起動しなかったときは `null` |
| `timeline_content` | 任意（`--timeline`—および `--record-can` 有効時は併設 `.canlog` サイドカー—がエラーなく書き出されたときだけ出力。`--timeline` なし・未起動・`timeline-write` 失敗時は省略）: この実行が書き出したタイムライン JSON バイト列の `{ "bytes": <int>, "sha256": "<64文字小文字16進>" }` |
| `end_detail` | 任意（参加者の失敗・コントローラーの失敗理由・`--timeout-ms` 超過のいずれかを伴う異常終了時のみ出力し、正常終了時は省略）: `{ "failed_participant", "failure_reason", "timed_out", "timeout_ms" }`（`timeout_ms` は `timed_out` が `true` のときのみ設定値、該当しない項目は `null`） |

`check` には、参加者と通信路ごとの設定と、各実行ファイルが報告した内容（変数を含む `participants[]` と `networks[]`）が入りません。同じ設定ファイルの実行では毎回同じ内容になるためです。これらは、同じオプション（`--variant`、`--disable`、`--enable`、`--manual`、`--request`、`--connect`）を付けた `check --json` で得るか、`serve` のイベント `check`（照合の結果をすべて持つ）から読みます。各参加者がどう動いたかは、実行の結果の `participants[]` にあります。選んだ機種（`variant`）と、パラメーター（`params`、`scenario.params`）は、`check` の中にあります。`check` の中にも `scenario`（`file`、`name`、`steps`、`inputs` に宣言した揺れの `inputs[]`、文面が入力に置くものの一覧の `lines[]`、`dither` のないシナリオでは空、シナリオを読めなかったときは `null`）があります。最上位の `scenario` は実行時の結果のみを持ち、`inputs[]` と `lines[]` は重複させません。

`simulation` の値:

| 値 | 意味 |
|---|---|
| `"reached_stop_at"` | `stop_at_ms` まで動いた |
| `"ended"` | participant が止めた（`--scenario` では、シナリオが終わってランチャーが止めたときも） |
| `"aborted"` | 中断した（`--timeout-ms` のときも） |
| `"interrupted"` | 止める要求（Ctrl+C、`stop` コマンドなど）で止めた（どの種類かは `end`） |
| `"not_started"` | 始まらなかった |

`--scenario` を付けた実行で、`"ended"` がどちらの意味かを見分けるには、`scenario.status` を見ます。`"passed"` か `"failed"` なら、シナリオが終わって止めた実行です（`after_scenario: "pause"` で引き継いだ後は、`scenario.status` はすでに `"passed"` になっているため、後から participant が終了させたときは `"passed"`、停止コマンドで止めたときは `incomplete`（終了コード 5）ではなく `"stopped"`（終了コード 0）になります）。飛ばした手順があれば、`scenario.skipped_steps` にその数があります（`status` は `"passed"` のまま）。飛ばした手順の `at_ms` は null です。`--timeline` を付けた実行では、最上位の `timeline` に時間の軸のファイルの名前（引数のとおり）があります。付けなければ `null` です（[シナリオの実行を時間の軸で記録する](timeline.md)）。

`participants[]` のキー:

| キー | 値 |
|---|---|
| `name` | participant の名前 |
| `required` | 設定ファイルの `required` |
| `enabled` | `false` なら無効にした participant（`ended` は `"not_started"`、`log` は `null`） |
| `manual` | `true` なら利用者が起動する participant（`ended` は `"not_started"`、`exit_code` は `null`） |
| `for_network` | `--connect` のために `run` が起動したブリッジでは、つなぐネットワーク。ファイルの participant では `null` |
| `ended` | `"exited"`、`"stopped"`、`"killed"`、`"not_started"` |
| `exit_code` | 終了コード（シグナルで終わったとき、強制終了したとき、起動しなかったときは `null`） |
| `signal` | `"SIGSEGV"` など（なければ `null`） |
| `left_processes` | 起動したプロセスを残したか |
| `reap_unconfirmed` | 終了・強制終了後に participant プロセス本体またはそのプロセスグループ／ジョブオブジェクトの終了を確認できなかった場合にのみ `true` として出力されます（確認できたときは省略。管理対象の CAN フォールトシミュレーターの木が未確認のときは `result` のトップレベルにも出力されます） |
| `log` | `--log-dir` のファイル（なければ `null`） |
| `control_link` | 始まったときの、ECU の変数との接続の状態（下の表） |

シミュレーションが待つのは、`required` と `enabled` がどちらも `true` のものです。`manual` は [participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)にあります。

`outside[]` のキー（[バスを外につなぐ](simulation-connect.md)）:

| キー | 値 |
|---|---|
| `network` | ネットワーク |
| `target` | 従来の接続先、または指定した物理側の接続先。仮想側だけを明示した場合は `none`。 |
| `virtual_target` | 指定した仮想側の接続先。指定しない場合は省略。 |
| `participant` | `participants[]` でのブリッジの名前（`bridge.<network>`） |
| `to_outside` | ブリッジがバスへ送ったフレームの数（どちらも `silkit_to_ext`）。ブリッジの統計の行を 1 つも読めなければ `null` |
| `from_outside` | バスの機器から来たフレームの数（どちらも `ext_from_devices`）。`null` は `to_outside` と同じ（[外のバスとやりとりしたフレームの数](simulation-connect.md#外のバスとやりとりしたフレームの数)） |
| `counts` | ブリッジの最後の統計の行の `key=N` のすべて。キーはブリッジのまま（オブジェクト。行を 1 つも読めなければ `{}`） |

`participants[].control_link` のキー（[ECU の変数との接続](#ecu-の変数との接続control_link)）:

| キー | 値 |
|---|---|
| `state` | `"connected"`、`"no_hello"`、`"version_mismatch"`、`"not_offered"`、`"none"`（起動しなかった participant は `"none"`） |
| `variables` | `connected` のとき、その ECU が公開する変数の数（ほかは `null`） |
| `version` | `version_mismatch` のとき、相手の形式のバージョン（ほかは `null`） |
| `late_messages` | 保証より遅れて受信したメッセージの数（ふつうは 0） |

`variables` は、ECU の実行が追加する `peer.` などの出力を含むので、`--describe` の数より多いことがあります。

`timing` のキー（数の定義は[速度を指定して動かす](#速度を指定して動かすspeed)）:

| キー | 値 |
|---|---|
| `speed` | 終わったときの速度（数か `"max"`） |
| `time_step_ms` | controller のタイムステップ（設定値か実行時に決定した値） |
| `ecu_step_ms` | ECU のステップ幅の最小（ミリ秒） |
| `step_delay_ms` | タイムステップが ECU のステップより粗いために、ECU のステップが、その仮想時刻にあたる実時間より遅く動く量の最大（ミリ秒） |
| `late_tolerance_ms` | 遅れの許容（要求ファイル・`serve` `intent` の `late_tolerance_ms`、または既定の 10 ms） |
| `sim_ms` | 進んだ仮想時間（ミリ秒。最後に始まったタイムステップの時刻） |
| `wall_ms` | かかった実時間（ミリ秒。一時停止していた時間を含む） |
| `actual_speed` | 全体の実際の速度（`sim_ms` ÷（`wall_ms` − `paused_ms`）、小数 3 桁） |
| `paced_steps` | 速度を合わせたタイムステップの数（期限と比べたタイムステップ） |
| `late_steps` | そのうち、遅れが `late_tolerance_ms` を超えたタイムステップの数（ずれた回数） |
| `max_late_ms` | 速度を合わせたタイムステップの、最大の遅れ（ミリ秒、切り上げ。許容の内のものも含む） |
| `slipped_ms` | ずれの合計（遅れたタイムステップの遅れの合計。ミリ秒、切り上げ） |
| `late_ms` | 実行が終わったとき、期限を過ぎたまま始まっていなかったタイムステップの遅れ（ミリ秒、切り上げ。なければ 0） |
| `paused_ms` | 一時停止していた実時間（ミリ秒） |

`timing` の時間は、controller の最初のタイムステップ（仮想時間 0）が始まってから、最後のタイムステップが始まるまでのものです。participant の起動、止める処理、失敗に気づくまでの待ちは入りません。次のタイムステップが期限を過ぎたまま実行が終わったときと、最速のときは、実行が終わった時点までです。

| キー | 補足 |
|---|---|
| `ecu_step_ms` | ステップ幅がわからない participant（`describe: false`）があるとき、ステップを持つ ECU がないときは `null` です。 |
| `step_delay_ms` | 速度を合わせているときに意味があります。 |
| `step_delay_ms` | 0 なら、どの ECU のステップもタイムステップの境目で始まります。 |
| `step_delay_ms` | ステップ幅がわからない participant があるときは `null` です。 |
| `sim_ms` | participant の失敗や中断で終わった実行では、1 タイムステップの幅で実行ごとに変わります。 |
| `actual_speed` | 動いた時間が 1 ms に満たなければ `null` です。 |
| `paced_steps` | 期限を過ぎたまま始まらなかった最後のタイムステップを含みます。 |
| `slipped_ms` | シミュレーションが、指定の速度で進んだ場合より、全体でこれだけ遅れました。 |
| `late_ms` | 0 でなければ、シミュレーションは止まったまま終わりました（`late_steps`、`max_late_ms`、`slipped_ms` に入っています）。 |

`sim_ms` が実行ごとに変わるのは、失敗や中断に気づく時点が、controller の次のタイムステップが始まる前か後かで違うためです。

`traffic` のキー:

| キー | 値 |
|---|---|
| `before_ms` | 実行が終わった仮想時刻（`timing.sim_ms`）。数は、これより前に始まったステップのものです |
| `unplaced[]` | 実行にいて、ランチャーがどのネットワークにいるかを 1 つも知らない participant（「[ネットワークの送受信](#ネットワークの送受信traffic)」）。設定ファイルの順。`participant`（名前）、`reason`（`"no_control_link"` か `"no_counters"`。理由の表は同じ節）。いなければ `[]`。ここにいる participant は、どのネットワークの `unplaced` にもいます |
| `networks[]` | 設定ファイルのネットワークの全部（その順）。`name`（シミュレーションでの名前）、`kind`、`counted`（数えた participant の数）、`senders`（そのうち 1 つ以上送ったものの数）、`receivers`（そのうち 1 つ以上受けたものの数）、`delivered` と `unplaced`（下） |
| `networks[].delivered` | 送ったフレームが届いたか。`true`: 数えた participant が送り、数えた別の participant が受けた。`false`: 数えた participant が送ったのに、数えた participant が誰も受けていない（そのネットワークにいるとわかっている participant は全部数えていて、そのネットワークの `unplaced` が空）。`null`: わからない（数えた participant がいない、誰も送っていない、ただ 1 つの送り手がただ 1 つの受け手（ランチャーが数えない participant のフレームを受けた）、または、数えた participant が誰も受けていないが、数えなかった participant がそのネットワークにいるか、そのネットワークの `unplaced` が空でない） |
| `networks[].unplaced[]` | 実行にいて、ランチャーが知らないまま、このネットワークにいるかもしれない participant（`describe: false` で、このネットワークの数を持たないもの）。設定ファイルの順。`participant`、`reason`（上の `unplaced` と同じ）。いなければ `[]`。数でほかのネットワークにいるとわかった participant は、ここには載り、`traffic` の `unplaced` には載りません |
| `networks[].participants[]` | 設定ファイルの順（誰がいるかわからないネットワークは `[]`）。`name`、`counted`、`not_counted`（数えたときは `null`。ほかは「[ネットワークの送受信](#ネットワークの送受信traffic)」の表の文字列）、`virtual_time`（仮想時間で動いているか。変数の接続がつながらなかったときは `null`）、`at_ms`（数を読んだステップの時刻）、`frames_sent`、`frames_received`（数えなかったときは、この 3 つは `null`） |

届いたかどうかをプログラムで判断するときは、ネットワークごとの `delivered` を見ます（`false` が「送ったのに届いていない」。`null` は判断できないので、届いたとも届いていないとも読みません）。`describe: false` の participant（ロガー、ブリッジ）が実行にいると、その participant が `unplaced` に載っているネットワークの `delivered` は `false` になりません（その participant がフレームを受けたかもしれないため）。誰が、なぜそうなのかは、そのネットワークの `unplaced` にあります。participant ごとには `not_counted` と `frames_received` を見ます。`delivered` は数だけで決めています。participant は自分が送ったフレームを受信に数えないので、送った本人でない participant の受信が 1 以上なら、誰かのフレームが届いています。ただし、それが誰のフレームかは数からはわかりません（数えなかった participant やブリッジのフレームかもしれません）。

<!-- vehicle_sil_launch run simulation.yaml --json -->
```json
{
  "vehicle_sil_run": 3,
  "vehicle_sil": "<version>",
  "file": "simulation.yaml",
  "result": "passed",
  "end": "completed",
  "ok": true,
  "message": "The run reached its end without errors",
  "strict": false,
  "errors": 0,
  "warnings": 0,
  "notes": 0,
  "simulation": "reached_stop_at",
  "interrupted_by": null,
  "registry_uri": "silkit://127.0.0.1:<port>",
  "stop_at_ms": 1000,
  "timing": {
    "speed": "max",
    "time_step_ms": 5,
    "ecu_step_ms": 5,
    "step_delay_ms": 0,
    "late_tolerance_ms": 10,
    "sim_ms": 1000,
    "wall_ms": <wall_ms>,
    "actual_speed": <actual_speed>,
    "paced_steps": 0,
    "late_steps": 0,
    "max_late_ms": 0,
    "slipped_ms": 0,
    "late_ms": 0,
    "paused_ms": 0
  },
  "participants": [
    {
      "name": "Engine",
      "required": true,
      "enabled": true,
      "manual": false,
      "for_network": null,
      "ended": "exited",
      "exit_code": 0,
      "signal": null,
      "left_processes": false,
      "log": null,
      "control_link": {
        "state": "connected",
        "variables": 25,
        "version": null,
        "late_messages": 0
      }
    },
    {
      "name": "Dashboard",
      "required": true,
      "enabled": true,
      "manual": false,
      "for_network": null,
      "ended": "exited",
      "exit_code": 0,
      "signal": null,
      "left_processes": false,
      "log": null,
      "control_link": {
        "state": "connected",
        "variables": 25,
        "version": null,
        "late_messages": 0
      }
    }
  ],
  "outside": [],
  "traffic": {
    "before_ms": 1000,
    "unplaced": [],
    "networks": [
      {
        "name": "J1939_CAN",
        "kind": "can",
        "counted": 2,
        "senders": 1,
        "receivers": 1,
        "delivered": true,
        "unplaced": [],
        "participants": [
          {
            "name": "Engine",
            "counted": true,
            "not_counted": null,
            "virtual_time": true,
            "at_ms": 990,
            "frames_sent": 11,
            "frames_received": 0
          },
          {
            "name": "Dashboard",
            "counted": true,
            "not_counted": null,
            "virtual_time": true,
            "at_ms": 995,
            "frames_sent": 0,
            "frames_received": 11
          }
        ]
      }
    ]
  },
  "findings": [],
  "check": {
    "vehicle_sil_check": 2,
    "vehicle_sil": "<version>",
    "file": "simulation.yaml",
    "result": "passed",
    "strict": false,
    "errors": 0,
    "warnings": 0,
    "notes": 0,
    "stop_at_ms": 1000,
    "time_step_ms": 5,
    "start_timeout_ms": 30000,
    "stop_timeout_ms": 10000,
    "registry_uri": null,
    "commands": null,
    "time_lock": {
      "locked": false,
      "because": []
    },
    "findings": [],
    "file_sha256": "0be5487a0a140ce1594c6a67f6f8a4971f4a8af63b8a46a0efb5cf5ec7b0ded1",
    "hot_eligibility": {
      "eligible": true,
      "reason": null,
      "message": null
    }
  },
  "timeline": null
}
```

この節の例も、CTest の `launch_run.docs` が実際の実行と照合します（`vehicle_sil` のバージョンと、`<wall_ms>`、`<actual_speed>`、`<port>` にした値を除いて、バイト単位で）。

## シナリオの実行を時間の軸で記録する（`--timeline`）

`--timeline <file>`、手動記録（`--record`、`--record-events`、`--record-can`）、`--record-after-fail-ms`、タイムラインのページ、`vehicle_sil_timeline: 4` の JSON ファイル形式（`schema/timeline.schema.json`）の詳細は [timeline.md](timeline.md) に移動しました。

- シナリオや手動実行をタイムラインに記録する（`--timeline`、`--record`、`--record-events`、`--record-can`） → [timeline.md](timeline.md)
- ブラウザで時間の軸のファイルを見る → [時間の軸のファイルを見る](timeline.md#時間の軸のファイルを見る)
- JSON 形式（`series[]`、`lines[]`、`recorded_to_ms`、`events[]`、`can_frames[]`）と上限 → [ファイルの形](timeline.md#ファイルの形)、[上限](timeline.md#上限)

## Control Hub トランスポートのメトリクスを記録する（`--control-metrics`）

`vehicle_sil_launch run` に `--control-metrics <file>` を付けると、実行の終わりに Control Hub の SIL Kit トランスポートのカウンター（`vehicle_sil::control_silkit::HubTransport::stats()`）のスナップショットを、UTF-8 JSON（どの OS でも LF 改行）として `<file>` に書きます。`vehicle_sil_launch version --json` の `features` に `control-metrics` があり（`formats.control_metrics` が `1` であれば）使えます。

```sh
vehicle_sil_launch run simulation.yaml --stop-at-ms 1000 --control-metrics build/metrics.json
```

- `--control-metrics` はオプトインで、`run` だけで使えます（`check`、`test`、`serve` では終了コード 4 で拒否します）。
- `--control` も `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON` も**不要**です。Control Hub の SIL Kit トランスポートはすべての `vehicle_sil_launch run` で動きます。
- 書き込みが成功したとき、仮想時間の進行、シナリオの判定、標準出力、`run --json`、既定の標準エラー、終了コードのいずれも変えません。
- スナップショットの取得はオプトインです（`--control-metrics` なしの通常実行では、終了時に `HubTransport::stats()` を呼びません）。`--control-metrics` を付けたときは、すべての participant が終わり値のタップを止めた直後、ランチャーの SIL Kit 接続を閉じる直前（`before_transport_close`）に 1 回だけ読みます。この取得は接続を閉じる待ち時間の上限に収められます（取得が完了する前に上限に達した場合は、`status: "unavailable"`、`unavailable_reason: "internal_error"`、`counters: null` を書きます）。ステップごとのメッセージや I/O は増えません。

### 形式とカウンターの意味

形式は `schema/control-metrics.schema.json`（JSON Schema Draft-07）にあります。記載されたキーは常に存在し（当てはまらないときは `null`）、読み手は未知のキーを無視します。

```json
{
  "vehicle_sil_control_metrics": 1,
  "vehicle_sil": "0.4.0",
  "file": "simulation.yaml",
  "variant": null,
  "status": "available",
  "unavailable_reason": null,
  "source": {
    "transport": "silkit",
    "collector": "HubTransport::stats",
    "scope": "cumulative_hub_transport_lifetime",
    "collection_point": "before_transport_close"
  },
  "run": {
    "result": "passed",
    "end": "completed",
    "simulation": "reached_stop_at",
    "ok": true,
    "sim_ms": 1000,
    "wall_ms": 42,
    "time_step_ms": 1,
    "interrupted_by": null
  },
  "counters": {
    "messages": 5000,
    "bytes": 412340,
    "handler_calls": 5015,
    "handler_time_ns": 18423900,
    "max_handler_time_ns": 148200,
    "hellos": 5,
    "last_words": 5,
    "late_messages": 0,
    "undecodable": 0,
    "unknown": 0,
    "refused_hellos": 0
  }
}
```

| キー | 型 | 意味 |
|---|---|---|
| `vehicle_sil_control_metrics` | 整数（`1`） | 形式のバージョン。 |
| `vehicle_sil` | 文字列 | ランチャーのバージョン（`vehicle_sil::version()`）。 |
| `file`、`variant` | 文字列 \| `null` | コマンドラインで指定した設定ファイルパスと、解決された機種名。 |
| `status` | `"available"` \| `"unavailable"` | `HubTransport::stats()` を取得できたとき `"available"`（`counters` はオブジェクト、`unavailable_reason` は `null`）。`"unavailable"` のとき `counters` は常に `null`（0 では埋めません）。 |
| `unavailable_reason` | 文字列 \| `null` | `"available"` のとき `null`。それ以外は `"unreadable"`、`"check_failed"`、`"stopped_before_setup"`、`"interrupted_before_setup"`、`"setup_failed"`、`"internal_error"` のいずれか。 |
| `source` | オブジェクト | 出どころ（`transport: "silkit"`、`collector: "HubTransport::stats"`、`scope: "cumulative_hub_transport_lifetime"`、`collection_point: "before_transport_close"` または `null`）。 |
| `run` | オブジェクト | 実行結果の文脈（`result`、`end`、`simulation`、`ok`、`sim_ms`、`wall_ms`、`time_step_ms`、`interrupted_by`）。開始前終了や `before_start` の中断では `sim_ms`・`wall_ms` は `null`、実行計画前では `time_step_ms` も `null`。ランチャーの未捕捉例外による `internal_error` では `result`・`time_step_ms` も `null` ですが、実行後の接続クローズがスナップショット取得前に時間切れになった場合は実行済みの `run` 値を保持したまま `unavailable_reason: "internal_error"` になります。 |
| `counters` | オブジェクト \| `null` | `"available"` のとき `HubTransport::stats()` のスナップショット、`"unavailable"` のとき `null`。 |

カウンターはすべて **`HubTransport` の全生存期間にわたる累計**（生成から `before_transport_close` まで。開始ウィンドウの hello/probe、シミュレーションの各ステップ、一時停止・停止の遷移、終了時の last word を含む）です。定常状態の区間だけを切り出した値ではありません。

| `counters` のキー | 単位 | 意味 |
|---|---|---|
| `messages` | 回数 | 復号して `Hub` に渡した `step`・`submitted` メッセージ数（hello、Ready 応答、復号不能、未知セッションを除く）。 |
| `bytes` | バイト | 3 つの Control Hub 購読者（`hello`、`step`、`submitted`）が受信したペイロードの合計バイト数。 |
| `handler_calls` | 回数 | `HubTransport` が開いている間に controller の SIL Kit スレッドで呼ばれた受信ハンドラー（`on_hello`、`on_step`、`on_submitted`）の合計回数（`>= messages`、`>= hellos`）。 |
| `handler_time_ns` | ナノ秒（`steady_clock`） | controller の SIL Kit スレッド上で 3 つの受信ハンドラー内にいた累計時間。壁時計時間やプロセス CPU 時間と合算しないでください。 |
| `max_handler_time_ns` | ナノ秒（`steady_clock`） | 1 回の受信ハンドラー呼び出しの最長所要時間（`0 <= max_handler_time_ns <= handler_time_ns`）。 |
| `hellos` | 回数 | 受け付けた制御エージェントの hello 数。 |
| `last_words` | 回数 | Hub が応答したエージェントの last word 数。 |
| `late_messages` | 回数 | controller が後のステップを始めた後に届いた仮想時間エージェントのステップメッセージ数。 |
| `undecodable` | 回数 | このワイヤーバージョンとして復号できなかった受信メッセージ数（バージョン不一致の hello を含む）。 |
| `unknown` | 回数 | 未知（終了済みでない）セッションのメッセージ、またはスキーマに合わないサンプル・利用可否メッセージの数。 |
| `refused_hellos` | 回数 | 拒否した hello 数（`max_links` 超過またはセッション衝突）。 |

### アトミック書き込みとエラー処理

- 親ディレクトリがなければ自動で作ります。同じディレクトリの一時ファイル（`<file>.writing-<nonce>`）に書き出してから `<file>` へアトミックにリネームするため、既存のファイルが途中で切れたり壊れたりしません。
- 空パス、末尾スラッシュのディレクトリパス、既存のディレクトリは一時ファイルを作らずに拒否します。
- `--control-metrics` が設定ファイル、`--scenario`、`--timeline`、`--request`、`--log-dir`、または `--control-*` のファイルと同じパスを指す場合（相対・絶対パスの表記揺れやシンボリックリンクを含む）、`run` は開始前に終了コード 4 で拒否し、そのファイルを変更しません。別の独立した既存メトリクスファイルへの上書きは許可されます。
- コマンドラインの使い方の誤り（終了コード 4）ではファイルを書きません。
- 実行の終わりにメトリクスファイルの書き込みが失敗した場合:
  - 標準エラーに `error: cannot write control metrics to <file>: <reason>` を 1 行書きます。
  - 標準出力と `run --json` は変えません（`ok` はシミュレーション実行の結果のままです）。
  - 実行自体がすでに非 0 の終了コード（たとえば `1`、`3`、`5`、`130`）だった場合、その終了コードをそのまま保ちます。
  - 実行が成功していた場合（終了コード `0`、`"passed"` または `"stopped"`）、終了コード `3` で終了します。

### `VEHICLE_SIL_TRACE` との関係

`--control-metrics` は、1 回の実行の Control Hub SIL Kit トランスポートの要約を、スキーマ付きの公開形式かつ実行への影響ゼロで書き出すため、速度の基準測定や CI ベンチマークに使えます。ランチャーと全 ECU プロセスをまたぐステップ単位のクリティカルパス解析には、内部のプロファイリングトレース（`VEHICLE_SIL_TRACE`、[internals/trace.md](../internals/trace.md)）を使ってください。両方は併用できますが、トレース有効時の `handler_time_ns` には受信ハンドラー内のトレース記録の費用が含まれます。

## シナリオをまとめて実行する（`vehicle_sil_launch test`）

`vehicle_sil_launch test [options] [--] <config> [<scenario-or-dir>...]` は、設定ファイルの機種ごとに、選んだシナリオを 1 つずつ実行し、全部の結果を 1 つの表にします。CI で「全部の機種で、全部のシナリオが成功するか」を 1 つのコマンドと終了コードで確認するためのものです。

```sh
vehicle_sil_launch test simulation.yaml                                 # 全部の機種 × <config_dir>/scenarios/
vehicle_sil_launch test simulation.yaml scenarios/                      # 全部の機種 × ディレクトリのシナリオ
vehicle_sil_launch test simulation.yaml --variant medium a.yaml b.yaml  # 1 つの機種 × 並べたファイル
```

### 実行する組と順序

実行する組は、機種 × シナリオの全部です。

| 項目 | ルール |
|---|---|
| 順序 | 機種が設定ファイルに書いた順、その中でシナリオが引数の順、さらに `cases:` を持つシナリオではケースがファイル順です。 |
| 機種のない設定ファイル | シナリオ（`cases:` があればその各ケース）だけを並べます。 |
| `--variant <名前>` | その機種だけを実行します（繰り返せます。`--request` の `variant` を上書きします。順は設定ファイルの順のままです）。 |
| `--case <名前>` | 一致するケースだけをファイル順で実行します（繰り返せます。`cases` のないシナリオはスキップします）。どのシナリオにも `<名前>` がなければ終了コード `4` です。 |
| 1 組の実行 | `run <config> --variant <機種> --scenario <シナリオ> [--case <ケース>] --speed max`（または `--request` で指定した `speed`）と同じです。 |
| 速度 | 実時間に固定されている場合や `--request` で `speed` を指定した場合を除き、最速です。 |
| 組と組の間 | registry、controller、participant のプロセスを作り直します（前の組の状態は残りません）。 |
| 同時の実行 | しません。 |

### シナリオの指定

最初の位置引数に `<config>` を渡し、その後ろに 0 個以上の `<scenario-or-dir>` パスを並べます（オプションは `<config>` の前後どちらにも置け、`-` で始まるパスは `--` の後ろに書きます）。`<scenario-or-dir>` を省略すると、既定で `<config_dir>/scenarios` を読み込みます。

| 書いたもの | 実行するシナリオ | 順序 |
|---|---|---|
| 省略（`test <config>`） | `<config_dir>/scenarios` 直下の `.yaml`、`.yml`、`.json` ファイルの全部 | ファイルの名前を UTF-8 のバイト列として比べた順 |
| ディレクトリ | 直下にある、名前が `.yaml`、`.yml`、`.json` で終わるファイルの全部 | ファイルの名前を UTF-8 のバイト列として比べた順 |
| ファイル | 拡張子によらず、そのファイル | 書いた順 |

- `<config>` はシナリオの展開より先に検証します。`<config>` にディレクトリを渡したとき（例: `test scenarios/`）は引数のエラー（終了コード 4）、`<config>` が読めないときは `<config_dir>/scenarios` の有無にかかわらず終了コード 3 です。
- ディレクトリでは、拡張子の大文字と小文字を区別せず、下のディレクトリには入りません。
- ディレクトリの順序は、どの OS でも同じです（大文字は小文字より前）。
- ディレクトリのシナリオは、表に `<書いたディレクトリ>/<名前>` で表示します。
- ディレクトリに、シナリオでない YAML は置きません（置くと、その組は照合で失敗します）。
- ファイルのパスは、設定ファイルと同じく、今のディレクトリからのものです。
- ないパス、既定の `<config_dir>/scenarios` が存在しないとき、またはシナリオのファイルが 1 つもないディレクトリは、引数のエラーです（何も実行しません）。

### 飛ばす組、失敗した組、中断

| 場合 | `test` がすること |
|---|---|
| シナリオの `only` に機種がない組 | 実行せずに `skipped` にします。 |
| 全部の組が `skipped` | 表の後に警告 `test-nothing-run`（`nothing was run: ...`）を 1 行書きます。 |
| 失敗した組がある | 残りも実行します。 |
| `--fail-fast` を付けて、失敗した組がある | 最初の失敗の後は実行しません（残りは `not run`）。 |
| Ctrl+C（1 回目） | 実行している組を `run` と同じ順で止め、残りを実行せずに、そこまでの表を書きます（終了コード 130）。 |
| Ctrl+C（2 回目） | `run` と同じで、participant が終わるのを待たずに終了させます。 |

`only` に機種がない組は、`run` ではエラー `scenario-variant` ですが、`test` では失敗にしません。その組の設定やシナリオにほかのエラーがあれば、`skipped` ではなく失敗です。

全部の組が `skipped` になるのは、`--variant` で絞った機種が、どのシナリオの `only` にもないときなどです。このときは、何も確認していません。既定では成功で（終了コード 0）、`--strict` では失敗です（終了コード 1）。

### 使える引数

| 引数 | `test` での扱い |
|---|---|
| `--json`、`--strict[=true\|false]`、`--time-policy realtime\|free`、`--describe-timeout-ms`、`--disable`、`--enable`、`--stop-at-ms`、`--external-registry`、`--participant-start-timeout-ms`、`--participant-stop-timeout-ms` | 使えます（どの組にも同じように適用し、`--strict=false` や `--time-policy realtime` を含め CLI 引数が `--request` を上書きします）。 |
| `--timeout-ms` | 使えます（1 組ごとの上限）。 |
| `--variant <名前>` | 一致する機種だけを設定ファイル順で実行します（繰り返せます。`--request` の `variant` を上書きします）。 |
| `--case <名前>` | 一致するケースだけをファイル順で実行します（繰り返せます。ケースなしシナリオをスキップし、どのシナリオにも `<名前>` がなければ引数のエラー）。 |
| `--param <名前>=<値>` | そのパラメーターを宣言しているか使っているシナリオにだけ適用します（`--request` の `params` を名前単位で上書きします）。 |
| `--request <file>` | 共有できる実行設定（`variant`、`params`、`disable`、`enable`、`connect`、`time_policy`、`speed`、`strict`、`stop_at_ms`、`late_tolerance_ms`）と無害な既定値（`start_paused: false`、`after_scenario: "stop"`、`allow_scenarios: false`、`record: []`、`record_events: false`、`record_can: false`、`manual: []`）を読み込み、一括実行と相容れない設定（`scenario`、`case`、`allow_scenarios: true`、`samples`、空でない `manual`、`start_paused: true`、`after_scenario: "pause"`、空でない `record`、`record_after_fail_ms`、`record_events: true`、`record_can: true`）を拒否します。 |
| `--speed`、`--connect`、`--connect-virtual`、`--log-dir`、`--stdin-commands`、`--control`、`--manual`、`--timeline`、`--record`、`--record-after-fail-ms`、`--record-events`、`--record-can`、`--can-max-bytes`、`--after-scenario`、`--allow-scenarios` | `test` の CLI では引数のエラーです（`speed` と `connect` は `--request` で指定できます）。 |
| `--scenario`、`--scenarios` | 引数のエラーです（シナリオは `<config>` の後ろに位置引数で渡します）。 |

CLI の `--param` の名前がどのシナリオにもなければ、引数のエラーです（何も実行しません）。打ち間違いを黙って無視しないためです。`--request` 由来の未使用パラメーターは失敗させず注記 `request-params-unused` を出力します。

### 設定ファイルの扱い

最初の組の前に、設定ファイルを読みます。読めなければ、何も実行せずに終了コード 3 です。設定ファイルに照合のエラーがあるときは、どの組も失敗になります（組ごとに照合するためです）。

`test` は、どの組も自分で起動します。実行する機種の設定に、有効で `manual: true` の participant（人が起動するもの）がいると、組ごとに人を待つことになります。そのため、最初の組の前に引数のエラーにします（終了コード 4。participant の名前をメッセージに書きます）。

| したいこと | 方法 |
|---|---|
| その participant なしで実行する | `--disable <名前>` で無効にします。 |
| その participant と一緒に動かす | `run --scenario` で 1 つずつ実行します。 |

`--disable` で無効にしたとき、その participant の変数を使う手順のあるシナリオは、その組の照合で失敗します。

### 出力

標準エラーには、`run` と同じ行（participant の出力、ランチャーの行）を書きます。組の前後に、次の行が入ります。

```text
[vehicle_sil_launch] test 2 of 4: variant small, scenario scn/turbo.yaml
[vehicle_sil_launch] test 2 of 4: variant small, scenario scn/turbo.yaml: skipped (the scenario is only for medium (its only))
```

標準出力には、次の順に書きます（時刻、所要時間、プロセス ID は入りません）。

| 順 | 内容 |
|---|---|
| 1 | 組ごとに 1 行の表 |
| 2 | 失敗した組ごとに、表で切られたときはエラーの全文と、その組だけを実行し直すコマンド |
| 3 | `test` 全体の指摘（あれば） |
| 4 | 結果の 1 行 |

```text
variant  scenario        result
small    scn/idle.yaml   passed
small    scn/turbo.yaml  skipped  the scenario is only for medium (its only)
medium   scn/idle.yaml   FAILED   line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but ...
medium   scn/turbo.yaml  passed   1 of 3 steps was skipped, 1 warning

medium scn/idle.yaml: line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but it was 640 (its sample of 100 ms)
to see a failed run in full, run it alone: vehicle_sil_launch run sim.yaml --speed max --variant medium --scenario scn/idle.yaml

FAILED: 4 runs, 2 passed, 1 failed, 1 skipped
```

| 表の `result` | 意味 | 右の列 |
|---|---|---|
| `passed` | その組の `run` が成功した | 飛ばした手順の数、確認しなかった `expect` の数、警告の数（あるものだけ） |
| `FAILED` | 照合か実行が失敗した（`run` の終了コードが 1 か 3） | 最初のエラー（シナリオのエラーなら行つき）と、残りの数 |
| `skipped` | シナリオの `only` に、この機種がない | `only` の機種 |
| `interrupted` | この組の途中で中断された | 中断のシグナルかキー |
| `not run` | 実行しなかった（中断、`--fail-fast`、または前の組でランチャーの SIL Kit の接続が閉じなかった） | 理由 |

- `passed` の「確認しなかった `expect`」は、`ramp` と `wave` の横の `expect` です（`1 expect was not checked`）。
- `passed` の警告の中身は、その組を 1 つだけ実行するか、`--json` の `runs[].run` で見ます。
- `FAILED` が `--strict` で警告だけのときは、右の列は最初の警告です。
- 機種のない設定ファイルでは、`variant` の列がありません。
- 名前付きケースを持つ組が 1 つでもあるときは、`scenario` の後ろに `case` 列が表示されます（ケースなしの行は `-`）。

実行中、`test` は起動する participant を名前だけ（`starting Engine`）で知らせ、`run` が出す長い起動コマンドは出しません。全文が要るときは、下の `run` コマンドで見ます。右の列は 80 文字で切られ、末尾に `...` が付きます。表の下に、失敗した組ごとに、その組だけを実行し直すコマンド（`to see a failed run in full, ...`）が出ます（多いときは 10 組まで。残りは `and N more failed runs` で知らせます）。表でエラーが切られたとき、または複数の組が失敗したときは、コマンドの前の行に、その組（`<variant> <scenario> <case>`）とエラーの全文が出ます。コマンドには、`test` に付けた引数のうち、その組に適用されるものを並べるので、同じ実効設定で再現されます。並べるのは、`--case`（名前付きケースの実行だったとき）、CLI の `--param`（その組のシナリオにある名前だけ。`--request` のパラメーターは `--request` 側に残ります）、CLI の `--disable`、CLI の `--enable`、`--strict` または `--strict=false`（`--request` を上書きするとき）、`--request`（`test` に `--request` を渡していた場合にそのまま引き継ぎ）、`--stop-at-ms`（`--request` なし、または CLI の `--stop-at-ms` が `--request` を上書きしていたとき）、`--participant-start-timeout-ms`、`--participant-stop-timeout-ms`、`--timeout-ms`、`--describe-timeout-ms`、`--external-registry` です。コマンドには、`test` が既定の速度で実行したとき `--speed max` が付きます。`speed` が `--request` から来ている場合や、時間のロックで速さ 1 になった組には付きません（[外につながる実行の時間](simulation-connect.md#外につながる実行の時間--time-policy)）。CLI で `--time-policy free` または `--time-policy realtime` を指定して設定・上書きしていれば、それも付きます。`-` で始まる相対パスの設定ファイル名には `./` を付けて `run` の直後に置きます（末尾の `["--", "<config>"]` は付きません）。`--` で始まるオプション値は `--opt=<value>` 形式で出力します。空白などを含むパスと値は、POSIX のシェル（sh、bash）表示用に `'...'` で囲みます。`rerun_command` は POSIX シェル表示専用であり、Windows のコマンドプロンプトや PowerShell へのコピペには対応していません。Windows やプログラムからの呼び出しでは、`rerun_args` を直接渡し（`subprocess.run([launcher, *args], shell=False)`）、相対パス解決のため元の作業ディレクトリを維持したうえで新しい出力ディレクトリへ保存してください。

最後の行は、`passed`、`FAILED`、`interrupted` のどれかと、組の数です。`interrupted` と `not run` の数は、あるときだけ書きます。

| 場合 | 最後の行の末尾 |
|---|---|
| 接続が閉じなかったので、残りを実行しなかった | `(the launcher's connection to the simulation did not close)` |
| `--strict` を付けた | `(--strict)` |

### `test` 全体の指摘

`test` 全体の指摘は、表の後に `<重大度>: <設定ファイル>: <文> [<code>]` の 1 行で書きます（`--json` では `findings[]`）。

| `code` | 重大度 | 意味 |
|---|---|---|
| `test-nothing-run` | 警告 | 実行した組が 1 つもない（全部が `skipped`）ので、何も確認していない（`--strict` では失敗） |
| `test-runs-left` | エラー | 中断されていないのに、実行しなかった組がある |
| `test-speed-set` | 注記 | `role: bridge` の participant や `connect` の指定が外とつないでいるために、最速でなく速さ 1 で実行した組がある（`test` 全体で 1 回。最初のそういう組の注記 `outside-speed-set` の文を添える） |
| `request-params-unused` | 注記 | `--request` 由来のパラメーターのうち、どのシナリオでも宣言・使用されなかったもの（無視され、`--strict` でも失敗にしません） |

`test-runs-left` は、ある組の後でランチャー自身の SIL Kit の接続が閉じなかったときに出ます（その組の警告 `connection-not-closed`。[止め方](#止め方)）。このとき `test` は、同じプロセスで次のシミュレーションを始めずに終わっています。`not run` の組を、`--variant` とシナリオの位置引数で選んで実行し直します。

### `test` の終了コード

| 終了コード | 意味 |
|---|---|
| 0 | 失敗した組も、実行しなかった組もない |
| 1 | 失敗した組が 1 つ以上ある |
| 1 | 中断されていないのに実行しなかった組がある（`test-runs-left`） |
| 1 | `--strict` で、実行した組が 1 つもない（`test-nothing-run`） |
| 3 | 設定ファイルを読めない（何も実行していません） |
| 3 | 結果を書けない、`vehicle_sil_launch` 自身の想定外の失敗 |
| 4 | 引数のエラー（何も実行していません） |
| 130 | 中断された（その前に失敗した組があっても 130） |

`test` は止めるコマンドを受けないので、終了コード 5 はありません。要求した仮想停止時刻までにシナリオの判定が決まらなかったケースは未完了となり、失敗したケースとして数えます（終了コード 1）。シグナルによる中断は 130、壁時計の上限 `--timeout-ms` による失敗は 1 です。

`skipped` は失敗に数えません。全部が `skipped` でも、`--strict` がなければ 0 です。設定ファイルの `manual: true` の participant のエラーも 4 です。

### JSON（`test --json`）

1 つの JSON のオブジェクトです。ルール（キーの順、`null`、字下げ、改行、バージョンの上げ方と読む側の扱い）は照合の JSON と同じです。

| キー | 値 |
|---|---|
| `vehicle_sil_test` | 形式のバージョン（今は 2） |
| `vehicle_sil` | `vehicle_sil_launch` の vehicle-sil のバージョン |
| `file` | 設定ファイル（引数に書いたとおり） |
| `result` | `"passed"`、`"failed"`（終了コード 1 の全部）、`"interrupted"`、`"unreadable"`、`"usage"` |
| `strict` | `--strict` を付けたか |
| `variants` | 実行する機種（設定ファイルの順）。機種のない設定ファイルでは空 |
| `scenarios` | 実行するシナリオ（表に出る名前、実行する順） |
| `passed`、`failed`、`skipped`、`interrupted`、`not_run` | それぞれの結果の組の数 |
| `runs[]` | 組ごとの結果（下の表）。実行する順 |
| `findings[]` | 何も実行しなかった理由（`result` が `"usage"` か `"unreadable"` のとき）と、`test` 全体の指摘（`test-nothing-run`、`test-runs-left`、`test-speed-set`、`request-params-unused`）。なければ空 |

`findings[]` は、照合の `findings[]` と同じ形です。

`runs[]` のキー:

| キー | 値 |
|---|---|
| `variant` | 機種（機種のない設定ファイルでは `null`） |
| `scenario` | シナリオ |
| `result` | `"passed"`、`"failed"`、`"skipped"`、`"interrupted"`、`"not_run"` |
| `reason` | 表の右の列（なければ `null`） |
| `run` | その組の `run --json` と同じオブジェクト（`skipped` と `not_run` では `null`）。その `check` には `participants` と `networks` がありません。機種ごとに 1 回、`check --json --variant <機種>` で得られます |
| `case` | 名前付きケースを実行したときだけ `run` の後ろに入る |
| `rerun_command` | `result` が `"failed"` のときだけ入る。その組だけを単独で再実行する POSIX シェル表示用コマンド（表の下に出るコマンドと同じ。Windows の cmd / PowerShell へのコピペは非対応） |
| `rerun_args` | `result` が `"failed"` のときだけ入る。実行ファイル名を除く引数配列（例: `["run", "sim.yaml", "--speed", "max", "--scenario", "..."]`）。元の作業ディレクトリを維持してプロセス起動 API（`shell=False`）へ直接渡し、再実行の出力は新しいディレクトリに分ける。`-` で始まる相対パス設定ファイルには `./` を付けて `"run"` の直後に配置され（末尾の `["--", "<config>"]` なし）、`--` で始まるオプション値は `--key=value` を維持する。`--timeline`・`--record`・`--record-events`・`--record-can`・`--record-after-fail-ms` などの追加オプションを `"run"` の直後に挿入すれば、新形式と旧形式 `["--", "<config>"]` の両方で互換（新形式は末尾追記も可） |

`version --json` の `formats` の `test` が、この JSON のバージョンです。`features` には `test` の項目はありません。

## 1 つのランチャーで順に実行する（`vehicle_sil_launch serve`）

`vehicle_sil_launch serve <file>` は、1 つの設定ファイルに対して常駐し、標準入力の `{"command":"run"}` コマンドごとに 1 つずつ順に実行します。各実行は独自の SIL Kit registry、controller、hub、Control Server、participant プロセス、シナリオを作成して破棄し、前の実行の状態を持ち越さずに毎回仮想時刻 0 から開始します。

```sh
vehicle_sil_launch serve [--once] [--external-registry <uri>] [--log-dir <dir>] [--timeout-ms <ms>] \
  [--describe-timeout-ms <ms>] [--participant-start-timeout-ms <ms>] [--participant-stop-timeout-ms <ms>] \
  [--events-stall-ms <ms>] [--control <address> [--control-credentials <file>] \
  [--control-tls-cert <file> --control-tls-key <file>] [--control-audit-log <file>]] \
  [--] <file>
```

- `serve` は常に標準出力に NDJSON イベントを書き、標準入力からコマンドを読みます（[simulation-events.md](simulation-events.md#常駐ランチャーserve) の「常駐ランチャー（`serve`）」）。`--events`、`--stdin-commands`、`--file-only` の指定は使い方の誤りです。
- 実行ごとのオプション（`--scenario`、`--case`、`--variant`、`--param`、`--after-scenario`、`--allow-scenarios`、`--speed`、`--strict`、`--start-paused`、`--stop-at-ms`、`--disable`、`--enable`、`--manual`、`--record`、`--record-after-fail-ms`、`--record-events`、`--record-can`、`--can-max-bytes`、`--connect`、`--connect-virtual`、`--time-policy`、`--request`、`--timeline`）はコマンドラインで受け付けません。各 `{"command":"run"}` コマンドの `"request"` ファイルまたはインライン `"intent"` オブジェクト（および `"timeline"` パス）で指定します。`"allow_scenarios": true` で始めた実行は、実行中に `{"command":"run_scenario",...}` も受け付けます。
- `{"command":"prepare"}` は束縛中の `<file>` を `--file-only` 相当で検証し（任意の `"variant"`、`"disable"`、`"enable"`、`"manual"` 配列を指定可能）`prepare` を返し、`{"command":"status"}` は `status` を返します。
- `--log-dir <dir>` を指定すると、実行ごとの participant ログを `<dir>/<Run ID>/` に書きます。
- `--control-credentials <file>` は実行ごとに読み直すため、呼び出し側は実行ごとにトークンを差し替えられます。
- 同時に実行できるのは 1 つだけです。実行が終わって `result`（`status.launcher_state` が `ready` または `unprepared` に戻る）が出る前に届いた `run` または `prepare` コマンドは `busy` で拒否され、待ち行列には積みません。
- **Run 単位の障害状態分離**: CAN の選択障害ルール（`faults`）と `vehicle_sil_can_bus_simulator` 子プロセスは Run 単位に厳密に隔離され、常駐ランチャーの状態へは一切保持しません。障害 Run が完走した後も、`until_ms` より前に途中停止で中断した後も、後続の正常 Run は `vehicle_sil_can_bus_simulator` を起動せず、障害状態を一切持ち越しません。
- 失敗・タイムアウト・停止で終わった実行を自動で再実行することはありません。

### `serve` の制限

- **固定の registry アドレス（`registry_uri` または `manual` participant）**: 複数回実行の `serve`（`--once` なし）は、SIL Kit registry のアドレスを固定する構成（明示の `registry_uri`、または既定ポート 8500 で待つ `manual` participant）を、`--describe` やプロセス起動を行う前に拒否します。その実行は理由を記した `usage` の `result` で終わり、ランチャーは `status` で `ready`（または `unprepared`）に戻ります。Run ID は SIL Kit の参加を覆わないため、前の実行から遅れて起動した同名の participant が次の実行に混入するのを防ぐための制限です。これらの構成は `vehicle_sil_launch run` または `vehicle_sil_launch serve --once` で実行してください。
- **プロファイリングトレース（`VEHICLE_SIL_TRACE`）**: `VEHICLE_SIL_TRACE` が設定されていると、複数回実行の `serve`（`--once` なし）は起動時に使い方の誤り（終了コード 4、`result` イベント付き）で終了します。常駐プロセス内に実行ごとのトレースリングが蓄積するためです。1 回の実行をトレースするには `vehicle_sil_launch run` または `vehicle_sil_launch serve --once` を使ってください。

### `serve` の停止と終了コード

- Run ID を指定した標準入力の `stop`（`{"command":"stop","run":"<Run ID>"}`）や、一致する Run ID の Control API `Stop` は、現在の実行だけを止めます。終了処理が正常に終わればランチャーは `result`（`status.launcher_state` が `ready` または `unprepared` に戻る）を出し、次の `run` を受け付けます。
- 標準入力の `stop` に任意の真偽値 `"force"` を指定すると、冪等な通常停止（`false`、再送しても強制に昇格しない）または即時強制停止（`true`、閉じる待ちを打ち切る）を選べます。省略時は従来の `1 -> 2` 昇格動作を保ちます。
- 実行が自身の SIL Kit 接続を閉じている途中に届いた 1 回目の `stop` は、閉じる待ちを打ち切りません。打ち切るのは 2 回目の `stop`（`force: true` または `force` 省略時の昇格）かランチャー終了の要求だけです。
- `SIGINT`、`SIGTERM`、`SIGHUP`（Windows では `CTRL_C_EVENT`、`CTRL_BREAK_EVENT`、`CTRL_CLOSE_EVENT`）、標準入力の EOF、または標準出力の閉鎖はランチャーの終了を意味します。実行中であればその実行を止め、`result` に `"launcher_ends": true` を付けて（`ready` には戻らずに）終了します。
- 自身の SIL Kit 接続を期限内に閉じられなかった場合（`connection-not-closed`）や内部例外が発生した場合、その実行の `result` に `"launcher_ends": true` を出して終了コード 6 で即座に終了します。呼び出し側は次の実行のために新しいランチャーを起動します。

| 終了コード | 意味 |
|---|---|
| 0 | 待機中に標準入力が EOF に達した |
| 4 | 起動時の使い方の誤り（`--once` なしでの `VEHICLE_SIL_TRACE` 設定時を含む） |
| 6 | 実行がランチャーを未確定状態に残した（`connection-not-closed` または内部エラー。`"launcher_ends": true`） |
| 130 | シグナル・コンソールイベント、実行中の標準入力 EOF、またはイベント出力の閉鎖による中断 |

## Vector SIL Kit Dashboard で実行を観測する（`--external-registry`）

既定では、`vehicle_sil_launch` は Vector SIL Kit Dashboard 用の HTTP クライアントを含まないプロセス内 SIL Kit registry を起動します。`--external-registry silkit://<loopback-host>:<port>` を渡すと、`run`、`serve`（[gui.md](gui.md) の Hot 起動を含む）、`test` は、`--dashboard-uri` 付きで別途起動した公式 Vector `sil-kit-registry` などの外部 `sil-kit-registry` に接続し、Vector SIL Kit Dashboard 上で各実行の participant（`SimulationController` と起動した全 participant）、ライフサイクル状態遷移、ネットワークトポロジーを表示できます。

```sh
# 1. Start Vector SIL Kit Dashboard separately (browser UI on 8080, OTLP/REST ingestion on 8082),
#    then start an official Dashboard-capable sil-kit-registry once:
sil-kit-registry --listen-uri silkit://127.0.0.1:8500 --dashboard-uri http://localhost:8082

# 2. Run any existing scenario or configuration through the external registry:
vehicle_sil_launch run --external-registry silkit://127.0.0.1:8500 \
  --speed 1 --scenario scenarios/throttle_step.yaml simulation.yaml
```

- **明示オプトインとループバック限定**: `--external-registry` を付けない限り、従来どおりプロセス内の registry で動きます。`--external-registry` が受け付けるのはループバックアドレス（`127.x.x.x`、`[::1]`、`localhost`）と `1` から `65535` の具体的なポート番号だけで、`/path`、`?query`、`#fragment` は付けられません。`simulation.yaml` の `registry_uri` とは併用できません（終了コード 4）。
- **実行ごとの分離（`silkit://<host>:<port>/vsil-<id>`）**: `vehicle_sil_launch` は実行ごとに新しい 16 桁 hex のシミュレーション名（`silkit://127.0.0.1:8500/vsil-<16hex>`）を採番し、`SimulationController` と起動するすべての participant に渡します（`run --json` の `registry_uri`、`serve` の `registry` イベント、`[vehicle_sil_launch] registry at ...`）。連続する `run`、`serve`、および GUI の **Start** → **Stop** → **Start** は、前の実行の終了処理と衝突したりデータが混ざったりすることなく、Vector SIL Kit Dashboard 上で別々の Simulation として記録されます。終了イベント（`SimulationEnd`）を最後まで送信させるため、外部の `sil-kit-registry` は実行をまたいで起動したままにしてください。
- **外部 registry や Dashboard に到達できないとき**: `--external-registry` の先に `sil-kit-registry` がいなければ、手順 3 で `SimulationController` の接続が失敗し、ブリッジや ECU を 1 つも起動せずに終了します（`result: "setup_failed"`、終了コード 3）。`sil-kit-registry` が動いていて Vector SIL Kit Dashboard だけに到達できない場合は、`sil-kit-registry` 側で警告が出るだけで、シミュレーション自体は通常どおり完走します。
- **Participant の Remote Metrics（`--silkit-config`）**: 特定の participant について SIL Kit のカウンターや統計値を Vector SIL Kit Dashboard に送るには、`Remote` メトリクスシンクを書いた SIL Kit 設定ファイルを `simulation.yaml` の `participants[].command`（または `variants` の項目）に `--silkit-config` で渡します。

```yaml
# remote-metrics.silkit.yaml
Experimental:
  Metrics:
    UpdateInterval: 1
    Sinks:
      - Type: Remote
```

```yaml
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu, --silkit-config, remote-metrics.silkit.yaml]
    step_ms: 10
```

  `UpdateInterval` は実時間の秒単位（最小 `1` 秒）で測られるため、周期メトリクスを確認するときは実時間で 1〜2 秒以上動くように速度付き（`--speed 1` や GUI の対話実行）で動かしてください。数ミリ秒で終わる `--speed max` の実行では、最初の周期送信の前に実行が終わります。

## 外部レジストリの受動 CAN 監視（`vehicle_sil_launch monitor`）

`vehicle_sil_launch monitor` は、シミュレーションを起動・統制せずに外部のループバック SIL Kit registry へ受動的に接続し、指定したネットワーク上の CAN / CAN FD フレームをテキストまたは NDJSON で出力します（`version --json` の feature `can-monitor`）。

```sh
vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1
vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1 --network CAN2 --json --stdin-commands
```

| オプション | 意味 |
|---|---|
| `--registry <uri>` | 必須。ループバックの SIL Kit registry URI（`127.x.x.x`、`[::1]`、`localhost`、具体的なポート `1`〜`65535`、`/path`・`?query`・`#fragment` 不可）。 |
| `--network <name>` | 必須・複数指定可（制御文字を含まない空でない一意な名前を `1`〜`32` 個）。受動的にタップする CAN ネットワーク名を明示する。 |
| `--name <participant>` | 任意の SIL Kit participant 名（制御文字不可。既定: `vehicle_sil_can_monitor_<pid>`）。 |
| `--json[=true\|false]` | 人向けテキスト行の代わりに、Events v4 NDJSON（`hello`、`can_status`、`can_batch`、`can_dropped`、`heartbeat`）を標準出力へストリーム出力する（[スタンドアロン CAN モニター（`monitor --json`）](simulation-events.md#スタンドアロン-can-モニターmonitor---json)）。 |
| `--stdin-commands[=true\|false]` | 標準入力から JSON `{"command":"stop"}` を受け取り、標準入力 EOF で正常終了する。 |
| `--timeout-ms <ms>` | 実時間で `<ms>` ミリ秒経過後に自動停止する（`1`〜`86400000`）。 |
| `--events-stall-ms <ms>` | `--json` の標準出力書き込みが `<ms>` ミリ秒まったく進まないときに中断する（`1000`〜`86400000`、既定 `30000`）。 |

- **非干渉の受動接続（`autonomous-nosync`）**: `monitor` は `TimeSyncService` を持たない `OperationMode::Autonomous`（仮想時刻同期なし、`listen_on_network: false`）で SIL Kit に参加するため、協調仮想時刻シミュレーションの進行を止めたり遅らせたりしません。各 CAN タップは純粋な RX 専用オブザーバーであり、`SetBaudRate()` や `SendFrame()` を一切呼び出しません。
- **`--network` 名の明示が必須**: SIL Kit は受動参加側へ稼働中 CAN バス一覧を自動通知しないため、監視したいネットワーク名をすべて `--network` で明示する必要があります。
- **事前参加と実行中の途中参加（late join）**: `monitor` は participant 起動完了前にライブキャプチャリングを有効化するため、事前参加では最初のフレームから捕捉できます。実行中のシミュレーションや外部レジストリへの途中参加では、ピアが活発に動いていれば通常 ~2〜9 ms でピアハンドシェイクが完了し、同期ピアがステップ間でスリープしている場合は最大 1 ステップ程度かかります。ハンドシェイク完了前に流れたフレームは遡って観測できません。
- **仮想時刻と時刻なしフレーム**: 仮想時刻同期 participant が送出したフレームには仮想時刻が付きます（`--json` では `at_ms >= 0`、テキスト出力では小数 3 桁のミリ秒）。仮想時刻を持たない非同期送信元からのフレーム（SIL Kit の `timestamp < 0`）も破棄せず保持し、`--json` では `at_ms: null`、テキスト出力では `-` として出力します（`<time_ms or ->  <bus>  <STD|EXT>[ FD][ RTR]  <0xID>  [<dlc>][  <hex>]`）。
- **バス観測と ECU 受信の区別**: 出力されるフレームは仮想 CAN バス上の受動的な観測結果であり、特定の宛先 ECU が受信・処理したことを示すものではありません。

| 終了コード | 意味 |
|---|---|
| 0 | 正常停止（`{"command":"stop"}`、`--stdin-commands` 時の標準入力 EOF、または `--timeout-ms` 到達） |
| 3 | 外部 registry への接続またはランタイム起動の失敗 |
| 4 | 使い方の誤りまたは引数検証エラー |
| 130 | OS シグナルによる中断（`SIGINT`、`SIGTERM`、Ctrl+C） |

## v0.6.0 の CLI からの移行

v0.6.0 以降、コマンド解釈の厳格化と日常的な `run` の使いやすさ向上のため、`vehicle_sil_launch` の CLI が整理されました。旧構文を使うスクリプトは次のように更新してください。

| 項目 | v0.6.0 の挙動 | 現在の挙動と移行方法 |
|---|---|---|
| コマンド前のオプション | `<command>` より前のオプション（例: `vehicle_sil_launch --json run sim.yaml`）を受理していた。 | 終了コード 4 で拒否されます。オプションはすべて `<command>` の後ろに置いてください（`vehicle_sil_launch run --json sim.yaml`）。先頭の `--help`・`-h`・`--version [--json]` は引き続き使えます。 |
| `--late-tolerance-ms` | `check`・`run`・`test` の CLI で受理していた。 | CLI から廃止されました（終了コード 4）。`--request` の JSON ファイル（または `serve` `intent`）で `"late_tolerance_ms"` を指定してください。 |
| `--timeline` なしの `run` 記録オプション | `--timeline` なしの `--record`・`--record-after-fail-ms`・`--record-events`・`--record-can` は黙って無視されていた（終了コード 0）。 | `run` の CLI で `--timeline` なしに指定すると使い方の誤り（終了コード 4）になります。`--timeline <file>` を付けるか、要求ファイル由来のフラグを `--record-events=false` / `--record-can=false` で無効にしてください。`--request` 由来のみの記録設定は引き続き許可され、注記 `request-record-unused` を出力します。 |
| `--events` とエラー時の標準エラー出力 | `--events` は専用の移行エラーを出し、引数エラー時はヘルプ全文を標準エラー出力に出していた。 | `--events` は通常の未知オプション（終了コード 4。`serve --once` または `serve` を使用）になり、引数エラー時は `vehicle_sil_launch <command> --help` を案内する 1 行ヒントを出力します（`--json` の `result: "usage"` と終了コード 4 は不変です）。 |
| `--key=value`、`--flag=true\|false`、`--after-scenario` | `--key value` と加算のみの真偽フラグのみで、`after_scenario` は要求ファイル専用だった。 | `--key=value`、`--flag=true\|false`（`--strict=false`・`--start-paused=false`・`--record-events=false`・`--record-can=false` などの双方向 `--request` 上書き）、および `run`/`check` での `--after-scenario stop\|pause` が使えるようになりました。 |
| `test` のシナリオ指定と `--request` | `test` は `--scenarios <ディレクトリかファイル>...` を必須とし、`--request` では `stop_at_ms` と `late_tolerance_ms` だけを受理していた。 | `--scenarios` は廃止されました（終了コード 4）。シナリオは `<config>` の後ろに位置引数で渡します（`test sim.yaml scenarios/`、省略時は `<config_dir>/scenarios`）。`test --request` は共有できる実行設定（`variant`、`params`、`disable`、`enable`、`connect`、`time_policy`、`speed`、`strict`、`stop_at_ms`、`late_tolerance_ms`）と無害な既定値を受理するようになりました。 |

```sh
# Before (v0.6.0):
vehicle_sil_launch --json run sim.yaml --late-tolerance-ms 25 --scenario scn.yaml

# After: put late_tolerance_ms in bench.json and pass options after the command:
vehicle_sil_launch run sim.yaml --json --request bench.json --scenario scn.yaml --strict=false
```

## 関連するドキュメント

- 設定ファイルの書き方と引数の一覧 → [simulation-config.md](simulation-config.md)
- バスを外につなぐ（`--connect`、`connections`） → [simulation-connect.md](simulation-connect.md)
- タイムライン記録（`--timeline`、`--record`、`--record-events`、`--record-can`）と形式 → [timeline.md](timeline.md)
- 照合と、照合の指摘 → [simulation-check.md](simulation-check.md)
- `serve [--once]` のイベントと、標準入力のコマンド → [simulation-events.md](simulation-events.md)
- シナリオの書き方 → [scenario.md](scenario.md)
- 実行中の変数をプログラムから読み書きする → [control-api.md](control-api.md)
- 複数の PC で動かす手順 → [howto/multi-pc.md](howto/multi-pc.md)
