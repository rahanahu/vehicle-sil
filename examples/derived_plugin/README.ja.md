# 派生変数プラグインの例

[English](README.md)

このディレクトリには、独立した C99 派生変数プラグイン（`efficiency_plugin.c`）と宣言マニフェスト（`derived.json`、`schema/derived.schema.json` 準拠）を収録しています。`vehicle-sil` 本体を変更・再ビルドせずに新しいプラグインをコンパイルして組み込めます。

## 共有ライブラリのビルド

配布ツールアーカイブ（ヘッダーは `include/vehicle_sil/scenario/derived_plugin_v1.h`）を使う場合は `-Itools/current/include`（または `-I<tools>/include`）を指定します。リポジトリのチェックアウト内では `-I../../libs/scenario/include` を指定します。

### Linux

```bash
# 配布ツールアーカイブを使う場合:
cc -std=c99 -O2 -Wall -Wextra -Werror -shared -fPIC \
  -Itools/current/include \
  efficiency_plugin.c -o libefficiency_monitor.so

# リポジトリのチェックアウト内:
cc -std=c99 -O2 -Wall -Wextra -Werror -shared -fPIC \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o libefficiency_monitor.so
```

### Windows (MSYS2 UCRT64)

```bash
# 配布ツールアーカイブを使う場合:
gcc -std=c99 -O2 -Wall -Wextra -Werror -shared -static-libgcc \
  -Itools/current/include \
  efficiency_plugin.c -o efficiency_monitor.dll

# リポジトリのチェックアウト内:
gcc -std=c99 -O2 -Wall -Wextra -Werror -shared -static-libgcc \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o efficiency_monitor.dll
```

> **ABI 上の注意:** `create(config_json, config_json_len, out_handle)` に渡される `config_json` は NUL 終端されている保証がありません。`efficiency_plugin.c` は上限検査のうえ `config_json_len` バイトを NUL 終端バッファへコピーし、`isfinite()` と `ratio_min <= ratio_max`、`step()` での `VSIL_SAMPLE_VALID` および有限値を検証します。

`--timeline` 実行中に依存先が停止・無効化されると、観測済みの派生系列の `series[].gaps` に `derived_invalid` が記録され、次の新しい標本で補間なしに再開します。

## 検査と実行

```bash
# 1. Declarative check (loads no shared library)
vehicle_sil_launch check simulation.yaml \
  --scenario scenario.yaml \
  --derived derived.json

# 2. Run with explicit authorization
vehicle_sil_launch run simulation.yaml \
  --scenario scenario.yaml \
  --derived derived.json \
  --allow-derived-plugin efficiency_monitor="$(pwd)/libefficiency_monitor.so" \
  --timeline out.timeline.json
```

マニフェスト、ABI、実行時セマンティクスの詳細は [docs/ja/derived-plugins.md](../../docs/ja/derived-plugins.md) を参照してください。
