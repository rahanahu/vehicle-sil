# Ethernet の ECU の作り方

[English](../ethernet-guide.md)

`vehicle_sil::Ecu` から仮想時間で生のイーサネットフレームを送受信する方法、`ChannelOptions`（MAC アドレス、`Accept` フィルタ、バッファ容量、送信トークン）の設定、および `Simulation` や `ecu_main()` 実行ファイル（`vehicle_sil_launch`）での実行方法を説明します。`Port`、`VirtualEthernetBus`、`SilKitEthPort`、`outstanding` 保存則の内部仕様は [internals/ethernet.md](../internals/ethernet.md) にあります。

`vehicle-sil` が扱うのは生のレイヤ 2 イーサネットフレーム（6 バイトの宛先 MAC アドレスからペイロード末尾まで、4 バイトの FCS はなし）です。TCP/IP スタックはなく、送信元 MAC アドレスより後ろのバイト列は解釈しません。

| したいこと | 使うもの | 節 |
|---|---|---|
| ヘッダー・CMake ターゲット・名前空間を調べる | `vehicle_sil::eth`、`vehicle_sil::simulation` | [ヘッダーと CMake ターゲット](#ヘッダーと-cmake-ターゲット) |
| イーサネットチャネルを作ってフレームを送受信する | `Ecu::ethernet()`、`on_frame()`、`receive()`、`send()` | [ECU のクラスでイーサネットを使う](#ecu-のクラスでイーサネットを使う) |
| フレームの組み立てと MAC アドレスの解析 | `eth::Frame`、`eth::MacAddress` | [フレームと MAC アドレス](#フレームと-mac-アドレス) |
| 受信フィルタと容量の上限を設定する | `eth::ChannelOptions`、`eth::Accept` | [チャネル設定と上限](#チャネル設定と上限) |
| 送信完了／失敗の通知を受け取る | `on_transmit()`、`send(..., token)`、`ChannelStatistics` | [送信通知と統計](#送信通知と統計) |
| シミュレーション実行や実イーサネットへの接続 | `Simulation`、`ecu_main()`、`kind: ethernet`、`ecu.connected` | [イーサネットのシミュレーション設定と実行](#イーサネットのシミュレーション設定と実行) |

1 プロセスの `Simulation` と別プロセスの `ecu_main()` の両方を動かせる完全な例は [examples/ethernet](../../examples/ethernet) にあります。

## ヘッダーと CMake ターゲット

`vehicle_sil::Ecu` を使う ECU は通常 `vehicle_sil::simulation` をリンクします（CMake では `vehicle_sil_add_ecu()` を使えます）。これにより `vehicle_sil::ecu`、`vehicle_sil::eth`、`vehicle_sil::eth_silkit` が推移的にリンクされます。

| ヘッダー（`#include`） | CMake ターゲット | 名前空間 | 主なシンボル |
|---|---|---|---|
| `vehicle_sil/ecu/ecu.hpp` | `vehicle_sil::simulation`（または `vehicle_sil::ecu`） | `vehicle_sil` | `Ecu`（`ethernet()`） |
| `vehicle_sil/simulation/simulation.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `Simulation`、`SilKitOptions`、`SimulationError` |
| `vehicle_sil/simulation/ecu_main.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `ecu_main()`、`EcuMainOptions` |
| `vehicle_sil/eth/frame.hpp` | `vehicle_sil::simulation`（または `vehicle_sil::eth`） | `vehicle_sil::eth` | `Frame`、`MacAddress`、`TimedFrame`、`kHeaderBytes`、`kDefaultMaxFrameBytes`、`kDefaultMinFrameBytes`、`kBroadcast` |
| `vehicle_sil/eth/channel.hpp` | `vehicle_sil::simulation`（または `vehicle_sil::eth`） | `vehicle_sil::eth` | `Channel`、`ChannelOptions`、`Accept`、`SendStatus`、`TransmitEvent`、`ChannelStatistics` |
| `vehicle_sil/eth/port.hpp` | `vehicle_sil::simulation`（または `vehicle_sil::eth`） | `vehicle_sil::eth` | `Port`、`TransmitCapabilities`、`SendResult`、`PortEvent` |
| `vehicle_sil/eth/virtual_ethernet_bus.hpp` | `vehicle_sil::simulation`（または `vehicle_sil::eth`） | `vehicle_sil::eth` | `VirtualEthernetBus`、`VirtualEthernetBusOptions`、`VirtualEthernetEndpointOptions` |
| `vehicle_sil/eth_silkit/silkit_eth_port.hpp` | `vehicle_sil::eth_silkit`（`vehicle_sil::simulation` もリンク） | `vehicle_sil::eth` | `SilKitEthPort`、`SilKitEthPortOptions`、`SilKitEthPortStatistics` |

## ECU のクラスでイーサネットを使う

実行が始まる前に、ECU のコンストラクター内で `ecu.ethernet(network, options)` を呼びます。1 つの ECU は同じイーサネットネットワーク名につき 1 つのチャネルだけを持てます（J1939、生 CAN、LIN のネットワーク名とも重複できません）。`vehicle_sil::Ecu&` に対して ECU を書けば、`Simulation()`（`LocalBench` / `VirtualEthernetBus`）でも `Simulation(SilKitOptions{})`（`Peer` / `SilKitEthPort`）でも同じコードがそのまま動きます。

以下は [examples/ethernet/ethernet_ecus.hpp](../../examples/ethernet/ethernet_ecus.hpp) を抜粋したものです（`eth` は `vehicle_sil::eth`）。`Sensor` は `on_frame()` で受信し `ecu.every()` で周期送信します。`Display` は自分宛てのフレームだけを通す（`eth::Accept::Addressed`）設定にし、`ecu.on_step()` の中から `receive()` で取り出します:

```cpp
class Sensor
{
public:
    explicit Sensor(vehicle_sil::Ecu& ecu) :
      channel_(ecu.ethernet("ETH", {.mac = kSensorMac}))
    {
        ecu.input("sensor.value", &value_, {.min = 0.0, .max = 65535.0});
        ecu.output("sensor.acked", &acked_);
        channel_.on_frame([this](const vehicle_sil::eth::TimedFrame& received) {
            if (received.frame.destination() == kSensorMac && is_ack(received.frame.bytes()))
            {
                ++acked_;
            }
        });
        ecu.every(100ms, [this](vehicle_sil::SimTime) {
            std::array<std::uint8_t, 21> bytes = build_reading(kDisplayMac, kSensorMac, value_);
            static_cast<void>(channel_.send(bytes));
        });
    }

private:
    vehicle_sil::eth::Channel& channel_;
    int value_ = 20;
    int acked_ = 0;
};

class Display
{
public:
    explicit Display(vehicle_sil::Ecu& ecu) :
      channel_(ecu.ethernet("ETH", {.mac = kDisplayMac, .accept = vehicle_sil::eth::Accept::Addressed}))
    {
        ecu.output("display.value", &value_);
        ecu.on_step([this](vehicle_sil::SimTime) {
            while (const auto received = channel_.receive())
            {
                if (is_reading(received->frame.bytes()))
                {
                    value_ = decode_value(received->frame.bytes());
                    static_cast<void>(channel_.send(build_ack(received->frame.source(), kDisplayMac)));
                }
            }
        });
    }

private:
    vehicle_sil::eth::Channel& channel_;
    int value_ = 0;
};
```

### ステップ内の処理順と配信ルール

仮想時刻 `now` の 1 ステップは次の順に進みます:

1. **受信（`on_transmit` と `on_frame`）**: 時刻 `< now` のポートイベントと受信フレームを先に取り出します。`accept` と長さ検査を通ったフレームは `(time, 送信元 MAC bytes[6..11], 到着順)` で決定論的にソートされ、まず `on_transmit()` ハンドラ、続いて `on_frame()` ハンドラが呼ばれます。
2. **変数の書き込みとアプリ処理（`on_step`、`every`、`at`）**: 予約された変数書き込みが反映され、アプリのコールバックが実行されます。`receive()` はこのステップのフレームを同じソート順で 1 つずつ返します。ハンドラと `receive()` は独立しており、`on_frame()` を使っても `receive()` のフレームは消費されません。`receive()` を使ったチャネルでステップ終了時に取り残されたフレームは破棄され、`frames_not_taken` に数えられます。
3. **送信（`send`）**: `send()` はステップ内（`on_frame()`、`on_transmit()`、`on_step()`、`every()`、`at()` の中）でのみ呼べます（ステップ外では `std::logic_error`）。受け付けられたフレームはステップ末尾（`flush`）で `now` の時刻を付けて送出されます。

| ルール | 動作 |
|---|---|
| ハブ配信 | 同じイーサネットネットワーク上のほかの全チャネルが宛先 MAC にかかわらず受信します（自分自身が送ったフレームは受信しません）。 |
| 受信ステップ | 時刻 `t` のステップで送信したフレームは、各受信側で「開始時刻が `t` より真に後の最初のステップ」で受信されます。 |
| 最小フレーム長 | `kHeaderBytes`（14 バイト）未満は同期的に失敗（`SendStatus::InvalidFrame`）します。60 バイト（`kDefaultMinFrameBytes`）未満のフレームは SIL Kit イーサネットと揃えるため配信時に 0 パディングされます。 |
| 仮想時間専用 | `Ecu::ethernet()` は仮想時間専用です（実時間モードの `Peer` では `std::logic_error` を送出します）。 |

## フレームと MAC アドレス

`eth::Frame` は最大 `Frame::kCapacity`（`2048`）バイトをヒープ確保なしでインライン保持します:

| 型・メンバー | 意味 |
|---|---|
| `eth::MacAddress::parse(text)` | `"02:00:00:00:00:01"` 形式（`:` または `-` 区切りの 2 桁 16 進 × 6）を解析し、不正な形式では `std::nullopt` を返します。 |
| `MacAddress::to_string()`、`is_broadcast()`、`is_multicast()` | 小文字 `:` 区切り文字列化、`ff:ff:ff:ff:ff:ff`（`kBroadcast`）判定、グループビット（`bytes[0] & 0x01`）判定を行います。 |
| `eth::Frame::from(bytes)`、`assign(bytes)` | `std::span<const std::uint8_t>` をコピーします。`bytes.size() > Frame::kCapacity` のときは空 / `false` を返します。 |
| `Frame::pad_to(length)` | `min(length, Frame::kCapacity)` バイトまで 0 を末尾に補います。 |
| `Frame::destination()`、`source()` | バイト `0..5` および `6..11` を返します（長さ不足時は全 0）。 |
| `eth::TimedFrame` | `{ SimTime time, Frame frame }`。受信時の `time` は送信側のステップ時刻（非同期の外部送信元では受信時のステップ時刻）です。 |

## チャネル設定と上限

構築前に設定値を検証するには `eth::Channel::validate(options)` を使います。容量 `0`、`[kHeaderBytes, Frame::kCapacity]` 範囲外の `max_frame_bytes`、`mac` なしの `Accept::Addressed`、`port_event_capacity > 0` かつ `port_transmit_queue_capacity > port_event_capacity` のときは `std::invalid_argument` を送出します。

| オプション（`eth::ChannelOptions`） | 既定値 | 意味 |
|---|---|---|
| `send_capacity` | `256` | 1 ステップで `send()` が受け付ける上限フレーム数。超過すると `SendStatus::QueueFull` を返します。 |
| `receive_capacity` | `1024` | 1 ステップで保持するフィルタ後受信フレーム数の上限。超過分は破棄され `receive_overflows` に加算されます。 |
| `max_frame_bytes` | `1522`（`kDefaultMaxFrameBytes`） | 最大フレーム長（FCS なし、`14..2048` バイト）。超過した受信フレームは破棄されます（`frames_invalid`）。 |
| `mac` | `std::nullopt` | チャネル自身の MAC アドレス。`Accept::Addressed` のフィルタリングと `Ecu::describe()`（`networks[].mac`）の報告に使われます。`send()` は送信元 MAC を上書き・検証しません。 |
| `accept` | `Accept::All` | `Accept::All` はネットワーク上の全フレームを渡し、`Accept::Addressed` は `mac`・`kBroadcast`・`multicast` 一覧宛てのみを渡します。 |
| `multicast` | `{}` | `Accept::Addressed` 時に追加で受け入れる宛先マルチキャストアドレスの一覧。 |
| `transmit_event_capacity` | `0`（自動算出） | `TransmitEvent` のチャネル側バッファ容量（`0` のとき `max(1024, 2 * send_capacity, port_transmit_queue_capacity + send_capacity)`）。 |
| `port_inbox_capacity` | `0`（自動算出） | 下位ポートの受信キュー容量（`0` のとき `Channel::port_inbox_capacity()` により `2 * receive_capacity`）。2 倍にすることで 1 ステップあたり `receive_capacity` 以下なら欠落ゼロを保証します。 |
| `port_event_capacity` | `0`（自動算出） | 下位ポートのイベントキュー容量（`0` のとき `max(1024, 2 * send_capacity, 実効 transmit_event_capacity, port_transmit_queue_capacity)`）。 |
| `port_transmit_queue_capacity` | `0`（バックエンド既定） | 下位ポートで未確認のまま滞留できる最大送信フレーム数（`> 0` でインフライト送信数を制限）。 |

**`ChannelOptions::mac` と `vehicle_sil_launch check`**: ECU の MAC アドレスが固定されている場合は `options.mac` を必ず指定してください。`vehicle_sil_launch check` は `--describe` の `networks[].mac` を使って重複 MAC アドレスを検出し（`ethernet-duplicate-mac`）、外部イーサネットブリッジ接続時の送信元 MAC フィルタを自動構成します（[simulation-check.md](simulation-check.md) および [simulation-config.md](simulation-config.md) を参照）。

## 送信通知と統計

`Channel::send()` は同期結果 `eth::SendStatus`（`Ok`、`QueueFull`、`InvalidFrame`）を返します。2 引数オーバーロード `send(bytes, token)` / `send(frame, token)` では任意の `std::uint64_t token`（`0` も有効値）を紐付けられます:

```cpp
channel_.on_transmit([](const vehicle_sil::eth::TransmitEvent& ev) {
    if (ev.kind == vehicle_sil::eth::TransmitEvent::Kind::Failed)
    {
        // ev.token identifies which frame failed at ev.time (sent at ev.send_time)
    }
});
if (channel_.send(bytes, my_token) == vehicle_sil::eth::SendStatus::Ok)
{
    // Await TransmitEvent in a subsequent step (T' > T)
}
```

- `on_transmit()` ハンドラは実行開始前に登録し、後続ステップ `T' > T` の `process()` 段階で `on_frame()` より先に呼ばれます。
- 仮想時間（`VirtualEthernetBus` および `SilKitEthPort`）では `channel_.transmit_capabilities()` が `TransmitCapabilities::Correlated` を返します。`Ok` で受け付けられた送信は `TransmitEvent::Kind::Completed` または `Failed` が配送される（あるいはイベントあふれになる）まで `ChannelStatistics::outstanding` に計上されます。
- `ChannelStatistics` は単調増加カウンター群（`frames_received`、`frames_taken`、`frames_not_taken`、`receive_overflows`、`frames_filtered`、`frames_invalid`、`frames_sent`、`sends_rejected`、`frames_dropped`、`transmit_completed`、`transmit_failed`、`port_receive_overflows`、`port_event_overflows`、`transmit_event_overflows`）と現在の未確認数 `outstanding` を保持します。`receive_overflows > 0`、`port_event_overflows > 0`、`transmit_event_overflows > 0` は容量設定エラーとして扱ってください。

## イーサネットのシミュレーション設定と実行

`simulation.yaml`（`vehicle_sil_simulation: 3`）では `kind: ethernet` でネットワークを宣言します（[examples/ethernet/simulation.yaml](../../examples/ethernet/simulation.yaml)）:

```yaml
vehicle_sil_simulation: 3

networks:
  - name: ETH
    kind: ethernet
participants:
  - name: Sensor
    command: [sensor/vehicle_sil_eth_sensor_ecu]
    step_ms: 10
  - name: Display
    command: [display/vehicle_sil_eth_display_ecu]
    step_ms: 5
```

- **ECU のバス切断**: `ecu.connected` で participant の全バスを一括切断でき、`ecu.bus.<net>.{connected,tx,rx}` で個別のイーサネットネットワーク `<net>` を方向別にゲートできます（[examples/ethernet/scenarios/exchange.yaml](../../examples/ethernet/scenarios/exchange.yaml)）。TX 切断中も `send()` 自体は `Ok` を返した後にフレームを破棄し（`frames_dropped`）、次ステップで `TransmitEvent::Kind::Failed` を通知します。
- **外部イーサネットとの接続**: `vehicle_sil_ethernet_bridge` または `external:` / `--connect` を使って物理 NIC・TAP デバイス・pcap インターフェースと接続できます（[ethernet-bridge.md](ethernet-bridge.md) および [simulation-config.md](simulation-config.md) を参照）。時刻同期外の外部送信元からのフレームは到着ステップが非決定的になる点に注意してください。
- **内部仕様の参照**: ポート契約、`VirtualEthernetBus` のハブ仕様、`SilKitEthPort` の相関スロット詳細、メモリ使用量の見積もりは [internals/ethernet.md](../internals/ethernet.md) と [internals/execution.md](../internals/execution.md) にあります。

## 関連するドキュメント

| 読むもの | 内容 |
|---|---|
| [examples/ethernet](../../examples/ethernet) | 単一プロセス版と `ecu_main()` 版を含む完全なイーサネットの例 |
| [ecu-executable.md](ecu-executable.md) | `ecu_main()`、`--describe`（`networks[].mac`）、`ecu.bus.<net>.*` |
| [simulation-config.md](simulation-config.md) | `networks[].kind: ethernet` と `external:` ブリッジフィルタ |
| [simulation-check.md](simulation-check.md) | `ethernet-duplicate-mac`、`ethernet-mac-unknown`、`connect-filter` |
| [ethernet-bridge.md](ethernet-bridge.md) | `vehicle_sil_ethernet_bridge`（Linux TAP/packet/pcap・Windows Npcap） |
| [internals/ethernet.md](../internals/ethernet.md) | ポート契約、`VirtualEthernetBus`、`SilKitEthPort`、`outstanding` 保存則 |
| [internals/execution.md](../internals/execution.md) | `Ecu` のステップ実行順と `ecu.connected` / `ecu.bus.<net>.*` ゲート |
