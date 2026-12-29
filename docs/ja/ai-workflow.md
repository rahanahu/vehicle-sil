# AI コーディングエージェントとの連携

[English](../ai-workflow.md)

このガイドでは、AI コーディングエージェントを使って `vehicle-sil` の構成やシナリオを作成し、コンテキストを圧迫せずに失敗を調査し、Python や CLI から対話的にシミュレーションを検証する手順をまとめます。すべての手順は決定論的な仮想時間、構造化された `--json` 出力、オフラインのタイムライン解析を前提としています。

## 利用者向けの公式スキル

`vehicle-sil` には、ECU 開発・統合・テスト・カスタム操作画面の利用者向けとして、モデルや製品に中立な 5 つの公式スキルが含まれています。

| スキル | ファイル | 用途 |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../../skills/vehicle-sil-scenarios/SKILL.md) | `check --json` / `check_config()` による ECU・組み込み変数スキーマの発見、`simulation.yaml` と YAML シナリオ（`expect_can`、`codecs`、`faults:`、`ecu.bus.<net>.*` を含む）の作成、`run --json` / `test --json` の実行。 |
| `vehicle-sil-debug` | [SKILL.md](../../skills/vehicle-sil-debug/SKILL.md) | `failure`・`can_evidence`・`end_detail`・`rerun_args` による一次切り分け、失敗ケースだけの `--timeline` + `.canlog` 記録、`python -S -m vehicle_sil_control timeline`（`summary`、`window`、`can`、`j1939`、`--codec`、`export`）での段階調査。 |
| `vehicle-sil-probe` | [SKILL.md](../../skills/vehicle-sil-probe/SKILL.md) | Python（`Launch`/`Serve`、`Control`、`SimTime`、`c.write(updates=..., step=...)`、`c.sim.*`、`c.low.*`、`sample`、`step_until`、`wait_until`、`snapshot(..., settle=True)`、`run_scenario`、`Timeline`、`CanCodecRegistry`）または `--json` Control CLI（ライブ `can` / `j1939` を含む）による対話プローブ。 |
| `vehicle-sil-ecu` | [SKILL.md](../../skills/vehicle-sil-ecu/SKILL.md) | `vehicle_sil::Ecu` / `ecu_main()` を使った J1939・生 CAN・LIN・生 Ethernet の C++20 ECU 実装、型付き YAML Codec v1、J1939 プロトコル部品、`vehicle_sil_add_ecu()` / `vehicle_sil::j1939_parts` の利用。 |
| `vehicle-sil-gui` | [SKILL.md](../../skills/vehicle-sil-gui/SKILL.md) | `vehicle-sil-gui --web`、`<vsil-*>` 要素、`@vehicle-sil/gui-client`（`Front`、`ManualInputs`、`stepAndRead`）、CSP 対応配信を使ったカスタムブラウザ操作画面・パネル・Node.js クライアントツールの構築。 |

### プロジェクトへの導入

各配布物に含まれる内容は次のとおりです。

- **プロジェクトテンプレート（`vehicle-sil-template-<version>.zip`）**: 上記 5 つの公式スキルが実体ファイルとして `.agents/skills/vehicle-sil-*` に、対応する JSON Schema が `schema/` にあらかじめ同梱されています。`.agents/skills/` に対応するエージェント（Codex、Copilot、Gemini CLI など）は自動で読み込みます。
- **ビルド済みツールアーカイブ（`vehicle-sil-tools-<version>-<platform>`）**: 同じ 5 つのスキルが `skills/vehicle-sil-*` に、JSON Schema が `schema/` に入っています。既存プロジェクトの `.agents/skills/` へ `skills/vehicle-sil-*` をコピーして使います。
- **リポジトリのソースチェックアウト**: 利用者向け 5 スキルは `skills/vehicle-sil-*` に置かれています（リポジトリ直下の `.agents/skills/` は `vehicle-sil` 本体開発用の内部スキルです）。ソースチェックアウトでオフラインの `python3 -S` ヘルパーを実行するときは `PYTHONPATH=python` を設定し、読み取り専用チェックアウトでライブ gRPC を使う場合は `uv run python -m vehicle_sil_control.generate --out <dir>`（`.venv` 未作成時は `UV_PROJECT_ENVIRONMENT=<venv-dir>` も指定）と `VEHICLE_SIL_CONTROL_STUBS=<dir>` を指定します。
- **Claude Code**: 別コピーを持たず、`.claude/skills/` からリンクします。

