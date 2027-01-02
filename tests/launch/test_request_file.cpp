// SPDX-License-Identifier: MIT
//
// The request file (run --request, check --request): what read_request_file() reads and refuses,
// how with_request_file() lays the arguments over it, how the rules and the findings about the
// time name a value that the file gave, and what the check does with the file's connect and
// scenario. No process.

#include "check_setup.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <optional>
#include <string>
#include <vector>

namespace {

using namespace vehicle_sil::launch;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;

template <typename... Strings>
std::vector<std::string> list(const Strings&... items)
{
    return {std::string(items)...};
}

/// The file of `text`, which must read.
RequestFile file_of(const std::string& text, const std::string& shown = "bench.json")
{
    RequestFileRead read = read_request_file(text, shown);
    CHECK(read.findings.empty() && read.file.has_value());
    for (const Finding& f : read.findings)
    {
        std::fprintf(stderr, "unexpected: %s\n", f.message.c_str());
    }
    return read.file.value_or(RequestFile{});
}

/// The messages of the errors of `text`, one per line.
std::string errors_of(const std::string& text)
{
    const RequestFileRead read = read_request_file(text, "bench.json");
    CHECK(!read.file.has_value());
    std::string out;
    for (const Finding& f : read.findings)
    {
        CHECK(f.code == "usage" && f.severity == Severity::Error && f.file == "bench.json");
        CHECK(f.message.rfind(f.line > 0 ? "bench.json, line " + std::to_string(f.line) + ": " : std::string("bench.json: "), 0) == 0);
        out += f.message + "\n";
    }
    return out;
}

/// One key with the version.
std::string with(const std::string& member) { return "{ \"vehicle_sil_run_request\": 1, " + member + " }"; }

ParamValue argument(std::string name, std::string text)
{
    ParamValue p;
    p.name = std::move(name);
    p.text = std::move(text);
    p.source = ParamSource::CommandLine;
    return p;
}

std::string connect_text(const std::vector<ConnectRequest>& connect)
{
    std::string out;
    for (const ConnectRequest& c : connect)
    {
        out += c.network + "=" + c.target + " ";
    }
    return out;
}

std::string params_text(const std::vector<ParamValue>& params)
{
    std::string out;
    for (const ParamValue& p : params)
    {
        out += p.name + "=" + p.text + "(" + param_source_name(p.source) + ") ";
    }
    return out;
}

std::vector<std::string> messages(const RunRequest& r, RequestCommand command = RequestCommand::Run)
{
    std::vector<std::string> out;
    for (const Finding& f : validate_request(r, command))
    {
        out.push_back(f.message);
    }
    return out;
}

std::string lines(const std::vector<Finding>& findings)
{
    std::string out;
    for (const Finding& f : findings)
    {
        out += std::string(f.severity == Severity::Error ? "E " : f.severity == Severity::Warning ? "W " : "N ") + f.code + ": " +
               f.message + "\n";
    }
    return out;
}

} // namespace

TEST_CASE(a_request_file_has_every_field_of_the_intent)
{
    const RequestFile file = file_of(R"({ "vehicle_sil_run_request": 1,
  "variant": "left_hand", "params": {"target_speed": "80", "gear": 3, "lamp": true},
  "scenario": "scenarios/brake.yaml",
  "disable": ["B"], "enable": ["C"], "manual": ["A"],
  "connect": {"ETH_EXT": "enp3s0", "CAN1": "physical:1", "LIN1": "none"},
  "time_policy": "free",
  "speed": 2.5, "start_paused": true, "strict": true })",
                                     "dir/bench.json");
    const RunIntent& intent = file.intent;
    CHECK(file.shown == "dir/bench.json");
    CHECK(intent.variant == std::optional<std::string>("left_hand") && intent.scenario == std::optional<std::string>("scenarios/brake.yaml"));
    check_text(params_text(intent.params), "target_speed=80(request_file) gear=3(request_file) lamp=true(request_file) ");
    CHECK(intent.params.at(0).quoted && !intent.params.at(1).quoted && intent.params.at(0).line == 0);
    CHECK(intent.disable == list("B") && intent.enable == list("C") && intent.manual == list("A"));
    // Every entry, also the one that connects nothing: with_request_file() decides what counts.
    check_text(connect_text(intent.connect), "ETH_EXT=enp3s0 CAN1=physical:1 LIN1=none ");
    CHECK(intent.time_policy == TimePolicy::Free && intent.speed == std::optional<std::optional<double>>(2.5) &&
          intent.start_paused && intent.strict);
    CHECK(file.fields == list("variant", "params", "scenario", "disable", "enable", "manual", "connect", "time_policy", "speed",
                              "start_paused", "strict"));
    // Only the version: nothing is set. "max".
    const RequestFile bare = file_of("{\"vehicle_sil_run_request\": 1}");
    CHECK(bare.fields.empty() && !bare.intent.variant && !bare.intent.speed && bare.intent.connect.empty());
    const RequestFile fastest = file_of(with("\"speed\": \"max\""));
    CHECK(fastest.intent.speed.has_value() && !fastest.intent.speed->has_value() && fastest.fields == list("speed"));
    // A byte order mark first, as an editor on Windows writes it.
    CHECK(file_of("\xEF\xBB\xBF{\"vehicle_sil_run_request\": 1, \"strict\": true}").intent.strict);
}

TEST_CASE(a_request_file_accepts_independent_ethernet_interfaces)
{
    const auto bench = file_of(R"({
        "vehicle_sil_run_request": 1,
        "connect": {
            "A": {"physical": "eth3", "virtual": "tap:vsil0"},
            "B": {"virtual": "vsil1"},
            "C": {},
            "CAN": "physical:1"
        }
    })");
    const auto merged = with_request_file(RunRequest{}, bench);
    CHECK(merged.intent.connect.size() == 3);
    CHECK(merged.intent.connect[0].target == "eth3" && merged.intent.connect[0].virtual_target == "tap:vsil0");
    CHECK(merged.intent.connect[1].target == "none" && merged.intent.connect[1].virtual_target == "vsil1");
    CHECK(merged.intent.connect[2].target == "physical:1" && !merged.intent.connect[2].virtual_target);
    CHECK(time_lock(SimulationConfig{}, merged.intent.connect, TimePolicy::Realtime).connected == list("A", "B", "CAN"));
    CHECK(!time_lock(SimulationConfig{}, merged.intent.connect, TimePolicy::Free).locked);
    const auto virtual_only = time_lock(SimulationConfig{}, std::span(merged.intent.connect).subspan(1, 1),
                                        TimePolicy::Realtime);
    CHECK(virtual_only.locked && virtual_only.because() == list("B"));
    CHECK(lines(time_lock_findings(virtual_only, {}, {}, true, {})).find("without --connect or --connect-virtual")
          != std::string::npos);

    const auto invalid = read_request_file(
        with(R"("connect": {"A": {"virtual": "a", "virtual": "b"}, "B": {"physical": false}, "C": {"mode": "dual"}})"),
        "bench.json");
    CHECK(!invalid.file);
    CHECK(invalid.findings.size() == 3);
}

TEST_CASE(a_request_file_with_a_mistake_is_refused_with_the_file_and_the_line)
{
    check_text(errors_of("{\n  \"vehicle_sil_run_request\": 1,\n  \"conect\": {}\n}"),
               "bench.json, line 3: unknown key 'conect': did you mean 'connect'? (the keys here: vehicle_sil_run_request, "
               "variant, params, scenario, case, disable, enable, manual, connect, expect_xl, time_policy, speed, start_paused, strict, stop_at_ms, late_tolerance_ms, after_scenario, record, record_after_fail_ms, record_events, record_can, can_max_bytes, allow_scenarios, samples, faults)\n");
    // What the caller decides is not in the file.
    CHECK(errors_of(with("\"timeline\": \"t.json\"")).find("unknown key 'timeline'") != std::string::npos);
    CHECK(errors_of(with("\"file\": \"sim.yaml\"")).find("unknown key 'file'") != std::string::npos);
    check_text(errors_of("{\n  \"vehicle_sil_run_request\": 1,\n  \"strict\": true,\n  \"strict\": false\n}"),
               "bench.json, line 4: 'strict' appears twice (first at line 3); keep one of them\n");
    check_text(errors_of("{\n \"vehicle_sil_run_request\": 1,\n \"connect\": {\n  \"CAN1\": \"a\",\n  \"CAN1\": \"b\"\n }\n}"),
               "bench.json, line 5: connect: 'CAN1' appears twice (first at line 4); keep one of them\n");
    // The version.
    check_text(errors_of("{ \"strict\": true }"),
               "bench.json, line 1: vehicle_sil_run_request is missing: write \"vehicle_sil_run_request\": 1 (it says that "
               "this is a request file, and of which version)\n");
    check_text(errors_of("{ \"vehicle_sil_run_request\": 2 }"),
               "bench.json, line 1: vehicle_sil_run_request must be 1 (the version of the request file that this "
               "vehicle_sil_launch reads), not '2'\n");
    CHECK(errors_of("{ \"vehicle_sil_run_request\": \"1\" }").find("must be 1") != std::string::npos);
    // Not a JSON object.
    check_text(errors_of(""), "bench.json: the file is empty: a request file is { \"vehicle_sil_run_request\": 1, ... } with "
                              "what to run (docs/simulation-run.md; schema/run-request.schema.json)\n");
    CHECK(errors_of("vehicle_sil_run_request: 1\n").rfind("bench.json: this is not a JSON object: a request file is", 0) == 0);
    CHECK(errors_of("{ \"vehicle_sil_run_request\": 1, ").rfind("bench.json", 0) == 0);
    CHECK(errors_of("{ \"vehicle_sil_run_request\": 1, ").find("syntax error: ") != std::string::npos);
    // The types, each key.
    const auto wrong = [](const std::string& member, const std::string& says) {
        const std::string text = errors_of(with(member));
        if (text.find(says) == std::string::npos)
        {
            std::fprintf(stderr, "for %s: %s\n", member.c_str(), text.c_str());
        }
        CHECK(text.find(says) != std::string::npos);
    };
    wrong("\"variant\": 5", "variant must be the name of a variant of the configuration as a text, not '5'");
    wrong("\"variant\": \"\"", "variant must be the name of a variant");
    wrong("\"scenario\": [\"a.yaml\"]", "scenario must be the path of a scenario file (from the directory of the configuration "
                                        "file) as a text, not a list");
    wrong("\"scenario\": \"\"", "scenario must be the path of a scenario file");
    wrong("\"params\": [1]", "params must be a mapping of parameter names to values");
    wrong("\"params\": {\"x\": [1]}", "params: x must be one value");
    wrong("\"disable\": \"B\"", "disable must be a list of participant names (disable: [\"Engine\"]), not the text \"B\"");
    wrong("\"enable\": [1]", "enable must be a list of participant names, each a text; one of them is '1'");
    wrong("\"manual\": {}", "manual must be a list of participant names");
    wrong("\"connect\": [\"CAN1=x\"]", "connect must be a mapping of network names to targets");
    wrong("\"connect\": {\"CAN1\": 1}", "connect: CAN1 must be a target as a text (\"CAN1\": \"physical:1\"; \"none\": SIL Kit "
                                        "only), not '1'");
    wrong("\"connect\": {\"CAN1\": null}", "connect: CAN1 must be a target as a text");
    wrong("\"time_policy\": \"warn\"", "time_policy must be \"realtime\" (a run that is connected outside the simulation goes "
                                       "at speed 1; the default) or \"free\" (its speed and time can be changed), not the text "
                                       "\"warn\"");
    wrong("\"time_policy\": true", "time_policy must be \"realtime\"");
    wrong("\"speed\": \"fast\"", "speed must be a number of simulation seconds per wall-clock second from 0.000001 to 1000000 "
                                 "(1: real time, 2: twice as fast) or \"max\" (as fast as possible), not the text \"fast\"");
    wrong("\"speed\": \"2\"", "speed must be a number");
    wrong("\"speed\": 0", "speed must be a number");
    wrong("\"speed\": null", "speed must be a number");
    // null is no value of any key: a key that is not meant is left out.
    wrong("\"variant\": null", "variant must be the name of a variant of the configuration as a text, not empty");
    wrong("\"scenario\": null", "scenario must be the path of a scenario file");
    wrong("\"params\": null", "params must be a mapping");
    wrong("\"disable\": null", "disable must be a list of participant names");
    wrong("\"connect\": null", "connect must be a mapping of network names to targets");
    wrong("\"time_policy\": null", "time_policy must be \"realtime\"");
    wrong("\"strict\": null", "strict must be true or false, not empty");
    wrong("\"start_paused\": \"true\"", "start_paused must be true or false, not the text \"true\"");
    wrong("\"strict\": 1", "strict must be true or false, not '1'");
    // The file says two things about one participant.
    check_text(errors_of(with("\"disable\": [\"A\", \"B\"], \"enable\": [\"A\"], \"manual\": [\"B\"]")),
               "bench.json: disable and enable both name A: keep one of them\n"
               "bench.json: disable and manual both name B: keep one of them (disable leaves it out, manual has you start it)\n");
    // Every mistake at once.
    const RequestFileRead two = read_request_file(with("\"strict\": 1, \"speed\": \"fast\""), "bench.json");
    CHECK(two.findings.size() == 2);
}

