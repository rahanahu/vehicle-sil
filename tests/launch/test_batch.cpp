// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch test (launch/test.hpp) without a process: the list of the scenario files,
// what ends a test before its first run, the runs that start nothing, and the report for people
// and as JSON. The runs themselves: launch_run.test_command (launch_run_launcher.cpp).

#include "cli_request.hpp"
#include "cli_spec.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/json/json_reader.hpp"
#include "vehicle_sil/launch/test.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/scenario/detail/read_counters.hpp"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;

namespace {

std::filesystem::path fresh_dir(const char* name)
{
    const auto dir = std::filesystem::path(VEHICLE_SIL_LAUNCH_SCRATCH) / name;
    std::filesystem::remove_all(dir);
    std::filesystem::create_directories(dir);
    return dir;
}

void write(const std::filesystem::path& file, const std::string& text) { std::ofstream(file, std::ios::binary) << text; }

std::string shown(const ScenarioList& list)
{
    std::string out;
    for (const TestScenario& scenario : list.scenarios)
    {
        out += scenario.shown + "\n";
    }
    for (const Finding& error : list.errors)
    {
        out += "E " + error.code + ": " + error.message + "\n";
    }
    return out;
}

/// test_file() of the file `name` in `dir`, from that directory: the outputs name the file and the
/// scenarios as a user who stands there does. (The scenarios are read by the names they are shown
/// with.)
TestReport test_in(const std::filesystem::path& dir, const std::string& name, TestOptions options)
{
    const vehicle_sil::config::test::InDirectory there(dir);
    options.request.host.config = name;
    return test_file(options);
}

std::string results(const TestReport& report)
{
    std::string out;
    for (const TestRun& run : report.runs)
    {
        out += run.variant + " " + run.scenario + " " + std::to_string(static_cast<int>(run.result)) + "\n";
    }
    return out;
}

/// Two variants of a participant whose executable is missing: every check fails, nothing starts.
const char* const kConfig = "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                            "  - name: Engine\n    command: [missing/engine]\n"
                            "variants:\n  small: {}\n  medium: { params: { depth: 4 } }\n";
const char* const kPlain = "vehicle_sil_scenario: 2\nparams: { fill: 1 }\nsteps:\n  - set: { Engine.level: \"${fill}\" }\n";

} // namespace

TEST_CASE(the_scenarios_of_a_directory_come_in_the_order_of_their_names)
{
    const auto dir = fresh_dir("batch-list");
    // Written in another order than they are listed in; 'C' sorts before 'a' (bytes).
    for (const char* name : {"b.yaml", "notes.txt", "a.yml", "C.JSON", "yaml", ".yaml", "z.yaml.bak"})
    {
        write(dir / name, "x");
    }
    std::filesystem::create_directories(dir / "sub.yaml");
    write(dir / "sub.yaml" / "inner.yaml", "x");
    std::filesystem::create_directories(dir / "empty");
    const std::string d = dir.generic_string();
    check_text(shown(list_scenarios({d})), d + "/C.JSON\n" + d + "/a.yml\n" + d + "/b.yaml\n");
    // Each is read by the name it is shown with: the name is that of the file.
    for (const TestScenario& scenario : list_scenarios({d, d + "/"}).scenarios)
    {
        CHECK(std::filesystem::is_regular_file(vehicle_sil::process::path_from_utf8(scenario.shown)));
    }
    // Files as given, in the order given, also one that is no .yaml and one named twice.
    check_text(shown(list_scenarios({d + "/notes.txt", d + "/", d + "/b.yaml"})),
             d + "/notes.txt\n" + d + "/C.JSON\n" + d + "/a.yml\n" + d + "/b.yaml\n" + d + "/b.yaml\n");
    check_text(shown(list_scenarios({d + "/none.yaml", d + "/empty", d + "/b.yaml"})),
             d + "/b.yaml\n"
             "E usage: " + d + "/none.yaml: there is no such file or directory: check the path (it is relative to "
             "the current directory, as the configuration file is)\n"
             "E usage: " + d + "/empty: the directory has no scenario file (a file directly in it whose name ends "
             "in .yaml, .yml or .json; subdirectories are not searched): name the directory that holds the scenarios, or the "
             "files themselves\n");
}

