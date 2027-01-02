# Connecting a bus outside (`--connect`, `connections`)

[日本語](ja/simulation-connect.md)

This reference describes what `vehicle_sil_launch run --connect` does at runtime (bridge lifecycle, time policy, frame counts, link/bus health, and shared devices) and how `vehicle_sil_launch connections` lists usable targets on this computer. For `--connect` target syntax and configuration-time checks, see "[Connecting a network outside (`external`, `--connect`)](simulation-config.md#connecting-a-network-outside-external---connect)" in `simulation-config.md`.

| To find | See |
|---|---|
| `--time-policy` (`realtime` vs `free`) and time-command rules | [Time of a run that is connected outside (`--time-policy`)](#time-of-a-run-that-is-connected-outside---time-policy) |
| Starting, stopping, and replacing SIL ECUs while CAN buses stay connected | [Starting and replacing SIL ECUs mid-run](#starting-and-replacing-sil-ecus-mid-run) |
| Frame counts (`outside[]`) and `connect-nothing-received` | [Counting the frames to and from the bus](#counting-the-frames-to-and-from-the-bus) |
| Link down, bus off, frame drops, and loop detection | [The state of the link and the bus](#the-state-of-the-link-and-the-bus) |
| Shared devices across runs (`outside-device-shared`) | [A device that another run uses too](#a-device-that-another-run-uses-too) |
| Listing usable targets (`vehicle_sil_launch connections`) and `--json` | [Where a network can be connected (`vehicle_sil_launch connections`)](#where-a-network-can-be-connected-vehicle_sil_launch-connections) |

`run --connect <network>=<target>` connects the network to a real bus (an Ethernet adapter or TAP device, a SocketCAN interface, or a CAN channel of the Vector XL Driver Library) through the bridge of this repository. First see where each network can be connected on this computer, and copy a `--connect` line of the output (see [Where a network can be connected](#where-a-network-can-be-connected-vehicle_sil_launch-connections)):

```sh
vehicle_sil_launch connections simulation.yaml
vehicle_sil_launch run --speed 1 --connect "ETH_EXT=vEthernet (A)" simulation.yaml
```

The target is `none` or `[<backend>:]<selector>`: a backend (`packet`, `tap`, `npcap`, `xl`, `socketcan`) chooses how the network is connected, and a target without one takes the default of this OS (the grammar and the table are in "[`--connect`](simulation-config.md#--connect)" in simulation-config.md). On Linux, `--connect J1939_CAN1=can0` connects a CAN network to the SocketCAN interface `can0` and `--connect ETH_EXT=tap:vsil0` an Ethernet network to the TAP device `vsil0`.

`--connect` connects a network to a bus or an adapter of this computer. An ECU that runs on another computer needs no `--connect`: it joins the simulation through the registry (see [Run on several computers](howto/multi-pc.md)).

The check looks for the bridge and asks it `--describe`, as `check --connect` does (see "[`--connect`](simulation-config.md#--connect)" in simulation-config.md). If the check passes, `run` goes on:

| Order | What `run` does |
|---|---|
| 1 | Starts the bridge of each connected network as the participant `bridge.<network>`, in the order of the networks in the file. The arguments are the command that the check shows (`networks[].outside.command` of `check --json`), then `--name`, `--registry-uri`, `--start-timeout-ms` and `--stats-every-ms 1000`. |
| 2 | Waits until each bridge runs in SIL Kit, up to `start_timeout_ms`. A bridge runs in real time and does not take part in the coordinated start. |
| 3 | Starts the participants of the file, as without `--connect`. |
| 4 | When the simulation ends, asks the bridges to stop together with the other participants with `required: false` (see [Stopping a run](simulation-run.md#stopping-a-run)). |

The bridges start first because a frame that an ECU sends before its bridge has joined does not reach the bus outside (for example the address claims at time 0).

A bridge is not a participant of the file. It appears in the result (`participants[]`, after the participants of the file, with `for_network`; `outside[]`) and in the events (`started`, `joined`, `ended`, its lines) like any participant, except for its statistics lines (see below). `--disable`, `--enable` and `--manual` do not take its name: to run the network on SIL Kit only, give `--connect <network>=none` or leave `--connect` out.

| What happens to a bridge | What `run` does | Finding |
|---|---|---|
| It cannot be started, ends, or leaves the simulation before the simulation starts (also while the run waits for a participant you start yourself, or stands still before its first step with `--start-paused` and `--control`) | Starts nothing more and ends what it started. | `connect-failed` |
| It does not run in SIL Kit within `start_timeout_ms` | The same. | `connect-failed` |
| It ends while the simulation runs (also with exit code 0, while the simulation is paused, and at time 0 of `--start-paused` without `--control`) | Aborts the simulation at once. | `connect-lost` |
| It has ended by itself when the simulation ends, before `run` asks it to stop | Ends the run as usual. | `connect-lost` |
| It ends by itself after the launcher aborted the simulation for another reason (SIL Kit tells the bridges of the abort too) | Nothing more: the other finding says why. | None (`participants[]` has how it ended) |

The messages say how the bridge ended and quote the line in which it said why: its last line that starts with `error:` or `FAIL`, after its tag such as `[eth-bridge]`. A bridge that was killed, or ended without such a line, has none quoted (its last line would be about something else, such as `stopped`). `run` watches the bridge's process: a bridge that ends before it connects to SIL Kit fails the start at once, without waiting for `start_timeout_ms`.

A real bus does not wait for the virtual time: see [Time of a run that is connected outside](#time-of-a-run-that-is-connected-outside---time-policy) below.

## Ethernet links per network

Choose existing adapters in the two Ethernet fields. The list reports available backends. A Windows adapter name alone does not tell you whether it is isolated. Verify its connections in the OS. Replace the example names with entries from `connections`.

| Physical | Virtual | Windows example for network ETH |
|---|---|---|
| None | None | `--connect ETH=none` leaves only SIL Kit and starts no bridge. |
| Vehicle | None | `--connect ETH=Vehicle` also carries local traffic. Windows can send requests on the wire. |
| None | Lab | `--connect-virtual ETH=Lab` connects local applications without a physical link. |
| Vehicle | Lab | `--connect ETH=Vehicle --connect-virtual ETH=Lab` uses one bridge. Check that Windows routes the SIL IP via Lab and the physical ECU via Vehicle. |

On Linux, use an existing TAP for the virtual field (for example `--connect-virtual ETH=tap:vsil0`). The legacy single target `--connect ETH=tap:vsil0` remains valid. Each connected network has its own address table and the usual real-time policy, including a virtual link alone. Do not reuse adapters across networks. Use a gateway ECU for inter-network traffic.

Both links are marked in use. The launcher reports sharing counts and applies `--strict` to the primary link. Check the bridge warnings for sharing of a secondary adapter. A lone virtual adapter is the primary link.

The run request below connects a second independent network. A CLI selection for a network replaces the entire pair. See [Ethernet bridge](ethernet-bridge.md) for routing, frame filters and Wireshark capture.

```json
{
  "connect": {
    "Control": "Vehicle",
    "Diagnostics": {"physical": "Diagnostics NIC", "virtual": "Lab"}
  }
}
```

## Time of a run that is connected outside (`--time-policy`)

A run is connected outside the simulation if at least one of these holds:

- `--connect` or `--connect-virtual` connects a network (a target other than `none`).
- The file has an enabled participant with `role: bridge` (also one with `describe: false`). A participant that is disabled (`enabled: false`, `--disable`) does not count.

What is connected there does not wait for the virtual time, so by default such a run keeps real time. `--time-policy` chooses:

| `--time-policy` | Speed of the run | `--speed` other than 1, `--start-paused`, `--after-scenario pause` |
|---|---|---|
| `realtime` (the default) | 1. The note `outside-speed-set` reports the change when the default would be as fast as possible. | The error `outside-real-time` of the check: nothing starts. (`--start-paused` goes with `--control` or `--stdin-commands`; alone it is a usage error, exit code 4, before this check. The same applies to `--after-scenario pause` / `after_scenario: "pause"` in `run`.) |
| `free` | As in any run: `--speed`, or else `speed` in the run request, or else as fast as possible. | Accepted. The note `outside-not-real-time` says that the run is not in real time. |

- `--time-policy` has no effect on a run that is not connected outside.
- `check`, `run` and `test` take it. `check` and `run` use the run request and the command-line options. `check --json` has the decision in `time_lock` (see [simulation-check.md](simulation-check.md#json---json)).
- `test` runs each scenario as fast as possible, but at speed 1 when the file has an enabled `role: bridge` participant (the note `outside-speed-set`). The table of `test` then has the note `test-speed-set` after it, once for all the runs. To run them as fast as possible all the same, pass `--time-policy free` or `--disable` the bridge.
- `free` changes only what you may do with the time. The bridge still carries frames both ways: while the simulation is paused, frames from outside pile up, and what the ECUs sent before stays sent.
- The notes do not fail a run with `--strict`.
- A real-time participant of your own (an ECU or a `role: test` participant without a step) does not make the run keep real time.

The commands during the run (stdin, a Control Server client, the GUI) follow the same choice:

| Command | `realtime` (the default) | `free` |
|---|---|---|
| `pause`, `step`, `run_until`, `speed` other than 1 (also `max`) | Refused with the reason `outside-real-time`. Nothing changes. | Accepted. The run ends with the note `outside-time-changed`. |
| `resume`, `speed` 1 | Accepted (they change nothing). | Accepted. |
| `stop` | Accepted. | Accepted. |

- The answer is the same from every entry, with a scenario or without: in `serve [--once]` the `command` event has `accepted: false` and `reason: "outside-real-time"`, a Control Server client gets `FAILED_PRECONDITION` with that reason (see "In a run that is connected outside" in [control-api.md](control-api.md#in-a-run-that-is-connected-outside)), and under `run --stdin-commands` a refused stdin line is a line on stderr. The message says what to do: start the run again with `--time-policy free`, or without the connection.
- The `state` event says it before you send anything: with `realtime`, `allowed.pause`, `allowed.step` and `allowed.run_until` have `ok: false` with that reason, and `allowed.speed` has `min` and `max` 1. With `free` they have `ok: true` and a `caution` with the code `outside-not-real-time` (see "The `state` event" in [simulation-events.md](simulation-events.md#the-state-event)).
- A run with a scenario (`--scenario`) follows this table too, for stdin commands and for Control Server clients alike. Only a client's write is rejected for the scenario (reason `scenario-running`; see "While a scenario runs" in [control-api.md](control-api.md#while-a-scenario-runs)).
- A command that arrives before the launcher has read the configuration file waits, and is answered once the file is read: nothing gets past the rule by being early (see "When time commands are accepted" in [simulation-events.md](simulation-events.md#when-time-commands-are-accepted)).
- `outside-time-changed` is written once, when the run ends: it names the first accepted command that paused or stepped the simulation or set a speed other than 1, where it came from and the virtual time it came at (the `command` events show every command). `resume`, a speed of 1 and `--start-paused` itself do not count.

A real-time participant of your own does not stop either while the simulation is paused. In a run that has one (an ECU or a `role: test` participant whose `--describe` output has no step), the first such command gives the run the note `unsynchronized-time-changed` when it ends: what that participant sent and saw from then on does not fit the virtual time, and another run with the same commands can go differently. A participant with `describe: false`, and one that joins without being in the file, are not known to the launcher and get no note.

## Starting and replacing SIL ECUs mid-run

In a manual run with one or more connected CAN buses, you can start standby SIL ECUs (slots with `enabled: false`), stop an individual SIL ECU, or restart a stopped and reaped SIL ECU under the same name while the remaining ECUs and connected CAN buses keep running without pausing.

| Item | Supported scope and behavior |
|---|---|
| Run mode | Manual runs without a static scenario (and not while a dynamic scenario is running), using a local SIL Kit registry (not an external or network registry), `--time-policy realtime` (default, real-time locked), simple CAN (not detailed CAN, not selective `faults:`, and not external LIN or Ethernet bridges), and launcher-managed, described virtual-time ECUs (`ecu_main` advertising `"autonomous-batch-start"`). `--time-policy free` is not supported for this mode. |
| Connected buses | Any number of connected CAN buses (not limited to a fixed count), including all-bus, partial-bus, split-bus, and mixed external/virtual CAN topologies. Generated bridges (`bridge.<network>`) stay outside virtual-time synchronization, keep running across ECU start, stop, and restart, and are never added, stopped individually, or replaced mid-run. If a generated bridge exits during the run (even with exit code 0), the run aborts with `connect-lost`. |
| Assignments and validation | Independent CAN buses are checked using each bus's own effective assignments, so the same CAN ID on separate independent buses is not treated as a global conflict. Mid-run start checks the run's generated-bridge provenance, active participants, and effective assignments both during preparation and immediately before spawning the child process, rejecting unknown origins, mismatches, or unknown active occupants without spawning. |
| Joining and restarts | A participant is considered joined once the launcher confirms it is running, ready, connected with a new generation, matching the Hub, and alive with monitoring established—not from the first external frame, first step, or UI display. Same-name restart creates a new generation (`incarnation` / `connection_id`) distinct from a same-generation reconnect; stale writes or stops targeting an earlier generation are rejected rather than forwarded to the new generation. One-shot `initial_inputs` are applied once. Reuse is refused while cleanup of the previous process is unconfirmed (`peer-start-reap-unconfirmed`). |
| Stopping the last virtual ECU | In a real-time locked run, stopping the last live virtual ECU closes intake for individual peer operations and dynamic scenarios and ends the run (via `StopPeer`, this requires `admin`; `operator` is refused with `admin-required`). Pure-SIL runs without external time lock keep 0-ECU pause and mid-run rejoin. |

> [!WARNING]
> **Prepare external transmission safety before calling Start.** Once a start operation begins, the ECU may transmit frames to the external bus before completion is reported. A failed or timed-out Start cannot undo frames that have already been transmitted. Start is never retried automatically. Inspect the target Run, the ECU generation and state, the cleanup result, and the reception or behavior on the connected bus.

**The validity of special wiring and bus-to-bus forwarding designs is your responsibility.** If multiple channels share the same physical wiring, or if an ECU or external device forwards frames between buses, verify beforehand that transmitted frames cannot loop back to their original bus. Different channel numbers alone do not guarantee that buses are independent. Even if existing checks report no warning, they cannot verify every physical wire or forwarding path.

**Standby (deferred) slots control only start timing.** Once joined, if any SIL ECU started from a standby slot (including a diagnostic ECU over SIL Kit) fails or exits abnormally, the entire Run stops. Heavy initialization after joining synchronization delays existing ECUs and communication on other buses as well. Finish heavy preparation before connecting, or start the ECU initially when needed.

## Counting the frames to and from the bus

`run` counts, for each connected network, the frames that the bridge sent to the bus and the frames that came from a device there. It reads them from the statistics line of the bridge (`stats ...`, see "[Statistics line](bridge-contract.md#statistics-line)" in bridge-contract.md). `--stats-every-ms 1000` makes the bridge write that line while it runs, once a second when a count has changed, and once more when it stops.

| Network | `to_outside` | `from_outside` |
|---|---|---|
| Ethernet | `silkit_to_ext` | `ext_from_devices`: frames whose source is not this computer, counted before the bridge's filter |
| CAN | `silkit_to_ext` | `ext_from_devices`: frames that came from other nodes on the bus |

- The counts are in the result (`outside[]`; `outside:` lines of the human-readable result, such as `outside: ETH_EXT -> vEthernet (A) (bridge.ETH_EXT): 152 frames out, 3 from devices`) and, under `serve [--once]`, in the event `outside` while the run goes (see "Counts of a connected network (`outside`)" in [simulation-events.md](simulation-events.md#counts-of-a-connected-network-outside)). They are the same in `run` and `serve [--once]`.
- On a wire that other devices share, as on an ordinary LAN, `from_outside` also counts the frames of those devices that the bridge's filter does not let into the simulation (ARP, for example). The number that entered the simulation is `ext_to_silkit` in the bridge's last statistics line. Then `connect-nothing-received` does not appear even if the device you meant does not answer.
- The statistics lines that `run` reads while the bridge runs are not shown as lines of the bridge (`[bridge.<network>] ...`) or as `log` events. When the bridge has ended, `run` shows the last one it read, once, as a line of the bridge: the bridge's report with every count, such as the frames that the filter kept from the ECUs (`filtered_from_ext`) or that were dropped at the stop (`ext_tx_unsent`). It is the line the bridge wrote when it stopped, or its last line while it ran if it was ended without one. The `--log-dir` file of the bridge has every line. A line that `run` cannot read (for example, of a bridge of another version without these keys) is shown as usual.
- The counts are those of the last line read. A bridge that was ended without its last line (on Windows, where the launcher could not ask it to stop) has the counts of its last line while it ran. Without any line read, both are `null`.

When the simulation ran and a bridge sent frames to the bus but none came from a device there before the run ended, the run ends with the note `connect-nothing-received`. A device that does not answer is not always a fault, so it is a note: `--strict` does not fail on it. A bridge that failed the run (`connect-failed`, `connect-lost`) and counts of `null` give no such note. On Ethernet, frames that this computer sends on the adapter (for example the IPv6 and ARP frames of the operating system on a Hyper-V `vEthernet` adapter) do not count, so a cable that is not plugged in gives the note when the adapter still takes the frames. Npcap on Windows refuses every frame on an adapter without a cable: then no frame is sent, neither the note nor the bridge's hint below comes, and the warning `outside-frames-dropped` says that not one frame was sent (`ext_tx_failures`, `silkit_to_ext=0`). The bridges also warn while they run, 10 s after the first frame they sent with nothing from a device ("Hint when nothing comes from a device" in [ethernet-bridge.md](ethernet-bridge.md#hint-when-nothing-comes-from-a-device)).

```text
network 'ETH_EXT': nothing came from a device on the real bus (vEthernet (A)) before the run ended: bridge.ETH_EXT sent 152 frames there and got none from a device (frames that this computer sent do not count). If a device is meant to answer, check that it is on, its cable, and that --connect names the adapter it is on; a short run can end before a device answers
```

For an automatic test with a device on the bus, run one scenario at speed 1 with `--strict`. `test` does not take `--connect`: it is made for runs that go as fast as possible, one after the other, and a real bus does not wait for the virtual time. A run that is connected outside gets input that differs every time, so its result is not promised to be the same (see the start of [scenarios](scenario.md)).

```sh
vehicle_sil_launch run --scenario <scenario> --speed 1 --strict --connect <network>=<target> <file>
```

## The state of the link and the bus

While the run goes, `run` also reads the other lines of the bridge: the link line (`link link=up|down|unknown` of the Ethernet bridge, `link bus=active|passive|bus-off|unknown` of the CAN bridge; see "[Link line](bridge-contract.md#link-line)" in bridge-contract.md) and every `key=N` of the statistics line, not only the two it counts above. Keys and values it does not know are skipped. The link line is not shown as a line of the bridge either; a change of it is one line of the launcher, with the time from the start of the run, and it is a `log` event under `serve [--once]`:

```text
outside: ETH_EXT -> enp3s0: link down at 12.40 s
outside: ETH_EXT -> enp3s0: link up at 15.10 s
```

The first line of a bridge says nothing when all is well (`up`, `active`). `run` tells apart three kinds of trouble:

| Kind | What `run` does | At the end |
|---|---|---|
| The link or the bus is down for a while (`link=down`, `bus=bus-off`) and the bridge goes on | Goes on. When it has lasted 30 s, `run` aborts the simulation as for a bridge that ended: an unplugged cable that is plugged in again, or a device that restarts, is a matter of seconds, but a run that is meant to be connected must not go on to its end without the bus. | A warning (`outside-link-down`, `outside-bus-off`: how many times, and how long in all), or, for the 30 s, the error `connect-lost` ("link down for 30 s", "bus off for 30 s"). |
| The bridge is connected, but frames were lost | Goes on | A warning for each kind that happened (below). One frame is enough. |
| The bridge cannot go on | Aborts the simulation | The error `connect-lost` (above) |

Npcap does not read the state of the link, so when the link goes down, neither `outside-link-down` nor `connect-lost` follows: the frames that cannot be sent show in `frames-dropped` and, at the end, in `outside-frames-dropped`.

The kinds of loss are told from the counts of the statistics line and the link line; the launcher keeps one table of the keys:

| Finding | From |
|---|---|
| `outside-frames-dropped` | Any of these counts is not 0: `ext_queue_full`, `ext_tx_failures`, `silkit_tx_failures` (both bridges); `ext_overruns` (Ethernet); `overruns`, `ext_tx_dropped`, `ext_tx_unsent`, `silkit_rejected`, `ext_rejected` (CAN). The message names each count that is not 0. |
| `outside-loop-suspected` | `loop_suspected` is not 0: the Ethernet bridge found a source MAC address on both sides and drops its frames from then on. |
| `outside-bus-errors` | The CAN bridge reported `bus=passive` (error passive): the message has the time in all and `error_frames`. |

The other counts (`own_tx_dropped`, `filtered_to_ext`, `filtered_from_ext`, `mac_unguarded`, `oversize`, `malformed`, `ext_checksum_incomplete`) are no losses of the bridge and give no finding; they are in the result, as the bridge wrote them. The messages say what happened, whether to trust the result and what to check, for example `network 'ETH_EXT' -> enp3s0: the link was down once, for 2.70 s in all. The run went on, but frames sent meanwhile did not reach the devices, ...`. These findings are made at the end, from what was read until then.

Under `serve [--once]`, each `state` event tells the same while the run goes, for each bridge, in `outside[]` (`condition` `ok`, `interrupted` or `degraded`, with `reasons`; see [the `state` event](simulation-events.md#the-state-event)). A link or bus that is down, or a bus that is off, is `interrupted`; error passive, lost frames or stopped loops (for 5 s after the count grew), and a device that a bridge outside the run shares, are `degraded`.

## A device that another run uses too

A bridge puts a mark on the device it opens and reports how many other vehicle-sil bridges are on it (`shared`, and on Linux their process IDs in `peers`; see "[Device in use by another bridge](bridge-contract.md#device-in-use-by-another-bridge)"). Two runs on one device, or a bridge left over from an earlier run, mix their frames: the devices of this run get frames meant for the other, and the other's get this run's. `run` takes the bridges of its own run out of the count, so only a bridge that is not part of this run counts, and tells it once, with the time since the run began and, on Linux, the process ID:

```text
outside: CAN1 -> can0: also used by another vehicle-sil bridge (process 4321) at 3.10 s
```

The bridge's own warning about it (`warning: ... is also used by another vehicle-sil bridge ...`) is not shown in the run's output, as the link line is not; the bridge's log file (`--log-dir`) has it.

With J1939, the nodes of the two runs also take part in each other's address claims. When a node of one run has the address of a node of the other, the one whose NAME is not lower loses its address; with the same NAME (one configuration run twice), the node that was there first loses it, because it receives the claim of the node that starts later. It then sends nothing more until its run ends (Cannot Claim; see "[Contention](internals/j1939.md#contention)" in internals/j1939.md). `run` does not report it; the Control API and the GUI show the event `j1939.N.node<i>: cannot_claim at address 254`. To run both, give their nodes other addresses (see "[Matching J1939 addresses and NAMEs](simulation-config.md#matching-j1939-addresses-and-names-j1939_nodes)" in simulation-config.md), or connect each run to a device of its own.

| When | Without `--strict` | With `--strict` |
|---|---|---|
| The device is shared when the bridges have started | The run goes on. `run` says it (the log line and the state `outside`) before it starts the ECUs, from the first link line of the bridge, with the same wait as `--strict` | `run` starts no ECU and ends the run: the error `outside-device-shared`, result `failed`. It waits up to 2 s for the first link line of each bridge, which comes before the bridge's lifecycle; a bridge that has not written it by then is taken as one that shares nothing |
| It begins while the simulation runs | The run goes on | When it has lasted 3 s, `run` aborts the simulation as for a bridge that ended: the error `outside-device-shared`. A bridge that another run started and that is gone again within 3 s does not stop this run, so one run that stops before its ECUs start does not take the other down |
| At the end | The warning `outside-device-shared`: the process IDs, when it was first seen | The same warning, and `--strict` fails on it; the error where `run` stopped the run |

The message says what happens (the frames of both mix, so what the run says of the devices cannot be trusted) and what to do: connect each run to a device of its own, or stop the bridge left over from an earlier run. When upgrading bridges (especially Vector XL Virtual CAN bridges), stop any older running bridges so all running bridges use the same release and device mark identity.

If two networks of this run have different `--connect` values that the check did not already report as sharing a device, and their bridges report one device at runtime, `run` warns with `connect-target-shared` in the form of the check's ("the same device under two names"). Pairs that the check already reported (including same-device Vector Virtual CAN channels) are not repeated by `run` (see [simulation-check.md](simulation-check.md)).

## Where a network can be connected (`vehicle_sil_launch connections`)

```text
vehicle_sil_launch connections [--json[=true|false]] [--network <name>] [--request <file>] [--connect <network>=<target>]... [--] <file>
```

`connections` lists, for each `can` and `ethernet` network of the file, where it can be connected on this computer. It asks the network's bridge for its list (`vehicle_sil_ethernet_bridge --list-targets --backend <backend> --json`, `vehicle_sil_socketcan_bridge --list-targets --json`, `vehicle_sil_vector_xl_bridge --list-targets --json`) and looks for the bridge as `--connect` does: next to `vehicle_sil_launch`, then in the absolute directories of `PATH`. It connects to nothing: it starts neither SIL Kit nor a participant, and the bridges open no adapter and no channel. It lists each network once for each backend of this OS that it can list (on Linux an Ethernet network twice, `packet` and `tap`; a CAN network `socketcan`; on Windows `npcap` and `xl`), and each bridge is asked once for a backend, also for two networks of its kind. A target of the default backend is written without a prefix, a target of another backend with it, so the `--connect` line can be copied as it is.

- `--network <name>` lists that network only. A name that the file does not have is a usage error.
- The file is read without a variant, because every variant has the networks of the file. `--variant` is a usage error.
- `--connect <network>=<target>` (repeatable; `--connect=<network>=<target>` is also accepted) checks whether `<target>` is listed and usable on this computer for `<network>`, using the same syntax as `check` and `run`. Only the connected networks are listed, so no other bridge is started. `--connect` can be combined with `--request` and `--network`: CLI `--connect` overrides `--request` per network, and `<network>=none` on a known network clears that network's connection (overriding `--request`) without starting its bridge. An explicit `--connect` naming a network that the configuration does not have — including `<unknown>=none`, and even when excluded by `--network` — fails with the `connect-network` error (exit code 1).
- `--request <file>` checks a [request file](simulation-run.md#request-files---request) of a test bench against this computer, before a run: for each network that its `connect` gives a target (not `none`, and not overridden by `--connect`) it says whether that target is there and can be used. Only the effective connected networks are listed, so no other bridge is started (and no Npcap check is made for a network that is not connected). `--network` lists that network alone; if neither `--request` nor `--connect` connects it, nothing is checked for it. `connections` reads only `connect` of the file; the other keys are read for their form and not used. A network of the file's `connect` that the configuration lacks is left out with the note `connect-network-unused`, as for `check --request`. A request file that cannot be read is a usage error (exit code 4), with the same message as for `check --request`.
- Errors in the file do not stop the list: the networks that could be read are listed, and the file's errors follow, as `check` reports them (exit code 1).
- The launcher starts each bridge in the bridge's own directory, as for `--connect` (see "[`--connect`](simulation-config.md#--connect)" in simulation-config.md).

An example on Windows, where the Vector XL bridge is not installed (on Linux, the line of an Ethernet network is `--connect ETH_EXT=enp3s0` for `packet` and `--connect ETH_EXT=tap:vsil0` for `tap`, each list under its own heading; a CAN network lists `--connect J1939_CAN1=can0` under `vehicle_sil_socketcan_bridge`):

```text
simulation.yaml: where each network can be connected on this computer
ETH_EXT (ethernet; vehicle_sil_ethernet_bridge, npcap: Npcap version 1.80, based on libpcap version 1.10.5):
  --connect "ETH_EXT=vEthernet (A)"  up, connected; Hyper-V Virtual Ethernet Adapter; \Device\NPF_{0A1B2C3D-0000-1111-2222-333344445555}
  --connect "ETH_EXT=Ethernet 2"     up, disconnected; Intel(R) Ethernet; \Device\NPF_{4E5F6A7B-0000-1111-2222-333344445555}
  cannot be used: \Device\NPF_Loopback  (loopback: not an Ethernet adapter)
J1939_CAN1 (can; vehicle_sil_vector_xl_bridge):
  cannot list: vehicle_sil_vector_xl_bridge is neither next to vehicle_sil_launch (C:/vsil/bin) nor on PATH: build it with the Vector XL Driver Library (docs/bridges.md) and put it next to vehicle_sil_launch, or its directory on PATH [tool-missing]
BODY_LIN (lin): SIL Kit only (there is no bridge for LIN)
```

| Line | Meaning |
|---|---|
| `<network> (<kind>; <bridge>, <backend>: <library>):` | The network, its bridge, and the backend and library version that the bridge reports. |
| `--connect ...` | A target that the bridge can use. Copy the argument to `check` or `run`. After it: the target's name if it differs, and what the bridge says about it. |
| `cannot be used: <target>  (<reason>)` | A target that the bridge lists but cannot use (the loopback), or one that `--connect` does not take: a name that starts with `-`, and the other values that `connect-target` refuses. |
| `cannot be connected with --connect: ...` | The network's name has `=` or starts with `--`, so `--connect` cannot name it: rename the network. |
| `note: ...` | What the bridge adds (Npcap that offers no network adapter), or a target quoted for sh only (below). |
| `cannot list: <message> [<code>]` | The list could not be made (see the codes below). |
| `nothing listed: ...` | The bridge lists nothing on this computer. |
| `requested in <file>: --connect <network>=<target>  usable` | With `--request`: the target from the request file is in the list and can be used. It is compared by backend and name, so `packet:enp3s0` and `enp3s0` are one target. |
| `requested in <file>: ...  not usable: <reason> [<code>]` | With `--request`: the target from the request file cannot be used here. The reason says what to do: choose a target from the list, or fix the request file. The codes are below. |
| `requested: --connect <network>=<target>  usable` | With `--connect`: the CLI target is in the list and can be used. |
| `requested: ...  not usable: <reason> [<code>]` | With `--connect`: the CLI target cannot be used here. The reason says what to do: choose a target from the list, or fix `--connect <network>`. The codes are below. |
| `<network> (<kind>): SIL Kit only (<why>)` | There is no bridge for the network: none for LIN. |
| `<network>: its kind in the file has an error` | `check` says what is wrong. |

The argument of a `--connect` line is written so that sh (bash, zsh), PowerShell and cmd all read it the same: as it is if it has only ASCII letters, digits and `_ - . : / = +`, otherwise in double quotes. A target with `"`, `$`, `` ` ``, `%`, `!`, the quotation marks `“` `”` `„` (U+201C, U+201D, U+201E, which PowerShell reads as `"`) or a control character, or with `\` at its end or before `"`, `$`, `` ` `` or `\`, cannot be written so for all of them: its line is quoted for sh (`'...'`), and a `note:` line says so.

The text after the `--connect` arguments starts in one column. The arguments are padded to one width counted in console columns, as in the list of the Ethernet bridge: a wide character (Japanese, Chinese, Korean, full-width forms), such as one of a Windows connection name in Japanese, counts as 2.

### `connections --json`

```json
{
  "vehicle_sil_connections": 1,
  "vehicle_sil": "<version>",
  "file": "simulation.yaml",
  "result": "listed",
  "networks": [
    {
      "name": "ETH_EXT",
      "kind": "ethernet",
      "tool": "vehicle_sil_ethernet_bridge",
      "backend": "npcap",
      "tool_path": "C:/vsil/bin/vehicle_sil_ethernet_bridge.exe",
      "list": {
        "vehicle_sil_targets": 1,
        "tool": "vehicle_sil_ethernet_bridge",
        "backend": "npcap",
        "source": "Npcap version 1.80, based on libpcap version 1.10.5",
        "targets": [
          {
            "value": "vEthernet (A)",
            "label": "vEthernet (A)",
            "detail": "up, connected; Hyper-V Virtual Ethernet Adapter; \\Device\\NPF_{0A1B2C3D-0000-1111-2222-333344445555}",
            "usable": true,
            "reason": null,
            "in_use": false,
            "in_use_by": [],
            "in_use_count": 0,
            "ethernet": {
              "pcap_name": "\\Device\\NPF_{0A1B2C3D-0000-1111-2222-333344445555}",
              "connection": "vEthernet (A)",
              "description": "Hyper-V Virtual Ethernet Adapter",
              "up": true,
              "connected": true,
              "loopback": false,
              "wireless": false
            }
          }
        ],
        "notes": [],
        "error": null
      }
    },
    {
      "name": "J1939_CAN1",
      "kind": "can",
      "tool": "vehicle_sil_vector_xl_bridge",
      "backend": "xl",
      "tool_path": null,
      "list": {
        "vehicle_sil_targets": 1,
        "tool": "vehicle_sil_vector_xl_bridge",
        "backend": null,
        "source": null,
        "targets": [],
        "notes": [],
        "error": {
          "code": "tool-missing",
          "message": "vehicle_sil_vector_xl_bridge is neither next to vehicle_sil_launch (C:/vsil/bin) nor on PATH: build it with the Vector XL Driver Library (docs/bridges.md) and put it next to vehicle_sil_launch, or its directory on PATH"
        }
      }
    },
    {
      "name": "BODY_LIN",
      "kind": "lin",
      "tool": null,
      "backend": null,
      "tool_path": null,
      "list": null
    }
  ],
  "findings": []
}
```

| Key | Content |
|---|---|
| `vehicle_sil_connections` | The version of this form (1). |
| `vehicle_sil` | The vehicle-sil version. |
| `file` | The file as given. |
| `result` | `listed`: every bridge that is on this computer made its list (a bridge that is not, `tool-missing`, is part of the answer). `failed`: a bridge that is there could not make its list, the file has errors (also a network's kind), an explicit `--connect` names an unknown network (`connect-network`), or a requested target cannot be used. `unreadable`: the file cannot be read. `usage`: the command line is wrong. |
| `request` | With `--request`, `--connect` or `--connect-virtual`. `file`: the request file as given, or `null` when `--request` is not used. `connect[]`: one entry per selected endpoint on a listed network (two for a pair, with `side: "virtual"` on the virtual entry): `network`, `target` as written, `usable` (boolean), and for a target that cannot be used its `code` and `reason` (`null` if usable). |
| `networks[]` | The networks in the order of the file; with `--network`, that one. A network has one entry for each backend that is listed on this computer, one after the other (on Linux an Ethernet network has `packet` and `tap`). |
| `networks[].name` | The network's name. |
| `networks[].kind` | `can`, `ethernet` or `lin`; `null` if its kind in the file has an error. |
| `networks[].tool` | The bridge's executable; `null` where there is no bridge for the network (`lin`) and for an unknown kind. |
| `networks[].backend` | The backend of the entry (`npcap`, `packet`, `tap`, `xl`, `socketcan`); `null` where `tool` is `null`. |
| `networks[].tool_path` | Where the launcher found it; `null` if it did not, or there is no bridge. |
| `networks[].list` | The bridge's list as the bridge wrote it, every key passed on: the form of "[Lists of devices](bridge-contract.md#lists-of-devices)". For a bridge that gives no list, a list of the same form that the launcher makes (below). `null` where `tool` is `null`. |
| `findings` | Why the file cannot be read, the usage error, explicit `--connect` unknown-network errors (`connect-network`), unused request-file network notes (`connect-network-unused`), or the errors of the file, as in `check --json`; otherwise empty. |

Each `usable` value describes one endpoint in isolation. Run `vehicle_sil_launch check` with the same selections to validate the combination, including reuse of an adapter across networks.

`value` of a target with `usable: true` is what `--connect <network>=<value>` takes (a program passes it as one argument, without a shell): the name that the bridge lists, with `<backend>:` before it where `--connect` needs it (a backend that is not the default of this OS, a name that is `none` or begins with a backend's word). The launcher writes it in `value` in place of the bridge's own text. the launcher sets `usable: false` and the `reason` of a target that `--connect` does not take (the `cannot be used` and `cannot be connected` lines above), so the text and the JSON say the same. When the launcher cannot get a list from the bridge, it makes one with no targets and the error. The bridge's own codes (`library-missing`, `permission-denied`, `backend-unavailable`, `driver-missing`, `failed`) come in the bridge's list.

| `error.code` | When |
|---|---|
| `tool-missing` | The bridge is neither next to `vehicle_sil_launch` nor on `PATH`. This is an answer, not a failure: the exit code stays 0. |
| `tool-cannot-start` | The bridge could not be started. On Windows also when it ends with exit status `0xC0000135` or `0xC0000139` before it starts (a DLL is missing or of another version; the Vector XL bridge needs `vxlapi64.dll` of the Vector XL Driver Library). |
| `tool-timeout` | The bridge did not end within 30 seconds. |
| `tool-bad-output` | The bridge wrote no list that the launcher reads (a bridge of another vehicle-sil), nested deeper than 64 levels, or exited with a non-zero status or signal without reporting an error in its list. The message quotes the line of its stderr that says why. |

The `code` of a requested target (`--request` or `--connect`) that cannot be used (`request.connect[].code`):

| `code` | When |
|---|---|
| `target-not-listed` | The list of the target's backend does not have it, or no list of that backend is made on this computer. Choose a target from the list. |
| `target-unusable` | The list has it with `usable: false`. The reason is the list's. |
| `list-failed` | The list of the network could not be made (its error code is in the reason), or the network's kind in the file has an error. |
| `target-bad` | The target is not one that `--connect` takes for this kind of network on this OS (including a backend that the OS lacks), or the network has no bridge (LIN). |

| Exit code | Case |
|---|---|
| 0 | Every bridge that is on this computer made its list. A bridge that is not there (`tool-missing`) and a network without a bridge here (LIN, CAN elsewhere than on Windows) are part of the answer. |
| 1 | A bridge that is there could not make its list (`tool-cannot-start`, `tool-timeout`, `tool-bad-output`, or the bridge's own error), the file has errors, an explicit `--connect` names an unknown network (`connect-network`), or with `--request` / `--connect` a requested target cannot be used. |
| 3 | The file cannot be read. |
| 4 | Usage error, also a request file that cannot be read. |

Note for Linux SocketCAN: `connections` lists interfaces that are currently `down` as selectable (`usable: true`, with `down` in `detail`), whereas `run` requires bringing the interface up first (`sudo ip link set <if> up`; see [socketcan-bridge.md](socketcan-bridge.md)).

## See also

| Document | Contents |
|---|---|
| [simulation-run.md](simulation-run.md) | `run`, `test`, `serve`, `--request`, CLI output, and exit codes |
| [Connecting a network outside (`external`, `--connect`)](simulation-config.md#connecting-a-network-outside-external---connect) | Target syntax, `external` settings, and `check` behavior |
| [simulation-check.md](simulation-check.md) | `check` output and `connect-*` finding codes |
| [bridge-contract.md](bridge-contract.md) | Common CLI, statistics, and link-line contract of all bridges |
| [bridges.md](bridges.md) | Vector XL CAN Bridge (Windows) |
| [socketcan-bridge.md](socketcan-bridge.md) | SocketCAN Bridge (Linux) |
| [ethernet-bridge.md](ethernet-bridge.md) | Ethernet Bridge (Linux and Windows) |
| [Run on several computers](howto/multi-pc.md) | Connecting remote ECUs over SIL Kit without `--connect` |
