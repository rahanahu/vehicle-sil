// SPDX-License-Identifier: MIT
//
// Unit tests for DerivedPluginHost (libs/runner/src/derived_plugin_host.*):
// explicit authorization, C99 ABI v1 validation (version, vtbl->name exact match, mandatory
// callbacks), reverse-order partial-load rollback, slow-trigger no-reconsumption after
// non-trigger dependency stop/restart, runtime div-by-zero/NaN fail-closed, UTF-8 Japanese path
// loading, and co-located dependent library loading / missing-dependency rollback with valid UTF-8.
#include "derived_plugin_host.hpp"

#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "test_harness.hpp"

#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;
using namespace vehicle_sil::scenario;

namespace {

std::filesystem::path make_unique_temp_dir(std::string_view tag)
{
    static std::atomic<std::uint64_t> seq{0};
    const auto stamp = static_cast<std::uint64_t>(
        std::chrono::steady_clock::now().time_since_epoch().count());
    const std::string name =
        "vsil_derived_host_" + std::string(tag) + "_" + std::to_string(stamp) + "_" + std::to_string(++seq);
    const std::filesystem::path dir = std::filesystem::temp_directory_path() / process::path_from_utf8(name);
    std::filesystem::create_directories(dir);
    return dir;
}

struct TempDirGuard
{
    std::filesystem::path dir;
    ~TempDirGuard()
    {
        std::error_code ec;
        std::filesystem::remove_all(dir, ec);
    }
};

std::string to_utf8_string(const std::filesystem::path& p)
{
    const std::u8string u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

std::vector<std::string> read_lines(const std::filesystem::path& p)
{
    std::vector<std::string> out;
    std::ifstream in(p);
    std::string line;
    while (std::getline(in, line))
    {
        while (!line.empty() && (line.back() == '\r' || line.back() == '\n'))
        {
            line.pop_back();
        }
        if (!line.empty())
        {
            out.push_back(line);
        }
    }
    return out;
}

bool is_valid_utf8(std::string_view s)
{
    std::size_t i = 0;
    while (i < s.size())
    {
        const unsigned char b = static_cast<unsigned char>(s[i]);
        if (b < 0x80u)
        {
            ++i;
            continue;
        }
        const std::size_t n = json::utf8_sequence_length(s.substr(i));
        if (n == 0 || i + n > s.size())
        {
            return false;
        }
        i += n;
    }
    return true;
}

DerivedManifest parse_manifest(std::string_view text)
{
    const DerivedManifestRead r = read_derived_manifest(text, "test.derived.json");
    CHECK(r.findings.empty());
    CHECK(r.manifest.has_value());
    return *r.manifest;
}

std::string json_escape_str(std::string_view s)
{
    json::JsonWriter w(/*compact=*/true);
    w.begin_object();
    w.string("v", s);
    w.end_object();
    const std::string obj = w.take(); // {"v":"..."}
    return obj.substr(5, obj.size() - 6);
}

void test_authorization_and_abi_rejections()
{
    const std::string eff_path = VEHICLE_SIL_TEST_DERIVED_EFF;
    const std::string bad_abi_path = VEHICLE_SIL_TEST_DERIVED_BAD_ABI;
    const std::string no_reset_path = VEHICLE_SIL_TEST_DERIVED_NO_RESET;

    const DerivedManifest m = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [{
        "id": "eff_1",
        "plugin": "eff_monitor",
        "participant": "Derived",
        "step_ms": 1,
        "trigger": "SlowEcu.v",
        "inputs": ["SlowEcu.v", "FastEcu.v"],
        "outputs": ["ratio", "consec"]
      }]
    })");

    // 1. Missing authorization -> derived-unpermitted.
    {
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(!host.load(m, {}, err));
        CHECK(err.code == "derived-unpermitted");
    }

    // 2. Relative path -> derived-unpermitted.
    {
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(!host.load(m, {AllowedDerivedPlugin{"eff_monitor", "relative/libeff.so"}}, err));
        CHECK(err.code == "derived-unpermitted");
    }