TEST_CASE(a_test_that_cannot_begin_runs_nothing)
{
    const auto dir = fresh_dir("batch-begin");
    write(dir / "sim.yaml", kConfig);
    write(dir / "plain.yaml", kPlain);
    write(dir / "other.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Engine.level: \"${depth}\" }\n");
    TestOptions options;
    options.scenarios = {{"plain.yaml"}, {"other.yaml"}};

    // A file that is not there.
    const TestReport missing = test_in(dir, "none.yaml", options);
    CHECK(missing.result() == TestResult::Unreadable && missing.exit_code() == 3 && missing.runs.empty());
    check_text(format_test_text(missing), "error: none.yaml: the file does not exist: check the path [file]\n\n"
                                        "cannot read none.yaml: nothing was run\n");

    // A variant the file does not have: the check's words.
    options.variants = {"medium", "smal"};
    const TestReport typo = test_in(dir, "sim.yaml", options);
    CHECK(typo.result() == TestResult::Usage && typo.exit_code() == 4 && typo.runs.empty());
    CHECK(typo.findings.size() == 1);
    if (!(typo.findings.size() == 1))
    {
        return;
    }
    check_text(typo.findings[0].message,
             "--variant smal: the file has no variant with this name (did you mean 'small'?); its variants are small, medium");
    options.variants.clear();

    // A parameter no scenario has (the names: also one that only a variant gives a value); one
    // that only one of them has is fine.
    options.request.intent.params = {ParamValue{"fill", "3", false, ParamSource::CommandLine}, ParamValue{"dept", "2", false, ParamSource::CommandLine}};
    const TestReport unused = test_in(dir, "sim.yaml", options);
    CHECK(unused.result() == TestResult::Usage && unused.runs.empty());
    CHECK(unused.findings.size() == 1);
    if (!(unused.findings.size() == 1))
    {
        return;
    }
    check_text(unused.findings[0].message,
             "--param dept=2: none of the 2 scenarios has a parameter dept (did you mean depth?): their parameters are fill, "
             "depth; remove the option or correct the name");
    check_text(format_test_json(unused).substr(0, 24), "{\n  \"vehicle_sil_test\": ");
    CHECK(format_test_json(unused).find("\"result\": \"usage\",") != std::string::npos);
    options.request.intent.params = {ParamValue{"fill", "3", false, ParamSource::CommandLine}};
    CHECK(test_in(dir, "sim.yaml", options).result() == TestResult::Failed);
    options.request.intent.params.clear();

    // --param passed to a scenario whose template call fails does not raise a false usage error (exit 4);
    // the test runs and reports the template failure (exit 1).
    std::filesystem::create_directories(dir / "templates");
    write(dir / "missing_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/missing.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "cyc_a.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps:\n  - template: cyc_b.yaml\n");
    write(dir / "templates" / "cyc_b.yaml",
          "vehicle_sil_scenario_template: 2\nsteps:\n  - template: cyc_a.yaml\n    params: { throttle: 10 }\n");
    write(dir / "cyclic_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/cyc_a.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "empty_steps.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps: []\n");
    write(dir / "empty_steps_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/empty_steps.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "bad_desc.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer, description: 123 }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "bad_desc_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/bad_desc.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "missing_type.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { default: 1 }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "missing_type_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/missing_type.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "unknown_key.yaml",
          "vehicle_sil_scenario_template: 2\nonly: [small]\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "unknown_key_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/unknown_key.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "dup_key.yaml",
          "vehicle_sil_scenario_template: 2\nname: a\nname: b\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "dup_key_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/dup_key.yaml\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "templates" / "healthy.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps:\n  - set: { Engine.level: \"${throttle}\" }\n");
    write(dir / "mixed_action_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/healthy.yaml\n    set: { Engine.level: 1 }\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "null_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: null\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "params_on_set.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - set: { Engine.level: 1 }\n    params: { throttle: \"${cli_param}\" }\n");
    write(dir / "syntax_err.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - set: [1\n");
    write(dir / "healthy_tpl.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/healthy.yaml\n    params: { throttle: 10 }\n");
    write(dir / "bad_time.yaml",
          "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: \"bad\"\n    set: { Engine.level: 1 }\n");
    for (const char* brokenScenario : {"missing_tpl.yaml", "cyclic_tpl.yaml", "empty_steps_tpl.yaml", "bad_desc_tpl.yaml",
                                       "missing_type_tpl.yaml", "unknown_key_tpl.yaml", "dup_key_tpl.yaml",
                                       "mixed_action_tpl.yaml", "null_tpl.yaml", "params_on_set.yaml", "syntax_err.yaml"})
    {
        TestOptions tplOpts;
        tplOpts.scenarios = {{brokenScenario}};
        tplOpts.request.intent.params = {ParamValue{"cli_param", "50", false, ParamSource::CommandLine, 0, true}};
        const TestReport tplReport = test_in(dir, "sim.yaml", tplOpts);
        CHECK(tplReport.result() == TestResult::Failed);
        CHECK(tplReport.exit_code() == 1);
        CHECK(!tplReport.usage);
        CHECK(tplReport.runs.size() == 2);
    }
    // Genuinely unused --param on a healthy template or a non-template bad_time scenario still returns Usage (exit 4).
    for (const auto& [sc, unusedName] : std::vector<std::pair<std::string, std::string>>{{"healthy_tpl.yaml", "genuinely_unused"},
                                                                                          {"bad_time.yaml", "unused"}})
    {
        TestOptions usageOpts;
        usageOpts.scenarios = {{sc}};
        usageOpts.request.intent.params = {ParamValue{unusedName, "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport usageReport = test_in(dir, "sim.yaml", usageOpts);
        CHECK(usageReport.result() == TestResult::Usage);
        CHECK(usageReport.exit_code() == 4);
        CHECK(usageReport.usage);
        CHECK(usageReport.runs.empty());
    }

    // A participant that someone starts by hand: every run would wait for a person. Refused
    // before the first run, with what to do; left out with --disable, the test runs.
    write(dir / "manual.yaml", "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                               "  - name: Engine\n    command: [missing/engine]\n"
                               "  - name: Hil\n    command: [missing/hil]\n    manual: true\n"
                               "  - name: Off\n    command: [missing/off]\n    manual: true\n    enabled: false\n");
    std::vector<std::string> lines;
    options.observers.write_line = [&lines](std::string_view line) { lines.emplace_back(line); };
    const TestReport manual = test_in(dir, "manual.yaml", options);
    CHECK(manual.result() == TestResult::Usage && manual.exit_code() == 4 && manual.runs.empty() && lines.empty());
    CHECK(manual.findings.size() == 1);
    if (!(manual.findings.size() == 1))
    {
        return;
    }
    check_text(manual.findings[0].message,
             "participant 'Hil' is manual (manual: true in the file): someone starts it by hand, and test starts every run by "
             "itself, so each run would wait for it: leave it out with --disable Hil (a scenario with a step that uses its "
             "variables then fails its check), or run one scenario with it yourself: vehicle_sil_launch run <file> --scenario "
             "<file>");
    options.request.intent.disable = {"Hil"};
    const TestReport without = test_in(dir, "manual.yaml", options);
    CHECK(without.result() == TestResult::Failed && without.runs.size() == 2 && lines.size() == 4);
    // Taken in with --enable: refused as one that the file enables. With variants: which ones.
    options.request.intent.disable = {"Hil"};
    options.request.intent.enable = {"Off"};
    const TestReport enabled = test_in(dir, "manual.yaml", options);
    CHECK(enabled.result() == TestResult::Usage && enabled.findings.size() == 1 &&
          enabled.findings[0].message.rfind("participant 'Off' is manual (manual: true in the file): ", 0) == 0);
    options.request.intent.disable.clear();
    options.request.intent.enable.clear();
    write(dir / "manual-variants.yaml", "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                                        "  - name: Hil\n    command: [missing/hil]\n    manual: true\n"
                                        "variants:\n  small: {}\n  medium: { participants: { Hil: { enabled: false } } }\n"
                                        "  large: {}\n");
    const TestReport some = test_in(dir, "manual-variants.yaml", options);
    CHECK(some.result() == TestResult::Usage && some.findings.size() == 1 &&
          some.findings[0].message.rfind("participant 'Hil' is manual (manual: true in the file, in the variants small and large): ", 0) == 0);
    // Only the variants that run count.
    options.variants = {"medium"};
    CHECK(test_in(dir, "manual-variants.yaml", options).result() == TestResult::Failed);
}

TEST_CASE(a_test_runs_every_variant_with_every_scenario_in_order)
{
    const auto dir = fresh_dir("batch-order");
    write(dir / "sim.yaml", kConfig);
    write(dir / "plain.yaml", kPlain);
    write(dir / "only.yaml", "vehicle_sil_scenario: 2\nonly: [medium]\nsteps:\n  - set: { Engine.level: 1 }\n");
    TestOptions options;
    options.scenarios = {{"plain.yaml"}, {"only.yaml"}};
    std::vector<std::string> lines;
    options.observers.write_line = [&lines](std::string_view line) { lines.emplace_back(line); };

    // Every check fails (the executable is missing): the runs are all there, failed, in the
    // file's order of the variants. One that is not for the variant fails too while the check has
    // another error: it is skipped only if that is all that is wrong.
    const TestReport all = test_in(dir, "sim.yaml", options);
    check_text(results(all), "small plain.yaml 1\nsmall only.yaml 1\nmedium plain.yaml 1\nmedium only.yaml 1\n");
    CHECK(all.result() == TestResult::Failed && all.exit_code() == 1);
    CHECK(all.variants == std::vector<std::string>({"small", "medium"}));
    CHECK(lines.size() == 8);
    if (!(lines.size() == 8))
    {
        return;
    }
    check_text(lines[0], "[vehicle_sil_launch] test 1 of 4: variant small, scenario plain.yaml");
    CHECK(lines[1].rfind("[vehicle_sil_launch] test 1 of 4: variant small, scenario plain.yaml: FAILED (participant 'Engine': ", 0) == 0);
    CHECK(all.runs[1].reason.find(" (and 1 more error)") != std::string::npos);
    CHECK(all.runs[0].run.has_value() && !all.runs[0].run->run.has_value());

    // --variant chooses, in the file's order whatever the order given; --fail-fast leaves the rest.
    options.variants = {"medium"};
    check_text(results(test_in(dir, "sim.yaml", options)), "medium plain.yaml 1\nmedium only.yaml 1\n");
    options.variants = {"medium", "small"};
    options.fail_fast = true;
    const TestReport fast = test_in(dir, "sim.yaml", options);
    check_text(results(fast), "small plain.yaml 1\nsmall only.yaml 4\nmedium plain.yaml 4\nmedium only.yaml 4\n");
    check_text(fast.runs[3].reason, "a run before it failed (--fail-fast)");
    CHECK(!fast.runs[3].run.has_value() && fast.exit_code() == 1);

    // An interrupt that is already there: the first run is the last.
    StopRequests stops;
    stops.request(1); // the source is not read here (no interrupt_name)
    options.fail_fast = false;
    options.lent.stops = &stops;
    const TestReport stopped = test_in(dir, "sim.yaml", options);
    CHECK(stopped.result() == TestResult::Interrupted && stopped.exit_code() == kExitInterrupted);
    check_text(stopped.runs[1].reason, "the test was interrupted before it");
    CHECK(stopped.count(TestRunResult::NotRun) == 3);
}

/// A participant with role: bridge (describe: false; its executable is missing, so nothing starts).
const char* const kBridged = "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                             "  - name: Gateway\n    command: [missing/gateway]\n    role: bridge\n    describe: false\n";

std::string codes_of(const CheckReport& check, std::string_view prefix)
{
    std::string out;
    for (const Finding& f : check.findings)
    {
        if (f.code.rfind(prefix, 0) == 0)
        {
            out += f.code + (f.severity == Severity::Error ? " E\n" : " N\n");
        }
    }
    return out;
}

TEST_CASE(a_run_gives_its_check_the_speed_and_start_paused_of_its_request)
{
    const auto dir = fresh_dir("batch-time-lock");
    write(dir / "sim.yaml", kBridged);
    const auto checked = [&dir](RunRequest request, const CheckOptions& options = {}) {
        request.host.config = vehicle_sil::process::utf8_from_path(dir / "sim.yaml");
        const RunReport report = run_file(request, {}, {}, {}, options);
        CHECK(!report.run.has_value());
        return report.check;
    };
    // The request alone: the note, and the errors for what the run asks for.
    RunRequest request;
    CHECK(checked(request).time_lock.locked);
    check_text(codes_of(checked(request), "outside-"), "outside-speed-set N\n");
    request.intent.speed = 2.0;
    const Checked fast = checked(request);
    check_text(codes_of(fast, "outside-"), "outside-real-time E\n");
    CHECK(format_text(fast).find("--speed 2 is refused") != std::string::npos);
    request.intent.speed.reset();
    request.intent.start_paused = true;
    const Checked paused = checked(request);
    check_text(codes_of(paused, "outside-"), "outside-real-time E\noutside-speed-set N\n"); // errors first
    request.intent.speed = 1.0;
    check_text(codes_of(checked(request), "outside-"), "outside-real-time E\n");
    // A run reads the whole, whatever the check's options say: the participants are looked for.
    CheckOptions only;
    only.file_only = true;
    CHECK(checked(RunRequest{}, only).participants.size() == checked(RunRequest{}).participants.size());
    CHECK(!checked(RunRequest{}, only).participants.empty());
    // A test's speed (as fast as possible) is its default: a note, not a refused --speed max.
    request = RunRequest{};
    request.intent.speed.emplace(std::optional<double>{});
    check_text(codes_of(checked(request), "outside-"), "outside-real-time E\n");
    CheckOptions test_options;
    test_options.fastest_by_default = true;
    const Checked test = checked(request, test_options);
    check_text(codes_of(test, "outside-"), "outside-speed-set N\n");
    request.intent.speed = 0.5;
    const Checked locked = checked(request, test_options);
    check_text(codes_of(locked, "outside-"), "outside-speed-set N\n");
    CHECK(locked.run_timing && locked.run_timing->speed == 1.0);
    CHECK(format_text(locked).find("not at the default speed 0.5") != std::string::npos);

    request.intent.time_policy = TimePolicy::Free;
    const Checked unlocked = checked(request, test_options);
    CHECK(unlocked.run_timing && unlocked.run_timing->speed == 0.5);
    CHECK(unlocked.checked_speed == request.intent.speed);
    check_text(codes_of(unlocked, "outside-"), "outside-not-real-time N\n");
    CHECK(format_text(unlocked).find("the simulation runs at the default speed 0.5") != std::string::npos);

    request.intent.speed = 1.0;
    const Checked real_time = checked(request, test_options);
    CHECK(real_time.run_timing && real_time.run_timing->speed == 1.0);
    check_text(codes_of(real_time, "outside-"), "");

    // --time-policy free: the notes for the same requests.
    request = RunRequest{};
    request.intent.time_policy = TimePolicy::Free;
    request.intent.speed = 2.0;
    request.intent.start_paused = true;
    check_text(codes_of(checked(request), "outside-"), "outside-not-real-time N\noutside-not-real-time N\n");
}

TEST_CASE(a_test_says_once_that_the_time_lock_set_its_runs_to_speed_1)
{
    const std::string why = "participant 'Gateway' is a bridge (role: bridge) to something outside the simulation, which does not "
                            "wait for the virtual time: the run goes at speed 1 (real time), not as fast as possible. To go at "
                            "another speed, run with --disable Gateway, or pass --time-policy free if what is connected there "
                            "can take messages that do not come in real time (the bridge still carries frames both ways)";
    RunReport locked;
    locked.check.time_lock = TimeLock{true, {}, {"Gateway"}};
    locked.check.findings = time_lock_findings(locked.check.time_lock, {}, std::nullopt, false, RequestOrigin{});
    CHECK(locked.check.findings.size() == 1 && locked.check.findings.front().message == why);
    TestReport report;
    report.file = "sim.yaml";
    report.variants = {"small", "medium"};
    report.scenarios = {"a.yaml", "b.yaml"};
    report.runs = {{"small", "a.yaml", TestRunResult::Passed, "", RunReport{}},
                   {"small", "b.yaml", TestRunResult::Skipped, "the scenario is only for medium (its only)", {}},
                   {"medium", "a.yaml", TestRunResult::Passed, "", locked},
                   {"medium", "b.yaml", TestRunResult::Passed, "", locked}};
    const std::string note = "2 of 4 runs went at speed 1 (real time), not as fast as possible: each takes as long as its scenario "
                             "does in real time (mind --timeout-ms and the time limit of what runs the test). The first of them "
                             "(scenario a.yaml, variant medium) says why: " + why;
    CHECK(report.remarks().size() == 1);
    CHECK(report.result() == TestResult::Passed);
    check_text(format_test_text(report),
             "variant  scenario  result\n"
             "small    a.yaml    passed\n"
             "small    b.yaml    skipped  the scenario is only for medium (its only)\n"
             "medium   a.yaml    passed\n"
             "medium   b.yaml    passed\n"
             "\n"
             "note: sim.yaml: " + note + " [test-speed-set]\n"
             "\n"
             "passed: 4 runs, 3 passed, 0 failed, 1 skipped\n");
    CHECK(format_test_json(report).find("  \"findings\": [\n    {\n      \"severity\": \"note\",\n      \"code\": \"test-speed-set\",\n") !=
          std::string::npos);
    // --strict does not fail on a note; without variants the note names the scenario only.
    report.strict = true;
    CHECK(report.result() == TestResult::Passed);
    report.variants.clear();
    report.runs = {{"", "a.yaml", TestRunResult::Failed, "an error", locked}};
    CHECK(report.remarks().size() == 1 &&
          report.remarks().front().message.rfind("1 of 1 runs went at speed 1 (real time), not as fast as possible: ", 0) == 0 &&
          report.remarks().front().message.find("The first of them (scenario a.yaml) says why: ") != std::string::npos);
    // No run was set to speed 1 (--time-policy free: another note): nothing to say.
    RunReport freed;
    freed.check.time_lock = TimeLock{false, {}, {"Gateway"}};
    freed.check.findings = time_lock_findings(freed.check.time_lock, {}, std::nullopt, false, RequestOrigin{});
    report.runs = {{"", "a.yaml", TestRunResult::Passed, "", freed}};
    CHECK(report.remarks().empty());
}

TEST_CASE(the_report_of_a_test_for_people_and_as_json)
{
    TestReport report;
    report.file = "sim.yaml";
    report.variants = {"small", "medium"};
    report.scenarios = {"scn/idle.yaml", "scn/turbo.yaml"};
    report.runs = {{"small", "scn/idle.yaml", TestRunResult::Passed, "", RunReport{}},
                   {"small", "scn/turbo.yaml", TestRunResult::Skipped, "the scenario is only for medium (its only)", {}},
                   {"medium", "scn/idle.yaml", TestRunResult::Failed,
                    "line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but it was 640 (its sample of 100 ms)",
                    RunReport{}},
                   {"medium", "scn/turbo.yaml", TestRunResult::Passed, "1 of 3 steps was skipped, 1 warning", RunReport{}}};
    CHECK(report.result() == TestResult::Failed);
    check_text(format_test_text(report),
             "variant  scenario        result\n"
             "small    scn/idle.yaml   passed\n"
             "small    scn/turbo.yaml  skipped  the scenario is only for medium (its only)\n"
             "medium   scn/idle.yaml   FAILED   line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but ...\n"
             "medium   scn/turbo.yaml  passed   1 of 3 steps was skipped, 1 warning\n"
             "\n"
             "medium scn/idle.yaml: line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but it was 640 "
             "(its sample of 100 ms)\n"
             "to see a failed run in full, run it alone: vehicle_sil_launch run sim.yaml --speed max --variant medium --scenario "
             "scn/idle.yaml\n"
             "\n"
             "FAILED: 4 runs, 2 passed, 1 failed, 1 skipped\n");
    const std::string json = format_test_json(report);
    CHECK(json.find("  \"result\": \"failed\",\n  \"strict\": false,\n  \"variants\": [\n    \"small\",\n    \"medium\"\n  ],\n"
                    "  \"scenarios\": [\n    \"scn/idle.yaml\",\n    \"scn/turbo.yaml\"\n  ],\n"
                    "  \"passed\": 2,\n  \"failed\": 1,\n  \"skipped\": 1,\n  \"interrupted\": 0,\n  \"not_run\": 0,\n"
                    "  \"runs\": [\n    {\n      \"variant\": \"small\",\n      \"scenario\": \"scn/idle.yaml\",\n"
                    "      \"result\": \"passed\",\n      \"reason\": null,\n      \"run\": {\n        \"vehicle_sil_run\": 3,\n") !=
          std::string::npos);
    CHECK(json.find("      \"result\": \"skipped\",\n      \"reason\": \"the scenario is only for medium (its only)\",\n"
                    "      \"run\": null\n    },\n") != std::string::npos);
    CHECK(json.find("  ],\n  \"findings\": []\n}\n") != std::string::npos);

    // Many failed runs: each of the first 10 has its line and command; the rest are counted.
    TestReport many;
    many.file = "sim.yaml";
    for (int i = 0; i < 12; ++i)
    {
        many.scenarios.push_back("s" + std::to_string(i) + ".yaml");
        many.runs.push_back({"", many.scenarios.back(), TestRunResult::Failed, "short", RunReport{}});
    }
    const std::string manyText = format_test_text(many);
    CHECK(manyText.find("\ns9.yaml: short\nto see a failed run in full, run it alone: vehicle_sil_launch run sim.yaml") !=
          std::string::npos);
    CHECK(manyText.find("s10.yaml: short") == std::string::npos);
    CHECK(manyText.find("\nand 2 more failed runs: run each alone the same way") != std::string::npos);

    // Without variants: no column for them; an interrupted test says what was left.
    TestReport plain;
    plain.file = "sim.yaml";
    plain.strict = true;
    plain.interrupted = true;
    plain.scenarios = {"a.yaml", "b.yaml"};
    plain.runs = {{"", "a.yaml", TestRunResult::Interrupted, "by SIGINT", RunReport{}},
                  {"", "b.yaml", TestRunResult::NotRun, "the test was interrupted before it", {}}};
    check_text(format_test_text(plain), "scenario  result\n"
                                      "a.yaml    interrupted  by SIGINT\n"
                                      "b.yaml    not run      the test was interrupted before it\n"
                                      "\n"
                                      "interrupted: 2 runs, 0 passed, 0 failed, 0 skipped, 1 interrupted, 1 not run (--strict)\n");
    CHECK(format_test_json(plain).find("\"variants\": [],") != std::string::npos);
    CHECK(format_test_json(plain).find("      \"variant\": null,\n") != std::string::npos);
    CHECK(plain.remarks().empty());
}

TEST_CASE(the_command_of_one_run_alone_has_the_options_of_the_test)
{
    // The scenario of the failed run has the parameters fill and depth; the test was also given
    // one for another scenario (rpm), which run would refuse for this one.
    RunReport failed;
    failed.check.scenario.emplace();
    failed.check.scenario->params = {ParamValue{"fill", "1", false, ParamSource::Scenario},
                                     ParamValue{"depth", "x", false, ParamSource::CommandLine}};
    TestReport report;
    report.file = "my sims/sim.yaml";
    report.strict = true;
    report.variants = {"it's"};
    report.scenarios = {"scn/a b.yaml"};
    report.given.params = {ParamValue{"rpm", "650", false, ParamSource::CommandLine},
                           ParamValue{"depth", "a b", false, ParamSource::CommandLine},
                           ParamValue{"fill", "", false, ParamSource::CommandLine}};
    report.given.disable = {"Dashboard", "Rear Axle"};
    report.given.enable = {"Hil"};
    report.given.timeout = std::chrono::milliseconds(60000);
    report.given.describe_timeout = std::chrono::milliseconds(500);
    report.given.participant_start_timeout_ms = 300;
    report.given.participant_stop_timeout_ms = 400;
    report.runs = {{"it's", "scn/a b.yaml", TestRunResult::Failed, "why", failed}};
    const std::string text = format_test_text(report);
    const std::string begin = "to see a failed run in full, run it alone: ";
    const auto from = text.find(begin);
    CHECK(from != std::string::npos);
    if (from == std::string::npos)
    {
        return;
    }
    check_text(text.substr(from + begin.size(), text.find('\n', from) - from - begin.size()),
             "vehicle_sil_launch run 'my sims/sim.yaml' --speed max --variant 'it'\\''s' --scenario 'scn/a b.yaml' "
             "--param 'depth=a b' --param fill= --disable Dashboard --disable 'Rear Axle' --enable Hil --strict "
             "--participant-start-timeout-ms 300 --participant-stop-timeout-ms 400 --timeout-ms 60000 --describe-timeout-ms 500");

    report.runs[0].run->check.run_timing.emplace().speed = 0.5;
    CHECK(format_test_text(report).find("vehicle_sil_launch run 'my sims/sim.yaml' --speed 0.5 --variant") != std::string::npos);

    // A scenario that the check did not read: no --param (the run says what is wrong with it).
    report.runs[0].run = RunReport{};
    report.strict = false;
    report.given.timeout.reset();
    report.given.describe_timeout.reset();
    report.given.participant_start_timeout_ms.reset();
    report.given.participant_stop_timeout_ms.reset();
    CHECK(format_test_text(report).find("--scenario 'scn/a b.yaml' --disable Dashboard --disable 'Rear Axle' --enable Hil\n") !=
          std::string::npos);
}

TEST_CASE(test_file_and_run_alone_preserve_external_registry_and_all_options)
{
    const auto dir = fresh_dir("batch-run-alone-audit");
    std::filesystem::create_directories(dir / "scn");
    const std::string cfg =
        "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
        "  - name: Engine\n    command: [missing/engine]\n"
        "  - name: Dash\n    command: [missing/dash]\n"
        "  - name: Aux\n    command: [missing/aux]\n    enabled: false\n"
        "variants:\n  small: {}\n  medium: {}\n";
    write(dir / "sim.yaml", cfg);
    write(dir / "-dash 'sim'.yaml", cfg);
    write(dir / "bridged.yaml", kBridged);
    write(dir / "scn" / "p 1.yaml",
          "vehicle_sil_scenario: 2\n"
          "params: { fill: 1 }\n"
          "cases:\n  \"c '1'\": {}\n"
          "steps:\n  - set: { Engine.level: \"${fill}\" }\n");
    write(dir / "scn" / "other.yaml",
          "vehicle_sil_scenario: 2\n"
          "params: { only_other: 2 }\n"
          "cases:\n  \"c '1'\": {}\n"
          "steps:\n  - set: { Engine.level: \"${only_other}\" }\n");
    write(dir / "scn" / "simple.yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n  - set: { Gateway.level: 1 }\n");

    const auto extract_run_alone = [](const TestReport& rep) -> std::string {
        const std::string text = format_test_text(rep);
        const std::string begin = "to see a failed run in full, run it alone: ";
        const auto from = text.find(begin);
        CHECK(from != std::string::npos);
        if (from == std::string::npos)
        {
            return {};
        }
        return text.substr(from + begin.size(), text.find('\n', from) - from - begin.size());
    };

    // 1. All accepted test options (including --external-registry) flow from TestOptions::request -> report.given -> run_alone().
    TestOptions opts;
    opts.scenarios = {{"scn/p 1.yaml"}, {"scn/other.yaml"}};
    opts.variants = {"medium"};
    opts.cases = {"c '1'"};
    opts.fastest_by_default = true;
    opts.request.intent.speed.emplace(std::optional<double>{});
    opts.request.intent.strict = true;
    opts.request.intent.params = {ParamValue{"fill", "a 'b' $HOME", false, ParamSource::CommandLine, 0, true},
                                  ParamValue{"only_other", "9", false, ParamSource::CommandLine, 0, true}};
    opts.request.intent.disable = {"Dash"};
    opts.request.intent.enable = {"Aux"};
    opts.request.intent.stop_at_ms = 250;
    opts.request.intent.late_tolerance_ms = 25;
    opts.request.origin.file = "req '1'.json";
    opts.request.origin.fields = {"late_tolerance_ms"};
    opts.request_file = "req '1'.json";
    opts.request.intent.time_policy = TimePolicy::Free;
    opts.request.host.timeout = std::chrono::milliseconds(45000);
    opts.request.host.describe_timeout = std::chrono::milliseconds(1500);
    opts.request.host.start_timeout_ms = 12000;
    opts.request.host.stop_timeout_ms = 4000;
    opts.request.host.external_registry_uri = "silkit://127.0.0.1:8500";

    const TestReport rep = test_in(dir, "sim.yaml", opts);
    CHECK(rep.result() == TestResult::Failed);
    check_text(rep.given.external_registry_uri, "silkit://127.0.0.1:8500");
    check_text(rep.given.request_file, "req '1'.json");
    // CLI --stop-at-ms overrode --request, so both --request and --stop-at-ms are emitted (never --late-tolerance-ms).
    check_text(
        extract_run_alone(rep),
        "vehicle_sil_launch run sim.yaml --speed max --time-policy free --variant medium --scenario 'scn/p 1.yaml' "
        "--case 'c '\\''1'\\''' --param 'fill=a '\\''b'\\'' $HOME' --disable Dash --enable Aux --strict "
        "--request 'req '\\''1'\\''.json' --stop-at-ms 250 --participant-start-timeout-ms 12000 "
        "--participant-stop-timeout-ms 4000 --timeout-ms 45000 --describe-timeout-ms 1500 "
        "--external-registry silkit://127.0.0.1:8500");
    const std::string repJson = format_test_json(rep);
    CHECK(repJson.find("\"stop_at_ms\": 250") != std::string::npos);
    CHECK(repJson.find("\"late_tolerance_ms\": 25") != std::string::npos);

    // When stop_at_ms came from --request (not overridden on CLI), run_alone omits separate --stop-at-ms.
    TestOptions fromReq = opts;
    fromReq.request.origin.fields = {"stop_at_ms", "late_tolerance_ms"};
    const TestReport reqRep = test_in(dir, "sim.yaml", fromReq);
    CHECK(reqRep.result() == TestResult::Failed);
    const std::string reqCmd = extract_run_alone(reqRep);
    CHECK(reqCmd.find("--request 'req '\\''1'\\''.json'") != std::string::npos);
    CHECK(reqCmd.find("--stop-at-ms") == std::string::npos);
    CHECK(reqCmd.find("--late-tolerance-ms") == std::string::npos);

    // 2. IPv6 loopback external registry URI is POSIX-shell quoted so '[' and ']' are not globbed.
    opts.request.host.external_registry_uri = "silkit://[::1]:8500";
    const TestReport ipv6 = test_in(dir, "sim.yaml", opts);
    CHECK(ipv6.result() == TestResult::Failed);
    CHECK(extract_run_alone(ipv6).find("--external-registry 'silkit://[::1]:8500'") != std::string::npos);

    // 3. A relative config filename starting with '-' is prefixed with './' in the normal positional slot
    //    right after 'run' (no trailing '--'), so appending flags like --timeline / --record works directly.
    const TestReport dash = test_in(dir, "-dash 'sim'.yaml", opts);
    CHECK(dash.result() == TestResult::Failed);
    check_text(
        extract_run_alone(dash),
        "vehicle_sil_launch run './-dash '\\''sim'\\''.yaml' --speed max --time-policy free --variant medium --scenario 'scn/p 1.yaml' "
        "--case 'c '\\''1'\\''' --param 'fill=a '\\''b'\\'' $HOME' --disable Dash --enable Aux --strict "
        "--request 'req '\\''1'\\''.json' --stop-at-ms 250 --participant-start-timeout-ms 12000 "
        "--participant-stop-timeout-ms 4000 --timeout-ms 45000 --describe-timeout-ms 1500 "
        "--external-registry 'silkit://[::1]:8500'");

    // 4. Time-locked (role: bridge + default realtime) omits --speed while still preserving --external-registry.
    TestOptions bridged;
    bridged.scenarios = {{"scn/simple.yaml"}};
    bridged.fastest_by_default = true;
    bridged.request.intent.speed.emplace(std::optional<double>{});
    bridged.request.host.external_registry_uri = "silkit://localhost:18500";
    const TestReport locked = test_in(dir, "bridged.yaml", bridged);
    CHECK(locked.result() == TestResult::Failed);
    check_text(
        extract_run_alone(locked),
        "vehicle_sil_launch run bridged.yaml --scenario scn/simple.yaml --external-registry silkit://localhost:18500");

    // 5. Option values starting with '--' use inline '--opt=<shell_word>' so cli::Args does not reject them.
    TestReport dd;
    dd.file = "sim.yaml";
    dd.variants = {"--var"};
    dd.given.request_file = "--req '1'.json";
    dd.given.disable = {"--Dash"};
    dd.given.enable = {"--Aux"};
    TestRun ddRun;
    ddRun.variant = "--var";
    ddRun.scenario = "--fail 'scn'.yaml";
    ddRun.case_name = "--case '1'";
    ddRun.result = TestRunResult::Failed;
    dd.runs.push_back(std::move(ddRun));
    check_text(
        extract_run_alone(dd),
        "vehicle_sil_launch run sim.yaml --speed max --variant=--var --scenario='--fail '\\''scn'\\''.yaml' "
        "--case='--case '\\''1'\\''' --disable=--Dash --enable=--Aux --request='--req '\\''1'\\''.json'");
}

TEST_CASE(a_test_that_left_runs_out_or_ran_nothing_does_not_just_pass)
{
    // A run left the launcher's connection open: the rest was not run. No run failed, and yet
    // the test did: it did not run what it was asked to.
    TestReport left;
    left.file = "sim.yaml";
    left.variants = {"small", "medium"};
    left.scenarios = {"a.yaml", "b.yaml"};
    left.connection_not_closed = true;
    left.runs = {{"small", "a.yaml", TestRunResult::Passed, "", RunReport{}},
                 {"small", "b.yaml", TestRunResult::Passed, "1 warning", RunReport{}},
                 {"medium", "a.yaml", TestRunResult::NotRun, "the launcher's connection to the simulation did not close in the run before it", {}},
                 {"medium", "b.yaml", TestRunResult::NotRun, "the launcher's connection to the simulation did not close in the run before it", {}}};
    CHECK(left.result() == TestResult::Failed && left.exit_code() == 1);
    const std::string leftMessage =
        "2 of 4 runs were not run: the launcher's connection to the simulation did not close after the run of scenario b.yaml "
        "(variant small), and the launcher ends its process rather than start another simulation in it. Run the test again for "
        "the runs that are 'not run' (--variant and the scenario arguments choose them), and see that run's warning "
        "connection-not-closed";
    check_text(format_test_text(left),
             "variant  scenario  result\n"
             "small    a.yaml    passed\n"
             "small    b.yaml    passed   1 warning\n"
             "medium   a.yaml    not run  the launcher's connection to the simulation did not close in the run before it\n"
             "medium   b.yaml    not run  the launcher's connection to the simulation did not close in the run before it\n"
             "\n"
             "error: sim.yaml: " + leftMessage + " [test-runs-left]\n"
             "\n"
             "FAILED: 4 runs, 2 passed, 0 failed, 0 skipped, 2 not run (the launcher's connection to the simulation did not close)\n");
    const std::string leftJson = format_test_json(left);
    CHECK(leftJson.find("  \"result\": \"failed\",\n") != std::string::npos);
    CHECK(leftJson.find("  \"findings\": [\n    {\n      \"severity\": \"error\",\n      \"code\": \"test-runs-left\",\n") !=
          std::string::npos);
    CHECK(leftJson.find(leftMessage) != std::string::npos);
    // Left out by an interrupt: interrupted, as before; by --fail-fast: failed by the run that failed, no remark.
    left.connection_not_closed = false;
    left.interrupted = true;
    CHECK(left.result() == TestResult::Interrupted && left.exit_code() == kExitInterrupted && left.remarks().empty());
    left.interrupted = false;
    left.runs[1].result = TestRunResult::Failed;
    CHECK(left.result() == TestResult::Failed && left.remarks().empty());

    // Every run skipped: nothing was checked. A warning, and a failure with --strict.
    TestReport none;
    none.file = "sim.yaml";
    none.variants = {"small"};
    none.given.variants = {"small"};
    none.scenarios = {"a.yaml", "b.yaml"};
    none.runs = {{"small", "a.yaml", TestRunResult::Skipped, "the scenario is only for medium (its only)", {}},
                 {"small", "b.yaml", TestRunResult::Skipped, "the scenario is only for medium (its only)", {}}};
    CHECK(none.result() == TestResult::Passed && none.exit_code() == 0);
    check_text(format_test_text(none),
             "variant  scenario  result\n"
             "small    a.yaml    skipped  the scenario is only for medium (its only)\n"
             "small    b.yaml    skipped  the scenario is only for medium (its only)\n"
             "\n"
             "warning: sim.yaml: nothing was run: all 2 runs were skipped, because no scenario is for the variant small (the only "
             "of each scenario; --variant chose what runs). Run a variant the scenarios are for, or correct their only. The test "
             "checked nothing: it passes (--strict would fail on that) [test-nothing-run]\n"
             "\n"
             "passed: 2 runs, 0 passed, 0 failed, 2 skipped\n");
    none.strict = true;
    CHECK(none.result() == TestResult::Failed && none.exit_code() == 1);
    const std::string strictText = format_test_text(none);
    CHECK(strictText.find("The test checked nothing, and --strict fails on that [test-nothing-run]\n\nFAILED: 2 runs, 0 passed, 0 failed, 2 skipped (--strict)\n") !=
          std::string::npos);
    CHECK(format_test_json(none).find("      \"severity\": \"warning\",\n      \"code\": \"test-nothing-run\",\n") != std::string::npos);
    // One run that ran is enough, also with --strict; and without --variant the remark does not name it.
    none.runs[1] = {"small", "b.yaml", TestRunResult::Passed, "", RunReport{}};
    CHECK(none.result() == TestResult::Passed && none.remarks().empty());
    none.runs.pop_back();
    none.given.variants.clear();
    none.variants = {"small", "large"};
    CHECK(none.remarks().size() == 1 &&
          none.remarks()[0].message.find("nothing was run: the 1 run was skipped, because no scenario is for the variants small and "
                                         "large (the only of each scenario). Run a variant") == 0);
}

TEST_CASE(scenario_peer_actions_preserve_batch_parameter_and_case_validation)
{
    const auto dir = fresh_dir("batch-peer-actions");
    write(dir / "sim.yaml", kConfig);
    const std::string steps = "steps:\n  - at_ms: 20\n    stop: Engine\n  - start: Engine\n"
                              "  - after_ms: 50\n    expect: { Engine.level: ";
    write(dir / "cycle.yaml", "vehicle_sil_scenario: 2\ncases:\n  one: { params: { target: 0 } }\n" + steps + "\"${target}\" }\n");
    write(dir / "nocase.yaml", "vehicle_sil_scenario: 2\n" + steps + "0 }\n");
    write(dir / "plain.yaml", "vehicle_sil_scenario: 2\ncases:\n  one: { params: { x: 1 } }\nsteps:\n  - set: { Engine.level: \"${x}\" }\n");

    const auto usage = [&](const TestOptions& options) {
        const TestReport r = test_in(dir, "sim.yaml", options);
        CHECK(r.result() == TestResult::Usage);
        CHECK(r.runs.empty());
    };
    TestOptions options;
    options.scenarios = {{"cycle.yaml"}};
    options.request.intent.params = {ParamValue{"targte", "1", false, ParamSource::CommandLine}};
    usage(options);
    options.cases = {"one"};
    usage(options);
    options.scenarios = {{"plain.yaml"}, {"nocase.yaml"}};
    usage(options);
    options.request.intent.params.clear();
    const TestReport mixed = test_in(dir, "sim.yaml", options);
    CHECK(mixed.runs.size() == 2 && mixed.runs[0].scenario == "plain.yaml" && mixed.runs[1].scenario == "plain.yaml");
    options.cases = {"ghost"};
    options.scenarios = {{"nocase.yaml"}};
    usage(options);
    options.scenarios = {{"cycle.yaml"}};
    usage(options);
}

TEST_CASE(batch_named_cases_expansion_filtering_rerun_and_formatting)
{
    const auto dir = fresh_dir("batch-cases");
    std::filesystem::create_directories(dir / "templates");
    write(dir / "sim.yaml", kConfig);
    write(dir / "templates" / "inner.yaml",
          "vehicle_sil_scenario_template: 2\nparameters:\n  x: { type: integer }\nsteps:\n  - set: { Engine.level: \"${x}\" }\n");
    write(dir / "a_cases.yaml",
          "vehicle_sil_scenario: 2\nparams: { x: 1 }\n"
          "cases:\n  無負荷: { params: { x: 0 } }\n  定格: { only: [medium], params: { x: 50 } }\n  \"-10C\": { params: { x: 20 } }\n"
          "steps:\n  - template: templates/inner.yaml\n    params: { x: \"${x}\" }\n");
    write(dir / "b_caseless.yaml", kPlain);
    write(dir / "c_only_b.yaml",
          "vehicle_sil_scenario: 2\nparams: { z: 1 }\n"
          "cases:\n  extra_only: { params: { z: 2 } }\n"
          "steps:\n  - set: { Engine.level: \"${z}\" }\n");

    // 1. Omitting --case expands (variant, scenario, case) in file order.
    TestOptions allOpts;
    allOpts.scenarios = {{"a_cases.yaml"}, {"b_caseless.yaml"}};
    const TestReport allReport = test_in(dir, "sim.yaml", allOpts);
    // 2 variants * (3 cases + 1 caseless) = 8 runs.
    CHECK_EQ(allReport.runs.size(), std::size_t{8});
    CHECK(allReport.runs[0].variant == "small" && allReport.runs[0].scenario == "a_cases.yaml" && allReport.runs[0].case_name == "無負荷");
    CHECK(allReport.runs[1].variant == "small" && allReport.runs[1].scenario == "a_cases.yaml" && allReport.runs[1].case_name == "定格");
    CHECK(allReport.runs[1].run && allReport.runs[1].run->check.scenario && allReport.runs[1].run->check.scenario->not_for_variant);
    CHECK(allReport.runs[2].variant == "small" && allReport.runs[2].scenario == "a_cases.yaml" && allReport.runs[2].case_name == "-10C");
    CHECK(allReport.runs[3].variant == "small" && allReport.runs[3].scenario == "b_caseless.yaml" && allReport.runs[3].case_name.empty());

    // Text table includes case column with "-" for caseless rows, and run_alone appends --case.
    const std::string text = format_test_text(allReport);
    CHECK(text.find("variant  scenario         case") != std::string::npos);
    CHECK(text.find("b_caseless.yaml  -") != std::string::npos);
    CHECK(text.find("--scenario a_cases.yaml --case '無負荷'") != std::string::npos);

    // JSON emits "case" after "run" only when non-empty.
    const std::string json = format_test_json(allReport);
    CHECK(json.find("\"case\": \"定格\"") != std::string::npos);
    CHECK(json.find("\"scenario\": \"b_caseless.yaml\",\n      \"result\": \"failed\"") != std::string::npos);

    // 2. Passing --case filters in file order and skips caseless scenarios.
    TestOptions filterOpts;
    filterOpts.scenarios = {{"a_cases.yaml"}, {"b_caseless.yaml"}};
    filterOpts.cases = {"-10C", "無負荷"};
    const TestReport filtered = test_in(dir, "sim.yaml", filterOpts);
    CHECK_EQ(filtered.runs.size(), std::size_t{4});
    CHECK(filtered.runs[0].case_name == "無負荷");
    CHECK(filtered.runs[1].case_name == "-10C");
    CHECK(filtered.runs[2].case_name == "無負荷");
    CHECK(filtered.runs[3].case_name == "-10C");

    // 3. Unknown --case returns Usage (exit 4) with singular/plural grammar + "did you mean", and --case on all-caseless returns Usage (exit 4).
    TestOptions unknownCaseOpts;
    unknownCaseOpts.scenarios = {{"a_cases.yaml"}};
    unknownCaseOpts.cases = {"定格X"};
    const TestReport unknownCase = test_in(dir, "sim.yaml", unknownCaseOpts);
    CHECK(unknownCase.result() == TestResult::Usage && unknownCase.exit_code() == 4);
    CHECK(unknownCase.findings.front().message.find("the scenario has no case with this name") != std::string::npos);
    CHECK(unknownCase.findings.front().message.find("did you mean '定格'?") != std::string::npos);

    TestOptions unknownPluralOpts;
    unknownPluralOpts.scenarios = {{"a_cases.yaml"}, {"c_only_b.yaml"}};
    unknownPluralOpts.cases = {"nonexistent"};
    const TestReport unknownPlural = test_in(dir, "sim.yaml", unknownPluralOpts);
    CHECK(unknownPlural.result() == TestResult::Usage && unknownPlural.exit_code() == 4);
    CHECK(unknownPlural.findings.front().message.find("none of the 2 scenarios has a case with this name") != std::string::npos);

    TestOptions caselessOnlyOpts;
    caselessOnlyOpts.scenarios = {{"b_caseless.yaml"}};
    caselessOnlyOpts.cases = {"無負荷"};
    const TestReport caselessOnly = test_in(dir, "sim.yaml", caselessOnlyOpts);
    CHECK(caselessOnly.result() == TestResult::Usage && caselessOnly.exit_code() == 4);

    // 4. unused_params() respects --case filtering (rejects --param used only by skipped scenario/case).
    TestOptions unusedOpts;
    unusedOpts.scenarios = {{"a_cases.yaml"}, {"c_only_b.yaml"}};
    unusedOpts.cases = {"無負荷"};
    unusedOpts.request.intent.params = {ParamValue{"z", "2", false, ParamSource::CommandLine, 0, true}};
    const TestReport unusedReport = test_in(dir, "sim.yaml", unusedOpts);
    CHECK(unusedReport.result() == TestResult::Usage && unusedReport.exit_code() == 4);

    // 4b. Broken cases: ({}, 123, "--bad") never silently pass (exit 0); they always fail (exit 1).
    write(dir / "empty_cases.yaml", "vehicle_sil_scenario: 2\ncases: {}\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "int_cases.yaml", "vehicle_sil_scenario: 2\ncases: 123\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "dashdash_cases.yaml", "vehicle_sil_scenario: 2\ncases: { \"--bad\": {} }\nsteps:\n  - set: { Engine.level: 1 }\n");
    for (const auto& [badFile, expectMsg] : std::vector<std::pair<std::string, std::string>>{
             {"empty_cases.yaml", "cases must be a non-empty mapping"},
             {"int_cases.yaml", "cases must be a non-empty mapping"},
             {"dashdash_cases.yaml", "does not start with '--'"}})
    {
        for (const std::vector<TestScenario>& scList :
             std::vector<std::vector<TestScenario>>{{{badFile}}, {{"a_cases.yaml"}, {badFile}}})
        {
            for (const std::vector<std::string>& caseFilter :
                 std::vector<std::vector<std::string>>{{}, {"無負荷"}, {"nonexistent"}})
            {
                TestOptions opts;
                opts.scenarios = scList;
                opts.cases = caseFilter;
                if (!caseFilter.empty() && caseFilter.front() == "無負荷")
                {
                    opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
                }
                const TestReport rep = test_in(dir, "sim.yaml", opts);
                CHECK(rep.result() == TestResult::Failed);
                CHECK_EQ(rep.exit_code(), 1);
                CHECK(!rep.usage);
                CHECK(std::any_of(rep.runs.begin(), rep.runs.end(), [&](const TestRun& r) {
                    return r.scenario == badFile && r.result == TestRunResult::Failed && r.run &&
                           std::any_of(r.run->check.findings.begin(), r.run->check.findings.end(), [&](const Finding& f) {
                               return f.severity == Severity::Error && f.message.find(expectMsg) != std::string::npos;
                           });
                }));
            }
        }
    }

    // 4c. Non-allowlisted broken scenarios (unknown-key, scenario-variant, value, duplicate-key) are surfaced, not skipped under --case + --param.
    write(dir / "typo_cases.yaml",
          "vehicle_sil_scenario: 2\ncase: { a: { params: { bogus: 1 } } }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "bad_only.yaml",
          "vehicle_sil_scenario: 2\nonly: [nonexistent]\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "bad_name.yaml",
          "vehicle_sil_scenario: 2\nname: [1, 2]\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "dup_top.yaml",
          "vehicle_sil_scenario: 2\nname: a\nname: b\nsteps:\n  - set: { Engine.level: 1 }\n");
    for (const auto& [badFile, expectMsg] : std::vector<std::pair<std::string, std::string>>{
             {"typo_cases.yaml", "unknown key 'case'"},
             {"bad_only.yaml", "does not define"},
             {"bad_name.yaml", "name must be a text"},
             {"dup_top.yaml", "duplicate key 'name'"}})
    {
        TestOptions opts;
        opts.scenarios = {{"a_cases.yaml"}, {badFile}};
        opts.cases = {"無負荷"};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(rep.result() == TestResult::Failed);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK(!rep.usage);
        CHECK(std::any_of(rep.runs.begin(), rep.runs.end(), [&](const TestRun& r) {
            return r.scenario == badFile && r.result == TestRunResult::Failed && r.run &&
                   std::any_of(r.run->check.findings.begin(), r.run->check.findings.end(), [&](const Finding& f) {
                       return f.severity == Severity::Error && f.message.find(expectMsg) != std::string::npos;
                   }) &&
                   std::none_of(r.run->check.findings.begin(), r.run->check.findings.end(), [&](const Finding& f) {
                       return f.message.find("has no cases") != std::string::npos;
                   });
        }));
    }

    // 4d. Healthy caseless scenarios with only: or declared params are skipped cleanly under --case and never trigger false skips.
    write(dir / "only_medium.yaml", "vehicle_sil_scenario: 2\nonly: [medium]\nsteps:\n  - set: { Engine.level: 1 }\n");
    {
        TestOptions opts;
        opts.scenarios = {{"a_cases.yaml"}, {"only_medium.yaml"}};
        opts.cases = {"無負荷"};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(rep.result() == TestResult::Usage);
        CHECK_EQ(rep.exit_code(), 4);
    }
    write(dir / "caseless_param.yaml",
          "vehicle_sil_scenario: 2\nparams: { fill: 1 }\nsteps:\n  - set: { Engine.level: \"${fill}\" }\n");
    {
        TestOptions opts;
        opts.scenarios = {{"a_cases.yaml"}, {"caseless_param.yaml"}};
        opts.cases = {"無負荷"};
        opts.request.intent.params = {ParamValue{"fill", "2", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(rep.result() == TestResult::Usage);
        CHECK_EQ(rep.exit_code(), 4);
    }

    // 5. failure_reason() prefixes template file:line when first->file != run.scenario, including post-pass fail_grid.
    RunReport tplFail;
    tplFail.check.scenario.emplace();
    tplFail.check.scenario->file = "a_cases.yaml";
    tplFail.findings.push_back(Finding{Severity::Error, "scenario-failed", "check failed", 24, "", "", "",
                                       "templates/inner.yaml"});
    TestReport reasonReport;
    reasonReport.file = "sim.yaml";
    reasonReport.scenarios = {"a_cases.yaml"};
    TestRun tr;
    tr.variant = "small";
    tr.scenario = "a_cases.yaml";
    tr.case_name = "-10C";
    tr.result = TestRunResult::Failed;
    tr.reason = "templates/inner.yaml:24: check failed";
    tr.run = tplFail;
    reasonReport.runs.push_back(tr);
    const std::string reasonText = format_test_text(reasonReport);
    CHECK(reasonText.find("templates/inner.yaml:24: check failed") != std::string::npos);
    CHECK(reasonText.find("--variant small --scenario a_cases.yaml --case -10C") != std::string::npos);

    RunReport gridRep;
    gridRep.check.scenario.emplace();
    gridRep.check.scenario->file = "a_cases.yaml";
    gridRep.findings.push_back(Finding{Severity::Error, "scenario-write",
                                       "'inject dither': the dither of Engine.level (templates/inner.yaml:5) wrote 102 at 40 ms",
                                       5, "", "", "called from: a_cases.yaml:10 (step 'run inner')\ncase: 無負荷",
                                       "templates/inner.yaml"});
    TestReport gridReport;
    gridReport.file = "sim.yaml";
    gridReport.scenarios = {"a_cases.yaml"};
    TestRun gridTr;
    gridTr.variant = "small";
    gridTr.scenario = "a_cases.yaml";
    gridTr.case_name = "無負荷";
    gridTr.result = TestRunResult::Failed;
    gridTr.reason = "templates/inner.yaml:5: 'inject dither': the dither of Engine.level (templates/inner.yaml:5) wrote 102 at 40 ms";
    gridTr.run = gridRep;
    gridReport.runs.push_back(gridTr);
    const std::string gridText = format_test_text(gridReport);
    CHECK(gridText.find("templates/inner.yaml:5: 'inject dither': the dither of Engine.level") != std::string::npos);
    CHECK(gridText.find("--variant small --scenario a_cases.yaml --case '無負荷'") != std::string::npos);

    // 6. Bug A-1: failure_reason() includes template file even when first->line == 0 (empty template).
    write(dir / "sim_ok_exec.yaml",
          std::string("vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                      "  - name: Engine\n    command: [\"") +
              VEHICLE_SIL_PROCESS_HELPER +
              "\"]\n    describe: false\n"
              "variants:\n  small: {}\n  medium: {}\n");
    write(dir / "templates" / "empty_tpl.yaml", "");
    write(dir / "calls_empty_tpl.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/empty_tpl.yaml\n");
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"calls_empty_tpl.yaml"}};
        const TestReport emptyRep = test_in(dir, "sim_ok_exec.yaml", opts);
        CHECK_EQ(emptyRep.exit_code(), 1);
        CHECK_EQ(emptyRep.runs.size(), std::size_t{1});
        CHECK(emptyRep.runs[0].result == TestRunResult::Failed);
        CHECK(emptyRep.runs[0].reason.rfind("templates/empty_tpl.yaml: the template file is empty", 0) == 0);
    }

    // 7. Bug A-2 & Gap 6: singular unused_params() wording with --case + --param, caseless no-params singular wording,
    // broken unselected case under --case + --param, empty only: intersection (not_for_variant == false -> fail),
    // and run_alone() shell metacharacters (', ", $, \).
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"a_cases.yaml"}};
        opts.cases = {"無負荷"};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport singleUnused = test_in(dir, "sim.yaml", opts);
        CHECK_EQ(singleUnused.exit_code(), 4);
        CHECK(singleUnused.findings.size() == 1);
        CHECK(singleUnused.findings[0].message.find("--param bogus=1: the scenario has no parameter bogus: its parameters are x") !=
              std::string::npos);
    }
    write(dir / "caseless_noparams.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Engine.level: 1 }\n");
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"caseless_noparams.yaml"}};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport noneUnused = test_in(dir, "sim.yaml", opts);
        CHECK_EQ(noneUnused.exit_code(), 4);
        CHECK(noneUnused.findings.size() == 1);
        CHECK(noneUnused.findings[0].message.find("--param bogus=1: the scenario has no parameter bogus: it uses none") !=
              std::string::npos);
    }
    write(dir / "broken_unselected_case.yaml",
          "vehicle_sil_scenario: 2\nparams: { x: 1 }\n"
          "cases:\n  good: { params: { x: 5 } }\n  bad: { params: { typo: 99 } }\n"
          "steps:\n  - template: templates/inner.yaml\n    params: { x: \"${x}\" }\n");
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"broken_unselected_case.yaml"}};
        opts.cases = {"good"};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport brokenOther = test_in(dir, "sim.yaml", opts);
        CHECK(brokenOther.result() == TestResult::Failed);
        CHECK_EQ(brokenOther.exit_code(), 1);
        CHECK(!brokenOther.usage);
    }
    write(dir / "empty_only_inter.yaml",
          "vehicle_sil_scenario: 2\nonly: [small]\n"
          "cases:\n  c_empty: { only: [medium] }\n"
          "steps:\n  - set: { Engine.level: 1 }\n");
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"empty_only_inter.yaml"}};
        const TestReport emptyInter = test_in(dir, "sim_ok_exec.yaml", opts);
        CHECK(emptyInter.result() == TestResult::Failed);
        CHECK_EQ(emptyInter.exit_code(), 1);
        CHECK_EQ(emptyInter.runs.size(), std::size_t{1});
        CHECK(emptyInter.runs[0].result == TestRunResult::Failed);
        CHECK(emptyInter.runs[0].reason.find("have no variant in common") != std::string::npos);
    }
    {
        TestReport metaReport;
        metaReport.file = "sim.yaml";
        metaReport.scenarios = {"a_cases.yaml"};
        TestRun metaTr;
        metaTr.variant = "small";
        metaTr.scenario = "a_cases.yaml";
        metaTr.case_name = "case 'q' \"dq\" $var \\bs";
        metaTr.result = TestRunResult::Failed;
        metaTr.reason = "failed";
        metaReport.runs.push_back(metaTr);
        const std::string metaText = format_test_text(metaReport);
        CHECK(metaText.find("--case 'case '\\''q'\\'' \"dq\" $var \\bs'") != std::string::npos);
    }
}

