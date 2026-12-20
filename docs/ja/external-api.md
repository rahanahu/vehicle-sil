# 外部 API とスキーマ

[English](../external-api.md)

GUI サーバー API、ランチャー CLI / イベント、Control API、および YAML / JSON スキーマを使って `vehicle-sil` と連携する外部ツール・スクリプト・独自画面向けの入口ページです。このページのリンクはすべてリポジトリ相対パスで書いてあるため、特定の Git タグやリリースアーカイブを開いたときも、その版に一致した仕様・スキーマ・サンプルを参照できます。詳細な仕様の正本は各リンク先です。

## GUI サーバー API（HTTP と WebSocket）

プロトコル v7（`vehicle_sil_gui: 7`）では `POST /api/stop-session`、`POST /api/time`、`POST /api/write` のすべてで `instance` と `run_id` の両方を必須としています。GUI サーバーは gRPC、一致するスタブ、`control-server` と `initial-control-v1` を持つランチャーがそろったときだけ起動し、`variables` 要約に必須の `initial`（`pending`、`ready`、`failed`）と participant ごとの `step0_eligible` を含みます（プロトコル仕様の「バージョンと互換性」）。

`/api/*` へのすべての要求は `Authorization: Bearer <token>` を送ります。トークンは、`vehicle-sil-gui` が表示する URL（`--json` の `url`）の `#token=` の後の部分です。WebSocket では最初のメッセージ（`auth`）で送ります。`--no-auth` で起動したサーバーには、どちらも要りません。`POST` と WebSocket は `Origin`（サーバー自身の origin）も送ります。CI で `curl` を使う確認（`GET /api/dashboard`）は、[gui-screens.md](gui-screens.md#ダッシュボードのファイル) の「ダッシュボードのファイル」にあります。

| リソース | パス | 内容 |
|---|---|---|
| プロトコル仕様 | [gui/protocol/README.ja.md](../../gui/protocol/README.ja.md) | HTTP・WebSocket プロトコル v7（`vehicle_sil_gui: 7`）の正本仕様: 認証・Origin・実行の対象指定（`instance` + `run_id`）・`/api/time`・`/api/stop-session`・`/api/write`・`variables.initial` と `step0_eligible`・再接続リプレイ・順序などの振る舞い不変条件・上限 |
| OpenAPI 3.1.0（すべての `/api/*` HTTP 操作を収録） | `build/gui-protocol/openapi.yaml`（生成物） | すべての `/api/*` HTTP 操作を網羅するオフライン生成の機械可読契約（例: `run_id` と `instance` を必須とする `TimeCommandRequest`、`TimeCommandAck`、`ScenarioSaveRequest`/`ScenarioSaveResponse`、`CanMonitorStartRequest`/`CanMonitorResponse`、`ErrorResponse`、ステータスコード、`/api/runs/{run_id}/can/{summary,frames,buckets,latest,j1939/messages,exports}`、および `/api/can-codecs*`）。ビルド済みツールアーカイブでは `protocol/openapi.yaml` として同梱 |
| WebSocket サーバーフレームスキーマ | `build/gui-protocol/schemas/ws-server.schema.json`（生成物） | サーバーからクライアントへのすべての WebSocket フレーム（`hello`、`synced`、`session`、`event`、`allowed`、`runtime`、`variables`、`values`、`operation`、`availability`、`dropped`、`resync`、`error`、`can_status`、`can_frames`）の Draft 2020-12 JSON Schema |
| WebSocket クライアントフレームスキーマ | `build/gui-protocol/schemas/ws-client.schema.json`（生成物） | クライアントからサーバーへのすべての WebSocket フレーム（`auth`、`watch`、`unwatch`、`watch_can`、`unwatch_can`）の Draft 2020-12 JSON Schema |
| WebSocket `command` イベントスキーマ | `build/gui-protocol/schemas/ws-command-event.schema.json`（生成物） | 非同期 WebSocket `command` イベント（`accepted`、`reason`、`message`、`id`、`asked_run`）の Draft 2020-12 JSON Schema |
| CLI `--json` 起動通知スキーマ | `build/gui-protocol/schemas/cli-json.schema.json`（生成物） | `vehicle-sil-gui --json` が標準出力に書き出す起動完了 JSON 行の Draft 2020-12 JSON Schema |
| ダッシュボードファイルスキーマ | [gui/protocol/dashboard.schema.json](../../gui/protocol/dashboard.schema.json) | `<configuration>.dashboard.yaml` の Draft 2020-12 JSON Schema |
| 通信例の JSON | `build/gui-protocol/examples/`（生成物） | 主要な HTTP エンドポイントと WebSocket 交換を網羅する JSON 例。`VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=build/gui-protocol/examples uv run pytest -n 4 gui/server/tests/test_protocol_examples.py` で書き出し、生成スキーマで検証 |
| TypeScript クライアントライブラリ | [gui/client/README.ja.md](../../gui/client/README.ja.md) | `@vehicle-sil/gui-client`（正面入口 `connect()`・`createFront()`、および `./ui`・`./can`・`./low`・`./protocol`・`./elements`・`./panel`・`./timeline`・`./vite` などの目的別サブパス。全一覧は README にあります） |

GUI サーバー API の全スキーマ（`openapi.yaml` と `schemas/*.schema.json`）は、サーバーを起動せずにオフラインで決定論的に `build/gui-protocol/` へ生成・検証でき（`uv run python -m vehicle_sil_gui.openapi --write` / `--check`、または `--stdout [TARGET]`）、ビルド済みツールアーカイブの `protocol/` にも同梱されます。

## 構成・シナリオ・ランチャーのスキーマ

シナリオファイルについては、**JSON Schema で構文を検証し、対象構成に対する整合性はランチャーの `check` で検証します**（`vehicle_sil_launch check <config> --scenario <scenario>`、または `POST /api/check`）。JSON Schema が検証するのは構造と値の型のみであり、participant 名・変数名・型・範囲・タイムステップ制約などの対象 ECU との整合性はランチャーの `check` が検証します。

| スキーマ | パス | 検証対象 |
|---|---|---|
| シナリオ YAML | [schema/scenario.schema.json](../../schema/scenario.schema.json) | シナリオファイル（`vehicle_sil_scenario: 2`）— 構文検証用。対象構成への照合はランチャーの `check` を併用 |
| シナリオテンプレート YAML | [schema/scenario-template.schema.json](../../schema/scenario-template.schema.json) | シナリオテンプレートファイル（`vehicle_sil_scenario_template: 2`） |
| シミュレーション構成 YAML | [schema/simulation.schema.json](../../schema/simulation.schema.json) | シミュレーション構成ファイル（`vehicle_sil_simulation: 3`） |
| プロジェクト設定 YAML | [schema/project.schema.json](../../schema/project.schema.json) | 任意の GUI プロジェクト既定設定（`vehicle-sil.yaml`、`vehicle_sil_project: 2`） |
| CAN・J1939 コーデック YAML | [schema/codec.schema.json](../../schema/codec.schema.json) | `j1939_codegen`・ランタイム Trace デコード・シナリオ `expect_can` 用の CAN／J1939 信号コーデック定義（`vehicle_sil_codec: 1`） |
| 実行要求 JSON | [schema/run-request.schema.json](../../schema/run-request.schema.json) | ランチャーの `--request` ファイルおよび `POST /api/check` / `POST /api/run` の intent フィールド（`vehicle_sil_run_request: 1`） |
| シナリオタイムライン JSON | [schema/timeline.schema.json](../../schema/timeline.schema.json) | `--timeline` および `GET /api/timeline/<run_id>` の出力 |
| Control Hub トランスポートメトリクス JSON | [schema/control-metrics.schema.json](../../schema/control-metrics.schema.json) | `vehicle_sil_launch run --control-metrics <file>` の出力（`vehicle_sil_control_metrics: 1`） |

## マニュアル

| 分野 | ドキュメント |
|---|---|
| 共通 YAML 1.2 Core 入力契約と移行手順 | [yaml-input-contract.md](yaml-input-contract.md) |
| ブラウザ GUI ガイド・セキュリティ・独自画面 | [gui.md](gui.md)、[gui-screens.md](gui-screens.md)、[gui-custom-screen.md](gui-custom-screen.md)、[ブラウザの GUI に自分の画面を作る](howto/gui-screen.md) |
| シナリオリファレンス・テストガイド | [scenario.md](scenario.md)、[シナリオでテストを書く](howto/scenario-tests.md) |
| シミュレーション構成と `check` | [simulation-config.md](simulation-config.md)、[simulation-check.md](simulation-check.md) |
| 実行（`run`、`test`、`serve`） | [simulation-run.md](simulation-run.md) |
| バスを外につなぐ（`--connect`、`connections`） | [simulation-connect.md](simulation-connect.md) |
| タイムライン記録（`--timeline`）と `vehicle_sil_timeline: 2` 形式 | [timeline.md](timeline.md) |
| Events v4（`serve [--once]`）、標準入力コマンド、`version --json` | [simulation-events.md](simulation-events.md) |
| Control API（gRPC）、Python SDK、CLI、CAN/J1939 エクスポート | [control-api.md](control-api.md) |
| J1939 型付きメッセージ・ランタイム CAN/J1939 信号デコード（YAML/DBC） | [j1939-codec.md](j1939-codec.md) |
| AI コーディングエージェント連携と同梱スキル | [ai-workflow.md](ai-workflow.md) |
| C++ ビルド・FetchContent・公開 CMake ターゲット | [build.md](build.md#外部プロジェクトから使うfetchcontent)、[architecture.md](architecture.md#ターゲット) |

## 実行できるサンプル

| サンプル | パス | 内容 |
|---|---|---|
| 最小の素の HTTP + WebSocket クライアント | [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs) | Node 22+・外部依存なしの `fetch` + `WebSocket`: `api/app`、`api/check`、`api/run`、イベント購読 |
| 対象指定つきの時間コマンド・再接続・停止 | [examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs) | Node 22+・外部依存なしで `POST api/time` / `POST api/stop-session` に `{instance, run_id}` を送り、数値 `id` で HTTP 200 と WS `accepted: true`/`false` を対応づけ、`after_stream_seq` で再接続 |
| クライアントライブラリのサンプル | [examples/gui_client/run-with-library.mjs](../../examples/gui_client/run-with-library.mjs)、[examples/gui_client/front.mjs](../../examples/gui_client/front.mjs)、[examples/gui_client/variables.mjs](../../examples/gui_client/variables.mjs) | `@vehicle-sil/gui-client` による実行ライフサイクル、正面入口 `connect()`、ECU 変数の watch / write / step |
| 独自画面スターターテンプレート | [examples/gui_starter/README.ja.md](../../examples/gui_starter/README.ja.md) | `vehicle-sil-gui --web` で配信する独自ブラウザ UI の作成 |
| Python 常駐ランチャー（`Serve` / `RunHandle`） | [examples/launch_control/serve_runs.py](../../examples/launch_control/serve_runs.py) | `vehicle_sil_launch serve --control` による連続実行 |
| シナリオ・実行要求のサンプル | [examples/ecu_main/scenarios/throttle_step.yaml](../../examples/ecu_main/scenarios/throttle_step.yaml)、[examples/ecu_main/requests/throttle_step.json](../../examples/ecu_main/requests/throttle_step.json) | `examples/ecu_main` に対応するシナリオ YAML と実行要求 JSON |
| サンプル一覧 | [examples/README.ja.md](../../examples/README.ja.md) | やりたいこと別の全サンプル一覧 |
