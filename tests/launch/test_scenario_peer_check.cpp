// SPDX-License-Identifier: MIT
//
// Launch-level validation, standby preparation, explicit --disable handling, template provenance,
// eligibility checks, static last-live-ECU check, and temporary execution refusal for static YAML
// scenario peer lifecycle actions (start / stop).
#include "cli_request.hpp"
#include "cli_spec.hpp"
#include "launch_test_util.hpp"
#include "test_harness.hpp"
#include "usecases/peer_start.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace fs = std::filesystem;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;

namespace {

fs::path scratch(const std::string& name)
{
    const fs::path dir = fs::path(VEHICLE_SIL_LAUNCH_SCRATCH) / "scenario_peer_check" / name;
    fs::remove_all(dir);
    fs::create_directories(dir);
    return dir;
}

void write_text(const fs::path& path, const std::string& content)
{
    fs::create_directories(path.parent_path());
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    CHECK(static_cast<bool>(out));
}

fs::path copy_helper(const fs::path& dir, const std::string& stem)
{
    fs::create_directories(dir);
    const fs::path src(VEHICLE_SIL_PROCESS_HELPER);
    const fs::path dst = dir / (stem + src.extension().string());
    fs::copy_file(src, dst, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(dst, fs::perms::owner_all);
#endif
    return dst;
}

std::string make_ecu_json(const std::string& name, std::int64_t step_ms, bool batch_start = true,
                          bool late_join = true, bool sample_every_step = true)
{
    std::string features = "[";
    bool first = true;
    const auto add_feat = [&](std::string_view f) {
        if (!first)
        {
            features += ",";
        }
        first = false;
        features += "\"" + std::string(f) + "\"";
    };
    add_feat("map-network");
    if (batch_start)
    {
        add_feat(ecu_executable::kFeatureAutonomousBatchStart);
    }
    if (late_join)
    {
        add_feat(ecu_executable::kFeatureAutonomousLateJoin);
    }
    if (sample_every_step)
    {
        add_feat(ecu_executable::kFeatureSampleEveryStep);
    }
    features += "]";

    return "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) + "\",\"name\":\"" +
           name + "\",\"step_ns\":" + std::to_string(step_ms * 1000000LL) + ",\"features\":" + features +
           ",\"networks\":[{\"name\":\"CAN1\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}],"
           "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
           std::to_string(control::wire::kVersion) + ",\"wire_revision\":" +
           std::to_string(control::wire::kRevision) +
           "},\"variables\":["
           "{\"name\":\"throttle\",\"type\":\"real\",\"causality\":\"input\",\"unit\":\"%\","
           "\"min\":0,\"max\":100,\"step\":null,\"description\":\"\",\"items\":[]},"
           "{\"name\":\"speed\",\"type\":\"real\",\"causality\":\"output\",\"unit\":\"rpm\","
           "\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]}"
           "]}";
}

struct FakeFixture
{
    fs::path dir;
    fs::path config_path;
    fs::path exe;

    static FakeFixture create(const std::string& name, const std::string& extra_participants = {},
                              bool engine_late_join = true, bool include_dashboard = true)
    {
        FakeFixture f;
        f.dir = scratch(name);
        f.exe = copy_helper(f.dir, "fake_ecu");
        write_text(f.dir / "engine.json", make_ecu_json("Engine", 10, true, engine_late_join));
        write_text(f.dir / "dashboard.json", make_ecu_json("Dashboard", 5, true, true));
        write_text(f.dir / "sparea.json", make_ecu_json("SpareA", 10, true, true));
        write_text(f.dir / "spareb.json", make_ecu_json("SpareB", 10, true, true));

        std::string cfg =
            "vehicle_sil_simulation: 3\n"
            "networks:\n"
            "  - { name: CAN1, kind: can }\n"
            "participants:\n"
            "  - name: Engine\n"
            "    command: [./" + f.exe.filename().string() + ", --out-file, engine.json]\n";
        if (include_dashboard)
        {
            cfg += "  - name: Dashboard\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, dashboard.json]\n";
        }
        cfg += extra_participants;
        f.config_path = f.dir / "sim.yaml";
        write_text(f.config_path, cfg);
        return f;
    }

    RunRequest request_for(const fs::path& scenario_path) const
    {
        RunRequest req;
        req.host.config = process::utf8_from_path(config_path);
        req.intent.scenario = process::utf8_from_path(scenario_path);
        return req;
    }
};

std::vector<Finding> findings_with_code(const std::vector<Finding>& findings, const std::string& code,
                                        std::optional<Severity> sev = std::nullopt)
{
    std::vector<Finding> out;
    for (const Finding& f : findings)
    {
        if (f.code == code && (!sev || f.severity == *sev))
        {
            out.push_back(f);
        }
    }
    return out;
}

struct SpySink final : RunEventSink
{
    std::vector<Phase> phases;
    std::vector<Checked> checks;
    std::size_t registry_calls = 0;
    std::size_t control_server_calls = 0;
    std::size_t participant_calls = 0;
    std::size_t participant_started_calls = 0;

    void phase(Phase p) override { phases.push_back(p); }
    void check(const Checked& report) override { checks.push_back(report); }
    void command(const Command&, std::string_view) override {}
    void state(const RunState&) override {}
    void registry(const std::string&) override { ++registry_calls; }
    void control_server(const std::string&, bool, bool) override { ++control_server_calls; }
    void participant(const std::string&, ParticipantState) override { ++participant_calls; }
    void participant_not_started(const std::string&, const std::string&) override {}
    void participant_failed(const std::string&, std::string_view, const std::string&) override {}
    void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override
    {
        ++participant_started_calls;
    }
    void participant_ended(const std::string&, const process::ExitStatus&) override {}
    void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&, const std::string&,
                            const std::vector<std::pair<std::string, std::string>>&) override
    {
    }
    void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
    void scenario_step(const scenario::ScenarioStepRun&) override {}
    void log(const std::string&, const std::string&) override {}
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
    void finding(const std::string&, const Finding&) override {}
    void time(const TimeEvent&) override {}
    [[nodiscard]] std::size_t waiting_events() const override { return 0; }
};

} // namespace