TEST_CASE(batch_template_forwarded_params_and_only_intersection_with_case_filter)
{
    const auto dir = fresh_dir("batch-template-only");
    std::filesystem::create_directories(dir / "templates");
    write(dir / "sim.yaml", kConfig);
    write(dir / "templates" / "forward.yaml",
          "vehicle_sil_scenario_template: 2\n"
          "parameters:\n"
          "  v: { type: integer }\n"
          "steps:\n"
          "  - set: { Engine.level: \"${v}\" }\n");
    // Parameter `fwd_only` is NOT declared in root `params:` and ONLY forwarded to `- template:`.
    write(dir / "forwarded.yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - template: templates/forward.yaml\n"
          "    params: { v: \"${fwd_only}\" }\n");
    // Scenario only: [small, medium] intersected with case only: [medium] -> only medium matches.
    write(dir / "inter.yaml",
          "vehicle_sil_scenario: 2\n"
          "only: [small, medium]\n"
          "params: { lvl: 10 }\n"
          "cases:\n"
          "  med_only: { only: [medium], params: { lvl: 42 } }\n"
          "  both: { params: { lvl: 20 } }\n"
          "steps:\n"
          "  - template: templates/forward.yaml\n"
          "    params: { v: \"${lvl}\" }\n");

    // 1. --param forwarded only to `- template:` is recognized as used by unused_params() (no exit 4 usage error).
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"forwarded.yaml"}};
        opts.request.intent.strict = true;
        opts.request.intent.params = {ParamValue{"fwd_only", "25", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK(rep.exit_code() != 4);
        CHECK_EQ(rep.runs.size(), std::size_t{1});
    }

    // 2. scenario.only ∩ case.only with --case filter and --param skips non-matching variants without usage error.
    {
        TestOptions opts;
        opts.scenarios = {{"inter.yaml"}};
        opts.cases = {"med_only"};
        opts.request.intent.params = {ParamValue{"lvl", "55", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.runs.size(), std::size_t{2});
        // small: not_for_variant because med_only has effective only [medium]; medium: applicable for variant.
        CHECK(rep.runs[0].variant == "small" && rep.runs[0].case_name == "med_only");
        CHECK(rep.runs[0].run && rep.runs[0].run->check.scenario && rep.runs[0].run->check.scenario->not_for_variant);
        CHECK(rep.runs[1].variant == "medium" && rep.runs[1].case_name == "med_only");
        CHECK(rep.runs[1].run && rep.runs[1].run->check.scenario && !rep.runs[1].run->check.scenario->not_for_variant);
    }

    // 3. Batch failure_reason() surfaces caller location on 1-line output for template-originated check failures.
    write(dir / "sim_ok_exec.yaml",
          std::string("vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                      "  - name: Engine\n    command: [\"") +
              VEHICLE_SIL_PROCESS_HELPER +
              "\"]\n    describe: false\n"
              "variants:\n  small: {}\n  medium: {}\n");
    write(dir / "templates" / "bad_step.yaml",
          "vehicle_sil_scenario_template: 2\n"
          "steps:\n"
          "  - bogus_key: 1\n");
    write(dir / "calls_bad_step.yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - template: templates/bad_step.yaml\n");
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"calls_bad_step.yaml"}};
        const TestReport rep = test_in(dir, "sim_ok_exec.yaml", opts);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK_EQ(rep.runs.size(), std::size_t{1});
        CHECK(rep.runs[0].reason.find("templates/bad_step.yaml:3:") != std::string::npos);
        CHECK(rep.runs[0].reason.find("(called from calls_bad_step.yaml:3)") != std::string::npos);
    }
}

