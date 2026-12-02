// SPDX-License-Identifier: MIT
//
// Selective wire-time [from, until) communication fault injection tests for
// vehicle_sil::can::CanBusSimulator and vehicle_sil_can_bus_simulator.
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/core/bind_host.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/child_process.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/capi/NetworkSimulator.h>
#include <silkit/experimental/netsim/all.hpp>
#include <silkit/experimental/participant/ParticipantExtensions.hpp>
#include <silkit/services/can/all.hpp>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
namespace orch = SilKit::Services::Orchestration;
namespace sk = SilKit::Services::Can;
namespace ns = SilKit::Experimental::NetworkSimulation;

using vehicle_sil::bind_host;
using vehicle_sil::ParticipantRuntime;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::SimulationController;
using vehicle_sil::SimulationControllerOptions;
using vehicle_sil::to_ns;
using vehicle_sil::VirtualTimeOptions;
using vehicle_sil::can::CanBusSimulator;
using vehicle_sil::can::CanBusSimulatorOptions;
using vehicle_sil::can::CanFaultDirection;
using vehicle_sil::can::CanFaultRule;
using vehicle_sil::can::Frame;
using vehicle_sil::can::Host;
using vehicle_sil::can::IdFormat;
using vehicle_sil::can::RawChannel;
using vehicle_sil::can::RawSendStatus;
using vehicle_sil::can::SilKitCanPort;
using vehicle_sil::can::SilKitCanPortOptions;
using vehicle_sil::can::TimedFrame;
using vehicle_sil::can::TransmitEvent;
using vehicle_sil::unit::coordinated_options;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::start_together;
using vehicle_sil::unit::throws_with;

namespace {

SimTime at(SimDuration t)
{
    return SimTime{} + t;
}

Frame make_seq_frame(std::uint32_t baseId, std::uint8_t seq, std::uint8_t tag = 0, std::uint8_t length = 8)
{
    Frame f{};
    f.id = baseId + seq;
    f.format = IdFormat::Extended;
    f.length = length;
    f.data[0] = seq;
    f.data[1] = tag;
    return f;
}

std::filesystem::path fault_scratch_dir()
{
    const auto dir = std::filesystem::temp_directory_path() / "vehicle_sil_can_netsim_fault_tests";
    std::filesystem::create_directories(dir);
    return dir;
}

void SilKitCALL noop_metadata_callback(void*, const char*, const char*, const char*) {}

struct StraddleCaseResult
{
    std::vector<std::pair<int, std::int64_t>> dash_rx;
    std::vector<std::pair<int, std::int64_t>> tap_rx;
    std::vector<TransmitEvent> tx_events;
    vehicle_sil::can::CanBusSimulatorStatistics sim_stats{};
    std::size_t port_outstanding = 0;
    std::size_t raw_outstanding = 0;
    std::uint64_t port_uncorrelated = 0;
};

StraddleCaseResult run_straddle_case(const CanFaultRule& rule)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 350ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine", "Dashboard", "Tap"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    simOpts.faults.push_back(rule);

    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts);
    nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    StraddleCaseResult out;
    engRaw.on_transmit([&](const TransmitEvent& e) { out.tx_events.push_back(e); });
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        if (now == at(290ms))
        {
            for (std::uint8_t seq = 0; seq < 25; ++seq)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF1000u, seq), seq) == RawSendStatus::Ok);
            }
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort dashPort(*dashCan, po);
    Host dashHost;
    RawChannel dashRaw;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        out.dash_rx.emplace_back(static_cast<int>(tf.frame.id - 0x18FF1000u), to_ns(tf.time));
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    std::mutex tapMu;
    tapCan->AddFrameHandler(
        [&](sk::ICanController*, const sk::CanFrameEvent& e) {
            const std::lock_guard lk(tapMu);
            out.tap_rx.emplace_back(static_cast<int>(e.frame.canId - 0x18FF1000u), e.timestamp.count());
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    tapRt.add_communication_ready_handler([tapCan] { tapCan->Start(); });
    tapRt.set_step_handler([](SimTime, SimDuration) {});

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &dashRt, &tapRt};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    out.port_outstanding = engPort.statistics().outstanding + dashPort.statistics().outstanding;
    out.raw_outstanding = engRaw.statistics().outstanding + dashRaw.statistics().outstanding;
    out.port_uncorrelated = engPort.statistics().tx_uncorrelated + dashPort.statistics().tx_uncorrelated;
    out.sim_stats = sim.statistics("CAN1");

    engPort.close();
    dashPort.close();
    CHECK(!engHost.failed());
    CHECK(!dashHost.failed());
    return out;
}

} // namespace

