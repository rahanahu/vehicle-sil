# YAML 入力契約

[English](../yaml-input-contract.md)

`vehicle-sil` が読み込むすべての YAML ファイルは、YAML 1.2 Core のスカラー解決を基準とした共通の入力規則に従い、各フィールドの型・値域検査の前に表記と構文を検査します。

| 知りたいこと | 参照先 |
|---|---|
| 必須のルート識別子と形式バージョン | [形式の識別子とバージョン](#形式の識別子とバージョン) |
| 真偽値・文字列・整数・実数の書き方 | [スカラーの規則](#スカラーの規則) |
| 明示的な `null` とキーの省略 | [null と省略](#null-と省略) |
| 分数・引用 16 進・テンプレート引き渡し・64 bit 精度 | [専用文字列表現と 64 bit 整数](#専用文字列表現と-64-bit-整数) |
| 宣言・単一文書・禁止構文・文字制限 | [構文と文字コードの制限](#構文と文字コードの制限) |
| 既存 YAML ファイルの移行確認 | [既存 YAML ファイルの移行手順](#既存-yaml-ファイルの移行手順) |

## 形式の識別子とバージョン

所有するすべての YAML ファイルは、ルートに形式バージョンを引用符なしの厳密な整数で記述する必要があります（`1.0`、`"1"`、`true` は、`simulation` / `peer` / `scenario` / `scenario_template` では `format-version`、`dashboard` / `project` / `codec` では `yaml-format-version` で拒否されます）。旧版ヘッダーや無印の Codec YAML は、`python3 -m vehicle_sil_control migrate-check` による確認を案内してエラーになります。

| 所有 YAML ファイル | 必須ルートヘッダー | スキーマ | リファレンス |
|---|---|---|---|
| シミュレーション構成 | `vehicle_sil_simulation: 3` | [schema/simulation.schema.json](../../schema/simulation.schema.json) | [simulation-config.md](simulation-config.md) |
| 独立した Peer 定義 | `vehicle_sil_peer: 1` | [schema/peer.schema.json](../../schema/peer.schema.json) | [simulation-config.md](simulation-config.md#独立した-peer-定義peervehicle_sil_peer-1) |
| シナリオ | `vehicle_sil_scenario: 2` | [schema/scenario.schema.json](../../schema/scenario.schema.json) | [scenario.md](scenario.md) |
| シナリオテンプレート | `vehicle_sil_scenario_template: 2` | [schema/scenario-template.schema.json](../../schema/scenario-template.schema.json) | [scenario.md](scenario.md#手順テンプレートtemplatevehicle_sil_scenario_template) |
| GUI プロジェクト既定設定（`vehicle-sil.yaml`） | `vehicle_sil_project: 2` | [schema/project.schema.json](../../schema/project.schema.json) | [gui.md](gui.md#プロジェクト設定ファイルvehicle-silyaml) |
| GUI ダッシュボード（`*.dashboard.yaml`） | `vehicle_sil_dashboard: 2` | [gui/protocol/dashboard.schema.json](../../gui/protocol/dashboard.schema.json) | [gui-screens.md](gui-screens.md#ダッシュボードのファイル) |
| CAN / J1939 Codec 定義 | `vehicle_sil_codec: 1` | [schema/codec.schema.json](../../schema/codec.schema.json) | [j1939-codec.md](j1939-codec.md) |

リポジトリ内の正本ダッシュボードスキーマは [gui/protocol/dashboard.schema.json](../../gui/protocol/dashboard.schema.json) ですが、配布テンプレート、`get_tools.py` が構成するユーザーワークスペース、および `vehicle_sil_launch init --kind dashboard` では `schema/dashboard.schema.json` に配置・参照されます。

```yaml
# Example simulation configuration (vehicle_sil_simulation: 3)
vehicle_sil_simulation: 3
time_step_ms: 10
networks:
  - name: J1939_CAN
    kind: can
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu, --port, "010"]
    step_ms: 10
```

```yaml
# Example CAN / J1939 Codec definition (vehicle_sil_codec: 1)
vehicle_sil_codec: 1
namespace: bench
messages:
  - name: Status
    proprietary_b: 0x0A
    signals:
      - {name: speed, start_bit: 0, length: 16, scale: 1/8, unit: rpm}
      - {name: pump, start_bit: 16, length: 2, values: {off: 0, on: 1}}
```

**この YAML 契約の対象外:**
- `.json` ファイル（シミュレーション構成の旧 JSON 形式 `2` や旧 JSON シナリオを含む）および JSON 専用の入口（`--request`、`--timeline`、`--control-metrics`、正準 Codec JSON `schema_version: 1`、`serve` の JSON コマンド・イベント）は YAML 規則ではなく JSON として読まれます。
- Vector `.dbc` ファイル、外部 SIL Kit 設定（`--silkit-config`）、Network Simulator 設定（`SchemaVersion: 1`）、およびリポジトリの CI・OpenAPI メタデータはそれぞれの形式を維持します。

## スカラーの規則

引用符のない plain スカラーは、まず禁止された数値表記を検査し、続いて YAML 1.2 Core の順（`null` -> `bool` -> `int` -> `real` -> `string`）で解決します。引用符で囲まれたスカラーおよびブロックスカラー（`|`、`>`）は常に文字列であり、パーサーが暗黙に数値や真偽値へ変換することはありません。

| スカラーの型 | 受理する無引用表記 | 拒否または別型になる表記 |
|---|---|---|
| 文字列 | `null`、`bool`、`int`、`real` および禁止数値表記に一致しないすべての語（`on`、`off`、`yes`、`no`、`y`、`n`、`Engine_1`、`010_port`、`2026-12-07`、`1:10` を含む） | 数値・真偽値・null に見える文字列は引用します（`"010"`、`"true"`、`"10"`、`"null"`）。 |
| 真偽値 | `true`、`false`（推奨）。Core 互換の `True`、`False`、`TRUE`、`FALSE` も同値として受理 | `on`、`off`、`yes`、`no`、`y`、`n`、および `tRuE` などの混在表記は文字列になります。 |
| 整数 | 符号付き 10 進 `[-+]?(0|[1-9][0-9]*)`（例: `0`、`10`、`+5`、`-40`）または符号なし小文字 16 進 `0x[0-9a-fA-F]+`（例: `0x0A`、`0x000A`） | 負の整数は 10 進で書きます。整数欄では実数（`1.0`、`1e3`）はエラーになります。 |
| 実数 | 小数点または指数を持つ有限な YAML 1.2 Core の 10 進数（`0.5`、`.5`、`1.`、`1e3`、`-2.5e-3`） | 実数欄は整数と実数の両方を受理します。オーバーフロー（`1e500`）および非ゼロの `0.0` へのアンダーフロー（`1e-500`）は `yaml-number-range` で拒否されます。 |

**禁止される単独の数値表記（`yaml-number-spelling`）:**
- 先頭に余分なゼロを持つ 10 進数（符号・小数点・指数付きを含む）: `010`、`-010`、`+010`、`00`、`01.5`、`01e3`
- 2 進・8 進の接頭辞: `0b1010`、`0B1010`、`0o10`、`0O10`（符号付きを含む）
- 桁区切りのアンダースコア: `1_000`、`0x1_0`、`1_0.5`
- 大文字または符号付きの 16 進数: `0X1F`、`-0x10`、`+0x10`
- 非有限の浮動小数: `.nan`、`.NaN`、`.NAN`、`.inf`、`+.inf`、`-.inf`、`.Inf`、`.INF`

この検査は単独の無引用数値トークン全体にのみ適用されるため、`Engine_1` や `010_port` などの識別子は正当な文字列として受理されます。

## null と省略

`null`、`Null`、`NULL`、`~`、およびコロンの後の空値は `null` に解決され、`""` は空文字列になります。省略可能なキーを書かない場合は既定値または継承値が使われ、明示的な `null` は nullable と定められた欄でのみ受理されます。

| ファイル・欄 | 明示的な `null` の扱い |
|---|---|
| `simulation`: `variants.<name>` | 空の上書きとして受理します（`{}` と同じ）。 |
| `simulation`: `participants[].variables.<name>.unit` | ECU 側の単位を明示的に消去します（省略時は元の単位を継承）。 |
| `dashboard`: `items[].options`（入れ子の値） | JSON の `null` としてそのまま保持します（`collapsed: null` は型エラー。`false` は省略）。 |
| `codec`: `proprietary_a: null` | PGN `0xEF00` の旧略記として受理します（`proprietary_a: {}` を推奨）。 |
| その他の省略可能なキー（`namespace`、`selector`、`sa`、`da`、`simulation`、`paths.*` 等） | `yaml-type` で拒否されます。使わない場合はキーごと省略してください。 |

## 専用文字列表現と 64 bit 整数

- **Codec の `scale`・`offset`・`min`・`max`**: 有限な整数・実数に加えて、正確な 10 進・指数・有理分数の文字列（`1/8`、`"1/8"`、`"-1/2"`、`"1e-3"`、`"10"`、`"1.00000000000000001"`）を受理します。先頭ゼロ付き（`"010"`）や前後の空白を含む文字列は拒否され、raw 境界の計算は正確な有理数で行います。
- **Simulation の `networks[].external.ethertypes`**: 整数値に加えて、引用符付きの 16 進文字列（`"0x88b5"`）を受理します。
- **Scenario テンプレートの `"${name}"`**: 解決済みのパラメーター値を元の型（`bool`・`int`・`real`・`string`）のまま渡し、展開後の文字列を YAML として再パースしません。
- **64 bit 整数精度と Dashboard の `options`**: C++ と Python の読み手は 53 bit 浮動小数点を経由せず原字句から整数を変換します。`*.dashboard.yaml` の自由形式 `items[].options` でブラウザーの JavaScript へ JSON 数値として渡す整数は JavaScript の安全整数範囲 `±(2^53 - 1)`（`±9007199254740991`）に制限されるため、より広い識別子は文字列として渡してください。

## 構文と文字コードの制限

- **YAML バージョン宣言**: `%YAML 1.2` は任意です（宣言時は `---` が必須）。`%YAML 1.1`、その他のバージョン、重複する `%YAML`、未知のディレクティブ、および `%TAG` は拒否されます（`yaml-version` / `yaml-syntax`）。
- **単一文書**: 1 ファイルにつき文書はちょうど 1 つです（先頭の `---` と末尾の 1 つの `...` は許可、第 2 文書や末尾の空 `---` は拒否）。
- **所有 `.yaml` / `.yml` は常に YAML として解析**: 先頭の非空白文字が `{` であっても、所有 YAML ファイルおよびインライン YAML は JSON ではなく YAML のフローマッピングとして読まれます。
- **キーの重複**: 同一マッピング内の重複キーは、引用やエスケープを復号した文字列で比較し、`yaml-duplicate-key` として初出位置と重複位置の両方を報告して拒否します。
- **禁止される YAML 構文**: アンカー（`&name`）、エイリアス（`*name`）、マージキー（`<<`）、明示タグ（`!tag`、`!!str`、`!!int`）、および複雑キー（フローコレクション内の無引用の先頭 `?`・`:`・単独 `-`）は拒否されます。
- **文字コードと文字制限**: UTF-8（先頭 BOM は最大 1 つ、改行は `LF` または `CRLF`、単独 `CR` と `NUL` バイトは拒否）。インデント・区切りに生タブは使わずスペースを使います（文字列データのタブは二重引用内の `\t`）。生の `NEL`（`U+0085`）、`LS`（`U+2028`）、`PS`（`U+2029`）、単独の UTF-16 サロゲート、二重引用内のアクティブな `\x80`..`\xFF` エスケープは拒否されるため、直接 UTF-8 文字を書くか `\uXXXX` / `\UXXXXXXXX` を使ってください。
- **診断**: エラーはファイル名、1 始まりの行と Unicode スカラー列、フィールドパス、原文トークン、エラーコード（`yaml-syntax`、`yaml-version`、`yaml-limit`、`yaml-number-spelling`、`yaml-number-range`、`yaml-duplicate-key`、`yaml-type`、`simulation` / `peer` / `scenario` / `scenario_template` の `format-version`、または `dashboard` / `project` / `codec` の `yaml-format-version`）を返します。JSON Schema と `yaml-language-server` は構造・キー・JSON Schema の型と範囲を検査し、`010` や整数欄の `1.0`、64 bit 厳密範囲、`yaml-duplicate-key` などの原文規則は `vehicle-sil` の各ツールが検査します。

## 既存 YAML ファイルの移行手順

旧版 YAML の形式バージョンを上げる前に、読み取り専用の移行検査ツールを実行してください。ファイルを自動で書き換えることはないため、報告された指摘を手動で修正してからルート形式ヘッダーを更新します。

**ビルド済みツールアーカイブから実行する場合**（`vehicle_sil_control` は `<tools>/python` に同梱されており、`migrate-check` には PyYAML が必要なため `-S` は使えません）:

```sh
# PyYAML が導入済みの Python を使う場合:
PYTHONPATH=<tools>/python python3 -m vehicle_sil_control migrate-check <file-or-dir>...

# システムに PyYAML が入っていない場合（uv と同梱の requirements.txt を使用）:
PYTHONPATH=<tools>/python uv run --no-project --with-requirements <tools>/python/requirements.txt \
  python -P -m vehicle_sil_control migrate-check <file-or-dir>...
```

Windows のコマンドプロンプトでは、先に `set "PYTHONPATH=<tools>\python"` を設定してから `uv run --no-project --with-requirements <tools>\python\requirements.txt python -P -m vehicle_sil_control migrate-check <file-or-dir>...` を実行してください。

**`vehicle_sil_control` と PyYAML が導入済みの環境（またはソースチェックアウト）で実行する場合:**

```sh
python3 -m vehicle_sil_control migrate-check <file-or-dir>...
python3 -m vehicle_sil_control migrate-check --json <file-or-dir>...
```

`vehicle-sil` のソースリポジトリではラッパーの `python3 tools/yaml_migrate_check.py <file-or-dir>...` も利用できます。

このツールは参照先のテンプレート・Codec（`networks[].codecs`、`codecs[].file`）・`vehicle-sil.yaml` のリンク先もたどり、優先順（旧新両方で成功するが意味が変わる `both_ok_diff`、新契約エラー `new_error`、版ヘッダー更新 `version_header`、未検証 `unverified_legacy`）に報告します。旧ツールごとの解釈と共通 YAML 1.2 Core 契約の比較に加えて、次も検査します。

- 所有する YAML 形式の既知の真偽値専用フィールド（`required`、`manual`、`enabled`、`describe`、`all_frames`、`absent`、`falling`、`settle`、`extended`、`signed`、`collapsed`、`boolean` 型のテンプレートパラメーターなど）に書かれた無引用の YAML 1.1 真偽語（`yes`/`no`/`on`/`off`/`y`/`n`、大文字・小文字を問わず）を検出し、`true` または `false` への修正を案内します。
- CAN/J1939 Codec YAML のキー・構造・意味規則（正準 JSON 専用の `raw_min`/`raw_max` などの未知キー、列挙信号 `values` の排他規則、`codec_yaml` のビット配置や範囲規則を含む）も検査し、`migrate-check` を通過したファイルが直後の Codec スキーマ検査で失敗するのを防ぎます。
