# 派生変数プラグイン（`--derived`、`--allow-derived-plugin`）

[English](../derived-plugins.md)

派生変数プラグインを使うと、`vehicle-sil` 本体の C++ コードを変更・再ビルドせずに、履歴・ヒステリシス・複数 ECU 横断計算を含む読取専用の `Real` 変数を静的シナリオ実行へ追加できます。宣言した派生変数は、既存のシナリオ YAML の `expect` や `wait_until` でそのまま監視でき、`--timeline` にも記録できます。

## 信頼境界と CLI の使い方

宣言とネイティブ共有ライブラリの許可は厳格に分離しています。

- **宣言マニフェスト（`--derived <manifest.json>`）**: プラグイン名・仮想 participant 名・出力変数名・周期・トリガー変数・実 ECU 入力・JSON 設定を宣言します。共有ライブラリのパス・実行時許可・外部コマンドは**記述できません**（`schema/derived.schema.json`）。
- **静的検査（`check`）**: 各 ECU の `--describe` スキーマに対してマニフェスト・シナリオ・`--record` を検証します。**共有ライブラリは一切ロードしません**。
- **実行（`run`）**: コマンドラインの `--allow-derived-plugin <name>=<abs-path>`（複数指定可）で明示的に許可された絶対パスのみロードします。`--request` ファイル・シミュレーション設定ファイル・環境変数からの暗黙許可はありません。

```bash
# 共有ライブラリをロードせずにマニフェストとシナリオを検査する
vehicle_sil_launch check simulation.yaml \
  --scenario scenarios/check_efficiency.yaml \
  --derived derived.json

# 宣言した各プラグイン名を絶対パスで明示許可して実行する
vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/check_efficiency.yaml \
  --derived derived.json \
  --allow-derived-plugin efficiency_monitor=/abs/path/to/libefficiency_monitor.so \
  --timeline out.timeline.json
```

### 対応入口と非対応経路

| コマンド・経路 | 扱い |
|---|---|
| `vehicle_sil_launch check <config> --scenario <file> --derived <manifest.json>` | 対応（宣言検査のみ。`--allow-derived-plugin` は拒否） |
| `vehicle_sil_launch run <config> --scenario <file> --derived <manifest.json> --allow-derived-plugin <name>=<abs-path>` | 対応（`--allow-derived-plugin` は複数指定可・絶対パス必須） |
| `serve`、`test`、`check --scenario-only`、`--request` JSON、`--allow-scenarios` | 明示的な usage / schema エラーで拒否 |

`--derived` を指定しない実行ではプラグインホストを生成せず、既存の実行経路に依存関係や性能のオーバーヘッドを増やしません。

## 宣言マニフェスト（`schema/derived.schema.json`）

```json
{
  "$schema": "../../schema/derived.schema.json",
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_fast",
      "plugin": "efficiency_monitor",
      "participant": "Derived",
      "step_ms": 1,
      "trigger": "PressureEcu.probe.echo",
      "inputs": [
        "PressureEcu.probe.echo",
        "CurrentEcu.probe.echo"
      ],
      "outputs": [
        "eff.ratio",
        "eff.consec_fault"
      ],
      "config": {
        "ratio_min": 0.4,
        "ratio_max": 0.6
      }
    }
  ]
}
```

主な規則:

- `plugin` は ABI 上のプラグイン名（`VsilDerivedPluginV1::name` および `--allow-derived-plugin <name>=<abs-path>` と完全一致必須）です。`id` は省略可能なインスタンス別名（既定は `plugin`）で、同一ライブラリを異なる設定・入力・出力で複数インスタンス化できます。
- `participant` は読取専用の仮想 participant を追加します。出力はすべて型 `Real`・因果 `Output`（シナリオから `set` 書込みすると `scenario-not-writable` で拒否）となり、シミュレーション設定の既存 participant 名とは重複できません。
- `inputs` には実 ECU 変数のみ指定できます（派生変数から別の派生変数への連鎖は不可）。`trigger` は `inputs` に含まれる必要があります。
- 入力元 ECU の購読は `--record` や `--timeline` の指定から独立しており、シナリオや `--record` で要求していない入力変数が Timeline に露出することはありません。