TEST_CASE(controller_metadata_api_rejects_null_and_clears_output_on_miss)
{
    SilKit_Bool found = SilKit_True;
    auto* fakeSim = reinterpret_cast<SilKit_Experimental_NetworkSimulator*>(0x1);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 nullptr, 1, &found, nullptr, &noop_metadata_callback),
             SilKit_ReturnCode_BADPARAMETER);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 fakeSim, 1, nullptr, nullptr, &noop_metadata_callback),
             SilKit_ReturnCode_BADPARAMETER);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 fakeSim, 1, &found, nullptr, nullptr),
             SilKit_ReturnCode_BADPARAMETER);

    InProcessRegistry reg;
    auto cfg = SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(reg.uri));
    auto part = SilKit::CreateParticipant(cfg, "MetaProbe", reg.uri);
    auto* netSim = SilKit::Experimental::Participant::CreateNetworkSimulator(part.get());

    ns::ControllerMetadata dirty{"stale_participant", "stale_controller", "stale_network"};
    CHECK(!netSim->GetControllerMetadata(0, dirty));
    CHECK(dirty.participantName.empty());
    CHECK(dirty.controllerName.empty());
    CHECK(dirty.networkName.empty());

    dirty = {"stale_participant", "stale_controller", "stale_network"};
    CHECK(!netSim->GetControllerMetadata(999'999, dirty));
    CHECK(dirty.participantName.empty());
    CHECK(dirty.controllerName.empty());
    CHECK(dirty.networkName.empty());
}

TEST_CASE(fault_rule_validation_rejects_invalid_rules_in_constructor_and_cli)
{
    // Static validation before participant creation.
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"", "Engine", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "network must not be empty"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "participant must not be empty"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"TYPO_CAN", "Engine", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "unknown network 'TYPO_CAN'"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(-1ms), at(100ms), true}});
        },
        "0 <= from < until"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(100ms), true}});
        },
        "0 <= from < until"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(200ms), at(100ms), true}});
        },
        "0 <= from < until"));

    // Constructor also enforces the rules directly.
    InProcessRegistry reg;
    auto cfg = SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(reg.uri));
    auto part = SilKit::CreateParticipant(cfg, "CtorValidation", reg.uri);
    CanBusSimulatorOptions badOpts;
    badOpts.faults.push_back({"CAN1", "", "CAN1", CanFaultDirection::Both, at(0ms), at(100ms), true});
    CHECK(throws_with<std::invalid_argument>(
        [&] { CanBusSimulator sim(*part, {"CAN1"}, badOpts); }, "participant must not be empty"));

    // Standalone CLI --help and invalid --fault rejection.
    vehicle_sil::process::CaptureOptions capOpts;
    capOpts.timeout = scaled_timeout(15s);

    const auto helpRun = vehicle_sil::process::run_captured(VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--help"}, capOpts);
    CHECK(helpRun.exit_code && *helpRun.exit_code == 0);
    CHECK(helpRun.standard_output.find("--fault") != std::string::npos);
    CHECK(helpRun.standard_output.find("<network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>") !=
          std::string::npos);

    const auto configPath = fault_scratch_dir() / "netsim-cli-val.yaml";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";
    const std::string cfgArg = vehicle_sil::process::utf8_from_path(configPath);

    const std::vector<std::string> usageErrorSpecs{
        "",
        "::both:0:100",
        "CAN1::tx:0:100",
        "CAN1:/CAN1_Primary:tx:0:100",
        "CAN1:DualCtrlPeer/:tx:0:100",
        "CAN1:DualCtrlPeer:CAN1_Primary:tx:0:100",
        "CAN1:Engine:bad_dir:0:100",
        "CAN1:Engine:tx:-5:100",
        "CAN1:Engine:tx:100:100",
        "CAN1:Engine:tx:200:100",
    };
    for (const auto& spec : usageErrorSpecs)
    {
        const auto res =
            vehicle_sil::process::run_captured(VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--fault", spec, cfgArg}, capOpts);
        CHECK(res.exit_code && *res.exit_code == 4);
    }

    // Unknown network fails setup (exit 3) before attempting registry connection.
    const auto unknownNet = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--fault", "TYPO_CAN:Engine:tx:0:100", cfgArg}, capOpts);
    CHECK(unknownNet.exit_code && *unknownNet.exit_code == 3);
    CHECK(unknownNet.standard_output.find("TYPO_CAN") != std::string::npos);
}

TEST_CASE(option_a_straddling_frame_preserves_fifo_order_zero_tap_leak_and_tx_rx_symmetry)
{
    // 25 extended 8-byte frames at 500 kbit/s (262 us each) sent at t = 290 ms with step_sim = 5 ms:
    // frames 0..18 finish in 295.262 .. 299.978 ms (< 300 ms); frame 19 starts at 299.978 ms and
    // would finish at 300.240 ms (straddling T1 = 300 ms); frames 20..24 remain queued at 300 ms.
    const auto txCut =
        run_straddle_case({"CAN1", "Engine", "", CanFaultDirection::Tx, at(300ms), at(900ms), true});
    const auto rxCut =
        run_straddle_case({"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(300ms), at(900ms), true});
    const auto bothCut =
        run_straddle_case({"CAN1", "Engine", "", CanFaultDirection::Both, at(300ms), at(900ms), true});

    // Exact boundary symmetry across TX, RX, and Both: Dashboard receives seq 0..18 (19 frames).
    CHECK_EQ(txCut.dash_rx.size(), 19u);
    CHECK(txCut.dash_rx == rxCut.dash_rx);
    CHECK(txCut.dash_rx == bothCut.dash_rx);
    CHECK_EQ(txCut.dash_rx.back().first, 18);
    CHECK_EQ(txCut.dash_rx.back().second, 299'978'000LL);

    // Zero tap frames inside [300, 900) ms under TX and Both cuts; all 25 visible on RX cut (preserve_tap = true).
    const auto count_in_window = [](const std::vector<std::pair<int, std::int64_t>>& frames) {
        return std::count_if(frames.begin(), frames.end(), [](const auto& p) {
            return p.second >= 300'000'000LL && p.second < 900'000'000LL;
        });
    };
    CHECK_EQ(txCut.tap_rx.size(), 19u);
    CHECK_EQ(count_in_window(txCut.tap_rx), 0);
    CHECK_EQ(bothCut.tap_rx.size(), 19u);
    CHECK_EQ(count_in_window(bothCut.tap_rx), 0);
    CHECK_EQ(rxCut.tap_rx.size(), 25u);
    CHECK_EQ(count_in_window(rxCut.tap_rx), 6);

    // Strict FIFO TransmitEvent order: seq 0..18 Completed (< 300 ms), seq 19..24 Failed (== 300 ms).
    for (const auto* res : {&txCut, &bothCut})
    {
        CHECK_EQ(res->tx_events.size(), 25u);
        for (std::size_t i = 0; i < res->tx_events.size(); ++i)
        {
            CHECK_EQ(res->tx_events[i].token, i);
            if (i < 19)
            {
                CHECK(res->tx_events[i].kind == TransmitEvent::Kind::Completed);
                CHECK(res->tx_events[i].time < at(300ms));
            }
            else
            {
                CHECK(res->tx_events[i].kind == TransmitEvent::Kind::Failed);
                CHECK(res->tx_events[i].time == at(300ms));
            }
            if (i > 0)
            {
                CHECK(res->tx_events[i - 1].time <= res->tx_events[i].time);
            }
        }
        CHECK_EQ(res->sim_stats.transmissions, 19u);
        CHECK_EQ(res->sim_stats.fault_tx_canceled, 6u);
        CHECK_EQ(res->port_outstanding, 0u);
        CHECK_EQ(res->raw_outstanding, 0u);
        CHECK_EQ(res->port_uncorrelated, 0u);
    }
    CHECK_EQ(rxCut.sim_stats.transmissions, 25u);
    CHECK_EQ(rxCut.sim_stats.fault_tx_canceled, 0u);
    CHECK_EQ(rxCut.sim_stats.fault_rx_suppressed, 6u);
    CHECK_EQ(rxCut.port_outstanding, 0u);
    CHECK_EQ(rxCut.raw_outstanding, 0u);
}

TEST_CASE(cross_step_slow_bus_straddle_and_mid_step_split_keep_strict_fifo_order)
{
    // Part A: 50 kbit/s (2.620 ms per 8-byte extended frame) with 1 ms steps and T1 = 100 ms.
    // Engine sends seq 0, 1, 2 at 98 ms and seq 3 at 99 ms:
    // - At step 99 ms, seq 0 starts at 99.000 ms (straddling 100 ms -> canceled at 100 ms) while
    //   seq 1, 2 stay queued in CanBusModel.
    // - At step 100 ms, seq 1, 2 (in CanBusModel) must be canceled BEFORE seq 3 (in StepInbox).
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 115ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine", "Tap"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 50'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(200ms), true});

        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts);
        nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPortOptions po;
        po.bitrate = 50'000;
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(98ms))
            {
                for (std::uint8_t seq = 0; seq < 3; ++seq)
                {
                    CHECK(engRaw.send(make_seq_frame(0x18FF2000u, seq), seq) == RawSendStatus::Ok);
                }
            }
            else if (now == at(99ms))
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF2000u, 3), 3) == RawSendStatus::Ok);
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
        std::atomic<int> tapCount{0};
        tapCan->AddFrameHandler([&](sk::ICanController*, const sk::CanFrameEvent&) { tapCount.fetch_add(1); },
                                static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        tapRt.add_communication_ready_handler([tapCan] { tapCan->Start(); });
        tapRt.set_step_handler([](SimTime, SimDuration) {});

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &tapRt};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        engPort.close();
        CHECK(!engHost.failed());

        CHECK_EQ(tapCount.load(), 0);
        CHECK_EQ(events.size(), 4u);
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK(events[i].kind == TransmitEvent::Kind::Failed);
            CHECK_EQ(events[i].token, i);
            CHECK(events[i].time == at(100ms));
        }
        CHECK_EQ(sim.statistics("CAN1").transmissions, 0u);
        CHECK_EQ(sim.statistics("CAN1").fault_tx_canceled, 4u);
        CHECK_EQ(engPort.statistics().outstanding, 0u);
        CHECK_EQ(engRaw.statistics().outstanding, 0u);
    }

    // Part B: Mid-step split at T1 = 102 ms inside step_sim = 10 ms ([100, 110) ms) with 32-frame burst at 90 ms.
    // Frames 0..6 finish at <= 101.834 ms; frame 7 (101.834 .. 102.096 ms) straddles 102 ms; frames 8..31 queued.
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 130ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine", "Tap"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 500'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(102ms), at(200ms), true});

        std::mutex warnMu;
        std::vector<std::string> warnings;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts, [&](CanBusSimulator::LogLevel lvl, std::string_view msg) {
            if (lvl == CanBusSimulator::LogLevel::Warning)
            {
                const std::lock_guard lk(warnMu);
                warnings.emplace_back(msg);
            }
        });
        nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPortOptions po;
        po.bitrate = 500'000;
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(90ms))
            {
                for (std::uint8_t seq = 0; seq < 32; ++seq)
                {
                    CHECK(engRaw.send(make_seq_frame(0x18FF3000u, seq), seq) == RawSendStatus::Ok);
                }
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
        std::mutex tapMu;
        std::vector<std::int64_t> tapTimes;
        tapCan->AddFrameHandler(
            [&](sk::ICanController*, const sk::CanFrameEvent& e) {
                const std::lock_guard lk(tapMu);
                tapTimes.push_back(e.timestamp.count());
            },
            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        tapRt.add_communication_ready_handler([tapCan] { tapCan->Start(); });
        tapRt.set_step_handler([](SimTime, SimDuration) {});

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &tapRt};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        engPort.close();
        CHECK(!engHost.failed());

        CHECK_EQ(tapTimes.size(), 7u);
        for (const auto ts : tapTimes)
        {
            CHECK(ts < 102'000'000LL);
        }
        CHECK_EQ(events.size(), 32u);
        for (std::size_t i = 0; i < 32; ++i)
        {
            CHECK_EQ(events[i].token, i);
            if (i < 7)
            {
                CHECK(events[i].kind == TransmitEvent::Kind::Completed);
                CHECK(events[i].time < at(102ms));
            }
            else
            {
                CHECK(events[i].kind == TransmitEvent::Kind::Failed);
                CHECK(events[i].time == at(102ms));
            }
        }
        CHECK_EQ(sim.statistics("CAN1").transmissions, 7u);
        CHECK_EQ(sim.statistics("CAN1").fault_tx_canceled, 25u);
        // 102 ms is not a multiple of step_sim = 10 ms, so the alignment diagnostic fired once.
        CHECK_EQ(warnings.size(), 1u);
        CHECK(warnings[0].find("not aligned to simulator step") != std::string::npos);
    }
}