TEST_CASE(a_request_file_sets_the_stop_and_late_tolerance_independently)
{
    const RequestFile file = file_of(with("\"stop_at_ms\": 1003, \"late_tolerance_ms\": 0"));
    RunRequest cli;
    cli.intent.stop_at_ms = 1005;
    const RunRequest merged = with_request_file(cli, file);
    CHECK(merged.intent.stop_at_ms == 1005);
    CHECK(merged.intent.late_tolerance_ms == 0);
    CHECK(merged.origin.has("late_tolerance_ms"));
    CHECK(!errors_of(with("\"stop_at_ms\": 0")).empty());
    CHECK(!errors_of(with("\"late_tolerance_ms\": 1.5")).empty());
}

TEST_CASE(an_argument_wins_over_the_request_file_field_by_field)
{
    const RequestFile file = file_of(with("\"variant\": \"summer\", \"scenario\": \"s/brake.yaml\", \"speed\": 4, "
                                          "\"time_policy\": \"free\", \"start_paused\": true, \"strict\": true"));
    // Nothing on the command line: the file's values, and the origin names them.
    RunRequest none;
    none.host.config = "sim.yaml";
    const RunRequest all = with_request_file(none, file);
    CHECK(all.intent.variant == std::optional<std::string>("summer") &&
          all.intent.scenario == std::optional<std::string>("s/brake.yaml") &&
          all.intent.speed == std::optional<std::optional<double>>(4.0) && all.intent.time_policy == TimePolicy::Free &&
          all.intent.start_paused && all.intent.strict);
    CHECK(all.origin.file == "bench.json" &&
          all.origin.fields == list("variant", "scenario", "speed", "time_policy", "start_paused", "strict") &&
          all.origin.connected.empty());
    CHECK(all.host.config == "sim.yaml"); // the caller's part stays
    // variant, scenario, speed, time_policy: the argument, and the origin no longer has the key.
    RunRequest given = none;
    given.intent.variant = "winter";
    given.intent.scenario = "other.yaml";
    given.intent.speed.emplace(std::optional<double>{}); // --speed max
    given.intent.time_policy = TimePolicy::Realtime;     // --time-policy realtime
    const RunRequest mine = with_request_file(given, file, RequestOverrides{.time_policy = true});
    CHECK(mine.intent.variant == std::optional<std::string>("winter") &&
          mine.intent.scenario == std::optional<std::string>("other.yaml") && mine.intent.speed.has_value() &&
          !mine.intent.speed->has_value() && mine.intent.time_policy == TimePolicy::Realtime);
    CHECK(mine.origin.fields == list("start_paused", "strict"));
    // --time-policy not given: the file's, also over the default.
    CHECK(with_request_file(given, file).intent.time_policy == TimePolicy::Free);
    // start_paused, strict: true if either says so; the origin has the key only if the file alone did.
    const RequestFile plain = file_of(with("\"start_paused\": false, \"strict\": false"));
    given = none;
    given.intent.start_paused = true;
    given.intent.strict = true;
    const RunRequest flags = with_request_file(given, plain);
    CHECK(flags.intent.start_paused && flags.intent.strict && flags.origin.fields.empty());
    CHECK(with_request_file(given, file).origin.has("speed") && !with_request_file(given, file).origin.has("strict") &&
          !with_request_file(given, file).origin.has("start_paused"));
    CHECK(!with_request_file(none, plain).intent.start_paused && !with_request_file(none, plain).intent.strict);
}

TEST_CASE(a_parameter_of_the_command_line_replaces_the_request_files_by_name)
{
    const RequestFile file = file_of(with("\"params\": {\"rpm\": 650, \"depth\": \"2\"}"));
    RunRequest given;
    given.intent.params.push_back(argument("depth", "9"));
    given.intent.params.push_back(argument("fill", "1"));
    const RunRequest merged = with_request_file(given, file);
    check_text(params_text(merged.intent.params), "depth=9(command_line) fill=1(command_line) rpm=650(request_file) ");
    CHECK(merged.origin.has("params"));
    // Every one replaced: nothing is the file's.
    given.intent.params.push_back(argument("rpm", "700"));
    CHECK(!with_request_file(given, file).origin.has("params"));
}

TEST_CASE(a_connect_argument_replaces_the_request_files_target_of_its_network_and_none_takes_it_away)
{
    const std::vector<ConnectRequest> file{{"ETH_EXT", "enp3s0"}, {"CAN1", "physical:1"}, {"CAN2", "none"}, {"CAN3", "virtual:1"}};
    std::vector<std::string> fromFile;
    // Nothing given: the file's, without the one that connects nothing.
    check_text(connect_text(merge_connect({}, file, &fromFile)), "ETH_EXT=enp3s0 CAN1=physical:1 CAN3=virtual:1 ");
    CHECK(fromFile == list("ETH_EXT", "CAN1", "CAN3"));
    // --connect CAN1=none takes the file's CAN1 away (the argument stays, as without a file);
    // --connect ETH_EXT=eth9 replaces the file's; --connect CAN2=virtual:2 over the file's none.
    const std::vector<ConnectRequest> given{{"CAN1", "none"}, {"ETH_EXT", "eth9"}, {"CAN2", "virtual:2"}};
    fromFile.clear();
    check_text(connect_text(merge_connect(given, file, &fromFile)), "CAN1=none ETH_EXT=eth9 CAN2=virtual:2 CAN3=virtual:1 ");
    CHECK(fromFile == list("CAN3"));
    // In a request: the origin has the networks that are the file's.
    const RequestFile bench = file_of(with("\"connect\": {\"ETH_EXT\": \"enp3s0\", \"CAN1\": \"physical:1\"}"));
    RunRequest r;
    r.intent.connect.push_back({"CAN1", "none"});
    const RunRequest merged = with_request_file(r, bench);
    check_text(connect_text(merged.intent.connect), "CAN1=none ETH_EXT=enp3s0 ");
    CHECK(merged.origin.connected == list("ETH_EXT") && merged.origin.has("connect"));
    r.intent.connect.push_back({"ETH_EXT", "none"});
    CHECK(with_request_file(r, bench).origin.connected.empty() && !with_request_file(r, bench).origin.has("connect"));
}

TEST_CASE(the_lists_of_participants_add_up_and_the_command_line_wins_where_they_disagree)
{
    const RequestFile file = file_of(with("\"disable\": [\"B\", \"X\", \"M\"], \"enable\": [\"C\", \"Y\"], \"manual\": [\"A\", \"Z\"]"));
    RunRequest given;
    given.intent.disable = {"D", "Y", "Z", "B"}; // Y, Z: the file takes them in or has them started by hand
    given.intent.enable = {"X"};                 // the file leaves X out
    given.intent.manual = {"M"};                 // the file leaves M out
    const RunRequest merged = with_request_file(given, file);
    CHECK(merged.intent.disable == list("D", "Y", "Z", "B"));
    CHECK(merged.intent.enable == list("X", "C"));
    CHECK(merged.intent.manual == list("M", "A"));
    CHECK(merged.origin.fields == list("enable", "manual"));
    // The names that are the file's alone, with their key: a message about one names the file.
    CHECK(merged.origin.participants == list("enable C", "manual A"));
    CHECK(override_conflicts(EnabledOverrides{merged.intent.disable, merged.intent.enable, merged.intent.manual, {}}).empty());
    // Nothing given: the file's lists.
    const RunRequest all = with_request_file(RunRequest{}, file);
    CHECK(all.intent.disable == list("B", "X", "M") && all.intent.enable == list("C", "Y") && all.intent.manual == list("A", "Z") &&
          all.origin.fields == list("disable", "enable", "manual"));
}

TEST_CASE(a_rule_about_a_value_of_the_request_file_names_the_key_and_the_file)
{
    RunRequest none;
    // params without a scenario.
    RunRequest r = with_request_file(none, file_of(with("\"params\": {\"rpm\": 650}")));
    // The file's params wait for a run with a scenario: one file serves runs with and without.
    CHECK(messages(r).empty() && messages(r, RequestCommand::Check).empty());
    r.intent.params.push_back(argument("x", "1")); // one of the command line needs its scenario
    CHECK(messages(r) == list("--param sets a parameter of a scenario: give --scenario <file> too, or leave --param out"));
    r.intent.scenario = "drive.yaml";
    CHECK(messages(r).empty());
    // A scenario and a paused start, each from where it is.
    const RequestFile both = file_of(with("\"scenario\": \"drive.yaml\", \"start_paused\": true"));
    RunRequest commands;
    commands.host.stdin_commands = true;
    const std::string rest = ": the scenario writes its values for 0 before the first step and runs by itself; pause and step "
                             "it with --stdin-commands or from a Control Server client (--control) if needed";
    CHECK(messages(with_request_file(commands, both)) ==
          list("scenario in bench.json cannot be used with start_paused in bench.json" + rest));
    RunRequest scenario = commands;
    scenario.intent.scenario = "other.yaml";
    CHECK(messages(with_request_file(scenario, both)) ==
          list("--scenario cannot be used with start_paused in bench.json" + rest));
    RunRequest paused = commands;
    paused.intent.start_paused = true;
    CHECK(messages(with_request_file(paused, both)) == list("scenario in bench.json cannot be used with --start-paused" + rest));
    // A paused start needs commands: a run's rule. A check of the same file starts nothing.
    const RequestFile hold = file_of(with("\"start_paused\": true"));
    CHECK(messages(with_request_file(none, hold)) ==
          list("start_paused in bench.json needs --stdin-commands or --control: without commands nothing could make the "
               "simulation go on (resume, step)"));
    CHECK(messages(with_request_file(none, hold), RequestCommand::Check).empty());
    CHECK(messages(with_request_file(commands, hold)).empty());
}