TEST_CASE(batch_normal_test_pre_enumeration_skips_reader_templates_and_csvs)
{
    const auto dir = fresh_dir("batch-decl-only");
    std::filesystem::create_directories(dir / "templates");
    std::filesystem::create_directories(dir / "traces");
    write(dir / "sim.yaml", kConfig);
    write(dir / "templates" / "forward.yaml",
          "vehicle_sil_scenario_template: 2\n"
          "parameters:\n"
          "  v: { type: integer }\n"
          "steps:\n"
          "  - set: { Engine.level: \"${v}\" }\n");
    write(dir / "traces" / "drive.csv", "time_ms,v\n0,0\n100,50\n");

    // s1 fails check immediately (missing Engine executable) without referencing any template/CSV.
    write(dir / "s1_fail.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Engine.level: 1 }\n");
    // s2 defines 3 cases and uses both a template (with `${fwd_only}`) and a CSV wave file.
    write(dir / "s2_cases.yaml",
          "vehicle_sil_scenario: 2\n"
          "cases:\n"
          "  alpha: { params: { fwd_only: 10 } }\n"
          "  beta: { params: { fwd_only: 20 } }\n"
          "  gamma: { params: { fwd_only: 30 } }\n"
          "steps:\n"
          "  - template: templates/forward.yaml\n"
          "    params: { v: \"${fwd_only}\" }\n"
          "  - wave:\n"
          "      Engine.level: { points: { file: traces/drive.csv, value: v } }\n");
    // s3 has partially broken cases (`good` valid, `bad` non-mapping, `after` valid).
    write(dir / "s3_partial.yaml",
          "vehicle_sil_scenario: 2\n"
          "cases:\n"
          "  good: {}\n"
          "  bad: 123\n"
          "  after: {}\n"
          "steps:\n"
          "  - set: { Engine.level: 1 }\n");
    // s4 has empty cases (broken).
    write(dir / "s4_empty.yaml", "vehicle_sil_scenario: 2\ncases: {}\nsteps:\n  - set: { Engine.level: 1 }\n");

    // 1. Normal `test` (no --case, no --param) with --fail-fast proves pre-enumeration reads ONLY
    //    scenario declarations: 0 execution Reader runs, 0 template loads, 0 CSV loads for pre-enum,
    //    while preserving exact declaration order and keeping broken inputs in the table.
    {
        scenario::detail::ReadCounters counters;
        scenario::detail::ScopedReadCounters guard(counters);
        TestOptions opts;
        opts.variants = {"small"};
        opts.fail_fast = true;
        opts.scenarios = {{"s1_fail.yaml"}, {"s2_cases.yaml"}, {"s3_partial.yaml"}, {"s4_empty.yaml"}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK(!rep.usage);
        // 1 (s1) + 3 (s2: alpha, beta, gamma) + 3 (s3: good, bad, after) + 1 (s4: "") = 8 rows.
        CHECK_EQ(rep.runs.size(), std::size_t{8});
        CHECK(rep.runs[0].scenario == "s1_fail.yaml" && rep.runs[0].case_name.empty() &&
              rep.runs[0].result == TestRunResult::Failed);
        CHECK(rep.runs[1].scenario == "s2_cases.yaml" && rep.runs[1].case_name == "alpha" &&
              rep.runs[1].result == TestRunResult::NotRun);
        CHECK(rep.runs[2].scenario == "s2_cases.yaml" && rep.runs[2].case_name == "beta" &&
              rep.runs[2].result == TestRunResult::NotRun);
        CHECK(rep.runs[3].scenario == "s2_cases.yaml" && rep.runs[3].case_name == "gamma" &&
              rep.runs[3].result == TestRunResult::NotRun);
        CHECK(rep.runs[4].scenario == "s3_partial.yaml" && rep.runs[4].case_name == "good" &&
              rep.runs[4].result == TestRunResult::NotRun);
        CHECK(rep.runs[5].scenario == "s3_partial.yaml" && rep.runs[5].case_name == "bad" &&
              rep.runs[5].result == TestRunResult::NotRun);
        CHECK(rep.runs[6].scenario == "s3_partial.yaml" && rep.runs[6].case_name == "after" &&
              rep.runs[6].result == TestRunResult::NotRun);
        CHECK(rep.runs[7].scenario == "s4_empty.yaml" && rep.runs[7].case_name.empty() &&
              rep.runs[7].result == TestRunResult::NotRun);

        // Pre-enumeration ran declaration-only on all 4 files; only s1_fail.yaml ran execution Reader.
        CHECK_EQ(counters.declaration_reads, std::size_t{4});
        CHECK_EQ(counters.reader_runs, std::size_t{1});
        CHECK_EQ(counters.template_reads, std::size_t{0});
        CHECK_EQ(counters.csv_reads, std::size_t{0});
    }

    // 2. Without --fail-fast, broken inputs (partial broken cases, empty cases, unreadable file)
    //    all run their per-row check, appear in the table, and fail loudly.
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"s3_partial.yaml"}, {"s4_empty.yaml"}, {"missing_file.yaml"}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK(!rep.usage);
        // 3 (s3: good, bad, after) + 1 (s4) + 1 (missing_file) = 5 rows, all Failed.
        CHECK_EQ(rep.runs.size(), std::size_t{5});
        for (const TestRun& r : rep.runs)
        {
            CHECK(r.result == TestRunResult::Failed);
        }
    }

    // 3. Under --case + --param with a partially broken `cases:` file whose recovered names do not
    //    match `--case`, CLI `--param` is NEVER falsely flagged unused (exit 4) and the broken file
    //    still appears in the table (never silently omitted).
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"s2_cases.yaml"}, {"s3_partial.yaml"}};
        opts.cases = {"alpha"};
        opts.request.intent.params = {ParamValue{"bogus", "99", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK_EQ(rep.runs.size(), std::size_t{2});
        CHECK(rep.runs[0].scenario == "s2_cases.yaml" && rep.runs[0].case_name == "alpha");
        CHECK(rep.runs[1].scenario == "s3_partial.yaml" && rep.runs[1].case_name.empty() &&
              rep.runs[1].result == TestRunResult::Failed && rep.runs[1].run &&
              std::any_of(rep.runs[1].run->check.findings.begin(), rep.runs[1].run->check.findings.end(),
                          [](const Finding& f) {
                              return f.severity == Severity::Error &&
                                     f.message.find("case 'bad' must be a mapping") != std::string::npos;
                          }));
    }

    // 4. With CLI `--param fwd_only=42` (forwarded only into template, not declared in root params),
    //    selection/expansion inspection recognizes `fwd_only` as used (no exit 4 usage error).
    {
        scenario::detail::ReadCounters counters;
        scenario::detail::ScopedReadCounters guard(counters);
        TestOptions opts;
        opts.variants = {"small"};
        opts.fail_fast = true;
        opts.scenarios = {{"s2_cases.yaml"}};
        opts.request.intent.params = {ParamValue{"fwd_only", "42", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK_EQ(rep.runs.size(), std::size_t{3});
        CHECK_EQ(counters.declaration_reads, std::size_t{0});
        // 1 template read during inspect_scenario (shared across all 3 cases) + 1 during s2/alpha check.
        CHECK(counters.template_reads >= std::size_t{1});
    }

    // 5. B3: single-file `test --case <unmatched>` on partially broken `cases:` exits 1 (not 4)
    //    and surfaces the broken case entry in the table.
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{"s3_partial.yaml"}};
        opts.cases = {"unmatched"};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK_EQ(rep.runs.size(), std::size_t{1});
        CHECK(rep.runs[0].scenario == "s3_partial.yaml" && rep.runs[0].case_name.empty() &&
              rep.runs[0].result == TestRunResult::Failed && rep.runs[0].run &&
              std::any_of(rep.runs[0].run->check.findings.begin(), rep.runs[0].run->check.findings.end(),
                          [](const Finding& f) {
                              return f.severity == Severity::Error &&
                                     f.message.find("case 'bad' must be a mapping") != std::string::npos;
                          }));
    }

    // 6. B1 & B2: malformed/duplicate root `params:`, duplicate `cases:`, duplicate per-case `params:`,
    //    malformed per-case `only:`, unknown per-case key, and filterless broken case param never
    //    falsely fail CLI `--param bogus=1` as unused (exit 4); all exit 1 and surface the file error.
    write(dir / "b1_bad_params.yaml", "vehicle_sil_scenario: 2\nparams: 123\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b1_dup_params.yaml",
          "vehicle_sil_scenario: 2\nparams: { a: 1 }\nparams: { b: 2 }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b2_dup_cases.yaml",
          "vehicle_sil_scenario: 2\ncases: { a: {} }\ncases: { b: {} }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b2_dup_cparams.yaml",
          "vehicle_sil_scenario: 2\ncases:\n  a:\n    params: { x: 1 }\n    params: { y: 2 }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b2_bad_conly.yaml",
          "vehicle_sil_scenario: 2\ncases:\n  a: { only: [] }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b2_unknown_ckey.yaml",
          "vehicle_sil_scenario: 2\ncases:\n  a: { unknown_ckey: 1 }\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "b2_case_typo_param.yaml",
          "vehicle_sil_scenario: 2\nparams: { x: 1 }\n"
          "cases:\n  good: { params: { x: 5 } }\n  bad: { params: { typo: 99 } }\n"
          "steps:\n  - set: { Engine.level: \"${x}\" }\n");
    for (const std::string& file : std::vector<std::string>{
             "b1_bad_params.yaml", "b1_dup_params.yaml", "b2_dup_cases.yaml", "b2_dup_cparams.yaml",
             "b2_bad_conly.yaml", "b2_unknown_ckey.yaml", "b2_case_typo_param.yaml"})
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.scenarios = {{file}};
        opts.request.intent.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK(!rep.runs.empty());
        CHECK(std::any_of(rep.runs.begin(), rep.runs.end(),
                          [](const TestRun& r) { return r.result == TestRunResult::Failed; }));
    }
}

