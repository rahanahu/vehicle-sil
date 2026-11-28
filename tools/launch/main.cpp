// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch: puts ECU executables made by different people into one simulation.
//   check <file>   compares the simulation configuration with what each ecu_main executable
//                  reports about itself (--describe) and lists every error and warning.
//   run <file>     checks the same way; if the check passes, starts the registry, the controller
//                  and every participant, watches the simulation to its end, ends every
//                  participant and reports how each ended; with --stdin-commands stopped by
//                  commands on stdin.
//   serve <file>   stays for one configuration file and runs one run after the other (with --once:
//                  one run), each when a run command on stdin asks for it, its events between
//                  run_start and its result with its run ID; ends with the end of stdin, a signal,
//                  or a run that left it unclean.
//   test <file>    runs every scenario of a list with the file, once for each of its variants,
//                  one run after the other, and reports all of them as one table.
//   connections <file>  where each network of the file can be connected on this computer: the
//                  lists of the networks' bridges.
//   version        its version (--json: also the formats it writes and what it can do).
// The file format: docs/simulation-config.md; the rules and the output of check: docs/simulation-check.md;
// the run: docs/simulation-run.md; the events: docs/simulation-events.md.
//
// The threads of run: main (the check, the run, the launcher's events, the result); one reader per
// participant (its lines); with --stdin-commands, the reader of stdin (the command events, stop
// requests, the time commands: it hands each to the controller's time gate itself, through
// runner::TimeCommands, waiting only for that object's and the gate's mutexes); with --events, the
// writer of the events (the only thread that waits for their reader) and their watch (a reader
// that does not read; says on stderr that the stream closed). SIL Kit's threads run the
// controller's steps (the gate holds them). They meet in the event stream (a queue: no thread
// that makes an event waits; events.hpp says what holds), in TimeCommands and in the stop
// requests (atomics, as the signal handler). Only main is ever waited for: the others are
// detached and may still wait when the process ends. With --control (a build with the control
// server), gRPC's threads serve the clients: their time operations go through the same
// TimeCommands (source "control_server"), a Stop is a stop request like {"command":"stop"}, and
// their writes and reads go to the run's hub; the run (launch::run_file()) makes the server from
// the request and ends it after the simulation, before main writes the result; main lets go of
// what is left of it after the result.
//
// The threads of serve: the same, for the life of the launcher instead of one run: main runs one run
// after the other (launch::Serve::run(): only main ever calls run_file()), the reader of stdin
// installs each run and hands the commands to the current run (launch::Serve::command()), the
// events' two threads write the one stream, whose windows give each run's lines its run ID. The
// signal handler asks the launcher's end and, through a pointer that main takes back after each
// run, the current run's stop requests (launch::LauncherEnd; serve.hpp says why no request is lost).
#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/cli/utf8.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/command_input.hpp"
#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/launch/control_metrics_format.hpp"
#include "vehicle_sil/launch/error_result.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/serve.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/launch/test.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <shellapi.h>
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#endif