TEST_CASE(the_way_out_of_the_time_lock_names_the_request_file_for_the_networks_it_connects)
{
    const std::string freely = "set time_policy free in bench.json if what is connected there can take messages that do not come "
                               "in real time (the bridge still carries frames both ways)";
    const std::optional<std::optional<double>> two(2.0);
    RequestOrigin origin;
    origin.file = "bench.json";
    origin.fields = {"connect", "speed"};
    origin.connected = {"CAN", "ETH"};
    // Every connected network is the file's: the user typed no --connect to leave out.
    check_text(lines(time_lock_findings(TimeLock{true, {"CAN", "ETH"}, {}}, two, 1.0, true, origin)),
               "E outside-real-time: connect in bench.json connects CAN and ETH to a real bus, which does not wait for the virtual "
               "time, so the run goes at speed 1: speed 2 in bench.json is refused. Take speed out of bench.json, or pass "
               "--speed 1; to go at another speed, take CAN and ETH out of connect in bench.json, or pass --connect CAN=none "
               "--connect ETH=none, or " + freely + "\n"
               "E outside-real-time: connect in bench.json connects CAN and ETH to a real bus, which does not stand still: "
               "--start-paused is refused. To stop the simulation and look at it, take CAN and ETH out of connect in "
               "bench.json, or pass --connect CAN=none --connect ETH=none, or " + freely + "\n");
    // The note about the default speed still names the request's connection.
    origin.fields = {"connect"};
    origin.connected = {"CAN"};
    check_text(lines(time_lock_findings(TimeLock{true, {"CAN"}, {}}, {}, 2.0, false, origin)),
               "N outside-speed-set: connect in bench.json connects CAN to a real bus, which does not wait for the virtual time: the "
               "run goes at speed 1 (real time), not at the default speed 2. To go at another speed, take CAN out of "
               "connect in bench.json, or pass --connect CAN=none, or " + freely + "\n");
    // One network of the file, one of the command line, and a bridge of the configuration.
    check_text(lines(time_lock_findings(TimeLock{true, {"ETH", "CAN"}, {"Gateway"}}, {}, 2.0, false, origin)),
               "N outside-speed-set: connect in bench.json and --connect connect ETH and CAN to a real bus, and participant 'Gateway' is a bridge "
               "(role: bridge) to something outside the simulation, which does not wait for the virtual time: the run goes "
               "at speed 1 (real time), not at the default speed 2. To go at another speed, take CAN out of connect in "
               "bench.json, or pass --connect CAN=none, and leave the other --connect out, and run with --disable Gateway, "
               "or " + freely + "\n");
    // A network of the file that an argument replaced is the command line's: its words.
    origin.connected = {};
    check_text(lines(time_lock_findings(TimeLock{true, {"CAN"}, {}}, {}, 2.0, false, origin)),
               "N outside-speed-set: --connect connects CAN to a real bus, which does not wait for the virtual time: the "
               "run goes at speed 1 (real time), not at the default speed 2. To go at another speed, run without "
               "--connect, or " + freely + "\n");
    // No request file at all: the options.
    check_text(lines(time_lock_findings(TimeLock{true, {"CAN"}, {}}, {}, 2.0, false, RequestOrigin{})),
               "N outside-speed-set: --connect connects CAN to a real bus, which does not wait for the virtual time: the "
               "run goes at speed 1 (real time), not at the default speed 2. To go at another speed, run without "
               "--connect, or pass --time-policy free if what is connected there can take messages that do not come in real "
               "time (the bridge still carries frames both ways)\n");
}

TEST_CASE(a_participant_of_the_request_file_that_the_configuration_lacks_is_an_error_that_names_the_file)
{
    const char* const sim = "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: A\n    command: [missing/a]\n";
    const RequestFile bench = *read_request_file(with("\"manual\": [\"Engine\"], \"disable\": [\"A\"]"), "bench.json").file;
    RunRequest given;
    given.intent.enable = {"Motor"};
    const RunRequest merged = with_request_file(given, bench);
    EnabledOverrides overrides;
    overrides.disable = merged.intent.disable;
    overrides.enable = merged.intent.enable;
    overrides.manual = merged.intent.manual;
    overrides.origin = merged.origin;
    check_text(lines(read_config(sim, overrides).override_errors),
               "E usage: --enable Motor: the file has no participant with this name; its participants are A\n"
               "E usage: manual Engine in bench.json: the configuration file has no participant with this name; its "
               "participants are A\n");
    // The same names on the command line: the options, as before.
    overrides.origin = {};
    check_text(lines(read_config(sim, overrides).override_errors),
               "E usage: --enable Motor: the file has no participant with this name; its participants are A\n"
               "E usage: --manual Engine: the file has no participant with this name; its participants are A\n");
}

TEST_CASE(the_findings_about_the_time_name_the_request_file_for_what_it_gave)
{
    const std::string freely = "set time_policy free in bench.json if what is connected there can take messages that do not come "
                               "in real time (the bridge still carries frames both ways)";
    const TimeLock locked{true, {"ETH"}, {}};
    RequestOrigin origin;
    origin.file = "bench.json";
    origin.fields = {"speed", "start_paused"};
    const std::optional<std::optional<double>> five(5.0);
    check_text(lines(time_lock_findings(locked, five, 1.0, true, origin)),
               "E outside-real-time: --connect connects ETH to a real bus, which does not wait for the virtual time, so the "
               "run goes at speed 1: speed 5 in bench.json is refused. Take speed out of bench.json, or pass --speed 1; to "
               "go at another speed, run without --connect, or " + freely + "\n"
               "E outside-real-time: --connect connects ETH to a real bus, which does not stand still: start_paused in "
               "bench.json is refused. To stop the simulation and look at it, run without --connect, or " + freely + "\n");
    // The file's free policy, with a speed and a paused start of the command line, and of the file.
    const TimeLock free{false, {"ETH"}, {}};
    origin.fields = {"time_policy"};
    check_text(lines(time_lock_findings(free, five, 1.0, true, origin)),
               "N outside-not-real-time: --connect connects ETH to a real bus, which does not wait for the virtual time, "
               "and with time_policy free in bench.json --speed 5 runs the simulation at that speed: what is connected "
               "there gets the messages at the wrong times, and the bridge still carries frames both ways. To run in real "
               "time, leave time_policy free in bench.json and --speed out\n"
               "N outside-not-real-time: --connect connects ETH to a real bus, which does not stand still, and with "
               "time_policy free in bench.json --start-paused makes the simulation wait before its first step: the bridge "
               "still carries frames both ways, so frames from outside pile up while the simulation stands still. To run in "
               "real time, leave time_policy free in bench.json and --start-paused out\n");
    origin.fields = {"time_policy", "speed", "start_paused"};
    check_text(lines(time_lock_findings(free, std::optional<std::optional<double>>(std::optional<double>{}), 1.0, true, origin)),
               "N outside-not-real-time: --connect connects ETH to a real bus, which does not wait for the virtual time, "
               "and with time_policy free in bench.json speed max in bench.json runs the simulation as fast as possible: "
               "what is connected there gets the messages at the wrong times, and the bridge still carries frames both "
               "ways. To run in real time, leave time_policy free in bench.json and speed in bench.json out\n"
               "N outside-not-real-time: --connect connects ETH to a real bus, which does not stand still, and with "
               "time_policy free in bench.json start_paused in bench.json makes the simulation wait before its first step: "
               "the bridge still carries frames both ways, so frames from outside pile up while the simulation stands "
               "still. To run in real time, leave time_policy free in bench.json and start_paused in bench.json out\n");
    // The file's free policy with a default speed: only the policy is named.
    origin.fields = {"time_policy"};
    check_text(lines(time_lock_findings(free, {}, 2.0, false, origin)),
               "N outside-not-real-time: --connect connects ETH to a real bus, which does not wait for the virtual time, "
               "and with time_policy free in bench.json the simulation runs at the default speed 2: what is connected "
               "there gets the messages at the wrong times, and the bridge still carries frames both ways. To run in real "
               "time, leave time_policy free in bench.json out\n");
    // A file that gave none of them: the words of the command line, except the way to the free policy,
    // which a user of the request file gives in the file.
    origin.fields = {"variant"};
    const auto words = [&](const TimeLock& lock, const RequestOrigin& from) {
        std::string text = lines(time_lock_findings(lock, five, 1.0, true, from));
        const std::string file = "set time_policy free in bench.json";
        for (std::size_t at = text.find(file); at != std::string::npos; at = text.find(file, at))
        {
            text.replace(at, file.size(), "pass --time-policy free");
        }
        return text;
    };
    CHECK(words(locked, origin) == words(locked, RequestOrigin{}));
    CHECK(words(free, origin) == words(free, RequestOrigin{}));
    CHECK(lines(time_lock_findings(locked, five, 1.0, true, origin)).find("set time_policy free in bench.json") != std::string::npos);
}

namespace {

const char* const kSim = "vehicle_sil_simulation: 3\nnetworks:\n  - name: ETH1\n    kind: ethernet\nparticipants:\n"
                         "  - name: A\n    command: [missing/a]\n    describe: false\n";
const char* const kDrive = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    set: { A.level: 1 }\n";

/// sim.yaml and its scenario in <scratch>/request_file/project, and another directory to stand in.
// A directory of its own for each test: ctest runs the tests of this file at the same time.
std::filesystem::path project(std::string_view test)
{
    const std::filesystem::path dir = std::filesystem::path(VEHICLE_SIL_LAUNCH_SCRATCH) / "request_file" / test;
    std::filesystem::remove_all(dir);
    std::filesystem::create_directories(dir / "project" / "scenarios");
    std::filesystem::create_directories(dir / "elsewhere");
    std::ofstream(dir / "project" / "sim.yaml", std::ios::binary) << kSim;
    std::ofstream(dir / "project" / "scenarios" / "drive.yaml", std::ios::binary) << kDrive;
    return dir;
}

std::string codes(const CheckReport& report, std::string_view prefix)
{
    std::string out;
    for (const Finding& f : report.findings)
    {
        if (f.code.rfind(prefix, 0) == 0)
        {
            out += f.code + " ";
        }
    }
    return out;
}

} // namespace

TEST_CASE(a_network_of_the_request_files_connect_that_the_configuration_lacks_is_left_out_with_a_note)
{
    const ConfigRead read = read_config(kSim);
    CHECK(read.config.has_value());
    if (!read.config)
    {
        return;
    }
    const std::vector<ConnectRequest> connect{{"CAN9", "none"}, {"ETH1", "enp3s0"}, {"CAN1", "physical:1"}, {"ETX", "eth0"}};
    RequestOrigin origin;
    origin.file = "bench.json";
    origin.connected = {"ETH1", "CAN1"};
    const ConfigConnect counted = connect_for_config(*read.config, connect, origin);
    // The file's CAN1 is left out; the command line's CAN9 and ETX stay for the check to refuse.
    check_text(connect_text(counted.connect), "CAN9=none ETH1=enp3s0 ETX=eth0 ");
    CHECK(counted.notes.size() == 1);
    if (counted.notes.size() == 1)
    {
        const Finding& note = counted.notes[0];
        CHECK(note.severity == Severity::Note && note.code == "connect-network-unused" && note.network == "CAN1" && note.line == 0);
        check_text(note.message, "the network CAN1 of connect in bench.json is not in this configuration: it is left out");
    }
    // Without a file nothing is left out.
    CHECK(connect_for_config(*read.config, connect, RequestOrigin{}).connect == connect &&
          connect_for_config(*read.config, connect, RequestOrigin{}).notes.empty());

    // In a check: the note, no error, and the network does not lock the time; the same request
    // on the command line is the error connect-network.
    const std::filesystem::path dir = project("unused_network");
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    const CheckOptions fileOnly{.params_for_many = false, .file_only = true, .fastest_by_default = false};
    RunRequest given;
    given.host.config = "sim.yaml";
    const RequestFile bench = *read_request_file(with("\"connect\": {\"CAN1\": \"physical:1\"}"), "bench.json").file;
    for (const CheckOptions& options : {CheckOptions{}, fileOnly})
    {
        const Checked fromFile = check_file(with_request_file(given, bench), options);
        check_text(codes(fromFile, "connect-"), "connect-network-unused ");
        CHECK(!fromFile.time_lock.locked && fromFile.time_lock.connected.empty() && fromFile.outside.empty());
        CHECK(!options.file_only || (fromFile.errors() == 0 && fromFile.passed()));
        RunRequest typed = given;
        typed.intent.connect.push_back({"CAN1", "physical:1"});
        const Checked fromArguments = check_file(typed, options);
        check_text(codes(fromArguments, "connect-"), "connect-network ");
        CHECK(!fromArguments.passed() && fromArguments.time_lock.locked);
    }
    // With --strict a note does not fail the check.
    RunRequest strict = with_request_file(given, bench);
    strict.intent.strict = true;
    CHECK(check_file(strict, fileOnly).passed());
}