TEST_CASE(batch_failure_reason_uses_structured_call_stack_with_paren_filename)
{
    const auto dir = fresh_dir("batch-paren-callstack");
    std::filesystem::create_directories(dir / "templates");
    write(dir / "sim.yaml",
          std::string("vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                      "  - name: Engine\n    command: [\"") +
              VEHICLE_SIL_PROCESS_HELPER +
              "\"]\n    describe: false\n"
              "variants:\n  small: {}\n");
    write(dir / "templates" / "outer (stage 1).yaml",
          "vehicle_sil_scenario_template: 2\n"
          "steps:\n"
          "  - name: call inner\n"
          "    template: inner.yaml\n");
    write(dir / "templates" / "inner.yaml",
          "vehicle_sil_scenario_template: 2\n"
          "steps:\n"
          "  - bogus_key: 1\n");
    write(dir / "test (cold).yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - name: call outer\n"
          "    template: \"templates/outer (stage 1).yaml\"\n");

    TestOptions opts;
    opts.variants = {"small"};
    opts.scenarios = {{"test (cold).yaml"}};
    const TestReport rep = test_in(dir, "sim.yaml", opts);
    CHECK_EQ(rep.exit_code(), 1);
    CHECK_EQ(rep.runs.size(), std::size_t{1});
    CHECK(rep.runs[0].result == TestRunResult::Failed);
    // Structured Finding::call_stack preserves " (" in both caller filenames without truncation.
    CHECK(rep.runs[0].reason.find("templates/inner.yaml:3:") != std::string::npos);
    CHECK(rep.runs[0].reason.find("(called from templates/outer (stage 1).yaml:3, test (cold).yaml:3)") !=
          std::string::npos);

    // Direct missing template: caller-site error has no self-referencing "(called from ...)".
    write(dir / "direct_missing (cold).yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - template: templates/does_not_exist.yaml\n");
    {
        TestOptions missOpts;
        missOpts.variants = {"small"};
        missOpts.scenarios = {{"direct_missing (cold).yaml"}};
        const TestReport missRep = test_in(dir, "sim.yaml", missOpts);
        CHECK_EQ(missRep.exit_code(), 1);
        CHECK_EQ(missRep.runs.size(), std::size_t{1});
        CHECK(missRep.runs[0].reason.find("line 3:") != std::string::npos);
        CHECK(missRep.runs[0].reason.find("called from") == std::string::npos);
    }

    // 1-level nested missing template: caller-site error names outer once and cites root once (no self-frame).
    write(dir / "templates" / "outer_missing (v1).yaml",
          "vehicle_sil_scenario_template: 2\n"
          "steps:\n"
          "  - template: missing_inner.yaml\n");
    write(dir / "test_nested_missing (cold).yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - template: \"templates/outer_missing (v1).yaml\"\n");
    {
        TestOptions nestOpts;
        nestOpts.variants = {"small"};
        nestOpts.scenarios = {{"test_nested_missing (cold).yaml"}};
        const TestReport nestRep = test_in(dir, "sim.yaml", nestOpts);
        CHECK_EQ(nestRep.exit_code(), 1);
        CHECK_EQ(nestRep.runs.size(), std::size_t{1});
        CHECK(nestRep.runs[0].reason.find("templates/outer_missing (v1).yaml:3:") != std::string::npos);
        CHECK(nestRep.runs[0].reason.find("(called from test_nested_missing (cold).yaml:3)") != std::string::npos);
    }
}

TEST_CASE(test_file_validates_config_first_expands_default_scenarios_and_distinguishes_param_sources)
{
    const auto dir = fresh_dir("batch-pos-req");
    std::filesystem::create_directories(dir / "scenarios");
    std::filesystem::create_directories(dir / "sub" / "scenarios");
    write(dir / "sim.yaml", kConfig);
    write(dir / "sub" / "sim.yaml", kConfig);
    write(dir / "scenarios" / "a.yaml", kPlain);
    write(dir / "sub" / "scenarios" / "b.yaml", kPlain);

    // 1. Directory passed as <config> exits 4 (usage), not 3 (unreadable).
    {
        TestOptions opts;
        const TestReport rep = test_in(dir, "scenarios", opts);
        CHECK(rep.result() == TestResult::Usage && rep.exit_code() == 4);
        CHECK(!rep.findings.empty() && rep.findings.front().message.find("this is a directory, not a configuration file") != std::string::npos);
    }

    // 2. Unreadable <config> exits 3 even when no scenarios dir exists next to it.
    {
        std::filesystem::create_directories(dir / "empty_cfg");
        TestOptions opts;
        const TestReport rep = test_in(dir / "empty_cfg", "missing.yaml", opts);
        CHECK(rep.result() == TestResult::Unreadable && rep.exit_code() == 3);
    }

    // 3. Omitting scenario targets expands <config_dir>/scenarios (both cwd and subdirectory config).
    {
        TestOptions opts;
        opts.variants = {"small"};
        const TestReport rootRep = test_in(dir, "sim.yaml", opts);
        CHECK(rootRep.scenarios == std::vector<std::string>{"scenarios/a.yaml"});
        const TestReport subRep = test_in(dir, "sub/sim.yaml", opts);
        CHECK(subRep.scenarios == std::vector<std::string>{"sub/scenarios/b.yaml"});
    }

    // 4. Missing default <config_dir>/scenarios exits 4 with clear message; non-directory file named scenarios exits 4.
    {
        std::filesystem::create_directories(dir / "no_scn");
        write(dir / "no_scn" / "sim.yaml", kConfig);
        TestOptions opts;
        const TestReport missingDir = test_in(dir / "no_scn", "sim.yaml", opts);
        CHECK(missingDir.result() == TestResult::Usage && missingDir.exit_code() == 4);
        CHECK(!missingDir.findings.empty() &&
              missingDir.findings.front().message.find("default scenarios directory does not exist") != std::string::npos);
        write(dir / "no_scn" / "scenarios", "not a dir\n");
        const TestReport notDir = test_in(dir / "no_scn", "sim.yaml", opts);
        CHECK(notDir.result() == TestResult::Usage && notDir.exit_code() == 4);
        CHECK(!notDir.findings.empty() &&
              notDir.findings.front().message.find("default scenarios path is not a directory") != std::string::npos);
    }

    // 5. Unused --request params emit request-params-unused Note (not usage error); unused CLI --param remains exit 4.
    {
        TestOptions opts;
        opts.variants = {"small"};
        opts.request_file = "bench.json";
        opts.request.origin.file = "bench.json";
        opts.request.origin.fields = {"params"};
        opts.request.intent.params = {ParamValue{"fill", "2", false, ParamSource::RequestFile},
                                      ParamValue{"unused_from_req", "9", false, ParamSource::RequestFile}};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage && rep.exit_code() == 1); // missing/engine check fails, not usage error
        CHECK(rep.unused_request_params == std::vector<std::string>{"unused_from_req"});
        const std::vector<Finding> rem = rep.remarks();
        CHECK(rem.size() == 1 && rem.front().severity == Severity::Note && rem.front().code == "request-params-unused");
        CHECK(format_test_text(rep).find("params unused_from_req in bench.json is not used") != std::string::npos);
        CHECK(format_test_json(rep).find("\"code\": \"request-params-unused\"") != std::string::npos);

        // Adding an unused CLI --param alongside request params still fails with exit 4 (usage).
        opts.request.intent.params.push_back(ParamValue{"bad_cli", "1", false, ParamSource::CommandLine, 0, true});
        const TestReport cliBad = test_in(dir, "sim.yaml", opts);
        CHECK(cliBad.result() == TestResult::Usage && cliBad.exit_code() == 4);
        CHECK(!cliBad.findings.empty() && cliBad.findings.front().message.find("--param bad_cli=1:") != std::string::npos);
    }

    // 6. run_alone() emits --strict=false and --time-policy realtime when overriding --request,
    //    and omits redundant --speed / --strict / --time-policy / --param / --disable when inherited from --request.
    {
        const auto extract = [](const TestReport& rep) -> std::string {
            const std::string text = format_test_text(rep);
            const std::string begin = "to see a failed run in full, run it alone: ";
            const auto from = text.find(begin);
            CHECK(from != std::string::npos);
            return from == std::string::npos ? std::string{} : text.substr(from + begin.size(), text.find('\n', from) - from - begin.size());
        };
        TestOptions opts;
        opts.variants = {"small"};
        opts.request_file = "bench.json";
        opts.request.origin.file = "bench.json";
        opts.request.origin.fields = {"speed", "params"};
        opts.request.intent.speed = 2.0;
        opts.request.intent.strict = false;
        opts.request.intent.time_policy = TimePolicy::Realtime;
        opts.request.intent.params = {ParamValue{"fill", "3", false, ParamSource::RequestFile}};
        opts.cli_strict = false;
        opts.cli_time_policy = TimePolicy::Realtime;
        const TestReport overridden = test_in(dir, "sim.yaml", opts);
        const std::string cmd = extract(overridden);
        CHECK(cmd.find("--speed") == std::string::npos);
        CHECK(cmd.find("--time-policy realtime") != std::string::npos);
        CHECK(cmd.find("--strict=false") != std::string::npos);
        CHECK(cmd.find("--request bench.json") != std::string::npos);
        CHECK(cmd.find("--param") == std::string::npos);

        // Inherited strict: true and time_policy: "free" from --request without CLI override omit redundant flags.
        TestOptions inherited = opts;
        inherited.cli_strict.reset();
        inherited.cli_time_policy.reset();
        inherited.request.intent.strict = true;
        inherited.request.intent.time_policy = TimePolicy::Free;
        inherited.request.origin.fields = {"speed", "strict", "time_policy", "params"};
        const TestReport inhRep = test_in(dir, "sim.yaml", inherited);
        const std::string inhCmd = extract(inhRep);
        CHECK(inhCmd.find("--speed") == std::string::npos);
        CHECK(inhCmd.find("--strict") == std::string::npos);
        CHECK(inhCmd.find("--time-policy") == std::string::npos);
        CHECK(inhCmd.find("--request bench.json") != std::string::npos);
    }
}

