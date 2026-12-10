# 通信復旧後の最初の active サンプルを検証する

[English](README.md)

10 ms 周期で動作する 2 つの CAN ECU（`Sender` と `Receiver`）を使い、通信復旧直後の最初の `active` サイクルに ECU が古いキャッシュ値を出してしまう不具合を、`wait_until` 直後の `expect` や `within_ms` 付きの `expect` がなぜ見逃してしまうのか（偽合格するのか）と、その正しい検証パターンを示します。

## ECU のモデル

- `Sender`（`sender/main.cpp`）は `CAN0`（`0x100`）へ 10 ms ごとに `sender.oil_temp` を送信します。
- `Receiver`（`receiver/main.cpp`）は `VariableOptions::availability` 付きの `receiver.oil_temp` を出力します。100 ms 以上フレームが届かないと、最後に保持していた値（`90` degC）を残したまま `receiver.oil_temp` を `inactive` にします。
- `Sender` が新しい値（`40` degC）で再接続したとき:
  - `Receiver.receiver.buggy_first_cycle: false`（**正常 / 修正版**）では、利用状態を `inactive -> active` に変えるのと同じ 10 ms サイクル（`810 ms`）で `oil_temp` を `40` に更新します。
  - `Receiver.receiver.buggy_first_cycle: true`（**不具合版**）では、`810 ms` に古い `90` のまま利用状態だけを `active` にし、1 サイクル遅れた `820 ms` に `40` を反映します。

## `wait_until` + `expect` や `within_ms` が不具合を見逃す理由

```sh
cd build/linux-gcc-debug/examples/first_cycle_recovery
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/antipattern_wait_until_and_within.yaml \
  --param buggy_first_cycle=true
```

1. `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` は `810 ms` で条件成立を観測しますが（`at_ms: 810`）、待つ手順自体は `P + time_step_ms` で終了します（`P` は `810 ms` より後の最初の controller ステップ。この構成では `P = 820 ms`・`end_ms = 830 ms`）。そのため直後の `expect` は `830 ms` を見てしまい、`40` で合格します。
2. `within_ms: 300` を付けた `expect: { Receiver.receiver.oil_temp: { availability: active, eq: 55 } }` は区間内の「どこかの 1 点」で両方が成り立てば合格するため、最初の `active` サイクルの古い値を見送り、次のサイクルで合格します。

## パターン 1: 復旧時刻が既知の場合（固定の `at_ms`）

復旧フレームの到着時刻が既知のとき（`800 ms` に送信 -> 最初の `Receiver` サイクルは `810 ms`）は、`within_ms` を付けず、その `at_ms` に対して `availability` と値を同時に確認します。

```sh
# Normal / fixed -> exit 0 (PASS)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/known_recovery_fixed_time.yaml

# Buggy -> exit 1 (FAIL at 810 ms: actual 90, expected eq 40)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/known_recovery_fixed_time.yaml \
  --param buggy_first_cycle=true
```

## パターン 2: 復旧時刻が可変の場合（保存した `--timeline`）

復旧時刻が事前に固定できない場合は、`wait_until: { Receiver.receiver.oil_temp: { availability: active } }` を含むシナリオを `--timeline` 付きで実行し、`check_first_active_sample.py`（`python3 -S` 標準ライブラリのみ）で `series[].availability` の `inactive -> active` 遷移時刻を求め、その時刻のサンプル値を検証します。

```sh
# Normal / fixed -> exit 0 (PASS at 470 ms)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/variable_recovery_wait.yaml \
  --timeline normal.timeline.json
PYTHONPATH=../../../../python python3 -S check_first_active_sample.py \
  normal.timeline.json --var Receiver.receiver.oil_temp --expected 40

# Buggy -> exit 1 (FAIL at 470 ms: value 90, expected 40)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/variable_recovery_wait.yaml \
  --param buggy_first_cycle=true \
  --timeline buggy.timeline.json
PYTHONPATH=../../../../python python3 -S check_first_active_sample.py \
  buggy.timeline.json --var Receiver.receiver.oil_temp --expected 40
```

`check_first_active_sample.py` は、復旧自体が起きなかった場合（`inactive -> active` 遷移なし）や、遷移時刻の値を証明できない場合（`availability` 履歴なし、`availability_dropped` や `limits.dropped` による欠落、遷移時刻より前で `last_ms` が終了、`null` 値、`control-link-late-values`、または `samples: as_sent` で遷移時刻ちょうどの点がない場合）も必ず失敗します。