    // 3. Wrong ABI version -> derived-abi-invalid.
    {
        const DerivedManifest m_bad = parse_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "bad_abi", "participant": "Derived", "step_ms": 1,
            "trigger": "SlowEcu.v", "inputs": ["SlowEcu.v"], "outputs": ["x"]
          }]
        })");
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(!host.load(m_bad, {AllowedDerivedPlugin{"bad_abi", bad_abi_path}}, err));
        CHECK(err.code == "derived-abi-invalid");
    }

    // 4. vtbl->name mismatch -> derived-abi-invalid.
    {
        const DerivedManifest m_mismatch = parse_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "wrong_declared_name", "participant": "Derived", "step_ms": 1,
            "trigger": "SlowEcu.v", "inputs": ["SlowEcu.v", "FastEcu.v"], "outputs": ["ratio", "consec"]
          }]
        })");
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(!host.load(m_mismatch, {AllowedDerivedPlugin{"wrong_declared_name", eff_path}}, err));
        CHECK(err.code == "derived-abi-invalid");
        CHECK(err.message.find("does not match declared plugin name") != std::string::npos);
    }

    // 5. Missing reset() callback -> derived-abi-invalid.
    {
        const DerivedManifest m_nr = parse_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "no_reset", "participant": "Derived", "step_ms": 1,
            "trigger": "SlowEcu.v", "inputs": ["SlowEcu.v"], "outputs": ["x"]
          }]
        })");
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(!host.load(m_nr, {AllowedDerivedPlugin{"no_reset", no_reset_path}}, err));
        CHECK(err.code == "derived-abi-invalid");
    }
}

void test_partial_load_rollback_and_reverse_destroy()
{
    TempDirGuard tmp{make_unique_temp_dir("rollback")};
    const std::filesystem::path tracker = tmp.dir / "tracker.log";
    const std::string eff_path = VEHICLE_SIL_TEST_DERIVED_EFF;
    const std::string missing_path = to_utf8_string(tmp.dir / "does_not_exist_plugin.so");

    const std::string m_text = R"({
      "vehicle_sil_derived": 1,
      "plugins": [
        {
          "id": "first_ok",
          "plugin": "eff_monitor",
          "participant": "Derived",
          "step_ms": 1,
          "trigger": "SlowEcu.v",
          "inputs": ["SlowEcu.v", "FastEcu.v"],
          "outputs": ["ratio", "consec"],
          "config": {"tracker_file": )" +
                               json_escape_str(to_utf8_string(tracker)) + R"(}
        },
        {
          "id": "second_missing",
          "plugin": "missing_plugin",
          "participant": "Derived",
          "step_ms": 1,
          "trigger": "SlowEcu.v",
          "inputs": ["SlowEcu.v"],
          "outputs": ["other"]
        }
      ]
    })";
    const DerivedManifest m = parse_manifest(m_text);

    DerivedPluginHost host;
    DerivedPluginLoadError err;
    CHECK(!host.load(m,
                     {AllowedDerivedPlugin{"eff_monitor", eff_path},
                      AllowedDerivedPlugin{"missing_plugin", missing_path}},
                     err));
    CHECK(err.code == "derived-load-failed");
    CHECK(is_valid_utf8(err.message));
    const std::vector<std::string> expected_rb{"CREATE", "DESTROY"};
    CHECK(read_lines(tracker) == expected_rb);
}