TEST_CASE(scenario_peer_check_standby_preparation_explicit_disable_and_provenance)
{
    const fs::path base_exe = copy_helper(scratch("standby-template-bin"), "fake_ecu");
    const std::string extra =
        "  - name: SpareA\n"
        "    enabled: false\n"
        "    command: [./" + base_exe.filename().string() + ", --out-file, sparea.json]\n"
        "  - name: SpareB\n"
        "    enabled: false\n"
        "    command: [./" + base_exe.filename().string() + ", --out-file, spareb.json]\n";
    const FakeFixture f = FakeFixture::create("standby-provenance", extra);

    // 1. Standby SpareA prepared once (even with repeated start), enriches catalog + note + --record,
    //    keeps enabled: false and ParticipantStatus::Disabled, leaves unrelated SpareB untouched.
    {
        write_text(f.dir / "templates" / "inner.yaml",
                   "vehicle_sil_scenario_template: 2\n"
                   "steps:\n"
                   "  - start: SpareA\n"
                   "  - set: { SpareA.throttle: 40 }\n"
                   "  - stop: SpareA\n"
                   "  - start: SpareA\n"
                   "  - expect: { SpareA.speed: 0 }\n");
        write_text(f.dir / "templates" / "outer.yaml",
                   "vehicle_sil_scenario_template: 2\n"
                   "steps:\n"
                   "  - template: inner.yaml\n");
        const fs::path scn = f.dir / "use_standby.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/outer.yaml\n");

        RunRequest req = f.request_for(scn);
        req.intent.record = {"SpareA.speed"};
        std::vector<launch::detail::PreparedIndividualPeer> starts;
        const Checked r = launch::detail::check_file_with_starts(req, CheckOptions{}, {}, &starts);
        CHECK(r.passed());
        // Deduplicated by slot: SpareA prepared once even though start: SpareA appeared twice.
        CHECK_EQ(starts.size(), std::size_t{1});
        CHECK(starts[0].effective_participant.name == "SpareA");
        // PR 1 must not assign sample_every_step prematurely (remains default false).
        CHECK(!starts[0].sample_every_step);
        // Initial launch membership stays enabled: false / Disabled, with enriched ecu description.
        CHECK(!r.config->participants[2].enabled);
        CHECK(r.participants[2].status == ParticipantStatus::Disabled);
        CHECK(r.participants[2].ecu.has_value());
        // Unrelated standby SpareB stays completely untouched.
        CHECK(!r.config->participants[3].enabled);
        CHECK(r.participants[3].status == ParticipantStatus::Disabled);
        CHECK(!r.participants[3].ecu.has_value());
        // Recorded variable resolved through enriched catalog.
        CHECK_EQ(r.recorded_variables.size(), std::size_t{1});
        CHECK(r.recorded_variables[0].text == "SpareA.speed");
        // Note updated for SpareA only, not SpareB.
        const auto notes = findings_with_code(r.findings, "participant-disabled", Severity::Note);
        CHECK_EQ(notes.size(), std::size_t{2});
        const auto note_a = std::ranges::find(notes, "SpareA", &Finding::participant);
        const auto note_b = std::ranges::find(notes, "SpareB", &Finding::participant);
        CHECK(note_a != notes.end() && note_a->message.find("checked for scenario start") != std::string::npos);
        CHECK(note_b != notes.end() && note_b->message.find("checked for scenario start") == std::string::npos);
    }

    // 2. Missing standby saved description under --descriptions:
    //    reports scenario-peer with full nested template provenance AND omits "checked for scenario start" note.
    {
        // Write descriptions without scenario (so only enabled Engine & Dashboard are saved).
        const fs::path saved_desc = f.dir / "saved.json";
        RunRequest save_req;
        save_req.host.config = process::utf8_from_path(f.config_path);
        save_req.host.write_descriptions = process::utf8_from_path(saved_desc);
        CHECK(check_file(save_req).passed());

        RunRequest req = f.request_for(f.dir / "use_standby.yaml");
        req.host.descriptions = process::utf8_from_path(saved_desc);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto peer_errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(peer_errs.size(), std::size_t{1});
        CHECK(peer_errs[0].message.find("no matching saved description") != std::string::npos);
        CHECK(peer_errs[0].file.find("inner.yaml") != std::string::npos);
        CHECK_EQ(peer_errs[0].line, std::size_t{3});
        CHECK_EQ(peer_errs[0].call_stack.size(), std::size_t{2});
        // Standby catalog not enriched and note NOT changed to "checked for scenario start".
        CHECK(!r.participants[2].ecu.has_value());
        const auto notes = findings_with_code(r.findings, "participant-disabled", Severity::Note);
        for (const Finding& n : notes)
        {
            CHECK(n.message.find("checked for scenario start") == std::string::npos);
        }
    }

    // 3. stop-only explicit --disable via nested template: reported ONCE with full provenance, never described.
    {
        write_text(f.dir / "templates" / "stop_only_inner.yaml",
                   "vehicle_sil_scenario_template: 2\nsteps:\n  - stop: SpareA\n");
        write_text(f.dir / "templates" / "stop_only_outer.yaml",
                   "vehicle_sil_scenario_template: 2\nsteps:\n  - template: stop_only_inner.yaml\n");
        const fs::path scn = f.dir / "stop_only_disable.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/stop_only_outer.yaml\n");

        RunRequest req = f.request_for(scn);
        req.intent.disable = {"SpareA"};
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto peer_errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(peer_errs.size(), std::size_t{1});
        CHECK(peer_errs[0].message.find("cannot operate an explicitly disabled ECU: SpareA") != std::string::npos);
        CHECK(peer_errs[0].file.find("stop_only_inner.yaml") != std::string::npos);
        CHECK_EQ(peer_errs[0].line, std::size_t{3});
        CHECK_EQ(peer_errs[0].call_stack.size(), std::size_t{2});
        CHECK(!r.participants[2].ecu.has_value());
    }

    // 4. Multi-standby with one valid standby (SpareA) + one explicitly disabled standby (SpareB):
    //    Pass 2 re-read MUST NOT emit a duplicate explicit-disable finding!
    {
        const fs::path scn = f.dir / "multi_standby_disable.yaml";
        write_text(scn,
                   "vehicle_sil_scenario: 2\n"
                   "steps:\n"
                   "  - start: SpareA\n"
                   "  - set: { SpareA.throttle: 25 }\n"
                   "  - start: SpareB\n");
        RunRequest req = f.request_for(scn);
        req.intent.disable = {"SpareB"};
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto peer_errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(peer_errs.size(), std::size_t{1});
        CHECK(peer_errs[0].message.find("cannot operate an explicitly disabled ECU: SpareB") != std::string::npos);
        CHECK_EQ(peer_errs[0].line, std::size_t{5});
        CHECK(r.participants[2].ecu.has_value());
        CHECK(!r.participants[3].ecu.has_value());
    }

    // 5. Stopped access on standby ECU before start via nested template preserves provenance.
    {
        write_text(f.dir / "templates" / "early_inner.yaml",
                   "vehicle_sil_scenario_template: 2\n"
                   "steps:\n"
                   "  - set: { SpareA.throttle: 10 }\n"
                   "  - start: SpareA\n");
        const fs::path scn = f.dir / "early_standby_access.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/early_inner.yaml\n");
        const Checked r = check_file(f.request_for(scn));
        CHECK(!r.passed());
        const auto peer_errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(peer_errs.size(), std::size_t{1});
        CHECK(peer_errs[0].message.find("SpareA.throttle") != std::string::npos);
        CHECK(peer_errs[0].file.find("early_inner.yaml") != std::string::npos);
        CHECK_EQ(peer_errs[0].line, std::size_t{3});
        CHECK_EQ(peer_errs[0].call_stack.size(), std::size_t{1});
    }

    // 6. --write-descriptions saves valid standby descriptions, but NEVER caches failed or invalid standby output.
    {
        const std::string helper_name = base_exe.filename().string();
        const FakeFixture broken = FakeFixture::create(
            "standby-write-descriptions",
            "  - name: GoodStandby\n"
            "    enabled: false\n"
            "    command: [./" + helper_name + ", --out-file, goodstandby.json]\n"
            "  - name: BrokenExit\n"
            "    enabled: false\n"
            "    command: [./" + helper_name + ", --out, NOT_JSON_BROKEN, --exit, \"1\"]\n"
            "  - name: BrokenJson\n"
            "    enabled: false\n"
            "    command: [./" + helper_name + ", --out, NOT_JSON_BROKEN, --exit, \"0\"]\n");
        write_text(broken.dir / "goodstandby.json", make_ecu_json("GoodStandby", 10, true, true));
        const auto read_file_text = [](const fs::path& p) {
            std::ifstream in(p, std::ios::binary);
            return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        };

        // Failing exit code standby: must NOT be written into saved descriptions, so replay reports missing description.
        {
            const fs::path scn = broken.dir / "start_broken_exit.yaml";
            write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - start: BrokenExit\n");
            const fs::path saved = broken.dir / "saved_broken_exit.json";
            RunRequest req = broken.request_for(scn);
            req.host.write_descriptions = process::utf8_from_path(saved);
            const Checked r = check_file(req);
            CHECK(!r.passed());
            const std::string saved_text = read_file_text(saved);
            CHECK(saved_text.find("BrokenExit") == std::string::npos);
            CHECK(saved_text.find("NOT_JSON_BROKEN") == std::string::npos);

            RunRequest replay = broken.request_for(scn);
            replay.host.descriptions = process::utf8_from_path(saved);
            const Checked rr = check_file(replay);
            CHECK(!rr.passed());
            const auto errs = findings_with_code(rr.findings, "scenario-peer", Severity::Error);
            CHECK_EQ(errs.size(), std::size_t{1});
            CHECK(errs[0].message.find("no matching saved description") != std::string::npos);
        }

        // Exit 0 with invalid JSON standby: must also NOT be saved.
        {
            const fs::path scn = broken.dir / "start_broken_json.yaml";
            write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - start: BrokenJson\n");
            const fs::path saved = broken.dir / "saved_broken_json.json";
            RunRequest req = broken.request_for(scn);
            req.host.write_descriptions = process::utf8_from_path(saved);
            CHECK(!check_file(req).passed());
            const std::string saved_text = read_file_text(saved);
            CHECK(saved_text.find("BrokenJson") == std::string::npos);
            CHECK(saved_text.find("NOT_JSON_BROKEN") == std::string::npos);
        }

        // Valid standby: IS saved, and offline replay with --descriptions passes.
        {
            const fs::path scn = broken.dir / "start_good.yaml";
            write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - start: GoodStandby\n  - set: { GoodStandby.throttle: 10 }\n");
            const fs::path saved = broken.dir / "saved_good.json";
            RunRequest req = broken.request_for(scn);
            req.host.write_descriptions = process::utf8_from_path(saved);
            CHECK(check_file(req).passed());
            const std::string saved_text = read_file_text(saved);
            CHECK(saved_text.find("GoodStandby") != std::string::npos);

            RunRequest replay = broken.request_for(scn);
            replay.host.descriptions = process::utf8_from_path(saved);
            CHECK(check_file(replay).passed());
        }
    }

    // 7. --strict warning rejection during standby preparation surfaces the warning, not "no unambiguous bus assignment".
    {
        const std::string helper_name = base_exe.filename().string();
        const FakeFixture strict_f = FakeFixture::create(
            "standby-strict-warning",
            "  - name: OldWire\n"
            "    enabled: false\n"
            "    command: [./" + helper_name + ", --out-file, old_wire.json]\n");
        std::string old_wire_json = make_ecu_json("OldWire", 10, true, true);
        const std::string needle = "\"wire_version\":" + std::to_string(control::wire::kVersion);
        const auto pos = old_wire_json.find(needle);
        CHECK(pos != std::string::npos);
        old_wire_json.replace(pos, needle.size(), "\"wire_version\":1");
        write_text(strict_f.dir / "old_wire.json", old_wire_json);

        const fs::path scn = strict_f.dir / "start_old_wire.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - start: OldWire\n");
        RunRequest req = strict_f.request_for(scn);
        req.intent.strict = true;
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message.find("no unambiguous bus assignment") == std::string::npos);
        CHECK(errs[0].message.find("version 1") != std::string::npos);
    }

    // 8. Incompatible standby peer with stop before start attributes error to the first action (stop), not start.
    {
        const std::string helper_name = base_exe.filename().string();
        const FakeFixture incompat_f = FakeFixture::create(
            "standby-stop-before-start-incompat",
            "  - name: OptStandby\n"
            "    enabled: false\n"
            "    required: false\n"
            "    command: [./" + helper_name + ", --out-file, sparea.json]\n");
        write_text(incompat_f.dir / "templates" / "incompat_inner.yaml",
                   "vehicle_sil_scenario_template: 2\n"
                   "steps:\n"
                   "  - stop: OptStandby\n"
                   "  - start: OptStandby\n");
        const fs::path scn = incompat_f.dir / "incompat.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/incompat_inner.yaml\n");
        const Checked r = check_file(incompat_f.request_for(scn));
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message.find("OptStandby") != std::string::npos);
        CHECK(errs[0].file.find("incompat_inner.yaml") != std::string::npos);
        CHECK_EQ(errs[0].line, std::size_t{3});
        CHECK_EQ(errs[0].call_stack.size(), std::size_t{1});
        CHECK(!r.participants[2].ecu.has_value());
    }
}