```sh
mkdir -p .claude/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  ln -s "../../.agents/skills/$s" ".claude/skills/$s"
done
```

### 既存プロジェクトでのスキル更新

既存プロジェクトを新しいバージョンへ更新して `python3 get_tools.py` を再実行すると、`tools/vehicle-sil-tools-<version>-<platform>/` に新しいツール一式（更新済みの `skills/vehicle-sil-*` を含む）が展開され、`tools/current` がそこを指すよう更新され、同名の `schema/*.json` が上書きされます。一方で **`.agents/skills/` と `.claude/skills/` は更新されずそのまま残る**ため、利用者が加えた編集やリンクが黙って上書きされることはありません。

ローカルでの変更有無を確認したうえで、新しく展開されたツールディレクトリから公式スキルを手動で揃えます。

```sh
T="tools/current"
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  diff -ru ".agents/skills/$s" "$T/skills/$s" || true
done
mkdir -p .agents/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  rm -rf ".agents/skills/$s" && cp -R "$T/skills/$s" ".agents/skills/$s"
done
```

Windows PowerShell の場合:

```powershell
$T = "tools\current"
New-Item -ItemType Directory -Force ".agents\skills" | Out-Null
foreach ($s in "vehicle-sil-scenarios", "vehicle-sil-debug", "vehicle-sil-probe", "vehicle-sil-ecu", "vehicle-sil-gui") {
  if (Test-Path ".agents\skills\$s") { Remove-Item -Recurse -Force ".agents\skills\$s" }
  Copy-Item -Recurse -Force "$T\skills\$s" ".agents\skills\$s"
}
```

`../../.agents/skills/<name>` を指す `.claude/skills/<name>` のシンボリックリンクは更新後もそのまま有効です（リンクが無ければ上の `ln -s` ループを実行してください）。また、`.agents/skills/` 内の別名の独自スキルはそのまま残ります。

## 実行手段の使い分け

| 作業 | 推奨する手段 | 補足 |
|---|---|---|
| 回帰テスト、CI スイート、variant / case の網羅 | YAML シナリオ（`vehicle_sil_launch run --scenario`、`test`） | ECU の `--describe` と静的照合でき、決定論的で `--timeline` 記録に対応。 |
| 単発のライブ確認や手動書き込み | Control CLI（`python -m vehicle_sil_control ... --json`） | `peers`、`show`、`snapshot`、`set`、`operation`、`step`、`run-until` に加え、ライブ `can` / `j1939`（`--detail`、`--codec`）を即実行可能。 |
| 条件分岐ループ、スイープ、反復実験 | Python SDK（`Launch` / `Serve` + `Control`） | `SimTime`、`c.write(updates=..., step=...)`、`c.sim.*`、`c.low.*`、`sample`、`step_until`、`wait_until`、`run_scenario`、`Timeline` で柔軟に制御可能。 |

## スキーマ発見と検証ループ

シナリオを書く前に、participant 名・変数名・型・範囲・enum 項目を推測せず、対象の ECU から照会します。

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --timeout-ms 30000 --json > run.json 2> run.stderr.log
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json > test.json 2> test.stderr.log
python3 -S -c 'import json; d=json.load(open("test.json")); print({"result": d["result"], "passed": d["passed"], "failed": d["failed"], "skipped": d["skipped"], "failed_runs": [{"variant": r["variant"], "scenario": r["scenario"], "case": r.get("case"), "rerun_args": r.get("rerun_args")} for r in d["runs"] if r["result"] == "failed"]})'
```

`run --json` / `test --json` の結果 JSON（`> run.json` / `> test.json`）と生 stderr ログ（`2> run.stderr.log` / `2> test.stderr.log`）は別ファイルに保存し、AI に最初に渡す出力は件数・失敗ケース・`rerun_args` だけに絞ります（ECU の生 stderr を丸ごと渡しません）。

Python（標準ライブラリのみ、`python -S` 対応）からは、`check_config()` が `vehicle_sil_launch check --json` を呼び出して `CheckResult`（`.ok`、`.result`、`.findings`、`.participants`、`.networks`、`.scenario`、`.raw`、`.variables(participant=None, writable=None, include_builtin=False)`）を返します。

```python
from vehicle_sil_control import check_config

