# AI コーディングエージェントとの連携

[English](../ai-workflow.md)

このガイドでは、AI コーディングエージェントを使って `vehicle-sil` の構成やシナリオを作成し、コンテキストを圧迫せずに失敗を調査し、Python や CLI から対話的にシミュレーションを検証する手順をまとめます。すべての手順は決定論的な仮想時間、構造化された `--json` 出力、オフラインのタイムライン解析を前提としています。

## 利用者向けの公式スキル

`vehicle-sil` には、ECU 開発・統合・テストの利用者向けとして、モデルや製品に中立な 3 つの公式スキルが含まれています。

| スキル | ファイル | 用途 |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../../.agents/skills/vehicle-sil-scenarios/SKILL.md) | `check --json` / `check_config()` による ECU・組み込み変数スキーマの発見、`simulation.yaml` と YAML シナリオ（`faults:` や `ecu.bus.<net>.*` を含む）の作成、`run --json` / `test --json` の実行。 |
| `vehicle-sil-debug` | [SKILL.md](../../.agents/skills/vehicle-sil-debug/SKILL.md) | `failure`・`end_detail`・`rerun_args` による一次切り分け、失敗ケースだけの `--timeline` + `.canlog` 記録、`python -S -m vehicle_sil_control timeline` での段階調査。 |
| `vehicle-sil-probe` | [SKILL.md](../../.agents/skills/vehicle-sil-probe/SKILL.md) | Python（`Launch`/`Serve`、`Control`、`SimTime`、`write_and_apply`、`step_until`、`snapshot(..., settle=True)`、`run_scenario`、`Timeline`）または `--json` Control CLI による対話プローブ。 |

### プロジェクトへの導入

各配布物に含まれる内容は次のとおりです。

- **プロジェクトテンプレート（`vehicle-sil-template-<version>.zip`）**: 上記 3 つの公式スキルが実体ファイルとして `.agents/skills/vehicle-sil-*` に、対応する JSON Schema が `schema/` にあらかじめ同梱されています。`.agents/skills/` に対応するエージェント（Codex、Copilot、Gemini CLI など）は自動で読み込みます。
- **ビルド済みツールアーカイブ（`vehicle-sil-tools-<version>-<platform>`）**: 同じ 3 つのスキルが `skills/vehicle-sil-*` に、JSON Schema が `schema/` に入っています。既存プロジェクトの `.agents/skills/` へ `skills/vehicle-sil-*` をコピーして使います。
- **Claude Code**: 別コピーを持たず、`.claude/skills/` からリンクします。

```sh
mkdir -p .claude/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  ln -s "../../.agents/skills/$s" ".claude/skills/$s"
done
```

### 既存プロジェクトでのスキル更新

既存プロジェクトを新しいバージョンへ更新して `python3 get_tools.py` を再実行すると、`tools/vehicle-sil-tools-<version>-<platform>/` に新しいツール一式（更新済みの `skills/vehicle-sil-*` を含む）が展開され、同名の `schema/*.json` が上書きされます。一方で **`.agents/skills/` と `.claude/skills/` は更新されずそのまま残る**ため、利用者が加えた編集やリンクが黙って上書きされることはありません。

ローカルでの変更有無を確認したうえで、新しく展開されたツールディレクトリから公式スキルを手動で揃えます。

```sh
T="tools/vehicle-sil-tools-<version>-<platform>"
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  diff -ru ".agents/skills/$s" "$T/skills/$s" || true
done
mkdir -p .agents/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  rm -rf ".agents/skills/$s" && cp -R "$T/skills/$s" ".agents/skills/$s"
done
```

`../../.agents/skills/<name>` を指す `.claude/skills/<name>` のシンボリックリンクは更新後もそのまま有効です（リンクが無ければ上の `ln -s` ループを実行してください）。また、`.agents/skills/` 内の別名の独自スキルはそのまま残ります。

## 実行手段の使い分け

| 作業 | 推奨する手段 | 補足 |
|---|---|---|
| 回帰テスト、CI スイート、variant / case の網羅 | YAML シナリオ（`vehicle_sil_launch run --scenario`、`test`） | ECU の `--describe` と静的照合でき、決定論的で `--timeline` 記録に対応。 |
| 単発のライブ確認や手動書き込み | Control CLI（`python -m vehicle_sil_control ... --json`） | `peers`、`show`、`snapshot`、`set`、`operation`、`step`、`run-until` を即実行可能。 |
| 条件分岐ループ、スイープ、反復実験 | Python SDK（`Launch` / `Serve` + `Control`） | `SimTime`、`write_and_apply`、`step_until`、`run_scenario`、`Timeline` で柔軟に制御可能。 |

## スキーマ発見と検証ループ

