# Sample screens of the browser GUI

[日本語](ja/gui-screens.md)

An Angular app in `gui/web`. It is built only on the client library and its Angular wrapper (`gui/web/src/app/core/session/`, a thin layer that turns the library's `Readable` into signals and has no rules of its own). When started without `--web`, the GUI server serves it. You can use it as it is. For the rules for developing the screens, see [gui/web/README.md](../gui/web/README.md).

"The Variables screen and widgets", "Dashboard files" and "Custom panels" are features of the sample screens. Your own screen does not get them automatically.

For starting and configuring the GUI server, time control, scenarios, and ECU variables, see [gui.md](gui.md). For building your own screen with `--web`, see [gui-custom-screen.md](gui-custom-screen.md).

Use a mouse, a keyboard or both. Touch, multitouch, pen and combinations involving them are unsupported. These inputs can still issue commands, even to a replacement run.

If the run or server changes during a press, release the button or key and start a new action. Check the current run before trying again. A change can close an open list or confirmation dialog and cancel a drag or numeric edit. Focus the replacement slider or list again before using the keyboard. If the next run's settings change while you hold Start, review them and press Start again.

## Features

| Feature | Details |
|---|---|
| Select a configuration file | Select the file given at startup, or a `.yaml` / `.yml` under `--root`, from a list. |
| See the check result | See the findings and the participant table, and check again with participants disabled (`--disable`). |
| Start a participant yourself | The equivalent of `--manual`, for running an ECU from a debugger and similar (see "Starting a participant yourself" below). |
| Start and stop a run | Choose to stop in order or to stop without waiting. |
| Follow the run | See the phase, the state and exit code of each participant, the log, the findings and the result. |
| Control time | Start at a chosen speed, start paused, pause, resume, step and change the speed, and see the virtual time, the current speed, the actual speed and the lateness behind real time (see "[Time control](gui.md#time-control)"). |
| See the connection to the Control Server | See, for each participant, the state of the connection that reads and writes variables (the launcher's `control-links`). |
| See and write ECU variables | The Variables screen (`/variables`) offers both **Standard** (dashboard/widget cards) and high-density **Workbench** (`S` / `M` / `L` density, filter chips, pinning, changed tracking) views, ECU selector pills, name filtering, and per-bus directional gates (see "[The Variables screen and widgets](#the-variables-screen-and-widgets)"). |
| Describe the layout of the variables in a file | Write `<name>.dashboard.yaml` next to the configuration file (or set `paths.dashboard` in `vehicle-sil.yaml`), and the Variables screen lays them out as written (see "[Dashboard files](#dashboard-files)"). |
| Design the networks | The Network design screen writes `networks` and the `network_names` of the participants into the text of a configuration file, with the check of that text beside it (see "[The Network design screen](#the-network-design-screen)"). |
| Monitor CAN / J1939 traffic | The CAN monitor screen (`/can`) shows opt-in live traces, per-ID latest values, server-backed scrollback and post-run timeline replays, and passive external SIL Kit registry attachments in Raw CAN or explicit J1939 mode (see "[The CAN monitor screen (`/can`)](#the-can-monitor-screen-can)"). |
| Place widgets you wrote yourself | Place custom elements on the dashboard (see "[Custom panels](#custom-panels)"). |
| Select and run a scenario | Select a variant, a `.yaml` from `scenarios` next to the configuration file, a named case, and typed parameter overrides: the check also covers them, the run advances the step table, a failed run auto-expands the embedded timeline to the failed step, and you can use Reset to run again (see "[Scenarios](gui.md#scenarios)"). |
| Compare two runs | Compare any two server-retained runs or local `.timeline.json` files (Before baseline × After target) on `/`: inspect earliest divergence, Step Evidence diffs, variable divergence jumps, and baseline ghost overlays, then round-trip to `/can` with one-click Before ⇄ After switching (see "[Comparing two runs on `/` and `/can`](#comparing-two-runs-on--and-can)"). |
| Save your actions as a scenario | Save the values you wrote in the GUI that were applied as scenario YAML through the browser (see "[Save your actions as a scenario](gui.md#save-your-actions-as-a-scenario)"). |
| Connect a network outside | Choose where the next run connects a `can` or `ethernet` network outside the simulation (`--connect`), inside **Advanced options**, and see the connected networks while it runs (see "[Connecting a network outside](#connecting-a-network-outside)"). |
| Control individual ECUs, add unregistered diagnostics, or run direct Vector XL diagnostics | Stop/restart individual ECUs (**Reset inputs** / **Keep GUI inputs** / **Explicit inputs**), attach standalone `vehicle_sil_peer: 1` diagnostics mid-run, and operate the **Direct diagnostics (Vector XL)** panel when `--direct-xl` is configured (see "[Individual ECU control, unregistered diagnostics, and direct Vector XL](#individual-ecu-control-unregistered-diagnostics-and-direct-vector-xl)"). |
| Reopen the screen, open it in another tab | See the state of the same run. |
| Switch the language | The screen is in English or Japanese. It follows the browser's language (English if the browser prefers neither), and the language menu in the toolbar changes it (the browser remembers the choice). |

The server API and the client library can read and write ECU variables in the same way. Text that the launcher and the ECUs print (findings, logs) appears as they print it, whatever the screen language.

The console locks launch conditions while running or paused. Other configuration files remain editable. Reset checks the selected run's conditions again and uses the current start-paused choice and target speed. Choose a preset, enter a multiplier or select Max. Actual speed is a measurement and shows “—” while paused or unknown. A command acknowledgement alone does not change the confirmed target.

While paused, ordinary inputs keep the last edit locally. Step and Resume on that screen send the batch and wait for all targets to accept it before advancing. Progress elsewhere, disconnection or run replacement discards unsent edits. An accepted subset can still take effect later.

## The Run screen

- **Findings**: the screen has no rules per code. It shows each finding's code and text as they are, ordered by severity (error, warning, note; an unknown severity counts as an error) (findings that the launcher adds later appear as they are too).
- **Participant failure and cross-tab crash alert**: when the launcher reports a participant as failed (`failed`) or exited abnormally (`participant '<Name>' exited with code <N>`), a persistent crash alert strip appears in the top control bar across all tabs (`/run`, `/variables`, `/can`, `/design`) with an inline/expandable recent `stderr` tail fetched from `session_logs` (using GUI wording pointing to the Logs tab rather than CLI-only `"the lines [X] above"`).
- **Unified Force stop**: while a stop is in progress or manual participants remain, **Force stop** is available directly in the top control bar (using consistent **Force stop** wording across the control bar, confirmation dialog, Run screen, and `<vsil-run-controls>`).
- **Pause and step unavailable** appears in the top control bar when an external connection uses the default `realtime` policy. The normal speed controls stay available.
- **Wrappable remediation commands**: quoted remediation commands inside `connect-failed` findings or unusable bridge target reasons (such as `sudo setcap cap_net_raw+ep ...`) wrap inside multi-line `<code>` blocks instead of truncating to a single line.
- **Stopped**: a run that you stopped shows as **Stopped**, not in the failure color (**Stopped before the scenario's end** if a scenario was running: it has no verdict). A run that a signal ended, or whose launcher lost the GUI server, shows as **Interrupted**.
- **Connection to the Control Server**: the state is one of: connected, no hello received, different format version, variables declared but the API not exposed, none. States that cannot read or write show ⚠ and text, not only color.
- **When the launcher falls silent**: if the launcher stops writing even its heartbeat every second (for 5 seconds by default; `--silent-after`), the status bar says it may be stuck.
- **Dropped log lines**: log lines that the launcher could not write because its reader was slow (`log_dropped`) appear at their position as the number of lines dropped.
- **Abnormal launcher exit**: if the launcher exits without a result, the screen shows the abnormal exit, the exit code and the lines the launcher wrote to stderr (the first 20 and the last 30). Participants that did not report their end show **Unknown** (the launcher ended first, so the screen cannot know what happened to them).
- **Amount of log**: the log shows the last 2000 lines (up to 1 MiB) of each participant. For older lines, only the number of dropped lines is shown.

### Comparing two runs on `/` and `/can`

From a completed scenario card or manual timeline card on the Run screen (`/`), click **Compare…** to select a baseline (**Before**) from the server's retained runs (`front.timelines`, including `Front.sweep()` or other-tab runs) or a local `.timeline.json` file.

- **Two-sided URL pinning and dedicated compare card**: starting a comparison pins both sides in the URL (`/?timeline=<after>&compare=<before>`, accepting strictly `api/timeline/<run_id>` or memory-only `local:after` / `local:before` tokens with zero HTTP requests for `local:*`) and switches to the dedicated pinned/comparison card independent of the live session. If another tab or `Front.sweep()` starts a new run while comparing, the screen keeps the pinned pair and cursor intact and displays a live-run notice banner with **Return to live view**. Starting a new run from the same tab clears local slots and returns to live tracking; hard-reloading a page with empty `local:*` slots degrades safely without HTTP fetches and displays a reselect notice.
- **Structured diff summary (`diffTimelines()` / `earliestDivergenceMs()`)**:
  - **Identical runs**: shows a green match badge with the common recorded end time.
  - **Timestamped divergence (`divergenceAt !== null`)**: highlights **Earliest divergence: `<t> ms`** with **Zoom to divergence** and one-click **Open CAN at `<t> ms`** buttons for both **Before** and **After** (enabled for both server-retained runs and `local:*` files).
  - **Non-timed differences (`divergenceAt === null`)**: lists the specific reason (recording end-time mismatch, added/removed variables, CAN ring eviction, or status/metadata difference) and enables timeless Before / After CAN jump buttons without broken timestamps.
  - **Step Evidence, variable, availability, and Fault/Event/CAN breakdowns**: summarizes `scenarioFailureDiff` and `stepDiffs[]` (`conditionDiffs` including I/O availability fields, `writeDiffs`, `beforeFailureWrite` / `afterFailureWrite`, and `canEvidenceDiff` with decoded `signalDiffs`), diverged variables and diverged I/O availability histories (`availability.items[]`; clicking any variable clears blocking search/preset/participant/hidden filters, zooms around `firstDivergenceMs`, and pins the cursor), and Fault / event / inline CAN diffs.
- **Baseline ghost overlay**: `<vehicle-sil-timeline>` overlays the **Before** baseline as dashed ghost lines on numeric lanes (independently for `written` and `sampled` series) and as a dedicated baseline strip on discrete lanes, updates cursor readouts to `<before> → <after> (Δ <diff>)`, and binds in-memory documents directly so there are no duplicate timeline fetches.

## Starting a participant yourself

For the rules, see "Starting a participant yourself (`manual`, `--manual`)" in [simulation-config.md](simulation-config.md#starting-a-participant-yourself-manual---manual).

| Step | What you do | What the screen shows |
|---|---|---|
| 1 | Select **Start it yourself** in the check table, then start | The launcher does not start that participant. **Participant status** shows the command to start it and its directory. |
| 2 | Run the command shown | **Joined (started by you)**. |

- You can select and copy the command; there is also a copy button. The simulation waits until the participant joins.
- If the registry is not on a loopback address, the environment variables to set (`VEHICLE_SIL_LISTEN_ON_NETWORK` with the value `1`) also appear above the command, with name and value shown separately. How to set them depends on the shell or IDE, so copy `name=value` with each variable's button and set it the way your tool does (the command's button does not copy the variables).
- A participant with `manual: true` in the configuration file starts out as **Start it yourself** (the screen cannot change that back).
- If you stop before it joins, the simulation does not start, and the screen shows **Did not join (start it yourself)**.
- The launcher does not end participants that you started yourself. If the launcher reports that one remains after the end, the screen shows that.

## Connecting a network outside

Shown when the check of the selected file has a `can` or `ethernet` network. For what the launcher does, see "Connecting a bus outside (`--connect`)" in [simulation-connect.md](simulation-connect.md).

- Under **Advanced options**, each Ethernet network has independent **Physical NIC** and **Virtual NIC** dropdowns. Both start at **None** for SIL Kit only. Use the physical NIC for external devices and the virtual NIC for apps on the GUI server's PC. CAN uses its existing single target dropdown.
- Opening either dropdown lists the targets on the GUI server's PC. Unusable targets are disabled and show the bridge's reason. Linux lists packet interfaces for the physical NIC and TAP devices for the virtual NIC. Windows offers the Npcap adapters in both dropdowns. Choose a different adapter for each side when using both.
- On Windows, a physical-only selection shares that NIC with local apps. Windows traffic to SIL ECUs can also go out on the physical network. With both NICs selected, configure the host's IP addresses and routes so SIL ECU traffic uses the virtual NIC.
- **Windows (Npcap installed for administrators only)**: when Npcap is installed with "Restrict Npcap driver's access to Administrators only" and the GUI server runs in a normal-privilege session, opening the Ethernet target list may trigger a Windows UAC elevation prompt. If you decline or close the UAC prompt, reopening the target list retries the query (or allow UAC, start the GUI from an administrator console, or reinstall Npcap without that restriction; see "[Behavior of `npcap` on Windows only](ethernet-bridge.md#behavior-of-npcap-on-windows-only)" in ethernet-bridge.md).
- **Before the start**: under the status bar, the screen shows which networks the start connects, and where. The check runs again with the choice, and its findings (`connect-*`, `outside-*`, such as the note that speed defaults to 1x) appear under the choice and in the **Check** card. Both show the same check: it has every choice of the screen (the participants, the scenario, the speed, **Start paused** and the networks), as the start sends them. The external realtime policy rejects **Start paused** with `outside-real-time` and disables **Start** until the check passes.
- **While the run goes on**: the choices are hidden (they cannot be changed and no list is asked for), and the line under the status bar is not shown. The card **Networks connected outside** has a row for each connected network: the link or the bus, the condition and its reasons, and the frame counts (the part `<vsil-outside>`). With external connections under `realtime`, the **Time** card shows why pause and step are unavailable. Speed can still be changed. **Stop** can always be used. A bridge that fails (`connect-failed`, `connect-lost`) and the findings at the end appear in the result.
- **Kept while the page stays open**: after a run, the choices are as they were, the line under the status bar again says where the next start connects, and **Reset** connects there. Choosing another configuration file clears them. Reloading the screen or switching languages returns Ethernet dropdowns to **None** and CAN to **SIL Kit only (not connected)**.
- **Time policy**: the screen uses the default `realtime` policy for external connections. Use the command line or a custom screen to select `free` and enable pause and step.

## Individual ECU control, unregistered diagnostics, and direct Vector XL

For the full workflow, minimal `peer.yaml` example, and server CLI options, see "[Individual ECU control and unregistered diagnostics](gui.md#individual-ecu-control-and-unregistered-diagnostics)" in `gui.md`.

- **Individual ECU stop and restart**: On the **Participant status** card, each controllable ECU can be stopped or started mid-run. When restarting a stopped ECU, select **Reset inputs** (`reset`), **Keep GUI inputs** (`keep`), or **Explicit inputs** (`explicit`, entering `var=value` pairs).
- **Unregistered diagnostics (`vehicle_sil_peer: 1`)**: Available on a running pure-SIL simulation (with at least one CAN network and no fixed scenario, external registry, CAN `faults`, external `--connect`/`role: bridge`, or real-time lock). Click **Check whether a diagnostic can join** (`definitions`), select a standalone peer YAML under `--root`, click **Check definition (run --describe)** (`prepare`), choose a virtual CAN bus for each port, and click **Add diagnostic** (`attach`). Stop it with **Stop this diagnostic**; the server retains a saved copy of the prepared definition for rejoining during the run.
- **Direct diagnostics (Vector XL)**: Present on the Run screen; start `vehicle-sil-gui` with `--direct-xl PEER SIL DIRECT BRIDGE` (authenticated mode) to supply approved candidates. Select an approved candidate, prepare its channel list, and choose a channel to start. A normal SIL Run **Stop** leaves active direct targets running, whereas the panel's **Stop all** button stops **both** the displayed SIL run (if active) and every displayed direct target (using the direct-only `POST api/direct/stop-all` endpoint alongside the Run stop; see [examples/diagnostic/README.md](../examples/diagnostic/README.md)).

## The Network design screen

The screen opens a configuration file as text, and edits `networks` (add and remove a network) and the `network_names` of each participant (which simulation network each of its executable's networks goes to) with tables. After every edit, and 300 ms after you stop typing in the text, it checks that text (`check` with `text`; nothing is saved and no ECU starts, apart from `--describe` of the executables whose description is not saved yet). The tables, the findings and the check result all come from that check: the screen has no rules of its own, so a mistake appears as the launcher's finding, on the row of its participant or network and on its line of the text.

| Area | Details |
|---|---|
| Networks | Each network's name, kind, the participants on it (as the check reports them), and configured `networks[].codecs` chips showing each codec file path (and `dbc_mode` when non-default). **Add** takes a name and `can`, `lin` or `ethernet`; **Remove** also removes the lines of `network_names` in the common part of the file that name it; a `j1939_nodes` entry or a line of a variant that names it stays, and the check reports it (for example `j1939-node-undeclared`), so edit it in the text. A network cannot be renamed (remove it and add it again). |
| Channels of the participants | For each participant, the networks that its executable reports (by name; `raw` and `j1939` of one name are one channel), protocol-specific channel metadata—Ethernet `MAC:` (shown only for Ethernet channels; suppressed for CAN/J1939/LIN), J1939 node `Addr` / `NAME` / `AAC` (arbitrary address capable), LIN `Master` / `Slave` role, `min_slot`, and `controller` when reported—and the network to connect it to. Every network is offered, whatever its kind: a kind that does not fit is a finding. Connecting to the executable's own name writes no line. |
| Text | The YAML text. Edit it by hand and the tables are read again. Comments and the spelling of every value the tables do not touch are kept (`007` and `0x1F` stay text, as the launcher reads them), and so are the indentation width and the line ends (CRLF). The tables may tidy what the YAML library cannot keep: the alignment of a comment at the end of a line, a run of blank lines (it becomes one) and the folding of a `>-` text. Everything the tables do not write (`command`, `variables`, `variants`, `external` and so on) is edited here. |

- The selected configuration file is shared with the **Run** screen: when there are no unsaved edits, the Network design screen automatically follows the configuration file selected or running on **Run**, and never overwrites unsaved edits.
- The check passing does not mean that every connection is verified: a participant whose description is not read (**Not described**) or that has `describe: false` has unknown channels. The screen says how many participants were not described, and offers **Describe the ECUs again** for those that are in the saved file. That reads the saved file's ECUs: a participant that you added in the text, or whose `command` you changed, cannot be checked until you save the file (press **Save**; if the server does not save, download it and put it in place).
- With `variants`, the tables edit only the common part, and the check runs with the variant you choose. A line that the chosen variant overrides is shown as such, and its selection is disabled (edit it in the text).
- A configuration file in JSON (the text starts with `{`) and a text that is not YAML are edited in the text only.
- **Save** writes the text to the file with the stamp that the screen read (`POST api/config`), then reads the file again and checks it. It is enabled only when the server saves now (not with `--no-save`); the reason appears otherwise, and with `--allow-command-changes` a caution. By default the server saves only an edit that keeps the commands that run (see "[Security](gui.md#security)"): an edit that changes a `command` is refused with the launcher's finding, and you make it in a text editor or start the GUI with `--allow-command-changes`. If the file changed outside after the screen read it, the screen asks whether to read it again (your edits are lost). A participant that you added in the text can be checked after you save. A participant whose `command` you changed cannot be checked by describing the ECUs again either (that reads the saved file), and by default the server does not save a changed `command`; the screen puts such a participant under "save first" once describing again did not fix it. The saved text becomes the text that the screen compares your edits with, and the file is not read again, so what you typed while it saved is kept. **Download** gives the same text to the browser as a file. Reading the file again, and choosing another file, ask first when the text has edits, because they would be lost. The tables do not connect one executable network to two simulation networks (the check reports `network-map-collision` for a text written that way), nor two ports of one participant to one network (`network_names` has one line per network name, so the screen refuses and says which port already has it), and they do not change the names in the `network_names` of the variants when a network is renamed.

## The CAN monitor screen (`/can`)

Open **CAN monitor** from the navigation bar (or click **Open CAN monitor** on the Run screen) to observe live CAN / CAN FD traffic, per-ID latest values, server-backed history or post-run timeline recordings, or an external loopback SIL Kit registry. All frames shown on `/can` are passive observations on the virtual CAN bus and do not confirm that a specific target ECU received or processed them.

### Live trace (`Trace`)

- **Opt-in streaming**: opening `/can` sends `watch_can` over WebSocket and leaving it sends `unwatch_can`, so other screens incur no CAN frame streaming overhead. For managed runs, enable **Record virtual-time CAN frames** under **Advanced options** on the Run screen (or click **Enable CAN recording on Run** from `/can`) before starting.
- **Raw CAN vs explicit J1939 mode (1-message = 1-row TP reconstruction)**: switch explicitly between **Raw CAN** (`Time (ms)`, `Δt (ms)`, `Bus`, `CAN ID`, `Format` (`STD`/`EXT`, `FD`, `RTR`), `DLC`, `Data` — always preserving individual `TP.CM` / `TP.DT` frames unchanged) and **J1939**. 29-bit extended frames are never silently treated as J1939. On `CanRingLog`-backed live runs (`ring_log_backed: true`), completed runs, and server-hosted `.canlog` replays, **J1939 Trace** queries `GET api/runs/<run_id>/can/j1939/messages` (backed by the C++ `TransferSniffer` reconstruction engine) to render 1 message per row (`Time (ms)` = `SniffedTransfer::time`, `Bus`, `Src`, `Dest`, original `PGN` with `BAM`/`RTS/CTS` badge, byte `Length`, and reconstructed `Data` or non-complete status badge):
  - Distinguishes `0xFF (BAM)` broadcast (`da_kind: global`, `transport: bam`), `0xFF (PDU1)` global single frames, `— (PDU2)` group extensions (`da_kind: none`), and `0xXX` specific destinations (`0x00`–`0xFE`, distinguishing `(Specific / RTS/CTS)` vs `(Specific / PDU1)` in the Inspector).
  - Incomplete, aborted, timed-out, lost, evicted, and orphan transfers always show a distinct non-complete status badge and withhold partial bytes from the complete payload view.
  - Clicking any reconstructed row fetches `GET api/runs/<run_id>/can/j1939/messages/<seq>` to display full reconstructed payload bytes (e.g. 20 B), distinct Message time vs Started time vs RTS/CTS ACK time, and the chronological list of constituent raw frames (including reverse-direction `CTS`/`EOMA`/`Abort` and retransmits); clicking any constituent frame jumps directly to that exact frame `seq` in **Raw CAN** mode.
  - For external standalone monitor sessions, inline `.timeline.json` / local browser uploads without `.canlog`, or backends returning `400 unsupported`, **J1939 Trace** displays a clear degraded-mode banner explaining that only single-frame 29-bit ID decode is available (no TP reassembly) with a one-click button to view TP frames in **Raw CAN** mode. 11-bit standard / non-J1939 frames are excluded with an explicit count banner.
- **Filters, Pause follow, Clear, and Inspector**: filter by Bus, Format (`STD`/`EXT`) + hex CAN ID (Raw CAN) or Src / Dest kind (`Specific`, `0xFF (PDU1 / BAM)`, `None (PDU2)`) / Dest address / original hex PGN (J1939, applied post-reconstruction on the C++ backend), and hex payload/text. In `/can`, the **CAN ID** and **PGN** search boxes match by **exact numeric value OR hex prefix** (zero-padded display hex or unpadded hex; reconstructed J1939 delegates `pgn_prefix` to the C++ backend), whereas the offline CLI (`timeline can`) and raw-frame `pgn` API filters match by **exact numeric value** only. **Pause follow** freezes the displayed table and auto-scroll while the simulation and server/client recording continue uninterrupted (showing a `+N` new-frames counter and **Resume follow**). **Clear buffer** empties the client-side buffer and resets `Δt` continuity without stopping recording. Clicking any row opens the **Frame details** / **J1939 message details** inspector; the selected snapshot stays open even if older frames are evicted from the ring buffer.

### Latest values (`Latest Values`)

- **Authoritative per-ID rows and explicit scope**: aggregates frames by `(network, extended, id)` in first-seen order, keeping every row at a stable position even when multiple buses share CAN IDs. On `CanRingLog`-backed live runs (`ring_log_backed: true`), completed runs, and server-hosted timeline replays (`?timeline=api/timeline/<run_id>`), **Latest Values** queries `GET api/runs/<run_id>/can/latest` across the entire retained C++ `CanRingLog` / `.canlog` sidecar rather than only the 4,000-frame live WebSocket tail, and displays an explicit scope badge (`Scope: Full retained ring`, `Scope: Retained ring window (evicted)`, `Scope: Live stream tail (max 4,000 frames)` for external attach or non-ring fallback, or `Scope: Inline timeline frames only` for browser-loaded `.timeline.json` files without `.canlog`).
- **SDK entry for custom screens and scripts**: to query live `CanRingLog` or retained `.canlog` CAN/J1939 history from your own UI or script without hand-writing REST pagination, use `createCanQueryController()` (plus `createCanRowDecodeCache()` from `@vehicle-sil/gui-client/can`) or `getLowClient(front).getCanSummary()`, `queryCanFrames()`, `getCanBuckets()`, `getCanLatest()`, `queryCanJ1939Messages()`, and `getCanJ1939MessageDetail()` (`@vehicle-sil/gui-client/low`) (see [Recipe 7 in `gui/client/README.md`](../gui/client/README.md#7-query-live-or-retained-can-and-j1939-history-createcanquerycontroller-getlowclient)).
- **Change highlights, rates, and virtual-time stale status**: highlights bytes whose value changed since the previous frame (or were added by DLC / CAN FD payload growth) and marks DLC changes (`prev_dlc`), alongside RX `Count`, recent `Interval (ms)`, `Last time (ms)`, and status (`Changed`, `Active`, `Stale`). Staleness compares elapsed virtual time against `max(lastIntervalMs * 3, 500 ms)` and freezes while simulation time or UI follow is paused so healthy IDs never falsely appear stale while paused. Clicking a row opens the inspector with previous payload hex, changed-byte count, DLC-changed status, RX count, and latest interval.

### Signal decoding (`Signal definitions`)

- **Automatic `networks[].codecs` sync and manual registration (`.yaml` / `.yml` / `.dbc` / `.json`)**: codecs declared under `networks[].codecs` in `simulation.yaml` are automatically synchronized into `/can` (`origin: "config"`) whenever the active configuration is checked or run, surfacing any file/conflict warnings (`sync_warnings`) in the **Signal definitions** panel without blocking `check` or `run`. You can also click **Signal definitions** in the `/can` toolbar (available in live runs, server-hosted replays, external monitor sessions, and local `.timeline.json` views) to register additional definitions per bus (`origin: "user"`) by `--root`-relative **File path** or local **Upload** (`POST api/can-codecs/register`; see "[GUI Server REST API (`/api/can-codecs*`)](j1939-codec.md#gui-server-rest-api-apican-codecs)"). For `.dbc` files, choose **DBC mode** (`Auto (auto)`, `Raw CAN (raw)`, or `J1939 (j1939)`). Registered definitions are grouped by bus with message counts (`total`, `Raw`, `J1939`) and can be removed individually (**Unregister**; removing a config-synced codec keeps it dismissed for that configuration file) or per bus (**Clear bus definitions**).
- **Inline `Decode` column and `1440×900` compact inspector**: whenever at least one codec is registered, both **Trace** (Raw CAN and reconstructed J1939) and **Latest Values** display an inline **Decode** column backed by structured `RowDecodeSummary` (`?decode=summary` on REST queries and batched `POST api/can-codecs/decode-batch` for live WebSocket rows, unified through a `codec_revision`-fenced cache). Each row summarizes up to 6 decoded signals with enum labels, units, state badges, a `!N` total error-count pill if hidden signals have errors, and a `+N` overflow pill. In the detail inspector, the metadata header is compacted and the raw hex dump folds into a `<details>` block so **Decoded signals** fits above the fold at `1440×900`.
- **Conflict, DBC multiplex, and availability errors**: overlapping message definitions on the same bus are rejected atomically (`409 codec-conflict`) and listed with the bus, both filenames, both definition names, and the conflict reason. `.dbc` files with multiplexed signals (`M` / `m0` / `m1`) are rejected (`422 invalid-codec` with `multiplexing-unsupported`), showing the filename, line number, message name, and signal name (not supported). If the server lacks runtime codec support (`503 codec-unavailable` / `available: false`), the panel shows an unavailable banner with the reason.
- **Inspector signal decoding and J1939 TP vs Raw degraded views**:
  - Selecting a row in **Trace** or **Latest Values** decodes its payload against that bus's registered definitions (`POST api/can-codecs/decode`) and shows **Decoded signals** in the inspector: matched definition/file, signal name (and SPN), **Value** (enum label, physical value + unit, and state badges for `Out of range`, `Error`, `Not available`, `Special`, `Undefined`), and exact 64-bit decimal + hex **Raw** strings, plus explicit messages for `unmatched`, `payload_too_short`, `rtr_frame`, or buses with no registered definitions.
  - **J1939 TP (9–1785 B) complete vs transfer-incomplete**: in **J1939** mode, reconstructed single-frame and multi-packet BAM / RTS/CTS messages (`9`–`1785` B) decode only when `status === 'complete'`. Whenever a J1939 transfer is not complete (in-progress, incomplete, aborted, timed-out, lost, or evicted), the inspector suppresses signal decoding and physical values and displays the transfer-incomplete status notice.
  - **External monitor and local `.timeline.json` degraded views**: where server-side J1939 TP reassembly is unavailable, frames still decode in the inspector by Raw `can_id` (`kind: 'raw'`) against registered definitions.

### Replay and cross-navigation

- **Server-backed scrollback and density bar**: for managed runs, `/can` queries `GET api/runs/<run_id>/can/{summary,frames,buckets,latest,j1939/messages}` against the launcher's C++ `CanRingLog` (or persisted `.canlog` sidecar) to render a time-bucket density bar, aggregate full-recording latest values, reconstruct J1939 BAM / RTS/CTS messages with constituent frame detail (`GET api/runs/<run_id>/can/j1939/messages/<seq>`), and page through retained history beyond the live-tail ring.
- **Vector ASC export (`Export ASC`)**: for completed runs and server-hosted replays backed by an ownership-verified `.canlog` sidecar, click **Export ASC** in the `/can` toolbar (`POST api/runs/<run_id>/can/exports` + streamed `GET can-exports/<ticket>/<filename>` download; bearer-authenticated programmatic download is also available at `GET api/runs/<run_id>/can/exports/<export_id>`). The button is disabled with an explanatory tooltip while a run is still live, during standalone external monitor sessions, or on local/inline timelines without `.canlog`. The panel makes the export scope explicit (Run ID, raw CAN `.asc` wire frames, Bus selector, virtual time bounds with **Use visible window** / **Reset to full**, and `on_unsupported` policy `error` vs `skip`). In **J1939** mode, only the Bus filter is carried over (never J1939 PGN / Src / Dest / data filters), and a notice explains why so multi-frame BAM / RTS/CTS `TP.CM` / `TP.DT` frames remain intact. After export completes, the panel displays the 3-axis report (**Execution** written/matched/skipped counts and channel map, **Source gaps** eviction/unclean-close/untimed drops, and **Conversion fidelity** value losses, skipped reasons, omitted fields, and defaults) alongside a **Download .asc again** link; format errors (`422 export-format-error`) are shown in-panel without triggering a partial download.
- **Timeline replay (from failure time down to constituent Raw CAN frames)**: after a failed scenario run with CAN recording enabled, click **Open CAN at failure** in the Run screen's embedded Timeline failure strip (or **Open CAN recording** / **Open CAN at this time** from the Timeline nav bar, or **Open CAN** on a Timeline fault bar) to open `/can?timeline=api/timeline/<run_id>&at=<ms>` (optional `&view=trace|latest&mode=raw|j1939`) landed directly on that Run and virtual failure time (even when `--record-after-fail-ms` recorded further frames afterward). In **J1939** mode, clicking a reconstructed row opens the J1939 message detail inspector with full payload, decoded signals, and all chronological constituent raw frames; clicking any constituent frame jumps straight to that exact frame `seq` in **Raw CAN** mode. You can also click **Open recording** to load any local format-2 `.timeline.json` file directly in the browser, or **Back to live** to return to the live stream.
- **Replay cursor and fault quick-jump chips**: when a replayed timeline contains `faults[]`, compact fault quick-jump chips (`#<n> <network> <target> <direction> <window>`) appear above the trace table (dashed outline for unapplied faults). Clicking a chip jumps to `effectiveStartMs ?? requestedStartMs` in Trace view, selects the nearest frame, and updates the active replay cursor. Selecting a frame row in Trace or Latest view, or clicking **Failure time**, also updates the replay cursor (`returnToLive()` or loading another file clears it).
- **Active faults and Tap placement asymmetry banner**: whenever one or more applied faults cover the current replay cursor (`[effectiveStartMs, effectiveEndMs)`, or `atMs === start` for zero-width point faults), a status banner lists each active fault's placement (`can_bus_simulator` or `ecu_gate`), network, participant/controller, direction, effective window, and `TX canceled` / `RX suppressed` drop counts (`unmeasured` for placements such as `ecu_gate` that do not measure per-gate drop counts). When any active fault has `direction: rx`, `direction: both`, or `placement: ecu_gate`, the banner displays a **Tap placement asymmetry (Bus Observer View)** warning explaining that `can_frames[]` is recorded at the virtual bus tap, so frames sent by other nodes may still appear even though they never reached the blocked ECU.
- **Virtual-time nearest-frame jump**: `?at=<ms>` (and the **Failure at ... ms** button on failed-scenario replays) expands the render window if needed, highlights and selects the nearest matching frame(s), and scrolls to it. From the frame inspector, **Open Timeline at this time** jumps back to the Run screen's embedded timeline (for any valid `api/timeline/<run_id>` or `local:after` / `local:before` slot) or opens the standalone `timeline/` viewer tab at that frame's virtual time (server paths only, appending `&compare=/api/timeline/<peer>` when comparing two server runs).
- **Before ⇄ After comparison toggle and `/` roundtrip**: opening `/can` from `/` comparison mode passes `/can?timeline=<active>&compare=<peer>&compareRole=<after|before>&at=<ms>&mode=<raw|j1939>&view=<trace|latest>` (strictly white-boxed to `api/timeline/<run_id>` and `local:after` / `local:before`; invalid values are ignored with zero HTTP fetches, and `local:*` slots resolve directly from `TimelineCompareStore` with safe fallback and a reload notice if empty). The replay compare bar provides one-click **Before ⇄ After** switching that explicitly carries the current `mode` and `view`, preserves active Bus/ID/PGN/SA/DA/data filters and the inline Codec decode cache, and keeps the divergence `focusAtMs` when switching from a selected **Latest Values** row instead of jumping to the end-of-run latest timestamp. Returning to `/` from either the compare bar (**Back to timeline comparison**, which works even when `at` is absent) or the inspector preserves **After** (`timeline`) and **Before** (`compare`) without inverting them regardless of which side is currently viewed. Clicking **Back to live** or loading a standalone file via **Open recording** clears `timeline`, `compare`, `compareRole`, and `at` together.
- **Offline CLI extraction and ASC export**: inspect the same `.timeline.json` / `.canlog` files from the terminal without gRPC packages (`python -S` safe for `.dbc`/`.json` codecs and ASC export; `.yaml`/`.yml` codecs import PyYAML lazily) using `python -S -m vehicle_sil_control timeline can`, `timeline j1939` (`--pgn`, `--detail <FIRST_SEQ>`, `--codec`), and `timeline export --format asc -o <out.asc> --json` (keep `*.timeline.json` and `*.canlog` paired when moving or sharing; binary `.canlog` and `--codec` lazily load `vehicle_sil_can_log_c`, bundled in prebuilt `tools` or built standalone from source; see "[CLI](control-api.md#cli)", "[CAN / J1939 and signal-decode capability matrix (4 data sources)](control-api.md#can--j1939-and-signal-decode-capability-matrix-4-data-sources)", and "[Runtime signal decoding](j1939-codec.md#runtime-signal-decoding-yaml-dbc-python-sdk-and-gui-rest-api)").

### External SIL Kit registry attach (`External attach`)

- Click **External attach** to connect passively to a locally running external SIL Kit registry without starting a managed run: enter a loopback `Registry URI` (`silkit://<loopback-host>:<port>`, or loopback shorthand `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, or `:<port>`), one or more `Networks` (up to 32), and an optional `Participant name`, then click **Connect** (`POST api/can-monitor`; **Disconnect** calls `POST api/can-monitor/stop`). Requires launcher feature `can-monitor` (see "[Passive external CAN monitoring (`vehicle_sil_launch monitor`)](simulation-run.md#passive-external-can-monitoring-vehicle_sil_launch-monitor)").
- **Mutual exclusion with managed runs**: an external monitor and a managed simulation run cannot be active at the same time on the same GUI server (`409 already-running`). Stop the running simulation before attaching an external monitor. When an external monitor blocks starting a managed run (`can-monitor-active`), the Run screen and top control bar offer a one-click **Disconnect external monitor & Start** action that disconnects the monitor and starts the run in sequence. External monitor sessions do not query `/api/runs/<run_id>/can/*` and do not display managed-run fault banners.
- **Untimed frames**: frames from external asynchronous senders without virtual timestamps appear with `Time: —` alongside an explicit untimed provenance notice.

### Visibility states, drops, and bounded limits

- **Distinct visibility states**: `/can` separates `unattached` (no run or monitor attached), `not-recording` (with reason: `not-requested`, `no-can-networks`, or `unsupported`), `waiting` (recording active, awaiting first frame), `recording`, and `ended` (plus external monitor states `Connecting`, `Monitoring external`, `Connection failed`, `Disconnected`; and replay states `not-recorded`, `empty`, `recorded`, or load error) so an empty table is never confused with zero bus traffic.
- **Drop breakdown, recording eviction vs display window, and filtered counts**: the status bar and warning banner break down dropped frames into `queue` (launcher capture ring overflow), `stream` (launcher slow-reader coalescing), `untimed` (pre-step untimed frames rejected on managed runs), `buffer` (GUI server ring eviction), and `client` (slow WebSocket backlog skip; replay shows recording `limit` and `untimed`), alongside filtered match counts (`X of Y`). `/can` explicitly distinguishes permanent recording-ring eviction (`retention.dropped_frames > 0` at `can_max_bytes`) from frames that merely scrolled past the 4,000-frame live WebSocket display window while remaining retained in the recording ring for scrollback and **Latest Values**, and reports unique-ID `max_keys` overflow as the count of skipped frames from untracked IDs while tracked IDs continue updating.
- **Bounded memory**: every buffer is bounded to prevent unbounded growth — GUI server live-tail ring (`4,000` frames total, `4,000` per network, `2 MiB`, `512` frames per WebSocket batch, `4,096` per-client backlog cap; full managed-run history up to `can_max_bytes`, default `64 MiB`, stays in C++ `CanRingLog` and `.canlog`), browser client sliding window (`4,000` frames), incremental Latest Values table (`4,096` distinct `(network, extended, id)` keys), and DOM render window (`300` newest matching rows by default, expandable in `+500` increments with **Show earlier** or server-backed scrollback on managed runs).

## The Variables screen and widgets

The **Variables** screen (in the navigation) lays out the variables of the current run as widgets.

| Situation | Layout |
|---|---|
| A dashboard file exists next to the configuration file | As the file says (see "[Dashboard files](#dashboard-files)"). |
| No dashboard file | Variables grouped by ECU, each with its default widget (the automatic dashboard). |
| No run, or variables cannot be read and written | The screen shows the reason (a launcher without a Control Server, a GUI server without gRPC, cannot connect). |

- The configuration file is the one of the current run or the last run. Without a run, it is the one given at startup.
- The toolbar at the top provides ECU selector pills (**All** or one participant ECU, ordered by the simulation configuration's participant declaration order with unlisted connected peers appended in connection order), **Filter by name** (shows variables matching every space-separated word), and the **Standard** / **Workbench** view toggle. Both views use the same variable count basis (including `ecu.connected` and per-bus gates).
- While a run started paused waits before the first step, you can still write from widgets (parameters included; applied in the step at time 0; resume on the Run screen).
- **Pre-run Step-0 parameter staging**: before starting a run, writable `role: parameter` variables can be edited directly on `/variables` (both **Standard** and **Workbench** views). Staged values appear in a summary bar (and as a staged count badge in the top control bar) with per-parameter remove buttons and **Clear all**. `LaunchDraft.stageParameters()` checks known roles for the selected configuration. At launch, the client verifies the new run’s variable catalog and applies the parameters at Step 0 (`t = 0`) before the first step.

### Standard and Workbench views

The standard `vehicle-sil-gui` screen includes two built-in layouts on `/variables`, switched from the **Standard** / **Workbench** toggle at the top right (saved in browser `localStorage` under `vehicle-sil-variables-view-mode`; defaults to **Standard**).

| View | Best for | Controls and layout |
|---|---|---|
| **Standard** | Focused dashboards, charts, and custom panels | Lays out widgets according to the dashboard file (`<name>.dashboard.yaml` or `paths.dashboard` in `vehicle-sil.yaml`) or the automatic per-ECU dashboard, with monitoring variables in collapsed **<ECU> monitoring** sections and support for custom panels. |
| **Workbench** | Monitoring and editing large numbers of ECU I/O variables at once | High-density multi-column grid grouped by ECU. Each row displays a compact direction/kind badge (`DI`, `DO`, `AI`, `AO`, `IN`, `OUT`), variable name, current value or inline control (switch, slider/number input, enum choice), pin button, and write status, with `ecu.connected` in the ECU header and compact **Per-bus directional gates** directly below it. |

- **Display density (`S` / `M` / `L`)**: in **Workbench** view, the density selector adjusts column width, row spacing, font size, and inline slider/bar width (`M` by default; saved in `localStorage` under `vehicle-sil-variables-density`).
- **Workbench filter chips and `Monitoring variables` toggle**: narrow the dense grid by **All**, **Inputs**, **Outputs**, **★ Pinned** (variables pinned with the star button; saved in `localStorage` under `vehicle-sil-variables-pins`), or **Changed** (variables whose observed value differs from their initial value in the current run), each with a live count. Built-in monitoring variables (`peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`) start collapsed in **Workbench** view (matching **Standard** view) and can be expanded or collapsed with the dedicated **Monitoring variables** toggle chip (or revealed automatically when searching by name).
- **Name search**: in **Workbench** view, **Filter by name** matches ECU name, variable name, description, badge (`DI`, `DO`, `AI`, `AO`, `IN`, `OUT`), `ecu.connected`, and per-bus gates (`ecu.bus.<net>.{connected,tx,rx}`).

### Monitoring variables

Variables that the ECU did not declare are grouped, per ECU, in a collapsed section after the application's variables (**<ECU> monitoring**) in **Standard** view, and collapsed behind the **Monitoring variables** toggle chip in **Workbench** view. These are the variables vehicle-sil adds, and the monitoring variables that the ECU executable adds itself (`peer.` ones such as `peer.steps`, `j1939.<network>.` for J1939 statistics, and multibus frame counters `can.<network>.`, `lin.<network>.`, `eth.<network>.`; see "Peer monitoring" under "Control Agent" in [internals/control.md](internals/control.md#peer-monitoring)).

- While collapsed, the section creates no widgets and receives no values.
- The name filter also searches collapsed sections, and opens them to show matching widgets.
- One place decides what counts as monitoring: `isMonitoring` in `dashboard-spec.ts`. For variables in the run's check result (`participants[].variables[].builtin` of `check --json`), that decides. For variables not there (monitoring variables added during the run), and with older launchers that do not write `builtin`, the name prefix decides (`ecu.`, `peer.`, `j1939.`).

### Bus connection (`ecu.connected`)

The input `ecu.connected`, which every ECU has, becomes the **Connect to the bus** switch in the ECU's heading (the name screen readers read is **Connect <ECU> to the bus**). While it is false, the ECU is disconnected from all its buses and its steps keep running (see "Disconnecting from the bus (`ecu.connected`)" under "The `Ecu` class" in [internals/execution.md](internals/execution.md#disconnecting-from-the-bus-ecuconnected)).

- While disconnected, a line runs beside the section, and a symbol (⚠) and text appear beside the switch.
- In a dashboard file, the switch goes in the heading of a section laid out with `auto:` (one per section; the switch of a second ECU in it appears as a switch widget).
- With `variable: Engine.ecu.connected`, you can place it as a switch widget like any other variable.

### Per-bus directional gates (`ecu.bus.<net>.{connected,tx,rx}`)

Both the **Standard** dashboard view (`dashboard-spec.ts` / `dashboard-view.ts`) and the **Workbench** view (`workbench-model.ts` / `dense-workbench-view.ts`) group boolean `ecu.bus.<net>.{connected,tx,rx}` variables into structured per-bus gate controls (`<app-bus-gates>`) directly under each ECU section instead of placing them in collapsed monitoring sections, while keeping `ecu.connected` in the section header. Search queries such as `ecu.bus`, `<net>`, `rx`, and `tx` keep matching those ECU sections and bus gates.

- **Atomic per-bus mode switching and bus-kind badges**: each bus row resolves its `<network>` against the active configuration's network kinds to display an explicit **`CAN` / `LIN` / `ETH`** bus-kind badge (omitted when unknown), renders 4 mutually exclusive mode buttons (**Connect**, **Cut RX only**, **Cut TX only**, **Disconnect both**), a status badge (**Connected**, **RX cut (TX active)**, **TX cut**, **TX and RX cut**, or **ECU disconnected**), and effective `TX`/`RX` indicators. Selecting a mode dispatches one atomic batched `POST /api/write` (`client.variables.enqueue`) for `connected`, `tx`, and `rx` together so transitions have no intermediate 1-step glitches.
- **RX-only TX-buffer protection**: when testing receive timeouts, choose **Cut RX only** (`connected: true, tx: true, rx: false`) so `TX` stays active and sender `TxConfirmation` mailboxes do not stall.
- **Three status categories (do not confuse UI labels with `BusGateMode`)**:
  1. **Normal 4 modes (`BusGateMode`)**: `'connected'`, `'rx-cut'`, `'tx-cut'`, and `'disconnected'` (plus `'unknown'` before readings arrive).
  2. **Parent `ecu.connected = false` override (`state.overriddenByEcu === true`)**: when the ECU-wide `ecu.connected` switch is `false`, all per-bus gates are overridden (effective TX and RX are both cut), and the standard Angular GUI shows status label **`ecu-disconnected`** (**ECU disconnected**) with an override warning rather than a misleading "Connected" status. The underlying per-bus `state.mode` setting is preserved (`'ecu-disconnected'` is a UI status label, not a `BusGateMode` value).
  3. **ECU Control disconnect (`block === 'peer-disconnected'`)**: when the ECU is disconnected from the Control Server, the row shows status **`peer-disconnected`** and disables writes—distinct from `state.overriddenByEcu`.
- Pending and displayed write states reset cleanly on run stop, `run_id` change, or disconnect.

### Widget kinds

| Widget | Kind (`WidgetKind`) | Details |
|---|---|---|
| Value display | `value` | The last value and its unit. Enums show the item name; bools show **On** or **Off** |
| Number input | `number` | A writable number. Enter a value and press Enter or click **Write**. Integers and ranges are checked before sending; if the value does not fit, it is not sent and the reason appears |
| Slider | `slider` | A writable number with a set range (`min` and `max`). It does not write while you drag; it writes when you release it (with the keyboard, on each key press). It cannot be moved for a variable without a range, or while there is no value yet (before the first step, for example) |
| Switch | `switch` | A writable bool. Writes as soon as you click it |
| Lamp | `lamp` | A read-only bool. Shows whether it is lit by fill and text (**On**, **Off**) as well as color |
| Choice | `select` | A writable enum. Writes only when you open the list and select an item (arrow keys or typing on the closed list do not write) |
| Chart | `graph` | A number over time (the horizontal axis is the virtual time of the step in which the value was read). Also shows the last value and its unit. The client library keeps the history; the chart draws the last 600 points (configurable via `options.points`) and automatically retains history for up to 32 recently viewed signals per run across route switches, filters, and scrolling |

### Default widgets

One function (`defaultWidget` in `gui/web/src/app/widgets/dashboard-spec.ts`) picks the widget from the variable's type, range, enum items, and whether it is writable (`writable`: `role` is `input` or `parameter`).

| Type | Writable | Read-only |
|---|---|---|
| `bool` | Switch | Lamp |
| `enum` (with items) | Choice | Value display (item name) |
| `integer`, `real` (with `min` and `max`, and `min` < `max`) | Slider | Chart |
| `integer`, `real` (no range, or only one end) | Number input | Chart |
| Unknown type, `enum` without items | Value display | Value display |

A `parameter` gets a writing widget, but it can be written only before the first step; after that, the widget shows the reason and stops accepting input.

### Behavior common to all widgets

**Value condition**: below the value, text says which time the value belongs to (with a symbol, not only color).

| Condition | What it shows |
|---|---|
| Running | The time of the step in which the value was read |
| Paused | **Value at … s (paused)** (a value whose `paused` is true in the library) |
| No value yet | **No value yet** |
| A variable the current run does not have | **Not a variable of this run** |
| The connection between the screen and the server dropped, the server is reconnecting to the launcher, the ECU is disconnected, or reading values keeps failing | The value stays, marked **Stale value** with the reason |
| The run ended | **Last value of the ended run** |

When reading values keeps failing (the Control Server does not answer before its deadline, for example), the server's variable state stays `ready` and `reason` holds the reason. The Variables screen then also shows that reason at the top, as the server words it (not localized).

**Write status**: shown in this order.

| Status | Meaning |
|---|---|
| Sent | Waiting for the server's response. |
| Accepted | Waiting for the ECU to apply it in a step (while paused, it waits here). |
| Applied | Shows the time of that step. |
| Failed | Depending on the `kind` of the library's `WriteError` (the server refused it, it was not applied, no answer came (unknown whether it was applied), the connection was closed), the widget announces it through an `alert` for screen readers and shows the read value again. |

**A write that got no answer is not resent automatically** (to avoid writing twice; check the value, then write again).

**When writing is not possible**: in these cases, the controls are disabled and the reason is shown: a read-only variable, no run, the variable feature unavailable, the run ended, the connection between the screen and the server dropped, the ECU not connected, a parameter after the first step.

**Writes do not pile up**:

- If the next value comes while the server has not yet received the previous write (a dragged slider or repeated keys), it is kept instead of sent; once the previous write is received, only the last value is sent.
- Before sending, the widget checks again that the run is the same and the variable is still writable; if not, it does not send and says so.
- The status shown is that of the last action (the last write sent, or an input refused before sending).
- An input refused before sending (not a number, out of range) does not affect the write being sent or the writes waiting for results.
- The display of the sent value disappears when the last write sent completes, whatever the status display shows.

**One write state per variable, per run**:

- The write state belongs to the variable, not the widget. Placing the same variable in 2 widgets does not send twice, and in-flight and failure notices survive when filtering recreates the widgets.
- When the run changes, the previous run's state and sent value disappear.
- A write is sent to the run current at that moment (`run_id` of `api/write`). If the run changes before the write reaches the server, it is not written to the next run.

**A variable the ECU does not use now**: when an ECU reports that it does not use a variable (for example because of its configuration), the widget's frame gets `data-availability="inactive"`, its value and controls are dimmed, and its heading says so (a small mark whose title is "Not used by this ECU now"; screen readers also hear it with the control's description). This is information only: the controls stay enabled and a write is sent as for any other variable, and values keep arriving. A variable whose availability is not known yet is shown as usual.

**Keeping the load down**: widgets watch values only while they are visible on the screen (and a little beyond). Even with hundreds of variables laid out, only the visible widgets receive values. The Variables screen also creates a widget only when it first comes within about one screen height of the visible area; until then, a frame with the variable's name stands in its place, so finding the name in the page still works.

**Automatic waveform history retention (LRU 32)**: displayed `graph` widgets automatically retain up to 32 recently viewed signals per run in LRU (least-recently-used) order so waveforms—including ECU stop/restart continuity gaps and custom `options.points` lengths—survive switching to **Run** (`/`), switching between **Standard** and **Workbench** views, name or ECU pill filtering, and scrolling off-screen in large (>64-variable) catalogs. Displaying a 33rd distinct signal removes the least recently viewed signal from background retention. The client releases its history buffer when the last watch requesting a positive history length closes. When both the dashboard item count and the catalog variable count are at most 64, mounted charts remain subscribed even off-screen. Another chart or a watch of all variables can also keep the history alive. When at least one signal is retained for the current run, the `/variables` toolbar shows **Retained: N/32** (with a tooltip describing the automatic LRU eviction rule) and a **Clear history** button. **Clear history** removes all background retention watches. Charts and other active watches can continue to retain their history. Retention clears automatically on Run switch or Reset, remains available while inspecting the same ended run, and stays hidden/inactive when idle or viewing a different configuration file.

**Operation**: everything can be operated with the keyboard. For screen readers, a widget is a group named after the variable, and its controls are also named after the variable (a slider reads its value with the unit). Values that change quickly do not get `aria-live`. Widgets are laid out at their own width and work at any window width from 360 px up to full screen.

### Dashboard data

The screen receives "which variable, with which widget, where" as one plain object (`DashboardSpec`) and draws it (`DashboardView`).

| Function that builds it | From |
|---|---|
| `autoDashboard` | The variable list (the automatic dashboard) |
| `fileDashboard` | The dashboard file shape checked by the server, and the variable list |

Besides widgets, a section can hold custom panels (`{ panel, label, options, variables }`). `title` is the title shown at the top of the screen; `modules` are the URLs of the modules that define the panels.

```ts
const spec: DashboardSpec = {
  sections: [
    {
      title: 'Engine',
      items: [
        { peer: 'Engine', name: 'engine.throttle', widget: 'slider', options: { step: 5 } },
        { peer: 'Engine', name: 'engine.speed', widget: 'graph', label: 'Engine speed' },
      ],
    },
    { title: 'Engine monitoring', collapsed: true, items: [{ peer: 'Engine', name: 'peer.steps', widget: 'graph' }] },
  ],
};
```

Placement follows the order of the sections (`sections`) and of the widgets in each section (`items`). The arrangement (number of columns) follows the screen width. Without `label`, the widget shows the variable name. A section with `collapsed: true` starts collapsed.

Settings per widget go in `options` (a plain object). Each widget accepts its own fields (`WIDGET_OPTIONS`).

| Widget | Settings |
|---|---|
| Slider | `step`: the increment (a positive number; if omitted, the declared increment, otherwise 1 for integers and 1/100 of the range for reals) |
| Chart | `points`: the number of points recorded and drawn (an integer of 2 or more; default 600) |

Before drawing, the screen checks that the widget kind fits the variable (`checkItem`; all at once, `checkDashboard`). If it does not fit, the screen shows the reason and the fix in that place and draws the other widgets.

| Widget | Variables it can show |
|---|---|
| Value display | Any |
| Lamp | `bool` |
| Chart | `integer`, `real`, `bool` |
| Switch | Writable `bool` |
| Choice | Writable `enum` (with items) |
| Slider | Writable `integer`, `real` (with a range) |
| Number input | Writable `integer`, `real` |

Unknown widget kinds, settings a widget does not know, and settings with values that do not fit also show in their place. For a variable the current run does not have, the widget shows **Not a variable of this run** without checking.

### Add a widget

The widgets are in `gui/web/src/app/widgets/`, and all of them use only the library's public API and the Angular wrapper. The value condition, whether the variable can be written, and write handling (the non-visual parts of "Behavior common to all widgets" above) are in the library's `client.variables.bind`. `bindVariable` (`variable-binding.ts`) only turns that into signals, tells it whether the widget is visible (IntersectionObserver), and turns values into screen text. You can build your own widgets the same way.

1. Create the component (`ChangeDetectionStrategy.OnPush`) with the inputs `ref` (`VariableRef`), `label` and `options` (settings).
2. Call `bindVariable(this.ref)` in a field initializer (`variable-binding.ts`).
3. Wrap the template in `<app-variable-frame [variable]="variable" [label]="label()" [writable]="true">` (`variable-frame.ts`; shows the name, role, value condition, write status, and why it cannot be written). Give the controls `[attr.aria-labelledby]="variable.id + '-name'"`.
4. Add it to `WidgetKind` in `dashboard-spec.ts` and to `WIDGETS` in `widgets.ts` (so dashboard data can use it). To make it a default, also change `defaultWidget` and the table above.

The `VariableBinding` that `bindVariable` returns holds the following as signals (their contents are the fields of the library's `BoundVariable`).

| Signal | Contents |
|---|---|
| `info` | The variable definition |
| `reading` | The last value |
| `condition` | The value condition |
| `block`, `launcherReason` | Why it cannot be written (`launcherReason`: the launcher's code and sentence when `block` is `launcher`) |
| `write(value)`, `writeStatus`, `pending` | Writing, and its status |

- Values are watched only while the widget is visible.
- For a history, use `bindVariable(this.ref, { history: 600 })`.
- One component may call `bindVariable` any number of times (a widget that draws 2 variables, for example).
- A widget that needs a range uses `bindVariable(this.ref, { needsRange: true })`; one that moves from the current value uses `needsValue: true`. While the condition is not met, `block` holds the reason (`no-range`, `no-value`).
- The value display (`value-widget.ts`) is the smallest model; for a writing widget, the switch (`switch-widget.ts`) is the model.

## Time control wrapper

The time state and commands live in one service for the whole app (built on the client library's `TimeControl`). Components only read its signals and keep no time state of their own (every component sees the same state).

`ServerInfo` (`gui/web/src/app/core/session/server-info.ts`):

| Member | Contents |
|---|---|
| `app` | The response of `GET api/app` |
| `limits` | The speed range and the step limit |

`SimulationTime` (`gui/web/src/app/core/session/simulation-time.ts`):

| Signal | Contents |
|---|---|
| `time` | The last `time` event (`null` if none yet) |
| `simMs`, `actualSpeed` | Virtual time and the actual speed: `sim_ms` and `actual_speed` of `clock` of the library's `connect()` (while paused: the time the launcher's `state` says it is paused at, and `null`) |
| `speed`, `paused` | The speed set and whether the run is paused: `speed` and `paused` of the launcher's last `state` event (`null` before the first one, and when the launcher is not running) |
| `paced` | Whether the speed is numeric (whether lateness is counted) |
| `lateness`, `behind` | The lateness figures, and whether the run fell behind real time (a step was later than the tolerance) |
| `lastCommand` | The last `command` event (`name`, `accepted`, `message`, `ms`, `atMs`) |
| `beforeStart` | Whether the run is held before the first step, waiting for resume or step (`holding` of the launcher's `state`) |
| `controls` | For each operation, whether it may be used now, why not, and its range (`controls` of the library's `connect()`) |
| `waiting` | Whether a command was sent and its answer has not been seen yet |
| `failure` | When the last operation of the app was a time command: that command and `problem` of the library's `status` (`null` when there is no problem, and when the last operation was a start or a stop) |

- The fields of `time` are `simMs`, `actualSpeed`, `lateSteps`, `maxLateMs`, `slippedMs` and `lateMs`.
- The screen does not work out whether a control may be used: `controls` puts together what the launcher says it accepts (`allowed` of its `state` event), what the GUI server says, and the connection.
- `beforeStart` is true in a run started paused when the launcher has the API for reading and writing variables. Then `time` is still `null`, and `controls.resume` and `controls.step` are `ok`.
- `waiting` clears when the answer arrives, the launcher exits, the run changes, or the server rejects the command. If no answer comes within 5 seconds (`ANSWER_TIMEOUT_MS`), the command fails with the code `no-answer`.
- The library decides when the failure goes (at the next operation, or when `status.run` changes). `failureLine` (`gui/web/src/app/run/labels.ts`) turns it into the sentence of the screen: the screen's own sentence when no answer came, the server's or the launcher's English sentence otherwise. It leaves out what the status bar or the result card says (the connection, a crash, a failed run), and `interrupted` and `not-running` of a time command (another sender's command came first, or the run ended first: not the user's mistake).

The commands are `pause()`, `resume()`, `step(ms)` and `setSpeed(value)`. Each returns a Promise that settles when the command is done (a step: when the run is paused again at its time); a failure appears in `status.problem` (and `failure`) and does not reject the Promise. Check `controls` before sending.

To add a control to the status bar, place an element with the attribute `runStatusActions` inside `<app-run-status>` (it appears after **Start** and **Stop** and before **Force stop**; **Start** and **Stop** do not move).

## Dashboard files

A feature of the sample screens (your own screen does not get it automatically; it can read the file's contents with `client.dashboard(file)` and use them).

Put `<configuration file name without extension>.dashboard.yaml` (for `simulation.yaml`, `simulation.dashboard.yaml`) next to the configuration file—or point `paths.dashboard` in `vehicle-sil.yaml` at a shared dashboard YAML under `--root` (see "[Project configuration (`vehicle-sil.yaml`)](gui.md#project-configuration-vehicle-silyaml)")—and the Variables screen lays out the variables as it says. Write it by hand or have an AI write it. For an example, see [examples/ecu_main/simulation.dashboard.yaml](../examples/ecu_main/simulation.dashboard.yaml).

```yaml
vehicle_sil_dashboard: 2
title: Engine and dashboard            # optional: the title at the top of the screen
panels: [panels/rpm-bar.js]            # optional: custom panel modules
sections:
  - title: Engine
    items:
      - variable: Engine.engine.throttle # <participant>.<variable name>
        widget: slider                   # optional: the default widget if omitted
        label: Throttle                  # optional: the variable name if omitted
        options: { step: 5 }             # optional: settings of the widget
      - panel: rpm-bar                   # custom panel (the custom element's name)
        variables: [Engine.engine.speed]
        options: { max: 4000 }
      - auto: Engine                     # the remaining variables of Engine
  - title: Dashboard
    collapsed: true                      # optional: start collapsed
    items:
      - auto: Dashboard
```

| Key | Details |
|---|---|
| `vehicle_sil_dashboard` | The format version. Always integer `2` |
| `title` | The title shown at the top of the screen (optional) |
| `panels` | Modules that define custom panels: `.js` / `.mjs` in `panels/` next to the file (optional; up to 16) |
| `sections` | The list of sections. A section has `title`, `items`, and optional `collapsed` and `span` (`normal` / `wide` / `full`; default `normal`, inherited by items in the section unless overridden) |
| `variable` of `items` | Shows a variable in a widget. The value is `<participant>.<variable name>` |
| `panel` of `items` | Places a custom panel (see "[Custom panels](#custom-panels)") |
| `auto` of `items` | Lays out, in that place and with default widgets, the variables of that participant that are not written elsewhere in the file |

Each item has exactly one of `variable`, `panel` and `auto`. Unknown keys, values of the wrong type, and a second occurrence of the same key are errors.

| Item | Keys allowed with it |
|---|---|
| `variable` | `widget` (a kind from "[Widget kinds](#widget-kinds)"; the default widget if omitted), `label`, `span` (`normal` = 1 column, `wide` = 2 columns clamped safely to 1 column on narrow viewports such as 360 px, `full` = full row `1 / -1`), `options` (the settings in "[Dashboard data](#dashboard-data)") |
| `panel` | `label`, `span` (`normal` / `wide` / `full`), `variables` (a list of `<participant>.<variable name>`), `options` (defined by the panel) |
| `auto` | None |

- In `<participant>.<variable name>`, everything up to the first `.` is the participant name (the same notation as in scenarios).
- "Elsewhere in the file" for `auto` means `variable` items and the `variables` of panels. The key saves you from listing every variable. Monitoring variables go in a collapsed section after that section. For a participant the current run does not have, the reason appears in that place.
- **Errors**: when the GUI server reads the file, it returns YAML errors and shape errors with the file's line and column, the location in the data, and how to fix them. The screen shows the list of errors and lays out the variables automatically.
- **Checking against the variables**: the screen checks whether each variable exists and whether its widget fits, against the current variable list, and shows the reason in the place of a widget that does not fit (the rest is drawn). A variable the current run does not have shows **Not a variable of this run**. Even before a run starts, you can see the widgets laid out as the file says.
- **Reloading**: the screen reads the file again whenever the run changes. To see a change to the dashboard YAML at once, click **Reload** on the screen. After editing a custom panel module that registers via `definePanel` (`@vehicle-sil/gui-client/panel` or `/vsil/vehicle-sil-gui-panel.mjs`), click the **`↻`** hot-reload button in the panel's header to re-import the module (`?v=<n>`) and remount the panel without reloading the entire page.
- **Editor completion**: the canonical JSON Schema in this repository is [gui/protocol/dashboard.schema.json](../gui/protocol/dashboard.schema.json); distribution templates, `get_tools.py` user workspaces, and `vehicle_sil_launch init --kind dashboard` place or reference it at `schema/dashboard.schema.json`. In an editor that uses the YAML language server, write `# yaml-language-server: $schema=schema/dashboard.schema.json` (or the relative path to that file) at the top of the file to get completion and validation.
- **Limits and YAML rules**: follows the unified YAML 1.2 Core input contract ([yaml-input-contract.md](yaml-input-contract.md); `vehicle_sil_dashboard` must be integer `2`—`2.0` is rejected, and legacy `1` prompts `python3 -m vehicle_sil_control migrate-check`). `collapsed` requires a boolean (`on` or `null` is a type error); inside free-form `items[].options`, nested `null` values are preserved as JSON `null` and integer values must lie within the JavaScript safe integer range `±(2^53 - 1)` (pass wider identifiers as strings). Limits: 256 KiB, 16 levels of nesting, 50000 values, 200 sections, 2000 items in total (use `auto` when you have more), 1024 characters per value; aliases (`&name`, `*name`), merge (`<<`), explicit tags (`!!python/...`, etc.), and a second document (`---`) are not allowed.
- **Saving**: you cannot rearrange widgets on the screen and save the layout (edit the file instead).
- The server API is `GET api/dashboard?file=<configuration file>` (see "Dashboard files" in [gui/protocol/README.md](../gui/protocol/README.md#dashboard-files)); in the library, `client.dashboard(file)`.
- **Checking in CI**: `GET api/dashboard` answers 200 with `found` (whether the file exists), `path` (its name under the root) and `errors` (the YAML and shape errors, each with `line`, `column`, `at` and `message`), so a job can check a dashboard file without a browser. Like every API request, it needs `Authorization: Bearer <token>`, the token after `#token=` in the URL that the server printed (not with `--no-auth`). It does not check the variables against a run (the screen does that). For example, with the server started by `vehicle-sil-gui --no-browser --json simulation.yaml > gui.json &`:

  ```sh
  URL=$(python3 -c 'import json; print(json.loads(open("gui.json").readline())["url"])')
  BASE="${URL%%/#*}"
  (umask 077; printf 'Authorization: Bearer %s\n' "${URL##*#token=}" > token.header)
  curl -sf -H @token.header "$BASE/api/dashboard?file=simulation.yaml" | python3 -c '
  import json, sys
  r = json.load(sys.stdin)
  for e in r["errors"]:
      print(r["path"], e["line"], e["column"], e["message"], sep=":")
  sys.exit(0 if r["found"] and not r["errors"] else 1)'
  ```

  The last command exits with 1 when the file is missing or has errors, and prints each error as `<file>:<line>:<column>:<message>`. A `GET` needs no `Origin`. Wait until `gui.json` has its line before you read it, and stop the server afterwards with SIGTERM (see "[Start script in the prebuilt tools](gui.md#start-script-in-the-prebuilt-tools)").

## Custom panels

A feature of the sample screens (used from dashboard files).

You can place widgets that you wrote yourself on the dashboard. A panel is an ES module that defines a custom element. Put it in `panels/` next to the configuration file and list it under `panels:` in the dashboard file (only listed modules are loaded). For a working example using `definePanel`, see [examples/ecu_main/panels/rpm-bar.js](../examples/ecu_main/panels/rpm-bar.js) (zero-build JavaScript showing engine speed as a bar).

The screen loads all the modules in `panels:`, then creates an element with the name in `panel:`, sets the following properties, and inserts it into the page (they are usable in `connectedCallback`).

| Property | Contents |
|---|---|
| `front` | The client library's high-level `Front` (`status`, `clock`, `controls`, `variable()`, `timeline()`, etc.; [gui/client/README.md](../gui/client/README.md)) |
| `client` | The client library's low-level `GuiClient` ([docs/gui-client-low-level.md](gui-client-low-level.md)) |
| `options` | The item's `options` (a plain object) |
| `variables` | The item's `variables` (`[{peer, name}]`) |

- **Hot-reload-safe registration (`definePanel` / `mountPanel`) and `↻` button**: register custom panels with `definePanel(tag, impl)` from `@vehicle-sil/gui-client/panel` (or `/vsil/vehicle-sil-gui-panel.mjs`; standalone type definitions are served at `/vsil/panel.d.ts`). Clicking the **`↻`** button in a panel's header re-imports its module(s) from the same origin with a cache-busting query (`/panels/<key>/<path>?v=<n>`, preserving CSP `script-src 'self'`), tears down the old instance, and mounts the updated panel. `definePanel` also passes enriched `PanelVariableHandle` handles (`get()` snapshot with `enum_label`, `display_enum_label`, `items`, `write_phase`, `can_write`, `problem`; plus `writeLatest()`, `enqueue()`, `write()`, and `bindRange()`). If a legacy panel uses raw `customElements.define(tag, ...)` and throws `NotSupportedError` on reload, the panel frame catches it cleanly without breaking sibling widgets and shows an actionable message recommending `definePanel`.
- **Safe DOM handling with `styles` and minimal working example**: when you pass `styles` to `definePanel` / `mountPanel`, the SDK prepends `<style data-vsil-panel-style>` into `ctx.host`. Always append a dedicated container (`ctx.host.append(root)`) and update children inside `root` (`root.replaceChildren(...)`) instead of calling `ctx.host.replaceChildren(...)`, which would wipe the injected stylesheet. Bind DOM event listeners with `{ signal: ctx.signal }` and subscribe through `PanelVariableHandle` so hot-reloading never duplicates listeners, subscriptions, or writes:

  ```js
  /**
   * @typedef {import('/vsil/panel.d.ts').PanelContext<{ step?: number }>} StepPanelContext
   * @typedef {import('/vsil/panel.d.ts').PanelVariableSnapshot} PanelVariableSnapshot
   */
  import { definePanel } from '/vsil/vehicle-sil-gui-panel.mjs';

  definePanel('step-panel', {
    styles: 'step-panel .body { display: flex; gap: 0.5rem; align-items: center; }',
    /** @param {StepPanelContext} ctx */
    mount(ctx) {
      const handle = ctx.variable(0);
      const root = document.createElement('div');
      root.className = 'body';
      ctx.host.append(root); // Keep <style data-vsil-panel-style> intact on ctx.host.
      if (!handle) {
        root.textContent = 'No variable bound';
        return;
      }
      const valueEl = document.createElement('output');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '+10';
      root.replaceChildren(valueEl, button);

      /** @param {PanelVariableSnapshot} snap */
      const render = (snap) => {
        // snap.view.availability is narrowed to 'unknown' | 'active' | 'inactive'.
        root.dataset.availability = snap.view.availability;
        valueEl.textContent = snap.text ? `${snap.text} ${snap.unit}`.trim() : '—';
        button.disabled = !snap.can_write || snap.writing;
      };
      render(handle.get());
      handle.subscribe(render, { periodMs: 100 }); // Auto-cleaned on unmount/reload.
      button.addEventListener(
        'click',
        () => {
          const next = (typeof handle.value === 'number' ? handle.value : 0) + (ctx.options.step ?? 10);
          void handle.write(next).catch(() => undefined);
        },
        { signal: ctx.signal },
      );
    },
  });
  ```

- TypeScript custom panels can import `type { DashboardPanelProps, PanelVariableHandle } from '@vehicle-sil/gui-client/panel'`. Zero-build JavaScript panels can run local `tsc --noEmit --checkJs` against `/vsil/panel.d.ts` by mapping both `/vsil/panel.d.ts` and `/vsil/vehicle-sil-gui-panel.mjs` to `./tools/current/client/panel.d.ts` in `tsconfig.json` (see the ready-to-use `tsconfig.json` example at the top of `panel.d.ts`).
- The panel can also use `front` (for example `front.variable(ref)`) or `client` (`client.variables.watch(...)`, `client.variables.write(...)`) directly without importing anything.
- When using `definePanel` / `mountPanel`, `PanelVariableHandle.subscribe()` and `ctx.signal` are cleaned up automatically when the element leaves the page or reloads; raw custom elements using `client.variables.watch(...)` directly must `close()` the watch in `disconnectedCallback`.
- If a module cannot be loaded, no element named in `panel:` is defined, or the element cannot be created, the reason appears in that place (the other widgets are drawn).
- If a panel of the same name from another configuration file was loaded earlier, this file's module fails to define it, and the earlier definition is used. A notice appears in that place in that case too (reload the page to draw it with this file's modules).
- Errors inside a panel appear in the console of the browser's developer tools.
- A module can be up to 1 MiB. It can import other modules with relative paths.
- The GUI server serves only `.js` / `.mjs` in directories named `panels` under the root (in any location, except where `panels` or a directory above it is a symbolic link).

**Trust**: a panel gets the same trust as any code that you put on your own computer.

- A panel runs in the same page as the screen, with a client that holds the token, and can do everything the GUI can: start a run (run the commands in configuration files in the root), stop it, control time, write variables.
- Opening the Variables screen is enough to load panels, so do not make an untrusted repository the root (see "[Security](gui.md#security)").
- The names of the loaded modules appear in the line "Laid out from the dashboard file …" on the Variables screen.
- The GUI server serves only `.js` / `.mjs` in directories named `panels` under `--root` (it does not serve `..`, links that point out of `panels`, a `panels` that is a link, names that start with `.`, or other extensions).
- Panels are served from the same origin, so the CSP (`script-src 'self'`) stays as it is, and inline scripts and `eval` cannot be used.

**How panels are served**: a browser cannot add an `Authorization` header to a module import, so the module URL (`panels/<key>/...`) carries `<key>`, a random value created at each start. `<key>` is a different value from the token and appears only in the response of `api/dashboard`, which needs the token. Someone who learns it can read panel modules only (not use the API).


## See also

| Document | Contents |
|---|---|
| [gui.md](gui.md) | Starting and configuring the GUI server, CLI arguments, security, time control, scenarios, and ECU variables |
| [gui-custom-screen.md](gui-custom-screen.md) | Building your own screen (`--web`), served files, CSP, token, `--time-policy` reason codes, and screen rules |
| [Build your own screen for the browser GUI](howto/gui-screen.md) | How to build a screen that shows one variable, starting from the screen template |
| [gui/web/README.md](../gui/web/README.md) | Developing the sample screens |
| [gui/protocol/README.md](../gui/protocol/README.md) | The server's HTTP and WebSocket API |
| [timeline.md](timeline.md) | Recording runs on a timeline (`--timeline`) and file format |
| [control-api.md](control-api.md) | ECU variables and the Control API |
| [scenario.md](scenario.md) | How to write scenario files |