TEST_CASE(test_file_exits_4_without_scenario_table_when_config_check_fails)
{
    const auto dir = fresh_dir("batch-bad-config");
    write(dir / "sim.yaml", kConfig);
    write(dir / "scn.yaml", kPlain);
    write(dir / "tpl.yaml", "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Engine.level: 1 }\n");
    write(dir / "broken.yaml", "vehicle_sil_simulation: 3\nnetworks: []\n");

    // Scenario passed first as <config> (even with sim.yaml passed as scenario): usage error (exit 4),
    // dedicated first finding, no runs, no scenario table, no inverted run_alone command.
    {
        TestOptions opts;
        opts.scenario_targets = {"sim.yaml"};
        const TestReport rep = test_in(dir, "scn.yaml", opts);
        CHECK(rep.result() == TestResult::Usage && rep.exit_code() == 4);
        CHECK(rep.runs.empty());
        CHECK(!rep.findings.empty());
        check_text(rep.findings[0].code, "not-a-configuration");
        CHECK(rep.findings[0].message.find("a scenario (vehicle_sil_scenario)") != std::string::npos);
        const std::string text = format_test_text(rep);
        CHECK(text.find("to see a failed run in full") == std::string::npos);
        CHECK(text.find("usage: nothing was run\n") != std::string::npos);
        const std::string json = format_test_json(rep);
        CHECK(json.find("\"vehicle_sil_test\": 2,") != std::string::npos);
        CHECK(json.find("\"result\": \"usage\",") != std::string::npos);
        CHECK(json.find("\"runs\": [],") != std::string::npos);
        CHECK(json.find("\"code\": \"not-a-configuration\"") != std::string::npos);
    }

    // Scenario template passed as <config> with no extra args fails before looking for scenarios/.
    {
        TestOptions opts;
        const TestReport rep = test_in(dir, "tpl.yaml", opts);
        CHECK(rep.result() == TestResult::Usage && rep.exit_code() == 4);
        CHECK(rep.runs.empty());
        CHECK(!rep.findings.empty());
        check_text(rep.findings[0].code, "not-a-configuration");
        CHECK(rep.findings[0].message.find("a scenario template (vehicle_sil_scenario_template)") != std::string::npos);
    }

    // Broken simulation config (missing participants) returns exit 4 without running scenarios.
    {
        TestOptions opts;
        opts.scenario_targets = {"scn.yaml"};
        const TestReport rep = test_in(dir, "broken.yaml", opts);
        CHECK(rep.result() == TestResult::Usage && rep.exit_code() == 4);
        CHECK(rep.runs.empty());
        CHECK(!rep.findings.empty());
        check_text(rep.findings[0].code, "missing-key");
    }
}