シナリオを書く前に、participant 名・変数名・型・範囲・enum 項目を推測せず、対象の ECU から照会します。

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --timeout-ms 30000 --json
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json
```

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

まず `run --json` または `test --json` の構造化出力を確認します（[simulation-run.md](simulation-run.md#jsonrun---json)）。

- **`scenario.steps[].failure`**: `--timeline` なしでも失敗ステップに付与されます。`at_ms`、`code`、`conditions[]`（`variable`、`expected`、`actual`、`sample_ms`、任意の `compared`）、`writes[]`（`variable`、`at_ms`、`value`、`applied`、`reason`）を含みます。
- **`end_detail`**: 異常終了時のみ付与されます（`failed_participant`、`failure_reason`、`timed_out`、`timeout_ms`。`timeout_ms` は `timed_out` が `true` のときのみ非 null）。
- **`runs[].rerun_args` と `runs[].rerun_command`**（`test --json`）: 失敗した run にだけ付与され、その 1 件を単独再現できます。

### 2. 失敗ケースだけのタイムライン記録

`failure` と `end_detail` だけでは足りない場合、失敗したケースだけ `--timeline`（必要に応じて `--record-events`、`--record-can`、`--record <P.var>`、`--record-after-fail-ms`）を付けて再実行します。

`rerun_args` からコマンドを組み立てるときは、追加フラグを末尾ではなく **`"run"` の直後**（または `"--"` の前）に挿入します。`-` で始まる設定ファイル名では `rerun_args` の末尾が `["--", "<config>"]` になるためです。

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json
```

`--timeline fail.timeline.json --record-can` を指定すると、`fail.timeline.json`（`bytes` と `sha256` を含む `can_log` サイドカー契約と、ネットワークあたり最大 10,000 フレーム・合計 20,000 フレームの上限付きインラインプレビュー `can_frames[]` を記録）と、同じ場所に兄弟バイナリファイル `fail.timeline.canlog`（既定 64 MiB、`--can-max-bytes` で調整可能）がセットで出力されます。コピーや比較では必ず両方をセットで扱ってください（`timeline.json` が `can_log` を宣言している場合、オフラインツールは兄弟 `.canlog` をその契約と照合し、欠損・不完全/破損・不一致ならエラーにします。`--record-can` を付けなかった実行は `can_log` を出力せず、既存の兄弟 `.canlog` を無視します）。

### 3. オフラインでの段階解析と差分比較

`timeline` サブコマンドはすべて Python 標準ライブラリのみで動作します（`python -S` 対応、gRPC 不要）。`PYTHONPATH=<tools>/python`（リポジトリ直下では `PYTHONPATH=python`）を指定して実行します。

```sh
python -S -m vehicle_sil_control timeline summary fail.timeline.json --json
python -S -m vehicle_sil_control timeline window fail.timeline.json --around-failure --before-ms 200 --after-ms 100 --json
python -S -m vehicle_sil_control timeline stats fail.timeline.json --participant Engine --json
python -S -m vehicle_sil_control timeline events fail.timeline.json --level warning --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --summary --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --network J1939_CAN --pgn 0xFF10 --from-ms 150 --to-ms 350 --json
python -S -m vehicle_sil_control timeline diff fail.timeline.json fixed.timeline.json --json
```

必ず最初に `timeline can ... --summary --json` で `retention.available`、`oldest_ms..latest_ms`、`dropped_frames` を確認し、「未記録・保持範囲外（`requested_evicted`、`scan_limited`）」「保持範囲内だが該当フレームなし」「バス上にはあるが対象 ECU の受信は未確認（`faults[]` や受信 ECU 状態を確認）」を混同しないようにします。`timeline diff` でも `can.requested_evicted_before`、`can.requested_evicted_after`、`can.scan_limited`、`can.source_before`/`can.source_after`、および `limits.dropped` の欠損区間を確認し、比較できなかった範囲を挙動差と誤認しないでください。

同じ操作は Python からも `with Timeline.load(path) as tl:`、`Timeline.from_dict(data)`、`diff_timelines(before, after, ...)`、`decode_j1939_id(can_id)` で利用できます（不正入力時は `TimelineError` を送出します）。

## 対話プローブ（Code Mode と CLI）

`Launch`、`Serve`、`RunHandle`、`SimTime`、`check_config`、`Timeline`、`diff_timelines` は Python 3.11 以降の標準ライブラリだけで動作します（`python -S` 対応）。ライブ gRPC 制御（`Control`、`launch.control()`、`run.control()`、およびライブ CLI サブコマンド）は使用時に `grpcio` と `protobuf` を遅延読込します（`<tools>/python/requirements-control.txt`）。

### Python SDK（Code Mode）

