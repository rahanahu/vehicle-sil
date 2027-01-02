# gui/protocol

[English](README.md)

GUI サーバー（`gui/server`）の HTTP と WebSocket の API の、公開する仕様です。リクエストとレスポンスの形、WebSocket のメッセージ、エラーの `code`、上限を載せています。サンプルの画面（`gui/web`）も、クライアントのライブラリ（`gui/client`）を通して、この API だけを使います。自分の画面やツールも、このドキュメントと例に従えば同じことができます。

| 知りたいこと | 節 |
|---|---|
| フィールドやイベントが増えたときの扱い | 「バージョンと互換性」「読む側のルール」 |
| トークンの送り方、`Host` と `Origin` の検査 | 「認証と Origin」 |
| 照合、開始、停止、時間のコマンドのリクエスト | 「HTTP」 |
| 拒否されたリクエストの `code` | 「エラーの `code`」 |
| 実行の経過を受信する方法 | 「WebSocket（`ws`）」「要約（`session`）」 |
| ECU の変数の一覧、値、書き込み | 「ECU の変数」 |
| ライブ CAN トレース配信 | 「ライブ CAN トレース」 |
| シナリオ、操作の記録、ダッシュボードのファイル | それぞれの節 |
| サーバーが覚える量、リクエストの大きさ | 「上限」 |

## バージョンと互換性

API のバージョンは `vehicle_sil_gui`（今は 7）です。サーバーは `GET api/app` のレスポンス、WebSocket の `hello`、`--json` で起動したときの 1 行に書きます。

| 変更 | バージョン | 読む側がすること |
|---|---|---|
| フィールド、`type`、`code`、イベント、リクエスト、認証のメッセージの任意のフィールドを追加する | 上げない | 知らないものを無視するか、そのまま通す |
| フィールドやリクエストを消す、型や意味を変える、送る順のルールを変える | `vehicle_sil_gui` を上げる | 知らないバージョンの `api/app` と `hello` を読まずに、バージョンが違うと通知する |