namespace {

using namespace vehicle_sil;

enum class Subcommand
{
    None,
    Check,
    Run,
    Serve,
    Test,
    Connections,
    Version,
};

std::optional<Subcommand> parse_subcommand(std::string_view token)
{
    if (token == "check")
    {
        return Subcommand::Check;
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
    case Subcommand::None:
    case Subcommand::Check:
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
    case Subcommand::Run:
        return "usage: vehicle_sil_launch run [options] [--] <config> (see 'vehicle_sil_launch run --help')";
    case Subcommand::Serve:
        return "usage: vehicle_sil_launch serve [options] [--] <file> (see 'vehicle_sil_launch serve --help')";
    case Subcommand::Test:
        return "usage: vehicle_sil_launch test [options] <file> --scenarios <directory or files>... (see 'vehicle_sil_launch test --help')";
    case Subcommand::Connections:
        return "usage: vehicle_sil_launch connections [options] [--] <file> (see 'vehicle_sil_launch connections --help')";
    case Subcommand::Version:
        return "usage: vehicle_sil_launch version [--json] (see 'vehicle_sil_launch version --help')";
    case Subcommand::None:
        return "usage: vehicle_sil_launch <command> [options] (see 'vehicle_sil_launch --help')";
    }
    return "usage: vehicle_sil_launch <command> [options] (see 'vehicle_sil_launch --help')";
}

constexpr const char* kTopLevelHelp =
    "Usage: vehicle_sil_launch <command> [options]\n"
    "       vehicle_sil_launch --help | -h | --version [--json]\n"
    "\n"
    "Commands:\n"
    "  check <file>        Check <file> (YAML or JSON) against each executable's --describe output\n"
    "  run <config>        Check <config> and run one simulation (single execution)\n"
    "  test <file>         Run scenarios across variants in one batch and print a summary table\n"
    "  serve <file>        Stay running for <file> and execute runs from stdin JSON commands (NDJSON events)\n"
    "  connections <file>  List real-bus targets for each network of <file> on this computer\n"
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

constexpr const char* kRunHelp =
    "Usage: vehicle_sil_launch run [options] [--] <config>\n"
    "       vehicle_sil_launch run <config> [options]\n"
    "\n"
    "Check <config>, run one simulation, and stop all participants when done.\n"
    "<config> defines topology only; pass --stop-at-ms, --scenario, or --control (otherwise Ctrl+C stops).\n"
    "\n"
    "Quick start (from build/<preset>/examples/ecu_main, with vehicle_sil_launch on PATH):\n"
    "  vehicle_sil_launch run simulation.yaml --stop-at-ms 1000\n"
    "  vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml\n"
    "  vehicle_sil_launch run simulation.yaml --request requests/throttle_step.json\n"
    "\n"
    "More by purpose:\n"
    "  Manual control (pause at t=0 for Control API or stdin commands):\n"
    "    vehicle_sil_launch run simulation.yaml --control 8510 --start-paused\n"
    "  Real-bus connection (run `connections <config>` first to list targets; defaults to speed 1):\n"
    "    vehicle_sil_launch run simulation.yaml --connect J1939_CAN=can0 --scenario scenarios/throttle_step.yaml\n"
    "  Recording (timeline with extra signals, ECU events, CAN frames, and post-failure tail):\n"
    "    vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml \\\n"
    "      --timeline out/timeline.json --record Engine.engine.speed --record-events --record-can \\\n"
    "      --record-after-fail-ms 500\n"
    "  External observation & diagnostics (external registry, JSON report, participant logs, hub metrics):\n"
    "    vehicle_sil_launch run simulation.yaml --external-registry silkit://127.0.0.1:8500 --speed 1 --stop-at-ms 1000\n"
    "    vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --json --strict \\\n"
    "      --log-dir out/logs --control-metrics out/metrics.json\n"
    "\n"
    "Run intent options (also configurable in --request JSON; CLI wins per field):\n"
    "  --stop-at-ms <ms>                   Stop automatically at virtual time <ms> (default: no automatic stop)\n"
    "  --speed <speed>                     Virtual/real speed (e.g. 1, 2) or max (default: max; 1 when connected)\n"
    "  --variant <name>                    Select a variant defined in <config> (required if <config> has variants)\n"
    "  --scenario <file>                   Run scenario YAML/JSON and exit with its verdict (not with --start-paused)\n"
    "  --case <name>                       Select a named case from the scenario's cases: (requires --scenario)\n"
    "  --param <name>=<value>              Override scenario parameter ${<name>} (requires --scenario; repeatable)\n"
    "  --strict                            Fail on warnings as well as errors (additive with --request)\n"
    "  --start-paused                      Pause at virtual time 0 until resume/step (needs --control or --stdin-commands;\n"
    "                                      with --control pauses before step 0; additive with --request)\n"
    "\n"
    "Real-bus connection (also in --request JSON):\n"
    "  --connect <network>=<target>        Connect <network> to a real bus (<network>=none undoes --request; repeatable)\n"
    "  --time-policy realtime|free         Time lock when connected outside: realtime (default, speed 1) or free\n"
    "\n"
    "Recording (also in --request JSON, except --timeline which is caller/host-only):\n"
    "  --timeline <file>                   Write timeline JSON (requires --scenario, --record, --record-events, or --record-can)\n"
    "  --record <participant>.<variable>   Also sample and record this ECU variable in --timeline (repeatable)\n"
    "  --record-events                     Also record virtual-timestamped structured ECU events in --timeline (additive)\n"
    "  --record-can                        Also record virtual-timestamped CAN frames passively in --timeline (additive)\n"
    "  --record-after-fail-ms <ms>         Keep recording passively for <ms> virtual ms after scenario failure (1..600000;\n"
    "                                      requires --scenario)\n"
    "\n"
    "Participant & pacing overrides (also in --request JSON):\n"
    "  --disable <name>                    Disable participant <name> for this run (repeatable)\n"
    "  --enable <name>                     Enable a disabled participant <name> for this run (repeatable)\n"
    "  --manual <name>                     Print <name>'s command and wait for external start (repeatable)\n"
    "  --late-tolerance-ms <ms>            Wall-clock pacing tolerance in ms (default: 10)\n"
    "\n"
    "Saved request file & merge rules:\n"
    "  --request <file>                    Load run intent from JSON (schema/run-request.schema.json; only this file is read).\n"
    "                                      CLI replaces single values, merges --param/--connect by name, combines participant\n"
    "                                      and --record lists, and ORs boolean flags (--strict, --start-paused, --record-events,\n"
    "                                      --record-can). Request-only key: after_scenario (\"stop\"|\"pause\"). Relative scenario\n"
    "                                      paths in --request resolve from <config>'s directory.\n"
    "\n"
    "Host, control & diagnostics options (caller RunHost settings; CLI only, never in --request):\n"
    "  --json                              Write the run report as JSON to stdout\n"
#ifndef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
    "  --control <address>                 Serve Control API (gRPC) at <port>, <host>:<port>, or unix:<path>\n"
    "                                      (only in builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON)\n"
#else
    "  --control <address>                 Serve Control API (gRPC) at <port>, <host>:<port>, or unix:<path>\n"
#endif
    "  --control-credentials <file>        Token/role file for --control (<role> <name> <token> per line)\n"
    "  --control-tls-cert <file>           PEM certificate chain for --control (with --control-tls-key)\n"
    "  --control-tls-key <file>            PEM private key for --control\n"
    "  --control-audit-log <file>          Append Control API change audit log to <file>\n"
    "  --stdin-commands                    Read JSON time/stop commands from stdin (EOF also stops)\n"
    "  --external-registry <uri>           Join an external loopback SIL Kit registry (silkit://<host>:<port>)\n"
    "  --log-dir <dir>                     Write each participant's output to <dir>/<name>.log\n"
    "  --control-metrics <file>            Write Control Hub SIL Kit transport counters JSON to <file>\n"
    "  --timeout-ms <ms>                   Abort if wall-clock runtime exceeds <ms> (default: no limit)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Timeout waiting for required participants to start in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Timeout per participant shutdown stage in ms (default: 10000)\n"
    "  --help, -h                          Show this help\n"
    "  --version                           Show vehicle_sil_launch version\n"
    "  --                                  End of options (<config> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes:\n"
    "  0 passed (or stopped by command), 1 check/run/strict failure, 3 unreadable file or setup error,\n"
    "  4 usage error, 5 scenario stopped before its end, 130 interrupted (signal or closed stdin/stdout)\n"
    "\n"
    "Docs: docs/simulation-run.md, docs/simulation-config.md, docs/scenario.md, docs/control-api.md\n";

constexpr const char* kCheckHelp =
    "Usage: vehicle_sil_launch check [options] [--] <file>\n"
    "       vehicle_sil_launch check <file> [options]\n"
    "\n"
    "Compare the simulation configuration <file> (YAML or JSON) with each executable's --describe output\n"
    "and report participants, networks, errors, warnings, and notes without starting a simulation.\n"
    "\n"
    "Options:\n"
    "  --json                              Write the check report as JSON to stdout\n"
    "  --strict                            Fail on warnings as well as errors\n"
    "  --file-only                         Check configuration text only (no executables run; adds file_sha256/hot_eligibility)\n"
    "  --variant <name>                    Select a variant defined in <file>\n"
    "  --scenario <file>                   Also check scenario <file> against participant variables\n"
    "  --case <name>                       Select a named case from the scenario's cases: (requires --scenario)\n"
    "  --param <name>=<value>              Override scenario parameter ${<name>} (requires --scenario; repeatable)\n"
    "  --record <participant>.<variable>   Validate an extra variable to record in a timeline (repeatable)\n"
    "  --record-after-fail-ms <ms>         Validate post-failure tail recording duration (1..600000; requires --scenario)\n"
    "  --record-events                     Include opt-in ECU event recording in request validation\n"
    "  --record-can                        Include opt-in CAN frame recording in request validation\n"
    "  --connect <network>=<target>        Check real-bus connection via its bridge (or <network>=none; repeatable)\n"
    "  --time-policy realtime|free         Time lock when connected outside: realtime (default, speed 1) or free\n"
    "  --speed <speed>                     Validate run speed (number or max)\n"
    "  --stop-at-ms <ms>                   Validate automatic virtual stop time\n"
    "  --late-tolerance-ms <ms>            Validate wall-clock pacing tolerance (default: 10)\n"
    "  --request <file>                    Load run intent from JSON (schema/run-request.schema.json); CLI wins per field\n"
    "  --disable <name>                    Disable participant <name> (repeatable)\n"
    "  --enable <name>                     Enable participant <name> (repeatable)\n"
    "  --manual <name>                     Mark participant <name> as manually started (repeatable)\n"
    "  --text-from-stdin                   Read configuration text from stdin (<file> supplies path context; not with --file-only)\n"
    "  --descriptions <file>               Reuse saved --describe outputs from <file> (starts no process)\n"
    "  --write-descriptions <file>         Save read --describe outputs to <file> for --descriptions\n"
    "  --compare-commands <file>           Compare runnable commands with <file> (sets \"commands\" in --json)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Validate participant start wait in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Validate participant stop wait in ms (default: 10000)\n"
    "  --help, -h                          Show this help\n"
    "  --version                           Show vehicle_sil_launch version\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 passed, 1 errors (or --strict warnings), 3 unreadable file, 4 usage error\n"
    "Docs: docs/simulation-check.md, docs/simulation-config.md\n";

constexpr const char* kServeHelp =
    "Usage: vehicle_sil_launch serve [options] [--] <file>\n"
    "       vehicle_sil_launch serve <file> [options]\n"
    "\n"
    "Stay running for <file> and execute runs sequentially on stdin {\"command\":\"run\"} requests,\n"
    "writing NDJSON events to stdout (with --once: exit after one run's result).\n"
    "Per-run intent belongs in each run command's \"request\" file or inline \"intent\" object.\n"
    "\n"
    "Options:\n"
    "  --once                              Exit after one run's result (launcher_ends: true; allows fixed registry/manual/trace)\n"
    "  --events-stall-ms <ms>              Abort if event stdout stalls for <ms> (1000..86400000; default: 30000)\n"
    "  --external-registry <uri>           Join an external loopback SIL Kit registry (silkit://<host>:<port>)\n"
    "  --log-dir <dir>                     Write participant logs to <dir>/<run ID>/<name>.log\n"
    "  --timeout-ms <ms>                   Wall-clock timeout per run in ms (default: no limit)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Timeout waiting for required participants to start in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Timeout per participant shutdown stage in ms (default: 10000)\n"
#ifndef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
    "  --control <address>                 Serve Control API (gRPC) at <port>, <host>:<port>, or unix:<path>\n"
    "                                      (only in builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON)\n"
#else
    "  --control <address>                 Serve Control API (gRPC) at <port>, <host>:<port>, or unix:<path>\n"
#endif
    "  --control-credentials <file>        Token/role file for --control (re-read before each run)\n"
    "  --control-tls-cert <file>           PEM certificate chain for --control (with --control-tls-key)\n"
    "  --control-tls-key <file>            PEM private key for --control\n"
    "  --control-audit-log <file>          Append Control API change audit log to <file>\n"
    "  --help, -h                          Show this help\n"
    "  --version                           Show vehicle_sil_launch version\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 stdin EOF while idle (or --once passed), 4 startup usage error, 6 unclean end, 130 interrupted\n"
    "Docs: docs/simulation-run.md, docs/simulation-events.md\n";

constexpr const char* kTestHelp =
    "Usage: vehicle_sil_launch test [options] <file> --scenarios <directory or files>...\n"
    "       vehicle_sil_launch test [options] --scenarios <directory or files>... -- <file>\n"
    "\n"
    "Run every scenario in --scenarios with <file> across variants (one fresh run at a time) and print a summary table.\n"
    "\n"
    "Options:\n"
    "  --scenarios <dir or files>...       Directories (.yaml/.yml/.json directly inside) or scenario files (repeatable)\n"
    "  --variant <name>                    Run only this variant (repeatable; default: all variants)\n"
    "  --case <name>                       Run only this named case (repeatable; skips caseless scenarios; default: all)\n"
    "  --param <name>=<value>              Override scenario parameter ${<name>} for scenarios that declare/use it (repeatable)\n"
    "  --fail-fast                         Stop after the first failed run\n"
    "  --strict                            Fail on warnings (and when all runs are skipped)\n"
    "  --json                              Write the batch report as JSON to stdout\n"
    "  --stop-at-ms <ms>                   Automatic virtual stop time for each run\n"
    "  --late-tolerance-ms <ms>            Wall-clock pacing tolerance in ms (default: 10)\n"
    "  --time-policy realtime|free         Time lock for role: bridge participants: realtime (speed 1) or free\n"
    "  --request <file>                    Load shared timing fields from JSON (stop_at_ms and late_tolerance_ms only)\n"
    "  --disable <name>                    Disable participant <name> for every run (repeatable)\n"
    "  --enable <name>                     Enable participant <name> for every run (repeatable)\n"
    "  --external-registry <uri>           Join an external loopback SIL Kit registry (silkit://<host>:<port>)\n"
    "  --timeout-ms <ms>                   Wall-clock timeout per run in ms (default: no limit)\n"
    "  --describe-timeout-ms <ms>          Timeout per executable --describe check in ms (default: 10000)\n"
    "  --participant-start-timeout-ms <ms> Timeout waiting for required participants to start in ms (default: 30000)\n"
    "  --participant-stop-timeout-ms <ms>  Timeout per participant shutdown stage in ms (default: 10000)\n"
    "  --help, -h                          Show this help\n"
    "  --version                           Show vehicle_sil_launch version\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 all passed, 1 any run failed/left out (or --strict nothing run), 3 unreadable file, 4 usage error, 130 interrupted\n"
    "Docs: docs/simulation-run.md, docs/scenario.md\n";

constexpr const char* kConnectionsHelp =
    "Usage: vehicle_sil_launch connections [--json] [--network <name>] [--request <file>] [--] <file>\n"
    "       vehicle_sil_launch connections <file> [--json] [--network <name>] [--request <file>]\n"
    "\n"
    "List real-bus targets available on this computer for each CAN and Ethernet network of <file>\n"
    "as copy-pasteable --connect arguments (connects to nothing). With --request, checks whether\n"
    "each target in the request file's \"connect\" mapping is listed and usable here.\n"
    "\n"
    "Options:\n"
    "  --json                              Write the target lists as JSON to stdout\n"
    "  --network <name>                    List only the network <name>\n"
    "  --request <file>                    Check usability of targets in <file>'s \"connect\" mapping\n"
    "  --help, -h                          Show this help\n"
    "  --version                           Show vehicle_sil_launch version\n"
    "  --                                  End of options (<file> follows, even if it starts with '-')\n"
    "\n"
    "Exit codes: 0 listed, 1 bridge list failed / config errors / --request target unusable, 3 unreadable file, 4 usage error\n"
    "Docs: docs/simulation-run.md, docs/simulation-config.md\n";

constexpr const char* kVersionHelp =
    "Usage: vehicle_sil_launch version [--json]\n"
    "       vehicle_sil_launch --version [--json]\n"
    "\n"
    "Print vehicle_sil_launch version. With --json, also print supported output format versions and features.\n"
    "\n"
    "Options:\n"
    "  --json                              Write version, formats, and features as JSON to stdout\n"
    "  --help, -h                          Show this help\n"
    "\n"
    "Exit codes: 0 ok, 4 usage error\n";

const char* help_text(Subcommand subcommand)
{
    switch (subcommand)
    {
    case Subcommand::Check:
        return kCheckHelp;
    case Subcommand::Run:
        return kRunHelp;
    case Subcommand::Serve:
        return kServeHelp;
    case Subcommand::Test:
        return kTestHelp;
    case Subcommand::Connections:
        return kConnectionsHelp;
    case Subcommand::Version:
        return kVersionHelp;
    case Subcommand::None:
        return kTopLevelHelp;
    }
    return kTopLevelHelp;
}

struct CommandSpec
{
    std::span<const std::string_view> value_options;
    std::span<const std::string_view> flags;
    std::span<const std::string_view> repeatable;
};

CommandSpec command_spec(Subcommand subcommand)
{
    static constexpr std::string_view kConnectionsValues[] = {"network", "variant", "request"};
    static constexpr std::string_view kConnectionsFlags[] = {"json"};

    static constexpr std::string_view kTestValues[] = {
        "describe-timeout-ms", "log-dir", "timeout-ms", "stop-at-ms", "late-tolerance-ms",
        "participant-start-timeout-ms", "participant-stop-timeout-ms", "events-stall-ms", "speed", "scenario",
        "record-after-fail-ms", "control", "control-credentials", "control-tls-cert", "control-tls-key",
        "control-audit-log", "timeline", "control-metrics", "external-registry", "time-policy", "request",
        "descriptions", "write-descriptions", "compare-commands"};
    static constexpr std::string_view kTestFlags[] = {
        "json", "strict", "events", "once", "stdin-commands", "start-paused", "fail-fast", "text-from-stdin",
        "file-only", "record-events", "record-can"};
    static constexpr std::string_view kTestRepeatable[] = {
        "disable", "enable", "manual", "record", "param", "variant", "case", "scenarios", "connect"};

    static constexpr std::string_view kStandardValues[] = {
        "describe-timeout-ms", "log-dir", "timeout-ms", "stop-at-ms", "late-tolerance-ms",
        "participant-start-timeout-ms", "participant-stop-timeout-ms", "events-stall-ms", "speed", "scenario",
        "case", "record-after-fail-ms", "control", "control-credentials", "control-tls-cert", "control-tls-key",
        "control-audit-log", "variant", "timeline", "control-metrics", "external-registry", "time-policy",
        "request", "descriptions", "write-descriptions", "compare-commands"};
    static constexpr std::string_view kStandardFlags[] = {
        "json", "strict", "events", "once", "stdin-commands", "start-paused", "text-from-stdin", "file-only",
        "record-events", "record-can"};
    static constexpr std::string_view kStandardRepeatable[] = {
        "disable", "enable", "manual", "record", "param", "connect"};

    switch (subcommand)
    {
    case Subcommand::Connections:
        return {kConnectionsValues, kConnectionsFlags, {}};
    case Subcommand::Test:
        return {kTestValues, kTestFlags, kTestRepeatable};
    case Subcommand::Check:
    case Subcommand::Run:
    case Subcommand::Serve:
    case Subcommand::Version:
    case Subcommand::None:
        return {kStandardValues, kStandardFlags, kStandardRepeatable};
    }
    return {{}, {}, {}};
}

struct CommandScan
{
    bool help = false;
    bool version = false;
    bool json = false;
    std::string file{};
};

/// Scans the arguments after `<command>` using that command's option schema: locates `--help`/`-h`,
/// `--version`, `--json`, and the single target `<file>` (for usage-error JSON and `serve` hello
/// before `cli::Args` parses).
CommandScan scan_command_args(const CommandSpec& spec, const std::vector<std::string>& rest)
{
    const auto takes_value = [&spec](std::string_view key) {
        return std::find(spec.value_options.begin(), spec.value_options.end(), key) != spec.value_options.end() ||
               std::find(spec.repeatable.begin(), spec.repeatable.end(), key) != spec.repeatable.end();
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
        if (arg == "--version")
        {
            out.version = true;
            continue;
        }
        if (arg == "--json")
        {
            out.json = true;
            continue;
        }
        if (arg.size() > 2 && arg.substr(0, 2) == "--" && takes_value(std::string_view(arg).substr(2)))
        {
            if (i + 1 < rest.size() && rest[i + 1].substr(0, 2) != "--")
            {
                ++i;
            }
        }
    }
    if (files.size() == 1)
    {
        out.file = files[0];
    }
    return out;
}

/// Writes `text` with "\n" line ends on every system (also on Windows, for the report for people
/// as for the JSON: the same bytes everywhere; a Windows console shows it as UTF-8). false if it
/// could not be written (a closed standard output, a full disk).
bool write_stdout(const std::string& text)
{
#ifdef _WIN32
    std::fflush(stdout);
    if (cli::write_console(GetStdHandle(STD_OUTPUT_HANDLE), text))
    {
        return true;
    }
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    const bool written = std::fwrite(text.data(), 1, text.size(), stdout) == text.size();
    return std::fflush(stdout) == 0 && written;
}


/// What the threads of run share that must outlive main() (the reader of standard input and the
/// threads of the events are never joined: they may still wait when the process ends). Made
/// once, never destroyed.
struct Shared
{
    /// One line at a time on stderr. A thread other than main may hold it for as long as stderr
    /// takes (a reader that reads neither the events nor stderr): main never waits for it
    /// without a limit.
    std::timed_mutex stderr_mutex;
    /// The result has been written: the other threads write nothing more (the events stop by
    /// themselves after their result).
    std::atomic<bool> finished{false};
    launch::EventStream* events = nullptr;
    /// The controls of the run (run), on g_stops: the reader of stdin hands the time commands to
    /// the run through them, a control server its time operations.
    runner::RunControls* controls = nullptr;
    /// Without --events: the lines about refused commands of standard input that are not written
    /// yet (write_stdin_notes()). They are decided under the time commands' mutex, where nothing
    /// may wait for stderr, so they are kept here and written outside it.
    std::mutex stdin_notes_mutex;
    std::vector<std::string> stdin_notes;
};

Shared& shared()
{
    static Shared* const instance = new Shared;
    return *instance;
}

/// Writes one line of UTF-8 text to stderr: on a Windows console as UTF-16 (whatever its code
/// page), elsewhere as the bytes with "\n". The caller holds stderr_mutex.
void write_stderr_line_locked(std::string_view line)
{
#ifdef _WIN32
    if (cli::write_console(GetStdHandle(STD_ERROR_HANDLE), std::string(line) + "\n"))
    {
        return;
    }
    std::fflush(stderr);
    _setmode(_fileno(stderr), _O_BINARY);
#endif
    std::fwrite(line.data(), 1, line.size(), stderr);
    std::fputc('\n', stderr);
    std::fflush(stderr);
}

/// How long main waits for stderr when another thread is writing to it.
constexpr std::chrono::seconds kStderrWait{2};

/// One line on stderr from a thread other than main, without the C library's stream: a write
/// that waits (stderr is not read: a full pipe) then holds no lock of the stream, for which
/// exit() on the main thread could wait when it puts the streams in order. The caller holds
/// stderr_mutex.
void write_stderr_line_directly(std::string_view line)
{
    std::string data(line);
    data += '\n';
#ifdef _WIN32
    const HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    if (cli::write_console(err, data) || err == nullptr || err == INVALID_HANDLE_VALUE)
    {
        return;
    }
    for (std::size_t done = 0; done < data.size();)
    {
        DWORD written = 0;
        if (!WriteFile(err, data.data() + done, static_cast<DWORD>(data.size() - done), &written, nullptr))
        {
            return;
        }
        if (written == 0)
        {
            Sleep(20);
        }
        done += written;
    }
#else
    for (std::size_t done = 0; done < data.size();)
    {
        const ssize_t written = ::write(STDERR_FILENO, data.data() + done, data.size() - done);
        if (written >= 0)
        {
            done += static_cast<std::size_t>(written);
        }
        else if (errno == EAGAIN || errno == EWOULDBLOCK)
        {
            pollfd wait{STDERR_FILENO, POLLOUT, 0};
            static_cast<void>(::poll(&wait, 1, 100));
        }
        else if (errno != EINTR)
        {
            return;
        }
    }
#endif
}

/// write_stderr_line_locked(), one line at a time. From main: the line is left out if another
/// thread has been in a write to stderr for kStderrWait (stderr is not read).
void write_stderr_line(std::string_view line)
{
    const std::unique_lock lock(shared().stderr_mutex, kStderrWait);
    if (lock.owns_lock())
    {
        write_stderr_line_locked(line);
    }
}

/// A line on stderr from a thread other than main(): nothing once the result has been written
/// (main() may be ending the process). May wait for as long as stderr takes; main waits neither
/// for stderr_mutex without a limit nor, when the process ends, for anything this holds.
void note_from_thread(std::string_view line)
{
    const std::lock_guard lock(shared().stderr_mutex);
    if (!shared().finished.load())
    {
        write_stderr_line_directly(line);
    }
}

/// The other threads write nothing more (the result has been written, or the launcher is ending).
/// If the event stream closed before its result, waits up to kStderrWait for on_events_closed() to
/// finish writing its stderr line before suppressing further thread notes; then waits up to
/// kStderrWait for any other thread already writing to stderr.
void finish_threads()
{
    if (shared().finished.load())
    {
        return;
    }
    const bool on_closed_done =
        shared().events == nullptr || shared().events->wait_on_closed(kStderrWait);
    shared().finished.store(true);
    if (on_closed_done)
    {
        const std::unique_lock lock(shared().stderr_mutex, kStderrWait);
    }
}

/// Ends the process with `code` now, when the result has been written: without the destructors of
/// static objects and without unloading SIL Kit, which a thread of the run still uses
/// (OutcomeClose::not_closed_ms). Nothing else is left to flush: the result and every line on
/// stderr are flushed where they are written, the events by their own thread before the result
/// counts as written; only the profiling trace, which waits for the process's end, is written here.
[[noreturn]] void end_process_at_once(int code)
{
    finish_threads();
    // The profiling trace, if one is taken (docs/internals/trace.md): atexit does not run. Silent:
    // nothing may read stderr any more.
    static_cast<void>(vehicle_sil::trace::flush(vehicle_sil::trace::Errors::Silent));
#ifdef _WIN32
    TerminateProcess(GetCurrentProcess(), static_cast<UINT>(code));
#endif
    std::_Exit(code);
}

/// A line on stderr from main() when stderr may not be read any more (the reader of the events
/// has stopped reading, and stderr may go to the same place): written by a thread of its own, for
/// which main waits kStderrWait at most.
void write_stderr_line_without_waiting(std::string line)
{
    struct Done
    {
        std::mutex mutex;
        std::condition_variable changed;
        bool done = false;
    };
    const auto done = std::make_shared<Done>();
    std::thread([done, line = std::move(line)] {
        {
            const std::lock_guard lock(shared().stderr_mutex);
            write_stderr_line_directly(line);
        }
        const std::lock_guard lock(done->mutex);
        done->done = true;
        done->changed.notify_all();
    }).detach();
    std::unique_lock lock(done->mutex);
    done->changed.wait_for(lock, kStderrWait, [&done] { return done->done; });
}

// --- interrupts and stop requests (run) ---

/// The stop requests of the process (run: those of the run's controls; test:
/// launch::RunLent::stops). The source of a request: a
/// signal (POSIX), a console event + 1 (Windows), or one of runner::stop_source.
constinit runner::StopRequests g_stops;
/// The launcher's end, which the signal/console handlers ask (it passes the request on to the
/// published run's stop requests: g_stops for run and test, active run's stops for serve).
constinit launch::LauncherEnd g_end;
std::atomic<launch::Serve*> g_serve{nullptr};
using runner::stop_source::kEndOfInput;
using runner::stop_source::kOutputClosed;
using runner::stop_source::kStopCommand;
using runner::stop_source_name;

#ifdef _WIN32
std::atomic<HANDLE> g_exiting_event{nullptr};

void signal_exiting() noexcept
{
    if (HANDLE exiting = g_exiting_event.load(std::memory_order_acquire); exiting != nullptr)
    {
        SetEvent(exiting);
    }
}

BOOL WINAPI on_console_event(DWORD event)
{
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT && event != CTRL_CLOSE_EVENT)
    {
        return FALSE;
    }
    // Closing the console is not followed by a second request: it skips the waits at once.
    const int level = event == CTRL_CLOSE_EVENT ? runner::stop_level::kForce : runner::stop_level::kGraceful;
    g_end.request(static_cast<int>(event) + 1, level);
    if (event == CTRL_CLOSE_EVENT)
    {
        // Windows ends the process when this returns: give the run time to end the participants
        // (the job objects end them anyway when the process is gone), waking as soon as main() exits.
        if (HANDLE exiting = g_exiting_event.load(std::memory_order_acquire); exiting != nullptr)
        {
            WaitForSingleObject(exiting, 4000);
        }
        else
        {
            Sleep(4000);
        }
    }
    return TRUE;
}