res = check_config("vehicle_sil_launch", "simulation.yaml")
assert res.ok, res.findings
writable = res.variables(writable=True, include_builtin=False)
bus_vars = [v for v in res.variables(include_builtin=True) if v.get("builtin")]
```

組み込みのバス制御変数（`ecu.connected`、`ecu.bus.<net>.{connected,tx,rx}`）は `include_builtin=True` で一覧できます。Run 開始前に決めた時刻で CAN を遮断する場合はトップレベルの `faults:`（`simulation.yaml`、静的シナリオ、要求ファイルに記述可能。動的 `run_scenario` では拒否）、条件成立後など Run 中に特定 ECU の CAN/LIN/Ethernet 送受信を切り替える場合は `ecu.bus.<net>.{rx,tx,connected}` を使います（[simulation-run.md](simulation-run.md#バス側-faults-と-ecu-側ゲートの使い分け)）。`check` の指摘コード一覧とシナリオ構文の詳細は [simulation-check.md](simulation-check.md) と [scenario.md](scenario.md) を参照してください。

## 失敗時の段階調査

生の `*.timeline.json` やバイナリの `*.canlog` ファイルは丸読みしません（タイムライン JSON は数万点を含む場合があります）。代わりに次の 3 段階で調査します。

### 1. JSON 出力からの一次切り分け

まず `run --json` / `test --json` の標準出力 JSON と生 stderr ログを別ファイル（`> run.json 2> run.stderr.log`、または `> test.json 2> test.stderr.log`）に保存し、生の stderr を開く前に件数・失敗ケース・`failure`・`end_detail`・`rerun_args` の要約だけを AI に渡して切り分けます（[simulation-run.md](simulation-run.md#jsonrun---json)）。

- **`scenario.steps[].failure`**: `--timeline` なしでも失敗ステップに付与されます。`at_ms`、`code`、`conditions[]`（`variable`、`expected`、`actual`、`sample_ms`、任意の `compared`）、`writes[]`（`variable`、`at_ms`、`value`、`applied`、`reason`）を含みます。
- **`scenario.steps[].can_evidence`**: `--timeline` なしでも結果が決まった `expect_can` 手順（`passed` と `failed`）に付与されます（失敗した `expect_can` 手順では `failure.conditions` が空で、CAN の詳細は `can_evidence` と `message` に入ります）。`matched_count`（`0` = 対象未到着、`> 0` = 到着したが信号値不一致）と `signals[]` を確認し、`--record-can` 有効時は `first_seq`（`timeline j1939 <file> --detail <first_seq>`）または `seq`（`timeline can <file> --after-seq <seq-1> --limit 1`）から該当 `.canlog` 行へ直接進めます（[CAN・J1939 のアサーション](scenario.md#canj1939-のアサーションcodecsexpect_can)、[CAN・J1939 アサーションの証拠](timeline.md#canj1939-アサーションの証拠stepscan_evidence)）。
- **`end_detail`**: 異常終了時のみ付与されます（`failed_participant`、`failure_reason`、`timed_out`、`timeout_ms`。`timeout_ms` は `timed_out` が `true` のときのみ非 null）。
- **`runs[].rerun_args` と `runs[].rerun_command`**（`test --json`）: 失敗した run にだけ付与され、その 1 件を単独再現できます。プログラムからの呼び出し（特に Windows）では `rerun_args` を直接渡し（`subprocess.run([launcher, *args], shell=False)`）、相対パス解決のため元の作業ディレクトリを維持し、出力先は新しいディレクトリに分けます。`rerun_command` は POSIX シェル表示専用です（Windows の cmd / PowerShell へのコピペは非対応）。

### 2. 失敗ケースだけのタイムライン記録

`failure` と `end_detail` だけでは足りない場合、元の結果や記録を上書きしない新しい出力ディレクトリを指定して、失敗したケース**だけ**を対象に `--timeline`（必要に応じて `--record-events`、`--record-can`、必要な追加信号の `--record <P.var>`、`--record-after-fail-ms`）を付けて再実行し、結果 JSON と stderr を別ファイルへ保存します（`> rerun.json 2> rerun.stderr.log`）。

`rerun_args` は `-` で始まる相対パス設定ファイルだけに `./` を付け、末尾の `["--", "<config>"]` なしで `"run"` の直後に配置します（`--` で始まるオプション値は `--key=value` を維持）。新しいレポートでは追加フラグを末尾にも置けますが、**`"run"` の直後**に挿入すれば旧形式 `["--", "<config>"]` のレポートとも互換です（[examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py)）。

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  --record Engine.engine.speed --record Dashboard.dashboard.engine_speed \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json > rerun.json 2> rerun.stderr.log
```