TEST_CASE(congested_pre_fault_queue_produces_zero_post_recovery_zombie_frames)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 240ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine", "HighPrio", "Dashboard"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    simOpts.transmit_queue_capacity = 64;
    simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(200ms), true});

    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts);
    nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    po.transmit_queue_capacity = 64;

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    std::vector<TransmitEvent> engTxEvents;
    engRaw.on_transmit([&](const TransmitEvent& e) { engTxEvents.push_back(e); });
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        if (now == at(90ms))
        {
            // 6 low-priority frames held back by HighPrio bus saturation until T1 = 100 ms.
            for (std::uint8_t i = 0; i < 6; ++i)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF5000u, i, 90), i) == RawSendStatus::Ok);
            }
        }
        else if (now == at(210ms))
        {
            // Fresh post-recovery frame after T2 = 200 ms.
            CHECK(engRaw.send(make_seq_frame(0x18FF5000u, 99, 210), 99) == RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime hpRt(coordinated_options("HighPrio", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* hpCan = hpRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort hpPort(*hpCan, po);
    Host hpHost;
    RawChannel hpRaw;
    hpHost.add(hpRaw, hpPort);
    hpHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 90 && ms <= 195)
        {
            // 20 frames * 262 us = 5.24 ms > 5 ms step -> keeps bus 100% saturated with higher priority.
            for (std::uint8_t i = 0; i < 20; ++i)
            {
                static_cast<void>(hpRaw.send(make_seq_frame(0x00010000u, i)));
            }
        }
    });
    hpRt.add_communication_ready_handler([&] { hpPort.start(); });
    bind_host(hpRt, hpHost);

    SilKitCanPortOptions dashPo;
    dashPo.inbox_capacity = 2048;
    dashPo.bitrate = 500'000;
    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort dashPort(*dashCan, dashPo);
    Host dashHost;
    RawChannel dashRaw({.receive_capacity = 2048});
    std::vector<std::pair<std::uint8_t, std::int64_t>> engFramesAtDash;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        if ((tf.frame.id & 0xFFFF0000u) == 0x18FF0000u)
        {
            engFramesAtDash.emplace_back(tf.frame.data[1], to_ns(tf.time));
        }
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &hpRt, &dashRt};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    CHECK_EQ(engPort.statistics().outstanding, 0u);
    CHECK_EQ(engRaw.statistics().outstanding, 0u);
    CHECK_EQ(hpPort.statistics().outstanding, 0u);
    CHECK_EQ(dashPort.statistics().outstanding, 0u);

    engPort.close();
    hpPort.close();
    dashPort.close();

    // Zero stale 90 ms frames leaked during [100, 200) or burst after 200 ms; only the 210 ms frame arrived.
    CHECK_EQ(engFramesAtDash.size(), 1u);
    if (!engFramesAtDash.empty())
    {
        CHECK_EQ(engFramesAtDash[0].first, 210u);
        CHECK(engFramesAtDash[0].second > 215'000'000LL);
    }
    CHECK_EQ(sim.statistics("CAN1").fault_tx_canceled, 6u);
    CHECK_EQ(engTxEvents.size(), 7u);
    for (std::size_t i = 0; i < 6; ++i)
    {
        CHECK(engTxEvents[i].kind == TransmitEvent::Kind::Failed);
        CHECK_EQ(engTxEvents[i].token, i);
        CHECK(engTxEvents[i].time == at(100ms));
    }
    CHECK(engTxEvents[6].kind == TransmitEvent::Kind::Completed);
    CHECK_EQ(engTxEvents[6].token, 99u);
}