/// The name of a stop request's source (a console event's code + 1, or one of runner::stop_source).
std::string source_name(int first)
{
    if (first < 0)
    {
        return runner::stop_source_name(first);
    }
    switch (first - 1)
    {
    case CTRL_C_EVENT: return "Ctrl+C";
    case CTRL_BREAK_EVENT: return "Ctrl+Break";
    case CTRL_CLOSE_EVENT: return "console closed";
    default: return "interrupt";
    }
}

void watch_interrupts()
{
    if (g_exiting_event.load(std::memory_order_acquire) == nullptr)
    {
        HANDLE exiting = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        HANDLE expected = nullptr;
        if (exiting != nullptr && !g_exiting_event.compare_exchange_strong(expected, exiting, std::memory_order_acq_rel))
        {
            CloseHandle(exiting);
        }
    }
    SetConsoleCtrlHandler(on_console_event, TRUE);
}

/// A broken pipe is an error of the write, not a signal, on Windows.
void ignore_broken_pipes() {}
#else
void signal_exiting() noexcept {}
/// Only launch::LauncherEnd::request(): lock-free atomics, nothing else (async-signal-safe).
extern "C" void on_signal(int signal)
{
    g_end.request(signal);
}

/// The name of a stop request's source (a signal's number, or one of runner::stop_source).
std::string source_name(int first)
{
    return first < 0 ? runner::stop_source_name(first) : process::signal_name(first);
}

