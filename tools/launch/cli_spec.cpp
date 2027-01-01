// SPDX-License-Identifier: MIT
#include "cli_spec.hpp"

#include "vehicle_sil/launch/events.hpp"

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdlib>

namespace vehicle_sil::launch_cli {

namespace {

constexpr const char* kTopLevelHelp =
    "Usage: vehicle_sil_launch <command> [options]\n"
    "       vehicle_sil_launch --help | -h | --version [--json]\n"
    "\n"
    "Commands:\n"
    "  check <file>        Check <file> (YAML or JSON) against each executable's --describe output\n"
    "  init [<path>]       Generate a starter YAML 1.2 file (simulation, scenario, template, codec, dashboard, project)\n"
    "  run <config>        Check <config> and run one simulation (single execution)\n"
    "  test <config>       Run scenarios across variants in one batch and print a summary table\n"
    "  serve <file>        Stay running for <file> and execute runs from stdin JSON commands (NDJSON events)\n"
    "  connections <file>  List real-bus targets for each network of <file> on this computer\n"
    "  monitor             Attach passively to an external loopback SIL Kit registry and monitor CAN traffic\n"
    "  can-log <action>    Inspect, query, bucket, summarize, or diff offline .canlog v1 files\n"
    "  version             Print vehicle_sil_launch version (--json: also formats and features)\n"
    "\n"
    "Run 'vehicle_sil_launch <command> --help' for command-specific options and examples.\n"
    "Options must follow <command> (pre-command options are not accepted).\n"
    "\n"
    "Exit codes:\n"
    "  0 passed (run: also stopped by command), 1 error or --strict warning failure,\n"
    "  3 unreadable file or setup error, 4 usage error, 5 run scenario stopped early,\n"
    "  6 serve left unclean (launcher_ends: true), 130 interrupted\n"
    "\n"
    "Docs: docs/simulation-config.md, docs/simulation-check.md, docs/simulation-run.md,\n"
    "      docs/simulation-events.md, docs/scenario.md, docs/control-api.md\n";

#define VEHICLE_SIL_RUN_HELP_HEAD                                                                                     \
    "Usage: vehicle_sil_launch run <config> [options]\n"                                                              \
    "       vehicle_sil_launch run [options] [--] <config>\n"                                                         \
    "\n"                                                                                                              \
    "Check <config>, run one simulation, and stop all participants when done.\n"                                      \
    "Without a scenario or stop time, the simulation runs until you stop it (e.g. Ctrl+C).\n"                         \
    "\n"                                                                                                              \
    "Quick start:\n"                                                                                                  \
    "  vehicle_sil_launch run simulation.yaml --stop-at-ms 1000\n"                                                    \
    "  vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml\n"                              \
    "  vehicle_sil_launch run simulation.yaml --control 8510 --start-paused\n"                                        \
    "  vehicle_sil_launch run simulation.yaml --control 8510 --scenario scenarios/init.yaml --after-scenario pause\n" \
    "  vehicle_sil_launch run simulation.yaml --connect CAN1=can0 --scenario scenarios/brake.yaml --timeline brake.json\n" \
    "  vehicle_sil_launch run simulation.yaml --request bench.json\n"                                                 \
    "\n"                                                                                                              \
    "Common options:\n"                                                                                               \
    "  --stop-at-ms <ms>                   Stop automatically at virtual time <ms>\n"                                 \
    "  --speed <speed>                     Virtual/real speed (e.g. 1, 2) or max (default: max; 1 when connected)\n"  \
    "  --variant <name>                    Select a variant defined in <config>\n"                                    \
    "  --request <file>                    Load run settings from JSON (schema/run-request.schema.json); CLI overrides it\n" \
    "\n"                                                                                                              \
    "  --scenario <file>                   Run scenario YAML/JSON and exit with its verdict\n"                        \
    "  --derived <file>                    Load declarative derived-variable manifest JSON (requires --scenario)\n"      \
    "  --allow-derived-plugin <n>=<path>   Authorize native derived plugin <n> at absolute library <path> (repeatable)\n" \
    "  --case <name>                       Select a named case from the scenario\n"                                   \
    "  --param <name>=<value>              Override scenario parameter ${<name>} (repeatable)\n"                      \
    "  --after-scenario stop|pause         On scenario pass: stop (default) or pause for manual control\n"            \
    "  --timeline <file>                   Write timeline JSON (requires --scenario, --record, --record-events, or --record-can)\n" \
    "  --record <participant>.<variable>   Record extra ECU variable in --timeline (requires --timeline; repeatable)\n" \
    "\n"                                                                                                              \
    "  --control <address>                 Start gRPC Control Server (<port>, <host>:<port>, or unix:<path>)\n"

#define VEHICLE_SIL_RUN_HELP_TAIL                                                                                     \
    "  --start-paused[=true|false]         Pause before virtual time 0 (needs --control or --stdin-commands)\n"       \
    "  --connect <network>=<target>        Connect network to a real bus ('none' undoes --request; repeatable)\n"     \
    "  --connect-virtual <network>=<target> Connect Ethernet to a virtual interface (optional with --connect)\n"  \
    "  --strict[=true|false]               Fail on warnings as well as errors\n"                                      \
    "  --json[=true|false]                 Write the run report as JSON to stdout\n"                                  \
    "  --help, -h                          Show this help\n"                                                          \
    "\n"                                                                                                              \
    "Advanced & host options:\n"                                                                                      \
    "  --disable <name>                    Disable a participant for this run (repeatable)\n"                         \
    "  --enable <name>                     Enable a disabled participant for this run (repeatable)\n"                 \
    "  --manual <name>                     Print <name>'s command and wait for external start (repeatable)\n"         \
    "  --record-after-fail-ms <ms>         Keep recording passively for <ms> virtual ms after scenario failure (requires --timeline)\n" \
    "  --record-events[=true|false]        Record virtual-timestamped ECU events in --timeline (requires --timeline)\n" \
    "  --record-can[=true|false]           Record virtual-timestamped CAN frames in --timeline (requires --timeline)\n" \
    "  --can-max-bytes <bytes>             Byte budget for CAN recording ring buffer (65536..4294967296; default 67108864)\n" \
    "  --time-policy realtime|free         External time policy: realtime (default, disallows pausing and stepping) or free\n"                 \
    "  --log-dir <dir>                     Write per-participant logs to <dir>/<name>.log\n"                          \
    "  --timeout-ms <ms>                   Abort if wall-clock runtime exceeds <ms>\n"                                \
    "  --stdin-commands[=true|false]       Read JSON time/stop/scenario commands on stdin; stop on stdin EOF\n"       \
    "  --allow-scenarios[=true|false]      Prepare run for dynamic run_scenario commands (requires --stdin-commands)\n" \
    "  --external-registry <uri>           Join an external SIL Kit registry (e.g. silkit://127.0.0.1:8500)\n"        \
    "  --control-credentials <file>        Token credentials file for --control\n"                                    \
    "  --control-tls-cert <file>           TLS certificate file for non-loopback --control\n"                         \
    "  --control-tls-key <file>            TLS private key file for non-loopback --control\n"                         \
    "  --control-audit-log <file>          Write --control audit log to <file>\n"                                     \
    "  --control-metrics <file>            Write Control Hub transport metrics JSON to <file>\n"                      \
    "  --describe-timeout-ms <ms>          Timeout per ECU --describe check\n"                                        \
    "  --participant-start-timeout-ms <ms> Timeout waiting for participants to start\n"                               \
    "  --participant-stop-timeout-ms <ms>  Timeout waiting for participants to stop\n"                                \
    "  --                                  End of options (<config> follows, even if it starts with '-')\n"           \
    "\n"                                                                                                              \
    "Exit codes:\n"                                                                                                   \
    "  0 passed/stopped, 1 failed, 3 unreadable/setup error, 4 usage, 5 scenario incomplete, 130 interrupted\n"       \
    "\n"                                                                                                              \
    "Docs: docs/simulation-run.md, docs/simulation-config.md, docs/scenario.md, docs/control-api.md\n"

constexpr const char* kRunHelpWithControl = VEHICLE_SIL_RUN_HELP_HEAD VEHICLE_SIL_RUN_HELP_TAIL;
constexpr const char* kRunHelpWithoutControl =
    VEHICLE_SIL_RUN_HELP_HEAD
    "                                      (only in builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON)\n"
    VEHICLE_SIL_RUN_HELP_TAIL;

#undef VEHICLE_SIL_RUN_HELP_HEAD
#undef VEHICLE_SIL_RUN_HELP_TAIL

constexpr const char* kCheckHelp =
    "Usage: vehicle_sil_launch check [options] [--] <file>\n"
    "       vehicle_sil_launch check <file> [options]\n"
    "\n"
    "Compare the simulation configuration <file> (YAML or JSON) with each executable's --describe output\n"
    "and report participants, networks, errors, warnings, and notes without starting a simulation.\n"
    "\n"
    "Options:\n"
    "  --json[=true|false]                 Write the check report as JSON to stdout\n"
    "  --strict[=true|false]               Fail on warnings as well as errors\n"
    "  --file-only[=true|false]            Check configuration text only (no executables run; adds file_sha256/hot_eligibility)\n"
    "  --scenario-only[=true|false]        Check <file> as a standalone scenario without simulation.yaml (supports --text-from-stdin, --case, --param)\n"
    "  --variant <name>                    Select a variant defined in <file>\n"
    "  --scenario <file>                   Also check scenario <file> against participant variables\n"
    "  --derived <file>                    Also check declarative derived-variable manifest JSON (requires --scenario; loads no library)\n"
    "  --case <name>                       Select a named case from the scenario's cases: (requires --scenario or --scenario-only)\n"
    "  --param <name>=<value>              Override scenario parameter ${<name>} (requires --scenario or --scenario-only; repeatable)\n"
    "  --after-scenario stop|pause         Validate post-scenario behavior: stop (default) or pause\n"
    "  --record <participant>.<variable>   Validate an extra variable to record in a timeline (repeatable)\n"
    "  --record-after-fail-ms <ms>         Validate post-failure tail recording duration (1..600000; requires --scenario)\n"
    "  --record-events[=true|false]        Include opt-in ECU event recording in request validation\n"
    "  --record-can[=true|false]           Include opt-in CAN frame recording in request validation\n"
    "  --can-max-bytes <bytes>             Validate CAN ring buffer byte budget (65536..4294967296)\n"
    "  --allow-scenarios[=true|false]      Include opt-in dynamic scenario execution in request validation\n"
    "  --connect <network>=<target>        Check real-bus connection via its bridge (or <network>=none; repeatable)\n"
    "  --connect-virtual <network>=<target> Check an optional Ethernet virtual interface (repeatable)\n"
    "  --time-policy realtime|free         External time policy: realtime (default, disallows pausing and stepping) or free\n"
    "  --speed <speed>                     Validate run speed (number or max)\n"
    "  --stop-at-ms <ms>                   Validate automatic virtual stop time\n"
    "  --request <file>                    Load run intent from JSON (schema/run-request.schema.json); CLI wins per field\n"
    "  --disable <name>                    Disable participant <name> (repeatable)\n"
    "  --enable <name>                     Enable participant <name> (repeatable)\n"
    "  --manual <name>                     Mark participant <name> as manually started (repeatable)\n"
    "  --text-from-stdin[=true|false]      Read configuration text from stdin (<file> supplies path context; not with --file-only)\n"
    "  --descriptions <file>               Reuse saved --describe outputs from <file> (starts no process)\n"
    "  --write-descriptions <file>         Save read --describe outputs to <file> for --descriptions\n"
    "  --compare-commands <file>           Compare runnable commands with <file> (sets \"commands\" in --json)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Validate participant start wait in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Validate participant stop wait in ms (default: 10000)\n"
    "  --help, -h                          Show this help\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 passed, 1 errors (or --strict warnings), 3 unreadable file, 4 usage error\n"
    "Docs: docs/simulation-check.md, docs/simulation-config.md\n";

#define VEHICLE_SIL_SERVE_HELP_HEAD                                                                                   \
    "Usage: vehicle_sil_launch serve [options] [--] <file>\n"                                                         \
    "       vehicle_sil_launch serve <file> [options]\n"                                                               \
    "\n"                                                                                                              \
    "Stay running for <file> and execute runs sequentially on stdin {\"command\":\"run\"} requests,\n"                \
    "writing NDJSON events to stdout (with --once: exit after one run's result).\n"                                   \
    "Per-run intent belongs in each run command's \"request\" file or inline \"intent\" object.\n"                    \
    "\n"                                                                                                              \
    "Options:\n"                                                                                                      \
    "  --once[=true|false]                 Exit after one run's result (launcher_ends: true; allows fixed registry/manual/trace)\n" \
    "  --events-stall-ms <ms>              Abort if event stdout stalls for <ms> (1000..86400000; default: 30000)\n"  \
    "  --external-registry <uri>           Join an external loopback SIL Kit registry (silkit://<host>:<port>)\n"     \
    "  --log-dir <dir>                     Write participant logs to <dir>/<run ID>/<name>.log\n"                     \
    "  --timeout-ms <ms>                   Wall-clock timeout per run in ms (default: no limit)\n"                    \
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"          \
    "  --participant-start-timeout-ms <ms> Timeout waiting for required participants to start in ms (default: 30000)\n" \
    "  --participant-stop-timeout-ms <ms>  Timeout per participant shutdown stage in ms (default: 10000)\n"           \
    "  --control <address>                 Serve Control API (gRPC) at <port>, <host>:<port>, or unix:<path>\n"

#define VEHICLE_SIL_SERVE_HELP_TAIL                                                                                   \
    "  --control-credentials <file>        Token/role file for --control (re-read before each run)\n"                 \
    "  --control-tls-cert <file>           PEM certificate chain for --control (with --control-tls-key)\n"            \
    "  --control-tls-key <file>            PEM private key for --control\n"                                           \
    "  --control-audit-log <file>          Append Control API change audit log to <file>\n"                           \
    "  --help, -h                          Show this help\n"                                                          \
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"             \
    "\n"                                                                                                              \
    "Exit codes: 0 stdin EOF while idle (or --once passed), 4 startup usage error, 6 unclean end, 130 interrupted\n"  \
    "Docs: docs/simulation-run.md, docs/simulation-events.md\n"

constexpr const char* kServeHelpWithControl = VEHICLE_SIL_SERVE_HELP_HEAD VEHICLE_SIL_SERVE_HELP_TAIL;
constexpr const char* kServeHelpWithoutControl =
    VEHICLE_SIL_SERVE_HELP_HEAD
    "                                      (only in builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON)\n"
    VEHICLE_SIL_SERVE_HELP_TAIL;

#undef VEHICLE_SIL_SERVE_HELP_HEAD
#undef VEHICLE_SIL_SERVE_HELP_TAIL

constexpr const char* kTestHelp =
    "Usage: vehicle_sil_launch test [options] [--] <config> [<scenario-or-dir>...]\n"
    "       vehicle_sil_launch test <config> [options] [<scenario-or-dir>...]\n"
    "\n"
    "Run scenarios with <config> across variants (one fresh run at a time) and print a summary table.\n"
    "Without <scenario-or-dir> arguments, runs all .yaml/.yml/.json files directly in <config_dir>/scenarios.\n"
    "\n"
    "Examples:\n"
    "  vehicle_sil_launch test simulation.yaml\n"
    "  vehicle_sil_launch test simulation.yaml scenarios/throttle_step.yaml\n"
    "  vehicle_sil_launch test simulation.yaml --variant medium a.yaml more_scenarios/\n"
    "  vehicle_sil_launch test simulation.yaml --request bench.json --strict=false\n"
    "\n"
    "Options:\n"
    "  --variant <name>                    Run only this variant (repeatable; overrides request variant; default: all variants)\n"
    "  --case <name>                       Run only this named case (repeatable; skips caseless scenarios; default: all)\n"
    "  --param <name>=<value>              Override scenario parameter ${<name>} for scenarios that declare/use it (repeatable)\n"
    "  --fail-fast[=true|false]            Stop after the first failed run\n"
    "  --strict[=true|false]               Fail on warnings (and when all runs are skipped); overrides request strict\n"
    "  --json[=true|false]                 Write the batch report as JSON to stdout\n"
    "  --stop-at-ms <ms>                   Automatic virtual stop time for each run\n"
    "  --time-policy realtime|free         External time policy: realtime (default, disallows pausing and stepping) or free\n"
    "  --request <file>                    Load shared execution settings from JSON (schema/run-request.schema.json); CLI overrides it\n"
    "  --disable <name>                    Disable participant <name> for every run (repeatable)\n"
    "  --enable <name>                     Enable participant <name> for every run (repeatable)\n"
    "  --external-registry <uri>           Join an external loopback SIL Kit registry (silkit://<host>:<port>)\n"
    "  --timeout-ms <ms>                   Wall-clock timeout per run in ms (default: no limit)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Timeout waiting for required participants to start in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Timeout per participant shutdown stage in ms (default: 10000)\n"
    "  --help, -h                          Show this help\n"
    "  --                                  End of options (<config> and <scenario-or-dir>... follow, even if starting with '-')\n"
    "\n"
    "Note: Timeline recording (--timeline, --record*) and interactive options (--control, --manual, --start-paused) are for 'run', not 'test'.\n"
    "\n"
    "Exit codes: 0 all passed, 1 any run failed/left out (or --strict nothing run), 3 unreadable file, 4 usage error, 130 interrupted\n"
    "Docs: docs/simulation-run.md, docs/scenario.md\n";

constexpr const char* kConnectionsHelp =
    "Usage: vehicle_sil_launch connections [options] [--] <file>\n"
    "       vehicle_sil_launch connections <file> [options]\n"
    "\n"
    "List real-bus targets available on this computer for each CAN and Ethernet network of <file>\n"
    "as copy-pasteable --connect arguments (connects to nothing). With --request, --connect or --connect-virtual,\n"
    "checks whether each requested target is listed and usable here (CLI selections override --request\n"
    "per network; <network>=none clears a network without starting its bridge).\n"
    "\n"
    "Options:\n"
    "  --json[=true|false]                 Write the target lists as JSON to stdout\n"
    "  --network <name>                    List only the network <name>\n"
    "  --request <file>                    Check usability of targets in <file>'s \"connect\" mapping\n"
    "  --connect <network>=<target>        Check usability of <target> for <network> ('none' clears --request; repeatable)\n"
    "  --connect-virtual <network>=<target> Check usability of an Ethernet virtual interface (repeatable)\n"
    "  --help, -h                          Show this help\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 listed, 1 bridge list failed / config errors / target unusable / unknown --connect network, 3 unreadable file, 4 usage error\n"
    "Docs: docs/simulation-run.md, docs/simulation-config.md\n";

constexpr const char* kMonitorHelp =
    "Usage: vehicle_sil_launch monitor --registry <uri> --network <name>... [options]\n"
    "\n"
    "Attach passively to an external loopback SIL Kit registry in Autonomous mode (without virtual-time\n"
    "synchronisation or bitrate configuration) and observe CAN / CAN FD frames on the specified networks.\n"
    "\n"
    "Examples:\n"
    "  vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1\n"
    "  vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1 --network CAN2 --json --stdin-commands\n"
    "\n"
    "Options:\n"
    "  --registry <uri>                    Loopback SIL Kit registry URI (e.g. silkit://127.0.0.1:8500; required)\n"
    "  --network <name>                    CAN network name to tap passively (1..32 unique names; repeatable)\n"
    "  --name <participant>                Explicit SIL Kit participant name (default: vehicle_sil_can_monitor_<pid>)\n"
    "  --json[=true|false]                 Stream Events v4 NDJSON (hello, can_status, can_batch, can_dropped) to stdout\n"
    "  --stdin-commands[=true|false]       Read JSON {\"command\":\"stop\"} on stdin; stop on stdin EOF\n"
    "  --timeout-ms <ms>                   Stop monitoring automatically after <ms> (1..86400000)\n"
    "  --events-stall-ms <ms>              Abort --json if event stdout stalls for <ms> (1000..86400000; default: 30000)\n"
    "  --help, -h                          Show this help\n"
    "\n"
    "Exit codes: 0 stopped/completed, 3 registry connect/runtime error, 4 usage error, 130 interrupted\n";

constexpr const char* kCanLogHelp =
    "Usage: vehicle_sil_launch can-log summary <file> [--json]\n"
    "       vehicle_sil_launch can-log query <file> [options] [--json]\n"
    "       vehicle_sil_launch can-log buckets <file> [options] [--json]\n"
    "       vehicle_sil_launch can-log latest <file> [--max-keys <n>] [--json]\n"
    "       vehicle_sil_launch can-log stats <file> [--max-ids <n>] [--json]\n"
    "       vehicle_sil_launch can-log diff <file1> <file2> [--from-ns <ns>] [--to-ns <ns>] [--max-diffs <n>] [--json]\n"
    "\n"
    "Inspect, query, aggregate, and compare offline binary .canlog v1 files using C++ CanLogFileReader.\n"
    "\n"
    "Filter options (query, buckets):\n"
    "  --network <name>                    Filter by CAN network name (repeatable)\n"
    "  --can-id <id>                       Filter by CAN ID in decimal or 0x hex (repeatable)\n"
    "  --extended[=true|false]             Filter by 29-bit extended vs 11-bit standard frames\n"
    "  --rtr[=true|false]                  Filter by RTR flag\n"
    "  --fd[=true|false]                   Filter by CAN FD flag\n"
    "  --pgn <pgn>                         Filter by 18-bit J1939 PGN (decimal or 0x hex; repeatable)\n"
    "  --sa <sa>                           Filter by J1939 source address 0..255 (repeatable)\n"
    "  --da <da>                           Filter by J1939 PDU1 destination address 0..255 (repeatable)\n"
    "  --da-kind specific|global|none      Filter by J1939 DA kind\n"
    "  --from-ns <ns>                      Lower virtual timestamp bound in nanoseconds (query, buckets, diff)\n"
    "  --to-ns <ns>                        Upper virtual timestamp bound in nanoseconds (query, buckets, diff)\n"
    "\n"
    "Paging & aggregation options:\n"
    "  --direction forward|backward        Scan direction for query (default: forward; items always ascending)\n"
    "  --after-seq <seq>                   Return frames/buckets strictly after frame_seq <seq> (query, buckets)\n"
    "  --before-seq <seq>                  Return frames strictly before frame_seq <seq> (query)\n"
    "  --limit <n>                         Max frames to return for query (0..2000; default: 500)\n"
    "  --scan-limit-chunks <n>             Max decoded chunks per call (0..256; query default 64, buckets 256)\n"
    "  --bucket-count <n>                  Number of equal-width time buckets (1..500; default: 120)\n"
    "  --exact[=true|false]                Force exact per-frame decoding in buckets\n"
    "  --max-keys <n>                      Cap distinct (network, extended, id) entries in latest (default: 4096)\n"
    "  --max-ids <n>                       Cap by_id/by_standard_id/by_pgn items in stats output\n"
    "  --max-diffs <n>                     Cap only_before/only_after items in diff output (default: 20)\n"
    "  --json[=true|false]                 Write structured JSON to stdout\n"
    "  --help, -h                          Show this help\n"
    "\n"
    "Exit codes: 0 ok, 3 unreadable/corrupt file, 4 usage error\n"
    "Docs: docs/timeline.md, docs/control-api.md\n";

constexpr const char* kInitHelp =
    "Usage: vehicle_sil_launch init [--kind <kind>] [--force] [--] [<path>]\n"
    "\n"
    "Generate a starter YAML 1.2 file with `# yaml-language-server: $schema=...` and the current\n"
    "vehicle-sil format header. Output paths are strictly confined to the current working directory.\n"
    "\n"
    "Options:\n"
    "  --kind <kind>                       File kind: simulation (default), scenario, template, codec, dashboard, project\n"
    "  --force[=true|false]                Overwrite an existing file (without --force, existing files are refused)\n"
    "  --help, -h                          Show this help\n"
    "  --                                  End of options (<path> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 created, 1 file exists, 3 I/O error, 4 usage error or path refused\n";

constexpr const char* kVersionHelp =
    "Usage: vehicle_sil_launch version [--json]\n"
    "       vehicle_sil_launch --version [--json]\n"
    "\n"
    "Print vehicle_sil_launch version. With --json, also print supported output format versions and features.\n"
    "\n"
    "Options:\n"
    "  --json[=true|false]                 Write version, formats, and features as JSON to stdout\n"
    "  --help, -h                          Show this help\n"
    "\n"
    "Exit codes: 0 ok, 4 usage error\n";

} // namespace

std::optional<Subcommand> parse_subcommand(std::string_view token)
{
    if (token == "check")
    {
        return Subcommand::Check;
    }
    if (token == "init")
    {
        return Subcommand::Init;
    }
    if (token == "run")
    {
        return Subcommand::Run;
    }
    if (token == "serve")
    {
        return Subcommand::Serve;
    }
    if (token == "test")
    {
        return Subcommand::Test;
    }
    if (token == "connections")
    {
        return Subcommand::Connections;
    }
    if (token == "monitor")
    {
        return Subcommand::Monitor;
    }
    if (token == "can-log")
    {
        return Subcommand::CanLog;
    }
    if (token == "version")
    {
        return Subcommand::Version;
    }
    return std::nullopt;
}

launch::CommandKind command_kind(Subcommand subcommand)
{
    switch (subcommand)
    {
    case Subcommand::Run:
    case Subcommand::Serve:
        return launch::CommandKind::Run;
    case Subcommand::Test:
        return launch::CommandKind::Test;
    case Subcommand::Connections:
        return launch::CommandKind::Connections;
    case Subcommand::Monitor:
        return launch::CommandKind::Monitor;
    case Subcommand::None:
    case Subcommand::Check:
    case Subcommand::Init:
    case Subcommand::CanLog:
    case Subcommand::Version:
        return launch::CommandKind::Check;
    }
    return launch::CommandKind::Check;
}

std::string_view usage_hint(Subcommand subcommand)
{
    switch (subcommand)
    {
    case Subcommand::Check:
        return "usage: vehicle_sil_launch check [options] [--] <file> (see 'vehicle_sil_launch check --help')";
    case Subcommand::Init:
        return "usage: vehicle_sil_launch init [--kind simulation|scenario|template|codec|dashboard|project] [--force] [--] [<path>] (see 'vehicle_sil_launch init --help')";
    case Subcommand::Run:
        return "usage: vehicle_sil_launch run [options] [--] <config> (see 'vehicle_sil_launch run --help')";
    case Subcommand::Serve:
        return "usage: vehicle_sil_launch serve [options] [--] <file> (see 'vehicle_sil_launch serve --help')";
    case Subcommand::Test:
        return "usage: vehicle_sil_launch test [options] [--] <config> [<scenario-or-dir>...] (see 'vehicle_sil_launch test --help')";
    case Subcommand::Connections:
        return "usage: vehicle_sil_launch connections [options] [--] <file> (see 'vehicle_sil_launch connections --help')";
    case Subcommand::Monitor:
        return "usage: vehicle_sil_launch monitor --registry <uri> --network <name>... [options] (see 'vehicle_sil_launch monitor --help')";
    case Subcommand::CanLog:
        return "usage: vehicle_sil_launch can-log <summary|query|buckets|latest|stats|diff> [options] [--] <file> [<file2>] (see 'vehicle_sil_launch can-log --help')";
    case Subcommand::Version:
        return "usage: vehicle_sil_launch version [--json] (see 'vehicle_sil_launch version --help')";
    case Subcommand::None:
        return "usage: vehicle_sil_launch <command> [options] (see 'vehicle_sil_launch --help')";
    }
    return "usage: vehicle_sil_launch <command> [options] (see 'vehicle_sil_launch --help')";
}

const char* help_text(Subcommand subcommand, bool control_server_enabled)
{
    switch (subcommand)
    {
    case Subcommand::Check:
        return kCheckHelp;
    case Subcommand::Init:
        return kInitHelp;
    case Subcommand::Run:
        return control_server_enabled ? kRunHelpWithControl : kRunHelpWithoutControl;
    case Subcommand::Serve:
        return control_server_enabled ? kServeHelpWithControl : kServeHelpWithoutControl;
    case Subcommand::Test:
        return kTestHelp;
    case Subcommand::Connections:
        return kConnectionsHelp;
    case Subcommand::Monitor:
        return kMonitorHelp;
    case Subcommand::CanLog:
        return kCanLogHelp;
    case Subcommand::Version:
        return kVersionHelp;
    case Subcommand::None:
        return kTopLevelHelp;
    }
    return kTopLevelHelp;
}

CommandSpec command_spec(Subcommand subcommand)
{
    static constexpr std::string_view kCheckValues[] = {
        "describe-timeout-ms", "stop-at-ms", "participant-start-timeout-ms", "participant-stop-timeout-ms",
        "speed", "scenario", "derived", "case", "after-scenario", "record-after-fail-ms", "can-max-bytes", "variant", "time-policy",
        "request", "descriptions", "write-descriptions", "compare-commands"};
    static constexpr std::string_view kCheckFlags[] = {
        "json", "strict", "text-from-stdin", "file-only", "scenario-only", "record-events", "record-can",
        "allow-scenarios"};
    static constexpr std::string_view kCheckRepeatable[] = {
        "disable", "enable", "manual", "record", "param", "connect", "connect-virtual"};

    static constexpr std::string_view kRunValues[] = {
        "describe-timeout-ms", "log-dir", "timeout-ms", "stop-at-ms",
        "participant-start-timeout-ms", "participant-stop-timeout-ms", "speed", "scenario", "derived",
        "case", "after-scenario", "record-after-fail-ms", "can-max-bytes", "control", "control-credentials",
        "control-tls-cert", "control-tls-key", "control-audit-log", "variant", "timeline",
        "control-metrics", "external-registry", "time-policy", "request"};
    static constexpr std::string_view kRunFlags[] = {
        "json", "strict", "stdin-commands", "start-paused", "record-events", "record-can", "allow-scenarios"};
    static constexpr std::string_view kRunRepeatable[] = {
        "disable", "enable", "manual", "record", "param", "connect", "connect-virtual", "allow-derived-plugin"};

    static constexpr std::string_view kServeValues[] = {
        "describe-timeout-ms", "log-dir", "timeout-ms",
        "participant-start-timeout-ms", "participant-stop-timeout-ms", "events-stall-ms",
        "control", "control-credentials", "control-tls-cert", "control-tls-key",
        "control-audit-log", "external-registry"};
    static constexpr std::string_view kServeFlags[] = {"once"};

    static constexpr std::string_view kTestValues[] = {
        "describe-timeout-ms", "timeout-ms", "stop-at-ms",
        "participant-start-timeout-ms", "participant-stop-timeout-ms",
        "external-registry", "time-policy", "request"};
    static constexpr std::string_view kTestFlags[] = {"json", "strict", "fail-fast"};
    static constexpr std::string_view kTestRepeatable[] = {
        "disable", "enable", "param", "variant", "case"};

    static constexpr std::string_view kConnectionsValues[] = {"network", "request"};
    static constexpr std::string_view kConnectionsFlags[] = {"json"};
    static constexpr std::string_view kConnectionsRepeatable[] = {"connect", "connect-virtual"};

    static constexpr std::string_view kMonitorValues[] = {"registry", "name", "timeout-ms", "events-stall-ms"};
    static constexpr std::string_view kMonitorFlags[] = {"json", "stdin-commands"};
    static constexpr std::string_view kMonitorRepeatable[] = {"network"};

    static constexpr std::string_view kCanLogValues[] = {
        "da-kind", "from-ns", "to-ns", "direction", "after-seq", "before-seq",
        "limit", "scan-limit-chunks", "bucket-count", "max-keys", "max-ids", "max-diffs"};
    static constexpr std::string_view kCanLogFlags[] = {"json", "extended", "rtr", "fd", "exact"};
    static constexpr std::string_view kCanLogRepeatable[] = {"network", "can-id", "pgn", "sa", "da"};

    static constexpr std::string_view kInitValues[] = {"kind"};
    static constexpr std::string_view kInitFlags[] = {"force"};

    switch (subcommand)
    {
    case Subcommand::Check:
        return {kCheckValues, kCheckFlags, kCheckRepeatable};
    case Subcommand::Init:
        return {kInitValues, kInitFlags, {}};
    case Subcommand::Run:
        return {kRunValues, kRunFlags, kRunRepeatable};
    case Subcommand::Serve:
        return {kServeValues, kServeFlags, {}};
    case Subcommand::Test:
        return {kTestValues, kTestFlags, kTestRepeatable};
    case Subcommand::Connections:
        return {kConnectionsValues, kConnectionsFlags, kConnectionsRepeatable};
    case Subcommand::Monitor:
        return {kMonitorValues, kMonitorFlags, kMonitorRepeatable};
    case Subcommand::CanLog:
        return {kCanLogValues, kCanLogFlags, kCanLogRepeatable};
    case Subcommand::Version:
    case Subcommand::None:
        return {{}, {}, {}};
    }
    return {{}, {}, {}};
}

CommandScan scan_command_args(const CommandSpec& spec, const std::vector<std::string>& rest,
                              bool allow_extra_positionals)
{
    const auto takes_value = [&spec](std::string_view key) {
        return std::find(spec.value_options.begin(), spec.value_options.end(), key) != spec.value_options.end() ||
               std::find(spec.repeatable.begin(), spec.repeatable.end(), key) != spec.repeatable.end();
    };
    const auto is_flag = [&spec](std::string_view key) {
        return std::find(spec.flags.begin(), spec.flags.end(), key) != spec.flags.end();
    };
    CommandScan out;
    std::vector<std::string> files;
    bool options_ended = false;
    for (std::size_t i = 0; i < rest.size(); ++i)
    {
        const std::string& arg = rest[i];
        if (!options_ended && arg == "--")
        {
            options_ended = true;
            continue;
        }
        if (options_ended || arg.empty() || arg[0] != '-')
        {
            files.push_back(arg);
            continue;
        }
        if (arg == "--help" || arg == "-h")
        {
            out.help = true;
            continue;
        }
        if (arg.size() > 2 && arg.substr(0, 2) == "--")
        {
            const std::string_view body = std::string_view(arg).substr(2);
            const std::size_t eq = body.find('=');
            const bool has_eq = eq != std::string_view::npos;
            const std::string_view key = has_eq ? body.substr(0, eq) : body;
            if (key == "json" && is_flag("json"))
            {
                if (!has_eq)
                {
                    out.json = true;
                }
                else
                {
                    const std::string_view val = body.substr(eq + 1);
                    if (val == "true")
                    {
                        out.json = true;
                    }
                    else if (val == "false")
                    {
                        out.json = false;
                    }
                }
                continue;
            }
            if (!has_eq && takes_value(key))
            {
                if (i + 1 < rest.size() && rest[i + 1].substr(0, 2) != "--")
                {
                    ++i;
                }
            }
        }
    }
    if (allow_extra_positionals ? !files.empty() : files.size() == 1)
    {
        out.file = files[0];
    }
    return out;
}

std::chrono::milliseconds events_stall_timeout(const std::vector<std::string>& arguments)
{
    for (std::size_t i = 0; i < arguments.size() && arguments[i] != "--"; ++i)
    {
        std::optional<std::string> text;
        if (arguments[i] == "--events-stall-ms" && i + 1 < arguments.size())
        {
            text = arguments[i + 1];
        }
        else if (arguments[i].rfind("--events-stall-ms=", 0) == 0)
        {
            text = arguments[i].substr(std::string_view("--events-stall-ms=").size());
        }
        if (text)
        {
            char* end = nullptr;
            errno = 0;
            const long long ms = std::strtoll(text->c_str(), &end, 10);
            if (!text->empty() && *end == '\0' && errno == 0 && ms >= kMinEventsStallMs && ms <= kMaxEventsStallMs)
            {
                return std::chrono::milliseconds(ms);
            }
            break;
        }
    }
    return launch::EventStreamOptions{}.stall_timeout;
}

std::vector<std::string> format_usage_stderr_lines(const std::vector<config::Finding>& errors, Subcommand subcommand,
                                                   const std::string& file)
{
    std::vector<std::string> lines;
    for (const auto& error : errors)
    {
        if (error.code == "usage")
        {
            lines.push_back("error: " + error.message);
        }
        else
        {
            const char* sev = error.severity == config::Severity::Error   ? "error"
                            : error.severity == config::Severity::Warning ? "warning"
                                                                          : "note";
            const std::string& shownFile = error.file.empty() ? file : error.file;
            std::string line = std::string(sev) + ": ";
            if (!shownFile.empty())
            {
                line += shownFile;
                if (error.line > 0)
                {
                    line += ":" + std::to_string(error.line);
                }
                line += ": ";
            }
            else if (error.line > 0)
            {
                line += "line " + std::to_string(error.line) + ": ";
            }
            line += error.message;
            if (!error.code.empty())
            {
                line += " [" + error.code + "]";
            }
            lines.push_back(std::move(line));
        }
        std::size_t pos = 0;
        while (pos < error.detail.size())
        {
            const std::size_t nl = error.detail.find('\n', pos);
            const std::size_t end = nl == std::string::npos ? error.detail.size() : nl;
            lines.push_back("    " + error.detail.substr(pos, end - pos));
            pos = nl == std::string::npos ? error.detail.size() : nl + 1;
        }
    }
    lines.emplace_back(usage_hint(subcommand));
    return lines;
}

bool scan_version_help(const std::vector<std::string>& rest)
{
    for (const auto& argument : rest)
    {
        if (argument == "--")
        {
            break;
        }
        if (argument == "--help" || argument == "-h")
        {
            return true;
        }
    }
    return false;
}

VersionArgs parse_version_args(const std::vector<std::string>& rest)
{
    std::optional<bool> json;
    for (const auto& argument : rest)
    {
        if (argument == "--json" || argument == "--json=true" || argument == "--json=false")
        {
            if (json.has_value())
            {
                return {false, "--json is given twice"};
            }
            json = (argument != "--json=false");
            continue;
        }
        if (argument.rfind("--json=", 0) == 0)
        {
            return {false,
                    "invalid value for --json: " + argument.substr(std::string_view("--json=").size()) +
                        " (expected true or false)"};
        }
        return {false, "version takes only --json, not " + argument};
    }
    return {json.value_or(false), {}};
}

std::vector<std::string_view> build_features(bool control_server_enabled)
{
    if (control_server_enabled)
    {
        return {launch::kControlServerFeature, launch::kScenarioControlFeature, launch::kScenarioTimeFeature,
                launch::kInitialControlV1Feature};
    }
    return {};
}

std::optional<std::string> test_run_only_option_error(std::string_view option_name)
{
    if (option_name == "timeline")
    {
        return "test does not accept --timeline: test does not write --timeline files; "
               "run one simulation with vehicle_sil_launch run --timeline <file>";
    }
    if (option_name == "record")
    {
        return "test does not accept --record: test does not write --timeline files; "
               "run one simulation with vehicle_sil_launch run --timeline <file>";
    }
    if (option_name == "record-events")
    {
        return "test does not accept --record-events: test does not write --timeline files; "
               "run one simulation with vehicle_sil_launch run --timeline <file> --record-events";
    }
    if (option_name == "record-can")
    {
        return "test does not accept --record-can: test does not write --timeline files; "
               "run one simulation with vehicle_sil_launch run --timeline <file> --record-can";
    }
    if (option_name == "can-max-bytes")
    {
        return "test does not accept --can-max-bytes: test does not record CAN traffic; "
               "run one simulation with vehicle_sil_launch run --record-can --can-max-bytes <bytes>";
    }
    if (option_name == "record-after-fail-ms")
    {
        return "test does not accept --record-after-fail-ms: test does not write --timeline files; "
               "run one scenario with vehicle_sil_launch run --scenario <file> --timeline <file> --record-after-fail-ms <ms>";
    }
    if (option_name == "scenario")
    {
        return "test does not accept --scenario: test selects scenarios from positional arguments "
               "(or <config_dir>/scenarios); run one scenario with vehicle_sil_launch run --scenario <file>";
    }
    if (option_name == "manual")
    {
        return "test does not accept --manual: test runs scenarios non-interactively and cannot wait for manual "
               "participants; run one scenario with vehicle_sil_launch run --scenario <file>";
    }
    if (option_name == "start-paused")
    {
        return "test does not accept --start-paused: test runs scenarios non-interactively without pausing before "
               "virtual time 0; run one simulation with vehicle_sil_launch run --start-paused";
    }
    if (option_name == "after-scenario")
    {
        return "test does not accept --after-scenario: test runs scenarios to completion; "
               "run one scenario with vehicle_sil_launch run --scenario <file> --after-scenario pause";
    }
    if (option_name == "stdin-commands")
    {
        return "test does not accept --stdin-commands: test runs scenarios non-interactively; "
               "run one simulation with vehicle_sil_launch run --stdin-commands";
    }
    if (option_name == "allow-scenarios")
    {
        return "test does not accept --allow-scenarios: test runs static scenarios non-interactively; "
               "run one simulation with vehicle_sil_launch run --stdin-commands --allow-scenarios or serve";
    }
    if (option_name == "log-dir")
    {
        return "test does not accept --log-dir: test does not write per-run log directories; "
               "run one simulation with vehicle_sil_launch run --log-dir <dir>";
    }
    if (option_name == "control" || option_name == "control-credentials" || option_name == "control-tls-cert" ||
        option_name == "control-tls-key" || option_name == "control-audit-log")
    {
        return "test does not accept --" + std::string(option_name) +
               ": test runs scenarios non-interactively without a control server; "
               "run one simulation with vehicle_sil_launch run --control <address>";
    }
    if (option_name == "control-metrics")
    {
        return "test does not accept --control-metrics: test runs multiple simulations into one summary; "
               "run one simulation with vehicle_sil_launch run --control-metrics <file>";
    }
    if (option_name == "speed")
    {
        return "test does not accept --speed: test defaults to max (1 with the external realtime policy); "
               "set speed in --request <file>, or run one simulation with vehicle_sil_launch run --speed <speed>";
    }
    if (option_name == "connect" || option_name == "connect-virtual")
    {
        const std::string option = "--" + std::string(option_name);
        return "test does not accept " + option + ": use --request <file> for shared real-bus connections, "
               "or run one simulation with vehicle_sil_launch run " + option + " <network>=<target>";
    }
    if (option_name == "derived" || option_name == "allow-derived-plugin")
    {
        return "test does not accept --" + std::string(option_name) +
               ": derived variable plugins are supported with single static scenario runs only; "
               "run one scenario with vehicle_sil_launch run --scenario <file> --derived <manifest.json> "
               "--allow-derived-plugin <name>=<abs-path>";
    }
    return std::nullopt;
}

std::optional<std::string> find_test_run_only_option_error(const std::vector<std::string>& rest)
{
    const CommandSpec spec = command_spec(Subcommand::Test);
    const auto is_repeatable = [&spec](std::string_view key) {
        return std::find(spec.repeatable.begin(), spec.repeatable.end(), key) != spec.repeatable.end();
    };
    const auto is_value = [&spec](std::string_view key) {
        return std::find(spec.value_options.begin(), spec.value_options.end(), key) != spec.value_options.end();
    };
    const auto is_flag = [&spec](std::string_view key) {
        return std::find(spec.flags.begin(), spec.flags.end(), key) != spec.flags.end();
    };
    std::vector<std::string_view> seen_single;
    for (std::size_t i = 0; i < rest.size(); ++i)
    {
        const std::string& arg = rest[i];
        if (arg == "--")
        {
            break;
        }
        if (arg.empty() || arg[0] != '-')
        {
            continue;
        }
        if (arg.size() <= 2 || arg.substr(0, 2) != "--")
        {
            return std::nullopt;
        }
        const std::string_view body = std::string_view(arg).substr(2);
        const std::size_t eq = body.find('=');
        const bool has_eq = eq != std::string_view::npos;
        const std::string_view key = has_eq ? body.substr(0, eq) : body;
        const bool repeatable = is_repeatable(key);
        const bool value = is_value(key);
        const bool flag = is_flag(key);
        if (repeatable || value || flag)
        {
            if (!repeatable)
            {
                if (std::find(seen_single.begin(), seen_single.end(), key) != seen_single.end())
                {
                    return std::nullopt;
                }
                seen_single.push_back(key);
            }
            if (repeatable || value)
            {
                if (!has_eq)
                {
                    if (i + 1 >= rest.size() || rest[i + 1].substr(0, 2) == "--")
                    {
                        return std::nullopt;
                    }
                    ++i;
                }
            }
            else if (has_eq)
            {
                const std::string_view val = body.substr(eq + 1);
                if (val != "true" && val != "false")
                {
                    return std::nullopt;
                }
            }
            continue;
        }
        return test_run_only_option_error(key);
    }
    return std::nullopt;
}

} // namespace vehicle_sil::launch_cli
