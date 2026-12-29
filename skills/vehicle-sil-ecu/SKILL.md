---
name: vehicle-sil-ecu
description: >-
  Author C++20 ECUs against vehicle_sil::Ecu and vehicle_sil::ecu_main() across
  J1939, raw CAN, LIN, and raw Ethernet, using typed YAML Codec v1 messages,
  J1939 protocol parts (PeriodicSender, Diagnostics/Identification, Monitor,
  Requester, AddressCommander), variable declarations (input, output, parameter,
  enum), and CMake helpers (vehicle_sil_add_ecu, vehicle_sil::j1939_parts,
  vehicle_sil_generate_j1939_codec).
---

# Vehicle-SIL C++ ECU Authoring

Write ECUs as C++20 classes taking `vehicle_sil::Ecu&` so the exact same code runs in `Simulation()` (`LocalBench`), `Simulation(SilKitOptions{})` (`Peer`), and standalone `ecu_main()` executables.

## 1. CMake targets, headers, and `vehicle_sil_add_ecu`

Use `vehicle_sil_add_ecu()` (`cmake/VehicleSilHelpers.cmake`) to create an ECU executable with `vehicle_sil::simulation`, optional `vehicle_sil::j1939_parts`, YAML codec codegen (`vehicle_sil_generate_j1939_codec`), C++20 defaults, and Windows runtime DLL copying:

```cmake
vehicle_sil_add_ecu(engine_ecu
  SOURCES engine/main.cpp
  INCLUDE_DIRS ${CMAKE_CURRENT_SOURCE_DIR}
  J1939_PARTS
  CODECS codecs/engine_messages.yaml)
```

- `vehicle_sil_add_ecu(<target> SOURCES ... [INCLUDE_DIRS ...] [J1939_PARTS] [CODECS ...])`: generates `<target>_codecs` via `vehicle_sil_generate_j1939_codec()` (alias of `vehicle_sil_add_j1939_codec()`) when `CODECS` is passed; outputs `<stem>.hpp` per YAML file.
- `vehicle_sil::j1939_parts` (`libs/j1939/CMakeLists.txt`): aggregate `INTERFACE` target linking `vehicle_sil::j1939_periodic_sender`, `vehicle_sil::j1939_diagnostics`, `vehicle_sil::j1939_monitor`, `vehicle_sil::j1939_requester`, and `vehicle_sil::j1939_address_commander`.
- **Template against a local checkout**: When configuring a project copied from `template/` against a local `vehicle-sil` checkout instead of the tagged GitHub release, pass `-DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL=<repo>` to `cmake`.

