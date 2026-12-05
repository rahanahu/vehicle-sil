# AI コーディングエージェントとの連携

[English](../ai-workflow.md)

このガイドでは、AI コーディングエージェントを使って `vehicle-sil` の構成やシナリオを作成し、コンテキストを圧迫せずに失敗を調査し、Python や CLI から対話的にシミュレーションを検証する手順をまとめます。すべての手順は決定論的な仮想時間、構造化された `--json` 出力、オフラインのタイムライン解析を前提としています。

## 利用者向けの公式スキル

`vehicle-sil` には、ECU 開発・統合・テストの利用者向けとして、モデルや製品に中立な 3 つの公式スキルが含まれています。

| スキル | ファイル | 用途 |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../../skills/vehicle-sil-scenarios/SKILL.md) | `check --json` / `check_config()` による ECU・組み込み変数スキーマの発見、`simulation.yaml` と YAML シナリオ（`faults:` や `ecu.bus.<net>.*` を含む）の作成、`run --json` / `test --json` の実行。 |
| `vehicle-sil-debug` | [SKILL.md](../../skills/vehicle-sil-debug/SKILL.md) | `failure`・`end_detail`・`rerun_args` による一次切り分け、失敗ケースだけの `--timeline` + `.canlog` 記録、`python -S -m vehicle_sil_control timeline` での段階調査。 |
| `vehicle-sil-probe` | [SKILL.md](../../skills/vehicle-sil-probe/SKILL.md) | Python（`Launch`/`Serve`、`Control`、`SimTime`、`write_and_apply`、`step_until`、`snapshot(..., settle=True)`、`run_scenario`、`Timeline`）または `--json` Control CLI による対話プローブ。 |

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

ECU の変数名、型、範囲、列挙項目は推測せず、実行対象の ECU を `check --json` または `check_config()` で確認します。手順は [シナリオ用スキル](../../skills/vehicle-sil-scenarios/SKILL.md)、書式は [シナリオ仕様](scenario.md) を参照してください。

## 失敗時の段階調査

大きいタイムラインを丸ごとモデルに渡さず、結果の JSON から失敗時刻と変数を絞り、失敗ケースだけを再実行します。実行例は [デバッグ用スキル](../../skills/vehicle-sil-debug/SKILL.md)、ファイルとサイドカーの契約は [タイムライン仕様](timeline.md) にあります。

## 対話プローブ（Code Mode と CLI）

仮想時刻の進行と変数の読み書きは、対象 Run に束縛した `Control` で行います。停止時刻と各 ECU のサンプル時刻を区別してください。[対話プローブ用スキル](../../skills/vehicle-sil-probe/SKILL.md) に手順が、[Control API](control-api.md) に契約があります。

## 関連するドキュメント

- [simulation-check.md](simulation-check.md) — `check --json` のスキーマと指摘コード
- [simulation-run.md](simulation-run.md) — `run --json`、`test --json`、`serve`、`--request`
- [timeline.md](timeline.md) — `--timeline`、`--record`、`--record-events`、`--record-can`、`.canlog`、タイムライン JSON 形式
- [scenario.md](scenario.md) — YAML シナリオの構文、テンプレート、variant、case
- [control-api.md](control-api.md) — gRPC Control API、Python SDK、CLI リファレンス
- [external-api.md](external-api.md) — 外部 API、OpenAPI、JSON Schema