void test_slow_trigger_no_reconsumption_and_error_fail_closed()
{
    const std::string eff_path = VEHICLE_SIL_TEST_DERIVED_EFF;
    const DerivedManifest m = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [{
        "id": "eff_rev",
        "plugin": "eff_monitor",
        "participant": "Derived",
        "step_ms": 1000,
        "trigger": "SlowEcu.v",
        "inputs": ["SlowEcu.v", "FastEcu.v"],
        "outputs": ["ratio", "consec", "resets"],
        "config": {"ratio_min": 0.4, "ratio_max": 0.6}
      }]
    })");

    DerivedPluginHost host;
    DerivedPluginLoadError err;
    CHECK(host.load(m, {AllowedDerivedPlugin{"eff_monitor", eff_path}}, err));

    const auto make_in = [](std::string name, std::optional<double> val, std::optional<std::int64_t> ns,
                            std::uint64_t seq, std::uint64_t gen, bool connected, bool stopped) {
        DerivedInputSample s;
        s.name = std::move(name);
        s.value = val;
        s.sample_ns = ns;
        s.seq = seq;
        s.gen = gen;
        s.flags = static_cast<std::uint8_t>((connected ? 1u : 0u) | (stopped ? 2u : 0u) |
                                            (val.has_value() ? 4u : 0u));
        return s;
    };

    std::vector<DerivedOutputValue> outs;

    // 1. t=0ms: SlowEcu(gen=1,seq=1,val=9.0) + FastEcu(gen=1,seq=1,val=10.0) -> ratio=0.9 -> consec=1.
    auto res = host.evaluate(0, 1'000'000,
                             {make_in("SlowEcu.v", 9.0, 0, 1, 1, true, false),
                              make_in("FastEcu.v", 10.0, 0, 1, 1, true, false)},
                             outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[1].state == DerivedOutputState::NewSample);
    CHECK(outs[1].value == 1.0);
    CHECK(outs[2].value == 0.0); // resets == 0

    // 2. t=5ms: FastEcu updates (gen=1,seq=2) while SlowEcu still (gen=1,seq=1,t=0) -> Held (no double step!).
    res = host.evaluate(5'000'000, 10'000'000,
                        {make_in("SlowEcu.v", 9.0, 0, 1, 1, true, false),
                         make_in("FastEcu.v", 10.0, 5'000'000, 2, 1, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[1].state == DerivedOutputState::Held);

    // 3. t=20ms: FastEcu stops -> host calls reset() once and emits Invalid.
    res = host.evaluate(20'000'000, 25'000'000,
                        {make_in("SlowEcu.v", 9.0, 0, 1, 1, true, false),
                         make_in("FastEcu.v", std::nullopt, std::nullopt, 0, 1, false, true)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[1].state == DerivedOutputState::Invalid);

    // 3b. t=100ms: SlowEcu advances DURING FastEcu's outage -> still Invalid, and mid-outage
    //     trigger (seq=2, t=100ms) is marked passed so FastEcu restarting at t=170ms cannot
    //     retroactively fire on the mid-outage trigger!
    res = host.evaluate(100'000'000, 105'000'000,
                        {make_in("SlowEcu.v", 9.0, 100'000'000, 2, 1, true, false),
                         make_in("FastEcu.v", std::nullopt, std::nullopt, 0, 1, false, true)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[1].state == DerivedOutputState::Invalid);

    // 4. t=170ms: FastEcu restarts (gen=2,seq=1) while SlowEcu STILL holds mid-outage (gen=1,seq=2,t=100ms)!
    //    Invariant: MUST NOT retroactively consume SlowEcu(t=100ms), MUST remain Invalid!
    res = host.evaluate(170'000'000, 175'000'000,
                        {make_in("SlowEcu.v", 9.0, 100'000'000, 2, 1, true, false),
                         make_in("FastEcu.v", 10.0, 170'000'000, 1, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[0].state == DerivedOutputState::Invalid);
    CHECK(outs[1].state == DerivedOutputState::Invalid);

    // 5. t=1000ms: SlowEcu emits genuinely NEW sample (gen=1,seq=3,t=1000ms) -> step() runs with reset history!
    res = host.evaluate(1'000'000'000, 1'005'000'000,
                        {make_in("SlowEcu.v", 9.0, 1'000'000'000, 3, 1, true, false),
                         make_in("FastEcu.v", 10.0, 995'000'000, 160, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs.size() == 3);
    CHECK(outs[1].state == DerivedOutputState::NewSample);
    CHECK(outs[1].value == 1.0); // started fresh at 1 (not 2!)
    CHECK(outs[2].value == 1.0); // reset() was invoked exactly once

    // 6. t=2000ms: div-by-zero (FastEcu.v == 0.0) fails closed with derived-error.
    res = host.evaluate(2'000'000'000, 2'005'000'000,
                        {make_in("SlowEcu.v", 9.0, 2'000'000'000, 3, 1, true, false),
                         make_in("FastEcu.v", 0.0, 1'995'000'000, 360, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Error);
    CHECK(res.code == "derived-error");
    CHECK(res.reason == "derived-div-by-zero");

    // 7. Non-finite output (NaN) fails closed.
    const DerivedManifest m_nan = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [{
        "id": "eff_nan",
        "plugin": "eff_monitor",
        "participant": "Derived",
        "step_ms": 1,
        "trigger": "SlowEcu.v",
        "inputs": ["SlowEcu.v", "FastEcu.v"],
        "outputs": ["ratio", "consec"],
        "config": {"emit_nan": 1}
      }]
    })");
    DerivedPluginHost nan_host;
    CHECK(nan_host.load(m_nan, {AllowedDerivedPlugin{"eff_monitor", eff_path}}, err));
    res = nan_host.evaluate(0, 1'000'000,
                            {make_in("SlowEcu.v", 5.0, 0, 1, 1, true, false),
                             make_in("FastEcu.v", 10.0, 0, 1, 1, true, false)},
                            outs);
    CHECK(res.status == DerivedEvalStatus::Error);
    CHECK(res.code == "derived-error");
    CHECK(res.reason.find("non-finite") != std::string::npos);
}

void test_utf8_japanese_path_and_colocated_dependency()
{
    TempDirGuard tmp{make_unique_temp_dir("u8")};
    const std::filesystem::path jp_dir = tmp.dir / process::path_from_utf8("テスト_派生プラグイン");
    std::filesystem::create_directories(jp_dir);

    const std::filesystem::path src_consumer = process::path_from_utf8(VEHICLE_SIL_TEST_DERIVED_DEP_CONSUMER);
    const std::filesystem::path src_helper = process::path_from_utf8(VEHICLE_SIL_TEST_DERIVED_DEP_HELPER);
    const std::filesystem::path dst_consumer = jp_dir / src_consumer.filename();
    const std::filesystem::path dst_helper = jp_dir / src_helper.filename();
    std::filesystem::copy_file(src_consumer, dst_consumer, std::filesystem::copy_options::overwrite_existing);
    std::filesystem::copy_file(src_helper, dst_helper, std::filesystem::copy_options::overwrite_existing);

    const DerivedManifest m = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [{
        "id": "dep_ok",
        "plugin": "dep_consumer",
        "participant": "Derived",
        "step_ms": 1,
        "trigger": "Ecu.x",
        "inputs": ["Ecu.x"],
        "outputs": ["scaled"]
      }]
    })");

    // 1. Co-located dependency under Japanese UTF-8 directory loads and computes 3 * x.
    {
        DerivedPluginHost host;
        DerivedPluginLoadError err;
        CHECK(host.load(m, {AllowedDerivedPlugin{"dep_consumer", to_utf8_string(dst_consumer)}}, err));
        std::vector<DerivedOutputValue> outs;
        DerivedInputSample s;
        s.name = "Ecu.x";
        s.value = 7.0;
        s.sample_ns = 0;
        s.seq = 1;
        s.gen = 1;
        s.flags = VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_VALID;
        const auto res = host.evaluate(0, 1'000'000, {s}, outs);
        CHECK(res.status == DerivedEvalStatus::Ok);
        CHECK(outs.size() == 1);
        CHECK(outs[0].state == DerivedOutputState::NewSample);
        CHECK(outs[0].value == 21.0);
    }

    // 2. Missing co-located dependency fails cleanly with valid UTF-8 diagnostic and rolls back prior plugin.
    const std::filesystem::path jp_missing = tmp.dir / process::path_from_utf8("欠落依存_テスト");
    std::filesystem::create_directories(jp_missing);
    const std::filesystem::path dst_alone = jp_missing / src_consumer.filename();
    std::filesystem::copy_file(src_consumer, dst_alone, std::filesystem::copy_options::overwrite_existing);

    const std::filesystem::path tracker = tmp.dir / "dep_rollback.log";
    const DerivedManifest m_rb = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [
        {
          "id": "first_ok",
          "plugin": "eff_monitor",
          "participant": "Derived",
          "step_ms": 1,
          "trigger": "Ecu.x",
          "inputs": ["Ecu.x", "Ecu.y"],
          "outputs": ["r", "c"],
          "config": {"tracker_file": )" +
                                                json_escape_str(to_utf8_string(tracker)) + R"(}
        },
        {
          "id": "second_missing_dep",
          "plugin": "dep_consumer",
          "participant": "Derived",
          "step_ms": 1,
          "trigger": "Ecu.x",
          "inputs": ["Ecu.x"],
          "outputs": ["scaled"]
        }
      ]
    })");

    DerivedPluginHost host;
    DerivedPluginLoadError err;
    CHECK(!host.load(m_rb,
                     {AllowedDerivedPlugin{"eff_monitor", VEHICLE_SIL_TEST_DERIVED_EFF},
                      AllowedDerivedPlugin{"dep_consumer", to_utf8_string(dst_alone)}},
                     err));
    CHECK(err.code == "derived-load-failed");
    CHECK(is_valid_utf8(err.message));
    const std::vector<std::string> expected_rb{"CREATE", "DESTROY"};
    CHECK(read_lines(tracker) == expected_rb);
}

void test_source_scoping_and_monotonic_trigger()
{
    const std::string eff_path = VEHICLE_SIL_TEST_DERIVED_EFF;
    const DerivedManifest m = parse_manifest(R"({
      "vehicle_sil_derived": 1,
      "plugins": [
        {
          "id": "dep_engine",
          "plugin": "eff_monitor",
          "participant": "DerivedA",
          "step_ms": 10,
          "trigger": "Engine.v",
          "inputs": ["Engine.v", "Dashboard.v"],
          "outputs": ["ratio", "consec", "resets"],
          "config": {"ratio_min": 0.4, "ratio_max": 0.6}
        },
        {
          "id": "dep_dash_only",
          "plugin": "eff_monitor",
          "participant": "DerivedB",
          "step_ms": 5,
          "trigger": "Dashboard.v",
          "inputs": ["Dashboard.v", "Dashboard.w"],
          "outputs": ["ratio", "consec", "resets"],
          "config": {"ratio_min": 0.4, "ratio_max": 0.6}
        }
      ]
    })");

    DerivedPluginHost host;
    DerivedPluginLoadError err;
    CHECK(host.load(m, {AllowedDerivedPlugin{"eff_monitor", eff_path}}, err));

    const std::vector<std::string> eng_deps = host.derived_participants_for_source("Engine");
    CHECK(eng_deps == std::vector<std::string>{"DerivedA"});
    const std::vector<std::string> dash_deps = host.derived_participants_for_source("Dashboard");
    CHECK(dash_deps == (std::vector<std::string>{"DerivedA", "DerivedB"}));

    const auto make_in = [](std::string name, std::optional<double> val, std::optional<std::int64_t> ns,
                            std::uint64_t seq, std::uint64_t gen, bool connected, bool stopped) {
        DerivedInputSample s;
        s.name = std::move(name);
        s.value = val;
        s.sample_ns = ns;
        s.seq = seq;
        s.gen = gen;
        s.flags = static_cast<std::uint8_t>((connected ? 1u : 0u) | (stopped ? 2u : 0u) |
                                            (val.has_value() ? 4u : 0u));
        return s;
    };

    std::vector<DerivedOutputValue> outs;
    // Both healthy at 35 ms -> DerivedA and DerivedB step once.
    auto res = host.evaluate(35'000'000, 40'000'000,
                             {make_in("Engine.v", 9.0, 30'000'000, 1, 1, true, false),
                              make_in("Dashboard.v", 10.0, 35'000'000, 8, 1, true, false),
                              make_in("Dashboard.w", 10.0, 35'000'000, 8, 1, true, false)},
                             outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK_EQ(outs.size(), std::size_t{6});

    // At 40 ms: Engine stops and Dashboard advances to 40 ms (seq 9) -> DerivedA resets, DerivedB steps to consec=2.
    res = host.evaluate(40'000'000, 40'000'000,
                        {make_in("Engine.v", std::nullopt, std::nullopt, 0, 1, false, true),
                         make_in("Dashboard.v", 10.0, 40'000'000, 9, 1, true, false),
                         make_in("Dashboard.w", 10.0, 40'000'000, 9, 1, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[0].participant == "DerivedA");
    CHECK(outs[0].state == DerivedOutputState::Invalid);
    CHECK(outs[3].participant == "DerivedB");
    CHECK(outs[4].state == DerivedOutputState::NewSample);
    CHECK(outs[4].value == 2.0);

    // Scoped evaluate_for_source("Engine", ...) passes Engine gen 2 @ 30 ms and Dashboard < P @ 35 ms:
    // MUST evaluate ONLY DerivedA (skipping DerivedB completely so DerivedB does not re-fire backwards!).
    res = host.evaluate_for_source("Engine", 30'000'000, 40'000'000,
                                   {make_in("Engine.v", 9.0, 30'000'000, 1, 2, true, false),
                                    make_in("Dashboard.v", 10.0, 35'000'000, 8, 1, true, false),
                                    make_in("Dashboard.w", 10.0, 35'000'000, 8, 1, true, false)},
                                   outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK_EQ(outs.size(), std::size_t{3});
    CHECK(outs[0].participant == "DerivedA");
    CHECK(outs[0].state == DerivedOutputState::NewSample);
    CHECK(outs[1].value == 1.0); // DerivedA reset cleanly and stepped on Engine gen 2

    // Even a direct evaluate() passing an older same-gen Dashboard trigger (35 ms < 40 ms) MUST NOT
    // re-fire DerivedB backwards in time or regress its trigger watermark.
    res = host.evaluate(35'000'000, 40'000'000,
                        {make_in("Engine.v", 9.0, 30'000'000, 1, 2, true, false),
                         make_in("Dashboard.v", 10.0, 35'000'000, 8, 1, true, false),
                         make_in("Dashboard.w", 10.0, 35'000'000, 8, 1, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK_EQ(outs.size(), std::size_t{6});
    CHECK(outs[3].participant == "DerivedB");
    CHECK(outs[3].state == DerivedOutputState::Held);
    CHECK(outs[4].state == DerivedOutputState::Held);

    // Generation regression: advance Dashboard to gen=2 @ 40 ms (seq=1), then feed stale gen=1 @ 35 ms (seq=8).
    // MUST stay Held (never re-trigger or regress last_trigger_key back to gen=1).
    res = host.evaluate(40'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 40'000'000, 1, 2, true, false),
                         make_in("Dashboard.w", 10.0, 40'000'000, 1, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[3].state == DerivedOutputState::NewSample);

    res = host.evaluate(35'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 35'000'000, 8, 1, true, false),
                         make_in("Dashboard.w", 10.0, 35'000'000, 8, 1, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[3].participant == "DerivedB");
    CHECK(outs[3].state == DerivedOutputState::Held);

    // Same-timestamp sequence regression: advance to (gen=2, 40 ms, seq=2), then feed (gen=2, 40 ms, seq=1).
    // MUST stay Held and MUST NOT regress last_trigger_key (repeating seq=2 afterwards also stays Held).
    res = host.evaluate(40'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.w", 10.0, 40'000'000, 2, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[3].state == DerivedOutputState::NewSample);

    res = host.evaluate(40'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 40'000'000, 1, 2, true, false),
                         make_in("Dashboard.w", 10.0, 40'000'000, 1, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[3].state == DerivedOutputState::Held);

    res = host.evaluate(40'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.w", 10.0, 40'000'000, 2, 2, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[3].state == DerivedOutputState::Held);

    // Unhealthy watermark regression: while DerivedA is unhealthy (Dashboard stopped) with Engine trigger at
    // (gen=2, 40 ms, seq=2), an older (gen=1, 35 ms, seq=8) unhealthy call MUST NOT regress the watermark.
    res = host.evaluate(40'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", std::nullopt, std::nullopt, 0, 2, false, true),
                         make_in("Dashboard.w", std::nullopt, std::nullopt, 0, 2, false, true)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[0].state == DerivedOutputState::Invalid);

    res = host.evaluate(35'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 35'000'000, 8, 1, true, false),
                         make_in("Dashboard.v", std::nullopt, std::nullopt, 0, 2, false, true),
                         make_in("Dashboard.w", std::nullopt, std::nullopt, 0, 2, false, true)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[0].state == DerivedOutputState::Invalid);

    // Recovering Dashboard with Engine still at (gen=2, 40 ms, seq=2) MUST stay Invalid (no retroactive fire!).
    res = host.evaluate(45'000'000, 45'000'000,
                        {make_in("Engine.v", 9.0, 40'000'000, 2, 2, true, false),
                         make_in("Dashboard.v", 10.0, 45'000'000, 1, 3, true, false),
                         make_in("Dashboard.w", 10.0, 45'000'000, 1, 3, true, false)},
                        outs);
    CHECK(res.status == DerivedEvalStatus::Ok);
    CHECK(outs[0].state == DerivedOutputState::Invalid);
}

} // namespace

TEST_CASE(derived_plugin_host_authorization_and_abi_rejections)
{
    test_authorization_and_abi_rejections();
}
TEST_CASE(derived_plugin_host_partial_load_rollback) { test_partial_load_rollback_and_reverse_destroy(); }
TEST_CASE(derived_plugin_host_slow_trigger_no_reconsumption_and_errors)
{
    test_slow_trigger_no_reconsumption_and_error_fail_closed();
}
TEST_CASE(derived_plugin_host_utf8_japanese_path_and_colocated_dep)
{
    test_utf8_japanese_path_and_colocated_dependency();
}
TEST_CASE(derived_plugin_host_source_scoping_and_monotonic_trigger)
{
    test_source_scoping_and_monotonic_trigger();
}