| `#include` header | CMake target | Namespace | Key symbols |
|---|---|---|---|
| `vehicle_sil/simulation/ecu_main.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `ecu_main<App>()`, `EcuMainOptions` |
| `vehicle_sil/simulation/simulation.hpp` | `vehicle_sil::simulation` | `vehicle_sil` | `Simulation`, `SilKitOptions`, `SimulationError` |
| `vehicle_sil/ecu/ecu.hpp` | `vehicle_sil::simulation` / `ecu` | `vehicle_sil` | `Ecu` (`j1939`, `can`, `lin_master`, `lin_slave`, `ethernet`, `input`, `output`) |
| `vehicle_sil/core/sim_time.hpp` | `vehicle_sil::simulation` / `sim_base` | `vehicle_sil` | `SimTime`, `SimDuration`, `to_ns()` |
| `vehicle_sil/can/{frame,raw_channel}.hpp` | `vehicle_sil::simulation` / `can` | `vehicle_sil::can` | `Frame::standard()`, `Frame::extended()`, `RawChannel`, `TimedFrame` |
| `vehicle_sil/j1939/{network,types,name,toolbox}.hpp` | `vehicle_sil::simulation` / `j1939` | `vehicle_sil::j1939` | `Network`, `Node`, `Pgn`, `Name`, `Message`, `Subscription`, `Timer` |
| `vehicle_sil/j1939/periodic_sender.hpp` | `vehicle_sil::j1939_periodic_sender` | `vehicle_sil::j1939` | `PeriodicSender`, `PeriodicSenderOptions` |
| `vehicle_sil/j1939/diagnostics.hpp` | `vehicle_sil::j1939_diagnostics` | `vehicle_sil::j1939` | `Diagnostics`, `Dtc`, `Lamp`, `parse_dtc_list()`, `DtcListView` |
| `vehicle_sil/j1939/identification.hpp` | **`vehicle_sil::j1939_diagnostics`** | `vehicle_sil::j1939` | `Identification`, `EcuIdentification`, `ProductIdentification` |
| `vehicle_sil/j1939/monitor.hpp` | `vehicle_sil::j1939_monitor` | `vehicle_sil::j1939` | `Monitor`, `MonitorOptions`, `MonitorState` |
| `vehicle_sil/j1939/requester.hpp` | `vehicle_sil::j1939_requester` | `vehicle_sil::j1939` | `Requester`, `RequesterOptions`, `RequestResult`, `RequestOutcome` |
| `vehicle_sil/j1939/address_commander.hpp` | `vehicle_sil::j1939_address_commander` | `vehicle_sil::j1939` | `AddressCommander`, `CommandResult`, `CommandOutcome` |
| `vehicle_sil/j1939/broadcast_suppression.hpp` | `vehicle_sil::j1939_broadcast_suppression` | `vehicle_sil::j1939` | `BroadcastSuppression`, `Dm13Network` |
| `vehicle_sil/j1939/exchange.hpp` | `vehicle_sil::j1939_exchange` | `vehicle_sil::j1939` | `Exchange`, `ExchangeOptions`, `ExchangeResult`, `ReplyMatch` |
| `vehicle_sil/j1939/{codec,codec_node}.hpp` | `vehicle_sil::j1939_codec` | `vehicle_sil::j1939::codec` | `Signal`, `EnumSignal`, `attach_sender`, `on_message`, `send`, `decode` |
| `vehicle_sil/lin/{lin_master,lin_slave,lin_schedule,lin_types}.hpp` | `vehicle_sil::simulation` / `lin` | `vehicle_sil::lin` | `LinMaster`, `LinSlave`, `LinScheduleTable`, `LinChecksumModel` |
| `vehicle_sil/eth/{frame,channel}.hpp` | `vehicle_sil::simulation` / `eth` | `vehicle_sil::eth` | `Frame`, `MacAddress`, `TimedFrame`, `Channel`, `ChannelOptions`, `Accept` |
| `vehicle_sil/spy/{spy,watch}.hpp` | `vehicle_sil::spy` | `vehicle_sil::spy` | `Spy`, `Scope`, `Watch` (listen-only monitoring ECUs) |

**Critical target rule**: `vehicle_sil/j1939/identification.hpp` (`j1939::Identification`) belongs to `vehicle_sil::j1939_diagnostics` (included in `vehicle_sil::j1939_parts`); there is no `j1939_identification` target.

## 2. `ecu_main.hpp`, step lifecycle, and `SimTime`

```cpp
#include "vehicle_sil/simulation/ecu_main.hpp"

class MyEcu {
public:
    explicit MyEcu(vehicle_sil::Ecu& ecu) { /* setup buses, vars, callbacks */ }
};