void watch_interrupts()
{
    struct sigaction action{};
    action.sa_handler = on_signal;
    action.sa_flags = SA_RESTART; // a write of the result is not cut short by a second Ctrl+C
    sigemptyset(&action.sa_mask);
    for (const int sig : {SIGINT, SIGTERM, SIGHUP})
    {
        // A signal ignored by whoever started the launcher (nohup: SIGHUP) stays ignored.
        struct sigaction inherited{};
        if (sigaction(sig, nullptr, &inherited) == 0 && inherited.sa_handler == SIG_IGN)
        {
            continue;
        }
        sigaction(sig, &action, nullptr);
    }
}

/// A reader of stdout or stderr that went away (a pipe into head, a GUI that died) must not end
/// the launcher before it has ended the participants: the write fails instead.
void ignore_broken_pipes()
{
    struct sigaction ignore{};
    ignore.sa_handler = SIG_IGN;
    sigemptyset(&ignore.sa_mask);
    sigaction(SIGPIPE, &ignore, nullptr);
}
#endif

std::string interrupt_name() { return source_name(g_stops.first()); }

// --- the events (serve) ---

#ifdef _WIN32
HANDLE g_events_handle = INVALID_HANDLE_VALUE;
#else
int g_events_fd = -1;
#endif

/// Takes the standard output for the events alone: the events go to a copy of it, and the
/// process's standard output becomes its standard error, so that nothing else (a library that
/// prints) can write into the lines of the events. false if there is no standard output.
bool take_stdout_for_events()
{
#ifdef _WIN32
    const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (out == nullptr || out == INVALID_HANDLE_VALUE ||
        !DuplicateHandle(GetCurrentProcess(), out, GetCurrentProcess(), &g_events_handle, 0, FALSE, DUPLICATE_SAME_ACCESS))
    {
        g_events_handle = INVALID_HANDLE_VALUE;
        return false;
    }
    std::fflush(stdout);
    SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
    if (_fileno(stdout) >= 0 && _fileno(stderr) >= 0)
    {
        _dup2(_fileno(stderr), _fileno(stdout));
    }
    return true;
#else
    std::fflush(stdout);
    g_events_fd = ::fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3); // -1 if stdout is closed
    if (g_events_fd < 0)
    {
        return false;
    }
    if (::dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
    {
        const int null = ::open("/dev/null", O_WRONLY | O_CLOEXEC);
        if (null >= 0)
        {
            ::dup2(null, STDOUT_FILENO);
            ::close(null);
        }
    }
    return true;
#endif
}

/// Writes the beginning of `bytes` to the events' output, for the writer thread of the events
/// (launch::EventStream::Write). It blocks while the reader does not read (the stream's watch
/// sees that); an output that does not block and is full is not a closed one: it waits a moment
/// and writes nothing.
launch::EventWrite write_events(std::string_view bytes)
{
    launch::EventWrite out;
#ifdef _WIN32
    DWORD mode = 0;
    if (GetConsoleMode(g_events_handle, &mode))
    {
        // All of it: a console takes UTF-16, and the pieces end between characters.
        static_cast<void>(cli::write_console(g_events_handle, bytes));
        out.bytes = bytes.size();
        return out;
    }
    DWORD written = 0;
    if (!WriteFile(g_events_handle, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr))
    {
        const DWORD error = GetLastError();
        out.failed = true;
        out.error = error == ERROR_BROKEN_PIPE || error == ERROR_NO_DATA
                        ? "the standard output is closed: has their reader gone?"
                        : error == ERROR_OPERATION_ABORTED ? "the write was stopped"
                                                           : "the standard output cannot be written: Windows error " + std::to_string(error);
        return out;
    }
    if (written == 0)
    {
        Sleep(20); // a pipe in no-wait mode that is full
    }
    out.bytes = written;
    return out;
#else
    const ssize_t written = ::write(g_events_fd, bytes.data(), bytes.size());
    if (written >= 0)
    {
        out.bytes = static_cast<std::size_t>(written);
        return out;
    }
    const int error = errno;
    if (error == EAGAIN || error == EWOULDBLOCK)
    {
        // O_NONBLOCK is set on the output (by whoever shares it): until there is room.
        pollfd wait{g_events_fd, POLLOUT, 0};
        static_cast<void>(::poll(&wait, 1, 100));
        return out;
    }
    if (error == EINTR)
    {
        return out;
    }
    out.failed = true;
    out.error = error == EPIPE ? std::string("the standard output is closed: has their reader gone?")
                               : std::string("the standard output cannot be written: ") + std::strerror(error);
    return out;
#endif
}

/// The stream of the events has closed before the result (launch::EventStream::OnClosed, on the
/// stream's watch thread): a stop request (unless one came before), and the one line on stderr
/// that says why.
void on_events_closed(const std::string& reason)
{
    // serve: the launcher ends; the current run, if any, is stopped once.
    if (launch::Serve* const serve = g_serve.load())
    {
        serve->output_closed();
    }
    else
    {
        g_end.mark(kOutputClosed);
    }
#ifdef _WIN32
    CancelIoEx(g_events_handle, nullptr);
#endif
    note_from_thread("vehicle_sil_launch: cannot write the events (" + reason + "): the launcher ends");
}

/// --events-stall-ms: at least this (a reader may stop for a moment), and what fits the clocks.
constexpr std::int64_t kMinEventsStallMs = 1000;
constexpr std::int64_t kMaxEventsStallMs = 86'400'000;

/// The value of --events-stall-ms in `arguments` if it is one the option takes; else the default
/// (the events start before the command line is read as a whole, which then says what is wrong).
std::chrono::milliseconds events_stall_timeout(const std::vector<std::string>& arguments)
{
    for (std::size_t i = 0; i + 1 < arguments.size() && arguments[i] != "--"; ++i)
    {
        if (arguments[i] == "--events-stall-ms")
        {
            const std::string& text = arguments[i + 1];
            char* end = nullptr;
            errno = 0;
            const long long ms = std::strtoll(text.c_str(), &end, 10);
            if (!text.empty() && *end == '\0' && errno == 0 && ms >= kMinEventsStallMs && ms <= kMaxEventsStallMs)
            {
                return std::chrono::milliseconds(ms);
            }
            break;
        }
    }
    return launch::EventStreamOptions{}.stall_timeout;
}

/// Starts the events: hello with the arguments as given and the launcher's `instance`.
/// Null if there is no standard output.
launch::EventStream* start_events(const std::string& file, const std::vector<std::string>& arguments,
                                  const std::string& instance)
{
    if (!take_stdout_for_events())
    {
        return nullptr;
    }
    launch::EventStreamOptions options;
    options.stall_timeout = events_stall_timeout(arguments);
    shared().events = new launch::EventStream(write_events, on_events_closed, options);
#ifdef _WIN32
    const long pid = static_cast<long>(GetCurrentProcessId());
#else
    const long pid = static_cast<long>(::getpid());
#endif
    shared().events->hello(pid, file, arguments, instance);
    return shared().events;
}

// --- the commands on standard input (run --stdin-commands) ---

/// At most this many lines wait in Shared::stdin_notes (more are left out: nobody reads stderr).
constexpr std::size_t kMaxStdinNotes = 1024;

std::string stdin_ignored_line(const runner::Command& command)
{
    return "vehicle_sil_launch: a line of the standard input was ignored: " + command.message;
}

/// Without --events: a line of standard input that was not accepted, as a line on stderr. From
/// the thread that reads standard input, outside every mutex of the run.
void note_stdin_ignored(const runner::Command& command)
{
    note_from_thread(stdin_ignored_line(command));
}

/// note_stdin_ignored() for where nothing may wait (under the time commands' mutex): the line is
/// kept for write_stdin_notes().
void keep_stdin_note(const runner::Command& command)
{
    const std::lock_guard lock(shared().stdin_notes_mutex);
    if (shared().stdin_notes.size() < kMaxStdinNotes)
    {
        shared().stdin_notes.push_back(stdin_ignored_line(command));
    }
}

/// Writes the lines keep_stdin_note() kept, outside the time commands' mutex: `from_main` as
/// write_stderr_line() (main does not wait for stderr without a limit), else as
/// note_from_thread(). The lines of one call keep their order.
void write_stdin_notes(bool from_main)
{
    std::vector<std::string> lines;
    {
        const std::lock_guard lock(shared().stdin_notes_mutex);
        lines.swap(shared().stdin_notes);
    }
    for (const std::string& line : lines)
    {
        from_main ? write_stderr_line(line) : note_from_thread(line);
    }
}

/// Reads standard input to EOF into `input` (shared by run --stdin-commands and serve).
void read_stdin_to_end(launch::CommandInput& input)
{
    char buffer[4096];
    while (true)
    {
#ifdef _WIN32
        const HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
        DWORD got = 0;
        SetLastError(ERROR_SUCCESS);
        if (in == nullptr || in == INVALID_HANDLE_VALUE)
        {
            break;
        }
        const BOOL ok = ReadFile(in, buffer, sizeof(buffer), &got, nullptr);
        if (!ok || got == 0)
        {
            // A console's read that Ctrl+C or Ctrl+Break interrupted is no end of input (the
            // console event is the stop request).
            DWORD mode = 0;
            if (GetLastError() == ERROR_OPERATION_ABORTED && GetConsoleMode(in, &mode))
            {
                Sleep(20);
                continue;
            }
            break;
        }
#else
        const ssize_t got = ::read(STDIN_FILENO, buffer, sizeof(buffer));
        if (got < 0 && errno == EINTR)
        {
            continue;
        }
        if (got <= 0)
        {
            break;
        }
#endif
        input.append(std::string_view(buffer, static_cast<std::size_t>(got)));
    }
    input.finish();
}