`--timeline fail.timeline.json --record-can` を指定すると、`fail.timeline.json`（`bytes` と `sha256` を含む `can_log` サイドカー契約と、ネットワークあたり最大 10,000 フレーム・合計 20,000 フレームの上限付きインラインプレビュー `can_frames[]` を記録）と、同じ場所に兄弟バイナリファイル `fail.timeline.canlog`（既定 64 MiB、`--can-max-bytes` で調整可能）がセットで出力されます。**移動・コピー・共有するときは必ず両方をペアで扱ってください**。オフラインツールは `timeline.json` が `can_log` を宣言している場合**だけ**対応する兄弟 `.canlog` を検証して読み込み、欠損・不完全/破損・不一致ならエラーにします（`--record-can` を付けなかった実行は `can_log` を出力せず、既存の兄弟 `.canlog` を無視します）。

### 3. オフラインでの段階解析と差分比較

`timeline` サブコマンドはすべて **gRPC 不要**（JSON／旧インラインタイムライン、バイナリ `.canlog`、`timeline export`、および `.dbc`・正準 `.json` の `--codec` は `python3 -S` で動作します。`.yaml`・`.yml` コーデックは PyYAML が必要で `-S` が `site-packages` を無効化するため、`-S` を外して `python3 -m vehicle_sil_control ...` または `uv run --no-project --with pyyaml python -m vehicle_sil_control ...` で実行します）です。ここで「gRPC 不要」と「ネイティブライブラリ不要」を区別してください。JSON のみのタイムラインや旧インラインタイムライン（`can_log` なし）は Python 3.11+ 標準ライブラリだけで読めますが、バイナリ `.canlog`（`can_log` を宣言したタイムラインを含む）や `--codec` デコードでは `ctypes` 経由でネイティブ共有ライブラリ `vehicle_sil_can_log_c` を遅延読込します。ビルド済みの `tools` 配布物には `<tools>/python/vehicle_sil_control/_native/` に同梱済みで、ソースチェックアウトから使う場合は `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`（または通常の CMake ビルド）でビルドします（[control-api.md](control-api.md#python)）。`PYTHONPATH=<tools>/python`（リポジトリ直下では `PYTHONPATH=python`）を指定し、波形は `--var` と失敗前後の時間窓（`--limit` は全信号合計ではなく **1 信号あたりの上限** `limit_per_series`）、CAN／J1939 はバス・PGN・時刻範囲・件数で絞って照会します。

```sh
python -S -m vehicle_sil_control timeline summary fail.timeline.json --json
python -S -m vehicle_sil_control timeline window fail.timeline.json --var Engine.engine.speed --var Dashboard.dashboard.engine_speed --around-failure --before-ms 200 --after-ms 100 --limit 50 --json
python -S -m vehicle_sil_control timeline stats fail.timeline.json --participant Engine --json
python -S -m vehicle_sil_control timeline events fail.timeline.json --level warning --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --summary --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --network J1939_CAN --pgn 0xFF10 --from-ms 150 --to-ms 350 --limit 50 --json
python -S -m vehicle_sil_control timeline j1939 fail.timeline.json --network J1939_CAN --pgn 0x1FF20 --from-ms 150 --to-ms 350 --codec vehicle.dbc --json
python -S -m vehicle_sil_control timeline j1939 fail.timeline.json --detail 3 --codec J1939_CAN=vehicle.dbc --json
python -S -m vehicle_sil_control timeline export fail.timeline.json --format asc -o fail.asc --network J1939_CAN --from-ms 150 --to-ms 350 --json
python -S -m vehicle_sil_control timeline diff fail.timeline.json fixed.timeline.json --json
```

**再構成後のオリジナルペイロード PGN**（繰り返し指定可能な `--pgn`、`--pgn-prefix`、`--transport`、`--status`）で検索するには `timeline j1939`（シングルフレーム・BAM・RTS/CTS を 1 メッセージ = 1 行で再構成）を使い、1〜1785 バイトの全ペイロードと時系列の構成生フレーム `frames[]` を見るには各行の正準ハンドル `first_seq` を `--detail <FIRST_SEQ>` に渡します（`timeline can --pgn` は TP.CM `0xEC00` / TP.DT `0xEB00` などの生 29 ビットヘッダー PGN に一致）。どちらのコマンドも `--codec <NETWORK>=<FILE>`（`.dbc`/`.yaml`/`.yml`/`.json`。`--network` が 1 つだけのときはファイル名単独も可）に対応し、未完了／中断 TP 転送では物理値を抑止します。仕様の正本は [ランタイム信号デコード](j1939-codec.md#ランタイム信号デコードyamldbcpython-sdkgui-rest-api) と [CAN / J1939・信号デコードの 4 データソース対応表](control-api.md#can--j1939信号デコードの-4-データソース対応表) を参照してください。

必ず最初に `timeline can ... --summary --json` で `retention.available`、`oldest_ms..latest_ms`、`dropped_frames` を確認し、CAN の空ページ（`items: []`）を「該当なし」と誤読しないように次の 4 つを区別してください。

- **未走査（`scan_limited == true`、`has_more == true`、`cursor_seq != null`）**: チャンク走査上限に達して途中で止まっています。空ページでも継続カーソルがあれば `--after-seq <cursor_seq>`（逆順は `--before-seq <cursor_seq>`）で `has_more == false` まで読み進めます。
- **要求範囲の欠落（`requested_evicted == true` または `retention.untimed_dropped > 0`）**: **要求した時刻・範囲**がリング追い出しや時刻なし破棄の影響を受けています（`requested_evicted` は要求範囲の欠落を示し、`retention.dropped_frames` は録画全体の破棄統計です）。
- **走査完了して該当なし**: `retention.available == true`、`requested_evicted == false`、`scan_limited == false`、`has_more == false`、`retention.untimed_dropped == 0`、`items == []` で、かつ `retention.dropped_frames == 0`（録画全体で押し出しがなく、`total_frames == 0` や対象時刻が `oldest_ms` より前／`latest_ms` より後の場合も含む）または対象時刻が `[oldest_ms, latest_ms]` 内の場合です。
- **CAN 上での観測と受信 ECU の処理の区別**: `--record-can` は仮想バス上の受動観測であり、CAN 上でフレームを観測しても受信 ECU が処理したとは限りません。受信側 `events[]`（`timeline events`）、受信側 ECU 変数（`timeline window` / `stats`）、および `faults[]` と照合してください。
- **一致方式と複数 PGN の指定**: GUI `/can` 検索は数値一致に加えて 16 進前方一致にも対応しますが、CLI（`timeline can --id/--pgn/--sa/--da`）と SDK（`can_id`/`can_ids`、`pgn`/`pgns`、`sa`/`sas`、`da`/`das`）は**数値による完全一致**のみです。また `timeline can` の `--pgn` は単一値のみ受け付けるため、複数 PGN の絞り込みや空ページの継続走査は Python SDK の `pgns=[...]`（gRPC 不要、標準ライブラリ + 同梱/ビルド済み `vehicle_sil_can_log_c`）を使ってください。

```python
from vehicle_sil_control import Timeline

with Timeline.load("fail.timeline.json") as tl:
    after_seq = None
    matches = []
    while True:
        page = tl.can_frames(
            network="J1939_CAN",
            pgns=[0xF004, 0xFF10],
            from_ms=150,
            to_ms=350,
            after_seq=after_seq,
            scan_limit_chunks=16,
            limit=50,
        )
        matches.extend(page["items"])
        if not page["has_more"] or page["cursor_seq"] is None or len(matches) >= 50:
            break
        after_seq = page["cursor_seq"]
    print(
        len(matches),
        page["requested_evicted"],
        page["scan_limited"],
        page["retention"]["dropped_frames"],
    )
```

`timeline diff` でも `can.requested_evicted_before`、`can.requested_evicted_after`、`can.scan_limited`、`can.source_before`/`can.source_after`、および `limits.dropped` の欠損区間を確認し、比較できなかった範囲を挙動差と誤認しないでください。

同じ操作は Python からも `with Timeline.load(path) as tl:`、`Timeline.from_dict(data)`、`diff_timelines(before, after, ...)`、`decode_j1939_id(can_id)` で利用できます（不正入力時は `TimelineError` を送出します）。

## 対話プローブ（Code Mode と CLI）

`Launch`、`Serve`、`RunHandle`、`SimTime`、`check_config`、`dbc_to_codec_json`、JSON のみ／旧インライン `Timeline`、`diff_timelines` は Python 3.11 以降の標準ライブラリだけで動作します（`python -S` 対応、gRPC・ネイティブライブラリともに不要）。バイナリ `.canlog` およびランタイムコーデック操作（`CanLogReader`、`diff_can_logs()`、`export_can_log()`、`CanCodecRegistry`、`can_log` を宣言したタイムラインへの `Timeline` 照会）は実行時に `vehicle_sil_can_log_c` を遅延読込します（ビルド済み `tools` に同梱、ソースからは `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` でビルド。`.yaml`/`.yml` コーデック解析時のみ PyYAML を遅延読込）。ライブ gRPC 制御（`Control`、`launch.control()`、`run.control()`、および `can` / `j1939` を含むライブ CLI サブコマンド）は使用時に `grpcio` と `protobuf` を遅延読込します（`<tools>/python/requirements-control.txt`）。

### Python SDK（Code Mode）

```python
from vehicle_sil_control import Launch, ms, s

with Launch(
    "vehicle_sil_launch",
    "simulation.yaml",
    start_paused=True,
    stop_at_ms=2000,
    timeline="probe.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
) as launch:
    with launch.control() as c:
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(10))
        assert op.target("Engine").applied_at == ms(0)
        r = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            peers=["Engine", "Dashboard"],
            step=ms(10),
            max_duration=ms(600),
            collect=True,
            timeout=5.0,
        )
        assert r.matched and r.samples
        reached_at = r.time
        speed = r.snapshot.values["Engine"].values["engine.speed"]
        t = c.sim.run_until(s(1))
        eng = c.sample("Engine", at=t.now, timeout=5.0)
        assert eng.time == s(1)
        op2 = c.write(updates={"Engine": {"engine.throttle": 0.0}}, step=ms(10))
        assert op2.target("Engine").applied_at == t.now + ms(10)
        c.sim.step(ms(200))
    launch.stop()
    launch.wait()
    with launch.timeline() as tl:
        print(tl.summary()["variables"])
```

1 つの構成で複数回連続してプローブする場合は、`Serve(..., control=True)` と `with runner.start(...) as run:`、`run.control()`、`with run.timeline() as tl:` を使います。連続ループでは `ServeError`（`reason="reap-unconfirmed"`）や終了未確認を通常のケース失敗に丸めて次件を起動せず即座に打ち切り、`Serve` 終了後に `runner.returncode == 0` を確認してから総合合格としてください（[examples/launch_control/continuous_cases.py](../../examples/launch_control/continuous_cases.py)）。明示的な適用時刻（`at=...`）の指定や進行前の受付確認を分けたい場合は、`c.low.submit_write(...)` と `c.low.wait(seq, until="queued"|"done")` を併用します。停止時刻ちょうどでの実標本断定には `c.sample(peer, at=...)` を第一候補に使い（`c.snapshot(..., settle=True)` や Timeline の保持値と異なり `settled=True` でも古い標本を拒否し、`t % period == 0` のような周期転記を避けられます。なお `0 ms` は偽と評価されるため任意時刻は `is not None` で判定します）、試験側が時間を進める条件待ちには単独進行前提の `c.step_until(..., peers=[...])`、外部が時間を動かす系には `c.wait_until(peer, ..., after=...)` を使います（どちらの判定関数も組み込みの `bool` のみ返してください。複数条件には `all(...)` を使います）。既存 Run を維持したままシナリオを流す場合は `allow_scenarios=True` で起動し、`run_scenario(..., wait=True)` を使います（標準ライブラリのみで動作）。判定は戻り値の `scenario_result` 辞書と終了時の `run_result["scenarios"]` から取得し、動的シナリオの結果は `--timeline` には記録されません。

### ライブ Control CLI

すべてのライブ制御サブコマンドは、サブコマンド名の前後どちらでも `--json` を受け付けます。

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
export VEHICLE_SIL_CONTROL_RUN=<run_id>  # pass the same Run ID across follow-up `operation <seq>` calls
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
# While paused: queue first (`set` never advances time), advance time, then check the seq returned by `set --json`
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100 --wait queued --json
python -m vehicle_sil_control run-until 500 --json
python -m vehicle_sil_control operation <seq> --json
# While running (not paused): --wait done waits until applied
# python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 600 --wait done --json
# Live CAN / J1939 queries (requires --record-can --control):
python -m vehicle_sil_control can --summary --json
python -m vehicle_sil_control can --latest --network J1939_CAN --codec vehicle.dbc --json
python -m vehicle_sil_control j1939 --network J1939_CAN --pgn 0x1FF20 --codec vehicle.dbc --json
python -m vehicle_sil_control j1939 --detail 3 --codec J1939_CAN=vehicle.dbc --json
```

`set` は仮想時間を進めません。入力不正時は接続前に終了コード `2`、`--wait` が `queued` または `done` で対象失敗・タイムアウト・検証不一致となったときは既知の `seq`・`run`・対象別結果を残したまま終了コード `1` で終了します。`--control-credentials` が有効なとき、全体の `stop` には `admin` ロールのトークンが必要です（`operator` は `PERMISSION_DENIED` で拒否されます）。また、`peers --json` は `"participant"` キーを持つ要素のトップレベル配列を返し、`time --json` と `show --json` には `"run"` キーは含まれません。

### 仮想時間の主な境界ルール

- **`SimTime` と `*_ms: int` の使い分け**: `Control`、`c.sim`、`c.low` の時刻・期間引数には `SimTime`（`ms(x)`、`s(x)`、`ns(x)`、`SimTime.from_ms/from_s/from_ns`。属性 `.ns`、`.ms`、`.s`）が必須で、`Launch` / `Serve` / `Serve.start` の `*_ms` 引数（`stop_at_ms`、`timeout_ms` など）には整数ミリ秒（`int`）を渡します。
- **通常 `c.write()` と低水準 `c.low.submit_write()`**: ステップ 0 実行後に仮想時刻 `P` で停止している状態では、`c.write(updates=..., step=...)` / `until=...` が自動で `at=P + ns(1)`・`late="reject"` を送り、適用完了と実停止を検証します（初期保持のみ `0 ms` 適用で `until=ms(0)` が可能）。`step`/`until` を省略した場合は走行中のみ送信します（停止・初期保持では Write 0 回で拒否）。明示 `at`/`late` を使う `c.low.submit_write()` ではステップ 0 実行後に `at=P + ns(1)`（または `late="apply_next"`）を指定し、停止中に時刻を進めず `c.low.wait(seq, until="done")` を呼ばないでください。
- **自分の実停止・受動待機・予約の区別**: `c.sim.step()`、`c.sim.run_until()`、`c.sim.pause()` は自分の実停止まで確認して返るため、直後に `c.low.wait_paused()` を重ねません。外部操作の停止を待つ場合だけ `c.low.wait_paused()` を使い（外部命令の受付を確認してから待つ）、到着待ちや自動再開を伴わない予約には `c.low.pause(at=...)` を使います。
- **Run ID の固定**: すべての `Control` は同じチャネルの初回 `Ping` で非空の `PingReply.run` を固定し、Run 交代後に別 Run を選び直しません（`run-changed`）。`Serve` や複数回の CLI 実行をまたぐ照会では `run.control()` や `--run <id>` を指定してください。
- **手動実行でのタイムライン記録**: `scenario=...` なしで `timeline=...` を渡す場合は、`record`、`record_events=True`、`record_can=True` のいずれか 1 つ以上を指定します。

## 関連するドキュメント

- [simulation-check.md](simulation-check.md) — `check --json` のスキーマと指摘コード
- [simulation-run.md](simulation-run.md) — `run --json`、`test --json`、`serve`、`--request`
- [timeline.md](timeline.md) — `--timeline`、`--record`、`--record-events`、`--record-can`、`.canlog`、タイムライン JSON 形式
- [scenario.md](scenario.md) — YAML シナリオの構文、テンプレート、variant、case
- [control-api.md](control-api.md) — gRPC Control API、Python SDK、CLI、`can_export`、4 データソース CAN/J1939 対応表
- [j1939-codec.md](j1939-codec.md) — J1939 YAML/DBC ランタイム信号デコード、CLI/GUI ウォークスルー、`/api/can-codecs*`
- [external-api.md](external-api.md) — 外部 API、OpenAPI、JSON Schema
