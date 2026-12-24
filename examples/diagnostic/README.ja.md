# 診断器サンプル（SIL Kit / Vector XL 直結）

[English](README.md)

1 つの共通 CAN 診断処理（`diagnostic_core.hpp`）を、2 つの薄い入口から動かすサンプルです。

- `vehicle_sil_diagnostic`: 標準の `ecu_main` 実行ファイル（`Ecu::can("DIAG_CAN")`、`on_step`）。Vector XL や `vxlapi` への依存はなく、すべてのプラットフォームでビルドされます。`--describe` の `features` に `"vector-xl-direct"` を宣言し、対応する Vector XL 直結実行先ペアの契約を示します（DLL や実機の利用可能性は表しません）。
- `vehicle_sil_diagnostic_xl`: Vector XL 直結の実行ファイル（SIL Kit participant、Registry、仮想時計を作りません）。Windows で Vector XL Driver Library SDK が検出された構成だけでビルドされます。

## 試験用パラメータ

このサンプルは専用テストバス（`DIAG_CAN`）上で最小の要求・応答を行う試験用作例です。汎用診断規格（UDS / OBD-II 等）や実車向けのコマンドではありません。

- 初回ステップから `100 ms` 後に要求を 1 回送信（自動再送なし）
- 標準 11 ビット CAN ID `0x701`（要求）、`0x709`（応答）、1 バイトの相関値（`0x01`）
- 応答期限 `30 ms`（`send_time <= ts < send_time + 30 ms`）

## SIL 側で動かす

```sh
vehicle_sil_diagnostic --describe
vehicle_sil_diagnostic --local --run-for-ms 200
vehicle_sil_diagnostic --registry-uri silkit://localhost:8500
```

## Vector XL 直結で動かす（Windows + Vector XL SDK）

先に利用可能なチャネルを確認し、`--list-targets --json` の `can` 欄から `hw_type`、`hw_index`、`serial`、`hw_channel` を取得して指定します。

```sh
vehicle_sil_vector_xl_bridge --list-targets --json
vehicle_sil_diagnostic_xl --xl-target virtual --xl-channel 1 --expect-xl 100,0,0,0
```

- ポート有効化と最初の実時間 `Host` アプリ処理の正常到達を確認し、終了要求や既知の Fault がなければ `stdout` に固定行 `vector-xl-ready` を 1 度 flush します。
- エラーや Fault の理由は `stderr` に出力します。
- 終了コード: `0` 正常停止（`SIGINT` / `SIGTERM` / `Ctrl+Break` / コンソール終了）または `--help`、`1` 稼働中の異常、`3` セットアップ失敗（対象欠落・不一致・区別不能、ドライバー／ポート失敗）、`4` 引数不正。