/// Reads standard input to its end on a thread of its own (run --stdin-commands): a line on
/// stderr for one that was not accepted (a time command's from the controls' observer, which also
/// has the answer of one that waited for the run to read its configuration); a stop as one Ctrl+C.
/// Its end is a stop unless one was requested before.
void start_reading_commands()
{
    // Once: a second reader would take lines of the same standard input.
    static std::atomic<bool> started{false};
    if (started.exchange(true))
    {
        return;
    }
    std::thread([] {
        // Never null: the reader starts from the phase observer of these controls, which are set
        // before the run begins.
        runner::RunControls* controls = shared().controls;
        launch::CommandInput input([controls](const runner::Command& command) {
            if (command.is_time() || command.is_stop())
            {
                static_cast<void>(command.is_stop()
                                      ? controls->time().apply(command, "stdin", [] { g_stops.request(kStopCommand); })
                                      : controls->time().apply(command, "stdin"));
                write_stdin_notes(false);
                return;
            }
            note_stdin_ignored(command);
        });
        read_stdin_to_end(input);
        static_cast<void>(g_stops.request_first(kEndOfInput, [] {}));
        if (controls != nullptr)
        {
            controls->publish();
        }
    }).detach();
}

/// serve: reads standard input to its end on a thread of its own and hands every line to `serve`
/// (`serve` outlives the process).
void start_reading_serve_commands(launch::Serve* serve)
{
    static std::atomic<bool> started{false};
    if (started.exchange(true))
    {
        return;
    }
    std::thread([serve] {
        launch::CommandInput input(launch::CommandInput::Serve{}, [serve](const launch::ServeCommand& line) { serve->command(line); });
        read_stdin_to_end(input);
        serve->end_of_input();
    }).detach();
}

// --- output ---

int write_or_fail(const std::string& text, int code)
{
    if (!write_stdout(text))
    {
        std::fputs("error: cannot write the result to the standard output (is it closed, or the disk full?)\n", stderr);
        return cli::kExitSetupFailed;
    }
    return code;
}

/// Writes a startup usage/internal error result event on `serve`'s event stream (`launcher_ends: true`).
int write_serve_error_event(launch::EventStream& events, const launch::RunReport& report, int code)
{
    const int requests = g_end.count();
    const bool written = events.result(
        launch::format_result_event(report, true),
        [requests] { return g_end.count() > std::min(requests, runner::stop_level::kGraceful); });
    finish_threads();
    if (!written && report.result() != launch::RunResult::Interrupted)
    {
        // stderr may go where the events go: not read either.
        write_stderr_line_without_waiting("error: cannot write the result to the standard output (" + events.close_reason() + ")");
        return cli::kExitSetupFailed;
    }
    return code;
}

void write_usage_stderr(const std::vector<config::Finding>& errors, Subcommand subcommand, const std::string& file = {})
{
    for (const auto& error : errors)
    {
        if (error.code == "usage")
        {
            write_stderr_line("error: " + error.message);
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
            write_stderr_line(line);
        }
        std::size_t pos = 0;
        while (pos < error.detail.size())
        {
            const std::size_t nl = error.detail.find('\n', pos);
            const std::size_t end = nl == std::string::npos ? error.detail.size() : nl;
            write_stderr_line("    " + error.detail.substr(pos, end - pos));
            pos = nl == std::string::npos ? error.detail.size() : nl + 1;
        }
    }
    write_stderr_line(usage_hint(subcommand));
}

/// A wrong command line: each error and a concise usage hint on stderr; with --json also the JSON
/// (result "usage") on stdout, with serve the result event, so that a program that reads it gets an
/// answer. `file`: the configuration file if the arguments name one, else "" (null in the JSON).
/// `variants`: the variants the file defines, if it was read (the JSON lists what --variant takes).
int usage_error(const std::vector<config::Finding>& errors, bool json, Subcommand subcommand, const std::string& file,
                launch::EventStream* events, const std::vector<std::string>& variants = {})
{
    write_usage_stderr(errors, subcommand, file);
    if (events != nullptr)
    {
        return write_serve_error_event(*events, launch::usage_run_report(file, errors, variants), cli::kExitUsage);
    }
    return json ? write_or_fail(launch::format_usage_json(command_kind(subcommand), file, errors, variants), cli::kExitUsage)
                : cli::kExitUsage;
}

int usage_error(const std::string& message, bool json, Subcommand subcommand, const std::string& file, launch::EventStream* events)
{
    return usage_error({config::Finding{config::Severity::Error, "usage", message, 0, "", ""}}, json, subcommand, file, events);
}

/// What is wrong with the file of --request: every error of it, for usage_error().
struct RequestFileError
{
    std::vector<config::Finding> findings;
};

/// --request <file>: the request file, which the arguments are laid over. Without the option
/// there is none, and a request is the arguments alone.
struct RequestArgument
{
    std::optional<launch::RequestFile> file{};
    /// --time-policy is given: it wins over the file's, also as realtime.
    bool time_policy_given = false;

    /// `arguments` with what the file adds (launch::with_request_file()).
    [[nodiscard]] launch::RunRequest over(const launch::RunRequest& arguments) const
    {
        if (!file)
        {
            return arguments;
        }
        launch::RunRequest request = launch::with_request_file(arguments, *file, time_policy_given);
        if (!request.intent.connect.empty())
        {
            request.host.tool_directory = process::current_executable().parent_path();
        }
        return request;
    }
};

/// Reads the file of --request, if the option is given. Only this file: none is looked for.
/// Throws RequestFileError with what is wrong with it.
RequestArgument read_request_argument(const cli::Args& args)
{
    RequestArgument out;
    if (!args.has("request"))
    {
        return out;
    }
    const std::string name = args.str("request", "");
    if (name.empty())
    {
        throw cli::UsageError("--request needs a request file: --request <file>.json");
    }
    std::string text;
    if (const std::string problem = launch::read_request_file_text(process::path_from_utf8(name), text); !problem.empty())
    {
        config::Finding finding{config::Severity::Error, "usage", "--request " + name + ": " + problem, 0, "", ""};
        finding.file = name;
        throw RequestFileError{{std::move(finding)}};
    }
    launch::RequestFileRead read = launch::read_request_file(text, name);
    if (!read.file)
    {
        throw RequestFileError{std::move(read.findings)};
    }
    out.file = std::move(read.file);
    out.time_policy_given = args.has("time-policy");
    return out;
}

/// Refuses the first rule of the request that its fields so far break (launch::validate_request()).
/// Called where the arguments are read in the order the user's mistakes are reported in: a rule
/// whose fields are not read yet does not fire. With a request file (`asked`) nothing is judged
/// here: the file gives fields too, so the rules wait until every argument is read
/// (whole_request()).
void require_valid(const launch::RunRequest& request, launch::RequestCommand command, const RequestArgument& asked = {})
{
    if (asked.file)
    {
        return;
    }
    const std::vector<config::Finding> findings = launch::validate_request(request, command);
    if (!findings.empty())
    {
        throw cli::UsageError(findings.front().message);
    }
}

/// The request of the command once every argument is read: `arguments` over the request file, if
/// there is one, judged as a whole (launch::validate_request(); the first rule broken is refused).
launch::RunRequest whole_request(const launch::RunRequest& arguments, launch::RequestCommand command,
                                 const RequestArgument& asked)
{
    if (!asked.file)
    {
        return arguments; // judged as the arguments were read (require_valid())
    }
    launch::RunRequest request = asked.over(arguments);
    const std::vector<config::Finding> findings = launch::validate_request(request, command);
    if (!findings.empty())
    {
        throw cli::UsageError(findings.front().message);
    }
    return request;
}

void read_speed(const cli::Args& args, launch::RunIntent& intent)
{
    if (args.has("speed"))
    {
        std::optional<double> speed;
        if (!config::parse_speed(args.str("speed", ""), speed))
        {
            throw cli::UsageError("--speed must be a number of simulation seconds per wall-clock second from 0.000001 to "
                                  "1000000 (1: real time, 2: twice as fast) or max (as fast as possible), not '" +
                                  args.str("speed", "") + "'");
        }
        intent.speed.emplace(speed);
    }
}

