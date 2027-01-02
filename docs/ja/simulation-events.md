# プログラムから使う（`serve`、`--stdin-commands`、`version`）

[English](../simulation-events.md)

GUI やスクリプトなどのプログラムから `vehicle_sil_launch` を起動して、経過と結果を読み、止めるためのリファレンスです。実行の流れ、止め方、結果は [simulation-run.md](simulation-run.md) にあります。

| 使うもの | できること | 節 |
|---|---|---|
| `serve [--once]` | 実行の経過を NDJSON イベント（`vehicle_sil_events: 4`）として標準出力に書き、標準入力からコマンドを読みます。 | [イベント](#イベントserve---once)、[常駐ランチャー（`serve`）](#常駐ランチャーserve) |
| `monitor --json [--stdin-commands]` | 実行を起動せずに外部のループバック SIL Kit registry から CAN フレームを受動取得し、Events v4 NDJSON として出力します。 | [スタンドアロン CAN モニター（`monitor --json`）](#スタンドアロン-can-モニターmonitor---json) |
| `run --stdin-commands` | 単発の `run` で標準入力からコマンドを読みます。 | [標準入力のコマンド](#標準入力のコマンドrun---stdin-commands) |
| `version --json` | この `vehicle_sil_launch` が書く形式のバージョンと、機能の一覧を書きます。 | [バージョンと機能の一覧](#バージョンと機能の一覧vehicle_sil_launch-version) |

```sh
vehicle_sil_launch version --json
vehicle_sil_launch check --json simulation.yaml
vehicle_sil_launch serve --once simulation.yaml   # 標準入力に {"command":"run"} を送って開始
```

## イベント（`serve [--once]`）

`serve` と `serve --once` は標準出力に、1 行に 1 つの JSON のオブジェクトを、起きた順に書きます（NDJSON）。文字コードは UTF-8、改行は `\n` で、行の中に改行はありません。1 行ごとに書き出します（`run --events` は廃止され終了コード 4 になります。1 回だけの実行は `serve --once`、複数回の実行は `serve` を使います。[常駐ランチャー（`serve`）](#常駐ランチャーserve) を参照）。どの行も、次の 3 つのキーで始まります。

| キー | 値 |
|---|---|
| `event` | イベントの種類 |
| `seq` | 0 から 1 ずつ増える整数（書いた行の順と同じで、抜けません） |
| `t_ms` | イベントが起きたときの、`vehicle_sil_launch` が始まってからの実時間（ミリ秒、整数） |

読む側は、`seq` で、行を取りこぼしていないことを確認できます。`t_ms` は、行の順に見て、戻りません。

### イベントの種類

| `event` | いつ | ほかのキー |
|---|---|---|
| `hello` | 最初の行 | `vehicle_sil_events`、`vehicle_sil`、`pid`、`file`、`arguments`、`launcher`、`features` |
| `phase` | 段階が変わったとき | `phase` |
| `check` | 照合が終わったとき | `check` |
| `control_server` | `--control` の Control Server が待ち受けを始めたとき（`registry` の前） | `address`、`tls`、`credentials` |
| `registry` | registry が待ち受けを始めたとき | `uri` |
| `participant` | participant の状態が変わったとき | `name`、`state` |
| `control_link` | シミュレーションが始まった直後（`phase` の `running` の前）に、participant ごとに 1 回 | `name`、`state`、`variables`、`version` |
| `log` | participant か `vehicle_sil_launch` が 1 行書いたとき | `source`、`line` |
| `log_dropped` | 読む側が遅くて `log` を書けなかったとき、その場所に | `count`、`sources` |
| `can_status` | ライブ CAN キャプチャ（`record_can`）が始まったとき、終わったとき | `state`、`networks`、省略可能な `max_bytes` |
| `can_batch` | ライブ CAN フレーム（`record_can`）を記録したとき | `networks`、`frames`、省略可能な `seqs` |
| `can_dropped` | CAN フレームがキャプチャリング上限、時刻なし、または読む側の遅れで落ちたとき | `count`、`queue`、`stream`、`untimed` |
| `outside` | `--connect` のある実行で、ブリッジの数が変わったとき（ネットワークごとに 1 秒に 1 回まで） | `network`、`to_outside`、`from_outside` |
| `fault` | CAN 選択通信障害ルールのある実行でルール別実績を通知するとき（実行ウィンドウ内、`result` より前） | `index`、`placement`、`network`、`participant`、`controller`（指定時）、`direction`、`requested_start_ms`、`requested_end_ms`、`effective_start_ms`、`effective_end_ms`、`end_reason`、`drop_counts`、`matched_controllers` |
| `finding` | 実行の指摘が決まったとき | 結果の `findings[]` の 1 つと同じキー |
| `scenario_start` | 動的 `run_scenario` コマンドでシナリオが始まったとき | `id`、`scenario_id`、`file`、`name`、`case`（指定時）、`steps`、`end_ms`、`params`（設定時）、`findings` |
| `scenario_step` | `--scenario` または実行中の動的シナリオの手順が始まったとき、決まったとき | `scenario_id`（動的シナリオのみ）、結果の `scenario.steps[]` の 1 つと同じキー（`failure` を除く） |
| `scenario_result` | 動的シナリオが終わったとき（成功・失敗・未完了） | `scenario_id`、`scenario` |
| `time` | 仮想時間が進んだとき、別の時刻で一時停止したとき、遅れているとき | `sim_ms`、`actual_speed`、`late_steps`、`max_late_ms`、`slipped_ms`、`late_ms` |
| `state` | 実行の状態か、受け付ける操作が変わったとき | `rev`、`phase`、`paused`、`paused_at_ms`、`holding`、`speed`、`pacing`、`stop`、`scenario`、`handed_over`、`scenario_over_at_ms`、`allowed`、`outside` |
| `command` | コマンドを受けたとき | `command`、`source`、`accepted`、`message`、`reason`、`ms`、`at_ms`、`id` |
| `heartbeat` | 1 秒のあいだ何も書かなかったとき | なし（3 つのキーだけ） |
| `result` | 最後の行 | `result` |

### イベントごとのキー

`hello`:

| キー | 値 |
|---|---|
| `vehicle_sil_events` | イベントの形式のバージョン（今は 4。`launcher`、`status`、`run_start`、`prepare` および実行ごとの `run` キーは [常駐ランチャー（`serve`）](#常駐ランチャーserve) を参照） |
| `vehicle_sil` | vehicle-sil のバージョン |
| `pid` | `vehicle_sil_launch` のプロセス ID |
| `file` | 設定ファイル（引数に書いたとおり。わからなければ `null`） |
| `arguments` | 受け取った引数の配列 |
| `launcher` | このプロセスの ID。GUI は `status.instance` と一致するときにだけ、この `hello` の機能一覧を使います。 |
| `features` | `serve` と `serve --once` が受け付ける機能名の配列。`expect-xl-v1` は `--control` の有無にかかわらず、リクエストの `expect_xl` で選択した Vector XL チャンネルを照合できることを示します。Control Server を組み込んだビルドでは `gui-operator-v1` も入ります。 |

`phase` の `phase`:

| 値 | 段階 |
|---|---|
| `checking` | 照合 |
| `starting` | registry、controller、participant の起動 |
| `waiting` | 必須の participant がそろうのを待つ |
| `running` | シミュレーションが動いている |
| `stopping` | participant を終了させている |
| `ended` | すべて終わった |

この順に進み、戻りません。飛ばすことがあります（照合で失敗すれば `checking` の次は `ended`。準備できなかった実行は `starting` の次が `ended`、始まる前に止めた実行は `checking` の次が `ended`）。[実行の終わり方](#実行の終わり方)を見てください。

`check`、`registry`、`result`、`control_server`:

| イベント | キー | 値 |
|---|---|---|
| `check` | `check` | `check --json` と同じオブジェクト（[JSON](simulation-check.md#json--json)） |
| `registry` | `uri` | participant が接続する URI |
| `result` | `result` | `run --json` と同じオブジェクト（[JSON](simulation-run.md#jsonrun---json)）。その `check` には `participants` と `networks` がありません。これらはイベント `check` にあります |
| `control_server` | `address` | クライアントが接続するアドレス（ポート 0 なら選ばれたポート） |
| `control_server` | `tls` | TLS か |
| `control_server` | `credentials` | 呼び出しにトークンが必要か |

`control_link`:

| キー | 値 |
|---|---|
| `name` | participant の名前 |
| `state` | 結果の `participants[].control_link.state` と同じ 5 つ |
| `variables` | `state` が `connected` のときだけあります（結果の同じ名前のキーと同じ意味）。 |
| `version` | `state` が `version_mismatch` のときだけあります（結果の同じ名前のキーと同じ意味）。 |

`control_link` を書くのは、起動した participant と、利用者が起動する（manual の）participant です。

`log` と `log_dropped`:

| イベント | キー | 値 |
|---|---|---|
| `log` | `source` | participant 名か `vehicle_sil_launch` |
| `log` | `line` | その行（[`log` の行](#log-の行)） |
| `log_dropped` | `count` | 書かなかった `log` の数 |
| `log_dropped` | `sources` | `source` ごとの数のオブジェクト（例: `{"Engine": 120, "vehicle_sil_launch": 1}`） |

`log_dropped` は[読む側が遅いとき](#読む側が遅いとき読まないとき)にあります。

`can_status`、`can_batch`、`can_dropped`（`record_can: true` の `serve [--once]` 実行、またはスタンドアロンの `monitor --json`）:

| イベント | キー | 値 |
|---|---|---|
| `can_status` | `state` | `"recording"`、`"no_can_networks"`、`"ended"` のいずれか |
| `can_status` | `networks` | 構成順（`monitor` では `--network` 指定順）の CAN ネットワーク名の配列（`state` が `"no_can_networks"` のときは `[]`） |
| `can_status` | `max_bytes` | 省略可能（通常実行で `state` が `"recording"` のときに出力）: C++ CAN リングバッファのバイト予算（`can_max_bytes`、既定 `67108864`） |
| `can_batch` | `networks` | 各フレームの `net_idx` が指す CAN ネットワーク名の配列 |
| `can_batch` | `frames` | `[at_ms, net_idx, id, flags, dlc, data_hex]` タプルの配列（`at_ms`: `>= 0` の有限な仮想時刻 ms、または `monitor --json` が観測した時刻なし・非同期フレームの `null`、`flags`: ビットマスク `1` 拡張 ID・`2` RTR・`4` CAN FD、`data_hex`: 大文字 16 進データ、RTR または 0 バイトでは `""`） |
| `can_batch` | `seqs` | 省略可能（リングバッファの正規通し番号が振られるときに出力）: `frames` と同じ並びの 1 始まり単調増加 `frame_seq` 整数の配列 |
| `can_dropped` | `count` | `queue`、`stream`、`untimed` を合わせたドロップ総数 |
| `can_dropped` | `queue` | ランチャーの固定長キャプチャリング満杯で上書きされたネットワーク別フレーム数 |
| `can_dropped` | `stream` | 読む側が遅いために `can_batch` から省かれたネットワーク別フレーム数 |
| `can_dropped` | `untimed` | `serve [--once]` 実行中に SIL Kit の `timestamp < 0` により除外されたネットワーク別フレーム数（`monitor --json` は時刻なしフレームを破棄せず `at_ms: null` として保持する） |

`fault`（Run に CAN 選択通信障害ルールが宣言されているとき、実行ウィンドウ内で `result` より前に決定論的な `index` 順でルールごとに 1 回出力）:

| キー | 値 |
|---|---|
| `index` | Run の統合済み障害リストにおける 0 始まりのルール添字 |
| `placement` | 障害が適用された位置（`"can_bus_simulator"`） |
| `network`、`participant`、`controller` | 対象の CAN ネットワーク、participant、任意のコントローラー（`controller` 未指定時は省略） |
| `direction` | `"tx"`、`"rx"`、または `"both"` |
| `requested_start_ms`、`requested_end_ms` | 要求された半開障害区間（仮想ミリ秒。`requested_end_ms` は nullable） |
| `effective_start_ms`、`effective_end_ms` | 実際に適用された仮想時刻ステップ境界（ms。未適用・未一致時は `null`） |
| `end_reason` | `"scheduled_end"`、`"cleared"`、`"run_ended"`、または `"aborted"` |
| `drop_counts` | `{ "tx_canceled": <整数>, "rx_suppressed": <整数> }`（シミュレータ報告なしのフォールバック時は `"measured": false` を付与） |
| `matched_controllers` | 一致した SIL Kit CAN コントローラー数（未一致時は `0`） |

各欄の詳細と Tap 配置の非対称性については [CAN 選択通信障害（`faults[]`）](timeline.md#can-選択通信障害faults) を参照してください。

`finding` のキーは、`severity`、`code`、`file`、`line`、`participant`、`network`、`message`、`detail` です。

`scenario_step` のキーは [scenario.md](scenario.md) の「出力」にあります。始まったときの `status` は `running` です。飛ばす手順（`status` は `skipped`、`at_ms` は null）は 1 回だけ書きます。動的シナリオ（`run_scenario`）では、これらのキーに加えて `"scenario_id"`（1 始まりの整数）が付きます。

`scenario_start` は、動的 `run_scenario` コマンドが受理されて開始するときに書きます。

| キー | 値 |
|---|---|
| `id` | `run_scenario` コマンドの整数 `id`（省略時は `null`） |
| `scenario_id` | 実行内でこの動的シナリオを識別する 1 始まりの連番整数 |
| `file` | 指定されたシナリオパス文字列、またはインライン `yaml` の `"<inline>"` |
| `name` | シナリオ名（無名なら `null`） |
| `case` | ケースが選択された場合のみ存在: ケース名 |
| `steps` | 展開されたシナリオ手順の数（飛ばした手順も含み、シナリオ要約の `steps` と一致します） |
| `end_ms` | シナリオ開始からの実効終了仮想時刻（ミリ秒）、または `null` |
| `params` | パラメーターが設定されている場合のみ存在: `{ "name", "value", "from" }` の配列 |
| `findings` | C++ のシナリオ読込み・照合の指摘配列（`check --json` の `findings[]` と同じ形式で、`scenario-mixed-absent`・`scenario-step-skipped`・`scenario-wave-undersampled` 等を含む。指摘がないときは `[]`） |

`scenario_result` は、動的シナリオが終わったとき（成功・失敗・未完了）に書きます。

| キー | 値 |
|---|---|
| `scenario_id` | `scenario_start` および `scenario_step` と一致する 1 始まりの整数 |
| `scenario` | `result.scenario` と同じシナリオ結果オブジェクト（[scenario.md](scenario.md) の「出力」）。ただし `"status"` の直後に `"start_ms"`（`P + time_step_ms` 以降で共通ステップ境界に整合したシナリオ開始時の仮想時刻、ミリ秒）が入り、インライン `yaml` では `"file"` が `"<inline>"` になります。`over_at_ms` は開始前に失敗した場合（`scenario-not-observed`、オーバーフロー）は `null`、開始後は `>= start_ms` になります |

`time`:

| キー | 値 |
|---|---|
| `sim_ms` | controller が見ている仮想時間（ミリ秒。減りません） |
| `actual_speed` | 直近 1 秒ほどの、進んだ仮想時間 ÷ 実時間（小数 3 桁） |
| `late_steps` | それまでに遅れたタイムステップの数 |
| `max_late_ms` | それまでの最大の遅れ |
| `slipped_ms` | それまでのずれの合計 |
| `late_ms` | 期限を過ぎてもまだ始まっていないタイムステップの、いまの遅れ（なければ 0） |

- `actual_speed` は、動いた時間が短いときと、一時停止している間に書く `time` では `null` です。
- 一時停止しているか、その時刻、指定の速度は、`time` にありません。最新の `state` の `paused`、`paused_at_ms`、`speed` を読んでください。
- 一時停止している間、最後の `time` は止まる前のものでありえます。その `sim_ms` は `paused_at_ms` より前のことがあり（ランチャーが次に見るまで。20 ms）、`actual_speed` と `late_ms` は止まる前の値のことがあります（最後の `time` と同じ時刻で止まったときは、新しい `time` を書きません）。
- `late_steps`、`max_late_ms`、`slipped_ms` は、結果の `timing` と同じ意味で、いま実行が終わったとしたときの値です。
- シミュレーションが止まっている間（仮想時間が進まず、`late_ms` が許容を超えて増えている間）も、`time` は 100 ms に 1 回まで書きます。

`command`:

| キー | 値 |
|---|---|
| `command` | コマンドの名前（読めなければ `null`） |
| `source` | `"stdin"`（行で来た）、`"eof"`（標準入力の終わり）、`"control_server"`（クライアントの呼び出し） |
| `accepted` | 受け付けたか |
| `message` | 受け付けなかった理由（受け付けたら `null`） |
| `reason` | 受け付けなかった理由のコード（[理由のコード](#理由のコード)。受け付けたら `null`） |
| `ms` | 受け付けた `step` にだけあります。実際に進む仮想時間（タイムステップの倍数に切り上げたもの） |
| `at_ms` | 受け付けた `step`、`run_until` と、時刻つきの `pause` にだけあります。`step` では、その step の後に止まる仮想時刻で、受け付けた時点で決まります（どこから数えるかは「標準入力のコマンド」を見てください）。ほかの 2 つでは、頼んだ仮想時刻（タイムステップの倍数に切り上げたもの）。その時刻がすでに過ぎている場合を除き、止まる時刻です（「標準入力のコマンド」を見てください） |
| `id` | 標準入力の行の `id` をそのまま返します（行になければ `null`。ほかの `source` でも `null`） |
| `time_epoch` | 実行内で判定したコマンドにあります: コマンドの適用または拒否後の 0 以上の単調増加する時間エポック（`uint64`）。実行の外で拒否したコマンドでは省略されます |
| `findings` | 拒否されたコマンドに指摘がある場合のみ存在（`--strict` 警告を含む `run_scenario` の `scenario-check-failed` 等）: `check --json` と同じ `severity`・`code`・`file`・`line`・`message` を持つ C++ 指摘配列 |

`command` を書くのは、`serve [--once]` で標準入力からコマンドを受けたときと、Control Server のクライアントが時間の操作か停止を呼んだとき（`--control`）です。時刻つきの `pause` は、クライアントからだけ来ます。標準入力の `step` と `run_until` は、任意の `if_time_epoch`（0 以上の `int64`、`0` から `2^63 - 1`、すなわち `9223372036854775807`）も受け付け、`state.time_epoch` が変わっていた場合は `epoch-mismatch` で原子的に拒否します。動的シナリオの終了だけでは `time_epoch` は進まないため、動的シナリオ終了前に取得した `if_time_epoch` は動的終了しか挟んでいなければ引き続き有効です（他の受理規則はそのまま適用され、次の `run_scenario` 開始、別の時間操作、または静的 `after_scenario: "pause"` の引き継ぎでは失効します）。`time_epoch` はシナリオの存続を保証しないため、シナリオの結果は `scenario_id` で対応する `scenario_result` を別途確認してください。相対 `step` は（`if_time_epoch` の有無、標準入力・Control Server を問わず）実際に一時停止中または開始前の初期保持（`holding`）のときだけ受け付け、未来の一時停止予約（`pause_target > now`）がある場合は副作用なしで `future-pause` で拒否します。停止要求の受理後は、最新の `if_time_epoch` を指定しても時間のコマンドと `run_scenario` は `not-running` で拒否されます（追加の `stop` は引き続き受け付けます）。

コマンドを送って答えを待つプログラムは、自分の番号を `id` に入れ、同じ `id` の `command` のイベントを待ちます。`id` がないと、同じ名前の `command` のイベントが、ほかのプログラムが送った行への答えかもしれません。

### `state` のイベント

`state` は、実行がいまどこにいるかと、いまどの操作を受け付けるかを伝えます。ほかのイベントから組み立てずに、これを読んでください。ランチャーは、`allowed` を作るのと同じ規則で、それぞれのコマンドを判断します。

ほかのイベントと違い、`state` は履歴ではありません。意味があるのは最新の 1 つだけです。書かれるのを待っている `state` があれば（読む側が遅いとき）、新しいものがそれを置き換えます。読む側は、最後に読んだ `state` だけを持てば足ります。

| キー | 値 |
|---|---|
| `rev` | ランチャーが作った状態の番号: 1、2、3、…（飛んでいれば、書かれる前に置き換えられた状態があります。失われるものはありません） |
| `phase` | いまの段階（`phase` のイベントの値） |
| `paused` | シミュレーションが一時停止しているか。始まる前は、時刻 0 で止まることになっているか（`--start-paused`、`pause`）。シミュレーションが終わった後は `false` |
| `paused_at_ms` | 一時停止している仮想時刻（ミリ秒）。`paused` が `false` の間と、`paused` が `true` でもまだ止まっていない間（下の説明）は `null` |
| `paused_at_ns` | 一時停止している仮想時刻（ナノ秒、`int64`）。`paused_at_ms` と同時に `null` になります |
| `time_epoch` | 受理された時間制御または制御権のコマンドが状態遷移を開始するたびに増える 0 以上の整数（動的 `run_scenario` 開始、静的 `after_scenario: "pause"` 引き継ぎ、実行終了 `detach` を含む。`speed`、自然停止、拒否したコマンド、および書き込み解禁と `scenario: false` 通知のみで時間操作を置き換えない動的シナリオ終了では増えません） |
| `holding` | 時刻 0 のステップの前で待っているか（`--control` と `--start-paused`。[control-api.md](control-api.md) の「始まる前に書く」） |
| `speed` | 指定の速度: 数か `"max"`。まだ分からない間は `null`（ランチャーがシミュレーションを準備する前。`speed` のコマンドが来ていれば、その値） |
| `pacing` | 指定の速度を保てているか: `"not-paced"`、`"on-time"`、`"late"`（下の表） |
| `stop` | 停止の要求: `requests` は 0、1（順に止めている）、2（参加者を待たない）。`by` は最初に求めたもの（結果の `interrupted_by` の値。なければ `null`） |
| `scenario` | 静的シナリオ（`--scenario`）または動的シナリオ（`run_scenario`）が現在実行中か |
| `handed_over` | シナリオが成功して手動制御へ引き継いだか（`after_scenario: "pause"`） |
| `scenario_over_at_ms` | シナリオが引き継いだ仮想時刻（ミリ秒。引き継ぎ前や引き継ぎなしでは `null`） |
| `allowed` | 操作ごとに、いま受け付けるか（下の表） |
| `outside` | 外部につないだネットワークごとに 1 要素です。ブリッジの順に並びます（下記）。 |

`outside[]`（[simulation-connect.md](simulation-connect.md#リンクとバスの状態) の「リンクとバスの状態」）:

| キー | 値 |
|---|---|
| `network`、`target`、`participant` | ネットワーク、従来の接続先または物理側の接続先、ブリッジ名（`bridge.<network>`）。仮想側だけを明示した場合、`target` は `none` です。 |
| `virtual_target` | 指定した仮想側の接続先。指定しない場合は省略。 |
| `link` | ブリッジの link の行が言う `"up"`、`"down"`、`"unknown"`。まだ言っていなければ `null` |
| `bus` | `"active"`、`"passive"`、`"bus-off"`、`"unknown"`。バスの状態を持たないブリッジ（Ethernet）や、まだ言っていないときは `null` |
| `nothing_received` | ブリッジがバスへフレームを送り、最初のフレームから 10 秒、そこの機器から何も来ていないとき `true`（注記 `connect-nothing-received` と同じ条件）。仮想インターフェースを明示した場合は集計値で判定せず `false` となり、物理インターフェースに関する案内はブリッジが別途出します。 |
| `condition` | `"ok"`、`"interrupted"`（リンクが落ちているか、バスが bus-off。実行は続く）、`"degraded"`（下のそれ以外）。両方なら `"interrupted"` |
| `reasons` | `condition` が `ok` でない理由（`ok` なら空）。順は `link-down`、`bus-off`、`bus-errors`（バスが error passive）、`frames-dropped`（落としたフレームの数が直近 5 秒に増えた）、`loop-suspected`（止めたループの数が直近 5 秒に増えた）、`device-shared`（この実行のものでないブリッジが同じデバイスを使っている間） |

5 秒の保持は、`state` のちらつきを防ぎます。終わったブリッジはここに出ません（`participant` と、誤り `connect-lost` を見てください）。数そのものは `outside` イベントにあります。

`state` にあるのは、段階的に変わる値だけです。仮想時刻と、増え続ける数は `time` にあります（つないだネットワークの数は `outside`）。

`paused`:

`state` の `paused` が `true` でも、まだ停止していないことがあります。結果の `paused_ms` は実際に止まってから数えます。

- Control Server なしの `--start-paused` では、コントローラーが 0 ms で止まる前にランチャーが `phase: "running"` を通知することがあります。ランチャーは最初の `time` を書く前に、この停止を最長 2 秒待ちます。`running` の通知とその `state` はこの待機より先です。
- 動いている間に、時刻を指定した `pause` や `run_until` が今の時刻以下を指していると、次のタイムステップで止まることがあります。

停止時刻は `paused` と同じ `state` の `paused_at_ms`（ナノ秒単位なら `paused_at_ns`）で確認できます。実際に止まるまでどちらも `null` です。最初の刻みの前で保留している間（`holding` が `true`）は、どちらも `0` です。停止時刻だけが変わったときも `state` を書きます。停止の確認に `time` イベントは要りません。

`pacing`:

| 値 | 意味 |
|---|---|
| `not-paced` | 保つ速度がありません: 速度が `"max"`、一時停止中、または走っていません |
| `on-time` | 指定の速度で走っています |
| `late` | いまのタイムステップが `late_tolerance_ms` より遅れている（`time` の `late_ms`）か、最後の 5 秒に遅れたタイムステップがありました。遅れのない状態が 5 秒続くと `on-time` に戻ります |

どれだけ遅れているか、実際の速さは、`time` の `late_ms`、`slipped_ms`、`actual_speed` です。

`allowed` には、`pause`、`resume`、`step`、`speed`、`run_until`、`stop`、`write` のそれぞれに 1 つのオブジェクトがあります。

| キー | 値 |
|---|---|
| `ok` | いまその操作を受け付けるか（引数が範囲の中なら） |
| `reason` | 受け付けない理由のコード（[理由のコード](#理由のコード)。`ok` が `true` なら `null`）。いまコマンドを送ると、同じ `reason` で断られます |
| `message` | 受け付けない理由と、代わりにすること。英語の 1 文（`ok` が `true` なら `null`） |
| `caution` | `null` か `{"code", "message"}`: 受け付けるが、先に知っておくことがある操作（[注意のコード](#注意のコード)）。`ok` が `false` の間は、いつも `null` |
| `min_ms`、`max_ms` | `step` にだけあります。`ms` の範囲（`ok` が `false` の間も） |
| `min`、`max` | `speed` にだけあります。値の範囲（`ok` が `false` の間も）。`min` と `max` が同じでなければ、`"max"` も受け付けます |

`ok` は、その操作を今受け付けるかを示します。相対 `step` を送る前に最新の `state` の `allowed.step.ok` を確認してください。`scenario_result` はシナリオの完了を知らせるもので、`step` の目標時刻への到達を保証しません。

`pause`、`resume`、`step`、`run_until`、`speed`、`stop` は、標準入力のコマンドとして答えます。`write`（変数の書き込み）は Control Server のクライアントにしかないので、クライアントとして答えます。Control Server のない実行（`--control` なし）では、`write` を送る口がないので、実行の間ずっと、`ok` が `false`、理由は `no-control-server` です。クライアントの時間の呼び出しへの答えは、シナリオの間も、標準入力のコマンドへの答えと同じです。`write` は静的・動的シナリオの実行中は拒否され（`scenario-running`）、静的シナリオが `after_scenario: "pause"` で成功して引き継いだとき（`handed_over: true`）、または動的シナリオが完了して `scenario_result` を出し自由実行へ戻ったとき（`handed_over` は `false` のまま）に許可（`ok: true`）になります。

シミュレーションの外につながっていて実時間を保つ実行（`--time-policy realtime`、既定）では、`pause`、`step`、`run_until` は、理由 `outside-real-time` で `ok` が `false` になります。`speed` は `min` と `max` が 1 になります（受け付けるのは速さ 1 だけです）。`--time-policy free` では、通常の受付条件を満たす操作に限り、`caution` に `outside-not-real-time` が付きます。実行を外につないでいるものは、`check` イベントの `time_lock.because` にあります。

`state` を書くとき:

| とき | 書くもの |
|---|---|
| 段階が変わった | 新しい段階の `state` を書きます。ふつうは `phase` のイベントの後。 |
| コマンドが状態を変えた（一時停止、速度、標準入力やクライアントからの停止） | その変化を反映した `state` を、そのコマンドの `command` のイベントの後に書きます。`time_epoch` を増やす受理された時間のコマンドは常に `state` を書き、拒否されたコマンドと同じ速度のままの `speed` は書きません。`pause` はすぐに効くことがあります（速度を合わせて待っているタイムステップがあるとき）。そのときは、この `state` がもう `paused` `true` と `paused_at_ms`・`paused_at_ns` を持っています。 |
| シミュレーションが止まった・動き出した、`pacing` が変わった、シグナルが停止を求めた | ランチャーが次に見たとき（シミュレーションが走っている間は 20 ms ごと）。最後の `time` と別の時刻で止まっているのを見つけたときは、先にその時刻の `time` のイベントを書き、そのすぐ後にこの `state`（`paused_at_ms` つき）を書きます。 |

`state` はランチャーの複数のスレッドが書くので、ほかのイベントとの間の正確な位置には頼らないでください。`phase` のイベントや `time` のイベントの近くでは、そのイベントの直前に作られた `state` が 1 つ、そのイベントの後に来ることがあり、その `state` はまだそのイベントを反映していません。新しい段階の `state` が、その `phase` のイベントの直前に来ることもあります。変化を反映した `state` は必ず書かれ、最後の `state` は正しい内容です。イベントの後の最初の `state` ではなく、最新の `state` を使ってください。

`step` と `run_until` は、その `command` のイベントの `at_ms` でシミュレーションが止まって終わります。その時刻に着いただけでは何も書きません。ランチャーが次に見たときに、その `sim_ms` の `time` のイベントを書き、続けて `paused` が `true` で `paused_at_ms` がその時刻の `state` を書きます。着いてからコマンドを送るには、最新の `state` の `paused` が `true` で、`paused_at_ms` がその `at_ms` 以上になるのを待ってください。その時刻の `time` のイベントより先に、`state` がそう言うこともあります（コマンド自身の `state`。シミュレーションがもう着いていたとき）。`time` のイベントが来てすぐに送ったコマンドは、その `state` が書かれる前に受け付けられることがあります。そのときは、次の `state` がそのコマンドの結果を示します。

シミュレーションが走っていない間（走る前と、終わった後）に来た、シグナル（Ctrl+C）による停止の要求は、次の `state`（次の段階のもの）に現れます。

`--control` つきの実行の `state` の例（読みやすく整形しています。出力では 1 行です）:

```json
{
  "event": "state", "seq": 31, "t_ms": 1204,
  "rev": 9,
  "phase": "running",
  "paused": false,
  "paused_at_ms": null,
  "paused_at_ns": null,
  "time_epoch": 0,
  "holding": false,
  "speed": 1,
  "pacing": "on-time",
  "stop": { "requests": 0, "by": null },
  "scenario": false,
  "handed_over": false,
  "scenario_over_at_ms": null,
  "allowed": {
    "pause": { "ok": true, "reason": null, "message": null, "caution": null },
    "resume": { "ok": true, "reason": null, "message": null, "caution": null },
    "step": { "ok": false, "reason": "not-paused", "message": "step works while the simulation is paused: pause it first", "caution": null, "min_ms": 1, "max_ms": 1000000000000 },
    "speed": { "ok": true, "reason": null, "message": null, "caution": null, "min": 1e-06, "max": 1e+06 },
    "run_until": { "ok": true, "reason": null, "message": null, "caution": null },
    "stop": { "ok": true, "reason": null, "message": null, "caution": null },
    "write": { "ok": true, "reason": null, "message": null, "caution": null }
  },
  "outside": []
}
```

### 理由のコード

受け付けなかった `command` のイベントの `reason` と、`state` の `allowed` の `reason` です。コードは増えることがあります。コードの意味は変わりません。

| コード | 意味 |
|---|---|
| `not-set-up` | ランチャーがまだシミュレーションを準備していません（`step`、`run_until`、時刻つきの `pause`、または `phase` が `running` に達する前（`--start-paused` でステップ 0 の前に保留されている間を含む）の `run_scenario`）。ランチャーが構成ファイルを読む前に、256 個を超えるコマンドが届いたときも、これです（[時間のコマンドを受け付ける条件](#時間のコマンドを受け付ける条件)） |
| `not-paused` | 一時停止していないときの `step` |
| `not-running` | シミュレーションが停止処理中（停止が要求された後）、終わった、または始まりませんでした。走ったシミュレーションが終わった後は、メッセージがその終わり方を言います（どの participant がなぜ失敗させたか、`--timeout-ms`、停止、`stop_at_ms`） |
| `scenario-running` | 静的または動的シナリオが実行中です。静的シナリオが `after_scenario: "pause"` で引き継ぐ（`handed_over: true`）か、動的シナリオが完了して `scenario_result` を出すまで、クライアントは変数を書けません（時間は、標準入力と同じく動かせます） |
| `scenarios-not-allowed` | `allow_scenarios: true`（`--allow-scenarios`）で開始していない実行に `run_scenario` を送りました |
| `scenario-busy` | 別の動的シナリオがすでに実行中のときに `run_scenario` を送りました（キューには入りません） |
| `scenario-check-failed` | `run_scenario` がシナリオの読み込み・検証（エラー、または `--strict` / `strict: true` 時の警告。パラメーター書き込みや未対応の `samples` を含む）、または整合した開始時刻での仮想時刻オーバーフロー検査に失敗しました |
| `no-control-server` | `state` の `allowed` にだけ出ます。Control Server のない実行（`--control` なし）で、Control Server のクライアントだけが送れる操作（`write`）です |
| `outside-real-time` | 実行がシミュレーションの外につながっていて（`--connect`、または有効な `role: bridge` の participant）、実時間を保ちます（`--time-policy realtime`、既定）。`pause`、`step`、`run_until`、1 以外の `speed` は断ります。`resume`、`speed` 1、`stop` は受け付けます。時間を動かすには、`--time-policy free` で実行を始めます（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」） |
| `out-of-range` | 引数が範囲の外です（クライアントの速度、ステップ、時刻） |
| `epoch-mismatch` | `step` または `run_until` が `if_time_epoch` を指定し、実行の現在の `time_epoch` と一致しなかった |
| `future-pause` | 一時停止中に未来の一時停止予約（`pause_target > now`）がある状態で `step`（`if_time_epoch` の有無、標準入力・Control Server を問わず）を送りました。仮想時刻・既存の予約・`time_epoch` は変更されません（`if_time_epoch` が古い場合は `epoch-mismatch`、実際に一時停止していない場合は `not-paused` が優先されます） |
| `missing-argument` | クライアントの `run_until` に時刻がありません（標準入力では `invalid-argument`） |
| `not-a-time-command` | 時間のコマンドの名前ではありません |
| `invalid-command` | コマンドでない標準入力の行: JSON のオブジェクトでない、`command` がない、`command` キーが重複している、64 KiB を超える |
| `unknown-command` | 標準入力が受け付けない名前のコマンド |
| `invalid-argument` | 標準入力の行の引数か `id` がない、形が違う、範囲の外、または JSON オブジェクト内に重複キーがある |
| `unknown-source` | ランチャーは書きません: ランチャーのライブラリが、知らない入口からのコマンドを断るときのコードです |

### 注意のコード

`state` の `allowed` の `caution` の `code` です。コードは増えることがあります。コードの意味は変わりません。

| コード | 意味 |
|---|---|
| `outside-not-real-time` | 実行がシミュレーションの外につながっていて、`--time-policy free` で始めました。`pause`、`step`、`run_until`、`speed` は受け付けますが、つながっている相手は仮想時間を待たず、ブリッジは両方向にフレームを運び続けます（シミュレーションが止まっている間、外から来たフレームは溜まります）。最初のそういうコマンドの後、実行は注記 `outside-time-changed` を付けて終わります |

### `participant` の `state`

| `state` | 意味 | ほかのキー |
|---|---|---|
| `disabled` | 無効にした participant（起動しません） | |
| `not_started` | プロセスを起動できなかった | `message` |
| `started` | プロセスを起動した | `pid`、`command`、`log` |
| `manual` | 利用者が起動する participant なので、起動しなかった（`started` の代わり） | `command`、`working_directory`、`command_line`、`environment` |
| `joined` | シミュレーションに参加した（controller がその participant のライフサイクルの状態を見た） | |
| `failed` | `vehicle_sil_launch` が、この participant の失敗で実行をやめると決めた | `reason`、`message` |
| `stop_requested` | 止まるよう求めた（止め方の 2） | |
| `ended` | プロセスが終わった | `exit_code`、`signal` |
| `killed` | 強制終了した（それが起動したプロセスも） | |

| `state` | キー | 値 |
|---|---|---|
| `not_started` | `message` | 理由 |
| `started` | `pid` | そのプロセスの ID |
| `started` | `command` | 起動した実行ファイルと引数の配列 |
| `started` | `log` | `--log-dir` のファイル（なければ `null`） |
| `manual` | `command` | 起動する実行ファイルと引数の配列（`command` を省略した場合は `[]`） |
| `manual` | `working_directory` | 起動するディレクトリ（`command` を省略したか、実行ファイルがローカルに見つからない場合は `null`） |
| `manual` | `command_line` | 同じものを、この OS のシェルに貼れる 1 行にしたもの（標準エラーに書く行と同じ。`command` を省略した場合は `null`） |
| `manual` | `environment` | 起動するときに設定する環境変数の名前と値のオブジェクト |
| `failed` | `reason` | `left_simulation`、`process_ended`、`ended_before_start`（下の表） |
| `failed` | `message` | この失敗の `finding` の `message` と同じ文 |
| `ended` | `exit_code`、`signal` | 結果の `participants[]` と同じ意味 |

`manual` の participant には、この後、参加すれば `joined` が来ます。`ended`、`stop_requested`、`killed` は来ません（[participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)）。`environment` は、`registry_uri` がループバックのアドレスでないときだけあり、`{"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}` です（[待ち受けるアドレス](simulation-run.md#待ち受けるアドレス)）。

`failed` の `reason`:

| `reason` | 意味 |
|---|---|
| `left_simulation` | プロセスは動いているが、シミュレーションから抜けた |
| `process_ended` | シミュレーションの途中で、プロセスが失敗として終わった |
| `ended_before_start` | シミュレーションが始まる前にプロセスが終わった |

プロセスが終わるときは、接続が先に切れるので、プロセスの終わりより先に `left_simulation` で気づくこともあります。`failed` の `message` は、その時点で文が決まっているときだけあります（`left_simulation` にはありません）。

### イベントの順序

最初の行は `hello`、最後の行は `result` です。`result` の後には何も書きません。

| イベント | 書く位置 |
|---|---|
| `participant` の `disabled` | `check` の直後、`starting` の前に、設定ファイルの順 |
| `control_server` | `phase` の `starting` の後、`registry` より前に 1 回だけ |
| `participant` の `manual` | `started` と同じ所に、設定ファイルの順 |
| `--connect` のブリッジ（`bridge.<network>`）の `participant` | その `started` と `joined` は、ファイルのどの participant の `started` よりも前（[simulation-connect.md](simulation-connect.md) の「バスを外につなぐ」） |
| participant の `log` | その participant の `started` より後 |
| `outside` | そのネットワークのブリッジの `started` より後、`result` より前（[つないだネットワークの数（`outside`）](#つないだネットワークの数outside)） |
| `fault` | 実行ウィンドウ内、`result` より前にルール `index` 順（Run に CAN 選択通信障害ルールがあるときだけ） |
| `participant` の `joined` | SIL Kit のライフサイクルで参加する participant だけ |
| `control_link` | 必須の participant の `joined` がそろった後、`phase` の `running` の前に、設定ファイルの順 |
| `can_status` | `phase` の `running` の前に `"recording"` または `"no_can_networks"`、ライブ記録が終わったときに `phase` の `stopping` より前に `"ended"` |
| `can_batch`、`can_dropped` | `can_status` の `"recording"` から `"ended"` の間（`after_scenario: "pause"` の引き継ぎ後も含む） |
| `participant` の `failed` | 失敗と決めた時点ですぐ |
| `command` | そのコマンドで起きること（`phase` の `stopping` など）より前 |
| `state` | ふつうは、それを変えたもののイベントの後。古い `state` が 1 つ間に挟まることがあり、最後の `state` は正しい内容です（[`state` のイベント](#state-のイベント)） |
| `heartbeat` | `hello` から `result` までのどの段階でも、ほかの行の間 |

- `control_server` は、照合で失敗した実行と、引数のエラーでは書きません。
- `manual` は、シミュレーションが始まらなかったときは書きません。
- `manual` の participant には `log` が来ません（出力は、利用者が起動した所に出ます）。
- `joined` は、ライフサイクルで参加しないツールの participant には来ません。
- `control_link` は、起動できなかった participant と、無効にした participant にはありません。
- `heartbeat` の数は、実行にかかった時間で変わります。
- 標準入力とクライアントの時間のコマンドは、1 つずつ順に処理するので、`command` のイベントの順が、適用された順です。

participant の `log` の終わりの側には、保証がありません。participant の出力は別のスレッドが読んでいるので、最後の何行かが、その participant の `ended` の後や、`phase` の `ended` の後に来ることがあります。`result` より後には来ません。

`failed` を書くのは、ほかの participant を止める（`phase` の `stopping`）より前で、その失敗の `finding` より前です。`log` と違って、読む側が遅くても捨てません。`reason` が `left_simulation` のときは、その participant の `ended` より前に来ます。`process_ended` と `ended_before_start` は、プロセスの終わりで失敗に気づくので、`ended` の後に来ます。`failed` を知らない読む側は、無視してかまいません（結果と、ほかのイベントは変わりません）。

`time` を書く時点:

| 時点 | 書き方 |
|---|---|
| `running` になったとき | 時刻 0 の `time` を書きます。 |
| 仮想時間が進んだとき | 実時間で 100 ms に 1 回まで書きます。 |
| 最後の `time` と別の時刻で一時停止しているとき（一時停止が効いた、ステップ実行が終わった） | すぐに書きます。 |
| 遅れているとき（`late_ms` が許容を超えた、遅れたタイムステップが増えた） | 実時間で 100 ms に 1 回まで書きます。 |
| シミュレーションが終わったとき | 最後の `time` から仮想時間が進んでいるか、遅れていれば、間隔によらず、そのときの時刻を書きます。 |

一時停止に入った・出たことと、速度の変化だけでは、`time` を書きません。`state` を書きます。止まっている時刻は `state` の `paused_at_ms` です。最後の `time` が別の時刻のものなら、ランチャーが次に見たときに、その時刻の `time` が続きます。

最初の `time` は時刻 0 のものです。このイベントを書く時点で 0 より先に進んでいても、そうです。始まる前に受け付けた `step` や `run_until` で進んだときなどです。その後に止まっていれば、次の `time` に、止まった時刻があります。その前に次のコマンドで進むか、シミュレーションが終われば、その `time` はありません。

`sim_ms` は減りません。`vehicle_sil_launch` は状態を 20 ms ごとに読むので、それより短い間の変化（最速でのステップ実行の途中など）は書かないことがあります。最後の時刻は必ず書きます。

`finding` は実行の指摘です。照合の指摘は `check` の中にあります。シミュレーションが終わった（または始まらなかった）ときに、その時点で決まっているものを書き、残りを participant を終了させた後に書きます。一度書いた `finding` は、同じ内容のまま `result` の `findings` に入ります。同じものを 2 回は書きません。`result` だけを読んでも、結果はわかります。

シミュレーションの途中で失敗した participant の `participant-failed` は、プロセスの終わり方を含むので、プロセスが終わってから書きます。失敗に気づいた時点では、`participant` の `failed` が通知します。`vehicle_sil_launch` の `log` の行にも理由があります。

### 実行の終わり方

`phase` の `checking` を書いた実行は、シミュレーションが動いたか、準備できなかったか、照合で止まったかによらず、同じ形で終わります。読む側は、場合ごとに扱いを分ける必要はありません。

1. 時間のコマンドをもう受け付けない `state`（`allowed` の `pause`、`resume`、`step`、`run_until`、`speed` が `ok: false` で、理由が `not-running`）。
2. 構成を待っていた時間のコマンド（[時間のコマンドを受け付ける条件](#時間のコマンドを受け付ける条件)）ごとに、`accepted: false` で理由が `not-running` の `command`。届いた順に書きます。コマンドが待つのは、ランチャーがファイルから構成を作るまでです。そのため、この断りは構成を作れなかったときに出ます: ファイルが読めない（`result` が `"unreadable"`）、構成として読めない（構文の誤り、UTF-8 でない、空のファイルなど。`"check_failed"`）、引数がファイルに合わない（`--disable`、`--enable`、`--manual` の名前がない、`--variant` がない・知らない名前、上書きどうしの矛盾。`"usage"`）。
3. レジストリとコントローラーを準備できたときだけ: その時点で決まった指摘、`phase` の `stopping`、参加者の終了。照合は通ったが、その前に終わった実行は、理由を言う指摘を書いて、`stopping` なしに 4 に進みます: 始まる前に止めた（`starting` もありません。`"interrupted"`）、ログやタイムラインのファイルを開けない、Control Server を始められない、レジストリやコントローラーを準備できない（`"setup_failed"`）。ランチャー自身の内部エラーで終わった実行も同じです（指摘 `internal`）。
4. `phase` の `ended`。続いて最後の `state`（`phase` が `ended` で、時間のコマンドは受け付けないまま）。
5. `result`。

1 の `state` は、読む側が読む前に 4 の `state` に置き換わると書かれません（[`state` のイベント](#state-のイベント)）。実行が終わる間に届いたコマンドは、4 の前か、4 の `state` の後に答えます。`phase` の `ended` と最後の `state` の間には入りません。1 より後の時間のコマンドは `not-running` で断ります。標準入力の `stop` は受け付けます（[`accepted` の意味](#accepted-の意味と止めた実行の結果)）。照合の前に断った実行（コマンドラインの引数のエラー、`--control` の値のエラー）は、コマンドを読まず、`phase` も `state` も書きません。`hello` と `result` だけです。

### 実行に進まないときのイベント

`serve [--once]` は、起動時の引数エラーでも `hello` を最初に、`result` を最後に書きます。表では `state`、`status`、`run_start`、`heartbeat` の行を省きます。照合を始めた実行は、[実行の終わり方](#実行の終わり方)のとおりに終わります。

| 場合 | イベント | `result` の `result` | 終了コード |
|---|---|---|---|
| 引数のエラー（知らないオプション、設定ファイルの指定がない、`--control` の値が誤り、など） | `hello`、`result` | `"usage"` | 4 |
| 設定ファイルを読んでわかる引数のエラー | `hello`、`phase`（`checking`）、`check`、`phase`（`ended`）、`result` | `"usage"` | 4 |
| 設定ファイルを読めない | 同じ 5 つ | `"unreadable"` | 3 |
| 照合でエラーが見つかった | 同じ 5 つ | `"check_failed"` | 1 |
| 標準出力がない（閉じた状態で起動された） | 何も書けません（標準エラーにエラーを書きます）。 | | 4 |

構成ができる前に送った時間のコマンドは、ファイルが読めないとき、ファイルを読んでわかる引数のエラーのとき、ファイルが構成として読めずに照合が失敗したときに、`phase`（`ended`）の前に断ります（[実行の終わり方](#実行の終わり方)の 2）。

設定ファイルを読んでわかる引数のエラーは、次のものです。

- `--disable`、`--enable`、`--manual` の名前が設定ファイルにない。
- 機種を書いた設定ファイルに `--variant` がない。
- `--variant` の名前が設定ファイルにない。

`run`、`check`、`test`、`connections`、`version`、またはコマンドより前に `--events` を付けたときは、イベントを書きません。引数のエラーとして標準エラーに書き、終了コードは 4 です。`serve [--once]` に `--events` を付けたときも引数のエラー（標準エラーと終了コード 4）ですが、`serve` のほかの起動時引数エラーと同じく、標準出力に `hello` とランチャー直下の `result`（`"usage"`）を書きます。

### `log` の行

`line` は、participant が標準出力か標準エラーに書いた 1 行（行末の改行なし）、または `vehicle_sil_launch` の経過の 1 行です。`run` が標準エラーに書く行から、前の `[<名前>] ` を除いたものと同じです。

| 行の内容 | 扱い |
|---|---|
| 制御文字（タブを除く）と、UTF-8 として正しくないバイト | `?` に置き換えます。 |
| 4096 バイトを超える行 | 4096 バイト以下の複数の `log` に分けます（UTF-8 の文字の途中では切りません）。 |

分けた `log` に、続きであることを示すキーはありません。

`--log-dir` のファイルには、置き換える前のバイトをそのまま書きます。読む側が遅くて `log` を書けなかったときも、ファイルにはすべての行があります。

### つないだネットワークの数（`outside`）

`--connect` のある実行で、`run` は各ブリッジの数を統計の行から読み（[simulation-connect.md](simulation-connect.md#外のバスとやりとりしたフレームの数) の「外のバスとやりとりしたフレームの数」）、`outside` イベントに書きます。

| キー | 値 |
|---|---|
| `network` | `--connect` がつないだネットワーク |
| `to_outside` | ブリッジがここまでにバスへ送ったフレームの数（整数） |
| `from_outside` | ここまでにバスの機器から来たフレームの数（整数） |

- ネットワークの数が、そのネットワークの前の `outside` と違うときに書きます。ネットワークごとに 1 秒に 1 回までです。シミュレーションが走っている間は、1 秒の間に変わった数を、1 秒たったときに書きます。走る前と、participant を終わらせている間は、次に違う数が来たときか、終わりに書きます。
- ネットワークの最後の `outside` は、結果の `outside[]` のそのネットワークの数と同じです。`result` より前に来ます。ブリッジの `ended` や `phase` の `stopping` より後に来ることがあります。
- ブリッジが、`run` の読める統計の行を 1 つも書かなかったネットワークには、`outside` を書きません（結果の数は `null`）。
- `outside` は、`log` と違い、読む側が遅くても落としません。
- 数のもとの統計の行は、ブリッジが動いている間は `log` イベントにしません（ブリッジの `--log-dir` のファイルにはあります）。最後に読んだ 1 行は、そのネットワークの最後の `outside` の後、`result` の前に、ブリッジの `log` イベントとして 1 回だけ書きます。

`outside` を知らない読む側は、読み飛ばしてかまいません（最後の数は結果にあります）。

### 読む側が遅いとき、読まないとき

`vehicle_sil_launch` は、イベントを読む側を待ちません。イベントを書くのは専用のスレッドで、実行を進めるスレッド、participant の出力を読むスレッド、標準入力を読むスレッドは、イベントをキューに追加するだけです。読む側が遅くても、止まっていても、次のことは変わりません。

- participant は止まりません（出力を読み続けます）。`--log-dir` のファイルも、今までどおりに書きます。
- `--timeout-ms`、シグナル、標準入力の `stop` は、そのまま使えます。

書けずに待っているイベントが増えたときは、次のようにします。

| イベント | 扱い |
|---|---|
| `log` | 待っている `log` が 4096 行または 1 MiB を超える間は、書かずに数えます。 |
| `can_batch` | 待っている `can_batch` が 64 バッチまたは 512 KiB を超える間は、書かずにネットワークごとの数を `can_dropped`（`stream`）へ数えます。 |
| 仮想時間が進んだことだけを通知する `time` | ほかのイベントが書けずに待っている間は、作りません。 |
| 一時停止している時刻を通知する `time` | 作ります。 |
| そのほかのイベント | 捨てません。 |

数えた `log` は、その場所に `log_dropped` を 1 行書いて通知します（読む側がまた読み始めたときに受け取ります）。`count` と `sources` は、その行を書く時点までに数えた分です。省かれた `can_batch` のフレームとキャプチャリング上限・時刻なしの CAN ドロップも同じように 1 行の `can_dropped`（`count`、`queue`、`stream`、`untimed`）に集約します。

次のどちらかのときは、読む側がいなくなったものとして扱います（[読む側がいなくなったとき](#読む側がいなくなったとき)）。

- 書き込みが 30 秒のあいだまったく進まない。
- `log` と `can_batch` 以外のイベントが 4096 個を超えて待っている。

「30 秒進まない」の数え方:

- 数え始めるのは、読む側が読むのをやめたときではなく、書き込みが待ち始めたとき（パイプがいっぱいになったとき）です。書く量が少ない実行（`heartbeat` だけ、など）では、パイプがいっぱいになるまでに長くかかります。読むのをやめて 30 秒で必ず止まるわけではありません。
- `vehicle_sil_launch` は 4096 バイトまでの単位で書き、その単位が 1 つ入りきると「進んだ」と数えます。読む側は、30 秒のうちにおよそ 4096 バイトを読めば、読んでいると見なされます（待たない設定のパイプでは 1 バイトで足ります）。
- 30 秒は `--events-stall-ms <ms>` で変えられます（1000 以上。デバッガーで止めることがある読む側は、長くします）。端末に書いているときも同じです（出力を止めたままにすると、実行が止まります）。

シミュレーションが終わると、`vehicle_sil_launch` は `result` を書き終えるまで待ちます。待つのは、読む側が読んでいても長くて 30 秒（`--events-stall-ms` の値）です。待っているイベントが多く、読む側が遅いと、読む側が `result` を受け取れないことがあります。書き込みが 0.5 秒進まない間に、止める要求が 2 回以上になったとき（それまで要求がなければ 1 回目が来たとき）は、そこで待つのをやめます。

`serve --once` で `result` を書けなかったときの終了コードは 3 で、標準エラーに `error: cannot write the result to the standard output (<理由>)` と書きます。`stop` コマンドで止めた実行（書けていれば 0 か 5、エラーがあれば 1）でも同じです。結果を待つ側が、結果を受け取っていないためです。中断された実行（シグナル、標準入力の終わり、閉じた標準出力）だけは、130 で終わり、この行は書きません（複数回実行する `serve` で先立つ中断なしに `result` を書けなかったときは終了コード 130、その実行が汚染状態で終わっていれば 6 で終わります）。

### 読む側がいなくなったとき

標準出力を読む側がいなくなった（パイプが閉じた）ことには、次に行を書くときに気づきます。`heartbeat` があるので、どの段階でも 1 秒以内です。上の「読まない」の条件に当てはまったときも、同じ扱いです。

| すること | 内容 |
|---|---|
| イベントの出力を閉じる | その後は、`result` を含めて何も書きません（書きかけの行が途中で切れることがあります）。 |
| 止める要求として扱う | 実行中の Run に対して 1 回目の Ctrl+C と同じ扱いになり、ランチャーを終了します。 |
| 標準エラーに理由を 1 行書く | `vehicle_sil_launch: cannot write the events (<理由>): the launcher ends` |
| 結果と終了コード | 結果の `interrupted_by` は `"output closed"`、終了コードは 130 です（SIGPIPE で終わりません）。 |

- 実行中の Run に対してすでに止める要求を受けていれば、その Run への 2 回目の停止要求には数えません（ランチャー自体は終了へ進みます）。標準エラーの行の終わりは変わらず `: the launcher ends` です。
- `serve --once` が `result` を書くのを待っている間に閉じたときは、この行ではなく、上の `error: cannot write the result ...` の行です。
- 標準エラーも読まれていないと、この行は読まれません（`vehicle_sil_launch` は、それでも終わります）。

標準出力が、書き込みで待たない設定（`O_NONBLOCK` など）のパイプでも同じように動きます。いっぱいのときは、閉じたとは扱わず、空くのを待ちます。

### 読む側が守ること

- 標準出力を読み続けます。`result` の行が来たら、出力は終わりです。
- 改行で終わらない最後の行は捨てます（`vehicle_sil_launch` が強制終了された、出力が閉じた）。
- 知らない `event` と知らないキーは無視します。
- 標準エラーも読みます（読み捨ててもかまいません）。
- `serve [--once]` を動かし続けたい間は標準入力を開いたままにします（`serve` に `--stdin-commands` は付けないでください。`serve` は常に標準入力を読み、標準入力が閉じると実行中の Run を止めてランチャーを終了します）。

| 見えたこと | 意味 |
|---|---|
| `result` が来ないまま標準出力が終わった | `vehicle_sil_launch` が結果を書けずに終わっています（強制終了、クラッシュ、上の「いなくなった」の扱い）。 |
| `heartbeat` を含めて何の行も数秒来ない | `vehicle_sil_launch` が止まっています（1 秒に 1 行は書きます）。 |

`result` が来なかったときは、プロセスの終了コードで判断します。

`event`、キー、理由のコード、`phase` の値と参加者の `state` の値は、バージョンを上げずに増えることがあります。キーの意味が変わるとき、なくなるときは `vehicle_sil_events` を上げます。形式 2 で、`time` から `paused` と `speed` がなくなりました（`state` にあります）。

`serve [--once]` のとき、標準エラーに書くのは `vehicle_sil_launch` 自身の通知（引数のエラー、イベントを書けなくなった、結果を書けない、想定外の失敗）だけで、participant の行も経過も書きません。`vehicle_sil_launch` の中のライブラリが標準出力に書いたものは、標準エラーに行きます（イベントの行に混ざりません）。

`serve [--once]`（および `run --stdin-commands`）では、起動したプログラムが止まるか終わって標準入力が閉じると、標準出力の状態によらず、すぐに順に止まります。

### そのほかのルール

- 文字列のエスケープは `--json` と同じです（`"`、`\`、制御文字。UTF-8 でないバイトは U+FFFD）。`log` の `line` は、上のとおり先に `?` に置き換えています。
- 行の長さに上限はありません（`check` と `result` は大きくなります）。
- `serve` は `--json`、`--events`、`--stdin-commands` を取りません（指定すると引数のエラーになります。`serve` は常に NDJSON イベントを書き、標準入力のコマンドを読みます）。
- `serve --once` の終了コードは `run` と同じです（汚染時は 6 で終わります。複数回実行する `serve` は [常駐ランチャー（`serve`）](#常駐ランチャーserve) を参照）。

### 例

短い実行の全行です（`--disable Dashboard` で、出力の順が決まる Engine だけにしています）。時刻、プロセス ID、registry のポート、例のディレクトリ、バージョン、時間の進み方は、実行ごとに違うので `<t_ms>`、`<pid>`、`<port>`、`<dir>`、`<version>`、`<wall_ms>`、`<actual_speed>` にしています（Windows では、実行ファイルの名前に `.exe` が付きます）。

<!-- vehicle_sil_launch serve --once simulation.yaml -->
```text
{"event":"hello","seq":0,"t_ms":<t_ms>,"vehicle_sil_events":4,"vehicle_sil":"<version>","pid":<pid>,"file":"simulation.yaml","arguments":["serve","--once","simulation.yaml"],"launcher":"<launcher>","features":["expect-xl-v1"]}
{"event":"status","seq":1,"t_ms":<t_ms>,"id":null,"instance":"<launcher>","status_rev":0,"launcher_state":"unprepared","config":"simulation.yaml","eligibility":{"eligible":false,"reason":null,"message":null},"launcher_allowed":{"prepare":{"ok":true,"reason":null,"message":null,"caution":null},"run":{"ok":true,"reason":null,"message":null,"caution":null}},"active_run_id":null,"last_run_id":null,"run_state":null}
{"event":"run_start","seq":2,"t_ms":<t_ms>,"run":"<launcher>-1","id":null,"start_paused":false}
{"event":"status","seq":3,"t_ms":<t_ms>,"id":null,"instance":"<launcher>","status_rev":1,"launcher_state":"running","config":"simulation.yaml","eligibility":{"eligible":false,"reason":null,"message":null},"launcher_allowed":{"prepare":{"ok":false,"reason":"busy","message":"a run or prepare is under way (<launcher>-1): wait for it to finish (nothing is queued)","caution":null},"run":{"ok":false,"reason":"busy","message":"a run or prepare is under way (<launcher>-1): wait for it to finish (nothing is queued)","caution":null}},"active_run_id":"<launcher>-1","last_run_id":null,"run_state":{"rev":0,"phase":"checking","paused":false,"paused_at_ms":null,"paused_at_ns":null,"time_epoch":0,"holding":false,"speed":null,"pacing":"not-paced","stop":{"requests":0,"by":null},"scenario":false,"handed_over":false,"scenario_over_at_ms":null,"allowed":{"pause":{"ok":true,"reason":null,"message":null,"caution":null},"resume":{"ok":true,"reason":null,"message":null,"caution":null},"step":{"ok":false,"reason":"not-set-up","message":"the simulation has not been set up yet: step works once the simulation stands still","caution":null,"min_ms":1,"max_ms":1000000000000},"speed":{"ok":true,"reason":null,"message":null,"caution":null,"min":1e-06,"max":1e+06},"run_until":{"ok":false,"reason":"not-set-up","message":"the simulation has not been set up yet: run_until at a time works once the participants have been started","caution":null},"stop":{"ok":true,"reason":null,"message":null,"caution":null},"write":{"ok":false,"reason":"no-control-server","message":"this run has no control server, and only a control server's client can write a variable","caution":null}},"outside":[]}}
{"event":"phase","seq":4,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"checking"}
{"event":"check","seq":5,"t_ms":<t_ms>,"run":"<launcher>-1","check":{"vehicle_sil_check":2,"vehicle_sil":"<version>","file":"simulation.yaml","result":"passed","strict":false,"errors":0,"warnings":1,"notes":1,"stop_at_ms":1000,"time_step_ms":10,"start_timeout_ms":30000,"stop_timeout_ms":10000,"registry_uri":null,"commands":null,"participants":[{"name":"Engine","line":11,"command":["engine/vehicle_sil_engine_ecu"],"describe":true,"required":true,"enabled":true,"manual":false,"role":"ecu","step_ms":10,"status":"described","reported":{"vehicle_sil":"<version>","name":"Engine","step_ns":10000000,"networks":[{"name":"J1939_CAN","kind":"can","use":"j1939","nodes":[{"address":0,"j1939_name":"0x00000000FE000001","arbitrary_address_capable":false}],"mac":null,"controller":"J1939_CAN"}]},"variables":[{"name":"ecu.connected","type":"bool","causality":"input","unit":"","min":null,"max":null,"step":null,"description":"on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on","initial":true,"items":[],"builtin":true},{"name":"engine.throttle","type":"real","causality":"input","unit":"%","min":0,"max":100,"step":null,"description":"accelerator pedal position","initial":20,"items":[],"builtin":false},{"name":"engine.speed","type":"integer","causality":"output","unit":"rpm","min":null,"max":null,"step":null,"description":"","initial":0,"items":[],"builtin":false},{"name":"ecu.bus.J1939_CAN.connected","type":"bool","causality":"input","unit":"","min":null,"max":null,"step":null,"description":"connected to bus J1939_CAN; false: blocks TX and RX on this bus","initial":true,"items":[],"builtin":true},{"name":"ecu.bus.J1939_CAN.tx","type":"bool","causality":"input","unit":"","min":null,"max":null,"step":null,"description":"transmit gate on bus J1939_CAN; false: blocks TX on this bus","initial":true,"items":[],"builtin":true},{"name":"ecu.bus.J1939_CAN.rx","type":"bool","causality":"input","unit":"","min":null,"max":null,"step":null,"description":"receive gate on bus J1939_CAN; false: blocks RX on this bus","initial":true,"items":[],"builtin":true}],"network_map":null,"j1939_nodes":null,"control":{"transport":"silkit","wire_version":2,"wire_revision":1}},{"name":"Dashboard","line":14,"command":["dashboard/vehicle_sil_dashboard_ecu"],"describe":true,"required":true,"enabled":false,"manual":false,"role":"ecu","step_ms":5,"status":"disabled","reported":null,"variables":null,"network_map":null,"j1939_nodes":null,"control":null}],"networks":[{"name":"J1939_CAN","kind":"can","line":8,"participants":["Engine"],"codecs":[],"outside":null}],"time_lock":{"locked":false,"because":[]},"findings":[{"severity":"warning","code":"single-participant","file":"simulation.yaml","line":8,"participant":null,"network":"J1939_CAN","message":"network 'J1939_CAN': only Engine is on it, so what it sends there reaches no one: add the other participants of this network, or remove it; if it talks only to equipment outside, connect it outside to run it (external says what passes)","detail":null},{"severity":"note","code":"participant-disabled","file":"simulation.yaml","line":14,"participant":"Dashboard","network":null,"message":"participant 'Dashboard': disabled (enabled: false, or --disable): it is neither checked nor started, and the other findings are about the simulation without it","detail":null}],"file_sha256":"0be5487a0a140ce1594c6a67f6f8a4971f4a8af63b8a46a0efb5cf5ec7b0ded1","hot_eligibility":{"eligible":true,"reason":null,"message":null}}}
{"event":"participant","seq":6,"t_ms":<t_ms>,"run":"<launcher>-1","name":"Dashboard","state":"disabled"}
{"event":"phase","seq":7,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"starting"}
{"event":"registry","seq":8,"t_ms":<t_ms>,"run":"<launcher>-1","uri":"silkit://127.0.0.1:<port>"}
{"event":"log","seq":9,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"registry at silkit://127.0.0.1:<port>"}
{"event":"log","seq":10,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"starting Engine: <dir>/engine/vehicle_sil_engine_ecu --name Engine --registry-uri silkit://127.0.0.1:<port> --start-timeout-ms 50000 --autonomous-batch-start"}
{"event":"participant","seq":11,"t_ms":<t_ms>,"run":"<launcher>-1","name":"Engine","state":"started","pid":<pid>,"command":["<dir>/engine/vehicle_sil_engine_ecu","--name","Engine","--registry-uri","silkit://127.0.0.1:<port>","--start-timeout-ms","50000","--autonomous-batch-start"],"log":null}
{"event":"log","seq":12,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"not starting Dashboard: disabled"}
{"event":"phase","seq":13,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"waiting"}
{"event":"participant","seq":14,"t_ms":<t_ms>,"run":"<launcher>-1","name":"Engine","state":"joined"}
{"event":"control_link","seq":15,"t_ms":<t_ms>,"run":"<launcher>-1","name":"Engine","state":"connected","variables":25}
{"event":"phase","seq":16,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"running"}
{"event":"log","seq":17,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"simulation running"}
{"event":"time","seq":18,"t_ms":<t_ms>,"run":"<launcher>-1","sim_ms":0,"actual_speed":<actual_speed>,"late_steps":0,"max_late_ms":0,"slipped_ms":0,"late_ms":0}
{"event":"time","seq":19,"t_ms":<t_ms>,"run":"<launcher>-1","sim_ms":1000,"actual_speed":<actual_speed>,"late_steps":0,"max_late_ms":0,"slipped_ms":0,"late_ms":0}
{"event":"log","seq":20,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"the simulation ended"}
{"event":"phase","seq":21,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"stopping"}
{"event":"log","seq":22,"t_ms":<t_ms>,"run":"<launcher>-1","source":"vehicle_sil_launch","line":"Engine exited with code 0"}
{"event":"participant","seq":23,"t_ms":<t_ms>,"run":"<launcher>-1","name":"Engine","state":"ended","exit_code":0,"signal":null}
{"event":"phase","seq":24,"t_ms":<t_ms>,"run":"<launcher>-1","phase":"ended"}
{"event":"result","seq":25,"t_ms":<t_ms>,"run":"<launcher>-1","launcher_ends":true,"status":{"instance":"<launcher>","status_rev":2,"launcher_state":"ending","config":"simulation.yaml","eligibility":{"eligible":false,"reason":null,"message":null},"launcher_allowed":{"prepare":{"ok":false,"reason":"launcher-ending","message":"the launcher has been asked to end and takes no run any more: start a new launcher for the next run","caution":null},"run":{"ok":false,"reason":"launcher-ending","message":"the launcher has been asked to end and takes no run any more: start a new launcher for the next run","caution":null}},"active_run_id":null,"last_run_id":"<launcher>-1","run_state":null},"result":{"vehicle_sil_run":3,"vehicle_sil":"<version>","file":"simulation.yaml","result":"passed","end":"completed","ok":true,"message":"The run reached its end without errors","strict":false,"errors":0,"warnings":1,"notes":1,"simulation":"reached_stop_at","interrupted_by":null,"registry_uri":"silkit://127.0.0.1:<port>","stop_at_ms":1000,"timing":{"speed":"max","time_step_ms":10,"ecu_step_ms":10,"step_delay_ms":0,"late_tolerance_ms":10,"sim_ms":1000,"wall_ms":<wall_ms>,"actual_speed":<actual_speed>,"paced_steps":0,"late_steps":0,"max_late_ms":0,"slipped_ms":0,"late_ms":0,"paused_ms":0},"participants":[{"name":"Engine","required":true,"enabled":true,"manual":false,"for_network":null,"ended":"exited","exit_code":0,"signal":null,"left_processes":false,"log":null,"control_link":{"state":"connected","variables":25,"version":null,"late_messages":0}},{"name":"Dashboard","required":true,"enabled":false,"manual":false,"for_network":null,"ended":"not_started","exit_code":null,"signal":null,"left_processes":false,"log":null,"control_link":{"state":"none","variables":null,"version":null,"late_messages":0}}],"outside":[],"traffic":{"before_ms":1000,"unplaced":[],"networks":[{"name":"J1939_CAN","kind":"can","counted":1,"senders":1,"receivers":0,"delivered":false,"unplaced":[],"participants":[{"name":"Engine","counted":true,"not_counted":null,"virtual_time":true,"at_ms":990,"frames_sent":11,"frames_received":0}]}]},"findings":[],"check":{"vehicle_sil_check":2,"vehicle_sil":"<version>","file":"simulation.yaml","result":"passed","strict":false,"errors":0,"warnings":1,"notes":1,"stop_at_ms":1000,"time_step_ms":10,"start_timeout_ms":30000,"stop_timeout_ms":10000,"registry_uri":null,"commands":null,"time_lock":{"locked":false,"because":[]},"findings":[{"severity":"warning","code":"single-participant","file":"simulation.yaml","line":8,"participant":null,"network":"J1939_CAN","message":"network 'J1939_CAN': only Engine is on it, so what it sends there reaches no one: add the other participants of this network, or remove it; if it talks only to equipment outside, connect it outside to run it (external says what passes)","detail":null},{"severity":"note","code":"participant-disabled","file":"simulation.yaml","line":14,"participant":"Dashboard","network":null,"message":"participant 'Dashboard': disabled (enabled: false, or --disable): it is neither checked nor started, and the other findings are about the simulation without it","detail":null}],"file_sha256":"0be5487a0a140ce1594c6a67f6f8a4971f4a8af63b8a46a0efb5cf5ec7b0ded1","hot_eligibility":{"eligible":true,"reason":null,"message":null}},"timeline":null}}
```

この例は、CTest の `launch_run.events` が、実際の出力と、バイト単位で照合します。照合の前に、実際の出力から `heartbeat` の行、`state` の行、最初と最後のほかの `time` の行を除き（`seq` は詰めます）、上の置き換えをします。遅い PC では、途中の時刻の `time` も書くためです。`state` の行は、いくつ書かれるかが読む速さで変わるためです（[`state` のイベント](#state-のイベント)）。

## 標準入力のコマンド（`run --stdin-commands`）

`run` では `--stdin-commands` を付けたときだけ標準入力を読みます（付けないときは標準入力が閉じていても空でも止まりません）。`serve [--once]` は `--stdin-commands` なしで常に標準入力のコマンドを読みます。1 行に 1 つの JSON のオブジェクトです。機械可読のイベントとあわせて使う場合は `serve [--once]` を使います（[読む側が守ること](#読む側が守ること)、[常駐ランチャー（`serve`）](#常駐ランチャーserve)）。

| 行 | 意味 |
|---|---|
| `{"command":"stop"}` | 順に止めます（1 回目の Ctrl+C と同じ）。 |
| `{"command":"pause"}` | 一時停止します。 |
| `{"command":"resume"}` | 一時停止をやめて進みます。 |
| `{"command":"step","ms":<ms>}` | 実際に一時停止している間（または開始前の初期保持 `holding` 中）かつ未来の一時停止予約（`pause_target > now`、競合時は `future-pause`）がない間だけ: 現在の一時停止時刻から仮想時間を `<ms>`（1 以上 10^12 以下の整数）だけ進めて、また止まります。任意の `"if_time_epoch":<epoch>`（0 以上の `int64`、`0` から `2^63 - 1`）で `state.time_epoch == <epoch>`（不一致時は `epoch-mismatch`）を要求します。 |
| `{"command":"run_until","at_ms":<ms>}` | 進み続けて、仮想時刻 `<ms>`（0 以上 10^12 以下の整数。タイムステップの倍数に切り上げます）で一時停止します。[Control API](control-api.md) の `RunUntil` と同じで、`--control` は要りません。任意の `"if_time_epoch":<epoch>`（0 以上の `int64`、`0` から `2^63 - 1`）で `state.time_epoch == <epoch>` を要求し、不一致時は `epoch-mismatch` で拒否します。 |
| `{"command":"speed","value":<速度>}` | 速度を変えます（`<速度>` は数か `"max"`。`run --speed` と同じ範囲）。 |
| `{"command":"run_scenario",...}` | `--allow-scenarios`（`allow_scenarios: true`）で開始した実行の自由実行中に動的シナリオを実行します。`"scenario"`（設定ファイルのディレクトリ基準の相対パスまたは絶対パス）か `"yaml"`（インライン YAML 文字列）のどちらか一方と、任意の `"case"`・`"params"`・`"cli_params"`・`"files_beside"` を指定します。 |
| 上のどれかに `"id":<id>` を付けたもの | 同じです。`<id>`（0 以上 2^53 以下の整数）が、その行の `command` のイベントの `id`（`run_scenario` では `scenario_start` の `id` にも）に返ります。 |
| 標準入力の終わり（EOF） | `stop` を 1 回受けたのと同じです（起動した側がいなくなった、パイプを閉じた）。 |
| 空白だけの行 | 読み飛ばします。 |
| それ以外 | 何もしません。 |

| コマンド | 補足 |
|---|---|
| `stop` | 停止が要求された後は、最新の `if_time_epoch` を指定しても時間のコマンド（`pause`、`resume`、`step`、`run_until`、`speed`）と `run_scenario` は `not-running` で拒否されます。2 回目の `stop` は引き続き受け付けます（2 回目の Ctrl+C と同じで、待つのをやめて残っている participant を強制終了します）。 |
| `stop` | 照合の間に受けたものは、照合が終わってから止めます（Ctrl+C と同じ）。 |
| `pause` | controller のタイムステップの境目で止まります（速度を合わせて待っているタイムステップがあれば、そこで。なければ次のタイムステップで）。 |
| `resume` | 速度は、ここから数え直します。 |
| `step` | タイムステップの倍数に切り上げます（`command` のイベントの `ms` が、実際に進む量です）。 |
| `step` | `command` のイベントの `at_ms` は、その step の後に止まる仮想時刻です。step が着いたことは、前に読んだ時刻に `ms` を足して判断せず、最新の `state` の `paused` が `true` で、`paused_at_ms` がその時刻（以上）になるのを待ってください。後から来た `pause`、`resume`、`run_until`、`step` と、実行の終わりは、止まる時刻を変えます。 |
| `step` | 実際に一時停止が確定している間（または開始前の初期保持 `holding` 中の `0 ms`）かつ未来の一時停止予約（`pause_target > now`）がないときにだけ受け付け、現在の一時停止時刻（`holding` 中は `0 ms`）から数えます。クライアントの時刻つき `pause`（[Control API](control-api.md)、`at_ms > now`）などで未来の停止予約がある一時停止中に送った `step` は、`if_time_epoch` の有無にかかわらず `future-pause` で拒否され、時刻・既存予約・`time_epoch` を変えません（予約を解除するには `pause`、絶対時刻で上書きするには `run_until` を使います）。 |
| `step` | 進行中（前の `step` や `run_until` の途中、`pause` を受け付けてから実際に止まるまでの間、正の時刻でシナリオのガードが未解放の間を含む）に送った `step` は副作用なしで `not-paused` で拒否されます。次の `step` は、`state` の `paused` が `true` で `paused_at_ms` が入った（または `holding: true` の）後に送ってください。 |
| `run_until` | 動いている間も、一時停止している間も使えます。止まっている時刻がすでに指定の時刻以上なら、そのまま止まっていて、何も起きません。動いている間に過ぎた時刻なら、次のタイムステップで止まります。`command` のイベントの `at_ms` は、頼んだ時刻をタイムステップの倍数に切り上げたものです。過ぎた時刻では止まる時刻と一致しないので、`at_ms` を待たず、最新の `state` の `paused` が `true` で `paused_at_ms` が入るのを待って、それを読んでください。 |
| `speed` | 一時停止はそのままです。 |
| `run_scenario` | `allow_scenarios: true` かつ `phase` が `running` である必要があります（`--start-paused` でステップ 0 の前に保留中の間は `not-set-up` で拒否）。別の動的シナリオが実行中なら `scenario-busy`（キューには入りません）、検証失敗や時刻オーバーフロー時は `scenario-check-failed` を返します。 |
| `run_scenario` | `"scenario"` と `"yaml"` は排他（どちらか非空文字列が必須）です。`"files_beside"` は `template:` / `points:` の相対パス基準ディレクトリを上書きします（相対パスなら設定ファイルのディレクトリ基準）。`"cli_params"`（`{ "<name>": "<string>" }`）は `--param` の規則で解釈され、`"params"` を上書きし、さらに実行単位の `intent.params` / `--param` と設定既定値を上書きします。 |
| `run_scenario` | 完了時（成功・失敗・タイムアウト）に `scenario_result`（`scenario_id`・`scenario.start_ms` を含む）を出し、`time_epoch` を進めずに `state.scenario` を `false` に戻して `allowed.write` を解放し、シミュレーションは自由実行を続けます。シナリオの結果は `scenario_id` で `scenario_result` を別途確認してください（`time_epoch` はシナリオの存続を保証しません）。実行中の動的シナリオをキャンセルするコマンドはありません（`stop` は実行全体を止めます）。 |
| EOF | すでに止める要求（`stop`、シグナル、閉じた標準出力）を受けていれば、何もしません（2 回目に数えません。`command` のイベントも書きません）。 |
| それ以外 | JSON のオブジェクトでない、`command` がない、知らないコマンド、そのコマンドにないキー、同一 JSON オブジェクト内に重複キーがある（JSON エスケープの復号後や入れ子オブジェクト内を含む）、`id` が 0 以上 2^53 以下の整数でない、64 KiB を超える行がこれに当たります。 |
| それ以外 | `serve [--once]` なら `command` のイベント（`accepted: false`、`message`、`reason`）を、`run --stdin-commands` なら標準エラーに 1 行を書きます。 |

オブジェクトの知らないキーは `invalid-argument` で拒否します（`step`・`run_until` 以外に付けた `if_time_epoch`、`pause` に付けた `at_ms`（時刻で止めるには `run_until` を使います）や、`run --stdin-commands` に書いた `serve` 専用の `"run"`・`"force"` を含みます）。同一 JSON オブジェクト内の重複キー（JSON エスケープの復号後や `intent`・`params`・`cli_params` など入れ子オブジェクト内を含む）も操作前に拒否します（`command` キーの重複は `invalid-command`、それ以外は `invalid-argument`。別の兄弟オブジェクト間での同名キーは引き続き許可されます）。`run --stdin-commands` ではイベントストリームなしでコマンドを受け付けて実行します。

### 時間のコマンドを受け付ける条件

時間のコマンド（`pause`、`resume`、`step`、`run_until`、`speed`）は、標準入力を読むスレッドが、受け付けるかを決めて `command` のイベントを書き、それから controller に渡します。どれも待ちません（実行を進めるスレッドも、イベントを読む側も待ちません）。controller は、次のタイムステップの境目で適用します。

| 場合 | 扱い |
|---|---|
| `step` を、実際に一時停止していないときに送った（`resume` の後、前の `step` / `run_until` の進行中、`pause` 受付後まだ止まっていない間など） | 受け付けません（`not-paused`）。 |
| `step` を、未来の一時停止予約（`pause_target > now`）がある一時停止中に送った | 受け付けません（`future-pause`）。仮想時刻・既存予約・`time_epoch` は変わりません。 |
| `step` か `run_until` を、controller ができる前（照合の間など）に送った | 受け付けません。 |
| シミュレーションが終わった後（始まらなかったときも）の時間のコマンド | 受け付けません。 |
| 一時停止中の時刻指定なしの `pause`、進行中の `resume` | 受け付けると `time_epoch` が増え、未来の停止予約があれば解除します。 |
| controller ができる前（照合の間など）に受けた `pause`、`resume`、`speed` | 覚えておき、controller ができたときに渡します。 |
| ランチャーが構成ファイルを読む前に受けた時間のコマンド | 決めずに待たせます。ファイルを読んだ後に答えます（下）。 |
| 外につながっていて実時間を保つ実行での `pause`、`step`、1 以外の `speed` | 受け付けません（`outside-real-time`）。 |

受け付けなかった理由は `message`（文）と `reason`（コード。[理由のコード](#理由のコード)）に書きます。コマンドを送る前には、`state` のイベントの `allowed` が同じことを伝えます。controller ができる前に受けた `pause` は、`--start-paused` と同じく 0 で止まります。

一時停止しても、`phase` は `running` のままです。一時停止は `state` の `paused` で通知します。

実行が実時間を保つかどうか（`--connect`、`role: bridge` の participant、`--time-policy`）は、ランチャーが構成ファイルを読むまで分かりません。それより前に届いた時間のコマンドは、届いたときには決めません。

- 待たせます。`command` イベントは、ファイルを読んだ後に、そのときの答えで書きます。待たせたコマンドには、届いた順に、後から届くどのコマンドよりも先に答えます。`command` イベントの順は、コマンドが効いた順のままです。
- `stop` は待たせません。待っているものがあっても、すぐ受け付けます。
- 待たせるのは 256 個までです。それを超えたコマンドは、理由 `not-set-up` ですぐ断ります。`check` イベントの後に、送り直してください（そのときにはファイルを読み終えています。最初の `state` イベントは、それより前に出ます）。
- ランチャーがファイルから構成を作れなければ（読めない、構成として読めない、引数がファイルに合わない）、何も始まりません。待たせたコマンドは、`phase` の `ended` の前に、理由 `not-running` で断ります（[実行の終わり方](#実行の終わり方)）。
- ファイルを読む前に書いた `state` イベントは、まだこの規則を知りません。その `allowed` は、外につながっていない実行としての答えです。次の `state` から、この規則が入ります。

`--control` と `--start-paused` で時刻 0 のステップの前に止まる実行では、止まるより前に受け付けた `resume`、`step`、`run_until`、`pause` も、その後の止まり方を決めます（[control-api.md](control-api.md) の「始まる前に書く」）。

### `accepted` の意味と、止めた実行の結果

`command` のイベントの `accepted: true` は、行がコマンドとして正しく、処理に渡したという意味です（時間のコマンドでは、今できるという意味でもあります）。そのコマンドで実行が変わったとは限りません。たとえば、実行が終わった後（`phase` の `ended` の後）に受けた `stop` は、`accepted: true` ですが、結果は変わりません。

`command` のイベントは、そのコマンドで起きること（`phase` の `stopping` など）より前に書きます。

`{"command":"stop"}` か、Control Server のクライアントの `Stop` で止めた実行は、中断ではありません。`result` は `"stopped"`、終了コードは 0 です（注記 `stopped`）。シナリオが終わる前に止めたときは、`"incomplete"` と 5 です。シミュレーションが終わった後（participant が終わる間）に来た停止が `end` と `result` を変えるのは、必須の participant の終わりを打ち切ったときだけです。そうでなければ、シミュレーションの終わり方のとおりです。標準入力の終わりは中断に数えます（`"interrupted"`、130）。コマンドを書いていたプログラムがいなくなったためです。[simulation-run.md](simulation-run.md#実行の終わり方endokmessage) の「実行の終わり方」を見てください。

| 止めたもの | `interrupted_by` | `end` |
|---|---|---|
| `{"command":"stop"}` | `"stop command"` | `"stopped"`（シミュレーションの終わりより前。後は [実行の終わり方](simulation-run.md#実行の終わり方endokmessage) のとおり） |
| 標準入力の終わり | `"end of input"` | `"interrupted"` |
| Control Server のクライアントの `Stop` | `"control server stop"` | `"stopped"` |

### Control Server のクライアントからのコマンド

`--control` の Control Server のクライアントの時間の操作（`Pause`、`Resume`、`Step`、`RunUntil`、`SetSpeed`）と `Stop` も、同じコマンドとして処理します（`source` が `"control_server"`）。規則と順序は [control-api.md](control-api.md) の「標準入力とクライアントのコマンド」にあります。

| 項目 | 標準入力 | クライアント |
|---|---|---|
| `--stdin-commands` のない `run` | 読みません。 | 受け付けます（`--control` あり）。 |
| 時刻つきの `pause` | 送れません。 | 送れます。 |
| シミュレーションが終わった後の停止 | `stop` を受け付けて、何もしません。 | `Stop` を拒否します。 |

シナリオつきの実行（`--scenario`）は、どちらからの時間のコマンドも受け付けます。シナリオの結果は変わりません（[scenario.md](scenario.md) の「実行中に変数を見る」）。

## バージョンと機能の一覧（`vehicle_sil_launch version`）

`vehicle_sil_launch version`（`--version` も同じ）は、`vehicle_sil_launch <version>` の 1 行を書きます。`version --json` は、書く形式のバージョンと、機能の一覧を書きます。どちらもファイルを読まず、終了コードは 0 です。

<!-- vehicle_sil_launch version --json -->
```json
{
  "vehicle_sil_launch": 1,
  "vehicle_sil": "<version>",
  "formats": {
    "check": 2,
    "run": 3,
    "events": 4,
    "describe": 1,
    "test": 2,
    "timeline": 4,
    "connections": 1,
    "control_metrics": 1
  },
  "features": [
    "events",
    "stdin-commands",
    "check-variables",
    "speed",
    "start-paused",
    "time-commands",
    "control-links",
    "scenario",
    "manual-participants",
    "scenario-wave",
    "scenario-motion-expect",
    "scenario-points-file",
    "timeline",
    "timeline-lines",
    "scenario-inputs",
    "network-names",
    "run-traffic",
    "j1939-nodes",
    "connect",
    "connections",
    "connect-counts",
    "state",
    "time-policy",
    "stdin-run-until",
    "request",
    "scenario-samples",
    "run-stop-at",
    "serve",
    "check-file-only",
    "serve-prepare",
    "control-metrics",
    "scenario-end-ms",
    "scenario-handover",
    "scenario-cases",
    "scenario-templates",
    "scenario-variable-compare",
    "external-registry",
    "record-signals",
    "record-after-fail",
    "manual-timeline",
    "record-events",
    "record-can",
    "dynamic-scenarios",
    "can-live",
    "faults",
    "can-ring-log",
    "can-monitor",
    "can-log-cli",
    "check-scenario-only",
    "scenario-availability"
  ]
}
```

| キー | 値 |
|---|---|
| `vehicle_sil_launch` | この JSON の形式のバージョン（今は 1） |
| `vehicle_sil` | vehicle-sil のバージョン |
| `formats` | 書く形式と読む形式のバージョン（下の表） |
| `features` | 機能の名前の配列（下の表） |

読む側は、バージョンを比べずに、`features` に名前があるかで判断します。名前は増えるだけです。

| `formats` のキー | 何のバージョンか |
|---|---|
| `check` | `check --json` の `vehicle_sil_check` |
| `run` | `run --json` の `vehicle_sil_run` |
| `events` | `hello` の `vehicle_sil_events` |
| `describe` | 読む `--describe` の JSON の `vehicle_sil_ecu` |
| `test` | `test --json` の `vehicle_sil_test` |
| `timeline` | `run --timeline` が書くファイルの `vehicle_sil_timeline` |
| `connections` | `connections --json` の `vehicle_sil_connections` |
| `control_metrics` | `run --control-metrics` が書くファイルの `vehicle_sil_control_metrics` |

### JSON の形のキーと値

上のどの JSON の形（`check --json`、`run --json`、`test --json`、`connections --json`、イベント、`version --json`、`--timeline` のファイル、`--control-metrics` のファイル）にも、次の決まりがあります。

- キーは snake_case です（`time_step_ms`、`not_applied_from`）。
- vehicle-sil 0.1.0 の後に足したキーは、いつもあります。当てはまらないときの値は `null` です。0.1.0 にあったキーには、当てはまるときだけ書くものがあり、いつ書くかはそれぞれの説明にあります。たとえば、シナリオの `params`、`skipped_steps`、`unchecked_expects`、手順の `expect_skipped`、participant の `variable_map` です。
- 形そのものの語である値（状態、結果、理由、出どころ）は、下線でつなぎます（`not_run`、`after_wait`）。
- 人が打ったり探したりする名前は、ハイフンのままです。`features` の名前（`run-traffic`）と、指摘の `code`（`single-participant`）です。

### `features` の名前

| `features` の名前 | 機能 |
|---|---|
| `events` | NDJSON イベントストリーム（`serve [--once]`、`vehicle_sil_events: 4`） |
| `stdin-commands` | `run --stdin-commands` と `{"command":"stop"}` |
| `check-variables` | 照合の JSON の `participants[].variables` |
| `speed` | 速度の指定（[速度を指定して動かす](simulation-run.md#速度を指定して動かすspeed)） |
| `start-paused` | `run --start-paused` |
| `time-commands` | 標準入力の `pause`、`resume`、`step`、`speed` |
| `control-links` | ECU の変数との接続（[ECU の変数との接続](simulation-run.md#ecu-の変数との接続control_link)） |
| `manual-participants` | 利用者が起動する participant |
| `scenario` | `check --scenario` と `run --scenario`（[scenario.md](scenario.md)） |
| `scenario-wave` | シナリオの手順 `wave`（[scenario.md](scenario.md) の「波形で動かす（`wave`）」） |
| `scenario-motion-expect` | シナリオの `ramp` と `wave` の横に書く `expect`（[scenario.md](scenario.md) の「動かしている間ずっと確認する」） |
| `scenario-points-file` | シナリオの `wave` の `points` を CSV ファイルから読む（`points: { file, value, time, time_unit }`。[scenario.md](scenario.md) の「点を CSV ファイルから読む」） |
| `timeline` | `run --scenario --timeline <file>`: シナリオの実行を時間の軸で記録したファイル（[timeline.md](timeline.md) の「実行を時間の軸で記録する（`--timeline`）」） |
| `timeline-lines` | `--timeline` のファイルの `lines[]`（入力ごとの線: 手順が置いた値と動き、動きの始まりの値とその出どころ）と、手順の `writes[]`（[simulation-run.md](simulation-run.md) の同じ節） |
| `scenario-inputs` | シナリオの最上位の `inputs`（入力に重ねる `dither`）と手順 `dither`（[scenario.md](scenario.md) の「細かい揺れを重ねる（`dither`）」） |
| `network-names` | 設定ファイルの `network_names`（[simulation-config.md](simulation-config.md) の「ネットワークの名前を合わせる（`network_names`）」） |
| `run-traffic` | 実行の結果の `traffic`（ネットワークごとの J1939 の送受信の数と `delivered`。[simulation-run.md](simulation-run.md) の「ネットワークの送受信（`traffic:`）」） |
| `j1939-nodes` | 設定ファイルの `j1939_nodes`（[simulation-config.md](simulation-config.md) の「J1939 のアドレスと NAME を合わせる（`j1939_nodes`）」） |
| `connect` | `check` と `run` の `--connect`。ネットワークをブリッジで実機のバスにつなぐこと（[simulation-connect.md](simulation-connect.md) の「バスを外につなぐ（`--connect`、`connections`）」） |
| `connections` | `vehicle_sil_launch connections`: この PC で各ネットワークをどこにつなげるか（[simulation-connect.md](simulation-connect.md#つなげる先の一覧vehicle_sil_launch-connections) の「つなげる先の一覧（`vehicle_sil_launch connections`）」） |
| `connect-counts` | つないだネットワークが実機のバスへ送ったフレームと、そこの機器から来たフレームの数（[simulation-connect.md](simulation-connect.md#外のバスとやりとりしたフレームの数) の「外のバスとやりとりしたフレームの数」） |
| `state` | イベント `state`: 実行がいまどこにいるかと、いま受け付ける操作（[`state` のイベント](#state-のイベント)） |
| `time-policy` | `check`、`run`、`test` の `--time-policy`。シミュレーションの外につながる実行は、`free` を選ばなければ実時間を保ちます（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」） |
| `stdin-run-until` | 標準入力の `run_until`（[標準入力のコマンド](#標準入力のコマンドrun---stdin-commands)を見てください） |
| `request` | `check` と `run` の `--request <file>`。何を走らせるかを要求ファイルから読みます（[simulation-run.md](simulation-run.md#要求ファイル--request) の「要求ファイル（`--request`）」） |
| `scenario-samples` | シナリオの最上位のキー `samples` と、シナリオが値を読む ECU のステップごとのサンプル（[scenario.md](scenario.md#ecu-が値を送る頻度samples) の「ECU が値を送る頻度」） |
| `run-stop-at` | Run 単位の `stop_at_ms` と `late_tolerance_ms` に対応。 |
| `serve` | `vehicle_sil_launch serve`: 1 つのランチャープロセスで Run ID とイベント窓を分離して順次実行する（[常駐ランチャー](#常駐ランチャーserve)） |
| `check-file-only` | `check --file-only --json`: 実行ファイルを起動せず設定テキストのみ検証し、`file_sha256` と `hot_eligibility` を出力する（[JSON（`--json`）](simulation-check.md#json--json)） |
| `serve-prepare` | `serve` の `prepare`、`status`、`stop.force`、インライン `run.intent` コマンド（[常駐ランチャー](#常駐ランチャーserve)） |
| `control-metrics` | `run --control-metrics <file>`: Control Hub の SIL Kit トランスポートの累計カウンターを JSON ファイルに書く（`vehicle_sil_control_metrics: 1`、[simulation-run.md](simulation-run.md#control-hub-トランスポートのメトリクスを記録する--control-metrics) の「Control Hub トランスポートのメトリクスを記録する（`--control-metrics`）」） |
| `scenario-end-ms` | シナリオのトップレベル `end_ms` キーとシナリオ JSON 出力の `end_ms`（[scenario.md](scenario.md)） |
| `scenario-handover` | 実行要求の `after_scenario: "pause"`：シナリオ成功時に一時停止して手動制御へ引き継ぎ、書き込みを動的に許可する（`state` の `handed_over` と `scenario_over_at_ms`） |
| `scenario-cases` | シナリオの名前付き `cases:`、`--case`・要求ファイルの `"case"`、`cases`（`{ name, only }`）と複数ケース `check --json` の `usage` メタデータ保持、`serve` インライン `intent.cli_params` |
| `scenario-templates` | 再利用可能なシナリオテンプレート（`vehicle_sil_scenario_template: 2`）、`call_stack` 出典情報、テンプレート由来のパラメーターメタデータ（`param_meta` と `missing_params`） |
| `scenario-variable-compare` | シナリオ条件での実行時の変数間比較（`{ variable: <participant>.<変数> }`、[scenario.md](scenario.md#条件) の「条件」） |
| `external-registry` | `run`、`serve`、`test` の `--external-registry <uri>`: 起動済みのループバック `sil-kit-registry` に実行ごとの `/vsil-<16hex>` シミュレーションパスで接続する（[simulation-run.md](simulation-run.md#vector-sil-kit-dashboard-で実行を観測する--external-registry) の「Vector SIL Kit Dashboard で実行を観測する（`--external-registry`）」） |
| `record-signals` | `check` と `run` の `--record <participant>.<variable>`、要求ファイル・`serve` インライン `intent` の `"record"`、および `--timeline` の `variables[]` の省略可能な `"recorded": true`（シナリオ判定に影響せず追加の ECU 信号を記録する） |
| `record-after-fail` | `check` と `run` の `--record-after-fail-ms <ms>` および要求ファイル・`serve` インライン `intent` の `"record_after_fail_ms"`（通常の判定失敗・待ち時間切れの後に短い仮想時間テールで受動的なサンプル記録を `--timeline` へ続ける） |
| `manual-timeline` | `--scenario` なしの `run --record ... --timeline <file>`（および `record` + `timeline` の `serve` 実行）による手動実行のタイムライン記録（`scenario: null`、最上位 `recorded_to_ms`、`run --json` の最上位 `timeline`） |
| `record-events` | `check` と `run` の `--record-events`、要求ファイル・`serve` インライン `intent` の `"record_events"`、および `--timeline` の上限付き仮想時刻付き構造化 ECU イベント（`events[]` と `limits.events_*`） |
| `record-can` | `check` と `run` の `--record-can`、要求ファイル・`serve` インライン `intent` の `"record_can"`、および受動的な SIL Kit CAN オブザーバーによる `--timeline` の上限付き仮想時刻付き CAN フレーム（`can_frames[]` と `limits.can_*`） |
| `dynamic-scenarios` | `--allow-scenarios` / `"allow_scenarios"`、自由実行中の標準入力 `run_scenario` コマンド、`scenario_start` / `scenario_result` イベント、`scenario_step.scenario_id`、および `result.scenarios[]` |
| `can-live` | `serve` と `serve --once` で `record_can` が `true` のときに `--timeline` と独立して出力するライブ CAN イベント（`can_status`、`can_batch`、`can_dropped`） |
| `faults` | CAN の選択的な通信障害ルール（`simulation.yaml`・シナリオ・要求ファイルの `faults`）、`vehicle_sil_can_bus_simulator` の Run 単位自動管理、`--timeline` の `faults[]`、および Events v4 の `"fault"` イベント |
| `can-ring-log` | `check` と `run` の `--can-max-bytes`、要求ファイル・`serve` インライン `intent` の `"can_max_bytes"`（`65536..4294967296`、既定 `67108864`）、バイト予算付き C++ CAN リングバッファ、`--timeline` に併記する `.canlog` v1 サイドカーファイル、および Control Server の CAN 照会 RPC |
| `can-monitor` | スタンドアロンの受動 CAN モニター（`vehicle_sil_launch monitor --registry <uri> --network <name>... [--json] [--stdin-commands] [--timeout-ms <ms>]`）と `can_batch` の nullable `at_ms`（[simulation-run.md](simulation-run.md#外部レジストリの受動-can-監視vehicle_sil_launch-monitor) の「外部レジストリの受動 CAN 監視（`vehicle_sil_launch monitor`）」） |
| `can-log-cli` | C++ `CanLogFileReader` によるオフライン `vehicle_sil_launch can-log <summary\|query\|buckets\|latest\|stats\|diff>` サブコマンド |
| `check-scenario-only` | `check --scenario-only`: `simulation.yaml` や実行ファイルなしでシナリオファイル単体を照合する（`--text-from-stdin`、`--json`、`--strict`、`--case`、`--param` 対応。[シナリオファイルだけを照合する（`--scenario-only`）](simulation-check.md#シナリオファイルだけを照合する--scenario-only)） |
| `scenario-availability` | シナリオの `expect`・`wait_until` における I/O 利用状態条件（`{ availability: active \| inactive \| unknown }`）、実行前の報告能力照合、構造化された利用状態失敗証拠、およびタイムラインの状態系列（[scenario.md](scenario.md#条件) の「条件」） |
| `control-server` | `run --control`（Control Server を持つビルドだけ） |
| `scenario-control` | `run --scenario` と `--control` を一緒に使える（Control Server を持つビルドだけ） |
| `scenario-time` | シナリオの実行中に、Control Server のクライアントが時間を動かせる（Control Server を持つビルドだけ） |
| `initial-control-v1` | Control Server の `PeerInfo.connection_id` と、オプトインの `WatchRequest.start_catalog` / `Update.initial`（`StartCatalog`）による起動確認（Control Server を持つビルドだけ） |

名前ごとに、次のものがあることを示します。

| `features` の名前 | 含むもの |
|---|---|
| `speed` | 設定ファイルの `time_step_ms`、実行要求の `speed` と `late_tolerance_ms`、`run --speed`、結果の `timing`、指摘 `behind-real-time`、指摘 `coarse-time-step`、`time` のイベントの `actual_speed`、`late_steps`、`max_late_ms`、`slipped_ms`、`late_ms` |
| `control-links` | イベント `control_link`、結果の `participants[].control_link`、照合の JSON の `participants[].control`、指摘 `control-link-no-hello`、`control-link-version`、`control-link-revision`、`control-link-late-values`、`control-link-dropped`、`control-link-not-offered` |
| `manual-participants` | 設定ファイルの `manual`、`--manual`、照合と結果の JSON の `participants[].manual`、指摘 `participant-manual`、イベント `participant` の `state` の `manual` |
| `scenario` | 結果と照合の JSON の `scenario`、イベント `scenario_step`、指摘 `scenario-*`、指摘の `file` がシナリオのファイルになること |
| `scenario-wave` | その手順の `undersampled`、指摘 `scenario-wave-*`、結果とイベントの手順の `kind` の `"wave"` |
| `scenario-motion-expect` | 結果とイベントの手順の `expect_skipped` |
| `scenario-points-file` | 指摘 `scenario-points-file` |
| `timeline` | 結果の最上位 `timeline`、指摘 `timeline-write` と `timeline-limit` |
| `scenario-inputs` | 指摘 `scenario-dither-*` と `scenario-input-skipped`、結果とイベントの手順の `kind` の `"dither"`、照合の JSON の `scenario.inputs` と `scenario.lines`、`--timeline` のファイルの `lines[]` の `kind` の `"dither"` と、`series` の 3 列目（`columns`） |
| `network-names` | 実行ファイルに渡す `--map-network`、照合の JSON の `participants[].network_map`、指摘 `network-map-*` |
| `run-traffic` | 人向けの結果の `traffic:` の行と表、`run --json` とイベント `result` の `traffic` |
| `j1939-nodes` | 実行ファイルに渡す `--j1939-node`、照合の JSON の `participants[].j1939_nodes`、指摘 `j1939-node-*`、`address-conflict`、`address-shared`、`name-conflict` の終わりの設定ファイルでの直し方、照合の participant の表の `0x01<-0x00` |
| `connect` | 設定ファイルのネットワークの `external`、`check --connect` と `run --connect`、照合の JSON の `networks[].outside`、結果の `outside` と `participants[].for_network`、結果とイベントの participant `bridge.<network>`、人向けの結果の `outside:` の行、指摘 `connect-*` |
| `connections` | `vehicle_sil_launch connections` とその `--json` と `--network`、`formats` の `connections`、指摘 `connect-target` と `connect-failed` が挙げる `vehicle_sil_launch connections` |
| `connect-counts` | イベント `outside`、結果の `outside[].to_outside` と `from_outside` の数（この機能の前は `null`）、人向けの結果の `outside:` の行の末尾の数、指摘 `connect-nothing-received`、`run` が起こすブリッジのコマンドの `--stats-every-ms 1000` |
| `state` | イベント `state`、イベント `command` の `reason` と `id`、標準入力のコマンドの `id` |
| `time-policy` | `--time-policy`、照合の JSON の `time_lock`、指摘 `outside-real-time`、`outside-speed-set`、`outside-not-real-time`、`outside-time-changed`、`unsynchronized-time-changed`、断ったコマンドと `allowed` の理由 `outside-real-time`、注意 `outside-not-real-time`（この機能の前は、警告 `connect-not-real-time`、`connect-start-paused`、`connect-time-changed` で、`--connect` のある実行はファイルの速さで動き、時間のコマンドをすべて受け付けました） |
| `request` | `--request`、指摘 `connect-network-unused`・`request-params-unused`・`request-record-unused`、照合と結果の JSON でパラメーターの `from` が `request_file` になること |
| `scenario-samples` | シナリオの `samples`、実行ファイルに渡す `--sample-every-step`、指摘 `scenario-samples-*` と `scenario-not-observed` |
| `control-server` | イベント `control_server`、`command` の `source` の `"control_server"` と `at_ms`、`--control-credentials`、`--control-tls-cert`、`--control-tls-key`、`--control-audit-log`、`interrupted_by` の `"control server stop"`、`--start-paused` で時刻 0 のステップの前に止まること |
| `scenario-end-ms` | シナリオファイルの最上位 `end_ms`、および `check --json`・`run --json`・`--timeline` の `end_ms` |
| `scenario-handover` | 実行要求の `after_scenario`（`"stop"` \| `"pause"`）、`state` イベントの `handed_over` と `scenario_over_at_ms`、引き継ぎ時の動的な書き込み解放 |
| `scenario-cases` | シナリオの `cases:`、`--case` および要求ファイル・`serve` `intent` の `"case"`、`scenario.case`（未選択・不明時は `null`）、`cases`（`[{ name, only }]`）、インライン `intent.cli_params` |
| `scenario-templates` | シナリオテンプレート（`- template:`）、`steps[].file`・`call_stack`、`scenario.param_meta`、`scenario.missing_params` |
| `scenario-variable-compare` | `expect` と `wait_until` の `{ variable: ... }`、`--timeline` の `watch.conditions[].compare[]` の `variable` と `failed.conditions[]` の `compared`、両辺の値と時刻を示す失敗メッセージ |
| `record-signals` | `--record <participant>.<variable>`、要求ファイルと `serve` `intent` の `"record"`、照合の指摘 `record-*`、`--timeline` の `variables[]` の省略可能な `"recorded": true` |
| `record-after-fail` | `--record-after-fail-ms <ms>`、要求ファイルと `serve` `intent` の `"record_after_fail_ms"`、および `--timeline` の `recorded_to_ms` の失敗後受動テール延長 |
| `manual-timeline` | `--record` / `"record"` があるときの `--scenario` なし `--timeline`、`--timeline` の `scenario: null` と最上位 `recorded_to_ms`、手動実行での `run --json` 最上位 `timeline` |
| `record-events` | `--record-events`、要求ファイルと `serve` `intent` の `"record_events"`、`record_events` が `true` のときの `--scenario` なし `--timeline`、および `--timeline` の省略可能な `events[]`・`limits.events_per_participant`・`limits.events_total`・`limits.events_dropped[]` |
| `record-can` | `--record-can`、要求ファイルと `serve` `intent` の `"record_can"`、`record_can` が `true` のときの `--scenario` なし `--timeline`、および `--timeline` の省略可能な `can_frames[]`・`limits.can_frames_per_network`・`limits.can_frames_total`・`limits.can_dropped[]` |
| `dynamic-scenarios` | `allow_scenarios` / `--allow-scenarios`、標準入力 `run_scenario`（`scenario`、`yaml`、`case`、`params`、`cli_params`、`files_beside`）、イベント `scenario_start`・`scenario_result`、`scenario_step.scenario_id`、`result.scenarios[]`、理由コード `scenarios-not-allowed`・`scenario-busy`・`scenario-check-failed` |
| `can-live` | `serve [--once]` で `record_can` が `true` のときのイベント `can_status`・`can_batch`・`can_dropped`（`timeline` の有無によらず出力）、上限付き `can_batch` ストリームドロップ集約、および `after_scenario: "pause"` 引き継ぎ後も継続するライブ CAN ストリーミング |
| `faults` | `simulation.yaml`・シナリオ・要求ファイル／`serve` `intent` の最上位 `faults`、照合の指摘 `fault-*`、`--timeline` の省略可能な `faults[]`、および実行ウィンドウ内で `result` より前に出力する `"fault"` イベント |
| `can-ring-log` | `--can-max-bytes` / `"can_max_bytes"`（`65536..4294967296`、既定 `67108864`）、`--timeline` なしでの `run --control --record-can`、`--timeline` と並ぶ `.canlog` v1 ファイルおよび最上位 `can_log` メタデータ、追加の `can_status.max_bytes` と `can_batch.seqs`、および Control Server の `GetCanSummary` / `QueryCanFrames` / `GetCanBuckets` / `GetCanLatest` RPC |
| `can-monitor` | `vehicle_sil_launch monitor`（`TimeSyncService` なしの `OperationMode::Autonomous`、受動 RX 専用 CAN タップ）、`"run"` なしの Events v4 `can_status`・`can_batch`・`can_dropped`、時刻なしフレーム向けの nullable `at_ms`（`number \| null`）、および `monitor --stdin-commands`（`{"command":"stop"}` / EOF） |
| `can-log-cli` | オフライン `.canlog` v1 の高速集計・比較を行う `vehicle_sil_launch can-log <summary\|query\|buckets\|latest\|stats\|diff> <file> [<file2>] [--json]` |
| `check-scenario-only` | `vehicle_sil_launch check --scenario-only [--text-from-stdin] [--json] [--strict] [--case <name>] [--param <name>=<value>]... [--] <scenario-file>`、`check --json` の `scenario_only: true` および `hot_eligibility.reason: "scenario-only"`、`simulation.yaml` なしの全ケース単体照合 |
| `scenario-availability` | シナリオ条件の `availability`、照合の指摘 `scenario-availability-unsupported`・`scenario-availability-unverified`、`run --json` と `--timeline` の失敗条件に追加される `expected_availability`・`actual_availability`・`availability_ms`・`availability_since_ms`・`availability_reason`、`--timeline` の `steps[].watch.conditions[].availability`・`series[].availability`・`limits.availability_{per_series,total,dropped}` |

`scenario-control` のあるビルドでは、シナリオの実行中、クライアントは書けません。書く呼び出しは、`FAILED_PRECONDITION`（理由 `scenario-running`）で拒否します。`scenario-time` のあるビルドでは、時刻を動かす呼び出し（`Pause`、`Resume`、`Step`、`RunUntil`、`SetSpeed`）を、シナリオの実行中も、標準入力の同じコマンドと同じように受け付けます。シナリオの結果は変わりません。`scenario-control` だけのビルドは、これらも同じ理由で拒否します（[scenario.md](scenario.md) の「実行中に変数を見る」）。

上の例は、Control Server を持たないビルドの出力です。持つビルドは、`features` の最後に `"control-server"`、`"scenario-control"`、`"scenario-time"`、`"initial-control-v1"` を追加します。この例も、CTest の `launch_cli.docs` が照合します（`vehicle_sil` のバージョンと、この 4 つを除いて、バイト単位で）。

## 常駐ランチャー（`serve`）

`vehicle_sil_launch serve [--once] <file>` は、ランチャーの寿命を通じて 1 本の NDJSON ストリームを標準出力に書きます（`hello` の `vehicle_sil_events` は 4）。`seq` はストリーム全体で 0 から欠けなく 1 ずつ増え、`t_ms` は後戻りしません。`--once` を付けると 1 回だけ実行し、`result`（`"launcher_ends": true`）を書いた後に終了します。

### ランチャー ID と Run ID

`hello` には `"launcher": "<instance>"`（ランダムな 64 ビット値の小文字 16 進 16 文字）が入ります。受理された `run` コマンドごとに不透明な Run ID `"<instance>-<n>"`（`n` は 1 から連番。拒否された `run` コマンドは番号を進めません）が採番されます。呼び出し側は一致比較だけを行い、認証情報の代わりにしないでください。

### ストリームの寿命とイベント窓

| `event` | 範囲 | 意味とキー |
|---|---|---|
| `hello` | ランチャー（先頭 1 回） | `"vehicle_sil_events": 4`、`"vehicle_sil"`、`"pid"`、`"file"`、`"arguments"`、`"launcher": "<instance>"`、`"features"` |
| `status` | ランチャー（`run` なし） | ランチャー状態遷移時（`unprepared`、`cold_only`、`preparing`、`ready`、`running`、`ending`、`contaminated`）および `{"command":"status"}` への応答: `"id"`、`"instance"`、`"status_rev"`、`"launcher_state"`、`"config"`、`"eligibility"`、`"launcher_allowed"`、`"active_run_id"`、`"last_run_id"`、`"run_state"` |
| `run_start` | 実行（`"run": "<ID>"`） | 実行のイベント窓を開く。`"id"` に `run` コマンドの `"id"` を返し（省略時は `null`）、`"start_paused"`（`<bool>`）にこの実行の実効 `start_paused` 設定を返す |
| 実行イベント | 実行（`"run": "<ID>"`） | `run_start` と `result` の間のすべてのイベント（`phase`、`check`、`control_server`、`registry`、`participant`、`control_link`、`log`、`log_dropped`、`can_status`、`can_batch`、`can_dropped`、`outside`、`finding`、`scenario_start`、`scenario_step`、`scenario_result`、`time`、`state`、`command`、`heartbeat`）に `"run": "<ID>"` が付く。`state.rev` は実行ごとにリセットされる |
| `result` | 実行（`"run": "<ID>"`） | 実行のイベント窓を閉じる。`"launcher_ends": <bool>`、`"status": {...}`（確定後の `ExecutionStatus`）、`"result": {...}` を持つ。この後に同じ `"run"` のイベントは出ない |
| `command` | ランチャー（`run` なし） | ランチャー直下の拒否（`accepted: false`）。`"asked_run"`（指定がなければ `null`）を追加 |
| `prepare` | ランチャー（`run` なし） | `{"command":"prepare"}` への応答: `"id"`、`"accepted"`、`"reason"`、`"message"`、`"status"`（`ExecutionStatus`）、`"metadata"`（`participants`、`networks`、`variants`、`file_sha256`。`!accepted` 時は `null`）、`"findings"` |
| `heartbeat` | ランチャーまたは実行 | 待機中（`run` なし）も実行中（`"run"` 付き）も出力 |

起動時の使い方の誤り（`--once` なしの `VEHICLE_SIL_TRACE` 設定時を含む）では、`hello` の後にランチャー直下の `result`（`run` なし、`"launcher_ends": true`）を最終行として終了します。

### `serve` の標準入力コマンド

```json
{"command":"prepare","id":1,"variant":"fast","disable":["Logger"]}
{"command":"status","id":2}
{"command":"run","id":3,"request":"bench.json","timeline":"timeline.json"}
{"command":"run","id":4,"intent":{"speed":2,"start_paused":true}}
{"command":"stop","run":"0123456789abcdef-1","force":false,"id":5}
```

- `prepare`: 束縛中の `<file>` を `--file-only` 相当で検証し（任意の `"variant"` 文字列と `"disable"`、`"enable"`、`"manual"` 配列を指定可能）、`status`、`metadata`（`file_sha256` を含む）、`findings` を含む `prepare` イベントを返します。実行中や終了処理中は `"busy"`、`"launcher-ending"`、`"contaminated"` で拒否（`accepted: false`）します。
- `status`: 現在のランチャーおよび実行中 Run の状態（待機中の `run_state` は `null`）を `status` イベントで返します。
- `run`: 待機中なら実行を開始します。`"request"`（要求 JSON ファイルのパス）と `"intent"`（64 KiB の行上限以内のインライン実行要求 JSON オブジェクト。`"vehicle_sil_run_request"` は任意で、`"case"` や `"after_scenario"`、`"allow_scenarios"`、さらに `--param` 相当の解釈・優先順位で読まれるインライン専用の `"cli_params": { "<name>": "<value>" }` など各フィールドを指定可能）は排他です。`"timeline"`（タイムライン JSON の出力先パス）と `"id"` は任意です。`"record_can": true` は `"timeline"` なしでもライブ CAN イベント（`can_status`、`can_batch`、`can_dropped`）を出力し（C++ CAN リングバッファの容量を指定する省略可能な `"can_max_bytes"`（`65536..4294967296`、既定 `67108864`）も指定可能）、タイムライン専用の記録設定（`"record"`、`"record_after_fail_ms"`、`"record_events"`）を `"timeline"` なしで指定した場合は即座にエラーにはせず注記 `request-record-unused` を出します。実行中または検証中は `"busy"`、終了処理中は `"launcher-ending"`、汚染後は `"contaminated"`、設定ファイル未指定時は `"not-prepared"`、`cold_only` 時は適格性チェックの理由コードで拒否します。
  - 任意の `"peer"`（束縛中の `<file>` に定義済みの登録参加者名、非空 1 行 UTF-8・制御文字なし・256 バイト以下。未定義の別名は起動前に拒否）で単一参加者の実行を開始し、任意の `"initial_inputs"`（同じ UTF-8・256 バイト以下の規則を満たす変数名を真偽値または有限数値へ写像する JSON オブジェクト、最大 4096 件、重複キー禁止）でステップ 0 前に初期入力を書き込みます。両方省略時の通常 `run` は不変です。運転中の個別参加者の開始・停止は [Control API](control-api.md)（gRPC）を用います。
  - `"initial_inputs"` の数値表記: 小数点・指数なしの整数表記は符号付き 64 ビット整数範囲（`INT64_MIN`..`INT64_MAX`）に限定され、上下限の範囲外は `"invalid-argument"` で拒否します。小数点・指数付きの表記は有限 `double` として扱い、既存の下流型検証を適用します。
  - 併用条件: `"initial_inputs"` は `"peer"` 必須です（省略時は `"invalid-argument"`）。`"peer"` と静的シナリオ（`"scenario"`、`"case"`、`"after_scenario": "pause"`、`"record_after_fail_ms"`、静的 `"params"` を含む）・`"disable"`/`"enable"`/`"manual"`・要求由来の `"connect"`/`"faults"`/`"external_registry"`（`--external-registry`）の併用は起動前に拒否します（`"usage"`）。`"allow_scenarios": true` の単独併用は可能です（動的シナリオ実行中は個別操作を拒否し、全体 `stop` を許容、終了後に復帰します）。
- `stop`、`pause`、`resume`、`step`、`run_until`、`speed`、`run_scenario`: 複数回実行の `serve` では `"run": "<Run ID>"` が必須です（欄がなければ `"run-required"`、現在の実行と異なれば `"run-changed"` と `"asked_run"` で拒否）。`serve --once` では `"run"` を省略できます。`stop` では任意の真偽値 `"force"` で冪等な通常停止（`false`、停止要求 1 回）か即時強制停止（`true`、2 回へ引き上げ）を指定します。どのコマンドでも知らないキー（`run`・`prepare`・`status` の `"run"` や `prepare` の `"config"` を含む）は `"invalid-argument"` で拒否します。同一 JSON オブジェクト内の重複キー（JSON エスケープの復号後や `"intent"` など入れ子オブジェクト内を含む）も操作前に拒否します（`"command"` の重複は `"invalid-command"`、それ以外は `"invalid-argument"`。曖昧な重複 `"run"`・`"id"` はそのまま返さず、別の兄弟オブジェクト間の同名キーは許可されます）。
- 標準入力の閉鎖（EOF）はランチャー終了を意味します（待機中なら終了コード 0、実行中ならその実行を止めて終了コード 130）。中断されないまま実行が汚染状態になったときは `"launcher_ends": true` を出して終了コード 6 でランチャーを終わります（その後に EOF が続いても 0 で上書きされません）。

## スタンドアロン CAN モニター（`monitor --json`）

`vehicle_sil_launch monitor --registry <uri> --network <name>... --json [--stdin-commands]` は、シミュレーションを起動せず実行窓も開かずに、受動的な外部 SIL Kit participant から直接 Events v4 NDJSON（`vehicle_sil_events: 4`）をストリーム出力します（[simulation-run.md](simulation-run.md#外部レジストリの受動-can-監視vehicle_sil_launch-monitor) の「外部レジストリの受動 CAN 監視（`vehicle_sil_launch monitor`）」）。

| `event` | タイミング | 備考 |
|---|---|---|
| `hello` | 最初の行（接続完了後） | `vehicle_sil_events: 4`、`file: null`、`launcher: "<instance>"`。`"run"` キーなし |
| `can_status` | `hello` の直後（`"recording"`）と終了直前（`"ended"`） | `--network` 指定順の `"networks"` を持つ。`"run"` キーなし |
| `can_batch` | 受動 RX リングからフレームを取り出したとき（1 バッチ最大 512 件） | `"run"` キーなし。フレームタプル `[at_ms, net_idx, id, flags, dlc, data_hex]` の `at_ms` は時刻なし・非同期フレームで `null` になる |
| `can_dropped` | リング超過（`queue`）または読む側の遅れによる集約（`stream`）時 | `"run"` キーなし（時刻なしフレームは `at_ms: null` として保持するため `untimed` は `{}` のまま） |
| `heartbeat` | 1 秒間何も書かなかったとき | `"run"` キーなし |

- **実行窓なし**: `monitor --json` は `run_start`、`phase`、`state`、`result` を出力せず、どのイベントにも `"run"` キーを付けません。起動時の引数検証エラー（終了コード 4）や外部 registry への接続失敗（終了コード 3）では標準エラー出力にエラーを書き、イベントストリームは開始しません。
- **`--stdin-commands` による停止**: 標準入力へ `{"command":"stop"}` を送るか標準入力を閉じる（EOF）と、残りのフレームを掃き出して最終の `can_batch` / `can_dropped`（あれば）と `can_status`（`"ended"`）を出力し、標準出力をフラッシュして終了コード `0` で終了します。標準入力の不正な JSON 行や未対応コマンドは標準エラー出力に警告を出すだけで、モニターを停止させたりクラッシュさせたりしません。

## 関連するドキュメント

- 実行の流れ、止め方、結果の JSON → [simulation-run.md](simulation-run.md)
- 照合の JSON → [simulation-check.md](simulation-check.md)
- gRPC で変数を読み書きし、時間を操作する → [control-api.md](control-api.md)
- ブラウザの GUI と、その開発 → [gui.md](gui.md)

ブラウザの GUI のテストは、Events v4 のシナリオランチャースタブ（`gui/server/tests/stub_launcher.py`）とインプロセス契約検証（`gui/server/tests/fake_runtime.py`）を使います。ランチャーの出力を変えたら、スタブと検証器を合わせ、`python3 scripts/verify-gui.py --launcher <vehicle_sil_launch>` で実際のランチャーと照合します（[gui.md](gui.md) の「開発」）。