## C99 ABI（`derived_plugin_v1.h`）

プラグインは `vehicle_sil/scenario/derived_plugin_v1.h` の純 C99 ABI を実装し、単一シンボルを公開します。

- **配布ツールアーカイブ**: `include/vehicle_sil/scenario/derived_plugin_v1.h` — `-Itools/current/include`（または `-I<tools>/include`）を付けてコンパイルします。宣言マニフェストのスキーマ `schema/derived.schema.json` はツール・テンプレート両方のアーカイブに同梱されます（`get_tools.py` で更新）。
- **リポジトリ内ビルド**: [`libs/scenario/include/vehicle_sil/scenario/derived_plugin_v1.h`](../../libs/scenario/include/vehicle_sil/scenario/derived_plugin_v1.h) — `-Ilibs/scenario/include` を付けてコンパイルします。

```c
VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void);
```

ECU やレジストリの起動前に検証される必須契約:

- `abi_version == VSIL_DERIVED_ABI_VERSION`（`1`）。
- `name` が非 NULL・非空で、マニフェスト宣言および許可指定のプラグイン名と完全一致すること。
- 4 つのコールバック（`create`、`destroy`、`reset`、`step`）がすべて非 NULL であること。
- C ABI 境界を越えて C++ 例外を送出しないこと。
- **`config_json_len` 安全性**: `create(config_json, config_json_len, out_handle)` に渡される `config_json` は **NUL 終端されている保証がありません**。`strstr`/`strtod` 等の文字列関数を使う前に、上限検査のうえ `config_json_len` バイトを NUL 終端バッファへコピーしてください。
- **入力検証**: `step()` では `VSIL_OUTPUT_NEW_SAMPLE` を返す前に `(inputs[i].flags & VSIL_SAMPLE_VALID) != 0`、`isfinite(inputs[i].value)`、および計算結果が有限であることを確認してください。
- ロード途中で失敗した場合、先に生成済みのインスタンスを逆順で `destroy`・アンロードしてから終了コード `3`（`SetupFailed`）で終了します。

### 実行時セマンティクス

- **トリガーと 3 状態出力**: `step()` は全入力が健全（接続済み・停止中でない・実標本あり）かつ `trigger` 変数に新しい実標本（`(gen, seq, sample_ns)`）が到着したときだけ呼ばれます。出力は `VSIL_OUTPUT_NEW_SAMPLE`（有限の IEEE-754 `double`）・`VSIL_OUTPUT_HELD`・`VSIL_OUTPUT_INVALID` の 3 状態で返します。
- **依存先の停止・再起動と Timeline ギャップ**: いずれかの入力が不健全になると、ホストは `reset()` を 1 回呼んで履歴を破棄し、出力を `Invalid` にします（欠測や停止中を合格にしません）。`--timeline` 記録時、既に 1 点以上観測済みの派生系列（`--record` 専用の派生変数を含む）には `series[].gaps` に `kind: "derived_invalid"` が記録されて保持補間が切断され、次の `VSIL_OUTPUT_NEW_SAMPLE`（復帰前後が同一値の場合を含む）でクローズされます。非トリガー依存先が再起動しても、トリガー側から次の新しい実標本が来るまで `Invalid` を維持し、停止前の古いトリガーを再消費しません。
- **フェイルクローズ**: `step()` または `reset()` の非 0 返却、あるいは非有限値（`NaN`/`Inf`）の出力は `derived-error` でシナリオを失敗終了します（先行ステップの失敗がある場合は先行失敗を保持）。
- **Windows DLL 解決**: Windows では UTF-8 から UTF-16 へ変換して `LoadLibraryExW(..., LOAD_WITH_ALTERED_SEARCH_PATH)` でロードし、OS エラー文も `FormatMessageW` から UTF-8 へ変換します。プラグイン DLL と同じディレクトリに配置した依存 DLL は `PATH` 変更なしで解決されます。

最小の C99 プラグイン実装と Linux / Windows でのビルド手順は [`examples/derived_plugin/README.ja.md`](../../examples/derived_plugin/README.ja.md) を参照してください。