```python
from vehicle_sil_control import Launch, ms, ns, s

with Launch(
    "vehicle_sil_launch",
    "simulation.yaml",
    start_paused=True,
    stop_at_ms=2000,
    timeline="probe.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
) as launch:
    with launch.control() as c:
        c.sim.wait_paused()
        c.write_and_apply({"Engine": {"engine.throttle": 50.0}}, at=ms(0), step=ms(10))
        res = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            step=ms(10),
            max_duration=ms(600),
            peers=("Engine", "Dashboard"),
            collect=True,
        )
        assert res.matched and res.samples
        t = c.sim.run_until_and_wait(s(1))
        snap = c.snapshot(["Engine", "Dashboard"], builtin=False, settle=True, timeout=5.0)
        assert snap.consistent and snap.settled
        c.write_and_apply({"Engine": {"engine.throttle": 0.0}}, at=t.now + ns(1), step=ms(10))
        c.sim.step_and_wait(ms(200))
    launch.stop()
    launch.wait()
    with launch.timeline() as tl:
        print(tl.summary()["variables"])
```

1 つの構成で複数回連続してプローブする場合は、`Serve(..., control=True)` と `with runner.start(...) as run:`、`run.control()`、`with run.timeline() as tl:` を使います。停止時刻ちょうどのサンプルで判定するときは `c.snapshot(..., settle=True)` を使いますが、`settle=True` が待つのはその時刻にサンプルが予定されている接続済み仮想時間 peer のみであり、予定のない時刻（グリッド外停止や `sample_period > step` など）では待たずに直前サンプルのまま返るため、`snap.values[peer].time` も確認します。既存 Run を維持したままシナリオを流す場合は `allow_scenarios=True` で起動し、`run_scenario(..., wait=True)` を使います（標準ライブラリのみで動作）。判定は戻り値の `scenario_result` 辞書と終了時の `run_result["scenarios"]` から取得し、動的シナリオの結果は `--timeline` には記録されません。

### ライブ Control CLI

すべてのライブ制御サブコマンドは、サブコマンド名の前後どちらでも `--json` を受け付けます。

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
# While paused: queue first, advance time, then check the seq returned by `set --json`
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100 --wait queued --json
python -m vehicle_sil_control run-until 500 --json
python -m vehicle_sil_control operation <seq> --json
# While running (not paused): --wait done waits until applied
# python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 600 --wait done --json
```

`set` は `--wait` が `queued` または `done` でいずれかの対象が失敗したときに終了コード 1 で終了します。

### 仮想時間の主な境界ルール

- **`SimTime` と `*_ms: int` の使い分け**: `Control` と `c.sim` の時刻・期間引数には `SimTime`（`ms(x)`、`s(x)`、`ns(x)`、`SimTime.from_ms/from_s/from_ns`。属性 `.ns`、`.ms`、`.s`）が必須で、`Launch` / `Serve` / `Serve.start` の `*_ms` 引数（`stop_at_ms`、`timeout_ms` など）には整数ミリ秒（`int`）を渡します。
- **一時停止後の書き込み時刻**: ステップ 0 実行後に仮想時刻 `P` で停止している状態では、一部の peer がすでに `P` のステップを実行済みです。`write_and_apply()` は渡された `at` をずらさないため（`step=...` は一時停止中の `done` 待ちデッドロックを解消するための指定）、`at=P` ではなく `at=P + ns(1)`（または `late="apply_next"`）を `write_and_apply(..., at=P + ns(1), step=...)` と組み合わせて使います（`at=ms(0)` がステップ 0 の前に効くのは `--start-paused` の開始前停止だけです）。
- **停止中に `done` を待たない**: キュー済みの書き込みは ECU ステップ内で確定します。停止中は `write_and_apply(..., step=...)` を使うか、`until="queued"` を待ってから時刻を進め、その後に `until="done"` を待ちます。
- **1 つの run への束縛**: `Serve` に対しては必ず `run.control()`（CLI では `--run <id>`）を使い、`run-required` / `run-changed` を防ぎます。
- **手動実行でのタイムライン記録**: `scenario=...` なしで `timeline=...` を渡す場合は、`record`、`record_events=True`、`record_can=True` のいずれか 1 つ以上を指定します。

## 関連するドキュメント

- [simulation-check.md](simulation-check.md) — `check --json` のスキーマと指摘コード
- [simulation-run.md](simulation-run.md) — `run --json`、`test --json`、`serve`、`--request`
- [timeline.md](timeline.md) — `--timeline`、`--record`、`--record-events`、`--record-can`、`.canlog`、タイムライン JSON 形式
- [scenario.md](scenario.md) — YAML シナリオの構文、テンプレート、variant、case
- [control-api.md](control-api.md) — gRPC Control API、Python SDK、CLI リファレンス
- [external-api.md](external-api.md) — 外部 API、OpenAPI、JSON Schema