TEST_CASE(the_scenario_of_a_request_file_is_read_from_the_directory_of_the_configuration_file)
{
    const std::filesystem::path dir = project("scenario_base");
    // Standing somewhere else: the configuration is named from here, the scenario from the configuration.
    const vehicle_sil::config::test::InDirectory there(dir / "elsewhere");
    RunRequest given;
    given.host.config = "../project/sim.yaml";
    const RequestFile bench = *read_request_file(with("\"scenario\": \"scenarios/drive.yaml\""), "bench.json").file;
    const Checked fromFile = check_file(with_request_file(given, bench));
    CHECK(fromFile.scenario.has_value() && codes(fromFile, "file").empty());
    if (fromFile.scenario)
    {
        // Shown as the path that works from here.
        CHECK(std::filesystem::path(fromFile.scenario->file) == std::filesystem::path("../project/scenarios/drive.yaml"));
        CHECK(fromFile.scenario->steps == 1);
    }
    // The same name as an argument is from the working directory: not found here.
    RunRequest typed = given;
    typed.intent.scenario = "scenarios/drive.yaml";
    const Checked fromArguments = check_file(typed);
    CHECK(fromArguments.scenario.has_value() && fromArguments.scenario->file == "scenarios/drive.yaml" &&
          codes(fromArguments, "file") == "file ");
    // An argument over the file's: the argument's base.
    typed.intent.scenario = "../project/scenarios/drive.yaml";
    const Checked both = check_file(with_request_file(typed, bench));
    CHECK(both.scenario.has_value() && both.scenario->file == "../project/scenarios/drive.yaml" && codes(both, "file").empty());
    // An absolute path in the file stays.
    const std::string absolute = vehicle_sil::process::utf8_from_path(dir / "project" / "scenarios" / "drive.yaml");
    RequestFile fixed = bench;
    fixed.intent.scenario = absolute;
    const Checked direct = check_file(with_request_file(given, fixed));
    CHECK(direct.scenario.has_value() && direct.scenario->file == absolute && codes(direct, "file").empty());
}

TEST_CASE(a_parameter_of_the_request_file_that_its_own_scenario_lacks_is_a_usage_error)
{
    const std::filesystem::path dir = project("params_own_scenario");
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    // The scenario has the parameter "level"; the file writes it wrong.
    std::ofstream(dir / "project" / "scenarios" / "drive.yaml", std::ios::binary)
        << "vehicle_sil_scenario: 2\nparams: { level: 1 }\nsteps:\n  - at_ms: 0\n    set: { A.level: \"${level}\" }\n";
    RunRequest given;
    given.host.config = "sim.yaml";
    const auto file = [](const char* params) {
        return *read_request_file(with(std::string("\"scenario\": \"scenarios/drive.yaml\", \"params\": ") + params),
                                  "bench.json")
                    .file;
    };
    // The file's own scenario: a mistake in its params is a usage error naming the file.
    const Checked wrong = check_file(with_request_file(given, file("{\"leve\": 2}")));
    CHECK(wrong.usage && wrong.findings.size() == 1);
    if (wrong.findings.size() == 1)
    {
        check_text(wrong.findings[0].message,
                   "params leve in bench.json: the scenario has no parameter leve (did you mean level?): its parameters are "
                   "level; remove it from params in bench.json or correct the name");
    }
    CHECK(check_exit_code(wrong) == 4);
    // A name that the scenario has is fine.
    const Checked right = check_file(with_request_file(given, file("{\"level\": 2}")));
    CHECK(!right.usage && right.scenario.has_value() && codes(right, "request-params") == "");
    // --scenario replaces the file's: no error, one note naming what was not used.
    RunRequest other = given;
    other.intent.scenario = "scenarios/drive.yaml";
    const Checked replaced = check_file(with_request_file(other, file("{\"leve\": 2, \"mode\": 1}")));
    CHECK(!replaced.usage && replaced.scenario.has_value());
    check_text(codes(replaced, "request-params"), "request-params-unused ");
    for (const Finding& f : replaced.findings)
    {
        if (f.code == "request-params-unused")
        {
            check_text(f.message,
                       "params leve, mode in bench.json are not used: the scenario has no parameter of that name; they are "
                       "ignored");
            CHECK(f.severity == Severity::Note);
        }
    }
    // A file without a scenario, the scenario from the arguments: the same note.
    const RequestFile bare = *read_request_file(with("\"params\": {\"leve\": 2}"), "bench.json").file;
    const Checked fromArguments = check_file(with_request_file(other, bare));
    CHECK(!fromArguments.usage);
    check_text(codes(fromArguments, "request-params"), "request-params-unused ");
    // No scenario at all: the note says so.
    const Checked none = check_file(with_request_file(given, bare));
    CHECK(!none.usage);
    check_text(codes(none, "request-params"), "request-params-unused ");
    // A parameter typed on the command line stays a usage error, as before, with its own words.
    RunRequest typed = other;
    typed.intent.params.push_back(argument("leve", "2"));
    const Checked fromOption = check_file(typed);
    CHECK(fromOption.usage && fromOption.findings.size() == 1);
    if (fromOption.findings.size() == 1)
    {
        check_text(fromOption.findings[0].message,
                   "--param leve=2: the scenario has no parameter leve (did you mean level?): its parameters are level; remove "
                   "the option or correct the name");
    }
}

TEST_CASE(request_file_reads_after_scenario_and_copies_it_on_merge)
{
    const RequestFile pause = file_of(with("\"scenario\": \"s.yaml\", \"after_scenario\": \"pause\""));
    CHECK(pause.intent.after_scenario == AfterScenario::Pause);
    CHECK(pause.fields == list("scenario", "after_scenario"));

    const RequestFile stop = file_of(with("\"after_scenario\": \"stop\""));
    CHECK(stop.intent.after_scenario == AfterScenario::Stop);

    CHECK(errors_of(with("\"after_scenario\": \"continue\"")).find("after_scenario must be \"stop\"") != std::string::npos);
    CHECK(errors_of(with("\"after_scenario\": null")).find("after_scenario must be \"stop\"") != std::string::npos);

    RunRequest cli;
    cli.host.control.emplace();
    const RunRequest merged = with_request_file(cli, pause);
    CHECK(merged.intent.after_scenario == AfterScenario::Pause);
    CHECK(merged.intent.scenario == std::optional<std::string>("s.yaml"));
}