TEST_CASE(test_json_emits_rerun_command_and_rerun_args_only_for_failed_runs)
{
    RunReport failedRun;
    failedRun.check.scenario.emplace();
    failedRun.check.scenario->params = {ParamValue{"fill", "1", false, ParamSource::Scenario},
                                        ParamValue{"depth", "x", false, ParamSource::CommandLine}};

    TestReport report;
    report.file = "my sims/sim.yaml";
    report.strict = true;
    report.variants = {"it's"};
    report.scenarios = {"scn/pass.yaml", "scn/a b.yaml", "scn/skip.yaml", "scn/int.yaml", "scn/notrun.yaml"};
    report.given.params = {ParamValue{"rpm", "650", false, ParamSource::CommandLine},
                           ParamValue{"depth", "a b", false, ParamSource::CommandLine},
                           ParamValue{"fill", "", false, ParamSource::CommandLine}};
    report.given.disable = {"Dashboard"};
    report.given.timeout = std::chrono::milliseconds(60000);

    TestRun passed{"it's", "scn/pass.yaml", TestRunResult::Passed, "", RunReport{}};
    TestRun failed{"it's", "scn/a b.yaml", TestRunResult::Failed, "step failed", failedRun, "hot case"};
    TestRun skipped{"it's", "scn/skip.yaml", TestRunResult::Skipped, "only for other", {}};
    TestRun interrupted{"it's", "scn/int.yaml", TestRunResult::Interrupted, "by SIGINT", RunReport{}};
    TestRun notRun{"it's", "scn/notrun.yaml", TestRunResult::NotRun, "stopped", {}};
    report.runs = {passed, failed, skipped, interrupted, notRun};

    const std::string json = format_test_json(report);
    const auto p0 = json.find("\"scenario\": \"scn/pass.yaml\"");
    const auto p1 = json.find("\"scenario\": \"scn/a b.yaml\"");
    const auto p2 = json.find("\"scenario\": \"scn/skip.yaml\"");
    const auto p3 = json.find("\"scenario\": \"scn/int.yaml\"");
    const auto p4 = json.find("\"scenario\": \"scn/notrun.yaml\"");
    CHECK(p0 != std::string::npos && p1 != std::string::npos && p2 != std::string::npos && p3 != std::string::npos &&
          p4 != std::string::npos);

    // Non-failed runs never emit rerun_command or rerun_args.
    CHECK(json.substr(p0, p1 - p0).find("rerun_command") == std::string::npos);
    CHECK(json.substr(p0, p1 - p0).find("rerun_args") == std::string::npos);
    CHECK(json.substr(p2, p3 - p2).find("rerun_command") == std::string::npos);
    CHECK(json.substr(p3, p4 - p3).find("rerun_command") == std::string::npos);
    CHECK(json.substr(p4).find("rerun_command") == std::string::npos);

    // Failed run emits both rerun_command and rerun_args (matching format_test_text's run_alone).
    const std::string failedSlice = json.substr(p1, p2 - p1);
    const std::string expectedCmd =
        "vehicle_sil_launch run 'my sims/sim.yaml' --speed max --variant 'it'\\''s' --scenario 'scn/a b.yaml' "
        "--case 'hot case' --param 'depth=a b' --param fill= --disable Dashboard --strict --timeout-ms 60000";
    CHECK(format_test_text(report).find("to see a failed run in full, run it alone: " + expectedCmd + "\n") !=
          std::string::npos);
    CHECK(failedSlice.find(
              "\"rerun_command\": \"vehicle_sil_launch run 'my sims/sim.yaml' --speed max --variant 'it'\\\\''s' "
              "--scenario 'scn/a b.yaml' --case 'hot case' --param 'depth=a b' --param fill= --disable Dashboard "
              "--strict --timeout-ms 60000\",") != std::string::npos);
    CHECK(failedSlice.find(
              "\"rerun_args\": [\n"
              "        \"run\",\n"
              "        \"my sims/sim.yaml\",\n"
              "        \"--speed\",\n"
              "        \"max\",\n"
              "        \"--variant\",\n"
              "        \"it's\",\n"
              "        \"--scenario\",\n"
              "        \"scn/a b.yaml\",\n"
              "        \"--case\",\n"
              "        \"hot case\",\n"
              "        \"--param\",\n"
              "        \"depth=a b\",\n"
              "        \"--param\",\n"
              "        \"fill=\",\n"
              "        \"--disable\",\n"
              "        \"Dashboard\",\n"
              "        \"--strict\",\n"
              "        \"--timeout-ms\",\n"
              "        \"60000\"\n"
              "      ]") != std::string::npos);

    // Leading-dash relative config is prefixed with './' in the normal slot right after 'run' (no trailing '--');
    // '--'-prefixed option values keep inline '--key=value' and are never prefixed with './'.
    TestReport dash;
    dash.file = "--dash 'cfg'=1.yaml";
    dash.variants = {"--var"};
    TestRun dashFail{"--var", "--scn.yaml", TestRunResult::Failed, "err", {}};
    dash.runs = {dashFail};
    const std::string dashJson = format_test_json(dash);
    CHECK(dashJson.find(
              "\"rerun_command\": \"vehicle_sil_launch run './--dash '\\\\''cfg'\\\\''=1.yaml' "
              "--speed max --variant=--var --scenario=--scn.yaml\",") != std::string::npos);
    CHECK(dashJson.find(
              "\"rerun_args\": [\n"
              "        \"run\",\n"
              "        \"./--dash 'cfg'=1.yaml\",\n"
              "        \"--speed\",\n"
              "        \"max\",\n"
              "        \"--variant=--var\",\n"
              "        \"--scenario=--scn.yaml\"\n"
              "      ]") != std::string::npos);
}

