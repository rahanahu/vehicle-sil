# 派生変数プラグインの例

[English](README.md)

このディレクトリには、独立した C99 派生変数プラグイン（`efficiency_plugin.c`）と宣言マニフェスト（`derived.json`）を収録しています。`vehicle-sil` 本体を変更・再ビルドせずに新しいプラグインをコンパイルして組み込めます。

## 共有ライブラリのビルド

### Linux

```bash
cc -std=c99 -O2 -shared -fPIC \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o libefficiency_monitor.so
```

### Windows (MSYS2 UCRT64)

```bash
gcc -std=c99 -O2 -shared -static-libgcc \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o efficiency_monitor.dll
```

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