/// What check, run and test share: the configuration file and the arguments that say what to run.
launch::RunRequest read_request(const cli::Args& args, launch::RequestCommand command, const RequestArgument& asked = {})
{
    const bool isTest = command == launch::RequestCommand::Test;
    const std::string name = isTest ? "test" : command == launch::RequestCommand::Run ? "run" : "check";
    const auto& positionals = args.positionals();
    if (positionals.size() != 1)
    {
        if (isTest)
        {
            throw cli::UsageError(positionals.empty()
                                      ? "test needs the configuration file: vehicle_sil_launch test <file> --scenarios <directory "
                                        "or files> (the file comes before --scenarios, which takes every path after it; or "
                                        "last, after --)"
                                      : "test takes one configuration file, not " + std::to_string(positionals.size()) +
                                            ": the scenarios come after --scenarios");
        }
        throw cli::UsageError(positionals.empty()
                                  ? name + " needs the configuration file: vehicle_sil_launch " + name + " <file>"
                                  : name + " takes one file, not " + std::to_string(positionals.size()));
    }
    launch::RunRequest request;
    launch::RunIntent& intent = request.intent;
    launch::RunHost& host = request.host;
    host.describe_timeout = args.millis("describe-timeout-ms", host.describe_timeout);
    if (host.describe_timeout.count() == 0)
    {
        throw cli::UsageError("--describe-timeout-ms must be at least 1");
    }
    const auto ms = [&args](const char* option, std::int64_t otherwise, std::int64_t min) {
        const auto count = args.millis(option, std::chrono::milliseconds(otherwise)).count();
        if (count < min || count > config::kMaxMillis)
        {
            throw cli::UsageError("--" + std::string(option) + " must be between " + std::to_string(min) + " and " +
                                  std::to_string(config::kMaxMillis));
        }
        return static_cast<std::int64_t>(count);
    };
    if (args.has("stop-at-ms"))
    {
        intent.stop_at_ms = ms("stop-at-ms", 0, 1);
    }
    if (args.has("late-tolerance-ms"))
    {
        intent.late_tolerance_ms = ms("late-tolerance-ms", 0, 0);
    }
    if (args.has("record-after-fail-ms"))
    {
        const auto count = args.millis("record-after-fail-ms", std::chrono::milliseconds(0)).count();
        if (count < 1 || count > launch::kMaxRecordAfterFailMs)
        {
            throw cli::UsageError("--record-after-fail-ms must be between 1 and " +
                                  std::to_string(launch::kMaxRecordAfterFailMs));
        }
        intent.record_after_fail_ms = static_cast<std::int64_t>(count);
    }
    host.start_timeout_ms = ms("participant-start-timeout-ms", host.start_timeout_ms, 1);
    host.stop_timeout_ms = ms("participant-stop-timeout-ms", host.stop_timeout_ms, 1);
    intent.strict = args.flag("strict");
    intent.record_events = args.flag("record-events");
    intent.record_can = args.flag("record-can");
    intent.disable = args.all("disable");
    intent.enable = args.all("enable");
    intent.manual = args.all("manual");
    intent.record = args.all("record");
    if (args.has("variant") && !isTest) // test: each of its --variant, in test()
    {
        intent.variant = args.str("variant", "");
        if (intent.variant->empty())
        {
            throw cli::UsageError("--variant needs the name of a variant of the file");
        }
    }
    for (const std::string& given : args.all("param"))
    {
        // <name>=<value>; the value is the rest, also with a '=' in it, also empty.
        const auto equals = given.find('=');
        config::ParamValue param;
        param.name = given.substr(0, equals);
        param.source = config::ParamSource::CommandLine;
        param.from_cli = true;
        if (equals == std::string::npos || !config::is_param_name(param.name))
        {
            throw cli::UsageError("--param " + given + ": write --param <name>=<value> (the name as the scenario has it in "
                                  "${<name>}: letters, digits and _), e.g. --param idle_rpm=650");
        }
        param.text = given.substr(equals + 1);
        for (const config::ParamValue& before : intent.params)
        {
            if (before.name == param.name)
            {
                throw cli::UsageError("--param " + param.name + " is given twice (" + before.text + " and " + param.text +
                                      "): give each parameter one value");
            }
        }
        intent.params.push_back(std::move(param));
    }
    // Given, not yet checked for a value: its error comes after the ones of --connect and --time-policy.
    if (args.has("scenario"))
    {
        intent.scenario = args.str("scenario", "");
    }
    if (!isTest && args.has("case")) // test: each of its --case, in test()
    {
        intent.scenario_case = args.str("case", "");
    }
    require_valid(request, command, asked);
    for (const std::string& given : args.all("connect"))
    {
        std::optional<config::ConnectRequest> connect = config::parse_connect(given);
        if (!connect)
        {
            throw cli::UsageError("--connect " + given +
                                  ": write --connect <network>=<target>, the network as the file names it, e.g. --connect "
                                  "\"ETH_EXT=vEthernet (A)\" (none as the target: SIL Kit only)");
        }
        for (const config::ConnectRequest& before : intent.connect)
        {
            if (before.network == connect->network)
            {
                throw cli::UsageError("--connect " + connect->network + " is given twice (" + before.target + " and " +
                                      connect->target + "): connect each network once");
            }
        }
        intent.connect.push_back(std::move(*connect));
    }
    if (!intent.connect.empty())
    {
        host.tool_directory = process::current_executable().parent_path();
    }
    if (args.has("time-policy"))
    {
        const std::optional<config::TimePolicy> policy = config::time_policy_named(args.str("time-policy", ""));
        if (!policy)
        {
            throw cli::UsageError("--time-policy must be realtime (a run that is connected outside the simulation goes at "
                                  "speed 1; the default) or free (its speed and time can be changed), not '" +
                                  args.str("time-policy", "") + "'");
        }
        intent.time_policy = *policy;
    }
    if (intent.scenario)
    {
        if (intent.scenario->empty())
        {
            throw cli::UsageError("--scenario needs a scenario file");
        }
    }
    if (intent.scenario_case && intent.scenario_case->empty())
    {
        throw cli::UsageError("--case needs the name of a case of the scenario");
    }
    // What a check reads instead of the file and the executables (validate_request(): check only).
    host.config_from_stdin = args.flag("text-from-stdin");
    host.descriptions = args.str("descriptions", "");
    host.write_descriptions = args.str("write-descriptions", "");
    host.compare_commands = args.str("compare-commands", "");
    require_valid(request, command, asked);
    for (const std::string option : {"descriptions", "write-descriptions"})
    {
        if (args.has(option) && args.str(option, "").empty())
        {
            throw cli::UsageError("--" + option + " needs a file: --" + option + " <file>.json");
        }
    }
    if (args.has("compare-commands") && host.compare_commands.empty())
    {
        throw cli::UsageError("--compare-commands needs a file: --compare-commands <configuration file>");
    }
    host.config = positionals[0];
    return request;
}

int check(const cli::Args& args)
{
    if (args.flag("events"))
    {
        throw cli::UsageError("--events is not for check: check starts no participant");
    }
    if (args.has("events-stall-ms"))
    {
        throw cli::UsageError("--events-stall-ms is for serve, not for check");
    }
    for (const char* runOnly : {"log-dir", "timeout-ms", "stdin-commands", "start-paused",
                                "control", "control-credentials", "control-tls-cert", "control-tls-key", "control-audit-log",
                                "timeline", "control-metrics"})
    {
        if (args.has(runOnly) || args.flag(runOnly))
        {
            throw cli::UsageError("--" + std::string(runOnly) + " is for run: check starts no participant");
        }
    }
    if (args.has("external-registry"))
    {
        throw cli::UsageError("--external-registry is for run, serve and test: check starts no participant");
    }
    if (args.flag("once"))
    {
        throw cli::UsageError("--once is for serve: check starts no participant");
    }
    if (args.flag("file-only") && args.flag("text-from-stdin"))
    {
        throw cli::UsageError("--file-only cannot be used with --text-from-stdin: --file-only reads the configuration file itself");
    }
    const RequestArgument asked = read_request_argument(args);
    launch::RunRequest request = read_request(args, launch::RequestCommand::Check, asked);
    read_speed(args, request.intent);
    request = whole_request(request, launch::RequestCommand::Check, asked);
    launch::CheckOptions options;
    options.file_only = args.flag("file-only");
    options.trace_enabled = vehicle_sil::trace::enabled();
    const launch::Checked report = launch::check_file(request, options);
    if (report.usage)
    {
        write_usage_stderr(report.findings, Subcommand::Check, report.file);
        return args.flag("json") ? write_or_fail(launch::format_json(report), cli::kExitUsage) : cli::kExitUsage;
    }
    return write_or_fail(args.flag("json") ? launch::format_json(report) : launch::format_text(report), launch::check_exit_code(report));
}

/// `connections [--json] [--network <name>] <file>`.
int connections(const cli::Args& args)
{
    if (args.has("variant"))
    {
        throw cli::UsageError("connections takes no --variant: every variant has the networks of the file, so leave it out");
    }
    const auto& positionals = args.positionals();
    if (positionals.size() != 1)
    {
        throw cli::UsageError(positionals.empty()
                                  ? "connections needs the configuration file: vehicle_sil_launch connections <file>"
                                  : "connections takes one file, not " + std::to_string(positionals.size()));
    }
    launch::ConnectionsOptions options;
    if (args.has("network"))
    {
        options.network = args.str("network", "");
        if (options.network->empty())
        {
            throw cli::UsageError("--network needs the name of a network of the file");
        }
    }
    options.tool_directory = process::current_executable().parent_path();
    options.request = read_request_argument(args).file;
    const std::string& file = positionals[0];
    const launch::ConnectionsReport report = launch::list_connections(process::path_from_utf8(file), file, options);
    if (report.usage)
    {
        return usage_error(report.findings, args.flag("json"), Subcommand::Connections, file, nullptr);
    }
    return write_or_fail(args.flag("json") ? launch::format_connections_json(report) : launch::format_connections_text(report),
                         report.exit_code());
}

/// --control and its files, as given: the run reads and checks them (launch::run_file()), and a
/// value that is wrong comes back as a usage error of the run.
void read_control(const cli::Args& args, launch::RunHost& host)
{
    launch::ControlHost& server = host.control.emplace();
    server.listen = args.str("control", "");
    server.credentials = args.str("control-credentials", "");
    server.tls_cert = args.str("control-tls-cert", "");
    server.tls_key = args.str("control-tls-key", "");
    server.audit_log = args.str("control-audit-log", "");
}