TEST_CASE(request_file_parameter_precedence_with_variant_case_cli_and_template)
{
    const std::filesystem::path dir = project("param_precedence");
    std::filesystem::create_directories(dir / "project" / "scenarios" / "templates");
    std::ofstream(dir / "project" / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\n"
        << "networks: []\n"
        << "params: { p_cfg: 10, p_var: 10, p_case: 10, p_req: 10, p_cli: 10 }\n"
        << "participants:\n"
        << "  - name: A\n"
        << "    command: [missing/a]\n"
        << "variants:\n"
        << "  fast:\n"
        << "    params: { p_var: 20, p_case: 20, p_req: 20, p_cli: 20 }\n";
    std::ofstream(dir / "project" / "scenarios" / "templates" / "forward.yaml", std::ios::binary)
        << "vehicle_sil_scenario_template: 2\n"
        << "parameters:\n"
        << "  a: { type: integer }\n"
        << "  b: { type: integer }\n"
        << "  c: { type: integer }\n"
        << "  d: { type: integer }\n"
        << "  e: { type: integer }\n"
        << "steps:\n"
        << "  - set: { A.level: \"${a}\" }\n";
    std::ofstream(dir / "project" / "scenarios" / "prec.yaml", std::ios::binary)
        << "vehicle_sil_scenario: 2\n"
        << "params: { p_cfg: 1, p_var: 1, p_case: 1, p_req: 1, p_cli: 1 }\n"
        << "cases:\n"
        << "  c1:\n"
        << "    params: { p_case: 30, p_req: 30, p_cli: 30 }\n"
        << "steps:\n"
        << "  - template: templates/forward.yaml\n"
        << "    params:\n"
        << "      a: \"${p_cfg}\"\n"
        << "      b: \"${p_var}\"\n"
        << "      c: \"${p_case}\"\n"
        << "      d: \"${p_req}\"\n"
        << "      e: \"${p_cli}\"\n";

    const vehicle_sil::config::test::InDirectory there(dir / "project");
    const RequestFile reqFile = *read_request_file(
        with("\"variant\": \"fast\", \"scenario\": \"scenarios/prec.yaml\", \"case\": \"c1\", \"params\": {\"p_req\": 40, \"p_cli\": 40}"),
        "bench.json").file;
    RunRequest cli;
    cli.host.config = "sim.yaml";
    cli.intent.params.push_back(argument("p_cli", "50"));

    const RunRequest merged = with_request_file(cli, reqFile);
    CHECK(merged.intent.scenario_case == std::optional<std::string>("c1"));
    CHECK(merged.origin.has("case"));
    const Checked checked = check_file(merged);
    CHECK(!checked.usage);
    CHECK(checked.scenario.has_value());
    CHECK(checked.scenario->case_name == "c1");
    const auto find_param = [&](std::string_view name) -> const ParamValue* {
        for (const ParamValue& p : checked.scenario->params)
        {
            if (p.name == name)
            {
                return &p;
            }
        }
        return nullptr;
    };
    const ParamValue* cfg = find_param("p_cfg");
    const ParamValue* var = find_param("p_var");
    const ParamValue* cas = find_param("p_case");
    const ParamValue* req = find_param("p_req");
    const ParamValue* clp = find_param("p_cli");
    CHECK(cfg && cfg->text == "10" && cfg->source == ParamSource::Configuration);
    CHECK(var && var->text == "20" && var->source == ParamSource::Variant);
    CHECK(cas && cas->text == "30" && cas->source == ParamSource::Case);
    CHECK(req && req->text == "40" && req->source == ParamSource::RequestFile);
    CHECK(clp && clp->text == "50" && clp->source == ParamSource::CommandLine);
}

TEST_CASE(request_file_case_validation_origin_and_cli_override)
{
    const RequestFile file = file_of(with("\"scenario\": \"scenarios/c.yaml\", \"case\": \"nominal\""));
    CHECK(file.intent.scenario_case == std::optional<std::string>("nominal"));
    CHECK(file.fields == list("scenario", "case"));

    CHECK(errors_of(with("\"case\": \"\"")).find("case must be the name of a case of the scenario") != std::string::npos);
    CHECK(errors_of(with("\"case\": 1")).find("case must be the name of a case of the scenario") != std::string::npos);
    CHECK(errors_of(with("\"case\": null")).find("case must be the name of a case of the scenario") != std::string::npos);
    // cli_params is accepted only in inline serve intent, never in external --request files.
    CHECK(errors_of(with("\"cli_params\": {\"x\": \"1\"}")).find("unknown key 'cli_params'") != std::string::npos);

    // Case without scenario from request file names the key and file.
    const RequestFile caseOnly = file_of(with("\"case\": \"nominal\""));
    const RunRequest mergedNoScenario = with_request_file(RunRequest{}, caseOnly);
    CHECK(mergedNoScenario.origin.has("case"));
    const auto errs = messages(mergedNoScenario, RequestCommand::Check);
    CHECK_EQ(errs.size(), std::size_t{1});
    CHECK(errs[0].find("case in bench.json chooses a case of a scenario") != std::string::npos);

    // CLI --case overrides request file "case" and removes "case" from origin.
    RunRequest cli;
    cli.intent.scenario_case = "override";
    const RunRequest overridden = with_request_file(cli, file);
    CHECK(overridden.intent.scenario_case == std::optional<std::string>("override"));
    CHECK(!overridden.origin.has("case"));

    // Unknown case and caseless scenario attribute errors to the request file when case came from it.
    const std::filesystem::path dir = project("case_origin");
    std::ofstream(dir / "project" / "scenarios" / "cases.yaml", std::ios::binary)
        << "vehicle_sil_scenario: 2\ncases:\n  low: {}\n  high: {}\nsteps:\n  - set: { A.level: 1 }\n";
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    RunRequest base;
    base.host.config = "sim.yaml";

    const RequestFile badCase = file_of(with("\"scenario\": \"scenarios/cases.yaml\", \"case\": \"lo\""), "bench.json");
    const Checked unknown = check_file(with_request_file(base, badCase));
    CHECK(unknown.usage);
    CHECK(unknown.findings.front().message.find("case lo in bench.json: the scenario has no case with this name") != std::string::npos);
    CHECK(unknown.scenario.has_value() && unknown.scenario->cases == list("low", "high"));

    const RequestFile onCaseless = file_of(with("\"scenario\": \"scenarios/drive.yaml\", \"case\": \"low\""), "bench.json");
    const Checked noCases = check_file(with_request_file(base, onCaseless));
    CHECK(noCases.usage);
    CHECK(noCases.findings.front().message.find("case low in bench.json: the scenario has no cases: remove case from bench.json") !=
          std::string::npos);
}

TEST_CASE(read_request_intent_cli_params_preserves_strings_hex_and_precedence)
{
    // Both JSON key orders: cli_params always wins over params by name, and carries CommandLine + from_cli=true.
    for (const char* json : {
             R"({"scenario":"scenarios/t.yaml","case":"c1","params":{"code":123,"tag":50,"keep":7},"cli_params":{"code":"0123","tag":"50","hex":"0x10"}})",
             R"({"scenario":"scenarios/t.yaml","case":"c1","cli_params":{"code":"0123","tag":"50","hex":"0x10"},"params":{"code":123,"tag":50,"keep":7}})"})
    {
        const RequestFileRead read = read_request_intent(json, "intent");
        CHECK(read.findings.empty() && read.file.has_value());
        if (!read.file)
        {
            continue;
        }
        const auto find_p = [&](std::string_view name) -> const ParamValue* {
            for (const ParamValue& p : read.file->intent.params)
            {
                if (p.name == name)
                {
                    return &p;
                }
            }
            return nullptr;
        };
        const ParamValue* code = find_p("code");
        const ParamValue* tag = find_p("tag");
        const ParamValue* hex = find_p("hex");
        const ParamValue* keep = find_p("keep");
        CHECK(code && code->text == "0123" && !code->quoted && code->from_cli && code->source == ParamSource::CommandLine);
        CHECK(tag && tag->text == "50" && !tag->quoted && tag->from_cli && tag->source == ParamSource::CommandLine);
        CHECK(hex && hex->text == "0x10" && !hex->quoted && hex->from_cli && hex->source == ParamSource::CommandLine);
        CHECK(keep && keep->text == "7" && !keep->quoted && !keep->from_cli && keep->source == ParamSource::RequestFile);
    }

    // Invalid cli_params forms are refused.
    CHECK(!read_request_intent(R"({"cli_params": [1]})", "intent").file.has_value());
    CHECK(!read_request_intent(R"({"cli_params": {"x": 50}})", "intent").file.has_value());
    CHECK(!read_request_intent(R"({"cli_params": {"x": true}})", "intent").file.has_value());
    CHECK(!read_request_intent(R"({"cli_params": {"x": null}})", "intent").file.has_value());
    CHECK(!read_request_intent(R"({"cli_params": {"1bad": "50"}})", "intent").file.has_value());

    // Full check_file roundtrip: leading-zero "0123", numeric-looking "50" into type: string, and hex "0x10" into integer.
    const std::filesystem::path dir = project("cli_params_roundtrip");
    std::filesystem::create_directories(dir / "project" / "scenarios" / "templates");
    std::ofstream(dir / "project" / "scenarios" / "templates" / "typed.yaml", std::ios::binary)
        << "vehicle_sil_scenario_template: 2\n"
        << "parameters:\n"
        << "  code: { type: string }\n"
        << "  tag: { type: string }\n"
        << "  hex: { type: integer }\n"
        << "  keep: { type: integer }\n"
        << "steps:\n"
        << "  - name: \"Run ${code}-${tag}\"\n"
        << "    set: { A.level: \"${hex}\" }\n"
        << "  - after_ms: 10\n"
        << "    set: { A.level: \"${keep}\" }\n";
    std::ofstream(dir / "project" / "scenarios" / "t.yaml", std::ios::binary)
        << "vehicle_sil_scenario: 2\n"
        << "cases:\n"
        << "  c1: { params: { code: \"9999\", tag: \"99\", hex: 1, keep: 2 } }\n"
        << "steps:\n"
        << "  - template: templates/typed.yaml\n"
        << "    params: { code: \"${code}\", tag: \"${tag}\", hex: \"${hex}\", keep: \"${keep}\" }\n";
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    const RequestFileRead intent = read_request_intent(
        R"({"scenario":"scenarios/t.yaml","case":"c1","params":{"keep":7,"hex":2},"cli_params":{"code":"0123","tag":"50","hex":"0x10"}})",
        "intent");
    CHECK(intent.file.has_value());
    RunRequest base;
    base.host.config = "sim.yaml";
    const Checked checked = check_file(with_request_file(base, *intent.file));
    CHECK(!checked.usage && checked.scenario.has_value());
    const std::string json = format_json(checked);
    CHECK(json.find("\"value\": \"0123\"") != std::string::npos);
    CHECK(json.find("\"value\": \"50\"") != std::string::npos);
    CHECK(json.find("\"value\": 16") != std::string::npos);
    CHECK(json.find("\"value\": 7") != std::string::npos);
}

TEST_CASE(record_variables_are_read_and_merged_preserving_order_and_deduplicating)
{
    const RequestFile file = file_of(with("\"record\": [\"Body.level\", \"Door.speed\", \"Body.level\"]"));
    CHECK(file.fields == list("record"));
    CHECK(file.intent.record == list("Body.level", "Door.speed", "Body.level"));

    // Invalid record forms in request files and inline serve intent are refused.
    CHECK(!errors_of(with("\"record\": \"Body.level\"")).empty());
    CHECK(!errors_of(with("\"record\": [1]")).empty());
    CHECK(!errors_of(with("\"record\": [\"\"]")).empty());
    CHECK(!errors_of(with("\"record\": null")).empty());
    CHECK(!read_request_intent(R"({"record": "Body.level"})", "intent").file.has_value());
    const RequestFileRead inlineRead = read_request_intent(R"({"record": ["Body.level", "Door.speed"]})", "intent");
    CHECK(inlineRead.findings.empty() && inlineRead.file.has_value());
    CHECK(inlineRead.file && inlineRead.file->intent.record == list("Body.level", "Door.speed"));

    // Merge puts file entries first, then CLI entries, deduplicating preserving first-seen order.
    RunRequest cli;
    cli.intent.record = {"Door.speed", "Engine.rpm", "Engine.rpm"};
    const RunRequest merged = with_request_file(cli, file);
    CHECK(merged.intent.record == list("Body.level", "Door.speed", "Engine.rpm"));
    CHECK(merged.origin.has("record"));

    // When CLI already lists every entry from the file, origin does not record "record".
    RunRequest allCli;
    allCli.intent.record = {"Body.level", "Door.speed"};
    const RunRequest same = with_request_file(allCli, file);
    CHECK(same.intent.record == list("Body.level", "Door.speed"));
    CHECK(!same.origin.has("record"));
}

TEST_CASE(record_after_fail_ms_is_read_validated_and_overridden_by_cli)
{
    const RequestFile file = file_of(with("\"record_after_fail_ms\": 300"));
    CHECK(file.fields == list("record_after_fail_ms"));
    CHECK(file.intent.record_after_fail_ms == std::optional<std::int64_t>(300));
    CHECK(file_of(with("\"record_after_fail_ms\": 1")).intent.record_after_fail_ms == std::optional<std::int64_t>(1));
    CHECK(file_of(with("\"record_after_fail_ms\": 600000")).intent.record_after_fail_ms == std::optional<std::int64_t>(600000));

    // Invalid values are refused in request files and serve inline intent.
    for (const char* bad : {"\"record_after_fail_ms\": 0", "\"record_after_fail_ms\": -10",
                            "\"record_after_fail_ms\": 600001", "\"record_after_fail_ms\": 1.5",
                            "\"record_after_fail_ms\": \"300\"", "\"record_after_fail_ms\": null"})
    {
        CHECK(!errors_of(with(bad)).empty());
        CHECK(!read_request_intent(std::string("{") + bad + "}", "intent").file.has_value());
    }
    const RequestFileRead inlineRead = read_request_intent(R"({"scenario":"s.yaml","record_after_fail_ms":250})", "intent");
    CHECK(inlineRead.findings.empty() && inlineRead.file.has_value());
    CHECK(inlineRead.file && inlineRead.file->intent.record_after_fail_ms == std::optional<std::int64_t>(250));

    // File value is inherited when CLI omits it, and attributes missing scenario to the file.
    const RunRequest fromFile = with_request_file(RunRequest{}, file);
    CHECK(fromFile.intent.record_after_fail_ms == std::optional<std::int64_t>(300));
    CHECK(fromFile.origin.has("record_after_fail_ms"));
    CHECK(messages(fromFile) ==
          list("record_after_fail_ms in bench.json needs a scenario: give --scenario <file> or \"scenario\" in bench.json, or leave record_after_fail_ms in bench.json out"));

    // CLI value overrides the request file and drops origin attribution.
    RunRequest cli;
    cli.intent.scenario = "s.yaml";
    cli.intent.record_after_fail_ms = 500;
    const RunRequest merged = with_request_file(cli, file);
    CHECK(merged.intent.record_after_fail_ms == std::optional<std::int64_t>(500));
    CHECK(!merged.origin.has("record_after_fail_ms"));
    CHECK(messages(merged).empty());
}

TEST_CASE(record_events_is_read_validated_and_merged_like_strict)
{
    const RequestFile fileTrue = file_of(with("\"record_events\": true"));
    CHECK(fileTrue.fields == list("record_events"));
    CHECK(fileTrue.intent.record_events);

    const RequestFile fileFalse = file_of(with("\"record_events\": false"));
    CHECK(fileFalse.fields == list("record_events"));
    CHECK(!fileFalse.intent.record_events);

    for (const char* bad : {"\"record_events\": 1", "\"record_events\": \"true\"", "\"record_events\": null",
                            "\"record_events\": []"})
    {
        CHECK(!errors_of(with(bad)).empty());
        CHECK(!read_request_intent(std::string("{") + bad + "}", "intent").file.has_value());
    }

    const RequestFileRead inlineRead = read_request_intent(R"({"record_events":true})", "intent");
    CHECK(inlineRead.findings.empty() && inlineRead.file.has_value());
    CHECK(inlineRead.file && inlineRead.file->intent.record_events);

    // File true sets intent and records origin; CLI true wins over file false (OR merge).
    const RunRequest fromFile = with_request_file(RunRequest{}, fileTrue);
    CHECK(fromFile.intent.record_events);
    CHECK(fromFile.origin.has("record_events"));
    CHECK(messages(fromFile, RequestCommand::Test) ==
          list("test does not accept record_events in bench.json: run one simulation with vehicle_sil_launch run --record-events"));

    RunRequest cliTrue;
    cliTrue.intent.record_events = true;
    const RunRequest mergedFalse = with_request_file(cliTrue, fileFalse);
    CHECK(mergedFalse.intent.record_events);
    CHECK(!mergedFalse.origin.has("record_events"));

    const RunRequest mergedBoth = with_request_file(cliTrue, fileTrue);
    CHECK(mergedBoth.intent.record_events);
    CHECK(!mergedBoth.origin.has("record_events"));
}

TEST_CASE(record_can_is_read_validated_and_merged_like_strict)
{
    const RequestFile fileTrue = file_of(with("\"record_can\": true"));
    CHECK(fileTrue.fields == list("record_can"));
    CHECK(fileTrue.intent.record_can);

    const RequestFile fileFalse = file_of(with("\"record_can\": false"));
    CHECK(fileFalse.fields == list("record_can"));
    CHECK(!fileFalse.intent.record_can);

    for (const char* bad : {"\"record_can\": 1", "\"record_can\": \"true\"", "\"record_can\": null",
                            "\"record_can\": []"})
    {
        CHECK(!errors_of(with(bad)).empty());
        CHECK(!read_request_intent(std::string("{") + bad + "}", "intent").file.has_value());
    }

    const RequestFileRead inlineRead = read_request_intent(R"({"record_can":true})", "intent");
    CHECK(inlineRead.findings.empty() && inlineRead.file.has_value());
    CHECK(inlineRead.file && inlineRead.file->intent.record_can);

    // File true sets intent and records origin; CLI true wins over file false (OR merge).
    const RunRequest fromFile = with_request_file(RunRequest{}, fileTrue);
    CHECK(fromFile.intent.record_can);
    CHECK(fromFile.origin.has("record_can"));
    CHECK(messages(fromFile, RequestCommand::Test) ==
          list("test does not accept record_can in bench.json: run one simulation with vehicle_sil_launch run --record-can"));

    RunRequest cliTrue;
    cliTrue.intent.record_can = true;
    const RunRequest mergedFalse = with_request_file(cliTrue, fileFalse);
    CHECK(mergedFalse.intent.record_can);
    CHECK(!mergedFalse.origin.has("record_can"));

    const RunRequest mergedBoth = with_request_file(cliTrue, fileTrue);
    CHECK(mergedBoth.intent.record_can);
    CHECK(!mergedBoth.origin.has("record_can"));
}

TEST_CASE(request_overrides_allow_bidirectional_cli_override_and_note_unused_record)
{
    const RequestFile req = file_of(with(
        "\"time_policy\": \"free\", \"strict\": true, \"start_paused\": true, \"after_scenario\": \"pause\", "
        "\"record\": [\"A.level\"], \"record_after_fail_ms\": 100, \"record_events\": true, \"record_can\": true"));

    // Explicit CLI overrides clear every boolean/enum field back to its default and strip origin.
    RunRequest cli;
    cli.intent.time_policy = TimePolicy::Realtime;
    cli.intent.strict = false;
    cli.intent.start_paused = false;
    cli.intent.after_scenario = AfterScenario::Stop;
    cli.intent.record_events = false;
    cli.intent.record_can = false;
    RequestOverrides overrides;
    overrides.time_policy = true;
    overrides.strict = true;
    overrides.start_paused = true;
    overrides.after_scenario = true;
    overrides.record_events = true;
    overrides.record_can = true;

    const RunRequest merged = with_request_file(cli, req, overrides);
    CHECK(merged.intent.time_policy == TimePolicy::Realtime);
    CHECK(!merged.intent.strict);
    CHECK(!merged.intent.start_paused);
    CHECK(merged.intent.after_scenario == AfterScenario::Stop);
    CHECK(!merged.intent.record_events);
    CHECK(!merged.intent.record_can);
    CHECK(!merged.origin.has("time_policy"));
    CHECK(!merged.origin.has("strict"));
    CHECK(!merged.origin.has("start_paused"));
    CHECK(!merged.origin.has("after_scenario"));
    CHECK(!merged.origin.has("record_events"));
    CHECK(!merged.origin.has("record_can"));

    // note_unused_record emits request-record-unused only when enabled and timeline is empty.
    const std::filesystem::path dir = project("unused_record_note");
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    RunRequest base;
    base.host.config = "sim.yaml";
    const RequestFile recOnly = file_of(with("\"record_events\": true, \"record_can\": true"));
    const RunRequest fromReq = with_request_file(base, recOnly, RequestOverrides{});

    // Standalone check (default note_unused_record = false) never emits request-record-unused.
    const Checked standalone = check_file(fromReq, CheckOptions{});
    CHECK(codes(standalone, "request-record-unused").empty());

    // Run check (note_unused_record = true) without timeline emits request-record-unused.
    CheckOptions runCheck;
    runCheck.note_unused_record = true;
    const Checked withoutTimeline = check_file(fromReq, runCheck);
    check_text(codes(withoutTimeline, "request-record-unused"), "request-record-unused ");
    for (const Finding& f : withoutTimeline.findings)
    {
        if (f.code == "request-record-unused")
        {
            CHECK(f.severity == Severity::Note);
            CHECK(f.message.find("record_events, record_can in bench.json") != std::string::npos);
        }
    }

    // With timeline set, no request-record-unused note is emitted.
    RunRequest withTimeline = fromReq;
    withTimeline.host.timeline = "out.json";
    CHECK(codes(check_file(withTimeline, runCheck), "request-record-unused").empty());

    // In serve / serve --once (live_can = true), record_can is active for live CAN streaming even
    // without --timeline, so record_can must NOT emit request-record-unused while timeline-only
    // record_events still does!
    CheckOptions liveCanCheck;
    liveCanCheck.note_unused_record = true;
    liveCanCheck.live_can = true;
    const Checked bothWithLiveCan = check_file(fromReq, liveCanCheck);
    check_text(codes(bothWithLiveCan, "request-record-unused"), "request-record-unused ");
    for (const Finding& f : bothWithLiveCan.findings)
    {
        if (f.code == "request-record-unused")
        {
            CHECK(f.message.find("record_events in bench.json is not used") != std::string::npos);
            CHECK(f.message.find("record_can") == std::string::npos);
        }
    }
    const RunRequest canOnlyReq = with_request_file(base, file_of(with("\"record_can\": true")), RequestOverrides{});
    CHECK(codes(check_file(canOnlyReq, liveCanCheck), "request-record-unused").empty());
    check_text(codes(check_file(canOnlyReq, runCheck), "request-record-unused"), "request-record-unused ");

    // When CLI explicitly disables record_events and record_can, no note is emitted either.
    RequestOverrides disableRec;
    disableRec.record_events = true;
    disableRec.record_can = true;
    const RunRequest disabled = with_request_file(base, recOnly, disableRec);
    CHECK(codes(check_file(disabled, runCheck), "request-record-unused").empty());
}

TEST_CASE(validate_test_request_file_enforces_batch_compatibility_matrix)
{
    // All shared batch-compatible keys + all harmless default values are accepted.
    const RequestFile accepted = file_of(
        with("\"variant\": \"medium\", \"params\": { \"fill\": 5 }, \"disable\": [\"Aux\"], \"enable\": [\"Log\"], "
             "\"connect\": { \"CAN1\": \"vcan0\", \"ETH\": \"none\" }, \"time_policy\": \"free\", \"speed\": 2, "
             "\"strict\": true, \"stop_at_ms\": 500, \"late_tolerance_ms\": 25, "
             "\"start_paused\": false, \"after_scenario\": \"stop\", \"record\": [], "
             "\"record_events\": false, \"record_can\": false, \"manual\": []"));
    CHECK(validate_test_request_file(accepted).empty());

    // Every batch-incompatible setting is rejected with a clear message naming the key and file.
    const std::vector<std::pair<std::string, std::string>> rejected = {
        {"\"scenario\": \"a.yaml\"", "test does not accept scenario in bench.json:"},
        {"\"case\": \"nominal\"", "test does not accept case in bench.json:"},
        {"\"manual\": [\"Hil\"]", "test does not accept manual in bench.json:"},
        {"\"start_paused\": true", "test does not accept start_paused in bench.json:"},
        {"\"after_scenario\": \"pause\"", "test does not accept after_scenario in bench.json \"pause\":"},
        {"\"record\": [\"Engine.speed\"]", "test does not accept record in bench.json:"},
        {"\"record_after_fail_ms\": 300", "test does not accept record_after_fail_ms in bench.json:"},
        {"\"record_events\": true", "test does not accept record_events in bench.json:"},
        {"\"record_can\": true", "test does not accept record_can in bench.json:"},
        {"\"allow_scenarios\": true", "test does not accept allow_scenarios in bench.json:"},
        {"\"samples\": \"every_step\"", "test does not accept samples in bench.json:"},
        {"\"samples\": [\"Engine\"]", "test does not accept samples in bench.json:"},
    };
    for (const auto& [fragment, expectedPrefix] : rejected)
    {
        const RequestFile file = file_of(with(fragment));
        const std::vector<Finding> errors = validate_test_request_file(file);
        CHECK(!errors.empty());
        if (!errors.empty())
        {
            CHECK(errors.front().code == "usage");
            CHECK(errors.front().message.rfind(expectedPrefix, 0) == 0);
        }
    }
}

TEST_CASE(allow_scenarios_request_file_validation_and_run_wide_params)
{
    // Read and merge allow_scenarios from request file and inline intent.
    const RequestFile fileTrue = file_of(with("\"allow_scenarios\": true"));
    CHECK(fileTrue.intent.allow_scenarios);
    const RequestFile fileFalse = file_of(with("\"allow_scenarios\": false"));
    CHECK(!fileFalse.intent.allow_scenarios);
    const RequestFileRead inlineRead = read_request_intent(R"({"allow_scenarios": true})", "intent");
    CHECK(inlineRead.file && inlineRead.file->intent.allow_scenarios);
    CHECK(errors_of(with("\"allow_scenarios\": \"yes\"")).find("allow_scenarios must be true or false") != std::string::npos);

    RunRequest base;
    base.host.config = "sim.yaml";
    base.host.stdin_commands = true;
    const RunRequest merged = with_request_file(base, fileTrue);
    CHECK(merged.intent.allow_scenarios);
    CHECK(validate_request(merged, RequestCommand::Run).empty());
    CHECK(validate_request(merged, RequestCommand::Check).empty());

    // Run without --stdin-commands refuses allow_scenarios (watch-item #1).
    {
        RunRequest noStdin = merged;
        noStdin.host.stdin_commands = false;
        const std::vector<std::string> errs = messages(noStdin, RequestCommand::Run);
        CHECK(!errs.empty());
        CHECK(errs.front().find("--stdin-commands") != std::string::npos);
        // Check does not require host.stdin_commands.
        CHECK(validate_request(noStdin, RequestCommand::Check).empty());
    }

    // Reject in RequestCommand::Test.
    {
        const std::vector<std::string> errs = messages(merged, RequestCommand::Test);
        CHECK(!errs.empty());
        CHECK(errs.front().find("allow_scenarios") != std::string::npos);
    }

    // Reject combined with static scenario / case / after_scenario: pause / record_after_fail_ms.
    {
        RunRequest both = merged;
        both.intent.scenario = "s.yaml";
        CHECK(!messages(both, RequestCommand::Run).empty());
        CHECK(!messages(both, RequestCommand::Check).empty());
    }
    {
        RunRequest withCase = merged;
        withCase.intent.scenario_case = "nominal";
        CHECK(!messages(withCase, RequestCommand::Run).empty());
    }
    {
        RunRequest withPause = merged;
        withPause.intent.after_scenario = AfterScenario::Pause;
        CHECK(!messages(withPause, RequestCommand::Run).empty());
    }
    {
        RunRequest withTail = merged;
        withTail.intent.record_after_fail_ms = 200;
        CHECK(!messages(withTail, RequestCommand::Run).empty());
    }

    // Run-wide params with allow_scenarios: true do NOT trigger request-params-unused in check_file().
    {
        const std::filesystem::path dir = project("allow_scenarios_params");
        std::ofstream(dir / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\nparticipants:\n  - name: A\n    command: [a]\n    describe: false\n";
        const RequestFile withParams = file_of(with("\"allow_scenarios\": true, \"params\": { \"target\": 50 }"));
        RunRequest r;
        r.host.config = (dir / "sim.yaml").string();
        r = with_request_file(r, withParams);
        const Checked checked = check_file(r);
        CHECK(codes(checked, "request-params-unused").empty());
    }
}

TEST_CASE(request_file_reads_and_merges_can_faults)
{
    const RequestFile file = file_of(
        with(R"("faults": [
          {"network": "J1939_CAN", "participant": "Engine", "direction": "both", "from_ms": 0, "until_ms": 100},
          {"network": "J1939_CAN", "participant": "Dashboard", "controller": "CAN1", "direction": "rx", "from_ms": 50, "until_ms": 200}
        ])"));
    CHECK_EQ(file.intent.faults.size(), std::size_t{2});
    CHECK(file.intent.faults[0].network == "J1939_CAN" && file.intent.faults[0].participant == "Engine" &&
          !file.intent.faults[0].controller.has_value() && file.intent.faults[0].direction == CanFaultDirection::Both &&
          file.intent.faults[0].from_ms == 0 && file.intent.faults[0].until_ms == 100);
    CHECK(file.intent.faults[1].controller == std::optional<std::string>("CAN1") &&
          file.intent.faults[1].direction == CanFaultDirection::Rx && file.intent.faults[1].from_ms == 50 &&
          file.intent.faults[1].until_ms == 200);
    CHECK(file.fields == list("faults"));

    // Inline serve intent also accepts faults.
    const RequestFileRead inlineRead = read_request_intent(
        R"({"faults": [{"network": "CAN1", "participant": "A", "direction": "tx", "from_ms": 10, "until_ms": 20}]})",
        "intent");
    CHECK(inlineRead.file && inlineRead.file->intent.faults.size() == 1 &&
          inlineRead.file->intent.faults[0].direction == CanFaultDirection::Tx);

    // Merge preserves request-file faults followed by caller faults and records origin.
    RunRequest caller;
    caller.intent.faults.push_back(CanFaultConfig{"CAN2", "Brake", std::nullopt, CanFaultDirection::Tx, 10, 30, 0});
    const RunRequest merged = with_request_file(caller, file);
    CHECK_EQ(merged.intent.faults.size(), std::size_t{3});
    CHECK(merged.intent.faults[0].participant == "Engine" && merged.intent.faults[2].participant == "Brake");
    CHECK(merged.origin.has("faults"));

    // Rejects invalid fault entries in JSON (unquoted strings, bad direction, unknown keys, missing keys, bad range).
    CHECK(errors_of(with("\"faults\": {}")).find("faults must be a list") != std::string::npos);
    CHECK(errors_of(with(R"("faults": [{"network": 1, "participant": "Engine", "direction": "tx", "from_ms": 0, "until_ms": 10}])"))
              .find("network must be a non-empty string") != std::string::npos);
    CHECK(errors_of(with(R"("faults": [{"network": "CAN1", "participant": "Engine", "direction": "all", "from_ms": 0, "until_ms": 10}])"))
              .find("direction must be tx, rx or both") != std::string::npos);
    CHECK(errors_of(with(R"("faults": [{"network": "CAN1", "participant": "Engine", "direction": "tx", "from_ms": -1, "until_ms": 10}])"))
              .find("from_ms must be an integer from 0") != std::string::npos);
    CHECK(errors_of(with(R"("faults": [{"network": "CAN1", "participant": "Engine", "direction": "tx", "from_ms": 0, "until_ms": 10, "bad": 1}])"))
              .find("unknown key 'bad'") != std::string::npos);
    CHECK(errors_of(with(R"("faults": [{"network": "CAN1", "direction": "tx", "from_ms": 0, "until_ms": 10}])"))
              .find("faults[0] has no participant") != std::string::npos);
}

TEST_CASE(samples_request_file_parsing_merge_validation_and_check)
{
    // Read "every_step" and participant lists (with first-seen deduplication) from request file and inline intent.
    const RequestFile every = file_of(with(R"("samples": "every_step")"));
    CHECK(every.intent.samples.mode == SamplesSelection::Mode::EveryStep);
    CHECK(every.intent.samples.participants.empty());
    CHECK(every.fields == list("samples"));

    const RequestFile picked = file_of(with(R"("samples": ["Engine", "Dashboard", "Engine"])"));
    CHECK(picked.intent.samples.mode == SamplesSelection::Mode::Participants);
    CHECK(picked.intent.samples.participants == list("Engine", "Dashboard"));
    CHECK(picked.fields == list("samples"));

    const RequestFileRead inlineEvery = read_request_intent(R"({"samples": "every_step"})", "intent");
    CHECK(inlineEvery.file && inlineEvery.file->intent.samples.mode == SamplesSelection::Mode::EveryStep);
    const RequestFileRead inlineList = read_request_intent(R"({"samples": ["A", "B", "A"]})", "intent");
    CHECK(inlineList.file && inlineList.file->intent.samples.mode == SamplesSelection::Mode::Participants &&
          inlineList.file->intent.samples.participants == list("A", "B"));

    // Reject invalid forms: null, empty array, wrong strings, empty items, non-strings, wrong types.
    for (const char* bad : {R"("samples": null)", R"("samples": [])", R"("samples": "")",
                            R"("samples": "as_sent")", R"("samples": "all")", R"("samples": [""])",
                            R"("samples": ["Engine", ""])", R"("samples": [1])", R"("samples": true)",
                            R"("samples": {})"})
    {
        CHECK(!errors_of(with(bad)).empty());
    }

    // Merge: request file applies when caller left samples default; explicit caller overrides file.
    RunRequest base;
    base.host.config = "sim.yaml";
    const RunRequest merged = with_request_file(base, picked);
    CHECK(merged.intent.samples == picked.intent.samples);
    CHECK(merged.origin.has("samples"));

    RunRequest callerExplicit = base;
    callerExplicit.intent.samples.mode = SamplesSelection::Mode::EveryStep;
    const RunRequest callerWins = with_request_file(callerExplicit, picked);
    CHECK(callerWins.intent.samples.mode == SamplesSelection::Mode::EveryStep);
    CHECK(!callerWins.origin.has("samples"));

    // validate_request: free-run Run and Check accept samples (without requiring --stdin-commands).
    CHECK(validate_request(merged, RequestCommand::Run).empty());
    CHECK(validate_request(merged, RequestCommand::Check).empty());
    CHECK(validate_request(with_request_file(base, every), RequestCommand::Run).empty());

    // Reject combined with static scenario (both "every_step" and participant list, for Run and Check).
    for (const RequestFile& f : {every, picked})
    {
        RunRequest withSc = with_request_file(base, f);
        withSc.intent.scenario = "s.yaml";
        CHECK(!messages(withSc, RequestCommand::Run).empty());
        CHECK(!messages(withSc, RequestCommand::Check).empty());
        CHECK(messages(withSc, RequestCommand::Run).front().find("samples in bench.json cannot be used with --scenario") !=
              std::string::npos);
        CHECK(!messages(with_request_file(base, f), RequestCommand::Test).empty());
    }

    // Programmatic empty participant list is rejected in validate_request().
    {
        RunRequest bad = base;
        bad.intent.samples.mode = SamplesSelection::Mode::Participants;
        CHECK(!messages(bad, RequestCommand::Run).empty());
        bad.intent.samples.participants = {""};
        CHECK(!messages(bad, RequestCommand::Run).empty());
    }

    // check_file() validates unknown, disabled, describe: false, and static scenario conflict.
    {
        const std::filesystem::path dir = project("samples_check");
        std::ofstream(dir / "project" / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks: []\n"
            << "participants:\n"
            << "  - name: Raw\n"
            << "    command: [missing/a]\n"
            << "    describe: false\n"
            << "  - name: Off\n"
            << "    command: [missing/b]\n"
            << "    enabled: false\n";
        CheckOptions fileOnly;
        fileOnly.file_only = true;

        RunRequest req;
        req.host.config = (dir / "project" / "sim.yaml").string();

        // Unknown, disabled, and describe: false are each rejected with their distinct finding codes.
        const auto count_samples_findings = [](const Checked& rep) {
            return static_cast<std::size_t>(std::count_if(rep.findings.begin(), rep.findings.end(), [](const Finding& f) {
                return f.code.rfind("samples-", 0) == 0;
            }));
        };
        const RequestFile badNames = file_of(with(R"("samples": ["Ghost", "Off", "Raw"])"));
        const Checked checkedBad = check_file(with_request_file(req, badNames), fileOnly);
        CHECK(!checkedBad.passed());
        CHECK_EQ(checkedBad.errors(), std::size_t{3});
        CHECK_EQ(count_samples_findings(checkedBad), std::size_t{3});
        check_text(codes(checkedBad, "samples-"),
                   "samples-unknown-participant samples-unsupported-participant samples-disabled-participant ");

        // "every_step" passes file_only without rejecting Raw or Off.
        const Checked checkedAll = check_file(with_request_file(req, every), fileOnly);
        CHECK(checkedAll.passed());
        check_text(codes(checkedAll, "samples-"), "");

        // Static scenario + samples fails as usage in check_file() directly too.
        RunRequest withSc = with_request_file(req, every);
        withSc.intent.scenario = (dir / "project" / "scenarios" / "drive.yaml").string();
        const Checked checkedConflict = check_file(withSc, fileOnly);
        CHECK(checkedConflict.usage && !checkedConflict.passed());
    }

    // Full check_file() (file_only=false): no duplicate samples-* findings, and rejects ECUs
    // without a usable control link (--no-control, old wire version, non-silkit transport).
    {
        using namespace std::chrono_literals;
        const std::filesystem::path dir = project("samples_full_check");
        const std::filesystem::path proj = dir / "project";
        const vehicle_sil::config::test::InDirectory there(proj);

#ifdef _WIN32
        const std::filesystem::path ecu_exe = proj / "dummy_ecu.exe";
#else
        const std::filesystem::path ecu_exe = proj / "dummy_ecu";
#endif
        std::ofstream(ecu_exe, std::ios::binary) << "#!/bin/sh\n";
        std::filesystem::permissions(ecu_exe, std::filesystem::perms::owner_all);
        const std::optional<ExecutableStamp> stamp = executable_stamp(ecu_exe);
        CHECK(stamp.has_value());
        if (!stamp)
        {
            return;
        }
        const std::string ecu_cmd = ecu_exe.filename().string();
        const int cur_ver = static_cast<int>(vehicle_sil::control::wire::kVersion);
        const int cur_rev = static_cast<int>(vehicle_sil::control::wire::kRevision);

        const auto make_desc = [&](std::string name, std::optional<vehicle_sil::ControlOffer> ctrl) {
            vehicle_sil::EcuDescription d;
            d.name = std::move(name);
            d.step = 1ms;
            d.features = {"sample-every-step"};
            d.control = std::move(ctrl);
            return d;
        };
        const std::string saved_dir = canonical_directory_utf8(proj);
        const std::vector<SavedDescription> saved = {
            SavedDescription{"Good", {ecu_cmd}, *stamp,
                             vehicle_sil::to_json(make_desc("Good", vehicle_sil::ControlOffer{"silkit", cur_ver, cur_rev})),
                             saved_dir},
            SavedDescription{"NoCtrl", {ecu_cmd}, *stamp, vehicle_sil::to_json(make_desc("NoCtrl", std::nullopt)),
                             saved_dir},
            SavedDescription{"OldWire", {ecu_cmd}, *stamp,
                             vehicle_sil::to_json(make_desc("OldWire", vehicle_sil::ControlOffer{"silkit", 1, 0})),
                             saved_dir},
            SavedDescription{"OtherTr", {ecu_cmd}, *stamp,
                             vehicle_sil::to_json(make_desc("OtherTr", vehicle_sil::ControlOffer{"other", cur_ver, cur_rev})),
                             saved_dir},
        };
        CHECK(write_saved_descriptions(proj / "descriptions.json", saved).empty());

        std::ofstream(proj / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks: []\n"
            << "participants:\n"
            << "  - name: Good\n"
            << "    command: [" << ecu_cmd << "]\n"
            << "  - name: Raw\n"
            << "    command: [" << ecu_cmd << "]\n"
            << "    describe: false\n"
            << "  - name: Off\n"
            << "    command: [" << ecu_cmd << "]\n"
            << "    enabled: false\n"
            << "  - name: NoCtrl\n"
            << "    command: [" << ecu_cmd << "]\n"
            << "  - name: OldWire\n"
            << "    command: [" << ecu_cmd << "]\n"
            << "  - name: OtherTr\n"
            << "    command: [" << ecu_cmd << "]\n";

        RunRequest req;
        req.host.config = "sim.yaml";
        req.host.descriptions = "descriptions.json";

        // Valid participant passes cleanly with zero errors.
        const Checked goodChecked = check_file(with_request_file(req, file_of(with(R"("samples": ["Good"])"))));
        CHECK(goodChecked.passed());
        CHECK_EQ(goodChecked.errors(), std::size_t{0});
        check_text(codes(goodChecked, "samples-"), "");

        // Single unknown, disabled, or describe: false emits exactly 1 error (never duplicated).
        const auto count_samples_findings = [](const Checked& rep) {
            return static_cast<std::size_t>(std::count_if(rep.findings.begin(), rep.findings.end(), [](const Finding& f) {
                return f.code.rfind("samples-", 0) == 0;
            }));
        };
        for (const auto& [json_frag, expected_code] : std::vector<std::pair<std::string, std::string>>{
                 {R"("samples": ["Ghost"])", "samples-unknown-participant"},
                 {R"("samples": ["Off"])", "samples-disabled-participant"},
                 {R"("samples": ["Raw"])", "samples-unsupported-participant"},
             })
        {
            const Checked res = check_file(with_request_file(req, file_of(with(json_frag))));
            CHECK(!res.passed());
            CHECK_EQ(res.errors(), std::size_t{1});
            CHECK_EQ(count_samples_findings(res), std::size_t{1});
            check_text(codes(res, "samples-"), expected_code + " ");
        }

        // Combined invalid names emit exactly 3 errors (no duplicate findings).
        const Checked threeBad = check_file(with_request_file(req, file_of(with(R"("samples": ["Ghost", "Off", "Raw"])"))));
        CHECK(!threeBad.passed());
        CHECK_EQ(threeBad.errors(), std::size_t{3});
        CHECK_EQ(count_samples_findings(threeBad), std::size_t{3});
        check_text(codes(threeBad, "samples-"),
                   "samples-unknown-participant samples-unsupported-participant samples-disabled-participant ");

        // ECUs without a usable control link (--no-control, old wire version, non-silkit transport)
        // are each rejected with exactly 1 samples-unsupported-participant error.
        for (const auto& [target, expected_substr] : std::vector<std::pair<std::string, std::string>>{
                 {"NoCtrl", "does not offer a control link"},
                 {"OldWire", "offers control messages of version 1"},
                 {"OtherTr", "offers its control link over transport 'other'"},
             })
        {
            const Checked res =
                check_file(with_request_file(req, file_of(with("\"samples\": [\"" + target + "\"]"))));
            CHECK(!res.passed());
            CHECK_EQ(res.errors(), std::size_t{1});
            CHECK_EQ(count_samples_findings(res), std::size_t{1});
            check_text(codes(res, "samples-"), "samples-unsupported-participant ");
            const auto it = std::find_if(res.findings.begin(), res.findings.end(), [](const Finding& f) {
                return f.code == "samples-unsupported-participant";
            });
            CHECK(it != res.findings.end() && it->message.find(expected_substr) != std::string::npos);
        }
    }
}

TEST_CASE(xl_selection_requires_one_identity_for_each_channel_and_survives_request_merge)
{
    for (const std::string invalid : {"null", "{}", R"({"A":[1,2,3]})", R"({"A":[1,2,3,4,5]})",
                                       R"({"A":[true,2,3,4]})", R"({"A":[1,"2",3,4]})", R"({"A":[1,2,-1,4]})",
                                       R"({"A":[1,2,3,4294967296]})", R"({"B":[1,2,3,4]})",
                                       R"({"A":[1,2,3,4],"A":[1,2,3,4]})"})
    {
        CHECK(!read_request_intent(R"({"connect":{"A":"virtual:1"},"expect_xl":)" + invalid + "}", "intent").file);
    }
    for (const auto* invalid : {
             R"("connect":{"A":"none"},"expect_xl":{"A":[1,2,3,4]})",
             R"("connect":{"A":"socketcan:can0"},"expect_xl":{"A":[1,2,3,4]})",
             R"("connect":{"A":"virtual:1","B":"virtual:2"},"expect_xl":{"A":[1,2,3,4],"B":[1,2,3,4]})",
             R"("connect":{"A":"virtual:1","B":"xl:virtual:01"},"expect_xl":{"A":[1,2,3,4],"B":[1,2,3,5]})"})
    {
        CHECK(!read_request_file(with(invalid), "request").file);
    }
    const auto file = file_of(with(R"("expect_xl":{"A":[1,2,0,4]},"connect":{"A":"virtual:1"})"));
    RunRequest cli;
    for (const auto& conflict : std::vector<ConnectRequest>{{"A", "none"}, {"A", "virtual:2"}, {"A", "physical:2"}})
    {
        cli.intent.connect = {conflict};
        const auto merged = with_request_file(cli, file);
        for (const auto command : {RequestCommand::Run, RequestCommand::Check})
        {
            const auto errors = messages(merged, command);
            CHECK(std::find(errors.begin(), errors.end(),
                            "--connect cannot override the expect_xl selection for A") != errors.end());
        }
        std::vector<std::string> from_file;
        CHECK(merge_connect(cli.intent.connect, file.intent.connect, &from_file) == cli.intent.connect);
        CHECK(from_file.empty());
    }
    cli.intent.connect = {{"B", "packet:eth0"}};
    CHECK(messages(with_request_file(cli, file)).empty());
    const auto request = with_request_file(RunRequest{}, file);
    CHECK(messages(request).empty());
    const SimulationConfig missing;
    const auto counted = connect_for_config(missing, request.intent.connect, request.origin);
    CHECK(counted.connect.size() == 1);
    CHECK(!check_connections(missing, {}, counted.connect, nullptr).findings.empty());
}

TEST_CASE(xl_selection_checks_file_and_added_targets_by_network_kind_before_any_tool_lookup)
{
    using namespace vehicle_sil::config::test::check_setup;
    using vehicle_sil::NetworkKind;
    const auto pinned = file_of(with(R"("connect":{"A":"virtual:1"},"expect_xl":{"A":[1,2,3,4]})"));
    for (const std::string target : {"virtual:1", "physical:1", "xl:virtual:3", "xl:logger"})
    {
        RunRequest cli;
        cli.intent.connect = {{"B", target}};
        const auto both = file_of(with(R"("connect":{"A":"virtual:1","B":")" + target +
                                       R"("},"expect_xl":{"A":[1,2,3,4]})"));
        for (const auto& request : {with_request_file(RunRequest{}, both), with_request_file(cli, pinned)})
        {
            CHECK(messages(request, RequestCommand::Run).empty());
            CHECK(messages(request, RequestCommand::Check).empty());
            Setup setup;
            setup.network("A", NetworkKind::Can, 1).network("B", NetworkKind::Can, 2);
            const auto counted = connect_for_config(setup.config, request.intent.connect, request.origin);
            FakeTools fake;
            auto tools = fake.tools();
            const auto find = tools.find;
            int lookups = 0;
            tools.find = [&](std::string_view name) {
                ++lookups;
                return find(name);
            };
            const auto missing = check_connections(setup.config, {}, counted.connect, &tools);
            CHECK(missing.findings.size() == 1 && missing.findings.front().severity == Severity::Error &&
                  missing.findings.front().message == "expect_xl is missing the XL connection for B");
            CHECK(missing.outside.empty() && lookups == 0 && fake.runs.empty());

            auto& b = setup.config.networks.back();
            b.kind = NetworkKind::Ethernet;
            b.external.emplace().all_frames = true;
            const auto mixed = check_connections(setup.config, {}, counted.connect, &tools);
            CHECK(mixed.findings.empty() && mixed.outside.size() == 2 && lookups == 2);
            CHECK(mixed.outside.at(1).target == target && mixed.outside.at(1).tool == "vehicle_sil_ethernet_bridge");
            CHECK(mixed.outside.at(1).arguments.has_value());
            const auto& args = *mixed.outside.at(1).arguments;
            CHECK(std::find(args.begin(), args.end(), "--expect-xl") == args.end());
            setup.config.networks.front().kind = NetworkKind::Ethernet;
            const auto wrong = check_connections(setup.config, {}, counted.connect, &tools);
            CHECK(wrong.findings.size() == 1 && wrong.findings.front().severity == Severity::Error);
            CHECK(wrong.outside.empty() && lookups == 2);
        }
    }
}

TEST_CASE(xl_selection_refusal_reports_the_time_lock_before_executable_lookup)
{
    const auto dir = project("xl_time_lock");
    const vehicle_sil::config::test::InDirectory there(dir / "project");
    std::ofstream("can.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks:\n  - name: A\n    kind: can\n  - name: B\n    kind: can\n"
           "participants:\n  - name: Engine\n    command: [missing/engine]\n";
    const auto file = file_of(with(R"("connect":{"A":"virtual:1","B":"virtual:1"},"expect_xl":{"A":[1,2,3,4]})"));
    RunRequest given;
    given.host.config = "can.yaml";
    for (const auto policy : {TimePolicy::Realtime, TimePolicy::Free})
    {
        auto request = with_request_file(given, file);
        request.intent.time_policy = policy;
        std::vector<TimeLock> notifications;
        const auto result = check_file(request, {}, [&](const TimeLock& lock) { notifications.push_back(lock); });
        CHECK(!result.passed() && result.config && result.errors() == 1);
        check_text(codes(result, "connect-"), "connect-target ");
        CHECK(result.time_lock.locked == (policy == TimePolicy::Realtime));
        CHECK(result.time_lock.because() == list("A", "B"));
        CHECK(notifications.size() == 1 && notifications.front() == result.time_lock);
        CHECK(result.participant_base.empty() && result.participants.empty() && result.outside.empty());
    }
    given.intent.connect = {{"B", "none"}};
    CheckOptions options;
    options.file_only = true;
    const auto corrected = check_file(with_request_file(given, file), options);
    CHECK(corrected.passed() && corrected.time_lock.locked && corrected.time_lock.because() == list("A"));
}

TEST_CASE(xl_selection_reaches_each_bridge_once_and_relisting_cannot_replace_it)
{
    using namespace vehicle_sil::config::test::check_setup;
    Setup setup;
    setup.network("A", vehicle_sil::NetworkKind::Can, 1).network("B", vehicle_sil::NetworkKind::Can, 2);
    FakeTools fake;
    fake.xl_virtual = XlVirtualResolution{{}, {{1, 100, 0, 0, 0}, {2, 100, 1, 0, 1}}};
    const auto tools = fake.tools();
    const auto check = [&](const std::string& members) {
        const auto request = with_request_file(RunRequest{}, file_of(with(members)));
        CHECK(messages(request).empty());
        return check_connections(setup.config, {}, request.intent.connect, &tools);
    };
    const auto expect = [](const NetworkOutside& outside, const std::string& tuple) {
        CHECK(outside.arguments.has_value());
        const auto& args = *outside.arguments;
        CHECK(std::count(args.begin(), args.end(), "--expect-xl") == 1);
        CHECK(args.size() >= 2 && args[args.size() - 2] == "--expect-xl" && args.back() == tuple);
    };
    const auto single = check(R"("connect":{"A":"virtual:1"},"expect_xl":{"A":[100,0,0,0]})");
    CHECK(single.findings.empty());
    expect(single.outside.at(0), "100,0,0,0");
    const auto physical = check(R"("connect":{"A":"xl:physical:01"},"expect_xl":{"A":[200,1,4294967295,2]})");
    CHECK(physical.findings.empty());
    expect(physical.outside.at(0), "200,1,4294967295,2");
    CHECK(fake.xl_virtual_calls == 0);
    const auto changed = check(R"("connect":{"A":"virtual:1","B":"virtual:2"},"expect_xl":{"B":[100,1,23,1],"A":[100,0,0,0]})");
    CHECK(!changed.findings.empty());
    CHECK(!changed.outside.at(0).arguments && !changed.outside.at(1).arguments);
    const auto valid = check(R"("expect_xl":{"B":[100,1,0,1],"A":[100,0,0,0]},"connect":{"A":"xl:virtual:01","B":"virtual:2"})");
    CHECK(valid.findings.empty());
    expect(valid.outside.at(0), "100,0,0,0");
    expect(valid.outside.at(1), "100,1,0,1");
    CHECK(fake.xl_virtual_calls == 2);
    const auto old = check(R"("connect":{"A":"virtual:1"})");
    CHECK(outside_text(old).find("--expect-xl") == std::string::npos);
}