- 無視するか通すものは、知らないフィールド、知らない `type`、知らないイベント（`event`）、知らない `code` と、値の集合が増えうるフィールド（`phase`、`state`、`result` など）の知らない値です。
- バージョンが違うときは、待っても直らないので再接続しません。ライブラリは `api/app` で `ProtocolError`、`hello` で `session.incompatible` を立てて止まります。
- **バージョン 7（5 から、`v0.12.0` -> `v0.13.0`）**: GUI サーバーは常に gRPC および `control-server`・`initial-control-v1` の両方を持つランチャーで動くため、`api/app` に `variables`（`available`、`reason`）はなく、変数の `state` に `off` はなく、`--no-variables` もなくなりました。さらに、すべての `variables` 要約に必須の `initial`（`{state: "pending"}` | `{state: "ready"}` | `{state: "failed", code, peer, reason}`）、すべての `variables.peers[]` に必須の `step0_eligible`（`boolean`）を追加しました。バージョン 7 は `v0.12.0`（バージョン 5）と非互換で、5 のクライアントと 7 のサーバー、7 のクライアントと 5 のサーバーのどちらの組合せでも、標準クライアント（`@vehicle-sil/gui-client`）が `vehicle_sil_gui` の不一致を検出して上のとおり停止します。サーバーは `vehicle_sil_gui` を通知しクライアントのプロトコル版は検査しないため、独自クライアントも読み手として使う前に検査してください。これとは別に、GUI サーバーは起動時（待ち受け前）に、配布版（プレリリースを含む完全一致）または必須機能（`control-server`・`initial-control-v1` を含む）が合わないランチャーを終了コード 2 で拒否します。サーバー、ランチャー、クライアントは同じ配布版に揃え、一緒に更新してください。
- **受信し直すもの**: WebSocket のメッセージが JSON として読めない、または `hello` と `session` の要約の中心のフィールド（`id`、`state`、`launcher`、`stop`）が読めないときは、何が抜けたかわからないので、再接続して `hello` から受信し直します。要約を正とします。続けて起きるたびに、再接続するまでの間隔を延ばします。
- ランチャーのイベント（`event` の中身）は、ランチャーの `serve [--once]` の Events v4 ストリーム（`hello` の `vehicle_sil_events: 4`）の形そのままです（[docs/simulation-events.md](../../docs/ja/simulation-events.md)）。
- ランチャーのオブジェクト（要約と `api/check` のチェックと実行の結果、指摘、ランチャーのイベント）は、キーをすべて中継します。クライアントのライブラリは、画面に要るキーに型を付け、ランチャーのオブジェクト全体を `raw` に残します（[docs/ja/gui-client-low-level.md](../../docs/ja/gui-client-low-level.md#ランチャーのキーraw) の「ランチャーのキー（`raw`）」）。
- エラーの `code` の名前は変えません（追加することはあります）。`message` は人向けの英語の 1 文で、文言は変わることがあります。プログラムは `code` で分けます。

## 認証と Origin

| 検査 | 受け付けるもの |
|---|---|
| 待ち受けるアドレス | `127.0.0.1` だけ |
| `Host` | `127.0.0.1:<port>` だけ（開発のときは `--dev-origin` のホストも） |
| トークン（HTTP） | `Authorization: Bearer <token>`（`--no-auth` で起動したときのみ省略） |
| トークン（WebSocket） | 最初のメッセージ（`auth`）（`--no-auth` で起動したときのみ省略） |
| `Origin`（`POST` と WebSocket のハンドシェイク） | サーバー自身（`http://127.0.0.1:<port>`。開発のときは `--dev-origin`）のものだけ |
| CORS | 許可しない。別の origin のページからは使えない |

- 既定では、トークンは起動のたびに作られ、サーバーが表示した URL の `#token=` の後ろにだけあります。
- `--no-auth` を付けたときは HTTP と WebSocket のトークン認証が無効になり、表示・オープンする URL から `#token=...` が省かれ、`--json` には `"auth": false` が入り、標準エラーに警告が出ます。`127.0.0.1`、`Host`、`Origin`、CORS 不許可、CSP、`--root` の検査はそのまま残ります。
- サーバーが配信する画面（サンプルの画面と、`--web` で配信する自分の画面）は、開いた URL の `#token=` を読んで、すぐに URL から消します（クライアントのライブラリの `takeToken`）。
- トークンを URL の query やログに載せません（query のトークンは受け付けません）。
- `Origin` は、ブラウザが自分で付けます。ブラウザの外（Node、Python など）から使うときは、サーバー自身の origin を `Origin` に書きます。例は、リポジトリの [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs) です（ビルド済みのツールのアーカイブには入っていません）。

## 読む側のルール

読む側は、知らないフィールド、知らない `type`、知らないイベント（`event`）、知らない `code` を無視して通します。要約とイベントは部分ごとに読み、読めない部分だけを読み飛ばします。

サーバーは、ランチャーのイベントを、ランチャーが書いた形のまま送ります。

- `heartbeat` もそのまま通します。画面は読み飛ばします。ランチャーが動いているかはサーバーが見て、要約の `launcher.silent_s` で通知します。
- participant の知らない `state`（`failed` など、ランチャーが追加するもの）も、そのまま通して要約に重ねます。
- サーバーが形を確認するのは、イベントの一部のフィールド（下の `bad-event`）だけです。ほかのフィールドは、なくても型が違っても、そのまま通して要約に重ねます（`ws-loose-fields.json`）。

要約とイベントの関係は、次のとおりです。

- **要約を正とします**。実行の要約（下の「要約（`session`）」）に、画面を作り直すのに必要なものを全部入れます。画面は `hello` と `session` を受信したら、手元の状態をその要約で置き換えます。
- イベントは、ランチャーが書くたびに `event` で送ります。画面は `hello` の後に受信したイベントを要約に反映して進めます。
- 再接続したとき（`hello` の後）に再送するのは、log の行（`after_stream_seq` より後で、サーバーが覚えている分）だけです。段階や participant のイベントは、要約に入っているので再送しません。
- サーバーが自分で持つ状態は、ランチャーから受信したものと、サーバーがランチャーにしたこと（起動、停止の依頼）だけです。

## HTTP

どの `api/` にも、次の条件があります。

- `--no-auth` で起動したときを除き、`Authorization: Bearer <token>` が必要です（token は、サーバーが表示した URL の `#token=` の後ろ）。
- `Host` は `127.0.0.1:<port>`（開発のときは `--dev-origin` のホストも）だけを受け付けます。
- `POST` は `Origin` がサーバー自身（開発のときは `--dev-origin`）のものだけを受け付けます。本文があれば `Content-Type: application/json` が必要で、同一 JSON オブジェクト内の重複キー（JSON エスケープの復号後や `writes` など入れ子オブジェクト内を含む）は操作前に 400 `invalid-json` で拒否します（別の兄弟オブジェクト間の同名キーは許可されます）。
- レスポンスは JSON で、失敗は `{"error": {"code", "message", "detail"}}` です。`code` はプログラムが読む名前で、下の「エラーの `code`」の表にあります。`message` は人向けの英語の 1 文で、直し方を含みます。

### エンドポイント

| リクエスト | レスポンス | 例 |
|---|---|---|
| `GET api/app` | サーバーとランチャーの情報、上限 | `app.json` |
| `GET api/configs` | root の下の `.yaml` / `.yml` の一覧 | `configs.json` |
| `GET api/config?file=<configuration file>` | ファイルの文と変更検出用の印（バイト列の SHA-256、または参照先 Peer を含む結合ダイジェスト）: `{file, text, stamp}`（下の「構成ファイルの文」） | `config.json` |
| `POST api/check` `{file, vehicle_sil_run_request, disable, enable, manual, record, record_after_fail_ms, record_events, record_can, can_max_bytes, scenario, case, after_scenario, variant, params, strict, connect, time_policy, speed, start_paused, stop_at_ms, late_tolerance_ms}` | `{file, disable, manual, scenario, exit_code, check}` | `check-*.json` |
| `POST api/check` `{file, text, variant, strict}` | ファイルの保存していない文の照合。プロセスを起動しない。レスポンスは上と同じ | `check-text.json` |
| `POST api/describe` `{file, variant}` | `{file, variant, exit_code, check}`: 保存したファイルを照合し、実行ファイルの説明を取り直す（文の照合のため） | `describe.json` |
| `POST api/config` `{file, text, stamp}` | `{file, stamp}`: 文をそのファイルとして保存する。既定では、実行されるコマンドを変えない編集だけ（下の「文を保存する（`POST api/config`）」） | `save-config.json`、`error-commands-changed.json` |
| `POST api/run` `{file, vehicle_sil_run_request, disable, enable, manual, record, record_after_fail_ms, record_events, record_can, can_max_bytes, scenario, case, after_scenario, variant, params, strict, connect, time_policy, speed, start_paused, stop_at_ms, late_tolerance_ms, if_current?, reset_from_current?, requires_step0?, peer?, initial_inputs?, expect_xl?}` | `{instance, run_id}`（始めた実行の識別子。要約は WebSocket で届く）、`if_current`（`{instance, run_id}`）不一致時は 409 `session-changed`、Vector XL 接続時に `expect_xl` が欠落・余分・不一致・曖昧・古い場合や同一 XL selector（種別・番号）を複数ネットワークへ指定した場合は予約判定前に 409 `selection-stale`（`detail.mutated: false`、予約・送出なし）、異なる selector が同じ 4 値を指す場合または既予約の場合は 409 `channel-in-use`（`detail.mutated: false`、予約・送出なし）、`peer`/`initial_inputs` 指定時に単発 `serve --once` フォールバックが必要な場合や Vector XL 実行先ランチャーが `expect-xl-v1` 非対応の場合は 409 `launcher-unsupported`（`detail.mutated: false`）、または所見つきの 422 `check-failed`（下の「照合と開始」） | `run.json`、`run-connect.json`、`error-check-failed.json` |
| `POST api/connections` `{file, network}` | `{file, network, exit_code, connections}`: そのネットワークを、このコンピューターでどこにつなげるか（下の「ネットワークを外につなぐ」） | `connections.json` |
| `POST api/stop-session` `{run_id, instance, force}` | 対象の `{instance, run_id}`、または 409 `session-changed` | `stop*.json` |
| `POST api/time` `{command, ms?, at_ms?, value?, id?, if_time_epoch?, wait?, wait_timeout_ms?, run_id, instance}` | `{run_id, command}`（`wait: true` のときはランチャーの採否結果 `decision` を含む `{run_id, command, decision}`） | `time.json` |
| `POST api/write` `{run_id, instance, writes, targets, at_ms, late}` | 全対象 ECU がキュー投入または確定した時点での `{run_id, operation, all_queued, operation_record?}`（最終結果は WebSocket の `operation`） | `write.json` |
| `GET api/session` | `{instance, session, allowed, runtime, timelines}`（`session` は実行がなければ `null`。`allowed` は下の「サーバーが受け付けること（`allowed`）」、`timelines` は保持中の `RetainedTimelineSummary` 一覧・古い順） | `session-*.json` |
| `GET api/runs/<run_id>/snapshot`（任意の `?instance=<id>&peer=<name>`） | `{instance, run_id, run_state, sim_ms, sim_ns, time_epoch, holding, reason, peers}`: 一時停止中の実行（走行中は `409 not-paused`、読取り中の時刻・世代・スキーマ遷移は `409 snapshot-inconsistent`、Control Server RPC または Availability 射影の失敗は `502 snapshot-failed` / `504 snapshot-timeout`、正しい形式の未知 `?peer=` 参照は `status: "missing"`・空の `values`/`availability` で全未知時は gRPC 0 回、空文字・不正形式は `400 invalid-field`）または直近終了 1 Run の凍結最終スナップショット（gRPC 0 回、完全な最終読取りを取得できなかった場合は `409 snapshot-unavailable`）の権威変数スナップショット | — |
| `POST api/runs/<run_id>/step-and-read` `{instance, step_ms?, run_until_ms?, writes?, targets?, at_ms?, late?, read?, staged_operation_seq?, timeout_ms?}` | `{status, instance, run_id, time_epoch, all_writes_applied, time, writes, readings, staged_writes, operation, error}`: 単一 HTTP 往復での複合書込み・`if_time_epoch` CAS 付き時間進行・停止確定・スナップショット読取り・書込み結果照合（`writes` 指定時は `writes` と一致するキーの `targets` が必須、未指定時は省略。`at_ms: null` は `at_ms` の省略と同じ扱い。`read` はエイリアスに対し `"<peer>.<variable>"` 文字列と `{peer, name}` オブジェクトの両形式を受理しドット付き peer 名を分割せず保持。正しい形式の未知参照は `status: "missing"` で全未知時は `GetSnapshot` RPC 0 回、不正構文は `400 invalid-field`、`staged_operation_seq` は `uint64` 範囲 `1..18446744073709551615`。`time` は厳密 6 キー `{from_ms, to_ms, delta_ms, from_ns, to_ns, initial_hold}`。`writes` と `staged_writes` は peer ネスト `{peer: {var: StepWriteOutcomeWire}}` で、先行書込み項目が未知のフォールバックは変数キー `""` を使用。未キューの `sent` は `status: "unknown"`（応答 `status: "partial"`・`error.outcome: "unknown"`）、キュー済みの `queued` は `status: "queued"` に射影。非キュー単一スロット排他により競合操作は `409 step-in-progress`・`detail.mutated: false` で即拒否） | — |
| `POST api/runs/<run_id>/peers/definitions` `{instance}` | `{instance, run_id, definitions[]}` 実行せずに許可範囲の定義と保存版を列挙 | — |
| `POST api/runs/<run_id>/peers/prepare` `{instance, definition_id, sha256}` | `{instance, run_id, peer, selection_id, ports}` 選んだ診断器を --describe で実行し、仮想 CAN の候補を取得 | — |
| `POST api/runs/<run_id>/peers/attach` `{instance, selection_id, assignments}` | `{instance, run_id, peer, connection_id, incarnation}` 各ポートのバスを指定して診断器を 1 回追加 | — |
| `POST api/runs/<run_id>/peers/start` `{instance, peer, keep_inputs?, reset_inputs?, initial_inputs?, timeout_ms?}` | `{instance, run_id, peer, connection_id, incarnation}`: Control Server `StartPeer` により個別 participant を起動・再起動する（下の「個別 peer の起動と停止」） | — |
| `POST api/runs/<run_id>/peers/stop` `{instance, target: {peer, incarnation, connection_id}, timeout_ms?}` | `{instance, run_id, peer, connection_id, incarnation, forced}`: `{peer, incarnation, connection_id}` で固定した個別 participant を Control Server `StopPeer` で停止する（下の「個別 peer の起動と停止」） | — |
| `POST api/prepare` `{file, variant, disable, enable, manual}` | `{instance}`: 条件を満たせば常駐ランチャーを準備する（`runtime` の変化は WebSocket で届く） | — |
| `GET api/dashboard?file=<configuration file>` | 設定ファイルの隣のダッシュボードのファイル: `{file, path, found, errors, dashboard}` | `dashboard*.json` |
| `GET api/scenarios?file=<configuration file>` | 設定ファイルの隣の `scenarios`（または `vehicle-sil.yaml` の `paths.scenarios`）のシナリオ: `{file, directory, found, scenarios, truncated}` | `scenarios.json` |
| `POST api/scenario` `{file, text, overwrite?}` | `{file, stamp}`: シナリオ YAML を検証し、`scenarios/<relative>.yaml` に原子的に保存する（下の「シナリオを保存する（`POST api/scenario`）」） | — |
| `GET api/recording` | いまの（最後の）実行の、反映された書き込みをシナリオの YAML にしたもの: `{recording}`（実行がなければ `null`） | `recording.json` |
| `GET api/timeline/<run_id>` | 時間の軸を記録した実行のファイル。ランチャーが書いたそのまま（オブジェクトで包まない） | — |
| `GET api/runs/<run_id>/can/summary` | 実行中または保持中の実行の CAN 記録保持要約とネットワーク別破棄数（下の「CAN 履歴の照会」） | — |
| `GET api/runs/<run_id>/can/frames` | 条件絞り込みと `frame_seq` カーソルページング付きの CAN フレーム照会（`network`、`can_id`、`can_id_prefix`、`extended`、`rtr`、`fd`、`pgn`、`sa`、`da`、`da_kind`、`from_ns`/`from_ms`、`to_ns`/`to_ms`、`direction`、`after_seq`、`before_seq`、`limit`、`scan_limit_chunks`、`decode`） | — |
| `GET api/runs/<run_id>/can/buckets` | 等幅の時間バケットごとの CAN フレーム件数集計（同フィルターに加え `bucket_count`、`scan_limit_chunks`、`after_seq`） | — |
| `GET api/runs/<run_id>/can/latest` | 保持済み記録全体に対する `(network, extended, id)` ごとの最新 CAN フレーム要約（初出順・省略可能な `max_keys` `1..65536`・既定 `4096`・任意の `decode`） | — |
| `GET api/runs/<run_id>/can/j1939/messages` | `(at_ns, first_seq)` 昇順に再構成された 1 メッセージ = 1 行の J1939 メッセージ一覧（BAM・RTS/CTS・単一フレーム。`network`、`pgn`、`pgn_prefix`、`sa`、`da`、`da_kind`、`transport`、`status`、`from_ns`/`from_ms`、`to_ns`/`to_ms`、`direction`、`after_at_ns`/`after_seq`、`before_at_ns`/`before_seq`、`limit`、`scan_limit_chunks`、`decode`） | — |
| `GET api/runs/<run_id>/can/j1939/messages/<seq>` | 正準 `first_seq` に対する完全な再構成 J1939 メッセージ＋時系列の構成生 CAN フレーム一覧（未検出かつ未追い出しは `404 not-found`、ライブ gRPC も `.canlog` もない場合は `400 unsupported`） | — |
| `POST api/runs/<run_id>/can/exports` `{format?, networks?, can_ids?, extended?, rtr?, fd?, pgns?, sas?, das?, da_kind?, from_ns?, to_ns?, from_ms?, to_ms?, on_unsupported?}` | 完了済み実行の検証済み `.canlog` から Vector ASC（`.asc`）を一時生成し `{instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report}` を返す（下の「保存済み CAN ログの ASC エクスポート」） | — |
| `GET api/runs/<run_id>/can/exports/<export_id>` | 生成済み `.asc` の Bearer 認証付き添付ダウンロード（ブラウザの `<a download>` 向けには対応する `GET can-exports/<ticket>/<filename>` を使用） | — |
| `GET api/can-monitor` | 現在または直近のスタンドアロン外部 CAN モニターの要約: `{instance, monitor}`（`monitor` は `CanMonitorSummary \| null`。下の「スタンドアロン外部 CAN モニター（`api/can-monitor`）」） | — |
| `POST api/can-monitor` `{registry_uri, networks, participant_name}` | `{instance, monitor}`: ローカルのループバック SIL Kit レジストリへ受動的なスタンドアロン CAN モニター（`vehicle_sil_launch monitor`）を接続する（実行またはモニター稼働中は `409 already-running`、ランチャーが `can-monitor` 未対応なら `400 unsupported`） | — |
| `POST api/can-monitor/stop`（`{}` または空本文） | `{instance, monitor}`: 稼働中のスタンドアロン外部 CAN モニターを正常切断する（冪等） | — |
| `GET api/can-codecs`（任意の `?network=<name>`） | サーバー単位で登録済みのランタイム CAN／J1939 信号コーデック一覧: `{instance, available, reason, codec_revision, networks, items, sync_warnings}`（下の「ランタイム CAN／J1939 信号デコード」） | — |
| `POST api/can-codecs/register` `{network, file, format?, mode?}` または `{network, filename, text, format?, mode?}` | `network` へ YAML/DBC/JSON 信号コーデックを登録する: `{instance, codec_revision, codec, warnings}`（`409 codec-conflict`、`422 invalid-codec`、`413 too-large`、`503 codec-unavailable`） | — |
| `POST api/can-codecs/unregister` `{id}` / `{network}` / `{all: true}` | コーデック 1 件・バス単位・全件の登録解除: `{instance, codec_revision, removed_ids}` | — |
| `POST api/can-codecs/decode` `{kind: "raw" \| "j1939", ...}` | 選択した Raw CAN フレームまたは再構成 J1939 メッセージを該当バスの登録済みコーデックでデコードする（`codec_revision` を含む `CanCodecDecodeResponse`） | — |
| `POST api/can-codecs/decode-batch` `{items: [{kind: "raw" \| "j1939", ...}, ...], max_signals?: 1..64}` | 最大 2,000 件の Raw CAN フレーム／再構成 J1939 メッセージの行要約を入力順のまま単一 C ABI バッチで一括デコードする（`{codec_revision, items: [CanRowDecodeSummary \| null, ...]}`） | — |

- `api/app` のレスポンスは、サーバーのバージョン、`instance`（起動ごとに変わる）、root、`initial_file`、ランチャー（`usable`、`problems`、`version --json` の内容）、上限（`limits`）、および任意の `features`（サーバー機能の文字列配列。現在は `"sample-provenance-v1"` を含む）です。`limits` には `speed_min`、`speed_max`、`speed_default`（`speed` なしで始めた実行の速さ。`1`）、`step_ms_max`、変数の `watches`、`watch_variables`、`watch_period_ms_min`、`watch_period_ms_max`、`writes_per_request`、`write_at_ms_max`、`write_timeout_s`、ライブ CAN トレースの `can`（`max_frames`、`max_frames_per_network`、`max_bytes`、`ws_batch_frames`、`ws_period_ms_min`、`ws_period_ms_default`、`ws_period_ms_max`）などがあります。
- `api/configs` の各ファイルは、`path`（root からの相対で `/` 区切り）、`modified`、`size`、`simulation`（先頭に `vehicle_sil_simulation` があるか）を持ちます。一覧の全体に `truncated` があります。
- `api/check` の `check` は `check --json` の結果そのままです。照合が失敗しても 200 です。
- `api/write` は下の「ECU の変数」、`api/runs/<run_id>/can/exports` は下の「保存済み CAN ログの ASC エクスポート（`api/runs/<run_id>/can/exports`）」、`api/can-monitor` は下の「スタンドアロン外部 CAN モニター（`api/can-monitor`）」、`api/can-codecs*` は下の「ランタイム CAN／J1939 信号デコード（`api/can-codecs*`）」、`api/scenarios` と `scenario` は下の「シナリオ」、`api/recording` は下の「操作の記録（`api/recording`）」、`api/timeline` は下の「シナリオの実行の時間の軸（`api/timeline`）」、`api/dashboard` は下の「ダッシュボードのファイル」にあります。`api/dashboard` の `file` は `api/check` と同じ検査を通ります（`invalid-path`、`outside-root`、`not-a-configuration`、`file-not-found`）。
- サーバーが終了を始めたら、`api/prepare`、`api/run`、`api/check`、`api/describe`、`POST api/config`、`POST api/scenario`、`api/connections`、`api/time`、`api/write`、`POST api/runs/<run_id>/step-and-read`、`POST api/runs/<run_id>/peers/start`、`POST api/runs/<run_id>/peers/stop`、`POST api/runs/<run_id>/can/exports`、`POST api/can-monitor`、`POST api/can-codecs/*` は 503 `shutting-down` です。

### Vector XL 直結診断

認証を有効にして GUI サーバーを起動し、管理者が許可する診断器ごとに `--direct-xl PEER SIL DIRECT BRIDGE` を指定します。PEER は構成ルートからの相対パスで指定する保存済みの peer YAML です。実行体 3 個の相対パスはサーバー起動時のディレクトリが基準です。定義には追加引数なしの SIL 実行体を指定し、作業先には定義のあるディレクトリを使います。各定義の登録は 1 件、各 SIL 実行体の直結先は 1 個とし、ファイルは管理者が管理します。`--no-auth` とは併用できません。

1. `GET api/direct/candidates` は何も起動せずインスタンスと候補を返します。明示選択後、候補の `{instance, id, version}` を `POST api/direct/prepare` に送ります。ランチャーが定義、実行体、作業先を確認してから `--describe` を実行し、機器一覧と新しい版を返します。取消時は選択を破棄します。
2. `POST api/direct/start` は同じ 3 項目に機器 ID と準備時の版を使います。選択は一度限りです。最初の待機前に診断器とチャンネルを予約し、ファイルと機器を再確認して機器 4 値を直結実行体に渡します。外部プロセスとの共有表示と GUI 内の排他予約は異なります。起動確認前に CAN フレームが送られる場合があります。自動再送はしません。

```json
{
  "instance": "<instance from GET api/direct/candidates>",
  "id": "<channel id from POST api/direct/prepare>",
  "version": "<version from POST api/direct/prepare>"
}
```
3. `GET api/direct` は未回収の全対象を返します。通常の Run 停止では直結を維持します。全停止では、表示した Run の停止と `POST api/direct/stop-all` の `{instance, targets}` を独立に送ります。起動中、停止中、回収待ちも含め、全直結 ID を 1 回ずつ指定します。不一致、重複、処理中の一括要求は 409 で拒否し、新たに停止しません。各結果の request と release を個別に確認します。応答がなければ送達不明として再操作前に表示を更新します。回収確認までは予約を維持します。

### `disable` と `manual`

| 書いたもの | レスポンス |
|---|---|
| そのファイルの照合の結果にない participant 名 | 400 `unknown-participant` |
| 1 つの配列に同じ名前を 2 度 | 400 `invalid-field` |

- 同じ名前を `disable` と `manual` の両方に書いたものと、ファイルにない名前の `enable` は、ランチャーが断ります。照合の所見（`api/check`）か 422 `check-failed`（`api/run`）に出ます。

`manual` に書いた participant は、ランチャーに要求ファイルで渡り、ランチャーは起動せずに参加を待ちます（[docs/simulation-config.md](../../docs/ja/simulation-config.md) の「participant を自分で起動する」）。

- 設定ファイルの `manual: true` は、照合の結果の `participants[].manual` に出ます。
- 起動するコマンドは、その participant のイベント（`state` が `manual`）の `command`、`working_directory`、`command_line` で届き、要約の `participants` に残ります（例は `check-manual.json`、`ws-manual.json`）。
- registry がループバックのアドレスでない設定では、起動するときに設定する環境変数が、同じイベントの `environment`（`{"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}`）で届き、同じく残ります。サーバーは中身を見ずに通します。

### `speed` と `start_paused`

`speed`（`"max"`、数）と `start_paused`（`true`）は、選ぶときだけ書きます。選ばないときはフィールドを省きます。`null` は、どのフィールドでも断ります（400 `invalid-field`）。

- `speed` の数の範囲は `limits.speed_min` から `limits.speed_max` までです（ランチャーと同じ）。
- `speed` を省くと、実時間（`limits.speed_default`、`1`）で実行します。コマンドラインと Python から始める実行の既定は最速で、GUI の既定は実時間です。

### ネットワークを外につなぐ（`connect`、`time_policy`、`api/connections`）

`can` と `ethernet` のネットワークは、ランチャーのブリッジを通して実機のバスにつなげます（[docs/simulation-connect.md](../../docs/ja/simulation-connect.md)）。画面は 3 段で行います。

1. **一覧を取る**: `POST api/connections` `{"file": "simulation.yaml", "network": "ETH_EXT"}` は、ランチャーの `connections --json --network ETH_EXT` を走らせ、`{file, network, exit_code, connections}` を返します。`connections` はランチャーの JSON そのままです（docs/simulation-run.md の「`connections --json`」）。`networks[]` はこの OS の方式（backend）ごとに 1 つずつで、`list.targets[]` に `value`、`label`、`detail`、`usable`、`reason` があります。一覧は、利用者がそのネットワークを開いたときだけ頼みます。そのネットワークのブリッジだけが起動するので、SIL Kit だけを使うコンピューターに Npcap の確認は出ません。`network` は、そのファイルのネットワーク（照合の `networks[].name`）です。ネットワークはどの variant でも同じなので、variant なしで一覧を取ります。ファイルにない名前は、ランチャーの使い方の誤りを 400 `unknown-network` に読み替えます。メッセージにランチャーの文が入り、`detail` は `{network, findings}`（ランチャーの所見）です。一覧は照合と同じ順番を待ちます（`api/check` と同じく 503 `check-busy`）。例: `connections.json`。
2. **選ぶ**: Ethernet は `{"ETH_EXT": {"physical": "enp3s0", "virtual": "tap:vsil0"}}` のように `connect` を `api/check` と `api/run` に送ります。各項目は省略でき、`{"ETH_EXT": {}}` では SIL Kit 内だけで通信します。一覧で使用可能な `value` を指定します。Linux では物理 NIC に `packet`、仮想 NIC に `tap` の一覧を使います。Windows ではどちらも `npcap` の一覧を使い、両方を指定するときは異なるアダプターを選びます。CAN セレクター、従来の Ethernet の `tap:` 指定、`"none"` など、文字列の指定も引き続き使えます。
3. **照合して始める**: 照合は、各ネットワークのつなぎ先（`networks[].outside`）と、実行が実時間を守るか（`time_lock`）を返します。仮想 NIC を指定した場合、照合、状態、結果に `virtual_target` が入ります。仮想 NIC だけの場合、`target` は `"none"` です。`time_policy`（たとえば `"free"`）はその固定を外します。ネットワークはつながったままで、照合に注記 `outside-not-real-time` が出ます。方針が何を意味するか、一時停止、ステップ、速さの変更を受けるか（要約の `allowed`）は、ランチャーが決めます。サーバーは `connect` と `time_policy` を要求ファイルで渡すだけで、時間の規則を持ちません。例: `check-connect.json`、`run-connect.json`。

**守り（`target-not-listed`）**: ファイルにあるネットワークの `"none"` 以外の先は、そのファイルのそのネットワークの直近の一覧に、ちょうど同じ文字列で `usable: true` として載っていて、その一覧の後にファイルが変わっていないときだけ渡します。`api/check` は照合の後に照合と同じ順番の中で、`api/run` はランチャーを起こす直前に照らします。そうでなければ 400 `target-not-listed`（`detail` は `{network, target}`。メッセージに一覧の使える値の先頭を挙げます）で、何も始めません。ネットワークの一覧を取り直し、そこから選びます。こうして、ブラウザーからの値は、ランチャーがこのコンピューターで一覧に載せたときだけ、ブリッジのデバイスに届きます。照らすのは文字列そのものです。ランチャーは `packet:enp3s0` と `enp3s0` を同じ先として受けますが、ここでは一覧の `enp3s0` と別のものなので、一覧の `value` のとおりに書きます。あるネットワークの新しい一覧を頼むと、前の一覧はその場でなくなり、答えのなかった一覧（502、504、サーバーの終わり）は一覧を残しません。例: `error-target-not-listed.json`。照合の結果が現在の保存済み構成に対応している場合、`api/check` は `detail.check` にその結果を入れます。クライアントはその結果からネットワークの種類を更新できます。要求は拒否されているため、照合や実行を改めて行うときは現在の選択が検証されます。

- `connect` にあってファイルにないネットワークは、何もつなぎません。サーバーはランチャーに任せ、ランチャーは台の要求ファイルのときと同じく、注記 `connect-network-unused` を出して外します（コマンドラインの `--connect` では、そのようなネットワークは誤りです）。run の check から起動までの間にファイルが変わったときは、そのネットワークがファイルに足されているかもしれないので、何かをつなぐ run を `target-not-listed` で断ります。

- サーバーは実行時の NIC 選択を `session.intent.connect` に保持します。クライアントは現在の一覧で検証したうえで、この選択をリセットに使えます。
- ランチャーの `outside` イベントと、`state` イベントの `outside[]` は、そのまま渡します。

### 照合と開始（`api/check`、`api/run`）

任意の整数 `stop_at_ms`（1〜10^12）は仮想時間の停止時刻を指定します。任意の整数 `late_tolerance_ms`（0〜10^12）は実時間ペーシングの遅延許容を指定します。どちらも照合と開始の両方で使えます。照合は Describe の後に確定した `time_step_ms` を返します。任意の文字列 `after_scenario`（`"stop"` または `"pause"`、省略時は `"stop"`）は、シナリオが通った後に実行を停止するか、シナリオ終了仮想時刻で一時停止して手動操作へ引き継ぐかを指定します。`"pause"` には `scenario` の指定と `stop_at_ms` の省略が必要です（反する場合は 400 `invalid-field`）。任意の空でない文字列 `case` は複数ケースのシナリオから実行するケースを選びます。複数ケースのシナリオを `case` なしで照合した場合も、`POST api/check` は `participants`、`networks`、`hot_eligibility`、`scenario`（`case: null`、`cases`、`params`、`param_meta`、`missing_params`）を保持したまま `check.result: "usage"` で HTTP 200 を返します。

- **開始**: 同時に送られた `api/run` は、1 つだけが始めます。ほかは、実行が始まりかけている間は 409 `starting`、動いている（または停止中の）間は 409 `already-running` です。GUI 専用の任意フィールド `if_current: {"instance": <文字列>, "run_id": <文字列または null>}`（このサーバーにまだ 1 件も実行が登録されていない間のみ `run_id: null`、登録後は終了済みを含め直近登録の `run_id`。`if_current: null` や不正な形は 400 `invalid-field`）を指定すると、開始枠を獲得するのと同一の同期区間で検証し、`if_current.instance` または `if_current.run_id` が一致しない場合はランチャーを起動せずに 409 `session-changed` で拒否します（一致した実行が稼働中・停止中なら 409 `already-running`、同じ前提で別の開始が進行中なら 409 `starting`）。`if_current` は `api/run` のみが受け付け（`api/check` は 400 `invalid-field` で拒否）、ランチャーの要求ファイル、`session.intent`、およびランチャー起動引数には一切混入しません。レスポンスは `{instance, run_id}` で、新しい実行の要約は WebSocket ストリームの `session` として届きます。**WebSocket との到達順**: サーバーは `POST api/run` の HTTP レスポンスを返す*前*に、最初の `session`、`variables`、および開始前に溜まったイベントを WebSocket へ配信します。外部の HTTP+WS クライアントは、`POST api/run` が返る前に新しい実行のイベント（速く終わった実行では `state: "ended"` の `session` も含む）が届く前提で扱ってください（[examples/gui_client/run.mjs](../../examples/gui_client/run.mjs)、[examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs)）。
- `api/run` 専用の任意の真偽値で初期パラメータを保護します。`requires_step0: true` は別途初期値を書き込む宣言です。`reset_from_current: true` は登録済みの対象を `if_current` に指定します。競合判定後、初期値を宣言済みか送信した可能性があれば 409 `reset-parameters-unavailable` で再実行を拒否します。同じ実行中の定義変更で書込み先の累計が変数数の上限を超えた場合も再実行を拒否します。通常起動には影響しません。両項目は Launcher の要求とセッションの起動条件から除外します。
- **初回単一 peer 起動（`peer`、`initial_inputs`）**: `POST api/run` は任意の `peer`（空でない 1 行 UTF-8 の participant 名、256 バイト以内）と任意の `initial_inputs`（変数名から `bool`、符号付き 64 ビット `int`、または有限 `float` へのマップ。`peer` 必須、未指定時は 400 `invalid-field`）を受け付けます。両項目は `api/run` 専用であり（`api/check` では 400 `invalid-field` で拒否）、ランチャーの要求ファイルおよび `session.intent` には入れず、`ServeRuntime` が常駐 `serve` の `run` コマンドへ渡します。`session.intent` は `peer` や `initial_inputs` を保持しないため、その実行に対する後続の `reset_from_current: true` は一括起動へ変質させず 409 `reset-parameters-unavailable` で拒否します（明示的な新規起動を行ってください）。構成が常駐ランチャーを使えず単発 `serve --once` へフォールバックする必要がある場合は、409 `launcher-unsupported`（`detail.mutated: false`）で拒否します。
- **照合のあとの開始**: `api/run` は、`disable`/`manual` の participant 名を保存済み構成と照合したうえで、起動時にランチャー自身の単一の `check` を実行します。照合が通らなければ（`result` が `passed` でなければ）実行は進まず、422 `check-failed` を返します。トップレベルの `message` には先頭のエラー（または警告）所見の要約（`file:line: message (+N more)`）が入り、`detail` は `{result, findings}` で、`result` は照合の `result`（`failed`、`unreadable`、`usage`）、`findings` は同じリクエストで `api/check` が返す `findings`（同じオブジェクト）です。警告や注記があるだけで通る照合は、実行を始めます。所見を直してから、もう一度 `api/run` を送ります。セッションを有効にする前に断るので、止めるものはありません。例: `error-check-failed.json`。
- **意図と要求ファイル**: 本文は、`file`（このサーバーのフィールド。root からの相対の構成ファイル）と、ランチャーの要求ファイル（`schema/run-request.schema.json`。[docs/simulation-run.md](../../docs/ja/simulation-run.md#要求ファイル--request) の「要求ファイル（`--request`）」）のキーです。名前と値の形は同じです。`variant`（文字列）、`params`（パラメーター名から文字列、数、真偽への object）、`scenario`、`disable`、`enable`、`manual`（participant 名の配列）、`strict`（真偽）、`connect`（ネットワーク名から先への object）と `time_policy`（文字列）（上の「ネットワークを外につなぐ」）、`speed` と `start_paused`（`api/check` でも。ランチャーの照合が、時間とシナリオの規則に使います）です。`vehicle_sil_run_request` は `1` なら、`$schema` は文字列なら送れます（後者は捨てます）。キーの名前と値の形は要求ファイルと同じで、`file` が加わります。`scenario` は `api/scenarios` の一覧の名前で、構成ファイルのディレクトリからのパスではありません。サーバーは、各値の形（本文は 64 KiB まで。`api/check` は 6 MiB + 64 KiB まで）、パス（`file`、`api/scenarios` の一覧と照らす `scenario`）だけを調べ、意図を自分の要求ファイル（この利用者だけが読める。照合か実行が終わったら消す）に書いて、ランチャーに `--request <そのファイル>` を渡します。値がそのファイルで何を意味するか（その variant があるか、`disable` と `manual` を併せてよいか、シナリオにその `params` があるか）は、ランチャーが言います。所見（`api/check`）か 422 `check-failed`（`api/run`）に出ます。要求ファイルについての所見は、そのファイルを「the request」と呼びます（一時ファイルは、読むときにはもうありません）。`scenario` のない `params` は断りません。どの要求ファイルでも、ランチャーは `params` をシナリオを動かすときだけ使い、それ以外では無視します。`disable` と `manual` に使える名前は、その variant の照合の結果のものです。
- **選ばないことは、キーを書かないこと。** `null` は断ります（400 `invalid-field`）。実行をする側のキー（`control`、`timeline`、`log_dir` など）は知らないフィールドです（400 `invalid-field`）。サーバーが決めます。送る `scenario` は、`api/scenarios` が返す `path`（root からの相対）です。サーバーは、要求ファイルが読む基準である構成ファイルのディレクトリからの相対に直して書きます。`request` の feature がないランチャーは使えません（`api/app` の `launcher.problems` に出ます）。
- **照合**: 同時の `api/check` は拒否せず、順に 1 つずつ実行します。待っているリクエストが多すぎるか、待ちが照合の時間の上限（`api/app` の `limits.check_timeout_s`）を過ぎたら 503 `check-busy` です。`api/run` はメタデータをランチャー（対応していれば `check --file-only --json` または常駐ランチャーの `prepare`）で検証したうえで、開始したランチャー実行内の単一チェックに `limits.check_timeout_s` を適用します。

### 構成ファイルの文（`api/config`、`api/check` の `text`、`api/describe`）

構成ファイルを編集し、保存する前に照合する画面のためのものです。

- **読む**: `GET api/config?file=<configuration file>` は `{file, text, stamp}` を返します。`text` はファイルのバイト列を UTF-8 として読んだそのままです。BOM は先頭に残り、改行（CRLF、改行のない最後の行）も変えません。`stamp` は変更検出用の小文字 16 進数 64 桁の印です。直接記述のみの車両ファイルではそのバイト列の SHA-256 になり、`peer` 定義を参照するファイルでは参照先の Peer ファイルを含めた印になります。クライアントは返された `stamp` をそのまま `POST api/config` に渡して使用します。`file` は `api/check` と同じ検査を通り、さらに `api/configs` が言う構成ファイルでなければなりません。`.` で始まる部分のあるパス（リンクをたどった先も）と、先頭の 4096 バイトに `vehicle_sil_simulation` のないファイル（UTF-16 のファイルを含む）は 400 `not-a-configuration` で、根の下のほかの YAML のファイルを画面のために読むことはありません。1 MiB を超えるファイルは 413 `config-too-large`、UTF-8 の文でないファイル（NUL のバイト、UTF-8 でないバイト列）と読めないファイルは 422 `config-unreadable` です。例: `config.json`。
- **文を照合する**: `text`（文字列）のある `api/check` は、その文を `file` の中身として照合します。文の中の相対パスは `file` のディレクトリから、所見は `file` の名前で出ます。`file` は、`api/config` と同じく、root の下にある構成ファイルです。`text` があるとき、本文が受けるのは `file`、`variant`、`strict`（と `$schema`、`vehicle_sil_run_request`）だけです。ほかのフィールドは 400 `invalid-field` です。文の照合は構成を照合するもので、実行の選択を照合するものではないからです。レスポンスの形は `text` がないときと同じです（`disable` と `manual` は `[]`、`scenario` は `null`）。`text` は UTF-8 で 1 MiB までです（413 `text-too-large`）。例: `check-text.json`。
- **プロセスは起動しない**: ランチャーは `--text-from-stdin` と `--descriptions` で文を照合します（[docs/simulation-check.md](../../docs/ja/simulation-check.md#保存した説明--write-descriptions--descriptions) の「保存した説明」）。各 participant の `--describe` の出力は、サーバーが保存したファイルの照合から取っておいた説明から取ります。participant の `command` と実行ファイルがそのときのままなら使い、そうでない participant は `not_described` です。サーバーは説明を `file` と `variant` ごとに自分の一時ディレクトリに持ちます（終わるときに消します。どのレスポンスにも名前は出ません）。説明がないとき、または説明を作った後に保存したファイルが変わったときは、先に保存したファイルを（その `variant` だけで）照合します。この照合は、実行の画面の照合と同じく、各実行ファイルを `--describe` で起動します。2 つの照合は、照合の順番の 1 回分で行います。その照合がファイルやその variant を読めないとき（`unreadable`、`usage`。文にだけある variant など）と、エラーで終わったとき（`check-timeout`、`launcher-output`、`launcher-start`）は、説明なしで文を照合し、ファイルが変わるか `api/describe` が頼むまで、文のために保存したファイルを照合し直しません（何が起きたかは `api/describe` の答えで分かります）。保存した説明のない participant は `not_described` で、全員がそうでも照合は `passed` のままです。どれを比べなかったかは `participants[].status` で分かり、`api/describe` で説明を取り直します（文にだけある participant は、先にファイルを保存します）。
- **説明を取り直す**: `POST api/describe {file, variant}`（`file` は `api/config` と同じ）は保存したファイルを照合し、説明を保存し直します（実行ファイルを作り直した後など）。レスポンスは、その照合の `{file, variant, exit_code, check}` です（`variant` は、指定がなければ `null`）。例: `describe.json`。
- **サーバーが保存したファイルについて覚えること**: `disable` と `manual` に使える名前と、`api/connections` の一覧は、保存したファイルのものです。文の照合は、これらを使わず、変えません。`text` のない `api/check` は、変更のない実行ファイルに対して保存した説明キャッシュを再利用・保存し（実行ファイルが変わっていれば通常の `--describe` へフォールバックし、`connect` 指定時は `--descriptions` をバイパスします）、`api/run` は説明を保存しません。
- どちらも、`api/check` と同じ照合の順番を通ります（`check-busy`、`check-timeout`）。

### 文を保存する（`POST api/config`）

`POST api/config {file, text, stamp}` は、`text` を `file` の中身として書きます。編集を保存してよいかは、ランチャーの決まりです。サーバーは、保存したファイルを相手に `check --compare-commands` で文を照合させ（[docs/simulation-check.md](../../docs/ja/simulation-check.md#実行されるコマンドを比べる--compare-commands) の「実行されるコマンドを比べる」）、その照合の `commands` と `result` だけを読みます。サーバー自身は YAML を比べません。既定で保存するのは、`commands` が `"same"` の編集だけです。ネットワーク、ネットワークの写像、`external` など、ランチャーが比べないキーの編集です。サーバーの選択肢で変わります。`--no-save` では何も保存しません。`--allow-command-changes` では、実行されるコマンドを変える編集と新しいファイルも保存します（そのとき、トークンを持つ者は、サーバーを動かすユーザーとして任意のコマンドを実行できます。[docs/gui.md](../../docs/ja/gui.md#セキュリティ) の「セキュリティ」）。どれが効いているかは `allowed.save` が言います（下の「サーバーが受け付けること（`allowed`）」）。

本文のフィールドはこの 3 つだけです（ほかのフィールドは 400 `invalid-field`）。`text` は UTF-8 で 1 MiB まで（413 `text-too-large`。本文は `api/check` と同じ大きさまで）。`stamp` は `GET api/config` がそのファイルに返した `stamp`、新しいファイルなら `null` です。サーバーは次の順に調べ、最初に断るところで止まります。

1. `--no-save` なら 403 `save-disabled`。
2. 場所。`stamp` があれば、`file` は、`api/config` と同じく、いまある構成ファイルです（400 `not-a-configuration`、404 `file-not-found` など）。`stamp` が `null` で `--allow-command-changes` がなければ、403 `commands-changed` です（新しいファイルには比べる保存したファイルがない）。`--allow-command-changes` のとき、新しいファイルは `.yaml` か `.yml` で終わり、そのディレクトリーがあること（404 `file-not-found`）。すでにあるファイルは 409 `config-changed` です。いまあるファイルも新しいファイルも、`api/configs` が構成ファイルを一覧に出す所にあること。リンクをたどった後も root の下（400 `outside-root`）、リンクのディレクトリーを通らない（ファイルがリンクなのはよい）、`.` で始まる部分がない、root から 6 階層以内、送った名前でもリンクをたどった後でも、ダッシュボードのファイル（`*.dashboard.yaml`）でも `scenarios` という名前のディレクトリーの中でもない（400 `not-a-configuration`）。`text` は NUL を含まず、先頭の 4096 バイトに `vehicle_sil_simulation` があること（422 `config-unreadable`）。サーバーが書くのは、`api/configs` が一覧に出し、`api/config` が読み直せる構成ファイルだけです。
3. 印。ファイルのいまの印（参照先の Peer ファイルがあればそれを含む）が `stamp` と違えば 409 `config-changed`。読み直し、その文に編集をし直して、新しい印で保存します。
4. ランチャーが、文を `file` の中身として、`--text-from-stdin` と保存した説明で（プロセスは起動しません）、`--compare-commands <file>` つきで（新しいファイルではなし）照合します。文が `variants:` を持つとき（variant なしの最初の照合が `result` `usage` と空でない `variants` 一覧を返すとき）は、ランチャーが返したすべての variant を順に照合し、それぞれに同じ判定を行います。`result` が `unreadable` か `usage` の文は、選択肢によらず 422 `config-unreadable` です。`--allow-command-changes` がなければ、`"same"` でない `commands`（`"changed"`、`"not_compared"`、`null`）は 403 `commands-changed` です。比べられないものは保存しません。メッセージにランチャーの所見（`commands-changed`、`commands-not-compared`）が入り、`detail` はその照合の `{result, commands, findings}` です。文のほかの所の誤り（`result` が `failed`）では、保存は止まりません。
5. ファイルをもう一度解き（シンボリックリンクがいまは別のファイルを指すなら 409 `config-changed`。手順 4 のランチャーは、その解いたファイルと比べます）、もう一度印を比べてから、文をそのまま UTF-8 のバイト列で（BOM、CRLF、改行のない最後の行は送られたまま）同じディレクトリーの新しいファイル（名前は `.vehicle-sil-gui-save-` で始まり、一覧に出ない）に書き、それを `file` の場所に置き換えます。いまあるファイルはモードを保ちます。シンボリックリンクは同じファイルを指したままで、そのファイルが新しい中身になります。置き換えられないファイル（Windows でほかのプログラムが開いている、このユーザーには読み取り専用、ディレクトリーに書けない）は 409 `config-busy` で、新しいファイルは消します。新しいファイルは、手順 2 の後にほかのプログラムが作ったファイルを置き換えません（409 `config-changed`）。ハードリンクで置き、ハードリンクのないファイルシステムでは、先に空のファイルを作り、あればそこで失敗します。POSIX では、置き換えの後にディレクトリーを同期します。

レスポンスは `{file, stamp}` で、保存した中身の印です。保存は照合の順番を 1 回使います（照合と同じく 503 `check-busy`）。サーバーが古い中身について覚えたものは捨てます。説明は次の文の照合の前に取り直すので、保存したファイルの実行ファイルがそのとき説明を出します（`--allow-command-changes` では、新しいコマンドがそこで `--describe` つきで動きます）。`connect` には `api/connections` の一覧を取り直します。2 回目の印の比べは、照合と置き換えの間にほかのプログラムがファイルを変えられる時間を狭めますが、なくしはしません。例: `save-config.json`、`error-commands-changed.json`。

### 実行の対象指定（`instance` と `run_id`）

`instance` は `GET api/app`、`GET api/session`、`POST api/run`、または WebSocket の `hello` から取得し、`run_id` は `POST api/run`、`GET api/session`（`session.id`）、または WebSocket の `hello` / `session` / `event` から取得します。実行に対する 3 つの POST エンドポイントは、いずれも同じ規則で両方を必須とします。

| エンドポイント | `run_id` と `instance` の規則 | 不一致のとき |
|---|---|---|
| `POST api/stop-session` | `run_id` と `instance` の**両方必須**（どちらかが欠けるか空なら `400 invalid-field`） | `409 session-changed`（何も止めない） |
| `POST api/time` | `run_id` と `instance` の**両方必須**（どちらかが欠けるか空なら `400 invalid-field`） | `409 session-changed`（何も送らない） |
| `POST api/write` | `run_id` と `instance` の**両方必須**（どちらかが欠けるか空なら `400 invalid-field`） | `409 session-changed`（何も書かない） |

### 停止（`api/stop-session`）

GUI Client は `api/session` と `api/run` の成功応答に `instance` を必要とします。応答にない場合は操作を中断し、同じリリースの GUI サーバーを使うよう案内します。開始要求はサーバーに届いている場合があるため、再試行の前に現在の実行を確認してください。

実行を止めるには、`POST api/stop-session` に `{"run_id": <文字列>, "instance": <サーバーの識別子>, "force": <真偽>}` を送ります（`force` は任意で、省略は `false`）。`instance` は `api/run`、`api/session` の応答か WebSocket の `hello` にある識別子です。`instance` と `run_id` を原子的に照合し、一致しないか別の実行が動いている・始まりかけているときは 409 `session-changed` を返して何もしません。`run_id`、`instance`、`force` 以外の欄（または null）は、ほかの口と同じく 400 `invalid-field` で断り、何も止めません。

| `force` | すること | すでに頼んであるとき |
|---|---|---|
| `false` | 順に止める（ランチャーの標準入力に `{"command":"stop"}`） | 何もしない |
| `true` | 待たずに止める（まだ頼んでいなければ `stop` を 2 回、頼んであればもう 1 回） | 何もしない |

- 対象の実行がすでに終わっているときは 409 にせず、`{instance, run_id}` を返します（何度呼んでも同じ結果）。
- GUI Client は把握している `run_id` と `instance` を付けて `api/stop-session` を送り、開始中の停止要求は開始の応答で実行が特定されるまで保持します。開始の応答を失った場合や対象が不明な場合は停止を送れなかったことを報告します。現在の実行を確認してから再度操作してください。
- 止めた経過は、要約の `stop` と、ランチャーの `command` / `phase` のイベントで見えます。
- 標準入力を読まないランチャーは、これでは止まりません（サーバーを止めると、シグナルで止めます）。

### 時間のコマンド（`api/time`）

機械可読の契約定義: `openapi.yaml`（OpenAPI 3.1.0。すべての `/api/*` HTTP 操作を収録します。例: `run_id` と `instance` を必須とする `POST /api/time`、`TimeCommandAck`、`POST /api/can-monitor`、`/api/runs/{run_id}/can/{summary,frames,buckets,latest}`、`ErrorResponse`）と `schemas/ws-command-event.schema.json`（非同期に届く WebSocket の `command` イベント）、あわせて `schemas/ws-server.schema.json`、`schemas/ws-client.schema.json`、`schemas/cli-json.schema.json`。これらすべてのスキーマは `gui/server/src/vehicle_sil_gui/contracts/` と `server.route_specs()` からサーバーを起動せずにオフラインで `build/gui-protocol/` へ生成され（`uv run python -m vehicle_sil_gui.openapi --write` / `--check`、または `--stdout [TARGET]`）、ビルド済みツールアーカイブの `protocol/` にも同梱されます。

本文は次のいずれかのコマンドに、必須の `instance` と `run_id`、および下の任意の `id` を合わせたものです。

| 本文 | 値の範囲 |
|---|---|
| `{"command": "pause"}` | |
| `{"command": "resume"}` | |
| `{"command": "step", "ms": <integer>, "if_time_epoch"?: <整数>}` | `ms`: 1 から `limits.step_ms_max`、任意 `if_time_epoch`: 0 以上の `int64`（`0` から `2^63 - 1`、すなわち `9223372036854775807`）。省略すると検査しない（負値と `null` は GUI サーバーが HTTP 400 `invalid-field` で拒否し、`2^63 - 1` を超える整数はランチャーへ転送されてランチャーが `invalid-argument` で拒否） |
| `{"command": "run_until", "at_ms": <整数>, "if_time_epoch"?: <整数>}` | `at_ms`: 0 から `limits.step_ms_max`、任意 `if_time_epoch`: 0 以上の `int64`（`0` から `2^63 - 1`、すなわち `9223372036854775807`）。省略すると検査しない（負値と `null` は GUI サーバーが HTTP 400 `invalid-field` で拒否し、`2^63 - 1` を超える整数はランチャーへ転送されてランチャーが `invalid-argument` で拒否） |
| `{"command": "speed", "value": <"max" or a number>}` | `speed` と同じ範囲 |

どの本体にも `"id"`（0 から 2^53 までの整数）、任意の `"wait"`（`true` / `false`、既定 `false`、`null` 不可）、および `"wait_timeout_ms"`（1..60000 ms、既定 5000 ms、`null` 不可、`wait: true` 必須）を付けられます。`wait` 省略時または `false` のときは従来どおりクライアントの `id` をそのままランチャーへ渡し、ランチャーの判断を待たずに `{run_id, command}` を返します。`wait: true` のときは、サーバーが `StepCoordinator` と共有する単調増加の内部ワイヤ `id` を採番して（複数タブが同じ `id` を送ったり省略したりしても衝突しません）標準入力書き込み前にワンショット待機を登録し、時間を進めるコマンド（`step` / `run_until` / `resume`）の変数 `unsettle` もランチャー受理時のみ行い、HTTP 200 `{run_id, command, decision}`（`decision`: `{accepted, command, id, seq, reason, message, ms?, at_ms?, time_epoch?}`）を返します。ランチャー側拒否（`epoch-mismatch`、`future-pause`、`not-paused`、`not-running`、`not-set-up` 等）は HTTP 200 の `decision.accepted: false` として返ります。送信後の成否不明エラー（`504 command-timeout`、`503 shutting-down`、送信後の入力閉鎖・実行終了による `409 not-running`）には `detail: {mutated: true, id, command, reason}` が付き、送信前拒否（`409 step-in-progress` や `wait: true` の送信前 `409 session-changed` / `not-running`）には `detail.mutated: false` が付きます。不正な型・範囲・`null` は 400 `invalid-field` です（ただし `2^63 - 1` を超える整数の `if_time_epoch` は GUI サーバーの HTTP 検証を通過してランチャーへ転送され、ランチャーが `invalid-argument` で拒否します）。

**`instance` と `run_id` は両方必須です**（`api/run`、`api/session`、または WebSocket の `hello` で得た空でない文字列）。サーバーはランチャーへ書く直前に両方をまとめて照合し、一致しない場合、実行がない場合、次の実行を開始中の場合は 409 `session-changed` を返します。2 つの値はランチャーへのコマンドや応答の `command` に含めません。欠落・空文字・`null`・未知のフィールドは 400 `invalid-field` になります。

`wait` を省略するか `false` にした場合、**HTTP 200 はサーバーがランチャーの標準入力にコマンドを 1 行で書き込んだことだけを示します。** 以下はこの場合の説明です。

- 受け付けたかどうかと理由は、WebSocket の `event` メッセージ（`event: "command"`。`accepted`、`message`、`reason`（`accepted: true` のときは常に `null`）、`id`、実行ウィンドウ外でのランチャー側拒否時に付く `asked_run`、受け付けた `step` の `ms` と `at_ms`、受け付けた `run_until` の `at_ms`）として非同期に届きます。コマンドが反映されたことは `time` と `state` のイベントで届きます。
- **セットアップ完了前の区間**: `POST api/run` が 200 を返した直後は、`launcher_state` が `null` かセットアップ中（`allowed.<cmd>.ok === false`、`reason: "not-set-up"`）のことがあります。`launcher_state.allowed.<cmd>.reason` が `"not-running"` の場合（このときは HTTP 409 `not-running` を即時返却）を除き、`POST api/time` は HTTP 200 を返し、ランチャーがセットアップ完了までコマンドを待機させたうえで `command` イベントを返します。外部クライアントは `launcher_state.allowed.<cmd>.ok === true`（または `phase === "running"` / `holding === true`）を待ってから送るか、非同期の `command` 拒否を扱ってください。
- **応答待ちの終了と `last_command` の注意**: HTTP 200 の直後に実行が終わった（`session.state === "ended"` または `!session.launcher.running`）場合、ランチャーが `result` の後に終了して `command` イベントが出ないことがあります。`event.id` で応答を待つクライアントは、実行終了やタイムアウトでも待ちを打ち切ってください（[examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs)）。また、`session.last_command` は最後の 1 件しか保持せず同時コマンドで上書きされるため、正確な対応づけには `id` で照合する WebSocket の `command` イベントを使ってください。
- 対象の照合が通った場合に、ランチャーがコマンドを受け取れなければ 409 `not-running` です。実行の終了や開始中、ランチャーの入力が閉じた場合、最後の `state` が `not-running` の場合が該当します。`allowed` にあるほかの理由はすでに変わっていることがあるため、ランチャーがコマンドに答えます。
- ランチャーが入力を読まないままのときも、リクエストは長くて約 2 秒で返ります（コマンドはランチャーの入力に残ります）。
- コマンドの意味（一時停止はステップの境目で反映される、ステップ実行は一時停止の間だけ、など）はランチャーのルールです（[docs/simulation-events.md](../../docs/ja/simulation-events.md) の「標準入力のコマンド」）。

### 走行中の診断器の追加

実行中の純 SIL で「診断器の追加可否を確認」を押します。対応するランチャーのときだけ、設定ルート内の定義が表示されます。信頼する定義を選択し、SHA-256 を確認してください。定義の確認では実行体を --describe で起動します。参加やバスの予約は行いません。各ポートの仮想 CAN を明示して追加します。候補が 1 つでも選択が必要です。停止は表示した接続 ID と世代に限ります。同じ実行で再追加するには保存版を選択し、もう一度バスを指定します。元ファイルを編集・削除しても保存版を使用します。実行体と作業先は毎回照合します。

### 個別 peer の起動と停止（`api/runs/<run_id>/peers/start`、`api/runs/<run_id>/peers/stop`）

稼働中の実行の Control Server が `PingReply.features` に `peer-control-v1` を広告している場合、実行全体を終了せずに個別の participant を起動・再起動・停止できます。どちらのエンドポイントも本文の `instance` とパスの `run_id` が現在の稼働中実行と一致することを要求し（不一致は `409 session-changed`、`404 not-found`、または `409 not-running`、`detail.mutated: false`）、`variables.state == "ready"` を前提とし、引き継ぎ前のシナリオ実行中（`409 scenario-running`。全体の `POST api/stop-session` は引き続き利用可能）および `step-and-read` 実行中（`409 step-in-progress`）は拒否します。`peer-control-v1` 非対応のランチャーに対しては `409 launcher-unsupported`（`detail.mutated: false`）を返します。いずれも自動再送を行わず、`variables.peers`・`kept_inputs`・`Recording` を投機的に書き換えません。

- **起動・再起動（`POST api/runs/<run_id>/peers/start`）**: 本文 `{instance, peer, keep_inputs?, reset_inputs?, initial_inputs?, timeout_ms?}`（`timeout_ms` は `1..120000`、省略専用）。成功時は HTTP 200 `{instance, run_id, peer, connection_id, incarnation}` を返します。
  - **初期入力の解決（`StartPeer` 前に 1 回だけ評価）**: `reset_inputs` と `initial_inputs`、または `reset_inputs` と明示リスト `keep_inputs` の間でキーが重複する場合は `400 invalid-field` で拒否します。空マップ `{}` から始め、`keep_inputs` が `"all"` のときは当該 `peer` の保持済み GUI 入力（`kept_inputs`）から `reset_inputs` を除いて取り込み、変数名リストのときは保持済みの該当キーだけを取り込み、最後に明示 `initial_inputs` を上書きします。文字列の enum 名はライブの `variables.peers[peer]` の enum メタデータに一意に一致する場合のみ数値へ変換し、一致しない場合は `400 invalid-field` で拒否します。数値・真偽値スカラーは C++ `StartPeer` へそのまま渡して検証を委ねます。
  - **遅延 Start の共通受理順**: 停止状態の世代 ID や Start 専用前提条件、タブ間ロックは設けず、Control Server の共通受理順に従います。稼働中 peer なら `409 already-active`、別操作が進行中なら `409 peer-op-busy`（`RESOURCE_EXHAUSTED` 時は `503 peer-op-busy`）、停止済みならそのまま再起動します。
- **停止（`POST api/runs/<run_id>/peers/stop`）**: 本文 `{instance, target: {peer, incarnation, connection_id}, timeout_ms?}`（`connection_id >= 1`、`timeout_ms` は `1..120000`、省略専用）。成功時は HTTP 200 `{instance, run_id, peer, connection_id, incarnation, forced}` を返します。
  - **対象固定と古い Stop の拒否**: 指定された `(peer, incarnation, connection_id)` の世代だけを停止対象とします。再起動後の稼働中別世代に対する古い世代や不一致対象は `409 connection-mismatch`（`detail.mutated: false`）、既に停止済みで非稼働の管理対象 ECU は `409 unknown-participant`（`detail.mutated: false`）、受付時点で終了済みまたは SIL Kit 上で `Running` でない追跡中の子プロセスは `409 target-not-running`（`detail.mutated: false`）で拒否します。いずれも `kept_inputs` や `Recording` は変更しません。
- **エラー写像と成否不明応答**: Control Server の gRPC エラーは末尾メタデータ `vehicle-sil-reason` をそのまま保持します（`PERMISSION_DENIED` -> `403` 例 `admin-required`、`INVALID_ARGUMENT` -> `400 invalid-field`、`FAILED_PRECONDITION` -> `409` で `handed-over`・`peer-start-failed`・`peer-start-reap-unconfirmed`・`peer-stop-failed`・`peer-stop-rejected` は `detail.mutated: true`、その他の事前拒否 `already-active`・`peer-op-busy`・`connection-mismatch`・`target-not-running`・`unknown-participant`・`revalidation-failed`・`scenario-running` 等は `detail.mutated: false`）。送信後の `DEADLINE_EXCEEDED`（`504 peer-start-timeout` / `peer-stop-timeout`）、`CANCELLED`（`409 peer-start-cancelled` / `peer-stop-cancelled`）、および通信障害（`502 peer-start-failed` / `peer-stop-failed`）は `detail.mutated: true` を返し、自動再送しません。

## エラーの `code`

画面が見るコードです。名前は変えません（追加することはあります）。

| HTTP | `code` | いつ |
|---|---|---|
| 400 | `invalid-json` | 本文が有効な JSON のオブジェクトでない、または同一 JSON オブジェクト内に重複キーがある |
| 400 | `invalid-field` | フィールドの型か範囲が違う、または `api/check` か `api/run` の本文に、そのリクエストが受けないフィールドがある（対象は表の下） |
| 400 | `invalid-path` | `file` が root からの相対パスの文字列でない（空、長すぎる、`\`、NUL、`:`、対のないサロゲート） |
| 400 | `outside-root` | 絶対パス、`..`、root の外へのシンボリックリンク |
| 400 | `not-a-configuration` | `.yaml` / `.yml` の通常のファイルでない。`api/config`、`api/check` の `text`、`api/describe` では、`.` で始まる部分のあるパスと、先頭の 4096 バイトに `vehicle_sil_simulation` のないファイルも |
| 400 | `unknown-participant` | `disable` か `manual` の名前が照合の結果にない |
| 400 | `unknown-network` | `api/connections`: ファイルにそのネットワークがない（ランチャーの使い方の誤り。`detail` に `{network, findings}`） |
| 400 | `target-not-listed` | ファイルにあるネットワークの `connect` の先（`none` 以外）が、そのファイルのそのネットワークの直近の一覧で使えるものでない、またはその後にファイルが変わった（`detail` に `{network, target}`。上の「ネットワークを外につなぐ」）。例: `error-target-not-listed.json` |
| 400 | `scenario-not-listed` | `scenario` が、`api/scenarios` がその設定ファイルに挙げるシナリオでない（`scenarios` がない、リンク、ほかの場所のファイル） |
| 400 | `unsupported` | ランチャーが持たない機能を使った（対象は表の下） |
| 400 | `unknown-variable` | `api/write`: その participant か変数が、実行の変数の一覧にない（`detail` に `{peer, name}`） |
| 400 | `not-writable` | `api/write`: 出力の変数（`detail` に `{peer, name}`） |
| 400 | `write-refused` | `api/write`: ランチャーの Control Server が拒否した（文言に理由） |
| 401 | `unauthorized` | トークンがないか違う（`WWW-Authenticate: Bearer` つき） |
| 403 | `forbidden-host` | `Host` が `127.0.0.1:<port>` でない |
| 403 | `forbidden-origin` | `Origin` がサーバー自身でない（`POST` と WebSocket は `Origin` が必要） |
| 403 | `cors-not-allowed` | `OPTIONS`（CORS は許可しない） |
| 403 | `save-disabled` | `POST api/scenario` / `POST api/config`: サーバーを `--no-save` で起動した |
| 403 | `commands-changed` | `POST api/config`: 編集で実行されるコマンドが変わる、比べられない、または新しいファイルで、サーバーを `--allow-command-changes` なしで起動した（`detail` はランチャーの照合の `{result, commands, findings}`。新しいファイルでは `null`）。例: `error-commands-changed.json` |
| 404 | `file-not-found` | `file` が root の下にない |
| 404 | `not-found` | そういう API や画面のファイルはない |
| 404 | `no-timeline` | `api/timeline/<run_id>`: その実行の時間の軸のファイルを、サーバーが持っていない（「シナリオの実行の時間の軸（`api/timeline`）」） |
| 405 | `method-not-allowed` | 画面のファイルに `GET` 以外 |
| 409 | `already-running` | `api/run`、`api/prepare`: シミュレーション実行が稼働中。`POST api/can-monitor`: シミュレーション実行またはスタンドアロン外部 CAN モニターがすでに稼働中 |
| 409 | `can-monitor-active` | `api/run`、`api/prepare`: スタンドアロン外部 CAN モニターが稼働中。シミュレーションの準備・開始前に切断が必要 |
| 409 | `starting` | `api/run`: 別の `api/run` が実行を始めている途中（ランチャーをまだ登録していない） |
| 422 | `check-failed` | `api/run`: 実行を成す内容の照合が通らなかったので、実行を始めなかった（`detail` は `{result, findings}`。上の「照合と開始」）。例: `error-check-failed.json` |
| 409 | `not-running` | `api/time`、`api/write`: 動いている実行がない |
| 409 | `not-paused` | `GET api/runs/<run_id>/snapshot`、`POST api/runs/<run_id>/step-and-read`: 対象のアクティブ実行が走行中。先に一時停止が必要 |
| 409 | `snapshot-inconsistent` | `GET api/runs/<run_id>/snapshot`、`POST api/runs/<run_id>/step-and-read`: スナップショット読取り中に仮想時刻・世代・実行状態・peer スキーマ/incarnation が遷移した。安定した一時停止点で再試行する（`step-and-read` では `detail` に `StepAndReadErrorDetail` が入り、ステップ前基準読取り時は `mutated: false`、ステップ後読取り時は `mutated: true`） |
| 409 | `snapshot-unavailable` | `GET api/runs/<run_id>/snapshot`: 実行は終了済みだが終了前の完全な最終スナップショットを凍結できなかった（終了後は gRPC 0 回） |
| 409 | `future-pause` | `POST api/runs/<run_id>/step-and-read`: 未来の Pause 予約が存在するため条件付き相対 `step_ms` を書込み前に拒否した（`detail.mutated: false`。明示的な絶対 `run_until_ms` を使うか予約を解除してから再試行する） |
| 409 | `step-in-progress` | `POST api/runs/<run_id>/step-and-read`、`POST api/write`、`POST api/time`（`step` / `run_until` / `resume`）: 同一実行で別の `step-and-read` が進行中（非キュー即拒否、`detail.mutated: false`） |
| 409 | `write-in-progress` | `POST api/runs/<run_id>/step-and-read`: 同一実行で通常の `POST api/write` 受付が進行中（非キュー即拒否、`detail.mutated: false`。受付済みで ECU 適用待ちの `queued` は進行を妨げない） |
| 409 | `interrupted` | `POST api/runs/<run_id>/step-and-read`: ステップ調停が `pause`・`stop`・`forceStop`・実行終了・クライアント切断・Runner の命令拒否（`epoch-mismatch` / `future-pause` 等）・外部 `time_epoch` 変化で中断された（`detail` は `mutated`・`reason`・`operation`・`phase` および判明時は `instance`・`run_id`・`time_epoch`・`time` を持つ `StepAndReadErrorDetail`） |
| 409 | `launcher-unsupported` | ランチャーまたは Control Server の機能不一致: たとえば `bound-write-v1` を広告しない、または `WriteBound` を実装しない Control Server への `api/write` / `step-and-read`（書込み RPC 送信前に拒否し、`unrecorded_unknown` は増やさない）、または Vector XL 実行先ランチャーが `expect-xl-v1` を広告しない場合（`detail.mutated: false`） |
| 409 | `selection-stale` | `POST api/run`: 明示固定した Vector XL チャンネル指定（`expect_xl`）が欠落・余分・不一致・曖昧・最新の検証済み `POST api/connections` 一覧と不整合、または同一 XL selector（種別・番号）を複数ネットワークに指定している（予約判定前に拒否、`detail.mutated: false`、予約・送出なし。再一覧して選び直す） |
| 409 | `channel-in-use` | `POST api/run`: 異なる XL selector が同じ 4 値を指しているか、選択した Vector XL チャンネルが別の稼働中または回収未確認セッションで既予約（`detail.mutated: false`、予約・送出なし） |
| 409 | `scenario-running` | `api/write`: 動いている実行が引き継ぎ前のシナリオを実行している（シナリオの結果を変えないため、書かない）。例 `error-scenario-running.json` |
| 409 | `reset-parameters-unavailable` | `api/run` (`reset_from_current`). 前の実行の初期パラメータを再現できない可能性があるため、必要な値を指定して新規起動する。 |
| 409 | `session-changed` | `api/run`（`if_current` 指定時）、`api/stop-session`、`api/time`、`api/write`（および `?instance=` 付きの `GET api/runs/<run_id>/snapshot`）: サーバーの `instance` または現在の `run_id` が対象・期待と一致しない。起動や操作は送られていない。例 `error-session-changed.json` |
| 409 | `config-changed` | `POST api/config`: ファイルの中身がもう `stamp` でない、または新しいファイル（`stamp` が `null`）がすでにある |
| 409 | `config-busy` | `POST api/config`: ファイルを置き換えられなかった（理由はメッセージに） |
| 409 | `variables-not-ready` | `api/write`: 変数の機能の状態が `ready` でない（文言に、要約の `variables.reason`） |
| 409 | `codec-conflict` | `POST api/can-codecs/register`: 同一バス・同一行に一致し得る定義が既存または同一ファイル内の定義と競合した（`detail` に `{conflicts: [{network, existing_id, existing_file, existing_definition, incoming_file, incoming_definition, reason}]}`） |
| 409 | `run-active` | `POST api/runs/<run_id>/can/exports`: 対象実行がまだ稼働中。保存済み `.canlog` をエクスポートする前に実行を停止または完了させる必要がある（`detail` に `{run_id}`） |
| 409 | `already-exists` | `POST api/scenario`: 保存先のシナリオファイルがすでに存在し、`overwrite` が省略または `false` |
| 413 | `too-large` | 本文が 64 KiB を超える（`api/check`、`POST api/config`、`POST api/scenario` は 6 MiB + 64 KiB、`POST api/can-codecs/register` は本文 8 MiB / 定義テキスト 4 MiB、`POST api/can-codecs/decode-batch` は本文 4 MiB） |
| 413 | `text-too-large` | `api/check`、`POST api/config`、`POST api/scenario`: `text` が UTF-8 で 1 MiB を超える |
| 413 | `config-too-large` | `api/config`: ファイルが 1 MiB を超える |
| 415 | `unsupported-media-type` | 本文があるのに `Content-Type: application/json` でない |
| 422 | `config-unreadable` | `api/config`: ファイルが UTF-8 の文でない（NUL のバイト、UTF-8 でないバイト列）か、読めない（`api/check` の `text` と `api/describe` でも、読めないとき）。`POST api/config`: ランチャーが文を構成として読めない（`detail` は `{result, commands, findings}`）、または文の先頭の 4096 バイトに `vehicle_sil_simulation` がない。例: `error-config-unreadable.json` |
| 422 | `invalid-scenario` | `POST api/scenario`: シナリオ YAML が読めない、format 2 シナリオ YAML 契約に反する、またはランチャーの単体シナリオ検証に通らない（ランチャーの指摘があるときは `detail` に `{findings}`） |
| 422 | `invalid-codec` | `POST api/can-codecs/register`: YAML・DBC・正準 JSON の構文またはスキーマが不正、読めない、または DBC マルチプレクス等の未対応機能を使用している（`detail` に `reason`、例 `"multiplexing-unsupported"`、`filename`、`message_name`、`signal_name`、`line`） |
| 422 | `export-format-error` | `POST api/runs/<run_id>/can/exports`: `on_unsupported: "error"` 時に出力形式で表現できないフレーム（負のタイムスタンプや CAN FD RTR 等）を検出した。一時ファイルは即時削除され、途中ファイルはダウンロードできない（`detail` に `{run_id, format}`） |
| 500 | `internal` | サーバーの不具合（例はない。起きたら標準エラーを見る） |
| 502 | `launcher-start` | ランチャーを起動できない |
| 502 | `launcher-output` | `check --json` が照合の結果を書かなかった、`connections --json` が一覧を書かなかった、または `api/run` で `run_start` を確認できなかった: ランチャーによる `run` コマンドの明示拒否または単発 `serve --once` の送信前終了（`detail` に `{mutated: false, command: "run", reason}`、`reason` 例 `"not-sent"`）、あるいは送信試行後に `run_start` 未確認のまま異常終了・送信失敗（`detail` に `{mutated: true, command: "run", reason}`。成否不明のためサーバーは `run` を自動再送しない） |
| 502 | `write-failed` | `api/write`: 書き込みが Control Server に届かなかった、または全対象 ECU のキュー投入前に切断された（操作番号の確定後は `detail` に `{operation, state: "sent"}`） |
| 502 | `snapshot-failed` | `GET api/runs/<run_id>/snapshot`、`POST api/runs/<run_id>/step-and-read`: Control Server が権威スナップショット読取りを返せなかった（接続不可・拒否・単一 peer サイズ超過）、または宣言あり変数の Availability を射影できなかった（`step-and-read` では `detail` に `mutated`・採番済み `operation`・ステップ確定後の区間情報を持つ `StepAndReadErrorDetail` が入る） |
| 503 | `launcher-unusable` | ランチャーが使えない（`api/app` の `launcher.problems` に理由） |
| 503 | `control-credentials` | `POST api/run`: 実行の Control Server 資格情報ファイルを一時ディレクトリに作れなかった（空きがない、書き込めない: `TMPDIR` を設定する）。実行は開始されていない（`detail` に `{reason: "credentials-file", mutated: false}`） |
| 503 | `check-busy` | 照合（と `api/connections` の一覧、保存）の待ちが多すぎるか、待ちが長すぎる |
| 503 | `write-busy` | `api/write`: すでに 32 件の書き込みが処理中か、前の書き込みの送信登録が `limits.write_timeout_s` を超えて順番が来なかった（送っていない） |
| 503 | `shutting-down` | サーバーが終了しようとしている |
| 503 | `too-many-connections` | WebSocket の数の上限（ハンドシェイクのレスポンス） |
| 503 | `codec-unavailable` | `POST api/can-codecs/*`: ネイティブ `vehicle_sil_can_log_c` ABI v5 以降がこのサーバーで利用できない |
| 500 | `request-file` | ランチャーに要求を渡す一時ファイルを作れなかった（空きがない、一時ディレクトリに書けない。`TMPDIR` を設定する） |
| 504 | `check-timeout` | 照合（または `api/connections` の一覧）が時間の上限までに終わらなかった（止めた） |
| 504 | `write-timeout` | `api/write`: `limits.write_timeout_s` 以内に Control Server の応答または全対象 ECU のキュー投入が完了しなかった（操作番号の確定後は `detail` に `{operation, state: "sent"}`）。反映される可能性がある（送り直さない） |
| 504 | `snapshot-timeout` | `GET api/runs/<run_id>/snapshot`、`POST api/runs/<run_id>/step-and-read`: 制限時間内に Control Server からスナップショット応答が返らなかった（`step-and-read` では `detail` に `StepAndReadErrorDetail` が入り、ステップ前基準読取り失敗時は `mutated: false`、副作用発生後は `mutated: true` と採番済み `operation` を持つ） |
| 504 | `step-timeout` | `POST api/runs/<run_id>/step-and-read`: ステップ調停が `timeout_ms` 以内に完了しなかった（`detail` は `StepAndReadErrorDetail` で、ステップ前基準読取り等の副作用前は `mutated: false`、書込みや時間進行開始後は `mutated: true` と採番済み `operation` を持つ） |
| 504 | `command-timeout` | `POST api/time`（`wait: true`）: `wait_timeout_ms` 以内にランチャーから対応する `command` イベントが返らなかった（`detail` に `{mutated: true, id, command, reason: "command-timeout"}`、成否不明）。`POST api/run`: 制限時間内にランチャーから `run_start` の確認が返らなかった（`detail` に `{mutated: true, command: "run", reason: "command-timeout"}`、成否不明のためサーバーは `run` を自動再送しない） |

- `api/check`（`text` なし）と `api/run` は実行意図のフィールドを共有します: `file`、`$schema`、`vehicle_sil_run_request`、`scenario`、`case`、`after_scenario`、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`、`variant`、`params`、`disable`、`enable`、`manual`、`strict`、`connect`、`time_policy`、`speed`、`start_paused`、`stop_at_ms`、`late_tolerance_ms`。加えて `api/run` は GUI 専用の `reset_from_current`、`requires_step0`、`if_current`（`{instance, run_id}`）、`peer`、`initial_inputs`、`expect_xl` を受け付けます（いずれも `api/check` では 400 `invalid-field` で拒否）。`text` があるとき、`api/check` が受けるのは `file`、`$schema`、`vehicle_sil_run_request`、`variant`、`strict`、`text` だけです。`api/describe` は `file` と `variant` を受けます。`POST api/config` は `file`、`text`、`stamp` を受けます（`stamp` は必須で、`null` でもよい）。`POST api/scenario` は `file`、`text`、任意の `overwrite` を受けます。`api/connections` は `file` と `network` を受けます。ほかのフィールド（打ち間違い、実行をする側のキー）と `null` は 400 `invalid-field` で、メッセージに未知のフィールドをすべてと、そのリクエストが受けるフィールドの一覧が入ります。フィールドが気づかれずに無視されることはありません。
- `invalid-field` の対象: `speed`、`start_paused`、`stop_at_ms`、`late_tolerance_ms`、`if_current`（`api/run` 上の不正値、および `api/check` への指定）、`after_scenario`（`scenario` なしの `"pause"` や `stop_at_ms` との併用も含む）、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`can_max_bytes`、`variant`、`params`、`enable`、`strict`、`connect`、`time_policy`、`network`、`force`、`disable`、`manual`（同じ名前を 2 度も）、`api/stop-session`・`api/time`・`api/write` の `run_id` と `instance`、`api/time` の `command`、`ms`、`at_ms`、`value`、`id`、`if_time_epoch`、`wait`、`wait_timeout_ms`、`api/write` の `writes`、`at_ms`、`late` と、変数の型か範囲に合わない値です。変数の値のときは、`detail` に `{peer, name}` が入ります。
- `unsupported` の対象: `can-monitor` を持たないのに `POST api/can-monitor` を送った場合。（`control-server` または `initial-control-v1` を持たないランチャーでは、サーバーが起動しません。）（サーバーは起動時に `time-commands`、`stdin-run-until`、`state`、`speed`、`start-paused`、`scenario`、`manual-participants` を必須として確かめるので、`api/time` にこの場合はありません。）

例のファイルは次のとおりです。ほかのコードは、GUI サーバーのテストの中で確認します。

| ファイル | 内容 |
|---|---|
| `error-already-running.json`、`error-check-failed.json`、`error-commands-changed.json`、`error-config-unreadable.json`、`error-not-writable.json`、`error-scenario-not-listed.json`、`error-scenario-running.json`、`error-session-changed.json`、`error-target-not-listed.json` | HTTP のエラー |
| `error-invalid-watch.json` | WebSocket の `error` |
| `stop.json`、`stop-force.json`、`stop-ended.json` | 停止のレスポンス |
| `time.json` | 時間のコマンドのレスポンス |

## WebSocket（`ws`）

### 認証のメッセージ

接続したら最初に `{"type": "auth", "token": "...", "instance": "...", "run_id": "<id>", "after_stream_seq": <n>}` を送ります。`--no-auth` で起動したサーバーは `auth` を待たずにすぐ `hello` と `synced` を送ります。クライアントが送った `auth` メッセージ（再接続の差分リプレイ用の `instance`、`run_id`、`after_stream_seq` を含む）は無視され、`hello.replay.after_stream_seq` は常に `null`（保持中の全バッファ再送）になります。

| フィールド | 内容 |
|---|---|
| `token` | サーバーが表示した URL のトークン |
| `instance`、`run_id`、`after_stream_seq` | 同じサーバーインスタンスと実行への再接続で、持っているストリーム位置を伝えるときだけ送る。今のインスタンスと実行に一致しなければ、ないものとして扱う |

### 閉じるコードと接続数の上限

| 起きたこと | サーバーがすること |
|---|---|
| トークンが違う | `error`（`code: unauthorized`）の後に、閉じるコード 4401（理由の文は `unauthorized`） |
| 5 秒以内に `auth` が届かない | `error` を送らずに、閉じるコード 4401（理由の文は `auth-timeout`） |
| サーバーが終了する | 閉じるコード 1001 |
| 認証した接続が 32 本あるときのハンドシェイク | 503 `too-many-connections` |
| ハンドシェイクの後、認証までの間に 32 本が埋まった | 閉じるコード 1013（理由の文は `too-many-connections`） |
| 認証前の接続が 16 本を超えた | 最も古い認証前の接続を、閉じるコード 1013（理由の文は `too-many-unauthenticated`）で閉じる |

- 認証前の接続の 16 本は、認証した接続の 32 本とは別に数えます。
- 1013 で閉じられた画面は、再接続します。
- ハンドシェイクの段階での拒否（`Host`、`Origin`、`too-many-connections`）は、ブラウザの JavaScript からは理由が見えません（1006 になります）。画面は、ハンドシェイクに失敗したら `GET api/app` を 1 回呼んで理由を確認します。

### 認証の後に届くメッセージ

認証の後、サーバーは次の順に送ります。

1. `hello`: `instance`、`stream_seq`、`session`（要約。なければ `null`）、`allowed`（実行があれば `session.allowed` と同じ。なければ、サーバーが受け付けること）、`replay`（`after_stream_seq`: 再送の始まり。`null` は最初から）、`runtime`（`{mode, state, config, reason, message}`）、任意の `can_monitor`（`CanMonitorSummary | null`: スタンドアロン外部 CAN モニターが有効な CAN ソースのときに入る）、`timelines`（保持中の `RetainedTimelineSummary` 一覧・古い順）、および任意の `features`（サーバー機能の文字列配列。現在は `"sample-provenance-v1"` を含む）。画面は状態をこの要約で作り直す。
2. `dropped`（あれば）: `after_stream_seq` より後の log の行のうち、サーバーが覚えていないので送れない数（source ごと）。
3. `event`: 覚えている log の行のうち `after_stream_seq` より後のものを、`stream_seq` と `seq` の順に。
4. `synced`: `{stream_seq, run_id, last_seq}`。再送の終わり。
5. 以後は、起きるたびに `event`、`session`、`allowed`、`runtime`、`error`、`dropped`、`resync`、`variables`、`values`、`operation`、`availability`、`can_status`、`can_frames`。

`instance` や `run_id` が現在のインスタンスや `hello` の要約の `id` と違う、または `after_stream_seq` が今のセッションのものでないときは、最初からの再送になります（`replay.after_stream_seq` が `null`）。

認証の後に画面が送れるのは、変数の `watch` と `unwatch`（下の「ECU の変数」）と、ライブ CAN トレースの `watch_can` と `unwatch_can`（下の「ライブ CAN トレース」）です。JSON のオブジェクトで `type` が文字列でないものは `error`（`code: invalid-message`）、知らない `type` は読み飛ばします。どちらでも接続は続きます。

### メッセージの種類

| `type` | 内容 | 例 |
|---|---|---|
| `hello` | 上の 1 | `ws-*.json` の最初 |
| `event` | `{stream_seq, run_id, event}`。ランチャーのイベントそのまま（サーバーが形を確認して通したもの） | `ws-pass.json`、`ws-log-dropped.json`、`ws-time.json`（時間のコマンド）、`ws-late.json`（遅れ） |
| `synced` | `{stream_seq, run_id, last_seq}` | `ws-pass.json` |
| `session` | `{stream_seq, session, timelines?}`（要約。`timelines` は `state: "ended"` フレームに含まれ、実行中の中間フレームでは省略される） | `ws-pass.json` |
| `allowed` | `{stream_seq, run_id, allowed}`。サーバーが受け付けることが変わり、それを運ぶ `session` が続かない（下の「サーバーが受け付けること（`allowed`）」）。`run_id` は今の実行の id、なければ `null` | `ws-allowed.json` |
| `runtime` | `{stream_seq, runtime}`。常駐ランチャーの状態（`mode`、`state`、`config`、`reason`、`message`）が変わった | — |
| `error` | `{stream_seq, run_id, code, message, detail}`。サーバーが気づいたこと（下の「`error` の `code`」）。要約の `problems` にも残る | `ws-bad-lines.json` |
| `dropped` | `{run_id, reason, log, at_least, events}`。この画面に送らなかったものの数（`stream_seq` の対象外） | `ws-dropped.json`、`ws-slow-client.json` |
| `resync` | `{reason, message}`。画面の受信が遅く、落とせない通知まであふれた。すぐ後に `hello` から送り直す | `ws-resync.json` |
| `variables` | `{stream_seq, run_id, variables}`。その実行の変数の機能の状態か一覧（要約の `variables` と同じ形） | `ws-variables.json`、`ws-variables-failed.json` |
| `values` | `{watch_id, run_id, sim_ms, sim_ns, time_epoch, paused, holding?, peers}`。watch している変数の最後の値（下の「ECU の変数」。`stream_seq` の対象外） | `ws-variables.json` |
| `operation` | `{stream_seq, run_id, seq, state, done, peers}`。書き込みの結果が変わった（下の「ECU の変数」）。全部の接続へ送り、落とさない | `ws-variables.json` |
| `availability` | `{stream_seq, run_id, peers}`。ECU が変数を使っているかが変わった（下の「ECU の変数」）。全部の接続へ送る | `ws-availability.json`（下の「利用状態」） |
| `can_status` | `{stream_seq, run_id, can, monitor?}`。ライブ CAN トレースの状態かネットワーク一覧が変わった（下の「ライブ CAN トレース」。スタンドアロン外部 CAN モニターでは任意の `monitor` に `CanMonitorMeta` が入る）。全部の接続へ送る | `ws-can.json` |
| `can_frames` | `{run_id, networks, frames, dropped, client_dropped, latest_seq, has_more}`。`watch_can` を送った接続向けの、間引かれたライブ CAN フレームのバッチ（下の「ライブ CAN トレース」。`stream_seq` の対象外） | `ws-can.json` |

`session` を送るのは、次のときです。

- 実行を始めたとき、止めるよう頼んだとき。
- 実行が終わったとき（`launcher.running` が `false`、`state` が `ended`。ランチャーの最後のイベントの後）。
- ランチャーが何も書かなくなったとき（`launcher.silent_s` が変わったとき）と、また書き始めたとき。

`variables` を送るのは、実行が始まった直後（その `session` の通知のすぐ後）と、変わったときです。WebSocket ストリームの順序付きの通知はすべてサーバーの `instance` 内で単調増加する `stream_seq` を持ち、`session`、`event`、`allowed`、`runtime`、`variables`、`availability`、`operation`、`can_status`、`error` がチャネルごとの別々の revision カウンタなしに 1 つの全順序を共有します。**再送中の `stream_seq` 順序（`hello` → 再送 → `synced`）**: `hello.stream_seq` は現在のサーバー先頭位置である一方、`hello` と `synced` の間に再送される `event` は当時の過去の `stream_seq`（再送内では単調増加するが、`hello.stream_seq` より小さいことが多い）を持ちます。ライブ配信の単調増加は `synced.stream_seq`（`>= hello.stream_seq`）から再開するため、再送中の `event` を `stream_seq < hello.stream_seq` を理由に捨ててはいけません。`dropped`、`resync`、遅延サンプリングの `values`、および間引かれた `can_frames` は `stream_seq` の対象外です（`values` は `{watch_id, run_id}`、`can_frames` は `{run_id, networks, frames, dropped, client_dropped, latest_seq, has_more}` を持ちます）。後の完全な変数要約には現在の利用状態が入り、差分は指定した participant だけを置き換えます。

`dropped` のフィールドは次のとおりです（`ws-slow-client.json` の数は例）。画面は、その source のログのその位置に「ここで N 行が落ちた」を表示します。

| フィールド | 内容 |
|---|---|
| `log` | source ごとの log の行の数。送らなかった `log_dropped` の数も、その source に加える |
| `at_least` | その数が下限でしかない source（もっと落ちているかもしれない） |
| `events` | ほかのイベントの数 |
| `reason` | `not-kept` はサーバーが覚えていない（再送の前）。`slow-client` は画面の受信が遅く、送る分から落とした |

source の名前は要約の `log` と同じです（65 個目からの source は `*`）。

### 受信が遅い接続

受信が遅い画面には、次の順に対処します。

1. log の行、`log_dropped`、知らないイベントを落とす（`dropped`）。
2. `time` と `state` は、それぞれ最後の 1 つにまとめ、`heartbeat` は数えずに落とす。
3. それでも追いつかないときだけ `resync`。

`values` は、送るときに、そのときの最後の値で作ります（待ち行列には watch ごとに 1 つ分の場所だけがあり、送れない間の値はためません）。`variables`、`operation`、`availability`、`can_status` は落としません。変数の利用状態を毎ステップ切り替える ECU でも、`availability` の通知は短い時間に 1 通（1 秒に 20 通ほど）までなので、それも読めない画面は `resync` になります。

ライブ CAN トレースのフレーム（`can_frames`）も、`stream_seq` の外で遅い接続から隔離されています。ランチャーの `can_status`、`can_batch`、`can_dropped` イベントは汎用 `event` メッセージとして配信せずサーバーの上限付き CAN トレースリングバッファへ取り込まれ、`can_frames` は `watch_can` を送った接続の送信キューが空いたときにだけ共有リングバッファから遅延生成されます（接続ごとに O(1) のシーケンスカーソルだけを持つ）。受信が遅いクライアントが追いつけず、すでにサーバーのリングバッファから追い出されたフレームは `dropped.buffer` に数えられる一方、`client_dropped` はクライアントの未送信滞留上限（`limits.can.ws_batch_frames * 8`）を超えて読み飛ばされた生存保持フレームだけを数えるため、`client_dropped` は `dropped.buffer` と互いに排他（重複計上なし）であり、`resync` も引き起こしません。

### `error` の `code`

サーバーの通知です。

| `code` | 意味 |
|---|---|
| `unauthorized` | 認証のエラー |
| `invalid-message` | 画面が送ったものが、JSON のオブジェクトで `type` を持つものでない |
| `invalid-watch`、`too-many-watches` | `watch` または `watch_can` の形か範囲が違う、接続の変数 watch が上限を超えた |
| `launcher-output` | ランチャーがイベントでない行を書いた |
| `bad-event` | 知っているイベントのフィールドの型が違うか、サーバーがそのイベントを中継できなかった |
| `line-too-long` | 1 行が上限（16 MiB）を超えた。捨てる |
| `seq-gap`、`seq-order` | `seq` が飛んだ、戻った |
| `events-format` | `hello` の `vehicle_sil_events` が、このサーバーの読むバージョンと違う |
| `launcher-stderr` | ランチャーが標準エラーに書いた行 |
| `kept-limit` | 覚える量の上限を超えたので、要約に一部しか入れなかった |
| `no-result` | ランチャーが `result` を書かずに終わった（`detail.exit_code`） |
| `output-left-open` | ランチャーは終わったが、ランチャーが起動したプロセスが出力を開いたままなので、残りを読まずに終えた |
| `stop-not-delivered` | 停止のコマンドをランチャーの標準入力に書けなかった |
| `stop-escalated` | サーバーが終了するとき、ランチャーが時間内に止まらず、シグナルで止めるよう頼んだ |
| `launcher-silent` | ランチャーのプロセスが動いているのに、結果の前に `--silent-after`（既定 5 秒）より長く 1 行も書かない |

- `unauthorized`: `run_id` は `null` です。この後 4401 で閉じます。
- `invalid-message`: `run_id` は `null` です。その接続にだけ送り、接続は続きます。
- `invalid-watch`、`too-many-watches`: `run_id` は `null` で、`watch` では `detail.id` に watch の id が入ります（`watch_can` では `detail` は `null`）。その接続にだけ送り、接続は続きます。
- `launcher-output`: JSON のオブジェクトでない、`event` がない、`seq` が 0 から 2^53 までの整数でない行です。`1e999` のような有限でない数を含む行も、ここに入ります。
- `bad-event`: `t_ms` が 0 から 2^53 までの整数でない、`log_dropped` の `count` と `sources` の値が数でない、`state` の `rev` が 0 から 2^53 までの整数でない、または `allowed` がオブジェクトでない、`command` の `id` が `null` でも 0 から 2^53 までの整数でもない、を含みます。そのイベントは捨てます（中継も要約への反映もしません）。
- `launcher-stderr`: 最初の 20 行はすぐに送ります。それより後は最後の 30 行だけを、実行が終わったときに送ります。間で落とした行があれば、その前に 1 つ送ります（`detail.skipped`: 落とした行の数）。
- `kept-limit`: `detail.what` は `check`、`result`、`findings`、`participants`、`state`、または 4 KiB を超えたイベントの種類（`phase`、`time`、`registry`、`command`、`participant`）です。4 KiB を超えたイベントは、必ず入れるフィールド（下の「上限」）を残し、ほかのフィールドは入る分だけ入れて、入らないフィールドの名前を `omitted_fields` に書きます。通知は種類ごとに 1 回です。
- `launcher-silent`: ランチャーはハートビート `heartbeat` を 1 秒ごとに書くので、止まっているかもしれません。書かなくなるたびに 1 回送ります（`detail.seconds`）。続く間は要約の `launcher.silent_s` が増え、また書いたら `null` に戻ります。

## 要約（`session`）

| フィールド | 内容 |
|---|---|
| `id` | 実行の識別子（`"<instance>-<n>"` 形式の不透明な文字列。サーバーで始めた実行ごとに付与。同値比較のみに使用） |
| `run_t0_ms` | 実行が始まった時点のランチャーの基準 `t_ms`（cold 実行では `0`） |
| `file`、`speed` | 構成ファイルと開始時に指定した速度（`disable`、`manual`、`start_paused` などの開始条件は `intent` に入る） |
| `started_at`、`ended_at` | 時刻（UTC、ISO 8601）。`ended_at` は終わるまで `null` |
| `state` | `running` か `ended` |
| `launcher` | `{pid, running, exit_code, signal, silent_s, mode, process_alive}` |
| `stop` | サーバーがランチャーに頼んだ停止: `none`、`requested`（順に止める）、`forced`（待たずに止める） |
| `phase` | 最後の `phase` イベントの段階（まだなければ `null`） |
| `last_seq`、`last_t_ms` | 最後に受信したイベントの `seq` と `t_ms` |
| `time` | 最後の `time` イベント（そのまま。なければ `null`） |
| `check` | `check` イベントの `check`（照合の結果を丸ごと。まだなければ `null`） |
| `stop_at_ms` | 照合結果が保存上限を超えたときや、イベントの行が大きすぎて読み飛ばされたときの、照合済みの停止時刻。行を読み飛ばした場合は、起動前に同じリクエストを照合した値を使う。`null` は上限なし。照合結果を保存できるときや値が不明なときは省略 |
| `registry` | 最後の `registry` イベントから `event`、`seq`、`t_ms` を除いたもの（なければ `null`） |
| `participants` | participant ごとの今の状態（初めて現れた順） |
| `participants_omitted` | 上限（256 人）を超えたので覚えていない participant のイベントの数 |
| `findings`、`findings_omitted` | `finding` イベント（`event`、`seq`、`t_ms` を除く）と、上限を超えて覚えていない数 |
| `last_command` | 最後の `command` イベントから `event`、`t_ms` を除いたもの（なければ `null`） |
| `launcher_state` | ランチャーの最後の `state` イベントから `event`、`t_ms` を除いたもの（ランチャーがいま受け付けること。まだなければ `null`）。覚えるのは最後の 1 つだけ |
| `allowed` | このサーバーがいま受け付けること: `{start, stop, force, save}`（下の「サーバーが受け付けること（`allowed`）」） |
| `result` | `result` イベントの `result`（なければ `null`） |
| `variables` | ECU の変数の機能の状態、participant ごとの変数、最近の操作（下の「ECU の変数」） |
| `log` | source ごとの `{kept, dropped}`: サーバーが覚えている行の数と、落とした行の数 |
| `problems`、`problems_omitted` | サーバーの通知（`error` と同じ `{code, message, detail}`）を起きた順に並べたものと、上限を超えて覚えていない数 |
| `scenario` | シナリオの実行（`api/run` の `scenario`）の経過。シナリオのない実行では `null`（下の「シナリオ」） |
| `timeline_url` | サーバーがその実行の時間の軸のファイルを配る先（`api/timeline/<run_id>`）のトップレベルフィールド。時間の軸を記録して終わった実行（シナリオ実行および `record`・`record_events: true`・`record_can: true` つき手動実行）で設定され、利用可能になる前や時間の軸のない実行では `null` |
| `intent` | この実行を開始したときの条件（未指定なら `{}`。`variant`、`scenario`、`case`、`after_scenario`、`record`、`record_after_fail_ms`、`record_events`、`record_can`、`params`、`disable`、`enable`、`manual`、`strict`、`connect`、`time_policy`、`speed`、`start_paused`、`stop_at_ms`、`late_tolerance_ms` など）。`scenario` は GUI API のルート相対パスで保持するため、`{"file": session.file, ...session.intent}` をそのまま `POST api/run` へ渡して再実行できる |
| `can` | ライブ CAN トレース記録の要約（`{state, reason, networks, total_frames, kept_frames, oldest_seq, latest_seq, dropped}`。下の「ライブ CAN トレース」） |

フィールドごとの補足です。

- **始めたときの指定**: `intent.manual` は `api/run` で指定したものだけです（設定ファイルの `manual: true` は `check` にあります）。`speed` の `null` は設定ファイルのままで、いまの速度は `launcher_state.speed` です。
- **`state`**: `ended` は、実行が終わり、その出力を読み終えた（または `output-left-open` で打ち切った）状態です。1 回ごとの（`cold`）実行では、プロセス終了から出力読了までの間（長くて 2 秒）、`api/session` で `launcher.running: false` と `running` が見えることがあります。常駐（`hot`）実行では、次の実行に備えてプロセスが生き残る場合、`launcher.running: false` とともに `launcher.process_alive: true` のまま `ended` になります。
- **`launcher`**: `running` はこの実行がランチャー上でまだ継続中かを示し、止められるかどうかはこれで決めます（常駐ランチャーが次の実行のため生き残る場合でも、実行が終われば `false` になります）。`mode` は常駐の `"hot"` か 1 回ごとの `"cold"`、`process_alive` はランチャープロセス自体が生きているかを示します。終わったら `exit_code` が入ります（シグナルで終わったら `null` で、`signal` にその番号。POSIX だけ）。`silent_s` は、動いているランチャーが何も書かない秒数です（`--silent-after` を超えたときだけ、その倍数ごとに更新。書けば `null`）。
- **`time`**: 仮想時間 `sim_ms`、実際の速度 `actual_speed`、遅れの数 `late_steps`、`max_late_ms`、`slipped_ms`、`late_ms` です。途中から開いた画面も、これで今の時刻がわかります。一時停止しているか、その時刻、指定の速度は、`launcher_state` にあります（`paused`、`paused_at_ms`、`speed`）。一時停止している間、`time` は止まる前のものでありえます（ランチャーが次に見るまで `sim_ms` が前の時刻、`actual_speed` と `late_ms` が止まる前の値）。
- **`check`**: participant の `required`、`enabled`、`variables` を含みます。
- **`last_command`**: `seq`、`command`、`source`、`accepted`、`message`、`reason`、`id`、受け付けた `step` の `ms` と `at_ms`、受け付けた `run_until` の `at_ms` です（`event`、`t_ms`、`run`、`asked_run` は `last_command` から除かれますが、ランチャー側拒否の WebSocket `command` イベントには `asked_run` が含まれます）。`seq` で、新しいレスポンスか、前と同じレスポンスかがわかります。`last_command` は最後の 1 件だけを保持し、同時のコマンドでは上書きされます。`state` より前のランチャーは `reason` と `id` を書きません。
- **`launcher_state`**: ランチャーが書いた `state` イベントそのまま（[docs/ja/simulation-events.md](../../docs/ja/simulation-events.md) の `state`）に、その `seq` を付けたものです: `rev`、`phase`、`paused`、`paused_at_ms`（一時停止している時刻）、`speed`、`stop`、`scenario`、`handed_over`（真偽値。シナリオが通って手動操作へ引き継ぐまでは `false`）、`scenario_over_at_ms`（引き継ぎ時の仮想時刻 ms、または `null`）、`allowed`（ランチャーが受け付けること: `pause`、`resume`、`step`、`speed`、`run_until`、`stop`、`write`。それぞれ `{ok, reason, message, caution}`）など。サーバーは変えません。`rev` は変わるたびに上がるので、画面は新しいものと、同じものがもう一度届いたのとを見分けられます。これは、ランチャーが書いた時点の答えです。`ok` は、ランチャーがそのコマンドを受け付けることを言い、何かが変わることは言いません。`state` の後のイベント（`command`、`time`）のほうが新しいことがあります。`state` のイベントは `event` の通知としても届きますが、要約が覚えるのは最後の 1 つだけなので、後から開いた画面は要約から読み、前のものは再送されません。機能 `state` のないランチャーは何も書かず、このフィールドは `null` です。
- **`omitted_fields`**: `time`、`registry`、`last_command`、`participants` の各要素は、大きすぎて入れなかったフィールドがあれば、その名前の配列 `omitted_fields` を持ちます。participant では、後のイベントでそのフィールドが届けば消えます（例は `ws-large-fields.json`）。
- **`variables`**: `hello` の要約と HTTP のレスポンスにあります。**`session` の通知の要約には、このフィールドがありません**。大きく、めったに変わらないので、変わったときに `variables` の通知で送ります。同じ実行の `session` の通知では、手元の値を使い続けます。別の実行の `session` の通知の直後には、その実行の `variables` の通知が届きます。
- **`log`**: 落とした行は、サーバーが覚えずに落とした行と、ランチャーが読む側の遅さで書けなかった行です（後者は `log_dropped` の `sources`）。`log_dropped` のイベントは、名前の挙がった source の log の、来た位置に覚えます。再接続した画面にも同じ位置に届き、1 つのイベントは 1 回だけ送ります。画面はそこに「ここで N 行が落ちた」を表示します。

`participants` の各要素は、`participant` イベントのフィールド（`event`、`seq`、`t_ms` を除く）を名前ごとに重ねたものです（`name`、`state`、`pid`、`exit_code`、`signal` など）。

- `failed` の `reason` は、後で `ended` が来ても残ります。
- ランチャーの `control_link` イベント（変数を読み書きする API の接続の状態）は、その participant の `control_link` のフィールドに、`name` を除いたフィールドのオブジェクト（`{"state", "variables"}` など。`state` の値はランチャーのまま）として重ねます（例は `ws-control-trouble.json`）。
- `required` と `enabled` は `check` を見ます。
- `stop_requested` のイベントが来た participant には、サーバーが `stop_requested: true` を付け、後の状態でも残します。止めるよう求めた後の終了を、失敗と区別するためです。

ランチャーが `result` を出さずに終わったときは、`launcher.running: false` と `exit_code`、`state: ended`、通知の `no-result` になります。

## サーバーが受け付けること（`allowed`）

`allowed` は `{start, stop, force, save}` です。4 つはそれぞれ `{ok, reason, message}` で（`save` には `caution` もあります）、`ok` はサーバーがいまそのリクエストを受け付けるか、`reason` は理由のコード（`ok` のときは `null`）、`message` は人に見せる英語の 1 文（`ok` のときは `null`）です。「版と互換」のエラー `code` と同じく、`message` の文言は安定契約ではなく変わることがあります。プログラムの分岐には `reason`（と `caution.code`）を使ってください。`session`（要約）と `allowed` のメッセージに入り、実行がないときにも読めるように、`hello` と `api/session` の答えの最上位にも入ります。画面は、`ok` でボタンを使えるようにし、`message` を出せば、自分の表を持たずに済みます。それでも送られた `api/run` は、`start` の理由と同じコードのエラーを返します（409 `already-running`、`starting`、`can-monitor-active`、503 `shutting-down`、`launcher-unusable`）。`api/stop-session` は 200 `{instance, run_id}` か 409 `session-changed` を返します。それでも送られた `POST api/config` は、403 `save-disabled` か 503 `shutting-down` を返します。

| フィールド | `reason` | いつ |
|---|---|---|
| `start` | `shutting-down` | サーバーが終わろうとしている |
| | `already-running` | 実行が動いている（出力を最後まで読み終えていない間も）。`api/run` がまだ答えていないが、登録したばかりの実行も含む |
| | `starting` | 実行を始めている途中（`api/run` がまだ答えていない）で、動いている実行がない |
| | `can-monitor-active` | スタンドアロン外部 CAN モニターが稼働中。シミュレーションの準備・開始前に切断が必要 |
| | `launcher-unusable` | 見つけたランチャーが使えない（`api/app` の `launcher.problems`）。最後に調べた結果のとおり |
| `stop` | `shutting-down` | サーバーが終わろうとしていて、実行はサーバー自身が止める |
| | `starting` | 実行を始めている途中（`api/run` がまだ答えていない）。新しい実行が確定するまで `api/stop-session` は `409 session-changed` を返す |
| | `not-running` | ランチャーが動いている実行がない |
| | `already-stopping` | すでに停止を頼んだ（`stop` が `requested` か `forced`） |
| `force` | `shutting-down`、`starting`、`not-running` | `stop` と同じ |
| | `already-forced` | すでに強制の停止にした |
| `save` | `shutting-down` | サーバーが終わろうとしている |
| | `save-disabled` | サーバーを `--no-save` で起動した |

- `save` の `caution` は `null` か、保存はするが先に知っておくことがあるときの `{code, message}` です（ランチャーの `allowed` の `caution` と同じ形）。コードは `command-changes-allowed` だけです。サーバーを `--allow-command-changes` で起動したので、実行されるコマンドを変える編集と新しいファイルも保存します。画面は、保存のボタンの近くにメッセージを出します。1 つの編集を保存するかは、リクエスト（`POST api/config`）ごとに決め、`allowed` では決めません。

- 当てはまる理由のうち、表の順で最初の 1 つだけを返します。実行を始めている途中は、`stop` と `force` も `ok: false`（`reason: "starting"`）です。`api/run` が `{instance, run_id}` を返してから `api/stop-session` を送ってください（「停止（`api/stop-session`）」）。
- ランチャーが受け付けること（pause、step、speed、書き込み）はここにはありません。ランチャーが書いたままの `launcher_state` の `allowed` です。そこでの `ok` は、ランチャーがそのコマンドを受け付けることを言い、何かが変わることは言いません（一時停止中の `pause` も `ok`）。
- **いつ送るか**: `allowed` は、`session` を送るたびに、そのときの値で付きます。変わったのに、それを運ぶ `session` が続かないときは、代わりに `allowed` のメッセージを送ります: 開始が始まった（`starting`）、開始に失敗して `start` が `ok` に戻った、サーバーが終わり始めた（`shutting-down`）。`session` がその変化を運ぶとき（実行を登録した、停止を頼んだ、実行が終わった）は、`allowed` のメッセージは送りません。`allowed` のメッセージは小さく、`stream_seq` を持ち、遅い接続でも落としません。このメッセージの種類を知らない読み手は無視し（「版と互換」）、`hello`、`api/session`、各要約の `allowed` は引き続き受けます。
- 実行がなければ要約がないので、`hello`、`api/session`、`allowed` のメッセージの `allowed` がすべてです。
- コードは増えることがあります。コードの意味は変わりません。

## ECU の変数

GUI サーバーは、gRPC、一致する生成スタブ、`features` に `control-server` と `initial-control-v1` を持つランチャーがそろったときだけ起動します。実行ごとにランチャーの Control Server に接続し、ECU が宣言した変数を読み書きします。実行がないときは要約がなく（`session` が `null`）、クライアントのライブラリは `run_id: null`、状態 `unknown` とします。例は `ws-variables.json`（一覧、watch、始まる前の書き込み、ステップ実行、終わり）と `ws-variables-failed.json`（接続できない）です。

### 状態と一覧（要約の `variables`、`variables` の通知）

`{"state", "reason", "initial", "peers", "peers_omitted", "variables_omitted", "operations", "operations_from_seq", "operations_open_omitted"}`

| フィールド | 内容 |
|---|---|
| `state` | 変数の機能の状態（下の表）。値は増えることがある |
| `reason` | `connecting`、`failed` の理由（人向けの英語の文。なければ `null`） |
| `initial` | ランチャーの `StartCatalog` に基づく起動時初期カタログの確定状態: `{"state": "pending"}`、`{"state": "ready"}`、または `{"state": "failed", "code", "peer", "reason"}`（厳格に復号し、欠落や不正形式はプロトコル異常） |
| `peers` | `[{"name", "connected", "step0_eligible", "incarnation", "connection_id", "variables": [...]}]`。Control Server が知っている participant（変数のないものも） |
| `peers[].step0_eligible` | 必須の真偽値。Step-0 初期パラメーターの対象となる有効な必須制御対象 ECU だけ `true`（optional・制御非対応・対象外は `false`） |
| `peers[].incarnation` | Control Server が公開する起動世代文字列（接続中は非空） |
| `peers[].connection_id` | Control Server の単調増加接続識別子（接続中は `>= 1` の整数） |
| `peers[].variables[]` | `{"name", "type", "role", "writable", "builtin", "unit", "min", "max", "step", "description", "enum", "availability"}` |
| `peers_omitted`、`variables_omitted` | 上限を超えたので入れていない participant と変数の数 |
| `operations` | 操作（下の `operation` から `type`、`stream_seq`、`run_id` を除いたもの。サーバーが初めて見た順） |
| `operations_from_seq` | サーバーが受け取る操作のうち、この番号（`seq`）以上のものは、全部 `operations` に入っている（0 なら、サーバーが見た操作の全部）。シナリオ自身の書き込みの操作は、サーバーに届かない（下の `operation`） |
| `operations_open_omitted` | サーバーが覚えきれなかった未確定の操作の数（ふつうは 0） |

| `state` | 意味 |
|---|---|
| `connecting` | Control Server に接続しようとしている（切断されて再接続している間も） |
| `ready` | 読み書きできる |
| `failed` | 接続できなかった、拒否された |
| `ended` | 実行が終わった。最後に読めた値が残っている |

- ECU が変数を宣言しない実行は、一覧が空の `ready` です。読む側は、知らない `state`（バージョン 5 の `off` など）を `ready` とみなしません。
- `reason` は、`ended` では、実行の終わりより前に接続が切断されていたとき（値が終わりのものより古いかもしれない）だけ入ります。
- `peers[].connected` は、その ECU がいま接続しているかです。`peers[].step0_eligible` は、その ECU が Step-0 初期パラメーターの対象（必須の制御対象 ECU）かどうかを示します（optional・無効・制御非対応の participant は接続済み・表示済みでも `step0_eligible: false` です）。
- `initial` は新規起動時の初期カタログ成立を判定するための項目で、起動後に ECU が再接続しても開始後の通常表示は無効化しません。`initial.state` が `"failed"` のとき、`initial.code` は `missing-agent`、`not-confirmed`、`incompatible`、`ended`、`catalog-limit`、`catalog-invalid`、`connection-changed`、`protocol` の 8 値のいずれかです（`peer` は空でない participant 名または `null`、`reason` は文字列または `null`）。
- `type` は `bool`、`integer`、`real`、`enum` です。
- `role` は `input`（実行中も書ける）、`parameter`（最初のステップの前だけ書ける）、`output`（読むだけ）です。`writable` は `role` が `output` でないことです。
- `builtin` は vehicle-sil が自動で足す変数（`ecu.connected`、`peer.*`、`j1939.*`、`can.*`、`lin.*`、`eth.*`）なら `true`、ECU のアプリが宣言した変数なら `false` です（照合の結果の `participants[].variables[].builtin` と一致します）。
- `min`、`max`、`step`（編集の刻み幅の目安）は数か `null` です。
- `enum` は、`type` が `enum` のとき `[{"name", "value"}]`、ほかは `null` です。
- `availability` は、ECU がいまその変数を使っているかです。`unknown`、`active`、`inactive` のどれかです（下の「利用状態」）。
- `operations` に入るのは、サーバーが覚えている未確定の操作の全部と、最後の 32 件です。途中から開いた画面と、再接続した画面のためです。
- participant が接続するたびに一覧が変わるので、`variables` の通知は、短い間の変化をまとめて送ります。

結果を待っている操作があるクライアントは、再接続した後の `hello`（か `api/session`）の要約で、次のように見分けます。

| `operations` にあるか | 番号 | 状態 |
|---|---|---|
| ある | | その状態。未確定なら、後で `operation` の通知が届く |
| ない | `operations_from_seq` 以上 | まだ届いていないだけ |
| ない | `operations_from_seq` より小さい | 切断されている間に確定していて、結果（`operation` の通知）はもう届かない |

最後の行は、`operations_open_omitted` が 0 のときです。1 以上のときは、確定したかどうかもわかりません。ライブラリは、この最後の場合を `no-answer` にします。

### 利用状態（変数の `availability`、`availability` の通知）

ECU は、動いている間に、いま変数のそれぞれを使っているかを言えます。たとえば、最初のステップで設定を読んだ後です（[docs/control-api.md](../../docs/ja/control-api.md#変数の利用状態) の「変数の利用状態」）。画面は、使っていない変数を、薄くするなどして別に見せられます。利用状態は知らせるだけのものです。変数の書き込み、読み取り、watch は、利用状態によらず同じです。

| `availability` | 意味 |
|---|---|
| `unknown` | ECU がまだ決めていない（ふつうは最初の数ステップ）。いつもどおりに表示する |
| `active` | 使っている。利用状態を報告しない変数は、どれも `active` |
| `inactive` | ECU のいまの構成では使っていない |

- 要約の変数の `availability` は、いまの状態です。再接続した後の `hello` の要約には、そのときの状態が入っています。
- `availability` の通知は `{"type": "availability", "stream_seq", "run_id", "peers": {"<participant>": {"<変数>": "<状態>", ...}}}` です。状態が変わった participant ごとに、利用状態を報告する変数の全部の状態が入り、その participant について前に届いたものを置き換えます。短い間の変化はまとめて送り、変数を watch しているかによらず、全部の接続に送ります。
- その変数が載った `variables` の通知（か `hello`）の後に届きます。上限で要約から外した participant と変数は入りません。
- participant がシミュレーションから抜けても、Control Server との接続が切れても、状態は変わりません。ECU が最後に言ったままです（接続のことは `peers[].connected` と `state` が言います）。participant の新しいプロセスは、変数が宣言した状態から始まります。

### 値（`watch`、`unwatch`、`values`）

画面は、認証の後に次を送ります。

- `{"type": "watch", "id": <integer from 0 to 2^53>, "variables": "all" or [{"peer", "name"}, ...], "period_ms": <integer>}`: 変数の値の受信を始めます。
- `{"type": "unwatch", "id": <id>}`: やめます（ない `id` は何もしません）。

| `watch` のフィールド | 内容 |
|---|---|
| `id` | その接続の中で watch を指す番号。同じ `id` をもう一度送ると置き換える |
| `variables` | `"all"` か、名前で挙げた変数。名前で挙げられるのは `limits.watch_variables`（2000）個まで |
| `period_ms` | `limits.watch_period_ms_min`（20）から `limits.watch_period_ms_max` まで（省くと下限） |

- 接続ごとの watch は `limits.watches`（16）個までです。超えたものと形の違うものは、`error`（`invalid-watch`、`too-many-watches`）で、接続は続きます。
- **1 通は 256 KiB までで、これを超える 1 通を送ると、サーバーは `error` を返さずに接続を閉じます（閉じるコード 1009）。** 長い名前を多く挙げるときは、送る前に大きさを確認し、超えるなら `"all"` を頼むか、watch を分けます（ライブラリは `"all"` に替えます）。同じものを送り直すと、また閉じられます。
- 接続が切断されると、その接続の watch は全部なくなります（再接続したら送り直します）。
- watch は実行をまたいで続きます。実行がないとき、変数の状態が `ready` と `ended` のどちらでもないとき、いまの実行にない変数（その分だけ）には、何も届きません。いまの実行にない名前を挙げてもエラーではありません（実行の前に watch できます）。

サーバーは `{"type": "values", "watch_id", "run_id", "sim_ms", "sim_ns", "time_epoch", "paused", "holding"?, "peers": {"<peer>": {"sample_ms", "sample_ns"?, "sample_connection_id"?, "sample_seq"?, "values": {"<name>": <value>}}}}` を送ります。

**いつ届くか**

- watch の直後に 1 回、その後は `period_ms` ごとに、**前に送ったものから変わったときだけ**届きます（値を読んだステップが進んだ、`sim_ms` か `paused` が変わった）。止まっている間は、値が変わらなければ届きません。
- 実行が始まったとき、変数の状態か一覧が変わったとき（`variables` の通知）、実行が終わったときは、`period_ms` を待たずに送ります。
- ある実行の `values` は、その実行の `variables` の通知（か `hello`）より後に届きます。
- 実行が終わると（1 秒未満の `--speed max` 高速実行を含む）、ランチャーは各 participant の最終確定スナップショットを切断後も有限時間の終了ドレイン中保持し、GUI サーバーは `state: "ended"` の `variables` を送る**前**に有効な `watch` 購読へ最終 `values`（`paused` は `false`）を配信します。終わった後に始めた watch にも保持された最終値が 1 回届きます。

**値の形**

- `sample_ms` は、その participant の値を読んだステップの仮想時間です。
- `sample_connection_id`（任意の非負整数。`GET api/app` および WebSocket `hello` の `features` に `"sample-provenance-v1"` として通知）は、そのキャッシュ済み標本を取得した接続の Control Server `connection_id` です（出所未付与または切断時の標本は `0`）。取得時の接続に固定され、同一世代の再接続後に新しい `variables.peers[].connection_id` で後付け上書きされることはありません。
- 値は、bool は真偽、整数と列挙は数、実数は数で、有限でない実数（NaN、無限大）は `null` です。2^53 を超える整数は、JSON の数として正確でないことがあります。
- まだ 1 回も値を読んでいない participant は `peers` にありません。
- 値は「最後の値」です。全部の値の列ではありません（速いシミュレーションでは、間のステップの値は届きません）。サーバーは、watch されている participant の値だけを、頼まれた頻度でランチャーから読みます。履歴はサーバーが持たないので、必要な画面が自分で持ちます。

**`paused` と `sim_ms`**

`paused` と `sim_ms` と値は、**1 回の読み取りのもの**です。サーバーは、watch している participant の値と仮想時間を、Control Server の 1 回の呼び出し（`GetSnapshot`。[docs/control-api.md](../../docs/ja/control-api.md) の「時刻と値をまとめて読む」）で読み、`paused` はそのレスポンスのフラグ（`consistent`）から決めます。

| `paused` | シミュレーション | 値 | `sim_ms` |
|---|---|---|---|
| `true` | `sim_ms` で止まっている | その時刻の値。画面は「止まっている時刻の値」として見せられる | 止まっている時刻 |
| `false` | 動いている、終わっている、読む間に進んだ、のどれか | 最後の値 | 値と一緒に読んだ仮想時間 |

- `true` のとき、`sim_ns`（`sim_ms`）より前に始まったステップの値は全部入っていて、`sim_ns` より後のステップの値は 1 つも入っておらず、watch 対象の全 participant が同一の `(sim_ns, time_epoch, holding)` 読取り点を共有しています。
- `false` のとき、watch 対象の全 participant が同一の `(sim_ns, time_epoch, holding)` で読まれていればその読取り時刻と世代を返します（値は `sim_ns` より古くありません）。未読の participant がある場合や異なる `(sim_ns, time_epoch, holding)` が混在する場合は未確定として `sim_ms`・`sim_ns`・`time_epoch` は `null`、`paused` は `false`、`holding` は省略します（セッション最新時刻の後付けは行いません）。
- 最初のステップの前で止まっている間（`start_paused`）は、`sim_ms` 0、`sim_ns` 0、`time_epoch` は当該読取り世代、`paused` `true`、`holding` `true`（実行開始後または停止中でないときは省略）で、`peers` は空です。

ちょうど `sim_ms` に始まるステップの値は、入っているかどうか決まりません（止まっている間に、後から届くことがあります）。届いたら、同じ `sim_ms`、`paused` `true` で、値の違う通知がもう 1 回届きます。止まっている間、サーバーが読み直すのは、watch の `period_ms` と約 0.25 秒の長いほうの間隔です。間隔の長い watch では、その分だけ後になります。入っているかは、participant ごとの `sample_ms` でわかります。

`paused` が `true` になる条件と、`false` に変わる時点は次のとおりです。

- **前提（Control Server のもの）**: ECU が値をステップの中から送っているかぎりです。`ecu_main` で作った ECU はそうします。この前提が崩れると、ランチャーが警告 `control-link-late-values` を出し、`true` でも値が欠けていることがあります。
- 「ステップの値」は、その時刻より前に ECU が読んだ最後の値です。
- 実時間で動く participant（シミュレーションの時刻で動かないもの）の値には保証がなく、`paused` はその値を見ずに決まります。
- 切断された participant の値は、最後の値のままです（`variables` の `connected` で見ます）。
- **別々の呼び出しで読んだとき**: 1 つの watch の participant を別々の呼び出しで読んだとき（間隔の違う watch が同じ participant を見ているとき）は、どの participant も同じ時刻で止まっていると読めていて、その後のどの読み取りもその時刻で止まっていたときだけ `true` です。
- **`api/time` で再開かステップ実行を送ったとき**: サーバーは、それまでに読んだ値を「止まっている時刻の値」と扱うのをやめ、watch の次の間隔で読み直した結果で決め直します。通知が届くのは、その間隔で、前に送ったものと変わったときです。ランチャーがまだコマンドを受け取っていなければ、同じ時刻で止まったままと読めるので、`false` の通知は届きません。
- **ほかのクライアントが Control Server に直接再開やステップ実行を頼んだとき**: サーバーが次に読むか、時刻の通知（Control Server から約 0.1 秒ごと）で、止まっていた時刻より進んだ・終わったとわかるまで、止まっていた時刻の値が最後の通知のままです。わかった後は、値を読めなくても、watch の次の間隔で `false` の通知が届きます。

読み取りがうまくいかないときは、次のようになります。

- **レスポンスの上限に入らない**: watch している participant の値が、Control Server の 1 つのレスポンスの上限（4 MiB）に入らないときは、入らなかった呼び出しの participant を半分ずつに分けて読みます（サーバーのログに警告を出します）。分けて読んでも、どの呼び出しも同じ時刻で止まっていると応答すれば `true` です。
- **1 つの participant で上限を超える**: 1 つの participant の値だけで上限を超えるときは、その値を読みません（ログに警告。その participant が別のプロセスに替わるか、変数が変わるまで）。その participant を含む watch の `paused` は `false` のままです。
- **読めないことが続く**: 値を読めないこと（Control Server が期限までに応答しない、など）が 3 回続くと、変数の状態は `ready` のまま、`reason` に理由が入った `variables` の通知が届きます（値は最後に読めたもの）。読めるようになると、`reason` は `null` に戻ります。

### 書き込み（`api/write`、`operation`）

`POST api/write` `{"run_id": <run id>, "instance": <server instance>, "writes": {"<peer>": {"<name>": <value>}}, "targets": {"<peer>": {"incarnation": <string>, "connection_id": <integer>}}, "at_ms": <integer>, "late": "reject" | "apply"}` → `{"run_id", "operation", "all_queued", "operation_record"?}`

| フィールド | 内容 |
|---|---|
| `run_id`（必須） | 書き込みを向ける実行の id（要約の `id`） |
| `instance`（必須） | `api/app`・`hello`・`api/run` のサーバー `instance`。一致しなければ 409 `session-changed` |
| `writes` | 変数の型に合わせた値。1 回のリクエストは `limits.writes_per_request`（256）個まで |
| `targets`（必須） | 操作作成時に取得した participant ごとの対象識別子 `{incarnation, connection_id}`（`writes` と完全に一致するキー、非空 `incarnation`、整数 `connection_id >= 1`。名前だけのフォールバックなし） |
| `at_ms` | 反映する仮想時間（0 から `limits.write_at_ms_max`）。省くか `null` のときは次のステップ |
| `late` | 届いたときにその時刻のステップがもう実行されていたときの扱い: `reject`（既定）か `apply` |

- **`run_id` と `instance`**: 両方必須です（欠落・空文字列・非文字列は 400 `invalid-field`）。`instance` が現在のサーバーの `instance` と違うとき、または `run_id` が動いている実行の id と違えば、409 `session-changed` で拒否し、何も書きません。ある実行やサーバープロセスを見ながら送った書き込みが、切り替わり後に誤って書かれないようにするためです。拒否されたら、いまの実行の変数を見てから書き直します。
- **`targets`**: すべての `POST api/write`（および `writes` を含む `POST api/runs/<run_id>/step-and-read`。`writes` 省略時は省略）で `writes` と一致するキーの指定が必須です。クライアントは操作作成時に `variables.peers[]` から `{incarnation, connection_id}` を固定し、送信直前に新しい世代へ差し替えません。サーバーは名前だけのフォールバックを行わずに Control Server へ転送し、複数 participant のうち片方が再起動・再接続して不一致になっても、有効な participant は継続し、古い対象だけ `invalid`（`applied_writes: 0`、新しい世代へは送信 0 件）で確定します。
- **`writes` の値**: `bool` は `true` / `false`、`integer` は符号付き 64 ビット整数（`-2^63` から `2^63 - 1`）です。浮動小数点表記（例: `1.0`、`1e20`）は `±2^53`（`±9007199254740992`）以内の厳密な整数値に限り受理され、それ以外は 400 `invalid-field` で拒否されるため、**整数表記を使ってください**。`real` は有限の数、`enum` は項目の値（数）か項目の名前（文字列）です。`min` と `max` があれば、その範囲（両端を含む）にします。
- サーバーは、変数の一覧と照合して、合わないものを 400 で拒否します（`invalid-field`、`unknown-variable`、`not-writable`）。1 つでも合わなければ、全部を送りません。
- **`at_ms`**: その時刻以後に始まる最初のステップで反映されます。`POST api/write` と `POST api/runs/<run_id>/step-and-read` のどちらでも、`at_ms: null` は `at_ms` の省略と同じ（次のステップで反映）として扱います（`step-and-read` では `at_ms: null` は `writes` 非空の要件を発動しません）。一方、`late` は省略専用（明示的な `null` は 400 `invalid-field`）で、`POST api/time` の `run_until` の `at_ms` は必須かつ非 `null` です。
- **`late`**: `reject` は、反映せず、結果が `late` になります。`apply` は、次のステップで反映し、結果の `late` が `true` になります。
- 1 回のリクエストの書き込みは、participant ごとに、同じステップでまとめて反映されます。ランチャーへの操作登録は届いた順に直列で行い、各 ECU のキュー到達待ちは並列に行うため、応答しない ECU がほかの ECU への書き込みを塞ぎません。
- レスポンスは、すべての対象 ECU が `sent` を抜けた時点（`queued` または確定、`WAIT_FOR_QUEUED`）で返ります。反映されたかは `operation` の通知で届き、レスポンスより先に届くこともあります。
- `all_queued` は応答時点ですべての対象 ECU が `queued` または `applied` と確認できたときに `true` です。`operation_record`（省略可）は応答時点でサーバーが保持している `OperationRecord` スナップショット（`{seq, state, done, peers}`、履歴から追い出された等で使えない場合は省略）を載せ、HTTP 応答と WebSocket の `operation` の到着順によらず ECU ごとの受付・拒否診断を単調結合で保持できるようにします（より進んだ WebSocket 状態を巻き戻さない）。受付（`all_queued: true` と有効な `operation` 番号）と適用（最初のステップでの `applied`）は別です。`all_queued` が `false`、`operation` 欠落、または応答消失のときは一部の対象に受付済みの値が残っている可能性があるため、自動再開・自動再送・自動停止はせず、状態と `operation` を確認して実行を停止し、新しい実行でやり直してください。
- 初期パラメーター設定中に別タブや外部クライアントから同じ実行の時間を並行操作する場合の順序は保証されません。

止まっている間の書き込みは、次のようになります。

- 最初のステップの前で止まっている間（`start_paused`）に書いたものは、時刻 0 のステップで反映されます（`parameter` も書けます）。
- 一時停止してから書くときは、`at_ms` を止まっている時刻より後にします。その時刻のステップは、もう実行した ECU があるためです（ランチャーのルール: [docs/control-api.md](../../docs/ja/control-api.md)）。
- 止まっている時刻そのもの（か、それより前）を指定した書き込みは、いったん `queued` になり、ECU の次のステップで `late` に確定します（`late: "apply"` なら、そのステップで反映されます）。

`{"type": "operation", "stream_seq", "run_id", "seq", "state", "done", "peers": {"<peer>": {"state", "applied_at_ms", "late", "reason", "applied_writes", "failed_write"}}}`

participant ごとの `state` は次のとおりです。

| `state` | 確定か | 意味 |
|---|---|---|
| `sent` | 途中 | ランチャーが ECU へ送った |
| `queued` | 途中 | ECU が受け取った |
| `disconnected` | 途中 | |
| `applied` | 確定 | `applied_at_ms` のステップで反映した |
| `late` | 確定 | |
| `rejected` | 確定 | ECU の setter が失敗した |
| `cancelled` | 確定 | 完了前にシミュレーションが終わった（`applied_writes`: 未反映が確定なら `0`、既知の部分反映なら正の整数、不明なら `null`。`failed_write` は `null`） |
| `invalid` | 確定 | ECU が拒否した: 最初のステップの後の `parameter` など（`reason` に理由） |
| `busy` | 確定 | |
| `unknown` | 確定 | 反映されたかわからない |

- `applied_writes` と `failed_write` は、Control Server の `TargetResult` の値をそのまま渡したものです。participant の書き込みのうち先頭から反映された数と、`reason` が言っている書き込みの位置（0 から）です。participant の書き込みは、`api/write` のリクエストのうちその participant への書き込みを、書いた順に並べたものです。わからないとき、言われないときは `null` です—反映数が不明な `cancelled` を含みます（`null` を `0` として扱わず、`applied_writes === 0` が明示されない限り `cancelled` を未反映確定とみなさないでください。[docs/ja/control-api.md](../../docs/ja/control-api.md#書き込みが反映される時点) の「書き込みが反映される時点」）。
- 全体の `state`: 途中は `sent`（まだ受け取っていない ECU がある）か `queued` です。確定（`done` が `true`）したら、全部の participant が同じならその状態、違えば `mixed` です。確定した操作は変わりません。
- 状態が変わるたびに、全部の接続へ送ります（ほかのクライアントが Control Server に直接書いた操作も届きます）。シナリオ自身の書き込みの操作は届きません。GUI サーバーが Control Server から受け取らないからです。
- 受信の遅い接続でも、`operation` は落としません。ただし、その接続の待ち行列があふれて `resync`（`hello` からの送り直し）になったときは、要約の `operations`（未確定の操作と、最後の 32 件）にあるものだけが届き直します。それより前に確定した操作の結果は、その接続には届きません（どれがそうかは、要約の `operations_from_seq` でわかります）。
- 実行が終わるまでに確定しなかった操作は、サーバーが `unknown`（`reason`: `the run ended before the result came`）で確定させて送ります。
- 未確定の操作が 256 件を超えて、サーバーが古いものを覚えていられなかったとき（要約の `operations_open_omitted`）も、その操作の変化が届けば `operation` で送ります。確定しないまま実行が終われば、終わりに `unknown` を送ります（そのときは `peers` が空です）。
- 実行が終わるのと同時にランチャーが受け取った書き込みは、レスポンスで番号を返し、`unknown` で確定させて送ります。
- GUI サーバーと Control Server の接続が切断されている間に確定した操作と、Control Server が GUI サーバーへ送りきれなかった変化は、再接続したとき（送りきれなかったとわかったとき）に読み直して送ります。

## ライブ CAN トレース

`record_can: true` を指定して実行を始め、ランチャーが `can-live` に対応しているとき（[docs/ja/simulation-events.md](../../docs/ja/simulation-events.md)）、GUI サーバーはランチャーの `can_status`、`can_batch`、`can_dropped` イベントを汎用 `event` メッセージとして配信せず、実行ごとの上限付きリングバッファへ取り込みます。例は `ws-can.json` です。

### 状態（`session.can`、`can_status`）

`session.can`（`hello`、`session`、`api/session` に含まれる）、`can_monitor.can`（`hello`、`api/can-monitor` に含まれる）、および `{"type": "can_status", "stream_seq", "run_id", "can", "monitor"?}` は同じ `CanSummary` の形を持ちます:

`{"state", "reason", "networks", "total_frames", "kept_frames", "oldest_seq", "latest_seq", "ring_log_backed", "dropped"}`

| フィールド | 内容 |
|---|---|
| `state` | `"off"`、`"waiting"`、`"recording"`、`"ended"` のいずれか |
| `reason` | `state` が `"off"` のときだけ非 `null`: `"not-requested"`、`"unsupported"`（ランチャーが `can-live` 未対応）、`"no-can-networks"` |
| `networks` | `can_frames` の `net_idx` が参照する CAN ネットワーク名の配列 |
| `total_frames` | この実行または外部モニターセッションで観測されたフレームの総数（`kept_frames + dropped.total`、シミュレーション実行では `GET api/runs/<run_id>/can/summary` の `retention.total_frames` と一致） |
| `kept_frames` | 現在サーバーのリングバッファに保持されているフレーム数 |
| `oldest_seq` | サーバーのリングバッファに残っている最小の `frame_seq`（`kept_frames` が 0 なら `null`） |
| `latest_seq` | この実行で採番された最大の `frame_seq`（フレーム受信前は `0`） |
| `ring_log_backed` | ランチャーが `can_status` で正の C++ `CanRingLog` バイト上限を通知したとき `true`（この場合 `dropped.buffer` は WS 末尾バッファの押し出しのみを表し、完全な履歴は `CanRingLog` / `.canlog` に残る）。それ以外は `false` |
| `dropped` | `{total, queue, stream, untimed, buffer, by_network}`（`total` は欠落した時刻付きフレーム数 — `queue`、`stream`、`buffer`、または正規シーケンス欠番を含み `untimed` は除く — で `retention.dropped_frames` と一致。`by_network` は `total > 0` または `untimed > 0` のネットワークごとの `{total, queue, stream, untimed, buffer}`） |

- `dropped.queue`: ランチャーの固定長キャプチャリングで上書きされたフレーム数。
- `dropped.stream`: ランチャーの読み込み側が遅いため `can_batch` から省かれたフレーム数。
- `dropped.untimed`: SIL Kit が `timestamp < 0` で渡したため除外されたフレーム数。
- `dropped.buffer`: GUI サーバーの上限付きリングバッファ（`limits.can.max_frames`、`limits.can.max_frames_per_network`、`limits.can.max_bytes`）により破棄または追い出されたフレーム数。
- `can_status` は `stream_seq` で順序付けられ、`state`、`reason`、`networks` のいずれかが変わったとき（`can_status` イベント受信時、および最初の `can_batch` で `"waiting"` から `"recording"` に遷移したとき）に認証済みの全接続へ送られます。

### フレームの配信（`watch_can`、`unwatch_can`、`can_frames`）

WebSocket 接続は認証後にオプトインできます:

- `{"type": "watch_can", "after_seq": <integer >= 0>, "period_ms": <integer >= 1>, "run_id": <string | null>}`: CAN フレームの配信を開始または更新します（`after_seq` の既定は `0`、`period_ms` の既定は `limits.can.ws_period_ms_default` の `100` で、`limits.can.ws_period_ms_min`〜`limits.can.ws_period_ms_max` の `50`〜`5000` に丸められます。任意の `run_id` が現在のセッション id と一致しない場合は `after_seq` を `0` にリセットします）。形や型が不正なら `error`（`code: invalid-watch`、`detail: null`）を返し、接続は維持します。
- `{"type": "unwatch_can"}`: この接続への CAN フレーム配信を止めます（購読していなければ何もしません）。
- 変数の watch と同様、`watch_can` は同じ WebSocket 接続上で実行をまたいで継続し（実行が切り替わるとカーソルを `0` に戻す）、接続が閉じると消えます。

購読中の接続には、サーバーが `{"type": "can_frames", "run_id", "networks", "frames", "dropped", "client_dropped", "kept_frames", "oldest_seq", "latest_seq", "has_more"}` を送ります（`stream_seq` の対象外）:

| フィールド | 内容 |
|---|---|
| `run_id` | このバッチが属する実行の識別子 |
| `networks` | `frames` 内の `net_idx` に対応するネットワーク名テーブル |
| `frames` | 7 要素のコンパクトタプル `[frame_seq, at_ms, net_idx, id, flags, dlc, data_hex]` の配列（最大 `limits.can.ws_batch_frames` 件） |
| `dropped` | サーバー・ランチャー側のドロップ集計（`session.can.dropped` と同じ形） |
| `client_dropped` | 受信が遅いこの WebSocket 接続について、未送信滞留上限 `limits.can.ws_batch_frames * 8` を超えたため読み飛ばされた生存保持フレーム数 |
| `kept_frames` | サーバーのライブ末尾リングバッファに現在保持されている正確なフレーム数 |
| `oldest_seq` | サーバーのライブ末尾リングバッファに現在残っている正確な最小 `frame_seq`（`kept_frames` が 0 なら `null`） |
| `latest_seq` | この実行でサーバーが採番した最大の `frame_seq` |
| `has_more` | このバッチの後にも保持中のフレームが残っていれば `true` |

各タプル `[frame_seq, at_ms, net_idx, id, flags, dlc, data_hex]` の意味は次のとおりです: `frame_seq`（実行内で 1 から単調増加するサーバー側連番）、`at_ms`（有限の仮想時刻 ms または `null`）、`net_idx`（`networks` への 0 始まり添字）、`id`（生の 11-bit または 29-bit CAN 調停 ID）、`flags`（ビットマスク: `1` 拡張 ID、`2` RTR、`4` CAN FD）、`dlc`（`0`〜`15`）、`data_hex`（大文字 16 進ペイロード。RTR または 0 バイトでは `""`）。

- **遅いクライアントの隔離**: `can_frames` は `stream_seq` の外で、接続の送信キューが空いたときにだけ共有リングバッファから遅延生成されます。購読ごとに O(1) のカーソルしか持たないため、遅いクライアントでもサーバー上でフレームを複製・蓄積せず、`resync` も起こしません。
- **`client_dropped` の意味**: 接続のカーソルが `oldest_seq - 1` より後ろに遅れた場合、すでにサーバーのリングバッファから追い出されたフレーム（`dropped.buffer` に計上済み）はスキップして先へ進みます。そのうえでリングバッファ内に残っている生存保持フレームが接続ごとの滞留上限（`limits.can.ws_batch_frames * 8`、既定 `4096`）を超えている分だけを読み飛ばして `client_dropped` に数えるため、`client_dropped` と `dropped.buffer` は厳密に排他で重複計上しません。

### CAN 履歴の照会（`api/runs/<run_id>/can/*`）

先頭 4 つの読み取り専用 CAN 照会エンドポイントは、リクエストごとに自動選択される 3 層のデータソース上で単一の正規化レスポンスモデルを共有します: (1) 実行中は Control Server gRPC（`GetCanSummary`、`QueryCanFrames`、`GetCanBuckets`、`GetCanLatest`）経由でランチャーの C++ `CanRingLog` を直接参照、(2) 実行終了後はタイムラインと並んで `--keep-runs` 分保持される `.canlog` v1 バイナリファイルを直接参照、(3) gRPC も `.canlog` も無い場合はメモリ上の `CanTraceStore` ライブ末尾 / インライン `Timeline` JSON にフォールバックします。

J1939 再構成の 2 エンドポイント（`GET api/runs/<run_id>/can/j1939/messages` および `GET api/runs/<run_id>/can/j1939/messages/<seq>`）は、ライブ Control Server gRPC（`QueryCanJ1939Messages`、`GetCanJ1939MessageDetail`）またはキャッシュ済み `.canlog` C ABI v4 を介した C++ `TransferSniffer` 再構成エンジンのみで提供されます（Python 側の TP フォールバックはありません）。ライブ gRPC リングも `.canlog` サイドカーもない実行では `400 unsupported`、一時的なライブ gRPC 失敗や実行終了直後の `.canlog` 登録待ちでは `503 unavailable`（`detail.reason`: `"grpc-unavailable"` または `"closing"`）、不明な実行やスタンドアロン外部モニターでは `404 not-found` を返します。

| エンドポイント | クエリパラメーター | レスポンスの形 |
|---|---|---|
| `GET api/runs/<run_id>/can/summary` | なし | `{format, retention, networks}`（`retention`: `available`、`recording`、`closed`、`clean_close`、`max_bytes`、`retained_bytes`、`chunk_count`、`total_frames`、`retained_frames`、`dropped_frames`、`untimed_dropped`、`oldest_seq`、`latest_seq`、`oldest_at_ns`、`latest_at_ns`、`oldest_ms`、`latest_ms`、`networks`: ネットワークごとの `total_frames`、`dropped_frames`、`untimed_dropped`、`dropped_from_*`、`dropped_before_*`） |
| `GET api/runs/<run_id>/can/frames` | 省略可能: `network`（複数可）、`can_id`（複数可、10 進または `0x` 16 進）、`can_id_prefix`（数値一致・ゼロ埋め前方一致・非ゼロ埋め前方一致の 16 進接頭辞）、`extended`、`rtr`、`fd`、`pgn`（複数可）、`sa`（複数可）、`da`（複数可）、`da_kind`（`specific`\|`global`\|`none`）、`from_ns`/`from_ms`、`to_ns`/`to_ms`、`direction`（`forward`\|`backward`）、`after_seq`、`before_seq`、`limit`（`0..2000`、既定 `500`）、`scan_limit_chunks`（`1..256`、既定 `64`）、`decode`（`none`\|`summary`、既定 `none`） | `{retention, networks, items, has_more, scan_limited, cursor_seq, scanned_chunks, skipped_chunks, total_chunks_in_range, requested_evicted, codec_revision?}`（`items[]`: `{seq, at_ns, at_ms, network, id, id_hex, extended, dlc, data, rtr, fd, j1939, decode?}`、常に `seq` 昇順。`decode=summary` のとき `codec_revision` と `decode` を付与） |
| `GET api/runs/<run_id>/can/buckets` | 同フィルターに加え `bucket_count`（`1..500`、既定 `120`）、`scan_limit_chunks`、`after_seq` | `{retention, from_ns, to_ns, from_ms, to_ms, buckets, approximate, complete, cursor_seq}`（`buckets[]`: `{from_ns, to_ns, from_ms, to_ms, count, first_seq, last_seq}`） |
| `GET api/runs/<run_id>/can/latest` | 省略可能: `max_keys`（`1..65536`、既定 `4096`）、`decode`（`none`\|`summary`、既定 `none`） | `{retention, entries, overflow, codec_revision?}`（`entries[]`: 初出 `(network, extended, id)` 順の `{latest, prev_data, prev_dlc, count, last_interval_ms, last_at_ms, decode?}`。`overflow` は `max_keys` 到達後に登録済み ID の更新を継続しつつ除外した未登録 ID のフレーム件数。`decode=summary` のとき `codec_revision` と `entries[].latest.decode` を付与） |
| `GET api/runs/<run_id>/can/j1939/messages` | 省略可能: `network`、`pgn`、`pgn_prefix`、`sa`、`da`、`da_kind`（`specific`\|`global`\|`none`）、`transport`（`single`\|`bam`\|`rts_cts`）、`status`（`complete`\|`in_progress`\|`incomplete`\|`aborted_by_sender`\|`aborted_by_receiver`\|`timed_out`\|`replaced`\|`lost`\|`refused`\|`evicted`\|`orphan`）、`from_ns`/`from_ms`、`to_ns`/`to_ms`、`direction`（`forward`\|`backward`）、`after_at_ns`/`after_seq`、`before_at_ns`/`before_seq`、`limit`（`0..2000`、既定 `500`）、`scan_limit_chunks`（`1..256`、既定 `64`）、`decode`（`none`\|`summary`、既定 `none`） | `{retention, networks, items, has_more, scan_limited, cursor_at_ns, cursor_seq, scanned_chunks, skipped_chunks, total_chunks_in_range, requested_evicted, skipped_non_j1939_frames, codec_revision?}`（`items[]` は厳密に `(at_ns, first_seq)` 昇順。未完了行は常に空の `data` と `length: 0`。`decode=summary` のとき `codec_revision` と `items[].decode` を付与） |
| `GET api/runs/<run_id>/can/j1939/messages/<seq>` | なし（`seq` は 1 始まりの正準 `first_seq`） | `{retention, networks, found, evicted, partial_frames_evicted, message, frames}`（`frames[]`: 記録時系列の `{frame, role, tp_seq, retransmit, conflicting, bad_packet, from_responder, direction}`） |

### 保存済み CAN ログの ASC エクスポート（`api/runs/<run_id>/can/exports`）

所有権検証済みの `.canlog` サイドカーを持つ完了済み実行は、2 フェーズ方式で Vector ASC（`.asc`）へエクスポートできます。先に確定済みの件数・ソース欠落・変換ロスレポートを受け取り、続けて厳密な `Content-Length` 付きでファイル本体をストリーミング取得するため、途中エラーによる無言の切り詰めやブラウザ側での巨大メモリ確保を避けられます。

| エンドポイント | リクエスト | レスポンス |
|---|---|---|
| `POST api/runs/<run_id>/can/exports` | 任意の JSON 本文（`CanExportCreateRequest`）: `{format?: "asc", networks?, can_ids?, extended?, rtr?, fd?, pgns?, sas?, das?, da_kind?, from_ns?, to_ns?, from_ms?, to_ms?, on_unsupported?: "error" \| "skip"}` | `{instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report}`（`report` は `ExportReport.to_dict()` から `source_path` / `output_path` を厳密に除外した形） |
| `GET api/runs/<run_id>/can/exports/<export_id>` | Bearer 認証付きダウンロード | `text/plain; charset=utf-8`（厳密な `Content-Length`、`Content-Disposition: attachment; filename="<safe>.asc"`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`） |
| `GET can-exports/<ticket>/<filename>` | ブラウザの `<a download>` 向けケーパビリティ URL（Bearer ヘッダー不要。Host/Origin ガード・定数時間チケット照合・安全な ASCII ファイル名完全一致を検証） | 上記と同じ `FileResponse` 添付ヘッダーで直接ストリーミング |

- **拒否条件と一時領域上限**: 実行中のランは `409 run-active`、`.canlog` を持たないインラインタイムラインや終了済み実行は `400 unsupported`（`detail.reason`: `"inline-timeline"` / `"no-can-log"`）、不明な実行や期限切れ・追い出し済みエクスポートは `404 not-found`、`from_ns`/`from_ms` 同時指定や逆転範囲は `400 invalid-field`、`on_unsupported: "error"` での非対応フレームは `422 export-format-error` を返し、一時ファイルは即時削除します。一時ファイルは最大 8 件・合計 512 MiB・TTL 120 秒の LRU ストアで管理され、サーバー終了時にすべて削除されます。

### スタンドアロン外部 CAN モニター（`api/can-monitor`）

ランチャーが `can-monitor` feature に対応しているとき、クライアントはシミュレーション実行を起動せずに、受動的なスタンドアロン CAN モニター（`vehicle_sil_launch monitor`）をローカルの外部 SIL Kit レジストリへ接続できます:

| エンドポイント | リクエスト本文 | レスポンス |
|---|---|---|
| `GET api/can-monitor` | — | `{instance, monitor}`（`CanMonitorSummary \| null`） |
| `POST api/can-monitor` | `{registry_uri, networks, participant_name?}` | `{instance, monitor}`（`CanMonitorSummary`） |
| `POST api/can-monitor/stop` | `{}`（省略・空本文も可） | `{instance, monitor}`（`CanMonitorSummary \| null`） |

- **リクエスト検証（`POST api/can-monitor`）**: `registry_uri` はループバックの `silkit://<loopback-host>:<port>`（ポート `1`〜`65535`）またはループバック省略記法（`127.0.0.1:<port>`、`localhost:<port>`、`[::1]:<port>`、`:<port>`。`silkit://127.0.0.1:<port>`、`silkit://localhost:<port>`、`silkit://[::1]:<port>` に正規化）を受け付け、`0.0.0.0`、`[::]`、非ループバックホスト、他スキーム、userinfo、パス、クエリ、フラグメント、制御文字は拒否します。`networks` は制御文字を含まない空でない一意な文字列を `1`〜`32` 個、任意の `participant_name` は省略のみ可（制御文字を含まない空でない文字列）。不正な値や未知のフィールドは `400 invalid-field` を返します。
- **通常実行との排他（`409 already-running` / `409 can-monitor-active`）**: シミュレーション実行または別のスタンドアロン外部モニターが稼働中のとき、`POST api/can-monitor` は `409 already-running` を返します。逆に外部モニターが稼働中のときは `POST api/run` と `POST api/prepare` が `409 can-monitor-active` を返し、`allowed.start` も `ok: false`・`reason: "can-monitor-active"` になります。
- **機能ゲート（`400 unsupported`）**: ランチャーの `version --json` に `"can-monitor"` が含まれない場合、`POST api/can-monitor` は `400 unsupported` を返します。
- **要約と WebSocket 通知**: `CanMonitorMeta` は `{id, registry_uri, networks, participant_name, state, error}`（`id`: `"can-monitor-<n>"`、`state`: `"connecting" | "recording" | "ended" | "failed"`、`error`: 文字列または `null`）、`CanMonitorSummary` はこれに `can`（`CanSummary`）を加えた形です。状態変化時は `run_id: monitor.id`、`can`、`monitor: CanMonitorMeta` を持つ `can_status` を全接続へ送信し、外部モニターが有効（または直近）の CAN ソースである場合は `hello` に `can_monitor: CanMonitorSummary | null` を含めます。`watch_can` を購読中の接続には有効なソースから `run_id` をモニター ID とする `can_frames` が届き、時刻なしの外部フレームは 7 要素タプルの `at_ms` が `null` で届きます。
- **正常停止**: `POST api/can-monitor/stop` は `vehicle_sil_launch monitor` へ標準入力 `{"command":"stop"}` + EOF を送り（タイムアウト時はシグナル・プロセスグループ終了へフォールバック）、稼働中のモニターがなくても冪等に 200 を返します。

### ランタイム CAN／J1939 信号デコード（`api/can-codecs*`）

GUI サーバーは、サーバー単位・ネットワーク（バス）単位の C++ `vehicle_sil::can_codec::CodecRegistry`（`vehicle_sil_can_log_c` ABI v5 以降）を保持します。登録した定義は Run 切替をまたいで維持され、ライブ実行・`.canlog` リプレイ・スタンドアロン外部パッシブモニター・ブラウザ読込のローカル `.timeline.json` 縮退表示のすべてで選択行を同一経路でデコードします。

| エンドポイント | リクエスト | レスポンス |
|---|---|---|
| `GET api/can-codecs` | 任意のクエリ `network` | `{instance, available, reason, codec_revision, networks, items, sync_warnings}`（`CanCodecInfo`: `{id, network, filename, format, source_kind, origin, file, message_count, raw_count, j1939_count}`。`origin` は `"config"` または `"user"`） |
| `POST api/can-codecs/register` | `{network, file, format?, mode?}` または `{network, filename, text, format?, mode?}` | `{instance, codec_revision, codec, warnings}` |
| `POST api/can-codecs/unregister` | `{id}`、`{network}`、`{all: true}` のいずれか 1 つ | `{instance, codec_revision, removed_ids}` |
| `POST api/can-codecs/decode` | `{kind: "raw", network, can_id, extended, rtr?, data}` または `{kind: "j1939", network, pgn, sa, da?, transport?, status?, expected_length?, data}` | `{codec_revision, kind, network, matched, status, transfer_status, source_id, filename, definition, payload_length, expected_length, reason, signals}` |
| `POST api/can-codecs/decode-batch` | `{items: [...], max_signals?: 1..64}`（0〜2,000 件の `CanCodecDecodeRequest`、既定 `max_signals: 6`、本文上限 4 MiB） | `{codec_revision, items: [CanRowDecodeSummary \| null, ...]}`（単一 C ABI `decode_summary_batch` による入力順 1 対 1 対応） |

- **形式と安全性**: `--root` 相対の `file` は隠しセグメント（`.` 始まり）やシンボリックリンク脱出のない通常の `.yaml`/`.yml`/`.dbc`/`.json` に限定されます（`400 invalid-path`/`outside-root`、`404 file-not-found`）。テキスト・ファイルサイズは 4 MiB 上限です（`413 too-large`）。DBC は UTF-8 または Windows-1252、YAML／JSON は UTF-8 のみ受け付けます。
- **競合とマルチプレクスのエラー**: 同一バス上の重なりは登録時に `409 codec-conflict` で原子的に失敗し、`detail.conflicts` に両方のファイル名と定義名を返します。未対応の DBC マルチプレクス（`M`/`m0`/`m1`/`m0M`/`SG_MUL_VAL_`）は `422 invalid-codec`（`detail.reason == "multiplexing-unsupported"`）で拒否します。
- **64 ビット精度と J1939 TP**: `signals[]` の 64 ビット整数フィールド（`raw`、`raw_min`、`raw_max`）はすべて文字列です。未完了の J1939 転送（`status != "complete"`）は `status: "transfer_incomplete"` と `transfer_status` を返し、`signals` は空配列です。契約の詳細は [docs/ja/j1939-codec.md](../../docs/ja/j1939-codec.md#ランタイム信号デコードyamldbcpython-sdkgui-rest-api) を参照してください。
- **構成コーデック自動同期と `codec_revision` フェンス**: `codec_revision`（`>= 0`）は有効なコーデックレジストリが変化するたびに単調増加します。保存済みファイルに対する `api/check`、`api/describe`、`POST api/config`、`api/run` の完了時、サーバーは `check --json` の `networks[].codecs` を `origin: "config"` として自動同期し、`(network, rel_path, mtime_ns, size_bytes, dbc_mode)` フィンガープリントが一致するファイルは再登録せず `codec_revision` も進めません。構成ファイル切替時は `"user"` コーデックを維持したまま古い `"config"` コーデックを掃除し、明示的に `unregister` された `"config"` コーデックは構成切替または手動再登録まで自動再登録を抑止します。パス不正・`"user"` との競合・構文エラーは `sync_warnings`（`{network, file, code, message}`）に記録し、照合や実行は妨げません。

## シナリオ

ランチャーの `run --scenario` と `check --scenario`（[docs/scenario.md](../../docs/ja/scenario.md)）を、画面から使う API です。ランチャーに feature `request` が要ります（このサーバーのどのリクエストも同じです）。例は `scenarios.json`、`check-scenario.json`、`ws-scenario.json`、`error-scenario-not-listed.json`、`error-scenario-running.json` です。

### シナリオの一覧（`api/scenarios`）

`GET api/scenarios?file=<configuration file>` は、既定では設定ファイルの隣のディレクトリ `scenarios` 直下の `.yaml` と `.yml` を返し、`--root` の `vehicle-sil.yaml`（`vehicle_sil_project: 2`）に `paths.scenarios` がある場合はそのルート相対ディレクトリ群直下の `.yaml` と `.yml` を返します（ディレクトリごとに名前の順。合計 200 個まで）。`file` は `api/check` と同じ検査を通ります。

| フィールド | 内容 |
|---|---|
| `directory` | そのディレクトリ（root からの相対） |
| `found` | ディレクトリがあるか |
| `scenarios` | `[{path, name, title, size}]`（`path` は root からの相対。`title` はファイルがシナリオに付けた `name:`。なければ `null`） |

- 一覧に入れないもの: `.` で始まる名前、サブディレクトリ、通常のファイルでないもの（シンボリックリンクを含む）、`:` や `\` を含む名前、255 文字を超える名前。
- `scenarios` か、その上のディレクトリ（root の下）がシンボリックリンクなら、`found` は `false` です。

### シナリオを保存する（`POST api/scenario`）

`POST api/scenario {file, text, overwrite?}` は、`text`（UTF-8、1 MiB まで）を検証したうえで、`--root` 相対のシナリオパス `scenarios/<relative>.yaml`（`.yaml` のみ、`..`・`.` 始まりの隠しセグメント・シンボリックリンクディレクトリ・シンボリックリンク先ファイルは不可）へ原子的に書き込みます。`--no-save` 起動時は `403 save-disabled`、保存先がすでに存在し `overwrite` が省略または `false` のときは `409 already-exists` を返します。`--root` に触れる前に format 2 の YAML 1.2 Core シナリオ契約（`vehicle_sil_scenario: 2`）およびランチャーの単体 `check --json` で検証し、構文・時刻・パラメーター・テンプレート・points ファイルの誤りがあれば一時ファイルやディレクトリを一切残さず `422 invalid-scenario` を返します。成功時は同一ディレクトリの一時ファイルから原子的に置き換え、`{file, stamp}`（SHA-256 16 進文字列）を返します。

### 照合と実行の `scenario` と `after_scenario`

`api/check` と `api/run` の `scenario` は、省くとシナリオなしです（`null` は 400 `invalid-field`）。

- 値は、その設定ファイルの `api/scenarios` の `path` のどれかだけです（サーバーが一覧を作り直して確認します）。ほかは 400 `scenario-not-listed` です。
- サーバーは、それを要求ファイルの `scenario` に、構成ファイルのディレクトリからの相対で書きます（要求ファイルの相対の `scenario` は、ランチャーがそこから読みます）。`simulation.yaml` でも `sub/simulation.yaml` でも `scenarios/throttle.yaml` です。
- `api/check` のレスポンスの `scenario` は、渡したシナリオです。
- 任意の `after_scenario`（`"stop"` または `"pause"`、省略時は `"stop"`）は、シナリオが `passed` で完了した後の挙動を選びます。`"pause"` には `scenario` の指定と `stop_at_ms` の省略が必要です（反する場合は 400 `invalid-field`）。`"pause"` でシナリオが通ると、ランチャーは `handed_over: true` と `scenario_over_at_ms` を含む `state` イベントを出し、同じ実行のままその仮想時刻で一時停止して（`speed: "max"` でも `step` か `resume` まで進みません）、`scenario-running` 拒否を解除します（`launcher_state.allowed.write.ok: true`）。失敗・停止・`stop_at_ms` 到達・未完了の実行では決して引き継がれません（`handed_over` は `false` のままです）。
- 任意の `record_after_fail_ms`（整数 `1`〜`600000`、省略時は無効）は、通常のシナリオ条件失敗または待機タイムアウトの後にシナリオからの追加書き込みを行わず、指定した仮想時間だけサンプリング記録を継続してタイムラインへ出力します。
- 任意の `record_events`（真偽値、省略または `false` で無効）は、`Ecu::log()` / `control::Agent::log()` による仮想時刻付き構造化 ECU イベントを上限付きでタイムラインファイルの `events` 配列に記録します。生の `stdout`/`stderr` パイプ出力は仮想時刻軸には載りません。
- 任意の `record_can`（真偽値、省略または `false` で無効）は、構成された `can` ネットワーク上で上限付きの受動 CAN フレーム観測を有効にします。あわせて任意の `can_max_bytes`（整数 `65536..4294967296`、既定 `67108864` = 64 MiB。`record_can: true` が必須）で C++ CAN リングバッファおよび併設 `.canlog` ファイルの容量を指定できます。`POST api/run` では、ランチャーが `can-live` に対応していれば、タイムラインを書くかどうかにかかわらず GUI サーバーがライブの `can_status` 更新と `watch_can` 購読者向けの `can_frames` バッチ（上の「ライブ CAN トレース」）を配信します。また、タイムラインを書き出す実行（シナリオ実行、および `record`・`record_events: true`・`record_can: true` を指定した手動実行）では、タイムラインファイルの `can_frames` と `limits.can_*` にも仮想時刻付きフレームを上限付きで記録し、併せて完全な `.canlog` リングログを出力します。実測の仮想時刻は仮想時間同期 participant に適用され、`timestamp < 0` で届いたフレーム（ステップ 0 より前など）は `dropped.untimed`（ライブ）および `limits.can_dropped[].untimed_dropped`（タイムライン）に計上します。仮想時間の進行開始後（`t >= 0`）に非同期・外部ブリッジ送信元から届くフレームには、SIL Kit 自身がコントローラーのステップ時刻を付与します。

シナリオを実行している間にできることは、次のとおりです。

| 操作 | 扱い |
|---|---|
| 止めた状態で始める（`start_paused: true`） | ランチャーが断る: 422 `check-failed`（`api/run`）、`usage` の結果（`api/check`） |
| 変数を読む | 読める |
| `api/write` | 引き継ぎ成立（`handed_over: true`）までは 409 `scenario-running` で拒否する |
| 時間のコマンド（`api/time`）と停止 | ふつうの実行と同じ |

- サーバーは常に `--control` を付けます（書き込みはランチャーも再生中は拒否し、引き継ぎ成立後に許可します）。
- 時間のコマンドと停止は、ランチャーの標準入力に書きます。Control Server がシナリオの実行中にクライアントに対して拒否する `Pause`、`Step`、`SetSpeed` などとは別で、ランチャーは受け付けます。

### シナリオのイベントと要約

- イベント `scenario_step`（手順が始まった `running` と、結果が決まったとき）は、ランチャーが書いたまま届きます（`index` が 1 以上の整数、`status` が文字列でないものは `bad-event`）。
- 手順の指摘（`scenario-failed` など）は、シナリオの `file` と `line` を持つ `finding` です。
- シナリオで止まった実行の結果の `simulation` は `ended` です（結果の `scenario` があることで、participant が止めた `ended` と区別します）。

要約の `scenario` は `{file, name, case, params, step_count, steps, steps_omitted, status, over_at_ms, handed_over}` です。途中から開いた画面も、これで手順の表を作れます。

| フィールド | 内容 |
|---|---|
| `file` | 渡したシナリオ |
| `name`、`step_count` | 照合の結果の `scenario` から |
| `case` | 任意の選択されたシナリオのケース名（なければ `null` または省略） |
| `params` | 任意の解決済みシナリオパラメーター（`[{name, value, from, type?, values?, description?}]`。照合のメタデータと結果の値を統合） |
| `steps` | 届いた手順（`index` の順。手順ごとに最後の状態） |
| `steps_omitted` | 1000 手順を超えた数 |
| `status`、`over_at_ms` | 結果の `scenario` から（結果が来るまで `null`、引き継ぎ時は `state` から設定） |
| `handed_over` | シナリオが通って手動操作へ引き継いだときだけ `true`。それ以外（通常停止、失敗、未完了、異常終了）では `false` |

- `steps[]` のフィールドはイベントと同じです。`text` と `message` は 1000 文字で切ります。
- 結果が来たら、`steps` は結果の手順（`not_run` を含む）になります。

### シナリオの実行の時間の軸（`api/timeline`）

サーバーはシナリオつきの実行のすべてに `--timeline <ファイル>` を付け、`record` に 1 つ以上の記録対象信号を指定したか `record_events: true` または `record_can: true` を指定した手動実行（`scenario` 省略）にも `--timeline <ファイル>` を付けます。ファイルはサーバーの一時ディレクトリに置きます。実行の結果のトップレベル `result.timeline` と、ランチャーの `log` の行 `timeline: <ファイル>` が、そのファイルを指します（[docs/ja/timeline.md](../../docs/ja/timeline.md)）。

- 実行が終わったら、ランチャーがファイルを全部書けていれば、サーバーはファイルを残します。ファイルが空でなく、結果に指摘 `timeline-write` がないことです。このとき、要約のトップレベルの `timeline_url` が `api/timeline/<run_id>` になります（それまでや時間の軸のない実行では `null`）。
- `GET api/timeline/<run_id>` は、ファイルを `application/json` で、`Content-Disposition: inline; filename="<シナリオ名または構成ファイル名>.timeline.json"` を付けて返します。ほかの `api/` と同じく、トークンが要ります。残したファイルのない実行（`record`・`record_events`・`record_can` のいずれもない手動実行、まだ動いている、ファイルを全部書けなかった、サーバーが出していない id、消えたファイル）は 404 `no-timeline` です。
- サーバーは、ファイルを書いた直近 `--keep-runs` 件（既定 4 件）の実行のファイルを残します。上限を超えると終了直後の run 以外から過去の成功 run を失敗 run より先に削除し、サーバー停止時に全部を消します。
- 保持中タイムラインのメタデータは、保持順（古い順・末尾が最新）の `timelines[]`（`RetainedTimelineSummary`: `{run_id, timeline_url, file, variant, scenario, scenario_name, case, params, status, started_at, ended_at, ended_sim_ms, has_can_log}`）として `GET api/session`、WebSocket `hello`、および終了時の `state: "ended"` WebSocket `session` フレームで配信されます（実行中の中間 `session` フレームではキー自体を省略）。`status` は失敗保護対象と一致する失敗実行が `"failed"`、成功シナリオ実行が `"passed"`、それ以外が `"ended"` です。`params` はリクエスト明示上書きの浅いコピー（なければ `null`）、`ended_at` は `session.ended_at` と同一値、`ended_sim_ms` は `0` または `null` を許容し、`has_can_log` は所有サイドカー `.canlog` ファイルの実在を表します。
- ファイルを図にするページは、トークンなしで `timeline/` に配ります（`timeline/`、`timeline/timeline.html`、`timeline/page.js`、`timeline/vehicle-sil-timeline.js`。最後のものは要素 `<vehicle-sil-timeline>` で、サーバーの画面も読めます）。`Host` の確かめとヘッダーは、画面のファイルと同じです。ページは、画面と同じ所からトークンを読み（URL の `#token=`、なければタブの sessionStorage の `takeToken` と同じ鍵、それもなければ開いている同じ origin の GUI タブからの `BroadcastChannel` 引き継ぎ）、`Authorization: Bearer` で送ります。開くときは `timeline/?src=/api/timeline/<run_id>` です。

## 操作の記録（`api/recording`）

GUI サーバーは、実行ごとに、自分を通した書き込み（`api/write`）のうち、反映されたもの（participant ごとの `operation` の `applied` と `applied_at_ms`）を覚えます。接続しているどの画面からの書き込みも、`api/write` を使うツールからの書き込みも対象です。`GET api/recording` は、それをシナリオの YAML にして返します（いまの実行か、終わった直後の実行。次の実行を始めるまで）。**サーバーはファイルを書きません**。画面がブラウザの保存として渡し、置き場所はブラウザで決めます。例は `recording.json` です。

`{"recording": {"run_id", "file", "state", "available", "reason", "writes", "omitted", "unrecorded_unknown"?, "steps", "end_ms", "yaml", "kept_inputs"?, "segments"?}}`

| フィールド | 内容 |
|---|---|
| `available` | この実行で覚えているか（シナリオの実行では `false`。`reason` が理由） |
| `reason` | `available` が `false` の理由か、`yaml` が `null` の理由（まだ反映された書き込みがない、複数の起動世代にまたがっている、など） |
| `writes` | YAML に入れた値の数（`segments` が複数あるときは全セグメントの合計） |
| `steps` | 手順（`set`）の数（`segments` が複数あるときは全セグメントの合計） |
| `omitted` | 入れなかった値の数（`segments` が複数あるときは全セグメントの合計） |
| `unrecorded_unknown` | 省略可の非負整数（0 のときは省略）: このサーバーを通した書き込みのうち、送信開始後から操作番号を受け取る前に結果不明で終わった件数 |
| `end_ms` | 実行終了後に `result.timing.sim_ms` から確定した終了仮想時刻（ms。`simulation != "not_started"` かつ最後の手順以降で有効な場合）。実行中、異常終了、`simulation == "not_started"`、または利用不可のときは `null` |
| `yaml` | シナリオの YAML（なければ `null`。複数の起動世代にまたがるときは `null` になり、`segments` から保存する） |
| `kept_inputs` | 省略可の入れ子マップ `{peer: {variable: {value, seq, incarnation, connection_id}}}`（空のときは省略）: peer・変数ごとの GUI サーバーが最後に受け付けた値 |
| `segments` | 省略可の起動世代ごとの記録配列（`[{index, peers: {name: {generation, incarnation}}, writes, omitted, steps, end_ms, yaml}]`）。世代情報のない従来形式の記録では省略し、起動世代メタデータ付きの書き込みがあるときに返す |

- **GUI の保持入力（`kept_inputs`）と反映分のみの YAML**: `kept_inputs` は、`POST api/write` および `POST api/runs/<run_id>/step-and-read` で GUI サーバーが最後に受け付けた peer・変数ごとの値を保持します。記録されるのは対象への受付確認（`queued`、`disconnected`、`applied`、`cancelled`）後のみで、`sent` 単独・`invalid` / `late` / `rejected` / `busy` / `unknown`・Control Server への直接書き込みでは更新されません。更新は `(seq, write_order)` に対して単調であり、2000 個・512 個の記録上限や `available: false`（引き継ぎ済みのシナリオ実行など）とは独立しています。peer の停止・切断後も値は保持され、再起動後や更新後の peer のスキーマが非互換になった場合（変数削除・型や役割の変更・書き込み不可化・列挙定義の変更・範囲外の値）のみ除去されます。真値は GUI サーバー側が保持します。JavaScript/TypeScript クライアントにおける `kept_inputs` の数値表示（`WriteScalarValue`）は JS の安全整数範囲（`±(2^53 - 1)`）外で丸めが生じるため、丸められた値を正確な再利用や同一性判定に用いてはならず、正確な再利用には `POST api/runs/<run_id>/peers/start` のサーバー側 `keep_inputs` 指定を使用してください。
- **起動世代ごとのシナリオ YAML（`segments`）**: peer の起動世代が追跡されている場合、反映された書き込みは peer ごとの起動世代別に分割され、各書き込みの検証時に取得した列挙定義を使って実際の `applied_at_ms` で出力されます（後の世代で列挙型に変わった場合も、非列挙として書き込んだ値は数値のまま保持され、列挙番号や名前が変更されても書き込み時の定義が使われます）。書き込みが反映された各 peer が単一世代に収まる場合（別の peer が反映なしで再起動した場合も含む）、トップレベルの `yaml` はそのセグメントと一致します。複数世代にまたがる場合はトップレベルの `yaml` を `null` とし（`reason` で `segments[]` からの個別保存を案内）、各世代を独立して再生可能な `vehicle_sil_scenario: 2` YAML として `segments[]` に返します（ECU の起動・停止は再生せず、確定した `end_ms` は最後のセグメントにのみ設定し、それ以前のセグメントは `end_ms: null` になります）。
- 例: `40` が反映され、`50` が受け付けられた（`queued`）後に反映前に `cancelled` になり、さらに Control Server への直接クライアントが `60` を書き込んだ場合、`kept_inputs` には `50` が残り、記録されるシナリオ YAML は `40` をその反映時刻で再生します。`50` も反映された場合は、YAML にも `50` が記録されます。
- 入れなかった理由は YAML の先頭のコメントに書きます。理由は、上限の 2000 個を超えた、participant の名前に `.` がある、のどちらかです。シナリオでは最初の `.` までが participant の名前なので、`.` を含む名前の participant は指定できません。
- `end_ms` が `null` のとき（実行中、または確定した `result.timing.sim_ms` がないとき）は、YAML から `end_ms` を省き、先頭のコメントに最後の手順（`<last> ms`）で終了することを記します。実行終了後に確定すると、トップレベルに `end_ms: <end_ms>` が入り、ダミーの書き込みや常に成功する `expect` 手順なしで記録元の終了仮想時刻まで再生されます。
- YAML は `vehicle_sil_scenario: 2`、`name`、任意の `end_ms`、`steps` で、最初の手順は `at_ms`（反映したステップの仮想時間）、2 番目以降の手順は前の手順からの相対時間 `after_ms`（手順の間に `expect` や `wait_until` を差し込んでも `scenario-time` にならない）、各手順の中身は `set` だけです。先頭コメントには `expect`（`within_ms`）と `wait_until`（`timeout_ms`）のコメントアウト例も含まれます。同じ実適用時刻に反映された値は 1 つの `set` にまとめます。同じ ECU・同じ変数・同じ実適用時刻（`applied_at_ms`）に複数の書き込みが反映された場合は、Agent の適用優先順（要求時刻 `at_ms`〔省略時は実適用時刻扱い〕、操作の `seq`、リクエスト内の書き込み順）で勝者を決め、マージされた最終値をその実適用時刻に記録します。
- 変数は `<participant>.<variable name>`、列挙は項目の名前（いつも引用符つき。名前が 1 つに決まらなければ値）です。

YAML の書き方は次のとおりです（[docs/ja/yaml-input-contract.md](../../docs/ja/yaml-input-contract.md) に準拠）。

- 変数の名前は、英字か `_` で始まり、英数字、`_`、`-`、`.` だけで `.` を含むときだけ引用符なし、ほかは二重引用符です。
- 印字できる ASCII 以外の文字（改行、タブ、BOM、制御文字、ASCII でない文字）は `\uXXXX`（と `\UXXXXXXXX`）でエスケープします。`\xNN` は使いません（YAML 入力契約で `\x80`..`\xFF` が拒否されるため）。
- 実数はいつも `.` を含めて書きます（`1.0`、`1.0e+20`。YAML 1.2 Core と JSON のどちらでも数として読める）。有限でない数は書きません。

YAML に入れないものは次のとおりです。必要なものは、書き出した後でエディターで追加します。

- 時間の操作（一時停止、ステップ実行）および ECU の起動・停止。
- 反映されなかった書き込み（`cancelled`、`late`、`rejected` など）。
- GUI サーバーを通さずに Control Server に直接書いたもの。
- 期待する値（`expect`）。
- 書き込んだ画面やツールの区別（1 つの実行の全部の書き込みが 1 つのシナリオになります）。

## ダッシュボードのファイル

`GET api/dashboard?file=<configuration file>` は、設定ファイルの隣の `<name without extension>.dashboard.yaml` を読み、形を確認して JSON で返します（書き方は [docs/ja/gui-screens.md](../../docs/ja/gui-screens.md#ダッシュボードのファイル) の「ダッシュボードのファイル」、JSON Schema は [dashboard.schema.json](dashboard.schema.json)）。実行がなくても読めます。

| フィールド | 内容 |
|---|---|
| `path` | ダッシュボードのファイル（root からの相対） |
| `found` | ファイルがあるか。ないのはエラーではない（画面は変数を自動で並べる） |
| `errors` | エラーの並び（最大 50 個）。1 つでもあれば `dashboard` は `null` |
| `dashboard` | `{title, panels, sections}` |

- `errors[]`: `line` と `column` は 1 から、`at` はデータの中の場所（`sections[0].items[2].widget`）、`message` は直し方を含む英語の 1 文です。
- `panels` は `[{module, url}]` です。`url` は画面の base からの相対で、モジュールを読み込む先です（パスの部分ごとにパーセントエンコードしてあります）。
- `sections` は `[{title, collapsed, span?, items}]` です（任意の `span` は `"normal"`、`"wide"`、`"full"`）。
- `items` は次のどれか 1 つの形です。読む側は、知らない形の項目を読み飛ばします。
  - `{variable: {peer, name}, widget, label, span?, options}`（`widget` と `label` は省けば `null`、任意の `span` は `"normal"`、`"wide"`、`"full"`）
  - `{panel, label, span?, options, variables: [{peer, name}]}`（任意の `span` は `"normal"`、`"wide"`、`"full"`）
  - `{auto}`（`auto` 項目に `span` は指定できません）
- 変数があるか、コンポーネントが変数に合うかは、サーバーは確認しません（画面が、いまの変数の一覧で確認します）。
- `widget` は名前の形（小文字の英字で始まる）だけを確認し、どのコンポーネントがあるかは画面が確認します。
- ダッシュボード YAML（`vehicle_sil_dashboard: 2`）は共通の YAML 1.2 Core 入力契約（[docs/ja/yaml-input-contract.md](../../docs/ja/yaml-input-contract.md)）に従い、アンカー／別名／マージ（`&name`、`*name`、`<<`）、2 つ目の文書、YAML の型タグ（`!!python/...` など）、重複キー、禁止数値表記（`010`、`0b`、`0o`、`1_000`）はエラーです。`items[].options` 内では `null` を JSON `null` として保持し、整数は JavaScript の安全整数範囲 `±(2^53 - 1)` に収める必要があります。シンボリックリンクで root の外を指すファイルは読みません。

| 読み取りの対象 | 上限 |
|---|---|
| ファイルの大きさ | 256 KiB |
| 入れ子 | 16 段 |
| 値 | 50000 個 |
| セクション | 200 個 |
| 項目（全部で） | 2000 個 |
| パネルのモジュール | 16 個 |
| 1 つの値（文字列、数） | 1024 文字 |

### パネルのモジュール

`GET panels/<key>/<path relative to the root>` が、カスタムパネルの ES モジュールを `text/javascript`（`X-Content-Type-Options: nosniff`、ほかのレスポンスと同じ CSP、`Cache-Control: no-store`）で返します。

- `<key>` は起動ごとの乱数で、`api/dashboard` の `url` にだけ入っています。ブラウザはモジュールの import にヘッダーを付けられないので、トークンの代わりに URL に入れます。トークンとは別の値で、知っていてもパネルのモジュールを読めるだけです。
- 返すのは、root の下の `panels` という名前のディレクトリの中の `.js` / `.mjs` の通常のファイルだけです（1 MiB まで。リンクをたどった先も、その `panels` の中）。`panels` は root の下のどの場所のものでもかまいませんが、`panels` とその上のディレクトリがシンボリックリンクでないものに限ります。
- `.` で始まる名前、`..`、`\`、`:`、NUL を含むパスと、`<key>` の違うリクエストは 404 です。
- `Host` と `Origin` の検査はほかと同じです。

## 上限

サーバーが覚える量には上限があり、超えた分は数えて通知します。

### リクエストの本文と文

| 対象 | 上限 | 超えたとき |
|---|---|---|
| リクエストの本文 | 64 KiB。`api/check`、`POST api/config`、`POST api/scenario` は 6 MiB + 64 KiB（1 MiB の文を JSON がどうエスケープしても入る分。`\u0001` は 6 バイト）、`POST api/can-codecs/register` は 8 MiB、`POST api/can-codecs/decode-batch` は 4 MiB | 413 `too-large` |
| `api/check`、`POST api/config`、`POST api/scenario` の `text` | UTF-8 で 1 MiB | 413 `text-too-large` |
| `api/config` が読むファイル | 1 MiB | 413 `config-too-large` |

### ログ

| 対象 | 上限 | 超えたとき |
|---|---|---|
| source ごとの log | 直近 2000 行と 1 MiB | 古い行を落として数える |
| source の数 | 64 | それより後の source は共有の `*` |
| log の全体 | 16 MiB | |
| 1 行の log | 64 KiB | 覚えない（中継はする） |

### 要約

| 対象 | 上限 | 超えたとき |
|---|---|---|
| `check` | 4 MiB | `null` |
| `result` | 4 MiB | 入れ子でない短いフィールドだけ（例は `ws-kept-limit.json`） |
| `launcher_state` | 64 KiB | 前に覚えた 1 つを残し、サーバーが 1 回知らせる（`kept-limit`） |
| `findings` | 1000 個と 1 MiB | `findings_omitted` に数える |
| `participants` | 256 人で、1 人 4 KiB | `participants_omitted` に数える |
| `phase`、`time`、`registry`、`command` | 1 つ 4 KiB | 必ず入れるフィールドを残す |
| 知らないイベント | 覚えない | 中継だけする（再接続した画面には届かない） |

4 KiB を超えても必ず入れるフィールドは、次のとおりです。これだけで 4 KiB を超えるときは入れません。

| 対象 | 必ず入れるフィールド |
|---|---|
| participant | `name`、`state`、`pid`、`exit_code`、`signal`、`reason`、`stop_requested`、`control_link` |
| `phase` | 段階の名前 |
| `time` | `sim_ms`、`late_steps`、`max_late_ms`、`slipped_ms`、`late_ms` |
| `registry` | `uri` |
| `command` | `seq`、`command`、`accepted`、`ms`、`at_ms`、`reason`、`id` |

### `problems`

| 対象 | 上限 |
|---|---|
| ランチャーが書いたもの（標準エラーを除く） | 100 個 |
| サーバー自身の通知（`kept-limit`、`no-result`、`output-left-open`、`stop-not-delivered`、`stop-escalated`、`launcher-silent`） | 別に 50 個 |
| 標準エラー | 別に最初の 20 行と最後の 30 行 |

### ECU の変数

| 対象 | 上限 | 超えたとき |
|---|---|---|
| 一覧の participant | 256 人 | `peers_omitted` に数える |
| 一覧の変数（全部で） | 10000 個 | `variables_omitted` に数える |
| 変数の名前、列挙の項目の名前 | 256 文字 | 一覧に入れない |
| 列挙の項目 | 256 個 | 一覧に入れない |
| 知らない型の変数 | | 一覧に入れない |
| 単位、説明 | 256 文字 | 切る |
| 理由の文 | 500 文字 | 切る |
| 値 | participant ごとに最後の 1 組だけ | |
| 利用状態 | 変数ごとに最後の状態だけ。50 ms の間の変化を 1 つの `availability` の通知に | |
| 覚える操作 | 256 件 | 確定したものから忘れる |
| 要約に入れる操作 | 覚えている未確定の操作の全部と最後の 32 件 | |

### watch と書き込み、WebSocket

| 対象 | 上限 | 超えたとき |
|---|---|---|
| 接続ごとの watch | 16 個 | |
| 1 つの watch に名前で挙げる変数 | 2000 個 | |
| watch の間隔 | 20 ms から 60 秒 | |
| `api/write` の 1 回の値 | 256 個 | |
| 順番を待つ `api/write` | 32 個 | 503 `write-busy` |
| Control Server のレスポンスを待つ時間 | 5 秒 | |
| 画面が送る WebSocket のメッセージ | 256 KiB | |

### 値の読み取りにかける時間

- 値を読むのにかける時間は、長くても全体の半分で、読み取りは 1 つずつです。読むのが遅いときは、頼まれたより遅くなります。
- 1 回の呼び出しで、間隔の来た watch の participant をまとめて読みます。レスポンスの上限に入らず分けたときだけ、1 回の読み取りで複数の呼び出しを同時に出します。
- Control Server が、接続してから 10 秒たっても今の状態を送らなければ、再接続します。

### ライブ CAN トレース（`limits.can`）

| 対象 | 上限 | 超えたとき |
|---|---|---|
| 1 実行あたりに保持するフレーム（`max_frames`） | 4000 | サーバーのライブ末尾バッファから古い順に追い出し（`dropped.buffer`） |
| 1 ネットワークあたりに保持するフレーム（`max_frames_per_network`） | 4000 | ライブ末尾バッファのそのネットワークの古い順に追い出し（`dropped.buffer`） |
| ライブ末尾リングバッファのメモリ上限（`max_bytes`） | 2 MiB（2097152） | ライブ末尾バッファから古い順に追い出し（`dropped.buffer`。`can_max_bytes` 既定 64 MiB までの全履歴は C++ `CanRingLog` と `.canlog` に保持） |
| `can_frames` 1 通あたりのフレーム数（`ws_batch_frames`） | 512 | 残りは後続バッチで送信（`has_more: true`）。接続ごとの滞留上限は `ws_batch_frames * 8`（4096。超過した生存保持フレームは `client_dropped` に計上） |
| `watch_can` の配信間隔（`ws_period_ms_min`〜`ws_period_ms_max`、既定 `ws_period_ms_default`） | 50 ms から 5000 ms（既定 100 ms） | `[ws_period_ms_min, ws_period_ms_max]` に丸める |

## 通信例の JSON 生成

上の表で参照している HTTP・WebSocket 通信例 JSON（`ws-can.json` を含む）は Git には追跡せず、サーバーのテスト（`gui/server/tests/test_protocol_examples.py`）が Events v4 準拠のスタブランチャー（`gui/server/tests/stub_launcher.py`、`serve [--once]`）、契約バリデーター（`gui/server/tests/fake_runtime.py`）、Pydantic 型モデル、およびオフライン生成の `openapi.yaml` と Draft 2020-12 スキーマ（`schemas/ws-server.schema.json`、`schemas/ws-client.schema.json`、`schemas/ws-command-event.schema.json`、`schemas/cli-json.schema.json`）に対して実行時に生成・検証します。

- スキーマの `build/gui-protocol/` への書き出しには `uv run python -m vehicle_sil_gui.openapi --write`（決定論の確認には `--check`）を使います。
- 正規化済みの JSON 例を `build/gui-protocol/examples/` へ書き出すには `VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=build/gui-protocol/examples uv run pytest -n 4 gui/server/tests/test_protocol_examples.py` を実行します。
- `scripts/verify-gui.py` は両方の書き出しを行い、実サーバー出力のすべてと TypeScript フィクスチャ（`gui/client/src/testing/protocol-fixtures.ts`）をクライアントライブラリのパーサー（`gui/client/src/protocol/`）と生成スキーマに対して `npm --prefix gui/web run test:protocol-contract` で突き合わせます。
- プロセス ID、時刻、インスタンス、この PC のパス、実行ごとに変わる数は、決まった値に置き換えてあります（`t_ms` は `seq × 10`、`"<instance>-<n>"` 形式の実行 ID は書き出し JSON 例では `"<n>"` に正規化しています）。

## 関連するドキュメント

| したいこと | 読むもの |
|---|---|
| 外部 API の仕様・スキーマ・サンプルをまとめて見る | [外部 API とスキーマ](../../docs/ja/external-api.md) |
| 自分の画面を作る | [自分の画面を作る](../../docs/ja/howto/gui-screen.md) |
| TypeScript から使う（接続、再接続、要約へのイベントの反映、時間のコマンド、ECU の変数の watch、書き込みと結果） | クライアントのライブラリ [gui/client](../client/README.ja.md) |
| 画面を使わない最小のクライアントを見る | リポジトリの [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs)（素の JavaScript、依存なし、Node 22 以上） |
| 対象指定つきの時間コマンド（`id` 対応づけ）、再接続（`after_stream_seq`）、`stop-session` をライブラリなしで見る | リポジトリの [examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs)（素の JavaScript、依存なし、Node 22 以上） |
| ライブラリの正面の口（`connect()`、`status`、`controls`、`run.start()`）を使う最小のクライアントを見る | リポジトリの [examples/gui_client/front.mjs](../../examples/gui_client/front.mjs)（ライブラリを使う） |
| ECU の変数を読み書きする例を見る | リポジトリの [examples/gui_client/variables.mjs](../../examples/gui_client/variables.mjs)（ライブラリを使う） |

`run.mjs` と `time-and-stop.mjs` は `scripts/verify-gui.py` が `stub_launcher.py` を相手に動かして確認します。`examples/gui_client/` は、ビルド済みのツールのアーカイブには入っていません。