int run(const cli::Args& args, std::string& active_control_metrics, std::optional<std::string>& active_variant)
{
    if (args.flag("file-only"))
    {
        throw cli::UsageError("--file-only is for check: run starts the simulation");
    }
    if (args.flag("events"))
    {
        throw cli::UsageError("--events is not for run: use vehicle_sil_launch serve --once or vehicle_sil_launch serve");
    }
    if (args.has("events-stall-ms"))
    {
        throw cli::UsageError("--events-stall-ms is for serve, not for run");
    }
    if (args.flag("once"))
    {
        throw cli::UsageError("--once is for serve, not for run");
    }
    const RequestArgument asked = read_request_argument(args);
    launch::RunRequest request = read_request(args, launch::RequestCommand::Run, asked);
    launch::RunHost& host = request.host;
    if (args.has("log-dir") && args.str("log-dir", "").empty())
    {
        throw cli::UsageError("--log-dir needs a directory");
    }
    if (args.has("log-dir"))
    {
        host.log_dir = process::path_from_utf8(args.str("log-dir", ""));
    }
    if (args.has("timeline"))
    {
        host.timeline = args.str("timeline", "");
        if (host.timeline.empty())
        {
            throw cli::UsageError("--timeline needs a file to write: --timeline <file>.json");
        }
        require_valid(request, launch::RequestCommand::Run, asked);
    }
    if (args.has("control-metrics"))
    {
        host.control_metrics = args.str("control-metrics", "");
        if (host.control_metrics.empty())
        {
            throw cli::UsageError("--control-metrics needs a file to write: --control-metrics <file>.json");
        }
        require_valid(request, launch::RequestCommand::Run, asked);
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        host.external_registry_uri = uri;
    }
    if (args.has("timeout-ms"))
    {
        host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }

    read_speed(args, request.intent);
    const bool control = args.has("control");
    for (const char* option : {"control-credentials", "control-tls-cert", "control-tls-key", "control-audit-log"})
    {
        if (args.has(option) && !control)
        {
            throw cli::UsageError("--" + std::string(option) + " is for --control: without it there is no control server");
        }
    }
#ifndef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
    if (control)
    {
        throw cli::UsageError("--control needs a vehicle_sil_launch built with the control server: configure with "
                              "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON (it needs gRPC) and build again; `vehicle_sil_launch "
                              "version --json` lists control-server in its features when it has it (docs/control-api.md)");
    }
#endif
    if (control)
    {
        read_control(args, host);
        // The run's ID, as serve would give its first run: a client may name it (Ping tells it), and
        // one that names another run is refused; one that names none is taken.
        host.control->run_id = launch::new_launcher_instance() + "-1";
        host.control->run_id_required = false;
    }
    host.stdin_commands = args.flag("stdin-commands");
    request.intent.start_paused = args.flag("start-paused");
    require_valid(request, launch::RequestCommand::Run, asked);
    // From here on the request is the whole of it: the arguments over the file of --request,
    // judged now that the fields the rules need (--stdin-commands, --control) are read.
    request = whole_request(request, launch::RequestCommand::Run, asked);
    if (!request.host.control_metrics.empty() && args.has("request"))
    {
        const std::string request_file = args.str("request", "");
        if (launch::same_file_path(process::path_from_utf8(request.host.control_metrics),
                                   process::path_from_utf8(request_file)))
        {
            throw cli::UsageError("--control-metrics cannot write to the same file as --request (" + request_file +
                                  "): choose a different output path");
        }
    }
    runner::RunObservers watching;
    launch::RunLent lent;
    g_end.publish(&g_stops);
    watch_interrupts();
    // The answers of commands that waited for the configuration are kept (keep_stdin_note()):
    // they are written before the run's next line, and after the run. Like the line itself,
    // this does not wait for stderr without a limit.
    watching.write_line = [](std::string_view line) {
        write_stdin_notes(true);
        write_stderr_line(line);
    };
    if (host.stdin_commands || control)
    {
        // The controls of this run, on the stop requests of the process. Never destroyed: the
        // reader of stdin may use them until the process ends.
        runner::RunControls::Observers observers;
        // The reader of standard input starts when the run begins its check, the first thing a
        // run tells: before any --describe, so that a command given at once is read while the
        // check runs. A run that is refused before its check (--control with a value that is
        // wrong) reads no command.
        const bool reads_commands = host.stdin_commands;
        observers.on_phase = [reads_commands](runner::Phase phase) {
            if (phase == runner::Phase::Checking && reads_commands)
            {
                start_reading_commands();
            }
        };
        // No event says what became of a command: a refused one of standard input is a line,
        // written once the time commands' mutex is left (this is called under it).
        observers.on_command = [](const runner::Command& command, std::string_view source) {
            if (!command.accepted && source == "stdin")
            {
                keep_stdin_note(command);
            }
        };
        shared().controls = new runner::RunControls(g_stops, request.intent.start_paused, std::move(observers),
                                                    request.intent.scenario.has_value());
        // The state names the first stop request as the result does.
        shared().controls->set_stop_name(interrupt_name);
        // Without --control nothing can send a write: the state says so.
        shared().controls->set_control_server(control);
        lent.controls = shared().controls;
    }
    else
    {
        lent.stops = &g_stops;
    }
    watching.interrupt_name = interrupt_name;
    // With --control, the run's control server has ended when this returns: every call of a client
    // has ended (a watch, a wait), none comes any more, and its audit log is complete. The report
    // holds what is left of it, which goes after the result is written: when this function
    // returns, or below, before the process is ended at once.
    active_control_metrics = request.host.control_metrics;
    active_variant = request.intent.variant;
    launch::RunReport report = launch::run_file(request, watching, lent);
    active_control_metrics.clear();
    write_stdin_notes(true); // before the result
    if (report.check.usage)
    {
        write_usage_stderr(report.check.findings, Subcommand::Run, report.check.file);
        return args.flag("json") ? write_or_fail(launch::format_run_json(report), cli::kExitUsage) : cli::kExitUsage;
    }
    int code = write_or_fail(args.flag("json") ? launch::format_run_json(report) : launch::format_run_text(report),
                             report.exit_code());
    if (!report.control_metrics_error.empty())
    {
        write_stderr_line("error: cannot write control metrics to " + request.host.control_metrics + ": " +
                          report.control_metrics_error);
        if (code == cli::kExitOk)
        {
            code = cli::kExitSetupFailed;
        }
    }
    if (report.run && report.run->close.not_closed_ms)
    {
        report.ended_control_server.reset(); // the hub stays, with the thread that was left closing
        end_process_at_once(code);
    }
    return code;
}

int serve(const cli::Args& args, launch::EventStream* events, const std::string& instance)
{
    const bool once = args.flag("once");
    if (vehicle_sil::trace::enabled() && !once)
    {
        const auto& pos = args.positionals();
        const std::string file = pos.size() == 1 ? pos[0] : std::string{};
        return usage_error({config::Finding{config::Severity::Error,
                                            "trace-enabled",
                                            "serve does not run with VEHICLE_SIL_TRACE set: tracing keeps per-run trace rings in the "
                                            "resident launcher and grows memory with every run; trace one run with `vehicle_sil_launch "
                                            "run` or `vehicle_sil_launch serve --once` instead (unset VEHICLE_SIL_TRACE to use serve)",
                                            0,
                                            "",
                                            ""}},
                           false, Subcommand::Serve, file, events);
    }
    for (const char* perRun : {"scenario", "case", "variant", "param", "speed", "strict", "start-paused", "stop-at-ms",
                               "late-tolerance-ms", "disable", "enable", "manual", "record", "record-after-fail-ms",
                               "record-events", "record-can", "connect", "time-policy", "request"})
    {
        if (args.has(perRun) || args.flag(perRun))
        {
            throw cli::UsageError("--" + std::string(perRun) +
                                  " is per-run, not for serve: put it in a run command's request file "
                                  "({\"command\":\"run\",\"request\":\"<file>.json\"})");
        }
    }
    if (args.has("timeline"))
    {
        throw cli::UsageError("--timeline is per-run, not for serve: give \"timeline\" in the run command "
                              "({\"command\":\"run\",\"request\":\"<file>.json\",\"timeline\":\"<file>.json\"})");
    }
    if (args.has("control-metrics"))
    {
        throw cli::UsageError("--control-metrics is for run, not for serve: use vehicle_sil_launch run "
                              "--control-metrics <file> to record Control Hub transport metrics");
    }
    for (const char* alwaysOn : {"events", "stdin-commands"})
    {
        if (args.flag(alwaysOn))
        {
            throw cli::UsageError("--" + std::string(alwaysOn) +
                                  " is not for serve: serve always writes events on stdout and reads commands from stdin");
        }
    }
    for (const char* other : {"json", "file-only", "text-from-stdin", "descriptions", "write-descriptions", "compare-commands"})
    {
        if (args.has(other) || args.flag(other))
        {
            throw cli::UsageError("--" + std::string(other) + " is not for serve");
        }
    }
    const auto& positionals = args.positionals();
    if (positionals.size() != 1)
    {
        throw cli::UsageError(positionals.empty()
                                  ? "serve needs the configuration file: vehicle_sil_launch serve <file>"
                                  : "serve takes one file, not " + std::to_string(positionals.size()));
    }
    launch::RunRequest base;
    launch::RunHost& host = base.host;
    host.config = positionals[0];
    host.tool_directory = process::current_executable().parent_path();
    host.stdin_commands = true;
    host.describe_timeout = args.millis("describe-timeout-ms", host.describe_timeout);
    if (host.describe_timeout.count() == 0)
    {
        throw cli::UsageError("--describe-timeout-ms must be at least 1");
    }
    const auto ms = [&args](const char* option, std::int64_t otherwise, std::int64_t min) {
        const auto count = args.millis(option, std::chrono::milliseconds(otherwise)).count();
        if (count < min || count > config::kMaxMillis)
        {
            throw cli::UsageError("--" + std::string(option) + " must be between " + std::to_string(min) + " and " +
                                  std::to_string(config::kMaxMillis));
        }
        return static_cast<std::int64_t>(count);
    };
    host.start_timeout_ms = ms("participant-start-timeout-ms", host.start_timeout_ms, 1);
    host.stop_timeout_ms = ms("participant-stop-timeout-ms", host.stop_timeout_ms, 1);
    if (args.has("log-dir"))
    {
        const std::string dir = args.str("log-dir", "");
        if (dir.empty())
        {
            throw cli::UsageError("--log-dir needs a directory");
        }
        host.log_dir = process::path_from_utf8(dir);
    }
    if (args.has("events-stall-ms"))
    {
        const auto stall = static_cast<std::int64_t>(args.millis("events-stall-ms", std::chrono::milliseconds(0)).count());
        if (stall < kMinEventsStallMs || stall > kMaxEventsStallMs)
        {
            throw cli::UsageError("--events-stall-ms must be from " + std::to_string(kMinEventsStallMs) + " to " +
                                  std::to_string(kMaxEventsStallMs));
        }
    }
    if (args.has("timeout-ms"))
    {
        host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        host.external_registry_uri = uri;
    }
    const bool control = args.has("control");
    for (const char* option : {"control-credentials", "control-tls-cert", "control-tls-key", "control-audit-log"})
    {
        if (args.has(option) && !control)
        {
            throw cli::UsageError("--" + std::string(option) + " is for --control: without it there is no control server");
        }
    }
#ifndef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
    if (control)
    {
        throw cli::UsageError("--control needs a vehicle_sil_launch built with the control server: configure with "
                              "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON (it needs gRPC) and build again; `vehicle_sil_launch "
                              "version --json` lists control-server in its features when it has it (docs/control-api.md)");
    }
#endif
    if (control)
    {
        read_control(args, host);
    }
    watch_interrupts();
    launch::ServeOptions options;
    options.base = std::move(base);
    options.instance = instance;
    options.source_name = source_name;
    options.trace_enabled = vehicle_sil::trace::enabled();
    options.single_run = once;
    // Never destroyed: the detached stdin reader and the events' watch thread may call into it until the process ends.
    auto* const server = new launch::Serve(*events, g_end, std::move(options));
    g_serve.store(server);
    start_reading_serve_commands(server);
    const launch::ServeEnd ended = server->run();
    if (once && ended.code == cli::kExitSetupFailed && events->closed())
    {
        write_stderr_line_without_waiting("error: cannot write the result to the standard output (" + events->close_reason() + ")");
    }
    if (ended.at_once)
    {
        end_process_at_once(ended.code);
    }
    return ended.code;
}

/// "--scenarios a b c" as "--scenarios a --scenarios b --scenarios c" (test): --scenarios takes
/// every argument after it up to the next option or "--", so that a shell's list of files
/// (scenarios/*.yaml) can follow it.
std::vector<std::string> spread_scenarios(const std::vector<std::string>& arguments)
{
    std::vector<std::string> out;
    bool ended = false;   // after "--"
    bool listing = false; // after --scenarios and its first path
    for (std::size_t i = 0; i < arguments.size(); ++i)
    {
        const std::string& a = arguments[i];
        if (ended)
        {
            out.push_back(a);
        }
        else if (a == "--")
        {
            ended = true;
            out.push_back(a);
        }
        else if (a == "--scenarios")
        {
            out.push_back(a);
            listing = i + 1 < arguments.size() && arguments[i + 1].substr(0, 2) != "--";
            if (listing)
            {
                out.push_back(arguments[++i]);
            }
        }
        else if (a.substr(0, 2) == "--")
        {
            listing = false;
            out.push_back(a);
        }
        else
        {
            if (listing)
            {
                out.emplace_back("--scenarios");
            }
            out.push_back(a);
        }
    }
    return out;
}

