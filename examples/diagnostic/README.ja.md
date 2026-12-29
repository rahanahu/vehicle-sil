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

- **`--expect-xl` の値**: 上例の `100,0,0,0` は Fake XL テストドライバー（`vehicle_sil_vector_xl_bridge_on_fake`）の例です。実際の Vector XL ドライバーでは、`vehicle_sil_vector_xl_bridge --list-targets --json` が対象チャネルについて返した実値の `hw_type,hw_index,serial,hw_channel` を指定してください。
- **競合・使用中判定のスコープ差**: `vehicle_sil_vector_xl_bridge` は Vector Virtual CAN では仮想デバイス単位（`xl-virtual-<hw_type>-<hw_index>`）、物理機器ではチャネル単位（`xl-<hw_type>-<hw_index>-<serial>-<hw_channel>`）で OS レベルのブリッジ印を置きます。GUI（`vehicle-sil-gui --direct-xl`）から起動した場合は、GUI サーバー内で 5 要素 `(target, hw_type, hw_index, serial, hw_channel)`（`target` は `"virtual"` または `"physical"`。4 項目の CLI 引数 `--expect-xl hw_type,hw_index,serial,hw_channel` とは区別）をキーとしてチャネル単位に排他予約し、外部ブリッジの印は共有表示として区別します。CLI から `vehicle_sil_diagnostic_xl` を直接起動した場合はブリッジ印を置かないため、別プロセスのブリッジの `--list-targets` では `in_use` として表示されません。

- ポート有効化と最初の実時間 `Host` アプリ処理の正常到達を確認し、終了要求や既知の Fault がなければ `stdout` に固定行 `vector-xl-ready` を 1 度 flush します。
- 任意オプション `--stop-on-stdin-eof`: 親プロセスが専用の `stdin` パイプ（Windows 等の管理起動ランチャーでは無名パイプ）を渡すことを前提とし、EOF に達したとき正常停止（終了コード `0`）します。POSIX では `S_ISFIFO` かつ `O_RDONLY`（`O_PATH` を除く）を検査するため読み取り専用の名前付き FIFO も受理され、`O_RDWR` / `O_PATH` の FIFO、通常ファイル、`/dev/null`、ソケット、PTY、閉じた `stdin`、書き込み端パイプ（および Windows 上の非パイプ `stdin`）はドライバー／ポートを開く前に終了コード `3` で拒否します。既に閉じたパイプはドライバー／ポートを開かずに終了コード `0` で終了します。未指定時は従来どおり `stdin` を無視します。
- 初回のチップ状態照会が一度も受理されないまま拒否された場合、`stderr` に `vector-xl-monitor-unavailable <理由>` を 1 行だけ出力し、Fault に昇格せず運転を継続します。一度受理された後の連続失敗は従来どおり Fault（終了コード `1`）になります。
- **起動失敗と無条件再試行の禁止:** ポート有効化と実時間ステップは `vector-xl-ready` の出力・観測より前に開始します。そのため起動失敗（ready 出力失敗、ready 前の異常、親側の起動タイムアウト等）でも CAN フレーム（`0x701`）が既に送信済みの場合があります。呼び出し側は起動失敗時に無条件で自動再試行してはいけません。
- エラーや Fault の理由は `stderr` に出力します。
- 終了コード: `0` 正常停止（`SIGINT` / `SIGTERM` / `Ctrl+Break` / コンソール終了 / `--stop-on-stdin-eof` の EOF）または `--help`、`1` 稼働中の異常、`3` セットアップ失敗（対象欠落・不一致・区別不能、`--stop-on-stdin-eof` の非パイプ指定、ドライバー／ポート失敗）、`4` 引数不正。
