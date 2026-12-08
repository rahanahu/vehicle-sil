# Writing Ethernet ECUs

[日本語](ja/ethernet-guide.md)

This page shows how to send and receive raw Ethernet frames from a `vehicle_sil::Ecu` in virtual time, configure `ChannelOptions` (MAC addresses, `Accept` filtering, buffer capacities, and transmit tokens), and run Ethernet ECUs in `Simulation` or as `ecu_main()` executables with `vehicle_sil_launch`. For the internal specification of `Port`, `VirtualEthernetBus`, `SilKitEthPort`, and `outstanding` conservation, see [internals/ethernet.md](internals/ethernet.md).

`vehicle-sil` operates on raw Layer-2 Ethernet frames (from the 6-byte destination MAC address through the payload, without the 4-byte FCS). It has no TCP/IP stack and does not interpret bytes after the source MAC address.

| Goal | Use | Section |
|---|---|---|
| Find headers, CMake targets, and namespaces | `vehicle_sil::eth`, `vehicle_sil::simulation` | [Headers and CMake targets](#headers-and-cmake-targets) |
| Create an Ethernet channel and exchange frames | `Ecu::ethernet()`, `on_frame()`, `receive()`, `send()` | [Use Ethernet in an ECU class](#use-ethernet-in-an-ecu-class) |
| Build frames and parse MAC addresses | `eth::Frame`, `eth::MacAddress` | [Frames and MAC addresses](#frames-and-mac-addresses) |
| Filter received frames and size capacities | `eth::ChannelOptions`, `eth::Accept` | [Channel options and limits](#channel-options-and-limits) |
| Track transmit acknowledgements | `on_transmit()`, `send(..., token)`, `ChannelStatistics` | [Transmit notifications and statistics](#transmit-notifications-and-statistics) |
| Run in a simulation or bridge to real Ethernet | `Simulation`, `ecu_main()`, `kind: ethernet`, `ecu.connected` | [Run and configure Ethernet simulations](#run-and-configure-ethernet-simulations) |

For a complete runnable example with both single-process `Simulation` and separate `ecu_main()` processes, see [examples/ethernet](../examples/ethernet).

## Headers and CMake targets

An ECU built against `vehicle_sil::Ecu` normally links `vehicle_sil::simulation` (or uses `vehicle_sil_add_ecu()` in CMake), which transitively brings `vehicle_sil::ecu`, `vehicle_sil::eth`, and `vehicle_sil::eth_silkit`.

| Header (`#include`) | CMake target | Namespace | Main symbols |
|---|---|---|---|
| `vehicle_sil/ecu/ecu.hpp` | `vehicle_sil::simulation` (or `vehicle_sil::ecu`) | `vehicle_sil` | `Ecu` (`ethernet()`) |
| `vehicle_sil/simulation/simulation.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `Simulation`, `SilKitOptions`, `SimulationError` |
| `vehicle_sil/simulation/ecu_main.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `ecu_main()`, `EcuMainOptions` |
| `vehicle_sil/eth/frame.hpp` | `vehicle_sil::simulation` (or `vehicle_sil::eth`) | `vehicle_sil::eth` | `Frame`, `MacAddress`, `TimedFrame`, `kHeaderBytes`, `kDefaultMaxFrameBytes`, `kDefaultMinFrameBytes`, `kBroadcast` |
| `vehicle_sil/eth/channel.hpp` | `vehicle_sil::simulation` (or `vehicle_sil::eth`) | `vehicle_sil::eth` | `Channel`, `ChannelOptions`, `Accept`, `SendStatus`, `TransmitEvent`, `ChannelStatistics` |
| `vehicle_sil/eth/port.hpp` | `vehicle_sil::simulation` (or `vehicle_sil::eth`) | `vehicle_sil::eth` | `Port`, `TransmitCapabilities`, `SendResult`, `PortEvent` |
| `vehicle_sil/eth/virtual_ethernet_bus.hpp` | `vehicle_sil::simulation` (or `vehicle_sil::eth`) | `vehicle_sil::eth` | `VirtualEthernetBus`, `VirtualEthernetBusOptions`, `VirtualEthernetEndpointOptions` |
| `vehicle_sil/eth_silkit/silkit_eth_port.hpp` | `vehicle_sil::eth_silkit` (also linked by `vehicle_sil::simulation`) | `vehicle_sil::eth` | `SilKitEthPort`, `SilKitEthPortOptions`, `SilKitEthPortStatistics` |

## Use Ethernet in an ECU class

Call `ecu.ethernet(network, options)` inside the ECU's constructor before the run starts. Each ECU has at most one channel per Ethernet network name, and network names cannot collide with J1939, raw CAN, or LIN networks on the same ECU. Writing the ECU against `vehicle_sil::Ecu&` runs the exact same code on `Simulation()` (`LocalBench` / `VirtualEthernetBus`) and `Simulation(SilKitOptions{})` (`Peer` / `SilKitEthPort`).

The excerpt below is shortened from [examples/ethernet/ethernet_ecus.hpp](../examples/ethernet/ethernet_ecus.hpp) (`eth` is `vehicle_sil::eth`). `Sensor` receives via `on_frame()` and sends periodically via `ecu.every()`, while `Display` filters to frames addressed to it (`eth::Accept::Addressed`) and pulls frames with `receive()` inside `ecu.on_step()`:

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

### Step execution and delivery rules

Within a step at virtual time `now`:

1. **Receive (`on_transmit` and `on_frame`)**: Port events and received frames with timestamp `< now` are drained first. Frames passing `accept` and length checks are sorted deterministically by `(time, source MAC bytes[6..11], arrival order)`, then `on_transmit()` handlers run, followed by `on_frame()` handlers.
2. **Variable writes and application (`on_step`, `every`, `at`)**: Pending variable writes take effect, then application callbacks run. `receive()` returns the step's frames one at a time in the same sorted order. Handlers and `receive()` are independent: calling `on_frame()` does not consume frames from `receive()`, and frames left untaken at the end of a step where `receive()` has been used are discarded and counted in `frames_not_taken`.
3. **Transmit (`send`)**: Calls to `send()` are accepted only inside a step (inside `on_frame()`, `on_transmit()`, `on_step()`, `every()`, or `at()`; calling `send()` outside a step throws `std::logic_error`). Queued frames leave at the end of the step (`flush`) stamped with `now`.

| Rule | Behavior |
|---|---|
| Hub delivery | Every other channel on the same Ethernet network receives each transmitted frame regardless of destination MAC; the sender does not receive its own frames. |
| Reception step | A frame sent in a step at `t` arrives in each receiver's first step whose start time is strictly after `t`. |
| Minimum frame length | Frames shorter than `kHeaderBytes` (14 bytes) fail synchronously (`SendStatus::InvalidFrame`). Frames shorter than 60 bytes (`kDefaultMinFrameBytes`) are zero-padded to 60 bytes on delivery, matching SIL Kit Ethernet. |
| Virtual time only | `Ecu::ethernet()` works only in virtual time (`Peer` in real time throws `std::logic_error`). |

## Frames and MAC addresses

`eth::Frame` stores up to `Frame::kCapacity` (`2048`) bytes inline without heap allocation:

| Type / Member | Meaning |
|---|---|
| `eth::MacAddress::parse(text)` | Parses `"02:00:00:00:00:01"` (6 pairs of hex digits separated by `:` or `-`); returns `std::nullopt` on invalid syntax. |
| `MacAddress::to_string()`, `is_broadcast()`, `is_multicast()` | Formats lowercase `:`-separated hex; checks `ff:ff:ff:ff:ff:ff` (`kBroadcast`) and the group bit (`bytes[0] & 0x01`). |
| `eth::Frame::from(bytes)`, `assign(bytes)` | Copies `std::span<const std::uint8_t>` into the inline buffer; returns empty / `false` if `bytes.size() > Frame::kCapacity`. |
| `Frame::pad_to(length)` | Appends zero bytes up to `min(length, Frame::kCapacity)`. |
| `Frame::destination()`, `source()` | Reads bytes `0..5` and `6..11` (all zeros if shorter). |
| `eth::TimedFrame` | `{ SimTime time, Frame frame }`. On receive, `time` is the sender's step time (or arrival step time for unsynchronized external senders). |

## Channel options and limits

Validate options before construction if needed with `eth::Channel::validate(options)`. Invalid values throw `std::invalid_argument` (for example, `0` capacity, `max_frame_bytes` outside `[kHeaderBytes, Frame::kCapacity]`, `Accept::Addressed` without `mac`, or `port_event_capacity > 0` with `port_transmit_queue_capacity > port_event_capacity`).

| Option (`eth::ChannelOptions`) | Default | Meaning |
|---|---|---|
| `send_capacity` | `256` | Maximum frames accepted by `send()` per step; further calls return `SendStatus::QueueFull`. |
| `receive_capacity` | `1024` | Maximum accepted received frames kept per step; excess frames are dropped and counted in `receive_overflows`. |
| `max_frame_bytes` | `1522` (`kDefaultMaxFrameBytes`) | Maximum frame length in bytes (without FCS), between `14` and `2048`. Longer received frames are dropped (`frames_invalid`). |
| `mac` | `std::nullopt` | Channel MAC address. Used by `Accept::Addressed` and reported in `Ecu::describe()` (`networks[].mac`) for check rules and bridge filtering; `send()` never writes or checks source MACs. |
| `accept` | `Accept::All` | `Accept::All` delivers every frame on the network; `Accept::Addressed` delivers frames to `mac`, `kBroadcast`, or any address in `multicast`. |
| `multicast` | `{}` | Additional destination `MacAddress` entries accepted under `Accept::Addressed`. |
| `transmit_event_capacity` | `0` (derived) | Channel buffer capacity for `TransmitEvent`s (`0`: `max(1024, 2 * send_capacity, port_transmit_queue_capacity + send_capacity)`). |
| `port_inbox_capacity` | `0` (derived) | Underlying port receive inbox (`0`: `2 * receive_capacity` via `Channel::port_inbox_capacity()`). Doubling guarantees zero drops when at most `receive_capacity` frames arrive per step. |
| `port_event_capacity` | `0` (derived) | Underlying port event queue (`0`: `max(1024, 2 * send_capacity, effective transmit_event_capacity, port_transmit_queue_capacity)`). |
| `port_transmit_queue_capacity` | `0` (backend default) | Maximum unacknowledged frames at the port (`> 0` bounds in-flight sends). |

**`ChannelOptions::mac` and `vehicle_sil_launch check`**: Set `options.mac` whenever your ECU uses a fixed MAC address. `vehicle_sil_launch check` uses `networks[].mac` from `--describe` to catch duplicate MAC addresses (`ethernet-duplicate-mac`) and to build automatic source-MAC filters when bridging to external Ethernet (see [simulation-check.md](simulation-check.md) and [simulation-config.md](simulation-config.md)).

## Transmit notifications and statistics

Every `Channel::send()` returns a synchronous `eth::SendStatus` (`Ok`, `QueueFull`, or `InvalidFrame`), and the 2-argument overloads `send(bytes, token)` and `send(frame, token)` attach an opaque `std::uint64_t token` (`0` is a valid token):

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

- `on_transmit()` handlers must be registered before the run starts and run in `process()` at a subsequent step `T' > T` strictly before `on_frame()`.
- In virtual time (`VirtualEthernetBus` and `SilKitEthPort`), `channel_.transmit_capabilities()` is `TransmitCapabilities::Correlated`: every `Ok` send stays counted in `ChannelStatistics::outstanding` until delivered as `TransmitEvent::Kind::Completed` or `Failed` (or lost to an event overflow).
- `ChannelStatistics` tracks monotonic counters (`frames_received`, `frames_taken`, `frames_not_taken`, `receive_overflows`, `frames_filtered`, `frames_invalid`, `frames_sent`, `sends_rejected`, `frames_dropped`, `transmit_completed`, `transmit_failed`, `port_receive_overflows`, `port_event_overflows`, `transmit_event_overflows`) plus current `outstanding`. Treat any `receive_overflows > 0`, `port_event_overflows > 0`, or `transmit_event_overflows > 0` as a sizing/configuration error.

## Run and configure Ethernet simulations

In `simulation.yaml` (`vehicle_sil_simulation: 3`), declare the network with `kind: ethernet` ([examples/ethernet/simulation.yaml](../examples/ethernet/simulation.yaml)):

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

- **Disconnecting ECUs**: `ecu.connected` disconnects all buses of the participant at once, and `ecu.bus.<net>.{connected,tx,rx}` gates a single Ethernet network `<net>` by direction (used in [examples/ethernet/scenarios/exchange.yaml](../examples/ethernet/scenarios/exchange.yaml)). While TX is disconnected, `send()` still returns `Ok`, drops the frame (`frames_dropped`), and delivers `TransmitEvent::Kind::Failed`.
- **Bridging to external Ethernet**: Connect a `kind: ethernet` network to a physical NIC, TAP device, or pcap interface with `vehicle_sil_ethernet_bridge` or `external:` / `--connect` (see [ethernet-bridge.md](ethernet-bridge.md) and [simulation-config.md](simulation-config.md)). Note that frames from an unsynchronized external sender carry non-deterministic arrival steps.
- **Built-in documentation**: For the full port contract, `VirtualEthernetBus` hub rules, `SilKitEthPort` correlation slot details, and memory footprint estimates, see [internals/ethernet.md](internals/ethernet.md) and [internals/execution.md](internals/execution.md).

## See also

| Page | Contents |
|---|---|
| [examples/ethernet](../examples/ethernet) | Complete single-process and `ecu_main()` Ethernet example |
| [ecu-executable.md](ecu-executable.md) | `ecu_main()`, `--describe` (`networks[].mac`), and `ecu.bus.<net>.*` |
| [simulation-config.md](simulation-config.md) | `networks[].kind: ethernet` and `external:` bridge filters |
| [simulation-check.md](simulation-check.md) | `ethernet-duplicate-mac`, `ethernet-mac-unknown`, and `connect-filter` |
| [ethernet-bridge.md](ethernet-bridge.md) | `vehicle_sil_ethernet_bridge` (Linux TAP/packet/pcap and Windows Npcap) |
| [internals/ethernet.md](internals/ethernet.md) | Port contract, `VirtualEthernetBus`, `SilKitEthPort`, and `outstanding` conservation |
| [internals/execution.md](internals/execution.md) | `Ecu` step execution order and `ecu.connected` / `ecu.bus.<net>.*` gates |