TEST_CASE(scenario_peer_check_eligibility_and_last_live_ecu)
{
    const FakeFixture f = FakeFixture::create("eligibility");
    write_text(f.dir / "templates" / "cycle_inner.yaml",
               "vehicle_sil_scenario_template: 2\n"
               "steps:\n"
               "  - at_ms: 20\n"
               "    stop: Engine\n"
               "  - after_ms: 20\n"
               "    start: Engine\n");
    write_text(f.dir / "templates" / "cycle_outer.yaml",
               "vehicle_sil_scenario_template: 2\nsteps:\n  - template: cycle_inner.yaml\n");
    const fs::path cycle_scn = f.dir / "cycle.yaml";
    write_text(cycle_scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/cycle_outer.yaml\n");

    // Baseline: standalone check_file PASSES cleanly without emitting execution-unavailable.
    {
        const Checked ok = check_file(f.request_for(cycle_scn));
        CHECK(ok.passed());
        CHECK(findings_with_code(ok.findings, "scenario-peer").empty());
    }

    // --after-scenario pause rejected with full nested template provenance.
    {
        RunRequest req = f.request_for(cycle_scn);
        req.intent.after_scenario = AfterScenario::Pause;
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].file.find("cycle_inner.yaml") != std::string::npos);
        CHECK_EQ(errs[0].line, std::size_t{3});
        CHECK_EQ(errs[0].call_stack.size(), std::size_t{2});
    }

    // --external-registry, detailed_can, and faults rejected at first lifecycle action with provenance.
    {
        RunRequest ext = f.request_for(cycle_scn);
        ext.host.external_registry_uri = "silkit://127.0.0.1:18500";
        const Checked r_ext = check_file(ext);
        CHECK(!r_ext.passed());
        CHECK_EQ(findings_with_code(r_ext.findings, "scenario-peer", Severity::Error).size(), std::size_t{1});

        RunRequest dcan = f.request_for(cycle_scn);
        dcan.intent.detailed_can = true;
        const Checked r_dcan = check_file(dcan);
        CHECK(!r_dcan.passed());
        CHECK_EQ(findings_with_code(r_dcan.findings, "scenario-peer", Severity::Error).size(), std::size_t{1});

        const fs::path fault_scn = f.dir / "fault_cycle.yaml";
        write_text(fault_scn,
                   "vehicle_sil_scenario: 2\n"
                   "faults:\n"
                   "  - { network: CAN1, participant: Engine, direction: tx, from_ms: 0, until_ms: 10 }\n"
                   "steps:\n"
                   "  - stop: Engine\n");
        const Checked r_fault = check_file(f.request_for(fault_scn));
        CHECK(!r_fault.passed());
        CHECK_EQ(findings_with_code(r_fault.findings, "scenario-peer", Severity::Error).size(), std::size_t{1});
    }

    // manual: true and required: false rejected.
    {
        RunRequest manual_req = f.request_for(cycle_scn);
        manual_req.intent.manual = {"Dashboard"};
        const Checked r_manual = check_file(manual_req);
        CHECK(!r_manual.passed());
        const auto errs = findings_with_code(r_manual.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message.find("Dashboard") != std::string::npos);

        const FakeFixture opt_f = FakeFixture::create(
            "eligibility-optional",
            "  - name: OptionalEcu\n    required: false\n    command: [./fake_ecu" +
                fs::path(VEHICLE_SIL_PROCESS_HELPER).extension().string() + ", --out-file, sparea.json]\n");
        const fs::path opt_scn = opt_f.dir / "stop.yaml";
        write_text(opt_scn, "vehicle_sil_scenario: 2\nsteps:\n  - stop: Engine\n");
        const Checked r_opt = check_file(opt_f.request_for(opt_scn));
        CHECK(!r_opt.passed());
        const auto opt_errs = findings_with_code(r_opt.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(opt_errs.size(), std::size_t{1});
        CHECK(opt_errs[0].message.find("OptionalEcu") != std::string::npos);
    }

    // Restarting an enabled ECU lacking autonomous-late-join is rejected.
    {
        const FakeFixture no_lj = FakeFixture::create("eligibility-no-late-join", {}, /*engine_late_join=*/false);
        const fs::path scn = no_lj.dir / "restart.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - stop: Engine\n  - start: Engine\n");
        const Checked r = check_file(no_lj.request_for(scn));
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message.find("autonomous-late-join") != std::string::npos);
    }

    // Static check rejects stopping the last live virtual ECU (both 1-ECU and 2-ECU sequential stops).
    {
        const FakeFixture one_ecu =
            FakeFixture::create("eligibility-last-ecu-single", {}, true, /*include_dashboard=*/false);
        const fs::path scn1 = one_ecu.dir / "stop_only.yaml";
        write_text(scn1, "vehicle_sil_scenario: 2\nsteps:\n  - stop: Engine\n");
        const Checked r1 = check_file(one_ecu.request_for(scn1));
        CHECK(!r1.passed());
        const auto errs1 = findings_with_code(r1.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs1.size(), std::size_t{1});
        CHECK(errs1[0].message.find("last running virtual ECU") != std::string::npos);
        CHECK_EQ(errs1[0].line, std::size_t{3});

        const fs::path scn2 = f.dir / "stop_both.yaml";
        write_text(scn2, "vehicle_sil_scenario: 2\nsteps:\n  - stop: Engine\n  - stop: Dashboard\n");
        const Checked r2 = check_file(f.request_for(scn2));
        CHECK(!r2.passed());
        const auto errs2 = findings_with_code(r2.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs2.size(), std::size_t{1});
        CHECK(errs2[0].message.find("last running virtual ECU: Dashboard") != std::string::npos);
        CHECK_EQ(errs2[0].line, std::size_t{4});
    }
}