int test(const cli::Args& args)
{
    if (args.flag("file-only"))
    {
        throw cli::UsageError("--file-only is for check, not for test");
    }
    if (args.flag("events"))
    {
        throw cli::UsageError("--events is not for test: use vehicle_sil_launch serve --once or vehicle_sil_launch serve");
    }
    if (args.has("events-stall-ms"))
    {
        throw cli::UsageError("--events-stall-ms is for serve, not for test");
    }
    if (args.flag("once"))
    {
        throw cli::UsageError("--once is for serve, not for test");
    }
    if (args.has("scenario"))
    {
        throw cli::UsageError("--scenario is for check and run: test takes its scenarios with --scenarios <directory or files>");
    }
    if (args.has("connect"))
    {
        throw cli::UsageError("--connect is not for test: test is made for runs that go as fast as possible, one after the "
                              "other, and a real bus does not wait for the virtual time; for a test with a device, run one scenario: vehicle_sil_launch "
                              "run --scenario <scenario> --speed 1 --strict --connect <network>=<target> <file>");
    }
    const RequestArgument asked = read_request_argument(args);
    if (asked.file)
    {
        for (const auto& field : asked.file->fields)
        {
            if (field != "stop_at_ms" && field != "late_tolerance_ms")
            {
                throw cli::UsageError("test --request takes only stop_at_ms and late_tolerance_ms; it selects its own runs");
            }
        }
    }
    if (args.has("control-metrics"))
    {
        throw cli::UsageError("--control-metrics is for run, not for test (which runs multiple simulations into one "
                              "summary): run one simulation with vehicle_sil_launch run --control-metrics <file>");
    }
    for (const char* runOnly : {"log-dir", "stdin-commands", "speed", "start-paused", "manual", "record",
                                "record-after-fail-ms", "record-events", "record-can", "control", "control-credentials", "control-tls-cert",
                                "control-tls-key", "control-audit-log", "timeline"})
    {
        if (args.has(runOnly) || args.flag(runOnly))
        {
            throw cli::UsageError("--" + std::string(runOnly) +
                                  " is for run, not for test (which runs one simulation after the other, each as fast as "
                                  "possible, or at speed 1 if a role: bridge participant connects it outside the "
                                  "simulation): to use it, run one scenario with vehicle_sil_launch run --scenario <file>");
        }
    }
    launch::RunRequest request = whole_request(read_request(args, launch::RequestCommand::Test, asked),
                                               launch::RequestCommand::Test, asked);
    const std::string& file = request.host.config;
    const bool json = args.flag("json");
    launch::TestOptions options;
    options.variants = args.all("variant");
    for (const std::string& variant : options.variants)
    {
        if (variant.empty())
        {
            throw cli::UsageError("--variant needs the name of a variant of the file");
        }
    }
    options.cases = args.all("case");
    for (const std::string& scenarioCase : options.cases)
    {
        if (scenarioCase.empty())
        {
            throw cli::UsageError("--case needs the name of a case of a scenario");
        }
    }
    options.fail_fast = args.flag("fail-fast");
    if (args.has("timeout-ms"))
    {
        request.host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (request.host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        request.host.external_registry_uri = uri;
    }
    const std::vector<std::string> given = args.all("scenarios");
    if (given.empty())
    {
        throw cli::UsageError("test needs the scenarios to run: give --scenarios <directory> (every .yaml, .yml and .json "
                              "file directly in it) or --scenarios <file>... after the configuration file");
    }
    launch::ScenarioList list = launch::list_scenarios(given);
    if (!list.errors.empty())
    {
        return usage_error(list.errors, json, Subcommand::Test, file, nullptr);
    }
    options.scenarios = std::move(list.scenarios);
    // As fast as possible, whatever the file says (at speed 1 with the time lock): a default, not
    // a speed the user asked for, which the check would refuse with the time lock.
    request.intent.speed.emplace(std::optional<double>{});
    options.fastest_by_default = true;
    options.request = request;
    g_end.publish(&g_stops);
    watch_interrupts();
    options.observers.write_line = write_stderr_line;
    options.lent.stops = &g_stops;
    options.observers.interrupt_name = interrupt_name;
    if (vehicle_sil::trace::enabled())
    {
        // One file holds the runs of every scenario, their virtual times from 0 each, and the rings of
        // the threads of every run stay until the end (docs/internals/trace.md).
        write_stderr_line("vehicle-sil trace: test runs every scenario in this one process, so its trace mixes them and "
                          "scripts/trace-report.py refuses it. Trace one scenario with `run --scenario` instead.");
    }
    const launch::TestReport report = launch::test_file(options);
    if (report.usage)
    {
        return usage_error(report.findings, json, Subcommand::Test, file, nullptr);
    }
    const int code = write_or_fail(json ? launch::format_test_json(report) : launch::format_test_text(report), report.exit_code());
    if (report.connection_not_closed)
    {
        end_process_at_once(code);
    }
    return code;
}

/// What this build adds to launch::kFeatures.
std::vector<std::string_view> build_features()
{
#ifdef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
    return {launch::kControlServerFeature, launch::kScenarioControlFeature, launch::kScenarioTimeFeature};
#else
    return {};
#endif
}

/// `version [--json]` and `--version [--json]`: nothing else on its command line.
int version(const std::vector<std::string>& rest)
{
    bool json = false;
    for (const auto& argument : rest)
    {
        if (argument == "--json" && !json)
        {
            json = true;
            continue;
        }
        write_stderr_line("error: version takes only --json, not " + argument);
        write_stderr_line(usage_hint(Subcommand::Version));
        return cli::kExitUsage;
    }
    return write_stdout(json ? launch::format_version_json(build_features()) : launch::format_version_text())
               ? cli::kExitOk
               : cli::kExitSetupFailed;
}

} // namespace

int main(int argc, char** argv)
{
#ifdef _WIN32
    // No message box of Windows for a participant whose DLL is missing: the children inherit the
    // mode, so such a participant ends at once (check reports it) instead of waiting for someone
    // to close the box until its time runs out.
    // (SetErrorMode() returns the mode before, which is kept.)
    SetErrorMode(SetErrorMode(SEM_FAILCRITICALERRORS) | SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX);
#else
    // SIGCHLD ignored by whoever started the launcher (SIG_IGN is inherited) would make the system
    // reap the participants itself, and their exit codes would be lost.
    std::signal(SIGCHLD, SIG_DFL);
#endif
    const std::vector<std::string> arguments = cli::utf8_arguments(argc, argv);
    if (arguments.empty())
    {
        return usage_error("no command: give check <file>, run <file>, serve <file>, test <file>, connections <file> or version",
                           false, Subcommand::None, "", nullptr);
    }
    const std::string& first = arguments.front();
    if (first == "--help" || first == "-h")
    {
        return write_stdout(help_text(Subcommand::None)) ? cli::kExitOk : cli::kExitSetupFailed;
    }
    if (first == "--version")
    {
        std::vector<std::string> rest(arguments.begin() + 1, arguments.end());
        return version(rest);
    }
    if (!first.empty() && first[0] == '-')
    {
        return usage_error("expected a command first: vehicle_sil_launch <command> [options] (got '" + first +
                               "'; the commands are check, run, serve, test, connections and version)",
                           false, Subcommand::None, "", nullptr);
    }
    const std::optional<Subcommand> parsed = parse_subcommand(first);
    if (!parsed)
    {
        return usage_error("unknown command '" + first +
                               "': the commands are check, run, serve, test, connections and version",
                           false, Subcommand::None, "", nullptr);
    }
    const Subcommand subcommand = *parsed;
    std::vector<std::string> rest(arguments.begin() + 1, arguments.end());
    if (subcommand == Subcommand::Version)
    {
        for (const auto& argument : rest)
        {
            if (argument == "--")
            {
                break;
            }
            if (argument == "--help" || argument == "-h")
            {
                return write_stdout(help_text(Subcommand::Version)) ? cli::kExitOk : cli::kExitSetupFailed;
            }
            if (argument == "--version")
            {
                return write_stdout(launch::format_version_text()) ? cli::kExitOk : cli::kExitSetupFailed;
            }
        }
        return version(rest);
    }
    if (subcommand == Subcommand::Test)
    {
        rest = spread_scenarios(rest);
    }
    const CommandSpec spec = command_spec(subcommand);
    const CommandScan scan = scan_command_args(spec, rest);
    if (scan.help)
    {
        return write_stdout(help_text(subcommand)) ? cli::kExitOk : cli::kExitSetupFailed;
    }
    if (scan.version)
    {
        return write_stdout(launch::format_version_text()) ? cli::kExitOk : cli::kExitSetupFailed;
    }
    const bool isRun = subcommand == Subcommand::Run;
    const bool isServe = subcommand == Subcommand::Serve;
    const bool isTest = subcommand == Subcommand::Test;
    const bool isConnections = subcommand == Subcommand::Connections;
    const bool json = !isServe && scan.json;
    const std::string& file = scan.file;
    launch::EventStream* stream = nullptr;
    std::string serve_instance;
    if (isRun || isTest)
    {
        ignore_broken_pipes();
    }
    if (isServe)
    {
        ignore_broken_pipes();
        serve_instance = launch::new_launcher_instance();
        stream = start_events(file, arguments, serve_instance);
        if (stream == nullptr)
        {
            return usage_error("serve needs a standard output to write the events to, and there is none (it is "
                               "closed): start vehicle_sil_launch with its standard output as a pipe or a file",
                               false, Subcommand::Serve, file, nullptr);
        }
    }
    int code = cli::kExitSetupFailed;
    std::string active_control_metrics;
    std::optional<std::string> active_variant;
    try
    {
        const cli::Args args(rest, spec.value_options, spec.flags, spec.repeatable);
        code = isRun           ? run(args, active_control_metrics, active_variant)
               : isServe       ? serve(args, stream, serve_instance)
               : isTest        ? test(args)
               : isConnections ? connections(args)
                               : check(args);
    }
    catch (const cli::UsageError& e)
    {
        code = usage_error(e.what(), json, subcommand, file, stream);
    }
    catch (const RequestFileError& e)
    {
        code = usage_error(e.findings, json, subcommand, file, stream);
    }
    catch (const std::exception& e)
    {
        write_stderr_line(std::string("error: ") + e.what());
        if (stream != nullptr)
        {
            static_cast<void>(write_serve_error_event(*stream, launch::internal_error_run_report(e.what()), cli::kExitSetupFailed));
        }
        else if (json)
        {
            static_cast<void>(write_or_fail(launch::format_internal_error_json(command_kind(subcommand), file, e.what()), cli::kExitSetupFailed));
        }
        if (isRun && !active_control_metrics.empty())
        {
            try
            {
                const std::string err = launch::write_control_metrics_file(
                    process::path_from_utf8(active_control_metrics),
                    launch::format_control_metrics_internal_error_json(file, active_variant));
                if (!err.empty())
                {
                    write_stderr_line("error: cannot write control metrics to " + active_control_metrics + ": " + err);
                }
            }
            catch (...)
            {
            }
        }
        code = cli::kExitSetupFailed;
    }
    // The reader of stdin and the threads of the events may still wait: they write nothing from here on.
    finish_threads();
    signal_exiting();
    return code;
}