TEST_CASE(overlapping_rules_act_as_union_and_multi_controller_participant_isolates_target)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 130ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "DualCtrlPeer", "Receiver"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    // Overlapping windows [30, 70) + [50, 90) = union [30, 90) on ONLY CAN1_Primary of DualCtrlPeer.
    simOpts.faults.push_back({"CAN1", "DualCtrlPeer", "CAN1_Primary", CanFaultDirection::Tx, at(30ms), at(70ms), true});
    simOpts.faults.push_back({"CAN1", "DualCtrlPeer", "CAN1_Primary", CanFaultDirection::Tx, at(50ms), at(90ms), true});
    // Receiver RX rule with preserve_tap = false on Tap controller explicitly tested via controller filter.
    auto* tapCan = ctrl.runtime().participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    std::mutex tapMu;
    std::vector<std::uint32_t> tapIds;
    tapCan->AddFrameHandler(
        [&](sk::ICanController*, const sk::CanFrameEvent& e) {
            const std::lock_guard lk(tapMu);
            tapIds.push_back(e.frame.canId);
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    ctrl.runtime().add_communication_ready_handler([tapCan] { tapCan->Start(); });
    //Participant-level RX rule on SimulationController with preserve_tap = true must NOT cut tapCan!
    simOpts.faults.push_back({"CAN1", "SimulationController", "", CanFaultDirection::Rx, at(30ms), at(90ms), true});

    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts);
    nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;

    ParticipantRuntime dualRt(coordinated_options("DualCtrlPeer", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    auto* cPrimary = dualRt.participant().CreateCanController("CAN1_Primary", "CAN1");
    auto* cBackup = dualRt.participant().CreateCanController("CAN1_Backup", "CAN1");
    SilKitCanPort pPrimary(*cPrimary, po);
    SilKitCanPort pBackup(*cBackup, po);
    Host dualHost;
    RawChannel rPrimary;
    RawChannel rBackup;
    std::vector<int> primaryOkMs;
    std::vector<int> primaryFailMs;
    std::vector<int> backupOkMs;
    rPrimary.on_transmit([&](const TransmitEvent& e) {
        const int sentMs = static_cast<int>(to_ns(e.send_time) / 1'000'000);
        if (e.kind == TransmitEvent::Kind::Completed)
        {
            primaryOkMs.push_back(sentMs);
        }
        else
        {
            primaryFailMs.push_back(sentMs);
        }
    });
    rBackup.on_transmit([&](const TransmitEvent& e) {
        CHECK(e.kind == TransmitEvent::Kind::Completed);
        backupOkMs.push_back(static_cast<int>(to_ns(e.send_time) / 1'000'000));
    });
    dualHost.add(rPrimary, pPrimary);
    dualHost.add(rBackup, pBackup);
    dualHost.set_application([&](SimTime now) {
        const int ms = static_cast<int>(to_ns(now) / 1'000'000);
        // Sends at 10, 20, 30, 40, 50, 60, 70, 80, 90, 100 ms:
        // With step_sim = 5 ms, frames sent at 20 ms drain at 25 ms (< 30 ms -> OK),
        // frames sent at 30..80 ms drain at 35..85 ms (in [30, 90) -> Canceled),
        // frames sent at 90..100 ms drain at 95..105 ms (>= 90 ms -> OK).
        if (ms >= 10 && ms <= 100)
        {
            CHECK(rPrimary.send(make_seq_frame(0x18FFA000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
            CHECK(rBackup.send(make_seq_frame(0x18FFB000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
        }
    });
    dualRt.add_communication_ready_handler([&] {
        pPrimary.start();
        pBackup.start();
    });
    bind_host(dualRt, dualHost);

    ParticipantRuntime rxRt(coordinated_options("Receiver", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* rxCan = rxRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort rxPort(*rxCan, po);
    Host rxHost;
    RawChannel rxRaw;
    int primaryRxCount = 0;
    int backupRxCount = 0;
    rxRaw.on_frame([&](const TimedFrame& tf) {
        if ((tf.frame.id & 0xFFFFFF00u) == 0x18FFA000u)
        {
            ++primaryRxCount;
        }
        else if ((tf.frame.id & 0xFFFFFF00u) == 0x18FFB000u)
        {
            ++backupRxCount;
        }
    });
    rxHost.add(rxRaw, rxPort);
    rxRt.add_communication_ready_handler([&] { rxPort.start(); });
    bind_host(rxRt, rxHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &dualRt, &rxRt};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    CHECK_EQ(pPrimary.statistics().outstanding, 0u);
    CHECK_EQ(pBackup.statistics().outstanding, 0u);
    CHECK_EQ(rPrimary.statistics().outstanding, 0u);
    CHECK_EQ(rBackup.statistics().outstanding, 0u);

    pPrimary.close();
    pBackup.close();
    rxPort.close();

    // CAN1_Primary cut on union [30, 90) -> 6 frames canceled (30..80 ms), 4 transmitted (10, 20, 90, 100 ms).
    CHECK(primaryOkMs == (std::vector<int>{10, 20, 90, 100}));
    CHECK(primaryFailMs == (std::vector<int>{30, 40, 50, 60, 70, 80}));
    CHECK_EQ(primaryRxCount, 4);

    // CAN1_Backup on the same participant is completely unaffected -> all 10 frames transmitted!
    CHECK_EQ(backupOkMs.size(), 10u);
    CHECK_EQ(backupRxCount, 10);

    // Tap observer preserved despite SimulationController RX rule (preserve_tap = true), seeing all 14 frames!
    CHECK_EQ(tapIds.size(), 14u);
    CHECK_EQ(sim.statistics("CAN1").fault_tx_canceled, 6u);
    CHECK_EQ(sim.statistics("CAN1").fault_rx_suppressed, 0u);

    // Discovered controller metadata check: all 4 controllers resolved before step(0).
    const auto discovered = sim.controllers("CAN1");
    CHECK_EQ(discovered.size(), 4u);
    for (const auto& info : discovered)
    {
        CHECK(info.metadata_resolved);
        CHECK(info.discovered_before_step0);
        CHECK(info.network_name == "CAN1");
    }
    // The SimulationController RX rule had preserve_tap = true and SimulationController only had tapCan,
    // so report_unmatched_faults() reports that 1 rule matched 0 targetable controllers.
    CHECK_EQ(sim.report_unmatched_faults(), 1u);
}

TEST_CASE(standard_silkit_participant_and_standalone_executable_interoperate_with_faults_and_warnings)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 130ms;

    const auto dir = fault_scratch_dir();
    const auto configPath = dir / "netsim-exec-fault.yaml";
    const auto logPath = dir / "netsim-exec-fault.log";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";

    // Standalone simulator executable with:
    // 1) --fault CAN1:StandardPeer/StdCtrl:tx:40:80 (cuts standard SIL Kit participant's controller)
    // 2) --fault CAN1:MissingParticipant:rx:13:500 (unaligned 13 ms AND unmatched -> both warnings!)
    vehicle_sil::process::ChildProcess simChild(
        VEHICLE_SIL_CAN_BUS_SIMULATOR,
        std::vector<std::string>{
            "--connect-uri",
            reg.uri,
            "--log",
            "info",
            "--start-timeout-ms",
            "60000",
            "--default-bitrate",
            "500000",
            "--fault",
            "CAN1:StandardPeer/StdCtrl:tx:40:80",
            "--fault",
            "CAN1:MissingParticipant:rx:13:500",
            vehicle_sil::process::utf8_from_path(configPath),
        },
        logPath);

    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (true)
    {
        std::ifstream log(logPath);
        const std::string text((std::istreambuf_iterator<char>(log)), std::istreambuf_iterator<char>());
        if (text.find("waiting for the simulation to start") != std::string::npos)
        {
            break;
        }
        if (simChild.poll() || std::chrono::steady_clock::now() > deadline)
        {
            throw std::runtime_error("vehicle_sil_can_bus_simulator did not start, log: " + logPath.string());
        }
        std::this_thread::sleep_for(10ms);
    }

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetworkSimulator", "StandardPeer", "Engine", "Dashboard"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    // Standard SIL Kit participant using ONLY public SIL Kit ICanController APIs (untagged userContext pointers).
    ParticipantRuntime stdRt(coordinated_options("StandardPeer", reg.uri, VirtualTimeOptions{20ms, std::nullopt, kStop}));
    auto* stdCan = stdRt.participant().CreateCanController("StdCtrl", "CAN1");
    int userCookie = 42;
    std::mutex stdMu;
    int stdTxOk = 0;
    int stdTxCanceled = 0;
    int stdEchoedCookie = 0;
    int stdRxEngine = 0;
    stdCan->AddFrameTransmitHandler([&](sk::ICanController*, const sk::CanFrameTransmitEvent& ack) {
        const std::lock_guard lk(stdMu);
        if (ack.userContext == &userCookie)
        {
            ++stdEchoedCookie;
        }
        if (ack.status == sk::CanTransmitStatus::Transmitted)
        {
            ++stdTxOk;
        }
        else if (ack.status == sk::CanTransmitStatus::Canceled)
        {
            ++stdTxCanceled;
        }
    });
    stdCan->AddFrameHandler(
        [&](sk::ICanController*, const sk::CanFrameEvent& ev) {
            if (ev.frame.canId == 0x18FF1000u)
            {
                const std::lock_guard lk(stdMu);
                ++stdRxEngine;
            }
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    stdRt.add_communication_ready_handler([stdCan] {
        stdCan->SetBaudRate(500'000, 0, 0);
        stdCan->Start();
    });
    stdRt.set_step_handler([&](SimTime now, SimDuration) {
        const auto ms = to_ns(now) / 1'000'000;
        // Sends at 20, 40, 60, 80, 100 ms (40 and 60 ms fall inside [40, 80) -> canceled!).
        if (ms >= 20 && ms <= 100)
        {
            const std::uint8_t payload[2] = {static_cast<std::uint8_t>(ms), 0xAB};
            sk::CanFrame f{};
            f.canId = 0x200u;
            f.dlc = 2;
            f.dataField = SilKit::Util::Span<const std::uint8_t>(payload, 2);
            stdCan->SendFrame(f, &userCookie);
        }
    });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{20ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 20 && ms <= 100)
        {
            Frame f{};
            f.id = 0x18FF1000u;
            f.format = IdFormat::Extended;
            f.length = 8;
            f.data[0] = static_cast<std::uint8_t>(ms);
            CHECK(engRaw.send(f, static_cast<std::uint64_t>(ms)) == RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN", "CAN1");
    SilKitCanPort dashPort(*dashCan, po);
    Host dashHost;
    RawChannel dashRaw;
    std::vector<int> dashGotStdMs;
    int dashGotEngine = 0;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        if (tf.frame.id == 0x200u)
        {
            dashGotStdMs.push_back(static_cast<int>(tf.frame.data[0]));
        }
        else if (tf.frame.id == 0x18FF1000u)
        {
            ++dashGotEngine;
        }
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    std::vector<ParticipantRuntime*> runtimes{&stdRt, &engRt, &dashRt};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    CHECK_EQ(engPort.statistics().outstanding, 0u);
    CHECK_EQ(engRaw.statistics().outstanding, 0u);
    engPort.close();
    dashPort.close();

    const auto exitCode = simChild.wait_for(scaled_timeout(30s));
    CHECK(exitCode && *exitCode == 0);

    // StandardPeer had 20, 80, 100 ms transmitted (3) and 40, 60 ms canceled (2), all echoing &userCookie;
    // StandardPeer also continued receiving all 5 Engine frames during its TX-only fault!
    CHECK_EQ(stdTxOk, 3);
    CHECK_EQ(stdTxCanceled, 2);
    CHECK_EQ(stdEchoedCookie, 5);
    CHECK_EQ(stdRxEngine, 5);
    CHECK(dashGotStdMs == (std::vector<int>{20, 80, 100}));
    CHECK_EQ(dashGotEngine, 5);

    std::ifstream finalLog(logPath);
    const std::string logText((std::istreambuf_iterator<char>(finalLog)), std::istreambuf_iterator<char>());
    CHECK(logText.find("fault_tx_canceled=2") != std::string::npos);
    CHECK(logText.find("fault_rx_suppressed=0") != std::string::npos);
    CHECK(logText.find("not aligned to simulator step") != std::string::npos);
    CHECK(logText.find("MissingParticipant") != std::string::npos);
    CHECK(logText.find("matched 0 controllers") != std::string::npos);
}

TEST_CASE(unmatched_and_short_window_diagnostics_warn_once_and_explicit_tap_cut_works)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 60ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    auto* tapCan = ctrl.runtime().participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    std::atomic<int> tapCount{0};
    tapCan->AddFrameHandler([&](sk::ICanController*, const sk::CanFrameEvent&) { tapCount.fetch_add(1); },
                            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    ctrl.runtime().add_communication_ready_handler([tapCan] { tapCan->Start(); });

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    // Rule 0: Expired unmatched rule (until = 20 ms <= kStop = 60 ms) AND shorter than step_sim = 10 ms ([0, 5) ms).
    simOpts.faults.push_back({"CAN1", "NoSuchPeerA", "", CanFaultDirection::Tx, at(0ms), at(5ms), true});
    // Rule 1: Unexpired unmatched rule at shutdown (until = 500 ms > kStop = 60 ms).
    simOpts.faults.push_back({"CAN1", "NoSuchPeerB", "", CanFaultDirection::Rx, at(10ms), at(500ms), true});
    // Rule 2: Explicit controller name targeting the passive tap controller suppresses tap RX in [20, 40) ms.
    simOpts.faults.push_back(
        {"CAN1", "SimulationController", "vehicle_sil_can_tap_CAN1", CanFaultDirection::Rx, at(20ms), at(40ms), true});

    std::mutex warnMu;
    std::vector<std::string> warnings;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    CanBusSimulator sim(nsRt.participant(), {"CAN1"}, simOpts, [&](CanBusSimulator::LogLevel lvl, std::string_view msg) {
        if (lvl == CanBusSimulator::LogLevel::Warning)
        {
            const std::lock_guard lk(warnMu);
            warnings.emplace_back(msg);
        }
    });
    nsRt.set_step_handler([&](SimTime now, SimDuration step) { sim.step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        // Sends at 0, 10, 20, 30, 40 ms -> drained at 10, 20, 30, 40, 50 ms:
        // frames drained at 20 and 30 ms have tx.end in [20, 40) ms -> suppressed on explicit tap rule!
        if (ms <= 40)
        {
            CHECK(engRaw.send(make_seq_frame(0x18FF9000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }
    engPort.close();

    // During step(), Rule 0 emitted 1 alignment warning ([0, 5) < 10 ms) + 1 expired 0-match warning.
    CHECK_EQ(warnings.size(), 2u);

    // At shutdown, report_unmatched_faults() returns 2 total unmatched rules (NoSuchPeerA + NoSuchPeerB)
    // and emits the warning for NoSuchPeerB ONCE without duplicating NoSuchPeerA!
    CHECK_EQ(sim.report_unmatched_faults(), 2u);
    CHECK_EQ(warnings.size(), 3u);
    // Calling report_unmatched_faults() a second time emits zero duplicate warnings.
    CHECK_EQ(sim.report_unmatched_faults(), 2u);
    CHECK_EQ(warnings.size(), 3u);

    // 5 Engine frames transmitted; 2 in [20, 40) ms suppressed on tapCan -> tapCount == 3.
    CHECK_EQ(sim.statistics("CAN1").transmissions, 5u);
    CHECK_EQ(sim.statistics("CAN1").fault_rx_suppressed, 2u);
    CHECK_EQ(tapCount.load(), 3);
}