int main(int argc, char** argv) {
    return vehicle_sil::ecu_main<MyEcu>(argc, argv, {.name = "MyEcu", .step = std::chrono::milliseconds(10)});
}
```

- `ecu_main()` handles `--describe`, `--registry-uri <uri>`, `--local --run-for-ms <ms>`, `--name`, `--map-network`, `--j1939-node`, `--sample-every-step`, `--silkit-config`, `--no-control`, and `--help`. Call it as the last line of `main()` (`--describe` redirects `fd 1` to `stderr`). Strip any ECU-specific `argv` flags before calling `ecu_main()` and forward them via `ecu_main<App>(argc, argv, opts, args...)`.
- **Setup-only vs in-step**: Call `j1939()`, `can()`, `lin_master()`, `lin_slave()`, `ethernet()`, `input()`, `output()`, `set_agent_options()`, `on_step()`, `every()`, `at()`, and `emplace()` only in construction before the run starts (`std::logic_error` afterwards). Call `send()`, `set_availability()`, and `log()` only inside a step (or a bus/timer callback).
- **Step order at virtual time `now`**: (1) `before_step` per-bus gate writes (`ecu.bus.<net>.{connected,tx,rx}`), (2) bus receive + `on_frame`/`on_transmit`/`on_message`, (3) regular variable writes (`ecu.connected`, `input()`), (4) `on_step`, `every`, `at` in registration order, (5) LIN `step(now)`, (6) variable sampling (`on_step_end`), (7) bus transmit (`flush`).
- **Destruction order**: LIN nodes → J1939 networks (parts first) → raw CAN → Ethernet → Agent → `emplace()`d objects (LIFO). Keep model structs as class members or `ecu.emplace<T>()` so handlers never dangle.
- **Virtual time**: Use `vehicle_sil::SimTime` / `SimDuration` (`std::chrono::nanoseconds`), never `steady_clock` or `system_clock`. Received CAN `TimedFrame::time` / J1939 `Message::time` is the **bus arrival timestamp** (`< now`), not the receiver's `now` (for LIN, see `LinReceivedFrame::header_time` in Section 7).

## 3. Variable declarations (`input`, `output`, `parameter`, `enum`)

Declare variables before `agent()` or run start; pointers (`&member`) must outlive the ECU's `Agent`:

```cpp
ecu.input("engine.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0});
ecu.input("engine.idle_rpm", &idle_rpm_, {.min = 500.0, .max = 1200.0, .parameter = true}); // role: parameter (at_ms: 0 only)
ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
ecu.input_enum("engine.mode", &mode_, {{"eco", 0}, {"sport", 1}}, {.availability = vehicle_sil::control::Availability::Active});
ecu.output_enum("engine.fault_state", [this] { return state_; }, {{"ok", 0}, {"warn", 1}});
```

- **Causality**: `input` (writable anytime via `set`/`ramp`/`wave`/`dither`), `parameter` (`VariableOptions{.parameter = true}`, writable **only** before step 0 / `at_ms: 0`, `CommandStatus::Rejected` afterwards), `output` (read-only).
- **`VariableOptions` designated initializer order (`agent.hpp`)**: C++20 `-Wpedantic` rejects out-of-order designated initializers. Write fields strictly in declaration order: `.unit`, `.min`, `.max`, `.step`, `.description`, `.parameter`, `.availability` (for example, placing `.description` before `.min`/`.max` fails to compile under `-Wpedantic`).
- **Allowed types**: `bool`, signed integers up to 64-bit, unsigned integers up to 32-bit (64-bit unsigned is rejected at compile time), and floating-point (`double`/`float`).
- **Functional `input(name, get, set, opts)`**: throwing in `set` rejects the write (`CommandStatus::Rejected`).
- **Sampling**: Default `AgentOptions::sample_period` is `10 ms`; call `ecu.set_agent_options({.sample_period = ...})` **before** the first `input()`/`output()`/`agent()`. Scenarios pass `--sample-every-step` automatically when reading variables.
- **Reserved prefixes**: Never start variable names with `ecu.`, `peer.`, `j1939.`, `can.`, `lin.`, or `eth.` (`std::invalid_argument`). Avoid `spy.` when using `vehicle_sil::spy::Spy`.

## 4. Raw CAN (`vehicle_sil::can`)

`auto& raw = ecu.can("VehicleCAN");` creates a standalone raw CAN controller (`"<network>.raw"` in SIL Kit) with no segmentation or timers:

```cpp
raw.on_frame([&](const vehicle_sil::can::TimedFrame& f) {
    if (f.frame.format == vehicle_sil::can::IdFormat::Standard && f.frame.id == 0x100 && f.frame.length >= 1) { /* read f.frame.data */ }
});
ecu.every(100ms, [&raw](vehicle_sil::SimTime) {
    static_cast<void>(raw.send(vehicle_sil::can::Frame::standard(0x100, {0x42})));
    // 29-bit extended: raw.send(vehicle_sil::can::Frame::extended(0x18FF5001, {0xAA, 0xBB}));
});
```

- Calling `j1939("BUS")` and `can("BUS")` on the same ECU creates two separate controllers on `"BUS"` (the J1939 stack ignores 11-bit frames; `Peer::j1939(name, external_port)` does not share the bus with raw CAN).

## 5. J1939 stack and protocol parts

Create nodes with `auto& node = ecu.j1939("J1939_CAN").add_node({.address = 0x00, .name = kName});` (if `name` is set, Address Claim runs in step 1; omit `name` in unit tests for immediate address use). Attach parts with `node.attach<T>(...)` so `Network` owns and destroys them in order:

- **`PeriodicSender`** (`periodic_sender.hpp`): `node.attach<j1939::PeriodicSender>(pgn, 20ms, encoder, opts)` (or `VectorEncoder` taking `std::vector<std::uint8_t>&` for variable length; raise `opts.max_length` > 8 for TP). Starts once the node holds an address (after `address_claim_wait = 250 ms` for AAC or addresses `128..247`; immediate for non-AAC `0..127`/`248..253`). Broadcasts stop under DM13 unless `opts.suppressible = false`; attach `BroadcastSuppression::of(node)` before changing a specific-DA sender to global via `set_destination()`. Call `set_period()`, `set_destination()`, `set_priority()`, `trigger()` inside steps.
- **`Diagnostics` & 1 s DM1 rate limit** (`diagnostics.hpp`): `auto& diag = node.attach<j1939::Diagnostics>();` `diag.set_active(j1939::Dtc{0x7F0, 1, j1939::Lamp::AmberWarning}, active);`. Broadcasts DM1 every `1 s` while holding an address; a state-changing `set_active()` triggers an immediate DM1 at the next chance, **rate-limited to at most once per second per DTC** (further changes within that second appear in the next DM1). Automatically answers DM1/DM2 requests and clears on DM3/DM11/DM22 (`DiagnosticsOptions::on_clear`). Parse incoming DM1/DM2 zero-alloc via `j1939::parse_dtc_list(m.data)`.
- **`Identification`** (`identification.hpp`, link `vehicle_sil::j1939_diagnostics`): `node.attach<j1939::Identification>().set_software_identification(fields);` (also `set_ecu_identification`, `set_product_identification`). Answers PGNs `0xFEDA`, `0xFDC5`, `0xFC8D`, `0xFD32` (not suppressed by DM13).
- **`Monitor`** (`monitor.hpp`): `node.attach<j1939::Monitor>(pgn, {.name = kSrcName, .timeout = 100ms, .accept = ..., .on_state = ...})`. Tracks `MonitorState::{Waiting, Receiving, Lost}`, follows NAME across address changes, and holds latest payload in `monitor.data()`.
- **`Requester`** (`requester.hpp`): `j1939::Requester::of(node).request(pgn, dst, cb)` (call `Requester::attach(node, opts)` first if customising options). Waits for an address, deduplicates identical requests, handles TP reassembly, and reports `RequestOutcome::{Response, Acknowledged, Timeout, NotSent}`.
- **`AddressCommander`** (`address_commander.hpp`): `node.attach<j1939::AddressCommander>().command(target_name, new_addr, cb)` -> `CommandOutcome::Moved` or `Timeout`.
- **Timer budget**: Default `NetworkOptions::timer_capacity` is `64`. Check `node.network().timers_free() >= Part::kTimers` before attaching parts dynamically in handlers, or raise `timer_capacity` in `ecu.j1939("...", {.timer_capacity = ...})`.

## 6. Typed YAML Codec v1 + `vehicle_sil_generate_j1939_codec`

```yaml
# yaml-language-server: $schema=../schema/codec.schema.json
vehicle_sil_codec: 1
namespace: engine::messages
indicators: j1939
messages:
  - name: EngineStatus
    proprietary_b: 0x10            # or pgn: 0xF004 / proprietary_a: {} + selector: {start_bit: 0, length: 8, value: 0x11}
    signals:
      - {name: speed, start_bit: 0, length: 16, scale: 0.125, unit: rpm}
      - {name: state, start_bit: 16, length: 2, values: {stopped: 0, running: 1}}
```

- Follow YAML 1.2 Core: lowercase `0x` hex, no `010`/`0o`/`0b`/`1_000`/`<<`/anchors, quote `"on"`/`"off"` if used as strings (or enum keys), omit unused optional fields instead of `null`, use rational strings like `"1/8"` for exact scaling.
- **`indicators: j1939` special-value reservation**: Under `indicators: j1939`, the top two raw values of a 2-bit signal are reserved (`2` = error, `3` = not_available), so a 2-bit enum cannot hold 3+ values (`0, 1, 2` fails codegen). Use `length: 4` (or larger) with file-level inherited `indicators: j1939` — or `indicators: none` — for enums with 3 or more values; note that setting `indicators: j1939` explicitly on a 4-bit signal fails codegen (`profile 'j1939' has no rule for a 4-bit unsigned signal`, so signal-level overrides require an unsigned 8/16/32-bit signal or `indicators: none`).
- Include generated `<stem>.hpp` and use `codec::attach_sender<EngineStatus>(node, 20ms, fill)`, `codec::on_message<SpeedRequest>(node, fn)`, `codec::send(node, msg, dst)`, `codec::decode<M>(msg)`, or `M::decode(monitor.data())`. Signals initialize to Not Available (`value()` returns `std::optional`).
- **Generated `values` enum types (`j1939_codegen.py`)**: A signal with `values:` generates a scoped `enum class` inside the message struct using `PascalCase` of the signal name (`Msg::SignalPascalCase::enumerator`, keeping enumerator spellings as written). For example, `name: state` in `EngineStatus` generates `EngineStatus::State::running`, and `name: engine_state` generates `EngineStatus::EngineState`:
  ```cpp
  EngineStatus msg;
  msg.engine_state.set(EngineStatus::EngineState::running);
  if (msg.engine_state.value() == EngineStatus::EngineState::running) { /* ... */ }
  ```

## 7. LIN (`vehicle_sil::lin`) and SIL Kit determinism invariant

```cpp
auto& master = ecu.lin_master("Door", {{kCmd, 1, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master},
                                       {kStatus, 1, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Slave}});
master.on_result([&](const lin::LinScheduleResult& r) { /* handle r.status == LinResultStatus::Ok */ });
ecu.on_step([&](SimTime) { master.set_frame_data(kCmd, std::array{val}); });

auto& slave = ecu.lin_slave("Door", {.subscriptions = {kCmd}});
slave.on_frame([&](const lin::LinReceivedFrame& f) { /* read f.header_time, f.id, f.data */ });
ecu.on_step([&](SimTime now) { slave.set_response(now, kStatus, std::array{resp}); }); // only headers > now
```

- **Received timestamp (`LinReceivedFrame::header_time`)**: `LinReceivedFrame` (`lin_types.hpp`) stores the header timestamp in `f.header_time` (not `f.time`).

- **SIL Kit determinism invariant (`D < S`)**: Every responding slave's ECU step size `D` **must be strictly less than** the LIN slot length `S` (`step < slot_length`), so the slave response arrives before the master's next slot step at `T + S` (`lin-slave-step-not-less-than-slot` check warning if violated). Master slot length must be a positive multiple of the master's step size.
- **No slave-to-slave**: Only subscribe slaves to master-published frame IDs; slave-to-slave responses are unsupported and non-deterministic on SIL Kit. Diagnostic frames `0x3C`/`0x3D` use `send_master_request()` / `set_slave_response(now, data)`.

## 8. Raw Ethernet (`vehicle_sil::eth`)

`auto& ch = ecu.ethernet("ETH", {.mac = kMyMac, .accept = eth::Accept::Addressed});` (virtual time only; `Peer` in real time throws `std::logic_error`):

- **Frames**: `eth::Frame` holds up to `Frame::kCapacity` (`2048`) bytes inline (no FCS); `kHeaderBytes = 14`, `kDefaultMaxFrameBytes = 1522`, `kDefaultMinFrameBytes = 60` (short frames zero-padded to 60 bytes on delivery). Parse MACs with `eth::MacAddress::parse("02:00:00:00:00:01")`.
- **Receive & Filter**: `Accept::All` (default) receives all bus traffic; `Accept::Addressed` keeps frames to `mac`, `eth::kBroadcast`, and `multicast`. Receive via `ch.on_frame([](const eth::TimedFrame& f){ ... })` or pull via `ch.receive()` inside `on_step()`. Same-timestamp frames sort deterministically by source MAC (`bytes[6..11]`).
- **Send & Acknowledgements**: Call `ch.send(bytes)` or `ch.send(frame, token)` inside a step (`SendStatus::{Ok, QueueFull, InvalidFrame}`); delivered hub-style to all other channels on the network in their first step strictly after `now`. Register `ch.on_transmit([](const eth::TransmitEvent& ev){ ... })` before start to receive `Completed`/`Failed` notifications in `T' > T`. Set `ChannelOptions::mac` so `vehicle_sil_launch check` detects duplicate MACs and configures bridge filters.