TEST_CASE(scenario_peer_run_file_eligibility_and_planning_enabled)
{
    const FakeFixture f = FakeFixture::create("peer-exec-enabled");

    // 1. Accepted syntax with an earlier set + stop + start passes check and plans cleanly.
    {
        const fs::path scn = f.dir / "set_and_cycle.yaml";
        write_text(scn,
                   "vehicle_sil_scenario: 2\n"
                   "steps:\n"
                   "  - at_ms: 10\n"
                   "    set: { Engine.throttle: 50 }\n"
                   "  - at_ms: 100\n"
                   "    stop: Engine\n"
                   "  - after_ms: 50\n"
                   "    start: Engine\n");
        const Checked checked = check_file(f.request_for(scn));
        CHECK(checked.passed());
        CHECK(checked.scenario && checked.scenario->scenario && checked.scenario->scenario->has_peer_actions);
        CHECK(findings_with_code(checked.findings, "scenario-peer").empty());

        const runner::RunPlan plan =
            runner::plan_run(checked, checked.scenario ? &*checked.scenario : nullptr, f.dir, runner::RunChoices{});
        CHECK(plan.scenario() != nullptr && plan.scenario()->has_peer_actions);
        CHECK(plan.autonomous_batch_start);
    }

    // 2. Accepted syntax with stop ONLY inside a template passes check and plans cleanly.
    {
        write_text(f.dir / "templates" / "stop_only.yaml",
                   "vehicle_sil_scenario_template: 2\nsteps:\n  - at_ms: 50\n    stop: Engine\n");
        const fs::path scn = f.dir / "stop_only.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/stop_only.yaml\n");
        const Checked checked = check_file(f.request_for(scn));
        CHECK(checked.passed());
        CHECK(checked.scenario && checked.scenario->scenario && checked.scenario->scenario->has_peer_actions);
        CHECK(findings_with_code(checked.findings, "scenario-peer").empty());

        const runner::RunPlan plan =
            runner::plan_run(checked, checked.scenario ? &*checked.scenario : nullptr, f.dir, runner::RunChoices{});
        CHECK(plan.scenario() != nullptr && plan.scenario()->has_peer_actions);
    }

    // 3. Invalid lifecycle run (--after-scenario pause) is STILL refused before planning/files/spawn with full provenance.
    {
        const fs::path scn = f.dir / "stop_only.yaml";
        RunRequest req = f.request_for(scn);
        req.intent.after_scenario = AfterScenario::Pause;
        const fs::path logs = f.dir / "logs_pause_refused";
        const fs::path tl = f.dir / "tl_pause_refused.timeline.json";
        req.host.log_dir = process::utf8_from_path(logs);
        req.host.timeline = process::utf8_from_path(tl);

        SpySink sink;
        RunLent lent;
        lent.events = &sink;
        const RunReport report = run_file(req, {}, lent);
        CHECK(!report.check.passed());
        CHECK(!report.run.has_value());
        const auto errs = findings_with_code(report.check.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].file.find("stop_only.yaml") != std::string::npos);
        CHECK_EQ(errs[0].line, std::size_t{3});
        CHECK_EQ(errs[0].call_stack.size(), std::size_t{1});
        CHECK_EQ(sink.checks.size(), std::size_t{1});
        CHECK(!sink.checks[0].passed());
        CHECK_EQ(sink.registry_calls, std::size_t{0});
        CHECK_EQ(sink.participant_calls, std::size_t{0});
        CHECK(!fs::exists(logs));
        CHECK(!fs::exists(tl));
    }

    // 4. Ordinary scenario without peer actions still passes check cleanly with zero scenario-peer findings.
    {
        const fs::path plain = f.dir / "plain.yaml";
        write_text(plain, "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    set: { Engine.throttle: 25 }\n");
        const Checked ok = check_file(f.request_for(plain));
        CHECK(ok.passed());
        CHECK(ok.scenario && ok.scenario->scenario && !ok.scenario->scenario->has_peer_actions);
        CHECK(findings_with_code(ok.findings, "scenario-peer").empty());
    }
}