TEST_CASE(rerun_args_prefixes_only_relative_leading_dash_config_and_round_trips)
{
    const auto parse_rerun_json = [](const std::string& json_text) -> std::pair<std::string, std::vector<std::string>> {
        const auto parsed = json::parse_json(json_text);
        CHECK(parsed.ok());
        if (!parsed.ok())
        {
            return {};
        }
        const auto* root = parsed.value->as_object();
        CHECK(root != nullptr);
        const auto* runs_val = root ? root->find("runs") : nullptr;
        const auto* runs = runs_val ? runs_val->as_array() : nullptr;
        CHECK(runs != nullptr && runs->size() == 1);
        if (!runs || runs->empty())
        {
            return {};
        }
        const auto* run0 = (*runs)[0].as_object();
        CHECK(run0 != nullptr);
        const auto* cmd_val = run0 ? run0->find("rerun_command") : nullptr;
        const auto* args_val = run0 ? run0->find("rerun_args") : nullptr;
        const auto* args_arr = args_val ? args_val->as_array() : nullptr;
        CHECK(cmd_val != nullptr && cmd_val->is_string());
        CHECK(args_arr != nullptr);
        std::vector<std::string> args;
        if (args_arr)
        {
            for (const json::JsonValue& item : *args_arr)
            {
                CHECK(item.is_string());
                if (item.is_string())
                {
                    args.push_back(*item.as_string());
                }
            }
        }
        return {cmd_val && cmd_val->is_string() ? *cmd_val->as_string() : std::string{}, std::move(args)};
    };

    const auto split_lines = [](const std::string& text) -> std::vector<std::string> {
        std::vector<std::string> lines;
        std::size_t start = 0;
        while (start < text.size())
        {
            const std::size_t end = text.find('\n', start);
            if (end == std::string::npos)
            {
                lines.push_back(text.substr(start));
                break;
            }
            lines.push_back(text.substr(start, end - start));
            start = end + 1;
        }
        return lines;
    };

    struct ConfigCase
    {
        const char* label;
        std::string file;
        std::string expected_arg;
    };
    const std::vector<ConfigCase> cases = {
        {"normal", "sim.yaml", "sim.yaml"},
        {"leading_single_dash", "-foo.yaml", "./-foo.yaml"},
        {"leading_double_dash", "--dash 'cfg'=1.yaml", "./--dash 'cfg'=1.yaml"},
        {"leading_dash_dir", "-dir/sim.yaml", "./-dir/sim.yaml"},
        {"already_dot_slash", "./-foo.yaml", "./-foo.yaml"},
        {"nested_dash_name", "sub/-foo.yaml", "sub/-foo.yaml"},
        {"spaces_unicode_apostrophe_dash", "-試験 '設定' file.yaml", "./-試験 '設定' file.yaml"},
        {"spaces_unicode_dir_normal", "模擬 領域/試験 '設定'.yaml", "模擬 領域/試験 '設定'.yaml"},
#ifdef _WIN32
        {"absolute_windows", "C:/abs/-foo.yaml", "C:/abs/-foo.yaml"},
#else
        {"absolute_posix", "/abs/path/-foo.yaml", "/abs/path/-foo.yaml"},
#endif
    };

    const launch_cli::CommandSpec run_spec = launch_cli::command_spec(launch_cli::Subcommand::Run);
    launch_cli::RequestEnv env;
    env.read_request_text = [](const std::string&, std::string& text) {
        text = "{\"vehicle_sil_run_request\": 1}";
        return std::string{};
    };

    for (const ConfigCase& c : cases)
    {
        RunReport failed_run;
        failed_run.check.scenario.emplace();
        failed_run.check.scenario->params = {
            ParamValue{"note", "x", false, ParamSource::Scenario},
            ParamValue{"neg", "0", false, ParamSource::Scenario},
            ParamValue{"dd", "0", false, ParamSource::Scenario},
        };

        TestReport report;
        report.file = c.file;
        report.given.params = {
            ParamValue{"note", "油圧 \"A\" 'q' $HOME", false, ParamSource::CommandLine},
            ParamValue{"neg", "-10C", false, ParamSource::CommandLine},
            ParamValue{"dd", "--val=1", false, ParamSource::CommandLine},
        };
        report.given.disable = {"-Dash", "--Other"};
        report.given.request_file = "--req '1'.json";
        TestRun tr{"--var", "scn/試験 '1'.yaml", TestRunResult::Failed, "boom", failed_run, "油圧 \"A\""};
        report.runs = {std::move(tr)};

        const auto [rerun_cmd, rerun_args] = parse_rerun_json(format_test_json(report));
        CHECK(rerun_args.size() >= 2);
        if (rerun_args.size() < 2)
        {
            continue;
        }
        check_text(rerun_args[0], "run");
        check_text(rerun_args[1], c.expected_arg);
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "--") == rerun_args.end());

        // General option values starting with '-' or '--' are never prefixed with './'.
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "--variant=--var") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "--disable=-Dash") == rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "-Dash") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "--disable=--Other") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "--request=--req '1'.json") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "./-10C") == rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "./--val=1") == rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "note=油圧 \"A\" 'q' $HOME") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "neg=-10C") != rerun_args.end());
        CHECK(std::find(rerun_args.begin(), rerun_args.end(), "dd=--val=1") != rerun_args.end());

        // Appending --timeline and --record at the end of rerun_args parses cleanly with vehicle_sil_launch's real Args + Request builder.
        std::vector<std::string> appended = rerun_args;
        appended.emplace_back("--timeline");
        appended.emplace_back("replay 結果.json");
        appended.emplace_back("--record");
        appended.emplace_back("Engine ECU.pressure");
        std::vector<std::string> run_rest(appended.begin() + 1, appended.end());
        const cli::Args parsed(run_rest, run_spec.value_options, run_spec.flags, run_spec.repeatable);
        CHECK_EQ(parsed.positionals().size(), std::size_t{1});
        if (parsed.positionals().size() == 1)
        {
            check_text(parsed.positionals()[0], c.expected_arg);
        }
        const launch_cli::ParsedRun built = launch_cli::build_run_request(parsed, env);
        check_text(built.request.host.config, c.expected_arg);
        check_text(built.request.host.timeline, "replay 結果.json");
        CHECK(built.request.intent.record == std::vector<std::string>{"Engine ECU.pressure"});
        CHECK(built.request.intent.variant.has_value() && *built.request.intent.variant == "--var");
        CHECK(built.request.intent.scenario.has_value() && *built.request.intent.scenario == "scn/試験 '1'.yaml");
        CHECK(built.request.intent.scenario_case.has_value() && *built.request.intent.scenario_case == "油圧 \"A\"");
        CHECK((built.request.intent.disable == std::vector<std::string>{"-Dash", "--Other"}));
        check_text(built.request.origin.file, "--req '1'.json");

        // Verify real child process receives the exact argv vector (no shell).
        std::vector<std::string> echo_args;
        echo_args.emplace_back("--echo-args");
        echo_args.insert(echo_args.end(), appended.begin(), appended.end());
        const process::Captured echoed = process::run_captured(VEHICLE_SIL_PROCESS_HELPER, echo_args);
        CHECK(echoed.exit_code.has_value() && *echoed.exit_code == 0);
        std::vector<std::string> expected_echo = echo_args;
        CHECK(split_lines(echoed.standard_output) == expected_echo);

#ifndef _WIN32
        // On POSIX, verify rerun_command round-trips through /bin/sh to the exact rerun_args vector.
        const std::string kPrefix = "vehicle_sil_launch ";
        CHECK(rerun_cmd.rfind(kPrefix, 0) == 0);
        std::string quoted_helper = "'";
        for (const char ch : std::string(VEHICLE_SIL_PROCESS_HELPER))
        {
            quoted_helper += ch == '\'' ? std::string("'\\''") : std::string(1, ch);
        }
        quoted_helper += "'";
        const std::string shell_cmd = quoted_helper + " --echo-args " + rerun_cmd.substr(kPrefix.size());
        const process::Captured sh_out = process::run_captured("/bin/sh", {"-c", shell_cmd});
        CHECK(sh_out.exit_code.has_value() && *sh_out.exit_code == 0);
        std::vector<std::string> expected_sh;
        expected_sh.emplace_back("--echo-args");
        expected_sh.insert(expected_sh.end(), rerun_args.begin(), rerun_args.end());
        CHECK(split_lines(sh_out.standard_output) == expected_sh);
#endif
    }
}

TEST_CASE(can_scenarios_support_case_filtering_and_unused_param_detection)
{
    const auto dir = fresh_dir("batch-can-case-param");
    write(dir / "sim.yaml",
          "vehicle_sil_simulation: 3\n"
          "networks:\n"
          "  - { name: CAN1, kind: can }\n"
          "participants:\n"
          "  - name: Engine\n"
          "    command: [missing/engine]\n");
    write(dir / "can_caseless.yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - at_ms: 0\n"
          "    within_ms: 50\n"
          "    expect_can:\n"
          "      network: CAN1\n"
          "      j1939: { message: SpeedResp }\n"
          "      match: first\n"
          "      expect: { Speed: 1000 }\n");
    write(dir / "var_cases.yaml",
          "vehicle_sil_scenario: 2\n"
          "cases:\n"
          "  nominal:\n"
          "    params: { target: 100 }\n"
          "steps:\n"
          "  - set: { Engine.level: \"${target}\" }\n");
    write(dir / "can_cases.yaml",
          "vehicle_sil_scenario: 2\n"
          "cases:\n"
          "  nominal:\n"
          "    params: { target: 1000 }\n"
          "  high:\n"
          "    params: { target: 3000 }\n"
          "steps:\n"
          "  - at_ms: 0\n"
          "    within_ms: 50\n"
          "    expect_can:\n"
          "      network: CAN1\n"
          "      j1939: { message: SpeedResp }\n"
          "      match: any\n"
          "      expect: { Speed: { near: \"${target}\", tolerance: 5 } }\n");

    // 1. --case nonexistent on a caseless CAN scenario must fail with usage error (rc=4).
    {
        TestOptions opts;
        opts.scenarios = {{"can_caseless.yaml"}};
        opts.cases = {"nonexistent"};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(rep.usage);
        CHECK(rep.runs.empty());
        CHECK(!rep.findings.empty());
        CHECK(rep.findings[0].message.find("the scenario has no cases") != std::string::npos);
    }

    // 2. --case nominal in a mixed suite (var_cases + can_caseless) must NOT falsely schedule can_caseless.
    {
        TestOptions opts;
        opts.scenarios = {{"var_cases.yaml"}, {"can_caseless.yaml"}};
        opts.cases = {"nominal"};
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(!rep.usage);
        CHECK_EQ(rep.runs.size(), std::size_t{1});
        CHECK(rep.runs[0].scenario == "var_cases.yaml");
        CHECK(rep.runs[0].case_name == "nominal");
    }

    // 3. --param typo_unused=999 on a multi-case CAN scenario must fail with usage error (rc=4).
    {
        TestOptions opts;
        opts.scenarios = {{"can_cases.yaml"}};
        ParamValue bad;
        bad.name = "typo_unused";
        bad.text = "999";
        bad.from_cli = true;
        bad.source = ParamSource::CommandLine;
        opts.request.intent.params.push_back(bad);
        const TestReport rep = test_in(dir, "sim.yaml", opts);
        CHECK(rep.usage);
        CHECK(rep.runs.empty());
        CHECK(!rep.findings.empty());
        CHECK(rep.findings[0].message.find("typo_unused") != std::string::npos);
    }
}

TEST_CASE(test_file_reports_broken_network_codecs_even_when_scenario_is_not_for_variant)
{
    const auto dir = fresh_dir("batch-bad-network-codecs");
    std::filesystem::create_directories(dir / "codecs");
    write(dir / "codecs/broken.yaml", "not_a_codec: 123\n");
    write(dir / "codecs/dup1.yaml",
          "vehicle_sil_codec: 1\n"
          "messages:\n"
          "  - name: DupMsg\n"
          "    pgn: 0xFF40\n"
          "    length: 8\n"
          "    signals:\n"
          "      - { name: A, start_bit: 0, length: 8 }\n");
    write(dir / "codecs/dup2.yaml",
          "vehicle_sil_codec: 1\n"
          "messages:\n"
          "  - name: DupMsgOther\n"
          "    pgn: 0xFF40\n"
          "    length: 8\n"
          "    signals:\n"
          "      - { name: B, start_bit: 0, length: 8 }\n");
    write(dir / "sim_variants_bad_codecs.yaml",
          "vehicle_sil_simulation: 3\n"
          "variants:\n"
          "  fast: {}\n"
          "  full: {}\n"
          "networks:\n"
          "  - name: CAN_MAIN\n"
          "    kind: can\n"
          "    codecs:\n"
          "      - codecs/missing.yaml\n"
          "      - codecs/broken.yaml\n"
          "      - codecs/dup1.yaml\n"
          "      - codecs/dup2.yaml\n"
          "participants:\n"
          "  - name: Logger\n"
          "    command: [logger]\n"
          "    describe: false\n");
    write(dir / "sim_bad_codecs.yaml",
          "vehicle_sil_simulation: 3\n"
          "networks:\n"
          "  - name: CAN_MAIN\n"
          "    kind: can\n"
          "    codecs:\n"
          "      - codecs/missing.yaml\n"
          "      - codecs/broken.yaml\n"
          "      - codecs/dup1.yaml\n"
          "      - codecs/dup2.yaml\n"
          "participants:\n"
          "  - name: Logger\n"
          "    command: [logger]\n"
          "    describe: false\n");
    write(dir / "only_full.yaml",
          "vehicle_sil_scenario: 2\n"
          "only: [full]\n"
          "steps:\n"
          "  - at_ms: 0\n"
          "    within_ms: 50\n"
          "    expect_can:\n"
          "      network: CAN_MAIN\n"
          "      j1939: { pgn: 0xFF10 }\n"
          "      match: first\n");
    write(dir / "plain.yaml",
          "vehicle_sil_scenario: 2\n"
          "steps:\n"
          "  - at_ms: 0\n"
          "    within_ms: 50\n"
          "    expect_can:\n"
          "      network: CAN_MAIN\n"
          "      j1939: { pgn: 0xFF10 }\n"
          "      match: first\n");

    const auto has_code = [](const std::vector<Finding>& findings, std::string_view code) {
        return std::any_of(findings.begin(), findings.end(),
                           [code](const Finding& f) { return f.code == code; });
    };

    // 1. Variants config + scenario excluded by `only: [full]` under `--variant fast`:
    //    must FAIL (exit 1, NOT skipped / exit 0) and surface all 3 network codec errors.
    {
        TestOptions opts;
        opts.variants = {"fast"};
        opts.scenarios = {{"only_full.yaml"}};
        const TestReport rep = test_in(dir, "sim_variants_bad_codecs.yaml", opts);
        CHECK(rep.result() == TestResult::Failed);
        CHECK_EQ(rep.exit_code(), 1);
        CHECK_EQ(rep.runs.size(), std::size_t{1});
        CHECK(rep.runs[0].result == TestRunResult::Failed);
        CHECK(rep.runs[0].run.has_value());
        const auto& findings = rep.runs[0].run->check.findings;
        CHECK(has_code(findings, "scenario-codec-file"));
        CHECK(has_code(findings, "scenario-codec"));
        CHECK(has_code(findings, "scenario-codec-conflict"));
    }

    // 2. Non-variant config with broken networks[].codecs fails early via file_only (exit 4).
    {
        TestOptions opts;
        opts.scenarios = {{"plain.yaml"}};
        const TestReport rep = test_in(dir, "sim_bad_codecs.yaml", opts);
        CHECK(rep.result() == TestResult::Usage);
        CHECK_EQ(rep.exit_code(), 4);
        CHECK(rep.runs.empty());
        CHECK(has_code(rep.findings, "scenario-codec-file"));
        CHECK(has_code(rep.findings, "scenario-codec"));
        CHECK(has_code(rep.findings, "scenario-codec-conflict"));
    }
}