TEST_CASE(scenario_peer_check_reports_concrete_mode_rejection_reasons)
{
    const FakeFixture f = FakeFixture::create("concrete-reasons");
    const fs::path stop_scn = f.dir / "stop.yaml";
    write_text(stop_scn, "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    stop: Engine\n");

    const auto mode_finding = [](const Checked& r) {
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        const auto it = std::find_if(errs.begin(), errs.end(), [](const Finding& finding) {
            return finding.message.find("scenario peer actions are not supported with ") != std::string::npos;
        });
        CHECK(it != errs.end());
        return it != errs.end() ? it->message : std::string{};
    };

    // 1. Fixed loopback registry_uri in simulation.yaml (explicit port and port 0).
    for (const std::string& uri : {std::string("silkit://127.0.0.1:18500"), std::string("silkit://127.0.0.1:0")})
    {
        const fs::path cfg_path = f.dir / (uri.back() == '0' ? "sim_loopback0.yaml" : "sim_loopback.yaml");
        write_text(cfg_path,
                   "vehicle_sil_simulation: 3\n"
                   "registry_uri: " + uri + "\n"
                   "networks:\n"
                   "  - { name: CAN1, kind: can }\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, engine.json]\n"
                   "  - name: Dashboard\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, dashboard.json]\n");
        RunRequest req = f.request_for(stop_scn);
        req.host.config = process::utf8_from_path(cfg_path);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message == "scenario peer actions are not supported with fixed registry_uri in simulation.yaml");
    }

    // 2. Non-loopback (network) registry_uri in simulation.yaml.
    {
        const fs::path cfg_path = f.dir / "sim_net_reg.yaml";
        write_text(cfg_path,
                   "vehicle_sil_simulation: 3\n"
                   "registry_uri: silkit://0.0.0.0:8500\n"
                   "networks:\n"
                   "  - { name: CAN1, kind: can }\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, engine.json]\n"
                   "  - name: Dashboard\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, dashboard.json]\n");
        RunRequest req = f.request_for(stop_scn);
        req.host.config = process::utf8_from_path(cfg_path);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message ==
              "scenario peer actions are not supported with fixed network registry_uri in simulation.yaml");
    }

    // 3. --external-registry.
    {
        RunRequest req = f.request_for(stop_scn);
        req.host.external_registry_uri = "silkit://127.0.0.1:18500";
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with --external-registry");
    }

    // 4. Connected external bus (!report.outside.empty()) with free time policy (no time lock).
    {
        RunRequest req = f.request_for(stop_scn);
#ifdef _WIN32
        req.intent.connect.push_back({"CAN1", "virtual:1"});
#else
        req.intent.connect.push_back({"CAN1", "vcan0"});
#endif
        req.intent.time_policy = TimePolicy::Free;
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(!r.outside.empty());
        CHECK(!r.time_lock.locked);
        CHECK(mode_finding(r) == "scenario peer actions are not supported with connected external buses (--connect)");
    }

    // 4b. Connected Ethernet bus: virtual-only (--connect-virtual) and dual (--connect / --connect-virtual)
    // under both free and realtime time policies.
    {
        const fs::path eth_cfg = f.dir / "sim_eth.yaml";
        write_text(eth_cfg,
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - { name: CAN1, kind: can }\n"
                   "  - name: ETH1\n"
                   "    kind: ethernet\n"
                   "    external:\n"
                   "      all_frames: true\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [./" +
                       f.exe.filename().string() + ", --out-file, engine.json]\n"
                   "  - name: Dashboard\n"
                   "    command: [./" +
                       f.exe.filename().string() + ", --out-file, dashboard.json]\n");
#ifdef _WIN32
        const std::string eth_phys = "npcap:phys0";
        const std::string eth_virt = "npcap:host0";
#else
        const std::string eth_phys = "eth0";
        const std::string eth_virt = "tap:vsil0";
#endif
        // Virtual-only with free time policy (no time lock).
        {
            RunRequest req = f.request_for(stop_scn);
            req.host.config = process::utf8_from_path(eth_cfg);
            req.intent.connect.push_back({"ETH1", std::string(kNoTarget), std::nullopt, eth_virt, true});
            req.intent.time_policy = TimePolicy::Free;
            const Checked r = check_file(req);
            CHECK(!r.passed());
            CHECK(!r.outside.empty());
            CHECK(!r.time_lock.locked);
            CHECK(mode_finding(r) ==
                  "scenario peer actions are not supported with connected external buses (--connect-virtual)");
        }
        // Virtual-only with realtime time policy (time lock active).
        {
            RunRequest req = f.request_for(stop_scn);
            req.host.config = process::utf8_from_path(eth_cfg);
            req.intent.connect.push_back({"ETH1", std::string(kNoTarget), std::nullopt, eth_virt, true});
            req.intent.time_policy = TimePolicy::Realtime;
            const Checked r = check_file(req);
            CHECK(!r.passed());
            CHECK(!r.outside.empty());
            CHECK(r.time_lock.locked);
            CHECK(mode_finding(r) ==
                  "scenario peer actions are not supported with connected external buses (--connect-virtual); "
                  "real-time lock");
        }
        // Dual physical + virtual Ethernet with free time policy (no time lock).
        {
            RunRequest req = f.request_for(stop_scn);
            req.host.config = process::utf8_from_path(eth_cfg);
            req.intent.connect.push_back({"ETH1", eth_phys, std::nullopt, eth_virt, true});
            req.intent.time_policy = TimePolicy::Free;
            const Checked r = check_file(req);
            CHECK(!r.passed());
            CHECK(!r.outside.empty());
            CHECK(!r.time_lock.locked);
            CHECK(mode_finding(r) ==
                  "scenario peer actions are not supported with connected external buses (--connect / --connect-virtual)");
        }
        // Dual physical + virtual Ethernet with realtime time policy (time lock active).
        {
            RunRequest req = f.request_for(stop_scn);
            req.host.config = process::utf8_from_path(eth_cfg);
            req.intent.connect.push_back({"ETH1", eth_phys, std::nullopt, eth_virt, true});
            req.intent.time_policy = TimePolicy::Realtime;
            const Checked r = check_file(req);
            CHECK(!r.passed());
            CHECK(!r.outside.empty());
            CHECK(r.time_lock.locked);
            CHECK(mode_finding(r) ==
                  "scenario peer actions are not supported with connected external buses (--connect / --connect-virtual); "
                  "real-time lock");
        }
        // Explicit Ethernet disconnection ({} / none with no virtual target) still rejected cleanly.
        {
            RunRequest req = f.request_for(stop_scn);
            req.host.config = process::utf8_from_path(eth_cfg);
            req.intent.connect.push_back({"ETH1", std::string(kNoTarget), std::nullopt, std::nullopt, true});
            const Checked r = check_file(req);
            CHECK(!r.passed());
            CHECK(r.outside.empty());
            CHECK(mode_finding(r) == "scenario peer actions are not supported with --connect");
        }
        // CLI --connect-virtual ETH1=none alone attributes the rejection to --connect-virtual.
        {
            const launch_cli::CommandSpec spec = launch_cli::command_spec(launch_cli::Subcommand::Check);
            const cli::Args args(
                {"--scenario", process::utf8_from_path(stop_scn), "--connect-virtual", "ETH1=none",
                 process::utf8_from_path(eth_cfg)},
                spec.value_options, spec.flags, spec.repeatable);
            const auto built = launch_cli::build_check_request(args);
            const Checked r = check_file(built.request);
            CHECK(!r.passed());
            CHECK(r.outside.empty());
            CHECK(mode_finding(r) == "scenario peer actions are not supported with --connect-virtual");
        }
        // CLI --connect ETH1=none --connect-virtual ETH1=none names both flags.
        {
            const launch_cli::CommandSpec spec = launch_cli::command_spec(launch_cli::Subcommand::Check);
            const cli::Args args(
                {"--scenario", process::utf8_from_path(stop_scn), "--connect", "ETH1=none", "--connect-virtual",
                 "ETH1=none", process::utf8_from_path(eth_cfg)},
                spec.value_options, spec.flags, spec.repeatable);
            const auto built = launch_cli::build_check_request(args);
            const Checked r = check_file(built.request);
            CHECK(!r.passed());
            CHECK(r.outside.empty());
            CHECK(mode_finding(r) == "scenario peer actions are not supported with --connect / --connect-virtual");
        }
    }

    // 5. --connect present with no resolved outside bus (e.g. CAN1=none).
    {
        RunRequest req = f.request_for(stop_scn);
        req.intent.connect.push_back({"CAN1", "none"});
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(r.outside.empty());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with --connect");
    }

    // 6. Real-time lock alone (enabled role: bridge participant, no --connect).
    {
        const FakeFixture bridge_f = FakeFixture::create(
            "concrete-reasons-bridge",
            "  - name: ExternalBridge\n    role: bridge\n    describe: false\n    command: [./" +
                f.exe.filename().string() + "]\n");
        const fs::path scn = bridge_f.dir / "stop.yaml";
        write_text(scn, "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    stop: Engine\n");
        const Checked r = check_file(bridge_f.request_for(scn));
        CHECK(!r.passed());
        CHECK(r.outside.empty());
        CHECK(r.time_lock.locked);
        CHECK(mode_finding(r) == "scenario peer actions are not supported with real-time lock");
    }

    // 7. --detailed-can.
    {
        RunRequest req = f.request_for(stop_scn);
        req.intent.detailed_can = true;
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with detailed CAN simulation (--detailed-can)");
    }

    // 8. CAN faults in simulation.yaml.
    {
        const fs::path cfg_path = f.dir / "sim_faults.yaml";
        write_text(cfg_path,
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - { name: CAN1, kind: can }\n"
                   "faults:\n"
                   "  - { network: CAN1, participant: Engine, direction: tx, from_ms: 0, until_ms: 10 }\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, engine.json]\n"
                   "  - name: Dashboard\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, dashboard.json]\n");
        RunRequest req = f.request_for(stop_scn);
        req.host.config = process::utf8_from_path(cfg_path);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with CAN faults in simulation.yaml");
    }

    // 9. CAN faults in the scenario.
    {
        const fs::path fault_scn = f.dir / "scn_faults.yaml";
        write_text(fault_scn,
                   "vehicle_sil_scenario: 2\n"
                   "faults:\n"
                   "  - { network: CAN1, participant: Engine, direction: tx, from_ms: 0, until_ms: 10 }\n"
                   "steps:\n"
                   "  - at_ms: 20\n"
                   "    stop: Engine\n");
        const Checked r = check_file(f.request_for(fault_scn));
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with CAN faults in the scenario");
    }

    // 10. CAN faults in the run request (intent.faults).
    {
        RunRequest req = f.request_for(stop_scn);
        CanFaultConfig fault;
        fault.network = "CAN1";
        fault.participant = "Engine";
        fault.direction = CanFaultDirection::Tx;
        fault.from_ms = 0;
        fault.until_ms = 10;
        req.intent.faults.push_back(fault);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with CAN faults in the run request");
    }

    // 11. --after-scenario pause.
    {
        RunRequest req = f.request_for(stop_scn);
        req.intent.after_scenario = AfterScenario::Pause;
        const Checked r = check_file(req);
        CHECK(!r.passed());
        CHECK(mode_finding(r) == "scenario peer actions are not supported with --after-scenario pause");
    }

    // 12. Combined causes list every active reason in one scenario-peer finding.
    {
        const fs::path cfg_path = f.dir / "sim_combo.yaml";
        write_text(cfg_path,
                   "vehicle_sil_simulation: 3\n"
                   "registry_uri: silkit://127.0.0.1:18500\n"
                   "networks:\n"
                   "  - { name: CAN1, kind: can }\n"
                   "faults:\n"
                   "  - { network: CAN1, participant: Engine, direction: tx, from_ms: 0, until_ms: 10 }\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, engine.json]\n"
                   "  - name: Dashboard\n"
                   "    command: [./" + f.exe.filename().string() + ", --out-file, dashboard.json]\n");
        const fs::path fault_scn = f.dir / "scn_combo.yaml";
        write_text(fault_scn,
                   "vehicle_sil_scenario: 2\n"
                   "faults:\n"
                   "  - { network: CAN1, participant: Dashboard, direction: rx, from_ms: 0, until_ms: 10 }\n"
                   "steps:\n"
                   "  - at_ms: 20\n"
                   "    stop: Engine\n");
        RunRequest req = f.request_for(fault_scn);
        req.host.config = process::utf8_from_path(cfg_path);
        req.intent.after_scenario = AfterScenario::Pause;
        CanFaultConfig fault;
        fault.network = "CAN1";
        fault.participant = "Engine";
        fault.direction = CanFaultDirection::Rx;
        fault.from_ms = 10;
        fault.until_ms = 20;
        req.intent.faults.push_back(fault);
        const Checked r = check_file(req);
        CHECK(!r.passed());
        const auto errs = findings_with_code(r.findings, "scenario-peer", Severity::Error);
        CHECK_EQ(errs.size(), std::size_t{1});
        CHECK(errs[0].message ==
              "scenario peer actions are not supported with fixed registry_uri in simulation.yaml; "
              "CAN faults in simulation.yaml; CAN faults in the scenario; CAN faults in the run request; "
              "--after-scenario pause");
    }
}
